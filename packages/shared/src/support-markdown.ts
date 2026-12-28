/**
 * The Markdown of a reply and of a note (Customer Support SU-081): paragraphs, bold, italic, lists,
 * quotes, links and code, and nothing else. What it does not know stays the text that was written.
 *
 * It answers nodes and never HTML, so that whoever shows them escapes every one. Email's reader is not
 * used: it gives `{{…}}` and `{% … %}` a meaning, which would change a reply that quotes code.
 *
 * It reads what anybody may have written, so it is linear: lines for blocks, then one pass forward for
 * the marks, with a stack no deeper than the nesting. Pure, and it imports nothing: the SDK has it.
 */

export type ReplyInline = { type: 'text' | 'code'; text: string } | { type: 'bold' | 'italic'; children: ReplyInline[] } | { type: 'link'; href: string; children: ReplyInline[] };
export type ReplyBlock = { type: 'paragraph'; children: ReplyInline[] } | { type: 'list'; ordered: boolean; items: ReplyInline[][] } | { type: 'quote'; children: ReplyInline[] } | { type: 'code'; text: string };

/** How deep bold, italic and links go inside one another. */
const DEPTH_MAX = 4;
/** An address longer than this stays text; the bound also keeps the search for its end short. */
const ADDRESS_MAX = 2_048;

type Frame = { mark: string; children: ReplyInline[] };

function add(to: ReplyInline[], node: ReplyInline): void {
  const last = to[to.length - 1];
  if (node.type === 'text' && last?.type === 'text') last.text += node.text;
  else to.push(node);
}

/** The address between the parentheses opening at `open`, and where they close. Its own may be in pairs. */
function address(source: string, open: number): { href: string; end: number } | null {
  let depth = 0;
  for (let i = open + 1; i < source.length && i <= open + ADDRESS_MAX + 1; i++) {
    const c = source[i]!;
    if (c <= ' ') return null;
    if (c === '(') depth++;
    else if (c === ')' && depth-- === 0) {
      const href = source.slice(open + 1, i);
      // Written in full, so that the page that shows it cannot read it as relative to itself, and then
      // asked of the parser the browser uses, which sees through any spelling of another scheme.
      if (!/^(https?:\/\/|mailto:)/i.test(href)) return null;
      try {
        return ['http:', 'https:', 'mailto:'].includes(new URL(href).protocol) ? { href, end: i } : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

function inline(source: string): ReplyInline[] {
  const root: ReplyInline[] = [];
  const stack: Frame[] = [];
  const top = () => stack[stack.length - 1]?.children ?? root;
  const text = (value: string) => add(top(), { type: 'text', text: value });
  /** A mark that never closed is what was typed: it and what followed it go back to where it opened. */
  const drop = (index: number) => {
    const [frame] = stack.splice(index, 1) as [Frame];
    const parent = stack[index - 1]?.children ?? root;
    add(parent, { type: 'text', text: frame.mark });
    for (const node of frame.children) add(parent, node);
  };
  /** Takes the frame at `index` off the stack, what was opened inside it and not closed becoming text. */
  const take = (index: number): ReplyInline[] => {
    while (stack.length > index + 1) drop(stack.length - 1);
    return stack.pop()!.children;
  };
  const find = (mark: string) => stack.findLastIndex((frame) => frame.mark === mark);

  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '\\' && next !== undefined && /[!-/:-@[-`{-~]/.test(next)) {
      text(next);
      i++;
    } else if (c === '`') {
      let run = 1;
      while (source[i + run] === c) run++;
      // A span is between two single ones. A longer run is what was typed, and is skipped whole.
      const end = run === 1 ? source.indexOf(c, i + 1) : -1;
      if (end > 0 && source[end + 1] !== c) {
        add(top(), { type: 'code', text: source.slice(i + 1, end) });
        i = end;
      } else {
        text(source.slice(i, i + run));
        i += run - 1;
      }
    } else if (c === '*' || c === '_') {
      let run = 1;
      while (source[i + run] === c) run++;
      // Four or more is a row of them, not a mark. Skipped whole, which also keeps this linear.
      if (run > 3) {
        text(source.slice(i, i + run));
        i += run - 1;
        continue;
      }
      const before = source[i - 1];
      // Of `***`, the italic opened last closes first.
      const single = stack[stack.length - 1]?.mark === c && run !== 2;
      const mark = !single && run > 1 ? c + c : c;
      const after = source[i + mark.length];
      const open = find(mark);
      // `_` inside a word is part of it, as in the names code is full of.
      if (open >= 0 && !isSpace(before) && !(c === '_' && isWord(after)) && (stack[open]!.children.length > 0 || stack.length > open + 1)) {
        const children = take(open);
        add(top(), { type: mark.length === 2 ? 'bold' : 'italic', children });
      } else if (open < 0 && stack.length < DEPTH_MAX && !isSpace(after) && !(c === '_' && isWord(before))) {
        stack.push({ mark, children: [] });
      } else text(mark);
      i += mark.length - 1;
    } else if (c === '[' && stack.length < DEPTH_MAX) {
      stack.push({ mark: c, children: [] });
    } else if (c === ']' && find('[') >= 0) {
      const open = find('[');
      const link = next === '(' ? address(source, i + 1) : null;
      if (link && (stack[open]!.children.length > 0 || stack.length > open + 1)) {
        const children = take(open);
        // No link inside a link: an earlier `[` that is still open was only a bracket.
        for (let outer = find('['); outer >= 0; outer = find('[')) drop(outer);
        add(top(), { type: 'link', href: link.href, children });
        i = link.end;
      } else {
        // Only a bracket. What opened inside it may still close further on.
        drop(open);
        text(']');
      }
    } else text(c);
  }
  while (stack.length > 0) drop(stack.length - 1);
  return root;
}

/** After the backticks, a language at most: more words written there would be lost. */
const FENCE = /^ {0,3}(`{3,})[ \t]*(?:([\w+#.-]+)[ \t]*)?$/;
const QUOTE = /^ {0,3}> ?/;
/** The nodes carry no number, so a numbered line is an item only when it says the one it will be given. */
const ITEM = /^\s*(?:[-*+]|(\d{1,9})[.)])[ \t]+(?=\S)/;

export function parseReply(markdown: string): ReplyBlock[] {
  const lines = markdown.split(/\r\n?|\n/);
  const blocks: ReplyBlock[] = [];
  let paragraph: string[] = [];
  let quote: string[] = [];
  let items: string[][] = [];
  let ordered = false;
  /** For each line, the longest closing fence after it: found once, so no opener searches to the end. */
  const closers: number[] = [];
  for (let i = lines.length - 1, longest = 0; i >= 0; i--) {
    closers[i] = longest;
    const end = lines[i]!.trim();
    if (/^`+$/.test(end)) longest = Math.max(longest, end.length);
  }
  /** A blank line leaves a list open: the next line says whether it goes on. */
  let gap = false;

  const flush = () => {
    if (paragraph.length) blocks.push({ type: 'paragraph', children: inline(paragraph.join('\n')) });
    if (quote.length) blocks.push({ type: 'quote', children: inline(quote.join('\n').trim()) });
    if (items.length) blocks.push({ type: 'list', ordered, items: items.map((item) => inline(item.join('\n'))) });
    paragraph = [];
    quote = [];
    items = [];
    gap = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const [, ticks, language] = FENCE.exec(line) ?? [];
    // A word after the backticks is the language only of a fence that closes: else it is what was said.
    const fence = ticks && (!language || closers[i]! >= ticks.length) ? ticks : undefined;
    const item = ITEM.exec(line);
    const numbered = item?.[1] !== undefined;
    const listed = items.length > 0;
    if (fence) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length; i++) {
        const end = lines[i]!.trim();
        if (end.startsWith(fence) && /^`+$/.test(end)) break;
        code.push(lines[i]!);
      }
      blocks.push({ type: 'code', text: code.join('\n') });
    } else if (line.trim() === '') {
      if (listed) gap = true;
      else flush();
    } else if (QUOTE.test(line)) {
      if (!quote.length) flush();
      quote.push(line.replace(QUOTE, ''));
    } else if (item && (!numbered || item[1] === String(listed && ordered ? items.length + 1 : 1))) {
      if (!listed || ordered !== numbered) flush();
      ordered = numbered;
      gap = false;
      items.push([line.slice(item[0].length).trim()]);
    } else if (listed && !gap && /^[ \t]/.test(line)) {
      items[items.length - 1]!.push(line.trim());
    } else {
      if (!paragraph.length) flush();
      paragraph.push(line.trim());
    }
  }
  flush();
  return blocks;
}

function plain(nodes: ReplyInline[]): string {
  return nodes
    .map((node) => {
      if ('text' in node) return node.text;
      const label = plain(node.children);
      if (node.type !== 'link') return label;
      // The address is where the link goes, so plain text has to say it, once.
      return label === node.href || `mailto:${label}` === node.href ? label : `${label} (${node.href})`;
    })
    .join('');
}

/** SU-081: the plain-text form that goes with the source. */
export function replyText(markdown: string): string {
  return parseReply(markdown)
    .map((block) => {
      if (block.type === 'code') return block.text;
      if (block.type === 'list') return block.items.map((item, i) => `${block.ordered ? `${i + 1}.` : '-'} ${plain(item).replaceAll('\n', '\n  ')}`).join('\n');
      const text = plain(block.children);
      return block.type === 'quote' ? `> ${text.replaceAll('\n', '\n> ')}` : text;
    })
    .join('\n\n');
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escaped = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);
const TAGS = { bold: 'strong', italic: 'em' } as const;

function markup(nodes: ReplyInline[]): string {
  return nodes
    .map((node) => {
      if ('text' in node) return node.type === 'code' ? `<code>${escaped(node.text)}</code>` : escaped(node.text).replaceAll('\n', '<br>');
      if (node.type === 'link') return `<a href="${escaped(node.href)}">${markup(node.children)}</a>`;
      return `<${TAGS[node.type]}>${markup(node.children)}</${TAGS[node.type]}>`;
    })
    .join('');
}

/** SU-081: the HTML of an email, from the nodes that `replyText` reads. A page shows the nodes themselves. */
export function replyHtml(markdown: string): string {
  return parseReply(markdown)
    .map((block) => {
      if (block.type === 'code') return `<pre>${escaped(block.text)}</pre>`;
      if (block.type === 'list') return `<${block.ordered ? 'ol' : 'ul'}>${block.items.map((item) => `<li>${markup(item)}</li>`).join('')}</${block.ordered ? 'ol' : 'ul'}>`;
      return block.type === 'quote' ? `<blockquote>${markup(block.children)}</blockquote>` : `<p>${markup(block.children)}</p>`;
    })
    .join('');
}
