import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { ALL_WEBHOOK_EVENTS, type WebhookEventName } from '@inlet/shared/email';
import type { Db } from '../../db/index.js';
import { emailContacts, emailDatabases, emailWebhookEndpoints, type EmailContactRow, type EmailWebhookEndpointRow } from '../../db/schema.js';
import type { MessageFacts } from './states.js';
import type { SubscriptionChange } from './subscriptions.js';
import { addressHash } from './suppressions.js';

/**
 * What outbound webhooks tell (EM-131, EM-132), and their queue (Foundations FD-034). An event is queued in the
 * transaction that records it: a row for each endpoint that asked for it, whose ID is what the receiver knows it by.
 * `webhook-sender.ts` sends them. The data are named in docs/API.md: IDs, and the address and user ID of the person;
 * never what a message says, the values it was made of, or a link that acts for its reader.
 */
export type WebhookEvent = {
  event: WebhookEventName;
  occurredAt: Date;
  /** Whom it is about. `userId` left out is read from the contact. None for an issue or a campaign, whose data name nobody. */
  person?: { contactId: string | null; address: string | null; addressKey: string | null; userId?: string | null };
  /** What an endpoint may be limited to; left out where the event has no such thing, and the limit then does not apply. */
  listId?: string | null;
  stream?: string;
  labels?: readonly string[];
  data: Record<string, unknown>;
};

/** EM-131. A limit is about the events that have what it names: which kinds of event come is for `events` to say. */
export function wants(endpoint: Pick<EmailWebhookEndpointRow, 'events' | 'listIds' | 'streams' | 'labels'>, event: Pick<WebhookEvent, 'event' | 'listId' | 'stream' | 'labels'>): boolean {
  const { events, listIds, streams, labels } = endpoint;
  return (
    (events.includes(ALL_WEBHOOK_EVENTS) || events.includes(event.event)) &&
    (listIds.length === 0 || event.listId === undefined || (event.listId !== null && listIds.includes(event.listId))) &&
    (streams.length === 0 || event.stream === undefined || streams.includes(event.stream)) &&
    (labels.length === 0 || event.labels === undefined || event.labels.some((label) => labels.includes(label)))
  );
}

/**
 * Queues events of one email database. Without an endpoint it costs one read by index, and with some one insert however
 * many events. An endpoint that is paused or disabled gets its rows too: they wait, for 30 days at most.
 */
export async function queueWebhookEvents(tx: Db, databaseId: string, events: readonly WebhookEvent[]): Promise<void> {
  if (events.length === 0) return;
  const e = emailWebhookEndpoints;
  const endpoints = await tx
    .select({ id: e.id, events: e.events, listIds: e.listIds, streams: e.streams, labels: e.labels, signingSecret: emailDatabases.signingSecret })
    .from(e)
    .innerJoin(emailDatabases, eq(emailDatabases.id, e.emailDatabaseId))
    .where(eq(e.emailDatabaseId, databaseId));
  const wanted = events.map((event) => ({ event, to: endpoints.filter((endpoint) => wants(endpoint, event)) })).filter(({ to }) => to.length > 0);
  if (wanted.length === 0) return;

  const unread = [...new Set(wanted.flatMap(({ event: { person } }) => (person?.userId === undefined && person?.contactId ? [person.contactId] : [])))];
  const userIds = new Map(unread.length === 0 ? [] : (await tx.select({ id: emailContacts.id, userId: emailContacts.userId }).from(emailContacts).where(inArray(emailContacts.id, unread))).map((row) => [row.id, row.userId]));
  const rows = wanted.flatMap(({ event: { event, occurredAt, person, data }, to }) => {
    const { contactId, address, addressKey } = person ?? { contactId: null, address: null, addressKey: null };
    const userId = person?.userId ?? (contactId === null ? null : (userIds.get(contactId) ?? null));
    const row = { event, occurred_at: occurredAt.toISOString(), contact_id: contactId, address_hash: addressKey === null ? null : addressHash(endpoints[0]!, { key: addressKey }), data: person ? { contactId, address, userId, ...data } : data };
    return to.map((endpoint) => ({ id: newId('webhookDelivery', 16), endpoint_id: endpoint.id, ...row }));
  });
  await tx.execute(sql`
    insert into email_webhook_deliveries (id, endpoint_id, event, occurred_at, contact_id, address_hash, data)
    select id, endpoint_id, event, occurred_at, contact_id, address_hash, data
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r (id text, endpoint_id text, event text, occurred_at timestamptz, contact_id text, address_hash text, data jsonb)`);
}

/** EM-146: what was, or was to be, told of these addresses, whose hashes a contact holds with its former ones. What is being sent at this instant leaves. */
export async function forgetWebhookDeliveries(tx: Db, hashes: readonly string[]): Promise<void> {
  if (hashes.length > 0) await tx.execute(sql`delete from email_webhook_deliveries where address_hash = any(${sql.param([...hashes])}::text[])`);
}

/**
 * The deliveries of an email database that name a person, for an erasure: by the addresses they have or had, by their contact and user
 * IDs, and by the contact ID that a contact deleted before had at one of these addresses, since its former ones went with it. No index has the IDs:
 * it reads the database's own log of 30 days.
 */
export const deliveriesAbout = (databaseId: string, { hashes, contactIds, userIds }: { hashes: readonly string[]; contactIds: readonly string[]; userIds: readonly string[] }): SQL => sql`
  endpoint_id in (select id from email_webhook_endpoints where email_database_id = ${databaseId})
  and (address_hash = any(${sql.param([...hashes])}::text[]) or contact_id = any(${sql.param([...contactIds])}::text[]) or data ->> 'userId' = any(${sql.param([...userIds])}::text[])
    or contact_id in (select d.contact_id from email_webhook_deliveries d where d.address_hash = any(${sql.param([...hashes])}::text[]) and not exists (select 1 from email_contacts c where c.id = d.contact_id)))`;

/** EM-251: clicks of somebody who withdrew their agreement, which no receiver has taken yet. Those it has stay in the log for its 30 days. */
export async function forgetUntoldClicks(tx: Db, { addressHash: hash, formerAddressHashes }: Pick<EmailContactRow, 'addressHash' | 'formerAddressHashes'>): Promise<void> {
  await tx.execute(sql`delete from email_webhook_deliveries where address_hash = any(${sql.param([hash, ...formerAddressHashes])}::text[]) and event = 'message.clicked' and status <> 'sent'`);
}

// --- People ------------------------------------------------------------------

export const personOf = (contact: Pick<EmailContactRow, 'id' | 'address' | 'addressNormalized' | 'userId'>): NonNullable<WebhookEvent['person']> => ({ contactId: contact.id, address: contact.address, addressKey: contact.addressNormalized, userId: contact.userId });

/** Of a change of a subscription. An address that takes back what it had left (EM-057) ends nothing: it was on no list. */
export function subscriptionEvent({ contact, list, from, to, proof, viaListId }: Omit<SubscriptionChange, 'many' | 'database'>): WebhookEvent | null {
  const event = to === 'pending' ? 'subscription.pending' : to === 'subscribed' ? 'subscription.confirmed' : from === null ? null : 'subscription.ended';
  if (event === null) return null;
  return { event, occurredAt: new Date(), person: personOf(contact), listId: list.id, data: { listId: list.id, listKey: list.key, previousState: from, state: to, source: proof.source, viaListId } };
}

// --- Messages ----------------------------------------------------------------

const ofMessage = (message: MessageFacts, event: WebhookEventName, occurredAt: Date, more: Record<string, unknown> = {}): WebhookEvent => ({
  event,
  occurredAt,
  person: { contactId: message.contactId, address: message.address, addressKey: message.addressNormalized },
  listId: message.listId,
  stream: message.stream,
  labels: message.labels,
  data: {
    messageId: message.id, stream: message.stream, sendingKind: message.sendingKind, sendingId: message.sendingId, listId: message.listId, labels: message.labels, language: message.language,
    providerMessageId: message.providerMessageId, test: message.onTestConnection, ...more,
  },
});

/** A test and a diagnostic are written to the team, and are nobody's news. What becomes of a reply is told by its conversation (EM-095). */
const isOwn = ({ sendingKind }: MessageFacts): boolean => sendingKind === 'test' || sendingKind === 'diagnostic' || sendingKind === 'support';

/** What a change of messages tells, called where they are written: each outcome once, when it is first known, or known better. */
export async function tellOutcomes(tx: Db, changes: readonly { before: MessageFacts; after: MessageFacts }[]): Promise<void> {
  const byDatabase = new Map<string, WebhookEvent[]>();
  for (const { before, after } of changes) {
    if (isOwn(after)) continue;
    const { stateReason: reason, diagnostic, bounceClass } = after;
    const tell = (event: WebhookEventName, at: Date, more?: Record<string, unknown>) =>
      byDatabase.set(after.emailDatabaseId, [...(byDatabase.get(after.emailDatabaseId) ?? []), ofMessage(after, event, at, more)]);
    if (before.acceptedAt === null && after.acceptedAt !== null) tell('message.accepted', after.acceptedAt);
    if (before.deliveredAt === null && after.deliveredAt !== null) tell('message.delivered', after.deliveredAt);
    if (after.bouncedAt !== null && after.bouncedAt !== before.bouncedAt) tell('message.bounced', after.bouncedAt, { bounceClass, reason, diagnostic });
    if (before.complainedAt === null && after.complainedAt !== null) tell('message.complained', after.complainedAt);
    if (before.state !== 'failed' && after.state === 'failed') tell('message.failed', after.stateAt, { reason, diagnostic });
  }
  for (const [databaseId, events] of byDatabase) await queueWebhookEvents(tx, databaseId, events);
}

/** EM-131: a click of a person whose messages are tracked individually. One link of a message pressed often in a minute is one event with a `count`. */
export const clickEvent = (message: MessageFacts, link: { id: string; url: string | null }, at: Date, count: number): WebhookEvent => ofMessage(message, 'message.clicked', at, { linkId: link.id, url: link.url, count });
