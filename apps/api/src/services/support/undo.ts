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

/** The state is still the one the reply made. By its time too: somebody may have set the same one since. */
const sameState = (a: Pick<ReplySituation, 'state' | 'stateSince'>, b: ReplySituation) => a.state === b.state && a.stateSince === b.stateSince;

/** SU-124: the wait begins with the first message no reply answered, so with the earlier of two. */
export const earlier = (a: string | null, b: string | null) => (a === null || (b !== null && b < a) ? b : a);

/**
 * `now` as if the reply had never been: each value it changed goes back, unless something changed it
 * since. `answered`: another reply was sent after it, which set the state and ended the wait itself.
 */
export function without(now: ReplySituation, { before, after }: ReplyUndo, answered: boolean): ReplySituation {
  const left = { ...now };
  if (!answered && sameState(now, after)) {
    const { state, stateSince, solvedAt, timesReopened } = before;
    Object.assign(left, { state, stateSince, solvedAt, timesReopened });
  }
  if (now.assigneeId === after.assigneeId) left.assigneeId = before.assigneeId;
  // One that is solved neither waits nor is snoozed (SU-015, SU-124).
  if (left.state === 'solved') return left;
  if (now.snoozedUntil === after.snoozedUntil && now.snoozedUntilReply === after.snoozedUntilReply) {
    left.snoozedUntil = before.snoozedUntil;
    left.snoozedUntilReply = before.snoozedUntilReply;
  }
  if (!answered) left.awaitingSince = earlier(before.awaitingSince, now.awaitingSince);
  return left;
}

/**
 * SU-039: the state as the person may know it, without the replies on their way, the latest first. A
 * state that says `answered` would announce a reply they cannot read, and one that may be taken back.
 */
export function stateToTell(row: Pick<SupportConversationRow, 'state' | 'stateSince' | 'solvedAt'>, leaving: ReplyUndo[]): Pick<SupportConversationRow, 'state' | 'solvedAt'> {
  let told = { state: row.state, stateSince: row.stateSince.toISOString(), solvedAt: iso(row.solvedAt) };
  for (const { before, after } of leaving) if (sameState(told, after)) told = before;
  return { state: told.state, solvedAt: date(told.solvedAt) };
}
