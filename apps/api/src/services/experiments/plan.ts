import { and, eq, sql } from 'drizzle-orm';
import { daysToEnrol, EXPERIMENT_LIMITS, metricKey, metricShape, plannedSize, type ExperimentDefinition, type FrozenRun, type PlanAnswer, type PlanChoice } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { QuerySettings } from '../../db/clickhouse.js';
import { analyticsExperiments, type AnalyticsDatabaseRow, type RunRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { eventStoreTime, localDay } from '../analytics-derive.js';
import { addDays, compileFilters, namedEventRows, readSkip, resolveEventNames, runAnalyticsQuery, SqlParams, withSpill, zonedMidnight, type ReadStore } from '../analytics-query.js';
import { carriersSql, DAY_MS, HOUR_MS, LATE_MS, pastUnitsSql, placesSql, upTo, type Days, type Enrolling, type Only, type RunRead } from './enrol.js';
import { activeSplit, checkDefinition, draftedSplit, experimentInvalid, metricsOf, readableConfig, resolveMetrics, runnableIssues } from './experiments.js';
import { unitValuesSql, withEventIds } from './measure.js';

/**
 * What an experiment would take, said before it starts (Experiments EX-030 to EX-033, B.5): the people of the last 28 days that could be
 * followed for the whole window, enrolled and measured by the SQL of a run. What was measured goes with the answer, so that the page
 * computes it again while the author moves the difference or the weights.
 */

/** What a plan is made from where nothing was measured (EX-032). */
export type GivenFigures = { value: number; variance?: number | undefined; unitsPerDay: number };
export type Draw = Pick<FrozenRun, 'key' | 'unit' | 'variants' | 'salt'>;
type Measured = Pick<PlanAnswer, 'measured' | 'sums' | 'knownBefore'>;
/** `units`: those that the value is of. */
type MeasuredUnits = { measured: PlanAnswer['measured']; units: number; caps: Map<string, number> };

const DAYS = 28;
/** How many of those who would be enrolled are measured where there are more: a share of 1% is then known to within a tenth, which a plan does not notice. */
export const planSample = { units: 50_000 };
/** A split that has been live for as long shows who carries it. */
const LIVE_MS = 7 * DAY_MS;
/** And so many of them, followed to the end, what they do: as for a result (EX-055). */
const LIVE_UNITS = 100;
/** EX-030: what is shown beside the difference that was asked for. */
const CHOICES = [0.1, 0.2, 0.4];
/** EX-014. */
const MANY_KNOWN = 0.1;

const hoursOf = ({ window }: ExperimentDefinition) => window.value * (window.unit === 'day' ? 24 : 1);
const units = (unit: Draw['unit']) => (unit === 'user' ? 'people' : 'installations');
const percent = (share: number) => `${share < 0.01 ? 'Less than 1' : Math.round(share * 100)}%`;

export async function planExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, definition: ExperimentDefinition, given?: GivenFigures, signal?: AbortSignal): Promise<PlanAnswer> {
  const { source } = definition;
  if (source.kind === 'app') {
    await checkDefinition(ctx.db, database, principal, definition, null);
    return planOf(ctx, database, principal, definition, { key: source.key, unit: definition.unit, variants: source.variants, salt: null }, { given, signal });
  }
  // EX-078: who may not read the config database plans what an experiment of this database reads already.
  const ofSource = and(eq(analyticsExperiments.analyticsDatabaseId, database.id), sql`${analyticsExperiments.definition} -> 'source' = ${JSON.stringify(source)}::jsonb`);
  await checkDefinition(ctx.db, database, principal, definition, null, (await ctx.db.$count(analyticsExperiments, ofSource)) > 0);
  const found = ((await activeSplit(ctx.db, source.configDatabase, source.condition)) ?? (await draftedSplit(ctx.db, source.configDatabase, source.condition)))!;
  const issues = runnableIssues(definition, found);
  if (issues.length > 0) throw experimentInvalid(issues);
  const { split, template } = found;
  const live = template.parameters.filter((parameter) => parameter.live === true && parameter.conditional.some(({ condition }) => condition === split.id)).map(({ key }) => `\`${key}\``);
  const named = live.length > 0 && (await readableConfig(ctx.db, principal, database, source.configDatabase)) ? ` (${live.join(', ')})` : '';
  // EX-044.
  const cautions = live.length > 0 ? [`The split gives a value to a live parameter${named}, which applies before the variant is recorded: some will have seen it and not be counted.`] : [];
  return planOf(ctx, database, principal, definition, { key: split.experiment, unit: split.unit, variants: split.variants, salt: split.salt }, { given, signal, cautions });
}

/** The same for a draw that is known, without a look at what the definition names. */
export async function planOf(
  ctx: AppContext,
  database: AnalyticsDatabaseRow,
  principal: Principal,
  definition: ExperimentDefinition,
  draw: Draw,
  { given, signal, cautions = [] }: { given?: GivenFigures | undefined; signal?: AbortSignal | undefined; cautions?: string[] },
): Promise<PlanAnswer> {
  const placed = metricsOf(definition).filter(({ role, metric }) => role === 'primary' || metric.kind === 'sum');
  const { metrics } = await resolveMetrics(ctx.db, database, definition.unit, placed);
  const entries = metrics.map(({ role, metric, funnel, funnelName }): FrozenRun['metrics'][number] => ({ key: metricKey(metric, funnel), role, metric, events: [], ...(funnel ? { funnel, funnelName: funnelName! } : {}) }));
  const primary = entries.find(({ role }) => role === 'primary')!;
  const isMean = metricShape(primary.metric) === 'mean';

  let found: Measured;
  if (given) {
    if (!isMean && given.value >= 1) throw experimentInvalid([{ path: ['given', 'value'], message: 'This metric is a share, which is between 0 and 1: 0.05 is 5%.' }]);
    // A count is supposed to spread as what stops by chance does. What a sum does, nothing says.
    const variance = given.variance ?? (primary.metric.kind === 'count' ? given.value + given.value ** 2 : null);
    found = { measured: { value: given.value, variance: isMean && Number.isFinite(variance) ? variance : null, newUnitsByDay: [given.unitsPerDay], from: 'given' }, sums: [], knownBefore: null };
  } else {
    found = await measurePast(ctx, database, principal, definition, draw, entries, signal);
  }
  const { measured, sums, knownBefore } = found;

  const choose = (size: number): PlanChoice | null => {
    const change = definition.primary.direction === 'down' ? -size : size;
    if (measured.value === null || (isMean && measured.variance === null)) return null;
    const planned = plannedSize({ value: measured.value, ...(isMean ? { variance: measured.variance! } : {}), change, weights: draw.variants.map(({ weight }) => weight), control: draw.variants.findIndex(({ key }) => key === definition.control) });
    if (!planned) return null;
    const days = (daysToEnrol(measured.newUnitsByDay, planned.total) ?? Infinity) + Math.ceil((hoursOf(definition) * HOUR_MS + LATE_MS) / DAY_MS);
    // Past what a whole number holds it is never.
    return { change, ...planned, days: Number.isSafeInteger(days) ? days : null };
  };
  const chosen = choose(definition.primary.smallest);

  for (const { key, notNumbers } of sums) {
    const metric = entries.find((entry) => entry.key === key)!.metric;
    if (metric.kind === 'sum' && notNumbers) cautions.push(`${percent(notNumbers)} of \`${metric.event}\` in the last 28 days had no number in \`${metric.param}\`, and would count as zero.`);
  }
  if (knownBefore !== null && knownBefore > MANY_KNOWN) {
    cautions.push(`${percent(knownBefore)} of ${units(draw.unit)} had their variant already, and have lived with it. ${draw.salt === null ? 'Assign everybody anew under another key' : 'Reshuffle the split under a new key'} before the start, so that everybody begins alike.`);
  }
  return {
    unit: draw.unit,
    metric: { metric: primary.metric, ...(primary.funnelName ? { funnelName: primary.funnelName } : {}) },
    variants: draw.variants,
    control: definition.control,
    measured,
    guess: given !== undefined,
    change: definition.primary.direction === 'down' ? -definition.primary.smallest : definition.primary.smallest,
    chosen,
    choices: CHOICES.map(choose).filter((choice) => choice !== null),
    longestDays: definition.longestDays ?? Math.min(EXPERIMENT_LIMITS.longestDaysMax, chosen?.days ? Math.ceil(1.5 * chosen.days) : Infinity),
    sums,
    knownBefore,
    cautions,
  };
}

/** EX-032: what the event store cannot measure in its limits, or in those of `signal`, the author can say. */
const measurePast = (...of: Parameters<typeof readPast>): Promise<Measured> =>
  readPast(...of).catch((error: unknown) => {
    const isTooMuch = (error instanceof ApiError && error.code === 'query_limit_exceeded') || (error instanceof DOMException && error.name === 'TimeoutError');
    if (!isTooMuch) throw error;
    throw apiError('query_limit_exceeded', 'The event store could not measure the last 28 days within its limits of time and memory. Give the figures by hand in `given`: the present value of the primary metric, and how many would be enrolled each day.');
  });

/** In one slot of the caller, a statement at a time. */
function readPast(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, definition: ExperimentDefinition, draw: Draw, entries: FrozenRun['metrics'], signal: AbortSignal | undefined): Promise<Measured> {
  const nowMs = ctx.now();
  const { timezone } = database;
  return runAnalyticsQuery(
    ctx,
    principal,
    'query',
    async (store, plain) => {
      const settings = withSpill(plain);
      const scope = { databaseKey: database.key, skip: await readSkip(ctx, database.key) };
      const activation = definition.activation?.event;
      const ids = await resolveEventNames(ctx.db, database.key, activation ? [activation] : []);
      const idOf = (name: string) => {
        const status = ids.get(name);
        return status?.status === 'current' ? status.id : null;
      };
      const activationId = activation === undefined ? null : idOf(activation);
      const metrics = await withEventIds(ctx.db, database.key, entries);
      const today = localDay(nowMs, timezone);
      // 28 whole days, and after them one window more.
      const first = addDays(localDay(nowMs - hoursOf(definition) * HOUR_MS, timezone), -DAYS);
      const midnight = (day: string) => zonedMidnight(day, timezone);
      const readOf = (from: number, to: number): RunRead => ({
        run: {
          databaseKey: database.key,
          experimentKey: draw.key,
          startedAt: new Date(from),
          endedAt: new Date(to),
          frozen: { definition, ...draw, control: definition.control, activation: activation === undefined ? null : { name: activation, id: activationId ?? 0 }, metrics },
        } as RunRow,
        scope,
        timezone,
        interruptions: [],
      });

      const one = async <Row>(text: (p: SqlParams) => string): Promise<Row> => {
        const p = new SqlParams();
        return (await store.query<Row>(text(p), p.values, settings))[0]!;
      };
      /** Some of those whom `by` may enrol on these days, where they are many, and how many times as many there are. */
      const sampleOf = async (read: RunRead, days: Days, by: Enrolling, filtered: boolean): Promise<{ only: Only; scale: number }> => {
        const { n, last } = await one<{ n: string; last: string }>((p) => placesSql(read, days, p, by, planSample.units, filtered));
        return Number(n) > planSample.units ? { only: upTo(draw.unit, last), scale: Number(n) / planSample.units } : { only: () => '1', scale: 1 };
      };

      const whole = readOf(midnight(first), nowMs);
      const everyDay: Days = { from: first, to: today };
      const carriers = await sampleOf(whole, everyDay, { carried: true, activationId: null }, false);
      const live = await one<{ n: string; since: string }>((p) => `SELECT count() AS n, toUnixTimestamp64Milli(min(first)) AS since FROM (${carriersSql(whole, everyDay, p, carriers.only)})`);
      const liveMs = Number(live.n) > 0 ? nowMs - Number(live.since) : 0;

      // EX-014: as if the run had begun a week ago, or half as long ago as the key is known.
      const begun = nowMs - Math.min(LIVE_MS, liveMs / 2);
      const known =
        liveMs > 0
          ? await one<{ n: string; known: string }>((p) => {
              const since = p.add(eventStoreTime(begun), "DateTime64(3, 'UTC')");
              return `SELECT count() AS n, countIf(first < ${since}) AS known FROM (${carriersSql(whole, everyDay, p, carriers.only)}) WHERE last >= ${since}`;
            })
          : null;

      const isMeasurable = (activation === undefined || activationId !== null) && metrics.find(({ role }) => role === 'primary')!.events.length > 0;
      const over = async (from: PlanAnswer['measured']['from'], days: Days) => {
        const read = readOf(midnight(days.from), midnight(addDays(days.to, 1)));
        const sample = await sampleOf(read, days, { carried: from === 'variant', activationId }, true);
        return measureUnits(store, settings, { read, days, from, activationId, metrics, nowMs, today, scope, ...sample });
      };
      let found: MeasuredUnits = { measured: { value: null, variance: null, newUnitsByDay: [], from: 'everybody' }, units: 0, caps: new Map() };
      if (isMeasurable || metrics.some(({ metric }) => metric.kind === 'sum')) {
        const since = localDay(Number(live.since), timezone);
        // Today is not over, and is no day of the curve.
        if (liveMs >= LIVE_MS) found = await over('variant', { from: since > first ? since : first, to: addDays(today, -1) });
        if (found.units < LIVE_UNITS) found = await over('everybody', { from: first, to: addDays(first, DAYS - 1) });
        if (!isMeasurable) found.measured = { value: null, variance: null, newUnitsByDay: [], from: 'everybody' };
      }

      const sums: PlanAnswer['sums'] = [];
      for (const { key, metric, events } of metrics) {
        if (metric.kind !== 'sum') continue;
        const id = events[0]?.id;
        const row = id === undefined ? null : await one<{ n: string; odd: string }>((p) => {
          const value = `toFloat64OrNull(params[${p.add(metric.param, 'String')}])`;
          return `SELECT count() AS n, countIf(isNull(${value}) OR NOT isFinite(assumeNotNull(${value}))) AS odd FROM events
            WHERE database_key = ${p.add(database.key, 'UInt32')} AND local_day BETWEEN ${p.add(addDays(today, 1 - DAYS), 'Date')} AND ${p.add(today, 'Date')}
              AND ${namedEventRows(metric.event, id, p)} AND (${compileFilters(metric.filters, p, scope)}) AND ${scope.skip.events(p)}`;
        });
        sums.push({ key, cap: found.caps.get(key) ?? null, notNumbers: row && Number(row.n) > 0 ? Number(row.odd) / Number(row.n) : null });
      }
      return { measured: found.measured, sums, knownBefore: known && Number(known.n) > 0 ? Number(known.known) / Number(known.n) : null };
    },
    signal,
  );
}

async function measureUnits(
  store: ReadStore,
  settings: QuerySettings,
  { read, days, from, activationId, metrics, nowMs, today, scope, only, scale }: { read: RunRead; days: Days; from: PlanAnswer['measured']['from']; activationId: number | null; metrics: FrozenRun['metrics']; nowMs: number; today: string; scope: RunRead['scope']; only: Only; scale: number },
): Promise<MeasuredUnits> {
  const past = (p: SqlParams) => pastUnitsSql(read, days, p, { carried: from === 'variant', activationId, only });
  const curve = new SqlParams();
  const until = curve.add(eventStoreTime(nowMs), "DateTime64(3, 'UTC')");
  const byDay = await store.query<{ day: string; n: string; followed: string }>(`SELECT toString(enrolled_on) AS day, count() AS n, countIf(until <= ${until}) AS followed FROM (${past(curve)}) GROUP BY day`, curve.values, settings);
  const newUnits = new Map(byDay.map((row) => [row.day, Number(row.n)]));
  const followed = byDay.reduce((sum, row) => sum + Number(row.followed), 0);
  const newUnitsByDay: number[] = [];
  for (let day = days.from; day <= days.to; day = addDays(day, 1)) newUnitsByDay.push(Math.round((newUnits.get(day) ?? 0) * scale));
  const caps = new Map<string, number>();
  if (followed === 0) return { measured: { value: null, variance: null, newUnitsByDay, from }, units: 0, caps };

  const params = new SqlParams();
  const units = `SELECT * FROM (${past(params)}) WHERE until <= ${params.add(eventStoreTime(nowMs), "DateTime64(3, 'UTC')")}`;
  const primary = metrics.find(({ role }) => role === 'primary')!;
  const measured: PlanAnswer['measured'] = { value: null, variance: null, newUnitsByDay, from };
  let valued = 0;
  for (const statement of unitValuesSql({ sql: units, params }, metrics, { unit: read.run.frozen.unit, scope, skipFirst: read.run.frozen.activation !== null, days: { from: days.from, to: today }, only })) {
    const rows = await store.query<{ metric: string; units: string; total: number; squares: number; some: string; top: number | null }>(
      `SELECT metric, count() AS units, sum(value) AS total, sum(value * value) AS squares, countIf(raw > 0) AS some, quantileExactIf(0.99)(raw, raw > 0) AS top FROM (${statement}) GROUP BY metric`,
      params.values,
      settings,
    );
    for (const row of rows) {
      const n = Number(row.units);
      if (Number(row.some) > 0) caps.set(row.metric, Number(Number(row.top).toPrecision(2)));
      if (row.metric !== primary.key || n === 0) continue;
      valued = n;
      measured.value = row.total / n;
      if (metricShape(primary.metric) === 'mean') measured.variance = Math.max(0, row.squares / n - measured.value ** 2);
      // EX-023: crash-free measures only who reports crashes, and it is those that the plan needs.
      if (n < followed) measured.newUnitsByDay = newUnitsByDay.map((day) => Math.round((day * n) / followed));
    }
  }
  return { measured, units: valued, caps };
}
