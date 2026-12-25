import { and, eq, gt, inArray, isNotNull, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { compareShares, reachesGoal, type CustomEventParams, type Goal } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailAudience, emailCustomEvents, emailMessages, emailSendings, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { lockEmailDatabase } from './databases.js';
import { hasEventStore } from './event-store-reads.js';
import { findSending, moveSending, type SendingRow } from './sending-states.js';
import { changeMessages } from './states.js';

/**
 * Goals of issues and campaigns (EM-624 to EM-626). Two readings, each with a start of its own, and neither made from the other: on the
 * message, from its acceptance, "who did it after"; on the row of the audience, from the release of its wave, held out or not, the comparison.
 *
 * An event counts by its own time, the earliest that falls in the window. It is looked at from both sides, since either may come last: when it is
 * reported, against the messages and the rows that have begun (`goalsReached`), and when one of these begins, against the events there are
 * (`goalsSinceAcceptance`, `goalsSinceStart`). Neither misses the other: whoever reports holds the contact, which an acceptance, a draw and a staging hold
 * too, and then the row of the audience, which a release writes.
 *
 * That is of the events a backend reports. Those of the linked analytics database are read each hour (`product-goals.ts`), by the same rules, and kept in the same two columns.
 */

const HOUR_MS = 3_600_000;
/** After its last window: a backend may report what happened by then in the night. */
export const LATE_MS = 24 * HOUR_MS;

export const windowEnd = ({ windowHours }: Goal, start: Date): Date => new Date(start.getTime() + windowHours * HOUR_MS);
export const inWindow = (goal: Goal, start: Date | null, at: Date): boolean => start !== null && at > start && at <= windowEnd(goal, start);
export const earlier = (at: Date, known: Date | null): boolean => known === null || at < known;

/** Of a sending `s`: its goal, if it has one, is not over. Its version is a large document, which only those that pass this are read for. */
const OPEN = sql`(s.goal_figures is null and (s.goal_until is not null or s.finished_at is null))`;

/**
 * Of these sendings, those whose goal is past its time and not kept yet, held until the transaction ends, so that `freezeGoals` counts what this writes or this finds that it has counted. After the contacts and before the
 * messages, and in a statement before the one that asks whether a goal is open. The others are not held: a campaign on its way would wait for each of its events.
 */
export async function holdEndingGoals(tx: Db, sendingIds: SQL): Promise<void> {
  await tx.execute(sql`select 1 from email_sendings where id in (${sendingIds}) and goal_until <= ${new Date().toISOString()}::timestamptz and goal_figures is null order by id for share`);
}

/** An event of a contact whose row the caller holds, in its transaction. Locks: the sendings whose goal ends, messages, their counters, then rows of the audience, as a release does. */
export async function goalsReached(tx: Db, contactId: string, event: { name: string; params: CustomEventParams; occurredAt: Date }): Promise<void> {
  await holdEndingGoals(tx, sql`select sending_id from email_audience where contact_id = ${contactId}`);
  const { rows } = await tx.execute<{ id: string; goal: Goal; message: string | null }>(sql`
    select s.id, s.version -> 'goal' as goal, (select m.id from email_messages m where m.sending_id = s.id and m.contact_id = a.contact_id and m.sending_kind in ('issue', 'campaign')) as message
    from email_audience a join email_sendings s on s.id = a.sending_id
    where a.contact_id = ${contactId} and ${OPEN} and s.version -> 'goal' ->> 'source' = 'custom' and s.version -> 'goal' ->> 'event' = ${event.name}`);
  const goals = new Map(rows.filter(({ goal }) => reachesGoal(goal, event)).map((row) => [row.id, row]));
  if (goals.size === 0) return;
  const at = event.occurredAt;
  await changeMessages(tx, [...goals.values()].flatMap(({ message }) => message ?? []), ({ sendingId, acceptedAt, goalReachedAt }) =>
    inWindow(goals.get(sendingId!)!.goal, acceptedAt, at) && earlier(at, goalReachedAt) ? { goalReachedAt: at } : null);
  // Held in one order, and read as a release that was at work has left them.
  const held = await tx.select().from(emailAudience).where(and(eq(emailAudience.contactId, contactId), inArray(emailAudience.sendingId, [...goals.keys()]))).orderBy(emailAudience.sendingId).for('update');
  const reached = held.filter(({ sendingId, startedAt, goalReachedAt }) => inWindow(goals.get(sendingId)!.goal, startedAt, at) && earlier(at, goalReachedAt)).map(({ sendingId }) => sendingId);
  if (reached.length > 0) await tx.update(emailAudience).set({ goalReachedAt: at }).where(and(eq(emailAudience.contactId, contactId), inArray(emailAudience.sendingId, reached)));
}

/** For each contact, the first event that counts after its own start, of those reported already. */
async function firstSince(tx: Db, goal: Goal, starts: ReadonlyMap<string, Date>): Promise<Map<string, Date>> {
  const found = new Map<string, Date>();
  if (starts.size === 0) return found;
  const times = [...starts.values()].map((start) => start.getTime());
  const e = emailCustomEvents;
  const events = await tx.select({ contactId: e.contactId, name: e.name, params: e.params, at: e.occurredAt }).from(e)
    .where(and(inArray(e.contactId, [...starts.keys()]), eq(e.name, goal.event), gt(e.occurredAt, new Date(Math.min(...times))), lte(e.occurredAt, windowEnd(goal, new Date(Math.max(...times)))))).orderBy(e.occurredAt);
  for (const event of events) if (!found.has(event.contactId) && inWindow(goal, starts.get(event.contactId)!, event.at) && reachesGoal(goal, event)) found.set(event.contactId, event.at);
  return found;
}

/**
 * For `writeMessages`, whoever writes an acceptance: when the goal was reached by an event that was told before. The answer of a provider may be lost, and the news that it had
 * taken the message come after what the person did.
 */
export async function goalsSinceAcceptance(tx: Db, changes: readonly { before: Pick<EmailMessageRow, 'id' | 'contactId' | 'sendingId' | 'sendingKind' | 'acceptedAt'>; patch: { acceptedAt?: Date | null } }[]): Promise<Map<string, Date>> {
  const reached = new Map<string, Date>();
  const accepted = changes.flatMap(({ before: { id, contactId, sendingId, sendingKind, acceptedAt: known }, patch: { acceptedAt } }) =>
    acceptedAt && known === null && contactId !== null && sendingId !== null && (sendingKind === 'issue' || sendingKind === 'campaign') ? [{ id, contactId, sendingId, acceptedAt }] : []);
  if (accepted.length === 0) return reached;
  const { rows } = await tx.execute<{ id: string; goal: Goal }>(sql`
    select s.id, s.version -> 'goal' as goal from email_sendings s where s.id = any(${sql.param([...new Set(accepted.map(({ sendingId }) => sendingId))])}::text[]) and s.goal_until is not null and ${OPEN} and s.version -> 'goal' ->> 'source' = 'custom'`);
  for (const { id: sending, goal } of rows) {
    const mine = accepted.filter(({ sendingId }) => sendingId === sending);
    const first = await firstSince(tx, goal, new Map(mine.map(({ contactId, acceptedAt }) => [contactId, acceptedAt])));
    for (const { id, contactId } of mine) if (first.has(contactId)) reached.set(id, first.get(contactId)!);
  }
  return reached;
}

/** For `queueWave`, once it has written that these people start: the messages of a large wave follow its release by seconds. */
export async function goalsSinceStart(tx: Db, { id, version }: Pick<SendingRow, 'id' | 'version'>, contactIds: readonly string[], startedAt: Date): Promise<void> {
  const goal = version?.goal;
  if (goal?.source !== 'custom') return;
  const first = await firstSince(tx, goal, new Map(contactIds.map((contact) => [contact, startedAt])));
  if (first.size === 0) return;
  await tx.execute(sql`
    update email_audience a set goal_reached_at = r.at from jsonb_to_recordset(${JSON.stringify([...first].map(([contact, at]) => ({ contact, at })))}::jsonb) r (contact text, at timestamptz)
    where a.sending_id = ${id} and a.contact_id = r.contact`);
}

// --- Reading ---------------------------------------------------------------------

export type Group = { count: number; of: number };
export type ComparedShares = NonNullable<ReturnType<typeof compareShares>> | { difference: null; low: null; high: null; clear: null };
/** `a` minus `b`, or the counts alone when either has fewer than 30 people. */
export const comparedShares = (a: Group, b: Group): ComparedShares => compareShares(a, b) ?? { difference: null, low: null, high: null, clear: null };
type Comparison = { treated: Group; heldOut: Group } & ComparedShares;
export type GoalFigures = { reached: number; delivered: number; share: number | null; medianMinutes: number | null; withoutUserId: number; comparison: Comparison | null; /** EM-619: of the people of a test, by version, those delivered and who of them reached it. */ variants: Record<'a' | 'b', Group> | null; /** EM-627: the link to the analytics database went before its time was over. */ stopped?: boolean };

/** EM-627: of a goal on a product event, only those who had a user ID when their time began, in every group. */
const known = (goal: Goal, of: 'message' | 'audience'): SQL =>
  goal.source === 'custom' ? sql`` : of === 'audience' ? sql`and known_by_user_id` : sql`and exists (select 1 from email_audience a where a.sending_id = email_messages.sending_id and a.place = email_messages.place and a.known_by_user_id)`;

/**
 * EM-625, EM-626. The share is of those delivered, on both of its sides; `reached` holds whoever did it, also when their message bounced. The comparison is of everybody drawn whose time has begun,
 * so that a sending that is stopped, or on its way, compares two groups that are alike.
 *
 * ponytail: reads every message of the sending, some tens of milliseconds for a hundred thousand, until its figures are kept.
 */
export async function readGoal(db: Db, { id, version, audienceSize, heldOut, testSize, goalFigures }: SendingRow): Promise<GoalFigures | null> {
  if (!version?.goal || audienceSize === null) return null;
  if (goalFigures !== null) return goalFigures as GoalFigures;
  const { goal } = version;
  const { rows: [after] } = await db.execute<{ reached: number; delivered: number; both: number; median: number | null }>(sql`
    select count(goal_reached_at)::int as reached, count(delivered_at)::int as delivered, (count(*) filter (where goal_reached_at is not null and delivered_at is not null))::int as both,
      percentile_cont(0.5) within group (order by (extract(epoch from goal_reached_at - accepted_at) / 60)::float8) as median
    from email_messages where sending_id = ${id} and sending_kind in ('issue', 'campaign') ${known(goal, 'message')}`);
  const withoutUserId = goal.source === 'custom' ? 0 : await db.$count(emailAudience, and(eq(emailAudience.sendingId, id), isNotNull(emailAudience.startedAt), eq(emailAudience.knownByUserId, false)));
  const { reached, delivered, both, median } = after!;
  return { reached, delivered, share: delivered === 0 ? null : both / delivered, medianMinutes: median, withoutUserId, comparison: heldOut === 0 ? null : await compared(db, id, goal), variants: testSize === 0 ? null : await byVariant(db, id, testSize, goal) };
}

async function byVariant(db: Db, id: string, testSize: number, goal: Goal): Promise<Record<'a' | 'b', Group>> {
  const { rows } = await db.execute<Group & { variant: string }>(sql`
    select variant, count(goal_reached_at)::int as count, count(*)::int as of from email_messages where sending_id = ${id} and sending_kind in ('issue', 'campaign') and place <= ${testSize} and delivered_at is not null ${known(goal, 'message')} group by variant`);
  const of = (variant: string): Group => {
    const { count = 0, of: delivered = 0 } = rows.find((row) => row.variant === variant) ?? {};
    return { count, of: delivered };
  };
  return { a: of('a'), b: of('b') };
}

async function compared(db: Db, id: string, goal: Goal): Promise<Comparison> {
  const { rows } = await db.execute<Group & { held: boolean }>(sql`select held_out as held, count(goal_reached_at)::int as count, count(*)::int as of from email_audience where sending_id = ${id} and started_at is not null ${known(goal, 'audience')} group by held_out`);
  const [treated, heldOut] = [false, true].map((held): Group => {
    const { count = 0, of = 0 } = rows.find((row) => row.held === held) ?? {};
    return { count, of };
  }) as [Group, Group];
  return { treated, heldOut, ...comparedShares(treated, heldOut) };
}

type Link = Pick<EmailDatabaseRow, 'analyticsDatabaseId' | 'analyticsLinkedAt'>;
/** EM-627: whether the analytics database that this sending began with is still the one that is linked. One that was taken away and linked again is another link. */
export const stillLinked = ({ startedAt }: Pick<SendingRow, 'startedAt'>, { analyticsDatabaseId, analyticsLinkedAt }: Link): boolean => analyticsDatabaseId !== null && analyticsLinkedAt !== null && startedAt !== null && analyticsLinkedAt <= startedAt;

/** Whether the figures of its goal say all there was to say at this moment. Those of a goal on a product event are as old as their last reading. */
export const goalReadSince = ({ version, goalRefreshedAt }: Pick<SendingRow, 'version' | 'goalRefreshedAt'>, at: Date): boolean => version?.goal?.source !== 'analytics' || (goalRefreshedAt !== null && goalRefreshedAt >= at);

/** The hour, and as much again before it is worth a word. */
const OVERDUE_MS = 2 * HOUR_MS;

/** On the page of a sending. `note` says why the figures of a goal on a product event are not what they would be. */
export async function goalOf(ctx: AppContext, database: EmailDatabaseRow, sending: SendingRow): Promise<(Omit<GoalFigures, 'stopped'> & { until: Date | null; final: boolean; refreshedAt: Date | null; note: string | null }) | null> {
  const figures = await readGoal(ctx.db, sending);
  if (figures === null) return null;
  const { stopped = false, ...shown } = figures;
  const { goalUntil: until, goalRefreshedAt: refreshedAt, goalFigures, version } = sending;
  const final = goalFigures !== null;
  const goal = version!.goal!;
  let note: string | null = null;
  if (goal.source === 'analytics' && until !== null) {
    if (stopped || (!final && !stillLinked(sending, database))) note = 'The analytics database that this goal reads is not linked any more. Its figures stay as they were, and can go no further.';
    // Before the first reading, since the last release.
    else if (!final && (refreshedAt ?? new Date(until.getTime() - goal.windowHours * HOUR_MS)).getTime() < Date.now() - OVERDUE_MS) {
      note = (await hasEventStore(ctx, database)) ? 'The event store does not answer. These figures wait for it, and go on once it is back.' : 'This goal needs the event store, which this deployment does not run. Its figures wait for it.';
    }
  }
  return { ...shown, until, final, refreshedAt, note };
}

// --- Its end ----------------------------------------------------------------------

/**
 * Keeps the figures of each sending that is over, a day after the last window has passed. `goal_until` is the end of the window of the last wave; a message may have been accepted long after its release,
 * by a night, a quota or a warm-up, and its own window is waited for as well.
 */
export async function freezeGoals(ctx: AppContext): Promise<void> {
  const now = Date.now();
  const s = emailSendings;
  const due = await ctx.db.select({ id: s.id, emailDatabaseId: s.emailDatabaseId }).from(s).where(and(isNull(s.goalFigures), isNotNull(s.finishedAt), lte(s.goalUntil, new Date(now - LATE_MS))));
  for (const { id, emailDatabaseId } of due) {
    await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, emailDatabaseId);
      await freezeGoal(tx, await findSending(tx, emailDatabaseId, id, true), now);
    }).catch((error: unknown) => {
      // Deleted meanwhile. Any other is tried again at the next pass, and the others have their turn.
      if (!(error instanceof ApiError)) ctx.log.error({ err: error, sendingId: id }, 'the figures of a goal could not be kept');
    });
  }
}

/** One sending, which the caller holds: nobody writes a result of it until its figures are kept. */
async function freezeGoal(tx: Db, sending: SendingRow, now: number): Promise<void> {
  const goal = sending.version?.goal;
  if (!goal || sending.goalFigures !== null || sending.finishedAt === null) return;
  const [{ last } = { last: null }] = await tx.select({ last: sql<Date | null>`max(${emailMessages.acceptedAt})`.mapWith(emailMessages.acceptedAt) }).from(emailMessages).where(eq(emailMessages.sendingId, sending.id));
  const end = last === null ? null : windowEnd(goal, last);
  const goesOn = end !== null && end.getTime() > now - LATE_MS;
  // Its time is over, and nobody has read what was done in it: it stays open, and says so.
  if (!goesOn && !goalReadSince(sending, new Date(Math.max(end?.getTime() ?? 0, sending.goalUntil!.getTime()) + LATE_MS))) return;
  await moveSending(tx, sending.id, [sending.state], goesOn ? { goalUntil: end } : { goalFigures: await readGoal(tx, sending) });
}

/** EM-140: how many hours the longest goal that is still open looks at, 0 without one. */
export async function longestOpenGoal(db: Db, databaseId: string): Promise<number> {
  const { rows } = await db.execute<{ hours: number | null }>(sql`
    select max((s.version -> 'goal' ->> 'windowHours')::int) as hours from email_sendings s where s.email_database_id = ${databaseId} and s.started_at is not null and ${OPEN}`);
  return rows[0]!.hours ?? 0;
}
