import { assemble, type Escape, type Item, type Part } from './parts.js';
import { escapeHtml, linkParts, readAddress, type LinkBook } from './links.js';
import { isControl, marksBetween, maskTags, placeOf, scanTags, scopeAt, tagEnd, unmask, type Mark, type TagContext } from './tags.js';

/**
 * The text of a block: bold, italic, strikethrough, code and links (EM-403), tags and conditions.
 *
 * It is stored as it is written in Markdown, so there is nothing to convert and nothing to lose.
 * Styles pair up only within one branch of a condition, so that every branch is whole HTML.
 */

const ADDRESS_LENGTH_MAX = 4_000;
export const UNTRACKED = '{untracked}';

/**
 * Reads an address from just after its opening parenthesis to its closing one: with balanced
 * parentheses, with tags, or between `<` and `>` for anything else. Null when it does not end, or when
 * a tag in it does not: what comes after would decide where.
 */
export function readTarget(source: string, from: number): { address: string; start: number; end: number } | null {
  if (source[from] === '<') {
    let address = '';
    for (let at = from + 1; at < source.length && source[at] !== '\n'; at += 1) {
      if (source[at] === '>') return source[at + 1] === ')' ? { address, start: from + 1, end: at + 2 } : null;
      if (source[at] === '\\' && /[\\>]/.test(source[at + 1] ?? '')) at += 1;
      address += source[at];
    }
    return null;
  }
  let depth = 0;
  for (let at = from; at < Math.min(source.length, from + ADDRESS_LENGTH_MAX); at += 1) {
    const char = source[at]!;
    if (char === '{' && source[at + 1] === '{') {
      const end = tagEnd(source, at);
      if (end === -1) return null;
      at = end - 1;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')' && depth-- === 0) return { address: source.slice(from, at), start: from, end: at + 1 };
    else if (/\s/.test(char)) return null;
  }
  return null;
}

/** Each `[` with the `]` that closes it, in one pass. */
function matchBrackets(masked: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  for (let at = 0; at < masked.length; at += 1) {
    const char = masked[at];
    if (char === '\\') at += 1;
    else if (char === '[') open.push(at);
    else if (char === ']' && open.length > 0) pairs.set(open.pop()!, at);
  }
  return pairs;
}

type Style = 'strong' | 'em' | 'del' | 'code';
type Event =
  | { type: 'text'; text: string }
  | { type: 'mark'; mark: Mark }
  | { type: 'open' | 'close'; style: Style }
  | { type: 'link'; start: number; raw: string; untracked: boolean }
  | { type: 'endlink' };

function parse(source: string, masked: string, marks: readonly Mark[], refuse: (at: number) => void): Event[] {
  const brackets = matchBrackets(masked);
  const events: Event[] = [];
  let next = 0;

  const walk = (from: number, to: number, inLink: boolean): void => {
    /** Styles opened and not closed. A style nobody closes stays the characters it was written with. */
    const open: Array<{ style: Style; scope: number; event: number }> = [];
    const waiting = new Map<string, number>();
    let scope = scopeAt(marks, from);
    const key = (style: Style): string => `${style}:${scope}`;
    const drop = (): void => {
      const { style, scope: of } = open.pop()!;
      waiting.set(`${style}:${of}`, waiting.get(`${style}:${of}`)! - 1);
    };
    const text = (chars: string): void => {
      const last = events.at(-1);
      if (last?.type === 'text' && open.at(-1)?.event !== events.length - 1) last.text += chars;
      else events.push({ type: 'text', text: chars });
    };
    let at = from;
    while (at < to) {
      while (next < marks.length && marks[next]!.start < at) next += 1;
      const mark = marks[next];
      if (mark?.start === at) {
        if (isControl(mark) && mark.kind !== 'if') while (open.length > 0 && open.at(-1)!.scope === scope) drop();
        events.push({ type: 'mark', mark });
        scope = mark.scope;
        at = mark.end;
        next += 1;
        continue;
      }
      const char = masked[at]!;
      if (char === '\\' && at + 1 < to && /[!-/:-@[-`{-~]/.test(masked[at + 1]!)) {
        text(masked[at + 1]!);
        at += 2;
        continue;
      }
      if (char === '`') {
        const close = masked.indexOf('`', at + 1);
        const inside = close > at + 1 && close < to ? marksBetween(marks, at, close) : null;
        if (inside && !inside.some(isControl)) {
          events.push({ type: 'open', style: 'code' });
          for (const piece of unmask(masked.slice(at + 1, close), inside)) events.push(typeof piece === 'string' ? { type: 'text', text: piece } : { type: 'mark', mark: piece });
          events.push({ type: 'close', style: 'code' });
          at = close + 1;
          continue;
        }
      }
      if (char === '[' && !inLink) {
        const close = brackets.get(at);
        if (close !== undefined && close < to && masked[close + 1] === '(' && scopeAt(marks, close) === scope) {
          const target = readTarget(source, close + 2);
          if (target && target.end <= to) {
            const untracked = source.startsWith(UNTRACKED, target.end);
            events.push({ type: 'link', start: target.start, raw: target.address, untracked });
            walk(at + 1, close, true);
            events.push({ type: 'endlink' });
            at = target.end + (untracked ? UNTRACKED.length : 0);
            continue;
          }
          refuse(at);
        }
      }
      if (char === '*' || (char === '~' && masked[at + 1] === '~')) {
        let run = 1;
        while (at + run < to && masked[at + run] === char) run += 1;
        const top = open.at(-1);
        const single = char === '*' && (run === 1 || (run % 2 === 1 && top?.style === 'em' && top.scope === scope));
        const style: Style = char === '~' ? 'del' : single ? 'em' : 'strong';
        const length = single ? 1 : 2;
        const closes = at > from && !/\s/.test(masked[at - 1]!) && (waiting.get(key(style)) ?? 0) > 0;
        const opens = at + run < to && !/\s/.test(masked[at + run]!);
        if (run > 3 || (!closes && !opens)) text(char.repeat(run));
        else if (closes) {
          while (open.at(-1)!.style !== style || open.at(-1)!.scope !== scope) drop();
          const { event } = open.at(-1)!;
          drop();
          events[event] = { type: 'open', style };
          events.push({ type: 'close', style });
          at += length;
          continue;
        } else {
          open.push({ style, scope, event: events.length });
          waiting.set(key(style), (waiting.get(key(style)) ?? 0) + 1);
          events.push({ type: 'text', text: char.repeat(length) });
          at += length;
          continue;
        }
        at += run;
        continue;
      }
      let end = at + 1;
      while (end < to && !/[\\`[*~\uFDD1]/.test(masked[end]!)) end += 1;
      text(masked.slice(at, end));
      at = end;
    }
  };
  walk(0, source.length, false);
  return events;
}

export interface Compiled { html: Part[]; text: Part[] }

/** Everything compiling a text needs: what tags mean here, where links are registered, how it looks. */
export interface InlineContext {
  tags: TagContext;
  book: LinkBook;
  /** Attributes of `a` and `code`, which inline styles put on each element. */
  linkStyle: string;
  codeStyle: string;
}

/** The value of a tag as a part. */
export const valuePart = (mark: Extract<Mark, { kind: 'value' }>, as: Escape): Part =>
  ({ value: mark.ref, ...(mark.fallback === undefined ? {} : { fallback: mark.fallback }), as });

function markItem(mark: Mark, as: Escape): Item {
  if (mark.kind === 'value') return valuePart(mark, as);
  if (mark.kind === 'literal') return as === 'html' ? escapeHtml(mark.text) : mark.text;
  return { control: mark };
}

/** A text of a block, as HTML and as plain text. */
export function compileInline(source: string, path: string, context: InlineContext, depth = 0): Compiled {
  const marks = scanTags(source, path, context.tags, context.book.report, { depth });
  const masked = maskTags(source, marks);
  const events = parse(source, masked, marks, (at) => context.book.report({
    code: 'link_syntax', path, ...placeOf(source, at), message: 'This link is not complete. Write [label](address), and put an address with spaces between < and >.',
  }));
  const html: Item[] = [];
  const text: Item[] = [];
  let link: { after: Part[]; label: string; address: string; from: number } | null = null;
  for (const event of events) {
    switch (event.type) {
      case 'text':
        html.push(escapeHtml(event.text).replace(/\n/g, '<br>\n'));
        text.push(event.text);
        if (link) link.label += event.text;
        break;
      case 'mark':
        html.push(markItem(event.mark, 'html'));
        text.push(markItem(event.mark, 'text'));
        if (link) link.label += '\u0000';
        break;
      case 'open':
        html.push(event.style === 'code' ? `<code${context.codeStyle}>` : `<${event.style}>`);
        break;
      case 'close':
        html.push(`</${event.style}>`);
        break;
      case 'link': {
        const end = event.start + event.raw.length;
        const segments = event.raw === source.slice(event.start, end) ? unmask(masked.slice(event.start, end), marksBetween(marks, event.start, end)) : segmentsOf(event.raw, path, context);
        const parts = linkParts(readAddress(segments, source, 'link'), context.book, event.untracked, () => ({ path, ...placeOf(source, event.start) }));
        html.push('<a', ...parts.html, `${context.linkStyle}>`);
        link = { after: parts.text(' (', ')'), label: '', address: event.raw.replace(/^(mailto|tel):/, ''), from: text.length };
        break;
      }
      case 'endlink':
        html.push('</a>');
        // A link whose label is its address is written once.
        if (link && link.label === link.address) {
          text.length = link.from;
          text.push(...link.after.map((part) => (part === ' (' || part === ')' ? '' : part)));
        } else if (link) text.push(...link.after);
        link = null;
        break;
    }
  }
  return { html: assemble(html), text: assemble(text) };
}

/** An address that was unescaped on the way, whose tags are no longer where the scan of its text saw them. */
function segmentsOf(address: string, path: string, context: InlineContext): Array<string | Mark> {
  const marks = scanTags(address, path, context.tags, context.book.report);
  return unmask(maskTags(address, marks), marks);
}

/** An address on its own, as image and button blocks hold it. */
export function compileAddress(address: string, path: string, context: InlineContext, use: 'link' | 'image') {
  return readAddress(segmentsOf(address, path, context), address, use);
}

/** A text without styles: a subject, a button's label, an alternative text. */
export function compilePlain(source: string, path: string, context: Pick<InlineContext, 'tags' | 'book'>, as: Escape): Part[] {
  const marks = scanTags(source, path, context.tags, context.book.report);
  return assemble(unmask(maskTags(source, marks), marks).map((piece) => (typeof piece !== 'string' ? markItem(piece, as) : as === 'html' ? escapeHtml(piece) : piece)));
}

/**
 * A plain text its author wrote: the `text` format, or a plain part written by hand. Addresses in it
 * are links like any other, and a tag inside one is encoded as part of it (EM-408, EM-411).
 */
export function compilePlainText(source: string, path: string, context: Pick<InlineContext, 'tags' | 'book'>): Part[] {
  const marks = scanTags(source, path, context.tags, context.book.report);
  const masked = maskTags(source, marks);
  const items: Item[] = [];
  const plain = (from: number, to: number): void => {
    for (const piece of unmask(masked.slice(from, to), marksBetween(marks, from, to))) items.push(typeof piece === 'string' ? piece : markItem(piece, 'text'));
  };
  let at = 0;
  for (const match of masked.matchAll(/\b(?:https?:\/\/|mailto:)[^\s<>"]+/gi)) {
    const start = match.index;
    const control = marksBetween(marks, start, start + match[0].length).find(isControl);
    let address = control ? match[0].slice(0, control.start - start) : match[0];
    // What ends the sentence is not the address's.
    let length = address.length;
    while (/[.,;:!?'*]/.test(address[length - 1] ?? '')) length -= 1;
    address = address.slice(0, length);
    if (address.endsWith(')') && !address.includes('(')) address = address.slice(0, -1);
    const end = start + address.length;
    const read = readAddress(unmask(address, marksBetween(marks, start, end)), source, 'link', true);
    // Without a tag, what is not an address after all is a sentence about one.
    if (read.kind === 'refused' && marksBetween(marks, start, end).length === 0) continue;
    plain(at, start);
    items.push(...linkParts(read, context.book, false, () => ({ path, ...placeOf(source, start) })).text('', ''));
    at = end;
  }
  plain(at, source.length);
  return assemble(items);
}
