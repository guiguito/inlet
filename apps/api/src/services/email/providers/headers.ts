/**
 * Headers an adapter writes (EM-245). Whatever a name holds, the mailbox after it is the only
 * address of the header: quotes, commas, brackets and line breaks in a name are text.
 */

/** RFC 2047: at most 75 characters each, UTF-8 cut between characters. */
function encodedWords(text: string): string {
  const words: string[] = [];
  let chunk = '';
  const flush = () => {
    if (chunk !== '') words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
    chunk = '';
  };
  for (const char of text) {
    if (Buffer.byteLength(chunk + char, 'utf8') > 45) flush();
    chunk += char;
  }
  flush();
  return words.join(' ');
}

const clean = (text: string): string => text.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim();

/** `"Ada, Countess" <ada@example.com>`, or the address alone without a name. `address` was read by `normalizeAddress`. */
export function mailbox(name: string | null, address: string): string {
  const text = clean(name ?? '');
  if (text === '') return address;
  return `${/^[\x20-\x7E]*$/.test(text) ? `"${text.replace(/["\\]/g, '\\$&')}"` : encodedWords(text)} <${address}>`;
}

/** A subject or another text header, for a provider that takes raw headers. */
export const headerText = (text: string): string => (/^[\x20-\x7E]*$/.test(clean(text)) ? clean(text) : encodedWords(clean(text)));
