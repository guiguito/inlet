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
    expect(message).toMatchObject({ from: { key: 'ana@example.org' }, fromName: 'Zo�', subject: 'D�j� vu', files: [{ name: 'Zo�.pdf' }] });
  });

  it('judges each header by its own bytes', async () => {
    const latin = Buffer.from('Content-Type: text/plain; charset=iso-8859-1\r\n\r\nDéjà vu', 'latin1');
    const read = async (head: string, encoding: 'utf8' | 'latin1' = 'utf8') => readMail(Buffer.concat([Buffer.from(`${head}\r\n`, encoding), latin]));
    expect(await read('From: Zoé <ana@example.org>\r\nSubject: Été\r\n à la mer')).toMatchObject({ fromName: 'Zoé', subject: 'Été à la mer', text: expect.stringContaining('Déjà vu') });
    expect((await read('Subject: Été', 'latin1')).subject).toBe('�t�');
    // The subject is broken, the name beside it is not. Plain letters are certain in any charset but UTF-7.
    const both = Buffer.concat([Buffer.from('From: Zoé <ana@example.org>\r\n'), Buffer.from('Subject: Été\r\n\r\nHello.', 'latin1')]);
    expect(await readMail(both)).toMatchObject({ fromName: 'Zoé', subject: '�t�' });
    expect(await read('From: =?x-unknown?Q?Ana?= <ana@example.org>\r\nSubject: =?cp850?Q?Hello?=')).toMatchObject({ fromName: 'Ana', subject: 'Hello' });
    expect(await read('From: =?utf-7?Q?Zo+AOk-?= <ana@example.org>\r\nSubject: =?utf-7?Q?Zo+AOk-?=')).toMatchObject({ fromName: '�', subject: '�' });
  });

  it('blames the file name that it cannot read, and not the others', async () => {
    const part = (name: string) => `--b\r\nContent-Type: a/b\r\nContent-Disposition: attachment; ${name}\r\n\r\nx\r\n`;
    const { files } = await readMail(mail('Content-Type: multipart/mixed; boundary=b', part("filename*=cp850''Zo%82.pdf") + part("filename*=cp850''plain.pdf") + part('filename="Zoé.pdf"') + '--b--'));
    expect(files.map(({ name }) => name)).toEqual(['Zo�.pdf', 'plain.pdf', 'Zoé.pdf']);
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

  it('has no sender when another reader may see a second From where the parser sees none', async () => {
    const [victim, evil] = ['From: victim@bank.example', 'From: evil@evil.example'];
    for (const head of [
      `X-A: b\r${evil}\r\n${victim}`, `${victim}\r\njunk line\r\n${evil}`, `Content-Type: text/plain; charset=iso-8859-1\r\n${victim}\r\n\xa0${evil}`, `${victim}\r\n\xc2\xa0 ${evil}`, `${victim}\r\n\xc2\xa0${evil}`, `${victim}\r\n\xef\xbb\xbf${evil}`,
      `${victim}\r\nFrom\xc2\xa0: evil@evil.example`, `${victim}\r\nFr\0om: evil@evil.example`, `${victim}\r\n\0${evil}`, `${victim}\r\nfrom\t: evil@evil.example`,
      // Where the headers end for who takes LF or CR alone for a line, and not for who asks for CRLF.
      `${victim}\n\nX-A: b\r\n${evil}`, `${victim}\r\n\r\r\n${evil}`, `${victim}\r\rX-A: b\r\n${evil}`,
    ]) expect(await readMail(mail(head)), JSON.stringify(head)).toMatchObject({ from: null, fromName: null });
    // No CRLF pair at all: the headers may be the whole of it.
    expect((await readMail(Buffer.from(`${victim}\n\nX-A: b\r\n${evil}\r\n`))).from).toBeNull();
  });

  it('has no sender when a second From is folded before its colon', async () => {
    for (const second of ['From\r\n : evil@evil.example', 'From\r\n \r\n\t: evil@evil.example']) {
      expect((await readMail(Buffer.from(`From: victim@bank.example\r\n${second}\r\nSubject: x\r\n\r\nHello`))).from, second).toBeNull();
    }
    // A line that goes on with the one above is no header, whatever it holds.
    const folded = 'From: ada@example.org\r\nSubject: what I got\r\n from: the bank\r\nDKIM-Signature: v=1; h=to:subject:\r\n\tfrom:date; b=abc\r\n\r\nHello';
    expect((await readMail(Buffer.from(folded))).from?.address).toBe('ada@example.org');
  });

  it('has no sender when the headers do not end where they are looked at', async () => {
    // LF ends the headers for the parser; the CRLF further down makes the longest reading go on, beyond the 2 MB.
    const headers = 'From: ada@example.org\nSubject: x\n\nHello\r\n';
    expect((await readMail(Buffer.from(headers))).from?.address).toBe('ada@example.org');
    expect((await readMail(Buffer.from(headers + 'a line of text\n'.repeat(150_000)))).from).toBeNull();
  });

  it('keeps the sender of an ordinary message, whatever its text and its folded headers say of others', async () => {
    const body = 'Look at this.\n\nFrom: bob@example.net\nSubject: The window\n\nFrom: carol@example.net\n';
    const head = 'Received: from a.example\n\tby b.example\nFrom: Ana\n <ana@example.org>\nSubject: Read this\n From: the shop\nDKIM-Signature: v=1; h=\n\tFrom:To:Subject\n\n';
    for (const original of [head + body, (head + body).replace(/\n/g, '\r\n'), head.replace(/\n/g, '\r\n') + body, `From ana@example.org Sat Dec 12\n${head}${body}`]) {
      expect(await readMail(Buffer.from(original))).toMatchObject({ from: { address: 'ana@example.org' }, fromName: 'Ana' });
    }
  });

  it('counts the addresses as they were written, whatever encoded words are said to hold', async () => {
    const false1 = '"=?cp850?Q?" <evil@evil.example>, "?=" <victim@bank.example>';
    const false2 = '=?cp850?Q?x <evil@evil.example>, ?= <victim@bank.example>';
    for (const value of [false1, false2]) {
      expect(await readMail(mail(`From: ${value}\r\nTo: ${value}\r\nCc: ${value}`)), value).toMatchObject({
        from: null, fromName: null, to: ['evil@evil.example', 'victim@bank.example'], cc: ['evil@evil.example', 'victim@bank.example'],
      });
    }
    // One that decodes to a comma, to brackets or to an address makes none, and hides none.
    for (const [value, address, fromName] of [
      ['=?utf-8?Q?a=40x.example=2C?= <ana@example.org>', 'ana@example.org', 'a@x.example,'],
      ['=?utf-8?Q?=3Cvictim=40bank.example=3E?= <ana@example.org>', 'ana@example.org', '<victim@bank.example>'],
      ['=?cp850?Q?=3Cvictim=40bank.example=3E=82?= <ana@example.org>', 'ana@example.org', '<victim@bank.example>�'],
      ['"=?utf-8?Q?=22_=3Cv=40bank.example=3E?=" <ana@example.org>', 'ana@example.org', '" <v@bank.example>'],
      ['=?cp850?Q?a?=@bank.example', '=?cp850?Q?a?=@bank.example', null],
      ['=?utf-8?Q?victim=40bank.example?=', null, null],
      ['<=?utf-8?Q?victim=40bank.example?=>', null, null],
      ['=?utf-8?Q?a=2C_victim=40bank.example?=, <ana@example.org>', null, null],
      // The domain is a guess.
      ['ana@b\xfccher.example', null, null],
    ] as const) {
      const message = await readMail(mail(`From: ${value}`));
      expect([message.from?.address ?? null, message.fromName], value).toEqual([address, fromName]);
    }
  });

  it('takes a name with a line break, an address inside a name, and a quoted local part without being misled', async () => {
    expect(await read('from-line-break')).toMatchObject({ from: { address: 'ana@example.org' }, fromName: 'Ana Bcc: x@example.net' });
    expect(await read('from-address-in-name')).toMatchObject({ from: { address: 'ana@example.org' }, fromName: 'ceo@bank.example' });
    expect((await read('from-quoted-local')).from).toBeNull();
    // U+202E writes what follows backwards, the address beside the name too.
    expect((await readMail(mail('From: =?utf-8?Q?Ana=E2=80=AE?= <ana@example.org>'))).fromName).toBe('Ana');
    // U+200B is not seen; the joiner U+200D is, in an emoji and in Persian or Hindi.
    expect((await readMail(mail('From: =?utf-8?Q?A=E2=80=8Bna_=F0=9F=91=A9=E2=80=8D=F0=9F=92=BB?= <ana@example.org>'))).fromName).toBe('Ana 👩\u200D💻');
  });
});

describe('automatic mail and lists', () => {
  it('is automatic by Auto-Submitted other than no, and by Precedence bulk or junk', async () => {
    for (const name of ['automatic-auto-submitted', 'automatic-bulk', 'automatic-junk']) expect(await read(name), name).toMatchObject({ automatic: true, list: false });
    for (const header of ['Auto-Submitted: (x) auto-replied', 'Auto-Submitted: (no (really) \\) no) auto-generated; a=b', 'Precedence: bulk (x)', 'Precedence: (x) junk']) {
      expect((await readMail(mail(header))).automatic, header).toBe(true);
    }
    for (const header of ['Auto-Submitted: (auto-replied) no', 'Auto-Submitted:', 'Precedence: (bulk) first-class']) expect((await readMail(mail(header))).automatic, header).toBe(false);
    expect(await read('automatic-no')).toMatchObject({ automatic: false, list: false });
  });

  it('is in the first language it names, in its canonical form, or in none', async () => {
    for (const [written, language] of [['fr-ca', 'fr-CA'], ['de, en', 'de'], ['', null], ['"><b>', null], ['x'.repeat(5_000), null]] as const) expect((await readMail(mail(`Content-Language: ${written}`))).language, written.slice(0, 20)).toBe(language);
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
    ['much HTML beside a little text', () => mail('Content-Type: multipart/mixed; boundary=b', `--b\r\n\r\nHello.\r\n--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${'&amp;'.repeat(7_600_000)}\r\n--b--`)],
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
      ['comments', mail(`Auto-Submitted: ${'('.repeat(many)}`)],
      ['lines like those of a header', mail('Subject: \xe9', '\xe9\n'.repeat(many * 3))],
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
      from: null, fromName: null, to: [], cc: [], subject: '', messageId: null, references: [], text: '', html: null, files: [], automatic: false, list: false, language: null,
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

  it('takes a text part with a file name for a file', async () => {
    const part = (head: string, body: string) => `--b\r\n${head}\r\n\r\n${body}\r\n`;
    const { text, files } = await readMail(mail('Content-Type: multipart/mixed; boundary=b', [
      part('Content-Type: text/plain; name=body.txt', 'See the log.'), part('Content-Type: text/plain\r\nContent-Disposition: inline; filename=log.txt', 'line 1'),
      part('Content-Type: text/html; name=page.html\r\nContent-Disposition: inline', '<p>page</p>'), '--b--',
    ].join('')));
    expect(text.trim()).toBe('See the log.');
    expect(files.map(({ name, inline, bytes }) => [name, inline, bytes.toString()])).toEqual([['log.txt', true, 'line 1'], ['page.html', true, '<p>page</p>']]);
  });

  it('takes a text part with a file name for the text when there is no other', async () => {
    const named = 'Content-Type: text/plain\r\nContent-Disposition: inline; filename="message.txt"';
    expect(await readMail(mail(named, 'Hello.'))).toMatchObject({ text: expect.stringContaining('Hello.'), files: [] });
    const part = (head: string, body: string) => `--b\r\n${head}\r\n\r\n${body}\r\n`;
    const two = await readMail(mail('Content-Type: multipart/mixed; boundary=b', `${part(named, 'Hello.')}${part(named.replace('message', 'log'), 'line 1')}--b--`));
    expect(two).toMatchObject({ text: expect.stringMatching(/^Hello\.\s*$/), files: [{ name: 'log.txt' }] });
    // Said to be attached, it is a file in any case.
    expect(await readMail(mail(named.replace('inline', 'attachment'), 'Hello.'))).toMatchObject({ text: '', files: [{ name: 'message.txt' }] });
  });

  it('holds nothing that PostgreSQL refuses', async () => {
    const nul = (type: string) => `--b\r\nContent-Type: ${type}\0; charset=utf-8\r\nContent-ID: <c\0d@example.org>\r\nContent-Disposition: attachment; filename="n\0m.txt"\r\n\r\nx\r\n`;
    const message = await readMail(mail([
      'From: "An\0a" <ana@example.org>', 'To: "B\0" <bob@example.net>, b\0b@example.net', 'Cc: c\0@example.net', 'Subject: =?utf-8?Q?a=00b?=', 'Message-ID: <m\0@example.org>',
      'In-Reply-To: <r\0@example.org>', 'References: <s\0@example.org>', 'Content-Type: multipart/mixed; boundary=b',
    ].join('\r\n'), `--b\r\n\r\na\0b\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>a\0b, and a reference to it: &#0;</p>\r\n${nul('a/b')}--b--`));
    // It goes through every string there is, so a field that comes later is looked at too.
    const strings = (value: unknown): string[] =>
      typeof value === 'string' ? [value] : value === null || typeof value !== 'object' || Buffer.isBuffer(value) ? [] : Object.values(value).flatMap(strings);
    expect(message).toMatchObject({ subject: 'ab', messageId: '<m@example.org>', files: [{ name: 'nm.txt', declaredType: 'a/b', contentId: 'cd@example.org' }] });
    expect(message.html).toContain('ab');
    expect(strings(message).length).toBeGreaterThan(8);
    expect(strings(message).filter((value) => value.includes('\0') || !value.isWellFormed())).toEqual([]);
  });
});
