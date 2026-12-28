import { and, asc, desc, eq, gt, inArray, isNull, lte, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { newId } from '@inlet/shared';
import { nextState, type ClientAttachment, type SupportCause } from '@inlet/shared/support-core';
import type { Db } from '../../db/index.js';
import {
  supportAttachments,
  supportConversations,
  supportCrashLinks,
  supportDatabases,
  supportEntries,
  supportEntryColumns,
  supportParticipants,
  supportReadMarkers,
  type ReplyUndo,
  type SupportAttachmentRow,
  type SupportConversationRow,
  type SupportEntryRow,
  type SupportParticipantRow,
} from '../../db/schema.js';
import type { AppContext } from '../../context.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { departureNow, type Departure } from './members.js';
import { reached, situationOf, stateToTell, unsnoozed, type Unseen } from './undo.js';
import { standingsOf, tellChanges } from './webhook-events.js';

/**
 * The timeline of a conversation, and the only writer of `support_entries` (SU-016, section 9.3).
 *
 * **Lock order.** Every write to a conversation begins with `lockConversation`, in one transaction: the
 * database row `for key share`, then the conversation `for update`. A transaction locks one
 * conversation, or the two of a merge through `lockForMerge`, and never comes back for another. Only a
 * member who leaves takes many, all at once (`unassignAll`).
 *
 * **A transaction that opens a conversation locks no existing one afterwards.** `createConversation`
 * updates the database row, for the next number, and the next opening waits for it. To lock, then
 * open, is fine (SU-013); to open, then lock, is a deadlock with whoever locked that one and opens.
 *
 * The key share does not wait for openings, nor they for it. Without it, an entry would ask for the
 * database row through its foreign key while it holds the conversation, and a deletion of the database
 * asks in the other order: a deadlock.
 *
 * **The row a caller holds stays true.** Each function below brings the conversation it is given up to
 * date with what it wrote, so several can follow one another. A caller that needs what was before
 * (`undo`, SU-082) copies it first.
 *
 * What the person sees is remembered (live.ts): the caller calls `personSees` in a `finally` around its transaction.
 */

export type Actor = { kind: 'person'; participantId: string } | { kind: 'user'; id: string } | { kind: 'key'; id: string } | { kind: 'inlet' };

/** SU-016. Every piece adds the kinds of what it records. */
export type ConversationActivityKind =
  | 'state_changed' | 'assigned' | 'priority_changed' | 'subject_changed' | 'tag_added' | 'tag_removed'
  | 'snoozed' | 'snooze_ended' | 'filtered' | 'restored' | 'merged'
  | 'crash_linked' | 'crash_unlinked' | 'group_regressed'
  /** SU-032, SU-058, SU-065: `participants.ts`. */
  | 'participant_added' | 'participant_removed' | 'address_changed' | 'attached'
  /** SU-050: an answer came by email, and none can leave that way any more. */
  | 'channel_closed'
  /** SU-068, SU-069: `delivery-news.ts`. */
  | 'email_outcome' | 'sent_again'
  /** SU-070, SU-071: `submissions.ts`. */
  | 'opened_from_submission';

type ConversationInsert = typeof supportConversations.$inferInsert;
type ParticipantInsert = typeof supportParticipants.$inferInsert;

export type NewConversation = Pick<ConversationInsert, 'source' | 'subject'> &
  Partial<Pick<ConversationInsert, 'state' | 'assigneeId' | 'priority' | 'language' | 'sourceLabel' | 'filteredReason' | 'continues' | 'appVersion' | 'attributes'>> & {
    /** Section 9.2: the first context, and the latest until another comes. */
    context?: Record<string, unknown> | null;
    requester: Partial<Pick<ParticipantInsert, 'deviceId' | 'userId' | 'userIdVerified' | 'email' | 'emailCertainty' | 'addedBy' | 'name' | 'installationId' | 'sessionId' | 'sessionIds'>>;
    /** `limits.supportConversationsMax`. */
    limit: number;
  };

/** SU-037: all three or none. `authorKey` says whose message ID it is, and a repeat meets the unique index. */
type Sent = { authorKey: string; clientMessageId: string; clientPayloadHash: string };
type TeamAuthor = Extract<Actor, { kind: 'user' | 'key' }>;
type TeamText = { author: TeamAuthor; authorName?: string | null; text: string; markdown: string; preparedByCredentialId?: string | null; sent?: Sent };

/** Images uploaded before, and as whom (`support_attachments.owner_key`). How many is the caller's to check. */
type Attached = { ownerKey: string; ids: string[] };

/** What is stored of a file whose type nobody knows, and what every file but an image is served as: no browser opens it. */
export const UNKNOWN_TYPE = 'application/octet-stream';
/** An attachment as everybody is shown it: its type is that of its bytes, null when nobody knows it, and only an image has a size (SU-060). */
export const attachmentView = ({ id, name, storedType, bytes, width, height }: Pick<SupportAttachmentRow, 'id' | 'name' | 'storedType' | 'bytes' | 'width' | 'height'>): ClientAttachment =>
  ({ id, name, type: storedType === UNKNOWN_TYPE ? null : storedType, bytes, width: width || null, height: height || null });
/** The same of the entry of a query on `support_entries`, in their order. Null for none. The columns are spelled out: a query of one table names its columns alone, and `id` would be the attachment's. */
export const attachmentsSql = sql<ClientAttachment[] | null>`(select json_agg(json_build_object('id', a.id, 'name', a.name, 'type', nullif(a.stored_type, ${UNKNOWN_TYPE}), 'bytes', a.bytes, 'width', nullif(a.width, 0), 'height', nullif(a.height, 0)) order by a.position) from support_attachments a where a.entry_id = support_entries.id)`;

type EntryInsert = typeof supportEntries.$inferInsert;
/** What an entry keeps of the email it came by, written by inbound.ts alone (SU-054 to SU-063). */
export type MailEntry = { /** SU-010: of this message, in the sender's words. */ subject: string | null } & Required<Pick<EntryInsert, 'verdict' | 'senderAddress' | 'mailFault' | 'automatic' | 'foldedReason' | 'foldedText' | 'cc' | 'htmlKey' | 'inboundId' | 'emailMessageId' | 'leftOut'>>;

/**
 * Whether a message counts as one of somebody who takes part: it starts the wait, ends a snooze, makes a proposal old, and lets a key
 * reply again. One of a stranger, an automatic one and a folded one do none of it (SU-057, SU-062, SU-063). `alias` is that of
 * `support_entries` in the query.
 */
const counts = ({ participantId, mail }: { participantId: string | null; mail?: MailEntry }) => participantId !== null && !mail?.automatic && !mail?.foldedReason;
export const countsSql = (alias: string): SQL => {
  const e = sql.raw(alias);
  return sql`(${e}.participant_id is not null and not ${e}.automatic and ${e}.folded_reason is null)`;
};

/** What `appendEntry` takes. An activity is written by `appendActivity`, and carries no text. `limit` is `limits.supportEntriesMax`. */
export type NewEntry = { limit: number; attachments?: Attached } & (
  | {
      kind: 'message'; text: string; sent?: Sent; continues?: string | null; /** SU-074: the key that added it on their behalf. */ preparedByCredentialId?: string;
      /** Null: somebody who is not part of the conversation, or whom nobody knows. */
      participantId: string | null;
      channel?: 'app' | 'email';
      mail?: MailEntry;
      /** False: the person's application is never told that it exists. Whoever takes a message by email decides it, and says it. */
      toClient?: boolean;
    }
  | (TeamText & { kind: 'reply'; leavesAt: Date; undo?: ReplyUndo | null; /** SU-083. For its emails alone. */ signature?: string | null })
  | (TeamText & { kind: 'note' })
);

const notFound = () => apiError('conversation_not_found', 'That conversation does not exist.');
export const databaseNotFound = () => apiError('support_database_not_found', 'That support database does not exist.');
/** One answer for an image that does not exist, is not theirs, was sent already or waited too long. */
export const attachmentNotFound = () => apiError('attachment_not_found', 'That image does not exist, or can no longer be used.');
/** Section 7.1: how long an uploaded image waits for its message. */
export const UPLOAD_USABLE_MS = 3_600_000;

/** SU-005: room for one more conversation in the inbox. One that was merged is no conversation any more. Under the database's row lock. */
export async function requireRoom(tx: Db, databaseId: string, limit: number): Promise<void> {
  const held = await tx.$count(supportConversations, and(eq(supportConversations.supportDatabaseId, databaseId), isNull(supportConversations.filteredReason), isNull(supportConversations.mergedInto)));
  if (held >= limit) {
    throw apiError('support_limit_reached', `This support database holds ${limit.toLocaleString('en-US')} conversations, the most this deployment allows (INLET_SUPPORT_CONVERSATIONS_MAX).`);
  }
}

/**
 * SU-010. The number is taken under the database's row lock, so it has no gap: one opening at a time
 * per database, for the length of its transaction. The first entry is the caller's to append.
 */
export async function createConversation(
  tx: Db,
  databaseId: string,
  { requester, context = null, limit, ...values }: NewConversation,
): Promise<{ conversation: SupportConversationRow; requester: SupportParticipantRow; brought: Map<string, string> }> {
  const [database] = await tx
    .update(supportDatabases)
    .set({ nextNumber: sql`${supportDatabases.nextNumber} + 1` })
    .where(eq(supportDatabases.id, databaseId))
    .returning({ nextNumber: supportDatabases.nextNumber });
  if (!database) throw databaseNotFound();
  const number = database.nextNumber - 1;

  // SU-005, SU-041: what is filtered neither meets the limit nor counts toward it. The number bounds the
  // count, so nothing is counted before that many were opened.
  // ponytail: past that, every opening counts them under the lock; a counter on the database if one ever gets there.
  if (!values.filteredReason && number > limit) await requireRoom(tx, databaseId, limit);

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
  const brought = values.continues ? await bringParticipants(tx, databaseId, values.continues, conversation!.id) : new Map<string, string>();
  return { conversation: conversation!, requester: participant!, brought };
}

/**
 * SU-013: who else takes part goes on in the conversation that goes on: those a member added, and the other addresses that a merge left the
 * person with. Their device too: an address typed there is proven by nobody (`prove` of inbound.ts). What was stored of an installation stays where it was (`asRequester`). Answers the new ID of each.
 */
async function bringParticipants(tx: Db, databaseId: string, fromId: string, conversationId: string): Promise<Map<string, string>> {
  const p = supportParticipants;
  const others = await tx.select().from(p).where(and(eq(p.conversationId, fromId), eq(p.isRequester, false), isNull(p.removedAt)));
  const copies = others.map(({ id: was, email, emailCertainty, name, deviceId, userId, userIdVerified, addedBy, addedAt, mergedFrom }) => ({ was, row: { id: newId('conversationParticipant'), supportDatabaseId: databaseId, conversationId, isRequester: false, email, emailCertainty, name, deviceId, userId, userIdVerified, addedBy, addedAt, mergedFrom } }));
  if (copies.length > 0) await tx.insert(p).values(copies.map(({ row }) => row));
  return new Map(copies.map(({ was, row }) => [was, row.id]));
}

/**
 * Locks rows that a deletion holds until its cascade has ended, which takes a minute for a large database. Whoever waits
 * holds one of the connections of the process, and ten of them would stop all of Inlet: they are told to come back instead.
 * For this statement alone, and never for the connection: what the transaction waits for next is somebody's short write.
 */
export async function lockSoon(tx: Db, query: SQL, ms = 500): Promise<unknown[]> {
  await tx.execute(sql`select set_config('lock_timeout', ${`${ms}ms`}, true)`);
  try {
    const { rows } = await tx.execute(query);
    await tx.execute(sql`set local lock_timeout to default`);
    return rows;
  } catch (error) {
    // lock_not_available. The transaction is over.
    if ((error as { cause?: { code?: string } }).cause?.code !== '55P03') throw error;
    throw new ApiError('support_busy', 'This support database is being deleted, or changed as a whole. Nothing was written: try again in a moment.', undefined, { retryAfterSeconds: 5 });
  }
}

/**
 * What nobody deletes the database under, and what an entry's foreign key asks for again. **Every transaction that writes
 * something of a database begins with it**, or the write waits for a deletion without end (`lockSoon`). It conflicts with a
 * deletion alone. The database may be gone by then, and there is nothing to write to. The client routes give the refusal
 * their own code (routes/support/client.ts).
 */
export async function shareDatabase(tx: Db, databaseId: string): Promise<void> {
  if ((await lockSoon(tx, sql`select id from support_databases where id = ${databaseId} for key share`)).length === 0) throw databaseNotFound();
}

/** One transaction that begins so. */
export const inDatabase = <T>(ctx: AppContext, databaseId: string, work: (tx: Db) => Promise<T>): Promise<T> =>
  ctx.db.transaction(async (tx) => {
    await shareDatabase(tx, databaseId);
    return work(tx);
  });

/**
 * One merge, claim or deletion of conversations at a time per database, until its transaction ends.
 * Each writes the participants and the entries of whole conversations, in its own order: two at once
 * would wait for each other. After `shareDatabase`, and before any conversation, participant or entry.
 */
export const lockWholeConversations = (tx: Db, databaseId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.support.merge ${databaseId}`}, 0))`);

/** The conversation at the end of the merges `conversationId` went through: itself, when it was not merged. */
export const endOf = (databaseId: string, conversationId: string | SQL) => sql`(
  with recursive chain as (
    select id, merged_into from support_conversations where id = ${conversationId} and support_database_id = ${databaseId}
    union
    select c.id, c.merged_into from support_conversations c join chain on c.id = chain.merged_into where c.support_database_id = ${databaseId}
  )
  select id from chain where merged_into is null)`;

async function lockRow(tx: Db, id: string | SQL): Promise<SupportConversationRow> {
  const [row] = await tx.select().from(supportConversations).where(sql`${supportConversations.id} = ${id}`).for('update');
  if (!row) throw notFound();
  return row;
}

/**
 * The conversation, locked until the transaction ends, or the one it was merged into in the end
 * (SU-017): compare the ID of the answer when it matters.
 *
 * The merges are followed before the lock, in the statement that takes it. One that commits while this
 * waits leaves it holding a merged row, and it asks for the next with that in hand. No cycle can come
 * of it, because `merged_into` is written once and never pointed elsewhere:
 * - a writer that waits with something in hand holds merged rows only, and waits for one further along
 *   the same chain, so writers never wait for each other in a circle;
 * - a merge never asks for a merged row: `lockForMerge` finds its two while no other merge can run.
 */
export async function lockConversation(tx: Db, databaseId: string, conversationId: string): Promise<SupportConversationRow> {
  await shareDatabase(tx, databaseId);
  let row = await lockRow(tx, endOf(databaseId, conversationId));
  while (row.mergedInto) row = await lockRow(tx, endOf(databaseId, row.mergedInto));
  return row;
}

/**
 * The two conversations of a merge (SU-017), each the one its ID leads to in the end. **The same row
 * twice, `from.id === into.id`, when both lead to one**: there is nothing to merge, and a link written
 * then would lead to itself. The caller sets `from.mergedInto` to `into.id`, and touches no other link.
 *
 * The first lock of its transaction. One merge at a time per database, by an advisory lock released
 * after the commit: neither of the two can be merged between the look and the lock, so both are locked
 * unmerged, in the order of their IDs. Not by a stronger lock on the database row, which an opening
 * takes: a transaction that locks a conversation, then opens one, would wait for the merge that waits for it.
 */
export async function lockForMerge(tx: Db, databaseId: string, fromId: string, intoId: string): Promise<{ from: SupportConversationRow; into: SupportConversationRow }> {
  await shareDatabase(tx, databaseId);
  await lockWholeConversations(tx, databaseId);
  // A statement of its own, after the wait: it sees what the merge before committed.
  const { rows } = await tx.execute<{ from: string | null; into: string | null }>(sql`select ${endOf(databaseId, fromId)} as "from", ${endOf(databaseId, intoId)} as "into"`);
  const { from, into } = rows[0]!;
  if (!from || !into) throw notFound();
  const locked = new Map<string, SupportConversationRow>();
  for (const id of [...new Set([from, into])].sort()) locked.set(id, await lockRow(tx, id));
  return { from: locked.get(from)!, into: locked.get(into)! };
}

/**
 * A conversation and all those that were merged into it, however many merges ago, to be deleted together:
 * `ids` holds them all. Null when it is gone, or was itself merged into another: such a row goes only with
 * the conversation at the end of its chain, which this never answers in its place.
 *
 * The first lock of its transaction. The merged rows are locked before what they were merged into: a
 * writer that waited for a merge holds the merged row and asks for the next (`lockConversation`), so the
 * other way round the two would wait for each other.
 */
export async function lockForDeletion(tx: Db, databaseId: string, conversationId: string): Promise<{ conversation: SupportConversationRow; ids: string[] } | null> {
  await shareDatabase(tx, databaseId);
  await lockWholeConversations(tx, databaseId);
  const { rows } = await tx.execute<{ id: string }>(sql`
    with recursive whole as (
      select id, 0 as depth from support_conversations where id = ${conversationId} and support_database_id = ${databaseId} and merged_into is null
      union all
      select c.id, whole.depth + 1 from support_conversations c join whole on c.merged_into = whole.id where c.support_database_id = ${databaseId}
    )
    select id from whole order by depth desc, id`);
  let conversation: SupportConversationRow | null = null;
  for (const { id } of rows) conversation = await lockRow(tx, id);
  return conversation && { conversation, ids: rows.map(({ id }) => id) };
}

type ConversationSet = PgUpdateSetSource<typeof supportConversations>;

/** Writes to a conversation under its lock, and to the row its caller holds. */
export async function updateConversation(tx: Db, conversation: SupportConversationRow, set: ConversationSet): Promise<void> {
  const [row] = await tx
    .update(supportConversations)
    .set({ updatedAt: new Date(), ...set })
    .where(eq(supportConversations.id, conversation.id))
    .returning();
  if (!row) throw notFound();
  Object.assign(conversation, row);
}

type EntryValues = Omit<typeof supportEntries.$inferInsert, 'id' | 'supportDatabaseId' | 'conversationId' | 'position' | 'clientPosition' | 'createdAt'>;

/** Takes the next position, and the next one the person sees when the entry is `seen` by them, and writes it. `counts`: as the function of that name. */
async function write(tx: Db, conversation: SupportConversationRow, entry: EntryValues, { seen = false, counts = false } = {}): Promise<SupportEntryRow> {
  // Read under the lock: the clock of the transaction would be that of its start, before it waited.
  const now = new Date();
  await updateConversation(tx, conversation, {
    lastPosition: sql`${supportConversations.lastPosition} + 1`,
    lastEntryAt: now,
    ...(seen ? { lastClientPosition: sql`${supportConversations.lastClientPosition} + 1` } : {}),
    ...(counts ? { lastPersonAt: now, awaitingSince: conversation.awaitingSince ?? now } : {}),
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

/**
 * SU-036: gives an entry the images its author uploaded, in the order given, each once and within the
 * hour, or refuses the whole entry. Locked in the order of their IDs: two entries that name the same ones would wait for each
 * other. Nothing of the storage is touched: the file is kept since it was uploaded (uploads.ts).
 */
async function bindAttachments(tx: Db, entry: SupportEntryRow, { ownerKey, ids }: Attached): Promise<void> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const a = supportAttachments;
  const held = await tx
    .select({ id: a.id })
    .from(a)
    .where(and(inArray(a.id, wanted), eq(a.supportDatabaseId, entry.supportDatabaseId), eq(a.ownerKey, ownerKey), isNull(a.entryId), gt(a.createdAt, new Date(Date.now() - UPLOAD_USABLE_MS))))
    .orderBy(a.id)
    .for('update');
  if (held.length < wanted.length) throw attachmentNotFound();
  await tx.update(a).set({ entryId: entry.id, position: sql`array_position(${sql.param(wanted)}::text[], ${a.id})` }).where(inArray(a.id, wanted));
}

const authorOf = (actor: Actor) => ({
  participantId: actor.kind === 'person' ? actor.participantId : null,
  userId: actor.kind === 'user' ? actor.id : null,
  credentialId: actor.kind === 'key' ? actor.id : null,
});

const entriesFull = (limit: number) =>
  apiError('support_limit_reached', `This conversation holds ${limit.toLocaleString('en-US')} entries, the most this deployment allows (INLET_SUPPORT_ENTRIES_MAX).`);

/** SU-005. The last position bounds how many entries there are, so nothing is counted before it: a merge leaves a gap below them (`joinEntries`). */
export const isFull = async (tx: Db, { id, lastPosition }: SupportConversationRow, limit: number): Promise<boolean> =>
  lastPosition >= limit && (await tx.$count(supportEntries, eq(supportEntries.conversationId, id))) >= limit;

/**
 * A message, a reply or a note, under the lock of `lockConversation` or in the transaction that
 * created the conversation.
 *
 * **A message from the person is the one thing that starts the wait** (`awaiting_since`, when none
 * runs: SU-124) **and it ends any snooze** (SU-015): this function does both, for every caller, unless it
 * came by email and does not count (`counts`). The state is the caller's, by `applyCause(…, 'person_message', …)`, because of the 30 days of SU-013.
 * A reply changes nothing here but the timeline: it ends the wait where it is sent (SU-082).
 */
export async function appendEntry(tx: Db, conversation: SupportConversationRow, { limit, attachments, ...entry }: NewEntry): Promise<SupportEntryRow> {
  if (await isFull(tx, conversation, limit)) throw entriesFull(limit);
  if (entry.kind === 'message') {
    const { sent, mail, channel = 'app', toClient = true, ...message } = entry;
    const { subject = null, ...columns } = mail ?? {};
    const row = await write(tx, conversation, { ...message, ...sent, ...columns, ...(subject !== null && { details: { subject } }), channel }, { seen: toClient, counts: counts(entry) });
    if (attachments) await bindAttachments(tx, row, attachments);
    // SU-055: that the person did it is said only where it is known.
    if (counts(entry)) await (mail && mail.verdict !== 'verified' ? endSnooze(tx, conversation, { kind: 'inlet' }, { entryId: row.id }) : endSnooze(tx, conversation, { kind: 'person', participantId: entry.participantId! }));
    return row;
  }
  const { author, sent, ...text } = entry;
  const row = await write(tx, conversation, { ...text, ...sent, ...authorOf(author), channel: entry.kind === 'reply' ? 'app' : null });
  if (attachments) await bindAttachments(tx, row, attachments);
  return row;
}

/**
 * SU-016: who did what. `details` holds IDs and values, before and after. It is never refused for the
 * limit of SU-005, though it counts toward it: a full conversation must still be solved and assigned.
 */
export async function appendActivity(tx: Db, conversation: SupportConversationRow, actor: Actor, kind: ConversationActivityKind, details: Record<string, unknown> = {}): Promise<void> {
  await write(tx, conversation, { kind: 'activity', ...authorOf(actor), activityKind: kind, details });
}

/** What the replies on their way would restore (SU-082), the latest first. Not those of a conversation merged into this one, nor the one being written, which has none yet. */
async function leavingIn(tx: Db, conversationId: string): Promise<{ id: string; undo: ReplyUndo }[]> {
  const e = supportEntries;
  const rows = await tx.select({ id: e.id, undo: e.undo }).from(e).where(and(eq(e.conversationId, conversationId), eq(e.kind, 'reply'), isNull(e.releasedAt))).orderBy(desc(e.position));
  return rows.flatMap(({ id, undo }) => (undo?.conversationId === conversationId ? [{ id, undo }] : []));
}

/** The snooze is over for the replies on their way too: to take one back restores none. */
export async function forgetSnooze(tx: Db, conversationId: string): Promise<void> {
  for (const { id, undo } of await leavingIn(tx, conversationId)) {
    const without = unsnoozed(undo);
    if (without) await keepUndo(tx, id, without);
  }
}

/**
 * SU-015: whoever or whatever ends the wait, or replaces it, it was over if the group is resolved by then, and a regression is to
 * be told. While the group is open, nobody waits for its return any more. `resolved` is of a caller who has just read it so.
 */
export async function endWait(tx: Db, { id, snoozedGroup }: Pick<SupportConversationRow, 'id' | 'snoozedGroup'>, resolved = false): Promise<void> {
  if (!snoozedGroup) return;
  const l = supportCrashLinks;
  const isResolved = resolved ? undefined : sql`exists (select 1 from crash_groups g where g.id = ${snoozedGroup} and g.state = 'resolved')`;
  await tx.update(l).set({ wokenAt: new Date() }).where(and(eq(l.conversationId, id), eq(l.crashGroupId, snoozedGroup), isResolved));
}

/** SU-015: ends the snooze there is, with its activity. `details` says why, when it is not the actor's doing. */
export async function endSnooze(tx: Db, conversation: SupportConversationRow, actor: Actor, details?: Record<string, unknown>): Promise<void> {
  if (!conversation.snoozedUntil && !conversation.snoozedUntilReply && !conversation.snoozedGroup) return;
  await endWait(tx, conversation, details?.reason === 'group_resolved');
  await updateConversation(tx, conversation, { snoozedUntil: null, snoozedUntilReply: false, snoozedGroup: null });
  await forgetSnooze(tx, conversation.id);
  await appendActivity(tx, conversation, actor, 'snooze_ended', details);
}

/** SU-014: a conversation that is not solved is taken from who may no longer reply, whom a departure left the solved ones. */
async function unassignDeparted(tx: Db, conversation: SupportConversationRow): Promise<void> {
  const from = conversation.assigneeId;
  const reason = from && (await departureNow(tx, conversation.supportDatabaseId, from));
  if (!reason) return;
  await updateConversation(tx, conversation, { assigneeId: null });
  await appendDeparture(tx, conversation, from, reason);
}

export const appendDeparture = (tx: Db, conversation: SupportConversationRow, from: string, reason: Departure) => appendActivity(tx, conversation, { kind: 'inlet' }, 'assigned', { from, to: null, reason });

/** The replies on their way, the latest first. Under the conversation's lock. */
export const leavingOf = async (tx: Db, conversationId: string): Promise<ReplyUndo[]> => {
  const e = supportEntries;
  return (await tx.select({ undo: e.undo }).from(e).where(and(eq(e.conversationId, conversationId), eq(e.kind, 'reply'), isNull(e.releasedAt))).orderBy(desc(e.position))).flatMap(({ undo }) => undo ?? []);
};

/** What changed the state and the person is not told of, as `stateToTell` takes it. */
export const unseenIn = (conversationId: SQLWrapper | string) => sql<Unseen[] | null>`(select json_agg(json_build_object('from', u.details -> 'from', 'at', u.details -> 'at', 'since', u.details -> 'since')) from support_entries u where u.conversation_id = ${conversationId} and u.activity_kind = 'state_changed' and u.details ->> 'at' is not null)`;

/** What the person knows of its state: without the replies on their way, nor the emails that their application does not show. Under the conversation's lock. `leaving`: other replies than those there are. */
export async function toldState(tx: Db, conversation: SupportConversationRow, leaving?: ReplyUndo[]): Promise<ReturnType<typeof stateToTell>> {
  const { rows } = await tx.execute<{ unseen: Unseen[] | null }>(sql`select ${unseenIn(conversation.id)} as unseen`);
  return stateToTell(conversation, leaving ?? (await leavingOf(tx, conversation.id)), rows[0]?.unseen ?? []);
}

/** Of a cause that the person's application is not told of: its activity keeps the state from before it, which `stateToTell` gives them. `entryId`: the message that made it, by whoever sent it. */
export type Untold = { entryId?: string };

/**
 * SU-012, by `nextState`. A cause that leaves the state writes nothing but what a reply on its way would restore: had that reply
 * alone made it open, whatever else opens it now does so for good (`reached`). Solving ends the wait (SU-124)
 * and the snooze (SU-015); leaving `solved` is a reopening, whatever for, and what a member who left had solved is nobody's then.
 *
 * **What the person was told decides what they are told** (SU-039). A state is known by when it began, so no two begin at once.
 */
export async function applyCause(tx: Db, conversation: SupportConversationRow, cause: SupportCause, actor: Actor, untold?: Untold): Promise<SupportConversationRow> {
  const from = conversation.state;
  const to = nextState(from, cause);
  const now = new Date(Math.max(Date.now(), conversation.stateSince.getTime() + 1));
  const change = (of: Pick<Unseen, 'from' | 'since'>) => appendActivity(tx, conversation, actor, 'state_changed', { from: of.from, to, cause, ...(untold && { ...untold, at: now.toISOString(), since: of.since }) });
  if (to === from) {
    // SU-125: the person says No to a solution that a reply on its way has replaced. Taken back, that reply leaves the conversation open.
    if (to !== 'open' && cause !== 'rated_no') return conversation;
    if (!untold) {
      const told = await toldState(tx, conversation);
      // They know of their own message whatever stands there, and of an assignment never.
      if (told.hidden.length > 0 && cause !== 'assigned' && (cause === 'person_message' || nextState(told.state, cause) === 'open')) {
        // A reply that opens it says so once it has left: until then its `before` leads to what they know.
        if (cause === 'reply_and_open') await updateConversation(tx, conversation, { stateSince: now });
        else await tellOpen(tx, conversation.id, told.hidden.map(({ at }) => at));
      }
    }
    if (cause === 'reply_and_open') return conversation;
    const leaving = await leavingIn(tx, conversation.id);
    const one = reached(situationOf(conversation), cause, leaving, untold && now.toISOString());
    if (one) await keepUndo(tx, one.id, one.undo);
    if (one && untold) {
      const { state, stateSince } = leaving.find(({ id }) => id === one.id)!.undo.before;
      await change({ from: state, since: stateSince });
    }
    return conversation;
  }
  const since = conversation.stateSince.toISOString();
  // A member makes it again what a reply on its way had made it, before an email opened it that the person knows nothing of: it is that state, which the reply will tell.
  const [hidden] = cause === 'set_waiting' || cause === 'set_solved' ? (await toldState(tx, conversation)).hidden : [];
  const again = hidden?.at === since && hidden.from === to && (await leavingOf(tx, conversation.id)).some(({ after }) => after.state === to && after.stateSince === hidden.since);
  await updateConversation(tx, conversation, {
    state: to,
    stateSince: again ? new Date(hidden!.since) : now,
    ...(to === 'solved' ? { ...(again ? {} : { solvedAt: now }), awaitingSince: null } : {}),
    ...(from === 'solved' ? { timesReopened: sql`${supportConversations.timesReopened} + 1` } : {}),
  });
  await change({ from, since });
  if (to === 'solved') await endSnooze(tx, conversation, actor);
  if (from === 'solved') await unassignDeparted(tx, conversation);
  return conversation;
}

const unseenChange = (conversationId: string) => and(eq(supportEntries.conversationId, conversationId), eq(supportEntries.activityKind, 'state_changed'), sql`${supportEntries.details} ->> 'at' is not null`);

/** Something that they are told of would open it now: what opened it before is no secret any more. */
const tellOpen = (tx: Db, conversationId: string, hidden: string[]) =>
  tx.update(supportEntries).set({ details: sql`${supportEntries.details} - 'at'` }).where(and(unseenChange(conversationId), sql`${supportEntries.details} ->> 'at' = any(${sql.param(hidden)}::text[])`));

/** SU-082: a reply is taken back that no other has the state of. What opened the conversation after it, untold, opened it from what stood before the reply. */
export async function unseenWithout(tx: Db, conversationId: string, { before, after }: ReplyUndo): Promise<void> {
  const d = supportEntries.details;
  await tx.update(supportEntries).set({ details: sql`${d} || ${JSON.stringify({ from: before.state, since: before.stateSince })}::jsonb` }).where(and(unseenChange(conversationId), sql`${d} ->> 'from' = ${after.state} and ${d} ->> 'since' = ${after.stateSince}`));
}

/**
 * SU-033: the messages of a device become another owner's, so that one repeated after signing in is
 * found. One whose ID that owner has used already keeps its key: their own is the one a repeat finds.
 * It changes no position and nothing anybody sees. Under `lockWholeConversations`, and no conversation's lock.
 * The images go too, those not sent yet included, whether it has a conversation or not.
 */
export async function rekeyMessages(tx: Db, databaseId: string, conversationIds: string[], fromKey: string, toKey: string): Promise<void> {
  await tx.update(supportAttachments).set({ ownerKey: toKey }).where(and(eq(supportAttachments.supportDatabaseId, databaseId), eq(supportAttachments.ownerKey, fromKey)));
  await rekeyEntries(tx, databaseId, conversationIds, fromKey, toKey);
}

/** The messages of these conversations alone: of a claim, or of the one a member attaches to a user ID (SU-032), under its lock. */
export async function rekeyEntries(tx: Db, databaseId: string, conversationIds: string[], fromKey: string, toKey: string): Promise<void> {
  if (conversationIds.length === 0) return;
  await tx
    .update(supportEntries)
    .set({ authorKey: toKey })
    .where(
      and(
        inArray(supportEntries.conversationId, conversationIds),
        eq(supportEntries.authorKey, fromKey),
        sql`not exists (select 1 from support_entries own where own.support_database_id = ${databaseId} and own.client_message_id = ${supportEntries.clientMessageId} and own.author_key = ${toKey})`,
      ),
    );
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
  await updateConversation(tx, conversation, { lastClientPosition: clientPosition });
  return row;
}

/** SU-082: what taking a reply back restores, known once all that the reply does is done. */
export async function keepUndo(tx: Db, entryId: string, undo: ReplyUndo): Promise<void> {
  await tx.update(supportEntries).set({ undo }).where(eq(supportEntries.id, entryId));
}

/** SU-016: of the activities `ids`, those of these kinds are what another reply made, now that the one that wrote them is taken back. Returns them. What Inlet did itself stays Inlet's (`departuresOf`). */
export async function handActivities(tx: Db, ids: string[], kinds: ConversationActivityKind[], author: Pick<SupportEntryRow, 'userId' | 'credentialId'>, details?: Record<string, unknown>): Promise<string[]> {
  if (ids.length === 0) return [];
  const { userId, credentialId } = author;
  const handed = await tx
    .update(supportEntries)
    .set({ userId, credentialId, ...(details && { details }) })
    .where(and(inArray(supportEntries.id, ids), inArray(supportEntries.activityKind, kinds), sql`num_nonnulls(${supportEntries.userId}, ${supportEntries.credentialId}) = 1`))
    .returning({ id: supportEntries.id });
  return handed.map(({ id }) => id);
}

/** Of the activities `ids`, those that took the conversation from a member who had left. */
export async function departuresOf(tx: Db, ids: string[]): Promise<string[]> {
  const e = supportEntries;
  if (ids.length === 0) return [];
  return (await tx.select({ id: e.id }).from(e).where(and(inArray(e.id, ids), eq(e.activityKind, 'assigned'), isNull(e.userId), isNull(e.credentialId)))).map(({ id }) => id);
}

/**
 * SU-082: removes a reply that was not released, with the activities it wrote. Under the conversation's
 * lock. Its images are its author's again, for another hour, and are returned in their order: an image
 * left on the entry would go with it, and its file would stay for good.
 */
export async function removeReply(tx: Db, conversation: SupportConversationRow, entryId: string, activities: string[]): Promise<SupportAttachmentRow[]> {
  const a = supportAttachments;
  const images = await tx.select().from(a).where(eq(a.entryId, entryId)).orderBy(asc(a.position));
  if (images.length > 0) await tx.update(a).set({ entryId: null, position: null, createdAt: new Date() }).where(eq(a.entryId, entryId));
  await tx.delete(supportEntries).where(and(eq(supportEntries.conversationId, conversation.id), inArray(supportEntries.id, [entryId, ...activities])));
  await updateConversation(tx, conversation, {
    lastEntryAt: sql`coalesce((select max(e.created_at) from support_entries e where e.conversation_id = ${conversation.id}), ${supportConversations.createdAt})`,
  });
  return images;
}

/**
 * SU-017: the entries of `from` become those of `into`, all in order of time. Under `lockForMerge`.
 *
 * Every position is above those of both, so that what was held of either numbering means nothing in this
 * one: a `lastSeen` meets `conversation_changed`, and a position marked as read marks nothing. A client
 * starts over, by its epoch. What the person had read may come after what they had not, which one
 * position cannot tell: such a reply says it itself (`read_before_merge`), and `read` is up to the first unread one.
 */
export async function joinEntries(tx: Db, from: SupportConversationRow, into: SupportConversationRow, limit: number): Promise<{ lastPosition: number; lastClientPosition: number; read: number }> {
  const e = supportEntries;
  if ((await tx.$count(e, inArray(e.conversationId, [from.id, into.id]))) > limit) throw entriesFull(limit);
  const base = Math.max(from.lastPosition, into.lastPosition);
  const clientBase = Math.max(from.lastClientPosition, into.lastClientPosition);
  const byTime = sql`(order by e.created_at, e.conversation_id, e.position)`;
  // SU-112: each member's marker goes to the last entry before the first that is new to them, of either: as
  // `unread` has it (inbox.ts), neither an activity nor what they wrote themselves.
  await tx.execute(sql`
    with placed as (
      select e.conversation_id, e.kind, e.user_id as author, e.position as was, ${base}::int + row_number() over ${byTime} as position from support_entries e where e.conversation_id in (${from.id}, ${into.id})
    ), member as (
      select distinct user_id from support_read_markers where conversation_id in (${from.id}, ${into.id})
    )
    insert into support_read_markers (conversation_id, user_id, position)
    select ${into.id}, member.user_id, coalesce(min(placed.position) filter (where placed.was > coalesce(m.position, 0) and placed.kind <> 'activity' and placed.author is distinct from member.user_id), max(placed.position) + 1) - 1
      from member cross join placed left join support_read_markers m on m.conversation_id = placed.conversation_id and m.user_id = member.user_id
     group by member.user_id
    on conflict (conversation_id, user_id) do update set position = excluded.position`);
  await tx.delete(supportReadMarkers).where(eq(supportReadMarkers.conversationId, from.id));
  await tx.execute(sql`
    with placed as (
      select e.id,
             row_number() over ${byTime} as position,
             row_number() over (partition by e.client_position is null order by coalesce(e.released_at, e.created_at), e.conversation_id, e.client_position) as client_position,
             e.kind = 'reply' and (e.read_before_merge or coalesce(e.client_position <= p.read_client_position, false)) as was_read
        from support_entries e join support_participants p on p.conversation_id = e.conversation_id and p.is_requester
       where e.conversation_id in (${from.id}, ${into.id})
    )
    update support_entries e
       set conversation_id = ${into.id}, position = ${base}::int + placed.position, read_before_merge = placed.was_read,
           client_position = case when e.client_position is null then null else ${clientBase}::int + placed.client_position end
      from placed where placed.id = e.id`);
  const [now] = await tx
    .select({
      last: sql<number | null>`max(${e.position})`,
      lastClient: sql<number | null>`max(${e.clientPosition})`,
      unread: sql<number | null>`min(${e.clientPosition}) filter (where ${e.kind} = 'reply' and not ${e.readBeforeMerge})`,
    })
    .from(e)
    .where(eq(e.conversationId, into.id));
  const lastClientPosition = now!.lastClient ?? clientBase;
  return { lastPosition: now!.last ?? base, lastClientPosition, read: now!.unread === null ? lastClientPosition : now!.unread - 1 };
}

/** SU-017: of two rows of one person that a merge joins, what one wrote is the other's. */
export const moveAuthor = (tx: Db, conversationId: string, fromParticipantId: string, toParticipantId: string) =>
  tx.update(supportEntries).set({ participantId: toParticipantId }).where(and(eq(supportEntries.conversationId, conversationId), eq(supportEntries.participantId, fromParticipantId)));

/**
 * SU-014: what a member may no longer answer is nobody's again, unless it is solved. Many conversations in
 * one transaction, which no other writer does: under `lockWholeConversations`, and in the order of their IDs.
 * Two statements and not a loop, since they may be thousands. Returns how many.
 *
 * The time is read once all are locked, and is never before the last entry of each: a merge orders by it.
 */
export async function unassignAll(tx: Db, databaseId: string, userId: string, reason: Departure): Promise<number> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select id from support_conversations
     where support_database_id = ${databaseId} and assignee_id = ${userId} and state <> 'solved' and merged_into is null
     order by id for update`);
  if (rows.length === 0) return 0;
  const before = await standingsOf(tx, databaseId, rows.map(({ id }) => id));
  const now = new Date().toISOString();
  await tx.execute(sql`
    with given as (
      select * from unnest(${sql.param(rows.map(() => newId('conversationEntry')))}::text[], ${sql.param(rows.map(({ id }) => id))}::text[]) as t(entry_id, conversation_id)
    ), moved as (
      update support_conversations c
         set assignee_id = null, last_position = c.last_position + 1, last_entry_at = greatest(c.last_entry_at, ${now}::timestamptz), updated_at = ${now}::timestamptz
        from given where c.id = given.conversation_id returning given.entry_id, c.id, c.last_position, c.last_entry_at
    )
    insert into support_entries (id, support_database_id, conversation_id, position, kind, activity_kind, details, created_at)
    select entry_id, ${databaseId}, id, last_position, 'activity', 'assigned', ${JSON.stringify({ from: userId, to: null, reason })}::jsonb, last_entry_at from moved`);
  await tellChanges(tx, databaseId, before);
  return rows.length;
}
