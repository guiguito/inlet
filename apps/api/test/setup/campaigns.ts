import type { Harness } from './harness.js';
import { asAdmin, createCredential, createProject, withKey } from './api.js';
import { CONTENT } from './sendings.js';
import { connectFake, deliver } from './mail.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';

/** Campaigns through the API: an email database that sends for real through the fake provider, one written and one sent. */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export async function campaigns(h: Harness) {
  const projectId = await createProject(h, 'Shop');
  const id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id as string;
  const connection = await connectFake(h.ctx, id);
  const base = `/v1/email-databases/${id}`;
  const ask = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `${base}${path}`, body);
  const ok = async (method: Method, path: string, body?: unknown): Promise<Json> => {
    const answer = await ask(method, path, body);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path} ${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  const listId = (await ok('GET', '/lists')).lists[0].id as string;
  const { secret } = await createCredential(h, projectId, 'secret');
  return {
    id, projectId, listId, base, ask, ok, secret, ...connection,
    byKey: (method: Method, path: string, body?: unknown) => withKey(h.app, secret, method, `${base}${path}`, body),
    /** A campaign that could be sent. */
    write: async (more: Json = {}): Promise<Json> => ok('POST', '/campaigns', { name: 'Spring', content: CONTENT, listId, ...more }),
    read: (campaign: string) => ok('GET', `/campaigns/${campaign}`),
    act: (campaign: string, act: string, body: Json = {}) => ask('POST', `/sendings/${campaign}/${act}`, body),
    /** Everything the runner and the queue have to do now. */
    leave: async () => {
      for (let n = 0; n < 3; n += 1) {
        await drainSendings(h.ctx);
        await deliver(h.ctx);
      }
      await drainSendings(h.ctx);
    },
  };
}
export type Campaigns = Awaited<ReturnType<typeof campaigns>>;
