import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  canonicalJson,
  EXPERIMENT_LIMITS,
  metricKey,
  newId,
  type ConfigSplitCondition,
  type ConfigTemplate,
  type DecisionFigures,
  type ExperimentDefinition,
  type ExperimentDetail,
  type ExperimentMetric,
  type ExperimentRunSummary,
  type ExperimentState,
  type ExperimentSummary,
  type FrozenRun,
  type UnmeasuredSplit,
} from '@inlet/shared';
import { STANDARD_EVENTS, TEST_EVENT_NAME } from '@inlet/shared/analytics-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import {
  analyticsDatabases,
  analyticsEventNames,
  analyticsExperimentFigures,
  analyticsExperimentRuns,
  analyticsExperiments,
  analyticsFunnels,
  configDrafts,
  projectCredentials,
  users,
  type AnalyticsDatabaseRow,
  type ConfigDatabaseRow,
  type ExperimentRow,
  type RunRow,
} from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { analyticsDatabaseNotFound, listAccessibleConfigDatabaseIds, requireConfigDatabase, type Principal } from '../access.js';
import { compileFilters, ReadSkip, resolveEventNames, SqlParams } from '../analytics-query.js';
import { actorOf, publishedVersion } from '../config-databases.js';
import { namedActor, recordExperimentActivity } from './activity.js';
import { verdictsOf } from './judge.js';

/**
 * Experiments (Experiments PRD 6.1, 6.3, 7): what is asked, kept in PostgreSQL. Their runs are `runs.ts`, and what a change of their
 * split or of an event does to one is `source.ts`.
 *
 * Locks, always in this order: the analytics database, shared, for who adds an experiment or a run to it; the draft of the config database,
 * which a publication holds too; the catalog of the analytics database, which ingest, a deletion and a block of an event hold, and under
 * which two starts and two creations follow one another; the experiment; its run.
 */

type Path = (string | number)[];
type Issue = { path: Path; code?: string; message: string };

/** `experiment_invalid`, each problem with its path (7.2). */
export function experimentInvalid(issues: readonly Issue[]): ApiError {
  const details = issues.map(({ path, code = 'custom', message }) => ({ path: path.map(String).join('.'), code, message }));
  const [first] = details;
  return apiError('experiment_invalid', first!.path ? `${first!.path}: ${first!.message}` : first!.message, details);
}

export const stateConflict = (message: string, paths: readonly string[] = []): ApiError =>
  apiError('experiment_state_conflict', message, paths.map((path) => ({ path, code: 'experiment_state_conflict', message: 'Fixed while a run goes on.' })));

const notFound = () => apiError('experiment_not_found', 'No experiment of that ID exists in this analytics database.');

const ofDatabase = (database: AnalyticsDatabaseRow, id: string) => and(eq(analyticsExperiments.id, id), eq(analyticsExperiments.analyticsDatabaseId, database.id));

export async function experimentRow(db: Db, database: AnalyticsDatabaseRow, id: string): Promise<ExperimentRow> {
  const [row] = await db.select().from(analyticsExperiments).where(ofDatabase(database, id));
  if (!row) throw notFound();
  return row;
}

export async function lockExperiment(tx: Db, database: AnalyticsDatabaseRow, id: string): Promise<ExperimentRow> {
  const [row] = await tx.select().from(analyticsExperiments).where(ofDatabase(database, id)).for('update');
  if (!row) throw notFound();
  return row;
}

export async function lockLatestRun(tx: Db, experimentId: string): Promise<RunRow | undefined> {
  const [run] = await tx.select().from(analyticsExperimentRuns).where(eq(analyticsExperimentRuns.experimentId, experimentId)).orderBy(desc(analyticsExperimentRuns.number)).limit(1).for('update');
  return run;
}

/** The analytics database stays until the transaction ends: its deletion takes its row, then its experiments, as the order above asks. */
export async function holdDatabase(tx: Db, database: AnalyticsDatabaseRow): Promise<void> {
  const [row] = await tx.select({ id: analyticsDatabases.id }).from(analyticsDatabases).where(eq(analyticsDatabases.id, database.id)).for('key share');
  if (!row) throw analyticsDatabaseNotFound();
}

/** Ingest's lock of the catalog: an event that a start reads is neither deleted nor blocked before the run is there to be told. */
export const lockCatalog = (tx: Db, databaseKey: number) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('inlet.analytics_catalog'), ${databaseKey})`);

// --- The split (EX-010) --------------------------------------------------------------------------

export type ActiveSplit = { version: number; template: ConfigTemplate; split: ConfigSplitCondition };

/** The split as the active version has it. Null: nothing is published, or not this split. */
export async function activeSplit(db: Db, configDatabaseId: string, conditionId: string): Promise<ActiveSplit | null> {
  const row = await publishedVersion(db, configDatabaseId);
  const split = splitOf(row?.template, conditionId);
  return split ? { ...row!, split } : null;
}

const splitOf = (template: ConfigTemplate | undefined, conditionId: string) => template?.conditions.find((condition): condition is ConfigSplitCondition => condition.id === conditionId && condition.kind === 'split');

/** The split as the draft has it. */
export async function draftedSplit(db: Db, configDatabaseId: string, conditionId: string): Promise<Omit<ActiveSplit, 'version'> | null> {
  const [draft] = await db.select({ template: configDrafts.template }).from(configDrafts).where(eq(configDrafts.configDatabaseId, configDatabaseId));
  const split = splitOf(draft?.template, conditionId);
  return split ? { template: draft!.template, split } : null;
}

/** What a split does not allow of the definition that reads it. */
export const splitIssues = (definition: ExperimentDefinition, { split }: Pick<ActiveSplit, 'split'>): Issue[] => [
  ...(split.variants.some(({ key }) => key === definition.control) ? [] : [{ path: ['control'], message: `The control is one of the variants: ${split.variants.map(({ key }) => key).join(', ')}.` }]),
  ...(split.unit === definition.unit ? [] : [{ path: ['unit'], message: `The split assigns by ${split.unit}, and the experiment counts the same.` }]),
];

/** EX-010: the same, with what no run can be made of. */
export function runnableIssues(definition: ExperimentDefinition, { split }: Pick<ActiveSplit, 'split'>): Issue[] {
  const count = split.variants.length;
  const unheld = split.variants.filter(({ weight }) => weight === 0).map(({ key }) => key);
  const message =
    count < EXPERIMENT_LIMITS.variantsMin || count > EXPERIMENT_LIMITS.variantsMax
      ? `An experiment compares ${EXPERIMENT_LIMITS.variantsMin} to ${EXPERIMENT_LIMITS.variantsMax} variants, and this split has ${count}.`
      : unheld.length > 0
        ? `Nobody would receive ${unheld.join(', ')}, whose weight is 0.`
        : null;
  return [...(message ? [{ path: ['source'], message }] : []), ...splitIssues(definition, { split })];
}

/** The config database, when it is of the project and the principal may read it. */
export async function readableConfig(db: Db, principal: Principal, database: AnalyticsDatabaseRow, id: string): Promise<ConfigDatabaseRow | null> {
  try {
    const { database: config } = await requireConfigDatabase(db, principal, id, 'viewer');
    return config.projectId === database.projectId ? config : null;
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

// --- The metrics (EX-020, EX-021, EX-025) ----------------------------------------------------------

type Placed = { path: Path; role: FrozenRun['metrics'][number]['role']; metric: ExperimentMetric };

export const metricsOf = (definition: ExperimentDefinition): Placed[] => [
  { path: ['primary'], role: 'primary', metric: definition.primary },
  ...definition.guardrails.map((metric, at): Placed => ({ path: ['guardrails', at], role: 'guardrail', metric })),
  ...definition.secondary.map((metric, at): Placed => ({ path: ['secondary', at], role: 'secondary', metric })),
];

const NO_SKIP = new ReadSkip({ erasures: [], deletedNameIds: [] });

/** What the schema cannot see in a filter, such as an installation ID that is no UUID. */
function filterIssues(filters: ExperimentDefinition['filters'], databaseKey: number, path: string): Issue[] {
  try {
    compileFilters(filters, new SqlParams(), { databaseKey, skip: NO_SKIP }, path);
    return [];
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return (error.details ?? []).map((detail) => ({ path: [detail.path ?? path], code: detail.code, message: detail.message }));
  }
}

/** Each metric with what it reads, the funnel as it is now. Without event IDs, which a start alone needs. */
export async function resolveMetrics(db: Db, database: AnalyticsDatabaseRow, unit: ExperimentDefinition['unit'], placed: Placed[]) {
  const funnelIds = placed.flatMap(({ metric }) => (metric.kind === 'funnel' ? [metric.funnelId] : []));
  const rows = funnelIds.length === 0 ? [] : await db.select().from(analyticsFunnels).where(and(eq(analyticsFunnels.analyticsDatabaseId, database.id), inArray(analyticsFunnels.id, funnelIds)));
  const issues: Issue[] = [];
  const metrics = placed.map(({ path, role, metric }) => {
    if (metric.kind === 'crashFree') return { path, role, metric, names: ['session_crashed', 'app_started'] };
    if (metric.kind !== 'funnel') {
      issues.push(...filterIssues(metric.filters, database.key, [...path, 'filters'].join('.')));
      return { path: [...path, 'event'], role, metric, names: [metric.event] };
    }
    const at = [...path, 'funnelId'];
    const saved = rows.find(({ id }) => id === metric.funnelId);
    const message = !saved
      ? 'No funnel of that ID exists in this analytics database.'
      : saved.definition.mode !== 'closed'
        ? 'An experiment measures a closed funnel, and this one is open.'
        : saved.definition.unit !== unit
          ? `This funnel counts by ${saved.definition.unit}, and the experiment by ${unit}.`
          : saved.definition.steps[0]!.event === 'app_installed'
            ? 'This funnel begins with app_installed, which nearly always comes before the variant.'
            : null;
    if (message) issues.push({ path: at, message });
    return { path: at, role, metric, names: saved?.definition.steps.map(({ event }) => event) ?? [], funnel: saved?.definition, funnelName: saved?.name };
  });
  return { metrics, issues };
}

const HOUR_MS = 3_600_000;

/**
 * The IDs of the events a run reads, under the lock of the catalog. A name that nobody has sent yet (EX-032) gets its row here, which its
 * first event takes. It has a slot under the event-name limit (UX Analytics AN-021) like any other.
 */
async function eventIds(ctx: AppContext, tx: Db, database: AnalyticsDatabaseRow, wanted: { path: Path; names: string[] }[]): Promise<Map<string, number>> {
  const found = await resolveEventNames(tx, database.key, wanted.flatMap(({ names }) => names));
  const ids = new Map<string, number>();
  const taken = new Map<string, Path>();
  const issues: Issue[] = [];
  for (const { path, names } of wanted) {
    for (const name of names) {
      const status = found.get(name)!;
      if (status.status === 'current' && !status.blocked) ids.set(name, status.id);
      else if (status.status === 'current') issues.push({ path, message: `"${name}" is blocked, so it would not be counted.` });
      else if (!taken.has(name)) taken.set(name, path);
    }
  }
  if (taken.size > 0) {
    const limit = ctx.env.limits.analyticsEventNamesMax;
    const held = await tx.$count(analyticsEventNames, and(eq(analyticsEventNames.databaseKey, database.key), ne(analyticsEventNames.name, TEST_EVENT_NAME)));
    // AN-025: the test event takes no slot.
    for (const [name, path] of [...taken].filter(([name]) => name !== TEST_EVENT_NAME).slice(Math.max(0, limit - held))) {
      issues.push({ path, message: `"${name}" has not been received yet, and there is no room for it: this analytics database holds ${limit.toLocaleString('en-US')} event names, the most it can. Correct the name, or delete an event that is no longer sent.` });
    }
  }
  if (issues.length > 0) throw experimentInvalid(issues);
  if (taken.size > 0) {
    // An hour old, so that ingest does not take it off the new names it allows in an hour.
    const firstSeenAt = new Date(Date.now() - HOUR_MS);
    const rows = await tx
      .insert(analyticsEventNames)
      .values([...taken.keys()].map((name) => ({ databaseKey: database.key, name, standard: Object.hasOwn(STANDARD_EVENTS, name), firstSeenAt })))
      .returning({ id: analyticsEventNames.id, name: analyticsEventNames.name });
    for (const { id, name } of rows) ids.set(name, Number(id));
  }
  return ids;
}

/** EX-025: what a run reads from now on, whatever becomes of the funnels. The caller holds the lock of the catalog. */
export async function freezeMetrics(ctx: AppContext, tx: Db, database: AnalyticsDatabaseRow, definition: ExperimentDefinition, placed: Placed[]): Promise<Pick<FrozenRun, 'metrics' | 'activation'>> {
  const { metrics, issues } = await resolveMetrics(tx, database, definition.unit, placed);
  if (issues.length > 0) throw experimentInvalid(issues);
  const activation = definition.activation?.event;
  const ids = await eventIds(ctx, tx, database, [...(activation ? [{ path: ['activation', 'event'], names: [activation] }] : []), ...metrics]);
  return {
    activation: activation ? { name: activation, id: ids.get(activation)! } : null,
    metrics: metrics.map(({ role, metric, names, funnel, funnelName }) => ({
      key: metricKey(metric, funnel),
      role,
      metric,
      events: [...new Set(names)].map((name) => ({ name, id: ids.get(name)! })),
      ...(funnel ? { funnel, funnelName } : {}),
    })),
  };
}

// --- Writing ---------------------------------------------------------------------------------------

/** A definition against what it names. Of an edit, only what it changes: a funnel that is gone does not stop a new name. `held`: an experiment reads its source already. */
export async function checkDefinition(tx: Db, database: AnalyticsDatabaseRow, principal: Principal, definition: ExperimentDefinition, before: ExperimentDefinition | null, held = false): Promise<void> {
  const same = (...fields: (keyof ExperimentDefinition)[]) => before !== null && fields.every((field) => canonicalJson(before[field]) === canonicalJson(definition[field]));
  const { source } = definition;
  const issues: Issue[] = [];
  if (source.kind === 'split' && !same('source', 'control', 'unit')) {
    if (!same('source') && !held && !(await readableConfig(tx, principal, database, source.configDatabase))) {
      throw experimentInvalid([{ path: ['source', 'configDatabase'], message: 'No config database of this project that you can read has this ID.' }]);
    }
    const active = await activeSplit(tx, source.configDatabase, source.condition);
    if (active) issues.push(...splitIssues(definition, active));
    else if (!same('source') && !(await draftedSplit(tx, source.configDatabase, source.condition))) {
      issues.push({ path: ['source', 'condition'], message: 'Neither the draft nor the published version of this config database has a split of that ID.' });
    }
  }
  issues.push(...filterIssues(definition.filters, database.key, 'filters'));
  const known = new Set(same('unit') ? metricsOf(before!).map(({ metric }) => metricKey(metric)) : []);
  issues.push(...(await resolveMetrics(tx, database, definition.unit, metricsOf(definition).filter(({ metric }) => !known.has(metricKey(metric))))).issues);
  if (issues.length > 0) throw experimentInvalid(issues);
}

/** EX-001, EX-004. */
export async function createExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, definition: ExperimentDefinition): Promise<ExperimentDetail> {
  const id = newId('analyticsExperiment');
  await ctx.db.transaction(async (tx) => {
    await holdDatabase(tx, database);
    await lockCatalog(tx, database.key);
    const limit = ctx.env.limits.analyticsExperimentsMax;
    if ((await tx.$count(analyticsExperiments, eq(analyticsExperiments.analyticsDatabaseId, database.id))) >= limit) {
      throw apiError('experiment_limit_reached', `This analytics database holds ${limit.toLocaleString('en-US')} experiments, the most it can. Delete one, or ask the operator to raise INLET_ANALYTICS_EXPERIMENTS_MAX.`);
    }
    await checkDefinition(tx, database, principal, definition, null);
    await tx.insert(analyticsExperiments).values({ id, analyticsDatabaseId: database.id, name: definition.name, definition, createdBy: actorOf(principal).userId });
    await recordExperimentActivity(tx, { experimentId: id, runId: null }, 'created', {}, principal);
  });
  return getExperiment(ctx, database, principal, id);
}

/** EX-003: what stays editable while a run goes on. */
const EDITABLE: readonly string[] = ['name', 'hypothesis', 'secondary'];

/** EX-002, EX-003: the whole definition, over the revision it was read at, or the mark that hides it from the list, or both. */
export async function updateExperiment(
  ctx: AppContext,
  database: AnalyticsDatabaseRow,
  principal: Principal,
  id: string,
  body: { revision?: number | undefined; definition?: ExperimentDefinition | undefined; archived?: boolean | undefined },
): Promise<ExperimentDetail> {
  await ctx.db.transaction(async (tx) => {
    await lockCatalog(tx, database.key);
    const row = await lockExperiment(tx, database, id);
    const isRunning = row.state === 'running';
    const experiment = eq(analyticsExperiments.id, id);
    if (body.archived !== undefined && body.archived !== row.archived) {
      if (isRunning) throw stateConflict('An experiment that runs cannot be archived. End it first.');
      await tx.update(analyticsExperiments).set({ archived: body.archived, updatedAt: new Date() }).where(experiment);
      await recordExperimentActivity(tx, { experimentId: id, runId: null }, body.archived ? 'archived' : 'unarchived', {}, principal);
    }
    const { definition } = body;
    if (!definition) return;
    if (body.revision !== row.revision) throw staleRevision(row);
    const before = row.definition;
    const fields = [...new Set([...Object.keys(before), ...Object.keys(definition)])].filter((field) => canonicalJson(before[field as keyof ExperimentDefinition]) !== canonicalJson(definition[field as keyof ExperimentDefinition]));
    if (fields.length === 0) return;
    const fixed = isRunning ? fields.filter((field) => !EDITABLE.includes(field)) : [];
    if (fixed.length > 0) {
      throw stateConflict(`While a run goes on, ${fixed.join(', ')} cannot change: a rule chosen after seeing the data finds what it looks for. End this run, and start a new one.`, fixed);
    }
    await checkDefinition(tx, database, principal, definition, before);
    const run = isRunning ? await lockLatestRun(tx, id) : undefined;
    if (run && fields.includes('secondary')) await changeSecondary(ctx, tx, database, run, before, definition, new Date(ctx.now()).toISOString());
    await tx.update(analyticsExperiments).set({ name: definition.name, definition, revision: row.revision + 1, updatedAt: new Date() }).where(experiment);
    await recordExperimentActivity(tx, { experimentId: id, runId: run?.id ?? null }, 'changed', { fields }, principal);
  });
  return getExperiment(ctx, database, principal, id);
}

export const staleRevision = (row: ExperimentRow) => stateConflict(`This experiment has changed since you read it: it is now at revision ${row.revision}. Read it again.`);

/**
 * EX-003: a secondary metric added during a run is measured on the units that mature afterwards. One that is taken out ends and keeps its
 * figures, and goes on adding to them if it is put back: whoever matured between the two is missing alike in every variant. Without
 * figures it leaves the run, which holds so many metrics at most, since each pass and each page reads them all.
 */
async function changeSecondary(ctx: AppContext, tx: Db, database: AnalyticsDatabaseRow, run: RunRow, before: ExperimentDefinition, definition: ExperimentDefinition, now: string): Promise<void> {
  const had = new Set(before.secondary.map((metric) => metricKey(metric)));
  const has = new Map(definition.secondary.map((metric) => [metricKey(metric), metric]));
  const { metrics: added } = await freezeMetrics(ctx, tx, database, { ...definition, activation: undefined }, metricsOf(definition).filter(({ role, metric }) => role === 'secondary' && !had.has(metricKey(metric))));
  const f = analyticsExperimentFigures;
  const measured = new Set((await tx.selectDistinct({ metric: f.metric }).from(f).where(eq(f.runId, run.id))).map(({ metric }) => metric));
  const metrics = run.frozen.metrics
    .filter((entry) => entry.role !== 'secondary' || (!added.some(({ key }) => key === entry.key) && (has.has(metricKey(entry.metric)) || measured.has(entry.key))))
    .map((entry) => {
      if (entry.role !== 'secondary' || entry.endedAt) return entry;
      const metric = has.get(metricKey(entry.metric));
      return metric ? { ...entry, metric } : { ...entry, endedAt: now };
    });
  const frozen: FrozenRun = { ...run.frozen, definition, metrics: [...metrics, ...added.map((entry) => ({ ...entry, addedAt: now }))] };
  if (added.length > 0 && frozen.metrics.length > EXPERIMENT_LIMITS.runMetricsMax) {
    throw apiError('experiment_limit_reached', `A run measures ${EXPERIMENT_LIMITS.runMetricsMax} metrics at most, with those taken out of it that have figures. Put one of them back, or measure this one in a new run.`);
  }
  await tx.update(analyticsExperimentRuns).set({ frozen }).where(eq(analyticsExperimentRuns.id, run.id));
}

/** EX-006, FD-022. Its runs and results go by cascade; its rows in the event store by the pass, which knows their run no more. */
export async function deleteExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, id: string, confirm: string | undefined): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const row = await lockExperiment(tx, database, id);
    if (row.state === 'running') throw stateConflict('An experiment that runs cannot be deleted. End it first.');
    if (confirm !== row.name) throw apiError('confirmation_mismatch', `Type the experiment's exact name, "${row.name}", to delete it with its runs and its results.`);
    await tx.delete(analyticsExperiments).where(eq(analyticsExperiments.id, id));
  });
}

// --- Reading ---------------------------------------------------------------------------------------

type JoinedRun = { run: RunRow; userName: string | null; keyLabel: string | null };

export const runsQuery = (db: Db) =>
  db
    .select({ run: analyticsExperimentRuns, userName: users.displayName, keyLabel: projectCredentials.label })
    .from(analyticsExperimentRuns)
    .leftJoin(users, eq(users.id, analyticsExperimentRuns.decidedByUserId))
    .leftJoin(projectCredentials, eq(projectCredentials.id, analyticsExperimentRuns.decidedByCredentialId));

export function presentRun({ run, userName, keyLabel }: JoinedRun): ExperimentRunSummary {
  return {
    number: run.number,
    startedAt: run.startedAt.toISOString(),
    longestEndsAt: run.longestEndsAt.toISOString(),
    endedAt: run.endedAt?.toISOString() ?? null,
    endReason: run.endReason,
    endedByVersion: run.endedByVersion,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    configVersion: run.configVersion,
    plannedUnits: run.plannedUnits,
    planGuess: run.planGuess,
    decision: run.decision && {
      decision: run.decision,
      variant: run.decidedVariant,
      reason: run.decisionReason ?? '',
      decidedAt: run.decidedAt!.toISOString(),
      decidedBy: namedActor(run.decidedByUserId, run.decidedByCredentialId, userName, keyLabel),
      verdicts: run.decisionFigures?.verdicts ?? [],
      mark: run.decisionFigures?.mark ?? null,
    },
  };
}

/** EX-060. The verdicts of that moment are with the decision. */
export const decidedOn = ({ decisionFigures: kept }: Pick<RunRow, 'decisionFigures'>): DecisionFigures | null => kept && { variants: kept.variants, balance: kept.balance, metrics: kept.metrics };

/** EX-062: what is over for as long is to be taken out of the config. */
const CLEAN_UP_MS = 30 * 24 * HOUR_MS;

/** Experiments with their latest run and what it says now, in the order given. */
export async function summariesOf(ctx: AppContext, rows: ExperimentRow[]): Promise<ExperimentSummary[]> {
  if (rows.length === 0) return [];
  const latest = new Map(
    (
      await runsQuery(ctx.db).where(
        and(inArray(analyticsExperimentRuns.experimentId, rows.map(({ id }) => id)), sql`${analyticsExperimentRuns.number} = (select max(r.number) from analytics_experiment_runs r where r.experiment_id = ${analyticsExperimentRuns.experimentId})`),
      )
    ).map((joined) => [joined.run.experimentId, joined]),
  );
  const nowMs = ctx.now();
  const verdicts = await verdictsOf(ctx, [...latest.values()].map(({ run }) => run), nowMs);
  // The runs are read after the experiments: one may have been deleted since, or be in another run.
  const sources = rows.flatMap(({ id, state, definition: { source } }) => {
    const decidedAt = latest.get(id)?.run.decidedAt;
    return state === 'decided' && source.kind === 'split' && decidedAt && decidedAt.getTime() < nowMs - CLEAN_UP_MS ? [source] : [];
  });
  const configs = [...new Set(sources.map(({ configDatabase }) => configDatabase))];
  const published = new Set<string>();
  for (const config of configs) {
    for (const { id } of (await publishedVersion(ctx.db, config))?.template.conditions ?? []) published.add(`${config} ${id}`);
  }
  // What another run still enrols by is not to be taken out.
  const r = analyticsExperimentRuns;
  const reading = configs.length === 0 ? [] : await ctx.db.select({ config: r.configDatabaseId, condition: sql<string>`${r.frozen} #>> '{definition,source,condition}'` }).from(r).where(and(inArray(r.configDatabaseId, configs), isNull(r.endedAt)));
  for (const { config, condition } of reading) published.delete(`${config} ${condition}`);
  return rows.map((row) => {
    const { source } = row.definition;
    const run = latest.get(row.id);
    return { ...present(row, run), verdicts: (run && verdicts.get(run.run.id)) ?? [], cleanUp: source.kind === 'split' && sources.includes(source) && published.has(`${source.configDatabase} ${source.condition}`) };
  });
}

const present = (row: ExperimentRow, latest: JoinedRun | undefined): Omit<ExperimentSummary, 'verdicts' | 'cleanUp'> => ({
  id: row.id,
  name: row.name,
  state: row.state,
  archived: row.archived,
  revision: row.revision,
  definition: row.definition,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  run: latest ? presentRun(latest) : null,
});

export async function getExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, id: string): Promise<ExperimentDetail> {
  const row = await experimentRow(ctx.db, database, id);
  const runs = await runsQuery(ctx.db).where(eq(analyticsExperimentRuns.experimentId, id)).orderBy(desc(analyticsExperimentRuns.number));
  const { source } = row.definition;
  const active = source.kind === 'split' ? await activeSplit(ctx.db, source.configDatabase, source.condition) : null;
  const config = active && source.kind === 'split' ? await readableConfig(ctx.db, principal, database, source.configDatabase) : null;
  const next = source.kind === 'app' ? source : active && { key: active.split.experiment, variants: active.split.variants };
  const drawn = (row.state === 'running' ? undefined : next) ?? runs[0]?.run.frozen;
  return {
    ...(await summariesOf(ctx, [row]))[0]!,
    runs: runs.map((joined) => ({ ...presentRun(joined), decisionFigures: decidedOn(joined.run) })),
    key: drawn?.key ?? null,
    variants: drawn?.variants ?? [],
    split:
      active && config
        ? {
            configDatabaseName: config.name,
            name: active.split.name,
            rules: active.split.rules,
            values: active.template.parameters.flatMap(({ key, live, conditional }) => conditional.filter((entry) => entry.condition === active.split.id).map((entry) => ({ parameter: key, live: live === true, variant: entry.variant ?? '', value: entry.value }))),
          }
        : null,
  };
}

export type ExperimentFilters = { state?: ExperimentState | undefined; archived?: boolean | undefined; query?: string | undefined; event?: string | undefined; cursor?: string | undefined; limit: number };

/** The place of an experiment in the list: whether it runs, the microsecond it was created at, its ID. */
function placeOf(cursor: string | undefined): [boolean, string, string] | null {
  if (!cursor) return null;
  try {
    const place = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[];
    const [runs, created, id] = place;
    if (typeof runs === 'boolean' && typeof created === 'string' && /^\d{1,16}$/.test(created) && typeof id === 'string' && /^aex_[0-9a-z]+$/.test(id)) return [runs, created, id];
  } catch {
    // fall through
  }
  throw apiError('validation_failed', 'That cursor is not one this list returned.', [{ path: 'cursor', code: 'custom', message: 'Pass the nextCursor of the previous page.' }]);
}

/** EX-063: those that run first, then the newest. */
export async function listExperiments(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, filters: ExperimentFilters) {
  const e = analyticsExperiments;
  const place = placeOf(filters.cursor);
  const words = filters.query?.trim();
  const has = (text: unknown) => sql`strpos(lower(${text}), lower(${words})) > 0`;
  const rows = await ctx.db
    .select({ row: e, created: sql<string>`(extract(epoch from ${e.createdAt}) * 1000000)::bigint::text` })
    .from(e)
    .where(
      and(
        eq(e.analyticsDatabaseId, database.id),
        // Who deletes or blocks an event asks for all that still read it.
        filters.event !== undefined && filters.archived === undefined ? undefined : eq(e.archived, filters.archived ?? false),
        filters.state && eq(e.state, filters.state),
        words ? sql`(${has(e.name)} or ${has(sql`${e.definition} ->> 'hypothesis'`)} or exists (select 1 from analytics_experiment_runs r where r.experiment_id = ${e.id} and ${has(sql`r.decision_reason`)}))` : undefined,
        filters.event === undefined
          ? undefined
          : sql`exists (select 1 from analytics_experiment_runs r where r.experiment_id = ${e.id} and r.finished_at is null and (
              r.frozen #>> '{activation,name}' = ${filters.event}
              or exists (select 1 from jsonb_array_elements(r.frozen -> 'metrics') m where m ->> 'endedAt' is null and m -> 'events' @> ${JSON.stringify([{ name: filters.event }])}::jsonb)))`,
        place ? sql`(${e.state} = 'running', ${e.createdAt}, ${e.id}) < (${place[0]}::boolean, 'epoch'::timestamptz + ${place[1]}::bigint * interval '1 microsecond', ${place[2]}::text)` : undefined,
      ),
    )
    .orderBy(sql`${e.state} = 'running' desc`, desc(e.createdAt), desc(e.id))
    .limit(filters.limit + 1);
  const page = rows.slice(0, filters.limit);
  const last = page.at(-1);
  return {
    experiments: await summariesOf(ctx, page.map(({ row }) => row)),
    nextCursor: rows.length > filters.limit && last ? Buffer.from(JSON.stringify([last.row.state === 'running', last.created, last.row.id])).toString('base64url') : null,
    unmeasured: await unmeasuredSplits(ctx.db, principal, database.projectId),
  };
}

/** EX-062: of the config databases that the principal may read. A split that one variant has whole is over, and not one to measure. */
async function unmeasuredSplits(db: Db, principal: Principal, projectId: string): Promise<UnmeasuredSplit[]> {
  const ids = await listAccessibleConfigDatabaseIds(db, principal);
  if (ids.length === 0) return [];
  const { rows } = await db.execute<UnmeasuredSplit>(sql`
    select d.id as "configDatabase", d.name as "configDatabaseName", c ->> 'id' as condition, c ->> 'name' as name, c ->> 'experiment' as key
      from config_databases d
      join config_versions v on v.config_database_id = d.id and v.number = d.active_version_number
     cross join lateral jsonb_array_elements(v.template -> 'conditions') with ordinality as conditions(c, place)
     where d.project_id = ${projectId} and ${inArray(sql`d.id`, ids)} and c ->> 'kind' = 'split'
       and (select count(*) from jsonb_array_elements(c -> 'variants') w where (w ->> 'weight')::int > 0) > 1
       and not exists (
         select 1 from analytics_experiment_runs r join analytics_databases a on a.id = r.analytics_database_id
          where a.project_id = d.project_id and r.ended_at is null and r.experiment_key = c ->> 'experiment'
            and (r.config_database_id = d.id or r.config_database_id is null))
     order by d.name, d.id, place`);
  return rows;
}
