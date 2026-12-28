import { and, asc, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportAttachments, supportDatabases, supportDeliveries, supportEmails, supportEntries, supportParticipants, type SupportConversationRow, type SupportEntryRow, type SupportParticipantRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { lockEmailDatabase } from '../email/databases.js';
import { nudgeDelivery } from '../email/delivery.js';
import { RESTORED } from '../email/hold.js';
import { countKeyReach } from '../email/key-ceilings.js';
import { queueMessage } from '../email/queue.js';
import { cancelation, lockMessages, writeMessages, type MessageChange, type MessageFacts } from '../email/states.js';
import { addressHash, refusalsFor, type Refusal } from '../email/suppressions.js';
import { channelOf, type Channel } from './channel.js';
import { replyAddress, replyHash } from './reply-address.js';
import { emailMayLeave, keepDue } from './hold.js';
import { questionFor } from './ratings.js';
import { beganByEmail, introduction, subjectOf, threadHeaders } from './support-mail.js';
import { countsSql, lockConversation } from './timeline.js';

/**
 * Whom a reply reaches and how (SU-065), and its way into the email queue (Appendix B, steps 2 and 3).
 *
 * A row of `support_deliveries` is written with the reply, for each person it is to reach by email. Once the reply has left its ten seconds,
 * `queueReplies` puts it in a message, or in one of theirs that still waits; what is read in the application first is taken out again (`cancelRead`).
 *
 * **Locks:** the support database, the conversation, the email database, then messages. All of these begin with the conversation, so of two
 * that meet the second sees what the first one did; the email worker takes the message alone, and whoever finds it claimed leaves it.
 */

const d = supportDeliveries;
const e = supportEntries;
const p = supportParticipants;
const m = supportEmails;

/** What an email's images may weigh together, as those of one reply (SU-081): joining makes none that a provider refuses. */
const FILES_BYTES_MAX = 10 * 1024 * 1024;
export const DAY_MS = 86_400_000;
/** `state_reason` of the message, and `reason` of the delivery. */
export const READ = 'read_in_application';

// --- Who is reached (SU-065) --------------------------------------------------------------------------------

export type Reach = {
  participantId: string;
  /** They read it in the application, by a proven user ID or a device whose secret still works. */
  app: boolean;
  email: null | {
    address: string;
    certainty: NonNullable<SupportParticipantRow['emailCertainty']>;
    /** Why nothing is sent to it (SU-068). */
    suppressed: string | null;
    when: 'now' | 'if_unread';
  };
};

export type Reached = {
  /** Null: nothing is linked. */
  channel: Channel | null;
  delayMs: number;
  participants: Reach[];
  requester: SupportParticipantRow;
  /** Theirs, with those they had in conversations merged into this one (SU-017): one person, who is written to once. */
  own: string[];
};

const CERTAINTY = ['verified', 'vouched', 'claimed'];
const rankOf = ({ addedBy, emailCertainty }: SupportParticipantRow): number => (addedBy !== null ? -1 : CERTAINTY.indexOf(emailCertainty!));
const suppressionOf = (refusal: Refusal): string => (refusal.reason === 'suppressed' ? refusal.suppression : refusal.reason);

/**
 * In the transaction that relies on it, under the lock of the conversation. The address is the participant's own, as they or the team's backend gave it, or a member: never that
 * of an email contact, whom a claimed user ID would name.
 */
export async function reach(tx: Db, conversation: Pick<SupportConversationRow, 'id' | 'supportDatabaseId'>): Promise<Reached> {
  const [database] = await tx.select().from(supportDatabases).where(eq(supportDatabases.id, conversation.supportDatabaseId));
  const channel = database ? await channelOf(tx, database) : null;
  const all = await tx
    .select({ row: p, hasDevice: sql<boolean>`exists (select 1 from support_devices v where v.id = ${p.deviceId} and v.claimed_at is null)` })
    .from(p)
    .where(eq(p.conversationId, conversation.id))
    .orderBy(desc(p.isRequester), asc(p.createdAt), asc(p.id));
  const requester = all.find(({ row }) => row.isRequester);
  if (!requester) throw apiError('conversation_not_found', 'That conversation does not exist.');
  const merged = all.filter(({ row }) => !row.isRequester && row.addedAt === null).map(({ row }) => row);
  const own = [requester.row.id, ...merged.map(({ id }) => id)];
  const added = all.filter(({ row }) => row.addedAt !== null && row.removedAt === null).map(({ row }) => row);

  const app = (requester.row.userId !== null && requester.row.userIdVerified) || requester.hasDevice;
  // By the entries, and not by the state: a stranger's message opens a conversation too. Not a robot's, nor one that nobody says is theirs.
  const [last] = app
    ? await tx.select({ channel: e.channel, verdict: e.verdict }).from(e).where(and(eq(e.conversationId, conversation.id), eq(e.kind, 'message'), inArray(e.participantId, own), countsSql('support_entries'))).orderBy(desc(e.position)).limit(1)
    : [];
  const byEmail = last?.channel === 'email' && last.verdict === 'verified';

  // That which a member gave, else the surest of one person's; the requester's own where another is no better, then the latest.
  const latest = merged.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const theirs = [requester.row, ...latest].filter(({ email }) => email !== null).sort((a, b) => rankOf(a) - rankOf(b))[0] ?? requester.row;
  const wanted = [{ id: requester.row.id, app, from: theirs, when: app && !byEmail ? ('if_unread' as const) : ('now' as const) }, ...added.map((row) => ({ id: row.id, app: false, from: row, when: 'now' as const }))].map((one) => ({
    ...one, to: channel && one.from.email !== null ? normalizeAddress(one.from.email) : null,
  }));
  const refusals = channel ? await refusalsFor(tx, channel.emailDatabase, wanted.map(({ to }) => ({ contactId: null, stream: 'transactional', critical: false, listId: null, addressNormalized: to?.key ?? null }))) : [];
  return {
    channel, delayMs: (database?.emailDelayMinutes ?? 0) * 60_000, requester: requester.row, own,
    participants: wanted.map(({ id, app: reads, from, to, when }, i) => ({
      participantId: id, app: reads,
      email: to && { address: to.address, certainty: from.emailCertainty!, suppressed: refusals[i] ? suppressionOf(refusals[i]) : null, when },
    })),
  };
}

/** SU-050, SU-065, SU-068: a reply that would reach nobody is refused. Where the application shows it, its email waits for whatever keeps it. */
export function assertReached({ channel, participants }: Pick<Reached, 'channel' | 'participants'>): void {
  if (participants.some(({ app }) => app)) return;
  const byEmail = participants.flatMap(({ email }) => email ?? []);
  if (byEmail.length === 0) throw apiError('recipient_unreachable', 'Nobody would receive this reply: the person has neither a verified user ID nor a device that can still read this conversation, and no address that this support database can write to.');
  if (byEmail.every(({ suppressed }) => suppressed !== null)) {
    const why = byEmail[0]!.suppressed!;
    throw apiError('recipient_suppressed', `Nobody would receive this reply: the address is suppressed in the linked email database (${why}). An Admin of that database can lift it.`, [{ path: 'participants', code: why, message: `Suppressed: ${why}` }]);
  }
  if (channel?.problem) throw apiError(channel.problem.code, channel.problem.message);
}

/**
 * Appendix B, step 2, in the transaction of the reply. EM-079: a key is counted here, where it can still be refused, for each address, in one
 * order; one whose reply is then read in the application, or taken back, has used up its place all the same.
 */
export async function expectDeliveries(ctx: AppContext, tx: Db, { channel, participants, delayMs }: Reached, entry: Pick<SupportEntryRow, 'id' | 'supportDatabaseId' | 'leavesAt'>, principal: Principal): Promise<void> {
  // Somebody added to each of two conversations that were merged has one mailbox, and is written to once.
  const seen = new Set<string>();
  const byEmail = participants.flatMap(({ participantId, email }) => {
    const key = email && normalizeAddress(email.address)!.key;
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ participantId, ...email }];
  });
  if (!channel || byEmail.length === 0) return;
  if (principal.kind === 'credential') {
    await lockEmailDatabase(tx, channel.emailDatabase.id);
    const keys = byEmail.flatMap(({ address, suppressed }) => (suppressed === null ? [normalizeAddress(address)!.key] : []));
    for (const key of keys.sort()) await countKeyReach(ctx, tx, channel.emailDatabase, principal.credential.id, addressHash(channel.emailDatabase, { key }), false);
  }
  await tx.insert(d).values(byEmail.map(({ participantId, suppressed, when }) => ({
    entryId: entry.id, participantId, channel: 'email' as const, supportDatabaseId: entry.supportDatabaseId,
    dueAt: new Date(entry.leavesAt!.getTime() + (when === 'now' ? 0 : delayMs)),
    // Its author was told, so it is no news: nothing is opened for it.
    ...(suppressed !== null && { state: 'failed' as const, reason: suppressed, failureToldAt: new Date() }),
  })));
}

/** Of replies that leave now: those they do not go to by email, whose address is suppressed. */
export const refusedAlready = async (tx: Db, entryIds: readonly string[]) =>
  entryIds.length === 0 ? [] : tx.select({ entryId: d.entryId, participantId: d.participantId, reason: d.reason }).from(d).where(and(inArray(d.entryId, [...entryIds]), eq(d.channel, 'email'), eq(d.state, 'failed'), isNotNull(d.failureToldAt)));

// --- Into the queue (Appendix B, step 3) -----------------------------------------------------------------------

const unqueued = and(eq(d.channel, 'email'), eq(d.state, 'waiting'), isNull(d.messageId), isNotNull(e.releasedAt));
/** ponytail: this many people a pass; the next one is a second later. */
const QUEUE_BATCH = 500;
/** Those that could not be queued, and when to look again. */
const later = new Map<string, number>();
const AGAIN_MS = 30_000;

/**
 * What has left its ten seconds and is in no message yet. Each person in a transaction of their own, after the release: a fault of the email side then
 * keeps no reply from the application, and nobody holds the counters of one message while asking for those of the next.
 * Nothing of a support database that is held after a restore, or whose email database is: it waits here, where its day does not pass (hold.ts).
 */
export async function queueReplies(ctx: AppContext, now: Date): Promise<void> {
  await keepDue(ctx);
  const waiting = await ctx.db
    .select({ databaseId: d.supportDatabaseId, conversationId: e.conversationId, participantId: d.participantId })
    .from(d).innerJoin(e, eq(e.id, d.entryId))
    .where(and(unqueued, emailMayLeave(ctx, d.supportDatabaseId)))
    .groupBy(d.supportDatabaseId, e.conversationId, d.participantId)
    .orderBy(asc(sql`min(${d.dueAt})`))
    .limit(QUEUE_BATCH + later.size);
  let queued = false;
  for (const { databaseId, conversationId, participantId } of waiting) {
    const key = `${conversationId} ${participantId}`;
    if ((later.get(key) ?? 0) > now.getTime()) continue;
    later.delete(key);
    try {
      const done = await ctx.db.transaction(async (tx) => queueFor(ctx, tx, await lockConversation(tx, databaseId, conversationId), participantId, now));
      if (done) queued = true;
      else later.set(key, now.getTime() + AGAIN_MS);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'conversation_not_found') continue;
      later.set(key, now.getTime() + AGAIN_MS);
      ctx.log.error({ err: error, conversationId }, 'a reply could not be put in the email queue, it is tried again');
    }
  }
  if (later.size > 10_000) later.clear();
  if (queued) nudgeDelivery(ctx);
}

export const settle = (tx: Db, entryIds: readonly string[], participants: readonly string[], set: Partial<typeof d.$inferInsert>) =>
  tx.update(d).set({ stateAt: new Date(), ...set }).where(and(inArray(d.entryId, [...entryIds]), inArray(d.participantId, [...participants]), eq(d.channel, 'email')));

/** SU-069: who sent it again last, and when: it is theirs then, and its day begins anew. By its activity, which is all that says so. */
const againSql = sql<{ by: string | null; at: string } | null>`(select json_build_object('by', a.user_id, 'at', a.created_at) from support_entries a where a.conversation_id = ${e.conversationId} and a.activity_kind = 'sent_again' and a.details ->> 'replyId' = ${e.id} order by a.position desc limit 1)`;

/** False: it cannot be queued now, and waits. */
async function queueFor(ctx: AppContext, tx: Db, conversation: SupportConversationRow, asked: string, now: Date): Promise<boolean> {
  const reached = await reach(tx, conversation);
  const { channel, requester, own } = reached;
  const isPerson = own.includes(asked);
  // Merged since: the one who is left is who is written to, and whose reply address it is.
  const ids = isPerson ? own : [asked];
  const to = reached.participants.find(({ participantId }) => participantId === (isPerson ? requester.id : asked));
  let replies = (await tx
    .select({ id: e.id, releasedAt: e.releasedAt, dueAt: d.dueAt, clientPosition: e.clientPosition, readBeforeMerge: e.readBeforeMerge, userId: e.userId, credentialId: e.credentialId, again: againSql })
    .from(d).innerJoin(e, eq(e.id, d.entryId))
    .where(and(unqueued, eq(e.conversationId, conversation.id), inArray(d.participantId, ids)))
    .orderBy(asc(e.position))
  ).map(({ again, releasedAt, ...one }) => ({ ...one, since: again ? new Date(again.at) : releasedAt!, isAgain: again !== null, ...(again && { userId: again.by, credentialId: null }) }));
  const end = async (which: typeof replies, set: Partial<typeof d.$inferInsert>) => {
    if (which.length > 0) await settle(tx, which.map(({ id }) => id), ids, set);
    replies = replies.filter((one) => !which.includes(one));
  };
  if (isPerson) await end(replies.filter((one) => isRead(one, requester.readClientPosition)), { state: 'canceled', reason: READ, readAt: new Date() });
  if (!to) await end(replies, { state: 'canceled', reason: 'participant_removed' });
  // SU-050. A fault that lasts, or a link that lost its connection: nothing waits for ever.
  await end(replies.filter(({ since, dueAt }) => now.getTime() - Math.max(since.getTime() + reached.delayMs, dueAt?.getTime() ?? 0) > DAY_MS), { state: 'failed', reason: 'expired' });
  if (replies.length === 0) return true;
  if (!to || !channel) return false;
  if (!to.email) return end(replies, { state: 'failed', reason: 'no_address' }).then(() => true);

  const { emailDatabase } = channel;
  const address = normalizeAddress(to.email.address)!;
  await lockEmailDatabase(tx, emailDatabase.id);
  // Another day may have begun since each was counted.
  if (to.email.suppressed === null) {
    for (const one of replies.filter(({ credentialId }) => credentialId !== null)) {
      try {
        await countKeyReach(ctx, tx, emailDatabase, one.credentialId!, addressHash(emailDatabase, address), false);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        await end([one], { state: 'failed', reason: error.code });
      }
    }
    if (replies.length === 0) return true;
  }

  const { when } = to.email;
  // From its release, also when it is queued again for another address: the day of SU-050 does not begin anew.
  const clock = Date.now();
  const due = replies.map(({ id, since, isAgain, dueAt }) => {
    const at = when === 'now' || isAgain ? Math.min(clock, since.getTime()) : since.getTime() + reached.delayMs;
    // Later where it was held after a restore: the queue counts its day from here too.
    return { id, at: new Date(Math.max(at, Math.min(clock, dueAt?.getTime() ?? 0))) };
  });
  const inMessage = async (messageId: string, set: Partial<typeof d.$inferInsert> = {}) => {
    for (const { id, at } of due) await settle(tx, [id], ids, { messageId, participantId: to.participantId, dueAt: at, ...set });
  };
  const joined = await join(ctx, tx, conversation, ids, isPerson, address.key, due, replies.flatMap(({ since, isAgain }) => (isAgain ? [since] : [])));
  if (joined !== null) return inMessage(joined).then(() => true);

  const { sender, domain } = channel;
  const messageId = newId('emailMessage');
  const frozen = await frozenFor(tx, conversation, address.key, isPerson && conversation.source !== 'team');
  const first = earliest(due);
  let refusal: Refusal | null;
  try {
    // A savepoint: what refuses the message leaves the reply where it is.
    ({ refusal } = await tx.transaction((nested) => queueMessage(ctx, nested, emailDatabase, {
      id: messageId, causedBy: { userId: replies[0]!.userId, credentialId: replies[0]!.credentialId }, to: address,
      // Neither a contact, who may be deleted and whose events are copied elsewhere, nor a sending, by which counters are kept, nor the name they typed, which would be mailed to whoever has the address.
      contactId: null, sendingId: null, recipientName: null,
      sendingKind: 'support', stream: 'transactional', labels: ['support'], language: frozen.language, content: 'elsewhere', values: {}, storeContent: false,
      senderId: sender.id, senderAddress: sender.fromAddress, // Null is "at once", in the log too.
      sendAt: first.getTime() > clock || first.getTime() < clock - 60_000 ? first : null,
    })));
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    await end(replies, { state: 'failed', reason: error.code });
    return true;
  }
  const [{ secret }] = (await tx.select({ secret: supportDatabases.secret }).from(supportDatabases).where(eq(supportDatabases.id, conversation.supportDatabaseId))) as [{ secret: string }];
  await tx.update(p).set({ replyHash: replyHash(replyAddress({ secret }, to.participantId, domain).split('@')[0]!) }).where(eq(p.id, to.participantId));
  await tx.insert(m).values({
    messageId, supportDatabaseId: conversation.supportDatabaseId, kind: 'reply', conversationId: conversation.id, participantId: to.participantId, entryIds: replies.map(({ id }) => id),
    sender: { name: sender.fromName, address: sender.fromAddress, replyTo: null, postalAddress: null }, subject: frozen.subject, headers: frozen.headers, replyDomain: domain, introduces: frozen.line !== null, text: frozen.line,
    asks: isPerson ? await questionFor(ctx, tx, conversation, replies.map(({ id }) => id)) : null,
  });
  await inMessage(messageId, refusal ? { state: 'failed', reason: suppressionOf(refusal) } : {});
  return true;
}

const earliest = (due: readonly { at: Date }[]): Date => new Date(Math.min(...due.map(({ at }) => at.getTime())));

/**
 * SU-066: all that its bytes depend on beside the replies, as it is now. By the address (`key`) and not by the person: whoever has another one of theirs, given by a backend or a member, may
 * be somebody else, who has neither written nor been told what this is. A message that nobody vouches for is no answer: whoever knows the reply address could release the subject by it.
 * `wrote`: they began it. Not somebody the team wrote to first (SU-073), nor whom a member added.
 */
async function frozenFor(tx: Db, conversation: SupportConversationRow, key: string, wrote: boolean) {
  const [database] = await tx.select({ publicName: supportDatabases.publicName, defaultLanguage: supportDatabases.defaultLanguage }).from(supportDatabases).where(eq(supportDatabases.id, conversation.supportDatabaseId));
  const { publicName, defaultLanguage } = database!;
  const language = conversation.language ?? defaultLanguage;
  const written = await tx.select({ messageId: e.emailMessageId }).from(e).where(and(eq(e.conversationId, conversation.id), eq(e.kind, 'message'), eq(e.channel, 'email'), eq(e.senderAddress, key), eq(e.verdict, 'verified'), countsSql('support_entries'))).orderBy(asc(e.position));
  const answered = written.length > 0;
  // Until one of them has arrived there, for all that is known: whoever did not write is told so in the first they see. Where the log has forgotten it, once more.
  const known =
    beganByEmail(conversation) || answered ||
    (await tx.execute(sql`
      select 1 from support_emails x join email_messages g on g.id = x.message_id
       where x.conversation_id = ${conversation.id} and x.introduces and g.address_normalized = ${key} and g.state in ('accepted', 'delivered') limit 1`)).rows.length > 0;
  return {
    language,
    subject: subjectOf({ ...conversation, language, publicName, answered, wrote }),
    headers: threadHeaders(written.flatMap(({ messageId }) => messageId ?? [])),
    line: known ? null : introduction(language, publicName, wrote),
  };
}

/** Nothing of it was ever handed to a worker that may have read it, nor to a provider. */
const isUntouched = ({ state, attempts, firstAttemptAt }: MessageFacts): boolean => state === 'queued' && attempts === 0 && firstAttemptAt === null;

/** SU-065: replies that wait together leave in one email, when the first of them is to. Null: none of theirs waits, or it is on its way. */
async function join(ctx: AppContext, tx: Db, conversation: SupportConversationRow, ids: string[], isPerson: boolean, key: string, due: { id: string; at: Date }[], sentAgain: readonly Date[]): Promise<string | null> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select x.message_id as id from support_emails x join email_messages g on g.id = x.message_id
     where x.conversation_id = ${conversation.id} and x.kind = 'reply' and x.participant_id = any(${sql.param(ids)}::text[]) and g.state = 'queued' and g.attempts = 0 and g.address_normalized = ${key}
     order by x.created_at desc limit 1`);
  if (!rows[0]) return null;
  // Asked again under its lock: a claim that came first has it, and this one waited for it.
  const [message] = await lockMessages(tx, [rows[0].id]);
  if (!message || !isUntouched(message)) return null;
  // SU-069: its day is that of its first reply, and may be nearly over. One sent again has a whole day.
  if (sentAgain.some((at) => (message.scheduledAt ?? message.createdAt) < at)) return null;
  const [email] = await tx.select({ entryIds: m.entryIds }).from(m).where(eq(m.messageId, message.id));
  const entryIds = [...email!.entryIds, ...due.map(({ id }) => id)];
  const [files] = await tx.select({ bytes: sql<number>`coalesce(sum(${supportAttachments.bytes}), 0)::float8` }).from(supportAttachments).where(inArray(supportAttachments.entryId, entryIds));
  if (files!.bytes > FILES_BYTES_MAX) return null;
  await tx.update(m).set({ entryIds, asks: isPerson ? await questionFor(ctx, tx, conversation, entryIds) : null }).where(eq(m.messageId, message.id));
  const first = earliest(due);
  // The day after which it is given up (SU-050) stays that of its first reply, or one joined each day would keep it for ever.
  if (first < message.notBefore) await writeMessages(tx, [{ before: message, patch: { notBefore: first } }]);
  return message.id;
}

// --- Out of it again ---------------------------------------------------------------------------------------------

export const isRead = ({ clientPosition, readBeforeMerge }: Pick<SupportEntryRow, 'clientPosition' | 'readBeforeMerge'>, to: number): boolean => readBeforeMerge || (clientPosition !== null && clientPosition <= to);

/**
 * SU-065: what its person has read in the application, up to `to`, is not emailed, unless it was handed to a provider already. An email that holds another reply too leaves
 * without it, not before that one is due, or whole once a worker has it. Under the lock of the conversation.
 */
export async function cancelRead(tx: Db, conversation: SupportConversationRow, to: number): Promise<void> {
  const rows = await tx
    .select({ entryId: e.id, participantId: d.participantId, messageId: d.messageId, dueAt: d.dueAt, clientPosition: e.clientPosition, readBeforeMerge: e.readBeforeMerge })
    .from(d).innerJoin(e, eq(e.id, d.entryId)).innerJoin(p, eq(p.id, d.participantId))
    .where(and(eq(e.conversationId, conversation.id), eq(d.channel, 'email'), eq(d.state, 'waiting'), isNotNull(e.releasedAt), isNull(p.addedAt)))
    .orderBy(asc(e.position));
  const read = rows.filter((row) => isRead(row, to));
  if (read.length === 0) return;
  const out = await takeOut(tx, await holdMessages(tx, [...new Set(read.flatMap(({ messageId }) => messageId ?? []))]), rows, read, READ);
  if (out.length > 0) await settle(tx, out.map(({ entryId }) => entryId), out.map(({ participantId }) => participantId), { state: 'canceled', reason: READ, readAt: new Date() });
}

type Waiting = { entryId: string; participantId: string; messageId: string | null; dueAt: Date | null };

/** Of the deliveries that wait (`waiting`), `gone` leave the messages they are in, which the caller holds. Answers those that are out: the others are with a worker or a provider. */
export async function takeOut<T extends Waiting>(tx: Db, messages: readonly MessageFacts[], waiting: readonly T[], gone: readonly T[], reason: string): Promise<T[]> {
  const out = gone.filter(({ messageId }) => messageId === null);
  const changes: MessageChange[] = [];
  for (const before of messages) {
    const theirs = gone.filter(({ messageId }) => messageId === before.id);
    if (theirs.length === 0) continue;
    const left = waiting.filter((row) => row.messageId === before.id && !theirs.includes(row));
    if (left.length === 0) {
      const patch = cancelation(before, reason);
      if (!patch) continue;
      changes.push({ before, patch });
    } else if (before.state === 'queued' && before.repeatedAt === null) {
      // Attempted before and not taken, its next attempt is a batch of its own, whose bytes these are.
      await tx.update(m).set({ entryIds: left.map(({ entryId }) => entryId) }).where(eq(m.messageId, before.id));
      changes.push({ before, patch: { notBefore: new Date(Math.max(before.notBefore.getTime(), Math.min(...left.map(({ dueAt }) => dueAt!.getTime())))) } });
    } else continue;
    out.push(...theirs);
  }
  if (changes.length > 0) await writeMessages(tx, changes);
  return out;
}

/** Messages, after their email databases, as everywhere. */
export async function holdMessages(tx: Db, ids: readonly string[]): Promise<MessageFacts[]> {
  if (ids.length === 0) return [];
  await tx.execute(sql`select id from email_databases where id in (select email_database_id from email_messages where id = any(${sql.param([...ids])}::text[])) order by id for key share`);
  return lockMessages(tx, ids);
}

/**
 * An email that waits goes to nobody who is not to have it any more: called under the lock of the conversation by whoever changes an address, removes a participant or merges, once that is
 * written. What was handed to no provider is canceled, and its replies are in no message again: the next pass queues them to the right address, or ends them where there is none. It may be called for nothing.
 */
export async function followAddresses(tx: Db, conversation: Pick<SupportConversationRow, 'id' | 'supportDatabaseId'>): Promise<void> {
  const waiting = await tx
    .selectDistinct({ messageId: d.messageId, participantId: d.participantId })
    .from(d).innerJoin(e, eq(e.id, d.entryId))
    .where(and(eq(e.conversationId, conversation.id), eq(d.channel, 'email'), eq(d.state, 'waiting'), isNotNull(d.messageId)));
  if (waiting.length === 0) return;
  // Without a channel no address is known, and all of them wait in no message until there is one: what is in the queue would leave to the old one. Unlinking has ended them itself.
  const { participants, own, requester } = await reach(tx, conversation);
  const keyOf = (id: string): string | null => {
    const address = participants.find(({ participantId }) => participantId === (own.includes(id) ? requester.id : id))?.email?.address;
    return address === undefined ? null : normalizeAddress(address)!.key;
  };
  const wanted = new Map(waiting.map(({ messageId, participantId }) => [messageId!, keyOf(participantId)]));
  const changes = (await holdMessages(tx, [...wanted.keys()])).flatMap((before) => {
    const patch = before.addressNormalized === wanted.get(before.id) ? null : cancelation(before, 'address_changed');
    return patch ? [{ before, patch }] : [];
  });
  if (changes.length === 0) return;
  await writeMessages(tx, changes);
  await tx.update(d).set({ messageId: null, stateAt: sql`case when ${d.reason} = ${RESTORED} then ${d.stateAt} else ${new Date().toISOString()}::timestamptz end` }).where(and(inArray(d.messageId, changes.map(({ before }) => before.id)), eq(d.state, 'waiting')));
}

/**
 * SU-017, SU-056: an answer names a message that was sent for either. The messages first: `writeMessages` passes over a row that somebody holds, and its news would be lost. Those of both
 * conversations at once, in the order of their IDs: `followAddresses` comes after, and would ask for the others with these in hand, while a worker may hold some and wait for the rest.
 */
export async function moveEmails(tx: Db, fromId: string, intoId: string): Promise<void> {
  const rows = await tx.select({ id: m.messageId }).from(m).where(inArray(m.conversationId, [fromId, intoId]));
  if (rows.length === 0) return;
  await holdMessages(tx, rows.map(({ id }) => id));
  await tx.update(m).set({ conversationId: intoId }).where(eq(m.conversationId, fromId));
}

// --- How it stands (SU-068) -----------------------------------------------------------------------------------------

export type DeliveryView = { participantId: string; state: typeof d.$inferSelect['state']; reason: string | null; /** Where it went, which may not be where they are written to now. Null: in no message yet, or the log no longer says. */ address: string | null; stateAt: string; readAt: string | null; /** It went through the test connection, so nobody received it, whatever its state says. */ test: boolean };
/** Of the entry of a query on `support_entries`: how it stands by email with each. */
export const deliveriesSql = (): SQL<DeliveryView[]> => {
  const iso = (column: string) => sql.raw(`to_char(v.${column} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
  return sql<DeliveryView[]>`(select coalesce(json_agg(json_build_object('participantId', v.participant_id, 'state', v.state, 'reason', v.reason, 'address', (select g.address from email_messages g where g.id = v.message_id), 'stateAt', ${iso('state_at')}, 'readAt', ${iso('read_at')}, 'test', coalesce((select g.on_test_connection from email_messages g where g.id = v.message_id), false)) order by v.created_at, v.participant_id), '[]') from support_deliveries v where v.entry_id = support_entries.id and v.channel = 'email')`;
};
