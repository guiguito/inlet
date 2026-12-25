import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ClientRead } from '@inlet/shared/support-core';
import { storagePurgeQueue, supportActivity, supportConversations, supportConversationTags, supportDatabaseMemberships, supportDatabases, supportDevices, supportDrafts, supportEntries, supportEntryColumns, supportParticipants, supportTags } from '../../src/db/schema.js';
import { solveSilent, wakeSnoozed } from '../../src/services/support/changes.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { releaseAssignments } from '../../src/services/support/assignments.js';
import { appendEntry, applyCause, lockConversation } from '../../src/services/support/timeline.js';
import { pruneUploads } from '../../src/services/support/uploads.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { addMember, message, setupSupport, type Call, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** What a member changes in a conversation: SU-010 to SU-019, SU-064, SU-087, SU-088. */

const SECOND = 1_000;
const DAY = 86_400_000;

describe('changing a conversation', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let ben: Member;
  /** The conversation most tests change, opened by a device. */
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

  const row = async (of = id) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, of)))[0]!;
  const set = (values: Partial<typeof supportConversations.$inferInsert>, of = id) => h.ctx.db.update(supportConversations).set(values).where(eq(supportConversations.id, of));
  const entries = (of = id) => h.ctx.db.select(supportEntryColumns).from(supportEntries).where(eq(supportEntries.conversationId, of)).orderBy(asc(supportEntries.position));
  const activities = async (of = id) => (await entries(of)).filter((entry) => entry.kind === 'activity').map(({ activityKind, details, userId }) => ({ kind: activityKind, details, userId }));
  const kinds = async (of = id) => (await activities(of)).map(({ kind }) => kind);
  const change = (patch: object, of = id, by: Member = ana) => by.call('PATCH', `/conversations/${of}`, patch);
  const ok = async (patch: object, of = id) => {
    const answer = await change(patch, of);
    if (answer.statusCode !== 204) throw new Error(answer.body);
  };
  const open = async (as: Proof = proof, over: Record<string, unknown> = {}, text = 'Other') => (await s.openAs(as, message(text, over))).conversation.id;
  const write = (of = id, text = 'Still there?', as = proof) => s.client('POST', `/conversations/${of}/messages`, message(text), as);
  const read = async (of = id, cursor?: string, as = proof) => (await s.client('GET', `/conversations/${of}${cursor ? `?cursor=${cursor}` : ''}`, undefined, as)).json() as ClientRead;
  const list = async () => (await s.client('GET', '/conversations', undefined, proof)).json();
  const reply = async (of = id, over: object = {}, by = ana) => {
    const answer = await by.call('POST', `/conversations/${of}/replies`, { markdown: 'Fixed', lastSeen: (await row(of)).lastPosition, assign: false, ...over });
    if (answer.statusCode !== 201) throw new Error(answer.body);
    return answer.json().id as string;
  };
  const undo = (entryId: string, of = id) => ana.call('POST', `/conversations/${of}/replies/${entryId}/undo`);
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11 * SECOND);
  const merge = (from: string, into: string, by = ana) => by.call('POST', `/conversations/${from}/merge`, { into });
  const merged = async (from: string, into: string) => {
    const answer = await merge(from, into);
    if (answer.statusCode !== 204) throw new Error(answer.body);
  };
  const tagsOf = async (of = id) =>
    (await h.ctx.db.select({ name: supportTags.name }).from(supportConversationTags).innerJoin(supportTags, eq(supportTags.id, supportConversationTags.tagId)).where(eq(supportConversationTags.conversationId, of)).orderBy(supportTags.name)).map(({ name }) => name);
  /** Until `count` transactions wait for a lock. */
  const blocked = async (count = 1) => {
    for (let i = 0; i < 400; i += 1) {
      const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows.length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('nothing waited');
  };
  const removeBen = () => asAdmin(h, 'DELETE', `${s.base}/members/${ben.id}`);
  const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

  describe('one conversation', () => {
    it('writes one activity for each thing that changed, and none for what did not (SU-016)', async () => {
      const patch = { state: 'waiting', assigneeId: ben.id, priority: 'urgent', subject: '  A better\nname ', tags: { add: ['Billing', 'iOS'] }, snooze: { untilReply: true } };
      await ok(patch);
      expect(await row()).toMatchObject({ state: 'waiting', assigneeId: ben.id, priority: 'urgent', subject: 'A better name', snoozedUntilReply: true });
      expect(await tagsOf()).toEqual(['Billing', 'iOS']);
      const written = await activities();
      expect(written).toEqual([
        { kind: 'state_changed', details: { from: 'new', to: 'waiting', cause: 'set_waiting' }, userId: ana.id },
        { kind: 'assigned', details: { from: null, to: ben.id }, userId: ana.id },
        { kind: 'priority_changed', details: { from: 'normal', to: 'urgent' }, userId: ana.id },
        { kind: 'subject_changed', details: { from: 'It crashes', to: 'A better name' }, userId: ana.id },
        { kind: 'tag_added', details: { tagId: expect.stringMatching(/^tag_/), name: 'Billing' }, userId: ana.id },
        { kind: 'tag_added', details: { tagId: expect.stringMatching(/^tag_/), name: 'iOS' }, userId: ana.id },
        { kind: 'snoozed', details: { untilReply: true }, userId: ana.id },
      ]);
      await ok(patch);
      await ok({ tags: { add: ['BILLING'], remove: ['nothing'] } });
      expect(await activities()).toEqual(written);
      expect(await h.ctx.db.$count(supportTags)).toBe(2);
      await ok({ tags: { remove: ['billing'] }, assigneeId: null, snooze: null });
      expect((await activities()).slice(written.length)).toMatchObject([
        { kind: 'assigned', details: { from: ben.id, to: null } },
        { kind: 'tag_removed', details: { name: 'Billing' } },
        { kind: 'snooze_ended' },
      ]);
    });

    it('refuses a change that is empty, unknown or out of bounds, and changes nothing', async () => {
      const wrong = [{}, { state: 'new' }, { priority: 'high' }, { subject: ' ' }, { subject: 'x'.repeat(201) }, { tags: { add: [' '] } }, { tags: { add: ['x'.repeat(51)] } }, { colour: 'red' }, { snooze: { until: 'tomorrow' } }, { snooze: { until: inDays(-1) } }, { snooze: { untilReply: false } }];
      for (const patch of wrong) expect(errorCode(await change(patch)), JSON.stringify(patch)).toBe('validation_failed');
      expect(await activities()).toEqual([]);
      expect(errorCode(await change({ state: 'open' }, 'cnv_none'))).toBe('conversation_not_found');
    });

    it('assigns only to a member who may reply, and makes a new one open (SU-014, SU-012)', async () => {
      const viewer = await addMember(h, s, 'vic', 'viewer');
      const outside = (await h.ctx.db.execute<{ id: string }>(sql`insert into users (id, email, password_hash, display_name) values ('usr_out', 'out@inlet.test', 'x', 'Out') returning id`)).rows[0]!;
      for (const assigneeId of [viewer.id, outside.id, 'usr_none']) expect(errorCode(await change({ assigneeId })), assigneeId).toBe('validation_failed');
      expect(await row()).toMatchObject({ state: 'new', assigneeId: null });
      await ok({ assigneeId: ben.id });
      expect(await row()).toMatchObject({ state: 'open', assigneeId: ben.id });
      expect(await activities()).toMatchObject([{ kind: 'assigned' }, { kind: 'state_changed', details: { cause: 'assigned' } }]);
      await ok({ state: 'waiting', assigneeId: null });
      await ok({ assigneeId: ana.id });
      expect((await row()).state).toBe('waiting');
    });

    it('holds as many tags as the deployment allows, and never two that differ by case (SU-005, SU-087)', async () => {
      await h.ctx.db.insert(supportTags).values(Array.from({ length: 199 }, (_, i) => ({ id: `tag_${i}`, supportDatabaseId: s.databaseId, name: `t${i}`, nameKey: `t${i}`, color: 'gray' as const })));
      const others = await Promise.all([open(), open(), open()]);
      const answers = await Promise.all(others.map((of, i) => change({ tags: { add: [['Last', 'LAST', 'last'][i]!, 't1'] } }, of)));
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([204, 204, 204]);
      expect(await h.ctx.db.$count(supportTags)).toBe(200);
      expect(errorCode(await change({ priority: 'urgent', tags: { add: ['One more'] } }))).toBe('support_limit_reached');
      expect((await row()).priority).toBe('normal');
    });

    it('tells the person the state and the subject, and nothing else (SU-039)', async () => {
      const { cursor } = await read();
      await ok({ assigneeId: ben.id, priority: 'urgent', tags: { add: ['x'] }, snooze: { untilReply: true } });
      expect(await read(id, cursor)).toMatchObject({ notModified: true });
      await ok({ state: 'solved', subject: 'Named' });
      expect((await read(id, cursor)).conversation).toMatchObject({ state: 'solved', subject: 'Named' });
    });

    it('is taken back with a reply only as far as nobody changed it since (SU-012)', async () => {
      await ok({ assigneeId: ben.id });
      const entryId = await reply();
      await ok({ assigneeId: ana.id, state: 'solved' });
      await undo(entryId);
      expect(await row()).toMatchObject({ state: 'solved', assigneeId: ana.id });
    });
  });

  describe('a snooze (SU-015)', () => {
    it('is refused of a solved conversation, and ends when it is solved', async () => {
      await ok({ snooze: { until: inDays(1) } });
      await ok({ state: 'solved' });
      expect(await row()).toMatchObject({ snoozedUntil: null, snoozedUntilReply: false });
      expect(await kinds()).toEqual(['snoozed', 'state_changed', 'snooze_ended']);
      expect(errorCode(await change({ snooze: { until: inDays(1) } }))).toBe('validation_failed');
      expect(errorCode(await change({ state: 'solved', snooze: { untilReply: true } }))).toBe('validation_failed');
      await ok({ state: 'open', snooze: { until: inDays(1) } });
      expect((await row()).snoozedUntil).not.toBeNull();
    });

    it.each([{ untilReply: true }, { until: new Date(Date.now() + DAY).toISOString() }])('ends at the message of the person, and not at a note: %j', async (snooze) => {
      await ok({ snooze });
      await ana.call('POST', `/conversations/${id}/notes`, { markdown: 'Hm' });
      expect(await row()).not.toMatchObject({ snoozedUntil: null, snoozedUntilReply: false });
      await write();
      expect(await row()).toMatchObject({ snoozedUntil: null, snoozedUntilReply: false });
    });

    it('ends at its time and not before: new stays new, waiting becomes open', async () => {
      const waiting = await open();
      await ok({ snooze: { until: inDays(1) } });
      await ok({ state: 'waiting', snooze: { until: inDays(1) } }, waiting);
      await ok({ snooze: { untilReply: true } }, await open());
      expect(await wakeSnoozed(h.ctx)).toBe(0);
      expect(await wakeSnoozed(h.ctx, Date.now() + DAY + SECOND)).toBe(2);
      expect(await row()).toMatchObject({ state: 'new', snoozedUntil: null });
      expect(await row(waiting)).toMatchObject({ state: 'open', snoozedUntil: null });
      expect((await activities(waiting)).slice(-2)).toEqual([{ kind: 'snooze_ended', details: { reason: 'time' }, userId: null }, { kind: 'state_changed', details: { from: 'waiting', to: 'open', cause: 'snooze_ended' }, userId: null }]);
      expect((await read(waiting)).conversation.state).toBe('open');
      expect(await wakeSnoozed(h.ctx, Date.now() + DAY + SECOND)).toBe(0);
    });
  });

  describe('solving by itself (SU-019)', () => {
    const days = (autoSolveDays: number | null) => h.ctx.db.update(supportDatabases).set({ autoSolveDays });
    const answered = async (of = id) => {
      await reply(of);
      await release();
      return (await row(of)).lastRepliedAt!.getTime();
    };

    it('solves after the days without an answer and not before, and tells the person only the state', async () => {
      const at = await answered();
      const { cursor } = await read();
      expect(await solveSilent(h.ctx, at + 100 * DAY)).toBe(0);
      await days(7);
      expect(await solveSilent(h.ctx, at + 7 * DAY - SECOND)).toBe(0);
      expect(await solveSilent(h.ctx, at + 7 * DAY + SECOND)).toBe(1);
      expect(await row()).toMatchObject({ state: 'solved', solvedAt: expect.any(Date) });
      expect((await activities()).at(-1)).toEqual({ kind: 'state_changed', details: { from: 'waiting', to: 'solved', cause: 'auto_solved' }, userId: null });
      expect(await read(id, cursor)).toMatchObject({ conversation: { state: 'solved', unread: 1 }, entries: [] });
      await write();
      expect((await row()).state).toBe('open');
      expect(await solveSilent(h.ctx, at + 100 * DAY)).toBe(0);
    });

    it('runs from the last reply, and from the day a member set it waiting when that is later', async () => {
      await days(7);
      const at = await answered();
      await set({ stateSince: new Date(at - 10 * DAY) });
      expect(await solveSilent(h.ctx, at + DAY)).toBe(0);
      await set({ stateSince: new Date(at + 10 * DAY) });
      expect(await solveSilent(h.ctx, at + 12 * DAY)).toBe(0);
      expect(await solveSilent(h.ctx, at + 17 * DAY + SECOND)).toBe(1);
    });

    it('leaves one that is snoozed, filtered, or has a reply on its way', async () => {
      await days(7);
      const [snoozed, filtered] = [await open(), await open()];
      let at = 0;
      for (const of of [id, snoozed, filtered]) at = await answered(of);
      await ok({ snooze: { untilReply: true } }, snoozed);
      await ana.call('POST', `/conversations/${filtered}/spam`);
      await reply();
      expect(await solveSilent(h.ctx, at + 8 * DAY)).toBe(0);
    });
  });

  describe('a member who may no longer reply (SU-014)', () => {
    const project = () => `/v1/projects/${s.projectId}/members`;
    const theirs = async (who: Member) => {
      const solved = await open();
      await ok({ assigneeId: who.id });
      await ok({ assigneeId: who.id, state: 'solved' }, solved);
      return solved;
    };
    const released = async (who: Member, solved: string, reason: string) => {
      expect(await row()).toMatchObject({ assigneeId: null, state: 'open' });
      expect((await activities()).at(-1)).toEqual({ kind: 'assigned', details: { from: who.id, to: null, reason }, userId: null });
      expect((await row(solved)).assigneeId).toBe(who.id);
      expect(await h.ctx.db.select().from(supportActivity).where(eq(supportActivity.kind, 'conversations_unassigned'))).toMatchObject([{ actorUserId: null, details: { count: 1, reason } }]);
    };

    it('loses what is not solved when demoted in the database', async () => {
      const solved = await theirs(ben);
      expect((await asAdmin(h, 'PUT', `${s.base}/members/${ben.id}`, { role: 'admin' })).statusCode).toBe(200);
      expect((await row()).assigneeId).toBe(ben.id);
      await asAdmin(h, 'PUT', `${s.base}/members/${ben.id}`, { role: 'viewer' });
      await released(ben, solved, 'role_changed');
    });

    it('and when removed from the database', async () => {
      const solved = await theirs(ben);
      await asAdmin(h, 'DELETE', `${s.base}/members/${ben.id}`);
      await released(ben, solved, 'access_removed');
    });

    it('and when removed from the project, or demoted in it', async () => {
      const cat = await addMember(h, s, 'cat', 'creator', 'project');
      const solved = await theirs(cat);
      await asAdmin(h, 'DELETE', `${project()}/${cat.id}`);
      await released(cat, solved, 'access_removed');
      await h.ctx.db.delete(supportActivity);

      const dan = await addMember(h, s, 'dan', 'creator', 'project');
      const second = await theirs(dan);
      await asAdmin(h, 'PATCH', `${project()}/${dan.id}`, { role: 'viewer' });
      await released(dan, second, 'role_changed');
    });

    it('and when an invitation they accept gives them less', async () => {
      const solved = await theirs(ben);
      const invitation = (await withKey(h.app, s.secretKey, 'POST', `${s.base}/invitations`, { role: 'viewer' })).json();
      const cookie = await signIn(h.app, 'ben@inlet.test', 'a-long-enough-password');
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, headers: { cookie }, payload: {} });
      await released(ben, solved, 'role_changed');
    });

    it('keeps them when the database still lets them reply', async () => {
      const cat = await addMember(h, s, 'cat', 'creator', 'project');
      await asAdmin(h, 'PUT', `${s.base}/members/${cat.id}`, { role: 'creator' });
      await theirs(cat);
      await asAdmin(h, 'PATCH', `${project()}/${cat.id}`, { role: 'viewer' });
      expect((await row()).assigneeId).toBe(cat.id);
    });

    it('is given nothing by who assigns, replies or takes back at that moment', async () => {
      for (let round = 0; round < 6; round += 1) {
        const eve = await addMember(h, s, `eve${round}`);
        const others = [await open(), await open()];
        await Promise.all([
          asAdmin(h, 'DELETE', `${s.base}/members/${eve.id}`),
          ...others.map((of) => change({ assigneeId: eve.id }, of)),
          eve.call('POST', `/conversations/${id}/replies`, { markdown: 'x', lastSeen: 100 }),
        ]);
        expect(await h.ctx.db.$count(supportConversations, and(eq(supportConversations.assigneeId, eve.id), ne(supportConversations.state, 'solved')))).toBe(0);
      }
      // Two replies on their way: the second would take the conversation the first gives back.
      const first = await reply(id, { assign: true });
      await reply(id, { assign: true }, ben);
      await set({ assigneeId: ana.id });
      await asAdmin(h, 'DELETE', `${s.base}/members/${ben.id}`);
      await undo(first);
      expect((await row()).assigneeId).toBeNull();
    });
  });

  describe('a solved conversation of a member who left', () => {
    const gone = { kind: 'assigned', userId: null };
    const theirs = async () => {
      await ok({ assigneeId: ben.id, state: 'solved' });
      await removeBen();
      expect((await row()).assigneeId).toBe(ben.id);
    };
    const freed = async (of = id) => {
      const now = await row(of);
      expect(now.assigneeId).toBeNull();
      expect(now.state).not.toBe('solved');
      expect((await activities(of)).filter(({ kind, userId }) => kind === 'assigned' && userId === null)).toEqual([{ ...gone, details: { from: ben.id, to: null, reason: 'access_removed' } }]);
    };

    it.each([
      ['the person writes', async () => void (await write())],
      ['a member opens it', async () => ok({ state: 'open' })],
      ['it is brought back from Filtered', async () => {
        await ana.call('POST', `/conversations/${id}/spam`);
        await ana.call('POST', `/conversations/${id}/restore`);
      }],
      ['one that waits is merged into it', async () => merged(await open(), id)],
      ['a member answers and leaves it to nobody', async () => void (await reply())],
    ])('is nobody’s when %s (SU-014)', async (_, act) => {
      await theirs();
      await act();
      await freed();
    });

    it('is nobody’s when the reply that solved it is taken back', async () => {
      await ok({ assigneeId: ben.id });
      const entryId = await reply(id, { then: 'solve' });
      await removeBen();
      expect((await undo(entryId)).statusCode).toBe(200);
      await freed();
    });

    it('is theirs again, as if nothing had been, when the reply that opened it is taken back', async () => {
      await theirs();
      const before = await activities();
      const entryId = await reply(id, { assign: true });
      expect((await row()).assigneeId).toBe(ana.id);
      await undo(entryId);
      expect(await row()).toMatchObject({ state: 'solved', assigneeId: ben.id });
      expect(await activities()).toEqual(before);
    });

    it('goes to who replied next, or to nobody, when the reply that opened it is taken back', async () => {
      const cat = await addMember(h, s, 'cat');
      for (const assign of [true, false]) {
        await h.ctx.db.delete(supportEntries).where(eq(supportEntries.kind, 'activity'));
        await set({ state: 'solved', solvedAt: new Date(), assigneeId: ben.id });
        if (assign) await removeBen();
        const first = await reply(id, { assign: true });
        const second = await reply(id, { assign }, cat);
        await undo(first);
        expect(await row()).toMatchObject({ state: 'waiting', assigneeId: assign ? cat.id : null });
        expect((await activities()).filter(({ kind }) => kind === 'assigned')).toEqual([
          { ...gone, details: { from: ben.id, to: null, reason: 'access_removed' } },
          ...(assign ? [{ kind: 'assigned', userId: cat.id, details: { from: null, to: cat.id } }] : []),
        ]);
        await cat.call('POST', `/conversations/${id}/replies/${second}/undo`);
        expect(await row()).toMatchObject({ state: 'solved', assigneeId: ben.id });
        expect(await activities()).toEqual([]);
      }
    });

    it('is nobody’s when they leave as it opens, whichever is first', async () => {
      await ok({ assigneeId: ben.id, state: 'solved' });
      let removal: ReturnType<typeof removeBen> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await applyCause(tx, await lockConversation(tx, s.databaseId, id), 'person_message', { kind: 'inlet' });
        removal = removeBen();
        await blocked();
      });
      expect((await removal!).statusCode).toBe(200);
      await freed();

      const cat = await addMember(h, s, 'cat');
      const other = await open();
      await ok({ assigneeId: cat.id, state: 'solved' }, other);
      await h.ctx.db.transaction(async (tx) => {
        await tx.delete(supportDatabaseMemberships).where(eq(supportDatabaseMemberships.userId, cat.id));
        await releaseAssignments(tx, s.projectId, cat.id);
        // It does not wait for them, or the two could wait for each other.
        expect((await write(other)).statusCode).toBe(201);
      });
      expect(await row(other)).toMatchObject({ state: 'open', assigneeId: null });
    });

    it('is not given to who leaves while another reply is taken back', async () => {
      const first = await reply(id, { assign: true });
      const second = await reply(id, { assign: true }, ben);
      let taking: ReturnType<typeof undo> | undefined;
      let removal: ReturnType<typeof removeBen> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        // Taking the first back stops here, after it has chosen who has the conversation.
        await tx.select({ id: supportEntries.id }).from(supportEntries).where(eq(supportEntries.id, second)).for('update');
        taking = undo(first);
        await blocked();
        removal = removeBen();
        await Promise.race([removal, blocked(2)]);
      });
      expect([(await taking!).statusCode, (await removal!).statusCode]).toEqual([200, 200]);
      expect((await row()).assigneeId).toBeNull();
    });
  });

  it('writes the departure after what was written while it waited', async () => {
    await ok({ assigneeId: ben.id });
    let removal: ReturnType<typeof removeBen> | undefined;
    await h.ctx.db.transaction(async (tx) => {
      const conversation = await lockConversation(tx, s.databaseId, id);
      removal = removeBen();
      await blocked();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await appendEntry(tx, conversation, { kind: 'note', author: { kind: 'user', id: ana.id }, text: 'x', markdown: 'x', limit: 100 });
    });
    await removal;
    const [note, departure] = (await entries()).slice(-2);
    expect([note!.kind, departure!.activityKind]).toEqual(['note', 'assigned']);
    expect(departure!.createdAt.getTime()).toBeGreaterThanOrEqual(note!.createdAt.getTime());
    expect((await row()).lastEntryAt).toEqual(departure!.createdAt);
  });

  describe('many at once (SU-088)', () => {
    const bulk = (ids: string[], patch: object, by: Call = ana.call) => by('POST', '/conversations/bulk', { ids, change: patch });

    it('takes 200, refuses 201, and reports those it could not change', async () => {
      const ids = await Promise.all(Array.from({ length: 199 }, () => open()));
      const all = [id, ...ids];
      const answer = await bulk(all, { state: 'open', assigneeId: ben.id, tags: { add: ['Outage'] } });
      expect(answer.json()).toEqual({ changed: 200, refused: [] });
      expect(await h.ctx.db.$count(supportConversations, and(eq(supportConversations.assigneeId, ben.id), eq(supportConversations.state, 'open')))).toBe(200);
      expect(await h.ctx.db.$count(supportConversationTags)).toBe(200);
      expect(errorCode(await bulk([...all, 'cnv_one_more'], { state: 'open' }))).toBe('validation_failed');

      await ok({ state: 'solved' });
      const partly = await bulk([id, ids[0]!, ids[0]!, 'cnv_none'], { snooze: { untilReply: true } });
      expect(partly.json()).toEqual({ changed: 1, refused: [{ id, code: 'validation_failed' }, { id: 'cnv_none', code: 'conversation_not_found' }] });
      expect((await row(ids[0])).snoozedUntilReply).toBe(true);
    }, 60_000);

    it('marks as spam, and refuses what is wrong for all of them at once', async () => {
      const other = await open();
      expect((await bulk([id, other], { spam: true })).json()).toEqual({ changed: 2, refused: [] });
      expect([(await row()).filteredReason, (await row(other)).filteredReason]).toEqual(['spam', 'spam']);
      for (const patch of [{}, { spam: false }, { subject: 'x' }, { priority: 'urgent' }, { assigneeId: 'usr_none' }, { snooze: { until: inDays(-1) } }]) {
        expect(errorCode(await bulk([id], patch)), JSON.stringify(patch)).toBe('validation_failed');
      }
    });
  });

  describe('merging (SU-017)', () => {
    it('refuses two people, a claimed user ID on either side, and itself', async () => {
      const [token, other] = [{ token: await s.token('u-1') }, { token: await s.token('u-2') }];
      const mine = await open(token);
      const claimed = await open({}, { userId: 'u-1' });
      const [a, b] = [mine, await open(other)];
      for (const [from, into] of [[a, b], [mine, claimed], [claimed, mine], [claimed, await open({}, { userId: 'u-1' })], [id, mine], [id, id]] as const) {
        expect(errorCode(await merge(from, into))).toBe('merge_refused');
      }
      expect(errorCode(await merge(id, 'cnv_none'))).toBe('conversation_not_found');
      expect(await h.ctx.db.$count(supportConversations, sql`merged_into is not null`)).toBe(0);
    });

    it('refuses a filtered one, on either side', async () => {
      const other = await open();
      await ana.call('POST', `/conversations/${other}/spam`);
      expect(errorCode(await merge(id, other))).toBe('validation_failed');
      expect(errorCode(await merge(other, id))).toBe('validation_failed');
    });

    it('moves the entries in order of time, unites the tags, and keeps the assignee and the subject', async () => {
      const token = { token: await s.token('u-1') };
      const [from, into] = [await open(token, {}, 'One'), await open(token, {}, 'Two')];
      await write(from, 'Three', token);
      await ana.call('POST', `/conversations/${into}/notes`, { markdown: 'Four' });
      await write(from, 'Five', token);
      await ok({ tags: { add: ['a', 'b'] }, assigneeId: ana.id }, from);
      await ok({ tags: { add: ['b', 'c'] }, assigneeId: ben.id }, into);
      const before = [await row(from), await row(into)] as const;
      await merged(from, into);

      const moved = await entries(into);
      expect(moved.filter(({ kind }) => kind !== 'activity').map(({ text }) => text)).toEqual(['One', 'Two', 'Three', 'Four', 'Five']);
      expect(moved.map(({ createdAt }) => createdAt.getTime())).toEqual(moved.map(({ createdAt }) => createdAt.getTime()).toSorted((a, b) => a - b));
      expect(new Set(moved.map(({ position }) => position)).size).toBe(moved.length);
      const after = await row(into);
      expect(Math.min(...moved.map(({ position }) => position))).toBeGreaterThan(Math.max(before[0].lastPosition, before[1].lastPosition));
      expect(after).toMatchObject({ assigneeId: ben.id, subject: 'Two', state: 'open', clientEpoch: 1, lastPosition: moved.at(-1)!.position, awaitingSince: before[0].awaitingSince, lastPersonAt: before[0].lastPersonAt });
      expect(await tagsOf(into)).toEqual(['a', 'b', 'c']);
      expect(await tagsOf(from)).toEqual([]);
      expect((await activities(into)).at(-1)).toEqual({ kind: 'merged', details: { from, number: before[0].number }, userId: ana.id });
      // It counts as nobody's any more.
      expect(await row(from)).toMatchObject({ mergedInto: into, state: 'solved', assigneeId: null, awaitingSince: null });
      expect(await entries(from)).toEqual([]);

      const seen = await read(from, undefined, token);
      expect(seen.conversation.id).toBe(into);
      expect(seen.entries.map(({ text }) => text)).toEqual(['One', 'Two', 'Three', 'Five']);
      const people = await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.conversationId, into));
      expect(people.map(({ isRequester }) => isRequester).toSorted()).toEqual([false, true]);
      // Its author is still known to the team.
      expect(moved.filter(({ kind }) => kind === 'message').every(({ participantId }) => people.some((one) => one.id === participantId))).toBe(true);
      expect((await s.client('GET', '/conversations', undefined, token)).json().conversations).toMatchObject([{ id: into }]);
    });

    it('starts a client over, whichever of the two it followed and whatever its cursor', async () => {
      const into = await open();
      await write(into, 'More');
      const cursors = [await read(id), await read(into)].map(({ cursor }) => cursor);
      await list();
      await merged(id, into);
      for (const [of, cursor] of [[id, cursors[0]], [into, cursors[1]], [into, cursors[0]]] as const) {
        expect(await read(of, cursor)).toMatchObject({ restart: true, conversation: { id: into }, entries: [{ text: 'It crashes' }, { text: 'Other' }, { text: 'More' }] });
      }
      const { cursor } = await read(into);
      await write(id, 'After');
      expect(await read(into, cursor)).toMatchObject({ restart: false, entries: [{ text: 'After' }] });
      const again = await open();
      await merged(into, again);
      expect(await read(into, cursor)).toMatchObject({ restart: true, conversation: { id: again } });
      expect((await row(again)).clientEpoch).toBe(2);
    });

    it('keeps what was read as read and what was not as unread', async () => {
      const into = await open();
      // Unread in the one, and later read in the other.
      await reply(into, { markdown: 'Unread' });
      await release();
      await reply(id, { markdown: 'Read' });
      await release();
      const { entries: before } = await read();
      await s.client('POST', `/conversations/${id}/read`, { position: before.at(-1)!.position }, proof);
      const old = (await read(into)).entries.at(-1)!.position;
      expect(await list()).toMatchObject({ unread: 1 });
      await merged(id, into);
      expect(await list()).toMatchObject({ unread: 1, conversations: [{ unread: 1 }] });
      // A position of before marks nothing: it is of another numbering.
      await s.client('POST', `/conversations/${into}/read`, { position: old }, proof);
      expect(await list()).toMatchObject({ unread: 1 });
      // Merged again, it still is.
      const last = await open();
      await merged(into, last);
      expect(await list()).toMatchObject({ unread: 1 });
      await s.client('POST', `/conversations/${last}/read`, { position: (await read(last)).entries.at(-1)!.position }, proof);
      expect(await list()).toMatchObject({ unread: 0 });
    });

    it('lets the requester see the images of both, and keeps their device', async () => {
      const upload = async () => (await s.upload(await png(), proof)).json().attachment.id as string;
      const [a, b] = [await upload(), await upload()];
      const [from, into] = [await open(proof, { attachmentIds: [a] }), await open(proof, { attachmentIds: [b] })];
      await merged(from, into);
      for (const image of [a, b]) expect((await s.client('GET', `/attachments/${image}`, undefined, proof)).statusCode).toBe(200);
      await h.ctx.db.update(supportDevices).set({ createdAt: new Date(Date.now() - 3 * DAY) });
      await pruneUploads(h.ctx, new Date());
      expect((await read(into)).entries.map(({ attachments }) => attachments.length)).toEqual([1, 1]);
      // Signing in takes the merged one along.
      const token = { token: await s.token('u-1') };
      expect((await s.client('GET', '/conversations', undefined, { ...proof, ...token })).json().conversations).toHaveLength(2);
      expect((await read(from, undefined, token)).entries).toHaveLength(2);
    });

    it('waits for the team, without a snooze, when either did; else changes nothing (SU-012)', async () => {
      const [quiet, solved] = [await open(), await open()];
      await reply(quiet);
      await release();
      await ok({ state: 'solved' }, solved);
      await merged(quiet, solved);
      expect(await row(solved)).toMatchObject({ state: 'solved', awaitingSince: null });
      const snoozed = await open();
      await reply(snoozed);
      await release();
      await ok({ snooze: { until: inDays(1) } }, snoozed);
      const { awaitingSince } = await row();
      await merged(id, snoozed);
      expect(await row(snoozed)).toMatchObject({ state: 'open', snoozedUntil: null, awaitingSince });
      expect(await kinds(snoozed)).toEqual(['state_changed', 'snoozed', 'merged', 'state_changed', 'snooze_ended']);
    });

    it('takes along the drafts and the mentions, loses no text, and never makes a note a reply', async () => {
      const into = await open();
      const draft = (by: Member, of: string, kind: string, markdown: string) => by.call('PUT', `/conversations/${of}/draft`, { kind, markdown });
      await draft(ana, id, 'note', 'SECRET');
      await draft(ana, into, 'reply', 'Hello');
      await draft(ben, id, 'reply', 'Moved');
      await ben.call('POST', `/conversations/${id}/notes`, { markdown: 'See', mentions: [ana.id] });
      await merged(id, into);
      const d = supportDrafts;
      expect(await h.ctx.db.select({ of: d.conversationId, userId: d.userId, kind: d.kind, markdown: d.markdown }).from(d).orderBy(d.markdown)).toEqual([
        { of: into, userId: ana.id, kind: 'note', markdown: 'Hello\n\nSECRET' },
        { of: into, userId: ben.id, kind: 'reply', markdown: 'Moved' },
      ]);
      const { rows } = await h.ctx.db.execute(sql`select e.conversation_id from support_mentions m join support_entries e on e.id = m.entry_id where m.seen_at is null`);
      expect(rows).toEqual([{ conversation_id: into }]);
    });

    it.each(['released', 'taken back'] as const)('does not announce a reply sent before it, which is then %s', async (then) => {
      const into = await open();
      await reply(into);
      await release();
      expect((await read(into)).conversation.state).toBe('answered');
      const entryId = await reply(id, { markdown: 'On its way' });
      await merged(id, into);
      // Of the first conversation the person knows nothing yet.
      expect(await read(into)).toMatchObject({ conversation: { state: 'open' }, entries: [{ kind: 'message' }, { kind: 'message' }, { kind: 'reply', text: 'Fixed' }] });
      if (then === 'released') {
        expect(await release()).toBe(1);
        expect((await read(into)).entries.at(-1)).toMatchObject({ text: 'On its way' });
        expect(await row(into)).toMatchObject({ lastRepliedAt: expect.any(Date) });
      } else {
        expect((await undo(entryId)).statusCode).toBe(200);
        expect(await row(into)).toMatchObject({ state: 'open', awaitingSince: expect.any(Date), snoozedUntil: null });
        expect((await entries(into)).some((entry) => entry.id === entryId)).toBe(false);
      }
    });

    it('leaves the target waiting for the team when its own reply is taken back', async () => {
      const [into, second] = [await open(), await open()];
      await reply(into);
      await release();
      await ok({ snooze: { until: inDays(1) } }, into);
      const entryId = await reply(into, { then: 'open' });
      await merged(id, into);
      expect((await read(into)).conversation.state).toBe('open');
      await undo(entryId, into);
      expect(await row(into)).toMatchObject({ state: 'open', snoozedUntil: null, awaitingSince: expect.any(Date) });

      // And one that had not answered anybody yet: the wait is of the first message of both.
      const { awaitingSince } = await row(second);
      const alone = await reply(second);
      const late = await open();
      // A later reply, which answered the other one only.
      await reply(late);
      await merged(late, second);
      await undo(alone, second);
      expect(await row(second)).toMatchObject({ state: 'open', awaitingSince });
    });

    it('refuses a reply written before it, though nobody but the sender has written (SU-082)', async () => {
      const into = await open();
      // As one the team opened: what the person wrote is gone, and a merge is all that happened.
      for (const of of [id, into]) await reply(of);
      await h.ctx.db.delete(supportEntries).where(eq(supportEntries.kind, 'message'));
      const lastSeen = [await row(id), await row(into)].map(({ lastPosition }) => lastPosition);
      await merged(id, into);
      for (const [i, of] of [id, into].entries()) {
        const refused = await ana.call('POST', `/conversations/${of}/replies`, { markdown: 'x', lastSeen: lastSeen[i] });
        expect(refused.json().error).toMatchObject({ code: 'conversation_changed', details: { conversationId: into } });
      }
    });

    it('counts what there is and not the positions, and refuses past the limit (SU-005)', async () => {
      const { limits } = h.ctx.env;
      h.ctx.env.limits = { ...limits, supportEntriesMax: 7 };
      try {
        const [a, b, full] = [await open(), await open(), await open()];
        for (let i = 0; i < 6; i += 1) await write(full, `${i}`);
        expect(errorCode(await merge(a, full))).toBe('support_limit_reached');
        expect(errorCode(await merge(full, a))).toBe('support_limit_reached');
        await write(b, 'b');
        await merged(a, b);
        // Five of seven, its two activities included, whatever number the last one has.
        expect(await entries(b)).toHaveLength(5);
        for (const text of ['5', '6']) expect((await write(b, text)).json().continues).toBeNull();
        expect((await write(b, '7')).json().continues).toBe(b);
      } finally {
        h.ctx.env.limits = limits;
      }
    });

    it('does not make a conversation continue itself (SU-013)', async () => {
      await set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * DAY), awaitingSince: null });
      const next = (await write()).json().conversation.id;
      expect((await read(next)).conversation.continues).toBe(id);
      await merged(id, next);
      expect((await read(next)).conversation.continues).toBeNull();
    });

    it('follows what it continues past every conversation that was merged into it', async () => {
      const [a, b, last] = [id, await open(), await open()];
      await set({ continues: a }, b);
      await set({ continues: b }, last);
      await merged(a, last);
      expect((await row(last)).continues).toBe(b);
      await merged(b, last);
      expect((await row(last)).continues).toBeNull();

      // It names one that was merged into the other before; and what that one continued stays.
      const [root, old, from, into] = [await open(), await open(), await open(), await open()];
      await set({ continues: root }, old);
      await set({ continues: old }, into);
      await merged(old, from);
      await merged(from, into);
      expect((await row(into)).continues).toBe(root);
    });

    it('keeps a draft that is saved during it (SU-085)', async () => {
      const into = await open();
      let saving: ReturnType<Call> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await lockConversation(tx, s.databaseId, id);
        saving = ana.call('PUT', `/conversations/${id}/draft`, { kind: 'reply', markdown: 'Typed' });
        await blocked();
        await tx.update(supportConversations).set({ mergedInto: into }).where(eq(supportConversations.id, id));
      });
      expect((await saving!).statusCode).toBe(204);
      expect(await h.ctx.db.select().from(supportDrafts)).toMatchObject([{ conversationId: into, markdown: 'Typed' }]);
    });

    it('answers a repeated message that had opened a conversation as the first time (SU-013, SU-037)', async () => {
      const into = await open();
      await set({ state: 'solved', solvedAt: new Date(Date.now() - 31 * DAY), awaitingSince: null });
      const body = message('Again');
      const send = async (sent: object = body) => (await s.client('POST', `/conversations/${id}/messages`, sent, proof)).json();
      const first = await send();
      expect(first.continues).toBe(id);
      await merged(first.conversation.id, into);
      expect(await send()).toMatchObject({ continues: id, conversation: { id: into }, entry: { id: first.entry.id } });
      // One that was sent to a conversation opened nothing.
      const plain = message('Plain');
      const sent = (await s.client('POST', `/conversations/${into}/messages`, plain, proof)).json();
      expect((await s.client('POST', `/conversations/${into}/messages`, plain, proof)).json()).toMatchObject({ continues: null, entry: { id: sent.entry.id } });
    });

    it('loses no message and waits in no circle when people write, reply and merge at once', async () => {
      const ids = [id, await open(), await open(), await open()];
      const written = await Promise.all([
        ...ids.flatMap((of) => [write(of, `to ${of}`), write(of, `again ${of}`)]),
        merge(ids[0]!, ids[1]!), merge(ids[2]!, ids[1]!), merge(ids[1]!, ids[3]!), merge(ids[3]!, ids[0]!),
        ...ids.map((of) => change({ priority: 'urgent', tags: { add: ['x', 'y'] } }, of)),
        asAdmin(h, 'DELETE', `${s.base}/members/${ben.id}`),
      ]);
      expect(written.filter(({ statusCode }) => statusCode >= 500)).toEqual([]);
      expect(written.slice(8, 12).some(({ statusCode }) => statusCode === 204)).toBe(true);
      expect(written.slice(0, 8).every(({ statusCode }) => statusCode === 201)).toBe(true);
      expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.kind, 'message'))).toBe(12);
      const left = await h.ctx.db.select().from(supportConversations).where(sql`merged_into is null`);
      for (const one of left) expect((await entries(one.id)).at(-1)!.position).toBe(one.lastPosition);
    });
  });

  describe('deleting (SU-018)', () => {
    it('removes the entries and the files, asks for the number, and leaves the client nothing', async () => {
      const image = (await s.upload(await png(), proof)).json().attachment.id;
      const from = await open(proof, { attachmentIds: [image] });
      await merged(from, id);
      const remove = (confirm: string, of = id, call = (body: object) => asAdmin(h, 'DELETE', `${s.base}/conversations/${of}`, body)) => call({ confirm });
      expect(errorCode(await remove('2'))).toBe('confirmation_mismatch');
      expect(errorCode(await remove('2', from))).toBe('conversation_not_found');
      expect(errorCode(await ana.call('DELETE', `/conversations/${id}`, { confirm: '1' }))).toBe('forbidden');
      expect((await remove('1')).statusCode).toBe(204);
      expect(await h.ctx.db.$count(supportEntries)).toBe(0);
      expect(await h.ctx.db.$count(storagePurgeQueue)).toBe(1);
      for (const of of [id, from]) expect(errorCode(await s.client('GET', `/conversations/${of}`, undefined, proof))).toBe('conversation_not_found');
      expect(await h.ctx.db.select().from(supportActivity).where(eq(supportActivity.kind, 'conversation_deleted'))).toMatchObject([{ actorUserId: expect.any(String), details: { number: 1 } }]);
      expect(errorCode(await remove('1'))).toBe('conversation_not_found');
    });
  });

  it('answers the matrix for each role and each key (section 7.3)', async () => {
    const viewer = await addMember(h, s, 'vic', 'viewer');
    const byKey = (key: string): Call => (method, path, body) => withKey(h.app, key, method, `${s.base}${path}`, body);
    const all = async (call: Call) => {
      const into = await open();
      const answers = [
        await call('PATCH', `/conversations/${into}`, { state: 'open' }),
        await call('POST', '/conversations/bulk', { ids: [into], change: { state: 'waiting' } }),
        await call('POST', `/conversations/${await open()}/merge`, { into }),
        await call('DELETE', `/conversations/${into}`, { confirm: String((await row(into)).number) }),
      ];
      return answers.map((answer) => (answer.statusCode < 300 ? answer.statusCode : errorCode(answer)));
    };
    expect(await all(viewer.call)).toEqual(['forbidden', 'forbidden', 'forbidden', 'forbidden']);
    expect(await all(ana.call)).toEqual([204, 200, 204, 'forbidden']);
    expect(await all((method, path, body) => asAdmin(h, method, `${s.base}${path}`, body))).toEqual([204, 200, 204, 204]);
    expect(await all(byKey(s.secretKey))).toEqual([204, 200, 'insufficient_scope', 204]);
    expect(await all(byKey(s.key))).toEqual(Array(4).fill('insufficient_scope'));
  });
});
