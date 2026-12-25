import { sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { ApiError } from '../../lib/errors.js';

/**
 * What support adds to the pages of the other capabilities: the counts of a crash group (CR-122) and the conversations that carry
 * an ID (SU-104). They neither slow nor fail those pages, so all of it has a second: the rights, the wait for a turn and for a
 * connection, and the queries. Past that it is not known, which is never said as none.
 */
const BESIDE_MS = 1_000;
/** For the whole server: however many such pages are open while support hangs, each kind of place holds two connections, and reports have the rest. */
const AT_ONCE = 2;
type Places = { taken: number; queue: (() => void)[] };
const places: Places = { taken: 0, queue: [] };
/** Of those who ask what they may read, apart: who may read nothing never waits for the conversations of others. */
const placesOfRights: Places = { taken: 0, queue: [] };

/** A place among the two, waited for without a connection. Whoever `over` ends leaves the queue. */
async function takePlace(among: Places, over: AbortSignal): Promise<void> {
  const { queue } = among;
  over.throwIfAborted();
  if (among.taken < AT_ONCE) {
    among.taken += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const enter = () => {
      over.removeEventListener('abort', leave);
      resolve();
    };
    const leave = () => {
      queue.splice(queue.indexOf(enter), 1);
      reject(over.reason as Error);
    };
    queue.push(enter);
    over.addEventListener('abort', leave, { once: true });
  });
}
/** To the next in the queue, or free. */
function leavePlace(among: Places): void {
  const next = among.queue.shift();
  if (next) next();
  else among.taken -= 1;
}

/** Runs its queries in one of the two places. Between two of them, call `goOn`: nobody waits for an answer that is late. */
export type InPlace = <T>(work: (tx: Db, goOn: () => void) => Promise<T>) => Promise<T>;

/** `support_busy` when it is late. `forRights` is for the look at what the reader may read, and for nothing else. */
export async function besideAPage<T>(ctx: AppContext, work: (inPlace: InPlace, forRights: InPlace) => Promise<T>): Promise<T> {
  const over = AbortSignal.timeout(BESIDE_MS);
  const late = new Promise<never>((_, reject) => over.addEventListener('abort', () => reject(over.reason as Error)));
  const among = (kind: Places): InPlace => async (queries) => {
    await takePlace(kind, over);
    try {
      return await ctx.db.transaction(async (tx) => {
        // The connection came too late.
        over.throwIfAborted();
        // The answer does not wait for a query that hangs, and PostgreSQL ends it, or it would keep its connection.
        await tx.execute(sql`select set_config('statement_timeout', ${String(BESIDE_MS)}, true)`);
        return queries(tx, () => over.throwIfAborted());
      });
    } finally {
      leavePlace(kind);
    }
  };
  try {
    return await Promise.race([work(among(places), among(placesOfRights)), late]);
  } catch (error) {
    if (!over.aborted) throw error;
    throw new ApiError('support_busy', 'Support did not answer within a second. What it holds here is not known: try again in a moment.', undefined, { retryAfterSeconds: 5 });
  }
}
