import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { Client } from 'pg';
import type { FakeDns } from '../../apps/api/test/setup/fake-dns';
import { REGION, type FakeSes } from '../../apps/api/test/setup/fake-ses';
import { E2E } from '../env';
import type { Seeded } from './support-helpers';

/** What the tests of the email channel share: an email database that sends and receives through fakes of Amazon SES and of the DNS. */

type Json = Record<string, any>;

export async function sql<Row extends object = Json>(text: string, values: unknown[] = []): Promise<Row[]> {
  const db = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await db.connect();
  return db.query(text, values).then(({ rows }) => rows as Row[]).finally(() => db.end());
}

export type Letter = { to: string; subject: string; from?: string; text?: string; headers?: string[]; verdicts?: Partial<Record<'spam' | 'virus' | 'spf' | 'dkim' | 'dmarc', string>>; returnPath?: string; original?: Buffer };

export const MX = `inbound-smtp.${REGION}.amazonaws.com`;

/** An email database of the project of `s`, connected to the fake, with a verified domain and a sender that its transactional messages leave by. */
export async function harbourMail(request: APIRequestContext, s: Seeded, ses: FakeSes, dns: FakeDns) {
  const emailId = (await (await request.post(`/v1/projects/${s.projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const api = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<Json> => {
    const response = await request.fetch(`/v1/email-databases/${emailId}${path}`, { method, ...(body === undefined ? {} : { data: body }) });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  // A name has one owner in the deployment, and every test runs on the same one.
  const name = (label: string) => `${label}-${emailId.slice(-6)}.example.com`;
  const domain = name('mail');
  const connectionId = (await api('/connections', { name: 'Amazon SES', provider: 'ses', settings: { region: REGION, accessKeyId: 'AKIAE2ETEST000000001', secretAccessKey: 'e2eSecretOfNobody0123456789abcdefghijkl' } })).id as string;
  await api(`/connections/${connectionId}/setup-events`, { create: true });
  ses.identities.set(domain, structuredClone(ses.identities.get('mail.example.com')!));
  const { id: domainId } = await api('/domains', { connectionId, domain });
  // The provider says that it is verified: whoever adds a domain asks until it does.
  expect(await api(`/domains/${domainId}/check`, {})).toMatchObject({ state: 'verified' });
  const { id: senderId } = await api('/senders', { label: 'Harbour help', fromName: 'Harbour help', fromAddress: `hello@${domain}` });
  await api('/streams/transactional', { connectionId, defaultSenderId: senderId }, 'PUT');
  /** One that receives: its record is there, and it was set up. */
  const receiving = async (label = 'help'): Promise<{ id: string; name: string }> => {
    dns.set(name(label), { MX: [MX] });
    const { id } = await api('/receiving-domains', { connectionId, domain: name(label) });
    expect((await api(`/receiving-domains/${id}/setup`, { create: true })).domain).toMatchObject({ state: 'found', problems: [] });
    return { id, name: name(label) };
  };
  const support = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<Json> => {
    const response = await request.fetch(`${s.base}${path}`, { method, ...(body === undefined ? {} : { data: body }) });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.status() === 204 ? {} : response.json();
  };
  const link = async (receivingDomainId: string) => support('/channel', { emailDatabaseId: emailId, senderId, receivingDomainId }, 'PUT');
  /**
   * As the provider does with a message to one of its addresses: the original in the bucket, and a notice in the queue. `verdicts` are the provider's, `PASS` where none is given;
   * `original` stands in place of all that is written from the others. `tellAgain` puts the same notice in the queue once more.
   */
  const arrive = ({ to, subject, from = 'Ada <ada@example.org>', text = 'Hello.', headers = [], verdicts = {}, returnPath, original }: Letter) => {
    const bucket = [...ses.buckets.keys()].find((one) => one.startsWith(`inlet-${connectionId.replaceAll('_', '-')}-`));
    const queue = `inlet-${connectionId}-mail`;
    const id = randomUUID().replaceAll('-', '');
    ses.buckets.get(bucket!)!.objects.set(id, original ?? Buffer.from([`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${id}@example.org>`, ...headers, 'Content-Type: text/plain; charset=utf-8', '', text].join('\r\n')));
    const notice = ses.receipt(queue, bucket!, { id, recipients: [to], source: returnPath ?? from.replace(/^.*<|>$/g, ''), verdicts });
    notice.receipt.timestamp = notice.mail.timestamp = new Date().toISOString();
    Object.assign(notice.mail.commonHeaders, { from: [from], subject });
    const tellAgain = () => ses.put(queue, notice);
    tellAgain();
    return { id, messageId: `<${id}@example.org>`, tellAgain, isWaiting: () => ses.queues.get(queue)!.messages.length > 0, isAtProvider: () => ses.buckets.get(bucket!)!.objects.has(id) };
  };
  return { emailId, connectionId, domainId, senderId, sender: `hello@${domain}`, api, support, name, receiving, link, arrive };
}
export type HarbourMail = Awaited<ReturnType<typeof harbourMail>>;

/** A reply of the team that waits for ten minutes to be read in the application before it leaves by email. */
export async function waitingReply(request: APIRequestContext, s: Seeded, userId: string) {
  const key = { authorization: `Bearer ${s.secret}` };
  const token = (await (await request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: key, data: { userId, email: `${userId}@example.org` } })).json()).token as string;
  const opened = await request.post(`${s.base}/client/conversations`, { headers: { authorization: `Bearer ${s.publishable}`, 'inlet-user-token': token }, data: { messageId: randomUUID(), text: 'The export stays empty.' } });
  expect(opened.status(), await opened.text()).toBe(201);
  const { conversation } = await opened.json();
  const replied = await request.post(`${s.base}/conversations/${conversation.id}/replies`, { headers: { 'idempotency-key': randomUUID() }, data: { markdown: 'We are looking at it.', lastSeen: 1 } });
  expect(replied.ok(), await replied.text()).toBe(true);
  return conversation as { id: string; number: number };
}
