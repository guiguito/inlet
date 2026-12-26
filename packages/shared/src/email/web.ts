import { Tokenizer, type Token } from 'parse5';
import { RAW_TEXT, VOID } from './html.js';
import { escapeHtml } from './links.js';

/**
 * A rendered message as a page for anybody (EM-468, EM-469). What is taken out or kept is found by the tokenizer of parse5, as
 * browsers find it: an anchor in an attribute, a title, a style or a comment is only characters. One pass, so that the time is that of the length.
 */

/** Where a link of one recipient's stood: a noncharacter, taken away before anything is shown. */
export const OWN_LINK = '\uFDD0';

type Handlers = Partial<Record<'onStartTag' | 'onEndTag', (token: Token.TagToken) => void>> & { onText?: (chars: string) => void; onDoctype?: (token: Token.DoctypeToken) => void };

function tokens(html: string, { onStartTag, onEndTag, onText, onDoctype }: Handlers): void {
  const tokenizer: Tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, {
    onStartTag(token) {
      const raw = RAW_TEXT[token.tagName];
      if (raw !== undefined) tokenizer.state = raw;
      onStartTag?.(token);
    },
    onEndTag: (token) => onEndTag?.(token),
    onCharacter: ({ chars }) => onText?.(chars),
    onWhitespaceCharacter: ({ chars }) => onText?.(chars),
    onNullCharacter() {}, onComment() {}, onDoctype: (token) => onDoctype?.(token), onEof() {},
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
const INLINE = new Set(['a', 'abbr', 'b', 'code', 'del', 'em', 'i', 'ins', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u']);
/** A picture of one pixel, by its attributes or by its style. */
const ONE_PIXEL = /^\s*[01](?:px)?\s*$/;
const STYLED_PIXEL = /(?:^|;)\s*(?:max-)?(?:width|height)\s*:\s*(?:0|[01]?(?:\.\d+)?(?:px|pt))\s*(?:!\s*important\s*)?(?:;|$)|(?:^|;)\s*(?:max-)?(?:width|height)\s*:\s*1\.0+px/i;

// Where an element ends without a tag that says so, as HTML has it. What is hidden ends there, or the rest of the article would go with it, and nowhere earlier, or it would show.
const names = (list: string): Set<string> => new Set(list.split(' '));
/** Begins outside of a paragraph, and so ends the one that is open. A table does too, but not in a document without a doctype. */
const ENDS_P = names('address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li dd dt main menu nav ol p pre search section summary table ul');
/** An end tag of something else does not end one of these. */
const BLOCKS = new Set([...ENDS_P, ...names('body caption colgroup head html tbody td tfoot th thead tr')]);
/** Nothing in one of these ends what is around it, but a part of the table. */
const WALLS = names('table td th caption');
const SECTIONS = 'tbody thead tfoot';
/** What each part of a table stands in: what else is open there, wherever it was opened, ends before it. */
const STANDS_IN: Record<string, Set<string>> = {
  td: names(`table ${SECTIONS} tr`), th: names(`table ${SECTIONS} tr`), tr: names(`table ${SECTIONS}`), tbody: names('table'), thead: names('table'), tfoot: names('table'), caption: names('table'), colgroup: names('table'), col: names('table colgroup'),
};
const IN_HEAD = names('base link meta noscript script style template title');
/** These go on after the block they stand in has ended, until a tag ends them or the cell does. */
const GOES_ON = names('a b big code em font i nobr s small strike strong tt u');
const HEADING = /^h[1-6]$/;
/** As browsers do. Beyond, whatever is written is left out: nobody writes so, and what is hidden could not be told. */
const DEEPEST = 512;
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
  /** `out`: its start tag was written. `over`: its end tag came, and something it does not end is still open in it. */
  const open: { id: number; name: string; hidden: boolean; out: boolean; over: boolean }[] = [];
  const count = new Map<string, number>();
  const breaks: { at: number; read: number; section: boolean }[] = [];
  /** Bold words and links whose block ended before they did, in the order they began: hidden or not, since an end tag is that of the last one. `cells`, `walls`: how many were open there. */
  let goingOn: { id: number; name: string; hidden: boolean; cells: number; walls: number }[] = [];
  let out = '';
  let text = '';
  let read = 0;
  let [hiding, written, cells, walls, last] = [0, 0, 0, 0, 0];
  let quirks = true;
  let tooDeep = false;

  const named = (name: string): string => (name === 'h1' ? 'h2' : name);
  const isHidden = (): boolean => tooDeep || hiding > 0 || goingOn.some((one) => one.hidden);
  const between = (name: string): void => {
    if (written === 0 && !HEADING.test(name)) breaks.push({ at: out.length, read, section: false });
  };
  /** Ends the innermost element, `itself` when a tag of its own says so. */
  const shut = (itself: boolean): void => {
    const { id, name, hidden, out: wrote, over } = open.pop()!;
    count.set(name, count.get(name)! - 1);
    if (!itself && !over && GOES_ON.has(name)) {
      // Of those that nothing hidden came before, one of a name is as good as many.
      if (!isHidden()) goingOn = goingOn.filter((one) => one.name !== name || one.cells !== cells);
      goingOn.push({ id, name, hidden, cells, walls });
      if (goingOn.length > DEEPEST) tooDeep = true;
    }
    if (hidden) hiding -= 1;
    if (name === 'td' || name === 'th' || name === 'caption') {
      goingOn = goingOn.filter((one) => one.cells < cells);
      cells -= 1;
    }
    if (WALLS.has(name)) {
      walls -= 1;
      for (const one of goingOn) one.walls = Math.min(one.walls, walls);
    }
    if (!INLINE.has(name)) text += ' ';
    if (!wrote) return;
    written -= 1;
    out += `</${named(name)}>`;
    between(name);
  };
  const shutTo = (at: number, itself: boolean): void => {
    while (open.length > at) shut(itself && open.length === at + 1);
  };
  /** The innermost one of these, unless a wall stands before it. */
  const find = (is: (name: string) => boolean, walls: ReadonlySet<string>): number => {
    for (let at = open.length - 1; at >= 0; at -= 1) {
      if (is(open[at]!.name) && !open[at]!.over) return at;
      if (walls.has(open[at]!.name)) return -1;
    }
    return -1;
  };

  const begin = (name: string, hides = false, said = false): void => {
    open.push({ id: (last += 1), name, hidden: hides, out: said, over: false });
    count.set(name, (count.get(name) ?? 0) + 1);
    if (hides) hiding += 1;
    if (said) written += 1;
    if (name === 'td' || name === 'th' || name === 'caption') cells += 1;
    if (WALLS.has(name)) walls += 1;
  };

  /** What begins ends what cannot hold it. */
  const makeRoom = (name: string): void => {
    if (open.at(-1)?.name === 'head' && !IN_HEAD.has(name)) shut(true);
    if (open.at(-1)?.name === 'colgroup' && name !== 'col') shut(true);
    if (name === 'a') end('a');
    if (name === 'li' || name === 'dd' || name === 'dt') {
      const same = (one: string): boolean => (name === 'li' ? one === 'li' : one === 'dd' || one === 'dt');
      for (let at = open.length - 1; at >= 0; at -= 1) {
        const one = open[at]!.name;
        if (same(one)) shutTo(at, true);
        if (same(one) || (BLOCKS.has(one) && one !== 'address' && one !== 'div' && one !== 'p')) break;
      }
    }
    if (ENDS_P.has(name) && count.get('p') && !(name === 'table' && quirks)) {
      const at = find((one) => one === 'p', WALLS);
      if (at !== -1) shutTo(at, true);
    }
    // Nor does it when a word goes on in the heading that is open.
    if (HEADING.test(name) && HEADING.test(open.at(-1)?.name ?? '') && goingOn.length === 0) shut(true);
    if (name === 'table') {
      const at = open.findLastIndex((one) => WALLS.has(one.name));
      if (open[at]?.name === 'table') shutTo(at, true);
    }
    const inside = STANDS_IN[name];
    if (!inside) return;
    shutTo(open.findLastIndex((one) => inside.has(one.name)) + 1, false);
    // The parts between, which are there though nobody wrote them.
    if ((name === 'tr' || name === 'td' || name === 'th') && open.at(-1)?.name === 'table') begin('tbody');
    if ((name === 'td' || name === 'th') && open.at(-1)?.name !== 'tr') begin('tr');
  };

  const end = (name: string): void => {
    // What stands after them belongs to the body all the same.
    if (name === 'body' || name === 'html') return;
    const part = name === 'table' || STANDS_IN[name] !== undefined;
    const at = !count.get(name) && !HEADING.test(name) ? -1 : find((one) => one === name || (HEADING.test(name) && HEADING.test(one)), part ? new Set(['table']) : name === 'li' ? new Set([...WALLS, 'ul', 'ol']) : WALLS);
    const on = goingOn.reduce((found, one, index) => (one.name === name && (found === -1 || one.id > goingOn[found]!.id) ? index : found), -1);
    if (on !== -1 && (at === -1 || goingOn[on]!.id > open[at]!.id)) {
      // Not from inside a table that began since.
      if (goingOn[on]!.walls >= walls) goingOn.splice(on, 1);
      return;
    }
    if (at === -1) return;
    const blocks = BLOCKS.has(name) ? 0 : open.slice(at + 1).filter((one) => BLOCKS.has(one.name)).length;
    if (blocks > 0) {
      // A bold word or a link ends, and the blocks that began in it do not, unless they are eight: browsers give up there. Nothing else ends across a block.
      if (!GOES_ON.has(name) || blocks >= 8) return;
      for (let index = open.length - 1; index >= at; index -= 1) {
        const one = open[index]!;
        if (one.out) {
          out += `</${named(one.name)}>`;
          written -= 1;
          one.out = false;
        }
      }
      const one = open[at]!;
      if (one.hidden) hiding -= 1;
      Object.assign(one, { hidden: false, over: true });
      return;
    }
    shutTo(at, true);
  };

  tokens(html, {
    onDoctype({ name, publicId, systemId }) {
      quirks = name !== 'html' || (publicId !== null && !(systemId !== null && /^-\/\/W3C\/\/DTD (?:XHTML 1\.|HTML 4\.01)/i.test(publicId)));
    },
    onStartTag({ tagName: name, attrs, location }) {
      const value = (of: string) => attrs.find((one) => one.name === of)?.value;
      const style = value('style') ?? '';
      // Outside of a table, a part of one is nothing.
      if (STANDS_IN[name] && !count.get('table')) return;
      makeRoom(name);
      const isVoid = VOID.has(name);
      const hides = HIDDEN.has(name) || /display\s*:\s*none/i.test(style) || value('hidden') !== undefined;
      const said = !hides && !isHidden() && (ours || KEPT.has(name)) && !(name === 'img' && (ONE_PIXEL.test(value('width') ?? '') || ONE_PIXEL.test(value('height') ?? '') || STYLED_PIXEL.test(style)));
      if (!isVoid && open.length >= DEEPEST) tooDeep = true;
      if (tooDeep) return;
      if (said) {
        const before = breaks.at(-1);
        if (before && written === 0 && HEADING.test(name)) before.section = true;
        // As it was written: what `<h1` begins with is its name.
        if (ours) out += `<${named(name)}${html.slice(location!.startOffset + 1 + name.length, location!.endOffset)}`;
        else {
          const kept = attrs.filter((one) => (ATTRIBUTES[name]?.includes(one.name) || EVERYWHERE.includes(one.name)) && (one.name !== 'href' || /^(?:https?|mailto|tel):/i.test(one.value)) && (one.name !== 'src' || /^https?:/i.test(one.value)));
          out += `<${named(name)}${kept.map((one) => ` ${one.name}="${escapeHtml(one.value)}"`).join('')}>`;
        }
      }
      if (isVoid) {
        if (said) between(name);
        return;
      }
      begin(name, hides, said);
    },
    onEndTag: ({ tagName }) => end(tagName),
    onText(chars) {
      if (isHidden()) return;
      out += escapeHtml(chars);
      text += chars;
      read += chars.trim().length;
    },
  });
  shutTo(0, true);

  const far = ({ read: before }: { read: number }): number => Math.abs(before / read - 0.5);
  // Where a section begins, rather than between a paragraph and the list it announces.
  const best = read < LONG_ENOUGH ? undefined : breaks.filter((one) => far(one) <= 0.25).sort((a, b) => Number(b.section) - Number(a.section) || far(a) - far(b))[0];
  return { html: out, middle: best?.at ?? null, text: text.replace(/\s+/g, ' ').trim() };
}
