import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, isNull, sql } from 'drizzle-orm';
import { analyticsDatabases, analyticsEventNames, analyticsPendingErasures, emailAnalyticsCopies, emailClickRemovals, emailContacts, emailMessageEvents } from '../../src/db/schema.js';
import { runAnalyticsErasures } from '../../src/services/analytics-erasure.js';
import { analyticsIngestTimings, invalidateAnalyticsCatalog } from '../../src/services/analytics-ingest.js';
import { querySlots } from '../../src/services/analytics-query.js';
import { ApiError } from '../../src/lib/errors.js';
import { AnalyticsCopy, copyToAnalytics, forgetCopiedClicks } from '../../src/services/email/analytics-link.js';
import { chooseTracking } from '../../src/services/email/consent.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { freezeGoals } from '../../src/services/email/goals.js';
import { refreshProductGoals } from '../../src/services/email/product-goals.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { asAdmin, createCredential, errorCode, errorDetails, withKey } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { countersAndTruth, databaseRow, deliver } from '../setup/mail.js';
import { Proxy } from '../setup/proxy.js';
import { linkOf, press } from '../setup/public.js';
import { addPeople, audienceOf, edition, stagedOf } from '../setup/sendings.js';

/** What happens to email in the funnels of the product (EM-106, EM-107, EM-251, UX Analytics AN-049), through a proxy that a test can cut. */

const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };
const HOUR = 3_600_000;

describe('the linked analytics database', () => {
  let h: Harness;
  let proxy: Proxy;
  let c: Campaigns;
  let fake: FakeProvider;
  let usage: { id: string; key: number };
  let publishable: string;
  const provider = fakeEvents(() => h, () => c.connectionId);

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
    c = await campaigns(h);
    usage = await analytics(c.projectId);
    publishable = (await createCredential(h, c.projectId, 'publishable')).secret;
    await h.ctx.db.execute(sql`update email_databases set track_clicks = 'individual', track_opens = 'individual'`);
  });

  const analytics = async (projectId: string, name = 'Usage') => {
    const made = await asAdmin(h, 'POST', `/v1/projects/${projectId}/analytics-databases`, { name, timezone: 'UTC' });
    expect(made.statusCode, made.body).toBe(201);
    const [row] = await h.ctx.db.select().from(analyticsDatabases).where(eq(analyticsDatabases.id, made.json().id));
    return { id: row!.id, key: row!.key };
  };
  const link = (analyticsDatabaseId: string | null = usage.id) => c.ok('PUT', '/analytics-link', { analyticsDatabaseId });
  const panel = async () => (await c.ok('GET', '/analytics-link')).linked;
  /** Contacts u1, u2… who agree to be tracked. */
  const people = async (n: number) => {
    const ids = await addPeople(h.ctx, c.id, n, { lists: [c.listId] });
    await h.ctx.db.execute(sql`update email_contacts set user_id = 'u' || substring(address from '[0-9]+'), tracking_choice = 'granted'`);
    return ids;
  };
  const send = async (more: object = {}): Promise<string> => {
    const { id } = await c.write({ content: { en: edition('News', 'See [the harbour](https://shop.example/one) and [the boats](https://shop.example/two)') }, ...more });
    const { recipients } = await c.ok('POST', `/sendings/${id}/preflight`, {});
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: recipients });
    await c.leave();
    // Long enough ago that a click is no machine's.
    await h.ctx.db.execute(sql`update email_messages set accepted_at = accepted_at - interval '1 hour', created_at = created_at - interval '1 hour'`);
    return id;
  };
  const click = async (n: number, nth = 0) => {
    const { html } = fake.accepted.findLast(({ to }) => to.address === `p${n}@example.com`)!;
    const path = [...new Set([...html!.matchAll(/https:\/\/inlet\.example\.com(\/e\/l\/[\w.-]+)/g)].map(([, one]) => one!))][nth]!;
    expect((await h.app.inject({ url: path, headers: BROWSER })).statusCode).toBe(302);
    await flushTracking(h.ctx);
  };
  /** The fifteen seconds a click rests. */
  const rest = () => h.ctx.db.execute(sql`update email_message_events set recorded_at = recorded_at - interval '20 seconds' where type = 'clicked'`).then(() => h.ctx.db.execute(sql`update email_databases set analytics_linked_at = analytics_linked_at - interval '20 seconds'`));
  const copy = () => new AnalyticsCopy(h.ctx).tick();
  const waiting = () => h.ctx.db.$count(emailMessageEvents, sql`copied_to_analytics = false`);
  type Row = { name: string; user_id: string; platform: string; category: string; event_id: string; params: Record<string, string>; credential_id: string; installation_kind: string };
  const there = async (key = usage.key): Promise<Row[]> => {
    const names = new Map((await h.ctx.db.select().from(analyticsEventNames)).map((row) => [Number(row.id), row.name]));
    const rows = await h.ctx.eventStore!.query<Row & { n: number }>(`SELECT event_name_id AS n, user_id, platform, category, toString(event_id) AS event_id, params, credential_id, toString(installation_kind) AS installation_kind FROM events WHERE database_key = {key:UInt32} ORDER BY effective_time, event_id`, { key });
    return rows.map(({ n, ...row }) => ({ ...row, name: names.get(n)! }));
  };
  const named = async (name: string) => (await there()).filter((row) => row.name === name);
  const product = async (name: string, userId: string, more: object = {}) => {
    const answer = await withKey(h.app, publishable, 'POST', `/v1/analytics-databases/${usage.id}/batch`, { sentAt: new Date().toISOString(), events: [{ eventId: randomUUID(), timestamp: new Date().toISOString(), name, userId, installationId: randomUUID(), platform: 'web', app: { version: '1.0.0' }, sdk: { name: 'inlet-sdk', version: '0.5.0' }, ...more }] });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
  };
  const withdraw = (contact: string) => contactTransaction(h.ctx, async (tx) => {
    const [held] = await tx.select().from(emailContacts).where(eq(emailContacts.id, contact)).for('update');
    await chooseTracking(tx, held!, 'refused', { source: 'public_page', actor: { userId: null, credentialId: null } });
  });
  const later = (hours: number) => Date.now() + hours * HOUR;
  /** Passes of the worker until every click that must go is gone. */
  const removed = async (hours = 21) => {
    for (let n = 0; n < 60 && (await h.ctx.db.$count(emailClickRemovals)) > 0; n += 1) {
      await forgetCopiedClicks(h.ctx, later(hours));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await h.ctx.db.$count(emailClickRemovals)).toBe(0);
  };

  describe('the link', () => {
    it('is read by all, and changed by a person who is an Admin of both, in one project', async () => {
      expect(await c.ok('GET', '/analytics-link')).toEqual({ linked: null });
      const refused = await c.byKey('PUT', '/analytics-link', { analyticsDatabaseId: usage.id });
      expect([refused.statusCode, errorCode(refused)]).toEqual([403, 'insufficient_scope']);
      const other = await analytics((await asAdmin(h, 'POST', '/v1/projects', { name: 'Other' })).json().id);
      const elsewhere = await c.ask('PUT', '/analytics-link', { analyticsDatabaseId: other.id });
      expect([elsewhere.statusCode, errorDetails(elsewhere)[0]!.path]).toEqual([400, 'analyticsDatabaseId']);
      expect((await c.ask('PUT', '/analytics-link', { analyticsDatabaseId: 'adb_none' })).statusCode).toBe(404);
      expect((await link()).linked).toMatchObject({ analyticsDatabaseId: usage.id, name: 'Usage', waiting: { events: 0, since: null }, refused: [] });
      expect((await c.ok('GET', '')).analyticsDatabaseId).toBe(usage.id);
      await link();
      const { activity } = await c.ok('GET', '/activity');
      expect(activity.filter(({ kind }: { kind: string }) => kind === 'analytics_linked')).toMatchObject([{ subjectId: usage.id, details: { before: null, after: usage.id } }]);
      expect((await c.byKey('GET', '/analytics-link')).statusCode).toBe(200);
      await link(null);
      expect(await panel()).toBeNull();
    });

    it('an Admin of one of the two cannot link', async () => {
      const invite = async (scope: string, cookie?: string) => {
        const { token } = (await asAdmin(h, 'POST', `${scope}/invitations`, { role: 'admin' })).json();
        const redeemed = await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, ...(cookie ? { headers: { cookie }, payload: {} } : { payload: { email: 'guest@inlet.test', password: 'a-long-enough-password' } }) });
        expect(redeemed.statusCode, redeemed.body).toBe(200);
      };
      await invite(c.base);
      const cookie = await signIn(h.app, 'guest@inlet.test', 'a-long-enough-password');
      const as = (method: 'PUT' | 'GET', body?: object) => h.app.inject({ method, url: `${c.base}/analytics-link`, headers: { cookie }, ...(body ? { payload: body } : {}) });
      expect((await as('PUT', { analyticsDatabaseId: usage.id })).statusCode).toBe(404);
      await link();
      // Whoever cannot open it is not told its name, and may take the link away.
      expect((await as('GET')).json().linked.name).toBeNull();
      expect((await as('PUT', { analyticsDatabaseId: null })).statusCode).toBe(200);
      await invite(`/v1/analytics-databases/${usage.id}`, cookie);
      expect((await as('PUT', { analyticsDatabaseId: usage.id })).statusCode).toBe(200);
    });
  });

  describe('the copy', () => {
    it('a click becomes one background event of the same user, once, however often it is copied', async () => {
      await people(2);
      await link();
      const id = await send();
      await click(1);
      await copy();
      expect((await there()).map(({ name }) => name)).toEqual(['email_sent', 'email_sent']);
      await rest();
      await copy();
      const [event] = await h.ctx.db.select().from(emailMessageEvents).where(eq(emailMessageEvents.type, 'clicked'));
      const expected = { user_id: 'u1', platform: 'server', category: 'email', event_id: event!.id, params: { sending: id, sendingKind: 'campaign', list: c.listId }, credential_id: c.id, installation_kind: 'server' };
      expect(await named('email_clicked')).toMatchObject([expected]);
      for (let n = 0; n < 3; n += 1) {
        await h.ctx.db.execute(sql`update email_message_events set copied_to_analytics = false where copied_to_analytics`);
        await copy();
      }
      expect(await named('email_clicked')).toMatchObject([expected]);
      expect([(await there()).length, await waiting()]).toEqual([3, 0]);
    });

    it('a funnel goes from `email_clicked` to a product event of the same user ID', async () => {
      await people(3);
      await link();
      await send();
      await click(1);
      await click(2);
      await rest();
      await copy();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await product('order_paid', 'u1');
      await product('order_paid', 'u3');
      const step = (event: string) => ({ event, filters: [] });
      const definition = { steps: [step('email_clicked'), step('order_paid')], mode: 'closed', window: { value: 7, unit: 'day' }, unit: 'user', filters: [], defaultRange: { preset: 'last7Days' }, defaultView: { kind: 'steps' } };
      const ran = await asAdmin(h, 'POST', `/v1/analytics-databases/${usage.id}/queries/funnel`, { definition });
      expect(ran.statusCode, ran.body).toBe(200);
      expect(ran.json()).toMatchObject({ entered: 2, conversion: 0.5 });
    });

    it('opens are not copied, nor clicks of a machine or in total, nor what is a test, of nobody, or of someone without a user ID', async () => {
      const [ada, bob, cleo, dan] = (await people(4)) as [string, string, string, string];
      await h.ctx.db.execute(sql`update email_contacts set user_id = null where id = ${bob}`);
      await link();
      const id = await send();
      const rows = (await h.ctx.db.execute<{ id: string; contact: string }>(sql`select id, contact_id as contact from email_messages where sending_id = ${id}`)).rows;
      const of = (contact: string) => rows.find((row) => row.contact === contact)!.id;
      await h.ctx.db.execute(sql`insert into email_message_events (email_database_id, message_id, type, copied_to_analytics, machine) values (${c.id}, ${of(ada)}, 'opened', false, false), (${c.id}, ${of(ada)}, 'clicked', false, true), (${c.id}, null, 'clicked', false, false)`);
      await h.ctx.db.execute(sql`update email_messages set on_test_connection = true where contact_id = ${cleo}`);
      await h.ctx.db.execute(sql`update email_messages set sending_kind = 'test' where contact_id = ${dan}`);
      await rest();
      await copy();
      expect((await there()).map(({ name, user_id: user }) => [name, user])).toEqual([['email_sent', 'u1']]);
      expect(await waiting()).toBe(0);
    });

    it('takes every outcome, under its name', async () => {
      await people(4);
      await link();
      const id = await send();
      const rows = (await h.ctx.db.execute<{ id: string; address: string }>(sql`select id, address from email_messages where sending_id = ${id} order by address`)).rows;
      await provider.happens(provider.event('delivered', rows[0]!.id), provider.event('bounced', rows[1]!.id, { bounceClass: 'hard', diagnostic: '550 5.1.1 No such user' }), provider.event('complained', rows[2]!.id));
      await press(h.app, await linkOf(h.ctx, await databaseRow(h.ctx, c.id), 'unsubscribe', 'p4@example.com', { listId: c.listId, sendingId: id, messageId: rows[3]!.id }), { 'List-Unsubscribe': 'One-Click' });
      await copy();
      const names = (user: string) => there().then((all) => all.filter((one) => one.user_id === user).map(({ name }) => name).toSorted());
      expect([await names('u1'), await names('u2'), await names('u3'), await names('u4')]).toEqual([
        ['email_delivered', 'email_sent'], ['email_bounced', 'email_sent'], ['email_complained', 'email_sent'], ['email_sent', 'email_unsubscribed'],
      ]);
    });

    it('begins with the link: what was before is not copied', async () => {
      await people(1);
      await send();
      await link();
      await copy();
      expect([await there(), await waiting()]).toEqual([[], 0]);
      await click(1);
      await rest();
      await copy();
      expect((await there()).map(({ name }) => name)).toEqual(['email_clicked']);
    });

    it('with the store stopped sending goes on, and the copy catches up', async () => {
      await people(3);
      await link();
      await proxy.cut();
      const id = await send();
      expect((await c.read(id)).state).toBe('sent');
      await provider.happens(provider.event('delivered', (await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages limit 1`)).rows[0]!.id));
      await copy();
      expect(await panel()).toMatchObject({ waiting: { events: 4 }, refused: [] });
      await proxy.open();
      await copy();
      expect([(await there()).length, await waiting()]).toEqual([4, 0]);
    });

    it('an answer that was lost is asked for again, and nothing is there twice', async () => {
      await people(3);
      await link();
      await send();
      const block = analyticsIngestTimings.failedKeyBlockMs;
      analyticsIngestTimings.failedKeyBlockMs = 50;
      try {
        const insert = vi.spyOn(h.ctx.eventStore!, 'insert');
        insert.mockImplementationOnce(async (...given) => {
          insert.mockRestore();
          await h.ctx.eventStore!.insert(...given);
          throw new Error('socket hang up');
        });
        await copy();
        expect(await waiting()).toBe(3);
        await new Promise((resolve) => setTimeout(resolve, 80));
        await copy();
      } finally {
        analyticsIngestTimings.failedKeyBlockMs = block;
      }
      expect([(await there()).length, await waiting()]).toEqual([3, 0]);
    });

    it('counts what is refused for good, and waits for what is not', async () => {
      await people(2);
      await link();
      await send();
      await h.ctx.db.execute(sql`update email_message_events set occurred_at = now() - interval '400 days' where id = (select id from email_message_events limit 1)`);
      await copy();
      expect((await panel()).refused).toMatchObject([{ code: 'event_too_old', events: 1 }]);
      await h.ctx.db.update(analyticsEventNames).set({ blocked: true });
      invalidateAnalyticsCatalog(usage.key);
      await h.ctx.db.execute(sql`update email_message_events set copied_to_analytics = false, occurred_at = now(), id = gen_random_uuid()`);
      await copy();
      expect((await panel()).refused).toMatchObject([{ code: 'event_blocked', events: 2 }, { code: 'event_too_old', events: 1 }]);
      // The hourly allowance of new names comes back.
      const { limits } = h.ctx.env;
      const [names, perHour] = [limits.analyticsEventNamesMax, limits.analyticsNewEventNamesPerHour];
      Object.assign(limits, { analyticsNewEventNamesPerHour: 0 });
      try {
        await provider.happens(provider.event('delivered', (await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages limit 1`)).rows[0]!.id));
        await copy();
        expect(await waiting()).toBe(1);
        Object.assign(limits, { analyticsNewEventNamesPerHour: perHour, analyticsEventNamesMax: 0 });
        await copy();
      } finally {
        Object.assign(limits, { analyticsNewEventNamesPerHour: perHour, analyticsEventNamesMax: names });
      }
      expect((await panel()).refused.map(({ code }: { code: string }) => code)).toEqual(['event_blocked', 'event_name_limit', 'event_too_old']);
      expect(await waiting()).toBe(0);
    });

    it('an erasure during the copy leaves nothing of the person, there or on its way', async () => {
      const [ada] = (await people(2)) as [string, string];
      await link();
      await send();
      // After who is written to was read, and before the time that the event store gives to what arrives.
      const real = h.ctx.eventStore!.query.bind(h.ctx.eventStore!);
      let erased: Promise<unknown> | undefined;
      vi.spyOn(h.ctx.eventStore!, 'query').mockImplementation(async (text, ...rest) => {
        if (text.includes('FROM installations') && !erased) {
          erased = asAdmin(h, 'POST', `/v1/projects/${c.projectId}/erasures`, { kind: 'user', id: 'u1', confirm: 'u1', databases: [c.id, usage.id] });
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return real(text, ...rest) as never;
      });
      await copyToAnalytics(h.ctx, c.id);
      vi.restoreAllMocks();
      const answer = (await erased) as Awaited<ReturnType<typeof asAdmin>>;
      expect(answer.statusCode, answer.body).toBeLessThan(300);
      expect(await h.ctx.db.$count(emailContacts, eq(emailContacts.id, ada))).toBe(0);
      await h.ctx.db.execute(sql`update email_message_events set copied_to_analytics = false`);
      await copy();
      for (let n = 0; n < 40 && (await named('email_sent')).length > 1; n += 1) {
        await runAnalyticsErasures(h.ctx);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect((await there()).map(({ user_id: user }) => user)).toEqual(['u2']);
    });
  });

  describe('while the event store does not answer', () => {
    /** The insert of a copy waits here, as in a store that hangs, until it is let go. */
    let letGo = (): void => undefined;
    const hanging = () => {
      const real = h.ctx.eventStore!.insert.bind(h.ctx.eventStore!);
      let [arrived, open] = [() => undefined as void, () => undefined as void];
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      const gate = new Promise<void>((resolve) => (open = resolve));
      vi.spyOn(h.ctx.eventStore!, 'insert').mockImplementation(async (table, rows, options) => {
        if (table === 'events_ingest' && rows[0]!.credential_id === c.id) {
          arrived();
          await gate;
        }
        return real(table, rows, options);
      });
      letGo = open;
      return { reached, open: () => (vi.restoreAllMocks(), open()) };
    };
    /** What is stored, and its answer lost. */
    const lost = () => {
      const real = h.ctx.eventStore!.insert.bind(h.ctx.eventStore!);
      vi.spyOn(h.ctx.eventStore!, 'insert').mockImplementationOnce(async (...given) => {
        await real(...given);
        throw new Error('socket hang up');
      });
    };
    const before = analyticsIngestTimings.failedKeyBlockMs;
    beforeEach(() => void (analyticsIngestTimings.failedKeyBlockMs = 30));
    afterEach(() => {
      letGo();
      analyticsIngestTimings.failedKeyBlockMs = before;
      vi.restoreAllMocks();
    });
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const atOnce = async (what: string, act: Promise<unknown>) => expect(await Promise.race([act.then(() => 'done'), pause(3_000).then(() => `${what} waits`)])).toBe('done');
    const erase = async (user: string) => {
      const answer = await asAdmin(h, 'POST', `/v1/projects/${c.projectId}/erasures`, { kind: 'user', id: user, confirm: user, databases: [c.id, usage.id] });
      expect(answer.statusCode, answer.body).toBe(200);
    };
    /** Passes of the worker until nothing is to be erased any more. */
    const erased = async () => {
      for (let n = 0; n < 60 && (await h.ctx.db.$count(analyticsPendingErasures, isNull(analyticsPendingErasures.deletedAt))) > 0; n += 1) {
        await runAnalyticsErasures(h.ctx);
        await pause(100);
      }
    };
    const users = async (name?: string) => [...new Set((await there()).filter((row) => name === undefined || row.name === name).map(({ user_id: user }) => user))].toSorted();

    it('a one-click POST, a withdrawal, a hard bounce and an erasure finish at once, and nothing of who left remains', async () => {
      const [, bob] = (await people(6)) as string[];
      await link();
      const id = await send();
      for (const n of [1, 2, 4]) await click(n);
      await rest();
      // Another is in the queue for everybody.
      const { id: next } = await c.write({ capExempt: true });
      await c.ok('POST', `/sendings/${next}/send`, { confirmRecipientCount: 6 });
      await drainSendings(h.ctx);
      const store = hanging();
      const copying = copy();
      await store.reached;
      const messageOf = async (address: string) => (await stagedOf(h.ctx, id)).find((one) => one.address === address)!.id;
      const leave = await linkOf(h.ctx, await databaseRow(h.ctx, c.id), 'unsubscribe', 'p1@example.com', { listId: c.listId, sendingId: id, messageId: await messageOf('p1@example.com') });
      await atOnce('the one-click POST', press(h.app, leave, { 'List-Unsubscribe': 'One-Click' }));
      await atOnce('the withdrawal', withdraw(bob!));
      await atOnce('the bounce', provider.happens(provider.event('bounced', await messageOf('p3@example.com'), { bounceClass: 'hard', diagnostic: '550 5.1.1 No such user' })));
      await atOnce('the complaint', provider.happens(provider.event('complained', await messageOf('p6@example.com'))));
      await atOnce('the erasure', erase('u4'));
      await atOnce('the queue', deliver(h.ctx));
      const left = await stagedOf(h.ctx, next);
      expect(left.filter(({ state }) => state === 'accepted').map(({ address }) => address).toSorted()).toEqual(['p2@example.com', 'p5@example.com']);
      expect(left.filter(({ state }) => state === 'skipped')).toHaveLength(4);
      store.open();
      await copying;
      await copy();
      await erased();
      await removed();
      expect(await users()).toEqual(['u1', 'u2', 'u3', 'u5', 'u6']);
      expect(await users('email_clicked')).toEqual(['u1']);
      expect([await waiting(), await h.ctx.db.$count(emailAnalyticsCopies)]).toEqual([0, 0]);
    }, 30_000);

    it('what the erased user ID sends to the product afterwards stays, and only what the copy brought goes', async () => {
      await people(2);
      await link();
      await send();
      const store = hanging();
      const copying = copy();
      await store.reached;
      await erase('u1');
      await product('order_paid', 'u1');
      store.open();
      await copying;
      expect(await h.ctx.db.$count(analyticsPendingErasures, isNull(analyticsPendingErasures.deletedAt))).toBe(2);
      // To every read at once, as after any erasure.
      const seen = await asAdmin(h, 'GET', `/v1/analytics-databases/${usage.id}/profiles/users/u1/events`);
      expect(seen.json().events.map(({ name }: { name: string }) => name)).toEqual(['order_paid']);
      await erased();
      const of = async (user: string) => (await there()).filter((row) => row.user_id === user).map(({ name }) => name);
      expect([await of('u1'), await of('u2')]).toEqual([['order_paid'], ['email_sent']]);
      // What is derived from them as well.
      await vi.waitFor(async () => expect(await h.ctx.eventStore!.query(`SELECT toString(uniqExact(event_name_id)) AS n FROM user_first WHERE database_key = {key:UInt32} AND user_id = 'u1' AND event_name_id != 0`, { key: usage.key })).toEqual([{ n: '1' }]), 10_000);
    }, 30_000);

    it('holds no connection of the pool while it asks', async () => {
      await people(1);
      await link();
      await send();
      const store = hanging();
      const copying = copy();
      await store.reached;
      const { rows } = await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`);
      store.open();
      await copying;
      expect(rows[0]!.n).toBe(0);
    });

    it('an answer that was lost is asked for again as it was, whatever became of the user ID, and nobody erased comes back', async () => {
      const [ada, bob] = (await people(3)) as string[];
      await link();
      await send();
      lost();
      await copy();
      expect([await waiting(), await h.ctx.db.$count(emailAnalyticsCopies)]).toEqual([3, 3]);
      await erase('u1');
      await c.ok('PATCH', `/contacts/${bob}`, { userId: 'somebody' });
      await pause(50);
      await copy();
      await erased();
      expect((await there()).map(({ user_id: user }) => user).toSorted()).toEqual(['u2', 'u3']);
      expect(ada).toBeDefined();
      // What was sent for the erased may still arrive, and is looked for once more when it no longer can.
      expect(await h.ctx.db.$count(emailAnalyticsCopies)).toBe(1);
      await h.ctx.db.execute(sql`update email_analytics_copies set asked_at = now() - interval '1 hour'`);
      await copy();
      expect([await h.ctx.db.$count(emailAnalyticsCopies), await h.ctx.db.$count(analyticsPendingErasures, isNull(analyticsPendingErasures.deletedAt))]).toEqual([0, 1]);
    }, 30_000);

    it('a removal of clicks outlives the batch that was on its way, of one person or of the link', async () => {
      const [ada] = (await people(2)) as string[];
      await link();
      await send();
      for (const n of [1, 2]) await click(n);
      await rest();
      const store = hanging();
      const copying = copy();
      await store.reached;
      await withdraw(ada!);
      await link(null);
      // Nothing is there yet, at a first look and past every waiting time.
      await forgetCopiedClicks(h.ctx, later(0));
      await forgetCopiedClicks(h.ctx, later(21));
      expect(await h.ctx.db.$count(emailClickRemovals)).toBeGreaterThan(0);
      store.open();
      await copying;
      expect((await named('email_clicked')).length).toBe(2);
      await removed();
      expect(await named('email_clicked')).toEqual([]);
      expect(await h.ctx.db.$count(emailAnalyticsCopies)).toBe(0);
    }, 30_000);

    it('nor is it over at the first look, when an insert that was given up may still land', async () => {
      await people(1);
      await link();
      await send();
      await click(1);
      await rest();
      const real = h.ctx.eventStore!.insert.bind(h.ctx.eventStore!);
      let land = async (): Promise<void> => undefined;
      vi.spyOn(h.ctx.eventStore!, 'insert').mockImplementationOnce(async (...given) => {
        land = () => real(...given);
        throw new Error('Timeout error.');
      });
      await copy();
      vi.restoreAllMocks();
      await link(null);
      await copy();
      await forgetCopiedClicks(h.ctx, later(0));
      expect(await h.ctx.db.$count(emailClickRemovals)).toBe(1);
      await land();
      expect((await named('email_clicked')).length).toBe(1);
      await removed(1);
      expect(await named('email_clicked')).toEqual([]);
    });

    it('stopped in the middle of a copy, sending goes on, and the copy catches up', async () => {
      await people(3);
      await link();
      const id = await send();
      const real = h.ctx.eventStore!.insert.bind(h.ctx.eventStore!);
      vi.spyOn(h.ctx.eventStore!, 'insert').mockImplementationOnce(async (...given) => {
        await proxy.cut();
        return real(...given);
      });
      await copy();
      const second = await send({ capExempt: true });
      expect((await c.read(second)).state).toBe('sent');
      await provider.happens(...(await stagedOf(h.ctx, id)).map((one) => provider.event('delivered', one.id)));
      expect(await waiting()).toBe(9);
      await proxy.open();
      await pause(50);
      for (let n = 0; n < 3; n += 1) await copy();
      expect([(await there()).length, await waiting(), await h.ctx.db.$count(emailAnalyticsCopies)]).toEqual([9, 0, 0]);
    });

    it.each([['a fault of its own', () => new Error('Code: 47. Unknown column')], ['no answer', () => new ApiError('analytics_unavailable', 'It does not answer.')]])('a removal is begun for each analytics database, whatever another one is stuck on: %s', async (_, failure) => {
      await people(1);
      await link();
      await send();
      await click(1);
      await rest();
      await copy();
      const broken = await analytics(c.projectId, 'Broken');
      await h.ctx.db.execute(sql`insert into analytics_event_names (database_key, name) values (${broken.key}, 'email_clicked')`);
      await h.ctx.db.execute(sql`insert into email_click_removals (email_database_id, analytics_database_key) values ('eml_x', ${broken.key})`);
      const real = h.ctx.eventStore!.query.bind(h.ctx.eventStore!);
      vi.spyOn(h.ctx.eventStore!, 'query').mockImplementation(async (text, params, ...more) => {
        if (Object.values(params ?? {}).includes(broken.key)) throw failure();
        return real(text, params, ...more) as never;
      });
      await forgetCopiedClicks(h.ctx, later(1));
      await link(null);
      for (let n = 0; n < 30 && (await h.ctx.db.$count(emailClickRemovals)) > 1; n += 1) {
        await forgetCopiedClicks(h.ctx, later(1));
        await pause(100);
      }
      expect(await named('email_clicked')).toEqual([]);
      expect(await h.ctx.db.select({ key: emailClickRemovals.analyticsDatabaseKey }).from(emailClickRemovals)).toEqual([{ key: broken.key }]);
      // It answers again.
      vi.restoreAllMocks();
      await forgetCopiedClicks(h.ctx, later(1));
    }, 30_000);

    it('is said once by the pass that deletes clicks, and one analytics database that fails stops no other', async () => {
      await people(1);
      await link();
      await send();
      await click(1);
      await rest();
      await copy();
      const other = await analytics(c.projectId, 'Broken');
      await h.ctx.db.execute(sql`insert into email_click_removals (email_database_id, analytics_database_key) values ('eml_x', ${other.key})`);
      await h.ctx.db.execute(sql`insert into analytics_event_names (database_key, name) values (${other.key}, 'email_clicked')`);
      await link(null);
      const [warn, error] = [vi.spyOn(h.ctx.log, 'warn'), vi.spyOn(h.ctx.log, 'error')];
      await proxy.cut();
      for (let n = 0; n < 3; n += 1) await forgetCopiedClicks(h.ctx, later(1));
      expect([warn.mock.calls.length, error.mock.calls.length]).toEqual([1, 0]);
      await proxy.open();
      const real = h.ctx.eventStore!.query.bind(h.ctx.eventStore!);
      vi.spyOn(h.ctx.eventStore!, 'query').mockImplementation(async (text, params, ...rest) => {
        if (Object.values(params ?? {}).includes(other.key)) throw new Error('Code: 47. Unknown column');
        return real(text, params, ...rest) as never;
      });
      for (let n = 0; n < 60 && (await h.ctx.db.$count(emailClickRemovals)) > 1; n += 1) {
        await forgetCopiedClicks(h.ctx, later(1));
        await pause(100);
      }
      expect(await h.ctx.db.select({ key: emailClickRemovals.analyticsDatabaseKey }).from(emailClickRemovals)).toEqual([{ key: other.key }]);
      expect(await named('email_clicked')).toEqual([]);
    }, 30_000);
  });

  it('`email_sent` from an SDK is refused in a linked database and accepted in another', async () => {
    expect(await product('email_sent', 'u1')).toMatchObject({ accepted: 1, rejected: [] });
    await link();
    expect(await product('email_clicked', 'u1')).toMatchObject({ accepted: 0, rejected: [{ index: 0, code: 'invalid_event', field: 'name' }] });
    expect(await product('email_opened', 'u1')).toMatchObject({ accepted: 1 });
    await link(null);
    expect(await product('email_clicked', 'u1')).toMatchObject({ accepted: 1 });
  });

  describe('clicks that must go', () => {
    const firsts = async () => Number((await h.ctx.eventStore!.query<{ n: string }>(`SELECT uniqExact(user_id) AS n FROM user_first WHERE database_key = {key:UInt32} AND event_name_id IN {ids:Array(UInt32)}`, { key: usage.key, ids: (await h.ctx.db.select().from(analyticsEventNames).where(eq(analyticsEventNames.name, 'email_clicked'))).map(({ id }) => Number(id)) }))[0]!.n);

    it('a withdrawal deletes the clicks of that user within a day', async () => {
      const [ada] = (await people(3)) as [string, string, string];
      await link();
      await send();
      for (const n of [1, 2]) await click(n);
      await rest();
      await copy();
      // On its way when they withdraw.
      expect([(await named('email_clicked')).length, await firsts()]).toEqual([2, 2]);
      await withdraw(ada);
      await forgetCopiedClicks(h.ctx, later(19));
      expect((await named('email_clicked')).length).toBe(2);
      await removed();
      expect((await named('email_clicked')).map(({ user_id: user }) => user)).toEqual(['u2']);
      expect((await named('email_sent')).length).toBe(3);
      await vi.waitFor(async () => expect(await firsts()).toBe(1), 10_000);
    });

    it('one that arrives after the withdrawal goes too, and one made after another agreement stays', async () => {
      const [ada] = (await people(1)) as [string];
      await link();
      await send();
      await click(1);
      await rest();
      const [kept] = await h.ctx.db.select().from(emailMessageEvents).where(eq(emailMessageEvents.type, 'clicked'));
      await withdraw(ada);
      // As a copy that had read it before.
      await h.ctx.db.insert(emailMessageEvents).values(kept!);
      await copy();
      expect((await named('email_clicked')).length).toBe(1);
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
      await h.ctx.db.insert(emailMessageEvents).values({ ...kept!, id: randomUUID(), occurredAt: new Date() });
      await copy();
      expect((await named('email_clicked')).length).toBe(2);
      await removed();
      const left = await named('email_clicked');
      expect(left.map(({ event_id: event }) => event)).not.toContain(kept!.id);
      expect(left).toHaveLength(1);
      await vi.waitFor(async () => expect(await firsts()).toBe(1), 10_000);
    });

    it('removing or changing the link deletes the copied clicks, and those of another email database stay', async () => {
      await people(3);
      await link();
      const id = await send();
      await click(1);
      await rest();
      await copy();
      await h.ctx.eventStore!.command(`INSERT INTO events_ingest SELECT * REPLACE ('eml_other' AS credential_id, generateUUIDv4() AS event_id), false AS is_replay, 'none' AS session_event FROM (SELECT * FROM events WHERE credential_id = {id:String})`, { id: c.id });
      await click(2);
      await provider.happens(provider.event('delivered', (await stagedOf(h.ctx, id)).find(({ address }) => address === 'p3@example.com')!.id));
      const another = await analytics(c.projectId, 'Another');
      await link(another.id);
      // What waited was for the first.
      await copy();
      expect([await waiting(), await there(another.key)]).toEqual([2, []]);
      await removed(1);
      expect((await named('email_clicked')).map(({ credential_id: from }) => from)).toEqual(['eml_other']);
      expect(await waiting()).toBe(0);
    });

    it('a user ID that is given up takes its clicks along', async () => {
      const [ada] = (await people(1)) as [string];
      await link();
      await send();
      await click(1);
      await rest();
      await copy();
      await c.ok('PATCH', `/contacts/${ada}`, { userId: 'somebody' });
      await removed();
      expect(await named('email_clicked')).toEqual([]);
    });
  });

  describe('goals on what people did in the product', () => {
    const PAID = { source: 'analytics', event: 'order_paid', windowHours: 24 };
    const DAY = 24 * HOUR;
    const refresh = () => refreshProductGoals(h.ctx);
    const travel = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
    afterEach(() => void vi.useRealTimers());
    const launch = async (more: object = {}) => {
      const { id } = await c.write({ goal: PAID, ...more });
      const { recipients } = await c.ok('POST', `/sendings/${id}/preflight`, {});
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: recipients });
      await c.leave();
      return id;
    };
    const goalOf = async (id: string) => (await c.read(id)).goal;
    const did = (userId: string, at = Date.now(), params: object = {}) => product('order_paid', userId, { timestamp: new Date(at).toISOString(), params });
    /** What both readings must be, from the events of the test alone. */
    const agrees = async (id: string, events: { user: string; at: number }[]) => {
      const users = new Map((await h.ctx.db.select().from(emailContacts)).map((row) => [row.id, row.userId]));
      const first = (contact: string | null, start: Date | null) => {
        const counting = events.filter(({ user, at }) => start !== null && user === users.get(contact ?? '') && at > start.getTime() && at <= start.getTime() + DAY).map(({ at }) => at);
        return counting.length === 0 ? null : new Date(Math.min(...counting));
      };
      for (const message of await stagedOf(h.ctx, id)) expect(message.goalReachedAt, `message of ${message.address}`).toEqual(first(message.contactId, message.acceptedAt));
      for (const person of await audienceOf(h.ctx, id)) expect(person.goalReachedAt, `place ${person.place}`).toEqual(first(person.contactId, person.startedAt));
      const { counted, truth } = await countersAndTruth(h.ctx, c.id);
      expect(counted).toEqual(truth);
    };

    it('a goal on a product event is found by user ID, and people without one are counted apart', async () => {
      const ids = await people(5);
      await h.ctx.db.execute(sql`update email_contacts set user_id = null where id in (${ids[3]}, ${ids[4]})`);
      await link();
      const id = await launch();
      await c.heard(id);
      travel(HOUR);
      await did('u1');
      await did('u2', Date.now() - 2 * DAY);
      await did('nobody');
      // An account opened afterwards may be the effect of the message: it enters neither side.
      await h.ctx.db.execute(sql`update email_contacts set user_id = 'u4' where id = ${ids[3]}`);
      await did('u4');
      expect(await goalOf(id)).toMatchObject({ reached: 0, delivered: 3, withoutUserId: 2, refreshedAt: null, note: null });
      await refresh();
      expect(await goalOf(id)).toMatchObject({ reached: 1, delivered: 3, share: 1 / 3, withoutUserId: 2, final: false, note: null });
      expect((await goalOf(id)).refreshedAt).not.toBeNull();
      expect((await goalOf(id)).medianMinutes).toBeCloseTo(60, 0);
      expect((await c.read(id)).waves[0].figures.goalReached).toBe(1);
    });

    it('both readings are the first event that counts after each start, however late and often they are told', async () => {
      await people(260);
      await link();
      const id = await launch({ holdoutPercent: 40, plan: { steps: [{ people: 60 }, { rest: true }], release: 'by_hand', everyMinutes: 60 } });
      const released = async (n: number, wave: number) => (await c.ok('POST', `/sendings/${id}/release`, { people: n, wave, confirmRecipientCount: n }), await c.leave());
      await released(60, 1);
      const began = Date.now();
      travel(6 * HOUR);
      const left = 260 - 104 - 60;
      await released(left, 2);
      const told: { user: string; at: number }[] = [];
      let seed = 11;
      const chance = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
      travel(2 * DAY);
      for (let round = 0; round < 3; round += 1) {
        const batch = Array.from({ length: 90 }, () => ({ user: `u${1 + chance(260)}`, at: began - HOUR + chance(33 * 60) * 60_000 + 7 }));
        told.push(...batch);
        const events = batch.map(({ user, at }) => ({ eventId: randomUUID(), timestamp: new Date(at).toISOString(), name: 'order_paid', userId: user, installationId: randomUUID(), platform: 'web', app: { version: '1' }, sdk: { name: 'x', version: '1' } }));
        expect((await withKey(h.app, publishable, 'POST', `/v1/analytics-databases/${usage.id}/batch`, { sentAt: new Date().toISOString(), events })).json()).toMatchObject({ accepted: 90 });
        await h.ctx.db.execute(sql`update email_sendings set goal_refreshed_at = null`);
        await refresh();
        await agrees(id, told);
      }
      const { comparison } = await goalOf(id);
      expect([comparison.treated.of, comparison.heldOut.of]).toEqual([156, 104]);
      const rows = await audienceOf(h.ctx, id);
      expect(comparison.heldOut.count).toBe(rows.filter(({ heldOut, goalReachedAt }) => heldOut && goalReachedAt).length);
      expect(comparison.heldOut.count).toBeGreaterThan(5);
    }, 60_000);

    it.each([
      [{ key: 'total', operator: 'greater', value: 50 }, ['u1']],
      [{ key: 'plan', operator: 'equals', value: 'PRO' }, ['u1']],
      [{ key: 'plan', operator: 'not_equals', value: 'pro' }, ['u2', 'u3']],
      [{ key: 'gift', operator: 'equals', value: true }, ['u2']],
    ])('its parameter %j is compared as that of a custom event', async (param, reached) => {
      await people(3);
      await link();
      const id = await launch({ goal: { ...PAID, param } });
      travel(HOUR);
      await did('u1', undefined, { total: 60, plan: 'Pro', gift: false });
      await did('u2', undefined, { total: 50, plan: 'free', gift: true });
      await did('u3', undefined, {});
      await refresh();
      expect((await stagedOf(h.ctx, id)).filter(({ goalReachedAt }) => goalReachedAt).map(({ address }) => address!.replace(/^p(\d).*/, 'u$1')).toSorted()).toEqual(reached);
    });

    it('is read each hour, and with the event store away stays open and says that it waits', async () => {
      await people(2);
      await link();
      const id = await launch();
      travel(HOUR);
      await refresh();
      const { refreshedAt } = await goalOf(id);
      // What a change of the link would end, for whoever is about to make it.
      expect((await panel()).openGoals).toMatchObject([{ id, kind: 'campaign' }]);
      await did('u1');
      await refresh();
      expect(await goalOf(id)).toMatchObject({ reached: 0, refreshedAt });
      await proxy.cut();
      travel(3 * DAY);
      await refresh();
      await freezeGoals(h.ctx);
      const waits = await goalOf(id);
      expect(waits).toMatchObject({ reached: 0, final: false, refreshedAt });
      expect(waits.note).toMatch(/does not answer/);
      await proxy.open();
      await refresh();
      expect(await goalOf(id)).toMatchObject({ reached: 1, final: false, note: null });
      await freezeGoals(h.ctx);
      expect(await goalOf(id)).toMatchObject({ reached: 1, final: true, note: null });
      expect((await panel()).openGoals).toEqual([]);
    });

    it('without the link it is not sent, and one whose link goes keeps its figures and says that it can go no further', async () => {
      await people(2);
      const { id: early } = await c.write({ goal: PAID });
      const refused = await c.act(early, 'send', { confirmRecipientCount: 2 });
      expect([refused.statusCode, errorDetails(refused)[0]!.path]).toEqual([400, 'goal']);
      await link();
      const id = await launch();
      travel(HOUR);
      await did('u1');
      await refresh();
      await link(null);
      expect((await goalOf(id)).note).toMatch(/not linked any more/);
      // Linked again is another link: nothing says what was missed.
      await link();
      travel(2 * HOUR);
      await did('u2');
      await refresh();
      const stopped = await goalOf(id);
      expect(stopped).toMatchObject({ reached: 1, final: true });
      expect(stopped.note).toMatch(/not linked any more/);
      expect((await stagedOf(h.ctx, id)).filter(({ goalReachedAt }) => goalReachedAt)).toHaveLength(1);
    });

    it('a rule by such a goal decides once the figures were read after its hour, and waits visibly until then', async () => {
      await people(200);
      await link();
      const id = await launch({ test: { what: 'subject', b: { subjects: { en: 'Other' } }, sharePercent: 60, splitPercent: 50, choose: { by: 'goal', afterHours: 2 } } });
      await c.heard(id);
      const versions = (await stagedOf(h.ctx, id)).filter(({ variant }) => variant);
      travel(HOUR);
      await refresh();
      await Promise.all(versions.filter(({ variant }, i) => variant === 'b' && i % 10 > 1).map(({ address }) => did(address!.replace(/^p(\d+)@.*/, 'u$1'))));
      await proxy.cut();
      travel(90 * 60_000);
      await refresh();
      await c.leave();
      const waits = (await c.read(id)).test;
      expect(waits).toMatchObject({ winner: null, waiting: true });
      expect(waits.note).toMatch(/waits for the figures of the goal/);
      await proxy.open();
      await refresh();
      await c.leave();
      const { test } = await c.read(id);
      expect(test).toMatchObject({ winner: 'b', winnerBy: 'rule' });
      expect(test.goal.a.of + test.goal.b.of).toBe(120);
    }, 30_000);

    it('a rule whose link is gone says that a person must choose', async () => {
      await people(200);
      await link();
      const id = await launch({ test: { what: 'subject', b: { subjects: { en: 'Other' } }, sharePercent: 60, splitPercent: 50, choose: { by: 'goal', afterHours: 2 } } });
      await c.heard(id);
      const says = async () => (await c.read(id)).test;
      expect((await says()).note).toBeNull();
      await link(null);
      for (const act of [async () => undefined, () => refresh(), async () => void travel(3 * HOUR)]) {
        await act();
        expect((await says()).note).toMatch(/A person must choose/);
      }
      expect(await says()).toMatchObject({ waiting: true, winner: null, decidesAt: null });
      await c.leave();
      expect((await says()).winner).toBeNull();
      await c.ok('POST', `/sendings/${id}/choose-variant`, { winner: 'b' });
      expect((await says()).note).toBeNull();
    }, 30_000);

    it('takes one slot of the analytics queries, and never the one kept for people', async () => {
      await people(1);
      await link();
      const id = await launch();
      travel(HOUR);
      await did('u1');
      const free = await Promise.all(['a', 'b'].map((key) => querySlots.acquire({ id: `credential:${key}`, user: false }, 'query')));
      const reading = refresh();
      await vi.waitFor(() => expect(querySlots.waiting).toBe(1));
      (await querySlots.acquire({ id: 'user:somebody', user: true }, 'query'))();
      expect((await goalOf(id)).reached).toBe(0);
      for (const release of free) release();
      await reading;
      expect((await goalOf(id)).reached).toBe(1);
      expect(querySlots.inUse).toBe(0);
    });
  });
});
