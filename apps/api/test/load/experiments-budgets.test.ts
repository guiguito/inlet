import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyticsFunnelDefinition, ExperimentMetric } from '@inlet/shared';
import { analyticsEventNames, analyticsExperimentRuns, type RunRow } from '../../src/db/schema.js';
import { runExperiments } from '../../src/services/experiments/pass.js';
import { asAdmin } from '../setup/api.js';
import { DAY, HOUR, world, type World } from '../setup/experiment-runs.js';
import { createHarness, type Harness } from '../setup/harness.js';

/**
 * The budgets of Experiments 9.4: 20 runs of 100,000 units and seven metrics in one database, of 400,000 installations with 20 events
 * each. The events are those of these people and no more, 8 million, where the reference workload has 10 million a day.
 * `INLET_LOAD=1 INLET_TEST_SLOT=6 npx vitest run test/load/experiments-budgets.test.ts`.
 */
const RUNS = 20;
const UNITS = 100_000;
/** An event carries five experiments at most, so five runs share their people. */
const GROUPS = RUNS / 5;
const EVENTS_EACH = 20;
const AT_ONCE = 200_000;
/** The last is rare: one person in 200 did it, once. */
const NAMES = ['app_started', 'paywall_viewed', 'bought', 'session_crashed', 'invited'];
const RARE = 200;

describe.runIf(process.env.INLET_LOAD === '1')('the budgets of experiments', () => {
  let h: Harness;
  let w: World;
  const runs: RunRow[] = [];
  const timed = async (work: () => Promise<unknown>) => {
    const began = performance.now();
    await work();
    return Math.round(performance.now() - began);
  };
  const p95 = (all: number[]) => all.toSorted((a, b) => a - b)[Math.ceil(all.length * 0.95) - 1]!;

  const filters: [] = [];
  const metrics: ExperimentMetric[] = [
    { kind: 'did', event: 'bought', filters, direction: 'up' },
    { kind: 'funnel', funnelId: 'afn_1', direction: 'up' },
    { kind: 'returned', event: 'app_started', filters, fromDay: 2, toDay: 4, direction: 'up' },
    { kind: 'count', event: 'paywall_viewed', filters, direction: 'up' },
    { kind: 'sum', event: 'bought', param: 'amount', filters, cap: 50, direction: 'up' },
    { kind: 'crashFree', direction: 'up' },
  ];
  const funnel: AnalyticsFunnelDefinition = { steps: ['app_started', 'paywall_viewed', 'bought'].map((event) => ({ event, filters })), mode: 'closed', window: { value: 7, unit: 'day' }, unit: 'installation', filters, defaultRange: { preset: 'last30Days' }, defaultView: { kind: 'steps' } };

  beforeAll(async () => {
    h = await createHarness();
    await h.reset();
    w = await world(h);
    const names = await h.ctx.db.insert(analyticsEventNames).values(NAMES.map((name) => ({ databaseKey: w.database.key, name, standard: name.includes('_') && name !== 'paywall_viewed' }))).returning();
    const ids = NAMES.map((name) => Number(names.find((row) => row.name === name)!.id));
    for (let n = 0; n < RUNS; n += 1) {
      // The seventh, which the schema takes as a secondary metric like the others.
      runs.push(await w.begin({ key: `exp_${n}`, metrics: [metrics[0]!, { ...metrics[0]!, event: 'paywall_viewed' } as ExperimentMetric, ...metrics.slice(1, 5)], funnel, definition: { guardrails: [metrics[5]] } }));
      const { frozen, id } = runs[n]!;
      const crash = { key: 'crashfree000', role: 'guardrail' as const, metric: metrics[5]!, events: [{ name: 'app_started', id: ids[0]! }, { name: 'session_crashed', id: ids[3]! }] };
      await h.ctx.db.update(analyticsExperimentRuns).set({ frozen: { ...frozen, metrics: [...frozen.metrics, crash] }, plannedUnits: 80_000 }).where(eq(analyticsExperimentRuns.id, id));
    }
    const total = GROUPS * UNITS * EVENTS_EACH;
    const seeded = await timed(async () => {
      for (let from = 0; from < total; from += AT_ONCE) {
        await h.ctx.eventStore!.command(
          `INSERT INTO events_ingest (database_key, local_day, effective_time, received_time, event_id, event_name_id, category, installation_id, installation_kind, ephemeral, user_id, session_id, platform, os_name,
             platform_version, runtime_name, runtime_version, app_id, app_version, app_build, locale, country, attribution, experiment_keys, experiment_variants, params, install_age_days, install_age_weeks, install_age_months,
             clock_corrected, credential_id, is_replay)
           SELECT {key:UInt32}, toDate(t), t, t, generateUUIDv4(number), {ids:Array(UInt32)}[name], '', toUUID(concat('0192f5a0-0000-7000-8000-', leftPad(toString(unit), 12, '0'))), 'device', false, '',
             toUUID(concat('0192f5a0-', leftPad(toString(intDiv(k, 4)), 4, '0'), '-7000-8000-', leftPad(toString(unit), 12, '0'))), if(unit % 3 = 0, 'android', 'ios'), '', '', '', '', '', concat('1.', toString(unit % 70)), '', '',
             substring('FRUSDEGBITESPTNL', 1 + 2 * (unit % 8), 2), '', arrayMap(x -> concat('exp_', toString(5 * intDiv(unit, {units:UInt32}) + x)), range(5)), arrayMap(x -> if(cityHash64(unit, x) % 2 = 0, 'a', 'b'), range(5)),
             multiIf(name = 1, map('crashReporting', 'true'), name = 3, map('amount', toString(cityHash64(unit, k) % 90)), map()), NULL, NULL, NULL, false, 'cred_volume', false
           FROM (SELECT number, number % {people:UInt32} AS unit, intDiv(number, {people:UInt32}) AS k, multiIf(k % 4 = 0, 1, k = 7 AND unit % 50 = 0, 4, k = 9 AND unit % {rare:UInt32} = 0, 5, k % 4 = 3 AND unit % 5 = 0, 3, 2) AS name,
                   toDateTime64({start:UInt32}, 3, 'UTC') + toIntervalHour(1 + 24 * (unit % 7)) + toIntervalMinute(unit % 700 + k * 480) AS t FROM numbers({from:UInt64}, {n:UInt64}))`,
          { key: w.database.key, ids, rare: RARE, units: UNITS, people: GROUPS * UNITS, start: w.start / 1000, from, n: Math.min(AT_ONCE, total - from) },
        );
      }
    });
    console.log({ events: total, seeded });
  }, 1_200_000);
  afterAll(() => h.close());

  it('counts every unit of 20 runs in one pass of under five minutes, in statements of under 30 s', async () => {
    let longest = 0;
    const store = h.ctx.eventStore!;
    const watched = <T>(work: () => Promise<T>) => {
      const began = performance.now();
      return work().finally(() => (longest = Math.max(longest, performance.now() - began)));
    };
    const eventStore = Object.assign(Object.create(store) as typeof store, {
      query: (...of: Parameters<typeof store.query>) => watched(() => store.query(...of)),
      command: (...of: Parameters<typeof store.command>) => watched(() => store.command(...of)),
    });
    const first = await timed(() => runExperiments({ ...h.ctx, eventStore }, () => w.start + 5 * DAY));
    let counted = 0;
    // As if it had passed each hour since, without what it would have read then: fifteen days without a pass are an interruption (EX-042).
    await h.ctx.db.update(analyticsExperimentRuns).set({ readAt: new Date(w.start + 20 * DAY - HOUR) });
    const whole = await timed(async () => (counted = (await runExperiments({ ...h.ctx, eventStore }, () => w.start + 20 * DAY)).counted));
    const idle = await timed(() => runExperiments({ ...h.ctx, eventStore }, () => w.start + 20 * DAY + HOUR));
    console.log({ first, whole, idle, longest: Math.round(longest), counted });
    // In the figures, and not only by what the pass answers: one that finds everybody waiting is quick too.
    expect(counted).toBe(RUNS * UNITS);
    const { rows } = await h.ctx.db.execute<{ run: number; metric: string; units: number }>(sql`
      select run_id as run, metric, sum(units)::int as units from analytics_experiment_figures where segment = 'all' group by run_id, metric`);
    expect(rows).toHaveLength(RUNS * 7);
    for (const run of runs) expect(rows.filter((row) => row.run === run.id).map((row) => row.units)).toEqual(Array(7).fill(UNITS));
    expect(Math.max(first, whole, idle)).toBeLessThan(300_000);
    expect(longest).toBeLessThan(30_000);
  }, 1_200_000);

  it('plans in under ten seconds', async () => {
    h.ctx.now = () => w.start + 20 * DAY;
    const took: Record<string, number[]> = {};
    for (const [name, key, activation] of [['carried', 'exp_0'], ['everybody', 'nobody_has_it'], ['rare activation', 'nobody_has_it', { event: 'invited' }]] as const) {
      const definition = { name: 'Plan', source: { kind: 'app', key, variants: [{ key: 'a', weight: 1 }, { key: 'b', weight: 1 }] }, control: 'a', activation, primary: { ...metrics[0], smallest: 0.2 }, secondary: metrics.slice(2, 5), guardrails: [metrics[5]] };
      const times: number[] = (took[name] = []);
      for (let i = 0; i < 5; i += 1) {
        times.push(
          await timed(async () => {
            const answer = await asAdmin(h, 'POST', `/v1/analytics-databases/${w.database.id}/experiments/plan`, { definition });
            expect(answer.statusCode, answer.body).toBe(200);
            const { measured } = answer.json() as { measured: { from: string; value: number; newUnitsByDay: number[] } };
            expect(measured).toMatchObject({ from: name === 'carried' ? 'variant' : 'everybody', value: expect.any(Number) });
            const people = measured.newUnitsByDay.reduce((sum, day) => sum + day, 0);
            // Every one of the rare, and of the others the number that the sample stands for.
            if (activation) expect(people).toBe((GROUPS * UNITS) / RARE);
            else expect(Math.abs(people / (name === 'carried' ? UNITS : GROUPS * UNITS) - 1)).toBeLessThan(0.02);
          }),
        );
      }
    }
    console.log({ plan: took });
    for (const all of Object.values(took)) expect(p95(all)).toBeLessThan(10_000);
  }, 600_000);

  it('answers the results in under 300 ms, of a run of 90 days with every version and country', async () => {
    await h.ctx.db.execute(sql`
      insert into analytics_experiment_figures (run_id, metric, variant, segment, value, day, units, sum, squares, raw_sum, capped)
      select r.id, m ->> 'key', v ->> 'key', s.segment, s.value, ${new Date(w.start).toISOString().slice(0, 10)}::date + 30 + d, 30, 3, 3, 3, 0
        from analytics_experiment_runs r cross join jsonb_array_elements(r.frozen -> 'metrics') m cross join jsonb_array_elements(r.frozen -> 'variants') v cross join generate_series(1, 90) d
       cross join (select 'all' as segment, '' as value union all select 'appVersion', '2.' || n from generate_series(1, 50) n union all select 'country', 'C' || n from generate_series(1, 50) n union all select 'platform', 'p' || n from generate_series(1, 5) n
                   union all select 'installs', 'new' union all select 'enrolledOn', '2030-01-' || n from generate_series(10, 12) n) s
       where r.id = ${runs[0]!.id}`);
    await h.ctx.db.execute(sql`
      insert into analytics_experiment_days (run_id, variant, day, enrolled, waiting, probability)
      select r.id, v ->> 'key', ${new Date(w.start).toISOString().slice(0, 10)}::date + 30 + d, 50000, 100, 0.5 from analytics_experiment_runs r cross join jsonb_array_elements(r.frozen -> 'variants') v cross join generate_series(1, 90) d on conflict do nothing`);
    await h.ctx.db.execute(sql`analyze analytics_experiment_figures`);
    const base = `/v1/analytics-databases/${w.database.id}/experiments`;
    const took: Record<string, number[]> = {};
    for (const path of ['/results', '/results?by=country', '']) {
      took[path] = [];
      for (let i = 0; i < 20; i += 1) took[path].push(await timed(async () => expect((await asAdmin(h, 'GET', path === '' ? base : `${base}/${runs[0]!.experimentId}${path}`)).statusCode).toBe(200)));
    }
    console.log(Object.fromEntries(Object.entries(took).map(([path, all]) => [path || 'list', `median ${all.toSorted((a, b) => a - b)[10]}, p95 ${p95(all)}`])));
    for (const all of Object.values(took)) expect(p95(all)).toBeLessThan(300);
  }, 600_000);
});
