import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { inboxApi, type SupportConversation, type SupportEntry } from '@/lib/support-inbox';

/** The open conversation as it comes, and what keeps it still under the eyes of who reads it (SU-084, SU-112). */

/** Asked again while the page is seen (DECISIONS 38, the interface polls). */
export const EVERY_MS = 4_000;
/** Back on the page, it is asked at once, and not at the next turn. */
export const LIVE = { refetchInterval: EVERY_MS, refetchOnWindowFocus: 'always' } as const;

const keyOf = (databaseId: string, asked: string) => ['support-conversation', databaseId, asked];

/**
 * A poll reads the latest entries. Those before them, read already, stay in front, unless they no longer
 * follow each other: too much was written meanwhile, or a merge gave them other positions (SU-017).
 */
export function joinEntries(held: SupportConversation | undefined, page: SupportConversation): SupportConversation {
  const first = page.entries[0]?.position;
  if (!held || held.id !== page.id || first === undefined) return page;
  const earlier = held.entries.filter(({ position }) => position < first);
  const positions = new Map(held.entries.map(({ id, position }) => [id, position]));
  const moved = page.entries.some(({ id, position }) => positions.has(id) && positions.get(id) !== position);
  if (earlier.length === 0 || moved || held.entries.at(-1)!.position < first) return page;
  return { ...page, entries: [...earlier, ...page.entries], before: held.before };
}

export function useConversation(databaseId: string, asked: string | null) {
  const queryClient = useQueryClient();
  const queryKey = keyOf(databaseId, asked ?? '');
  return useQuery({
    queryKey,
    queryFn: async () => {
      const page = await inboxApi.read(databaseId, asked!);
      return joinEntries(queryClient.getQueryData<SupportConversation>(queryKey), page);
    },
    enabled: asked !== null,
    ...LIVE,
  });
}

/** Changes what is held of the conversation. What was asked before is dropped: its answer would be older. */
export async function editConversation(queryClient: QueryClient, databaseId: string, asked: string, change: (held: SupportConversation) => SupportConversation): Promise<void> {
  const queryKey = keyOf(databaseId, asked);
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData<SupportConversation>(queryKey, (held) => held && change(held));
}

/** The entries before those that are held. */
export async function readEarlier(queryClient: QueryClient, databaseId: string, asked: string): Promise<void> {
  const queryKey = keyOf(databaseId, asked);
  const held = queryClient.getQueryData<SupportConversation>(queryKey);
  if (held?.before == null) return;
  const page = await inboxApi.read(databaseId, held.id, held.before);
  queryClient.setQueryData<SupportConversation>(queryKey, (now) => {
    const first = now?.entries[0]?.position;
    return !now || now.id !== page.id || now.before !== held.before || first === undefined ? now : { ...now, entries: [...page.entries.filter(({ position }) => position < first), ...now.entries], before: page.before };
  });
}

/**
 * SU-082: after `conversation_changed`, everything written after `lastSeen` is on the page before the author can
 * send again, however much it is.
 */
export async function catchUp(queryClient: QueryClient, databaseId: string, asked: string, lastSeen: number): Promise<SupportConversation | undefined> {
  const queryKey = keyOf(databaseId, asked);
  await queryClient.refetchQueries({ queryKey });
  const held = () => queryClient.getQueryData<SupportConversation>(queryKey);
  for (let before = held()?.before; before != null && (held()?.entries[0]?.position ?? 0) > lastSeen + 1; before = held()?.before) {
    await readEarlier(queryClient, databaseId, asked);
    if (held()?.before === before) break;
  }
  return held();
}

/** New to this reader: neither a change nor their own words (SU-112). */
export const isNewTo = (userId: string, { kind, author }: SupportEntry) => kind !== 'activity' && !(author.kind === 'user' && author.id === userId);

export function usePageSeen(): boolean {
  const [seen, setSeen] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const look = () => setSeen(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, []);
  return seen;
}

const rows = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>('[data-still]')];

/**
 * What is being read stays where it is, whatever is put before it, above it or around it. Browsers do this in part, and
 * not all of them, so theirs is turned off (`overflow-anchor: none`).
 *
 * Measured against `[data-frame]`, whose place does not depend on what arrives. Of what was visible, most must stay: a
 * row that itself went elsewhere is not followed. `atTop: 'follows'` is for a list whose reader is at its beginning.
 */
export function useStill(box: RefObject<HTMLElement | null>, { atTop = 'stays', onMoved }: { atTop?: 'stays' | 'follows'; /** The reader had scrolled, and no event has said so yet. */ onMoved?: () => void } = {}): () => void {
  const places = useRef(new Map<string, number>());
  /** Where the box was scrolled to when they were noted. */
  const scrolled = useRef(0);
  const topOf = (element: HTMLElement) => element.getBoundingClientRect().top - (element.closest('[data-frame]')?.getBoundingClientRect().top ?? 0);
  const note = useCallback(() => {
    const area = box.current?.getBoundingClientRect();
    if (!area || !box.current) return;
    scrolled.current = box.current.scrollTop;
    places.current = new Map(
      rows(box.current).flatMap((row) => {
        const { top, bottom } = row.getBoundingClientRect();
        return bottom > area.top && top < area.bottom ? [[row.dataset.still!, topOf(row)]] : [];
      }),
    );
  }, []);
  useLayoutEffect(() => {
    if (!box.current) return;
    const moves = rows(box.current).flatMap((row) => {
      const before = places.current.get(row.dataset.still!);
      return before === undefined ? [] : [topOf(row) - before];
    });
    // A scroll is told of at the next frame. What is drawn before that finds the rows elsewhere because the reader went on, and must not take them back.
    // Less to scroll than there was moves the box by itself, and that is no reader.
    const { scrollTop, scrollHeight, clientHeight } = box.current;
    const theirs = moves.length === 0 || scrolled.current > scrollHeight - clientHeight ? 0 : scrollTop - scrolled.current;
    const by = (moves.toSorted((a, b) => a - b)[Math.floor(moves.length / 2)] ?? 0) + theirs;
    if (Math.abs(by) >= 1 && !(atTop === 'follows' && box.current.scrollTop === 0)) box.current.scrollTop += by;
    note();
    if (Math.abs(theirs) >= 1) onMoved?.();
  });
  return note;
}
