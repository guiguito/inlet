import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../src/db/index.js';
import { emailActivity, emailDatabases, emailMessages, emailSegments, emailSendBatches, emailSendings, emailWaves } from '../../src/db/schema.js';
import type { AppContext } from '../../src/context.js';
import { Delivery, readLane } from '../../src/services/email/delivery.js';
import { findCredential } from '../../src/services/access.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { schedule as move, sendNow } from '../../src/services/email/sending-acts.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { moveSending } from '../../src/services/email/sending-states.js';
import { errorCode, errorDetails } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { interrupted, mortal } from '../setup/interrupted.js';
import { fakeEvents } from '../setup/mail-events.js';
import { countersAndTruth, databaseRow, deliver, messagesOf, stateCounts } from '../setup/mail.js';
import { addPeople, audienceOf, edition, sendingRow } from '../setup/sendings.js';

/** The life of a sending (EM-217, EM-221, EM-228, EM-229, EM-151, EM-471 to EM-475, EM-604): each change once, whoever else is at work. */
describe('sendings', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  const provider = fakeEvents(() => h, () => c.connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
  });
  afterEach(() => void vi.useRealTimers());

  const people = (n: number, prefix = 'p') => addPeople(h.ctx, c.id, n, { prefix, lists: [c.listId] });
  const HOUR = 3_600_000;
  const inHours = (n: number, from = Date.now()) => new Date(Math.ceil(from / 60_000) * 60_000 + n * HOUR);
  const time = (at: Date) => ({ local: at.toISOString().slice(0, 16), timezone: 'UTC' });
  const clock = (at: Date | number) => vi.useFakeTimers({ toFake: ['Date'], now: at });
  const schedule = (id: string, at: Date, confirmRecipientCount: number) => c.ask('PUT', `/sendings/${id}/schedule`, { ...time(at), confirmRecipientCount });
  const send = (id: string, confirmRecipientCount: number) => c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount });
  const to = () => fake.accepted.map(({ to: { address } }) => address).toSorted();
  const conflict = (answer: { statusCode: number; body: string }) => expect([answer.statusCode, errorCode(answer)]).toEqual([409, 'sending_state_conflict']);
  const heldFor = async (id: string) => {
    const { state, held } = await c.read(id);
    return { state, ...held };
  };

  describe('at a time (EM-221, EM-471)', () => {
    it('scheduled for noon, moved to 14:00, then unscheduled: nothing leaves at any of these times', async () => {
      await people(2);
      const { id } = await c.write();
      const [noon, two] = [inHours(2), inHours(4)];
      expect((await schedule(id, noon, 2)).json()).toMatchObject({ state: 'scheduled', schedule: { at: noon.toISOString(), ...time(noon), resolved: 'exact' }, confirmedCount: 2 });
      expect((await schedule(id, two, 2)).json()).toMatchObject({ state: 'scheduled', schedule: { at: two.toISOString() } });
      clock(noon.getTime() + 1_000);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'scheduled' });
      expect(await c.ok('DELETE', `/sendings/${id}/schedule`)).toMatchObject({ state: 'draft', schedule: null });
      clock(two.getTime() + 1_000);
      await c.leave();
      expect([await c.read(id), await messagesOf(h.ctx, c.id)]).toMatchObject([{ state: 'draft' }, []]);
    });

    it('moved earlier, it leaves at the earlier time, and a sent one is not sent again', async () => {
      await people(2);
      const { id } = await c.write();
      const [late, early] = [inHours(5), inHours(1)];
      await schedule(id, late, 2);
      await schedule(id, early, 2);
      clock(early.getTime() - 1_000);
      await c.leave();
      expect(to()).toEqual([]);
      clock(early);
      await c.leave();
      expect(to()).toEqual(['p1@example.com', 'p2@example.com']);
      expect(await c.read(id)).toMatchObject({ state: 'sent', startedAt: expect.any(String), finishedAt: expect.any(String), audience: { size: 2 }, waves: [{ number: 1, people: 2, releasedBy: null }] });
      clock(late);
      await c.leave();
      expect(fake.accepted).toHaveLength(2);
      conflict(await c.act(id, 'send', { confirmRecipientCount: 2 }));
      conflict(await schedule(id, inHours(9), 2));
      for (const act of ['pause', 'resume', 'stop']) conflict(await c.act(id, act));
      conflict(await c.act(id, 'confirm', { confirmRecipientCount: 2 }));
      conflict(await c.act(id, 'update-scheduled', { confirmRecipientCount: 2 }));
      conflict(await c.ask('DELETE', `/sendings/${id}/schedule`));
    });

    it('says when a clock change skips the time, and refuses one that has passed or no timezone', async () => {
      await people(1);
      const { id } = await c.write();
      const at = async (local: string, timezone: string) => c.ask('PUT', `/sendings/${id}/schedule`, { local, timezone, confirmRecipientCount: 1 });
      expect((await at('2030-03-31T02:30', 'Europe/Paris')).json()).toMatchObject({ schedule: { at: '2030-03-31T01:00:00.000Z', local: '2030-03-31T02:30', timezone: 'Europe/Paris', resolved: 'skipped' } });
      expect([(await at('2020-01-01T09:00', 'UTC')).statusCode, errorCode(await at('2030-01-01T09:00', 'Mars/Olympus'))]).toEqual([400, 'timezone_invalid']);
    });

    it('typing in a scheduled campaign, or changing its brand, changes nothing that leaves until it is updated', async () => {
      await people(1);
      const brand = await c.ok('POST', '/brands', { name: 'Quay' });
      const { id } = await c.write({ brandId: brand.id });
      const at = inHours(1);
      await schedule(id, at, 1);
      const typed = await c.ok('PATCH', `/campaigns/${id}`, { revision: 0, content: { en: edition('Typed', 'Typed') } });
      expect(typed).toMatchObject({ state: 'scheduled', changesNotInVersion: true, updateAvailable: false });
      await c.ok('PATCH', `/brands/${brand.id}`, { typeface: 'serif' });
      expect(await c.read(id)).toMatchObject({ updateAvailable: true });
      clock(at);
      await c.leave();
      expect(fake.accepted.map(({ subject }) => subject)).toEqual(['News for Ada']);
      // EM-472: what was typed is a copy of its own.
      const { campaigns: all } = await c.ok('GET', '/campaigns');
      expect(all.map(({ state }: { state: string }) => state).toSorted()).toEqual(['draft', 'sent']);
      const copy = await c.read(all.find(({ state }: { state: string }) => state === 'draft').id);
      expect([copy.draft.content.en.subject, (await c.read(id)).draft.content.en.subject]).toEqual(['Typed', 'News for {{first_name | "you"}}']);
    });

    it('updated, what was typed leaves at the same time', async () => {
      await people(1);
      const { id } = await c.write();
      const at = inHours(1);
      await schedule(id, at, 1);
      await c.ok('PATCH', `/campaigns/${id}`, { revision: 0, content: { en: edition('Typed', 'Typed') } });
      expect(errorCode(await c.act(id, 'update-scheduled', { confirmRecipientCount: 9 }))).toBe('recipient_count_mismatch');
      expect(await c.ok('POST', `/sendings/${id}/update-scheduled`, { confirmRecipientCount: 1 })).toMatchObject({ state: 'scheduled', changesNotInVersion: false, schedule: { at: at.toISOString() } });
      clock(at);
      await c.leave();
      expect(fake.accepted.map(({ subject }) => subject)).toEqual(['Typed']);
      expect((await c.ok('GET', '/campaigns')).campaigns).toHaveLength(1);
    });

    it('a segment used by a scheduled campaign is not deleted, nor a list it names anywhere', async () => {
      await people(1);
      const definition = (operator: string, list: string) => ({ groups: [{ rules: [{ field: 'list', operator, list }] }] });
      const lists = await Promise.all(['A', 'B', 'C'].map(async (name) => (await c.ok('POST', '/lists', { name })).id as string));
      const segment = await c.ok('POST', '/segments', { name: 'S', definition: definition('exists', lists[0]!) });
      const { id } = await c.write({ audience: { rules: definition('not_exists', lists[1]!), exclude: { lists: [lists[2]!], segments: [segment.id] } } });
      const remove = async () => {
        const answers = [];
        for (const path of [`/segments/${segment.id}`, ...['A', 'B', 'C'].map((name, i) => `/lists/${lists[i]}?confirm=${name}`)]) answers.push(await c.ask('DELETE', path));
        return answers.map((answer) => (answer.statusCode === 200 ? 'deleted' : errorCode(answer)));
      };
      expect((await schedule(id, inHours(1), 1)).statusCode).toBe(200);
      expect(await remove()).toEqual(['segment_in_use', 'list_in_use', 'list_in_use', 'list_in_use']);
      await c.ok('DELETE', `/sendings/${id}/schedule`);
      expect(await remove()).toEqual(['deleted', 'deleted', 'deleted', 'deleted']);
      // It names what is gone: refused, and never everyone (EM-603).
      expect(errorCode(await schedule(id, inHours(1), 1))).toBe('preflight_failed');
    });

    it('a list deleted at the instant it is scheduled for is either kept, or refuses the schedule', async () => {
      await people(1);
      for (let n = 0; n < 6; n += 1) {
        const list = await c.ok('POST', '/lists', { name: 'Brief' });
        await h.ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) select id, ${list.id}, 'subscribed', 'import' from email_contacts`);
        const { id } = await c.write({ listId: list.id });
        const [scheduled, removed] = await Promise.all([schedule(id, inHours(1), 1), c.ask('DELETE', `/lists/${list.id}?confirm=Brief`)]);
        const exists = (await c.ask('GET', `/lists/${list.id}`)).statusCode === 200;
        expect([(await c.read(id)).state, removed.statusCode, exists], scheduled.body).toEqual(scheduled.statusCode === 200 ? ['scheduled', 409, true] : ['draft', 200, false]);
        if (exists) await c.ok('DELETE', `/sendings/${id}/schedule`).then(() => c.ok('DELETE', `/lists/${list.id}?confirm=Brief`));
      }
    });
  });

  describe('the number a person confirms (EM-151)', () => {
    it('a wrong number is refused with the right one, also after the segment was edited between the two', async () => {
      await people(3);
      await addPeople(h.ctx, c.id, 2, { prefix: 'q', lists: [c.listId], language: 'fr' });
      const wanted = (value: string) => ({ groups: [{ rules: [{ field: 'language', operator: 'equals', value }] }] });
      const segment = await c.ok('POST', '/segments', { name: 'S', definition: wanted('fr') });
      const { id } = await c.write({ audience: { segmentId: segment.id } });
      const { audience } = await c.ok('POST', `/sendings/${id}/preflight`, {});
      expect(audience.recipients).toBe(2);
      await c.ok('PATCH', `/segments/${segment.id}`, { definition: { groups: [{ rules: [{ field: 'firstName', operator: 'exists' }] }] } });
      const answer = await c.act(id, 'send', { confirmRecipientCount: 2 });
      expect([answer.statusCode, errorCode(answer), errorDetails(answer)]).toMatchObject([409, 'recipient_count_mismatch', [{ path: 'confirmRecipientCount', message: '5' }]]);
      expect(errorCode(await c.act(id, 'send', { confirmRecipientCount: 2 }))).toBe('recipient_count_mismatch');
      expect((await c.act(id, 'send', { confirmRecipientCount: 5 })).statusCode).toBe(200);
    });

    it('what was typed since the screen that confirmed is not sent, when that screen says its revision', async () => {
      await people(1);
      const { id } = await c.write();
      await c.ok('PATCH', `/campaigns/${id}`, { revision: 0, name: 'Typed' });
      expect(errorCode(await c.act(id, 'send', { confirmRecipientCount: 1, revision: 0 }))).toBe('stale_revision');
      expect((await c.act(id, 'send', { confirmRecipientCount: 1, revision: 1 })).statusCode).toBe(200);
    });

    it('grown by more than a tenth at its time, it is held until somebody confirms the new number', async () => {
      await people(20);
      const { id } = await c.write();
      const at = inHours(1);
      await schedule(id, at, 20);
      await people(11, 'late');
      clock(at);
      await c.leave();
      expect(await heldFor(id)).toMatchObject({ state: 'held', reason: 'audience_grew', details: { confirmed: 20, recipients: 31 } });
      expect(await messagesOf(h.ctx, c.id)).toEqual([]);
      expect(errorDetails(await c.act(id, 'confirm', { confirmRecipientCount: 20 }))).toMatchObject([{ message: '31' }]);
      expect(await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 31 })).toMatchObject({ state: 'sending', held: null });
      await c.leave();
      expect([fake.accepted.length, (await c.read(id)).state]).toEqual([31, 'sent']);
    });

    it('grown between the press on Send and the draw, it is held too', async () => {
      await people(2);
      const { id } = await c.write();
      await send(id, 2);
      await people(50, 'late');
      await c.leave();
      expect(await heldFor(id)).toMatchObject({ state: 'held', reason: 'audience_grew', details: { confirmed: 2, recipients: 52 } });
      expect(await audienceOf(h.ctx, id)).toEqual([]);
    });

    it('a pre-flight that fails at its time holds it, and says which check', async () => {
      await people(1);
      const { id } = await c.write();
      const at = inHours(1);
      await schedule(id, at, 1);
      await h.ctx.db.execute(sql`update email_domains set state = 'pending'`);
      clock(at);
      await c.leave();
      expect(await heldFor(id)).toMatchObject({ state: 'held', reason: 'preflight_failed', details: { checks: [{ check: 'domain', message: expect.stringContaining('mail.example.com') }] } });
      const refused = await c.act(id, 'confirm', { confirmRecipientCount: 1 });
      expect([refused.statusCode, errorCode(refused), errorDetails(refused)]).toMatchObject([409, 'preflight_failed', [{ path: 'domain' }]]);
      await h.ctx.db.execute(sql`update email_domains set state = 'verified'`);
      // Confirmed, it leaves at once.
      await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 1 });
      await c.leave();
      expect(fake.accepted).toHaveLength(1);
    });

    it('held before anything left and given another time, it still says where its changes went (EM-472)', async () => {
      await people(1);
      const [{ id }, copy] = [await c.write(), await c.write({ name: 'Offline mode (changes)' })];
      const at = inHours(1);
      await schedule(id, at, 1);
      await h.ctx.db.update(emailSendings).set({ changesId: copy.id }).where(eq(emailSendings.id, id));
      await h.ctx.db.execute(sql`update email_domains set state = 'pending'`);
      clock(at);
      await c.leave();
      expect(await heldFor(id)).toMatchObject({ reason: 'preflight_failed' });
      await h.ctx.db.execute(sql`update email_domains set state = 'verified'`);
      expect((await schedule(id, inHours(2, at.getTime()), 1)).json()).toMatchObject({ state: 'scheduled', changes: { id: copy.id, name: 'Offline mode (changes)' } });
      // A draft again, it is a version of nothing.
      expect(await c.ok('DELETE', `/sendings/${id}/schedule`)).toMatchObject({ state: 'draft', changes: null });
    });

    it('an audience that is empty at its time holds it, and a week later it is a draft again', async () => {
      await people(1);
      const { id } = await c.write();
      const at = inHours(1);
      await schedule(id, at, 1);
      await c.ok('POST', '/suppressions', { address: 'p1@example.com' });
      clock(at);
      await c.leave();
      expect(await heldFor(id)).toMatchObject({ state: 'held', reason: 'preflight_failed', details: { checks: [{ check: 'audience' }] } });
      clock(at.getTime() + 7 * 24 * HOUR - 60_000);
      await c.leave();
      expect((await sendingRow(h.ctx, id)).state).toBe('held');
      clock(at.getTime() + 7 * 24 * HOUR + 60_000);
      await c.leave();
      expect(await sendingRow(h.ctx, id)).toMatchObject({ state: 'draft', version: null, heldReason: null, scheduledAt: null });
    });

    it('held, it can be scheduled at another time', async () => {
      await people(1);
      const { id } = await c.write();
      const at = inHours(1);
      await schedule(id, at, 1);
      await people(40, 'late');
      clock(at);
      await c.leave();
      const next = inHours(3);
      expect((await schedule(id, next, 41)).json()).toMatchObject({ state: 'scheduled', held: null, schedule: { at: next.toISOString() } });
      clock(next);
      await c.leave();
      expect(fake.accepted).toHaveLength(41);
    });
  });

  describe('two at once', () => {
    it('two people press Send: one sends, the other is told', async () => {
      await people(3);
      const { id } = await c.write();
      const answers = await Promise.all([1, 2, 3].map(() => c.act(id, 'send', { confirmRecipientCount: 3 })));
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([200, 409, 409]);
      for (const answer of answers.filter(({ statusCode }) => statusCode === 409)) conflict(answer);
      expect(answers.find(({ statusCode }) => statusCode === 409)!.json().error.message).toMatch(/sending/);
      await Promise.all([drainSendings(h.ctx), drainSendings(h.ctx)]);
      await c.leave();
      expect(to()).toEqual(['p1@example.com', 'p2@example.com', 'p3@example.com']);
    });

    /** Plays `act` before each transaction that the runner makes of `prepare`'s sending, one run for each. */
    async function atEach(prepare: () => Promise<string>, act: (id: string) => Promise<unknown>, check: (id: string, at: number) => Promise<void>): Promise<number> {
      for (let at = 1; ; at += 1) {
        const id = await prepare();
        const run = interrupted(h.ctx, at, () => act(id));
        await drainSendings(run.ctx);
        const reached = run.count() >= at;
        if (reached) await check(id, at);
        await h.ctx.db.delete(emailSendings).where(eq(emailSendings.id, id));
        await h.ctx.db.execute(sql`truncate email_messages`);
        if (!reached) return at - 1;
      }
    }

    it('a person moves, unschedules or updates it at the instant it is due: one of the two happens', async () => {
      await people(2);
      const due = async () => {
        vi.useRealTimers();
        const { id } = await c.write();
        const at = inHours(1);
        await schedule(id, at, 2);
        clock(at);
        return id;
      };
      let [moved, left] = [0, 0];
      const steps = await atEach(due, async (id) => {
        const answer = await schedule(id, inHours(3), 2);
        if (answer.statusCode === 200) moved += 1;
        else conflict(answer);
      }, async (id) => {
        const { state } = await sendingRow(h.ctx, id);
        const messages = (await messagesOf(h.ctx, c.id)).length;
        expect([['scheduled', 0], ['sending', 2]]).toContainEqual([state, messages]);
        if (state === 'sending') left += 1;
      });
      expect([moved > 0, left > 0, moved + left]).toEqual([true, true, steps]);

      await atEach(due, (id) => c.ask('DELETE', `/sendings/${id}/schedule`), async (id) => {
        const { state } = await sendingRow(h.ctx, id);
        expect([['draft', 0], ['sending', 2]]).toContainEqual([state, (await messagesOf(h.ctx, c.id)).length]);
      });

      await atEach(due, async (id) => {
        const { revision } = await sendingRow(h.ctx, id);
        await c.ask('PATCH', `/campaigns/${id}`, { revision, content: { en: edition('Updated', 'x') } });
        await c.act(id, 'update-scheduled', { confirmRecipientCount: 2 });
      }, async (id) => {
        // Whichever version it is, everybody has the one that the sending says it is.
        const row = await sendingRow(h.ctx, id);
        expect(new Set((await messagesOf(h.ctx, c.id)).map(({ contentVersionId }) => contentVersionId))).toEqual(new Set([row.contentVersionId]));
      });
    });

    it('what is typed, sent or forbidden between the check of an act and its transaction is not overlooked', async () => {
      await people(2);
      const database = await databaseRow(h.ctx, c.id);
      const credential = (await findCredential(h.ctx.db, c.secret))!;
      const byKey = { kind: 'credential' as const, credential };
      await c.ok('PATCH', '', { keySending: true });
      const pressing = async (act: (id: string) => Promise<unknown>) => {
        await c.ok('PATCH', '', { keySending: true });
        const { id } = await c.write();
        // The count is its first transaction, and what it decides the second.
        const run = interrupted(h.ctx, 2, () => act(id));
        const answer = await sendNow(run.ctx, { ...database, keySending: true }, byKey, id, { confirmRecipientCount: 2 }).then(() => 'sent', (error: { code: string }) => error.code);
        expect(run.count()).toBe(2);
        return [answer, (await sendingRow(h.ctx, id)).state];
      };
      expect(await pressing(async () => undefined)).toEqual(['sent', 'sending']);
      expect(await pressing((id) => c.ok('PATCH', `/campaigns/${id}`, { revision: 0, content: { en: edition('Typed', 'x') } }))).toEqual(['stale_revision', 'draft']);
      expect(await pressing(() => c.ok('PATCH', '', { keySending: false }))).toEqual(['key_sending_disabled', 'draft']);
      expect(await pressing((id) => schedule(id, inHours(1), 2))).toEqual(['sending_state_conflict', 'scheduled']);
      // Somebody updates what somebody else is moving, whose number was of the version before.
      const { id } = await c.write();
      await schedule(id, inHours(1), 2);
      await c.ok('PATCH', `/campaigns/${id}`, { revision: 0, name: 'Typed' });
      const run = interrupted(h.ctx, 2, () => c.ok('POST', `/sendings/${id}/update-scheduled`, { confirmRecipientCount: 2 }));
      await expect(move(run.ctx, database, { kind: 'user', userId: 'usr_1', email: 'a@b.co' }, id, { ...time(inHours(3)), confirmRecipientCount: 2 })).rejects.toMatchObject({ code: 'sending_state_conflict' });
    });

    it('two runners at once release one wave, and write once to each', async () => {
      await people(3);
      const steps = await atEach(async () => {
        const { id } = await c.write();
        await send(id, 3);
        fake.accepted.length = 0;
        return id;
      }, () => drainSendings(h.ctx), async (id) => {
        await c.leave();
        expect([await h.ctx.db.$count(emailWaves, eq(emailWaves.sendingId, id)), fake.accepted.length, (await sendingRow(h.ctx, id)).state]).toEqual([1, 3, 'sent']);
      });
      expect(steps).toBeGreaterThan(3);
    });

    it('a pause, a stop or a hold at any instant of the runner loses nobody and writes to nobody twice', async () => {
      await people(3);
      const sent = async () => {
        const { id } = await c.write();
        await send(id, 3);
        fake.accepted.length = 0;
        return id;
      };
      await atEach(sent, (id) => c.act(id, 'pause'), async (id) => {
        expect((await sendingRow(h.ctx, id)).state).toBe('paused');
        await deliver(h.ctx);
        expect(fake.accepted).toEqual([]);
        await c.ok('POST', `/sendings/${id}/resume`, {});
        await c.leave();
        expect([(await sendingRow(h.ctx, id)).state, fake.accepted.length]).toEqual(['sent', 3]);
      });
      await atEach(sent, (id) => c.act(id, 'stop'), async (id) => {
        await c.leave();
        expect([(await sendingRow(h.ctx, id)).state, fake.accepted.length]).toEqual(['stopped', 0]);
        expect((await messagesOf(h.ctx, c.id)).every(({ state }) => state === 'canceled')).toBe(true);
        expect((await sendingRow(h.ctx, id)).finishedAt).not.toBeNull();
      });
      const hold = (id: string) => h.ctx.db.transaction((tx) => moveSending(tx, id, ['sending'], { state: 'held', heldReason: 'wave_held', heldAt: new Date() }));
      await atEach(sent, hold, async (id) => {
        expect((await sendingRow(h.ctx, id)).state).toBe('held');
        const { recipients } = await c.ok('POST', `/sendings/${id}/preflight`, { of: 'version' });
        expect(recipients).toBe(3);
        await c.ok('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: recipients });
        await c.leave();
        expect([(await sendingRow(h.ctx, id)).state, fake.accepted.length]).toEqual(['sent', 3]);
      });
    });

    /** While `tx` holds the email database, until the runner waits for a lock. */
    const waiting = async () => vi.waitFor(async () => {
      const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      expect(rows.length).toBeGreaterThan(0);
    }, { timeout: 5_000 });

    it('what the runner holds or resumes takes the email database first, as its deletion does', async () => {
      await people(1);
      const held = await c.write();
      const at = inHours(1);
      await schedule(held.id, at, 1);
      await c.ok('POST', '/suppressions', { address: 'p1@example.com' });
      const resumed = await c.write();
      for (const [id, prepare] of [
        [held.id, async () => void clock(at)],
        [resumed.id, async () => void (await h.ctx.db.update(emailSendings).set({ state: 'paused', pausedBy: 'person', pausedUntil: new Date(0), audienceSize: 0 }).where(eq(emailSendings.id, resumed.id)))],
      ] as const) {
        await prepare();
        let running: Promise<void> | undefined;
        await h.ctx.db.transaction(async (tx) => {
          await tx.execute(sql`select 1 from email_databases where id = ${c.id} for update`);
          running = drainSendings(h.ctx);
          await waiting();
          await tx.execute(sql`select 1 from email_sendings where id = ${id} for update nowait`);
        });
        await running;
      }
      expect((await sendingRow(h.ctx, held.id)).state).toBe('held');
      expect((await sendingRow(h.ctx, resumed.id)).state).not.toBe('paused');
    });

    describe('a segment and the campaign it is for (EM-068, EM-150)', () => {
      const domain = (value: string) => ({ groups: [{ rules: [{ field: 'addressDomain', operator: 'equals', value }] }] });
      const prepared = async () => {
        await people(2);
        const segment = (await c.ok('POST', '/segments', { name: 'S', definition: domain('example.com') })).id as string;
        return { segment, id: (await c.write({ audience: { segmentId: segment } })).id as string, change: () => c.byKey('PATCH', `/segments/${segment}`, { definition: domain('example.org') }) };
      };
      const ruleOf = async (segment: string) => (await c.ok('GET', `/segments/${segment}`)).definition.groups[0].rules[0].value;
      /** What `first` does is committed once `second` waits for it. */
      const during = async <T,>(segment: string, first: (tx: Db) => Promise<unknown>, second: () => Promise<T>): Promise<T> => {
        let answer: Promise<T> | undefined;
        await h.ctx.db.transaction(async (tx) => {
          await tx.execute(sql`select 1 from email_databases where id = ${c.id} for no key update`);
          await tx.execute(sql`select 1 from email_segments where id = ${segment} for update`);
          answer = second();
          await waiting();
          await first(tx);
        });
        return answer!;
      };

      it('scheduled while a key changes the segment, it keeps the people that were confirmed', async () => {
        const { segment, id, change } = await prepared();
        const at = inHours(3);
        const answer = await during(segment, (tx) => tx.update(emailSendings).set({ state: 'scheduled', scheduledAt: at, segmentIds: [segment] }).where(eq(emailSendings.id, id)), change);
        expect([answer.statusCode, errorCode(answer)]).toEqual([403, 'key_sending_disabled']);
        expect(await ruleOf(segment)).toBe('example.com');
      });

      it('nor does a key change it that was still allowed to when it asked', async () => {
        const { segment, id, change } = await prepared();
        await h.ctx.db.update(emailDatabases).set({ keySending: true }).where(eq(emailDatabases.id, c.id));
        expect((await schedule(id, inHours(3), 2)).statusCode).toBe(200);
        const answer = await during(segment, (tx) => tx.update(emailDatabases).set({ keySending: false }).where(eq(emailDatabases.id, c.id)), change);
        expect([answer.statusCode, errorCode(answer)]).toEqual([403, 'key_sending_disabled']);
        expect(await ruleOf(segment)).toBe('example.com');
      });

      it('changed after its people were counted and before it is scheduled, it is counted again', async () => {
        const { segment, id } = await prepared();
        const changed = (await c.ok('POST', '/segments', { name: 'Other', definition: domain('example.org') })).definition;
        const answer = await during(segment, (tx) => tx.update(emailSegments).set({ definition: changed }).where(eq(emailSegments.id, segment)), () => schedule(id, inHours(3), 2));
        conflict(answer);
        expect((await c.read(id)).state).toBe('draft');
      });

      it('a key may send the rules as they are, with another name', async () => {
        const { segment, id } = await prepared();
        await schedule(id, inHours(3), 2);
        expect((await c.byKey('PATCH', `/segments/${segment}`, { name: 'Renamed', definition: domain('EXAMPLE.com') })).json()).toMatchObject({ name: 'Renamed' });
      });
    });

    it('the copy of what was typed never takes the key that somebody else is taking', async () => {
      await people(1);
      const { id } = await c.write();
      const at = inHours(1);
      await schedule(id, at, 1);
      await c.ok('PATCH', `/campaigns/${id}`, { revision: 0, content: { en: edition('Typed', 'x') } });
      const { draft } = await sendingRow(h.ctx, id);
      clock(at);
      let running: Promise<void> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select 1 from email_databases where id = ${c.id} for no key update`);
        await tx.insert(emailSendings).values({ id: 'cmp_theirs', emailDatabaseId: c.id, kind: 'campaign', name: 'Theirs', key: 'spring-changes', draft });
        running = drainSendings(h.ctx);
        await new Promise((resolve) => setTimeout(resolve, 700));
      });
      await running;
      const keys = (await h.ctx.db.select({ key: emailSendings.key }).from(emailSendings)).map(({ key }) => key);
      expect(keys.toSorted()).toEqual(['spring', 'spring-changes', 'spring-changes-2']);
    });

    it('a runner killed at any transaction, before it or after, is followed by one that ends its work', async () => {
      await people(3);
      for (const afterCommit of [false, true]) {
        for (let at = 1; ; at += 1) {
          const { id } = await c.write({ holdoutPercent: 34 });
          await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 2 });
          fake.accepted.length = 0;
          let finished = true;
          const dying = mortal({ ...h.ctx, log: { ...h.ctx.log, error: () => void (finished = false) } as never }, at, afterCommit);
          await drainSendings(dying).catch(() => void (finished = false));
          await c.leave();
          const audience = await audienceOf(h.ctx, id);
          expect([(await sendingRow(h.ctx, id)).state, new Set(fake.accepted.map(({ to: { address } }) => address)).size, fake.accepted.length, audience.length, audience.every(({ startedAt }) => startedAt !== null)], `${afterCommit ? 'after' : 'before'} ${at}`).toEqual(['sent', 2, 2, 3, true]);
          expect(await h.ctx.db.$count(emailWaves, eq(emailWaves.sendingId, id))).toBe(1);
          await h.ctx.db.delete(emailSendings).where(eq(emailSendings.id, id));
          await h.ctx.db.execute(sql`truncate email_messages, email_recipients`);
          if (finished) break;
        }
      }
    });
  });

  describe('paused and stopped (EM-229)', () => {
    it('a pause stops new attempts within five seconds, and is not undone by a hundred events', async () => {
      await people(120);
      const { id } = await c.write();
      await send(id, 120);
      await drainSendings(h.ctx);
      fake.latencyMs = 40;
      const delivery = new Delivery(h.ctx);
      delivery.start();
      try {
        await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThan(20), { timeout: 10_000 });
        await c.ok('POST', `/sendings/${id}/pause`, {});
        const at = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        // Those whose attempt was recorded before the pause may still be on their way; none is begun after it.
        const [late] = (await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from email_messages where first_attempt_at > ${new Date(at).toISOString()}::timestamptz`)).rows;
        expect(late!.n).toBe(0);
        const left = fake.accepted.length;
        expect(left).toBeLessThan(120);
        await provider.happens(...Array.from({ length: 100 }, (_, n) => provider.event('delivered', fake.accepted[n % left]!.reference)));
        await drainSendings(h.ctx);
        expect([(await c.read(id)).state, fake.accepted.length]).toEqual(['paused', left]);
        expect((await stateCounts(h.ctx, c.id)).queued).toBe(120 - left);
        fake.latencyMs = 0;
        await c.ok('POST', `/sendings/${id}/resume`, {});
      } finally {
        await delivery.stop();
      }
      await c.leave();
      expect([(await c.read(id)).state, new Set(to()).size, fake.accepted.length]).toEqual(['sent', 120, 120]);
    });

    it('paused between the claim and the attempt, nothing leaves; stopped there, they are canceled', async () => {
      await people(4);
      for (const act of ['pause', 'stop'] as const) {
        const { id } = await c.write();
        await send(id, 4);
        await drainSendings(h.ctx);
        // Before the transaction that follows the claim, which is the attempt.
        let acted = false;
        const between: AppContext = { ...h.ctx, db: new Proxy(h.ctx.db, { get: (target, name) => {
          if (name !== 'transaction') return typeof Reflect.get(target, name) === 'function' ? (Reflect.get(target, name) as (...all: unknown[]) => unknown).bind(target) : Reflect.get(target, name);
          return async (work: never) => {
            const [claimed] = (await target.execute<{ n: number }>(sql`select count(*)::int as n from email_messages where state = 'sending' and batch_id is null and sending_id = ${id}`)).rows;
            if (claimed!.n > 0 && !acted) {
              acted = true;
              await c.ok('POST', `/sendings/${id}/${act}`, {});
            }
            return target.transaction(work);
          };
        } }) };
        await new Delivery(between).drain();
        expect([acted, fake.accepted.length]).toEqual([true, 0]);
        await c.leave();
        const states = new Set((await messagesOf(h.ctx, c.id)).filter(({ sendingId }) => sendingId === id).map(({ state }) => state));
        expect(states).toEqual(new Set([act === 'pause' ? 'queued' : 'canceled']));
        await c.ask('POST', `/sendings/${id}/stop`, {});
        await c.leave();
      }
    });

    it('paused before its first message and resumed, the whole wave leaves', async () => {
      await people(5);
      const { id } = await c.write();
      await send(id, 5);
      await c.ok('POST', `/sendings/${id}/pause`, {});
      await c.leave();
      expect(fake.accepted).toEqual([]);
      conflict(await c.act(id, 'pause'));
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await c.leave();
      expect([fake.accepted.length, (await c.read(id)).state]).toEqual([5, 'sent']);
    });

    it('a pause with an end resumes by itself, one moved or taken away does not, and the guard’s never', async () => {
      await people(1);
      const paused = async (body: object) => {
        const { id } = await c.write();
        await send(id, 1);
        await c.ok('POST', `/sendings/${id}/pause`, body);
        return id;
      };
      const [one, three] = [inHours(1), inHours(3)];
      const [own, moved, open, guard] = [await paused({ until: one.toISOString() }), await paused({ until: one.toISOString() }), await paused({ until: one.toISOString() }), await paused({})];
      const patch = async (id: string, pausedUntil: string | null) => c.ok('PATCH', `/campaigns/${id}`, { revision: (await c.read(id)).revision, pausedUntil });
      expect(await patch(moved, three.toISOString())).toMatchObject({ paused: { by: 'person', until: three.toISOString() } });
      await patch(open, null);
      await h.ctx.db.update(emailSendings).set({ pausedBy: 'guard', pausedUntil: one }).where(eq(emailSendings.id, guard));
      expect((await c.act(own, 'pause', { until: '2020-01-01T00:00:00Z' })).statusCode).toBe(400);
      const states = async () => Promise.all([own, moved, open, guard].map(async (id) => (await sendingRow(h.ctx, id)).state));
      clock(one);
      await c.leave();
      expect(await states()).toEqual(['sent', 'paused', 'paused', 'paused']);
      clock(three);
      await c.leave();
      expect(await states()).toEqual(['sent', 'sent', 'paused', 'paused']);
      const refused = await c.ask('PATCH', `/campaigns/${own}`, { revision: 0, pausedUntil: three.toISOString() });
      conflict(refused);
    });

    it('stopping cancels what has not left, for good, a message that comes back included', async () => {
      await people(6);
      const { id } = await c.write();
      await send(id, 6);
      await drainSendings(h.ctx);
      let calls = 0;
      // Two are taken, then the provider asks to slow down while a person stops it.
      fake.answer = async ({ messages }) => {
        calls += 1;
        if (calls <= 2) return undefined;
        if (calls === 3) {
          await c.ok('POST', `/sendings/${id}/stop`, {});
          // The runner cancels the rest now, with messages still on their way.
          await drainSendings(h.ctx);
          expect((await sendingRow(h.ctx, id)).finishedAt).toBeNull();
        }
        return every(messages, { outcome: 'retry', diagnostic: 'Busy' });
      };
      await deliver(h.ctx);
      await c.leave();
      expect(await stateCounts(h.ctx, c.id)).toEqual({ accepted: 2, canceled: 4 });
      const row = await sendingRow(h.ctx, id);
      expect([row.state, row.finishedAt !== null]).toEqual(['stopped', true]);
      fake.answer = () => undefined;
      await h.ctx.db.execute(sql`update email_messages set not_before = now()`);
      await provider.happens(provider.event('delivered', fake.accepted[0]!.reference));
      await c.leave();
      expect([fake.accepted.length, (await c.read(id)).state]).toEqual([2, 'stopped']);
      conflict(await c.act(id, 'resume'));
      const { counted, truth } = await countersAndTruth(h.ctx, c.id);
      expect(counted).toEqual(truth);
    });

    it('stopped before anybody was drawn, it is over at once', async () => {
      await people(1);
      const { id } = await c.write();
      await send(id, 1);
      await c.ok('POST', `/sendings/${id}/stop`, {});
      await c.leave();
      expect([await sendingRow(h.ctx, id), await messagesOf(h.ctx, c.id)]).toMatchObject([{ state: 'stopped', finishedAt: expect.any(Date) }, []]);
    });

    it('a batch in doubt is not sent again while its sending is paused, nor once it is stopped (EM-224)', async () => {
      fake.use(BATCHES_WITH_KEYS);
      await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(fake.capabilities)}::jsonb where provider = 'fake'`);
      await people(3);
      const { id } = await c.write();
      await send(id, 3);
      await drainSendings(h.ctx);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'socket hang up' });
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, c.id)).toEqual({ unknown: 3 });
      // Not over: the same request goes again under its key.
      await drainSendings(h.ctx);
      expect((await c.read(id)).state).toBe('sending');
      const calls = fake.calls.length;
      fake.answer = () => undefined;
      const due = () => h.ctx.db.update(emailSendBatches).set({ resolveAt: new Date(Date.now() - 1_000) });
      await c.ok('POST', `/sendings/${id}/pause`, {});
      await due();
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(calls);
      const [batch] = await h.ctx.db.select().from(emailSendBatches);
      expect([batch!.idempotencyKey !== null, batch!.resolveAt! > new Date()]).toEqual([true, true]);
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await due();
      await c.leave();
      expect([fake.calls.length, await stateCounts(h.ctx, c.id), (await c.read(id)).state]).toEqual([calls + 1, { accepted: 3 }, 'sent']);

      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'socket hang up' });
      const { id: other } = await c.write();
      await send(other, 3);
      await drainSendings(h.ctx);
      await deliver(h.ctx);
      await c.ok('POST', `/sendings/${other}/stop`, {});
      fake.answer = () => undefined;
      const before = fake.calls.length;
      await due();
      await c.leave();
      expect(fake.calls).toHaveLength(before);
      expect((await messagesOf(h.ctx, c.id)).filter(({ sendingId }) => sendingId === other).map(({ state }) => state)).toEqual(['unknown', 'unknown', 'unknown']);
    });

    it('a large paused campaign makes no look expensive, and resuming wakes the lane at once', async () => {
      await people(3);
      const [first, second] = [await c.write(), await c.write()];
      await send(first.id, 3);
      await drainSendings(h.ctx);
      await c.ok('POST', `/sendings/${first.id}/pause`, {});
      const delivery = new Delivery(h.ctx);
      await delivery.drain();
      const inside = delivery as unknown as { held: Map<string, { by: string; until: number }>; claim: (...all: unknown[]) => Promise<unknown> };
      const known = inside.held.get(c.connectionId)!;
      expect(known.by).toContain(first.id);
      known.until = performance.now() + 30_000;
      const claim = vi.spyOn(inside, 'claim');
      await delivery.drain();
      expect(claim).not.toHaveBeenCalled();
      // The wave of another is looked for at once, and a look that began before it was released puts nothing off.
      vi.spyOn(delivery, 'nudge').mockImplementation(() => undefined);
      delivery.released();
      await delivery.drain();
      expect(claim).toHaveBeenCalledTimes(1);
      expect(inside.held.has(c.connectionId)).toBe(true);
      inside.held.clear();
      const real = Delivery.prototype as unknown as { claim: (...all: unknown[]) => Promise<unknown> };
      claim.mockImplementationOnce(async (...all) => {
        const found = await real.claim.apply(delivery, all);
        delivery.released();
        return found;
      });
      await delivery.drain();
      expect([claim.mock.calls.length, inside.held.has(c.connectionId)]).toEqual([2, false]);
      await c.ok('POST', `/sendings/${first.id}/resume`, {});
      await delivery.drain();
      expect(fake.accepted).toHaveLength(3);
      // What nobody holds is no reason to look less often.
      await c.leave();
      await send(second.id, 3);
      await drainSendings(h.ctx);
      expect((await readLane(h.ctx.db, c.connectionId))!.heldSendings).toEqual([]);
    });
  });

  describe('until its end (EM-217, EM-475)', () => {
    it('leaves the list between staging and sending: skipped, not_subscribed', async () => {
      const [, leaving] = await people(2);
      const { id } = await c.write();
      await send(id, 2);
      await drainSendings(h.ctx);
      await c.ok('POST', `/lists/${c.listId}/subscriptions`, { contactId: leaving, state: 'unsubscribed' });
      await c.leave();
      expect(to()).toEqual(['p1@example.com']);
      const [skipped] = await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.contactId, leaving!));
      expect(skipped).toMatchObject({ state: 'skipped', stateReason: 'not_subscribed', wave: 1 });
      expect((await c.read(id)).state).toBe('sent');
    });

    it('who joins after the start is not added, and who is deleted before their turn receives nothing', async () => {
      const [gone] = await people(3);
      const { id } = await c.write();
      await send(id, 3);
      await drainSendings(h.ctx);
      await people(2, 'late');
      expect((await c.ask('DELETE', `/contacts/${gone}`)).statusCode).toBe(200);
      await c.leave();
      expect([to(), (await c.read(id)).state]).toEqual([['p2@example.com', 'p3@example.com'], 'sent']);
    });

    it('ends failed when none was accepted, then may be a draft again; stopped when some are unknown', async () => {
      await people(2);
      const { id } = await c.write();
      fake.answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'No' });
      await send(id, 2);
      await c.leave();
      expect(await c.read(id)).toMatchObject({ state: 'failed', finishedAt: expect.any(String) });
      expect(await c.ok('DELETE', `/sendings/${id}/schedule`)).toMatchObject({ state: 'draft', audience: null, waves: [], finishedAt: null });
      expect(await sendingRow(h.ctx, id)).toMatchObject({ version: null, contentVersionId: null, audienceSize: null, salt: null, stagedAt: null, stagedPlace: 0, releasedPlace: 0, heldOut: 0, testSize: 0, leftOut: {}, startedAt: null });
      expect([await messagesOf(h.ctx, c.id), await audienceOf(h.ctx, id)]).toEqual([[], []]);
      const { counted, truth } = await countersAndTruth(h.ctx, c.id);
      expect(counted).toEqual(truth);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      await send(id, 2);
      await c.leave();
      expect((await c.read(id)).state).toBe('stopped');
      const kinds = (await h.ctx.db.select().from(emailActivity).where(and(eq(emailActivity.subjectId, id), sql`kind in ('sending_failed', 'sending_finished')`)).orderBy(emailActivity.id)).map(({ kind, details }) => [kind, details.state]);
      expect(kinds).toEqual([['sending_failed', 'failed'], ['sending_finished', 'stopped']]);
    });

    it('its time started with its wave for those held out too, and they receive nothing', async () => {
      await people(10);
      const { id } = await c.write({ holdoutPercent: 20 });
      await send(id, 8);
      await c.leave();
      const audience = await audienceOf(h.ctx, id);
      expect([audience.length, audience.filter(({ heldOut }) => heldOut).length, fake.accepted.length]).toEqual([10, 2, 8]);
      expect(new Set(audience.map(({ startedAt }) => startedAt?.getTime())).size).toBe(1);
      const [wave] = await h.ctx.db.select().from(emailWaves);
      expect(wave).toMatchObject({ number: 1, fromPlace: 1, toPlace: 10, people: 8 });
      expect(audience[0]!.startedAt).toEqual(wave!.createdAt);
      expect(await c.read(id)).toMatchObject({ state: 'sent', audience: { size: 10, heldOut: 2 }, waves: [{ people: 8 }] });
    });

    it('started, it takes its plan, its guard and the end of a pause, and refuses the rest by name (EM-604)', async () => {
      await people(1);
      const { id } = await c.write();
      await send(id, 1);
      await c.ok('POST', `/sendings/${id}/pause`, {});
      const changed = await c.ask('PATCH', `/campaigns/${id}`, { revision: 0, content: { en: edition('Late', 'x') }, holdoutPercent: 5 });
      conflict(changed);
      expect(errorDetails(changed)).toMatchObject([{ path: 'content' }, { path: 'holdoutPercent' }]);
      const saved = await c.ok('PATCH', `/campaigns/${id}`, { revision: 0, guard: { bouncePercent: 1, complaintPercent: null } });
      expect([saved.revision, saved.changesNotInVersion]).toEqual([1, false]);
      expect((await sendingRow(h.ctx, id)).version!.guard).toEqual({ bouncePercent: 1, complaintPercent: null });
      await c.ok('POST', `/sendings/${id}/stop`, {});
      conflict(await c.ask('PATCH', `/campaigns/${id}`, { revision: 1, guard: null }));
    });

    it('what its staging refuses holds it, with what was found', async () => {
      await people(2);
      const [{ id: sample }] = (await c.ok('GET', '/senders')).senders.filter((one: { sample: boolean }) => one.sample);
      const test = (await c.ok('GET', '/connections')).connections.find((one: { provider: string }) => one.provider !== 'fake').id;
      await c.ok('PUT', '/streams/marketing', { connectionId: test, defaultSenderId: sample });
      await h.ctx.db.execute(sql`update email_senders set postal_address = '1 Quay Street'`);
      const { id } = await c.write();
      await send(id, 2);
      // Not through the API, which refuses it while a sending with that sender is on its way (EM-201).
      await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${c.connectionId}, default_sender_id = ${c.senderId} where stream = 'marketing'`);
      await c.leave();
      expect(await heldFor(id)).toMatchObject({ state: 'held', reason: 'preflight_failed', details: { checks: [{ check: 'sender' }] } });
      expect(fake.accepted).toEqual([]);
      // Who was drawn is not counted again: the number is of those who are still to receive it.
      expect(await c.ok('POST', `/sendings/${id}/preflight`, { of: 'version' })).toMatchObject({ recipients: 2, audience: null });
      expect((await c.act(id, 'confirm', { confirmRecipientCount: 3 })).statusCode).toBe(409);
      // Back to draft with who was drawn, and sent from there.
      expect(await c.ok('DELETE', `/sendings/${id}/schedule`)).toMatchObject({ state: 'draft', audience: null });
      await send(id, 2);
      await c.leave();
      expect(fake.accepted).toHaveLength(2);
    });

    it('its stream is not moved to a connection that has not verified the sender it was scheduled with (EM-201)', async () => {
      await people(1);
      const { id } = await c.write();
      await schedule(id, inHours(1), 1);
      await h.ctx.db.execute(sql`insert into email_connections (id, email_database_id, name, provider, state, next_check_at, credential_encrypted, capabilities) select 'ecn_other', email_database_id, 'Other', provider, state, next_check_at, credential_encrypted, capabilities from email_connections where id = ${c.connectionId}`);
      await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_other', ${c.id}, 'ecn_other', 'news.example.com', 'verified')`);
      await h.ctx.db.execute(sql`insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain) values ('snd_other', ${c.id}, 'News', 'News', 'a@news.example.com', 'news.example.com')`);
      const move = () => c.ask('PUT', '/streams/marketing', { connectionId: 'ecn_other', defaultSenderId: 'snd_other' });
      const refused = await move();
      expect([errorCode(refused), JSON.stringify(errorDetails(refused))]).toEqual(['domain_not_verified', expect.stringContaining('Spring')]);
      await c.ok('DELETE', `/sendings/${id}/schedule`);
      // Nor from one that has started and has no message yet, which nothing else would tell.
      await send(id, 1);
      expect(errorCode(await move())).toBe('domain_not_verified');
      await c.ok('POST', `/sendings/${id}/pause`, {});
      expect(errorCode(await move())).toBe('domain_not_verified');
      await c.ok('POST', `/sendings/${id}/stop`, {});
      expect((await move()).statusCode).toBe(200);
    });

    it('deleted once it was stopped, what was in doubt is not sent again', async () => {
      fake.use(BATCHES_WITH_KEYS);
      await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(fake.capabilities)}::jsonb where provider = 'fake'`);
      await people(2);
      const { id } = await c.write();
      await send(id, 2);
      await drainSendings(h.ctx);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      await deliver(h.ctx);
      await c.ok('POST', `/sendings/${id}/stop`, {});
      await drainSendings(h.ctx);
      expect((await c.ask('DELETE', `/campaigns/${id}`)).statusCode).toBe(200);
      const calls = fake.calls.length;
      await h.ctx.db.update(emailSendBatches).set({ resolveAt: new Date(Date.now() - 1_000) });
      await deliver(h.ctx);
      expect([fake.calls.length, await stateCounts(h.ctx, c.id)]).toEqual([calls, { unknown: 2 }]);
    });

    it('held after the draw, it goes on where it was, or is scheduled for whoever is there by then', async () => {
      await people(3);
      const drawn = async () => {
        const { id } = await c.write();
        await send(id, 3);
        const run = interrupted(h.ctx, 3, async () => h.ctx.db.transaction((tx) => moveSending(tx, id, ['sending'], { state: 'held', heldReason: 'wave_held', heldAt: new Date() })));
        await drainSendings(run.ctx);
        expect(await sendingRow(h.ctx, id)).toMatchObject({ state: 'held', audienceSize: 3 });
        return id;
      };
      const [on, later] = [await drawn(), await drawn()];
      await people(2, 'late');
      expect(await c.ok('POST', `/sendings/${on}/confirm`, { confirmRecipientCount: 3 })).toMatchObject({ state: 'sending' });
      await c.leave();
      expect(fake.accepted).toHaveLength(3);
      expect(errorDetails(await schedule(later, inHours(1), 3))).toMatchObject([{ message: '5' }]);
      const at = inHours(1);
      expect((await schedule(later, at, 5)).json()).toMatchObject({ state: 'scheduled', audience: null });
      expect((await messagesOf(h.ctx, c.id)).filter(({ sendingId }) => sendingId === later)).toEqual([]);
      clock(at);
      await c.leave();
      expect(fake.accepted).toHaveLength(8);
    });

    it('paused past the retention, it still knows whom it reached, and ends sent (EM-140)', async () => {
      await people(3);
      const { id } = await c.write();
      await send(id, 3);
      await drainSendings(h.ctx);
      let calls = 0;
      fake.answer = async ({ messages }) => {
        calls += 1;
        if (calls === 1) return undefined;
        if (calls === 2) await c.ok('POST', `/sendings/${id}/pause`, {});
        return every(messages, { outcome: 'retry', diagnostic: 'Busy' });
      };
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, c.id)).toEqual({ accepted: 1, queued: 2 });
      await h.ctx.db.execute(sql`update email_messages set created_at = created_at - interval '14 months', state_at = state_at - interval '14 months', accepted_at = accepted_at - interval '14 months', last_attempt_at = last_attempt_at - interval '14 months', not_before = now()`);
      await runEmailRetention(h.ctx);
      expect(await stateCounts(h.ctx, c.id)).toEqual({ accepted: 1, queued: 2 });
      fake.answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'No' });
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await c.leave();
      expect((await c.read(id)).state).toBe('sent');
      conflict(await c.ask('DELETE', `/sendings/${id}/schedule`));
      // Over, they leave with their time.
      await runEmailRetention(h.ctx);
      expect((await stateCounts(h.ctx, c.id)).accepted).toBeUndefined();
    });

    it('one whose messages left cannot go back to draft', async () => {
      await people(2);
      const { id } = await c.write();
      await send(id, 2);
      await c.leave();
      for (const state of ['held', 'failed'] as const) {
        await h.ctx.db.update(emailSendings).set({ state, finishedAt: null, heldReason: 'wave_held', heldAt: new Date(0) }).where(eq(emailSendings.id, id));
        conflict(await c.ask('DELETE', `/sendings/${id}/schedule`));
        conflict(await schedule(id, inHours(1), 2));
        if (state === 'held') {
          await drainSendings(h.ctx);
          expect((await sendingRow(h.ctx, id)).state).toBe('held');
        }
      }
    });

    it('a state changes by a move of EM-217 and no other, and only from where it was', async () => {
      await people(1);
      const { id } = await c.write();
      await expect(h.ctx.db.transaction((tx) => moveSending(tx, id, ['draft'], { state: 'sent' }))).rejects.toThrow(/cannot go from draft to sent/);
      expect(await h.ctx.db.transaction((tx) => moveSending(tx, id, ['paused'], { state: 'sending' }))).toBeNull();
      expect(await h.ctx.db.transaction((tx) => moveSending(tx, 'cmp_nobody', ['draft'], { state: 'sending' }))).toBeNull();
    });
  });
});
