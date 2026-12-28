/**
 * What the API, the interface and `inlet-sdk/support` agree on about a support conversation: its
 * states (Customer Support SU-011, SU-012), its limits and the answers a client reads.
 *
 * Pure, and it imports nothing: it goes into the browser SDK, whose entry has to stay small.
 */

export type SupportState = 'new' | 'open' | 'waiting' | 'solved';
export type SupportCause =
  | 'person_message' | 'unseen_message' | 'reply' | 'reply_and_solve' | 'reply_and_open' | 'delivery_failed' | 'assigned' | 'set_open' | 'set_waiting' | 'set_solved'
  | 'snooze_ended' | 'group_regressed' | 'auto_solved' | 'rated_no' | 'restored' | 'merged_for_team';

/** A cause as the states it applies to, and what it makes of them. */
type Move = Partial<Record<SupportState, SupportState>>;
const from = (to: SupportState, ...states: SupportState[]): Move => Object.fromEntries(states.map((state) => [state, to]));
const always = (to: SupportState): Move => from(to, 'new', 'open', 'waiting', 'solved');

// Marked pure, so that the SDK's bundle, which moves no conversation, leaves it out (SU-169).
const MOVES: Record<SupportCause, Move> = /* @__PURE__ */ (() => ({
  // SU-013: a conversation solved for more than 30 days is the caller's to see, and gets a new one instead.
  person_message: from('open', 'waiting', 'solved'),
  // The same of a message that the person's application does not show: it is not told of the change either (`stateToTell` of the API).
  unseen_message: from('open', 'waiting', 'solved'),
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
  // SU-125: also once another reply has followed the one that solved it, or nobody would hear of it.
  rated_no: from('open', 'waiting', 'solved'),
  restored: always('new'),
  // SU-017: only the caller knows whether either of the two waited for the team.
  merged_for_team: always('open'),
}))();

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

/**
 * SU-086: the one reading of the values a saved reply may hold, `{{name}}` or `{{name | "there"}}`. Other
 * braces are what somebody wrote.
 *
 * A fallback is written as in Email: between straight quotes, double or single, a backslash before a quote
 * or a backslash standing for that character. The third group is the bar before anything else, closed or
 * not: a gap like none at all, which stays as it was typed. It looks no further than the bar, so that no
 * brace hides it and a long text is read once.
 */
const SAVED_REPLY_VALUE = /\{\{\s*(name|agent|number|appVersion)\s*(?:(?:\|\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*)?\}\}|(\|))/gs;

const each = (matches: Iterable<RegExpMatchArray>) => [...new Set(Array.from(matches, (match) => match[1]!))];

/** The values that still stand in a text, each once, with a fallback or without: it cannot be sent (SU-086). */
export const savedReplyGaps = (text: string): string[] => each(text.matchAll(SAVED_REPLY_VALUE));

/** Those whose fallback is not between quotes, which would never be used. */
export const unreadableFallbacks = (text: string): string[] => each(Array.from(text.matchAll(SAVED_REPLY_VALUE)).filter((match) => match[3] !== undefined));

/**
 * A value goes into Markdown, and a person may be called `[x](https://a.co)`: what `parseReply` gives a
 * meaning to is dropped from it, wherever it stands, and what would begin a quote or a list from its beginning.
 */
const withoutMarks = (value: string): string =>
  value
    .replace(/[\\`*_[\]]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s>+-]+/, '')
    .replace(/^(\d+)[.)](?=\s)/, '$1')
    .trimEnd();

/**
 * SU-086: each value, or its fallback where it is missing or blank. One without either stays as it was
 * written, and is a gap. So is what a value itself brings, as a person named `{{agent}}` would: it is not filled.
 */
export function fillSavedReply(text: string, values: { name: string | null; agent: string; number: number; appVersion: string | null }): { text: string; gaps: string[] } {
  const filled = text.replace(SAVED_REPLY_VALUE, (written, name: keyof typeof values, quoted?: string) => {
    const value = withoutMarks(String(values[name] ?? ''));
    return value !== '' ? value : (quoted?.slice(1, -1).replace(/\\(["'\\])/g, '$1') ?? written);
  });
  return { text: filled, gaps: savedReplyGaps(filled) };
}

/** SU-087: the fixed set. The interface gives each its value in both themes. */
export const TAG_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple'] as const;
export type TagColor = (typeof TAG_COLORS)[number];

/** Those the SDK reads, apart so that its bundle has no other (SU-169). */
export const CLIENT_LIMITS = { textMax: 10_000, ratingCommentMax: 1_000, imagesPerMessage: 5, pollShownSeconds: 5, pollForegroundSeconds: 60 } as const;

// Pure, as `MOVES` is.
export const SUPPORT_LIMITS = /* @__PURE__ */ Object.assign({
  replyMax: 20_000,
  imagesPerReply: 10,
  subjectMax: 200,
  tagNameMax: 50,
  shownNameMax: 60,
  savedReplyNameMax: 100,
  shortcutMax: 32,
  undoSeconds: 10,
  reopenDays: 30,
} as const, CLIENT_LIMITS);

/** `type`: what its bytes are, null when nobody knows, whatever the name says. Only an image has a width and a height: it can be shown, and any other file is offered as a download (SU-060). */
export type ClientAttachment = { id: string; name: string; type: string | null; bytes: number; width: number | null; height: number | null };
export type ClientEntry = { id: string; position: number; kind: 'message' | 'reply'; at: string; text: string; markdown: string | null; author: string | null; messageId: string | null; attachments: ClientAttachment[] };
/** SU-125: the last solution that the person was asked about, or may be. `solution`: when it was solved, which an answer repeats, so that it is never taken for one about another. `canRate`: an answer is taken now, the first or another in its place. */
export type ClientRating = { solution: string; canRate: boolean; answer: 'yes' | 'no' | null; comment: string | null };
/** `rating`: null while there is nothing to ask. A server from before ratings leaves it out: whoever reads another server asks for it with care. */
export type ClientConversation = { id: string; number: number; subject: string; state: ClientState; writable: boolean; createdAt: string; unread: number; continues: string | null; lastEntry: ClientEntry | null; rating: ClientRating | null };
export type Polls = { shownSeconds: number; foregroundSeconds: number };
export type ClientList = { cursor: string; polls: Polls; canWrite: boolean; unread: number; conversations: ClientConversation[] };
/** `restart`: the entries begin at the first one and replace all that the client holds, because it gave no cursor or because a merge renumbered them (SU-017). */
export type ClientRead = { cursor: string; restart: boolean; polls: Polls; conversation: ClientConversation; entries: ClientEntry[]; more: boolean };
export type NotModified = { notModified: true; polls: Polls };
