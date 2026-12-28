import { ClickHouseError } from '@clickhouse/client';
import { inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { MessageKind } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { EventStore } from '../../db/clickhouse.js';
import type { Db } from '../../db/index.js';
import { emailDatabaseRemovals, emailPendingErasures, type EmailDatabaseRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { eventStoreTime } from '../analytics-derive.js';
import { STREAM_OF_KIND } from './content.js';
import { grouped } from './suppressions.js';

/**
 * The copy of email events in ClickHouse (EM-105, EM-107, EM-108, hub 9.2). PostgreSQL stays the source of truth: nothing here
 * is read to send, to suppress or to count, only by the detail of `event-store-reads.ts`. A deployment without ClickHouse
 * keeps `copied_to_event_store` false, so enabling it later copies whatever PostgreSQL still holds.
 *
 * One pass does everything in turn, so that a deletion never overtakes an insert of the same process:
 *
 * 1. copies the events that are not marked, whatever their order, then marks those that are still what was copied;
 * 2. deletes the rows of contacts who were erased or withdrew their agreement, and of events taken back (EM-146, EM-251);
 * 3. drops the partitions of deleted databases (EM-004), and every hour the months past their retention (EM-140) and the erasures that are done.
 */

const TABLE = 'email_events';
/** UNKNOWN_TABLE: a store of the version before Email that refused the table, or that Inlet may not migrate (DECISIONS 37.20). */
export const isOutdated = (error: unknown): boolean => error instanceof ClickHouseError && error.code === '60';
export const OUTDATED = 'The event store was created by an earlier version of Inlet and has no table for email events, so none is copied and their detail is not available. Sending, reports and everything else go on. See "To the release with Email" in docs/DEPLOYMENT.md.';
const BATCH = 5_000;
/** During an outage: how long until the store is asked again. */
const AGAIN_MS = 15_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** An insert whose answer never came may still be written this long after. */
export const SETTLED_MS = 10 * 60_000;

// --- Copying ------------------------------------------------------------------------

type Waiting = {
  key: number; database: string; recorded: string; id: string; type: string; occurred: string; bounce: string | null; machine: boolean; count: number; link: string | null; version: string | null; language: string | null; variant: string | null; test: boolean;
  message: string | null; contact: string | null; sending: string | null; kind: string | null; step: string | null; wave: number | null; stream: string | null; domain: string | null; connection: string | null; m_language: string | null; m_variant: string | null; m_test: boolean | null;
};

/** The oldest that wait, of databases that still exist. Exported for the plan check of `email-schema.test.ts`. */
export const waitingSql = (limit: number) => sql`
  select d.key, e.email_database_id as database, e.recorded_at::text as recorded, e.id, e.type, e.occurred_at::text as occurred, e.bounce_class as bounce, e.machine, e.count, e.link_id as link, e.content_version_id as version, e.language, e.variant, e.on_test_connection as test,
    e.message_id as message, m.contact_id as contact, m.sending_id as sending, m.sending_kind as kind, m.step, m.wave, m.stream, m.recipient_domain as domain, m.connection_id as connection, m.language as m_language, m.variant as m_variant, m.on_test_connection as m_test
  from email_message_events e join email_databases d on d.id = e.email_database_id left join email_messages m on m.id = e.message_id
  where not e.copied_to_event_store order by e.recorded_at limit ${limit}`;

const instant = (text: string): string => eventStoreTime(Date.parse(text));

/** Copies one batch. Answers how many rows it read. */
export async function copyEvents(ctx: AppContext, store: EventStore, limit = BATCH): Promise<number> {
  const waiting = (await ctx.db.execute<Waiting>(waitingSql(limit))).rows;
  if (waiting.length === 0) return 0;
  // A click or an opening in total names a content version, and this says of which sending.
  const versions = [...new Set(waiting.flatMap((one) => (one.message === null && one.version !== null ? [one.version] : [])))];
  const known = new Map(versions.length === 0 ? [] : (await ctx.db.execute<{ id: string; sending: string | null; kind: string; content: MessageKind | null }>(sql`
    select id, sending_id as sending, sending_kind as kind, jsonb_path_query_first(compiled, '$.*.*.kind') #>> '{}' as content from email_content_versions where id = any(${sql.param(versions)}::text[])`)).rows.map((row) => [row.id, row]));
  const copied = eventStoreTime(Date.now());
  await store.insert(TABLE, waiting.map((one) => {
    const version = one.message === null && one.version !== null ? known.get(one.version) : undefined;
    return {
      email_database_key: one.key, sending_id: one.sending ?? version?.sending ?? '', time: instant(one.occurred), recorded_time: instant(one.recorded), event_id: one.id, type: one.type,
      sending_kind: one.kind ?? version?.kind ?? '', stream: one.stream ?? (version?.content ? STREAM_OF_KIND[version.content] : ''), step: one.step ?? '', wave: one.wave ?? 0, variant: one.m_variant ?? one.variant ?? '', language: one.m_language ?? one.language ?? '',
      message_id: one.message ?? '', contact_id: one.contact ?? '', recipient_domain: one.domain ?? '', connection_id: one.connection ?? '', link_id: one.link ?? '', bounce_class: one.bounce ?? '',
      machine: one.machine, test_connection: one.m_test ?? one.test, count: one.count, copied_time: copied,
    };
  }));
  // Not one that changed since it was read: it is copied again, and that row counts.
  await ctx.db.execute(sql`
    update email_message_events e set copied_to_event_store = true
    from jsonb_to_recordset(${JSON.stringify(waiting.map(({ database, recorded, id, type, machine }) => ({ database, recorded, id, type, machine })))}::jsonb) c (database text, recorded timestamptz, id uuid, type inlet_email_event_type, machine boolean)
    where e.email_database_id = c.database and e.recorded_at = c.recorded and e.id = c.id and e.type = c.type and e.machine = c.machine`);
  return waiting.length;
}

// --- What must go ---------------------------------------------------------------------

/**
 * EM-146, EM-251: rows of the event store that must go, in the transaction of what makes them. `erasure`: a contact's, for the
 * erasure of piece 13, which takes the contact off its messages in the same transaction; `withdrawal`: its individual
 * openings and clicks; `event`: one event. What is recorded after this moment stays. Reads leave them out from now on.
 */
export async function forgetInEventStore(tx: Db, database: Pick<EmailDatabaseRow, 'key'>, kind: 'erasure' | 'withdrawal' | 'event', subject: string): Promise<void> {
  // The time of now, and not of the transaction: what another wrote before letting go of the contact's row is before it.
  await tx.insert(emailPendingErasures).values({ databaseKey: database.key, kind, subject, createdAt: sql`clock_timestamp()` });
}

/** SU-142: the same of these messages, which no contact names: all that was ever recorded of them, since only a domain and the ID of the message would be left. */
export async function forgetMessagesInEventStore(tx: Db, messageIds: readonly string[]): Promise<void> {
  await tx.execute(sql`
    insert into email_pending_erasures (email_database_key, kind, subject, created_at)
    select d.key, 'message', m.id, clock_timestamp() from email_messages m join email_databases d on d.id = m.email_database_id
     where m.id = any(${sql.param([...messageIds])}::text[]) and exists (select 1 from email_message_events e where e.message_id = m.id)`);
}

const ERASED_AT_ONCE = 1_000;

type Pending = typeof emailPendingErasures.$inferSelect;
type Params = Record<string, unknown>;
/** The rows some pending erasures are about, as a condition with its parameters. Their IDs are random and name nobody once the contact is gone. */
export function goneSql(pending: readonly Pick<Pending, 'kind' | 'subject' | 'createdAt'>[]): { condition: string; params: Params } {
  const params: Params = {};
  const add = (value: unknown[], type: string) => {
    const name = `gone_${Object.keys(params).length}`;
    params[name] = value;
    return `{${name}:Array(${type})}`;
  };
  // An import may bring the withdrawals of a hundred thousand people, and ClickHouse takes 128 KB a parameter.
  const conditions = (kind: Pending['kind'], of: (some: typeof pending) => string) => {
    const mine = pending.filter((one) => one.kind === kind);
    return Array.from({ length: Math.ceil(mine.length / ERASED_AT_ONCE) }, (_, k) => of(mine.slice(k * ERASED_AT_ONCE, (k + 1) * ERASED_AT_ONCE)));
  };
  const contacts = (some: typeof pending) => {
    const ids = add(some.map((one) => one.subject), 'String');
    // To the millisecond the store keeps, rounded up.
    const times = add(some.map((one) => eventStoreTime(one.createdAt.getTime() + 1)), "DateTime64(3, 'UTC')");
    return `(contact_id IN ${ids} AND arrayExists((id, before) -> contact_id = id AND recorded_time <= before, ${ids}, ${times}))`;
  };
  const all = [
    ...conditions('erasure', contacts),
    ...conditions('withdrawal', (some) => `(type IN ('opened', 'clicked') AND ${contacts(some)})`),
    ...conditions('message', (some) => `message_id IN ${add(some.map((one) => one.subject), 'String')}`),
    ...conditions('event', (some) => `(event_id IN ${add(some.map((one) => one.subject), 'UUID')} AND type = 'unsubscribed')`),
  ];
  return { condition: all.length > 0 ? `(${all.join(' OR ')})` : '(0)', params };
}


type Own = { rows: Pending[]; condition: string; params: Params };
async function pendingBy(ctx: AppContext, deleted: boolean): Promise<Own[]> {
  const pending = await ctx.db.select().from(emailPendingErasures).where(deleted ? isNotNull(emailPendingErasures.deletedAt) : isNull(emailPendingErasures.deletedAt)).orderBy(emailPendingErasures.id).limit(ERASED_AT_ONCE);
  return [...grouped(pending, (one) => String(one.databaseKey))].map(([key, rows]) => {
    const { condition, params } = goneSql(rows);
    return { rows, condition: `email_database_key = {key:UInt32} AND ${condition}`, params: { key: Number(key), ...params } };
  });
}
const idsOf = (rows: readonly Pending[]) => inArray(emailPendingErasures.id, rows.map((one) => one.id));

/** As the analytics erasures do (UX Analytics AN-184): deletes the rows, and looks again until none is left. */
export async function eraseEvents(ctx: AppContext, store: EventStore, now = Date.now()): Promise<void> {
  const waiting = await pendingBy(ctx, false);
  if (waiting.length === 0) return;
  const [running] = await store.query<{ n: string; failure: string }>(`SELECT count() AS n, max(latest_fail_reason) AS failure FROM system.mutations WHERE database = currentDatabase() AND table = '${TABLE}' AND NOT is_done`);
  if (Number(running!.n) > 0) {
    if (running!.failure) ctx.log.warn({ reason: running!.failure.slice(0, 300) }, 'the deletion of email events keeps failing in the event store');
    return;
  }
  for (const { condition, params, rows } of waiting) {
    const [left] = await store.query<{ n: string }>(`SELECT count() AS n FROM ${TABLE} WHERE ${condition}`, params);
    if (Number(left!.n) > 0) await store.command(`DELETE FROM ${TABLE} WHERE ${condition}`, params, { lightweight_deletes_sync: '0', mutations_sync: '0' });
    else {
      // An insert that was under way may still come.
      const settled = rows.filter((one) => now - one.createdAt.getTime() > SETTLED_MS);
      if (settled.length > 0) await ctx.db.update(emailPendingErasures).set({ deletedAt: new Date(now) }).where(idsOf(settled));
    }
  }
}

/** Forgets the erasures whose rows no file holds any more. Merges drop them by themselves; past half of the operator's bound they are made to. */
export async function forgetErased(ctx: AppContext, store: EventStore, now = Date.now()): Promise<void> {
  const half = (ctx.env.limits.analyticsErasureFileRemovalDays * DAY) / 2;
  for (const { condition, params, rows } of await pendingBy(ctx, true)) {
    const masked = await store.query<{ id: string }>(`SELECT DISTINCT _partition_id AS id FROM ${TABLE} WHERE ${condition} AND NOT _row_exists SETTINGS apply_deleted_mask = 0`, params);
    if (masked.length === 0) await ctx.db.delete(emailPendingErasures).where(idsOf(rows));
    else if (rows.some((one) => now - one.createdAt.getTime() > half)) for (const { id } of masked) await store.command(`ALTER TABLE ${TABLE} APPLY DELETED MASK IN PARTITION ID {partition:String}`, { partition: id }, { mutations_sync: '0' });
  }
}

// --- Whole partitions --------------------------------------------------------------------

type Partition = { id: string; key: number; month: string };
/** `<key>-<YYYYMM>`. */
async function partitions(store: EventStore): Promise<Partition[]> {
  const rows = await store.query<{ id: string }>(`SELECT DISTINCT partition_id AS id FROM system.parts WHERE database = currentDatabase() AND table = '${TABLE}' AND active`);
  return rows.map(({ id }) => ({ id, key: Number(id.split('-')[0]), month: id.split('-')[1]! }));
}
const drop = (store: EventStore, { id }: Partition) => store.command(`ALTER TABLE ${TABLE} DROP PARTITION ID {partition:String}`, { partition: id }, { max_partition_size_to_drop: '0' });

/** EM-004: the rows of deleted databases. `runEmailRemovals` empties PostgreSQL, and leaves the record to this pass while a store is configured. */
export async function removeDatabases(ctx: AppContext, store: EventStore): Promise<void> {
  const removed = await ctx.db.select().from(emailDatabaseRemovals);
  if (removed.length === 0) return;
  const keys = removed.map((one) => one.databaseKey);
  for (const partition of await partitions(store)) if (keys.includes(partition.key)) await drop(store, partition);
  // A day later, as `runEmailRemovals`: nothing that began before the deletion can still write.
  await ctx.db.execute(sql`delete from email_database_removals r where r.email_database_key = any(${sql.param(keys)}::int[]) and r.recorded_at < now() - interval '1 day' and not exists (select 1 from email_messages m where m.email_database_id = r.email_database_id)`);
  await ctx.db.delete(emailPendingErasures).where(inArray(emailPendingErasures.databaseKey, keys));
}

/** The first moment the store keeps, for every email database (EM-140, FD-032). Reads begin there; a month goes once all of it is before. */
export const keptSince = (ctx: Pick<AppContext, 'env'>, now = Date.now()): Date => new Date(now - ctx.env.limits.emailEventStoreDays * DAY);

/**
 * EM-140, and what a restored PostgreSQL no longer knows, as the analytics sweep does (DECISIONS 31.5): its keys are dropped and never
 * given again. The store is read first, so that a database made meanwhile does not look unknown.
 */
export async function tidyStore(ctx: AppContext, store: EventStore, now = Date.now()): Promise<void> {
  const held = await partitions(store);
  if (held.length === 0) return;
  const oldest = keptSince(ctx, now).toISOString().slice(0, 7).replace('-', '');
  const known = new Set((await ctx.db.execute<{ key: number }>(sql`select key from email_databases union select email_database_key from email_database_removals`)).rows.map((row) => row.key));
  for (const partition of held) if (partition.month < oldest || !known.has(partition.key)) await drop(store, partition);
  const last = Math.max(...held.map((one) => one.key));
  await ctx.db.execute(sql`select setval(pg_get_serial_sequence('email_databases', 'key'), ${last}) where ${last} > (select coalesce(max(last_value), 0) from pg_sequences where schemaname || '.' || sequencename = pg_get_serial_sequence('email_databases', 'key'))`);
}

// --- The pass ----------------------------------------------------------------------------

/** One for each application, run every two seconds. An outage is said once, and ends by itself. */
export class EventStoreCopy {
  private askAgainAt = 0;
  private away = false;
  private tidiedAt = 0;

  constructor(private readonly ctx: AppContext) {}

  async tick(stopping: () => boolean = () => false): Promise<void> {
    const store = this.ctx.eventStore;
    if (!store?.readySinceStart || Date.now() < this.askAgainAt) return;
    try {
      while (!stopping() && (await copyEvents(this.ctx, store)) === BATCH);
      if (stopping()) return;
      await eraseEvents(this.ctx, store);
      await removeDatabases(this.ctx, store);
      if (Date.now() - this.tidiedAt > HOUR) {
        await forgetErased(this.ctx, store);
        await tidyStore(this.ctx, store);
        this.tidiedAt = Date.now();
      }
      if (this.away) this.ctx.log.info('email events are copied to the event store again');
      this.away = false;
    } catch (error) {
      const outdated = isOutdated(error);
      if (!outdated && !(error instanceof ApiError && error.code === 'analytics_unavailable')) throw error;
      this.askAgainAt = Date.now() + AGAIN_MS;
      if (!this.away) this.ctx.log[outdated ? 'error' : 'warn'](outdated ? OUTDATED : 'The event store does not answer. Email goes on without it, and its events are copied once it is back.');
      this.away = true;
    }
  }
}
