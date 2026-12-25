import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { newId } from '@inlet/shared';
import { nextState, type SupportCause } from '@inlet/shared/support-core';
import type { Db } from '../../db/index.js';
import {
  supportConversations,
  supportDatabases,
  supportEntries,
  supportEntryColumns,
  supportParticipants,
  type SupportConversationRow,
  type SupportEntryRow,
  type SupportParticipantRow,
} from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';

/**
 * The timeline of a conversation, and the only writer of `support_entries` (SU-016, section 9.3).
 *
 * **Lock order: the database row, then conversations.** `createConversation` updates the database row,
 * for the next number. `lockConversation` takes it `for key share`, which writers of other
 * conversations and new numbers do not wait for, and then the conversation `for update`. Every write
 * to a conversation begins with it, in one transaction.
 *
 * Without that key share, an entry would ask for the database row through its foreign key while it
 * holds the conversation, and a deletion of the database asks in the other order: a deadlock.
 *
 * **The row a caller holds stays true.** Each function below brings the conversation it is given up to
 * date with what it wrote, so several can follow one another. A caller that needs what was before
 * (`undo`, SU-082) copies it first.
 *
 * What the person sees is remembered (live.ts): the caller calls `personSees` once it has committed.
 */

export type Actor = { kind: 'person'; participantId: string } | { kind: 'user'; id: string } | { kind: 'key'; id: string } | { kind: 'inlet' };

/** SU-016. Every piece adds the kinds of what it records. */
export type ConversationActivityKind = 'state_changed' | 'snooze_ended';

type ConversationInsert = typeof supportConversations.$inferInsert;
type ParticipantInsert = typeof supportParticipants.$inferInsert;

export type NewConversation = Pick<ConversationInsert, 'source' | 'subject'> &
  Partial<Pick<ConversationInsert, 'state' | 'assigneeId' | 'priority' | 'language' | 'sourceLabel' | 'filteredReason' | 'continues' | 'appVersion' | 'attributes'>> & {
    /** Section 9.2: the first context, and the latest until another comes. */
    context?: Record<string, unknown> | null;
    requester: Partial<Pick<ParticipantInsert, 'deviceId' | 'userId' | 'userIdVerified' | 'email' | 'emailCertainty' | 'name' | 'installationId' | 'sessionId'>>;
    /** `limits.supportConversationsMax`. */
    limit: number;
  };

/** SU-037: all three or none. `authorKey` says whose message ID it is, and a repeat meets the unique index. */
type Sent = { authorKey: string; clientMessageId: string; clientPayloadHash: string };
type TeamAuthor = Extract<Actor, { kind: 'user' | 'key' }>;
type TeamText = { author: TeamAuthor; authorName?: string | null; text: string; markdown: string; preparedByCredentialId?: string | null; sent?: Sent };

/** What `appendEntry` takes. An activity is written by `appendActivity`, and carries no text. `limit` is `limits.supportEntriesMax`. */
export type NewEntry = { limit: number } & (
  | { kind: 'message'; participantId: string; authorName?: string | null; text: string; sent?: Sent }
  | (TeamText & { kind: 'reply'; leavesAt: Date; undo?: Record<string, unknown> | null })
  | (TeamText & { kind: 'note' })
);

const notFound = () => apiError('conversation_not_found', 'That conversation does not exist.');

/**
 * SU-010. The number is taken under the database's row lock, so it has no gap: one opening at a time
 * per database, for the length of its transaction. The first entry is the caller's to append.
 */
export async function createConversation(
  tx: Db,
  databaseId: string,
  { requester, context = null, limit, ...values }: NewConversation,
): Promise<{ conversation: SupportConversationRow; requester: SupportParticipantRow }> {
  const [database] = await tx
    .update(supportDatabases)
    .set({ nextNumber: sql`${supportDatabases.nextNumber} + 1` })
    .where(eq(supportDatabases.id, databaseId))
    .returning({ nextNumber: supportDatabases.nextNumber });
  if (!database) throw apiError('support_database_not_found', 'That support database does not exist.');
  const number = database.nextNumber - 1;

  // SU-005, SU-041: what is filtered neither meets the limit nor counts toward it. The number bounds the
  // count, so nothing is counted before that many were opened.
  // ponytail: past that, every opening counts them under the lock; a counter on the database if one ever gets there.
  if (!values.filteredReason && number > limit) {
    const held = await tx.$count(supportConversations, and(eq(supportConversations.supportDatabaseId, databaseId), isNull(supportConversations.filteredReason)));
    if (held >= limit) {
      throw apiError('support_limit_reached', `This support database holds ${limit.toLocaleString('en-US')} conversations, the most this deployment allows (INLET_SUPPORT_CONVERSATIONS_MAX).`);
    }
  }

  const now = new Date();
  const [conversation] = await tx
    .insert(supportConversations)
    .values({
      ...values,
      id: newId('conversation'),
      supportDatabaseId: databaseId,
      number,
      stateSince: now,
      solvedAt: values.state === 'solved' ? now : null,
      filteredAt: values.filteredReason ? now : null,
      firstContext: context,
      latestContext: context,
      lastEntryAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const [participant] = await tx
    .insert(supportParticipants)
    .values({ ...requester, id: newId('conversationParticipant'), supportDatabaseId: databaseId, conversationId: conversation!.id, isRequester: true, createdAt: now })
    .returning();
  return { conversation: conversation!, requester: participant! };
}

/**
 * The conversation, locked until the transaction ends, or the one it was merged into (SU-017):
 * compare the ID of the answer when it matters. Two conversations in one transaction are locked in
 * the order of their IDs.
 */
export async function lockConversation(tx: Db, databaseId: string, conversationId: string): Promise<SupportConversationRow> {
  await tx.execute(sql`select id from support_databases where id = ${databaseId} for key share`);
  // The link is read before the lock, so that nobody waits for the target while holding what led there.
  const lock = async (id: string) => {
    const [row] = await tx
      .select()
      .from(supportConversations)
      .where(
        and(
          eq(supportConversations.supportDatabaseId, databaseId),
          sql`${supportConversations.id} = coalesce((select c.merged_into from support_conversations c where c.id = ${id} and c.support_database_id = ${databaseId}), ${id})`,
        ),
      )
      .for('update');
    return row;
  };
  let row = await lock(conversationId);
  // Merged by the transaction this one waited for.
  if (row?.mergedInto) row = await lock(row.id);
  if (!row || row.mergedInto) throw notFound();
  return row;
}

type ConversationSet = PgUpdateSetSource<typeof supportConversations>;

/** Writes to a conversation under its lock, and to the row its caller holds. */
async function update(tx: Db, conversation: SupportConversationRow, set: ConversationSet): Promise<void> {
  const [row] = await tx
    .update(supportConversations)
    .set({ updatedAt: new Date(), ...set })
    .where(eq(supportConversations.id, conversation.id))
    .returning();
  if (!row) throw notFound();
  Object.assign(conversation, row);
}

type EntryValues = Omit<typeof supportEntries.$inferInsert, 'id' | 'supportDatabaseId' | 'conversationId' | 'position' | 'clientPosition' | 'createdAt'>;

/** Takes the next position, and the next one the person sees for their own message, and writes the entry. */
async function write(tx: Db, conversation: SupportConversationRow, entry: EntryValues): Promise<SupportEntryRow> {
  const seen = entry.kind === 'message';
  // Read under the lock: the clock of the transaction would be that of its start, before it waited.
  const now = new Date();
  await update(tx, conversation, {
    lastPosition: sql`${supportConversations.lastPosition} + 1`,
    lastEntryAt: now,
    ...(seen
      ? {
          lastClientPosition: sql`${supportConversations.lastClientPosition} + 1`,
          lastPersonAt: now,
          awaitingSince: conversation.awaitingSince ?? now,
        }
      : {}),
  });
  const [row] = await tx
    .insert(supportEntries)
    .values({
      ...entry,
      id: newId('conversationEntry'),
      supportDatabaseId: conversation.supportDatabaseId,
      conversationId: conversation.id,
      position: conversation.lastPosition,
      clientPosition: seen ? conversation.lastClientPosition : null,
      createdAt: now,
    })
    .returning(supportEntryColumns);
  return row!;
}

const authorOf = (actor: Actor) => ({
  participantId: actor.kind === 'person' ? actor.participantId : null,
  userId: actor.kind === 'user' ? actor.id : null,
  credentialId: actor.kind === 'key' ? actor.id : null,
});

/**
 * A message, a reply or a note, under the lock of `lockConversation` or in the transaction that
 * created the conversation.
 *
 * **A message from the person is the one thing that starts the wait** (`awaiting_since`, when none
 * runs: SU-124) **and it ends any snooze** (SU-015): this function does both, for every caller. The
 * state is the caller's, by `applyCause(…, 'person_message', …)`, because of the 30 days of SU-013.
 * A reply changes nothing here but the timeline: it ends the wait where it is sent (SU-082).
 */
export async function appendEntry(tx: Db, conversation: SupportConversationRow, { limit, ...entry }: NewEntry): Promise<SupportEntryRow> {
  // SU-005. The last position is how many entries were written, activities and those deleted since included.
  if (conversation.lastPosition >= limit) {
    throw apiError('support_limit_reached', `This conversation holds ${limit.toLocaleString('en-US')} entries, the most this deployment allows (INLET_SUPPORT_ENTRIES_MAX).`);
  }
  if (entry.kind === 'message') {
    const { sent, ...message } = entry;
    const row = await write(tx, conversation, { ...message, ...sent, channel: 'app' });
    await endSnooze(tx, conversation, { kind: 'person', participantId: entry.participantId });
    return row;
  }
  const { author, sent, ...text } = entry;
  return write(tx, conversation, { ...text, ...sent, ...authorOf(author), channel: entry.kind === 'reply' ? 'app' : null });
}

/**
 * SU-016: who did what. `details` holds IDs and values, before and after. It is never refused for the
 * limit of SU-005, though it counts toward it: a full conversation must still be solved and assigned.
 */
export async function appendActivity(tx: Db, conversation: SupportConversationRow, actor: Actor, kind: ConversationActivityKind, details: Record<string, unknown> = {}): Promise<void> {
  await write(tx, conversation, { kind: 'activity', ...authorOf(actor), activityKind: kind, details });
}

/** SU-015: ends the snooze there is, with its activity. `details` says why, when it is not the actor's doing. */
export async function endSnooze(tx: Db, conversation: SupportConversationRow, actor: Actor, details?: Record<string, unknown>): Promise<void> {
  if (!conversation.snoozedUntil && !conversation.snoozedUntilReply) return;
  await update(tx, conversation, { snoozedUntil: null, snoozedUntilReply: false });
  await appendActivity(tx, conversation, actor, 'snooze_ended', details);
}

/**
 * SU-012, by `nextState`. A cause that leaves the state writes nothing. Solving ends the wait (SU-124)
 * and the snooze (SU-015); leaving `solved` is a reopening, whatever for.
 */
export async function applyCause(tx: Db, conversation: SupportConversationRow, cause: SupportCause, actor: Actor): Promise<SupportConversationRow> {
  const from = conversation.state;
  const to = nextState(from, cause);
  if (to === from) return conversation;
  const now = new Date();
  await update(tx, conversation, {
    state: to,
    stateSince: now,
    ...(to === 'solved' ? { solvedAt: now, awaitingSince: null } : {}),
    ...(from === 'solved' ? { timesReopened: sql`${supportConversations.timesReopened} + 1` } : {}),
  });
  await appendActivity(tx, conversation, actor, 'state_changed', { from, to, cause });
  if (to === 'solved') await endSnooze(tx, conversation, actor);
  return conversation;
}

/**
 * SU-082: a reply whose ten seconds are over becomes visible to the person, after everything they can
 * see already. Under the conversation's lock. Null when there is nothing to release: it was, it is not
 * due at `now`, or it was taken back.
 */
export async function releaseEntry(tx: Db, conversation: SupportConversationRow, entryId: string, now: Date): Promise<SupportEntryRow | null> {
  const clientPosition = conversation.lastClientPosition + 1;
  const [row] = await tx
    .update(supportEntries)
    .set({ clientPosition, releasedAt: now })
    .where(
      and(
        eq(supportEntries.id, entryId),
        eq(supportEntries.conversationId, conversation.id),
        eq(supportEntries.kind, 'reply'),
        isNull(supportEntries.releasedAt),
        lte(supportEntries.leavesAt, now),
      ),
    )
    .returning(supportEntryColumns);
  if (!row) return null;
  await update(tx, conversation, { lastClientPosition: clientPosition });
  return row;
}
