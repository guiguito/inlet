import { and, eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { NormalizedAddress, TemplateValues } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailLists, emailStreamAssignments, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { lockEmailDatabase, TEST_MAIL_DOMAIN } from './databases.js';
import { isHeld } from './hold.js';
import { holdsAutomatic } from './automatic.js';
import { countKeyReach } from './key-ceilings.js';
import { isSimulated } from './provider-clients.js';
import { createMessage } from './states.js';
import { addressHash, refusalsFor, type Refusal } from './suppressions.js';

/**
 * EM-150, plan "One way in": the only function that puts one message in the queue, in the transaction of
 * what caused it. It records whose call did, and applies what holds whatever the route: suppression
 * (EM-054), and the ceilings on what a key may reach (EM-079). The messages of an issue or a campaign are
 * made by `staging.ts`, from who was drawn.
 * Beyond the limits of EM-153, an automatic message that a key's call causes is written and waits for a person.
 */

type Kind = EmailMessageRow['sendingKind'];

export type NewMessage = {
  /** Given when something had to know it first, as the files of its attachments do. */
  id?: string;
  /** Whose call caused it. Null for the person's own act on a public page, and for Inlet (EM-153). */
  causedBy: Principal | ReturnType<typeof actorOf> | null;
  to: NormalizedAddress;
  recipientName?: string | null;
  contactId: string | null;
  sendingKind: Kind;
  sendingId?: string | null;
  stream: EmailMessageRow['stream'];
  listId?: string | null;
  labels?: string[];
  critical?: boolean;
  language: string | null;
  templateId?: string | null;
  templateVersion?: number | null;
  /** One of them: a frozen version, content of this message alone, or none here: whoever registered for its kind has it (`ContentSource`). */
  content: 'elsewhere' | { versionId: string } | { inline: NonNullable<EmailMessageRow['inlineContent']> };
  /** What the content reads and no more (EM-222), without `email` and the links, which are added when it leaves. */
  values: TemplateValues;
  /** The subject as rendered, for the log. Not kept when the content is not. */
  subject?: string | null;
  storeContent?: boolean;
  senderId?: string | null;
  senderAddress: string;
  replyTo?: string | null;
  /** Null: at once. */
  sendAt?: Date | null;
  /** Bound to one connection, for a diagnostic or a test. Otherwise its stream's, when it leaves (EM-201). */
  connectionId?: string;
  resendOf?: string | null;
  /** EM-153: it follows from the call by itself: one person's, or one of a sending to many. In `contactTransaction`. */
  automatic?: 'one' | 'many' | undefined;
  /** Of a test: the contact whose values are in it. */
  showsContactId?: string | null;
};

/** Its contact went between the reading and the writing. `sendMessage` begins again, once, and finds nobody. */
export class ContactGone extends ApiError {
  constructor() {
    super('contact_conflict', 'The contact of this message was deleted while it was being prepared. Send the request again.');
  }
}

export const PRIORITY = { transactional: 1, service: 2, marketing: 3 } as const;

/** The domain a message leaves from, and whether that is through the test connection, as things are now. */
export async function leavesFrom(tx: Db, databaseId: string, { stream, senderAddress, connectionId }: Pick<NewMessage, 'stream' | 'senderAddress' | 'connectionId'>): Promise<{ senderDomain: string; onTestConnection: boolean }> {
  const [connection] = connectionId
    ? await tx.select({ provider: emailConnections.provider }).from(emailConnections).where(eq(emailConnections.id, connectionId))
    : await tx
        .select({ provider: emailConnections.provider })
        .from(emailStreamAssignments)
        .innerJoin(emailConnections, eq(emailConnections.id, emailStreamAssignments.connectionId))
        .where(and(eq(emailStreamAssignments.emailDatabaseId, databaseId), eq(emailStreamAssignments.stream, stream)));
  const senderDomain = senderAddress.split('@').at(-1)!.toLowerCase();
  // EM-201, whoever froze it: a template published, or a message sent, before its stream had a connection of its own.
  if (senderDomain === TEST_MAIL_DOMAIN && connection && !isSimulated(connection)) {
    throw apiError('validation_failed', 'This would leave from the sample sender, which serves the test connection only. Publish the template again with a sender of yours, or send a new message.', [{ path: 'senderId', code: 'sample_sender', message: 'Use a sender on a domain of yours.' }]);
  }
  return { senderDomain, onTestConnection: connection ? isSimulated(connection) : false };
}

/** Section 11: before or after the restore is told by this time, and the clock of a restored machine may be behind that of the backup. */
export const createdAtOf = (ctx: AppContext, database: EmailDatabaseRow, now: Date): Date =>
  isHeld(ctx, database) && database.holdSince !== null && now <= database.holdSince ? new Date(database.holdSince.getTime() + 1) : now;

/**
 * Answers the message and, when nothing may be sent to this address, why: it is then in the log as
 * `skipped` (EM-074), and it is for the caller to say so once its transaction has committed. `pending`: it waits for a person (EM-153). Throws
 * `rate_limit_exceeded` at a key's ceiling. Call `nudgeDelivery` after the commit.
 */
export async function queueMessage(ctx: AppContext, tx: Db, database: EmailDatabaseRow, message: NewMessage): Promise<{ id: string; state: 'pending' | 'queued' | 'skipped'; refusal: Refusal | null }> {
  await lockEmailDatabase(tx, database.id);
  const { to, stream, critical = false, listId = null } = message;
  // EM-146: deleted or erased since the caller read it, with its name in the values. A new message, for somebody who is no contact, is for the caller to write.
  const people = [...new Set([message.contactId, message.showsContactId].flatMap((one) => one ?? []))];
  if (people.length > 0) {
    const { rows } = await tx.execute(sql`select 1 from email_contacts where id = any(${sql.param(people)}::text[]) order by id for key share`);
    if (rows.length < people.length) throw new ContactGone();
  }
  const [refusal = null] = await refusalsFor(tx, database, [{ contactId: message.contactId, stream, critical, listId, addressNormalized: to.key }]);
  const by = message.causedBy;
  const actor = by === null ? { userId: null, credentialId: null } : 'kind' in by ? actorOf(by) : by;
  // A test goes to members alone and has a limit of its own (EM-152).
  const counts = message.sendingKind !== 'test' && message.sendingKind !== 'diagnostic';
  if (!refusal && counts && stream === 'transactional' && actor.credentialId) await countKeyReach(ctx, tx, database, actor.credentialId, addressHash(database, to), critical);

  const { senderDomain, onTestConnection } = await leavesFrom(tx, database.id, message);
  // The name of the list is its own at the time, as the rest of the message is (EM-453).
  const [list] = listId ? await tx.select({ name: emailLists.name }).from(emailLists).where(eq(emailLists.id, listId)) : [];

  const id = message.id ?? newId('emailMessage');
  const held = !refusal && message.automatic !== undefined && (await holdsAutomatic(tx, database, actor.credentialId, addressHash(database, to), message.automatic === 'many'));
  const state = refusal ? 'skipped' : held ? 'pending' : 'queued';
  const storeContent = message.storeContent ?? true;
  const now = new Date();
  await createMessage(tx, {
    id,
    emailDatabaseId: database.id,
    contactId: message.contactId,
    address: to.address,
    addressNormalized: to.key,
    recipientName: message.recipientName ?? null,
    recipientDomain: to.key.split('@').at(-1)!,
    sendingKind: message.sendingKind,
    sendingId: message.sendingId ?? null,
    stream,
    listId,
    labels: message.labels ?? [],
    critical,
    causedByUserId: actor.userId,
    causedByCredentialId: actor.credentialId,
    resendOf: message.resendOf ?? null,
    showsContactId: message.showsContactId ?? null,
    language: message.language,
    templateId: message.templateId ?? null,
    templateVersion: message.templateVersion ?? null,
    contentVersionId: message.content !== 'elsewhere' && 'versionId' in message.content ? message.content.versionId : null,
    inlineContent: message.content !== 'elsewhere' && 'inline' in message.content ? message.content.inline : null,
    values: { ...message.values, ...(list && !('list_name' in message.values) ? { list_name: list.name } : {}) },
    subject: storeContent ? (message.subject ?? null) : null,
    storeContent,
    senderId: message.senderId ?? null,
    senderDomain,
    replyTo: message.replyTo ?? null,
    // A diagnostic has somebody waiting for it, as a security alert does.
    priority: critical || message.sendingKind === 'diagnostic' ? 0 : PRIORITY[stream],
    scheduledAt: message.sendAt ?? null,
    notBefore: message.sendAt ?? now,
    waitReason: held ? 'automatic_held' : null,
    connectionId: message.connectionId ?? null,
    onTestConnection,
    state,
    stateReason: refusal?.reason ?? null,
    stateAt: now,
    createdAt: createdAtOf(ctx, database, now),
  });
  return { id, state, refusal };
}
