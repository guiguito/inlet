import { normalizeAddress } from '@inlet/shared/email';
import { subjectFrom } from '@inlet/shared/support-core';
import { cleanName, isExecutable } from '../../src/services/email/attachments.js';
import { nameIn } from '../../src/services/email/inbound/mail.js';
import { foldAt, quoteIn } from '../../src/services/email/inbound/quoted.js';
import { readMail, UnreadableMail } from '../../src/services/email/inbound/read.js';
import { typeOf } from '../../src/services/support/files.js';
import { quotesOf } from '../../src/services/support/quoting.js';
import { withoutReplyAddresses, withoutReplyAddressesIn } from '../../src/services/support/reply-address.js';

/**
 * What a stranger may write to stop the one process that serves everybody: a short text over and over, with something after it that keeps a pattern from matching, at the
 * largest size that `readMail` lets through. Every function that reads a stranger's mail is here, and a new one is added.
 */

const PIECES = [
  '.', ' ', '. ', '\t', '\n', ' \n', '\n ', '\r\n', '\u00a0', '>', '> ', '\n>', '\n> ', '>\n>', '<', '<a', '<a ', '<a\n', '<!--', '</', '<>', '"', '\\"', '"\\', '\'', '(', ')', '()', '[', '@', 'a@', '@a.', ',', ';', ':', ': ', '=', '==',
  '=?', '?=', '=?a?Q?b?=', '=?a?Q?b?= ', '=?utf-8?B?4pyT?= ', '&', '&#0', '&#x', '&amp;', '%', '%25', '-', '-- \n', '--', '_', '__ ', '*', '*=', 'a', 'a ', 'aaaa. ', 'A', '0', '0:', '9:00 ', 'é', 'e\u0301', '\u0301', '\u0301\u0316', '\u200b', '\u202e', '\ufeff', '한', 'の', '\ufdfa', '😀',
  'On ', 'wrote:\n', 'On a 1 wrote:\n', 'From: a\n', 'From: a\nSent: b\n', '-----\n', 'http://a ', '(http:', 'a\n\n', '\\', '/', 'r', 'raaaaaaaaaaaaaaaaaaaaaaaaaa', 'YWJj\n', '\u0000',
];
/** Two thousand blanks for each tag: as many as one is looked through for. */
const TAGGED = `<a${' '.repeat(1_990)}`;
const DISTINCT = (length: number) => Array.from({ length }, (_, i) => String.fromCodePoint(0x4e00 + (i % 20_000))).join('');
const CHARSETS = (length: number) => { let text = ''; for (let i = 0; text.length < length; i += 1) text += `=?x${i}?Q?=E9?= `; return text; };

const fill = (piece: string, length: number): string => piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
/** One at a time: all of them at once would be more memory than the process has. */
export function* hostileTexts(length: number): Generator<[string, string]> {
  for (const piece of [...PIECES, TAGGED]) {
    const text = fill(piece, length);
    const name = JSON.stringify(piece.length > 40 ? `${piece.slice(0, 6)}…` : piece);
    yield [`${name}, then a letter`, `${text}a`];
    yield [`a letter, then ${name}`, `a${text}`];
  }
  yield ['20,000 letters of a script', DISTINCT(length)];
  yield ['a charset for each word', CHARSETS(length)];
}

const HEADERS = 1_900_000;
const mail = (head: string, body = 'Hello.') => Buffer.from(`${head}\r\n\r\n${body}`);
/** In a header, a line break would end it: each is a fold. */
const folded = (text: string) => text.replace(/\r?\n|\r/g, '\r\n ');
const file = (name: string) => ({ filename: name, contentType: 'text/plain', content: Buffer.from('Hello.') });

type Reader = { what: string; length: number; read: (text: string) => unknown };
export const READERS: readonly Reader[] = [
  { what: 'cleanName', length: 1_000_000, read: cleanName },
  { what: 'isExecutable', length: 1_000_000, read: (text) => isExecutable(file(text)) },
  { what: 'typeOf', length: 10_000_000, read: (text) => typeOf(Buffer.from(text)) },
  { what: 'normalizeAddress, the domain', length: HEADERS, read: (text) => normalizeAddress(`a@${text}`) },
  { what: 'normalizeAddress, before the @', length: HEADERS, read: (text) => normalizeAddress(`${text}@example.com`) },
  { what: 'nameIn', length: 1_000, read: nameIn },
  { what: 'subjectFrom', length: 10_000_000, read: subjectFrom },
  { what: 'foldAt', length: 999_990, read: (text) => foldAt(text) },
  { what: 'foldAt, above a quote', length: 900_000, read: (text) => foldAt(`Yes.\n${text}\nOn Mon, Dec 28, 2026 at 9:00 AM Ada wrote:\n> Hello`) },
  { what: 'quoteIn', length: 50_000, read: quoteIn },
  {
    what: 'quotesOf', length: 50_000,
    read: async (text) => {
      const theirs = { text: 'Yes please', foldedText: text };
      const said = await quotesOf([theirs, { text, foldedText: null }], [{ text, foldedText: `On Mon, Dec 28, 2026 at 9:00 AM Bo wrote:\n> ${text}` }], 'ada@example.org', ['Ada Lovelace'], ['Bo']);
      await said({ text, foldedText: `> ada@example.org ${text}`, isCut: false });
      return said({ text: `${text}\nAda Lovelace <ada@example.org> ${text}:`, foldedText: '> ada@example.org', isCut: false });
    },
  },
  { what: 'withoutReplyAddresses', length: 10_000_000, read: withoutReplyAddresses },
  { what: 'withoutReplyAddressesIn', length: 40_000_000, read: (text) => withoutReplyAddressesIn(Buffer.from(text)) },
  { what: 'readMail, From', length: HEADERS / 3, read: (text) => readMail(mail(`From: ${folded(text)} <ana@example.org>`)) },
  { what: 'readMail, From, the domain', length: HEADERS / 3, read: (text) => readMail(mail(`From: ana@${folded(text)}`)) },
  { what: 'readMail, To and Cc', length: HEADERS / 6, read: (text) => readMail(mail(`To: ${folded(text)}\r\nCc: ${folded(text)}`)) },
  { what: 'readMail, Subject', length: HEADERS / 3, read: (text) => readMail(mail(`Subject: ${folded(text)}`)) },
  { what: 'readMail, Message-ID and References', length: HEADERS / 9, read: (text) => readMail(mail(`Message-ID: ${folded(text)}\r\nReferences: ${folded(text)}\r\nIn-Reply-To: ${folded(text)}`)) },
  { what: 'readMail, the other headers that are read', length: HEADERS / 12, read: (text) => readMail(mail(`Auto-Submitted: ${folded(text)}\r\nPrecedence: ${folded(text)}\r\nContent-Language: ${folded(text)}\r\nDate: ${folded(text)}`)) },
  { what: 'readMail, Content-Type', length: HEADERS / 3, read: (text) => readMail(mail(`Content-Type: ${folded(text)}`)) },
  { what: 'readMail, a file name', length: HEADERS / 3, read: (text) => readMail(mail(`Content-Type: application/pdf\r\nContent-Disposition: attachment; filename="${folded(text)}"`)) },
  { what: 'readMail, a file name in RFC 2231', length: HEADERS / 3, read: (text) => readMail(mail(`Content-Type: application/pdf\r\nContent-Disposition: attachment; filename*=${folded(text)}`)) },
  { what: 'readMail, the text', length: 3_400_000, read: (text) => readMail(mail('Content-Type: text/plain; charset=utf-8', text)) },
  { what: 'readMail, flowed text', length: 3_400_000, read: (text) => readMail(mail('Content-Type: text/plain; charset=utf-8; format=flowed', text)) },
  { what: 'readMail, the HTML', length: 3_400_000, read: (text) => readMail(mail('Content-Type: text/html; charset=utf-8', text)) },
  { what: 'readMail, quoted-printable', length: 3_400_000, read: (text) => readMail(mail('Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable', text)) },
  { what: 'readMail, base64', length: 3_400_000, read: (text) => readMail(mail('Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64', text)) },
];

/** Milliseconds. A message that is refused at once is as good as one that is read; any other error is a fault, and keeps the message in the queue for a day. */
export async function timeOf({ read }: Reader, text: string): Promise<number> {
  const began = performance.now();
  try {
    await read(text);
  } catch (error) {
    if (!(error instanceof UnreadableMail)) throw error;
  }
  return performance.now() - began;
}
