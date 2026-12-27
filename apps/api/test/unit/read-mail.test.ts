import { readFileSync } from 'node:fs';
import { decodeWords } from 'postal-mime';
import { describe, expect, it } from 'vitest';
import { foldAt } from '../../src/services/email/inbound/quoted.js';
import { MAIL_BYTES_MAX, readMail, UnreadableMail } from '../../src/services/email/inbound/read.js';

/** Reading what strangers send (SU-055, SU-059, SU-060, SU-062). The people of the fixtures are invented. */

const fixture = (name: string) => readFileSync(new URL(`../fixtures/mail/${name}.eml`, import.meta.url));
const read = (name: string) => readMail(fixture(name));
const mail = (head: string, body: string | Buffer = 'Hello.') => Buffer.concat([Buffer.from(`${head}\r\n\r\n`, 'latin1'), Buffer.from(body as string)]);

describe('charsets', () => {
  it.each([
    ['iso-8859-1', 'Zoé Exemple', "Problème à l'écran", 'Bonjour,\nLa fenêtre reste fermée après la mise à jour. Où est passé le réglage ?', 'reçu détaillé.pdf'],
    ['windows-1252', 'Jörg Beispiel', 'Preis in € – „falsch“', 'Der Preis „19 €“ ist falsch – bitte prüfen…', 'Übersicht €.pdf'],
    ['iso-2022-jp', '見本太郎', '画面が開きません', 'こんにちは。\n更新の後、画面が開きません。', '領収書.pdf'],
    // 0x5C is the second byte of ソ, 能 and 表.
    ['shift_jis', '見本花子', '表示の問題', 'ソフトの表示が変です。\n能力表も見えません。', '能力表.pdf'],
    // The last two take four bytes, which GBK has not.
    ['gb18030', '示例小明', '无法打开窗口', '更新以后窗口打不开。\n姓名里有一个字：㐂 𠮷', '发票.pdf'],
  ])('reads %s in the body, the subject, the name and a file name', async (name, fromName, subject, text, file) => {
    const message = await read(name);
    expect({ ...message, text: message.text.trim() }).toMatchObject({ fromName, subject, text });
    expect(message.files.map((each) => each.name)).toEqual([file]);
    expect(message.files[0]!.bytes.toString()).toBe('%PDF-1.4\n');
  });

  it('refuses a text whose charset is not named, not known or not decoded, rather than guess', async () => {
    const latin = Buffer.from('Déjà vu', 'latin1');
    const typed = (type: string, body: Buffer) => readMail(mail(`Content-Type: ${type}`, body));
    for (const [type, body] of [
      ['text/plain', latin],
      ['text/plain; charset=cp850', latin],
      ['text/plain; charset="un?known"', latin],
      ['text/plain; charset=x-user-defined', latin],
      ['text/html', latin],
      ['text/plain; charset=utf-7', Buffer.from('D+AOk-j+AOA-')],
      ['text/plain; charset=iso-2022-kr', Buffer.from('\x1b$)C\x0e0!\x0f')],
      ['text/plain', Buffer.from('\x1b$B$3$s\x1b(B')],
      ['text/plain; charset=utf-8', Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9])],
    ] as const) await expect(typed(type, body), type).rejects.toBeInstanceOf(UnreadableMail);
  });

  it('reads what can only be one thing: UTF-8 without a name or with a wrong one, and the charset an HTML part names', async () => {
    const text = Buffer.from('Déjà vu');
    expect((await readMail(mail('Content-Type: text/plain', text))).text).toContain('Déjà vu');
    expect((await readMail(mail('Content-Type: text/plain; charset=x-unknown', text))).text).toContain('Déjà vu');
    expect((await readMail(mail('Content-Type: text/plain; charset=cp850', 'Plain'))).text).toContain('Plain');
    expect((await readMail(mail('Content-Type: text/html', Buffer.from('<meta charset="iso-8859-1"><p>Déjà vu</p>', 'latin1')))).text).toBe('Déjà vu');
    // One bad byte is shown as such, and does not take the message away.
    expect((await readMail(mail('Content-Type: text/plain; charset=utf-8', Buffer.from('A long line with one bad byte: \xe9', 'latin1')))).text).toContain('byte: �');
  });

  it('marks what it cannot read of a header, and reads the rest', async () => {
    const message = await readMail(mail([
      'From: =?cp850?Q?Zo=82?= <ana@example.org>', 'Subject: D\xe9j\xe0 vu', 'Content-Type: application/pdf', "Content-Disposition: attachment; filename*=cp850''Zo%82.pdf",
    ].join('\r\n')));
    expect(message).toMatchObject({ from: { key: 'ana@example.org' }, fromName: '�', subject: 'D�j� vu', files: [{ name: 'Zo�.pdf' }] });
  });

  it('says that it cannot read a character of Hong Kong in Big5, which Node.js gives as a private one', async () => {
    const { text } = await readMail(mail('Content-Type: text/plain; charset=big5', Buffer.concat([Buffer.from('a4a4a4e5a4a4a4e5a4a4a4e5a4a4a4e5a4a4a4e5a4a4', 'hex'), Buffer.from('9eb3', 'hex')])));
    expect(text).toMatch(/^中文中文中文中文中文中[\uFFFD丄]\s*$/);
  });

  it('can tell a charset the parser knows from one it guesses', () => {
    // `knows` of read.ts stands on this: a later version of the parser that guesses otherwise fails here.
    expect(['cp850', 'x-unknown'].map((label) => decodeWords(`=?${label}?Q?=C3=A9?= / =?${label}?Q?=E9?=`))).toEqual(['é / é', 'é / é']);
    expect(['utf-8', 'windows-1252'].map((label) => decodeWords(`=?${label}?Q?=C3=A9?= / =?${label}?Q?=E9?=`))).toEqual(['é / �', 'Ã© / é']);
  });
});

describe('the sender', () => {
  it('has no sender when From is missing, holds two addresses, or appears twice', async () => {
    for (const name of ['from-missing', 'from-two', 'from-twice']) expect(await read(name), name).toMatchObject({ from: null, fromName: null });
    for (const from of ['From: ana@example.org\r\nFrom : bob@example.net', 'From: team: ana@example.org;', 'From: ana@example.org <bob@example.net>', 'From: Ana']) {
      expect((await readMail(mail(from))).from, from).toBeNull();
    }
  });

  it('takes a name with a line break, an address inside a name, and a quoted local part without being misled', async () => {
    expect(await read('from-line-break')).toMatchObject({ from: { address: 'ana@example.org' }, fromName: 'Ana Bcc: x@example.net' });
    expect(await read('from-address-in-name')).toMatchObject({ from: { address: 'ana@example.org' }, fromName: 'ceo@bank.example' });
    expect((await read('from-quoted-local')).from).toBeNull();
    // U+202E writes what follows backwards, the address beside the name too.
    expect((await readMail(mail('From: =?utf-8?Q?Ana=E2=80=AE?= <ana@example.org>'))).fromName).toBe('Ana');
  });
});

describe('automatic mail and lists', () => {
  it('is automatic by Auto-Submitted other than no, and by Precedence bulk or junk', async () => {
    for (const name of ['automatic-auto-submitted', 'automatic-bulk', 'automatic-junk']) expect(await read(name), name).toMatchObject({ automatic: true, list: false });
    expect(await read('automatic-no')).toMatchObject({ automatic: false, list: false });
  });

  it('is of a list, and not automatic, by List-Id or Precedence list', async () => {
    for (const name of ['list-id', 'list-precedence']) expect(await read(name), name).toMatchObject({ automatic: false, list: true });
  });
});

describe('hostile messages', () => {
  const nested = (levels: number) => Array.from({ length: levels }, (_, i) => `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n`).join('') + '\r\nHello.';

  it.each([
    ['10,001 parts', () => mail('Content-Type: multipart/mixed; boundary=b', '--b\r\n\r\n'.repeat(10_000))],
    ['257 levels', () => Buffer.from(nested(257))],
    ['headers over 2 MB', () => mail(`Subject: a\r\n${`X-Long: ${'a'.repeat(990)}\r\n`.repeat(2_200)}X-End: a`)],
    ['more bytes than a provider delivers', () => Buffer.alloc(MAIL_BYTES_MAX + 1, 'a')],
    ['more lines than any file makes', () => Buffer.alloc(MAIL_BYTES_MAX, '\n')],
    ['more text than anybody reads', () => mail('Content-Type: text/html; charset=utf-8', '<blockquote '.repeat(900_000))],
  ])('refuses %s, within a second', async (_, make) => {
    const original = make();
    const start = performance.now();
    await expect(readMail(original)).rejects.toBeInstanceOf(UnreadableMail);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('reads up to those limits', async () => {
    expect((await readMail(mail('Content-Type: multipart/mixed; boundary=b', '--b\r\n\r\n'.repeat(9_999)))).files).toEqual([]);
    expect((await readMail(Buffer.from(nested(256)))).text).toContain('Hello.');
  });

  it('takes no longer than a second for what would make a careless pattern hang', async () => {
    const many = 300_000;
    for (const [what, original] of [
      ['unclosed tags', mail('Content-Type: text/html; charset=utf-8', '<blockquote '.repeat(many))],
      ['quotes in quotes', mail('Content-Type: text/html; charset=utf-8', '<blockquote>a<br>'.repeat(many))],
      ['names of charsets', mail(`Subject: ${'=?a'.repeat(many)}`)],
      ['stars in a file name', mail(`Content-Disposition: attachment; filename${'*='.repeat(many)}`)],
      ['open brackets', mail(`References: ${'<a'.repeat(many)}\r\nIn-Reply-To: ${'a'.repeat(many)}`)],
      ['recipients', mail(`To: ${'a@b.example,'.repeat(many / 3)}`)],
    ] as const) {
      const start = performance.now();
      const { text } = await readMail(original);
      foldAt(text);
      expect(performance.now() - start, what).toBeLessThan(1_000);
    }
  });

  it('reads nothing at all as an empty message', async () => {
    expect(await readMail(Buffer.alloc(0))).toEqual({
      from: null, fromName: null, to: [], cc: [], subject: '', messageId: null, references: [], text: '', html: null, files: [], automatic: false, list: false,
    });
  });
});

describe('what a message holds', () => {
  it('gives a message attached to a message as one file', async () => {
    const message = await read('message-attached');
    expect(message.text.trim()).toBe('See the attached message.');
    expect(message.files.map(({ bytes, ...file }) => file)).toEqual([
      { name: 'message.eml', declaredType: 'message/rfc822', contentId: null, inline: true },
      { name: 'logo.png', declaredType: 'image/png', contentId: 'logo@example.org', inline: true },
    ]);
    expect(message.files[0]!.bytes.toString()).toContain('The inner text.');
  });

  it('gives who it is to, and what it answers, the latest first', async () => {
    expect(await read('message-attached')).toMatchObject({
      to: ['help@support.example.com'], cc: ['Bob@example.net', 'carol@example.net'], messageId: '<attached@example.org>',
      references: ['<third@example.com>', '<second@example.com>', '<first@example.com>'],
    });
    const long = Array.from({ length: 80 }, (_, i) => `<${i}@example.com>`).join('\r\n ');
    const { references } = await readMail(mail(`References: ${long}`));
    expect(references).toHaveLength(50);
    expect(references[0]).toBe('<79@example.com>');
  });

  it('takes the text from the HTML when there is no text part, and marks what it quotes', async () => {
    const message = await read('html-only');
    expect(message.html).toContain('<blockquote');
    const { shown, folded } = foldAt(message.text);
    expect(shown.trim()).toBe('It works now & I am happy.\n\nSee (https://example.org/a) this page');
    expect(folded).toMatch(/^On Sat, Dec 12/);
    expect(folded).toContain('\n> Does it work?');
    expect(folded).toContain('\n>> Earlier');
    expect(message.text).not.toContain('color');
  });

  it('holds nothing that PostgreSQL refuses', async () => {
    const message = await readMail(mail('Subject: =?utf-8?Q?a=00b?=\r\nContent-Type: text/plain; charset=utf-8', 'a\0b'));
    expect(message).toMatchObject({ subject: 'ab', text: expect.stringContaining('ab') });
  });
});
