import { and, asc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailMessages, supportDeliveries, supportEmails, supportEntries, supportParticipants, type SupportConversationRow, type SupportDatabaseRow, type SupportDeliveryRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { invalidField } from '../email/databases.js';
import { RESTORED } from '../email/hold.js';
import type { MessageFacts } from '../email/states.js';
import { CHANNEL_CLOSED } from './channel.js';
import { assertReached, DAY_MS, holdMessages, isRead, reach, READ, settle, takeOut } from './deliveries.js';
import { replyView, type EntryView } from './replies.js';
import { appendActivity, applyCause, endSnooze, type Actor } from './timeline.js';
import { changing, conversationActor } from './triage.js';
import { queueSupportEvents, type SupportEvent } from './webhook-events.js';

/**
 * What became of a reply sent by email (SU-068), who is told that somebody did not get it (SU-012), and sending it again (SU-069).
 *
 * The email side marks `support_emails.moved_at`, since whoever holds a message never asks for a conversation. `carryNews` reads the marks every two
 * seconds; `missedNews` compares what is left once a minute, for a mark that was lost with a deletion that did not happen.
 *
 * **How a reply stands is read each time from all the messages that held it,** by `support_emails.entry_ids`, and never from what the news was: so news may
 * come late, twice or out of order. No state is final.
 *
 * **Locks:** the conversation, the messages, then their rows of `support_emails`: a change that commits while its mark is taken off would be missed.
 */

const d = supportDeliveries;
const e = supportEntries;
const p = supportParticipants;
const m = supportEmails;
const INLET: Actor = { kind: 'inlet' };

type Standing = Pick<SupportDeliveryRow, 'state' | 'reason'>;

/** The reasons of a message that have a name of their own here. */
const REASONS: Record<string, string> = { content_expired: 'expired', support_unlinked: CHANNEL_CLOSED };

/** A message that was canceled did not have to leave only when it was read: whatever else withdrew it, its replies reached nobody. */
export function standingOf({ state, stateReason, bounceClass }: Pick<MessageFacts, 'state' | 'stateReason' | 'bounceClass'>): Standing {
  switch (state) {
    case 'pending': case 'queued': case 'sending': return { state: 'waiting', reason: null };
    case 'accepted': return { state: 'sent', reason: null };
    case 'delivered': return { state, reason: null };
    case 'unknown': return { state, reason: stateReason };
    case 'bounced': return { state, reason: stateReason ?? (bounceClass === null || bounceClass === 'undetermined' ? null : `${bounceClass}_bounce`) };
    default: return stateReason === READ ? { state: 'canceled', reason: READ } : { state: 'failed', reason: stateReason && (REASONS[stateReason] ?? stateReason) };
  }
}

/** Who takes part. After a merge the requester is one person with several rows (SU-017), whose addresses are all theirs; and somebody who was added to both has one that was left aside (`joinAdded` of merge.ts). */
async function peopleOf(tx: Db, conversationId: string) {
  const rows = await tx.select({ id: p.id, email: p.email, isRequester: p.isRequester, addedAt: p.addedAt, removedAt: p.removedAt, mergedFrom: p.mergedFrom, read: p.readClientPosition }).from(p).where(eq(p.conversationId, conversationId));
  const requester = rows.find(({ isRequester }) => isRequester)!;
  const own = new Set(rows.filter(({ addedAt, isRequester }) => isRequester || addedAt === null).map(({ id }) => id));
  const keyOf = (email: string | null) => (email === null ? null : normalizeAddress(email)?.key);
  const aside = new Map(rows.flatMap(({ id, email, addedAt, removedAt, mergedFrom }) => {
    const stays = addedAt !== null && removedAt !== null && mergedFrom !== null ? rows.find((one) => one.addedAt !== null && one.removedAt === null && keyOf(one.email) === keyOf(email)) : undefined;
    return stays ? [[id, stays.id] as const] : [];
  }));
  const personOf = (id: string): string => (own.has(id) ? requester.id : (aside.get(id) ?? id));
  const addresses = new Set(rows.flatMap(({ id, email }) => (email === null ? [] : [`${personOf(id)} ${keyOf(email)}`])));
  return {
    personOf, requesterId: requester.id, read: requester.read,
    /** Whether what was sent to `address` was sent to them as they are now. Null: it was erased, and nobody can say. */
    has: (id: string, address: string | null): boolean => address === null || addresses.has(`${personOf(id)} ${address}`),
  };
}
type People = Awaited<ReturnType<typeof peopleOf>>;

// --- The news (SU-068) ---------------------------------------------------------------------------------------

/** Under the lock of the conversation: the replies that these messages hold, or held, stand as all their messages say. */
async function follow(tx: Db, conversation: SupportConversationRow, messageIds: readonly string[], people: People): Promise<void> {
  if (messageIds.length === 0) return;
  const ofConversation = eq(m.conversationId, conversation.id);
  const asked = await tx.select({ entryIds: m.entryIds }).from(m).where(and(ofConversation, inArray(m.messageId, [...messageIds])));
  const entryIds = [...new Set(asked.flatMap((one) => one.entryIds))];
  const emails = await tx.select({ id: m.messageId, participantId: m.participantId, entryIds: m.entryIds }).from(m).where(and(ofConversation, or(inArray(m.messageId, [...messageIds]), sql`${m.entryIds} && ${sql.param(entryIds)}::text[]`)));
  const ids = emails.map(({ id }) => id);
  const messages = await holdMessages(tx, ids);
  await tx
    .update(m)
    .set({ movedAt: null, providerMessageId: sql`case when ${m.providerMessageId} like '<%' then ${m.providerMessageId} else coalesce((select g.provider_message_id from email_messages g where g.id = ${m.messageId}), ${m.providerMessageId}) end` })
    .where(inArray(m.messageId, ids));
  if (entryIds.length === 0) return;

  const facts = new Map(messages.map((one) => [one.id, one]));
  const rows = await tx
    .select({ entryId: d.entryId, participantId: d.participantId, state: d.state, reason: d.reason, stateAt: d.stateAt, messageId: d.messageId, dueAt: d.dueAt })
    .from(d).innerJoin(e, eq(e.id, d.entryId))
    .where(and(eq(e.conversationId, conversation.id), eq(d.channel, 'email'), or(inArray(d.entryId, entryIds), inArray(d.messageId, ids))));
  const arrived: typeof rows = [];
  for (const row of rows) {
    const theirs = emails.flatMap((one) => (one.participantId !== null && people.personOf(one.participantId) === people.personOf(row.participantId) && one.entryIds.includes(row.entryId) ? (facts.get(one.id) ?? []) : []));
    const current = theirs.find(({ id }) => id === row.messageId);
    // Whichever of them it was: sent again, the first may have arrived all the same.
    const isThere = ({ state, addressNormalized }: MessageFacts) => state === 'delivered' && people.has(row.participantId, addressNormalized);
    const there = current && isThere(current) ? current : theirs.find(isThere);
    // It had arrived, and is refused after all: one sent after it, that no longer could be withdrawn, may still arrive.
    const after = current?.state === 'bounced' ? theirs.find(({ state, createdAt }) => createdAt > current.createdAt && (standingOf({ state, stateReason: null, bounceClass: null }).state === 'waiting' || state === 'accepted' || state === 'unknown')) : undefined;
    // The one that says how it stands is the one the delivery names from now on: what becomes of that one is told, and not of another that was withdrawn for it.
    const one = there ?? after ?? current;
    if (there && there !== current) arrived.push(row);
    const next: Standing | null = one ? standingOf(one) : row.state === 'waiting' && row.messageId !== null && !facts.has(row.messageId) ? { state: 'unknown', reason: 'message_forgotten' } : null;
    // The same state keeps its reason: that of a suppression, known when it was queued, says more than its message.
    if (next && (next.state !== row.state || (one && one.id !== row.messageId))) await settle(tx, [row.entryId], [row.participantId], { ...next, ...(one && { messageId: one.id }), stateAt: one?.stateAt ?? new Date(),
      // After a restore: a person is asked about it, whichever way it came to be in doubt (hold.ts).
      ...(next.state === 'unknown' && row.reason === RESTORED && { reason: RESTORED, stateAt: row.stateAt }) });
  }
  // Nobody is written to again who has it by now. This marks the messages anew, so it comes after their marks were taken off.
  const waiting = rows.filter(({ state }) => state === 'waiting');
  await takeOut(tx, messages, waiting, waiting.filter((row) => arrived.includes(row)), 'arrived_already');

  // Withdrawn when the address changed, and gone out all the same: its replies follow the new address, and this is said of the old one, once.
  const strays = emails.flatMap(({ id, participantId, entryIds: held }) => {
    const message = facts.get(id);
    if (!message || participantId === null || (message.state !== 'delivered' && message.state !== 'bounced') || people.has(participantId, message.addressNormalized)) return [];
    const replyIds = held.filter((entryId) => rows.some((row) => row.entryId === entryId && people.personOf(row.participantId) === people.personOf(participantId) && row.messageId !== id));
    return replyIds.length > 0 ? [{ message, participantId, replyIds }] : [];
  });
  if (strays.length === 0) return;
  const said = await tx.select({ kind: e.activityKind, details: e.details }).from(e).where(and(eq(e.conversationId, conversation.id), inArray(e.activityKind, ['email_outcome', 'sent_again'])));
  for (const { message, participantId, replyIds } of strays) {
    // Who sent it again knew that the first had failed, or might have.
    const news = replyIds.filter((replyId) => !said.some(({ kind, details }) => kind === 'sent_again' && details?.replyId === replyId));
    if (news.length === 0 || said.some(({ details }) => details?.messageId === message.id)) continue;
    await tellOutcome(tx, conversation, people, { participantId, messageId: message.id, replyIds: news, address: message.addressNormalized, ...standingOf(message) });
  }
}

/** IDs alone, never the address: an activity outlives what an erasure takes from its conversation (SU-142). */
const tellOutcome = (tx: Db, conversation: SupportConversationRow, people: People, { participantId, messageId, replyIds, address, state, reason }: Standing & { participantId: string; messageId: string | null; replyIds: string[]; address: string | null }) =>
  appendActivity(tx, conversation, INLET, 'email_outcome', { participantId: people.personOf(participantId), messageId, replyIds, outcome: state, reason, oldAddress: !people.has(participantId, address) });

/**
 * SU-012, SU-068: once for an email, however many replies it held and whatever the provider says of it afterwards. The requester's opens the conversation;
 * somebody else's, or one to an address that is no longer the requester's, is an activity. What the requester had read in the application has reached them.
 */
async function tellFailures(tx: Db, conversation: SupportConversationRow, people: People): Promise<void> {
  const failed = await tx
    .select({ entryId: d.entryId, participantId: d.participantId, messageId: d.messageId, state: d.state, reason: d.reason, address: emailMessages.addressNormalized, clientPosition: e.clientPosition, readBeforeMerge: e.readBeforeMerge })
    .from(d).innerJoin(e, eq(e.id, d.entryId)).leftJoin(emailMessages, eq(emailMessages.id, d.messageId))
    .where(and(eq(e.conversationId, conversation.id), untold))
    .orderBy(asc(e.position));
  const groups = new Map<string, typeof failed>();
  for (const row of failed) {
    await settleTold(tx, row);
    const key = `${row.messageId} ${people.personOf(row.participantId)}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const events: SupportEvent[] = [];
  for (const rows of groups.values()) {
    const [first] = rows as [(typeof rows)[number]];
    const isRequester = people.personOf(first.participantId) === people.requesterId;
    if (isRequester && rows.every((row) => isRead(row, people.read))) continue;
    for (const { entryId, participantId, reason, ...row } of rows) if (!isRequester || !isRead(row, people.read)) events.push({ event: 'reply.failed', conversationId: conversation.id, entryId, participantId: people.personOf(participantId), reason });
    if (!isRequester || !people.has(first.participantId, first.address)) {
      await tellOutcome(tx, conversation, people, { ...first, replyIds: rows.map(({ entryId }) => entryId) });
      continue;
    }
    // Until they write: they will not, of an answer they never had, and nobody would see that it is open.
    if (conversation.snoozedUntilReply) await endSnooze(tx, conversation, INLET, { reason: 'delivery_failed' });
    await applyCause(tx, conversation, 'delivery_failed', INLET);
  }
  await queueSupportEvents(tx, conversation.supportDatabaseId, events);
}
const untold = and(eq(d.channel, 'email'), inArray(d.state, ['bounced', 'failed']), isNull(d.failureToldAt));
const settleTold = (tx: Db, { entryId, participantId }: Pick<SupportDeliveryRow, 'entryId' | 'participantId'>) =>
  tx.update(d).set({ failureToldAt: new Date() }).where(and(eq(d.entryId, entryId), eq(d.participantId, participantId), eq(d.channel, 'email')));

async function settleNews(tx: Db, conversation: SupportConversationRow, messageIds: readonly string[]): Promise<void> {
  const people = await peopleOf(tx, conversation.id);
  await follow(tx, conversation, messageIds, people);
  await tellFailures(tx, conversation, people);
}

// --- The two passes ----------------------------------------------------------------------------------------------

/** ponytail: this many conversations a pass, one after the other; the next pass takes the rest. */
const PASS_BATCH = 500;
type Found = { databaseId: string; conversationId: string; messageIds: string[] };

/** Those that failed, and when to look again: they neither fill the next passes nor the log. Of both passes, whose work is the same. */
const later = new Map<string, number>();
const AGAIN_MS = 30_000;
const room = (): number => PASS_BATCH + later.size;

async function each(ctx: AppContext, now: number, found: readonly Found[], work: (tx: Db, conversation: SupportConversationRow, messageIds: string[]) => Promise<void>): Promise<void> {
  if (later.size > 10_000) later.clear();
  for (const { databaseId, conversationId, messageIds } of found.filter((one) => (later.get(one.conversationId) ?? 0) <= now).slice(0, PASS_BATCH)) {
    later.delete(conversationId);
    try {
      await changing(ctx, databaseId, conversationId, (tx, conversation) => work(tx, conversation, messageIds));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'conversation_not_found') continue;
      later.set(conversationId, now + AGAIN_MS);
      ctx.log.error({ err: error, conversationId }, 'what became of the emails of a conversation could not be written, it is tried again');
    }
  }
}

/** What the email side has marked since. */
export async function carryNews(ctx: AppContext, now: number = ctx.now()): Promise<void> {
  const { rows } = await ctx.db.execute<Found>(sql`
    select support_database_id as "databaseId", conversation_id as "conversationId", array_agg(message_id) as "messageIds" from support_emails
     where moved_at is not null and conversation_id is not null
     group by support_database_id, conversation_id order by min(moved_at) limit ${room()}`);
  await each(ctx, now, rows, settleNews);
}

/**
 * How long after an email was sent it is still compared. Mail servers try for five days at most (RFC 5321, 4.5.4.1), and an event that finds no message is tried for seven
 * (EM-233): nothing new comes after twelve. One that waits needs no bound, since it is given up after a day.
 */
const COMPARED_DAYS = 14;

/**
 * From the side of the few deliveries that are not settled, by their partial index, and the message of each by its ID: neither table is read whole, however many
 * replies were ever sent or newsletters are in the log. Exported for the test of its plan.
 */
export const missedSql = (limit: number): SQL => {
  const wait = sql`d.state = 'waiting'`;
  const columns = sql`d.entry_id, d.support_database_id, d.message_id, d.state_at`;
  const message = sql`left join lateral (select g.state from email_messages g where g.id = d.message_id offset 0) g on true`;
  return sql`
    select "databaseId", "conversationId", coalesce(array_agg(distinct message_id) filter (where message_id is not null), '{}') as "messageIds" from (
      select u.support_database_id as "databaseId", (select e.conversation_id from support_entries e where e.id = u.entry_id) as "conversationId", u.message_id, u.state_at from (
        select ${columns} from support_deliveries d where d.state in ('bounced', 'failed') and d.failure_told_at is null
        union all select ${columns} from support_deliveries d where ${wait} and d.message_id is null and ${isGivenUp(sql`d.due_at`)}
        union all select ${columns} from support_deliveries d ${message} where ${wait} and d.message_id is not null and (g.state is null or g.state not in ('pending', 'queued', 'sending'))
        union all select ${columns} from support_deliveries d ${message} where d.state = 'sent' and d.state_at > now() - make_interval(days => ${COMPARED_DAYS}) and g.state <> 'accepted'
      ) u
    ) found group by "databaseId", "conversationId" order by min(state_at) limit ${limit}`;
};

/**
 * What no mark tells: news whose mark was lost, a failure that never was a message or whose channel was closed, and a reply that nothing could put in the queue for a
 * day, whatever held it (SU-050). One that is in the queue is given up there after the same day (`forgetSecretContent`).
 */
export async function missedNews(ctx: AppContext, now: number = ctx.now()): Promise<void> {
  const { rows } = await ctx.db.execute<Found>(missedSql(room()));
  await each(ctx, now, rows, async (tx, conversation, messageIds) => {
    const entries = tx.select({ id: e.id }).from(e).where(and(eq(e.conversationId, conversation.id), isNotNull(e.releasedAt)));
    await tx.update(d).set({ state: 'failed', reason: 'expired', stateAt: new Date() }).where(and(inArray(d.entryId, entries), eq(d.channel, 'email'), eq(d.state, 'waiting'), isNull(d.messageId), isGivenUp(sql`${d.dueAt}`)));
    await settleNews(tx, conversation, messageIds);
  });
}
const isGivenUp = (dueAt: SQL): SQL => sql`${dueAt} < now() - make_interval(secs => ${DAY_MS / 1_000})`;

// --- Again (SU-069) -------------------------------------------------------------------------------------------------

const nobodyNeedsIt = (message: string) => apiError('sending_state_conflict', message, [{ path: 'participantIds', code: 'sending_state_conflict', message }]);

/**
 * A member's act, never a key's. The deliveries wait again and the next pass queues them, at the address that is theirs by then; `queueFor` knows by the activity whose act it is.
 * What the provider has said is read first, under the locks, so that nobody is asked to repeat what has arrived, and a second press finds nobody who needs it.
 */
export async function sendAgain(ctx: AppContext, database: SupportDatabaseRow, principal: Principal, conversationId: string, entryId: string, { participantIds, mayReceiveTwice }: { participantIds?: string[] | undefined; mayReceiveTwice: boolean }): Promise<EntryView> {
  if (principal.kind !== 'user') throw apiError('insufficient_scope', 'Only a signed-in member can send a reply again. An API key cannot.');
  await changing(ctx, database.id, conversationId, async (tx, conversation) => {
    const [reply] = await tx.select({ clientPosition: e.clientPosition, readBeforeMerge: e.readBeforeMerge }).from(e).where(and(eq(e.id, entryId), eq(e.conversationId, conversation.id), eq(e.kind, 'reply'), isNotNull(e.releasedAt)));
    if (!reply) throw apiError('not_found', 'That reply does not exist, was taken back, or has not left yet.');
    if (conversation.filteredReason) throw invalidField('conversationId', 'This conversation is in Filtered. Bring it back to the inbox, then send the reply again.');
    const held = await tx.select({ id: m.messageId }).from(m).where(and(eq(m.conversationId, conversation.id), sql`${entryId} = any(${m.entryIds})`));
    await settleNews(tx, conversation, held.map(({ id }) => id));

    const people = await peopleOf(tx, conversation.id);
    const asked = participantIds && new Set(participantIds.map(people.personOf));
    const concerned = (await tx.select({ participantId: d.participantId, state: d.state }).from(d).where(and(eq(d.entryId, entryId), eq(d.channel, 'email'), inArray(d.state, ['bounced', 'failed', 'unknown']))))
      .map((row) => ({ ...row, person: people.personOf(row.participantId) }))
      .filter(({ person }) => (!asked || asked.has(person)) && !(person === people.requesterId && isRead(reply, people.read)));
    if (concerned.length === 0 || (asked && [...asked].some((id) => !concerned.some(({ person }) => person === id)))) throw nobodyNeedsIt('Nobody needs this reply again: it waits to leave, was sent, or was read in the application.');
    if (!mayReceiveTwice && concerned.some(({ state }) => state === 'unknown')) {
      throw apiError('confirmation_mismatch', 'Nobody knows whether this reply arrived. Sent again, the person may receive it twice. If that is acceptable, repeat the request with `mayReceiveTwice: true`.', [{ path: 'mayReceiveTwice', code: 'required', message: 'Confirm with true.' }]);
    }

    const { channel, participants } = await reach(tx, conversation);
    // By email alone: that the application shows it is no reason to be told that it was sent.
    const wanted = participants.filter(({ participantId }) => concerned.some(({ person }) => person === participantId)).map((one) => ({ ...one, app: false }));
    if (wanted.every(({ email }) => email === null)) throw apiError('recipient_unreachable', 'This reply cannot be sent again: no address is known, or no email database is linked.');
    assertReached({ channel, participants: wanted });
    const to = new Set(wanted.flatMap(({ participantId, email }) => (email && email.suppressed === null ? [participantId] : [])));
    for (const { person, participantId } of concerned.filter((one) => to.has(one.person))) {
      // By the row they have now: the queue knows no other.
      await settle(tx, [entryId], [participantId], { participantId: person, state: 'waiting', reason: null, messageId: null, dueAt: new Date(), readAt: null, failureToldAt: null });
    }
    await appendActivity(tx, conversation, conversationActor(principal), 'sent_again', { replyId: entryId, participantIds: [...to] });
  });
  return replyView(ctx.db, entryId);
}
