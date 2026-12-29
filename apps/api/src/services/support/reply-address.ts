import { createHmac } from 'node:crypto';
import type { SupportDatabaseRow } from '../../db/schema.js';
import { sha256 } from '../../lib/crypto.js';

/**
 * Reply addresses (SU-067). Whoever has one can write into its conversation, so it is computed when an email leaves and
 * stored as a hash alone; nothing shows, logs or exports one, and what comes back quoting it goes through `withoutReplyAddresses`.
 */

type Holder = Pick<SupportDatabaseRow, 'secret'>;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** 26 characters of base32, 130 bits, under the secret of the database; a reply address keeps 22 of them, 110 bits. `what` keeps apart what is derived for one purpose from another. */
export function derived({ secret }: Holder, what: string): string {
  const digest = createHmac('sha256', secret).update(what).digest();
  const bits = [...digest].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: 26 }, (_, i) => BASE32[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('');
}

const KEYED = 22;
/** Four characters that anybody can compute from the 22 before them: by these a text tells an address of ours from another long word. Cheap, since a text may hold millions of candidates. */
function checkOf(code: (i: number) => number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < KEYED; i += 1) hash = Math.imul(hash ^ code(i), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d);
  return (hash ^ (hash >>> 12)) >>> 12;
}
const checkCode = (check: number, i: number): number => BASE32.charCodeAt((check >>> (15 - 5 * i)) & 31);

/** `r`, 110 bits under the secret of the database, and their check. In this form whatever lets its holder act is found again, and taken out (`withoutReplyAddresses`): the token of a rating link has it too. */
export function secretWord(database: Holder, what: string): string {
  const keyed = derived(database, what).slice(0, KEYED);
  const check = checkOf((i) => keyed.charCodeAt(i));
  return `r${keyed}${String.fromCharCode(...[0, 1, 2, 3].map((i) => checkCode(check, i)))}`;
}
export const replyAddress = (database: Holder, participantId: string, domain: string): string => `${secretWord(database, `reply:${participantId}`)}@${domain}`;

/** `support_participants.reply_hash`: of the local part alone, so that an answer finds its person when the receiving domain of the link has changed since. */
export const replyHash = (localPart: string): string => sha256(localPart.toLowerCase());

/** Whether it has the form of one. No support address may. */
export const isReplyLocal = (localPart: string): boolean => /^r[a-z2-7]{26}$/i.test(localPart);

// --- Taking them out ---------------------------------------------------------------------------------

const LENGTH = 27;
const [R, AT, LF, CR, TAB, SPACE, GREATER, LESS] = [114, 64, 10, 13, 9, 32, 62, 60];
/** Nothing is seen there: a soft hyphen, the zero-width and directional characters, variation selectors. */
const isInvisible = (c: number): boolean => c === 0xad || c === 0x34f || c === 0x61c || c === 0x180e || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x206f) || (c >= 0xfe00 && c <= 0xfe0f) || c === 0xfeff;
const isBase32 = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 50 && c <= 55);
const lower = (c: number): number => (c >= 65 && c <= 90 ? c + 32 : c);

/** What a link, quoted-printable, HTML or a string of a program writes for a character, escaped again or not. */
const ESCAPE = /[%=](?:25|3d){0,3}([0-9a-f]{2})|(=[ \t]*\r?\n)|&(?:amp;){0,3}(?:#0*(\d{1,7});?|#x0*([0-9a-f]{1,6});?|(shy);?|([a-z]{2,16});)|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/iy;
const NEXT_BYTE = /[%=](?:25|3d){0,3}([89ab][0-9a-f])/iy;
const NAMED: Record<string, number> = { commat: AT, period: 46, gt: GREATER, newline: LF, tab: TAB, nbsp: 0xa0, zwnj: 0x200c, zwj: 0x200d, lrm: 0x200e, rlm: 0x200f, zerowidthspace: 0x200b, nobreak: 0x2060 };
/** A `>` that begins a line is the mark of a quoted text, and ends no tag. Asked once there is one: before it, it would be asked at each of two thousand blanks, of all the blanks before. */
const TAG = /<(?:!--|\/?[a-z])[^<>]{0,2000}>(?<!\n[ \t]*>)/iy;

/** The character at `at`, and where the next one begins. */
type Unit = { code: number; next: number };
function readUnit(text: string, at: number, unit: Unit): void {
  unit.code = text.charCodeAt(at);
  unit.next = at + 1;
  if (unit.code !== 37 && unit.code !== 61 && unit.code !== 38 && unit.code !== 92) return;
  ESCAPE.lastIndex = at;
  const found = ESCAPE.exec(text);
  if (!found) return;
  unit.next = ESCAPE.lastIndex;
  const [, byte, soft, decimal, hex, shy, name, u, x] = found;
  if (soft !== undefined || shy !== undefined) unit.code = 0xad;
  else if (decimal !== undefined) unit.code = Number(decimal);
  else if (name !== undefined) unit.code = NAMED[name.toLowerCase()] ?? 0;
  else if (byte === undefined) unit.code = parseInt((hex ?? u ?? x)!, 16);
  else {
    unit.code = parseInt(byte, 16);
    // UTF-8, of which the characters that nobody sees have two or three bytes.
    const more = unit.code < 0xc2 ? 0 : unit.code < 0xe0 ? 1 : unit.code < 0xf0 ? 2 : 0;
    if (more > 0) unit.code &= more === 1 ? 0x1f : 0x0f;
    for (let i = 0; i < more; i += 1) {
      NEXT_BYTE.lastIndex = unit.next;
      const next = NEXT_BYTE.exec(text);
      if (!next) return void (unit.code = 0);
      unit.code = (unit.code << 6) | (parseInt(next[1]!, 16) & 0x3f);
      unit.next = NEXT_BYTE.lastIndex;
    }
  }
}
function tagEnd(text: string, at: number): number {
  TAG.lastIndex = at;
  return TAG.test(text) ? TAG.lastIndex : -1;
}

/** In any case; but one of two names or more in small letters ends at the first capital, which begins a word that stands against it. */
const HOST = /^@(?:[\p{Ll}\p{Lo}\p{M}\p{N}]+(?:-+[\p{Ll}\p{Lo}\p{M}\p{N}]+)*(?:\.[\p{Ll}\p{Lo}\p{M}\p{N}]+(?:-+[\p{Ll}\p{Lo}\p{M}\p{N}]+)*)+|[\p{L}\p{M}\p{N}]+(?:[.-]+[\p{L}\p{M}\p{N}]+)*)/u;
/** Where the domain ends of an address whose local part ends at `end`: there, when none follows. */
function domainEnd(text: string, end: number, to: number): number {
  const unit: Unit = { code: 0, next: end };
  let written = '';
  const ends: number[] = [];
  let line = false;
  for (let at = end; at < to && written.length < 255; at = unit.next) {
    if (written === '' && text.charCodeAt(at) === LESS && (unit.next = tagEnd(text, at)) !== -1) continue;
    readUnit(text, at, unit);
    const { code } = unit;
    if (isInvisible(code)) continue;
    // A line goes on before the @, and not in the domain, after which another begins.
    if (written === '' && (code === LF || code === CR)) line = true;
    else if (written === '' && line && isMargin(code)) continue;
    else if (written === '' ? code === AT : code === 45 || code === 46 || (code < 0x10000 && /[\p{L}\p{M}\p{N}]/u.test(String.fromCharCode(code)))) {
      written += String.fromCharCode(code);
      ends.push(unit.next);
    } else break;
  }
  const host = HOST.exec(written);
  return host ? ends[host[0].length - 1]! : end;
}
/** What a header, a quoted text or an indented one puts before the rest of a line. */
const isMargin = (c: number): boolean => c === SPACE || c === TAB || c === 0xa0 || c === GREATER;

/** Whether blanks alone are left on the line, which are then passed over. */
function endsLine(text: string, unit: Unit): boolean {
  let at = unit.next;
  while (text.charCodeAt(at) === SPACE || text.charCodeAt(at) === TAB) at += 1;
  if (text.charCodeAt(at) !== LF && text.charCodeAt(at) !== CR) return false;
  unit.next = at;
  return true;
}

function find(text: string, from: number, to: number, found: [number, number][]): void {
  const codes = new Uint8Array(32);
  const starts = new Int32Array(32);
  const unit: Unit = { code: 0, next: from };
  /** How many characters of base32 came one after the other. */
  let run = 0;
  let line = false;
  for (let at = from; at < to; at = unit.next) {
    if (text.charCodeAt(at) === LESS) {
      const end = tagEnd(text, at);
      if (end !== -1 && end <= to) {
        // A word goes on after it, and an attribute may hold a whole address.
        if (end - at > LENGTH) find(text, at + 1, end - 1, found);
        unit.next = end;
        continue;
      }
    }
    readUnit(text, at, unit);
    const code = lower(unit.code);
    if (isBase32(code)) {
      line = false;
      codes[run & 31] = code;
      starts[run & 31] = at;
      run += 1;
      const first = run - LENGTH;
      if (first < 0 || codes[first & 31] !== R) continue;
      const check = checkOf((i) => codes[(first + 1 + i) & 31]!);
      if (![0, 1, 2, 3].every((i) => codes[(first + 1 + KEYED + i) & 31] === checkCode(check, i))) continue;
      unit.next = domainEnd(text, unit.next, to);
      found.push([starts[first & 31]!, unit.next]);
      run = 0;
    } else if (code === LF || code === CR) line = true;
    else if (run > 0 && !line && (code === SPACE || code === TAB) && endsLine(text, unit)) continue;
    else if (!isInvisible(code) && !(line && isMargin(code))) {
      run = 0;
      line = false;
    }
  }
}

/**
 * Every reply address becomes "reply address", with its domain when one follows: wherever it stands, in any case, folded, escaped, or with tags and
 * characters that nobody sees in it. The local part alone is the secret, since any receiving domain of the project takes it. Its check says that it is one
 * of ours, so one long word in a million that begins with r is taken for one, and nothing else is. Text alone: what is in base64 is decoded first.
 */
export function withoutReplyAddresses(text: string): string {
  const found: [number, number][] = [];
  find(text, 0, text.length, found);
  if (found.length === 0) return text;
  let kept = '';
  let end = 0;
  for (const [from, to] of found.sort((one, other) => one[0] - other[0] || other[1] - one[1])) {
    // One in the attribute of a tag that stands in another.
    if (to <= end) continue;
    kept += `${text.slice(end, from)}reply address`;
    end = to;
  }
  return kept + text.slice(end);
}

const BASE64_LINE = /^[A-Za-z0-9+/]+={0,2}[ \t]*\r?$/;
/** What the 27 characters of a local part take in base64. */
const BASE64_MIN = 36;
/** A message attached to a message that is attached to a message. */
const DEPTH_MAX = 3;

/** One word of a header in a charset of its own. */
const ENCODED_WORD = /=\?([^?\s]+)\?([BQ])\?([^?\s]*)\?=/iy;
const BLANKS = /\s*/y;
/** What the 27 characters of a local part take there, in either encoding. */
const WORDS_MIN = 27;
/**
 * The same of the words that a header writes one after the other, in one charset and one encoding: an address may begin in one and end in the next. One word after the other, and not by one pattern
 * for all of them: a file of forty megabytes may hold four million, and what the platform keeps of each match is more memory than the process has.
 */
function inWords(text: string): string {
  const kept: string[] = [];
  let end = 0;
  const wordAt = (at: number): RegExpExecArray | null => {
    ENCODED_WORD.lastIndex = at;
    return ENCODED_WORD.exec(text);
  };
  for (let at = text.indexOf('=?'); at >= 0; ) {
    const first = wordAt(at);
    if (!first) {
      at = text.indexOf('=?', at + 1);
      continue;
    }
    const [, charset, how] = first as unknown as [string, string, string];
    let after = at + first[0].length;
    let length = first[3]!.length;
    for (;;) {
      BLANKS.lastIndex = after;
      BLANKS.test(text);
      const next = BLANKS.lastIndex > after ? wordAt(BLANKS.lastIndex) : null;
      if (!next || next[1]!.toLowerCase() !== charset.toLowerCase() || next[2]!.toLowerCase() !== how.toLowerCase()) break;
      after = next.index + next[0].length;
      length += next[3]!.length;
    }
    if (length >= WORDS_MIN) {
      const isBase64 = how.toUpperCase() === 'B';
      const contents = Array.from(text.slice(at, after).split(/\s+/), (word) => word.slice(word.lastIndexOf('?', word.length - 3) + 1, -2));
      const read = isBase64 ? Buffer.concat(contents.map((content) => Buffer.from(content, 'base64'))).toString('latin1') : contents.join('');
      const cleaned = withoutReplyAddresses(read);
      if (cleaned !== read) {
        kept.push(text.slice(end, at), `=?${charset}?${how}?${isBase64 ? Buffer.from(cleaned, 'latin1').toString('base64') : cleaned.replaceAll(' ', '_')}?=`);
        end = after;
      }
    }
    at = text.indexOf('=?', after);
  }
  return end === 0 ? text : kept.join('') + text.slice(end);
}

/**
 * The same of a file of text, or of a message as it was sent, with what it holds in base64: byte for byte, whatever its charset, and the
 * very file it was given when nothing is in it. By its lines and not by its headers, which every reader reads in a way of its own.
 *
 * ponytail: a part in base64 with a zero byte is a picture or an archive, and is not looked through. So is UTF-16, which mail does not use for text.
 */
export function withoutReplyAddressesIn(file: Buffer, depth = 0): Buffer {
  const text = file.toString('latin1');
  const kept: string[] = [];
  let changed = false;
  /** Where the text begins that was not looked through yet: an address may go over any of its lines. */
  let from = 0;
  const lookThrough = (to: number): void => {
    const part = text.slice(from, to);
    const cleaned = withoutReplyAddresses(inWords(part));
    changed ||= cleaned !== part;
    kept.push(cleaned);
  };
  const afterLine = (at: number): number => (text.indexOf('\n', at) + 1 || text.length + 1) - 1;
  for (let at = 0; at < text.length; ) {
    let end = at;
    while (end < text.length) {
      const stop = afterLine(end);
      if (!BASE64_LINE.test(text.slice(end, stop))) break;
      end = Math.min(stop + 1, text.length);
    }
    if (end - at >= BASE64_MIN) {
      const block = text.slice(at, end);
      const decoded = Buffer.from(block, 'base64');
      const isText = !decoded.includes(0);
      const cleaned = isText && depth < DEPTH_MAX ? withoutReplyAddressesIn(decoded, depth + 1) : decoded;
      if (!isText || cleaned !== decoded) {
        lookThrough(at);
        from = end;
        kept.push(cleaned === decoded ? block : inBase64(cleaned, block));
        changed ||= cleaned !== decoded;
      }
    }
    at = end > at ? end : afterLine(at) + 1;
  }
  lookThrough(text.length);
  return changed ? Buffer.from(kept.join(''), 'latin1') : file;
}

/** In lines as long as those of `like`. */
function inBase64(bytes: Buffer, like: string): string {
  const [first, ending = ''] = /^([^\s]+)[ \t]*(\r?\n)?/.exec(like)!.slice(1);
  const lines = bytes.toString('base64').match(new RegExp(`.{1,${Math.max(76, Math.min(first!.length, 998))}}`, 'g')) ?? [];
  return lines.join(ending || '\r\n') + (like.endsWith('\n') ? ending : '');
}
