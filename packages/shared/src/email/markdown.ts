import { CONTENT_LIMITS, normalizeLines, type Block, type Button, type ListItem } from './blocks.js';
import { readTarget, UNTRACKED } from './inline.js';
import { tagEnd, type ContentProblem } from './tags.js';

/**
 * Blocks to Markdown and back (EM-400, Appendix A). Every block has one form, and
 * `markdownToBlocks(blocksToMarkdown(blocks))` is `blocks`, whatever their texts hold.
 *
 * Two rules do it. The text of a block is Markdown already, so it is copied. And a line of a text that
 * would read as something else — a blank one, a heading, a fence — is written with one more backslash
 * in front, which reading takes away.
 */

// --- What a line is -----------------------------------------------------------------------

const LIST_LINE = /^(\s*)(?:[-*]|(\d{1,9})\.)(?:\s+(.*))?$/;
/** The backticks that open code, and the word after them. */
function openFence(line: string): { ticks: string; language: string } | null {
  const ticks = /^`{3,}/.exec(line)?.[0];
  const language = line.slice(ticks?.length).trim();
  return ticks === undefined || /[\s`]/.test(language) ? null : { ticks, language: language.slice(0, 40) };
}
/** Between two lists of the same kind, which would read as one. */
const LIST_BREAK = '<!-- -->';

type ConditionLine = { word: 'if' | 'elif' | 'else' | 'endif'; test: string };

/** A line that holds one `{% … %}` and nothing else. */
function conditionLine(line: string): ConditionLine | null {
  const trimmed = line.trim();
  const match = /^\{%\s*(if|elif|else|endif)\b/.exec(trimmed);
  if (!match || tagEnd(trimmed, 0) !== trimmed.length) return null;
  return { word: match[1] as ConditionLine['word'], test: trimmed.slice(match[0].length, -2).trim() };
}

const unescape = (text: string): string => text.replace(/\\([\\>\]])/g, '$1');

function imageOnly(line: string): { src: string; alt: string; end: number } | null {
  const match = /^!\[((?:\\.|[^\]\\])*)\]\(/.exec(line);
  const target = match && readTarget(line, match[0].length);
  return target ? { alt: unescape(match[1]!).trim(), src: target.address.trim(), end: target.end } : null;
}

function readImage(line: string): Extract<Block, { type: 'image' }> | null {
  const trimmed = line.trimEnd();
  const alone = imageOnly(trimmed);
  if (alone) return alone.end === trimmed.length ? { type: 'image', src: alone.src, alt: alone.alt } : null;
  const inner = trimmed.startsWith('[!') ? imageOnly(trimmed.slice(1)) : null;
  if (!inner || !trimmed.startsWith('](', inner.end + 1)) return null;
  const target = readTarget(trimmed, inner.end + 3);
  if (!target || target.address.trim() === '') return null;
  const rest = trimmed.slice(target.end);
  if (rest !== '' && rest !== UNTRACKED) return null;
  return { type: 'image', src: inner.src, alt: inner.alt, href: target.address.trim(), ...(rest ? { untracked: true } : {}) };
}

function readButton(line: string): Button | null {
  let inner = line.trimEnd().slice('[CTA:'.length);
  const untracked = inner.endsWith(`]${UNTRACKED}`);
  if (untracked) inner = inner.slice(0, -UNTRACKED.length);
  if (!inner.endsWith(']')) return null;
  inner = inner.slice(0, -1);
  const arrow = inner.indexOf(' -> ');
  if (arrow === -1) return null;
  return { label: unescape(inner.slice(0, arrow)).trim(), href: inner.slice(arrow + 4).trim(), ...(untracked ? { untracked } : {}) };
}

/** Whether a line opens, closes or is a block, and so cannot stand in a text as it is. */
function isBlockLine(line: string): boolean {
  return /^#{1,3}(?:\s|$)/.test(line) || /^-{3,}\s*$/.test(line) || /^>/.test(line) || /^\s*(?::::|\+\+\+\s*$)/.test(line)
    || line.startsWith('[CTA:') || line.trim() === LIST_BREAK || openFence(line) !== null || LIST_LINE.test(line)
    || conditionLine(line) !== null || readImage(line) !== null;
}

const isEscapable = (line: string): boolean => {
  const bare = line.replace(/^\\+/, '');
  return bare.trim() === '' || isBlockLine(bare);
};
const escapeLines = (text: string): string => text.split('\n').map((line) => (isEscapable(line) ? `\\${line}` : line)).join('\n');
const unescapeLine = (line: string): string => (line.startsWith('\\') && isEscapable(line) ? line.slice(1) : line);

// --- Writing ------------------------------------------------------------------------------

/** An address between parentheses, wrapped in `<…>` when it would not be read back as it is. */
function writeTarget(address: string): string {
  const target = readTarget(`${address})`, 0);
  return target?.address === address && target.end === address.length + 1 ? address : `<${address.replace(/[\\>]/g, '\\$&')}>`;
}

const writeImage = (image: { src: string; alt: string }): string => `![${image.alt.replace(/[\\\]]/g, '\\$&')}](${writeTarget(image.src)})`;
const writeButton = (button: Button): string =>
  `[CTA: ${button.label.replace(/\\/g, '\\\\').replace(/->/g, '-\\>')} -> ${button.href}]${button.untracked ? UNTRACKED : ''}`;

function writeList(list: { ordered: boolean; items: ReadonlyArray<ListItem | string> }, indent = ''): string {
  return list.items.map((item, index) => {
    const bullet = list.ordered ? `${index + 1}.` : '-';
    const { text, items } = typeof item === 'string' ? { text: item, items: undefined } : item;
    const line = `${indent}${bullet}${text === '' ? '' : ` ${text}`}`;
    return items ? `${line}\n${writeList(items, `${indent}${' '.repeat(bullet.length + 1)}`)}` : line;
  }).join('\n');
}

/** Raw content that ends at a line `:::`, a line of which is escaped as a text's is. */
const writeRaw = (text: string): string => text.split('\n').map((line) => (/^\\*\s*:::\s*$/.test(line) ? `\\${line}` : line)).join('\n');

const fenced = (name: string, inner: string): string => `:::${name}\n${inner === '' ? '' : `${inner}\n`}:::`;

function writeBlock(block: Block): string {
  switch (block.type) {
    case 'heading': return `${'#'.repeat(block.level)}${block.text === '' ? '' : ` ${block.text}`}`;
    case 'text': return escapeLines(block.text);
    case 'image': return block.href === undefined ? writeImage(block) : `[${writeImage(block)}](${writeTarget(block.href)})${block.untracked ? UNTRACKED : ''}`;
    case 'button': return writeButton(block);
    case 'columns': return fenced('columns', [blocksToMarkdown(block.left), '+++', blocksToMarkdown(block.right)].filter(Boolean).join('\n'));
    case 'callout': return fenced('callout', blocksToMarkdown(block.blocks));
    case 'list': return writeList(block);
    case 'quote': return block.text.split('\n').map((line) => (line === '' ? '>' : `> ${line}`)).join('\n');
    case 'code': {
      const longest = (block.code.match(/^`{3,}/gm) ?? []).reduce((most, run) => Math.max(most, run.length), 2);
      const fence = '`'.repeat(longest + 1);
      return `${fence}${block.language ?? ''}\n${block.code === '' ? '' : `${block.code}\n`}${fence}`;
    }
    case 'divider': return '---';
    case 'spacer': return `:::spacer ${block.height}`;
    case 'hero': return fenced('hero', [
      block.image && writeImage(block.image),
      block.title && `# ${block.title}`,
      block.text && escapeLines(block.text),
      block.button && writeButton(block.button),
    ].filter(Boolean).join('\n\n'));
    case 'condition': return [
      ...block.branches.map((branch, index) => [`{% ${index === 0 ? 'if' : 'elif'} ${branch.if} %}`, blocksToMarkdown(branch.blocks)]).flat(),
      ...(block.else ? ['{% else %}', blocksToMarkdown(block.else)] : []),
      '{% endif %}',
    ].filter(Boolean).join('\n');
    case 'html': return fenced('html', writeRaw(block.html));
    case 'broken': return block.markdown;
  }
}

export function blocksToMarkdown(blocks: readonly Block[]): string {
  let out = '';
  blocks.forEach((block, index) => {
    const before = blocks[index - 1];
    if (index > 0) out += before!.type === 'list' && block.type === 'list' && before!.ordered === block.ordered ? `\n\n${LIST_BREAK}\n\n` : '\n\n';
    out += writeBlock(block);
  });
  return out;
}

// --- Reading ------------------------------------------------------------------------------

type Container = { name: 'columns' | 'callout' | 'hero' | 'condition'; open: number; close: number; splits: number[] };
interface Structure {
  /** Containers by the line that opens them. */
  containers: Map<number, Container>;
  /** The last line of a block copied as it is, by its first: code and HTML. */
  raw: Map<number, number>;
  broken: Map<number, ContentProblem>;
}

/**
 * Pairs every fence and condition with what closes it, in one pass, before anything is built: a body
 * of nothing but opened fences then costs its length and no more.
 */
function structure(lines: readonly string[]): Structure {
  const containers = new Map<number, Container>();
  const raw = new Map<number, number>();
  const broken = new Map<number, ContentProblem>();
  const refuse = (line: number, code: ContentProblem['code'], message: string) => broken.set(line, { code, path: 'markdown', line: line + 1, column: 1, message });
  /** For each line, the next one that is `:::`. */
  const nextClose = new Array<number>(lines.length + 1).fill(-1);
  for (let at = lines.length - 1; at >= 0; at -= 1) nextClose[at] = /^\s*:::\s*$/.test(lines[at]!) ? at : nextClose[at + 1]!;
  /** The fewest backticks that nothing closes from here on: no longer fence is looked for again. */
  let unclosed = Infinity;

  const open: Container[] = [];
  const count = { fence: 0, condition: 0 };
  const kind = (container: Container) => (container.name === 'condition' ? 'condition' as const : 'fence' as const);
  const neverClosed = (container: Container) => (container.name === 'condition'
    ? refuse(container.open, 'condition_unclosed', 'This condition is never closed. Add {% endif %} on a line of its own.')
    : refuse(container.open, 'unknown_block', `This ${container.name} block is never closed. End it with a line :::.`));
  /** The nearest open container of a kind; what was opened inside it and never closed is broken. */
  const reach = (wanted: 'fence' | 'condition'): Container | null => {
    if (count[wanted] === 0) return null;
    while (kind(open.at(-1)!) !== wanted) {
      const inner = open.pop()!;
      count[kind(inner)] -= 1;
      neverClosed(inner);
      for (const split of inner.splits) refuse(split, 'unknown_block', 'This line belongs to a block that never closes.');
    }
    return open.at(-1)!;
  };
  const push = (name: Container['name'], line: number) => {
    if (open.length >= CONTENT_LIMITS.blockDepth - 1) return void refuse(line, 'nesting_too_deep', `Blocks nest at most ${CONTENT_LIMITS.blockDepth} deep.`);
    const container = { name, open: line, close: -1, splits: [] };
    open.push(container);
    count[kind(container)] += 1;
  };
  const close = (container: Container, line: number) => {
    open.pop();
    count[kind(container)] -= 1;
    container.close = line;
    containers.set(container.open, container);
  };

  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    const fence = openFence(line);
    if (fence) {
      let end = fence.ticks.length < unclosed ? at + 1 : lines.length;
      while (end < lines.length && !(lines[end]!.startsWith(fence.ticks) && /^`+\s*$/.test(lines[end]!))) end += 1;
      if (end === lines.length) {
        unclosed = Math.min(unclosed, fence.ticks.length);
        refuse(at, 'unknown_block', 'This code never closes. End it with a line ```.');
      }
      else { raw.set(at, end); at = end; }
      continue;
    }
    const condition = conditionLine(line);
    if (condition) {
      if (condition.word === 'if') { push('condition', at); continue; }
      const top = reach('condition');
      if (!top) refuse(at, 'condition_unexpected', `This ${condition.word} has no {% if … %} before it.`);
      else if (condition.word === 'endif') close(top, at);
      else if (top.splits.length > 0 && conditionLine(lines[top.splits.at(-1)!]!)!.word === 'else') refuse(at, 'condition_unexpected', 'Nothing but endif can follow else.');
      else top.splits.push(at);
      continue;
    }
    const name = /^\s*:::(.*)$/.exec(line)?.[1]?.trim();
    if (name !== undefined) {
      if (name === '') {
        const top = reach('fence');
        if (top) close(top, at);
        else refuse(at, 'unknown_block', 'This ::: closes nothing.');
      } else if (name === 'columns' || name === 'callout' || name === 'hero') push(name, at);
      else if (name === 'html') {
        const end = nextClose[at + 1]!;
        if (end === -1) refuse(at, 'unknown_block', 'This html block never closes. End it with a line :::.');
        else { raw.set(at, end); at = end; }
      } else if (!/^spacer(?:\s+\d{1,4})?$/.test(name)) refuse(at, 'unknown_block', `:::${name} is not a block. The blocks are columns, callout, hero, spacer and html.`);
    } else if (/^\s*\+\+\+\s*$/.test(line)) {
      const top = open.findLast((one) => one.name !== 'condition');
      if (top?.name === 'columns' && top.splits.length === 0) reach('fence')!.splits.push(at);
      else refuse(at, 'unknown_block', '+++ separates the two parts of a :::columns block, once.');
    } else if (line.startsWith('[CTA:') && !readButton(line)) refuse(at, 'unknown_block', 'A button is written [CTA: Label -> address].');
  }
  for (const container of open) {
    neverClosed(container);
    for (const split of container.splits) refuse(split, 'unknown_block', 'This line belongs to a block that never closes.');
  }
  return { containers, raw, broken };
}

/** Reads Markdown into blocks. A line that is no block is kept as `broken`, and reported with its place. */
export function markdownToBlocks(markdown: string): { blocks: Block[]; problems: ContentProblem[] } {
  const lines = normalizeLines(markdown).split('\n');
  const { containers, raw, broken } = structure(lines);
  const problems = [...broken.values()];

  const readList = (from: number, to: number): { block: Block; next: number } => {
    const [, indent, number] = LIST_LINE.exec(lines[from]!)!;
    const ordered = number !== undefined;
    const items: ListItem[] = [];
    let at = from;
    while (at < to) {
      let line = at;
      while (line < to && lines[line]!.trim() === '') line += 1;
      const match = line < to && !/^-{3,}\s*$/.test(lines[line]!) ? LIST_LINE.exec(lines[line]!) : null;
      if (!match) break;
      const text = (match[3] ?? '').trim();
      if (match[1]!.replace(/\t/g, '  ').length >= indent!.replace(/\t/g, '  ').length + 2 && items.length > 0) {
        const parent = items.at(-1)!;
        parent.items ??= { ordered: match[2] !== undefined, items: [] };
        parent.items.items.push(text);
      } else if ((match[2] !== undefined) === ordered) items.push({ text });
      else break;
      at = line + 1;
    }
    return { block: { type: 'list', ordered, items }, next: at };
  };

  const readHero = (inner: Block[]): Block | null => {
    const order = ['image', 'heading', 'text', 'button'];
    const hero: Extract<Block, { type: 'hero' }> = { type: 'hero', title: '', text: '' };
    let last = -1;
    for (const block of inner) {
      const rank = order.indexOf(block.type);
      if (rank === -1 || rank < last || (rank === last && block.type !== 'text')) return null;
      if (block.type === 'image') {
        if (block.href !== undefined) return null;
        hero.image = { src: block.src, alt: block.alt };
      } else if (block.type === 'heading') hero.title = block.text;
      else if (block.type === 'text') hero.text = last === rank ? `${hero.text}\n\n${block.text}` : block.text;
      else if (block.type === 'button') { const { type: _, ...button } = block; hero.button = button; }
      last = rank;
    }
    return hero;
  };

  const read = (from: number, to: number): Block[] => {
    const blocks: Block[] = [];
    let at = from;
    while (at < to) {
      const line = lines[at]!;
      if (line.trim() === '' || line.trim() === LIST_BREAK) { at += 1; continue; }
      if (broken.has(at)) {
        blocks.push({ type: 'broken', markdown: line.trim() });
        at += 1;
        continue;
      }
      const end = raw.get(at);
      if (end !== undefined) {
        const inside = lines.slice(at + 1, end);
        const language = openFence(line)?.language;
        blocks.push(language === undefined
          ? { type: 'html', html: inside.map((one) => (/^\\+\s*:::\s*$/.test(one) ? one.slice(1) : one)).join('\n') }
          : { type: 'code', code: inside.join('\n'), ...(language ? { language } : {}) });
        at = end + 1;
        continue;
      }
      const container = containers.get(at);
      if (container) {
        const bounds = [at, ...container.splits, container.close];
        const parts = bounds.slice(0, -1).map((start, index) => read(start + 1, bounds[index + 1]!));
        if (container.name === 'columns') blocks.push({ type: 'columns', left: parts[0]!, right: parts[1] ?? [] });
        else if (container.name === 'callout') blocks.push({ type: 'callout', blocks: parts[0]! });
        else if (container.name === 'condition') {
          const heads = bounds.slice(0, -1).map((start) => conditionLine(lines[start]!)!);
          blocks.push({
            type: 'condition',
            branches: heads.flatMap((head, index) => (head.word === 'else' ? [] : [{ if: head.test, blocks: parts[index]! }])),
            ...(heads.at(-1)!.word === 'else' ? { else: parts.at(-1)! } : {}),
          });
        } else {
          const hero = readHero(parts[0]!);
          if (hero) blocks.push(hero);
          else {
            problems.push({ code: 'unknown_block', path: 'markdown', line: at + 1, column: 1, message: 'A hero holds, in this order and each at most once, an image, a heading, text and a button.' });
            blocks.push({ type: 'broken', markdown: ':::hero' });
            for (const block of parts[0]!) blocks.push(block);
            blocks.push({ type: 'broken', markdown: ':::' });
          }
        }
        at = container.close + 1;
        continue;
      }
      const heading = /^(#{1,3})(?:\s+(.*))?$/.exec(line);
      const image = readImage(line);
      const spacer = /^\s*:::spacer(?:\s+(\d+))?/.exec(line);
      if (heading) blocks.push({ type: 'heading', level: heading[1]!.length as 1, text: (heading[2] ?? '').trim() });
      else if (/^-{3,}\s*$/.test(line)) blocks.push({ type: 'divider' });
      else if (spacer) blocks.push({ type: 'spacer', height: Math.min(200, Math.max(4, Number(spacer[1] ?? 24))) });
      else if (image) blocks.push(image);
      else if (line.startsWith('[CTA:')) blocks.push({ type: 'button', ...readButton(line)! });
      else if (line.startsWith('>')) {
        const quote: string[] = [];
        while (at < to && lines[at]!.startsWith('>')) quote.push(lines[at++]!.replace(/^> ?/, ''));
        blocks.push({ type: 'quote', text: quote.join('\n') });
        continue;
      } else if (LIST_LINE.test(line)) {
        const list = readList(at, to);
        blocks.push(list.block);
        at = list.next;
        continue;
      } else {
        const text: string[] = [];
        while (at < to && lines[at]!.trim() !== '' && !isBlockLine(lines[at]!)) text.push(unescapeLine(lines[at++]!));
        blocks.push({ type: 'text', text: text.join('\n') });
        continue;
      }
      at += 1;
    }
    return blocks;
  };
  return { blocks: read(0, lines.length), problems };
}
