import { escapeHtml, encodeComponent, safeAddress, type TemplateLink } from './links.js';
import type { CompiledContent } from './compile.js';
import { FOOTER_LINE, FOOTER_START, testRefs, type Escape, type Part } from './parts.js';
import { evaluateTest, isLinkTag, valueText, type ContentProblem, type MessageKind, type TagValue, type Test } from './tags.js';
import { articleOf, OWN_LINK, withoutOwnLinks, type ArticleHtml } from './web.js';

/**
 * Raised when the same content and values would give other bytes than before. A batch records it
 * (EM-222), so that a batch sent again is known to be the same or not.
 */
export const RENDERER_VERSION = 1;

/** Content compiled for one language: JSON, stored once and rendered for each recipient. */
export interface CompiledTemplate {
  renderer: number;
  kind: MessageKind;
  language: string;
  format: 'blocks' | 'html' | 'text';
  subject: Part[];
  preheader: Part[];
  /** Null in the `text` format. */
  html: Part[] | null;
  text: Part[];
  links: TemplateLink[];
  /** What the sender gives, frozen with the content (EM-453). */
  constants: Record<string, string>;
  /** The values a message must keep to be rendered: names as tags write them, `tag` and `list` included. */
  reads: string[];
  /** Those a recipient without them would see as nothing: no fallback stands in for them (EM-412). */
  withoutFallback: string[];
}

/** Values by the name of their tag: `first_name`, `attr.plan`, `value.order`, `unsubscribe_url`, `tag`, `list`. */
export type TemplateValues = Readonly<Record<string, TagValue>>;

export interface RenderedMessage {
  subject: string;
  preheader: string;
  html: string | null;
  text: string;
}

export interface RenderOptions {
  /** By position in `links`, the address to use instead. Ignored for a link that is not trackable (EM-252). */
  trackedLinks?: Readonly<Record<number, string>> | undefined;
}

/** What the values may add to one message: a long one repeated ten thousand times would exhaust memory. */
const VALUES_MAX = 4_000_000;

export type RenderResult = { ok: true; message: RenderedMessage } | { ok: false; problems: ContentProblem[] };

function escapeValue(text: string, as: Escape): string {
  switch (as) {
    case 'html': return escapeHtml(text);
    case 'text': return text;
    case 'url': return encodeComponent(text);
    case 'mailto': return encodeComponent(text).replace(/%40/g, '@');
    case 'tel': return encodeComponent(text).replace(/%2B/g, '+');
  }
}

/** A line break is what would begin another header, whether a value held it or the content. */
const headerText = (text: string): string => text.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim();

/** Before the name of the list: a noncharacter, as `OWN_LINK` is. */
const LIST_NAME = '\uFDD1';
const LINES = new RegExp(`${FOOTER_LINE}[^]*?</p>\\n`, 'g');

/**
 * One message. Values are inserted once, into a template already parsed: whatever one contains is
 * never read again (EM-411). A message is refused when an address it cannot do without is missing or
 * unsafe: any link of Inlet's own, and in a transactional message a value used as an address (EM-408).
 */
export const renderTemplate = (template: CompiledTemplate, values: TemplateValues, options: RenderOptions = {}): RenderResult => renderFor('recipient', template, values, options);

/**
 * EM-469: the message as a page for anybody. What is about the reader shows its fallback or nothing; a branch of a
 * condition about the reader is never taken, a negated one included, so its `else` is; a link meant for one recipient goes with
 * its label, but for the pictures in it, and with it the lines of Inlet's footer that say why the message came and how to leave.
 */
export function renderForWeb(template: CompiledTemplate, listName?: string): RenderResult {
  const result = renderFor('web', template, { list_name: listName }, {});
  if (!result.ok) return result;
  const { subject, preheader, html, text } = result.message;
  const forOne = (line: string): boolean => /[\uFDD0\uFDD1]/.test(line);
  const footer = template.format === 'blocks' && html !== null ? html.lastIndexOf(FOOTER_START) : -1;
  const page = footer === -1 ? html : html!.slice(0, footer) + html!.slice(footer).replace(LINES, (line) => (forOne(line) ? '' : line));
  const end = template.format === 'html' ? -1 : text.lastIndexOf('-- \n') + 4;
  return {
    ok: true,
    message: {
      subject: shown(subject), preheader: shown(preheader), html: page && shown(withoutOwnLinks(page)),
      text: shown(end === -1 ? text : text.slice(0, end) + text.slice(end).split('\n\n').filter((line) => !forOne(line)).join('\n\n').trimEnd() + '\n'),
    },
  };
}

const shown = (one: string): string => one.replace(/[\uFDD0\uFDD1]/g, '');

export interface Article extends ArticleHtml {
  subject: string;
  /** What an inbox shows after the subject: the first words of the page for a search engine. May be empty. */
  description: string;
}

/**
 * EM-468, EM-469: what `renderForWeb` shows of a message, without the layout and the footer, to stand in the reader and in the feed. Null when it cannot be rendered.
 */
export function renderArticle({ template, article, body }: Pick<CompiledContent, 'template' | 'article' | 'body'>, listName?: string): Article | null {
  const result = renderFor('web', { ...template, html: article, text: body }, { list_name: listName }, {});
  if (!result.ok) return null;
  const text = shown(result.message.text).trim();
  const words = result.message.html === null
    ? { html: text.split(/\n{2,}/).map((one) => `<p class="text">${escapeHtml(one)}</p>`).join('\n'), middle: null, text }
    : articleOf(shown(withoutOwnLinks(result.message.html)), template.format === 'blocks');
  return { subject: shown(result.message.subject), description: shown(result.message.preheader), ...words };
}

function renderFor(reader: 'recipient' | 'web', template: CompiledTemplate, values: TemplateValues, options: RenderOptions): RenderResult {
  const web = reader === 'web';
  const problems: ContentProblem[] = [];
  const get = (ref: string): TagValue => (Object.hasOwn(template.constants, ref) ? template.constants[ref] : Object.hasOwn(values, ref) ? values[ref] : undefined);
  const strict = !web && (template.kind === 'transactional' || template.kind === 'confirmation');
  /** Whether a test reads nothing but what is the same for everybody. */
  const forAll = (test: Test): boolean => [...testRefs(test)].every((ref) => ref === 'list_name' || Object.hasOwn(template.constants, ref));
  let path = '';
  let added = 0;
  const refuse = (code: 'address_missing' | 'address_refused' | 'html_too_large', ref: string, message: string) => {
    if (!problems.some((one) => one.path === ref)) problems.push({ code, path: ref, message: `${message} It is used in the ${path}.` });
  };

  /** What a value adds, until all of them have added too much. */
  const bounded = (ref: string, text: string): string => {
    added += text.length;
    if (added <= VALUES_MAX) return text;
    refuse('html_too_large', ref, `${ref} and the other values make the message too large.`);
    return '';
  };

  const address = (ref: string, fallback: string | undefined): string | null => {
    const text = valueText(get(ref)) || (fallback ?? '');
    const inlet = isLinkTag(ref);
    const safe = safeAddress(text, inlet ? ['https:', 'http:'] : ['https:']);
    if (safe === null && inlet) refuse('address_missing', ref, `${ref} has no address.`);
    else if (safe === null && strict) refuse('address_refused', ref, text === '' ? `${ref} is empty, and fills a whole address.` : `${ref} must be an https address.`);
    return safe;
  };

  const run = (parts: readonly Part[]): string => {
    let out = '';
    for (const part of parts) {
      if (typeof part === 'string') out += part;
      else if ('value' in part) {
        if (web && part.value === 'list_name') out += LIST_NAME;
        const text = valueText(get(part.value)) || (part.fallback ?? '');
        if (!web && text === '' && isLinkTag(part.value)) refuse('address_missing', part.value, `${part.value} has no address.`);
        out += bounded(part.value, escapeValue(text, part.as));
      } else if (web && 'address' in part && isLinkTag(part.address)) out += part.in === 'html' ? ` ${OWN_LINK} ` : OWN_LINK;
      else if ('address' in part) {
        const safe = address(part.address, part.fallback);
        // Without its address a link is its text. The space keeps the attributes around it apart.
        if (safe === null) out += part.in === 'html' ? ' ' : '';
        else out += part.before + bounded(part.address, part.in === 'html' ? escapeHtml(safe) : safe) + part.after;
      } else if ('link' in part) {
        const tracked = template.links[part.link]?.trackable ? options.trackedLinks?.[part.link] : undefined;
        out += tracked === undefined ? run(part.parts) : part.in === 'html' ? escapeHtml(tracked) : tracked;
      } else out += run(part.if.find(([test]) => (!web || forAll(test)) && evaluateTest(test, get))?.[1] ?? part.else);
    }
    return out;
  };
  const section = (name: string, parts: readonly Part[]): string => {
    path = name;
    return run(parts);
  };

  const message: RenderedMessage = {
    subject: headerText(section('subject', template.subject)),
    preheader: headerText(section('preheader', template.preheader)),
    html: template.html && section('HTML part', template.html),
    text: section('plain-text part', template.text),
  };
  return problems.length > 0 ? { ok: false, problems } : { ok: true, message };
}
