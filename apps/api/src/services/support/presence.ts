import { Lru } from '../../lib/lru.js';

/**
 * Who is looking at a conversation and who is writing (SU-084). In memory, on one instance: a hint, lost
 * at a restart, and `conversation_changed` is what protects a reply. For members alone: no client answer
 * and no key is told.
 */

/** The interface says it every four seconds, so three may be lost. */
const FORGOTTEN_MS = 12_000;
/** Conversations looked at within the same moments. The one nobody looked at for longest goes first. */
const looking = new Lru<string, Map<string, { writing: boolean; until: number }>>(10_000);

/** The caller has checked that the member may read the conversation, and gives its own ID, never one that was merged. */
export function present(conversationId: string, userId: string, writing: boolean, now: number = Date.now()): void {
  const there = looking.get(conversationId) ?? new Map();
  for (const [id, { until }] of there) if (until <= now) there.delete(id);
  there.set(userId, { writing, until: now + FORGOTTEN_MS });
  looking.set(conversationId, there);
}

export function absent(conversationId: string, userId: string): void {
  looking.get(conversationId)?.delete(userId);
}

export function presenceOf(conversationId: string, now: number = Date.now()): { userId: string; writing: boolean }[] {
  return [...(looking.get(conversationId) ?? [])].filter(([, { until }]) => until > now).map(([userId, { writing }]) => ({ userId, writing }));
}

/** By `resetSupportState`. */
export const resetPresence = (): void => looking.clear();
