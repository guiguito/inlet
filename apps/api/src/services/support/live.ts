import { Lru } from '../../lib/lru.js';
import { resetClientLimits } from './client-limits.js';
import { resetPresence } from './presence.js';

/**
 * The cursor of the last answer each person was given, for their list and for each conversation, so
 * that a poll with nothing new is answered without a database read (SU-040, section 9.4). Only the
 * cursor is kept, never the answer. Lost at a restart, and rebuilt by one read each.
 *
 * A read may load what a write is making old. `remember` therefore puts its entry in memory before it
 * loads, and writes to that very entry only while it is still the one held: a change drops it, and so
 * does eviction. A read that ends after either leaves nothing behind, so no old cursor comes back.
 *
 * ponytail: one API instance (Foundations §4). A second one would need a signal through PostgreSQL.
 */
const ANSWERS_MAX = 200_000;
/**
 * A write whose transaction failed for its caller and stands all the same may be forgotten before it is
 * visible: a read in between remembers what was before. So nothing is believed longer than this, which
 * also bounds what time alone changes (SU-013). It costs one read every ten minutes for each follower.
 */
const BELIEVED_MS = 600_000;
const answers = new Lru<string, { cursor: string | null; until: number }>(ANSWERS_MAX);

/** Who a client request is: a device that has a secret, or a verified user ID. */
export type Owner = { databaseId: string; kind: 'device' | 'user'; id: string };

/** No part can hold the separator: a user ID with a control character is refused (FD-036). */
export const listKey = (owner: Owner): string => `${owner.databaseId}\0${owner.kind}\0${owner.id}`;
export const conversationKey = (owner: Owner, conversationId: string): string => `${listKey(owner)}\0${conversationId}`;

/** Whether nothing the person may see has changed since the answer that gave this cursor. */
export function isCurrent(key: string, cursor: string): boolean {
  const answer = answers.get(key);
  return answer !== undefined && answer.cursor === cursor && answer.until > Date.now();
}

/** Runs `load`, and remembers its cursor unless something changed meanwhile. */
export async function remember<T>(key: string, load: () => Promise<{ cursor: string; value: T }>): Promise<{ cursor: string; value: T }> {
  let entry = answers.get(key);
  if (!entry) answers.set(key, (entry = { cursor: null, until: 0 }));
  const until = Date.now() + BELIEVED_MS;
  try {
    const answer = await load();
    if (answers.get(key) === entry) Object.assign(entry, { cursor: answer.cursor, until });
    return answer;
  } catch (error) {
    // Asking for what is not there leaves nothing in memory, or it would push out those who follow something.
    if (answers.get(key) === entry) answers.delete(key);
    throw error;
  }
}

/**
 * The person sees something else than before in this conversation, and so in their list. Called in a
 * `finally` around the transaction: not inside it, where a read could still load the old state and
 * remember it, and not only when it succeeds, since a commit whose answer is lost throws and stands.
 * For nothing, it costs one read.
 */
export function personSees(owners: Owner[], conversationId: string): void {
  for (const owner of owners) {
    answers.delete(listKey(owner));
    answers.delete(conversationKey(owner, conversationId));
  }
}

/** Something changed in everything they see, such as a block (SU-064). */
export function forgetOwnerAnswers(owner: Owner): void {
  const list = listKey(owner);
  answers.deleteWhere((key) => key === list || key.startsWith(`${list}\0`));
}

/** A database was deleted, or a setting that shows in every answer changed. */
export function forgetDatabaseAnswers(databaseId: string): void {
  answers.deleteWhere((key) => key.startsWith(`${databaseId}\0`));
}

/** Up to here a count is exact and of this moment; what it reads of more is this much and no more. */
export const COUNTED_LIVE = 1_000;

/**
 * How many conversations a large view holds (SU-110), read once a minute whoever asks and however many
 * they are, and how many have a tag: counting 200,000 of them costs as much as everything else a poll does. `load` runs once for
 * those who ask at the same time.
 */
const COUNT_BELIEVED_MS = 60_000;
const counts = new Lru<string, { count: Promise<number>; until: number }>(1_000);

export function rememberCount(key: string, now: number, load: () => PromiseLike<number>): Promise<number> {
  const held = counts.get(key);
  if (held && held.until > now) return held.count;
  // Read here, once: a query of Drizzle runs again each time it is awaited.
  const entry = { count: (async () => load())(), until: now + COUNT_BELIEVED_MS };
  counts.set(key, entry);
  entry.count.catch(() => {
    if (counts.get(key) === entry) counts.delete(key);
  });
  return entry.count;
}

/** For the test harness: the answers, the counts, the limits and who is present. */
export function resetSupportState(): void {
  resetClientLimits();
  resetPresence();
  answers.clear();
  counts.clear();
}
