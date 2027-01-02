import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { type ChartMark, type ExperimentGroup, type ExperimentResults, type ExperimentSummary, type GroupValue } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import {
  analyticsDatabases,
  analyticsExperimentActivity,
  analyticsExperimentFigures as f,
  analyticsExperimentInterruptions,
  analyticsExperimentRuns,
  analyticsExperiments,
  type AnalyticsDatabaseRow,
  type ConfigDatabaseRow,
  type RunRow,
} from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { listAccessibleAnalyticsDatabaseIds, type Principal } from '../access.js';
import { localDay } from '../analytics-derive.js';
import type { QuerySettings } from '../../db/clickhouse.js';
import { besideTheSlots, type ReadStore } from '../analytics-query.js';
import { causesOf, doubtsOf, lateCalls, orNothing } from './causes.js';
import { experimentRow, presentRun, runsQuery, stateConflict, summariesOf } from './experiments.js';
import { addUp, compare, judgementOf, meanOf, plannedOf, readStates, type Figures, type Judgement, type RunState } from './judge.js';
import { OTHER_VALUES } from './pass.js';

/** What the page and the tools read of a run (Experiments 6.6, 9.2): PostgreSQL alone, so that it answers while the event store is away. */

/** EX-074. */
const REFRESH_MS = 5 * 60_000;
/** Section 9.3. */
const GROUPS_SHOWN = 10;
/** Past so many the marks would hide the chart. */
const VERSIONS_SHOWN = 50;
const GROUPS_NOTE = 'Differences between groups are often chance.';
/** What the event store adds is not worth a wait, and the page has 300 ms in all (section 9.4). */
const STORE_WAIT_MS = 200;

/** `by`: also by group (EX-058). */
export async function experimentResults(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, id: string, { run: number, by }: { run?: number | undefined; by?: ExperimentGroup | undefined } = {}): Promise<ExperimentResults> {
  await experimentRow(ctx.db, database, id);
  const r = analyticsExperimentRuns;
  const [found] = await runsQuery(ctx.db).where(and(eq(r.experimentId, id), number === undefined ? undefined : eq(r.number, number))).orderBy(desc(r.number)).limit(1);
  if (!found) throw number === undefined ? stateConflict('This experiment has not run yet, so it has no result.') : apiError('experiment_not_found', `This experiment has no run ${number}.`);
  const { run } = found;
  const state = (await readStates(ctx.db, [run])).get(run.id)!;
  const judged = judgementOf(state, ctx.now());

  const interruptions = await ctx.db.select().from(analyticsExperimentInterruptions).where(eq(analyticsExperimentInterruptions.runId, run.id)).orderBy(asc(analyticsExperimentInterruptions.fromAt));
  const publications = await publicationsOf(ctx, state);
  const days = daysOf(state);
  const primary = run.frozen.metrics.find(({ role }) => role === 'primary')!;
  const { versions, late } = await fromEvents(ctx, principal, state, judged.isUntrusted && run.frozen.salt === null);
  const causes = judged.isUntrusted ? causesOf(state, judged, await segmentsOf(ctx, run, ['platform', 'appVersion'], [primary.key]), late) : [];
  return {
    sentence: judged.sentence,
    cautions: [...causes, ...doubtsOf(state, judged, interruptions, publications.some((mark) => mark.kind === 'publication' && mark.effect === 'values'))],
    verdicts: judged.verdicts,
    run: presentRun(found),
    key: run.frozen.key,
    control: run.frozen.control,
    definition: run.frozen.definition,
    variants: judged.variants,
    balance: judged.balance,
    interruptions: interruptions.map(({ fromAt, toAt, reason }) => ({ from: fromAt.toISOString(), to: toAt.toISOString(), reason })),
    metrics: judged.metrics,
    chart: {
      days,
      enrolledOn: (await groupsOf(ctx, run, 'enrolledOn', judged, [primary.key]))
        .toSorted((a, b) => (a.value < b.value ? -1 : 1))
        .map(({ value, metrics }) => ({ day: value, variants: metrics[0]!.variants })),
      marks: [...publications, ...versions, ...plannedOn(run, days)].toSorted((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    },
    groups: by ? { by, note: GROUPS_NOTE, values: largest(await groupsOf(ctx, run, by, judged)) } : null,
    computedAt: run.readAt?.toISOString() ?? null,
  };
}

// --- The chart (EX-057) ------------------------------------------------------------------------------

/** The figures of the primary metric up to the end of each day that added some, compared as they were that day. */
export function daysOf({ run, figures }: RunState): ExperimentResults['chart']['days'] {
  const primary = run.frozen.metrics.find(({ role }) => role === 'primary')!;
  const rows = figures.filter(({ metric }) => metric === primary.key);
  const totals = new Map<string, Figures>();
  return [...new Set(rows.map(({ day }) => day))].map((day) => {
    addUp(rows.filter((row) => row.day === day), totals);
    return { day, variants: compare(run, primary, totals).map(({ variant, units, difference, relative }) => ({ variant, units, difference, relative })) };
  });
}

/** The first day on which every variant had its share of the planned size. */
function plannedOn(run: RunRow, days: ExperimentResults['chart']['days']): ChartMark[] {
  if (run.plannedUnits === null) return [];
  const day = days.find(({ variants }) => variants.every(({ variant, units }) => units >= plannedOf(run, variant)!))?.day;
  return day ? [{ kind: 'planned', day }] : [];
}

/** The versions of the config that touched the split while the run followed somebody. */
async function publicationsOf(ctx: AppContext, { run, timezone }: RunState): Promise<ChartMark[]> {
  const a = analyticsExperimentActivity;
  const rows = await ctx.db
    .select({ kind: a.kind, details: a.details, at: a.createdAt })
    .from(a)
    .where(and(eq(a.runId, run.id), inArray(a.kind, ['source_changed', 'cut_off', 'ended'])))
    .orderBy(asc(a.id));
  return rows.flatMap(({ kind, details, at }): ChartMark[] => {
    const version = typeof details.version === 'number' ? details.version : null;
    if (kind === 'source_changed') return [{ kind: 'publication', day: localDay(at.getTime(), timezone), version, effect: details.change === 'values' ? 'values' : 'population' }];
    // Ended by hand, by its duration or by an event, it is no publication.
    const isOne = kind === 'ended' ? ['split_changed', 'config_unpublished', 'config_deleted'].includes(String(details.reason)) : details.event === undefined;
    return isOne ? [{ kind: 'publication', day: localDay((kind === 'ended' ? run.endedAt! : at).getTime(), timezone), version, effect: 'ends' }] : [];
  });
}

/**
 * All that the event store alone knows, asked at once and in one turn beside the slots, since a reader has one at a time. Of what it does
 * not say in time there is nothing, and the rest is there.
 */
async function fromEvents(ctx: AppContext, principal: Principal, state: RunState, isLateAsked: boolean): Promise<{ versions: ChartMark[]; late: number | null }> {
  const answers = await orNothing(
    besideTheSlots(state.run.analyticsDatabaseId)(
      ctx,
      principal,
      'query',
      (store, settings) => Promise.all([orNothing(versionsOf(store, settings, state, ctx.now())), isLateAsked ? orNothing(lateCalls(ctx, store, settings, state)) : null]),
      AbortSignal.timeout(STORE_WAIT_MS),
    ),
  );
  return { versions: answers?.[0] ?? [], late: answers?.[1] ?? null };
}

/** The app versions first seen during the run (UX Analytics AN-142). */
async function versionsOf(store: ReadStore, settings: QuerySettings, { run, timezone }: RunState, nowMs: number): Promise<ChartMark[]> {
  const rows = await store.query<{ version: string; day: string }>(
    `SELECT app_version AS version, toString(min(first)) AS day FROM version_first WHERE database_key = {key:UInt32} AND app_version != ''
     GROUP BY app_version HAVING min(first) BETWEEN {from:Date} AND {to:Date} ORDER BY min(first), app_version LIMIT {limit:UInt32}`,
    { key: run.databaseKey, from: localDay(run.startedAt.getTime(), timezone), to: localDay(run.finishedAt?.getTime() ?? nowMs, timezone), limit: VERSIONS_SHOWN },
    settings,
  );
  return rows.map(({ version, day }) => ({ kind: 'appVersion', day, version }));
}

// --- By group (EX-058) ---------------------------------------------------------------------------------

type Segment = (typeof f.$inferSelect)['segment'];

async function segmentsOf(ctx: AppContext, run: RunRow, segments: Segment[], metrics: string[]) {
  const total = (column: typeof f.units | typeof f.sum | typeof f.squares | typeof f.rawSum | typeof f.capped) => sql<number>`sum(${column})::float8`;
  return ctx.db
    .select({ metric: f.metric, variant: f.variant, segment: f.segment, value: f.value, units: total(f.units), sum: total(f.sum), squares: total(f.squares), raw: total(f.rawSum), capped: total(f.capped) })
    .from(f)
    // The whole of the key before the day, so that no other segment is read.
    .where(and(eq(f.runId, run.id), inArray(f.metric, metrics), inArray(f.variant, run.frozen.variants.map(({ key }) => key)), inArray(f.segment, segments)))
    .groupBy(f.metric, f.variant, f.segment, f.value)
    .orderBy(asc(f.segment), asc(f.value), asc(f.variant));
}

type GroupValues = NonNullable<ExperimentResults['groups']>['values'];

/** The values of each group, without a range or a verdict, and none for a variant that has none for everybody (EX-055). */
async function groupsOf(ctx: AppContext, run: RunRow, by: Segment, { metrics }: Judgement, keys = metrics.map(({ key }) => key)): Promise<GroupValues> {
  const rows = await segmentsOf(ctx, run, [by], keys);
  const shown = new Set(metrics.flatMap(({ key, variants }) => variants.filter(({ value }) => value !== null).map(({ variant }) => `${key}\n${variant}`)));
  const held = new Map(rows.map((row) => [`${row.value}\n${row.metric}\n${row.variant}`, row]));
  return [...new Set(rows.map(({ value }) => value))].map((value) => ({
    value,
    metrics: keys.map((key) => ({
      key,
      variants: run.frozen.variants.map(({ key: variant }): GroupValue => {
        const row = held.get(`${value}\n${key}\n${variant}`);
        return { variant, units: row?.units ?? 0, value: row?.units && shown.has(`${key}\n${variant}`) ? meanOf(row) : null };
      }),
    })),
  }));
}

/** The ten with the most units, then the others together. */
function largest(groups: GroupValues): GroupValues {
  const size = ({ metrics }: GroupValues[number]) => Math.max(...metrics.map(({ variants }) => variants.reduce((sum, { units }) => sum + units, 0)));
  const named = groups.filter(({ value }) => value !== OTHER_VALUES).toSorted((a, b) => size(b) - size(a) || (a.value < b.value ? -1 : 1));
  const rest = [...named.slice(GROUPS_SHOWN), ...groups.filter(({ value }) => value === OTHER_VALUES)];
  if (rest.length === 0) return named;
  const together: GroupValues[number] = {
    value: OTHER_VALUES,
    metrics: rest[0]!.metrics.map(({ key, variants }, m) => ({
      key,
      variants: variants.map(({ variant }, v) => {
        const all = rest.map(({ metrics }) => metrics[m]!.variants[v]!).filter(({ value }) => value !== null);
        const units = rest.reduce((sum, { metrics }) => sum + metrics[m]!.variants[v]!.units, 0);
        return { variant, units, value: all.length > 0 ? all.reduce((sum, one) => sum + one.value! * one.units, 0) / units : null };
      }),
    })),
  };
  return [...named.slice(0, GROUPS_SHOWN), together];
}

// --- Sooner than the hour (EX-074) ------------------------------------------------------------------------

/** `asked`: the next pass, within a minute, computes them. False: they are less than five minutes old, or asked for already, or final. */
export async function refreshResults(ctx: AppContext, database: AnalyticsDatabaseRow, id: string): Promise<{ asked: boolean; computedAt: string | null }> {
  await experimentRow(ctx.db, database, id);
  const r = analyticsExperimentRuns;
  const now = new Date(ctx.now());
  const old = new Date(now.getTime() - REFRESH_MS);
  const [latest] = await ctx.db.select({ readAt: r.readAt, finishedAt: r.finishedAt }).from(r).where(eq(r.experimentId, id)).orderBy(desc(r.number)).limit(1);
  const isOld = latest !== undefined && latest.finishedAt === null && (latest.readAt === null || latest.readAt < old);
  const asked = isOld
    ? await ctx.db
        .update(analyticsExperiments)
        .set({ refreshAskedAt: now })
        .where(and(eq(analyticsExperiments.id, id), or(isNull(analyticsExperiments.refreshAskedAt), lt(analyticsExperiments.refreshAskedAt, old))))
        .returning({ id: analyticsExperiments.id })
    : [];
  return { asked: asked.length > 0, computedAt: latest?.readAt?.toISOString() ?? null };
}

// --- For the pages of Remote Config (section 7) --------------------------------------------------------------

export type ConfigExperiment = ExperimentSummary & { analyticsDatabaseId: string; analyticsDatabaseName: string };

/** The experiments that read a split of this config database, those the caller may read: who runs first, then the newest. */
export async function configExperiments(ctx: AppContext, config: ConfigDatabaseRow, principal: Principal): Promise<ConfigExperiment[]> {
  const readable = await listAccessibleAnalyticsDatabaseIds(ctx.db, principal);
  if (readable.length === 0) return [];
  const e = analyticsExperiments;
  const rows = await ctx.db
    .select({ row: e, name: analyticsDatabases.name })
    .from(e)
    .innerJoin(analyticsDatabases, eq(analyticsDatabases.id, e.analyticsDatabaseId))
    .where(and(inArray(e.analyticsDatabaseId, readable), eq(e.archived, false), sql`${e.definition} #>> '{source,configDatabase}' = ${config.id}`))
    .orderBy(sql`${e.state} = 'running' desc`, desc(e.createdAt), desc(e.id))
    // ponytail: no second page. A config database holds 100 conditions or so, and its page shows the latest of each.
    .limit(200);
  const summaries = await summariesOf(ctx, rows.map(({ row }) => row));
  return summaries.map((summary, at) => ({ ...summary, analyticsDatabaseId: rows[at]!.row.analyticsDatabaseId, analyticsDatabaseName: rows[at]!.name }));
}
