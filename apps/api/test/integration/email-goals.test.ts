import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { Goal } from '@inlet/shared/email';
import { emailCustomEvents } from '../../src/db/schema.js';
import { freezeGoals, goalsReached, goalsSinceStart } from '../../src/services/email/goals.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { SendingRunner } from '../../src/services/email/sending-runner.js';
import { asAdmin, errorCode, errorDetails } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { interrupted } from '../setup/interrupted.js';
import { fakeEvents } from '../setup/mail-events.js';
import { countersAndTruth, deliver } from '../setup/mail.js';
import { addPeople, audienceOf, sendingRow, stagedOf, startedSending } from '../setup/sendings.js';

/** Goals, and people kept back to compare with (EM-624 to EM-627, Email Campaigns A.3). */
describe('goals', () => {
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
    fake = installFakeProvider();
    c = await campaigns(h);
  });
  afterEach(() => void vi.useRealTimers());

  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const PAID = { source: 'custom', event: 'order_paid' };
  const people = (n: number, more = {}) => addPeople(h.ctx, c.id, n, { lists: [c.listId], ...more });
  const travel = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
  const send = async (more: object = {}, leaves = true): Promise<string> => {
    const { id } = await c.write({ goal: PAID, ...more });
    const { recipients } = await c.ok('POST', `/sendings/${id}/preflight`, {});
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: recipients });
    if (leaves) await c.leave();
    return id;
  };
  let n = 0;
  const did = (contactId: string, at?: Date, more: object = {}) => c.ok('POST', '/events', { contact: { contactId }, name: 'order_paid', eventId: `e${(n += 1)}`, ...(at ? { occurredAt: at.toISOString() } : {}), ...more });
  const goalOf = async (id: string) => (await c.read(id)).goal;
  const messageTo = async (id: string, contact: string) => (await stagedOf(h.ctx, id)).find(({ contactId }) => contactId === contact)!;
  const placeOf = async (id: string, contact: string) => (await audienceOf(h.ctx, id)).find(({ contactId }) => contactId === contact)!;

  /** What the two readings must be, from the events alone: the first that counts after each message, and after each start. */
  async function agrees(id: string, goal: Goal = { windowHours: 168, ...PAID } as Goal) {
    const events = await h.ctx.db.select().from(emailCustomEvents).where(eq(emailCustomEvents.name, goal.event));
    const first = (contact: string | null, start: Date | null) => {
      const counting = events.filter(({ contactId, occurredAt }) => contactId === contact && start !== null && occurredAt > start && occurredAt.getTime() <= start.getTime() + goal.windowHours * HOUR);
      return counting.length === 0 ? null : new Date(Math.min(...counting.map(({ occurredAt }) => occurredAt.getTime())));
    };
    for (const message of await stagedOf(h.ctx, id)) expect(message.goalReachedAt, `message of ${message.address}`).toEqual(first(message.contactId, message.acceptedAt));
    for (const person of await audienceOf(h.ctx, id)) expect(person.goalReachedAt, `place ${person.place}`).toEqual(first(person.contactId, person.startedAt));
    const { counted, truth } = await countersAndTruth(h.ctx, c.id);
    expect(counted).toEqual(truth);
  }

  describe('what counts', () => {
    it('an event before the message, after the window, or of another name reaches nothing', async () => {
      const [early, late, other, last, good] = (await people(5)) as [string, string, string, string, string];
      const id = await send({ goal: { ...PAID, windowHours: 24 } });
      const { acceptedAt } = await messageTo(id, last);
      const { startedAt } = await placeOf(id, last);
      await did(early, new Date(startedAt!.getTime() - 1_000));
      // The very moment is not after it.
      await did(early, startedAt!);
      await did(other, undefined, { name: 'order_lost' });
      travel(3 * DAY);
      await did(late);
      // At the last moment of its own message, reported days later.
      await did(last, new Date(acceptedAt!.getTime() + 24 * HOUR));
      await did(good, new Date(acceptedAt!.getTime() + 2 * HOUR));
      await agrees(id, { ...PAID, windowHours: 24 } as Goal);
      expect((await messageTo(id, last)).goalReachedAt).toEqual(new Date(acceptedAt!.getTime() + 24 * HOUR));
      // By its message it is the last moment, and by the start of its wave, a little earlier, too late.
      expect((await placeOf(id, last)).goalReachedAt).toBeNull();
      expect(await goalOf(id)).toMatchObject({ reached: 2, withoutUserId: 0, comparison: null });
    });

    it('reached once, by the first event, whatever the order they are told in', async () => {
      const [ada] = (await people(1)) as [string];
      const id = await send();
      travel(5 * DAY);
      const at = (hours: number) => new Date(Date.now() - 5 * DAY + hours * HOUR);
      await did(ada, at(30));
      await did(ada, at(50));
      const before = (await messageTo(id, ada)).goalReachedAt;
      expect(before).toEqual(at(30));
      await did(ada, at(3));
      await agrees(id);
      expect((await messageTo(id, ada)).goalReachedAt).toEqual(at(3));
      await c.heard(id);
      const goal = await goalOf(id);
      expect(goal).toMatchObject({ reached: 1, delivered: 1, share: 1, final: false });
      expect(goal.medianMinutes).toBeCloseTo(180, 0);
      expect((await c.read(id)).waves[0].figures.goalReached).toBe(1);
    });

    it('a parameter narrows the goal', async () => {
      const all = await people(6);
      const id = await send({ goal: { ...PAID, param: { key: 'total', operator: 'greater', value: 50 } } });
      const plan = await send({ goal: { ...PAID, param: { key: 'plan', operator: 'not_equals', value: 'Pro' } } });
      for (const [i, params] of [{ total: 60, plan: 'PRO' }, { total: 50, plan: 'free' }, { total: '60' }, {}, { total: 51, plan: 'pro' }].entries()) await did(all[i]!, undefined, { params });
      const reached = async (sending: string) => (await stagedOf(h.ctx, sending)).filter(({ goalReachedAt }) => goalReachedAt).map(({ contactId }) => all.indexOf(contactId!)).toSorted();
      expect(await reached(id)).toEqual([0, 4]);
      // A text whatever its case, and a parameter that is not there is not "Pro" (EM-062).
      expect(await reached(plan)).toEqual([1, 2, 3]);
    });

    it('a goal on a product event is saved, and sending it refused by its name', async () => {
      await people(1);
      const { id, draft } = await c.write({ goal: { source: 'analytics', event: 'order.paid' } });
      expect(draft.goal).toEqual({ source: 'analytics', event: 'order.paid', windowHours: 168 });
      const refused = await c.act(id, 'send', { confirmRecipientCount: 1 });
      expect([refused.statusCode, errorDetails(refused)[0]!.path]).toEqual([400, 'goal']);
      expect((await c.read(id)).goal).toBeNull();
      const wrong = await c.ask('POST', '/campaigns', { name: 'x', goal: { source: 'custom', event: 'email_clicked' } });
      expect([wrong.statusCode, errorDetails(wrong)[0]!.path]).toEqual([400, 'goal.event']);
    });
  });

  describe('races', () => {
    it('an event told before Inlet knew that the message had left counts once it knows, by its own time', async () => {
      const [ada, bob] = (await people(2)) as [string, string];
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      const id = await send();
      const left = Date.now();
      travel(3 * HOUR);
      await did(ada, new Date(left + 2 * HOUR));
      await did(ada);
      await did(bob, new Date(left + HOUR / 2));
      expect((await stagedOf(h.ctx, id)).map(({ state, goalReachedAt }) => [state, goalReachedAt])).toEqual([['unknown', null], ['unknown', null]]);
      const at = new Date(left + HOUR).toISOString();
      await provider.happens(...(await stagedOf(h.ctx, id)).map((message) => provider.event('delivered', message.id, { occurredAt: at })));
      await agrees(id);
      expect((await messageTo(id, ada)).goalReachedAt).toEqual(new Date(left + 2 * HOUR));
      // Before the message was taken: not after it.
      expect((await messageTo(id, bob)).goalReachedAt).toBeNull();
      expect((await placeOf(id, bob)).goalReachedAt).not.toBeNull();
    });

    it.each(Array.from({ length: 10 }, (_, i) => i + 1))('events at the same moment as transaction %i of what releases and sends are not lost', async (at) => {
      const all = await people(12);
      const id = await send({ holdoutPercent: 50 }, false);
      const { ctx } = interrupted(h.ctx, at, () => Promise.all(all.map((one) => did(one))));
      await new SendingRunner(ctx).drain();
      await deliver(ctx);
      await c.leave();
      await agrees(id);
    });

    it('nor one that comes between what a release writes and its commit', async () => {
      const [ada] = (await people(2)) as [string];
      const id = await send();
      await h.ctx.db.execute(sql`update email_audience set started_at = null`);
      const sending = await sendingRow(h.ctx, id);
      let told: Promise<unknown>;
      await h.ctx.db.transaction(async (tx) => {
        const at = new Date(Date.now() - HOUR);
        await tx.execute(sql`update email_audience set started_at = ${at.toISOString()}::timestamptz`);
        await goalsSinceStart(tx, sending, [ada], at);
        told = did(ada);
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await told!;
      await agrees(id);
      expect((await placeOf(id, ada)).goalReachedAt).not.toBeNull();
    });

    it('nor those that come while it all happens', async () => {
      const all = await people(120);
      fake.latencyMs = 3;
      const id = await send({ holdoutPercent: 25 }, false);
      await Promise.all([c.leave(), ...all.map(async (one, i) => {
        await new Promise((resolve) => setTimeout(resolve, i * 6));
        await did(one);
        await did(one, new Date(Date.now() - 40));
      })]);
      await agrees(id);
      expect((await audienceOf(h.ctx, id)).some(({ goalReachedAt }) => goalReachedAt)).toBe(true);
    }, 60_000);
  });

  describe('a holdout', () => {
    it('held-out people receive nothing, are in no delivery figure, and count for the goal', async () => {
      const all = await people(100);
      const id = await send({ holdoutPercent: 40 });
      const held = (await audienceOf(h.ctx, id)).filter(({ heldOut }) => heldOut).map(({ contactId }) => contactId);
      expect([held.length, fake.accepted.length]).toEqual([40, 60]);
      for (const one of held.slice(0, 10)) await did(one);
      for (const one of all.filter((contact) => !held.includes(contact)).slice(0, 30)) await did(one);
      await c.heard(id);
      const read = await c.read(id);
      expect(read.waves).toMatchObject([{ people: 60, figures: { accepted: 60, delivered: 60, goalReached: 30 } }]);
      expect(read.goal).toMatchObject({ reached: 30, delivered: 60, share: 0.5, comparison: { treated: { count: 30, of: 60 }, heldOut: { count: 10, of: 40 }, difference: 0.25, clear: true } });
      expect(read.goal.comparison.low).toBeGreaterThan(0);
      await agrees(id);
    });

    it('shows the counts alone below 30 people in either group', async () => {
      const all = await people(100);
      const id = await send({ holdoutPercent: 29 });
      for (const one of all) await did(one);
      expect((await goalOf(id)).comparison).toEqual({ treated: { count: 71, of: 71 }, heldOut: { count: 29, of: 29 }, difference: null, low: null, high: null, clear: null });
    });

    it('with a message that changes nothing and a tenth bouncing, the shares are equal within chance', async () => {
      const all = await people(2_000, { id: (i: number) => `ctc_${String(i).padStart(5, '0')}` });
      const id = await startedSending(h.ctx, c.id, { listId: c.listId, senderId: c.senderId, holdoutPercent: 50, goal: { source: 'custom', event: 'order_paid' } }, { salt: 'a seed', confirmedCount: 1_000 });
      await c.leave();
      await c.heard(id, { bounced: 100 });
      // One in five orders this week, whatever they received. Of a sequence, so that the test is the same each time.
      let state = 7;
      const chance = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
      const ordering = all.filter(() => chance() < 0.2);
      for (let i = 0; i < ordering.length; i += 20) await Promise.all(ordering.slice(i, i + 20).map((one) => did(one)));
      const { comparison, delivered, share } = await goalOf(id);
      expect([comparison.treated.of, comparison.heldOut.of, delivered]).toEqual([1_000, 1_000, 900]);
      expect(comparison.treated.count + comparison.heldOut.count).toBe(ordering.length);
      expect(comparison.clear).toBe(false);
      // Of those delivered on both sides: whoever ordered without having received it is not among them.
      const received = (await stagedOf(h.ctx, id)).filter(({ deliveredAt }) => deliveredAt);
      const ordered = received.filter(({ goalReachedAt }) => goalReachedAt).length;
      expect(ordered).toBeLessThan(comparison.treated.count);
      expect(share).toBe(ordered / 900);
    }, 120_000);

    it('both groups’ time starts with the wave', async () => {
      const all = await people(40);
      const id = await send({ holdoutPercent: 50, plan: { steps: [{ people: 5 }, { rest: true }], release: 'by_hand', everyMinutes: 60 } });
      expect(await goalOf(id)).toMatchObject({ until: null, comparison: { treated: { count: 0, of: 0 }, heldOut: { count: 0, of: 0 } } });
      await c.ok('POST', `/sendings/${id}/release`, { people: 5, wave: 1, confirmRecipientCount: 5 });
      await c.leave();
      const until = (await sendingRow(h.ctx, id)).goalUntil!;
      for (const one of all) await did(one);
      const started = (await audienceOf(h.ctx, id)).filter(({ startedAt }) => startedAt);
      expect(started.filter(({ heldOut }) => heldOut).length).toBeGreaterThan(0);
      const first = (await goalOf(id)).comparison;
      expect([first.treated, first.heldOut]).toEqual([{ count: 5, of: 5 }, { count: started.length - 5, of: started.length - 5 }]);

      travel(DAY);
      await c.ok('POST', `/sendings/${id}/release`, { people: 15, wave: 2, confirmRecipientCount: 15 });
      await c.leave();
      // What they did before their turn is not after it, of either group.
      expect((await goalOf(id)).comparison).toMatchObject({ treated: { count: 5, of: 20 }, heldOut: { count: started.length - 5, of: 20 } });
      expect((await sendingRow(h.ctx, id)).goalUntil!.getTime()).toBeGreaterThan(until.getTime() + DAY - HOUR);
      await agrees(id);
    });

    it('takes those over the cap in both groups', async () => {
      const all = await people(200);
      await c.ok('PATCH', '/limits', { frequencyCap: { messages: 1, days: 7 } });
      await send({ goal: null, audience: { rules: { groups: [{ rules: [{ field: 'address', operator: 'one_of', value: Array.from({ length: 100 }, (_, i) => `p${i + 1}@example.com`) }] }] } } });
      const id = await send({ holdoutPercent: 50 });
      for (const one of all) await did(one);
      expect(await goalOf(id)).toMatchObject({ reached: 50, comparison: { treated: { count: 100, of: 100 }, heldOut: { count: 100, of: 100 }, clear: false } });
    });

    it('counts who was deleted or erased since, before their turn or after it', async () => {
      const all = await people(100);
      const id = await send({ holdoutPercent: 50, plan: { steps: [{ people: 25 }, { rest: true }], release: 'by_hand', everyMinutes: 60 } });
      await c.ok('POST', `/sendings/${id}/release`, { people: 25, wave: 1, confirmRecipientCount: 25 });
      await c.leave();
      const audience = await audienceOf(h.ctx, id);
      const of = (heldOut: boolean, started: boolean) => audience.filter((one) => one.heldOut === heldOut && (one.startedAt !== null) === started).map(({ contactId }) => contactId);
      const [treated, held] = [of(false, true), of(true, true)];
      for (const one of [...treated.slice(0, 6), ...held.slice(0, 6)]) await did(one);
      const before = (await goalOf(id)).comparison;
      expect(before).toMatchObject({ treated: { count: 6, of: 25 }, heldOut: { count: 6, of: held.length } });

      const forget = async (who: string, how: 'delete' | 'erase') => {
        if (how === 'delete') return void (await c.ok('DELETE', `/contacts/${who}`));
        const key = `p${all.indexOf(who) + 1}@example.com`;
        const answer = await asAdmin(h, 'POST', `/v1/projects/${c.projectId}/erasures`, { kind: 'address', id: key, confirm: key, databases: [c.id] });
        expect(answer.statusCode, answer.body).toBe(200);
      };
      // Of each group, one who did it and one who did not, and one whose turn has not come.
      const gone = [treated, held].flatMap((group) => [group[0]!, group[1]!, group[7]!, group[8]!]).concat([false, true].flatMap((heldOut) => of(heldOut, false).slice(0, 2)));
      for (const [i, who] of gone.entries()) await forget(who, i % 2 === 0 ? 'delete' : 'erase');
      expect((await goalOf(id)).comparison).toEqual(before);
      const after = await audienceOf(h.ctx, id);
      expect([after.length, after.filter(({ contactId }) => gone.includes(contactId)), after.filter(({ contactId }) => contactId.startsWith('gone_')).length]).toEqual([100, [], 12]);

      // Two of those who were to receive it are not there: the next wave is of the others, and everybody's time begins.
      expect((await c.read(id)).nextWave).toMatchObject({ number: 2, people: 23 });
      await c.ok('POST', `/sendings/${id}/release`, { percent: 100, wave: 2, confirmRecipientCount: 23 });
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'sent', waves: [{ people: 25 }, { people: 23 }], goal: { comparison: { treated: { count: 6, of: 50 }, heldOut: { count: 6, of: 50 } } } });
      expect(fake.accepted).toHaveLength(48);
    }, 60_000);

    it('cleaning the list of those who bounced makes no effect of a message that had none', async () => {
      await people(400);
      const id = await send({ holdoutPercent: 50 });
      const audience = await audienceOf(h.ctx, id);
      const [treated, held] = [false, true].map((heldOut) => audience.filter((one) => one.heldOut === heldOut).map(({ contactId }) => contactId)) as [string[], string[]];
      for (const one of [...treated.slice(0, 40), ...held.slice(0, 40)]) await did(one);
      await h.ctx.db.execute(sql`insert into email_contact_tags (contact_id, tag_normalized, tag, email_database_id) select unnest(${sql.param(treated.slice(80))}::text[]), 'stale', 'stale', ${c.id}`);
      expect(await c.ok('POST', '/contacts/bulk', { filter: { tag: 'stale' }, action: { do: 'delete' }, confirmContactCount: 120 })).toMatchObject({ contacts: 120 });
      expect((await c.ok('POST', '/contacts/search', {})).total).toBe(280);
      expect((await goalOf(id)).comparison).toMatchObject({ treated: { count: 40, of: 200 }, heldOut: { count: 40, of: 200 }, difference: 0, clear: false });
    }, 60_000);

    it('says beforehand how many people a difference needs', async () => {
      await people(100);
      const { id } = await c.write({ holdoutPercent: 10 });
      const ask = async (compare: object) => (await c.ok('POST', `/campaigns/${id}/audience`, { compare })).comparison;
      expect(await ask({ from: 0.1, to: 0.12 })).toEqual({ needed: 3_841, receiving: 90, heldOut: 10, enough: false });
      expect((await c.ok('POST', `/campaigns/${id}/audience`, {})).comparison).toBeNull();
      expect(errorCode(await c.ask('POST', `/campaigns/${id}/audience`, { compare: { from: 0.1, to: 0.1 } }))).toBe('validation_failed');
    });
  });

  describe('when it is over', () => {
    it('the figures are written once every message had its time, and stay', async () => {
      const [ada, bob] = (await people(2)) as [string, string];
      const id = await send({ goal: { ...PAID, windowHours: 1 }, holdoutPercent: 0 });
      const { goalUntil } = await sendingRow(h.ctx, id);
      expect(goalUntil!.getTime() - (await placeOf(id, ada)).startedAt!.getTime()).toBe(HOUR);
      const soon = new Date(Date.now() + HOUR / 2);
      travel(2 * HOUR);
      await freezeGoals(h.ctx);
      expect((await goalOf(id)).final).toBe(false);
      // A backend that reports its events in the night.
      await did(ada, soon);
      travel(26 * HOUR);
      await freezeGoals(h.ctx);
      const kept = await goalOf(id);
      expect(kept).toMatchObject({ reached: 1, final: true });
      await did(bob, soon);
      await h.ctx.db.execute(sql`delete from email_messages where sending_id = ${id}`);
      expect(await goalOf(id)).toEqual(kept);
      await freezeGoals(h.ctx);
      expect(await goalOf(id)).toEqual(kept);
    });

    /** Its time over, and its figures not kept yet. */
    const overdue = async (n: number): Promise<{ id: string; all: string[]; soon: Date }> => {
      const all = await people(n);
      const id = await send({ goal: { ...PAID, windowHours: 1 } });
      const soon = new Date(Date.now() + HOUR / 2);
      travel(26 * HOUR);
      return { id, all, soon };
    };
    const waits = () => new Promise((resolve) => setTimeout(resolve, 300));

    it('an event that is being written as they are kept is in them', async () => {
      const { id, all: [ada], soon } = await overdue(1);
      let kept: Promise<void>;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select 1 from email_contacts where id = ${ada!} for update`);
        await goalsReached(tx, ada!, { name: 'order_paid', params: {}, occurredAt: soon });
        kept = freezeGoals(h.ctx);
        await waits();
      });
      await kept!;
      expect((await sendingRow(h.ctx, id)).goalFigures).toMatchObject({ reached: 1 });
      expect((await c.read(id)).waves[0].figures.goalReached).toBe(1);
    });

    it.each(['an event', 'the news of an acceptance', 'the news of a bounce'])('%s that comes while they are being kept is in neither them nor the counters', async (what) => {
      if (what !== 'an event') fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      const { id, all: [ada], soon } = await overdue(1);
      const [message] = await stagedOf(h.ctx, id);
      if (what !== 'an event') {
        // Told before anybody knew that it had left.
        await did(ada!, soon);
        expect(message!.state).toBe('unknown');
      }
      let told: Promise<unknown>;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select 1 from email_sendings where id = ${id} for no key update`);
        told = what === 'an event' ? did(ada!, soon) : provider.happens(provider.event(what === 'the news of a bounce' ? 'bounced' : 'delivered', message!.id, { occurredAt: new Date(soon.getTime() - HOUR / 4).toISOString(), ...(what === 'the news of a bounce' ? { bounceClass: 'hard' } : {}) }));
        await waits();
        await tx.execute(sql`update email_sendings set goal_figures = '{"reached":0,"delivered":0,"share":null,"medianMinutes":null,"withoutUserId":0,"comparison":null}' where id = ${id}`);
      });
      await told!;
      expect((await messageTo(id, ada!)).goalReachedAt).toBeNull();
      expect((await c.read(id)).waves[0].figures).toMatchObject({ goalReached: 0, accepted: 1 });
    });

    it('one that cannot be kept leaves the others their turn', async () => {
      const { id } = await overdue(1);
      vi.useRealTimers();
      const other = await send({ goal: { ...PAID, windowHours: 1 } });
      travel(30 * HOUR);
      const [first] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_sendings limit 1`)).rows;
      await h.ctx.db.execute(sql.raw(`create function broken() returns trigger language plpgsql as $$ begin if new.id = '${first!.id}' then raise exception 'broken'; end if; return new; end $$`));
      await h.ctx.db.execute(sql`create trigger broken before update on email_sendings for each row execute function broken()`);
      try {
        await freezeGoals(h.ctx);
      } finally {
        await h.ctx.db.execute(sql`drop function broken cascade`);
      }
      const kept = [await sendingRow(h.ctx, id), await sendingRow(h.ctx, other)].filter(({ goalFigures }) => goalFigures !== null);
      expect(kept.map((row) => row.id)).toEqual([[id, other].find((one) => one !== first!.id)]);
    });

    it('a message that left long after its wave has its time whole', async () => {
      const [ada] = (await people(1)) as [string];
      const id = await send({ goal: { ...PAID, windowHours: 1 } }, false);
      await new SendingRunner(h.ctx).drain();
      const [message] = await stagedOf(h.ctx, id);
      await h.ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 hour' where id = ${message!.id}`);
      travel(3 * DAY);
      await freezeGoals(h.ctx);
      await h.ctx.db.execute(sql`update email_messages set not_before = now() where id = ${message!.id}`);
      await c.leave();
      await freezeGoals(h.ctx);
      expect((await goalOf(id)).final).toBe(false);
      travel(1_000);
      await did(ada);
      expect(await goalOf(id)).toMatchObject({ reached: 1, final: false });
      // The comparison keeps to the start of the wave.
      expect((await placeOf(id, ada)).goalReachedAt).toBeNull();
      travel(2 * DAY);
      await freezeGoals(h.ctx);
      expect(await goalOf(id)).toMatchObject({ reached: 1, final: true });
    });

    it('a goal still open keeps its messages, and refuses a shorter retention (EM-140)', async () => {
      await people(1);
      const id = await send({ goal: { ...PAID, windowHours: 2_160 } });
      const shorter = (messageMonths: number) => c.ask('PATCH', '', { retention: { messageMonths } });
      const refused = await shorter(3);
      expect([refused.statusCode, errorDetails(refused)[0]!.path]).toEqual([400, 'retention.messageMonths']);
      expect((await shorter(4)).statusCode).toBe(200);
      // An operator may have made it shorter all the same.
      await h.ctx.db.execute(sql`update email_databases set message_retention_months = 1`);
      await h.ctx.db.execute(sql`update email_messages set created_at = now() - interval '2 months', last_attempt_at = now() - interval '2 months'`);
      await runEmailRetention(h.ctx);
      expect(await stagedOf(h.ctx, id)).toHaveLength(1);
      travel(100 * DAY);
      await freezeGoals(h.ctx);
      await runEmailRetention(h.ctx);
      expect(await stagedOf(h.ctx, id)).toHaveLength(0);
      expect((await sendingRow(h.ctx, id)).goalFigures).toMatchObject({ reached: 0 });
      vi.useRealTimers();
      expect((await shorter(1)).statusCode).toBe(200);
    });

    it('one stopped before anybody was released holds nothing back', async () => {
      await people(1);
      const id = await send({ goal: { ...PAID, windowHours: 2_160 }, plan: { steps: [{ rest: true }], release: 'by_hand' } });
      await c.ok('POST', `/sendings/${id}/stop`);
      await c.leave();
      expect((await c.ask('PATCH', '', { retention: { messageMonths: 1 } })).statusCode).toBe(200);
    });
  });

  it('a follow-up has a goal and results of its own, and nobody held out', async () => {
    const [ada] = (await people(4)) as [string];
    fake.answer = ({ messages: [one] }) => (one!.to.address === 'p1@example.com' ? every([one], { outcome: 'rejected', diagnostic: 'No' }) : undefined);
    const id = await send({ holdoutPercent: 0 });
    fake.answer = () => undefined;
    const next = (await c.act(id, 'follow-up', { what: 'not_received' })).json();
    expect(next.draft).toMatchObject({ holdoutPercent: 0, goal: PAID });
    await c.ok('PATCH', `/campaigns/${next.id}`, { revision: next.revision, goal: { ...PAID, event: 'visited' } });
    await c.ok('POST', `/sendings/${next.id}/send`, { confirmRecipientCount: 1 });
    await c.leave();
    await did(ada, undefined, { name: 'visited' });
    expect([(await goalOf(id)).reached, await goalOf(next.id)]).toMatchObject([0, { reached: 1, comparison: null }]);
  });

  it('a segment of those who reached the goal of a sending, or of any (EM-064)', async () => {
    const all = await people(3);
    const [one, two] = [await send(), await send({ goal: { ...PAID, event: 'visited' } })];
    await did(all[0]!);
    await did(all[1]!, undefined, { name: 'visited' });
    const found = async (more: object) => (await c.ok('POST', '/segments/preview', { definition: { groups: [{ rules: [{ field: 'engagement', operator: 'reached_goal', days: 7, ...more }] }] } })).contacts.map(({ id }: { id: string }) => all.indexOf(id)).toSorted();
    expect([await found({}), await found({ sending: one }), await found({ sending: two }), await found({ list: c.listId })]).toEqual([[0, 1], [0], [1], [0, 1]]);
    travel(8 * DAY);
    expect(await found({})).toEqual([]);
  });
});
