import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { supportIdempotencyKeys } from '../../db/schema.js';
import { payloadHash } from '../../lib/crypto.js';
import { apiError } from '../../lib/errors.js';
import { shareDatabase } from './timeline.js';

/** SU-074: a request that may be sent again for 24 hours, as Email's (services/email/idempotency.ts), and in the caller's transaction. */

/** What a request that opens a conversation, or adds a message, is answered: IDs alone, since it is kept. */
export type Opened = { conversationId: string; number: number; entryId: string; continues: string | null };

/**
 * Does `work` once for a key. The key is taken first: a second request with it waits until the first has
 * committed, and gets its answer. A `work` that throws leaves no trace of the key.
 */
export async function once(tx: Db, databaseId: string, key: string | null, request: object, work: () => Promise<Opened>): Promise<Opened> {
  if (key === null) return work();
  await shareDatabase(tx, databaseId);
  const k = supportIdempotencyKeys;
  const its = and(eq(k.supportDatabaseId, databaseId), eq(k.key, key));
  const row = { requestHash: payloadHash(request), answer: {}, expiresAt: sql`now() + interval '24 hours'` };
  const [taken] = await tx.insert(k).values({ supportDatabaseId: databaseId, key, ...row }).onConflictDoUpdate({ target: [k.supportDatabaseId, k.key], set: row, setWhere: sql`${k.expiresAt} <= now()` }).returning({ key: k.key });
  if (!taken) {
    const [first] = await tx.select({ requestHash: k.requestHash, answer: k.answer }).from(k).where(its);
    if (first?.requestHash !== row.requestHash) throw apiError('idempotency_key_reused', 'This Idempotency-Key was used in the last 24 hours with another request. Use a new key for each request.');
    return first.answer as Opened;
  }
  const answer = await work();
  await tx.update(k).set({ answer }).where(its);
  return answer;
}

export const forgetOldKeys = (db: Db) => db.delete(supportIdempotencyKeys).where(sql`${supportIdempotencyKeys.expiresAt} <= now()`);
