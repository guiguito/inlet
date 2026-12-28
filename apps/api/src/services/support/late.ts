import { and, asc, inArray, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { supportConversations } from '../../db/schema.js';
import { emailMayLeave } from './hold.js';
import { isLateSql } from './inbox.js';
import { announceLateConversations, isOn } from './notices.js';

/** SU-124: that somebody waits for longer than the reply target, announced once for each wait. */

const c = supportConversations;
const BATCH = 1_000;

/**
 * One announcement a pass for each database: of the conversation by itself, or of how many when they are several. So the first pass
 * after a target is set, or shortened, or after Slack or the server was off, says one thing of all those that wait already.
 *
 * `late_told_for` is written in the transaction that queues the announcement, under the lock of the conversation, and it holds the
 * wait and not a yes: a reply that is taken back gives the same wait back, which is not announced again. Whoever answers at this moment has that lock, and is passed over.
 * What was answered since it was queued is found when the message is written (`renderConversation`). Nothing is marked while nobody would be told, nor during the hold of a restore,
 * whose original may have answered them.
 *
 * Answers how many are Late that were not before.
 */
export async function announceLate(ctx: AppContext, now: number = ctx.now()): Promise<number> {
  const due = and(isLateSql(now), sql`${c.lateToldFor} is distinct from ${c.awaitingSince}`);
  const { rows: databases } = await ctx.db.execute<{ id: string }>(sql`
    select d.id from support_databases d where d.reply_target_hours is not null and ${isOn(sql`d.id`, 'support_late')}
       and ${emailMayLeave(ctx, sql`d.id`)} and exists (select 1 from ${c} where ${c.supportDatabaseId} = d.id and ${due}) order by d.id`);
  let told = 0;
  for (const { id: databaseId } of databases) {
    try {
      for (let isFirst = true; ; isFirst = false) {
        const found = await ctx.db.transaction(async (tx) => {
          if ((await tx.execute(sql`select id from support_databases where id = ${databaseId} for key share skip locked`)).rows.length === 0) return 0;
          const late = await tx.select({ id: c.id }).from(c).where(and(sql`${c.supportDatabaseId} = ${databaseId}`, due)).orderBy(asc(c.awaitingSince), asc(c.id)).limit(BATCH).for('update', { skipLocked: true });
          if (late.length === 0) return 0;
          const ids = late.map(({ id }) => id);
          // The rest of more than a thousand is in the number of the first message, which is counted when it leaves.
          if (isFirst) {
            const { rows } = await tx.execute<{ since: string; until: string }>(sql`select min(${c.awaitingSince})::text as since, max(${c.awaitingSince})::text as until from ${c} where ${c.supportDatabaseId} = ${databaseId} and ${due}`);
            await announceLateConversations(tx, databaseId, ids, rows[0]!);
          }
          await tx.update(c).set({ lateToldFor: sql`${c.awaitingSince}` }).where(inArray(c.id, ids));
          return late.length;
        });
        told += found;
        if (found < BATCH) break;
      }
    } catch (error) {
      ctx.log.error({ err: error, databaseId }, 'the late conversations could not be announced');
    }
  }
  return told;
}
