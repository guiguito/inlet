import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { supportConversations, supportCrashLinks, supportDevices, supportEntries, supportParticipants, supportTags } from '../../src/db/schema.js';
import type { Owner } from '../../src/services/support/live.js';
import { appendActivity, appendEntry, applyCause, lockConversation, lockForMerge, releaseEntry } from '../../src/services/support/timeline.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { countQueries, everyClientAnswer, message, setupSupport, type SupportSetup } from '../setup/support.js';

/**
 * What an application may do with a public key (Customer Support 6.3, 7.1, 9.1, 9.2 and the Access
 * criteria of section 12): nobody reads, writes to or learns of a conversation that is not theirs.
 */

const DAY = 86_400_000;
const POLLS = { shownSeconds: 5, foregroundSeconds: 60 };
const NOT_MODIFIED = { notModified: true, polls: POLLS };

describe('the client routes of a support database', () => {
  let h: Harness;
  let s: SupportSetup;
  let client: SupportSetup['client'];

  beforeAll(async () => {
    h = await createHarness({ INLET_SUPPORT_ENTRIES_MAX: '100' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    client = s.client;
  });

  const read = (id: string, proof: { secret?: string; token?: string }, cursor?: string) => client('GET', `/conversations/${id}${cursor === undefined ? '' : `?cursor=${cursor}`}`, undefined, proof);
  const list = async (proof: { secret?: string; token?: string }) => (await client('GET', '/conversations', undefined, proof)).json();
  const rows = () => h.ctx.db.select().from(supportEntries);
  const device = async (): Promise<Owner> => ({ databaseId: s.databaseId, kind: 'device', id: (await h.ctx.db.select().from(supportDevices).orderBy(supportDevices.createdAt))[0]!.id });
  const user = (id: string): Owner => ({ databaseId: s.databaseId, kind: 'user', id });
  const limit = 100;
  const ada = { kind: 'user', id: 'usr_ada' } as const;
  /** A reply the person can see. */
  const reply = (id: string, owner: Owner, text: string) =>
    s.asTeam(id, owner, async (tx, conversation) => {
      const entry = await appendEntry(tx, conversation, { kind: 'reply', author: ada, authorName: 'Ada', text, markdown: `**${text}**`, leavesAt: new Date(Date.now() - 1), limit });
      await releaseEntry(tx, conversation, entry.id, new Date());
      await applyCause(tx, conversation, 'reply', ada);
    });
  const solve = (id: string, owner: Owner) => s.asTeam(id, owner, (tx, conversation) => applyCause(tx, conversation, 'set_solved', ada));
  /** A second database of the same project, with its own conversations. */
  const elsewhere = async () => {
    const id = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Other' })).json().id as string;
    return (method: 'GET' | 'POST', path: string, body: unknown, headers: Record<string, string>) => withKey(h.app, s.key, method, `/v1/support-databases/${id}/client${path}`, body, headers);
  };

  describe('opening', () => {
    it('opens with the key alone, returns the secret once and stores a hash (SU-031)', async () => {
      const body = message('It closes when I press Pay.');
      const opened = await client('POST', '/conversations', body);
      expect(opened.statusCode, opened.body).toBe(201);
      const { participantSecret: secret, conversation, entry } = opened.json();
      expect(secret).toMatch(/^isp_[\w-]{43}$/);
      expect(conversation).toMatchObject({ number: 1, state: 'open', writable: true, subject: 'It closes when I press Pay.', unread: 0, continues: null });
      expect(entry).toMatchObject({ position: 1, kind: 'message', text: body.text, markdown: null, author: null, messageId: body.messageId, attachments: [] });
      expect(JSON.stringify(await h.ctx.db.select().from(supportDevices))).not.toContain(secret);
      const second = await client('POST', '/conversations', message('Another'), { secret });
      expect(second.json().participantSecret).toBeNull();
      expect((await list({ secret })).conversations.map((one: { number: number }) => one.number)).toEqual([2, 1]);
    });

    it('stores what section 9 names, and marks it claimed (SU-035, SU-036)', async () => {
      const context = { platform: 'ios', os: { name: 'iOS', version: '19' }, app: { version: '2.1', build: '7', id: 'a' }, runtime: { name: 'react-native', version: '0.80' }, locale: 'fr-ca', sdk: { name: 'inlet-sdk', version: '0.6.0' } };
      const ids = { sessionId: randomUUID(), installationId: randomUUID().toUpperCase() };
      await s.openAs({}, message('Hello', { ...ids, subject: '  Paying\ntwice ', email: 'Ada@Example.com', name: ' Ada\n', userId: 'u-1', attributes: { plan: 'pro', seats: 3 }, context }));
      const [conversation] = await h.ctx.db.select().from(supportConversations);
      expect(conversation).toMatchObject({ source: 'app', subject: 'Paying twice', language: 'fr-CA', firstContext: context, latestContext: context, appVersion: '2.1', attributes: { plan: 'pro', seats: 3 }, awaitingSince: expect.any(Date) });
      const [participant] = await h.ctx.db.select().from(supportParticipants);
      expect(participant).toMatchObject({ isRequester: true, userId: 'u-1', userIdVerified: false, email: 'Ada@example.com', emailCertainty: 'claimed', name: 'Ada', sessionId: ids.sessionId, installationId: ids.installationId.toLowerCase() });
    });

    it('takes the ID, the address and the name of a token, and drops those of the body', async () => {
      const token = await s.token('u-1', { email: 'ada@example.com', name: 'Ada' });
      const opened = await s.openAs({ token }, message('Hello', { userId: 'u-2', email: 'eve@example.com', name: 'Eve' }));
      expect(opened.participantSecret).toBeNull();
      expect((await h.ctx.db.select().from(supportParticipants))[0]).toMatchObject({ userId: 'u-1', userIdVerified: true, email: 'ada@example.com', emailCertainty: 'vouched', name: 'Ada', deviceId: null });
      expect(await h.ctx.db.$count(supportDevices)).toBe(0);
    });

    it('drops a user ID that stands for nobody (AN-016)', async () => {
      await s.openAs({}, message('Hello', { userId: 'undefined' }));
      expect((await h.ctx.db.select().from(supportParticipants))[0]!.userId).toBeNull();
    });

    it('refuses a field it does not know, naming it, and stores nothing (section 9.1)', async () => {
      const refused = async (body: unknown, path: string) => {
        const answer = await client('POST', '/conversations', body);
        expect([answer.statusCode, errorCode(answer), answer.json().error.details[0].path]).toEqual([400, 'unknown_field', path]);
      };
      await refused(message('Hello', { page: 'https://example.com/a' }), 'page');
      await refused(message('Hello', { attachments: [] }), 'attachments');
      await refused(message('Hello', { context: { country: 'FR' } }), 'context.country');
      await refused(message('Hello', { context: { os: { name: 'iOS', arch: 'arm64' } } }), 'context.os.arch');
      const { conversation, participantSecret } = await s.openAs();
      const send = await client('POST', `/conversations/${conversation.id}/messages`, message('Hi', { subject: 'On opening only' }), { secret: participantSecret! });
      expect(errorCode(send)).toBe('unknown_field');
      expect(await rows()).toHaveLength(1);
    });

    it('refuses what is out of its bounds', async () => {
      const many = Object.fromEntries(Array.from({ length: 21 }, (_, n) => [`k${n}`, n]));
      const bad = [
        { messageId: 'one' }, { text: '' }, { text: ' \n ' }, { text: 'x'.repeat(10_001) }, { subject: 'x'.repeat(201) }, { email: 'nobody' }, { email: `${'a'.repeat(250)}@b.co` },
        { name: 'x'.repeat(101) }, { userId: 'x'.repeat(129) }, { sessionId: 'x' }, { attributes: many }, { attributes: { '1a': 1 } }, { attributes: { a: { b: 1 } } }, { attributes: { a: 'x'.repeat(257) } },
        { context: { platform: 'amiga' } }, { context: { app: { version: 'x'.repeat(65) } } }, { context: { locale: 'not a locale' } },
      ];
      for (const over of bad) expect(errorCode(await client('POST', '/conversations', message('Hello', over))), JSON.stringify(over).slice(0, 80)).toBe('validation_failed');
      expect(await rows()).toEqual([]);
      expect((await client('POST', '/conversations', message('x'.repeat(10_000)))).statusCode).toBe(201);
    });
  });

  describe('a message sent again', () => {
    it('stores a first message once when its answer was lost, and gives a secret that works (Review Focus 1)', async () => {
      const body = message('Hello');
      const first = (await client('POST', '/conversations', body)).json();
      const again = (await client('POST', '/conversations', body)).json();
      expect(again).toMatchObject({ conversation: { id: first.conversation.id }, entry: { id: first.entry.id } });
      expect((await list({ secret: again.participantSecret })).conversations).toHaveLength(1);
      // The secret that was lost is of no more use.
      expect(errorCode(await client('GET', '/conversations', undefined, { secret: first.participantSecret }))).toBe('participant_invalid');
      // Once the secret has been used, the same body from a stranger opens nothing of it.
      const stranger = (await client('POST', '/conversations', body)).json();
      expect(stranger.conversation.id).not.toBe(again.conversation.id);
      expect((await list({ secret: stranger.participantSecret })).conversations).toHaveLength(1);
    });

    it('and once when both arrive together', async () => {
      const body = message('Hello');
      const answers = (await Promise.all(Array.from({ length: 5 }, () => client('POST', '/conversations', body)))).map((answer) => answer.json());
      expect(new Set(answers.map((answer) => answer.conversation.id)).size).toBe(1);
      expect(await h.ctx.db.$count(supportConversations)).toBe(1);
      const working = await Promise.all(answers.map(async ({ participantSecret }) => (await client('GET', '/conversations', undefined, { secret: participantSecret })).statusCode));
      expect(working.sort()).toEqual([200, 401, 401, 401, 401]);
    });

    it('tells a stranger nothing of a message ID that is in use', async () => {
      const body = message('Hello');
      const mine = await s.openAs({}, body);
      const other = await client('POST', '/conversations', { ...body, text: 'Else' });
      expect(other.statusCode).toBe(201);
      expect(other.json().conversation.id).not.toBe(mine.conversation.id);
    });

    it('stores once a first message whose answer was lost, sent again after signing in', async () => {
      const body = message('Hello');
      const first = await s.openAs({}, body);
      const token = await s.token('u-1');
      const again = await s.openAs({ token }, body);
      expect(again).toMatchObject({ conversation: { id: first.conversation.id }, entry: { id: first.entry.id }, participantSecret: null });
      expect((await list({ token })).conversations).toHaveLength(1);
      expect(errorCode(await client('GET', '/conversations', undefined, { secret: first.participantSecret! }))).toBe('participant_invalid');
    });

    // Two tabs: the second stored its secret while the first waited for its answer, and the retry finds it.
    it('stores once a first message whose answer was lost, sent again with the secret of another device', async () => {
      const body = message('Hello');
      const lost = await s.openAs({}, body);
      const { participantSecret } = await s.openAs({}, message('From the other tab'));
      const secret = participantSecret!;
      const again = await s.openAs({ secret }, body);
      expect(again).toMatchObject({ conversation: { id: lost.conversation.id }, entry: { id: lost.entry.id, messageId: body.messageId }, participantSecret: null });
      expect((await list({ secret })).conversations).toHaveLength(2);
      expect(await rows()).toHaveLength(2);
      expect(await s.openAs({ secret }, body)).toEqual(again);
      const token = await s.token('u-1');
      for (const proof of [{ secret: lost.participantSecret! }, { secret: lost.participantSecret!, token }]) expect(errorCode(await client('GET', '/conversations', undefined, proof))).toBe('participant_invalid');
      // Under a used secret, or with other content, the same ID takes nothing from anybody.
      const [used, unused] = [message('Used'), message('Unused')];
      await list({ secret: (await s.openAs({}, used)).participantSecret! });
      await s.openAs({}, unused);
      await s.openAs({ secret }, used);
      await s.openAs({ secret }, { ...unused, text: 'Else' });
      expect(await h.ctx.db.$count(supportConversations)).toBe(6);
      expect((await list({ secret, token })).conversations).toHaveLength(4);
    });

    it('finds a message sent to a conversation that was merged since, under either ID', async () => {
      const token = await s.token('a');
      const [first, second] = [await s.openAs({ token }), await s.openAs({ token })];
      const body = message('Once');
      const sent = (await client('POST', `/conversations/${first.conversation.id}/messages`, body, { token })).json();
      await h.ctx.db.update(supportConversations).set({ mergedInto: second.conversation.id }).where(eq(supportConversations.id, first.conversation.id));
      for (const { conversation } of [first, second]) {
        const again = await client('POST', `/conversations/${conversation.id}/messages`, body, { token });
        expect(again.json()).toMatchObject({ entry: { id: sent.entry.id }, conversation: { id: second.conversation.id }, continues: null });
      }
      expect(await rows()).toHaveLength(3);
    });

    it('stores once a message repeated after signing in (Review Focus 4)', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const path = `/conversations/${conversation.id}/messages`;
      const body = message('Still there?');
      const first = (await client('POST', path, body, { secret })).json();
      const again = await client('POST', path, body, { secret, token: await s.token('u-1') });
      expect(again.statusCode, again.body).toBe(201);
      expect(again.json().entry.id).toBe(first.entry.id);
      expect(await rows()).toHaveLength(2);
    });

    it('answers a repeated messageId with the first result, and other content with message_id_reused (SU-037)', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const path = `/conversations/${conversation.id}/messages`;
      const body = message('Still there?');
      const [first, together] = await Promise.all([client('POST', path, body, { secret }), client('POST', path, body, { secret })]);
      const later = await client('POST', path, { ...body, messageId: body.messageId.toUpperCase(), sessionId: randomUUID() }, { secret });
      for (const answer of [first!, together!, later]) expect(answer.json()).toEqual(first!.json());
      expect(errorCode(await client('POST', path, { ...body, text: 'Hello?' }, { secret }))).toBe('message_id_reused');
      expect(errorCode(await client('POST', '/conversations', body, { secret }))).toBe('message_id_reused');
      const opening = message('New');
      const opened = await Promise.all([s.openAs({ secret }, opening), s.openAs({ secret }, opening)]);
      expect(opened[0]).toEqual(opened[1]);
      expect(await rows()).toHaveLength(3);
    });
  });

  describe('who may read (section 12, Access)', () => {
    it('shows a claimed user ID nothing', async () => {
      const theirs = await s.openAs({ token: await s.token('u-1') }, message('Private'));
      const mine = await s.openAs({}, message('Hello', { userId: 'u-1' }));
      const secret = mine.participantSecret!;
      expect((await list({ secret })).conversations.map((one: { id: string }) => one.id)).toEqual([mine.conversation.id]);
      expect(errorCode(await read(theirs.conversation.id, { secret }))).toBe('conversation_not_found');
      // And the other way: what somebody claimed is not shown to the one they named.
      expect((await list({ token: await s.token('u-1') })).conversations.map((one: { id: string }) => one.id)).toEqual([theirs.conversation.id]);
    });

    it('shows the key alone an empty list, and finds it no conversation (SU-030)', async () => {
      const { conversation } = await s.openAs();
      const { cursor, ...empty } = await list({});
      expect(empty).toEqual({ polls: POLLS, canWrite: true, unread: 0, conversations: [] });
      expect((await client('GET', `/conversations?cursor=${cursor}`)).json()).toEqual(NOT_MODIFIED);
      expect(errorCode(await read(conversation.id, {}))).toBe('conversation_not_found');
      expect(errorCode(await client('POST', `/conversations/${conversation.id}/messages`, message()))).toBe('conversation_not_found');
      expect(errorCode(await client('POST', `/conversations/${conversation.id}/read`, { position: 1 }))).toBe('conversation_not_found');
    });

    it('keeps A and B apart, and refuses altered, expired and foreign tokens', async () => {
      const [a, b] = [await s.token('a'), await s.token('b')];
      const { conversation } = await s.openAs({ token: a });
      expect((await list({ token: b })).conversations).toEqual([]);
      expect(errorCode(await read(conversation.id, { token: b }))).toBe('conversation_not_found');
      const refused = async (token: string) => expect(errorCode(await client('GET', '/conversations', undefined, { token }))).toBe('user_token_invalid');
      await refused(`${a.slice(0, -4)}AAAA`);
      await refused('');
      const abroad = await setupSupport(h);
      await refused(await abroad.token('a'));
      h.ctx.now = () => Date.now() + 3_601_000;
      await refused(a);
    });

    it('refuses a stranger exactly as it refuses what does not exist, on every route', async () => {
      const { conversation: theirs } = await s.openAs({ token: await s.token('a') });
      const { participantSecret } = await s.openAs();
      const proofs = [{}, { secret: participantSecret! }, { token: await s.token('b') }];
      const answer = async (method: 'GET' | 'POST', path: string, body: unknown, proof: object) => {
        const { statusCode, headers, body: text } = await client(method, path, body, proof);
        const { date: _date, ...rest } = headers;
        return { statusCode, headers: rest, text };
      };
      for (const proof of proofs) {
        for (const [method, end, body] of [['GET', '', undefined], ['GET', '?cursor=0.1.abc', undefined], ['POST', '/messages', message()], ['POST', '/read', { position: 1 }]] as const) {
          const foreign = await answer(method, `/conversations/${theirs.id}${end}`, body, proof);
          expect(foreign).toMatchObject({ statusCode: 404, headers: { 'cache-control': 'no-store' } });
          expect(JSON.parse(foreign.text).error.code).toBe('conversation_not_found');
          for (const nothing of ['cnv_0123456789ab', 'cnv_', 'x', 'c'.repeat(3_000)]) expect(await answer(method, `/conversations/${nothing}${end}`, body, proof)).toEqual(foreign);
        }
      }
      expect(await rows()).toHaveLength(2);
    });

    it('neither locks nor waits for a conversation it does not show', async () => {
      const { conversation: theirs } = await s.openAs({ token: await s.token('a') });
      const { participantSecret } = await s.openAs();
      await h.ctx.db.transaction(async (tx) => {
        await lockConversation(tx, s.databaseId, theirs.id);
        for (const [end, body] of [['/messages', message()], ['/read', { position: 1 }]] as const) {
          const answer = await Promise.race([client('POST', `/conversations/${theirs.id}${end}`, body, { secret: participantSecret! }), setTimeout(3_000, null)]);
          expect(answer && errorCode(answer)).toBe('conversation_not_found');
        }
      });
    });

    it('keeps the databases of a project apart, though a token serves in both', async () => {
      const other = await elsewhere();
      const { conversation, participantSecret } = await s.openAs();
      const token = await s.token('a');
      const { conversation: signed } = await s.openAs({ token });
      expect(errorCode(await other('GET', '/conversations', undefined, { 'inlet-participant': participantSecret! }))).toBe('participant_invalid');
      expect((await other('GET', '/conversations', undefined, { 'inlet-user-token': token })).json().conversations).toEqual([]);
      for (const id of [conversation.id, signed.id]) expect(errorCode(await other('GET', `/conversations/${id}`, undefined, { 'inlet-user-token': token }))).toBe('conversation_not_found');
    });

    it('answers an unknown database and a foreign one alike, and refuses a key that is not one', async () => {
      const { secret: foreign } = await createCredential(h, await createProject(h, 'Else'), 'publishable');
      const ask = (key: string, id: string) => withKey(h.app, key, 'GET', `/v1/support-databases/${id}/client/conversations`);
      const [one, two] = [await ask(foreign, s.databaseId), await ask(foreign, 'sup_none')];
      expect([one.statusCode, errorCode(one)]).toEqual([403, 'support_database_inaccessible']);
      expect(two.body).toBe(one.body);
      expect(errorCode(await ask('ipk_none', s.databaseId))).toBe('invalid_api_key');
      expect(errorCode(await h.app.inject({ method: 'GET', url: `${s.base}/client/conversations`, headers: { cookie: h.cookie } }))).toBe('unauthenticated');
    });

    it('refuses a secret nobody was given', async () => {
      for (const secret of ['', 'isp_', `isp_${'a'.repeat(43)}`, 'a, b']) expect(errorCode(await client('GET', '/conversations', undefined, { secret }))).toBe('participant_invalid');
      expect(errorCode(await client('POST', '/conversations', message(), { secret: `isp_${'a'.repeat(43)}`, token: await s.token('a') }))).toBe('participant_invalid');
      expect(await rows()).toEqual([]);
    });

    it('refuses a request without a token when they are required, and stores nothing (SU-034)', async () => {
      const { participantSecret } = await s.openAs();
      await asAdmin(h, 'PATCH', s.base, { userTokensRequired: true });
      const before = await h.ctx.db.execute(sql`select (select count(*) from support_devices) d, (select count(*) from support_conversations) c, (select count(*) from support_participants) p, (select count(*) from support_entries) e, (select next_number from support_databases) n`);
      for (const proof of [{}, { secret: participantSecret! }]) {
        for (const answer of [await client('POST', '/conversations', message(), proof), await client('GET', '/conversations', undefined, proof)]) expect([answer.statusCode, errorCode(answer)]).toEqual([401, 'user_token_required']);
      }
      expect((await h.ctx.db.execute(sql`select (select count(*) from support_devices) d, (select count(*) from support_conversations) c, (select count(*) from support_participants) p, (select count(*) from support_entries) e, (select next_number from support_databases) n`)).rows).toEqual(before.rows);
      const token = await s.token('u-1');
      expect((await list({ secret: participantSecret!, token })).conversations).toHaveLength(1);
    });

    it('answers as unknown at once after the deletion of the database, and of its project', async () => {
      const inside = await setupSupport(h);
      for (const [setup, remove] of [[s, () => asAdmin(h, 'DELETE', s.base, { confirm: 'Support' })], [inside, () => asAdmin(h, 'DELETE', `/v1/projects/${inside.projectId}`)]] as const) {
        const { conversation, participantSecret } = await setup.openAs();
        const proof = { secret: participantSecret! };
        const { cursor } = (await setup.client('GET', `/conversations/${conversation.id}`, undefined, proof)).json();
        expect((await remove()).statusCode).toBe(200);
        expect(errorCode(await setup.client('GET', `/conversations/${conversation.id}?cursor=${cursor}`, undefined, proof))).toBe('support_database_inaccessible');
      }
    });
  });

  describe('signing in (SU-033)', () => {
    it('hands a device’s conversations to the user, and ends the secret', async () => {
      const { conversation, participantSecret } = await s.openAs({}, message('Hello', { userId: 'someone' }));
      const secret = participantSecret!;
      const token = await s.token('u-1');
      await list({ secret });
      await list({ token });
      expect((await list({ secret, token })).conversations.map((one: { id: string }) => one.id)).toEqual([conversation.id]);
      // From another device, by the token alone.
      expect((await read(conversation.id, { token })).json().entries).toHaveLength(1);
      expect((await h.ctx.db.select().from(supportParticipants))[0]).toMatchObject({ userId: 'u-1', userIdVerified: true, deviceId: null });
      for (const answer of [await client('GET', '/conversations', undefined, { secret }), await read(conversation.id, { secret }), await client('POST', '/conversations', message(), { secret })]) {
        expect([answer.statusCode, errorCode(answer)]).toEqual([401, 'participant_invalid']);
      }
      // The same user again: a retry whose answer was lost. Another: the device was claimed once.
      expect((await client('GET', '/conversations', undefined, { secret, token })).statusCode).toBe(200);
      expect(errorCode(await client('GET', '/conversations', undefined, { secret, token: await s.token('u-2') }))).toBe('participant_invalid');
    });

    it('gives it to one of two who claim it at once', async () => {
      const { participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const tokens = [await s.token('a'), await s.token('b')];
      const claims = await Promise.all(tokens.map((token) => client('GET', '/conversations', undefined, { secret, token })));
      expect(claims.map(({ statusCode }) => statusCode).sort()).toEqual([200, 401]);
      const lists = await Promise.all(tokens.map((token) => list({ token })));
      expect(lists.map(({ conversations }) => conversations.length).sort()).toEqual([0, 1]);
    });

    it('leaves nothing with the device when it writes as it is claimed', async () => {
      const { participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const token = await s.token('u-1');
      const [sent] = await Promise.all([client('POST', '/conversations', message('Now'), { secret }), client('GET', '/conversations', undefined, { secret, token })]);
      expect((await list({ token })).conversations).toHaveLength(sent!.statusCode === 201 ? 2 : 1);
      expect(await h.ctx.db.$count(supportParticipants, sql`device_id is not null`)).toBe(0);
    });

    it('waits for what the device is sending or marking, and hands it over', async () => {
      for (const [n, [end, body, answered]] of ([['/messages', message('On its way'), 201], ['/read', { position: 1 }, 204]] as const).entries()) {
        const { conversation, participantSecret } = await s.openAs();
        const secret = participantSecret!;
        const token = await s.token(`u-${n}`);
        await list({ secret });
        const path = `/conversations/${conversation.id}${end}`;
        const pending = await h.ctx.db.transaction(async (tx) => {
          await lockConversation(tx, s.databaseId, conversation.id);
          const writing = client('POST', path, body, { secret });
          await setTimeout(200);
          const claiming = client('GET', '/conversations', undefined, { secret, token });
          expect(await Promise.race([claiming, setTimeout(200, 'waits')])).toBe('waits');
          return { writing, claiming };
        });
        const written = await pending.writing;
        expect([written.statusCode, (await pending.claiming).statusCode]).toEqual([answered, 200]);
        const again = await client('POST', path, body, { token });
        expect(again.statusCode).toBe(answered);
        if (answered === 201) expect(again.json().entry.id).toBe(written.json().entry.id);
      }
      expect(await h.ctx.db.$count(supportEntries, sql`author_key like 'd:%'`)).toBe(0);
    });

    it('waits for a merge of the same conversations, which it would block and be blocked by', async () => {
      const { conversation: from, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const { conversation: into } = await s.openAs({ secret });
      const token = await s.token('u-1');
      const { claiming } = await h.ctx.db.transaction(async (tx) => {
        await lockForMerge(tx, s.databaseId, from.id, into.id);
        await tx.update(supportEntries).set({ conversationId: into.id, position: 2, clientPosition: 2 }).where(eq(supportEntries.conversationId, from.id));
        const claiming = client('GET', '/conversations', undefined, { secret, token });
        expect(await Promise.race([claiming, setTimeout(300, 'waits')])).toBe('waits');
        await tx.update(supportParticipants).set({ readClientPosition: 0 }).where(eq(supportParticipants.supportDatabaseId, s.databaseId));
        await tx.update(supportConversations).set({ mergedInto: into.id }).where(eq(supportConversations.id, from.id));
        await tx.update(supportConversations).set({ lastPosition: 2, lastClientPosition: 2, clientEpoch: 1 }).where(eq(supportConversations.id, into.id));
        return { claiming };
      });
      expect((await claiming).json().conversations.map((one: { id: string }) => one.id)).toEqual([into.id]);
      expect((await rows()).map((row) => row.authorKey)).toEqual(['u:u-1', 'u:u-1']);
    });

    it('gives one user two devices that used the same message ID, at once', async () => {
      for (let n = 0; n < 5; n++) {
        const body = message();
        const secrets = [];
        for (const text of ['One', 'Two']) {
          const secret = (await s.openAs({}, { ...body, text })).participantSecret!;
          await list({ secret });
          secrets.push(secret);
        }
        const token = await s.token(`u-${n}`);
        const claims = await Promise.all(secrets.map((secret) => client('GET', '/conversations', undefined, { secret, token })));
        expect(claims.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect((await list({ token })).conversations).toHaveLength(2);
      }
    });

    it('claims a device though the user already has a message of the same ID', async () => {
      const body = message('Hello');
      const { participantSecret } = await s.openAs({}, body);
      await list({ secret: participantSecret! });
      const token = await s.token('u-1');
      await s.openAs({ token }, body);
      expect((await list({ secret: participantSecret!, token })).conversations).toHaveLength(2);
    });
  });

  describe('writing', () => {
    it('makes a waiting conversation open again', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      await reply(conversation.id, await device(), 'Which version?');
      expect((await read(conversation.id, { secret })).json().conversation.state).toBe('answered');
      const sent = await client('POST', `/conversations/${conversation.id}/messages`, message('2.1', { context: { app: { version: '2.1' } }, attributes: { plan: 'free' } }), { secret });
      expect(sent.json()).toMatchObject({ conversation: { state: 'open', lastEntry: { text: '2.1' } }, entry: { position: 3 }, continues: null });
      expect((await h.ctx.db.select().from(supportConversations))[0]).toMatchObject({ state: 'open', firstContext: null, latestContext: { app: { version: '2.1' } }, appVersion: '2.1', attributes: { plan: 'free' } });
    });

    it('reopens at 29 days and opens another at 31 (SU-013)', async () => {
      const { conversation, participantSecret } = await s.openAs({}, message('Hello', { email: 'ada@example.com', name: 'Ada', attributes: { plan: 'pro' } }));
      const secret = participantSecret!;
      const owner = await device();
      const path = `/conversations/${conversation.id}/messages`;
      await solve(conversation.id, owner);
      h.ctx.now = () => Date.now() + 29 * DAY;
      expect((await list({ secret })).conversations[0]).toMatchObject({ state: 'solved', writable: true });
      expect((await client('POST', path, message('Again'), { secret })).json()).toMatchObject({ conversation: { id: conversation.id, state: 'open' }, continues: null });
      await solve(conversation.id, owner);
      h.ctx.now = () => Date.now() + 31 * DAY;
      expect((await list({ secret })).conversations[0]).toMatchObject({ state: 'solved', writable: false });
      const body = message('Something else');
      const moved = (await client('POST', path, body, { secret })).json();
      expect(moved).toMatchObject({ continues: conversation.id, conversation: { number: 2, state: 'open', subject: 'Something else', continues: conversation.id, writable: true }, entry: { position: 1 } });
      expect((await client('POST', path, body, { secret })).json()).toEqual(moved);
      expect((await list({ secret })).conversations).toHaveLength(2);
      const participants = await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.conversationId, moved.conversation.id));
      expect(participants).toEqual([expect.objectContaining({ email: 'ada@example.com', name: 'Ada', deviceId: owner.id })]);
      expect((await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, moved.conversation.id)))[0]!.attributes).toEqual({ plan: 'pro' });
    });

    it('opens another when the conversation is full (SU-005)', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const { limits } = h.ctx.env;
      h.ctx.env.limits = { ...limits, supportEntriesMax: 1 };
      const sent = await client('POST', `/conversations/${conversation.id}/messages`, message('One more'), { secret: participantSecret! });
      h.ctx.env.limits = limits;
      expect(sent.json()).toMatchObject({ continues: conversation.id, conversation: { number: 2 } });
    });

    it('never makes a claimed ID a proven one, whatever a device sends', async () => {
      const { conversation, participantSecret } = await s.openAs();
      await client('POST', `/conversations/${conversation.id}/messages`, message('Hi', { userId: 'u-1' }), { secret: participantSecret! });
      expect((await h.ctx.db.select().from(supportParticipants))[0]).toMatchObject({ userId: 'u-1', userIdVerified: false });
      expect((await list({ token: await s.token('u-1') })).conversations).toEqual([]);
    });
  });

  describe('reading', () => {
    it('gives the entries since the cursor, in the order the person saw them, with the unread count', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const owner = await device();
      const first = (await read(conversation.id, { secret })).json();
      expect(first).toMatchObject({ restart: true, more: false, polls: POLLS, cursor: expect.stringMatching(/^0\.1\.[\w-]+$/), entries: [{ position: 1 }] });
      await reply(conversation.id, owner, 'Hello');
      const next = (await read(conversation.id, { secret }, first.cursor)).json();
      expect(next).toMatchObject({ restart: false, conversation: { unread: 1, state: 'answered' }, entries: [{ position: 2, kind: 'reply', author: 'Ada', text: 'Hello', markdown: '**Hello**', messageId: null }] });
      expect(await list({ secret })).toMatchObject({ unread: 1, conversations: [{ unread: 1, lastEntry: { text: 'Hello' } }] });

      expect((await client('POST', `/conversations/${conversation.id}/read`, { position: 99 }, { secret })).statusCode).toBe(204);
      expect(await list({ secret })).toMatchObject({ unread: 0 });
      // It never goes back, and a position past the end was brought to it.
      await client('POST', `/conversations/${conversation.id}/read`, { position: 1 }, { secret });
      expect((await h.ctx.db.select().from(supportParticipants))[0]!.readClientPosition).toBe(2);
      const after = (await read(conversation.id, { secret }, next.cursor)).json();
      expect(after).toMatchObject({ restart: false, entries: [], conversation: { unread: 0 } });
    });

    it('gives at most 500 at once, and the rest from the cursor', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      await h.ctx.db.execute(sql`insert into support_entries (id, support_database_id, conversation_id, position, client_position, kind, text) select 'ent_' || n, ${s.databaseId}, ${conversation.id}, n, n, 'message', 'm' || n from generate_series(2, 1200) n`);
      await h.ctx.db.update(supportConversations).set({ lastPosition: 1200, lastClientPosition: 1200 }).where(eq(supportConversations.id, conversation.id));
      const positions: number[] = [];
      let cursor: string | undefined;
      const pages = [];
      do {
        const page = (await read(conversation.id, { secret }, cursor)).json();
        positions.push(...page.entries.map((entry: { position: number }) => entry.position));
        pages.push([page.entries.length, page.more, page.restart]);
        cursor = page.more ? page.cursor : undefined;
      } while (cursor);
      expect(pages).toEqual([[500, true, true], [500, true, false], [200, false, false]]);
      expect(positions).toEqual(Array.from({ length: 1200 }, (_, n) => n + 1));
    });

    it('starts over when a merge gave the positions again, and for a cursor it cannot follow', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const { cursor } = (await read(conversation.id, { secret })).json();
      for (const odd of ['x', '0.99.abc', '7.1.abc', '0.1', '99999999999999999999.1.a']) expect((await read(conversation.id, { secret }, odd)).json()).toMatchObject({ restart: true, entries: [{ position: 1 }] });
      await s.asTeam(conversation.id, await device(), (tx) => tx.update(supportConversations).set({ clientEpoch: 1 }).where(eq(supportConversations.id, conversation.id)));
      expect((await read(conversation.id, { secret }, cursor)).json()).toMatchObject({ restart: true, cursor: expect.stringMatching(/^1\.1\./), entries: [{ position: 1 }] });
    });

    it('answers for the conversation another was merged into, and follows it (SU-017)', async () => {
      const token = await s.token('a');
      const [first, second] = [await s.openAs({ token }), await s.openAs({ token }, message('Two'))];
      await h.ctx.db.update(supportConversations).set({ mergedInto: second.conversation.id }).where(eq(supportConversations.id, first.conversation.id));
      const answer = (await read(first.conversation.id, { token })).json();
      expect(answer.conversation.id).toBe(second.conversation.id);
      // Asked under the old ID, it must not miss what happens under the new one.
      await reply(second.conversation.id, user('a'), 'News');
      expect((await read(first.conversation.id, { token }, answer.cursor)).json()).toMatchObject({ entries: [{ text: 'News' }] });
      expect((await list({ token })).conversations).toHaveLength(1);
      expect((await client('POST', `/conversations/${first.conversation.id}/messages`, message('Three'), { token })).json()).toMatchObject({ conversation: { id: second.conversation.id }, continues: null });
      // A position under the old ID is of another numbering, and marks nothing.
      expect((await client('POST', `/conversations/${first.conversation.id}/read`, { position: 2 }, { token })).statusCode).toBe(204);
      expect(await list({ token })).toMatchObject({ unread: 1 });
      // A conversation of somebody else at the end of the chain stays theirs.
      const theirs = await s.openAs({ token: await s.token('b') });
      await h.ctx.db.update(supportConversations).set({ mergedInto: theirs.conversation.id }).where(eq(supportConversations.id, second.conversation.id));
      expect(errorCode(await read(first.conversation.id, { token }))).toBe('conversation_not_found');
    });

    it('answers a current cursor without a query (SU-040)', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const [secret, token] = [participantSecret!, await s.token('a')];
      await s.openAs({ token });
      const device = await list({ secret });
      const signed = await list({ token });
      const one = (await read(conversation.id, { secret })).json();
      const queries = countQueries(h);
      for (const [path, proof] of [[`/conversations?cursor=${device.cursor}`, { secret }], [`/conversations?cursor=${signed.cursor}`, { token }], [`/conversations/${conversation.id}?cursor=${one.cursor}`, { secret }]] as const) {
        expect((await client('GET', path, undefined, proof)).json()).toEqual(NOT_MODIFIED);
      }
      expect(queries()).toBe(0);
    });

    it('says that nothing is new when only the team’s side changed', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const secret = participantSecret!;
      const owner = await device();
      await s.openAs({ secret }, message('Second'));
      const all = await list({ secret });
      const one = (await read(conversation.id, { secret })).json();
      await s.asTeam(conversation.id, owner, async (tx, row) => {
        await appendEntry(tx, row, { kind: 'note', author: ada, text: 'Hm', markdown: 'Hm', limit });
        await applyCause(tx, row, 'assigned', ada);
      });
      // Not even the order of the list, which would tell that somebody is at work.
      expect((await client('GET', `/conversations?cursor=${all.cursor}`, undefined, { secret })).json()).toEqual(NOT_MODIFIED);
      expect((await read(conversation.id, { secret }, one.cursor)).json()).toEqual(NOT_MODIFIED);
    });

    it('returns nothing of the team’s on any client route (SU-039)', async () => {
      const { conversation, participantSecret } = await s.openAs();
      const owner = await device();
      const [admin] = (await h.ctx.db.execute<{ id: string }>(sql`select id from users limit 1`)).rows;
      // Merged into it, with what the team did and wrote in the other.
      const other = (await s.openAs({ secret: participantSecret! }, message('Merged'))).conversation.id;
      const team = async (method: 'PATCH' | 'POST' | 'PUT', path: string, body: object) => expect((await asAdmin(h, method, `${s.base}/conversations/${path}`, body)).statusCode).toBeLessThan(300);
      await team('POST', `${other}/notes`, { markdown: 'NOTE-OF-THE-OTHER' });
      const patch = { assigneeId: admin!.id, priority: 'urgent', tags: { add: ['TAG-NAME'] }, snooze: { until: '2031-01-01T00:00:00Z' } };
      await team('PATCH', other, patch);
      await team('POST', `${other}/merge`, { into: conversation.id });
      // Theirs to read, and which key added it is not (SU-074).
      const byKey = async (method: 'PUT' | 'POST', path: string, body: object) => expect((await withKey(h.app, s.secretKey, method, `${s.base}/conversations/${conversation.id}/${path}`, body)).statusCode).toBeLessThan(300);
      await byKey('POST', 'messages', { text: 'Added for them' });
      const [key] = (await h.ctx.db.execute<{ id: string }>(sql`select id from project_credentials where type = 'secret'`)).rows;
      await team('PATCH', conversation.id, patch);
      const [tag] = await h.ctx.db.select().from(supportTags);
      // On its way, with the state it makes, for as long as this test runs.
      h.ctx.now = () => Date.now() + DAY;
      const sent = await asAdmin(h, 'POST', `${s.base}/conversations/${conversation.id}/replies`, { markdown: 'SENT-TEXT', then: 'solve', lastSeen: 100 });
      h.ctx.now = Date.now;
      expect(sent.statusCode).toBe(201);
      await team('PUT', `${conversation.id}/draft`, { kind: 'reply', markdown: 'DRAFT-TEXT' });
      await byKey('PUT', 'proposal', { markdown: 'PROPOSAL-TEXT', reason: 'PROPOSAL-REASON', lastSeen: 0 });
      const hidden = await s.asTeam(conversation.id, owner, async (tx, row) => {
        const by = { kind: 'user', id: admin!.id } as const;
        const seen = await appendEntry(tx, row, { kind: 'reply', author: by, authorName: 'Ada', text: 'Seen', markdown: 'Seen', leavesAt: new Date(Date.now() - 1), sent: { authorKey: 'k:cred_key', clientMessageId: 'IDEMPOTENCY-KEY', clientPayloadHash: 'x' }, limit });
        await releaseEntry(tx, row, seen.id, new Date());
        const note = await appendEntry(tx, row, { kind: 'note', author: by, authorName: 'NOTE-AUTHOR', text: 'NOTE-TEXT', markdown: 'NOTE-MARKDOWN', limit });
        const leaving = await appendEntry(tx, row, { kind: 'reply', author: { kind: 'key', id: 'cred_key' }, authorName: 'LEAVING-AUTHOR', text: 'LEAVING-TEXT', markdown: 'LEAVING-MARKDOWN', leavesAt: new Date(Date.now() + DAY), limit });
        await appendActivity(tx, row, by, 'state_changed', { why: 'ACTIVITY-DETAIL' });
        await tx.insert(supportCrashLinks).values({ conversationId: row.id, supportDatabaseId: s.databaseId, crashDatabaseId: 'cdb_LINKED', crashGroupId: 'cgr_LINKED' });
        await tx.update(supportConversations).set({ assigneeId: admin!.id, priority: 'urgent', sourceLabel: 'SOURCE-LABEL', snoozedUntil: new Date('2031-01-01'), snoozedGroup: 'cgr_LINKED', filteredReason: 'FILTERED-REASON' }).where(eq(supportConversations.id, row.id));
        return [sent.json().id, 'SENT-', 'TAG-', tag!.id, 'merge', 'solved', 'answered', note.id, leaving.id, admin!.id, 'cred_key', 'admin@inlet.test', 'state_changed', 'urgent', '2031', 'snooze', 'assign', 'NOTE-', 'LEAVING-', 'ACTIVITY-', 'SOURCE-', 'FILTERED-', 'IDEMPOTENCY-', 'DRAFT-', 'PROPOSAL-', 'LINKED', key!.id, 'prepared', 'stale'];
      });
      const answers = await everyClientAnswer(s, { secret: participantSecret! }, conversation.id);
      expect(answers.join()).toContain('Seen');
      expect(answers.join()).toContain('Merged');
      expect(answers.join()).toContain('Added for them');
      for (const answer of answers) for (const secret of hidden) expect(answer).not.toContain(secret);
    });
  });

  it('is listed by the health probe (FD-015)', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/v1/health' })).json().capabilities).toContain('support');
  });
});

describe('what the client routes keep and log (SU-042, FD-036)', () => {
  const lines: string[] = [];
  let h: Harness;
  beforeAll(async () => {
    const stream = new Writable({ write: (chunk: Buffer, _encoding, done) => (lines.push(chunk.toString('utf8')), done()) });
    h = await createHarness({ INLET_DISABLE_RATE_LIMITS: 'false', INLET_TRUSTED_PROXIES: 'true' }, { log: pino({ level: 'trace' }, stream) });
  });
  afterAll(() => h.close());

  it('stores no address and no user agent, and logs neither them nor a proof', async () => {
    const s = await setupSupport(h);
    const token = await s.token('person-42');
    lines.length = 0;
    const headers = { 'user-agent': 'Spy/9.9', 'x-forwarded-for': '198.51.100.23', referer: 'https://example.com/account' };
    const opened = (await s.client('POST', '/conversations', message('Private words'), {}, headers)).json();
    const secret: string = opened.participantSecret;
    const id: string = opened.conversation.id;
    await s.client('GET', `/conversations/${id}?cursor=0.1.zzz`, undefined, { secret }, headers);
    await s.client('GET', `/conversations/${id}`, undefined, { secret: `${secret}x` }, headers);
    await s.client('POST', `/conversations/${id}/messages`, message('More words', { page: 'x' }), { secret, token }, headers);
    await s.client('POST', `/conversations/${id}/messages`, message('More words'), { secret, token }, headers);

    const text = lines.join('');
    for (const hidden of [secret, token, id, 'person-42', 'Private words', 'More words', 'Spy/9.9', '198.51.100.23', 'example.com', s.key, '0.1.zzz']) expect(text).not.toContain(hidden);
    expect(lines.map((line) => (JSON.parse(line) as { req?: object }).req)).toContainEqual({ method: 'GET', route: '/v1/support-databases/:databaseId/client/conversations/:conversationId' });
    const tables = ['support_databases', 'support_devices', 'support_conversations', 'support_participants', 'support_entries', 'support_attachments', 'support_activity'];
    const stored = JSON.stringify(await Promise.all(tables.map(async (table) => (await h.ctx.db.execute(sql.raw(`select * from ${table}`))).rows)));
    expect(stored).toContain('More words');
    for (const hidden of ['Spy/9.9', '198.51.100.23', 'example.com', secret, token]) expect(stored).not.toContain(hidden);
  });

  it('is under no ceiling of its key, which every installation shares (FD-030)', async () => {
    const s = await setupSupport(h);
    const answer = await s.client('GET', '/conversations');
    expect(Object.keys(answer.headers).filter((name) => name.startsWith('x-ratelimit'))).toEqual([]);
  });
});
