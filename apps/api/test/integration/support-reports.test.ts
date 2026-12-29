import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { supportConversations, supportMeasures, supportRatings, type SupportConversationRow } from '../../src/db/schema.js';
import { addDays, todayIn } from '../../src/services/analytics-query.js';
import { courseOf, measureChanged } from '../../src/services/support/measures.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import type { SupportReport } from '../../src/services/support/reports.js';
import { deleteFiltered } from '../../src/services/support/triage.js';
import { runSupportRetention } from '../../src/services/support/retention.js';
import { asAdmin, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type SupportSetup } from '../setup/support.js';

/** The figures of a support database, and the measures they are made from: Customer Support SU-120 to SU-123, SU-125. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('the course of a conversation (SU-121)', () => {
  const row = (state: SupportConversationRow['state'], timesReopened = 0) => ({ state, stateSince: 9, timesReopened });
  it('counts a reopening after a solution that stands, and the last of two solutions without a reopening between', () => {
    expect(courseOf([[1, 'new', 'open'], [2, 'open', 'solved'], [3, 'solved', 'open'], [4, 'open', 'solved']], row('solved', 1))).toEqual({ solved: [2, 4], reopened: [3] });
    // The solution before the message was taken back.
    expect(courseOf([[3, 'solved', 'open'], [4, 'open', 'solved']], row('solved'))).toEqual({ solved: [4], reopened: [] });
    // The reopening was taken back, or another conversation was merged into it.
    expect(courseOf([[2, 'open', 'solved'], [4, 'waiting', 'solved']], row('solved'))).toEqual({ solved: [4], reopened: [] });
    expect(courseOf([[2, 'open', 'solved'], [3, 'solved', 'waiting'], [4, 'waiting', 'open']], row('open', 1))).toEqual({ solved: [2], reopened: [3] });
  });
  it('knows of a reopening whose activity went with a reply, and makes none of a merge', () => {
    expect(courseOf([[2, 'open', 'solved']], row('open', 1))).toEqual({ solved: [2], reopened: [9] });
    expect(courseOf([[2, 'open', 'solved']], row('open'))).toEqual({ solved: [2], reopened: [] });
    expect(courseOf([[2, 'open', 'solved'], [3, 'new', 'open'], [4, 'open', 'waiting']], row('waiting'))).toEqual({ solved: [2], reopened: [] });
  });
});

describe('the reports of support', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let ben: Member;
  let vic: Member;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    [ana, ben, vic] = [await addMember(h, s, 'ana'), await addMember(h, s, 'ben'), await addMember(h, s, 'vic', 'viewer')];
  });

  const c = supportConversations;
  const admin: Call = (method, path, body) => asAdmin(h, method, `${s.base}${path}`, body);
  const ok = async (answer: ReturnType<Call>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  type One = { id: string; secret: string };
  const open = async (over: Record<string, unknown> = {}): Promise<One> => {
    const { conversation, participantSecret } = await s.openAs({}, message('It crashes', over));
    return { id: conversation.id, secret: participantSecret! };
  };
  const row = async (id: string) => (await h.ctx.db.select().from(c).where(eq(c.id, id)))[0]!;
  const write = ({ id, secret }: One) => ok(s.client('POST', `/conversations/${id}/messages`, message('Still there'), { secret }));
  const reply = async (id: string, then: 'wait' | 'solve' | 'open' = 'wait', by = ana): Promise<string> => (await ok(by.call('POST', `/conversations/${id}/replies`, { markdown: 'Try again', then, lastSeen: (await row(id)).lastPosition }))).id;
  const undo = (id: string, entryId: string, by = ana) => ok(by.call('POST', `/conversations/${id}/replies/${entryId}/undo`));
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11_000);
  const start = () => ok(ana.call('POST', '/conversations', { from: 'team', userId: 'zoe', subject: 'Hello', markdown: 'We fixed it', assign: false }));
  const patch = (id: string, body: object) => ok(ana.call('PATCH', `/conversations/${id}`, body));
  /** Everything in it, and it, happened that much earlier. */
  const ago = async (id: string, by: number) => {
    const back = (column: string) => sql`${sql.identifier(column)} = ${sql.identifier(column)} - ${`${by} milliseconds`}::interval`;
    const all = (columns: string[]) => sql.join(columns.map(back), sql`, `);
    await h.ctx.db.execute(sql`update support_entries set ${all(['created_at', 'released_at', 'leaves_at'])} where conversation_id = ${id}`);
    await h.ctx.db.execute(sql`update support_conversations set ${all(['created_at', 'updated_at', 'state_since', 'solved_at', 'awaiting_since', 'first_replied_at', 'last_replied_at', 'last_person_at', 'last_entry_at'])} where id = ${id}`);
  };
  const today = todayIn('UTC', Date.now());
  const report = async (over: Record<string, string> = {}, call: Call = ana.call): Promise<SupportReport> => {
    await measureChanged(h.ctx);
    return ok(call('GET', `/report?${new URLSearchParams({ from: addDays(today, -6), to: today, timezone: 'UTC', ...over }).toString()}`));
  };
  const none = { count: 0, median: null, p90: null };
  const measures = () => h.ctx.db.select().from(supportMeasures);

  it('counts opened, solved, reopened and waiting, and the same range before', async () => {
    const [one, two, before] = [await open(), await open(), await open()];
    await patch(one.id, { state: 'solved' });
    await ago(one.id, DAY);
    await write(one);
    await patch(before.id, { state: 'solved' });
    await ago(before.id, 8 * DAY);
    await ago(two.id, 3 * HOUR);

    const answer = await report();
    expect(answer).toMatchObject({ range: { from: addDays(today, -6), to: today }, previousRange: { from: addDays(today, -13), to: addDays(today, -7) }, split: null });
    expect(answer.current).toEqual({ opened: 2, solved: 1, reopened: 1, firstReply: none, solution: { count: 1, median: 0, p90: 0 }, ratings: { answers: 0, share: null } });
    expect(answer.previous).toMatchObject({ opened: 1, solved: 1, reopened: 0 });
    expect(answer.waiting).toEqual({ count: 2, oldestSince: (await row(two.id)).awaitingSince!.toISOString() });
    expect(answer.days).toHaveLength(7);
    expect(answer.days.reduce((sum, { opened }) => sum + opened, 0)).toBe(2);
    expect(answer.days.find(({ solved }) => solved === 1)!.day).toBe(todayIn('UTC', Date.now() - DAY));
    // Snoozed, it leaves To answer and what is counted here.
    await patch(two.id, { snooze: { untilReply: true } });
    expect((await report()).waiting.count).toBe(1);
  });

  it('gives each thing to its day in the time zone of the reader', async () => {
    const one = await open();
    // Yesterday, at 23:30 in UTC: today in Paris, yesterday afternoon in New York.
    await ago(one.id, Date.now() - (Date.parse(`${today}T00:00:00Z`) - HOUR / 2));
    const dayOf = async (timezone: string) => (await report({ timezone, to: addDays(today, 1) })).days.find(({ opened }) => opened === 1)!.day;
    expect([await dayOf('UTC'), await dayOf('Europe/Paris'), await dayOf('America/New_York'), await dayOf('Asia/Kathmandu')]).toEqual([addDays(today, -1), today, addDays(today, -1), today]);
    for (const wrong of [{ timezone: 'Mars/Olympus' }, { from: addDays(today, 1) }, { from: '2026-02-30' }, { from: addDays(today, -366) }]) {
      const answer = await ana.call('GET', `/report?${new URLSearchParams({ from: today, to: today, ...wrong }).toString()}`);
      expect([answer.statusCode, answer.json().error.code], JSON.stringify(wrong)).toEqual([400, 'validation_failed']);
    }
  });

  it('takes the time to first reply from the person’s first message to the first reply that left, the acknowledgement excepted', async () => {
    const waits = [1, 2, 3, 5];
    for (const hours of waits) {
      const one = await open();
      await ago(one.id, hours * HOUR);
      await write(one);
      await reply(one.id);
      // On its way, it is no answer yet.
      if (hours === 1) expect((await report()).current.firstReply).toEqual(none);
      await release();
      await reply(one.id);
      await release();
    }
    const { firstReply, solution } = (await report()).current;
    expect(firstReply).toEqual({ count: 4, median: 2.5 * 3_600, p90: 15_840 });
    expect(solution).toEqual(none);
    // An acknowledgement is in no timeline: only an email holds it (support-acknowledgement.test.ts).
    expect((await h.ctx.db.execute(sql`select distinct kind from support_entries where kind <> 'activity' order by kind`)).rows).toEqual([{ kind: 'message' }, { kind: 'reply' }]);
  });

  it('takes the time to solution to the last time it was solved, and counts one opened by the team in neither', async () => {
    const one = await open();
    await patch(one.id, { state: 'solved' });
    await ago(one.id, 6 * HOUR);
    await write(one);
    await patch(one.id, { state: 'solved' });
    const { conversationId: conversation } = await start();
    await release();
    await ok(s.client('POST', `/conversations/${conversation}/messages`, message('Thanks'), { token: await s.token('zoe') }));
    await reply(conversation, 'solve');
    await release();
    const { opened, solved, reopened, firstReply, solution } = (await report()).current;
    expect({ opened, solved, reopened, firstReply, solution }).toEqual({ opened: 2, solved: 3, reopened: 1, firstReply: none, solution: { count: 1, median: 6 * 3_600, p90: 6 * 3_600 } });
    expect((await measures()).map(({ byTeam }) => byTeam).toSorted()).toEqual([false, true]);
  });

  it('counts nothing of a reply that was taken back, and a reopening once', async () => {
    const one = await open();
    const taken = await reply(one.id, 'solve');
    await report();
    await undo(one.id, taken);
    expect((await report()).current).toMatchObject({ opened: 1, solved: 0, reopened: 0, firstReply: none, solution: none });

    // Send and solve, a message, send and solve, and the first is taken back: solved once, and never opened again.
    const first = await reply(one.id, 'solve');
    await write(one);
    await reply(one.id, 'solve', ben);
    await undo(one.id, first);
    expect(await row(one.id)).toMatchObject({ state: 'solved', timesReopened: 0 });
    expect((await report()).current).toMatchObject({ solved: 1, reopened: 0 });
    await release();
    await write(one);
    expect(await row(one.id)).toMatchObject({ state: 'open', timesReopened: 1 });
    expect((await report()).current).toMatchObject({ solved: 1, reopened: 1, firstReply: { count: 1 } });

    // Opened again by a reply that is taken back, after a message that would have opened it as well.
    await patch(one.id, { state: 'solved' });
    const opening = await reply(one.id, 'open');
    await write(one);
    await undo(one.id, opening);
    expect(await row(one.id)).toMatchObject({ state: 'open', timesReopened: 2 });
    expect((await report()).current).toMatchObject({ solved: 2, reopened: 2 });

    // The team opened it, and took it back: there never was one.
    const { conversationId, entryId } = await start();
    await report();
    await undo(conversationId, entryId);
    expect(await measures()).toHaveLength(1);
  });

  it('gives the same figures after retention, an erasure and a deletion, and no row then leads to a conversation', async () => {
    const [kept, erased, deleted, late] = [await open(), await s.openAs({ token: await s.token('zoe') }), await open(), await open()];
    const ids = [kept.id, erased.conversation.id, deleted.id, late.id];
    for (const id of ids) {
      await patch(id, { tags: { add: ['billing'] } });
      await ago(id, 2 * HOUR);
      await reply(id, 'solve');
    }
    await release();
    const before = await report({ split: 'tag' });
    expect(before.current).toMatchObject({ opened: 4, solved: 4, firstReply: { count: 4, median: 7_200 } });

    await ok(admin('DELETE', `/conversations/${deleted.id}`, { confirm: String((await row(deleted.id)).number) }));
    const erasure = await withKey(h.app, s.secretKey, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind: 'user', id: 'zoe', confirm: 'zoe', databases: [s.databaseId] });
    expect(erasure.statusCode, erasure.body).toBeLessThan(300);
    // By the image before, which knows nothing of measures.
    await h.ctx.db.execute(sql`delete from support_conversations where id = ${late.id}`);
    await h.ctx.db.update(c).set({ lastEntryAt: new Date(0) }).where(eq(c.id, kept.id));
    expect(await runSupportRetention(h.ctx)).toBe(1);
    expect(await h.ctx.db.$count(c)).toBe(0);
    const { readAt: _, ...after } = await report({ split: 'tag' });
    expect(before).toMatchObject(after);

    const left = await measures();
    expect(left).toHaveLength(4);
    for (const { conversationId, measuredAt, openedAt, solvedAt, firstReplySeconds, solutionSeconds } of left) {
      expect([conversationId, measuredAt, firstReplySeconds! % 60, solutionSeconds! % 60]).toEqual([null, null, 0, 0]);
      for (const at of [openedAt, ...solvedAt]) expect(at.getTime() % 900_000).toBe(0);
    }
    const text = JSON.stringify(left);
    for (const id of [...ids, 'zoe']) expect(text).not.toContain(id);
  });

  it('measures at its deletion what no pass has seen, and loses and doubles nothing beside one', async () => {
    const all = await Promise.all(Array.from({ length: 12 }, () => open()));
    for (const { id } of all.slice(0, 6)) await patch(id, { state: 'solved' });
    const numbers = await Promise.all(all.map(({ id }) => row(id)));
    await Promise.all([
      ...numbers.map(({ id, number }) => ok(admin('DELETE', `/conversations/${id}`, { confirm: String(number) }))),
      ...Array.from({ length: 6 }, () => measureChanged(h.ctx)),
    ]);
    expect((await report()).current).toMatchObject({ opened: 12, solved: 6 });
    expect((await measures()).every(({ conversationId }) => conversationId === null)).toBe(true);
  });

  it('passes over what somebody holds, and has it the next time; what did not change is not measured again', async () => {
    const [one, two] = [await open(), await open()];
    await h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select id from support_conversations where id = ${one.id} for update`);
      expect(await measureChanged(h.ctx)).toBe(1);
    });
    expect((await measures()).map(({ conversationId }) => conversationId)).toEqual([two.id]);
    // Of the last minutes alone, as the worker asks.
    expect(await measureChanged(h.ctx, new Date(Date.now() + HOUR))).toBe(0);
    expect(await measureChanged(h.ctx, new Date(Date.now() - HOUR))).toBe(1);
    expect(await measureChanged(h.ctx)).toBe(0);
    await h.ctx.db.transaction(async (tx) => {
      await write(one);
      // Held as a deletion of the database does.
      await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for update`);
      expect(await measureChanged(h.ctx)).toBe(0);
    });
    expect(await measureChanged(h.ctx)).toBe(1);
  });

  it('leaves out filtered conversations, and counts a merged one once', async () => {
    const [spam, first] = [await open(), await open()];
    await report();
    await ok(ana.call('POST', `/conversations/${spam.id}/spam`));
    expect((await report()).current.opened).toBe(1);
    expect(await measures()).toHaveLength(1);
    await ok(ana.call('POST', `/conversations/${spam.id}/restore`));
    expect((await report()).current.opened).toBe(2);
    // Filtered since the last pass, and deleted before the next: nothing of it is kept.
    await ok(ana.call('POST', `/conversations/${spam.id}/spam`));
    expect(await deleteFiltered(h.ctx, new Date(Date.now() + 31 * DAY))).toBe(1);
    expect(await measures()).toHaveLength(1);

    const second = (await s.openAs({ secret: first.secret })).conversation.id;
    await patch(first.id, { state: 'solved' });
    await ago(first.id, 5 * HOUR);
    await report();
    await ok(ana.call('POST', `/conversations/${first.id}/merge`, { into: second }));
    await reply(second, 'solve');
    await release();
    // From the first message of the two, to the last solution.
    expect((await report()).current).toMatchObject({ opened: 1, solved: 1, reopened: 0, firstReply: { count: 1, median: 5 * 3_600 }, solution: { count: 1, median: 5 * 3_600 } });
    await ok(admin('DELETE', `/conversations/${second}`, { confirm: String((await row(second)).number) }));
    expect((await report()).current).toMatchObject({ opened: 1, solved: 1 });
  });

  it('names an assignee to an Admin and to themselves alone', async () => {
    const ids = [(await open()).id, (await open()).id, (await open()).id, (await open()).id];
    for (const [at, assigneeId] of [ana.id, ben.id, vic.id].entries()) if (assigneeId !== vic.id) await patch(ids[at]!, { assigneeId });
    const groups = async (call: Call) => (await report({ split: 'assignee' }, call)).split!.groups.map(({ key, name, others, current, waiting }) => ({ key, named: name !== null, others, opened: current.opened, waiting: waiting.count }));
    const nobody = { key: null, named: false, others: false, opened: 2, waiting: 2 };
    expect(await groups(admin)).toEqual([nobody, ...[ana.id, ben.id].toSorted().map((key) => ({ key, named: true, others: false, opened: 1, waiting: 1 }))]);
    expect(await groups(ana.call)).toEqual(expect.arrayContaining([nobody, { key: ana.id, named: true, others: false, opened: 1, waiting: 1 }, { key: null, named: false, others: true, opened: 1, waiting: 1 }]));
    expect(await groups(vic.call)).toEqual([{ key: null, named: false, others: true, opened: 2, waiting: 2 }, nobody]);
    const answer = JSON.stringify(await report({ split: 'assignee' }, vic.call));
    for (const { id } of [ana, ben]) expect(answer).not.toContain(id);
  });

  it('shows no share of ratings under ten answers', async () => {
    const rate = async (answers: ('yes' | 'no')[]) => {
      const { id } = await open();
      await h.ctx.db.insert(supportRatings).values(answers.map((answer, at) => ({ conversationId: id, solution: new Date(Date.now() - at * 60_000), answer, by: 'app' as const })));
      await h.ctx.db.update(c).set({ updatedAt: new Date() }).where(eq(c.id, id));
    };
    // A No, then a Yes to the next solution of the same conversation: both are answers.
    await rate(['yes', 'no']);
    for (let i = 0; i < 7; i += 1) await rate(['yes']);
    expect((await report()).current.ratings).toEqual({ answers: 9, share: null });
    await rate(['no']);
    expect((await report()).current.ratings).toEqual({ answers: 10, share: 0.8 });
  });

  it('shows the ten tags and the ten versions with the most, with their change, and crash-free sessions only to who may read them', async () => {
    const context = (version: string) => ({ context: { app: { version } } });
    for (let i = 0; i < 12; i += 1) {
      const { id } = await open(context(`1.${i}.0`));
      await patch(id, { tags: { add: [`tag ${String(i).padStart(2, '0')}`, 'all'] } });
    }
    const { id: before } = await open(context('1.3.0'));
    await patch(before, { tags: { add: ['all'] } });
    await ago(before, 8 * DAY);

    const analytics = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/analytics-databases`, { name: 'App', timezone: 'UTC' })).json().id;
    const session = (version: string, crashes: boolean) => {
      const [installationId, sessionId] = [randomUUID(), randomUUID()];
      const event = (name: string, params: object) => ({ eventId: randomUUID(), timestamp: new Date().toISOString(), name, category: 'standard', installationId, sessionId, platform: 'ios', app: { version }, sdk: { name: 'inlet-sdk', version: '0.6.0' }, params });
      return [event('app_started', { trigger: 'launch', crashReporting: true }), ...(crashes ? [event('session_crashed', { kind: 'exception', crashedAt: new Date().toISOString() })] : [])];
    };
    const stored = await withKey(h.app, s.key, 'POST', `/v1/analytics-databases/${analytics}/batch`, { sentAt: new Date().toISOString(), events: [...session('1.3.0', true), ...session('1.3.0', false), ...session('1.4.0', false)] });
    expect([stored.statusCode, stored.json().rejected]).toEqual([200, []]);

    const seen = await report({}, admin);
    expect(seen.tags).toHaveLength(10);
    expect(seen.tags[0]).toMatchObject({ name: 'all', conversations: 12, previous: 1 });
    expect(seen.versions).toHaveLength(10);
    expect(seen.crashFreeMissing).toBe(false);
    const of = (answer: SupportReport, version: string) => answer.versions.find((one) => one.version === version);
    expect(of(seen, '1.3.0')).toEqual({ version: '1.3.0', conversations: 1, previous: 1, crashFree: [{ database: { id: analytics, name: 'App' }, rate: 0.5, sessions: 2, lowConfidence: true }] });
    expect(of(seen, '1.4.0')!.crashFree).toMatchObject([{ rate: 1, sessions: 1 }]);
    expect(of(seen, '1.5.0')!.crashFree).toEqual([]);
    // Ana reads the support database alone, and is not told that there is another.
    const hers = await report();
    expect(hers.versions.flatMap(({ crashFree }) => crashFree)).toEqual([]);
    expect(hers.crashFreeMissing).toBe(false);
    // Without the event store, the rest of it.
    const store = h.ctx.eventStore;
    h.ctx.eventStore = null;
    const without = await report({}, admin).finally(() => (h.ctx.eventStore = store));
    expect([without.crashFreeMissing, without.versions.length, of(without, '1.3.0')!.crashFree]).toEqual([true, 10, []]);

    const split = (await report({ split: 'version' })).split!;
    expect(split.groups.find(({ key }) => key === '1.3.0')).toMatchObject({ name: '1.3.0', current: { opened: 1 }, previous: { opened: 1 } });
    expect((await report({ split: 'channel' })).split!.groups).toMatchObject([{ key: 'app', current: { opened: 12 }, waiting: { count: 13 } }]);
    const [tag] = (await report({ split: 'tag' })).split!.groups;
    expect(tag).toMatchObject({ name: 'all', current: { opened: 12 }, waiting: { count: 13 } });
    await ok(ana.call('DELETE', `/tags/${tag!.key}`));
    expect((await report({ split: 'tag' })).split!.groups.map(({ name }) => name)).not.toContain('all');
  });

  it('is read by a Viewer and by a secret key, and by nobody else', async () => {
    const path = `/report?from=${today}&to=${today}`;
    expect((await vic.call('GET', path)).statusCode).toBe(200);
    expect((await withKey(h.app, s.secretKey, 'GET', `${s.base}${path}`)).statusCode).toBe(200);
    expect((await withKey(h.app, s.key, 'GET', `${s.base}${path}`)).statusCode).toBe(403);
  });
});
