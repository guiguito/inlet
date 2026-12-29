import { createHash, randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Client } from 'pg';
import { mailWith, type Part } from '../../apps/api/test/setup/files';
import { replyAddress } from '../../apps/api/src/services/support/reply-address';
import { E2E } from '../env';
import type { Seeded } from './support-helpers';

/**
 * Email for the tests of the support interface: a support database linked to an email database that sends through its test connection, and mail that arrives.
 * The original is put where the server keeps those it fetched, and its row in the ledger, so that the server's own worker does all the rest.
 */

type Row = Record<string, any>;
export async function sql(text: string, values: unknown[] = []): Promise<Row[]> {
  const db = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await db.connect();
  return db.query(text, values).then(({ rows }) => rows as Row[]).finally(() => db.end());
}

const storage = () => new S3Client({ endpoint: 'http://127.0.0.1:9010', region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: 'inletdev', secretAccessKey: 'inletdevsecret' } });

export type Letter = { to?: string; from?: string; subject?: string; text?: string | null; html?: string; files?: Part[]; headers?: string[]; verified?: boolean; spam?: boolean; virus?: boolean; returnPath?: string; original?: Buffer };

export async function linkMail(request: APIRequestContext, s: Seeded) {
  const api = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<any> => {
    const answer = await request.fetch(path, { method, ...(body === undefined ? {} : { data: body }) });
    expect(answer.ok(), `${method} ${path}: ${await answer.text()}`).toBe(true);
    return answer.status() === 204 ? undefined : answer.json();
  };
  const emailId = (await api(`/v1/projects/${s.projectId}/email-databases`, { name: 'Letters' })).id as string;
  const letters = `/v1/email-databases/${emailId}`;
  const connectionId = (await api(`${letters}/connections`)).connections[0].id as string;
  const senderId = (await api(`${letters}/senders`)).senders[0].id as string;
  // A name has one owner in the deployment, and every test runs on the same one.
  const domain = `in-${s.databaseId.slice(-8).toLowerCase()}.test`;
  const receivingDomainId = (await api(`${letters}/receiving-domains`, { connectionId, domain })).id as string;
  await api(`${s.base}/channel`, { emailDatabaseId: emailId, senderId, receivingDomainId }, 'PUT');
  const hello = `hello@${domain}`;
  await api(`${s.base}/addresses`, { address: hello, name: 'Hello' });

  /** One that arrives, once the server has dealt with it. Answers the conversation and the entry it is in. */
  const arrive = async ({ to = hello, from = 'Ana <ana@example.org>', subject = 'It does not start', text = 'Nothing happens.', html, files = [], headers = [], verified = true, spam = false, virus = false, returnPath = 'ana@example.org', original }: Letter = {}) => {
    const id = `eim_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const key = `email/${emailId}/inbound/${id}.eml`;
    const bytes = original ?? Buffer.from(mailWith(files, { from, text, ...(html === undefined ? {} : { html }), headers: [`To: ${to}`, ...headers] }).toString().replace('Subject: Files', `Subject: ${/^[\x20-\x7e]*$/.test(subject) ? subject : `=?utf-8?B?${Buffer.from(subject).toString('base64')}?=`}`).replace('<files@example.org>', `<${id}@example.org>`)
      // A text and the same in HTML, as mail programs write it.
      .replace('multipart/mixed', html !== undefined && files.length === 0 ? 'multipart/alternative' : 'multipart/mixed'));
    const client = storage();
    await client.send(new PutObjectCommand({ Bucket: E2E.bucket, Key: key, Body: bytes, ContentType: 'message/rfc822' })).finally(() => client.destroy());
    const verdicts = { spam: spam ? 'fail' : 'pass', virus: virus ? 'fail' : 'pass', spf: 'pass', dkim: verified ? 'pass' : 'fail', dmarc: verified ? 'pass' : 'fail' };
    await sql(
      `insert into email_inbound_mail (id, email_database_id, connection_id, provider_message_id, recipient, notice, verdicts, storage_key, bytes, state, consumer, received_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'fetched', 'support', now())`,
      [id, emailId, connectionId, `test-${id}`, to.toLowerCase(), JSON.stringify({ returnPath, from, subject, locator: { id } }), JSON.stringify(verdicts), key, bytes.length],
    );
    let found: Row | undefined;
    await expect.poll(async () => (found = (await sql('select conversation_id as "conversationId", id as "entryId" from support_entries where inbound_id = $1', [id]))[0]), { timeout: 20_000 }).toBeDefined();
    return found as { conversationId: string; entryId: string };
  };

  /** Where whoever takes part answers to, as when an email has left to them. */
  const replyTo = async (conversationId: string, address?: string): Promise<string> => {
    const [row] = await sql(`select p.id, d.secret from support_participants p join support_databases d on d.id = p.support_database_id where p.conversation_id = $1 and ${address ? 'p.email = $2' : 'p.is_requester'}`, [conversationId, ...(address ? [address] : [])]);
    const written = replyAddress({ secret: row!.secret }, row!.id, domain);
    await sql('update support_participants set reply_hash = $1 where id = $2', [createHash('sha256').update(written.split('@')[0]!).digest('hex'), row!.id]);
    return written;
  };
  /** An email reply that left through the test connection, and what became of it, by the server's own passes. */
  const answer = async (conversationId: string, markdown: string) => {
    const { entries } = await api(`${s.base}/conversations/${conversationId}`);
    return (await api(`${s.base}/conversations/${conversationId}/replies`, { markdown, lastSeen: entries.at(-1).position })).id as string;
  };
  const deliveries = async (conversationId: string, entryId: string) => ((await api(`${s.base}/conversations/${conversationId}`)).entries.find(({ id }: Row) => id === entryId)?.deliveries ?? []) as { participantId: string; state: string; reason: string | null }[];
  return { api, emailId, letters, domain, hello, arrive, replyTo, answer, deliveries };
}
export type Mail = Awaited<ReturnType<typeof linkMail>>;
