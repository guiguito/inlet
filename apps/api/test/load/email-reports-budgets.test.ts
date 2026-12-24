import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { copyEvents, EventStoreCopy } from '../../src/services/email/event-store.js';
import { startEmailWorker } from '../../src/services/email/worker.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { connectFake, databaseRow, deliver } from '../setup/mail.js';

/**
 * The budgets of Email PRD 9.3 that belong to reports, at its reference workload: 200,000 contacts, two million messages of the last
 * month, and thirteen months of counters. `INLET_LOAD=1 npx vitest run test/load/email-reports-budgets.test.ts`.
 */

const MESSAGES = Number(process.env.INLET_LOAD_MESSAGES ?? 2_000_000);
const percentile = (all: number[], share: number) => [...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.ceil(all.length * share) - 1)]!;

describe.runIf(process.env.INLET_LOAD === '1')('the budgets of reports (hub 9.3)', () => {
  let h: Harness;
  let id: string;
  let connectionId: string;
  const { event, post } = fakeEvents(() => h, () => connectionId);
  const call = (method: 'GET' | 'POST', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0] });
    installFakeProvider();
    const project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
    ({ connectionId } = await connectFake(h.ctx, id));
    const began = Date.now();
    const run = (query: ReturnType<typeof sql>) => h.ctx.db.execute(query);
    await run(sql`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, source, created_at) select 'ctc_' || i, ${id}, 'p' || i || '@example.com', 'p' || i || '@example.com', 'h' || i, 'import', now() - i * interval '3 minutes' from generate_series(1, 200000) i`);
    // Twenty templates over a month, a tenth of the messages in the last hour, as while a campaign leaves.
    await run(sql`
      insert into email_messages (id, email_database_id, contact_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state, accepted_at, delivered_at, bounced_at, bounce_class, connection_id, language, created_at, state_at)
      select 'msg_' || i, ${id}, 'ctc_' || (i % 200000 + 1), 'p' || i || '@example.com', 'p' || i || '@example.com', 'd' || i % 300 || '.example', 'transactional', 'tpl_' || i % 20, (case when i % 3 = 0 then 'transactional' else 'marketing' end)::inlet_email_stream, 'mail.example.com', 1,
        (case when i % 100 = 0 then 'bounced' when i % 100 = 1 then 'accepted' else 'delivered' end)::inlet_email_message_state, t, case when i % 100 > 1 then t end, case when i % 100 = 0 then t end, (case when i % 100 = 0 then 'hard' end)::inlet_email_bounce_class, ${connectionId}, 'en', t, t
      from (select i, now() - (case when i <= ${MESSAGES / 20} then i * interval '3 minutes' / ${MESSAGES / 1_000_000} / 1000.0 * 1.2 else i * interval '30 days' / ${MESSAGES} end) as t from generate_series(1, ${MESSAGES}) i) s`);
    await run(sql`insert into email_message_events (email_database_id, message_id, type, recorded_at, occurred_at, copied_to_event_store) select ${id}, id, 'accepted', accepted_at, accepted_at, true from email_messages where accepted_at > now() - interval '1 hour'`);
    // Every day of thirteen months: the figures, 117 domains, 20 languages, 200 labels, 50 links, two sender domains.
    await run(sql`
      insert into email_counters (email_database_id, sending_id, dimension, value, day, stream, sending_kind, recipients, attempted, accepted, delivered, bounced_hard, complained, clicks)
      select ${id}, 'tpl_' || t, k.dimension, k.value, current_date - d, 'transactional', 'transactional', 100, 100, 99, 97, 1, 0, 5
      from generate_series(0, 394) d, generate_series(0, 19) t,
        (select 'total' as dimension, '' as value union all select 'sender_domain', 'mail.example.com' union all select 'domain', 'd' || i || '.example' from generate_series(1, 117) i union all select 'language', 'l' || i from generate_series(1, 20) i
         union all select 'label', 'label-' || i from generate_series(1, 200) i union all select 'link', 'lnk_' || i from generate_series(1, 50) i) k
      where t = 0 or k.dimension in ('total', 'sender_domain') or (k.dimension = 'domain' and d % 4 = 0)`);
    for (const table of ['email_messages', 'email_message_events', 'email_counters', 'email_contacts']) await run(sql`analyze ${sql.identifier(table)}`);
    console.log(`seeded in ${Math.round((Date.now() - began) / 1000)} s`, (await run(sql`select (select count(*)::int from email_messages) as messages, (select count(*)::int from email_counters) as counters, (select count(*)::int from email_message_events) as events`)).rows);
  }, 400_000);
  afterAll(() => h.close());

  it('answers a report within 300 ms, over a month and over everything', async () => {
    const figures: Record<string, string> = {};
    const budgets: [string, number][] = [
      ['/reports/transactional/tpl_0?preset=last30Days', 300], ['/reports/transactional/tpl_0?preset=all', 300], ['/reports/transactional/tpl_1', 300], ['/reports/transactional', 300], ['/reports/label/label-7?preset=all', 300], ['/reports/label', 300],
      // No budget in the PRD: a page a person waits for.
      ['/overview?preset=last30Days', 2_000], ['/overview?preset=last12Months', 2_000], ['/deliverability', 2_000],
    ];
    for (const [path, budget] of budgets) {
      const took: number[] = [];
      for (let k = 0; k < 20; k += 1) {
        const began = performance.now();
        const answer = await call('GET', path);
        took.push(performance.now() - began);
        expect(answer.statusCode, answer.body).toBe(200);
      }
      figures[path] = `p50 ${Math.round(percentile(took, 0.5))} ms, p95 ${Math.round(percentile(took, 0.95))} ms`;
      expect.soft(percentile(took, 0.95), path).toBeLessThan(budget);
    }
    console.log(figures);
  }, 120_000);

  it('shows a provider’s event within ten seconds, and copies faster than a campaign makes them', async () => {
    const sent = [];
    for (let k = 0; k < 50; k += 1) sent.push((await call('POST', '/messages', { to: `new${k}@example.com`, content: { en: { format: 'text', subject: 'x', preheader: '', text: 'x' } } })).json().id);
    await deliver(h.ctx);
    const stop = startEmailWorker(h.ctx);
    const waits: number[] = [];
    for (let k = 0; k < sent.length; k += 5) {
      const began = Date.now();
      await post(sent.slice(k, k + 5).map((one) => event('delivered', one)));
      for (;;) {
        const { figures } = (await call('GET', '/reports/transactional/inline')).json();
        if (figures.delivered >= k + 5) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      waits.push(Date.now() - began);
    }
    await stop();
    await new EventStoreCopy(h.ctx).tick();
    await h.ctx.db.execute(sql`update email_message_events set copied_to_event_store = false where (email_database_id, recorded_at, id) in (select email_database_id, recorded_at, id from email_message_events order by recorded_at limit 100000)`);
    const began = Date.now();
    let copied = 0;
    for (let n = 1; n > 0; copied += n) n = await copyEvents(h.ctx, h.ctx.eventStore!);
    const perSecond = Math.round(copied / ((Date.now() - began) / 1000));
    console.log({ reflectedP95Ms: percentile(waits, 0.95), copied, copiedPerSecond: perSecond });
    expect(percentile(waits, 0.95)).toBeLessThan(10_000);
    // A campaign leaves at 300 messages a second, each with two or three events.
    expect(perSecond).toBeGreaterThan(1_000);
  }, 120_000);

  it('answers the detail of the event store over a year of such months, within the memory a query may have', async () => {
    const { key } = await databaseRow(h.ctx, id);
    // Ten months, one at a time: the rows are made by the store itself, three events a message.
    for (let month = 0; month < 10; month += 1) await h.ctx.eventStore!.command(`INSERT INTO email_events
      SELECT {key:UInt32}, concat('tpl_', toString(m % 20)), toDateTime64(now() - toIntervalSecond(intDiv(m * 2592, ${MESSAGES / 1_000})) + toIntervalSecond(number % 3), 3, 'UTC') AS t, t, generateUUIDv7(number), ['accepted', 'delivered', 'clicked'][number % 3 + 1], 'transactional', 'transactional', '', 0, '', 'en',
        concat('msg_', toString(m)), concat('ctc_', toString(m % 200000)), concat('d', toString(m % 3000), '.example'), 'ecn_1', '', '', false, false, 1, now64(3)
      FROM (SELECT number, intDiv(number, 3) AS m FROM numbers(${MESSAGES * 3 * month}, ${MESSAGES * 3}))`, { key }, { max_partitions_per_insert_block: '1000' });
    const figures: Record<string, string> = {};
    for (const path of ['/reports/transactional/tpl_3/hours?preset=last7Days', '/reports/transactional/tpl_3/time-to-click', '/history/sendings', '/history/recipient-domains', '/history/recipient-domains?preset=all&interval=week']) {
      const took: number[] = [];
      for (let k = 0; k < 3; k += 1) {
        const began = performance.now();
        const answer = await call('GET', path);
        took.push(performance.now() - began);
        expect(answer.statusCode, `${path}: ${answer.body.slice(0, 300)}`).toBe(200);
      }
      figures[path] = `${Math.round(Math.max(...took))} ms at most`;
      // No budget in the PRD: a panel a person waits for.
      expect.soft(Math.max(...took), path).toBeLessThan(10_000);
    }
    console.log(figures);
  }, 200_000);
});
