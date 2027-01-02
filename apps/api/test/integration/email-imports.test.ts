import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailDatabases, emailImports, type EmailDatabaseRow } from '../../src/db/schema.js';
import { CSV_BOM } from '../../src/lib/csv.js';
import { expireImportFiles, runImports } from '../../src/services/email/imports.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { emailPeople } from '../setup/email.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';

/** Imports and exports (Email PRD EM-017, EM-018, EM-056, EM-143, EM-005, 7.2). */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

describe('email imports and exports', () => {
  let h: Harness;
  let projectId: string;
  let database: EmailDatabaseRow;
  const inDatabase = (id: string) => {
    const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
    const ok = async (method: Method, path: string, body?: unknown) => {
      const answer = await call(method, path, body);
      if (answer.statusCode >= 300) throw new Error(`${answer.statusCode}: ${answer.body}`);
      return answer.json();
    };
    return {
      call,
      ok,
      ...emailPeople(call as never),
      upload: (csv: string, kind = 'contacts') => ok('POST', `/imports?kind=${kind}`, { csv, filename: 'people.csv' }),
      /** Uploaded, started and carried out. */
      bring: async (csv: string, start: Record<string, unknown> = {}, kind = 'contacts') => {
        const { id: importId } = await ok('POST', `/imports?kind=${kind}`, { csv });
        await ok('POST', `/imports/${importId}/start`, start);
        await runImports(h.ctx);
        return { ...(await ok('GET', `/imports/${importId}`)), problems: (await ok('GET', `/imports/${importId}/problems`)).problems };
      },
      text: async (path: string) => {
        const answer = await call('GET', path);
        if (answer.statusCode !== 200) throw new Error(`${answer.statusCode}: ${answer.body}`);
        return answer.body;
      },
    };
  };
  let e: ReturnType<typeof inDatabase>;
  const create = async (name: string): Promise<string> => (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name })).json().id;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    projectId = await createProject(h, 'Shop');
    const id = await create('Harbour');
    [database] = (await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, id))) as [EmailDatabaseRow];
    e = inDatabase(id);
  });

  describe('importing contacts (EM-017, EM-018)', () => {
    it('imports quoted commas, a semicolon separator and accents as written', async () => {
      const uploaded = await e.upload(`${CSV_BOM}E-mail;Prénom;Société;Tags;Siège\r\nZoé@Example.com;x;y;z;1\r\nada@example.com;Élodie;"Müller, Söhne; ""& Co""";"vip; à voir";"3"\r\n`);
      expect(uploaded).toMatchObject({ state: 'uploaded', separator: ';', records: 3, processed: 0, filename: 'people.csv', problems: [] });
      expect(uploaded.preview.rows[2]).toEqual(['ada@example.com', 'Élodie', 'Müller, Söhne; "& Co"', 'vip; à voir', '3']);
      expect(uploaded.preview.columns.map((one: { name: string; proposed: { to: string } | null }) => [one.name, one.proposed?.to ?? null])).toEqual([['E-mail', 'address'], ['Prénom', 'firstName'], ['Société', 'company'], ['Tags', 'tags'], ['Siège', null]]);
      const columns = [...uploaded.preview.columns.flatMap((one: { proposed: unknown }) => one.proposed ?? []), { column: 4, to: 'attribute', key: 'seats', type: 'number' }];
      const started = await e.call('POST', `/imports/${uploaded.id}/start`, { columns, tags: ['import-2026'] });
      expect(started.statusCode).toBe(202);
      expect(started.json().state).toBe('running');
      await runImports(h.ctx);
      const done = await e.ok('GET', `/imports/${uploaded.id}`);
      expect(done).toMatchObject({ state: 'finished', processed: 2, counts: { created: 1, updated: 0, unchanged: 0, refused: 1, leftAlone: 0 }, preview: null, error: null });
      expect((await e.ok('GET', `/imports/${uploaded.id}/problems`))).toEqual({ problems: [{ line: 2, refused: true, column: '', code: 'invalid_email_address', message: expect.any(String) }], nextCursor: null });
      const ada = await e.find({ address: 'ada@example.com' });
      expect(ada).toMatchObject({ firstName: 'Élodie', company: 'Müller, Söhne; "& Co"', attributes: { seats: 3 }, source: 'import' });
      // The API orders tags by the database's locale, which differs between machines.
      expect([...ada!.tags].sort()).toEqual(['import-2026', 'vip', 'à voir']);
      const [entry] = await e.activity();
      expect(entry).toMatchObject({ kind: 'import_finished', subjectId: uploaded.id, actor: { kind: 'user' }, details: { created: 1, refused: 1 } });
      expect(JSON.stringify(entry)).not.toContain('@');
      expect(errorCode(await e.call('POST', `/imports/${uploaded.id}/start`, {}))).toBe('sending_state_conflict');
    });

    it('takes a file sent as one, and refuses another encoding, an empty file and one of more than 50 MB', async () => {
      const send = (content: Buffer | (() => Generator<Buffer>), kind = 'contacts') => {
        const head = Buffer.from('--x\r\ncontent-disposition: form-data; name="file"; filename="a\u0000/b.csv"\r\ncontent-type: text/csv\r\n\r\n');
        const body = Readable.from((function* () { yield head; if (typeof content === 'function') yield* content(); else yield content; yield Buffer.from('\r\n--x--\r\n'); })());
        return h.app.inject({ method: 'POST', url: `/v1/email-databases/${database.id}/imports?kind=${kind}`, headers: { cookie: h.cookie, 'content-type': 'multipart/form-data; boundary=x' }, payload: body });
      };
      const sent = await send(Buffer.from('email\tname\nada@example.com\tAda\n'));
      expect(sent.statusCode, sent.body).toBe(201);
      expect(sent.json()).toMatchObject({ separator: '\t', records: 2, filename: expect.stringMatching(/b\.csv$/) });
      const latin = await send(Buffer.from('email,name\nada@example.com,Ada\nz@example.com,Zo\u00e9\n', 'latin1'));
      expect(errorCode(latin)).toBe('validation_failed');
      expect(latin.json().error.message).toMatch(/not in UTF-8: line 1|line 3/);
      expect(latin.json().error.message).toContain('CSV UTF-8');
      expect(errorCode(await send(Buffer.from('')))).toBe('validation_failed');
      expect((await send(Buffer.from('"email"x,name\nada@example.com,Ada\n'))).json().error).toMatchObject({ code: 'validation_failed', details: [{ path: 'file', line: 1 }] });
      const huge = await send(function* () { const chunk = Buffer.alloc(1024 * 1024, 'a@example.com,b\n'); for (let i = 0; i < 51; i += 1) yield chunk; });
      expect(huge.statusCode).toBe(413);
      expect(huge.json().error.message).toContain('50 MB');
      expect(errorCode(await e.call('POST', '/imports', { text: 'a' }))).toBe('validation_failed');
      const { emailContactsMax } = h.ctx.env.limits;
      h.ctx.env.limits.emailContactsMax = 2;
      try {
        expect(errorCode(await e.call('POST', '/imports', { csv: 'email\na\nb\nc\n' }))).toBe('email_limit_reached');
      } finally {
        h.ctx.env.limits.emailContactsMax = emailContactsMax;
      }
      expect((await e.ok('GET', '/imports')).imports).toHaveLength(1);
    });

    it('does not lose a first line that is a contact', async () => {
      const { id } = await e.upload('ada@example.com,Ada\nbob@example.com,Bob\n');
      expect((await e.call('POST', `/imports/${id}/start`, { columns: [{ column: 0, to: 'address' }] })).json().error).toMatchObject({ code: 'validation_failed', details: [{ path: 'header' }] });
      await e.ok('POST', `/imports/${id}/start`, { header: false, columns: [{ column: 0, to: 'address' }, { column: 1, to: 'firstName' }] });
      await runImports(h.ctx);
      expect((await e.search()).contacts.map((one: { firstName: string }) => one.firstName).sort()).toEqual(['Ada', 'Bob']);
    });

    it('needs a stated consent to subscribe anybody, and keeps it as the proof (EM-018)', async () => {
      const csv = 'email\nada@example.com\n';
      const { id } = await e.upload(csv);
      const refused = await e.call('POST', `/imports/${id}/start`, { list: 'product-updates' });
      expect(refused.json().error).toMatchObject({ code: 'validation_failed', details: [{ path: 'consent' }] });
      expect(errorCode(await e.call('POST', `/imports/${id}/start`, { sendConfirmations: true }))).toBe('validation_failed');
      expect((await e.ok('GET', `/imports/${id}`)).state).toBe('uploaded');
      await e.ok('POST', `/imports/${id}/start`, { list: 'product-updates', consent: 'Shop checkout, box ticked' });
      await runImports(h.ctx);
      expect(await e.find({ address: 'ada@example.com' })).toMatchObject({ subscriptions: [{ state: 'subscribed', source: 'import' }], consent: [{ state: 'subscribed', source: 'import', placement: 'Shop checkout, box ticked', importId: id }] });
      expect((await h.ctx.db.execute(sql`select 1 from email_messages`)).rows).toEqual([]);
    });

    it('never subscribes who left, who is suppressed or who refused, deleted or not, and says how many it left alone', async () => {
      for (const name of ['left', 'gone', 'everything', 'manual', 'fresh']) await e.upsert({ address: `${name}@example.com`, subscriptions: [{ list: 'product-updates', consent: 'Form' }] });
      await e.upsert({ address: 'left@example.com', subscriptions: [{ list: 'product-updates', state: 'unsubscribed' }], tracking: { choice: 'refused' } });
      const { contact } = await e.upsert({ address: 'gone@example.com', subscriptions: [{ list: 'product-updates', state: 'unsubscribed' }] });
      await e.ok('DELETE', `/contacts/${contact.id}`);
      await e.ok('POST', '/suppressions', { address: 'everything@example.com', reason: 'unsubscribed_all' });
      await e.upsert({ address: 'manual@example.com', subscriptions: [{ list: 'product-updates', state: 'removed' }] });
      await e.ok('POST', '/suppressions', { address: 'manual@example.com' });
      const done = await e.bring('email,first name,tracking\nLEFT@example.com,L,granted\ngone@example.com,G,\neverything@example.com,E,\nmanual@example.com,M,\nfresh@example.com,F,yes\n', { list: 'product-updates', consent: 'Old list', trackingConsent: 'Old list' });
      expect(done.counts).toEqual({ created: 1, updated: 4, unchanged: 0, refused: 0, leftAlone: 4 });
      expect(done.problems.map((problem: { line: number; code: string; refused: boolean }) => [problem.line, problem.code, problem.refused])).toEqual([[2, 'contact_unsubscribed', false], [2, 'contact_unsubscribed', false], [3, 'contact_unsubscribed', false], [4, 'contact_unsubscribed', false], [5, 'recipient_suppressed', false]]);
      const states = Object.fromEntries((await e.search()).contacts.map((one: { firstName: string; id: string }) => [one.firstName, one.id]));
      const state = async (name: string) => (await e.find({ contactId: states[name] })).subscriptions.map((one: { state: string }) => one.state);
      expect([await state('L'), await state('G'), await state('E'), await state('M'), await state('F')]).toEqual([['unsubscribed'], ['unsubscribed'], ['unsubscribed'], [], ['subscribed']]);
      expect(await e.find({ address: 'left@example.com' })).toMatchObject({ trackingChoice: 'refused' });
      expect(await e.find({ address: 'fresh@example.com' })).toMatchObject({ trackingChoice: 'granted' });
    });

    it('maps the statuses of another tool, so that opt-outs arrive with the contacts (EM-018)', async () => {
      const csv = 'Email Address,Status\na@example.com,Subscribed\nb@example.com,Unsubscribed\nc@example.com,Cleaned\nd@example.com,Spam Complaint\ne@example.com,pending\nf@example.com,archived\ng@example.com,Inactive\nh@example.com,\n';
      const done = await e.bring(csv, { list: 'product-updates', consent: 'Mailchimp audience', statuses: { Archived: 'ignore' } });
      expect(done.counts).toEqual({ created: 7, updated: 0, unchanged: 0, refused: 1, leftAlone: 0 });
      expect(done.problems).toEqual([{ line: 8, refused: true, column: 'Status', code: 'validation_failed', message: expect.stringContaining('statuses') }]);
      const read = async (name: string) => {
        const one = await e.find({ address: `${name}@example.com` });
        return [one.subscriptions[0]?.state ?? null, one.suppression];
      };
      expect(await Promise.all(['a', 'b', 'c', 'd', 'e', 'f', 'h'].map(read))).toEqual([['subscribed', null], ['unsubscribed', null], [null, 'hard_bounce'], [null, 'complaint'], ['pending', null], [null, null], [null, null]]);
      // Without a list, "unsubscribed" can only mean all of them.
      await e.bring('email,status\nz@example.com,unsubscribed\n');
      expect(await read('z')).toEqual([null, 'unsubscribed_all']);
    });

    it('subscribes nobody for a status it cannot read or tell from another (EM-018)', async () => {
      const start = { list: 'product-updates', consent: 'Old tool' };
      const refused = async (csv: string, more: Record<string, unknown>) => (await e.call('POST', `/imports/${(await e.upload(csv)).id}/start`, { ...start, ...more })).json().error;
      const french = 'email,Statut\na@example.com,Désabonné\nb@example.com,Abonné\n';
      expect(await refused(french, {})).toMatchObject({ code: 'validation_failed', details: [{ path: 'statuses' }] });
      expect(await refused('email,status\na@example.com,A-\nb@example.com,A+\n', { statuses: { 'A-': 'unsubscribed', 'A+': 'subscribed' } })).toMatchObject({ details: [{ path: 'statuses' }] });
      await e.bring(french, { ...start, statuses: { Abonné: 'subscribed', désabonné: 'unsubscribed' } });
      await e.bring('email,status\nc@example.com,✗\nd@example.com,✓\n', { ...start, statuses: { '✗': 'unsubscribed', '✓': 'subscribed' } });
      const states = await Promise.all(['a', 'b', 'c', 'd'].map(async (name) => (await e.find({ address: `${name}@example.com` })).subscriptions[0].state));
      expect(states).toEqual(['unsubscribed', 'subscribed', 'unsubscribed', 'subscribed']);
    });

    it('changes no address, takes no user ID, clears nothing with an empty cell, and leaves out what does not exist', async () => {
      const { contact } = await e.upsert({ address: 'ada@example.com', userId: 'u1', firstName: 'Ada', attributes: { seats: 3 } });
      const done = await e.bring('email,userId,firstName,language,seats\nnew@example.com,u1,New,,\nada@example.com,,,xx-nope,many\nada@example.com,u1,Ada,fr_ca,4\n,,,,\n,u1,Countess,,\nbob@example.com,1,a,b,c,d\n"x"y,1\n');
      expect(done.counts).toEqual({ created: 0, updated: 2, unchanged: 1, refused: 4, leftAlone: 0 });
      expect(done.problems.map((one: { line: number; refused: boolean; column: string; code: string }) => [one.line, one.refused, one.column, one.code])).toEqual([
        [2, true, '', 'address_change_required'], [3, false, 'language', 'validation_failed'], [3, false, 'seats', 'validation_failed'], [5, true, '', 'validation_failed'], [7, true, '', 'validation_failed'], [8, true, '', 'validation_failed'],
      ].sort((a, b) => (a[0] as number) - (b[0] as number)));
      expect(await e.find({ contactId: contact.id })).toMatchObject({ address: 'ada@example.com', firstName: 'Countess', language: 'fr-CA', attributes: { seats: 4 } });
    });

    it.each([
      [{ columns: [{ column: 9, to: 'address' }] }, 'columns.0.column'],
      [{ columns: [{ column: 1, to: 'firstName' }] }, 'columns'],
      [{ columns: [{ column: 0, to: 'address' }, { column: 0, to: 'firstName' }] }, 'columns.1'],
      [{ columns: [{ column: 0, to: 'address' }, { column: 1, to: 'address' }] }, 'columns.1'],
      [{ columns: [{ column: 0, to: 'address' }, { column: 1, to: 'list', list: 'nope' }] }, 'columns.1.list'],
      [{ list: 'nope', consent: 'x' }, 'list'],
      [{ columns: [{ column: 0, to: 'address' }, { column: 1, to: 'tracking' }] }, 'trackingConsent'],
      [{ columns: [{ column: 0, to: 'address' }, { column: 1, to: 'list', list: 'product-updates' }] }, 'consent'],
      // `list` would subscribe those whose column says that they left.
      [{ columns: [{ column: 0, to: 'address' }, { column: 1, to: 'list', list: 'product-updates' }], list: 'product-updates', consent: 'x' }, 'list'],
    ])('refuses to start with %j', async (start, path) => {
      const { id } = await e.upload('email,name\nada@example.com,Ada\n');
      const answer = await e.call('POST', `/imports/${id}/start`, start);
      expect(answer.json().error).toMatchObject({ code: 'validation_failed', details: [{ path }] });
    });

    it('keeps the opt-out of a line whose name or tag is too long, and subscribes nobody the file calls suppressed', async () => {
      await e.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'product-updates', consent: 'Form' }] });
      const long = 'x'.repeat(201);
      const done = await e.bring(`email,company,tags,status,suppressions\nada@example.com,${long},"ok,${long}",unsubscribed,\nbob@example.com,B,,subscribed,manual\n`, { list: 'product-updates', consent: 'Old tool' });
      expect(done.counts).toEqual({ created: 1, updated: 1, unchanged: 0, refused: 0, leftAlone: 1 });
      expect(done.problems.map((one: { line: number; refused: boolean; column: string; code: string }) => [one.line, one.refused, one.column, one.code])).toEqual([[2, false, 'company', 'validation_failed'], [2, false, 'tags', 'validation_failed'], [3, false, '', 'recipient_suppressed']]);
      expect(await e.find({ address: 'ada@example.com' })).toMatchObject({ company: null, tags: ['ok'], subscriptions: [{ state: 'unsubscribed' }] });
      expect(await e.find({ address: 'bob@example.com' })).toMatchObject({ company: 'B', subscriptions: [], suppression: 'manual' });
    });

    it('shows the first lines cut, however long they are', async () => {
      const answer = await e.call('POST', '/imports', { csv: `email,notes\n${Array.from({ length: 10 }, (_, i) => `p${i}@example.com,${i}${'x'.repeat(900_000)}`).join('\n')}` });
      expect(answer.statusCode).toBe(201);
      expect(answer.body.length).toBeLessThan(20_000);
      expect(answer.json().preview.rows[1]).toEqual(['p0@example.com', `0${'x'.repeat(299)}…`]);
    });

    it('goes on where it was after a stop and after a crash, with two workers, and counts no line twice', async () => {
      const lines = Array.from({ length: 120 }, (_, i) => (i % 10 === 0 ? 'not an address,x' : `p${i}@example.com,P${i}`));
      const { id } = await e.upload(`email,firstName\n${lines.join('\n')}\n`);
      await e.ok('POST', `/imports/${id}/start`, {});
      let checks = 0;
      await runImports(h.ctx, () => (checks += 1) > 41);
      const stopped = await e.ok('GET', `/imports/${id}`);
      expect(stopped).toMatchObject({ state: 'running', processed: 40, counts: { created: 36, refused: 4 } });
      // A process that died holds its lease until it ends.
      await h.ctx.db.update(emailImports).set({ leaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(emailImports.id, id));
      await runImports(h.ctx);
      expect((await e.ok('GET', `/imports/${id}`)).processed).toBe(40);
      await h.ctx.db.update(emailImports).set({ leaseExpiresAt: null }).where(eq(emailImports.id, id));
      // One that was only slow comes back while another works: the second to write a line writes nothing.
      let taken = false;
      await Promise.all([
        runImports(h.ctx, () => {
          if (!taken) void h.ctx.db.update(emailImports).set({ leaseExpiresAt: null }).where(eq(emailImports.id, id)).then(() => runImports(h.ctx));
          taken = true;
          return false;
        }),
      ]);
      await expect.poll(async () => (await e.ok('GET', `/imports/${id}`)).state).toBe('finished');
      expect(await e.ok('GET', `/imports/${id}`)).toMatchObject({ processed: 120, counts: { created: 108, updated: 0, unchanged: 0, refused: 12 } });
      expect((await e.search()).total).toBe(108);
      expect((await e.ok('GET', `/imports/${id}/problems?limit=5`))).toMatchObject({ problems: { length: 5 }, nextCursor: '42' });
      expect((await e.ok('GET', `/imports/${id}/problems?limit=100&cursor=42`)).problems).toHaveLength(7);
      expect((await e.activity()).filter((entry: { kind: string }) => entry.kind === 'import_finished')).toHaveLength(1);
    });

    it('says so when its file is gone, and stops when its database is', async () => {
      const { id } = await e.upload('email\nada@example.com\n');
      await e.ok('POST', `/imports/${id}/start`, {});
      await h.ctx.storage.delete(`email/${database.id}/imports/${id}.csv`);
      await runImports(h.ctx);
      expect(await e.ok('GET', `/imports/${id}`)).toMatchObject({ state: 'failed', error: expect.stringContaining('Upload it again') });
      // Its file deleted by the pass of the seventh day, or by an erasure, while it was being started or ran.
      const expired = await e.upload('email\nada@example.com\nbob@example.com\n');
      await e.ok('POST', `/imports/${expired.id}/start`, {});
      await h.ctx.db.update(emailImports).set({ filesDeletedAt: new Date(), fileKey: null }).where(eq(emailImports.id, expired.id));
      await runImports(h.ctx);
      expect(await e.ok('GET', `/imports/${expired.id}`)).toMatchObject({ state: 'failed', processed: 0 });
      const erased = await e.upload(`email\n${Array.from({ length: 500 }, (_, i) => `p${i}@example.com`).join('\n')}\n`);
      await e.ok('POST', `/imports/${erased.id}/start`, {});
      let lines = 0;
      await runImports(h.ctx, () => {
        if ((lines += 1) === 3) void h.ctx.db.update(emailImports).set({ filesDeletedAt: new Date(), fileKey: null }).where(eq(emailImports.id, erased.id)).execute();
        return false;
      });
      await h.ctx.db.update(emailImports).set({ leaseExpiresAt: null }).where(eq(emailImports.id, erased.id));
      await runImports(h.ctx);
      const { state, processed } = await e.ok('GET', `/imports/${erased.id}`);
      expect(state).toBe('failed');
      expect(processed).toBeLessThan(500);
      const other = await e.upload('email\nada@example.com\n');
      await e.ok('POST', `/imports/${other.id}/start`, {});
      await e.ok('DELETE', '');
      await runImports(h.ctx);
      expect((await h.ctx.db.execute(sql`select storage_key from storage_purge_queue`)).rows).toContainEqual({ storage_key: `email/${database.id}/imports/${other.id}.csv` });
    });

    it('deletes the file and the refusals seven days after, and keeps the figures (EM-018)', async () => {
      const { id } = await e.bring('email\nada@example.com\nnope\n');
      const waiting = await e.upload('email\nada@example.com\n');
      const fileKey = `email/${database.id}/imports/${id}.csv`;
      expect(await expireImportFiles(h.ctx)).toBe(0);
      await h.ctx.db.execute(sql`update email_imports set created_at = created_at - interval '8 days', finished_at = finished_at - interval '7 days 1 minute'`);
      expect(await expireImportFiles(h.ctx)).toBe(2);
      await runPurgeBatch(h.ctx);
      expect(await h.ctx.storage.get(fileKey)).toBeNull();
      expect(await e.ok('GET', `/imports/${id}`)).toMatchObject({ counts: { created: 1, refused: 1 }, filesDeletedAt: expect.any(String) });
      expect((await e.ok('GET', `/imports/${id}/problems`)).problems).toEqual([]);
      expect(errorCode(await e.call('POST', `/imports/${waiting.id}/start`, {}))).toBe('not_found');
    });
  });

  // --- Everything a contact may hold, for the way there and back --------------------------------

  const HOSTILE = ['=1+1', '+33 6 12', '-1+1', '@SUM(A1)', "'=x", "''+y", "'t Hart", '\t=z', '-5', 'true', '3', '"quoted"', '', '  ', '\uFEFF', '+1;=1+1;\'=2', 'x\n-1+1\t@a', '＝1', 'a,b;c', 'line\r\nbreak', '2026-12-24T09:00:00Z', 'é😀', '[x]', '{y}', '1e5', ' padded '];
  async function fillPeople() {
    await e.list({ name: 'Beta', doubleOptIn: false, alsoSubscribeTo: ['product-updates'] });
    await e.list({ name: 'News', doubleOptIn: true });
    for (const [i, value] of HOSTILE.entries()) await e.upsert({ address: `h${i}@example.com`, firstName: value, company: value, attributes: { text: value, source: value, id: i, number: i % 2 ? -i / 4 : 1e21, on: i % 2 === 0 }, tags: { set: value.trim() && !/[\t\r\n]/.test(value) ? [value, 'Z'] : ['Z'] } });
    await e.upsert({ address: 'Ada.L@münchen.example', userId: '-17', firstName: 'Ada', lastName: 'Lovelace', language: 'fr-CA', timezone: 'Europe/Paris', subscriptions: [{ list: 'beta', consent: 'Booth, "Berlin"\nhall 3' }, { list: 'news' }], tracking: { choice: 'granted', consent: 'Asked in the app' } });
    await e.upsert({ address: 'spaces@example.com', userId: ' u 1 ' });
    await e.upsert({ address: 'quotes@example.com', userId: '"u2"' });
    await e.upsert({ address: 'left@example.com', subscriptions: [{ list: 'beta', consent: 'x' }, { list: 'news', consent: 'y' }], tracking: { choice: 'refused' } });
    await e.upsert({ address: 'left@example.com', subscriptions: [{ list: 'news', state: 'unsubscribed' }, { list: 'product-updates', state: 'removed' }] });
    await e.upsert({ address: 'everything@example.com', subscriptions: [{ list: 'news', consent: 'y' }] });
    await e.ok('POST', '/suppressions', { address: 'everything@example.com', reason: 'unsubscribed_all', note: '=asked' });
    await e.ok('POST', '/suppressions', { address: 'everything@example.com' });
    await e.ok('POST', '/suppressions', { address: 'stranger@example.com', note: 'Rang, angry' });
    await h.ctx.db.execute(sql`update email_contacts set marketing_paused_until = now() + interval '30 days' where user_id = '-17'`);
    await h.ctx.db.execute(sql`update email_contacts set created_at = date_trunc('second', now()) - interval '400 days' - row_number * interval '1 hour' from (select id as of, row_number() over (order by id) from email_contacts) n where n.of = id`);
    await h.ctx.db.execute(sql`update email_suppressions set created_at = date_trunc('second', now()) - interval '200 days'`);
    await h.ctx.db.execute(sql`update email_subscriptions set since = date_trunc('second', since) - interval '100 days'`);
  }
  /** Every table about people, as it stands, but what an import itself writes of its own run. */
  const everything = async () => {
    const tables = ['email_contacts', 'email_contact_tags', 'email_attribute_keys', 'email_lists', 'email_subscriptions', 'email_list_daily', 'email_consent_records', 'email_confirmations', 'email_suppressions', 'email_opt_outs', 'email_messages', 'email_segments', 'email_recipients', 'storage_purge_queue'];
    return Object.fromEntries(await Promise.all(tables.map(async (table) => [table, (await h.ctx.db.execute(sql`select to_jsonb(t) as row from ${sql.identifier(table)} t order by to_jsonb(t)::text`)).rows.map(({ row }) => row)])));
  };
  const CONSENT = { consent: 'Export of Inlet', trackingConsent: 'Export of Inlet' };

  it('gives an export of contacts that imports again and changes nothing at all (EM-143)', async () => {
    await fillPeople();
    const csv = await e.text('/export/contacts?format=csv');
    const before = await everything();
    const done = await e.bring(csv, CONSENT);
    expect(done.problems).toEqual([]);
    expect(done.counts).toEqual({ created: 0, updated: 0, unchanged: HOSTILE.length + 5, refused: 0, leftAlone: 0 });
    expect(await everything()).toEqual(before);
    const again = await e.bring(await e.text('/export/suppressions?format=csv'), {}, 'suppressions');
    expect(again.counts).toMatchObject({ created: 0, updated: 0, refused: 0 });
    expect(await everything()).toEqual(before);
  });

  it('gives an export that makes the same people in a new database (EM-143)', async () => {
    await fillPeople();
    const csv = await e.text('/export/contacts');
    const other = inDatabase(await create('Second'));
    await other.list({ name: 'Beta', doubleOptIn: false, alsoSubscribeTo: ['product-updates'] });
    await other.list({ name: 'News', doubleOptIn: true });
    const done = await other.bring(csv, CONSENT);
    expect(done.problems).toEqual([]);
    expect(done.counts).toEqual({ created: HOSTILE.length + 5, updated: 0, unchanged: 0, refused: 0, leftAlone: 0 });
    await other.bring(await e.text('/export/suppressions'), {}, 'suppressions');

    // Everything but what belongs to the import: IDs, how each came, and when its rows were written.
    const read = async (of: typeof e) => {
      const document = JSON.parse(await of.text('/export/contacts?format=json'));
      const consent = (record: Record<string, any>) => [record['state'], (record['placement'] ?? '').replace(/^Export of Inlet\. Before: (?:(.*), )?[a-z_]+, [^,]+$/s, '$1'), record['wording']];
      return document.contacts
        .map(({ id: _, source: __, updatedAt: ___, ...contact }: Record<string, any>) => ({
          ...contact,
          subscriptions: contact['subscriptions'].map(({ listKey, state, since }: Record<string, string>) => ({ listKey, state, since })),
          suppressions: contact['suppressions'].map(({ reason, note, createdAt }: Record<string, string>) => ({ reason, note, createdAt })),
          // The last proof of each state in force: the whole history stays with the JSON.
          consent: contact['subscriptions'].map(({ listId, state }: Record<string, string>) => consent({ placement: '', ...contact['consent'].findLast((record: Record<string, string | null>) => record['listId'] === listId && record['state'] === state) })),
        }))
        .sort((a: { address: string }, b: { address: string }) => (a.address < b.address ? -1 : 1));
    };
    const [first, second] = [await read(e), await read(other)];
    expect(second).toEqual(first);
    expect((await other.suppressions()).total).toBe((await e.suppressions()).total);
    // Who left stays gone there too.
    expect((await other.batch([{ address: 'left@example.com', subscriptions: [{ list: 'news', consent: 'z' }] }])).results[0].subscriptions[0].error.code).toBe('contact_unsubscribed');
  });

  describe('exporting (EM-143, EM-005)', () => {
    it('neutralises what a spreadsheet would run, and nothing else', async () => {
      for (const [i, company] of ['=cmd()', '+1', '-1', '-1+1', '@a', "'t Hart"].entries()) await e.upsert({ address: `n${i}@example.com`, company });
      const rows = (await e.text('/export/contacts')).split('\r\n').slice(1, -1).map((line) => line.split(',')[4]);
      expect(rows).toEqual(["'=cmd()", "'+1", '-1', "'-1+1", "'@a", "'t Hart"]);
    });

    it('leaves nothing to run where a spreadsheet cuts lines at semicolons, as in most of Europe', async () => {
      await e.upsert({ address: 'n@example.com', company: 'Acme;=cmd()', attributes: { a: 'x\n=1+1\n', b: ';\t@a;', c: "'=1;'=1", d: '；＝1;＝1' } });
      const csv = await e.text('/export/contacts');
      expect(csv.split(/[;\t\r\n]/).filter((cell) => /^[=+@＝-]/.test(cell))).toEqual([]);
      expect(csv).toContain("Acme;'=cmd()");
      expect((await e.bring(csv, CONSENT)).counts).toMatchObject({ unchanged: 1, updated: 0 });
    });

    it('refuses what would be no filter, and so the export of everybody', async () => {
      await e.upsert({ address: 'in@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      await e.upsert({ address: 'out@example.com' });
      for (const query of ['subscription=subscribed', 'segmnet=seg_1', 'search=in@example.com', 'sending=cmp_1']) expect(errorCode(await e.call('GET', `/export/contacts?${query}`)), query).toBe('validation_failed');
      expect(errorCode(await e.call('GET', '/export/suppressions?tag=x'))).toBe('validation_failed');
      for (const [path, body] of [['/export/contacts', { subscription: 'subscribed' }], ['/export/contacts', { tga: 'x' }], ['/contacts/search', { subscription: 'subscribed' }]] as const) expect(errorCode(await e.call('POST', path, body))).toBe('validation_failed');
      expect((await e.text('/export/contacts?subscription=subscribed&list=product-updates')).split('\r\n')).toHaveLength(3);
    });

    it('exports what filters match, in as many pages as it takes, and answers an error before it begins', async () => {
      await h.ctx.db.execute(sql`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, source, language) select 'ctc_' || n, ${database.id}, n || '@example.com', n || '@example.com', 'h' || n, 'user', case when n % 2 = 0 then 'fr' end from generate_series(1, 1203) n`);
      const all = JSON.parse(await e.text('/export/contacts?format=json'));
      expect(all).toMatchObject({ emailDatabaseId: database.id, contacts: { length: 1_203 } });
      expect(new Set(all.contacts.map((one: { id: string }) => one.id)).size).toBe(1_203);
      expect(all.contacts[0]).not.toHaveProperty('addressHash');
      expect((await e.text('/export/contacts?language=fr')).split('\r\n')).toHaveLength(603);
      expect(errorCode(await e.call('GET', '/export/contacts?segment=seg_none'))).toBe('not_found');
      // A search may hold an address, which no address of a request does.
      expect((await e.ok('POST', '/export/contacts', { search: '77@', limit: 5 })).items).toHaveLength(5);
      const page = await e.ok('POST', '/export/contacts', { limit: 1_000 });
      expect((await e.ok('POST', '/export/contacts', { limit: 1_000, cursor: page.nextCursor }))).toMatchObject({ items: { length: 203 }, nextCursor: null });
    });

    it('exports the suppressions with the opt-outs, and says how many have no address any more', async () => {
      await e.list({ name: 'News', doubleOptIn: false });
      await e.upsert({ address: 'left@example.com', subscriptions: [{ list: 'news', state: 'unsubscribed' }] });
      const { contact } = await e.upsert({ address: 'gone@example.com', subscriptions: [{ list: 'news', state: 'unsubscribed' }] });
      await e.ok('DELETE', `/contacts/${contact.id}`);
      const both = (await e.upsert({ address: 'both@example.com', subscriptions: [{ list: 'news', state: 'unsubscribed' }] })).contact;
      await e.ok('POST', '/suppressions', { address: 'both@example.com', note: '=1' });
      await e.ok('DELETE', `/contacts/${both.id}`);
      const csv = await e.text('/export/suppressions');
      expect(csv).not.toContain('gone@');
      expect(csv.split('\r\n').slice(0, -1).map((line) => line.replace(CSV_BOM, '').split(',').slice(0, 5)).sort()).toEqual([['address', 'reason', 'list', 'note', 'source'], ['both@example.com', 'manual', '', "'=1", 'user'], ['both@example.com', 'unsubscribed', 'news', '', 'user'], ['left@example.com', 'unsubscribed', 'news', '', 'user']]);
      expect(JSON.parse(await e.text('/export/suppressions?format=json'))).toMatchObject({ suppressions: { length: 3 }, withoutAddress: 1 });
      const items = [];
      for (let cursor: string | undefined; ; ) {
        const page = await e.ok('POST', '/export/suppressions', { limit: 1, ...(cursor ? { cursor } : {}) });
        items.push(...page.items);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(items).toHaveLength(3);

      // Carried to a new database, they stop the same people.
      const other = inDatabase(await create('Second'));
      expect((await other.bring(csv, {}, 'suppressions')).problems.map((problem: { column: string }) => problem.column)).toEqual(['list', 'list']);
      await other.list({ name: 'News', doubleOptIn: false });
      expect((await other.bring(csv, {}, 'suppressions')).counts).toMatchObject({ created: 2, unchanged: 1, refused: 0 });
      expect((await other.upsert({ address: 'left@example.com' })).contact.subscriptions).toMatchObject([{ listKey: 'news', state: 'unsubscribed' }]);
      expect((await other.suppressions()).suppressions).toMatchObject([{ address: 'both@example.com', reason: 'manual', note: '=1', source: 'import' }]);
    });

    it('does not bring back from a file what an Admin lifted since', async () => {
      await e.ok('POST', '/suppressions', { address: 'a@example.com' });
      const csv = await e.text('/export/suppressions');
      await e.ok('POST', '/suppressions/remove', { address: 'a@example.com', reason: 'manual' });
      expect((await e.bring(csv, {}, 'suppressions')).counts).toMatchObject({ created: 0, unchanged: 1 });
      expect((await e.suppressions()).total).toBe(0);
    });

    it('exports the messages of a sending without their content, and the templates', async () => {
      const { contact } = await e.upsert({ address: 'ada@example.com' });
      const template = await e.ok('POST', '/templates', { name: 'Receipt', purpose: 'transactional', content: { en: { format: 'blocks', subject: 'Your order', preheader: '', markdown: 'Hello **you**' } } });
      await h.ctx.db.execute(sql`insert into email_messages (id, email_database_id, contact_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state, subject, labels, values)
        select 'msg_' || n, ${database.id}, ${contact.id}, 'ada@example.com', 'ada@example.com', 'example.com', 'transactional', ${template.id}, 'transactional', 'test.inlet', 1, 'delivered', '=Order', '{a,b}', '{"value.code": "s3cret", "unsubscribe_url": "https://example.com/e/u/token"}' from generate_series(1, 3) n`);
      expect(errorCode(await e.call('GET', '/export/messages'))).toBe('validation_failed');
      const csv = await e.text(`/export/messages?sending=${template.id}`);
      expect(csv.split('\r\n')).toHaveLength(5);
      expect(csv).toContain("'=Order");
      expect(csv).not.toContain('s3cret');
      expect(JSON.parse(await e.text(`/export/messages?sending=${template.id}&format=json`)).messages).toMatchObject([{ id: 'msg_1', labels: ['a', 'b'], state: 'delivered' }, {}, {}]);
      expect(JSON.parse(await e.text('/export/messages?sending=tpl_none&format=json')).messages).toEqual([]);
      expect(await e.text('/export/templates')).toContain('markdown,Your order,,Hello **you**,');
      expect(JSON.parse(await e.text('/export/templates?format=json')).templates).toMatchObject([{ key: template.key, draft: { content: { en: { subject: 'Your order' } } }, published: null }]);

      // EM-143: all that is held of one person, and no link that acts in their place (EM-092).
      await h.ctx.db.execute(sql`insert into email_message_events (email_database_id, message_id, type) values (${database.id}, 'msg_1', 'delivered')`);
      // Nor what the log hides from the start: a sign-in link that still waits to leave (EM-078).
      await h.ctx.db.execute(sql`update email_messages set store_content = false, state = 'queued', values = '{"value.link": "https://example.com/sign-in/once"}' where id = 'msg_3'`);
      const text = await e.text(`/contacts/${contact.id}/export`);
      expect(text).not.toContain('sign-in/once');
      expect(JSON.parse(text)).toMatchObject({ contact: { id: contact.id, address: 'ada@example.com', suppressions: [] }, consent: [], received: [], messages: [{ id: 'msg_1', values: { 'value.code': 's3cret' }, events: [{ type: 'delivered' }], attachments: [] }, {}, {}] });
      expect(text).not.toMatch(/unsubscribe_url|token|[hH]ash/);
      expect(errorCode(await e.call('GET', '/contacts/ctc_none/export'))).toBe('not_found');
    });

    it('imports for a Creator or a key, and exports for a Viewer, in their project only (7.2)', async () => {
      const url = `/v1/email-databases/${database.id}`;
      const publishable = (await createCredential(h, projectId, 'publishable')).secret;
      const key = (await createCredential(h, projectId, 'secret')).secret;
      const elsewhere = (await createCredential(h, await createProject(h, 'Other'), 'secret')).secret;
      for (const [method, path] of [['GET', '/export/contacts'], ['POST', '/imports'], ['GET', '/imports']] as const) {
        expect(errorCode(await withKey(h.app, publishable, method, `${url}${path}`, method === 'POST' ? { csv: 'a' } : undefined))).toBe('insufficient_scope');
        expect((await withKey(h.app, elsewhere, method, `${url}${path}`, method === 'POST' ? { csv: 'a' } : undefined)).statusCode).toBeGreaterThanOrEqual(403);
      }
      const uploaded = await withKey(h.app, key, 'POST', `${url}/imports`, { csv: 'email\nada@example.com\n' });
      expect(uploaded.statusCode).toBe(201);
      await withKey(h.app, key, 'POST', `${url}/imports/${uploaded.json().id}/start`, {});
      await runImports(h.ctx);
      expect((await e.activity())[0]).toMatchObject({ kind: 'import_finished', actor: { kind: 'key' } });
      const other = inDatabase(await create('Second'));
      expect(errorCode(await other.call('GET', `/imports/${uploaded.json().id}`))).toBe('not_found');
    });
  });
});
