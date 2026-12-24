import { expect, test, type APIRequestContext } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client as Postgres } from 'pg';
import { linkPath, writeLinkToken, type LinkPurpose } from '../../apps/api/src/services/email/public-tokens.js';
import { addressHash } from '../../apps/api/src/services/email/suppressions.js';
import { E2E } from '../env';

/**
 * Piece 17b: the journeys of Email PRD section 5 that Release 10 allows and no other spec plays whole, against the running server and its
 * workers. 5.1 is played in the browser (`e2e/ui/email-delivery.spec.ts`) and 5.6 in `email-messages.spec.ts`; here 5.7, what of it exists, and 5.8.
 */
async function shop(request: APIRequestContext, name: string) {
  expect((await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } })).status()).toBe(200);
  const projectId = (await (await request.post('/v1/projects', { data: { name: `${name} ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour' } })).json()).id as string;
  const at = `/v1/email-databases/${databaseId}`;
  const ask = async (method: 'get' | 'post' | 'patch', path: string, data?: unknown) => {
    const answer = await request[method](`${at}${path}`, data === undefined ? undefined : { data });
    expect(answer.ok(), `${method} ${path} ${await answer.text()}`).toBe(true);
    return answer.json();
  };
  return { projectId, databaseId, at, ask };
}

test('5.7: an agent tests what it wrote on the members, cannot write to many, says where a person can, and once allowed repeats the exact number', async ({ request }) => {
  const { projectId, databaseId, ask } = await shop(request, 'Agent');
  const secret = (await (await request.post(`/v1/projects/${projectId}/credentials`, { data: { type: 'secret', label: 'agent' } })).json()).secret as string;
  const agent = new Client({ name: 'e2e', version: '0' });
  await agent.connect(new StreamableHTTPClientTransport(new URL('/v1/mcp', E2E.baseUrl), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const answer = (await agent.callTool({ name, arguments: { emailDatabaseId: databaseId, ...args } })) as { isError?: boolean; content: { text: string }[] };
    return { failed: answer.isError === true, text: answer.content.map(({ text }) => text).join('\n') };
  };

  // 1. It writes, checks what it wrote and sends a test to the members of the project.
  const content = { en: { subject: 'What is new in {{first_name | "your"}} December', preheader: 'Offline mode', markdown: '# Offline mode\n\nIt works without a network. [Read more](https://shop.example/offline)' } };
  expect((await call('check_email_content', { content, kind: 'marketing' })).failed).toBe(false);
  const made = await call('save_email_template', { purpose: 'campaign', name: 'December', content });
  expect(made.failed, made.text).toBe(false);
  const key = JSON.parse(made.text).key as string;
  const tested = await call('send_email_test', { to: [E2E.adminEmail], template: key });
  expect(tested.failed, tested.text).toBe(false);
  await expect.poll(async () => (await ask('post', '/messages/search', { address: E2E.adminEmail })).messages.map((one: { state: string; subject: string }) => `${one.state} ${one.subject}`), { timeout: 15_000 }).toEqual([expect.stringMatching(/^delivered \[Test\] What is new/)]);
  expect((await call('send_email_test', { to: ['reader@example.com'], template: key })).text).toContain('insufficient_scope');

  // 2. It cannot write to many, and answers with the page on which a person can.
  const people = Array.from({ length: 30 }, (_, n) => ({ address: `reader${n}@example.com`, tags: { add: ['trial'] } }));
  expect((await call('upsert_email_contacts', { contacts: people })).failed).toBe(false);
  const bulk = { filter: { tag: 'trial' }, action: { do: 'subscribe', list: 'product-updates' }, sendConfirmations: true };
  const counted = await call('bulk_edit_email_contacts', bulk);
  expect(JSON.parse(counted.text)).toMatchObject({ contacts: 30, recipients: 30, started: false });
  const refused = await call('bulk_edit_email_contacts', { ...bulk, confirmContactCount: 30, confirmRecipientCount: 30 });
  expect([refused.failed, refused.text]).toEqual([true, expect.stringContaining('key_sending_disabled')]);
  expect(refused.text).toContain(`${E2E.baseUrl}/email-databases/${databaseId}`);
  // Nor can it give itself the right: the tool takes `false` alone, and the route behind it refuses a key.
  expect((await call('update_email_database', { keySending: true })).failed).toBe(true);
  const itself = await request.fetch(`/v1/email-databases/${databaseId}`, { method: 'PATCH', headers: { authorization: `Bearer ${secret}`, cookie: '' }, data: { keySending: true } });
  expect([itself.status(), (await itself.json()).error.code]).toEqual([403, 'insufficient_scope']);
  const sentTo = async () => (await ask('post', '/messages/search', { limit: 200 })).messages.filter((one: { sendingKind: string }) => one.sendingKind === 'confirmation').length as number;
  expect(await sentTo()).toBe(0);

  // 3. An Admin turns key sending on. The agent repeats the exact number, and a wrong one is answered with the right one.
  await ask('patch', '', { keySending: true });
  const wrong = await call('bulk_edit_email_contacts', { ...bulk, confirmContactCount: 30, confirmRecipientCount: 29 });
  expect([wrong.failed, wrong.text]).toEqual([true, expect.stringMatching(/recipient_count_mismatch[\s\S]*30/)]);
  expect(await sentTo()).toBe(0);
  const done = await call('bulk_edit_email_contacts', { ...bulk, confirmContactCount: 30, confirmRecipientCount: 30 });
  expect(done.failed, done.text).toBe(false);
  await expect.poll(sentTo, { timeout: 15_000 }).toBe(30);
  await agent.close();
});

test('5.8: one reader presses their mail client’s button, another leaves some lists on the page, and a later import changes neither choice and says so', async ({ request, playwright }) => {
  const { databaseId, ask } = await shop(request, 'Leaving');
  const [updates] = (await ask('get', '/lists')).lists;
  const newsletter = await ask('post', '/lists', { name: 'Harbour Notes', public: true });
  const both = [updates.id, newsletter.id].map((list) => ({ list, consent: 'At the counter' }));
  const readers = Object.fromEntries(await Promise.all(['presses@example.com', 'chooses@example.com'].map(async (address) => [address, (await ask('post', '/contacts', { address, subscriptions: both })).contact.id as string])));
  const sql = new Postgres({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await sql.connect();
  const database = { id: databaseId, signingSecret: (await sql.query('select signing_secret from email_databases where id = $1', [databaseId])).rows[0].signing_secret as string };
  await sql.end();
  const link = (purpose: LinkPurpose, address: string, listId: string | null) => linkPath(purpose, writeLinkToken(database, purpose, { contactId: readers[address]!, addressHash: addressHash(database, { key: address }), listId, sendingId: null, messageId: null, test: false }));
  const states = async (address: string) => Object.fromEntries((await ask('get', `/contacts/${readers[address]}`)).subscriptions.map((one: { listId: string; state: string }) => [one.listId, one.state]));

  // 1. The button of a mail client: a POST without a cookie, answered at once and without a redirect. Opening the address changes nothing.
  const client = await playwright.request.newContext({ baseURL: E2E.baseUrl });
  const address = link('unsubscribe', 'presses@example.com', updates.id);
  expect((await client.get(address)).status()).toBe(200);
  expect(await states('presses@example.com')).toEqual({ [updates.id]: 'subscribed', [newsletter.id]: 'subscribed' });
  for (let n = 0; n < 2; n += 1) {
    const pressed = await client.post(address, { form: { 'List-Unsubscribe': 'One-Click' }, maxRedirects: 0 });
    expect([pressed.status(), pressed.headers()['set-cookie'], pressed.headers().location]).toEqual([200, undefined, undefined]);
  }
  expect(await states('presses@example.com')).toEqual({ [updates.id]: 'unsubscribed', [newsletter.id]: 'subscribed' });

  // 2. The link in the footer: the lists they are on; they keep the newsletter and leave the rest.
  const page = link('preferences', 'chooses@example.com', updates.id);
  const shown = await (await client.get(page)).text();
  for (const name of ['Product updates', 'Harbour Notes']) expect(shown).toContain(name);
  const form = { act: 'save', [`was.list.${updates.id}`]: '1', [`was.list.${newsletter.id}`]: '1', [`list.${newsletter.id}`]: '1' };
  expect((await client.post(page, { form })).status()).toBe(200);
  expect(await states('chooses@example.com')).toEqual({ [updates.id]: 'unsubscribed', [newsletter.id]: 'subscribed' });
  expect((await client.storageState()).cookies).toEqual([]);

  // 3. A file that has them both, with a third who is new.
  const file = await ask('post', '/imports', { csv: 'email,first name\npresses@example.com,Ada\nchooses@example.com,Bob\nnew@example.com,Cy' });
  await ask('post', `/imports/${file.id}/start`, { list: updates.id, consent: 'The guest book of the fair' });
  await expect.poll(async () => (await ask('get', `/imports/${file.id}`)).state, { timeout: 30_000 }).toBe('finished');
  expect((await ask('get', `/imports/${file.id}`)).counts).toMatchObject({ created: 1, updated: 2, leftAlone: 2 });
  for (const one of ['presses@example.com', 'chooses@example.com']) expect(await states(one)).toEqual({ [updates.id]: 'unsubscribed', [newsletter.id]: 'subscribed' });
  expect((await ask('post', '/contacts/find', { address: 'presses@example.com' })).firstName).toBe('Ada');
  expect((await ask('post', '/contacts/find', { address: 'new@example.com' })).subscriptions).toMatchObject([{ state: 'subscribed' }]);
  await client.dispose();
});
