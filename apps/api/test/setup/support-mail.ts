import { eq, sql } from 'drizzle-orm';
import { supportConversations, supportEntries, supportParticipants } from '../../src/db/schema.js';
import { registerConsumer, takeMail } from '../../src/services/email/inbound/mail.js';
import type { Verdicts } from '../../src/services/email/providers/contract.js';
import { supportConsumer } from '../../src/services/support/inbound.js';
import { replyAddress, replyHash } from '../../src/services/support/reply-address.js';
import { asAdmin } from './api.js';
import { FAKE_CAPABILITIES, installFakeProvider } from './fake-provider.js';
import type { Harness } from './harness.js';
import { connectFake } from './mail.js';
import { Mailroom, receivingDomain } from './mailroom.js';
import type { SupportSetup } from './support.js';

/** Mail to a support database that is linked to an email database, through the ledger as the server takes it (SU-054 to SU-064). */

export const IN = 'in.example.com';
export const HELLO = `hello@${IN}`;
const CAPABILITIES = { ...FAKE_CAPABILITIES, receives: { spam: true, virus: true, dkimComparesFrom: true, largest: 40_000_000 } };
const PASSED: Verdicts = { spam: 'pass', virus: 'pass', spf: 'pass', dkim: 'pass', dmarc: 'pass' };

export type Letter = {
  to?: string; from?: string; subject?: string; text?: string; headers?: string[];
  verified?: boolean; spam?: boolean; virus?: boolean; returnPath?: string | null;
  /** In place of all that is written from the others. */
  original?: Buffer;
  /** Given up, and never fetched. */
  lost?: { from: string | null; subject: string | null };
  /** That of a message told of before, for another recipient. */
  as?: string;
};

export async function setupMail(h: Harness, s: SupportSetup) {
  const room = new Mailroom();
  const fake = installFakeProvider().use(CAPABILITIES);
  fake.receive = () => room.operations();
  registerConsumer(supportConsumer);
  const admin = async (method: 'POST' | 'PUT' | 'GET' | 'PATCH' | 'DELETE', path: string, body?: unknown) => {
    const answer = await asAdmin(h, method, path, body);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path}: ${answer.statusCode} ${answer.body}`);
    return answer.body === '' ? null : answer.json();
  };
  const emailId: string = (await admin('POST', `/v1/projects/${s.projectId}/email-databases`, { name: 'Letters' })).id;
  const { connectionId, senderId } = await connectFake(h.ctx, emailId, { capabilities: CAPABILITIES });
  await receivingDomain(h.ctx, emailId, connectionId, IN);
  const link = (base = s.base) => admin('PUT', `${base}/channel`, { emailDatabaseId: emailId, senderId, receivingDomainId: `rcd_${IN}` });
  const address = async (name = HELLO, more: object = {}, base = s.base): Promise<string> => (await admin('POST', `${base}/addresses`, { address: name, name: 'Hello', ...more })).id;
  await link();
  const addressId = await address();

  let n = 0;
  /** Puts one in the ledger, and has everything that is due dealt with. Answers its ID, outcome and message. */
  const arrive = async ({ to = HELLO, from = 'Ana <ana@example.org>', subject = 'It does not start', text = 'Nothing happens.', headers = [], verified = true, spam = false, virus = false, returnPath = 'ana@example.org', original, lost, as }: Letter = {}, takes = true) => {
    n += 1;
    const id = `eim_test${String(n).padStart(4, '0')}`;
    const messageId = as ?? `pm_${n}`;
    const bytes = original ?? Buffer.from([`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, ...(headers.some((one) => /^message-id:/i.test(one)) ? [] : [`Message-ID: <m${n}@example.org>`]), ...headers, 'Content-Type: text/plain; charset=utf-8', '', text].join('\r\n'));
    const key = lost ? null : `email/${emailId}/inbound/${id}.eml`;
    if (key) await h.ctx.storage.putBound(key, bytes, 'message/rfc822');
    const verdicts: Verdicts = { ...PASSED, ...(verified ? {} : { dmarc: 'fail', dkim: 'fail' }), ...(spam ? { spam: 'fail' } : {}), ...(virus ? { virus: 'fail' } : {}) };
    await h.ctx.db.execute(sql`
      insert into email_inbound_mail (id, email_database_id, connection_id, provider_message_id, recipient, notice, verdicts, storage_key, bytes, state, consumer, received_at, attempts, created_at)
      values (${id}, ${emailId}, ${connectionId}, ${messageId}, ${to.toLowerCase()}, ${JSON.stringify({ returnPath, from: lost ? lost.from : from, subject: lost ? lost.subject : subject, locator: { id: messageId } })}::jsonb,
        ${lost ? null : JSON.stringify(verdicts)}::jsonb, ${key}, ${lost ? null : bytes.length}, ${lost ? 'stored' : 'fetched'}, 'support', now(), ${lost ? 20 : 0}, now() - make_interval(hours => ${lost ? 25 : 0}))`);
    if (takes) await takeMail(h.ctx);
    const { rows } = await h.ctx.db.execute<{ state: string; outcome: string | null; problem: string | null }>(sql`select state, outcome, problem from email_inbound_mail where id = ${id}`);
    return { id, messageId, ...rows[0]! };
  };

  const conversations = () => h.ctx.db.select().from(supportConversations).orderBy(supportConversations.createdAt, supportConversations.number);
  const entries = (conversationId: string) => h.ctx.db.select().from(supportEntries).where(eq(supportEntries.conversationId, conversationId)).orderBy(supportEntries.position);
  const messages = async (conversationId: string) => (await entries(conversationId)).filter(({ kind }) => kind === 'message');
  const requester = async (conversationId: string) => (await h.ctx.db.select().from(supportParticipants).where(sql`${supportParticipants.conversationId} = ${conversationId} and ${supportParticipants.isRequester}`))[0]!;
  /** As when an email leaves to them (Task 10). */
  const replyTo = async (participantId: string): Promise<string> => {
    const { rows } = await h.ctx.db.execute<{ secret: string }>(sql`select secret from support_databases where id = (select support_database_id from support_participants where id = ${participantId})`);
    const written = replyAddress(rows[0]!, participantId, IN);
    await h.ctx.db.update(supportParticipants).set({ replyHash: replyHash(written.split('@')[0]!) }).where(eq(supportParticipants.id, participantId));
    return written;
  };
  /** One that began by email, and its person's reply address. */
  const begun = async (letter: Letter = {}) => {
    const mail = await arrive(letter);
    const { rows } = await h.ctx.db.execute<{ id: string }>(sql`select conversation_id as id from support_entries where inbound_id = ${mail.id}`);
    const id = rows[0]!.id;
    const person = await requester(id);
    return { id, person, reply: await replyTo(person.id) };
  };
  const set = (conversationId: string, state: 'open' | 'waiting' | 'solved') => admin('PATCH', `${s.base}/conversations/${conversationId}`, { state });
  const read = (conversationId: string) => admin('GET', `${s.base}/conversations/${conversationId}`);
  return { room, fake, admin, emailId, connectionId, addressId, link, address, arrive, conversations, entries, messages, requester, replyTo, begun, set, read };
}
export type MailSetup = Awaited<ReturnType<typeof setupMail>>;
