import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { and, eq, sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EventStore } from '../../src/db/clickhouse.js';
import { analyticsDatabaseMemberships, analyticsDatabases, configDatabaseMemberships, configReach, crashDatabaseMemberships, crashGroups, emailDatabaseMemberships, emailMessages, feedbackDatabaseMemberships, supportConversations, supportParticipants } from '../../src/db/schema.js';
import { querySlots } from '../../src/services/analytics-query.js';
import { flushConfigReach } from '../../src/services/config-delivery.js';
import { resetCrashRateLimits } from '../../src/services/crashes.js';
import { conversationsPart, crashesPart, submissionsPart, usagePart } from '../../src/services/support/context.js';
import { insertVolume, volumeInstallation } from '../setup/analytics-volume.js';
import { asAdmin, createDatabase, createIntent, errorCode, finalize, publish, saveDraft, withKey } from '../setup/api.js';
import { TEST_CLICKHOUSE_DATABASE } from '../setup/config.js';
import { createHarness, ids, referenceDefinition, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type Opened, type Proof, type SupportSetup } from '../setup/support.js';

/** What the context panel shows: Customer Support SU-100 to SU-103, SU-035. */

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
    expect((await read(ana)).map(({ items, claimed }) => [items.length, claimed])).toEqual([[20, ['user', 'installation', 'session']], [20, ['installation', 'session']]]);

    // And nothing at all to who reads neither.
    await h.ctx.db.delete(crashDatabaseMemberships);
    await h.ctx.db.delete(feedbackDatabaseMemberships);
    expect(await read(ben)).toEqual([{ part: 'crashes', claimed: [], items: [] }, { part: 'submissions', claimed: [], items: [], openedFrom: [] }]);
  });

  it('says which IDs are only claimed', async () => {
    const { submit } = await form();
    const identity = { sessionId: randomUUID(), installationId: randomUUID() };
    await crash('ZoeError', { ...identity, user: { id: 'zoe' } });
    await submit({ ...identity, userId: 'zoe' });
    const ways = async (id: string) => (await Promise.all(['crashes', 'submissions'].map((name) => part(id, name)))).map(({ claimed, items }) => [claimed, items.map(({ by }) => by)]);

    const claims = await open({ ...identity, userId: 'zoe' });
    const all = (proof: string) => [[said('session'), user(proof), said('installation')]];
    expect(await ways(claims.id)).toEqual([[['user', 'installation', 'session'], all('claimed')], [['user', 'installation', 'session'], all('claimed')]]);
    const proves = await open(identity, { token: await s.token('zoe') });
    expect(await ways(proves.id)).toEqual([[[], all('verified')], [[], all('verified')]]);
  });

  // SU-035: a session or an installation is only what the application said.
  describe('the warning of an installation or a session', () => {
    const headOf = async (id: string, by = ana) => Promise.all(['crashes', 'submissions'].map(async (name) => (await part(id, name, by.call)).claimed));

    it('is not above everybody without an account', async () => {
      const { submit } = await form();
      const mine = { installationId: randomUUID(), sessionId: randomUUID() };
      await crash('OwnError', mine);
      // A placeholder is nobody's.
      await crash('OwnError', { ...mine, user: { id: ' Anonymous' } });
      await submit(mine);
      const { id, proof } = await open(mine);
      // Nor is another conversation of theirs, whatever they claim there.
      await open({ ...mine, userId: 'zoe', email: 'zoe@example.com' }, proof);
      expect(await headOf(id)).toEqual([[], []]);
      expect((await part(id, 'crashes')).items[0]!.by).toEqual([said('session'), said('installation')]);
    });

    it('is of the ID, and the same in each part, though what names its owner is in one of them', async () => {
      const { submit } = await form();
      const installationId = randomUUID();
      await crash('ZoeError', { installationId, user: { id: 'zoe' } });
      await submit({ installationId }, 'I am Zoe, 06 12 34 56 78');
      expect(await headOf((await open({ installationId })).id)).toEqual([['installation'], ['installation']]);
      expect(await headOf((await open({ installationId, userId: 'zoe' })).id)).toEqual([['user', 'installation'], ['installation']]);
      // Its owner's own user ID, proven, answers for it. That of somebody else, claimed or proven, does not.
      expect(await headOf((await open({ installationId }, { token: await s.token('zoe') })).id)).toEqual([[], []]);
      expect(await headOf((await open({ installationId, userId: 'max' })).id)).toEqual([['installation'], ['installation']]);
      expect(await headOf((await open({ installationId }, { token: await s.token('max') })).id)).toEqual([['installation'], ['installation']]);

      // Who cannot read the crashes sees what they would without them.
      const [readable] = await h.ctx.db.execute<{ id: string }>(sql`select id from feedback_databases`).then(({ rows }) => rows);
      await h.ctx.db.insert(feedbackDatabaseMemberships).values({ feedbackDatabaseId: readable!.id, userId: ben.id, role: 'viewer' });
      const stranger = await open({ installationId });
      // Not in question here: the conversation that Zoe proved to be hers.
      await h.ctx.db.update(supportParticipants).set({ installationId: null }).where(eq(supportParticipants.userIdVerified, true));
      expect(await headOf(stranger.id, ben)).toEqual([[], []]);
      expect(await headOf(stranger.id)).toEqual([['installation'], ['installation']]);
    });

    it('does not depend on what the page shows', async () => {
      const { submit } = await form();
      const theirs = { installationId: randomUUID() };
      await submit({ ...theirs, userId: 'zoe' });
      for (let n = 0; n < 20; n += 1) await submit(theirs);
      const { id } = await open({ ...theirs, userId: 'zoe' });
      const { items, claimed } = await part(id, 'submissions');
      expect([items.length, items.some(({ by }) => by.some(({ kind }) => kind === 'user')), claimed]).toEqual([20, false, ['user', 'installation']]);
    });

    it('is of one session and not of the others', async () => {
      const { submit } = await form();
      const [own, hers] = [randomUUID(), randomUUID()];
      await crash('OwnError', { sessionId: own });
      await submit({ sessionId: hers, userId: 'zoe' });
      const { id, proof } = await open({ sessionId: own });
      await send(id, proof, { sessionId: hers });
      expect(await headOf(id)).toEqual([[], ['session']]);
    });

    it('is given by another conversation that proves whose it is', async () => {
      const [installationId, sessionId, other] = [randomUUID(), randomUUID(), randomUUID()];
      await crash('SilentError', { installationId });
      await crash('SilentError', { sessionId });
      const stranger = await open({ installationId, sessionId });
      expect((await part(stranger.id, 'crashes')).claimed).toEqual([]);
      const zoe = { token: await s.token('zoe', { email: 'zoe@example.com' }) };
      const hers = await open({ installationId, sessionId: other }, zoe);
      expect((await part(stranger.id, 'crashes')).claimed).toEqual(['installation']);
      await send(hers.id, zoe, { sessionId });
      await send(hers.id, zoe, { sessionId: other });
      expect((await part(stranger.id, 'crashes')).claimed).toEqual(['installation', 'session']);
      // Her own, with the address she has now, says nothing against her.
      const again = await open({ installationId, sessionId }, { token: await s.token('zoe', { email: 'new@example.com' }) });
      expect((await part(again.id, 'crashes')).claimed).toEqual([]);

      // An address the backend vouches for is somebody too.
      await h.ctx.db.update(supportParticipants).set({ userId: null, userIdVerified: false }).where(eq(supportParticipants.userId, 'zoe'));
      expect((await part(stranger.id, 'crashes')).claimed).toEqual(['installation', 'session']);
      await h.ctx.db.update(supportParticipants).set({ emailCertainty: 'claimed' }).where(eq(supportParticipants.emailCertainty, 'vouched'));
      expect((await part(stranger.id, 'crashes')).claimed).toEqual([]);
    });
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
    for (const name of ['conversations', 'crashes', 'submissions']) expect(await part(one.id, name)).toEqual({ part: name, claimed: [], items: [], ...(name === 'submissions' && { openedFrom: [] }) });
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

  const readAs = async <T>(id: string, name: string, by: Member = ana, query = ''): Promise<T> => {
    const answer = await by.call('GET', `/conversations/${id}/context/${name}${query}`);
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json() as T;
  };
  /** A database of another capability in the same project. */
  const another = async (kind: 'analytics' | 'email' | 'config', name: string): Promise<string> => {
    const answer = await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/${kind}-databases`, { name, ...(kind === 'analytics' ? { timezone: 'Pacific/Auckland' } : {}) });
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json().id;
  };

  describe('usage', () => {
    type Usage = { claimed: string[]; databases: { id: string; name: string; answer: string; profile: Record<string, unknown> | null; events: { name: string; at: string; screen: string | null }[]; by: Found[] }[] };
    const usage = (id: string, by = ana) => readAs<Usage>(id, 'usage', by);
    const none = (id: string, name: string, answer = 'ok') => ({ id, name, answer, profile: null, events: [], by: [] });
    /** Events of an application, `ago` milliseconds before now. */
    const track = async (databaseId: string, events: { name: string; ago?: number; installationId: string; userId?: string; params?: Record<string, string> }[]) => {
      const answer = await withKey(h.app, s.key, 'POST', `/v1/analytics-databases/${databaseId}/batch`, {
        sentAt: new Date().toISOString(),
        events: events.map(({ ago = 0, ...event }) => ({ eventId: randomUUID(), timestamp: new Date(Date.now() - ago).toISOString(), platform: 'web', app: { version: '1.4.0' }, sdk: { name: 'inlet-sdk', version: '0.6.0' }, ...event })),
      });
      expect(answer.statusCode, answer.body).toBe(200);
      expect(answer.json().rejected).toEqual([]);
    };
    /** While `work` runs, the event store takes connections and never answers, or refuses them. */
    const whileStoreIs = async (how: 'silent' | 'refusing', work: () => Promise<void>) => {
      const sockets: Socket[] = [];
      const server = createServer((socket) => void sockets.push(socket.on('error', () => undefined)));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = how === 'silent' ? (server.address() as { port: number }).port : 1;
      const store = new EventStore({ url: `http://inlet:inlet@127.0.0.1:${port}`, database: TEST_CLICKHOUSE_DATABASE, migrate: false, log: pino({ level: 'silent' }) });
      Object.defineProperty(store, 'readySinceStart', { value: true });
      const ready = h.ctx.eventStore;
      h.ctx.eventStore = store;
      try {
        await work();
      } finally {
        h.ctx.eventStore = ready;
        await store.close();
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
      }
    };

    it('shows the last 20 events before the message, not after it', async () => {
      const app = await another('analytics', 'App');
      const installationId = randomUUID();
      await track(app, Array.from({ length: 23 }, (_, n) => ({ name: `step_${n}`, ago: (30 - n) * 60_000, installationId })));
      await track(app, [{ name: 'of_somebody_else', ago: 1_000, installationId: randomUUID() }]);
      const { id, proof } = await open({ installationId: installationId.toUpperCase() });
      const names = async () => (await usage(id)).databases[0]!.events.map(({ name }) => name);
      const before = Array.from({ length: 20 }, (_, n) => `step_${22 - n}`);
      expect(await names()).toEqual(before);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await track(app, [{ name: 'after_it', installationId }]);
      expect(await names()).toEqual(before);
      expect((await usage(id)).databases[0]).toEqual({
        id: app, name: 'App', answer: 'ok', by: [said('installation')], events: expect.any(Array),
        profile: { installationId, userId: null, installations: 1, platform: 'web', platformVersion: null, appVersion: '1.4.0', country: null, firstSeen: expect.any(String), lastSeen: expect.any(String) },
      });
      // The latest message, and not the first.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await send(id, proof, {});
      expect((await names()).slice(0, 2)).toEqual(['after_it', 'step_22']);
    });

    it('finds the events of long ago too, when the last week has fewer', async () => {
      const app = await another('analytics', 'App');
      const installationId = randomUUID();
      const day = 86_400_000;
      await track(app, [{ name: 'latest', ago: 1_000, installationId }, { name: 'last_month', ago: 25 * day, installationId }]);
      const { id } = await open({ installationId });
      expect((await usage(id)).databases[0]!.events.map(({ name }) => name)).toEqual(['latest', 'last_month']);
      // A message from before all of them.
      await h.ctx.db.update(supportConversations).set({ lastPersonAt: new Date(Date.now() - 26 * day) });
      expect((await usage(id)).databases[0]).toMatchObject({ answer: 'ok', profile: { installationId }, events: [] });
    });

    it('names the screen of a screen_viewed, and gives no param of another event', async () => {
      const app = await another('analytics', 'App');
      const installationId = randomUUID();
      const [minute, day] = [60_000, 86_400_000];
      await track(app, [
        { name: 'screen_viewed', ago: 25 * day, installationId, params: { screen: 'Welcome' } },
        { name: 'screen_viewed', ago: 3 * minute, installationId, params: { screen: '</p> Pay "now" \u202e', card: 'visa' } },
        { name: 'recorded', ago: 2 * minute, installationId, params: { screen: 'Not a screen that was shown' } },
        { name: 'screen_viewed', ago: minute, installationId, params: { other: 'x' } },
      ]);
      const { id } = await open({ installationId });
      const answer = await usage(id);
      expect(answer.databases[0]!.events.map(({ name, screen }) => [name, screen])).toEqual([['screen_viewed', null], ['recorded', null], ['screen_viewed', '</p> Pay "now" \u202e'], ['screen_viewed', 'Welcome']]);
      expect(JSON.stringify(answer)).not.toMatch(/visa|Not a screen/);
    });

    it('says within 1.5 s that usage does not answer, and "no profile" when there is none', async () => {
      const app = await another('analytics', 'App');
      const site = await another('analytics', 'Site');
      const { id } = await open({ installationId: randomUUID(), userId: 'zoe' });
      for (const how of ['silent', 'refusing'] as const) {
        await whileStoreIs(how, async () => {
          const from = performance.now();
          expect(await usage(id)).toEqual({ part: 'usage', claimed: [], databases: [none(app, 'App', 'unavailable'), none(site, 'Site', 'unavailable')] });
          expect(performance.now() - from).toBeLessThan(1_500);
        });
      }
      expect(await usage(id)).toEqual({ part: 'usage', claimed: [], databases: [none(app, 'App'), none(site, 'Site')] });

      // Every slot taken by analytics pages: said at once, and not waited for.
      const releases = await Promise.all(Array.from({ length: h.ctx.env.limits.analyticsQuerySlots }, (_, n) => querySlots.acquire({ id: `user:${n}`, user: true }, 'query')));
      const from = performance.now();
      expect((await usage(id)).databases.map(({ answer }) => answer)).toEqual(['unavailable', 'unavailable']);
      expect(performance.now() - from).toBeLessThan(500);
      for (const release of releases) release();
    });

    it('leaves the other parts as they are while the store hangs', async () => {
      await another('analytics', 'App');
      const { submit } = await form();
      await Promise.all([another('email', 'Letters'), another('config', 'Flags')]);
      const installationId = randomUUID();
      const { id } = await open({ installationId });
      await crash('OwnError', { installationId });
      await submit({ installationId });
      const others = ['conversations', 'crashes', 'submissions', 'email', 'config'];
      // `config` says when it was computed.
      const all = () => Promise.all(others.map(async (name) => ({ ...(await part(id, name)), computedAt: null })));
      const usual = await all();
      expect(usual.map(({ items }) => items?.length)).toEqual([0, 1, 1, undefined, undefined]);
      await whileStoreIs('silent', async () => {
        let over = false;
        const asked = usage(id).finally(() => (over = true));
        try {
          // Its own reads of PostgreSQL are done, and it waits for the store alone.
          await expect.poll(() => [querySlots.inUse, h.handle.pool.totalCount - h.handle.pool.idleCount]).toEqual([0, 0]);
          expect(await all()).toEqual(usual);
          expect(over).toBe(false);
        } finally {
          // Also when it fails: the next test empties the tables, and would wait for what this one still reads.
          await asked;
        }
        expect((await asked).databases[0]!.answer).toBe('unavailable');
      });
    });

    // The answer after a second is only the half of it: what runs on in ClickHouse is paid by everybody else.
    it('ends in ClickHouse the query it gives up, and takes no slot for it', async () => {
      await another('analytics', 'App');
      const { id } = await open({ installationId: randomUUID() });
      const store = h.ctx.eventStore!;
      const real = store.query.bind(store);
      const marker = `slow_${randomUUID().replaceAll('-', '')}`;
      const running = async () => Number((await real<{ n: string }>(`SELECT count() AS n FROM system.processes WHERE position(query, {marker:String}) > 0 AND position(query, 'system.processes') = 0`, { marker }))[0]!.n);
      const limits: unknown[] = [];
      store.query = ((_sql, _params, settings, signal) => (limits.push(settings?.max_execution_time), real(`SELECT sum(sleepEachRow(0.5)) AS ${marker} FROM numbers(60) SETTINGS max_block_size = 1`, {}, { ...settings, max_execution_time: 60 }, signal))) as typeof store.query;
      try {
        const asked = usage(id);
        await expect.poll(running).toBe(1);
        expect(querySlots.inUse).toBe(0);
        expect((await asked).databases[0]!.answer).toBe('unavailable');
        await expect.poll(running, { timeout: 3_000 }).toBe(0);
      } finally {
        store.query = real;
      }
      // And by itself, if the closed connection were not seen.
      expect(limits).toEqual([1]);
    });

    it('shows one profile, the surest, and warns as the other parts do', async () => {
      const app = await another('analytics', 'App');
      const [hers, phone] = [randomUUID(), randomUUID()];
      await track(app, [{ name: 'by_zoe', ago: 9_000, installationId: hers, userId: 'zoe' }, { name: 'signed_out', ago: 8_000, installationId: hers }, { name: 'on_phone', ago: 7_000, installationId: phone, userId: 'zoe' }]);
      const seen = async (id: string) => {
        const { claimed, databases } = await usage(id);
        return [claimed, databases[0]!.by, databases[0]!.events.map(({ name }) => name)];
      };
      const token = await s.token('zoe');
      // Ruling B-R7: the profile itself says whose the installation is. The other parts do not ask the event store.
      const stranger = await open({ installationId: hers });
      expect(await seen(stranger.id)).toEqual([['installation'], [said('installation')], ['signed_out', 'by_zoe']]);
      await crash('SilentError', { installationId: hers });
      expect((await part(stranger.id, 'crashes')).claimed).toEqual([]);
      expect((await usage(stranger.id)).databases[0]!.profile).toMatchObject({ userId: 'zoe', installations: 1 });
      await crash('ZoeError', { installationId: hers, user: { id: 'zoe' } });
      expect(await seen(stranger.id)).toEqual([['installation'], [said('installation')], ['signed_out', 'by_zoe']]);

      expect(await seen((await open({ installationId: hers }, { token })).id)).toEqual([[], [user('verified')], ['on_phone', 'by_zoe']]);
      expect((await usage((await open({}, { token })).id)).databases[0]!.profile).toMatchObject({ installationId: phone, userId: 'zoe', installations: 2 });
      // The application they write from before the user ID they claim, which is asked for when the first is unknown here.
      expect(await seen((await open({ installationId: hers, userId: 'zoe' })).id)).toEqual([['installation'], [said('installation')], ['signed_out', 'by_zoe']]);
      expect(await seen((await open({ installationId: randomUUID(), userId: 'zoe' })).id)).toEqual([['user'], [user('claimed')], ['on_phone', 'by_zoe']]);
      expect(await seen((await open()).id)).toEqual([[], [], []]);

      // An installation that says nothing of anybody is not warned of; one with the proven ID neither, where the ID alone is unknown.
      const silent = randomUUID();
      await track(app, [{ name: 'silent', installationId: silent }]);
      expect((await seen((await open({ installationId: silent, userId: 'nobody' })).id))[0]).toEqual([]);
      expect((await seen((await open({ installationId: silent }, { token: await s.token('max') })).id))[0]).toEqual([]);
      // Max is unknown here, and what he writes from is Zoe's.
      expect(await seen((await open({ installationId: phone }, { token: await s.token('max') })).id)).toEqual([['installation'], [said('installation')], ['on_phone']]);
    });

    it('keeps what the store has answered when only the older events hang, and the warning with it', async () => {
      const app = await another('analytics', 'App');
      const installationId = randomUUID();
      await track(app, [{ name: 'latest', ago: 1_000, installationId, userId: 'zoe' }, { name: 'last_month', ago: 25 * 86_400_000, installationId }]);
      const { id } = await open({ installationId });
      const store = h.ctx.eventStore!;
      const real = store.query.bind(store);
      let asked = 0;
      store.query = ((sql, params, settings, signal) => ((asked += 1) === 1 ? real(sql, params, settings, signal) : real('SELECT sum(sleepEachRow(0.5)) FROM numbers(60) SETTINGS max_block_size = 1', {}, settings, signal))) as typeof store.query;
      try {
        const from = performance.now();
        expect(await usage(id)).toMatchObject({ claimed: ['installation'], databases: [{ answer: 'partial', profile: { installationId, userId: 'zoe' }, events: [{ name: 'latest' }], by: [said('installation')] }] });
        expect(performance.now() - from).toBeLessThan(1_500);
      } finally {
        store.query = real;
      }
      expect((await usage(id)).databases[0]).toMatchObject({ answer: 'ok', events: [{ name: 'latest' }, { name: 'last_month' }] });
    });

    it('takes an event from before the message for one, though the clock of the device is 50 seconds ahead', async () => {
      const app = await another('analytics', 'App');
      const installationId = randomUUID();
      await track(app, [{ name: 'ahead', ago: -50_000, installationId }]);
      const { id } = await open({ installationId });
      const names = async () => (await usage(id)).databases[0]!.events.map(({ name }) => name);
      expect(await names()).toEqual(['ahead']);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await track(app, [{ name: 'after_it', ago: -50_000, installationId }]);
      expect(await names()).toEqual(['ahead']);
    });

    it('takes such an event for one on the other side of midnight too', async () => {
      const app = await another('analytics', 'App');
      const installationId = randomUUID();
      await track(app, [{ name: 'ahead', installationId }]);
      const { id } = await open({ installationId });
      // The message was at 23:59:40 of the day before, and the event had arrived: what is stored is moved, not the clock.
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', dateStyle: 'short' }).format(new Date());
      const midnight = (await h.ctx.db.execute<{ at: string }>(sql`select extract(epoch from ${today}::timestamp at time zone 'Pacific/Auckland') * 1000 as at`)).rows[0]!.at;
      const [{ key }] = (await h.ctx.db.execute<{ key: number }>(sql`select key from analytics_databases where id = ${app}`)).rows as [{ key: number }];
      const at = (ms: number) => new Date(Number(midnight) + ms).toISOString().replace('T', ' ').replace('Z', '');
      await h.ctx.eventStore!.command(
        `INSERT INTO events_ingest (database_key, local_day, effective_time, received_time, event_id, event_name_id, installation_id, installation_kind, user_id, platform)
         SELECT database_key, {day:Date}, {effective:DateTime64(3, 'UTC')}, {received:DateTime64(3, 'UTC')}, generateUUIDv4(), event_name_id, installation_id, installation_kind, user_id, platform FROM events WHERE database_key = {key:UInt32} LIMIT 1`,
        { key, day: today, effective: at(10_000), received: at(-40_000) },
      );
      await h.ctx.db.update(supportConversations).set({ lastPersonAt: new Date(Number(midnight) - 20_000) });
      expect((await usage(id)).databases[0]!.events.map((event) => Date.parse(event.at) - Number(midnight))).toEqual([10_000]);
    });

    it('shows the profile it knows, whatever the claimed user ID beside it is carried by', async () => {
      const app = await another('analytics', 'App');
      const [{ key }] = (await h.ctx.db.select({ key: analyticsDatabases.key }).from(analyticsDatabases).where(eq(analyticsDatabases.id, app))) as [{ key: number }];
      const installationId = randomUUID();
      await track(app, [{ name: 'known', installationId }]);
      const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
      await insertVolume(h, { databaseKey: key, day, events: 40_000, installations: 40_000, userId: 'shared' });
      const known = await open({ installationId, userId: 'shared' });
      expect((await usage(known.id)).databases[0]).toMatchObject({ answer: 'ok', profile: { installationId, installations: 1 }, events: [{ name: 'known' }], by: [said('installation')] });
      // By the user ID alone: the 1,000 seen last, as its page counts them.
      const claims = await open({ userId: 'shared' });
      expect((await usage(claims.id)).databases[0]).toMatchObject({ answer: 'ok', profile: { userId: 'shared', installationId: volumeInstallation(0), installations: 1_000 }, by: [user('claimed')] });
    });

    it('says of a profile what its page in UX Analytics says', async () => {
      const app = await another('analytics', 'App');
      const [shared, phone] = [randomUUID(), randomUUID()];
      await track(app, [
        { name: 'one', ago: 9_000, installationId: shared, userId: 'max' },
        { name: 'two', ago: 8_000, installationId: shared, userId: 'zoe' },
        { name: 'three', ago: 7_000, installationId: phone, userId: 'zoe' },
        { name: 'four', ago: 6_000, installationId: shared },
      ]);
      const page = async (path: string) => {
        const answer = await asAdmin(h, 'GET', `/v1/analytics-databases/${app}/profiles/${path}`);
        expect(answer.statusCode, answer.body).toBe(200);
        return answer.json();
      };
      const events = async (path: string) => (await page(`${path}/events`)).events.map(({ name, time }: { name: string; time: string }) => ({ name, at: time }));
      const panel = async (id: string) => {
        const { profile, events } = (await usage(id)).databases[0]!;
        return { profile, events: events.map(({ name, at }) => ({ name, at })) };
      };

      const ofInstallation = await page(`installations/${shared}`);
      expect(ofInstallation.identity.map(({ userId }: { userId: string }) => userId)).toEqual(['zoe', 'max']);
      const { userId, firstSeen, lastSeen, latest } = ofInstallation.installation;
      const { platform, platformVersion, appVersion, country } = latest;
      expect(await panel((await open({ installationId: shared })).id)).toEqual({
        profile: { installationId: shared, userId, installations: 1, platform, platformVersion, appVersion, country, firstSeen, lastSeen },
        events: await events(`installations/${shared}`),
      });

      const ofUser = await page('users/zoe');
      expect(ofUser.identity).toHaveLength(2);
      const last = ofUser.identity[0];
      expect(await panel((await open({}, { token: await s.token('zoe') })).id)).toEqual({
        profile: {
          installationId: last.installationId, userId: 'zoe', installations: ofUser.user.installations, firstSeen: ofUser.user.firstSeen, lastSeen: ofUser.user.lastSeen,
          platform: last.platform, platformVersion: last.platformVersion, appVersion: last.appVersion, country: last.country,
        },
        events: await events('users/zoe'),
      });
    });

    it('answers 20 members who open a panel at once, with two databases 50 ms away', async () => {
      const apps = [await another('analytics', 'App'), await another('analytics', 'Site')];
      const members = await Promise.all(Array.from({ length: 20 }, (_, n) => addMember(h, s, `member${n}`, 'viewer', 'project')));
      const people = Array.from({ length: 20 }, () => randomUUID());
      for (const app of apps) await track(app, people.flatMap((installationId) => Array.from({ length: 2 }, (_, n) => ({ name: `step_${n}`, ago: 1_000 * (n + 1), installationId }))));
      const opened = await Promise.all(people.map((installationId) => open({ installationId })));
      const store = h.ctx.eventStore!;
      const real = store.query.bind(store);
      let asked = 0;
      store.query = (async (...args: Parameters<typeof real>) => {
        asked += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return real(...args);
      }) as typeof store.query;
      try {
        const database = { id: s.databaseId, projectId: s.projectId } as Parameters<typeof usagePart>[2];
        const answers = (await Promise.all(members.map(({ principal }, n) => usagePart(h.ctx, principal, database, opened[n]!.id, { gone: new AbortController().signal })))).flatMap(({ databases }) => databases);
        expect(answers.filter(({ answer }) => answer === 'unavailable')).toEqual([]);
        expect(answers.map(({ profile, events }) => [profile?.installationId, events.length])).toEqual(people.flatMap((installationId) => [[installationId, 2], [installationId, 2]]));
        expect(asked).toBeLessThanOrEqual(80);
      } finally {
        store.query = real;
      }
    });
  });

  describe('email', () => {
    type Email = { claimed: string[]; databases: { id: string; contact: { id: string } | null; messages: { id: string }[]; suppressed: boolean; by: Found[] }[] };
    const email = (id: string, by = ana) => readAs<Email>(id, 'email', by);
    const contact = async (databaseId: string, body: Record<string, unknown>): Promise<string> => {
      const answer = await asAdmin(h, 'POST', `/v1/email-databases/${databaseId}/contacts`, body);
      expect(answer.statusCode, answer.body).toBe(201);
      return answer.json().contact.id;
    };
    let sent = 0;
    /** As the queue writes it. */
    const letter = async (emailDatabaseId: string, contactId: string | null, address: string, subject: string | null) => {
      const id = `msg_context${(sent += 1)}`;
      await h.ctx.db.insert(emailMessages).values({ id, emailDatabaseId, contactId, address, addressNormalized: address.toLowerCase(), recipientDomain: 'example.com', sendingKind: 'transactional', stream: 'transactional', senderDomain: 'test.inlet', priority: 1, state: 'delivered', subject, createdAt: new Date(Date.now() - 1_000_000 + sent * 1_000) });
      return id;
    };
    const address = (proof: string) => ({ kind: 'address', proof });

    it('shows the contact by proven user ID and by address, its last messages and its suppression', async () => {
      const letters = await another('email', 'Letters');
      const hers = await contact(letters, { address: 'zoe@example.com', userId: 'zoe' });
      const old = await contact(letters, { address: 'old@example.com' });
      const messages = [];
      for (let n = 0; n < 6; n += 1) messages.unshift(await letter(letters, hers, 'zoe@example.com', n === 5 ? null : `Letter ${n}`));
      await letter(letters, old, 'old@example.com', 'To the old one');

      // Her user ID before the address she has with it, which is another contact.
      const proven = await open({}, { token: await s.token('zoe', { email: 'old@example.com' }) });
      const found = await email(proven.id);
      expect(found).toEqual({
        part: 'email', claimed: [],
        databases: [{ id: letters, name: 'Letters', contact: { id: hers, address: 'zoe@example.com' }, messages: messages.slice(0, 5).map((id, n) => ({ id, sendingKind: 'transactional', subject: n === 0 ? null : `Letter ${5 - n}`, state: 'delivered', storeContent: true, contentRemovedAt: null, at: expect.any(String) })), suppressed: false, by: [user('verified')] }],
      });
      // Of no other: an address the backend vouches for, one they typed, an ID they claim.
      const seen = async (id: string) => {
        const { claimed, databases } = await email(id);
        return [claimed, databases[0]!.contact?.id, databases[0]!.by];
      };
      expect(await seen((await open({}, { token: await s.token('max', { email: 'Old@example.com' }) })).id)).toEqual([[], old, [address('vouched')]]);
      expect(await seen((await open({ email: 'ZOE@example.com' })).id)).toEqual([['address'], hers, [address('claimed')]]);
      expect(await seen((await open({ userId: 'zoe' })).id)).toEqual([['user'], hers, [user('claimed')]]);
      expect(await seen((await open({ userId: 'zoe', email: 'old@example.com' })).id)).toEqual([['address'], old, [address('claimed')]]);
      expect(await seen((await open({ userId: 'zoe', email: 'zoe@example.com' })).id)).toEqual([['user', 'address'], hers, [address('claimed'), user('claimed')]]);
      expect(await seen((await open({ email: 'nobody@example.com' })).id)).toEqual([[], undefined, []]);
      expect(await seen((await open()).id)).toEqual([[], undefined, []]);

      expect((await asAdmin(h, 'POST', `/v1/email-databases/${letters}/suppressions`, { address: 'zoe@example.com' })).statusCode).toBeLessThan(300);
      expect((await email(proven.id)).databases[0]!.suppressed).toBe(true);
    });

    it('shows what was sent to an address that is no contact, and that it is suppressed', async () => {
      const letters = await another('email', 'Letters');
      const receipt = await letter(letters, null, 'max@example.com', 'Your receipt');
      const { id } = await open({ email: 'max@example.com' });
      expect(await email(id)).toMatchObject({ claimed: ['address'], databases: [{ contact: null, messages: [{ id: receipt }], suppressed: false, by: [address('claimed')] }] });
      expect((await asAdmin(h, 'POST', `/v1/email-databases/${letters}/suppressions`, { address: 'max@example.com' })).statusCode).toBeLessThan(300);
      expect((await email(id)).databases[0]!.suppressed).toBe(true);
    });
  });

  describe('what their app receives', () => {
    type Config = { claimed: string[]; country: string | null; computedAt: string; databases: { id: string; name: string; version: number; parameters: { key: string; value: unknown }[] }[] };
    const config = (id: string, query = '', by = ana) => readAs<Config>(id, 'config', by, query);
    const parameter = (key: string, conditional: object[], over: object = {}) => ({ key, type: 'boolean', default: false, conditional, ...over });
    const match = (id: string, attribute: string, value: unknown, operator = 'in') => ({ id: `cnd_${id}`, name: `Is ${id}`, kind: 'match', rules: [{ attribute, operator, value }] });
    const publishConfig = async (databaseId: string, template: object) => {
      const draft = await asAdmin(h, 'PUT', `/v1/config-databases/${databaseId}/draft`, { template });
      expect(draft.statusCode, draft.body).toBe(200);
      const published = await asAdmin(h, 'POST', `/v1/config-databases/${databaseId}/publish`, { revision: draft.json().revision });
      expect(published.statusCode, published.body).toBeLessThan(300);
    };
    const keys = ({ databases }: Config) => databases.map(({ parameters }) => parameters.map(({ key }) => key));

    it('previews the active version for what the conversation carries, and only what differs', async () => {
      const flags = await another('config', 'Flags');
      const installationId = randomUUID();
      const conditions = [
        match('ios', 'platform', ['ios']), match('recent', 'appVersion', '2.0.0', 'versionGte'), match('french', 'language', ['fr']),
        match('pro', 'attributes.plan', ['pro']), match('zoe', 'userId', ['zoe']), match('device', 'installationId', [installationId]), match('system', 'osVersion', '18.0', 'versionGte'),
      ];
      const parameters = conditions.map(({ id }) => parameter(id.slice(4), [{ condition: id, value: true }]));
      await publishConfig(flags, {
        conditions,
        parameters: [
          ...parameters,
          parameter('same', [{ condition: 'cnd_ios', value: { a: 1, b: [2] } }], { type: 'json', default: { b: [2], a: 1 } }),
          parameter('default_only', []),
        ],
      });
      // A draft is not what their app receives.
      const { revision } = (await asAdmin(h, 'GET', `/v1/config-databases/${flags}/draft`)).json();
      expect((await asAdmin(h, 'PUT', `/v1/config-databases/${flags}/draft`, { template: { conditions: [], parameters: [parameter('drafted', [])] }, expectedRevision: revision })).statusCode).toBeLessThan(300);

      const context = { platform: 'ios', os: { name: 'iOS', version: '18.2' }, app: { version: '2.1.0' }, locale: 'fr-CA' };
      const { id, proof } = await open({ context: { ...context, app: { version: '1.0.0' } }, attributes: { plan: 'pro' }, installationId, userId: 'zoe' });
      expect(keys(await config(id))).toEqual([['ios', 'french', 'pro', 'zoe', 'device', 'system']]);
      await send(id, proof, { context });
      const answer = await config(id);
      expect(keys(answer)).toEqual([['ios', 'recent', 'french', 'pro', 'zoe', 'device', 'system']]);
      expect(answer.databases[0]).toMatchObject({ id: flags, name: 'Flags', version: 1 });
      expect(answer.databases[0]!.parameters[0]).toEqual({ key: 'ios', value: true, defaultValue: false, condition: 'Is ios' });
      expect(Math.abs(Date.now() - Date.parse(answer.computedAt))).toBeLessThan(5_000);
      // SU-103: with the ID they claim it is another answer. A platform or an attribute is nobody's identity.
      expect(answer.claimed).toEqual(['user']);
      await crash('MaxError', { installationId, user: { id: 'max' } });
      expect((await config(id)).claimed).toEqual(['user', 'installation']);
      expect((await config((await open({ context, userId: 'max' })).id)).claimed).toEqual([]);
      expect((await config((await open({ context }, { token: await s.token('zoe') })).id)).claimed).toEqual([]);

      // RC-060: counted nowhere.
      await flushConfigReach(h.ctx.db);
      expect(await h.ctx.db.select().from(configReach)).toEqual([]);
    });

    it('says that no country was used, and uses the one given', async () => {
      const flags = await another('config', 'Flags');
      await publishConfig(flags, { conditions: [match('france', 'country', ['FR']), match('ios', 'platform', ['ios'])], parameters: [parameter('in_france', [{ condition: 'cnd_france', value: true }]), parameter('on_ios', [{ condition: 'cnd_ios', value: true }])] });
      const { id } = await open({ context: { platform: 'ios' } });
      // Whatever is stored as the context came from a client: nothing but what is asked of it is read.
      await h.ctx.db.update(supportConversations).set({ latestContext: { country: 'FR', deriveCountry: true, userId: 'zoe', platform: 'ios', os: 'x', app: [1], locale: { a: 1 }, sdk: 7 } });
      const without = await config(id);
      expect([without.country, keys(without)]).toEqual([null, [['on_ios']]]);
      const given = await config(id, '?country=fr');
      expect([given.country, keys(given)]).toEqual(['FR', [['in_france', 'on_ios']]]);
      expect((await config(id, '?country=DE')).databases[0]!.parameters).toHaveLength(1);
      expect((await ana.call('GET', `/conversations/${id}/context/config?country=France`)).statusCode).toBe(400);
    });

    it('contributes nothing for a config database never published', async () => {
      const [flags, silent] = [await another('config', 'Flags'), await another('config', 'Never')];
      await publishConfig(flags, { conditions: [], parameters: [parameter('one', [])] });
      expect((await asAdmin(h, 'PUT', `/v1/config-databases/${silent}/draft`, { template: { conditions: [], parameters: [parameter('two', [])] } })).statusCode).toBe(200);
      const { id } = await open();
      // Published, with nothing but defaults, is an answer.
      expect((await config(id)).databases).toEqual([{ id: flags, name: 'Flags', version: 1, parameters: [] }]);
    });
  });

  it('mentions no analytics, email or config database that the reader cannot read', async () => {
    const made = { usage: await another('analytics', 'App'), email: await another('email', 'Letters'), config: await another('config', 'Flags') };
    const draft = (await asAdmin(h, 'PUT', `/v1/config-databases/${made.config}/draft`, { template: { conditions: [], parameters: [] } })).json();
    expect((await asAdmin(h, 'POST', `/v1/config-databases/${made.config}/publish`, { revision: draft.revision })).statusCode).toBeLessThan(300);
    const elsewhere = await setupSupport(h);
    for (const kind of ['analytics', 'email', 'config']) await asAdmin(h, 'POST', `/v1/projects/${elsewhere.projectId}/${kind}-databases`, { name: 'Elsewhere', ...(kind === 'analytics' ? { timezone: 'UTC' } : {}) });
    const { id } = await open({ installationId: randomUUID(), userId: 'zoe', email: 'zoe@example.com' });
    const seen = async (by: Member) => Object.fromEntries(await Promise.all(Object.keys(made).map(async (name) => [name, (await readAs<{ databases: { id: string }[] }>(id, name, by)).databases.map((one) => one.id)])));
    expect(await seen(ana)).toEqual({ usage: [made.usage], email: [made.email], config: [made.config] });
    expect(await seen(ben)).toEqual({ usage: [], email: [], config: [] });
    // Each by its own membership.
    await h.ctx.db.insert(emailDatabaseMemberships).values({ emailDatabaseId: made.email, userId: ben.id, role: 'viewer' });
    expect(await seen(ben)).toEqual({ usage: [], email: [made.email], config: [] });
    await h.ctx.db.insert(analyticsDatabaseMemberships).values({ analyticsDatabaseId: made.usage, userId: ben.id, role: 'viewer' });
    await h.ctx.db.insert(configDatabaseMemberships).values({ configDatabaseId: made.config, userId: ben.id, role: 'viewer' });
    expect(await seen(ben)).toEqual(await seen(ana));
  });

  // A VACUUM FULL, a migration that waits for its lock, a stalled disk.
  describe('while a table hangs', () => {
    const PARTS = ['links', 'conversations', 'crashes', 'submissions', 'usage', 'email', 'config'];
    const read = (id: string, name: string) => ana.call('GET', `/conversations/${id}/${name === 'links' ? name : `context/${name}`}`);
    const whileLocked = async (table: string, work: () => Promise<void>) => {
      const client = await h.handle.pool.connect();
      try {
        await client.query('begin');
        await client.query(`lock table ${table} in access exclusive mode`);
        await work();
      } finally {
        await client.query('rollback');
        client.release();
      }
    };
    /** Connections that somebody else could have: idle ones, and those not opened yet. */
    const free = () => h.handle.pool.options.max - h.handle.pool.totalCount + h.handle.pool.idleCount;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it.each([
      ['crash_reports', ['crashes', 'submissions', 'usage', 'config']],
      ['submissions', ['crashes', 'submissions', 'usage', 'config']],
      ['email_messages', ['email']],
      ['config_databases', ['config']],
      ['crash_groups', ['links']],
    ])('leaves the rest of Inlet its connections, and the other parts their answers: %s', { timeout: 30_000 }, async (table, held) => {
      await form();
      const flags = await another('config', 'Flags');
      const draft = (await asAdmin(h, 'PUT', `/v1/config-databases/${flags}/draft`, { template: { conditions: [], parameters: [] } })).json();
      expect((await asAdmin(h, 'POST', `/v1/config-databases/${flags}/publish`, { revision: draft.revision })).statusCode).toBeLessThan(300);
      await Promise.all([another('analytics', 'App'), another('email', 'Letters')]);
      const opened = [];
      for (let n = 0; n < 3; n += 1) opened.push(await open({ installationId: randomUUID(), sessionId: randomUUID(), email: 'zoe@example.com' }));
      await whileLocked(table, async () => {
        const from = performance.now();
        const answered: Record<string, number[]> = {};
        const asked = Promise.all(
          opened.flatMap(({ id }) =>
            PARTS.map(async (name) => {
              const answer = await read(id, name);
              (answered[name] ??= []).push(answer.statusCode);
              return [name, answer.statusCode, answer.statusCode === 200 ? null : errorCode(answer)];
            }),
          ),
        );
        try {
          await expect.poll(free, { timeout: 1_500 }).toBeGreaterThanOrEqual(5);
          const projects = await Promise.race([asAdmin(h, 'GET', '/v1/projects').then(({ statusCode }) => statusCode), wait(1_000)]);
          expect(projects).toBe(200);
          // What does not read it is there at once.
          await expect.poll(() => answered, { timeout: 1_500 }).toEqual(Object.fromEntries(PARTS.filter((name) => !held.includes(name)).map((name) => [name, [200, 200, 200]])));
        } finally {
          await asked;
        }
        expect(await asked).toEqual(opened.flatMap(() => PARTS.map((name) => (held.includes(name) ? [name, 503, 'support_busy'] : [name, 200, null]))));
        expect(performance.now() - from).toBeLessThan(7_000);
      });
      // And nothing of it stays.
      await expect.poll(free, { timeout: 6_000 }).toBe(h.handle.pool.options.max);
      for (const name of PARTS) expect((await read(opened[0]!.id, name)).statusCode).toBe(200);
    });

    it('gives up the wait of a reader who has left', async () => {
      const [one, two] = [await open(), await open()];
      const database = { id: s.databaseId, projectId: s.projectId } as Parameters<typeof crashesPart>[2];
      await whileLocked('support_participants', async () => {
        const first = crashesPart(h.ctx, ana.principal, database, one.id).catch((error: Error) => error);
        await wait(100);
        const reader = new AbortController();
        const second = crashesPart(h.ctx, ana.principal, database, two.id, { gone: reader.signal }).catch((error: Error) => error);
        await wait(100);
        reader.abort();
        const from = performance.now();
        // Its own reason, and not an outage.
        expect(await second).toBe(reader.signal.reason);
        expect(performance.now() - from).toBeLessThan(100);
        void first;
      });
      // The one who stayed has the place and the answer; the next finds it free.
      expect(await crashesPart(h.ctx, ana.principal, database, two.id)).toEqual({ part: 'crashes', claimed: [], items: [] });
    });

    // Going fast through the inbox leaves panels behind: each `support_busy` would be a warning in the log, as in an outage.
    it('answers 499 to a reader whose connection closed, whether the part was read or waited', async () => {
      const { id } = await open();
      const answers: http.ServerResponse[] = [];
      const server = http.createServer((request, response) => {
        answers.push(response);
        h.app.routing(request, response);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      try {
        await whileLocked('support_participants', async () => {
          const reader = new AbortController();
          const asked = [0, 1].map(() => fetch(`http://127.0.0.1:${port}${s.base}/conversations/${id}/context/crashes`, { headers: { cookie: h.cookie }, signal: reader.signal }).catch((error: Error) => error.name));
          await wait(300);
          reader.abort();
          expect(await Promise.all(asked)).toEqual(['AbortError', 'AbortError']);
          await expect.poll(() => answers.map(({ statusCode }) => statusCode)).toEqual([499, 499]);
        });
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it('gives a conversation of 100 others its parts within budget, among 50,000 of each, though theirs are the oldest', async () => {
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
    // One row in fifty is theirs, and of the conversations a hundred: the oldest, which a walk from the latest meets last.
    const theirs = (column: string, other: string) => `case when i <= 1000 then x.${column} else ${other} end`;
    const at = `now() - (60000 - i) * interval '1 minute'`;
    const ofOthers = { user_id: theirs('user_id', `'u' || i`), installation_id: theirs('installation_id', 'gen_random_uuid()'), session_id: 'gen_random_uuid()' };
    await copy('crash_reports', { id: `'crp_x' || i`, event_id: 'gen_random_uuid()::text', received_at: at, ...ofOthers }, 50_000);
    await copy('submissions', { id: `'sub_x' || i`, submission_intent_id: `'x' || i`, created_at: at, ...ofOthers }, 50_000);
    await copy('support_conversations', { id: `'cnv_x' || i`, number: 'i + 10', last_entry_at: at }, 50_000);
    const own = (column: string, other: string) => `case when i <= 100 then x.${column} else ${other} end`;
    await copy(
      'support_participants',
      { id: `'prt_x' || i`, conversation_id: `'cnv_x' || i`, user_id: own('user_id', `'u' || i`), email: own('email', `'u' || i || '@example.com'`), installation_id: own('installation_id', 'gen_random_uuid()::text'), session_ids: 'array[gen_random_uuid()::text]' },
      50_000,
    );
    for (const table of ['crash_reports', 'submissions', 'support_conversations', 'support_participants']) await h.ctx.db.execute(sql.raw(`vacuum analyze ${table}`));

    // Every query the parts send, as PostgreSQL plans it.
    const asked: { text: string; values: unknown[] }[] = [];
    const pool = h.handle.pool;
    const real = pool.connect.bind(pool) as () => Promise<PoolClient>;
    // Each part asks on one connection.
    const taken: { client: PoolClient; query: PoolClient['query'] }[] = [];
    const connect = async () => {
      const client = await real();
      const query = client.query;
      taken.push({ client, query });
      const heard = (...args: unknown[]) => {
        if (typeof args[0] === 'object') asked.push({ text: (args[0] as { text: string }).text, values: args[1] as unknown[] });
        return (query as (...args: unknown[]) => unknown).apply(client, args);
      };
      return Object.assign(client, { query: heard });
    };
    Object.assign(pool, { connect });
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
      Object.assign(pool, { connect: real });
      for (const { client, query } of taken.toReversed()) Object.assign(client, { query });
    }
    const large = asked.filter(({ text }) => /"(crash_reports|submissions|support_participants)"/.test(text));
    expect(large.length).toBeGreaterThanOrEqual(5);
    for (const { text, values } of large) {
      const { rows } = await pool.query(`explain (analyze, format json) ${text}`, values);
      type Node = { 'Node Type': string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Relation Name'?: string; Plans?: Node[] };
      const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
      const scans = nodes(rows[0]['QUERY PLAN'][0].Plan).filter((node) => node['Relation Name']);
      expect(scans.map((node) => node['Node Type']), text).not.toContain('Seq Scan');
      // What was read and thrown away counts: a walk of an index from the latest one is no sequential scan, and reads as much.
      const read = scans.reduce((sum, node) => sum + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'], 0);
      expect(read, text).toBeLessThanOrEqual(2_100);
    }
  });
});
