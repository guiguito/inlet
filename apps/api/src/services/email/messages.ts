import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { isRfc3339, newId, type ErrorDetail } from '@inlet/shared';
import { checkContent, renderTemplate, resolveLanguage, type CompiledTemplate, type Content, type NormalizedAddress, type Sender, type TagValue, type TemplateValues } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailContacts, emailMessages, emailSenders, emailStreamAssignments, emailTemplates, type EmailConnectionRow, type EmailContactRow, type EmailDatabaseRow, type EmailMessageRow, type EmailSenderRow, type EmailTemplateContent } from '../../db/schema.js';
import { BucketedCounters } from '../../lib/buckets.js';
import { payloadHash } from '../../lib/crypto.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { bindAttachments, copyOfAttachments, readAttachments, storeAttachments, type AttachmentInput, type ReadAttachment } from './attachments.js';
import { assertConnectionReady } from './connection-state.js';
import { compileContext, contactTemplateValues, contentInvalid, freezeContent, notSendable, readContactValues, STREAM_OF_KIND } from './content.js';
import { lockAddress } from './contacts-transaction.js';
import { nudgeDelivery } from './delivery.js';
import { RESTORED } from './hold.js';
import { earlierAnswer, once } from './idempotency.js';
import { isSimulated } from './provider-clients.js';
import { ContactGone, queueMessage } from './queue.js';
import { cancelation, lockMessages, writeMessages } from './states.js';
import { addressHash, readAddress, type Refusal } from './suppressions.js';
import { findTemplate, findTemplateVersion, templateCompile } from './templates.js';

/**
 * Transactional messages (EM-070 to EM-079): one message to one address, checked and queued while the
 * caller waits, and sent afterwards. Everything that can be wrong with it is said here, because nobody
 * reads the answer of a message that fails later.
 */

export type GivenValues = Record<string, string | number | boolean | null>;
export type SendRequest = {
  to: string;
  name?: string | undefined;
  template?: string | undefined;
  /** EM-421: of the template. The published one when left out. */
  version?: number | undefined;
  content?: Content | undefined;
  values?: GivenValues | undefined;
  senderId?: string | undefined;
  replyTo?: string | undefined;
  language?: string | undefined;
  attachments?: AttachmentInput[] | undefined;
  sendAt?: Date | undefined;
  labels?: string[] | undefined;
  critical?: boolean | undefined;
  storeContent?: boolean | undefined;
};

type Sent = { id: string; state: 'queued'; scheduledAt: string | null; /** Keys of values that nothing reads, such as one misspelt. */ unusedValues: string[] };
/** What a key repeats: the answer, or the refusal of a suppressed address. */
type Answer = { sent: Sent } | { refused: { id: string; reason: string } };

export const SCHEDULE_DAYS = 30;
/** A clock a little behind asks for a time that has just passed. */
export const CLOCK_DRIFT_MS = 5 * 60_000;

// --- How fast one caller may send (EM-079) ----------------------------------------

const perMinute = new BucketedCounters(5_000, 13, 20_000);
const perHour = new BucketedCounters(60_000, 61, 20_000);
export function forgetSendRates(): void {
  perMinute.clear();
  perHour.clear();
}

/** `what`: messages and events have the same limits, each its own count, so that a busy backend's events never hold up a receipt. */
export function assertSendRate(ctx: AppContext, by: Principal | ReturnType<typeof actorOf>, what: 'messages' | 'events' = 'messages'): void {
  if (ctx.env.INLET_DISABLE_RATE_LIMITS) return;
  // Of the caller, over every email database it writes to: a key may create another one.
  const { userId, credentialId } = 'kind' in by ? actorOf(by) : by;
  const key = `${what} ${credentialId ?? userId}`;
  const now = Date.now();
  const { emailSendPerKeyMinute: minute, emailSendPerKeyHour: hour } = ctx.env.limits;
  const wait = Math.max(perMinute.waitMs(key, 1, minute, now), perHour.waitMs(key, 1, hour, now));
  if (wait > 0) throw new ApiError('rate_limit_exceeded', `At most ${minute.toLocaleString('en-US')} ${what} a minute and ${hour.toLocaleString('en-US')} an hour.`, undefined, { retryAfterSeconds: Math.ceil(wait / 1000) });
  perMinute.add(key, 1, now);
  perHour.add(key, 1, now);
}

// --- What a message is made of -----------------------------------------------------

export async function streamConnection(db: Db, databaseId: string, stream: EmailMessageRow['stream']): Promise<{ connection: EmailConnectionRow; defaultSender: EmailSenderRow }> {
  const [found] = await db
    .select({ connection: emailConnections, defaultSender: emailSenders })
    .from(emailStreamAssignments)
    .innerJoin(emailConnections, eq(emailConnections.id, emailStreamAssignments.connectionId))
    .innerJoin(emailSenders, eq(emailSenders.id, emailStreamAssignments.defaultSenderId))
    .where(and(eq(emailStreamAssignments.emailDatabaseId, databaseId), eq(emailStreamAssignments.stream, stream)));
  return found!;
}

/** The sender asked for, or the default one of the stream. The sample one never leaves the test connection (EM-201, EM-204). */
export async function chooseSender(db: Db, databaseId: string, senderId: string | undefined, via: { connection: EmailConnectionRow; defaultSender: EmailSenderRow }): Promise<EmailSenderRow> {
  const [sender] = senderId === undefined ? [via.defaultSender] : await db.select().from(emailSenders).where(and(eq(emailSenders.id, senderId), eq(emailSenders.emailDatabaseId, databaseId)));
  if (!sender) throw apiError('not_found', 'That sender does not exist.', [{ path: 'senderId', code: 'not_found', message: 'That sender does not exist.' }]);
  if (sender.sample && !isSimulated(via.connection)) throw apiError('validation_failed', 'The sample sender serves the test connection only. Choose a sender on a domain of yours.', [{ path: 'senderId', code: 'sample_sender', message: 'Choose another sender.' }]);
  return sender;
}

/** The sender a template or a sending was frozen with, which its content holds by address: the default one may be another since. Null when it is gone. */
export async function senderAt(db: Db, databaseId: string, address: string): Promise<string | null> {
  const [sender] = await db.select({ id: emailSenders.id }).from(emailSenders).where(and(eq(emailSenders.emailDatabaseId, databaseId), eq(emailSenders.fromAddress, address))).orderBy(emailSenders.createdAt).limit(1);
  return sender?.id ?? null;
}

/** Content given by a request, compiled in every language it has. An unknown attribute or list is no mistake: no contact may have it yet. */
export async function compileInline(ctx: AppContext, database: EmailDatabaseRow, content: Content, kind: keyof typeof STREAM_OF_KIND, senderId: string): Promise<{ compiled: Record<string, CompiledTemplate>; sender: Sender; defaultLanguage: string }> {
  const { attributes, lists, ...context } = await compileContext(ctx, ctx.db, database, content, { kind, senderId, ...(kind === 'transactional' ? { values: 'any' as const } : {}) });
  const languages = Object.keys(content);
  const defaultLanguage = languages.length === 1 ? languages[0]! : database.defaultLanguage;
  const { checks, sendable, templates } = checkContent(content, { ...context, defaultLanguage });
  if (!sendable) throw notSendable(checks);
  return { compiled: templates, sender: context.sender, defaultLanguage };
}

/**
 * EM-070: the contact's fields, and over them the values given. A value stands for `{{value.key}}`, and
 * for the field or attribute of the contact that has its name.
 */
export function valuesFor(contact: Parameters<typeof contactTemplateValues>[0] | null, given: GivenValues): Record<string, TagValue> {
  const values: Record<string, TagValue> = contact ? contactTemplateValues(contact) : {};
  for (const [key, value] of Object.entries(given)) {
    if (value === null) continue;
    values[`value.${key}`] = value;
    values[`attr.${key}`] = value;
    if (FIELDS.has(key)) values[key] = value;
  }
  return values;
}

/** The fields of a contact a value may stand in for, beside its attributes. */
const FIELDS = new Set(['first_name', 'last_name', 'company', 'language']);

/**
 * EM-071: the keys given that no edition reads and no template declares. They are no mistake, since a backend
 * sends one object to several templates, but nothing says so either when one is misspelt and its fallback is
 * shown: the answer names them.
 */
function unusedOf({ editions, declared }: Prepared, given: GivenValues): string[] {
  const read = new Set([...editions.flatMap(({ reads }) => reads), ...(declared ?? []).map(({ key }) => `value.${key}`)]);
  return Object.keys(given).filter((key) => !read.has(`value.${key}`) && !read.has(`attr.${key}`) && !(FIELDS.has(key) && read.has(key)));
}

/** What the content reads and no more (EM-222). The address and Inlet's links are added when it leaves. */
export const keepRead = (template: Pick<CompiledTemplate, 'reads'>, values: Record<string, TagValue>): TemplateValues =>
  Object.fromEntries(template.reads.filter((name) => name !== 'email' && values[name] !== undefined && values[name] !== null).map((name) => [name, values[name]]));

const ofType = (type: EmailTemplateContent['values'][number]['type'], value: string | number | boolean): boolean => (type === 'instant' ? typeof value === 'string' && isRfc3339(value) : typeof value === type);

/** EM-071: a value that is missing or of another type is refused, never replaced. Those a template does not declare are not used. */
export function checkValues(template: CompiledTemplate, declared: EmailTemplateContent['values'] | null, given: GivenValues): void {
  const problems: ErrorDetail[] = [];
  const add = (key: string, code: string, message: string) => problems.push({ path: `values.${key}`, code, message });
  if (declared) {
    for (const { key, type, required } of declared) {
      const value = given[key];
      if (value === undefined || value === null) {
        if (required) add(key, 'required', `The value ${key} is needed.`);
      } else if (!ofType(type, value)) add(key, 'invalid_type', `The value ${key} must be ${type === 'instant' ? 'an RFC 3339 time, such as 2027-01-31T09:00:00Z' : `a ${type}`}.`);
    }
  } else {
    for (const name of template.withoutFallback) {
      const key = name.startsWith('value.') ? name.slice('value.'.length) : null;
      if (key !== null && (given[key] === undefined || given[key] === null)) add(key, 'required', `The content reads {{value.${key}}}, which was not given. Give it, or write a fallback.`);
    }
  }
  if (problems.length > 0) throw apiError('validation_failed', problems[0]!.message, problems);
}

/** The contact at an address, if it is one, with its fields; its tags and lists when the content asks for them. */
export async function contactAt(db: Db, databaseId: string, to: NormalizedAddress): Promise<EmailContactRow | null> {
  const [contact] = await db.select().from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, databaseId), eq(emailContacts.addressNormalized, to.key)));
  return contact ?? null;
}
export async function fieldsOf(db: Db, contact: EmailContactRow | null, template: CompiledTemplate): Promise<Parameters<typeof contactTemplateValues>[0] | null> {
  if (!contact) return null;
  return template.reads.includes('tag') || template.reads.includes('list') ? readContactValues(db, contact.emailDatabaseId, contact.id) : { ...contact, email: contact.address };
}

type Prepared = {
  template: CompiledTemplate;
  /** It, and the content in the other languages. */
  editions: CompiledTemplate[];
  sender: Sender;
  language: string;
  /** What a template names itself by, null for inline content. */
  from: { templateId: string; version: number; versionId: string; refreeze: EmailTemplateContent | null } | null;
  declared: EmailTemplateContent['values'] | null;
};

async function prepareContent(ctx: AppContext, database: EmailDatabaseRow, request: SendRequest, sender: EmailSenderRow, wanted: string): Promise<Prepared> {
  if (request.content) {
    const { compiled, sender: as, defaultLanguage } = await compileInline(ctx, database, request.content, 'transactional', sender.id);
    const language = resolveLanguage(wanted, Object.keys(compiled), defaultLanguage);
    return { template: compiled[language]!, editions: Object.values(compiled), sender: as, language, from: null, declared: null };
  }
  const row = await findTemplate(ctx.db, database.id, request.template!);
  if (row.purpose !== 'transactional') throw apiError('validation_failed', `The template ${row.key} is for a ${row.purpose}. Only a transactional template sends one message.`, [{ path: 'template', code: 'wrong_purpose', message: 'Name a transactional template.' }]);
  const { version, frozen } = await findTemplateVersion(ctx.db, row, request.version);
  const editions = frozen.compiled['']!;
  const language = resolveLanguage(wanted, Object.keys(editions), frozen.defaultLanguage);
  return {
    template: editions[language]!, editions: Object.values(editions), sender: frozen.sender, language, declared: version.content.values,
    from: { templateId: row.id, version: version.number, versionId: frozen.id, refreeze: request.senderId === undefined ? null : version.content },
  };
}

// --- Sending ---------------------------------------------------------------------------

const suppressed = (refused: { id: string; reason: string }) =>
  apiError('recipient_suppressed', `Nothing was sent: this address is suppressed (${refused.reason}). The refusal is in the log as ${refused.id}.`, [{ path: 'to', code: refused.reason, message: `Suppressed: ${refused.reason}` }]);

function answerOf(answer: Answer): Sent {
  if ('refused' in answer) throw suppressed(answer.refused);
  return answer.sent;
}

const reasonOf = (refusal: Refusal): string => (refusal.reason === 'suppressed' ? refusal.suppression : refusal.reason);

/** EM-070 to EM-078. */
export async function sendMessage(...given: Parameters<typeof prepareAndSend>): Promise<Sent> {
  try {
    return await prepareAndSend(...given);
  } catch (error) {
    if (!(error instanceof ContactGone)) throw error;
    return prepareAndSend(...given);
  }
}

async function prepareAndSend(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, request: SendRequest, idempotencyKey: string | null): Promise<Sent> {
  const requestHash = idempotencyKey === null ? '' : payloadHash({ ...request, sendAt: request.sendAt?.toISOString() });
  if (idempotencyKey !== null) {
    const earlier = await earlierAnswer<Answer>(ctx.db, database.id, idempotencyKey, requestHash);
    if (earlier) return answerOf(earlier);
  }
  assertSendRate(ctx, principal);
  const to = readAddress(request.to);
  const sendAt = readSchedule(request.sendAt);
  const replyTo = request.replyTo === undefined ? null : readAddress(request.replyTo).address;
  const via = await streamConnection(ctx.db, database.id, 'transactional');
  assertConnectionReady(via.connection);
  const sender = await chooseSender(ctx.db, database.id, request.senderId, via);

  const contact = await contactAt(ctx.db, database.id, to);
  const content = await prepareContent(ctx, database, request, sender, request.language ?? contact?.language ?? database.defaultLanguage);
  const given = request.values ?? {};
  checkValues(content.template, content.declared, given);
  const values = keepRead(content.template, valuesFor(await fieldsOf(ctx.db, contact, content.template), given));
  const rendered = renderTemplate(content.template, { ...values, email: to.address });
  if (!rendered.ok) throw contentInvalid('This message cannot be rendered with these values.', rendered.problems);

  const { address: from } = content.from && !content.from.refreeze ? content.sender : { address: sender.fromAddress };
  const senderId = from === sender.fromAddress ? sender.id : await senderAt(ctx.db, database.id, from);
  const id = newId('emailMessage');
  const files = await storeAttachments(ctx, database, id, await readAttachments(ctx, database, request.attachments ?? []));
  const { answer } = await once<Answer>(ctx, database.id, idempotencyKey === null ? null : { key: idempotencyKey, requestHash, messageId: id }, async (tx) => {
    const template = content.from;
    // Another sender than the one it was published with: the same pair gives the same version afterwards.
    const versionId = template?.refreeze
      ? await freezeContent(ctx, tx, database, { ...templateCompile('transactional', template.refreeze), sendingKind: 'transactional', sendingId: template.templateId, senderId: sender.id, content: template.refreeze.content, tracking: template.refreeze.tracking })
      : template?.versionId;
    const queued = await queueMessage(ctx, tx, database, {
      id, causedBy: principal, to, recipientName: request.name ?? null, contactId: contact?.id ?? null, sendingKind: 'transactional', sendingId: template?.templateId ?? null, stream: 'transactional',
      labels: request.labels ?? [], critical: request.critical ?? false, language: content.language, templateId: template?.templateId ?? null, templateVersion: template?.version ?? null,
      content: versionId ? { versionId } : { inline: { template: content.template, sender: content.sender, ...(request.content && request.storeContent !== false ? { source: request.content } : {}) } },
      values, subject: rendered.message.subject, storeContent: request.storeContent ?? true, senderId, senderAddress: from, replyTo, sendAt,
    });
    if (queued.refusal) return { refused: { id, reason: reasonOf(queued.refusal) } };
    await bindAttachments(ctx, tx, files);
    return { sent: { id, state: 'queued', scheduledAt: sendAt?.toISOString() ?? null, unusedValues: unusedOf(content, given) } };
  });
  if (content.from) await markUsed(ctx.db, content.from.templateId);
  nudgeDelivery(ctx);
  return answerOf(answer);
}

/** EM-424: shown as a day, so once a minute is enough, and a busy template does not make its senders queue. */
const markUsed = (db: Db, templateId: string) =>
  db.update(emailTemplates).set({ lastUsedAt: new Date() }).where(and(eq(emailTemplates.id, templateId), or(sql`${emailTemplates.lastUsedAt} is null`, sql`${emailTemplates.lastUsedAt} < now() - interval '1 minute'`)));

/** EM-075. */
function readSchedule(at: Date | undefined): Date | null {
  if (at === undefined) return null;
  const now = Date.now();
  const wrong = (message: string) => apiError('validation_failed', message, [{ path: 'sendAt', code: 'invalid', message }]);
  if (at.getTime() < now - CLOCK_DRIFT_MS) throw wrong('That time has passed. Leave sendAt out to send at once.');
  if (at.getTime() > now + SCHEDULE_DAYS * 86_400_000) throw wrong(`A message is scheduled at most ${SCHEDULE_DAYS} days ahead.`);
  return at.getTime() <= now ? null : at;
}

// --- Cancelling and sending again --------------------------------------------------------

export const messageNotFound = () => apiError('not_found', 'That message does not exist.');

/** EM-095. */
const ofConversation = (what: string) => apiError('sending_state_conflict', `This is a reply of Customer Support, and cannot be ${what} from the log. Its conversation says how it stands.`);

/** EM-075: until it is handed to the provider. Asking again about one that was canceled answers the same. */
export async function cancelMessage(ctx: AppContext, database: EmailDatabaseRow, messageId: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const [message] = await lockMessages(tx, [messageId]);
    if (!message || message.emailDatabaseId !== database.id) throw messageNotFound();
    if (message.sendingKind === 'support') throw ofConversation('canceled');
    if (!['transactional', 'test', 'diagnostic'].includes(message.sendingKind)) throw apiError('sending_state_conflict', `This message belongs to a sending of the kind ${message.sendingKind}. Stop that instead.`);
    if (message.state === 'canceled') return;
    const patch = cancelation(message, 'canceled');
    if (!patch) throw apiError('sending_state_conflict', `This message is ${message.state}: it was handed to the provider already, or never will be.`, [{ path: 'state', code: message.state, message: message.state }]);
    await writeMessages(tx, [{ before: message, patch }]);
  });
}

/** EM-093: a new message with the same content to the same address, that names the first. `twice`: the person knows that one in doubt may arrive a second time (EM-226). */
export async function resendMessage(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, messageId: string, idempotencyKey: string | null, twice = false): Promise<Sent> {
  const requestHash = payloadHash({ resend: messageId });
  if (idempotencyKey !== null) {
    const earlier = await earlierAnswer<Answer>(ctx.db, database.id, idempotencyKey, requestHash);
    if (earlier) return answerOf(earlier);
  }
  const [first] = await ctx.db.select().from(emailMessages).where(and(eq(emailMessages.id, messageId), eq(emailMessages.emailDatabaseId, database.id)));
  if (!first) throw messageNotFound();
  if (first.sendingKind === 'support') throw ofConversation('sent again');
  if (first.sendingKind !== 'transactional') throw apiError('sending_state_conflict', `Only a transactional message is sent again by itself. This one belongs to a sending of the kind ${first.sendingKind}.`);
  if (first.state === 'pending' || first.state === 'queued' || first.state === 'sending') throw apiError('sending_state_conflict', `This message is ${first.state}: it has not had its outcome yet.`, [{ path: 'state', code: first.state, message: first.state }]);
  const gone = ({ address }: Pick<EmailMessageRow, 'address'>) => apiError('sending_state_conflict', address === null ? 'The contact of this message was deleted, and its content with it. It cannot be sent again.' : 'The content of this message is no longer kept, so it cannot be sent again.', [{ path: 'content', code: 'content_removed', message: 'Send a new message.' }]);
  if (first.contentRemovedAt !== null || !first.storeContent || first.address === null) throw gone(first);
  // Section 11: a backup brought it back, and only a person decides that it did not leave.
  if (first.stateReason === RESTORED && principal.kind === 'credential') throw apiError('insufficient_scope', 'This message was waiting when the backup was taken that this email database was restored from, and may have left since. Only a signed-in person can send it again.');
  if (first.state === 'unknown' && !twice) throw apiError('confirmation_mismatch', 'Nobody knows whether this message left. Sent again, the person may receive it twice. If that is acceptable, repeat the request with `mayReceiveTwice: true`.', [{ path: 'mayReceiveTwice', code: 'required', message: 'Confirm with true.' }]);
  assertSendRate(ctx, principal);
  assertConnectionReady((await streamConnection(ctx.db, database.id, 'transactional')).connection);

  const to = readAddress(first.address);
  const copies: ReadAttachment[] = await copyOfAttachments(ctx, first.id);
  const id = newId('emailMessage');
  const files = await storeAttachments(ctx, database, id, copies);
  const contact = first.contactId === null ? [] : await ctx.db.select({ id: emailContacts.id }).from(emailContacts).where(inArray(emailContacts.id, [first.contactId]));
  const { answer } = await once<Answer>(ctx, database.id, idempotencyKey === null ? null : { key: idempotencyKey, requestHash, messageId: id }, async (tx) => {
    // EM-146: what is copied is what was read before. An erasure takes the address first, so it has ended, or finds this copy.
    await lockAddress(tx, addressHash(database, to));
    const [now] = await tx.select({ address: emailMessages.address, contentRemovedAt: emailMessages.contentRemovedAt }).from(emailMessages).where(eq(emailMessages.id, first.id));
    if (!now || now.contentRemovedAt !== null) throw gone(now ?? first);
    const queued = await queueMessage(ctx, tx, database, {
      id, causedBy: principal, to, recipientName: first.recipientName, contactId: contact[0]?.id ?? null, sendingKind: 'transactional', sendingId: first.sendingId, stream: 'transactional', labels: first.labels, critical: first.critical,
      language: first.language, templateId: first.templateId, templateVersion: first.templateVersion, content: first.contentVersionId ? { versionId: first.contentVersionId } : { inline: first.inlineContent! },
      values: first.values ?? {}, subject: first.subject, senderId: first.senderId, senderAddress: `@${first.senderDomain}`, replyTo: first.replyTo, resendOf: first.id,
    });
    if (queued.refusal) return { refused: { id, reason: reasonOf(queued.refusal) } };
    await bindAttachments(ctx, tx, files);
    return { sent: { id, state: 'queued', scheduledAt: null, unusedValues: [] } };
  });
  nudgeDelivery(ctx);
  return answerOf(answer);
}
