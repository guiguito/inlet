import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isReplyLocal, replyAddress, replyHash, withoutReplyAddresses } from '../../src/services/support/reply-address.js';

/** The addresses that say which conversation an answer is for (SU-067): whoever has one can write there. */

const DOMAIN = 'in.example.com';
const ours = { secret: 'a-secret-of-one-database' };
const address = replyAddress(ours, 'prt_ana', DOMAIN);
const [local] = address.split('@') as [string];

describe('deriving one', () => {
  it('is the letter r and 26 characters of base32 in lower case, the same each time', () => {
    expect(address).toMatch(/^r[a-z2-7]{26}@in\.example\.com$/);
    expect(replyAddress(ours, 'prt_ana', DOMAIN)).toBe(address);
    expect(isReplyLocal(local)).toBe(true);
    for (const other of ['hello', 'r', `${local}a`, `x${local}`, local.replace(/.$/, '1')]) expect(isReplyLocal(other)).toBe(false);
  });

  it('is another for another person, and for another database', () => {
    const all = [address, replyAddress(ours, 'prt_ben', DOMAIN), replyAddress({ secret: 'another' }, 'prt_ana', DOMAIN)];
    expect(new Set(all).size).toBe(3);
  });

  it('is found by the local part alone, whatever its case and its domain', () => {
    expect(replyAddress(ours, 'prt_ana', 'elsewhere.example.org').split('@')[0]).toBe(local);
    expect(replyHash(local)).toBe(createHash('sha256').update(local).digest('hex'));
    expect(replyHash(local.toUpperCase())).toBe(replyHash(local));
    expect(replyHash(local)).not.toContain(local);
  });
});

describe('taking one out of a text', () => {
  const clean = (text: string) => withoutReplyAddresses(text, DOMAIN);
  const percent = (text: string) => [...text].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('');
  const half = `${local.slice(0, 11)}\r\n ${local.slice(11)}@${DOMAIN}`;

  it.each([
    ['plain', `Write to ${address}.`, 'Write to reply address.'],
    ['in capitals', `<${address.toUpperCase()}>`, '<reply address>'],
    ['twice', `${address}, ${address}`, 'reply address, reply address'],
    ['as the header of a quoted message', `Reply-To: "Harbour" <${address}>`, 'Reply-To: "Harbour" <reply address>'],
    ['in a link', `<a href="mailto:${address}?subject=x">`, '<a href="mailto:reply address?subject=x">'],
    ['with its @ encoded', `https://x.example/?to=${local}%40${DOMAIN}&a=1`, 'https://x.example/?to=reply address&a=1'],
    ['encoded twice', `u=mailto%253A${local}%2540${DOMAIN}`, 'u=mailto%253Areply address'],
    ['encoded whole', `u=${percent(address)}%20x`, 'u=reply address%20x'],
    ['after an encoded character', `%3C${local}%40${DOMAIN}%3E`, '%3Creply address%3E'],
    ['folded as a header is', `To: ${half}`, 'To: reply address'],
    ['folded before the @', `To: ${local}\r\n\t@${DOMAIN}`, 'To: reply address'],
    ['broken as quoted-printable is', `${local.slice(0, 5)}=\r\n${local.slice(5)}=40in.=\r\nexample.com`, 'reply address'],
    ['broken in a quoted text', `> ${local.slice(0, 9)}\n> ${local.slice(9)}@${DOMAIN}`, '> reply address'],
    ['as HTML writes it', `${local}&#64;${DOMAIN} ${local}&#x40;${DOMAIN} ${local}&commat;in&#46;example&period;com`, 'reply address reply address reply address'],
    ['between quotes and marks', `'${address}' _${address}_ *${address}* \`${address}\``, "'reply address' _reply address_ *reply address* `reply address`"],
    ['with the next sentence against it', `${address}.Thanks`, 'reply address.Thanks'],
  ])('%s', (_, text, expected) => {
    expect(clean(text)).toBe(expected);
    expect(clean(text).toLowerCase()).not.toContain(local);
  });

  it.each([
    ['another address of the domain', `hello@${DOMAIN}`],
    ['one that is longer', `x${local}@${DOMAIN} ${local}a@${DOMAIN} my.${local}@${DOMAIN} my-${local}@${DOMAIN} my%2D${local}@${DOMAIN}`],
    ['words that end like one', `customer${'abcdefghijklmnopqrstuvwxyz'}@${DOMAIN}`],
    ['a letter that is not base32', `${local.replace(/.$/, '1')}@${DOMAIN}`],
    ['one of another domain', `${local}@example.com ${local}@in.example.community ${local}@xin.example.com`],
    ['a dot that is another character', `${local}@inxexample.com`],
    ['a line of words before another address', `regards\nsomethingonlyletters@${DOMAIN}`],
    ['nothing', ''],
  ])('leaves %s', (_, text) => {
    expect(clean(text)).toBe(text);
  });

  it('knows a domain written in its own letters', () => {
    expect(withoutReplyAddresses(`${local}@help.münchen.example ${local}@help.xn--mnchen-3ya.example`, 'help.xn--mnchen-3ya.example')).toBe('reply address reply address');
  });

  it('reads five million characters made to slow it down in a moment', () => {
    for (const piece of ['r', 'r\n ', '%25', '%2572', 'raaaaaaaaaaaaaaaaaaaaaaaaaa', '=\r\n', 'r\n> ']) {
      const text = piece.repeat(Math.ceil(5_000_000 / piece.length));
      const begun = performance.now();
      expect(withoutReplyAddresses(text, DOMAIN)).toBe(text);
      expect(performance.now() - begun, JSON.stringify(piece)).toBeLessThan(3_000);
    }
  });
});
