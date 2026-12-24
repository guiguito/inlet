import { asc, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { emailMessageEvents, emailMessages, type EmailMessageRow } from '../../db/schema.js';
import { moveCounters, REFUSED_BY_LIST } from './counters.js';
import type { Outcome, ProviderEvent } from './providers/contract.js';

/**
 * The states of a message (EM-220, EM-234), and the only module that changes one. Whatever changes a
 * message locks its row, decides from what it then holds, and writes through `writeMessages`, which
 * moves the counters by the difference (EM-103). So of two that race the second sees what the first
 * did, and nothing here needs to know who else is at work.
 *
 * Locks: rows of messages in the order of their IDs, after contacts (`contacts-transaction.ts`), and
 * the counters last.
 */

export type MessageState = EmailMessageRow['state'];

/**
 * EM-220's table. An event is proof that a message left, wherever its state had got to, so from
 * `queued` after an attempt, `sending`, `unknown` and `failed` it leads to what it proves. From `queued`
 * and `sending` a critical message refused before its second attempt goes back to `unknown`.
 */
const NEXT: Record<MessageState, readonly MessageState[]> = {
  pending: ['queued', 'skipped', 'canceled', 'unknown'],
  queued: ['sending', 'skipped', 'canceled', 'unknown', 'accepted', 'delivered', 'bounced', 'failed'],
  sending: ['accepted', 'failed', 'queued', 'unknown', 'skipped', 'canceled', 'delivered', 'bounced'],
  accepted: ['delivered', 'bounced', 'failed'],
  delivered: ['bounced'],
  bounced: [],
  failed: ['queued', 'delivered', 'bounced'],
  // `sending`: a batch repeated under its key passes through `queued` in one statement (EM-224).
  unknown: ['accepted', 'delivered', 'bounced', 'failed', 'queued', 'sending'],
  skipped: [],
  canceled: [],
};

// --- Reading and writing ----------------------------------------------------

const {
  id, emailDatabaseId, contactId, address, addressNormalized, addressRemoved, recipientDomain, senderDomain, sendingKind, sendingId, step, wave, variant, stream, listId, labels, critical, language, storeContent, contentRemovedAt, scheduledAt, notBefore,
  waitReason, state, stateReason, stateAt, diagnostic, connectionId, onTestConnection, attempts, firstAttemptAt, lastAttemptAt, leaseExpiresAt, batchId, batchPosition, sendAlone, repeatedAt, providerMessageId, trackedIndividually, acceptedAt, deliveredAt, bouncedAt,
  bounceClass, complainedAt, firstOpenedAt, firstClickedAt, unsubscribedAt, goalReachedAt, createdAt, causedByCredentialId, templateId,
} = getTableColumns(emailMessages);
/** Everything but the content, which a change of state has no use for. */
const FACTS = {
  id, emailDatabaseId, contactId, address, addressNormalized, addressRemoved, recipientDomain, senderDomain, sendingKind, sendingId, step, wave, variant, stream, listId, labels, critical, language, storeContent, contentRemovedAt, scheduledAt, notBefore,
  waitReason, state, stateReason, stateAt, diagnostic, connectionId, onTestConnection, attempts, firstAttemptAt, lastAttemptAt, leaseExpiresAt, batchId, batchPosition, sendAlone, repeatedAt, providerMessageId, trackedIndividually, acceptedAt, deliveredAt, bouncedAt,
  bounceClass, complainedAt, firstOpenedAt, firstClickedAt, unsubscribedAt, goalReachedAt, createdAt, causedByCredentialId, templateId,
};
export type MessageFacts = Pick<EmailMessageRow, keyof typeof FACTS>;
export type MessagePatch = Partial<
  Pick<
    EmailMessageRow,
    | 'state' | 'stateReason' | 'diagnostic' | 'notBefore' | 'waitReason' | 'connectionId' | 'onTestConnection' | 'attempts' | 'firstAttemptAt' | 'lastAttemptAt' | 'leaseExpiresAt' | 'batchId' | 'batchPosition' | 'sendAlone' | 'repeatedAt'
    | 'providerMessageId' | 'trackedIndividually' | 'acceptedAt' | 'deliveredAt' | 'bouncedAt' | 'bounceClass' | 'complainedAt' | 'firstOpenedAt' | 'firstClickedAt' | 'unsubscribedAt' | 'goalReachedAt' | 'language' | 'subject'
    | 'address' | 'addressNormalized' | 'recipientDomain'
  >
>;
export type MessageChange = { before: MessageFacts; patch: MessagePatch };

/** The messages of these IDs, locked in the order of their IDs. Those that are gone are missing. */
export async function lockMessages(tx: Db, ids: readonly string[]): Promise<MessageFacts[]> {
  if (ids.length === 0) return [];
  return tx.select(FACTS).from(emailMessages).where(inArray(emailMessages.id, [...ids])).orderBy(asc(emailMessages.id)).for('update');
}

const LEFT = new Set<MessageState>(['accepted', 'delivered', 'bounced', 'failed', 'canceled', 'skipped']);

/** A critical message on its way out a second time (EM-224): its first attempt may have reached the person. */
const mayHaveLeft = ({ repeatedAt }: Pick<MessageFacts, 'repeatedAt'>): boolean => repeatedAt !== null;

/**
 * What holds for every change, whoever decides it. A message that may have left is not said to be skipped
 * or canceled, which mean that nobody received it and would leave its events unread: it stays in doubt. And
 * a provider's words are not kept for a recipient who was deleted, since they often quote the address (EM-057).
 */
const truthful = (before: MessageFacts, patch: MessagePatch): MessagePatch => ({
  ...patch,
  ...((patch.state === 'skipped' || patch.state === 'canceled') && mayHaveLeft(before) ? { state: 'unknown' as const, stateReason: null } : {}),
  ...(before.addressRemoved && patch.diagnostic ? { diagnostic: null } : {}),
});

/**
 * Writes what was decided about locked messages, and moves the counters. A move EM-220 does not have
 * is a fault of the caller and throws. A message that asked not to be kept loses its content at its
 * first outcome (EM-078). Answers the messages as they now are.
 */
export async function writeMessages(tx: Db, changes: readonly MessageChange[]): Promise<MessageFacts[]> {
  const at = new Date();
  const written = changes
    .filter(({ patch }) => Object.keys(patch).length > 0)
    .map(({ before, patch: decided }) => {
      const patch = truthful(before, decided);
      const moves = patch.state !== undefined && patch.state !== before.state;
      if (moves && !NEXT[before.state].includes(patch.state!)) throw new Error(`A message cannot go from ${before.state} to ${patch.state}.`);
      const change: Partial<EmailMessageRow> = moves ? { stateReason: null, stateAt: at, ...patch } : patch;
      return { before, change, after: { ...before, ...change } as MessageFacts };
    });
  if (written.length === 0) return [];
  const columns = getTableColumns(emailMessages);
  const fields = [...new Set(written.flatMap(({ change }) => Object.keys(change)))] as (keyof typeof columns)[];
  const rows = written.map(({ before, change, after }) => ({ id: before.id, ...Object.fromEntries(fields.map((field) => [columns[field].name, (field in change ? change[field] : (after as Partial<EmailMessageRow>)[field]) ?? null])) }));
  // The subject is not among the facts, so a row that does not change it keeps its own.
  const set = fields.map((field) => {
    const name = sql.identifier(columns[field].name);
    return field === 'subject' ? sql`${name} = coalesce(n.${name}, m.${name})` : sql`${name} = n.${name}`;
  });
  await tx.execute(sql`
    update email_messages m set ${sql.join(set, sql`, `)}
    from jsonb_populate_recordset(null::email_messages, ${JSON.stringify(rows)}::jsonb) n where m.id = n.id`);
  await removeContent(tx, written.filter(({ before, after }) => !before.storeContent && before.contentRemovedAt === null && LEFT.has(after.state)).map(({ before }) => before.id));
  await moveCounters(tx, written);
  return written.map(({ after }) => after);
}

/** Locks, decides and writes. `decide` answers what changes, or null for nothing. */
export async function changeMessages(tx: Db, ids: readonly string[], decide: (message: MessageFacts) => MessagePatch | null): Promise<MessageFacts[]> {
  const found = await lockMessages(tx, ids);
  return writeMessages(tx, found.flatMap((before) => {
    const patch = decide(before);
    return patch ? [{ before, patch }] : [];
  }));
}

/** The one insert of a message (`queueMessage`), with what it counts for. The caller holds the database. */
export async function createMessage(tx: Db, values: typeof emailMessages.$inferInsert): Promise<void> {
  const [row] = await tx.insert(emailMessages).values(values).returning(FACTS);
  await moveCounters(tx, [{ before: null, after: row! }]);
  if (!row!.storeContent && LEFT.has(row!.state)) await removeContent(tx, [row!.id]);
}

/** EM-078, EM-141: what the messages said, their attachments and the subject. */
export async function removeContent(tx: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(sql`with gone as (delete from email_attachments where message_id = any(${sql.param([...ids])}::text[]) returning storage_key) insert into storage_purge_queue (storage_key) select storage_key from gone`);
  await tx.execute(sql`update email_messages set inline_content = null, values = null, subject = null, content_removed_at = now() where id = any(${sql.param([...ids])}::text[]) and content_removed_at is null`);
}

// --- The queue ---------------------------------------------------------------

/** What one claim may take: the messages of one priority that leave through one connection. */
export type ClaimFilter = {
  databaseId: string;
  connectionId: string;
  priority: number;
  /** Whether the stream of this priority uses this connection. Otherwise only messages bound to it do. */
  assigned: boolean;
  /** Domains whose sending is paused (EM-211). */
  pausedDomains: readonly string[];
};

/** Has left the queue for a worker and was not attempted: it may still be canceled, skipped or given back. */
const notAttempted = (message: Pick<MessageFacts, 'state' | 'batchId'>): boolean => message.state === 'sending' && message.batchId === null;

/** Exported for the plan check of `email-schema.test.ts`. */
export const dueSql = ({ databaseId, connectionId: connection, priority, assigned, pausedDomains }: ClaimFilter) => sql`
  select id from email_messages
  where state = 'queued' and email_database_id = ${databaseId} and priority = ${priority} and not_before <= now()
    and ${assigned ? sql`(connection_id is null or connection_id = ${connection})` : sql`connection_id = ${connection}`}
    ${pausedDomains.length > 0 ? sql`and not sender_domain = any(${sql.param([...pausedDomains])}::text[])` : sql``}
  order by not_before, place`;

/**
 * EM-225, EM-227: takes the messages that are due for `leaseUntil`, in the order drawn. `for update skip
 * locked`, so that two workers never take one. Nothing was attempted yet: `recordAttempt` follows, and
 * when it does not come before the lease ends, the message goes back (EM-224).
 *
 * ponytail: messages of a paused domain are read past each time. A hundred thousand of them at the head
 * of a queue cost some tens of milliseconds a second while the domain is paused.
 */
export async function claimMessages(tx: Db, filter: ClaimFilter, limit: number, leaseUntil: Date): Promise<EmailMessageRow[]> {
  const rows = await tx
    .update(emailMessages)
    .set({ state: 'sending', stateReason: null, stateAt: new Date(), waitReason: null, leaseExpiresAt: leaseUntil, batchId: null, batchPosition: null })
    .where(sql`${emailMessages.id} in (${dueSql(filter)} limit ${limit} for update skip locked)`)
    .returning();
  return rows.sort((a, b) => a.notBefore.getTime() - b.notBefore.getTime() || a.place - b.place || (a.id < b.id ? -1 : 1));
}

export const anyDue = (filter: ClaimFilter) => sql`exists (${dueSql(filter)} limit 1)`;

/** Whether this is still the claim that was made: not canceled, not given back, not taken again. */
export const stillClaimed = (message: MessageFacts, leaseUntil: Date): boolean => notAttempted(message) && message.leaseExpiresAt?.getTime() === leaseUntil.getTime();

/** A diagnostic and a test are bound to a connection from the start; the others find theirs again (EM-201). */
export const bound = ({ sendingKind: kind }: Pick<MessageFacts, 'sendingKind'>): boolean => kind === 'diagnostic' || kind === 'test';

/** Back in the queue as it was before the claim, to leave at `at` or as soon as it may. */
export const backToQueue = (message: MessageFacts, at?: Date, why: string | null = null): MessagePatch => ({
  state: 'queued', leaseExpiresAt: null, batchId: null, batchPosition: null, waitReason: why,
  ...(bound(message) ? {} : { connectionId: null }),
  ...(at ? { notBefore: at } : {}),
});

/** EM-075: until it is handed to the provider. Null when it is too late. */
export const cancelation = (message: MessageFacts, reason: string): MessagePatch | null =>
  !mayHaveLeft(message) && (message.state === 'pending' || message.state === 'queued' || notAttempted(message)) ? { state: 'canceled', stateReason: reason, leaseExpiresAt: null } : null;

// --- Answers ----------------------------------------------------------------

/** EM-223. */
const RETRY = { firstMs: 30_000, mostMs: 3_600_000, attempts: 12, forMs: 24 * 3_600_000, criticalForMs: 3_600_000 } as const;

/** 30 seconds doubled at each attempt, up to an hour, less up to a half at random so that a batch does not come back at once. */
export const backoffMs = (attempt: number, random = Math.random()): number => {
  const whole = Math.min(RETRY.mostMs, RETRY.firstMs * 2 ** Math.min(attempt, 12));
  return Math.max(RETRY.firstMs, Math.round(whole * (1 - random / 2)));
};

/**
 * What an answer makes of a message whose attempt is recorded (EM-211, EM-223). Null when an event came
 * first and said as much, but for the provider's ID, which only the answer has.
 */
export function afterOutcome(message: MessageFacts, outcome: Outcome, now = new Date()): MessagePatch | null {
  const open = message.state === 'sending' || message.state === 'unknown';
  if (outcome.outcome === 'accepted') {
    const known = message.providerMessageId ?? outcome.providerMessageId;
    if (open) return { state: 'accepted', acceptedAt: message.acceptedAt ?? now, providerMessageId: known, leaseExpiresAt: null, diagnostic: null };
    return known === message.providerMessageId ? null : { providerMessageId: known };
  }
  if (!open) return null;
  if (outcome.outcome === 'rejected') return { state: 'failed', stateReason: 'rejected', diagnostic: outcome.diagnostic, leaseExpiresAt: null };
  if (outcome.outcome === 'unknown') return message.state === 'unknown' ? { diagnostic: outcome.diagnostic } : { state: 'unknown', diagnostic: outcome.diagnostic, leaseExpiresAt: null };
  if (outcome.outcome === 'pause') {
    // As if it had not been tried: the connection could not, whatever the message.
    const first = message.attempts <= 1;
    return { ...backToQueue(message), diagnostic: outcome.diagnostic, attempts: Math.max(0, message.attempts - 1), ...(first ? { firstAttemptAt: null, lastAttemptAt: null } : {}) };
  }
  const next = new Date(now.getTime() + Math.max(outcome.afterMs ?? 0, backoffMs(message.attempts - 1)));
  const lasts = message.critical ? RETRY.criticalForMs : RETRY.forMs;
  if (message.attempts >= RETRY.attempts || next.getTime() - (message.firstAttemptAt ?? now).getTime() > lasts) {
    return { state: 'failed', stateReason: 'retries_exhausted', diagnostic: outcome.diagnostic, leaseExpiresAt: null };
  }
  return { ...backToQueue(message, next, 'retry'), diagnostic: outcome.diagnostic };
}

// --- Events (EM-234) ---------------------------------------------------------

/** What an event says, and an opening or a click, which imply that the message was delivered. */
export type Evidence = Pick<ProviderEvent, 'bounceClass' | 'countsAsBounce' | 'diagnostic'> & {
  type: ProviderEvent['type'] | 'opened' | 'clicked';
  at: Date;
  providerMessageId?: string | null;
  /** `state_reason`, for a failure Inlet can name. */
  reason?: string;
};

/**
 * EM-234: what is known of a message once an event is added to it. A hard bounce outranks a soft one, a
 * bounce a delivery, a delivery a failure, a failure an acceptance; and each outcome is kept with its
 * time beside the state. Two orders of the same events therefore end the same. Null when it adds nothing.
 */
export function afterEvent(message: MessageFacts, evidence: Evidence, now = new Date()): MessagePatch | null {
  const { state: current, attempts: tried } = message;
  if (current === 'pending' || current === 'canceled' || current === 'skipped' || ((current === 'queued' || current === 'sending') && tried === 0)) return null;
  // A clock that is wrong moves no message to another month.
  const at = new Date(Math.min(now.getTime(), Math.max(message.createdAt.getTime(), evidence.at.getTime())));
  const patch: MessagePatch = {};
  const become = (next: MessageState, reason: string | null = null) => {
    if (current !== next) patch.state = next;
    patch.stateReason = reason;
    if (current === 'sending' || current === 'queued') Object.assign(patch, { leaseExpiresAt: null, waitReason: null });
  };
  const accept = () => {
    if (message.acceptedAt === null) patch.acceptedAt = at;
  };
  const deliver = () => {
    accept();
    // After a bounce it is still true that it was delivered first.
    if (message.deliveredAt === null) patch.deliveredAt = at;
    if (current !== 'delivered' && current !== 'bounced') become('delivered');
  };
  const say = () => {
    if (evidence.diagnostic) patch.diagnostic = evidence.diagnostic;
  };

  switch (evidence.type) {
    case 'accepted':
      if (message.acceptedAt === null && current !== 'failed') {
        accept();
        become('accepted');
      }
      break;
    case 'delivered':
      if (message.deliveredAt === null) deliver();
      break;
    case 'opened':
    case 'clicked':
      if (evidence.type === 'opened' ? message.firstOpenedAt === null : message.firstClickedAt === null) {
        deliver();
        patch[evidence.type === 'opened' ? 'firstOpenedAt' : 'firstClickedAt'] = at;
      }
      break;
    case 'complained':
      if (message.complainedAt === null) {
        deliver();
        patch.complainedAt = at;
        say();
      }
      break;
    case 'bounced':
    case 'suppressed': {
      const given = evidence.type === 'suppressed' ? 'hard' : (evidence.bounceClass ?? 'undetermined');
      if (message.bouncedAt === null || (given === 'hard' && message.bounceClass !== 'hard')) {
        accept();
        Object.assign(patch, { bouncedAt: at, bounceClass: given });
        become('bounced', evidence.type === 'suppressed' && !evidence.countsAsBounce ? REFUSED_BY_LIST : null);
        say();
      }
      break;
    }
    case 'failed':
      if (current === 'queued' || current === 'sending' || current === 'unknown' || current === 'accepted') {
        // It took the message, and gave up afterwards.
        accept();
        become('failed', evidence.reason ?? 'provider_failed');
        say();
      }
      break;
    case 'delayed':
      if (current === 'accepted') say();
      break;
    case 'informational':
      break;
  }
  if (evidence.providerMessageId && message.providerMessageId === null) patch.providerMessageId = evidence.providerMessageId;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Whether what changed is an outcome, and so an event of the message's history. */
export const addsOutcome = (patch: MessagePatch | null): boolean =>
  patch !== null && (patch.state !== undefined || patch.acceptedAt !== undefined || patch.deliveredAt !== undefined || patch.bouncedAt !== undefined || patch.complainedAt !== undefined || patch.firstOpenedAt !== undefined || patch.firstClickedAt !== undefined);

export type MessageEvent = Pick<typeof emailMessageEvents.$inferInsert, 'emailDatabaseId' | 'messageId' | 'type' | 'occurredAt' | 'bounceClass' | 'diagnostic' | 'providerEventId'>;

/** The history of messages (hub 9.1). Each is copied to the event store from here (EM-107). */
export async function recordMessageEvents(tx: Db, events: readonly MessageEvent[]): Promise<void> {
  if (events.length > 0) await tx.insert(emailMessageEvents).values([...events]);
}

// --- People ------------------------------------------------------------------

/**
 * EM-021: the messages of a contact that goes, whose row the caller holds. What had not left is skipped,
 * and all of them lose the address, what they said and what the provider said of it. One that is being
 * sent loses them too, and the worker finds it without an address.
 *
 * Every message is held before anything is written, in the order of their IDs and before the counters, as
 * everywhere. Their events come after: one being applied holds its message, so either it is written by the
 * time these are read, or it finds the message without an address.
 */
export async function forgetRecipient(tx: Db, contact: string): Promise<void> {
  const held = await tx.execute<{ id: string; state: MessageState }>(sql`select id, state from email_messages where contact_id = ${contact} order by id for update`);
  if (held.rows.length === 0) return;
  await changeMessages(tx, held.rows.filter(({ state: now }) => now === 'pending' || now === 'queued' || now === 'sending').map((row) => row.id), (message) =>
    message.state === 'sending' && !notAttempted(message) ? null : { state: 'skipped', stateReason: 'contact_deleted', leaseExpiresAt: null });
  const ids = sql`${sql.param(held.rows.map((row) => row.id))}::text[]`;
  await tx.execute(sql`
    update email_messages set
      contact_id = null, address = null, address_normalized = null, address_removed = true, recipient_name = null,
      inline_content = null, values = null, subject = null, diagnostic = null, content_removed_at = coalesce(content_removed_at, now())
    where id = any(${ids})`);
  await tx.execute(sql`with gone as (delete from email_attachments where message_id = any(${ids}) returning storage_key) insert into storage_purge_queue (storage_key) select storage_key from gone`);
  await tx.execute(sql`update email_message_events set diagnostic = null where message_id = any(${ids}) and diagnostic is not null`);
  await tx.execute(sql`update email_provider_events set payload = null where message_id = any(${ids}) and payload is not null`);
}

/** What has not left of a contact's messages. */
const waitingOf = async (tx: Db, contact: string): Promise<string[]> =>
  (await tx.execute<{ id: string }>(sql`select id from email_messages where contact_id = ${contact} and state in ('pending', 'queued', 'sending')`)).rows.map((row) => row.id);

/** EM-023: messages not sent yet follow the contact to its new address, except transactional ones; a confirmation of the old one is of no use. */
export async function followContact(tx: Db, contact: string, next: { address: string; key: string }): Promise<void> {
  await changeMessages(tx, await waitingOf(tx, contact), (message) => {
    if (message.sendingKind === 'confirmation') return cancelation(message, 'address_changed');
    if (message.stream === 'transactional' || (message.state === 'sending' && !notAttempted(message))) return null;
    return { address: next.address, addressNormalized: next.key, recipientDomain: next.key.split('@').at(-1)! };
  });
}
