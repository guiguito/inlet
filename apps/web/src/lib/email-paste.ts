import { blocksToMarkdown, type Block } from '@inlet/shared/email';

/**
 * What Google Docs, Word and web pages put on the clipboard, as blocks (EM-406). Words, headings, lists, links and marks
 * come along; looks do not. Pure but for `DOMParser`, whose document is inert: nothing in it runs or is loaded.
 */

type Run = { text: string; href: string | null; bold: boolean; strike: boolean; italic: boolean; code: boolean };
type Look = Omit<Run, 'text'>;
const PLAIN: Look = { href: null, bold: false, strike: false, italic: false, code: false };

/** Between `<` and `>` when it holds what would end it (Appendix A). */
export const linkTarget = (address: string): string => (/[\s()<>]/.test(address) ? `<${address.replace(/[\\>]/g, '\\$&')}>` : address);
/** Characters that would be read as a mark. Tags and conditions stay: whoever wrote `{{first_name}}` elsewhere meant it. */
const escaped = (text: string, inLink: boolean): string => text.replace(inLink ? /[\\`[\]]|(?<!\s)\*|\*(?!\s)|~(?=~)/g : /\\(?=[!-/:-@[-`{-~])|`|(?<!\s)\*|\*(?!\s)|~(?=~)|(?<=\])\(/g, '\\$&');

/** The marks around the words and never around the spaces beside them, where they would not be read as marks. */
function around(inner: string, before: string, after: string): string {
  const words = inner.trim();
  if (words === '') return inner;
  const start = inner.indexOf(words);
  return `${inner.slice(0, start)}${before}${words}${after}${inner.slice(start + words.length)}`;
}
const NESTED: ((look: Look) => string | boolean | null)[] = [(look) => look.href, (look) => look.bold, (look) => look.strike, (look) => look.italic];
/** From the outermost: a link, bold, struck through, italic, then code. What two neighbours share is written once. */
function written(runs: Run[], depth = 0): string {
  const of = NESTED[depth];
  if (!of) return runs.map(({ text, code, href }) => (code && text.trim() !== '' && !text.includes('`') ? around(text, '`', '`') : escaped(text, href !== null))).join('');
  let out = '';
  for (let at = 0; at < runs.length; ) {
    let end = at;
    while (end < runs.length && of(runs[end]!) === of(runs[at]!)) end += 1;
    const [value, inner] = [of(runs[at]!), written(runs.slice(at, end), depth + 1)];
    out += !value ? inner : depth === 0 ? around(inner, '[', `](${linkTarget(value as string)})`) : around(inner, ['**', '~~', '*'][depth - 1]!, ['**', '~~', '*'][depth - 1]!);
    at = end;
  }
  return out;
}
const markdownOf = (runs: Run[]): string => written(runs).replace(/[ \t]{2,}/g, ' ').replace(/ *\n */g, '\n').trim();

const HEADING = /^H([1-6])$/;
const BLOCK = 'address, article, aside, blockquote, center, dd, div, dl, dt, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, ul';
/** Without one of these there is nothing but looks, as when code is copied from an editor: its plain text says more. */
const WORTH = 'a[href], b, blockquote, del, em, h1, h2, h3, h4, h5, h6, hr, i, img, li, p, pre, s, strike, strong, table';

/** Null when the plain text is as good. `lost`: the pictures that only the other program can show. */
export function htmlToBlocks(html: string): { blocks: Block[]; lost: number } | null {
  const page = new DOMParser().parseFromString(html, 'text/html');
  for (const element of page.querySelectorAll('script, style, title, noscript, template, svg, iframe, object, [hidden]')) element.remove();
  if (!page.body.querySelector(WORTH)) return null;
  const blocks: Block[] = [];
  let runs: Run[] = [];
  let lost = 0;
  type List = Extract<Block, { type: 'list' }>;

  const end = () => {
    const text = markdownOf(runs);
    if (text !== '') blocks.push({ type: 'text', text });
    runs = [];
  };
  /** The words of an element alone, as one line. */
  const line = (element: Node, look: Look): string => {
    const before = runs;
    runs = [];
    for (const child of element.childNodes) read(child, look, true);
    const text = markdownOf(runs).replace(/\s*\n\s*/g, ' ');
    runs = before;
    return text;
  };
  const list = (element: Element, look: Look): List => {
    const items: List['items'] = [];
    const add = (inner: List) => {
      const parent = items.at(-1);
      if (!parent) return void items.push(...inner.items);
      // A third level goes with the second: there is none below.
      (parent.items ??= { ordered: inner.ordered, items: [] }).items.push(...inner.items.flatMap((item) => [item.text, ...(item.items?.items ?? [])]));
    };
    for (const child of element.children) {
      if (child.matches('ul, ol')) add(list(child, look));
      else {
        const nested = [...child.querySelectorAll('ul, ol')].filter((one) => one.parentElement!.closest('ul, ol') === element);
        for (const one of nested) one.remove();
        const text = line(child, look);
        if (text !== '') items.push({ text });
        for (const one of nested) add(list(one, look));
      }
    }
    return { type: 'list', ordered: element.tagName === 'OL', items };
  };
  /** Word writes a list as paragraphs that begin with their bullet. */
  const wordItem = (element: HTMLElement, look: Look): boolean => {
    const level = /mso-list:[^;"']*\blevel(\d)/i.exec(element.getAttribute('style') ?? '')?.[1];
    if (level === undefined) return false;
    const bullet = [...element.querySelectorAll('[style]')].find((one) => /mso-list:\s*ignore/i.test(one.getAttribute('style')!));
    const ordered = /^\s*\(?[\da-z]{1,4}[.)]/i.test(bullet?.textContent ?? '');
    bullet?.remove();
    const text = line(element, look);
    if (text === '') return true;
    let last = blocks.at(-1);
    if (level !== '1' && last?.type === 'list') (last.items.at(-1)!.items ??= { ordered, items: [] }).items.push(text);
    else {
      if (last?.type !== 'list' || last.ordered !== ordered) blocks.push((last = { type: 'list', ordered, items: [] }));
      last.items.push({ text });
    }
    return true;
  };

  function read(node: Node, look: Look, inline = false): void {
    if (node.nodeType === Node.TEXT_NODE) return void runs.push({ ...look, text: (node.nodeValue ?? '').replace(/[\s\u00a0]+/g, ' ') });
    if (!(node instanceof Element)) return;
    const element = node as HTMLElement;
    const tag = element.tagName;
    const style = element.getAttribute('style') ?? '';
    if (/display:\s*none/i.test(style)) return;
    if (tag === 'BR') return void runs.push({ ...look, text: '\n' });
    if (tag === 'IMG') {
      const src = element.getAttribute('src') ?? '';
      if (Number(element.getAttribute('width') ?? 9) <= 2) return;
      // A picture of a document is on the disk of whoever copied it, or at an address that stops working within the hour.
      if (inline || !/^https?:\/\//i.test(src) || /\bgoogleusercontent\.com\//i.test(src)) return void (lost += 1);
      end();
      return void blocks.push({ type: 'image', src, alt: (element.getAttribute('alt') ?? '').trim(), ...(look.href ? { href: look.href } : {}) });
    }
    const weight = /font-weight:\s*(\w+)/i.exec(style)?.[1]?.toLowerCase();
    const slant = /font-style:\s*(\w+)/i.exec(style)?.[1]?.toLowerCase();
    const href = tag === 'A' ? (element.getAttribute('href') ?? '').trim() : '';
    const next: Look = {
      href: /^(?:https?:\/\/|mailto:|tel:)/i.test(href) ? href : look.href,
      bold: weight ? weight === 'bold' || weight === 'bolder' || Number(weight) >= 600 : look.bold || /^(?:B|STRONG)$/.test(tag),
      italic: slant ? slant === 'italic' || slant === 'oblique' : look.italic || /^(?:I|EM)$/.test(tag),
      strike: look.strike || /^(?:S|DEL|STRIKE)$/.test(tag) || /text-decoration[\w-]*:[^;]*line-through/i.test(style),
      code: look.code || /^(?:CODE|KBD|TT|SAMP)$/.test(tag),
    };
    const inside = () => element.childNodes.forEach((child) => read(child, next, inline));
    if (inline || !element.matches(BLOCK)) {
      inside();
      if (inline && element.matches(BLOCK)) runs.push({ ...PLAIN, text: ' ' });
      return;
    }
    end();
    const heading = HEADING.exec(tag);
    if (heading) {
      const text = line(element, { ...look, bold: false });
      if (text !== '') blocks.push({ type: 'heading', level: Math.min(3, Number(heading[1])) as 1, text: text.replace(/^\*\*(.*)\*\*$/, '$1') });
    } else if (tag === 'UL' || tag === 'OL') {
      const made = list(element, next);
      if (made.items.length > 0) blocks.push(made);
    } else if (tag === 'HR') blocks.push({ type: 'divider' });
    else if (tag === 'PRE') blocks.push({ type: 'code', code: (element.textContent ?? '').replace(/\n$/, '') });
    else if (tag === 'BLOCKQUOTE') {
      const inner = htmlToBlocks(`<p>${element.innerHTML}</p>`);
      lost += inner?.lost ?? 0;
      const text = (inner?.blocks ?? []).map((block) => (block.type === 'text' || block.type === 'heading' ? block.text : blocksToMarkdown([block]))).join('\n');
      if (text !== '') blocks.push({ type: 'quote', text });
    } else if (tag === 'TABLE') {
      const rows: string[] = [];
      const table = () => rows.length > 0 && blocks.push({ type: 'text', text: rows.splice(0).join('\n') });
      for (const row of (element as HTMLTableElement).rows) {
        if (row.cells.length > 1 && !row.querySelector('h1, h2, h3, ul, ol, table, pre, blockquote, img')) {
          const cells = [...row.cells].map((cell) => line(cell, next));
          if (cells.some(Boolean)) rows.push(cells.join(' | '));
        } else {
          table();
          for (const cell of row.cells) (cell.childNodes.forEach((child) => read(child, next)), end());
        }
      }
      table();
    } else if (!wordItem(element, next)) {
      inside();
      end();
    }
  }
  page.body.childNodes.forEach((child) => read(child, PLAIN));
  end();
  return blocks.length === 0 ? null : { blocks, lost };
}
