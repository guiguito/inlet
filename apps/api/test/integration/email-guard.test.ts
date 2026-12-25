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
    expect((await c.act(other, 'release', { people: 580, confirmRecipientCount: 580 })).statusCode).toBe(200);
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
    // Of the hundred: nine, and then a tenth.
    await c.heard(id, { bounced: 9, most: 40 });
    await drainSendings(h.ctx);
    expect((await c.read(id)).state).toBe('sending');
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
    expect(await c.read(id)).toMatchObject({ state: 'paused', held: null, paused: { by: 'guard' } });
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
    await c.ok('POST', `/sendings/${id}/release`, { people: 199, confirmRecipientCount: 199 });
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

    it('a plan by hand is not held by silence, and a person sees how much there is', async () => {
      await people(10);
      const id = await started(10, { plan: { ...steps(50), release: 'by_hand' } });
      await c.act(id, 'release', { percent: 50, confirmRecipientCount: 5 });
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
