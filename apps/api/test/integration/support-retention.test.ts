import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { supportActivity, supportConversations, supportDatabases, supportEntries } from '../../src/db/schema.js';
import { requireSupportDatabase } from '../../src/services/access.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { exportConversations } from '../../src/services/support/exports.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { runSupportRetention } from '../../src/services/support/retention.js';
import { asAdmin, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { addMember, countQueries, message, setupSupport, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** How long conversations are kept, and what can be taken out of them: SU-140, SU-141. */

describe('retention and exports of support', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    vi.restoreAllMocks();
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    ana = await addMember(h, s, 'ana');
  });

  const c = supportConversations;
  const NOW = new Date('2030-03-31T12:00:00Z');
  const monthsAgo = (months: number, days = 0) => sql`${NOW.toISOString()}::timestamptz - make_interval(months => ${months}, days => ${days})`;
  const open = async (text = 'It crashes', as: Proof = {}, over: Record<string, unknown> = {}) => (await s.openAs(as, message(text, over))).conversation.id;
  const set = (id: string, values: Record<string, unknown>) => h.ctx.db.update(c).set(values).where(eq(c.id, id));
  const left = async () => (await h.ctx.db.select({ id: c.id }).from(c)).map(({ id }) => id).toSorted();
  const setting = (retentionMonths: number | null) => h.ctx.db.update(supportDatabases).set({ retentionMonths });
  const pass = () => runSupportRetention(h.ctx, NOW);
  /** Many conversations at once, each with one message. */
  const fill = async (count: number, state = 'solved', at = monthsAgo(25)) => {
    await h.ctx.db.execute(sql`
      insert into support_conversations (id, support_database_id, number, subject, state, source, last_entry_at, last_position, last_client_position)
      select 'cnv_f' || n, ${s.databaseId}, 100000 + n, case when n = 7 then '=HYPERLINK("https://evil.example")' else 'Subject ' || n end, ${state}::inlet_support_state, 'app', ${at}, 1, 1 from generate_series(1, ${count}::int) n`);
    await h.ctx.db.execute(sql`insert into support_participants (id, support_database_id, conversation_id, is_requester, name) select 'prt_f' || n, ${s.databaseId}, 'cnv_f' || n, true, 'Person ' || n from generate_series(1, ${count}::int) n`);
    await h.ctx.db.execute(sql`insert into support_entries (id, support_database_id, conversation_id, position, client_position, kind, participant_id, text) select 'ent_f' || n, ${s.databaseId}, 'cnv_f' || n, 1, 1, 'message', 'prt_f' || n, 'Text ' || n from generate_series(1, ${count}::int) n`);
  };

  describe('retention (SU-140)', () => {
    it('deletes what is solved or waits for the person after 24 months, with its files, and never what waits for the team', async () => {
      const ids: Record<string, string> = {};
      const image = (await s.upload(await png())).json();
      ids.solved = (await s.openAs({ secret: image.participantSecret }, message('Look', { attachmentIds: [image.attachment.id] }))).conversation.id;
      for (const name of ['waiting', 'new', 'open', 'young', 'filtered']) ids[name] = await open();
      for (const [name, id] of Object.entries(ids)) {
        const state = name === 'young' || name === 'filtered' ? 'solved' : name;
        await set(id, { state, lastEntryAt: name === 'young' ? monthsAgo(24, -1) : monthsAgo(25), ...(name === 'filtered' && { filteredReason: 'spam', filteredAt: new Date() }) });
      }
      const [file] = (await h.ctx.db.execute<{ storage_key: string }>(sql`select storage_key from support_attachments`)).rows;
      expect(await h.ctx.storage.get(file!.storage_key)).not.toBeNull();

      expect(await pass()).toBe(2);
      expect(await left()).toEqual([ids.new, ids.open, ids.young, ids.filtered].toSorted());
      expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.conversationId, ids.solved!))).toBe(0);
      await runPurgeBatch(h.ctx);
      expect(await h.ctx.storage.get(file!.storage_key)).toBeNull();
      expect(await pass()).toBe(0);
    });

    it('follows each database, at the bounds of the operator, and keeps all without limit (FD-032)', async () => {
      const id = await open();
      await set(id, { state: 'solved', lastEntryAt: monthsAgo(5) });
      await setting(null);
      expect(await pass()).toBe(0);
      await setting(3);
      h.ctx.env.limits = { ...h.ctx.env.limits, supportRetentionMonthsMin: 6 };
      expect(await pass()).toBe(0);
      h.ctx.env.limits = { ...h.ctx.env.limits, supportRetentionMonthsMin: 1 };
      expect(await pass()).toBe(1);
    });

    it('takes those merged into it along, and looks again under the lock', async () => {
      const first = await s.openAs();
      const proof = { secret: first.participantSecret! };
      const [from, into] = [first.conversation.id, await open('Other', proof)];
      expect((await ana.call('POST', `/conversations/${from}/merge`, { into })).statusCode).toBe(204);
      await set(from, { lastEntryAt: monthsAgo(30) });
      await set(into, { state: 'solved', lastEntryAt: monthsAgo(1) });
      expect(await pass()).toBe(0);
      await set(into, { lastEntryAt: monthsAgo(25) });
      // The person writes between the look and the lock.
      const spy = vi.spyOn(h.ctx.db, 'transaction').mockImplementationOnce(async (work, config) => {
        spy.mockRestore();
        await set(into, { state: 'open' });
        return h.ctx.db.transaction(work, config);
      });
      expect(await pass()).toBe(0);
      await set(into, { state: 'solved' });
      expect(await pass()).toBe(1);
      expect(await left()).toEqual([]);
    });

    it('goes on by batches of 500 past one that cannot be deleted', async () => {
      await fill(1_003);
      const batches: number[] = [];
      const execute = h.ctx.db.execute.bind(h.ctx.db);
      vi.spyOn(h.ctx.db, 'execute').mockImplementation(((query: Parameters<typeof execute>[0]) => {
        const answer = execute(query);
        void answer.then(({ rows }) => rows.length > 1 && batches.push(rows.length));
        return answer;
      }) as typeof execute);
      const transaction = h.ctx.db.transaction.bind(h.ctx.db);
      let calls = 0;
      vi.spyOn(h.ctx.db, 'transaction').mockImplementation((work, config) => ((calls += 1) === 3 ? Promise.reject(new Error('no')) : transaction(work, config)));
      expect(await pass()).toBe(1_002);
      expect(batches).toEqual([500, 500, 3]);
      expect(await left()).toHaveLength(1);
    }, 60_000);
  });

  describe('the team’s export (SU-141)', () => {
    const get = (query = '', by = ana) => by.call('GET', `/export${query}`);

    it('gives conversations with their entries and notes as JSON, attachments by name, and no secret', async () => {
      const image = (await s.upload(await png(), {}, 'my screen.png')).json();
      const proof = { secret: image.participantSecret as string };
      const id = await open('It crashes', proof, { email: 'zoe@example.com', name: 'Zoe', userId: 'zoe-1', attributes: { plan: 'pro' }, attachmentIds: [image.attachment.id] });
      await ana.call('POST', `/conversations/${id}/notes`, { markdown: 'A *note*' });
      await ana.call('PATCH', `/conversations/${id}`, { tags: { add: ['Billing'] } });
      const answer = await get('?format=json');
      expect(answer.statusCode, answer.body).toBe(200);
      expect(answer.headers['content-disposition']).toMatch(/^attachment; filename="inlet-sup_\w+-conversations-\d{4}-\d\d-\d\d\.json"$/);
      const { conversations } = answer.json();
      expect(conversations).toHaveLength(1);
      expect(conversations[0]).toMatchObject({ id, number: 1, subject: 'It crashes', tags: ['Billing'], attributes: { plan: 'pro' }, participants: [{ name: 'Zoe', email: 'zoe@example.com', emailCertainty: 'claimed', userId: 'zoe-1', userIdVerified: false }] });
      expect(conversations[0].entries.map((one: { kind: string }) => one.kind)).toEqual(['message', 'note', 'activity']);
      expect(conversations[0].entries[0].attachments).toEqual(['my screen.png']);
      const { rows: hidden } = await h.ctx.db.execute<{ one: string }>(sql`select secret as one from support_databases union select secret_hash from support_devices union select client_payload_hash from support_entries where client_payload_hash is not null union select storage_key from support_attachments`);
      expect(hidden).toHaveLength(4);
      for (const { one } of hidden) expect(answer.body).not.toContain(one);
      expect(answer.body).not.toMatch(/isp_|iut_|secret|hash/i);
    });

    it('is for a Viewer and a secret key, as a filter selects, and is in the log without naming anybody (SU-134)', async () => {
      const vic = await addMember(h, s, 'vic', 'viewer');
      const [one, two] = [await open(), await open()];
      await set(two, { state: 'solved' });
      await set(await open('Spam'), { filteredReason: 'spam', filteredAt: new Date() });
      const ids = async (answer: Awaited<ReturnType<typeof get>>) => answer.json().conversations.map(({ id }: { id: string }) => id);
      expect(await ids(await get('?format=json', vic))).toEqual([one, two]);
      expect(await ids(await get('?format=json&state=solved'))).toEqual([two]);
      expect(await ids(await get('?format=json&view=filtered'))).toHaveLength(1);
      expect(await ids(await get('?format=json&tag=none'))).toEqual([]);
      expect((await withKey(h.app, s.secretKey, 'GET', `${s.base}/export`)).statusCode).toBe(200);
      expect((await withKey(h.app, s.key, 'GET', `${s.base}/export`)).statusCode).toBe(403);
      // A filter misspelt would be none, and the file would hold everybody.
      expect((await get('?format=json&sate=solved')).statusCode).toBe(400);
      expect((await h.ctx.db.select().from(supportActivity)).filter(({ kind }) => kind === 'conversations_exported').map(({ actorUserId, details }) => [actorUserId, details])).toEqual([
        [vic.id, { format: 'json' }], [ana.id, { format: 'json' }], [ana.id, { format: 'json' }], [ana.id, { format: 'json' }], [null, { format: 'csv' }],
      ]);
    });

    it('streams 5,000 conversations a page at a time, and neutralises a cell that begins a formula', async () => {
      await fill(5_000);
      const access = await requireSupportDatabase(h.ctx.db, ana.principal, s.databaseId, 'viewer');
      for (const format of ['csv', 'json'] as const) {
        const queries = countQueries(h);
        const text = exportConversations(h.ctx, access, { filter: { view: 'all' }, format });
        await text.next();
        expect(queries(), format).toBeLessThan(5);
        // Nothing is held while whoever downloads waits.
        const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`);
        expect(rows).toEqual([]);
        let [parts, whole, longest] = [0, '', 0];
        for await (const part of text) [parts, whole, longest] = [parts + 1, whole + part, Math.max(longest, part.length)];
        expect(parts).toBeGreaterThan(20);
        expect(longest).toBeLessThan(whole.length / 20);
        if (format === 'csv') {
          expect(whole.trimEnd().split('\r\n')).toHaveLength(5_000);
          expect(whole).toContain(`"'=HYPERLINK(""https://evil.example"")"`);
        } else expect(whole.match(/"text":"Text \d+"/g)).toHaveLength(5_000);
      }
    }, 60_000);
  });

  describe('the JSON export while conversations are merged', () => {
    const seed = async () => {
      const first = await s.openAs({}, message('Text one'));
      const proof = { secret: first.participantSecret! };
      const ids = [first.conversation.id];
      for (const text of ['Text two', 'Text three', 'Text four']) ids.push(await open(text, proof));
      return ids as [string, string, string, string];
    };
    /** The file, with `act` once `after` conversations were written. */
    const exported = async (after: number, act: () => Promise<unknown>, filter: object = {}) => {
      const access = await requireSupportDatabase(h.ctx.db, ana.principal, s.databaseId, 'viewer');
      let [whole, seen] = ['', 0];
      for await (const part of exportConversations(h.ctx, access, { filter: { view: 'all', ...filter }, format: 'json' })) {
        whole += part;
        if (part.includes('"number"') && (seen += 1) === after) await act();
      }
      return JSON.parse(whole).conversations as { number: number; entries: { text: string | null }[]; participants: unknown[] }[];
    };
    const merge = async (from: string, into: string) => expect((await ana.call('POST', `/conversations/${from}/merge`, { into })).statusCode).toBe(204);
    const said = (of: Awaited<ReturnType<typeof exported>>) => of.map(({ number, entries }) => [number, entries.flatMap(({ text }) => text ?? [])]);

    it('writes one merged into a later one with it, once', async () => {
      const [, two, , four] = await seed();
      const file = await exported(1, () => merge(two, four));
      expect(said(file)).toEqual([[1, ['Text one']], [4, ['Text two', 'Text four']], [3, ['Text three']]]);
      expect(file.every(({ participants }) => participants.length > 0)).toBe(true);
    });

    it('writes the target again when it was written without it', async () => {
      const [one, two] = await seed();
      expect(said(await exported(1, () => merge(two, one)))).toEqual([[1, ['Text one']], [1, ['Text one', 'Text two']], [3, ['Text three']], [4, ['Text four']]]);
    });

    it('also when it was not even listed yet', async () => {
      const [one] = await seed();
      await fill(120);
      await h.ctx.db.execute(sql`update support_participants set device_id = (select device_id from support_participants where conversation_id = ${one}) where conversation_id = 'cnv_f120'`);
      const file = await exported(1, () => merge('cnv_f120', one));
      expect(said(file).filter(([number]) => number === 1)).toEqual([[1, ['Text one']], [1, ['Text one', 'Text 120']]]);
      // One merged long before is in its target and nowhere else.
      await h.ctx.db.update(c).set({ stateSince: new Date(Date.now() - 3_600_000) });
      expect(said(await exported(0, async () => {})).filter(([number]) => number === 1)).toHaveLength(1);
    });

    it('leaves out one that was deleted meanwhile', async () => {
      const [, two] = await seed();
      const file = await exported(1, () => h.ctx.db.delete(c).where(eq(c.id, two)));
      expect(said(file).map(([number]) => number)).toEqual([1, 3, 4]);
    });
  });

  describe('the export page by page, for MCP', () => {
    const page = async (body: object = {}, by = ana) => by.call('POST', '/export', body);
    type Page = { conversations: { number: number; entries: { text: string | null }[] }[]; nextCursor: string | null };
    /** Every page, with `between` after each. */
    const pages = async (body: object, between?: (seen: number) => Promise<unknown>) => {
      const all: Page[] = [];
      for (let cursor: string | null | undefined; cursor !== null; cursor = all.at(-1)!.nextCursor) {
        const answer = await page({ ...body, ...(cursor && { cursor }) });
        expect(answer.statusCode, answer.body).toBe(200);
        all.push(answer.json() as Page);
        await between?.(all.length);
      }
      return all;
    };
    const said = (all: Page[]) => all.map(({ conversations }) => conversations.map(({ number, entries }) => [number, entries.flatMap(({ text }) => text ?? [])]));

    it('gives what the JSON file holds, as the same filters select, and is in the log once', async () => {
      const vic = await addMember(h, s, 'vic', 'viewer');
      for (const text of ['One', 'Two', 'Three']) await open(text);
      const file = (await ana.call('GET', '/export?format=json')).json().conversations;
      const all = await pages({ limit: 2 });
      expect(all.map(({ conversations }) => conversations.length)).toEqual([2, 1]);
      expect(all.flatMap(({ conversations }) => conversations)).toEqual(file);
      expect((await page({ state: 'solved' }, vic)).json()).toEqual({ conversations: [], nextCursor: null });
      expect((await withKey(h.app, s.secretKey, 'POST', `${s.base}/export`, {})).statusCode).toBe(200);
      expect((await withKey(h.app, s.key, 'POST', `${s.base}/export`, {})).statusCode).toBe(403);
      expect((await h.ctx.db.select().from(supportActivity)).filter(({ kind }) => kind === 'conversations_exported')).toHaveLength(4);
      for (const body of [{ sate: 'solved' }, { cursor: 'x' }, { cursor: Buffer.from('["0000","x"]').toString('base64url') }, { cursor: Buffer.from('["2026-01-01 00:00:00+00","x"]').toString('base64url') }, { cursor: Buffer.from('["2026-01-01 00:00:00+00:00:01","0"]').toString('base64url') }, { limit: 101 }]) expect((await page(body)).statusCode, JSON.stringify(body)).toBe(400);
    });

    it('loses nothing that is merged between two pages', async () => {
      const proof = { secret: (await s.openAs({}, message('One'))).participantSecret! };
      const ids = [(await ana.call('GET', '/conversations/1')).json().id as string];
      for (const text of ['Two', 'Three']) ids.push(await open(text, proof));
      const all = await pages({ limit: 1 }, async (seen) => {
        if (seen === 1) expect((await ana.call('POST', `/conversations/${ids[2]}/merge`, { into: ids[0] })).statusCode).toBe(204);
      });
      expect(said(all)).toEqual([[[1, ['One']]], [[2, ['Two']]], [[1, ['One', 'Three']]]]);
    });

    it('ends a page early when its conversations are long', async () => {
      for (const text of ['One', 'Two']) await open(text);
      await h.ctx.db.execute(sql`insert into support_entries (id, conversation_id, support_database_id, position, kind, text, markdown) select 'ent_l' || i, (select id from support_conversations where number = 1), ${s.databaseId}, i + 1, 'note', repeat('n', 10000), 'n' from generate_series(1, 21) i`);
      await h.ctx.db.execute(sql`update support_conversations set last_position = 22 where number = 1`);
      const all = await pages({});
      expect(all.map(({ conversations }) => conversations.map(({ entries }) => entries.length))).toEqual([[22], [1]]);
      // An answer cut short still says how to go on.
      expect(Object.keys(all[0]!)[0]).toBe('nextCursor');
    });
  });

  describe('one person’s export (SU-141)', () => {
    const person = (kind: string, id: string, by = ana) => by.call('POST', '/export/person', { kind, id });

    it('gives what they wrote and were answered, the notes apart with the reason, and what is only claimed apart', async () => {
      const token = await s.token('zoe-1', { email: 'Zoe@example.com' });
      const id = await open('My own words', { token });
      await ana.call('POST', `/conversations/${id}/replies`, { markdown: 'Our **answer**', lastSeen: 1 });
      await releaseDueReplies(h.ctx, Date.now() + 11_000);
      await ana.call('POST', `/conversations/${id}/notes`, { markdown: 'Rude person' });
      await ana.call('POST', `/conversations/${id}/replies`, { markdown: 'Not sent yet', lastSeen: 99 });
      await open('Pretending', {}, { userId: 'zoe-1' });
      await open('Somebody else', {}, { userId: 'zoe-2' });
      const answer = await person('user', 'zoe-1');
      expect(answer.statusCode, answer.body).toBe(200);
      const { conversations, claimed, notes } = answer.json();
      expect(conversations).toMatchObject([{ number: 1, person: [{ userId: 'zoe-1', email: 'Zoe@example.com' }], entries: [{ kind: 'message', text: 'My own words' }, { kind: 'reply', text: 'Our answer', author: 'Support' }] }]);
      expect(claimed).toMatchObject([{ number: 2, entries: [{ text: 'Pretending' }] }]);
      expect(notes).toMatchObject({ why: expect.stringContaining('law'), notes: [{ conversation: 1, text: 'Rude person' }] });
      expect(JSON.stringify([conversations, claimed])).not.toContain('Rude');
      expect(answer.body).not.toMatch(/Not sent yet|Somebody else|ana@|assigned/);
      expect(conversations[0].merged).toEqual([]);
      expect((await person('address', 'ZOE@example.com')).json().conversations).toHaveLength(1);
      expect((await person('user', 'nobody')).json()).toMatchObject({ conversations: [], claimed: [], notes: { notes: [] } });
      expect(JSON.stringify((await h.ctx.db.select().from(supportActivity)).filter(({ kind }) => kind === 'person_exported'))).not.toMatch(/zoe/i);
    });

    // It is handed to them: a group is the team's own sorting, and its title is of everybody who met the crash.
    it('holds nothing of the crash groups it is linked to, and says where the rest of what Inlet has is', async () => {
      const token = await s.token('zoe-1');
      const id = await open('It crashes', { token });
      const crashDatabaseId = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/crash-databases`, { name: 'Harbour app' })).json().id;
      const report = { eventId: randomUUID(), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.6.0' }, kind: 'exception', release: { version: '1.4.0' }, user: { id: 'zoe-1' }, exception: { type: 'ZanzibarError', message: 'boom', handled: false, frames: [] } };
      const { groupId } = (await withKey(h.app, s.key, 'POST', `/v1/crash-databases/${crashDatabaseId}/reports`, report)).json();
      expect((await asAdmin(h, 'POST', `${s.base}/conversations/${id}/links`, { crashDatabaseId, groupId })).statusCode).toBe(201);
      const { body } = await person('user', 'zoe-1');
      expect(JSON.parse(body)).toMatchObject({ about: expect.stringMatching(/crash reports.*export/), conversations: [{ number: 1 }] });
      for (const theirs of ['ZanzibarError', groupId, crashDatabaseId, 'Harbour app']) expect(body).not.toContain(theirs);
    });

    it('holds what the conversations merged into it kept, and where a backend said it came from', async () => {
      const token = await s.token('zoe-1');
      const context = (version: string) => ({ app: { version }, locale: 'fr-FR' });
      const one = await open('First', { token }, { subject: 'My first subject', context: context('1.0'), attributes: { plan: 'free' } });
      const two = await open('Second', { token }, { subject: 'My second subject', context: context('2.0') });
      const last = (await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'person', text: 'Third', userId: 'zoe-1', source: 'Forum of Zoe' })).json().conversationId;
      for (const [from, into] of [[one, two], [two, last]]) await ana.call('POST', `/conversations/${from}/merge`, { into });
      const { conversations } = (await person('user', 'zoe-1')).json();
      expect(conversations).toHaveLength(1);
      expect(conversations[0]).toMatchObject({
        number: 3,
        sourceLabel: 'Forum of Zoe',
        merged: [
          { number: 1, subject: 'My first subject', language: 'fr-FR', appVersion: '1.0', firstContext: context('1.0'), latestContext: context('1.0'), attributes: { plan: 'free' }, sourceLabel: null },
          { number: 2, subject: 'My second subject', appVersion: '2.0' },
        ],
      });
    });
  });
});
