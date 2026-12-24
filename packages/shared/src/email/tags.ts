import { isRfc3339 } from '../analytics-core.js';
import { sanitizeText } from '../text.js';

/**
 * Merge tags and conditions (EM-410 to EM-415): one parser for every format and every place.
 *
 * A source is scanned once, when the content is compiled. What comes out is marks: where each
 * `{{tag}}` and `{% condition %}` stands and what it means, as data. Nothing downstream looks for
 * braces again, which is why a value that contains some can never be read as a tag (EM-411).
 */

export const MESSAGE_KINDS = ['transactional', 'service', 'marketing', 'confirmation'] as const;
/** What the message is for. Decides which tags mean something and what the footer must hold. */
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export type ProblemCode =
  | 'tag_syntax' | 'unknown_tag' | 'tag_not_available' | 'tag_place' | 'unknown_attribute' | 'unknown_list'
  | 'condition_syntax' | 'condition_unclosed' | 'condition_unexpected' | 'nesting_too_deep'
  | 'link_syntax' | 'link_scheme' | 'link_tag' | 'image_address'
  | 'unknown_block' | 'block_place' | 'html_not_allowed' | 'html_unbalanced'
  | 'body_too_large' | 'html_too_large'
  | 'address_refused' | 'address_missing';

/** EM-407: what is wrong, where, and what to do. Lines and columns count from 1 within the text at `path`. */
export interface ContentProblem {
  code: ProblemCode;
  path: string;
  line?: number;
  column?: number;
  message: string;
}

/** What compiling knows of the message and its database. */
export interface TagContext {
  kind: MessageKind;
  /**
   * The `{{value.key}}` that mean something here: any (a request with inline content, a flow
   * template), or the keys the template declares. Transactional messages default to any, others to none.
   */
  values?: 'any' | readonly string[] | undefined;
  /** The attribute keys of the database. Without them, an unknown attribute is not reported. */
  attributes?: readonly string[] | undefined;
  /** The keys of the database's lists. Without them, an unknown list is not reported. */
  lists?: readonly string[] | undefined;
}

export interface MergeTag {
  description: string;
  kinds: readonly MessageKind[];
  /** Filled by Inlet with one of its own addresses: always a whole address, never tracked. */
  link?: true;
}

const ALL = MESSAGE_KINDS;
/** EM-410, but `attr.key` and `value.key`. The interface and the content reference list these. */
export const MERGE_TAGS: Readonly<Record<string, MergeTag>> = {
  first_name: { description: "The contact's first name", kinds: ALL },
  last_name: { description: "The contact's last name", kinds: ALL },
  company: { description: "The contact's company", kinds: ALL },
  email: { description: 'The address the message goes to', kinds: ALL },
  language: { description: "The contact's language, such as fr-CA", kinds: ALL },
  sender_name: { description: "The sender's From name", kinds: ALL },
  postal_address: { description: "The sender's postal address", kinds: ALL },
  list_name: { description: 'The name of the list the message is sent under', kinds: ['marketing', 'confirmation'] },
  unsubscribe_url: { description: 'The link that leaves the list', kinds: ['marketing'], link: true },
  preferences_url: { description: 'The link to the preference centre', kinds: ['marketing', 'service'], link: true },
  web_version_url: { description: 'The link to the message as a page', kinds: ['marketing'], link: true },
  confirm_url: { description: 'The link that confirms a subscription', kinds: ['confirmation'], link: true },
};

export const isLinkTag = (ref: string): boolean => Object.hasOwn(MERGE_TAGS, ref) && MERGE_TAGS[ref]!.link === true;

/** EM-015's pattern for an attribute key, which the keys of `value.` follow too. */
export const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** EM-413. Conditions as blocks and conditions inside their texts count together. */
export const CONDITION_DEPTH_MAX = 8;
/** One tag or one condition, braces included. Bounds the search for its end. */
const TAG_LENGTH_MAX = 2_000;

// --- Conditions, as data ----------------------------------------------------------------

export type Scalar = string | number | boolean;
/** EM-414, parsed. Plain JSON: it is stored in the compiled template. */
export type Test =
  | { op: 'and' | 'or'; tests: Test[] }
  | { op: 'not'; test: Test }
  | { op: 'present'; ref: string }
  | { op: '==' | '>' | '>=' | '<' | '<=' | 'contains'; ref: string; to: Scalar }
  | { op: 'in'; ref: string; to: Scalar[] };

/** A tag's value: `tag` and `list` are the sets of the contact, everything else is one value or nothing. */
export type TagValue = Scalar | readonly string[] | null | undefined;

/** An RFC 3339 instant, or a day, which begins at midnight UTC. */
const isInstant = (text: string): boolean => isRfc3339(text) || isRfc3339(`${text}T00:00:00Z`);
const fold = (value: string): string => value.normalize('NFC').toLowerCase();

function equals(value: TagValue, to: Scalar): boolean {
  if (typeof to !== 'string') return value === to;
  if (typeof value === 'string') return fold(value) === fold(to);
  return Array.isArray(value) && value.some((entry) => fold(entry) === fold(to));
}

function compare(value: TagValue, to: Scalar): number {
  if (typeof to === 'number') return typeof value === 'number' ? value - to : Number.NaN;
  return typeof value === 'string' && isInstant(value) ? Date.parse(value) - Date.parse(String(to)) : Number.NaN;
}

/** Whether a test holds. A value of another type than the one compared never matches. */
export function evaluateTest(test: Test, get: (ref: string) => TagValue): boolean {
  switch (test.op) {
    case 'and': return test.tests.every((one) => evaluateTest(one, get));
    case 'or': return test.tests.some((one) => evaluateTest(one, get));
    case 'not': return !evaluateTest(test.test, get);
    case 'present': {
      const value = get(test.ref);
      return Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== '' && value !== false;
    }
    case '==': return equals(get(test.ref), test.to);
    case 'in': return test.to.some((one) => equals(get(test.ref), one));
    case 'contains': {
      const value = get(test.ref);
      return typeof value === 'string' ? fold(value).includes(fold(String(test.to))) : equals(value, test.to);
    }
    case '>': return compare(get(test.ref), test.to) > 0;
    case '>=': return compare(get(test.ref), test.to) >= 0;
    case '<': return compare(get(test.ref), test.to) < 0;
    case '<=': return compare(get(test.ref), test.to) <= 0;
  }
}

/** A refusal while parsing one tag or test: what is wrong, and how far past its opening braces, which is where it points without more. */
class Refusal extends Error {
  constructor(readonly code: ProblemCode, message: string, readonly at = -2) { super(message); }
}

type Token = { at: number; type: 'word' | 'text' | 'number' | 'sign' | 'end'; text: string };
const TOKEN = /\s*(?:("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(-?\d+(?:\.\d+)?)(?![\w.])|([A-Za-z_][\w.]*)|(==|!=|>=|<=|[<>()[\],=|]))/y;

const unquote = (quoted: string): string => quoted.slice(1, -1).replace(/\\(["'\\])/g, '$1');

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  let at = 0;
  while (source.slice(at).trim() !== '') {
    const match = TOKEN.exec(source);
    if (!match) {
      const start = at + source.slice(at).search(/\S/);
      const char = source[start]!;
      if (/[“”„«»‘’]/.test(char)) throw new Refusal('tag_syntax', `Put text between straight quotes, "like this", not ${char}.`, start);
      if (char === '"' || char === "'") throw new Refusal('tag_syntax', 'This quote never closes.', start);
      throw new Refusal('tag_syntax', `${JSON.stringify(char)} means nothing here.`, start);
    }
    at = TOKEN.lastIndex;
    const text = match[0].trimStart();
    const type = match[1] !== undefined ? 'text' : match[2] !== undefined ? 'number' : match[3] !== undefined ? 'word' : 'sign';
    tokens.push({ at: at - text.length, type, text });
  }
  tokens.push({ at: source.length, type: 'end', text: '' });
  return tokens;
}

/** Refuses a name that is unknown, or that has no meaning for this kind of message (EM-410, EM-415). */
function checkRef(ref: string, context: TagContext, at: number): void {
  const [group, key, more] = ref.split('.');
  if (key !== undefined && more === undefined && KEY_PATTERN.test(key)) {
    if (group === 'attr') {
      if (context.attributes && !context.attributes.includes(key)) throw new Refusal('unknown_attribute', `No contact has an attribute named ${key}.`, at);
      return;
    }
    if (group === 'value') {
      const values = context.values ?? (context.kind === 'transactional' ? 'any' : []);
      if (values === 'any' || values.includes(key)) return;
      if (context.kind === 'transactional') throw new Refusal('unknown_tag', `${ref} is not among the values this template expects. Add it to them, or correct its name.`, at);
      throw new Refusal('tag_not_available', `${ref} exists only in a message whose request or event gives values, not in a ${context.kind} message.`, at);
    }
  }
  if (!Object.hasOwn(MERGE_TAGS, ref)) throw new Refusal('unknown_tag', `${ref} is not a tag. A contact's attribute is written attr.name, and a value of the request value.name.`, at);
  if (!MERGE_TAGS[ref]!.kinds.includes(context.kind)) throw new Refusal('tag_not_available', `${ref} has no meaning in a ${context.kind} message. Remove it.`, at);
}

const SIGNS = new Set(['==', '!=', '>', '>=', '<', '<=']);

/** EM-414: `or` binds less than `and`, `and` less than `not`, and parentheses decide otherwise. */
function parseTest(source: string, context: TagContext): Test {
  const tokens = tokenize(source);
  let index = 0;
  let depth = 0;
  const peek = (): Token => tokens[index]!;
  const take = (): Token => tokens[index++]!;
  const syntax = (message: string, token = peek()): never => { throw new Refusal('condition_syntax', message, token.at); };
  const isWord = (word: string): boolean => peek().type === 'word' && peek().text === word;

  const chain = (word: 'and' | 'or', next: () => Test): Test => {
    const tests = [next()];
    while (isWord(word)) { take(); tests.push(next()); }
    return tests.length === 1 ? tests[0]! : { op: word, tests };
  };
  const literal = (): Scalar => {
    const token = take();
    if (token.type === 'text') return unquote(token.text);
    if (token.type === 'number') return Number(token.text);
    if (token.text === 'true' || token.text === 'false') return token.text === 'true';
    return syntax(token.type === 'word' ? `Put ${token.text} between quotes to compare with it as text.` : 'Compare with a text between quotes, a number, true or false.', token);
  };
  const negation = (): Test => {
    if (!isWord('not')) return primary();
    take();
    return { op: 'not', test: negation() };
  };
  const either = (): Test => chain('or', () => chain('and', negation));
  const primary = (): Test => {
    const token = take();
    if ((depth += 1) > 100) syntax('This condition is too long. Split it.', token);
    if (token.text === '(' && token.type === 'sign') {
      const inner = either();
      if (peek().text !== ')') syntax('This parenthesis never closes.', token);
      take();
      return inner;
    }
    if (token.type !== 'word' || ['and', 'or', 'in', 'contains'].includes(token.text)) {
      return syntax(token.type === 'end' ? 'Say what to test, such as attr.plan == "pro".' : 'A test begins with a tag, such as attr.plan or tag.', token);
    }
    const ref = token.text;
    const isSet = ref === 'tag' || ref === 'list';
    if (!isSet) checkRef(ref, context, token.at);
    if (isLinkTag(ref)) syntax(`${ref} is a link, not something to test.`, token);
    return comparison(ref, isSet);
  };
  const checkSet = (ref: string, to: Scalar, token: Token): void => {
    if (typeof to !== 'string') syntax(`Compare ${ref} with a name between quotes.`, token);
    if (ref === 'list' && context.lists && !context.lists.some((key) => fold(key) === fold(String(to)))) {
      throw new Refusal('unknown_list', `There is no list with the key ${JSON.stringify(to)}.`, token.at);
    }
  };
  const comparison = (ref: string, isSet: boolean): Test => {
    const sign = peek();
    if (sign.text === '=') syntax('Compare with ==, two equal signs.');
    const negated = isWord('not') && ['contains', 'in'].includes(tokens[index + 1]?.text ?? '');
    if (negated) take();
    const wrap = (test: Test): Test => (negated ? { op: 'not', test } : test);
    if (isWord('in')) {
      take();
      if (take().text !== '[') syntax('Write the choices between brackets: in ["pro", "team"].', tokens[index - 1]);
      const to: Scalar[] = [];
      do {
        const token = peek();
        const one = literal();
        if (isSet) checkSet(ref, one, token);
        to.push(one);
      } while (peek().text === ',' && take());
      if (take().text !== ']') syntax('This bracket never closes.', tokens[index - 1]);
      return wrap({ op: 'in', ref, to });
    }
    if (isWord('contains')) {
      take();
      const token = peek();
      const to = literal();
      if (typeof to !== 'string' || to === '') syntax('contains needs a text between quotes.', token);
      if (isSet) checkSet(ref, to, token);
      return wrap({ op: 'contains', ref, to });
    }
    if (sign.type !== 'sign' || !SIGNS.has(sign.text)) return { op: 'present', ref };
    take();
    const token = peek();
    const to = literal();
    if (sign.text === '==' || sign.text === '!=') {
      if (isSet) checkSet(ref, to, token);
      const equal: Test = { op: '==', ref, to };
      return sign.text === '==' ? equal : { op: 'not', test: equal };
    }
    if (isSet || (typeof to !== 'number' && !(typeof to === 'string' && isInstant(to)))) {
      syntax(`${sign.text} compares a number, or a date written "2026-12-31", with a tag that holds one.`, isSet ? sign : token);
    }
    return { op: sign.text as '>', ref, to };
  };

  const test = either();
  if (peek().type !== 'end') syntax(`${JSON.stringify(peek().text)} is not expected here. Join tests with and, or.`);
  return test;
}

// --- Marks ------------------------------------------------------------------------------

export type Mark = {
  start: number;
  end: number;
  /** The branch of a condition the text after this mark belongs to; 0 outside any. */
  scope: number;
} & (
  | { kind: 'value'; ref: string; fallback?: string }
  | { kind: 'if' | 'elif'; test: Test; opener: number }
  | { kind: 'else' | 'endif'; opener: number }
  /** `\{{` and `\{%`: the braces themselves. */
  | { kind: 'literal'; text: string }
  /** Refused, and reported: kept so that nothing reads its characters as anything else. */
  | { kind: 'bad' }
);
export type ValueMark = Extract<Mark, { kind: 'value' }>;
export type ControlMark = Extract<Mark, { opener: number }>;
export const isControl = (mark: Mark): mark is ControlMark => 'opener' in mark;

/** The offset past the tag or condition opening at `at`, quotes respected, or -1 when it does not close. */
export function tagEnd(source: string, at: number): number {
  const close = source[at + 1] === '%' ? '%}' : '}}';
  let quote = '';
  const limit = Math.min(source.length, at + TAG_LENGTH_MAX);
  for (let index = at + 2; index < limit; index += 1) {
    const char = source[index]!;
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === close[0] && source[index + 1] === close[1]) return index + 2;
  }
  return -1;
}

const ENTITY: Record<string, string> = { quot: '"', '#34': '"', '#x22': '"', '#39': "'", '#x27': "'", apos: "'", lt: '<', gt: '>', amp: '&', nbsp: ' ' };
/** Tools such as React Email write `{{first_name | &quot;there&quot;}}`; in HTML that is what was meant. */
const decodeTag = (inner: string): string => inner.replace(/&(#?\w{2,4});/g, (all, name: string) => ENTITY[name.toLowerCase()] ?? all);

export type Report = (problem: ContentProblem) => void;

/** Where an offset falls, counted from 1. */
export function placeOf(source: string, offset: number): { line: number; column: number } {
  const before = source.slice(0, offset);
  return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') };
}

/**
 * Finds every tag and condition of a text, checks each, and checks that conditions nest and close.
 * Whatever is wrong is reported with its place; the caller refuses content that has any problem.
 */
export function scanTags(source: string, path: string, context: TagContext, report: Report, options: { html?: boolean; depth?: number } = {}): Mark[] {
  const marks: Mark[] = [];
  const open: Array<{ index: number; scope: number; afterElse: boolean }> = [];
  let scope = 0;
  let scopes = 0;
  const problem = (code: ProblemCode, message: string, at: number) => report({ code, path, ...placeOf(source, at), message });

  const opening = /\\?\{[{%]/g;
  for (let match = opening.exec(source); match; match = opening.exec(source)) {
    const at = match.index;
    if (match[0].length === 3) {
      // A backslash that is itself escaped does not escape the braces.
      let slashes = 0;
      while (source[at - 1 - slashes] === '\\') slashes += 1;
      if (slashes % 2 === 0) {
        marks.push({ kind: 'literal', text: match[0].slice(1), start: at, end: at + 3, scope });
        continue;
      }
    }
    const start = at + match[0].length - 2;
    const isTag = source[start + 1] === '{';
    const end = tagEnd(source, start);
    if (end === -1) {
      problem(isTag ? 'tag_syntax' : 'condition_syntax', isTag ? 'This tag never closes. End it with }}, or write \\{{ for the braces themselves.' : 'This condition never closes. End it with %}.', start);
      marks.push({ kind: 'bad', start, end: start + 2, scope });
      opening.lastIndex = start + 2;
      continue;
    }
    opening.lastIndex = end;
    const raw = source.slice(start + 2, end - 2);
    const inner = options.html ? decodeTag(raw) : raw;
    try {
      if (isTag) marks.push({ ...parseValue(inner, context), start, end, scope });
      else {
        const [, word = '', rest = ''] = /^\s*([a-z]*)([^]*)$/.exec(inner)!;
        const testAt = inner.length - rest.length;
        const parse = (): Test => {
          try {
            return parseTest(rest, context);
          } catch (error) {
            if (!(error instanceof Refusal)) throw error;
            throw new Refusal(error.code === 'tag_syntax' ? 'condition_syntax' : error.code, error.message, testAt + error.at);
          }
        };
        if (word === 'if') {
          // Entered before its test is read, so that a wrong test does not also report its endif.
          open.push({ index: marks.length, scope, afterElse: false });
          if (open.length + (options.depth ?? 0) === CONDITION_DEPTH_MAX + 1) problem('nesting_too_deep', `Conditions nest at most ${CONDITION_DEPTH_MAX} deep.`, start);
          scope = scopes += 1;
          const opener = marks.length;
          marks.push({ kind: 'bad', start, end, scope });
          marks[opener] = { kind: 'if', test: parse(), opener, start, end, scope };
        } else if (word === 'elif' || word === 'else' || word === 'endif') {
          const top = open.at(-1);
          if (!top) throw new Refusal('condition_unexpected', `This ${word} has no {% if … %} before it.`);
          if (word !== 'endif' && top.afterElse) throw new Refusal('condition_unexpected', `Nothing but endif can follow else.`);
          if (word !== 'elif' && rest.trim() !== '') throw new Refusal('condition_syntax', `${word} takes nothing after it.`, testAt);
          if (word === 'endif') { open.pop(); scope = top.scope; } else { scope = scopes += 1; top.afterElse = word === 'else'; }
          marks.push(word === 'elif' ? { kind: word, test: parse(), opener: top.index, start, end, scope } : { kind: word, opener: top.index, start, end, scope });
        } else throw new Refusal('condition_syntax', 'A condition is written {% if … %}, {% elif … %}, {% else %} or {% endif %}.');
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      // Positions inside a decoded HTML tag are not those of the source, so point at the tag.
      problem(error.code, error.message, inner === raw ? start + 2 + error.at : start);
      if (marks.at(-1)?.start !== start) marks.push({ kind: 'bad', start, end, scope });
    }
  }
  for (const { index } of open) problem('condition_unclosed', 'This condition is never closed. Add {% endif %}.', marks[index]!.start);
  return marks;
}

function parseValue(inner: string, context: TagContext): { kind: 'value'; ref: string; fallback?: string } {
  const [name, bar, text, end] = tokenize(inner);
  if (name!.type !== 'word') throw new Refusal('tag_syntax', 'Write the name of a tag between the braces, such as {{first_name}}.');
  checkRef(name!.text, context, name!.at);
  if (bar!.type === 'end') return { kind: 'value', ref: name!.text };
  if (bar!.text !== '|') throw new Refusal('tag_syntax', 'Only a fallback can follow the name: {{first_name | "there"}}.', bar!.at);
  if (text!.type !== 'text' || end!.type !== 'end') throw new Refusal('tag_syntax', 'Write the fallback between quotes: {{first_name | "there"}}.', text!.at);
  if (isLinkTag(name!.text)) throw new Refusal('tag_syntax', `${name!.text} always has a value: remove its fallback.`, bar!.at);
  return { kind: 'value', ref: name!.text, fallback: unquote(text!.text) };
}

/** One test alone, as a condition block stores it. */
export function parseBlockTest(source: string, path: string, context: TagContext, report: Report): Test | null {
  try {
    return parseTest(source, context);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    report({ code: error.code === 'tag_syntax' ? 'condition_syntax' : error.code, path, ...placeOf(source, Math.max(0, error.at)), message: error.message });
    return null;
  }
}

/** Whether a text can stand between `{% if ` and ` %}` and be read back as it is. */
export const isWritableTest = (test: string): boolean => {
  const line = `{% if ${test} %}`;
  return tagEnd(line, 0) === line.length;
};

// --- Masking ----------------------------------------------------------------------------

/** Two noncharacters no text legitimately holds: the first and the other characters of a masked mark. */
const FIRST = '\uFDD1';
const REST = '\uFDD0';

/**
 * The source with every mark replaced by as many inert characters, so that a parser of HTML or of
 * Markdown sees text where a tag stands, at the same offsets, whatever the tag's quotes contain.
 */
export function maskTags(source: string, marks: readonly Mark[]): string {
  let out = '';
  let at = 0;
  for (const mark of marks) {
    out += source.slice(at, mark.start).replace(/[\uFDD0\uFDD1]/g, '\uFFFD') + FIRST + REST.repeat(mark.end - mark.start - 1);
    at = mark.end;
  }
  return out + source.slice(at).replace(/[\uFDD0\uFDD1]/g, '\uFFFD');
}

/** Splits text cut from a masked source back into what was written and the marks, given in order. */
export function unmask(masked: string, marks: readonly Mark[]): Array<string | Mark> {
  const out: Array<string | Mark> = [];
  let index = 0;
  let at = 0;
  for (const match of masked.matchAll(/\uFDD1\uFDD0*/g)) {
    if (match.index > at) out.push(masked.slice(at, match.index));
    const mark = marks[index++];
    if (mark) out.push(mark);
    at = match.index + match[0].length;
  }
  if (at < masked.length) out.push(masked.slice(at));
  return out;
}

/** The marks that begin in `[start, end)`, found by bisection. */
export function marksBetween(marks: readonly Mark[], start: number, end: number): Mark[] {
  const first = lowerBound(marks, start);
  return marks.slice(first, lowerBound(marks, end));
}

function lowerBound(marks: readonly Mark[], offset: number): number {
  let low = 0;
  let high = marks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (marks[middle]!.start < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The branch a position belongs to. */
export function scopeAt(marks: readonly Mark[], offset: number): number {
  return marks[lowerBound(marks, offset) - 1]?.scope ?? 0;
}

/** A value as text: what PostgreSQL and a mail can hold, whatever its type. */
export const valueText = (value: TagValue): string =>
  value === null || value === undefined ? '' : Array.isArray(value) ? value.join(', ') : sanitizeText(String(value));
