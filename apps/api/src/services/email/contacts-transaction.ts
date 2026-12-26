import { eq, inArray, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailLists } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { localDay } from '../analytics-derive.js';
import { queueWebhookEvents, type WebhookEvent } from './webhook-events.js';

/**
 * How writes about people are kept apart. Every write takes its locks in this order, imports
 * included, so that no two wait for each other:
 *
 * 1. `lockAddress`, once and first, when the act concerns an address that may have no contact yet:
 *    creating one, moving one there, suppressing it, leaving through a link. Several addresses are
 *    several transactions.
 * 2. The contacts' rows, `for update`, in the order of their IDs and in one statement, before their
 *    subscriptions, tags, choice, opt-outs and suppressions.
 * 3. The attribute keys of the database, for a new one (`observeAttributes`), or its event names (`custom-events.ts`).
 * 4. The day's figures of the lists, which every subscriber of a list shares: `countDay` keeps them
 *    until the work is done, and they are written last, in the order of the lists.
 *
 * So an unsubscribe and a subscribe of one person follow each other whether or not the person was
 * a contact when they began. What the rules leave, two contacts taking one user ID or a list
 * deleted meanwhile, a constraint or a deadlock catches, and the work runs again and sees the
 * other's result.
 */
const RETRIED = new Set(['23505', '23503', '40P01', '40001']);
const ATTEMPTS = 4;

export async function contactTransaction<T>(ctx: AppContext, work: (tx: Db) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { answer, after } = await ctx.db.transaction(async (tx) => {
        const running: Work = { ctx, figures: new Map(), last: [], after: [], told: [], note: { automaticMessagesHeld: 0 } };
        works.set(tx, running);
        const answer = await work(tx);
        for (const act of running.last) await act();
        const [first] = running.told;
        if (first) await queueWebhookEvents(tx, first.databaseId, running.told.map(({ event }) => event));
        await writeFigures(tx, running.figures);
        return { answer, after: running.after };
      });
      for (const act of after) act();
      return answer;
    } catch (error) {
      const failed = error as { code?: unknown; cause?: { code?: unknown } };
      const code = failed.cause?.code ?? failed.code;
      if (typeof code !== 'string' || !RETRIED.has(code)) throw error;
      // A list or a contact that has gone is seen by the next run. What stays missing is the database.
      if (attempt === ATTEMPTS) throw code === '23503' ? apiError('email_database_not_found', 'That email database does not exist.') : error;
    }
  }
}

/** Fewer contacts written than this, and a plan made for the tables as they were does no harm. */
const ANALYZE_FROM = 1_000;
let written = 0;

/** What was asked for is done: renewed figures make the next reads fast, and nothing depends on them. */
const heard = (ctx: AppContext) => (err: unknown): void => void ctx.log.warn({ err }, 'the statistics of the tables about people could not be renewed');

/** The planner's figures of the tables about people, renewed at once. A table that is being vacuumed or analyzed already is left alone. */
export async function renewStatistics(ctx: AppContext): Promise<void> {
  written = 0;
  await ctx.db.execute(sql`analyze (skip_locked) email_contacts, email_contact_tags, email_subscriptions, email_consent_records, email_opt_outs, email_suppressions`).catch(heard(ctx));
}

/**
 * After a write to many contacts. PostgreSQL renews its figures within a minute, and until then plans a filter for a table
 * as small as it was, comparing everybody with everybody: 3,000 contacts take 20 seconds. By its own rule, a tenth of the
 * table, so that a million contacts written a thousand at a time are not analyzed a thousand times.
 */
export async function contactsWritten(ctx: AppContext, contacts: number): Promise<void> {
  written += contacts;
  if (written < ANALYZE_FROM) return;
  const known = await ctx.db.execute<{ known: number }>(sql`select reltuples as known from pg_class where oid = 'email_contacts'::regclass`).catch(heard(ctx));
  if (known && written >= known.rows[0]!.known / 10) await renewStatistics(ctx);
}

/** Until the transaction ends. The hash is keyed by the database's secret, so two databases never share one. */
export async function lockAddress(tx: Db, addressHash: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${addressHash}, 0))`);
}

type Figure = 'subscribed' | 'unsubscribed' | 'removed';
type Figures = Map<string, Record<Figure, number>>;
type Work = { ctx: AppContext; figures: Figures; last: (() => Promise<void>)[]; after: (() => void)[]; told: { databaseId: string; event: WebhookEvent }[]; note: Note };
/** What the answer of a call says beside what it asked for: how many of the messages it caused wait for a person (EM-153). */
type Note = { automaticMessagesHeld: number };
const works = new WeakMap<Db, Work>();
const workOf = (tx: Db): Work => {
  const found = works.get(tx);
  if (!found) throw new Error('A write about people runs in contactTransaction.');
  return found;
};

/** The application a write about people runs in: a confirmation it asks for is queued with its limits. */
export const contextOf = (tx: Db): AppContext => workOf(tx).ctx;

/** In this transaction, once everything it was asked for is written. */
export const atTheEnd = (tx: Db, act: () => Promise<void>): void => void workOf(tx).last.push(act);

/** To be read once it has committed. A transaction that runs again has another. */
export const noteOf = (tx: Db): Note => workOf(tx).note;

/** `contactTransaction`, with what its note says once it has committed. */
export async function noted<T>(ctx: AppContext, work: (tx: Db) => Promise<T>): Promise<{ answer: T } & Note> {
  let note!: Note;
  const answer = await contactTransaction(ctx, (tx) => {
    note = noteOf(tx);
    return work(tx);
  });
  return { answer, ...note };
}

/** Once this transaction has committed, and never for one that ran again or failed. */
export const afterCommit = (tx: Db, act: () => void): void => void workOf(tx).after.push(act);

/**
 * EM-131: what outbound webhooks are told of the people this transaction writes, in one statement at its end. A transaction
 * is about one email database.
 */
export const announce = (tx: Db, databaseId: string, event: WebhookEvent): void => void workOf(tx).told.push({ databaseId, event });

/** EM-104: one more today on this list, once the transaction ends. */
export function countDay(tx: Db, listId: string, figure: Figure): void {
  const { figures } = workOf(tx);
  const day = figures.get(listId) ?? { subscribed: 0, unsubscribed: 0, removed: 0 };
  day[figure] += 1;
  figures.set(listId, day);
}

async function writeFigures(tx: Db, figures: Figures): Promise<void> {
  if (figures.size === 0) return;
  const lists = await tx.select({ id: emailLists.id, timezone: emailDatabases.timezone }).from(emailLists).innerJoin(emailDatabases, eq(emailDatabases.id, emailLists.emailDatabaseId)).where(inArray(emailLists.id, [...figures.keys()]));
  const days = new Map(lists.map(({ id, timezone }) => [id, localDay(Date.now(), timezone)]));
  const rows = [...figures].flatMap(([list_id, counts]) => (days.has(list_id) ? [{ list_id, day: days.get(list_id), ...counts }] : []));
  await tx.execute(sql`
    insert into email_list_daily (list_id, day, subscribed, unsubscribed, removed)
    select l.id, f.day, f.subscribed, f.unsubscribed, f.removed
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as f (list_id text, day date, subscribed int, unsubscribed int, removed int) join email_lists l on l.id = f.list_id
    order by l.id
    on conflict (list_id, day) do update set
      subscribed = email_list_daily.subscribed + excluded.subscribed,
      unsubscribed = email_list_daily.unsubscribed + excluded.unsubscribed,
      removed = email_list_daily.removed + excluded.removed`);
}
