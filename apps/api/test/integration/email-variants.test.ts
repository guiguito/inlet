import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailMessages, emailWaves } from '../../src/db/schema.js';
import { freezeGoals } from '../../src/services/email/goals.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { changeMessages } from '../../src/services/email/states.js';
import { dueWinner } from '../../src/services/email/variants.js';
import { errorCode, errorDetails } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { interrupted, mortal } from '../setup/interrupted.js';
import { countersAndTruth } from '../setup/mail.js';
import { addPeople, audienceOf, CONTENT, edition, sendingRow, stagedOf } from '../setup/sendings.js';

/** Tests of two versions (EM-617 to EM-619, Email Campaigns A.1 to A.3): on some before the others, who then receive the winner. */
describe('tests of two versions', () => {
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

  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const A = 'News for Ada';
  const B = 'Another subject';
  const GOAL = { source: 'custom', event: 'order_paid' };
  const people = (n: number, more = {}) => addPeople(h.ctx, c.id, n, { lists: [c.listId], ...more });
  const forward = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
  const testing = (more: object = {}) => ({ what: 'subject', b: { subjects: { en: B } }, ...more });
  const byRule = (by: 'goal' | 'clicks', afterHours = 4, more: object = {}) => testing({ choose: { by, afterHours }, ...more });
  const plan = (...percents: number[]) => ({ steps: [...percents.map((percent) => ({ percent })), { rest: true }] });
  const send = async (more: object = {}): Promise<string> => {
    const { id } = await c.write({ test: testing(), ...more });
    const { recipients } = await c.ok('POST', `/sendings/${id}/preflight`, {});
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: recipients });
    await c.leave();
    return id;
  };
  const wavesOf = async (id: string) => (await h.ctx.db.select().from(emailWaves).where(eq(emailWaves.sendingId, id)).orderBy(emailWaves.number)).map((wave) => wave.people);
  const subjects = (from = fake.accepted) => Object.fromEntries([...Map.groupBy(from, ({ subject }) => subject)].map(([subject, all]) => [subject, all.length]));
  const choose = (id: string, winner: 'a' | 'b', more: object = {}) => c.act(id, 'choose-variant', { winner, ...more });
  const testOf = async (id: string) => (await c.read(id)).test;
  /** Those of the test who got this version, in their order. */
  const readersOf = async (id: string, variant: 'a' | 'b') => (await audienceOf(h.ctx, id)).filter((one) => one.inTest && one.variant === variant && !one.heldOut).map(({ contactId }) => contactId);
  const did = async (contacts: string[]) => {
    for (const contactId of contacts) await c.ok('POST', '/events', { contact: { contactId }, name: 'order_paid' });
  };
  const once = (n: number) => {
    const to = fake.accepted.map(({ to: { address } }) => address);
    expect([to.length, new Set(to).size]).toEqual([n, n]);
  };
  const said = async (id: string) => (await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.subjectId, id)).orderBy(emailActivity.id)).filter(({ kind }) => kind === 'variant_chosen').map(({ details, actorUserId }) => ({ ...details, person: actorUserId !== null }));

  describe('the others wait for the winner', () => {
    it('with 20% tested and a plan of 5, 15, 30, nobody else receives anything before the choice', async () => {
      await people(1_000);
      const id = await send({ plan: plan(5, 15, 30) });
      expect(await wavesOf(id)).toEqual([50]);
      await c.heard(id);
      forward(4 * HOUR + 1_000);
      await c.leave();
      expect(await wavesOf(id)).toEqual([50, 150]);
      await c.heard(id);
      forward(100 * HOUR);
      await c.leave();
      expect(await wavesOf(id)).toEqual([50, 150]);
      once(200);
      expect(subjects()).toEqual({ [A]: 100, [B]: 100 });
      const read = await c.read(id);
      expect(read).toMatchObject({ state: 'sending', nextWave: { number: 3, people: 300, at: null }, test: { size: 200, waiting: true, winner: null, winnerBy: null, decidesAt: null } });

      // Its time has passed, so the next wave leaves with the choice.
      expect((await choose(id, 'b')).json()).toMatchObject({ test: { waiting: false, winner: 'b', winnerBy: 'person' } });
      await c.leave();
      expect(await wavesOf(id)).toEqual([50, 150, 300]);
      await c.heard(id);
      forward(4 * HOUR + 1_000);
      await c.leave();
      expect(await wavesOf(id)).toEqual([50, 150, 300, 500]);
      once(1_000);
      expect(subjects()).toEqual({ [A]: 100, [B]: 900 });
      expect((await c.read(id)).state).toBe('sent');
      expect((await audienceOf(h.ctx, id)).every(({ variant }) => variant !== null)).toBe(true);
      const { counted, truth } = await countersAndTruth(h.ctx, c.id);
      expect(counted).toEqual(truth);
      expect(await said(id)).toEqual([{ winner: 'b', by: 'person', person: true }]);
    }, 60_000);

    it('a person releases no further than the test, and then is told to choose first', async () => {
      await people(100);
      const id = await send({ plan: { ...plan(5), release: 'by_hand' } });
      const release = (body: object) => c.act(id, 'release', body);
      const refused = await choose(id, 'a');
      expect([refused.statusCode, errorCode(refused)]).toEqual([409, 'sending_state_conflict']);
      // Of more than the test holds, the number that is refused is the test's.
      expect(errorDetails(await release({ percent: 100, wave: 1, confirmRecipientCount: 100 }))).toMatchObject([{ message: '20' }]);
      expect((await release({ people: 15, wave: 1, confirmRecipientCount: 15 })).statusCode).toBe(200);
      await c.leave();
      expect(errorCode(await choose(id, 'a'))).toBe('sending_state_conflict');
      expect((await release({ percent: 50, wave: 2, confirmRecipientCount: 5 })).statusCode).toBe(200);
      await c.leave();
      once(20);
      const beyond = await release({ percent: 50, wave: 3, confirmRecipientCount: 50 });
      expect([beyond.statusCode, errorCode(beyond), errorDetails(beyond)]).toMatchObject([409, 'sending_state_conflict', [{ path: 'winner' }]]);
      expect((await choose(id, 'a')).statusCode).toBe(200);
      await c.leave();
      once(20);
      expect((await release({ percent: 100, wave: 3, confirmRecipientCount: 80 })).statusCode).toBe(200);
      await c.leave();
      once(100);
      expect(subjects()).toEqual({ [A]: 90, [B]: 10 });
    });

    it('the share is of those who can take part; a French reader of a test written only in English for B receives A, whichever wins', async () => {
      await people(40);
      const french = new Set(await people(10, { prefix: 'f', language: 'fr' }));
      const { id } = await c.write({ content: { ...CONTENT, fr: edition('Des nouvelles', 'Bonjour') }, test: testing({ sharePercent: 50 }) });
      const { checks } = await c.ok('POST', `/sendings/${id}/preflight`, {});
      expect(checks.find(({ check }: { check: string }) => check === 'languages').findings).toMatchObject([{ status: 'warning', language: 'fr', message: 'Version B is not written in fr: 10 people receive version A and take no part in the test.' }]);
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 50 });
      await c.leave();
      once(20);
      expect(subjects()).toEqual({ [A]: 10, [B]: 10 });
      await choose(id, 'b');
      await c.heard(id);
      forward(5 * HOUR);
      await c.leave();
      once(50);
      expect(subjects()).toEqual({ [A]: 10, [B]: 30, 'Des nouvelles': 10 });
      for (const { contactId, variant, wave } of await stagedOf(h.ctx, id)) if (french.has(contactId!)) expect([variant, wave]).toEqual(['a', 2]);
    });

    it('a test of the whole audience ends without a choice, which may still be recorded, once', async () => {
      await people(20);
      const id = await send({ test: testing({ sharePercent: 100 }) });
      once(20);
      expect(await c.read(id)).toMatchObject({ state: 'sent', test: { size: 20, waiting: false, winner: null } });
      expect((await choose(id, 'b')).json()).toMatchObject({ state: 'sent', nextWave: null, test: { winner: 'b' } });
      expect(errorCode(await choose(id, 'a'))).toBe('sending_state_conflict');
      await c.leave();
      once(20);
    });

    it('nor does one of everybody who can take part, when others read a language of one version', async () => {
      await people(20);
      await people(5, { prefix: 'f', language: 'fr' });
      const id = await send({ content: { ...CONTENT, fr: edition('Des nouvelles', 'Bonjour') }, test: byRule('goal', 1, { sharePercent: 100 }), goal: GOAL, plan: { ...plan(10), everyMinutes: 30 } });
      for (let n = 0; n < 4; n += 1) {
        await c.heard(id);
        forward(31 * MINUTE);
        await c.leave();
      }
      once(25);
      expect([await wavesOf(id), (await c.read(id)).state, (await testOf(id)).winner]).toEqual([[3, 17, 5], 'sent', null]);
    });

    it('nor when nobody but people held out would wait', async () => {
      await people(30);
      await people(30, { prefix: 'f', language: 'fr' });
      const id = await send({ content: { ...CONTENT, fr: edition('Des nouvelles', 'Bonjour') }, test: testing({ sharePercent: 100 }), holdoutPercent: 50, plan: { ...plan(50), everyMinutes: 30 } });
      expect((await audienceOf(h.ctx, id)).some(({ inTest, heldOut }) => heldOut && !inTest)).toBe(true);
      for (let n = 0; n < 4; n += 1) {
        await c.heard(id);
        forward(31 * MINUTE);
        await c.leave();
      }
      once(30);
      expect((await c.read(id)).state).toBe('sent');
    });

    it('nor when all who waited are deleted', async () => {
      await people(10);
      const id = await send({ test: testing({ sharePercent: 80 }) });
      once(8);
      const waiting = (await audienceOf(h.ctx, id)).filter(({ inTest }) => !inTest);
      expect(waiting).toHaveLength(2);
      for (const { contactId } of waiting) await c.ok('DELETE', `/contacts/${contactId}`);
      await c.leave();
      expect((await c.read(id)).state).toBe('sent');
    });

    it.each([['a person', testing({ sharePercent: 80 })], ['a rule', byRule('goal', 24, { sharePercent: 80 })]])('and readers of a language of one version then receive it by the plan, where %s was to choose', async (_, test) => {
      await people(10);
      await people(5, { prefix: 'f', language: 'fr' });
      const id = await send({ content: { ...CONTENT, fr: edition('Des nouvelles', 'Bonjour') }, goal: GOAL, test, plan: { ...plan(100), everyMinutes: 60 } });
      once(8);
      await c.heard(id);
      const waiting = (await audienceOf(h.ctx, id)).filter(({ inTest, variant }) => !inTest && variant === null);
      expect(waiting).toHaveLength(2);
      for (const { contactId } of waiting) await c.ok('DELETE', `/contacts/${contactId}`);
      // Not before the time of the plan, which its page says.
      await c.leave();
      once(8);
      const { waves, nextWave } = await c.read(id);
      expect(Date.parse(nextWave.at) - Date.parse(waves[0].handedOverAt)).toBe(HOUR);
      forward(HOUR + MINUTE);
      await c.leave();
      once(13);
      expect(await c.read(id)).toMatchObject({ state: 'sent', test: { waiting: false, winner: null } });
    });

    it('a test of 2 people', async () => {
      await people(2);
      const id = await send({ test: testing({ sharePercent: 100 }) });
      expect([subjects(), (await c.read(id)).state]).toEqual([{ [A]: 1, [B]: 1 }, 'sent']);
      // One that rounds to nobody tests nothing: everybody gets A, and nobody waits.
      fake.accepted.length = 0;
      const none = await send();
      expect([subjects(), (await c.read(none)).state, await testOf(none)]).toMatchObject([{ [A]: 2 }, 'sent', { size: 0, waiting: false, winner: null }]);
      expect(errorCode(await choose(none, 'a'))).toBe('sending_state_conflict');
    });

    it('those held out start with the wave of their place, the test’s and the others’', async () => {
      await people(100);
      const id = await send({ holdoutPercent: 50, test: testing({ sharePercent: 50 }), plan: { steps: [{ rest: true }], release: 'by_hand' } });
      // Somebody held out comes right after the test, and is not of its wave.
      const { testSize } = await sendingRow(h.ctx, id);
      const drawn = await audienceOf(h.ctx, id);
      const [next, held] = [drawn[testSize]!, drawn.find(({ heldOut, inTest }) => heldOut && !inTest)!];
      const move = (contact: string, place: number) => h.ctx.db.execute(sql`with moved as (update email_audience set place = ${place} where sending_id = ${id} and contact_id = ${contact}) update email_messages set place = ${place} where sending_id = ${id} and contact_id = ${contact}`);
      await move(next.contactId, held.place);
      await move(held.contactId, next.place);
      await c.ok('POST', `/sendings/${id}/release`, { people: 25, wave: 1, confirmRecipientCount: 25 });
      await c.leave();
      once(25);
      expect((await testOf(id)).figures).toMatchObject({ a: { accepted: 13 }, b: { accepted: 12 } });
      const audience = await audienceOf(h.ctx, id);
      expect(audience.filter(({ heldOut, inTest }) => heldOut && inTest).length).toBeGreaterThan(5);
      for (const { place, inTest, startedAt } of audience) expect([place, startedAt !== null]).toEqual([place, inTest]);
      await c.heard(id);
      await choose(id, 'b');
      await c.ok('POST', `/sendings/${id}/release`, { people: 25, wave: 2, confirmRecipientCount: 25 });
      await c.leave();
      once(50);
      const after = await audienceOf(h.ctx, id);
      expect(after.every(({ startedAt, heldOut, variant }) => startedAt !== null && (variant === null) === heldOut)).toBe(true);
    });

    it('each message says that it waits for the winner, and shows it once there is one', async () => {
      await people(10);
      const id = await send({ plan: { ...plan(10), release: 'by_hand' }, test: testing({ sharePercent: 50 }) });
      const waits = async () => (await stagedOf(h.ctx, id)).at(-1)!;
      const read = async () => c.ok('GET', `/messages/${(await waits()).id}`);
      expect((await read()).waitingFor).toEqual({ reason: 'winner', until: null });
      const first = (await stagedOf(h.ctx, id))[0]!;
      expect((await c.ok('GET', `/messages/${first.id}`)).waitingFor).toEqual({ reason: 'wave', until: null });
      await c.ok('POST', `/sendings/${id}/release`, { people: 5, wave: 1, confirmRecipientCount: 5 });
      await c.leave();
      await choose(id, 'b');
      expect((await read()).waitingFor).toEqual({ reason: 'wave', until: null });
      expect((await c.ok('GET', `/messages/${(await waits()).id}/content`)).content).toMatchObject({ subject: B });
    });
  });

  describe('a rule', () => {
    it('equal versions: not enough people to tell, and A leaves', async () => {
      await people(200);
      const id = await send({ goal: GOAL, test: byRule('goal', 4, { sharePercent: 40 }) });
      await c.heard(id);
      for (const variant of ['a', 'b'] as const) await did((await readersOf(id, variant)).slice(0, 8));
      const { handedOverAt } = (await c.read(id)).waves[0];
      const at = (await testOf(id)).decidesAt;
      expect(Date.parse(at) - Date.parse(handedOverAt)).toBe(4 * HOUR);
      forward(Date.parse(at) - Date.now() - MINUTE);
      await c.leave();
      once(80);
      forward(2 * MINUTE);
      await c.leave();
      once(200);
      expect(subjects()).toEqual({ [A]: 160, [B]: 40 });
      expect(await c.read(id)).toMatchObject({ state: 'sent', test: { winner: 'a', winnerBy: 'unclear', note: 'Not enough people to tell the versions apart, so version A leaves.', goal: { a: { count: 8, of: 40 }, b: { count: 8, of: 40 }, difference: 0, clear: false } } });
      expect(await said(id)).toEqual([{ winner: 'a', by: 'unclear', rule: 'goal', a: { count: 8, of: 40 }, b: { count: 8, of: 40 }, person: false }]);
    });

    it('fewer than 30 people for a version tell nothing, whatever the difference', async () => {
      await people(100);
      const id = await send({ goal: GOAL, test: byRule('goal', 1, { sharePercent: 58 }) });
      await c.heard(id);
      await did(await readersOf(id, 'b'));
      forward(5 * HOUR);
      await c.leave();
      expect(await testOf(id)).toMatchObject({ winner: 'a', winnerBy: 'unclear', goal: { a: { count: 0, of: 29 }, b: { count: 29, of: 29 }, difference: null, clear: null } });
    });

    it.each(['a', 'b'] as const)('a clear winner by goal goes to the rest: %s', async (winner) => {
      await people(200);
      const id = await send({ goal: GOAL, test: byRule('goal', 24, { sharePercent: 50 }) });
      await c.heard(id);
      const other = winner === 'a' ? 'b' : 'a';
      await did((await readersOf(id, winner)).slice(0, 25));
      await did((await readersOf(id, other)).slice(0, 5));
      forward(23 * HOUR);
      await c.leave();
      once(100);
      forward(2 * HOUR);
      await c.leave();
      once(200);
      expect(subjects()).toEqual({ [winner === 'a' ? A : B]: 150, [winner === 'a' ? B : A]: 50 });
      const test = await testOf(id);
      expect(test).toMatchObject({ winner, winnerBy: 'rule', note: null, goal: { [winner]: { count: 25, of: 50 }, [other]: { count: 5, of: 50 }, clear: true } });
      expect(test.goal.difference).toBeCloseTo(winner === 'b' ? 0.4 : -0.4);
    });

    it('only who received it counts: whoever reached the goal though their message bounced does not', async () => {
      await people(200);
      const id = await send({ goal: GOAL, test: byRule('goal', 24, { sharePercent: 100 }), guard: null });
      const mine = await readersOf(id, 'b');
      const messages = await stagedOf(h.ctx, id);
      await h.ctx.db.update(emailMessages).set({ deliveredAt: new Date() }).where(sql`sending_id = ${id} and not contact_id = any(${sql.param(mine.slice(0, 3))}::text[])`);
      await did(mine.slice(0, 5));
      expect(messages).toHaveLength(200);
      expect((await testOf(id)).goal).toMatchObject({ a: { count: 0, of: 100 }, b: { count: 2, of: 97 } });
    });

    it('a rule by clicks is refused where nobody is tracked individually, or too few', async () => {
      const all = await people(200);
      const { id } = await c.write({ test: byRule('clicks', 4, { sharePercent: 40 }) });
      const refusal = async () => {
        const { sendable, checks } = await c.ok('POST', `/sendings/${id}/preflight`, {});
        return [sendable, checks.find(({ check }: { check: string }) => check === 'audience').findings.filter(({ status }: { status: string }) => status === 'failure').map(({ message }: { message: string }) => message)];
      };
      const words = 'A rule by clicks counts only people tracked individually, and needs 30 of them for each version.';
      expect(await refusal()).toEqual([false, [expect.stringContaining(`${words} Nobody is tracked individually here.`)]]);
      const answer = await c.act(id, 'send', { confirmRecipientCount: 200 });
      expect([errorCode(answer), errorDetails(answer)]).toMatchObject(['preflight_failed', [{ path: 'audience' }]]);
      await c.ok('PATCH', '', { tracking: { clicks: 'individual' } });
      const agree = (n: number) => h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where id = any(${sql.param(all.slice(0, n))}::text[])`);
      // Forty for each version, of whom so many agreed.
      await agree(145);
      expect(await refusal()).toEqual([false, [expect.stringContaining(`${words} About 29 are expected.`)]]);
      // Those who read a language of one version agreed for nothing.
      const french = await people(100, { prefix: 'f', language: 'fr' });
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where id = any(${sql.param(french)}::text[])`);
      const { revision: read } = await c.read(id);
      await c.ok('PATCH', `/campaigns/${id}`, { revision: read, content: { ...CONTENT, fr: edition('Des nouvelles', 'Bonjour') } });
      expect(await refusal()).toEqual([false, [expect.stringContaining(`${words} About 29 are expected.`)]]);
      await agree(150);
      expect(await refusal()).toEqual([true, []]);
      const { revision } = await c.read(id);
      await c.ok('PATCH', `/campaigns/${id}`, { revision, tracking: { clicks: 'total', opens: 'off' } });
      expect((await refusal())[0]).toBe(false);
    });

    it('by clicks, of those tracked individually', async () => {
      await people(200);
      await c.ok('PATCH', '', { tracking: { clicks: 'individual' } });
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
      const id = await send({ test: byRule('clicks', 4, { sharePercent: 50 }) });
      await c.heard(id);
      const click = async (contacts: string[]) => {
        const ids = (await stagedOf(h.ctx, id)).filter(({ contactId }) => contacts.includes(contactId!)).map((message) => message.id);
        await h.ctx.db.transaction((tx) => changeMessages(tx, ids, () => ({ firstClickedAt: new Date() })));
      };
      await click((await readersOf(id, 'b')).slice(0, 20));
      await click((await readersOf(id, 'a')).slice(0, 4));
      forward(4 * HOUR + 1_000);
      await c.leave();
      expect(await testOf(id)).toMatchObject({ winner: 'b', winnerBy: 'rule', goal: null, clicks: { a: { count: 4, of: 50 }, b: { count: 20, of: 50 }, clear: true } });
      expect(await said(id)).toMatchObject([{ rule: 'clicks', by: 'rule' }]);
      expect(subjects()).toEqual({ [A]: 50, [B]: 150 });
    });

    it('by goal needs a goal, and one on a product event is refused with it', async () => {
      await people(10);
      const { id } = await c.write({ test: byRule('goal') });
      expect(errorDetails(await c.act(id, 'send', { confirmRecipientCount: 10 }))).toMatchObject([{ path: 'audience', message: 'The winner is chosen by goal, and there is no goal. Set one, or choose the winner another way.' }]);
      const { id: product } = await c.write({ test: byRule('goal'), goal: { source: 'analytics', event: 'bought' } });
      expect(errorDetails(await c.act(product, 'send', { confirmRecipientCount: 10 }))).toMatchObject([{ path: 'goal' }]);
    });

    it('a person chooses before the rule, and the rule then does nothing', async () => {
      await people(200);
      const id = await send({ goal: GOAL, test: byRule('goal', 24, { sharePercent: 50 }), plan: { ...plan(50), everyMinutes: 60 } });
      await c.heard(id);
      await did((await readersOf(id, 'b')).slice(0, 40));
      expect((await choose(id, 'a')).statusCode).toBe(200);
      expect((await testOf(id)).decidesAt).toBeNull();
      forward(48 * HOUR);
      await c.leave();
      expect(await testOf(id)).toMatchObject({ winner: 'a', winnerBy: 'person' });
      expect(subjects()).toEqual({ [A]: 150, [B]: 50 });
      expect(await said(id)).toHaveLength(1);
    });

    it('counts from the last wave of the test, and from the last of it to wake', async () => {
      await people(100);
      const id = await send({ goal: GOAL, test: byRule('goal', 2, { sharePercent: 40 }), plan: { ...plan(20), everyMinutes: 60 } });
      await c.heard(id);
      expect((await testOf(id)).decidesAt).toBeNull();
      const [first] = await stagedOf(h.ctx, id);
      forward(61 * MINUTE);
      await c.leave();
      once(40);
      await c.heard(id);
      const second = Date.now();
      expect(Date.parse((await testOf(id)).decidesAt)).toBeGreaterThanOrEqual(second + 2 * HOUR);
      // One of the first wave sleeps meanwhile.
      const asleep = (patch: object) => h.ctx.db.update(emailMessages).set(patch).where(eq(emailMessages.id, first!.id));
      await asleep({ state: 'queued', waitReason: 'quiet_hours', notBefore: new Date(Date.now() + 1_000 * HOUR) });
      expect((await testOf(id)).decidesAt).toBeNull();
      forward(9 * HOUR);
      await c.leave();
      expect((await testOf(id)).winner).toBeNull();
      const woke = new Date();
      await asleep({ state: 'delivered', waitReason: null, lastAttemptAt: woke });
      expect(Date.parse((await testOf(id)).decidesAt)).toBe(woke.getTime() + 2 * HOUR);
      forward(HOUR);
      await c.leave();
      expect((await testOf(id)).winner).toBeNull();
      forward(HOUR + MINUTE);
      await c.leave();
      expect((await testOf(id)).winner).toBe('a');
      once(100);
    });
  });

  describe('its figures', () => {
    it('what leaves after the choice is not in the figures of the test', async () => {
      await people(200);
      const id = await send({ goal: { ...GOAL, windowHours: 24 }, test: testing({ sharePercent: 40 }) });
      await c.heard(id);
      await did((await readersOf(id, 'b')).slice(0, 10));
      const before = await testOf(id);
      expect(before).toMatchObject({ figures: { a: { accepted: 40, delivered: 40, goalReached: 0 }, b: { accepted: 40, delivered: 40, goalReached: 10 } }, goal: { b: { count: 10, of: 40 }, difference: 0.25, clear: true } });
      await choose(id, 'b');
      forward(5 * HOUR);
      await c.leave();
      once(200);
      await c.heard(id);
      const tested = new Set((await audienceOf(h.ctx, id)).filter(({ inTest }) => inTest).map(({ contactId }) => contactId));
      const others = (await stagedOf(h.ctx, id)).flatMap(({ contactId }) => (tested.has(contactId!) ? [] : [contactId!]));
      forward(1_000);
      await did(others.slice(0, 30));
      const after = await c.read(id);
      expect([after.test.figures, after.test.goal, after.goal.reached]).toEqual([before.figures, before.goal, 40]);
      // Kept with the figures of the goal, once its messages are gone.
      forward(72 * HOUR);
      await freezeGoals(h.ctx);
      await h.ctx.db.execute(sql`delete from email_messages where sending_id = ${id}`);
      expect((await testOf(id)).goal).toEqual(before.goal);
    });
  });

  describe('what holds a campaign holds it all the same', () => {
    const waiting = async (more: object = {}) => {
      await people(100);
      const id = await send({ goal: GOAL, test: byRule('goal', 1, { sharePercent: 50 }), plan: { ...plan(50), everyMinutes: 30 }, ...more });
      once(50);
      return id;
    };

    it('a pause: a choice releases nothing, and the rule waits', async () => {
      const id = await waiting();
      await c.heard(id);
      await c.ok('POST', `/sendings/${id}/pause`, {});
      forward(3 * HOUR);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'paused', test: { winner: null } });
      expect((await choose(id, 'b')).json()).toMatchObject({ state: 'paused', test: { winner: 'b' } });
      await c.leave();
      once(50);
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await c.leave();
      once(100);
      expect(subjects()).toEqual({ [A]: 25, [B]: 75 });
    });

    it('a next wave on hold: the rule decides, and the wave waits for its person', async () => {
      const id = await waiting();
      await c.heard(id);
      await c.ok('POST', `/sendings/${id}/hold`);
      forward(3 * HOUR);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'held', held: { reason: 'wave_held' }, test: { winner: 'a' } });
      once(50);
      expect((await c.act(id, 'release', { percent: 100, wave: 2, confirmRecipientCount: 50 })).statusCode).toBe(200);
      await c.leave();
      once(100);
    });

    it('the guard, whose pause no choice ends', async () => {
      const id = await waiting();
      await c.heard(id, { bounced: 12 });
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'paused', paused: { by: 'guard' }, test: { winner: null } });
      await choose(id, 'b');
      forward(3 * HOUR);
      await c.leave();
      expect((await c.read(id)).state).toBe('paused');
      once(50);
    });

    it('silence: no rule decides on what nobody heard of, and it is held for a person', async () => {
      const id = await waiting();
      forward(HOUR + MINUTE);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'sending', test: { winner: null } });
      forward(HOUR);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'held', held: { reason: 'events_missing', details: { accepted: 50, silent: 50 } }, test: { winner: null } });
      forward(24 * HOUR);
      await c.leave();
      expect((await testOf(id)).winner).toBeNull();
      expect(errorDetails(await c.act(id, 'release', { percent: 100, wave: 2, confirmRecipientCount: 50 }))).toMatchObject([{ path: 'winner' }]);
      await choose(id, 'b');
      await c.leave();
      expect((await c.read(id)).state).toBe('held');
      once(50);
      await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 50 });
      await c.leave();
      once(100);
    });

    it('held for silence, it is looked at for the price of its counters, and decided once the news come', async () => {
      const id = await waiting();
      forward(3 * HOUR);
      await c.leave();
      const row = await sendingRow(h.ctx, id);
      expect(row.heldReason).toBe('events_missing');
      const asked = vi.spyOn(h.ctx.db, 'execute');
      try {
        expect(await dueWinner(h.ctx.db, row)).toBeNull();
        // Its last wave, and the sums of its counters.
        expect(asked.mock.calls).toHaveLength(2);
      } finally {
        asked.mockRestore();
      }
      await c.heard(id);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'held', test: { winner: 'a', winnerBy: 'unclear' } });
      once(50);
    });

    it('nothing accepted: it is held, and not decided', async () => {
      await people(100);
      fake.answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'No' });
      await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...fake.capabilities, batch: { ...fake.capabilities.batch, refusedWhole: false } })}::jsonb`);
      const id = await send({ goal: GOAL, test: byRule('goal', 1), plan: { ...plan(20), everyMinutes: 30 } });
      forward(3 * HOUR);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'held', held: { reason: 'events_missing', details: { accepted: 0, failed: 20 } }, test: { winner: null } });
    });

    it('stopped while it waits: the others receive nothing, and the choice may be recorded', async () => {
      const id = await waiting();
      await c.ok('POST', `/sendings/${id}/stop`);
      await c.leave();
      expect((await choose(id, 'b')).json()).toMatchObject({ state: 'stopped', nextWave: null, test: { winner: 'b' } });
      forward(9 * HOUR);
      await c.leave();
      once(50);
      expect((await sendingRow(h.ctx, id)).nextWaveAt).toBeNull();
    });
  });

  describe('who chooses', () => {
    it('two people at once: one, and the other is told; a key only while key sending is on (EM-150)', async () => {
      await people(20);
      const id = await send();
      const byKey = () => c.byKey('POST', `/sendings/${id}/choose-variant`, { winner: 'a' });
      expect(errorCode(await byKey())).toBe('key_sending_disabled');
      const answers = await Promise.all([choose(id, 'a'), choose(id, 'b'), choose(id, 'b')]);
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([200, 409, 409]);
      const won = answers.find(({ statusCode }) => statusCode === 200)!.json().test.winner as string;
      expect([(await testOf(id)).winner, (await said(id)).length]).toEqual([won, 1]);
      const other = await send();
      await c.ok('PATCH', '', { keySending: true });
      expect((await c.byKey('POST', `/sendings/${other}/choose-variant`, { winner: 'a' })).json()).toMatchObject({ startedBy: { kind: 'key' }, test: { winner: 'a' } });
    });

    it('nothing to choose: without a test, before it leaves, or a version there is not', async () => {
      await people(4);
      const none = await send({ test: null });
      const { id: draft } = await c.write({ test: testing() });
      expect([errorCode(await choose(none, 'a')), errorCode(await choose(draft, 'a')), errorCode(await c.act(none, 'choose-variant', { winner: 'c' })), await testOf(none), await testOf(draft)]).toEqual(['sending_state_conflict', 'sending_state_conflict', 'validation_failed', null, null]);
    });

    it('a person chooses, or the runner dies, at any transaction of the one that decides: one winner, each person once', async () => {
      await people(12);
      const log = { ...h.ctx.log, error: () => undefined } as never;
      const begun = async () => {
        fake.accepted.length = 0;
        const id = await send({ goal: GOAL, test: byRule('goal', 1, { sharePercent: 50 }), plan: { ...plan(50), everyMinutes: 1 } });
        await c.heard(id);
        forward(HOUR + MINUTE);
        return id;
      };
      const ends = async (id: string, by: string[]) => {
        await c.leave();
        once(12);
        const { winner, winnerBy } = await testOf(id);
        expect(by).toContain(winnerBy);
        const expected = winner === 'a' ? [9, 3] : [3, 9];
        const { [A]: a = 0, [B]: b = 0 } = subjects();
        expect([a, b]).toEqual(expected);
        expect([await said(id), await wavesOf(id)]).toMatchObject([[{ winner }], [6, 6]]);
      };
      for (let at = 1; ; at += 1) {
        const id = await begun();
        const other = interrupted(h.ctx, at, () => choose(id, 'b'));
        await drainSendings(other.ctx);
        await ends(id, ['person', 'unclear']);
        if (other.count() < at) break;
      }
      // Stopped, it is not decided any more.
      for (let at = 1; ; at += 1) {
        const id = await begun();
        const other = interrupted(h.ctx, at, () => c.ok('POST', `/sendings/${id}/stop`));
        await drainSendings(other.ctx);
        const kinds = (await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.subjectId, id)).orderBy(emailActivity.id)).map(({ kind }) => kind);
        expect(kinds.slice(kinds.indexOf('sending_stopped')), `at ${at}`).not.toContain('variant_chosen');
        await c.act(id, 'stop');
        await c.leave();
        if (other.count() < at) break;
      }
      for (const afterCommit of [false, true]) {
        for (let at = 1; at <= 5; at += 1) {
          const id = await begun();
          await drainSendings({ ...mortal(h.ctx, at, afterCommit), log }).catch(() => undefined);
          await ends(id, ['unclear']);
        }
      }
    }, 120_000);
  });

  describe('changes and copies', () => {
    it('once started, the test does not change, and a duplicate has it without its result', async () => {
      await people(10);
      const id = await send();
      const { revision } = await c.read(id);
      const refused = await c.ask('PATCH', `/campaigns/${id}`, { revision, test: null });
      expect([errorCode(refused), errorDetails(refused)]).toMatchObject(['sending_state_conflict', [{ path: 'test' }]]);
      await choose(id, 'b');
      expect(await c.ok('POST', `/campaigns/${id}/duplicate`)).toMatchObject({ state: 'draft', test: null, draft: { test: { what: 'subject' } } });
    });

    const over = async (more: object, winner: 'a' | 'b' | null) => {
      const id = await send({ test: testing({ sharePercent: 50 }), ...more });
      if (winner) await choose(id, winner);
      await c.ok('POST', `/sendings/${id}/stop`);
      await c.leave();
      return c.ok('POST', `/sendings/${id}/follow-up`, { what: 'not_released' });
    };

    it('a follow-up sends the winner, with the languages only the other has, and A without one', async () => {
      await people(20);
      await people(2, { prefix: 'f', language: 'fr' });
      const content = { ...CONTENT, fr: edition('Des nouvelles', 'Bonjour') };
      const subjectsOf = ({ draft }: { draft: { content: Record<string, { subject: string }>; test: unknown } }) => [draft.test, Object.fromEntries(Object.entries(draft.content).map(([language, one]) => [language, one.subject]))];
      const plain = { en: CONTENT.en.subject, fr: 'Des nouvelles' };
      expect(subjectsOf((await over({ content }, 'a')) as never)).toEqual([null, plain]);
      expect(subjectsOf((await over({ content }, null)) as never)).toEqual([null, plain]);
      const next = await over({ content }, 'b');
      expect(subjectsOf(next as never)).toEqual([null, { en: B, fr: 'Des nouvelles' }]);
      fake.accepted.length = 0;
      await c.ok('POST', `/sendings/${next.id}/send`, { confirmRecipientCount: 12 });
      await c.leave();
      expect(subjects()).toEqual({ [B]: 10, 'Des nouvelles': 2 });
    });

    it('the winner may be a sender name, or a content', async () => {
      await people(20);
      const named = await over({ test: { what: 'sender_name', b: { senderName: 'Ada of Harbour' }, sharePercent: 50 } }, 'b');
      expect(named.draft).toMatchObject({ test: null, senderName: 'Ada of Harbour' });
      fake.accepted.length = 0;
      await c.ok('POST', `/sendings/${named.id}/send`, { confirmRecipientCount: 10 });
      await c.leave();
      expect(new Set(fake.accepted.map(({ from }) => from.name))).toEqual(new Set(['Ada of Harbour']));
      const written = await over({ test: { what: 'content', b: { content: { en: edition('Second', 'Other words') } }, sharePercent: 50 } }, 'b');
      expect(written.draft).toMatchObject({ test: null, senderName: null, content: { en: { subject: 'Second' } } });
    });
  });
});
