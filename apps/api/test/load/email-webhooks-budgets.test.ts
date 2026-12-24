import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { emailLists } from '../../src/db/schema.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { writeContact } from '../../src/services/email/contacts.js';
import { changeMessages } from '../../src/services/email/states.js';
import { claimSql, WebhookSender } from '../../src/services/email/webhook-sender.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, databaseRow, marketingVersion, stageBulk } from '../setup/mail.js';
import { Receiver } from '../setup/webhook-receiver.js';

/**
 * What outbound webhooks cost where they are queued, and what their log weighs (Foundations FD-034, hub 9.3).
 * `INLET_LOAD=1 npx vitest run test/load/email-webhooks-budgets.test.ts` in `apps/api`; about a minute.
 */
describe.runIf(process.env.INLET_LOAD === '1')('outbound webhooks under load', () => {
  let h: Harness;
  let id: string;
  const receiver = new Receiver();
  beforeAll(async () => {
    await receiver.start();
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_WEBHOOK_ORIGINS: receiver.origin, INLET_CLICKHOUSE_URL: '' });
    id = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Shop')}/email-databases`, { name: 'Harbour' })).json().id;
  });
  afterAll(async () => {
    await h.close();
    await receiver.stop();
  });
  const hook = async (n: number) => (await asAdmin(h, 'POST', `/v1/email-databases/${id}/webhooks`, { name: `W${n}`, url: `${receiver.origin}/${n}`, events: ['*'] })).json().id as string;

  it('says what an event costs, how fast they leave, and how the log grows', async () => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    const version = await marketingVersion(h.ctx, id, senderId);
    const report: Record<string, unknown> = {};
    const N = 5_000;
    /** Messages taken, a hundred a transaction, as the answer to a batch is written. */
    const settle = async (prefix: string) => {
      await stageBulk(h.ctx, id, domain, version, N, { prefix, sendingId: `cmp_${prefix}`, state: 'unknown' });
      const { rows } = await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages where sending_id = ${`cmp_${prefix}`}`);
      const started = performance.now();
      for (let at = 0; at < N; at += 100) await h.ctx.db.transaction((tx) => changeMessages(tx, rows.slice(at, at + 100).map((row) => row.id), () => ({ state: 'delivered', acceptedAt: new Date(), deliveredAt: new Date() })));
      return Math.round(((performance.now() - started) / N) * 1_000);
    };
    const database = await databaseRow(h.ctx, id);
    const [list] = await h.ctx.db.select().from(emailLists).limit(1);
    const bring = async (prefix: string) => {
      const started = performance.now();
      for (let n = 0; n < 1_000; n += 1) await contactTransaction(h.ctx, (tx) => writeContact(tx, h.ctx, database, { address: `${prefix}${n}@import.example`, subscriptions: [{ list: list!.id, state: 'subscribed', consent: 'x' }] } as never, { proof: { source: 'import', actor: { userId: null, credentialId: null } }, many: true }));
      return Math.round(performance.now() - started);
    };
    await settle('warm');
    await bring('warm');
    report['µs a message (accepted and delivered), no webhook'] = await settle('none');
    report['ms for 1,000 imported contacts, no webhook'] = [await bring('none'), await bring('nil')];
    const first = await hook(1);
    report['µs a message, one webhook of all events'] = await settle('one');
    report['ms for 1,000 imported contacts, one webhook'] = [await bring('one'), await bring('uno')];

    const due = async () => Number((await h.ctx.db.execute<{ n: string }>(sql`select count(*) as n from email_webhook_deliveries where status = 'pending'`)).rows[0]!.n);
    const waiting = await due();
    const sender = new WebhookSender(h.ctx);
    const started = performance.now();
    sender.start();
    while (receiver.received.length < waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    await sender.stop();
    report['deliveries a second to one endpoint that answers at once'] = Math.round(waiting / ((performance.now() - started) / 1_000));
    expect(await due()).toBe(0);

    // A month of 2,000,000 messages is 4,000,000 rows an endpoint: a million of them, then what one weighs and what the claim costs beside a dead endpoint's backlog.
    const dead = await hook(2);
    await h.ctx.db.execute(sql`truncate email_webhook_deliveries`);
    await h.ctx.db.execute(sql`
      insert into email_webhook_deliveries (id, endpoint_id, event, occurred_at, contact_id, address_hash, data, status, attempts, response_status, response_text, duration_ms, created_at, next_attempt_at)
      select 'whd_' || substr(md5(i::text), 1, 16), case when i % 2 = 0 then ${first} else ${dead} end, 'message.delivered', now(), 'ctc_' || substr(md5(i::text), 1, 12), substr(encode(sha256(i::text::bytea), 'base64'), 1, 43),
        jsonb_build_object('contactId', 'ctc_' || substr(md5(i::text), 1, 12), 'address', 'person' || i || '@example.com', 'userId', 'user-' || i, 'messageId', 'msg_' || substr(md5(i::text), 1, 12), 'stream', 'marketing', 'sendingKind', 'campaign', 'sendingId', 'cmp_1', 'listId', 'lst_123456789012', 'labels', '[]'::jsonb, 'language', 'en', 'providerMessageId', '0100018f' || md5(i::text), 'test', false),
        case when i % 2 = 0 then 'sent' else 'pending' end::inlet_delivery_status, 1, 204, '', 12, now() - i * interval '2 seconds', now() - i * interval '1 second' from generate_series(1, 1000000) i`);
    await h.ctx.db.execute(sql`vacuum analyze email_webhook_deliveries`);
    const size = (await h.ctx.db.execute<{ table: string; indexes: string }>(sql`select pg_table_size('email_webhook_deliveries') as table, pg_indexes_size('email_webhook_deliveries') as indexes`)).rows[0]!;
    report['bytes a delivery, table'] = Math.round(Number(size.table) / 1e6);
    report['bytes a delivery, indexes'] = Math.round(Number(size.indexes) / 1e6);
    report.indexes = (await h.ctx.db.execute(sql`select indexrelname, pg_relation_size(indexrelid) / 1000000 as mb from pg_stat_user_indexes where relname = 'email_webhook_deliveries'`)).rows;
    const claim = async (): Promise<number> => {
      const plan = (await h.ctx.db.execute<{ 'QUERY PLAN': { 'Execution Time': number }[] }>(sql`explain (analyze, format json) ${claimSql({ [dead]: 8 }, 100)}`)).rows[0]!;
      return plan['QUERY PLAN'][0]!['Execution Time'];
    };
    await claim();
    report['ms a claim that finds nothing, beside 500,000 that wait'] = await claim();
    console.log(JSON.stringify(report, null, 2));
    expect(report['ms a claim that finds nothing, beside 500,000 that wait']).toBeLessThan(20);
  }, 180_000);
});
