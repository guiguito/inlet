import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { supportConversations, supportDatabases } from '../../db/schema.js';
import { effectiveSupportRetention } from './databases.js';
import { deleteWhole } from './triage.js';

/** SU-140: conversations go some months after their last entry. */

const BATCH = 500;
const c = supportConversations;

/**
 * Every database in turn, by batches. One that waits for the team is never deleted, however old, and one in Filtered has 30 days
 * of its own (`deleteFiltered`). Those merged into a conversation go with it. Returns how many went.
 *
 * Each has a transaction of its own, so nobody waits for the pass; one that cannot be deleted is logged and passed over.
 */
export async function runSupportRetention(ctx: AppContext, now: Date = new Date(ctx.now())): Promise<number> {
  const d = supportDatabases;
  let gone = 0;
  for (const { id: databaseId } of await ctx.db.select({ id: d.id }).from(d).where(isNotNull(d.retentionMonths)).orderBy(d.id)) {
    let after: { at: string; id: string } | null = null;
    for (;;) {
      // Asked again for each batch: a backlog takes a while, and an Admin may lengthen it meanwhile.
      const [database] = await ctx.db.select({ retentionMonths: d.retentionMonths }).from(d).where(eq(d.id, databaseId));
      const months = database ? effectiveSupportRetention(database, ctx.env.limits) : null;
      if (months === null) break;
      const before = sql`(${now.toISOString()}::timestamptz - make_interval(months => ${months}))`;
      // As the index `support_conversations_state_idx` has it.
      const due = sql`${c.filteredReason} is null and ${c.mergedInto} is null and ${inArray(c.state, ['waiting', 'solved'])} and ${c.lastEntryAt} < ${before}`;
      const { rows }: { rows: { id: string; at: string }[] } = await ctx.db.execute<{ id: string; at: string }>(sql`
        select ${c.id} as id, ${c.lastEntryAt}::text as at from ${c}
         where ${and(eq(c.supportDatabaseId, databaseId), due, after ? sql`(${c.lastEntryAt}, ${c.id}) > (${after.at}::timestamptz, ${after.id})` : undefined)}
         order by ${c.lastEntryAt}, ${c.id} limit ${BATCH}`);
      for (const { id } of rows) {
        try {
          // Somebody may have written, or opened it again, since.
          if (await deleteWhole(ctx, databaseId, id, async (tx) => (await tx.$count(c, and(eq(c.id, id), due))) > 0)) gone += 1;
        } catch (error) {
          ctx.log.error({ err: error, conversationId: id }, 'a conversation past its retention could not be deleted');
        }
      }
      after = rows.at(-1) ?? null;
      if (rows.length < BATCH) break;
    }
  }
  return gone;
}
