import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { ClientConversation, ClientEntry } from '@inlet/shared/support-core';
import type { Db } from '../../src/db/index.js';
import type { SupportConversationRow } from '../../src/db/schema.js';
import type { Principal } from '../../src/services/access.js';
import { personSees, type Owner } from '../../src/services/support/live.js';
import { lockConversation } from '../../src/services/support/timeline.js';
import { asAdmin, createCredential, createProject, withKey } from './api.js';
import { signIn, type Harness } from './harness.js';
import { png } from './images.js';

/** A support database as an application sees it (Customer Support 7.1): a publishable key, and proofs. */

export type Proof = { secret?: string | undefined; token?: string | undefined };
export type Opened = { conversation: ClientConversation; entry: ClientEntry; participantSecret: string | null };

export const message = (text = 'It crashes', over: Record<string, unknown> = {}) => ({ messageId: randomUUID(), text, ...over });

export async function setupSupport(h: Harness) {
  const projectId = await createProject(h);
  const databaseId: string = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: 'Support' })).json().id;
  const { secret: key } = await createCredential(h, projectId, 'publishable');
  const { secret: secretKey } = await createCredential(h, projectId, 'secret');
  const base = `/v1/support-databases/${databaseId}`;

  /** A client route, with the publishable key and the proof given. */
  const client = (method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, proof: Proof = {}, headers: Record<string, string> = {}) =>
    withKey(h.app, key, method, `${base}/client${path}`, body, {
      ...(proof.secret === undefined ? {} : { 'inlet-participant': proof.secret }),
      ...(proof.token === undefined ? {} : { 'inlet-user-token': proof.token }),
      ...headers,
    });
  /** An image, as a browser's form sends it. */
  const upload = async (file: Buffer, proof: Proof = {}, name = 'screenshot.png', type = 'image/png') => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file)], { type }), name);
    const sent = new Response(form);
    return client('POST', '/uploads', Buffer.from(await sent.arrayBuffer()), proof, { 'content-type': sent.headers.get('content-type')! });
  };
  /** What the integrator's backend obtains. */
  const token = async (userId: string, over: Record<string, unknown> = {}): Promise<string> => (await withKey(h.app, secretKey, 'POST', `/v1/projects/${projectId}/user-tokens`, { userId, ...over })).json().token;
  const openAs = async (proof: Proof = {}, body: Record<string, unknown> = message()): Promise<Opened> => {
    const response = await client('POST', '/conversations', body, proof);
    if (response.statusCode !== 201) throw new Error(`opening: ${response.statusCode} ${response.body}`);
    return response.json() as Opened;
  };
  /** What the team does: one transaction under the lock, then the person's remembered answers are forgotten. */
  const asTeam = async <T>(conversationId: string, owner: Owner, work: (tx: Db, conversation: SupportConversationRow) => Promise<T>): Promise<T> => {
    try {
      return await h.ctx.db.transaction(async (tx) => work(tx, await lockConversation(tx, databaseId, conversationId)));
    } finally {
      personSees([owner], conversationId);
    }
  };
  return { projectId, databaseId, base, key, secretKey, client, upload, token, openAs, asTeam };
}

export type SupportSetup = Awaited<ReturnType<typeof setupSupport>>;

export type Call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object, headers?: Record<string, string>) => ReturnType<typeof withKey>;
export type Member = { id: string; call: Call; principal: Principal };

/** Somebody of the team, invited to the database or to its whole project. `call` is of the routes of the database. */
export async function addMember(h: Harness, s: SupportSetup, name: string, role = 'creator', scope: 'database' | 'project' = 'database'): Promise<Member> {
  const email = `${name}@inlet.test`;
  const password = 'a-long-enough-password';
  const invitation = (await withKey(h.app, s.secretKey, 'POST', `${scope === 'project' ? `/v1/projects/${s.projectId}` : s.base}/invitations`, { role })).json();
  await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, payload: { email, password } });
  const cookie = await signIn(h.app, email, password);
  const [row] = (await h.ctx.db.execute<{ id: string }>(sql`select id from users where email = ${email}`)).rows;
  const call: Call = (method, path, body, headers = {}) => h.app.inject({ method, url: `${s.base}${path}`, headers: { cookie, ...headers }, ...(body ? { payload: body } : {}) });
  return { id: row!.id, call, principal: { kind: 'user', userId: row!.id, email } };
}

/**
 * SU-039: every client route called as the owner of a conversation, and all that came back, headers
 * included. A piece that adds something of the team's fills it in the conversation before, and
 * expects none of its texts and IDs here. A client route added later is added here.
 */
export async function everyClientAnswer({ client, upload }: SupportSetup, proof: Proof, conversationId: string): Promise<string[]> {
  const one = `/conversations/${conversationId}`;
  const list = await client('GET', '/conversations', undefined, proof);
  const read = await client('GET', one, undefined, proof);
  const image = await upload(await png(), proof);
  const unused = await upload(await png(), proof);
  const answers = [
    list,
    read,
    image,
    await client('DELETE', `/uploads/${unused.json().attachment.id}`, undefined, proof),
    await client('GET', `/conversations?cursor=${list.json().cursor}`, undefined, proof),
    await client('GET', `${one}?cursor=${read.json().cursor}`, undefined, proof),
    await client('POST', `${one}/messages`, message('Anyone?', { attachmentIds: [image.json().attachment.id] }), proof),
    await client('GET', `/attachments/${image.json().attachment.id}`, undefined, proof),
    await client('POST', `${one}/read`, { position: 1 }, proof),
    await client('POST', `${one}/rating`, { solution: read.json().conversation.rating?.solution ?? new Date().toISOString(), answer: 'yes' }, proof),
    await client('POST', '/conversations', message('Something else'), proof),
    await client('GET', one, undefined, proof),
    await client('GET', '/conversations', undefined, proof),
  ];
  return answers.map((answer) => {
    // Where nothing was asked, that is an answer too.
    if (answer.statusCode >= 300 && !answer.body.includes('"rating_closed"')) throw new Error(`a client route refused its owner: ${answer.statusCode} ${answer.body}`);
    return `${JSON.stringify(answer.headers)}\n${answer.body}`;
  });
}

/** Counts the queries sent to PostgreSQL from here on. */
export function countQueries(h: Harness): () => number {
  const pool = h.handle.pool;
  let count = 0;
  for (const method of ['query', 'connect'] as const) {
    const real = pool[method].bind(pool) as (...args: unknown[]) => unknown;
    Object.assign(pool, { [method]: (...args: unknown[]) => ((count += 1), real(...args)) });
  }
  return () => count;
}
