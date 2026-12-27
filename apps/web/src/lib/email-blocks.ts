import type { Block } from '@inlet/shared/email';

/** The body of a message as a tree one edits (EM-406): places in it, and every change of it as a new tree. Pure. */

/** Where a block is, or the list that holds it, as the problems of the server name it: `2.left.0` is the first block of a left column. */
export type Path = readonly (string | number)[];
export const pathText = (path: Path): string => ['blocks', ...path].join('.');

type Tree = Block[];

// A block has no ID, and must not have one: it would reach the message. Its key follows it from one version to the next.
const keys = new WeakMap<object, string>();
let count = 0;
export function keyOf(block: Block): string {
  let key = keys.get(block);
  if (!key) keys.set(block, (key = `b${(count += 1)}`));
  return key;
}
function follows<T>(next: T, before: unknown): T {
  if (typeof before === 'object' && before !== null && !Array.isArray(before) && typeof next === 'object' && next !== null) keys.set(next, keyOf(before as Block));
  return next;
}

export const getAt = (node: unknown, path: Path): unknown => path.reduce<unknown>((at, step) => (at as Record<string | number, unknown> | undefined)?.[step], node);
function setAt(node: unknown, path: Path, value: unknown): unknown {
  const [step, ...rest] = path;
  if (step === undefined) return follows(value, node);
  const copy: Record<string | number, unknown> = Array.isArray(node) ? ([...node] as never) : { ...(node as object) };
  copy[step] = setAt(copy[step], rest, value);
  return follows(copy, node);
}
export const listAt = (blocks: Tree, path: Path): Block[] => (getAt(blocks, path) as Block[] | undefined) ?? [];
export const blockAt = (blocks: Tree, path: Path): Block | undefined => getAt(blocks, path) as Block | undefined;
/** The same block with something else in it. */
export const replaceAt = (blocks: Tree, path: Path, block: Block): Tree => setAt(blocks, path, block) as Tree;
const withList = (blocks: Tree, path: Path, list: Block[]): Tree => (path.length === 0 ? list : (setAt(blocks, path, list) as Tree));

export const listOf = (path: Path): Path => path.slice(0, -1);
export const placeOf = (path: Path): number => path.at(-1) as number;

export function insertAt(blocks: Tree, list: Path, index: number, ...added: Block[]): Tree {
  const there = listAt(blocks, list);
  return withList(blocks, list, [...there.slice(0, index), ...added, ...there.slice(index)]);
}
export const removeAt = (blocks: Tree, path: Path): Tree => withList(blocks, listOf(path), listAt(blocks, listOf(path)).filter((_, index) => index !== placeOf(path)));

const startsWith = (path: Path, start: Path): boolean => start.every((step, index) => path[index] === step);

/** `index` counts the list as it was before. A block never goes into itself. */
export function moveTo(blocks: Tree, from: Path, list: Path, index: number): Tree {
  const block = blockAt(blocks, from);
  if (!block || startsWith(list, from)) return blocks;
  const [source, place] = [listOf(from), placeOf(from)];
  const same = list.length === source.length && startsWith(list, source);
  // What stood after it has moved up by one.
  const target = list.length > source.length && startsWith(list, source) && (list[source.length] as number) > place ? [...source, (list[source.length] as number) - 1, ...list.slice(source.length + 1)] : list;
  return insertAt(removeAt(blocks, from), target, same && index > place ? index - 1 : index, block);
}

export type Part = { path: Path; name: string };
/** The lists of blocks a block holds, in the order they are read. */
export function partsOf(block: Block): Part[] {
  switch (block.type) {
    case 'columns':
      return [
        { path: ['left'], name: 'Left column' },
        { path: ['right'], name: 'Right column' },
      ];
    case 'callout':
      return [{ path: ['blocks'], name: 'Callout' }];
    case 'condition':
      return [...block.branches.map((_, index) => ({ path: ['branches', index, 'blocks'], name: index === 0 ? 'Shown when it holds' : `Shown when case ${index + 1} holds` })), ...(block.else ? [{ path: ['else'], name: 'Shown otherwise' }] : [])];
    default:
      return [];
  }
}

/** Of a list inside a block: the block, and which of its lists it is. */
function around(blocks: Tree, list: Path): { block: Path; parts: Part[]; at: number } | null {
  for (let length = list.length - 1; length > 0; length -= 1) {
    const path = list.slice(0, length);
    if (typeof path.at(-1) !== 'number') continue;
    const block = blockAt(blocks, path);
    if (!block || !('type' in block)) continue;
    const parts = partsOf(block);
    const rest = list.slice(length).join('.');
    const at = parts.findIndex((part) => part.path.join('.') === rest);
    if (at !== -1) return { block: path, parts, at };
  }
  return null;
}

/** One place up or down as it is read: within its list, to the next part of the block around it, then out of it. Null at either end. */
export function step(blocks: Tree, path: Path, by: -1 | 1): { list: Path; index: number } | null {
  const [list, index] = [listOf(path), placeOf(path)];
  const there = listAt(blocks, list);
  if (by === -1 ? index > 0 : index < there.length - 1) return { list, index: by === -1 ? index - 1 : index + 2 };
  const outside = around(blocks, list);
  if (!outside) return null;
  const next = outside.parts[outside.at + by];
  if (next) {
    const inside = [...outside.block, ...next.path];
    return { list: inside, index: by === -1 ? listAt(blocks, inside).length : 0 };
  }
  return { list: listOf(outside.block), index: placeOf(outside.block) + (by === -1 ? 0 : 1) };
}
/** Into the block just above, at its end: what dragging does, for whoever does not drag. */
export function into(blocks: Tree, path: Path): { list: Path; index: number } | null {
  if (placeOf(path) === 0) return null;
  const above = [...listOf(path), placeOf(path) - 1];
  const part = partsOf(blockAt(blocks, above)!).at(-1);
  if (!part) return null;
  const list = [...above, ...part.path];
  return { list, index: listAt(blocks, list).length };
}
export function outOf(blocks: Tree, path: Path): { list: Path; index: number } | null {
  const outside = around(blocks, listOf(path));
  return outside && { list: listOf(outside.block), index: placeOf(outside.block) + 1 };
}

// --- Undo ------------------------------------------------------------------

/** What a body was before each act, and what an undo took back (EM-406). A body shares what did not change, so many of them weigh little. */
export type History = { past: Tree[]; future: Tree[]; typing: { field: unknown; began: number; at: number } | null };
export const newHistory = (): History => ({ past: [], future: [], typing: null });
const STEPS_MAX = 200;
/** `field`: the text being typed in, whose letters go back together until a pause. Null for any other act. */
export function remember(history: History, before: Tree, field: unknown = null, now = Date.now()): void {
  const typing = field !== null && history.typing?.field === field ? history.typing : null;
  const goesOn = typing !== null && now - typing.at < 1_000 && now - typing.began < 4_000;
  if (!goesOn) history.past = [...history.past.slice(1 - STEPS_MAX), before];
  history.typing = field === null ? null : { field, began: goesOn ? typing.began : now, at: now };
  history.future = [];
}
/** The body one act back, or forth. Null at either end. */
export function goBack(history: History, now: Tree, way: 'past' | 'future'): Tree | null {
  const [from, to] = [history[way], history[way === 'past' ? 'future' : 'past']];
  const there = from.pop();
  if (!there) return null;
  to.push(now);
  history.typing = null;
  return there;
}
/** Where two bodies begin to differ, as deep as it goes: what to look at after an undo. */
export function firstChange(before: Tree, after: Tree): Block | null {
  const at = after.findIndex((block, index) => block !== before[index]);
  const block = after[at === -1 ? after.length - 1 : at];
  const was = before[at];
  if (!block || at === -1) return block ?? null;
  for (const { path } of was?.type === block.type ? partsOf(block) : []) {
    const [one, other] = [listAt([was!], [0, ...path]), listAt([block], [0, ...path])];
    if (one !== other) return firstChange(one, other) ?? block;
  }
  return block;
}

/** A new block as the old, without its key. */
export const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// --- A list as lines ---------------------------------------------------------

type ListBlock = Extract<Block, { type: 'list' }>;
/** One item a line; two spaces before one that belongs to the item above. */
export const linesOfList = (list: ListBlock): string => list.items.flatMap((item) => [item.text, ...(item.items?.items ?? []).map((text) => `  ${text}`)]).join('\n');
export function listOfLines(lines: string, before: ListBlock): ListBlock {
  const nested = before.items.find((item) => item.items)?.items?.ordered ?? false;
  const items: ListBlock['items'] = [];
  for (const line of lines.replace(/\s+$/, '').split('\n')) {
    const text = line.trim();
    if (/^(?: {2}|\t)/.test(line) && items.length > 0) (items.at(-1)!.items ??= { ordered: before.items[items.length - 1]?.items?.ordered ?? nested, items: [] }).items.push(text);
    else items.push({ text });
  }
  return { ...before, items };
}

// --- What differs --------------------------------------------------------------

export type LineChange = { kind: 'same' | 'removed' | 'added'; text: string };
const LINES_MAX = 1_500;
/** The lines of two texts, those that went before those that came. Beyond a length, all of one and then all of the other. */
export function diffLines(before: string, after: string): LineChange[] {
  const [a, b] = [before === '' ? [] : before.split('\n'), after === '' ? [] : after.split('\n')];
  const all = (kind: LineChange['kind'], lines: string[]) => lines.map((text) => ({ kind, text }));
  if (a.length > LINES_MAX || b.length > LINES_MAX) return before === after ? all('same', a) : [...all('removed', a), ...all('added', b)];
  // The longest common part of what is left from each pair of lines on.
  const common = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  const changes: LineChange[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) (changes.push({ kind: 'same', text: a[i]! }), (i += 1), (j += 1));
    else if (i < a.length && (j === b.length || common[i + 1]![j]! >= common[i]![j + 1]!)) (changes.push({ kind: 'removed', text: a[i]! }), (i += 1));
    else (changes.push({ kind: 'added', text: b[j]! }), (j += 1));
  }
  return changes;
}

/** Equal whatever the order of their fields, which the database does not keep. `plainTextFor` is the server's own note. */
export function sameValue(a: unknown, b: unknown): boolean {
  const plain = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(plain)
      : typeof value === 'object' && value !== null
        ? Object.entries(value)
            .filter(([key, one]) => one !== undefined && key !== 'plainTextFor')
            .sort(([one], [other]) => (one < other ? -1 : 1))
            .map(([key, one]) => [key, plain(one)])
        : value;
  return JSON.stringify(plain(a)) === JSON.stringify(plain(b));
}
const inText = (value: unknown, change: (text: string) => string): unknown =>
  typeof value === 'string' ? change(value) : Array.isArray(value) ? value.map((one) => inText(one, change)) : typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).map(([key, one]) => [key, inText(one, change)])) : value;
/** Equal but for the spaces around what is typed, which a save takes away. */
export const sameText = (a: unknown, b: unknown, change = (text: string) => text.trim()): boolean => sameValue(inText(a, change), inText(b, change));
