import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { TagColor } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { analyticsDatabases, supportConversations, supportTags, users, type AnalyticsDatabaseRow, type SupportDatabaseRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { listAccessibleAnalyticsDatabaseIds, type Principal, type SupportDatabaseAccess } from '../access.js';
import { apiListsTimezone } from '../analytics.js';
import { crashFreeOfVersions, previousWindow, type CrashFree } from '../analytics-overview.js';
import { BESIDE_SLOTS_MS, addDays, besideTheSlots, daysInRange, zonedMidnight } from '../analytics-query.js';
import { invalidField } from '../email/databases.js';
import { placesFor, withinLimit } from './beside.js';
import { selected } from './inbox.js';

/**
 * What the team is shown of how it answers (SU-120 to SU-123), from the measures (measures.ts), so at most a minute late, and the same
 * after the conversations are gone. Days are those of the reader's time zone.
 *
 * **To which day each thing belongs.** What was opened, solved or opened again, to the day it was. The time to first reply, to the day the
 * conversation was opened; the time to solution, to the day it was solved for the last time; an answer to the rating, to the day of the solution it is about.
 *
 * PostgreSQL groups, and hands over the seconds of each group; the percentiles are taken here. Its own would sort them all once more for each
 * way to group them, which takes three times as long over 200,000 measures.
 */

export const REPORT_SPLITS = ['channel', 'tag', 'assignee', 'version'] as const;
export type ReportSplit = (typeof REPORT_SPLITS)[number];
export type ReportQuery = { from: string; to: string; split?: ReportSplit | undefined; timezone: string };

/** Of `count` conversations, half took the median or less, and nine of ten `p90` or less. Seconds, null when there is none. */
export type Times = { count: number; median: number | null; p90: number | null };
/** SU-125: `share` of Yes is null below ten answers. */
export type Rated = { answers: number; share: number | null };
export type SupportFigures = { opened: number; solved: number; reopened: number; firstReply: Times; solution: Times; ratings: Rated };
export type Waiting = { count: number; /** When the wait of the oldest began. */ oldestSince: Date | null };
export type VersionCrashFree = Omit<CrashFree, 'measured' | 'rate'> & { rate: number; database: { id: string; name: string } };

export type SupportReport = {
  range: { from: string; to: string };
  /** As many days, just before. */
  previousRange: { from: string; to: string };
  timezone: string;
  /** When it was read. A change of the last minute may be missing. */
  readAt: Date;
  /** Now, whatever the range: what To answer holds. */
  waiting: Waiting;
  current: SupportFigures;
  previous: SupportFigures;
  /** Each day of the range. */
  days: ({ day: string } & SupportFigures)[];
  /** Null when none was asked for. The most opened first; `more` groups are left out past fifty. */
  split: { by: ReportSplit; more: number; groups: { key: string | null; name: string | null; /** Every other member, for who may not see them apart (SU-123). */ others: boolean; waiting: Waiting; current: SupportFigures; previous: SupportFigures }[] } | null;
  tags: { id: string; name: string; color: TagColor; conversations: number; previous: number }[];
  versions: { version: string; conversations: number; previous: number; /** One for each analytics database that the reader can read and that measures it. */ crashFree: VersionCrashFree[] }[];
  /** An analytics database that the reader can read did not answer in time: `crashFree` may lack something. */
  crashFreeMissing: boolean;
};

const RANGE_MAX_DAYS = 366;
const GROUPS_SHOWN = 50;
const TOP = 10;
/** SU-125. */
const ANSWERS_MIN = 10;
/** Stands for every member but the reader: no user ID is written so. */
const OTHERS = '*';

// --- Counting --------------------------------------------------------------------------------------------------

/** Between the two nearest, as `percentile_cont`. `sorted` from the shortest. */
function percentile(sorted: Float64Array, share: number): number | null {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * share;
  const low = sorted[Math.floor(at)]!;
  return Math.round(low + (sorted[Math.ceil(at)]! - low) * (at % 1));
}

const timesOf = (seconds: number[]): Times => {
  const sorted = Float64Array.from(seconds).sort();
  return { count: sorted.length, median: percentile(sorted, 0.5), p90: percentile(sorted, 0.9) };
};

type Kind = 'opened' | 'solved' | 'reopened' | 'yes' | 'no';
class Tally {
  readonly counts: Record<Kind, number> = { opened: 0, solved: 0, reopened: 0, yes: 0, no: 0 };
  readonly seconds: Record<'opened' | 'solved', number[]> = { opened: [], solved: [] };
  add(kind: Kind, count: number, seconds: number[]): void {
    this.counts[kind] += count;
    if (kind === 'opened' || kind === 'solved') for (const one of seconds) this.seconds[kind].push(one);
  }
  figures(): SupportFigures {
    const { opened, solved, reopened, yes, no } = this.counts;
    const answers = yes + no;
    return { opened, solved, reopened, firstReply: timesOf(this.seconds.opened), solution: timesOf(this.seconds.solved), ratings: { answers, share: answers < ANSWERS_MIN ? null : yes / answers } };
  }
}

type Counted = { key: string | null; day: number; kind: Kind; count: number; seconds: string | null };

/**
 * Everything of the days that begin at `starts`, whose last one is the end, by day and by `key`.
 * Three reads, each of what it needs: a conversation opened before the range may be solved in it, so the last two have no use of the index on the day.
 */
async function count(tx: Db, databaseId: string, starts: Date[], key: SQL): Promise<Counted[]> {
  const bounds = sql`${sql.param(starts.map((start) => start.toISOString()))}::timestamptz[]`;
  const [from, to] = [starts[0]!.toISOString(), starts.at(-1)!.toISOString()];
  const mine = sql`m.support_database_id = ${databaseId} and m.opened_at < ${to}`;
  const inside = (at: SQL) => sql`${at} >= ${from} and ${at} < ${to}`;
  const rows: Counted[] = [];
  for (const query of [
    sql`select ${key} as key, width_bucket(m.opened_at, ${bounds}) as day, 'opened' as kind, count(*)::int as count, string_agg(m.first_reply_seconds::text, ',') as seconds
          from support_measures m where ${mine} and m.opened_at >= ${from} group by 1, 2`,
    sql`select ${key} as key, width_bucket(s.at, ${bounds}) as day, 'solved' as kind, count(*)::int as count, string_agg(case when s.nth = cardinality(m.solved_at) then m.solution_seconds::text end, ',') as seconds
          from support_measures m cross join unnest(m.solved_at) with ordinality as s(at, nth) where ${mine} and ${inside(sql`s.at`)} group by 1, 2`,
    sql`select ${key} as key, width_bucket(o.at, ${bounds}) as day, o.kind, count(*)::int as count, null as seconds
          from support_measures m cross join lateral (select 'reopened' as kind, unnest(m.reopened_at) as at union all select 'yes', unnest(m.rated_yes_at) union all select 'no', unnest(m.rated_no_at)) o
         where ${mine} and (m.reopened_at <> '{}' or m.rated_yes_at <> '{}' or m.rated_no_at <> '{}') and ${inside(sql`o.at`)} group by 1, 2, 3`,
  ]) rows.push(...(await tx.execute<Counted>(query)).rows);
  return rows;
}

/** How a report is split: the value of a measure, and the same of a conversation, for what waits now. */
function splitOf(by: ReportSplit, { role }: SupportDatabaseAccess, principal: Principal): { key: SQL; keyNow: SQL } {
  const c = supportConversations;
  switch (by) {
    case 'channel': return { key: sql`m.channel::text`, keyNow: sql`case when ${c.source} = 'email' then 'email' else 'app' end` };
    // All that it has, so that one read gives the whole and the groups: `keysOf` takes them apart.
    case 'tag': return { key: sql`array_to_string(m.tag_ids, ',')`, keyNow: sql`t.id` };
    case 'version': return { key: sql`m.app_version`, keyNow: sql`${c.appVersion}` };
    case 'assignee': {
      // SU-123: apart to an Admin, and to anybody else themselves alone. Decided here, so that no name of another is read.
      const seen = (id: SQL) => (role === 'admin' ? id : sql`case when ${id} is null or ${id} = ${principal.kind === 'user' ? principal.userId : null} then ${id} else ${OTHERS} end`);
      return { key: seen(sql`m.assignee_id`), keyNow: seen(sql`${c.assigneeId}`) };
    }
  }
}

/** Without a tag, in the group that has none. */
const keysOf = (by: ReportSplit, key: string | null, tags: ReadonlyMap<string, unknown>): (string | null)[] => {
  if (by !== 'tag') return [key];
  // A tag that was deleted names nothing any more.
  const there = key ? key.split(',').filter((id) => tags.has(id)) : [];
  return there.length > 0 ? there : [null];
};

/** Of what To answer holds, by the reader's own view (`selected`). */
async function waitingNow(tx: Db, databaseId: string, key: SQL, isTag: boolean): Promise<Map<string | null, Waiting>> {
  const c = supportConversations;
  const { rows } = await tx.execute<{ key: string | null; count: number; since: string | null }>(sql`
    select ${key} as key, count(*)::int as count, (extract(epoch from min(${c.awaitingSince})) * 1000)::float8 as since
      from ${c} ${isTag ? sql`left join support_conversation_tags g on g.conversation_id = ${c.id} left join lateral (select g.tag_id as id) t on true` : sql``}
     where ${selected(databaseId, null, { view: 'to_answer' })} group by 1`);
  return new Map(rows.map((row) => [row.key, { count: row.count, oldestSince: row.since === null ? null : new Date(Number(row.since)) }]));
}
const NOBODY_WAITS: Waiting = { count: 0, oldestSince: null };

/** SU-122: how many were opened with each, in the range and in the one before. The most of the range first. */
async function top(tx: Db, databaseId: string, [start, from, to]: [Date, Date, Date], key: SQL, each: SQL): Promise<{ key: string; conversations: number; previous: number }[]> {
  const { rows } = await tx.execute<{ key: string; conversations: number; previous: number }>(sql`
    select ${key} as key, (count(*) filter (where m.opened_at >= ${from.toISOString()}))::int as conversations, (count(*) filter (where m.opened_at < ${from.toISOString()}))::int as previous
      from support_measures m ${each} where m.support_database_id = ${databaseId} and m.opened_at >= ${start.toISOString()} and m.opened_at < ${to.toISOString()} and ${key} is not null
     group by 1 having count(*) filter (where m.opened_at >= ${from.toISOString()}) > 0 order by 2 desc, 1 limit ${TOP}`);
  return rows;
}

// --- The report -----------------------------------------------------------------------------------------------------

/** For the whole server: one of a year reads every measure of a database, and the inbox comes first. */
const places = placesFor(2);
const LIMIT_MS = 10_000;

export async function readReport(ctx: AppContext, access: SupportDatabaseAccess, principal: Principal, { from, to, split, timezone }: ReportQuery, gone?: AbortSignal): Promise<SupportReport> {
  const { database } = access;
  if (!apiListsTimezone(timezone)) throw invalidField('timezone', `${timezone} is not a timezone. Use a name such as Europe/Paris.`);
  if (from > to) throw invalidField('to', 'to is on or after from.');
  if (from < '2000-01-01' || to > '2199-12-31') throw invalidField('from', 'A range is within 2000 to 2199.');
  const length = daysInRange({ from, to });
  if (length > RANGE_MAX_DAYS) throw invalidField('from', `A report covers ${RANGE_MAX_DAYS} days at most.`);
  const range = { from, to };
  const previousRange = previousWindow(range);
  // The range before, then this one: the days `1` to `length`, and those after.
  const starts = Array.from({ length: 2 * length + 1 }, (_, at) => new Date(zonedMidnight(addDays(previousRange.from, at), timezone)));
  const [start, middle, end] = [starts[0]!, starts[length]!, starts[2 * length]!];

  const answer = await withinLimit(ctx, { ms: LIMIT_MS, gone, late: 'The report could not be read in time. Try again in a moment, or a shorter range.' }, (among) =>
    among(places)(async (tx, goOn): Promise<Omit<SupportReport, 'versions' | 'crashFreeMissing'> & { versions: Omit<SupportReport['versions'][number], 'crashFree'>[] }> => {
      const totals = { current: new Tally(), previous: new Tally() };
      const days = Array.from({ length }, () => new Tally());
      const groups = new Map<string | null, typeof totals>();
      const tags = new Map((await tx.select({ id: supportTags.id, name: supportTags.name, color: supportTags.color }).from(supportTags).where(eq(supportTags.supportDatabaseId, database.id))).map((tag) => [tag.id, tag]));
      const secondsOf = ({ seconds }: Counted) => (seconds === null ? [] : seconds.split(',').map(Number));
      const splitting = split && splitOf(split, access, principal);
      const isTag = split === 'tag';
      for (const row of await count(tx, database.id, starts, splitting ? splitting.key : sql`null::text`)) {
        const [isCurrent, seconds] = [row.day > length, secondsOf(row)];
        const period = isCurrent ? 'current' : 'previous';
        totals[period].add(row.kind, row.count, seconds);
        if (isCurrent) days[row.day - length - 1]!.add(row.kind, row.count, seconds);
        if (split) for (const key of keysOf(split, row.key, tags)) groupOf(key)[period].add(row.kind, row.count, seconds);
      }
      goOn();
      function groupOf(key: string | null) {
        const group = groups.get(key) ?? { current: new Tally(), previous: new Tally() };
        groups.set(key, group);
        return group;
      }

      const all = await waitingNow(tx, database.id, sql`null::text`, false);
      const waiting = splitting ? await waitingNow(tx, database.id, splitting.keyNow, isTag) : new Map<string | null, Waiting>();
      for (const key of waiting.keys()) groupOf(key);
      const shown = [...groups].sort(([a, x], [b, y]) => y.current.counts.opened - x.current.counts.opened || y.previous.counts.opened - x.previous.counts.opened || (String(a) < String(b) ? -1 : 1));
      const people = split === 'assignee' ? new Map((await tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, shown.flatMap(([key]) => key ?? [])))).map(({ id, name }) => [id, name])) : null;
      // An application may write the version `*`.
      const areOthers = (key: string | null) => split === 'assignee' && key === OTHERS;
      const nameOf = (key: string | null) => (key === null || areOthers(key) ? null : people ? (people.get(key) ?? null) : isTag ? tags.get(key)!.name : key);

      const periods: [Date, Date, Date] = [start, middle, end];
      // Joined to the tags there are, or one that was deleted would take a place of the ten.
      const topTags = await top(tx, database.id, periods, sql`g.id`, sql`cross join unnest(m.tag_ids) as t(id) join support_tags g on g.id = t.id`);
      goOn();
      const versions = await top(tx, database.id, periods, sql`m.app_version`, sql``);
      return {
        range,
        previousRange,
        timezone,
        readAt: new Date(ctx.now()),
        waiting: all.get(null) ?? NOBODY_WAITS,
        current: totals.current.figures(),
        previous: totals.previous.figures(),
        days: days.map((day, at) => ({ day: addDays(from, at), ...day.figures() })),
        split: split
          ? {
              by: split,
              more: Math.max(0, shown.length - GROUPS_SHOWN),
              groups: shown.slice(0, GROUPS_SHOWN).map(([key, group]) => ({ key: areOthers(key) ? null : key, name: nameOf(key), others: areOthers(key), waiting: waiting.get(key) ?? NOBODY_WAITS, current: group.current.figures(), previous: group.previous.figures() })),
            }
          : null,
        tags: topTags.flatMap(({ key, ...counts }) => { const tag = tags.get(key); return tag ? [{ ...tag, ...counts }] : []; }),
        versions: versions.map(({ key, ...counts }) => ({ version: key, ...counts })),
      };
    }),
  );
  // Without a place, nor a connection held: the event store may take its second.
  const { found, missing } = await crashFreeIn(ctx, principal, database, answer.versions.map(({ version }) => version), range, gone);
  return {
    ...answer,
    versions: answer.versions.map((one) => ({ ...one, crashFree: found.flatMap(({ database: { id, name }, rates }) => {
      const { rate, sessions, lowConfidence } = rates.get(one.version) ?? { rate: null, sessions: 0, lowConfidence: false };
      return rate === null ? [] : [{ database: { id, name }, rate, sessions, lowConfidence }];
    }) })),
    crashFreeMissing: missing,
  };
}

/** The event store is down, slow or busy. Anything else is a defect, and is not told as an outage. */
const NO_ANSWER: ReadonlySet<string> = new Set(['analytics_unavailable', 'analytics_busy', 'query_limit_exceeded', 'analytics_not_enabled']);

/** SU-122: of the analytics databases of the project that the reader can read, and of no other, not even that there is one. A second for all of them, as in the context panel. */
async function crashFreeIn(ctx: AppContext, principal: Principal, { projectId }: SupportDatabaseRow, versions: string[], range: { from: string; to: string }, gone?: AbortSignal): Promise<{ found: { database: AnalyticsDatabaseRow; rates: Map<string, CrashFree> }[]; missing: boolean }> {
  if (versions.length === 0) return { found: [], missing: false };
  const a = analyticsDatabases;
  const databases = await ctx.db.select().from(a).where(and(eq(a.projectId, projectId), inArray(a.id, await listAccessibleAnalyticsDatabaseIds(ctx.db, principal)))).orderBy(asc(a.name), asc(a.id));
  const second = AbortSignal.timeout(BESIDE_SLOTS_MS);
  const signal = gone ? AbortSignal.any([second, gone]) : second;
  let missing = false;
  const found = await Promise.all(databases.map(async (database) => {
    try {
      return { database, rates: await crashFreeOfVersions(ctx, database, principal, versions, range, besideTheSlots(database.id), signal) };
    } catch (error) {
      if (!(signal.aborted && error === signal.reason) && !(error instanceof ApiError && NO_ANSWER.has(error.code))) throw error;
      missing = true;
      return { database, rates: new Map<string, CrashFree>() };
    }
  }));
  return { found, missing };
}
