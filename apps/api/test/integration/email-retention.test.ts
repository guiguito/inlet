import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { eventPartitionName, ensureEventPartitions } from '../../src/services/email/partitions.js';
import { dropEventMonths, runEmailRetention } from '../../src/services/email/retention.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { asAdmin, createProject, errorCode } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';

/** What leaves with time (Email PRD EM-140 to EM-142). */
type Method = 'GET' | 'POST' | 'PATCH';
const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left, {{value.who}}.' } };

describe('the retention of messages', () => {
  let h: Harness;
  let id: string;
  let fake: FakeProvider;
  let connectionId: string;
  let senderId: string;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    const project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
    ({ connectionId, senderId } = await connectFake(h.ctx, id));
  });

  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (method: Method, path: string, body?: unknown) => {
    const answer = await call(method, path, body);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path} ${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  const send = async (more: Record<string, unknown> = {}): Promise<string> => (await ok('POST', '/messages', { to: 'ada@example.com', content: TEXT, values: { who: 'Ada' }, ...more })).id;
  /** As if all of this had been done so long ago. */
  const age = async (interval: string, ids: string[]) => {
    const by = sql`${interval}::interval`;
    const which = sql`any(${sql.param(ids)}::text[])`;
    await h.ctx.db.execute(sql`update email_messages set created_at = created_at - ${by}, state_at = state_at - ${by}, last_attempt_at = last_attempt_at - ${by}, first_attempt_at = first_attempt_at - ${by}, accepted_at = accepted_at - ${by} where id = ${which}`);
    await h.ctx.db.execute(sql`update email_message_events set recorded_at = recorded_at - ${by} where message_id = ${which}`);
    await h.ctx.db.execute(sql`update email_send_batches set first_attempt_at = first_attempt_at - ${by}, last_attempt_at = last_attempt_at - ${by} where message_ids && ${sql.param(ids)}::text[]`);
  };
  const kept = async () => Object.fromEntries((await messagesOf(h.ctx, id)).map((row) => [row.id, row.contentRemovedAt === null]));
  const count = async (table: string) => Number((await h.ctx.db.execute<{ n: string }>(sql`select count(*) as n from ${sql.identifier(table)}`)).rows[0]!.n);
  const counters = async () => (await h.ctx.db.execute(sql`select * from email_counters order by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11`)).rows;

  it('deletes the content from the last attempt on, and the message with its events and files much later; the counters stay', async () => {
    const file = [{ filename: 'a.txt', contentType: 'text/plain', content: 'aGVsbG8=' }];
    const [fresh, old, ancient] = [await send({ attachments: file }), await send({ attachments: file }), await send({ attachments: file })];
    await deliver(h.ctx);
    const figures = await counters();
    await age('31 days', [old]);
    await age('14 months', [ancient]);
    const before = await count('storage_purge_queue');
    await runEmailRetention(h.ctx);
    expect(await kept()).toEqual({ [fresh]: true, [old]: false });
    expect(await count('email_attachments')).toBe(1);
    expect(await count('storage_purge_queue')).toBe(before + 2);
    expect((await h.ctx.db.execute(sql`select 1 from email_message_events where message_id = ${ancient}`)).rows).toEqual([]);
    expect(await count('email_send_batches')).toBe(1);
    expect(await counters()).toEqual(figures);
    // Its page says so, and it cannot be sent again.
    expect((await ok('GET', `/messages/${old}/content`)).content).toBeNull();
    expect((await ok('GET', `/messages/${old}`)).contentRemovedAt).not.toBeNull();
    expect(errorCode(await call('POST', `/messages/${old}/resend`))).toBe('sending_state_conflict');
    expect((await call('GET', `/messages/${ancient}`)).statusCode).toBe(404);
  });

  it('touches nothing that waits, is being sent, or awaits an outcome, however old it is', async () => {
    await ok('PATCH', '', { retention: { messageMonths: 1, contentDays: 0 } });
    const scheduled = await send({ sendAt: new Date(Date.now() + 86_400_000).toISOString() });
    const [queued, held, sending] = [await send(), await send(), await send()];
    await h.ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 day' where id = ${queued}`);
    await h.ctx.db.execute(sql`update email_messages set state = 'pending' where id = ${held}`);
    await h.ctx.db.execute(sql`update email_messages set state = 'sending', lease_expires_at = now() + interval '1 hour' where id = ${sending}`);
    fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'no answer' });
    const awaited = await send();
    await deliver(h.ctx);
    const waiting = [scheduled, queued, held, sending, awaited];
    await age('3 months', waiting);
    // One settled by an event while the answer for the rest of its batch is awaited.
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = now() + interval '1 hour', message_ids = array_append(message_ids, 'msg_other')`);
    await h.ctx.db.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, stream, sender_domain, priority, state, values, batch_id, last_attempt_at, created_at)
      select 'msg_other', email_database_id, 'b@example.com', 'b@example.com', 'example.com', 'transactional', 'transactional', sender_domain, 1, 'delivered', '{}', batch_id, last_attempt_at, created_at from email_messages where id = ${awaited}`);
    await runEmailRetention(h.ctx);
    expect(await kept()).toEqual(Object.fromEntries([...waiting, 'msg_other'].map((one) => [one, true])));
    // Its batch given up, its age counts.
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = null`);
    await runEmailRetention(h.ctx);
    expect(Object.keys(await kept()).sort()).toEqual([scheduled, queued, held, sending].sort());
  });

  it('at 0 days deletes the content once the outcome is known, and of a message in doubt 48 hours after its last attempt (EM-141)', async () => {
    await ok('PATCH', '', { retention: { contentDays: 0 } });
    const taken = await send();
    await deliver(h.ctx);
    fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'no answer' });
    const doubt = await send();
    await deliver(h.ctx);
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = null`);
    await runEmailRetention(h.ctx);
    expect(await kept()).toEqual({ [taken]: false, [doubt]: true });
    await age('47 hours', [doubt]);
    await runEmailRetention(h.ctx);
    expect((await kept())[doubt]).toBe(true);
    await age('1 hour', [doubt]);
    await runEmailRetention(h.ctx);
    expect((await kept())[doubt]).toBe(false);
  });

  it('keeps each thing to the minute of its period, and a file of the library that a message had a copy of', async () => {
    await ok('PATCH', '', { retention: { messageMonths: 13, contentDays: 30, eventDays: 90 } });
    const boundary = '----media';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const media = await h.app.inject({
      method: 'POST', url: `/v1/email-databases/${id}/media`, headers: { cookie: h.cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    });
    expect(media.statusCode, media.body).toBeLessThan(300);
    const file = [{ mediaId: media.json().id }];
    const [content, contentPast, whole, wholePast, events, eventsPast] = await Promise.all(Array.from({ length: 6 }, () => send({ attachments: file })));
    await deliver(h.ctx);
    await age('30 days -1 minute', [content!]);
    await age('30 days 1 minute', [contentPast!]);
    // A month is counted by the calendar, from now.
    for (const [one, by] of [[whole, '1 minute'], [wholePast, '-1 minute']] as const) await h.ctx.db.execute(sql`update email_messages set created_at = now() - interval '13 months' + ${by}::interval, last_attempt_at = now() - interval '13 months' + ${by}::interval where id = ${one}`);
    for (const [one, by] of [[events, '1 minute'], [eventsPast, '-1 minute']] as const) await h.ctx.db.execute(sql`update email_message_events set recorded_at = now() - interval '90 days' + ${by}::interval where message_id = ${one}`);
    const batches = await h.ctx.db.execute<{ id: string }>(sql`select id from email_send_batches order by id`);
    for (const [k, by] of ['1 minute', '-1 minute'].entries()) await h.ctx.db.execute(sql`update email_send_batches set first_attempt_at = now() - interval '7 days' + ${by}::interval where id = ${batches.rows[k]!.id}`);
    await runEmailRetention(h.ctx);
    expect(await kept()).toEqual({ [content!]: true, [contentPast!]: false, [whole!]: false, [events!]: true, [eventsPast!]: true });
    const heard = await h.ctx.db.execute<{ id: string }>(sql`select distinct message_id as id from email_message_events where message_id in (${events}, ${eventsPast})`);
    expect(heard.rows).toEqual([{ id: events }]);
    expect((await h.ctx.db.execute(sql`select id from email_send_batches where id in (${batches.rows[0]!.id}, ${batches.rows[1]!.id})`)).rows).toEqual([batches.rows[0]]);
    // Three copies are to be deleted, and not the file itself.
    const [{ key }] = (await h.ctx.db.execute<{ key: string }>(sql`select storage_key as key from email_media`)).rows as [{ key: string }];
    const { rows } = await h.ctx.db.execute<{ key: string }>(sql`select storage_key as key from storage_purge_queue`);
    expect([rows.length, rows.some((row) => row.key === key)]).toEqual([3, false]);
  });

  it('leaves the fact that a contact received an issue or a campaign, for those that left (EM-142)', async () => {
    const version = await marketingVersion(h.ctx, id, senderId);
    await stageBulk(h.ctx, id, 'mail.example.com', version, 3);
    fake.answer = ({ messages }) => (messages[0]!.to.address === 'p3@example.com' ? every(messages, { outcome: 'rejected', diagnostic: 'no' }) : undefined);
    await deliver(h.ctx);
    const [row] = await messagesOf(h.ctx, id);
    // The acceptance has written them. One is older, the other is missing: whichever wrote it first, it is there once.
    expect(await count('email_recipients')).toBe(2);
    await h.ctx.db.execute(sql`delete from email_recipients`);
    await h.ctx.db.execute(sql`insert into email_recipients (contact_id, sending_id, sending_kind, received_at) values (${row!.contactId}, 'cmp_1', 'campaign', '2025-01-01')`);
    await send();
    await deliver(h.ctx);
    await age('14 months', (await messagesOf(h.ctx, id)).map((one) => one.id));
    // Those of the campaign stay until it is over, the refused one too; the receipt does not.
    await runEmailRetention(h.ctx);
    expect(await count('email_messages')).toBe(3);
    await h.ctx.db.execute(sql`update email_sendings set state = 'sent', finished_at = now()`);
    await runEmailRetention(h.ctx);
    expect(await count('email_messages')).toBe(0);
    const facts = await h.ctx.db.execute<{ contact_id: string; year: number }>(sql`select contact_id, extract(year from received_at)::int as year, sending_id, list_id is not null as listed from email_recipients order by contact_id`);
    expect(facts.rows).toHaveLength(2);
    expect(facts.rows[0]).toMatchObject({ contact_id: row!.contactId, year: 2025 });
    expect(facts.rows[1]).toMatchObject({ sending_id: 'cmp_1', listed: true });
  });

  it('a goal still open keeps its messages', async () => {
    const version = await marketingVersion(h.ctx, id, senderId);
    await stageBulk(h.ctx, id, 'mail.example.com', version, 2);
    await deliver(h.ctx);
    await age('14 months', (await messagesOf(h.ctx, id)).map((one) => one.id));
    const goal = { source: 'custom', event: 'order_paid', windowHours: 2_160 };
    await h.ctx.db.execute(sql`update email_sendings set state = 'sent', finished_at = now(), version = ${JSON.stringify({ goal })}::jsonb, goal_until = now() + interval '1 day'`);
    await runEmailRetention(h.ctx);
    expect(await count('email_messages')).toBe(2);
    // Nor may the period be made shorter than it.
    expect(errorCode(await call('PATCH', '', { retention: { messageMonths: 1, contentDays: 30 } }))).toBe('setting_out_of_bounds');
    await h.ctx.db.execute(sql`update email_sendings set goal_figures = '{}'`);
    await runEmailRetention(h.ctx);
    expect(await count('email_messages')).toBe(0);
    expect(await count('email_recipients')).toBe(2);
  });

  it('holds the contacts before their messages, as a deletion does, so that neither waits for the other', async () => {
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 3);
    await deliver(h.ctx);
    const rows = await messagesOf(h.ctx, id);
    await age('14 months', rows.map((one) => one.id));
    await h.ctx.db.execute(sql`update email_sendings set state = 'sent', finished_at = now()`);
    const deletion = await h.handle.pool.connect();
    await deletion.query('begin');
    await deletion.query('select 1 from email_contacts where id = $1 for update', [rows[1]!.contactId]);
    const pass = runEmailRetention(h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await deletion.query('select 1 from email_messages where contact_id = $1 for update nowait', [rows[1]!.contactId]);
    await deletion.query('commit');
    deletion.release();
    await pass;
    expect(await count('email_messages')).toBe(0);
  });

  it('deletes events by the retention of each email database, and a month whole once all are past it', async () => {
    const project = await createProject(h, 'Other');
    const other = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Lighthouse' })).json().id;
    await ok('PATCH', '', { retention: { eventDays: 30 } });
    const past = new Date();
    past.setUTCDate(1);
    past.setUTCMonth(past.getUTCMonth() - 7);
    await ensureEventPartitions(h.ctx.db, past);
    for (const database of [id, other]) await h.ctx.db.execute(sql`insert into email_message_events (email_database_id, type, recorded_at) select ${database}, 'opened', now() - make_interval(days => d) from generate_series(0, 200, 5) d`);
    const days = async (database: string) => (await h.ctx.db.execute<{ days: number }>(sql`select extract(day from now() - min(recorded_at))::int as days from email_message_events where email_database_id = ${database}`)).rows[0]!.days;
    // Somebody reads the table: the months wait, and the rows do not.
    const reader = await h.handle.pool.connect();
    await reader.query('begin');
    await reader.query('select 1 from email_message_events limit 1');
    const lasting = await runEmailRetention(h.ctx);
    expect(lasting).toBeGreaterThan(0);
    await reader.query('commit');
    reader.release();
    expect([await days(id), await days(other)]).toEqual([25, 85]);
    const dropped = await dropEventMonths(h.ctx, [{ messageMonths: 13, contentDays: 30, eventDays: 30 }, { messageMonths: 13, contentDays: 30, eventDays: 90 }]);
    expect(dropped).toContain(eventPartitionName(past));
    expect(dropped.length).toBeGreaterThanOrEqual(3);
    expect([await days(id), await days(other)]).toEqual([25, 85]);
    expect(await dropEventMonths(h.ctx, [{ messageMonths: 13, contentDays: 30, eventDays: 90 }])).toEqual([]);
    await h.ctx.db.execute(sql`insert into email_message_events (email_database_id, type) values (${id}, 'opened')`);
  });

  it('runs beside the queue, waits for no row it holds, and stops when it is told', async () => {
    await ok('PATCH', '', { retention: { messageMonths: 1, contentDays: 0 } });
    const ids: string[] = [];
    for (let k = 0; k < 40; k += 1) ids.push(await send());
    await deliver(h.ctx);
    await age('2 months', ids);
    for (let k = 0; k < 40; k += 1) await send();
    const holder = await h.handle.pool.connect();
    await holder.query('begin');
    await holder.query('select 1 from email_messages where id = $1 for update', [ids[0]]);
    await Promise.all([runEmailRetention(h.ctx), new Delivery(h.ctx).drain(), runEmailRetention(h.ctx)]);
    expect((await messagesOf(h.ctx, id)).map((row) => row.id)).toContain(ids[0]);
    await holder.query('commit');
    holder.release();
    expect(await runEmailRetention(h.ctx, () => true)).toBe(0);
    await runEmailRetention(h.ctx);
    const rows = await messagesOf(h.ctx, id);
    expect(rows).toHaveLength(40);
    expect(rows.every(({ state, contentRemovedAt }) => state === 'accepted' && contentRemovedAt !== null)).toBe(true);
    expect(fake.accepted).toHaveLength(80);
    expect(connectionId).toBe(rows[0]!.connectionId);
  });
});
