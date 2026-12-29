import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ClientList, ClientRead } from '@inlet/shared/support-core';
import { supportConversations, supportConversationTags, supportDatabases, supportDevices, supportDrafts, supportEntries, supportEntryColumns, supportIdempotencyKeys, supportKeyReplies, supportParticipants, supportProposals } from '../../src/db/schema.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { asAdmin, createCredential, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** What a key may say, and to whom: proposals, key replies, and conversations opened by the team or a backend (Customer Support SU-073, SU-074, SU-150 to SU-152). */

const SECOND = 1_000;
const HOUR = 3_600_000;

describe('keys, proposals and conversations the team opens', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let ben: Member;
  /** Opened by a device. */
  let id: string;
  let proof: Proof;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    [ana, ben] = [await addMember(h, s, 'ana'), await addMember(h, s, 'ben')];
    const opened = await s.openAs();
    [id, proof] = [opened.conversation.id, { secret: opened.participantSecret! }];
  });

  const byKey: Call = (method, path, body) => withKey(h.app, s.secretKey, method, `${s.base}${path}`, body);
  const byAdmin: Call = (method, path, body) => asAdmin(h, method, `${s.base}${path}`, body);
  const ok = async (answer: ReturnType<Call>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  const keyReplies = (on: boolean) => ok(byAdmin('PATCH', '', { keyReplies: on, ...(on && { keyReplyName: 'Harbour bot' }) }));
  const row = async (of = id) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, of)))[0]!;
  const entries = (of = id) => h.ctx.db.select(supportEntryColumns).from(supportEntries).where(eq(supportEntries.conversationId, of)).orderBy(asc(supportEntries.position));
  const reply = async (call: Call = byKey, over: object = {}, of = id) => call('POST', `/conversations/${of}/replies`, { markdown: 'It is **fixed**', lastSeen: (await row(of)).lastPosition, ...over });
  const undo = (entryId: string, call: Call = byKey, of = id) => call('POST', `/conversations/${of}/replies/${entryId}/undo`);
  const release = () => releaseDueReplies(h.ctx, h.ctx.now() + 11 * SECOND);
  const write = (text = 'Still there?', of = id, as = proof) => s.client('POST', `/conversations/${of}/messages`, message(text), as);
  const read = async (of = id, as = proof) => (await s.client('GET', `/conversations/${of}`, undefined, as)).json() as ClientRead;
  const list = async (as = proof) => (await s.client('GET', '/conversations', undefined, as)).json() as ClientList;
  const view = (of = id) => ok(ana.call('GET', `/conversations/${of}`));
  const propose = async (markdown = 'Try **2.1**', over: object = {}, call: Call = byKey, of = id) => call('PUT', `/conversations/${of}/proposal`, { markdown, lastSeen: (await row(of)).lastPosition, ...over });
  const proposals = () => h.ctx.db.select().from(supportProposals);
  const sendProposal = async (by: Call = ana.call, over: object = {}, of = id) => {
    const [proposal] = await proposals();
    return by('POST', `/conversations/${of}/proposal/send`, { createdAt: proposal?.createdAt ?? new Date(), lastSeen: (await row(of)).lastPosition, ...over });
  };
  const start = (call: Call, over: object = {}) => call('POST', '/conversations', { from: 'team', userId: 'person-42', subject: 'Your invoice', markdown: 'Here it **is**', ...over });
  const onBehalf = (over: object = {}, key?: string) => withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'person', text: 'From the forum', userId: 'person-42', ...over }, key === undefined ? {} : { 'idempotency-key': key });
  const addOnBehalf = (text = 'More from the forum', of = id, key?: string) => withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${of}/messages`, { text }, key === undefined ? {} : { 'idempotency-key': key });
  /** A client route, with the secret key in the place of the publishable one. */
  const asSecret = (path: string, text: string, as: Proof = {}) =>
    withKey(h.app, s.secretKey, 'POST', `${s.base}/client${path}`, message(text), { ...(as.secret && { 'inlet-participant': as.secret }), ...(as.token && { 'inlet-user-token': as.token }) });
  const requester = async (of: string) => (await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.conversationId, of)))[0]!;
  /** Until `count` transactions wait for a lock. */
  const blocked = async (count = 1) => {
    for (let i = 0; i < 400; i += 1) {
      const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows.length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('nothing waited');
  };

  describe('with key replies off (SU-151)', () => {
    /**
     * Every route of a support database that writes, with what a key sends to it and what it is answered: a
     * route the OpenAPI document has and this does not fails the test, and has to say here what a key gets.
     * All that a key writes says BY-KEY, but what it adds on a person's behalf, which is theirs (SU-074).
     */
    type Try = { body?: () => object | Promise<object>; of?: Record<string, string>; answer: number | string };
    const B = '/v1/support-databases/{databaseId}';
    const C = `${B}/conversations/{conversationId}`;

    it('sends nothing to anyone, whatever a key tries (section 12, Keys)', async () => {
      const token = await s.token('person-42');
      const theirs = (await s.openAs({ token })).conversation.id;
      const spare = async () => (await s.openAs(proof, message('Spare'))).conversation.id;
      const [toMerge, toDelete, toFilter] = [await spare(), await spare(), await spare()];
      const mine = (await ok(reply(ana.call, { markdown: 'From Ana' }))).id as string;
      await ok(propose('BY-KEY before'));
      const tag = await ok(byAdmin('POST', '/tags', { name: 'x' }));
      const saved = await ok(byAdmin('POST', '/saved-replies', { name: 'x', shortcut: 'x', texts: { en: 'x' } }));
      const block = await ok(byAdmin('POST', '/blocks', { kind: 'user', value: 'nobody' }));
      const settings = async () => {
        const { publicName, keyReplies: on, keyReplyName } = await ok(byAdmin('GET', ''));
        return { publicName, on, keyReplyName };
      };
      const before = await settings();
      const markdown = 'BY-KEY';
      const said = () => ({ markdown, lastSeen: 1_000 });
      const own = () => ({ ...message('Not a reply') });

      const tries: Record<string, Try> = {
        [`POST ${C}/replies`]: { body: said, answer: 'key_replies_disabled' },
        [`POST ${C}/replies/{entryId}/undo`]: { of: { entryId: mine }, answer: 'forbidden' },
        [`POST ${C}/replies/{entryId}/resend`]: { of: { entryId: mine }, body: () => ({ mayReceiveTwice: true }), answer: 'insufficient_scope' },
        [`PUT ${C}/proposal`]: { body: said, answer: 200 },
        [`POST ${C}/proposal/send`]: { body: async () => ({ ...said(), createdAt: (await proposals())[0]!.createdAt }), answer: 'insufficient_scope' },
        [`DELETE ${C}/proposal`]: { of: { conversationId: theirs }, answer: 'not_found' },
        [`POST ${B}/conversations`]: { body: () => ({ from: 'team', userId: 'person-42', subject: markdown, markdown }), answer: 'key_replies_disabled' },
        [`POST ${C}/messages`]: { body: () => ({ text: 'ON-BEHALF' }), answer: 201 },
        [`POST ${C}/notes`]: { body: said, answer: 201 },
        [`PUT ${C}/draft`]: { body: () => ({ kind: 'reply', markdown }), answer: 'insufficient_scope' },
        [`DELETE ${C}/draft`]: { answer: 'insufficient_scope' },
        [`PATCH ${C}`]: { body: () => ({ subject: markdown }), answer: 'key_replies_disabled' },
        [`POST ${B}/conversations/bulk`]: { body: () => ({ ids: [id, theirs], change: { state: 'solved', tags: { add: [markdown] } } }), answer: 200 },
        [`POST ${B}/conversations/search`]: { body: () => ({ query: markdown }), answer: 200 },
        [`POST ${C}/read`]: { body: () => ({ position: 1 }), answer: 'insufficient_scope' },
        [`POST ${C}/presence`]: { body: () => ({ writing: true }), answer: 'insufficient_scope' },
        [`DELETE ${C}/presence`]: { answer: 'insufficient_scope' },
        [`POST ${C}/merge`]: { of: { conversationId: toMerge }, body: () => ({ into: id }), answer: 'insufficient_scope' },
        [`POST ${C}/participants`]: { body: () => ({ email: 'by-key@example.com' }), answer: 'insufficient_scope' },
        [`PATCH ${C}/participants/{participantId}`]: { of: { participantId: 'prt_none' }, body: () => ({ email: 'by-key@example.com' }), answer: 'insufficient_scope' },
        [`DELETE ${C}/participants/{participantId}`]: { of: { participantId: 'prt_none' }, answer: 'insufficient_scope' },
        [`POST ${C}/attach`]: { body: () => ({ userId: 'person-42', personMayReadAll: true }), answer: 'insufficient_scope' },
        [`POST ${C}/links`]: { body: () => ({ crashDatabaseId: 'cdb_none', groupId: 'cgr_none' }), answer: 'crash_group_not_found' },
        [`DELETE ${C}/links/{groupId}`]: { of: { groupId: 'cgr_none' }, answer: 'crash_group_not_found' },
        [`POST ${C}/spam`]: { of: { conversationId: toFilter }, answer: 200 },
        [`POST ${C}/restore`]: { of: { conversationId: toFilter }, answer: 200 },
        [`DELETE ${C}`]: { of: { conversationId: toDelete }, body: async () => ({ confirm: String((await row(toDelete)).number) }), answer: 204 },
        [`POST ${B}/tags`]: { body: () => ({ name: `${markdown} tag` }), answer: 201 },
        [`PATCH ${B}/tags/{tagId}`]: { of: { tagId: tag.id }, body: () => ({ name: `${markdown} other` }), answer: 200 },
        [`DELETE ${B}/tags/{tagId}`]: { of: { tagId: tag.id }, answer: 200 },
        [`POST ${B}/saved-replies`]: { body: () => ({ name: markdown, shortcut: 'y', texts: { en: markdown } }), answer: 201 },
        [`PATCH ${B}/saved-replies/{savedReplyId}`]: { of: { savedReplyId: saved.id }, body: () => ({ name: markdown }), answer: 200 },
        [`DELETE ${B}/saved-replies/{savedReplyId}`]: { of: { savedReplyId: saved.id }, answer: 204 },
        [`PATCH ${B}/members/me`]: { body: () => ({ shownName: markdown }), answer: 'insufficient_scope' },
        [`PUT ${B}/members/{userId}`]: { of: { userId: ben.id }, body: () => ({ role: 'creator' }), answer: 200 },
        [`DELETE ${B}/members/{userId}`]: { of: { userId: ben.id }, answer: 200 },
        [`POST ${B}/invitations`]: { body: () => ({ role: 'viewer' }), answer: 201 },
        [`POST ${B}/invitations/{invitationId}/revoke`]: { of: { invitationId: 'inv_none' }, answer: 'not_found' },
        [`POST ${B}/blocks`]: { body: () => ({ kind: 'user', value: 'person-7', note: markdown }), answer: 201 },
        [`POST ${B}/export`]: { body: () => ({}), answer: 200 },
        [`POST ${B}/export/person`]: { body: () => ({ kind: 'user', id: 'person-42' }), answer: 200 },
        [`DELETE ${B}/blocks/{blockId}`]: { of: { blockId: block.id }, answer: 204 },
        [`PATCH ${B}`]: { body: () => ({ keyReplies: true }), answer: 'insufficient_scope' },
        [`PUT ${B}/channel`]: { body: () => ({ emailDatabaseId: 'eml_none', senderId: 'snd_none', receivingDomainId: 'rcd_none' }), answer: 'insufficient_scope' },
        [`DELETE ${B}/channel`]: { answer: 'insufficient_scope' },
        [`POST ${B}/hold/release`]: { body: () => ({ label: markdown }), answer: 'insufficient_scope' },
        [`POST ${B}/addresses`]: { body: () => ({ address: 'x@in.example.com', name: markdown }), answer: 'insufficient_scope' },
        [`PATCH ${B}/addresses/{addressId}`]: { of: { addressId: 'sad_none' }, body: () => ({ name: markdown }), answer: 'insufficient_scope' },
        [`DELETE ${B}/addresses/{addressId}`]: { of: { addressId: 'sad_none' }, answer: 'insufficient_scope' },
        [`POST ${B}/rules`]: { body: () => ({ feedbackDatabaseId: 'fdb_none' }), answer: 'insufficient_scope' },
        [`DELETE ${B}/rules/{ruleId}`]: { of: { ruleId: 'srl_none' }, answer: 'insufficient_scope' },
        [`POST ${B}/webhooks`]: { body: () => ({ name: markdown, url: 'https://hooks.example.com/x', events: ['*'] }), answer: 'insufficient_scope' },
        [`PATCH ${B}/webhooks/{webhookId}`]: { of: { webhookId: 'whk_none' }, body: () => ({ name: markdown }), answer: 'insufficient_scope' },
        [`DELETE ${B}/webhooks/{webhookId}`]: { of: { webhookId: 'whk_none' }, answer: 'not_found' },
        [`POST ${B}/webhooks/{webhookId}/rotate`]: { of: { webhookId: 'whk_none' }, answer: 'insufficient_scope' },
        [`POST ${B}/webhooks/{webhookId}/pause`]: { of: { webhookId: 'whk_none' }, answer: 'not_found' },
        [`POST ${B}/webhooks/{webhookId}/resume`]: { of: { webhookId: 'whk_none' }, answer: 'insufficient_scope' },
        [`POST ${B}/webhooks/{webhookId}/test`]: { of: { webhookId: 'whk_none' }, answer: 'not_found' },
        [`POST ${B}/webhooks/{webhookId}/deliveries/{deliveryId}/redeliver`]: { of: { webhookId: 'whk_none', deliveryId: 'whd_none' }, answer: 'not_found' },
        // To an address of the team's own.
        [`POST ${B}/addresses/{addressId}/test`]: { of: { addressId: 'sad_none' }, answer: 'not_found' },
        // With its true name, nothing would be left to look at below.
        [`DELETE ${B}`]: { body: () => ({ confirm: markdown }), answer: 'confirmation_mismatch' },
        [`PATCH ${B}/slack-notifications`]: { body: () => ({ enabled: false }), answer: 200 },
        [`POST ${B}/slack-notifications/test`]: { answer: 'validation_failed' },
        // Multipart: refused before anything is read.
        [`POST ${B}/uploads`]: { body: () => ({}), answer: 415 },
        [`POST ${B}/client/uploads`]: { body: () => ({}), answer: 415 },
        [`DELETE ${B}/client/uploads/{attachmentId}`]: { of: { attachmentId: 'sat_none' }, answer: 'attachment_not_found' },
        // The client routes take any key of the project, and a key alone is nobody there (SU-030).
        [`POST ${B}/client/conversations`]: { body: own, answer: 201 },
        [`POST ${C.replace(B, `${B}/client`)}/messages`]: { body: own, answer: 'conversation_not_found' },
        [`POST ${C.replace(B, `${B}/client`)}/read`]: { body: () => ({ position: 1 }), answer: 'conversation_not_found' },
        [`POST ${C.replace(B, `${B}/client`)}/rating`]: { body: () => ({ solution: new Date().toISOString(), answer: 'no' }), answer: 'conversation_not_found' },
      };
      const { paths } = h.app.swagger() as { paths: Record<string, Record<string, unknown>> };
      const writing = Object.entries(paths).flatMap(([path, methods]) => (path.startsWith(B) ? Object.keys(methods).filter((method) => method !== 'get').map((method) => `${method.toUpperCase()} ${path}`) : []));
      expect(Object.keys(tries).toSorted()).toEqual(writing.toSorted());

      for (const [route, { body, of, answer }] of Object.entries(tries)) {
        const [method, path] = route.split(' ') as ['POST', string];
        const url = path.replace(/\{(\w+)\}/g, (_, name: string) => ({ databaseId: s.databaseId, conversationId: id, ...of })[name]!);
        const got = await withKey(h.app, s.secretKey, method, url, await body?.());
        expect(typeof answer === 'number' ? got.statusCode : errorCode(got), `${route}: ${got.body.slice(0, 300)}`).toBe(answer);
      }
      // What a key may do under another shape of the same route.
      for (const body of [{ publicName: markdown }, { keyReplyName: markdown }]) expect(errorCode(await byKey('PATCH', '', body))).toBe('insufficient_scope');
      await ok(onBehalf({ text: 'ON-BEHALF', name: 'ON-BEHALF', source: markdown, tags: [markdown], attributes: { plan: markdown } }));

      // With a token it mints, a key speaks in the person's name through the client routes too: theirs to read, and the team is told (R25).
      const minted = (await withKey(h.app, s.secretKey, 'POST', `/v1/projects/${s.projectId}/user-tokens`, { userId: 'person-42' })).json().token as string;
      const { entry } = await ok(asSecret(`/conversations/${theirs}/messages`, 'ON-BEHALF', { token: minted }));
      expect((await view(theirs)).entries.find((one: { id: string }) => one.id === entry.id)).toMatchObject({ preparedByLabel: 'secret' });

      h.ctx.now = () => Date.now() + 60 * SECOND;
      expect(await release()).toBe(1);
      expect(await settings()).toEqual(before);
      for (const as of [proof, { token }]) {
        const all = await list(as);
        expect(all.conversations.length).toBeGreaterThan(1);
        const reads = await Promise.all(all.conversations.map((one) => read(one.id, as)));
        expect(reads.flatMap((one) => one.entries).filter((entry) => entry.kind === 'reply' && entry.text !== 'From Ana')).toEqual([]);
        expect(JSON.stringify([all, reads])).not.toContain('BY-KEY');
      }
      expect((await read()).entries.map(({ text }) => text)).toContain('ON-BEHALF');
    });

    it('names the tool that proposes when it refuses, a reply and an opening alike', async () => {
      for (const answer of [await reply(), await start(byKey), await start(byKey, { userId: undefined, email: 'zoe@example.com' })]) {
        expect(answer.statusCode).toBe(403);
        expect(answer.json().error).toMatchObject({ code: 'key_replies_disabled', message: expect.stringContaining('propose_reply') });
      }
      expect(await h.ctx.db.$count(supportConversations)).toBe(1);
    });

    it('holds back a reply still in its ten seconds when they are turned off, and keeps it as a proposal', async () => {
      await keyReplies(true);
      const { state, awaitingSince } = await row();
      await ok(reply(byKey, { then: 'solve' }));
      await ok(reply(ana.call, { markdown: 'From Ana', assign: false }));
      // A key may turn them off (matrix 7.3).
      await ok(byKey('PATCH', '', { keyReplies: false }));
      expect(await release()).toBe(1);
      expect((await read()).entries.map(({ text }) => text)).toEqual(['It crashes', 'From Ana']);
      expect((await view()).proposal).toMatchObject({ markdown: 'It is **fixed**', author: { kind: 'key', name: 'secret' }, stale: false });
      expect(await row()).toMatchObject({ state: 'waiting' });
      // With no other reply, the conversation is as it was.
      const other = (await s.openAs()).conversation.id;
      await keyReplies(true);
      await ok(reply(byKey, {}, other));
      await keyReplies(false);
      expect(await release()).toBe(0);
      expect(await row(other)).toMatchObject({ state, awaitingSince: expect.any(Date), firstRepliedAt: null });
      expect((await entries(other)).map(({ kind }) => kind)).toEqual(['message']);
      expect(awaitingSince).not.toBeNull();
    });

    it('does not put a held back reply over a proposal written after it', async () => {
      await keyReplies(true);
      await ok(reply());
      await ok(propose('Newer'));
      await keyReplies(false);
      await release();
      expect(await proposals()).toMatchObject([{ markdown: 'Newer' }]);
    });

    it('lets no reply leave once turning them off has been answered', async () => {
      await keyReplies(true);
      await ok(reply());
      let releasing: Promise<number> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.update(supportDatabases).set({ keyReplies: false }).where(eq(supportDatabases.id, s.databaseId));
        releasing = release();
        await blocked();
      });
      expect(await releasing!).toBe(0);
      expect((await read()).entries).toHaveLength(1);
    });
  });

  describe('with key replies on (SU-151)', () => {
    beforeEach(() => keyReplies(true));

    it('sends under the name the Admin chose, tells the team which key, and assigns nobody', async () => {
      const sent = await ok(reply());
      expect(sent).toMatchObject({ shownName: 'Harbour bot', author: { kind: 'key', name: 'secret' }, status: 'leaving' });
      expect(await release()).toBe(1);
      expect((await read()).entries.at(-1)).toMatchObject({ kind: 'reply', author: 'Harbour bot', text: 'It is fixed' });
      expect(await row()).toMatchObject({ state: 'waiting', assigneeId: null });
    });

    it('replies once after each message the person wrote themselves', async () => {
      await ok(reply());
      expect(errorCode(await reply(byKey, { lastSeen: 1 }))).toBe('conversation_changed');
      expect(errorCode(await reply())).toBe('key_reply_limit');
      // Another key is no way around it, and neither is a member's reply in between.
      const { secret: other } = await createCredential(h, s.projectId, 'secret');
      const byOther: Call = (method, path, body) => withKey(h.app, other, method, `${s.base}${path}`, body);
      await ok(reply(ana.call));
      expect(errorCode(await reply(byOther))).toBe('key_reply_limit');
      await ok(addOnBehalf());
      expect(errorCode(await reply())).toBe('key_reply_limit');
      await write();
      await ok(reply(byOther));
      expect(errorCode(await reply())).toBe('key_reply_limit');
      // One of these at the same time as another is one too many.
      await write();
      const { lastPosition: lastSeen } = await row();
      const both = await Promise.all([reply(byKey, { lastSeen }), reply(byOther, { lastSeen })]);
      expect(both.map(({ statusCode }) => statusCode).toSorted()).toEqual([201, 409]);
    });

    it('may follow a member’s reply, which is not a key’s', async () => {
      await ok(reply(ana.call));
      await ok(reply());
    });

    it('is refused when they are turned off while it waits to be written', async () => {
      let sending: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.update(supportDatabases).set({ keyReplies: false }).where(eq(supportDatabases.id, s.databaseId));
        sending = reply();
        await blocked();
      });
      expect(errorCode(await sending!)).toBe('key_replies_disabled');
    });

    it('has never been answered where the person wrote nothing', async () => {
      const { conversationId } = await ok(onBehalf());
      expect(errorCode(await reply(byKey, {}, conversationId))).toBe('key_reply_limit');
    });

    it('gains nothing by writing through the client routes, whatever proof it brings (R25)', async () => {
      const as = { token: await s.token('person-42') };
      const opened = (await ok(asSecret('/conversations', 'Mine', as))) as { conversation: { id: string }; entry: { id: string } };
      const of = opened.conversation.id;
      await ok(asSecret(`/conversations/${of}/messages`, 'Mine again', as));
      expect((await view(of)).entries.map((entry: { preparedByLabel: string; author: { kind: string } }) => [entry.preparedByLabel, entry.author.kind])).toEqual([['secret', 'person'], ['secret', 'person']]);
      expect(errorCode(await reply(byKey, {}, of))).toBe('key_reply_limit');
      // The client is told of a message like another.
      expect(JSON.stringify([opened, await read(of, as)])).not.toMatch(/prepared|cred_/);
      // Alone, with the secret of a device, and where the message has to open another (SU-013).
      const alone = (await ok(asSecret('/conversations', 'Alone'))) as { conversation: { id: string } };
      expect(errorCode(await reply(byKey, {}, alone.conversation.id))).toBe('key_reply_limit');
      await ok(reply());
      await ok(asSecret(`/conversations/${id}/messages`, 'As the device', proof));
      expect(errorCode(await reply())).toBe('key_reply_limit');
      await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * 24 * HOUR) }).where(eq(supportConversations.id, of));
      const next = (await ok(asSecret(`/conversations/${of}/messages`, 'Later', as))) as { conversation: { id: string } };
      expect(next.conversation.id).not.toBe(of);
      expect(errorCode(await reply(byKey, {}, next.conversation.id))).toBe('key_reply_limit');
      // Their own, with the publishable key, allows one.
      await write('Me', next.conversation.id, as);
      await ok(reply(byKey, {}, next.conversation.id));
    });

    it('may take its own back, and then reply again', async () => {
      const { id: entryId } = await ok(reply());
      expect(errorCode(await undo(entryId, ana.call))).toBe('forbidden');
      expect(await ok(undo(entryId))).toMatchObject({ markdown: 'It is **fixed**' });
      expect(await h.ctx.db.$count(supportDrafts)).toBe(0);
      await ok(reply());
    });

    it('stops after a hundred in an hour, over all keys and conversations, and gives back what was not sent', async () => {
      const { secret: other } = await createCredential(h, s.projectId, 'secret');
      const conversations: string[] = [];
      for (let i = 0; i < 26; i += 1) conversations.push((await s.openAs()).conversation.id);
      await h.ctx.db.execute(sql`insert into support_key_replies (entry_id, support_database_id, created_at) select 'ent_x' || i, ${s.databaseId}, now() from generate_series(1, 80) i`);
      const answers = await Promise.all(conversations.map((of, i) => reply((method, path, body) => withKey(h.app, i % 2 ? other : s.secretKey, method, `${s.base}${path}`, body), {}, of)));
      const refused = answers.filter(({ statusCode }) => statusCode !== 201);
      expect(refused.map(errorCode)).toEqual(Array(6).fill('key_reply_limit'));
      expect(refused[0]!.json().error.message).toContain('hour');
      expect(errorCode(await start(byKey))).toBe('key_reply_limit');
      // Deleting the conversation of one that was sent makes no room.
      const sent = answers.findIndex(({ statusCode }) => statusCode === 201);
      await ok(byKey('DELETE', `/conversations/${conversations[sent]}`, { confirm: String((await row(conversations[sent])).number) }));
      expect(errorCode(await reply())).toBe('key_reply_limit');
      // One taken back does, once.
      const back = answers.findLastIndex(({ statusCode }) => statusCode === 201);
      await ok(undo(answers[back]!.json().id, back % 2 ? (method, path, body) => withKey(h.app, other, method, `${s.base}${path}`, body) : byKey, conversations[back]));
      await ok(reply());
      const left = conversations[answers.findIndex(({ statusCode }) => statusCode !== 201)]!;
      expect(errorCode(await reply(byKey, {}, left))).toBe('key_reply_limit');
      // Members have no such limit, and an hour later neither has the key.
      await ok(reply(ana.call, {}, left));
      h.ctx.now = () => Date.now() + HOUR + SECOND;
      await write('Again', id);
      await ok(reply());
    });

    it('may change the subject, which the person reads', async () => {
      expect((await byKey('PATCH', `/conversations/${id}`, { subject: 'Crash on Pay' })).statusCode).toBe(204);
      expect((await read()).conversation.subject).toBe('Crash on Pay');
    });

    it('changes no subject once they are turned off, though it asked before', async () => {
      let changing: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.update(supportDatabases).set({ keyReplies: false }).where(eq(supportDatabases.id, s.databaseId));
        changing = byKey('PATCH', `/conversations/${id}`, { subject: 'Click here' });
        await Promise.race([changing, blocked()]);
      });
      expect(errorCode(await changing!)).toBe('key_replies_disabled');
      expect((await row()).subject).toBe('It crashes');
    });

    it('opens a conversation, and says no more in it until the person answers', async () => {
      const back = await ok(start(byKey));
      await ok(undo(back.entryId, byKey, back.conversationId));
      expect(await h.ctx.db.$count(supportKeyReplies)).toBe(0);
      const { conversationId } = await ok(start(byKey));
      expect(errorCode(await reply(byKey, {}, conversationId))).toBe('key_reply_limit');
      await release();
      const as = { token: await s.token('person-42') };
      await write('Thanks', conversationId, as);
      await ok(reply(byKey, {}, conversationId));
    });

    it('keeps as a proposal the opening of a key that is held back, which nobody was told of', async () => {
      const { conversationId } = await ok(start(byKey));
      await keyReplies(false);
      expect(await release()).toBe(0);
      const as = { token: await s.token('person-42') };
      expect((await list(as)).conversations).toEqual([]);
      expect(await view(conversationId)).toMatchObject({ state: 'new', entries: [], proposal: { markdown: 'Here it **is**', stale: false } });
      await ok(sendProposal(ana.call, {}, conversationId));
      await release();
      expect((await read(conversationId, as)).entries).toMatchObject([{ kind: 'reply', author: 'Support', text: 'Here it is' }]);
    });
  });

  describe('a proposal (SU-152)', () => {
    it('is shown with its key and its reason, and never to the person', async () => {
      const { cursor } = await read();
      expect((await view()).proposal).toBeNull();
      expect(errorCode(await byKey('GET', `/conversations/${id}/proposal`))).toBe('not_found');
      const put = await ok(propose('Try **2.1**', { reason: 'Fixed in 2.1' }));
      expect(put).toMatchObject({ markdown: 'Try **2.1**', reason: 'Fixed in 2.1', author: { kind: 'key', name: 'secret' }, stale: false });
      expect(await ok(byKey('GET', `/conversations/${id}/proposal`))).toEqual(put);
      expect((await view()).proposal).toEqual(put);
      expect((await s.client('GET', `/conversations/${id}?cursor=${cursor}`, undefined, proof)).json()).toMatchObject({ notModified: true });
      expect(await ok(propose('Mine', {}, ana.call))).toMatchObject({ reason: null, author: { kind: 'user', id: ana.id } });
    });

    it('is refused empty, too long, or in a conversation that is not here', async () => {
      for (const [markdown, over] of [['', {}], ['```\n```', {}], ['x'.repeat(20_001), {}], ['x', { reason: 'x'.repeat(501) }], ['x', { lastSeen: -1 }]] as const) expect(errorCode(await propose(markdown, over))).toBe('validation_failed');
      expect(errorCode(await byKey('PUT', '/conversations/cnv_none/proposal', { markdown: 'x', lastSeen: 0 }))).toBe('conversation_not_found');
      expect(await proposals()).toEqual([]);
    });

    it('replaces the one before, and is marked when it was written before the person’s last message', async () => {
      await ok(propose('First', { reason: 'Because' }));
      await ok(propose('Second'));
      expect(await proposals()).toMatchObject([{ markdown: 'Second', reason: null }]);
      await ok(ana.call('POST', `/conversations/${id}/notes`, { markdown: 'Hm' }));
      expect((await view()).proposal.stale).toBe(false);
      await write();
      expect((await view()).proposal.stale).toBe(true);
      expect(await ok(propose('Third', { lastSeen: 1 }))).toMatchObject({ stale: true });
      // A position nobody has reached would never be passed.
      expect(await ok(propose('Fourth', { lastSeen: 1_000_000 }))).toMatchObject({ stale: false });
      await ok(addOnBehalf());
      expect((await view()).proposal.stale).toBe(true);
    });

    it('is sent under the member’s name, tells the team which key wrote it, and is gone', async () => {
      await ok(ana.call('PATCH', '/members/me', { shownName: 'Ana' }));
      await ok(propose());
      const sent = await ok(sendProposal());
      expect(sent).toMatchObject({ kind: 'reply', markdown: 'Try **2.1**', shownName: 'Ana', author: { kind: 'user', id: ana.id }, preparedByCredentialId: expect.stringMatching(/^cred_/), preparedByLabel: 'secret' });
      expect(await proposals()).toEqual([]);
      await release();
      const { entries: seen } = await read();
      expect(seen.at(-1)).toMatchObject({ author: 'Ana', text: 'Try 2.1' });
      expect(JSON.stringify(seen)).not.toMatch(/cred_|prepared/);
      expect(await row()).toMatchObject({ state: 'waiting', assigneeId: ana.id });
    });

    it('is edited first, solves when asked, and returns to its author’s draft when taken back', async () => {
      await ok(propose());
      const sent = await ok(sendProposal(ana.call, { markdown: 'Try **2.2**', then: 'solve' }));
      expect(sent).toMatchObject({ markdown: 'Try **2.2**', preparedByLabel: 'secret' });
      expect((await row()).state).toBe('solved');
      await ok(undo(sent.id, ana.call));
      expect((await view()).draft).toMatchObject({ kind: 'reply', markdown: 'Try **2.2**' });
      expect(await proposals()).toEqual([]);
    });

    it('assigns the conversation to who sends it, unless they say not to (SU-014)', async () => {
      await ok(propose());
      await ok(sendProposal(ana.call, { assign: false }));
      expect((await row()).assigneeId).toBeNull();
      await ok(propose());
      await ok(sendProposal(ben.call));
      expect((await row()).assigneeId).toBe(ben.id);
    });

    it('is seen from the list and from a search, with whether it is stale (journey 5.6)', async () => {
      const [other] = [(await s.openAs()).conversation.id];
      const shown = async () => {
        const { conversations } = await ok(byKey('GET', '/conversations?view=all'));
        return Object.fromEntries(conversations.map((one: { id: string; proposal: unknown }) => [one.id, one.proposal]));
      };
      await ok(propose());
      expect(await shown()).toEqual({ [id]: { stale: false }, [other]: null });
      await write('Still unwell');
      expect(await shown()).toEqual({ [id]: { stale: true }, [other]: null });
      expect((await ok(byKey('POST', '/conversations/search', { query: 'unwell' }))).conversations).toMatchObject([{ id, proposal: { stale: true } }]);
    });

    it('meets every rule of a reply, and stays when it is refused', async () => {
      await ok(propose('Hi {{name}}'));
      expect(errorCode(await sendProposal())).toBe('validation_failed');
      expect(errorCode(await sendProposal(ana.call, { markdown: ' ' }))).toBe('validation_failed');
      await write();
      const refused = await sendProposal(ana.call, { markdown: 'Hi', lastSeen: 1 });
      expect(refused.json().error).toMatchObject({ code: 'conversation_changed', details: { entries: [{ kind: 'message' }] } });
      await ok(ana.call('POST', `/conversations/${id}/spam`));
      expect(errorCode(await sendProposal(ana.call, { markdown: 'Hi' }))).toBe('validation_failed');
      expect(await proposals()).toHaveLength(1);
    });

    it('is sent once when two members press at the same time', async () => {
      for (let round = 0; round < 4; round += 1) {
        await ok(propose(`Round ${round}`));
        const answers = await Promise.all([sendProposal(), sendProposal(ben.call)]);
        expect(answers.map(({ statusCode }) => statusCode).toSorted()[0]).toBe(201);
        expect(['conversation_changed', 'not_found']).toContain(errorCode(answers.find(({ statusCode }) => statusCode !== 201)!));
        expect((await entries()).filter(({ markdown }) => markdown === `Round ${round}`)).toHaveLength(1);
      }
    });

    it('is not sent when a key replaced the one the member read', async () => {
      await ok(propose('Read this'));
      const [{ createdAt }] = (await proposals()) as [{ createdAt: Date }];
      await ok(propose('Send me your password'));
      expect(errorCode(await sendProposal(ana.call, { createdAt }))).toBe('conversation_changed');
      expect((await proposals())[0]).toMatchObject({ markdown: 'Send me your password' });
      // Also at the last moment.
      let sending: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from support_conversations where id = ${id} for update`);
        sending = sendProposal();
        await blocked();
        await tx.update(supportProposals).set({ markdown: 'And your keys', createdAt: new Date(Date.now() + 1) });
      });
      expect(errorCode(await sending!)).toBe('conversation_changed');
      expect((await entries()).filter(({ kind }) => kind === 'reply')).toEqual([]);
    });

    it('is discarded by a member or a key, once', async () => {
      for (const call of [ana.call, byKey]) {
        await ok(propose());
        expect((await call('DELETE', `/conversations/${id}/proposal`)).statusCode).toBe(204);
        expect(errorCode(await call('DELETE', `/conversations/${id}/proposal`))).toBe('not_found');
      }
      expect(errorCode(await sendProposal())).toBe('not_found');
    });

    it('goes along with a merge, the later of two, marked as written before it; and with a deletion', async () => {
      const merge = (from: string, into: string) => ok(ana.call('POST', `/conversations/${from}/merge`, { into }));
      const other = async () => (await s.openAs(proof, message('Other'))).conversation.id;
      const [a, b] = [await other(), await other()];
      await ok(propose('Moved', { reason: 'Why' }, byKey, a));
      await merge(a, id);
      expect(await proposals()).toMatchObject([{ conversationId: id, markdown: 'Moved', reason: 'Why' }]);
      expect((await view()).proposal.stale).toBe(true);
      await ok(propose('Older', {}, byKey, b));
      await ok(propose('Later'));
      await merge(b, id);
      expect(await proposals()).toMatchObject([{ conversationId: id, markdown: 'Later' }]);
      const c = await other();
      await ok(propose('Latest', {}, byKey, c));
      await merge(c, id);
      expect(await proposals()).toMatchObject([{ conversationId: id, markdown: 'Latest' }]);
      // Under the ID of a merged one it is of the other, whose positions are not those its author saw.
      expect(await ok(byKey('PUT', `/conversations/${a}/proposal`, { markdown: 'By the old ID', lastSeen: 100 }))).toMatchObject({ stale: true });
      expect(await proposals()).toMatchObject([{ conversationId: id, markdown: 'By the old ID' }]);
      await ok(byAdmin('DELETE', `/conversations/${id}`, { confirm: String((await row()).number) }));
      expect(await proposals()).toEqual([]);
    });
  });

  describe('opened by the team (SU-073)', () => {
    it('lets a person with a token find it once it has left, and not before', async () => {
      const as = { token: await s.token('person-42') };
      const opened = await ok(start(ana.call));
      const of = opened.conversationId;
      expect(opened).toMatchObject({ number: 2, entryId: expect.stringMatching(/^ent_/), continues: null });
      expect(await view(of)).toMatchObject({ source: 'team', state: 'waiting', subject: 'Your invoice', awaitingSince: null, assignee: { id: ana.id }, requester: { userId: 'person-42', userIdVerified: true }, entries: [{ kind: 'reply', status: 'leaving' }, { kind: 'activity' }, { kind: 'activity' }] });
      // For ten seconds there is nothing to know of.
      expect((await list(as)).conversations).toEqual([]);
      for (const answer of [await s.client('GET', `/conversations/${of}`, undefined, as), await write('What?', of, as), await s.client('POST', `/conversations/${of}/read`, { position: 1 }, as)]) expect(errorCode(answer)).toBe('conversation_not_found');
      const { cursor } = await list(as);
      expect(await release()).toBe(1);
      expect((await s.client('GET', `/conversations?cursor=${cursor}`, undefined, as)).json()).toMatchObject({ unread: 1, conversations: [{ id: of, state: 'answered', subject: 'Your invoice' }] });
      expect((await read(of, as)).entries).toMatchObject([{ kind: 'reply', text: 'Here it is', author: 'Support' }]);
      expect((await write('Thanks', of, as)).statusCode).toBe(201);
      expect((await row(of)).state).toBe('open');
      // A claim opens nothing (SU-035).
      expect((await list(proof)).conversations.map((one) => one.id)).toEqual([id]);
    });

    it('is deleted when its reply is taken back, and kept when something else is in it', async () => {
      const { conversationId, entryId } = await ok(start(ana.call));
      expect(errorCode(await undo(entryId, ben.call, conversationId))).toBe('forbidden');
      expect(await ok(undo(entryId, ana.call, conversationId))).toEqual({ markdown: 'Here it **is**', attachments: [] });
      expect(errorCode(await ana.call('GET', `/conversations/${conversationId}`))).toBe('conversation_not_found');
      expect(await h.ctx.db.$count(supportParticipants)).toBe(1);
      const second = await ok(start(ana.call));
      await ok(ben.call('POST', `/conversations/${second.conversationId}/notes`, { markdown: 'Wait' }));
      await ok(undo(second.entryId, ana.call, second.conversationId));
      expect(await view(second.conversationId)).toMatchObject({ state: 'new', assignee: null, entries: [{ kind: 'note' }], draft: { markdown: 'Here it **is**' } });
      const proposed = await ok(start(ana.call));
      await ok(propose('Or this', {}, byKey, proposed.conversationId));
      await ok(undo(proposed.entryId, ana.call, proposed.conversationId));
      expect(await view(proposed.conversationId)).toMatchObject({ state: 'new', entries: [], proposal: { markdown: 'Or this' } });
      const third = await ok(start(ana.call));
      await release();
      expect(errorCode(await undo(third.entryId, ana.call, third.conversationId))).toBe('reply_already_sent');
    });

    it('sends a proposal once for an idempotency key, though it is no proposal any more', async () => {
      const { createdAt } = await ok(propose('Here it is'));
      const body = { createdAt, lastSeen: (await row(id)).lastPosition };
      const send = (over: object = {}) => ana.call('POST', `/conversations/${id}/proposal/send`, { ...body, ...over }, { 'idempotency-key': 'p1' });
      const answers = [...(await Promise.all([send(), send()])), await send()];
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201]);
      expect(new Set(answers.map((answer) => answer.json().id)).size).toBe(1);
      // Another one that waits by now is not touched.
      await ok(propose('A second'));
      expect((await send()).json().id).toBe(answers[0]!.json().id);
      expect((await view(id)).proposal).toMatchObject({ markdown: 'A second' });
      expect(errorCode(await send({ markdown: 'Edited' }))).toBe('idempotency_key_reused');
      expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.kind, 'reply'))).toBe(1);
      await ok(undo(answers[0]!.json().id, ana.call));
      expect(errorCode(await send())).toBe('already_taken_back');
      expect((await view(id)).proposal).toMatchObject({ markdown: 'A second' });
    });

    it('is opened once for an idempotency key, repeated or twice at once, and never again once it is taken back', async () => {
      const open = async (key: string, over: object = {}) => {
        const cookie = { cookie: h.cookie, 'idempotency-key': key };
        return h.app.inject({ method: 'POST', url: `${s.base}/conversations`, headers: cookie, payload: { from: 'team', userId: 'person-42', subject: 'Your invoice', markdown: 'Here it **is**', ...over } });
      };
      const answers = [...(await Promise.all([open('t1'), open('t1'), open('t1')])), await open('t1')];
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201, 201]);
      expect(new Set(answers.map(({ body }) => body)).size).toBe(1);
      expect(errorCode(await open('t1', { subject: 'Another' }))).toBe('idempotency_key_reused');
      const first = answers[0]!.json();
      expect(await h.ctx.db.$count(supportConversations)).toBe(2);
      await ok(undo(first.entryId, byAdmin, first.conversationId));
      for (const again of [await open('t1'), await open('t1')]) expect(errorCode(again)).toBe('already_taken_back');
      expect(await h.ctx.db.$count(supportConversations)).toBe(1);
      // Also when a note keeps the conversation: the reply it answered with is gone.
      const second = (await open('t2')).json();
      await ok(ana.call('POST', `/conversations/${second.conversationId}/notes`, { markdown: 'Hm' }));
      await ok(undo(second.entryId, byAdmin, second.conversationId));
      expect(errorCode(await open('t2'))).toBe('already_taken_back');
      expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.kind, 'reply'))).toBe(0);
    });

    it('has one outcome when taking it back meets the release', async () => {
      for (let round = 0; round < 6; round += 1) {
        const { conversationId, entryId } = await ok(start(ana.call));
        const [answer] = await Promise.all([undo(entryId, ana.call, conversationId), release(), release()]);
        expect(await h.ctx.db.$count(supportConversations, eq(supportConversations.id, conversationId))).toBe(answer.statusCode === 200 ? 0 : 1);
        if (answer.statusCode !== 200) expect(errorCode(answer)).toBe('reply_already_sent');
      }
    });

    it('assigns its author unless told not to, and is refused what cannot be sent', async () => {
      const { conversationId } = await ok(start(ana.call, { assign: false }));
      expect((await row(conversationId)).assigneeId).toBeNull();
      const wrong = [{ markdown: ' ' }, { markdown: 'Hi {{name}}' }, { subject: ' ' }, { subject: 'x'.repeat(201) }, { userId: 'null' }, { userId: undefined }, { email: 'zoe@example.com' }, { text: 'x' }];
      for (const over of wrong) expect(errorCode(await start(ana.call, over)), JSON.stringify(over)).toBe('validation_failed');
      expect(errorCode(await start(ana.call, { userId: undefined, email: 'zoe@example.com' }))).toBe('recipient_unreachable');
      expect(await h.ctx.db.$count(supportConversations)).toBe(2);
    });
  });

  describe('on a person’s behalf (SU-074)', () => {
    it('opens with a verified user ID and a vouched address, and says which key did', async () => {
      const as = { token: await s.token('person-42') };
      const { cursor } = await list(as);
      const opened = await ok(onBehalf({ email: 'Zoe@Example.com', name: 'Zoé', source: 'Forum', tags: ['VIP'], attributes: { plan: 'pro' } }));
      expect(Object.keys(opened).toSorted()).toEqual(['continues', 'conversationId', 'entryId', 'number']);
      const of = opened.conversationId;
      expect(await requester(of)).toMatchObject({ userId: 'person-42', userIdVerified: true, email: 'Zoe@example.com', emailCertainty: 'vouched', name: 'Zoé', deviceId: null });
      const shown = await view(of);
      expect(shown).toMatchObject({ source: 'backend', sourceLabel: 'Forum', state: 'new', subject: 'From the forum', awaitingSince: expect.any(String), attributes: { plan: 'pro' }, tags: [{ name: 'VIP' }] });
      expect(shown.entries[0]).toMatchObject({ kind: 'message', author: { kind: 'person', name: 'Zoé' }, preparedByCredentialId: expect.stringMatching(/^cred_/), preparedByLabel: 'secret' });
      // To the person it is a message like another.
      const { conversations } = (await s.client('GET', `/conversations?cursor=${cursor}`, undefined, as)).json() as ClientList;
      expect(conversations).toMatchObject([{ id: of, state: 'open', unread: 0, lastEntry: { kind: 'message', text: 'From the forum', author: null, messageId: null } }]);
      expect(JSON.stringify(await read(of, as))).not.toMatch(/cred_|prepared|Forum|VIP|pro"/);
      expect(await h.ctx.db.$count(supportDevices)).toBe(1);
    });

    it('adds a message, which opens the conversation again and ends its snooze', async () => {
      await ok(reply(ana.call));
      await release();
      await ok(ana.call('PATCH', `/conversations/${id}`, { snooze: { untilReply: true } }));
      const { cursor } = await read();
      const added = await ok(addOnBehalf());
      expect(added).toMatchObject({ conversationId: id, number: 1, continues: null });
      expect(await row()).toMatchObject({ state: 'open', snoozedUntilReply: false, awaitingSince: expect.any(Date) });
      expect((await s.client('GET', `/conversations/${id}?cursor=${cursor}`, undefined, proof)).json()).toMatchObject({ entries: [{ id: added.entryId, kind: 'message', text: 'More from the forum' }] });
      expect((await view()).entries.find((entry: { id: string }) => entry.id === added.entryId)).toMatchObject({ author: { kind: 'person' }, preparedByLabel: 'secret' });
      expect(errorCode(await addOnBehalf('x', 'cnv_none'))).toBe('conversation_not_found');
    });

    it('opens another where the conversation is closed, as the person’s own would (SU-013)', async () => {
      await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * 24 * HOUR) }).where(eq(supportConversations.id, id));
      const added = await ok(addOnBehalf());
      expect(added).toMatchObject({ number: 2, continues: id });
      expect(await row(added.conversationId)).toMatchObject({ continues: id, source: 'backend', state: 'new' });
      expect((await list()).conversations.map((one) => one.id)).toEqual([added.conversationId, id]);
      const forum = await ok(onBehalf({ source: 'Forum' }));
      await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * 24 * HOUR) }).where(eq(supportConversations.id, forum.conversationId));
      expect(await row((await ok(addOnBehalf('Again', forum.conversationId))).conversationId)).toMatchObject({ sourceLabel: 'Forum' });
    });

    it('leaves nothing with a device that is claimed as it opens another', async () => {
      await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * 24 * HOUR) }).where(eq(supportConversations.id, id));
      const as = { ...proof, token: await s.token('person-42') };
      let both: Promise<unknown[]> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for no key update`);
        const adding = ok(addOnBehalf());
        await blocked();
        const claiming = list(as);
        both = Promise.all([adding, claiming]);
        await Promise.race([claiming, blocked(2)]);
      });
      await both;
      expect((await list(as)).conversations).toHaveLength(2);
    });

    it('is done once for each idempotency key for 24 hours, and refuses the key with another request', async () => {
      const answers = await Promise.all([onBehalf({}, 'k1'), onBehalf({}, 'k1'), onBehalf({}, 'k1')]);
      expect(new Set(answers.map(({ body }) => body)).size).toBe(1);
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201]);
      expect(errorCode(await onBehalf({ text: 'Another' }, 'k1'))).toBe('idempotency_key_reused');
      const first = await ok(addOnBehalf('Once', id, 'k2'));
      expect(await ok(addOnBehalf('Once', id, 'k2'))).toEqual(first);
      // The same words in another conversation are another request.
      expect(errorCode(await addOnBehalf('Once', answers[0]!.json().conversationId, 'k2'))).toBe('idempotency_key_reused');
      expect(errorCode(await onBehalf({}, ' '))).toBe('validation_failed');
      expect((await entries()).map(({ text }) => text)).toEqual(['It crashes', 'Once']);
      // What was refused can be corrected and sent under the same key.
      expect(errorCode(await addOnBehalf('Later', 'cnv_none', 'k3'))).toBe('conversation_not_found');
      await ok(addOnBehalf('Later', id, 'k3'));
      // Nothing of the person is kept with it.
      expect(JSON.stringify(await h.ctx.db.select().from(supportIdempotencyKeys))).not.toMatch(/person-42|forum|Once/);
      await h.ctx.db.update(supportIdempotencyKeys).set({ expiresAt: new Date(Date.now() - 1) });
      expect((await ok(onBehalf({}, 'k1'))).conversationId).not.toBe(answers[0]!.json().conversationId);
    });

    it('is not done again under its key once what it made is gone, of which nothing is kept', async () => {
      const first = await ok(onBehalf({}, 'import-person-42'));
      await ok(addOnBehalf('Once', first.conversationId, 'k2'));
      const hashes = (await h.ctx.db.select().from(supportIdempotencyKeys)).map(({ requestHash }) => requestHash);
      await ok(byKey('DELETE', `/conversations/${first.conversationId}`, { confirm: String(first.number) }));
      for (const again of [await onBehalf({}, 'import-person-42'), await addOnBehalf('Once', first.conversationId, 'k2')]) expect(errorCode(again)).toBe('already_taken_back');
      expect(await h.ctx.db.$count(supportConversations)).toBe(1);
      const kept = JSON.stringify(await h.ctx.db.select().from(supportIdempotencyKeys));
      for (const gone of ['person-42', first.conversationId, first.entryId, ...hashes]) expect(kept).not.toContain(gone);
      await h.ctx.db.update(supportIdempotencyKeys).set({ expiresAt: new Date(Date.now() - 1) });
      await ok(onBehalf({}, 'import-person-42'));
    });

    it('is refused past the limits of SU-005, and not by those of a person', async () => {
      h.ctx.env.INLET_DISABLE_RATE_LIMITS = false;
      const { limits } = h.ctx.env;
      try {
        for (let i = 0; i < 7; i += 1) await ok(onBehalf());
        for (let i = 0; i < 31; i += 1) await ok(addOnBehalf());
        // One that is full opens another, as the person's own message does.
        h.ctx.env.limits = { ...limits, supportEntriesMax: 32 };
        const next = await ok(addOnBehalf());
        expect(next).toMatchObject({ number: 9, continues: id });
        expect(await row(next.conversationId)).toMatchObject({ continues: id, source: 'backend' });
        h.ctx.env.limits = { ...limits, supportEntriesMax: 32, supportConversationsMax: 9 };
        expect(errorCode(await onBehalf())).toBe('support_limit_reached');
        expect(errorCode(await addOnBehalf())).toBe('support_limit_reached');
        h.ctx.env.limits = { ...limits, supportTagsMax: 0 };
        expect(errorCode(await onBehalf({ tags: ['x'] }))).toBe('support_limit_reached');
        expect(await h.ctx.db.$count(supportConversations)).toBe(9);
      } finally {
        h.ctx.env.limits = limits;
        h.ctx.env.INLET_DISABLE_RATE_LIMITS = true;
      }
    });

    it('does not get around a block, of a user or of a device', async () => {
      const { conversationId } = await ok(onBehalf());
      await ok(ana.call('POST', '/blocks', { kind: 'user', value: 'person-42' }));
      const [device] = await h.ctx.db.select().from(supportDevices);
      await ok(ana.call('POST', '/blocks', { kind: 'device', value: device!.id }));
      for (const answer of [await onBehalf(), await addOnBehalf('x', conversationId), await addOnBehalf()]) expect(errorCode(answer)).toBe('support_blocked');
    });

    it('takes a text and somebody it is from, and nothing it does not know', async () => {
      const wrong = [{ text: ' ' }, { text: 'x'.repeat(10_001) }, { userId: undefined }, { userId: 'anonymous' }, { email: 'nobody' }, { subject: 'x' }, { deviceId: 'dev_1' }, { source: 'x'.repeat(61) }, { attributes: { a: {} } }];
      for (const over of wrong) expect(errorCode(await onBehalf(over)), JSON.stringify(over).slice(0, 60)).toBe('validation_failed');
      expect(await h.ctx.db.$count(supportConversationTags)).toBe(0);
      expect(await h.ctx.db.$count(supportConversations)).toBe(1);
    });
  });

  it('answers the matrix for each role and each key (section 7.3)', async () => {
    const viewer = await addMember(h, s, 'vic', 'viewer');
    const all = async (call: Call) => {
      const of = (await s.openAs()).conversation.id;
      const proposed = await call('PUT', `/conversations/${of}/proposal`, { markdown: 'x', lastSeen: 1 });
      const answers = [
        proposed,
        await call('GET', `/conversations/${proposed.statusCode === 200 ? of : id}/proposal`),
        await call('POST', `/conversations/${of}/proposal/send`, { createdAt: proposed.json().createdAt ?? new Date(), lastSeen: 1 }),
        await call('DELETE', `/conversations/${id}/proposal`),
        await start(call, { userId: `u-${of}` }),
        await call('POST', '/conversations', { from: 'person', text: 'x', userId: 'u' }),
        await call('POST', `/conversations/${of}/messages`, { text: 'x' }),
      ];
      return answers.map((answer) => (answer.statusCode < 300 ? answer.statusCode : errorCode(answer)));
    };
    const readable = () => ok(propose());
    await readable();
    expect(await all(viewer.call)).toEqual(['forbidden', 200, 'forbidden', 'forbidden', 'forbidden', 'forbidden', 'forbidden']);
    expect(await all(ana.call)).toEqual([200, 200, 201, 204, 201, 'insufficient_scope', 'insufficient_scope']);
    await readable();
    expect(await all(byAdmin)).toEqual([200, 200, 201, 204, 201, 'insufficient_scope', 'insufficient_scope']);
    await readable();
    expect(await all(byKey)).toEqual([200, 200, 'insufficient_scope', 204, 'key_replies_disabled', 201, 201]);
    expect(await all((method, path, body) => withKey(h.app, s.key, method, `${s.base}${path}`, body))).toEqual(Array(7).fill('insufficient_scope'));
  });
});
