import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsFunnelDefinition, ExperimentMetric } from '@inlet/shared';
import type { AppContext } from '../../src/context.js';
import type { Db } from '../../src/db/index.js';
import { analyticsDatabases, analyticsDroppedCounts } from '../../src/db/schema.js';
import { analyticsExperimentDays, analyticsExperimentFigures, analyticsExperimentRuns, analyticsExperiments, type RunRow } from '../../src/db/schema-experiments.js';
import { analyticsUnavailable } from '../../src/db/clickhouse.js';
import { apiError } from '../../src/lib/errors.js';
import { backgroundTimings, querySlots } from '../../src/services/analytics-query.js';
import { runAnalyticsRetention } from '../../src/services/analytics-retention.js';
import { QuerySlots } from '../../src/services/analytics-slots.js';
import { startAnalyticsWorker } from '../../src/services/analytics-worker.js';
import { OTHER_VALUES, runExperiments } from '../../src/services/experiments/pass.js';
import { DAY, eventId, HOUR, installation, observed, session, world, type Sent, type World } from '../setup/experiment-runs.js';
import { createHarness, type Harness } from '../setup/harness.js';

/** How a unit is measured, and added to the figures once (Experiments EX-017, EX-020 to EX-024, EX-042, EX-074 to EX-076). */

const MINUTE = 60_000;
const did = (event = 'bought'): ExperimentMetric => ({ kind: 'did', event, filters: [], direction: 'up' });
const count = (event = 'bought'): ExperimentMetric => ({ kind: 'count', event, filters: [], direction: 'up' });
const sum = (cap?: number): ExperimentMetric => ({ kind: 'sum', event: 'bought', param: 'amount', filters: [], direction: 'up', ...(cap === undefined ? {} : { cap }) });
const returned = (fromDay: number, toDay: number): ExperimentMetric => ({ kind: 'returned', event: 'app_started', filters: [], fromDay, toDay, direction: 'up' });
const crashFree: ExperimentMetric = { kind: 'crashFree', direction: 'up' };
const FUNNEL = 'afn_1';
const funnel: ExperimentMetric = { kind: 'funnel', funnelId: FUNNEL, direction: 'up' };
const funnelOf = (events: string[], window: AnalyticsFunnelDefinition['window'], unit: 'installation' | 'user' = 'installation'): AnalyticsFunnelDefinition => ({
  steps: events.map((event) => ({ event, filters: [] })), mode: 'closed', window, unit, filters: [], defaultRange: { preset: 'last30Days' }, defaultView: { kind: 'steps' },
});

/** The server stops at the nth transaction of a pass, before it or once it is committed. The first is the one that holds the lock. */
function stopping(ctx: AppContext, when: 'before' | 'after'): AppContext {
  let calls = 0;
  const db = Object.assign(Object.create(ctx.db) as Db, {
    transaction: async (work: (tx: Db) => Promise<unknown>) => {
      const figures = (calls += 1) === 2;
      if (figures && when === 'before') throw new Error('stopped');
      const answer = await ctx.db.transaction(work);
      if (figures) throw new Error('stopped');
      return answer;
    },
  });
  return { ...ctx, db };
}

describe('the counting of a run', () => {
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
  const before = (on: (sql: string, params: Record<string, unknown>) => unknown, ctx = h.ctx): AppContext => ({ ...ctx, eventStore: observed(ctx.eventStore!, { before: on }) });
  const MEASURES = 'AS capped_units';
  /** A measure that reads the events of some of the units. */
  const DIVIDED = /FROM events\s+WHERE [^]*?(?:installation_id (?:<|>=) \{|cityHash64\(user_id\))/;
  const MARKS = (sql: string) => sql.startsWith('INSERT INTO experiment_enrolments') && sql.includes('matured <=');

  it('counts a unit with a window of seven days on day nine and not before, and shows it waiting on day six', async () => {
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + 2 * HOUR, unit: 1, name: 'bought' }, { at: s + 3 * DAY, unit: 2, variant: 'b' }]);
    await w.daily(s + 2 * HOUR, s + 6 * DAY + 2 * HOUR);
    expect(await w.figuresOf(run)).toEqual([]);
    expect(await w.standing(run)).toEqual({ a: { enrolled: 1, waiting: 1, leftOut: 0, otherVariant: 0, knownBefore: 0 }, b: { enrolled: 1, waiting: 1, leftOut: 0, otherVariant: 0, knownBefore: 0 } });
    await w.daily(s + 7 * DAY + HOUR - 1, s + 9 * DAY + HOUR - 1);
    expect(await w.figuresOf(run)).toEqual([]);
    expect(await w.pass(s + 9 * DAY + 2 * HOUR)).toEqual({ counted: 1 });
    expect(await w.totals(run)).toEqual({ a: { units: 1, sum: 1, squares: 1, rawSum: 1, capped: 0 } });
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1, waiting: 0 }, b: { enrolled: 1, waiting: 1 } });
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    expect((await w.figuresOf(run)).map((one) => [one.segment, one.value, one.day, one.units])).toEqual(
      [['all', ''], ['appVersion', '1.0.0'], ['country', ''], ['enrolledOn', day(s)], ['installs', 'new'], ['platform', 'ios']].map((one) => [...one, day(s + 9 * DAY), 1]),
    );
    expect(await w.runOf(run)).toMatchObject({ countedBatch: 1, finishedAt: null, readAt: new Date(s + 9 * DAY + 2 * HOUR) });
  });

  it('measures the six kinds by EX-020 and EX-021, zero for who did nothing', async () => {
    await w.send(['bought', 'paywall_viewed', 'plan_chosen', 'app_started'].map((name) => ({ at: s - DAY, unit: 99, name })));
    const metrics = [did(), count(), sum(50), returned(5, 7), funnel, did('paywall_viewed')];
    const run = await w.begin({ activation: 'paywall_viewed', metrics, funnel: funnelOf(['paywall_viewed', 'plan_chosen', 'bought'], { value: 2, unit: 'hour' }) });
    const entry = s + HOUR;
    const enrol = (unit: number, variant: string): Sent[] => [{ at: s, unit, variant }, { at: entry, unit, name: 'paywall_viewed', id: eventId(50 + unit) }];
    const buy = (unit: number, at: number, amount: unknown, more: object = {}): Sent => ({ at, unit, name: 'bought', params: { amount }, ...more });
    await w.daily(s, s);
    await w.send([
      ...[1, 2, 3, 4, 5, 6, 7].flatMap((unit) => enrol(unit, unit % 2 ? 'a' : 'b')),
      // 1: before the entry, at the same instant on either side of its ID, at the last instant of the window and just after it.
      buy(1, entry - 1, 1000), buy(1, entry, 1000, { id: eventId(1) }), buy(1, entry, 20, { id: eventId(900) }), buy(1, entry + 7 * DAY, 40), buy(1, entry + 7 * DAY + 1, 1000),
      // 2: text, a refund, and what a backend sends of it.
      buy(2, entry + HOUR, '12,50'), buy(2, entry + HOUR, -5), buy(2, entry + 2 * HOUR, 30, { platform: 'server' }),
      // 3: nothing at all. 4 and 5: back on the first instant of day 5, and on the first of day 8.
      { at: entry + 4 * DAY, unit: 4, name: 'app_started' }, { at: entry + 7 * DAY, unit: 5, name: 'app_started' }, { at: entry + 4 * DAY - 1, unit: 5, name: 'app_started' },
      // 6: the funnel within its two hours, entered by the event that enrols. 7: too late for the funnel, not for the window.
      { at: entry + HOUR, unit: 6, name: 'plan_chosen' }, buy(6, entry + 2 * HOUR, 1),
      { at: entry + HOUR, unit: 7, name: 'plan_chosen' }, buy(7, entry + 2 * HOUR + 1, 1), { at: entry + 2 * DAY, unit: 7, name: 'paywall_viewed' },
    ].toSorted((a, b) => a.at - b.at));
    await w.daily(s + DAY, s + 10 * DAY);
    const zero = { capped: 0 };
    expect(await w.totals(run, did())).toMatchObject({ a: { units: 4, sum: 2, squares: 2 }, b: { units: 3, sum: 2, squares: 2 } });
    expect(await w.totals(run, count())).toMatchObject({ a: { units: 4, sum: 3, squares: 5 }, b: { units: 3, sum: 4, squares: 10 } });
    expect(await w.totals(run, sum(50))).toMatchObject({ a: { units: 4, sum: 51, squares: 2501, rawSum: 61, capped: 1 }, b: { units: 3, sum: 26, squares: 626, rawSum: 26, ...zero } });
    expect(await w.totals(run, returned(5, 7))).toMatchObject({ a: { units: 4, sum: 0 }, b: { units: 3, sum: 1 } });
    expect(await w.totals(run, funnel)).toMatchObject({ a: { units: 4, sum: 0 }, b: { units: 3, sum: 1 } });
    // The event that enrolled them is not something they did since.
    expect(await w.totals(run, did('paywall_viewed'))).toMatchObject({ a: { units: 4, sum: 1 }, b: { units: 3, sum: 0 } });
  });

  it('counts what enrolled a unit when no activation does, and a purchase sent by a backend with the user ID alone', async () => {
    const run = await w.begin({ unit: 'user', metrics: [count(), sum()], window: { value: 2, unit: 'hour' } });
    await w.send([
      { at: s + HOUR, unit: 1, user: 'ann', variant: 'a', name: 'bought', params: { amount: 3 } },
      { at: s + 2 * HOUR, user: 'ann', platform: 'server', name: 'bought', params: { amount: 4.5 } },
      { at: s + 2 * HOUR, unit: 1, name: 'bought', params: { amount: 100 } },
      { at: s + HOUR, unit: 2, user: 'bob', variant: 'b' },
    ]);
    await w.daily(s + 3 * HOUR, s + 3 * DAY);
    expect(await w.totals(run, count())).toMatchObject({ a: { units: 1, sum: 2, squares: 4 }, b: { units: 1, sum: 0 } });
    expect(await w.totals(run, sum())).toMatchObject({ a: { units: 1, sum: 7.5, squares: 56.25, rawSum: 7.5 }, b: { units: 1, sum: 0 } });
  });

  it('measures as the words of the PRD say, over events drawn at random', async () => {
    let seed = 20_270_102;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(of: readonly T[]) => of[Math.floor(random() * of.length)]!;
    await w.send(['bought', 'seen', 'chosen', 'app_started', 'screen_viewed'].map((name) => ({ at: s - DAY, unit: 999, name })));
    const steps = ['seen', 'chosen', 'seen', 'bought'];
    const metrics = [did(), count(), sum(30), returned(2, 3), funnel];
    for (const activation of [undefined, 'seen']) await w.begin({ metrics, funnel: funnelOf(steps, { value: 30, unit: 'hour' }), window: { value: 3, unit: 'day' }, key: activation ? 'exp' : 'exp_0', ...(activation ? { activation } : {}) });
    const runs = await h.ctx.db.select().from(analyticsExperimentRuns).orderBy(analyticsExperimentRuns.id);

    type One = Sent & { id: string; unit: number; name: string };
    const sent: One[] = [];
    let id = 5000;
    for (let unit = 1; unit <= 80; unit += 1) {
      for (let n = Math.floor(random() * 22); n > 0; n -= 1) {
        const variant = random() < 0.25 ? pick(['a', 'b']) : undefined;
        // Six hours apart, so that instants meet, and edges of days, of windows and of the run.
        sent.push({ at: s + Math.floor(random() * 24) * 6 * HOUR, unit, id: eventId((id += Math.floor(random() * 90) + 1) ^ 0x55), name: pick(['bought', 'seen', 'chosen', 'app_started', 'screen_viewed']), params: { amount: Math.floor(random() * 25) }, ...(variant ? { experiments: { exp: variant, exp_0: variant } } : {}) });
      }
    }
    await w.send(sent, s + 6 * DAY);
    await w.daily(s + 6 * DAY, s + 20 * DAY);

    const order = (a: One, b: One) => a.at - b.at || (a.id < b.id ? -1 : 1);
    for (const run of runs) {
      const expected = new Map(metrics.map((metric) => [metric.kind, { a: { units: 0, sum: 0, squares: 0, rawSum: 0, capped: 0 }, b: { units: 0, sum: 0, squares: 0, rawSum: 0, capped: 0 } }]));
      for (let unit = 1; unit <= 80; unit += 1) {
        const mine = sent.filter((one) => one.unit === unit).sort(order);
        const assigned = mine.find((one) => one.experiments);
        const entering = run.frozen.activation ? mine.find((one) => assigned && one.name === 'seen' && order(one, assigned) >= 0) ?? (assigned?.name === 'seen' ? assigned : undefined) : assigned;
        if (!assigned || !entering) continue;
        const until = entering.at + 3 * DAY;
        const window = mine.filter((one) => (one === entering || order(one, entering) > 0) && one.at <= until);
        const after = run.frozen.activation ? window.slice(1) : window;
        const bought = after.filter((one) => one.name === 'bought');
        const amount = bought.reduce((total, one) => total + (one.params as { amount: number }).amount, 0);
        let reached = 0;
        let limit = Infinity;
        for (const one of window) {
          if (reached === steps.length || one.at > limit || one.name !== steps[reached]) continue;
          if (reached === 0) limit = one.at + 30 * HOUR;
          reached += 1;
        }
        const values = { did: bought.length > 0 ? 1 : 0, count: bought.length, sum: amount, returned: mine.some((one) => one.name === 'app_started' && one.at >= entering.at + DAY && one.at < entering.at + 3 * DAY) ? 1 : 0, funnel: reached === steps.length ? 1 : 0 };
        for (const [kind, raw] of Object.entries(values)) {
          const into = expected.get(kind as ExperimentMetric['kind'])![(assigned.experiments as { exp: 'a' | 'b' }).exp];
          const value = kind === 'sum' ? Math.min(raw, 30) : raw;
          into.units += 1;
          into.sum += value;
          into.squares += value * value;
          into.rawSum += raw;
          into.capped += raw > value ? 1 : 0;
        }
      }
      expect(expected.get('funnel')!.a.sum).toBeGreaterThan(0);
      for (const metric of metrics) expect(await w.totals(run, metric), `${metric.kind} ${run.experimentKey}`).toEqual(expected.get(metric.kind));
    }
  }, 120_000);

  it('reads a crash by its session and at its own time, sent at the next launch before sign-in included, and takes only who reported crashes', async () => {
    const started = (unit: number, n: number, at: number, crashReporting = true): Sent => ({ at, unit, name: 'app_started', sessionId: session(n), params: { trigger: 'launch', crashReporting } });
    const crash = (unit: number, n: number, at: number, crashedAt: number, { kind = 'native', ...more }: { kind?: string; user?: string } = {}): Sent => ({ at, unit, name: 'session_crashed', sessionId: session(n), params: { kind, crashedAt: new Date(crashedAt).toISOString() }, ...more });
    const seen = (unit: number, user: string, n: number, at: number, more: object = {}): Sent => ({ at, unit, user, sessionId: session(n), ...more });
    const experiments = (variant: string) => ({ experiments: { exp: variant, people: variant } });
    await w.send([started(999, 999, s - DAY), crash(999, 999, s - DAY, s - DAY)]);
    const installations = await w.begin({ metrics: [crashFree] });
    const people = await w.begin({ metrics: [crashFree], unit: 'user', key: 'people' });
    await w.send([
      // ann: crashed on day 2, which the next launch says on day 8, before she signs in again.
      started(1, 1, s), seen(1, 'ann', 1, s + HOUR, experiments('a')), started(1, 11, s + 2 * DAY), seen(1, 'ann', 11, s + 2 * DAY + 1),
      started(1, 12, s + 8 * DAY), crash(1, 11, s + 8 * DAY + 1, s + 2 * DAY + HOUR),
      // bob: crashed before he enrolled, and after his window. cat: no crash.
      started(2, 2, s), seen(2, 'bob', 2, s + 2 * HOUR, experiments('b')), crash(2, 2, s + 3 * HOUR, s + HOUR, { kind: 'exception' }),
      started(2, 21, s + 7 * DAY), seen(2, 'bob', 21, s + 7 * DAY + 2 * HOUR), crash(2, 21, s + 7 * DAY + 4 * HOUR, s + 7 * DAY + 3 * HOUR),
      started(3, 3, s), seen(3, 'cat', 3, s + HOUR, experiments('b')),
      // dan: his application reports none. eve: nobody began her session.
      started(4, 4, s, false), seen(4, 'dan', 4, s + HOUR, experiments('a')), crash(4, 4, s + 2 * HOUR, s + 2 * HOUR), seen(5, 'eve', 5, s + HOUR, experiments('a')),
      // fay, whom another installation enrolled, signs in on the one where gus crashed: the crash that is sent then is not theirs.
      started(7, 7, s), seen(7, 'fay', 7, s + HOUR / 2, experiments('a')),
      started(6, 6, s), seen(6, 'gus', 6, s + HOUR, experiments('a')), started(6, 61, s + DAY), seen(6, 'fay', 61, s + DAY + 1, experiments('a')), crash(6, 6, s + DAY + 2, s + 2 * HOUR, { user: 'fay' }),
    ].toSorted((a, b) => a.at - b.at));
    await w.daily(s + DAY + HOUR, s + 11 * DAY);
    const plain = (units: number, free: number) => ({ units, sum: free, squares: free, rawSum: free, capped: 0 });
    expect(await w.totals(installations, crashFree)).toEqual({ a: plain(3, 1), b: plain(2, 2) });
    expect(await w.totals(people, crashFree)).toEqual({ a: plain(3, 1), b: plain(2, 2) });
    expect(await w.standing(people)).toMatchObject({ a: { enrolled: 5, waiting: 0 }, b: { enrolled: 2, waiting: 0 } });
  });

  it('counts a crash that took the enrolling session, though its time is when the run was last seen, and no other of before (EX-023)', async () => {
    const at = (unit: number) => s + HOUR + unit * MINUTE;
    const started = (unit: number, n: number, when: number): Sent => ({ at: when, unit, name: 'app_started', sessionId: session(n), params: { trigger: 'launch', crashReporting: true } });
    const crash = (unit: number, n: number, kind: string, seen: number): Sent => ({ at: at(unit) + 2 * HOUR, unit, name: 'session_crashed', sessionId: session(n), params: { kind, crashedAt: new Date(seen).toISOString() } });
    await w.send([started(999, 999, s - DAY), { at: s - DAY, unit: 999, name: 'session_crashed', sessionId: session(999), params: { kind: 'native', crashedAt: new Date(s - DAY).toISOString() } }]);
    const runs = [await w.begin({ metrics: [crashFree] }), await w.begin({ metrics: [crashFree], unit: 'user', key: 'people' })];
    const units = Array.from({ length: 13 }, (_, n) => n + 1);
    await w.send(units.flatMap((unit): Sent[] => {
      const variant = unit <= 10 ? 'a' : 'b';
      return [
        // 12: an earlier session of theirs crashed before they enrolled.
        ...(unit === 12 ? [started(unit, 112, at(unit) - MINUTE), { at: at(unit) - MINUTE + 1, unit, user: `u${unit}`, sessionId: session(112) }] : []),
        started(unit, unit, at(unit)),
        // Twenty seconds into their session.
        { at: at(unit) + 20_000, unit, user: `u${unit}`, sessionId: session(unit), experiments: { exp: variant, people: variant } },
        unit <= 10 ? crash(unit, unit, unit % 2 ? 'unclean-exit' : 'native', at(unit)) : unit === 11 ? crash(unit, unit, 'exception', at(unit)) : unit === 12 ? crash(unit, 112, 'native', at(unit) - MINUTE) : { at: at(unit) + HOUR, unit },
      ];
    }).toSorted((a, b) => a.at - b.at));
    await w.daily(s + DAY, s + 11 * DAY);
    for (const run of runs) expect(await w.totals(run, crashFree)).toMatchObject({ a: { units: 10, sum: 0 }, b: { units: 3, sum: 3 } });
  });

  // --- Once (Review Focus 1, 2 and 5) ---------------------------------------------------------------

  const crowd = async (units: number, from = s + HOUR) => w.send(Array.from({ length: units }, (_, n) => [{ at: from + n * MINUTE, unit: n + 1, variant: n % 2 ? 'a' : 'b' }, { at: from + n * MINUTE + 1, unit: n + 1, name: 'bought' }]).flat());

  it.each([
    ['half way through the mark', () => before(async (sql, params) => {
      if (!MARKS(sql)) return;
      await h.ctx.eventStore!.command(`${sql} LIMIT 2`, params);
      throw new Error('stopped');
    })],
    ['after the mark', () => before((sql) => sql.includes('matured_on') && Promise.reject(new Error('stopped')))],
    ['after the measure, before the figures', () => stopping(h.ctx, 'before')],
    ['after the figures', () => stopping(h.ctx, 'after')],
  ])('adds each unit once when it stops %s', async (_when, stopped) => {
    const run = await w.begin();
    await crowd(6);
    await w.daily(s + 2 * HOUR, s + 8 * DAY + 2 * HOUR);
    const at = s + 9 * DAY + HOUR + 2 * MINUTE;
    await runExperiments(stopped(), () => at);
    // Others are due by now, and one of those marked is moved by an event that arrives late.
    await w.send([{ at: s + HOUR / 2, unit: 1, variant: 'b' }], at);
    await w.daily(at + HOUR, at + DAY + HOUR);
    await w.pass(at + DAY + 2 * HOUR);
    expect(await w.totals(run)).toMatchObject({ a: { units: 3, sum: 3 }, b: { units: 3, sum: 3 } });
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 3, waiting: 0 }, b: { enrolled: 3, waiting: 0 } });
  });

  /** As a backup taken then has them. */
  const backUp = async (run: RunRow) => {
    const { db } = h.ctx;
    const held = { run: await w.runOf(run), figures: await w.figuresOf(run), days: await db.select().from(analyticsExperimentDays).where(eq(analyticsExperimentDays.runId, run.id)) };
    return async () => {
      await db.delete(analyticsExperimentFigures).where(eq(analyticsExperimentFigures.runId, run.id));
      await db.delete(analyticsExperimentDays).where(eq(analyticsExperimentDays.runId, run.id));
      await w.change(run, held.run);
      if (held.figures.length > 0) await db.insert(analyticsExperimentFigures).values(held.figures);
      await db.insert(analyticsExperimentDays).values(held.days);
    };
  };

  it.each([[false], [true]])('adds each unit once when PostgreSQL goes back to an earlier batch (and nobody is left of the next one: %s)', async (erased) => {
    const run = await w.begin();
    for (let day = 0; day < 6; day += 1) await w.send([{ at: s + day * DAY, unit: day + 1, variant: day % 2 ? 'a' : 'b' }, { at: s + day * DAY + 1, unit: day + 1, name: 'bought' }]);
    await w.daily(s + 6 * DAY, s + 10 * DAY);
    expect(await w.runOf(run)).toMatchObject({ countedBatch: 2 });
    const restore = await backUp(run);
    await w.daily(s + 11 * DAY, s + 13 * DAY);
    expect(await w.runOf(run)).toMatchObject({ countedBatch: 5 });
    await restore();
    expect(await w.units(run)).toEqual({ a: 1, b: 1 });
    if (erased) await h.ctx.eventStore!.command('DELETE FROM experiment_enrolments WHERE run = {run:UInt32} AND installation_id = {unit:UUID}', { run: run.id, unit: installation(3) });
    for (let day = 14; day <= 17; day += 1) {
      await w.pass(s + day * DAY);
      // The days PostgreSQL has forgotten look like days without the event store, which who was marked before did not wait for.
      for (const one of await w.figuresOf(run)) expect(Date.parse(one.day)).toBeLessThanOrEqual(s + day * DAY);
    }
    expect(await w.totals(run)).toMatchObject({ a: { units: 3, sum: 3 }, b: { units: erased ? 2 : 3, sum: erased ? 2 : 3 } });
  });

  it('starts clean under a number used before', async () => {
    const run = await w.begin();
    await crowd(6);
    await w.daily(s + 2 * HOUR, s + 10 * DAY);
    expect(await w.units(run)).toEqual({ a: 3, b: 3 });
    await h.ctx.db.delete(analyticsExperiments).where(eq(analyticsExperiments.id, run.experimentId));
    const again = await w.begin({ id: run.id, at: s + 10 * DAY });
    await w.send([{ at: s + 10 * DAY + HOUR, unit: 1, variant: 'a' }]);
    await w.pass(s + 10 * DAY + 2 * HOUR);
    expect(await w.enrolled(again)).toMatchObject([{ unit: 1, variant: 'a', hours: 1 }]);
    expect(await w.standing(again)).toMatchObject({ a: { enrolled: 1, waiting: 1, knownBefore: 1 }, b: { enrolled: 0 } });
  });

  it('leaves out who was still followed at a cutoff, and who enrolled after it, when the publication comes during a pass', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' } });
    await w.send([1, 2, 3, 4].map((unit) => ({ at: s + unit * HOUR, unit, variant: unit % 2 ? 'a' : 'b' })));
    await w.daily(s + 5 * HOUR, s + DAY + 5 * HOUR);
    // All four are due. The publication is of 3 h 30: the windows of 1 and 2 had closed, 3 was followed, and 4 came after.
    const published = new Date(s + 3.5 * HOUR);
    let done = false;
    const publish = before(async (sql) => {
      if (!sql.includes(MEASURES) || done) return;
      done = true;
      await w.change(run, { endedAt: published, cutoffAt: published, endReason: 'split_changed' });
    });
    expect(await w.pass(s + 2 * DAY + 5 * HOUR, publish)).toEqual({ counted: 0 });
    expect(await w.figuresOf(run)).toEqual([]);
    expect(await w.runOf(run)).toMatchObject({ countedBatch: 0 });
    expect((await w.enrolled(run)).map((one) => one.batch)).toEqual([1, 1, 1, 1]);
    expect(await w.pass(s + 2 * DAY + 5 * HOUR)).toEqual({ counted: 2 });
    expect(await w.units(run)).toEqual({ a: 1, b: 1 });
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 2, waiting: 0, leftOut: 1 }, b: { enrolled: 1, waiting: 0, leftOut: 0 } });
    expect((await w.runOf(run)).finishedAt).not.toBeNull();
    expect(await w.pass(s + 20 * DAY)).toEqual({ counted: 0 });
    expect(await w.units(run)).toEqual({ a: 1, b: 1 });
  });

  it('waits for a publication that is being committed, and adds nothing of what it read before', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' } });
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + 2 * HOUR, unit: 2, variant: 'a' }]);
    await w.daily(s + 3 * HOUR, s + DAY + 3 * HOUR);
    let committed = Promise.resolve();
    const publishing = before(async (sql) => {
      if (!sql.includes('AS lost_from')) return;
      await new Promise<void>((written) => {
        committed = h.ctx.db.transaction(async (tx) => {
          await tx.update(analyticsExperimentRuns).set({ endedAt: new Date(s + 2.5 * HOUR), cutoffAt: new Date(s + 2.5 * HOUR) }).where(eq(analyticsExperimentRuns.id, run.id));
          written();
          await new Promise((resolve) => setTimeout(resolve, 500));
        });
      });
    });
    expect(await w.pass(s + 2 * DAY + 3 * HOUR, publishing)).toEqual({ counted: 0 });
    await committed;
    await w.pass(s + 2 * DAY + 5 * HOUR);
    expect(await w.units(run)).toEqual({ a: 1 });
  });

  it('adds nothing to a run that is finished during a pass, nor to a metric that ends during it', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' }, metrics: [did(), count()] });
    const other = await w.begin({ window: { value: 1, unit: 'hour' }, key: 'other' });
    await w.send([{ at: s + HOUR, unit: 1, experiments: { exp: 'a', other: 'a' } }]);
    await w.daily(s + 3 * HOUR, s + DAY + 3 * HOUR);
    const [primary, secondary] = run.frozen.metrics;
    const at = new Date(s + 2 * DAY + 3 * HOUR);
    let done = false;
    const meanwhile = before(async (sql) => {
      if (!sql.includes(MEASURES) || done) return;
      done = true;
      await w.change(run, { frozen: { ...run.frozen, metrics: [primary!, { ...secondary!, endedAt: at.toISOString() }] } });
      await w.change(other, { endedAt: at, cutoffAt: at, finishedAt: at, endReason: 'event_deleted' });
    });
    expect(await w.pass(at.getTime(), meanwhile)).toEqual({ counted: 0 });
    await w.daily(at.getTime() + HOUR, at.getTime() + DAY + HOUR);
    expect([await w.totals(run, did()), await w.totals(run, count())]).toMatchObject([{ a: { units: 1 } }, {}]);
    expect(Object.keys(await w.totals(run, count()))).toEqual([]);
    expect(await w.figuresOf(other)).toEqual([]);
    expect(await w.runOf(other)).toMatchObject({ countedBatch: 0, finishedAt: at });
  });

  it('counts only who was counted when the events a run reads were deleted', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' } });
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + 2 * DAY, unit: 2, variant: 'a' }]);
    await w.daily(s + 3 * HOUR, s + 2 * DAY + 3 * HOUR);
    await w.change(run, { endedAt: new Date(s + 2 * DAY + 4 * HOUR), endReason: 'event_deleted' });
    await w.daily(s + 2 * DAY + 5 * HOUR, s + 6 * DAY);
    expect(await w.units(run)).toEqual({ a: 1 });
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 2, waiting: 0, leftOut: 1 } });
    expect((await w.runOf(run)).finishedAt).toEqual(new Date(s + 2 * DAY + 5 * HOUR));
  });

  it('measures a metric from when it was added, and no more once it has ended', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' } });
    await w.send([0, 1, 2].map((day) => ({ at: s + day * DAY, unit: day + 1, variant: 'a' })));
    await w.daily(s + 3 * HOUR, s + 2 * DAY + 3 * HOUR);
    const [primary] = run.frozen.metrics;
    const added = { ...primary!, key: 'added', role: 'secondary' as const, metric: count() };
    await w.change(run, { frozen: { ...run.frozen, metrics: [primary!, { ...added, addedAt: new Date(s + 2 * DAY + 4 * HOUR).toISOString() }] } });
    await w.pass(s + 3 * DAY + 3 * HOUR);
    await w.change(run, { frozen: { ...run.frozen, metrics: [{ ...primary!, endedAt: new Date(s + 3 * DAY).toISOString() }, added] } });
    await w.pass(s + 4 * DAY + 3 * HOUR);
    const units = Object.groupBy((await w.figuresOf(run)).filter((one) => one.segment === 'all'), (one) => one.metric);
    expect([units[primary!.key]?.length, units.added?.length]).toEqual([2, 2]);
  });

  // --- What is missing (EX-042, EX-022) ---------------------------------------------------------------

  it('counts nobody as having done nothing after three days without the event store', async () => {
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + 5.5 * DAY, unit: 2, variant: 'b' }]);
    await w.daily(s + 2 * HOUR, s + 6 * DAY + 2 * HOUR);
    const away = { ...h.ctx, eventStore: observed(h.ctx.eventStore!, { before: () => Promise.reject(analyticsUnavailable()) }) };
    for (const day of [7, 8, 9]) expect(await runExperiments(away, () => s + day * DAY)).toEqual({ counted: 0 });
    expect(await w.interruptions(run)).toEqual([]);
    expect(await w.runOf(run)).toMatchObject({ readAt: new Date(s + 6 * DAY + 2 * HOUR) });
    const back = s + 9 * DAY + 2 * HOUR;
    expect(await w.pass(back)).toEqual({ counted: 0 });
    expect(await w.interruptions(run)).toEqual([{ runId: run.id, fromAt: new Date(s + 6 * DAY + 2 * HOUR), toAt: new Date(back), reason: 'store_away' }]);
    expect(await w.standing(run)).toMatchObject({ a: { waiting: 1 }, b: { waiting: 1 } });
    // What the application kept meanwhile.
    await w.send([{ at: s + 6.5 * DAY, unit: 1, name: 'bought' }], back + HOUR);
    await w.daily(back + DAY, back + 2 * DAY - 1);
    await w.pass(back + 2 * DAY - 1);
    expect(await w.figuresOf(run)).toEqual([]);
    await w.pass(back + 2 * DAY + HOUR);
    expect(await w.totals(run)).toMatchObject({ a: { units: 1, sum: 1 } });
    await w.daily(back + 3 * DAY, s + 16 * DAY);
    expect(await w.units(run)).toEqual({ a: 1, b: 1 });
  });

  it('waits after a day on which more events were refused for their rate than accepted', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'day' } });
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    const hour = (n: number, refused: number) => ({ databaseKey: w.database.key, hour: new Date(s + n * HOUR), accepted: 10, rateLimitExceeded: refused, installationRateLimited: 1 });
    await h.ctx.db.delete(analyticsDroppedCounts);
    // 23 hours, and one that was well: no interruption. Then thirty on end.
    await h.ctx.db.insert(analyticsDroppedCounts).values([...Array.from({ length: 23 }, (_, n) => hour(n, 10)), hour(23, 9)]);
    await w.daily(s + 2 * HOUR, s + DAY + 2 * HOUR);
    expect(await w.interruptions(run)).toEqual([]);
    await h.ctx.db.insert(analyticsDroppedCounts).values(Array.from({ length: 30 }, (_, n) => hour(24 + n, 10)));
    await w.daily(s + 2 * DAY + 2 * HOUR, s + 3 * DAY + 2 * HOUR);
    expect(await w.interruptions(run)).toEqual([{ runId: run.id, fromAt: new Date(s + DAY), toAt: new Date(s + 54 * HOUR), reason: 'events_refused' }]);
    expect(await w.units(run)).toEqual({});
    await w.daily(s + 4 * DAY + 2 * HOUR, s + 4 * DAY + 6 * HOUR);
    await w.pass(s + 4 * DAY + 6 * HOUR);
    expect(await w.units(run)).toEqual({ a: 1 });
  });

  it('lets an hour without any event continue a stretch of refused ones, and neither begin nor end it', async () => {
    const run = await w.begin();
    await h.ctx.db.delete(analyticsDroppedCounts);
    const hour = (n: number, accepted: number, refused: number) => ({ databaseKey: w.database.key, hour: new Date(s + n * HOUR), accepted, rateLimitExceeded: refused });
    await h.ctx.db.insert(analyticsDroppedCounts).values([
      // Twenty-three hours with the empty ones inside. Those around them do not make a day of it, whether they have a row or not.
      hour(1, 0, 0), ...[2, 3, 9, 24].map((n) => hour(n, 1, 5)), hour(10, 0, 0), hour(25, 0, 0), hour(27, 5, 1),
      ...[30, 40, 53].map((n) => hour(n, 1, 5)), hour(54, 0, 0),
    ]);
    await w.daily(s + HOUR, s + 2 * DAY + HOUR);
    await w.pass(s + 2 * DAY + 10 * HOUR);
    expect(await w.interruptions(run)).toEqual([{ runId: run.id, fromAt: new Date(s + 30 * HOUR), toAt: new Date(s + 54 * HOUR), reason: 'events_refused' }]);
  });

  /** The store does not answer, and the worker asks all the same. */
  const away = async (at: number) => expect(await runExperiments(before(() => Promise.reject(analyticsUnavailable())), () => at)).toEqual({ counted: 0 });

  it('waits for what the devices kept when the store went away in the two days after a window', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'day' } });
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    await w.pass(s + 2 * HOUR);
    await w.pass(s + 25.5 * HOUR);
    for (const day of [2, 3, 4]) await away(s + day * DAY);
    expect(await w.pass(s + 5 * DAY)).toEqual({ counted: 0 });
    await w.send([{ at: s + 20 * HOUR, unit: 1, name: 'bought' }], s + 5 * DAY + HOUR);
    await w.pass(s + 6 * DAY);
    expect(await w.pass(s + 7 * DAY - 1)).toEqual({ counted: 0 });
    expect(await w.pass(s + 7 * DAY + HOUR)).toEqual({ counted: 1 });
    expect(await w.totals(run)).toMatchObject({ a: { units: 1, sum: 1 } });
  });

  it('does not finish a run before two days after the store came back, and counts who enrolled before it went', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' } });
    await w.daily(s, s + 9 * DAY);
    await w.change(run, { endedAt: new Date(s + 10 * DAY), endReason: 'hand' });
    for (const day of [10, 11, 12]) await away(s + day * DAY);
    await w.pass(s + 13 * DAY);
    await w.send([{ at: s + 9.5 * DAY, unit: 1, variant: 'a' }, { at: s + 9.5 * DAY + MINUTE, unit: 1, name: 'bought' }], s + 13 * DAY + HOUR);
    await w.pass(s + 14 * DAY);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1, waiting: 1 } });
    await w.pass(s + 15 * DAY - 1);
    expect((await w.runOf(run)).finishedAt).toBeNull();
    await w.pass(s + 15 * DAY + HOUR);
    expect(await w.totals(run)).toMatchObject({ a: { units: 1, sum: 1 } });
    expect((await w.runOf(run)).finishedAt).toEqual(new Date(s + 15 * DAY + HOUR));
  });

  // --- A pass that is slow, or fails ------------------------------------------------------------------

  it('loses no event of a database that a slow pass reaches late', async () => {
    const other = await world(h);
    await w.begin();
    const run = await other.begin({ at: s });
    const first = s + 2 * HOUR;
    let now = first;
    await w.pass(() => now);
    await other.send([{ at: first + MINUTE / 2, unit: 1, variant: 'a' }]);
    // The event store's clock goes with this one, from the last part that was written.
    let written = now;
    const store = h.ctx.eventStore!;
    const eventStore = Object.assign(Object.create(store) as typeof store, {
      query: async (sql: string, ...rest: [object?, object?]) => {
        if (now === first + HOUR) now += 11 * MINUTE;
        if (sql.includes('AS lost_from') && Object.values(rest[0]!).includes(run.id) && now < first + 2 * HOUR) {
          written = now + MINUTE;
          await other.send([{ at: written, unit: 2, variant: 'b' }]);
        }
        return store.query(sql.replaceAll('now()', `(now() + toIntervalSecond(${(now - written) / 1000}))`), ...rest);
      },
    });
    now = first + HOUR;
    await w.pass(() => now, { ...h.ctx, eventStore });
    expect(now).toBe(first + HOUR + 11 * MINUTE);
    expect((await other.enrolled(run)).map((one) => one.unit)).toEqual([1]);
    expect((await other.runOf(run)).readAt).toEqual(new Date(now));
    now += HOUR;
    await w.pass(() => now, { ...h.ctx, eventStore });
    expect((await other.enrolled(run)).map((one) => one.unit)).toEqual([1, 2]);
  });

  it.each([['of the run', 'has(experiment_keys'], ['of the whole database', 'AS day, count() AS n']])('tries again an hour after a statement %s failed, and does not say that the store was away', async (_of, statement) => {
    const run = await w.begin();
    await w.pass(s + HOUR);
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    let tried = 0;
    const failing = before((sql) => {
      if (!sql.includes(statement)) return;
      tried += 1;
      throw new Error('broken');
    });
    const at = s + 3 * HOUR;
    for (const later of [0, MINUTE / 2, HOUR - 1]) await runExperiments(failing, () => at + later);
    expect(tried).toBe(1);
    // Who asks for results does not wait for the hour.
    await h.ctx.db.update(analyticsExperiments).set({ refreshAskedAt: new Date(at + MINUTE) });
    for (const later of [2 * MINUTE, 3 * MINUTE]) await runExperiments(failing, () => at + later);
    expect(tried).toBe(2);
    for (let hours = 2; hours < 40; hours += 6) await runExperiments(failing, () => at + hours * HOUR);
    expect(tried).toBe(9);
    await w.pass(at + 40 * HOUR);
    expect(await w.interruptions(run)).toEqual([]);
    expect(await w.enrolled(run)).toHaveLength(1);
    // A day without an answer among those that failed is one all the same.
    await runExperiments(failing, () => at + 42 * HOUR);
    await away(at + 60 * HOUR);
    await w.pass(at + 70 * HOUR);
    expect(await w.interruptions(run)).toMatchObject([{ reason: 'store_away', toAt: new Date(at + 70 * HOUR) }]);
  });

  it('tries again at once when the store was busy or away', async () => {
    const run = await w.begin();
    await away(s + HOUR);
    await runExperiments(before((sql) => sql.includes('has(experiment_keys') && Promise.reject(apiError('analytics_busy', 'Busy.'))), () => s + HOUR + MINUTE);
    await w.pass(s + HOUR + 2 * MINUTE);
    expect((await w.runOf(run)).readAt).not.toBeNull();
  });

  it('goes on with a first pass where it failed', async () => {
    await w.send([{ at: s - 10 * DAY, unit: 1, variant: 'a' }]);
    const run = await w.begin();
    await w.send([0, 7, 14, 21].map((day, n) => ({ at: s + day * DAY + HOUR, unit: n + 1, variant: 'a' })));
    let read: string[] = [];
    let failAt = 3;
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    const failing = before((sql, params) => {
      const from = Object.values(params).map(String).find((value) => /^\d{4}-\d\d-\d\d$/.test(value));
      const what = sql.includes('DROP PARTITION') ? 'drop' : sql.includes('arrayMax') ? from! : sql.includes('has(experiment_keys') ? 'before' : null;
      if (what === null) return;
      if (what === from && (failAt -= 1) === 0) throw new Error('stopped');
      read.push(what);
    });
    await runExperiments(failing, () => s + 22 * DAY);
    expect(read).toEqual(['drop', 'before', 'before', 'before', day(s), day(s + 7 * DAY)]);
    [read, failAt] = [[], 2];
    await runExperiments(failing, () => s + 22 * DAY + HOUR);
    expect(read).toEqual([day(s + 14 * DAY)]);
    // Of a week that was read before it arrived.
    await w.send([{ at: s + 8 * DAY, unit: 9, variant: 'b' }], s + 22 * DAY + HOUR + MINUTE);
    await w.pass(s + 22 * DAY + 2 * HOUR);
    expect((await w.enrolled(run)).map((one) => [one.unit, one.hours])).toEqual([[1, 1], [2, 169], [3, 337], [4, 505], [9, 192]]);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 4, knownBefore: 1 }, b: { enrolled: 1 } });
  });

  it('goes on with the activations of a first pass, from where an assignment has come since', async () => {
    const run = await w.begin({ activation: 'seen' });
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + 8 * DAY, unit: 1, name: 'seen' }, { at: s + 9 * DAY, unit: 2, name: 'seen' }, { at: s + 15 * DAY, unit: 1, name: 'seen' }]);
    const activates = (text: string) => text.includes('(entry.1, entry.2) >= (a.1, a.2)');
    let weeks = 0;
    const failing = before((text) => {
      if (activates(text) && (weeks += 1) === 3) throw new Error('stopped');
    });
    await runExperiments(failing, () => s + 16 * DAY);
    weeks = 10;
    await runExperiments(before((text) => void (activates(text) && (weeks += 1)) ?? (text.includes('matured <=') && Promise.reject(new Error('stopped')))), () => s + 16 * DAY + HOUR);
    expect(weeks).toBe(11);
    // Before the activation of a week that was read, when nobody had assigned this one.
    await w.send([{ at: s + 2 * DAY, unit: 2, variant: 'b' }], s + 16 * DAY + HOUR + MINUTE);
    await w.pass(s + 16 * DAY + 2 * HOUR);
    expect((await w.enrolled(run)).map((one) => [one.unit, one.hours])).toEqual([[1, 192], [2, 216]]);
  });

  it('keeps its lock where the server ends transactions that do nothing', async () => {
    const run = await w.begin();
    const db = Object.assign(Object.create(h.ctx.db) as Db, {
      transaction: (work: (tx: Db) => Promise<unknown>) => h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`set local idle_in_transaction_session_timeout = 100`);
        return work(tx);
      }),
    });
    await w.pass(s + HOUR, before((text) => text.includes('has(experiment_keys') && new Promise((resolve) => setTimeout(resolve, 400)), { ...h.ctx, db }));
    expect((await w.runOf(run)).readAt).not.toBeNull();
  });

  it('leaves out, and says, whom retention took the events of', async () => {
    await h.ctx.db.update(analyticsDatabases).set({ maxAgeDays: h.ctx.env.limits.analyticsMaxAgeDaysMin, latenessDays: 1 }).where(eq(analyticsDatabases.id, w.database.id));
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + HOUR, unit: 1, name: 'bought' }]);
    await w.pass(s + 2 * HOUR);
    const age = h.ctx.env.limits.analyticsMaxAgeDaysMin + 14;
    await w.send([{ at: s + age * DAY, unit: 2, variant: 'b' }]);
    await runAnalyticsRetention(h.ctx, s + age * DAY + HOUR);
    await w.daily(s + age * DAY + 2 * HOUR, s + (age + 10) * DAY);
    expect(await w.units(run)).toEqual({ b: 1 });
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1, waiting: 0, leftOut: 1 }, b: { enrolled: 1, waiting: 0, leftOut: 0 } });
    // Until the week of the oldest event there is.
    const until = new Date(s + Math.floor(age / 7) * 7 * DAY);
    expect((await w.interruptions(run)).find((one) => one.reason === 'retention')).toEqual({ runId: run.id, reason: 'retention', fromAt: new Date(s + HOUR), toAt: until });
  });

  it('adds nothing of a batch whose week retention dropped while it was measured', async () => {
    await h.ctx.db.update(analyticsDatabases).set({ maxAgeDays: h.ctx.env.limits.analyticsMaxAgeDaysMin, latenessDays: 1 }).where(eq(analyticsDatabases.id, w.database.id));
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + HOUR, unit: 1, name: 'bought' }]);
    await w.pass(s + 2 * HOUR);
    const late = s + 9 * DAY + 2 * HOUR;
    // Its window closed, and nothing was missed: the day is due whatever the age of the week.
    await w.change(run, { readAt: new Date(late - HOUR) });
    let dropped = 0;
    const meanwhile = before(async (sql) => {
      if (sql.includes(MEASURES) && dropped === 0) dropped = await runAnalyticsRetention(h.ctx, s + (h.ctx.env.limits.analyticsMaxAgeDaysMin + 14) * DAY);
    });
    expect(await w.pass(late, meanwhile)).toEqual({ counted: 0 });
    expect(dropped).toBe(1);
    expect(await w.figuresOf(run)).toEqual([]);
    await w.pass(late);
    expect(await w.figuresOf(run)).toEqual([]);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 1, waiting: 0, leftOut: 1 } });
  });

  // --- The groups, the slots, and what is forgotten ------------------------------------------------------

  it('keeps the first fifty versions and countries of a run, and the others together', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' } });
    const version = (n: number) => `1.${String(n).padStart(2, '0')}`;
    const send = (from: number, to: number, at: number) => w.send(Array.from({ length: to - from }, (_, n) => ({ at, unit: from + n + 1, variant: 'a', app: { version: version(from + n) }, country: n % 2 ? 'FR' : 'DE' })), at);
    await send(0, 40, s + HOUR);
    await send(40, 60, s + 2 * DAY);
    await w.send([{ at: s + 2 * DAY, unit: 100, variant: 'a', app: { version: version(55) } }, { at: s + 3 * DAY, unit: 101, variant: 'b', app: { version: version(58) } }, { at: s + 3 * DAY, unit: 102, variant: 'b', app: { version: version(3) } }]);
    await w.daily(s + 3 * DAY, s + 6 * DAY);
    const versions = await w.totals(run, did(), 'appVersion');
    expect(Object.keys(versions).filter((key) => key.startsWith('a '))).toHaveLength(51);
    expect(versions[`a ${version(55)}`]?.units).toBe(2);
    expect(versions[`a ${OTHER_VALUES}`]?.units).toBe(10);
    expect([versions[`b ${OTHER_VALUES}`]?.units, versions[`b ${version(3)}`]?.units]).toEqual([1, 1]);
    expect((await w.totals(run)).a!.units).toBe(61);
    expect(await w.totals(run, did(), 'country')).toMatchObject({ 'a FR': { units: 30 }, 'a DE': { units: 30 }, 'a ': { units: 1 } });
  });

  it('divides a batch that one statement refuses, and a week into its days', async () => {
    const run = await w.begin();
    await crowd(20);
    const refused: string[] = [];
    const small = {
      ...h.ctx,
      eventStore: observed(h.ctx.eventStore!, {
        before: (sql, params) => {
          const days = new Set(Object.values(params).filter((value) => /^\d{4}-\d\d-\d\d$/.test(String(value))));
          const what = sql.includes(MEASURES) && !DIVIDED.test(sql) ? 'batch' : sql.includes('arrayMax') && days.size > 1 ? 'week' : null;
          if (what === null) return;
          refused.push(what);
          throw apiError('query_limit_exceeded', 'Too much.');
        },
      }),
    };
    for (let day = 0; day <= 10; day += 1) {
      // One that arrives late has several days read again.
      if (day === 3) await w.send([{ at: s + 2 * HOUR, unit: 21, variant: 'a' }], s + 3 * DAY);
      await runExperiments(small, () => s + day * DAY + 3 * HOUR);
    }
    expect(refused).toEqual(['week', 'batch']);
    expect(await w.totals(run)).toMatchObject({ a: { units: 11, sum: 10 }, b: { units: 10, sum: 10 } });
    expect(await w.totals(run, did(), 'platform')).toMatchObject({ 'a ios': { units: 11 }, 'b ios': { units: 10 } });
  });

  it.each(['installation', 'user'] as const)('divides what a measure reads when it is refused, by the day of enrolment and then by %s', async (unit) => {
    const run = await w.begin({ unit, window: { value: 1, unit: 'day' }, metrics: [count(), crashFree, funnel], funnel: funnelOf(['screen_viewed', 'bought'], { value: 1, unit: 'day' }) });
    // Spread as real ones are, the first and the last there may be among them.
    const ids = ['8000-000000000000', '8400-000000000000', '83ff-ffffffffffff', '97a1-0123456789ab', 'a800-00000000000c', 'bfff-ffffffffffff'].map((end) => `0192f5a0-0000-7000-${end}`);
    const of = (n: number) => ({ installationId: ids[n], user: `user-${n}`, sessionId: session(n + 1) });
    await w.send([0, 3].flatMap((day) => ids.flatMap((_, n) => (n % 2 === (day ? 1 : 0) ? [
      { at: s + day * DAY + HOUR, name: 'app_started', params: { trigger: 'launch', crashReporting: true }, ...of(n) },
      { at: s + day * DAY + HOUR + n, variant: n < 3 ? 'a' : 'b', ...of(n) },
      { at: s + day * DAY + 25 * HOUR + n, name: 'bought', ...of(n) },
    ] : []))));
    const asked: string[] = [];
    const small = before((text, params) => {
      if (!text.includes(MEASURES)) return;
      const days = [...new Set(Object.values(params).map(String).filter((value) => /^\d{4}-\d\d-\d\d$/.test(value)))].map(Date.parse);
      // What the event store would say of a read of all units, or of more days than a window touches.
      const fits = DIVIDED.test(text) && (Math.max(...days) - Math.min(...days)) / DAY <= 4;
      asked.push(fits ? 'part' : 'refused');
      if (!fits) throw apiError('query_limit_exceeded', 'Too much.');
    });
    await w.pass(s + 4 * DAY);
    // Both days at once.
    await w.change(run, { readAt: new Date(s + 6 * DAY + HOUR) });
    expect(await runExperiments(small, () => s + 7 * DAY + HOUR)).toEqual({ counted: 6 });
    expect(asked.filter((one) => one === 'refused')).toHaveLength(3 * (1 + 4));
    expect(asked.filter((one) => one === 'part')).toHaveLength(3 * 4 * 16);
    for (const metric of [count(), crashFree, funnel]) expect(await w.totals(run, metric), metric.kind).toMatchObject({ a: { units: 3, sum: 3 }, b: { units: 3, sum: 3 } });
  });

  it('takes no slot while somebody waits or none else is free, so that the next person to come never waits; a key may, for one statement', async () => {
    const slots = new QuerySlots(() => 3);
    const [release] = [slots.tryBackground()!];
    expect(slots.tryBackground()).toBeNull();
    release();
    // Keys have one slot less than there are, and this takes one of theirs.
    const key = await slots.acquire({ id: 'credential:1', user: false }, 'query');
    const background = slots.tryBackground()!;
    const next = slots.acquire({ id: 'credential:2', user: false }, 'query');
    expect(slots.waiting).toBe(1);
    (await slots.acquire({ id: 'user:1', user: true }, 'query'))();
    background();
    (await next)();
    key();
    const first = await slots.acquire({ id: 'user:1', user: true }, 'query');
    slots.tryBackground()!();
    const second = await slots.acquire({ id: 'user:2', user: true }, 'query');
    expect(slots.tryBackground()).toBeNull();
    first();
    // Somebody waits behind their own query: a slot is free, and it is not this one's to take.
    const waiting = slots.acquire({ id: 'user:2', user: true }, 'query');
    expect([slots.waiting, slots.tryBackground()]).toEqual([1, null]);
    second();
    (await waiting)();
    expect(slots.inUse).toBe(0);

    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    const { waitMs } = backgroundTimings;
    backgroundTimings.waitMs = 50;
    const held = await Promise.all([1, 2].map((n) => querySlots.acquire({ id: `user:${n}`, user: true }, 'query')));
    const asked = vi.spyOn(h.ctx.eventStore!, 'command');
    try {
      await runExperiments(h.ctx, () => s + 2 * HOUR);
      expect(asked).not.toHaveBeenCalled();
      expect((await w.runOf(run)).readAt).toBeNull();
      held[0]!();
      let most = 0;
      await w.pass(s + 2 * HOUR, before(() => void (most = Math.max(most, querySlots.inUse))));
      expect(most).toBe(2);
      expect(await w.enrolled(run)).toHaveLength(1);
    } finally {
      asked.mockRestore();
      backgroundTimings.waitMs = waitMs;
      held[1]!();
    }
    expect(querySlots.inUse).toBe(0);
  });

  it('runs each hour, and sooner for who asks', async () => {
    const run = await w.begin();
    await w.pass(s + HOUR);
    await w.pass(s + 2 * HOUR - 1);
    expect((await w.runOf(run)).readAt).toEqual(new Date(s + HOUR));
    await h.ctx.db.update(analyticsExperiments).set({ refreshAskedAt: new Date(s + HOUR + MINUTE) });
    await w.pass(s + HOUR + 2 * MINUTE);
    await w.pass(s + HOUR + 3 * MINUTE);
    expect((await w.runOf(run)).readAt).toEqual(new Date(s + HOUR + 2 * MINUTE));
    await w.pass(s + 2 * HOUR + 2 * MINUTE);
    expect((await w.runOf(run)).readAt).toEqual(new Date(s + 2 * HOUR + 2 * MINUTE));
  });

  it('is a pass of the worker', async () => {
    const run = await w.begin({ at: Date.now() - HOUR });
    const stop = startAnalyticsWorker(h.ctx, { experimentsIntervalMs: 20 });
    await vi.waitFor(async () => expect((await w.runOf(run)).readAt).not.toBeNull(), 5_000);
    await stop();
  });

  it('forgets every unit 30 days after the last was counted, and keeps the figures', async () => {
    const run = await w.begin();
    const other = await w.begin({ key: 'other' });
    await w.send([{ at: s + HOUR, unit: 1, experiments: { exp: 'a', other: 'a' } }, { at: s + DAY, unit: 2, variant: 'b' }]);
    await w.pass(s + DAY + HOUR);
    await w.change(run, { endedAt: new Date(s + DAY + 2 * HOUR), endReason: 'hand' });
    await w.daily(s + 2 * DAY + HOUR, s + 9 * DAY + HOUR);
    expect((await w.runOf(run)).finishedAt).toBeNull();
    const last = s + 10 * DAY + HOUR;
    await w.pass(last);
    expect((await w.runOf(run)).finishedAt).toEqual(new Date(last));
    const [figures, standing] = [await w.figuresOf(run), await w.standing(run)];
    expect(await w.units(run)).toEqual({ a: 1, b: 1 });
    await w.pass(last + 30 * DAY - 1);
    expect(await w.rows(run)).toBeGreaterThan(0);
    await w.pass(last + 30 * DAY);
    expect(await w.rows(run)).toBe(0);
    expect(await w.figuresOf(run)).toEqual(figures);
    expect(await w.standing(run)).toEqual(standing);
    expect(await w.rows(other)).toBeGreaterThan(0);
    // An experiment that was deleted leaves nobody behind either.
    await h.ctx.db.delete(analyticsExperiments).where(eq(analyticsExperiments.id, other.experimentId));
    await w.pass(last + 30 * DAY);
    expect(await w.rows(other)).toBe(0);
  });

  it('does not finish a run that has just ended while its last events may come', async () => {
    const run = await w.begin({ window: { value: 1, unit: 'hour' } });
    await w.pass(s + HOUR);
    await w.change(run, { endedAt: new Date(s + 2 * HOUR), endReason: 'hand' });
    await w.pass(s + 3 * HOUR);
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }], s + DAY);
    await w.daily(s + DAY + HOUR, s + 3 * DAY + HOUR);
    expect(await w.units(run)).toEqual({ a: 1 });
    expect((await w.runOf(run)).finishedAt).not.toBeNull();
  });

  it('logs the run and the kind of a failure, and nothing of a unit', async () => {
    await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    const said: string[] = [];
    const log = Object.assign(Object.create(h.ctx.log) as typeof h.ctx.log, { warn: (...about: unknown[]) => said.push(JSON.stringify(about)) });
    await runExperiments({ ...before((sql) => sql.includes('has(experiment_keys') && Promise.reject(new Error(`bad ${installation(1)}`))), log }, () => s + 2 * HOUR);
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain('0192f5a0');
  });
});
