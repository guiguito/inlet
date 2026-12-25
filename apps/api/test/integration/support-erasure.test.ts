import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ClientList } from '@inlet/shared/support-core';
import { supportActivity, supportBlocks, supportConversations, supportDevices, supportEntries } from '../../src/db/schema.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { findPerson } from '../setup/find-person.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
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

  it('leaves nothing of a person in any column of any table, nor in object storage', async () => {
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
    await s.upload(await png(), { token }, `${word} unsent.png`);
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
    await ok(withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'person', text: `${word} forum`, userId: USER, email: address, name, source: word, tags: ['Billing'] }, { 'idempotency-key': `import-${USER}` }));
    const claimed = await open({}, { userId: USER }, `${word} claimed`);
    await s.upload(await png(), claimed.proof, `${word} claimed.png`);
    await h.ctx.db.execute(sql`insert into notification_deliveries (kind, support_conversation_id, feedback_database_id) values ('support_person_replied', ${third.id}, ${s.databaseId})`);
    await block('user', USER, `${name} was rude`);
    const others = await open({}, { userId: 'somebody-else', email: 'bob@example.com' }, 'Other');

    const needles = [USER, name, address, word, installation, session, first.id, second.id, third.id, claimed.id, deviceId];
    const before = new Set((await findPerson(h, needles)).map((row) => row.split(':')[0]));
    for (const table of ['conversations', 'entries', 'participants', 'attachments', 'devices', 'drafts', 'proposals', 'blocks', 'idempotency_keys', 'read_markers', 'conversation_tags']) expect([...before], table).toContain(`support_${table}`);
    expect([...before]).toContain('notification_deliveries');
    const files = (await h.ctx.db.execute<{ key: string }>(sql`select storage_key as key from support_attachments`)).rows.map(({ key }) => key);
    expect(files).toHaveLength(4);

    const looked = await preview('user', USER);
    expect(looked.limits).toContain('new person with an empty list');
    expect(looked.databases).toEqual([
      { type: 'support', id: s.databaseId, name: 'Support', status: 'counted', counts: { conversations: 2, claimedConversations: 1, images: 4, devices: 2, blocks: 1 }, note: expect.stringContaining('somebody else may have written') },
    ]);
    const answer = await erase('user', USER);
    expect(answer.databases).toEqual([{ type: 'support', id: s.databaseId, name: 'Support', status: 'erased', deleted: looked.databases[0].counts }]);
    await runPurgeBatch(h.ctx);

    expect(await findPerson(h, needles)).toEqual([]);
    for (const key of files) expect(await h.ctx.storage.get(key)).toBeNull();
    expect(await left()).toEqual([others.id]);
    expect((await h.ctx.db.select().from(supportActivity)).filter(({ kind }) => kind === 'person_erased')).toMatchObject([{ subjectId: null, details: { conversations: 3 } }]);
    expect((await preview('user', USER)).databases[0].counts).toEqual({ conversations: 0, claimedConversations: 0, images: 0, devices: 0, blocks: 0 });
    // Numbers are not given again.
    expect((await s.openAs()).conversation.number).toBe(7);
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
    expect(rows).toEqual([{ counts: { [s.databaseId]: { conversations: 1, claimedConversations: 0, images: 0, devices: 0, blocks: 0 } } }]);
  });
});
