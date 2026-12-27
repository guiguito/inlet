import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import PostalMime, { addressParser, decodeWords } from 'postal-mime';
import { sanitizeText } from '@inlet/shared';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';

/**
 * An original message, as a stranger sent it, to what Inlet keeps of it. Pure: no database, no network.
 * Everything here is what the sender wrote, the sender included: whether it is true is the provider's
 * verdict (SU-055), and one written in the headers is not read.
 */

/** What Amazon SES delivers at most. */
export const MAIL_BYTES_MAX = 40 * 1024 * 1024;
/** 40 MB of files is half a million lines. The parser takes a time for each, and forty million empty ones took four seconds. */
const LINES_MAX = 2_000_000;
/** The text and the HTML together. Images written into the HTML count; what is beyond is nothing to read. */
const TEXT_BYTES_MAX = 10 * 1024 * 1024;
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
}

/** What is used of a part, which the types of postal-mime leave out: it says nowhere else which charset a part names. */
interface Part {
  childNodes: Part[];
  headers: { key: string; value: string }[];
  contentType: { parsed: { value: string; params: Record<string, string> }; multipart: string | false };
  contentDisposition: { parsed: { value: string } };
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

/** One line, and nothing that is not seen or that writes what stands beside it backwards. */
const oneLine = (value: string) => clean(value).replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').replace(/[\p{Cc}\s]+/gu, ' ').trim();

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

export async function readMail(original: Buffer): Promise<ReadMail> {
  if (original.length > MAIL_BYTES_MAX) throw new UnreadableMail('The message is larger than 40 MB.');
  for (let at = original.indexOf(10), lines = 0; at >= 0; at = original.indexOf(10, at + 1)) if (++lines > LINES_MAX) throw new UnreadableMail('The message has more than 2,000,000 lines.');
  const parser = new PostalMime({ forceRfc822Attachments: true, maxPartCount: 10_000, maxNestingDepth: 256, maxHeadersSize: 2 * 1024 * 1024 });
  // Whatever goes wrong in there comes from the message, and would go wrong again.
  const email = await parser.parse(original).catch((cause: unknown) => {
    throw new UnreadableMail('The message could not be parsed.', { cause });
  });

  const parts = allParts((parser as unknown as { root: Part }).root);
  const isText = ({ contentType, contentDisposition }: Part) => /^text\/(?:plain|html)$/.test(contentType.parsed.value) && contentDisposition.parsed.value !== 'attachment';
  const texts = parts.filter(isText);
  if (texts.reduce((sum, { content }) => sum + (content?.byteLength ?? 0), 0) > TEXT_BYTES_MAX) throw new UnreadableMail('The text of the message is larger than 10 MB.');
  if (!texts.every(isCertain)) throw new UnreadableMail('The charset of the message is not known.');
  const html = email.html ? clean(email.html) : null;
  const text = clean(email.text?.trim() || html === null ? (email.text ?? '') : await textOfHtml(html));
  // The charset named is not the one written: here and there it is a bad byte, and beyond that no text.
  if ((text.match(/\uFFFD/g)?.length ?? 0) * 10 > text.length) throw new UnreadableMail('The text is not in the charset it names.');

  // A header without a charset is UTF-8 (RFC 6532), and the parser guesses where it is not. What was guessed
  // is shown as unreadable, and does not take the message away.
  const unmarked = isUtf8(original);
  const certain = (value: string) =>
    (unmarked ? value : value.replace(/[^\x00-\x7F]/g, '\uFFFD')).replace(/=\?([^?\s]+)\?[QqBb]\?[^?]*\?=/g, (word, label: string) => (knows(label.split('*')[0]!) ? word : '=?utf-8?Q?=EF=BF=BD?='));
  const areNamesCertain = parts.every(({ headers }) =>
    headers.every(({ key, value }) => !/^content-(?:type|disposition)$/.test(key) || (certain(value) === value && Array.from(value.matchAll(/\*\s*=\s*"?([^'"\s;*=]+)'/g)).every(([, label]) => knows(label!)))),
  );

  // `From :` is another field to the parser and the same one to others, so it counts as a second sender.
  const values = (name: string) => email.headers.filter(({ key }) => key.trim() === name).map(({ value }) => value);
  const senders = values('from').flatMap((value) => addressParser(certain(value)));
  const sender = values('from').length === 1 && senders.length === 1 ? senders[0]! : null;
  const from = sender?.address ? normalizeAddress(sender.address) : null;
  const recipients = (name: string) => values(name).flatMap((value) => addressParser(certain(value), { flatten: true })).flatMap(({ address }) => normalizeAddress(address ?? '')?.address ?? []);
  const ids = (value = '') => sanitizeText(value).match(/<[^<>\s]+>/g) ?? [];

  const precedence = values('precedence').map((value) => value.trim().toLowerCase());
  return {
    from,
    fromName: (from && oneLine(sender!.name)) || null,
    to: recipients('to'),
    cc: recipients('cc'),
    subject: oneLine(decodeWords(certain(values('subject')[0] ?? ''))),
    messageId: ids(email.messageId)[0] ?? null,
    references: [...new Set([...ids(email.inReplyTo), ...ids(email.references).reverse()])].slice(0, REFERENCES_MAX),
    text,
    html,
    files: email.attachments.map(({ filename, mimeType, disposition, related, contentId, content }) => ({
      name: oneLine(areNamesCertain ? (filename ?? '') : (filename ?? '').replace(/[^\x00-\x7F]/g, '\uFFFD')) || (mimeType === 'message/rfc822' ? 'message.eml' : 'file'),
      declaredType: mimeType,
      contentId: contentId?.replace(/^[<\s]+|[>\s]+$/g, '') || null,
      inline: disposition === 'inline' || related === true,
      bytes: Buffer.from(content as ArrayBuffer),
    })),
    automatic:
      values('auto-submitted').some((value) => !/^(?:no)?$/i.test(value.split(/[;(\s]/)[0]!)) || precedence.some((value) => value === 'bulk' || value === 'junk'),
    list: precedence.includes('list') || email.headers.some(({ key }) => key.startsWith('list-')),
  };
}
