import { createHmac } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { isAnyOf } from '../../db/any.js';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportIdempotencyKeys, type SupportDatabaseRow } from '../../db/schema.js';
import { payloadHash } from '../../lib/crypto.js';
import { apiError } from '../../lib/errors.js';
import { inDatabase } from './timeline.js';

/**
 * SU-074, SU-082: a request that may be sent again for 24 hours, as Email's (services/email/idempotency.ts).
 *
 * A key outlives what it sent. Whoever lost the answer goes on asking, and once the reply was taken back, or the
 * conversation deleted, the next try is told so and does nothing. What is left of the key by then names nobody
 * (`forgetAnswers`), nor does the key itself, into which a backend may have put a user ID: a keyed hash is stored.
 *
 * A deletion writes to the keys of its conversations. So no request holds a key somebody else wrote while it waits
 * for a conversation, or that deletion would wait for the key in turn: a key past its time is deleted before the
 * transaction, and one that is there is read without a lock.
 *
 * It is read before one is written. To write first would wait for a deletion of the same key that is under way, and
 * then do the work again: what an erasure has just taken would be back (SU-142).
 */

const k = supportIdempotencyKeys;
const HOURS = 24;
const reused = () => apiError('idempotency_key_reused', `This Idempotency-Key was used in the last ${HOURS} hours with another request. Use a new key for each request.`);
export const takenBack = () => apiError('already_taken_back', 'What this request sent was taken back, or deleted since. It is not sent again. To send it after all, use a new Idempotency-Key.');

/** What a request that opens a conversation, or adds a message or a reply, is answered: IDs alone, since it is kept. */
export type Opened = { conversationId: string; number: number; entryId: string; continues: string | null };

const hashOf = (database: SupportDatabaseRow, key: string) => createHmac('sha256', database.secret).update(`idempotency:${key}`).digest('base64url');
const kept = { requestHash: k.requestHash, answer: k.answer, conversationId: k.conversationId };
function answerOf(there: Pick<typeof k.$inferSelect, keyof typeof kept>, requestHash: string): Opened {
  if (there.conversationId === null) throw takenBack();
  if (there.requestHash !== requestHash) throw reused();
  return there.answer as Opened;
}

/**
 * Does `work` once for a key, in one transaction with it. A second request with the key waits until the first
 * has ended, by an advisory lock, and gets its answer: so nobody writes a key that is there, or was a moment ago. A `work` that throws leaves no trace of the key. `first` is what must be
 * held before anything else.
 */
export async function once(ctx: AppContext, database: SupportDatabaseRow, idempotencyKey: string | null, request: object, work: (tx: Db) => Promise<Opened>, first?: (tx: Db) => Promise<void>): Promise<Opened> {
  if (idempotencyKey === null) {
    return inDatabase(ctx, database.id, async (tx) => {
      await first?.(tx);
      return work(tx);
    });
  }
  const key = hashOf(database, idempotencyKey);
  const its = and(eq(k.supportDatabaseId, database.id), eq(k.key, key));
  const requestHash = payloadHash(request);
  return inDatabase(ctx, database.id, async (tx) => {
    await first?.(tx);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.support.key ${database.id} ${key}`}, 0))`);
    await tx.delete(k).where(and(its, sql`${k.expiresAt} <= now()`));
    const [there] = await tx.select(kept).from(k).where(its);
    if (there) return answerOf(there, requestHash);
    await tx.insert(k).values({ supportDatabaseId: database.id, key, requestHash, answer: {}, expiresAt: sql`now() + make_interval(hours => ${HOURS})` });
    const answer = await work(tx);
    await tx.update(k).set({ answer, conversationId: answer.conversationId }).where(its);
    return answer;
  });
}

/** What a key was answered, without doing anything: null when it did nothing yet. */
export async function answered(db: Db, database: SupportDatabaseRow, key: string, request: object): Promise<Opened | null> {
  const [there] = await db.select(kept).from(k).where(and(eq(k.supportDatabaseId, database.id), eq(k.key, hashOf(database, key)), sql`${k.expiresAt} > now()`));
  return there ? answerOf(there, payloadHash(request)) : null;
}

/** What these keys sent is taken back or deleted: that is all they still know. The hash goes too, or it would confirm a guess of what was written. */
const forgetAnswers = (tx: Db, which: SQL | undefined) => tx.update(k).set({ conversationId: null, requestHash: '', answer: {} }).where(which);
export const forgetReply = (tx: Db, conversationId: string, entryId: string) => forgetAnswers(tx, and(eq(k.conversationId, conversationId), sql`${k.answer} ->> 'entryId' = ${entryId}`));
export const forgetConversations = (tx: Db, ids: string[]) => forgetAnswers(tx, isAnyOf(k.conversationId, ids));

/** One that somebody is deleting is left to them, so that this never waits with others in hand. */
export const forgetOldKeys = (db: Db) =>
  db.execute(sql`
    with old as materialized (select support_database_id, key from support_idempotency_keys where expires_at <= now() for update skip locked)
    delete from support_idempotency_keys i using old where i.support_database_id = old.support_database_id and i.key = old.key`);
