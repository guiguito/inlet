import { and, asc, eq, getTableColumns, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { sanitizeText } from '@inlet/shared';
import { isAnyOf } from '../../db/any.js';
import type { Db } from '../../db/index.js';
import { emailConfirmationsSent, emailDatabases, emailMessageEvents, emailMessages, emailRecipients, supportEmails, type EmailMessageRow } from '../../db/schema.js';
import { COPIED_TYPES } from './analytics-link.js';
import { moveCounters, REFUSED_BY_LIST, type Tally } from './counters.js';
import { forgetMessagesInEventStore } from './event-store.js';
import { goalsSinceAcceptance, holdEndingGoals } from './goals.js';
import type { Outcome, ProviderEvent } from './providers/contract.js';
import { addressHash } from './suppressions.js';
import { tellOutcomes } from './webhook-events.js';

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
 * `queued` after an attempt, `sending`, `unknown` and `failed` it leads to what it proves, and so it does from `skipped` and `canceled` when it had been
 * attempted before: put off or refused once, and withdrawn before it went again. From `queued`
 * and `sending` a critical message refused before its second attempt goes back to `unknown`. A welcome message a key
 * asked for goes back from `queued` to `pending` when key sending is turned off (EM-153).
 */
const NEXT: Record<MessageState, readonly MessageState[]> = {
  pending: ['queued', 'skipped', 'canceled', 'unknown'],
  queued: ['pending', 'sending', 'skipped', 'canceled', 'unknown', 'accepted', 'delivered', 'bounced', 'failed'],
  sending: ['accepted', 'failed', 'queued', 'unknown', 'skipped', 'canceled', 'delivered', 'bounced'],
  accepted: ['delivered', 'bounced', 'failed'],
  delivered: ['bounced'],
  // One that said nothing, once the message is known to have arrived.
  bounced: ['delivered'],
  failed: ['queued', 'delivered', 'bounced'],
  // `sending`: a batch repeated under its key passes through `queued` in one statement (EM-224). `pending`: of a restored sending that a person says had not left (`restored-sendings.ts`).
  unknown: ['accepted', 'delivered', 'bounced', 'failed', 'queued', 'sending', 'pending'],
  skipped: ['accepted', 'delivered', 'bounced'],
  canceled: ['accepted', 'delivered', 'bounced'],
};

// --- Reading and writing ----------------------------------------------------

const {
  id, emailDatabaseId, contactId, address, addressNormalized, addressRemoved, recipientDomain, senderDomain, sendingKind, sendingId, step, wave, variant, stream, listId, labels, critical, language, storeContent, contentRemovedAt, scheduledAt, notBefore,
  waitReason, state, stateReason, stateAt, diagnostic, connectionId, onTestConnection, attempts, firstAttemptAt, lastAttemptAt, leaseExpiresAt, batchId, batchPosition, sendAlone, repeatedAt, providerMessageId, trackedIndividually, acceptedAt, deliveredAt, bouncedAt,
  bounceClass, complainedAt, firstOpenedAt, firstClickedAt, lastOpenedAt, lastClickedAt, unsubscribedAt, unsubscribeReason, goalReachedAt, createdAt, causedByCredentialId, templateId,
} = getTableColumns(emailMessages);
/** Everything but the content, which a change of state has no use for. */
const FACTS = {
  id, emailDatabaseId, contactId, address, addressNormalized, addressRemoved, recipientDomain, senderDomain, sendingKind, sendingId, step, wave, variant, stream, listId, labels, critical, language, storeContent, contentRemovedAt, scheduledAt, notBefore,
  waitReason, state, stateReason, stateAt, diagnostic, connectionId, onTestConnection, attempts, firstAttemptAt, lastAttemptAt, leaseExpiresAt, batchId, batchPosition, sendAlone, repeatedAt, providerMessageId, trackedIndividually, acceptedAt, deliveredAt, bouncedAt,
  bounceClass, complainedAt, firstOpenedAt, firstClickedAt, lastOpenedAt, lastClickedAt, unsubscribedAt, unsubscribeReason, goalReachedAt, createdAt, causedByCredentialId, templateId,
};
export type MessageFacts = Pick<EmailMessageRow, keyof typeof FACTS>;
export type MessagePatch = Partial<
  Pick<
    EmailMessageRow,
    | 'state' | 'stateReason' | 'diagnostic' | 'notBefore' | 'waitReason' | 'connectionId' | 'onTestConnection' | 'attempts' | 'firstAttemptAt' | 'lastAttemptAt' | 'leaseExpiresAt' | 'batchId' | 'batchPosition' | 'sendAlone' | 'repeatedAt'
    | 'providerMessageId' | 'trackedIndividually' | 'acceptedAt' | 'deliveredAt' | 'bouncedAt' | 'bounceClass' | 'complainedAt' | 'firstOpenedAt' | 'firstClickedAt' | 'lastOpenedAt' | 'lastClickedAt' | 'unsubscribedAt' | 'unsubscribeReason' | 'goalReachedAt' | 'language' | 'subject'
    | 'address' | 'addressNormalized' | 'recipientDomain' | 'wave' | 'variant'
  >
>;
export type MessageChange = { before: MessageFacts; patch: MessagePatch };

/** The messages of these IDs, locked in the order of their IDs. Those that are gone are missing. */
export async function lockMessages(tx: Db, ids: readonly string[]): Promise<MessageFacts[]> {
  if (ids.length === 0) return [];
  return tx.select(FACTS).from(emailMessages).where(isAnyOf(emailMessages.id, ids)).orderBy(asc(emailMessages.id)).for('update');
}

const LEFT = new Set<MessageState>(['accepted', 'delivered', 'bounced', 'failed', 'canceled', 'skipped']);

/** A critical message on its way out a second time (EM-224): its first attempt may have reached the person. */
const mayHaveLeft = ({ repeatedAt }: Pick<MessageFacts, 'repeatedAt'>): boolean => repeatedAt !== null;

/**
 * What holds for every change, whoever decides it. A message that may have left is not said to be skipped
 * or canceled, which mean that nobody received it and would leave its events unread: it stays in doubt, and says when it is the cap that kept it from going again. And
 * a provider's words are not kept for a recipient who was deleted, since they often quote the address (EM-057). They are cut to a
 * length, perhaps through a character of two halves, and half of one is refused by PostgreSQL with the state of the message.
 */
const truthful = (before: MessageFacts, patch: MessagePatch): MessagePatch => ({
  ...patch,
  ...((patch.state === 'skipped' || patch.state === 'canceled') && mayHaveLeft(before) ? { state: 'unknown' as const, stateReason: patch.stateReason === 'frequency_cap' ? patch.stateReason : null } : {}),
  ...(patch.diagnostic ? { diagnostic: before.addressRemoved ? null : sanitizeText(patch.diagnostic) } : {}),
});

/**
 * Writes what was decided about locked messages, and moves the counters. A move EM-220 does not have
 * is a fault of the caller and throws. A message that asked not to be kept loses its content at its
 * first outcome (EM-078). Answers the messages as they now are.
 *
 * `also` counts what no row of a message says, such as a click counted in total, in the same statement: a
 * second one in the transaction would take the counters out of their order.
 */
export async function writeMessages(tx: Db, changes: readonly MessageChange[], also: readonly Tally[] = []): Promise<MessageFacts[]> {
  const at = new Date();
  const reached = await goalsSinceAcceptance(tx, changes);
  const written = changes
    .filter(({ patch }) => Object.keys(patch).length > 0)
    .map(({ before, patch: decided }) => {
      const goalReachedAt = reached.get(before.id);
      const patch = truthful(before, goalReachedAt ? { ...decided, goalReachedAt } : decided);
      const moves = patch.state !== undefined && patch.state !== before.state;
      if (moves && !NEXT[before.state].includes(patch.state!)) throw new Error(`A message cannot go from ${before.state} to ${patch.state}.`);
      const change: Partial<EmailMessageRow> = moves ? { stateReason: null, stateAt: at, ...patch } : patch;
      return { before, change, after: { ...before, ...change } as MessageFacts };
    });
  if (written.length === 0) {
    await moveCounters(tx, [], also);
    return [];
  }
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
  // Its history says what it turned out to be, and is copied again.
  const said = written.filter(({ before, after }) => before.bounceClass === 'undetermined' && after.bouncedAt === null).map(({ before }) => before.id);
  if (said.length > 0) await tx.execute(sql`update email_message_events set type = 'informational', bounce_class = null, copied_to_event_store = false where message_id = any(${sql.param(said)}::text[]) and type = 'bounced' and bounce_class = 'undetermined'`);
  await tellOutcomes(tx, written);
  // SU-068: whoever holds a message never asks for a conversation, so a mark is left, which support carries to its replies. Nor does it wait for a deletion, which holds the row until
  // its cascade has ended: it is passed over. If that deletion is then undone the news is lost, and the pass of support finds it by comparing now and then. Whoever else writes to one holds its message first (`services/support/deliveries.ts`).
  const moved = written.filter(({ before, after }) => after.sendingKind === 'support' && (after.state !== before.state || after.providerMessageId !== before.providerMessageId)).map(({ before }) => before.id);
  if (moved.length > 0) await tx.execute(sql`update support_emails set moved_at = ${at.toISOString()}::timestamptz where message_id in (select message_id from support_emails where message_id = any(${sql.param(moved)}::text[]) for update skip locked)`);
  await rememberRecipients(tx, written);
  await moveCounters(tx, written, also);
  return written.map(({ after }) => after);
}

/** What an issue or a campaign sends: it leaves a contact in `email_recipients`, and obeys the state of its sending. */
export const LASTING = ['issue', 'campaign'] as const satisfies readonly MessageFacts['sendingKind'][];

/** EM-142, EM-202: that a contact received an issue or a campaign, from its acceptance on. An exclusion reads it, whatever becomes of the message. */
async function rememberRecipients(tx: Db, written: readonly { before: MessageFacts; after: MessageFacts }[]): Promise<void> {
  const rows = written.flatMap(({ before, after }) =>
    before.acceptedAt === null && after.acceptedAt !== null && !after.onTestConnection && after.contactId !== null && after.sendingId !== null && (LASTING as readonly string[]).includes(after.sendingKind)
      ? [{ contactId: after.contactId, sendingId: after.sendingId, sendingKind: after.sendingKind, listId: after.listId, receivedAt: after.acceptedAt }]
      : []);
  if (rows.length > 0) await tx.insert(emailRecipients).values(rows).onConflictDoNothing();
}

/** Before `lockMessages`, for whoever may write an acceptance: `rememberRecipients` refers to the contacts, which are held before messages, or it and a deletion would wait for each other. So are the sendings whose goal is ending. */
export async function holdRecipients(tx: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(sql`
    select 1 from email_contacts where id in (select contact_id from email_messages where id = any(${sql.param([...ids])}::text[]) and sending_kind in (${sql.join(LASTING.map((kind) => sql`${kind}`), sql`, `)}))
    order by id for key share`);
  await holdEndingGoals(tx, sql`select sending_id from email_messages where id = any(${sql.param([...ids])}::text[])`);
}

/** Locks, decides and writes. `decide` answers what changes, or null for nothing. */
export async function changeMessages(tx: Db, ids: readonly string[], decide: (message: MessageFacts) => MessagePatch | null): Promise<MessageFacts[]> {
  const found = await lockMessages(tx, ids);
  return writeMessages(tx, found.flatMap((before) => {
    const patch = decide(before);
    return patch ? [{ before, patch }] : [];
  }));
}

type NewRow = typeof emailMessages.$inferInsert;

/**
 * Rows with the same columns, as one parameter. Drizzle writes each value and each default of a thousand rows as text and parameters of their own: 90 ms
 * of the event loop for each batch, which every request then waited for, and most of the time that staging took (DECISIONS 39.20).
 */
async function insertMany(tx: Db, values: readonly NewRow[]): Promise<MessageFacts[]> {
  const columns = getTableColumns(emailMessages);
  const used = Object.keys(values[0]!) as (keyof NewRow)[];
  const names = sql.join(used.map((key) => sql.identifier(columns[key].name)), sql`, `);
  const typed = sql.join(used.map((key) => sql`${sql.identifier(columns[key].name)} ${sql.raw(columns[key].getSQLType())}`), sql`, `);
  const rows = JSON.stringify(values.map((row) => Object.fromEntries(used.map((key) => [columns[key].name, row[key]]))));
  await tx.execute(sql`insert into email_messages (${names}) select ${names} from jsonb_to_recordset(${rows}::jsonb) as r (${typed})`);
  return tx.select(FACTS).from(emailMessages).where(sql`${emailMessages.id} = any(${sql.param(values.map((row) => row.id))}::text[])`);
}

/** The one insert of messages (`queueMessage`, `staging.ts`), with what they count for. The caller holds the database. */
export async function createMessages(tx: Db, values: readonly NewRow[]): Promise<void> {
  if (values.length === 0) return;
  const rows = values.length === 1 ? await tx.insert(emailMessages).values([...values]).returning(FACTS) : await insertMany(tx, values);
  await moveCounters(tx, rows.map((after) => ({ before: null, after })));
  await removeContent(tx, rows.filter((row) => !row.storeContent && LEFT.has(row.state)).map((row) => row.id));
}
export const createMessage = (tx: Db, values: NewRow): Promise<void> => createMessages(tx, [values]);

/** EM-078, EM-141: what the messages said, their attachments and the subject. */
export async function removeContent(tx: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(sql`with gone as (delete from email_attachments where message_id = any(${sql.param([...ids])}::text[]) returning storage_key) insert into storage_purge_queue (storage_key) select storage_key from gone`);
  await tx.execute(sql`update email_messages set inline_content = null, values = null, subject = null, content_removed_at = now() where id = any(${sql.param([...ids])}::text[]) and content_removed_at is null`);
}

/**
 * EM-217: every message of a sending that goes back to being written, as if none had been made: its counters too. The
 * caller holds the sending and knows that none has left.
 */
export async function forgetMessagesOf(tx: Db, sending: string): Promise<void> {
  for (;;) {
    const rows = await tx.select(FACTS).from(emailMessages).where(eq(emailMessages.sendingId, sending)).orderBy(asc(emailMessages.id)).limit(1_000).for('update');
    if (rows.length === 0) return;
    const gone = sql`${sql.param(rows.map((row) => row.id))}::text[]`;
    await tx.execute(sql`delete from email_message_events where message_id = any(${gone})`);
    await tx.execute(sql`delete from email_messages where id = any(${gone})`);
    await moveCounters(tx, rows.map((before) => ({ before, after: null })));
  }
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
  /** EM-215: when given, the only domains it may leave from. */
  onlyDomains?: readonly string[] | undefined;
  /** Issues and campaigns that are paused, held or being stopped (EM-228, EM-229). */
  heldSendings: readonly string[];
};

/** Has left the queue for a worker and was not attempted: it may still be canceled, skipped or given back. */
const notAttempted = (message: Pick<MessageFacts, 'state' | 'batchId'>): boolean => message.state === 'sending' && message.batchId === null;

/** Exported for the plan check of `email-schema.test.ts`. */
export const dueSql = ({ databaseId, connectionId: connection, priority, assigned, pausedDomains, onlyDomains, heldSendings }: ClaimFilter) => sql`
  select id from email_messages
  where state = 'queued' and email_database_id = ${databaseId} and priority = ${priority} and not_before <= now()
    and ${assigned ? sql`(connection_id is null or connection_id = ${connection})` : sql`connection_id = ${connection}`}
    ${pausedDomains.length > 0 ? sql`and not sender_domain = any(${sql.param([...pausedDomains])}::text[])` : sql``}
    ${onlyDomains ? sql`and sender_domain = any(${sql.param([...onlyDomains])}::text[])` : sql``}
    ${heldSendings.length > 0 ? sql`and (sending_id is null or sending_id <> all(${sql.param([...heldSendings])}::text[]))` : sql``}
  order by not_before, place`;

/**
 * EM-225, EM-227: takes the messages that are due for `leaseUntil`, in the order drawn. `for update skip
 * locked`, so that two workers never take one. Nothing was attempted yet: `recordAttempt` follows, and
 * when it does not come before the lease ends, the message goes back (EM-224).
 *
 * ponytail: messages of a paused domain or sending are read past each time, a hundred thousand of them in some tens of
 * milliseconds. Where nothing else is due, `delivery.ts` looks for marketing and service messages less often for it.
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
 * When an event happened, as far as it can have. A clock that is wrong moves no message to another month. And nothing
 * comes before the acceptance, which is written once the answer was read: the news of a fast delivery is a few
 * milliseconds older. Strictly after it, so that whatever sorts by time tells them in their order.
 */
export const eventTime = ({ createdAt: made, acceptedAt: taken }: Pick<MessageFacts, 'createdAt' | 'acceptedAt'>, at: Date, now = new Date()): Date =>
  new Date(Math.min(now.getTime(), Math.max(made.getTime(), taken === null ? 0 : taken.getTime() + 1, at.getTime())));

/** A bounce of undetermined class is one that names no SMTP status: `bounceClassOf` calls the others soft. */
const BOUNCE_RANK = { undetermined: 0, soft: 1, hard: 2 } as const;

/**
 * EM-234: what is known of a message once an event is added to it. A hard bounce outranks a soft one, a
 * bounce a delivery, a delivery a failure, a failure an acceptance; and each outcome is kept with its
 * time beside the state. A bounce that says nothing of why is outranked by the delivery: it is an automatic reply more often
 * than a refusal. Two orders of the same events therefore end the same. Null when it adds nothing.
 */
export function afterEvent(message: MessageFacts, evidence: Evidence, now = new Date()): MessagePatch | null {
  const { state: current, attempts: tried } = message;
  if (current === 'pending' || (tried === 0 && ['queued', 'sending', 'canceled', 'skipped'].includes(current))) return null;
  const at = eventTime(message, evidence.at, now);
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
    const unsure = message.bounceClass === 'undetermined';
    if (unsure) Object.assign(patch, { bouncedAt: null, bounceClass: null, diagnostic: null });
    if (current !== 'delivered' && (current !== 'bounced' || unsure)) become('delivered');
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
      if (given === 'undetermined' && message.deliveredAt !== null) break;
      if (message.bouncedAt === null || BOUNCE_RANK[given] > BOUNCE_RANK[message.bounceClass ?? 'undetermined']) {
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

export type MessageEvent = Pick<typeof emailMessageEvents.$inferInsert, 'emailDatabaseId' | 'messageId' | 'type' | 'occurredAt' | 'bounceClass' | 'diagnostic' | 'providerEventId' | 'contentVersionId' | 'linkId' | 'language' | 'variant' | 'machine' | 'count' | 'onTestConnection'>;

/** The history of messages (hub 9.1). Each is copied to the event store from here (EM-107), and to the linked analytics database those it is told of (EM-106). */
export async function recordMessageEvents(tx: Db, events: readonly MessageEvent[]): Promise<void> {
  if (events.length === 0) return;
  const told = events.filter(({ messageId, type, machine }) => messageId && type in COPIED_TYPES && !machine);
  const linked = new Set(told.length === 0 ? [] : (await tx.select({ id: emailDatabases.id }).from(emailDatabases).where(and(inArray(emailDatabases.id, [...new Set(told.map(({ emailDatabaseId }) => emailDatabaseId))]), isNotNull(emailDatabases.analyticsDatabaseId)))).map(({ id: one }) => one));
  const waits = new Set(told.filter(({ emailDatabaseId }) => linked.has(emailDatabaseId)));
  await tx.insert(emailMessageEvents).values(events.map((event) => ({ ...event, copiedToAnalytics: waits.has(event) ? false : null })));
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
 *
 * A test that shows the contact's values to somebody else goes with them.
 *
 * `whose` in place of a contact, for an erasure (EM-146): any condition over `email_messages`. Answers how many there were.
 *
 * `support`: messages of Customer Support that go with what they were of (SU-018, SU-142), by their IDs, in the one statement that holds them all. What waits is canceled, for
 * the reason given, and nothing of them stays in the event store, where no contact would find it.
 */
export async function forgetRecipient(tx: Db, whose: string | SQL, support: { ids: readonly string[]; reason: string } = { ids: [], reason: '' }): Promise<number> {
  const condition = typeof whose === 'string' ? sql`(contact_id = ${whose} or shows_contact_id = ${whose})` : whose;
  const held = await tx.execute<{ id: string; state: MessageState; kind: MessageFacts['sendingKind'] }>(sql`select id, state, sending_kind as kind from email_messages where ${support.ids.length === 0 ? condition : sql`(${condition} or id = any(${sql.param([...support.ids])}::text[]))`} order by id for update`);
  if (held.rows.length === 0) return 0;
  const ofSupport = new Set(support.ids);
  await changeMessages(tx, held.rows.filter(({ state: now }) => now === 'pending' || now === 'queued' || now === 'sending').map((row) => row.id), (message) =>
    message.state === 'sending' && !notAttempted(message) ? null : { ...(ofSupport.has(message.id) ? { state: 'canceled', stateReason: support.reason } : { state: 'skipped', stateReason: 'contact_deleted' }), leaseExpiresAt: null });
  if (ofSupport.size > 0) await forgetMessagesInEventStore(tx, support.ids);
  await rememberConfirmations(tx, held.rows.filter(({ kind }) => kind === 'confirmation').map((row) => row.id));
  const ids = sql`${sql.param(held.rows.map((row) => row.id))}::text[]`;
  await tx.execute(sql`
    update email_messages set
      contact_id = null, shows_contact_id = null, address = null, address_normalized = null, address_removed = true, recipient_name = null,
      inline_content = null, values = null, subject = null, diagnostic = null, content_removed_at = coalesce(content_removed_at, now())
    where id = any(${ids})`);
  await tx.execute(sql`with gone as (delete from email_attachments where message_id = any(${ids}) returning storage_key) insert into storage_purge_queue (storage_key) select storage_key from gone`);
  await tx.execute(sql`update email_message_events set diagnostic = null where message_id = any(${ids}) and diagnostic is not null`);
  await tx.execute(sql`update email_provider_events set payload = null where message_id = any(${ids}) and payload is not null`);
  return held.rows.length;
}

/** EM-035: those of the last day that left count for their address without its contact. Before the messages forget to whom they went. */
async function rememberConfirmations(tx: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const sent = await tx.execute<{ database: string; secret: string; key: string; at: string }>(sql`
    select d.id as database, d.signing_secret as secret, m.address_normalized as key, m.first_attempt_at::text as at from email_messages m join email_databases d on d.id = m.email_database_id
    where m.id = any(${sql.param([...ids])}::text[]) and m.address_normalized is not null and m.state not in ('skipped', 'canceled') and m.first_attempt_at > now() - interval '1 day'`);
  if (sent.rows.length === 0) return;
  await tx.insert(emailConfirmationsSent).values(sent.rows.map(({ database, secret, key, at }) => ({ emailDatabaseId: database, addressHash: addressHash({ signingSecret: secret }, { key }), sentAt: sql`${at}::timestamptz` }))).onConflictDoNothing();
}

/**
 * EM-251: a contact, whose row the caller holds, no longer agrees to individual tracking. Their messages keep
 * no trace of an opening or a click, and count in total from now on. The counters stay as they were, since they
 * name nobody. Those on their way out are held first: one being attempted may be tracked by the time it is.
 */
export async function forgetTracking(tx: Db, contact: string): Promise<void> {
  await tx.execute(sql`select id from email_messages where contact_id = ${contact} and (tracked_individually or state in ('queued', 'sending')) order by id for update`);
  const cleared = await tx.execute<{ id: string }>(sql`
    update email_messages set tracked_individually = false, first_opened_at = null, last_opened_at = null, first_clicked_at = null, last_clicked_at = null
    where contact_id = ${contact} and tracked_individually returning id`);
  if (cleared.rows.length === 0) return;
  await tx.execute(sql`delete from email_message_events where message_id = any(${sql.param(cleared.rows.map(({ id: one }) => one))}::text[]) and type in ('opened', 'clicked')`);
}

/** What has not left of a contact's messages. */
const waitingOf = async (tx: Db, contact: string): Promise<string[]> =>
  (await tx.execute<{ id: string }>(sql`select id from email_messages where contact_id = ${contact} and state in ('pending', 'queued', 'sending')`)).rows.map((row) => row.id);

/** EM-035: a confirmation of a list that nobody is waiting for any more. */
export async function cancelConfirmations(tx: Db, contact: string, list: string, reason: string): Promise<void> {
  await changeMessages(tx, await waitingOf(tx, contact), (message) => (message.sendingKind === 'confirmation' && message.listId === list ? cancelation(message, reason) : null));
}

/** EM-023: messages not sent yet follow the contact to its new address, except transactional ones; a confirmation of the old one is of no use. */
export async function followContact(tx: Db, contact: string, next: { address: string; key: string }): Promise<void> {
  await changeMessages(tx, await waitingOf(tx, contact), (message) => {
    if (message.sendingKind === 'confirmation') return cancelation(message, 'address_changed');
    if (message.stream === 'transactional' || (message.state === 'sending' && !notAttempted(message))) return null;
    return { address: next.address, addressNormalized: next.key, recipientDomain: next.key.split('@').at(-1)! };
  });
}
