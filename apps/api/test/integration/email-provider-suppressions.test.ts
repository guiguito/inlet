import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailConnections, emailOptOuts, emailSuppressions } from '../../src/db/schema.js';
import { readDueSuppressions, suppressionTimings } from '../../src/services/email/provider-suppressions.js';
import { ProviderRefusal } from '../../src/services/email/providers/contract.js';
import { addressHash } from '../../src/services/email/suppressions.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, databaseRow, deliver } from '../setup/mail.js';

/** The suppression list of a provider (EM-236, EM-055 to EM-057): read each day, and written to when an Admin lifts. */

type Entry = { address: string; reason: 'hard_bounce' | 'complaint' | 'manual' | null; enteredAt: Date | null };
const content = { en: { format: 'text', subject: 's', preheader: '', text: 't' } };

describe('the suppression list of a provider', () => {
  let h: Harness;
  let id: string;
  let projectId: string;
  let fake: FakeProvider;
  let entries: Entry[];
  let asked: (Date | undefined)[];
  let removals: string[];
  let refusal: Error | null;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    [entries, asked, removals, refusal] = [[], [], [], null];
    fake.suppressions = {
      list: async function* (_signal, since) {
        asked.push(since);
        if (refusal) throw refusal;
        const all = entries.filter(({ enteredAt }) => !since || (enteredAt ?? new Date()) >= since);
        for (let at = 0; at < all.length; at += 2) yield all.slice(at, at + 2);
      },
      remove: async (address) => {
        if (refusal) throw refusal;
        removals.push(address);
        entries = entries.filter((one) => one.address !== address);
      },
    };
    projectId = await createProject(h, 'Shop');
    id = await database('Harbour');
  });
  const database = async (name: string): Promise<string> => (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name })).json().id;
  const call = async (method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, status = 200, of = id) => {
    const answer = await asAdmin(h, method, `/v1/email-databases/${of}${path}`, body);
    expect(answer.statusCode, answer.body).toBe(status);
    return answer.json();
  };
  const entry = (address: string, reason: Entry['reason'] = 'hard_bounce', enteredAt: Date | null = new Date(Date.now() - 60_000)): Entry => ({ address, reason, enteredAt });
  const suppressed = async (of = id) => (await h.ctx.db.select().from(emailSuppressions).where(eq(emailSuppressions.emailDatabaseId, of)).orderBy(emailSuppressions.addressNormalized)).filter(({ liftedAt }) => liftedAt === null).map(({ address, reason, source }) => `${address} ${reason} ${source}`);
  const optedOut = async (address: string, of = id) => {
    const hash = addressHash(await databaseRow(h.ctx, of), { key: address });
    return (await h.ctx.db.select().from(emailOptOuts).where(eq(emailOptOuts.addressHash, hash))).map(({ subject }) => subject);
  };
  const tomorrow = () => h.ctx.db.execute(sql`update email_connections set suppressions_next_at = suppressions_next_at - interval '1 day'`);

  it('is read when a connection is new and each day, with addresses of its own people and hashes of everybody else', async () => {
    const { connectionId } = await connectFake(h.ctx, id);
    await call('POST', '/contacts', { address: 'Ada@example.com' }, 201);
    await call('POST', '/messages', { to: 'written@example.com', content }, 202);
    await deliver(h.ctx);
    entries = [entry('ada@example.com', 'complaint'), entry('Written@example.com'), entry('stranger@example.com'), entry('other@example.com', 'complaint'), entry('hand@example.com', 'manual'), entry('why@example.com', null), entry('not an address')];
    expect(await readDueSuppressions(h.ctx)).toBe(1);
    expect(await suppressed()).toEqual(['ada@example.com complaint provider', 'Written@example.com hard_bounce provider']);
    expect([await optedOut('stranger@example.com'), await optedOut('other@example.com'), await optedOut('hand@example.com')]).toEqual([['hard_bounce'], ['complaint'], []]);
    // Nowhere, but for the row of the message to somebody else.
    const tables = await h.ctx.db.execute<{ name: string }>(sql`select relname as name from pg_class where relkind in ('r', 'p') and not relispartition and relnamespace = 'public'::regnamespace`);
    for (const { name } of tables.rows) expect((await h.ctx.db.execute(sql`select 1 from ${sql.identifier(name)} t where t::text ~* '(stranger|other|hand|why)@example' limit 1`)).rows, name).toEqual([]);
    // Refused here as there, without a row that names them; only their number is told.
    await call('POST', '/messages', { to: 'stranger@example.com', content }, 409);
    expect(await call('POST', '/suppressions/search', {})).toMatchObject({ total: 2, byHashOnly: 2 });
    expect((await h.ctx.db.select().from(emailActivity)).filter(({ kind }) => kind === 'provider_suppressions_read')).toMatchObject([{ subjectId: connectionId, details: { entries: 7, added: 4, byHashOnly: 2 } }]);

    expect(await readDueSuppressions(h.ctx)).toBe(0);
    entries.push(entry('new@example.com', 'hard_bounce', new Date()));
    await tomorrow();
    expect(await readDueSuppressions(h.ctx)).toBe(1);
    // What is new, and a day more.
    expect(asked[0]).toBeUndefined();
    expect(Date.now() - asked[1]!.getTime()).toBeGreaterThan(23 * 3_600_000);
    expect(await optedOut('new@example.com')).toEqual(['hard_bounce']);
    expect((await call('GET', `/connections/${connectionId}`)).suppressionList).toMatchObject({ readAt: expect.any(String), problem: null });
    // On request, whole again.
    await call('POST', `/connections/${connectionId}/import-suppressions`, undefined, 202);
    await readDueSuppressions(h.ctx);
    expect(asked[2]).toBeUndefined();
  });

  it('does not bring back what was lifted here, unless the provider entered it since', async () => {
    await connectFake(h.ctx, id);
    await call('POST', '/contacts', { address: 'ada@example.com' }, 201);
    entries = [entry('ada@example.com')];
    await readDueSuppressions(h.ctx);
    const lift = { address: 'ada@example.com', reason: 'hard_bounce', confirm: 'ada@example.com' };
    expect(await call('POST', '/suppressions/remove', lift)).toEqual({ inForce: null, removedAtProvider: [] });
    await tomorrow();
    await readDueSuppressions(h.ctx);
    expect(await suppressed()).toEqual([]);
    entries = [entry('ada@example.com', 'hard_bounce', null)];
    await h.ctx.db.update(emailConnections).set({ suppressionsNextAt: null });
    await readDueSuppressions(h.ctx);
    expect(await suppressed()).toEqual([]);
    entries = [entry('ada@example.com', 'hard_bounce', new Date(Date.now() + 1_000))];
    await tomorrow();
    await readDueSuppressions(h.ctx);
    expect(await suppressed()).toHaveLength(1);
  });

  it('an address that was deleted updates its hash and is never stored (EM-057)', async () => {
    await connectFake(h.ctx, id);
    const { contact } = await call('POST', '/contacts', { address: 'gone@example.com' }, 201);
    await call('DELETE', `/contacts/${contact.id}`);
    entries = [entry('gone@example.com', 'complaint')];
    await readDueSuppressions(h.ctx);
    expect([await suppressed(), await optedOut('gone@example.com')]).toEqual([[], ['complaint']]);
  });

  it('a lift removes the entry at the provider when asked, before it lifts anything here (EM-055)', async () => {
    await connectFake(h.ctx, id);
    await call('POST', '/contacts', { address: 'ada@example.com' }, 201);
    entries = [entry('ada@example.com'), entry('stranger@example.com', 'complaint')];
    await readDueSuppressions(h.ctx);
    const lift = (address: string, reason: string, more: object = {}, status = 200) => call('POST', '/suppressions/remove', { address, reason, confirm: address, ...more }, status);
    refusal = new ProviderRefusal('The credential may not use suppressions:delete.', true);
    expect((await lift('ada@example.com', 'hard_bounce', { atProvider: true }, 502)).error).toMatchObject({ code: 'provider_refused', message: expect.stringContaining('suppressions:delete') });
    expect(await suppressed()).toHaveLength(1);
    refusal = null;
    expect(await lift('ada@example.com', 'hard_bounce', { atProvider: true })).toEqual({ inForce: null, removedAtProvider: ['Fake account'] });
    expect(removals).toEqual(['ada@example.com']);
    expect((await h.ctx.db.select().from(emailSuppressions))[0]!.providerEntryRemovedAt).toBeInstanceOf(Date);

    // Known by its hash alone: the question has to be answered, since the lift leaves no trace.
    expect((await lift('stranger@example.com', 'complaint', {}, 400)).error.details[0].path).toBe('atProvider');
    await lift('stranger@example.com', 'hard_bounce', { atProvider: true }, 404);
    await lift('stranger@example.com', 'complaint', { atProvider: true });
    expect(await optedOut('stranger@example.com')).toEqual([]);
    await h.ctx.db.update(emailConnections).set({ suppressionsNextAt: null });
    await readDueSuppressions(h.ctx);
    expect(await optedOut('stranger@example.com')).toEqual([]);
    // The person's own wish is not lifted by going round.
    await call('POST', '/suppressions', { address: 'left@example.com', reason: 'unsubscribed_all' });
    await lift('left@example.com', 'unsubscribed_all', { atProvider: true }, 409);
    expect(removals).toHaveLength(2);
  });

  it('two email databases on one account each take what is theirs, and only an Admin’s lift touches the account', async () => {
    const other = await database('Other');
    await connectFake(h.ctx, id);
    await connectFake(h.ctx, other);
    await call('POST', '/contacts', { address: 'ada@example.com' }, 201);
    await call('POST', '/contacts', { address: 'bob@example.com' }, 201, other);
    entries = [entry('ada@example.com'), entry('bob@example.com')];
    expect(await readDueSuppressions(h.ctx)).toBe(2);
    expect([await suppressed(), await suppressed(other)]).toEqual([['ada@example.com hard_bounce provider'], ['bob@example.com hard_bounce provider']]);
    expect([await optedOut('bob@example.com'), await optedOut('ada@example.com', other)]).toEqual([['hard_bounce'], ['hard_bounce']]);
    await call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'hard_bounce', confirm: 'ada@example.com', atProvider: true });
    expect(await optedOut('ada@example.com', other)).toEqual(['hard_bounce']);
  });

  it('says why it could not be read, and asks again later: an hour, or a day for a refusal', async () => {
    const { connectionId } = await connectFake(h.ctx, id);
    const wait = async () => {
      const { suppressionList } = await call('GET', `/connections/${connectionId}`);
      return [suppressionList.readAt, suppressionList.problem, Math.round((Date.parse(suppressionList.nextAt) - Date.now()) / 3_600_000)];
    };
    refusal = new Error('no answer');
    await readDueSuppressions(h.ctx);
    expect(await wait()).toEqual([null, expect.stringContaining('did not answer'), 1]);
    refusal = new ProviderRefusal('This API key may only send.', true);
    await h.ctx.db.execute(sql`update email_connections set suppressions_next_at = now()`);
    await readDueSuppressions(h.ctx);
    expect(await wait()).toEqual([null, 'This API key may only send.', 24]);
    // It was never read, so the first that succeeds is whole.
    refusal = null;
    await tomorrow();
    await readDueSuppressions(h.ctx);
    expect([asked.at(-1), await wait()]).toEqual([undefined, [expect.any(String), null, 24]]);
  });

  it('a long list holds back no other, and one interrupted is read whole again, with what it had taken', async () => {
    const slow = await connectFake(h.ctx, id);
    const all = [entry('a1@example.com'), entry('a2@example.com')];
    let stop = false;
    let go: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => (go = resolve));
    const read: string[] = [];
    fake.suppressions!.list = async function* (signal, since) {
      read.push(since ? 'new' : 'whole');
      const first = read.length === 1;
      yield [all[0]!];
      // Somebody who comes meanwhile is not kept waiting for the end of this one.
      if (first) await Promise.race([waiting, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))]);
      yield [all[1]!];
    };
    suppressionTimings.lookAgainMs = 50;
    const pass = readDueSuppressions(h.ctx, () => stop);
    const until = async (what: () => Promise<boolean>) => {
      for (let n = 0; n < 100 && !(await what()); n += 1) await new Promise((resolve) => setTimeout(resolve, 30));
      expect(await what()).toBe(true);
    };
    await until(async () => (await optedOut('a1@example.com')).length === 1);
    const other = await database('Other');
    await connectFake(h.ctx, other);
    await until(async () => (await optedOut('a2@example.com', other)).length === 1);
    stop = true;
    await pass;
    go();
    const [left] = await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, slow.connectionId));
    expect(left).toMatchObject({ suppressionsReadAt: null, suppressionsNextAt: null, suppressionsProblem: null });
    expect([await optedOut('a1@example.com'), await optedOut('a2@example.com')]).toEqual([['hard_bounce'], []]);
    await readDueSuppressions(h.ctx);
    expect([await optedOut('a2@example.com'), read]).toEqual([['hard_bounce'], ['whole', 'whole', 'whole']]);
    suppressionTimings.lookAgainMs = 20_000;
  });

  it('an address known by its hash that becomes a contact is shown, says why, and is lifted like any other', async () => {
    await connectFake(h.ctx, id);
    entries = [entry('later@example.com', 'complaint')];
    await readDueSuppressions(h.ctx);
    expect(await call('POST', '/suppressions/search', { search: 'later@' })).toMatchObject({ total: 0, byHashOnly: 1 });
    const csv = async () => (await asAdmin(h, 'GET', `/v1/email-databases/${id}/export/suppressions?format=csv`)).body;
    expect(await csv()).not.toContain('later@');
    const { contact } = await call('POST', '/contacts', { address: 'Later@example.com' }, 201);
    expect(await call('POST', '/suppressions/search', {})).toMatchObject({ total: 1, byHashOnly: 0, suppressions: [{ address: 'Later@example.com', reason: 'complaint', source: 'provider', contactId: contact.id }] });
    expect(await csv()).toContain('Later@example.com');
    expect((await call('POST', '/messages', { to: 'later@example.com', content }, 409)).error.code).toBe('recipient_suppressed');
    // Its lift is remembered now, so the same entry does not bring it back.
    expect(await call('POST', '/suppressions/remove', { address: 'later@example.com', reason: 'complaint', confirm: 'later@example.com' })).toEqual({ inForce: null, removedAtProvider: [] });
    await h.ctx.db.update(emailConnections).set({ suppressionsNextAt: null });
    await readDueSuppressions(h.ctx);
    expect(await suppressed()).toEqual([]);
    // Deleted, it is a hash again.
    await call('DELETE', `/contacts/${contact.id}`);
    entries = [entry('later@example.com', 'hard_bounce', new Date())];
    await h.ctx.db.update(emailConnections).set({ suppressionsNextAt: null });
    await readDueSuppressions(h.ctx);
    expect(await optedOut('later@example.com')).toEqual(['hard_bounce']);
  });

  it('takes in a long list of strangers in seconds', async () => {
    await connectFake(h.ctx, id);
    entries = Array.from({ length: 5_000 }, (_, n) => entry(`s${n}@example.com`));
    fake.suppressions!.list = async function* () {
      for (let at = 0; at < entries.length; at += 1_000) yield entries.slice(at, at + 1_000);
    };
    const begun = Date.now();
    await readDueSuppressions(h.ctx);
    expect(Date.now() - begun).toBeLessThan(5_000);
    expect(await h.ctx.db.$count(emailOptOuts)).toBe(5_000);
  });
});
