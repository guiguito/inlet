import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailIncidents, emailKeyReach, emailLists, emailMessages, emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { contextOf, noteOf } from './contacts-transaction.js';
import { effectiveEmailKeyLimits, lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { automaticHeld, forgetIncidents } from './notices.js';
import { assertRecipientCount } from './sending-to-many.js';
import { sendingMoved } from './sending-notices.js';
import { heldFrom, maySend, moveSending, type SendingRow } from './sending-states.js';
import { cancelation, changeMessages, lockMessages, writeMessages } from './states.js';
import { confirmationsReleased } from './subscriptions-confirmation.js';
import { readCursor, readRefusal, refusalSql, writeCursor } from './suppressions.js';

/**
 * What a key may cause while key sending is off (EM-150, EM-153): the welcome messages of those it subscribes one at a time, and asking people who left to come back
 * (EM-032). They are counted by person, and beyond the limits wait for somebody, who releases or drops them. Release 12 adds what its flows send.
 */

/** `wait_reason` of a message that waits for a person; its state is `pending`. */
const HELD = 'automatic_held';
const BATCH = 500;

const heldSql = (databaseId: string): SQL => sql`${emailMessages.emailDatabaseId} = ${databaseId} and ${emailMessages.state} = 'pending' and ${emailMessages.waitReason} = 'automatic_held'`;

// --- Counting -------------------------------------------------------------------

/** One at a time in an email database, until the transaction ends. After the contacts, and before any message of the kinds counted here (`atTheEnd`). */
const lockAutomatic = (tx: Db, databaseId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.email_automatic ${databaseId}`}, 0))`);

const LIMITS = { keySending: emailDatabases.keySending, keyAddressesPerDay: emailDatabases.keyAddressesPerDay, keyCriticalAddressesPerDay: emailDatabases.keyCriticalAddressesPerDay, automaticPerHour: emailDatabases.automaticPerHour, automaticPerDay: emailDatabases.automaticPerDay };
/** The switch of key sending waits for whoever shares this, and those that come after wait for it. They do not wait for one another. Before `lockAutomatic`. */
const SWITCH = (databaseId: string) => sql`hashtextextended(${`inlet.email_key_sending ${databaseId}`}, 0)`;

/** As they are now, and as they stay until the transaction ends: whoever began this read the row before, and an import long before. */
async function limitsNow(tx: Db, databaseId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${SWITCH(databaseId)})`);
  const [now] = await tx.select(LIMITS).from(emailDatabases).where(eq(emailDatabases.id, databaseId));
  if (!now) throw apiError('email_database_not_found', 'That email database does not exist.');
  return { keySending: now.keySending, ...effectiveEmailKeyLimits(now, contextOf(tx).env.limits) };
}

/**
 * EM-153: whether an automatic message may leave, for a person by the hash of their address: over all the keys of the email database, in the last hour and in the last 24. Somebody
 * counted already is not counted again, so a call and all it starts are one person. Null: a person caused it, or it follows from their own act.
 *
 * ponytail: it reads the people of a day for each, a few thousand at the limits as they come. An Admin who raises them to a hundred thousand wants a counter.
 */
export async function countAutomatic(tx: Db, database: Pick<EmailDatabaseRow, 'id'>, credentialId: string | null, addressHash: string): Promise<'send' | 'hold'> {
  if (credentialId === null) return 'send';
  const limits = await limitsNow(tx, database.id);
  if (limits.keySending) return 'send';
  await lockAutomatic(tx, database.id);
  const lately = sql`reached_at > now() - interval '1 hour'`;
  const { rows } = await tx.execute<{ hour: number; day: number; in_hour: boolean; in_day: boolean }>(sql`
    select count(distinct address_hash) filter (where ${lately})::int as hour, count(distinct address_hash)::int as day,
      coalesce(bool_or(address_hash = ${addressHash} and ${lately}), false) as in_hour, coalesce(bool_or(address_hash = ${addressHash}), false) as in_day
    from email_key_reach where email_database_id = ${database.id} and purpose = 'automatic' and day >= (now() at time zone 'utc')::date - 1 and reached_at > now() - interval '24 hours'`);
  const { hour, day, in_hour: inHour, in_day: inDay } = rows[0]!;
  if ((!inHour && hour >= limits.automaticPerHour) || (!inDay && day >= limits.automaticPerDay)) return 'hold';
  await tx
    .insert(emailKeyReach)
    .values({ emailDatabaseId: database.id, day: sql`(now() at time zone 'utc')::date`, purpose: 'automatic', credentialId, addressHash })
    .onConflictDoUpdate({ target: [emailKeyReach.emailDatabaseId, emailKeyReach.day, emailKeyReach.purpose, emailKeyReach.credentialId, emailKeyReach.addressHash], set: { reachedAt: sql`now()` } });
  return 'send';
}

/**
 * Whether an automatic message that a key causes has to wait for a person. `many`: one of a sending to many, which a key may ask for only with key sending on. If that was turned off while its import
 * went on, the rest waits, however few they are.
 */
export async function waitsForPerson(tx: Db, database: Pick<EmailDatabaseRow, 'id'>, credentialId: string | null, addressHash: string, many: boolean): Promise<boolean> {
  if (credentialId === null) return false;
  return many ? !(await limitsNow(tx, database.id)).keySending : (await countAutomatic(tx, database, credentialId, addressHash)) === 'hold';
}

/** The same for the message that `queueMessage` is about to write. The team is told once, and the call says so. */
export async function holdsAutomatic(tx: Db, database: Pick<EmailDatabaseRow, 'id'>, credentialId: string | null, addressHash: string, many: boolean): Promise<boolean> {
  if (!(await waitsForPerson(tx, database, credentialId, addressHash, many))) return false;
  await lockAutomatic(tx, database.id);
  const { automaticPerHour: perHour, automaticPerDay: perDay } = await limitsNow(tx, database.id);
  noteOf(tx).automaticMessagesHeld += 1;
  await automaticHeld(tx, database.id, { perHour, perDay });
  return true;
}

// --- What waits -----------------------------------------------------------------

/**
 * Of a held message `m` whose contact is `c`: why it may not be sent now, null when it may, and whether somebody still waits for the answer it asks for: not once they came back, were taken off, or the list
 * is gone. Its address is its contact's: a welcome follows them, and a question to a former address is canceled.
 */
const REFUSAL = refusalSql({ databaseId: sql`m.email_database_id`, addressHash: sql`c.address_hash`, contactId: sql`c.id`, pausedUntil: sql`c.marketing_paused_until`, stream: sql`m.stream`, critical: sql`m.critical`, listId: sql`m.list_id` });
const WANTED = sql`(m.sending_kind <> 'confirmation' or exists (select 1 from email_subscriptions s where s.contact_id = m.contact_id and s.list_id = m.list_id and s.state in ('pending', 'unsubscribed')))`;

/** How many people they are for, and how many of those would receive one now. `ids`, `listId`: of these alone. */
async function countHeld(db: Db, databaseId: string, ids?: readonly string[], listId?: string): Promise<{ people: number; recipients: number }> {
  const { rows } = await db.execute<{ people: number; recipients: number }>(sql`
    select count(distinct m.contact_id)::int as people, count(distinct m.contact_id) filter (where ${REFUSAL} is null and ${WANTED})::int as recipients
    from email_messages m left join email_contacts c on c.id = m.contact_id
    where m.email_database_id = ${databaseId} and m.state = 'pending' and m.wait_reason = 'automatic_held'${ids ? sql` and m.id = any(${sql.param([...ids])}::text[])` : sql``}${listId === undefined ? sql`` : sql` and m.list_id = ${listId}`}`);
  return rows[0]!;
}

const heldIds = async (db: Db, databaseId: string, ids?: readonly string[]): Promise<string[]> =>
  (await db.select({ id: emailMessages.id }).from(emailMessages).where(and(heldSql(databaseId), ids && inArray(emailMessages.id, [...ids]))).orderBy(emailMessages.stateAt, emailMessages.id)).map(({ id }) => id);

const SENDINGS_SHOWN = 50;
const NAMED = { id: emailSendings.id, kind: sql<'issue' | 'campaign'>`${emailSendings.kind}`, name: emailSendings.name };
/** The oldest first, with how many people all of them are for, and how many of those would receive one now. */
export async function listHeld(ctx: AppContext, database: EmailDatabaseRow, page: { cursor?: string | undefined; limit: number; listId?: string | undefined; wouldHold?: boolean | undefined }) {
  const m = emailMessages;
  const after = readCursor(page.cursor, 2);
  const rows = await ctx.db
    .select({ id: m.id, kind: m.sendingKind, contactId: m.contactId, to: m.address, listId: m.listId, listName: emailLists.name, key: m.causedByCredentialId, createdAt: m.createdAt, heldAt: m.stateAt, at: sql<string>`${m.stateAt}::text` })
    .from(m)
    .leftJoin(emailLists, eq(emailLists.id, m.listId))
    .where(and(heldSql(database.id), page.listId === undefined ? undefined : eq(m.listId, page.listId), after && sql`(${m.stateAt}, ${m.id}) > (${after[0]}::timestamptz, ${after[1]})`))
    .orderBy(m.stateAt, m.id)
    .limit(page.limit + 1);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  return {
    messages: shown.map(({ at: _, key, heldAt, ...row }) => ({ ...row, causedBy: key === null ? null : { kind: 'key' as const, id: key }, heldAt })),
    ...(await countHeld(ctx.db, database.id, undefined, page.listId)),
    sendings: await ctx.db.select(NAMED).from(emailSendings).where(and(eq(emailSendings.emailDatabaseId, database.id), eq(emailSendings.state, 'held'), eq(emailSendings.heldReason, 'key_sending_off'))).orderBy(desc(emailSendings.heldAt), emailSendings.id).limit(SENDINGS_SHOWN),
    wouldHold: page.wouldHold ? await wouldHold(ctx.db, database.id) : null,
    nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.id) : null,
  };
}

/** Before the messages, as everywhere: a new question to one of them writes its message, and then cancels the one that waits. */
const holdPeopleOf = (tx: Db, messages: readonly string[]) =>
  tx.execute(sql`select 1 from email_contacts where id in (select contact_id from email_messages where id = any(${sql.param([...messages])}::text[])) order by id for no key update`);

export type HeldChoice = { messageIds?: string[] | undefined; all?: true | undefined; confirmRecipientCount?: number | undefined };

/** 7.2. */
function assertPerson(principal: Principal, what: string): void {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', `Only a signed-in person can ${what} the automatic messages that wait. An API key cannot.`);
}

/**
 * EM-151, EM-153: lets them leave, once the exact number of people who would receive one is given. Whoever left meanwhile, or no longer has a question to answer, gets nothing, and the log says why. Each batch commits by itself, with its entry in the activity,
 * and takes only what still waits, so asked for twice it does nothing the second time.
 */
export async function releaseHeld(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, { messageIds, confirmRecipientCount }: HeldChoice): Promise<{ released: number; skipped: number }> {
  assertPerson(principal, 'release');
  const chosen = await heldIds(ctx.db, database.id, messageIds);
  assertRecipientCount(confirmRecipientCount, (await countHeld(ctx.db, database.id, chosen)).recipients);
  let [released, skipped] = [0, 0];
  for (let at = 0; at < chosen.length; at += BATCH) {
    const ids = sql`${sql.param(chosen.slice(at, at + BATCH))}::text[]`;
    const done = await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, database.id);
      await holdPeopleOf(tx, chosen.slice(at, at + BATCH));
      const held = (await lockMessages(tx, chosen.slice(at, at + BATCH))).filter(isHeldMessage);
      const { rows } = await tx.execute<{ id: string; refusal: string | null; wanted: boolean }>(sql`select m.id, ${REFUSAL} as refusal, ${WANTED} as wanted from email_messages m left join email_contacts c on c.id = m.contact_id where m.id = any(${ids})`);
      const facts = new Map(rows.map((row) => [row.id, row]));
      const now = new Date();
      const written = await writeMessages(tx, held.map((before) => {
        const { refusal, wanted } = facts.get(before.id)!;
        const reason = readRefusal(refusal)?.reason;
        return { before, patch: { waitReason: null, ...(reason ? { state: 'skipped' as const, stateReason: reason } : !wanted ? { state: 'canceled' as const, stateReason: 'not_waiting' } : { state: 'queued' as const, notBefore: now }) } };
      }));
      const left = written.filter(({ state }) => state === 'queued');
      await confirmationsReleased(tx, left.filter(({ sendingKind }) => sendingKind === 'confirmation').map(({ id }) => id));
      if (written.length > 0) await recordEmailActivity(tx, { databaseId: database.id, kind: 'automatic_released', principal, details: { messages: left.length, skipped: written.length - left.length } });
      return { left: left.length, refused: written.length - left.length };
    });
    released += done.left;
    skipped += done.refused;
  }
  await settleHeld(ctx, database.id);
  nudgeDelivery(ctx);
  return { released, skipped };
}

/** They are never sent, nor made again: a welcome is once for each contact and list. The number is of everybody they are for. */
export async function dropHeld(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, { messageIds, confirmRecipientCount }: HeldChoice): Promise<{ dropped: number }> {
  assertPerson(principal, 'drop');
  const chosen = await heldIds(ctx.db, database.id, messageIds);
  const { people } = await countHeld(ctx.db, database.id, chosen);
  if (confirmRecipientCount !== people) {
    throw apiError('recipient_count_mismatch', `These messages are for ${people.toLocaleString('en-US')} ${people === 1 ? 'person' : 'people'}${confirmRecipientCount === undefined ? '' : `, not ${confirmRecipientCount.toLocaleString('en-US')}`}. None was dropped. Check, then send \`confirmRecipientCount: ${people}\`.`, [{ path: 'confirmRecipientCount', code: 'recipient_count_mismatch', message: String(people) }]);
  }
  let dropped = 0;
  for (let at = 0; at < chosen.length; at += BATCH) {
    dropped += await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, database.id);
      await holdPeopleOf(tx, chosen.slice(at, at + BATCH));
      const written = await changeMessages(tx, chosen.slice(at, at + BATCH), (message) => (isHeldMessage(message) ? { ...cancelation(message, 'dropped'), waitReason: null } : null));
      if (written.length > 0) await recordEmailActivity(tx, { databaseId: database.id, kind: 'automatic_dropped', principal, details: { messages: written.length } });
      return written.length;
    });
  }
  await settleHeld(ctx, database.id);
  return { dropped };
}

const isHeldMessage = ({ state, waitReason }: { state: string; waitReason: string | null }): boolean => state === 'pending' && waitReason === HELD;

/** Closes the notice once nothing waits. In a transaction of its own, since it waits for whoever is holding one, who then wants the counters. */
const settleHeld = (ctx: AppContext, databaseId: string): Promise<void> =>
  ctx.db.transaction(async (tx) => {
    await lockAutomatic(tx, databaseId);
    if ((await tx.select({ id: emailMessages.id }).from(emailMessages).where(heldSql(databaseId)).limit(1)).length === 0) await forgetIncidents(tx, databaseId, 'automatic');
  });

/** The pass of the worker: a notice whose last message went another way, with its contact or for another question. The messages themselves wait as long as it takes: a person releases or drops them. */
export async function closeHeldNotices(ctx: AppContext): Promise<void> {
  const told = await ctx.db.select({ databaseId: emailIncidents.emailDatabaseId }).from(emailIncidents).where(sql`${emailIncidents.kind} = 'automatic_held' and ${emailIncidents.closedAt} is null`);
  for (const { databaseId } of told) await settleHeld(ctx, databaseId);
}

// --- Key sending is turned off ----------------------------------------------------

/** What a key scheduled, released or resumed last, and that has messages left. */
const ofKeysSql = (databaseId: string): SQL => sql`${emailSendings.emailDatabaseId} = ${databaseId} and ${emailSendings.startedByCredentialId} is not null and ${emailSendings.state} in ('scheduled', 'sending', 'paused', 'held')
  and (${emailSendings.stagedAt} is null or ${emailSendings.releasedPlace} < ${emailSendings.audienceSize} or exists (select 1 from email_messages m where m.sending_id = ${emailSendings.id} and (m.state in ('pending', 'queued') or (m.state = 'sending' and m.batch_id is null))))`;
/** It keeps a hold of its own that lets nothing leave. */
const isHeldAlready = (sending: Pick<SendingRow, 'state' | 'heldReason'>): boolean => sending.state === 'held' && !maySend(sending);
const welcomesOfKeysSql = (databaseId: string): SQL => sql`state = 'queued' and email_database_id = ${databaseId} and priority = 3 and sending_kind = 'welcome' and caused_by_credential_id is not null`;

/** What `holdForKeySending` would hold now, for whoever is about to turn the switch. */
async function wouldHold(db: Db, databaseId: string) {
  const [found, { rows }] = await Promise.all([
    db.select({ ...NAMED, state: emailSendings.state, heldReason: emailSendings.heldReason }).from(emailSendings).where(ofKeysSql(databaseId)).orderBy(emailSendings.id),
    db.execute<{ n: number }>(sql`select count(*)::int as n from email_messages where ${welcomesOfKeysSql(databaseId)}`),
  ]);
  return { sendings: found.filter((one) => !isHeldAlready(one)).map(({ id, kind, name }) => ({ id, kind, name })), messages: rows[0]!.n };
}

/**
 * EM-153, in the transaction of the switch: every issue and campaign that a key scheduled, released or resumed last, and that has messages left, is held until a person confirms it. That stops what was released too, since no
 * attempt begins without reading the sending. One that is held for a reason of its own that lets nothing leave keeps it. What a person took over is theirs.
 *
 * The welcome messages of many that a key asked for, and that have not left, wait as well. Those it caused one by one before cannot be told from them, and wait with them.
 * ponytail: in one transaction, which a hundred thousand of these make last some seconds.
 */
export async function holdForKeySending(tx: Db, databaseId: string, principal: Principal): Promise<void> {
  // Whoever read that a key may send has committed, and those that come now read that it may not.
  await tx.execute(sql`select pg_advisory_xact_lock(${SWITCH(databaseId)})`);
  const sendings = await tx.select().from(emailSendings).where(ofKeysSql(databaseId)).orderBy(emailSendings.id).for('no key update');
  for (const sending of sendings) {
    if (isHeldAlready(sending)) continue;
    const details = heldFrom(sending);
    const held = await moveSending(tx, sending.id, [sending.state], { state: 'held', heldReason: 'key_sending_off', heldAt: new Date(), heldDetails: details });
    await sendingMoved(tx, held!, { kind: 'sending_held', principal, details: { reason: 'key_sending_off', ...details } });
  }

  const { rows } = await tx.execute<{ id: string }>(sql`select id from email_messages where ${welcomesOfKeysSql(databaseId)} order by id`);
  if (rows.length === 0) return;
  await lockAutomatic(tx, databaseId);
  let waiting = 0;
  for (let at = 0; at < rows.length; at += 1_000) waiting += (await changeMessages(tx, rows.slice(at, at + 1_000).map(({ id }) => id), ({ state }) => (state === 'queued' ? { state: 'pending', waitReason: HELD } : null))).length;
  if (waiting > 0) await automaticHeld(tx, databaseId, {});
}
