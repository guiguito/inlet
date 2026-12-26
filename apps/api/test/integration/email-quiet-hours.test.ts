import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { WAVE_PLANS } from '@inlet/shared/email';
import { emailActivity, emailContacts, emailMessages } from '../../src/db/schema.js';
import { quietEnds } from '../../src/services/email/cap.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { errorCode } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, FAKE_CAPABILITIES, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { databaseRow, deliver, messagesOf } from '../setup/mail.js';
import { addPeople, stagedOf, startedSending } from '../setup/sendings.js';

/** Quiet hours (EM-621, EM-623): a marketing message waits for the morning of whoever it is for, and is never dropped. */
describe('quiet hours', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    h.ctx.now = () => Date.now();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
  });
  afterEach(() => void vi.useRealTimers());

  const HOUR = 3_600_000;
  /** That time of tomorrow in UTC: PostgreSQL's clock is not moved, and what waits until then is not due. */
  const day = new Date(Date.now() + 24 * HOUR).toISOString().slice(0, 10);
  const tomorrow = (time: string) => new Date(`${day}T${time}Z`);
  const clock = (at: Date | number) => vi.useFakeTimers({ toFake: ['Date'], now: at });
  /** The clock at `at`, for PostgreSQL too: what waited until then is due. */
  const wake = async (at: Date) => {
    clock(at);
    await h.ctx.db.execute(sql`update email_messages set not_before = now() where state = 'queued' and not_before <= ${at.toISOString()}::timestamptz`);
  };
  const quiet = (from = '22:00', until = '08:00') => c.ok('PATCH', '/limits', { quietHours: { from, to: until } });
  const people = async (n: number, prefix: string, timezone: string | null) => {
    const ids = await addPeople(h.ctx, c.id, n, { prefix, lists: [c.listId] });
    for (const id of ids) await h.ctx.db.update(emailContacts).set({ timezone }).where(eq(emailContacts.id, id));
    return ids;
  };
  const send = async (confirmRecipientCount: number, more: object = {}): Promise<string> => {
    const { id } = await c.write(more);
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount });
    await c.leave();
    return id;
  };
  const to = () => fake.accepted.map(({ to: { address } }) => address).toSorted();
  const log = async (id: string) => (await c.ok('POST', '/messages/search', { sendingId: id })).messages as { to: string; state: string; reason: string | null; waitingFor: { reason: string; until: string } | null }[];

  it('Paris at once and Tokyo at 8:00', async () => {
    await people(1, 'paris', 'Europe/Paris');
    await people(1, 'tokyo', 'Asia/Tokyo');
    // The database's own, New York, when the contact has none.
    await people(1, 'nobody', null);
    await c.ok('PATCH', '', { timezone: 'America/New_York' });
    await quiet();
    clock(tomorrow('14:00:00'));
    const id = await send(3);
    expect(to()).toEqual(['nobody1@example.com', 'paris1@example.com']);
    const morning = tomorrow('23:00:00');
    expect((await log(id)).find((message) => message.to.startsWith('tokyo'))).toMatchObject({ state: 'queued', reason: null, waitingFor: { reason: 'quiet_hours', until: morning.toISOString() } });
    // Its page says how many sleep, and until when (EM-621).
    expect((await c.read(id)).waits).toEqual([{ for: 'quiet_hours', connection: null, domain: null, people: 1, until: morning.toISOString(), expectedEnd: morning.toISOString() }]);
    // It is not over while somebody waits for the morning.
    expect((await c.read(id)).state).toBe('sending');
    await wake(new Date(morning.getTime() - 1_000));
    await c.leave();
    expect(to()).toHaveLength(2);
    await wake(morning);
    await c.leave();
    expect(to()).toEqual(['nobody1@example.com', 'paris1@example.com', 'tokyo1@example.com']);
    expect((await c.read(id)).state).toBe('sent');
    const [late] = (await stagedOf(h.ctx, id)).filter(({ address }) => address!.startsWith('tokyo'));
    expect(late).toMatchObject({ state: 'accepted', attempts: 1, waitReason: null });
  });

  it('a wave is handed over while some wait for the morning', async () => {
    await people(4, 'paris', 'Europe/Paris');
    await people(4, 'tokyo', 'Asia/Tokyo');
    await quiet();
    clock(tomorrow('14:00:00'));
    const id = await send(8, { plan: { steps: [{ people: 7 }, { rest: true }], everyMinutes: 60 } });
    expect(to().length).toBeGreaterThanOrEqual(3);
    const { waves, nextWave } = await c.read(id);
    expect(waves).toMatchObject([{ people: 7, handedOverAt: expect.any(String) as string }]);
    expect(nextWave.at).toBe(new Date(Date.parse(waves[0].handedOverAt as string) + HOUR).toISOString());
    await c.heard(id);
    clock(tomorrow('15:01:00'));
    await c.leave();
    expect((await c.read(id)).waves).toHaveLength(2);
    expect(to()).toEqual([1, 2, 3, 4].map((n) => `paris${n}@example.com`));
    await wake(tomorrow('23:00:00'));
    await c.leave();
    expect(to()).toHaveLength(8);
    expect((await c.read(id)).state).toBe('sent');
  });

  describe('a plan that goes on by itself, begun in the night (EM-262, EM-612)', () => {
    const wavesOf = async (id: string) => ((await c.read(id)).waves as { people: number }[]).map((wave) => wave.people);
    const asleep = async (n: number) => {
      await c.ok('PATCH', '', { timezone: 'Asia/Tokyo' });
      await addPeople(h.ctx, c.id, n, { lists: [c.listId] });
      await quiet();
      clock(tomorrow('13:30:00'));
    };

    it.each([
      ['the default plan', 100, { plan: WAVE_PLANS[0] }, [5, 15, 30, 50]],
      ['the first tenth', 2_001, {}, [500, 1_501]],
    ])('%s: with everybody asleep the first wave leaves in the morning, and the next only after news', async (_, n, more, sizes) => {
      await asleep(n);
      const id = await send(n, more);
      for (const time of ['14:30:00', '18:00:00', '22:30:00']) {
        clock(tomorrow(time));
        await c.leave();
        expect([await wavesOf(id), to().length], time).toEqual([[sizes[0]], 0]);
      }
      await wake(tomorrow('23:00:00'));
      await c.leave();
      expect([await wavesOf(id), to().length]).toEqual([[sizes[0]], sizes[0]]);
      let left = sizes[0]!;
      let now = tomorrow('23:00:00').getTime();
      for (const size of sizes.slice(1)) {
        await c.heard(id);
        clock((now += 4 * HOUR + 60_000));
        await c.leave();
        expect(to()).toHaveLength((left += size));
      }
      expect((await c.read(id)).state).toBe('sent');
    }, 60_000);

    it('the interval counts from the last of a wave to leave, and not from the evening it was handed over in', async () => {
      await asleep(100);
      const id = await send(100, { plan: WAVE_PLANS[0] });
      const evening = Date.parse((await c.read(id)).nextWave.at as string);
      expect(evening).toBe(tomorrow('17:30:00').getTime());
      await wake(tomorrow('23:00:00'));
      await c.leave();
      await c.heard(id);
      // The four hours since the evening have long passed.
      for (const time of ['23:05:00', '23:59:00']) {
        clock(tomorrow(time));
        await c.leave();
        expect([await wavesOf(id), (await c.read(id)).nextWave.at]).toEqual([[5], new Date(tomorrow('23:00:00').getTime() + 4 * HOUR).toISOString()]);
      }
      clock(tomorrow('23:00:00').getTime() + 4 * HOUR + 1_000);
      await c.leave();
      expect([await wavesOf(id), to().length]).toEqual([[5, 15], 20]);
    });

    it('with one person awake, their news is enough, and it ends in the morning', async () => {
      await asleep(20);
      const { id } = await c.write({ plan: WAVE_PLANS[2] });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 20 });
      await drainSendings(h.ctx);
      await h.ctx.db.execute(sql`update email_contacts set timezone = 'Europe/Paris' where id = (select contact_id from email_audience where sending_id = ${id} and place = 1)`);
      await c.leave();
      expect([await wavesOf(id), to().length]).toEqual([[4], 1]);
      await c.heard(id);
      clock(tomorrow('17:31:00'));
      await c.leave();
      expect([await wavesOf(id), to().length]).toEqual([[4, 16], 1]);
      await wake(tomorrow('23:00:00'));
      await c.leave();
      expect([to().length, (await c.read(id)).state]).toEqual([20, 'sent']);
    });
  });

  it('a night that begins between the claim and the attempt holds the message', async () => {
    await people(1, 'utc', 'UTC');
    await quiet();
    const { id } = await c.write();
    clock(tomorrow('21:59:59'));
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 1 });
    await drainSendings(h.ctx);
    await h.ctx.db.execute(sql`update email_messages set state = 'sending', lease_expires_at = now() - interval '1 second' where sending_id = ${id}`);
    clock(tomorrow('22:00:00'));
    await c.leave();
    expect(to()).toEqual([]);
    expect(await log(id)).toMatchObject([{ waitingFor: { reason: 'quiet_hours', until: new Date(tomorrow('08:00:00').getTime() + 24 * HOUR).toISOString() } }]);
  });

  it('the cap skips and the night delays: neither is silent', async () => {
    const [capped] = await people(1, 'capped', 'Asia/Tokyo');
    await quiet();
    await c.ok('PATCH', '/limits', { frequencyCap: { messages: 1, days: 7 } });
    clock(tomorrow('10:00:00'));
    await send(1);
    await people(1, 'night', 'Asia/Tokyo');
    await people(1, 'day', 'Europe/Paris');
    clock(tomorrow('14:00:00'));
    const id = await send(2);
    const said = Object.fromEntries((await log(id)).map(({ to: address, state, reason, waitingFor }) => [address, [state, reason ?? waitingFor?.reason ?? null]]));
    // Over the cap ends it, at once and in the night too: the first of the two is what its page says.
    expect(said).toEqual({ 'capped1@example.com': ['skipped', 'frequency_cap'], 'night1@example.com': ['queued', 'quiet_hours'], 'day1@example.com': ['accepted', null] });
    expect((await c.read(id)).waves).toMatchObject([{ figures: { accepted: 1, skippedFrequencyCap: 1 } }]);
    expect(await h.ctx.db.$count(emailMessages, and(eq(emailMessages.contactId, capped!), eq(emailMessages.sendingId, id)))).toBe(1);
  });

  it('in the morning it is judged again: the cap may have been reached in the night', async () => {
    await people(1, 'tokyo', 'Asia/Tokyo');
    await quiet();
    await c.ok('PATCH', '/limits', { frequencyCap: { messages: 1, days: 7 } });
    clock(tomorrow('14:00:00'));
    const [one, two] = [await send(1), await send(1)];
    await wake(tomorrow('23:00:00'));
    await c.leave();
    expect(to()).toHaveLength(1);
    expect((await Promise.all([one, two].map(log))).flat().map(({ state }) => state).toSorted()).toEqual(['accepted', 'skipped']);
  });

  it('one that waits for the morning takes the place of nobody: another to the same person leaves meanwhile', async () => {
    const [id] = await people(1, 'tokyo', 'Asia/Tokyo');
    await quiet();
    await c.ok('PATCH', '/limits', { frequencyCap: { messages: 1, days: 7 } });
    await h.ctx.db.execute(sql`insert into email_newsletters (id, email_database_id, list_id, name, slug, timezone, default_language, frequency_cap) values ('nwl_1', ${c.id}, ${c.listId}, 'Notes', 'notes', 'UTC', 'en', true)`);
    clock(tomorrow('14:00:00'));
    const { id: campaign } = await c.write();
    await c.ok('POST', `/sendings/${campaign}/send`, { confirmRecipientCount: 1 });
    await startedSending(h.ctx, c.id, { listId: c.listId, senderId: c.senderId }, { id: 'iss_1', kind: 'issue', newsletterId: 'nwl_1', slug: 'one', confirmedCount: 1 });
    await drainSendings(h.ctx);
    // Both in one claim, the campaign first.
    await h.ctx.db.execute(sql`update email_messages set not_before = now() - (case sending_id when 'iss_1' then 1 else 2 end) * interval '1 second' where contact_id = ${id}`);
    await deliver(h.ctx);
    expect([(await log(campaign))[0]!.waitingFor?.reason, (await log('iss_1'))[0]!.state]).toEqual(['quiet_hours', 'accepted']);
    await wake(tomorrow('23:00:00'));
    await c.leave();
    expect(await log(campaign)).toMatchObject([{ state: 'skipped', reason: 'frequency_cap' }]);
  });

  it('service, transactional, confirmations and tests leave in the night, and an issue unless its newsletter chose otherwise', async () => {
    const [id] = await people(1, 'p', 'UTC');
    await quiet();
    clock(tomorrow('23:00:00'));
    const service = await c.write({ stream: 'service', listId: null });
    await c.ok('POST', `/sendings/${service.id}/send`, { confirmRecipientCount: 1, promotesNothing: true });
    const { id: other } = await c.ok('POST', '/lists', { name: 'Other', key: 'other', doubleOptIn: true });
    expect((await c.ok('POST', '/contacts', { address: 'p1@example.com', subscriptions: [{ list: other }] })).subscriptions).toContainEqual(expect.objectContaining({ state: 'pending' }));
    await c.act(service.id, 'test', { to: ['p1@example.com'] });
    await c.ok('POST', '/messages', { to: 'p1@example.com', content: { en: { format: 'html', subject: 'Receipt', html: '<p>Paid</p>', text: 'Paid' } } });
    await wake(tomorrow('23:00:00'));
    await c.leave();
    expect((await messagesOf(h.ctx, c.id)).map(({ sendingKind, state }) => `${sendingKind} ${state}`).toSorted()).toEqual(['campaign accepted', 'confirmation accepted', 'test accepted', 'transactional accepted']);

    for (const [n, chose] of [[1, false], [2, true]] as const) {
      const [list] = (await h.ctx.db.execute<{ id: string }>(sql`insert into email_lists (id, email_database_id, key, name) values (${newId('emailList')}, ${c.id}, ${`l${n}`}, 'L') returning id`)).rows;
      await h.ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) values (${id}, ${list!.id}, 'subscribed', 'user')`);
      await h.ctx.db.execute(sql`insert into email_newsletters (id, email_database_id, list_id, name, slug, timezone, default_language, quiet_hours) values (${`nwl_${n}`}, ${c.id}, ${list!.id}, 'Notes', ${`notes-${n}`}, 'UTC', 'en', ${chose})`);
      await startedSending(h.ctx, c.id, { listId: list!.id, senderId: c.senderId }, { id: `iss_${n}`, kind: 'issue', newsletterId: `nwl_${n}`, slug: `s${n}`, confirmedCount: 1 });
    }
    await c.leave();
    expect((await log('iss_1')).map(({ state }) => state)).toEqual(['accepted']);
    expect((await log('iss_2')).map(({ waitingFor }) => waitingFor?.reason)).toEqual(['quiet_hours']);
  });

  it('is asked of each kind: a welcome message waits, being marketing (EM-623)', async () => {
    const [contactId] = await people(1, 'p', 'UTC');
    await quiet();
    const asked = (['campaign', 'flow', 'welcome', 'confirmation', 'test', 'diagnostic', 'transactional'] as const).map((sendingKind) => ({ id: sendingKind, contactId: contactId!, stream: 'marketing' as const, sendingKind, sendingId: null }));
    const night = await quietEnds(h.ctx.db, await databaseRow(h.ctx, c.id), asked, tomorrow('23:00:00'));
    expect([...night.keys()]).toEqual(['campaign', 'flow', 'welcome']);
  });

  it('paused, stopped, or its contact gone in the night: as at any other time', async () => {
    const [, gone] = await people(3, 'tokyo', 'Asia/Tokyo');
    await quiet();
    clock(tomorrow('14:00:00'));
    const [paused, stopped] = [await send(3), await send(3)];
    await c.act(paused, 'pause');
    await c.act(stopped, 'stop');
    await c.ok('DELETE', `/contacts/${gone}`);
    await wake(tomorrow('23:00:00'));
    await c.leave();
    expect(to()).toEqual([]);
    expect((await log(paused)).map(({ state, waitingFor }) => waitingFor?.reason ?? state).toSorted()).toEqual(['sending', 'sending', 'skipped']);
    expect((await log(stopped)).map(({ state }) => state).toSorted()).toEqual(['canceled', 'canceled', 'skipped']);
    await c.act(paused, 'resume');
    await c.leave();
    expect(to()).toEqual(['tokyo1@example.com', 'tokyo3@example.com']);
  });

  it('a batch in doubt is not sent again in the night, and is in the morning, under its key', async () => {
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...FAKE_CAPABILITIES, ...BATCHES_WITH_KEYS })}::jsonb where id = ${c.connectionId}`);
    await people(1, 'tokyo', 'Asia/Tokyo');
    await quiet();
    clock(tomorrow('12:50:00'));
    let calls = 0;
    fake.answer = (call) => ((calls += 1) === 1 ? every(call.messages, { outcome: 'unknown', diagnostic: 'No answer' }) : undefined);
    const id = await send(1);
    const due = () => h.ctx.db.execute(sql`update email_send_batches set resolve_at = now() where resolve_at <= ${new Date().toISOString()}::timestamptz`);
    clock(tomorrow('14:00:00'));
    await due();
    await c.leave();
    expect([calls, (await log(id))[0]!.state]).toEqual([1, 'unknown']);
    clock(tomorrow('23:00:00'));
    await due();
    await c.leave();
    expect([calls, (await log(id))[0]!.state]).toEqual([2, 'accepted']);
    expect((await c.read(id)).state).toBe('sent');
  });

  it('those who wake together leave a receipt its place', async () => {
    fake.use({ rate: { messages: null, calls: 40 } });
    await people(60, 'tokyo', 'Asia/Tokyo');
    await quiet();
    clock(tomorrow('14:00:00'));
    await send(60);
    clock(tomorrow('23:00:00'));
    await c.ok('POST', '/messages', { to: 'ada@example.com', content: { en: { format: 'html', subject: 'Receipt', html: '<p>Paid</p>', text: 'Paid' } } });
    await wake(tomorrow('23:00:00'));
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(61);
    expect(fake.accepted.findIndex(({ to: { address } }) => address === 'ada@example.com')).toBeLessThan(40);
  });

  describe('the setting', () => {
    it('is off, to the minute, and is recorded', async () => {
      expect((await c.ok('GET', '/limits')).quietHours).toBeNull();
      expect((await quiet('22:30', '07:15')).quietHours).toEqual({ from: '22:30', to: '07:15' });
      const entries = await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'quiet_hours_changed'));
      expect(entries.map(({ details }) => details)).toEqual([{ before: null, after: { from: '22:30', to: '07:15' } }]);
      for (const bad of [{ from: '24:00', to: '08:00' }, { from: '22:00', to: '22:00' }, { from: '22:00' }, { from: 22, to: 8 }]) expect((await c.ask('PATCH', '/limits', { quietHours: bad })).statusCode, JSON.stringify(bad)).toBe(400);
      expect((await c.ok('PATCH', '/limits', { quietHours: null })).quietHours).toBeNull();
    });

    it('a key does not move it by the timezone of the email database', async () => {
      const zone = (timezone: string) => c.byKey('PATCH', '', { timezone });
      expect((await zone('Europe/Paris')).statusCode).toBe(200);
      await quiet();
      expect(errorCode(await zone('Asia/Tokyo'))).toBe('insufficient_scope');
      expect((await zone('Europe/Paris')).statusCode).toBe(200);
      expect((await c.ok('PATCH', '', { timezone: 'Asia/Tokyo' })).timezone).toBe('Asia/Tokyo');
    });

    it('a key may make the night longer, around the one there is, and nothing else', async () => {
      const night = async (from: string, until: string) => {
        const answer = await c.byKey('PATCH', '/limits', { quietHours: { from, to: until } });
        return answer.statusCode === 200 ? 'done' : errorCode(answer);
      };
      expect(await night('22:00', '08:00')).toBe('done');
      expect(await night('22:00', '08:00')).toBe('done');
      expect(await night('21:00', '08:30')).toBe('done');
      // Longer, and yet some minutes of the present one are free.
      expect(await night('21:01', '20:00')).toBe('insufficient_scope');
      expect(await night('21:00', '08:29')).toBe('insufficient_scope');
      expect(await night('08:30', '21:00')).toBe('insufficient_scope');
      expect(await night('20:59', '08:30')).toBe('done');
      expect(errorCode(await c.byKey('PATCH', '/limits', { quietHours: null }))).toBe('insufficient_scope');
    });
  });
});
