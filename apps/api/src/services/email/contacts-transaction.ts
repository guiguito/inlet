import { sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { apiError } from '../../lib/errors.js';

/**
 * How writes about people are kept apart. Every write takes its locks in this order, imports
 * included, so that no two wait for each other:
 *
 * 1. `lockAddress`, once and first, when the act concerns an address that may have no contact yet:
 *    creating one, moving one there, suppressing it, leaving through a link. Several addresses are
 *    several transactions.
 * 2. The contacts' rows, `for update`, in the order of their IDs and in one statement, before their
 *    subscriptions, tags, choice, opt-outs and suppressions.
 * 3. The attribute keys of the database, for a new one (`observeAttributes`).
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
      return await ctx.db.transaction(async (tx) => {
        const figures: Figures = new Map();
        figuresOf.set(tx, figures);
        const result = await work(tx);
        await writeFigures(tx, figures);
        return result;
      });
    } catch (error) {
      const failed = error as { code?: unknown; cause?: { code?: unknown } };
      const code = failed.cause?.code ?? failed.code;
      if (typeof code !== 'string' || !RETRIED.has(code)) throw error;
      // A list or a contact that has gone is seen by the next run. What stays missing is the database.
      if (attempt === ATTEMPTS) throw code === '23503' ? apiError('email_database_not_found', 'That email database does not exist.') : error;
    }
  }
}

/** Until the transaction ends. The hash is keyed by the database's secret, so two databases never share one. */
export async function lockAddress(tx: Db, addressHash: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${addressHash}, 0))`);
}

type Figure = 'subscribed' | 'unsubscribed' | 'removed';
type Figures = Map<string, Record<Figure, number>>;
const figuresOf = new WeakMap<Db, Figures>();

/** EM-104: one more today on this list, once the transaction ends. */
export function countDay(tx: Db, listId: string, figure: Figure): void {
  const figures = figuresOf.get(tx);
  if (!figures) throw new Error('A write about people runs in contactTransaction.');
  const day = figures.get(listId) ?? { subscribed: 0, unsubscribed: 0, removed: 0 };
  day[figure] += 1;
  figures.set(listId, day);
}

async function writeFigures(tx: Db, figures: Figures): Promise<void> {
  if (figures.size === 0) return;
  const rows = [...figures].map(([list_id, counts]) => ({ list_id, ...counts }));
  await tx.execute(sql`
    insert into email_list_daily (list_id, day, subscribed, unsubscribed, removed)
    select l.id, (now() at time zone 'utc')::date, f.subscribed, f.unsubscribed, f.removed
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as f (list_id text, subscribed int, unsubscribed int, removed int) join email_lists l on l.id = f.list_id
    order by l.id
    on conflict (list_id, day) do update set
      subscribed = email_list_daily.subscribed + excluded.subscribed,
      unsubscribed = email_list_daily.unsubscribed + excluded.unsubscribed,
      removed = email_list_daily.removed + excluded.removed`);
}
