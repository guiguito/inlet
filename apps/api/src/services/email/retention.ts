import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases } from '../../db/schema.js';
import { effectiveEmailRetention, type EmailRetention } from './databases.js';
import { forgetOldMail } from './inbound/mail.js';
import { removeContent } from './states.js';

/**
 * What leaves with time (EM-140 to EM-142): the content of messages, then the messages with their events, the events by
 * themselves, the records of batches, and what arrived with its originals (SU-140). Counters, contacts, consent, suppressions and activity stay. What else ends by its
 * age has its own pass: provider events, idempotency keys, webhook deliveries, import files, content not to keep.
 *
 * It gives way to sending. A batch is small, takes only rows that nobody holds, and is followed by a pause as long as it
 * took, so it uses half of one connection at most. Every email database has its turn after each batch.
 */

const BATCH = 1_000;
/** For what is deleted by a range of an index, with no other table to look at. */
const ROWS = 5_000;
/** EM-141: with content at 0 days, how long one whose outcome is not known keeps its own. */
const UNKNOWN_HOURS = 48;
/** Nothing asks about a batch once its messages have their outcome; a week is for whoever looks into an incident. */
const BATCH_DAYS = 7;

/** A message is over once it can no longer leave: not one that waits or is being sent, nor one of a batch whose answer is awaited or that may be repeated, which takes all of its members (EM-142, EM-224). */
const over = sql`m.state not in ('pending', 'queued', 'sending') and not exists (select 1 from email_send_batches b where b.id = m.batch_id and (b.resolve_at is not null or (b.outcome is null and b.last_attempt_at > now() - interval '10 minutes')))`;
/** EM-141: its age, from its last attempt, or from its end when it was never attempted. */
const age = sql`coalesce(m.last_attempt_at, m.state_at)`;

type Step = { most: number; run: (db: Db, databaseId: string, kept: EmailRetention) => Promise<number> };

/** EM-141. The predicate repeats that of `email_messages_content_idx`. */
export const contentDue = (databaseId: string, { contentDays }: Pick<EmailRetention, 'contentDays'>): SQL => sql`
  select m.id from email_messages m
  where m.email_database_id = ${databaseId} and m.content_removed_at is null and ${over} and ${age} < now() - make_interval(days => ${contentDays})
    and (m.state <> 'unknown' or ${age} < now() - make_interval(hours => ${contentDays === 0 ? UNKNOWN_HOURS : contentDays * 24}))
  order by ${age} limit ${BATCH}`;

async function forgetContent(db: Db, databaseId: string, kept: EmailRetention): Promise<number> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`${contentDue(databaseId, kept)} for update of m skip locked`);
    await removeContent(tx, rows.map(({ id }) => id));
    return rows.length;
  });
}

/**
 * EM-140. By the log's index: a message is created before its last attempt, so what is due is among the oldest. Those of an issue or a
 * campaign that is not over stay, however long it is paused or held: they alone say whom it reached, and so that it may not begin again (EM-217). So do those of a goal that is still open, which are what it is read from.
 */
export const messagesDue = (databaseId: string, { messageMonths }: Pick<EmailRetention, 'messageMonths'>): SQL => sql`
  select m.id from email_messages m
  where m.email_database_id = ${databaseId} and m.created_at < now() - make_interval(months => ${messageMonths}) and ${age} < now() - make_interval(months => ${messageMonths}) and ${over}
    and not exists (select 1 from email_sendings s where s.id = m.sending_id and (s.finished_at is null or (s.goal_until is not null and s.goal_figures is null)))
  order by m.created_at, m.id limit ${BATCH}`;

/** The contacts come before their messages, as for a deletion and an erasure, since what they received is written to them; and one that moved meanwhile is left for the next pass. */
async function forgetMessages(db: Db, databaseId: string, kept: EmailRetention): Promise<number> {
  return db.transaction(async (tx) => {
    const { rows: due } = await tx.execute<{ id: string }>(messagesDue(databaseId, kept));
    if (due.length === 0) return 0;
    const chosen = sql`${sql.param(due.map(({ id }) => id))}::text[]`;
    await tx.execute(sql`select 1 from email_contacts where id in (select contact_id from email_messages where id = any(${chosen}) and sending_kind in ('issue', 'campaign', 'flow')) order by id for key share`);
    const { rows } = await tx.execute<{ id: string }>(sql`select m.id from email_messages m where m.id = any(${chosen}) and ${over} order by m.id for update of m skip locked`);
    if (rows.length === 0) return 0;
    const ids = sql`${sql.param(rows.map(({ id }) => id))}::text[]`;
    // EM-142: that a contact received it outlives the message. Whoever staged the audience may have written it already.
    await tx.execute(sql`
      insert into email_recipients (contact_id, sending_id, step, sending_kind, list_id, received_at)
      select c.id, m.sending_id, coalesce(m.step, ''), m.sending_kind, m.list_id, m.accepted_at from email_messages m join email_contacts c on c.id = m.contact_id
      where m.id = any(${ids}) and m.sending_kind in ('issue', 'campaign', 'flow') and m.sending_id is not null and m.accepted_at is not null and not m.on_test_connection
      order by c.id, m.sending_id on conflict do nothing`);
    await removeContent(tx, rows.map(({ id }) => id));
    await tx.execute(sql`delete from email_message_events where message_id = any(${ids})`);
    await tx.execute(sql`delete from email_messages where id = any(${ids})`);
    return rows.length;
  });
}

/** Up to the time of the last of a batch, so that PostgreSQL opens the one or two months it is in. */
async function forgetEvents(db: Db, databaseId: string, { eventDays }: EmailRetention): Promise<number> {
  const { rows } = await db.execute<{ upTo: string | null }>(sql`
    select max(recorded_at)::text as "upTo" from (
      select recorded_at from email_message_events where email_database_id = ${databaseId} and recorded_at < now() - make_interval(days => ${eventDays}) order by recorded_at limit ${ROWS}) first`);
  if (rows[0]!.upTo === null) return 0;
  return (await db.execute(sql`delete from email_message_events where email_database_id = ${databaseId} and recorded_at <= ${rows[0]!.upTo}::timestamptz`)).rowCount ?? 0;
}

/** EM-631: from when each was reported, so one told late is kept as long as the others. */
async function forgetCustomEvents(db: Db, databaseId: string, { customEventMonths }: EmailRetention): Promise<number> {
  return (await db.execute(sql`
    delete from email_custom_events where id in (
      select id from email_custom_events where email_database_id = ${databaseId} and recorded_at < now() - make_interval(months => ${customEventMonths}) order by recorded_at limit ${ROWS})`)).rowCount ?? 0;
}

/** Not by their outcome: one whose messages were all settled by events keeps none. What `resolve_at` still names is in doubt, and stays. */
async function forgetBatches(db: Db, databaseId: string): Promise<number> {
  return (await db.execute(sql`
    delete from email_send_batches where id in (
      select id from email_send_batches where email_database_id = ${databaseId} and first_attempt_at < now() - make_interval(days => ${BATCH_DAYS}) and resolve_at is null order by first_attempt_at limit ${ROWS})`)).rowCount ?? 0;
}

const steps: Step[] = [
  { most: BATCH, run: forgetContent },
  // As long as some go: those that somebody holds are passed over, and are not looked for beyond the batch.
  { most: 1, run: forgetMessages },
  { most: ROWS, run: forgetEvents },
  { most: ROWS, run: forgetCustomEvents },
  { most: ROWS, run: forgetBatches },
  { most: BATCH, run: (db, databaseId) => forgetOldMail(db, databaseId, BATCH) },
];

/**
 * The months that every email database is past, whole: a file deleted, in place of millions of rows. It needs the table for an
 * instant, and gives up when it is not free at once, so that no event waits behind it: it is tried again a minute later.
 */
export async function dropEventMonths(ctx: AppContext, databases: readonly Pick<EmailRetention, 'eventDays'>[]): Promise<string[]> {
  // Without an email database, the longest any could ask for.
  const days = Math.max(...(databases.length > 0 ? databases.map(({ eventDays }) => eventDays) : [ctx.env.limits.emailEventDaysMax]));
  const { rows } = await ctx.db.execute<{ name: string }>(sql`
    select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
    where i.inhparent = 'email_message_events'::regclass and c.relname ~ '^email_message_events_\\d{4}_\\d{2}$'
      and to_date(right(c.relname, 7), 'YYYY_MM') + interval '1 month' < (now() at time zone 'utc') - make_interval(days => ${days})
    order by 1`);
  const dropped: string[] = [];
  for (const { name } of rows) {
    try {
      await ctx.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '500ms'`);
        await tx.execute(sql`drop table ${sql.identifier(name)}`);
      });
      dropped.push(name);
    } catch (error) {
      if ((error as { cause?: { code?: unknown } }).cause?.code !== '55P03') throw error;
      break;
    }
  }
  return dropped;
}

/** The pass, each minute: content at 0 days goes "as soon as its outcome is known". Answers how many rows went. */
export async function runEmailRetention(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const databases = (await ctx.db.select().from(emailDatabases)).map((database) => ({ id: database.id, kept: effectiveEmailRetention(database, ctx.env.limits) }));
  await dropEventMonths(ctx, databases.map(({ kept }) => kept));
  // Without an event store there is no pass that forgets these; after its longest retention it holds none of their rows, should it come back.
  if (ctx.eventStore === null) await ctx.db.execute(sql`delete from email_pending_erasures where created_at < now() - make_interval(days => ${ctx.env.limits.emailEventStoreDays})`);
  let gone = 0;
  let due = databases.flatMap(({ id, kept }) => steps.map((step) => ({ id, kept, step })));
  while (due.length > 0) {
    const more: typeof due = [];
    for (const one of due) {
      if (stopping()) return gone;
      const began = performance.now();
      const removed = await one.step.run(ctx.db, one.id, one.kept);
      gone += removed;
      if (removed >= one.step.most) more.push(one);
      if (removed > 0) await sleep(performance.now() - began);
    }
    due = more;
  }
  return gone;
}
