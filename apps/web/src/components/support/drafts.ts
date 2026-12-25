import { useEffect, useState, useSyncExternalStore } from 'react';
import { inboxApi, type SupportConversation, type SupportImage } from '@/lib/support-inbox';

/**
 * What a member has written and not sent (SU-085), by conversation and by kind. Every function takes the
 * conversation it is of, so that no text lands in another one.
 *
 * The server keeps one text for each member and conversation, for any browser. This tab keeps both kinds, with
 * their images: in memory while one moves between conversations, and in `sessionStorage` across a reload.
 */
export type DraftKind = 'reply' | 'note';
export type Written = { text: string; images: SupportImage[]; /** The `createdAt` of the proposal it began from (SU-152). */ proposal: string | null };
export type Box = Record<DraftKind, Written> & { kind: DraftKind; /** Something was done here since the page loaded: what the server holds no longer replaces it. */ touched: boolean; /** The server did not take the last change. */ unsaved: boolean };
export type Place = { userId: string; databaseId: string; conversationId: string };

const SAVE_MS = 700;
const NOTHING: Written = { text: '', images: [], proposal: null };
const EMPTY: Box = { kind: 'reply', reply: NOTHING, note: NOTHING, touched: false, unsaved: false };

const boxes = new Map<string, Box>();
const listeners = new Set<() => void>();
const keyOf = ({ userId, conversationId }: Place) => `inlet-support-box:${userId}:${conversationId}`;
export const holds = ({ text, images }: Written) => text.trim() !== '' || images.length > 0;

export function boxOf(place: Place): Box {
  const key = keyOf(place);
  const there = boxes.get(key);
  if (there) return there;
  let box = EMPTY;
  try {
    const stored = sessionStorage.getItem(key);
    if (stored) box = { ...EMPTY, ...(JSON.parse(stored) as Partial<Box>), touched: true };
  } catch {
    // Without storage, the server's copy is what is left.
  }
  boxes.set(key, box);
  return box;
}

function put(place: Place, box: Box): void {
  const key = keyOf(place);
  boxes.set(key, box);
  try {
    const { kind, reply, note } = box;
    if (holds(reply) || holds(note)) sessionStorage.setItem(key, JSON.stringify({ kind, reply, note }));
    else sessionStorage.removeItem(key);
  } catch {
    // Full or refused: the server still has the text.
  }
  for (const listener of listeners) listener();
}

// --- The server's copy ---------------------------------------------------------------------------

type Saving = { timer: number | undefined; last: Promise<void> };
const savings = new Map<string, Saving>();
const savingOf = (place: Place): Saving => {
  const key = keyOf(place);
  const there = savings.get(key) ?? { timer: undefined, last: Promise.resolve() };
  savings.set(key, there);
  return there;
};

function saveNow(place: Place): void {
  const saving = savingOf(place);
  window.clearTimeout(saving.timer);
  saving.timer = undefined;
  // One after the other, or an older text could arrive last.
  saving.last = saving.last.then(async () => {
    const box = boxOf(place);
    const kind = box[box.kind].text.trim() !== '' ? box.kind : box.kind === 'reply' ? 'note' : 'reply';
    const saved = await inboxApi.saveDraft(place.databaseId, place.conversationId, { kind, markdown: box[kind].text }).then(
      () => true,
      () => false,
    );
    if (boxOf(place).unsaved === saved) put(place, { ...boxOf(place), unsaved: !saved });
  });
}
const saveSoon = (place: Place): void => {
  const saving = savingOf(place);
  window.clearTimeout(saving.timer);
  saving.timer = window.setTimeout(() => saveNow(place), SAVE_MS);
};
/** After a send, taken or refused: what is still in the box is saved again. */
export const resume = (place: Place): void => {
  const { reply, note } = boxOf(place);
  if (reply.text.trim() !== '' || note.text.trim() !== '') saveSoon(place);
};
/** What waits to be saved is, now: the conversation or the page is being left. */
export const flush = (place: Place): void => {
  if (savingOf(place).timer !== undefined) saveNow(place);
};
/** Before a send: nothing more is saved, and what is on its way has arrived. A save that arrives after the reply would bring the draft back. */
export async function settle(place: Place): Promise<void> {
  const saving = savingOf(place);
  window.clearTimeout(saving.timer);
  saving.timer = undefined;
  await saving.last;
}

// --- Changing it ---------------------------------------------------------------------------------

export function write(place: Place, kind: DraftKind, change: Partial<Written>): void {
  const box = boxOf(place);
  put(place, { ...box, kind, [kind]: { ...box[kind], ...change }, touched: true });
  if (change.text !== undefined) saveSoon(place);
}
export const turnTo = (place: Place, kind: DraftKind): void => {
  const box = boxOf(place);
  if (box.kind !== kind) put(place, { ...box, kind, touched: true });
};
/** It was sent, and the server has removed its copy. */
export const sent = (place: Place, kind: DraftKind): void => put(place, { ...boxOf(place), [kind]: NOTHING, touched: true, unsaved: false });
const join = (first: Written, second: Written): Written => {
  if (!holds(first)) return second;
  if (first.text.includes(second.text)) return { ...first, images: [...first.images, ...second.images] };
  return { text: [first.text, second.text].filter((text) => text.trim() !== '').join('\n\n'), images: [...first.images, ...second.images], proposal: first.proposal ?? second.proposal };
};
/** Taken back (SU-082): the text and its images are in the box again, before what was begun since. */
export function putBack(place: Place, { markdown, attachments }: { markdown: string; attachments: SupportImage[] }): void {
  const box = boxOf(place);
  put(place, { ...box, kind: 'reply', reply: join({ text: markdown, images: attachments, proposal: null }, box.reply), touched: true });
  saveSoon(place);
}
const ofServer = (draft: SupportConversation['draft']): Box => (draft ? { ...EMPTY, kind: draft.kind, [draft.kind]: { ...NOTHING, text: draft.markdown } } : EMPTY);
/** SU-017: the conversation was merged, and what was being written goes along. The server may have joined its copies already. */
export function moveBox(from: Place, into: Place, draft: SupportConversation['draft']): void {
  const [left, there] = [boxOf(from), boxOf(into)];
  if (!holds(left.reply) && !holds(left.note)) return;
  const kept = there.touched ? there : ofServer(draft);
  put(into, { ...kept, kind: left.kind, reply: join(kept.reply, left.reply), note: join(kept.note, left.note), touched: true });
  put(from, { ...EMPTY, touched: true });
  saveSoon(into);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The box of a conversation, begun from what the server keeps when nothing was written here. */
export function useBox(place: Place, draft: SupportConversation['draft']): Box {
  const adopt = () => {
    const box = boxOf(place);
    const kept = ofServer(draft);
    // Written, or sent, in another browser since.
    if (!box.touched && (box.kind !== kept.kind || box[kept.kind].text !== kept[kept.kind].text)) put(place, kept);
  };
  useState(() => {
    // Before the first drawing, and before anybody listens to this conversation.
    const box = boxOf(place);
    if (!box.touched && draft) boxes.set(keyOf(place), ofServer(draft));
  });
  useEffect(adopt, [draft]);
  useEffect(() => {
    const leave = () => flush(place);
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, []);
  return useSyncExternalStore(subscribe, () => boxOf(place));
}
