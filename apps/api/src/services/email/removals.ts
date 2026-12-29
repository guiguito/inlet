import { sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { UPLOADS_OVER } from '../purge.js';

/**
 * The deletion of an email database's rows (EM-004, EM-006, Foundations FD-005).
 *
 * In the deleting transaction the database's row goes, and by cascade everything but the
 * tables of `LARGE_TABLES`; `recordEmailRemoval` leaves behind what the workers need to finish:
 * the storage keys, in the purge queue every type uses, and the database, in
 * `email_database_removals`. `runEmailRemovals` then empties them in batches.
 */

/** Below this a batch commits in well under a second and never holds back a claim or a report. */
const BATCH_SIZE = 5_000;
/**
 * How long a removal is looked at again after its tables were found empty. A message queued or an
 * event stored by a transaction that began before the deletion can still appear once it commits.
 */
const SETTLE = sql`interval '1 day'`;

type LargeTable = { table: SQL; key: SQL; order: SQL };
/** Each large table with its primary key, and the order of the index that starts with the database. */
export const LARGE_TABLES: LargeTable[] = [
  { table: sql`email_messages`, key: sql`id`, order: sql`created_at` },
  { table: sql`email_message_events`, key: sql`email_database_id, recorded_at, id`, order: sql`recorded_at` },
  { table: sql`email_send_batches`, key: sql`id`, order: sql`first_attempt_at` },
  { table: sql`email_provider_events`, key: sql`connection_id, event_id`, order: sql`received_at` },
  { table: sql`email_custom_events`, key: sql`id`, order: sql`recorded_at` },
];

/** The keys of one batch. In that order, or PostgreSQL may read a whole table of others' rows for each. */
export const removalBatch = ({ table, key, order }: LargeTable, databaseId: string): SQL =>
  sql`select ${key} from ${table} where email_database_id = ${databaseId} order by ${order} limit ${BATCH_SIZE}`;

/**
 * Called inside the transaction that deletes the databases, before the delete. `databaseIds` is a
 * subquery yielding their IDs, as `deleteNotificationRows` takes. The rows are locked first, so
 * that a file being stored under one of them either has its key here or fails.
 */
export async function recordEmailRemoval(tx: Db, databaseIds: SQL): Promise<void> {
  await tx.execute(sql`select id from email_databases where id in (${databaseIds}) for update`);
  await tx.execute(sql`
    insert into email_database_removals (email_database_id, email_database_key)
    select id, key from email_databases where id in (${databaseIds})
    on conflict do nothing`);
  await tx.execute(sql`
    insert into storage_purge_queue (storage_key)
    select storage_key from email_media where email_database_id in (${databaseIds})
    union all select storage_key from email_attachments where email_database_id in (${databaseIds})
    union all select file_key from email_imports where email_database_id in (${databaseIds}) and file_key is not null
    union select storage_key from email_inbound_mail where email_database_id in (${databaseIds}) and storage_key is not null`);
  // An original has its key before it is uploaded, and may arrive after that purge.
  await tx.execute(sql`
    insert into storage_purge_queue (storage_key, next_attempt_at)
    select distinct storage_key, ${UPLOADS_OVER} from email_inbound_mail where email_database_id in (${databaseIds}) and storage_key is not null and state = 'stored'`);
}

/**
 * The worker's pass: empties the large tables of every deleted database, and forgets a database
 * once nothing is left. While an event store is configured the record stays for the pass that
 * deletes that store's copy (`event-store.ts`), which deletes it after.
 */
export async function runEmailRemovals(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const due = await ctx.db.execute<{ email_database_id: string }>(sql`select email_database_id from email_database_removals order by recorded_at`);
  let deleted = 0;
  for (const { email_database_id: id } of due.rows) {
    for (const large of LARGE_TABLES) {
      for (;;) {
        if (stopping()) return deleted;
        const batch = await ctx.db.execute(sql`delete from ${large.table} where (${large.key}) in (${removalBatch(large, id)})`);
        deleted += batch.rowCount ?? 0;
        if ((batch.rowCount ?? 0) < BATCH_SIZE) break;
      }
    }
    if (ctx.eventStore === null) {
      await ctx.db.execute(sql`delete from email_database_removals where email_database_id = ${id} and recorded_at < now() - ${SETTLE}`);
    }
  }
  return deleted;
}
