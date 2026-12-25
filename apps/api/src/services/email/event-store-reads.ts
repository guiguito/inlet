import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { QuerySettings } from '../../db/clickhouse.js';
import { emailLists, emailPendingErasures, emailTemplates, type EmailDatabaseRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { eventStoreTime } from '../analytics-derive.js';
import { daysInRange, runAnalyticsQuery } from '../analytics-query.js';
import { instantsOf, readRange, type RangeInput } from './days.js';
import { goneSql, isOutdated, keptSince, OUTDATED } from './event-store.js';
import { INLINE } from './reports.js';

/**
 * What the event store adds to the reports (EM-105): detail by hour, the time to a click, sendings side by side over all that is
 * kept, and recipient domains over time. The only reader of `email_events` (EM-107). Without a store each says what
 * would enable it, and while one is away `analytics_unavailable`; every report of EM-100 goes on working.
 */

export const HISTORY_KINDS = ['transactional', 'confirmation'] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];
const HOURS_DAYS_MOST = 31;

type Row = Record<string, string>;
type Reader = { read: <T extends Row>(select: string, more?: string, params?: Record<string, unknown>) => Promise<T[]> };

/**
 * The bundled stack always names a ClickHouse, which nothing answers for without the `analytics` profile, so a store that never answered since the
 * start is one only if it did before: events are copied oldest first, and the oldest says so.
 */
export async function hasEventStore({ db, eventStore }: AppContext, database: EmailDatabaseRow): Promise<boolean> {
  if (eventStore === null || eventStore.readySinceStart) return eventStore !== null;
  const { rows } = await db.execute<{ copied: boolean }>(sql`select copied_to_event_store as copied from email_message_events where email_database_id = ${database.id} order by recorded_at limit 1`);
  return rows[0]?.copied ?? false;
}

/** `select` over the events of an email database, each counted once, without those that are to be deleted, or past their retention. */
async function reading<T>(ctx: AppContext, principal: Principal, database: EmailDatabaseRow, test: boolean, work: (reader: Reader) => Promise<T>, signal?: AbortSignal): Promise<T & { history: { since: Date | null; behindSince: Date | null } }> {
  if (!(await hasEventStore(ctx, database))) throw new ApiError('analytics_not_enabled', 'This detail needs the event store. Start Inlet with `docker compose --profile analytics up -d`, or set `INLET_CLICKHOUSE_URL` to a ClickHouse of your own. The events PostgreSQL still holds are then copied, and the detail begins with them.');
  const [gone, behind] = await Promise.all([
    ctx.db.select().from(emailPendingErasures).where(and(eq(emailPendingErasures.databaseKey, database.key), sql`${emailPendingErasures.deletedAt} is null`)),
    ctx.db.execute<{ at: string }>(sql`select e.recorded_at::text as at from email_message_events e where not e.copied_to_event_store and e.email_database_id = ${database.id} order by e.recorded_at limit 1`),
  ]);
  const { condition, params } = goneSql(gone);
  return runAnalyticsQuery(ctx, principal, 'query', async (store, settings: QuerySettings) => {
    const read = <T extends Row>(final: 'FINAL' | '', select: string, more = '', own: Record<string, unknown> = {}) =>
      store.query<T>(`SELECT ${select} FROM email_events ${final} WHERE email_database_key = {key:UInt32} AND time >= {kept:DateTime64(3, 'UTC')} AND test_connection = {test:Bool} AND sending_kind NOT IN ('test', 'diagnostic') AND NOT ${condition} ${more}`,
        { key: database.key, kept: eventStoreTime(keptSince(ctx, ctx.now()).getTime()), test, ...params, ...own }, settings);
    // EM-108: from when there is detail, and since when the copy is late. An event copied twice has the same time, so without FINAL, which took most of each answer.
    const [first] = await read<{ at: string }>('', 'toUnixTimestamp64Milli(min(time)) AS at');
    const history = { since: Number(first!.at) > 0 ? new Date(Number(first!.at)) : null, behindSince: behind.rows[0] ? new Date(behind.rows[0].at) : null };
    return { ...(await work({ read: (select, more, own) => read('FINAL', select, more, own) })), history };
  }, signal).catch((error: unknown) => {
    throw isOutdated(error) ? new ApiError('analytics_unavailable', OUTDATED) : error;
  });
}

/**
 * What was reported, at its own time: an outcome is one event. A delivery that only a click or a complaint proved is in the report and not here. Rejected: the messages
 * with any event that implies one, counted once each, which by day counts a message on every day somebody clicked, and over a year of two million a month needs more memory than a query may have.
 */
const REPORTED = `countIf(type = 'accepted') AS accepted, countIf(type = 'delivered') AS delivered, countIf(type = 'bounced' AND bounce_class = 'hard') AS bouncedHard, countIf(type = 'complained') AS complained`;
const COUNTS = `${REPORTED}, countIf(type = 'bounced' AND bounce_class != 'hard') AS bouncedSoft, countIf(type = 'failed') AS failed, countIf(type = 'unsubscribed') AS unsubscribed,
  sumIf(count, type = 'clicked' AND NOT machine) AS clicks, sumIf(count, type = 'clicked' AND machine) AS machineClicks, sumIf(count, type = 'opened' AND NOT machine) AS opens, sumIf(count, type = 'opened' AND machine) AS machineOpens`;
const NUMBERS = ['accepted', 'delivered', 'bouncedHard', 'bouncedSoft', 'complained', 'failed', 'unsubscribed', 'clicks', 'machineClicks', 'opens', 'machineOpens'] as const;
export type HistoryCounts = Record<(typeof NUMBERS)[number], number>;
const numbers = <Name extends string>(row: Row, names: readonly Name[]) => Object.fromEntries(names.map((name) => [name, Number(row[name])])) as Record<Name, number>;

const ofSending = (kind: HistoryKind, id: string) => ({ more: 'AND sending_kind = {kind:String} AND sending_id = {sending:String}', params: { kind, sending: kind === 'transactional' && id === INLINE ? '' : id } });
const between = (range: { from: string; to: string }, timezone: string) => {
  const { from, to } = instantsOf(range, timezone);
  return { more: `AND time >= {from:DateTime64(3, 'UTC')} AND time < {to:DateTime64(3, 'UTC')}`, params: { from: eventStoreTime(from.getTime()), to: eventStoreTime(to.getTime()) } };
};
/** Where `all` begins. */
const keptDay = (ctx: AppContext): string => keptSince(ctx, ctx.now()).toISOString().slice(0, 10);
type Asked = { principal: Principal; test?: boolean | undefined; signal?: AbortSignal };

/** What happened to a sending, hour by hour. An hour without anything is left out. */
export async function readHours(ctx: AppContext, database: EmailDatabaseRow, kind: HistoryKind, id: string, input: RangeInput, { principal, test = false, signal }: Asked) {
  const range = readRange(input, database, ctx.now(), keptDay(ctx), 'last7Days');
  if (daysInRange(range) > HOURS_DAYS_MOST) throw apiError('validation_failed', `Detail by hour is of ${HOURS_DAYS_MOST} days at most. The report has the days of a longer range.`, [{ path: 'from', code: 'invalid', message: 'Ask for a shorter range.' }]);
  const [of, when] = [ofSending(kind, id), between(range, database.timezone)];
  return reading(ctx, principal, database, test, async ({ read }) => {
    const rows = await read<Row>(`toUnixTimestamp(toStartOfHour(time, {zone:String})) AS hour, ${COUNTS}`, `${of.more} ${when.more} GROUP BY hour ORDER BY hour`, { ...of.params, ...when.params, zone: database.timezone });
    return { range: { ...range, timezone: database.timezone }, hours: rows.map((row) => ({ hour: new Date(Number(row.hour) * 1000), ...numbers(row, NUMBERS) })) };
  }, signal);
}

const STEPS = [['1m', 60], ['5m', 300], ['15m', 900], ['1h', 3_600], ['4h', 14_400], ['24h', 86_400], ['3d', 259_200], ['7d', 604_800]] as const;

/**
 * How long after its delivery a message is first clicked by a person. Of the messages tracked individually alone: a click counted in
 * total is of no message, so nobody can say how long it took (EM-251).
 */
export async function readTimeToClick(ctx: AppContext, database: EmailDatabaseRow, kind: HistoryKind, id: string, input: RangeInput, { principal, test = false, signal }: Asked) {
  const range = input.preset === 'all' ? null : readRange(input, database, ctx.now());
  const of = ofSending(kind, id);
  // By when the message arrived: a click of today on a message of last month belongs to last month's.
  const when = range ? instantsOf(range, database.timezone) : null;
  return reading(ctx, principal, database, test, async ({ read }) => {
    const within = STEPS.map(([, seconds], at) => `countIf(took <= ${seconds}) AS w${at}`).join(', ');
    const [row] = await read<Row>(
      `count() AS n, toString(quantileExactIf(0.5)(took, took >= 0)) AS half, toString(quantileExactIf(0.9)(took, took >= 0)) AS most, ${within} FROM (
        SELECT message_id, minIf(time, type = 'delivered') AS arrived, minIf(time, type = 'accepted') AS taken, minIf(time, type = 'clicked' AND NOT machine) AS clicked,
          greatest(0, dateDiff('second', if(toUnixTimestamp64Milli(arrived) > 0, arrived, taken), clicked)) AS took`,
      `${of.more} AND message_id != '' AND type IN ('accepted', 'delivered', 'clicked') ${when ? `AND time >= {from:DateTime64(3, 'UTC')}` : ''} GROUP BY message_id HAVING toUnixTimestamp64Milli(clicked) > 0 AND (toUnixTimestamp64Milli(arrived) > 0 OR toUnixTimestamp64Milli(taken) > 0)
        ${when ? `AND if(toUnixTimestamp64Milli(arrived) > 0, arrived, taken) >= {from:DateTime64(3, 'UTC')} AND if(toUnixTimestamp64Milli(arrived) > 0, arrived, taken) < {to:DateTime64(3, 'UTC')}` : ''})`,
      { ...of.params, ...(when ? { from: eventStoreTime(when.from.getTime()), to: eventStoreTime(when.to.getTime()) } : {}) },
    );
    const clicked = Number(row!.n);
    return {
      range: range && { ...range, timezone: database.timezone }, messagesClicked: clicked, medianSeconds: clicked > 0 ? Number(row!.half) : null, ninetiethSeconds: clicked > 0 ? Number(row!.most) : null,
      within: STEPS.map(([name, seconds], at) => ({ name, seconds, messages: Number(row![`w${at}`]) })),
      note: 'Of messages whose readers accept individual tracking. A click counted in total is of no message, so nobody can say how long it took.',
    };
  }, signal);
}

const COMPARED_MOST = 100;

/** Sendings side by side over all that the store keeps, the last ones first. */
export async function compareSendings(ctx: AppContext, database: EmailDatabaseRow, kind: HistoryKind, { principal, test = false, signal }: Asked) {
  const found = await reading(ctx, principal, database, test, async ({ read }) => ({
    sendings: await read<Row>(
      `sending_id AS id, toUnixTimestamp64Milli(min(time)) AS first, toUnixTimestamp64Milli(max(time)) AS last, ${REPORTED}, countIf(type = 'unsubscribed') AS unsubscribed, sumIf(count, type = 'clicked' AND NOT machine) AS clicks, sumIf(count, type = 'opened' AND NOT machine) AS opens`,
      `AND sending_kind = {kind:String} GROUP BY sending_id ORDER BY last DESC LIMIT ${COMPARED_MOST}`, { kind },
    ),
  }), signal);
  const table = kind === 'transactional' ? emailTemplates : emailLists;
  const names = new Map((await ctx.db.select({ id: table.id, name: table.name }).from(table).where(and(eq(table.emailDatabaseId, database.id), inArray(table.id, found.sendings.map((row) => row.id!))))).map((row) => [row.id, row.name]));
  return { kind, history: found.history, sendings: found.sendings.map((row) => ({ id: row.id || INLINE, name: names.get(row.id!) ?? null, firstAt: new Date(Number(row.first)), lastAt: new Date(Number(row.last)), ...numbers(row, ['accepted', 'delivered', 'bouncedHard', 'complained', 'unsubscribed', 'clicks', 'opens']) })) };
}

const TREND_DOMAINS = 10;

/** Recipient domains by day or week, whatever the sending: the one asked for, or the ten with the most mail in the range. A domain that no counter names (EM-100) is here too. */
export async function readDomainTrend(ctx: AppContext, database: EmailDatabaseRow, input: RangeInput & { domain?: string | undefined; interval?: 'day' | 'week' | undefined }, { principal, test = false, signal }: Asked) {
  const { domain, interval = 'day', ...asked } = input;
  const range = readRange(asked, database, ctx.now(), keptDay(ctx));
  const when = between(range, database.timezone);
  return reading(ctx, principal, database, test, async ({ read }) => {
    const wanted = domain !== undefined ? [domain.toLowerCase()] : (await read<{ domain: string }>('recipient_domain AS domain', `${when.more} AND recipient_domain != '' GROUP BY domain ORDER BY countIf(type = 'accepted') DESC, domain LIMIT ${TREND_DOMAINS}`, when.params)).map((row) => row.domain);
    const period = interval === 'week' ? 'toMonday(time, {zone:String})' : 'toDate(time, {zone:String})';
    const rows = wanted.length === 0 ? [] : await read<Row>(`recipient_domain AS domain, toString(${period}) AS day, ${REPORTED}`, `${when.more} AND recipient_domain IN {domains:Array(String)} GROUP BY domain, day ORDER BY day`, { ...when.params, domains: wanted, zone: database.timezone });
    return { range: { ...range, timezone: database.timezone }, interval, domains: wanted.map((name) => ({ domain: name, points: rows.filter((row) => row.domain === name).map((row) => ({ day: row.day!, ...numbers(row, ['accepted', 'delivered', 'bouncedHard', 'complained']) })) })) };
  }, signal);
}
