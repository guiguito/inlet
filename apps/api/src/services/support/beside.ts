import { sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { ApiError } from '../../lib/errors.js';

/**
 * Reads that must not take Inlet along when a table they need hangs: under a VACUUM FULL, a migration that waits for its lock, a
 * stalled disk. They have a limit, for the wait and the queries together, and few places, waited for without a connection. Past the
 * limit the answer is `support_busy`: it is not known, which is never said as none.
 *
 * Each kind of read has places of its own, so that no kind holds another. The pool has ten connections: `crash_reports`, when it
 * hangs, takes four of them at most, and `support_conversations`, which nearly every kind reads, nine.
 */
export type Places = { atOnce: number; taken: number; queue: (() => void)[] };
/** For the whole server. */
export const placesFor = (atOnce: number): Places => ({ atOnce, taken: 0, queue: [] });

/** A place, waited for without a connection. Whoever `over` ends leaves the queue. */
async function takePlace(among: Places, over: AbortSignal): Promise<void> {
  const { queue } = among;
  over.throwIfAborted();
  if (among.taken < among.atOnce) {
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

/** Runs its queries in one of the places. Between two of them, call `goOn`: nobody waits for an answer that is late. */
export type InPlace = <T>(work: (tx: Db, goOn: () => void) => Promise<T>) => Promise<T>;

/** `late` is what is said when the limit is over. `gone`: the reader left, and what waits or has more to ask stops. */
type Limit = { ms: number; late: string; gone?: AbortSignal | undefined };

export async function withinLimit<T>(ctx: AppContext, { ms, late: message, gone }: Limit, work: (among: (kind: Places) => InPlace) => Promise<T>): Promise<T> {
  const limit = AbortSignal.timeout(ms);
  const over = gone ? AbortSignal.any([limit, gone]) : limit;
  const late = new Promise<never>((_, reject) => over.addEventListener('abort', () => reject(over.reason as Error)));
  const among = (kind: Places): InPlace => async (queries) => {
    await takePlace(kind, over);
    try {
      return await ctx.db.transaction(async (tx) => {
        // The connection came too late.
        over.throwIfAborted();
        // The answer does not wait for a query that hangs, and PostgreSQL ends it, or it would keep its connection.
        await tx.execute(sql`select set_config('statement_timeout', ${String(ms)}, true)`);
        return queries(tx, () => over.throwIfAborted());
      });
    } finally {
      leavePlace(kind);
    }
  };
  try {
    return await Promise.race([work(among), late]);
  } catch (error) {
    // Nobody reads the answer: app.ts says 499 for it, and warns of nothing.
    if (gone?.aborted) throw gone.reason;
    if (!over.aborted) throw error;
    throw new ApiError('support_busy', message, undefined, { retryAfterSeconds: 5 });
  }
}

/**
 * What support adds to the pages of the other capabilities: the counts of a crash group (CR-122) and the conversations that carry
 * an ID (SU-104). They neither slow nor fail those pages, so all of it has a second, the look at the rights included.
 */
const places = placesFor(2);
/** Of those who ask what they may read, apart: who may read nothing never waits for the conversations of others. */
const placesOfRights = placesFor(2);

/** `forRights` is for the look at what the reader may read, and for nothing else. */
export const besideAPage = <T>(ctx: AppContext, work: (inPlace: InPlace, forRights: InPlace) => Promise<T>): Promise<T> =>
  withinLimit(ctx, { ms: 1_000, late: 'Support did not answer within a second. What it holds here is not known: try again in a moment.' }, (among) => work(among(places), among(placesOfRights)));
