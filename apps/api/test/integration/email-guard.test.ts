import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { emailActivity, emailConsentRecords, emailContacts, emailMessages } from '../../src/db/schema.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { errorCode } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { interrupted } from '../setup/interrupted.js';
import { fakeEvents } from '../setup/mail-events.js';
import { deliver } from '../setup/mail.js';
import { addPeople, sendingRow } from '../setup/sendings.js';

/** The guard on each sending (EM-260 to EM-263), and what it cannot know when nothing is heard (EM-262). */
describe('the guard on a sending', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  const provider = fakeEvents(() => h, () => c.connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    h.ctx.now = () => Date.now();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider().use(BATCHES_WITH_KEYS);
    c = await campaigns(h);
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(fake.capabilities)}::jsonb where id = ${c.connectionId}`);
  });
  afterEach(() => void vi.useRealTimers());

  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const people = (n: number, prefix = 'p') => addPeople(h.ctx, c.id, n, { prefix, lists: [c.listId] });
  const forward = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
  const steps = (...percents: number[]) => ({ steps: [...percents.map((percent) => ({ percent })), { rest: true }] });
  const started = async (confirmRecipientCount: number, more: object = {}): Promise<string> => {
    const { id } = await c.write(more);
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount });
    await c.leave();
    return id;
  };
  const pauses = async () => (await h.ctx.db.select().from(emailActivity).where(and(eq(emailActivity.emailDatabaseId, c.id), eq(emailActivity.kind, 'sending_paused')))).map(({ details }) => details);

  it('10,000 stop after the first tenth when 3% bounce for good', async () => {
    await people(10_000);
    const id = await started(10_000);
    expect(fake.accepted).toHaveLength(1_000);
    await c.heard(id, { bounced: 30 });
    // Due, with the news of all of them: the guard comes first.
    forward(HOUR);
    await c.leave();
    expect(fake.accepted).toHaveLength(1_000);
    const { state, paused, waves } = await c.read(id);
    expect([state, waves.length, paused]).toMatchObject(['paused', 1, { by: 'guard', until: null, figures: { bounces: { crossed: true, count: 30, of: 1_000, limitPercent: 2 }, complaints: { crossed: false }, domains: [{ domain: 'example.com', count: 30, of: 1_000 }], imports: [] } }]);
    expect(await pauses()).toMatchObject([{ by: 'guard', bounces: { count: 30, of: 1_000 } }]);
    // Whoever resumes finds the figures in the activity, and no end was given to it.
    forward(48 * HOUR);
    await c.leave();
    expect(fake.accepted).toHaveLength(1_000);
  }, 120_000);

  it('says what its released messages wait for once the quota of the day is used up (EM-227)', async () => {
    await people(200);
    const quota = (window: 'utc_day' | 'rolling', messages: number | null = 100) => h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...fake.capabilities, daily: { messages, window } })}::jsonb`);
    await quota('utc_day');
    const midnight = new Date().setUTCHours(24, 0, 0, 0);
    const id = await started(200, { plan: { steps: [{ percent: 40, release: 'by_itself' }, { percent: 55 }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
    // Eighty of ninety: they left, and the next ones wait for a person.
    expect((await c.read(id)).waits).toEqual([]);
    await c.ok('POST', `/sendings/${id}/release`, { people: 110, wave: 2, confirmRecipientCount: 110 });
    await c.leave();
    expect(fake.accepted).toHaveLength(90);
    // Ninety once it renews, and the ten left a day later.
    expect((await c.read(id)).waits).toEqual([{ for: 'quota', connection: 'Fake account', domain: null, people: 100, until: new Date(midnight).toISOString(), expectedEnd: new Date(midnight + 24 * HOUR).toISOString() }]);
    await quota('rolling');
    const { waits: [wait] } = await c.read(id);
    expect(wait).toMatchObject({ people: 100, until: null });
    expect(Math.abs(Date.parse(wait.expectedEnd) - Date.now() - 48 * HOUR)).toBeLessThan(MINUTE);
    await quota('utc_day', null);
    expect((await c.read(id)).waits).toEqual([]);
    await quota('utc_day');
    // Held for its next wave alone, or for want of news, it goes on with what was released (EM-217), and waits as well. Held for a person, it does not.
    for (const [reason, people] of [['wave_held', 100], ['events_missing', 100], ['key_sending_off', 0]] as const) {
      await h.ctx.db.execute(sql`update email_sendings set state = 'held', held_reason = ${reason}, held_at = now(), held_details = '{}' where id = ${id}`);
      expect((await c.read(id)).waits.map((one: { people: number }) => one.people), reason).toEqual(people ? [people] : []);
    }
    await h.ctx.db.execute(sql`update email_sendings set state = 'sending', held_reason = null, held_at = null, held_details = null where id = ${id}`);
    await c.ok('POST', `/sendings/${id}/pause`, {});
    expect((await c.read(id)).waits).toEqual([]);
  });

  it('a wave that is still leaving stops too, and complaints count as bounces do', async () => {
    await people(400);
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...fake.capabilities, daily: { messages: 100, window: 'utc_day' } })}::jsonb`);
    const id = await started(400);
    // Ninety: a tenth of the quota is for receipts.
    expect(fake.accepted).toHaveLength(90);
    const { rows } = await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages where sending_id = ${id} and state = 'accepted'`);
    await provider.happens(...rows.slice(0, 5).map((row) => provider.event('complained', row.id)));
    await drainSendings(h.ctx);
    expect(await c.read(id)).toMatchObject({ state: 'paused', paused: { by: 'guard', figures: { complaints: { crossed: true, count: 5, of: 5, limitPercent: 0.1 } } } });
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(fake.capabilities)}::jsonb`);
    await c.leave();
    expect(fake.accepted).toHaveLength(90);
  });

  it('nine bounces, or a share within the limit, pause nothing; a sending may be stricter, and never looser', async () => {
    await people(600);
    const id = await started(600, { plan: steps(50) });
    await c.heard(id, { bounced: 9 });
    await drainSendings(h.ctx);
    expect((await c.read(id)).state).toBe('sending');
    const other = await started(591, { plan: { ...steps(98), release: 'by_hand' }, guard: { bouncePercent: 1, complaintPercent: 0.3 } });
    expect((await c.act(other, 'release', { people: 580, wave: 1, confirmRecipientCount: 580 })).statusCode).toBe(200);
    await c.leave();
    expect((await c.read(other)).guard).toMatchObject({ bounces: { limitPercent: 1 }, complaints: { limitPercent: 0.1 } });
    // 1.7%, under the 2% of the database.
    await c.heard(other, { bounced: 10 });
    await drainSendings(h.ctx);
    expect(await c.read(other)).toMatchObject({ state: 'paused', paused: { figures: { bounces: { count: 10, of: 580, limitPercent: 1 } } } });
  });

  it('resumed, late news of the earlier ones does not pause it again, and new bounces do', async () => {
    await people(400);
    const id = await started(400, { plan: { ...steps(50), everyMinutes: 60 } });
    await c.heard(id, { bounced: 12, most: 100 });
    await drainSendings(h.ctx);
    expect((await c.read(id)).state).toBe('paused');
    forward(MINUTE);
    expect((await c.act(id, 'resume', {})).json()).toMatchObject({ state: 'sending', paused: null });
    // 50 more of the first wave, told an hour late.
    await c.heard(id, { bounced: 50 });
    await drainSendings(h.ctx);
    expect(await c.read(id)).toMatchObject({ state: 'sending', guard: { bounces: { crossed: false, count: 0, of: 0 } } });
    forward(HOUR);
    await c.leave();
    expect(fake.accepted).toHaveLength(400);
    expect((await c.read(id)).state).toBe('sent');
  });

  it('resumed, it judges what leaves from then on', async () => {
    await people(400);
    const id = await started(400, { plan: { ...steps(50, 25), everyMinutes: 60 } });
    await c.heard(id, { bounced: 12 });
    await drainSendings(h.ctx);
    forward(2 * HOUR);
    await c.ok('POST', `/sendings/${id}/resume`, {});
    await c.leave();
    expect(fake.accepted).toHaveLength(300);
    expect((await c.read(id)).guard.complaints.of).toBe(0);
    // Of the hundred: nine, and then a tenth.
    await c.heard(id, { bounced: 9, most: 40 });
    await drainSendings(h.ctx);
    expect((await c.read(id)).state).toBe('sending');
    // What its page shows moves with every delivery, though none of them can pass a limit.
    const before = (await c.read(id)).guard.complaints.of;
    await c.heard(id, { most: 10 });
    expect([before, (await c.read(id)).guard.complaints.of]).toEqual([31, 41]);
    await c.heard(id, { bounced: 1, most: 1 });
    await drainSendings(h.ctx);
    expect(await c.read(id)).toMatchObject({ state: 'paused', paused: { by: 'guard', figures: { bounces: { count: 10, of: 100 } } } });
    expect(await pauses()).toHaveLength(2);
  });

  it('a person’s pause forgives nothing: what bounced meanwhile stops it as it resumes', async () => {
    await people(100);
    const id = await started(100, { plan: steps(50) });
    await c.ok('POST', `/sendings/${id}/pause`, {});
    await c.heard(id, { bounced: 10 });
    await drainSendings(h.ctx);
    expect(await c.read(id)).toMatchObject({ state: 'paused', paused: { by: 'person' } });
    await c.ok('POST', `/sendings/${id}/resume`, {});
    await c.leave();
    expect(await c.read(id)).toMatchObject({ state: 'paused', paused: { by: 'guard' } });
    expect(fake.accepted).toHaveLength(50);
  });

  it('with its next wave on hold, what was released is watched all the same', async () => {
    await people(100);
    const id = await started(100, { plan: steps(50) });
    await c.ok('POST', `/sendings/${id}/hold`);
    await c.heard(id, { bounced: 10 });
    await c.leave();
    expect(await c.read(id)).toMatchObject({ state: 'paused', held: null, paused: { by: 'guard', figures: { waveHeld: true } } });
    // The person who held it did not say that it may go.
    expect((await c.act(id, 'resume', {})).json()).toMatchObject({ state: 'held', held: { reason: 'wave_held' }, paused: null });
    expect((await sendingRow(h.ctx, id)).guardSince).not.toBeNull();
    forward(5 * HOUR);
    await c.leave();
    expect([(await c.read(id)).state, fake.accepted.length]).toEqual(['held', 50]);
    await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 50 });
    await c.leave();
    expect(fake.accepted).toHaveLength(100);
  });

  it('paused by another runner and resumed before any transaction of this one: it is not paused again for the same bounces', async () => {
    await people(100);
    for (let at = 1; ; at += 1) {
      const id = await started((await c.ok('POST', `/sendings/${(await c.write()).id}/preflight`, {})).recipients, { plan: steps(50) });
      await c.heard(id, { bounced: 10 });
      const other = interrupted(h.ctx, at, async () => {
        await drainSendings(h.ctx);
        // After the bounces, whose messages were accepted before.
        forward(1_000);
        await c.act(id, 'resume', {});
      });
      await drainSendings(other.ctx);
      if (other.count() < at) break;
      expect([(await c.read(id)).state, (await sendingRow(h.ctx, id)).guardSince !== null], `at ${at}`).toEqual(['sending', true]);
      await c.ok('POST', `/sendings/${id}/stop`);
      await c.leave();
    }
  });

  it('names the domains and the imports whose own share passes the limit, and no address', async () => {
    const ids = await people(200);
    const file = 'imp_old';
    await h.ctx.db.execute(sql`insert into email_imports (id, email_database_id, kind, state, bytes, actor_user_id) values (${file}, ${c.id}, 'contacts', 'finished', 1, 'usr_1')`);
    const imported = ids.slice(0, 40);
    await h.ctx.db.insert(emailConsentRecords).values(imported.map((contactId) => ({ contactId, listId: c.listId, state: 'subscribed' as const, source: 'import' as const, importId: file })));
    await h.ctx.db.execute(sql`update email_contacts set address = replace(address, '@example.com', '@old.example'), address_normalized = replace(address_normalized, '@example.com', '@old.example') where id = any(${sql.param(ids.slice(0, 20))}::text[])`);
    const id = await started(200, { plan: { ...steps(50), release: 'by_hand' } });
    await c.ok('POST', `/sendings/${id}/release`, { people: 199, wave: 1, confirmRecipientCount: 199 });
    await c.leave();
    const sent = await h.ctx.db.select({ id: emailMessages.id, contactId: emailMessages.contactId }).from(emailMessages).where(and(eq(emailMessages.sendingId, id), eq(emailMessages.state, 'accepted')));
    const bad = imported.flatMap((contact) => sent.filter(({ contactId }) => contactId === contact)).slice(0, 25);
    const good = sent.find(({ contactId }) => !imported.includes(contactId!))!;
    await provider.happens(...[...bad, good].map((row) => provider.event('bounced', row.id, { bounceClass: 'hard' })));
    await drainSendings(h.ctx);
    const { paused: { figures } } = await c.read(id);
    expect(figures.imports).toMatchObject([{ importId: file, count: 25 }]);
    expect(figures.domains.map(({ domain }: { domain: string }) => domain)).toEqual(['old.example', 'example.com']);
    expect(JSON.stringify(await pauses())).not.toContain('@');
  });

  it('two runners find it at once: one pause, told once', async () => {
    await people(100);
    const id = await started(100, { plan: steps(50) });
    await c.heard(id, { bounced: 10 });
    await Promise.all([drainSendings(h.ctx), drainSendings(h.ctx), drainSendings(h.ctx)]);
    expect([(await c.read(id)).state, (await pauses()).length]).toEqual(['paused', 1]);
  });

  describe('when nothing is heard (EM-262)', () => {
    it('with the events cut off it is held after two hours and goes on when a person says so', async () => {
      await people(100);
      const id = await started(100, { plan: { ...steps(50), everyMinutes: 30 } });
      await c.heard(id, { most: 39 });
      forward(HOUR);
      await c.leave();
      // 39 of 50 is under four fifths: it waits.
      expect([(await c.read(id)).state, fake.accepted.length]).toEqual(['sending', 50]);
      forward(HOUR + MINUTE);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'held', held: { reason: 'events_missing', details: { accepted: 50, silent: 11, checks: [{ message: 'No news of 11 of 50 messages. Check that events arrive.' }] } } });
      expect(fake.accepted).toHaveLength(50);
      expect((await c.act(id, 'confirm', { confirmRecipientCount: 50 })).json()).toMatchObject({ state: 'sending' });
      await c.leave();
      expect(fake.accepted).toHaveLength(100);
      // From then on it judges what left afterwards: late news of the first fifty is no reason to pause.
      expect((await c.read(id)).state).toBe('sent');
    });

    it('confirmed, the guard judges only what leaves afterwards (EM-217)', async () => {
      await people(100);
      const id = await started(100, { plan: { ...steps(50, 25), everyMinutes: 30 } });
      forward(3 * HOUR);
      await c.leave();
      await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 50 });
      const { rows } = await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages where sending_id = ${id} and state = 'accepted'`);
      await c.leave();
      expect(fake.accepted).toHaveLength(75);
      await provider.happens(...rows.slice(0, 20).map((row) => provider.event('bounced', row.id, { bounceClass: 'hard' })));
      await c.leave();
      expect((await c.read(id)).state).toBe('sending');
      // And the next wave waits for news of the second alone.
      forward(HOUR);
      await c.leave();
      expect(fake.accepted).toHaveLength(75);
      await provider.happens(...(await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages where sending_id = ${id} and state = 'accepted' and wave = 2 limit 20`)).rows.map((row) => provider.event('delivered', row.id)));
      await c.leave();
      expect(fake.accepted).toHaveLength(100);
    });

    it('four fifths are enough as soon as it is due, a bounce or a refusal after acceptance being news too', async () => {
      await people(20);
      const id = await started(20, { plan: { ...steps(50), everyMinutes: 30 } });
      await c.heard(id, { bounced: 1, most: 7 });
      forward(31 * MINUTE);
      await c.leave();
      expect(fake.accepted).toHaveLength(10);
      const [one] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages where sending_id = ${id} and state = 'accepted' limit 1`)).rows;
      await provider.happens(provider.event('failed', one!.id));
      await c.leave();
      expect(fake.accepted).toHaveLength(20);
    });

    it('two hours without news count from the last message accepted, and not from a hand-over long before', async () => {
      const ids = await people(10);
      const refused = new Set<string>();
      fake.answer = ({ messages }) => ({ outcomes: messages.map(({ to }, i) => (i < 2 ? (refused.add(to.address), { outcome: 'rejected' as const, diagnostic: 'No' }) : { outcome: 'accepted' as const, providerMessageId: `p-${to.address}` })) });
      await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...fake.capabilities, batch: { ...fake.capabilities.batch, refusedWhole: false } })}::jsonb`);
      const id = await started(ids.length, { plan: steps(50) });
      expect(refused.size).toBe(2);
      await c.heard(id);
      await c.ok('POST', `/sendings/${id}/pause`, {});
      forward(3 * HOUR);
      fake.answer = () => undefined;
      await c.ok('POST', `/sendings/${id}/retry-failures`, { confirmRecipientCount: 2 });
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await c.leave();
      // Three of five are heard of, and the other two left a moment ago.
      expect(await c.read(id)).toMatchObject({ state: 'sending', news: { accepted: 5, silent: 2 } });
      forward(HOUR + 59 * MINUTE);
      await c.leave();
      expect((await c.read(id)).state).toBe('sending');
      forward(2 * MINUTE);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'held', held: { reason: 'events_missing', details: { accepted: 5, silent: 2 } } });
    });

    it('nothing accepted is not good news: the next wave waits for a person, with what became of the first', async () => {
      await people(20);
      let n = 0;
      await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...fake.capabilities, idempotency: null, batch: { ...fake.capabilities.batch, messages: 1 } })}::jsonb`);
      fake.answer = ({ messages }) => ({ outcomes: messages.map(() => ((n += 1) <= 3 ? { outcome: 'unknown', diagnostic: 'Lost' } : { outcome: 'rejected', diagnostic: 'No' })) });
      const id = await started(20, { plan: { ...steps(50), everyMinutes: 30 } });
      fake.answer = () => undefined;
      forward(31 * MINUTE);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'held', held: { reason: 'events_missing', details: { accepted: 0, failed: 7, unknown: 3, checks: [{ message: 'None of 10 messages was accepted: 7 failed, and nobody knows of 3. See in the log what the provider answered.' }] } } });
      expect(fake.accepted).toHaveLength(0);
      // Gone past by a person, it is not asked again.
      await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 10 });
      await c.leave();
      expect(fake.accepted).toHaveLength(10);
    });

    it('failed messages sent again are waited for: the next wave does not pass them, resumed late or put off by the provider', async () => {
      await people(10);
      fake.answer = ({ messages }) => ({ outcomes: messages.map(() => ({ outcome: 'rejected', diagnostic: 'No' })) });
      await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...fake.capabilities, batch: { ...fake.capabilities.batch, refusedWhole: false } })}::jsonb`);
      const id = await started(10, { plan: { ...steps(50), everyMinutes: 30 } });
      await c.ok('POST', `/sendings/${id}/pause`, {});
      forward(HOUR);
      await c.ok('POST', `/sendings/${id}/retry-failures`, { confirmRecipientCount: 5 });
      await c.ok('POST', `/sendings/${id}/resume`, {});
      const waves = async () => (await c.read(id)).waves.length;
      await drainSendings(h.ctx);
      expect(await waves()).toBe(1);
      fake.answer = ({ messages }) => ({ outcomes: messages.map(() => ({ outcome: 'retry', diagnostic: 'Busy' })) });
      await c.leave();
      expect([await waves(), (await c.read(id)).state]).toEqual([1, 'sending']);
      fake.answer = () => undefined;
      await h.ctx.db.update(emailMessages).set({ notBefore: sql`now()` }).where(eq(emailMessages.state, 'queued'));
      await c.leave();
      expect([await waves(), fake.accepted.length]).toEqual([1, 5]);
      await c.heard(id);
      await c.leave();
      // The time of the plan counts from the last of the wave that was accepted.
      expect([await waves(), fake.accepted.length]).toEqual([1, 5]);
      forward(31 * MINUTE);
      await c.leave();
      expect([await waves(), fake.accepted.length]).toEqual([2, 10]);
    });

    it('a wave whose people had all left the list lets the next one go', async () => {
      await people(10);
      const { id } = await c.write({ plan: { ...steps(50), everyMinutes: 30 } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 10 });
      await drainSendings(h.ctx);
      const first = (await h.ctx.db.select().from(emailMessages).where(and(eq(emailMessages.sendingId, id), eq(emailMessages.wave, 1))));
      for (const { contactId } of first) await c.ask('POST', `/lists/${c.listId}/subscriptions`, { contactId, state: 'unsubscribed' });
      await c.leave();
      expect(fake.accepted).toHaveLength(0);
      forward(31 * MINUTE);
      await c.leave();
      expect(fake.accepted).toHaveLength(5);
    });

    it('a plan by hand is not held by silence, and a person sees how much there is', async () => {
      await people(10);
      const id = await started(10, { plan: { ...steps(50), release: 'by_hand' } });
      await c.act(id, 'release', { percent: 50, wave: 1, confirmRecipientCount: 5 });
      await c.leave();
      forward(12 * HOUR);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'sending', news: { accepted: 5, silent: 5 } });
      expect(errorCode(await c.act(id, 'confirm', { confirmRecipientCount: 5 }))).toBe('sending_state_conflict');
    });
  });

  it('what is judged by the messages since a resume equals the counters when nothing came before', async () => {
    await people(60);
    const id = await started(60, { plan: steps(50) });
    await c.heard(id, { bounced: 3 });
    const { guard } = await c.read(id);
    await h.ctx.db.execute(sql`update email_sendings set guard_since = started_at where id = ${id}`);
    expect((await c.read(id)).guard).toEqual(guard);
    expect((await sendingRow(h.ctx, id)).guardSince).not.toBeNull();
    expect(await h.ctx.db.select().from(emailContacts)).toHaveLength(60);
    await deliver(h.ctx);
  });
});
