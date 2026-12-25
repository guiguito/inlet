import { and, eq, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportIdempotencyKeys } from '../../db/schema.js';
import { payloadHash } from '../../lib/crypto.js';
import { apiError } from '../../lib/errors.js';
import { shareDatabase } from './timeline.js';

/**
 * SU-074, SU-082: a request that may be sent again for 24 hours, as Email's (services/email/idempotency.ts).
 *
 * A key goes with the conversation it answered with, and with the reply that opened one, when that is taken
 * back: an ID that leads nowhere is no answer. So no request holds a key somebody else wrote while it waits
 * for a conversation, or a deletion of that one would wait for the key in turn: a key past its time is
 * deleted before the transaction, and one that is there is read without a lock.
 *
 * It is read before one is written. To write first would wait for a deletion of the same key that is under way, and
 * then do the work again: what an erasure has just taken would be back (SU-142).
 */

const k = supportIdempotencyKeys;
const HOURS = 24;
const reused = () => apiError('idempotency_key_reused', `This Idempotency-Key was used in the last ${HOURS} hours with another request. Use a new key for each request.`);

/** What a request that opens a conversation, or adds a message or a reply, is answered: IDs alone, since it is kept. */
export type Opened = { conversationId: string; number: number; entryId: string; continues: string | null };

/**
 * Does `work` once for a key, in one transaction with it. A second request with the key waits until the first
 * has ended, by an advisory lock, and gets its answer: so nobody writes a key that is there, or was a moment ago. A `work` that throws leaves no trace of the key. `first` is what must be
 * held before anything else.
 */
export async function once(ctx: AppContext, databaseId: string, key: string | null, request: object, work: (tx: Db) => Promise<Opened>, first?: (tx: Db) => Promise<void>): Promise<Opened> {
  if (key === null) {
    return ctx.db.transaction(async (tx) => {
      await first?.(tx);
      return work(tx);
    });
  }
  const its = and(eq(k.supportDatabaseId, databaseId), eq(k.key, key));
  await ctx.db.delete(k).where(and(its, sql`${k.expiresAt} <= now()`));
  const requestHash = payloadHash(request);
  return ctx.db.transaction(async (tx) => {
    await first?.(tx);
    await shareDatabase(tx, databaseId);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.support.key ${databaseId} ${key}`}, 0))`);
    const [there] = await tx.select({ requestHash: k.requestHash, answer: k.answer }).from(k).where(its);
    if (there) {
      if (there.requestHash !== requestHash) throw reused();
      return there.answer as Opened;
    }
    await tx.insert(k).values({ supportDatabaseId: databaseId, key, requestHash, answer: {}, expiresAt: sql`now() + make_interval(hours => ${HOURS})` });
    const answer = await work(tx);
    await tx.update(k).set({ answer, conversationId: answer.conversationId }).where(its);
    return answer;
  });
}

/** What a key was answered, without doing anything: null when it did nothing yet, or what it did was taken back. */
export async function answered(db: Db, databaseId: string, key: string, request: object): Promise<Opened | null> {
  const [there] = await db.select({ requestHash: k.requestHash, answer: k.answer }).from(k).where(and(eq(k.supportDatabaseId, databaseId), eq(k.key, key), sql`${k.expiresAt} > now()`));
  if (!there) return null;
  if (there.requestHash !== payloadHash(request)) throw reused();
  return there.answer as Opened;
}

/** A reply was taken back: what its key answered leads nowhere, and the key is free. */
export const forgetAnswer = (tx: Db, conversationId: string, entryId: string) => tx.delete(k).where(and(eq(k.conversationId, conversationId), sql`${k.answer} ->> 'entryId' = ${entryId}`));

/** One that somebody is deleting is left to them, so that this never waits with others in hand. */
export const forgetOldKeys = (db: Db) =>
  db.execute(sql`
    with old as materialized (select support_database_id, key from support_idempotency_keys where expires_at <= now() for update skip locked)
    delete from support_idempotency_keys i using old where i.support_database_id = old.support_database_id and i.key = old.key`);
