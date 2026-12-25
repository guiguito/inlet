import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ClientRead } from '@inlet/shared/support-core';
import { supportAttachments, supportConversations, supportDevices, supportDrafts, supportEntries, supportEntryColumns, supportMentions, supportParticipants } from '../../src/db/schema.js';
import { requireSupportDatabase } from '../../src/services/access.js';
import { releaseDueReplies, sendReply, type ReplyInput } from '../../src/services/support/replies.js';
import { applyCause, updateConversation } from '../../src/services/support/timeline.js';
import { startSupportWorker } from '../../src/services/support/worker.js';
import { errorCode, withKey } from '../setup/api.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { addMember, everyClientAnswer, message, setupSupport, type Call, type Member, type SupportSetup } from '../setup/support.js';

/** The team's side of a conversation: replies with their ten seconds, notes, drafts (Customer Support SU-012, SU-014, SU-080 to SU-086, SU-124). */

const SECOND = 1_000;
const DAY = 86_400_000;
const NOT_MODIFIED = { notModified: true };

describe('replies, notes and drafts', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let ben: Member;
  /** The conversation most tests answer, opened by a device. */
  let id: string;
  let secret: string;

  const member = (name: string, role?: string) => addMember(h, s, name, role);

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    [ana, ben] = [await member('ana'), await member('ben')];
    const opened = await s.openAs();
    [id, secret] = [opened.conversation.id, opened.participantSecret!];
  });

  const later = (ms: number) => {
    const at = Date.now() + ms;
    h.ctx.now = () => at;
    return at;
  };
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11 * SECOND);
  const row = async (of = id) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, of)))[0]!;
  const set = (values: Partial<typeof supportConversations.$inferInsert>, of = id) => h.ctx.db.update(supportConversations).set(values).where(eq(supportConversations.id, of));
  const entries = (of = id) => h.ctx.db.select(supportEntryColumns).from(supportEntries).where(eq(supportEntries.conversationId, of)).orderBy(asc(supportEntries.position));
  const kinds = async () => (await entries()).map((entry) => entry.activityKind ?? entry.kind);
  const lastSeen = async () => (await row()).lastPosition;
  const reply = async (by: Member, over: Partial<ReplyInput> = {}, of = id) => by.call('POST', `/conversations/${of}/replies`, { markdown: 'It is **fixed**', lastSeen: await lastSeen(), ...over });
  const sent = async (by: Member, over: Partial<ReplyInput> = {}): Promise<string> => {
    const answer = await reply(by, over);
    if (answer.statusCode !== 201) throw new Error(answer.body);
    return answer.json().id;
  };
  const undo = (by: Member, entryId: string) => by.call('POST', `/conversations/${id}/replies/${entryId}/undo`);
  const note = (by: Member, over: object = {}) => by.call('POST', `/conversations/${id}/notes`, { markdown: 'Ask **Ben**', ...over });
  const read = async (cursor?: string) => (await s.client('GET', `/conversations/${id}${cursor ? `?cursor=${cursor}` : ''}`, undefined, { secret })).json() as ClientRead;
  const list = async (cursor?: string) => (await s.client('GET', `/conversations${cursor ? `?cursor=${cursor}` : ''}`, undefined, { secret })).json();
  const write = (text = 'Still there?') => s.client('POST', `/conversations/${id}/messages`, message(text), { secret });
  const upload = async (by: Member | string, file?: Buffer): Promise<{ id: string }> => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file ?? (await png()))], { type: 'image/png' }), 'answer.png');
    const body = new Response(form);
    const payload = Buffer.from(await body.arrayBuffer());
    const headers = { 'content-type': body.headers.get('content-type')! };
    const answer = typeof by === 'string' ? await withKey(h.app, by, 'POST', `${s.base}/uploads`, payload, headers) : await h.app.inject({ method: 'POST', url: `${s.base}/uploads`, headers: { ...headers, cookie: await signIn(h.app, by.principal.kind === 'user' ? by.principal.email : '', 'a-long-enough-password') }, payload });
    if (answer.statusCode !== 201) throw new Error(answer.body);
    return answer.json();
  };
  /** Everything a taken back reply must give back. */
  const situation = async () => {
    const { state, stateSince, solvedAt, timesReopened, assigneeId, snoozedUntil, snoozedUntilReply, awaitingSince, firstRepliedAt, lastRepliedAt, lastEntryAt } = await row();
    return { state, stateSince, solvedAt, timesReopened, assigneeId, snoozedUntil, snoozedUntilReply, awaitingSince, firstRepliedAt, lastRepliedAt, lastEntryAt };
  };

  describe('sending (SU-082, SU-014)', () => {
    it('stores the source, its plain text and a name that is not the member’s, and tells the team it is leaving', async () => {
      const answer = await reply(ana, { markdown: 'It is **fixed**, see [this](https://a.co)' });
      expect(answer.statusCode).toBe(201);
      expect(answer.json()).toMatchObject({ kind: 'reply', position: 2, status: 'leaving', markdown: 'It is **fixed**, see [this](https://a.co)', text: 'It is fixed, see this (https://a.co)', shownName: 'Support', author: { kind: 'user', id: ana.id } });
      const [, stored] = await entries();
      expect(stored!.leavesAt!.getTime() - stored!.createdAt.getTime()).toBeGreaterThan(9.5 * SECOND);
      expect(await row()).toMatchObject({ state: 'waiting', awaitingSince: null, firstRepliedAt: null, lastRepliedAt: null });
    });

    it('lets one of two simultaneous replies through, and shows the other what changed (section 12)', async () => {
      const [a, b] = await Promise.all([reply(ana, { lastSeen: 1 }), reply(ben, { lastSeen: 1 })]);
      expect([a.statusCode, b.statusCode].toSorted()).toEqual([201, 409]);
      const lost = a.statusCode === 409 ? a : b;
      expect(lost.json().error).toMatchObject({ code: 'conversation_changed', details: { conversationId: id, entries: [expect.objectContaining({ kind: 'reply', status: 'leaving' })] } });
      // Having seen it, they may send theirs.
      expect((await reply(a.statusCode === 409 ? ana : ben)).statusCode).toBe(201);
    });

    it('is refused after a message, a note or a key’s note, and not after an activity', async () => {
      await s.asTeam(id, { databaseId: s.databaseId, kind: 'device', id: 'dev_x' }, (tx, conversation) => applyCause(tx, conversation, 'set_open', { kind: 'user', id: ben.id }));
      expect((await reply(ana, { lastSeen: 1 })).statusCode).toBe(201);
      const seen = await lastSeen();
      await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${id}/notes`, { markdown: 'From a key' });
      await write();
      const refused = await reply(ana, { lastSeen: seen });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.details.entries.map((entry: { kind: string; author: { kind: string } }) => [entry.kind, entry.author.kind])).toEqual([['note', 'key'], ['message', 'person']]);
    });

    it('is sent once for an idempotency key, which answers the first result whatever was written since', async () => {
      const body = { markdown: 'It is **fixed**', lastSeen: 1 };
      const send = (key: string, over: object = {}, by = ana) => by.call('POST', `/conversations/${id}/replies`, { ...body, ...over }, { 'idempotency-key': key });
      const answers = [...(await Promise.all([send('r1'), send('r1'), send('r1')])), await send('r1')];
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201, 201]);
      expect(new Set(answers.map(({ body: answer }) => answer)).size).toBe(1);
      await write('Too late?');
      await release();
      // As it is by now: it has left.
      expect((await send('r1')).json()).toMatchObject({ id: answers[0]!.json().id, status: 'sent' });
      expect((await kinds()).filter((kind) => kind === 'reply')).toHaveLength(1);
      // Another text, another outcome or another member is another request.
      for (const again of [await send('r1', { markdown: 'Other' }), await send('r1', { then: 'solve' }), await send('r1', {}, ben)]) expect(errorCode(again)).toBe('idempotency_key_reused');
      expect(errorCode(await send('r2'))).toBe('conversation_changed');
      // A refusal leaves no trace of the key.
      const seen = await lastSeen();
      expect((await send('r2', { lastSeen: seen })).statusCode).toBe(201);
      expect((await kinds()).filter((kind) => kind === 'reply')).toHaveLength(2);
    });

    it('is refused, as a draft is, when somebody else is signed in than the page was opened by', async () => {
      const as = { 'inlet-as': ben.id };
      expect(errorCode(await ana.call('POST', `/conversations/${id}/replies`, { markdown: 'Hi', lastSeen: 1 }, as))).toBe('signed_in_as_another');
      expect(errorCode(await ana.call('PUT', `/conversations/${id}/draft`, { kind: 'reply', markdown: 'Hi' }, as))).toBe('signed_in_as_another');
      expect(errorCode(await ana.call('GET', `/conversations/${id}`, undefined, as))).toBe('signed_in_as_another');
      expect(await kinds()).toEqual(['message']);
      expect(await h.ctx.db.$count(supportDrafts)).toBe(0);
      expect((await ana.call('PUT', `/conversations/${id}/draft`, { kind: 'reply', markdown: 'Hi' }, { 'inlet-as': ana.id })).statusCode).toBe(204);
    });

    it('never leaves again under its key once it was taken back, also when both meet', async () => {
      const send = (key: string, over: object = {}) => ana.call('POST', `/conversations/${id}/replies`, { markdown: 'Hi', lastSeen: 1, ...over }, { 'idempotency-key': key });
      const replies = async () => (await kinds()).filter((kind) => kind === 'reply');
      const first = (await send('u1')).json().id as string;
      expect((await undo(ana, first)).statusCode).toBe(200);
      for (const again of [await send('u1'), await send('u1'), await send('u1', { markdown: 'Other' })]) expect(errorCode(again)).toBe('already_taken_back');
      expect(await replies()).toEqual([]);
      for (let round = 0; round < 6; round += 1) {
        const there = (await send(`m${round}`)).json().id as string;
        const [undone, again] = await Promise.all([undo(ana, there), send(`m${round}`)]);
        expect(undone.statusCode).toBe(200);
        // The first answer, if it was asked before the undo; never a second reply.
        if (again.statusCode !== 201) expect(errorCode(again)).toBe('already_taken_back');
        expect(await replies()).toEqual([]);
      }
      // A new press has a new key.
      expect((await send('u2')).statusCode).toBe(201);
    });

    it('is sent once when its author presses twice, or tries again after a lost answer (section 10)', async () => {
      const answers = await Promise.all([reply(ana, { lastSeen: 1 }), reply(ana, { lastSeen: 1 })]);
      answers.push(await reply(ana, { lastSeen: 1 }));
      expect(answers.map((answer) => answer.statusCode).toSorted()).toEqual([201, 409, 409]);
      expect(errorCode(answers[2]!)).toBe('conversation_changed');
      await release();
      expect((await read()).entries.filter((entry) => entry.kind === 'reply')).toHaveLength(1);
      // So does a note of one's own that this page has not shown.
      const seen = await lastSeen();
      await note(ana);
      expect(errorCode(await reply(ana, { lastSeen: seen }))).toBe('conversation_changed');
    });

    it('is refused when the conversation it was written in was merged since, whose positions are others', async () => {
      const other = (await s.openAs({ secret }, message('Other'))).conversation.id;
      await set({ mergedInto: other });
      const refused = await reply(ana, { lastSeen: 1 });
      expect(refused.json().error).toMatchObject({ code: 'conversation_changed', details: { conversationId: other, before: null, entries: [{ text: 'Other' }] } });
    });

    it('says when more was written since than the 50 entries it shows, after a merge too', async () => {
      const seen = await lastSeen();
      const details = async (over: Partial<ReplyInput>, of = id) => (await reply(ana, over, of)).json().error.details as { before: number | null; entries: { position: number }[] };
      for (let i = 0; i < 50; i += 1) await write(`More ${i}`);
      expect(await details({ lastSeen: seen })).toMatchObject({ before: null, entries: { length: 50 } });
      await write('One too many');
      const many = await details({ lastSeen: seen });
      expect(many.entries).toHaveLength(50);
      expect(many.before).toBe(many.entries[0]!.position);
      const { entries: rest } = (await ana.call('GET', `/conversations/${id}?before=${many.before}`)).json();
      expect(rest.at(-1).text).toBe('More 0');
      // Of the whole conversation it is in now, since nothing there was read under these positions.
      const other = (await s.openAs({ secret }, message('Other'))).conversation.id;
      expect((await ana.call('POST', `/conversations/${other}/merge`, { into: id })).statusCode).toBe(204);
      const merged = await details({ lastSeen: 1 }, other);
      expect(merged).toMatchObject({ conversationId: id, entries: { length: 50 } });
      expect(merged.before).toBe(merged.entries[0]!.position);
    });

    it.each([['wait', 'waiting'], ['solve', 'solved'], ['open', 'open']] as const)('with %s makes the conversation %s, and ends the wait (SU-012, SU-124)', async (then, state) => {
      await sent(ana, { then });
      expect(await row()).toMatchObject({ state, awaitingSince: null });
    });

    it('assigns an unassigned conversation to who replies, unless told not to (SU-014)', async () => {
      await sent(ana, { assign: false });
      expect((await row()).assigneeId).toBeNull();
      await sent(ana);
      expect((await row()).assigneeId).toBe(ana.id);
      await sent(ben);
      expect((await row()).assigneeId).toBe(ana.id);
      expect((await entries()).filter((entry) => entry.activityKind === 'assigned')).toMatchObject([{ userId: ana.id, details: { from: null, to: ana.id } }]);
    });

    it('refuses an empty reply, one of 20,001 characters, and one with a {{name}} left in it (SU-086)', async () => {
      for (const markdown of ['', ' \n ', '```\n```', 'x'.repeat(20_001), 'Hi {{name}}', 'Hi {{ name | "there" }}', 'v{{appVersion}}']) {
        expect(errorCode(await reply(ana, { markdown })), markdown.slice(0, 30)).toBe('validation_failed');
      }
      expect(await kinds()).toEqual(['message']);
      expect((await reply(ana, { markdown: 'Write {{ other }} and {{first_name}}' })).statusCode).toBe(201);
      expect((await reply(ana, { markdown: 'x'.repeat(20_000) })).statusCode).toBe(201);
    });

    it('refuses one that reaches nobody, and takes one for a verified user (SU-065)', async () => {
      const claimed = { userId: 'u1', userIdVerified: false, deviceId: null };
      await h.ctx.db.update(supportParticipants).set(claimed);
      expect(errorCode(await reply(ana))).toBe('recipient_unreachable');
      await h.ctx.db.update(supportParticipants).set({ userIdVerified: true });
      expect((await reply(ana)).statusCode).toBe(201);
      // A device whose secret ended is nobody.
      const [device] = await h.ctx.db.update(supportDevices).set({ claimedAt: new Date() }).returning();
      await h.ctx.db.update(supportParticipants).set({ ...claimed, deviceId: device!.id });
      expect(errorCode(await reply(ana))).toBe('recipient_unreachable');
    });

    it('refuses one to a filtered conversation until it is brought back', async () => {
      await ana.call('POST', `/conversations/${id}/spam`);
      const refused = await reply(ana);
      expect(errorCode(refused)).toBe('validation_failed');
      expect(refused.json().error.message).toContain('Filtered');
      await ana.call('POST', `/conversations/${id}/restore`);
      expect((await reply(ana)).statusCode).toBe(201);
    });

    it('reaches a person who was blocked, who still reads', async () => {
      const [device] = await h.ctx.db.select().from(supportDevices);
      await ana.call('POST', '/blocks', { kind: 'device', value: device!.id });
      await sent(ana);
      await release();
      expect((await read()).entries).toHaveLength(2);
    });

    it('keeps which key prepared it (SU-150)', async () => {
      const access = await requireSupportDatabase(h.ctx.db, ana.principal, s.databaseId, 'creator');
      const view = await sendReply(h.ctx, access, ana.principal, id, { markdown: 'Hi', attachmentIds: [], then: 'wait', lastSeen: 1, assign: true }, { preparedBy: 'cred_1' });
      expect(view).toMatchObject({ preparedByCredentialId: 'cred_1', author: { kind: 'user', id: ana.id } });
    });
  });

  describe('the ten seconds', () => {
    it('shows a reply to the person after ten seconds and not before', async () => {
      const before = [await read(), await list()] as const;
      await sent(ana, { then: 'solve' });
      expect(await releaseDueReplies(h.ctx, Date.now() + 9 * SECOND)).toBe(0);
      expect(await read(before[0].cursor)).toMatchObject(NOT_MODIFIED);
      expect(await list(before[1].cursor)).toMatchObject(NOT_MODIFIED);
      const at = later(11 * SECOND);
      expect(await releaseDueReplies(h.ctx)).toBe(1);
      const after = await read(before[0].cursor);
      expect(after).toMatchObject({ conversation: { state: 'solved', unread: 1 }, entries: [{ kind: 'reply', author: 'Support', text: 'It is fixed', markdown: 'It is **fixed**', at: new Date(at).toISOString() }] });
      expect(await list(before[1].cursor)).toMatchObject({ unread: 1 });
      expect(await row()).toMatchObject({ firstRepliedAt: new Date(at), lastRepliedAt: new Date(at) });
    });

    it('tells the state from before until it leaves, whatever follows it (SU-039)', async () => {
      const shown = async () => (await read()).conversation.state;
      await sent(ana);
      expect(await shown()).toBe('open');
      await sent(ben, { then: 'solve' });
      expect(await shown()).toBe('open');
      await release();
      expect(await shown()).toBe('solved');
      // A reopening is not told ahead of its reply either.
      await sent(ana);
      expect(await shown()).toBe('solved');
      await write();
      expect(await shown()).toBe('open');
      await sent(ana);
      expect(await shown()).toBe('open');
      await release();
      expect(await shown()).toBe('answered');
    });

    it('does not tell that one closed for more than 30 days is being answered', async () => {
      await set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * DAY), awaitingSince: null });
      const { cursor } = await list();
      await sent(ana);
      expect((await list()).conversations[0]).toMatchObject({ state: 'solved', writable: false });
      expect(await list(cursor)).toMatchObject(NOT_MODIFIED);
      await release();
      expect((await list()).conversations[0]).toMatchObject({ state: 'answered', writable: true });
    });

    it.each(['released', 'taken back'] as const)('opens another conversation for who writes to one shown as closed, whether the reply is then %s (SU-013)', async (then) => {
      await set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * DAY), awaitingSince: null });
      const before = await situation();
      const entryId = await sent(ana);
      const answer = (await write()).json();
      expect(answer).toMatchObject({ continues: id, conversation: { continues: id, state: 'open' } });
      expect(answer.conversation.id).not.toBe(id);
      if (then === 'released') {
        await release();
        expect(await read()).toMatchObject({ conversation: { state: 'answered', writable: true }, entries: [{ kind: 'message' }, { kind: 'reply' }] });
      } else {
        await undo(ana, entryId);
        expect(await situation()).toEqual(before);
        expect(await kinds()).toEqual(['message']);
      }
    });

    it('keeps the order of the list until it leaves', async () => {
      const second = (await s.openAs({ secret }, message('Second'))).conversation.id;
      const order = async () => (await list()).conversations.map((one: { id: string }) => one.id);
      await sent(ana);
      expect(await order()).toEqual([second, id]);
      await release();
      expect(await order()).toEqual([id, second]);
    });

    it('returns nothing of a reply on its way on any client route (SU-039)', async () => {
      const image = await upload(ana);
      const entryId = await sent(ana, { markdown: 'LEAVING-TEXT', attachmentIds: [image.id], then: 'solve' });
      const answers = await everyClientAnswer(s, { secret }, id);
      for (const answer of answers) for (const hidden of [entryId, image.id, 'LEAVING-', ana.id, 'answered', 'solved"', '"unread":1']) expect(answer).not.toContain(hidden);
    });

    it('delivers a reply released after a message the person wrote meanwhile (Review Focus 2)', async () => {
      await sent(ana);
      await write();
      const { cursor } = await read();
      await release();
      expect((await read(cursor)).entries.map((entry) => entry.kind)).toEqual(['reply']);
      // They wrote after it was sent: the team has something to do again.
      expect(await row()).toMatchObject({ state: 'open', awaitingSince: expect.any(Date) });
    });

    it('sends once when the worker runs twice at the same instant', async () => {
      await sent(ana);
      await sent(ana, { markdown: 'And this' });
      const released = await Promise.all([release(), release(), release()]);
      expect(released.reduce((sum, count) => sum + count, 0)).toBe(2);
      expect((await read()).entries.map(({ position, text }) => [position, text])).toEqual([[1, 'It crashes'], [2, 'It is fixed'], [3, 'And this']]);
    });

    it('leaves an hour late when the server was down, though it was filtered meanwhile', async () => {
      await sent(ana);
      await ana.call('POST', `/conversations/${id}/spam`);
      const at = later(3_600 * SECOND);
      const stop = startSupportWorker(h.ctx);
      await stop();
      expect((await read()).entries[1]).toMatchObject({ kind: 'reply', at: new Date(at).toISOString() });
    });

    it('leaves from the conversation it was merged into', async () => {
      const entryId = await sent(ana);
      const other = (await s.openAs({ secret }, message('Other'))).conversation.id;
      // As a merge moves it (SU-017).
      await h.ctx.db.update(supportEntries).set({ conversationId: other, position: 2 }).where(eq(supportEntries.id, entryId));
      await set({ lastPosition: 2 }, other);
      await set({ mergedInto: other });
      expect(await release()).toBe(1);
      expect((await entries(other)).at(-1)).toMatchObject({ id: entryId, clientPosition: 2 });
    });

    it('goes with a deleted conversation, and keeps back no other', async () => {
      await sent(ana);
      const other = (await s.openAs({ secret }, message('Other'))).conversation.id;
      await reply(ana, { lastSeen: 1 }, other);
      await h.ctx.db.delete(supportConversations).where(eq(supportConversations.id, id));
      expect(await release()).toBe(1);
    });
  });

  describe('taking it back', () => {
    it('takes a reply back as if it never was: state, assignee, snooze and wait (SU-012)', async () => {
      await set({ snoozedUntil: new Date(Date.now() + DAY) });
      const [before, one] = [await situation(), await read()];
      for (const then of ['solve', 'wait', 'open'] as const) {
        const entryId = await sent(ana, { then });
        const answer = await undo(ana, entryId);
        expect([answer.statusCode, answer.json().markdown]).toEqual([200, 'It is **fixed**']);
        expect(await situation()).toEqual(before);
        expect(await kinds()).toEqual(['message']);
      }
      expect(await release()).toBe(0);
      expect(await read(one.cursor)).toMatchObject(NOT_MODIFIED);
    });

    it('gives a solved conversation back as it was, with its date and its count of reopenings', async () => {
      await sent(ana, { then: 'solve' });
      await release();
      const before = await situation();
      await undo(ana, await sent(ana));
      expect(await situation()).toEqual(before);
    });

    it('leaves open a conversation the person wrote to before the reply was taken back', async () => {
      const first = (await row()).awaitingSince;
      const entryId = await sent(ana);
      await write();
      await undo(ana, entryId);
      // The wait is of the first message no reply answered (SU-124).
      expect(await row()).toMatchObject({ state: 'open', assigneeId: null, awaitingSince: first });
      expect((await read()).entries).toHaveLength(2);
      // Nobody waited before this one, and somebody does now.
      await sent(ana);
      await release();
      const second = await sent(ana);
      await write();
      const { awaitingSince } = await row();
      await undo(ana, second);
      expect(awaitingSince).not.toBeNull();
      expect(await row()).toMatchObject({ state: 'open', awaitingSince });
    });

    it('leaves what a member decided meanwhile', async () => {
      const entryId = await sent(ana);
      const until = new Date(Date.now() + DAY);
      await s.asTeam(id, { databaseId: s.databaseId, kind: 'device', id: 'dev_x' }, async (tx, conversation) => {
        await updateConversation(tx, conversation, { assigneeId: ben.id });
        await applyCause(tx, conversation, 'set_solved', { kind: 'user', id: ben.id });
      });
      await undo(ana, entryId);
      expect(await row()).toMatchObject({ state: 'solved', assigneeId: ben.id, awaitingSince: null });
      const second = await sent(ana, { then: 'open' });
      await set({ snoozedUntil: until });
      await undo(ana, second);
      expect(await row()).toMatchObject({ snoozedUntil: until });
    });

    it('gives back no snooze once the person has written, with another reply after it or not (SU-015)', async () => {
      const until = new Date(Date.now() + DAY);
      await set({ snoozedUntil: until });
      const alone = await sent(ana, { then: 'solve' });
      await write();
      await undo(ana, alone);
      expect(await row()).toMatchObject({ state: 'open', snoozedUntil: null });

      await set({ snoozedUntil: until });
      const first = await sent(ana, { then: 'solve' });
      await write();
      const second = await sent(ben);
      await undo(ana, first);
      expect(await row()).toMatchObject({ state: 'waiting', snoozedUntil: null });
      await undo(ben, second);
      expect(await row()).toMatchObject({ state: 'open', snoozedUntil: null });

      // Nobody wrote: the first reply alone had ended it.
      await set({ snoozedUntil: until });
      const solved = await sent(ana, { then: 'solve' });
      const after = await sent(ben);
      await undo(ana, solved);
      expect(await row()).toMatchObject({ state: 'waiting', snoozedUntil: until });
      await undo(ben, after);
      expect(await row()).toMatchObject({ state: 'open', snoozedUntil: until });
    });

    it('begins the wait with what the person wrote after a member solved it meanwhile (SU-124)', async () => {
      const entryId = await sent(ana);
      await s.asTeam(id, { databaseId: s.databaseId, kind: 'device', id: 'dev_x' }, (tx, conversation) => applyCause(tx, conversation, 'set_solved', { kind: 'user', id: ben.id }));
      await write();
      const { awaitingSince } = await row();
      await undo(ana, entryId);
      expect(await row()).toMatchObject({ state: 'open', awaitingSince });
    });

    it('leaves no solution and no reopening of a Send and solve in the figures (SU-121)', async () => {
      const entryId = await sent(ana, { then: 'solve' });
      await write();
      await undo(ana, entryId);
      expect(await row()).toMatchObject({ state: 'open', solvedAt: null, timesReopened: 0 });
      const first = await sent(ana, { then: 'solve' });
      const second = await sent(ben);
      await undo(ana, first);
      expect(await row()).toMatchObject({ state: 'waiting', solvedAt: null, timesReopened: 0 });
      await undo(ben, second);
      expect(await row()).toMatchObject({ state: 'open', solvedAt: null, timesReopened: 0 });
    });

    it('keeps the solution of a second reply that solved it too', async () => {
      const first = await sent(ana, { then: 'solve' });
      await sent(ben, { then: 'solve' });
      await write();
      await undo(ana, first);
      expect(await row()).toMatchObject({ state: 'open', solvedAt: expect.any(Date), timesReopened: 1 });
    });

    const activities = async () => (await entries()).filter((entry) => entry.kind === 'activity').map(({ activityKind, userId, details }) => ({ activityKind, userId, details }));

    it('gives the change of state to the second reply that makes the same one (SU-016)', async () => {
      const first = await sent(ana, { assign: false });
      const second = await sent(ben, { assign: false });
      await undo(ana, first);
      expect(await activities()).toEqual([{ activityKind: 'state_changed', userId: ben.id, details: { from: 'new', to: 'waiting', cause: 'reply' } }]);
      await undo(ben, second);
      expect(await kinds()).toEqual(['message']);
    });

    it('assigns the conversation to who replied next, unless they said not to (SU-014)', async () => {
      const [first, second, third] = [await sent(ana), await sent(ben, { assign: false }), await sent(ben)];
      await undo(ana, first);
      expect((await row()).assigneeId).toBe(ben.id);
      expect((await activities()).filter((one) => one.activityKind === 'assigned')).toEqual([{ activityKind: 'assigned', userId: ben.id, details: { from: null, to: ben.id } }]);
      await undo(ben, third);
      expect((await row()).assigneeId).toBeNull();
      await undo(ben, second);
      expect(await kinds()).toEqual(['message']);
      const own = await sent(ana);
      await sent(ben, { assign: false });
      await undo(ana, own);
      expect((await row()).assigneeId).toBeNull();
    });

    it('leaves another reply that is on its way in force, whichever goes first', async () => {
      const before = await situation();
      for (const [firstBack, then, state] of [[true, 'solve', 'solved'], [true, 'wait', 'waiting'], [false, 'solve', 'waiting']] as const) {
        const a = await sent(ana);
        const b = await sent(ben, { then });
        const [one, two] = firstBack ? [[ana, a], [ben, b]] as const : [[ben, b], [ana, a]] as const;
        await undo(one[0], one[1]);
        expect((await row()).state).toBe(state);
        expect((await row()).awaitingSince).toBeNull();
        expect((await read()).conversation.state).toBe('open');
        await undo(two[0], two[1]);
        expect(await situation()).toEqual(before);
      }
    });

    it('makes a conversation it was merged into wait for the team again', async () => {
      const entryId = await sent(ana);
      const other = (await s.openAs({ secret }, message('Other'))).conversation.id;
      await h.ctx.db.update(supportEntries).set({ conversationId: other, position: 2 }).where(eq(supportEntries.id, entryId));
      await set({ lastPosition: 2, state: 'waiting', awaitingSince: null, assigneeId: ana.id }, other);
      await set({ mergedInto: other });
      expect((await undo(ana, entryId)).statusCode).toBe(200);
      expect(await row(other)).toMatchObject({ state: 'open', assigneeId: ana.id, awaitingSince: expect.any(Date) });
    });

    it('refuses to take back after release, and somebody else’s', async () => {
      const entryId = await sent(ana);
      expect(errorCode(await undo(ben, entryId))).toBe('forbidden');
      await release();
      expect(errorCode(await undo(ana, entryId))).toBe('reply_already_sent');
      expect(await kinds()).toContain('reply');
      const taken = await sent(ana);
      await undo(ana, taken);
      expect(errorCode(await undo(ana, taken))).toBe('not_found');
      const written = (await note(ana)).json().id;
      expect(errorCode(await undo(ana, written))).toBe('not_found');
    });

    it('has one outcome when it meets the release', async () => {
      for (let round = 0; round < 8; round += 1) {
        const entryId = await sent(ana, { markdown: `Round ${round}` });
        const [answer, released] = await Promise.all([undo(ana, entryId), release(), release()]);
        const back = answer.statusCode === 200;
        if (!back) expect(errorCode(answer)).toBe('reply_already_sent');
        expect((await entries()).some((entry) => entry.id === entryId)).toBe(!back);
        expect((await read()).entries.some((entry) => entry.text === `Round ${round}`)).toBe(!back);
        if (back) expect(released).toBe(0);
      }
    });

    it('returns its images to their author, who can send them again', async () => {
      const images = [(await upload(ana)).id, (await upload(ana)).id];
      const entryId = await sent(ana, { attachmentIds: images });
      await h.ctx.db.update(supportAttachments).set({ createdAt: new Date(Date.now() - 2 * 3_600 * SECOND) });
      expect((await undo(ana, entryId)).json().attachments.map((one: { id: string }) => one.id)).toEqual(images);
      expect((await reply(ana, { attachmentIds: images.toReversed() })).json().attachments.map((one: { id: string }) => one.id)).toEqual(images.toReversed());
    });
  });

  describe('images of the team', () => {
    it('go with a reply, ten at most and 10 MB in all, and belong to who uploaded them (SU-081)', async () => {
      const image = await upload(ana);
      expect(errorCode(await reply(ben, { attachmentIds: [image.id] }))).toBe('attachment_not_found');
      expect(errorCode(await reply(ana, { attachmentIds: Array.from({ length: 11 }, () => randomUUID()) }))).toBe('validation_failed');
      await h.ctx.db.update(supportAttachments).set({ bytes: 10 * 1024 * 1024 + 1 });
      expect(errorCode(await reply(ana, { attachmentIds: [image.id] }))).toBe('validation_failed');
      await h.ctx.db.update(supportAttachments).set({ bytes: 1_000 });
      await sent(ana, { attachmentIds: [image.id] });
      await release();
      expect((await read()).entries[1]!.attachments).toMatchObject([{ id: image.id }]);
    });
  });

  describe('notes (SU-085)', () => {
    it('keeps a note from the client and names mentioned members who can read the database', async () => {
      const viewer = await member('vic', 'viewer');
      const [outsider] = (await h.ctx.db.execute<{ id: string }>(sql`insert into users (id, email, password_hash, display_name) values ('usr_out', 'out@inlet.test', 'x', 'Out') returning id`)).rows;
      const { cursor } = await read();
      const image = await upload(ana);
      const answer = await note(ana, { markdown: 'Ask {{name}}, **Vic**', attachmentIds: [image.id], mentions: [viewer.id, viewer.id, outsider!.id, 'usr_none'] });
      expect(answer.statusCode).toBe(201);
      expect(answer.json()).toMatchObject({ kind: 'note', status: null, text: 'Ask {{name}}, Vic', mentions: [viewer.id], attachments: [{ id: image.id }] });
      expect(await h.ctx.db.select().from(supportMentions)).toMatchObject([{ userId: viewer.id, seenAt: null }]);
      expect(await row()).toMatchObject({ state: 'new', assigneeId: null, awaitingSince: expect.any(Date) });
      expect(await read(cursor)).toMatchObject(NOT_MODIFIED);
      expect(errorCode(await note(ana, { markdown: ' ' }))).toBe('validation_failed');
    });
  });

  describe('drafts (SU-085)', () => {
    const drafts = () => h.ctx.db.select({ userId: supportDrafts.userId, kind: supportDrafts.kind, markdown: supportDrafts.markdown }).from(supportDrafts).orderBy(supportDrafts.markdown);
    const save = (by: Member, markdown: string, kind = 'reply') => by.call('PUT', `/conversations/${id}/draft`, { kind, markdown });

    it('keeps a draft per person, and clears it when the reply is sent', async () => {
      await save(ana, 'A');
      expect((await save(ana, 'A1')).statusCode).toBe(204);
      await save(ben, 'B');
      expect(await drafts()).toEqual([{ userId: ana.id, kind: 'reply', markdown: 'A1' }, { userId: ben.id, kind: 'reply', markdown: 'B' }]);
      const entryId = await sent(ana, { markdown: 'A1' });
      expect(await drafts()).toMatchObject([{ userId: ben.id }]);
      // Taken back, it is a draft again, unless another was begun.
      await undo(ana, entryId);
      expect(await drafts()).toMatchObject([{ markdown: 'A1' }, { markdown: 'B' }]);
      const again = await sent(ana, { markdown: 'A2' });
      await save(ana, 'New one');
      await undo(ana, again);
      expect(await drafts()).toMatchObject([{ markdown: 'B' }, { markdown: 'New one' }]);
      expect((await ana.call('DELETE', `/conversations/${id}/draft`)).statusCode).toBe(204);
      await save(ben, '');
      expect(await drafts()).toEqual([]);
    });

    it('does not clear a note when a reply is sent, and finds no conversation of another database', async () => {
      await save(ana, 'For the team', 'note');
      await sent(ana);
      expect(await drafts()).toHaveLength(1);
      await note(ana);
      expect(await drafts()).toEqual([]);
      expect(errorCode(await ana.call('PUT', '/conversations/cnv_none/draft', { kind: 'reply', markdown: 'x' }))).toBe('conversation_not_found');
    });

    it('does not wait in a circle with a reply that is sent or taken back', async () => {
      for (let round = 0; round < 5; round += 1) {
        const entryId = await sent(ana);
        const answers = await Promise.all([save(ana, 'x'), undo(ana, entryId), save(ana, 'y')]);
        expect(answers.map((answer) => answer.statusCode)).toEqual([204, 200, 204]);
        await ana.call('DELETE', `/conversations/${id}/draft`);
      }
    });
  });

  it('answers the matrix for each role and each key (section 7.3)', async () => {
    const viewer = await member('vic', 'viewer');
    const byKey = (key: string): Call => (method, path, body) => withKey(h.app, key, method, `${s.base}${path}`, body);
    const all = async (call: Call) => {
      const [written, noted, saved, undone] = [
        await call('POST', `/conversations/${id}/replies`, { markdown: 'x', lastSeen: 100 }),
        await call('POST', `/conversations/${id}/notes`, { markdown: 'x' }),
        await call('PUT', `/conversations/${id}/draft`, { kind: 'reply', markdown: 'x' }),
        await call('POST', `/conversations/${id}/replies/ent_none/undo`),
      ];
      return [written, noted, saved, undone].map((answer) => (answer.statusCode < 300 ? answer.statusCode : errorCode(answer)));
    };
    expect(await all(viewer.call)).toEqual(['forbidden', 'forbidden', 'forbidden', 'forbidden']);
    expect(await all(ana.call)).toEqual([201, 201, 204, 'not_found']);
    expect(await all(byKey(s.secretKey))).toEqual(['key_replies_disabled', 201, 'insufficient_scope', 'not_found']);
    expect(await all(byKey(s.key))).toEqual(Array(4).fill('insufficient_scope'));
    expect((await upload(s.secretKey)).id).toMatch(/^sat_/);
  });
});
