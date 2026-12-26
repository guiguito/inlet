import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { emailActivity, emailMessages, emailSendings, type EmailMessageRow } from '../../src/db/schema.js';
import { overCap } from '../../src/services/email/cap.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { stageMessages } from '../../src/services/email/staging.js';
import { asAdmin, errorCode } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, FAKE_CAPABILITIES, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { interrupted } from '../setup/interrupted.js';
import { countersAndTruth, databaseRow, deliver, messagesOf } from '../setup/mail.js';
import { addPeople, audienceOf, CONTENT, draw, stagedOf, startedSending } from '../setup/sendings.js';

/** The frequency cap (EM-620, EM-622, EM-623): two sendings cannot pass it together, and nobody is passed over in silence. */
describe('the frequency cap', () => {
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

  const DAY = 86_400_000;
  const people = (n: number, prefix = 'p') => addPeople(h.ctx, c.id, n, { prefix, lists: [c.listId] });
  const cap = (messages: number, days = 7) => c.ok('PATCH', '/limits', { frequencyCap: { messages, days } });
  const forward = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
  const count = async (id: string) => (await c.ok('POST', `/sendings/${id}/preflight`, {})).recipients as number;
  /** Written, and sent to as many people as pre-flight says. */
  const send = async (more: object = {}, leaves = true): Promise<string> => {
    const { id } = await c.write(more);
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: await count(id) });
    if (leaves) await c.leave();
    return id;
  };
  const states = async (id: string) => {
    const found: Record<string, number> = {};
    for (const { state, stateReason } of await stagedOf(h.ctx, id)) found[stateReason ?? state] = (found[stateReason ?? state] ?? 0) + 1;
    return found;
  };
  const to = () => fake.accepted.map(({ to: { address } }) => address).toSorted();

  describe('counts', () => {
    it('one issue that counts and one campaign, and the next campaign skips the person and says so', async () => {
      await people(1);
      await cap(2);
      await h.ctx.db.execute(sql`insert into email_newsletters (id, email_database_id, list_id, name, slug, timezone, default_language, frequency_cap) values ('nwl_1', ${c.id}, ${c.listId}, 'Notes', 'notes', 'UTC', 'en', true)`);
      await startedSending(h.ctx, c.id, { listId: c.listId, senderId: c.senderId }, { id: 'iss_1', kind: 'issue', newsletterId: 'nwl_1', slug: 'one', confirmedCount: 1 });
      await c.leave();
      await send();
      expect(to()).toHaveLength(2);
      await people(1, 'new');
      const third = await send();
      expect(await states(third)).toEqual({ accepted: 1, frequency_cap: 1 });
      const { messages } = await c.ok('POST', '/messages/search', { sendingId: third, state: 'skipped' });
      expect(messages).toMatchObject([{ to: 'p1@example.com', state: 'skipped', reason: 'frequency_cap', waitingFor: null }]);
      expect((await c.read(third)).waves).toMatchObject([{ people: 2, figures: { accepted: 1, skippedFrequencyCap: 1 } }]);
      const { counted, truth } = await countersAndTruth(h.ctx, c.id);
      expect(counted).toEqual(truth);
    });

    it('an issue of a newsletter that did not choose it neither counts nor is skipped', async () => {
      await people(1);
      await cap(1);
      await h.ctx.db.execute(sql`insert into email_newsletters (id, email_database_id, list_id, name, slug, timezone, default_language) values ('nwl_1', ${c.id}, ${c.listId}, 'Notes', 'notes', 'UTC', 'en')`);
      const issue = (id: string) => startedSending(h.ctx, c.id, { listId: c.listId, senderId: c.senderId }, { id, kind: 'issue', newsletterId: 'nwl_1', slug: id.replace('_', '-'), confirmedCount: 1 });
      await issue('iss_1');
      await c.leave();
      expect(await states(await send())).toEqual({ accepted: 1 });
      await issue('iss_2');
      await c.leave();
      expect(await states('iss_2')).toEqual({ accepted: 1 });
    });

    it('two campaigns at the same moment: only one passes', async () => {
      await people(60);
      await cap(1);
      fake.latencyMs = 5;
      const [one, two] = [await send({}, false), await send({}, false)];
      await drainSendings(h.ctx);
      await Promise.all([deliver(h.ctx), deliver(h.ctx), deliver(h.ctx)]);
      expect([to().length, new Set(to()).size]).toEqual([60, 60]);
      const [a, b] = [await states(one), await states(two)];
      const sum = (what: string) => (a[what] ?? 0) + (b[what] ?? 0);
      expect([sum('accepted'), sum('frequency_cap')]).toEqual([60, 60]);
    });

    it.each([1, 2, 3, 4])('and one that leaves whole before transaction %i of the queue that has the other', async (at) => {
      await people(1);
      await cap(1);
      const [one, two] = [await send({}, false), await send({}, false)];
      await drainSendings(h.ctx);
      await h.ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 hour' where sending_id = ${two}`);
      const { ctx } = interrupted(h.ctx, at, async () => {
        await h.ctx.db.execute(sql`update email_messages set not_before = now() where sending_id = ${two}`);
        await deliver(h.ctx);
      });
      await deliver(ctx);
      await deliver(h.ctx);
      expect(to()).toHaveLength(1);
      expect([await states(one), await states(two)].map((found) => Object.keys(found)[0]).toSorted()).toEqual(['accepted', 'frequency_cap']);
    });

    it('an exempt campaign passes, and counts for the next', async () => {
      await people(1);
      await cap(1);
      expect(await states(await send({ capExempt: true }))).toEqual({ accepted: 1 });
      expect(await states(await send({ capExempt: true }))).toEqual({ accepted: 1 });
      const { id } = await c.write();
      expect(await count(id)).toBe(0);
    });

    it('service, transactional, confirmations and tests are outside', async () => {
      await people(1);
      await cap(1);
      expect(await states(await send())).toEqual({ accepted: 1 });
      const service = await c.write({ stream: 'service', listId: null });
      await c.ok('POST', `/sendings/${service.id}/send`, { confirmRecipientCount: 1, promotesNothing: true });
      const { id: other } = await c.ok('POST', '/lists', { name: 'Other', key: 'other', doubleOptIn: true });
      expect((await c.ok('POST', '/contacts', { address: 'p1@example.com', subscriptions: [{ list: other }] })).subscriptions).toContainEqual(expect.objectContaining({ state: 'pending' }));
      await c.act(service.id, 'test', { to: ['p1@example.com'] });
      await c.ok('POST', '/messages', { to: 'p1@example.com', content: { en: { format: 'html', subject: 'Receipt', html: '<p>Paid</p>', text: 'Paid' } } });
      await c.leave();
      const all = await messagesOf(h.ctx, c.id);
      expect(all.map(({ sendingKind, stream, state }) => `${sendingKind} ${stream} ${state}`).toSorted()).toEqual(['campaign marketing accepted', 'campaign service accepted', 'confirmation transactional accepted', 'test transactional accepted', 'transactional transactional accepted']);
      // None of them counts: with room for one more, the next campaign passes.
      await cap(2);
      expect(await states(await send())).toEqual({ accepted: 1 });
    });

    /** Each state a message of another campaign may be in, for one person each. */
    it('an unknown outcome counts, a failure does not', async () => {
      const cases: [string, boolean, Partial<EmailMessageRow>][] = [
        ['being handed over', true, { state: 'sending', batchId: 'b' }],
        ['put off by the server, and claimed again', false, { state: 'sending' }],
        ['taken', true, { state: 'accepted' }],
        ['delivered', true, { state: 'delivered' }],
        ['bounced', true, { state: 'bounced' }],
        ['nobody knows', true, { state: 'unknown' }],
        ['refused', false, { state: 'failed' }],
        ['put off by the server', false, { state: 'queued' }],
        ['put off, then stopped', false, { state: 'canceled' }],
        ['put off, then skipped', false, { state: 'skipped' }],
        ['unknown, and waiting to go again', true, { state: 'queued', repeatedAt: new Date() }],
        ['unknown, sent again and refused', true, { state: 'failed', repeatedAt: new Date() }],
        ['nobody knows since a backup, before any attempt', true, { state: 'unknown', lastAttemptAt: null, attempts: 0, stateAt: new Date() }],
        ['the same, eight days ago', false, { state: 'unknown', lastAttemptAt: null, attempts: 0, stateAt: new Date(Date.now() - 8 * DAY) }],
        ['never attempted', false, { state: 'pending', lastAttemptAt: null, attempts: 0 }],
        ['attempted a week ago, less a minute', true, { state: 'accepted', lastAttemptAt: new Date(Date.now() - 7 * DAY + 60_000) }],
        ['attempted a week and a minute ago', false, { state: 'accepted', lastAttemptAt: new Date(Date.now() - 7 * DAY - 60_000) }],
        ['put off ten days ago, taken today', true, { state: 'accepted', firstAttemptAt: new Date(Date.now() - 10 * DAY) }],
        ['through the test connection', false, { state: 'accepted', onTestConnection: true }],
        ['outside the cap', false, { state: 'accepted', countsTowardCap: false }],
      ];
      const ids = await people(cases.length);
      const first = await startedSending(h.ctx, c.id, { listId: c.listId, senderId: c.senderId });
      const second = await startedSending(h.ctx, c.id, { listId: c.listId, senderId: c.senderId });
      for (const id of [first, second]) {
        await draw(h.ctx, id);
        await stageMessages(h.ctx, id);
      }
      for (const [i, [, , change]] of cases.entries()) {
        await h.ctx.db.update(emailMessages).set({ attempts: 1, firstAttemptAt: new Date(), lastAttemptAt: new Date(), onTestConnection: false, ...change }).where(and(eq(emailMessages.sendingId, first), eq(emailMessages.contactId, ids[i]!)));
      }
      await cap(1);
      const database = await databaseRow(h.ctx, c.id);
      const over = async (sending: string) => {
        const rows = await stagedOf(h.ctx, sending);
        const found = await h.ctx.db.transaction((tx) => overCap(tx, database, rows));
        return cases.filter((_, i) => found.has(rows.find(({ contactId }) => contactId === ids[i])!.id)).map(([what]) => what);
      };
      expect(await over(second)).toEqual(cases.filter(([, counts]) => counts).map(([what]) => what));
      // None is over the cap for itself, sent again or not.
      expect(await over(first)).toEqual([]);
    });

    it('a message sent again counts once, and one that failed leaves room', async () => {
      await people(1);
      await cap(2);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'No answer' });
      const { id } = await c.write({ plan: { steps: [{ rest: true }] } });
      await people(1, 'later');
      await c.ok('PATCH', `/campaigns/${id}`, { revision: 0, plan: { steps: [{ people: 1 }, { rest: true, release: 'by_hand' }] } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 2 });
      await c.leave();
      fake.answer = () => undefined;
      await c.ok('POST', `/sendings/${id}/retry-failures`, { mayReceiveTwice: true, confirmRecipientCount: 1 });
      await c.leave();
      const [again] = (await stagedOf(h.ctx, id)).filter(({ state }) => state === 'accepted');
      expect(again).toMatchObject({ contactId: expect.any(String) as string });
      const address = again!.address!;
      await send({ name: 'Second' });
      expect(to().filter((one) => one === address)).toHaveLength(2);
      await send({ name: 'Third' });
      expect(to().filter((one) => one === address)).toHaveLength(2);
    });

    it('one nobody knew of, sent again when others have filled the cap, stays unknown and says why', async () => {
      await people(2);
      await cap(1);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'No answer' });
      const id = await send({ plan: { steps: [{ people: 1 }, { rest: true, release: 'by_hand' }] } });
      fake.answer = () => undefined;
      await send({ capExempt: true });
      await c.ok('POST', `/sendings/${id}/retry-failures`, { mayReceiveTwice: true, confirmRecipientCount: 1 });
      await c.leave();
      const [again] = (await stagedOf(h.ctx, id)).filter(({ place }) => place === 1);
      expect(again).toMatchObject({ state: 'unknown', stateReason: 'frequency_cap' });
      expect(to()).toHaveLength(2);
    });

    it('whoever was marked at the draw is skipped, whatever the message counts for', async () => {
      await people(1);
      const id = await startedSending(h.ctx, c.id, { listId: c.listId, senderId: c.senderId }, { confirmedCount: 1 });
      await drainSendings(h.ctx);
      await h.ctx.db.execute(sql`update email_audience set capped = true where sending_id = ${id}`);
      await h.ctx.db.execute(sql`update email_messages set counts_toward_cap = false where sending_id = ${id}`);
      await c.leave();
      expect(await states(id)).toEqual({ frequency_cap: 1 });
    });

    it('nothing is counted of a contact that was deleted: added again, they are somebody else', async () => {
      const [id] = await people(1);
      await people(1, 'q');
      await cap(1);
      const [one, two] = [await send(), await send({}, false).catch(() => null)];
      expect([await states(one), two]).toEqual([{ accepted: 2 }, null]);
      await c.ok('DELETE', `/contacts/${id}`);
      await people(1);
      expect(await states(await send())).toEqual({ accepted: 1, frequency_cap: 1 });
      expect(to().filter((address) => address === 'p1@example.com')).toHaveLength(2);
    });

    it('a batch in doubt goes again under its key, whoever is at the cap by then', async () => {
      await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify({ ...FAKE_CAPABILITIES, ...BATCHES_WITH_KEYS })}::jsonb where id = ${c.connectionId}`);
      await people(2);
      await cap(1);
      let lost = 0;
      fake.answer = (call) => {
        if ((lost += 1) > 1) return undefined;
        fake.accept(call);
        return every(call.messages, { outcome: 'unknown', diagnostic: 'No answer' });
      };
      const id = await send();
      expect(await states(id)).toEqual({ unknown: 2 });
      await h.ctx.db.execute(sql`update email_send_batches set resolve_at = now()`);
      await c.leave();
      expect(await states(id)).toEqual({ accepted: 2 });
      expect(to()).toHaveLength(2);
    });
  });

  describe('the number that is confirmed (EM-151)', () => {
    it('leaves out who is over the cap now, by reason, and they are drawn all the same', async () => {
      await people(3);
      await cap(1);
      await send();
      await people(5, 'new');
      const { id } = await c.write();
      const { recipients, audience, checks } = await c.ok('POST', `/sendings/${id}/preflight`, {});
      expect([recipients, audience.matched, audience.leftOut.frequency_cap]).toEqual([5, 8, 3]);
      expect(JSON.stringify(checks)).toContain('3 people have received as many messages as the frequency cap allows');
      expect((await c.ok('POST', `/campaigns/${id}/audience`, {})).leftOut.frequency_cap).toBe(3);
      expect(errorCode(await c.act(id, 'send', { confirmRecipientCount: 8 }))).toBe('recipient_count_mismatch');
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 5 });
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'sent', confirmedCount: 5, audience: { size: 8 } });
      expect(await states(id)).toEqual({ accepted: 5, frequency_cap: 3 });
    });

    it('is exact with a holdout too: of those the cap leaves', async () => {
      await people(101);
      await cap(1);
      await send();
      await people(83, 'new');
      const { id } = await c.write({ holdoutPercent: 20 });
      const { recipients, audience: { leftOut } } = await c.ok('POST', `/sendings/${id}/preflight`, {});
      expect([recipients, leftOut.frequency_cap, leftOut.held_out]).toEqual([66, 101, 17]);
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 66 });
      await c.leave();
      expect((await states(id)).accepted).toBe(66);
      expect((await c.read(id)).audience).toMatchObject({ size: 184, heldOut: 37 });
    });

    it('nobody would receive it: refused, and not sent to nobody', async () => {
      await people(2);
      await cap(1);
      await send();
      const { id } = await c.write();
      const { sendable, checks } = await c.ok('POST', `/sendings/${id}/preflight`, {});
      expect(sendable).toBe(false);
      expect(JSON.stringify(checks)).toContain('Nobody would receive this now');
      expect(errorCode(await c.act(id, 'send', { confirmRecipientCount: 0 }))).toBe('preflight_failed');
    });

    it('for a time to come it is who the cap leaves then: those over it are sent to on Monday', async () => {
      await people(30);
      await cap(1);
      await send();
      const capped = await c.write();
      expect(await count(capped.id)).toBe(0);
      const at = new Date(Math.ceil((Date.now() + 8 * DAY) / 60_000) * 60_000);
      expect((await c.ok('POST', `/sendings/${capped.id}/preflight`, { at: at.toISOString() })).recipients).toBe(30);
      const when = { local: at.toISOString().slice(0, 16), timezone: 'UTC' };
      await c.ok('PUT', `/sendings/${capped.id}/schedule`, { ...when, confirmRecipientCount: 30 });
      expect((await c.ok('POST', `/sendings/${capped.id}/preflight`, { of: 'version' })).recipients).toBe(30);
      await c.ok('POST', `/sendings/${capped.id}/update-scheduled`, { confirmRecipientCount: 30 });
      vi.useFakeTimers({ toFake: ['Date'], now: at.getTime() + 1_000 });
      await c.leave();
      expect(await states(capped.id)).toEqual({ accepted: 30 });
    });

    it('held when those the cap no longer stops are too many, and goes on once their number is confirmed', async () => {
      await people(30);
      await cap(1);
      await send();
      await people(1, 'new');
      const { id } = await c.write();
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 1 });
      // The cap is taken away before the runner looks.
      await c.ok('PATCH', '/limits', { frequencyCap: null });
      await c.leave();
      expect((await c.read(id)).held).toMatchObject({ reason: 'audience_grew', details: { confirmed: 1, recipients: 31 } });
      await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 31 });
      await c.leave();
      expect(await states(id)).toEqual({ accepted: 31 });
    });

    it('never goes to more than were confirmed and a tenth, or ten, whoever the cap frees on the way', async () => {
      await people(40);
      await cap(1);
      await send();
      await people(20, 'new');
      const id = await send({}, false);
      // Drawn and staged, and nothing attempted before the cap has freed everybody.
      await drainSendings(h.ctx);
      expect((await audienceOf(h.ctx, id)).filter(({ capped }) => capped)).toHaveLength(30);
      forward(8 * DAY);
      await deliver(h.ctx);
      await drainSendings(h.ctx);
      expect(await states(id)).toEqual({ accepted: 30, frequency_cap: 30 });
      expect(await c.read(id)).toMatchObject({ state: 'sent', confirmedCount: 20 });
      // Those it left are offered afterwards, with their number.
      const { id: next } = await c.ok('POST', `/sendings/${id}/follow-up`, { what: 'capped' });
      expect(await count(next)).toBe(30);
      await c.ok('POST', `/sendings/${next}/send`, { confirmRecipientCount: 30 });
      await c.leave();
      expect(await states(next)).toEqual({ accepted: 30 });
      expect(new Set(to()).size).toBe(60);
    });

    it('of one under way, it is of those still to receive it whom the cap leaves', async () => {
      await people(10);
      const id = await send({ plan: { steps: [{ people: 4, release: 'by_itself' }, { rest: true, release: 'by_hand' }] } });
      await c.act(id, 'hold');
      await cap(1);
      const waiting = (await stagedOf(h.ctx, id)).filter(({ state }) => state === 'pending');
      expect(waiting).toHaveLength(6);
      const other = await c.write({ capExempt: true, plan: { steps: [{ people: 3 }, { rest: true, release: 'by_hand' }] } });
      await c.ok('POST', `/sendings/${other.id}/send`, { confirmRecipientCount: 10 });
      await c.leave();
      const reached = new Set((await stagedOf(h.ctx, other.id)).filter(({ state }) => state === 'accepted').map(({ contactId }) => contactId));
      const free = waiting.filter(({ contactId }) => !reached.has(contactId)).length;
      expect((await c.ok('POST', `/sendings/${id}/preflight`, { of: 'version' })).recipients).toBe(free);
      await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: free });
    });
  });

  describe('the setting', () => {
    const limits = () => c.ok('GET', '/limits');
    const byKey = (body: object) => c.byKey('PATCH', '/limits', body);

    it('is off, proposes 2 in 7 days, and is recorded', async () => {
      expect(await limits()).toMatchObject({ frequencyCap: null, quietHours: null, proposed: { frequencyCap: { messages: 2, days: 7 }, quietHours: { from: '22:00', to: '08:00' } } });
      expect((await cap(3, 10)).frequencyCap).toEqual({ messages: 3, days: 10 });
      await cap(3, 10);
      const entries = await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'cap_changed'));
      expect(entries.map(({ details }) => details)).toEqual([{ before: null, after: { messages: 3, days: 10 } }]);
      for (const bad of [{ messages: 0, days: 7 }, { messages: 51, days: 7 }, { messages: 1, days: 0 }, { messages: 1, days: 91 }, { messages: 1.5, days: 7 }, { messages: 1 }]) {
        expect((await c.ask('PATCH', '/limits', { frequencyCap: bad })).statusCode, JSON.stringify(bad)).toBe(400);
      }
      expect((await c.ask('PATCH', '/limits', {})).statusCode).toBe(400);
      expect(await c.ok('PATCH', '/limits', { frequencyCap: null })).toMatchObject({ frequencyCap: null, guard: { bouncePercent: 2 } });
    });

    it('a key may lower the cap and not raise it', async () => {
      const stricter = async (body: object) => expect((await byKey(body)).statusCode, JSON.stringify(body)).toBe(200);
      const looser = async (body: object) => expect(errorCode(await byKey(body)), JSON.stringify(body)).toBe('insufficient_scope');
      await stricter({ frequencyCap: { messages: 5, days: 7 } });
      await stricter({ frequencyCap: { messages: 4, days: 7 } });
      await stricter({ frequencyCap: { messages: 4, days: 10 } });
      await stricter({ frequencyCap: { messages: 4, days: 10 } });
      // Fewer messages in fewer days is another rule, which some pass that the first one stops.
      await looser({ frequencyCap: { messages: 1, days: 9 } });
      await looser({ frequencyCap: { messages: 5, days: 90 } });
      await looser({ frequencyCap: null });
      // All of a request, or nothing of it.
      await looser({ guard: { bouncePercent: 1 }, frequencyCap: null });
      expect(await limits()).toMatchObject({ frequencyCap: { messages: 4, days: 10 }, guard: { bouncePercent: 2 } });
    });

    it('messages are kept for as long as it looks back (EM-140)', async () => {
      const retention = (messageMonths: number) => c.ask('PATCH', '', { retention: { messageMonths, contentDays: 20 } });
      // A month is deleted by the calendar: two of them may be 59 days, and three 89.
      await cap(2, 59);
      expect(errorCode(await retention(1))).toBe('setting_out_of_bounds');
      expect((await retention(2)).statusCode).toBe(200);
      const refused = await c.ask('PATCH', '/limits', { frequencyCap: { messages: 2, days: 60 } });
      expect([errorCode(refused), refused.body]).toEqual(['setting_out_of_bounds', expect.stringContaining('59 days') as string]);
      expect((await retention(3)).statusCode).toBe(200);
      expect(errorCode(await c.ask('PATCH', '/limits', { frequencyCap: { messages: 2, days: 90 } }))).toBe('setting_out_of_bounds');
      await cap(2, 89);
      expect(errorCode(await retention(2))).toBe('setting_out_of_bounds');
      expect((await retention(4)).statusCode).toBe(200);
      await cap(2, 90);
      await cap(2, 29);
      expect(errorCode(await retention(1))).toBe('setting_out_of_bounds');
      await cap(2, 28);
      expect((await retention(1)).statusCode).toBe(200);
    });
  });

  describe('an exemption (EM-620)', () => {
    it('is given by a signed-in Admin, before it starts, and by nobody else', async () => {
      await people(1);
      const { token } = (await asAdmin(h, 'POST', `${c.base}/invitations`, { role: 'creator' })).json();
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: 'bo@example.com', password: 'a-long-enough-password' } });
      const creator = await signIn(h.app, 'bo@example.com', 'a-long-enough-password');
      const asCreator = (method: 'POST' | 'PATCH', path: string, body: object) => h.app.inject({ method, url: `${c.base}${path}`, headers: { cookie: creator }, payload: body });
      const { id } = await c.write();
      const exempt = { revision: 0, capExempt: true };
      const written = { name: 'Mine', capExempt: true };
      expect(errorCode(await c.byKey('PATCH', `/campaigns/${id}`, exempt))).toBe('insufficient_scope');
      expect(errorCode(await c.byKey('POST', '/campaigns', written))).toBe('insufficient_scope');
      expect(errorCode(await asCreator('PATCH', `/campaigns/${id}`, exempt))).toBe('forbidden');
      expect(errorCode(await asCreator('POST', '/campaigns', written))).toBe('forbidden');
      expect((await c.ok('PATCH', `/campaigns/${id}`, exempt)).draft.capExempt).toBe(true);
      // Theirs to edit and to send as it is, and to take the exemption away.
      expect((await asCreator('PATCH', `/campaigns/${id}`, { revision: 1, name: 'Spring tides', capExempt: true })).json().draft.capExempt).toBe(true);
      expect((await c.byKey('PATCH', `/campaigns/${id}`, { revision: 2, capExempt: false })).statusCode).toBe(200);
      expect(errorCode(await asCreator('PATCH', `/campaigns/${id}`, { revision: 3, capExempt: true }))).toBe('forbidden');

      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 1 });
      expect(errorCode(await c.ask('PATCH', `/campaigns/${id}`, { revision: 3, capExempt: true }))).toBe('sending_state_conflict');
    });

    it('goes when anybody else rewrites what an Admin exempted, and the answer says so', async () => {
      const exempted = async () => (await c.write({ capExempt: true })).id as string;
      const { id: other } = await c.ok('POST', '/lists', { name: 'Other', key: 'other' });
      const save = async (id: string, revision: number, body: object) => {
        const answer = await c.byKey('PATCH', `/campaigns/${id}`, { revision, ...body });
        expect(answer.statusCode, answer.body).toBe(200);
        return answer.json().draft.capExempt as boolean;
      };
      const content = { en: { ...CONTENT.en, subject: 'Something else' } };
      for (const change of [{ content }, { content, capExempt: true }, { test: { what: 'subject', b: { subjects: { en: 'B' } } } }, { audience: { tags: ['vip'] } }, { listId: other }]) {
        expect(await save(await exempted(), 0, change), JSON.stringify(change)).toBe(false);
      }
      // Its name is not what it says, and the same again is no change.
      const id = await exempted();
      expect(await save(id, 0, { name: 'Summer', listId: c.listId })).toBe(true);
      expect(await save(id, 1, { content })).toBe(false);
      // The same save, sent again because its answer was lost.
      expect(await save(id, 1, { content })).toBe(false);
      const own = await exempted();
      expect((await c.ok('PATCH', `/campaigns/${own}`, { revision: 0, content })).draft.capExempt).toBe(true);
    });

    it('a scheduled one keeps it in the version that was scheduled, and loses it with a rewrite', async () => {
      await people(1);
      const { id } = await c.write({ capExempt: true });
      const at = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + DAY);
      await c.ok('PUT', `/sendings/${id}/schedule`, { local: at.toISOString().slice(0, 16), timezone: 'UTC', confirmRecipientCount: 1 });
      expect((await c.byKey('PATCH', `/campaigns/${id}`, { revision: 0, content: { en: { ...CONTENT.en, subject: 'Something else' } } })).json().draft.capExempt).toBe(false);
      const versionOf = async () => (await h.ctx.db.select().from(emailSendings).where(eq(emailSendings.id, id)))[0]!.version!.capExempt;
      expect(await versionOf()).toBe(true);
      await c.ok('POST', `/sendings/${id}/update-scheduled`, { confirmRecipientCount: 1 });
      expect(await versionOf()).toBe(false);
    });

    it('is of one campaign: no copy of it has it', async () => {
      await people(1);
      const id = await send({ capExempt: true });
      expect((await c.byKey('POST', `/campaigns/${id}/duplicate`)).json().draft.capExempt).toBe(false);
      expect((await c.ok('POST', `/sendings/${id}/follow-up`, { what: 'joined_since' })).draft.capExempt).toBe(false);
      const [row] = await h.ctx.db.select().from(emailSendings).where(eq(emailSendings.id, id));
      expect(row!.version!.capExempt).toBe(true);
    });
  });
});
