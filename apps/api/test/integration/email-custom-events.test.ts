import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { asAdmin, createProject, createCredential, errorCode, errorDetails, withKey } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addPeople } from '../setup/sendings.js';

/** What a backend reports of a contact (EM-630, EM-631). */
describe('custom events', () => {
  let h: Harness;
  let c: Campaigns;
  let ada: string;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    h.ctx.now = () => Date.now();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    installFakeProvider();
    c = await campaigns(h);
    [ada] = (await addPeople(h.ctx, c.id, 2, { lists: [c.listId] })) as [string];
  });
  afterEach(() => void vi.useRealTimers());

  const DAY = 86_400_000;
  const report = (event: object) => c.byKey('POST', '/events', { contact: { contactId: ada }, name: 'order_paid', ...event });
  const stored = async () => (await h.ctx.db.execute<{ event: string; contact: string; name: string; params: object; at: string }>(sql`select event_id as event, contact_id as contact, name, params, occurred_at::text as at from email_custom_events order by recorded_at, event_id`)).rows;
  const names = async () => (await c.ok('GET', '/event-names')).events;
  const count = async (rule: object) => {
    const answer = await c.ask('POST', '/segments/preview', { definition: { groups: [{ rules: [{ field: 'event', ...rule }] }] } });
    return answer.statusCode === 200 ? answer.json().contacts.map(({ address }: { address: string }) => address).toSorted() : errorDetails(answer);
  };

  it('one event ID twice is one event, and the first stands', async () => {
    const first = await report({ eventId: 'order-7', params: { total: 12 } });
    expect([first.statusCode, first.json()]).toEqual([202, { eventId: 'order-7', repeated: false }]);
    expect((await report({ eventId: 'order-7', params: { total: 12 } })).json()).toEqual({ eventId: 'order-7', repeated: true });
    // Other data, another person, or nobody: nothing of it is read, and nobody is created.
    expect((await report({ eventId: 'order-7', name: 'order_lost', contact: { address: 'new@example.com' }, createContact: true })).json()).toEqual({ eventId: 'order-7', repeated: true });
    // However old it is said to be: it was recorded.
    const old = await report({ eventId: 'order-7', occurredAt: '2020-01-01T00:00:00Z' });
    expect([old.statusCode, old.json()]).toEqual([202, { eventId: 'order-7', repeated: true }]);
    expect(await stored()).toMatchObject([{ event: 'order-7', contact: ada, name: 'order_paid', params: { total: 12 } }]);
    expect((await c.ok('POST', '/contacts/search', {})).total).toBe(2);
    expect((await names()).map(({ name }: { name: string }) => name)).toEqual(['order_paid']);

    const made = (await report({})).json();
    expect(made).toEqual({ eventId: expect.stringMatching(/^[0-9a-f-]{36}$/), repeated: false });
    // Asked at once by a caller that lost patience.
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => report({ eventId: 'order-8', contact: { address: `racer${i}@example.com` }, createContact: true })));
    expect(answers.map(({ statusCode }) => statusCode)).toEqual(answers.map(() => 202));
    expect(answers.filter((one) => !one.json().repeated)).toHaveLength(1);
    expect((await stored()).filter(({ event }) => event === 'order-8')).toHaveLength(1);
    expect((await c.ok('POST', '/contacts/search', {})).total).toBe(3);
  });

  it('an event for nobody is contact_not_found, and creates one only when asked, on no list', async () => {
    for (const contact of [{ address: 'new@example.com' }, { userId: 'u-9' }, { contactId: 'ctc_none' }]) {
      const refused = await report({ contact });
      expect([refused.statusCode, errorCode(refused)]).toEqual([404, 'contact_not_found']);
    }
    expect([await stored(), await names()]).toEqual([[], []]);
    const nobody = await report({ contact: { userId: 'u-9' }, createContact: true });
    expect([nobody.statusCode, errorCode(nobody)]).toEqual([400, 'validation_failed']);

    expect((await report({ contact: { address: 'New@Example.com' }, createContact: true })).statusCode).toBe(202);
    const made = await c.ok('POST', '/contacts/find', { address: 'new@example.com' });
    expect(made).toMatchObject({ address: 'New@example.com', source: 'key', subscriptions: [], consent: [] });
    expect((await report({ contact: { address: 'new@example.com' }, createContact: true })).statusCode).toBe(202);
    expect((await stored()).map(({ contact }) => contact)).toEqual([made.id, made.id]);
    expect((await h.ctx.db.execute(sql`select 1 from email_messages`)).rows).toEqual([]);
    // Another email database's contact is nobody here.
    const other = (await asAdmin(h, 'POST', `/v1/projects/${c.projectId}/email-databases`, { name: 'Other' })).json().id;
    expect(errorCode(await asAdmin(h, 'POST', `/v1/email-databases/${other}/events`, { contact: { contactId: ada }, name: 'order_paid' }))).toBe('contact_not_found');
  });

  it.each([
    [{ name: 'Order' }, 'name'], [{ name: 'order paid' }, 'name'], [{ name: '9_lives' }, 'name'], [{ name: 'a'.repeat(65) }, 'name'], [{ name: 'email_opened' }, 'name'], [{ name: 'inlet_order' }, 'name'],
    [{ params: Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`p${i}`, i])) }, 'params'], [{ params: { a: { b: 1 } } }, 'params.a'], [{ params: { a: null } }, 'params.a'], [{ params: { a: 'x'.repeat(501) } }, 'params.a'], [{ params: { 'a b': 1 } }, 'params.a b'],
    [{ eventId: '' }, 'eventId'], [{ eventId: 'x'.repeat(257) }, 'eventId'], [{ occurredAt: 'yesterday' }, 'occurredAt'], [{ contact: { address: 'a@example.com', userId: 'x' } }, 'contact'],
    [{ occurredAt: new Date(Date.now() + 3_600_000).toISOString() }, 'occurredAt'], [{ occurredAt: '2020-01-01T00:00:00Z' }, 'occurredAt'],
  ])('refuses %j by its name', async (event, path) => {
    const refused = await report(event);
    expect([refused.statusCode, errorDetails(refused)[0]!.path]).toEqual([400, path]);
    expect(await stored()).toEqual([]);
  });

  it('takes 25 parameters, and a clock a little ahead, which is now', async () => {
    const params = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, i % 3 === 0 ? 'x' : i % 3 === 1 ? i : true]));
    const before = Date.now();
    expect((await report({ params, occurredAt: new Date(before + 120_000).toISOString() })).statusCode).toBe(202);
    const [event] = await stored();
    expect(event!.params).toEqual(params);
    expect(Date.parse(event!.at)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(event!.at)).toBeGreaterThanOrEqual(before);
  });

  it('lists the names with their parameters and last use, 500 at most', async () => {
    await report({ params: { plan: 'pro', seats: 3 } });
    await report({ params: { seats: 'three' } });
    expect(await names()).toEqual([{ name: 'order_paid', params: { plan: ['string'], seats: ['number', 'string'] }, firstUsedAt: expect.any(String), lastUsedAt: expect.any(String) }]);
    const { lastUsedAt } = (await names())[0];
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    await report({});
    expect(Date.parse((await names())[0].lastUsedAt)).toBeGreaterThan(Date.parse(lastUsedAt) + DAY / 2);
    // Keys made of data do not grow the list for ever; the events keep them.
    for (let i = 0; i < 6; i += 1) await report({ name: 'odd', params: Object.fromEntries(Array.from({ length: 25 }, (_, n) => [`k${i}_${n}`, 1])) });
    expect(Object.keys((await names())[0].params)).toHaveLength(100);

    await h.ctx.db.execute(sql`insert into email_event_names (email_database_id, name) select ${c.id}, 'n' || i from generate_series(1, 498) i`);
    const refused = await report({ name: 'one_more' });
    expect([refused.statusCode, errorCode(refused)]).toEqual([409, 'email_limit_reached']);
    expect((await report({ name: 'n7' })).statusCode).toBe(202);
    expect((await names()).length).toBe(500);
  });

  it('is a key’s or a signed-in Creator’s, as fast as messages, and does not use up their rate', async () => {
    const limited = await createHarness({ INLET_ENCRYPTION_KEY: '', INLET_CLICKHOUSE_URL: '', INLET_DISABLE_RATE_LIMITS: 'false', INLET_LIMIT_EMAIL_SEND_PER_KEY_MINUTE: '10' });
    try {
      forgetSendRates();
      const project = await createProject(limited, 'Shop');
      const { id } = (await asAdmin(limited, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json();
      await asAdmin(limited, 'POST', `/v1/email-databases/${id}/contacts`, { address: 'ada@example.com' });
      const [secret, publishable] = [await createCredential(limited, project, 'secret'), await createCredential(limited, project, 'publishable')];
      const post = (key: string, path: string, body: object) => withKey(limited.app, key, 'POST', `/v1/email-databases/${id}${path}`, body);
      const event = { contact: { address: 'ada@example.com' }, name: 'order_paid' };
      expect((await post(publishable.secret, '/events', event)).statusCode).toBeGreaterThanOrEqual(401);
      const answers = [];
      for (let i = 0; i < 11; i += 1) answers.push(await post(secret.secret, '/events', event));
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([...Array.from({ length: 10 }, () => 202), 429]);
      expect([errorCode(answers[10]!), Number(answers[10]!.headers['retry-after']) > 0]).toEqual(['rate_limit_exceeded', true]);
      const mail = await post(secret.secret, '/messages', { to: 'ada@example.com', content: { en: { format: 'text', subject: 'Hello', preheader: '', text: 'Hello' } } });
      expect(mail.statusCode, mail.body).toBe(202);
    } finally {
      await limited.close();
    }
  });

  it('events leave after their months, and with their contact', async () => {
    await report({ eventId: 'old' });
    await report({ eventId: 'new' });
    await h.ctx.db.execute(sql`update email_custom_events set recorded_at = now() - interval '13 months' - interval '1 hour' where event_id = 'old'`);
    await h.ctx.db.execute(sql`update email_custom_events set recorded_at = now() - interval '13 months' + interval '1 day' where event_id = 'new'`);
    await runEmailRetention(h.ctx);
    expect((await stored()).map(({ event }) => event)).toEqual(['new']);
    await c.ok('PATCH', '', { retention: { customEventMonths: 6 } });
    await runEmailRetention(h.ctx);
    expect(await stored()).toEqual([]);
    expect((await names()).map(({ name }: { name: string }) => name)).toEqual(['order_paid']);
    expect(errorCode(await c.ask('PATCH', '', { retention: { customEventMonths: 61 } }))).toBe('setting_out_of_bounds');
    expect((await c.ok('GET', '')).retention.customEventMonths).toBe(6);

    await report({ eventId: 'hers' });
    await report({ eventId: 'his', contact: { address: 'p2@example.com' } });
    await c.ok('DELETE', `/contacts/${ada}`);
    expect((await stored()).map(({ event }) => event)).toEqual(['his']);
  });

  it('one that arrives as its contact is deleted leaves nothing behind', async () => {
    const people = await addPeople(h.ctx, c.id, 12, { prefix: 'gone' });
    const answers = await Promise.all(people.flatMap((contactId) => [report({ contact: { contactId } }), report({ contact: { contactId } }), c.ask('DELETE', `/contacts/${contactId}`)]));
    expect(answers.every(({ statusCode }) => [200, 202, 404].includes(statusCode))).toBe(true);
    expect(await stored()).toEqual([]);
  });

  it('is on the timeline of the contact, and in what is exported of them', async () => {
    await report({ eventId: 'order-1', params: { total: 12 }, occurredAt: new Date(Date.now() - DAY).toISOString() });
    await report({ eventId: 'order-2' });
    const { timeline } = await c.ok('GET', `/contacts/${ada}/timeline`);
    expect(timeline.filter(({ kind }: { kind: string }) => kind === 'custom_event').map(({ details }: { details: object }) => details)).toEqual([{ eventId: 'order-2', name: 'order_paid', params: {} }, { eventId: 'order-1', name: 'order_paid', params: { total: 12 } }]);
    const paged = await c.ok('GET', `/contacts/${ada}/timeline?limit=1`);
    expect((await c.ok('GET', `/contacts/${ada}/timeline?limit=1&cursor=${encodeURIComponent(paged.nextCursor)}`)).timeline[0].details.eventId).toBe('order-1');
    // More than a page of the export.
    await h.ctx.db.execute(sql`insert into email_custom_events (email_database_id, event_id, contact_id, name, occurred_at) select ${c.id}, 'bulk-' || i, ${ada}, 'seen', now() - interval '2 days' from generate_series(1, 1500) i`);
    const { customEvents } = await c.ok('GET', `/contacts/${ada}/export`);
    expect(customEvents).toHaveLength(1_502);
    expect(customEvents.at(-1)).toEqual({ eventId: 'order-2', name: 'order_paid', params: {}, occurredAt: expect.any(String) });
    expect(new Set(customEvents.map(({ eventId }: { eventId: string }) => eventId)).size).toBe(1_502);
  });

  it('a segment of those who did, so many times, and of those who did not', async () => {
    const past = (days: number) => new Date(Date.now() - days * DAY).toISOString();
    await report({ occurredAt: past(1) });
    await report({ occurredAt: past(20) });
    await report({ contact: { address: 'p2@example.com' }, occurredAt: past(40) });
    await report({ contact: { address: 'p2@example.com' }, name: 'refund', occurredAt: past(2) });
    const [p1, p2] = ['p1@example.com', 'p2@example.com'];
    const paid = { name: 'order_paid' };
    expect(await count({ ...paid, operator: 'performed', days: 30 })).toEqual([p1]);
    expect(await count({ ...paid, operator: 'not_performed', days: 30 })).toEqual([p2]);
    expect(await count({ ...paid, operator: 'performed', days: 60 })).toEqual([p1, p2]);
    expect(await count({ ...paid, operator: 'performed', days: 30, times: 2 })).toEqual([p1]);
    expect(await count({ ...paid, operator: 'performed', days: 10, times: 2 })).toEqual([]);
    expect(await count({ ...paid, operator: 'not_performed', days: 60, times: 2 })).toEqual([p2]);
    // Nothing that would hold for everybody by mistake (EM-063).
    for (const [rule, path] of [[{ name: 'order_payed', operator: 'not_performed', days: 30 }, 'name'], [{ ...paid, operator: 'not_performed' }, 'days'], [{ ...paid, operator: 'performed', days: 30, times: 0 }, 'times'], [{ ...paid, operator: 'did', days: 30 }, 'operator'], [{ ...paid, operator: 'performed', days: 394 }, 'days'], [{ name: 'Order', operator: 'performed', days: 3 }, 'name'], [{ operator: 'performed', days: 3 }, 'name']] as const) {
      expect(await count(rule), JSON.stringify(rule)).toMatchObject([{ path: `groups.0.rules.0.${path}`, code: 'segment_invalid' }]);
    }
    const kept = await c.ok('POST', '/segments', { name: 'Paid', definition: { groups: [{ rules: [{ field: 'event', ...paid, operator: 'performed', days: 30 }] }] } });
    expect(kept.definition.groups[0].rules).toEqual([{ field: 'event', ...paid, operator: 'performed', days: 30, times: 1 }]);
    const { id } = await c.write({ audience: { segmentId: kept.id } });
    expect((await c.ok('POST', `/campaigns/${id}/audience`, {})).recipients).toBe(1);
  });
});
