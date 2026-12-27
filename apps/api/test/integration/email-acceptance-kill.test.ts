import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testSlot } from '../../../../scripts/local-services.mjs';
import { adapters } from '../../src/services/email/providers/registry.js';
import { createResendAdapter, resendAdapter } from '../../src/services/email/providers/resend.js';
import { createSesAdapter, sesAdapter } from '../../src/services/email/providers/ses.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';
import { domainOf, FakeResend, FULL_KEY } from '../setup/fake-resend.js';
import { FakeSes, REGION } from '../setup/fake-ses.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { countersAndTruth, messagesOf, stateCounts } from '../setup/mail.js';

/**
 * Email Delivery section 6, with nothing in the place of anything: the whole server in a process of its own, with all its workers and
 * the real Amazon SES and Resend adapters, killed again and again at random moments of a campaign written and sent through the API: while it is drawn, staged and sent, its recoveries included.
 * `email-delivery-kill.test.ts` kills the queue alone at each of its points; this finds what nobody thought of as a point.
 */

/** Many more with INLET_ACCEPTANCE_FULL=1: a few minutes. */
const FULL = process.env.INLET_ACCEPTANCE_FULL === '1';
const KILLS = FULL ? 50 : 6;
const MARKETING = FULL ? 6_000 : 1_000;
const CRITICAL = 10;
const PORT = 3230 + (testSlot() ?? 0);
const DOMAIN = 'mail.example.com';
const setup = fileURLToPath(new URL('../setup/server-fakes.ts', import.meta.url));
const entry = fileURLToPath(new URL('../../src/server.ts', import.meta.url));

describe('the whole server killed while a campaign leaves (section 6)', () => {
  let h: Harness;
  let id: string;
  let ses: FakeSes;
  let resend: FakeResend;
  let server: ChildProcess | null = null;
  let errors = '';

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    ses = await new FakeSes().open();
    resend = await new FakeResend().start();
    adapters.set('ses', createSesAdapter({ endpoint: ses.endpoint }));
    adapters.set('resend', createResendAdapter({ origin: resend.origin }));
    id = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Shop')}/email-databases`, { name: 'Harbour' })).json().id;
    errors = '';
  });
  afterEach(async () => {
    await end('SIGKILL');
    adapters.set('ses', sesAdapter);
    adapters.set('resend', resendAdapter);
    await ses.close();
    await resend.stop();
  });

  const start = () => {
    server = spawn(process.execPath, ['--import', 'tsx', '--import', setup, entry], {
      env: { ...process.env, ...TEST_ENV, INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_HOST: '127.0.0.1', INLET_PORT: String(PORT), INLET_LOG_LEVEL: 'fatal', INLET_TEST_SES_ENDPOINT: ses.endpoint, INLET_TEST_RESEND_ORIGIN: resend.origin },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    server.stderr!.on('data', (chunk: Buffer) => (errors += chunk.toString()));
  };
  const end = async (signal: 'SIGKILL' | 'SIGTERM'): Promise<string | number | null> => {
    const one = server;
    server = null;
    if (!one || one.exitCode !== null || one.signalCode !== null) return one?.exitCode ?? null;
    const gone = new Promise<string | number | null>((resolve) => one.once('exit', (code, by) => resolve(by ?? code)));
    one.kill(signal);
    return gone;
  };
  const until = async (what: string, holds: () => boolean | Promise<boolean>, ms = 60_000) => {
    for (const from = Date.now(); !(await holds()); await new Promise((resolve) => setTimeout(resolve, 10))) {
      if (Date.now() - from > ms) throw new Error(`Not in ${ms} ms: ${what}. ${JSON.stringify(await stateCounts(h.ctx, id))} ${errors.slice(0, 2_000)}`);
      if (server?.exitCode) throw new Error(`The server stopped: ${errors.slice(0, 2_000)}`);
    }
  };
  const call = async (method: 'POST' | 'PUT', path: string, body: unknown) => {
    const answer = await asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
    if (answer.statusCode >= 300) throw new Error(answer.body);
    return answer.json();
  };

  /** A connection made through the API, with its events set up, and a campaign and some security alerts that wait on it. */
  async function campaign(provider: 'ses' | 'resend'): Promise<void> {
    // Fast enough for a test, and slow enough to be killed in the middle.
    ses.account = { ...ses.account, SendQuota: { Max24HourSend: 1_000_000, MaxSendRate: 400, SentLast24Hours: 0 } };
    resend.domains = [domainOf(DOMAIN)];
    const settings = provider === 'ses' ? { region: REGION, accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMIbPxRfiCYEXAMPLEKEYEXAMPLEKE' } : { apiKey: FULL_KEY };
    const { id: connectionId } = await call('POST', '/connections', { name: 'Main', provider, settings });
    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_1', ${id}, ${connectionId}, ${DOMAIN}, 'verified')`);
    await call('POST', `/connections/${connectionId}/setup-events`, { create: true });
    const sender = await call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: `hello@${DOMAIN}`, postalAddress: '1 Quay Street' });
    for (const stream of ['transactional', 'marketing']) await call('PUT', `/streams/${stream}`, { connectionId, defaultSenderId: sender.id });
    // A real campaign: written and sent through the routes, drawn, staged and released by the server that is killed.
    const [list] = (await asAdmin(h, 'GET', `/v1/email-databases/${id}/lists`)).json().lists;
    await h.ctx.db.execute(sql`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, first_name, language, source) select 'ctc_' || i, ${id}, 'reader' || i || '@example.com', 'reader' || i || '@example.com', md5(${id} || i), 'P' || i, (array['en','fr'])[1 + i % 2], 'import' from generate_series(1, ${MARKETING}::int) i`);
    await h.ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) select id, ${list.id}, 'subscribed', 'import' from email_contacts where email_database_id = ${id}`);
    const { id: sendingId } = await call('POST', '/campaigns', { name: 'Launch', listId: list.id, skipFirstTenth: true, content: { en: { format: 'blocks', subject: 'News {{first_name}}', preheader: 'x', markdown: 'Hello {{first_name | "there"}}' } } });
    const ready = await call('POST', `/sendings/${sendingId}/preflight`, {});
    if (!ready.sendable) throw new Error(JSON.stringify(ready.checks));
    await call('POST', `/sendings/${sendingId}/send`, { confirmRecipientCount: MARKETING });
    for (let n = 0; n < CRITICAL; n += 1) await call('POST', '/messages', { to: `alarm${n}@example.com`, critical: true, content: { en: { format: 'text', subject: 'Alert', preheader: '', text: 'Somebody signed in.' } } });
    // Whatever the first check said of the pace, this is about the kills.
    await h.ctx.db.execute(sql`update email_connections set capabilities = jsonb_set(capabilities, '{rate}', '{"messages": 400, "calls": ${sql.raw(provider === 'ses' ? 'null' : '40')}}') where id = ${connectionId}`);
    ses.slowMs = 15;
    resend.slow = 40;
  }
  const taken = () => {
    const times = new Map<string, number>();
    for (const reference of [...ses.sent.map(({ EmailTags }) => EmailTags[0]!.Value), ...resend.sent.map((one) => one.reference!)]) times.set(reference, (times.get(reference) ?? 0) + 1);
    return times;
  };
  const open = async () => (await h.ctx.db.execute<{ n: number }>(sql`select ((select count(*) from email_sendings where finished_at is null and started_at is not null) + (select count(*) from email_messages where state in ('queued', 'sending')) + (select count(*) from email_send_batches where resolve_at is not null))::int as n`)).rows[0]!.n;

  /** Killed at a random moment after it began to send again, or while it was recovering. */
  async function killAgainAndAgain(): Promise<number> {
    let kills = 0;
    const staged = async () => (await h.ctx.db.execute<{ size: number | null; place: number; at: Date | null }>(sql`select audience_size as size, staged_place as place, staged_at as at from email_sendings`)).rows[0]!;
    const seen: string[] = [];
    // First while it is drawn and staged, with ever more time.
    for (let ms = 0; ms < 3_000 && (await staged()).at === null; ms += 120) {
      start();
      await until('the server listens', () => fetch(`http://127.0.0.1:${PORT}/v1/health`).then(({ ok }) => ok, () => false));
      await new Promise((resolve) => setTimeout(resolve, ms));
      expect(await end('SIGKILL')).toBe('SIGKILL');
      const { size, place } = await staged();
      seen.push(`${size}/${place}`);
      kills += 1;
    }
    if (FULL) console.log(`Killed while staging (drawn/staged): ${seen.join(' ')}`);
    for (let n = 0; n < KILLS && (await open()) > 0; n += 1) {
      const calls = ses.sends + resend.sends().length;
      start();
      await until('a call to the provider', async () => ses.sends + resend.sends().length > calls || (await open()) === 0);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 250));
      expect(await end('SIGKILL')).toBe('SIGKILL');
      kills += 1;
    }
    start();
    await until('everything settled', async () => (await open()) === 0, 120_000);
    return kills;
  }
  const consistent = async () => {
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    expect(counted).toEqual(truth);
  };

  it('on Resend nobody receives a message twice and none is lost', { timeout: FULL ? 900_000 : 180_000 }, async () => {
    await campaign('resend');
    const kills = await killAgainAndAgain();
    const times = taken();
    const messages = await messagesOf(h.ctx, id);
    expect(messages).toHaveLength(MARKETING + CRITICAL);
    // Once each, and every one is known to have left.
    expect(messages.filter((one) => times.get(one.id) !== 1).map((one) => [one.id, times.get(one.id) ?? 0, one.state])).toEqual([]);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: MARKETING + CRITICAL });
    expect((await h.ctx.db.execute(sql`select state, finished_at is not null as over from email_sendings`)).rows).toEqual([{ state: 'sent', over: true }]);
    expect(new Set(messages.map((one) => one.address)).size).toBe(MARKETING + CRITICAL);
    await consistent();
    expect(kills).toBeGreaterThan(FULL ? 20 : 3);
    if (FULL) console.log(`Resend: ${kills} kills, ${messages.length} messages, ${resend.sends().length} calls, ${resend.sent.length} taken`);
  });

  it('on Amazon SES no marketing message is sent twice, and every one in doubt is settled by its event or stays unknown', { timeout: FULL ? 900_000 : 180_000 }, async () => {
    await campaign('ses');
    const kills = await killAgainAndAgain();
    // Whatever SES took, it tells of: every event is read, those of messages in doubt included.
    ses.reveal();
    await until('every event read', async () => [...ses.queues.values()].every(({ messages }) => messages.length === 0));
    await until('every event applied', async () => (await h.ctx.db.execute(sql`select 1 from email_provider_events where message_id is null and processed_at is null limit 1`)).rows.length === 0);
    const times = taken();
    await until('what left is known to have', async () => (await messagesOf(h.ctx, id)).every((one) => !times.has(one.id) || one.state === 'delivered'), 30_000);
    const messages = await messagesOf(h.ctx, id);
    expect(messages).toHaveLength(MARKETING + CRITICAL);
    const wrong = messages.filter((one) => {
      const left = times.get(one.id) ?? 0;
      return left > (one.critical ? 2 : 1) || one.state !== (left > 0 ? 'delivered' : 'unknown');
    });
    expect(wrong.map((one) => [one.id, times.get(one.id) ?? 0, one.state])).toEqual([]);
    // In doubt are those of the calls that were under way at a kill, and not the campaign.
    const doubtful = messages.filter(({ state }) => state === 'unknown').length;
    expect(doubtful).toBeLessThanOrEqual(kills * 32);
    // A security alert is sent once more instead (EM-224).
    expect(messages.filter(({ critical, state }) => critical && state !== 'delivered')).toEqual([]);
    expect((await h.ctx.db.execute(sql`select state, finished_at is not null as over from email_sendings`)).rows).toEqual([{ state: 'sent', over: true }]);
    expect(new Set(messages.map((one) => one.address)).size).toBe(MARKETING + CRITICAL);
    await consistent();
    expect(kills).toBeGreaterThan(FULL ? 20 : 3);
    if (FULL) console.log(`SES: ${kills} kills, ${messages.length} messages, ${ses.sent.length} taken, ${doubtful} unknown, ${messages.filter((one) => (times.get(one.id) ?? 0) > 1).length} critical twice`);
  });

  it('stopped in order in the middle of a campaign on Amazon SES, leaves no message unknown', { timeout: 120_000 }, async () => {
    await campaign('ses');
    for (let n = 0; n < 3; n += 1) {
      const calls = ses.sends;
      start();
      await until('a call to the provider', () => ses.sends > calls + 20);
      expect(await end('SIGTERM')).toBe(0);
      const { pending: _notReleased, queued = 0, accepted = 0, delivered = 0, ...others } = await stateCounts(h.ctx, id);
      expect(others).toEqual({});
      expect(queued).toBeGreaterThan(0);
      expect(accepted + delivered).toBe(ses.sent.length);
    }
    expect([...taken().values()].every((times) => times === 1)).toBe(true);
  });
});
