import { sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { RESTORED } from './hold.js';
import { changeMessages, removeContent } from './states.js';

/**
 * EM-078: 24 hours after a message with `storeContent: false` was due, its content goes, whatever became
 * of it. One that still waits cannot leave without it, and is canceled. One that is being sent has at most
 * minutes, and is met at the next pass. One that a backup brought back may have left since, so it is in doubt (`hold.ts`). Those that had their outcome lost theirs with it (`states.ts`).
 */
export async function forgetSecretContent(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  let forgotten = 0;
  while (!stopping()) {
    const hold = ctx.env.INLET_EMAIL_HOLD;
    const due = await ctx.db.execute<{ id: string; restored: boolean }>(sql`
      select m.id, ${hold} <> '' and d.released_hold_label is distinct from ${hold} and m.created_at <= d.hold_since as restored from email_messages m join email_databases d on d.id = m.email_database_id
      where m.content_removed_at is null and not m.store_content and coalesce(m.scheduled_at, m.created_at) < now() - interval '24 hours' and m.state <> 'sending'
      order by coalesce(m.scheduled_at, m.created_at) limit 500`);
    const ids = due.rows.map(({ id }) => id);
    if (ids.length === 0) return forgotten;
    const restored = new Set(due.rows.flatMap((row) => (row.restored ? [row.id] : [])));
    await ctx.db.transaction(async (tx) => {
      const canceled = await changeMessages(tx, ids, (message) =>
        message.state !== 'queued' && message.state !== 'pending' ? null : restored.has(message.id) ? { state: 'unknown', stateReason: RESTORED } : { state: 'canceled', stateReason: 'content_expired' });
      const gone = new Set(canceled.flatMap(({ id, state }) => (state === 'canceled' ? [id] : [])));
      await removeContent(tx, ids.filter((id) => !gone.has(id)));
    });
    forgotten += ids.length;
    if (ids.length < 500) break;
  }
  return forgotten;
}
