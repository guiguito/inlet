import { nextState, type SupportCause, type SupportState } from '@inlet/shared/support-core';
import type { ReplySituation, ReplyUndo, SupportConversationRow } from '../../db/schema.js';

/** The ten seconds of a reply as values (SU-012, SU-082): what the conversation was before it, and is without it. Pure. */

const iso = (date: Date | null) => date?.toISOString() ?? null;
const date = (value: string | null) => (value === null ? null : new Date(value));

export const situationOf = (row: SupportConversationRow): ReplySituation => ({
  state: row.state,
  stateSince: row.stateSince.toISOString(),
  solvedAt: iso(row.solvedAt),
  timesReopened: row.timesReopened,
  assigneeId: row.assigneeId,
  snoozedUntil: iso(row.snoozedUntil),
  snoozedUntilReply: row.snoozedUntilReply,
  snoozedGroup: row.snoozedGroup,
  awaitingSince: iso(row.awaitingSince),
});

/** As the columns take it. */
export const situationColumns = (of: ReplySituation) => ({
  ...of,
  stateSince: new Date(of.stateSince),
  solvedAt: date(of.solvedAt),
  snoozedUntil: date(of.snoozedUntil),
  awaitingSince: date(of.awaitingSince),
});

type Moment = Pick<ReplySituation, 'state' | 'stateSince'>;
type Step = { unseen?: Unseen; before: Moment & Partial<Pick<ReplySituation, 'solvedAt'>>; after: Moment };

/** The `details` of a `state_changed` that a message made which the person's application does not show: the state from before it, since when, and when it was changed. */
export type Unseen = { from: SupportState; at: string; since: string };

/** The state is still the one the reply made. By its time too: somebody may have set the same one since. */
const sameState = (a: Pick<ReplySituation, 'state' | 'stateSince'>, b: Pick<ReplySituation, 'state' | 'stateSince'>) => a.state === b.state && a.stateSince === b.stateSince;

/** SU-124: the wait begins with the first message no reply answered, so with the earlier of two. */
export const earlier = (a: string | null, b: string | null) => (a === null || (b !== null && b < a) ? b : a);

/** What stands after a reply that is taken back. */
export type Since = {
  /** Another reply, which set the state and ended the wait itself. */
  answered: boolean;
  /** The next reply made the very state this one had made, so that it is its own now. */
  inherited: boolean;
  /** A message of the person, which would have ended any snooze (SU-015). */
  wrote: boolean;
};

/** The next reply changed no state, because this one had made the same. */
export const inherits = (next: ReplyUndo, { after }: ReplyUndo): boolean => sameState(next.before, after) && sameState(next.after, after);

/** `now` as if the reply had never been: each value it changed goes back, unless something changed it since. */
export function without(now: ReplySituation, { before, after }: ReplyUndo, { answered, inherited, wrote }: Since): ReplySituation {
  const left = { ...now };
  if (sameState(now, after)) {
    if (!answered) {
      const { state, stateSince, solvedAt, timesReopened } = before;
      Object.assign(left, { state, stateSince, solvedAt, timesReopened });
    }
  } else if (!inherited && after.solvedAt !== before.solvedAt && now.timesReopened > after.timesReopened) {
    // It solved the conversation, and whatever opened it again reopened nothing (SU-121), also when it was solved once more since.
    if (now.solvedAt === after.solvedAt) left.solvedAt = before.solvedAt;
    left.timesReopened -= 1;
  }
  if (now.assigneeId === after.assigneeId) left.assigneeId = before.assigneeId;
  // One that is solved neither waits nor is snoozed (SU-015, SU-124).
  if (left.state === 'solved') return left;
  if (!wrote && now.snoozedUntil === after.snoozedUntil && now.snoozedUntilReply === after.snoozedUntilReply && now.snoozedGroup === after.snoozedGroup) {
    left.snoozedUntil = before.snoozedUntil;
    left.snoozedUntilReply = before.snoozedUntilReply;
    left.snoozedGroup = before.snoozedGroup;
  }
  // Somebody who solved it since ended the wait there was.
  if (!answered && now.solvedAt === after.solvedAt) left.awaitingSince = earlier(before.awaitingSince, now.awaitingSince);
  return left;
}

/**
 * SU-012: `cause` leaves the state `now`, and would not have without the replies on their way, the latest first: one of them had
 * made it so already. Of that one, what it restores is what the cause would have made of it. Null when there is none. Only
 * one: what an earlier reply restores is not the present state any more, once this one is taken back. `since`: when what it restores then began.
 */
export function reached<T extends { undo: ReplyUndo }>(now: ReplySituation, cause: SupportCause, leaving: T[], since = now.stateSince): T | null {
  let told: Pick<ReplySituation, 'state' | 'stateSince'> = now;
  for (const one of leaving) {
    const { before, after } = one.undo;
    if (!sameState(told, after)) continue;
    const state = nextState(before.state, cause);
    if (state !== before.state) return { ...one, undo: { ...one.undo, before: { ...before, state, stateSince: since, timesReopened: before.timesReopened + (before.state === 'solved' ? 1 : 0) } } };
    told = before;
  }
  return null;
}

/** SU-015: a snooze that ended since is not restored. Null when it held none. */
export function unsnoozed(undo: ReplyUndo): ReplyUndo | null {
  const awake = (of: ReplySituation): ReplySituation => ({ ...of, snoozedUntil: null, snoozedUntilReply: false, snoozedGroup: null });
  const isAwake = (of: ReplySituation) => !of.snoozedUntil && !of.snoozedUntilReply && !of.snoozedGroup;
  return isAwake(undo.before) && isAwake(undo.after) ? null : { ...undo, before: awake(undo.before), after: awake(undo.after) };
}

/**
 * SU-039: the state as the person may know it, without the replies on their way, nor the messages they are not shown. A
 * state that says `answered` would announce a reply they cannot read, and one that may be taken back. `hidden`: which of `unseen` stand between, the latest first.
 */
export function stateToTell(row: Pick<SupportConversationRow, 'state' | 'stateSince' | 'solvedAt'>, leaving: ReplyUndo[], unseen: Unseen[] = []): Pick<SupportConversationRow, 'state' | 'solvedAt'> & { hidden: Unseen[] } {
  let told: Pick<ReplySituation, 'state' | 'stateSince' | 'solvedAt'> = { state: row.state, stateSince: row.stateSince.toISOString(), solvedAt: iso(row.solvedAt) };
  // Each leads to a state from before it, so in whatever order they come, each is used once.
  const steps: Step[] = [...leaving, ...unseen.map((one) => ({ unseen: one, before: { state: one.from, stateSince: one.since }, after: { state: 'open' as const, stateSince: one.at } }))];
  const hidden: Unseen[] = [];
  for (;;) {
    const next = steps.findIndex(({ before, after }) => sameState(told, after) && !sameState(before, after));
    if (next < 0) return { state: told.state, solvedAt: date(told.solvedAt), hidden };
    const { unseen: mail, before } = steps.splice(next, 1)[0]!;
    if (mail) hidden.push(mail);
    told = { ...told, ...before };
  }
}
