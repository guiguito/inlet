import { keyed } from './keyed-store';

/** A reply of this member that has not left yet (SU-082). `until` is by the clock of this page. */
export type Leaving = { entryId: string; conversationId: string; name: string; until: number };

const NONE: Leaving[] = [];
const leavings = keyed<Leaving[]>(NONE);
type Whose = { userId: string; databaseId: string };
const keyOf = ({ userId, databaseId }: Whose) => `${userId}:${databaseId}`;

/** Kept for the whole inbox: a member is in the next conversation by the time they see their mistake. */
export const useLeaving = (whose: Whose): Leaving[] => leavings.use(keyOf(whose));
export function addLeaving(whose: Whose, some: Leaving[], when = true): void {
  const there = leavings.get(keyOf(whose));
  const added = some.filter(({ entryId, until }) => when && until > Date.now() && !there.some((one) => one.entryId === entryId));
  if (added.length > 0) leavings.set(keyOf(whose), [...there.filter(({ until }) => until > Date.now()), ...added]);
}
export const dropLeaving = (whose: Whose, entryId: string): void => leavings.set(keyOf(whose), leavings.get(keyOf(whose)).filter((one) => one.entryId !== entryId));
