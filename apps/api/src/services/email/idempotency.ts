import { and, eq, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailIdempotencyKeys } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';

/** EM-072: a request that may be sent again for 24 hours. The guarantee is Inlet's, whatever the provider offers. */

const HOURS = 24;

const reused = () => apiError('idempotency_key_reused', 'This Idempotency-Key was used in the last 24 hours with another request. Use a new key for a new message.');

/** The first answer to this key, or null when there is none. Refuses the same key with another request. */
export async function earlierAnswer<T>(db: Db, databaseId: string, key: string, requestHash: string): Promise<T | null> {
  const [row] = await db.select().from(emailIdempotencyKeys).where(and(eq(emailIdempotencyKeys.emailDatabaseId, databaseId), eq(emailIdempotencyKeys.key, key), sql`${emailIdempotencyKeys.expiresAt} > now()`));
  if (!row) return null;
  if (row.requestHash !== requestHash) throw reused();
  return row.answer as T;
}

/**
 * Does `work` once for a key, in one transaction with it. The row is taken first: a second request with
 * the key waits there until the first has committed, and then gets its answer. A `work` that throws
 * leaves no trace of the key, so the request can be corrected and sent again under it.
 */
export async function once<T>(ctx: AppContext, databaseId: string, idempotency: { key: string; requestHash: string; messageId: string } | null, work: (tx: Db) => Promise<T>): Promise<{ answer: T; repeated: boolean }> {
  if (!idempotency) return { answer: await ctx.db.transaction(work), repeated: false };
  const { key, requestHash, messageId } = idempotency;
  return ctx.db.transaction(async (tx) => {
    const row = { requestHash, messageId, answer: {}, expiresAt: sql`now() + make_interval(hours => ${HOURS})` };
    const [taken] = await tx
      .insert(emailIdempotencyKeys)
      .values({ emailDatabaseId: databaseId, key, ...row })
      .onConflictDoUpdate({ target: [emailIdempotencyKeys.emailDatabaseId, emailIdempotencyKeys.key], set: row, setWhere: sql`${emailIdempotencyKeys.expiresAt} <= now()` })
      .returning({ key: emailIdempotencyKeys.key });
    if (!taken) {
      const answer = await earlierAnswer<T>(tx, databaseId, key, requestHash);
      if (answer !== null) return { answer, repeated: true };
      throw apiError('idempotency_key_reused', 'This Idempotency-Key has just expired. Send the request again.');
    }
    const answer = await work(tx);
    await tx.update(emailIdempotencyKeys).set({ answer }).where(and(eq(emailIdempotencyKeys.emailDatabaseId, databaseId), eq(emailIdempotencyKeys.key, key)));
    return { answer, repeated: false };
  });
}

export async function forgetOldKeys(db: Db): Promise<void> {
  await db.execute(sql`delete from email_idempotency_keys where expires_at <= now()`);
}
