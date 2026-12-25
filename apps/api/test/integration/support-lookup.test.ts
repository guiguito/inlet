import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { crashDatabaseMemberships, projectMemberships, supportConversations, supportParticipants } from '../../src/db/schema.js';
import { resetCrashRateLimits } from '../../src/services/crashes.js';
import { supportOf } from '../../src/services/support/links.js';
import { findConversations } from '../../src/services/support/lookup.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** From the pages of the other capabilities to the conversations that carry an ID (Customer Support SU-104, Crash Reports CR-122). */

type Item = { id: string; supportDatabaseId: string; foundBy: { kind: string; proof: string }[] };

/** Of what the driver is given: a transaction does not go through `pool.query`. */
const textOf = (query: unknown): string => (typeof query === 'string' ? query : (query as { text: string }).text);

describe('the conversations that carry an ID', () => {
  let h: Harness;
  let s: SupportSetup;
  /** Reads the whole project. */
  let ana: Member;
  /** Reads the support database alone. */
  let ben: Member;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    resetCrashRateLimits();
    s = await setupSupport(h);
    [ana, ben] = [await addMember(h, s, 'ana', 'viewer', 'project'), await addMember(h, s, 'ben', 'viewer')];
  });

  const at = (projectId = s.projectId) => `/v1/projects/${projectId}/support-conversations/find`;
  /** `Member.call` is of the routes of the support database. */
  const askAs = (member: Member, body: object, projectId?: string) => member.call('POST', `/../../..${at(projectId)}`, body);
  const ask = (body: object, projectId?: string) => withKey(h.app, s.secretKey, 'POST', at(projectId), body);
  const find = async (body: object): Promise<Item[]> => {
    const answer = await ask(body);
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json().items;
  };
  const found = async (body: object) => (await find(body)).map(({ id, foundBy }) => [id, foundBy.map(({ kind, proof }) => `${kind} ${proof}`)]);
  const open = async (body: Record<string, unknown> = {}, proof: Proof = {}) => {
    const { conversation, participantSecret } = await s.openAs(proof, message('It crashes', body));
    return { id: conversation.id, proof: participantSecret ? { secret: participantSecret } : proof };
  };
  const otherDatabase = async (name: string) => (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name })).json().id as string;
  const openIn = async (databaseId: string, body: Record<string, unknown>) => {
    const answer = await withKey(h.app, s.key, 'POST', `/v1/support-databases/${databaseId}/client/conversations`, message('Elsewhere', body));
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json().conversation.id as string;
  };

  it('finds them by each kind of ID, and says of each whether it is verified, vouched or claimed', async () => {
    const [installationId, sessionId, later] = [randomUUID(), randomUUID(), randomUUID()];
    const proves = await open({ subject: 'Mine' }, { token: await s.token('zoe', { email: 'zoe@example.com' }) });
    const claims = await open({ userId: 'zoe', email: 'Zoe@Example.com', installationId, sessionId });
    await open({ userId: 'max', email: 'max@example.com', installationId: randomUUID(), sessionId: randomUUID() });

    expect(await found({ userIds: ['zoe'] })).toEqual([[claims.id, ['user claimed']], [proves.id, ['user verified']]]);
    expect(await found({ addresses: ['ZOE@example.com'] })).toEqual([[claims.id, ['address claimed']], [proves.id, ['address vouched']]]);
    // An ID as a crash report may write it.
    expect(await found({ installationIds: [installationId.toUpperCase()] })).toEqual([[claims.id, ['installation claimed']]]);
    expect(await found({ userIds: ['zoe', 'nobody'], addresses: ['zoe@example.com'], installationIds: [installationId], sessionIds: [sessionId] })).toEqual([
      [claims.id, ['user claimed', 'installation claimed', 'session claimed', 'address claimed']],
      [proves.id, ['user verified', 'address vouched']],
    ]);
    // Any session it has had, and not the last alone.
    const next = await s.client('POST', `/conversations/${claims.id}/messages`, message('Again', { installationId, sessionId: later }), claims.proof);
    expect(next.statusCode, next.body).toBe(201);
    expect(await found({ sessionIds: [sessionId] })).toEqual([[claims.id, ['session claimed']]]);
    expect(await found({ userIds: ['nobody'], sessionIds: [randomUUID()] })).toEqual([]);

    await h.ctx.db.update(supportConversations).set({ state: 'waiting', assigneeId: ana.id }).where(eq(supportConversations.id, proves.id));
    const [mine] = (await find({ userIds: ['zoe'] })).filter(({ id }) => id === proves.id);
    expect(mine).toEqual({ supportDatabaseId: s.databaseId, supportDatabaseName: 'Support', id: proves.id, number: 1, subject: 'Mine', state: 'waiting', assignee: expect.any(String), foundBy: [{ kind: 'user', proof: 'verified' }] });
  });

  // SU-017: a merge leaves the participants of both, and erasure finds a conversation by any of them.
  it('finds a merged conversation where it went, by any of its participants, and none in Filtered', async () => {
    const into = await open({ email: 'max@example.com' });
    const from = await open({ installationId: randomUUID(), userId: 'zoe' }, into.proof);
    const spam = await open({ userId: 'zoe' });
    expect((await asAdmin(h, 'POST', `${s.base}/conversations/${from.id}/merge`, { into: into.id })).statusCode).toBeLessThan(300);
    expect((await asAdmin(h, 'POST', `${s.base}/conversations/${spam.id}/spam`)).statusCode).toBeLessThan(300);
    expect(await found({ userIds: ['zoe'] })).toEqual([[into.id, ['user claimed']]]);
    // Another participant than the requester.
    await h.ctx.db.insert(supportParticipants).values({ id: 'prt_other', supportDatabaseId: s.databaseId, conversationId: into.id, isRequester: false, userId: 'lou', userIdVerified: true });
    expect(await found({ userIds: ['lou'] })).toEqual([[into.id, ['user verified']]]);
  });

  it('gives the latest 20, across the support databases', async () => {
    const second = await otherDatabase('Second');
    const { id } = await open({ userId: 'zoe' });
    await h.ctx.db.execute(sql`insert into support_conversations (id, support_database_id, number, subject, source, last_entry_at) select 'cnv_x' || i, ${second}, i, 'Old', 'app', now() - i * interval '1 day' from generate_series(1, 25) i`);
    await h.ctx.db.execute(sql`insert into support_participants (id, support_database_id, conversation_id, is_requester, user_id) select 'prt_x' || i, ${second}, 'cnv_x' || i, true, 'zoe' from generate_series(1, 25) i`);
    expect((await find({ userIds: ['zoe'] })).map((item) => item.id)).toEqual([id, ...Array.from({ length: 19 }, (_, i) => `cnv_x${i + 1}`)]);
  });

  it('gives nothing of a support database the reader cannot read', async () => {
    const mine = await open({ userId: 'zoe' });
    const before = (await askAs(ben, { userIds: ['zoe'] })).json();
    expect(before.items.map(({ id }: Item) => id)).toEqual([mine.id]);
    const secret = await otherDatabase('Secret');
    const hidden = await openIn(secret, { userId: 'zoe' });
    // To a member of one support database alone, as if the other did not exist.
    expect((await askAs(ben, { userIds: ['zoe'] })).json()).toEqual(before);
    expect((await askAs(ana, { userIds: ['zoe'] })).json().items.map(({ id }: Item) => id)).toEqual([hidden, mine.id]);
    expect((await find({ userIds: ['zoe'] })).map(({ id }) => id)).toEqual([hidden, mine.id]);
  });

  it('asks a right to the project the route names, and gives nothing of another project', async () => {
    await open({ userId: 'zoe' });
    const other = await createProject(h, 'Other');
    const refused = async (answer: ReturnType<typeof ask>) => [(await answer).statusCode, errorCode(await answer)];
    const missing = [404, 'project_not_found'];
    expect(await refused(askAs(ana, { userIds: ['zoe'] }, other))).toEqual(missing);
    expect(await refused(askAs(ben, { userIds: ['zoe'] }, other))).toEqual(missing);
    expect(await refused(ask({ userIds: ['zoe'] }, other))).toEqual(missing);
    expect(await refused(askAs(ana, { userIds: ['zoe'] }, 'prj_nothing'))).toEqual(missing);
    expect((await withKey(h.app, s.key, 'POST', at(), { userIds: ['zoe'] })).statusCode).toBe(403);
    expect((await h.app.inject({ method: 'POST', url: at(), payload: { userIds: ['zoe'] } })).statusCode).toBe(401);

    // A member of both, asking of the one without a conversation.
    await h.ctx.db.insert(projectMemberships).values({ projectId: other, userId: ana.id, role: 'viewer' });
    const none = await askAs(ana, { userIds: ['zoe'] }, other);
    expect([none.statusCode, none.json()]).toEqual([200, { items: [] }]);
    // Of a crash database alone: as in `GET …/support-databases`, whether or not there is a support database.
    const crashDatabaseId = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/crash-databases`, { name: 'App' })).json().id;
    await h.ctx.db.execute(sql`delete from support_database_memberships where user_id = ${ben.id}`);
    await h.ctx.db.insert(crashDatabaseMemberships).values({ crashDatabaseId, userId: ben.id, role: 'viewer' });
    expect(await refused(askAs(ben, { userIds: ['zoe'] }))).toEqual(missing);
  });

  it('refuses an empty question and one of more than twenty IDs', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);
    for (const body of [{}, { userIds: [] }, { userIds: many(21) }, { userIds: many(20), sessionIds: [randomUUID()] }, { userIds: [''] }, { installationIds: ['x'] }, { addresses: ['nobody'] }, { emails: ['zoe@example.com'] }]) {
      const answer = await ask(body);
      expect([answer.statusCode, errorCode(answer)], JSON.stringify(body)).toEqual([400, 'validation_failed']);
      expect(answer.body).not.toMatch(/nobody|zoe/);
    }
    expect(await find({ userIds: many(20) })).toEqual([]);
  });

  it('writes no address in a log', async () => {
    const lines: string[] = [];
    const logged = await createHarness({}, { log: pino({ level: 'trace' }, new Writable({ write: (chunk: Buffer, _, done) => (lines.push(chunk.toString('utf8')), done()) })) });
    const asked = { addresses: ['zoe@example.com'], userIds: ['user-zoe'] };
    try {
      s = await setupSupport(logged);
      expect((await withKey(logged.app, s.secretKey, 'POST', at(), asked)).statusCode).toBe(200);
      expect((await withKey(logged.app, s.secretKey, 'POST', at(), { ...asked, sessionIds: ['zoe@example.com'] })).statusCode).toBe(400);
      // PostgreSQL refuses it: the error of the driver quotes the parameters.
      await h.ctx.db.execute(sql`alter table support_participants rename column session_ids to away`);
      const failed = await withKey(logged.app, s.secretKey, 'POST', at(), { ...asked, sessionIds: [randomUUID()] });
      expect([failed.statusCode, errorCode(failed)]).toEqual([500, 'internal_error']);
      expect(failed.body).not.toMatch(/zoe/);
      const written = lines.join('');
      expect(written).toContain('42703');
      expect(written).not.toMatch(/zoe/);
    } finally {
      await h.ctx.db.execute(sql`alter table support_participants rename column away to session_ids`).catch(() => undefined);
      await logged.close();
    }
  });

  describe('of a crash group', () => {
    let crashDatabaseId: string;
    let groupId: string;
    beforeEach(async () => {
      crashDatabaseId = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/crash-databases`, { name: 'App' })).json().id;
      const report = await withKey(h.app, s.key, 'POST', `/v1/crash-databases/${crashDatabaseId}/reports`, {
        eventId: randomUUID(), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.6.0' }, kind: 'exception', release: { version: '1.4.0' },
        exception: { type: 'SaveError', message: 'boom', handled: false, frames: [{ function: 'save', file: 'main.js', inApp: true }] },
      });
      groupId = report.json().groupId;
      await h.ctx.db.insert(crashDatabaseMemberships).values({ crashDatabaseId, userId: ben.id, role: 'viewer' });
    });
    const group = async (member: Member) => {
      const answer = await member.call('GET', `/../../../v1/crash-databases/${crashDatabaseId}/groups/${groupId}`);
      expect(answer.statusCode, answer.body).toBe(200);
      return answer.json();
    };
    const link = async (databaseId: string, id: string, waits = false) => {
      const on = `/v1/support-databases/${databaseId}/conversations/${id}`;
      expect((await asAdmin(h, 'POST', `${on}/links`, { crashDatabaseId, groupId })).statusCode).toBe(201);
      if (waits) await h.ctx.db.update(supportConversations).set({ snoozedGroup: groupId }).where(eq(supportConversations.id, id));
    };

    it('counts for a group the conversations linked and those that wait, by database', async () => {
      const second = await otherDatabase('Another');
      expect((await group(ana)).support).toEqual([]);
      const spam = await open();
      for (const [id, waits] of [[(await open()).id, true], [(await open()).id, true], [(await open()).id, false], [spam.id, true]] as const) await link(s.databaseId, id, waits);
      await open();
      await link(second, await openIn(second, {}));
      // SU-063: one in Filtered enters no figure.
      await h.ctx.db.update(supportConversations).set({ filteredReason: 'spam', filteredAt: new Date() }).where(eq(supportConversations.id, spam.id));
      const main = { supportDatabaseId: s.databaseId, name: 'Support', linked: 3, waiting: 2 };
      expect((await group(ana)).support).toEqual([{ supportDatabaseId: second, name: 'Another', linked: 1, waiting: 0 }, main]);
      expect((await group(ben)).support).toEqual([main]);
      // One that waits for another group is linked to this one.
      await h.ctx.db.update(supportConversations).set({ snoozedGroup: 'cgr_other' }).where(eq(supportConversations.snoozedGroup, groupId));
      expect((await group(ben)).support).toEqual([{ ...main, waiting: 0 }]);
    });

    it('answers a group as before to a reader of no support database', async () => {
      const { support, ...before } = await group(ben);
      expect(support).toEqual([]);
      await link(s.databaseId, (await open()).id, true);
      await h.ctx.db.execute(sql`delete from support_database_memberships where user_id = ${ben.id}`);
      const queries = vi.spyOn(Client.prototype, 'query');
      try {
        expect(await group(ben)).toEqual({ ...before, support: [] });
        // Not even looked for.
        expect(queries.mock.calls.filter(([query]) => textOf(query).includes('support_crash_links'))).toEqual([]);
      } finally {
        queries.mockRestore();
      }
    });

    it('answers a group while its support database is being deleted, and when support does not answer', async () => {
      await link(s.databaseId, (await open()).id, true);
      const client = await h.handle.pool.connect();
      try {
        await client.query('begin');
        await client.query('select 1 from support_databases for update');
        await client.query('delete from support_conversations');
        expect((await group(ben)).support).toMatchObject([{ linked: 1, waiting: 1 }]);
        await client.query('rollback');
        // Whatever takes the whole table: the crash page waits a second, and says that it does not know.
        await client.query('begin');
        await client.query('lock table support_crash_links in access exclusive mode');
        const from = performance.now();
        expect(await group(ben)).toMatchObject({ id: groupId, count: 1, support: null });
        expect(performance.now() - from).toBeLessThan(2_500);
      } finally {
        await client.query('rollback');
        client.release();
      }
      await h.ctx.db.execute(sql`alter table support_crash_links rename to away`);
      try {
        expect(await group(ben)).toMatchObject({ id: groupId, support: null });
      } finally {
        await h.ctx.db.execute(sql`alter table away rename to support_crash_links`);
      }
    });
  });

  // Section 9.4: 200,000 conversations, of which one user ID has 10,000, the oldest, which a walk from the latest meets last.
  it('finds 10,000 conversations of a person among 200,000, and counts as many of a group, within budget', { timeout: 180_000 }, async () => {
    const { id } = await open({ userId: 'zoe', email: 'zoe@example.com', installationId: randomUUID(), sessionId: randomUUID() });
    const secret = await otherDatabase('Secret');
    const [mine] = await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.conversationId, id));
    const theirs = (column: string, other: string) => `case when i <= 10000 then x.${column} else ${other} end`;
    await h.ctx.db.execute(sql.raw(`insert into support_conversations (id, support_database_id, number, subject, source, last_entry_at) select 'cnv_x' || i, x.support_database_id, i + 10, x.subject, x.source, now() - (300000 - i) * interval '1 minute' from support_conversations x, generate_series(1, 200000) i`));
    await h.ctx.db.execute(sql.raw(`insert into support_participants (id, support_database_id, conversation_id, is_requester, user_id, email, email_certainty, installation_id, session_ids)
      select 'prt_x' || i, x.support_database_id, 'cnv_x' || i, true, ${theirs('user_id', `'u' || i`)}, ${theirs('email', `'u' || i || '@example.com'`)}, x.email_certainty, ${theirs('installation_id', 'gen_random_uuid()::text')}, array[gen_random_uuid()::text] from support_participants x, generate_series(1, 200000) i`));
    // 10,000 linked that ana reads, and 100,000 of a database that ben does not.
    await h.ctx.db.execute(sql.raw(`insert into support_crash_links (conversation_id, support_database_id, crash_database_id, crash_group_id) select 'cnv_x' || i, case when i <= 10000 then '${s.databaseId}' else '${secret}' end, 'cdb_x', 'cgr_x' from generate_series(1, 110000) i`));
    for (const table of ['support_conversations', 'support_participants', 'support_crash_links']) await h.ctx.db.execute(sql.raw(`vacuum analyze ${table}`));

    const pool = h.handle.pool;
    const asked = vi.spyOn(Client.prototype, 'query');
    const took: number[] = [];
    const timed = async <T>(work: Promise<T>): Promise<T> => {
      const from = performance.now();
      const answer = await work;
      took.push(Math.round(performance.now() - from));
      return answer;
    };
    const none = { userIds: [], installationIds: [], sessionIds: [], addresses: [] };
    const of = (ids: Partial<typeof none> | Record<string, string[]>) => timed(findConversations(h.ctx, ben.principal, s.projectId, { ...none, ...ids }));
    expect(await of({ userIds: ['zoe'] })).toHaveLength(20);
    expect(await of({ addresses: ['zoe@example.com'] })).toHaveLength(20);
    expect(await of({ installationIds: [mine!.installationId!] })).toHaveLength(20);
    expect(await of({ sessionIds: mine!.sessionIds })).toHaveLength(1);
    expect(await of({ userIds: ['zoe', 'u50000'], addresses: ['zoe@example.com'], installationIds: [mine!.installationId!], sessionIds: mine!.sessionIds })).toHaveLength(20);
    expect(await timed(supportOf(h.ctx, ben.principal, 'cgr_x'))).toEqual([{ supportDatabaseId: s.databaseId, name: 'Support', linked: 10_000, waiting: 0 }]);
    const queries = (asked.mock.calls as unknown as [unknown, unknown[]][]).map(([query, values]) => ({ text: textOf(query), values })).filter(({ text }) => /"support_(participants|crash_links)"/.test(text));
    asked.mockRestore();
    expect(queries).toHaveLength(6);

    type Node = { 'Node Type': string; 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; Plans?: Node[] };
    const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
    for (const { text, values } of queries) {
      const { rows } = await pool.query(`explain (analyze, format json) ${text}`, values);
      const all = nodes(rows[0]['QUERY PLAN'][0].Plan);
      const read = all.filter((node) => node['Relation Name']).map((node) => ({ type: node['Node Type'], table: node['Relation Name'], rows: (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'] }));
      const large = read.filter(({ table }) => ['support_participants', 'support_crash_links', 'support_conversations'].includes(table!));
      expect(large.map(({ type }) => type), text).not.toContain('Seq Scan');
      // What was read and thrown away counts: theirs, once in each of two tables, and nothing of the others.
      expect(large.reduce((sum, one) => sum + one.rows, 0), text).toBeLessThanOrEqual(20_010);
    }
    // Section 9.4 allows a second.
    for (const ms of took) expect(ms).toBeLessThan(1_000);
  });
});
