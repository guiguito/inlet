import { domainToAscii } from './address.js';
import type { Item, Part } from './parts.js';
import { withLinkParams } from './sendings.js';
import { isControl, isLinkTag, type ContentProblem, type Mark, type ProblemCode, type ValueMark } from './tags.js';

/** Addresses of links and images (EM-408), from every format. */

/** One link of a compiled template. Its position in `links` is what a tracked address is stored under. */
export interface TemplateLink {
  /** As its author wrote it when it holds tags; otherwise as the message holds it, so that tracked or not it leads to one place. */
  address: string;
  /**
   * EM-252: false for an address that holds a merge tag, for Inlet's own links, for `mailto:` and
   * `tel:`, and for a link marked "do not track". The renderer ignores a substitute for those.
   */
  trackable: boolean;
}

export const escapeHtml = (text: string): string =>
  /[&<>"']/.test(text) ? text.replace(/[&<>"']/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : char === '"' ? '&quot;' : '&#39;')) : text;

/** One component of an address. `'` too, since an author's HTML may use it as the quote. */
export const encodeComponent = (text: string): string => encodeURIComponent(text).replace(/'/g, '%27');

/**
 * EM-408: what an address may not hold is encoded, and what is already encoded is left, so that an
 * address comes out encoded once, its several parameters and its brackets as they were meant.
 */
function encodeLiteral(text: string): string {
  return text.replace(/%(?![0-9A-Fa-f]{2})|[^\x21-\x7E]+|["<>\\^`{|}']/g, (chars) => encodeComponent(chars));
}

const EXAMPLE = 'https://example.com';
const SCHEME = /^(https?|mailto|tel):/i;

/** An address, understood: a whole-address tag, or parts, or why it is refused. */
export type Address =
  | { kind: 'whole'; mark: ValueMark; written: string }
  | { kind: 'parts'; html: Item[]; text: Item[]; written: string; trackable: boolean; scheme: string }
  | { kind: 'refused'; code: ProblemCode; message: string };

const refused = (code: ProblemCode, message: string): Address => ({ kind: 'refused', code, message });

/** Reads an address from what was written between its tags. `keep` leaves literals as the author wrote them. */
export function readAddress(segments: ReadonlyArray<string | Mark>, source: string, use: 'link' | 'image', keep = false): Address {
  const written = segments.map((one) => (typeof one === 'string' ? one : source.slice(one.start, one.end))).join('').trim();
  if (segments.some((one) => typeof one !== 'string' && isControl(one))) {
    return refused('link_syntax', 'A condition cannot stand inside an address. Put the condition around the whole link.');
  }
  const filled = segments.filter((one) => typeof one === 'string' || one.kind !== 'bad').map((one, index, all) => {
    if (typeof one !== 'string') return one.kind === 'literal' ? one.text : one;
    return index === 0 && index === all.length - 1 ? one.trim() : index === 0 ? one.trimStart() : index === all.length - 1 ? one.trimEnd() : one;
  }).filter((one) => one !== '');
  const values = filled.filter((one): one is ValueMark => typeof one !== 'string');
  const name = use === 'image' ? 'image address' : 'link';
  if (filled.length === 1 && values.length === 1) {
    const mark = values[0]!;
    if (mark.fallback !== undefined && safeAddress(mark.fallback) === null) return refused('link_scheme', `The fallback of ${mark.ref} must be an https address, since it fills a whole ${name}.`);
    return { kind: 'whole', mark, written };
  }
  if (filled.length === 0) return refused('link_scheme', `This ${name} is empty. Give it an address such as ${EXAMPLE}.`);
  if (typeof filled[0] !== 'string') return refused('link_tag', `${values[0]!.ref} must be the whole address, or fill a part of one that begins with https://.`);
  if (values.some((mark) => isLinkTag(mark.ref))) return refused('link_tag', `${values.find((mark) => isLinkTag(mark.ref))!.ref} is a whole address: nothing can stand before or after it.`);
  const scheme = SCHEME.exec(filled[0])?.[1]?.toLowerCase();
  if (!scheme || (use === 'image' && !scheme.startsWith('http'))) {
    return refused(use === 'image' ? 'image_address' : 'link_scheme', use === 'image'
      ? `An image needs a whole address, such as ${EXAMPLE}/picture.png.`
      : `This link has no scheme Inlet accepts. Begin it with https://, http://, mailto: or tel:.`);
  }
  const literals = [...filled];
  if (scheme.startsWith('http')) {
    const parts = /^(https?:\/\/)([^/?#\\]+)((?:[/?#][^]*)?)$/i.exec(filled[0]);
    if (!parts || (filled.length > 1 && parts[3] === '')) {
      return refused(filled.length > 1 ? 'link_tag' : 'link_scheme', filled.length > 1
        ? 'A tag can fill the path or the parameters of an address, or the whole of it, not its domain.'
        : `This ${name} names no site. Write it whole, such as ${EXAMPLE}/page.`);
    }
    const [userinfo, host] = parts[2]!.includes('@') ? [parts[2]!.slice(0, parts[2]!.lastIndexOf('@') + 1), parts[2]!.slice(parts[2]!.lastIndexOf('@') + 1)] : ['', parts[2]!];
    const [, name_ = '', port = ''] = /^(\[[^\]]*\]|[^:]*)(:\d*)?$/.exec(host!) ?? [];
    if (!URL.canParse(`${parts[1]}${host}`)) return refused('link_scheme', `${JSON.stringify(parts[2])} is not the name of a site.`);
    // A name in another alphabet travels in its ASCII form; its path is encoded, its name must not be.
    const ascii = /^[\x21-\x7E]+$/.test(name_) ? name_ : domainToAscii(name_);
    if (ascii === null) return refused('link_scheme', `${JSON.stringify(parts[2])} is not the name of a site.`);
    literals[0] = `${parts[1]}${userinfo}${ascii}${port}${parts[3]}`;
  } else if (filled.length === 1 && filled[0].length === scheme.length + 1) return refused('link_scheme', `This ${scheme}: link names nobody.`);

  let query = false;
  const items = (html: boolean): Item[] => {
    query = false;
    return (keep ? filled : literals).map((one): Item => {
      if (typeof one === 'string') {
        query ||= one.includes('?');
        const text = keep ? one : encodeLiteral(one);
        return html ? escapeHtml(text) : text;
      }
      if (one.kind !== 'value') return '';
      const as = scheme === 'tel' ? 'tel' : scheme === 'mailto' && !query ? 'mailto' : 'url';
      return { value: one.ref, ...(one.fallback === undefined ? {} : { fallback: one.fallback }), as };
    });
  };
  return { kind: 'parts', html: items(true), text: items(false), written, trackable: scheme.startsWith('http') && values.length === 0, scheme };
}

/** EM-408: a value that is a whole address is an `https` one, or it is not a link. Returned encoded once. */
export function safeAddress(value: string, schemes: readonly string[] = ['https:']): string | null {
  if (!/^https?:\/\/[^/?#\\]/i.test(value) || /[\u0000-\u0020\u007F]/.test(value)) return null;
  const url = URL.canParse(value) ? new URL(value) : null;
  return url && schemes.includes(url.protocol) ? url.href : null;
}

/** The links and problems of one template while it is compiled. */
export interface LinkBook {
  links: TemplateLink[];
  /** EM-606: added to every link to a site, but one marked to be left alone. */
  params?: Readonly<Record<string, string>> | undefined;
  report: (problem: ContentProblem) => void;
}

/** Where an address stands, worked out only to report it. */
type Place = () => Omit<ContentProblem, 'code' | 'message'>;

/** No source holds it: `maskTags` replaces it. */
const VALUE = '\uFDD1';

type PartsAddress = Extract<Address, { kind: 'parts' }>;

/** EM-606: the address with the parameters, where its values stay as they are. */
function withParams(address: PartsAddress, params: Readonly<Record<string, string>>): PartsAddress {
  const values = address.text.filter((one) => typeof one !== 'string');
  const [first, ...others] = withLinkParams(address.text.map((one) => (typeof one === 'string' ? one : VALUE)).join(''), params).split(VALUE);
  const text: Item[] = [first!, ...others.flatMap((literal, index) => [values[index]!, literal])];
  return { ...address, text, html: text.map((one) => (typeof one === 'string' ? escapeHtml(one) : one)) };
}

/** Registers a link and gives its two forms: an attribute of HTML, and its address as plain text. */
export function linkParts(address: Address, book: LinkBook, untracked: boolean, place: Place, attribute = 'href'): { html: Part[]; text: (before: string, after: string) => Part[] } {
  if (address.kind === 'refused') {
    book.report({ ...place(), code: address.code, message: address.message });
    return { html: [], text: () => [] };
  }
  if (address.kind === 'parts' && book.params && !untracked) address = withParams(address, book.params);
  const link = book.links.length;
  if (address.kind === 'whole') {
    book.links.push({ address: address.written, trackable: false });
    const whole = { address: address.mark.ref, ...(address.mark.fallback === undefined ? {} : { fallback: address.mark.fallback }) };
    return {
      html: [{ ...whole, in: 'html', before: ` ${attribute}="`, after: '"' }],
      text: (before, after) => [{ ...whole, in: 'text', before, after }],
    };
  }
  book.links.push({ address: address.trackable ? address.text.join('') : address.written, trackable: address.trackable && !untracked });
  return {
    html: [` ${attribute}="`, { link, in: 'html', parts: address.html as Part[] }, '"'],
    text: (before, after) => [before, { link, in: 'text', parts: address.text as Part[] }, after],
  };
}

/** The address of an image, as its attribute. Images are not links: nothing replaces them. */
export function imageParts(address: Address, book: LinkBook, place: Place, attribute = 'src'): Part[] {
  if (address.kind === 'refused') {
    book.report({ ...place(), code: address.code, message: address.message });
    return [];
  }
  if (address.kind === 'whole') {
    return [{ address: address.mark.ref, ...(address.mark.fallback === undefined ? {} : { fallback: address.mark.fallback }), in: 'html', before: ` ${attribute}="`, after: '"' }];
  }
  return [` ${attribute}="`, ...(address.html as Part[]), '"'];
}
