import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailDatabaseRemovals, emailDatabases, emailMessageEvents, emailPendingErasures } from '../../src/db/schema.js';
import { chooseTracking } from '../../src/services/email/consent.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { eraseEvents, EventStoreCopy, forgetErased, forgetInEventStore, tidyStore } from '../../src/services/email/event-store.js';
import { emailContacts } from '../../src/db/schema.js';
import { ensureEventPartitions } from '../../src/services/email/partitions.js';
import { runEmailRemovals } from '../../src/services/email/removals.js';
import { forgetRecipient } from '../../src/services/email/states.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { startEmailWorker } from '../../src/services/email/worker.js';
import { EventStore } from '../../src/db/clickhouse.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_CLICKHOUSE_DATABASE, TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';
import { installFakeProvider, type FakeEvent, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { fakeEvents, recountEvents } from '../setup/mail-events.js';
import { connectFake, databaseRow, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';
import { Proxy } from '../setup/proxy.js';
import { linkOf, press } from '../setup/public.js';

/** The copy of email events in ClickHouse (Email PRD EM-105, EM-107, EM-108, 9.2, and the criterion of section 12), through a proxy that a test can cut. */

const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };
const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };

describe('the event store’s copy', () => {
  let h: Harness;
  let proxy: Proxy;
  let id: string;
  let project: string;
  let fake: FakeProvider;
  let connectionId: string;
  let senderId: string;
  const { event, post, happens } = fakeEvents(() => h, () => connectionId);

  beforeAll(async () => {
    proxy = await new Proxy(Number(new URL(TEST_ENV.INLET_CLICKHOUSE_URL).port)).open();
    const through = (url: string) => Object.assign(new URL(url), { port: String(proxy.port) }).href.replace(/\/$/, '');
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_CLICKHOUSE_URL: through(TEST_ENV.INLET_CLICKHOUSE_URL), INLET_CLICKHOUSE_READ_URL: through(TEST_ENV.INLET_CLICKHOUSE_READ_URL) });
  });
  afterAll(async () => {
    await h.close();
    await proxy.cut();
  });
  beforeEach(async () => {
    await proxy.cut();
    await proxy.open();
    await h.reset();
    fake = installFakeProvider();
    project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
    ({ connectionId, senderId } = await connectFake(h.ctx, id));
  });

  const store = () => h.ctx.eventStore!;
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (path: string) => {
    const answer = await call('GET', path);
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
  };
  const copy = () => new EventStoreCopy(h.ctx).tick();
  type Copied = { event_id: string; type: string; machine: boolean; sending_id: string; contact_id: string; message_id: string; count: number; stream: string; link_id: string; test_connection: boolean; email_database_key: number };
  const copied = (where = '1') => store().query<Copied>(`SELECT * FROM email_events FINAL WHERE ${where} ORDER BY time, event_id`);
  const waiting = () => h.ctx.db.$count(emailMessageEvents, sql`not copied_to_event_store`);
  /** Every event of PostgreSQL is there, once, as it is, and nothing else is. */
  const complete = async () => {
    expect(await waiting()).toBe(0);
    const mine = await h.ctx.db.select().from(emailMessageEvents);
    const theirs = await copied();
    const facts = (rows: { id: string; type: string; machine: boolean; count: number }[]) => rows.map(({ id: one, type, machine, count }) => `${one} ${type} ${machine} ${count}`).sort();
    expect(facts(theirs.map((row) => ({ ...row, id: row.event_id })))).toEqual(facts(mine));
    return theirs;
  };
  const send = async (to: string, more: object = {}): Promise<string> => {
    const answer = await call('POST', '/messages', { to, content: TEXT, ...more });
    expect(answer.statusCode, answer.body).toBe(202);
    return answer.json().id;
  };
  /** A campaign of messages to readers who agree to be tracked, one marketing message each. */
  const campaign = async (n: number) => {
    await h.ctx.db.execute(sql`update email_databases set track_clicks = 'individual', track_opens = 'individual'`);
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId, 'marketing', '[One](https://shop.example/one) [two](https://shop.example/two) [three](https://shop.example/three)'), n);
    await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
    await deliver(h.ctx);
    // Long enough ago that a click is no machine's.
    await h.ctx.db.execute(sql`update email_messages set accepted_at = accepted_at - interval '1 hour', created_at = created_at - interval '1 hour'`);
  };
  const click = async (address: string, nth = 0, headers = BROWSER) => {
    const message = fake.accepted.findLast(({ to }) => to.address === address)!;
    const link = [...message.text!.matchAll(/https:\/\/inlet\.example\.com(\/e\/l\/[\w.-]+)/g)][nth]![1]!;
    expect((await h.app.inject({ url: link, headers })).statusCode).toBe(302);
  };

  /** The unsubscribe link of a marketing message, as the message of this address carries it. */
  const unsubscribeLink = async (address: string) => {
    const message = (await messagesOf(h.ctx, id)).find((one) => one.addressNormalized === address)!;
    return linkOf(h.ctx, await databaseRow(h.ctx, id), 'unsubscribe', address, { listId: message.listId, sendingId: message.sendingId, messageId: message.id });
  };

  it('says what would enable the detail where a store is configured that never answered, and that it is away where it did once (EM-105)', async () => {
    // As the bundled stack without its analytics profile: the address of ClickHouse is there, and nothing answers.
    const store = h.ctx.eventStore;
    h.ctx.eventStore = new EventStore({ url: 'http://inlet:inlet@127.0.0.1:1', database: TEST_CLICKHOUSE_DATABASE, migrate: false, log: h.ctx.log });
    try {
      await send('ada@example.com');
      await deliver(h.ctx);
      const never = await call('GET', '/reports/transactional/inline/hours');
      expect([never.statusCode, never.json().error.code, never.json().error.message]).toEqual([409, 'analytics_not_enabled', expect.stringContaining('docker compose --profile analytics up -d')]);
      // Inlet restarted while its store is down: the oldest event was copied, so there is one.
      await h.ctx.db.execute(sql`update email_message_events set copied_to_event_store = true`);
      await send('bea@example.com');
      await deliver(h.ctx);
      const away = await call('GET', '/reports/transactional/inline/hours');
      expect([away.statusCode, away.json().error.code]).toEqual([503, 'analytics_unavailable']);
    } finally {
      h.ctx.eventStore = store;
    }
  });

  it('is late and complete when the store was away while mail was sent and events came, each counted once', async () => {
    await proxy.cut();
    await campaign(40);
    const messages = await messagesOf(h.ctx, id);
    const events: FakeEvent[] = messages.flatMap(({ id: reference }, k) => [event('delivered', reference), ...(k % 5 === 0 ? [event('bounced', reference, { bounceClass: 'soft' })] : []), ...(k % 7 === 0 ? [event('complained', reference)] : [])]);
    await happens(...events.reverse());
    await click('p1@example.com');
    await flushTracking(h.ctx);
    const pass = new EventStoreCopy(h.ctx);
    // It neither throws nor asks again at once.
    await pass.tick();
    await pass.tick();
    expect(await waiting()).toBeGreaterThan(80);
    // Reports, unsubscribing and sending do not notice.
    expect((await ok('/overview')).messages.accepted).toBe(40);
    expect((await press(h.app, await unsubscribeLink('p2@example.com'), { 'List-Unsubscribe': 'One-Click' })).statusCode).toBe(200);
    await send('ada@example.com');
    await deliver(h.ctx);
    const away = await call('GET', '/history/sendings');
    expect([away.statusCode, away.json().error.code]).toEqual([503, 'analytics_unavailable']);

    await proxy.open();
    await copy();
    const rows = await complete();
    // What the counters say of the messages, and what the store does, are the same.
    const { sendings } = await ok('/history/sendings?kind=transactional');
    expect(sendings).toMatchObject([{ id: 'inline', accepted: 1 }]);
    expect(rows.filter(({ type }) => type === 'unsubscribed')).toHaveLength(1);
  });

  it('counts an event once when it is copied again, its answer was lost, or it became another', async () => {
    const [one, two] = [await send('ada@example.com'), await send('bob@example.com')];
    await deliver(h.ctx);
    await happens(event('delivered', one), event('bounced', two));
    proxy.mode = 'lose';
    await copy();
    expect(await waiting()).toBe(4);
    await proxy.cut();
    await proxy.open();
    await copy();
    await h.ctx.db.execute(sql`update email_message_events set copied_to_event_store = false`);
    await copy();
    const rows = await complete();
    expect(rows).toHaveLength(4);
    expect(Number((await store().query<{ n: string }>('SELECT count() AS n FROM email_events'))[0]!.n)).toBeGreaterThan(4);
    // The bounce said nothing of why, and the message arrived after all.
    await happens(event('delivered', two));
    await copy();
    expect((await complete()).filter(({ message_id }) => message_id === two).map(({ type }) => type).sort()).toEqual(['accepted', 'delivered', 'informational']);
  });

  it('holds up nothing when it hangs: events are applied, and the last clicks are written before a stop waits for it', { timeout: 60_000 }, async () => {
    await campaign(3);
    // Or the first pass, on a new database, finds the events between two partitions and nothing to copy.
    await ensureEventPartitions(h.ctx.db, new Date());
    const soon = { timeout: 15_000, interval: 100 };
    const inserting = vi.spyOn(store(), 'insert');
    proxy.mode = 'hang';
    const stop = startEmailWorker(h.ctx);
    let stopped: Promise<void> | null = null;
    try {
      await vi.waitFor(() => expect(inserting).toHaveBeenCalled(), soon);
      const [message] = await messagesOf(h.ctx, id);
      await post([event('delivered', message!.id)]);
      await vi.waitFor(async () => expect((await ok('/overview')).rates.delivery.count).toBe(1), soon);
      await click('p1@example.com');
      stopped = stop();
      await vi.waitFor(async () => expect(await h.ctx.db.$count(emailMessageEvents, sql`type = 'clicked'`)).toBe(1), soon);
    } finally {
      await proxy.cut();
      await (stopped ?? stop());
      inserting.mockRestore();
    }
    await proxy.open();
    await copy();
    await complete();
  });

  it('says once, and what to do, when the store was made before email events had a table', async () => {
    const said: string[] = [];
    const log = { ...h.ctx.log, error: (text: string) => said.push(text), warn: (text: string) => said.push(text), info: (text: string) => said.push(text) } as never;
    const ctx = { ...h.ctx, log };
    await send('ada@example.com');
    await deliver(h.ctx);
    await store().command('RENAME TABLE email_events TO email_events_away');
    try {
      const pass = new EventStoreCopy(ctx);
      for (let k = 0; k < 3; k += 1) {
        await pass.tick();
        Object.assign(pass, { askAgainAt: 0 });
      }
      expect(said).toEqual([expect.stringMatching(/no table for email events.*docs\/DEPLOYMENT\.md/)]);
      const answer = await call('GET', '/history/sendings');
      expect([answer.statusCode, answer.json().error]).toEqual([503, expect.objectContaining({ code: 'analytics_unavailable', message: said[0] })]);
      expect((await ok('/reports/transactional/inline')).figures.accepted).toBe(1);
      await store().command('RENAME TABLE email_events_away TO email_events');
      await pass.tick();
      expect(said).toEqual([expect.any(String), 'email events are copied to the event store again']);
    } finally {
      await store().command('RENAME TABLE IF EXISTS email_events_away TO email_events');
    }
    await complete();
  });

  it('copies one that changes while it is on its way once more', async () => {
    const message = await send('ada@example.com');
    await deliver(h.ctx);
    const insert = store().insert.bind(store());
    let once = true;
    store().insert = async (...args) => {
      await insert(...args);
      if (once) await h.ctx.db.execute(sql`update email_message_events set machine = true where message_id = ${message}`);
      once = false;
    };
    try {
      await copy();
      expect(await waiting()).toBe(1);
      await copy();
    } finally {
      store().insert = insert;
    }
    expect((await complete())[0]!.machine).toBe(true);
  });

  it('holds what PostgreSQL still has once the store is enabled (EM-108), and never an address or a name', async () => {
    const off = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    try {
      project = await createProject(Object.assign(h, { cookie: off.cookie }), 'Shop');
      id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
      ({ connectionId, senderId } = await connectFake(h.ctx, id));
      await new EventStoreCopy(off.ctx).tick();
      await campaign(3);
      await click('p1@example.com');
      await click('p2@example.com', 0, { 'user-agent': 'curl/8' });
      await flushTracking(h.ctx);
      expect(await waiting()).toBe(5);
    } finally {
      await off.close();
    }
    expect(await ok('/history/sendings')).toMatchObject({ sendings: [], history: { since: null, behindSince: expect.any(String) } });
    await copy();
    const rows = await complete();
    expect(rows.filter(({ type }) => type === 'clicked').map(({ machine, stream, sending_id }) => [machine, stream, sending_id]).sort()).toEqual([[false, 'marketing', 'cmp_1'], [true, 'marketing', 'cmp_1']]);
    expect((await ok('/history/sendings')).history).toMatchObject({ since: expect.any(String), behindSince: null });
    const everything = JSON.stringify(rows);
    expect(everything).not.toMatch(/@|P1|shop\.example/);
    for (const { signingSecret } of await h.ctx.db.select().from(emailDatabases)) expect(everything).not.toContain(signingSecret);
  });

  it('says of a click counted in total its sending, link and stream, and of nobody', async () => {
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId, 'marketing', '[One](https://shop.example/one)'), 1);
    await deliver(h.ctx);
    await click('p1@example.com');
    await flushTracking(h.ctx);
    await copy();
    expect((await complete()).filter(({ type }) => type === 'clicked')).toMatchObject([{ sending_id: 'cmp_1', sending_kind: 'campaign', stream: 'marketing', language: 'en', message_id: '', contact_id: '', link_id: expect.stringMatching(/^lnk_/), test_connection: false, machine: false, count: 1 }]);
  });

  describe('what must go', () => {
    /** The pass until the deletes it submitted are done. */
    const erased = async (left: () => Promise<number>, expected: number) => {
      for (let k = 0; k < 100; k += 1) {
        await copy();
        if ((await left()) === expected) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await left()).toBe(expected);
    };

    it('goes with a withdrawal and with an erasure, those on their way included, and is not read meanwhile (EM-146, EM-251)', async () => {
      await campaign(3);
      for (const who of ['p1', 'p2', 'p3']) await click(`${who}@example.com`);
      await flushTracking(h.ctx);
      await copy();
      const database = await databaseRow(h.ctx, id);
      const contacts = await h.ctx.db.select().from(emailContacts).orderBy(emailContacts.address);
      // One more click of each, which is not copied yet.
      for (const who of ['p1', 'p2', 'p3']) await click(`${who}@example.com`, 1);
      await flushTracking(h.ctx);
      await contactTransaction(h.ctx, async (tx) => {
        const [held] = await tx.select().from(emailContacts).where(eq(emailContacts.id, contacts[0]!.id)).for('update');
        await chooseTracking(tx, held!, 'refused', { source: 'public_page', actor: { userId: null, credentialId: null } });
      });
      await h.ctx.db.transaction(async (tx) => {
        await forgetRecipient(tx, contacts[1]!.id);
        await forgetInEventStore(tx, database, 'erasure', contacts[1]!.id);
      });
      // Not deleted yet, and read no more.
      expect((await copied(`contact_id = '${contacts[1]!.id}'`)).length).toBeGreaterThan(0);
      // The click of the third, and that of the second which had not left: it names nobody any more.
      await erased(async () => (await copied(`contact_id = '${contacts[1]!.id}'`)).length, 0);
      await erased(async () => (await copied(`contact_id = '${contacts[0]!.id}' AND type = 'clicked'`)).length, 0);
      expect((await copied(`contact_id = '${contacts[0]!.id}'`)).map(({ type }) => type)).toEqual(['accepted']);
      expect((await copied(`contact_id = '${contacts[2]!.id}' AND type = 'clicked'`))).toHaveLength(2);

      // They agree again: what they do from then on stays.
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where id = ${contacts[0]!.id}`);
      await h.ctx.db.execute(sql`update email_messages set tracked_individually = true where contact_id = ${contacts[0]!.id}`);
      await click('p1@example.com', 2);
      await flushTracking(h.ctx);
      await copy();
      expect(await copied(`contact_id = '${contacts[0]!.id}' AND type = 'clicked'`)).toHaveLength(1);

      // The records stay until no file holds the rows, and then go too.
      expect(await h.ctx.db.$count(emailPendingErasures)).toBe(2);
      const later = (ms: number) => Date.now() + ms;
      await eraseEvents(h.ctx, store(), later(11 * 60_000));
      const masked = async () => Number((await store().query<{ n: string }>('SELECT count() AS n FROM email_events WHERE NOT _row_exists SETTINGS apply_deleted_mask = 0'))[0]!.n);
      expect(await masked()).toBeGreaterThan(0);
      // Merges are given half of the operator's thirty days, and then the files are rewritten.
      await forgetErased(h.ctx, store(), later(14 * 86_400_000));
      expect([await masked() > 0, await h.ctx.db.$count(emailPendingErasures)]).toEqual([true, 2]);
      for (let k = 0; k < 100 && (await h.ctx.db.$count(emailPendingErasures)) > 0; k += 1) {
        await forgetErased(h.ctx, store(), later(16 * 86_400_000));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect([await masked(), await h.ctx.db.$count(emailPendingErasures)]).toEqual([0, 0]);
    });

    it('is left out of the detail whatever the number of people, as after an import that withdraws them all', async () => {
      await campaign(3);
      await h.ctx.db.execute(sql`update email_messages set sending_kind = 'transactional'`);
      await h.ctx.db.execute(sql`update email_content_versions set sending_kind = 'transactional'`);
      for (const who of ['p1', 'p2']) await click(`${who}@example.com`);
      await flushTracking(h.ctx);
      await copy();
      const clicks = async () => (await ok('/history/sendings')).sendings[0].clicks;
      expect(await clicks()).toBe(2);
      const { key } = await databaseRow(h.ctx, id);
      // Theirs is among the last, past what one parameter of ClickHouse holds.
      await h.ctx.db.execute(sql`insert into email_pending_erasures (email_database_key, kind, subject) select ${key}, 'withdrawal', 'ctc_none' || i from generate_series(1, 12000) i`);
      await h.ctx.db.execute(sql`insert into email_pending_erasures (email_database_key, kind, subject, created_at) select ${key}, 'withdrawal', id, clock_timestamp() from email_contacts where address = 'p1@example.com'`);
      expect(await clicks()).toBe(1);
    });

    it('goes when an unsubscribe is undone', async () => {
      await campaign(1);
      const link = await unsubscribeLink('p1@example.com');
      await press(h.app, link, { 'List-Unsubscribe': 'One-Click' });
      await copy();
      expect(await copied(`type = 'unsubscribed'`)).toHaveLength(1);
      await press(h.app, link, { act: 'undo' });
      await erased(async () => (await copied(`type = 'unsubscribed'`)).length, 0);
      await complete();
    });

    it('goes with its email database, with the months past the retention, and with what no database knows', async () => {
      await campaign(2);
      await copy();
      const { key } = await databaseRow(h.ctx, id);
      const row = (more: object) => ({ email_database_key: key, sending_id: 's', recorded_time: '2026-01-01 00:00:00.000', type: 'accepted', sending_kind: 'transactional', stream: 'transactional', step: '', wave: 0, variant: '', language: 'en', message_id: 'm', contact_id: '', recipient_domain: 'x', connection_id: '', link_id: '', bounce_class: '', machine: false, test_connection: false, count: 1, copied_time: '2026-01-01 00:00:00.000', event_id: '0192f5a0-0000-7000-8000-000000000001', ...more });
      const months = (n: number) => new Date(Date.now() - n * 30.5 * 86_400_000).toISOString().replace('T', ' ').slice(0, 23);
      await store().insert('email_events', [row({ time: months(20) }), row({ time: months(10) }), row({ email_database_key: key + 1_000, time: months(1) })]);
      await tidyStore(h.ctx, store());
      expect((await copied()).length).toBe(3);
      // A key the store has seen is not given to another.
      const next = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Next' })).json().id;
      expect((await databaseRow(h.ctx, next)).key).toBeGreaterThan(key + 1_000);

      await h.ctx.db.execute(sql`update email_sendings set state = 'sent', finished_at = now()`);
      expect((await call('DELETE', '')).statusCode).toBe(200);
      await runEmailRemovals(h.ctx);
      expect(await h.ctx.db.$count(emailDatabaseRemovals)).toBe(1);
      await copy();
      expect(await copied(`email_database_key = ${key}`)).toEqual([]);
      expect(await h.ctx.db.$count(emailDatabaseRemovals)).toBe(1);
      await h.ctx.db.execute(sql`update email_database_removals set recorded_at = now() - interval '2 days'`);
      await copy();
      expect(await h.ctx.db.$count(emailDatabaseRemovals)).toBe(0);
    });
  });

  it('adds hours, the time to a click, a comparison and recipient domains (EM-105)', async () => {
    await campaign(30);
    await h.ctx.db.execute(sql`update email_messages set sending_kind = 'transactional', recipient_domain = case when place <= 20 then 'gmail.com' else 'example.com' end`);
    await h.ctx.db.execute(sql`update email_content_versions set sending_kind = 'transactional'`);
    const messages = await messagesOf(h.ctx, id);
    const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);
    await h.ctx.db.execute(sql`update email_messages set accepted_at = now() - interval '5 hours', created_at = now() - interval '6 hours'`);
    await h.ctx.db.execute(sql`update email_message_events set occurred_at = now() - interval '5 hours'`);
    await happens(...messages.slice(0, 25).map(({ id: reference }) => event('delivered', reference, { occurredAt: hoursAgo(4).toISOString() })), ...messages.slice(25).map(({ id: reference }) => event('bounced', reference, { bounceClass: 'hard', occurredAt: hoursAgo(4).toISOString() })));
    // Now, four hours after they arrived.
    for (const who of ['p1', 'p2', 'p3']) await click(`${who}@example.com`);
    await click('p1@example.com');
    await flushTracking(h.ctx);
    await send('delivered@test.inlet');
    await copy();
    await complete();

    const { hours, history } = await ok('/reports/transactional/cmp_1/hours?preset=last7Days');
    expect(history.behindSince).toBeNull();
    const sums = (name: string) => hours.reduce((sum: number, one: any) => sum + one[name], 0);
    expect([sums('accepted'), sums('delivered'), sums('bouncedHard'), sums('clicks')]).toEqual([30, 25, 5, 4]);
    expect(hours).toHaveLength(3);
    for (const { hour } of hours) expect(new Date(hour).getTime() % 3_600_000).toBe(0);
    const report = await ok('/reports/transactional/cmp_1?preset=last7Days');
    expect(report.figures).toMatchObject({ delivered: 25, bouncedHard: 5, clicks: 4 });

    const clicks = await ok('/reports/transactional/cmp_1/time-to-click');
    expect(clicks).toMatchObject({ messagesClicked: 3, within: expect.arrayContaining([{ name: '1h', seconds: 3_600, messages: 0 }, { name: '24h', seconds: 86_400, messages: 3 }]) });
    expect(clicks.medianSeconds).toBeGreaterThan(4 * 3_600 - 60);
    expect(clicks.medianSeconds).toBeLessThan(4 * 3_600 + 60);
    expect(await ok('/reports/transactional/inline/time-to-click')).toMatchObject({ messagesClicked: 0, medianSeconds: null });

    const { sendings } = await ok('/history/sendings');
    const { bouncedSoft: _, ...events } = await recountEvents(h, sql`m.sending_id = 'cmp_1'`);
    expect(sendings.find(({ id: one }: any) => one === 'cmp_1')).toMatchObject({ ...events, clicks: 4, opens: 0, unsubscribed: 0 });

    const { domains } = await ok('/history/recipient-domains');
    expect(domains.map(({ domain, points }: any) => [domain, points.reduce((sum: number, one: any) => sum + one.accepted, 0), points.reduce((sum: number, one: any) => sum + one.bouncedHard, 0)])).toEqual([['gmail.com', 20, 0], ['example.com', 10, 5]]);
    expect((await ok('/history/recipient-domains?domain=GMAIL.com&interval=week')).domains).toMatchObject([{ domain: 'gmail.com' }]);
    for (const path of ['/reports/transactional/cmp_1/hours?preset=last90Days', '/reports/transactional/cmp_1/hours?preset=all', '/reports/label/x/hours', '/history/sendings?kind=label', '/history/recipient-domains?interval=month']) expect((await call('GET', path)).statusCode, path).toBe(400);
  });
});
