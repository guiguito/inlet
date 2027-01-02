import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { ExperimentSegment } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { analyticsDatabases, analyticsPendingErasures, type AnalyticsDatabaseRow } from '../../db/schema.js';
import { analyticsExperimentDays, analyticsExperimentFigures as figures, analyticsExperimentRuns as runs, analyticsExperiments, type RunRow } from '../../db/schema-experiments.js';
import { ApiError } from '../../lib/errors.js';
import { eventStoreTime, localDay } from '../analytics-derive.js';
import { addDays, inBackground, invalidateReadSkip, mondayOf, oldestKeptDay, readSkip, resolveEventNames, SqlParams, zonedMidnight, type FilterScope } from '../analytics-query.js';
import { errorName } from '../email/provider-clients.js';
import { activateSql, assignSql, batchSql, DAY_MS, divide, eachWeek, eventsOf, HOUR_MS, knownBeforeSql, LATE_MS, lockEnrolments, markDueSql, markLostSql, standingSql, type Days, type Piece, type RunRead, type Statement } from './enrol.js';
import { findInterruptions, recordInterruption } from './interruptions.js';
import { judge } from './judge.js';
import { unitValuesSql, withEventIds } from './measure.js';

/**
 * The hourly pass of experiments (EX-017, EX-074 to EX-076): finds the units of each run in the events, and adds each to the run's figures
 * in PostgreSQL once, when its window has closed.
 *
 * How once is kept, between two stores that share no transaction: the units that are due are marked with the number of the next batch in
 * the event store; every unit that has this number is measured; and one transaction adds what was measured and makes the number the last
 * one counted. A stop before it repeats the same batch, and after it there is nothing to repeat. PostgreSQL restored from an older backup
 * asks again for the batches it has forgotten.
 *
 * Between the events a pass reads and that transaction, a publication may end the run, retention may drop a week, an event may be deleted
 * and its metric end with it. The transaction reads all of it again, under the run's lock and no other, and adds nothing when any has
 * changed: the next pass measures the batch anew, unless the run is finished.
 */

/** EX-074. Somebody who asks for results does not wait for it. */
const EVERY_MS = HOUR_MS;
/** An insert is in the event store this long after the received time it carries, at the very most. */
const LANDING_MS = 10 * 60_000;
/** AN-014: how far after its received time an event may say it happened. */
const AHEAD_MS = 5 * 60_000;
/** EX-076: how long a finished run names its units. */
const KEPT_MS = 30 * DAY_MS;
/** How long a database is left to its erasures after a pass, when there are any: two ticks of theirs. */
const GAP_MS = 60_000;
/** A statement may wait for its slot this long after the age it names was computed, and more. */
const SLOT_MS = 60_000;
/** Section 9.3: the app versions and countries of a run that have figures of their own, and what the figures of the others are under. */
export const SEGMENT_VALUES = 50;
export const OTHER_VALUES = '*';

/** What a pass read is no longer so. */
class RunChanged extends Error {}
class Stopped extends Error {}

/**
 * What this process remembers of a run whose last pass did not end: when it failed, when the event store last answered, and how far a
 * first pass had come. After a restart it is tried at once and begins again, and a day of failures before it is taken for one without the
 * event store, which only makes its units wait.
 */
type Unfinished = { failedMs?: number; answeredMs?: number; first?: First };
/** The events received before `sinceMs` were read, up to each of these days, which are still to read. */
type First = { sinceMs: number; known: string; assigned: string; activated: string };
const unfinished = new Map<string, Unfinished>();
/** When the pass last let go of each database. */
const released = new Map<number, number>();

/** With its start: a number may be given again. */
function unfinishedOf(run: Pick<RunRow, 'id' | 'startedAt'>): Unfinished {
  const key = `${run.id}|${run.startedAt.getTime()}`;
  if (!unfinished.has(key)) unfinished.set(key, {});
  return unfinished.get(key)!;
}
const forget = (run: RunRow) => unfinished.delete(`${run.id}|${run.startedAt.getTime()}`);

/** Nothing to be had from the event store now: the next tick asks again. After any other failure, an hour. */
const notNow = (error: unknown) => error instanceof ApiError && ['analytics_unavailable', 'analytics_busy'].includes(error.code);

/** One statement at a time, each in a slot that leaves another free. */
type Background = { query: <Row>(sql: string, params?: Record<string, unknown>) => Promise<Row[]>; command: (sql: string, params?: Record<string, unknown>) => Promise<void> };

/** `now` is asked again at each database: one pass may take longer than an event takes to land. */
export async function runExperiments(ctx: AppContext, now: () => number = Date.now, stopped: () => boolean = () => false): Promise<{ counted: number }> {
  if (!ctx.eventStore?.readySinceStart) return { counted: 0 };
  const go = () => {
    if (stopped()) throw new Stopped();
  };
  const store: Background = {
    query: (text, params) => (go(), inBackground(ctx, (events, settings) => events.query(text, params, settings))),
    command: (text, params) => (go(), inBackground(ctx, (events, settings) => events.command(text, params, settings))),
  };
  const due = await ctx.db
    .select({ id: runs.id, startedAt: runs.startedAt, refreshAskedAt: analyticsExperiments.refreshAskedAt, database: analyticsDatabases })
    .from(runs)
    .innerJoin(analyticsDatabases, eq(analyticsDatabases.id, runs.analyticsDatabaseId))
    .innerJoin(analyticsExperiments, eq(analyticsExperiments.id, runs.experimentId))
    .where(and(isNull(runs.finishedAt), or(isNull(runs.readAt), lte(runs.readAt, new Date(now() - EVERY_MS)), gt(analyticsExperiments.refreshAskedAt, runs.readAt))))
    .orderBy(asc(runs.id));
  // One that failed waits for its hour, unless somebody has asked for its results since.
  const ready = due.filter((row) => {
    const failedMs = unfinishedOf(row).failedMs ?? -Infinity;
    return now() >= failedMs + EVERY_MS || (row.refreshAskedAt !== null && row.refreshAskedAt.getTime() > failedMs);
  });
  let counted = 0;
  for (const database of new Map(ready.map((row) => [row.database.id, row.database])).values()) {
    const mine = ready.filter((row) => row.database.id === database.id);
    try {
      if (now() < (released.get(database.key) ?? -Infinity) + GAP_MS && (await erasing(ctx.db, database.key))) continue;
      // Held by a transaction that does nothing else: what is written commits run by run, and no row stays locked while the events are read.
      counted += await ctx.db.transaction(async (tx) => {
        // A server that ends idle transactions would end the lock with it.
        await tx.execute(sql`set local idle_in_transaction_session_timeout = 0`);
        if (!(await lockEnrolments(tx, database.key))) return 0;
        try {
          return await countDatabase(ctx, store, database.id, mine.map((row) => row.id), now);
        } finally {
          released.set(database.key, now());
        }
      });
    } catch (error) {
      if (error instanceof Stopped) return { counted };
      if (!notNow(error)) for (const row of mine) unfinishedOf(row).failedMs = now();
      report(ctx, error, { analyticsDatabaseId: database.id });
    }
  }
  await forgetRuns(ctx, now()).catch((error: unknown) => report(ctx, error, {}));
  return { counted };
}

/** Never the message: that of a failed query has its parameters, which may be somebody's ID. */
function report(ctx: AppContext, error: unknown, about: Record<string, unknown>): void {
  const reason = error instanceof ApiError ? error.code : errorName((error as { cause?: unknown }).cause ?? error);
  ctx.log.warn({ ...about, error: reason }, 'the experiments could not be counted; the next pass does it');
}

/** Whether an erasure has work left in a database; `undeleted`, rows to delete and not only files to wait for. */
async function erasing(db: Db, databaseKey: number, undeleted = false): Promise<boolean> {
  const rows = await db.select({ id: analyticsPendingErasures.id }).from(analyticsPendingErasures).where(and(eq(analyticsPendingErasures.databaseKey, databaseKey), undeleted ? isNull(analyticsPendingErasures.deletedAt) : undefined)).limit(1);
  return rows.length > 0;
}

async function countDatabase(ctx: AppContext, store: Background, databaseId: string, ids: number[], now: () => number): Promise<number> {
  // Before anything is read: what is received from here on is the next pass's.
  const nowMs = now();
  const [database] = await ctx.db.select().from(analyticsDatabases).where(eq(analyticsDatabases.id, databaseId));
  if (!database) return 0;
  // Read under the lock: an erasure asked for from now on deletes after this pass what it writes.
  invalidateReadSkip(database.key);
  const scope: FilterScope = { databaseKey: database.key, skip: await readSkip(ctx, database.key) };
  // Whole weeks go, and the store tells it where PostgreSQL is older than the last it dropped.
  const oldest = await oldestKeptDay(store, database, {});
  const rows = await ctx.db.select().from(runs).where(and(inArray(runs.id, ids), isNull(runs.finishedAt))).orderBy(asc(runs.id));
  // The store has answered. Said before anything else may fail, so that neither this pass nor the next takes a failure for an outage.
  const interruptions = new Map<number, RunRead['interruptions']>();
  for (const run of rows) {
    const left = unfinishedOf(run);
    interruptions.set(run.id, await findInterruptions(ctx.db, run, nowMs, left.answeredMs));
    left.answeredMs = nowMs;
  }
  // What people being erased have sent since they asked is read again once their rows are gone, and their new enrolments with them.
  const { erasingSince } = scope.skip;
  const throughMs = erasingSince === null ? nowMs : Math.min(nowMs, Date.parse(`${erasingSince.replace(' ', 'T')}Z`));
  const since = Math.min(...rows.map((run) => run.readThrough?.getTime() ?? unfinishedOf(run).first?.sinceMs ?? Infinity));
  const from = since === Infinity ? null : await earliestDay(store, database.key, since - LANDING_MS, now());
  const pass = { store, database, scope, oldest, from, nowMs, throughMs, interruptions };
  let counted = 0;
  for (const run of rows) {
    try {
      counted += await countRun(ctx, pass, run);
    } catch (error) {
      // For the others either.
      if (error instanceof Stopped || notNow(error)) throw error;
      if (error instanceof RunChanged) ctx.log.info({ runId: run.id }, 'an experiment changed while it was counted; the next pass does it');
      else {
        unfinishedOf(run).failedMs = now();
        report(ctx, error, { runId: run.id });
      }
    }
    // It does not wait for the other runs, which are still due once it has had its turn.
    if (await erasing(ctx.db, database.key, true)) break;
  }
  return counted;
}

/** The earliest day that holds an event received since. Whatever moved a unit is on it or after, and so is what follows from that. */
async function earliestDay(store: Background, databaseKey: number, sinceMs: number, nowMs: number): Promise<string | null> {
  // By the age of the parts on the event store's own clock, which need not be this server's. A merge makes an old part new: the events say.
  const parts = await store.query<{ id: string }>(
    `SELECT DISTINCT partition_id AS id FROM system.parts
     WHERE database = currentDatabase() AND table = 'events' AND active AND startsWith(partition_id, {prefix:String}) AND modification_time >= now() - toIntervalSecond({age:UInt32})`,
    { prefix: `${databaseKey}-`, age: Math.ceil((nowMs - sinceMs + SLOT_MS) / 1000) },
  );
  if (parts.length === 0) return null;
  const [row] = await store.query<{ day: string; n: string }>(
    `SELECT toString(min(local_day)) AS day, count() AS n FROM events
     WHERE database_key = {key:UInt32} AND _partition_id IN {ids:Array(String)} AND received_time >= {since:DateTime64(3, 'UTC')}`,
    { key: databaseKey, ids: parts.map((part) => part.id), since: eventStoreTime(sinceMs) },
  );
  return Number(row!.n) > 0 ? row!.day : null;
}

type Pass = { store: Background; database: AnalyticsDatabaseRow; scope: FilterScope; oldest: string | null; from: string | null; nowMs: number; throughMs: number; interruptions: Map<number, RunRead['interruptions']> };

async function countRun(ctx: AppContext, pass: Pass, run: RunRow): Promise<number> {
  const { store, database, scope, oldest, nowMs, throughMs } = pass;
  const { timezone } = database;
  const read: RunRead = { run, scope, timezone, interruptions: pass.interruptions.get(run.id)! };
  const write = ({ sql: text, params }: Statement) => store.command(text, params.values);
  const begun = localDay(run.startedAt.getTime(), timezone);

  let first: First | null = null;
  if (run.readThrough === null) {
    const left = unfinishedOf(run);
    if (!left.first) {
      // Nothing of this run is in a figure. What is there is of another, whose number PostgreSQL gave again, or of a process that stopped.
      await dropRun(store, `${run.databaseKey}-${run.id}`);
      left.first = { sinceMs: throughMs, known: '', assigned: begun, activated: begun };
    }
    first = left.first;
    first.sinceMs = Math.min(first.sinceMs, throughMs);
    if (oldest !== null) await eachWeek({ from: latest(oldest, first.known), to: begun }, async (days) => {
      await write(knownBeforeSql(read, days));
      first!.known = addDays(days.to, 1);
    });
  }
  // A first pass that failed goes on where it was, or from where events have come since. Later ones have only these.
  const fromDay = (next: string | undefined) => latest(begun, [next, pass.from].flatMap((day) => day ?? []).sort()[0]!);
  if (first || pass.from !== null) {
    const to = localDay(Math.min(nowMs + AHEAD_MS, run.endedAt?.getTime() ?? Infinity), timezone);
    const days: Days = { from: fromDay(first?.assigned), to };
    await eachWeek(days, async (week) => {
      await write(assignSql(read, week));
      if (first) first.assigned = latest(first.assigned, addDays(week.to, 1));
    });
    const { activation } = run.frozen;
    if (activation) {
      const id = activation.id || (await currentId(ctx.db, run.databaseKey, activation.name));
      // Whoever this pass assigned is there by now, in whatever week.
      if (id !== null) await eachWeek({ from: fromDay(first?.activated), to }, async (week) => {
        await write(activateSql(read, week, id));
        if (first) first.activated = latest(first.activated, addDays(week.to, 1));
      });
    }
  }

  const keptFrom = oldest === null ? null : mondayOf(oldest);
  if (keptFrom !== null) await write(markLostSql(read, keptFrom));
  await write(markDueSql(read, nowMs));
  const batch = await measureBatch(ctx, pass, read);
  const number = batch.units > 0 ? run.countedBatch + 1 : run.countedBatch;
  const standing = standingSql(read, number);
  const byVariant = await store.query<Standing>(standing.sql, standing.params.values);

  await ctx.db.transaction(async (tx) => {
    const [now] = await tx.select({ run: runs, keptFrom: analyticsDatabases.keptFrom }).from(runs).innerJoin(analyticsDatabases, eq(analyticsDatabases.id, runs.analyticsDatabaseId)).where(eq(runs.id, run.id)).for('update', { of: runs });
    if (!now || readOf(now.run, now.keptFrom) !== readOf(run, database.keptFrom)) throw new RunChanged();
    await addFigures(tx, run.id, batch.rows);
    await writeDay(tx, run, localDay(nowMs, timezone), byVariant);
    const lost = byVariant.filter((row) => Number(row.lost) > 0).map((row) => Number(row.lost_from));
    if (lost.length > 0 && keptFrom !== null) await recordInterruption(tx, run.id, 'retention', new Date(Math.min(...lost)), new Date(zonedMidnight(keptFrom, timezone)));
    const over = run.endedAt !== null && byVariant.every((row) => Number(row.waiting) === 0) && (run.endReason === 'event_deleted' || nowMs >= lastComes(run.endedAt.getTime(), read.interruptions));
    await tx.update(runs).set({ countedBatch: number, readThrough: new Date(throughMs), readAt: new Date(nowMs), ...(over ? { finishedAt: new Date(nowMs) } : {}) }).where(eq(runs.id, run.id));
    // Last, since a run that has just finished is judged as one.
    await judge(tx, run, nowMs);
  });
  forget(run);
  return batch.units;
}

const latest = (a: string, b: string) => (a > b ? a : b);

/** Until when an event of the last days of a run may come, and with it a unit to wait for: as for the last events of a unit (EX-042). */
function lastComes(endedMs: number, interruptions: RunRead['interruptions']): number {
  const touching = interruptions.filter(({ from }) => from.getTime() <= endedMs + LATE_MS);
  return Math.max(endedMs, ...touching.map(({ to }) => to.getTime())) + LATE_MS;
}

/** All that decides who counts and what is measured, in one text to compare. */
const readOf = ({ endedAt, endReason, cutoffAt, finishedAt, countedBatch, readThrough, frozen }: RunRow, keptFrom: string | null) =>
  JSON.stringify([endedAt, endReason, cutoffAt, finishedAt, countedBatch, readThrough, frozen, keptFrom]);

async function currentId(db: Db, databaseKey: number, name: string): Promise<number | null> {
  const status = (await resolveEventNames(db, databaseKey, [name])).get(name);
  return status?.status === 'current' ? status.id : null;
}

// --- The batch --------------------------------------------------------------------------------------

type Figure = typeof figures.$inferInsert;
type FigureRow = { metric: string; variant: string; segment: ExperimentSegment; val: string; day: string; units: string; total: number; squares: number; raw_total: number; capped_units: string };

/** Every unit marked with the number of the next batch, whichever pass marked it, as rows to add. */
async function measureBatch(ctx: AppContext, { store, scope, database, nowMs }: Pass, read: RunRead): Promise<{ units: number; rows: Figure[] }> {
  const { run, timezone } = read;
  const p = new SqlParams();
  const [about] = await store.query<{ n: string; first: string; latest: string; last: string }>(
    `SELECT count() AS n, toString(min(enrolled_on)) AS first, toString(max(enrolled_on)) AS latest, toUnixTimestamp64Milli(max(until)) AS last FROM (${batchSql(read, nowMs, p)})`,
    p.values,
  );
  const units = Number(about!.n);
  if (units === 0) return { units, rows: [] };
  const metrics = await withEventIds(ctx.db, database.key, run.frozen.metrics.filter((metric) => metric.endedAt === undefined));
  const last = localDay(Number(about!.last), timezone);
  const named = await namedValues(ctx.db, store, read, nowMs);

  const statementsOf = (piece: Piece, params: SqlParams) =>
    unitValuesSql({ sql: batchSql(read, nowMs, params, piece), params }, metrics, { unit: run.frozen.unit, scope, skipFirst: run.frozen.activation !== null, ...eventsOf(read, piece, last) });
  /** One of the statements; where it is too much, it is asked again of smaller pieces, which read fewer events each. */
  const measure = async (piece: Piece, at: number): Promise<FigureRow[]> => {
    const params = new SqlParams();
    const statement = statementsOf(piece, params)[at]!;
    const own = (column: string, values: string[]) => `if(has(${params.add(values, 'Array(String)')}, ${column}), ${column}, ${params.add(OTHER_VALUES, 'String')})`;
    const groups = `[('all', ''), ('platform', platform), ('appVersion', ${own('app_version', named.appVersion)}), ('country', ${own('country', named.country)}), ('installs', if(fresh = 1, 'new', 'returning')), ('enrolledOn', toString(enrolled_on))]`;
    try {
      return await store.query<FigureRow>(
        `SELECT metric, variant, g.1 AS segment, g.2 AS val, toString(matured_on) AS day, count() AS units, sum(value) AS total, sum(value * value) AS squares, sum(raw) AS raw_total, sum(capped) AS capped_units
         FROM (${statement}) ARRAY JOIN ${groups} AS g
         GROUP BY metric, variant, segment, val, day`,
        params.values,
      );
    } catch (error) {
      const smaller = error instanceof ApiError && error.code === 'query_limit_exceeded' ? divide(piece) : [];
      if (smaller.length === 0) throw error;
      const rows: FigureRow[] = [];
      for (const one of smaller) rows.push(...(await measure(one, at)));
      return rows;
    }
  };
  const whole: Piece = { from: about!.first, to: about!.latest };
  const rows: FigureRow[] = [];
  for (let at = 0; at < statementsOf(whole, new SqlParams()).length; at += 1) rows.push(...(await measure(whole, at)));

  const sums = new Map<string, Figure>();
  for (const row of rows) {
    const key = JSON.stringify([row.metric, row.variant, row.segment, row.val, row.day]);
    const sum = sums.get(key) ?? { runId: run.id, metric: row.metric, variant: row.variant, segment: row.segment, value: row.val, day: row.day, units: 0, sum: 0, squares: 0, rawSum: 0, capped: 0 };
    sums.set(key, { ...sum, units: sum.units + Number(row.units), sum: sum.sum + row.total, squares: sum.squares + row.squares, rawSum: sum.rawSum + row.raw_total, capped: sum.capped! + Number(row.capped_units) });
  }
  return { units, rows: [...sums.values()] };
}

/** The first fifty of the run: those that have figures, then the most frequent of this batch. */
async function namedValues(db: Db, store: Background, read: RunRead, nowMs: number): Promise<{ appVersion: string[]; country: string[] }> {
  const segments = ['appVersion', 'country'] as const;
  const held = await db.selectDistinct({ segment: figures.segment, value: figures.value }).from(figures).where(and(eq(figures.runId, read.run.id), inArray(figures.segment, [...segments])));
  const p = new SqlParams();
  const limit = p.add(SEGMENT_VALUES, 'UInt32');
  const heldOf = (segment: (typeof segments)[number]) => held.filter((row) => row.segment === segment && row.value !== OTHER_VALUES).map((row) => row.value);
  const seen = await store.query<{ segment: string; val: string }>(
    `SELECT g.1 AS segment, g.2 AS val FROM (${batchSql(read, nowMs, p)})
     ARRAY JOIN [('appVersion', app_version), ('country', country)] AS g
     WHERE NOT has(if(segment = 'appVersion', ${p.add(heldOf('appVersion'), 'Array(String)')}, ${p.add(heldOf('country'), 'Array(String)')}), val)
     GROUP BY segment, val ORDER BY count() DESC, val LIMIT ${limit} BY segment`,
    p.values,
  );
  const first = (segment: (typeof segments)[number]) => [...heldOf(segment), ...seen.filter((row) => row.segment === segment).map((row) => row.val)].slice(0, SEGMENT_VALUES);
  return { appVersion: first('appVersion'), country: first('country') };
}

async function addFigures(tx: Db, runId: number, rows: Figure[]): Promise<void> {
  const added = (column: keyof typeof figures.$inferSelect, name: string) => sql`${figures[column]} + ${sql.raw(`excluded.${name}`)}`;
  for (let at = 0; at < rows.length; at += 1000) {
    await tx
      .insert(figures)
      .values(rows.slice(at, at + 1000))
      .onConflictDoUpdate({
        target: [figures.runId, figures.metric, figures.variant, figures.segment, figures.value, figures.day],
        set: { units: added('units', 'units'), sum: added('sum', 'sum'), squares: added('squares', 'squares'), rawSum: added('rawSum', 'raw_sum'), capped: added('capped', 'capped') },
      });
  }
}

type Standing = { variant: string; enrolled: string; waiting: string; left_out: string; other_variant: string; known_before: string; lost: string; lost_from: string };

/** How the run stands today. The probability of the day is not of this pass. */
async function writeDay(tx: Db, run: RunRow, day: string, rows: Standing[]): Promise<void> {
  for (const { key: variant } of run.frozen.variants) {
    const row = rows.find((one) => one.variant === variant);
    const counts = { enrolled: Number(row?.enrolled ?? 0), waiting: Number(row?.waiting ?? 0), leftOut: Number(row?.left_out ?? 0), otherVariant: Number(row?.other_variant ?? 0), knownBefore: Number(row?.known_before ?? 0) };
    await tx.insert(analyticsExperimentDays).values({ runId: run.id, variant, day, ...counts }).onConflictDoUpdate({ target: [analyticsExperimentDays.runId, analyticsExperimentDays.variant, analyticsExperimentDays.day], set: counts });
  }
}

// --- What is forgotten (EX-076) ---------------------------------------------------------------------

const dropRun = (store: Pick<Background, 'command'>, partition: string) => store.command('ALTER TABLE experiment_enrolments DROP PARTITION ID {partition:String}', { partition });

/**
 * The units of a run that finished 30 days ago, and of one that PostgreSQL does not know: deleted, or younger than the backup it was
 * restored from. The event store is asked first, so that a run that begins meanwhile is known. It reads no event, and takes no slot.
 */
async function forgetRuns(ctx: AppContext, nowMs: number): Promise<void> {
  const store = ctx.eventStore!;
  const held = await store.query<{ id: string }>(`SELECT DISTINCT partition_id AS id FROM system.parts WHERE database = currentDatabase() AND table = 'experiment_enrolments' AND active`);
  if (held.length === 0) return;
  const kept = await ctx.db.select({ key: runs.databaseKey, id: runs.id }).from(runs).where(or(isNull(runs.finishedAt), gt(runs.finishedAt, new Date(nowMs - KEPT_MS))));
  const known = new Set(kept.map((run) => `${run.key}-${run.id}`));
  for (const { id } of held) if (!known.has(id)) await dropRun(store, id);
}
