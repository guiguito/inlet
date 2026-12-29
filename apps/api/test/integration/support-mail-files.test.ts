import net from 'node:net';
import { GetObjectTaggingCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailInboundMail, supportAttachments, supportEntries } from '../../src/db/schema.js';
import { loadEnv } from '../../src/env.js';
import { MalwareScanner, scanTimings } from '../../src/lib/malware.js';
import { BOUND_TAG_VALUE } from '../../src/lib/storage.js';
import { forgetOldMail, mailTimings, takeMail } from '../../src/services/email/inbound/mail.js';
import { deleteProject } from '../../src/services/projects.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { mailFileLimits } from '../../src/services/support/files.js';
import { runSupportRetention } from '../../src/services/support/retention.js';
import { asAdmin, errorCode } from '../setup/api.js';
import { startFakeClamd, type FakeClamd } from '../setup/clamd.js';
import { TEST_BUCKET, TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';
import { docx, mailWith, PDF, PROGRAM, type Part } from '../setup/files.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { animatedGif, jpeg, png } from '../setup/images.js';
import { addMember, message, setupSupport, type SupportSetup } from '../setup/support.js';
import { IN, setupMail, type Letter, type MailSetup } from '../setup/support-mail.js';

/** The files, the HTML and the original of what arrives by email (SU-004, SU-018, SU-054, SU-059, SU-060, SU-067, SU-140). */

const VIRUS = Buffer.from('EICAR, as far as this test goes');
const HOSTILE = '<!doctype html><script>alert(1)</script><img src="https://evil.example/x.png">';

describe('files, HTML and originals of mail', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;
  let s3: S3Client;
  let clamd: FakeClamd;
  let before: Set<string>;
  let plain: MalwareScanner;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    s3 = new S3Client({ region: 'us-east-1', endpoint: h.ctx.env.INLET_S3_ENDPOINT!, forcePathStyle: true, credentials: { accessKeyId: h.ctx.env.INLET_S3_ACCESS_KEY_ID, secretAccessKey: h.ctx.env.INLET_S3_SECRET_ACCESS_KEY } });
    // It finds the virus in a file as in the original that holds it in base64.
    clamd = await startFakeClamd((bytes) => (bytes.includes(VIRUS) || bytes.includes(VIRUS.toString('base64')) ? 'stream: Eicar-Test-Signature FOUND' : 'stream: OK'));
    plain = h.ctx.scanner;
  });
  afterAll(async () => {
    s3.destroy();
    await clamd.close();
    await h.close();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    h.ctx.scanner = plain;
    await h.reset();
    s = await setupSupport(h);
    m = await setupMail(h, s);
    before = new Set(await objects());
  });

  async function objects(): Promise<string[]> {
    const keys: string[] = [];
    for (let token: string | undefined, more = true; more; more = token !== undefined) {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET, ContinuationToken: token }));
      keys.push(...(page.Contents ?? []).map(({ Key }) => Key!));
      token = page.NextContinuationToken;
    }
    return keys;
  }
  /** What the storage has since the test began, once the purge has run. */
  const stored = async () => {
    await runPurgeBatch(h.ctx);
    return (await objects()).filter((key) => !before.has(key)).sort();
  };
  const named = async () =>
    (await h.ctx.db.execute<{ key: string }>(sql`select storage_key as key from support_attachments union select html_key from support_entries where html_key is not null union select storage_key from email_inbound_mail where storage_key is not null order by 1`)).rows.map(({ key }) => key).sort();
  /** Nothing in the storage that no row names, nor a row without its file; and none that the storage would delete by itself. */
  const isWhole = async () => {
    const keys = await stored();
    expect(keys).toEqual(await named());
    for (const Key of keys) expect((await s3.send(new GetObjectTaggingCommand({ Bucket: TEST_BUCKET, Key }))).TagSet?.[0]?.Value).toBe(BOUND_TAG_VALUE);
  };
  const scanning = (over: Record<string, string> = {}) => {
    h.ctx.scanner = new MalwareScanner(loadEnv({ ...process.env, ...TEST_ENV, INLET_CLAMAV_HOST: '127.0.0.1', INLET_CLAMAV_PORT: String(clamd.port), ...over }));
  };
  const files = () => h.ctx.db.select().from(supportAttachments).orderBy(supportAttachments.position);
  const ledger = async (id: string) => (await h.ctx.db.select().from(emailInboundMail).where(eq(emailInboundMail.id, id)))[0]!;
  const due = () => h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now()`);
  const brings = async (parts: readonly Part[], more: Parameters<typeof mailWith>[1] = {}, letter: Letter = {}) => {
    const mail = await m.arrive({ ...letter, original: mailWith(parts, more) });
    const { rows } = await h.ctx.db.execute<{ id: string; conversation_id: string }>(sql`select id, conversation_id from support_entries where inbound_id = ${mail.id}`);
    const [entry] = rows;
    const at = entry && `${s.base}/conversations/${entry.conversation_id}/entries/${entry.id}`;
    const view = async () => (await m.read(entry!.conversation_id)).entries.find(({ id }: { id: string }) => id === entry!.id);
    return { mail, entryId: entry?.id, conversationId: entry?.conversation_id as string, at: at as string, view };
  };
  const some = (count: number, bytes = PDF): Part[] => Array.from({ length: count }, (_, i) => ({ name: `f${i + 1}.pdf`, bytes }));
  const reasons = (left: { name: string; reason: string }[]) => left.map(({ name, reason }) => `${name}: ${reason}`);

  describe('which are kept (SU-060)', () => {
    it('keeps 20, in their order, and names the others', async () => {
      const { view } = await brings(some(22));
      const { attachments, email } = await view();
      expect(attachments.map(({ name }: { name: string }) => name)).toEqual(some(20).map(({ name }) => name));
      expect(reasons(email.leftOut)).toEqual(['f21.pdf: too_many_files', 'f22.pdf: too_many_files']);
      await isWhole();
    });

    it('keeps 25 MB in all, and what still fits after one that does not', async () => {
      const [large, small] = [Buffer.alloc(12_000_000, 'text '), Buffer.alloc(900_000, 'text ')];
      const { view } = await brings([{ name: 'a.txt', bytes: large }, { name: 'b.txt', bytes: large }, { name: 'c.txt', bytes: Buffer.alloc(1_000_001, 'a') }, { name: 'd.txt', bytes: small }]);
      const { attachments, email } = await view();
      expect(attachments.map(({ name, bytes }: { name: string; bytes: number }) => [name, bytes])).toEqual([['a.txt', 12_000_000], ['b.txt', 12_000_000], ['d.txt', 900_000]]);
      expect(reasons(email.leftOut)).toEqual(['c.txt: too_large']);
    });

    it('takes in a moment a message whose file has a name of very many dots, and the next one after it', async () => {
      const began = performance.now();
      const { view } = await brings([{ name: `${'.'.repeat(1_000_000)}a`, bytes: Buffer.from('text') }, { name: `${'. '.repeat(400_000)}.exe`, bytes: Buffer.from('text') }]);
      const { attachments, email } = await view();
      expect(performance.now() - began).toBeLessThan(10_000);
      expect(attachments).toHaveLength(1);
      expect(attachments[0].name.length).toBeLessThanOrEqual(200);
      expect(email.leftOut).toEqual([{ name: expect.any(String), reason: 'program' }]);
      expect((await brings([{ name: 'b.txt', bytes: Buffer.from('text') }])).conversationId).toBeTruthy();
    }, 30_000);

    it('keeps the end of a long name, and leaves out what is a program once it is cut', async () => {
      const letters = 'a'.repeat(197);
      const { view } = await brings([{ name: `${letters}.js.txt`, bytes: Buffer.from('text') }, { name: `${letters}.js.${'x'.repeat(40)}`, bytes: Buffer.from('text') }]);
      const { attachments, email } = await view();
      expect(attachments.map(({ name }: { name: string }) => name)).toEqual([`${'a'.repeat(196)}.txt`]);
      expect(reasons(email.leftOut)).toEqual([`${letters}.js: program`]);
      expect((await asAdmin(h, 'GET', `${s.base}/attachments/${attachments[0].id}`)).headers['content-disposition']).not.toContain('.js');
    });

    it('encodes an image again, and keeps as a file one that cannot be', async () => {
      const [photo, moving] = [await jpeg(60, 40), await animatedGif()];
      const broken = (await png(60, 40)).subarray(0, 60);
      const { view } = await brings([{ name: 'photo.jpg', bytes: photo }, { name: 'moving.gif', bytes: moving }, { name: 'broken.png', bytes: broken }]);
      expect((await view()).attachments).toEqual([
        { id: expect.stringMatching(/^sat_/), name: 'photo.jpg', type: 'image/webp', bytes: expect.any(Number), width: 60, height: 40 },
        { id: expect.any(String), name: 'moving.gif', type: 'image/gif', bytes: moving.length, width: null, height: null },
        { id: expect.any(String), name: 'broken.png', type: 'image/png', bytes: broken.length, width: null, height: null },
      ]);
      await isWhole();
    });

    it('says the type of its bytes beside the name, and leaves a program out by any of its signs', async () => {
      const { view } = await brings([
        { name: 'report.pdf', type: 'application/pdf', bytes: docx() }, { name: 'secret.pdf', type: 'application/pdf', bytes: Buffer.from([0, 1, 2, 3]) },
        { name: 'invoice.pdf', type: 'application/pdf', bytes: PROGRAM }, { name: 'run.exe', bytes: Buffer.from('text') }, { name: 'a.txt', type: 'application/x-msdownload', bytes: Buffer.from('text') },
      ]);
      const { attachments, email } = await view();
      expect(attachments.map(({ name, type }: { name: string; type: string | null }) => [name, type])).toEqual([['report.pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'], ['secret.pdf', null]]);
      expect(reasons(email.leftOut)).toEqual(['invoice.pdf: program', 'run.exe: program', 'a.txt: program']);
      expect(await files()).toMatchObject([{ declaredType: 'application/pdf' }, { declaredType: 'application/pdf', storedType: 'application/octet-stream' }]);
    });

    it('names fifty of those left out, and says how many more', async () => {
      const { view } = await brings(some(100));
      const { leftOut } = (await view()).email;
      expect(leftOut).toHaveLength(51);
      expect(leftOut.at(-1)).toEqual({ name: '30 more', reason: 'too_many_files' });
    });

    it('takes a reply address out of a name, a text and a message that are attached', async () => {
      const { reply } = await m.begun();
      const local = reply.split('@')[0]!;
      const forwarded = Buffer.from(`From: Support <${reply}>\r\nSubject: Re\r\n\r\nWe answered.`);
      const { at, view } = await brings([{ name: `to ${reply}.txt`, bytes: Buffer.from(`Write to ${reply}`) }, { name: 'answer.eml', type: 'message/rfc822', bytes: forwarded }], { html: `<p>${local.slice(0, 9)}<b>${local.slice(9)}</b>@${IN}</p>` });
      const { attachments } = await view();
      const got = await Promise.all(attachments.map(({ id }: { id: string }) => asAdmin(h, 'GET', `${s.base}/attachments/${id}`)));
      expect(got.map(({ body }) => body)).toEqual(['Write to reply address', 'From: Support <reply address>\r\nSubject: Re\r\n\r\nWe answered.']);
      for (const answer of [...got, await asAdmin(h, 'GET', `${at}/html`), await asAdmin(h, 'GET', `${at}/original`)]) {
        expect(answer.statusCode).toBe(200);
        expect(answer.body + JSON.stringify(answer.headers)).not.toContain(local.slice(0, 9));
      }
      expect(attachments[0].name).toBe('to reply address');
      // The end of its name goes with the domain, and tells what it is all the same.
      const program = await brings([{ name: `${reply}.exe`, bytes: Buffer.from('text') }]);
      expect(reasons((await program.view()).email.leftOut)).toEqual(['reply address: program']);
    });
  });

  describe('what one mail may cost', () => {
    const during = async <T extends object>(limits: T, set: Partial<T>, work: () => Promise<void>) => {
      const was = { ...limits };
      Object.assign(limits, set);
      await work().finally(() => void Object.assign(limits, was));
    };
    /** Accepts, reads, and never answers. */
    const silent = async (work: (asked: () => number, port: string) => Promise<void>) => {
      let asked = 0;
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        asked += 1;
        sockets.add(socket);
        socket.on('error', () => {});
        socket.resume();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      await during(scanTimings, { limitMs: 300, pingMs: 300 }, () => work(() => asked, String((server.address() as net.AddressInfo).port))).finally(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
      });
    };

    it('encodes images for a time, and keeps the others as the files they are', async () => {
      const picture = await png(60, 40);
      await during(mailFileLimits, { imagesMs: 0 }, async () => {
        const { view } = await brings([{ name: 'a.png', bytes: picture }, { name: 'b.pdf', bytes: PDF }]);
        expect((await view()).attachments).toMatchObject([{ name: 'a.png', type: 'image/png', bytes: picture.length, width: null }, { name: 'b.pdf' }]);
      });
      await isWhole();
    });

    it('asks a scanner that does not answer once for a mail, and whether it is there, and keeps the files where scanning is not required', () =>
      silent(async (asked, port) => {
        scanning({ INLET_CLAMAV_PORT: port });
        const { view } = await brings([...some(3), { name: 'run.exe', bytes: PROGRAM }], { html: '<p>x</p>' });
        expect((await view()).attachments).toHaveLength(3);
        expect(asked()).toBe(2);
      }));

    it('waits after one question where scanning is required, and stores nothing', () =>
      silent(async (asked, port) => {
        scanning({ INLET_CLAMAV_PORT: port, INLET_MALWARE_SCAN_REQUIRED: 'true' });
        const { mail } = await brings(some(3));
        expect(mail.state).toBe('fetched');
        expect(asked()).toBe(2);
        expect(await files()).toEqual([]);
        await isWhole();
      }));

    /** It is there, and takes longer than anybody waits for one file, or hangs up on another. */
    const SLOW = Buffer.from('slow to look at');
    const CRASH = Buffer.from('ends the connection');
    const slowly = async (over: Record<string, string>, work: () => Promise<void>) => {
      const slow = await startFakeClamd((bytes) => (bytes.equals(SLOW) ? undefined : bytes.equals(CRASH) ? null : bytes.includes(VIRUS) || bytes.includes(VIRUS.toString('base64')) ? 'stream: Eicar-Test-Signature FOUND' : 'stream: OK'));
      scanning({ INLET_CLAMAV_PORT: String(slow.port), ...over });
      await during(scanTimings, { limitMs: 300, pingMs: 300 }, work).finally(() => slow.close());
    };

    it.each(['false', 'true'])('leaves out what the scanner does not get through while it is there, and looks at the rest: required %s', (required) =>
      slowly({ INLET_MALWARE_SCAN_REQUIRED: required }, async () => {
        const { mail, view } = await brings([{ name: 'slow.txt', bytes: SLOW }, { name: 'crash.txt', bytes: CRASH }, { name: 'virus.txt', bytes: VIRUS }, { name: 'a.pdf', bytes: PDF }]);
        expect(mail).toMatchObject({ state: 'done', outcome: 'opened' });
        const { attachments, email } = await view();
        expect(attachments.map(({ name }: { name: string }) => name)).toEqual(['a.pdf']);
        expect(reasons(email.leftOut)).toEqual(['The original: infected', 'slow.txt: not_scanned', 'crash.txt: not_scanned', 'virus.txt: infected']);
        await isWhole();
      }));

    it('leaves out what is left when the time of the scans is over', () =>
      slowly({}, () =>
        during(mailFileLimits, { scanMs: 400 }, async () => {
          const { view } = await brings([{ name: 'a.pdf', bytes: PDF }, { name: '1.txt', bytes: SLOW }, { name: '2.txt', bytes: SLOW }, { name: 'virus.txt', bytes: VIRUS }]);
          const { attachments, email } = await view();
          expect(attachments).toMatchObject([{ name: 'a.pdf' }]);
          expect(reasons(email.leftOut)).toEqual(['1.txt: not_scanned', '2.txt: not_scanned', 'virus.txt: not_scanned']);
        })));

    it('gives no original that the scanner is there for and does not get through', () =>
      slowly({}, async () => {
        const { at, view } = await brings([{ name: 'a.pdf', bytes: PDF }]);
        const scan = vi.spyOn(h.ctx.scanner, 'scan').mockResolvedValue({ status: 'error', reason: 'the scanner did not answer in time' });
        const answer = await asAdmin(h, 'GET', `${at}/original`);
        expect(errorCode(answer)).toBe('file_too_large');
        expect(answer.body).toContain('did not get through');
        expect((await view()).email.hasOriginal).toBe(true);
        scan.mockRestore();
        expect((await asAdmin(h, 'GET', `${at}/original`)).statusCode).toBe(200);
      }));

    it('keeps the original while a download cannot look at all that was kept of it', () =>
      slowly({}, async () => {
        const asks = h.ctx.scanner;
        h.ctx.scanner = plain;
        const { at, view } = await brings([{ name: 'slow.txt', bytes: SLOW }, { name: 'virus.txt', bytes: VIRUS }]);
        h.ctx.scanner = asks;
        expect(errorCode(await asAdmin(h, 'GET', `${at}/original`))).toBe('malware_detected');
        expect(await view()).toMatchObject({ attachments: [{ name: 'slow.txt' }], email: { hasOriginal: true, leftOut: [{ name: 'virus.txt', reason: 'infected' }] } });
        // Another day it gets through.
        scanning();
        expect(errorCode(await asAdmin(h, 'GET', `${at}/original`))).toBe('malware_detected');
        expect((await view()).email).toMatchObject({ hasOriginal: false, leftOut: [{ name: 'The original', reason: 'infected' }, { name: 'virus.txt', reason: 'infected' }] });
        await isWhole();
      }));

    /** One message for several recipients, dealt with together, with the one original that the ledger has. */
    const forAll = async (original: Buffer, recipients: string[], letter: Letter = {}) => {
      const mails: { id: string; messageId: string }[] = [];
      for (const to of recipients) {
        const one = await m.arrive({ ...letter, original, to, ...(mails[0] && { as: mails[0].messageId }) }, false);
        if (mails[0]) {
          await h.ctx.db.execute(sql`update email_inbound_mail set storage_key = ${`email/${m.emailId}/inbound/${mails[0].id}.eml`} where id = ${one.id}`);
          await h.ctx.storage.delete(`email/${m.emailId}/inbound/${one.id}.eml`);
        }
        mails.push(one);
      }
      return mails;
    };
    const linked = async (name: string) => {
      const base = `/v1/support-databases/${(await m.admin('POST', `/v1/projects/${s.projectId}/support-databases`, { name })).id}`;
      await m.link(base);
      await m.address(`${name}@${IN}`, {}, base);
      return `${name}@${IN}`;
    };

    it('looks at a message for four addresses once, and stores it once', async () => {
      const recipients = [`hello@${IN}`, ...['b', 'c', 'd'].map((name) => `${name}@${IN}`)];
      for (const address of recipients.slice(1)) await m.address(address);
      scanning();
      const asked = clamd.received.length;
      const mails = await forAll(mailWith(some(2)), recipients);
      const put = vi.spyOn(h.ctx.storage, 'putPending');
      await takeMail(h.ctx);
      expect((await Promise.all(mails.map(({ id }) => ledger(id)))).map(({ outcome }) => outcome)).toEqual(['opened', 'same_message', 'same_message', 'same_message']);
      expect(put).toHaveBeenCalledTimes(2);
      expect(clamd.received.length - asked).toBe(2);
      await isWhole();
    });

    it('scans once for two support databases, each of which has its own files', async () => {
      const other = await linked('other');
      scanning();
      const asked = clamd.received.length;
      await forAll(mailWith([...some(2), { name: 'run.exe', bytes: PROGRAM }], { html: '<p>x</p>' }), [`hello@${IN}`, other]);
      await takeMail(h.ctx);
      expect(await files()).toHaveLength(4);
      // Two files, the HTML and the original.
      expect(clamd.received.length - asked).toBe(4);
      await isWhole();
    });

    it('has one time for all the recipients of a message, and the others have theirs at the next turn', async () => {
      const other = await linked('other');
      const mails = await forAll(mailWith(some(2)), [`hello@${IN}`, other]);
      const put = h.ctx.storage.putPending.bind(h.ctx.storage);
      const slow = vi.spyOn(h.ctx.storage, 'putPending').mockImplementation(async (...args) => {
        await new Promise((done) => setTimeout(done, 200));
        return put(...args);
      });
      await during(mailTimings, { limitMs: 700 }, () => takeMail(h.ctx).then(() => undefined));
      expect((await Promise.all(mails.map(({ id }) => ledger(id)))).map(({ state }) => state)).toEqual(['done', 'fetched']);
      slow.mockRestore();
      await due();
      await takeMail(h.ctx);
      expect((await ledger(mails[1]!.id)).state).toBe('done');
      expect(await files()).toHaveLength(4);
    });

    it.each(['putPending', 'markBound'] as const)('waits for a storage that hangs no longer than its limit: %s', async (call) => {
      const hang = vi.spyOn(h.ctx.storage, call).mockImplementation(() => new Promise<void>(() => {}));
      let id = '';
      await during(mailTimings, { limitMs: 400 }, async () => {
        const began = Date.now();
        const { mail } = await brings(some(5));
        expect(Date.now() - began).toBeLessThan(5_000);
        expect(mail).toMatchObject({ state: 'fetched', problem: 'The storage of Inlet did not answer in time.' });
        id = mail.id;
      });
      hang.mockRestore();
      await due();
      await takeMail(h.ctx);
      expect((await ledger(id)).state).toBe('done');
      expect(await files()).toHaveLength(5);
      await isWhole();
    });
  });

  describe('of mail that nobody waits for (SU-041, SU-063, SU-064)', () => {
    const picture: Part = { name: 'a.png', bytes: Buffer.from('text') };
    const left = (reason: string) => ({ attachments: [], email: { hasHtml: false, hasOriginal: true, leftOut: [{ name: 'a.png', reason }, { name: 'The HTML', reason }] } });
    const html = '<p>x</p>';

    it('leaves out the files of spam, and of a sender who is blocked by address', async () => {
      const spam = await brings([picture], { html }, { spam: true });
      expect(await spam.view()).toMatchObject(left('spam'));
      await m.admin('POST', `${s.base}/blocks`, { kind: 'address', value: 'ana@example.org' });
      const blocked = await brings([picture], { html });
      expect(await blocked.view()).toMatchObject(left('blocked'));
      expect((await asAdmin(h, 'GET', `${blocked.at}/original`)).statusCode).toBe(200);
      expect(await stored()).toHaveLength(2);
      await isWhole();
    });

    it('asks the scanner nothing about it, however much of it comes, and at a download', async () => {
      const { conversation } = await s.openAs({}, message('It crashes', { email: 'dev@example.org' }));
      const person = await m.requester(conversation.id);
      const reply = await m.replyTo(person.id);
      await m.admin('POST', `${s.base}/blocks`, { kind: 'device', value: person.deviceId! });
      scanning();
      const asked = clamd.received.length;
      const bad = { name: 'b.txt', bytes: VIRUS };
      const blocked = await brings([bad], { html, from: 'dev@example.org' }, { to: reply });
      await brings([bad], { html }, { spam: true });
      const limits = h.ctx.env.limits;
      h.ctx.env.limits = { ...limits, supportMailMegabytesPerDay: 0 };
      const flood = await brings([bad], { html }).finally(() => void (h.ctx.env.limits = limits));
      expect([blocked.mail.outcome, (await flood.view()).email.leftOut[0].reason]).toEqual(['blocked', 'too_much_mail']);
      expect(clamd.received.length).toBe(asked);
      expect(errorCode(await asAdmin(h, 'GET', `${blocked.at}/original`))).toBe('malware_detected');
      expect((await blocked.view()).email.hasOriginal).toBe(false);
      await isWhole();
    });

    it('and of one whose device is blocked, who is known only by the conversation', async () => {
      const { conversation } = await s.openAs({}, message('It crashes', { email: 'ana@example.org' }));
      const person = await m.requester(conversation.id);
      const reply = await m.replyTo(person.id);
      await m.admin('POST', `${s.base}/blocks`, { kind: 'device', value: person.deviceId! });
      const put = vi.spyOn(h.ctx.storage, 'putPending');
      const { mail, view } = await brings([picture], { html }, { to: reply });
      expect(mail.outcome).toBe('blocked');
      // Before any work was done for it, since such mail counts toward no ceiling.
      expect(put).not.toHaveBeenCalled();
      expect(await view()).toMatchObject(left('blocked'));
      expect(await stored()).toHaveLength(1);
      await isWhole();
    });
  });

  describe('viruses (SU-060)', () => {
    /** One message for two support databases, whose rows name one original, as the ledger has it. */
    const forTwo = async (takes: boolean) => {
      const other = `/v1/support-databases/${(await m.admin('POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Other' })).id}`;
      await m.link(other);
      await m.address(`other@${IN}`, {}, other);
      const original = mailWith([{ name: 'a.pdf', bytes: PDF }, { name: 'b.txt', bytes: VIRUS }]);
      const first = await m.arrive({ original }, takes);
      const second = await m.arrive({ original, to: `other@${IN}`, as: first.messageId }, false);
      await h.ctx.db.execute(sql`update email_inbound_mail set storage_key = ${`email/${m.emailId}/inbound/${first.id}.eml`} where id = ${second.id}`);
      await h.ctx.storage.delete(`email/${m.emailId}/inbound/${second.id}.eml`);
      return { first, second };
    };
    const noOriginal = async () => expect((await stored()).filter((key) => key.endsWith('.eml'))).toEqual([]);

    it('does not keep the original for another row that names it and is dealt with', async () => {
      const { first, second } = await forTwo(true);
      scanning();
      await takeMail(h.ctx);
      expect([await ledger(first.id), await ledger(second.id)]).toMatchObject([{ state: 'done', storageKey: null }, { state: 'done', storageKey: null, outcome: 'opened' }]);
      await noOriginal();
      await isWhole();
    });

    it('keeps it for a recipient that still waits, who has their entry, and not a moment longer', async () => {
      const { first, second } = await forTwo(false);
      await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now() + interval '1 hour' where id = ${second.id}`);
      scanning();
      await takeMail(h.ctx);
      expect(await ledger(first.id)).toMatchObject({ state: 'done', storageKey: null });
      expect((await ledger(second.id)).state).toBe('fetched');
      // Nobody could find it again.
      h.ctx.scanner = plain;
      await due();
      await takeMail(h.ctx);
      expect(await ledger(second.id)).toMatchObject({ state: 'done', outcome: 'opened', storageKey: null });
      expect(await m.conversations()).toHaveLength(2);
      await noOriginal();
      await isWhole();
    });

    it('gives both their entry when they are dealt with together', async () => {
      await forTwo(false);
      scanning();
      await takeMail(h.ctx);
      expect((await m.conversations()).map(({ source }) => source)).toEqual(['email', 'email']);
      await noOriginal();
      await isWhole();
    });

    it('goes where nobody has the address any more', async () => {
      const mail = await m.arrive({ original: mailWith([{ name: 'a.pdf', bytes: PDF }]), virus: true }, false);
      await h.ctx.db.execute(sql`delete from support_addresses`);
      await takeMail(h.ctx);
      expect(await ledger(mail.id)).toMatchObject({ state: 'done', outcome: 'nobody', storageKey: null });
      await noOriginal();
    });

    it('takes the file out of the conversation too, when a download finds the virus later', async () => {
      const { reply } = await m.begun();
      const { view, at, conversationId } = await brings([{ name: 'a.pdf', bytes: PDF }, { name: 'b.txt', bytes: VIRUS }], { html: `<p>${VIRUS}</p>` }, { to: reply });
      const [, bad] = (await view()).attachments;
      scanning();
      expect(errorCode(await asAdmin(h, 'GET', `${at}/original`))).toBe('malware_detected');
      expect(await view()).toMatchObject({ attachments: [{ name: 'a.pdf' }], email: { hasHtml: false, hasOriginal: false, leftOut: [{ name: 'The original', reason: 'infected' }, { name: 'b.txt', reason: 'infected' }, { name: 'The HTML', reason: 'infected' }] } });
      expect(errorCode(await asAdmin(h, 'GET', `${s.base}/attachments/${bad.id}`))).toBe('attachment_not_found');
      expect(conversationId).toBeDefined();
      await isWhole();
    });

    it('keeps no file, HTML or original of what the provider says is infected', async () => {
      const { mail, view } = await brings([{ name: 'a.pdf', bytes: PDF }], { html: '<p>Hello</p>' }, { virus: true });
      expect(await view()).toMatchObject({ text: expect.stringContaining('Here they are.'), attachments: [], email: { hasHtml: false, hasOriginal: false, leftOut: expect.arrayContaining([{ name: 'The original', reason: 'infected' }, { name: 'a.pdf', reason: 'infected' }]) } });
      expect(mail).toMatchObject({ state: 'done', outcome: 'opened' });
      expect(await stored()).toEqual([]);
    });

    it('leaves out the one that the scanner finds, with the original that holds it, and keeps the others', async () => {
      scanning();
      const { mail, at, view } = await brings([{ name: 'a.pdf', bytes: PDF }, { name: 'b.txt', bytes: VIRUS }]);
      const { attachments, email } = await view();
      expect(attachments.map(({ name }: { name: string }) => name)).toEqual(['a.pdf']);
      expect(reasons(email.leftOut)).toEqual(['The original: infected', 'b.txt: infected']);
      expect(email.hasOriginal).toBe(false);
      expect((await asAdmin(h, 'GET', `${at}/original`)).statusCode).toBe(404);
      expect((await ledger(mail.id)).storageKey).toBeNull();
      expect(await stored()).toHaveLength(1);
      await isWhole();
    });

    it('looks at the HTML too, and leaves it out when it is infected, or when too much mail came', async () => {
      const limits = h.ctx.env.limits;
      h.ctx.env.limits = { ...limits, supportMailMegabytesPerDay: 0 };
      const flood = await brings([], { html: '<p>x</p>' }).finally(() => void (h.ctx.env.limits = limits));
      expect((await flood.view()).email).toMatchObject({ hasHtml: false, hasOriginal: true, leftOut: [{ name: 'The HTML', reason: 'too_much_mail' }] });
      scanning();
      const { view } = await brings([], { html: `<p>${VIRUS}</p>` });
      expect((await view()).email).toMatchObject({ hasHtml: false, hasOriginal: false, leftOut: [{ name: 'The original', reason: 'infected' }, { name: 'The HTML', reason: 'infected' }] });
      await isWhole();
    });

    it('looks in the original for what it did not take: a virus after the twentieth, or in what cannot be read', async () => {
      scanning();
      const { view } = await brings([...some(20), { name: 'b.txt', bytes: VIRUS }]);
      expect(reasons((await view()).email.leftOut)).toEqual(['The original: infected', 'b.txt: too_many_files']);
      const { rows: [entry] } = await m.arrive({ original: Buffer.from(`From: ana@example.org\r\nContent-Type: text/plain; charset=x-nobody\r\n\r\n\xff\xfe ${VIRUS}`, 'latin1') }).then(({ id }) => h.ctx.db.execute<{ text: string; mail_fault: string }>(sql`select text, mail_fault from support_entries where inbound_id = ${id}`));
      expect(entry).toMatchObject({ mail_fault: 'unreadable', text: expect.not.stringContaining('downloaded') });
      await isWhole();
    });

    it('waits for a scanner that is required and away, stores nothing meanwhile, and loses nothing', async () => {
      scanning({ INLET_CLAMAV_PORT: '1', INLET_MALWARE_SCAN_REQUIRED: 'true' });
      const { mail } = await brings([{ name: 'a.pdf', bytes: PDF }]);
      expect(mail.state).toBe('fetched');
      expect(mail.problem).toContain('upload_failed');
      expect(await m.conversations()).toEqual([]);
      await isWhole();
      scanning({ INLET_MALWARE_SCAN_REQUIRED: 'true' });
      await due();
      await takeMail(h.ctx);
      expect(await ledger(mail.id)).toMatchObject({ state: 'done', outcome: 'opened' });
      expect((await files()).map(({ name }) => name)).toEqual(['a.pdf']);
      await isWhole();
    });

    it('names a file that the scanner does not take for its length, when scanning is required', async () => {
      const long = await startFakeClamd((bytes) => (bytes.length > 100 ? 'INSTREAM size limit exceeded. ERROR' : 'stream: OK'));
      try {
        scanning({ INLET_MALWARE_SCAN_REQUIRED: 'true', INLET_CLAMAV_PORT: String(long.port) });
        const { at, view } = await brings([{ name: 'a.pdf', bytes: PDF }, { name: 'b.txt', bytes: Buffer.alloc(200, 'a') }]);
        expect(reasons((await view()).email.leftOut)).toEqual(['b.txt: not_scanned']);
        // Nor is it given with the original.
        expect(errorCode(await asAdmin(h, 'GET', `${at}/original`))).toBe('file_too_large');
      } finally {
        await long.close();
      }
    });
  });

  describe('once each, whatever stops (SU-054)', () => {
    it('makes sure of the files again when the storage failed after the entry was written', async () => {
      const mark = vi.spyOn(h.ctx.storage, 'markBound').mockRejectedValueOnce(new Error('away'));
      const { mail } = await brings([{ name: 'a.pdf', bytes: PDF }, { name: 'b.pdf', bytes: PDF }], { html: '<p>x</p>' });
      expect(mail.state).toBe('fetched');
      mark.mockRestore();
      await due();
      await takeMail(h.ctx);
      expect(await ledger(mail.id)).toMatchObject({ state: 'done', outcome: 'there_already' });
      expect(await files()).toHaveLength(2);
      expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.inboundId, mail.id))).toBe(1);
      await isWhole();
    });

    it('lets go of an infected original also when it was stopped before', async () => {
      scanning();
      vi.spyOn(h.ctx.storage, 'markBound').mockRejectedValueOnce(new Error('away'));
      const { mail } = await brings([{ name: 'a.pdf', bytes: PDF }, { name: 'b.txt', bytes: VIRUS }]);
      expect(mail.state).toBe('fetched');
      await due();
      await takeMail(h.ctx);
      expect(await ledger(mail.id)).toMatchObject({ state: 'done', storageKey: null });
      await isWhole();
    });

    it('keeps no file of what makes no entry, such as the same message at another address', async () => {
      await m.address(`sales@${IN}`);
      const original = mailWith([{ name: 'a.pdf', bytes: PDF }]);
      const first = await m.arrive({ original });
      expect(await m.arrive({ original, to: `sales@${IN}`, as: first.messageId })).toMatchObject({ outcome: 'same_message' });
      expect(await files()).toHaveLength(1);
      await isWhole();
    });

    it('takes the files along to the conversation that goes on from a closed one', async () => {
      const { id, reply } = await m.begun();
      await m.set(id, 'solved');
      await h.ctx.db.execute(sql`update support_conversations set solved_at = now() - interval '31 days'`);
      const one = await brings([{ name: 'a.pdf', bytes: PDF }], {}, { to: reply });
      const two = await brings([{ name: 'b.pdf', bytes: PDF }], {}, { to: reply });
      expect(one.conversationId).not.toBe(id);
      expect(two.conversationId).toBe(one.conversationId);
      expect((await files()).map(({ name }) => name).sort()).toEqual(['a.pdf', 'b.pdf']);
      await isWhole();
    });
  });

  describe('handing them out (section 11)', () => {
    it('gives every file as a download that no browser shows, by its name, to the team', async () => {
      const { view } = await brings([{ name: 'page.html', type: 'text/html', bytes: Buffer.from(HOSTILE) }, { name: 'été "1"\'.svg', type: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') }, { name: 'photo.png', bytes: await png(6, 4) }]);
      const { attachments } = await view();
      expect(attachments.map(({ type }: { type: string }) => type)).toEqual(['text/plain', 'text/plain', 'image/webp']);
      const got = await Promise.all(attachments.map(({ id }: { id: string }) => asAdmin(h, 'GET', `${s.base}/attachments/${id}`)));
      expect(got.map(({ headers }) => headers['content-type'])).toEqual(['application/octet-stream', 'application/octet-stream', 'image/webp']);
      for (const { statusCode, headers } of got) {
        expect(statusCode).toBe(200);
        expect(headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; sandbox" });
        expect(headers['content-disposition']).toMatch(/^attachment; filename="/);
      }
      expect(got[0]!.body).toBe(HOSTILE);
      expect(got[1]!.headers['content-disposition']).toBe(`attachment; filename="_t_ _1__.svg"; filename*=UTF-8''%C3%A9t%C3%A9%20%221%22%27.svg`);
      expect(got[2]!.headers['content-disposition']).toBe(`attachment; filename="${attachments[2].id}.webp"`);
    });

    it('shows the person what they sent, files without a text included, and nothing of anybody else', async () => {
      const { conversation, participantSecret: secret } = await s.openAs({}, message('It crashes', { email: 'ana@example.org' }));
      const reply = await m.replyTo((await m.requester(conversation.id)).id);
      const own = await brings([{ name: 'log.txt', bytes: Buffer.from('all of it') }], { text: null }, { to: reply });
      const others = [
        await brings([{ name: 'stranger.pdf', bytes: PDF }], { from: 'Eve <eve@example.net>' }, { to: reply }),
        await brings([{ name: 'forged.pdf', bytes: PDF }], {}, { to: reply, verified: false }),
        // Nothing of it was kept: an empty message would be all they see.
        await brings([{ name: 'run.exe', bytes: PROGRAM }], { text: null }, { to: reply }),
      ];
      const read = (await s.client('GET', `/conversations/${conversation.id}`, undefined, { secret: secret! })).json();
      expect(read.entries.map(({ text, attachments }: any) => [text, attachments])).toEqual([
        ['It crashes', []],
        ['', [{ id: expect.any(String), name: 'log.txt', type: 'text/plain', bytes: 9, width: null, height: null }]],
      ]);
      const get = async (entryId: string, proof: object) => {
        const [file] = await h.ctx.db.select().from(supportAttachments).where(eq(supportAttachments.entryId, entryId));
        return s.client('GET', `/attachments/${file!.id}`, undefined, proof);
      };
      const mine = await get(own.entryId!, { secret });
      expect(mine).toMatchObject({ statusCode: 200, body: 'all of it' });
      expect(mine.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff', 'content-disposition': `attachment; filename="log.txt"; filename*=UTF-8''log.txt` });
      for (const { entryId } of others.slice(0, 2)) expect(errorCode(await get(entryId!, { secret }))).toBe('attachment_not_found');
      expect(errorCode(await get(own.entryId!, {}))).toBe('attachment_not_found');
    });
  });

  describe('its HTML (SU-059)', () => {
    const picture = (id: string, bytes: Buffer): Part => ({ name: 'logo.png', type: 'image/png', id, inline: true, bytes });

    it('is data, with the images it names inside it, for whoever may read the conversation', async () => {
      const { at, view } = await brings([picture('logo@x', await png(6, 4)), { ...picture('moving', await animatedGif()), name: 'm.gif' }], {
        text: null,
        html: `${HOSTILE}<img src="cid:logo@x"><img src='cid:logo%40x'><td background=cid:logo&#64;x><img src="cid:moving"><img src="cid:nobody">`,
      });
      expect((await view()).email).toMatchObject({ hasHtml: true, hasOriginal: true });
      const viewer = await addMember(h, s, 'vic', 'viewer');
      const answer = await viewer.call('GET', `${at}/html`.slice(s.base.length));
      expect(answer.statusCode).toBe(200);
      expect(answer.headers).toMatchObject({ 'content-type': expect.stringContaining('application/json'), 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      const { html } = answer.json();
      const [, image] = /src="(data:image\/webp;base64,[A-Za-z0-9+/=]+)"/.exec(html)!;
      expect(html).toBe(`${HOSTILE}<img src="${image}"><img src='${image}'><td background=${image}><img src="cid:moving"><img src="cid:nobody">`);
      const other = await m.begun();
      const [entry] = await m.messages(other.id);
      expect(errorCode(await asAdmin(h, 'GET', `${s.base}/conversations/${other.id}/entries/${entry!.id}/html`))).toBe('not_found');
      // Under another conversation it is not there.
      expect(errorCode(await asAdmin(h, 'GET', `${at.replace(/cnv_\w+/, other.id)}/html`))).toBe('not_found');
    });

    it('does not grow without end where it names an image again and again', async () => {
      const noise = Buffer.from(Array.from({ length: 300 * 300 * 3 }, (_, i) => (i * i * 7919) % 251));
      const { at } = await brings([picture('logo', await sharp(noise, { raw: { width: 300, height: 300, channels: 3 } }).png().toBuffer())], { html: '<img src="cid:logo">'.repeat(20_000) });
      const { html } = (await asAdmin(h, 'GET', `${at}/html`)).json();
      expect(html.length).toBeLessThan(12_000_000);
      expect(html).toContain('data:image/webp;base64,');
    });

    it('reads no more images than there is room for', async () => {
      const { at } = await brings(await Promise.all([1, 2, 3].map(async (n) => ({ ...picture(`p${n}`, await png(6, 4)), name: `${n}.png` }))), { html: '<img src="cid:p1"><img src="cid:p1"><img src="cid:p2"><img src="cid:p3">' });
      const get = vi.spyOn(h.ctx.storage, 'get');
      const was = mailFileLimits.inlineMax;
      mailFileLimits.inlineMax = 2 * (Math.ceil((await files())[0]!.bytes / 3) * 4 + 40);
      try {
        const { html } = (await asAdmin(h, 'GET', `${at}/html`)).json();
        expect(html.match(/data:/g)).toHaveLength(2);
        // The HTML, and one image.
        expect(get).toHaveBeenCalledTimes(2);
      } finally {
        mailFileLimits.inlineMax = was;
      }
    });
  });

  describe('its original (SU-054, SU-140)', () => {
    it('is a download for an Admin alone, without the reply address', async () => {
      const { reply } = await m.begun();
      const original = mailWith([{ name: 'run.exe', bytes: PROGRAM }], { headers: [`To: ${reply}`] });
      const mail = await m.arrive({ to: reply, original });
      const [entry] = await h.ctx.db.select().from(supportEntries).where(eq(supportEntries.inboundId, mail.id));
      const at = `${s.base}/conversations/${entry!.conversationId}/entries/${entry!.id}/original`;
      const answer = await asAdmin(h, 'GET', at);
      expect(answer.statusCode).toBe(200);
      expect(answer.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${entry!.id}.eml"`, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; sandbox" });
      expect(answer.body).toBe(original.toString().replace(reply, 'reply address'));
      const creator = await addMember(h, s, 'cleo', 'creator');
      expect(errorCode(await creator.call('GET', at.slice(s.base.length)))).toBe('forbidden');
      const elsewhere = await m.begun();
      expect(errorCode(await asAdmin(h, 'GET', at.replace(/cnv_\w+/, elsewhere.id)))).toBe('not_found');
    });

    it('is looked at again by the scanner before it is given, and goes when that finds a virus by then', async () => {
      const { mail, at, view } = await brings([{ name: 'b.exe', bytes: VIRUS }]);
      expect((await view()).email.hasOriginal).toBe(true);
      scanning({ INLET_CLAMAV_PORT: '1', INLET_MALWARE_SCAN_REQUIRED: 'true' });
      expect(errorCode(await asAdmin(h, 'GET', `${at}/original`))).toBe('upload_failed');
      scanning();
      expect(errorCode(await asAdmin(h, 'GET', `${at}/original`))).toBe('malware_detected');
      expect((await view()).email.hasOriginal).toBe(false);
      expect((await ledger(mail.id)).storageKey).toBeNull();
      await isWhole();
    });

    it('goes after 30 days, and the entry with its files and its HTML stays', async () => {
      const { at, view } = await brings([{ name: 'a.pdf', bytes: PDF }], { html: '<p>x</p>' });
      await h.ctx.db.execute(sql`update email_inbound_mail set created_at = now() - interval '29 days', forgotten_at = now()`);
      await forgetOldMail(h.ctx.db, m.emailId, 100);
      expect((await view()).email.hasOriginal).toBe(true);
      await h.ctx.db.execute(sql`update email_inbound_mail set created_at = now() - interval '31 days'`);
      await forgetOldMail(h.ctx.db, m.emailId, 100);
      expect(await view()).toMatchObject({ email: { hasOriginal: false, hasHtml: true }, attachments: [{ name: 'a.pdf' }] });
      expect(errorCode(await asAdmin(h, 'GET', `${at}/original`))).toBe('not_found');
      expect(await stored()).toHaveLength(2);
      await isWhole();
    });
  });

  describe('what goes with it (SU-004, SU-018, SU-140)', () => {
    const remove = async (conversationId: string) => {
      const { number } = await m.read(conversationId);
      return asAdmin(h, 'DELETE', `${s.base}/conversations/${conversationId}`, { confirm: String(number) });
    };

    it('deletes files, HTML and original with the conversation, and leaves no name in the ledger', async () => {
      const { mail, conversationId } = await brings([{ name: 'a.pdf', bytes: PDF }], { html: '<p>x</p>' });
      expect(await stored()).toHaveLength(3);
      expect((await remove(conversationId)).statusCode).toBeLessThan(300);
      expect(await stored()).toEqual([]);
      expect(await ledger(mail.id)).toMatchObject({ state: 'done', outcome: 'opened', storageKey: null });
      expect(JSON.stringify((await ledger(mail.id)).notice)).not.toContain('ana@');
    });

    it.each(['one after the other', 'at once'])('keeps an original that the entry of another support database names, until that goes too: %s', async (how) => {
      const other = `/v1/support-databases/${(await m.admin('POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Other' })).id}`;
      await m.link(other);
      await m.address(`other@${IN}`, {}, other);
      const original = mailWith([{ name: 'a.pdf', bytes: PDF }]);
      const first = await m.arrive({ original });
      const second = await m.arrive({ original, to: `other@${IN}`, as: first.messageId });
      // As the ledger has it: one original for all the recipients of a message.
      await h.ctx.db.execute(sql`update email_inbound_mail set storage_key = ${`email/${m.emailId}/inbound/${first.id}.eml`} where id = ${second.id}`);
      await h.ctx.storage.delete(`email/${m.emailId}/inbound/${second.id}.eml`);
      const [one, two] = await m.conversations();
      expect([first.outcome, second.outcome]).toEqual(['opened', 'opened']);
      const removeOther = () => asAdmin(h, 'DELETE', `${other}/conversations/${two!.id}`, { confirm: String(two!.number) });
      if (how === 'at once') {
        for (const { statusCode } of await Promise.all([remove(one!.id), removeOther()])) expect(statusCode).toBeLessThan(300);
      } else {
        expect((await remove(one!.id)).statusCode).toBeLessThan(300);
        await isWhole();
        expect((await stored()).filter((key) => key.endsWith('.eml'))).toHaveLength(1);
        expect((await removeOther()).statusCode).toBeLessThan(300);
      }
      expect(await stored()).toEqual([]);
    });

    it('does not keep an original for a second address of ours, whose mail made no entry', async () => {
      await m.address(`sales@${IN}`);
      const original = mailWith([]);
      const first = await m.arrive({ original });
      const second = await m.arrive({ original, to: `sales@${IN}`, as: first.messageId });
      await h.ctx.db.execute(sql`update email_inbound_mail set storage_key = ${`email/${m.emailId}/inbound/${first.id}.eml`} where id = ${second.id}`);
      await h.ctx.storage.delete(`email/${m.emailId}/inbound/${second.id}.eml`);
      await remove((await m.conversations())[0]!.id);
      expect(await stored()).toEqual([]);
    });

    it('deletes them by retention, and with the support database or the project', async () => {
      const old = await brings([{ name: 'a.pdf', bytes: PDF }], { html: '<p>x</p>' });
      await m.set(old.conversationId, 'solved');
      await h.ctx.db.execute(sql`update support_conversations set last_entry_at = now() - interval '25 months'`);
      expect(await runSupportRetention(h.ctx)).toBe(1);
      expect(await stored()).toEqual([]);

      const bring = () => brings([{ name: 'a.pdf', bytes: PDF }], { html: '<p>x</p>' });
      await bring();
      const { rows: [database] } = await h.ctx.db.execute<{ name: string }>(sql`select name from support_databases where id = ${s.databaseId}`);
      expect((await asAdmin(h, 'DELETE', s.base, { confirm: database!.name })).statusCode).toBeLessThan(300);
      expect(await stored()).toEqual([]);
    });

    it('deletes them with the project', async () => {
      await brings([{ name: 'a.pdf', bytes: PDF }], { html: '<p>x</p>' });
      await deleteProject(h.ctx, s.projectId, true);
      expect(await stored()).toEqual([]);
    });
  });
});
