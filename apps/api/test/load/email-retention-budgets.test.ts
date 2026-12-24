import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { startEmailWorker } from '../../src/services/email/worker.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, marketingVersion, stageBulk } from '../setup/mail.js';

/**
 * EM-142 at the reference workload of hub 9.3: a day of what is past its retention, among two million messages, goes in minutes, and
 * the queue keeps its budgets meanwhile, with a campaign under way. `INLET_LOAD=1 npx vitest run test/load/email-retention-budgets.test.ts`.
 */

const MESSAGES = Number(process.env.INLET_LOAD_MESSAGES ?? 2_000_000);
const DAY = Math.round(MESSAGES / 30);
const percentile = (all: number[], share: number) => [...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.ceil(all.length * share) - 1)]!;

describe.runIf(process.env.INLET_LOAD === '1')('the pace of retention (EM-142)', () => {
  let h: Harness;
  let id: string;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    installFakeProvider();
    const project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
    const { connectionId, senderId } = await connectFake(h.ctx, id);
    const began = Date.now();
    const run = (query: ReturnType<typeof sql>) => h.ctx.db.execute(query);
    // A month that ends 13 months and a day ago less 30 days: its first day is due. Of another day the content is still there, and due.
    await run(sql`
      insert into email_messages (id, email_database_id, contact_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state, accepted_at, delivered_at, connection_id, language, last_attempt_at, created_at, state_at, content_removed_at, values)
      select 'old_' || i, ${id}, 'gone_' || (i % 200000 + 1), 'p' || i || '@example.com', 'p' || i || '@example.com', 'd' || i % 300 || '.example', 'transactional', 'tpl_' || i % 20, 'transactional', 'mail.example.com', 1, 'delivered', t, t, ${connectionId}, 'en', t, t, t,
        case when i between ${DAY * 10} and ${DAY * 11 - 1} then null else t end, case when i between ${DAY * 10} and ${DAY * 11 - 1} then '{"first_name": "Ada", "value.order": "A-1024", "value.total": "42.00"}'::jsonb end
      from (select i, now() - interval '13 months' - interval '1 day' + i * interval '30 days' / ${MESSAGES} as t from generate_series(0, ${MESSAGES - 1}) i) s`);
    // The events of a day that are past their 90 days, before ten days that are not.
    await run(sql`insert into email_message_events (email_database_id, message_id, type, recorded_at, copied_to_event_store) select ${id}, 'later_' || i, 'delivered', now() - interval '91 days' + i * interval '1 day' / ${DAY * 3}, true from generate_series(0, ${DAY * 33}) i`);
    await run(sql`insert into email_send_batches (id, email_database_id, connection_id, message_ids, request, request_hash, outcome, first_attempt_at) select 'b' || i, ${id}, ${connectionId}, '{x}', '{}', 'h', 'answered', now() - interval '8 days' + i * interval '1 day' / ${DAY} from generate_series(0, ${DAY * 8 - 1}) i`);
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 60_000, { prefix: 'c' });
    for (const table of ['email_messages', 'email_message_events', 'email_send_batches', 'email_contacts']) await run(sql`vacuum analyze ${sql.identifier(table)}`);
    console.log(`seeded in ${Math.round((Date.now() - began) / 1000)} s`);
  }, 600_000);
  afterAll(() => h.close());

  it('removes a day in minutes, while transactional messages keep their budgets beside a campaign', async () => {
    const answered: number[] = [];
    const sent: string[] = [];
    const ask = async (into: number[]) => {
      const began = performance.now();
      const answer = await asAdmin(h, 'POST', `/v1/email-databases/${id}/messages`, { to: `new${answered.length}-${into === answered}@example.com`, content: { en: { format: 'text', subject: 'x', preheader: '', text: 'x' } } });
      expect(answer.statusCode, answer.body).toBe(202);
      into.push(performance.now() - began);
      sent.push(answer.json().id);
      await new Promise((resolve) => setTimeout(resolve, 100));
    };
    const stop = startEmailWorker(h.ctx);
    let over = false;
    // The worker's own pass has begun as well: this one shows how long both take together.
    const began = Date.now();
    const retention = runEmailRetention(h.ctx).then((rows) => {
      over = true;
      return { rows, seconds: (Date.now() - began) / 1_000 };
    });
    while (!over) await ask(answered);
    const { rows, seconds } = await retention;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const waits = (await h.ctx.db.execute<{ ms: number }>(sql`select extract(epoch from first_attempt_at - created_at)::float8 * 1000 as ms from email_messages where id = any(${sql.param(sent)}::text[])`)).rows.map(({ ms }) => ms);
    const [left] = (await h.ctx.db.execute<Record<string, number>>(sql`select (select count(*) from email_messages where id like 'old_%')::int as messages, (select count(*) from email_messages where id like 'old_%' and values is not null)::int as contents,
      (select count(*) from email_message_events where recorded_at < now() - interval '90 days')::int as events, (select count(*) from email_messages where id not like 'old_%' and state = 'accepted')::int as sent`)).rows;
    await stop();
    console.log({ rowsOfOnePass: rows, seconds, requests: answered.length, answeredP95Ms: Math.round(percentile(answered, 0.95)), handedOverP95Ms: Math.round(percentile(waits, 0.95)), left });
    expect(left!.messages).toBeLessThanOrEqual(MESSAGES - DAY + 10);
    expect(left!.contents).toBe(0);
    expect(left!.events).toBeLessThan(5_000);
    expect(seconds).toBeLessThan(300);
    expect(percentile(answered, 0.95)).toBeLessThan(100);
    expect(percentile(waits, 0.95)).toBeLessThan(2_000);
  }, 400_000);
});
