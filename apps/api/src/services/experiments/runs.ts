import { and, eq, isNull, lte, max, sql } from 'drizzle-orm';
import { canonicalJson, decisionMark, EXPERIMENT_LIMITS, type EndReason, type ExperimentDecision, type ExperimentDefinition, type ExperimentDetail, type FrozenRun } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { analyticsExperimentRuns, analyticsExperiments, configDrafts, type AnalyticsDatabaseRow, type ExperimentRow, type RunRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { timeLimit } from '../../lib/time-limit.js';
import type { Principal } from '../access.js';
import { readStorage } from '../analytics-storage.js';
import { effectiveStorage } from '../analytics.js';
import { actorOf } from '../config-databases.js';
import { recordExperimentActivity } from './activity.js';
import { activeSplit, experimentInvalid, experimentRow, freezeMetrics, getExperiment, holdDatabase, lockCatalog, lockExperiment, lockLatestRun, metricsOf, resolveMetrics, runnableIssues, staleRevision, stateConflict, type ActiveSplit } from './experiments.js';
import { judgementOf, readStates } from './judge.js';
import { planOf, type Draw, type GivenFigures } from './plan.js';

/** The runs of an experiment (Experiments PRD EX-002, EX-033, EX-060): one period of measure under one draw, and the decision that closes it. */

const DAY_MS = 86_400_000;
/** Section 9.4: the plan that a start makes, in all. */
export const startTimings = { planMs: 10_000 };

// --- Start -------------------------------------------------------------------------------------------

/** EX-012: what decides the variant of a unit. In a draw that Inlet does not make, the order says nothing, and the weights are shares. */
function drawText({ unit, variants, salt }: Draw): string {
  if (salt !== null) return canonicalJson({ unit, salt, variants });
  const total = variants.reduce((sum, { weight }) => sum + weight, 0);
  return canonicalJson({ unit, salt, variants: variants.toSorted((a, b) => (a.key < b.key ? -1 : 1)).map(({ key, weight }) => ({ key, share: weight / total })) });
}

const keyReused = (key: string) =>
  apiError(
    'experiment_key_reused',
    `The key "${key}" was drawn otherwise before. Under it, devices that still live on their last answer would be enrolled sooner in one variant than in another. Draw everybody anew with a new key.`,
  );

/** Null: the split is not published. */
function drawOf({ source, unit }: ExperimentDefinition, active: ActiveSplit | null): Draw | null {
  if (source.kind === 'app') return { key: source.key, unit, variants: source.variants, salt: null };
  return active && { key: active.split.experiment, unit: active.split.unit, variants: active.split.variants, salt: active.split.salt };
}

function assertStartable(row: ExperimentRow, revision: number): void {
  if (row.state === 'running') throw stateConflict('This experiment runs already.');
  if (row.archived) throw stateConflict('This experiment is archived. Take it out of the archive first.');
  if (row.revision !== revision) throw staleRevision(row);
}

/** EX-022, AN-164: at the volume measured, and by its age alone where there is none, or where the event store is away and the figures are given. */
async function assertWindowKept(ctx: AppContext, database: AnalyticsDatabaseRow, { window }: ExperimentDefinition, isGiven: boolean, nowMs: number): Promise<void> {
  let days = effectiveStorage(database, ctx.env.limits).maxAgeDays;
  try {
    days = (await readStorage(ctx, database, nowMs)).keptDays?.min ?? days;
  } catch (error) {
    if (!isGiven || !(error instanceof ApiError) || error.code !== 'analytics_unavailable') throw error;
  }
  const needed = window.value / (window.unit === 'hour' ? 24 : 1) + 2;
  if (days < needed) {
    throw apiError('experiment_window_too_long', `Each person is followed for ${window.value} ${window.unit}${window.value === 1 ? '' : 's'} and two days more, and storage surely keeps ${days} days at the present volume. Choose a shorter window, or keep more.`);
  }
}

/** EX-012: an earlier version of the config gave this key another draw. Read under the lock of the draft, so none is added. */
async function assertKeyIsOfThisDraw(tx: Db, configDatabaseId: string, { split }: ActiveSplit): Promise<void> {
  // ponytail: reads every version, 10,000 at most and for a start alone; an index of the draws if that is ever slow.
  const { rows } = await tx.execute(sql`
    select 1 from config_versions v cross join lateral jsonb_array_elements(v.template -> 'conditions') c
     where v.config_database_id = ${configDatabaseId} and c ->> 'kind' = 'split' and c ->> 'experiment' = ${split.experiment}
       and (c ->> 'salt' <> ${split.salt} or c ->> 'unit' <> ${split.unit} or c -> 'variants' <> ${JSON.stringify(split.variants)}::jsonb)
     limit 1`);
  if (rows.length > 0) throw keyReused(split.experiment);
}

/**
 * EX-002, EX-005, EX-010, EX-012: a new run, which freezes what it reads. The draft of the config is locked before its active version is
 * read, as by a publication: one under way is waited for, and the next one finds the run (EX-041).
 */
export async function startExperiment(
  ctx: AppContext,
  database: AnalyticsDatabaseRow,
  principal: Principal,
  id: string,
  body: { revision: number; given?: GivenFigures | undefined },
  nowMs?: number,
  signal?: AbortSignal,
): Promise<ExperimentDetail> {
  const found = await experimentRow(ctx.db, database, id);
  assertStartable(found, body.revision);
  const { definition } = found;
  const { source } = definition;
  await assertWindowKept(ctx, database, definition, body.given !== undefined, nowMs ?? ctx.now());

  // EX-033, before any lock. What keeps a run from starting is said below, and not by the plan.
  const before = source.kind === 'split' ? await activeSplit(ctx.db, source.configDatabase, source.condition) : null;
  const drawn = before && runnableIssues(definition, before).length > 0 ? null : drawOf(definition, before);
  const plan = drawn && (await resolveMetrics(ctx.db, database, definition.unit, metricsOf(definition))).issues.length === 0 ? await planOf(ctx, database, principal, definition, drawn, { given: body.given, signal: timeLimit(startTimings.planMs, signal) }) : null;

  await ctx.db.transaction(async (tx) => {
    await holdDatabase(tx, database);
    let active: ActiveSplit | null = null;
    if (source.kind === 'split') {
      await tx.select({ id: configDrafts.configDatabaseId }).from(configDrafts).where(eq(configDrafts.configDatabaseId, source.configDatabase)).for('share');
      active = await activeSplit(tx, source.configDatabase, source.condition);
      if (!active) throw apiError('experiment_source_missing', 'The split of this experiment is not in the published config. Publish it first.');
      const issues = runnableIssues(definition, active);
      if (issues.length > 0) throw experimentInvalid(issues);
      await assertKeyIsOfThisDraw(tx, source.configDatabase, active);
    }
    const draw = drawOf(definition, active)!;
    // Published between the two: the plan was of another draw.
    if (drawn && plan && drawText(drawn) !== drawText(draw)) throw stateConflict('The split was published anew while this experiment was being planned. Start it again.');

    await lockCatalog(tx, database.key);
    assertStartable(await lockExperiment(tx, database, id), body.revision);
    const ofDatabase = eq(analyticsExperimentRuns.analyticsDatabaseId, database.id);
    const sameKey = await tx
      .select({ experimentId: analyticsExperiments.id, name: analyticsExperiments.name, endedAt: analyticsExperimentRuns.endedAt, frozen: analyticsExperimentRuns.frozen })
      .from(analyticsExperimentRuns)
      .innerJoin(analyticsExperiments, eq(analyticsExperiments.id, analyticsExperimentRuns.experimentId))
      .where(and(ofDatabase, eq(analyticsExperimentRuns.experimentKey, draw.key)));
    const holder = sameKey.find(({ endedAt }) => endedAt === null);
    if (holder) throw apiError('experiment_key_in_use', `"${holder.name}" (${holder.experimentId}) runs on the key "${draw.key}". A key has one running experiment at a time.`);
    if (sameKey.some(({ frozen }) => drawText(frozen) !== drawText(draw))) throw keyReused(draw.key);
    const limit = ctx.env.limits.analyticsExperimentsRunningMax;
    if ((await tx.$count(analyticsExperimentRuns, and(ofDatabase, isNull(analyticsExperimentRuns.endedAt)))) >= limit) {
      throw apiError('experiment_limit_reached', `${limit} experiments run in this analytics database, the most that can at once. End one, or ask the operator to raise INLET_ANALYTICS_EXPERIMENTS_RUNNING_MAX.`);
    }

    const frozen: FrozenRun = { definition, ...draw, control: definition.control, ...(await freezeMetrics(ctx, tx, database, definition, metricsOf(definition))) };
    const [last] = await tx.select({ number: max(analyticsExperimentRuns.number) }).from(analyticsExperimentRuns).where(eq(analyticsExperimentRuns.experimentId, id));
    // Read once the locks are held: a run never begins before the version it reads.
    const startedAt = new Date(nowMs ?? ctx.now());
    const [run] = await tx
      .insert(analyticsExperimentRuns)
      .values({
        experimentId: id,
        analyticsDatabaseId: database.id,
        databaseKey: database.key,
        number: (last?.number ?? 0) + 1,
        experimentKey: draw.key,
        frozen,
        configDatabaseId: source.kind === 'split' ? source.configDatabase : null,
        configVersion: active?.version ?? null,
        // B.3 has a size for a run without a plan.
        plannedUnits: plan?.chosen?.total ?? null,
        plan,
        planGuess: body.given !== undefined,
        startedAt,
        longestEndsAt: new Date(startedAt.getTime() + (plan?.longestDays ?? definition.longestDays ?? EXPERIMENT_LIMITS.longestDaysMax) * DAY_MS),
      })
      .returning({ id: analyticsExperimentRuns.id, number: analyticsExperimentRuns.number });
    await tx.update(analyticsExperiments).set({ state: 'running', updatedAt: new Date() }).where(eq(analyticsExperiments.id, id));
    await recordExperimentActivity(tx, { experimentId: id, runId: run!.id }, 'started', active ? { version: active.version } : {}, principal);
  });
  return getExperiment(ctx, database, principal, id);
}

// --- End ---------------------------------------------------------------------------------------------

/**
 * EX-002, EX-041: enrolment stops, and who was enrolled is followed on, but for a `cutoff`, after which only a window already closed counts.
 * When the events went too, nobody more can be counted. The caller holds the experiment. Never before the run's start, since the clock of
 * a publication is that of its beginning, nor after its longest duration, which Inlet may not have come to yet. Without an `actor`, by its
 * duration. `event`: the one that was deleted or blocked.
 */
export async function endRun(tx: Db, run: RunRow, end: { reason: EndReason; at: Date; cutoff?: boolean; version?: number | null; actor?: Principal; event?: string }): Promise<void> {
  const at = new Date(Math.max(end.at.getTime(), run.startedAt.getTime()));
  const endedAt = at < run.longestEndsAt ? at : run.longestEndsAt;
  await tx
    .update(analyticsExperimentRuns)
    .set({ endedAt, endReason: end.reason, endedByVersion: end.version ?? null, ...(end.cutoff ? { cutoffAt: at } : {}), ...(end.reason === 'event_deleted' ? { finishedAt: at } : {}) })
    .where(eq(analyticsExperimentRuns.id, run.id));
  await tx.update(analyticsExperiments).set({ state: 'ended', updatedAt: new Date() }).where(eq(analyticsExperiments.id, run.experimentId));
  await recordExperimentActivity(tx, { experimentId: run.experimentId, runId: run.id }, 'ended', { reason: end.reason, ...(end.version ? { version: end.version } : {}), ...(end.event ? { event: end.event } : {}) }, end.actor);
}

/** The latest run, where it is the one that was read: what was meant for a run is never done to another that somebody has started since. */
async function lockReadRun(tx: Db, id: string, number: number): Promise<RunRow> {
  const run = (await lockLatestRun(tx, id))!;
  if (run.number !== number) throw stateConflict(`You named run ${number}, and the latest of this experiment is run ${run.number}. Read it first.`);
  return run;
}

/** `number`: the run that was read. */
export async function endExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, id: string, number: number): Promise<ExperimentDetail> {
  await ctx.db.transaction(async (tx) => {
    const row = await lockExperiment(tx, database, id);
    if (row.state !== 'running') throw stateConflict('This experiment does not run.');
    await endRun(tx, await lockReadRun(tx, id, number), { reason: 'hand', at: new Date(ctx.now()), actor: principal });
  });
  return getExperiment(ctx, database, principal, id);
}

/** EX-033: by Inlet, at the instant of the longest duration however late it comes. PostgreSQL alone. Returns how many. */
export async function endOverdueRuns(ctx: AppContext, nowMs = ctx.now()): Promise<number> {
  const r = analyticsExperimentRuns;
  const isOverdue = and(isNull(r.endedAt), lte(r.longestEndsAt, new Date(nowMs)));
  const overdue = await ctx.db.select({ id: r.id, experimentId: r.experimentId }).from(r).where(isOverdue);
  let ended = 0;
  for (const { id, experimentId } of overdue) {
    ended += await ctx.db.transaction(async (tx) => {
      await tx.select({ id: analyticsExperiments.id }).from(analyticsExperiments).where(eq(analyticsExperiments.id, experimentId)).for('update');
      const [run] = await tx.select().from(r).where(and(eq(r.id, id), isOverdue)).for('update');
      if (!run) return 0;
      await endRun(tx, run, { reason: 'longest', at: run.longestEndsAt });
      return 1;
    });
  }
  return ended;
}

// --- Decide ------------------------------------------------------------------------------------------

/** EX-060: of the latest run, which `body` names, and kept with it. One that still runs is ended first. */
export async function decideExperiment(
  ctx: AppContext,
  database: AnalyticsDatabaseRow,
  principal: Principal,
  id: string,
  body: { run: number; decision: ExperimentDecision; variant?: string | undefined; reason: string },
): Promise<ExperimentDetail> {
  await ctx.db.transaction(async (tx) => {
    const row = await lockExperiment(tx, database, id);
    if (row.state !== 'running' && row.state !== 'ended') throw stateConflict(row.state === 'draft' ? 'This experiment has not run yet.' : 'This experiment is decided. Another run takes another decision.');
    const run = await lockReadRun(tx, id, body.run);
    const others = run.frozen.variants.map(({ key }) => key).filter((key) => key !== run.frozen.control);
    if (body.decision === 'ship' ? !others.includes(body.variant ?? '') : body.variant !== undefined) {
      throw experimentInvalid([{ path: ['variant'], message: body.decision === 'ship' ? `Name the variant to ship: ${others.join(', ')}.` : 'A variant is named only to ship it.' }]);
    }
    const at = new Date(ctx.now());
    // As they are before the end that this decision is.
    const { verdicts, metrics, variants, balance } = judgementOf((await readStates(tx, [run])).get(run.id)!, at.getTime());
    const decisionFigures = { verdicts, mark: decisionMark(body.decision, body.variant ?? null, verdicts), metrics, variants, balance };
    if (row.state === 'running') await endRun(tx, run, { reason: 'decided', at, actor: principal });
    const by = actorOf(principal);
    await tx
      .update(analyticsExperimentRuns)
      .set({ decision: body.decision, decidedVariant: body.variant ?? null, decisionReason: body.reason, decidedAt: at, decidedByUserId: by.userId, decidedByCredentialId: by.credentialId, decisionFigures })
      .where(eq(analyticsExperimentRuns.id, run.id));
    await tx.update(analyticsExperiments).set({ state: 'decided', updatedAt: new Date() }).where(eq(analyticsExperiments.id, id));
    await recordExperimentActivity(tx, { experimentId: id, runId: run.id }, 'decided', { decision: body.decision, ...(body.variant ? { variant: body.variant } : {}) }, principal);
  });
  return getExperiment(ctx, database, principal, id);
}
