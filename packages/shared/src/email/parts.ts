import { utf8Bytes } from '../analytics-core.js';
import { isControl, type Mark, type Test } from './tags.js';

/**
 * The compiled form of a text: literals, and what is decided for each recipient. Plain JSON, since a
 * content version stores it in PostgreSQL (EM-222) and the worker renders it hundreds of times a second.
 */
export type Part =
  | string
  /** A value, escaped for the place it lands in (EM-411). */
  | { value: string; fallback?: string; as: Escape }
  /** A value that is a whole address (EM-408), with what surrounds it when there is one. */
  | { address: string; fallback?: string; in: 'html' | 'text'; before: string; after: string }
  /** A link to `links[link]`, whose address a sending may replace by a tracked one (EM-252). */
  | { link: number; in: 'html' | 'text'; parts: Part[] }
  /** A condition: the first branch whose test holds, else `else`. */
  | { if: Array<[Test, Part[]]>; else: Part[] };

/** What Inlet's footer begins with in a compiled layout, and each of its lines: how `renderForWeb` finds them. */
export const FOOTER_START = '<td class="i-mu"';
export const FOOTER_LINE = '<p style="margin:0 0 8px">';

/** Text of HTML and quoted attributes; plain text and headers; a component, a mailbox and a number in an address. */
export type Escape = 'html' | 'text' | 'url' | 'mailto' | 'tel';

/** Parts in the order they were written, conditions still flat. */
export type Item = Part | { control: Mark };

/** Nests conditions and joins literals. Marks were checked by `scanTags`; what it refused is never rendered. */
export function assemble(items: readonly Item[]): Part[] {
  const root: Part[] = [];
  const stack: Array<{ condition: Extract<Part, { if: unknown }>; parent: Part[] }> = [];
  let into = root;
  for (const item of items) {
    if (typeof item === 'object' && 'control' in item) {
      const mark = item.control;
      if (!isControl(mark)) continue;
      if (mark.kind === 'if') {
        const condition = { if: [[mark.test, []]], else: [] } as Extract<Part, { if: unknown }>;
        into.push(condition);
        stack.push({ condition, parent: into });
        into = condition.if[0]![1];
        continue;
      }
      const top = stack.at(-1);
      if (!top) continue;
      if (mark.kind === 'elif') {
        into = [];
        top.condition.if.push([mark.test, into]);
      } else if (mark.kind === 'else') into = top.condition.else;
      else into = stack.pop()!.parent;
    } else if (typeof item === 'string') {
      if (item === '') continue;
      if (typeof into.at(-1) === 'string') into[into.length - 1] += item;
      else into.push(item);
    } else into.push(item);
  }
  return root;
}

/** Every part, those inside conditions and links included. */
export function* walkParts(parts: readonly Part[]): Generator<Exclude<Part, string>> {
  for (const part of parts) {
    if (typeof part === 'string') continue;
    yield part;
    if ('if' in part) {
      for (const [, branch] of part.if) yield* walkParts(branch);
      yield* walkParts(part.else);
    } else if ('link' in part) yield* walkParts(part.parts);
  }
}

/** What a test reads. */
export function* testRefs(test: Test): Generator<string> {
  if (test.op === 'and' || test.op === 'or') for (const one of test.tests) yield* testRefs(one);
  else if (test.op === 'not') yield* testRefs(test.test);
  else yield (test as Extract<Test, { ref: string }>).ref;
}

/** Whether every reader meets one of these tags, whatever the conditions decide. */
export function alwaysHolds(parts: readonly Part[], refs: readonly string[]): boolean {
  return parts.some((part) => {
    if (typeof part === 'string') return false;
    if ('value' in part) return refs.includes(part.value);
    if ('address' in part) return refs.includes(part.address);
    if ('link' in part) return false;
    return alwaysHolds(part.else, refs) && part.if.every(([, branch]) => alwaysHolds(branch, refs));
  });
}

/**
 * Literal text with a stand-in for each value: for checks that read the content as its author wrote it.
 * Every branch of a condition is there, unless `choose` keeps one.
 */
export function outline(parts: readonly Part[], stand: (ref: string, fallback?: string) => string = (_, fallback) => fallback ?? '', choose = (branches: string[]): string => branches.join('')): string {
  return parts.map((part) => {
    if (typeof part === 'string') return part;
    if ('value' in part) return stand(part.value, part.fallback);
    if ('address' in part) return part.before + stand(part.address, part.fallback) + part.after;
    if ('link' in part) return outline(part.parts, stand, choose);
    return choose([...part.if.map(([, branch]) => branch), part.else].map((branch) => outline(branch, stand, choose)));
  }).join('');
}

/** The most bytes the literals can render to, taking the longest branch of each condition. */
export function largestBytes(parts: readonly Part[]): number {
  let total = 0;
  for (const part of parts) {
    if (typeof part === 'string') total += utf8Bytes(part);
    else if ('link' in part) total += largestBytes(part.parts);
    else if ('if' in part) total += Math.max(largestBytes(part.else), ...part.if.map(([, branch]) => largestBytes(branch)));
    else total += utf8Bytes(part.fallback ?? '');
  }
  return total;
}
