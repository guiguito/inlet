# Release 15: Experiments

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development, in the lean form under "How it is built". Steps use checkboxes.

**Goal:** A team turns a split of Remote Config into a measured experiment in under a minute, and reads one honest sentence: better, worse, no difference that matters, too early to tell, or could not tell.

**Architecture:** An hourly pass finds the units of each run in the events, keeps one small row per unit in the event store, and adds each unit to figures in PostgreSQL once, when its window has closed. Everything a page, a tool or Slack says is computed from those figures by pure functions of `packages/shared`. Remote Config tells a run when its split changes, in the transaction that publishes.

**Tech Stack:** as it is. No new package, no change to the SDKs.

**Spec:** `docs/prd/experiments.md`, whole. Also `docs/prd/remote-config.md` RC-022, RC-027, RC-052, RC-053, RC-129, RC-130; `docs/prd/ux-analytics.md` AN-047, AN-056, AN-059, AN-083, AN-164, AN-182 to AN-192, AN-205; `docs/prd/foundations.md` FD-006, FD-008, FD-022, FD-032, FD-033.

## Global Constraints

- PostgreSQL migration `0006` only adds and asks nothing of rows that are there: the image before still runs on the migrated database. `apps/api/clickhouse/0001_events.sql` is not edited; the new table is `0002_experiments.sql`.
- What a publishable key presents is refused everywhere here. A secret key does everything (EX-072).
- No interval and no verdict leaves the server below 100 matured units in a variant, or for a share below 10 that did and 10 that did not in the two groups together (EX-055).
- A unit is added to the figures once and for good. Nothing later moves a figure: not an erasure, not retention, not a late event (EX-017, EX-076).
- PostgreSQL never holds a unit's ID. The event store's rows of a run go 30 days after its last unit was counted.
- Words: never "significant", "confident" or "winner". Better and worse are said in words, never by colour alone.
- Slack says the database, the experiment's name and what to do. No variant, no key, no event name, no figure (EX-070).
- Nothing here publishes a config. It writes drafts only.
- The pass runs one statement at a time, each of 25 s at most, and takes a query slot only while more than one is free (EX-074).
- Values: 500 experiments and 20 running a database, which the operator may change; 2 to 5 variants; 5 secondary metrics, 5 guardrails; window 1 hour to 28 days, 7 days by default; longest duration 90 days; hypothesis 500 characters, reason 1,000; refresh on demand every 5 minutes at most.
- No `AbortSignal.any` in new code (DECISIONS 38.59). Never `pkill` or `killall`. `INLET_TEST_SLOT` always set.

## Review Focus

1. **The server stops between marking units in the event store and writing the figures.** Expected: each unit is in the figures exactly once (Task 3).
2. **PostgreSQL is restored from a backup older than the event store.** Expected: no unit is lost or counted twice, and a new run never meets the rows of an old one that had its number (Task 3).
3. **Two people start an experiment on the same key at the same moment.** Expected: one starts, the other is told which one has it (Task 2).
4. **The param to sum is text, such as `"12,50"`, in some events.** Expected: those count as zero, and the plan says for what share of events before the start (Task 4).
5. **Somebody publishes new weights while the hourly pass is running.** Expected: the run ends at the publication, and nobody enrolled after it is counted (Tasks 2, 3).

## How it is built

- Six tasks, two at a time at most. Task 1 first. Then Tasks 2 and 3 together, each in its own worktree. Then Task 4. Then Tasks 5 and 6 together.
- Tasks 1 to 4 with Opus. Tasks 5 and 6 with a lighter model, but for the load and the acceptance of Task 6. Reviews with Opus at medium effort.
- One review and one round of fixes a task. A second round only for something Critical or Important that is still open, else it goes to `docs/GAPS.md`.
- A fresh agent for each task and each review. The controller reads fix rounds itself.
- At the end: the full suites on a clean clone, one final review by two fresh readers, one round of fixes, the PRDs and Notion, then the owner's word before anything is pushed. Publishing nothing to npm: no SDK changes.
- Branch `experiments-release-15`, from `main`.

---

### Task 1: The arithmetic, the words and the tables

**Files:**
- Create: `packages/shared/src/experiment-stats.ts` (pure arithmetic, no import), `packages/shared/src/experiments.ts` (schemas, types, verdicts, sentences), `apps/api/src/db/schema-experiments.ts`, `apps/api/drizzle/0006_experiments.sql` (generated), `apps/api/clickhouse/0002_experiments.sql`, `apps/api/test/unit/experiment-{stats,simulation,words}.test.ts`
- Modify: `packages/shared/src/{index,ids,errors,notifications}.ts`, `apps/api/src/env.ts`, `apps/api/src/services/analytics-{retention,erasure}.ts` (the two lists of tables), `apps/api/test/setup/{global,harness,catalog}.ts`, `test/integration/event-store.test.ts`, `test/unit/migrations.test.ts`, the upgrade tests

**Produces, arithmetic** (Appendix B.2 to B.5):

```ts
export type Sample = { units: number; sum: number; squares: number };         // variance = squares/units − mean²
export type MetricShape = 'share' | 'mean';
export function difference(control: Sample, variant: Sample): { value: number; standardError: number; relative: { value: number; standardError: number } | null };
export function intervalFactor(units: number, planned: number, a: number): number;  // B.3, what multiplies s
export function sequentialInterval(control: Sample, variant: Sample, of: { shape: MetricShape; planned: number | null; a: number }):
  { value: number; low: number; high: number; relative: { value: number; low: number; high: number } | null } | null;   // null below EX-055
export function balanceCheck(received: readonly number[], weights: readonly number[]): { chiSquared: number; probability: number } | null;  // null when one expects fewer than 5
export function plannedSize(of: { value: number; variance?: number; change: number; weights: readonly number[]; control: number }): { total: number; perVariant: number[] };
export function daysToEnrol(newUnitsByDay: readonly number[], needed: number): number | null;  // past the curve, its last 7 days' mean goes on
```

**Produces, definitions:** `experimentDefinitionSchema` and `ExperimentDefinition` as section 9.1, with `newInstallations: boolean` beside `filters`; `ExperimentMetric`; `metricKey(metric, resolved?): string`, the first 12 hex characters of SHA-256 over the canonical JSON of what the metric measures, direction and smallest difference left out, so that a secondary metric that is edited is another one and counts its own units; `verdictOf(input: VerdictInput): Verdict` (B.6); `sentenceOf(input: SentenceInput): string`; `planSentence(plan: PlanAnswer): string`; the types `ExperimentSummary`, `ExperimentResults`, `PlanAnswer` that the routes answer and the page reads; `splitChange(previous: ConfigTemplate | null, next: ConfigTemplate | null, conditionId: string): 'none' | 'population' | 'values' | 'draw' | 'removed'` (EX-041).

`Verdict` is `'better' | 'worse' | 'noDifference' | 'tooEarly' | 'couldNotTell' | 'untrusted'`.

**Produces, sentences.** Exact words; `{units}` is "installations" or "people", the names of variants and events stand in backticks:

| Verdict | Sentence |
| --- | --- |
| better, a share | Better. With \`annual_first\`, between 5% and 85% more {units} did \`subscription_started\` than with \`control\`. |
| better, the other shares | The same with "came back", "finished Onboarding" (the funnel's name) or "had no crash" in the place of "did \`subscription_started\`". |
| better, how many | Better. With \`annual_first\`, \`project_created\` happens between 5% and 85% more often than with \`control\`. |
| better, how much | Better. With \`annual_first\`, the \`amount\` of \`purchase_completed\` is between 5% and 85% higher than with \`control\`. |
| worse | The same with "Worse." and "fewer", "less often" or "lower". |
| no relative range (B.2) | "between 0.6 and 3.9 points more", for a mean "between 0.6 and 3.9 more". |
| noDifference | No difference that matters. If there is one, it is smaller than the 20% you said would matter. |
| tooEarly | Too early to tell. 960 of 3,800 {units} with \`annual_first\` have been followed for 7 days. Come back in 9 days. |
| tooEarly past the planned size | Too early to tell. The planned number is reached and nothing shows. If there is no difference, half as many people again will usually say it. |
| couldNotTell | Could not tell. Nobody is followed any more, and the range still holds zero. |
| untrusted | Do not read this result. \`annual_first\` received 4,120 {units} and \`control\` 4,890, and equal shares were expected. |
| a harmed guardrail | ", and it harms crash-free use" after better; ", but it harms crash-free use" after the others, inside the first sentence. |
| under seven days of enrolment | "Less than a week of people." after the verdict (EX-043). |

**Produces, PostgreSQL** (`schema-experiments.ts`; all cascade from their parent):
- `analytics_experiments`: `id` (`aex_`), `analytics_database_id`, `name`, `definition jsonb`, `state` (`draft`, `running`, `ended`, `decided`), `archived`, `revision`, `refresh_asked_at`, `created_by`, `created_at`, `updated_at`.
- `analytics_experiment_runs`: `id` integer identity (the event store's `run`), `experiment_id`, `analytics_database_id`, `database_key`, `number`, `experiment_key`, `frozen jsonb`, `config_database_id` and `config_version` (no foreign key: the run outlives them), `planned_units`, `plan jsonb`, `plan_guess`, `started_at`, `longest_ends_at`, `ended_at`, `end_reason`, `ended_by_version`, `cutoff_at`, `counted_batch` default 0, `read_through` and `read_at`, `finished_at`, `decision` (`ship`, `control`, `none`), `decided_variant`, `decision_reason`, `decided_at`, `decided_by_user_id`, `decided_by_credential_id`, `decision_figures jsonb`. Unique `(experiment_id, number)`; unique `(analytics_database_id, experiment_key) where ended_at is null`.
- `analytics_experiment_figures`: `run_id`, `metric`, `variant`, `segment`, `value`, `day`, `units`, `sum`, `squares`, `raw_sum`, `capped`; the first six are the key. `segment` is `all`, `platform`, `appVersion`, `country`, `installs` (`new` or `returning`) or `enrolledOn` (a day).
- `analytics_experiment_days`: `run_id`, `variant`, `day`, `enrolled`, `waiting`, `left_out`, `other_variant`, `known_before`, `probability`.
- `analytics_experiment_interruptions`: `run_id`, `from_at`, `to_at`, `reason` (`store_away`, `events_refused`, `retention`).
- `analytics_experiment_activity`: `id` identity, `experiment_id`, `run_id`, `kind`, `actor_user_id`, `actor_credential_id`, `details jsonb`, `created_at`.
- `notification_deliveries.experiment_activity_id`, and the delivery kinds `experiment_verdict`, `experiment_untrusted`, `experiment_guardrail`, `experiment_ended`.

**Produces, event store** (`0002_experiments.sql`). Checked on ClickHouse 26.8.12, the version of `services:up`:

```sql
CREATE TABLE IF NOT EXISTS experiment_enrolments
(
    database_key     UInt32,
    run              UInt32,
    installation_id  UUID,                 -- zero when the run's unit is the user ID
    user_id          String CODEC(ZSTD(1)), -- '' when it is the installation
    assigned         SimpleAggregateFunction(min, Tuple(time DateTime64(3, 'UTC'), event FixedString(16), variant String)),
    enrolled         SimpleAggregateFunction(min, Tuple(time DateTime64(3, 'UTC'), event FixedString(16), passes UInt8, day Date,
                         platform String, app_version String, country String, fresh UInt8, session_id UUID)),
    other_variant_at SimpleAggregateFunction(max, DateTime64(3, 'UTC')),
    known_before     SimpleAggregateFunction(max, UInt8),
    counted_in       SimpleAggregateFunction(min, UInt32)  -- 4294967295 until counted
)
ENGINE = AggregatingMergeTree
PARTITION BY (database_key, run)
ORDER BY (database_key, run, installation_id, user_id);
```

A row that knows nothing of `assigned` or `enrolled` holds a time of 2299, as `installation_index` does. The table joins `KEYED_TABLES` and `ERASED_TABLES`, not `WEEKLY_TABLES`.

- [ ] **Step 1:** Failing tests, `experiment-stats.test.ts`. The numbers come from an independent program (Python, `statistics.NormalDist`), not from the code:

```ts
const C = { units: 3800, sum: 190, squares: 190 };
it('takes the larger of the two standard errors (B.2)');
//  {9000, 90} against {1000, 1}: 0.0031653 and not 0.0014488; planned 10,000 gives −0.0186073 to 0.0006073, which holds zero
it('gives the interval of B.3');
//  C against {3800, 276}, planned 7600, a 0.05: 0.0226316, from 0.0059261 to 0.0393370; relative 0.4526, from 0.0495 to 0.8558
//  C against {3800, 200}: from −0.0127322 to 0.0179954, and no relative range
//  {1000, 300} against {1000, 350}, planned 2000, a 0.0125: from −0.0233766 to 0.1233766
//  sums {2000, 3000, 90000} against {2000, 3900, 130000}, planned 4000: 0.45, from −0.2422963 to 1.1422963
it('has the factor of B.3');              // N = P: 3.0352; N = P/4: 3.2643; N = 4P: 3.1271; N = P, a 0.0125: 3.5031
it('gives nothing below the minimums');   // 99 units in a variant; 9 that did; 9 that did not
it('checks the balance');                 // [4890, 4120]: 65.80, p < 1e-15; [5020, 4980]: 0.16, 0.6892;
                                          // five equal [1000, 1010, 900, 1040, 1050]: 14.2, 0.00668; [9100, 900] at 90/10: 11.11, 0.000858
it('plans as B.5');                       // 5% and a fifth: 13,848 each; two fifths: 3,752; a tenth: 53,033; 30% and a tenth: 6,385
                                          // 5% and a fifth at 90/10: 73,984 and 8,221; five equal variants: 19,678 each
it('says in how many days that many are enrolled, and null when it never is');
```

- [ ] **Step 2:** Failing tests, `experiment-simulation.test.ts`, with a seeded generator, so that a run never fails by chance. Section 12: 2,000 experiments without a difference, looked at 60 times, for shares of 1%, 5%, 30%, 99% and a skewed sum, each at 50/50, 80/20, 90/10 and 95/5: at most 5% ever say Better or Worse. With five variants: at most 5% name any. With a true difference equal to the smallest: at least 78% say Better by the planned size. Under a minute in all: draw the units of each look, not one by one.
- [ ] **Step 3:** Failing tests, `experiment-words.test.ts`: each row of the table of sentences; B.6 in its order, balance first, then the minimums; "fewer" where less is wished for and it is better; no forbidden word in any; `splitChange` for each case of EX-041, among them a condition above the split that values one of its parameters, a default that changed, and variants in another order.
- [ ] **Step 4:** Run: `npm run build:shared && INLET_TEST_SLOT=1 npx vitest run test/unit/experiment` in `apps/api`. Expected: FAIL. Implement.
- [ ] **Step 5:** The tables, `npm run db:generate -- --name experiments`, IDs (`analyticsExperiment: 'aex'`), the error codes of 7.2 with their statuses, `INLET_ANALYTICS_EXPERIMENTS_MAX` (500, 1 to 10,000) and `INLET_ANALYTICS_EXPERIMENTS_RUNNING_MAX` (20, 1 to 200). `global.ts` hashes every file of `clickhouse/`, not the first alone.
- [ ] **Step 6:** Run the three files, `event-store`, `migrations`, `upgrade-*`, `analytics-retention`, `analytics-erasure`: PASS. Commit.

### Task 2: Experiments, their source and their end

**Files:**
- Create: `apps/api/src/services/experiments/{experiments,runs,source,activity,draft}.ts`, `apps/api/src/routes/experiments.ts`, `test/integration/experiments.test.ts`, `test/integration/experiments-source.test.ts`, `test/setup/experiments.ts` (a project with a config database, a published split, an analytics database and a clock)
- Modify: `services/config-{publish,databases,draft}.ts`, `routes/config-{draft,publish}.ts`, `routes/config.ts`, `services/analytics-catalog.ts` (`setBlocked`, `deleteEventName`), `services/analytics.ts` (`analyticsDeletionImpact`), `services/notifications.ts`, `services/analytics-slack-message.ts`, `app.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:

```ts
// runs.ts
export type FrozenRun = { definition: ExperimentDefinition; key: string; unit: 'installation' | 'user'; control: string;
  variants: { key: string; weight: number }[]; salt: string | null;   // null: the application assigns
  activation: number | null;                                          // event IDs, resolved at the start
  metrics: { key: string; role: 'primary' | 'guardrail' | 'secondary'; metric: ExperimentMetric; events: { name: string; id: number }[]; funnel?: AnalyticsFunnelDefinition; addedAt?: string; endedAt?: string }[] };
export function startExperiment(ctx, access, principal, body: { revision: number; given?: { value: number; variance?: number; unitsPerDay: number } }, nowMs?: number): Promise<ExperimentSummary>;
export function endRun(tx: Db, run: RunRow, end: { reason: EndReason; at: Date; cutoff?: boolean; version?: number; actor?: Principal }): Promise<void>;
export function decideExperiment(ctx, access, principal, body: { decision: 'ship' | 'control' | 'none'; variant?: string; reason: string }): Promise<ExperimentSummary>;
export function endOverdueRuns(ctx: AppContext, nowMs?: number): Promise<number>;      // EX-033, every minute, needs no event store
// source.ts
export function sourceChanged(tx: Db, change: { configDatabaseId: string; version: number | null; previous: ConfigTemplate | null; next: ConfigTemplate | null; at: Date }): Promise<void>;
export function experimentWarnings(ctx, principal, configDatabaseId: string, previous: ConfigTemplate | null, next: ConfigTemplate): Promise<{ experimentId: string | null; name: string | null; effect: 'ends' | 'marks'; message: string }[]>;
export function eventGone(tx: Db, databaseKey: number, name: string, how: 'deleted' | 'blocked', at: Date): Promise<void>;   // EX-025
// activity.ts
export function recordExperimentActivity(tx: Db, run: { experimentId: string; runId: number | null }, kind: ExperimentActivityKind, details: object, actor?: Principal): Promise<number>;  // and the delivery, when the kind is announced
```

  `EndReason` is `'hand' | 'decided' | 'longest' | 'split_changed' | 'config_unpublished' | 'config_deleted' | 'event_deleted' | 'event_blocked'`. `cutoff` sets `cutoff_at`: only units whose window had closed by then count.

**Routes**, under `/v1/analytics-databases/{id}`: those of section 7 but for `/plan`, `/results` and the exports, which are Task 4's. `GET /experiments` takes `state`, `archived`, `query` (name, hypothesis, reason), `event` (the running ones that read it, for the dialogs of AN-056 and AN-059) and a cursor, and answers `unmeasured` beside them: the splits of active versions, in config databases its reader may read, that no running experiment measures (EX-062). The validation, the publication, the rollback and the difference of a config database gain `experimentWarnings` beside `warnings`.

- [ ] **Step 1:** Failing tests, `experiments.test.ts`:

```ts
it('goes from state to state by the table of EX-002 and no other way');
it('refuses, by path, what sections 6.1 to 6.3 do not allow');
//  a funnel that is open, of the other unit, or that begins with app_installed; Came back before day 2 or past the window;
//  a filter on anything but platform, platformVersion, appVersion, country and installAttribution; a control that is no variant
it('fixes what EX-003 names while a run goes on, by every route, and lets the name, the hypothesis and the secondary metrics change');
it('takes a secondary metric added during a run from then on, and says so');
it('starts one of two that are started at once on one key, and names it to the other');       // Review Focus 3
it('holds the limits of EX-004, and those the operator sets');
it('keeps the decision of each run when another begins, and marks one that goes against the verdict');
it('deletes with the exact name, and never while it runs; the impact of the database names those running');
it('refuses a window longer than what storage surely keeps (experiment_window_too_long)');      // keptDays().min < window + 2
it('gives each credential and role what the matrix of 7.1 does, and a publishable key nothing');
it('hides the rules and the values of the split from who may not read the config database (EX-078)');
```

- [ ] **Step 2:** Failing tests, `experiments-source.test.ts`:

```ts
it('takes the key, the variants, the weights, the order, the unit and the salt of the active version');
it('refuses a split that is not published, or with a variant of weight 0');
it('refuses a key that an earlier version drew otherwise, and takes it after a redraw (experiment_key_reused)');
//  another salt, other weights, other variants, another order, another unit; and, for an application's test, an earlier run
it.each(['weights', 'order', 'a variant', 'the unit', 'the salt', 'the key', 'its removal', 'a rollback', 'unpublish', 'the deletion of the config database'])(
  'ends the run at the instant of %s, in the same transaction, with the version and the cutoff');
it('cuts off a run ended by hand whose units still wait, and lets one that is finished be');
it('marks and does not end for a population, a value, a default, or a condition control falls to');
it('warns of each before, in the validation, the difference and the answer, without the name to who may not read the experiment');
it('ends the metric whose event was deleted or blocked, and the run when it is the primary metric or the activation');
it('ships a variant into the draft at 100% with the others at 0, population, values and salt kept, and publishes nothing');
it('redraws with a new salt and a new key, which is refused when a version or another split has it');
it('announces an end by a publication or by its duration, as a kind that can be switched off, without a figure or a name of a variant');
```

- [ ] **Step 3:** Run both: FAIL. Implement. `sourceChanged` is called in `createVersion`, `unpublish` and `deleteConfigDatabase`, after the version is written, with the transaction's `now()`. Ship and redraw go through `changeDraft`. The kinds of an analytics database join `SWITCHABLE` as `analyticsKinds`, `analytics_data_health` first, and `renderAnalytics` respects it.
- [ ] **Step 4:** Run both, every `config-*`, `slack-notifications`, `analytics-catalog`, `deletion`, `roles`, `openapi`: PASS. Commit.

### Task 3: Enrolment and counting

**Files:**
- Create: `apps/api/src/services/experiments/{pass,enrol,measure,interruptions}.ts`, `test/integration/experiments-{enrolment,counting,erasure}.test.ts`, `test/unit/experiments-draw.test.ts`
- Modify: `services/analytics-{worker,slots,erasure,query}.ts`, `packages/shared/src/analytics-core.ts` only if a default belongs there

**Interfaces:**
- Consumes: Task 1; the rows of `analytics_experiment_runs`, which its tests write themselves until Task 2 is merged; `endOverdueRuns` of Task 2, added to the worker at the merge.
- Produces:

```ts
export function runExperiments(ctx: AppContext, nowMs?: number): Promise<{ counted: number }>;   // the worker's pass: hourly, and each 30 s for refresh_asked_at
export type Units = { sql: string; params: SqlParams };   // rows (unit, variant, at, event, until, session_id, …) a measure is taken for
export function unitValuesSql(units: Units, metrics: FrozenRun['metrics'], of: { unit: 'installation' | 'user'; scope: FilterScope; skipFirst: boolean; days: { from: string; to: string } }): string[];  // one row per unit and metric: value, raw, capped
export function drawnVariantSql(unit: string, salt: string, variants: { key: string; weight: number }[], p: SqlParams): string;
QuerySlots.prototype.tryBackground(): (() => void) | null;   // a slot when nobody waits and more than one is free; never waits
```

**The pass, for each analytics database with a run that is not finished,** under `pg_try_advisory_xact_lock(hashtext('inlet.experiments'), key)`:
1. *Interruptions.* More than 24 hours since the run's `read_at`: one is recorded from then to now, `store_away`. 24 hours on end in which refusals for rate outnumber the events accepted (`analytics_dropped_counts`): `events_refused`.
2. *From which week.* The earliest week holding an event received since `read_through`, less ten minutes: the partitions with a part written since, from `system.parts`, then the exact week among them. All reads below start there; the first pass of a run starts at the run's start, drops what the partition of its number may hold, and marks the units that carried the key before (`known_before`), once.
3. *Assign* (B.1, 1): per unit, the earliest event in `[s, e)` that carries the key, with the drawn variant for a split or any of the run's for an application's test. `other_variant_at`: the latest with another one.
4. *Enrol* (B.1, 2 and 3): the same event, or the earliest activation at or after it. `passes` is the filters and `fresh` the installation installed since `s`, both read on that event.
5. *Count.* `n` is the run's `counted_batch`. Due: `passes`, and `counted_in > n`, and the window ended before `cutoff_at` if there is one, and mature: at `enrolled + window + 2 days`, or 2 days after the end of an interruption that touches its window, if later. A unit that enrolled before `kept_from` is left out and counted as such. Insert `counted_in = n + 1` for those due; measure **every** unit with `counted_in = n + 1`; then, in one transaction, add the figures, write the day's row and set `counted_batch = n + 1`. A stop anywhere repeats the batch and adds it once.
6. *After.* `judge(tx, run, nowMs)` of Task 4, added there. `finished_at` once the run is ended and no unit waits. Partitions of runs that PostgreSQL does not know, or that finished 30 days ago, are dropped.

- [ ] **Step 1:** Failing test, `experiments-draw.test.ts`: for 2,000 installation IDs and user IDs, some with accents, `drawnVariantSql` in the event store gives what `compileTemplate` does, for weights 5000/5000, 9000/1000 and 1/9999. With the salt `abcdefgh12345678`, the buckets of `0192f5a0-0000-7000-8000-000000000001`, `user-42` and `Zoé` are 8996, 637 and 5888.
- [ ] **Step 2:** Failing tests, `experiments-enrolment.test.ts`, events through `ingestAnalyticsBatch`, the clock passed in:

```ts
it('assigns by the first event with the drawn variant, and nobody by an event with another');
it('keeps the first variant of a test the application assigns, and counts who is seen in both');
it('enrols at the first activation at or after the assignment, and not before it');
it('leaves out background events, servers, the test installation and, for installations, ephemeral ones; takes ephemeral ones for user IDs');
it('tests the filters, and a new installation, on the event that enrols');
it('moves an enrolment earlier for a late event, an activation of an untouched week included, and never once counted');
it('shows the share of units that had the variant before the run');
it('enrols nobody twice over 40 days where storage keeps 20');
it('enrols after a redraw only those whose device sends the new key');
```

- [ ] **Step 3:** Failing tests, `experiments-counting.test.ts`:

```ts
it('counts a unit with a window of seven days on day nine and not before, and shows it waiting on day six');
it('measures the six kinds by EX-020 and EX-021, zero for who did nothing');
//  the enrolling event left out when it is the activation; the same instant ordered by event ID; a purchase sent by a backend;
//  days of 24 hours from the enrolment; a cap; a funnel's own window inside the unit's
it('reads a crash by its session and at its own time, sent at the next launch before sign-in included, and takes only who reported crashes');
it('adds each unit once when it stops after the mark, before the figures, or after them');      // Review Focus 1, at each of the three
it('adds each unit once when PostgreSQL goes back to an earlier batch, and starts clean under a number used before');  // Review Focus 2
it('leaves out who was still followed at a cutoff, and who enrolled after it, when the publication comes during a pass');  // Review Focus 5
it('counts nobody as having done nothing after three days without the event store');
it('leaves out, and says, whom retention took the events of');
it('keeps the first fifty versions and countries of a run, and the others together');
it('takes no slot while one or none is free, and never makes a reader wait');
it('forgets every unit 30 days after the last was counted, and keeps the figures');
```

- [ ] **Step 4:** Failing tests, `experiments-erasure.test.ts`: an installation's and a user ID's enrolments go with their events, past figures stay equal to the byte; an erasure recorded during a pass leaves none behind; no statement in `system.mutations` names an ID; a unit that comes back is a new one. The erasure worker takes the same advisory lock, and waits for its next tick when a pass has it.
- [ ] **Step 5:** Run the four: FAIL. Implement. One statement for all the metrics of a run that read named events, one for each funnel, one for crash-free. Event IDs are ordered as the funnels do, by `UUIDToNum`. The statements that write go through `store.command` with `max_execution_time` 25, and by day instead of by week when one is refused for its size.
- [ ] **Step 6:** Run the four, every `analytics-*` and `event-store`: PASS. Commit.

### Task 4: Plan, results and verdict

**Files:**
- Create: `apps/api/src/services/experiments/{plan,results,judge,causes,export}.ts`, `test/integration/experiments-{plan,results}.test.ts`
- Modify: `routes/experiments.ts`, `routes/config.ts`, `services/experiments/{runs,pass}.ts`, `test/load/` (new `experiments-budgets.test.ts`, behind `INLET_LOAD`)

**Interfaces:**
- Consumes: `unitValuesSql`, `Units` (Task 3); `startExperiment`, `recordExperimentActivity` (Task 2); all of Task 1.
- Produces: `planExperiment(ctx, database, principal, definition, signal?): Promise<PlanAnswer>`, with what was measured beside the three choices, so that the page computes again without asking while a slider moves; `experimentResults(ctx, access, run?: number, by?: Segment): Promise<ExperimentResults>`; `judge(tx: Db, run: RunRow, nowMs: number): Promise<void>`; `exportExperiment`, `exportExperiments` as JSON or CSV.

**Routes:** `POST /experiments/plan`; `GET …/results?run&by`, `POST …/results/refresh`; `GET …/export?format`; `GET /experiments/export?format` (EX-063); `GET /v1/config-databases/{id}/experiments`, those its reader may read, with the sentence of each.

- [ ] **Step 1:** Failing tests, `experiments-plan.test.ts`:

```ts
it('measures 28 days of units, each followed for the window, by the code that counts a run');
it('gives a tenth, a fifth and two fifths side by side, in units of each variant and in days');
it('takes the units that carry the key when the split has been live for a week, and otherwise everybody the filters let through, and says which');
it('says past 90 days that the question cannot be answered, and what could; and refuses nothing');
it('takes the two figures by hand where nothing was ever sent, and calls the plan a guess');
it('proposes a cap at the 99th percentile, and the longest duration');
it('says for what share of events the param to sum is no number');                              // Review Focus 4
it('warns of a live parameter of the split, and of more than a tenth that already had the variant');
it('fixes the planned size at the start, and starts with 5,000 when there is no plan');
it('takes one slot of its caller, and answers analytics_unavailable without the event store, or starts with figures given by hand');
```

- [ ] **Step 2:** Failing tests, `experiments-results.test.ts`:

```ts
it('answers the sentence first, then the reasons for doubt, then the figures');
it('gives counts alone below the minimums, on every route');
it('puts "Do not read this result" in the place of the verdict for 4,890 and 4,120, and not for 5,020 and 4,980; once a day');
it('finds the causes it can: crash-free that differs, a variant absent from a platform or a version, an activation only one variant has, setExperiment called late');
it('divides the 5% by the variants beside control for the primary metric and the guardrails, and not for the others');
it('gives the secondary metrics no verdict, and a segment neither a verdict nor a range');
it('has the chart by day as it was known, with the versions, the publications, the interruptions and the day of the planned size');
it('shows the last result with its time while the event store is away');
it('announces a verdict once a run, a failed balance once, each harmed guardrail once, and nothing that is switched off');
it('keeps what was decided with the verdict, the figures and the range of that moment');
it('exports no unit, and neutralises a formula in a CSV');
it('marks one decided 30 days ago whose split is still published');
```

- [ ] **Step 3:** Run: FAIL. Implement. `judge` computes from the figures alone. The chart's range of a day is the one of the figures up to that day.
- [ ] **Step 4:** The budgets of 9.4, `experiments-budgets.test.ts`: 20 runs of 100,000 units and seven metrics; the pass under 5 minutes, the results under 300 ms, the plan under 10 s. The volume is inserted by the event store itself, as `analytics-volume.ts` does.
- [ ] **Step 5:** Run both, the four of Task 3, `openapi`: PASS. Commit.

### Task 5: On screen

**Files:**
- Create: `apps/web/src/components/experiments/{panel,list,editor,plan,experiment,metric-table,chart,decide}.tsx`, `apps/web/src/lib/experiments.ts`, `e2e/ui/experiments.spec.ts`
- Modify: `pages/analytics-database.tsx` (a panel of Insights, after Cohorts), `components/notify-panel.tsx`, `components/analytics-{events,funnels}.tsx`, `components/config/{conditions-list,condition-editor,publish-dialog,history-tab}.tsx`, `docs/screenshots`

- [ ] **Step 1:** Failing specs: journey 5.1 from a split to a started experiment in the five questions of 8.1, without leaving the keyboard; the plan answering beside the editor as it is written, and the three choices; the verdict as the largest text, then what qualifies it, then the rest in the order of 8.1; a failed balance with its figures folded; the chart with its table; deciding, shipping, and the draft that waits in the config database; Reshuffle with a new key when EX-003 or EX-014 recommends it; the publish and rollback reviews that say which experiment they end; the dialogs that delete or block an event, naming who reads it; the empty panel with the splits nobody measures; a Viewer who reads everything and changes nothing; the switches of Slack; the link to the funnel and the trend split by the key, each side saying why its figures differ (EX-059).
- [ ] **Step 2:** Implement. The editor computes the plan again with `plannedSize` and `daysToEnrol` from `@inlet/shared`, and asks the server only for what must be measured. Sentences are the server's, never written again here. 390 and 1440 pixels, both themes. Use `DESIGN.md`; the accent is that of analytics.
- [ ] **Step 3:** Run it with the analytics and config specs: PASS. Commit.

### Task 6: Tools, papers and proof

- [ ] **Step 1:** `apps/mcp/src/experiment-tools.ts`, the sixteen of 8.2, with a failing test first for each request, for `delete_experiment` without the exact name, and for the first line of `get_experiment_results`, which is the sentence of the page. Its description says: report the verdict; "too early to tell" is an answer; do not judge from the difference alone (EX-073). `validate_config_draft`, `publish_config`, `rollback_config` and `diff_config` carry `experimentWarnings`. Every route a key may call has a tool or a reason, as `mcp.test.ts` asks of the other types.
- [ ] **Step 2:** Acceptance, `test/integration/experiments-acceptance.test.ts` and `e2e/api/experiments-acceptance.spec.ts`: each criterion of section 12 that no test above names, and the whole of journeys 5.1 to 5.5; among them a split live for a week in an application on `inlet-sdk` 0.6.0, measured without a new version of it.
- [ ] **Step 3:** The load of Task 4 on the container, and the image before on the migrated databases, both stores.
- [ ] **Step 4:** `docs/{USING-INLET,API,MCP,DEPLOYMENT,GAPS,ROADMAP,DECISIONS}.md` (section 42), `docs/openapi.json`, `README.md`, the PRDs in `docs/prd` and in Notion with the amendments below. `docs/prd/in-app-messages.md` says that the statistics are there.
- [ ] **Step 5:** The full suites on a clean clone, the final review, one round of fixes.

## Coverage

| Requirement | Task |
| --- | --- |
| EX-001 to EX-006 | 1, 2, 5 |
| EX-010 to EX-012 | 2, 3 |
| EX-013 to EX-017 | 3, 4 (the share of EX-014), 5 |
| EX-020 to EX-024 | 3, 4 (the cap of EX-024) |
| EX-025 | 2, 5 |
| EX-030 to EX-033 | 4, 2 (the end by duration), 5 |
| EX-040, EX-043, EX-044 | 4, 1 |
| EX-041 | 1, 2, 3 |
| EX-042 | 3, 4 |
| EX-050 to EX-058 | 1, 4, 5 |
| EX-059, EX-062, EX-063 | 2, 4, 5 |
| EX-060, EX-061 | 2, 5 |
| EX-070, EX-071 | 2, 4 |
| EX-072, EX-073 | 2, 6 |
| EX-074 to EX-076 | 3 |
| EX-077, EX-078 | 4, 2 |
| RC-130, AN-056, AN-059, AN-190 | 2, 5, 6 |
| Sections 9.4, 11, 12, Appendix B | 1, 3, 4, 6 |

## Decided here, confirmed by the owner on January 2, 2027

Each changes a line of the PRD, in Task 6.

1. **No filter on locale.** EX-016 offers one as a filter of UX Analytics, which has none. A split can already target a locale in Remote Config.
2. **Came back starts at day 2.** Day 1 holds the enrolment itself, so that nearly everybody would have come back.
3. **The plan reads 28 days and one window more.** Units of the last days cannot be followed for a whole window yet.
4. **The decision belongs to the run.** EX-002 keeps the decision of earlier runs; section 9.3 had put it on the experiment, where the next one would replace it.
5. **The figures also keep the day of enrolment,** for the second view of EX-057.
6. **A publisher who cannot read the experiment** is told that one would end, without its name.
