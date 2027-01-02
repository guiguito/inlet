import { sql } from 'drizzle-orm';
import { bigint, boolean, check, date, doublePrecision, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { EXPERIMENT_DECISIONS, EXPERIMENT_STATES, type DecisionFigures, type EndReason, type ExperimentActivityKind, type ExperimentDefinition, type ExperimentSegment, type FrozenRun, type InterruptionReason, type PlanAnswer, type VariantVerdict } from '@inlet/shared';
import { analyticsDatabases, users } from './schema.js';

// ---------------------------------------------------------------------------
// Experiments (Experiments PRD section 9.3). Release 15. Everything goes with its parent by cascade. Nothing here names a unit:
// who is enrolled is in the event store alone (clickhouse/0002_experiments.sql), and these figures outlive it (EX-075).
// An actor is a user ID or a credential ID without a foreign key, as in schema-email.ts.
// ---------------------------------------------------------------------------

export const experimentStateEnum = pgEnum('inlet_experiment_state', EXPERIMENT_STATES);
export const experimentDecisionEnum = pgEnum('inlet_experiment_decision', EXPERIMENT_DECISIONS);

const instant = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = instant('created_at').notNull().defaultNow();
const updatedAt = instant('updated_at').notNull().defaultNow();
const databaseId = () =>
  text('analytics_database_id')
    .notNull()
    .references((): AnyPgColumn => analyticsDatabases.id, { onDelete: 'cascade' });
const experimentId = () =>
  text('experiment_id')
    .notNull()
    .references(() => analyticsExperiments.id, { onDelete: 'cascade' });
const runId = () => integer('run_id').references(() => analyticsExperimentRuns.id, { onDelete: 'cascade' });

/** EX-001, EX-002. */
export const analyticsExperiments = pgTable(
  'analytics_experiments',
  {
    id: text('id').primaryKey(),
    analyticsDatabaseId: databaseId(),
    name: text('name').notNull(),
    definition: jsonb('definition').$type<ExperimentDefinition>().notNull(),
    state: experimentStateEnum('state').notNull().default('draft'),
    archived: boolean('archived').notNull().default(false),
    /** Of the definition: a save names the one it began from. */
    revision: integer('revision').notNull().default(1),
    /** EX-074: when somebody last asked for results sooner than the hour. */
    refreshAskedAt: instant('refresh_asked_at'),
    createdBy: text('created_by').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    createdAt,
    updatedAt,
  },
  (table) => [index('analytics_experiments_db_idx').on(table.analyticsDatabaseId)],
);

/** One uninterrupted period of measure, under one draw. The decision is the run's: another run has its own. */
export const analyticsExperimentRuns = pgTable(
  'analytics_experiment_runs',
  {
    /** The event store's `run`. */
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    experimentId: experimentId(),
    analyticsDatabaseId: databaseId(),
    databaseKey: integer('database_key').notNull(),
    number: integer('number').notNull(),
    experimentKey: text('experiment_key').notNull(),
    frozen: jsonb('frozen').$type<FrozenRun>().notNull(),
    /** Of a split, and without a foreign key: the run outlives them. */
    configDatabaseId: text('config_database_id'),
    configVersion: integer('config_version'),
    /** EX-033: every variant together, each its share by weight. Null: started without a plan. */
    plannedUnits: bigint('planned_units', { mode: 'number' }),
    plan: jsonb('plan').$type<PlanAnswer>(),
    planGuess: boolean('plan_guess').notNull().default(false),
    startedAt: instant('started_at').notNull().defaultNow(),
    longestEndsAt: instant('longest_ends_at').notNull(),
    endedAt: instant('ended_at'),
    endReason: text('end_reason').$type<EndReason>(),
    /** The config version that ended it (EX-041). */
    endedByVersion: integer('ended_by_version'),
    /** EX-041: only a unit whose window had closed by then counts. */
    cutoffAt: instant('cutoff_at'),
    // --- The pass ---
    /** The last batch whose units are in the figures: `counted_in` in the event store. */
    countedBatch: integer('counted_batch').notNull().default(0),
    /** The events received until then were read, and when that was. */
    readThrough: instant('read_through'),
    readAt: instant('read_at'),
    /** Ended, with no unit left to wait for. */
    finishedAt: instant('finished_at'),
    // --- EX-060 ---
    decision: experimentDecisionEnum('decision'),
    decidedVariant: text('decided_variant'),
    decisionReason: text('decision_reason'),
    decidedAt: instant('decided_at'),
    decidedByUserId: text('decided_by_user_id'),
    decidedByCredentialId: text('decided_by_credential_id'),
    /** The verdicts, the figures and the ranges of that moment. */
    decisionFigures: jsonb('decision_figures').$type<{ verdicts: VariantVerdict[]; mark: string | null } & DecisionFigures>(),
  },
  (table) => [
    uniqueIndex('analytics_experiment_runs_number_idx').on(table.experimentId, table.number),
    // EX-005: one experiment at a time enrols by a key.
    uniqueIndex('analytics_experiment_runs_key_idx')
      .on(table.analyticsDatabaseId, table.experimentKey)
      .where(sql`${table.endedAt} is null`),
    index('analytics_experiment_runs_db_idx').on(table.analyticsDatabaseId),
    // Asked by every publication of a config (EX-041).
    index('analytics_experiment_runs_config_idx').on(table.configDatabaseId).where(sql`${table.configDatabaseId} is not null`),
    check('analytics_experiment_runs_one_actor', sql`num_nonnulls(${table.decidedByUserId}, ${table.decidedByCredentialId}) <= 1`),
  ],
);

/** EX-075: what every result is computed from. Added to, never recomputed (EX-076). */
export const analyticsExperimentFigures = pgTable(
  'analytics_experiment_figures',
  {
    runId: runId().notNull(),
    /** `metricKey`. */
    metric: text('metric').notNull(),
    variant: text('variant').notNull(),
    segment: text('segment').$type<ExperimentSegment>().notNull(),
    /** Of the segment, and empty for `all`. */
    value: text('value').notNull(),
    /** The day the units matured. */
    day: date('day').notNull(),
    units: integer('units').notNull(),
    sum: doublePrecision('sum').notNull(),
    squares: doublePrecision('squares').notNull(),
    /** EX-024: without the cap, and the units it touched. */
    rawSum: doublePrecision('raw_sum').notNull(),
    capped: integer('capped').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.runId, table.metric, table.variant, table.segment, table.value, table.day] })],
);

/** Section 9.3: how a run stood each day. */
export const analyticsExperimentDays = pgTable(
  'analytics_experiment_days',
  {
    runId: runId().notNull(),
    variant: text('variant').notNull(),
    day: date('day').notNull(),
    enrolled: integer('enrolled').notNull().default(0),
    waiting: integer('waiting').notNull().default(0),
    leftOut: integer('left_out').notNull().default(0),
    /** Seen with another variant too (EX-012), and with this one before the run (EX-014). */
    otherVariant: integer('other_variant').notNull().default(0),
    knownBefore: integer('known_before').notNull().default(0),
    /** EX-040: of the balance check that day, the same for every variant. Null: too few units. */
    probability: doublePrecision('probability'),
  },
  (table) => [primaryKey({ columns: [table.runId, table.variant, table.day] })],
);

/** EX-042, EX-022. */
export const analyticsExperimentInterruptions = pgTable(
  'analytics_experiment_interruptions',
  {
    runId: runId().notNull(),
    fromAt: instant('from_at').notNull(),
    toAt: instant('to_at').notNull(),
    reason: text('reason').$type<InterruptionReason>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.reason, table.fromAt] })],
);

/** EX-071; the source of every `experiment_*` delivery (FD-006). Both actors null means Inlet itself. */
export const analyticsExperimentActivity = pgTable(
  'analytics_experiment_activity',
  {
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    experimentId: experimentId(),
    runId: runId(),
    kind: text('kind').$type<ExperimentActivityKind>().notNull(),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt,
  },
  (table) => [
    index('analytics_experiment_activity_idx').on(table.experimentId, table.id),
    index('analytics_experiment_activity_run_idx').on(table.runId),
    check('analytics_experiment_activity_one_actor', sql`num_nonnulls(${table.actorUserId}, ${table.actorCredentialId}) <= 1`),
  ],
);

export type ExperimentRow = typeof analyticsExperiments.$inferSelect;
export type RunRow = typeof analyticsExperimentRuns.$inferSelect;
