import { eq, sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SupportState } from '@inlet/shared/support-core';
import { supportConversations, supportEntries, supportMentions, supportParticipants, supportReadMarkers } from '../../src/db/schema.js';
import { COUNTED_LIVE, countsSql, rowsQuery, listConversations, pageSql, searchConversations, SUPPORT_VIEWS, type ConversationRowView, type ConversationView, type InboxFilter, type SupportView } from '../../src/services/support/inbox.js';
import { solveSilent } from '../../src/services/support/changes.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { requireSupportDatabase } from '../../src/services/access.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { addMember, everyClientAnswer, message, setupSupport, type Call, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** What the team reads: SU-080, SU-084, SU-085, SU-100, SU-103, SU-110 to SU-112. */

const MINUTE = 60_000;
type Listed = { conversations: ConversationRowView[]; counts: Record<SupportView, number>; nextCursor: string | null };

describe('reading the inbox', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let ben: Member;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    [ana, ben] = [await addMember(h, s, 'ana'), await addMember(h, s, 'ben')];
  });

  const ok = async <T>(answer: ReturnType<Call>, status = 200): Promise<T> => {
    const response = await answer;
    if (response.statusCode !== status) throw new Error(`${response.statusCode} ${response.body}`);
    return (response.body ? response.json() : undefined) as T;
  };
  const byKey: Call = (method, path, body) => withKey(h.app, s.secretKey, method, `${s.base}${path}`, body);
  const list = (query = '', call = ana.call) => ok<Listed>(call('GET', `/conversations?${query}`));
  const ids = async (query = '', call = ana.call) => (await list(query, call)).conversations.map(({ id }) => id);
  const read = (id: string, call = ana.call, query = '') => ok<ConversationView>(call('GET', `/conversations/${id}${query}`));
  const search = async (query: string, call = ana.call) => (await ok<Omit<Listed, 'counts'>>(call('POST', '/conversations/search', { query }))).conversations.map(({ id }) => id);
  const change = (id: string, patch: object, call = ana.call) => ok(call('PATCH', `/conversations/${id}`, patch), 204);
  const note = (id: string, markdown: string, mentions: string[] = [], call = ana.call) => ok<{ id: string; position: number }>(call('POST', `/conversations/${id}/notes`, { markdown, mentions }), 201);
  const lastPosition = async (id: string) => (await h.ctx.db.select({ at: supportConversations.lastPosition }).from(supportConversations).where(eq(supportConversations.id, id)))[0]!.at;
  const reply = async (id: string, markdown: string, call = ana.call) => ok<{ id: string; position: number }>(call('POST', `/conversations/${id}/replies`, { markdown, assign: false, lastSeen: await lastPosition(id) }), 201);
  const markRead = (id: string, position: number, call = ana.call) => ok(call('POST', `/conversations/${id}/read`, { position }), 204);
  const open = async (text = 'It crashes', over: Record<string, unknown> = {}, as: Proof = {}) => {
    const opened = await s.openAs(as, message(text, over));
    return { id: opened.conversation.id, number: opened.conversation.number, proof: { secret: opened.participantSecret ?? as.secret } };
  };

  type Row = typeof supportConversations.$inferInsert;
  let made = 0;
  /** Conversations as they are stored, each a minute older than the one before it. */
  const insert = async (rows: Partial<Row>[], databaseId = s.databaseId): Promise<Row[]> => {
    const all = rows.map((row, i): Row => ({ id: `cnv_${String((made += 1)).padStart(6, '0')}`, supportDatabaseId: databaseId, number: 1_000 + made, subject: `S${i}`, source: 'app', lastEntryAt: new Date(Date.now() - i * MINUTE), ...row }));
    await h.ctx.db.insert(supportConversations).values(all);
    await h.ctx.db.insert(supportParticipants).values(all.map(({ id }) => ({ id: `prt_${id}`, supportDatabaseId: databaseId, conversationId: id, isRequester: true })));
    return all;
  };

  /** One for every combination there can be. */
  const everyKind = () =>
    insert(
      (['new', 'open', 'waiting', 'solved'] as const).flatMap((state: SupportState) =>
        [{}, ...(state === 'solved' ? [] : [{ snoozedUntil: new Date(Date.now() + 86_400_000) }, { snoozedUntilReply: true }])].flatMap((snooze) =>
          [{}, { filteredReason: 'spam', filteredAt: new Date() }].flatMap((filtered) =>
            [null, ana.id, ben.id].map((assigneeId, i) => ({ state, ...snooze, ...filtered, assigneeId, awaitingSince: state === 'solved' || i === 2 ? null : new Date(Date.now() - ((i * 7 + state.length) % 11) * MINUTE) })),
          ),
        ),
      ),
    );

  describe('the views (SU-110)', () => {
    it('hold exactly what they say, and each count is the length of its view', async () => {
      const rows = await everyKind();
      const [merged] = await insert([{ state: 'solved', mergedInto: rows[0]!.id! }]);
      await h.ctx.db.insert(supportEntries).values(rows.map(({ id }) => ({ id: `ent_${id}`, supportDatabaseId: s.databaseId, conversationId: id!, position: 1, kind: 'note' as const, userId: ben.id, text: 'x', markdown: 'x' })));
      await h.ctx.db.insert(supportMentions).values(rows.filter((_, i) => i % 5 === 0).map(({ id }) => ({ entryId: `ent_${id}`, userId: ana.id })));
      const snoozed = (row: Partial<Row>) => Boolean(row.snoozedUntil || row.snoozedUntilReply);
      const active = (row: Partial<Row>) => row.state !== 'solved' && !snoozed(row);
      const holds: Record<SupportView, (row: Partial<Row>, i: number) => boolean> = {
        mine: (row) => active(row) && row.assigneeId === ana.id,
        mentions: (_, i) => i % 5 === 0,
        unassigned: (row) => active(row) && row.assigneeId === null,
        to_answer: (row) => active(row) && row.state !== 'waiting',
        waiting: (row) => active(row) && row.state === 'waiting',
        snoozed,
        solved: (row) => row.state === 'solved',
        filtered: () => false,
        all: () => true,
      };
      for (const view of SUPPORT_VIEWS) {
        const expected = rows.filter((row, i) => (view === 'filtered' ? Boolean(row.filteredReason) : !row.filteredReason && holds[view](row, i))).map(({ id }) => id!);
        expect(expected.length, view).toBeGreaterThan(0);
        const { conversations, counts } = await list(`view=${view}&limit=100`);
        expect(conversations.map(({ id }) => id).sort(), view).toEqual(expected.sort());
        expect(counts[view], view).toBe(expected.length);
        expect(conversations.map(({ id }) => id)).not.toContain(merged!.id);
      }
    });

    it('put the longest wait first in To answer, one that waits for nothing last, and the latest first elsewhere', async () => {
      const at = (minutes: number) => new Date(Date.now() - minutes * MINUTE);
      const rows = await insert([{ awaitingSince: at(5) }, { state: 'open', awaitingSince: null }, { awaitingSince: at(90) }, { state: 'open', awaitingSince: at(30) }, { awaitingSince: at(300), snoozedUntilReply: true }]);
      const of = (...order: number[]) => order.map((i) => rows[i]!.id);
      expect(await ids()).toEqual(of(2, 3, 0, 1));
      expect(await ids('view=all')).toEqual(of(0, 1, 2, 3, 4));
    });

    it('lose and repeat nothing from page to page while conversations arrive', async () => {
      const same = new Date(Date.now() - MINUTE);
      await insert(Array.from({ length: 23 }, (_, i) => ({ awaitingSince: i % 4 === 0 ? null : i % 3 === 0 ? same : new Date(Date.now() - i * MINUTE), ...(i % 5 === 0 ? { lastEntryAt: same } : {}) })));
      const soon = new Date(Date.now() + 60 * MINUTE);
      await insert(Array.from({ length: 17 }, (_, i) => (i % 3 === 0 ? { snoozedUntilReply: true } : { snoozedUntil: i % 3 === 1 ? soon : new Date(Date.now() + (90 - i) * MINUTE) })));
      expect((await list('view=snoozed')).conversations.slice(-6).map(({ snoozedUntil }) => snoozedUntil)).toEqual(Array(6).fill(null));
      for (const view of ['to_answer', 'all', 'unassigned', 'snoozed']) {
        const before = await ids(`view=${view}&limit=100`);
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const page: Listed = await list(`view=${view}&limit=5${cursor ? `&cursor=${cursor}` : ''}`);
          seen.push(...page.conversations.map(({ id }) => id));
          cursor = page.nextCursor;
          await insert([{ awaitingSince: new Date(), lastEntryAt: new Date() }, { snoozedUntil: new Date(Date.now() + MINUTE) }]);
        } while (cursor);
        expect(seen.filter((id) => before.includes(id)), view).toEqual(before);
        expect(new Set(seen).size, view).toBe(seen.length);
      }
      expect(errorCode(await ana.call('GET', '/conversations?cursor=nonsense'))).toBe('validation_failed');
    });

    it('are narrowed by tag, assignee, channel, priority, state, language, version and time, and their counts are not', async () => {
      const day = (n: number) => new Date(Date.UTC(2026, 0, n));
      const [a, b, d] = await insert([
        { priority: 'urgent', language: 'fr-CA', appVersion: '1.0', createdAt: day(1) },
        { assigneeId: ben.id, state: 'open', language: 'fr', appVersion: '2.0', createdAt: day(5) },
        { state: 'waiting', language: 'en', createdAt: day(9) },
      ]);
      await change(b!.id!, { tags: { add: ['Billing'] } });
      const tagId = (await read(b!.id!)).tags[0]!.id;
      const cases: [string, Row[]][] = [
        ['tag=bILLING', [b!]],
        [`tag=${tagId}`, [b!]],
        ['tag=none', []],
        [`assigneeId=${ben.id}`, [b!]],
        ['channel=app', [a!, b!, d!]],
        ['channel=email', []],
        ['priority=urgent', [a!]],
        ['state=waiting', [d!]],
        ['language=fr', [a!, b!]],
        ['language=fr-ca', [a!]],
        ['appVersion=2.0', [b!]],
        ['from=2026-01-05T00:00:00Z', [b!, d!]],
        ['to=2026-01-05T00:00:00Z', [a!]],
        ['from=2026-01-02T00:00:00%2B02:00&to=2026-01-06T00:00:00Z&state=open', [b!]],
      ];
      for (const [query, expected] of cases) {
        const { conversations, counts } = await list(`view=all&${query}`);
        expect(conversations.map(({ id }) => id).sort(), query).toEqual(expected.map(({ id }) => id!).sort());
        expect(counts.all, query).toBe(3);
      }
      for (const query of ['view=none', 'channel=fax', 'state=closed', 'from=yesterday', 'limit=0', 'limit=101', 'language=%25']) expect(errorCode(await ana.call('GET', `/conversations?${query}`)), query).toBe('validation_failed');
    });

    it('take any instant of a sensible year, whatever its offset, and refuse the others', async () => {
      await insert([{}]);
      const cases: [string, number][] = [['from=0000-01-01T00:00:00Z', 400], ['to=9999-12-31T23:59:59Z', 400], ['from=1999-12-31T23:59:59Z', 400], ['from=2026-01-01T00:00:00%2B20:00', 200], ['to=2026-01-01T00:00:00-23:59', 200]];
      for (const [query, status] of cases) {
        const answer = await ana.call('GET', `/conversations?view=all&${query}`);
        expect(answer.statusCode, `${query} ${answer.body}`).toBe(status);
        if (status === 400) expect(errorCode(answer)).toBe('validation_failed');
      }
      for (const at of ['0000-01-01 00:00:00+00', '2026-01-01 00:00:00+19']) {
        const cursor = Buffer.from(JSON.stringify([at, 'cnv_x'])).toString('base64url');
        expect(errorCode(await ana.call('GET', `/conversations?view=all&cursor=${cursor}`)), at).toBe('validation_failed');
      }
    });

    it('show what a row needs, and never whose claim is taken for a proof (SU-103)', async () => {
      const { id, number, proof } = await open('First line\nsecond line', { email: 'zoe@example.com', name: 'Zoé', userId: 'u-1', context: { locale: 'fr-FR', app: { version: '3.1' } } });
      await change(id, { assigneeId: ben.id, tags: { add: ['iOS', 'Billing'] }, priority: 'urgent' });
      const [row] = (await list()).conversations;
      expect(row).toMatchObject({
        id, number, subject: 'First line', state: 'open', priority: 'urgent', source: 'app', language: 'fr-FR', appVersion: '3.1',
        assignee: { id: ben.id, name: expect.any(String) },
        requester: { name: 'Zoé', email: 'zoe@example.com', emailCertainty: 'claimed', userId: 'u-1', userIdVerified: false },
        tags: [{ name: 'Billing' }, { name: 'iOS' }],
        lastMessage: { kind: 'message', line: 'First line', leaving: false, email: null },
        awaitingSince: expect.any(String), snoozedUntil: null, snoozedUntilReply: false, unread: true, presence: [],
      });
      await note(id, 'For us');
      await reply(id, '\n\n**Try** again\nplease');
      expect((await list('view=waiting')).conversations[0]!.lastMessage).toEqual({ kind: 'reply', line: 'Try again', leaving: true, email: null });
      await s.client('POST', `/conversations/${id}/messages`, message(' \n Still broken'), proof);
      expect((await list()).conversations[0]!.lastMessage).toEqual({ kind: 'message', line: 'Still broken', leaving: false, email: null });
      const proven = await open('Hello', {}, { token: await s.token('u-1', { email: 'zoe@example.com' }) });
      expect((await read(proven.id)).requester).toMatchObject({ userId: 'u-1', userIdVerified: true, emailCertainty: 'vouched' });
    });

    it('count a large view without reading it whole each time, and a small one exactly', async () => {
      const access = await requireSupportDatabase(h.ctx.db, ana.principal, s.databaseId, 'viewer');
      const many = (state: SupportState, count: number) =>
        h.ctx.db.execute(sql`insert into support_conversations (id, support_database_id, number, subject, state, source) select 'cnv_' || ${state} || i, ${s.databaseId}, i + ${state === 'solved' ? 0 : 50_000}, 'x', ${state}::inlet_support_state, 'app' from generate_series(1, ${count}::int) i`);
      const counts = async () => (await listConversations(h.ctx, access, ana.id, { view: 'mine' }, { limit: 1 })).counts;
      await many('solved', COUNTED_LIVE + 200);
      await many('waiting', COUNTED_LIVE);
      expect(await counts()).toMatchObject({ solved: COUNTED_LIVE + 200, waiting: COUNTED_LIVE, all: 2 * COUNTED_LIVE + 200, to_answer: 0 });
      await h.ctx.db.execute(sql`delete from support_conversations where number <= 100 or number = 50001`);
      expect(await counts()).toMatchObject({ solved: COUNTED_LIVE + 200, waiting: COUNTED_LIVE - 1 });
      const later = Date.now() + MINUTE;
      h.ctx.now = () => later;
      expect(await counts()).toMatchObject({ solved: COUNTED_LIVE + 100, all: 2 * COUNTED_LIVE + 99 });
      // Below the bound it is exact again, at once.
      await h.ctx.db.execute(sql`delete from support_conversations where number <= 1000`);
      expect(await counts()).toMatchObject({ solved: 200, all: 2 * COUNTED_LIVE + 99 });
    });
  });

  describe('who may read', () => {
    it('is a Viewer or above, and a secret key, which has no Mine, no Mentions, no marker and sees nobody (SU-080, SU-112)', async () => {
      const { id } = await open();
      const vic = await addMember(h, s, 'vic', 'viewer');
      expect(await ids('', vic.call)).toEqual([id]);
      expect(await search('crashes', vic.call)).toEqual([id]);
      await note(id, 'Look', [vic.id]);
      await ok(vic.call('POST', `/conversations/${id}/presence`, { writing: true }), 204);
      // They cannot write here.
      expect((await read(id, vic.call)).presence).toEqual([{ userId: vic.id, writing: false }]);
      await markRead(id, 1, vic.call);

      const { conversations, counts } = await list('', byKey);
      expect(conversations).toMatchObject([{ id, unread: null, presence: [] }]);
      expect(counts).toMatchObject({ to_answer: 1, mine: 0, mentions: 0 });
      expect(await read(id, byKey)).toMatchObject({ id, readTo: null, unread: null, draft: null, presence: [] });
      expect(await search('crashes', byKey)).toEqual([id]);
      for (const view of ['mine', 'mentions']) expect(errorCode(await byKey('GET', `/conversations?view=${view}`))).toBe('insufficient_scope');
      expect(errorCode(await byKey('POST', `/conversations/${id}/read`, { position: 1 }))).toBe('insufficient_scope');
      expect(errorCode(await byKey('POST', `/conversations/${id}/presence`, { writing: false }))).toBe('insufficient_scope');
      expect(errorCode(await byKey('DELETE', `/conversations/${id}/presence`))).toBe('insufficient_scope');
    });

    it('is nobody else, and a conversation of another database does not exist here', async () => {
      const { id, number } = await open();
      const other = await setupSupport(h);
      const eve = await addMember(h, other, 'eve', 'admin');
      const calls: [Parameters<Call>[0], string, object?][] = [
        ['GET', ''], ['GET', `/${id}`], ['POST', '/search', { query: 'crashes' }], ['POST', `/${id}/read`, { position: 1 }], ['POST', `/${id}/presence`, { writing: false }],
      ];
      for (const [method, path, body] of calls) {
        const cross = await withKey(h.app, other.secretKey, method, `${s.base}/conversations${path}`, body);
        expect(errorCode(cross), path).toBe('support_database_not_found');
        expect((await withKey(h.app, s.key, method, `${s.base}/conversations${path}`, body)).statusCode, path).toBe(403);
        if (path.includes(id)) expect(errorCode(await eve.call(method, `/conversations${path}`, body)), path).toBe('conversation_not_found');
      }
      expect(errorCode(await eve.call('GET', `/conversations/${number}`))).toBe('conversation_not_found');
      expect(await search('crashes', eve.call)).toEqual([]);
      expect(await ids('view=all', eve.call)).toEqual([]);
    });
  });

  describe('one conversation', () => {
    it('is the newest 200 entries, then those before, with what the requester sent (SU-100)', async () => {
      const context = { platform: 'ios', app: { version: '1.0' }, locale: 'fr-FR' };
      const { id, number, proof } = await open('One', { context, attributes: { plan: 'pro' }, email: 'zoe@example.com', installationId: crypto.randomUUID() });
      await s.client('POST', `/conversations/${id}/messages`, message('Two', { context: { ...context, app: { version: '1.1' } } }), proof);
      await h.ctx.db.execute(sql`insert into support_entries (id, support_database_id, conversation_id, position, kind, user_id, text, markdown) select 'ent_' || i, ${s.databaseId}, ${id}, i, 'note', ${ben.id}, 'n' || i, 'n' || i from generate_series(3, 250) i`);
      await h.ctx.db.execute(sql`update support_conversations set last_position = 250 where id = ${id}`);
      await ok(ana.call('PUT', `/conversations/${id}/draft`, { kind: 'reply', markdown: 'Mine' }), 204);
      const first = await read(id);
      expect(first.entries.map(({ position }) => position)).toEqual(Array.from({ length: 200 }, (_, i) => 51 + i));
      expect(first).toMatchObject({
        id, number, mergedFrom: null, before: 51, readTo: 0, language: 'fr-FR', appVersion: '1.1', attributes: { plan: 'pro' },
        firstContext: { app: { version: '1.0' } }, latestContext: { platform: 'ios', app: { version: '1.1' } },
        requester: { email: 'zoe@example.com', emailCertainty: 'claimed', userId: null, userIdVerified: false, deviceId: expect.any(String), installationId: expect.any(String) },
        draft: { kind: 'reply', markdown: 'Mine' },
      });
      const rest = await read(id, ana.call, `?before=${first.before}`);
      expect(rest.entries.map(({ position }) => position)).toEqual(Array.from({ length: 50 }, (_, i) => 1 + i));
      expect(rest.before).toBeNull();
      expect((await read(id, ben.call)).draft).toBeNull();
      expect((await read(String(number))).id).toBe(id);
      for (const none of ['cnv_none', '999', '99999999999999999999']) expect(errorCode(await ana.call('GET', `/conversations/${none}`)), none).toBe('conversation_not_found');
      expect((await read(id, ana.call, '?before=99999999999')).entries).toHaveLength(200);
      // Fewer, for who cannot read them all at once: the same entries, page after page.
      const few = await read(id, ana.call, '?limit=30');
      expect([few.entries.length, few.entries.at(-1)!.position, few.before]).toEqual([30, 250, 221]);
      const next = await read(id, ana.call, `?limit=30&before=${few.before}`);
      expect([next.entries.length, next.entries.at(-1)!.position, next.before]).toEqual([30, 220, 191]);
      for (const limit of ['0', '201', 'x']) expect((await ana.call('GET', `/conversations/${id}?limit=${limit}`)).statusCode, limit).toBe(400);
    });

    it('shows the team a reply on its way with the instant it leaves, and then that it left', async () => {
      const { id } = await open();
      const sent = await reply(id, 'Zanzibar');
      expect((await read(id, ben.call)).entries.find((entry) => entry.id === sent.id)).toMatchObject({ status: 'leaving', leavesAt: expect.any(String), releasedAt: null, author: { kind: 'user', id: ana.id } });
      expect(await search('zanzibar', ben.call)).toEqual([id]);
      await releaseDueReplies(h.ctx, Date.now() + 11_000);
      expect((await read(id)).entries.find((entry) => entry.id === sent.id)).toMatchObject({ status: 'sent', releasedAt: expect.any(String) });
    });

    it('leads from one that was merged to the end of its chain, and says which was asked for (SU-017)', async () => {
      const a = await open('Alpha');
      const b = await open('Bravo', {}, a.proof);
      const d = await open('Delta', {}, a.proof);
      for (const [from, into] of [[a, b], [b, d]] as const) await ok(ana.call('POST', `/conversations/${from.id}/merge`, { into: into.id }), 204);
      for (const asked of [a.id, String(a.number)]) expect(await read(asked)).toMatchObject({ id: d.id, number: d.number, mergedFrom: { id: a.id, number: a.number } });
      expect((await list('view=all')).counts).toMatchObject({ all: 1, solved: 0, to_answer: 1 });
      expect(await ids('view=all')).toEqual([d.id]);
      for (const query of [String(a.number), `#${b.number}`, 'alpha', 'delta']) expect(await search(query), query).toEqual([d.id]);
    });

    it('gives the images of its entries, and of no other database', async () => {
      const { id, proof } = await open();
      const image = (await s.upload(await png(), proof)).json().attachment.id;
      await s.client('POST', `/conversations/${id}/messages`, message('See', { attachmentIds: [image] }), proof);
      expect((await read(id)).entries.at(-1)!.attachments).toMatchObject([{ id: image }]);
      const answer = await ana.call('GET', `/attachments/${image}`);
      expect(answer.statusCode).toBe(200);
      expect(answer.headers).toMatchObject({ 'content-type': 'image/webp', 'x-content-type-options': 'nosniff', 'content-disposition': `attachment; filename="${image}.webp"`, 'cache-control': 'no-store' });
      const second = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Two' })).json().id;
      expect(errorCode(await asAdmin(h, 'GET', `/v1/support-databases/${second}/attachments/${image}`))).toBe('attachment_not_found');
      const unsent = (await s.upload(await png(), proof)).json().attachment.id;
      expect(errorCode(await ana.call('GET', `/attachments/${unsent}`))).toBe('attachment_not_found');
    });
  });

  describe('what is new to a member (SU-112, SU-085)', () => {
    it('is what others wrote after their own marker, which goes forward only and is nobody else’s', async () => {
      const { id, proof } = await open();
      const unread = async (call = ana.call) => (await list('view=all', call)).conversations[0]!.unread;
      expect([await unread(), await unread(ben.call)]).toEqual([true, true]);
      await markRead(id, 1);
      expect([await unread(), await unread(ben.call)]).toEqual([false, true]);
      expect([(await read(id)).readTo, (await read(id, ben.call)).readTo]).toEqual([1, 0]);
      // Neither an activity nor what they wrote themselves.
      await change(id, { priority: 'urgent' }, ben.call);
      await note(id, 'Mine');
      expect(await unread()).toBe(false);
      await note(id, 'Yours', [], ben.call);
      expect(await unread()).toBe(true);
      // Never past what there is, so that what comes next is new.
      await markRead(id, 99_999_999_999);
      expect((await read(id)).readTo).toBe(4);
      await markRead(id, 2);
      expect((await read(id)).readTo).toBe(4);
      await s.client('POST', `/conversations/${id}/messages`, message(), proof);
      expect(await unread()).toBe(true);
      expect(errorCode(await ana.call('POST', '/conversations/cnv_none/read', { position: 1 }))).toBe('conversation_not_found');
    });

    it('is marked by the number of the conversation as by its ID, and one that was merged marks nothing of the other', async () => {
      const a = await open('Alpha');
      const b = await open('Bravo', {}, a.proof);
      await markRead('1', 1);
      expect((await read(a.id)).readTo).toBe(1);
      await ok(ana.call('POST', `/conversations/${a.id}/merge`, { into: b.id }), 204);
      const before = (await read(b.id, ben.call)).readTo;
      for (const merged of [a.id, '1']) await markRead(merged, 2, ben.call);
      expect((await read(b.id, ben.call)).readTo).toBe(before);
      await markRead('2', 2, ben.call);
      expect((await read(b.id, ben.call)).readTo).toBe(2);
    });

    it('stays so through a merge: what they had seen of both is not new, and what they had not is', async () => {
      const a = await open('Alpha');
      const b = await open('Bravo', {}, a.proof);
      const vic = await addMember(h, s, 'vic', 'viewer');
      for (const { id } of [a, b]) await markRead(id, 1);
      await markRead(b.id, 1, ben.call);
      await ok(ana.call('POST', `/conversations/${a.id}/merge`, { into: b.id }), 204);
      const texts = async (call: Call) => {
        const { entries, readTo } = await read(b.id, call);
        return entries.filter(({ kind, position }) => kind !== 'activity' && position > readTo!).map(({ text }) => text);
      };
      expect(await texts(ana.call)).toEqual([]);
      expect((await list('view=all')).conversations[0]!.unread).toBe(false);
      // Ben had not seen the first, which is before the one he had.
      expect(await texts(ben.call)).toEqual(['Alpha', 'Bravo']);
      expect((await read(b.id, vic.call)).readTo).toBe(0);
      expect(await h.ctx.db.$count(supportReadMarkers, eq(supportReadMarkers.conversationId, a.id))).toBe(0);
      // A position of the old numbering, under the old ID, marks nothing.
      await markRead(a.id, 9, vic.call);
      expect((await read(b.id, vic.call)).readTo).toBe(0);
    });

    it('is not, after a merge, what follows their marker without being news: an activity, or an entry of their own', async () => {
      const a = await open('Alpha');
      const b = await open('Bravo', {}, a.proof);
      const unseen = async (call: Call) => {
        const { entries, readTo, unread } = await read(b.id, call);
        return [unread, entries.filter(({ kind, position }) => kind !== 'activity' && position > readTo!).map(({ text }) => text)];
      };
      await markRead(a.id, 1);
      await markRead(a.id, 1, ben.call);
      await change(a.id, { priority: 'urgent' });
      await note(a.id, 'Of Ana');
      // Solved by itself, in the name of nobody.
      await change(a.id, { state: 'waiting' }, byKey);
      await h.ctx.db.execute(sql`update support_databases set auto_solve_days = 1`);
      await h.ctx.db.execute(sql`update support_conversations set state_since = now() - interval '2 days' where id = ${a.id}`);
      expect(await solveSilent(h.ctx)).toBe(1);
      await s.client('POST', `/conversations/${b.id}/messages`, message('Later'), a.proof);
      for (const call of [ana.call, ben.call]) await markRead(b.id, 2, call);
      await ok(ana.call('POST', `/conversations/${a.id}/merge`, { into: b.id }), 204);
      expect(await unseen(ana.call)).toEqual([false, []]);
      expect(await unseen(ben.call)).toEqual([true, ['Of Ana', 'Later']]);
    });

    it('is a mention until its note is read, by who may still read the database', async () => {
      const { id } = await open();
      const other = await open('Other');
      const first = await note(id, '@ben look', [ben.id]);
      const second = await note(id, '@ben again', [ben.id]);
      expect(await ids('view=mentions', ben.call)).toEqual([id]);
      expect((await list('', ben.call)).counts.mentions).toBe(1);
      expect(await ids('view=mentions')).toEqual([]);
      await read(id, ben.call);
      await markRead(id, second.position, ana.call);
      await markRead(other.id, 1, ben.call);
      await markRead(id, first.position, ben.call);
      expect(await ids('view=mentions', ben.call)).toEqual([id]);
      await markRead(id, second.position, ben.call);
      expect(await ids('view=mentions', ben.call)).toEqual([]);

      await note(id, '@ben once more', [ben.id]);
      // In another database of the project, it is not theirs to see there.
      const two = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Two' })).json().id;
      await asAdmin(h, 'PUT', `/v1/support-databases/${two}/members/${ben.id}`, { role: 'viewer' });
      const access = await requireSupportDatabase(h.ctx.db, { ...ben.principal }, s.databaseId, 'viewer');
      expect((await listConversations(h.ctx, { ...access, database: { ...access.database, id: two } }, ben.id, { view: 'mentions' }, { limit: 10 })).counts.mentions).toBe(0);
      await asAdmin(h, 'DELETE', `${s.base}/members/${ben.id}`);
      expect(errorCode(await ben.call('GET', '/conversations?view=mentions'))).toBe('support_database_not_found');
    });
  });

  it('shows members who is there, in the conversation and in the list, and no client (SU-084)', async () => {
    const { id, proof } = await open();
    await ok(ana.call('POST', `/conversations/${id}/presence`, { writing: true }), 204);
    const there = [{ userId: ana.id, writing: true }];
    expect((await read(id, ben.call)).presence).toEqual(there);
    expect((await list('', ben.call)).conversations[0]!.presence).toEqual(there);
    for (const answer of await everyClientAnswer(s, proof, id)) expect(answer).not.toContain(ana.id);
    await ok(ana.call('DELETE', `/conversations/${id}/presence`), 204);
    expect((await read(id, ben.call)).presence).toEqual([]);
    await ok(ana.call('POST', `/conversations/${id}/presence`, { writing: false }), 204);
    const later = Date.now() + 12_001;
    h.ctx.now = () => later;
    expect((await read(id, ben.call)).presence).toEqual([]);
  });

  describe('search (SU-111)', () => {
    it('finds a word of a message, a reply and a note, a subject, an address, a name, a user ID and a number', async () => {
      const { id, number, proof } = await open('The aardvark sleeps\nwith a bandicoot', { subject: 'Cassowary trouble', email: 'Zoe@Example.com', name: 'Zoé 100% Martin', userId: 'user-77' });
      await reply(id, 'Try the **dormouse** now');
      await note(id, 'An echidna, perhaps');
      await s.client('POST', `/conversations/${id}/messages`, message('No'), proof);
      await open('Nothing to see');
      for (const query of ['aardvark', 'BANDICOOT', 'dormouse', 'echidna', 'cassowary', 'zoe@example.com', ' ZOE@example.COM ', 'zoé', 'ZOÉ 100%', 'user-77', String(number), `#${number}`, '"aardvark sleeps"', 'aardvark bandicoot', 'aardvark -wombat', 'wombat or echidna']) {
        expect(await search(query), query).toEqual([id]);
      }
      for (const query of ['"sleeps aardvark"', 'aardvar', 'aardvark -bandicoot', 'martin', 'zoe@example', 'user-7', '%', '_', 'Zoé 100_', '100%', '-nothing', '998877665544332211', '#']) {
        expect(await search(query), query).toEqual([]);
      }
    });

    it('finds the number 1042, once, though its text says it too, and the latest first', async () => {
      const [old] = await insert([{ number: 1_042_000, subject: 'About 1042' }]);
      const [exact] = await insert([{ number: 1_042, subject: 'Order 1042', lastEntryAt: new Date(Date.now() - MINUTE) }]);
      expect(await search('1042')).toEqual([old!.id, exact!.id]);
    });

    it('survives whatever is typed', async () => {
      await open("O'Brien & sons | friends!");
      for (const query of ["' & | !", '"', '""', '((', ':*', "a:* & 'b", '\\', '%_\\', '<->', '-', '!', '*', '\u0000a', '\ud800', '💥', '; drop table users', '1'.repeat(300), 'x'.repeat(500), '- - -', '"-"', 'or', 'or or']) {
        expect((await ana.call('POST', '/conversations/search', { query })).statusCode, query).toBe(200);
      }
      expect(await search("o'brien")).toHaveLength(1);
      for (const query of ['', '   ', 'x'.repeat(501)]) expect(errorCode(await ana.call('POST', '/conversations/search', { query })), query.slice(0, 5)).toBe('validation_failed');
    });

    it('never finds a filtered one, nor anything of another database', async () => {
      const spam = await open('Pangolin offer', { email: 'spam@example.com' });
      await ok(ana.call('POST', `/conversations/${spam.id}/spam`));
      const other = await setupSupport(h);
      await other.openAs({}, message('Pangolin', { subject: 'Pangolin', email: 'spam@example.com', name: 'Pangolin', userId: 'pangolin' }));
      for (const query of ['pangolin', 'spam@example.com', '1']) expect(await search(query), query).toEqual([]);
    });

    it('looks in Filtered alone when asked, so that a person filtered by mistake is found (SU-063)', async () => {
      const spam = await open('Pangolin offer', { email: 'zoe@example.com' });
      const kept = await open('Pangolin too', { email: 'zoe@example.com' });
      await ok(ana.call('POST', `/conversations/${spam.id}/spam`));
      const within = async (place: string, query: string) => (await ok<Listed>(ana.call('POST', '/conversations/search', { query, in: place }))).conversations.map(({ id }) => id);
      for (const query of ['pangolin', 'zoe@example.com']) {
        expect(await within('filtered', query), query).toEqual([spam.id]);
        expect(await within('inbox', query), query).toEqual([kept.id]);
      }
      expect([await within('filtered', String(spam.number)), await within('filtered', String(kept.number))]).toEqual([[spam.id], []]);
      expect(errorCode(await ana.call('POST', '/conversations/search', { query: 'x', in: 'all' }))).toBe('validation_failed');
    });

    // One word may be in most of what there is: the two ways of looking must find the same.
    it('gives the same pages for a word in a few conversations and for one in most', async () => {
      const access = await requireSupportDatabase(h.ctx.db, ana.principal, s.databaseId, 'viewer');
      await h.ctx.db.execute(sql`insert into support_conversations (id, support_database_id, number, subject, source, last_entry_at) select 'cnv_x' || i, ${s.databaseId}, i, case when i % 700 = 0 then 'common rare' else 'x' end, 'app', now() - (i / 3) * interval '1 minute' from generate_series(1, 6000) i`);
      await h.ctx.db.execute(sql`insert into support_entries (id, support_database_id, conversation_id, position, kind, text) select 'ent_x' || i, ${s.databaseId}, 'cnv_x' || i, 1, 'message', 'common ' || case when i % 500 = 0 then 'rare' else 'thing' end from generate_series(1, 6000) i where i % 700 <> 0`);
      await h.ctx.db.execute(sql`insert into support_participants (id, support_database_id, conversation_id, is_requester) select 'prt_x' || i, ${s.databaseId}, 'cnv_x' || i, true from generate_series(1, 6000) i`);
      const all = async (query: string, pages: number) => {
        const found: string[] = [];
        let cursor: string | null | undefined;
        for (let n = 0; n < pages && cursor !== null; n += 1) {
          const page = await searchConversations(h.ctx, access, ana.id, query, { limit: 7, ...(cursor ? { cursor } : {}) });
          found.push(...page.conversations.map(({ number }) => String(number)));
          cursor = page.nextCursor;
        }
        return found.map(Number);
      };
      const order = Array.from({ length: 6_000 }, (_, i) => i + 1).sort((a, b) => Math.floor(a / 3) - Math.floor(b / 3) || (`cnv_x${a}` < `cnv_x${b}` ? 1 : -1));
      expect(await all('common', 4)).toEqual(order.slice(0, 28));
      expect(await all('rare', 9)).toEqual(order.filter((i) => i % 700 === 0 || i % 500 === 0));
    });
  });

  describe('with 20,000 conversations', () => {
    const plan = async (query: SQL) => JSON.stringify((await h.ctx.db.execute(sql`explain (analyze, format json) ${query}`)).rows[0]);
    /** Rows read of the conversations, those a filter then removed included. */
    const readRows = (text: string) =>
      [...text.matchAll(/\{"Node Type":"[^"]*(?:Scan)"(?:(?!"Node Type").)*?"Relation Name":"support_conversations"(?:(?!"Node Type").)*/g)].reduce((sum, [node]) => {
        const of = (key: string) => Number(new RegExp(`"${key}":([\\d.]+)`).exec(node)?.[1] ?? 0);
        return sum + (of('Actual Rows') + of('Rows Removed by Filter')) * of('Actual Loops');
      }, 0);

    beforeEach(async () => {
      // As a year leaves them: one in ten is not solved, and those are the latest.
      await h.ctx.db.execute(sql`
        insert into support_conversations (id, support_database_id, number, subject, state, source, assignee_id, awaiting_since, snoozed_until, filtered_reason, filtered_at, last_entry_at)
        select 'cnv_p' || i, ${s.databaseId}, i, 'Subject ' || i,
               (case when i > 2000 then 'solved' when i % 3 = 0 then 'waiting' when i % 3 = 1 then 'open' else 'new' end)::inlet_support_state, 'app',
               case i % 4 when 0 then ${ana.id} when 1 then ${ben.id} end,
               case when i <= 2000 and i % 3 > 0 then now() - i * interval '1 minute' end,
               case when i <= 2000 and i % 10 = 0 then now() + i * interval '1 minute' end,
               case when i % 50 = 7 then 'spam' end, case when i % 50 = 7 then now() end,
               now() - i * interval '1 minute'
          from generate_series(1, 20000) i`);
      // Those that have waited the longest, for a crash group: To answer would read them all first if its index held them.
      await h.ctx.db.execute(sql`update support_conversations set snoozed_group = 'cgr_1' where number between 1800 and 2000 and snoozed_until is null`);
      await h.ctx.db.execute(sql`insert into support_entries (id, support_database_id, conversation_id, position, kind, text) select 'ent_p' || i, ${s.databaseId}, 'cnv_p' || i, 1, 'note', 'x' from generate_series(1, 20000) i`);
      await h.ctx.db.execute(sql`insert into support_mentions (entry_id, user_id) select 'ent_p' || i * 60, ${ana.id} from generate_series(1, 30) i`);
      await h.ctx.db.execute(sql`insert into support_mentions (entry_id, user_id, seen_at) select 'ent_p' || i, ${ben.id}, now() from generate_series(1, 20000) i`);
      for (const table of ['support_conversations', 'support_entries', 'support_mentions']) await h.ctx.db.execute(sql.raw(`vacuum analyze ${table}`));
    });

    it('reads each view and the counts by an index, and no more than it shows', async () => {
      const INDEX: Record<SupportView, RegExp> = {
        mine: /support_conversations_(assignee|latest)_idx/, unassigned: /support_conversations_(assignee|latest)_idx/, mentions: /support_mentions_unseen_idx/,
        to_answer: /support_conversations_to_answer_idx/, waiting: /support_conversations_state_idx/, solved: /support_conversations_state_idx/,
        snoozed: /support_conversations_snoozed_idx/, filtered: /support_conversations_filtered_idx/, all: /support_conversations_latest_idx/,
      };
      for (const view of SUPPORT_VIEWS) {
        const filter: InboxFilter = { view };
        const text = await plan(pageSql(s.databaseId, ana.id, filter, { limit: 50 }));
        expect(text, view).toMatch(INDEX[view]);
        expect(text, view).not.toMatch(/"Node Type":"Seq Scan"/);
        expect(readRows(text), view).toBeLessThanOrEqual(view === 'mine' || view === 'unassigned' ? 2_000 : 120);
      }
      // And a page of rows reads the proposals of its own conversations alone.
      await h.ctx.db.execute(sql`insert into support_proposals (conversation_id, markdown, credential_id, last_seen) select 'cnv_p' || i, 'x', 'cred_1', 0 from generate_series(1, 20000) i`);
      await h.ctx.db.execute(sql`vacuum analyze support_proposals`);
      const rows = await plan(rowsQuery(h.ctx.db, ana.id, Array.from({ length: 50 }, (_, i) => `cnv_p${i + 1}`), Date.now()).getSQL());
      expect(rows).toMatch(/support_proposals_pkey/);
      expect(rows).toMatch(/support_entries_position_idx/);
      expect(rows).not.toMatch(/"Node Type":"Seq Scan"[^{}]*"Relation Name":"support_(proposals|entries|conversations)"/);
      // The largest may be read in any order: what counts is that it stops.
      expect(readRows(await plan(countsSql(s.databaseId, ana.id)))).toBeLessThanOrEqual(SUPPORT_VIEWS.length * (COUNTED_LIVE + 1) * 1.5);
    });
  });
});
