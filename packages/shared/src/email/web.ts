import { Tokenizer, type Token } from 'parse5';
import { RAW_TEXT, VOID } from './html.js';
import { escapeHtml } from './links.js';

/**
 * A rendered message as a page for anybody (EM-468, EM-469). What is taken out or kept is found by the tokenizer of parse5, as
 * browsers find it: an anchor in an attribute, a title, a style or a comment is only characters. One pass, so that the time is that of the length.
 */

/** Where a link of one recipient's stood: a noncharacter, taken away before anything is shown. */
export const OWN_LINK = '\uFDD0';

type Handlers = Partial<Record<'onStartTag' | 'onEndTag', (token: Token.TagToken) => void>> & { onText?: (chars: string) => void };

function tokens(html: string, { onStartTag, onEndTag, onText }: Handlers): void {
  const tokenizer: Tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, {
    onStartTag(token) {
      const raw = RAW_TEXT[token.tagName];
      if (raw !== undefined) tokenizer.state = raw;
      onStartTag?.(token);
    },
    onEndTag: (token) => onEndTag?.(token),
    onCharacter: ({ chars }) => onText?.(chars),
    onWhitespaceCharacter: ({ chars }) => onText?.(chars),
    onNullCharacter() {}, onComment() {}, onDoctype() {}, onEof() {},
  });
  tokenizer.write(html, true);
}

/**
 * Takes out each `<a>` whose address was a recipient's own, with its label, which says to do what nobody else can. The pictures in it stay: they are of
 * the message. One that never closes loses its address alone. Everything else stays as it was written.
 */
export function withoutOwnLinks(html: string): string {
  if (!html.includes(OWN_LINK)) return html;
  let out = '';
  let at = 0;
  let link: { start: number; pictures: string } | null = null;
  tokens(html, {
    onStartTag({ tagName, attrs, location }) {
      const { startOffset, endOffset } = location!;
      if (tagName === 'a') link = attrs.some(({ name }) => name.includes(OWN_LINK)) ? { start: startOffset, pictures: '' } : null;
      else if (tagName === 'img' && link) link.pictures += html.slice(startOffset, endOffset);
    },
    onEndTag({ tagName, location }) {
      if (tagName !== 'a' || !link) return;
      out += html.slice(at, link.start) + link.pictures;
      at = location!.endOffset;
      link = null;
    },
  });
  return out + html.slice(at);
}

// --- An article --------------------------------------------------------------------

/** Of a document of the team's own, what an article is made of. Its layout, its styles and its identifiers would be those of the page. */
const KEPT = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'del', 'div', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins',
  'li', 'ol', 'p', 'pre', 's', 'small', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
]);
const ATTRIBUTES: Record<string, readonly string[]> = { a: ['href'], img: ['src', 'alt', 'width', 'height'], ol: ['start'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'] };
const EVERYWHERE = ['lang', 'dir'];
const HIDDEN = new Set(['head', 'style', 'title']);
/** One of these ends the one before it, without a tag that says so. */
const ENDS_ITSELF = new Set(['p', 'li', 'td', 'th', 'tr']);
const INLINE = new Set(['a', 'abbr', 'b', 'code', 'del', 'em', 'i', 'ins', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u']);
const DEEPEST = 100;
/** Under this many characters, a card in the middle would stand on one at the end. */
const LONG_ENOUGH = 700;

export interface ArticleHtml {
  html: string;
  /** Where a card may stand in it, between two of its blocks (EM-468); null when it is short, or one block. */
  middle: number | null;
  /** Its words, on one line. */
  text: string;
}

/**
 * A fragment that stands in a page of Inlet's or in a feed, under a title of its own, so its first headings are second ones. `ours`: compiled from blocks, whose styles are
 * Inlet's or were checked. A picture of one pixel is left out: it is there to be counted, by somebody else.
 */
export function articleOf(html: string, ours: boolean): ArticleHtml {
  const open: string[] = [];
  const count = new Map<string, number>();
  const breaks: { at: number; read: number; section: boolean }[] = [];
  let out = '';
  let text = '';
  let read = 0;
  let hidden: { name: string; open: number } | null = null;

  const named = (name: string): string => (name === 'h1' ? 'h2' : name);
  const shut = (): string => {
    const name = open.pop()!;
    count.set(name, count.get(name)! - 1);
    out += `</${named(name)}>`;
    if (!INLINE.has(name)) text += ' ';
    return name;
  };
  const between = (name: string): void => {
    if (open.length === 0 && !/^h[1-6]$/.test(name)) breaks.push({ at: out.length, read, section: false });
  };

  tokens(html, {
    onStartTag({ tagName: name, attrs, location }) {
      const value = (of: string) => attrs.find((one) => one.name === of)?.value;
      if (hidden && name === 'body') hidden = null;
      if (hidden) {
        if (hidden.name === name) hidden.open += 1;
        return;
      }
      const isVoid = VOID.has(name);
      if (HIDDEN.has(name) || /display\s*:\s*none/i.test(value('style') ?? '')) {
        if (!isVoid) hidden = { name, open: 1 };
        return;
      }
      if (!ours && !KEPT.has(name)) return;
      if (name === 'img' && [value('width'), value('height')].some((side) => /^\s*[01](?:px)?\s*$/.test(side ?? ''))) return;
      if (ENDS_ITSELF.has(name) && open.at(-1) === name) between(shut());
      if (!isVoid && open.length >= DEEPEST) return;
      const last = breaks.at(-1);
      if (last && open.length === 0 && /^h[1-6]$/.test(name)) last.section = true;
      // As it was written: what `<h1` begins with is its name.
      if (ours) out += `<${named(name)}${html.slice(location!.startOffset + 1 + name.length, location!.endOffset)}`;
      else {
        const said = attrs.filter((one) => (ATTRIBUTES[name]?.includes(one.name) || EVERYWHERE.includes(one.name)) && (one.name !== 'href' || /^(?:https?|mailto|tel):/i.test(one.value)) && (one.name !== 'src' || /^https?:/i.test(one.value)));
        out += `<${named(name)}${said.map((one) => ` ${one.name}="${escapeHtml(one.value)}"`).join('')}>`;
      }
      if (isVoid) return between(name);
      open.push(name);
      count.set(name, (count.get(name) ?? 0) + 1);
    },
    onEndTag({ tagName: name }) {
      if (hidden) {
        if (hidden.name === name && (hidden.open -= 1) === 0) hidden = null;
        return;
      }
      if (!count.get(name)) return;
      while (shut() !== name);
      between(name);
    },
    onText(chars) {
      if (hidden) return;
      out += escapeHtml(chars);
      text += chars;
      read += chars.trim().length;
    },
  });
  while (open.length > 0) shut();

  const far = ({ read: before }: { read: number }): number => Math.abs(before / read - 0.5);
  // Where a section begins, rather than between a paragraph and the list it announces.
  const best = read < LONG_ENOUGH ? undefined : breaks.filter((one) => far(one) <= 0.25).sort((a, b) => Number(b.section) - Number(a.section) || far(a) - far(b))[0];
  return { html: out, middle: best?.at ?? null, text: text.replace(/\s+/g, ' ').trim() };
}
