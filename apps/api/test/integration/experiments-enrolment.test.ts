import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bucket } from '@inlet/shared';
import { testInstallationId } from '../../src/services/analytics-derive.js';
import { runAnalyticsRetention } from '../../src/services/analytics-retention.js';
import { analyticsDatabases } from '../../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { DAY, eventId, HOUR, installation, observed, SALT, session, world, type World } from '../setup/experiment-runs.js';
import { createHarness, type Harness } from '../setup/harness.js';

/** Who a run enrols, and when (Experiments EX-012 to EX-017, Appendix B.1). */

/** The first installations that the salt draws into each variant at 50/50. */
const drawn = (variant: 'a' | 'b', salt = SALT) => Array.from({ length: 60 }, (_, n) => n + 1).filter((n) => (bucket(salt, 'v', installation(n)) < 5000 ? 'a' : 'b') === variant);

describe('the enrolment of a run', () => {
  let h: Harness;
  let w: World;
  let s: number;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    w = await world(h);
    s = w.start;
  });

  it('assigns by the first event with the drawn variant, and nobody by an event with another', async () => {
    const [waits, late] = drawn('a');
    const [fine] = drawn('b');
    const run = await w.begin({ salt: SALT });
    await w.send([
      { at: s + HOUR, unit: fine, variant: 'b' },
      { at: s + HOUR, unit: waits, variant: 'b' },
      { at: s + HOUR, unit: late, variant: 'b' },
      { at: s + 2 * HOUR, unit: late, variant: 'a' },
      { at: s + 3 * HOUR, unit: late, variant: 'a' },
      { at: s + 2 * HOUR, unit: 99 },
      { at: s + 2 * HOUR, unit: 98, variant: 'a', key: 'another' },
      { at: s - HOUR, unit: 97, variant: 'a' },
    ]);
    await w.pass(s + 4 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: fine, variant: 'b', hours: 1 }, { unit: late, variant: 'a', hours: 2 }].sort((x, y) => x.unit! - y.unit!));
    // Its other variant was before its own: nothing odd about it.
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1, otherVariant: 0 }, b: { enrolled: 1, otherVariant: 0 } });
    await w.send([{ at: s + 5 * HOUR, unit: late, variant: 'b' }]);
    await w.pass(s + 6 * HOUR);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1, otherVariant: 1 }, b: { enrolled: 1, otherVariant: 0 } });
  });

  it('keeps the first variant of a test the application assigns, and counts who is seen in both', async () => {
    const run = await w.begin();
    await w.send([
      { at: s + HOUR, unit: 1, variant: 'a' },
      { at: s + 2 * HOUR, unit: 1, variant: 'b' },
      { at: s + HOUR, unit: 2, variant: 'b', id: eventId(2) },
      { at: s + HOUR, unit: 2, variant: 'a', id: eventId(1) },
      { at: s + HOUR, unit: 3, variant: 'c' },
      { at: s + 2 * HOUR, unit: 3, variant: 'b' },
      { at: s + HOUR, unit: 4, variant: 'b' },
    ]);
    await w.pass(s + 3 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, variant: 'a' }, { unit: 2, variant: 'a' }, { unit: 3, variant: 'b', hours: 2 }, { unit: 4, variant: 'b' }]);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 2, otherVariant: 1 }, b: { enrolled: 2, otherVariant: 0 } });
    // In a later pass, and for a variant that is no longer the first: an event that arrives late says it began with the other.
    await w.send([{ at: s + 4 * HOUR, unit: 4, variant: 'a' }]);
    await w.send([{ at: s + HOUR / 2, unit: 1, variant: 'b' }], s + 4 * HOUR);
    await w.pass(s + 5 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, variant: 'b', hours: 0.5 }, { unit: 2 }, { unit: 3 }, { unit: 4, variant: 'b', hours: 1 }]);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1, otherVariant: 0 }, b: { enrolled: 3, otherVariant: 2 } });
  });

  it('enrols at the first activation at or after the assignment, and not before it', async () => {
    await w.send([{ at: s - DAY, unit: 50, name: 'paywall_viewed' }]);
    const run = await w.begin({ activation: 'paywall_viewed' });
    await w.send([
      { at: s + HOUR, unit: 1, name: 'paywall_viewed' },
      { at: s + 2 * HOUR, unit: 1, variant: 'a' },
      { at: s + 3 * HOUR, unit: 1, name: 'paywall_viewed' },
      { at: s + 4 * HOUR, unit: 1, name: 'paywall_viewed' },
      // One that carries the variant is both.
      { at: s + 2 * HOUR, unit: 2, variant: 'b', name: 'paywall_viewed' },
      // At the same instant, the order of their IDs.
      { at: s + 2 * HOUR, unit: 3, variant: 'b', id: eventId(5) },
      { at: s + 2 * HOUR, unit: 3, name: 'paywall_viewed', id: eventId(6) },
      { at: s + 2 * HOUR, unit: 4, variant: 'b', id: eventId(8) },
      { at: s + 2 * HOUR, unit: 4, name: 'paywall_viewed', id: eventId(7) },
      { at: s + 2 * HOUR, unit: 5, variant: 'a' },
      { at: s + 2 * HOUR, unit: 6, name: 'paywall_viewed' },
    ]);
    await w.pass(s + 5 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, hours: 3 }, { unit: 2, hours: 2 }, { unit: 3, hours: 2 }]);
    expect(await w.enrolled(run)).toHaveLength(3);
    await w.send([{ at: s + 9 * DAY, unit: 5, name: 'paywall_viewed' }]);
    await w.pass(s + 9 * DAY + HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1 }, { unit: 2 }, { unit: 3 }, { unit: 5, hours: 216, variant: 'a' }]);
  });

  it('takes the activation that nobody had sent before the start', async () => {
    const run = await w.begin({ activation: 'paywall_viewed' });
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + 2 * HOUR, unit: 1, name: 'paywall_viewed' }]);
    await w.pass(s + 3 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, hours: 2 }]);
  });

  it('leaves out background events, servers, the test installation and, for installations, ephemeral ones; takes ephemeral ones for user IDs', async () => {
    const installations = await w.begin();
    const users = await w.begin({ unit: 'user', key: 'people' });
    const both = { a: 'a' };
    const experiments = { exp: both.a, people: both.a };
    await w.send([
      { at: s + HOUR, unit: 1, user: 'ann', experiments },
      { at: s + HOUR, unit: 2, user: 'bob', platform: 'server', experiments },
      { at: s + HOUR, user: 'cid', platform: 'server', experiments },
      { at: s + HOUR, user: 'cyd', experiments },
      { at: s + HOUR, unit: 3, user: 'dee', ephemeral: true, experiments },
      { at: s + HOUR, installationId: testInstallationId(w.database.installationSecret), user: 'eve', experiments },
      // One person on two installations is one unit, and an event without a user ID is nobody's.
      { at: s + HOUR / 2, unit: 4, user: 'ann', experiments },
      { at: s + HOUR, unit: 5, experiments },
    ]);
    await w.pass(s + 2 * HOUR);
    expect((await w.enrolled(installations)).map((one) => one.unit)).toEqual([1, 4, 5]);
    expect((await w.enrolled(users)).map((one) => [one.unit, one.hours])).toEqual([['ann', 0.5], ['dee', 1]]);
  });

  it('tests the filters, and a new installation, on the event that enrols', async () => {
    await w.send([{ at: s - DAY, unit: 3 }]);
    const run = await w.begin({
      activation: 'paywall_viewed',
      definition: { newInstallations: true, filters: [{ field: 'platform', op: 'is', values: ['ios'] }, { field: 'country', op: 'is', values: ['FR'] }, { field: 'country', op: 'is', values: ['BE'] }] },
    });
    await w.send([
      { at: s + HOUR, unit: 1, variant: 'a', platform: 'android', country: 'US' },
      { at: s + 2 * HOUR, unit: 1, name: 'paywall_viewed', country: 'FR' },
      { at: s + HOUR, unit: 2, variant: 'a', country: 'FR' },
      { at: s + 2 * HOUR, unit: 2, name: 'paywall_viewed', platform: 'android', country: 'FR' },
      { at: s + 3 * HOUR, unit: 2, name: 'paywall_viewed', country: 'FR' },
      { at: s + 2 * HOUR, unit: 3, variant: 'a', name: 'paywall_viewed', country: 'FR' },
      { at: s + 2 * HOUR, unit: 4, variant: 'b', name: 'paywall_viewed', country: 'BE' },
      { at: s + 2 * HOUR, unit: 5, variant: 'b', name: 'paywall_viewed', country: 'DE' },
    ]);
    await w.pass(s + 4 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([
      { unit: 1, passes: true, fresh: true, platform: 'ios' }, { unit: 2, passes: false, fresh: true, hours: 2 }, { unit: 3, passes: false, fresh: false }, { unit: 4, passes: true }, { unit: 5, passes: false },
    ]);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1 }, b: { enrolled: 1 } });
  });

  it('puts right who is new once the record of the installation is there', async () => {
    const run = await w.begin({ definition: { newInstallations: true } });
    const store = h.ctx.eventStore!;
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    // What an application kept from before the run comes with what enrols.
    await w.send([{ at: s - HOUR, unit: 2 }, { at: s + HOUR, unit: 2, variant: 'a' }], s + HOUR + 1);
    // The views of an insert are written one after the other, and that of the events is not the last.
    await store.command('DELETE FROM installation_index WHERE database_key = {key:UInt32}', { key: w.database.key });
    await w.pass(s + HOUR + 2);
    await store.command(`INSERT INTO events_ingest SELECT *, true AS is_replay, 'none' AS session_event FROM events WHERE database_key = {key:UInt32}`, { key: w.database.key });
    await w.pass(s + 2 * HOUR + 2);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, passes: true, fresh: true }, { unit: 2, passes: false, fresh: false }]);
  });

  it('moves an enrolment earlier for a late event, an activation of an untouched week included, and never once counted', async () => {
    await w.send([{ at: s - DAY, unit: 50, name: 'paywall_viewed' }]);
    const run = await w.begin({ activation: 'paywall_viewed' });
    await w.daily(s, s + 15 * DAY);
    await w.send([
      { at: s + 8 * DAY, unit: 1, name: 'paywall_viewed' },
      { at: s + 15 * DAY, unit: 1, variant: 'a' },
      { at: s + 15 * DAY + HOUR, unit: 1, name: 'paywall_viewed' },
    ]);
    await w.pass(s + 16 * DAY);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, hours: 15 * 24 + 1 }]);
    // Of the first week, received in the third. The activation is of the second, where nothing was written since.
    await w.send([{ at: s + DAY, unit: 1, variant: 'b' }], s + 16 * DAY + HOUR);
    await w.pass(s + 16 * DAY + 2 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, variant: 'b', hours: 8 * 24 }]);

    await w.pass(s + 17 * DAY);
    expect(await w.units(run)).toEqual({ b: 1 });
    const figures = await w.figuresOf(run);
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + 2 * HOUR, unit: 1, name: 'paywall_viewed' }], s + 17 * DAY + HOUR);
    await w.pass(s + 17 * DAY + 2 * HOUR);
    await w.pass(s + 30 * DAY);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, variant: 'b', hours: 8 * 24 }]);
    expect(await w.figuresOf(run)).toEqual(figures);
  });

  it('reads no more than the days that new events reached', async () => {
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    await w.pass(s + 2 * HOUR);
    await w.send([{ at: s + 9 * DAY, unit: 2, variant: 'a' }]);
    const days: unknown[] = [];
    const watched = observed(h.ctx.eventStore!, {
      before: (sql, params) => void (sql.includes('has(experiment_keys') && days.push(Object.values(params).filter((value) => /^\d{4}-\d\d-\d\d$/.test(String(value))))),
    });
    await w.pass(s + 9 * DAY + HOUR, { ...h.ctx, eventStore: watched });
    const day = new Date(s + 9 * DAY).toISOString().slice(0, 10);
    expect(days).toEqual([[day, day]]);
    expect(await w.enrolled(run)).toHaveLength(2);
  });

  it('shows the share of units that had the variant before the run', async () => {
    const [one, two, three] = drawn('a') as [number, number, number];
    const [four] = drawn('b') as [number];
    await w.send([
      { at: s - 20 * DAY, unit: one, variant: 'a' },
      { at: s - HOUR, unit: four, variant: 'b' },
      // Not what it was drawn into.
      { at: s - HOUR, unit: two, variant: 'b' },
      { at: s - HOUR, unit: 59, variant: 'a' },
    ]);
    const run = await w.begin({ salt: SALT });
    await w.send([{ at: s + HOUR, unit: one, variant: 'a' }, { at: s + HOUR, unit: two, variant: 'a' }, { at: s + HOUR, unit: three, variant: 'a' }, { at: s + HOUR, unit: four, variant: 'b' }]);
    await w.pass(s + 2 * HOUR);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 3, knownBefore: 1 }, b: { enrolled: 1, knownBefore: 1 } });
    await w.pass(s + 4 * HOUR);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 3, knownBefore: 1 }, b: { enrolled: 1, knownBefore: 1 } });
  });

  it('enrols nobody twice over 40 days where storage keeps 20', async () => {
    await h.ctx.db.update(analyticsDatabases).set({ maxAgeDays: 20, latenessDays: 5 }).where(eq(analyticsDatabases.id, w.database.id));
    h.ctx.env.limits.analyticsMaxAgeDaysMin = Math.min(20, h.ctx.env.limits.analyticsMaxAgeDaysMin);
    const run = await w.begin();
    for (let day = 0; day < 40; day += 1) {
      await w.send([{ at: s + day * DAY + HOUR, unit: 1, variant: 'a', name: 'bought' }, { at: s + day * DAY + HOUR, unit: 100 + day, variant: day % 2 ? 'a' : 'b' }]);
      await runAnalyticsRetention(h.ctx, s + day * DAY + 2 * HOUR);
      await w.pass(s + day * DAY + 3 * HOUR);
    }
    const [{ oldest }] = (await h.ctx.eventStore!.query<{ oldest: string }>('SELECT toUnixTimestamp64Milli(min(effective_time)) AS oldest FROM events')) as [{ oldest: string }];
    expect(Number(oldest)).toBeGreaterThan(s + 7 * DAY);
    expect(await w.enrolled(run)).toHaveLength(41);
    expect((await w.enrolled(run))[0]).toMatchObject({ unit: 1, hours: 1 });
    expect(await w.totals(run)).toMatchObject({ a: { units: 1 + 15, sum: 1 }, b: { units: 16, sum: 0 } });
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 21, waiting: 5, leftOut: 0 }, b: { enrolled: 20, waiting: 4, leftOut: 0 } });
  }, 120_000);

  it('enrols after a redraw only those whose device sends the new key', async () => {
    const run = await w.begin({ salt: 'zyxwvuts87654321', key: 'exp_2' });
    const [one, two] = drawn('b', 'zyxwvuts87654321') as [number, number];
    await w.send([{ at: s + HOUR, unit: one, variant: 'b' }, { at: s + HOUR, unit: two, variant: 'b', key: 'exp_2' }]);
    await w.pass(s + 2 * HOUR);
    expect((await w.enrolled(run)).map((each) => each.unit)).toEqual([two]);
    await w.send([{ at: s + 3 * HOUR, unit: one, variant: 'b', key: 'exp_2' }]);
    await w.pass(s + 4 * HOUR);
    expect(await w.enrolled(run)).toHaveLength(2);
  });

  it('keeps the session of the event that enrols, and its day in the timezone of the database', async () => {
    const far = await world(h, 'Pacific/Auckland');
    const run = await far.begin({ at: far.start + 20 * HOUR });
    await far.send([{ at: far.start + 21 * HOUR, unit: 1, variant: 'a', sessionId: session(1) }]);
    await far.pass(far.start + 22 * HOUR);
    const [row] = await h.ctx.eventStore!.query(`SELECT toString(min(enrolled).9) AS session, toString(min(enrolled).4) AS day FROM experiment_enrolments WHERE run = ${run.id} GROUP BY installation_id`);
    expect(row).toEqual({ session: session(1), day: new Date(far.start + DAY).toISOString().slice(0, 10) });
  });
});
