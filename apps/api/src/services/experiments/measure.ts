import type { FrozenRun } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { windowMinutes } from '../analytics-funnels.js';
import { addDays, compileFilters, COUNTED_USER, DEVICE_INSTALLATION, namedEventRows, resolveEventNames, type FilterScope, type SqlParams } from '../analytics-query.js';
import { HOUR_MS, unitColumn, type Days, type Only } from './enrol.js';

/**
 * What a unit's value is for each kind of metric (Experiments EX-020 to EX-024), for the units somebody gives: the next batch of a run,
 * or those of the plan. Each statement answers one row for each unit and metric, with every column of the unit beside `metric`, `value`,
 * `raw` (without the cap) and `capped`. Who did nothing has a row of zeros. Who is not measured has none: only crash-free leaves units out.
 */

/** Rows `(unit, variant, at, event, until, session_id, …)`: the enrolling event's time and ID, the end of the window, that event's session. */
export type Units = { sql: string; params: SqlParams };
type Metric = FrozenRun['metrics'][number];

/** AN-043: a session lasts a day at most, so the event that began it is no further back. */
const SESSION_DAYS = 1;
/** Past this a number is a mistake, and its square no number at all. Text, infinity and what is no number are outside it too, and count as zero. */
const NUMBER_MAX = '1e100';

const namesOf = ({ metric, funnel }: Metric): string[] => {
  if (metric.kind === 'funnel') return funnel?.steps.map((step) => step.event) ?? [];
  return metric.kind === 'crashFree' ? ['app_started', 'session_crashed'] : [metric.event];
};

/** The metrics with an ID for each event they read. One that nobody had sent when the run began has none there: it is the name's present one. */
export async function withEventIds(db: Db, databaseKey: number, metrics: FrozenRun['metrics']): Promise<FrozenRun['metrics']> {
  const frozen = (metric: Metric) => metric.events.filter((event) => event.id > 0);
  const missing = metrics.flatMap((metric) => namesOf(metric).filter((name) => !frozen(metric).some((event) => event.name === name)));
  const found = await resolveEventNames(db, databaseKey, missing);
  const present = missing.flatMap((name) => {
    const status = found.get(name);
    return status?.status === 'current' ? [{ name, id: status.id }] : [];
  });
  return metrics.map((metric) => ({ ...metric, events: [...frozen(metric), ...present.filter(({ name }) => namesOf(metric).includes(name) && !frozen(metric).some((event) => event.name === name))] }));
}

export function unitValuesSql(units: Units, metrics: FrozenRun['metrics'], of: { unit: 'installation' | 'user'; scope: FilterScope; skipFirst: boolean; days: Days; only?: Only }): string[] {
  const p = units.params;
  const column = unitColumn(of.unit);
  // EX-021: a background event counts when it names the unit, so nothing is asked of the platform.
  const rows = (from: string, to: string | null) =>
    [
      `database_key = ${p.add(of.scope.databaseKey, 'UInt32')}`,
      to === null ? `local_day >= ${p.add(from, 'Date')}` : `local_day BETWEEN ${p.add(from, 'Date')} AND ${p.add(to, 'Date')}`,
      of.scope.skip.events(p),
    ].join(' AND ');
  // `only`: where the units given are some of many, the events of the others need not be read. Not asked of a crash, which may name nobody.
  const ofUnits = [of.unit === 'user' ? COUNTED_USER : DEVICE_INSTALLATION, ...(of.only ? [of.only(p)] : [])].join(' AND ');
  const idOf = (metric: Metric, name: string) => metric.events.find((event) => event.name === name)?.id ?? null;
  const eventIs = (metric: Metric, name: string) => {
    const id = idOf(metric, name);
    return id === null ? '0' : `(${namedEventRows(name, id, p)})`;
  };

  const statements: string[] = [];
  const named = metrics.flatMap((entry) => (entry.metric.kind === 'funnel' || entry.metric.kind === 'crashFree' ? [] : [{ entry, metric: entry.metric }]));
  if (named.length > 0) {
    const first = of.skipFirst ? '>' : '>=';
    const inWindow = `(t, id) ${first} (at, event) AND t <= until`;
    const read = named.map(({ entry, metric }, at) => {
      const columns = [`${eventIs(entry, metric.event)} AND (${compileFilters(metric.filters, p, of.scope)}) AS c${at}`];
      if (metric.kind === 'sum') {
        const number = `toFloat64OrZero(params[${p.add(metric.param, 'String')}])`;
        columns.push(`if(abs(${number}) < ${NUMBER_MAX}, ${number}, 0) AS x${at}`);
      }
      return {
        columns,
        total:
          metric.kind === 'sum'
            ? `sumIf(x${at}, c${at} AND ${inWindow})`
            : metric.kind === 'returned'
              ? // Day 1 begins at the enrolment, and the end of a day is the beginning of the next.
                `toFloat64(countIf(c${at} AND t >= at + toIntervalHour(${p.add((metric.fromDay - 1) * 24, 'UInt32')}) AND t < at + toIntervalHour(${p.add(metric.toDay * 24, 'UInt32')})))`
              : `toFloat64(countIf(c${at} AND ${inWindow}))`,
        value: metric.kind === 'did' || metric.kind === 'returned' ? `toFloat64(r${at} > 0)` : metric.kind === 'sum' && metric.cap !== undefined ? `least(r${at}, ${p.add(metric.cap, 'Float64')})` : `r${at}`,
      };
    });
    const values = named.map(({ entry }, at) => {
      const shown = read[at]!.value;
      const raw = entry.metric.kind === 'sum' ? `r${at}` : shown;
      return `(${p.add(entry.key, 'String')}, ${shown}, ${raw}, toUInt8(${raw} > ${shown}))`;
    });
    statements.push(`SELECT u.*, m.1 AS metric, m.2 AS value, m.3 AS raw, m.4 AS capped
      FROM (${units.sql}) AS u
      LEFT JOIN (
        SELECT who, ${read.map((one, at) => `${one.total} AS r${at}`).join(', ')}
        FROM (SELECT ${column} AS who, effective_time AS t, UUIDToNum(event_id) AS id, ${read.flatMap((one) => one.columns).join(', ')}
              FROM events
              WHERE ${rows(of.days.from, of.days.to)} AND ${ofUnits} AND event_name_id IN ${p.add(named.flatMap(({ entry, metric }) => idOf(entry, metric.event) ?? []), 'Array(UInt32)')}
                AND (${named.map((_, at) => `c${at}`).join(' OR ')})) AS e
        INNER JOIN (${units.sql}) AS v ON e.who = v.unit
        GROUP BY who) AS d ON d.who = u.unit
      ARRAY JOIN [${values.join(', ')}] AS m`);
  }

  for (const entry of metrics) {
    if (entry.metric.kind === 'funnel' && entry.funnel) {
      const { funnel } = entry;
      const n = funnel.steps.length;
      const global = compileFilters(funnel.filters, p, of.scope);
      const steps = funnel.steps.map((step) => `${eventIs(entry, step.event)} AND (${global}) AND (${compileFilters(step.filters, p, of.scope)})`);
      // AN-083, from the enrolling event on: the first occurrence of step 1 enters, then each step is reached by the earliest occurrence
      // after the one before, within the funnel's own window and the unit's. `s` is the steps reached and when the time is up.
      statements.push(`SELECT u.*, ${p.add(entry.key, 'String')} AS metric, toFloat64(d.reached = ${n}) AS value, value AS raw, toUInt8(0) AS capped
        FROM (${units.sql}) AS u
        LEFT JOIN (
          SELECT who, arrayFold((s, x) -> multiIf(
              s.1 = 0 AND bitTest(x.3, 0), (toUInt8(1), least(x.1 + toIntervalMinute(${p.add(windowMinutes(funnel.window), 'UInt32')}), s.2)),
              s.1 BETWEEN 1 AND ${n - 1} AND x.1 <= s.2 AND bitTest(x.3, s.1), (toUInt8(s.1 + 1), s.2),
              s), arraySort(groupArray((t, id, mask))), (toUInt8(0), any(until))).1 AS reached
          FROM (SELECT ${column} AS who, effective_time AS t, UUIDToNum(event_id) AS id, toUInt16(${steps.map((step, at) => `if(${step}, ${2 ** at}, 0)`).join(' + ')}) AS mask
                FROM events
                WHERE ${rows(of.days.from, of.days.to)} AND ${ofUnits} AND event_name_id IN ${p.add(entry.events.map((event) => event.id), 'Array(UInt32)')} AND mask > 0) AS e
          INNER JOIN (${units.sql}) AS v ON e.who = v.unit
          WHERE (t, id) >= (at, event) AND t <= until
          GROUP BY who) AS d ON d.who = u.unit`);
    }
    if (entry.metric.kind === 'crashFree' && idOf(entry, 'app_started') !== null) {
      const from = addDays(of.days.from, -SESSION_DAYS);
      const crashed = p.add(idOf(entry, 'session_crashed') ?? 0, 'UInt32');
      // EX-023: who reports crashes is known from the first `app_started` of the session that enrolled, before the variant can do anything.
      const reporting = `SELECT assumeNotNull(session_id) FROM events
        WHERE ${rows(from, of.days.to)} AND ${eventIs(entry, 'app_started')} AND installation_kind = 'device' AND platform != 'server' AND session_id IN (SELECT session_id FROM (${units.sql}))
        GROUP BY session_id HAVING argMin(params['crashReporting'] = 'true', (received_time, effective_time))`;
      // Sent at a later start, so neither its own time nor the person it names says whose crash it is: the session does, and `crashedAt`.
      // Of a run found dead (`last_seen`) that is when it was last seen alive, up to a minute before: where it is the session that enrolled, it died afterwards.
      const crashes = `SELECT assumeNotNull(session_id) AS sid, ifNull(parseDateTime64BestEffortOrNull(params['crashedAt'], 3, 'UTC'), effective_time) AS happened, params['kind'] IN ('native', 'unclean-exit') AS last_seen FROM events
        WHERE ${rows(from, null)} AND event_name_id = ${crashed} AND installation_kind != 'test' AND session_id IS NOT NULL`;
      statements.push(`SELECT u.*, ${p.add(entry.key, 'String')} AS metric, toFloat64(u.unit NOT IN (
          SELECT who
          FROM (SELECT ${column} AS who, effective_time AS t, assumeNotNull(session_id) AS seen FROM events
                WHERE ${rows(from, of.days.to)} AND ${ofUnits} AND event_name_id != ${crashed} AND session_id IN (SELECT sid FROM (${crashes}))) AS e
          INNER JOIN (${crashes}) AS c ON e.seen = c.sid
          INNER JOIN (${units.sql}) AS v ON e.who = v.unit
          WHERE (happened >= at OR (e.seen = v.session_id AND last_seen)) AND happened <= until AND t >= at - toIntervalMillisecond(${SESSION_DAYS * 24 * HOUR_MS}) AND t <= until)) AS value, value AS raw, toUInt8(0) AS capped
        FROM (${units.sql}) AS u
        WHERE u.session_id IN (${reporting})`);
    }
  }
  return statements;
}
