import { createHmac } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import type { SupportDatabaseRow } from '../../db/schema.js';
import { sha256 } from '../../lib/crypto.js';

/**
 * Reply addresses (SU-067). Whoever has one can write into its conversation, so it is computed when an email leaves and
 * stored as a hash alone; nothing shows, logs or exports one, and what comes back quoting it goes through `withoutReplyAddresses`.
 */

type Holder = Pick<SupportDatabaseRow, 'secret'>;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** 26 characters of base32, of 130 bits, under the secret of the database. `what` keeps apart what is derived for one purpose from another. */
export function derived({ secret }: Holder, what: string): string {
  const digest = createHmac('sha256', secret).update(what).digest();
  const bits = [...digest].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: 26 }, (_, i) => BASE32[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('');
}

export const replyAddress = (database: Holder, participantId: string, domain: string): string => `r${derived(database, `reply:${participantId}`)}@${domain}`;

/** `support_participants.reply_hash`: of the local part alone, so that an answer finds its person when the receiving domain of the link has changed since. */
export const replyHash = (localPart: string): string => sha256(localPart.toLowerCase());

/** Whether it has the form of one. No support address may. */
export const isReplyLocal = (localPart: string): boolean => /^r[a-z2-7]{26}$/i.test(localPart);

// --- Taking them out ---------------------------------------------------------------------------------

/** What a link or quoted-printable writes for a character: `%40`, `%2540`, `=40`. */
const escaped = (codes: string) => `[%=](?:25){0,3}(?:${codes})`;
/** Where a header, quoted-printable or a quoted text goes on to the next line. */
const FOLD = String.raw`(?:=?\r?\n[ \t]*(?:>[ \t]*)*)?`;
const CHARACTER = `(?:[a-z2-7]|${escaped('3[2-7]|[46][1-9a-f]|[57][0-9a]')})`;
const written = (char: string): string => {
  const code = char.codePointAt(0)!;
  const encoded = [...Buffer.from(char)].map((byte) => escaped(byte.toString(16).padStart(2, '0'))).join('');
  const literal = /[a-z0-9]/i.test(char) ? char : `\\u{${code.toString(16)}}`;
  const named = { '@': '|&commat;', '.': '|&period;' }[char] ?? '';
  return `(?:${literal}|${encoded}|&#${code};|&#x${code.toString(16)};${named})`;
};
/** Not in the middle of a longer address. What else may stand in one, such as a quote or an underscore, is taken for what is around it. */
const BEGINS = String.raw`(?<![a-z0-9.+\-])`;
/** Such as `%3C`, whose last letter is none of an address. */
const AFTER_ENCODED = String.raw`(?<=[%=](?:25){0,3}(?!3[0-9]|[46][1-9a-f]|[57][0-9a]|2[bde])[0-9a-f]{2})`;

/**
 * Every reply address of this domain becomes "reply address", in any case, folded or percent-encoded. The domain is that of the link
 * when it was written: for a message that arrived, the one it arrived at. Text alone: what is in base64 is decoded first.
 */
export function withoutReplyAddresses(text: string, domain: string): string {
  const names = [...new Set([domain, domainToUnicode(domain) || domain])].map((name) => [...name].map(written).join(FOLD)).join('|');
  const address = new RegExp(`(?:${BEGINS}|${AFTER_ENCODED})((?:r|${escaped('[57]2')})${`${FOLD}${CHARACTER}`.repeat(26)})${FOLD}${written('@')}${FOLD}(?:${names})(?![a-z0-9-])`, 'giu');
  // The words of one line and an address on the next may have the right length together. One in two hundred of ours has no digit, and is let through when it is broken so.
  return text.replace(address, (found, local: string) => (local.includes('\n') && !/[2-7]/.test(local) ? found : 'reply address'));
}
