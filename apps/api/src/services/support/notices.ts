import { sql, type SQL } from 'drizzle-orm';
import type { SupportNotificationKind } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { notificationDeliveries, type SupportConversationRow } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { recordSupportActivity, type SupportActivityKind } from './activity.js';

/**
 * What Slack is told of a support database (SU-130 to SU-132): one row in the queue, written in the
 * transaction of what it announces (FR-158), while notifications are on and its kind is not switched off.
 * It holds IDs. `support-slack-message.ts` words it, from what is true when it leaves.
 *
 * What a person's message calls here waits for no lock but those its transaction has: nobody waits
 * for an announcement.
 */

type ConversationKind = Extract<SupportNotificationKind, 'support_conversation_opened' | 'support_person_replied' | 'support_assigned' | 'support_late'>;
type ActivityKind = Exclude<SupportNotificationKind, 'support_conversation_opened' | 'support_person_replied'>;

export const isOn = (databaseId: string | SQL, kind: SupportNotificationKind): SQL =>
  sql`exists (select 1 from slack_notifications where feedback_database_id = ${databaseId} and enabled and webhook_url is not null and not ${kind} = any(muted_kinds))`;

/**
 * Under the conversation's lock, so that of two messages at once the second finds what the first queued. Nothing is
 * announced of one in Filtered (SU-063). Messages within two minutes of an announced one make no other; neither an assignment nor a long wait is a message.
 */
export async function announceConversation(tx: Db, databaseId: string, kind: ConversationKind, conversationId: string): Promise<void> {
  const isMessage = kind === 'support_conversation_opened' || kind === 'support_person_replied';
  const announced = sql`exists (
    select 1 from notification_deliveries d where d.support_conversation_id = ${conversationId}
       and d.kind in ('support_conversation_opened', 'support_person_replied') and d.created_at > now() - interval '2 minutes')`;
  await tx.execute(sql`
    insert into notification_deliveries (kind, support_conversation_id, support_assignee_id, feedback_database_id)
    select ${kind}::inlet_delivery_kind, id, ${kind === 'support_assigned' ? sql`assignee_id` : sql`null`}, support_database_id from support_conversations
     where id = ${conversationId} and support_database_id = ${databaseId} and filtered_reason is null and ${isOn(databaseId, kind)}
       ${isMessage ? sql`and not ${announced}` : sql``}`);
}

/** A person's message, before it changes the state: to a conversation that waits for the team already, it is no news. */
export async function announceMessage(tx: Db, { id, supportDatabaseId, state }: SupportConversationRow): Promise<void> {
  if (state === 'waiting' || state === 'solved') await announceConversation(tx, supportDatabaseId, 'support_person_replied', id);
}

const queueActivity = (tx: Db, databaseId: string, kind: ActivityKind, activityId: number, at: SQL = sql`now()`) =>
  tx.insert(notificationDeliveries).values({ kind, supportActivityId: activityId, feedbackDatabaseId: databaseId, nextAttemptAt: at });

async function announces(tx: Db, databaseId: string, kind: ActivityKind): Promise<boolean> {
  const { rows } = await tx.execute<{ on: boolean }>(sql`select ${isOn(databaseId, kind)} as "on"`);
  return rows[0]!.on;
}

/** Of what the log records whether or not Slack is told. */
export async function announceActivity(tx: Db, databaseId: string, kind: ActivityKind, activityId: number): Promise<void> {
  if (await announces(tx, databaseId, kind)) await queueActivity(tx, databaseId, kind, activityId);
}

/** An activity that is there to be announced: written only with its delivery, so that nothing is used up while Slack is off. */
async function recordAndAnnounce(tx: Db, databaseId: string, kind: ActivityKind, activity: { kind: SupportActivityKind; principal: Principal | null; subjectId?: string; details?: Record<string, unknown> }, at?: SQL): Promise<number | null> {
  if (!(await announces(tx, databaseId, kind))) return null;
  const id = await recordSupportActivity(tx, { databaseId, ...activity });
  await queueActivity(tx, databaseId, kind, id, at);
  return id;
}

/** SU-130: that the email channel stopped working, or with null that it works again. */
export async function announceChannel(tx: Db, databaseId: string, code: string | null): Promise<void> {
  await recordAndAnnounce(tx, databaseId, 'support_channel_problem', code === null ? { kind: 'channel_recovered', principal: null } : { kind: 'channel_problem', principal: null, details: { code } });
}

/** Longer than from one conversation of a selection to the next. */
const SELECTION_GAP = sql`clock_timestamp() + interval '5 seconds'`;

/**
 * SU-088: a selection makes one announcement, or two hundred messages at one a second would hold back every other
 * database's. Called for each conversation that changed hands, in its transaction: the first records the activity, and the
 * next ones count themselves in it while its message has not left. `activityId` is what the last one that was committed answered.
 */
export async function announceSelection(tx: Db, databaseId: string, principal: Principal, assigneeId: string, activityId: number | null): Promise<number | null> {
  if (activityId !== null) {
    const { rowCount } = await tx.execute(sql`update notification_deliveries set next_attempt_at = ${SELECTION_GAP} where support_activity_id = ${activityId} and status = 'pending' and attempts = 0`);
    if (rowCount) {
      await tx.execute(sql`update support_activity set details = jsonb_set(details, '{count}', to_jsonb((details ->> 'count')::int + 1)) where id = ${activityId}`);
      return activityId;
    }
  }
  return recordAndAnnounce(tx, databaseId, 'support_assigned', { kind: 'conversations_assigned', principal, subjectId: assigneeId, details: { count: 1 } }, SELECTION_GAP);
}

/** SU-124, SU-130: one by itself, several by their number. `waits`: when the first and the last of them began, by which they are counted when the message leaves. */
export async function announceLateConversations(tx: Db, databaseId: string, ids: readonly string[], waits: { since: string; until: string }): Promise<void> {
  if (ids.length === 1) return announceConversation(tx, databaseId, 'support_late', ids[0]!);
  await recordAndAnnounce(tx, databaseId, 'support_late', { kind: 'conversations_late', principal: null, details: { count: ids.length, ...waits } });
}

/**
 * SU-041: together, once for an episode, which ends when an hour passes without another: `lastAt` is of the last one held.
 * An activity whose delivery is gone told nobody, and is no episode. In the transaction that holds this conversation,
 * which has the database's row since it took its number: two are never both the first. `mail_held`: the same of too much mail (SU-063).
 */
export async function announceHeld(tx: Db, { supportDatabaseId: databaseId }: SupportConversationRow, kind: 'conversations_held' | 'mail_held' = 'conversations_held'): Promise<void> {
  const { rowCount } = await tx.execute(sql`
    update support_activity set details = jsonb_build_object('lastAt', now())
     where id = (select id from support_activity where support_database_id = ${databaseId} and kind = ${kind} order by id desc limit 1)
       and (details ->> 'lastAt')::timestamptz > now() - interval '1 hour'
       and exists (select 1 from notification_deliveries d where d.support_activity_id = support_activity.id)`);
  if (rowCount) return;
  await recordAndAnnounce(tx, databaseId, 'support_held', { kind, principal: null, details: { lastAt: new Date().toISOString() } });
}

/**
 * SU-130: at most once an hour in a database, from the last that was sent. One made within that hour waits for its end, and
 * one delivery is enough for all that come: it counts what waits when it leaves. A delivery that the worker has taken may
 * have counted already, so it is not relied on: it is locked here, or passed over, and the worker passes over what is locked.
 *
 * The advisory lock is the last of its transaction, and of proposals alone: of two at once, one waits for the other and finds what it queued.
 */
export async function announceProposal(tx: Db, { supportDatabaseId: databaseId, filteredReason }: SupportConversationRow): Promise<void> {
  if (filteredReason) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.support.proposals ${databaseId}`}, 0))`);
  // One waits and one is being sent at most, but for those that failed.
  const latest = sql`(select id from support_activity where support_database_id = ${databaseId} and kind = 'replies_proposed' order by id desc limit 10)`;
  const { rows: waiting } = await tx.execute(sql`select id from notification_deliveries where support_activity_id in ${latest} and status = 'pending' and attempts = 0 for update skip locked`);
  if (waiting.length > 0) return;
  const at = sql`greatest(now(), (select max(case status when 'sent' then sent_at when 'pending' then now() end) + interval '1 hour' from notification_deliveries where support_activity_id in ${latest}))`;
  await recordAndAnnounce(tx, databaseId, 'support_proposals_waiting', { kind: 'replies_proposed', principal: null }, at);
}
