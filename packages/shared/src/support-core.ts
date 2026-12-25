/**
 * What the API, the interface and `inlet-sdk/support` agree on about a support conversation: its
 * states (Customer Support SU-011, SU-012), its limits and the answers a client reads.
 *
 * Pure, and it imports nothing: it goes into the browser SDK, whose entry has to stay small.
 */

export type SupportState = 'new' | 'open' | 'waiting' | 'solved';
export type SupportCause =
  | 'person_message' | 'reply' | 'reply_and_solve' | 'reply_and_open' | 'delivery_failed' | 'assigned' | 'set_open' | 'set_waiting' | 'set_solved'
  | 'snooze_ended' | 'group_regressed' | 'auto_solved' | 'rated_no' | 'restored' | 'merged_for_team';

/** A cause as the states it applies to, and what it makes of them. */
type Move = Partial<Record<SupportState, SupportState>>;
const from = (to: SupportState, ...states: SupportState[]): Move => Object.fromEntries(states.map((state) => [state, to]));
const always = (to: SupportState): Move => from(to, 'new', 'open', 'waiting', 'solved');

const MOVES: Record<SupportCause, Move> = {
  // SU-013: a conversation solved for more than 30 days is the caller's to see, and gets a new one instead.
  person_message: from('open', 'waiting', 'solved'),
  reply: always('waiting'),
  reply_and_solve: always('solved'),
  reply_and_open: always('open'),
  delivery_failed: from('open', 'waiting', 'solved'),
  assigned: from('open', 'new'),
  // A member or a key sets any state but `new`.
  set_open: always('open'),
  set_waiting: always('waiting'),
  set_solved: always('solved'),
  snooze_ended: from('open', 'waiting', 'open'),
  group_regressed: from('open', 'waiting', 'solved'),
  auto_solved: from('solved', 'waiting'),
  rated_no: from('open', 'solved'),
  restored: always('new'),
  // SU-017: only the caller knows whether either of the two waited for the team.
  merged_for_team: always('open'),
};

/** SU-012, whole. A cause that does not apply to a state leaves it. */
export function nextState(state: SupportState, cause: SupportCause): SupportState {
  return MOVES[cause][state] ?? state;
}

/** SU-039: what the person is told. */
export type ClientState = 'open' | 'answered' | 'solved';

export function clientState(state: SupportState): ClientState {
  if (state === 'waiting') return 'answered';
  return state === 'solved' ? 'solved' : 'open';
}

/** SU-110. */
export const SUPPORT_VIEWS = ['mine', 'mentions', 'unassigned', 'to_answer', 'waiting', 'snoozed', 'solved', 'filtered', 'all'] as const;
export type SupportView = (typeof SUPPORT_VIEWS)[number];

/** SU-010: the first line's first 80 characters, by code point, so that no character is cut in two. */
export function subjectFrom(text: string): string {
  const line = text.trim().split(/[\r\n]/, 1)[0]!;
  return Array.from(line).slice(0, 80).join('').trimEnd();
}

/** SU-086: the values a saved reply may hold that still stand in a text, each once, with a fallback or without. Other braces are what somebody wrote. */
export function savedReplyGaps(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(/\{\{\s*(name|agent|number|appVersion)\s*(?:\|[^{}]*)?\}\}/g), (match) => match[1]!))];
}

/** SU-087: the fixed set. The interface gives each its value in both themes. */
export const TAG_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple'] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export const SUPPORT_LIMITS = {
  textMax: 10_000,
  replyMax: 20_000,
  imagesPerMessage: 5,
  imagesPerReply: 10,
  subjectMax: 200,
  tagNameMax: 50,
  undoSeconds: 10,
  reopenDays: 30,
  pollShownSeconds: 5,
  pollForegroundSeconds: 60,
} as const;

export type ClientAttachment = { id: string; name: string; width: number; height: number };
export type ClientEntry = { id: string; position: number; kind: 'message' | 'reply'; at: string; text: string; markdown: string | null; author: string | null; messageId: string | null; attachments: ClientAttachment[] };
export type ClientConversation = { id: string; number: number; subject: string; state: ClientState; writable: boolean; createdAt: string; unread: number; continues: string | null; lastEntry: ClientEntry | null };
export type Polls = { shownSeconds: number; foregroundSeconds: number };
export type ClientList = { cursor: string; polls: Polls; canWrite: boolean; unread: number; conversations: ClientConversation[] };
/** `restart`: the entries begin at the first one and replace all that the client holds, because it gave no cursor or because a merge renumbered them (SU-017). */
export type ClientRead = { cursor: string; restart: boolean; polls: Polls; conversation: ClientConversation; entries: ClientEntry[]; more: boolean };
export type NotModified = { notModified: true; polls: Polls };
