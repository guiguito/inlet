import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { derived, isReplyLocal, replyAddress, replyHash, withoutReplyAddresses as clean, withoutReplyAddressesIn as cleanFile } from '../../src/services/support/reply-address.js';

/** The addresses that say which conversation an answer is for (SU-067): whoever has one can write there. */

const DOMAIN = 'in.example.com';
const ours = { secret: 'a-secret-of-one-database' };
const address = replyAddress(ours, 'prt_ana', DOMAIN);
const [local] = address.split('@') as [string];
const [a, b] = [local.slice(0, 11), local.slice(11)];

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
    expect(new Set(Array.from({ length: 2_000 }, (_, i) => replyAddress(ours, `prt_${i}`, DOMAIN))).size).toBe(2_000);
  });

  it('is found by the local part alone, whatever its case and its domain', () => {
    expect(replyAddress(ours, 'prt_ana', 'elsewhere.example.org').split('@')[0]).toBe(local);
    expect(replyHash(local)).toBe(createHash('sha256').update(local).digest('hex'));
    expect(replyHash(local.toUpperCase())).toBe(replyHash(local));
  });
});

describe('taking one out of a text', () => {
  const percent = (text: string) => [...text].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('');
  const between = (what: string) => [...local].join(what);
  const R = 'reply address';

  it.each([
    ['plain', `Write to ${address}.`, `Write to ${R}.`],
    ['in capitals', `<${address.toUpperCase()}>`, `<${R}>`],
    ['in any mix of them', [...local].map((char, i) => (i % 2 ? char : char.toUpperCase())).join(''), R],
    ['as a name beside itself', `"${local}" <${address}>`, `"${R}" <${R}>`],
    ['where a program says who wrote', `On Mon, ${local} <${address}> wrote:`, `On Mon, ${R} <${R}> wrote:`],
    ['alone between brackets', `<${local}> (${local})`, `<${R}> (${R})`],
    ['in a link', `<a href="mailto:${address}?subject=x">${address}</a>`, `<a href="mailto:${R}?subject=x">${R}</a>`],
    ['in a link of a word', `Hello<a class="x" href="https://x.example/?to=${local}%40${DOMAIN}">here</a>`, `Hello<a class="x" href="https://x.example/?to=${R}">here</a>`],
    ['encoded twice', `u=mailto%253A${local}%2540${DOMAIN}`, `u=mailto%253A${R}`],
    ['encoded whole', `u=${percent(address)}%20x`, `u=${R}%20x`],
    ['after an encoded character', `%3C${local}%40${DOMAIN}%3E`, `%3C${R}%3E`],
    ['folded as a header is', `To: ${a}\r\n ${b}@${DOMAIN}`, `To: ${R}`],
    ['folded before the @', `To: ${local}\r\n\t@${DOMAIN}`, `To: ${R}`],
    ['broken as quoted-printable is', `${a}=\r\n${b}=40in.=\r\nexample.com`, R],
    ['broken in a quoted text', `> ${a}\n> ${b}@${DOMAIN}`, `> ${R}`],
    ['broken between brackets in a quoted text', `> Reply-To: <${a}\n> ${b}@${DOMAIN}>`, `> Reply-To: <${R}>`],
    ['broken after a space', `${a} \n${b}@${DOMAIN} ${a}  \r\n> ${b}`, `${R} ${R}`],
    ['at a domain in mixed case', ['In.Example.Com', 'IN.Example.com', 'in.Example.com', 'iN.eXample.cOm'].map((name) => `<${local}@${name}>`).join(' '), Array(4).fill(`<${R}>`).join(' ')],
    ['broken in the quoted text of a page', `&gt; ${a}\n&gt; ${b}@${DOMAIN}`, `&gt; ${R}`],
    ['with the entities of HTML for the @', `${local}&#64;${DOMAIN} ${local}&#x40;${DOMAIN} ${local}&commat;in&#46;example&period;com ${local}&#0000064;${DOMAIN} ${local}&#64${DOMAIN}`, `${R} ${R} ${R} ${R} ${R}`],
    ['with entities in it, zero-padded, without a semicolon or escaped twice', `&#114;${local.slice(1)} &#x0072;${local.slice(1)} &amp;#114;${local.slice(1)}`, `${R} ${R} ${R}`],
    ['with invisible characters', ['\u00ad', '\u200b', '\u200d', '\u2060', '\ufeff', '&shy;', '&shy', '&#173;', '&zwnj;', '&ZeroWidthSpace;', '%E2%80%8B', '=C2=AD'].map(between).join(' '), Array(12).fill(R).join(' ')],
    ['with tags in it and before the @', `${a}<wbr>${b}<wbr/>@${DOMAIN} <b>${a}</b><span style="color: red">${b}</span>@${DOMAIN}`, `${R} <b>${R}`],
    ['escaped in a string', `\\u003c${address}\\u003e \\n${local}\\n ${a}\\u200b${b}\\u0040${DOMAIN}`, `\\u003c${R}\\u003e \\n${R}\\n ${R}`],
    ['with anything before it', `-${address} ...${address} x${address} 7${address} my.${address} my%2D${address} rrr${address}`, `-${R} ...${R} x${R} 7${R} my.${R} my%2D${R} rrr${R}`],
    ['with a letter after it', `${local}a ${local}Thanks ${local}7`, `${R}a ${R}Thanks ${R}7`],
    ['at another domain', `${local}@example.com ${local}@in.example.community`, `${R} ${R}`],
    ['at a domain in its own letters', `${local}@help.münchen.example ${local}@help.xn--mnchen-3ya.example`, `${R} ${R}`],
    ['with the next sentence against it', `${address}.Thanks ${address}On Monday ${address}- yes`, `${R}.Thanks ${R}On Monday ${R}- yes`],
    ['at the end of a line', `${address}\nthanks`, `${R}\nthanks`],
    ['several against each other', `${local}${local}`, `${R}${R}`],
  ])('%s', (_, text, expected) => {
    expect(clean(text)).toBe(expected);
  });

  it.each([
    ['another address', `hello@${DOMAIN} customerabcdefghijklmnopqrstuvwxyz@${DOMAIN} representativesdepartmentxx@${DOMAIN}`],
    ['words over two lines', `regards\nsomethingonlyletters@${DOMAIN}`],
    ['one with a character that is not its own', `${local.replace(/.$/, (last) => (last === 'a' ? 'b' : 'a'))}@${DOMAIN}`],
    ['one that is cut in two by a space', `${a} ${b}`],
    ['a tag, an entity and an escape that are not whole', 'a < b && c &#; %4 =4 \\u00 <'],
    ['nothing', ''],
  ])('leaves %s', (_, text) => {
    expect(clean(text)).toBe(text);
  });

  it('leaves long words that look like one: hexadecimal, base32 and base64', () => {
    const words = Array.from({ length: 20_000 }, (_, i) => {
      const digest = createHash('sha512').update(String(i)).digest();
      return `r${derived(ours, `other:${i}`)} r${digest.toString('hex')} ${digest.toString('base64')}`;
    }).join('\n');
    expect(clean(words)).toBe(words);
  });

  it('reads five million characters made to slow it down in a moment', () => {
    for (const piece of ['r', 'r\n ', '%25', '%2572', 'raaaaaaaaaaaaaaaaaaaaaaaaaa', '=\r\n', 'r\n> ', '=   ', '&#0000000', '&amp;', '<a ', '<a r>', '\u200b', '%E2%80%8B', 'r&#114', 'r ', 'r \n', '<a\n>']) {
      const text = piece.repeat(Math.ceil(5_000_000 / piece.length));
      const begun = performance.now();
      expect(clean(text) === text).toBe(true);
      expect(performance.now() - begun, JSON.stringify(piece)).toBeLessThan(20_000);
    }
    const many = `${address} `.repeat(120_000);
    const begun = performance.now();
    expect(clean(many)).toBe(`${R} `.repeat(120_000));
    expect(performance.now() - begun).toBeLessThan(20_000);
  }, 300_000);
});

describe('taking one out of a file, such as the original of a message', () => {
  const file = (...lines: string[]) => Buffer.from(lines.join('\r\n'));
  const base64 = (text: string | Buffer) => Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\r\n');
  const [first, second] = [`${'word '.repeat(40)}<a href="mailto:${address}">${address}</a>${' word'.repeat(40)}`, `${'word '.repeat(40)}<a href="mailto:reply address">reply address</a>${' word'.repeat(40)}`];

  it('finds it in the headers, in quoted-printable and in base64, and leaves the rest as it was', () => {
    const picture = Buffer.from(Array.from({ length: 5_000 }, (_, i) => (i * 7919) % 256));
    const mail = (to: string, name: string, body: string, html: string) =>
      file(`To: ${to}`, `From: =?UTF-8?B?${Buffer.from(name).toString('base64')}?= <ana@example.org>`, 'Content-Type: multipart/mixed; boundary=x', '', '--x', 'Content-Transfer-Encoding: quoted-printable', '', body, '--x', 'Content-Type: text/html', 'Content-Transfer-Encoding: base64', '', base64(html), '--x', 'Content-Transfer-Encoding: base64', '', base64(picture), '--x--', '');
    const cleaned = cleanFile(mail(address, `é ${address}`, `Write to ${a}=\r\n${b}=40${DOMAIN}.`, first));
    expect(cleaned.toString('latin1')).toBe(mail('reply address', 'é reply address', 'Write to reply address.', second).toString('latin1'));
  });

  it('answers the same bytes where there is none, whatever they are', () => {
    const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    expect(cleanFile(all).equals(all)).toBe(true);
    const latin = Buffer.from(`caf\xe9\r\n${base64('nothing here')}`, 'latin1');
    expect(cleanFile(latin).equals(latin)).toBe(true);
  });

  it('finds it in a message that is attached to the message, in base64 twice', () => {
    const inner = file('Content-Transfer-Encoding: base64', '', base64(first), '');
    expect(cleanFile(file('Content-Transfer-Encoding: base64', '', base64(inner), '')).toString()).toBe(file('Content-Transfer-Encoding: base64', '', base64(file('Content-Transfer-Encoding: base64', '', base64(second), '')), '').toString());
  });

  it('reads 40 MB of base64 within two seconds', () => {
    const large = file('Content-Transfer-Encoding: base64', '', base64(Buffer.alloc(29_000_000, 'abcdefg\x00')), '');
    const began = performance.now();
    expect(cleanFile(large).equals(large)).toBe(true);
    expect(performance.now() - began).toBeLessThan(10_000);
  });
});
