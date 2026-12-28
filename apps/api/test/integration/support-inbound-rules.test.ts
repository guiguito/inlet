import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emailMessages, notificationDeliveries, supportConversations, supportEntries } from '../../src/db/schema.js';
import { PUBLIC_MAILBOX_DOMAINS } from '../../src/services/support/inbound-rules.js';
import { asAdmin, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { message, setupSupport, type SupportSetup } from '../setup/support.js';
import { HELLO, IN, setupMail, type Letter, type MailSetup } from '../setup/support-mail.js';

/** What is filtered, folded or blocked of what arrives by email, and what changes nothing (SU-062 to SU-064, SU-151). */

const ROBOT = { headers: ['Auto-Submitted: auto-replied'] };
const LEA = { from: 'Léa <lea@example.net>', returnPath: 'lea@example.net' };

describe('the rules of what arrives by email', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    s = await setupSupport(h);
    m = await setupMail(h, s);
  });

  const announces = () => h.ctx.db.execute(sql`insert into slack_notifications (feedback_database_id, enabled, webhook_url) values (${s.databaseId}, true, 'x')`);
  const announced = async () => (await h.ctx.db.select().from(notificationDeliveries)).map(({ kind }) => kind);
  const one = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const dayAfter = () => h.ctx.db.execute(sql`update support_addresses set forwarding_opened_at = now() - interval '25 hours'`);
  const block = (kind: string, value: string) => asAdmin(h, 'POST', `${s.base}/blocks`, { kind, value });
  const reasons = async () => (await m.conversations()).map(({ filteredReason }) => filteredReason);
  const withLimit = async (limit: 'supportMailPerHour' | 'supportMailMegabytesPerDay' | 'supportConversationsMax', value: number, work: () => Promise<void>) => {
    const { limits } = h.ctx.env;
    const before = limits[limit];
    limits[limit] = value;
    try {
      await work();
    } finally {
      limits[limit] = before;
    }
  };

  it('an automatic answer changes no state, no snooze and no wait, and announces nothing', async () => {
    const { id, reply } = await m.begun();
    await announces();
    for (const state of ['waiting', 'solved'] as const) {
      await m.set(id, state);
      if (state === 'waiting') await m.admin('PATCH', `${s.base}/conversations/${id}`, { snooze: { untilReply: true } });
      const { lastEntryAt: _, lastPosition: __, updatedAt: ___, ...before } = await one(id);
      for (const letter of [ROBOT, { headers: ['Precedence: bulk'] }, { returnPath: '' }, { ...ROBOT, verified: false }, { ...ROBOT, ...LEA }] satisfies Letter[]) expect(await m.arrive({ ...letter, to: reply })).toMatchObject({ outcome: 'added' });
      expect(await one(id)).toMatchObject(before);
    }
    const robots = (await m.messages(id)).slice(1);
    expect(robots).toHaveLength(10);
    expect(robots.every(({ automatic, clientPosition }) => automatic && clientPosition === null)).toBe(true);
    expect(await announced()).toEqual([]);
    expect(await h.ctx.db.$count(emailMessages)).toBe(0);
    // Taking back a reply gives the snooze back: a robot did not end it.
    await m.set(id, 'open');
    await m.admin('PATCH', `${s.base}/conversations/${id}`, { snooze: { untilReply: true } });
    await h.ctx.db.execute(sql`update support_participants set user_id = 'u1', user_id_verified = true where conversation_id = ${id}`);
    const { entries } = await m.read(id);
    const sent = await m.admin('POST', `${s.base}/conversations/${id}/replies`, { markdown: 'Yes', lastSeen: entries.at(-1).position, then: 'solve' });
    await m.arrive({ ...ROBOT, to: reply });
    await m.admin('POST', `${s.base}/conversations/${id}/replies/${sent.id}/undo`);
    expect(await one(id)).toMatchObject({ state: 'open', snoozedUntilReply: true });
  });

  it('filters automatic mail that would open one, but for 24 hours after the address was made or its page opened', async () => {
    await announces();
    await m.arrive({ ...ROBOT, subject: 'Confirm the forwarding' });
    await dayAfter();
    await m.arrive(ROBOT);
    await m.arrive({ returnPath: '' });
    await m.admin('PATCH', `${s.base}/addresses/${m.addressId}`, { forwarding: true });
    await m.arrive(ROBOT);
    // A mailbox shared as a group adds this to what it forwards.
    await dayAfter();
    await m.arrive({ headers: ['List-Id: <support.example.org>', 'Precedence: list'] });
    expect(await reasons()).toEqual([null, 'automatic', 'automatic', null, null]);
    expect((await announced()).every((kind) => kind === 'support_conversation_opened')).toBe(true);
    expect(await announced()).toHaveLength(3);
  });

  it('filters by verdict, block, 20 conversations an hour from one address, and too much mail', async () => {
    await m.arrive({ spam: true });
    expect((await block('address', 'Lea@Example.net')).json()).toMatchObject({ kind: 'address', value: 'lea@example.net' });
    expect((await block('domain', '@Spam.example')).json()).toMatchObject({ kind: 'domain', value: 'spam.example' });
    await m.arrive(LEA);
    await m.arrive({ from: 'x@spam.example', verified: false });
    await m.arrive({ from: 'x@not-spam.example' });
    expect(await reasons()).toEqual(['spam', 'blocked', 'blocked', null]);
    // Somebody who writes under her address uses up nothing of hers.
    for (let i = 0; i < 21; i += 1) await m.arrive({ from: 'zoe@example.org', verified: false });
    await m.arrive({ from: 'zoe@example.org' });
    expect((await reasons()).slice(4)).toEqual([...Array<null>(20).fill(null), 'too_many', null]);
    await withLimit('supportMailPerHour', 23, async () => void (await m.arrive({ from: 'bo@example.org' })));
    await withLimit('supportMailMegabytesPerDay', 0, async () => {
      await m.arrive({ from: 'cy@example.org' });
      // To one that exists: kept, without its files.
      const { id, reply } = await m.begun({ from: 'di@example.org' });
      const files = Buffer.from('From: di@example.org\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\nContent-Type: text/plain\r\n\r\nHere\r\n--x\r\nContent-Disposition: attachment; filename="a.pdf"\r\n\r\npdf\r\n--x--');
      await m.arrive({ to: reply, original: files });
      expect((await m.messages(id)).at(-1)).toMatchObject({ text: 'Here', leftOut: [{ name: 'a.pdf', reason: 'too_much_mail' }] });
    });
    expect((await reasons()).slice(26)).toEqual(['too_much_mail', 'too_much_mail', 'too_much_mail']);
    // Brought back, it waits for the team since the person wrote.
    const spam = (await m.conversations())[0]!;
    await m.admin('POST', `${s.base}/conversations/${spam.id}/restore`);
    expect(await one(spam.id)).toMatchObject({ filteredReason: null, state: 'new', awaitingSince: spam.awaitingSince });
  });

  it('says once that too much mail came, and counts neither spam, viruses nor blocked senders', async () => {
    await announces();
    await block('address', 'lea@example.net');
    await withLimit('supportMailPerHour', 2, async () => {
      for (let i = 0; i < 4; i += 1) await m.arrive({ ...LEA, spam: i % 2 === 0 });
      for (let i = 0; i < 2; i += 1) await m.arrive({ spam: true });
      for (const from of ['a', 'b', 'c', 'd']) await m.arrive({ from: `${from}@example.org` });
    });
    expect((await reasons()).slice(6)).toEqual([null, null, 'too_much_mail', 'too_much_mail']);
    expect((await announced()).filter((kind) => kind === 'support_held')).toHaveLength(1);
    const { activity } = await m.admin('GET', `${s.base}/activity`);
    expect(activity[0].summary).toContain('mail');
  });

  it('puts in Filtered what the inbox has no room for', async () => {
    await m.arrive();
    await withLimit('supportConversationsMax', 1, async () => void (await m.arrive()));
    expect((await m.conversations()).map(({ number, filteredReason }) => [number, filteredReason])).toEqual([[1, null], [2, 'database_full']]);
  });

  it('folds, in a conversation that exists, what comes from a blocked sender or is spam', async () => {
    const { id, reply } = await m.begun();
    await announces();
    await m.set(id, 'waiting');
    await block('address', 'lea@example.net');
    const before = await one(id);
    await m.arrive({ ...LEA, to: reply });
    await m.arrive({ to: reply, spam: true });
    await block('address', 'ana@example.org');
    await m.arrive({ to: reply });
    expect((await m.messages(id)).map(({ foldedReason, clientPosition }) => [foldedReason, clientPosition])).toEqual([[null, 1], ['blocked', null], ['spam', null], ['blocked', null]]);
    expect(await one(id)).toMatchObject({ state: 'waiting', stateSince: before.stateSince, awaitingSince: before.awaitingSince, filteredReason: null });
    expect(await announced()).toEqual([]);
  });

  it('folds what somebody writes by email whose device or user ID is blocked', async () => {
    const { conversation } = await s.openAs({}, message('It crashes', { email: 'ana@example.org' }));
    const person = await m.requester(conversation.id);
    await block('device', person.deviceId!);
    await m.arrive({ to: await m.replyTo(person.id) });
    expect((await m.messages(conversation.id)).at(-1)).toMatchObject({ foldedReason: 'blocked', clientPosition: null });
  });

  it('refuses to block gmail.com as a domain, and blocks an address there', async () => {
    const refused = await block('domain', 'Gmail.com');
    expect([refused.statusCode, refused.json().error.code]).toEqual([400, 'block_invalid']);
    expect(PUBLIC_MAILBOX_DOMAINS.has('web.de')).toBe(true);
    expect((await block('domain', 'not a domain')).json().error.code).toBe('validation_failed');
    expect((await block('address', 'nobody')).statusCode).toBe(400);
    const blocked = await block('address', 'spam@gmail.com');
    expect(blocked.statusCode).toBe(201);
    expect((await block('address', 'SPAM@gmail.com')).json().id).toBe(blocked.json().id);
    await m.arrive({ from: 'spam@gmail.com' });
    await m.arrive({ from: 'ana@gmail.com' });
    expect(await reasons()).toEqual(['blocked', null]);
    const { activity } = await m.admin('GET', `${s.base}/activity`);
    expect(activity.some(({ summary }: { summary: string }) => summary === 'An address was blocked.')).toBe(true);
    expect(JSON.stringify(activity)).not.toContain('spam@gmail.com');
    await m.admin('DELETE', `${s.base}/blocks/${blocked.json().id}`);
    await m.arrive({ from: 'spam@gmail.com' });
    expect((await reasons()).at(-1)).toBeNull();
  });

  it('keeps the block of an address that was erased, as a hash', async () => {
    await block('address', 'lea@example.net');
    const erased = await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind: 'address', id: 'lea@example.net', confirm: 'lea@example.net', databases: [s.databaseId] });
    expect(erased.statusCode, erased.body).toBeLessThan(300);
    const [left] = await m.admin('GET', `${s.base}/blocks`);
    expect(left.value).toMatch(/^erased:/);
    await m.arrive(LEA);
    expect(await reasons()).toEqual(['blocked']);
  });

  it('gives a key no new reply for a message that is automatic, a stranger’s or not verified', async () => {
    await m.admin('PATCH', s.base, { keyReplies: true, keyReplyName: 'Harbour' });
    const { id, reply } = await m.begun();
    // Until Task 10 a reply needs an application to reach.
    await h.ctx.db.execute(sql`update support_participants set user_id = 'u1', user_id_verified = true where conversation_id = ${id}`);
    const answer = async () => {
      const { entries } = await m.read(id);
      const sent = await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${id}/replies`, { markdown: 'Try again', lastSeen: entries.at(-1).position });
      return sent.statusCode === 201 ? 'sent' : (sent.json().error.code as string);
    };
    expect(await answer()).toBe('sent');
    for (const letter of [ROBOT, LEA, { verified: false }, { spam: true }] satisfies Letter[]) {
      await m.arrive({ ...letter, to: reply });
      expect(await answer()).toBe('key_reply_limit');
    }
    // Whom a member added is not the person either.
    await h.ctx.db.execute(sql`insert into support_participants (id, support_database_id, conversation_id, is_requester, email, email_certainty, added_at) values ('prt_added', ${s.databaseId}, ${id}, false, 'lea@example.net', 'claimed', now())`);
    await m.arrive({ ...LEA, to: reply });
    expect(await answer()).toBe('key_reply_limit');
    await m.arrive({ to: reply });
    expect(await answer()).toBe('sent');
  });

  it('marks a proposal as old for what the person wrote, and for nothing else', async () => {
    const { id, reply } = await m.begun();
    const { entries } = await m.read(id);
    await withKey(h.app, s.secretKey, 'PUT', `${s.base}/conversations/${id}/proposal`, { markdown: 'Try again', lastSeen: entries.at(-1).position });
    await m.arrive({ ...ROBOT, to: reply });
    await m.arrive({ ...LEA, to: reply });
    expect((await m.read(id)).proposal.stale).toBe(false);
    await m.arrive({ to: reply, verified: false });
    expect((await m.read(id)).proposal.stale).toBe(true);
  });

  it('two databases that write to each other stop', async () => {
    const other = `/v1/support-databases/${(await m.admin('POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Second' })).id}`;
    await m.link(other);
    const second = `second@${IN}`;
    await m.address(second, {}, other);
    await dayAfter();
    // Each acknowledges the other, by itself.
    for (let i = 0; i < 3; i += 1) {
      await m.arrive({ ...ROBOT, to: second, from: HELLO, returnPath: HELLO });
      await m.arrive({ ...ROBOT, to: HELLO, from: second, returnPath: second });
    }
    expect(new Set(await reasons())).toEqual(new Set(['automatic']));
    const { id, reply } = await m.begun({ from: second, returnPath: second });
    await m.set(id, 'waiting');
    await m.arrive({ ...ROBOT, to: reply, from: second });
    expect((await one(id)).state).toBe('waiting');
    expect(await h.ctx.db.$count(emailMessages)).toBe(0);
    expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.automatic, true))).toBe(7);
  });
});
