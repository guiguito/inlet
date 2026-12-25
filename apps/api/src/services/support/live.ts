import { Lru } from '../../lib/lru.js';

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
const answers = new Lru<string, { cursor: string | null }>(ANSWERS_MAX);

/** Who a client request is: a device that has a secret, or a verified user ID. */
export type Owner = { databaseId: string; kind: 'device' | 'user'; id: string };

/** No part can hold the separator: a user ID with a control character is refused (FD-036). */
export const listKey = (owner: Owner): string => `${owner.databaseId}\0${owner.kind}\0${owner.id}`;
export const conversationKey = (owner: Owner, conversationId: string): string => `${listKey(owner)}\0${conversationId}`;

/** Whether nothing the person may see has changed since the answer that gave this cursor. */
export function isCurrent(key: string, cursor: string): boolean {
  return answers.get(key)?.cursor === cursor;
}

/** Runs `load`, and remembers its cursor unless something changed meanwhile. */
export async function remember<T>(key: string, load: () => Promise<{ cursor: string; value: T }>): Promise<{ cursor: string; value: T }> {
  let entry = answers.get(key);
  if (!entry) answers.set(key, (entry = { cursor: null }));
  const answer = await load();
  if (answers.get(key) === entry) entry.cursor = answer.cursor;
  return answer;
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

/** A database was deleted, or a setting that shows in every answer changed. */
export function forgetDatabaseAnswers(databaseId: string): void {
  answers.deleteWhere((key) => key.startsWith(`${databaseId}\0`));
}

/** For the test harness. */
export function resetSupportState(): void {
  answers.clear();
}
