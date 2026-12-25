import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { crashDatabaseMemberships, crashGroups, feedbackDatabaseMemberships, supportConversations, supportParticipants } from '../../src/db/schema.js';
import { resetCrashRateLimits } from '../../src/services/crashes.js';
import { conversationsPart, crashesPart, submissionsPart } from '../../src/services/support/context.js';
import { asAdmin, createDatabase, createIntent, errorCode, finalize, publish, saveDraft, withKey } from '../setup/api.js';
import { createHarness, ids, referenceDefinition, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type Opened, type Proof, type SupportSetup } from '../setup/support.js';

/** What the context panel shows from PostgreSQL: Customer Support SU-100, SU-101, SU-103, SU-035. */

type Found = { kind: string; proof: string };
type Item = { id: string; groupId: string; submissionId: string; by: Found[]; foundBy: Found[]; linked: boolean };
type Part = { part: string; claimed: string[]; items: Item[] };

describe('the context of a conversation', () => {
  let h: Harness;
  let s: SupportSetup;
  /** Reads the whole project. */
  let ana: Member;
  /** Reads the support database alone. */
  let ben: Member;
  let crashDatabaseId: string;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    resetCrashRateLimits();
    s = await setupSupport(h);
    [ana, ben] = [await addMember(h, s, 'ana', 'viewer', 'project'), await addMember(h, s, 'ben', 'viewer')];
    crashDatabaseId = await crashDatabase('App');
  });

  const crashDatabase = async (name: string): Promise<string> => (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/crash-databases`, { name })).json().id;
  /** A report as the SDK sends it. A type of exception is a group. */
  const crash = async (type: string, identity: Record<string, unknown>, databaseId = crashDatabaseId): Promise<string> => {
    const answer = await withKey(h.app, s.key, 'POST', `/v1/crash-databases/${databaseId}/reports`, {
      eventId: randomUUID(),
      timestamp: new Date().toISOString(),
      sdk: { name: 'inlet-sdk', version: '0.6.0' },
      kind: 'exception',
      release: { version: '1.4.0' },
      exception: { type, message: 'boom', handled: false, frames: [{ function: 'save', file: 'main.js', inApp: true }] },
      ...identity,
    });
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json().groupId;
  };
  const form = async () => {
    const f = ids();
    const databaseId = await createDatabase(h, s.projectId);
    await saveDraft(h, databaseId, referenceDefinition(f));
    await publish(h, databaseId);
    const submit = async (identity: Record<string, unknown>, text = 'Fine.'): Promise<string> => {
      const answers = { [f.mood]: { optionId: f.moodOptions[0] }, [f.areas]: { optionIds: [f.areaOptions[0]] }, [f.detail]: { value: text } };
      const answer = await finalize(h, s.key, databaseId, await createIntent(h, s.key, databaseId), { formVersion: 1, answers, ...identity });
      expect(answer.statusCode, answer.body).toBe(201);
      return answer.json().submissionId;
    };
    return { databaseId, submit };
  };
  const part = async (id: string, name: string, by: Call = ana.call): Promise<Part> => {
    const answer = await by('GET', `/conversations/${id}/context/${name}`);
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
  };
  const open = async (body: Record<string, unknown> = {}, proof: Proof = {}) => {
    const opened: Opened = await s.openAs(proof, message('It crashes', body));
    return { id: opened.conversation.id, proof: opened.participantSecret ? { secret: opened.participantSecret } : proof };
  };
  const send = async (id: string, proof: Proof, body: Record<string, unknown>) => {
    const answer = await s.client('POST', `/conversations/${id}/messages`, message('And again', body), proof);
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json().conversation.id as string;
  };
  const requester = async (id: string) => (await h.ctx.db.select().from(supportParticipants).where(and(eq(supportParticipants.conversationId, id), eq(supportParticipants.isRequester, true))))[0]!;
  const groups = ({ items }: Part) => items.map(({ groupId, by }) => [groupId, by.map(({ kind }) => kind)]);
  const user = (proof: string) => ({ kind: 'user', proof });
  const said = (kind: string) => ({ kind, proof: 'claimed' });

  it('puts the crash of the conversation’s session first, then those of the user and the installation', async () => {
    const [sessionId, installationId] = [randomUUID(), randomUUID()];
    const ofSession = await crash('SessionError', { sessionId });
    const ofUser = await crash('UserError', { user: { id: 'zoe' } });
    const ofBoth = await crash('BothError', { user: { id: 'zoe' }, installationId });
    await crash('UserError', { user: { id: 'zoe' }, installationId: randomUUID() });
    await crash('StrangerError', { user: { id: 'max' }, installationId: randomUUID(), sessionId: randomUUID() });
    await h.ctx.db.update(crashGroups).set({ state: 'resolved' }).where(eq(crashGroups.id, ofUser));
    const { id } = await open({ sessionId, installationId, userId: 'zoe' });
    expect((await asAdmin(h, 'POST', `${s.base}/conversations/${id}/links`, { crashDatabaseId, groupId: ofBoth })).statusCode).toBe(201);

    const found = await part(id, 'crashes');
    expect(groups(found)).toEqual([[ofSession, ['session']], [ofUser, ['user']], [ofBoth, ['user', 'installation']]]);
    expect(found.items[1]).toEqual({
      crashDatabaseId, crashDatabaseName: 'App', groupId: ofUser, title: expect.stringContaining('UserError'), state: 'resolved', resolvedIn: null,
      reports: 2, lastReceivedAt: expect.any(String), by: [user('claimed')], linked: false,
    });
    expect(found.items.map(({ linked }) => linked)).toEqual([false, false, true]);

    // However many are later, that of the session is among the 20.
    for (let n = 0; n < 21; n += 1) await crash(`Later${n}`, { user: { id: 'zoe' } });
    const full = await part(id, 'crashes');
    expect([full.items.length, full.items[0]!.groupId]).toEqual([20, ofSession]);
  });

  it('finds the crash of an earlier session of the conversation', async () => {
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    const { id, proof } = await open({ sessionId: first });
    const crashed = await crash('EarlierError', { sessionId: second });
    await send(id, proof, { sessionId: second });
    await send(id, proof, { sessionId: third.toUpperCase() });
    // The same again is no other.
    await send(id, proof, { sessionId: third });
    expect(await requester(id)).toMatchObject({ sessionId: third, sessionIds: [third, second, first] });
    expect(groups(await part(id, 'crashes'))).toEqual([[crashed, ['session']]]);

    const later = Array.from({ length: 9 }, () => randomUUID());
    for (const sessionId of later) await send(id, proof, { sessionId });
    expect((await requester(id)).sessionIds).toEqual([...later.toReversed(), third]);
  });

  it('keeps the sessions of both conversations of a merge, ten of them', async () => {
    const many = (n: number) => Array.from({ length: n }, () => randomUUID());
    const [mine, theirs] = [many(7), many(6)];
    const into = await open({ sessionId: mine.at(-1) });
    const from = await open({ sessionId: theirs.at(-1) }, into.proof);
    for (const sessionId of mine.slice(0, -1).toReversed()) await send(into.id, into.proof, { sessionId });
    for (const sessionId of theirs.slice(0, -1).toReversed()) await send(from.id, into.proof, { sessionId });
    expect((await requester(into.id)).sessionIds).toEqual(mine);
    const merged = await asAdmin(h, 'POST', `${s.base}/conversations/${from.id}/merge`, { into: into.id });
    expect(merged.statusCode, merged.body).toBeLessThan(300);
    // Its own last one, then those of the conversation written to last.
    expect(await requester(into.id)).toMatchObject({ sessionId: mine[0], sessionIds: [mine[0], ...theirs, ...mine.slice(1, 4)] });
    const crashed = await crash('SourceError', { sessionId: theirs[5] });
    expect(groups(await part(from.id, 'crashes'))).toEqual([[crashed, ['session']]]);
  });

  // SU-142: one erased by its installation ID leaves none of its sessions in a conversation that carries another.
  it('keeps no session of an installation the conversation no longer carries', async () => {
    const [phone, laptop] = [{ installationId: randomUUID(), sessionId: randomUUID() }, { installationId: randomUUID(), sessionId: randomUUID() }];
    const one = await open(phone);
    await send(one.id, one.proof, laptop);
    expect(await requester(one.id)).toMatchObject({ ...laptop, sessionIds: [laptop.sessionId] });

    // Nor in the one that continues a merged conversation: the sessions of the other installation stay in the first.
    const two = await open(phone, one.proof);
    expect((await asAdmin(h, 'POST', `${s.base}/conversations/${two.id}/merge`, { into: one.id })).statusCode).toBeLessThan(300);
    expect((await requester(one.id)).sessionIds).toEqual([laptop.sessionId, phone.sessionId]);
    await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(supportConversations.id, one.id));
    const next = await send(one.id, one.proof, {});
    expect(next).not.toBe(one.id);
    expect(await requester(next)).toMatchObject({ ...laptop, sessionIds: [laptop.sessionId] });
  });

  it('leaves out, without a word, what the reader cannot read', async () => {
    const identity = { sessionId: randomUUID(), installationId: randomUUID() };
    const { id } = await open({ ...identity, userId: 'zoe' });
    const readable = await form();
    await h.ctx.db.insert(crashDatabaseMemberships).values({ crashDatabaseId, userId: ben.id, role: 'viewer' });
    await h.ctx.db.insert(feedbackDatabaseMemberships).values({ feedbackDatabaseId: readable.databaseId, userId: ben.id, role: 'viewer' });
    await crash('MineError', { user: { id: 'zoe' } });
    await readable.submit({ installationId: identity.installationId });
    const read = async (by: Member) => [await part(id, 'crashes', by.call), await part(id, 'submissions', by.call)];
    const without = await read(ben);
    expect(without.map(({ items }) => items.length)).toEqual([1, 1]);

    // More than a part shows, all later, of the session, and of somebody else's user ID, which would be warned of.
    const [secret, form2] = [await crashDatabase('Secret'), await form()];
    for (let n = 0; n < 21; n += 1) await crash(`Hidden${n}`, { ...identity, user: { id: 'max' } }, secret);
    for (let n = 0; n < 21; n += 1) await form2.submit({ ...identity, userId: 'max' });
    expect(await read(ben)).toEqual(without);
    expect((await read(ana)).map(({ items, claimed }) => [items.length, claimed])).toEqual([[20, ['installation', 'session']], [20, ['installation', 'session']]]);

    // And nothing at all to who reads neither.
    await h.ctx.db.delete(crashDatabaseMemberships);
    await h.ctx.db.delete(feedbackDatabaseMemberships);
    expect(await read(ben)).toEqual([{ part: 'crashes', claimed: [], items: [] }, { part: 'submissions', claimed: [], items: [] }]);
  });

  it('says which IDs are only claimed', async () => {
    const { submit } = await form();
    const identity = { sessionId: randomUUID(), installationId: randomUUID() };
    await crash('ZoeError', { ...identity, user: { id: 'zoe' } });
    await submit({ ...identity, userId: 'zoe' });
    const ways = async (id: string) => (await Promise.all(['crashes', 'submissions'].map((name) => part(id, name)))).map(({ claimed, items }) => [claimed, items.map(({ by }) => by)]);

    const claims = await open({ ...identity, userId: 'zoe' });
    const all = (proof: string) => [[said('session'), user(proof), said('installation')]];
    expect(await ways(claims.id)).toEqual([[['user'], all('claimed')], [['user'], all('claimed')]]);
    const proves = await open(identity, { token: await s.token('zoe') });
    expect(await ways(proves.id)).toEqual([[[], all('verified')], [[], all('verified')]]);
  });

  // SU-035: a session or an installation is only what the application said.
  it('warns of an installation or a session once it finds what is another user’s, and not above everybody without an account', async () => {
    const { submit } = await form();
    const [mine, theirs] = [{ installationId: randomUUID() }, { installationId: randomUUID(), sessionId: randomUUID() }];
    const claimed = async (id: string) => Promise.all(['crashes', 'submissions'].map(async (name) => (await part(id, name)).claimed));
    await crash('OwnError', mine);
    // A placeholder is nobody's.
    await crash('OwnError', { ...mine, user: { id: 'Anonymous' } });
    await submit({ ...mine });
    const anonymous = await open(mine);
    expect(await claimed(anonymous.id)).toEqual([[], []]);
    expect((await part(anonymous.id, 'crashes')).items[0]!.by).toEqual([said('installation')]);

    await crash('ZoeError', { ...theirs, user: { id: 'zoe' } });
    await submit({ ...theirs, userId: 'zoe' });
    const warned = [['installation', 'session'], ['installation', 'session']];
    expect(await claimed((await open(theirs)).id)).toEqual(warned);
    // A user ID of one's own, claimed or proven, makes it no surer.
    expect(await claimed((await open({ ...theirs, userId: 'max' })).id)).toEqual(warned);
    expect(await claimed((await open(theirs, { token: await s.token('max') })).id)).toEqual(warned);
  });

  it('finds the other conversations by verified user, by device and by address, and says which', async () => {
    const found = async (id: string) => {
      const { claimed, items } = await part(id, 'conversations');
      return { claimed, items: items.map((item) => [item.id, item.foundBy]) };
    };
    const zoe = { token: await s.token('zoe', { email: 'zoe@example.com' }) };
    const [first, second] = [await open({}, zoe), await open({ subject: 'The second' }, zoe)];
    const verified = user('verified');
    const address = (proof: string) => ({ kind: 'address', proof });
    expect(await found(first.id)).toEqual({ claimed: [], items: [[second.id, [verified, address('vouched')]]] });
    expect((await part(first.id, 'conversations')).items[0]).toEqual({ id: second.id, number: 2, subject: 'The second', state: 'new', lastEntryAt: expect.any(String), foundBy: expect.any(Array) });

    // Somebody who claims the ID is not shown as its owner, on either side.
    const claims = await open({ userId: 'zoe' });
    expect((await found(claims.id)).items).toEqual([]);
    expect((await found(first.id)).items).toHaveLength(1);

    // An address they typed: found, and warned of where nothing surer found the same.
    const typed = await open({ email: 'ZOE@example.com' });
    expect(await found(typed.id)).toEqual({ claimed: ['address'], items: [[second.id, [address('claimed')]], [first.id, [address('claimed')]]] });
    expect(await found(first.id)).toEqual({ claimed: [], items: [[typed.id, [address('claimed')]], [second.id, [verified, address('vouched')]]] });

    const max = await open({ email: 'max@example.com' });
    const [again, silent, spam, merged] = [await open({ email: 'max@example.com' }, max.proof), await open({}, max.proof), await open({}, max.proof), await open({}, max.proof)];
    expect((await asAdmin(h, 'POST', `${s.base}/conversations/${spam.id}/spam`)).statusCode).toBeLessThan(300);
    expect((await asAdmin(h, 'POST', `${s.base}/conversations/${merged.id}/merge`, { into: silent.id })).statusCode).toBeLessThan(300);
    const device = { kind: 'device', proof: 'verified' };
    // Never itself, nor one that is in Filtered or was merged.
    expect(await found(max.id)).toEqual({ claimed: [], items: [[silent.id, [device]], [again.id, [device, address('claimed')]]] });
    expect(await found(merged.id)).toEqual({ claimed: [], items: [[again.id, [device]], [max.id, [device]]] });
  });

  it('does not join two strangers who claim nothing', async () => {
    const { submit } = await form();
    await crash('NobodyError', {});
    await submit({});
    const [one] = [await open(), await open()];
    for (const name of ['conversations', 'crashes', 'submissions']) expect(await part(one.id, name)).toEqual({ part: name, claimed: [], items: [] });
  });

  it('asks with the IDs of the requester, never of another participant', async () => {
    const { id } = await open();
    const other = { installationId: randomUUID(), userId: 'zoe', email: 'zoe@example.com' };
    await crash('ZoeError', { installationId: other.installationId, user: { id: 'zoe' } });
    await open({ email: other.email });
    await h.ctx.db.insert(supportParticipants).values({ ...other, id: 'prt_other', supportDatabaseId: s.databaseId, conversationId: id, isRequester: false, emailCertainty: 'claimed' });
    for (const name of ['conversations', 'crashes']) expect((await part(id, name)).items).toEqual([]);
  });

  it('refuses another part, and a conversation of another database', async () => {
    const { id } = await open();
    expect((await ana.call('GET', `/conversations/${id}/context/secrets`)).statusCode).toBe(400);
    expect(errorCode(await ana.call('GET', '/conversations/cnv_none/context/crashes'))).toBe('conversation_not_found');
    const elsewhere = await setupSupport(h);
    expect((await ana.call('GET', `/conversations/${(await elsewhere.openAs()).conversation.id}/context/crashes`)).statusCode).toBe(404);
  });

  it('gives a conversation of 100 others its parts within budget, among 50,000 reports and as many submissions', async () => {
    const { submit } = await form();
    const identity = { sessionId: randomUUID(), installationId: randomUUID() };
    const zoe = { token: await s.token('zoe', { email: 'zoe@example.com' }) };
    const { id } = await open(identity, zoe);
    await crash('ZoeError', { ...identity, user: { id: 'zoe' } });
    await submit({ ...identity, userId: 'zoe' });
    const copy = async (table: string, over: Record<string, string>, rows: number) => {
      const { rows: columns } = await h.ctx.db.execute<{ name: string }>(sql`select column_name as name from information_schema.columns where table_schema = current_schema() and table_name = ${table} and is_generated = 'NEVER' order by ordinal_position`);
      const names = columns.map(({ name }) => name);
      await h.ctx.db.execute(sql.raw(`insert into ${table} (${names.map((name) => `"${name}"`).join(', ')}) select ${names.map((name) => over[name] ?? `x."${name}"`).join(', ')} from (select * from ${table} limit 1) x, generate_series(1, ${rows}) i`));
    };
    // One row in fifty is theirs, and of the conversations a hundred.
    const theirs = (column: string, other: string) => `case when i % 50 = 0 then x.${column} else ${other} end`;
    const ofOthers = { user_id: theirs('user_id', `'u' || i`), installation_id: theirs('installation_id', 'gen_random_uuid()'), session_id: 'gen_random_uuid()' };
    await copy('crash_reports', { id: `'crp_x' || i`, event_id: 'gen_random_uuid()::text', ...ofOthers }, 50_000);
    await copy('submissions', { id: `'sub_x' || i`, submission_intent_id: `'x' || i`, ...ofOthers }, 50_000);
    await copy('support_conversations', { id: `'cnv_x' || i`, number: 'i + 10' }, 20_000);
    await copy('support_participants', { id: `'prt_x' || i`, conversation_id: `'cnv_x' || i`, user_id: `case when i <= 100 then x.user_id else 'u' || i end`, email: `case when i <= 100 then x.email else 'u' || i || '@example.com' end` }, 20_000);
    for (const table of ['crash_reports', 'submissions', 'support_conversations', 'support_participants']) await h.ctx.db.execute(sql.raw(`vacuum analyze ${table}`));

    // Every query the parts send, as PostgreSQL plans it.
    const asked: { text: string; values: unknown[] }[] = [];
    const pool = h.handle.pool;
    const real = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    Object.assign(pool, { query: (...args: unknown[]) => (asked.push({ text: (args[0] as { text: string }).text, values: args[1] as unknown[] }), real(...args)) });
    try {
      const database = { id: s.databaseId, projectId: s.projectId } as Parameters<typeof crashesPart>[2];
      for (const [read, size] of [[conversationsPart, 20], [crashesPart, 1], [submissionsPart, 20]] as const) {
        const from = performance.now();
        const { items } = await read(h.ctx, ana.principal, database, id);
        // Section 9.4 allows a second.
        expect(performance.now() - from, read.name).toBeLessThan(1_000);
        expect(items, read.name).toHaveLength(size);
      }
    } finally {
      Object.assign(pool, { query: real });
    }
    const large = asked.filter(({ text }) => /"(crash_reports|submissions|support_participants)"/.test(text));
    expect(large.length).toBeGreaterThanOrEqual(5);
    for (const { text, values } of large) {
      const { rows } = await pool.query(`explain (format json) ${text}`, values);
      expect(JSON.stringify(rows), text).not.toMatch(/"Node Type":"Seq Scan"[^{}]*"Relation Name":"(crash_reports|submissions|support_participants)"/);
    }
  });
});
