import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { sanitizeText } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailDatabases, emailMessages, emailOptOuts, emailProviderEvents, supportAddresses, type EmailConnectionRow, type EmailDatabaseRow, type EmailProviderEventRow } from '../../db/schema.js';
import { BucketedCounters } from '../../lib/buckets.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { refusedForAuthentication } from './connection-state.js';
import { contactTransaction, lockAddress } from './contacts-transaction.js';
import { lockEmailDatabase } from './databases.js';
import { forRegistered, storeNotices } from './inbound/mail.js';
import { eventsBack } from './notices.js';
import { capabilitiesOf, clientOf, errorName } from './provider-clients.js';
import { PROVIDER_EVENTS, type EventRequest, type ProviderEvent, type ReceivedEvent } from './providers/contract.js';
import { cleanedOfSources } from './outgoing.js';
import { withoutLinkTokens } from './public-tokens.js';
import { addsOutcome, afterEvent, eventTime, holdRecipients, lockMessages, recordMessageEvents, writeMessages, type Evidence, type MessageEvent, type MessageFacts, type MessagePatch } from './states.js';
import { leaveByLink } from './subscriptions.js';
import { addressHash, lockHolders, suppressAddress } from './suppressions.js';

/**
 * What the providers report (EM-230 to EM-235). An event is stored once it is proven, answered, and
 * processed afterwards. Marking one processed and applying it are one transaction, so a crash repeats
 * nothing, and `afterEvent` makes the order of arrival indifferent.
 */

/** EM-233. */
const EVENT_DAYS = 7;
const BATCH = 500;

// --- Taking them in ------------------------------------------------------------

/** EM-232: written before it is answered, once for each event ID of a connection. Answers how many are new. */
export async function storeEvents(ctx: AppContext, connection: Pick<EmailConnectionRow, 'id' | 'emailDatabaseId' | 'lastEventAt'>, events: readonly ReceivedEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  const clean = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null), (_, part: unknown) => (typeof part === 'string' ? sanitizeText(part) : part));
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, connection.emailDatabaseId);
    // In one order: two requests that bring the same events would otherwise wait for each other.
    const inOrder = [...events].sort((a, b) => (a.eventId < b.eventId ? -1 : 1));
    const stored = await tx
      .insert(emailProviderEvents)
      .values(inOrder.map(({ eventId, payload }) => ({ connectionId: connection.id, emailDatabaseId: connection.emailDatabaseId, eventId: eventId.slice(0, 500), payload: clean(payload) })))
      .onConflictDoNothing()
      .returning({ eventId: emailProviderEvents.eventId });
    // Shown as an age, so ten seconds are near enough, and a busy webhook does not queue for this row.
    if (stored.length > 0 && (connection.lastEventAt === null || Date.now() - connection.lastEventAt.getTime() > 10_000)) {
      await tx.update(emailConnections).set({ lastEventAt: new Date() }).where(eq(emailConnections.id, connection.id));
      await eventsBack(tx, connection);
    }
    // EM-247: mail for no receiving domain of this connection. Nothing else would show that it came.
    const foreign = stored.filter(({ eventId }) => events.some((event) => event.notice === null && event.eventId.slice(0, 500) === eventId)).length;
    if (foreign > 0) await tx.update(emailConnections).set({ eventsUnmatched: sql`${emailConnections.eventsUnmatched} + ${foreign}` }).where(eq(emailConnections.id, connection.id));
    return stored.length;
  });
}

const refusals = new BucketedCounters(5_000, 13, 10_000);
export const forgetRefusals = (): void => refusals.clear();

/**
 * EM-231, EM-208: a post to the event address of a connection. The proof is read before anything else
 * and an event that has it is never limited; those without it are refused, counted, and limited for this
 * connection alone, past which they are not even counted in PostgreSQL.
 */
export async function receiveEvents(ctx: AppContext, connectionId: string, request: EventRequest): Promise<number> {
  const [connection] = await ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId));
  if (!connection || capabilitiesOf(connection).events.arrive !== 'webhook') throw apiError('not_found', 'No connection receives events at this address.');
  let events: ReceivedEvent[] | null = null;
  try {
    events = clientOf(ctx, connection).readEvents(request);
  } catch (error) {
    ctx.log.warn({ error: errorName(error), connectionId }, 'an event could not be read, it is refused');
  }
  if (events) {
    events = await forRegistered(ctx.db, connectionId, events);
    const notices = events.flatMap(({ notice }) => notice ?? []);
    // SU-054: committed before the provider is answered.
    const told = await storeNotices(ctx, connection, notices);
    return told + (await storeEvents(ctx, connection, events.filter(({ notice }) => !notice)));
  }
  const wait = ctx.env.INLET_DISABLE_RATE_LIMITS ? 0 : refusals.waitMs(connectionId, 1, ctx.env.limits.emailPublicFailuresPerMinute, Date.now());
  if (wait > 0) throw new ApiError('rate_limit_exceeded', 'Too many events without a valid proof for this connection.', undefined, { retryAfterSeconds: Math.ceil(wait / 1000) });
  refusals.add(connectionId, 1, Date.now());
  await ctx.db.update(emailConnections).set({ eventsRefused: sql`${emailConnections.eventsRefused} + 1` }).where(eq(emailConnections.id, connectionId));
  throw apiError('unauthenticated', 'This event does not prove that it comes from the account of this connection.');
}

// --- Processing ------------------------------------------------------------------

/**
 * EM-264: a refusal that names authentication (RFC 7372, and what Outlook and Gmail add) is about how the
 * domain is set up, and says nothing of the person: it suppresses nobody, and `refusedForAuthentication` says what it stops.
 */
export function isAuthenticationRefusal(diagnostic: string | null): boolean {
  const words = diagnostic ?? '';
  const statuses = words.match(ENHANCED_STATUS) ?? [];
  if (statuses.some((status) => AUTHENTICATION_STATUS.test(status)) || YAHOO_AUTHENTICATION.test(words)) return true;
  // Many servers have one code for every policy, and name this one in words.
  return AUTHENTICATION_WORDS.test(words) && statuses.every((status) => GENERAL_STATUS.test(status));
}
/** RFC 3463, and no part of a network address. */
const ENHANCED_STATUS = /(?<![\d.])[45]\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/g;
/** 20 to 27 of RFC 7372 and 7505; 24 to 27, 30, 32 and 40 of Gmail, which first refuses for a time (4.7); 509 and 515 of Microsoft. */
const AUTHENTICATION_STATUS = /^[45]\.7\.(?:2[0-7]|30|32|40|509|515)$/;
const GENERAL_STATUS = /^[45]\.(?:[035]\.0|7\.[01])$/;
/** Not where it says that they passed, nor in the name of a rule of a spam filter. */
const AUTHENTICATION_WORDS = /\b(?:SPF|DKIM|DMARC)\b(?!\s*[=:]\s*pass)/i;
/** What Yahoo answers to mail that fails DMARC. Its other refusals for policy have other words. */
const YAHOO_AUTHENTICATION = /5\.7\.9 Message not accepted for policy reasons/i;

/** An SMTP reply code or an enhanced status of a refusal (RFC 3463), and no part of an address, a date or a longer number. */
const REFUSAL_STATUS = /(?<![\w.])[45](?:\d\d|\.\d{1,3}\.\d{1,3})(?![\w.]*\d)/;

/**
 * EM-230: a bounce of undetermined class counts as soft. Only one without an SMTP status stays `undetermined`: it
 * says nothing, and is information once the message is known to have been delivered (EM-234, `afterEvent`).
 */
export const bounceClassOf = ({ bounceClass = 'undetermined', diagnostic }: Pick<ProviderEvent, 'bounceClass' | 'diagnostic'>): NonNullable<ProviderEvent['bounceClass']> =>
  bounceClass === 'undetermined' && REFUSAL_STATUS.test(diagnostic ?? '') ? 'soft' : bounceClass;

type Matched = { row: EmailProviderEventRow; event: ProviderEvent; evidence: Evidence; message: Pick<MessageFacts, 'id' | 'sendingKind' | 'contactId' | 'address' | 'addressNormalized' | 'senderDomain' | 'listId' | 'storeContent'>; connection: EmailConnectionRow; database: EmailDatabaseRow };

/** 2 seconds, doubled, up to six hours: one that came before its send was recorded finds it at once, and one of another application is seldom asked about. */
const nextTry = (attempts: number): Date => new Date(Date.now() + Math.min(6 * 3_600_000, 2_000 * 2 ** Math.min(attempts, 14)));

const key = ({ connectionId, eventId }: Pick<EmailProviderEventRow, 'connectionId' | 'eventId'>) => `${connectionId} ${eventId}`;
const isOneOf = (rows: readonly Pick<EmailProviderEventRow, 'connectionId' | 'eventId'>[]) =>
  sql`(${emailProviderEvents.connectionId}, ${emailProviderEvents.eventId}) in (select * from unnest(${sql.param(rows.map((row) => row.connectionId))}::text[], ${sql.param(rows.map((row) => row.eventId))}::text[]))`;

/** One batch of what is due. Answers how many it took. */
export async function processEvents(ctx: AppContext): Promise<number> {
  const taken = await ctx.db.execute<{ connection_id: string; event_id: string }>(sql`
    update email_provider_events e set attempts = e.attempts + 1, next_attempt_at = now() + interval '1 minute'
    from (
      select e.connection_id, e.event_id from email_provider_events e join email_databases d on d.id = e.email_database_id
      where e.processed_at is null and e.next_attempt_at <= now() order by e.next_attempt_at limit ${BATCH} for update of e skip locked
    ) due where e.connection_id = due.connection_id and e.event_id = due.event_id returning e.connection_id, e.event_id`);
  if (taken.rows.length === 0) return 0;
  const rows = await ctx.db.select().from(emailProviderEvents).where(isOneOf(taken.rows.map((row) => ({ connectionId: row.connection_id, eventId: row.event_id }))));
  const matched = await match(ctx, rows);

  // Those that may suppress an address go one by one, each with the locks of its person; the others together.
  const alone = matched.filter(({ evidence }) => evidence.type === 'bounced' || evidence.type === 'suppressed' || evidence.type === 'complained');
  const together = matched.filter((one) => !alone.includes(one));
  for (const databaseId of new Set(together.map(({ database }) => database.id))) {
    const ofDatabase = together.filter(({ database }) => database.id === databaseId);
    await ctx.db.transaction((tx) => apply(tx, databaseId, ofDatabase)).catch(async (error: unknown) => {
      if (ofDatabase.length === 1) return failed(ctx, error, ofDatabase);
      // One that cannot be applied does not hold back the others.
      for (const one of ofDatabase) await ctx.db.transaction((tx) => apply(tx, databaseId, [one])).catch((again: unknown) => failed(ctx, again, [one]));
    });
  }
  for (const one of alone) await applyToPerson(ctx, one).catch((error: unknown) => failed(ctx, error, [one]));
  return rows.length;
}

const failed = (ctx: AppContext, error: unknown, events: readonly Matched[]): void => {
  if ((error as { code?: unknown }).code === 'email_database_not_found') return;
  ctx.log.error({ err: error, events: events.length }, 'provider events could not be processed, they are tried again');
};

/** EM-233: by our reference, else by the provider's ID. What finds no message waits; what is about none is done. */
async function match(ctx: AppContext, rows: readonly EmailProviderEventRow[]): Promise<Matched[]> {
  const found = await ctx.db.select({ connection: emailConnections, database: emailDatabases }).from(emailConnections).innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId)).where(inArray(emailConnections.id, [...new Set(rows.map((row) => row.connectionId))]));
  const connections = new Map(found.map((one) => [one.connection.id, one]));
  const done: EmailProviderEventRow[] = [];
  const read: { row: EmailProviderEventRow; event: ProviderEvent; at: (typeof found)[number] }[] = [];
  // One whose credential cannot be opened now, as when Inlet was started without its key: its events wait, and are tried again in a minute.
  const clients = new Map(found.flatMap(({ connection }) => {
    try {
      return [[connection.id, clientOf(ctx, connection)] as const];
    } catch (error) {
      ctx.log.warn({ error: errorName(error), connectionId: connection.id }, 'a mail connection cannot be opened, its events wait');
      return [];
    }
  }));
  for (const row of rows) {
    const at = connections.get(row.connectionId);
    // Its connection was deleted, or its payload erased: nobody can read it any more.
    if (!at || row.payload === null) {
      done.push(row);
      continue;
    }
    const client = clients.get(row.connectionId);
    if (!client) continue;
    try {
      read.push({ row, at, event: client.interpretEvent(row.payload) });
    } catch (error) {
      ctx.log.warn({ error: errorName(error), connectionId: row.connectionId }, 'a provider event was not understood, it changes nothing');
      done.push(row);
    }
  }

  const references = [...new Set(read.flatMap(({ event }) => event.reference ?? []))];
  const providerIds = [...new Set(read.flatMap(({ event }) => event.providerMessageId ?? []))];
  const columns = { id: emailMessages.id, sendingKind: emailMessages.sendingKind, databaseId: emailMessages.emailDatabaseId, contactId: emailMessages.contactId, address: emailMessages.address, addressNormalized: emailMessages.addressNormalized, senderDomain: emailMessages.senderDomain, listId: emailMessages.listId, storeContent: emailMessages.storeContent, providerMessageId: emailMessages.providerMessageId, recipientDomain: emailMessages.recipientDomain, stateReason: emailMessages.stateReason, deliveredAt: emailMessages.deliveredAt };
  const byReference = new Map((references.length === 0 ? [] : await ctx.db.select(columns).from(emailMessages).where(inArray(emailMessages.id, references))).map((message) => [message.id, message]));
  const byProviderId = providerIds.length === 0 ? [] : await ctx.db.select(columns).from(emailMessages).where(inArray(emailMessages.providerMessageId, providerIds));

  const matched: Matched[] = [];
  const refused = new Map<string, { domain: Parameters<typeof refusedForAuthentication>[1]; recipientDomains: Set<string> }>();
  for (const { row, event, at } of read) {
    // Only a message of the connection's own database: whoever holds an account proves nothing about another's.
    const mine = (message: { databaseId: string } | undefined) => message?.databaseId === at.database.id;
    const named = event.reference === null ? undefined : byReference.get(event.reference);
    const same = byProviderId.filter((message) => mine(message) && message.providerMessageId === event.providerMessageId);
    // Some providers give one ID to a whole batch.
    const recipient = event.recipient === null ? null : normalizeAddress(event.recipient)?.key;
    const message = mine(named) ? named : same.length > 1 ? same.find((one) => one.addressNormalized === recipient) : same[0];
    if (message) {
      const refusal = (event.type === 'bounced' || event.type === 'failed') && isAuthenticationRefusal(event.diagnostic);
      const evidence: Evidence = {
        type: refusal ? 'failed' : event.type, at: event.occurredAt, diagnostic: event.diagnostic === null ? null : cleanedOfSources(withoutLinkTokens(event.diagnostic)).slice(0, 2_000), providerMessageId: event.providerMessageId,
        ...(refusal ? { reason: 'authentication' } : {}), ...(event.type === 'bounced' ? { bounceClass: bounceClassOf(event) } : {}), ...(event.countsAsBounce ? { countsAsBounce: true } : {}),
      };
      // News repeated of a message it is known of says nothing new. One that was delivered was not refused: whoever got it knows where its bounces go, and could send one.
      if (refusal && message.stateReason !== 'authentication' && message.deliveredAt === null) {
        const of = `${at.connection.id} ${message.senderDomain}`;
        const one = refused.get(of) ?? { domain: { databaseId: at.database.id, connectionId: at.connection.id, name: message.senderDomain }, recipientDomains: new Set<string>() };
        refused.set(of, { ...one, recipientDomains: one.recipientDomains.add(message.recipientDomain) });
      }
      matched.push({ row, event, evidence, message, connection: at.connection, database: at.database });
    } else if (event.type === 'informational') done.push(row);
    // Its message is recorded before it leaves (EM-225), so one that is not here is of another email database on the same account, or gone: nothing here says to whom. It is counted when its week is over.
    else if (event.reference !== null) await ctx.db.update(emailProviderEvents).set({ payload: null, nextAttemptAt: new Date(Date.now() + 2 * EVENT_DAYS * 86_400_000) }).where(isOneOf([row]));
    else await ctx.db.update(emailProviderEvents).set({ nextAttemptAt: nextTry(row.attempts) }).where(isOneOf([row]));
  }
  // Before the messages are marked, and doing it twice changes nothing: a crash in between forgets no pause.
  for (const { domain, recipientDomains } of refused.values()) await ctx.db.transaction((tx) => refusedForAuthentication(tx, domain, recipientDomains));
  // EM-146: whatever they name is with no message, where an erasure would find it.
  if (done.length > 0) await ctx.db.update(emailProviderEvents).set({ processedAt: new Date(), payload: null }).where(isOneOf(done));
  return matched;
}

/** Marks events processed, and answers those this transaction is the first to. */
async function takeOnce(tx: Db, events: readonly Matched[]): Promise<Matched[]> {
  const marked = await tx
    .update(emailProviderEvents)
    .set({
      processedAt: new Date(),
      messageId: sql`(${sql.param(JSON.stringify(Object.fromEntries(events.map(({ row, message }) => [key(row), message.id]))))}::jsonb) ->> (connection_id || ' ' || event_id)`,
      // EM-078: a provider may repeat the subject in its events.
      payload: sql`case when connection_id || ' ' || event_id = any(${sql.param(events.filter(({ message }) => !message.storeContent).map(({ row }) => key(row)))}::text[]) then null else ${emailProviderEvents.payload} end`,
    })
    .where(and(isOneOf(events.map(({ row }) => row)), isNull(emailProviderEvents.processedAt)))
    .returning({ connectionId: emailProviderEvents.connectionId, eventId: emailProviderEvents.eventId });
  const first = new Set(marked.map(key));
  return events.filter(({ row }) => first.has(key(row)));
}

/** What the events make of their messages, whose rows are locked. */
async function applyToMessages(tx: Db, databaseId: string, events: readonly Matched[]): Promise<{ added: Set<Matched>; now: Map<string, MessageFacts> }> {
  const held = new Map((await lockMessages(tx, [...new Set(events.map(({ message }) => message.id))])).map((message) => [message.id, { before: message, now: message, patch: {} as MessagePatch }]));
  const history: MessageEvent[] = [];
  const added = new Set<Matched>();
  // Of one instant, as they follow each other: what is told in the same second was not told in the order of its rows.
  for (const one of [...events].sort((a, b) => a.evidence.at.getTime() - b.evidence.at.getTime() || PROVIDER_EVENTS.indexOf(a.event.type) - PROVIDER_EVENTS.indexOf(b.event.type))) {
    const { evidence, message: { id }, row } = one;
    const message = held.get(id);
    if (!message) continue;
    const occurredAt = eventTime(message.now, evidence.at);
    const patch = afterEvent(message.now, evidence);
    if (patch) {
      Object.assign(message.patch, patch);
      message.now = { ...message.now, ...patch };
    }
    const outcome = addsOutcome(patch);
    if (outcome) added.add(one);
    // After a delivery, a bounce that says nothing is kept as what it is.
    const type = evidence.type === 'bounced' && evidence.bounceClass === 'undetermined' && message.now.deliveredAt !== null ? 'informational' : evidence.type;
    if (outcome || type === 'delayed' || type === 'informational') {
      history.push({ emailDatabaseId: databaseId, messageId: id, type, occurredAt, bounceClass: type === 'bounced' ? (evidence.bounceClass ?? 'undetermined') : null, diagnostic: message.now.addressRemoved ? null : evidence.diagnostic, providerEventId: row.eventId });
    }
  }
  // EM-057: the event itself names somebody who was deleted.
  const erased = events.filter(({ message: { id } }) => held.get(id)?.before.addressRemoved !== false).map(({ row }) => row);
  if (erased.length > 0) await tx.update(emailProviderEvents).set({ payload: null }).where(isOneOf(erased));
  await recordMessageEvents(tx, history);
  await writeMessages(tx, [...held.values()].map(({ before, patch }) => ({ before, patch })));
  await nameSupportMessages(tx, events.flatMap(({ event: { messageIdHeader }, message: { id } }) => (messageIdHeader !== undefined && held.get(id)?.before.sendingKind === 'support' ? [{ id, header: messageIdHeader }] : [])));
  return { added, now: new Map([...held].map(([id, message]) => [id, message.now])) };
}

/** SU-056: what an answer will name. Its row is waited for no more than in `writeMessages`; the next event of the message says it again. */
async function nameSupportMessages(tx: Db, named: readonly { id: string; header: string }[]): Promise<void> {
  if (named.length === 0) return;
  await tx.execute(sql`
    with held as (select message_id from support_emails where message_id = any(${sql.param(named.map(({ id }) => id))}::text[]) for update skip locked)
    update support_emails x set provider_message_id = ${sql.param(JSON.stringify(Object.fromEntries(named.map(({ id, header }) => [id, header]))))}::jsonb ->> x.message_id from held where held.message_id = x.message_id`);
}

async function apply(tx: Db, databaseId: string, events: readonly Matched[]): Promise<void> {
  await lockEmailDatabase(tx, databaseId);
  await holdRecipients(tx, events.map(({ message }) => message.id));
  const first = await takeOnce(tx, events);
  if (first.length > 0) await applyToMessages(tx, databaseId, first);
}

/** EM-052: a bounce, a complaint, or a refusal by the provider's own list, and what it stops. */
async function applyToPerson(ctx: AppContext, one: Matched): Promise<void> {
  const { database, connection, event, evidence, message } = one;
  // The message keeps the address it went to; an erased one is known by what the event says, and only as a hash.
  const address = message.address !== null && message.addressNormalized !== null ? { address: message.address, key: message.addressNormalized } : event.recipient === null ? null : normalizeAddress(event.recipient);
  await contactTransaction(ctx, async (tx) => {
    await lockEmailDatabase(tx, database.id);
    const hash = address && addressHash(database, address);
    if (hash) await lockAddress(tx, hash);
    const holders = hash ? await lockHolders(tx, database.id, hash, message.contactId ?? undefined) : [];
    await holdRecipients(tx, [message.id]);
    if ((await takeOnce(tx, [one])).length === 0) return;
    const { added, now } = await applyToMessages(tx, database.id, [one]);
    // What it repeats was acted on, and may have been lifted since.
    if (!address || !hash || !added.has(one)) return;
    // SU-053: the test of a support address says how the channel is, and the next one, once it is put right, has to leave.
    if (message.sendingKind === 'diagnostic' && evidence.type !== 'complained' && (await tx.$count(supportAddresses, eq(supportAddresses.address, address.key))) > 0) return;

    const suppress = async (reason: 'hard_bounce' | 'complaint' | 'manual', source: 'bounce' | 'complaint' | 'provider', note?: string) => {
      if (!now.get(message.id)?.address && !holders.some((contact) => contact.addressHash === hash)) {
        // EM-057: the hash of an address that was deleted, never the address.
        await tx.insert(emailOptOuts).values({ emailDatabaseId: database.id, addressHash: hash, subject: reason, source }).onConflictDoNothing();
      } else await suppressAddress(tx, database, { address, reason, source, messageId: message.id, connectionId: connection.id, ...(note ? { note } : {}), ...(source === 'provider' ? { enteredAt: event.occurredAt } : {}) });
    };
    if (evidence.type === 'complained') {
      await suppress('complaint', 'complaint');
      if (message.listId) await leaveByLink(tx, database, { contactId: message.contactId ?? '', addressHash: hash, listId: message.listId }, { source: 'complaint', actor: { userId: null, credentialId: null }, messageId: message.id });
    } else if (evidence.type === 'suppressed') await suppress(event.suppressedFor ?? 'hard_bounce', 'provider');
    else if (evidence.bounceClass === 'hard') await suppress('hard_bounce', 'bounce');
    // One that says nothing counts from the next message on: the news of its delivery may still be on its way.
    else if (await keepsBouncing(tx, database.id, address.key, evidence.bounceClass === 'undetermined' ? message.id : null)) await suppress('hard_bounce', 'bounce', `${SOFT_BOUNCES} soft bounces in a row over ${SOFT_DAYS} days or more, and nothing delivered between them.`);
  });
}

const SOFT_BOUNCES = 5;
const SOFT_DAYS = 7;

/** EM-052: the last five answers for an address are soft bounces, at least seven days from first to last. */
async function keepsBouncing(tx: Db, databaseId: string, addressKey: string, without: string | null): Promise<boolean> {
  const rows = await tx.execute<{ bounced: boolean; at: string }>(sql`
    select bounced_at is not null as bounced, coalesce(bounced_at, delivered_at)::text as at from email_messages
    where address_normalized = ${addressKey} and email_database_id = ${databaseId} and (bounced_at is not null or delivered_at is not null) and state_reason is distinct from 'provider_list' and id is distinct from ${without}
    order by coalesce(bounced_at, delivered_at) desc limit 100`);
  const deliveredAt = rows.rows.findIndex(({ bounced }) => !bounced);
  const bounces = deliveredAt === -1 ? rows.rows : rows.rows.slice(0, deliveredAt);
  return bounces.length >= SOFT_BOUNCES && Date.parse(bounces[0]!.at) - Date.parse(bounces.at(-1)!.at) >= SOFT_DAYS * 86_400_000;
}

/** EM-233: a week later the whole event goes, matched or not; one that never found its message is counted. */
export async function forgetOldEvents(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  let forgotten = 0;
  for (const { id } of await ctx.db.select({ id: emailDatabases.id }).from(emailDatabases)) {
    for (;;) {
      if (stopping()) return forgotten;
      const gone = await ctx.db.transaction(async (tx) => {
        const rows = await tx.execute<{ connection_id: string; unmatched: boolean }>(sql`
          delete from email_provider_events where (connection_id, event_id) in (
            select connection_id, event_id from email_provider_events where email_database_id = ${id} and received_at < now() - make_interval(days => ${EVENT_DAYS}) order by received_at limit 5000)
          returning connection_id, processed_at is null as unmatched`);
        const unmatched = new Map<string, number>();
        for (const row of rows.rows) if (row.unmatched) unmatched.set(row.connection_id, (unmatched.get(row.connection_id) ?? 0) + 1);
        for (const [connectionId, n] of [...unmatched].sort()) await tx.update(emailConnections).set({ eventsUnmatched: sql`${emailConnections.eventsUnmatched} + ${n}` }).where(eq(emailConnections.id, connectionId));
        return rows.rows.length;
      });
      forgotten += gone;
      if (gone < 5_000) break;
    }
  }
  return forgotten;
}
