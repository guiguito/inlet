import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { HeldDetails } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailIncidents, emailKeyReach, emailLists, emailMessages, emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { contextOf, noteOf } from './contacts-transaction.js';
import { effectiveEmailKeyLimits, lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { releasedSql } from './hold.js';
import { automaticHeld, forgetIncidents } from './notices.js';
import { assertRecipientCount } from './sending-to-many.js';
import { maySend, moveSending } from './sending-states.js';
import { cancelation, changeMessages, lockMessages, writeMessages } from './states.js';
import { readCursor, refusalsFor, writeCursor } from './suppressions.js';

/**
 * What a key may cause while key sending is off (EM-150, EM-153): the welcome messages of those it subscribes one at a time, and asking people who left to come back
 * (EM-032). They are counted by person, and beyond the limits wait for somebody, who releases or drops them. Release 12 adds what its flows send.
 */

/** `wait_reason` of a message that waits for a person; its state is `pending`. */
const HELD = 'automatic_held';
/** How long one waits: a welcome that comes later than that welcomes nobody. */
const HELD_DAYS = 7;
const BATCH = 500;

const heldSql = (databaseId: string): SQL => sql`${emailMessages.emailDatabaseId} = ${databaseId} and ${emailMessages.state} = 'pending' and ${emailMessages.waitReason} = 'automatic_held'`;

// --- Counting -------------------------------------------------------------------

/** One at a time in an email database, until the transaction ends. After the contacts, and before any message of the kinds counted here (`atTheEnd`). */
const lockAutomatic = (tx: Db, databaseId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.email_automatic ${databaseId}`}, 0))`);

const LIMITS = { keySending: emailDatabases.keySending, keyAddressesPerDay: emailDatabases.keyAddressesPerDay, keyCriticalAddressesPerDay: emailDatabases.keyCriticalAddressesPerDay, automaticPerHour: emailDatabases.automaticPerHour, automaticPerDay: emailDatabases.automaticPerDay };
/** As they are now: whoever began this read the row before, and an import long before. */
async function limitsNow(tx: Db, databaseId: string) {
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
 * Whether the message that `queueMessage` is about to write waits for a person. The team is told once, and the call says so. `many`: one of a sending to many, which a key may ask for only
 * with key sending on. If that was turned off while its import went on, the rest waits, however few they are.
 */
export async function holdsAutomatic(tx: Db, database: Pick<EmailDatabaseRow, 'id'>, credentialId: string | null, addressHash: string, many: boolean): Promise<boolean> {
  if (credentialId === null) return false;
  const limits = await limitsNow(tx, database.id);
  if (many) {
    if (limits.keySending) return false;
    await lockAutomatic(tx, database.id);
  } else if ((await countAutomatic(tx, database, credentialId, addressHash)) === 'send') return false;
  noteOf(tx).automaticMessagesHeld += 1;
  await automaticHeld(tx, database.id, { perHour: limits.automaticPerHour, perDay: limits.automaticPerDay });
  return true;
}

// --- What waits -----------------------------------------------------------------

type Held = Pick<typeof emailMessages.$inferSelect, 'id' | 'contactId' | 'stream' | 'critical' | 'listId' | 'addressNormalized'>;
const FACTS = { id: emailMessages.id, contactId: emailMessages.contactId, stream: emailMessages.stream, critical: emailMessages.critical, listId: emailMessages.listId, addressNormalized: emailMessages.addressNormalized };
const readHeld = (db: Db, databaseId: string, ids?: readonly string[]): Promise<Held[]> =>
  db.select(FACTS).from(emailMessages).where(and(heldSql(databaseId), ids && inArray(emailMessages.id, [...ids]))).orderBy(emailMessages.stateAt, emailMessages.id);

const peopleOf = (held: readonly Held[]): number => new Set(held.map(({ contactId }) => contactId)).size;
/** Those who may still receive one: not who has left or was suppressed since. */
async function receiving(db: Db, database: EmailDatabaseRow, held: readonly Held[]): Promise<Held[]> {
  const found: Held[] = [];
  for (let at = 0; at < held.length; at += 1_000) {
    const some = held.slice(at, at + 1_000);
    const refusals = await refusalsFor(db, database, some);
    found.push(...some.filter((_, i) => refusals[i] === null));
  }
  return found;
}

/** The oldest first, with how many people all of them are for, and how many of those would receive one now. */
export async function listHeld(ctx: AppContext, database: EmailDatabaseRow, page: { cursor?: string | undefined; limit: number }) {
  const m = emailMessages;
  const after = readCursor(page.cursor, 2);
  const rows = await ctx.db
    .select({ id: m.id, kind: m.sendingKind, contactId: m.contactId, to: m.address, listId: m.listId, listName: emailLists.name, key: m.causedByCredentialId, createdAt: m.createdAt, heldAt: m.stateAt, at: sql<string>`${m.stateAt}::text` })
    .from(m)
    .leftJoin(emailLists, eq(emailLists.id, m.listId))
    .where(and(heldSql(database.id), after && sql`(${m.stateAt}, ${m.id}) > (${after[0]}::timestamptz, ${after[1]})`))
    .orderBy(m.stateAt, m.id)
    .limit(page.limit + 1);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  const all = await readHeld(ctx.db, database.id);
  return {
    messages: shown.map(({ at: _, key, heldAt, ...row }) => ({ ...row, causedBy: key === null ? null : { kind: 'key' as const, id: key }, heldAt, dropsAt: new Date(heldAt.getTime() + HELD_DAYS * 86_400_000) })),
    people: peopleOf(all),
    recipients: peopleOf(await receiving(ctx.db, database, all)),
    nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.id) : null,
  };
}

export type HeldChoice = { messageIds?: string[] | undefined; all?: true | undefined; confirmRecipientCount?: number | undefined };

/** 7.2. */
function assertPerson(principal: Principal, what: string): void {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', `Only a signed-in person can ${what} the automatic messages that wait. An API key cannot.`);
}

/**
 * EM-151, EM-153: lets them leave, once the exact number of people who would receive one is given. Whoever left meanwhile gets nothing, and the log says why. Each batch commits by itself, with its entry in the activity,
 * and takes only what still waits, so asked for twice it does nothing the second time.
 */
export async function releaseHeld(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, { messageIds, confirmRecipientCount }: HeldChoice): Promise<{ released: number; skipped: number }> {
  assertPerson(principal, 'release');
  const chosen = await readHeld(ctx.db, database.id, messageIds);
  assertRecipientCount(confirmRecipientCount, peopleOf(await receiving(ctx.db, database, chosen)));
  let [released, skipped] = [0, 0];
  for (let at = 0; at < chosen.length; at += BATCH) {
    const done = await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, database.id);
      const held = (await lockMessages(tx, chosen.slice(at, at + BATCH).map(({ id }) => id))).filter(isHeldMessage);
      const refusals = await refusalsFor(tx, database, held);
      const now = new Date();
      const written = await writeMessages(tx, held.map((before, i) => ({ before, patch: refusals[i] ? { state: 'skipped' as const, stateReason: refusals[i].reason, waitReason: null } : { state: 'queued' as const, waitReason: null, notBefore: now } })));
      const left = written.filter(({ state }) => state === 'queued').length;
      if (written.length > 0) await recordEmailActivity(tx, { databaseId: database.id, kind: 'automatic_released', principal, details: { messages: left, skipped: written.length - left } });
      return { left, refused: written.length - left };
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
  const chosen = await readHeld(ctx.db, database.id, messageIds);
  const people = peopleOf(chosen);
  if (confirmRecipientCount !== people) {
    throw apiError('recipient_count_mismatch', `These messages are for ${people.toLocaleString('en-US')} ${people === 1 ? 'person' : 'people'}${confirmRecipientCount === undefined ? '' : `, not ${confirmRecipientCount.toLocaleString('en-US')}`}. None was dropped. Check, then send \`confirmRecipientCount: ${people}\`.`, [{ path: 'confirmRecipientCount', code: 'recipient_count_mismatch', message: String(people) }]);
  }
  let dropped = 0;
  for (let at = 0; at < chosen.length; at += BATCH) dropped += await drop(ctx, database.id, chosen.slice(at, at + BATCH).map(({ id }) => id), 'dropped', principal);
  await settleHeld(ctx, database.id);
  return { dropped };
}

const isHeldMessage = ({ state, waitReason }: { state: string; waitReason: string | null }): boolean => state === 'pending' && waitReason === HELD;

const drop = (ctx: AppContext, databaseId: string, ids: readonly string[], reason: string, principal: Principal | null): Promise<number> =>
  ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, databaseId);
    const written = await changeMessages(tx, ids, (message) => (isHeldMessage(message) ? { ...cancelation(message, reason), waitReason: null } : null));
    if (written.length > 0) await recordEmailActivity(tx, { databaseId, kind: 'automatic_dropped', principal, details: { messages: written.length, ...(principal === null ? { days: HELD_DAYS } : {}) } });
    return written.length;
  });

/** Closes the notice once nothing waits. In a transaction of its own, since it waits for whoever is holding one, who then wants the counters. */
const settleHeld = (ctx: AppContext, databaseId: string): Promise<void> =>
  ctx.db.transaction(async (tx) => {
    await lockAutomatic(tx, databaseId);
    if ((await tx.select({ id: emailMessages.id }).from(emailMessages).where(heldSql(databaseId)).limit(1)).length === 0) await forgetIncidents(tx, databaseId, 'automatic');
  });

/** The pass of the worker: what nobody released in seven days is dropped, and the activity says so. Not in an email database that waits after a restore: what waited in the backup may have been released since. */
export async function dropOldHeld(ctx: AppContext): Promise<void> {
  for (;;) {
    const { rows } = await ctx.db.execute<{ database: string; ids: string[] }>(sql`
      select database, array_agg(id) as ids from (
        select m.email_database_id as database, m.id from email_messages m join email_databases d on d.id = m.email_database_id
        where m.state = 'pending' and m.wait_reason = 'automatic_held' and m.state_at < now() - make_interval(days => ${HELD_DAYS}) and ${releasedSql(ctx.env.INLET_EMAIL_HOLD)} limit ${BATCH}) due group by database`);
    if (rows.length === 0) break;
    for (const { database, ids } of rows) await drop(ctx, database, ids, 'held_too_long', null);
  }
  const told = await ctx.db.select({ databaseId: emailIncidents.emailDatabaseId }).from(emailIncidents).where(sql`${emailIncidents.kind} = 'automatic_held' and ${emailIncidents.closedAt} is null`);
  for (const { databaseId } of told) await settleHeld(ctx, databaseId);
}

// --- Key sending is turned off ----------------------------------------------------

/**
 * EM-153, in the transaction of the switch: every issue and campaign that a key scheduled, released or resumed last, and that has messages left, is held until a person confirms it. That stops what was released too, since no
 * attempt begins without reading the sending. One that is held for a reason of its own that lets nothing leave keeps it. What a person took over is theirs.
 *
 * The welcome messages of many that a key asked for, and that have not left, wait as well. Those it caused one by one before cannot be told from them, and wait with them.
 * ponytail: in one transaction, which a hundred thousand of these make last some seconds.
 */
export async function holdForKeySending(tx: Db, databaseId: string, principal: Principal): Promise<void> {
  const sendings = await tx
    .select()
    .from(emailSendings)
    .where(sql`${emailSendings.emailDatabaseId} = ${databaseId} and ${emailSendings.startedByCredentialId} is not null and ${emailSendings.state} in ('scheduled', 'sending', 'paused', 'held')
      and (${emailSendings.stagedAt} is null or ${emailSendings.releasedPlace} < ${emailSendings.audienceSize} or exists (select 1 from email_messages m where m.sending_id = ${emailSendings.id} and (m.state in ('pending', 'queued') or (m.state = 'sending' and m.batch_id is null))))`)
    .orderBy(emailSendings.id)
    .for('no key update');
  for (const sending of sendings) {
    if (sending.state === 'held' && !maySend(sending)) continue;
    const details: HeldDetails = {
      ...(sending.heldReason === 'wave_held' || sending.pausedFigures?.waveHeld ? { waveHeld: true } : {}),
      ...(sending.pausedBy === 'guard' ? { guard: true } : {}),
    };
    await moveSending(tx, sending.id, [sending.state], { state: 'held', heldReason: 'key_sending_off', heldAt: new Date(), heldDetails: details });
    await recordEmailActivity(tx, { databaseId, kind: 'sending_held', principal, subjectId: sending.id, details: { reason: 'key_sending_off', ...details } });
  }

  const { rows } = await tx.execute<{ id: string }>(sql`select id from email_messages where state = 'queued' and email_database_id = ${databaseId} and priority = 3 and sending_kind = 'welcome' and caused_by_credential_id is not null order by id`);
  if (rows.length === 0) return;
  await lockAutomatic(tx, databaseId);
  let waiting = 0;
  for (let at = 0; at < rows.length; at += 1_000) waiting += (await changeMessages(tx, rows.slice(at, at + 1_000).map(({ id }) => id), ({ state }) => (state === 'queued' ? { state: 'pending', waitReason: HELD } : null))).length;
  if (waiting > 0) await automaticHeld(tx, databaseId, {});
}
