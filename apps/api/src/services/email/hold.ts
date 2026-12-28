import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailDatabases, emailSendings, supportDatabases, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { isSimulated } from './provider-clients.js';
import { holdRestored } from './restored-sendings.js';
import { changeMessages } from './states.js';

/**
 * A database restored from a backup (hub section 11). It holds messages that have left since, and lacks the opt-outs that came
 * since. Inlet is started on it with INLET_EMAIL_HOLD at a new label, and nothing leaves an email database until an Admin
 * releases it for that label: the claim of messages, the batches in doubt, the outbound webhooks, the events taken out of a
 * provider's queue and the removals from a provider's list all ask `releasedSql` or `isHeld`.
 *
 * What was staged before the restore may have left, so the release makes it `unknown`, which only a person sends again (EM-226).
 * What was accepted since the restore waits, and leaves after it.
 *
 * An issue or a campaign that could send by itself is held for a person, who says whether it had left (`restored-sendings.ts`). Release 12: active flows paused.
 */

/** `state_reason` of a message that may have left after the backup. */
export const RESTORED = 'restored_from_backup';

type Holding = Pick<EmailDatabaseRow, 'releasedHoldLabel'>;
export const isHeld = (ctx: Pick<AppContext, 'env'>, database: Holding): boolean => ctx.env.INLET_EMAIL_HOLD !== '' && database.releasedHoldLabel !== ctx.env.INLET_EMAIL_HOLD;

/** The same over a row of `email_databases` that a statement joins under the name `as`. */
export const releasedSql = (label: string, as: 'd' | 'b' | 'email_databases' = 'd'): SQL => (label === '' ? sql`true` : sql`${sql.identifier(as)}.released_hold_label = ${label}`);

/** Which database of PostgreSQL this is, by its OID: one that was dropped and restored from a dump has another. */
export const here = sql`(select oid::bigint from pg_database where datname = current_database())`;

// --- The start ------------------------------------------------------------------

/**
 * At each start, before a request or a worker: notes for every email database that is not released for the label when the hold
 * began and the last sign of life in the backup, which the first check of a connection would cover. A second start under the same label changes nothing,
 * unless this is another PostgreSQL database than the one the label was written in: then somebody restored a second time and left the label of the first in `.env`.
 */
export async function beginHold(ctx: AppContext): Promise<void> {
  const label = ctx.env.INLET_EMAIL_HOLD;
  if (label === '') {
    const dropped = await ctx.db.execute<{ unreleased: boolean }>(sql`
      with held as (select id, released_hold_label is distinct from hold_label as unreleased from email_databases where hold_label is not null for update)
      update email_databases d set hold_label = null from held where d.id = held.id returning held.unreleased`);
    const databases = dropped.rows.filter(({ unreleased }) => unreleased).length;
    if (databases > 0) ctx.log.warn({ databases }, 'INLET_EMAIL_HOLD was removed before these email databases were released: what they held leaves now');
    return;
  }
  await ctx.db.execute(sql`update email_databases set released_hold_label = null, hold_label = null where ${label} in (released_hold_label, hold_label) and hold_labels_in is distinct from ${here}`);
  const due = await ctx.db.execute<{ id: string }>(sql`select id from email_databases where hold_label is distinct from ${label} and released_hold_label is distinct from ${label} order by id`);
  for (const { id } of due.rows) await ctx.db.transaction((tx) => hold(tx, id, label));
  const [figures] = (await ctx.db.execute<{ held: number; released: number }>(sql`select count(*) filter (where released_hold_label is distinct from ${label})::int as held, count(*) filter (where released_hold_label = ${label})::int as released from email_databases`)).rows;
  ctx.log.warn({ label, ...figures }, 'INLET_EMAIL_HOLD is set: no message and no webhook leaves an email database that is held, until an Admin releases it');
}

async function hold(tx: Db, id: string, label: string): Promise<void> {
  await lockEmailDatabase(tx, id, 'no key update');
  // Another server that started at the same time was first.
  const { rows } = await tx.execute(sql`select 1 from email_databases where id = ${id} and ${label} in (released_hold_label, hold_label)`);
  if (rows.length > 0) return;
  // The clock of this process, which dates the messages. A backup made on a machine whose clock was ahead has later ones, to the
  // microsecond, and this is read to the millisecond. What is accepted from now on is dated after it (`queueMessage`).
  await tx.execute(sql`
    update email_databases d set hold_label = ${label}, hold_labels_in = ${here},
      hold_since = greatest(${new Date().toISOString()}::timestamptz, (select date_trunc('milliseconds', max(created_at)) + interval '1 millisecond' from email_messages where email_database_id = d.id)),
      hold_last_activity_at = greatest(d.updated_at,
        (select max(created_at) from email_messages where email_database_id = d.id), (select max(recorded_at) from email_message_events where email_database_id = d.id),
        (select max(first_attempt_at) from email_send_batches where email_database_id = d.id), (select max(received_at) from email_provider_events where email_database_id = d.id),
        (select max(created_at) from email_contacts where email_database_id = d.id), (select max(last_check_at) from email_connections where email_database_id = d.id),
        (select created_at from email_activity where email_database_id = d.id order by id desc limit 1))
    where d.id = ${id}`);
  // What the providers refuse is read whole while the team looks at what waits, and again at the release.
  await tx.update(emailConnections).set({ suppressionsReadAt: null, suppressionsNextAt: null, suppressionsProblem: null }).where(eq(emailConnections.emailDatabaseId, id));
  // An import that writes to people may have gone on after the backup: it would write to them twice.
  const stopped = await tx.execute<{ id: string; actor_user_id: string | null; actor_credential_id: string | null }>(sql`
    update email_imports set state = 'failed', finished_at = now(), lease_expires_at = null,
      error = 'This import was writing to people when the backup was taken, and may have written to more of them since. What it wrote stays. Upload the file again to go on.'
    where email_database_id = ${id} and state = 'running' and 'true' in (mapping ->> 'sendConfirmations', mapping ->> 'sendWelcome') returning id, actor_user_id, actor_credential_id`);
  await holdRestored(tx, id);
  for (const one of stopped.rows) await recordEmailActivity(tx, { databaseId: id, kind: 'import_failed', principal: null, actor: { userId: one.actor_user_id, credentialId: one.actor_credential_id }, subjectId: one.id, details: { reason: RESTORED } });
}

// --- What a person reads before the release --------------------------------------------

const HELD_NOTICE =
  'This email database was restored from a backup, or its server was started as if it had been. Nothing is sent from it. What was waiting when the backup was taken may have left since, so releasing marks it as unknown and sends none of it: a person can send a transactional message again, one by one. What was accepted since the restart leaves at the release. An issue or a campaign that was scheduled, under way, paused or held then sends nothing until a person says whether it had left. One that was still a draft may have been sent since: look at the inbox of a reader before you send it. People who unsubscribed or complained after the last activity in the backup are not known here as having left, and no provider keeps unsubscribes: if you have a list of them elsewhere, import it as suppressions first. Contacts erased since then are back: erase them again.';

export type HoldList = { connectionId: string; name: string; state: 'reading' | 'read' | 'failed'; readAt: Date | null; problem: string | null };

/** The lists of real connections, and whether each was read since the hold began, which forgot when they last were. */
async function listsOf(db: Db, database: EmailDatabaseRow): Promise<HoldList[]> {
  const rows = await db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, database.id)).orderBy(asc(emailConnections.createdAt));
  return rows.filter((one) => !isSimulated(one)).map(({ id, name, suppressionsReadAt: readAt, suppressionsProblem: problem }) => ({ connectionId: id, name, state: problem !== null ? 'failed' : readAt ? 'read' : 'reading', readAt, problem }));
}

/** One branch for each state, each by the partial index of the queue it has: never the whole log. */
const waitingMessages = (databaseId: string) => sql.join(
  ['pending', 'queued', 'sending'].map((state) => sql`select id, stream, created_at from email_messages where email_database_id = ${databaseId} and state = ${sql.raw(`'${state}'`)}`),
  sql` union all `,
);

const SENDINGS_SHOWN = 50;
/** EM-217: those of which somebody has to say whether they had left, the first to leave before the others. The release answers for none of them. */
async function restoredSendings(db: Db, databaseId: string) {
  const s = emailSendings;
  const rows = await db.select().from(s).where(and(eq(s.emailDatabaseId, databaseId), eq(s.state, 'held'), eq(s.heldReason, RESTORED))).orderBy(sql`coalesce(${s.startedAt}, ${s.scheduledAt})`, s.id).limit(SENDINGS_SHOWN);
  return rows.map(({ id, kind, name, scheduledAt, scheduledTimezone, startedAt, audienceSize, heldOut, confirmedCount, heldDetails }) => ({
    id, kind: kind as 'issue' | 'campaign', name, scheduledAt, timezone: scheduledTimezone, startedAt, people: audienceSize === null ? confirmedCount : audienceSize - heldOut, hadLeft: heldDetails?.hadLeft ?? null,
  }));
}

export async function readHold(ctx: AppContext, database: EmailDatabaseRow) {
  const held = isHeld(ctx, database);
  const label = ctx.env.INLET_EMAIL_HOLD || null;
  if (!held) return { held, label, since: null, lastActivityAt: null, optOutsLostSince: null, waiting: null, suppressionLists: [], sendings: [], canRelease: false, notice: null };
  const since = database.holdSince?.toISOString() ?? null;
  const [found, suppressionLists, brought] = await Promise.all([
    ctx.db.execute<{ transactional: number; service: number; marketing: number; later: number; doubt: number; webhooks: number; sendings: number }>(sql`
      select count(*) filter (where stream = 'transactional' and created_at <= ${since}::timestamptz)::int as transactional, count(*) filter (where stream = 'service' and created_at <= ${since}::timestamptz)::int as service,
        count(*) filter (where stream = 'marketing' and created_at <= ${since}::timestamptz)::int as marketing, count(*) filter (where created_at > ${since}::timestamptz)::int as later,
        (select count(*) from email_send_batches b, unnest(b.message_ids) as one (id) join email_messages m on m.id = one.id where b.resolve_at is not null and b.email_database_id = ${database.id} and m.batch_id = b.id and m.state = 'unknown')::int as doubt,
        (select count(*) from email_webhook_deliveries w join email_webhook_endpoints e on e.id = w.endpoint_id where e.email_database_id = ${database.id} and w.status = 'pending')::int as webhooks,
        (select count(*) from email_sendings s where s.email_database_id = ${database.id} and s.state = 'held' and s.held_reason = ${RESTORED})::int as sendings
      from (${waitingMessages(database.id)}) waiting`),
    listsOf(ctx.db, database),
    restoredSendings(ctx.db, database.id),
  ]);
  const { transactional, service, marketing, later, doubt, webhooks, sendings } = found.rows[0]!;
  return {
    held, label, since: database.holdSince, lastActivityAt: database.holdLastActivityAt, optOutsLostSince: database.holdLastActivityAt,
    waiting: { stagedBefore: { transactional, service, marketing }, inDoubt: doubt, acceptedSince: later, webhooks, sendings },
    suppressionLists, sendings: brought, canRelease: !suppressionLists.some(({ state }) => state === 'reading'), notice: HELD_NOTICE,
  };
}

// --- The release -------------------------------------------------------------------

const AT_ONCE = 500;

/**
 * Lets an email database send again. Each batch commits by itself and the label is written last, so a release that broke off
 * goes on when it is asked for again, and nothing leaves in between. Asked for twice, it does nothing the second time.
 */
export async function releaseHold(ctx: AppContext, databaseId: string, principal: Principal, label: string): Promise<void> {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Admin can release an email database that was restored. An API key cannot.');
  const current = ctx.env.INLET_EMAIL_HOLD;
  if (current === '') throw apiError('sending_state_conflict', 'Nothing is held: this server was started without INLET_EMAIL_HOLD.');
  if (label !== current) throw apiError('confirmation_mismatch', `This server holds email under the label ${current}. Repeat it as \`label\` to release this email database.`);
  for (;;) {
    const database = await readDatabase(ctx.db, databaseId);
    if (!isHeld(ctx, database)) return;
    const reading = (await listsOf(ctx.db, database)).filter(({ state }) => state === 'reading');
    if (reading.length > 0) {
      throw apiError('sending_state_conflict', `The suppression list of ${reading.map(({ name }) => name).join(', ')} is still being read. Releasing now would write to people the provider knows refused your mail. Try again in a few minutes.`, reading.map(({ connectionId }) => ({ path: 'suppressionLists', code: 'reading', message: connectionId })));
    }
    const since = database.holdSince!;
    for (;;) {
      const { rows } = await ctx.db.execute<{ id: string }>(sql`select id from (${waitingMessages(databaseId)}) waiting where created_at <= ${since.toISOString()}::timestamptz limit ${AT_ONCE}`);
      if (rows.length === 0) break;
      await ctx.db.transaction(async (tx) => {
        await lockEmailDatabase(tx, databaseId);
        await changeMessages(tx, rows.map(({ id }) => id), ({ state, createdAt }) => ((state === 'pending' || state === 'queued' || state === 'sending') && createdAt <= since ? { state: 'unknown', stateReason: RESTORED, leaseExpiresAt: null, waitReason: null } : null));
      });
    }
    if (await ctx.db.transaction((tx) => finish(tx, databaseId, principal, label, since))) break;
  }
  nudgeDelivery(ctx);
}

/** False when something was put back in the queue meanwhile. */
async function finish(tx: Db, databaseId: string, principal: Principal, label: string, since: Date): Promise<boolean> {
  await lockEmailDatabase(tx, databaseId, 'no key update');
  const database = await readDatabase(tx, databaseId);
  if (database.releasedHoldLabel === label) return true;
  const before = sql`${since.toISOString()}::timestamptz`;
  const { rows } = await tx.execute(sql`select 1 from (${waitingMessages(databaseId)}) waiting where created_at <= ${before} limit 1`);
  if (rows.length > 0) return false;
  // Whatever became of them after the backup: neither repeated under their key, nor sent once more for being critical (EM-224), nor by a program.
  const doubtful = await tx.execute<{ id: string; message_ids: string[] }>(sql`update email_send_batches set idempotency_key = null, outcome = coalesce(outcome, 'unknown'), resolve_at = null where resolve_at is not null and email_database_id = ${databaseId} returning id, message_ids`);
  const batches = new Set(doubtful.rows.map(({ id }) => id));
  await changeMessages(tx, doubtful.rows.flatMap((batch) => batch.message_ids), ({ state, batchId }) => (state === 'unknown' && batches.has(batchId ?? '') ? { stateReason: RESTORED } : null));
  await tx.update(emailConnections).set({ suppressionsNextAt: null }).where(eq(emailConnections.emailDatabaseId, databaseId));
  const unknown = await tx.execute<{ n: number }>(sql`select count(*)::int as n from email_messages where email_database_id = ${databaseId} and state = 'unknown' and state_reason = ${RESTORED} and created_at <= ${before}`);
  await tx.update(emailDatabases).set({ releasedHoldLabel: label, holdLabelsIn: here }).where(eq(emailDatabases.id, databaseId));
  await recordEmailActivity(tx, { databaseId, kind: 'restore_released', principal, details: { label, lastActivityAt: database.holdLastActivityAt?.toISOString() ?? null, heldSince: since.toISOString(), unknown: unknown.rows[0]!.n } });
  return true;
}

async function readDatabase(db: Db, id: string): Promise<EmailDatabaseRow> {
  const [row] = await db.select().from(emailDatabases).where(eq(emailDatabases.id, id));
  if (!row) throw apiError('email_database_not_found', 'That email database does not exist.');
  return row;
}

/** For the health of the deployment: how many databases of either type send nothing. Each is released apart (Customer Support section 11). Null without a hold. */
export async function heldDatabases(ctx: AppContext): Promise<{ heldEmailDatabases: number; heldSupportDatabases: number } | null> {
  const label = ctx.env.INLET_EMAIL_HOLD;
  if (label === '') return null;
  const count = (of: typeof emailDatabases | typeof supportDatabases) => ctx.db.$count(of, sql`${of.releasedHoldLabel} is distinct from ${label}`);
  const [heldEmailDatabases, heldSupportDatabases] = await Promise.all([count(emailDatabases), count(supportDatabases)]);
  return { heldEmailDatabases, heldSupportDatabases };
}
