import { describe, expect, it } from 'vitest';
import { cleanName, isExecutable } from '../../src/services/email/attachments.js';
import { readMail, UnreadableMail } from '../../src/services/email/inbound/read.js';
import { withoutReplyAddresses } from '../../src/services/support/reply-address.js';
import { hostileTexts, READERS, timeOf } from '../setup/hostile-mail.js';

/** All of Inlet is one process: whatever a stranger writes is read in a moment, or nobody is served (section 11). */

// The limits are wide: a machine of CI that measures coverage takes four times as long, and what they are there to find takes minutes.
describe('what a stranger writes takes a bounded time', () => {
  it('a name of a million dots and a letter', () => {
    const began = performance.now();
    const name = `${'.'.repeat(1_000_000)}a`;
    const program = `${'.'.repeat(1_000_000)}exe`;
    expect(cleanName(name).length).toBeLessThanOrEqual(200);
    expect(isExecutable({ filename: program, contentType: 'application/octet-stream', content: Buffer.from('Hello.') })).toBe(true);
    expect(cleanName('report.pdf. . .')).toBe('report.pdf');
    expect(performance.now() - began).toBeLessThan(10_000);
  });

  const parts = (each: (i: number) => string, n = 9_998) => Buffer.from(`Content-Type: multipart/mixed; boundary=b\r\n\r\n${Array.from({ length: n }, (_, i) => `--b\r\n${each(i)}\r\n\r\nx\r\n`).join('')}--b--\r\n`);
  const attached = (name: string) => `Content-Type: application/pdf\r\nContent-Disposition: attachment; ${name}`;
  it.each([
    ['ten thousand files, with names of dots', () => parts(() => attached(`filename="${'.'.repeat(180)}a"`))],
    ['ten thousand files, each with a charset of its own in its name', () => parts((i) => attached(`filename="${`=?x${i}?Q?=E9?= `.repeat(11)}"`))],
    ['the same in RFC 2231', () => parts((i) => attached(`filename*=x${i}'en'%E9`))],
    ['ten thousand texts, each in a charset of its own', () => parts((i) => `Content-Type: text/plain; charset=x${i}`)],
    ['ten thousand texts in one', () => parts(() => 'Content-Type: text/plain; charset=windows-1252')],
    ['thirty thousand headers of recipients', () => Buffer.from(`${'To: a@b.example\r\n'.repeat(30_000)}\r\nHello.`)],
    ['a hundred and fifty thousand recipients, whose domains have to be converted', () => Buffer.from(`Cc: ${'a@é.fr, '.repeat(200_000)}b@c.example\r\n\r\nHello.`)],
  ])('%s', async (_what, make) => {
    const original = make();
    const began = performance.now();
    const read = await readMail(original).catch((error: unknown) => {
      if (error instanceof UnreadableMail) return null;
      throw error;
    });
    for (const { name, declaredType: contentType, bytes: content } of read?.files ?? []) cleanName(withoutReplyAddresses(name)), isExecutable({ filename: name, contentType, content });
    expect(performance.now() - began).toBeLessThan(30_000);
  });

  // A tenth of the size of a message, and a hundredth of the time that grows with its square: what grows with the length alone takes some milliseconds.
  it.each(READERS.map((reader) => [reader.what, reader] as const))('%s', async (_what, reader) => {
    const slow: string[] = [];
    for (const [name, text] of hostileTexts(Math.min(200_000, reader.length))) {
      const ms = await timeOf(reader, text);
      if (ms > 4_000) slow.push(`${name}: ${Math.round(ms)} ms`);
    }
    expect(slow).toEqual([]);
  }, 240_000);
});
