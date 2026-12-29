import { useEffect, useState, useSyncExternalStore } from 'react';
import { inboxApi, useSessionState, type SupportConversation, type SupportFile } from '@/lib/support-inbox';
import { keep, kept, keptKeys } from './keyed-store';

/**
 * What a member has written and not sent (SU-085), by conversation and by kind. Every function takes the
 * conversation it is of, so that no text lands in another one.
 *
 * The server keeps one text for each member and conversation, for any browser. This tab keeps both kinds, with
 * their images: in memory while one moves between conversations, and in `sessionStorage` across a reload.
 */
export type DraftKind = 'reply' | 'note';
export type Written = { text: string; /** Files too, where there is a mailbox to send them to (SU-081). */ images: SupportFile[]; /** The `createdAt` of the proposal it began from (SU-152). */ proposal: string | null; /** Of a note: the colleagues taken from the list, for two of one name. */ named?: string[] };
export type Box = Record<DraftKind, Written> & { kind: DraftKind; /** Something was done here since the page loaded: what the server holds no longer replaces it. */ touched: boolean; /** The server did not take the last change. */ unsaved: boolean };
export type Place = { userId: string; databaseId: string; conversationId: string };

const SAVE_MS = 700;
const AGAIN_MS = 5_000;
const NOTHING: Written = { text: '', images: [], proposal: null };
const EMPTY: Box = { kind: 'reply', reply: NOTHING, note: NOTHING, touched: false, unsaved: false };

const boxes = new Map<string, Box>();
const listeners = new Set<() => void>();
const PREFIX = 'inlet-support-box:';
/** SU-017: where a conversation that was merged is now, for what still names the old one. */
const merged = new Map<string, string>();
/** One member and one conversation. */
export function storeKey({ userId, conversationId }: Place): string {
  let id = conversationId;
  for (let next = merged.get(id); next; next = merged.get(id)) id = next;
  return `${userId}:${id}`;
}
export const holds = ({ text, images }: Written) => text.trim() !== '' || images.length > 0;

export function boxOf(place: Place): Box {
  const key = storeKey(place);
  const there = boxes.get(key);
  if (there) return there;
  const stored = kept<Partial<Box>>(PREFIX + key);
  const box = stored ? { ...EMPTY, ...stored, touched: true } : EMPTY;
  boxes.set(key, box);
  return box;
}

function put(place: Place, box: Box): void {
  const key = storeKey(place);
  boxes.set(key, box);
  const { kind, reply, note } = box;
  keep(PREFIX + key, holds(reply) || holds(note) ? { kind, reply, note, databaseId: place.databaseId } : null);
  for (const listener of listeners) listener();
}

// --- The server's copy ---------------------------------------------------------------------------

type Saving = { timer: number | undefined; last: Promise<void>; /** A send is on its way: nothing is saved meanwhile. */ held: boolean };
const savings = new Map<string, Saving>();
const savingOf = (place: Place): Saving => {
  const key = storeKey(place);
  const there = savings.get(key) ?? { timer: undefined, last: Promise.resolve(), held: false };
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
    const saved = await inboxApi.saveDraft(place.databaseId, place.conversationId, { kind, markdown: box[kind].text }, place.userId).then(
      () => true,
      () => false,
    );
    if (boxOf(place).unsaved === saved) put(place, { ...boxOf(place), unsaved: !saved });
    // Tried again until it is, unless something newer waits already or it is being sent.
    if (!saved && saving.timer === undefined && !saving.held) saving.timer = window.setTimeout(() => saveNow(place), AGAIN_MS);
  });
}
const saveSoon = (place: Place): void => {
  const saving = savingOf(place);
  if (saving.held) return;
  window.clearTimeout(saving.timer);
  saving.timer = window.setTimeout(() => saveNow(place), SAVE_MS);
};
/** After a send, taken or refused: what is still in the box is saved again. */
export const resume = (place: Place): void => {
  const { reply, note } = boxOf(place);
  savingOf(place).held = false;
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
  saving.held = true;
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
/** It was sent, and the server has removed its copy: what was sent goes, and whatever else is there by now stays. */
export function removeSent(place: Place, kind: DraftKind, sent: Written): void {
  const box = boxOf(place);
  const { text, images } = box[kind];
  const rest = text.startsWith(sent.text) ? text.slice(sent.text.length) : text;
  put(place, { ...box, [kind]: { text: rest.trim() === '' ? '' : rest.trimStart(), images: images.filter(({ id }) => !sent.images.some((one) => one.id === id)), proposal: null }, touched: true, unsaved: false });
}
const join = (first: Written, second: Written): Written => {
  if (!holds(first)) return second;
  // An image may be in both, when a reply is taken back before the box knew that it was sent.
  const images = [...first.images, ...second.images.filter(({ id }) => !first.images.some((one) => one.id === id))];
  if (first.text.includes(second.text)) return { ...first, images };
  return { text: [first.text, second.text].filter((text) => text.trim() !== '').join('\n\n'), images, proposal: first.proposal ?? second.proposal };
};
/** Taken back (SU-082): the text and its images are in the box again, before what was begun since. */
export function putBack(place: Place, { markdown, attachments }: { markdown: string; attachments: SupportFile[] }): void {
  const box = boxOf(place);
  put(place, { ...box, kind: 'reply', reply: join({ text: markdown, images: attachments, proposal: null }, box.reply), touched: true });
  saveSoon(place);
}
const ofServer = (draft: SupportConversation['draft']): Box => (draft ? { ...EMPTY, kind: draft.kind, [draft.kind]: { ...NOTHING, text: draft.markdown } } : EMPTY);
/** SU-017: the conversation was merged, and what was being written goes along. The server may have joined its copies already. */
export function moveBox(from: Place, into: Place, draft: SupportConversation['draft']): void {
  const [left, there] = [boxOf(from), boxOf(into)];
  if (from.conversationId === into.conversationId || storeKey(from) === storeKey(into)) return;
  put(from, { ...EMPTY, touched: true });
  merged.set(from.conversationId, into.conversationId);
  if (!holds(left.reply) && !holds(left.note)) return;
  const kept = there.touched ? there : ofServer(draft);
  put(into, { ...kept, kind: left.kind, reply: join(kept.reply, left.reply), note: join(kept.note, left.note), touched: true });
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
    if (!box.touched && draft) boxes.set(storeKey(place), ofServer(draft));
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
  const session = useSessionState();
  // Signed in again: what could not be saved meanwhile is.
  useEffect(() => {
    if (session === 'here' && boxOf(place).unsaved) saveSoon(place);
  }, [session]);
  return useSyncExternalStore(subscribe, () => boxOf(place));
}

/**
 * Before signing out, which empties this tab: every text is saved, and what the server has no place for is said. It
 * keeps one text a conversation, and no image that was not sent.
 */
export async function saveBeforeLeaving(userId: string): Promise<string[]> {
  const lost = { second: 0, images: 0, unsaved: 0 };
  for (const stored of keptKeys(`${PREFIX}${userId}:`)) {
    const databaseId = kept<{ databaseId?: string }>(stored)?.databaseId;
    if (!databaseId) continue;
    const place: Place = { userId, databaseId, conversationId: stored.slice(`${PREFIX}${userId}:`.length) };
    const { reply, note } = boxOf(place);
    savingOf(place).held = false;
    if (reply.text.trim() !== '' || note.text.trim() !== '') {
      saveNow(place);
      await Promise.race([savingOf(place).last, new Promise((resolve) => window.setTimeout(resolve, 5_000))]);
      window.clearTimeout(savingOf(place).timer);
      savingOf(place).timer = undefined;
      if (boxOf(place).unsaved) lost.unsaved += 1;
    }
    if (reply.text.trim() !== '' && note.text.trim() !== '') lost.second += 1;
    if (reply.images.length + note.images.length > 0) lost.images += 1;
  }
  const at = (count: number) => (count === 1 ? 'one conversation' : `${count} conversations`);
  return [
    ...(lost.unsaved ? [`What you wrote in ${at(lost.unsaved)} could not be saved.`] : []),
    ...(lost.second ? [`In ${at(lost.second)} you began both a reply and a note. Only the one you were in last is kept.`] : []),
    ...(lost.images ? [`What you attached in ${at(lost.images)} is not kept.`] : []),
  ];
}
