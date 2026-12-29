import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, supportConversations, supportDatabases, supportDeliveries, supportEntries, supportWebhookDeliveries } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { personOnly } from '../email/databases.js';
import { here, isHeld, RESTORED } from '../email/hold.js';
import { lockMessages, writeMessages } from '../email/states.js';
import { recordSupportActivity } from './activity.js';
import { databaseNotFound, lockSoon } from './timeline.js';

/**
 * A support database restored from a backup (section 11). Beside the hold of email databases (services/email/hold.ts), under the same label: a reply
 * leaves by email when an Admin has released both. The application shows replies all the same.
 *
 * What waited in the backup is marked at the start, by the `reason` of its delivery, which stays `waiting`: so no clock tells it from what is written since,
 * a reply that a person sends again meanwhile included. It may have left, so the release makes it `unknown`, which only a person sends again (SU-069). What came since is put in no
 * queue, and its day (SU-050) does not pass, until both are released. What was in doubt in the backup already, and that the provider may have told of since, has the mark too.
 *
 * No webhook leaves either, until both are released (`released` of webhooks.ts): what waits then goes under the ID it had.
 */

const d = supportDeliveries;
const e = supportEntries;
const c = supportConversations;

const waits = sql`d.channel = 'email' and d.state = 'waiting'`;
/** Inlet had not finished asking what became of it. Afterwards nobody asks any more. */
const isAsked = sql`d.channel = 'email' and d.state = 'unknown' and exists (select 1 from email_messages g join email_send_batches b on b.id = g.batch_id where g.id = d.message_id and b.resolve_at is not null)`;
const released = (label: string, databaseId: SQL | PgColumn): SQL => sql`exists (
  select 1 from support_databases hs left join email_databases he on he.id = hs.email_database_id
   where hs.id = ${databaseId} and hs.released_hold_label = ${label} and (he.id is null or he.released_hold_label = ${label}))`;

/** Of a support database: neither it nor the email database it is linked to is held. Its webhooks wait for both too. */
export const emailMayLeave = ({ env }: { env: Pick<AppContext['env'], 'INLET_EMAIL_HOLD'> }, databaseId: SQL | PgColumn): SQL => (env.INLET_EMAIL_HOLD === '' ? sql`true` : released(env.INLET_EMAIL_HOLD, databaseId));

/** For as long as either is held, a reply that is in no message yet has been due for an hour at most, whatever the time: its day begins when both are released. */
export async function keepDue({ db, env }: Pick<AppContext, 'db' | 'env'>): Promise<void> {
  if (env.INLET_EMAIL_HOLD === '') return;
  await db.execute(sql`
    with late as materialized (
      select d.entry_id, d.participant_id from support_deliveries d
       where ${waits} and d.message_id is null and d.due_at < now() - interval '1 hour' and not ${released(env.INLET_EMAIL_HOLD, sql`d.support_database_id`)} for update of d skip locked)
    update support_deliveries d set due_at = now() from late where d.entry_id = late.entry_id and d.participant_id = late.participant_id and d.channel = 'email'`);
}

// --- The start ------------------------------------------------------------------------------------------------

/**
 * At each start, before a request, a worker, or `beginHold`: an email database that knows the label here tells that this is no first start under it.
 * A support database without any label is then from before support had a hold, and an upgrade is no restore. Otherwise as `beginHold`.
 */
export async function beginSupportHold(ctx: AppContext): Promise<void> {
  const label = ctx.env.INLET_EMAIL_HOLD;
  if (label === '') {
    const dropped = await ctx.db.execute<{ unreleased: boolean }>(sql`
      with held as (select id, released_hold_label is distinct from hold_label as unreleased from support_databases where hold_label is not null for update)
      update support_databases b set hold_label = null from held where b.id = held.id returning held.unreleased`);
    const databases = dropped.rows.filter(({ unreleased }) => unreleased).length;
    if (databases === 0) return;
    await ctx.db.execute(sql`update support_deliveries d set reason = null where d.reason = ${RESTORED} and ((${waits}) or (${isAsked}))`);
    ctx.log.warn({ databases }, 'INLET_EMAIL_HOLD was removed before these support databases were released: the replies they held leave by email now, but those that were due more than a day ago, which have failed');
    return;
  }
  await ctx.db.execute(sql`update support_databases set released_hold_label = null, hold_label = null where ${label} in (released_hold_label, hold_label) and hold_labels_in is distinct from ${here}`);
  await ctx.db.execute(sql`
    update support_databases set released_hold_label = ${label}, hold_labels_in = ${here}
     where released_hold_label is null and hold_label is null and hold_labels_in is null
       and exists (select 1 from email_databases where ${label} in (released_hold_label, hold_label) and hold_labels_in = ${here})`);
  const due = await ctx.db.execute<{ id: string }>(sql`select id from support_databases where hold_label is distinct from ${label} and released_hold_label is distinct from ${label} order by id`);
  for (const { id } of due.rows) await ctx.db.transaction((tx) => hold(tx, id, label));
  // The server may have been stopped for days, and the passes that give up run at once.
  await keepDue(ctx);
  const held = await ctx.db.$count(supportDatabases, sql`${supportDatabases.releasedHoldLabel} is distinct from ${label}`);
  if (held > 0) ctx.log.warn({ label, held }, 'INLET_EMAIL_HOLD is set: no reply leaves by email and no webhook is sent from a support database that is held, until an Admin releases it');
}

async function hold(tx: Db, id: string, label: string): Promise<void> {
  await tx.execute(sql`select 1 from support_databases where id = ${id} for no key update`);
  // Another server that started at the same time was first.
  const { rows } = await tx.execute(sql`select 1 from support_databases where id = ${id} and ${label} in (released_hold_label, hold_label)`);
  if (rows.length > 0) return;
  await tx.execute(sql`
    with alive as (select greatest(b.updated_at, b.created_at,
        (select max(last_entry_at) from support_conversations where support_database_id = b.id), (select max(state_at) from support_deliveries where support_database_id = b.id),
        (select max(received_at) from email_inbound_mail where consumer_database_id = b.id),
        (select created_at from support_activity where support_database_id = b.id order by id desc limit 1)) as at from support_databases b where b.id = ${id})
    update support_databases b set hold_label = ${label}, hold_labels_in = ${here}, hold_last_activity_at = alive.at, hold_since = greatest(now(), alive.at) from alive where b.id = ${id}`);
  // Of what waited nobody knows from now on, and what a person decides is after it: the release changes no date. What was in doubt was so already, and may have been decided.
  await tx.execute(sql`update support_deliveries d set reason = ${RESTORED}, state_at = case when d.state = 'waiting' then (select hold_since from support_databases where id = ${id}) else d.state_at end where d.support_database_id = ${id} and ((${waits}) or (${isAsked}))`);
}

/**
 * What waited in the backup may have left: neither it nor its message leaves by itself. For the release, and for whoever closes the channel before it, alone with the support database.
 * Its messages too: where the email database is still held, one that is sent again by a person would otherwise leave beside the first if the label is taken away.
 */
export async function doubtRestored(tx: Db, databaseId: string): Promise<void> {
  const restored = sql`d.support_database_id = ${databaseId} and ${waits} and d.reason = ${RESTORED}`;
  await tx.execute(sql`select id from email_databases where id in (select g.email_database_id from support_deliveries d join email_messages g on g.id = d.message_id where ${restored}) order by id for key share`);
  const { rows: queued } = await tx.execute<{ id: string }>(sql`select distinct g.id from support_deliveries d join email_messages g on g.id = d.message_id where ${restored} and g.state in ('pending', 'queued', 'sending')`);
  const messages = await lockMessages(tx, queued.map(({ id }) => id));
  await writeMessages(tx, messages.flatMap((before) => (before.state === 'pending' || before.state === 'queued' || before.state === 'sending' ? [{ before, patch: { state: 'unknown' as const, stateReason: RESTORED, leaseExpiresAt: null, waitReason: null } }] : [])));
  // One whose message had its outcome in the backup, and which no pass had told of, is told as any other (`missedNews`).
  await tx.execute(sql`update support_deliveries d set state = 'unknown' where ${restored} and not exists (select 1 from email_messages g where g.id = d.message_id and g.state <> 'unknown')`);
}

// --- What a person reads ----------------------------------------------------------------------------------------

const HELD_NOTICE =
  'This support database was restored from a backup, or its server was started as if it had been. No reply leaves it by email, and no webhook is sent. Those that waited when the backup was taken may have left since, so releasing marks them as unknown and sends none of them: a person looks at each, and sends it again or solves its conversation. Replies written since the restart leave at the release, and so do the webhooks that wait, under the IDs they had: a receiver that has one already drops it. What people wrote by email after the last activity in the backup may be missing, since the mail provider deletes what Inlet took: ask them to write again if they mention a message you do not have.';

const CONVERSATIONS_SHOWN = 50;

/**
 * Of the deliveries, entries and conversations of a query: nobody knows whether it left, and nobody has decided. Somebody of the team has once they solve the conversation, which is how a person says no,
 * or answer again; not Inlet, which solves by itself, nor by a reply that is in doubt like this one. What its person has read in the application has reached them, and nobody else.
 */
const undecided = sql`${d.channel} = 'email' and ${d.reason} = ${RESTORED} and ${d.state} in ('waiting', 'unknown')
  and not exists (select 1 from support_participants r, support_participants p where p.id = ${d.participantId} and p.added_at is null and r.conversation_id = ${e.conversationId} and r.is_requester
    and (${e.readBeforeMerge} or ${e.clientPosition} <= r.read_client_position))
  and not exists (select 1 from support_entries a where a.conversation_id = ${e.conversationId} and a.created_at > ${d.stateAt} and (
    (a.activity_kind = 'state_changed' and a.details ->> 'to' = 'solved' and coalesce(a.user_id, a.credential_id) is not null)
    or (a.kind = 'reply' and a.id <> ${e.id} and not exists (select 1 from support_deliveries o where o.entry_id = a.id and o.reason = ${RESTORED}))))`;

export async function readSupportHold(ctx: AppContext, databaseId: string) {
  const [found] = await ctx.db.select({ row: supportDatabases, email: emailDatabases }).from(supportDatabases).leftJoin(emailDatabases, eq(emailDatabases.id, supportDatabases.emailDatabaseId)).where(eq(supportDatabases.id, databaseId));
  if (!found) throw databaseNotFound();
  const { row, email } = found;
  const held = isHeld(ctx, row);
  const label = ctx.env.INLET_EMAIL_HOLD || null;
  // Made or upgraded under the label, it was never held.
  const was = label !== null && row.holdLabel === label;
  const [counts] = (await ctx.db.execute<{ backup: number; since: number }>(sql`
    select count(distinct d.entry_id) filter (where d.state = 'waiting' and d.reason = ${RESTORED})::int as backup, count(distinct d.entry_id) filter (where d.state = 'waiting' and d.reason is distinct from ${RESTORED})::int as since
      from support_deliveries d where d.support_database_id = ${databaseId} and d.channel = 'email'`)).rows as [{ backup: number; since: number }];
  const webhooks = held ? await ctx.db.$count(supportWebhookDeliveries, sql`${supportWebhookDeliveries.status} = 'pending' and ${supportWebhookDeliveries.endpointId} in (select id from support_webhook_endpoints where support_database_id = ${databaseId})`) : 0;
  const asked = await ctx.db
    .select({ id: c.id, number: c.number, subject: c.subject, entryIds: sql<string[]>`array_agg(distinct ${e.id})`, replies: sql<number>`(sum(count(distinct ${e.id})) over ())::int` })
    .from(d).innerJoin(e, eq(e.id, d.entryId)).innerJoin(c, eq(c.id, e.conversationId))
    .where(and(eq(d.supportDatabaseId, databaseId), undecided))
    .groupBy(c.id).orderBy(asc(c.number)).limit(CONVERSATIONS_SHOWN);
  return {
    held, label, since: was ? row.holdSince : null, lastActivityAt: was ? row.holdLastActivityAt : null,
    mailMissing: was && row.holdLastActivityAt && row.holdSince ? { from: row.holdLastActivityAt, until: row.holdSince } : null,
    waiting: held ? { fromBackup: counts.backup, acceptedSince: counts.since, webhooks } : null,
    toDecide: { replies: asked[0]?.replies ?? 0, conversations: asked.map(({ replies: _, ...one }) => one) },
    emailDatabaseHeld: email !== null && isHeld(ctx, email),
    notice: held ? HELD_NOTICE : null,
  };
}

// --- The release ---------------------------------------------------------------------------------------------------

/**
 * Lets replies leave by email again, once the email database is released too, in whichever order. The whole of it in one transaction, alone with the database, as unlinking is.
 *
 * ponytail: what waited in a backup is what some seconds, or a provider that did not answer, had kept. In batches, as the release of an email database, if somebody ever has thousands.
 */
export async function releaseSupportHold(ctx: AppContext, databaseId: string, principal: Principal, label: string): Promise<void> {
  if (principal.kind === 'credential') throw personOnly('release a support database that was restored');
  const current = ctx.env.INLET_EMAIL_HOLD;
  if (current === '') throw apiError('sending_state_conflict', 'Nothing is held: this server was started without INLET_EMAIL_HOLD.');
  if (label !== current) throw apiError('confirmation_mismatch', `This server holds email under the label ${current}. Repeat it as \`label\` to release this support database.`);
  await ctx.db.transaction(async (tx) => {
    if ((await lockSoon(tx, sql`select id from support_databases where id = ${databaseId} for update`)).length === 0) throw databaseNotFound();
    const [row] = await tx.select().from(supportDatabases).where(eq(supportDatabases.id, databaseId));
    if (!row || row.releasedHoldLabel === label) return;
    await doubtRestored(tx, databaseId);
    const unknown = await tx.execute<{ n: number }>(sql`select count(distinct d.entry_id)::int as n from support_deliveries d where d.support_database_id = ${databaseId} and d.state = 'unknown' and d.reason = ${RESTORED}`);
    await tx.update(supportDatabases).set({ releasedHoldLabel: label, holdLabelsIn: here }).where(eq(supportDatabases.id, databaseId));
    await recordSupportActivity(tx, { databaseId, kind: 'restore_released', principal, details: { label, lastActivityAt: row.holdLastActivityAt?.toISOString() ?? null, heldSince: row.holdSince?.toISOString() ?? null, unknown: unknown.rows[0]!.n } });
  });
}
