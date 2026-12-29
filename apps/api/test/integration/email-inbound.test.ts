import { spawn } from 'node:child_process';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { asc, eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../../src/context.js';
import { emailConnections, emailInboundMail, emailIncidents, emailReceivingDomains } from '../../src/db/schema.js';
import { forgetHangs, mailTimings, registerConsumer, storeNotices, takeMail } from '../../src/services/email/inbound/mail.js';
import { receiveEvents, storeEvents } from '../../src/services/email/provider-events.js';
import { MailPulls } from '../../src/services/email/provider-pulls.js';
import { ReceivingFailure } from '../../src/services/email/providers/contract.js';
import { Storage } from '../../src/lib/storage.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_BUCKET, TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';
import { FAKE_CAPABILITIES, installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake } from '../setup/mail.js';
import { hangs, mailFrom, MAIL_DOMAIN, Mailroom, makeEntries, noticeOf, receivingDomain, testConsumer } from '../setup/mailroom.js';

/** The ledger of what arrived (SU-054, EM-232, EM-247): never lost, and never twice. */

const HELLO = `hello@${MAIL_DOMAIN}`;
const SALES = `sales@${MAIL_DOMAIN}`;
const CAPABILITIES = { ...FAKE_CAPABILITIES, receives: { spam: true, virus: true, dkimComparesFrom: true, largest: 40_000_000 } };

describe('the ledger of what arrived', () => {
  let h: Harness;
  let s3: S3Client;
  let room: Mailroom;
  let support: ReturnType<typeof testConsumer>;
  let id: string;
  let connectionId: string;
  let connection: { id: string; emailDatabaseId: string };

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    s3 = new S3Client({ endpoint: TEST_ENV.INLET_S3_ENDPOINT, region: TEST_ENV.INLET_S3_REGION, forcePathStyle: true, credentials: { accessKeyId: TEST_ENV.INLET_S3_ACCESS_KEY_ID, secretAccessKey: TEST_ENV.INLET_S3_SECRET_ACCESS_KEY } });
    await makeEntries(h.ctx.db);
  });
  afterAll(async () => {
    await h.ctx.db.execute(sql`drop table test_entries`);
    s3.destroy();
    await h.close();
  });
  beforeEach(async () => {
    mailTimings.limitMs = 60_000;
    await h.reset();
    await h.ctx.db.execute(sql`truncate test_entries`);
    room = new Mailroom();
    installFakeProvider().use(CAPABILITIES).receive = () => room.operations();
    support = testConsumer();
    registerConsumer(support.consumer);
    id = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Shop')}/email-databases`, { name: 'Harbour' })).json().id;
    ({ connectionId } = await connectFake(h.ctx, id, { capabilities: CAPABILITIES }));
    connection = { id: connectionId, emailDatabaseId: id };
    await receivingDomain(h.ctx, id, connectionId);
  });

  const rows = () => h.ctx.db.select().from(emailInboundMail).orderBy(asc(emailInboundMail.recipient));
  const states = async () => (await rows()).map(({ recipient, state }) => `${recipient.split('@')[0]} ${state}`);
  const entries = async () => (await h.ctx.db.execute<{ words: string }>(sql`select words from test_entries order by words`)).rows.map(({ words }) => words);
  const objects = async (of = id) => ((await s3.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET, Prefix: `email/${of}/` }))).Contents ?? []).map(({ Key }) => Key!);
  const now = () => h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now()`);
  const old = (hours: number) => h.ctx.db.execute(sql`update email_inbound_mail set created_at = now() - make_interval(hours => ${hours}), next_attempt_at = now()`);
  const incidents = () => h.ctx.db.select().from(emailIncidents).where(eq(emailIncidents.kind, 'receiving'));
  const domain = async (name = MAIL_DOMAIN) => (await h.ctx.db.select().from(emailReceivingDomains).where(eq(emailReceivingDomains.name, name)))[0]!;
  const read = async (ctx: AppContext = h.ctx) => {
    const pulls = new MailPulls(ctx);
    await pulls.drain();
    await pulls.stop();
  };

  it('keeps one of a notice told three times, and one for each recipient of ours', async () => {
    const notice = room.arrives('m1', ['Hello@Help.Example.com', SALES]);
    expect(await Promise.all([1, 2, 3].map(() => storeNotices(h.ctx, connection, [notice])))).toEqual(expect.arrayContaining([2, 0, 0]));
    expect(await states()).toEqual(['hello stored', 'sales stored']);
    expect((await domain()).lastMailAt).toEqual(notice.receivedAt);
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: Hello`, `${SALES}: Hello`]);
    expect(room.calls).toEqual(['fetch m1', 'forget m1']);
    // One original for both.
    expect(await objects()).toEqual([(await rows())[0]!.storageKey]);
    expect(support.took.find(({ recipient }) => recipient === HELLO)).toMatchObject({ verified: true, returnPath: 'ana@example.org', read: { subject: 'Hello' }, original: mailFrom('Ana <ana@example.org>') });
    expect(await rows()).toMatchObject([1, 2].map(() => ({ state: 'done', consumer: 'test', consumerDatabaseId: 'sdb_test', outcome: 'entry', forgottenAt: expect.any(Date) })));
  });

  it('adds the recipients of a second notice from the original that Inlet kept', async () => {
    await receivingDomain(h.ctx, id, connectionId, 'eu.example.com');
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    await takeMail(h.ctx);
    expect(room.copies.size).toBe(0);
    await storeNotices(h.ctx, connection, [noticeOf('m1', ['hello@eu.example.com'])]);
    await takeMail(h.ctx);
    expect(await entries()).toEqual(['hello@eu.example.com: Hello', `${HELLO}: Hello`]);
    expect(room.calls.filter((call) => call.startsWith('fetch'))).toEqual(['fetch m1']);
    expect(await objects()).toHaveLength(1);
  });

  it('deletes unread, and counts, what no consumer claims, once a second notice had time to come', async () => {
    room.arrives('m1', [`nobody@${MAIL_DOMAIN}`, `"odd one"@${MAIL_DOMAIN}`]);
    await read();
    await takeMail(h.ctx);
    expect(await states()).toEqual(['"odd one" done', 'nobody done']);
    expect((await domain()).unknownMail).toBe(2);
    expect(room.copies.size).toBe(1);
    // Told of again meanwhile, for somebody we know.
    await storeNotices(h.ctx, connection, [noticeOf('m1', [HELLO])]);
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: Hello`]);
    expect(room.copies.size).toBe(0);

    room.arrives('m2', [`nobody@${MAIL_DOMAIN}`]);
    await read();
    await takeMail(h.ctx);
    await old(2);
    await takeMail(h.ctx);
    expect(room.calls).not.toContain('fetch m2');
    expect(room.copies.size).toBe(0);
    expect((await domain()).unknownMail).toBe(3);
    expect((await rows()).filter(({ providerMessageId }) => providerMessageId === 'm2')).toMatchObject([{ state: 'done', consumer: null, notice: null, storageKey: null }]);
  });

  it('leaves alone what is addressed to a domain that is not registered on that connection', async () => {
    const other = await connectFake(h.ctx, id, { domain: 'two.example.com', streams: [] });
    await receivingDomain(h.ctx, id, other.connectionId, 'other.example.com');
    room.arrives('m1', ['hello@other.example.com', 'hello@elsewhere.example.com']);
    expect(await storeNotices(h.ctx, connection, room.queue)).toBe(0);
    await takeMail(h.ctx);
    expect(await rows()).toEqual([]);
    expect(room.copies.size).toBe(1);
    // Nor is what waited when its domain was deleted.
    await storeNotices(h.ctx, connection, [room.arrives('m2', [`nobody@${MAIL_DOMAIN}`])]);
    await h.ctx.db.execute(sql`delete from email_receiving_domains`);
    await takeMail(h.ctx);
    await old(2);
    await takeMail(h.ctx);
    expect(await rows()).toMatchObject([{ state: 'done', notice: null }]);
    expect([...room.copies.keys()]).toEqual(['m1', 'm2']);
  });

  it('counts at once a proven event of mail that is for none of our domains', async () => {
    const [row] = await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId));
    const event = { eventId: 'e1', payload: { type: 'email.received' }, notice: null };
    await storeEvents(h.ctx, row!, [event, { eventId: 'e2', payload: {} }]);
    await storeEvents(h.ctx, row!, [event]);
    expect((await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!.eventsUnmatched).toBe(1);
  });

  it('tries for 24 hours, then hands the notice over as lost and opens an incident', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    room.before = (call) => { if (call.startsWith('fetch')) throw new Error('The quota is used up.'); };
    const waits: number[] = [];
    for (let n = 0; n < 13; n += 1) {
      await now();
      await takeMail(h.ctx);
      waits.push(Math.round(((await rows())[0]!.nextAttemptAt.getTime() - Date.now()) / 1_000));
    }
    expect(waits.map((wait, n) => Math.abs(wait - Math.min(3_600, 2 ** (n + 1))) <= 2)).toEqual(waits.map(() => true));
    expect(await rows()).toMatchObject([{ state: 'stored', problem: 'The quota is used up.' }]);
    await old(23);
    await takeMail(h.ctx);
    expect(support.lost).toEqual([]);
    await old(25);
    await takeMail(h.ctx);
    expect(support.lost).toMatchObject([{ mail: { recipient: HELLO, from: 'Ana <ana@example.org>', subject: 'Hello', returnPath: 'ana@example.org', receivedAt: expect.any(Date), stored: false }, reason: { code: 'not_fetched', message: expect.stringContaining('quota') } }]);
    expect(await entries()).toEqual([`${HELLO}: lost, not_fetched`]);
    expect(await rows()).toMatchObject([{ state: 'failed', notice: null, storageKey: null }]);
    expect(await incidents()).toMatchObject([{ subject: `${connectionId} lost`, closedAt: null, figures: { code: 'mail_lost' } }]);
    // What Inlet never had stays where a person may find it.
    await now();
    await takeMail(h.ctx);
    // Nor does one that nobody claims take it along, told of later.
    await storeNotices(h.ctx, connection, [noticeOf('m1', [`nobody@${MAIL_DOMAIN}`])]);
    await takeMail(h.ctx);
    await old(2);
    await takeMail(h.ctx);
    expect((await rows()).map(({ forgottenAt }) => forgottenAt !== null)).toEqual([true, true]);
    expect(room.copies.size).toBe(1);
  });

  it('gives a mail that waited for more than a day its tries', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    await old(72);
    let failures = 0;
    room.before = (call) => { if (call.startsWith('fetch') && (failures += 1) < 5) throw new Error('Not now.'); };
    for (let n = 0; n < 5; n += 1) {
      await takeMail(h.ctx);
      await now();
    }
    expect(await entries()).toEqual([`${HELLO}: Hello`]);
  });

  it.each(['gone', 'too_large'] as const)('gives up at once on one that is %s, and waits when the credential may not', async (reason) => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    let why: 'gone' | 'too_large' | 'denied' = 'denied';
    room.before = (call) => { if (call.startsWith('fetch')) throw new ReceivingFailure(why, 'A right is missing.'); };
    await takeMail(h.ctx);
    expect(await rows()).toMatchObject([{ state: 'stored', problem: 'A right is missing.' }]);
    why = reason;
    await now();
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: lost, ${reason}`]);
    expect(await incidents()).toHaveLength(1);
  });

  it('hands over as lost what waits when its connection is deleted, and what Inlet has already as ever', async () => {
    room.before = (call) => { if (call === 'fetch m1') throw new Error('Not now.'); };
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO]), room.arrives('m2', [SALES])]);
    const take = support.consumer.take;
    support.consumer.take = () => Promise.reject(new Error('not now'));
    await takeMail(h.ctx);
    support.consumer.take = take;
    await h.ctx.db.execute(sql`delete from email_receiving_domains`);
    await h.ctx.db.execute(sql`delete from email_stream_assignments where connection_id = ${connectionId}`);
    const answer = await asAdmin(h, 'DELETE', `/v1/email-databases/${id}/connections/${connectionId}`);
    expect(answer.statusCode, answer.body).toBeLessThan(300);
    await now();
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: lost, connection_deleted`, `${SALES}: Hello`]);
    expect(support.took[0]).toMatchObject({ verified: false });
    expect(await rows()).toMatchObject([{ state: 'failed', forgottenAt: expect.any(Date) }, { state: 'done', forgottenAt: expect.any(Date) }]);
  });

  it('keeps the original of what a consumer could not take for a day, and one that fails holds back no other', async () => {
    const take = support.consumer.take;
    support.consumer.take = (ctx, mail) => (mail.recipient === HELLO ? Promise.reject(new Error(`no room for ${mail.recipient}`)) : take(ctx, mail));
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO, SALES])]);
    await takeMail(h.ctx);
    expect(await states()).toEqual(['hello fetched', 'sales done']);
    expect(room.copies.size).toBe(0);
    // The recipient may be a reply address.
    expect((await rows())[0]!.problem).toBe('It failed with Error.');
    await h.ctx.db.execute(sql`update email_inbound_mail set attempts = 20`);
    await old(25);
    await takeMail(h.ctx);
    expect(support.lost).toMatchObject([{ mail: { recipient: HELLO, stored: true, from: 'Ana <ana@example.org>' }, reason: { code: 'not_taken' } }]);
    expect(await objects()).toHaveLength(1);
  });

  it('says in no log line whom a mail was for or from', async () => {
    const lines: string[] = [];
    const ctx = { ...h.ctx, log: pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) }) };
    room.arrives('m1', [HELLO]);
    room.before = (call) => { if (call !== 'pull') throw Object.assign(new Error(`${HELLO} from ana@example.org`), { code: 'EFAULT' }); };
    await read(ctx);
    await now();
    await takeMail(ctx);
    expect(lines).toHaveLength(2);
    expect(lines.join()).not.toMatch(/hello@|ana@/);
    expect((await rows())[0]!.problem).toBe('It failed with Error EFAULT.');
  });

  it('keeps one that cannot be read, and says so to the consumer', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO], Buffer.concat([Buffer.from('From: a@example.org\r\n\r\n'), Buffer.alloc(3_000_000, '\n')]))]);
    await takeMail(h.ctx);
    expect(support.took).toMatchObject([{ read: null, verified: false }]);
    expect(await states()).toEqual(['hello done']);
  });

  it('does not ask for the second message before the first is dealt with to its end', async () => {
    const large = () => mailFrom('Ana <ana@example.org>', 'Large', `${'a'.repeat(998)}\r\n`.repeat(39_000));
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO], large()), room.arrives('m2', [HELLO], large())]);
    const steps: string[] = [];
    room.before = (call) => void steps.push(call);
    const take = support.consumer.take;
    support.consumer.take = async (ctx, mail) => {
      const answer = await take(ctx, mail);
      steps.push('taken');
      return answer;
    };
    await takeMail(h.ctx);
    // The second is not asked for before the first is dealt with to its end.
    const [first, second] = steps[0] === 'fetch m1' ? ['m1', 'm2'] : ['m2', 'm1'];
    expect(steps).toEqual([`fetch ${first}`, 'taken', `forget ${first}`, `fetch ${second}`, 'taken', `forget ${second}`]);
  });

  it('posts are taken while held, the queue is not read', async () => {
    const held: AppContext = { ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: '2026-12-27' } };
    room.arrives('m1', [HELLO]);
    await read(held);
    expect(room.calls).toEqual([]);
    // As a post does.
    expect(await storeNotices(held, connection, [noticeOf('m1', [HELLO])])).toBe(1);
    await takeMail(held);
    expect(room.calls).toEqual([]);
    expect(await states()).toEqual(['hello stored']);
    await h.ctx.db.execute(sql`update email_databases set released_hold_label = '2026-12-27'`);
    await read(held);
    await takeMail(held);
    expect(room.calls).toEqual(['pull', 'done', 'pull', 'done', 'fetch m1', 'forget m1']);
    expect(await entries()).toEqual([`${HELLO}: Hello`]);
  });

  it('answers a post only once its notice is committed', async () => {
    const provider = installFakeProvider().use(CAPABILITIES);
    const connect = provider.adapter.connect;
    provider.adapter.connect = (account) => ({ ...connect(account), readEvents: () => [{ eventId: 'e1', payload: {}, notice: noticeOf('m1', [HELLO]) }] });
    // Another client than the one kept.
    await h.ctx.db.execute(sql`update email_connections set settings = '{"again": 1}' where id = ${connectionId}`);
    const post = () => receiveEvents(h.ctx, connectionId, { headers: {}, body: Buffer.alloc(0), query: {}, now: new Date() });
    await h.ctx.db.execute(sql`alter table email_inbound_mail rename to away`);
    try {
      await expect(post()).rejects.toThrow();
    } finally {
      await h.ctx.db.execute(sql`alter table away rename to email_inbound_mail`);
    }
    expect(await post()).toBe(1);
    expect(await states()).toEqual(['hello stored']);
  });

  it('asks a provider that posts for what no post told of, from the beginning of a set-up and then once an hour', async () => {
    room.posts = [];
    const [{ setUpBeganAt }] = [await domain()];
    room.copies.set('m1', mailFrom('Ana <ana@example.org>'));
    room.untold = [noticeOf('m1', [HELLO])];
    await read();
    expect(room.posts).toHaveLength(1);
    expect(room.posts[0]!.since.getTime()).toBe(setUpBeganAt!.getTime() - 5 * 60_000);
    expect(await states()).toEqual(['hello stored']);
    await read();
    expect(room.posts).toHaveLength(1);
    await h.ctx.db.execute(sql`update email_connections set mail_read_at = now() - interval '3 hours' where id = ${connectionId}`);
    await h.ctx.db.execute(sql`update email_receiving_domains set set_up_began_at = now() - interval '9 days', set_up_at = now() - interval '9 days'`);
    room.before = () => { throw new Error('Not now.'); };
    await read();
    room.before = () => undefined;
    await read();
    expect(Math.round((Date.now() - room.posts[1]!.since.getTime()) / 60_000)).toBe(185);
    await read();
    expect(room.posts).toHaveLength(2);
  });

  it('tells the team when a provider has not answered for ten minutes, and when it does again', async () => {
    room.before = () => { throw new Error('Not now.'); };
    const pulls = new MailPulls(h.ctx) as MailPulls & { failingSince: Map<string, number>; quietUntil: Map<string, number> };
    await pulls.drain();
    expect(await incidents()).toEqual([]);
    pulls.failingSince.set(connectionId, Date.now() - 11 * 60_000);
    pulls.quietUntil.clear();
    await pulls.drain();
    expect(await incidents()).toMatchObject([{ closedAt: null, figures: { code: 'mail_unreadable' } }]);
    room.before = () => undefined;
    // Another process, which knows nothing of it.
    await read();
    expect(await incidents()).toMatchObject([{ closedAt: expect.any(Date) }]);
  });

  it('keeps an original for 30 days, and until the last row that names it goes', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO, SALES])]);
    await takeMail(h.ctx);
    await h.ctx.db.execute(sql`update email_inbound_mail set created_at = now() - interval '31 days' where recipient = ${HELLO}`);
    await runEmailRetention(h.ctx);
    await runPurgeBatch(h.ctx);
    expect([await states(), await objects()]).toEqual([['sales done'], [expect.any(String)]]);
    await old(29 * 24);
    await runEmailRetention(h.ctx);
    expect(await states()).toEqual(['sales done']);
    await old(31 * 24);
    await runEmailRetention(h.ctx);
    await runPurgeBatch(h.ctx);
    expect([await states(), await objects()]).toEqual([[], []]);
  });

  it('leaves no original behind when its email database is deleted while it comes', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    room.before = async (call) => {
      if (call !== 'fetch m1') return;
      await h.ctx.db.execute(sql`delete from email_inbound_mail`);
    };
    const put = h.ctx.storage.putBound.bind(h.ctx.storage);
    let puts = 0;
    h.ctx.storage.putBound = async (...given) => { puts += 1; await put(...given); };
    await takeMail(h.ctx);
    expect([puts, await objects()]).toEqual([0, []]);
    // Or while it is stored, after the purge was carried out.
    room.before = () => undefined;
    await storeNotices(h.ctx, connection, [room.arrives('m2', [HELLO])]);
    h.ctx.storage.putBound = async (...given) => {
      await h.ctx.db.execute(sql`delete from email_inbound_mail`);
      await put(...given);
    };
    await takeMail(h.ctx);
    h.ctx.storage.putBound = put;
    await runPurgeBatch(h.ctx);
    expect(await objects()).toEqual([]);
    expect(await entries()).toEqual([]);
  });

  it('hands over nothing of a sender who is erased while it waits, or comes, and forgets it at the provider', async () => {
    const erase = async () => {
      const { projectId } = (await h.ctx.db.execute<{ projectId: string }>(sql`select project_id as "projectId" from email_databases`)).rows[0]!;
      const answer = await asAdmin(h, 'POST', `/v1/projects/${projectId}/erasures`, { kind: 'address', id: 'Ana@example.org', confirm: 'Ana@example.org', databases: [id] });
      expect(answer.statusCode, answer.body).toBe(200);
      return answer.json().databases[0].deleted.receivedMail;
    };
    const bob = { from: '"Ana <ana@example.org>" <bob@example.org>', returnPath: 'bob@example.org', subject: 'About ana@example.org' };
    room.arrives('m1', [HELLO, SALES]);
    room.arrives('m2', [HELLO], mailFrom('bob@example.org', 'Mine'), bob);
    await read();
    expect(await erase()).toBe(1);
    // Told again for another recipient, it does not come back.
    await storeNotices(h.ctx, connection, [noticeOf('m1', [`help@${MAIL_DOMAIN}`, `hello@${MAIL_DOMAIN}`])]);
    expect(JSON.stringify((await rows()).filter(({ notice, providerMessageId }) => notice && providerMessageId === 'm2'))).not.toContain('ana@');
    await takeMail(h.ctx);
    expect(room.calls).not.toContain('fetch m1');
    expect([...room.copies]).toEqual([]);
    expect(await entries()).toEqual([`${HELLO}: Mine`]);
    // While it is on its way to the consumer, which has read it already.
    room.arrives('m3', [HELLO]);
    await read();
    const take = support.consumer.take;
    support.consumer.take = async (ctx, mail) => {
      expect(await erase()).toBe(1);
      return take(ctx, mail);
    };
    await takeMail(h.ctx);
    await runPurgeBatch(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: Mine`]);
    expect(await objects()).toHaveLength(1);
    expect((await rows()).filter(({ providerMessageId }) => providerMessageId !== 'm2').map(({ outcome, notice, storageKey }) => [outcome, notice, storageKey])).toEqual([1, 2, 3, 4].map(() => ['erased', null, null]));
  });

  // --- What an old read, a hanging server or a failure in between may do ----------------------------

  const later = () => h.ctx.db.execute(sql`update storage_purge_queue set next_attempt_at = now()`);
  const purge = async () => {
    await later();
    await runPurgeBatch(h.ctx);
  };
  /** Its row alone, as its own deletion does. */
  const dropConnection = async () => {
    await h.ctx.db.execute(sql`delete from email_receiving_domains`);
    await h.ctx.db.execute(sql`delete from email_stream_assignments where connection_id = ${connectionId}`);
    const answer = await asAdmin(h, 'DELETE', `/v1/email-databases/${id}/connections/${connectionId}`);
    expect(answer.statusCode, answer.body).toBeLessThan(300);
  };

  it('a worker that comes back late finds the message gone, and gives up nothing that another has stored', async () => {
    support.consumer.take = () => Promise.reject(new Error('not now'));
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    let first = true;
    room.before = async (call) => {
      if (call !== 'fetch m1' || !first) return;
      first = false;
      await now();
      await takeMail(h.ctx);
      expect([await states(), room.copies.size]).toEqual([['hello fetched'], 0]);
    };
    await takeMail(h.ctx);
    await runPurgeBatch(h.ctx);
    expect(support.lost).toEqual([]);
    expect([await states(), await objects()]).toEqual([['hello fetched'], [(await rows())[0]!.storageKey]]);
    expect(await incidents()).toEqual([]);
  });

  it('another worker that gets it while it is being given up wins, and what is given up is so with its entry', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO]), room.arrives('m2', [SALES])]);
    room.before = (call) => { if (call === 'fetch m2') throw new Error('Not now.'); };
    await h.ctx.db.execute(sql`update email_inbound_mail set attempts = 20, consumer = 'test'`);
    await old(25);
    const lose = support.consumer.lost;
    const seen: string[] = [];
    support.consumer.lost = async (ctx, mail, reason) => {
      if (mail.recipient === HELLO) {
        await h.ctx.db.execute(sql`update email_inbound_mail set attempts = 0, next_attempt_at = now() where recipient = ${HELLO}`);
        await takeMail(h.ctx);
      }
      await lose(ctx, mail, reason);
      seen.push(...(await rows()).filter(({ recipient }) => recipient === mail.recipient).map(({ state }) => state));
    };
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: Hello`, `${SALES}: lost, not_fetched`]);
    // A stop after the entry changes nothing: both were one transaction.
    expect(seen.sort()).toEqual(['done', 'failed']);
    expect(await states()).toEqual(['hello done', 'sales failed']);
  });

  it('a provider that hangs holds the others for one limit, however many of its messages wait', async () => {
    const other = await connectFake(h.ctx, id, { domain: 'two.example.com', streams: [], capabilities: CAPABILITIES });
    await receivingDomain(h.ctx, id, other.connectionId, 'two.example.com');
    mailTimings.limitMs = 200;
    room.before = (call, signal) => (call.startsWith('fetch slow') ? hangs(signal) : undefined);
    await storeNotices(h.ctx, connection, Array.from({ length: 20 }, (_, n) => room.arrives(`slow-${n}`, [HELLO])));
    await storeNotices(h.ctx, { id: other.connectionId, emailDatabaseId: id }, [room.arrives('m1', ['hello@two.example.com'])]);
    await takeMail(h.ctx);
    expect(room.calls.filter((call) => call.startsWith('fetch slow'))).toHaveLength(1);
    expect(await entries()).toEqual(['hello@two.example.com: Hello']);
    const slow = (await rows()).filter(({ providerMessageId }) => providerMessageId.startsWith('slow'));
    expect(slow.every(({ nextAttemptAt }) => nextAttemptAt.getTime() > Date.now())).toBe(true);
    // The wait is of all of them, and the try is of the one that was asked for.
    expect(slow.map(({ attempts }) => attempts).sort()).toEqual([...Array.from({ length: 19 }, () => 0), 1]);
    // It grows with the hangs in a row, and one answer ends that.
    const waits = async () => {
      await now();
      await takeMail(h.ctx);
      return (await rows()).filter(({ state }) => state === 'stored').map(({ nextAttemptAt }) => Math.round((nextAttemptAt.getTime() - Date.now()) / 1_000));
    };
    expect(Math.min(...(await waits()))).toBeGreaterThanOrEqual(3);
    expect(Math.min(...(await waits()))).toBeGreaterThanOrEqual(7);
    let asked = 0;
    room.before = (call, signal) => (call.startsWith('fetch slow') && (asked += 1) > 1 ? hangs(signal) : undefined);
    expect(Math.min(...(await waits()))).toBeLessThanOrEqual(2);
  });

  describe('a provider that hangs for good', () => {
    /** The real schedule: the clock goes to the next message that is due, until `hours` have passed or `until` holds. Answers how many hours that was. */
    const pass = async (hours: number, until: () => Promise<boolean> = async () => false): Promise<number> => {
      let seconds = 0;
      while (seconds < hours * 3_600) {
        await takeMail(h.ctx);
        if (await until()) break;
        const { rows: [next] } = await h.ctx.db.execute<{ wait: number | null }>(sql`select greatest(extract(epoch from min(next_attempt_at) - now()), 0)::float8 as wait from email_inbound_mail where state in ('stored', 'fetched')`);
        if (next!.wait === null) break;
        // The limit takes a minute of the real schedule.
        const step = next!.wait + 60;
        seconds += step;
        await h.ctx.db.execute(sql`update email_inbound_mail set created_at = created_at - make_interval(secs => ${step}), next_attempt_at = next_attempt_at - make_interval(secs => ${step})`);
      }
      return seconds / 3_600;
    };
    const hanging = async () => (await incidents()).filter(({ figures, closedAt }) => figures.about === 'hanging' && closedAt === null);
    const isTold = async () => (await hanging()).length > 0;
    beforeEach(async () => {
      mailTimings.limitMs = 15;
      room.before = (call, signal) => (call.startsWith('fetch') ? hangs(signal) : undefined);
      await storeNotices(h.ctx, connection, Array.from({ length: 20 }, (_, n) => room.arrives(`m${n}`, [HELLO])));
    });

    it('is told to the team after some two hours, gives nothing up for a day, and is over at the first answer', async () => {
      const after = await pass(72, isTold);
      expect(after).toBeGreaterThan(1);
      expect(after).toBeLessThan(3);
      expect(await hanging()).toMatchObject([{ subject: `${connectionId} hanging`, figures: { connection: 'Fake account', code: 'mail_hanging' } }]);
      await pass(23 - after);
      expect(support.lost).toEqual([]);
      expect(await incidents()).toHaveLength(1);
      // The queue answers all the while, which is another matter.
      await read();
      expect(await isTold()).toBe(true);
      room.before = () => undefined;
      // What answers now is given the time it has in earnest: the storage of a busy machine takes more than 15 ms.
      mailTimings.limitMs = 60_000;
      await pass(2);
      expect(await entries()).toHaveLength(20);
      expect(await incidents()).toMatchObject([{ closedAt: expect.any(Date) }]);
    }, 60_000);

    it('is told also after a restart, and is over after one', async () => {
      await pass(1);
      expect(await isTold()).toBe(false);
      forgetHangs();
      expect(await pass(72, isTold)).toBeLessThan(4);
      forgetHangs();
      room.before = () => undefined;
      mailTimings.limitMs = 60_000;
      await pass(2);
      expect(await isTold()).toBe(false);
      expect(support.lost).toEqual([]);
    }, 60_000);

    it('hangs no more once it answers anything', async () => {
      await pass(1);
      // A refusal is an answer: the waits of the others begin again.
      room.before = (call) => { if (call.startsWith('fetch')) throw new Error('Not now.'); };
      await now();
      await takeMail(h.ctx);
      room.before = (call, signal) => (call.startsWith('fetch') ? hangs(signal) : undefined);
      await h.ctx.db.execute(sql`update email_inbound_mail set attempts = 0, next_attempt_at = now()`);
      await takeMail(h.ctx);
      expect(Math.max(...(await rows()).map(({ nextAttemptAt }) => nextAttemptAt.getTime() - Date.now()))).toBeLessThan(3_000);
      // So is the deletion of a copy.
      await pass(1);
      await h.ctx.db.execute(sql`update email_inbound_mail set state = 'done', next_attempt_at = now() where provider_message_id = 'm0'`);
      await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now() + interval '1 hour' where provider_message_id <> 'm0'`);
      await takeMail(h.ctx);
      expect(room.calls).toContain('forget m0');
      await h.ctx.db.execute(sql`update email_inbound_mail set attempts = 0, next_attempt_at = now() where state = 'stored'`);
      await takeMail(h.ctx);
      expect(Math.max(...(await rows()).filter(({ state }) => state === 'stored').map(({ nextAttemptAt }) => nextAttemptAt.getTime() - Date.now()))).toBeLessThan(3_000);
    }, 60_000);
  });

  it('a backlog of more than a day loses nothing to a provider that hangs now and then', async () => {
    const other = await connectFake(h.ctx, id, { domain: 'two.example.com', streams: [], capabilities: CAPABILITIES });
    await receivingDomain(h.ctx, id, other.connectionId, 'two.example.com');
    mailTimings.limitMs = 100;
    await storeNotices(h.ctx, connection, Array.from({ length: 200 }, (_, n) => room.arrives(`old-${n}`, [HELLO])));
    await old(25);
    let [asked, hung] = [0, 0];
    room.before = (call, signal) => {
      if (!call.startsWith('fetch old') || (asked += 1) % 10 !== 0) return;
      hung += 1;
      return hangs(signal);
    };
    let round = 0;
    for (; round < 60 && (await rows()).some(({ state }) => state === 'stored'); round += 1) {
      const before = hung;
      await storeNotices(h.ctx, { id: other.connectionId, emailDatabaseId: id }, [room.arrives(`new-${round}`, ['hello@two.example.com'])]);
      await now();
      await takeMail(h.ctx);
      expect(hung - before).toBeLessThanOrEqual(1);
      expect((await rows()).filter(({ providerMessageId, state }) => providerMessageId === `new-${round}` && state === 'done')).toHaveLength(1);
    }
    expect(support.lost).toEqual([]);
    expect(hung).toBeGreaterThan(13);
    expect((await entries()).filter((words) => words === `${HELLO}: Hello`)).toHaveLength(200);
  }, 60_000);

  it('a mail whose loss could not be written either is tried again, and not ended without an entry', async () => {
    const { claims, lost } = support.consumer;
    const asked: string[] = [];
    registerConsumer({ name: 'other', claims: async () => false, take: async () => ({ outcome: '' }), lost: async () => void asked.push('other') });
    support.consumer.claims = () => Promise.reject(new Error('not now'));
    support.consumer.lost = () => Promise.reject(new Error('not now'));
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO]), room.arrives('m2', [SALES])]);
    await h.ctx.db.execute(sql`update email_inbound_mail set attempts = 20`);
    await old(25);
    await takeMail(h.ctx);
    expect([await states(), await entries()]).toEqual([['hello stored', 'sales stored'], []]);
    // The team is told, though the entry could not be written.
    expect(await incidents()).toMatchObject([{ closedAt: null, figures: { about: 'lost', code: 'mail_lost' } }]);
    expect(asked).toEqual(['other', 'other']);
    // The one is told when that works, and the other is had after all when both do.
    support.consumer.lost = lost;
    await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now() where recipient = ${HELLO}`);
    await takeMail(h.ctx);
    support.consumer.claims = claims;
    await now();
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: lost, not_fetched`, `${SALES}: Hello`]);
  });

  it('a recipient told of while the copy at the provider is deleted is given the original that Inlet has', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    room.before = async (call) => void (call === 'forget m1' && (await rows()).length === 1 && (await storeNotices(h.ctx, connection, [noticeOf('m1', [SALES])])));
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: Hello`, `${SALES}: Hello`]);
    expect(room.calls.filter((call) => call.startsWith('fetch'))).toEqual(['fetch m1']);
  });

  it.each(['never answers', 'stops in the middle'])('storage that %s holds the mail for one limit, and no shutdown', async (how) => {
    const answer: RequestListener = (request, response) => {
      if (how === 'never answers' || request.method !== 'GET') return;
      response.writeHead(200, { 'content-length': '1000' });
      response.write('From: ');
    };
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const storage = new Storage({ ...h.ctx.env, INLET_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const hung: AppContext = { ...h.ctx, storage };
    try {
      const take = support.consumer.take;
      support.consumer.take = () => Promise.reject(new Error('not now'));
      await storeNotices(h.ctx, connection, [room.arrives('m1', [SALES])]);
      await takeMail(h.ctx);
      support.consumer.take = take;
      await storeNotices(h.ctx, connection, [room.arrives('m2', [HELLO])]);
      for (const stop of [false, true]) {
        mailTimings.limitMs = stop ? 60_000 : 200;
        await now();
        const stopped = new AbortController();
        const began = Date.now();
        if (stop) setTimeout(() => stopped.abort(), 200);
        await takeMail(hung, () => stopped.signal.aborted, stopped.signal);
        expect(Date.now() - began).toBeLessThan(3_000);
        expect(await states()).toEqual(['hello stored', 'sales fetched']);
      }
      await now();
      await takeMail(h.ctx);
      expect(await entries()).toEqual([`${HELLO}: Hello`, `${SALES}: Hello`]);
    } finally {
      server.closeAllConnections();
      server.close();
      storage.destroy();
    }
  }, 8_000);

  it('a provider that cannot be read and mail that was given up are two incidents, each with its own end', async () => {
    await storeNotices(h.ctx, connection, [noticeOf('m1', [HELLO])]);
    await takeMail(h.ctx);
    room.before = () => { throw new Error('Not now.'); };
    const pulls = new MailPulls(h.ctx) as MailPulls & { failingSince: Map<string, number>; quietUntil: Map<string, number> };
    pulls.failingSince.set(connectionId, Date.now() - 11 * 60_000);
    await pulls.drain();
    const open = async () => (await incidents()).filter(({ closedAt }) => closedAt === null).map(({ figures }) => figures.code).sort();
    expect(await open()).toEqual(['mail_lost', 'mail_unreadable']);
    expect((await asAdmin(h, 'GET', `/v1/email-databases/${id}/overview`)).json().attention.filter(({ about }: { about: string }) => about === 'receiving')).toMatchObject([1, 2].map(() => ({ subjectId: connectionId, name: 'Fake account' })));
    room.before = () => undefined;
    await read();
    expect(await open()).toEqual(['mail_lost']);
    // A day later the next one that is had ends the other.
    await h.ctx.db.execute(sql`update email_incidents set opened_at = now() - interval '25 hours'`);
    await storeNotices(h.ctx, connection, [room.arrives('m2', [HELLO])]);
    await takeMail(h.ctx);
    expect(await open()).toEqual([]);
  });

  it.each(['erased', 'deleted with its email database'])('leaves no original of a mail that is %s while it is uploaded, when the process stops or the storage refuses', async (how) => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    const { projectId } = (await h.ctx.db.execute<{ projectId: string }>(sql`select project_id as "projectId" from email_databases`)).rows[0]!;
    const { putBound, delete: remove } = h.ctx.storage;
    h.ctx.storage.delete = () => Promise.reject(new Error('The storage refuses.'));
    h.ctx.storage.putBound = async (...given) => {
      const answer = how === 'erased'
        ? await asAdmin(h, 'POST', `/v1/projects/${projectId}/erasures`, { kind: 'address', id: 'ana@example.org', confirm: 'ana@example.org', databases: [id] })
        : await asAdmin(h, 'DELETE', `/v1/email-databases/${id}`, { confirm: 'Harbour' });
      expect(answer.statusCode, answer.body).toBeLessThan(300);
      await runPurgeBatch(h.ctx);
      await putBound.apply(h.ctx.storage, given);
      // Nothing after the upload runs.
      throw new Error('stopped');
    };
    try {
      await takeMail(h.ctx);
    } finally {
      Object.assign(h.ctx.storage, { putBound, delete: remove });
    }
    expect(await objects()).toHaveLength(1);
    await purge();
    expect(await objects()).toEqual([]);
  });

  it('gives up after a day what nobody could say whose it is, and tells the consumer', async () => {
    support.consumer.claims = () => Promise.reject(new Error('not now'));
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    await takeMail(h.ctx);
    expect(await states()).toEqual(['hello stored']);
    await h.ctx.db.execute(sql`update email_inbound_mail set attempts = 20`);
    await old(25);
    await takeMail(h.ctx);
    expect(await states()).toEqual(['hello failed']);
    expect(await entries()).toEqual([`${HELLO}: lost, not_fetched`]);
    expect(await incidents()).toHaveLength(1);
    expect(room.copies.size).toBe(1);
  });

  it('opens no incident for a connection that is deleted while its mail is fetched', async () => {
    await storeNotices(h.ctx, connection, [noticeOf('m1', [HELLO])]);
    room.before = (call) => (call === 'fetch m1' ? dropConnection() : undefined);
    await takeMail(h.ctx);
    expect(await entries()).toEqual([`${HELLO}: lost, gone`]);
    expect(await incidents()).toEqual([]);
  });

  it('counts a post for a domain that the settings still name and that is no longer registered', async () => {
    const provider = installFakeProvider().use(CAPABILITIES);
    const connect = provider.adapter.connect;
    provider.adapter.connect = (account) => ({ ...connect(account), readEvents: () => [{ eventId: 'e1', payload: {}, notice: noticeOf('m1', ['hello@gone.example.com']) }] });
    await h.ctx.db.execute(sql`update email_connections set settings = '{"again": 2}' where id = ${connectionId}`);
    for (const _ of [1, 2]) await receiveEvents(h.ctx, connectionId, { headers: {}, body: Buffer.alloc(0), query: {}, now: new Date() });
    expect((await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!.eventsUnmatched).toBe(1);
    expect(await rows()).toEqual([]);
  });

  it('a try that kills the process waits as long as one that fails', async () => {
    await storeNotices(h.ctx, connection, [room.arrives('m1', [HELLO])]);
    const waits: number[] = [];
    room.before = async (call) => { if (call.startsWith('fetch')) waits.push(Math.round(((await rows())[0]!.nextAttemptAt.getTime() - Date.now()) / 60_000)); };
    support.consumer.take = () => Promise.reject(new Error('not now'));
    for (const attempts of [0, 9, 20]) {
      await h.ctx.db.execute(sql`update email_inbound_mail set state = 'stored', attempts = ${attempts}, next_attempt_at = now()`);
      room.copies.set('m1', mailFrom('Ana <ana@example.org>'));
      await takeMail(h.ctx);
    }
    expect(waits).toEqual([5, 17, 60]);
  });

  // --- Killed for real --------------------------------------------------------------------------------

  describe('killed at each step', () => {
    let server: Server;
    const child = fileURLToPath(new URL('../setup/mail-child.ts', import.meta.url));
    beforeAll(async () => {
      server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const { id: of, ids } = JSON.parse(Buffer.concat(chunks).toString()) as { id?: string; ids?: string[] };
          const name = request.url!.slice(1);
          if (name === 'done') room.queue = room.queue.filter(({ providerMessageId }) => !ids!.includes(providerMessageId));
          if (name === 'forget') room.copies.delete(of!);
          response.end(JSON.stringify(name === 'pull' ? { notices: room.queue } : name === 'fetch' ? { original: room.copies.get(of!)!.toString('base64') } : {}));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });
    afterAll(() => void server.close());

    /** The transactions, in order: the notice, the end of an incident, whose it is, the original, and the entry of each of the two. */
    const POINTS = [
      'pull:1', 'pull answered:1', 'commit:1', 'committed:1', 'done:1', 'done answered:1',
      'commit:2', 'commit:3', 'committed:3', 'fetch:1', 'fetch answered:1', 'put:1', 'put answered:1', 'commit:4', 'committed:4',
      'commit:5', 'committed:5', 'commit:6', 'committed:6', 'forget:1', 'forget answered:1',
    ];
    it.each(POINTS)('at %s, loses nothing and writes one entry for each recipient', async (point) => {
      const original = mailFrom('Ana <ana@example.org>', 'Killed');
      room.arrives('m1', [HELLO, SALES], original);
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const run = spawn(process.execPath, ['--import', 'tsx', child, JSON.stringify({ databaseUrl: h.ctx.env.INLET_DATABASE_URL, url, point })], { env: { ...process.env, ...TEST_ENV, INLET_CLICKHOUSE_URL: '', INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0] }, stdio: ['ignore', 'ignore', 'pipe'] });
      let errors = '';
      run.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
      expect(await new Promise((resolve) => run.on('exit', (_, signal) => resolve(signal))), errors.slice(0, 500)).toBe('SIGKILL');

      // At the instant it died: told of here or still in the queue, and the original here before it goes there.
      const kept = await rows();
      if (room.queue.length === 0) expect(kept).toHaveLength(2);
      const stored = kept.length === 2 && kept.every(({ state }) => state !== 'stored');
      if (stored) expect(await objects()).toEqual([kept[0]!.storageKey]);
      if (!room.copies.has('m1')) expect(stored).toBe(true);
      expect(room.copies.has('m1')).toBe(point !== 'forget answered:1');

      // The next process knows only what is in PostgreSQL, the storage and the provider.
      await now();
      await read();
      await takeMail(h.ctx);
      expect(await entries()).toEqual([`${HELLO}: Killed`, `${SALES}: Killed`]);
      const after = await rows();
      expect(after).toMatchObject([1, 2].map(() => ({ state: 'done', forgottenAt: expect.any(Date) })));
      expect(await objects()).toEqual([after[0]!.storageKey]);
      expect([room.queue, [...room.copies]]).toEqual([[], []]);
    }, 30_000);
  });
});
