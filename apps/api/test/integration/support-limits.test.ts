import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { storagePurgeQueue, supportActivity, supportAttachments, supportBlocks, supportConversations, supportDatabases, supportDevices, supportEntries } from '../../src/db/schema.js';
import { processScreenshot } from '../../src/lib/images.js';
import { credentialFor, isKnownCredential } from '../../src/services/config-delivery.js';
import { claimDevice } from '../../src/services/support/proof.js';
import { applyCause, lockConversation } from '../../src/services/support/timeline.js';
import { deleteWhole } from '../../src/services/support/triage.js';
import { startSupportWorker } from '../../src/services/support/worker.js';
import { asAdmin, createCredential, errorCode, withKey } from '../setup/api.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import * as pictures from '../setup/images.js';
import { countQueries, message, setupSupport, type Proof, type SupportSetup } from '../setup/support.js';

/** What a public key can do to a team's inbox (Customer Support SU-041, SU-063, SU-064, and the flood criteria of section 12). */

vi.mock('../../src/lib/images.js', { spy: true });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('limits, holding and blocks', () => {
  let h: Harness;
  let s: SupportSetup;
  let client: SupportSetup['client'];
  let picture: Buffer;
  let defaults: Harness['ctx']['env']['limits'];

  beforeAll(async () => {
    // Those of the platform stay off, or ten tests would sign in too often; the client routes read theirs at each request.
    h = await createHarness();
    h.ctx.env.INLET_DISABLE_RATE_LIMITS = false;
    defaults = { ...h.ctx.env.limits };
    picture = await pictures.png(60, 40);
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    Object.assign(h.ctx.env.limits, defaults);
    await h.reset();
    s = await setupSupport(h);
    client = s.client;
    vi.mocked(processScreenshot).mockClear();
  });

  const limit = (over: Partial<typeof defaults>) => Object.assign(h.ctx.env.limits, over);
  const rows = () => h.ctx.db.select().from(supportConversations).orderBy(supportConversations.number);
  const reasons = async () => (await rows()).map((row) => row.filteredReason);
  const countBy = async () => (await reasons()).reduce<Record<string, number>>((counts, reason) => ({ ...counts, [String(reason)]: (counts[String(reason)] ?? 0) + 1 }), {});
  const open = (proof: Proof = {}, over: Record<string, unknown> = {}) => client('POST', '/conversations', message('Hello', over), proof);
  const send = (id: string, proof: Proof, over: Record<string, unknown> = {}) => client('POST', `/conversations/${id}/messages`, message('More', over), proof);
  /** With the cursor of an earlier answer, one that is still remembered says only that nothing changed. */
  const list = async (proof: Proof, cursor?: string) => (await client('GET', `/conversations${cursor ? `?cursor=${cursor}` : ''}`, undefined, proof)).json();
  const image = async (proof: Proof) => (await s.upload(picture, proof)).json().attachment.id as string;
  const block = (kind: 'device' | 'user', value: string, note?: string) => asAdmin(h, 'POST', `${s.base}/blocks`, { kind, value, note });
  const blocks = async () => (await asAdmin(h, 'GET', `${s.base}/blocks`)).json() as { id: string; kind: string; value: string; note: string | null }[];
  const deviceIds = async () => (await h.ctx.db.select().from(supportDevices).orderBy(supportDevices.createdAt)).map((row) => row.id);
  const limited = (answer: LightMyRequestResponse) => {
    expect([answer.statusCode, errorCode(answer)]).toEqual([429, 'rate_limit_exceeded']);
    expect(Number(answer.headers['retry-after'])).toBeGreaterThan(0);
    return Number(answer.headers['retry-after']);
  };

  describe('too many at once', () => {
    it('holds what comes after a hundred, delays nobody with a token, and loses nothing (SU-041, section 12)', async () => {
      for (let i = 0; i < 120; i += 1) expect((await client('POST', '/conversations', message(`m${i}`))).statusCode).toBe(201);
      expect(await countBy()).toEqual({ null: 100, held: 20 });
      expect((await client('POST', '/conversations', message('mine'), { token: await s.token('u-1') })).statusCode).toBe(201);
      expect(await countBy()).toEqual({ null: 101, held: 20 });
      expect(await h.ctx.db.$count(supportEntries)).toBe(121);
    });

    it('takes a hundred in any hour, and new ones after it although the flood went on', async () => {
      limit({ supportAnonymousOpensPerHour: 1 });
      const start = Date.now();
      for (const minutes of [0, 30, 59, 66]) {
        h.ctx.now = () => start + minutes * MINUTE;
        await open();
      }
      expect(await reasons()).toEqual([null, 'held', 'held', null]);
    });

    it('answers a held one like any other, but keeps no image of it (SU-041)', async () => {
      limit({ supportAnonymousOpensPerHour: 1 });
      const { attachment, participantSecret } = (await s.upload(picture)).json();
      const first = (await open()).json();
      const proof = { secret: participantSecret as string };
      const body = message('Hello', { attachmentIds: [attachment.id] });
      const answer = await client('POST', '/conversations', body, proof);
      expect(answer.statusCode, answer.body).toBe(201);
      const held = answer.json();
      expect(await reasons()).toEqual([null, 'held']);
      const shape = ({ conversation, entry }: typeof held) => ({ ...conversation, id: 0, number: 0, createdAt: 0, lastEntry: 0, entry: { ...entry, id: 0, at: 0, messageId: 0 } });
      expect(shape(held)).toEqual(shape(first));
      expect(answer.body).not.toMatch(/held|filter/i);
      expect(held.entry.attachments).toEqual([]);
      expect((await client('POST', '/conversations', body, proof)).json()).toEqual(held);

      // Nor of what is added to it, once images are taken again; a person who then signs in is refused nothing.
      h.ctx.now = () => Date.now() + 2 * HOUR;
      const id: string = held.conversation.id;
      expect((await send(id, proof, { attachmentIds: [await image(proof)] })).json().entry.attachments).toEqual([]);
      expect(await h.ctx.db.$count(supportAttachments, eq(supportAttachments.position, 1))).toBe(0);
      const token = { token: await s.token('u-1') };
      await client('GET', '/conversations', undefined, { ...proof, ...token });
      expect((await send(id, token, { attachmentIds: [await image(token)] })).json().entry.attachments).toHaveLength(1);
      expect(await reasons()).toEqual([null, 'held']);
    });

    it('holds one that a message to a closed conversation opens', async () => {
      limit({ supportAnonymousOpensPerHour: 1 });
      const { conversation, participantSecret } = (await open()).json();
      const proof = { secret: participantSecret as string };
      await h.ctx.db.transaction(async (tx) => applyCause(tx, await lockConversation(tx, s.databaseId, conversation.id), 'set_solved', { kind: 'inlet' }));
      await h.ctx.db.update(supportConversations).set({ solvedAt: new Date(Date.now() - 31 * DAY) });
      expect((await send(conversation.id, proof)).json().continues).toBe(conversation.id);
      expect(await reasons()).toEqual([null, 'held']);
    });

    it('deletes the oldest held one past the bound, and counts it', async () => {
      limit({ supportAnonymousOpensPerHour: 1, supportHeldMax: 2 });
      for (let i = 0; i < 5; i += 1) await open();
      expect((await rows()).map((row) => [row.number, row.filteredReason])).toEqual([[1, null], [4, 'held'], [5, 'held']]);
      expect((await h.ctx.db.select().from(supportDatabases))[0]!.heldDeleted).toBe(2);
      // None of those counts toward SU-005.
      limit({ supportConversationsMax: 2 });
      expect((await open({ token: await s.token('u-1') })).statusCode).toBe(201);
      expect(errorCode(await open({ token: await s.token('u-2') }))).toBe('support_limit_reached');
    });
  });

  describe('images', () => {
    it('refuses the 301st of an hour without a token before it is read, and takes one with a token (section 12)', async () => {
      expect(defaults.supportAnonymousImagesPerHour).toBe(300);
      limit({ supportAnonymousImagesPerHour: 3 });
      const known = { secret: (await open()).json().participantSecret as string };
      for (let i = 0; i < 3; i += 1) expect((await s.upload(picture)).statusCode).toBe(201);
      vi.mocked(processScreenshot).mockClear();
      limited(await s.upload(picture));
      expect(processScreenshot).not.toHaveBeenCalled();
      expect((await s.upload(picture, { token: await s.token('u-1') })).statusCode).toBe(201);
      // Nor somebody whose conversation the team has, until it is filtered.
      expect((await s.upload(picture, known)).statusCode).toBe(201);
      await h.ctx.db.update(supportConversations).set({ filteredReason: 'spam', filteredAt: new Date() });
      limited(await s.upload(picture, known));
    });

    it('takes none from a stranger while conversations are held, and the text can still be sent', async () => {
      limit({ supportAnonymousOpensPerHour: 1 });
      const early = { secret: (await s.upload(picture)).json().participantSecret as string };
      await open();
      limited(await s.upload(picture));
      limited(await s.upload(picture, early));
      expect((await open(early)).statusCode).toBe(201);
    });
  });

  describe('the limits of one person', () => {
    it.each([['a device'], ['a user']])('refuses %s past each, with Retry-After, and nobody else', async (who) => {
      const body = message('Hello');
      const opened = (await client('POST', '/conversations', body, who === 'a user' ? { token: await s.token('u-1') } : {})).json();
      const proof: Proof = who === 'a user' ? { token: await s.token('u-1') } : { secret: opened.participantSecret };
      const id: string = opened.conversation.id;

      for (let i = 1; i < 5; i += 1) expect((await open(proof)).statusCode).toBe(201);
      expect(limited(await open(proof))).toBeLessThanOrEqual(3_600);
      for (let i = 0; i < 30; i += 1) expect((await send(id, proof)).statusCode).toBe(201);
      expect(limited(await send(id, proof))).toBeLessThanOrEqual(300);
      for (let i = 0; i < 60; i += 1) expect((await client('GET', '/conversations', undefined, proof)).statusCode).toBe(200);
      expect(limited(await client('GET', '/conversations', undefined, proof))).toBeLessThanOrEqual(60);
      limited(await client('GET', `/conversations/${id}`, undefined, proof));
      limited(await client('POST', `/conversations/${id}/read`, { position: 1 }, proof));
      limit({ supportUploadsPerHour: 2 });
      for (let i = 0; i < 2; i += 1) expect((await s.upload(picture, proof)).statusCode).toBe(201);
      limited(await s.upload(picture, proof));

      // A repeat of what was stored has its first answer, whatever was counted since.
      expect((await client('POST', '/conversations', body, proof)).json().entry.id).toBe(opened.entry.id);
      expect((await open()).statusCode).toBe(201);
      h.ctx.now = () => Date.now() + 61 * MINUTE;
      const later: Proof = who === 'a user' ? { token: await s.token('u-1') } : proof;
      expect((await open(later)).statusCode).toBe(201);
      expect((await send(id, later)).statusCode).toBe(201);
    });

    it('counts nothing that was not stored, and lets no two pass together', async () => {
      const lost = { attachmentIds: ['sat_gone'] };
      limit({ supportAnonymousOpensPerHour: 2 });
      const { conversation, participantSecret } = (await open()).json();
      const proof = { secret: participantSecret as string };
      for (let i = 0; i < 6; i += 1) {
        expect(errorCode(await open(proof, lost))).toBe('attachment_not_found');
        expect(errorCode(await open({}, lost))).toBe('attachment_not_found');
      }
      limit({ supportMessagesPerFiveMinutes: 1 });
      for (let i = 0; i < 2; i += 1) expect(errorCode(await send(conversation.id, proof, lost))).toBe('attachment_not_found');
      expect((await send(conversation.id, proof)).statusCode).toBe(201);
      // One of five is used, and one place of the inbox is free.
      const together = await Promise.all(Array.from({ length: 8 }, () => open(proof)));
      expect(together.map((answer) => answer.statusCode).sort()).toEqual([201, 201, 201, 201, 429, 429, 429, 429]);
      expect(await countBy()).toEqual({ null: 2, held: 3 });
    });

    it('counts for a user what their device did before they signed in', async () => {
      const secret = (await open()).json().participantSecret as string;
      for (let i = 0; i < 2; i += 1) await open({ secret });
      const token = await s.token('u-1');
      expect((await open({ secret, token })).statusCode).toBe(201);
      expect((await open({ token })).statusCode).toBe(201);
      limited(await open({ token }));
      limit({ supportUploadsPerHour: 1 });
      const other = (await s.upload(picture)).json().participantSecret as string;
      limited(await s.upload(picture, { secret: other, token }));
    });
  });

  describe('blocks (SU-064)', () => {
    it('refuses a blocked device and a blocked user when they write, and lets them read', async () => {
      const opened = (await open()).json();
      const token = await s.token('u-1');
      const mine = (await open({ token })).json();
      const [device] = await deviceIds();
      for (const [kind, value, proof, id] of [['device', device!, { secret: opened.participantSecret }, opened.conversation.id], ['user', 'u-1', { token }, mine.conversation.id]] as const) {
        // Both answers are remembered before the block.
        const seen = await list(proof);
        expect(seen.canWrite).toBe(true);
        const { cursor } = (await client('GET', `/conversations/${id}`, undefined, proof)).json();
        expect((await block(kind, value, ' Rude ')).statusCode).toBe(201);
        expect(await list(proof, seen.cursor)).toMatchObject({ canWrite: false, conversations: [{ id, writable: false }] });
        expect((await client('GET', `/conversations/${id}?cursor=${cursor}`, undefined, proof)).json().conversation.writable).toBe(false);
        for (const refused of [await open(proof), await send(id, proof), await s.upload(picture, proof)]) expect([refused.statusCode, errorCode(refused)]).toEqual([403, 'support_blocked']);
        expect((await client('POST', `/conversations/${id}/read`, { position: 1 }, proof)).statusCode).toBe(204);
      }
      expect(processScreenshot).not.toHaveBeenCalled();
      expect(await blocks()).toMatchObject([{ kind: 'user', value: 'u-1', note: 'Rude' }, { kind: 'device', value: device }]);
      // Again changes nothing, and lifting it is at once.
      const again = (await block('user', 'u-1')).json();
      expect(again).toMatchObject({ id: (await blocks())[0]!.id, note: 'Rude' });
      const { cursor } = await list({ token });
      expect((await asAdmin(h, 'DELETE', `${s.base}/blocks/${again.id}`)).statusCode).toBe(204);
      expect(errorCode(await asAdmin(h, 'DELETE', `${s.base}/blocks/${again.id}`))).toBe('not_found');
      expect((await list({ token }, cursor)).canWrite).toBe(true);
      expect((await send(mine.conversation.id, { token })).statusCode).toBe(201);
      // The log says what was done, and not to whom.
      const log = await h.ctx.db.select().from(supportActivity).orderBy(supportActivity.id);
      expect(log.map((row) => [row.kind, row.details, row.actorUserId !== null])).toEqual([['sender_blocked', { kind: 'device' }, true], ['sender_blocked', { kind: 'user' }, true], ['sender_unblocked', { kind: 'user' }, true]]);
      expect(JSON.stringify(log)).not.toContain('u-1');
    });

    it('believes a user ID that is only claimed for nothing', async () => {
      await block('user', 'u-1');
      expect((await open({}, { userId: 'u-1' })).statusCode).toBe(201);
    });

    it('blocks the user a blocked device signs in as, with the same note', async () => {
      const secret = (await open()).json().participantSecret as string;
      const [device] = await deviceIds();
      const { id } = (await block('device', device!, 'Rude')).json();
      const token = await s.token('u-1');
      expect((await list({ token })).canWrite).toBe(true);
      expect(errorCode(await open({ secret, token }))).toBe('support_blocked');
      expect(errorCode(await open({ token }))).toBe('support_blocked');
      expect((await list({ token })).canWrite).toBe(false);
      expect(await blocks()).toMatchObject([{ id, kind: 'user', value: 'u-1', note: 'Rude' }]);
    });

    it('does so for a device without a conversation, and for one whose user is blocked already', async () => {
      const token = await s.token('u-1');
      for (let i = 0; i < 2; i += 1) {
        const secret = (await s.upload(picture)).json().participantSecret as string;
        await block('device', (await deviceIds()).at(-1)!, `note ${i}`);
        const { canWrite, cursor } = await list({ token });
        expect(canWrite).toBe(i === 0);
        if (i === 0) expect((await list({ secret, token }, cursor)).canWrite).toBe(false);
        else await list({ secret, token });
        expect((await list({ token })).canWrite).toBe(false);
      }
      expect(await blocks()).toMatchObject([{ kind: 'user', value: 'u-1', note: 'note 0' }]);
      // Two by the team, and one by Inlet: the second time, the user was blocked already.
      expect((await h.ctx.db.select().from(supportActivity)).filter((row) => row.actorUserId === null)).toHaveLength(1);
    });

    it('blocks the user when the device had signed in before', async () => {
      const secret = (await open()).json().participantSecret as string;
      const token = await s.token('u-1');
      await list({ secret, token });
      expect((await block('device', (await deviceIds())[0]!)).json()).toMatchObject({ kind: 'user', value: 'u-1' });
      expect(errorCode(await open({ token }))).toBe('support_blocked');
      expect(errorCode(await block('device', 'dev_unknown'))).toBe('validation_failed');
    });

    it('blocks the user when the device is signing in at that moment', async () => {
      await open();
      const [device] = await deviceIds();
      let blocking: ReturnType<typeof block> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await claimDevice(tx, s.databaseId, device!, { databaseId: s.databaseId, kind: 'user', id: 'u-1' }, Date.now());
        blocking = block('device', device!);
        await setTimeout(300);
      });
      expect((await blocking!).json()).toMatchObject({ kind: 'user', value: 'u-1' });
    });

    it('answers the block there is when it comes at the moment the blocked device signs in', async () => {
      await open();
      const [device] = await deviceIds();
      const { id } = (await block('device', device!, 'Rude')).json();
      let blocking: ReturnType<typeof block> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await claimDevice(tx, s.databaseId, device!, { databaseId: s.databaseId, kind: 'user', id: 'u-1' }, Date.now());
        blocking = block('user', 'u-1');
        await setTimeout(300);
      });
      const answer = await blocking!;
      expect([answer.statusCode, answer.json()]).toMatchObject([201, { id, kind: 'user', note: 'Rude' }]);
      expect(await h.ctx.db.$count(supportActivity)).toBe(2);
    });

    it('follows a lost first message to the device that sends it again', async () => {
      const body = message('Hello');
      await client('POST', '/conversations', body);
      await block('device', (await deviceIds())[0]!);
      const secret = (await open()).json().participantSecret as string;
      // It was stored before the block, and has its answer.
      expect((await client('POST', '/conversations', body, { secret })).statusCode).toBe(201);
      expect(errorCode(await open({ secret }))).toBe('support_blocked');
      expect((await list({ secret })).canWrite).toBe(false);
    });

    it('holds at most as many as the operator allows', async () => {
      limit({ supportBlocksMax: 1 });
      await block('user', 'u-1');
      expect([(await block('user', 'u-1')).statusCode, errorCode(await block('user', 'u-2'))]).toEqual([201, 'support_limit_reached']);
    });
  });

  describe('Filtered (SU-063)', () => {
    const act = (id: string, what: 'spam' | 'restore') => asAdmin(h, 'POST', `${s.base}/conversations/${id}/${what}`);

    it('sets a conversation aside without a word to the person, keeps what they add, and brings it back as new', async () => {
      const { conversation, participantSecret } = (await open()).json();
      const proof = { secret: participantSecret as string };
      await h.ctx.db.transaction(async (tx) => applyCause(tx, await lockConversation(tx, s.databaseId, conversation.id), 'set_solved', { kind: 'inlet' }));
      const before = (await client('GET', `/conversations/${conversation.id}`, undefined, proof)).json();
      expect((await act(conversation.id, 'spam')).json()).toMatchObject({ id: conversation.id, state: 'solved', filteredReason: 'spam', filteredAt: expect.any(String) });
      expect((await client('GET', `/conversations/${conversation.id}`, undefined, proof)).json()).toEqual(before);
      expect((await send(conversation.id, proof)).json().continues).toBeNull();
      expect(await reasons()).toEqual(['spam']);
      expect((await act(conversation.id, 'restore')).json()).toEqual({ id: conversation.id, state: 'new', filteredReason: null, filteredAt: null });
      expect((await list(proof)).conversations[0].state).toBe('open');
      const kinds = async () => (await h.ctx.db.select().from(supportEntries).orderBy(supportEntries.position)).map((row) => row.activityKind);
      const after = await kinds();
      expect(after.filter((kind) => kind === 'filtered' || kind === 'restored')).toEqual(['filtered', 'restored']);
      await act(conversation.id, 'restore');
      expect(await kinds()).toEqual(after);
    });

    it('needs room to bring one back (SU-005)', async () => {
      const { conversation } = (await open()).json();
      await act(conversation.id, 'spam');
      await open();
      limit({ supportConversationsMax: 1 });
      expect(errorCode(await act(conversation.id, 'restore'))).toBe('support_limit_reached');
    });

    it('is deleted by the worker 30 days later, with its files', async () => {
      const proof = { token: await s.token('u-1') };
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) ids.push((await open(proof, { attachmentIds: [await image(proof)] })).json().conversation.id);
      await act(ids[0]!, 'spam');
      await act(ids[1]!, 'spam');
      await act(ids[1]!, 'restore');
      const [file] = await h.ctx.db.select().from(supportAttachments).orderBy(supportAttachments.createdAt);
      const pass = async (days: number) => {
        h.ctx.now = () => Date.now() + days * DAY;
        await startSupportWorker(h.ctx)();
        return (await rows()).map((row) => row.id);
      };
      expect(await pass(29)).toEqual(ids);
      h.ctx.now = Date.now;
      const { conversations, cursor } = await list(proof);
      expect(conversations).toHaveLength(3);
      expect(await pass(31)).toEqual(ids.slice(1));
      expect((await h.ctx.db.select().from(storagePurgeQueue)).map((row) => row.storageKey)).toEqual([file!.storageKey]);
      h.ctx.now = Date.now;
      expect((await list(proof, cursor)).conversations).toHaveLength(2);
    });
  });

  describe('deleting a whole conversation', () => {
    /** Three, the first merged into the second and the second into the third. */
    const chain = async () => {
      const proof = { token: await s.token('u-1') };
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) ids.push((await open(proof, { attachmentIds: [await image(proof)] })).json().conversation.id);
      for (const i of [0, 1]) await h.ctx.db.update(supportConversations).set({ mergedInto: ids[i + 1]! }).where(eq(supportConversations.id, ids[i]!));
      return ids;
    };

    it('takes those merged into it, and never one of them for itself', async () => {
      const ids = await chain();
      expect(await deleteWhole(h.ctx, s.databaseId, ids[0]!)).toBe(false);
      expect(await rows()).toHaveLength(3);
      expect(await deleteWhole(h.ctx, s.databaseId, ids[2]!, async () => false)).toBe(false);
      expect(await deleteWhole(h.ctx, s.databaseId, ids[2]!)).toBe(true);
      expect(await rows()).toEqual([]);
      expect(await h.ctx.db.$count(storagePurgeQueue)).toBe(3);
      expect(await deleteWhole(h.ctx, s.databaseId, ids[2]!)).toBe(false);
    });

    it('does not wait in a circle with a writer that holds a merged row', async () => {
      const ids = await chain();
      let deletion: Promise<boolean> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.select().from(supportConversations).where(eq(supportConversations.id, ids[0]!)).for('update');
        deletion = deleteWhole(h.ctx, s.databaseId, ids[2]!);
        await setTimeout(300);
        await tx.select().from(supportConversations).where(eq(supportConversations.id, ids[2]!)).for('update');
      });
      expect(await deletion).toBe(true);
    });
  });

  it('lets a Creator and a key block and bring back, and a Viewer look (section 7.3)', async () => {
    const { conversation } = (await open()).json();
    const member = async (role: string) => {
      const invitation = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/invitations`, { role })).json();
      const email = `${role}@inlet.test`;
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, payload: { email, password: 'a-long-enough-password' } });
      const cookie = await signIn(h.app, email, 'a-long-enough-password');
      return (method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) => h.app.inject({ method, url: `${s.base}${path}`, headers: { cookie }, ...(body ? { payload: body } : {}) });
    };
    const { secret } = await createCredential(h, s.projectId, 'secret');
    const byKey = (key: string) => (method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) => withKey(h.app, key, method, `${s.base}${path}`, body);
    const all = async (call: Awaited<ReturnType<typeof member>>) => {
      const listed = await call('GET', '/blocks');
      const made = await call('POST', '/blocks', { kind: 'user', value: `u-${randomUUID()}` });
      const lifted = await call('DELETE', `/blocks/${made.json().id ?? 'blk_x'}`);
      return [listed, made, lifted, await call('POST', `/conversations/${conversation.id}/spam`), await call('POST', `/conversations/${conversation.id}/restore`)].map((answer) => answer.statusCode);
    };
    expect(await all(await member('viewer'))).toEqual([200, 403, 403, 403, 403]);
    expect(await all(await member('creator'))).toEqual([200, 201, 204, 200, 200]);
    expect(await all(byKey(secret))).toEqual([200, 201, 204, 200, 200]);
    expect((await all(byKey(s.key))).every((status) => status === 401 || status === 403)).toBe(true);
    // A database is asked for with the block and with the conversation.
    const other = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Other' })).json().id as string;
    const { id } = (await block('user', 'u-1')).json();
    expect((await asAdmin(h, 'DELETE', `/v1/support-databases/${other}/blocks/${id}`)).statusCode).toBe(404);
    expect((await asAdmin(h, 'POST', `/v1/support-databases/${other}/conversations/${conversation.id}/spam`)).statusCode).toBe(404);
    expect(await h.ctx.db.$count(supportBlocks)).toBe(1);
  });
});

describe('limits by address, behind a trusted proxy (SU-041)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ INLET_DISABLE_RATE_LIMITS: 'false', INLET_TRUSTED_PROXIES: 'true', INLET_LIMIT_SUPPORT_PER_ADDRESS_PER_MINUTE: '60' });
  });
  afterAll(() => h.close());

  it('holds the eleventh of one address, and nothing of the others', async () => {
    const s = await setupSupport(h);
    const from = (address: string) => s.client('POST', '/conversations', message(), {}, { 'x-forwarded-for': address });
    for (let i = 0; i < 12; i += 1) expect((await from('198.51.100.1')).statusCode).toBe(201);
    await from('198.51.100.2');
    expect((await h.ctx.db.select().from(supportConversations).orderBy(supportConversations.number)).map((row) => row.filteredReason)).toEqual([...Array<null>(10).fill(null), 'held', 'held', null]);
  });

  it('takes the addresses of one IPv6 /64 for one', async () => {
    await h.reset();
    const s = await setupSupport(h);
    for (let i = 1; i <= 11; i += 1) expect((await s.client('POST', '/conversations', message(), {}, { 'x-forwarded-for': `2001:db8:0:7::${i}` })).statusCode).toBe(201);
    await s.client('POST', '/conversations', message(), {}, { 'x-forwarded-for': '2001:db8:0:8::1' });
    expect((await h.ctx.db.select().from(supportConversations).orderBy(supportConversations.number)).map((row) => row.filteredReason)).toEqual([...Array<null>(10).fill(null), 'held', null]);
  });

  it('still knows a key while it reads it again', async () => {
    const { key } = await setupSupport(h);
    await credentialFor(h.ctx, key);
    const again = credentialFor(h.ctx, key, Date.now() + 11_000);
    expect(isKnownCredential(key)).toBe(true);
    await again;
    expect(isKnownCredential(key)).toBe(true);
  });

  it('refuses requests past the ceiling, but none that a user token proves', async () => {
    await h.reset();
    const s = await setupSupport(h);
    const token = await s.token('u-1');
    const from = (address: string, proof: Proof = {}) => s.client('GET', '/conversations', undefined, proof, { 'x-forwarded-for': address });
    for (let i = 0; i < 60; i += 1) expect((await from('198.51.100.1')).statusCode).toBe(200);
    const refused = await from('198.51.100.1');
    expect([refused.statusCode, Number(refused.headers['retry-after']) > 0]).toEqual([429, true]);
    // A token that proves nothing is no way past it.
    for (const no of ['x', '', `${token}x`]) expect(errorCode(await from('198.51.100.1', { token: no }))).toBe('rate_limit_exceeded');
    expect((await from('198.51.100.1', { token })).statusCode).toBe(200);
    expect((await from('198.51.100.2')).statusCode).toBe(200);
    expect(errorCode(await from('198.51.100.2', { token: 'x' }))).toBe('user_token_invalid');

    // Nor do invented keys reach the database without end, and they keep out nobody whose key is known.
    const queries = countQueries(h);
    const invented = () => withKey(h.app, `${s.key.slice(0, -20)}${randomBytes(10).toString('hex')}`, 'GET', `${s.base}/client/conversations`, undefined, { 'inlet-user-token': token, 'x-forwarded-for': '198.51.100.1' });
    for (let i = 0; i < 90; i += 1) expect(errorCode(await invented())).toBe('rate_limit_exceeded');
    expect(queries()).toBeGreaterThan(0);
    const before = queries();
    for (let i = 0; i < 10; i += 1) await invented();
    expect(queries()).toBe(before);
    expect((await from('198.51.100.1', { token })).statusCode).toBe(200);
  });
});
