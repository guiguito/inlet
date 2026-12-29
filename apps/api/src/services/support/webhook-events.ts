import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { ALL_WEBHOOK_EVENTS, normalizeAddress, type SupportWebhookEventName } from '@inlet/shared/email';
import type { SupportState } from '@inlet/shared/support-core';
import type { Db } from '../../db/index.js';
import { supportConversations, supportDatabases, supportEntries, supportParticipants, supportTags, supportWebhookEndpoints, type ReplyUndo, type SupportDatabaseRow } from '../../db/schema.js';
import { derived, withoutReplyAddresses } from './reply-address.js';
import { stateToTell } from './undo.js';

/**
 * What the outbound webhooks of a support database tell (SU-133), and their queue (Foundations FD-034). An event is queued in the transaction that
 * records it, a row for each endpoint that asked for it, and `webhook-sender.ts` of Email sends it. The data are named in docs/API.md: IDs, the number,
 * the state, what was written, and the address and user ID of the requester; never a note, a name, a reply address, nor who a member is but by ID.
 *
 * **What a reply on its way does is not told until it leaves** (SU-082): neither the state it made nor whom it assigned. So what the receivers know of a
 * conversation is computed (`standingsOf`) under its lock, before the work of a transaction and after it, and the difference is told: a reply that is taken
 * back never was, and one state is told once, whatever made it.
 *
 * **Nobody is told of a conversation in Filtered**, nor of one that the team opened and whose first reply has not left, which may be taken back with it. Such a
 * one is told as opened when it comes to the inbox, or its reply leaves.
 *
 * **Locks:** the caller holds the conversation, and this asks for no other row. A database without an endpoint pays one look by index for each event, and another for each transaction.
 *
 * It is imported by timeline.ts, so nothing that leads back there is imported here.
 */
export type SupportEvent = { conversationId: string } & (
  /** With the message it began with. */
  | { event: 'conversation.opened' }
  /** `mergedInto`: it is part of that one now (SU-017). */
  | { event: 'conversation.state_changed'; previousState: SupportState; mergedInto?: string | null }
  | { event: 'conversation.assigned'; assigneeId: string | null; previousAssigneeId: string | null }
  /** IDs of tags. */
  | { event: 'conversation.tagged'; added: readonly string[]; removed: readonly string[] }
  | { event: 'conversation.rated'; answer: 'yes' | 'no' }
  /** Another than the one that opened it. */
  | { event: 'message.received'; entryId: string }
  | { event: 'reply.sent'; entryId: string }
  /** To one of those it went to by email. */
  | { event: 'reply.failed'; entryId: string; participantId: string; reason: string | null }
);

const c = supportConversations;
const e = supportEntries;
const p = supportParticipants;
const w = supportWebhookEndpoints;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;

// --- What the receivers know ------------------------------------------------------------------------------

/** The columns are spelled out: a query of one table names its columns alone, and `id` would be the entry's. */
const leaving = sql<ReplyUndo[] | null>`(select json_agg(r.undo order by r.position desc) from support_entries r where r.conversation_id = support_conversations.id and r.kind = 'reply' and r.released_at is null and r.undo ->> 'conversationId' = support_conversations.id)`;

async function readStandings(tx: Db, ids: readonly string[], when?: SQL) {
  const rows = await tx
    .select({
      id: c.id, number: c.number, state: c.state, stateSince: c.stateSince, solvedAt: c.solvedAt, assigneeId: c.assigneeId, mergedInto: c.mergedInto, leaving,
      isKnown: sql<boolean>`${c.filteredReason} is null and (${c.source} <> 'team' or ${c.firstRepliedAt} is not null or ${c.lastPersonAt} is not null)`,
      // One that was filtered as it opened has the time it opened at (`createConversation`): any other was told of before.
      wasKnown: sql<boolean>`coalesce(${c.filteredAt} <> ${c.createdAt}, false)`,
    })
    .from(c)
    .where(and(sql`${c.id} = any(${texts(ids)})`, when));
  return rows.map(({ leaving: undos, stateSince, solvedAt, ...row }) => {
    let { assigneeId } = row;
    for (const { before, after } of undos ?? []) if (assigneeId === after.assigneeId) assigneeId = before.assigneeId;
    return { ...row, assigneeId, state: stateToTell({ state: row.state, stateSince, solvedAt }, undos ?? []).state };
  });
}
type Standing = Awaited<ReturnType<typeof readStandings>>[number];
export type Standings = readonly Standing[];

/** Of these conversations, whose locks the caller has, before it changes them: for `tellChanges`. Nothing where no endpoint asks. */
export const standingsOf = (tx: Db, databaseId: string, ids: readonly string[]): Promise<Standings> =>
  ids.length === 0 ? Promise.resolve([]) : readStandings(tx, ids, sql`exists (select 1 from support_webhook_endpoints where support_database_id = ${databaseId} and events && ${texts([ALL_WEBHOOK_EVENTS, 'conversation.opened', 'conversation.state_changed', 'conversation.assigned'])})`);

/** What became of them since, once all is written. */
export async function tellChanges(tx: Db, databaseId: string, before: Standings): Promise<void> {
  if (before.length === 0) return;
  const now = new Map((await readStandings(tx, before.map(({ id }) => id))).map((one) => [one.id, one]));
  const events = before.flatMap((was): SupportEvent[] => {
    const is = now.get(was.id);
    if (!is) return [];
    const conversationId = is.id;
    const changed = (): SupportEvent[] => (is.state === was.state && is.mergedInto === was.mergedInto ? [] : [{ event: 'conversation.state_changed', conversationId, previousState: was.state, mergedInto: is.mergedInto }]);
    // Whose it was is said of the one that is left.
    if (is.mergedInto !== null) return was.isKnown ? changed() : [];
    if (!is.isKnown) return [];
    const isNew = !was.isKnown && !was.wasKnown;
    const previousAssigneeId = isNew ? null : was.assigneeId;
    return [
      ...(isNew ? [{ event: 'conversation.opened' as const, conversationId }] : changed()),
      ...(is.assigneeId === previousAssigneeId ? [] : [{ event: 'conversation.assigned' as const, conversationId, assigneeId: is.assigneeId, previousAssigneeId }]),
    ];
  });
  await queueSupportEvents(tx, databaseId, events);
}

// --- The queue ----------------------------------------------------------------------------------------------

const ROWS_AT_ONCE = 10_000;

/** Under the lock of their conversations, and once what happened is written: the state in the data is that of the end. */
export async function queueSupportEvents(tx: Db, databaseId: string, events: readonly SupportEvent[]): Promise<void> {
  if (events.length === 0) return;
  const endpoints = await tx.select({ id: w.id, events: w.events }).from(w).where(eq(w.supportDatabaseId, databaseId));
  const asks = (event: SupportWebhookEventName) => endpoints.filter((endpoint) => endpoint.events.includes(ALL_WEBHOOK_EVENTS) || endpoint.events.includes(event));
  const wanted = events.map((one) => ({ one, to: asks(one.event) })).filter(({ to }) => to.length > 0);
  if (wanted.length === 0) return;

  const ids = [...new Set(wanted.map(({ one }) => one.conversationId))];
  const known = new Map((await readStandings(tx, ids)).filter(({ isKnown }) => isKnown).map((one) => [one.id, one]));
  if (known.size === 0) return;
  const [database] = await tx.select({ secret: supportDatabases.secret }).from(supportDatabases).where(eq(supportDatabases.id, databaseId));
  const { people, written, tagNames } = await aboutOf(tx, wanted.map(({ one }) => one), known);

  const now = new Date();
  const rows = wanted.flatMap(({ one, to }) => {
    const conversation = known.get(one.conversationId);
    if (!conversation) return [];
    const person = people.get(conversation.mergedInto ?? conversation.id);
    const key = person?.email ? normalizeAddress(person.email)?.key : undefined;
    const said = one.event === 'conversation.opened' ? written.first.get(one.conversationId) : 'entryId' in one ? written.byId.get(one.entryId) : undefined;
    const row = {
      event: one.event, occurred_at: ((one.event === 'reply.sent' ? said?.releasedAt : said?.createdAt) ?? now).toISOString(), conversation_id: conversation.id,
      address_hash: key === undefined ? null : hashOf(database!, key),
      data: {
        conversationId: conversation.id, number: conversation.number, state: conversation.state,
        address: person?.email ?? null, addressVerified: person?.emailCertainty === 'verified', userId: person?.userId ?? null, userIdVerified: person?.userIdVerified ?? false,
        ...dataOf(one, said, tagNames),
      },
    };
    return to.map((endpoint) => ({ id: newId('webhookDelivery', 16), endpoint_id: endpoint.id, ...row }));
  });
  // In parts: one `jsonb` holds 256 MB, and a member who leaves may leave tens of thousands of conversations to ten endpoints.
  for (let from = 0; from < rows.length; from += ROWS_AT_ONCE) {
    await tx.execute(sql`
      insert into support_webhook_deliveries (id, endpoint_id, event, occurred_at, conversation_id, address_hash, data)
      select id, endpoint_id, event, occurred_at, conversation_id, address_hash, data
      from jsonb_to_recordset(${JSON.stringify(rows.slice(from, from + ROWS_AT_ONCE))}::jsonb) as r (id text, endpoint_id text, event text, occurred_at timestamptz, conversation_id text, address_hash text, data jsonb)`);
  }
}

const writtenColumns = {
  id: e.id, conversationId: e.conversationId, createdAt: e.createdAt, releasedAt: e.releasedAt,
  /** Inlet's own words on a mail that it could not read are not theirs. */
  text: sql<string | null>`case when ${e.mailFault} is null then ${e.text} end`,
  /** SU-055: of an email alone. Null for what came another way: `addressVerified` and `userIdVerified` say what is proven of the person then. */
  senderVerified: sql<boolean | null>`${e.verdict} = 'verified'`,
  /** Not of somebody a member added, nor of a stranger. */
  fromRequester: sql<boolean>`exists (select 1 from support_participants q where q.id = support_entries.participant_id and q.added_at is null)`,
};

/** All that the data say, read once somebody asks for it. */
async function aboutOf(tx: Db, events: readonly SupportEvent[], known: ReadonlyMap<string, Standing>) {
  const holders = [...known.values()].map(({ id, mergedInto }) => mergedInto ?? id);
  const people = await tx.select({ conversationId: p.conversationId, email: p.email, emailCertainty: p.emailCertainty, userId: p.userId, userIdVerified: p.userIdVerified }).from(p).where(and(sql`${p.conversationId} = any(${texts(holders)})`, eq(p.isRequester, true)));
  const entryIds = events.flatMap((one) => ('entryId' in one ? [one.entryId] : []));
  const opened = events.flatMap(({ event, conversationId }) => (event === 'conversation.opened' ? [conversationId] : []));
  const byId = entryIds.length === 0 ? [] : await tx.select(writtenColumns).from(e).where(inArray(e.id, entryIds));
  const first = opened.length === 0 ? [] : await tx.selectDistinctOn([e.conversationId], writtenColumns).from(e).where(and(inArray(e.conversationId, opened), eq(e.kind, 'message'))).orderBy(asc(e.conversationId), asc(e.position));
  const tagIds = events.flatMap((one) => (one.event === 'conversation.tagged' ? [...one.added, ...one.removed] : []));
  const tags = tagIds.length === 0 ? [] : await tx.select({ id: supportTags.id, name: supportTags.name }).from(supportTags).where(inArray(supportTags.id, tagIds));
  return {
    people: new Map(people.map((one) => [one.conversationId, one])),
    written: { byId: new Map(byId.map((one) => [one.id, one])), first: new Map(first.map((one) => [one.conversationId, one])) },
    tagNames: new Map(tags.map(({ id, name }) => [id, name])),
  };
}
type Written = { id: string; text: string | null; senderVerified: boolean | null; fromRequester: boolean };

function dataOf(one: SupportEvent, said: Written | undefined, tagNames: ReadonlyMap<string, string>): Record<string, unknown> {
  // A person may paste their own reply address in the application (SU-067).
  const text = said?.text == null ? null : withoutReplyAddresses(said.text);
  const tags = (ids: readonly string[]) => ids.flatMap((id) => (tagNames.has(id) ? [{ id, name: tagNames.get(id)! }] : []));
  switch (one.event) {
    case 'conversation.opened': return { entryId: said?.id ?? null, text, senderVerified: said?.senderVerified ?? null, fromRequester: said?.fromRequester ?? null };
    case 'conversation.state_changed': return { previousState: one.previousState, mergedInto: one.mergedInto ?? null };
    case 'conversation.assigned': return { assigneeId: one.assigneeId, previousAssigneeId: one.previousAssigneeId };
    case 'conversation.tagged': return { added: tags(one.added), removed: tags(one.removed) };
    case 'conversation.rated': return { answer: one.answer };
    case 'message.received': return { entryId: one.entryId, text, senderVerified: said?.senderVerified ?? null, fromRequester: said?.fromRequester ?? false };
    case 'reply.sent': return { entryId: one.entryId, text };
    case 'reply.failed': return { entryId: one.entryId, participantId: one.participantId, reason: one.reason };
  }
}

// --- Forgetting ----------------------------------------------------------------------------------------------

const hashOf = (database: Pick<SupportDatabaseRow, 'secret'>, key: string): string => derived(database, `webhook:${key}`);

/** SU-018, SU-142: of conversations that go, whose locks the caller has: what waits, and what was sent. What is being sent at this instant leaves, and its answer is written nowhere. */
export const forgetDeliveries = (tx: Db, conversationIds: readonly string[]) => tx.execute(sql`delete from support_webhook_deliveries where conversation_id = any(${texts(conversationIds)})`);

/**
 * SU-142: what names somebody who is erased in conversations that stay: the address or the user ID that a requester had at the time, and what they wrote, or others with their words in it.
 *
 * ponytail: no index has the user ID and the entry: it reads the log of the database, 30 days of it, as Email's does.
 */
export const forgetDeliveriesAbout = (tx: Db, { id, secret }: Pick<SupportDatabaseRow, 'id' | 'secret'>, { key, userId, entryIds }: { key: string | null; userId: string | null; entryIds: readonly string[] }) =>
  tx.execute(sql`
    delete from support_webhook_deliveries where endpoint_id in (select id from support_webhook_endpoints where support_database_id = ${id})
      and (address_hash = ${key === null ? null : hashOf({ secret }, key)} or data ->> 'userId' = ${userId} or data ->> 'entryId' = any(${texts(entryIds)}))`);
