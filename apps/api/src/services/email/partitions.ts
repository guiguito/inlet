import { sql } from 'drizzle-orm';
import type { Db } from '../../db/index.js';

/** How many months beyond the current one exist at any time, so that a worker stopped for weeks still finds one. */
const MONTHS_AHEAD = 3;

/**
 * Email PRD 9.1: creates the month partitions of `email_message_events` for `now` and the months
 * ahead. Run at start and once a day; harmless when they exist.
 *
 * Each month is a table filled and then attached, rather than `PARTITION OF`: rows of that month
 * the default partition caught move with it (creating the partition over them would fail), and the
 * parent is not locked against the events being written meanwhile. The advisory lock keeps two
 * instances starting together from creating the same month.
 */
export async function ensureEventPartitions(db: Db, now: Date): Promise<string[]> {
  const created: string[] = [];
  for (let ahead = 0; ahead <= MONTHS_AHEAD; ahead += 1) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead, 1));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead + 1, 1));
    const name = eventPartitionName(from);
    // Built from a date alone, so nothing here needs a parameter, which DDL does not take.
    const table = sql.raw(`"${name}"`);
    const [start, end] = [sql.raw(`'${from.toISOString()}'`), sql.raw(`'${to.toISOString()}'`)];
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('inlet.email_event_partitions'))`);
      const existing = await tx.execute<{ found: boolean }>(sql`select to_regclass(${`public.${name}`}) is not null as found`);
      if (existing.rows[0]?.found) return;
      // Attaching takes this lock on the default partition anyway. Taken first, it waits for an
      // event of that month still being written there, which would otherwise make attaching fail.
      await tx.execute(sql`lock table email_message_events_default in access exclusive mode`);
      await tx.execute(sql`create table ${table} (like email_message_events including defaults including constraints)`);
      await tx.execute(sql`
        with moved as (delete from email_message_events_default where recorded_at >= ${start} and recorded_at < ${end} returning *)
        insert into ${table} select * from moved`);
      await tx.execute(sql`alter table email_message_events attach partition ${table} for values from (${start}) to (${end})`);
      created.push(name);
    });
  }
  return created;
}

/** `email_message_events_2026_12`: piece 13 drops a month by this name once every database has let it go. */
export function eventPartitionName(month: Date): string {
  return `email_message_events_${month.getUTCFullYear()}_${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
}
