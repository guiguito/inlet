import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { daysToEnrol, metricKey, plannedSize } from '@inlet/shared';
import type { Principal } from '../../src/services/access.js';
import { querySlots, resolveEventNames } from '../../src/services/analytics-query.js';
import { planSample } from '../../src/services/experiments/plan.js';
import { startExperiment, startTimings } from '../../src/services/experiments/runs.js';
import { ApiError } from '../../src/lib/errors.js';
import { DAY, HOUR, session, world, type Sent, type World } from '../setup/experiment-runs.js';
import { experimentSetup, split, template, type ExperimentFixture, type Json } from '../setup/experiments.js';
import { createHarness, type Harness } from '../setup/harness.js';

/** What a run would take, before it starts (Experiments EX-030 to EX-033, B.5). */

describe('the plan of an experiment', () => {
  let h: Harness;
  let fx: ExperimentFixture;
  let w: World;
  /** The first of the 28 days, and noon of the day it is, which ends the window of the last of them. */
  let first: number;
  let now: number;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fx = await experimentSetup(h);
    w = await world(h, 'UTC', fx.adb);
    first = w.start;
    now = first + 35 * DAY + 12 * HOUR;
    h.ctx.now = () => now;
  });

  /** A day at a time, each received at its end. */
  const send = async (sent: Sent[]) => {
    const days = Map.groupBy(sent, ({ at }) => Math.floor(at / DAY));
    for (const day of [...days.keys()].sort((a, b) => a - b)) await w.send(days.get(day)!.toSorted((a, b) => a.at - b.at), Math.min(now, (day + 1) * DAY - 1));
  };
  /** `perDay` new units on each of `days`, from unit 1 on, and what each does then. */
  const people = (days: number[], perDay: number, does: (unit: number, at: number) => Sent[]) => days.flatMap((day, n) => Array.from({ length: perDay }, (_, k) => does(n * perDay + k + 1, first + day * DAY + HOUR)).flat());
  const all28 = Array.from({ length: 28 }, (_, day) => day);
  const plan = (fields: Json = {}, body: Json = {}) => fx.call('POST', `${fx.experiments}/plan`, { definition: fx.definition(fields), ...body });
  const did = (fields: Json = {}) => ({ kind: 'did', event: 'subscription_started', direction: 'up', smallest: 0.4, ...fields });
  const buy = (unit: number, at: number, more: Json = {}): Sent => ({ at, unit, name: 'subscription_started', ...more });

  it('measures 28 days of units, each followed for the window, by the code that counts a run', async () => {
    await send([
      ...people(all28, 10, (unit, at) => [{ at, unit }, ...(unit % 10 === 1 ? [buy(unit, at + 7 * DAY)] : []), ...(unit % 10 === 2 ? [buy(unit, at + 7 * DAY + 1)] : []), { at: at + DAY, unit }]),
      // Nobody can be followed to the end who comes after, and a backend, which is no installation, enrols nobody.
      { at: first + 28 * DAY + HOUR, unit: 900 }, { at: first + HOUR, user: 'ann', platform: 'server' },
    ]);
    const answer = await plan();
    expect(answer).toMatchObject({ unit: 'installation', guess: false, change: 0.4, control: 'control', knownBefore: null, sums: [], measured: { value: 0.1, variance: null, from: 'everybody', newUnitsByDay: all28.map(() => 10) } });
    const size = plannedSize({ value: 0.1, change: 0.4, weights: [5000, 5000], control: 0 })!;
    expect(answer.chosen).toEqual({ change: 0.4, ...size, days: daysToEnrol([10], size.total)! + 9 });
    expect(answer.sentence).toMatch(/^At the last 28 days' pace, 10 installations a day would be enrolled, and 10% did `subscription_started`\. You need /);

    // What activates enrols, and is not something they did since. The filters are asked of it.
    await send(people(all28.slice(0, 5), 2, (unit, at) => [{ at: at + HOUR, unit, name: 'paywall_viewed' }]));
    const active = await plan({ activation: { event: 'paywall_viewed' }, primary: did({ event: 'paywall_viewed' }), secondary: [] });
    expect(active.measured).toMatchObject({ value: 0, newUnitsByDay: all28.map((day) => (day < 5 ? 2 : 0)) });
    expect((await plan({ filters: [{ field: 'platform', op: 'is', values: ['android'] }] })).measured).toMatchObject({ value: null, from: 'everybody' });
    expect((await plan({ newInstallations: true })).measured.newUnitsByDay).toEqual(all28.map(() => 10));
  });

  it('measures crash-free as a run does: a crash that took the first session counts, though it was last seen before (EX-023)', async () => {
    await send(people(all28, 10, (unit, at) => [
      { at, unit, name: 'app_started', sessionId: session(unit), params: { trigger: 'launch', crashReporting: true } },
      ...(unit % 10 < 2 ? [{ at: at + HOUR, unit, name: 'session_crashed', sessionId: session(unit), params: { kind: unit % 10 ? 'unclean-exit' : 'exception', crashedAt: new Date(at - 1000).toISOString() } }] : []),
    ]));
    expect((await plan({ primary: { kind: 'crashFree', direction: 'up', smallest: 0.05 } })).measured).toMatchObject({ value: 0.9, from: 'everybody' });
  });

  it('measures some of the people where they are many, and counts for all', async () => {
    await send(people(all28.slice(0, 20), 10, (unit, at) => [{ at, unit, user: `user-${unit}` }, ...(unit % 2 ? [buy(unit, at + HOUR, { user: `user-${unit}` })] : [])]));
    const held = planSample.units;
    planSample.units = 40;
    try {
      // The first forty of 200 installations came on the first four days: five times as many as they are.
      expect((await plan()).measured).toMatchObject({ value: 0.5, newUnitsByDay: all28.map((day) => (day < 4 ? 50 : 0)) });
      const { source, control } = fx.app();
      const { measured } = await plan({ unit: 'user', source, control });
      expect(measured.newUnitsByDay.reduce((sum: number, day: number) => sum + day, 0)).toBe(200);
      expect(measured.newUnitsByDay.filter((day: number) => day > 0).length).toBeGreaterThan(8);
      expect(measured.value).toBeGreaterThan(0.2);
      expect(measured.value).toBeLessThan(0.8);
    } finally {
      planSample.units = held;
    }
  });

  it('ranks only who would be enrolled: all who did a rare activation are measured, or who pass the filters', async () => {
    // The last by their ID, which a sample of everybody would not have.
    const isRare = (unit: number) => unit > 180;
    await send(people(all28.slice(0, 20), 10, (unit, at) => [
      { at, unit, platform: isRare(unit) ? 'android' : 'ios' },
      ...(isRare(unit) ? [{ at: at + HOUR, unit, name: 'paywall_viewed', platform: 'android' }] : []),
      ...(unit % 20 === 0 ? [buy(unit, at + 2 * HOUR)] : []),
    ]));
    const held = planSample.units;
    planSample.units = 20;
    try {
      const twenty = { value: 0.05, newUnitsByDay: all28.map((day) => (day === 18 || day === 19 ? 10 : 0)) };
      expect((await plan({ activation: { event: 'paywall_viewed' } })).measured).toMatchObject({ ...twenty, from: 'everybody' });
      expect((await plan({ filters: [{ field: 'platform', op: 'is', values: ['android'] }] })).measured).toMatchObject(twenty);
      planSample.units = 10;
      const half = await plan({ activation: { event: 'paywall_viewed' } });
      expect(half.measured).toMatchObject({ value: 0, newUnitsByDay: all28.map((day) => (day === 18 ? 20 : 0)) });
    } finally {
      planSample.units = held;
    }
  });

  it('answers where a number would be past any: no planned size, and never', async () => {
    const given = { value: 0.05, unitsPerDay: 640 };
    const tiny = { primary: did({ smallest: 1e-7 }) };
    expect(await plan(tiny, { given })).toMatchObject({ chosen: null, longestDays: 90, sentence: expect.stringMatching(/^No plan: so small a difference/) });
    const begun = await fx.start(await fx.create(tiny), { given });
    expect(begun.run).toMatchObject({ plannedUnits: null, planGuess: true });
    expect((await fx.call('GET', fx.experiments)).experiments).toHaveLength(1);
    expect((await plan({}, { given: { ...given, unitsPerDay: 1e-20 } })).chosen).toMatchObject({ days: null });
    expect(await plan({ primary: did({ kind: 'count' }) }, { given: { ...given, value: 1e200 } })).toMatchObject({ chosen: null, measured: { variance: null } });
  });

  it('gives a tenth, a fifth and two fifths side by side, in units of each variant and in days; says past 90 days what could answer; and refuses nothing', async () => {
    await send(people(all28, 10, (unit, at) => [{ at, unit }, ...(unit % 10 === 1 ? [buy(unit, at + HOUR)] : [])]));
    await fx.publish(template({ variants: [{ key: 'control', weight: 8000 }, { key: 'annual_first', weight: 2000 }] }));
    const answer = await plan();
    expect(answer.choices.map((one: Json) => one.change)).toEqual([0.1, 0.2, 0.4]);
    for (const { change, total, perVariant, days } of answer.choices) {
      expect({ total, perVariant }).toEqual(plannedSize({ value: 0.1, change, weights: [8000, 2000], control: 0 }));
      expect(days).toBe(daysToEnrol([10], total)! + 9);
    }
    expect(answer.longestDays).toBe(90);
    expect(answer.sentence).toContain('The experiment cannot answer this question.');
    // Less is wished for, and a share that cannot rise by so much.
    expect((await plan({ primary: did({ direction: 'down' }) })).choices.map((one: Json) => one.change)).toEqual([-0.1, -0.2, -0.4]);
    expect(await plan({ primary: did({ smallest: 9.5 }) })).toMatchObject({ chosen: null, longestDays: 90, sentence: expect.stringMatching(/^No plan: /) });
    // A quick one: one and a half times its length, or what the author says.
    const quick = { window: { value: 1, unit: 'hour' }, primary: did({ smallest: 5 }) };
    const soon = await plan(quick);
    expect(soon.longestDays).toBe(Math.ceil(1.5 * soon.chosen.days));
    expect((await plan({ ...quick, longestDays: 12 })).longestDays).toBe(12);
  });

  it('takes the units that carry the key when the split has been live for a week, and otherwise everybody the filters let through, and says which', async () => {
    // Units 1 to 50 on day 27, 51 to 99 on day 28, and then some whom nobody can have followed for a week.
    const key = (unit: number, at: number): Sent => ({ at, unit, variant: unit % 2 ? 'a' : 'b', key: 'checkout' });
    const live = people([27, 28, 30, 31, 32, 33, 34], 50, (unit, at) => (unit === 100 ? [] : [key(unit, at), ...(unit <= 25 ? [buy(unit, at + HOUR)] : [])]));
    await send([...people(all28, 3, (unit, at) => [{ at, unit: unit + 500 }]), ...live]);
    const { source, control } = fx.app();
    // Ninety-nine of them say too little.
    expect((await plan({ source, control })).measured).toMatchObject({ from: 'everybody', newUnitsByDay: all28.map((day) => (day === 27 ? 53 : 3)) });
    await send([key(100, first + 28 * DAY + HOUR)]);
    const carried = await plan({ source, control });
    // 8 days of them, today left out since it is not over; the value is of those who were followed.
    expect(carried.measured).toMatchObject({ from: 'variant', newUnitsByDay: [50, 50, 0, 50, 50, 50, 50, 50], value: 0.25 });
    // Carried since less than a week, or by another test.
    now = first + 33 * DAY + 12 * HOUR;
    expect((await plan({ source, control })).measured.from).toBe('everybody');
    expect((await plan({ source: { ...source, key: 'another' }, control })).measured.from).toBe('everybody');
  });

  it('takes the two figures by hand where nothing was ever sent, and calls the plan a guess', async () => {
    const nothing = await plan();
    expect(nothing).toMatchObject({ chosen: null, choices: [], measured: { value: null }, guess: false, sentence: 'There is no past data to plan from. Give the present value and how many installations would be enrolled each day.' });
    // An event that nobody sent, of people who are there.
    await send(people(all28, 1, (unit, at) => [{ at, unit }]));
    expect((await plan({ primary: did({ event: 'never_sent' }) })).measured.value).toBeNull();
    expect((await plan({ activation: { event: 'never_sent' } })).measured.value).toBeNull();
    expect((await resolveEventNames(h.ctx.db, fx.key, ['never_sent'])).get('never_sent')).toEqual({ status: 'unknown' });

    const given = { value: 0.05, unitsPerDay: 640 };
    const guess = await plan({}, { given });
    expect(guess).toMatchObject({ guess: true, measured: { value: 0.05, newUnitsByDay: [640], from: 'given' }, chosen: { perVariant: plannedSize({ value: 0.05, change: 0.4, weights: [1, 1], control: 0 })!.perVariant } });
    expect(guess.sentence).toMatch(/^By the figures you gave, 640 .* This plan is a guess\.$/);
    // Of a mean, its spread too: for a count it is supposed, and for a sum nothing says it.
    expect((await plan({ primary: did({ kind: 'count' }) }, { given: { ...given, value: 2 } })).chosen).toMatchObject({ total: plannedSize({ value: 2, variance: 6, change: 0.4, weights: [1, 1], control: 0 })!.total });
    // A share is never all of them, nor 5 for 5%.
    const one = await fx.create({ name: 'Five' });
    for (const value of [1, 5]) {
      const wrong = { ...given, value };
      const refusal = { status: 400, code: 'experiment_invalid', paths: ['given.value'] };
      expect(await fx.refused('POST', `${fx.experiments}/plan`, { definition: fx.definition(), given: wrong })).toMatchObject(refusal);
      expect(await fx.refused('POST', `${fx.experiments}/${one.id}/start`, { revision: 1, given: wrong })).toMatchObject(refusal);
    }
    const sum = did({ kind: 'sum', param: 'amount' });
    expect((await plan({ primary: sum }, { given })).chosen).toBeNull();
    expect((await plan({ primary: sum }, { given: { ...given, variance: 4 } })).chosen).not.toBeNull();
  });

  it('proposes a cap at the 99th percentile of those above zero, and says for what share of events the param to sum is no number', async () => {
    const sum = { kind: 'sum', event: 'purchase_completed', param: 'amount', filters: [], direction: 'up' };
    const amount = (unit: number) => (unit === 200 ? 98_765 : unit > 190 ? 1234 : unit > 180 ? '12,50' : 10);
    await send([...people(all28, 10, (unit, at) => [{ at, unit }, ...(unit <= 200 ? [{ at: at + HOUR, unit, name: 'purchase_completed', params: { amount: amount(unit) } }] : [])])]);
    const answer = await plan({ secondary: [sum] });
    // Of 190 sums above zero, the second from the top. The events are those of the last 28 days, the sums those of people who could be followed.
    expect(answer.sums).toEqual([{ key: metricKey(sum as never), cap: 1200, notNumbers: 10 / 120 }]);
    expect(answer.cautions).toEqual([expect.stringMatching(/^8% of `purchase_completed` .*`amount`/)]);
    const mean = await plan({ primary: { ...sum, cap: 1200, smallest: 0.4 } });
    const total = 180 * 10 + 10 * 1200;
    expect(mean.measured.value).toBeCloseTo(total / 280, 9);
    expect(mean.measured.variance).toBeCloseTo((180 * 100 + 10 * 1200 ** 2) / 280 - (total / 280) ** 2, 6);
    expect(mean.sums[0].cap).toBe(1200);
  });

  it('warns of a live parameter of the split, and of more than a tenth that already had the variant', async () => {
    await fx.publish(template({}, { live: true }));
    expect((await plan()).cautions).toEqual([expect.stringContaining('`paywall_copy`')]);
    const { source, control } = fx.app();
    const key = (at: number, unit: number): Sent => ({ at, unit, variant: 'a', key: 'checkout' });
    await send([...people([20], 10, (unit, at) => [key(at, unit)]), ...people([33], 9, (unit, at) => [key(at, unit)]), ...people([33], 11, (unit, at) => [key(at, unit + 50)])]);
    const known = await plan({ source, control });
    expect(known.knownBefore).toBe(0.45);
    expect(known.cautions).toEqual([expect.stringMatching(/^45% of installations had their variant already/)]);
  });

  it('fixes the planned size at the start, and starts without one when there is no plan', async () => {
    const none = await fx.running({ source: fx.app().source, control: 'a' });
    expect(none.run).toMatchObject({ plannedUnits: null, planGuess: false });
    expect((Date.parse(none.run.longestEndsAt) - now) / DAY).toBe(90);
    await send(people(all28, 20, (unit, at) => [{ at, unit }, ...(unit % 2 ? [buy(unit, at + HOUR)] : [])]));
    const one = await fx.create();
    const answer = await plan();
    const begun = await fx.start(one);
    expect(answer.chosen.total).toBeGreaterThan(0);
    expect(begun.run.plannedUnits).toBe(answer.chosen.total);
    expect((Date.parse(begun.run.longestEndsAt) - now) / DAY).toBe(answer.longestDays);
    const [row] = await fx.runs(one);
    const { sentence: _sentence, ...kept } = answer;
    expect(row!.plan).toEqual(kept);
    await fx.end(one);
    const guess = await fx.start(one, { given: { value: 0.05, unitsPerDay: 640 } });
    expect(guess.run).toMatchObject({ planGuess: true, plannedUnits: plannedSize({ value: 0.05, change: 0.4, weights: [1, 1], control: 0 })!.total });
  });

  it('takes one slot of its caller, and answers analytics_unavailable without the event store, or starts with figures given by hand', async () => {
    await send(people(all28, 1, (unit, at) => [{ at, unit }]));
    let most = 0;
    const store = h.ctx.eventStore!;
    h.ctx.eventStore = Object.assign(Object.create(store) as typeof store, { query: (...of: Parameters<typeof store.query>) => ((most = Math.max(most, querySlots.inUse)), store.query(...of)) });
    await plan();
    expect([most, querySlots.inUse]).toEqual([1, 0]);
    const one = await fx.create();
    h.ctx.eventStore = null;
    try {
      const given = { value: 0.05, unitsPerDay: 640 };
      expect(await fx.refused('POST', `${fx.experiments}/plan`, { definition: fx.definition() })).toMatchObject({ status: 503, code: 'analytics_unavailable' });
      expect(await plan({}, { given })).toMatchObject({ guess: true });
      expect(await fx.refused('POST', `${fx.experiments}/${one.id}/start`, { revision: 1 })).toMatchObject({ status: 503, code: 'analytics_unavailable' });
      expect((await fx.start(one, { given })).run.planGuess).toBe(true);
    } finally {
      h.ctx.eventStore = store;
    }
  });

  it('gives a start one limit for its whole plan, leaves it when its caller does, and says that the figures can be given by hand', async () => {
    await send(people(all28, 1, (unit, at) => [{ at, unit }]));
    const one = await fx.create();
    const held = startTimings.planMs;
    const store = h.ctx.eventStore!;
    const starts = () => fx.refused('POST', `${fx.experiments}/${one.id}/start`, { revision: 1 });
    const byHand = { status: 503, code: 'query_limit_exceeded', message: expect.stringContaining('by hand in `given`') };
    const stub = (query: typeof store.query) => (h.ctx.eventStore = Object.assign(Object.create(store) as typeof store, { query }));
    try {
      // Each statement is quick enough, and all of them are not.
      startTimings.planMs = 300;
      let asked = 0;
      stub(async (...of) => {
        if (of[3]) asked += 1;
        await new Promise((resolve) => setTimeout(resolve, of[3] ? 200 : 0));
        return store.query(...of);
      });
      expect(await starts()).toMatchObject(byHand);
      expect(asked).toBeLessThan(4);
      startTimings.planMs = held;
      stub((...of) => (of[3] ? Promise.reject(new ApiError('query_limit_exceeded', 'Too much.')) : store.query(...of)));
      expect(await starts()).toMatchObject(byHand);
      expect(await fx.refused('POST', `${fx.experiments}/plan`, { definition: fx.definition() })).toMatchObject(byHand);
      const gone = new AbortController();
      stub((...of) => (of[3] && gone.abort(new DOMException('Gone.', 'AbortError')), store.query(...of)));
      await expect(startExperiment(h.ctx, await fx.database(), { kind: 'user', userId: 'usr_x' } as Principal, one.id, { revision: 1 }, undefined, gone.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(await fx.runs(one)).toEqual([]);
      expect(querySlots.inUse).toBe(0);
      expect((await fx.start(one, { given: { value: 0.05, unitsPerDay: 640 } })).run.planGuess).toBe(true);
    } finally {
      startTimings.planMs = held;
      h.ctx.eventStore = store;
    }
  });

  it('is for a Viewer, and refuses a publishable key, a definition outside the PRD and a split that is nowhere', async () => {
    const viewer = await fx.member(fx.base, 'viewer');
    const { source, control } = fx.app();
    const url = `${fx.experiments}/plan`;
    expect((await viewer('POST', url, { definition: fx.definition({ source, control }) })).statusCode).toBe(200);
    // Somebody who may not read the config plans what an experiment of theirs reads already, and nothing else of it.
    expect((await viewer('POST', url, { definition: fx.definition() })).statusCode).toBe(400);
    await fx.publish(template({}, { live: true }));
    await fx.create();
    const planned = await viewer('POST', url, { definition: fx.definition() });
    expect(planned.statusCode).toBe(200);
    expect(planned.body).not.toContain('paywall_copy');
    expect((await fx.as(fx.publishable)('POST', url, { definition: fx.definition() })).statusCode).toBe(403);
    expect((await fx.as(fx.secret)('POST', url, { definition: fx.definition() })).statusCode).toBe(200);
    expect(await fx.refused('POST', url, { definition: fx.definition({ primary: did({ smallest: 0 }) }) })).toMatchObject({ code: 'experiment_invalid', paths: ['primary.smallest'] });
    expect(await fx.refused('POST', url, { definition: fx.definition({ control: 'nobody' }) })).toMatchObject({ code: 'experiment_invalid', paths: ['control'] });
    // A split that is only drafted can be planned.
    await fx.draft({ parameters: [], conditions: [split(), split({ id: 'cnd_second', name: 'Second', experiment: 'second' })] });
    expect((await plan({ source: { ...fx.definition().source, condition: 'cnd_second' } })).variants).toHaveLength(2);
    expect(await fx.refused('POST', url, { definition: fx.definition({ source: { ...fx.definition().source, condition: 'cnd_nowhere' } }) })).toMatchObject({ code: 'experiment_invalid', paths: ['source.condition'] });
  });
});
