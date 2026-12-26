import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { emailActivity, emailDatabases, emailMessages, emailSendings, emailWarmups, emailWaves } from '../../src/db/schema.js';
import { release } from '../../src/services/email/sending-acts.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { handedOver } from '../../src/services/email/waves.js';
import { rollWarmups } from '../../src/services/email/warmups.js';
import { errorCode, errorDetails } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { ADMIN_EMAIL, ADMIN_PASSWORD, TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { interrupted, mortal } from '../setup/interrupted.js';
import { deliver, messagesOf } from '../setup/mail.js';
import { addPeople, audienceOf, sendingRow } from '../setup/sendings.js';

/** Waves (EM-610 to EM-616, EM-262): released by a plan or by a person, each person once. */
describe('waves', () => {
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
  const people = (n: number, prefix = 'p') => addPeople(h.ctx, c.id, n, { prefix, lists: [c.listId] });
  const forward = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
  const plan = (...percents: number[]) => ({ steps: [...percents.map((percent) => ({ percent })), { rest: true }] });
  /** Sent, and its first wave gone when it leaves by itself. */
  const started = async (confirmRecipientCount: number, more: object = {}): Promise<string> => {
    const { id } = await c.write(more);
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount });
    await c.leave();
    return id;
  };
  const wavesOf = async (id: string) => (await h.ctx.db.select().from(emailWaves).where(eq(emailWaves.sendingId, id)).orderBy(emailWaves.number)).map((wave) => wave.people);
  const once = (n: number) => {
    const to = fake.accepted.map(({ to: { address } }) => address);
    expect([to.length, new Set(to).size]).toEqual([n, n]);
  };
  const heldBack = async (id: string) => (await c.read(id)).held;

  describe('by themselves', () => {
    it('releases 50, 150, 300 and 500 of 1,000, four hours apart, with nobody there', async () => {
      await people(1_000);
      const id = await started(1_000, { plan: plan(5, 15, 30) });
      let left = 50;
      once(left);
      for (const size of [150, 300, 500]) {
        await c.heard(id);
        forward(4 * HOUR - MINUTE);
        await c.leave();
        once(left);
        forward(MINUTE + 1_000);
        await c.leave();
        once((left += size));
      }
      expect(await wavesOf(id)).toEqual([50, 150, 300, 500]);
      const { state, waves, nextWave } = await c.read(id);
      expect([state, nextWave]).toEqual(['sent', null]);
      expect(waves.map(({ releasedBy, figures }: { releasedBy: unknown; figures: { accepted: number } }) => [releasedBy, figures.accepted])).toEqual([[null, 50], [null, 150], [null, 300], [null, 500]]);
      expect(waves.every(({ handedOverAt }: { handedOverAt: string | null }) => handedOverAt !== null)).toBe(true);
    }, 60_000);

    it('three people and a plan of four waves: three waves, each person once', async () => {
      await people(3);
      const id = await started(3, { plan: plan(5, 15, 30) });
      for (let n = 0; n < 4; n += 1) {
        await c.heard(id);
        forward(4 * HOUR + 1_000);
        await c.leave();
      }
      once(3);
      expect([await wavesOf(id), (await c.read(id)).state]).toEqual([[1, 1, 1], 'sent']);
    });

    it('says what comes next, and when, from the hand-over of the wave before', async () => {
      await people(20);
      const { id } = await c.write({ plan: { ...plan(95), everyMinutes: 60 } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 20 });
      await drainSendings(h.ctx);
      const late = (await messagesOf(h.ctx, c.id)).find(({ place }) => place === 1)!;
      fake.answer = ({ messages }) => (messages[0]!.to.address === late.address ? every(messages, { outcome: 'retry', diagnostic: 'Busy' }) : undefined);
      await c.leave();
      expect((await c.read(id)).nextWave).toMatchObject({ number: 2, people: 1, release: 'by_itself', at: null });
      fake.answer = () => undefined;
      await h.ctx.db.update(emailMessages).set({ notBefore: sql`now()` }).where(eq(emailMessages.id, late.id));
      forward(20 * MINUTE);
      const before = Date.now();
      await c.leave();
      const { nextWave, waves } = await c.read(id);
      expect(nextWave).toMatchObject({ number: 2, people: 1 });
      expect(Date.parse(waves[0].handedOverAt)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(nextWave.at) - Date.parse(waves[0].handedOverAt)).toBe(HOUR);
    });

    it('a wave is not handed over while one of its messages waits, those of quiet hours apart (EM-612)', async () => {
      await people(10);
      const id = await started(10, { plan: plan(50) });
      const [one] = await messagesOf(h.ctx, c.id);
      const is = async (state: 'queued' | 'sending', waitReason: string | null) => {
        await h.ctx.db.update(emailMessages).set({ state, waitReason }).where(eq(emailMessages.id, one!.id));
        return handedOver(h.ctx.db, id, 1);
      };
      expect([await handedOver(h.ctx.db, id, 1), await is('queued', null), await is('queued', 'retry'), await is('sending', null), await is('queued', 'quiet_hours')]).toEqual([true, false, false, false, true]);
      // One that was not released is not handed over either.
      expect(await handedOver(h.ctx.db, id, 2)).toBe(false);
    });

    it('sent at once, more than 2,000 people begin with a first tenth, 500 at least, and the rest follows half an hour later', async () => {
      await people(2_100);
      const id = await started(2_100);
      once(500);
      await c.heard(id);
      forward(29 * MINUTE);
      await c.leave();
      once(500);
      forward(2 * MINUTE);
      await c.leave();
      once(2_100);
      expect(await wavesOf(id)).toEqual([500, 1_600]);
    }, 60_000);

    it('whoever is held out starts with the wave their place falls in, and nobody is left behind the last', async () => {
      await people(40);
      const id = await started(30, { plan: plan(50), holdoutPercent: 25 });
      const [first] = await h.ctx.db.select().from(emailWaves).where(eq(emailWaves.sendingId, id));
      for (const { place, startedAt } of await audienceOf(h.ctx, id)) expect(startedAt !== null, `place ${place}`).toBe(place <= first!.toPlace);
      await c.heard(id);
      forward(5 * HOUR);
      await c.leave();
      expect(await wavesOf(id)).toEqual([15, 15]);
      expect((await audienceOf(h.ctx, id)).every(({ startedAt }) => startedAt !== null)).toBe(true);
      expect((await c.read(id)).state).toBe('sent');
    });

    it('everybody left is deleted before their wave: it ends, whoever was to release the next', async () => {
      const ids = await people(10);
      const id = await started(10, { plan: { ...plan(20), release: 'by_hand' } });
      expect((await c.act(id, 'release', { percent: 20, wave: 1, confirmRecipientCount: 2 })).statusCode).toBe(200);
      await c.leave();
      const reached = new Set((await messagesOf(h.ctx, c.id)).filter(({ state }) => state === 'accepted').map(({ contactId }) => contactId));
      for (const contact of ids.filter((one) => !reached.has(one))) await c.ask('DELETE', `/contacts/${contact}`);
      await c.leave();
      expect([(await c.read(id)).state, fake.accepted.length]).toEqual(['sent', 2]);
    });
  });

  describe('the plan', () => {
    it('edited after the second wave, it applies to the third', async () => {
      await people(100);
      const id = await started(100, { plan: plan(10, 20, 30) });
      await c.heard(id);
      forward(4 * HOUR + 1_000);
      await c.leave();
      const { revision, nextWave } = await c.read(id);
      expect(nextWave).toMatchObject({ number: 3, people: 30 });
      const changed = await c.ok('PATCH', `/campaigns/${id}`, { revision, plan: { ...plan(10, 20, 5, 5), everyMinutes: 30 } });
      expect(changed.nextWave).toMatchObject({ number: 3, people: 5 });
      expect(Date.parse(changed.nextWave.at) - Date.parse(changed.waves[1].handedOverAt)).toBe(30 * MINUTE);
      await c.heard(id);
      forward(31 * MINUTE);
      await c.leave();
      expect(await wavesOf(id)).toEqual([10, 20, 5]);
      // By hand from here on: nothing leaves by itself any more.
      const again = await c.read(id);
      expect((await c.ok('PATCH', `/campaigns/${id}`, { revision: again.revision, plan: { ...plan(10, 20, 5, 5), release: 'by_hand' } })).nextWave).toMatchObject({ release: 'by_hand', at: null });
      await c.heard(id);
      forward(12 * HOUR);
      await c.leave();
      expect(await wavesOf(id)).toEqual([10, 20, 5]);
    });

    it('edited before any transaction of a runner that releases, it takes nobody twice and leaves nobody', async () => {
      await people(12);
      for (let at = 1; ; at += 1) {
        fake.accepted.length = 0;
        const { id } = await c.write({ plan: { ...plan(50), everyMinutes: 1 } });
        await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 12 });
        const other = interrupted(h.ctx, at, async () => {
          const { revision } = await c.read(id);
          await c.ok('PATCH', `/campaigns/${id}`, { revision, plan: { ...plan(25, 25), everyMinutes: 2 } });
        });
        await drainSendings(other.ctx);
        for (let n = 0; n < 4; n += 1) {
          await c.leave();
          await c.heard(id);
          forward(3 * MINUTE);
        }
        await c.leave();
        once(12);
        expect((await c.read(id)).state).toBe('sent');
        if (other.count() < at) break;
      }
    }, 120_000);

    it('that follows the warm-up: on day 3 its volume leaves and no more, and a receipt still does', async () => {
      const [{ id: domainId }] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_domains`)).rows as [{ id: string }];
      const warmup = await c.ok('POST', '/warmups', { domainId, firstVolume: 10, targetVolume: 100, days: 5 });
      const volumes = warmup.volumes as number[];
      await h.ctx.db.update(emailWarmups).set({ day: 3 }).where(eq(emailWarmups.id, warmup.id));
      await people(200);
      const id = await started(200, { plan: { warmup: true } });
      once(volumes[2]!);
      expect(await wavesOf(id)).toEqual([volumes[2]]);
      expect((await c.ask('POST', '/messages', { to: 'buyer@example.com', content: { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } } })).statusCode).toBe(202);
      await deliver(h.ctx);
      expect(fake.accepted.at(-1)!.to.address).toBe('buyer@example.com');
      await c.leave();
      once(volumes[2]! + 1);
      // The next day, the next volume, but for nothing else.
      await c.heard(id);
      forward(24 * HOUR + 1_000);
      await rollWarmups(h.ctx);
      await c.leave();
      expect(await wavesOf(id)).toEqual([volumes[2], volumes[3]]);
      once(volumes[2]! + volumes[3]! + 1);
    });

    it('at once from a domain that is warming up: its page says how many wait for the next day (EM-266)', async () => {
      const [{ id: domainId, name }] = (await h.ctx.db.execute<{ id: string; name: string }>(sql`select id, name from email_domains`)).rows as [{ id: string; name: string }];
      const { id: planId } = await c.ok('POST', '/warmups', { domainId, firstVolume: 10, targetVolume: 100, days: 5 });
      await people(25);
      const id = await started(25);
      once(10);
      const { waits } = await c.read(id);
      expect(waits).toEqual([{ for: 'warmup', connection: null, domain: name, people: 15, until: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString(), expectedEnd: expect.any(String) }]);
      // The same day as the page of the plan says, for this sending.
      const finishes = async () => ((await c.ok('GET', `/warmups/${planId}`)).sendings as { sendingId: string; finishesOn: string | null }[]).find((one) => one.sendingId === id)!.finishesOn;
      expect((waits as { expectedEnd: string }[])[0]!.expectedEnd).toBe(`${await finishes()}T00:00:00.000Z`);
      // Paused, its day comes again: later, and the same on both.
      await c.ok('PATCH', `/warmups/${planId}`, { state: 'paused' });
      expect((await c.read(id)).waits[0].expectedEnd).toBe(`${await finishes()}T00:00:00.000Z`);
    });

    it('that follows a warm-up nobody started is at once, with the first tenth of so many people', async () => {
      await people(2_100);
      const id = await started(2_100, { plan: { warmup: true } });
      expect([await wavesOf(id), (await c.read(id)).nextWave.people]).toEqual([[500], 1_600]);
    }, 60_000);
  });

  describe('by a person', () => {
    const byHand = { ...plan(20, 30), release: 'by_hand' };

    it('nothing leaves by itself, not even the first; released by hand, a wave says by whom and to how many', async () => {
      await people(10);
      const id = await started(10, { plan: byHand });
      forward(24 * HOUR);
      h.cookie = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
      await c.leave();
      once(0);
      expect((await c.read(id)).nextWave).toEqual({ number: 1, people: 2, release: 'by_hand', at: null });
      const answer = await c.act(id, 'release', { percent: 20, wave: 1, confirmRecipientCount: 2 });
      expect(answer.json()).toMatchObject({ waves: [{ number: 1, people: 2, releasedBy: { kind: 'user' } }] });
      await c.leave();
      once(2);
      // It has heard nothing, and a person decides all the same, with the figures.
      expect((await c.read(id)).news).toEqual({ accepted: 2, silent: 2 });
      expect((await c.act(id, 'release', { people: 5, wave: 2, confirmRecipientCount: 5 })).statusCode).toBe(200);
      await c.leave();
      once(7);
    });

    it('a release without a size is refused, as is one of two sizes, of more than there are, or whose number is wrong', async () => {
      await people(10);
      const id = await started(10, { plan: byHand });
      const refused = async (body: object, code: string, detail?: object) => {
        const answer = await c.act(id, 'release', body);
        expect([errorCode(answer), errorDetails(answer)], JSON.stringify(body)).toMatchObject([code, detail ? [detail] : []]);
      };
      for (const body of [{ wave: 1 }, { wave: 1, confirmRecipientCount: 2 }, { wave: 1, people: 0 }, { wave: 1, percent: 101 }, { wave: 1, percent: 20, people: 2 }, { people: 2, confirmRecipientCount: 2 }]) expect(errorCode(await c.act(id, 'release', body)), JSON.stringify(body)).toBe('validation_failed');
      await refused({ wave: 1, percent: 20 }, 'recipient_count_mismatch', { path: 'confirmRecipientCount', message: '2' });
      await refused({ wave: 1, people: 50, confirmRecipientCount: 50 }, 'recipient_count_mismatch', { message: '10' });
      await c.leave();
      expect(await wavesOf(id)).toEqual([]);
    });

    it('two people press Release: one wave', async () => {
      await people(20);
      const id = await started(20, { plan: byHand });
      const press = () => c.act(id, 'release', { people: 5, confirmRecipientCount: 5, wave: 1 });
      const answers = await Promise.all([press(), press(), press()]);
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([200, 409, 409]);
      expect(errorCode(answers.find(({ statusCode }) => statusCode === 409)!)).toBe('sending_state_conflict');
      expect(errorCode(await press())).toBe('sending_state_conflict');
      await c.leave();
      expect(await wavesOf(id)).toEqual([5]);
      once(5);
    });

    it('somebody releases between what another read and their release: theirs is refused, also inside it', async () => {
      await people(20);
      const id = await started(20, { plan: byHand });
      const principal = { kind: 'user', userId: (await h.ctx.db.execute<{ id: string }>(sql`select id from users limit 1`)).rows[0]!.id } as never;
      const other = interrupted(h.ctx, 1, () => c.ok('POST', `/sendings/${id}/release`, { people: 5, wave: 1, confirmRecipientCount: 5 }));
      const [database] = await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, c.id));
      await expect(release(other.ctx, database!, principal, id, { people: 5, wave: 1, confirmRecipientCount: 5 })).rejects.toMatchObject({ code: 'sending_state_conflict' });
      await c.leave();
      expect(await wavesOf(id)).toEqual([5]);
    });

    it('a person releases before any transaction of a runner that does the same: one wave, whoever is first', async () => {
      await people(12);
      for (let at = 1; ; at += 1) {
        fake.accepted.length = 0;
        const id = await started(12, { plan: { ...plan(25, 25), everyMinutes: 1 } });
        await c.heard(id);
        forward(2 * MINUTE);
        let status = 0;
        const other = interrupted(h.ctx, at, async () => {
          status = (await c.act(id, 'release', { people: 4, confirmRecipientCount: 4, wave: 2 })).statusCode;
        });
        await drainSendings(other.ctx);
        const waves = await wavesOf(id);
        expect(waves, `at ${at}`).toEqual(status === 200 ? [3, 4] : [3, 3]);
        await c.leave();
        once(status === 200 ? 7 : 6);
        await c.ok('POST', `/sendings/${id}/stop`);
        await c.leave();
        if (other.count() < at) break;
      }
    }, 120_000);

    it('holds the next wave, which then waits for them, while what was released goes on; and it goes on', async () => {
      await people(10);
      const { id } = await c.write({ plan: { ...plan(50), everyMinutes: 60 } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 10 });
      await drainSendings(h.ctx);
      expect((await c.act(id, 'hold')).json()).toMatchObject({ state: 'held', held: { reason: 'wave_held' } });
      await c.leave();
      once(5);
      await c.heard(id);
      forward(3 * HOUR);
      await c.leave();
      once(5);
      expect((await c.act(id, 'confirm', { confirmRecipientCount: 5 })).json()).toMatchObject({ state: 'sending' });
      await c.leave();
      once(10);
      expect((await c.act(id, 'hold')).statusCode).toBe(409);
    });

    it('holds the wave that was read, and no other: asked too late, nothing is held', async () => {
      await people(20);
      const id = await started(20, { plan: { ...plan(10, 10), release: 'by_hand' } });
      expect((await c.act(id, 'release', { people: 2, wave: 1, confirmRecipientCount: 2 })).statusCode).toBe(200);
      for (const wave of [1, 3, null]) {
        const late = await c.act(id, 'hold', { wave });
        expect([late.statusCode, errorCode(late), errorDetails(late)[0]!.path]).toEqual([409, 'sending_state_conflict', 'wave']);
      }
      expect((await c.read(id)).state).toBe('sending');
      expect((await c.act(id, 'hold', { wave: 2 })).json()).toMatchObject({ state: 'held', held: { reason: 'wave_held' }, nextWave: { number: 2 } });
    });

    it('holds one of which nobody is drawn yet, whose next wave is read as null', async () => {
      await people(5);
      const { id } = await c.write({ plan: { ...plan(20), release: 'by_hand' } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 5 });
      expect((await c.read(id)).nextWave).toBeNull();
      expect((await c.act(id, 'hold', { wave: 1 })).statusCode).toBe(409);
      expect((await c.act(id, 'hold', { wave: null })).statusCode).toBe(200);
    });

    it('releases one that is held, and what was planned after it goes on', async () => {
      await people(10);
      const id = await started(10, { plan: { ...plan(20, 30), everyMinutes: 60 } });
      await c.ok('POST', `/sendings/${id}/hold`);
      expect((await c.act(id, 'release', { people: 1, wave: 2, confirmRecipientCount: 1 })).json()).toMatchObject({ state: 'sending', held: null });
      await c.leave();
      expect(await wavesOf(id)).toEqual([2, 1]);
      await c.heard(id);
      forward(61 * MINUTE);
      await c.leave();
      expect(await wavesOf(id)).toEqual([2, 1, 7]);
    });

    it('releases now what would leave by itself, and the plan counts from there', async () => {
      await people(100);
      const id = await started(100, { plan: plan(10, 20) });
      await c.act(id, 'release', { percent: 20, wave: 2, confirmRecipientCount: 20 });
      await c.leave();
      await c.heard(id);
      forward(4 * HOUR - MINUTE);
      await c.leave();
      expect(await wavesOf(id)).toEqual([10, 20]);
      forward(2 * MINUTE);
      await c.leave();
      expect(await wavesOf(id)).toEqual([10, 20, 70]);
    });

    it('is refused before it is ready, while it is paused, held for another reason, or with nothing left', async () => {
      await people(4);
      const { id } = await c.write({ plan: byHand });
      const press = () => c.act(id, 'release', { people: 1, wave: 1, confirmRecipientCount: 1 });
      expect(errorCode(await press())).toBe('sending_state_conflict');
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 4 });
      expect(errorCode(await press())).toBe('sending_state_conflict');
      await c.leave();
      await c.ok('POST', `/sendings/${id}/pause`, {});
      expect(errorCode(await press())).toBe('sending_state_conflict');
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await h.ctx.db.update(emailSendings).set({ state: 'held', heldReason: 'key_sending_off', heldAt: new Date() }).where(eq(emailSendings.id, id));
      expect(errorCode(await press())).toBe('sending_state_conflict');
      await h.ctx.db.update(emailSendings).set({ state: 'sending', heldReason: null, heldAt: null }).where(eq(emailSendings.id, id));
      expect((await c.act(id, 'release', { percent: 100, wave: 1, confirmRecipientCount: 4 })).statusCode).toBe(200);
      expect(errorCode(await press())).toBe('sending_state_conflict');
    });

    it.each(['before anybody is drawn', 'while its messages are made'])('held %s, all is made ready, nothing leaves, and a wave released leaves once', async (when) => {
      await people(1_200);
      const { id } = await c.write({ plan: plan(50) });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 1_200 });
      if (when === 'while its messages are made') {
        // Drawn, and a thousand messages made.
        await drainSendings(mortal(h.ctx, 2, true)).catch(() => undefined);
        expect(await sendingRow(h.ctx, id)).toMatchObject({ stagedPlace: 1_000, stagedAt: null });
      }
      await c.ok('POST', `/sendings/${id}/hold`);
      await c.leave();
      expect(await sendingRow(h.ctx, id)).toMatchObject({ state: 'held', heldReason: 'wave_held', audienceSize: 1_200, stagedPlace: 1_200, stagedAt: expect.any(Date), releasedPlace: 0 });
      expect(fake.accepted).toEqual([]);
      await c.ok('POST', `/sendings/${id}/release`, { people: 30, wave: 1, confirmRecipientCount: 30 });
      await c.leave();
      once(30);
    });

    it('one held before anybody is drawn is held for what is found then, and its wave stays on hold; a hold for anything else stops it', async () => {
      await people(3);
      const start = async () => {
        const { id } = await c.write({});
        await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 3 });
        return id as string;
      };
      const [grown, stopped] = [await start(), await start()];
      await c.ok('POST', `/sendings/${grown}/hold`);
      await h.ctx.db.update(emailSendings).set({ state: 'held', heldReason: 'key_sending_off', heldAt: new Date(), heldDetails: {} }).where(eq(emailSendings.id, stopped));
      await people(20, 'more');
      await c.leave();
      expect(await sendingRow(h.ctx, stopped)).toMatchObject({ state: 'held', heldReason: 'key_sending_off', audienceSize: null });
      expect(await sendingRow(h.ctx, grown)).toMatchObject({ state: 'held', heldReason: 'audience_grew', heldDetails: { confirmed: 3, recipients: 23, waveHeld: true }, audienceSize: null });
      await c.ok('POST', `/sendings/${grown}/confirm`, { confirmRecipientCount: 23 });
      await c.leave();
      expect(await sendingRow(h.ctx, grown)).toMatchObject({ state: 'held', heldReason: 'wave_held', audienceSize: 23, releasedPlace: 0 });
      expect(fake.accepted).toEqual([]);
    });

    it('a key releases while key sending is on, and holds always (EM-150)', async () => {
      await people(4);
      const id = await started(4, { plan: byHand });
      const release = () => c.byKey('POST', `/sendings/${id}/release`, { people: 1, wave: 1, confirmRecipientCount: 1 });
      expect(errorCode(await release())).toBe('key_sending_disabled');
      expect((await c.byKey('POST', `/sendings/${id}/hold`)).statusCode).toBe(200);
      await c.ok('PATCH', '', { keySending: true });
      expect((await release()).json()).toMatchObject({ startedBy: { kind: 'key' }, waves: [{ releasedBy: { kind: 'key' } }] });
      const kinds = (await h.ctx.db.select().from(emailActivity).where(and(eq(emailActivity.emailDatabaseId, c.id), eq(emailActivity.subjectId, id))).orderBy(emailActivity.id)).map(({ kind }) => kind);
      expect(kinds).toEqual(['sending_sent', 'sending_held', 'wave_released']);
    });
  });

  it('a runner killed at any transaction of the second wave is followed by one that ends it: each person once', async () => {
    await people(12);
    const log = { ...h.ctx.log, error: () => undefined } as never;
    for (const afterCommit of [false, true]) {
      for (let at = 1; at <= 6; at += 1) {
        fake.accepted.length = 0;
        const id = await started(12, { plan: { ...plan(25), everyMinutes: 1 } });
        await c.heard(id);
        forward(2 * MINUTE);
        await drainSendings({ ...mortal(h.ctx, at, afterCommit), log }).catch(() => undefined);
        await c.leave();
        once(12);
        const { state, nextWaveAt } = await sendingRow(h.ctx, id);
        expect([state, nextWaveAt, await wavesOf(id)]).toEqual(['sent', null, [3, 9]]);
      }
    }
  }, 120_000);

  it('held or paused for hours, the next wave does not leave twice nor early', async () => {
    await people(10);
    const id = await started(10, { plan: { ...plan(50), everyMinutes: 60 } });
    await c.heard(id);
    await c.ok('POST', `/sendings/${id}/pause`, {});
    forward(3 * HOUR);
    await c.leave();
    once(5);
    expect(await heldBack(id)).toBeNull();
    await c.ok('POST', `/sendings/${id}/resume`, {});
    await Promise.all([drainSendings(h.ctx), drainSendings(h.ctx)]);
    await c.leave();
    once(10);
    expect(await wavesOf(id)).toEqual([5, 5]);
  });
});
