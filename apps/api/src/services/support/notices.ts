import { and, eq, gt, ne, sql, type SQL } from 'drizzle-orm';
import type { SupportNotificationKind } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { supportActivity, supportConversations, type SupportConversationRow } from '../../db/schema.js';
import { recordSupportActivity } from './activity.js';

/**
 * What Slack is told of a support database (SU-130 to SU-132): one row in the queue, written in the
 * transaction of what it announces (FR-158), while notifications are on and its kind is not switched off.
 * It holds IDs. `support-slack-message.ts` words it, from what is true when it leaves.
 *
 * What a person's message calls here is one statement each that waits for no lock but those its
 * transaction has: nobody waits for an announcement.
 */

type ConversationKind = Extract<SupportNotificationKind, 'support_conversation_opened' | 'support_person_replied' | 'support_assigned'>;
type ActivityKind = Exclude<SupportNotificationKind, ConversationKind>;

const isOn = (databaseId: string, kind: SupportNotificationKind): SQL =>
  sql`exists (select 1 from slack_notifications where feedback_database_id = ${databaseId} and enabled and webhook_url is not null and not ${kind} = any(muted_kinds))`;

/**
 * Under the conversation's lock, so that of two messages at once the second finds what the first queued. Nothing is
 * announced of one in Filtered (SU-063). Messages within two minutes of an announced one make no other; an assignment is no message.
 */
export async function announceConversation(tx: Db, databaseId: string, kind: ConversationKind, conversationId: string): Promise<void> {
  const announced = sql`exists (
    select 1 from notification_deliveries d where d.support_conversation_id = ${conversationId}
       and d.kind in ('support_conversation_opened', 'support_person_replied') and d.created_at > now() - interval '2 minutes')`;
  await tx.execute(sql`
    insert into notification_deliveries (kind, support_conversation_id, feedback_database_id)
    select ${kind}::inlet_delivery_kind, id, support_database_id from support_conversations
     where id = ${conversationId} and support_database_id = ${databaseId} and filtered_reason is null and ${isOn(databaseId, kind)}
       ${kind === 'support_assigned' ? sql`` : sql`and not ${announced}`}`);
}

/** A person's message, before it changes the state: to a conversation that waits for the team already, it is no news. */
export async function announceMessage(tx: Db, { id, supportDatabaseId, state }: SupportConversationRow): Promise<void> {
  if (state === 'waiting' || state === 'solved') await announceConversation(tx, supportDatabaseId, 'support_person_replied', id);
}

export async function announceActivity(tx: Db, databaseId: string, kind: ActivityKind, activityId: number): Promise<void> {
  await tx.execute(sql`
    insert into notification_deliveries (kind, support_activity_id, feedback_database_id)
    select ${kind}::inlet_delivery_kind, ${activityId}::int, ${databaseId} where ${isOn(databaseId, kind)}`);
}

/**
 * SU-041: together, once for an episode, which ends when an hour passes without another. In the transaction that
 * holds this one, which has the database's row since it took its number: two are never both the first.
 */
export async function announceHeld(tx: Db, { id, supportDatabaseId: databaseId }: SupportConversationRow): Promise<void> {
  const c = supportConversations;
  const [another] = await tx
    .select({ id: c.id })
    .from(c)
    .where(and(eq(c.supportDatabaseId, databaseId), eq(c.filteredReason, 'held'), gt(c.filteredAt, sql`now() - interval '1 hour'`), ne(c.id, id)))
    .limit(1);
  if (another) return;
  await announceActivity(tx, databaseId, 'support_held', await recordSupportActivity(tx, { databaseId, kind: 'conversations_held', principal: null }));
}

/**
 * SU-130: at most once an hour in a database. The last lock of its transaction, and of proposals alone: of two at
 * once, one waits for the other and finds what it recorded.
 *
 * ponytail: it looks through the activity log of the database; an index by kind if a log ever gets long.
 */
export async function announceProposal(tx: Db, { supportDatabaseId: databaseId, filteredReason }: SupportConversationRow): Promise<void> {
  if (filteredReason) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.support.proposals ${databaseId}`}, 0))`);
  const a = supportActivity;
  const lately = and(eq(a.supportDatabaseId, databaseId), eq(a.kind, 'replies_proposed'), gt(a.createdAt, sql`now() - interval '1 hour'`));
  if ((await tx.select({ id: a.id }).from(a).where(lately).limit(1)).length > 0) return;
  await announceActivity(tx, databaseId, 'support_proposals_waiting', await recordSupportActivity(tx, { databaseId, kind: 'replies_proposed', principal: null }));
}
