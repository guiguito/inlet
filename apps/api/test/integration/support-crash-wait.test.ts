import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@inlet/shared';
import type { ClientRead } from '@inlet/shared/support-core';
import { crashGroups, supportConversations, supportCrashLinks, supportDatabaseMemberships, supportDatabases, supportEntries, supportEntryColumns } from '../../src/db/schema.js';
import { runSupportRetention } from '../../src/services/support/retention.js';
import { solveSilent, tellRegressions, wakeForCrashGroups } from '../../src/services/support/changes.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** A conversation that waits for a crash group: Customer Support SU-012, SU-015, SU-082, Crash Reports CR-028, CR-122. */

const DAY = 86_400_000;

describe('waiting for a crash to be fixed', () => {
  let h: Harness;
  let s: SupportSetup;
  /** Reads the whole project, and writes in it. */
  let ana: Member;
  /** A Creator of the support database alone: no crash database is theirs to read. */
  let ben: Member;
  let crashDatabaseId: string;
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
    [ana, ben] = [await addMember(h, s, 'ana', 'creator', 'project'), await addMember(h, s, 'ben')];
    crashDatabaseId = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/crash-databases`, { name: 'Desktop crashes' })).json().id;
    const opened = await s.openAs();
    [id, proof] = [opened.conversation.id, { secret: opened.participantSecret! }];
  });

  const group = async (over: Partial<typeof crashGroups.$inferInsert> = {}) => {
    const groupId = newId('crashGroup');
    const now = new Date();
    await h.ctx.db.insert(crashGroups).values({ id: groupId, crashDatabaseId, fingerprint: groupId, kind: 'exception', exceptionType: 'TypeError', topFrame: 'save', firstSeenAt: now, lastSeenAt: now, ...over });
    return groupId;
  };
  /** A report, as an application sends it. The same crash each time. */
  const report = async (version: string): Promise<string> => {
    const answer = await withKey(h.app, s.key, 'POST', `/v1/crash-databases/${crashDatabaseId}/reports`, {
      eventId: crypto.randomUUID(), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.6.0' }, kind: 'exception', release: { version },
      exception: { type: 'TypeError', message: 'It broke', handled: false, frames: [{ function: 'save', file: '/app/save.js', line: 1, inApp: true }] },
    });
    if (answer.statusCode >= 300) throw new Error(`${answer.statusCode} ${answer.body}`);
    return (await h.ctx.db.select({ id: crashGroups.id }).from(crashGroups).where(eq(crashGroups.exceptionType, 'TypeError')).orderBy(asc(crashGroups.createdAt)))[0]!.id;
  };
  const good = async (answer: ReturnType<Call>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
  };
  const crashState = (groupId: string, state: 'open' | 'resolved' | 'ignored', resolvedInRelease?: string) => good(asAdmin(h, 'POST', `/v1/crash-databases/${crashDatabaseId}/groups/${groupId}/state`, { state, ...(resolvedInRelease && { resolvedInRelease }) }));
  const byKey: Call = (method, path, body) => withKey(h.app, s.secretKey, method, `${s.base}${path}`, body);
  const change = (patch: object, of = id, by: Call = ana.call) => by('PATCH', `/conversations/${of}`, patch);
  const link = (groupId: string, of = id) => good(ana.call('POST', `/conversations/${of}/links`, { crashDatabaseId, groupId }));
  const waitFor = async (groupId: string, of = id, by: Call = ana.call) => {
    await link(groupId, of);
    await good(change({ snooze: { crashGroupId: groupId } }, of, by));
  };
  const open = async (as = proof) => (await s.openAs(as, message('Other'))).conversation.id;
  const row = async (of = id) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, of)))[0]!;
  const activities = async (of = id) => {
    const e = supportEntries;
    const rows = await h.ctx.db.select(supportEntryColumns).from(e).where(and(eq(e.conversationId, of), eq(e.kind, 'activity'))).orderBy(asc(e.position));
    return rows.map(({ activityKind, details, userId, credentialId }) => ({ kind: activityKind, details, by: userId ?? credentialId }));
  };
  const told = async (of = id) => (await activities(of)).filter(({ kind }) => kind === 'group_regressed');
  const inView = async (view: string): Promise<string[]> => (await ana.call('GET', `/conversations?view=${view}`)).json().conversations.map((one: { id: string }) => one.id);
  const reply = async (over: object = {}, of = id): Promise<string> => {
    const answer = await ana.call('POST', `/conversations/${of}/replies`, { markdown: 'We are on it', lastSeen: (await row(of)).lastPosition, assign: false, ...over });
    if (answer.statusCode !== 201) throw new Error(answer.body);
    return answer.json().id;
  };
  const undo = (entryId: string, of = id) => good(ana.call('POST', `/conversations/${of}/replies/${entryId}/undo`));
  const read = async (cursor?: string) => (await s.client('GET', `/conversations/${id}${cursor ? `?cursor=${cursor}` : ''}`, undefined, proof)).json() as ClientRead;
  const wokenAt = async (of = id) => (await h.ctx.db.select().from(supportCrashLinks).where(eq(supportCrashLinks.conversationId, of))).map((one) => one.wokenAt);

  it('leaves the views while it waits, and comes back open when the group is resolved', async () => {
    const one = await group();
    const [byMember, keyed, a, b] = [id, await open(), await open(), await open()];
    for (const of of [byMember, keyed, a, b]) await good(change({ state: 'waiting' }, of));
    await waitFor(one, byMember);
    await waitFor(one, keyed, byKey);
    for (const of of [a, b]) await link(one, of);
    // One that is not linked is named, and keeps no other back.
    const stranger = await open();
    const bulk = await ana.call('POST', '/conversations/bulk', { ids: [a, b, stranger], change: { snooze: { crashGroupId: one } } });
    expect(bulk.json()).toEqual({ changed: 2, refused: [{ id: stranger, code: 'validation_failed' }] });
    const all = [byMember, keyed, a, b];

    expect((await activities()).at(-1)).toEqual({ kind: 'snoozed', details: { groupId: one }, by: ana.id });
    // The same again changes nothing.
    const { lastPosition } = await row();
    await good(change({ snooze: { crashGroupId: one } }));
    expect((await row()).lastPosition).toBe(lastPosition);
    for (const view of ['waiting', 'unassigned', 'to_answer']) for (const of of all) expect(await inView(view), view).not.toContain(of);
    expect((await inView('snoozed')).toSorted()).toEqual(all.toSorted());
    expect((await ana.call('GET', `/conversations/${id}`)).json()).toMatchObject({ snoozedUntil: null, snoozedUntilReply: false, snoozedGroup: one });
    expect(JSON.parse((await ana.call('GET', '/export?format=json')).body).conversations[0]).toMatchObject({ snoozedGroup: one });
    expect(await wakeForCrashGroups(h.ctx)).toBe(0);

    // SU-015: another snooze takes its place, and it takes theirs.
    await good(change({ snooze: { untilReply: true } }, a));
    expect(await row(a)).toMatchObject({ snoozedUntilReply: true, snoozedGroup: null });
    await good(change({ snooze: { crashGroupId: one } }, a));
    expect(await row(a)).toMatchObject({ snoozedUntilReply: false, snoozedGroup: one });

    await crashState(one, 'resolved');
    // Two instances at once: each conversation comes back once.
    const woken = await Promise.all([wakeForCrashGroups(h.ctx), wakeForCrashGroups(h.ctx)]);
    expect(woken[0]! + woken[1]!).toBe(4);
    for (const of of all) {
      expect(await row(of)).toMatchObject({ state: 'open', snoozedGroup: null });
      expect((await activities(of)).slice(-2)).toEqual([
        { kind: 'snooze_ended', details: { reason: 'group_resolved', groupId: one }, by: null },
        { kind: 'state_changed', details: { from: 'waiting', to: 'open', cause: 'snooze_ended' }, by: null },
      ]);
      expect(await inView('to_answer')).toContain(of);
    }
    expect(await wakeForCrashGroups(h.ctx)).toBe(0);
  });

  it('comes back when the group is ignored, deleted, or goes with its database', async () => {
    const [ignored, deleted, whole] = [await group(), await group(), await group()];
    const [second, third] = [await open(), await open()];
    await waitFor(ignored);
    await waitFor(deleted, second);
    await waitFor(whole, third);
    const last = async (of: string) => (await activities(of)).at(-1);
    await crashState(ignored, 'ignored');
    await h.ctx.db.delete(crashGroups).where(eq(crashGroups.id, deleted));
    expect(await wakeForCrashGroups(h.ctx)).toBe(2);
    expect(await last(id)).toEqual({ kind: 'snooze_ended', details: { reason: 'group_ignored', groupId: ignored }, by: null });
    expect(await last(second)).toEqual({ kind: 'snooze_ended', details: { reason: 'group_deleted', groupId: deleted }, by: null });
    await good(asAdmin(h, 'DELETE', `/v1/crash-databases/${crashDatabaseId}`, { confirm: 'Desktop crashes' }));
    expect(await wakeForCrashGroups(h.ctx)).toBe(1);
    expect(await last(third)).toMatchObject({ details: { reason: 'group_deleted', groupId: whole } });
    // SU-012: a new one stays new.
    expect(await row(third)).toMatchObject({ state: 'new', snoozedGroup: null });
    // Neither was fixed, so there is nothing to come back.
    expect([...(await wokenAt()), ...(await wokenAt(second))]).toEqual([null, null]);
  });

  it('comes back at once when the person writes', async () => {
    const one = await group();
    await good(change({ state: 'waiting' }));
    await waitFor(one);
    await good(ana.call('POST', `/conversations/${id}/notes`, { markdown: 'Hm' }));
    expect((await row()).snoozedGroup).toBe(one);
    await good(s.client('POST', `/conversations/${id}/messages`, message('Still there?'), proof));
    expect(await row()).toMatchObject({ state: 'open', snoozedGroup: null });
    await crashState(one, 'resolved');
    expect(await wakeForCrashGroups(h.ctx)).toBe(0);
    expect(await wokenAt()).toEqual([null]);
  });

  it('snoozes only on a group it is linked to and that is open', async () => {
    const [linked, resolved, unlinked] = [await group(), await group(), await group()];
    for (const one of [linked, resolved]) await link(one);
    await crashState(resolved, 'resolved');
    const refusal = async (groupId: string, by: Call = ana.call, of = id) => {
      const answer = await change({ snooze: { crashGroupId: groupId } }, of, by);
      expect(answer.statusCode).toBe(400);
      expect(answer.json().error).toMatchObject({ code: 'validation_failed', details: [{ path: 'snooze.crashGroupId' }] });
      return answer.body;
    };
    const notLinked = await refusal(unlinked);
    expect(await refusal('cgr_none')).toBe(notLinked);
    expect(await refusal(resolved)).not.toBe(notLinked);
    // Who cannot read the crash database learns nothing of the group: open, resolved, not linked and nowhere are one answer.
    for (const one of [linked, resolved, unlinked, 'cgr_none']) expect(await refusal(one, ben.call)).toBe(notLinked);
    for (const one of [linked, resolved]) expect(errorCode(await ben.call('POST', '/conversations/bulk', { ids: [id], change: { snooze: { crashGroupId: one } } }))).toBe('validation_failed');
    expect(await row()).toMatchObject({ state: 'new', snoozedGroup: null });
    // SU-015: as for the two other kinds.
    await good(change({ state: 'solved' }));
    expect(errorCode(await change({ snooze: { crashGroupId: linked } }))).toBe('validation_failed');
    await good(change({ state: 'open', snooze: { crashGroupId: linked } }));
    // Solving ends it, and a member may end it, also one who cannot read the group.
    await good(change({ state: 'solved' }));
    expect((await row()).snoozedGroup).toBeNull();
    await good(change({ state: 'open', snooze: { crashGroupId: linked } }));
    await good(change({ snooze: null }, id, ben.call));
    expect((await row()).snoozedGroup).toBeNull();
    expect((await activities()).at(-1)).toEqual({ kind: 'snooze_ended', details: {}, by: ben.id });
  });

  it('unlinking the group it waits for ends the wait', async () => {
    const [one, other] = [await group(), await group()];
    await link(other);
    await waitFor(one);
    await good(ana.call('DELETE', `/conversations/${id}/links/${other}`));
    expect((await row()).snoozedGroup).toBe(one);
    await good(ana.call('DELETE', `/conversations/${id}/links/${one}`));
    expect((await row()).snoozedGroup).toBeNull();
    expect((await activities()).slice(-2)).toEqual([{ kind: 'crash_unlinked', details: { groupId: one }, by: ana.id }, { kind: 'snooze_ended', details: {}, by: ana.id }]);

    // Unlinked while a reply had ended the wait: taking it back restores none.
    await waitFor(one);
    const solving = await reply({ then: 'solve' });
    await good(ana.call('DELETE', `/conversations/${id}/links/${one}`));
    await undo(solving);
    expect(await row()).toMatchObject({ state: 'new', snoozedGroup: null });
  });

  it('comes back when the reply taken back restores a wait that is over', async () => {
    const one = await group();
    await good(change({ state: 'waiting' }));
    await waitFor(one);
    const solving = await reply({ then: 'solve' });
    expect(await row()).toMatchObject({ state: 'solved', snoozedGroup: null });
    await crashState(one, 'resolved');
    expect(await wakeForCrashGroups(h.ctx)).toBe(0);
    await undo(solving);
    expect(await row()).toMatchObject({ state: 'waiting', snoozedGroup: one });
    expect(await wakeForCrashGroups(h.ctx)).toBe(1);
    expect(await row()).toMatchObject({ state: 'open', snoozedGroup: null });

    // The other way round: it came back during the ten seconds, and taking the reply back does not make it wait again.
    await crashState(one, 'open');
    await good(change({ snooze: { crashGroupId: one } }));
    const answering = await reply();
    await crashState(one, 'resolved');
    expect(await wakeForCrashGroups(h.ctx)).toBe(1);
    await undo(answering);
    expect(await row()).toMatchObject({ state: 'open', snoozedGroup: null });
  });

  it('opens again a conversation that waited, when the crash comes back in a later release', async () => {
    const one = await report('1.0.0');
    const [solved, old] = [await open(), await open()];
    for (const of of [id, solved, old]) {
      await good(change({ state: 'waiting', assigneeId: ben.id }, of));
      await waitFor(one, of);
    }
    await crashState(one, 'resolved', '1.0.0');
    expect(await wakeForCrashGroups(h.ctx)).toBe(3);
    await good(change({ state: 'waiting' }));
    for (const of of [solved, old]) await good(change({ state: 'solved' }, of));
    // SU-013's 30 days are of a message, and SU-014 takes a conversation from who has left as it opens.
    await h.ctx.db.update(supportConversations).set({ solvedAt: new Date(Date.now() - 90 * DAY) }).where(eq(supportConversations.id, old));
    await h.ctx.db.delete(supportDatabaseMemberships).where(eq(supportDatabaseMemberships.userId, ben.id));

    // From the release it was fixed in, it is no regression.
    await report('1.0.0');
    expect(await tellRegressions(h.ctx)).toBe(0);
    await report('1.1.0');
    const passes = await Promise.all([tellRegressions(h.ctx), tellRegressions(h.ctx)]);
    expect(passes[0]! + passes[1]!).toBe(3);
    for (const of of [id, solved, old]) {
      expect((await row(of)).state).toBe('open');
      expect(await told(of)).toEqual([{ kind: 'group_regressed', details: { groupId: one }, by: null }]);
    }
    expect((await activities(id)).at(-1)).toEqual({ kind: 'state_changed', details: { from: 'waiting', to: 'open', cause: 'group_regressed' }, by: null });
    for (const of of [solved, old]) {
      expect(await row(of)).toMatchObject({ assigneeId: null, timesReopened: 1 });
      expect((await activities(of)).at(-1)).toMatchObject({ kind: 'assigned', details: { from: ben.id, to: null } });
    }
    // Once, and not at each report, nor when it is resolved and comes back without anybody who waits.
    await report('1.1.0');
    expect(await tellRegressions(h.ctx)).toBe(0);
    await crashState(one, 'resolved', '1.1.0');
    await report('1.2.0');
    expect([await wakeForCrashGroups(h.ctx), await tellRegressions(h.ctx)]).toEqual([0, 0]);
  });

  it('comes back once when the group was resolved, back and resolved again between two passes, and is told the next regression that lasts', async () => {
    const one = await report('1.0.0');
    await good(change({ state: 'waiting' }));
    await waitFor(one);
    // Resolved, back, and resolved again between two passes: the wait is over, once.
    await crashState(one, 'resolved', '1.0.0');
    await report('1.1.0');
    await crashState(one, 'resolved', '1.1.0');
    expect([await wakeForCrashGroups(h.ctx), await tellRegressions(h.ctx)]).toEqual([1, 0]);
    // Again, now that it came back to the team: what it is told is the next one.
    await report('1.2.0');
    await crashState(one, 'resolved', '1.2.0');
    expect(await tellRegressions(h.ctx)).toBe(0);
    await report('1.3.0');
    expect(await tellRegressions(h.ctx)).toBe(1);
    expect(await told()).toHaveLength(1);
  });

  describe('what opens it while a reply is in its ten seconds (SU-012, SU-082)', () => {
    /** Each `then`, taken back after the event: the state is that of a conversation in which the reply never was. */
    it.each(['open', 'wait', 'solve'] as const)('the group is resolved, then the reply sent with %s is taken back', async (then) => {
      const one = await group();
      await good(change({ state: 'waiting' }));
      await waitFor(one);
      const entryId = await reply({ then });
      await crashState(one, 'resolved');
      // Solving ended the wait: undo restores it, and the next pass ends it.
      expect(await wakeForCrashGroups(h.ctx)).toBe(then === 'solve' ? 0 : 1);
      await undo(entryId);
      expect(await wakeForCrashGroups(h.ctx)).toBe(then === 'solve' ? 1 : 0);
      expect(await row()).toMatchObject({ state: 'open', snoozedGroup: null });
      expect(await inView('to_answer')).toContain(id);
      expect(await wokenAt()).toEqual([expect.any(Date)]);
    });

    it.each(['open', 'wait', 'solve'] as const)('the crash comes back, then the reply sent with %s is taken back', async (then) => {
      const one = await report('1.0.0');
      await good(change({ state: 'waiting' }));
      await waitFor(one);
      await crashState(one, 'resolved', '1.0.0');
      await wakeForCrashGroups(h.ctx);
      await good(change({ state: 'solved' }));
      const { solvedAt } = await row();
      const entryId = await reply({ then });
      await report('1.1.0');
      expect(await tellRegressions(h.ctx)).toBe(1);
      expect((await row()).state).toBe('open');
      await undo(entryId);
      expect(await row()).toMatchObject({ state: 'open', solvedAt, timesReopened: 1 });
      expect(await told()).toHaveLength(1);
    });

    it.each(['open', 'wait', 'solve'] as const)('the person writes, then the reply sent with %s is taken back', async (then) => {
      await good(change({ state: 'waiting' }));
      const entryId = await reply({ then });
      await good(s.client('POST', `/conversations/${id}/messages`, message('Still there?'), proof));
      // They wrote, so it is theirs to know that it is open, and not `answered` by a reply they cannot read.
      expect((await read()).conversation.state).toBe('open');
      await undo(entryId);
      expect(await row()).toMatchObject({ state: 'open', awaitingSince: expect.any(Date) });
      expect((await read()).conversation.state).toBe('open');
    });

    it('two replies are taken back, in either order', async () => {
      for (const first of [0, 1]) {
        const of = await open();
        await good(change({ state: 'waiting' }, of));
        const sent = [await reply({ then: 'solve' }, of), await reply({ then: 'open' }, of)];
        await good(s.client('POST', `/conversations/${of}/messages`, message('Still there?'), proof));
        await undo(sent[first]!, of);
        expect((await row(of)).state).toBe('open');
        await undo(sent[1 - first]!, of);
        expect(await row(of)).toMatchObject({ state: 'open', solvedAt: null, timesReopened: 0 });
      }
    });

    it('a new conversation is still new, and one that nothing opened waits again', async () => {
      const entryId = await reply({ then: 'open' });
      await good(s.client('POST', `/conversations/${id}/messages`, message('Still there?'), proof));
      await undo(entryId);
      expect((await row()).state).toBe('new');
      // Assigning opens a new one, also while a reply has it open already.
      const other = await open();
      const opening = await reply({ then: 'open' }, other);
      await good(change({ assigneeId: ben.id }, other));
      await undo(opening, other);
      expect(await row(other)).toMatchObject({ state: 'open', assigneeId: ben.id });
      await good(change({ state: 'waiting' }));
      const [one, two] = [await reply({ then: 'open' }), await reply({ then: 'open' })];
      await undo(two);
      await undo(one);
      expect((await row()).state).toBe('waiting');
    });

    it('a wait that ended is not restored, whoever ended it', async () => {
      const one = await group();
      await waitFor(one);
      for (const end of ['group', 'member'] as const) {
        const solving = await reply({ then: 'solve' });
        await good(change({ state: 'open', snooze: { crashGroupId: one } }));
        if (end === 'group') {
          await crashState(one, 'resolved');
          expect(await wakeForCrashGroups(h.ctx)).toBe(1);
        } else await good(change({ snooze: null }));
        await undo(solving);
        expect((await row()).snoozedGroup).toBeNull();
        await crashState(one, 'open');
        await good(change({ snooze: { crashGroupId: one } }));
      }
    });
  });

  it('tells a regression to whoever stopped waiting between the resolution and the pass, and not before it', async () => {
    const one = await report('1.0.0');
    const soon = new Date(Date.now() + DAY).toISOString();
    const write = (of: string) => good(s.client('POST', `/conversations/${of}/messages`, message('Still there?'), proof));
    const mine = await open();
    const ends: ((of: string) => Promise<unknown>)[] = [
      write,
      (of) => reply({ then: 'solve' }, of),
      (of) => good(change({ state: 'solved' }, of)),
      (of) => good(change({ snooze: null }, of)),
      (of) => good(change({ snooze: { until: soon } }, of)),
      (of) => good(ana.call('POST', `/conversations/${of}/merge`, { into: mine })),
    ];
    const waiting = async () => {
      const ids = [];
      for (const _ of ends) {
        const of = await open();
        await good(change({ state: 'waiting' }, of));
        await waitFor(one, of);
        ids.push(of);
      }
      return ids;
    };
    // Ruling B-R5: these stopped waiting while the group was open. One that is merged is in the other from then on.
    const early = await waiting();
    for (const [i, of] of early.entries()) await ends[i]!(of);
    const late = await waiting();
    await crashState(one, 'resolved', '1.0.0');
    for (const [i, of] of late.entries()) await ends[i]!(of);
    // Nobody waits any more.
    expect(await wakeForCrashGroups(h.ctx)).toBe(0);
    await report('1.1.0');
    expect(await tellRegressions(h.ctx)).toBe(ends.length);
    for (const of of [...late.slice(0, 5), mine]) expect(await told(of)).toHaveLength(1);
    for (const of of early.slice(0, 5)) expect(await told(of)).toEqual([]);
  });

  it('tells no regression to a conversation that did not wait', async () => {
    const one = await report('1.0.0');
    const [linkedOnly, gaveUp, again] = [id, await open(), await open()];
    await link(one, linkedOnly);
    for (const of of [gaveUp, again]) await waitFor(one, of);
    await good(change({ snooze: null }, gaveUp));
    await crashState(one, 'resolved', '1.0.0');
    expect(await wakeForCrashGroups(h.ctx)).toBe(1);
    await report('1.1.0');
    // It waits for the group again before it was told: it is open, which whoever snoozed it saw.
    await good(change({ snooze: { crashGroupId: one } }, again));
    expect(await tellRegressions(h.ctx)).toBe(0);
    for (const of of [linkedOnly, gaveUp, again]) expect(await told(of)).toEqual([]);
    expect(await row(again)).toMatchObject({ state: 'new', snoozedGroup: one });
  });

  it('leaves a merged conversation, and follows what it waited for into the other', async () => {
    const one = await report('1.0.0');
    // SU-012, SU-017: a new one waits for the team, so what they become is open, without a snooze, as with the two other kinds.
    const [into, from] = [await open(), await open()];
    await waitFor(one, into);
    // Its reply on its way must not bring the wait back.
    const solving = await reply({ then: 'solve' }, into);
    await waitFor(one, from);
    await good(ana.call('POST', `/conversations/${from}/merge`, { into }));
    expect(await row(from)).toMatchObject({ state: 'solved', snoozedGroup: null, mergedInto: into });
    await undo(solving, into);
    expect(await row(into)).toMatchObject({ state: 'open', snoozedGroup: null });

    // Two that wait for the person: the target keeps its own wait.
    const [kept, gone] = [await open(), await open()];
    for (const of of [kept, gone]) {
      await good(change({ state: 'waiting' }, of));
      await waitFor(one, of);
    }
    await good(ana.call('POST', `/conversations/${gone}/merge`, { into: kept }));
    expect(await row(kept)).toMatchObject({ state: 'waiting', snoozedGroup: one });
    await crashState(one, 'resolved', '1.0.0');
    expect(await wakeForCrashGroups(h.ctx)).toBe(1);
    expect(await h.ctx.db.$count(supportCrashLinks, isNotNull(supportCrashLinks.wokenAt))).toBe(1);
    // What was told to come back to one that is merged since is told to the other.
    await good(change({ state: 'waiting' }, kept));
    const last = await open();
    await good(change({ state: 'waiting' }, last));
    await good(ana.call('POST', `/conversations/${kept}/merge`, { into: last }));
    await report('1.1.0');
    expect(await tellRegressions(h.ctx)).toBe(1);
    expect((await row(last)).state).toBe('open');
    expect(await told(last)).toHaveLength(1);
  });

  it('is not solved by itself while it waits, and is kept as long as any other', async () => {
    const one = await group();
    await h.ctx.db.update(supportDatabases).set({ autoSolveDays: 7, retentionMonths: 1 });
    await reply();
    await releaseDueReplies(h.ctx, Date.now() + 11_000);
    await waitFor(one);
    expect(await solveSilent(h.ctx, Date.now() + 8 * DAY)).toBe(0);
    // SU-140: one that waits for the person goes, whatever snooze it has.
    expect(await runSupportRetention(h.ctx, new Date(Date.now() + 40 * DAY))).toBe(1);
    expect(await h.ctx.db.$count(supportCrashLinks)).toBe(0);
    await crashState(one, 'resolved');
    expect(await wakeForCrashGroups(h.ctx)).toBe(0);
  });

  it('brings 300 conversations back, one transaction each, and stores a crash report meanwhile', async () => {
    const one = await report('1.0.0');
    await h.ctx.db.execute(sql`
      insert into support_conversations (id, support_database_id, number, subject, state, source, snoozed_group)
      select 'cnv_many' || n, ${s.databaseId}, 1000 + n, 'It crashes', 'waiting', 'app', ${one} from generate_series(1, 300) n`);
    await h.ctx.db.execute(sql`
      insert into support_crash_links (conversation_id, support_database_id, crash_database_id, crash_group_id)
      select 'cnv_many' || n, ${s.databaseId}, ${crashDatabaseId}, ${one} from generate_series(1, 300) n`);
    await crashState(one, 'resolved', '1.0.0');
    let over = false;
    const began = Date.now();
    const pass = wakeForCrashGroups(h.ctx).finally(() => (over = true));
    const c = supportConversations;
    const left = () => h.ctx.db.$count(c, isNotNull(c.snoozedGroup));
    // Some are back while others wait: they do not come together.
    let some = await left();
    while (some === 300) some = await left();
    expect(some).toBeGreaterThan(0);
    await report('1.0.0');
    expect(over).toBe(false);
    expect(await pass).toBe(300);
    // Review Focus 5.
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(await h.ctx.db.$count(c, and(eq(c.state, 'open'), sql`${c.id} like 'cnv_many%'`))).toBe(300);
    expect(await h.ctx.db.$count(supportCrashLinks, isNotNull(supportCrashLinks.wokenAt))).toBe(300);
  }, 90_000);

  it('tells the person of the state that changed', async () => {
    const one = await report('1.0.0');
    await good(change({ state: 'waiting' }));
    const { cursor } = await read();
    // SU-039: that it is snoozed is not told.
    await waitFor(one);
    expect(await read(cursor)).toMatchObject({ notModified: true });
    await crashState(one, 'resolved', '1.0.0');
    await wakeForCrashGroups(h.ctx);
    const woken = await read(cursor);
    expect(woken.conversation.state).toBe('open');
    await good(change({ state: 'solved' }));
    const solved = await read(woken.cursor);
    expect(solved.conversation.state).toBe('solved');
    await report('1.1.0');
    await tellRegressions(h.ctx);
    const opened = await read(solved.cursor);
    expect(opened).toMatchObject({ conversation: { state: 'open' }, entries: [] });
    expect(JSON.stringify([woken, solved, opened])).not.toContain(one);
  });
});
