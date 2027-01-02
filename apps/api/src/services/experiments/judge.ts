import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  balanceCheck,
  BALANCE_THRESHOLD,
  daysToEnrol,
  isHarmed,
  metricShape,
  sentenceOf,
  sequentialInterval,
  verdictOf,
  type ExperimentDefinition,
  type ExperimentResults,
  type FrozenRun,
  type NamedMetric,
  type ResultRange,
  type Sample,
  type VariantResult,
  type VariantVerdict,
  type Verdict,
} from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { analyticsDatabases, analyticsExperimentActivity, analyticsExperimentDays, analyticsExperimentRuns, analyticsExperiments, type RunRow } from '../../db/schema.js';
import { localDay } from '../analytics-derive.js';
import { addDays } from '../analytics-query.js';
import { recordExperimentActivity } from './activity.js';
import { DAY_MS, HOUR_MS, LATE_MS } from './enrol.js';

/**
 * What a run says (Experiments 6.5, 6.6, Appendix B.2 to B.6), from its figures in PostgreSQL alone: the same for the page, the lists, a
 * decision, the exports, and for what the hourly pass announces.
 */

const r = analyticsExperimentRuns;
const d = analyticsExperimentDays;
const a = analyticsExperimentActivity;

export type Figures = Sample & { raw: number; capped: number };
export type FigureRow = Figures & { runId: number; metric: string; variant: string; day: string };
type DayRow = typeof d.$inferSelect;
/** A run with all that is said of it: each of its figures by day, how it stood each day, and the verdicts it has had. */
export type RunState = { run: RunRow; timezone: string; figures: FigureRow[]; days: DayRow[]; said: { variant: string; verdict: Verdict; day: string }[] };

const sampleKey = (metric: string, variant: string) => `${metric}\n${variant}`;

/** Of a metric and a variant, over the rows given. */
export function addUp(rows: Iterable<Figures & { metric: string; variant: string }>, into = new Map<string, Figures>()): Map<string, Figures> {
  for (const { metric, variant, units, sum, squares, raw, capped } of rows) {
    const key = sampleKey(metric, variant);
    const held = into.get(key);
    into.set(key, { units: units + (held?.units ?? 0), sum: sum + (held?.sum ?? 0), squares: squares + (held?.squares ?? 0), raw: raw + (held?.raw ?? 0), capped: capped + (held?.capped ?? 0) });
  }
  return into;
}

export const meanOf = ({ units, sum }: Pick<Sample, 'units' | 'sum'>) => sum / units;

/** Every metric and variant of the runs by the whole of its key, which leads to its days and past the segments, many times as long. */
async function readFigures(db: Db, ids: number[]): Promise<FigureRow[]> {
  const { rows } = await db.execute<Record<keyof FigureRow, string>>(sql`
    select f.run_id as "runId", f.metric, f.variant, f.day::text as day, f.units, f.sum, f.squares, f.raw_sum as raw, f.capped
      from ${r} r cross join lateral jsonb_array_elements(r.frozen -> 'metrics') m cross join lateral jsonb_array_elements(r.frozen -> 'variants') v
      join analytics_experiment_figures f on f.run_id = r.id and f.metric = m ->> 'key' and f.variant = v ->> 'key' and f.segment = 'all' and f.value = ''
     where ${inArray(sql`r.id`, ids)}
     order by f.day`);
  return rows.map(({ runId, metric, variant, day, units, sum, squares, raw, capped }) => ({ runId: Number(runId), metric, variant, day, units: Number(units), sum: Number(sum), squares: Number(squares), raw: Number(raw), capped: Number(capped) }));
}

function byRun<T extends { runId: number | null }>(rows: T[]): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const group = groups.get(row.runId!);
    if (group) group.push(row);
    else groups.set(row.runId!, [row]);
  }
  return groups;
}

export async function readStates(db: Db, runs: RunRow[]): Promise<Map<number, RunState>> {
  if (runs.length === 0) return new Map();
  const ids = runs.map(({ id }) => id);
  const figures = byRun(await readFigures(db, ids));
  const days = byRun(await db.select().from(d).where(inArray(d.runId, ids)).orderBy(asc(d.day)));
  const said = byRun(await db.select({ runId: a.runId, details: a.details }).from(a).where(and(inArray(a.runId, ids), eq(a.kind, 'verdict'))).orderBy(asc(a.id)));
  const zones = new Map((await db.select({ id: analyticsDatabases.id, timezone: analyticsDatabases.timezone }).from(analyticsDatabases).where(inArray(analyticsDatabases.id, [...new Set(runs.map((run) => run.analyticsDatabaseId))]))).map((row) => [row.id, row.timezone]));
  return new Map(
    runs.map((run) => [
      run.id,
      { run, timezone: zones.get(run.analyticsDatabaseId)!, figures: figures.get(run.id) ?? [], days: days.get(run.id) ?? [], said: (said.get(run.id) ?? []).map(({ details }) => details as RunState['said'][number]) },
    ]),
  );
}

// --- The comparison (B.2, B.3) ---------------------------------------------------------------------

type Entry = FrozenRun['metrics'][number];

/** B.5: the planned size of these variants together, each its share. */
export function plannedOf({ frozen: { variants }, plannedUnits }: RunRow, ...keys: string[]): number | null {
  if (plannedUnits === null) return null;
  const weightOf = (some: FrozenRun['variants']) => some.reduce((sum, { weight }) => sum + weight, 0);
  return (plannedUnits * weightOf(variants.filter(({ key }) => keys.includes(key)))) / weightOf(variants);
}

export const othersOf = ({ variants, control }: FrozenRun) => variants.map(({ key }) => key).filter((key) => key !== control);

/** EX-052: the chance of being wrong, divided where the metric is judged. */
const chanceOf = ({ frozen }: RunRow, { role }: Entry) => (role === 'secondary' ? 0.05 : 0.05 / othersOf(frozen).length);

/** A metric, each variant against control. Below the minimums of EX-055 the units alone are said. */
export function compare(run: RunRow, entry: Entry, totals: Map<string, Figures>): VariantResult[] {
  const { control, variants } = run.frozen;
  const of = (variant: string) => totals.get(sampleKey(entry.key, variant));
  const held = of(control);
  const intervals = new Map(
    othersOf(run.frozen).map((key) => {
      const own = of(key);
      return [key, held && own ? sequentialInterval(held, own, { shape: metricShape(entry.metric), planned: plannedOf(run, control, key), a: chanceOf(run, entry) }) : null];
    }),
  );
  const isShown = [...intervals.values()].some((interval) => interval !== null);
  return variants.map(({ key }) => {
    const own = of(key);
    const interval = intervals.get(key) ?? null;
    const value = own && (key === control ? isShown : interval) ? meanOf(own) : null;
    const range = interval && (({ value: at, low, high }: ResultRange) => ({ value: at, low, high }))(interval);
    return {
      variant: key,
      units: own?.units ?? 0,
      value,
      difference: range,
      relative: interval?.relative ?? null,
      ...(entry.metric.kind === 'sum' && entry.metric.cap !== undefined ? { capped: own?.capped ?? 0, uncapped: value === null ? null : own!.raw / own!.units } : {}),
      ...(interval && entry.role === 'guardrail' ? { harmed: isHarmed(interval, entry.metric.direction) } : {}),
    };
  });
}

// --- The verdict (B.6) ------------------------------------------------------------------------------

const windowMs = ({ window }: ExperimentDefinition) => window.value * (window.unit === 'day' ? DAY_MS : HOUR_MS);
const named = ({ metric, funnelName }: Entry): NamedMetric => ({ metric, ...(funnelName ? { funnelName } : {}) });
const longDate = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

/** How many were enrolled by the end of each day that is over, from the first. One without a pass has what the one before had. */
function newByDay({ run, timezone, days }: RunState, today: string): number[] {
  const totals = new Map<string, number>();
  for (const { day, enrolled } of days) totals.set(day, (totals.get(day) ?? 0) + enrolled);
  const first = localDay(run.startedAt.getTime(), timezone);
  const out: number[] = [];
  let before = 0;
  for (let day = first; day < today || day === first; day = addDays(day, 1)) {
    const now = totals.get(day) ?? before;
    out.push(Math.max(0, now - before));
    before = now;
  }
  return out;
}

/** Until the planned size has matured by the pace of the run or, once nobody more is enrolled, until the last has been followed. */
function daysLeft(state: RunState, nowMs: number, waiting: number): number | null {
  const { run, timezone } = state;
  const follow = windowMs(run.frozen.definition) + LATE_MS;
  if (run.endedAt) {
    const ended = run.endedAt.getTime();
    // After a cutoff only a window already closed counts, and the last one closes with the window of who came last.
    const last = waiting === 0 ? ended + LATE_MS : Math.min(ended + follow, (run.cutoffAt?.getTime() ?? Infinity) + LATE_MS);
    return (last - nowMs) / DAY_MS;
  }
  if (run.plannedUnits === null) return null;
  const enrolling = daysToEnrol(newByDay(state, localDay(nowMs, timezone)), run.plannedUnits);
  return enrolling === null ? null : (Math.min(run.startedAt.getTime() + enrolling * DAY_MS, run.longestEndsAt.getTime()) + follow - nowMs) / DAY_MS;
}

export type Judgement = Pick<ExperimentResults, 'sentence' | 'verdicts' | 'variants' | 'balance' | 'metrics'> & { isUntrusted: boolean };

export function judgementOf(state: RunState, nowMs: number): Judgement {
  const { run, figures, days, said } = state;
  const { frozen } = run;
  const { definition, control, unit } = frozen;
  const totals = addUp(figures);
  const last = days.at(-1)?.day;
  const standing = new Map(days.filter(({ day }) => day === last).map((row) => [row.variant, row]));
  const everybody = [...standing.values()].reduce((sum, { enrolled }) => sum + enrolled, 0);
  const weight = frozen.variants.reduce((sum, one) => sum + one.weight, 0);
  const primary = frozen.metrics.find(({ role }) => role === 'primary')!;
  const variants = frozen.variants.map((variant) => {
    const { enrolled = 0, waiting: waited = 0, leftOut: left = 0, otherVariant = 0, knownBefore = 0 } = standing.get(variant.key) ?? {};
    // A run that the deletion of its event finished has had no pass since: whoever still waited is left out (EX-025).
    const [waiting, leftOut] = run.finishedAt ? [0, left + waited] : [waited, left];
    return { ...variant, enrolled, expected: (everybody * variant.weight) / weight, matured: totals.get(sampleKey(primary.key, variant.key))?.units ?? 0, waiting, planned: plannedOf(run, variant.key), leftOut, otherVariant, knownBefore };
  });
  // EX-040: made once a day, and true until the next.
  const checked = days.findLast(({ probability }) => probability !== null);
  const balance = checked ? { day: checked.day, probability: checked.probability! } : null;
  const metrics = frozen.metrics.map((entry) => ({
    key: entry.key,
    role: entry.role,
    ...named(entry),
    confidence: 1 - chanceOf(run, entry),
    ...(entry.addedAt ? { addedAt: entry.addedAt } : {}),
    ...(entry.endedAt ? { endedAt: entry.endedAt } : {}),
    variants: compare(run, entry, totals),
  }));

  const judged = metrics.find(({ role }) => role === 'primary')!.variants;
  const { direction, smallest } = definition.primary;
  const maturing = run.finishedAt === null;
  const left = daysLeft(state, nowMs, variants.reduce((sum, { waiting }) => sum + waiting, 0));
  const verdicts = othersOf(frozen).map((key): VariantVerdict => {
    const { difference, relative } = judged.find((one) => one.variant === key)!;
    const verdict = verdictOf({ balance: balance?.probability ?? null, interval: difference, control: judged.find((one) => one.variant === control)!.value ?? 0, smallest, direction, maturing });
    const own = variants.find((one) => one.key === key)!;
    const sentence = sentenceOf({
      verdict,
      unit,
      variant: key,
      control,
      metric: named(primary),
      smallest,
      interval: difference && { ...difference, relative },
      matured: own.matured,
      planned: own.planned,
      window: definition.window,
      daysLeft: left,
      received: variants.map((one) => ({ key: one.key, units: one.enrolled, weight: one.weight })),
      harmed: metrics.filter((metric) => metric.variants.some((one) => one.variant === key && one.harmed)).map(({ metric, funnelName }) => ({ metric, ...(funnelName ? { funnelName } : {}) })),
      underAWeek: Math.min(nowMs, run.endedAt?.getTime() ?? Infinity) - run.startedAt.getTime() < 7 * DAY_MS,
      enrolling: run.endedAt === null,
      over: !maturing,
    });
    // B.6: a verdict once given is not taken back without a word.
    const before = verdict === 'untrusted' ? undefined : said.findLast((one) => one.variant === key && (one.verdict === 'better' || one.verdict === 'worse') && one.verdict !== verdict);
    return { variant: key, verdict, sentence, cautions: before ? [`It said ${before.verdict === 'better' ? 'Better' : 'Worse'} on ${longDate(before.day)}.`] : [] };
  });
  const isUntrusted = balance !== null && balance.probability < BALANCE_THRESHOLD;
  // The units received are the same whoever is asked about. Of several, a sentence does not always name its variant.
  const sentence = isUntrusted || verdicts.length === 1 ? verdicts[0]!.sentence : verdicts.map((one) => `\`${one.variant}\`: ${one.sentence}`).join(' ');
  return { sentence, verdicts, variants, balance, metrics, isUntrusted };
}

/** Of several runs at once, for the lists. */
export async function verdictsOf(ctx: Pick<AppContext, 'db'>, runs: RunRow[], nowMs: number): Promise<Map<number, VariantVerdict[]>> {
  return new Map([...(await readStates(ctx.db, runs))].map(([id, state]) => [id, judgementOf(state, nowMs).verdicts]));
}

// --- What the pass says (EX-040, EX-070) -------------------------------------------------------------

/** What a pass read is no longer so, or somebody is changing it: the next one, within a minute, does it. */
export class RunChanged extends Error {}

/**
 * After a pass has written the figures and the day of a run, in the same transaction: the balance of the day if nobody made it yet, then
 * what is new to announce. And after what finishes a run without a pass (EX-025), which none comes after. The run is read again and held, so that of two passes the second finds what the first has said.
 */
export async function judge(tx: Db, { id }: Pick<RunRow, 'id'>, nowMs: number): Promise<void> {
  const [run] = await tx.select().from(r).where(eq(r.id, id)).for('update');
  if (!run) return;
  const state = (await readStates(tx, [run])).get(id)!;
  const today = localDay(nowMs, state.timezone);
  const rows = state.days.filter(({ day }) => day === today);
  if (rows.length > 0 && rows.every(({ probability }) => probability === null)) {
    const { variants } = run.frozen;
    const check = balanceCheck(variants.map(({ key }) => rows.find(({ variant }) => variant === key)?.enrolled ?? 0), variants.map(({ weight }) => weight));
    if (check) {
      await tx.update(d).set({ probability: check.probability }).where(and(eq(d.runId, id), eq(d.day, today)));
      for (const row of rows) row.probability = check.probability;
    }
  }

  const { verdicts, metrics, isUntrusted } = judgementOf(state, nowMs);
  const told = await tx.select({ kind: a.kind, details: a.details }).from(a).where(and(eq(a.runId, id), inArray(a.kind, ['untrusted', 'guardrail_harmed'])));
  const news: { kind: 'verdict' | 'untrusted' | 'guardrail_harmed'; details: Record<string, unknown> }[] = [];
  if (isUntrusted) {
    // Nothing else is said of data that is not to be read.
    if (!told.some(({ kind }) => kind === 'untrusted')) news.push({ kind: 'untrusted', details: { day: today } });
  } else {
    for (const { variant, verdict } of verdicts) {
      if (verdict === null || verdict === 'tooEarly' || state.said.findLast((one) => one.variant === variant)?.verdict === verdict) continue;
      // Each is kept (B.6), and the first of the run alone is announced.
      const again = state.said.length > 0 || news.length > 0;
      // And none of a run that is decided, where there is nothing more to decide.
      news.push({ kind: 'verdict', details: { variant, verdict, day: today, ...(again ? { again } : {}), ...(run.decision ? { decided: true } : {}) } });
    }
    for (const { key, variants } of metrics) {
      const harmed = variants.find((one) => one.harmed);
      if (harmed && !told.some(({ kind, details }) => kind === 'guardrail_harmed' && details.metric === key)) news.push({ kind: 'guardrail_harmed', details: { metric: key, variant: harmed.variant, day: today } });
    }
  }
  if (news.length === 0) return;
  // An activity holds its experiment, which everybody else takes before its run. Whoever has it now is not waited for: the pass is made anew.
  const [free] = await tx.select({ id: analyticsExperiments.id }).from(analyticsExperiments).where(eq(analyticsExperiments.id, run.experimentId)).for('key share', { skipLocked: true });
  if (!free) throw new RunChanged();
  for (const { kind, details } of news) await recordExperimentActivity(tx, { experimentId: run.experimentId, runId: id }, kind, details);
}
