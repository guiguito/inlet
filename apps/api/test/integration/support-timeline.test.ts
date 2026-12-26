import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/index.js';
import { supportConversations, supportEntries, supportEntryColumns, type SupportConversationRow } from '../../src/db/schema.js';
import {
  appendActivity,
  appendEntry,
  applyCause,
  createConversation,
  endSnooze,
  lockConversation,
  lockForMerge,
  releaseEntry,
  type NewConversation,
  type NewEntry,
} from '../../src/services/support/timeline.js';
import { asAdmin, createProject } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';

/**
 * The timeline of a support conversation (Customer Support SU-005, SU-010 to SU-016, SU-039, SU-082,
 * SU-124, section 9.3): numbers and positions under load, what the person may see and when, the
 * limits, and the changes of state with their activity.
 */
describe('the timeline of a conversation', () => {
  let h: Harness;
  let base: string;
  let databaseId: string;
  const inTx = <T>(work: (tx: Db) => Promise<T>) => h.ctx.db.transaction(work);
  const person = { kind: 'person', participantId: 'prt_1' } as const;
  const ada = { kind: 'user', id: 'usr_ada' } as const;

  const opening = (over: Partial<NewConversation> = {}): NewConversation => ({ source: 'app', subject: 'Hello', requester: { deviceId: 'dev_1' }, limit: h.ctx.env.limits.supportConversationsMax, ...over });
  const open = async (over: Partial<NewConversation> = {}) => (await inTx((tx) => createConversation(tx, databaseId, opening(over)))).conversation;
  const message = (over: Partial<Extract<NewEntry, { kind: 'message' }>> = {}): NewEntry => ({ kind: 'message', participantId: 'prt_1', text: 'It crashes', limit: h.ctx.env.limits.supportEntriesMax, ...over });
  const reply = (over: Partial<Extract<NewEntry, { kind: 'reply' }>> = {}): NewEntry => ({
    kind: 'reply', author: ada, authorName: 'Ada', text: 'Thanks', markdown: '**Thanks**', leavesAt: new Date(Date.now() - 1), limit: h.ctx.env.limits.supportEntriesMax, ...over,
  });
  /** Each call a transaction of its own, under the lock, as every caller writes. */
  const locked = <T>(id: string, work: (tx: Db, conversation: SupportConversationRow) => Promise<T>) => inTx(async (tx) => work(tx, await lockConversation(tx, databaseId, id)));
  const append = (id: string, entry: NewEntry) => locked(id, (tx, conversation) => appendEntry(tx, conversation, entry));
  const read = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const entries = (id: string) => h.ctx.db.select(supportEntryColumns).from(supportEntries).where(eq(supportEntries.conversationId, id)).orderBy(asc(supportEntries.position));
  /** Another database of the same project. */
  const otherDatabase = async (): Promise<string> => {
    const { projectId } = (await asAdmin(h, 'GET', base)).json();
    return (await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: 'Other' })).json().id;
  };
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const code = (work: Promise<unknown>) => work.then(() => 'no error', (error: { code?: string }) => error.code);

  beforeAll(async () => {
    h = await createHarness({ INLET_SUPPORT_ENTRIES_MAX: '100' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    const project = await createProject(h);
    databaseId = (await asAdmin(h, 'POST', `/v1/projects/${project}/support-databases`, { name: 'Support' })).json().id;
    base = `/v1/support-databases/${databaseId}`;
  });

  describe('opening', () => {
    it('numbers fifty conversations opened at once from 1 to 50 without a gap', async () => {
      const opened = await Promise.all(upTo(50).map(() => open()));
      expect(opened.map(({ number }) => number).sort((a, b) => a - b)).toEqual(upTo(50));
    });

    it('takes no number for an opening that is rolled back', async () => {
      const failed = inTx(async (tx) => {
        await createConversation(tx, databaseId, opening());
        throw new Error('no');
      });
      await expect(failed).rejects.toThrow('no');
      expect((await open()).number).toBe(1);
    });

    it('stores its requester and its context', async () => {
      const context = { app: { version: '2.1' } };
      const { conversation, requester } = await inTx((tx) =>
        createConversation(tx, databaseId, opening({ context, appVersion: '2.1', attributes: { plan: 'pro' }, requester: { userId: 'u1', userIdVerified: true, email: 'A@b.co', emailCertainty: 'vouched' } })),
      );
      expect(conversation).toMatchObject({ state: 'new', priority: 'normal', firstContext: context, latestContext: context, appVersion: '2.1', attributes: { plan: 'pro' }, lastPosition: 0, awaitingSince: null });
      expect(requester).toMatchObject({ conversationId: conversation.id, supportDatabaseId: databaseId, isRequester: true, userId: 'u1', userIdVerified: true, readClientPosition: 0 });
    });

    it('refuses the conversation past the limit, which one that is filtered neither meets nor fills (SU-005, SU-041)', async () => {
      await open({ limit: 2 });
      await open({ limit: 2, filteredReason: 'held' });
      await open({ limit: 2 });
      expect(await code(open({ limit: 2 }))).toBe('support_limit_reached');
      const held = await open({ limit: 2, filteredReason: 'held' });
      expect(held).toMatchObject({ number: 4, filteredAt: expect.any(Date) });
    });

    it('answers support_database_not_found for a database that is gone', async () => {
      expect(await code(inTx((tx) => createConversation(tx, 'sup_none', opening())))).toBe('support_database_not_found');
    });
  });

  describe('the lock', () => {
    it('finds a conversation in its own database only', async () => {
      const { id } = await open();
      const other = await otherDatabase();
      expect(await code(inTx((tx) => lockConversation(tx, other, id)))).toBe('conversation_not_found');
      expect(await code(inTx((tx) => lockConversation(tx, 'sup_none', id)))).toBe('support_database_not_found');
      expect(await code(inTx((tx) => lockConversation(tx, databaseId, 'cnv_none')))).toBe('conversation_not_found');
    });

    it('leads from a merged conversation to the one that took it (SU-017)', async () => {
      const [first, second] = [await open(), await open()];
      await h.ctx.db.update(supportConversations).set({ mergedInto: second.id }).where(eq(supportConversations.id, first.id));
      expect(await locked(first.id, async (_tx, { id }) => id)).toBe(second.id);
    });

    it('leads there when the merge happens while it waits', async () => {
      const [first, second] = [await open(), await open()];
      let waiting!: Promise<string>;
      await inTx(async (tx) => {
        await lockConversation(tx, databaseId, first.id);
        waiting = locked(first.id, async (_tx, { id }) => id);
        await blocked();
        await tx.update(supportConversations).set({ mergedInto: second.id }).where(eq(supportConversations.id, first.id));
      });
      expect(await waiting).toBe(second.id);
    });

    it('follows a chain of merges to its end, and finds nothing when that was deleted', async () => {
      const [a, b, c, d] = [await open(), await open(), await open(), await open()];
      await link(h.ctx.db, a, b);
      await link(h.ctx.db, b, c);
      await link(h.ctx.db, c, d);
      expect(await locked(a.id, async (_tx, { id }) => id)).toBe(d.id);
      await h.ctx.db.delete(supportConversations).where(eq(supportConversations.id, d.id));
      expect(await code(locked(a.id, async () => 'found'))).toBe('conversation_not_found');
    });

    it('locks for a merge the two conversations the IDs lead to, and tells when they are one', async () => {
      const [a, b, c] = [await open(), await open(), await open()];
      await link(h.ctx.db, a, b);
      const pair = (from: string, into: string) => inTx(async (tx) => Object.values(await lockForMerge(tx, databaseId, from, into)).map(({ id }) => id));
      expect(await pair(a.id, c.id)).toEqual([b.id, c.id]);
      expect(await pair(c.id, a.id)).toEqual([c.id, b.id]);
      expect(await pair(a.id, b.id)).toEqual([b.id, b.id]);
      expect(await code(pair(a.id, 'cnv_none'))).toBe('conversation_not_found');
      const other = await otherDatabase();
      expect(await code(inTx((tx) => lockForMerge(tx, other, a.id, c.id)))).toBe('conversation_not_found');
    });

    it('lets two merges that meet through a link follow one another', async () => {
      const [a, c, d] = [await open(), await open(), await open()];
      await link(h.ctx.db, a, d);
      let second!: Promise<string[]>;
      await inTx(async (tx) => {
        const { from, into } = await lockForMerge(tx, databaseId, a.id, c.id);
        second = merge(c.id, d.id);
        await blocked();
        await link(tx, from, into);
      });
      // The first merged D into C: nothing is left to the second.
      expect(await second).toEqual([c.id, c.id]);
    });

    it('lets a writer reach the end when the next conversation is merged while it holds the last', async () => {
      const [a, b, c] = [await open(), await open(), await open()];
      let writing!: Promise<string>;
      await inTx(async (second) => {
        await inTx(async (first) => {
          await link(first, a, b);
          writing = locked(a.id, async (_tx, { id }) => id);
          await blocked();
          await lockForMerge(second, databaseId, b.id, c.id);
        });
        // The writer now holds A, and waits for B.
        await blocked();
        await link(second, b, c);
      });
      expect(await writing).toBe(c.id);
    });

    it('lets a transaction that holds a conversation open another while a merge waits for it (SU-013)', async () => {
      const [a, b] = [await open(), await open()];
      let merging!: Promise<string[]>;
      const opened = await locked(a.id, async (tx) => {
        merging = merge(a.id, b.id);
        await blocked();
        return createConversation(tx, databaseId, opening({ continues: a.id }));
      });
      expect(opened.conversation.number).toBe(3);
      expect(await merging).toEqual([a.id, b.id]);
    });

    it('settles merges and messages in every direction at once, without a deadlock or a lost message', async () => {
      for (let round = 0; round < 5; round++) {
        const ids = (await Promise.all(upTo(5).map(() => open()))).map(({ id }) => id);
        const pairs = ids.flatMap((from) => ids.filter((into) => into !== from).map((into) => [from, into] as const));
        const reached = await Promise.all(pairs.flatMap(([from, into]) => [merge(from, into).then(() => null), append(from, message()).then((entry) => entry.id)]));
        expect(reached.filter(Boolean)).toHaveLength(pairs.length);
        expect(new Set(await Promise.all(ids.map((id) => locked(id, async (_tx, found) => found.id)))).size).toBe(1);
      }
    });

    it('lets a write end before its database is deleted, without a deadlock', async () => {
      const { id } = await open();
      let deleting!: ReturnType<typeof asAdmin>;
      await locked(id, async (tx, conversation) => {
        deleting = asAdmin(h, 'DELETE', base, { confirm: 'Support' });
        await blocked();
        await appendEntry(tx, conversation, message());
      });
      expect((await deleting).statusCode).toBeLessThan(300);
      expect(await h.ctx.db.$count(supportEntries)).toBe(0);
    });

    const link = (tx: Db, from: { id: string }, into: { id: string }) => tx.update(supportConversations).set({ mergedInto: into.id }).where(eq(supportConversations.id, from.id));
    /** What Task 10's merge does with its two rows, as far as the locks go. */
    const merge = (fromId: string, intoId: string) =>
      inTx(async (tx) => {
        const { from, into } = await lockForMerge(tx, databaseId, fromId, intoId);
        if (from.id !== into.id) await link(tx, from, into);
        return [from.id, into.id];
      });

    /** Until another connection waits for a lock. */
    async function blocked() {
      for (let tries = 0; tries < 200; tries++) {
        const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
        if (rows.length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('nothing waited');
    }
  });

  describe('entries', () => {
    it('gives fifty entries written at once to one conversation positions 1 to 50', async () => {
      const { id } = await open();
      await Promise.all(upTo(50).map((n) => append(id, message({ text: `Message ${n}` }))));
      const written = await entries(id);
      expect(written.map(({ position }) => position)).toEqual(upTo(50));
      expect(written.map(({ clientPosition }) => clientPosition)).toEqual(upTo(50));
      const times = written.map(({ createdAt }) => createdAt.getTime());
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(await read(id)).toMatchObject({ lastPosition: 50, lastClientPosition: 50, lastEntryAt: written[49]!.createdAt });
    });

    // Review Focus 2.
    it('gives a reply its client position when it is released, after a message written meanwhile', async () => {
      const { id } = await open();
      await append(id, message());
      const sent = await append(id, reply());
      const meanwhile = await append(id, message({ text: 'Never mind' }));
      expect([sent.position, meanwhile.position]).toEqual([2, 3]);
      expect([meanwhile.clientPosition, sent.clientPosition]).toEqual([2, null]);
      const now = new Date();
      const released = await locked(id, (tx, conversation) => releaseEntry(tx, conversation, sent.id, now));
      expect(released).toMatchObject({ position: 2, clientPosition: 3, releasedAt: now });
      expect((await read(id)).lastClientPosition).toBe(3);
    });

    it('releases a reply once, when it is due, and nothing else', async () => {
      const { id } = await open();
      const now = new Date();
      const due = await append(id, reply());
      const later = await append(id, reply({ leavesAt: new Date(now.getTime() + 10_000) }));
      const note = await append(id, { kind: 'note', author: ada, text: 'Hm', markdown: 'Hm', limit: 100 });
      const release = (entryId: string) => locked(id, (tx, conversation) => releaseEntry(tx, conversation, entryId, now));
      const twice = await Promise.all([release(due.id), release(due.id)]);
      expect(twice.map((entry) => entry?.clientPosition ?? null).sort()).toEqual([1, null]);
      expect([await release(later.id), await release(note.id)]).toEqual([null, null]);
      expect((await read(id)).lastClientPosition).toBe(1);
    });

    it('gives a note and an activity no client position, which the table refuses too (SU-039)', async () => {
      const { id } = await open();
      const note = await append(id, { kind: 'note', author: ada, text: 'Hm', markdown: 'Hm', limit: 100 });
      await locked(id, (tx, conversation) => appendActivity(tx, conversation, ada, 'snooze_ended'));
      expect((await entries(id)).map(({ kind, clientPosition, text }) => [kind, clientPosition, text])).toEqual([['note', null, 'Hm'], ['activity', null, null]]);
      await expect(h.ctx.db.update(supportEntries).set({ clientPosition: 1 }).where(eq(supportEntries.id, note.id))).rejects.toMatchObject({ cause: { constraint: 'support_entries_client_sees' } });
    });

    it('refuses the entry past the limit with support_limit_reached, and still takes an activity', async () => {
      const { id } = await open();
      await locked(id, async (tx, conversation) => {
        for (const _ of upTo(100)) await appendEntry(tx, conversation, message());
      });
      expect(await code(append(id, message()))).toBe('support_limit_reached');
      expect((await read(id)).lastPosition).toBe(100);
      // Or a full conversation could never be solved.
      expect(await locked(id, (tx, conversation) => applyCause(tx, conversation, 'set_solved', ada))).toMatchObject({ state: 'solved', lastPosition: 101 });
    });

    it('stores a client message ID once for its author (SU-037)', async () => {
      const { id } = await open();
      const sent = { authorKey: 'device:dev_1', clientMessageId: 'm1', clientPayloadHash: 'h' };
      expect(await append(id, message({ sent }))).toMatchObject(sent);
      await expect(append(id, message({ sent }))).rejects.toMatchObject({ cause: { constraint: 'support_entries_client_message_idx' } });
      await append(id, message({ sent: { ...sent, authorKey: 'device:dev_2' } }));
      expect((await entries(id)).map(({ position }) => position)).toEqual([1, 2]);
    });

    it('is found by a word of its text, without stemming (SU-111)', async () => {
      const { id } = await open();
      await append(id, message({ text: 'The payments crash' }));
      const found = (word: string) => h.ctx.db.$count(supportEntries, sql`${supportEntries.search} @@ websearch_to_tsquery('simple', ${word})`);
      expect([await found('PAYMENTS'), await found('payment')]).toEqual([1, 0]);
    });
  });

  describe('what a message of the person does', () => {
    it('starts the wait once, and keeps when they last wrote (SU-124)', async () => {
      const { id } = await open();
      const first = await append(id, message());
      const second = await append(id, message());
      expect(await read(id)).toMatchObject({ awaitingSince: first.createdAt, lastPersonAt: second.createdAt });
    });

    it('ends a snooze, with an activity of theirs, and a note does not (SU-015)', async () => {
      for (const snooze of [{ snoozedUntil: new Date(Date.now() + 60_000) }, { snoozedUntilReply: true }]) {
        const { id } = await open();
        await h.ctx.db.update(supportConversations).set(snooze).where(eq(supportConversations.id, id));
        await append(id, { kind: 'note', author: ada, text: 'Hm', markdown: 'Hm', limit: 100 });
        expect(await read(id)).toMatchObject(snooze);
        await append(id, message());
        expect(await read(id)).toMatchObject({ snoozedUntil: null, snoozedUntilReply: false, lastPosition: 3 });
        expect((await entries(id)).slice(1)).toMatchObject([{ kind: 'message' }, { kind: 'activity', activityKind: 'snooze_ended', participantId: 'prt_1' }]);
      }
    });
  });

  describe('changes of state', () => {
    it('writes state, state_since, solved_at and the count of reopenings, with one activity', async () => {
      const { id } = await open();
      await append(id, message());
      const cause = (of: Parameters<typeof applyCause>[2], actor: Parameters<typeof applyCause>[3]) => locked(id, (tx, conversation) => applyCause(tx, conversation, of, actor));

      const solved = await cause('set_solved', ada);
      expect(solved).toMatchObject({ state: 'solved', solvedAt: solved.stateSince, timesReopened: 0, awaitingSince: null });
      expect(solved.stateSince.getTime()).toBeGreaterThan(solved.createdAt.getTime());
      const reopened = await cause('person_message', person);
      expect(reopened).toMatchObject({ state: 'open', solvedAt: solved.solvedAt, timesReopened: 1 });
      // A cause that changes nothing says nothing.
      expect(await cause('person_message', person)).toEqual(reopened);
      expect(await read(id)).toEqual(reopened);

      expect((await entries(id)).slice(1)).toMatchObject([
        { kind: 'activity', activityKind: 'state_changed', userId: 'usr_ada', details: { from: 'new', to: 'solved', cause: 'set_solved' } },
        { kind: 'activity', activityKind: 'state_changed', participantId: 'prt_1', details: { from: 'solved', to: 'open', cause: 'person_message' } },
      ]);
      expect(reopened.lastPosition).toBe(3);
    });

    it('ends the snooze of a conversation it solves (SU-015)', async () => {
      const { id } = await open();
      await h.ctx.db.update(supportConversations).set({ snoozedUntilReply: true }).where(eq(supportConversations.id, id));
      expect(await locked(id, (tx, conversation) => applyCause(tx, conversation, 'set_solved', { kind: 'key', id: 'crd_1' }))).toMatchObject({ state: 'solved', snoozedUntilReply: false });
      expect(await entries(id)).toMatchObject([{ activityKind: 'state_changed', credentialId: 'crd_1' }, { activityKind: 'snooze_ended', credentialId: 'crd_1' }]);
      // Once ended, nothing more to say.
      await locked(id, (tx, conversation) => endSnooze(tx, conversation, { kind: 'inlet' }));
      expect(await entries(id)).toHaveLength(2);
    });

    it('keeps the row its caller holds up to date from one write to the next', async () => {
      const { id } = await open();
      await locked(id, async (tx, conversation) => {
        await appendEntry(tx, conversation, message());
        await applyCause(tx, conversation, 'assigned', ada);
        await appendActivity(tx, conversation, { kind: 'inlet' }, 'state_changed', { by: 'test' });
        const [stored] = await tx.select().from(supportConversations).where(eq(supportConversations.id, id));
        expect(conversation).toEqual(stored);
        expect(conversation).toMatchObject({ state: 'open', lastPosition: 3 });
      });
    });
  });

  it('counts the conversations a deletion takes, and those that wait for the team (SU-004)', async () => {
    await open();
    const answered = await open();
    await locked(answered.id, (tx, conversation) => applyCause(tx, conversation, 'reply', ada));
    const taken = await open();
    await locked(taken.id, (tx, conversation) => applyCause(tx, conversation, 'assigned', ada));
    await open({ filteredReason: 'held' });
    expect((await asAdmin(h, 'GET', `${base}/deletion-impact`)).json()).toMatchObject({ conversations: 4, waitingForTeam: 2, attachments: 0 });
  });
});
