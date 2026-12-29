import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import PostalMime, { addressParser, decodeWords } from 'postal-mime';
import { canonicalLocale, sanitizeText } from '@inlet/shared';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';

/**
 * An original message, as a stranger sent it, to what Inlet keeps of it. Pure: no database, no network.
 * Everything here is what the sender wrote, the sender included: whether it is true is the provider's
 * verdict (SU-055), and one written in the headers is not read.
 */

/** What Amazon SES delivers at most, and room for the headers it adds to what it stores. */
export const MAIL_BYTES_MAX = 40 * 1024 * 1024 + 64 * 1024;
/** 40 MB of files is half a million lines. The parser takes a time for each, and forty million empty ones took four seconds. */
const LINES_MAX = 2_000_000;
/** The text and the HTML together. Images written into the HTML count; what is beyond is nothing to read. */
const TEXT_BYTES_MAX = 10 * 1024 * 1024;
const HEADERS_BYTES_MAX = 2 * 1024 * 1024;
const REFERENCES_MAX = 50;

/** The message is beyond the limits, or its text cannot be read for certain. The original is what is left. */
export class UnreadableMail extends Error {
  override name = 'UnreadableMail';
}

export interface MailFile {
  /** As the sender wrote it, on one line: a path or a false extension may be in it. */
  name: string;
  declaredType: string;
  /** Without its angle brackets, as `cid:` names it. */
  contentId: string | null;
  inline: boolean;
  bytes: Buffer;
}

export interface ReadMail {
  /** Null unless there is exactly one: a verdict is of one domain, and says nothing of two. */
  from: NormalizedAddress | null;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  messageId: string | null;
  /** With their angle brackets, the message answered first, then the latest before it. */
  references: string[];
  text: string;
  html: string | null;
  files: MailFile[];
  /** SU-062, but for the empty return path, which the envelope has. */
  automatic: boolean;
  list: boolean;
  /** What it is written in, by its `Content-Language`: BCP 47, canonical. */
  language: string | null;
}

/** What is used of a part, which the types of postal-mime leave out: it says nowhere else which charset a part names. */
interface Part {
  childNodes: Part[];
  /** In the order of `rawHeaderLines`, whose `line` is what was written, a line break for each fold. */
  headers: { key: string; value: string }[];
  rawHeaderLines: { line: string }[];
  contentType: { parsed: { value: string; params: Record<string, string> }; multipart: string | false };
  contentDisposition: { value: string; parsed: { value: string; params: Record<string, string> } };
  content: ArrayBuffer | null;
}

const allParts = (part: Part): Part[] => [part, ...part.childNodes.flatMap(allParts)];

/** Two bytes read in a charset. */
const probe = (label: string, bytes: string) => decodeWords(`=?${label.trim().replace(/[\s?*]/g, 'x') || 'x'}?Q?${bytes}?=`);

/** Whether the parser knows a charset. One it does not know, it reads as UTF-8 or Windows-1252 and does not say so. */
const knows = (label: string) => probe(label, '=C3=A9') !== 'é' || probe(label, '=E9') !== 'é';

/** Whether the text the parser made of a part is what the bytes say, and not a guess. */
function isCertain(part: Part): boolean {
  const { value, params } = part.contentType.parsed;
  const bytes = Buffer.from(part.content ?? new ArrayBuffer(0));
  // An HTML part may name its charset itself. It cannot be UTF-16, since the name was read.
  const named = params.charset || (value === 'text/html' && /<meta[^>]{0,200}charset\s{0,9}=\s{0,9}["']?([^\s"';>]+)/i.exec(bytes.toString('latin1', 0, 1024))?.[1]) || '';
  const label = !params.charset && /^utf-?16/i.test(named) ? '' : named;
  // ISO-2022-KR and its like, which no decoder of the platform reads.
  if (label && probe(label, '=C3=A9') === '\uFFFD') return bytes.length === 0;
  if (label && knows(label)) return true;
  // Those that write in ASCII what is not: UTF-7, and ISO-2022-JP without its name.
  return isUtf8(bytes) && !bytes.includes('\x1b$') && !(/utf-?7/i.test(label) && bytes.includes('+'));
}

/** What Windows-1252 has from 0x80 to 0x9F. */
const WINDOWS_1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ';

/**
 * Text as it can be stored. Node.js 22 reads Windows-1252 as ISO-8859-1, so that "€", "…" and the quotation marks
 * come out as control characters that no mail holds: they are put right here, and nothing changes where it reads well.
 * It also reads the characters that Hong Kong added to Big5 as private ones, which show as nothing: they are said to be unreadable.
 */
const clean = (value: string) =>
  sanitizeText(value).replace(/[\uE000-\uF8FE]/g, '\uFFFD').replace(/[\u0080-\u009F]/g, (each) => WINDOWS_1252[each.charCodeAt(0) - 0x80]!);

/**
 * One line, and nothing that is not seen or that writes what stands beside it backwards. U+200C and U+200D stay:
 * Persian, Hindi and emoji are written with them.
 */
const oneLine = (value: string) => clean(value).replace(/[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '').replace(/[\p{Cc}\s]+/gu, ' ').trim();

/**
 * The text of an HTML message without a text part. The parser converts HTML in time that grows with its
 * length, but only beside a text part, so it is given an empty one. A quote is marked as a text part marks it.
 */
async function textOfHtml(html: string): Promise<string> {
  const marked = html.replace(/[\u0002\u0003]/g, '').replace(/<blockquote\b/gi, '<br>\u0002<br>$&').replace(/<\/blockquote\b/gi, '<br>\u0003<br>$&');
  const boundary = randomUUID();
  const { text = '' } = await PostalMime.parse(`Content-Type: multipart/mixed; boundary=${boundary}\n\n--${boundary}\n\n--${boundary}\nContent-Type: text/html; charset=utf-8\n\n${marked}\n--${boundary}--`);
  let depth = 0;
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '\u0002') depth++;
    else if (line.trim() === '\u0003') depth = Math.max(0, depth - 1);
    else lines.push(depth === 0 ? line.trimStart() : `${'>'.repeat(Math.min(depth, 10))} ${line.trimStart()}`);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const mayBeText = ({ contentType, contentDisposition }: Part) => /^text\/(?:plain|html)$/.test(contentType.parsed.value) && contentDisposition.parsed.value !== 'attachment';

/** With a file name it is a file, shown in place or not. A name in Content-Type alone may be given to the body itself. */
const isNamed = ({ contentType, contentDisposition }: Part) =>
  contentDisposition.parsed.params.filename !== undefined || (contentDisposition.value !== '' && contentType.parsed.params.name !== undefined);

/**
 * How many senders any reader may see in the original; none when that cannot be told. The parser ends the headers at a line that is none, takes a
 * CR alone for a space, and keeps a name with an odd character apart, where a provider may do otherwise. Readers
 * differ on where the headers end too: with a CRLF anywhere, the longest reading ends at a line that is empty for all.
 */
function sendersWritten(original: Buffer): number {
  const start = original.toString('latin1', 0, HEADERS_BYTES_MAX);
  const end = start.indexOf(start.includes('\r\n') ? '\r\n\r\n' : '\n\n');
  // They end further than was looked: what is there is not known.
  if (end < 0 && original.length > HEADERS_BYTES_MAX) return 0;
  // A line that begins with a space or a tab goes on with the one above, a name whose colon is on the next line included.
  const lines = (end < 0 ? start : start.slice(0, end)).replace(/(?:\r\n|\r|\n)[ \t]+/g, ' ').split(/[\r\n]+/);
  // Every character that is not ASCII is dropped.
  return lines.filter((line) => /^[^ \t]/.test(line) && /^[ \t]*from[ \t]*:/i.test(line.replace(/[^\t\x20-\x7E]/g, ''))).length;
}

/** Decides what is text before the parser decodes it, or converts the HTML beside it, which takes far more than reading it. */
class Parser extends PostalMime {
  readonly texts = new Set<Part>();
  private textBytes = 0;
  /** The text part that is the text whatever name it has, since there is no other. */
  private only: Part | null | undefined;

  /** The parser asks this once for each part that holds no others. The types leave it out, as they do `root`. */
  isInlineTextNode(part: Part): boolean {
    if (this.only === undefined) {
      const texts = allParts((this as unknown as { root: Part }).root).filter(mayBeText);
      this.only = texts.every(isNamed) ? (texts[0] ?? null) : null;
    }
    if (!mayBeText(part) || (isNamed(part) && part !== this.only)) return false;
    this.textBytes += part.content?.byteLength ?? 0;
    if (this.textBytes > TEXT_BYTES_MAX) throw new UnreadableMail('The text of the message is larger than 10 MB.');
    if (!isCertain(part)) throw new UnreadableMail('The charset of the message is not known.');
    this.texts.add(part);
    return true;
  }
}

const NOT_ASCII = /[^\x00-\x7F]/g;
const hasMore = (value: string) => value.search(NOT_ASCII) >= 0;
const blur = (value: string) => value.replace(NOT_ASCII, '\uFFFD');

/**
 * The lines of the headers that are not UTF-8, as the parser gives them. It reads them as Windows-1252, which is
 * a guess, and keeps no trace of it, so they are looked up among the lines of the original.
 */
function guessedLines(original: Buffer, parts: Part[]): Set<string> {
  const guessed = new Set<string>();
  const lines = new Set(parts.flatMap((part) => part.rawHeaderLines.flatMap(({ line }) => line.split('\n'))).filter(hasMore));
  if (lines.size === 0 || isUtf8(original)) return guessed;
  // A byte is a character there, so only a line of the same length can be the one.
  const lengths = new Set(Array.from(lines, (line) => line.length));
  const decoder = new TextDecoder('windows-1252');
  for (let start = 0; start < original.length; ) {
    const next = original.indexOf(10, start);
    let end = next < 0 ? original.length : next;
    const after = end + 1;
    while (end > start && original[end - 1] === 13) end--;
    const bytes = original.subarray(start, end);
    if (lengths.has(bytes.length) && !isUtf8(bytes)) {
      const line = decoder.decode(bytes);
      if (lines.has(line)) guessed.add(line);
    }
    start = after;
  }
  return guessed;
}

interface Header { key: string; value: string; guessed: boolean }

/** A header with what is not certain in it made unreadable. For what is shown alone: it moves quotes and commas. */
const certain = ({ value, guessed }: Header) =>
  (guessed ? blur(value) : value).replace(/=\?([^?\s]+)\?[QqBb]\?[^?]*\?=/g, (word, name: string) => {
    const label = name.split('*')[0]!;
    if (knows(label)) return word;
    const read = decodeWords(word);
    return hasMore(read) || (/utf-?7/i.test(label) && read.includes('+')) ? '=?utf-8?Q?=EF=BF=BD?=' : word;
  });

/** A name that the parser took out of a header, with what is not certain in it made unreadable. */
function certainName(name: string, header: Header): string {
  if (certain(header) === header.value) return name;
  return hasMore(name) ? blur(name) : '\uFFFD';
}

/** Without its comments, which may stand anywhere and hold others (RFC 5322 3.2.2). */
function firstWord(value: string): string {
  let depth = 0;
  let kept = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char === '\\' && depth > 0) i++;
    else if (char === '(') depth++;
    else if (char === ')' && depth > 0) depth--;
    else if (depth === 0) kept += char;
  }
  return kept.trim().split(/[;\s]/, 1)[0]!.toLowerCase();
}

export async function readMail(original: Buffer): Promise<ReadMail> {
  if (original.length > MAIL_BYTES_MAX) throw new UnreadableMail('The message is larger than 40 MB.');
  for (let at = original.indexOf(10), lines = 0; at >= 0; at = original.indexOf(10, at + 1)) if (++lines > LINES_MAX) throw new UnreadableMail('The message has more than 2,000,000 lines.');
  const parser = new Parser({ forceRfc822Attachments: true, maxPartCount: 10_000, maxNestingDepth: 256, maxHeadersSize: HEADERS_BYTES_MAX });
  // Whatever goes wrong in there comes from the message, and would go wrong again.
  const email = await parser.parse(original).catch((cause: unknown) => {
    throw cause instanceof UnreadableMail ? cause : new UnreadableMail('The message could not be parsed.', { cause });
  });
  const html = email.html ? clean(email.html) : null;
  const text = clean(email.text?.trim() || html === null ? (email.text ?? '') : await textOfHtml(html));
  // The charset named is not the one written: here and there it is a bad byte, and beyond that no text.
  if ((text.match(/\uFFFD/g)?.length ?? 0) * 10 > text.length) throw new UnreadableMail('The text is not in the charset it names.');

  const { root } = parser as unknown as { root: Part };
  const parts = allParts(root);
  // A header without a charset is UTF-8 (RFC 6532). What is not is shown as unreadable, and does not take the message away.
  const guessed = guessedLines(original, parts);
  const headersOf = ({ headers, rawHeaderLines }: Part): Header[] =>
    headers.map(({ key, value }, i) => ({ key, value, guessed: guessed.size > 0 && rawHeaderLines[i]!.line.split('\n').some((line) => guessed.has(line)) }));
  const headers = headersOf(root);
  // `From :` is another field to the parser and the same one to others, so it counts as a second sender.
  const named = (name: string) => headers.filter(({ key }) => key.trim() === name);
  const values = (name: string) => named(name).map(({ value }) => value);

  // Addresses are taken from the header as it was written: whatever is changed before may make one or hide one.
  // The parser decodes encoded words after it has found them, in the names alone.
  const senders = named('from');
  const found = senders.length === 1 && sendersWritten(original) === 1 ? addressParser(senders[0]!.value) : [];
  // A domain in letters that were guessed is a guess too.
  const normalized = (address: string | undefined, header: Header) => (!address || (header.guessed && hasMore(address)) ? null : normalizeAddress(address));
  const from = found.length === 1 ? normalized(found[0]!.address, senders[0]!) : null;
  const recipients = (name: string) => named(name).flatMap((header) => addressParser(header.value, { flatten: true }).flatMap(({ address }) => normalized(address, header)?.address ?? []));
  const [subject] = named('subject');

  // The parser gives its files in the order of the parts.
  const filed = parts.filter((part) => !part.contentType.multipart && part.content && !parser.texts.has(part));
  /** RFC 2231 names a charset in the parameter, and the parser gives what it made of it. */
  const labels = (value: string) => Array.from(value.matchAll(/\*\s*=\s*"?([^'"\s;*=]+)'/g), ([, label]) => label!);
  const fileName = (name: string, part: Part) =>
    headersOf(part)
      .filter(({ key }) => /^content-(?:type|disposition)$/.test(key))
      .reduce((read, header) => (labels(header.value).every(knows) ? certainName(read, header) : blur(read)), name);

  const ids = (value = '') => sanitizeText(value).match(/<[^<>\s]+>/g) ?? [];

  const precedence = values('precedence').map(firstWord);
  return {
    from,
    fromName: (from && oneLine(certainName(found[0]!.name, senders[0]!))) || null,
    to: recipients('to'),
    cc: recipients('cc'),
    subject: subject ? oneLine(decodeWords(certain(subject))) : '',
    messageId: ids(email.messageId)[0] ?? null,
    references: [...new Set([...ids(email.inReplyTo), ...ids(email.references).reverse()])].slice(0, REFERENCES_MAX),
    text,
    html,
    files: email.attachments.map(({ filename, mimeType, disposition, related, contentId, content }, i) => ({
      name: oneLine(fileName(filename ?? '', filed[i]!)) || (mimeType === 'message/rfc822' ? 'message.eml' : 'file'),
      declaredType: oneLine(mimeType),
      contentId: oneLine(contentId ?? '').replace(/^<|>$/g, '').trim() || null,
      inline: disposition === 'inline' || related === true,
      bytes: Buffer.from(content as ArrayBuffer),
    })),
    automatic: values('auto-submitted').map(firstWord).some((word) => word !== '' && word !== 'no') || precedence.some((word) => word === 'bulk' || word === 'junk'),
    list: precedence.includes('list') || headers.some(({ key }) => key.startsWith('list-')),
    language: canonicalLocale((values('content-language')[0] ?? '').split(',')[0]!.trim()),
  };
}
