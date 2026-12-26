import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api';
import { inboxApi, isSessionError, type SupportConversation, type SupportEntry, type SupportProposalBody, type SupportReplyBody } from '@/lib/support-inbox';
import { removeSent, resume, settle, storeKey, type DraftKind, type Place, type Written } from './drafts';
import { keep, kept, keptKeys, keyed } from './keyed-store';
import { addLeaving } from './leaving';
import { editConversation } from './use-conversation';

/**
 * What is being sent, by conversation and outside the components: whoever leaves a conversation before the answer, or
 * reloads the page, finds it as it is (SU-082).
 *
 * A reply has one key from the press until its outcome is known, and every try carries it: the server answers the first
 * result, so it leaves once however many answers are lost. An answer that does not come is never "not sent".
 */
type Body = ({ what: 'reply' } & SupportReplyBody) | ({ what: 'proposal' } & SupportProposalBody) | { what: 'note'; markdown: string; attachmentIds: string[]; mentions: string[] };
export type Attempt = {
  key: string;
  at: number;
  place: Place;
  name: string;
  body: Body;
  /** What leaves the box with it. Null for a proposal that is used as it is. */
  written: Written | null;
};
export type Outcome =
  | { entry: SupportEntry; attempt: Attempt }
  /** `unsure`: refused by now, after an answer was lost. `error` null: no longer asked about. */
  | { entry: null; attempt: Attempt; error: unknown; unsure: boolean };
export type Sending = { attempt: Attempt | null; /** No answer came so far. */ silent: boolean; outcome: Outcome | null };

const PREFIX = 'inlet-support-sending:';
/** The server remembers a key for 24 hours. */
const KEY_MS = 23 * 3_600_000;
const NONE: Sending = { attempt: null, silent: false, outcome: null };
const sendings = keyed<Sending>(NONE);
/** The conversations whose box is on screen, which says itself what became of it. */
const watched = new Map<string, number>();

export const sendingOf = (place: Place): Sending => sendings.get(storeKey(place));
export const useSending = (place: Place): Sending => sendings.use(storeKey(place));
export const isKindOf = ({ body }: Attempt): DraftKind => (body.what === 'note' ? 'note' : 'reply');

// --- Asking until there is an answer ------------------------------------------------------------------

let wakes: (() => void)[] = [];
/** Whoever waits to ask again does it now. */
function nudge(): void {
  const all = wakes;
  wakes = [];
  for (const wake of all) wake();
}
window.addEventListener('online', nudge);
const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    wakes.push(resolve);
    window.setTimeout(resolve, ms);
  });

/** By its key: what it sent was taken back, here or in another browser. */
export const isTakenBack = (error: unknown) => error instanceof ApiError && error.code === 'already_taken_back';
/** An answer that says nothing of what the server did: none, one of a proxy (`request` of `lib/api.ts`), or one of a server that fell over. */
const isLost = (error: unknown) => !(error instanceof ApiError) || error.status >= 500;
/** Refused before the server looked at the key: whether an earlier try went through stays open. */
const saysNothing = (error: ApiError) => ['forbidden', 'insufficient_scope', 'support_database_not_found', 'conversation_not_found'].includes(error.code);

/** Null once `isStopped`: an answer or a refusal that comes after that is of something no longer asked about. */
export async function untilAnswered<T extends object>(ask: () => Promise<T>, { silent = false, onSilent, isStopped }: { silent?: boolean; onSilent: () => void; isStopped: () => boolean }): Promise<{ answer: T } | { error: unknown; unsure: boolean } | null> {
  for (let tries = 0; ; tries += 1) {
    if (isStopped()) return null;
    try {
      const answer = await ask();
      // A 204, which none of these answers.
      if (!answer) throw new TypeError('Not an answer of Inlet.');
      return isStopped() ? null : { answer };
    } catch (error) {
      if (isStopped()) return null;
      const waits = isLost(error) || (silent && (isSessionError(error) || (error as ApiError).status === 429));
      if (!waits) return { error, unsure: silent && saysNothing(error as ApiError) };
      silent = true;
      onSilent();
      await pause(Math.min(10_000, 1_000 * 2 ** tries));
    }
  }
}

// --- One reply or note -------------------------------------------------------------------------------

const askFor = ({ place: { databaseId, conversationId, userId }, body, key }: Attempt): Promise<SupportEntry> => {
  if (body.what === 'note') {
    const { what: _, ...note } = body;
    return inboxApi.note(databaseId, conversationId, note, userId);
  }
  if (body.what === 'proposal') {
    const { what: _, ...proposal } = body;
    return inboxApi.sendProposal(databaseId, conversationId, proposal, userId, key);
  }
  const { what: _, ...reply } = body;
  return inboxApi.reply(databaseId, conversationId, reply, userId, key);
};

async function run(queryClient: QueryClient, attempt: Attempt, silent: boolean): Promise<void> {
  const { place, body, written, name } = attempt;
  const key = storeKey(place);
  const isNote = body.what === 'note';
  await settle(place);
  const result = await untilAnswered(() => askFor(attempt), {
    silent,
    // A note has no key: it is not written a second time, and whoever wrote it looks.
    isStopped: () => sendings.get(key).attempt !== attempt || (isNote && sendings.get(key).silent),
    onSilent: () => sendings.get(key).attempt === attempt && sendings.set(key, { attempt, silent: true, outcome: null }),
  });
  const now = sendings.get(key);
  if (now.attempt !== attempt) return;
  keep(PREFIX + key, null);
  if (result && 'answer' in result) {
    const entry = result.answer;
    if (written) removeSent(place, isNote ? 'note' : 'reply', written);
    if (!isNote) {
      addLeaving(place, [{ entryId: entry.id, conversationId: place.conversationId, name, until: now.silent || !entry.leavesAt ? Date.parse(entry.leavesAt ?? '') - 500 : Date.now() + 9_500 }], entry.status === 'leaving');
      // In the timeline at once: the server has made sure that its author had seen all that is before it. Of a note it has not.
      for (const [[, , asked], held] of queryClient.getQueriesData<SupportConversation>({ queryKey: ['support-conversation', place.databaseId] }))
        if (held?.id === place.conversationId) await editConversation(queryClient, place.databaseId, String(asked), (one) => ({ ...one, entries: [...one.entries.filter(({ id }) => id !== entry.id), entry].toSorted((a, b) => a.position - b.position), draft: null, proposal: body.what === 'proposal' ? null : one.proposal }));
    }
    sendings.set(key, { attempt: null, silent: false, outcome: watched.has(key) ? { entry, attempt } : null });
  } else {
    const { error, unsure } = result ?? { error: null, unsure: true };
    sendings.set(key, { attempt: null, silent: false, outcome: { entry: null, attempt, error, unsure } });
    if (!watched.has(key)) toast.error(isTakenBack(error) ? `Your reply to ${name} was taken back, and is not sent again. Its text is kept in the conversation.` : unsure ? `Inlet did not answer about your ${isKindOf(attempt)} to ${name}. It may have left: look in the conversation.` : `Your ${isKindOf(attempt)} to ${name} was not sent. Its text is kept in the conversation.`);
  }
  resume(place);
  for (const kind of ['support-conversation', 'support-conversations', 'support-search', 'support-waiting']) void queryClient.invalidateQueries({ queryKey: [kind, place.databaseId] });
}

function begin(queryClient: QueryClient, attempt: Attempt, silent: boolean): void {
  const key = storeKey(attempt.place);
  sendings.set(key, { attempt, silent, outcome: null });
  void run(queryClient, attempt, silent);
}

/** One at a time in a conversation: a second press, wherever it comes from, does nothing. */
export function startSending(queryClient: QueryClient, given: Omit<Attempt, 'key' | 'at'>): void {
  if (sendingOf(given.place).attempt) return;
  const attempt: Attempt = { ...given, key: crypto.randomUUID(), at: Date.now() };
  if (given.body.what !== 'note') keep(PREFIX + storeKey(given.place), attempt);
  begin(queryClient, attempt, false);
}

/** After a reload: what was being sent then is asked about again, with the key it had. */
export function resumeSending(queryClient: QueryClient, userId: string): void {
  for (const stored of keptKeys(`${PREFIX}${userId}:`)) {
    const attempt = kept<Attempt>(stored);
    if (!attempt || Date.now() - attempt.at > KEY_MS) keep(stored, null);
    else if (!sendingOf(attempt.place).attempt) begin(queryClient, attempt, true);
  }
}

/** The author would rather look for themselves. */
export function stopAsking(place: Place): void {
  const { attempt } = sendingOf(place);
  if (!attempt) return;
  const key = storeKey(place);
  keep(PREFIX + key, null);
  sendings.set(key, { attempt: null, silent: false, outcome: { entry: null, attempt, error: null, unsure: true } });
  resume(place);
}

/** The reply at this position was taken back before its answer came. If it is what is being asked about, that is over, and its text goes from the box: the undo gives it back. */
export function takenBack(place: Place, position: number): void {
  const { attempt } = sendingOf(place);
  // Nothing is sent that has not seen all that was before it, so what comes after is this one.
  if (!attempt || attempt.body.what === 'note' || position <= attempt.body.lastSeen) return;
  const key = storeKey(place);
  keep(PREFIX + key, null);
  sendings.set(key, NONE);
  if (attempt.written) removeSent(place, 'reply', attempt.written);
  resume(place);
}

export function watchSending(place: Place): () => void {
  const key = storeKey(place);
  watched.set(key, (watched.get(key) ?? 0) + 1);
  return () => {
    const left = watched.get(key)! - 1;
    if (left === 0) watched.delete(key);
    else watched.set(key, left);
  };
}
export const forgetOutcome = (place: Place): void => {
  const now = sendingOf(place);
  if (now.outcome) sendings.set(storeKey(place), { ...now, outcome: null });
};

/** What signing out would leave without an answer. */
export const unanswered = (userId: string): number => keptKeys(`${PREFIX}${userId}:`).length;
