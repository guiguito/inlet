import { randomUUID } from 'node:crypto';
import type { ClientConversation, ClientEntry } from '@inlet/shared/support-core';
import type { Db } from '../../src/db/index.js';
import type { SupportConversationRow } from '../../src/db/schema.js';
import { personSees, type Owner } from '../../src/services/support/live.js';
import { lockConversation } from '../../src/services/support/timeline.js';
import { asAdmin, createCredential, createProject, withKey } from './api.js';
import type { Harness } from './harness.js';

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
  const client = (method: 'GET' | 'POST', path: string, body?: unknown, proof: Proof = {}, headers: Record<string, string> = {}) =>
    withKey(h.app, key, method, `${base}/client${path}`, body, {
      ...(proof.secret === undefined ? {} : { 'inlet-participant': proof.secret }),
      ...(proof.token === undefined ? {} : { 'inlet-user-token': proof.token }),
      ...headers,
    });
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
  return { projectId, databaseId, base, key, secretKey, client, token, openAs, asTeam };
}

export type SupportSetup = Awaited<ReturnType<typeof setupSupport>>;

/**
 * SU-039: every client route called as the owner of a conversation, and all that came back, headers
 * included. A piece that adds something of the team's fills it in the conversation before, and
 * expects none of its texts and IDs here. A client route added later is added here.
 */
export async function everyClientAnswer({ client }: SupportSetup, proof: Proof, conversationId: string): Promise<string[]> {
  const one = `/conversations/${conversationId}`;
  const list = await client('GET', '/conversations', undefined, proof);
  const read = await client('GET', one, undefined, proof);
  const answers = [
    list,
    read,
    await client('GET', `/conversations?cursor=${list.json().cursor}`, undefined, proof),
    await client('GET', `${one}?cursor=${read.json().cursor}`, undefined, proof),
    await client('POST', `${one}/messages`, message('Anyone?'), proof),
    await client('POST', `${one}/read`, { position: 1 }, proof),
    await client('POST', '/conversations', message('Something else'), proof),
    await client('GET', one, undefined, proof),
    await client('GET', '/conversations', undefined, proof),
  ];
  return answers.map((answer) => {
    if (answer.statusCode >= 300) throw new Error(`a client route refused its owner: ${answer.statusCode} ${answer.body}`);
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
