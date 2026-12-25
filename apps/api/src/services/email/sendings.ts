import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { apiError } from '../../lib/errors.js';

/** Those that a list or a segment may not be taken from: scheduled, held, running or paused (EM-037, EM-068). */
export const usingSendings = (databaseId: string, uses: SQL): SQL => sql`email_database_id = ${databaseId} and state in ('scheduled', 'held', 'sending', 'paused') and ${uses}`;

/**
 * EM-005's one question: how many issues, campaigns and flows of these databases have messages
 * left to leave. Release 11 gives sendings a table and a state, and changes this function alone;
 * until then it reads them from the messages they staged. A transactional message is not one: it
 * cannot be paused, and is dropped with its database.
 */
export async function emailSendingsInProgress(db: Db, databaseIds: SQL): Promise<number> {
  // One branch per state, each the predicate of a partial index of the queue: never the whole log.
  const waiting = (state: SQL) => sql`
    select sending_id from email_messages
    where state = ${state} and email_database_id in (${databaseIds}) and sending_kind in ('issue', 'campaign', 'flow')`;
  const found = await db.execute<{ n: string }>(sql`
    select count(distinct sending_id) as n
    from (${waiting(sql`'pending'`)} union ${waiting(sql`'queued'`)} union ${waiting(sql`'sending'`)}) as waiting`);
  return Number(found.rows[0]?.n ?? 0);
}

export async function assertNoEmailSendingInProgress(tx: Db, databaseIds: SQL): Promise<void> {
  const n = await emailSendingsInProgress(tx, databaseIds);
  if (n > 0) {
    throw apiError('email_sending_in_progress', n === 1 ? 'A sending is in progress. Pause or stop it, then delete.' : `${n} sendings are in progress. Pause or stop them, then delete.`);
  }
}
