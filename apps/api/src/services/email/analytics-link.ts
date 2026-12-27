import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import type { MessageKind } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { EventStore } from '../../db/clickhouse.js';
import type { Db } from '../../db/index.js';
import { analyticsDatabases, analyticsPendingErasures, emailAnalyticsCopies, emailAnalyticsRefusals, emailClickRemovals, emailDatabases, emailSendings, type AnalyticsDatabaseRow, type EmailDatabaseRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { analyticsDatabaseRoleOf, requireAnalyticsDatabase, type Principal } from '../access.js';
import { eventStoreTime, serverInstallationId } from '../analytics-derive.js';
import { EMAIL_EVENT_NAMES, evictInstallations, ingestAnalyticsBatch, removeFromLiveFeed, rowsReceivedTime } from '../analytics-ingest.js';
import { invalidateReadSkip, readSkip, resolveEventNames, SqlParams } from '../analytics-query.js';
import { mutationRunning } from '../analytics-retention.js';
import { recordEmailActivity } from './activity.js';
import { lockEmailDatabase } from './databases.js';
import { SETTLED_MS } from './event-store.js';
import { grouped } from './suppressions.js';

/**
 * The analytics database an email database is linked to (EM-106, EM-107, UX Analytics AN-049): what happened to a message becomes a background event of the
 * same user there, so that a funnel goes from a click to a purchase.
 *
 * - `recordMessageEvents` marks what is to be copied as it is written. Linking therefore copies from then on.
 * - `AnalyticsCopy` sends it through the ingest path, whose answer for each event is awaited before it is marked. The event keeps its ID, so a copy repeated is a duplicate there. What is being asked is in `email_analytics_copies` meanwhile,
 *   and no transaction is open: nobody who leaves waits for an event store.
 * - Each event carries the ID of the email database where others carry their API key, which is how its clicks are found again (`forgetCopiedClicks`).
 */

/** What is copied. A click only when it is of a message, which means tracked individually; never an opening. */
export const COPIED_TYPES = { accepted: 'email_sent', delivered: 'email_delivered', clicked: 'email_clicked', bounced: 'email_bounced', complained: 'email_complained', unsubscribed: 'email_unsubscribed' } as const satisfies Record<string, (typeof EMAIL_EVENT_NAMES)[number]>;
const nameOf = (type: string): string | undefined => (COPIED_TYPES as Record<string, string>)[type];

// --- The link -----------------------------------------------------------------------

/** EM-106: an Admin of the email database, and of the analytics database it is linked to, which is of the same project. Null takes the link away. */
export async function linkAnalytics(ctx: AppContext, database: Pick<EmailDatabaseRow, 'id' | 'projectId'>, principal: Principal, analyticsDatabaseId: string | null): Promise<EmailDatabaseRow> {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Admin can link an analytics database. An API key cannot.');
  if (analyticsDatabaseId !== null) {
    const wanted = await requireAnalyticsDatabase(ctx.db, principal, analyticsDatabaseId, 'admin');
    if (wanted.database.projectId !== database.projectId) {
      const message = 'That analytics database is of another project. Choose one of the project of this email database.';
      throw apiError('validation_failed', message, [{ path: 'analyticsDatabaseId', code: 'invalid', message }]);
    }
  }
  return ctx.db.transaction(async (tx) => {
    // As a sending that starts does: it began before this link or after it.
    await lockEmailDatabase(tx, database.id, 'no key update');
    const [now] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id));
    const before = now!.analyticsDatabaseId;
    if (before === analyticsDatabaseId) return now!;
    await queueClickRemoval(tx, database.id, null);
    await tx.delete(emailAnalyticsRefusals).where(eq(emailAnalyticsRefusals.emailDatabaseId, database.id));
    const at = new Date();
    const [row] = await tx.update(emailDatabases).set({ analyticsDatabaseId, analyticsLinkedAt: analyticsDatabaseId === null ? null : at, updatedAt: at }).where(eq(emailDatabases.id, database.id)).returning();
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'analytics_linked', principal, ...(analyticsDatabaseId ?? before ? { subjectId: (analyticsDatabaseId ?? before)! } : {}), details: { before, after: analyticsDatabaseId } });
    return row!;
  });
}

const GOALS_SHOWN = 50;
/** The panel of the link: how far the copy is, and what was refused. */
export async function readAnalyticsLink(ctx: AppContext, principal: Principal, { id, analyticsDatabaseId, analyticsLinkedAt }: EmailDatabaseRow) {
  if (analyticsDatabaseId === null || analyticsLinkedAt === null) return { linked: null };
  const s = emailSendings;
  const [[target], refused, { rows: [waiting] }, openGoals] = await Promise.all([
    ctx.db.select().from(analyticsDatabases).where(eq(analyticsDatabases.id, analyticsDatabaseId)),
    ctx.db.select().from(emailAnalyticsRefusals).where(eq(emailAnalyticsRefusals.emailDatabaseId, id)).orderBy(emailAnalyticsRefusals.code),
    ctx.db.execute<{ events: number; since: string | null }>(sql`
      select count(*)::int as events, min(recorded_at)::text as since from email_message_events where copied_to_analytics = false and email_database_id = ${id} and recorded_at >= ${analyticsLinkedAt.toISOString()}::timestamptz`),
    // Those that `refreshProductGoals` goes on reading while this link is the one they began with.
    ctx.db.select({ id: s.id, kind: sql<'issue' | 'campaign'>`${s.kind}`, name: s.name }).from(s)
      .where(and(eq(s.emailDatabaseId, id), isNotNull(s.goalUntil), isNull(s.goalFigures), sql`${s.version} -> 'goal' ->> 'source' = 'analytics'`, gte(s.startedAt, analyticsLinkedAt))).orderBy(asc(s.startedAt), s.id).limit(GOALS_SHOWN),
  ]);
  if (!target) return { linked: null };
  const mayOpen = (await analyticsDatabaseRoleOf(ctx.db, principal, target)) !== null;
  return {
    linked: {
      analyticsDatabaseId, name: mayOpen ? target.name : null, since: analyticsLinkedAt,
      waiting: { events: waiting!.events, since: waiting!.since === null ? null : new Date(waiting!.since) },
      refused: refused.map(({ code, events, lastAt }) => ({ code, events, lastAt })),
      openGoals,
    },
  };
}

// --- The copy -------------------------------------------------------------------------

const BATCH = 500;
const AGAIN_MS = 15_000;
/** A name beyond the hourly allowance of that database: this email database is tried again after it. */
const LATER_MS = 5 * 60_000;
/** The ten seconds in which a click may turn out to be a machine's (EM-255), and the two of its writing. */
const CLICK_RESTS = sql`interval '15 seconds'`;

type Waiting = {
  recorded: string; id: string; type: string; occurred: string; machine: boolean; variant: string | null;
  contact: string | null; sending: string | null; kind: MessageKind | string | null; step: string | null; m_variant: string | null; list: string | null; test: boolean | null;
};

const FACTS = sql`e.recorded_at::text as recorded, e.id, e.type, e.occurred_at::text as occurred, e.machine, e.variant, m.contact_id as contact, m.sending_id as sending, m.sending_kind as kind, m.step, m.variant as m_variant, m.list_id as list, m.on_test_connection as test`;

/** Exported for the plan check of `email-schema.test.ts`. */
export const waitingSql = (databaseId: string, linkedAt: Date, limit = BATCH) => sql`
  select ${FACTS}
  from email_message_events e left join email_messages m on m.id = e.message_id
  where e.copied_to_analytics = false and e.email_database_id = ${databaseId} and e.recorded_at >= ${linkedAt.toISOString()}::timestamptz and (e.type <> 'clicked' or e.recorded_at < now() - ${CLICK_RESTS})
  order by e.recorded_at limit ${limit}`;

/** Never of a test, a diagnostic or the test connection, nor of a machine. */
const concerns = ({ type, machine, contact, kind, test }: Waiting): boolean => nameOf(type) !== undefined && contact !== null && !test && kind !== 'test' && kind !== 'diagnostic' && !(type === 'clicked' && machine);

const eventOf = ({ id, type, occurred, sending, kind, step, variant, m_variant, list }: Waiting, userId: string) => ({
  eventId: id, timestamp: new Date(occurred).toISOString(), name: nameOf(type)!, userId, platform: 'server', category: 'email', app: { id: 'inlet', version: '1' }, sdk: { name: 'inlet-email', version: '1' },
  params: Object.fromEntries(Object.entries({ sending, sendingKind: kind, step, variant: m_variant ?? variant, list }).filter(([, value]) => value !== null && value !== '')),
});

type Batch = { target: AnalyticsDatabaseRow; events: (Waiting & { user: string })[]; full: boolean };

/**
 * What the analytics database is to be asked to take now, written down before it is asked. A batch whose answer was lost, or that a crash cut short, comes first and as it was: under the same user IDs, or an event would be
 * another one there. Without whoever has gone, withdrew or was erased meanwhile. Null when there is nothing. In one short transaction, which holds the contacts while it writes: an erasure comes before it, and is seen, or
 * after it, and finds the batch.
 */
async function takeBatch(ctx: AppContext, databaseId: string): Promise<{ batch: Batch | null; full: boolean; tell: () => void }> {
  return ctx.db.transaction(async (tx) => {
    const c = emailAnalyticsCopies;
    const mine = eq(c.emailDatabaseId, databaseId);
    const [link] = await tx.select({ linkedAt: emailDatabases.analyticsLinkedAt, target: analyticsDatabases }).from(emailDatabases).innerJoin(analyticsDatabases, eq(analyticsDatabases.id, emailDatabases.analyticsDatabaseId)).where(eq(emailDatabases.id, databaseId));
    let tell = (): void => undefined;
    const flying = await tx.select().from(c).where(mine).for('update');
    if (flying.length > 0) {
      // What was sent for somebody erased is not sent again, and may still arrive: erased now, and once more when it can no longer.
      const settled = new Date(Date.now() - SETTLED_MS);
      const gone = flying.filter(({ erased }) => erased);
      tell = await eraseCame(tx, databaseId, gone.filter(({ covered, askedAt }) => !covered || askedAt < settled));
      await tx.execute(sql`update email_message_events e set copied_to_analytics = null from email_analytics_copies c where c.email_database_id = ${databaseId} and c.erased and e.email_database_id = c.email_database_id and e.recorded_at = c.recorded_at and e.id = c.event_id and e.copied_to_analytics = false`);
      await tx.update(c).set({ covered: true }).where(and(mine, eq(c.erased, true)));
      const again = link?.linkedAt ? (await tx.execute<Waiting & { user: string }>(sql`
        select ${FACTS}, c.user_id as user from email_analytics_copies c join email_message_events e on e.email_database_id = c.email_database_id and e.recorded_at = c.recorded_at and e.id = c.event_id left join email_messages m on m.id = e.message_id
        where c.email_database_id = ${databaseId} and not c.erased and c.analytics_database_key = ${link.target.key} and c.begun_at >= ${link.linkedAt.toISOString()}::timestamptz and e.copied_to_analytics = false order by e.recorded_at`)).rows.filter(concerns) : [];
      await tx.delete(c).where(and(mine, or(and(eq(c.erased, false), notInArray(c.eventId, again.map(({ id }) => id))), and(eq(c.erased, true), lt(c.askedAt, settled)))));
      if (again.length > 0) await tx.update(c).set({ askedAt: new Date() }).where(and(mine, eq(c.erased, false)));
      if (again.length > 0) return { batch: { target: link!.target, events: again, full: true }, full: true, tell };
    }
    if (!link?.linkedAt) return { batch: null, full: false, tell };
    const waiting = (await tx.execute<Waiting>(waitingSql(databaseId, link.linkedAt))).rows;
    const wanted = sql`${sql.param([...new Set(waiting.filter(concerns).map(({ contact }) => contact!))])}::text[]`;
    // One that somebody else holds has its turn later.
    const held = new Map((await tx.execute<{ id: string; user: string | null }>(sql`select id, user_id as user from email_contacts where id = any(${wanted}) order by id for key share skip locked`)).rows.map(({ id, user }) => [id, user]));
    const busy = new Set((await tx.execute<{ id: string }>(sql`select id from email_contacts where id = any(${wanted})`)).rows.map(({ id }) => id).filter((id) => !held.has(id)));
    const events = waiting.flatMap((one) => (concerns(one) && held.get(one.contact!) ? [{ ...one, user: held.get(one.contact!)! }] : []));
    await mark(tx, databaseId, waiting.filter((one) => !concerns(one) || (!held.get(one.contact!) && !busy.has(one.contact!))), null);
    const now = new Date();
    if (events.length > 0) await tx.insert(c).values(events.map(({ recorded, id, user }) => ({ emailDatabaseId: databaseId, recordedAt: sql`${recorded}::timestamptz`, eventId: id, analyticsDatabaseKey: link.target.key, userId: user, begunAt: now, askedAt: now })));
    const full = waiting.length === BATCH;
    return { batch: events.length > 0 ? { target: link.target, events, full } : null, full, tell };
  });
}

async function mark(tx: Db, databaseId: string, events: readonly Pick<Waiting, 'recorded' | 'id'>[], copied: true | null): Promise<void> {
  if (events.length === 0) return;
  await tx.execute(sql`
    update email_message_events e set copied_to_analytics = ${copied}::boolean from jsonb_to_recordset(${JSON.stringify(events.map(({ recorded, id }) => ({ recorded, id })))}::jsonb) c (recorded timestamptz, id uuid)
    where e.email_database_id = ${databaseId} and e.recorded_at = c.recorded and e.id = c.id and e.copied_to_analytics = false`);
}

type Came = Pick<typeof emailAnalyticsCopies.$inferSelect, 'userId' | 'analyticsDatabaseKey'>;

/** AN-184: what came, or may have come, after these user IDs were erased is erased as well. Answers what to do once this is committed. By the email database it carries, so that what the same ID sent to the product since then stays. */
async function eraseCame(tx: Db, databaseId: string, came: readonly Came[]): Promise<() => void> {
  const after: (() => void)[] = [];
  for (const [key, rows] of grouped(came, (one) => String(one.analyticsDatabaseKey))) {
    const [target] = await tx.select({ key: analyticsDatabases.key, secret: analyticsDatabases.installationSecret }).from(analyticsDatabases).where(eq(analyticsDatabases.key, Number(key)));
    if (!target) continue;
    const userIds = [...new Set(rows.map(({ userId }) => userId))];
    const createdAt = new Date(rowsReceivedTime(Date.now()));
    const pending = userIds.map((id) => ({ databaseKey: target.key, kind: 'user' as const, erasedId: id, installationIds: [serverInstallationId(target.secret, id)], credentialId: databaseId, createdAt, resolved: true }));
    await tx.insert(analyticsPendingErasures).values(pending);
    const installationIds = pending.flatMap((one) => one.installationIds);
    after.push(() => {
      invalidateReadSkip(target.key);
      removeFromLiveFeed(target.key, { installationIds, userIds });
      evictInstallations(target.key, installationIds);
    });
  }
  return () => after.forEach((act) => act());
}

/**
 * One batch of one email database: written down, asked, and marked by the answer. Nobody is held and no transaction is open while the event store is asked, so that nobody who leaves waits for it. Answers how many events it is done with.
 */
export async function copyToAnalytics(ctx: AppContext, databaseId: string): Promise<{ done: number; full: boolean; later: boolean }> {
  const { batch, full, tell } = await takeBatch(ctx, databaseId);
  tell();
  if (batch === null) return { done: 0, full, later: false };
  const { target, events } = batch;
  const { rejected } = await ingestAnalyticsBatch(ctx, {
    database: target, source: 'email', credentialId: databaseId, rateKey: databaseId, sentAt: new Date().toISOString(), country: () => null, events: events.map((one) => eventOf(one, one.user)),
  });
  const codes = new Map(rejected.map(({ index, code }) => [index, code]));
  const answered = events.filter((_, index) => codes.get(index) !== 'event_name_rate');
  const refused = [...codes.values()].filter((code) => code !== 'event_name_rate');
  const tellArrived = await ctx.db.transaction(async (tx) => {
    const { rows } = await tx.execute(sql`select 1 from email_databases where id = ${databaseId} for key share`);
    const c = emailAnalyticsCopies;
    // An erasure that is at work on one of them is waited for, and seen.
    const over = await tx.delete(c).where(and(eq(c.emailDatabaseId, databaseId), inArray(c.eventId, events.map(({ id }) => id)))).returning();
    await mark(tx, databaseId, answered, true);
    if (refused.length > 0 && rows.length > 0) {
      const counts = [...grouped(refused, (code) => code)].map(([code, all]) => ({ emailDatabaseId: databaseId, code, events: all.length, lastAt: new Date() }));
      await tx.insert(emailAnalyticsRefusals).values(counts).onConflictDoUpdate({ target: [emailAnalyticsRefusals.emailDatabaseId, emailAnalyticsRefusals.code], set: { events: sql`${emailAnalyticsRefusals.events} + excluded.events`, lastAt: sql`excluded.last_at` } });
    }
    return eraseCame(tx, databaseId, over.filter(({ erased }) => erased));
  });
  tellArrived();
  return { done: answered.length, full: batch.full, later: answered.length < events.length };
}

/** One for each application, run every two seconds. An outage is said once; one email database that cannot go on holds back no other. */
export class AnalyticsCopy {
  private askAgainAt = 0;
  private away = false;
  private readonly later = new Map<string, number>();

  constructor(private readonly ctx: AppContext) {}

  async tick(stopping: () => boolean = () => false): Promise<void> {
    const { db, eventStore: store, log } = this.ctx;
    if (!store?.readySinceStart || Date.now() < this.askAgainAt) return;
    const { rows: due } = await db.execute<{ id: string }>(sql`
      select d.id from email_databases d where d.analytics_database_id is not null and exists (select 1 from email_message_events e where e.copied_to_analytics = false and e.email_database_id = d.id)
      union select email_database_id from email_analytics_copies order by id`);
    if (due.length === 0) return;
    // A store that hangs is found out here, and not by a batch.
    if (!(await store.reachable())) return this.wait();
    for (const { id } of due) {
      if ((this.later.get(id) ?? 0) > Date.now()) continue;
      try {
        for (;;) {
          if (stopping()) return;
          const { done, full, later } = await copyToAnalytics(this.ctx, id);
          if (later) this.later.set(id, Date.now() + LATER_MS);
          if (later || !full || done === 0) break;
        }
      } catch (error) {
        if (error instanceof ApiError && error.code === 'analytics_unavailable') return this.wait();
        this.later.set(id, Date.now() + LATER_MS);
        log.error({ err: error, emailDatabaseId: id }, 'email events could not be copied to the linked analytics database, they are tried again');
      }
    }
    if (this.away) log.info('email events are copied to the linked analytics databases again');
    this.away = false;
  }

  private wait(): void {
    this.askAgainAt = Date.now() + AGAIN_MS;
    if (!this.away) this.ctx.log.warn('The event store does not answer. Email goes on without it, and its events are copied to the linked analytics databases once it is back.');
    this.away = true;
  }
}

// --- Clicks that must go -----------------------------------------------------------------

/**
 * EM-251, AN-049: the clicks of a user ID that were copied, or are on their way, are to be deleted; of everybody, without one. In the transaction of what
 * makes it so. Nothing when no analytics database is linked: a link that was taken away took its clicks with it.
 */
export async function queueClickRemoval(tx: Db, databaseId: string, userId: string | null): Promise<void> {
  const [target] = await tx.select({ key: analyticsDatabases.key, secret: analyticsDatabases.installationSecret }).from(emailDatabases).innerJoin(analyticsDatabases, eq(analyticsDatabases.id, emailDatabases.analyticsDatabaseId)).where(eq(emailDatabases.id, databaseId));
  if (!target) return;
  await tx.insert(emailClickRemovals).values({ emailDatabaseId: databaseId, analyticsDatabaseKey: target.key, installationId: userId === null ? null : serverInstallationId(target.secret, userId), createdAt: sql`clock_timestamp()` });
}

const HOUR = 3_600_000;
/** Of the oldest, so that every click is gone within the day. A link that is taken away does not wait. */
const REMOVED_AFTER_MS = 20 * HOUR;
const FIRSTS = ['installation_first', 'user_first'] as const;
const SUBMITTED = { lightweight_deletes_sync: '0', mutations_sync: '0' };
const IN_ONE = 1_000;

type Removal = typeof emailClickRemovals.$inferSelect;

/** In slices, since ClickHouse takes 128 KB a parameter. By the time of the click: one that was on its way arrives later than the withdrawal, and one made after another agreement stays. */
function clicksOf(p: SqlParams, rows: readonly Removal[]): string {
  const until = ({ createdAt }: Removal) => eventStoreTime(createdAt.getTime() + 1);
  const time = "DateTime64(3, 'UTC')";
  const conditions = [...grouped(rows, (row) => row.emailDatabaseId)].flatMap(([database, all]) => {
    const from = `credential_id = ${p.add(database, 'String')}`;
    const whole = all.filter((row) => row.installationId === null).toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    const people = all.filter((row) => row.installationId !== null);
    return [
      ...(whole ? [`(${from} AND effective_time <= ${p.add(until(whole), time)})`] : []),
      ...Array.from({ length: Math.ceil(people.length / IN_ONE) }, (_, i) => {
        const some = people.slice(i * IN_ONE, (i + 1) * IN_ONE);
        const [ids, times] = [p.add(some.map((row) => row.installationId!), 'Array(UUID)'), p.add(some.map(until), `Array(${time})`)];
        return `(${from} AND installation_id IN ${ids} AND arrayExists((id, before) -> installation_id = id AND effective_time <= before, ${ids}, ${times}))`;
      }),
    ];
  });
  return `(${conditions.join(' OR ')})`;
}

/**
 * The pass, one deletion a day in each analytics database for all the withdrawals of the day. One that is stuck holds back no other. Each step may be done again: the events first; once none is left, what was derived from them, which the clicks that stay
 * make anew. A database or an event name that is gone took its rows with it. One that finds nothing is over only when nothing can arrive any more: neither an insert that was given up nor a batch begun before it.
 */
export async function forgetCopiedClicks(ctx: AppContext, now = Date.now()): Promise<void> {
  const r = emailClickRemovals;
  // What nobody will copy: of a link that is gone.
  await ctx.db.execute(sql`update email_message_events e set copied_to_analytics = null from email_databases d where d.id = e.email_database_id and e.copied_to_analytics = false and (d.analytics_database_id is null or e.recorded_at < d.analytics_linked_at)`);
  const store = ctx.eventStore;
  if (!store?.readySinceStart || (await ctx.db.$count(r)) === 0) return;
  if (!(await store.reachable())) return sayAway(ctx);
  // Of the databases that have none under way, those where one is due: with everything that waits there.
  await ctx.db.execute(sql`
    update email_click_removals set begun_at = ${new Date(now).toISOString()}::timestamptz
    where analytics_database_key in (select analytics_database_key from email_click_removals where installation_id is null or created_at <= ${new Date(now - REMOVED_AFTER_MS).toISOString()}::timestamptz)
      and analytics_database_key not in (select analytics_database_key from email_click_removals where begun_at is not null)`);
  const batch = await ctx.db.select().from(r).where(isNotNull(r.begunAt)).orderBy(r.id);
  let silent = false;
  for (const [key, rows] of grouped(batch, (row) => String(row.analyticsDatabaseKey))) {
    try {
      if (await clicksGone(ctx, store, Number(key), rows, now)) for (let i = 0; i < rows.length; i += IN_ONE) await ctx.db.delete(r).where(inArray(r.id, rows.slice(i, i + IN_ONE).map(({ id }) => id)));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'analytics_unavailable') {
        silent = true;
        sayAway(ctx);
      } else ctx.log.error({ err: error, databaseKey: Number(key) }, 'copied clicks could not be deleted from an analytics database, it is tried again');
    }
  }
  if (!silent) away.delete(ctx);
}

const away = new WeakSet<AppContext>();
/** Once for each outage. */
function sayAway(ctx: AppContext): void {
  if (!away.has(ctx)) ctx.log.warn('The event store does not answer. The clicks that must leave the linked analytics databases are deleted once it is back.');
  away.add(ctx);
}

async function clicksGone(ctx: AppContext, store: EventStore, databaseKey: number, rows: Removal[], now: number): Promise<boolean> {
  const [target] = await ctx.db.select({ key: analyticsDatabases.key }).from(analyticsDatabases).where(eq(analyticsDatabases.key, databaseKey));
  const name = target && (await resolveEventNames(ctx.db, databaseKey, [COPIED_TYPES.clicked])).get(COPIED_TYPES.clicked);
  if (name?.status !== 'current') return true;
  const running = await mutationRunning(store, ['events', ...FIRSTS], databaseKey);
  if (running.running) {
    if (running.failure) ctx.log.warn({ databaseKey, reason: running.failure.slice(0, 300) }, 'the deletion of copied clicks keeps failing in the event store');
    return false;
  }
  const mine = (p: SqlParams) => `database_key = ${p.add(databaseKey, 'UInt32')} AND event_name_id = ${p.add(name.id, 'UInt32')}`;
  const p = new SqlParams();
  const where = `${mine(p)} AND ${clicksOf(p, rows)}`;
  const [left] = await store.query<{ n: string }>(`SELECT count() AS n FROM events WHERE ${where}`, p.values);
  if (Number(left!.n) > 0) {
    await store.command(`DELETE FROM events WHERE ${where}`, p.values, SUBMITTED);
    return false;
  }
  const last = new Date(Math.max(...rows.map(({ createdAt }) => createdAt.getTime())));
  if (now - last.getTime() <= SETTLED_MS) return false;
  if ((await ctx.db.$count(emailAnalyticsCopies, and(eq(emailAnalyticsCopies.analyticsDatabaseKey, databaseKey), lte(emailAnalyticsCopies.begunAt, last)))) > 0) return false;
  // The first click of each, which cohorts read. Deleted, then derived again: a deletion touches only what was there when it was asked for.
  const people = rows.some((row) => row.installationId === null) ? null : [...new Set(rows.map((row) => row.installationId!))];
  const slices = people === null ? [null] : Array.from({ length: Math.ceil(people.length / IN_ONE) }, (_, i) => people.slice(i * IN_ONE, (i + 1) * IN_ONE));
  for (const some of slices) {
    const of = (q: SqlParams, table: 'events' | (typeof FIRSTS)[number]) => {
      if (some === null) return mine(q);
      const ids = `installation_id IN ${q.add(some, 'Array(UUID)')}`;
      return `${mine(q)} AND ${table === 'user_first' ? `user_id IN (SELECT user_id FROM installation_users WHERE database_key = ${q.add(databaseKey, 'UInt32')} AND ${ids})` : ids}`;
    };
    for (const table of FIRSTS) {
      const q = new SqlParams();
      const condition = of(q, table);
      await store.command(`DELETE FROM ${table} WHERE ${condition}`, q.values, SUBMITTED);
    }
    const q = new SqlParams();
    const condition = of(q, 'events');
    await store.command(`INSERT INTO events_ingest SELECT *, true AS is_replay, 'none' AS session_event FROM events WHERE ${condition} AND ${(await readSkip(ctx, databaseKey)).events(q)}`, q.values);
  }
  return true;
}
