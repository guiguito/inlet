import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailConnections, emailMessages } from '../../src/db/schema.js';
import { freezeContent } from '../../src/services/email/content.js';
import { starterNamed } from '../../src/services/email/template-starters.js';
import { startEmailWorker } from '../../src/services/email/worker.js';
import { asAdmin, createCredential, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, databaseRow, stageBulk } from '../setup/mail.js';

/**
 * The budgets of Email PRD 9.3 that belong to delivery, measured and printed: a campaign of 100,000 rows
 * leaving while a backend sends receipts over HTTP. Not part of the suites, since a busy machine decides
 * its figures: `INLET_LOAD=1 npx vitest run test/load/email-delivery-budgets.test.ts`.
 */

const CAMPAIGN = 100_000;
const percentile = (all: number[], share: number) => [...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.ceil(all.length * share) - 1)]!;

describe.runIf(process.env.INLET_LOAD === '1')('the budgets of delivery (hub 9.3)', () => {
  let h: Harness;
  let id: string;
  let secret: string;
  let address: string;
  let fake: FakeProvider;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    address = await h.app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    const project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
    secret = (await createCredential(h, project, 'secret')).secret;
  });

  it.each([
    ['one message a call, 50 ms each, as Amazon SES', {}, 50],
    ['batches of 100 with keys, 150 ms each, ten calls a second, as Resend', { ...BATCHES_WITH_KEYS, rate: { messages: null, calls: 10 } }, 150],
  ] as const)('%s', async (name, capabilities, latencyMs) => {
    const { senderId, domain, connectionId } = await connectFake(h.ctx, id, { capabilities: { ...fake.use(capabilities as never).capabilities } });
    fake.latencyMs = latencyMs;
    const starter = starterNamed('product-launch', 'en');
    const version = await freezeContent(h.ctx, h.ctx.db, await databaseRow(h.ctx, id), { sendingKind: 'campaign', sendingId: 'cmp_1', kind: 'marketing', senderId, content: starter.content });
    await stageBulk(h.ctx, id, domain, version, CAMPAIGN);
    await h.ctx.db.execute(sql`analyze email_messages`);
    await h.ctx.db.execute(sql`analyze email_contacts`);
    await h.ctx.db.execute(sql`analyze email_subscriptions`);
    fake.accepted.push = ((...messages: { reference: string }[]) => { for (const { reference } of messages) sentAt.set(reference, Date.now()); return 0; }) as never;
    const sentAt = new Map<string, number>();
    fake.calls.push = (() => 0) as never;

    global.gc?.();
    const before = process.memoryUsage();
    let peak = 0;
    const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 100);
    const stop = startEmailWorker(h.ctx);
    const began = Date.now();

    const request = async (n: number) => {
      const at = Date.now();
      const started = performance.now();
      const response = await fetch(`${address}/v1/email-databases/${id}/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'idempotency-key': `order-${n}` },
        body: JSON.stringify({ to: `buyer${n}@example.com`, values: { order: `A-${n}` }, content: { en: { format: 'blocks', subject: 'Order {{value.order}}', preheader: 'It left', markdown: 'Hello, your order {{value.order}} left.\n\n[CTA: Follow it -> https://shop.example/{{value.order}}]' } } }),
      });
      const took = performance.now() - started;
      expect(response.status).toBe(202);
      return { took, at, id: ((await response.json()) as { id: string }).id };
    };
    const requests: Awaited<ReturnType<typeof request>>[] = [];
    for (let n = 0; n < 200; n += 1) {
      requests.push(await request(n));
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const seconds = (Date.now() - began) / 1000;
    clearInterval(watch);
    await stop();

    const bulk = [...sentAt.keys()].filter((message) => !requests.some((one) => one.id === message)).length;
    const waits = requests.map(({ id: message, at }) => (sentAt.get(message) ?? Number.POSITIVE_INFINITY) - at);
    const states = await h.ctx.db.execute(sql`select state, count(*)::int as n from email_messages group by 1 order by 1`);
    const figures = {
      requestP50: Math.round(percentile(requests.map(({ took }) => took), 0.5)), requestP95: Math.round(percentile(requests.map(({ took }) => took), 0.95)),
      handedOverP50: Math.round(percentile(waits, 0.5)), handedOverP95: Math.round(percentile(waits, 0.95)), handedOverMax: Math.round(Math.max(...waits)),
      marketingPerSecond: Math.round(bulk / seconds), rssAddedMb: Math.round((peak - before.rss) / 1e6),
    };
    console.log(name, figures, states.rows);
    expect(figures.requestP95).toBeLessThan(100);
    expect(figures.handedOverP95).toBeLessThan(2_000);
    expect(figures.marketingPerSecond).toBeGreaterThan(300);
    expect((await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.state, 'unknown')))).toEqual([]);
    expect((await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!.state).toBe('ready');
  }, 180_000);
});
