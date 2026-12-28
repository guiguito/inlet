import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientList } from '@inlet/shared/support-core';
import { supportActivity, supportBlocks, supportConversations, supportCrashLinks, supportDevices, supportEntries, supportParticipants } from '../../src/db/schema.js';
import { runAnalyticsErasures } from '../../src/services/analytics-erasure.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { openWishes } from '../../src/services/support/submissions.js';
import { asAdmin, createDatabase, createIntent, errorCode, finalize, publish, saveDraft, withKey } from '../setup/api.js';
import { findPerson } from '../setup/find-person.js';
import { createHarness, ids, referenceDefinition, signIn, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { addMember, message, setupSupport, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** The project's erasure in support databases: Customer Support SU-142 and section 12, Foundations FD-033. */

describe('erasing a person from support databases', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    h.ctx.env.INLET_DISABLE_RATE_LIMITS = true;
    await h.reset();
    s = await setupSupport(h);
    ana = await addMember(h, s, 'ana');
  });

  const USER = 'user-of-ada-77';
  const c = supportConversations;
  const ok = async (answer: ReturnType<Member['call']>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  const open = async (as: Proof = {}, over: Record<string, unknown> = {}, text = 'It crashes') => {
    const opened = await s.openAs(as, message(text, over));
    return { id: opened.conversation.id, proof: { secret: opened.participantSecret ?? as.secret } as Proof };
  };
  const list = async (as: Proof) => (await s.client('GET', '/conversations', undefined, as)).json() as ClientList;
  const preview = async (kind: string, id: string) => (await ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures/preview`, { kind, id })));
  const erase = async (kind: string, id: string) => ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind, id, confirm: id, databases: [s.databaseId] }));
  const left = async () => (await h.ctx.db.select({ id: c.id }).from(c).orderBy(c.number)).map(({ id }) => id);
  const deviceOf = async (of: string) => (await h.ctx.db.execute<{ device_id: string }>(sql`select device_id from support_participants where conversation_id = ${of} and is_requester`)).rows[0]!.device_id;
  const block = (kind: string, value: string, note: string | null = null) => ok(ana.call('POST', '/blocks', { kind, value, note }));
  const merge = (from: string, into: string) => ok(ana.call('POST', `/conversations/${from}/merge`, { into }));
  const crashDatabase = async (): Promise<string> => (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/crash-databases`, { name: 'App' })).json().id;
  const crash = async (databaseId: string, type: string, identity: Record<string, unknown> = {}): Promise<string> => {
    const report = { eventId: randomUUID(), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.6.0' }, kind: 'exception', release: { version: '1.4.0' }, exception: { type, message: 'boom', handled: false, frames: [] } };
    return (await ok(withKey(h.app, s.key, 'POST', `/v1/crash-databases/${databaseId}/reports`, { ...report, ...identity }))).groupId;
  };
  /** By a project's Admin, who can read the group. */
  const link = (of: string, crashDatabaseId: string, groupId: string) => ok(asAdmin(h, 'POST', `${s.base}/conversations/${of}/links`, { crashDatabaseId, groupId }));
  /** Until `count` transactions wait for a lock. */
  const blocked = async (count = 1) => {
    for (let i = 0; i < 400; i += 1) {
      const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows.length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('nothing waited');
  };
  /** Holds the row of the database, as an opening does, until told. */
  let release = () => {};
  // A test that fails lets go too, or nothing after it could.
  afterEach(() => release());
  const holdDatabase = async () => {
    let held = () => {};
    const holding = new Promise<void>((resolve) => (held = resolve));
    const done = h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for no key update`);
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    return async () => {
      release();
      await done;
    };
  };

  it.each(['user', 'address', 'installation'] as const)('leaves nothing of a person in any column of any table, nor in object storage, by %s', async (kind) => {
    const [name, address, word, installation, session] = ['Augusta-Ada', 'Ada.Lovelace@example.com', 'zanzibar', randomUUID(), randomUUID()];
    const token = await s.token(USER, { email: address, name });
    const more = { subject: `${word} subject`, installationId: installation, sessionId: session, context: { os: { name: word, version: '1' } }, attributes: { plan: word } };
    // On a device first, claimed by signing in. Then with the token, merged, and one merged into that.
    const device = (await s.upload(await png(), {}, `${word} one.png`)).json();
    const first = await open({ secret: device.participantSecret }, { ...more, email: address, name, attachmentIds: [device.attachment.id] }, `${word} first`);
    const deviceId = await deviceOf(first.id);
    const signed = { secret: device.participantSecret, token };
    const image = (await s.upload(await png(), signed, `${word} two.png`)).json().attachment.id;
    const second = await open(signed, { ...more, attachmentIds: [image] }, `${word} second`);
    const third = await open({ token }, more, `${word} third`);
    await merge(first.id, second.id);
    await merge(second.id, third.id);
    if (kind !== 'installation') await s.upload(await png(), { token }, `${word} unsent.png`);
    // What the team wrote about them.
    const at = async () => (await h.ctx.db.select().from(c).where(eq(c.id, third.id)))[0]!.lastPosition;
    await ok(ana.call('POST', `/conversations/${third.id}/replies`, { markdown: `${word} reply`, lastSeen: await at() }));
    await releaseDueReplies(h.ctx, Date.now() + 11_000);
    await ok(ana.call('POST', `/conversations/${third.id}/replies`, { markdown: `${word} leaving`, lastSeen: await at() }));
    await ok(ana.call('POST', `/conversations/${third.id}/notes`, { markdown: `${word} note`, mentions: [ana.id] }));
    await ok(ana.call('PATCH', `/conversations/${third.id}`, { subject: `${word} again`, tags: { add: ['Billing'] } }));
    await ok(ana.call('PUT', `/conversations/${third.id}/draft`, { kind: 'reply', markdown: `${word} draft` }));
    await ok(ana.call('POST', `/conversations/${third.id}/read`, { position: 1 }));
    await ok(withKey(h.app, s.secretKey, 'PUT', `${s.base}/conversations/${third.id}/proposal`, { markdown: `${word} proposal`, reason: `${name} is right`, lastSeen: 1 }));
    // From a backend, whose key names them, and what is only claimed.
    const forum = kind === 'installation' ? null : await ok(withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'person', text: `${word} forum`, userId: USER, email: address, name, source: word, tags: ['Billing'] }, { 'idempotency-key': `import-${USER}` }));
    const claimed = kind === 'user' ? await open({}, { userId: USER }, `${word} claimed`) : null;
    if (claimed) await s.upload(await png(), claimed.proof, `${word} claimed.png`);
    await h.ctx.db.execute(sql`insert into notification_deliveries (kind, support_conversation_id, feedback_database_id) values ('support_person_replied', ${third.id}, ${s.databaseId})`);
    await block('user', USER, `${name} was rude, from ${address} and ${installation}`);
    const others = await open({}, { userId: 'somebody-else', email: 'bob@example.com' }, 'Other');
    // Stage B: the links, one of which came by a merge, a wait for a group, and an earlier session.
    const crashes = await crashDatabase();
    const [groupA, groupB] = [await crash(crashes, 'PayError'), await crash(crashes, 'SaveError')];
    for (const of of [third.id, others.id, ...(claimed ? [claimed.id] : [])]) await link(of, crashes, groupA);
    await link(third.id, crashes, groupB);
    await ok(asAdmin(h, 'PATCH', `${s.base}/conversations/${third.id}`, { snooze: { crashGroupId: groupA } }));
    const earlier = randomUUID();
    await h.ctx.db.update(supportParticipants).set({ sessionIds: [session, earlier] }).where(eq(supportParticipants.conversationId, third.id));

    const needles = [earlier, USER, name, address, word, installation, session, first.id, second.id, third.id, ...(kind === 'installation' ? [] : [deviceId]), ...(claimed ? [claimed.id] : []), ...(forum ? [forum.conversationId] : [])];
    const before = new Set((await findPerson(h, needles)).map((row) => row.split(':')[0]));
    for (const table of ['conversations', 'entries', 'participants', 'attachments', 'devices', 'drafts', 'proposals', 'blocks', 'read_markers', 'conversation_tags', 'crash_links', ...(kind === 'installation' ? [] : ['idempotency_keys'])]) expect([...before], table).toContain(`support_${table}`);
    expect([...before]).toContain('notification_deliveries');
    const files = (await h.ctx.db.execute<{ key: string }>(sql`select storage_key as key from support_attachments`)).rows.map(({ key }) => key);
    expect(files).toHaveLength({ user: 4, address: 3, installation: 2 }[kind]);

    const asked = { user: USER, address, installation }[kind];
    // Beside the crash database, but for an address, which is in none.
    const ofSupport = async () => {
      const all = await preview(kind, asked);
      return { ...all, databases: all.databases.filter(({ type }: { type: string }) => type === 'support') };
    };
    const looked = await ofSupport();
    expect(looked.limits).toContain('new person with an empty list');
    if (kind !== 'address') expect(looked.limits).toContain('the conversations that it began by email');
    expect(looked.limits).toContain('can be lost');
    const counts = {
      user: { conversations: 2, claimedConversations: 1, installationConversations: 0, images: 4, devices: 2, blocks: 1 },
      address: { conversations: 2, otherConversations: 0, images: 3, devices: 1, blocks: 1 },
      installation: { conversations: 1, images: 2, devices: 0, blocks: 1 },
    }[kind];
    expect(looked.databases).toMatchObject([{ type: 'support', id: s.databaseId, name: 'Support', status: 'counted' }]);
    expect(looked.databases[0].counts).toEqual(counts);
    // The backend gave the address with the user ID, so that is offered. An installation proves nothing of whose it is.
    expect(looked.userIds).toEqual(kind === 'address' ? [USER] : []);
    if (kind !== 'address') expect(looked.databases[0].note).toContain(kind === 'user' ? 'somebody else may have written' : USER);
    const sentence = kind === 'user' ? 'A block on the user ID still holds, as a keyed hash that names nobody' : kind === 'address' ? 'A block on a user ID that your backend gave with this address still holds and names it' : 'A block on a user ID stays as it is';
    expect(looked.limits).toContain(sentence);
    const answer = await erase(kind, asked);
    expect(answer.databases).toEqual([{ type: 'support', id: s.databaseId, name: 'Support', status: 'erased', deleted: counts }]);
    expect(answer.limits).toContain(sentence);
    await runPurgeBatch(h.ctx);

    expect(await findPerson(h, needles.filter((needle) => kind === 'user' || needle !== USER))).toEqual([]);
    // The user ID stays where it is a user ID's own, until it is erased: in the block, and on the device it claimed when only an installation was asked for.
    expect((await findPerson(h, [USER])).map((row) => row.split(':')[0])).toEqual({ user: [], address: ['support_blocks'], installation: ['support_blocks', 'support_devices'] }[kind]);
    for (const key of files) expect(await h.ctx.storage.get(key)).toBeNull();
    expect(await left()).toEqual([others.id]);
    expect(await h.ctx.db.select().from(supportCrashLinks)).toMatchObject([{ conversationId: others.id, crashGroupId: groupA }]);
    expect((await h.ctx.db.select().from(supportActivity)).filter(({ kind: one }) => one === 'person_erased')).toMatchObject([{ subjectId: null, details: { conversations: { user: 3, address: 2, installation: 1 }[kind] } }]);
    expect(Object.values((await ofSupport()).databases[0].counts).every((count) => count === 0)).toBe(true);
    // Numbers are not given again.
    expect((await s.openAs()).conversation.number).toBe({ user: 7, address: 6, installation: 5 }[kind]);
  }, 60_000);

  it('takes the conversations of an installation or an address, by that alone, and no address from a wider one', async () => {
    const installation = randomUUID();
    const [a, b] = [await open({}, { installationId: installation, userId: 'one' }), await open({}, { email: 'Ada@Example.com' })];
    const token = await s.token('two', { email: 'ada@example.com' });
    const vouched = await open({ token });
    const others = [await open({}, { email: 'ada@example.com.au' }), await open({}, { email: 'dada@example.com', installationId: randomUUID() })].map(({ id }) => id);

    expect((await preview('installation', installation.toUpperCase())).databases).toMatchObject([{ type: 'support', counts: { conversations: 1, devices: 1 } }]);
    await erase('installation', installation.toUpperCase());
    expect(await left()).toEqual([b.id, vouched.id, ...others]);
    expect(errorCode(await s.client('GET', '/conversations', undefined, a.proof))).toBe('participant_invalid');

    const looked = await preview('address', 'ADA@example.com');
    expect(looked).toMatchObject({ notice: expect.stringContaining('email and support databases'), databases: [{ type: 'support', counts: { conversations: 2 } }] });
    expect(looked.limits).not.toContain('In an email database');
    await erase('address', 'ADA@example.com');
    expect(await left()).toEqual(others);
    expect((await list({ token })).conversations).toEqual([]);
  });

  it('counts what a merge brought in, and as verified what one of its people proved', async () => {
    const one = await open({}, { userId: USER });
    const two = await open(one.proof, { userId: 'other-id' });
    await merge(one.id, two.id);
    expect((await preview('user', USER)).databases[0].counts).toMatchObject({ conversations: 0, claimedConversations: 1 });
    await erase('user', USER);
    expect(await left()).toEqual([]);
  });

  it('leaves what the same device wrote without the ID, and names it', async () => {
    const plain = await open();
    const claims = await open(plain.proof, { userId: USER });
    const [looked] = (await preview('user', USER)).databases;
    expect(looked).toMatchObject({ counts: { claimedConversations: 1, devices: 0 }, note: expect.stringMatching(/conversation 1\b/) });
    await erase('user', USER);
    expect(await left()).toEqual([plain.id]);
    // It is still theirs to read.
    expect((await list(plain.proof)).conversations.map(({ id }) => id)).toEqual([plain.id]);
    expect(errorCode(await s.client('GET', `/conversations/${claims.id}`, undefined, plain.proof))).toBe('conversation_not_found');
  });

  // SU-142. Whichever ID the panel would find the reports, the submissions or the contact by, and nobody else's conversation.
  it('names the conversations that stay and would lose some of their context', async () => {
    const [shared, session, other] = [randomUUID(), randomUUID(), randomUUID()];
    const crashes = await crashDatabase();
    await crash(crashes, 'PayError', { user: { id: USER }, installationId: shared });
    await crash(crashes, 'PayError', { user: { id: USER }, sessionId: session });
    await crash(crashes, 'PayError', { user: { id: 'friend' }, installationId: other });
    const emailId = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/email-databases`, { name: 'Mail' })).json().id;
    await ok(asAdmin(h, 'POST', `/v1/email-databases/${emailId}/contacts`, { address: 'ada@example.com', userId: USER }));
    const note = async (kind: string, id: string) => (await preview(kind, id)).databases.find(({ type }: { type: string }) => type === 'support').note as string | null | undefined;

    await open({}, { userId: USER });
    await open({}, { userId: 'bystander', installationId: randomUUID(), sessionId: randomUUID(), email: 'bob@example.com' });
    expect(await note('user', USER)).not.toMatch(/context/);
    await open({}, { userId: 'on-the-same-device', installationId: shared });
    expect(await note('user', USER)).toMatch(/Conversation 3 stays and would lose some of its context/);
    await open({}, { sessionId: session });
    await open({}, { email: 'Ada@example.com' });
    await open({}, { userId: 'friend' });
    expect(await note('user', USER)).toMatch(/Conversations 3, 4, 5 stay and would lose some of their context/);
    // By the user ID that a report of that installation carries, and by that of the contact who has the address.
    expect(await note('installation', other)).toMatch(/Conversation 6 stays/);
    expect(await note('address', 'ada@example.com')).toMatch(/Conversation 1 stays/);
    await erase('user', USER);
    expect(await left()).toHaveLength(5);
  });

  it('says that conversations may be missing from it while the event store does not answer, to a user ID alone', async () => {
    await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/analytics-databases`, { name: 'App', timezone: 'UTC' });
    const note = async (kind: string, id: string) => (await preview(kind, id)).databases.find(({ type }: { type: string }) => type === 'support').note as string | undefined;
    expect(await note('user', USER)).toBeUndefined();
    const ready = h.ctx.eventStore;
    h.ctx.eventStore = null;
    try {
      expect(await note('user', USER)).toMatch(/event store does not answer.*conversations may be missing/);
      expect(await note('installation', randomUUID())).toBeUndefined();
    } finally {
      h.ctx.eventStore = ready;
    }
  });

  // A list of sessions compared with every participant took a minute for 20,000 reports. Analyzed and not vacuumed:
  // entries that wait to be put in the index are read whole for each session, as many blocks as rows are few.
  it('previews a person with 5,000 sessions among 50,000 conversations by reading theirs alone', { timeout: 120_000 }, async () => {
    const crashes = await crashDatabase();
    await open({}, { userId: 'bystander', sessionId: randomUUID(), installationId: randomUUID(), email: 'bob@example.com' });
    await crash(crashes, 'PayError', { user: { id: USER } });
    await h.ctx.db.execute(sql.raw(`insert into crash_reports select (jsonb_populate_record(x, jsonb_build_object('id', 'crp_x' || i, 'event_id', gen_random_uuid(), 'session_id', md5(i::text)::uuid))).* from crash_reports x, generate_series(1, 5000) i`));
    await h.ctx.db.execute(sql.raw(`insert into support_conversations (id, support_database_id, number, subject, source) select 'cnv_x' || i, x.support_database_id, i + 10, x.subject, x.source from support_conversations x, generate_series(1, 50000) i`));
    // Every thousandth has one of their sessions.
    await h.ctx.db.execute(sql.raw(`insert into support_participants (id, support_database_id, conversation_id, is_requester, user_id, email, email_certainty, installation_id, session_ids)
      select 'prt_x' || i, x.support_database_id, 'cnv_x' || i, true, 'u' || i, 'u' || i || '@example.com', 'claimed', gen_random_uuid()::text, array[case when i % 1000 = 0 then md5((i / 1000)::text)::uuid else gen_random_uuid() end::text] from support_participants x, generate_series(1, 50000) i`));
    for (const table of ['crash_reports', 'support_conversations', 'support_participants']) await h.ctx.db.execute(sql.raw(`analyze ${table}`));

    const asked = vi.spyOn(Client.prototype, 'query');
    const { databases } = await preview('user', USER);
    const queries = (asked.mock.calls as unknown as [unknown, unknown[] | undefined][]).map(([query, values]) => ({ text: typeof query === 'string' ? query : (query as { text: string }).text, values })).filter(({ text }) => text.includes('support_participants'));
    asked.mockRestore();
    expect(databases.find(({ type }: { type: string }) => type === 'support').note).toMatch(/1010, 2010, 3010.* and 30 more stay/);

    type Node = { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: Node[] };
    const read = (node: Node): number => (node['Relation Name']?.startsWith('support_') ? (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * node['Actual Loops'] : 0) + (node.Plans ?? []).reduce((sum, one) => sum + read(one), 0);
    expect(queries.length).toBeGreaterThan(1);
    for (const { text, values } of queries) {
      const { rows } = await h.handle.pool.query(`explain (analyze, buffers, format json) ${text}`, values);
      const { 'Shared Hit Blocks': hit, 'Shared Read Blocks': fromDisk } = rows[0]['QUERY PLAN'][0].Plan;
      expect(hit + fromDisk, text).toBeLessThanOrEqual(50_000);
      expect(read(rows[0]['QUERY PLAN'][0].Plan), text).toBeLessThanOrEqual(1_000);
    }
  });

  // What another capability wrote is read when it is shown: an erasure there holds here.
  it('keeps no copy of a crash that was linked, awaited and shown in the context', async () => {
    const crashes = await crashDatabase();
    const { id } = await open({}, { userId: USER });
    const groupId = await crash(crashes, 'ZanzibarError', { user: { id: USER } });
    await link(id, crashes, groupId);
    await ok(asAdmin(h, 'PATCH', `${s.base}/conversations/${id}`, { snooze: { crashGroupId: groupId } }));
    for (const part of ['conversations', 'crashes', 'submissions', 'usage', 'email', 'config']) await ok(asAdmin(h, 'GET', `${s.base}/conversations/${id}/context/${part}`));
    const tables = new Set((await findPerson(h, ['ZanzibarError'])).map((row) => row.split(':')[0]));
    expect([...tables].filter((table) => table!.startsWith('support_'))).toEqual([]);
    expect([...tables]).toContain('crash_groups');
  });

  it('takes a user ID along with an address only when the backend gave both (SU-035)', async () => {
    // Bob typed Ada's address, then signed in with a token that says nothing of it.
    const [bob, token] = ['bob-1', await s.token('bob-1')];
    const typed = await open({}, { email: 'ada@example.com' });
    await list({ ...typed.proof, token });
    const own = await open({ token });
    await s.upload(await png(), { token }, 'of-bob.png');
    await block('user', bob, 'Writes as Ada@Example.com');
    await block('user', 'carl', 'Friend of <ada@example.com>');
    await block('user', 'dora', 'Is dada@example.com');

    const looked = await preview('address', 'ada@example.com');
    expect(looked.userIds).toEqual([]);
    expect(looked.databases[0].note).toMatch(/signed in as bob-1\b.*somebody else.*Do not erase/);
    // Two notes that hold the address.
    expect(looked.databases[0].counts).toEqual({ conversations: 1, otherConversations: 0, images: 0, devices: 0, blocks: 2 });
    expect((await erase('address', 'ada@example.com')).databases[0].deleted).toEqual(looked.databases[0].counts);

    expect(await left()).toEqual([own.id]);
    expect((await h.ctx.db.select().from(supportBlocks)).map(({ value, note }) => [value, note]).toSorted()).toEqual([[bob, null], ['carl', null], ['dora', 'Is dada@example.com']]);
    expect((await h.ctx.db.select().from(supportDevices)).map(({ userId }) => userId)).toEqual([bob]);
    expect((await h.ctx.db.execute(sql`select name from support_attachments`)).rows).toEqual([{ name: 'of-bob.png' }]);
    // But for the one of somebody whose address holds it.
    expect((await findPerson(h, ['ada@example.com'])).filter((row) => !row.includes('dada@'))).toEqual([]);
  });

  it('names the user ID of an installation without offering it, and leaves what is that user’s', async () => {
    const installation = randomUUID();
    const token = await s.token(USER);
    const typed = await open({}, { installationId: installation });
    await list({ ...typed.proof, token });
    await block('user', USER, 'Rude');
    await block('user', 'carl', `On ${installation.toUpperCase()}`);
    const looked = await preview('installation', installation);
    expect(looked.databases[0]).toMatchObject({ counts: { conversations: 1, devices: 0, blocks: 1 }, note: expect.stringMatching(/Do not erase/) });
    await erase('installation', installation);
    expect((await h.ctx.db.select().from(supportBlocks)).map(({ value, note }) => [value, note]).toSorted()).toEqual([['carl', null], [USER, 'Rude']]);
    expect(await h.ctx.db.$count(supportDevices)).toBe(1);
  });

  it('keeps the claimed device of a user the backend gave with the address, while they have another conversation', async () => {
    const mine = await open();
    await list({ ...mine.proof, token: await s.token(USER) });
    const vouched = await open({ token: await s.token(USER, { email: 'ada@example.com' }) });
    expect(await preview('address', 'ada@example.com')).toMatchObject({ userIds: [USER], databases: [{ counts: { conversations: 1, devices: 0 } }] });
    await erase('address', 'ada@example.com');
    expect(await left()).toEqual([mine.id]);
    expect(await h.ctx.db.$count(supportDevices)).toBe(1);
    expect(vouched.id).not.toBe(mine.id);
  });

  describe('with an analytics database (AN-183, R27)', () => {
    const [mine, shared] = [randomUUID(), randomUUID()];
    let analyticsId: string;
    let before: Awaited<ReturnType<typeof open>>;
    let kept: string[];
    beforeEach(async () => {
      analyticsId = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/analytics-databases`, { name: 'App', timezone: 'UTC' })).json().id;
      const event = (installationId: string, userId: string) => ({ eventId: randomUUID(), timestamp: new Date().toISOString(), name: 'opened', platform: 'web', app: { version: '1' }, sdk: { name: 'inlet-sdk', version: '0.5.0' }, installationId, userId });
      const sent = await withKey(h.app, s.key, 'POST', `/v1/analytics-databases/${analyticsId}/batch`, { sentAt: new Date().toISOString(), events: [event(mine, USER), event(shared, USER), event(shared, 'another')] });
      expect(sent.json().rejected).toEqual([]);
      before = await open({}, { installationId: mine }, 'Before I signed in');
      // Of an installation two people used, and of somebody else on theirs.
      kept = [(await open({}, { installationId: shared })).id, (await open({}, { installationId: mine, userId: 'another' })).id];
    });
    const both = async () => ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind: 'user', id: USER, confirm: USER, databases: [s.databaseId, analyticsId] }));

    it('takes what they wrote before they signed in, on an installation that is theirs alone', async () => {
      const looked = (await preview('user', USER)).databases.find(({ type }: { type: string }) => type === 'support');
      expect(looked.counts).toMatchObject({ conversations: 0, claimedConversations: 0, installationConversations: 1, devices: 1 });
      const { databases } = await erase('user', USER);
      expect(databases[0].deleted).toEqual(looked.counts);
      expect(await left()).toEqual(kept);
      expect(errorCode(await s.client('GET', '/conversations', undefined, before.proof))).toBe('participant_invalid');
    });

    it('takes them once the event store answers, and nothing written since', async () => {
      const ready = h.ctx.eventStore!;
      h.ctx.eventStore = null;
      const token = await s.token(USER);
      try {
        expect((await both()).databases).toMatchObject([{ status: 'deferred' }, { type: 'support', deleted: { installationConversations: 0 } }]);
      } finally {
        h.ctx.eventStore = ready;
      }
      // They sign in on that device during the outage: its text is still from before the erasure.
      await list({ ...before.proof, token });
      const since = [(await open({ token }, { installationId: mine })).id, (await open({}, { installationId: mine })).id];
      expect(await left()).toEqual([before.id, ...kept, ...since]);
      await block('user', USER, 'Since');
      await runAnalyticsErasures(h.ctx, Date.now());
      expect(await left()).toEqual([...kept, ...since]);
      // Nor is what was said of the user since: their own went in the request.
      expect(await h.ctx.db.select().from(supportBlocks)).toMatchObject([{ value: USER, note: 'Since' }]);
      const { rows } = await h.ctx.db.execute<{ counts: Record<string, unknown> }>(sql`select counts from erasures`);
      expect(rows[0]!.counts[s.databaseId]).toMatchObject({ installationConversations: 1 });
    }, 60_000);

    it('asks the event store nothing while people cannot write, however many erasures waited', async () => {
      const ready = h.ctx.eventStore!;
      h.ctx.eventStore = null;
      try {
        await both();
        await ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind: 'user', id: 'another', confirm: 'another', databases: [s.databaseId, analyticsId] }));
      } finally {
        h.ctx.eventStore = ready;
      }
      const held: boolean[] = [];
      const query = ready.query.bind(ready);
      const spy = vi.spyOn(ready, 'query').mockImplementation(async (...args: Parameters<typeof query>) => {
        // Refused at once when an erasure has the row that every opening takes.
        held.push(await h.ctx.db.execute(sql`select 1 from support_databases for no key update nowait`).then(() => false, () => true));
        return query(...args) as never;
      });
      try {
        await runAnalyticsErasures(h.ctx, Date.now());
      } finally {
        spy.mockRestore();
      }
      expect(held.length).toBeGreaterThan(1);
      expect(held).not.toContain(true);
      expect(await left()).not.toContain(before.id);
    }, 60_000);
  });

  describe('afterwards', () => {
    it('forgets what it held in memory: the answers, the devices and the limits', async () => {
      h.ctx.env.INLET_DISABLE_RATE_LIMITS = false;
      const token = await s.token(USER);
      for (let n = 0; n < h.ctx.env.limits.supportOpensPerHour; n += 1) await open({ token });
      expect(errorCode(await s.client('POST', '/conversations', message(), { token }))).toBe('rate_limit_exceeded');
      const device = await open({}, { userId: USER });
      const cursors = [(await list({ token })).cursor, (await list(device.proof)).cursor];
      expect((await s.client('GET', `/conversations?cursor=${cursors[0]}`, undefined, { token })).json().notModified).toBe(true);
      await erase('user', USER);
      expect((await s.client('GET', `/conversations?cursor=${cursors[0]}`, undefined, { token })).json()).toMatchObject({ canWrite: true, conversations: [] });
      expect(errorCode(await s.client('GET', `/conversations?cursor=${cursors[1]}`, undefined, device.proof))).toBe('participant_invalid');
      // A token that is still good is a new person's.
      expect((await s.client('POST', '/conversations', message(), { token })).statusCode).toBe(201);
    });

    it('still blocks whom it blocked, by a keyed hash without the note, until somebody lifts it', async () => {
      const token = await s.token(USER);
      await open({ token });
      const { id } = await block('user', USER, 'Ada was rude');
      await erase('user', USER);
      const [row] = await h.ctx.db.select().from(supportBlocks);
      expect(row).toMatchObject({ id, kind: 'user', value: expect.stringMatching(/^erased:[\w-]{43}$/), note: null });
      expect((await list({ token })).canWrite).toBe(false);
      expect(errorCode(await s.client('POST', '/conversations', message(), { token }))).toBe('support_blocked');
      expect(errorCode(await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'person', text: 'x', userId: USER }))).toBe('support_blocked');
      // Blocked again, by hand or with a blocked device they claim, it is the block there is.
      expect((await block('user', USER)).id).toBe(id);
      const other = await open();
      await block('device', await deviceOf(other.id));
      await list({ ...other.proof, token });
      expect((await h.ctx.db.select().from(supportBlocks)).map((one) => one.id)).toEqual([id]);
      const { cursor } = await list({ token });
      await ok(ana.call('DELETE', `/blocks/${id}`));
      // The next poll says so, though nobody knows any more whose block it was.
      expect((await s.client('GET', `/conversations?cursor=${cursor}`, undefined, { token })).json().canWrite).toBe(true);
      expect((await s.client('POST', '/conversations', message(), { token })).statusCode).toBe(201);
    });

    it('keeps the block of a device that ends as a hash of it', async () => {
      const claims = await open({}, { userId: USER });
      const device = await deviceOf(claims.id);
      await block('device', device, 'Ada');
      expect((await preview('user', USER)).databases[0].counts).toMatchObject({ devices: 1, blocks: 1 });
      await erase('user', USER);
      expect(await h.ctx.db.select().from(supportBlocks)).toMatchObject([{ kind: 'device', note: null, value: expect.stringMatching(/^erased:/) }]);
      expect(await findPerson(h, [device])).toEqual([]);
    });
  });

  // SU-071: the rule wrote a wish with the submission, and the worker would open it a moment after the erasure.
  it.each(['user', 'address', 'installation'] as const)('opens no conversation of a submission that a rule wanted one for, by %s', async (kind) => {
    const f = ids();
    const feedbackId = await createDatabase(h, s.projectId);
    await saveDraft(h, feedbackId, referenceDefinition(f));
    await publish(h, feedbackId);
    await ok(asAdmin(h, 'POST', `${s.base}/rules`, { feedbackDatabaseId: feedbackId }));
    const submit = async (email: string, identity: object) => {
      const intent = await createIntent(h, s.key, feedbackId);
      const sent = await finalize(h, s.key, feedbackId, intent, { formVersion: intent.formVersion, answers: { [f.mood]: { optionId: f.moodOptions[0] }, [f.detail]: { value: 'It crashes' }, [f.email]: { value: email } }, ...identity });
      if (sent.statusCode !== 201) throw new Error(sent.body);
    };
    const installation = randomUUID();
    await submit('Ada@example.com', { userId: USER, installationId: installation });
    await submit('bob@example.com', { userId: 'bob', installationId: randomUUID() });
    // Also when the submission goes with it.
    const databases = kind === 'user' ? [s.databaseId, feedbackId] : [s.databaseId];
    const id = { user: USER, address: 'ada@example.com', installation }[kind];
    await ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind, id, confirm: id, databases }));
    await openWishes(h.ctx, new Date());
    expect((await h.ctx.db.select({ email: supportParticipants.email }).from(supportParticipants))).toEqual([{ email: 'bob@example.com' }]);
    expect((await findPerson(h, ['ada@example.com'])).filter((row) => row.startsWith('support_'))).toEqual([]);
  });

  describe('beside what is under way', () => {
    it('takes the conversation that a message on its way opens to follow a closed one (SU-013)', async () => {
      for (const proof of [{ token: await s.token(USER) }, undefined]) {
        const { id, ...opened } = await open(proof, { userId: USER });
        const as = proof ?? opened.proof;
        await h.ctx.db.update(c).set({ state: 'solved', solvedAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(c.id, id));
        const release = await holdDatabase();
        // It has the conversation, and waits for a number. The erasure waits for it.
        const sent = s.client('POST', `/conversations/${id}/messages`, message('Again'), as);
        await blocked(1);
        const erased = erase('user', USER);
        await blocked(2);
        await release();
        expect((await sent).statusCode).toBe(201);
        await erased;
        expect(await left()).toEqual([]);
        expect(await findPerson(h, [USER])).toEqual([]);
      }
    });

    it('refuses a message that waited for it, and stores nothing', async () => {
      const token = await s.token(USER);
      const signed = await open({ token });
      const device = await open({}, { userId: USER });
      const release = await holdDatabase();
      // The conversations are gone, and it waits for the row of the database.
      const erased = erase('user', USER);
      await blocked(1);
      const sent = [s.client('POST', `/conversations/${signed.id}/messages`, message('Late', { userId: USER }), { token }), s.client('POST', `/conversations/${device.id}/messages`, message('Late', { userId: USER }), device.proof)];
      const note = ana.call('POST', `/conversations/${signed.id}/notes`, { markdown: 'Late' });
      await blocked(4);
      await release();
      await erased;
      expect((await Promise.all(sent)).map(errorCode)).toEqual(['conversation_not_found', 'participant_invalid']);
      expect(errorCode(await note)).toBe('conversation_not_found');
      expect(await h.ctx.db.$count(supportEntries)).toBe(0);
      expect(await h.ctx.db.$count(supportDevices)).toBe(0);
      expect(await findPerson(h, [USER, 'Late'])).toEqual([]);
    });

    /** The erasure with everything deleted but not committed, then what is sent meanwhile, `waiting` of which wait for it. */
    const during = async <T>(waiting: number, send: () => Promise<T>[]): Promise<T[]> => {
      const release = await holdDatabase();
      const erased = erase('user', USER);
      await blocked(1);
      const sent = send();
      await blocked(1 + waiting);
      if (waiting === 0) await Promise.all(sent);
      await release();
      await erased;
      return Promise.all(sent);
    };

    it('ends a device that is signing in or uploading, and keeps no image of it', async () => {
      const [one, two] = [await open({}, { userId: USER }), await open({}, { userId: USER })];
      await list(one.proof);
      await list(two.proof);
      const [token, file] = [await s.token(USER), await png()];
      const answers = await during(2, () => [s.client('GET', '/conversations', undefined, { ...one.proof, token }), s.upload(file, two.proof, 'late.png')]);
      expect(answers.map(errorCode)).toEqual(['participant_invalid', 'participant_invalid']);
      expect(await h.ctx.db.$count(supportDevices)).toBe(0);
      expect(await findPerson(h, [USER, 'late.png'])).toEqual([]);
    });

    it('refuses a first message sent again without the proof it never received', async () => {
      const body = message('My secret', { userId: USER });
      await s.openAs({}, body);
      const [answer] = await during(1, () => [s.client('POST', '/conversations', body)]);
      expect(errorCode(answer!)).toBe('conversation_not_found');
      expect(await findPerson(h, [USER, 'My secret'])).toEqual([]);
    });

    it('gives a request sent again with its key the first answer, and writes nothing', async () => {
      const send = (path: string, body: object, key: string) => withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations${path}`, body, { 'idempotency-key': key });
      const opening = () => send('', { from: 'person', text: 'My secret', userId: USER }, 'k1');
      const first = await opening();
      const adding = () => send(`/${first.json().conversationId}/messages`, { text: 'My secret too' }, 'k2');
      const second = await adding();
      const answers = await during(0, () => [opening(), adding()]);
      expect(answers.map((answer) => answer.json())).toEqual([first.json(), second.json()]);
      // Nor after it.
      expect([await opening(), await adding()].map(errorCode)).toEqual(['already_taken_back', 'already_taken_back']);
      expect(await left()).toEqual([]);
      expect(await findPerson(h, [USER, 'My secret'])).toEqual([]);
    });

    it('answers two erasures of one person at once', async () => {
      await open({}, { userId: USER });
      const answers = await Promise.all([erase('user', USER), erase('user', USER)]);
      expect(answers.map(({ databases }) => databases[0].deleted.claimedConversations).toSorted()).toEqual([0, 1]);
    });
  });

  it('is for who administers the database, and records counts alone', async () => {
    await open({ token: await s.token(USER) });
    const body = { kind: 'user', id: USER, confirm: USER, databases: [s.databaseId] };
    const by = async (name: string) => h.app.inject({ method: 'POST', url: `/v1/projects/${s.projectId}/erasures`, headers: { cookie: await signIn(h.app, `${name}@inlet.test`, 'a-long-enough-password') }, payload: body });
    expect(errorCode(await by('ana'))).toBe('forbidden');
    await addMember(h, s, 'boss', 'admin');
    expect((await by('boss')).statusCode).toBe(200);
    const { rows } = await h.ctx.db.execute<{ counts: unknown }>(sql`select counts from erasures`);
    expect(rows).toEqual([{ counts: { [s.databaseId]: { conversations: 1, claimedConversations: 0, installationConversations: 0, images: 0, devices: 0, blocks: 0 } } }]);
  });
});
