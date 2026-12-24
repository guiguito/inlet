import http from 'node:http';
import { createHmac } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E } from '../env';

/** From a contact to a program that receives it, through the running server and its own worker (Email EM-130 to EM-132, Foundations FD-034). */
test('a program is told, signed, of a contact and of what became of a message, and once more after it was down', async ({ request, playwright }) => {
  const received: { headers: http.IncomingHttpHeaders; raw: string }[] = [];
  let up = true;
  const server = http.createServer((incoming, response) => {
    let raw = '';
    incoming.setEncoding('utf8').on('data', (chunk: string) => (raw += chunk)).on('end', () => {
      if (up) received.push({ headers: incoming.headers, raw });
      response.writeHead(up ? 204 : 503).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(E2E.webhookPort, '127.0.0.1', resolve));
  try {
    expect((await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } })).status()).toBe(200);
    const projectId = (await (await request.post('/v1/projects', { data: { name: `Webhooks ${Date.now()}` } })).json()).id as string;
    const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour' } })).json()).id as string;
    const key = (await (await request.post(`/v1/projects/${projectId}/credentials`, { data: { type: 'secret', label: 'backend' } })).json()).secret as string;
    const backend = await playwright.request.newContext({ baseURL: E2E.baseUrl, extraHTTPHeaders: { authorization: `Bearer ${key}` } });
    const at = (path: string) => `/v1/email-databases/${databaseId}${path}`;
    const elsewhere = await request.post(at('/webhooks'), { data: { name: 'x', url: 'https://elsewhere.example/', events: ['*'] } });
    expect([elsewhere.status(), (await elsewhere.json()).error.details[0].code]).toEqual([400, 'origin_not_allowed']);
    const made = await request.post(at('/webhooks'), { data: { name: 'CRM', url: `${E2E.webhookOrigin}/crm`, events: ['contact.created', 'message.delivered'] } });
    expect(made.status(), await made.text()).toBe(201);
    const { id: webhookId, secret } = await made.json();

    expect((await backend.post(at('/contacts'), { data: { address: 'ada@test.inlet', userId: 'user-1' } })).status()).toBeLessThan(300);
    await backend.post(at('/messages'), { data: { to: 'ada@test.inlet', content: { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } } } });
    await expect.poll(() => received.map(({ raw }) => JSON.parse(raw).event).sort(), { timeout: 15_000 }).toEqual(['contact.created', 'message.delivered']);
    for (const { headers, raw } of received) {
      expect(headers['inlet-webhook-signature']).toBe(`v1=${createHmac('sha256', secret).update(`${headers['inlet-webhook-id']}.${headers['inlet-webhook-timestamp']}.${raw}`).digest('hex')}`);
      expect(JSON.parse(raw)).toMatchObject({ databaseId, data: { address: 'ada@test.inlet', userId: 'user-1' } });
    }

    up = false;
    await backend.post(at('/contacts'), { data: { address: 'bob@test.inlet' } });
    const last = async () => (await (await backend.get(at(`/webhooks/${webhookId}/deliveries?limit=1`))).json()).deliveries[0];
    await expect.poll(async () => (await last()).responseStatus, { timeout: 15_000 }).toBe(503);
    const waiting = await last();
    expect(waiting).toMatchObject({ event: 'contact.created', status: 'pending', attempts: 1 });
    up = true;
    expect((await backend.post(at(`/webhooks/${webhookId}/deliveries/${waiting.id}/redeliver`))).status()).toBe(202);
    await expect.poll(() => received.map(({ headers }) => headers['inlet-webhook-id']), { timeout: 15_000 }).toContain(waiting.id);
    await expect.poll(async () => (await last()).status, { timeout: 15_000 }).toBe('sent');
    await backend.dispose();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
