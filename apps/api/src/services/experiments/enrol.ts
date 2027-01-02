import { sql } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import type { RunRow } from '../../db/schema-experiments.js';
import { ApiError } from '../../lib/errors.js';
import { eventStoreTime } from '../analytics-derive.js';
import { addDays, compileFilters, daysInRange, mondayOf, SqlParams, type FilterScope } from '../analytics-query.js';

/**
 * Who is enrolled in a run (Experiments EX-012 to EX-017, Appendix B.1), from the events to `experiment_enrolments`.
 *
 * Every statement adds rows, and the table keeps the minimum of each column: to read the same events twice changes nothing, and a stop
 * anywhere is mended by the next pass. What a run's end, its cutoff or its storage leaves out is therefore never written but for one
 * case (`markLostSql`): it is asked again at every read, of the run as it is then.
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** B.1, 4: what lets late events arrive. */
export const LATE_MS = 2 * DAY_MS;
/** What a day of a batch too large for one statement is divided into. */
const PARTS = 16;

/** `counted_in` of a unit that is in no figure yet, and of one that never will be because retention took its events (EX-022). */
const UNCOUNTED = 'toUInt32(4294967295)';
export const LOST_BATCH = 0;

const NEVER = "toDateTime64('2299-12-31 23:59:59.999', 3, 'UTC')";
const EPOCH = "toDateTime64(0, 3, 'UTC')";
const NO_EVENT = "toFixedString('', 16)";
const NO_UUID = "toUUID('00000000-0000-0000-0000-000000000000')";
const NOT_ASSIGNED = `(${NEVER}, ${NO_EVENT}, '')`;
const NOT_ENROLLED = `(${NEVER}, ${NO_EVENT}, toUInt8(0), toDate(0), '', '', '', toUInt8(0), ${NO_UUID})`;
const TIME = "DateTime64(3, 'UTC')";

/** What every statement of one run is written from. */
export type RunRead = { run: RunRow; scope: FilterScope; timezone: string; interruptions: { from: Date; to: Date }[] };
export type Days = { from: string; to: string };
type Unit = 'installation' | 'user';

export const unitColumn = (unit: Unit) => (unit === 'user' ? 'user_id' : 'installation_id');

/** One at a time with the erasures of the database, whose deletes would miss a row written meanwhile (EX-076). False: the other has it. */
export async function lockEnrolments(tx: Db, databaseKey: number): Promise<boolean> {
  const { rows } = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext('inlet.experiments'), ${databaseKey}) as locked`);
  return rows[0]!.locked;
}

// --- The draw (Remote Config B.3) ---------------------------------------------------------------

/** `bucket` of `config-evaluate.ts`: the first four bytes of SHA-256, the highest first. */
export const bucketSql = (unit: string, salt: string, p: SqlParams): string => `reinterpretAsUInt32(reverse(substring(SHA256(concat(${p.add(salt, 'String')}, ':v:', toString(${unit}))), 1, 4))) % 10000`;

export function drawnVariantSql(unit: string, salt: string, variants: { key: string; weight: number }[], p: SqlParams): string {
  const bucket = bucketSql(unit, salt, p);
  let bound = 0;
  const cases = variants.slice(0, -1).map(({ key, weight }) => `${bucket} < ${p.add((bound += weight), 'UInt32')}, ${p.add(key, 'String')}`);
  return `multiIf(${[...cases, p.add(variants.at(-1)!.key, 'String')].join(', ')})`;
}

// --- The events of a run -------------------------------------------------------------------------

/** B.1: neither background events, nor those of a server or test installation, nor, when the unit is the installation, of an ephemeral one. */
function rowsOf({ run, scope }: RunRead, days: Days, p: SqlParams): string {
  return [
    `database_key = ${p.add(scope.databaseKey, 'UInt32')}`,
    `local_day BETWEEN ${p.add(days.from, 'Date')} AND ${p.add(days.to, 'Date')}`,
    `platform != 'server' AND installation_kind = 'device'`,
    run.frozen.unit === 'user' ? `user_id != ''` : 'NOT ephemeral',
    scope.skip.events(p),
  ].join(' AND ');
}

const duringRun = (run: RunRow, p: SqlParams) =>
  [`effective_time >= ${p.add(eventStoreTime(run.startedAt.getTime()), TIME)}`, ...(run.endedAt ? [`effective_time < ${p.add(eventStoreTime(run.endedAt.getTime()), TIME)}`] : [])].join(' AND ');

/**
 * The `enrolled` of an event: whether it passes the filters (EX-016), and what the figures are divided by, all read on it.
 *
 * An installation is new unless its record says it is older. An insert writes the events before the record, so the record of a first event
 * may not be there yet: "new" is then almost always right, and where it is not, the next pass reads the event again (`LANDING_MS`) and
 * the minimum keeps its zero. The other way round, a zero written too soon would stay.
 */
function enrolledBy(read: RunRead, p: SqlParams): string {
  const fresh = freshSql(read, p);
  return `(effective_time, UUIDToNum(event_id), toUInt8(${passesSql(read, p, fresh)}), local_day, toString(platform), toString(app_version), toString(country), toUInt8(${fresh}), ifNull(session_id, ${NO_UUID}))`;
}

const freshSql = ({ run, scope }: RunRead, p: SqlParams) => `(installation_id NOT IN (SELECT installation_id FROM installation_index WHERE database_key = ${p.add(scope.databaseKey, 'UInt32')} AND ${scope.skip.installations(p)}
      GROUP BY installation_id HAVING max(has_qualifying) = 1 AND min(install).time < ${p.add(eventStoreTime(run.startedAt.getTime()), TIME)}))`;

const passesSql = ({ run: { frozen: { definition } }, scope }: RunRead, p: SqlParams, fresh: string) => `(${compileFilters(definition.filters, p, scope)})${definition.newInstallations ? ` AND ${fresh}` : ''}`;

const variantOn = (key: string) => `toString(experiment_variants[indexOf(experiment_keys, ${key})])`;

/** Whether a unit may be assigned this variant (EX-012): the one it was drawn into, or any of those of a test the application assigns. */
const validVariant = ({ frozen }: RunRow, p: SqlParams) =>
  frozen.salt === null ? `variant IN ${p.add(frozen.variants.map((variant) => variant.key), 'Array(String)')}` : `variant = ${drawnVariantSql('unit', frozen.salt, frozen.variants, p)}`;

/** A row for each unit `from` gives, and in every column it does not know what loses against any real value (0002_experiments.sql). */
function insertRows({ run }: RunRead, p: SqlParams, from: string, columns: { assigned?: string; enrolled?: string; other?: string; known?: string; batch?: string }): string {
  return `INSERT INTO experiment_enrolments
    SELECT ${p.add(run.databaseKey, 'UInt32')}, ${p.add(run.id, 'UInt32')}, ${run.frozen.unit === 'user' ? `${NO_UUID}, unit` : `unit, ''`},
      ${columns.assigned ?? NOT_ASSIGNED}, ${columns.enrolled ?? NOT_ENROLLED}, ${columns.other ?? EPOCH}, ${columns.known ?? 'toUInt8(0)'}, ${columns.batch ?? UNCOUNTED}
    FROM (${from})`;
}

/** The run's units, one row each: `a` assigned, `en` enrolled, `other`, `known`, `batch`. Those of a pending erasure are not there. */
export function enrolmentsSql({ run, scope }: RunRead, p: SqlParams): string {
  const unit = unitColumn(run.frozen.unit);
  return `SELECT ${unit} AS unit, min(assigned) AS a, min(enrolled) AS en, max(other_variant_at) AS other, max(known_before) AS known, min(counted_in) AS batch
    FROM experiment_enrolments
    WHERE database_key = ${p.add(run.databaseKey, 'UInt32')} AND run = ${p.add(run.id, 'UInt32')} AND ${scope.skip.installations(p)} AND ${scope.skip.users(p)}
    GROUP BY ${unit}`;
}

export type Statement = { sql: string; params: SqlParams };

/** EX-014: who carried the key, with a variant of theirs, before the run. */
export function knownBeforeSql(read: RunRead, days: Days): Statement {
  const params = new SqlParams();
  const { run } = read;
  const key = params.add(run.experimentKey, 'String');
  const from = `SELECT unit FROM (
      SELECT ${unitColumn(run.frozen.unit)} AS unit, ${variantOn(key)} AS variant FROM events
      WHERE ${rowsOf(read, days, params)} AND has(experiment_keys, ${key}) AND effective_time < ${params.add(eventStoreTime(run.startedAt.getTime()), TIME)}
      GROUP BY unit, variant)
    WHERE ${validVariant(run, params)} GROUP BY unit`;
  return { sql: insertRows(read, params, from, { known: 'toUInt8(1)' }), params };
}

/**
 * B.1, 1, and without an activation event 2 and 3: each unit's earliest event that carries the key with a variant that may assign it, and
 * the latest with another. What the table holds of these units is read with the events, because the variant of a test the application
 * assigns is that of the first event of all, and because a unit that was counted is not moved any more (EX-017).
 */
export function assignSql(read: RunRead, days: Days): Statement {
  const params = new SqlParams();
  const { run } = read;
  const key = params.add(run.experimentKey, 'String');
  const from = `SELECT unit, min(first) AS a, min(entry) AS en, min(batch) <= ${params.add(run.countedBatch, 'UInt32')} AS counted,
      arrayMax(arrayMap(x -> if(x.1 = a.3, ${EPOCH}, x.2), groupArray((variant, last)))) AS other
    FROM (
      SELECT unit, variant, if(valid, earliest, ${NOT_ASSIGNED}) AS first, if(valid, entering, ${NOT_ENROLLED}) AS entry, last, ${UNCOUNTED} AS batch, 1 AS seen
      FROM (
        SELECT unit, variant, earliest, entering, last, ${validVariant(run, params)} AS valid FROM (
          SELECT ${unitColumn(run.frozen.unit)} AS unit, ${variantOn(key)} AS variant, min((effective_time, UUIDToNum(event_id), ${variantOn(key)})) AS earliest,
            ${run.frozen.activation ? NOT_ENROLLED : `min(${enrolledBy(read, params)})`} AS entering, max(effective_time) AS last
          FROM events
          WHERE ${rowsOf(read, days, params)} AND ${duringRun(run, params)} AND has(experiment_keys, ${key})
          GROUP BY unit, variant))
      UNION ALL
      SELECT unit, a.3, a, ${NOT_ENROLLED}, a.1, batch, 0 FROM (${enrolmentsSql(read, params)}) WHERE a.1 < ${NEVER})
    GROUP BY unit HAVING max(seen) = 1`;
  return { sql: insertRows(read, params, from, { assigned: `if(counted, ${NOT_ASSIGNED}, a)`, enrolled: `if(counted, ${NOT_ENROLLED}, en)`, other: 'other' }), params };
}

/** B.1, 2 and 3, with an activation event: its earliest at or after the assignment. */
export function activateSql(read: RunRead, days: Days, activationId: number): Statement {
  const params = new SqlParams();
  const { run } = read;
  const from = `SELECT unit, min(entry) AS en
    FROM (SELECT ${unitColumn(run.frozen.unit)} AS who, ${enrolledBy(read, params)} AS entry FROM events
          WHERE ${rowsOf(read, days, params)} AND ${duringRun(run, params)} AND event_name_id = ${params.add(activationId, 'UInt32')}) AS e
    INNER JOIN (SELECT unit, a FROM (${enrolmentsSql(read, params)}) WHERE a.1 < ${NEVER} AND batch > ${params.add(run.countedBatch, 'UInt32')}) AS s ON e.who = s.unit
    WHERE (entry.1, entry.2) >= (a.1, a.2)
    GROUP BY unit`;
  return { sql: insertRows(read, params, from, { enrolled: 'en' }), params };
}

/** Some of the units, as a condition on their events. */
export type Only = (p: SqlParams) => string;

/** What enrols in a run that never was. `carried`: the events that carry its key. With an activation event, only those of it. */
export type Enrolling = { carried: boolean; activationId: number | null };
const enrollingSql = ({ run }: RunRead, { carried, activationId }: Enrolling, p: SqlParams) =>
  [...(carried ? [`has(experiment_keys, ${p.add(run.experimentKey, 'String')})`] : []), ...(activationId === null ? [] : [`event_name_id = ${p.add(activationId, 'UInt32')}`])].map((one) => ` AND ${one}`).join('');

/**
 * For a sample: how many units `by` may enrol, and the place of the last of the first `size` of them, which there is where they are more.
 * By their ID, which is random: what the event store sorts them by within an event and a day, so that it reads theirs alone. User IDs are
 * an application's own, and are ranked by a hash of them. `filtered`: only who passes the filters at some event, as whoever enrols does.
 *
 * It asks for no column that the event store does not keep by day, so that it reads those and not every event.
 */
export function placesSql(read: RunRead, days: Days, params: SqlParams, by: Enrolling, size: number, filtered: boolean): string {
  const { run, scope } = read;
  const passes = filtered ? ` AND ${passesSql(read, params, run.frozen.definition.newInstallations ? freshSql(read, params) : '')}` : '';
  return `SELECT count() AS n, toString(groupArraySorted(${size})(place)[${size}]) AS last FROM (
    SELECT ${placeOf(run.frozen.unit)} AS place FROM events
    WHERE database_key = ${params.add(scope.databaseKey, 'UInt32')} AND local_day BETWEEN ${params.add(days.from, 'Date')} AND ${params.add(days.to, 'Date')}
      AND installation_kind = 'device' AND platform != 'server'${run.frozen.unit === 'user' ? ` AND user_id != ''` : ''}${enrollingSql(read, by, params)}${passes}
    GROUP BY place)`;
}

const placeOf = (unit: Unit) => (unit === 'user' ? 'cityHash64(user_id)' : 'installation_id');
/** The units up to a place. */
export const upTo = (unit: Unit, last: string): Only => (p) => `${placeOf(unit)} <= ${p.add(last, unit === 'user' ? 'UInt64' : 'UUID')}`;

/**
 * For the plan (EX-030): the units that `run`, which never was, would have enrolled over its days, as `batchSql` gives those of a batch.
 * `carried`: by the events that carry its key with a variant of theirs. Otherwise by any, or by those of its activation event.
 */
export function pastUnitsSql(read: RunRead, days: Days, params: SqlParams, { only, ...by }: Enrolling & { only: Only }): string {
  const { carried } = by;
  const { run } = read;
  const { value, unit } = run.frozen.definition.window;
  const key = params.add(run.experimentKey, 'String');
  return `SELECT unit, '' AS variant, en.1 AS at, en.2 AS event, en.1 + toIntervalHour(${params.add(value * (unit === 'day' ? 24 : 1), 'UInt32')}) AS until, en.9 AS session_id, en.4 AS enrolled_on
    FROM (SELECT unit, min(entry) AS en
      FROM (SELECT ${unitColumn(run.frozen.unit)} AS unit, ${carried ? variantOn(key) : `''`} AS variant, min(${enrolledBy(read, params)}) AS entry
            FROM events WHERE ${rowsOf(read, days, params)} AND ${only(params)} AND ${duringRun(run, params)}${enrollingSql(read, by, params)} GROUP BY unit, variant)
      ${carried ? `WHERE ${validVariant(run, params)}` : ''}
      GROUP BY unit)
    WHERE en.3 = 1`;
}

/** EX-014: when a unit carried the key with a variant of theirs, first and last. */
export function carriersSql(read: RunRead, days: Days, params: SqlParams, only: Only): string {
  const { run } = read;
  const key = params.add(run.experimentKey, 'String');
  return `SELECT unit, min(earliest) AS first, max(latest) AS last
    FROM (SELECT ${unitColumn(run.frozen.unit)} AS unit, ${variantOn(key)} AS variant, min(effective_time) AS earliest, max(effective_time) AS latest
          FROM events WHERE ${rowsOf(read, days, params)} AND ${only(params)} AND has(experiment_keys, ${key}) GROUP BY unit, variant)
    WHERE ${validVariant(run, params)} GROUP BY unit`;
}

/** EX-040, for a test the application assigns: of the units assigned on a day, those that had sent an event that day at least so many seconds before one with the key. */
export function lateCallsSql(read: RunRead, day: string, seconds: number, p: SqlParams): string {
  const { run } = read;
  const unit = unitColumn(run.frozen.unit);
  const assigned = `SELECT unit FROM (${enrolmentsSql(read, p)}) WHERE a.1 < ${NEVER} AND toDate(a.1, ${p.add(read.timezone, 'String')}) = ${p.add(day, 'Date')}`;
  return `SELECT count() AS n, countIf(began + toIntervalSecond(${p.add(seconds, 'UInt32')}) <= carried) AS late
    FROM (SELECT min(effective_time) AS began, minIf(effective_time, has(experiment_keys, ${p.add(run.experimentKey, 'String')})) AS carried
          FROM events WHERE ${rowsOf(read, { from: day, to: day }, p)} AND ${duringRun(run, p)} AND ${unit} IN (${assigned}) GROUP BY ${unit})`;
}

// --- Who counts -----------------------------------------------------------------------------------

/**
 * The units that enrolled before the run ended and pass its filters. Beside the columns of `enrolmentsSql`: `until`, the end of the window;
 * `matured`, when it counts; and `within`, false for who was still followed at a cutoff (EX-041), or not counted when the run lost the
 * events it reads (EX-025).
 */
function followedSql(read: RunRead, p: SqlParams): string {
  const { run, interruptions } = read;
  const { value, unit } = run.frozen.definition.window;
  const hours = value * (unit === 'day' ? 24 : 1);
  const time = (at: Date) => p.add(eventStoreTime(at.getTime()), TIME);
  const late = `toIntervalMillisecond(${LATE_MS})`;
  // EX-042, the two days of late events included: what the devices kept through an interruption comes after it.
  const waits = interruptions.map(({ from, to }) => `if(en.1 <= ${time(to)} AND until + ${late} >= ${time(from)}, ${time(to)} + ${late}, ${EPOCH})`);
  const within = run.endReason === 'event_deleted' ? `batch <= ${p.add(run.countedBatch, 'UInt32')}` : run.cutoffAt ? `until <= ${time(run.cutoffAt)}` : '1';
  return `SELECT *, en.1 + toIntervalHour(${p.add(hours, 'UInt32')}) AS until, greatest(${[`until + ${late}`, ...waits].join(', ')}) AS matured, ${within} AS within
    FROM (${enrolmentsSql(read, p)})
    WHERE en.3 = 1 AND en.1 < ${time(run.endedAt ?? run.longestEndsAt)}`;
}

/** EX-022: who was not counted before retention took the day they enrolled on. Written for good: a later batch must not take them for people who did nothing. */
export function markLostSql(read: RunRead, keptFrom: string): Statement {
  const params = new SqlParams();
  const from = `SELECT unit FROM (${followedSql(read, params)}) WHERE batch > ${params.add(read.run.countedBatch, 'UInt32')} AND en.4 < ${params.add(keptFrom, 'Date')}`;
  return { sql: insertRows(read, params, from, { batch: `toUInt32(${LOST_BATCH})` }), params };
}

/** Who is mature and in no figure joins the next batch, those included whom a later batch had that PostgreSQL has forgotten. */
export function markDueSql(read: RunRead, nowMs: number): Statement {
  const params = new SqlParams();
  const next = params.add(read.run.countedBatch + 1, 'UInt32');
  const from = `SELECT unit FROM (${followedSql(read, params)}) WHERE batch > ${next} AND within AND matured <= ${params.add(eventStoreTime(nowMs), TIME)}`;
  return { sql: insertRows(read, params, from, { batch: next }), params };
}

/** Some units of a batch: those that enrolled on these days, and a sixteenth of them. */
export type Piece = Days & { part?: number };

/** What `column` is for the units of a part. By range where events are sorted by it, so that no other is read. */
function inPart(unit: Unit, column: string, part: number, p: SqlParams): string {
  if (unit === 'user') return `cityHash64(${column}) % ${PARTS} = ${p.add(part, 'UInt32')}`;
  // The event store compares a UUID by its second half first, which in a random one begins anywhere from 8 to b. Any other is at an end.
  const bound = (at: number) => p.add(`00000000-0000-0000-${(0x8000 + at * (0x4000 / PARTS)).toString(16)}-000000000000`, 'UUID');
  return [...(part > 0 ? [`${column} >= ${bound(part)}`] : []), ...(part < PARTS - 1 ? [`${column} < ${bound(part + 1)}`] : [])].join(' AND ');
}

/** A piece that one statement refused, as smaller ones: a day each, and then the parts of the day. None: it is as small as they get. */
export function divide({ from, to, part }: Piece): Piece[] {
  if (from < to) return Array.from({ length: daysInRange({ from, to }) }, (_, n) => ({ from: addDays(from, n), to: addDays(from, n) }));
  return part === undefined ? Array.from({ length: PARTS }, (_, n) => ({ from, to, part: n })) : [];
}

/** What the events of a piece's units have to be: of the days that their windows touch, and of its part. */
export function eventsOf({ run }: RunRead, { from, to, part }: Piece, last: string): { days: Days; only?: Only } {
  const { value, unit } = run.frozen.definition.window;
  // One more, for an hour that the clocks gave back.
  const end = addDays(to, (unit === 'day' ? value : Math.ceil(value / 24)) + 1);
  return { days: { from, to: end < last ? end : last }, ...(part === undefined ? {} : { only: (p) => inPart(run.frozen.unit, unitColumn(run.frozen.unit), part, p) }) };
}

/** The next batch, or a piece of it, as the units a measure is taken for. */
export function batchSql(read: RunRead, nowMs: number, params: SqlParams, piece?: Piece): string {
  // A batch may be measured again under an interruption that was not known when it was marked: never a day to come.
  const day = `toDate(least(matured, ${params.add(eventStoreTime(nowMs), TIME)}), ${params.add(read.timezone, 'String')})`;
  return `SELECT unit, a.3 AS variant, en.1 AS at, en.2 AS event, until, en.9 AS session_id, ${day} AS matured_on,
      en.4 AS enrolled_on, en.5 AS platform, en.6 AS app_version, en.7 AS country, en.8 AS fresh
    FROM (${followedSql(read, params)})
    WHERE batch = ${params.add(read.run.countedBatch + 1, 'UInt32')} AND within${piece ? ` AND en.4 BETWEEN ${params.add(piece.from, 'Date')} AND ${params.add(piece.to, 'Date')}` : ''}${piece?.part === undefined ? '' : ` AND ${inPart(read.run.frozen.unit, 'unit', piece.part, params)}`}`;
}

/** How the run stands once the batches up to `counted` are in the figures, by variant. */
export function standingSql(read: RunRead, counted: number): Statement {
  const params = new SqlParams();
  const left = `batch = ${LOST_BATCH} OR NOT within`;
  return {
    sql: `SELECT a.3 AS variant, count() AS enrolled, countIf(NOT (${left}) AND batch > ${params.add(counted, 'UInt32')}) AS waiting, countIf(${left}) AS left_out,
        countIf(other > a.1) AS other_variant, countIf(known = 1) AS known_before, toUnixTimestamp64Milli(minIf(en.1, batch = ${LOST_BATCH})) AS lost_from, countIf(batch = ${LOST_BATCH}) AS lost
      FROM (${followedSql(read, params)}) GROUP BY variant`,
    params,
  };
}

// --- Days -----------------------------------------------------------------------------------------

/** Runs `work` a week at a time, the oldest first, and a day at a time where a week is too much for one statement. */
export async function eachWeek(days: Days, work: (days: Days) => Promise<void>): Promise<void> {
  for (let from = days.from; from <= days.to; ) {
    const sunday = addDays(mondayOf(from), 6);
    const to = sunday < days.to ? sunday : days.to;
    try {
      await work({ from, to });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'query_limit_exceeded') || from === to) throw error;
      for (let day = from; day <= to; day = addDays(day, 1)) await work({ from: day, to: day });
    }
    from = addDays(to, 1);
  }
}
