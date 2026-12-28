import type { QueryClient } from '@tanstack/react-query';
import { inboxApi } from '@/lib/support-inbox';
import { errorText } from '@/components/email/parts';
import { keep, kept, keyed } from './keyed-store';
import { addLeaving } from './leaving';
import { isTakenBack, untilAnswered } from './sending';

/** SU-073: a first message to somebody, from its first letter to its answer. As a reply, it has one key until its outcome is known. */
export type Opening = { to: 'user' | 'email'; userId: string; email: string; subject: string; markdown: string };
type Begun = Opening & { key?: string; at?: number };
/** The first is the one on screen. Another waits when a reply that had opened a conversation is taken back meanwhile. */
type State = { all: Begun[]; sending: boolean; silent: boolean; problem: string | null; started: string | null };
type Whose = { userId: string; databaseId: string };

const PREFIX = 'inlet-support-openings:';
const KEY_MS = 23 * 3_600_000;
export const NO_OPENING: Opening = { to: 'user', userId: '', email: '', subject: '', markdown: '' };
/** Whom it is to: a user ID, or an address. */
export const toOf = ({ to, userId, email }: Opening): string => (to === 'email' ? email : userId).trim();
const EMPTY: State = { all: [NO_OPENING], sending: false, silent: false, problem: null, started: null };
const openings = keyed<State>(EMPTY);
const keyOf = ({ userId, databaseId }: Whose) => `${userId}:${databaseId}`;
const says = ({ userId, email, subject, markdown }: Opening) => [userId, email, subject, markdown].some((value) => value.trim() !== '');

export const useOpening = (whose: Whose): State => openings.use(keyOf(whose));
function put(whose: Whose, change: Partial<State>): void {
  const state = { ...openings.get(keyOf(whose)), ...change };
  openings.set(keyOf(whose), state);
  keep(PREFIX + keyOf(whose), state.all.some(says) ? state.all : null);
}
export const writeOpening = (whose: Whose, change: Partial<Opening>): void => {
  const [first, ...rest] = openings.get(keyOf(whose)).all as [Begun, ...Begun[]];
  put(whose, { all: [{ ...first, ...change }, ...rest], problem: null });
};
/** What was taken back, before what was begun, which waits behind it. If its answer never came, it is still there: nothing is asked any more, and it is another request from here on. */
export function addOpening(whose: Whose, opening: Opening): void {
  const { all, sending } = openings.get(keyOf(whose));
  const [first, ...rest] = all as [Begun, ...Begun[]];
  const same = (['to', 'userId', 'email', 'subject', 'markdown'] as const).every((field) => first[field].trim() === opening[field].trim());
  if (sending && !same) return put(whose, { all: [first, opening, ...rest] });
  put(whose, { all: [opening, ...(same ? rest : all.filter(says))], sending: false, silent: false, problem: null });
}
export const dropOpening = (whose: Whose): void => {
  const [, ...rest] = openings.get(keyOf(whose)).all;
  put(whose, { all: rest.length > 0 ? rest : [NO_OPENING], problem: null });
};
export const forgetStarted = (whose: Whose): void => put(whose, { started: null });

export async function sendOpening(queryClient: QueryClient, whose: Whose, silent = false): Promise<void> {
  const [first, ...rest] = openings.get(keyOf(whose)).all as [Begun, ...Begun[]];
  if (openings.get(keyOf(whose)).sending) return;
  const opening = { ...first, key: first.key ?? crypto.randomUUID(), at: first.at ?? Date.now() };
  put(whose, { all: [opening, ...rest], sending: true, silent, problem: null });
  const { subject, markdown, key } = opening;
  const person = toOf(opening);
  const isOver = () => (openings.get(keyOf(whose)).all[0] as Begun).key !== key;
  const result = await untilAnswered(() => inboxApi.start(whose.databaseId, { ...(opening.to === 'email' ? { email: person } : { userId: person }), subject: subject.trim(), markdown }, whose.userId, key), { silent, isStopped: isOver, onSilent: () => put(whose, { silent: true }) });
  if (!result) return;
  const wasSilent = openings.get(keyOf(whose)).silent;
  if ('answer' in result) {
    const { conversationId, entryId } = result.answer;
    dropOpening(whose);
    // After a lost answer its age is not known: the open conversation tells it.
    addLeaving(whose, [{ entryId, conversationId, name: person, until: Date.now() + 9_500 }], !wasSilent);
    put(whose, { sending: false, silent: false, started: conversationId });
    for (const kind of ['support-conversations', 'support-waiting']) void queryClient.invalidateQueries({ queryKey: [kind, whose.databaseId] });
  } else {
    // The outcome is known: the next try is another request.
    const { key: _, at: __, ...again } = opening;
    put(whose, { all: [again, ...openings.get(keyOf(whose)).all.slice(1)], sending: false, silent: false, problem: isTakenBack(result.error) ? 'Your message was taken back, or its conversation deleted, and it is not sent again. Its text is kept here.' : `${errorText(result.error)}${result.unsure ? ' Your message may have left before: look in the inbox.' : ''}` });
  }
}

/** After a reload: what was begun is there again, and what was being sent is asked about with the key it had. */
export function resumeOpenings(queryClient: QueryClient, whose: Whose): void {
  if (openings.get(keyOf(whose)) !== EMPTY) return;
  const all = kept<Begun[]>(PREFIX + keyOf(whose));
  if (!all?.[0]) return;
  const [first, ...rest] = all.map((one) => ({ ...NO_OPENING, ...one })) as [Begun, ...Begun[]];
  const { key, at, ...text } = first;
  const asks = key !== undefined && Date.now() - (at ?? 0) < KEY_MS;
  put(whose, { all: [asks ? first : text, ...rest] });
  if (asks) void sendOpening(queryClient, whose, true);
}
export const hasOpening = (userId: string): boolean => Object.keys(sessionStorage).some((key) => key.startsWith(`${PREFIX}${userId}:`));

/** The author would rather look for themselves. The text stays, and is another request from here on. */
export function stopOpening(whose: Whose): void {
  const [{ key: _, at: __, ...first }, ...rest] = openings.get(keyOf(whose)).all as [Begun, ...Begun[]];
  put(whose, { all: [first, ...rest], sending: false, silent: false, problem: 'Your message may have left. Look in the inbox before you send it again.' });
}
