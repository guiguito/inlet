import { ErrorCodes, Tokenizer, TokenizerMode, type Token } from 'parse5';
import { assemble, type Item, type Part } from './parts.js';
import { escapeHtml, imageParts, linkParts, readAddress } from './links.js';
import { valuePart, type Compiled, type InlineContext } from './inline.js';
import { isControl, marksBetween, maskTags, placeOf, scanTags, unmask, type ControlMark, type Mark, type ProblemCode } from './tags.js';

/**
 * HTML an author wrote: the `html` format (EM-402) and the raw HTML block (EM-403).
 *
 * Nothing is repaired or cleaned. The source is read by the tokenizer of parse5, which follows the
 * WHATWG standard step by step as browsers do, and either everything in it is allowed and it is sent
 * as written, or it is refused with the place. So nothing depends on a cleaned document meaning the
 * same to the next parser. Tags are masked by as many inert characters before the parser runs, and the
 * parser says where each one stands: in text, in a quoted attribute, or where no value can be made safe.
 */

/** Scripts, forms, what embeds a document, and what changes how the rest is read. */
const REFUSED = new Set([
  'script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'noframes', 'object', 'embed', 'applet', 'noembed', 'portal',
  'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'fieldset', 'datalist', 'output', 'keygen',
  'base', 'svg', 'math', 'plaintext', 'xmp',
]);
/** What Outlook reads in a conditional comment, where nothing runs. */
const COMMENT_ALLOWED = new Set(['noscript']);
export const RAW_TEXT: Record<string, Tokenizer['state']> = {
  style: TokenizerMode.RAWTEXT, title: TokenizerMode.RCDATA, textarea: TokenizerMode.RCDATA, script: TokenizerMode.SCRIPT_DATA,
  iframe: TokenizerMode.RAWTEXT, noembed: TokenizerMode.RAWTEXT, noframes: TokenizerMode.RAWTEXT, xmp: TokenizerMode.RAWTEXT, plaintext: TokenizerMode.PLAINTEXT,
};
export const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** The safe subset of the raw HTML block. */
const BLOCK_ELEMENTS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'center', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins',
  'li', 'ol', 'p', 'pre', 's', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
]);
const BLOCK_ATTRIBUTES = new Set([
  'href', 'src', 'alt', 'title', 'style', 'width', 'height', 'align', 'valign', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan',
  'dir', 'lang', 'role', 'aria-label', 'aria-hidden', 'scope', 'start', 'type', 'target', 'rel', 'data-untracked',
]);
/** What a table's parts must stand in, or the browser moves them out of the block. */
const PARENTS: Record<string, readonly string[]> = {
  td: ['tr'], th: ['tr'], tr: ['tbody', 'thead', 'tfoot', 'table'], tbody: ['table'], thead: ['table'], tfoot: ['table'], caption: ['table'],
};
const BLOCK_PROPERTIES = /^(?:color|background-color|font(?:-(?:family|size|style|weight))?|line-height|letter-spacing|text-(?:align|decoration|transform|indent)|vertical-align|white-space|word-break|direction|display|width|height|(?:max|min)-(?:width|height)|(?:margin|padding)(?:-(?:top|right|bottom|left))?|border(?:-(?:top|right|bottom|left))?(?:-(?:color|style|width|radius|collapse|spacing))?|list-style-type|mso-[a-z-]+)$/;
/** No parenthesis but a colour's, so no `url()`, and no escape or comment that could spell one. */
const BLOCK_VALUE = /^(?:[\w\s#%.,'"!+-]|(?:rgb|rgba|hsl|hsla)\([\d\s.,%/]*\))*$/i;

const ADDRESS_ATTRIBUTES = new Set(['href', 'src', 'background', 'poster', 'cite', 'longdesc', 'action', 'formaction', 'data', 'xlink:href', 'ping']);
const LINE_ELEMENTS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'tr', 'ul', 'ol', 'blockquote', 'section', 'article', 'header', 'footer', 'main', 'hr', 'pre', 'li', 'center']);

type Edit = { start: number; end: number; items: Item[] };

export interface HtmlFindings {
  /** Images without an `alt` attribute, and how many there are. */
  images: number;
  withoutAlt: number;
  /** The height of all of them, estimated from what their attributes say. */
  height: number;
}

/** The width of a message, and the shape of an image whose size is not known: a landscape photograph. */
export const WIDTH = 600;
export const UNKNOWN_RATIO = 0.6;

export function compileHtml(source: string, path: string, context: InlineContext, mode: 'document' | 'block', depth = 0): Compiled & HtmlFindings {
  const { book } = context;
  const marks = scanTags(source, path, context.tags, book.report, { html: true, depth });
  const masked = maskTags(source, marks);
  const refuse = (code: ProblemCode, message: string, at: number) => book.report({ code, path, ...placeOf(source, at), message });
  const edits: Edit[] = [];
  /** Where each tag was met. One that is met nowhere stands in a name, a comment, a style or a broken tag. */
  const places = new Map<Mark, string>();
  const text: Item[] = [];
  /** A bare `&` is text only because of what follows it, as a bare `<` is: a value may begin with `lt;`. */
  const ampersands = (read: string, inside: readonly Mark[]): void => unmask(read, inside).forEach((piece, index, all) => {
    const next = all[index + 1];
    const bare = typeof piece === 'string' && typeof next === 'object' && /&#?\w*$/.exec(piece)?.[0];
    if (bare && masked.endsWith(bare, next.start)) edits.push({ start: next.start - bare.length, end: next.start - bare.length + 1, items: ['&amp;'] });
  });
  /** Line breaks the plain text ends with; it begins as if after a blank line. */
  let ending = 2;
  const found = { images: 0, withoutAlt: 0, height: 0 };

  const read = (from: number, to: number, comment: boolean): void => {
    /** What the text being read belongs to. A title's is its own, since markup in it is only characters. */
    let area = comment ? `comment ${from}` : 'text';
    const outside = area;
    const stack: string[] = [];
    /** Below this many elements, an end tag would leave the branch of the condition it stands in. */
    const floors: number[] = [];
    /** Inside an element whose text no reader sees: its name, and how many of the same name are open in it. */
    let hidden: { name: string; open: number } | null = null;
    let link: ((before: string, after: string) => Part[]) | null = null;
    /** Where the last token ended, which is where a tag that never does begins. */
    let ended = 0;

    const say = (item: Item): void => {
      if (comment || hidden) return;
      const kept = typeof item === 'string' && ending > 0 ? item.trimStart() : item;
      if (kept === '') return;
      text.push(kept);
      ending = 0;
    };
    /** Ends the line, and leaves a blank one when asked for two; what is already there counts. */
    const breakLine = (count: number): void => {
      if (comment || hidden || ending >= count) return;
      text.push('\n'.repeat(count - ending));
      ending = count;
    };

    const control = (mark: ControlMark, at: string): void => {
      const opener = marks[mark.opener]!;
      if (mark.kind !== 'if' && places.get(opener) !== at) refuse('condition_syntax', 'This part of a condition stands in another element or attribute than its {% if … %}.', mark.start);
      if (mode !== 'block' || at !== area) return;
      if (mark.kind === 'if') floors.push(stack.length);
      else {
        if (stack.length !== floors.at(-1)) refuse('html_unbalanced', `<${stack.at(-1)}> opens in this branch of the condition and does not close in it.`, mark.start);
        stack.length = Math.min(stack.length, floors.at(-1) ?? 0);
        if (mark.kind === 'endif') floors.pop();
      }
    };

    const characters = (token: Token.CharacterToken): void => {
      ended = token.location!.endOffset;
      const start = from + token.location!.startOffset;
      const inside = marksBetween(marks, start, from + token.location!.endOffset);
      // Text of <style> is not a place for a value; that of <title> is.
      if (stack.at(-1) === 'style' || hidden?.name === 'style') return;
      // A bare `<` is text only because of what follows it, and a tag may leave anything there.
      for (const { index } of masked.slice(start, from + token.location!.endOffset).matchAll(/</g)) edits.push({ start: start + index, end: start + index + 1, items: ['&lt;'] });
      ampersands(token.chars, inside);
      for (const mark of inside) {
        places.set(mark, area);
        edits.push({ start: mark.start, end: mark.end, items: [mark.kind === 'value' ? valuePart(mark, 'html') : mark.kind === 'literal' ? escapeHtml(mark.text) : { control: mark }] });
        if (isControl(mark)) control(mark, area);
      }
      for (const piece of unmask(token.chars, inside)) {
        if (typeof piece === 'string') say(piece.replace(/[\u200B-\u200D\u034F\uFEFF]/g, '').replace(/\s+/g, ' '));
        else if (isControl(piece)) { if (!comment) text.push({ control: piece }); } else say(piece.kind === 'value' ? valuePart(piece, 'text') : piece.kind === 'literal' ? piece.text : '');
      }
    };

    const attribute = (token: Token.TagToken, name: string, value: string): void => {
      const location = token.location!.attrs?.[name];
      if (!location) return;
      const start = from + location.startOffset;
      const end = from + location.endOffset;
      const inside = marksBetween(marks, start, end);
      const written = masked.slice(start, end);
      // A name may begin with `=`, and no space but these separates a value from its quote.
      const equals = written.indexOf('=', 1);
      const quoted = /^=[\t\n\f\r ]*["']/.test(written.slice(equals));
      if (inside.length > 0 && (equals === -1 || inside[0]!.start < start + equals)) return refuse('tag_place', 'A tag cannot be the name of an attribute.', inside[0]!.start);
      if (mode === 'block' && !BLOCK_ATTRIBUTES.has(name)) return refuse('html_not_allowed', `The attribute ${name} is not allowed in an HTML block.`, start);
      if (/^on/.test(name)) return refuse('html_not_allowed', `${name} runs a script. Remove it.`, start);
      if (name === 'http-equiv' && /^\s*refresh\s*$/i.test(value)) return refuse('html_not_allowed', 'A message cannot send its reader to another page by itself.', start);
      if (name === 'style' && mode === 'block') {
        const wrong = value.split(';').map((rule) => rule.trim()).filter(Boolean).find((rule) => {
          const [property, ...rest] = rule.split(':');
          // A negative margin would lay the block over the one beside it, or over the footer.
          return !BLOCK_PROPERTIES.test(property!.trim().toLowerCase()) || rest.length !== 1 || !BLOCK_VALUE.test(rest[0]!) || (/^\s*margin/i.test(property!) && rest[0]!.includes('-'));
        });
        if (wrong && inside.length === 0) return refuse('html_not_allowed', `The style ${JSON.stringify(wrong.slice(0, 60))} is not allowed in an HTML block.`, start);
      }
      if (inside.length > 0 && !quoted) return refuse('tag_place', `Put the value of ${name} between quotes: a tag stands in it.`, start);
      if (inside.length > 0 && (name === 'style' || name === 'srcset')) return refuse('tag_place', `A tag cannot stand in ${name}, where its value could not be made safe.`, inside[0]!.start);
      for (const mark of inside) places.set(mark, `attribute ${start}`);
      for (const mark of inside) if (isControl(mark)) control(mark, `attribute ${start}`);

      if (ADDRESS_ATTRIBUTES.has(name)) {
        const address = readAddress(unmask(value, inside), source, name === 'href' ? 'link' : 'image', true);
        const place = () => ({ path, ...placeOf(source, start) });
        const isLink = name === 'href' && token.tagName !== 'link';
        const parts = isLink ? linkParts(address, book, token.attrs.some((one) => one.name === 'data-untracked'), place) : null;
        if (parts && !comment && !hidden) link = parts.text;
        // Replaced whole, name included, so that an address refused when rendering takes its attribute with it.
        edits.push({ start, end, items: parts ? parts.html : imageParts(address, book, place, name) });
        return;
      }
      ampersands(value, inside);
      for (const mark of inside) edits.push({ start: mark.start, end: mark.end, items: [mark.kind === 'value' ? valuePart(mark, 'html') : mark.kind === 'literal' ? escapeHtml(mark.text) : { control: mark }] });
    };

    const tokenizer: Tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, {
      onStartTag(token) {
        ended = token.location!.endOffset;
        const name = token.tagName;
        const start = from + token.location!.startOffset;
        const raw = RAW_TEXT[name];
        if (raw !== undefined) tokenizer.state = raw;
        if (mode === 'block' ? !BLOCK_ELEMENTS.has(name) : REFUSED.has(name) && !(comment && COMMENT_ALLOWED.has(name))) {
          refuse('html_not_allowed', mode === 'block' ? `<${name}> is not allowed in an HTML block.` : `<${name}> is not allowed in a message: mail clients remove scripts, forms and embedded pages.`, start);
        }
        const parents = PARENTS[name];
        if (mode === 'block' && parents && !parents.includes(stack.at(-1) ?? '')) refuse('html_unbalanced', `<${name}> must stand directly in <${parents[0]}>.`, start);
        for (const { name: attr, value } of token.attrs) attribute(token, attr, value);
        if (name === 'img' && !comment) {
          found.images += 1;
          const pixels = (side: string): number | undefined => {
            const value = token.attrs.find((one) => one.name === side)?.value ?? '';
            return /^\d+(?:px)?$/.test(value) ? Number.parseInt(value, 10) : undefined;
          };
          found.height += pixels('height') ?? Math.min(WIDTH, pixels('width') ?? WIDTH) * UNKNOWN_RATIO;
          if (!token.attrs.some((one) => one.name === 'alt')) found.withoutAlt += 1;
          const alt = token.location!.attrs?.['alt'];
          if (alt) {
            const inside = marksBetween(marks, from + alt.startOffset, from + alt.endOffset);
            for (const piece of unmask(token.attrs.find((one) => one.name === 'alt')!.value, inside)) say(typeof piece === 'string' ? piece : piece.kind === 'value' ? valuePart(piece, 'text') : piece.kind === 'literal' ? piece.text : { control: piece });
          }
        }
        if (VOID.has(name)) {
          if (name === 'br') breakLine(Math.min(2, ending + 1));
          if (name === 'hr') breakLine(2);
          return;
        }
        if (raw !== undefined) area = `${name} ${start}`;
        if (name === 'body' && hidden?.name === 'head') hidden = null;
        if (hidden) { if (hidden.name === name) hidden.open += 1; } else if (name === 'head' || name === 'style' || name === 'title' || token.attrs.some((one) => one.name === 'style' && /display\s*:\s*none/i.test(one.value))) hidden = { name, open: 1 };
        if (LINE_ELEMENTS.has(name)) breakLine(name === 'tr' || name === 'li' ? 1 : 2);
        if (name === 'li') say('- ');
        if ((name === 'td' || name === 'th') && ending === 0) say(' ');
        if (mode === 'block' || raw !== undefined) stack.push(name);
      },
      onEndTag(token) {
        ended = token.location!.endOffset;
        const name = token.tagName;
        const start = from + token.location!.startOffset;
        if (RAW_TEXT[name] !== undefined) area = outside;
        if (hidden?.name === name && (hidden.open -= 1) === 0) hidden = null;
        if (name === 'a' && link) {
          const parts = link(' (', ')');
          link = null;
          if (!hidden) { text.push(...parts); ending = 0; }
        }
        if (LINE_ELEMENTS.has(name)) breakLine(name === 'tr' || name === 'li' ? 1 : 2);
        if (mode === 'document') { if (stack.at(-1) === name) stack.pop(); return; }
        if (stack.at(-1) === name && stack.length > (floors.at(-1) ?? 0)) stack.pop();
        else refuse('html_unbalanced', `</${name}> closes nothing that is open here.`, start);
      },
      onComment(token) {
        const start = from + token.location!.startOffset;
        const end = from + token.location!.endOffset;
        ended = token.location!.endOffset;
        if (mode === 'block') refuse('html_not_allowed', 'A comment is not allowed in an HTML block.', start);
        // `<!--[if mso]> … <![endif]-->` is a document of its own to Outlook.
        else if (!comment && /^<!--\[if\b[^\]]*\]>/i.test(masked.slice(start, end))) read(start + masked.slice(start, end).indexOf(']>') + 2, end - 3, true);
      },
      onDoctype(token) {
        ended = token.location!.endOffset;
        if (mode === 'block') refuse('html_not_allowed', 'A doctype is not allowed in an HTML block.', from + token.location!.startOffset);
      },
      onCharacter: characters,
      onWhitespaceCharacter: characters,
      onNullCharacter() {},
      onEof() {},
      // Neither reaches the handlers above, and what no handler has read is not sent.
      onParseError({ code, startOffset }) {
        if (code === ErrorCodes.eofInTag) refuse('html_unbalanced', 'This tag never ends, and would take what follows into itself. Close its quotes, and end it with >.', from + ended);
        if (code === ErrorCodes.duplicateAttribute && mode === 'block') refuse('html_not_allowed', 'This attribute is written twice in one tag. Keep one.', from + startOffset);
      },
    });
    tokenizer.write(masked.slice(from, to), true);
    if (mode === 'block' && stack.length > 0) refuse('html_unbalanced', `<${stack.at(-1)}> is never closed.`, from);
  };
  read(0, source.length, false);
  // A block ends its own space; a document has nothing after it.
  if (mode === 'block' && text.length > 0 && ending < 2) text.push('\n'.repeat(2 - ending));

  for (const mark of marks) {
    if (!places.has(mark) && (mark.kind === 'value' || isControl(mark))) {
      refuse('tag_place', 'A tag cannot stand here. Put it in text or in the quoted value of an attribute, not in a name, a comment or a style.', mark.start);
    } else if (!places.has(mark) && mark.kind === 'literal') edits.push({ start: mark.start, end: mark.end, items: [mark.text] });
  }

  edits.sort((a, b) => a.start - b.start);
  const html: Item[] = [];
  let at = 0;
  for (const edit of edits) {
    html.push(source.slice(at, edit.start), ...edit.items);
    at = edit.end;
  }
  html.push(source.slice(at));
  return { html: assemble(html), text: assemble(text), ...found };
}
