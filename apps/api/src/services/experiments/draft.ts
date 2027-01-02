import { desc, eq, sql } from 'drizzle-orm';
import { CONFIG_LIMITS, newConditionSalt, type ConfigSplitCondition } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { analyticsExperimentRuns, type AnalyticsDatabaseRow, type ConfigDraftRow, type ExperimentRow, type RunRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { requireConfigDatabase, type Principal } from '../access.js';
import { changeDraft } from '../config-draft.js';
import { recordExperimentActivity } from './activity.js';
import { experimentRow, lockExperiment, lockLatestRun, stateConflict } from './experiments.js';

/** What an experiment writes in the draft of its config database (Experiments PRD EX-012, EX-061), as any editor of it may. It publishes nothing. */

export type DraftedSplit = { configDatabaseId: string; revision: number; condition: ConfigSplitCondition };

const missing = (message: string) => apiError('experiment_source_missing', message);

async function changeSplit(
  ctx: AppContext,
  analytics: AnalyticsDatabaseRow,
  principal: Principal,
  of: { experimentId: string; configDatabaseId: string; conditionId: string },
  change: (split: ConfigSplitCondition, others: ConfigSplitCondition[]) => ConfigSplitCondition,
  entry: { kind: 'shipped' | 'redrawn'; runId: number | null; details: Record<string, unknown> },
  /** What was read before the draft was held, looked at again with the experiment held too. */
  check?: (tx: Db, row: ExperimentRow) => Promise<void>,
): Promise<DraftedSplit> {
  const { database } = await requireConfigDatabase(ctx.db, principal, of.configDatabaseId, 'creator');
  const { draft, extra } = await changeDraft(
    ctx,
    database,
    principal,
    (template) => {
      const splits = template.conditions.filter((condition): condition is ConfigSplitCondition => condition.kind === 'split');
      const split = splits.find(({ id }) => id === of.conditionId);
      if (!split) throw missing('The draft of the config database no longer has the split of this experiment.');
      const changed = change(split, splits.filter((other) => other !== split));
      return { candidate: { ...template, conditions: template.conditions.map((condition) => (condition === split ? changed : condition)) }, extra: changed };
    },
    undefined,
    async (tx, { revision }: ConfigDraftRow) => {
      const row = await lockExperiment(tx, analytics, of.experimentId);
      await check?.(tx, row);
      await recordExperimentActivity(tx, { experimentId: of.experimentId, runId: entry.runId }, entry.kind, { ...entry.details, revision }, principal);
    },
  );
  return { configDatabaseId: database.id, revision: draft.revision, condition: extra };
}

/** The run that was decided, and the variant to give everybody. */
function decidedRun(row: ExperimentRow, run: RunRow | undefined): { run: RunRow; variant: string } {
  const variant = run?.decision === 'ship' ? run.decidedVariant : run?.decision === 'control' ? run.frozen.control : null;
  if (row.state !== 'decided' || !run || !variant) throw stateConflict('Decide for a variant or for control first: that is what is written in the draft.');
  return { run, variant };
}

/** EX-061: what was decided, at 100%. The population, the values and the salt stay. */
export async function shipExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, id: string): Promise<DraftedSplit> {
  const row = await experimentRow(ctx.db, database, id);
  const [latest] = await ctx.db.select().from(analyticsExperimentRuns).where(eq(analyticsExperimentRuns.experimentId, id)).orderBy(desc(analyticsExperimentRuns.number)).limit(1);
  const { run, variant } = decidedRun(row, latest);
  const { source } = run.frozen.definition;
  if (source.kind !== 'split') throw missing('The application assigns the variants of this experiment, so there is no split to change.');
  return changeSplit(
    ctx,
    database,
    principal,
    { experimentId: id, configDatabaseId: source.configDatabase, conditionId: source.condition },
    (split) => {
      if (!split.variants.some(({ key }) => key === variant)) throw missing(`The split has no variant "${variant}" in the draft any more.`);
      return { ...split, variants: split.variants.map(({ key }) => ({ key, weight: key === variant ? CONFIG_LIMITS.weightTotal : 0 })) };
    },
    { kind: 'shipped', runId: run.id, details: { variant } },
    async (tx, now) => {
      if (decidedRun(now, await lockLatestRun(tx, id)).run.id !== run.id) throw stateConflict('Another run has been decided meanwhile. Read the experiment again.');
    },
  );
}

/** EX-012, EX-014: a new salt under a new key, so that every device waits alike for its answer. */
export async function redrawExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, id: string, key: string): Promise<DraftedSplit> {
  const { definition } = await experimentRow(ctx.db, database, id);
  const { source } = definition;
  if (source.kind !== 'split') throw missing('The application assigns the variants of this experiment, so there is no split to draw anew.');
  const taken = () => apiError('experiment_key_reused', `The key "${key}" has been used already. Choose one that no version of this config, no other split and no run has had.`);
  const { rows } = await ctx.db.execute(sql`
    select 1 from config_versions v cross join lateral jsonb_array_elements(v.template -> 'conditions') c
     where v.config_database_id = ${source.configDatabase} and c ->> 'kind' = 'split' and c ->> 'experiment' = ${key}
    union all
    select 1 from ${analyticsExperimentRuns} where ${eq(analyticsExperimentRuns.analyticsDatabaseId, database.id)} and ${eq(analyticsExperimentRuns.experimentKey, key)}
    limit 1`);
  return changeSplit(
    ctx,
    database,
    principal,
    { experimentId: id, configDatabaseId: source.configDatabase, conditionId: source.condition },
    (split, others) => {
      // Said here, after the role of the caller in the config database was looked at.
      if (rows.length > 0 || others.some(({ experiment }) => experiment === key)) throw taken();
      return { ...split, experiment: key, salt: newConditionSalt() };
    },
    { kind: 'redrawn', runId: null, details: { key } },
  );
}
