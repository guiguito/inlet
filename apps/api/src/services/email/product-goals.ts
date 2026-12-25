import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import { reachesGoal, type Goal } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { analyticsDatabases, emailDatabases, emailSendings, type AnalyticsDatabaseRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { eventStoreTime, localDay } from '../analytics-derive.js';
import { namedEventRows, readSkip, resolveEventNames, runAnalyticsQueryAs, SqlParams, type ReadSkip, type ReadStore } from '../analytics-query.js';
import type { QuerySettings } from '../../db/clickhouse.js';
import { lockEmailDatabase } from './databases.js';
import { earlier, goalReadSince, holdEndingGoals, inWindow, readGoal, stillLinked, windowEnd } from './goals.js';
import { findSending, moveSending, type SendingRow } from './sending-states.js';
import { changeMessages } from './states.js';
import { goalDecidesAt } from './variants.js';

/**
 * Goals on the events of the linked analytics database (EM-627): read from the event store by the user ID of each person, every hour until their time is over. What is found is
 * written where a custom event writes it, so that the figures, the comparisons and their end are those of `goals.ts`.
 *
 * Each reading asks again about everybody, since an event may arrive late and be earlier than the one that is known. It takes a slot of the analytics queries for ten thousand people
 * at a time, never the one kept for people at their screens, and gives it back between two.
 */

const HOUR_MS = 3_600_000;
const PEOPLE = 10_000;
const WRITTEN = 500;
/** ClickHouse takes 128 KB a parameter, and a user ID is up to 128 characters. */
const IN_ONE = 200;
/** Of one question: a parameter that is another for each event makes as many. Past it, the question is asked of half as many people. */
const ROWS = 100_000;
const CALLER = { id: 'worker:email goals', user: false };

type Found = { sending: SendingRow; database: typeof emailDatabases.$inferSelect; target: AnalyticsDatabaseRow | null };

/** The pass, each minute: the goals that nobody has read for an hour, and those that a rule is waiting for. */
export async function refreshProductGoals(ctx: AppContext, stopping: () => boolean = () => false): Promise<void> {
  const s = emailSendings;
  const open: Found[] = await ctx.db.select({ sending: s, database: emailDatabases, target: analyticsDatabases }).from(s).innerJoin(emailDatabases, eq(emailDatabases.id, s.emailDatabaseId)).leftJoin(analyticsDatabases, eq(analyticsDatabases.id, emailDatabases.analyticsDatabaseId))
    .where(and(isNotNull(s.goalUntil), isNull(s.goalFigures), sql`${s.version} -> 'goal' ->> 'source' = 'analytics'`)).orderBy(sql`${s.goalRefreshedAt} nulls first`);
  let answers: boolean | undefined;
  for (const { sending, database, target } of open) {
    if (stopping()) return;
    try {
      if (target === null || !stillLinked(sending, database)) {
        await stopGoal(ctx, sending);
        continue;
      }
      if (!(await isDue(ctx, sending))) continue;
      answers ??= (await ctx.eventStore?.reachable()) ?? false;
      if (!answers) continue;
      await refreshGoal(ctx, sending, target, stopping);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'analytics_unavailable') answers = false;
      // Deleted meanwhile. Any other is tried again at the next pass, and the others have their turn.
      else if (!(error instanceof ApiError) || error.code === 'query_limit_exceeded') ctx.log.error({ err: error, sendingId: sending.id }, 'a goal on a product event could not be read');
    }
  }
}

async function isDue(ctx: AppContext, sending: SendingRow): Promise<boolean> {
  const now = Date.now();
  if (!goalReadSince(sending, new Date(now - HOUR_MS))) return true;
  const decides = await goalDecidesAt(ctx.db, sending);
  return decides !== null && decides.getTime() <= now && !goalReadSince(sending, decides);
}

/** EM-106, EM-627: its analytics database is not the linked one any more. What is known stays, and it says so. */
async function stopGoal(ctx: AppContext, { id, emailDatabaseId }: SendingRow): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, emailDatabaseId);
    const now = await findSending(tx, emailDatabaseId, id, true);
    if (now.goalFigures === null && now.goalUntil !== null) await moveSending(tx, id, [now.state], { goalFigures: { ...(await readGoal(tx, now)), stopped: true } });
  });
}

type Person = { place: number; user: string; started: number; message: string | null; accepted: number | null };

async function refreshGoal(ctx: AppContext, sending: SendingRow, target: AnalyticsDatabaseRow, stopping: () => boolean): Promise<void> {
  const goal = sending.version!.goal!;
  const began = new Date();
  // A name nobody has sent has no events. It may come later, under its ID.
  const name = (await resolveEventNames(ctx.db, target.key, [goal.event])).get(goal.event);
  for (let after = 0; name?.status === 'current'; ) {
    const { rows: people } = await ctx.db.execute<Person>(sql`
      select a.place, c.user_id as user, (extract(epoch from a.started_at) * 1000)::float8 as started, m.id as message, (extract(epoch from m.accepted_at) * 1000)::float8 as accepted
      from email_audience a join email_contacts c on c.id = a.contact_id left join email_messages m on m.sending_id = a.sending_id and m.contact_id = a.contact_id and m.sending_kind in ('issue', 'campaign')
      where a.sending_id = ${sending.id} and a.place > ${after} and a.known_by_user_id and a.started_at is not null and c.user_id is not null order by a.place limit ${PEOPLE}`);
    if (people.length === 0) break;
    const firsts = await firstsOf(ctx, target, name.id, goal, people, stopping);
    if (stopping()) return;
    const did = people.flatMap((person) => {
      const { since, after: later } = firsts.get(person.user) ?? {};
      return since !== undefined || later !== undefined ? [{ ...person, since, later }] : [];
    });
    for (let i = 0; i < did.length; i += WRITTEN) await write(ctx, sending, goal, did.slice(i, i + WRITTEN));
    after = people.at(-1)!.place;
    if (people.length < PEOPLE) break;
  }
  const s = emailSendings;
  await ctx.db.update(s).set({ goalRefreshedAt: began }).where(and(eq(s.id, sending.id), isNull(s.goalFigures), isNotNull(s.goalUntil)));
}

/** The first event that counts, in milliseconds: after the acceptance of the message, and since the release of the wave. */
type Firsts = { after?: number; since?: number };

async function firstsOf(ctx: AppContext, target: AnalyticsDatabaseRow, nameId: number, goal: Goal, people: readonly Person[], stopping: () => boolean): Promise<Map<string, Firsts>> {
  const skip = await readSkip(ctx, target.key);
  for (;;) {
    try {
      const rows = await runAnalyticsQueryAs(ctx, CALLER, 'query', (store, settings) => ask(store, settings, target, nameId, goal, people, skip));
      if (rows !== null) return rows;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      // Every slot was taken by somebody for ten seconds: they go first.
      if (error.code === 'analytics_busy' && !stopping()) {
        await sleep(1_000, undefined, { ref: false });
        continue;
      }
      if (error.code !== 'query_limit_exceeded' || people.length === 1) throw error;
    }
    const half = Math.ceil(people.length / 2);
    const first = await firstsOf(ctx, target, nameId, goal, people.slice(0, half), stopping);
    return new Map([...first, ...(await firstsOf(ctx, target, nameId, goal, people.slice(half), stopping))]);
  }
}

/** A parameter is kept as text there (UX Analytics AN-034): it is read as the value of the goal is written. */
function asWritten(text: string, value: string | number | boolean): string | number | boolean {
  if (typeof value === 'number') return text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : text;
  return typeof value === 'boolean' && (text === 'true' || text === 'false') ? text === 'true' : text;
}

/** Null when more than `ROWS` answer, and there is somebody to leave out. For each value of the parameter apart, so that `reachesGoal` alone says which count. */
async function ask(store: ReadStore, settings: QuerySettings, target: AnalyticsDatabaseRow, nameId: number, goal: Goal, people: readonly Person[], skip: ReadSkip): Promise<Map<string, Firsts> | null> {
  const p = new SqlParams();
  const slices = Array.from({ length: Math.ceil(people.length / IN_ONE) }, (_, i) => people.slice(i * IN_ONE, (i + 1) * IN_ONE));
  const whom = slices.map((some) => `SELECT arrayJoin(arrayZip(${p.add(some.map(({ user }) => user), 'Array(String)')}, ${p.add(some.map(({ accepted }) => Math.floor(accepted ?? 0)), 'Array(Int64)')}, ${p.add(some.map(({ started }) => Math.floor(started)), 'Array(Int64)')})) AS t`).join(' UNION ALL ');
  const starts = people.flatMap(({ started, accepted }) => (accepted === null ? [started] : [started, accepted]));
  const [from, to] = [Math.min(...starts), windowEnd(goal, new Date(Math.max(...starts))).getTime()];
  const window = p.add(goal.windowHours * HOUR_MS, 'Int64');
  const within = (start: string) => `toUnixTimestamp64Milli(minIf(effective_time, ${start} > 0 AND ms > ${start} AND ms <= ${start} + ${window}))`;
  const key = goal.param && p.add(goal.param.key, 'String');
  const rows = await store.query<{ user: string; held: number; value: string; after: string; since: string }>(
    `SELECT user, ${key ? `toUInt8(mapContains(params, ${key}))` : '0'} AS held, ${key ? `params[${key}]` : "''"} AS value, ${within('accepted')} AS after, ${within('started')} AS since
     FROM (SELECT user_id, effective_time, params, toUnixTimestamp64Milli(effective_time) AS ms FROM events
           WHERE database_key = ${p.add(target.key, 'UInt32')} AND ${namedEventRows(goal.event, nameId, p)}
             AND local_day BETWEEN ${p.add(localDay(from, target.timezone), 'Date')} AND ${p.add(localDay(to, target.timezone), 'Date')}
             AND effective_time > ${p.add(eventStoreTime(from), "DateTime64(3, 'UTC')")} AND effective_time <= ${p.add(eventStoreTime(to), "DateTime64(3, 'UTC')")}
             AND user_id IN (SELECT t.1 FROM (${whom})) AND ${skip.events(p)}) AS e
     INNER JOIN (SELECT t.1 AS user, t.2 AS accepted, t.3 AS started FROM (${whom})) AS w ON e.user_id = w.user
     GROUP BY user, held, value HAVING after > 0 OR since > 0 LIMIT ${ROWS + 1}`,
    p.values, settings,
  );
  if (rows.length > ROWS && people.length > 1) return null;
  const found = new Map<string, Firsts>();
  for (const { user, held, value, ...times } of rows) {
    if (!reachesGoal(goal, { name: goal.event, params: goal.param && Number(held) === 1 ? { [goal.param.key]: asWritten(value, goal.param.value) } : {} })) continue;
    const known = found.get(user) ?? {};
    for (const which of ['after', 'since'] as const) {
      const at = Number(times[which]);
      if (at > 0) known[which] = Math.min(known[which] ?? at, at);
    }
    found.set(user, known);
  }
  return found;
}

/** What was found of some people, unless what is known is earlier. In the order of `goalsReached`: the sending when its goal is ending, messages, counters, rows of the audience. */
async function write(ctx: AppContext, { id, emailDatabaseId }: SendingRow, goal: Goal, people: readonly { place: number; message: string | null; since: number | undefined; later: number | undefined }[]): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, emailDatabaseId);
    await holdEndingGoals(tx, sql`select ${id}`);
    if ((await findSending(tx, emailDatabaseId, id)).goalFigures !== null) return;
    const after = new Map(people.flatMap(({ message, later }) => (message !== null && later !== undefined ? [[message, new Date(later)] as const] : [])));
    await changeMessages(tx, [...after.keys()], ({ id: message, acceptedAt, goalReachedAt }) => {
      const at = after.get(message)!;
      return inWindow(goal, acceptedAt, at) && earlier(at, goalReachedAt) ? { goalReachedAt: at } : null;
    });
    const since = people.flatMap(({ place, since: at }) => (at === undefined ? [] : [{ place, at: new Date(at) }]));
    if (since.length > 0) {
      await tx.execute(sql`
        update email_audience a set goal_reached_at = r.at from jsonb_to_recordset(${JSON.stringify(since)}::jsonb) r (place int, at timestamptz)
        where a.sending_id = ${id} and a.place = r.place and (a.goal_reached_at is null or a.goal_reached_at > r.at)`);
    }
  });
}
