import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailMessages, emailWarmups } from '../../src/db/schema.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { rollWarmups } from '../../src/services/email/warmups.js';
import { asAdmin, createCredential, createProject, withKey } from '../setup/api.js';
import { ADMIN_EMAIL, ADMIN_PASSWORD, TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { connectFake, deliver, marketingVersion, stageBulk } from '../setup/mail.js';

/**
 * Warm-up plans (Email Delivery EM-265 to EM-268, B.2), over days that go by with the clock of the process: the marketing rows are
 * staged as Release 11 will stage them.
 */

const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };

describe('warm-up', () => {
  let h: Harness;
  let id: string;
  let project: string;
  let fake: FakeProvider;
  let connectionId: string;
  let senderId: string;
  let domainId: string;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    h.ctx.now = () => Date.now();
  });
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });
  const at = async (moment: string) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(moment) });
    h.cookie = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
  };
  beforeEach(async () => {
    vi.useRealTimers();
    await h.reset();
    fake = installFakeProvider();
    // The day before, so that the day of the plan is the only thing that a clock change can disturb.
    await at('2026-03-20T08:00:00Z');
    project = await createProject(h, 'Shop');
    const made = await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour', timezone: 'Europe/Paris' });
    expect(made.statusCode, made.body).toBe(201);
    id = made.json().id;
    ({ connectionId, senderId } = await connectFake(h.ctx, id));
    domainId = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_domains`)).rows[0]!.id;
  });

  const call = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const start = async (body: object = {}) => {
    const answer = await call('POST', '/warmups', { domainId, firstVolume: 10, targetVolume: 40, days: 5, ...body });
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json();
  };
  /** `n` marketing messages, due long ago, in an order of their own. */
  const stage = async (n: number, options: Parameters<typeof stageBulk>[5] = {}) => {
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId, options.stream === 'service' ? 'service' : 'marketing'), n, options);
    await h.ctx.db.execute(sql`update email_messages set not_before = '2026-03-20T00:00:00Z' where state = 'queued' and not_before > '2026-03-20T00:00:00Z'`);
  };
  const receipt = async (to: string) => expect((await call('POST', '/messages', { to, content: TEXT })).statusCode).toBe(202);
  /** The places of the marketing messages that left since the last call, in the order they left. */
  let seen = 0;
  const left = () => {
    const now = fake.accepted.slice(seen).map(({ to }) => to.address);
    seen = fake.accepted.length;
    return now;
  };
  beforeEach(() => void (seen = 0));
  const plan = async () => (await call('GET', '/warmups')).json().warmups[0];
  const places = (from: number, to: number, prefix = 'p') => Array.from({ length: to - from + 1 }, (_, k) => `${prefix}${from + k}@example.com`);

  it.each([['a message a call', {}], ['batches of a hundred', BATCHES_WITH_KEYS]])('sends each day its volume and no more, in order, across a clock change, and receipts always (%s)', async (_, capabilities) => {
    fake.use(capabilities);
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...fake.capabilities })}::jsonb where id = ${connectionId}`);
    // The clocks of Paris go forward in the night of the third day.
    await at('2026-03-27T22:30:00Z');
    const { volumes } = await start();
    expect(volumes).toEqual([10, 10, 20, 30, 40]);
    // A receipt takes a place of the day.
    await receipt('ada@example.com');
    await deliver(h.ctx);
    expect(left()).toEqual(['ada@example.com']);
    await stage(100);
    expect(await plan()).toMatchObject({ day: 1, today: { date: '2026-03-27', volume: 10, sent: 1, left: 9 }, waiting: 100, finishesOn: '2026-03-31', sendings: [{ sendingKind: 'campaign', sendingId: 'cmp_1', waiting: 100, finishesOn: '2026-03-31' }] });
    await deliver(h.ctx);
    expect(left()).toEqual(places(1, 9));
    // And leaves when there is none.
    await receipt('bob@example.com');
    await deliver(h.ctx);
    expect(left()).toEqual(['bob@example.com']);
    expect(await plan()).toMatchObject({ day: 1, today: { sent: 11, left: 0, over: true }, waiting: 91 });
    // What its page says it waits for: the next day, which begins at midnight in Paris.
    const waiting = (await call('POST', '/messages/search', { state: 'queued', limit: 1 })).json().messages[0];
    expect(waiting.waitingFor).toEqual({ reason: 'warmup', until: '2026-03-27T23:00:00.000Z' });

    await at('2026-03-27T22:59:59Z');
    await deliver(h.ctx);
    expect(left()).toEqual([]);
    await at('2026-03-27T23:00:00Z');
    await deliver(h.ctx);
    expect(left()).toEqual(places(10, 19));
    // The day of the change begins at 23:00 in UTC, and the next, 23 hours later, at 22:00.
    await at('2026-03-28T22:59:00Z');
    await deliver(h.ctx);
    expect(left()).toEqual([]);
    await at('2026-03-28T23:00:00Z');
    await deliver(h.ctx);
    expect(left()).toEqual(places(20, 39));
    await at('2026-03-29T21:59:59Z');
    await deliver(h.ctx);
    expect(left()).toEqual([]);
    await at('2026-03-29T22:00:00Z');
    await deliver(h.ctx);
    expect(left()).toEqual(places(40, 69));
    expect(await plan()).toMatchObject({ day: 4, waiting: 31, finishesOn: '2026-03-31' });
    await at('2026-03-31T08:00:00Z');
    await deliver(h.ctx);
    expect(left()).toEqual(places(70, 100));
    // Its last day done, it is over, and nothing is held any more.
    await stage(60, { prefix: 'q', sendingId: 'cmp_2' });
    await deliver(h.ctx);
    expect(left()).toEqual(places(1, 9, 'q'));
    await at('2026-04-01T08:00:00Z');
    await rollWarmups(h.ctx);
    expect(await plan()).toMatchObject({ state: 'ended', today: null, waiting: 0, finishesOn: null });
    await deliver(h.ctx);
    expect(left()).toEqual(places(10, 60, 'q'));
    expect((await call('GET', '/activity')).json().activity.map(({ kind, actor }: any) => [kind, actor?.kind ?? null]).slice(0, 2)).toEqual([['warmup_ended', null], ['warmup_started', 'user']]);
    const states = await h.ctx.db.execute(sql`select 1 from email_messages where state <> 'accepted'`);
    expect(states.rows).toEqual([]);
  });

  it('repeats a day of which less than half was sent, whose limits were passed, or while it is paused', async () => {
    await at('2026-04-06T08:00:00Z');
    await start({ firstVolume: 100, targetVolume: 400 });
    const next = async (day: string, sent: number) => {
      await h.ctx.db.execute(sql`update email_warmups set day_sent = ${sent}`);
      await at(`2026-04-${day}T08:00:00Z`);
      await rollWarmups(h.ctx);
      const { day: now, today } = await plan();
      return [now, today.sent, today.date];
    };
    expect(await next('07', 49)).toEqual([1, 0, '2026-04-07']);
    expect(await next('08', 50)).toEqual([2, 0, '2026-04-08']);
    // Three days on which nobody looked are one day of the plan.
    expect(await next('11', 150)).toEqual([3, 0, '2026-04-11']);
    // Eleven of five hundred bounced: above two per cent, of that domain.
    const bounced = (domain: string) => sql`insert into email_counters (email_database_id, sending_id, dimension, value, day, stream, sending_kind, accepted, delivered, bounced_hard) values (${id}, 'x', 'sender_domain', ${domain}, '2026-04-11', 'transactional', 'transactional', 500, 480, 11)`;
    await h.ctx.db.execute(bounced('mail.example.com'));
    expect((await next('12', 300))[0]).toBe(3);
    await h.ctx.db.execute(sql`delete from email_counters`);
    await h.ctx.db.execute(bounced('other.example.com'));
    expect((await next('13', 300))[0]).toBe(4);
    const { id: warmup } = await plan();
    expect((await call('PATCH', `/warmups/${warmup}`, { state: 'paused' })).json()).toMatchObject({ state: 'paused', day: 4 });
    expect((await next('14', 400))[0]).toBe(4);
    // Paused, it still holds.
    await stage(3);
    await h.ctx.db.execute(sql`update email_warmups set day_sent = volumes[day] - 1`);
    await deliver(h.ctx);
    expect(left()).toEqual(places(1, 1));
    expect((await call('PATCH', `/warmups/${warmup}`, { state: 'running' })).json().state).toBe('running');
    expect((await next('15', 400))[0]).toBe(5);
  });

  it('advances, only warns and ends when a person says so, and lets a key do no more than hold (7.2)', async () => {
    await start({ firstVolume: 10, targetVolume: 100 });
    const again = await call('POST', '/warmups', { domainId, firstVolume: 10, targetVolume: 20, days: 5 });
    expect([again.statusCode, again.json().error.code]).toEqual([409, 'sending_state_conflict']);
    await stage(200);
    await deliver(h.ctx);
    expect(left()).toHaveLength(10);
    const { id: warmup, volumes } = await plan();
    const { secret } = await createCredential(h, project, 'secret');
    const byKey = async (body: unknown) => {
      const answer = await withKey(h.app, secret, 'PATCH', `/v1/email-databases/${id}/warmups/${warmup}`, body);
      return answer.statusCode === 200 ? 200 : answer.json().error.code;
    };
    expect([await byKey({ state: 'ended' }), await byKey({ advisory: true }), await byKey({ day: 2 }), await byKey({ day: 2 }), await byKey({ day: 4 }), await byKey({ state: 'paused' }), await byKey({ state: 'running' }), await byKey({})])
      .toEqual(['insufficient_scope', 'insufficient_scope', 200, 200, 'sending_state_conflict', 200, 200, 'validation_failed']);
    // What left today counts in the volume it was moved to.
    await deliver(h.ctx);
    expect(left()).toHaveLength(volumes[1] - 10);
    expect((await call('PATCH', `/warmups/${warmup}`, { advisory: true })).json()).toMatchObject({ advisory: true, waiting: 0, finishesOn: null });
    await deliver(h.ctx);
    expect(left()).toHaveLength(200 - volumes[1]);
    expect(await plan()).toMatchObject({ today: { sent: 200, over: true } });
    expect((await call('PATCH', `/warmups/${warmup}`, { state: 'ended' })).json()).toMatchObject({ state: 'ended', endedAt: expect.any(String) });
    expect((await call('PATCH', `/warmups/${warmup}`, { day: 3 })).statusCode).toBe(409);
    // Another may follow, and a key may start it.
    expect((await withKey(h.app, secret, 'POST', `/v1/email-databases/${id}/warmups`, { domainId, firstVolume: 50, targetVolume: 5_000, days: 14 })).json().volumes).toEqual([50, 70, 100, 140, 200, 300, 400, 600, 850, 1_200, 1_700, 2_500, 3_500, 5_000]);
    const kinds = (await call('GET', '/activity')).json().activity.map(({ kind, actor }: any) => `${kind} ${actor.kind}`);
    expect(kinds).toEqual(['warmup_started key', 'warmup_ended user', 'warmup_changed user', 'warmup_changed key', 'warmup_changed key', 'warmup_changed key', 'warmup_started user']);
    for (const body of [{ firstVolume: 9 }, { days: 4 }, { days: 46 }, { firstVolume: 50, targetVolume: 40 }, { domainId: 'edm_none' }]) {
      expect((await call('POST', '/warmups', { domainId, firstVolume: 10, targetVolume: 40, days: 5, ...body })).statusCode, JSON.stringify(body)).toBe('domainId' in body ? 404 : 400);
    }
  });

  it('shares a day among the sendings of its domain, oldest first, and with no other domain, connection or email database', async () => {
    await start({ firstVolume: 30, targetVolume: 60 });
    await stage(25, { prefix: 'a', sendingId: 'cmp_a' });
    await stage(25, { prefix: 'b', sendingId: 'cmp_b' });
    await h.ctx.db.execute(sql`update email_messages set not_before = '2026-03-19T00:00:00Z' where sending_id = 'cmp_a'`);
    // The same domain in another email database is another account's: neither holds the other.
    const mine = id;
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Other', timezone: 'Europe/Paris' })).json().id;
    ({ senderId } = await connectFake(h.ctx, id));
    await stage(40, { prefix: 'o', sendingId: 'cmp_o' });
    id = mine;
    expect((await plan()).sendings).toEqual([{ sendingKind: 'campaign', sendingId: 'cmp_a', waiting: 25, finishesOn: '2026-03-20' }, { sendingKind: 'campaign', sendingId: 'cmp_b', waiting: 25, finishesOn: '2026-03-21' }]);
    await deliver(h.ctx);
    const gone = left();
    expect([gone.filter((one) => one.startsWith('a')).length, gone.filter((one) => one.startsWith('b')).length, gone.filter((one) => one.startsWith('o')).length]).toEqual([25, 5, 40]);
    expect(await plan()).toMatchObject({ today: { sent: 30, left: 0 }, waiting: 20 });
    // Moved on by a person at the very moment the day changes by itself: once.
    await at('2026-03-20T23:00:00Z');
    const { id: warmup } = await plan();
    const [moved] = await Promise.all([call('PATCH', `/warmups/${warmup}`, { day: 2 }), rollWarmups(h.ctx)]);
    expect([moved.statusCode, moved.json().day, moved.json().today]).toEqual([200, 2, { date: '2026-03-21', volume: 40, sent: 0, left: 40, over: false }]);
  });

  it('counts the receipts of a usual day in when the last message leaves', async () => {
    await start({ firstVolume: 100, targetVolume: 100 });
    await stage(150);
    expect(await plan()).toMatchObject({ transactionalPerDay: 0, waiting: 150, finishesOn: '2026-03-21' });
    // Seventy a day for a week, and of another domain and today, which are not theirs to count.
    await h.ctx.db.execute(sql`insert into email_counters (email_database_id, dimension, value, day, stream, sending_kind, accepted)
      select ${id}, 'sender_domain', v.domain, v.day, 'transactional', 'transactional', 70 from (select 'mail.example.com' as domain, '2026-03-20'::date - k as day from generate_series(0, 7) k union all select 'other.example.com', '2026-03-19'::date) v`);
    expect(await plan()).toMatchObject({ transactionalPerDay: 70, waiting: 150, finishesOn: '2026-03-22', sendings: [{ finishesOn: '2026-03-22' }] });
    await h.ctx.db.execute(sql`update email_counters set accepted = 700`);
    expect(await plan()).toMatchObject({ transactionalPerDay: 700, finishesOn: '2026-03-25' });
    const { id: warmup } = await plan();
    expect((await call('PATCH', `/warmups/${warmup}`, { state: 'paused' })).json()).toMatchObject({ finishesOn: null, waiting: 150, sendings: [{ finishesOn: null }] });
  });

  it('takes nothing of the day for what the provider did not take, and lets service messages go first', async () => {
    vi.useRealTimers();
    h.cookie = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
    await start();
    await stage(20);
    await stage(4, { stream: 'service', prefix: 's', sendingId: 'cmp_s' });
    fake.answer = ({ messages }) => every(messages, { outcome: 'retry', afterMs: 1_000, diagnostic: 'Slow down' });
    await deliver(h.ctx);
    const [row] = await h.ctx.db.select().from(emailWarmups);
    expect(row!.daySent).toBe(0);
    fake.answer = () => undefined;
    await h.ctx.db.execute(sql`update email_messages set not_before = '2026-03-20T00:00:00Z', attempts = 0, first_attempt_at = null where state = 'queued'`);
    await new Delivery(h.ctx).drain();
    const gone = await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.state, 'accepted'));
    expect([gone.filter(({ stream }) => stream === 'service').length, gone.filter(({ stream }) => stream === 'marketing').length]).toEqual([4, 6]);
    expect((await plan()).sendings).toMatchObject([{ sendingId: 'cmp_1', waiting: 14 }]);
    expect((await plan()).today).toMatchObject({ sent: 10, left: 0 });
  });

  it('looks again less often at messages that are all held back, and at once when a receipt comes or what holds them ends', async () => {
    vi.useRealTimers();
    h.cookie = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
    await stage(5);
    await h.ctx.db.execute(sql`update email_domains set bulk_paused_at = now()`);
    // As slow as beside some hundred thousand of them.
    const inside = Delivery.prototype as unknown as { claim: (view: unknown, lane: string, wanted: number) => Promise<unknown> };
    const real = inside.claim;
    const lanes: string[] = [];
    const slow = vi.spyOn(inside, 'claim').mockImplementation(async function (this: unknown, view, lane, wanted) {
      lanes.push(lane);
      if (lane === 'bulk') await new Promise((resolve) => setTimeout(resolve, 500));
      return real.call(this, view, lane, wanted);
    });
    try {
      const delivery = new Delivery(h.ctx);
      for (let n = 0; n < 5; n += 1) await delivery.drain();
      expect(lanes).toEqual(['bulk']);
      await receipt('ada@example.com');
      await delivery.drain();
      expect([left(), lanes.filter((lane) => lane === 'bulk').length]).toEqual([['ada@example.com'], 1]);
      await h.ctx.db.execute(sql`update email_domains set bulk_paused_at = null`);
      await delivery.drain();
      expect(left()).toEqual(places(1, 5));
    } finally {
      slow.mockRestore();
    }
  });
});
