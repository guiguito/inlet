import { expect, test } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E } from '../env';

/**
 * A receipt from a backend to its page in the log (Email PRD 5.6, EM-070 to EM-094, EM-202), against the
 * running server, its queue and its event worker, on the test connection every email database starts with.
 */
test('a backend sends a receipt once whatever it repeats, and an agent reads what became of it', async ({ request, playwright }) => {
  expect((await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } })).status()).toBe(200);
  const projectId = (await (await request.post('/v1/projects', { data: { name: `Receipts ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour' } })).json()).id as string;
  const secret = (await (await request.post(`/v1/projects/${projectId}/credentials`, { data: { type: 'secret', label: 'backend' } })).json()).secret as string;
  const backend = await playwright.request.newContext({ baseURL: E2E.baseUrl, extraHTTPHeaders: { authorization: `Bearer ${secret}` } });
  const at = (path: string) => `/v1/email-databases/${databaseId}${path}`;
  const read = async (id: string) => (await backend.get(at(`/messages/${id}`))).json();

  expect((await backend.post(at('/templates'), { data: { starter: 'receipt' } })).status()).toBe(201);
  expect((await backend.post(at('/templates/receipt/publish'), { data: { revision: 0 } })).status()).toBe(200);
  const paid = (order: string) => ({ order, item: 'Team plan', total: '42.00 EUR', paid_on: 'December 24, 2026', receipt_url: `https://shop.example/receipts/${order}` });
  const receipt = { headers: { 'idempotency-key': 'order-1042' }, data: { to: 'delivered@test.inlet', template: 'receipt', values: paid('A-1042'), labels: ['receipt'], attachments: [{ filename: 'receipt.txt', contentType: 'text/plain', content: Buffer.from('42.00 EUR').toString('base64') }] } };
  const [first, second] = await Promise.all([backend.post(at('/messages'), receipt), backend.post(at('/messages'), receipt)]);
  expect([first.status(), second.status()]).toEqual([202, 202]);
  const { id } = await first.json();
  expect((await second.json()).id).toBe(id);
  // Queued, accepted, and the event read back: within seconds, by the server's own workers.
  await expect.poll(async () => (await read(id)).state, { timeout: 15_000 }).toBe('delivered');
  expect(await read(id)).toMatchObject({ test: true, subject: expect.stringContaining('A-1042'), attachments: [{ filename: 'receipt.txt' }], events: [{ type: 'accepted' }, { type: 'delivered' }] });

  const bounced = (await (await backend.post(at('/messages'), { data: { ...receipt.data, to: 'bounced@test.inlet' } })).json()).id as string;
  await expect.poll(async () => (await read(bounced)).state, { timeout: 15_000 }).toBe('bounced');
  const refused = await backend.post(at('/messages'), { data: { ...receipt.data, to: 'bounced@test.inlet' } });
  expect([refused.status(), (await refused.json()).error.code]).toEqual([409, 'recipient_suppressed']);

  const agent = new Client({ name: 'e2e', version: '0' });
  await agent.connect(new StreamableHTTPClientTransport(new URL('/v1/mcp', E2E.baseUrl), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const answer = (await agent.callTool({ name, arguments: { emailDatabaseId: databaseId, ...args } })) as { content: { text: string }[] };
    return answer.content.at(-1)!.text;
  };
  expect(JSON.parse(await call('list_email_messages', { address: 'Bounced@test.inlet' })).messages.map((message: { state: string }) => message.state)).toEqual(['skipped', 'bounced']);
  expect(JSON.parse(await call('get_email_message', { messageId: id, includeContent: true })).sent.content.text).toContain('42.00 EUR');
  const repeated = { to: 'ada@test.inlet', template: 'receipt', values: paid('B-1'), idempotencyKey: 'agent-1' };
  expect(await call('send_email_message', repeated)).toBe(await call('send_email_message', repeated));
  expect(JSON.parse(await call('list_email_connections')).connections).toMatchObject([{ test: true, state: 'ready', streams: ['transactional', 'service', 'marketing'] }]);
  const incomplete = await backend.post(at('/messages'), { data: { to: 'ada@test.inlet', template: 'receipt', values: { order: 'C-1' } } });
  expect([incomplete.status(), (await incomplete.json()).error.details[0].path]).toEqual([400, 'values.item']);
  expect(await call('send_email_test', { to: ['stranger@example.com'], template: 'receipt' })).toContain('insufficient_scope');

  // What became of them all, counted by the server as they went, and copied to its event store by its worker (EM-081, EM-105).
  const template = (await (await backend.get(at('/templates/receipt'))).json()).id as string;
  const report = async () => (await (await backend.get(at(`/reports/transactional/${template}?test=true`))).json()).figures;
  await expect.poll(async () => (await report()).delivered, { timeout: 15_000 }).toBe(2);
  expect(await report()).toMatchObject({ accepted: 3, bouncedHard: 1, skipped: 1, skippedSuppressed: 1 });
  const hours = async () => ((await (await backend.get(at(`/reports/transactional/${template}/hours?test=true`))).json()).hours as { accepted: number; delivered: number; bouncedHard: number }[]).reduce((sum, one) => [sum[0]! + one.accepted, sum[1]! + one.delivered, sum[2]! + one.bouncedHard], [0, 0, 0]);
  await expect.poll(hours, { timeout: 15_000 }).toEqual([3, 2, 1]);
  expect(JSON.parse(await call('get_email_overview')).messages.accepted).toBe(0);
  expect(JSON.parse(await call('get_email_deliverability')).overall.score).toBeNull();
  expect((await agent.listPrompts()).prompts.map(({ name }) => name)).toContain('audit_email_deliverability');
  await agent.close();
  await backend.dispose();
});
