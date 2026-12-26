import { and, eq, inArray, sql } from 'drizzle-orm';
import { compileContent, contentSchema, normalizeAddress, resolveLanguage, utmOf, type CompiledTemplate, type Content, type MessageKind, type NormalizedAddress, type Sender, type TagValue } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailDomains, emailLists, emailSenders, projectMemberships, users, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { assertConnectionReady } from './connection-state.js';
import { findConnection } from './connections.js';
import { compileContext, contentInvalid, readContactValues, SAMPLE_CONTACT, STREAM_OF_KIND, variantsOf } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { assertSendRate, chooseSender, contactAt, keepRead, streamConnection, valuesFor, type GivenValues } from './messages.js';
import { isSimulated } from './provider-clients.js';
import { queueMessage } from './queue.js';
import { campaignOf, type SendingRow } from './sending-states.js';
import { readAddress } from './suppressions.js';
import { exampleValues, findTemplate, findTemplateVersion, templateCompile } from './templates.js';

/**
 * Messages a team sends itself: tests of a content (EM-442, EM-152) and the diagnostic message of a
 * connection (EM-205). They go through the queue as any other, count in no report, and their links change
 * nothing (`outgoing.ts`).
 */

export const TEST_RECIPIENTS_MAX = 5;
export const TESTS_PER_DAY = 50;

/** The members of the project, by the address they sign in with. */
const memberAddresses = async (db: Db, projectId: string) =>
  db.select({ userId: users.id, email: users.email }).from(projectMemberships).innerJoin(users, eq(users.id, projectMemberships.userId)).where(eq(projectMemberships.projectId, projectId));

export type TestRequest = {
  to: string[];
  content?: Content | undefined;
  template?: string | undefined;
  /** Of a template: a published version. Left out: its draft. */
  version?: number | undefined;
  kind?: MessageKind | undefined;
  language?: string | undefined;
  contactId?: string | undefined;
  values?: GivenValues | undefined;
  senderId?: string | undefined;
  /** Of an issue or a campaign, whose version B may have a name of its own (EM-617). */
  brandId?: string | undefined;
  senderName?: string | undefined;
  linkParams?: Readonly<Record<string, string>> | undefined;
  listId?: string | null | undefined;
};

/** EM-442, of an issue or a campaign as it is written: one of its versions, with its look, its list and the parameters of its links. */
export function testOfSending(sending: Pick<SendingRow, 'id' | 'key' | 'slug' | 'draft'>, variant: 'a' | 'b' = 'a'): Omit<TestRequest, 'to'> {
  const { content, test, stream, senderId, senderName, brandId, links, listId } = sending.draft;
  const other = variant === 'b' ? variantsOf(content, test) : undefined;
  if (variant === 'b' && !other) throw apiError('validation_failed', 'It has no version B: it tests nothing.', [{ path: 'variant', code: 'invalid', message: 'Leave it out.' }]);
  const shown = other?.b ?? content;
  if (Object.keys(shown).length === 0) throw contentInvalid('Nothing is written yet.', []);
  return { content: shown, kind: stream, senderId: senderId ?? undefined, brandId: brandId ?? undefined, senderName: other?.senderNameB ?? senderName ?? undefined, linkParams: utmOf(links, campaignOf(sending)), listId };
}

/** EM-442: one message for each address, through the connection of the stream the content is for. */
export async function sendTest(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, request: TestRequest): Promise<{ id: string; to: string; state: 'queued' | 'skipped' }[]> {
  const recipients = [...new Map(request.to.map(readAddress).map((address) => [address.key, address])).values()];
  if (principal.kind === 'credential') {
    const members = new Set((await memberAddresses(ctx.db, database.projectId)).map(({ email }) => normalizeAddress(email)?.key));
    const stranger = recipients.findIndex(({ key }) => !members.has(key));
    if (stranger !== -1) throw apiError('insufficient_scope', 'A key sends tests to members of the project only, at the address they sign in with. A signed-in person can send one to anybody.', [{ path: `to.${stranger}`, code: 'not_a_member', message: 'Not a member of the project.' }]);
  }

  const { template, sender, senderId, senderDomain, connectionId, given } = await contentOfTest(ctx, database, request);
  const contact = request.contactId === undefined ? SAMPLE_CONTACT : await readContactValues(ctx.db, database.id, request.contactId);
  if (contact === null) throw apiError('not_found', 'That contact does not exist.');
  const [list] = await ctx.db.select({ name: emailLists.name }).from(emailLists).where(and(eq(emailLists.emailDatabaseId, database.id), request.listId ? eq(emailLists.id, request.listId) : undefined)).limit(1);
  const values: Record<string, TagValue> = { ...valuesFor(contact, given), list_name: list?.name ?? 'Newsletter' };

  const queued = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const today = await tx.execute<{ n: string }>(sql`
      select coalesce(sum((details ->> 'messages')::int), 0) as n from email_activity
      where email_database_id = ${database.id} and kind = 'test_sent' and created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'`);
    if (Number(today.rows[0]!.n) + recipients.length > TESTS_PER_DAY) throw apiError('email_limit_reached', `An email database sends at most ${TESTS_PER_DAY} test messages a day, and ${today.rows[0]!.n} have left today. The count starts again at midnight UTC.`);
    const sent = [];
    for (const to of recipients) {
      const { id, state } = await queueMessage(ctx, tx, database, {
        causedBy: principal, to, contactId: (await contactAt(tx, database.id, to))?.id ?? null, sendingKind: 'test', stream: 'transactional', language: template.language,
        content: { inline: { template, sender } }, values: keepRead(template, values), senderId, senderAddress: `@${senderDomain}`, connectionId, showsContactId: request.contactId ?? null,
      });
      sent.push({ id, to: to.address, state: state === 'skipped' ? state : ('queued' as const) });
    }
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'test_sent', principal, details: { messages: sent.length } });
    return sent;
  });
  nudgeDelivery(ctx);
  return queued;
}

async function contentOfTest(ctx: AppContext, database: EmailDatabaseRow, request: TestRequest): Promise<{ template: CompiledTemplate; sender: Sender; senderId: string; senderDomain: string; connectionId: string; given: GivenValues }> {
  const row = request.template === undefined ? null : await findTemplate(ctx.db, database.id, request.template);
  const published = row && request.version !== undefined ? await findTemplateVersion(ctx.db, row, request.version) : null;
  const held = published?.version.content ?? row?.draft;
  const using = row && held ? templateCompile(row.purpose, held) : { kind: request.kind ?? ('transactional' as const) };
  const via = await streamConnection(ctx.db, database.id, STREAM_OF_KIND[using.kind]);
  assertConnectionReady(via.connection);
  const chosen = await chooseSender(ctx.db, database.id, request.senderId, via);
  const given = { ...(held ? exampleValues(held) : {}), ...request.values };
  const wanted = request.language ?? database.defaultLanguage;
  const common = { senderId: chosen.id, connectionId: via.connection.id, given };

  if (published && request.senderId === undefined) {
    const editions = published.frozen.compiled['']!;
    const { sender } = published.frozen;
    return { ...common, template: editions[resolveLanguage(wanted, Object.keys(editions), published.frozen.defaultLanguage)]!, sender, senderDomain: sender.address.split('@').at(-1)! };
  }
  // A draft may be tried before it is complete: only the edition that is sent has to compile.
  const content = contentSchema.parse(held?.content ?? request.content);
  const { sender: own, ...context } = await compileContext(ctx, ctx.db, database, content, { ...using, senderId: chosen.id, brandId: request.brandId, linkParams: request.linkParams });
  const sender = { ...own, name: request.senderName || own.name };
  const language = resolveLanguage(wanted, Object.keys(content), Object.hasOwn(content, database.defaultLanguage) ? database.defaultLanguage : Object.keys(content)[0]!);
  const compiled = compileContent(content[language]!, { ...context, sender, language });
  if (!compiled.ok) throw contentInvalid('This content has problems to correct before a test can be sent.', compiled.problems, language);
  return { ...common, template: compiled.template, sender, senderDomain: chosen.fromDomain };
}

// --- The diagnostic message ---------------------------------------------------------

const DIAGNOSTIC: Content = contentSchema.parse({
  en: {
    format: 'text',
    subject: 'Diagnostic message from Inlet',
    preheader: '',
    text: 'This message left through the connection {{value.connection}} of {{value.database}}.\n\nIts page in Inlet shows when the provider took it and the first event that came back.',
  },
});

/**
 * EM-205: does it leave, and do events come back? To one member of the project, at once, through this
 * connection whatever the streams use. The answer names the message, whose page and events say the rest.
 */
export async function sendDiagnostic(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, connectionId: string, to: { userId?: string | undefined; email?: string | undefined }): Promise<{ messageId: string }> {
  const connection = await findConnection(ctx.db, database.id, connectionId);
  assertConnectionReady(connection);
  assertSendRate(ctx, principal);
  const members = await memberAddresses(ctx.db, database.projectId);
  const wanted = to.email === undefined ? null : readAddress(to.email).key;
  const userId = to.userId ?? (wanted === null && principal.kind === 'user' ? principal.userId : undefined);
  const member = members.find(({ userId: id, email }) => (wanted === null ? id === userId : normalizeAddress(email)?.key === wanted));
  const address: NormalizedAddress | null = member ? normalizeAddress(member.email) : null;
  if (!address) throw apiError('validation_failed', 'A diagnostic message goes to a member of the project. Name one by userId or email.', [{ path: 'to', code: 'not_a_member', message: 'Not a member of the project.' }]);

  const sender = await senderFor(ctx.db, database, connection);
  const context = await compileContext(ctx, ctx.db, database, DIAGNOSTIC, { kind: 'transactional', senderId: sender.id });
  const compiled = compileContent(DIAGNOSTIC.en!, { ...context, language: 'en' });
  if (!compiled.ok) throw new Error('The diagnostic message does not compile.');
  const messageId = await ctx.db.transaction(async (tx) => {
    const contact = await tx.select({ id: emailContacts.id }).from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), eq(emailContacts.addressNormalized, address.key)));
    const { id, refusal } = await queueMessage(ctx, tx, database, {
      causedBy: principal, to: address, contactId: contact[0]?.id ?? null, sendingKind: 'diagnostic', stream: 'transactional', language: 'en', content: { inline: { template: compiled.template, sender: context.sender } },
      values: { 'value.connection': connection.name, 'value.database': database.name }, senderId: sender.id, senderAddress: sender.fromAddress, connectionId,
    });
    if (refusal) throw apiError('recipient_suppressed', 'This address is suppressed in this email database, so nothing can be sent to it. Name another member.');
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'diagnostic_sent', principal, subjectId: connectionId });
    return id;
  });
  nudgeDelivery(ctx);
  return { messageId };
}

/** A sender this connection can write from: the default of a stream that uses it, else one on a domain it has. */
async function senderFor(db: Db, database: EmailDatabaseRow, connection: { id: string; provider: string; name: string }) {
  const domains = (await db.select({ name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.connectionId, connection.id))).map(({ name }) => name);
  const [sender] = await db
    .select()
    .from(emailSenders)
    .where(and(eq(emailSenders.emailDatabaseId, database.id), isSimulated(connection) ? undefined : and(eq(emailSenders.sample, false), inArray(emailSenders.fromDomain, domains.length > 0 ? domains : ['']))))
    .orderBy(sql`exists (select 1 from email_stream_assignments a where a.default_sender_id = ${emailSenders.id} and a.connection_id = ${connection.id}) desc`, emailSenders.createdAt)
    .limit(1);
  if (!sender) throw apiError('validation_failed', `No sender has its address on a domain of ${connection.name}. Add a domain to it, then create a sender.`);
  return sender;
}
