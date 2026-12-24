import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../../src/context.js';
import { createDb, type DbHandle } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrate.js';
import { loadEnv } from '../../src/env.js';
import { MalwareScanner } from '../../src/lib/malware.js';
import { Storage } from '../../src/lib/storage.js';
import { createEmailDatabase } from '../../src/services/email/databases.js';
import { deliveryTimings } from '../../src/services/email/delivery-timings.js';
import type { Capabilities } from '../../src/services/email/providers/contract.js';
import { adapters } from '../../src/services/email/providers/registry.js';
import { TEST_DATABASE, TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';
import { BATCHES_WITH_KEYS } from '../setup/fake-provider.js';
import { killAdapter, KILL_TIMINGS } from '../setup/kill-adapter.js';
import { connectFake, countersAndTruth, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';

/**
 * Email Delivery section 6: the process killed at each point between claiming a batch and recording its
 * answer, a hundred times and more. The worker is the real one in a process of its own; the provider, here,
 * lives on and remembers what it took. Eight cases run at once, each on a PostgreSQL database of its own.
 */

const WORKERS = 8;
const MARKETING = 60;
const CRITICAL = 3;
const child = fileURLToPath(new URL('../setup/delivery-child.ts', import.meta.url));
const KEYS: Partial<Capabilities> = { ...BATCHES_WITH_KEYS, batch: { ...BATCHES_WITH_KEYS.batch!, messages: 10 } };

const POINTS = [
  ...[1, 2, 3, 4, 5, 6].flatMap((n) => [`before-commit:${n}`, `after-commit:${n}`]),
  'answered:1', 'answered:3',
  // The provider has the request, and has not taken the messages yet; or has taken them, and not answered yet.
  'lost:1', 'lost:3', 'taken:1', 'taken:3',
];

type Case = { point: string; mode: 'keys' | 'no keys' };
const CASES: Case[] = (['keys', 'no keys'] as const).flatMap((mode) => [1, 2, 3].flatMap(() => POINTS.map((point) => ({ point, mode }))));

/** What the provider remembers of one worker's case. */
type Provider = { taken: Map<string, number>; byKey: Map<string, object>; calls: number; dieAt: string | null; child: ChildProcess | null };

describe('killing the queue at each point (EM-224, EM-225)', () => {
  let server: Server;
  let admin: Client;
  const providers: Provider[] = Array.from({ length: WORKERS }, () => ({ taken: new Map(), byKey: new Map(), calls: 0, dieAt: null, child: null }));
  const contexts: { ctx: AppContext; handle: DbHandle; url: string }[] = [];
  const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  beforeAll(async () => {
    Object.assign(deliveryTimings, KILL_TIMINGS);
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const provider = providers[Number(request.url!.slice(1))]!;
        const { key, messages } = JSON.parse(Buffer.concat(chunks).toString()) as { key: string | null; messages: string[] };
        provider.calls += 1;
        const dies = (when: string) => provider.dieAt === `${when}:${provider.calls}` && provider.child !== null;
        if (dies('lost')) return void provider.child!.kill('SIGKILL');
        let answer = key === null ? undefined : provider.byKey.get(key);
        if (!answer) {
          for (const reference of messages) provider.taken.set(reference, (provider.taken.get(reference) ?? 0) + 1);
          answer = { outcomes: messages.map((reference) => ({ outcome: 'accepted', providerMessageId: `p-${reference}` })) };
          if (key !== null) provider.byKey.set(key, answer);
        }
        if (dies('taken')) return void provider.child!.kill('SIGKILL');
        setTimeout(() => response.end(JSON.stringify(answer)), 5);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    admin = new Client({ connectionString: 'postgresql://inlet:inlet@127.0.0.1:5433/inlet' });
    await admin.connect();
    for (let worker = 0; worker < WORKERS; worker += 1) {
      const name = `${TEST_DATABASE}_kill_${worker}`;
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.query(`create database ${name}`);
    }
    await Promise.all(providers.map(async (_, worker) => {
      const url = TEST_ENV.INLET_DATABASE_URL.replace(TEST_DATABASE, `${TEST_DATABASE}_kill_${worker}`);
      const env = loadEnv({ ...process.env, ...TEST_ENV, INLET_DATABASE_URL: url, INLET_CLICKHOUSE_URL: '', INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0] });
      const handle = createDb(url);
      await runMigrations(handle.db);
      await handle.db.execute(sql`insert into users (id, email, password_hash, display_name) values ('usr_1', 'a@b.co', 'x', 'A')`);
      await handle.db.execute(sql`insert into projects (id, name) values ('prj_1', 'Shop')`);
      contexts[worker] = { handle, url, ctx: { env, db: handle.db, eventStore: null, storage: new Storage(env), scanner: new MalwareScanner(env), log: pino({ level: 'silent' }), now: Date.now } };
    }));
  }, 120_000);

  afterAll(async () => {
    for (const { handle } of contexts) await handle.pool.end();
    for (let worker = 0; worker < WORKERS; worker += 1) await admin.query(`drop database if exists ${TEST_DATABASE}_kill_${worker} with (force)`);
    await admin.end();
    server.close();
  });

  /** One case on one worker. Answers what is wrong, or null. */
  async function run(worker: number, { point, mode }: Case): Promise<string | null> {
    const { ctx, url } = contexts[worker]!;
    const provider = providers[worker]!;
    Object.assign(provider, { taken: new Map(), byKey: new Map(), calls: 0, dieAt: point, child: null });
    const capabilities = mode === 'keys' ? KEYS : {};
    await ctx.db.execute(sql`truncate email_databases, email_messages, email_message_events, email_send_batches, email_provider_events cascade`);
    const { id } = await createEmailDatabase(ctx, { projectId: 'prj_1', name: 'Harbour', principal: { kind: 'user', userId: 'usr_1', email: 'a@b.co' } });
    const { senderId, domain } = await connectFake(ctx, id, { capabilities: { ...killAdapter(capabilities).assumed } });
    await ctx.db.execute(sql`update email_connections set settings = ${JSON.stringify({ url: `${base()}/${worker}` })}::jsonb where provider = 'fake'`);
    const version = await marketingVersion(ctx, id, senderId);
    await stageBulk(ctx, id, domain, version, MARKETING);
    // Critical ones wait behind the same connection, in the other lane.
    await ctx.db.execute(sql`
      insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, place, stream, critical, language, content_version_id, values, sender_domain, priority, state)
      select 'msg_critical_' || i, ${id}, 'c' || i || '@example.com', 'c' || i || '@example.com', 'example.com', 'transactional', i, 'transactional', true, 'en', ${await marketingVersion(ctx, id, senderId, 'service')}, '{}', ${domain}, 0, 'queued' from generate_series(1, ${CRITICAL}) i`);
    // Only the other lane: the first transactions are then those of one batch, one after the other.
    if (/commit|answered/.test(point)) await ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 hour' where critical`);

    const process_ = spawn(process.execPath, ['--import', 'tsx', child, JSON.stringify({ databaseUrl: url, point, capabilities })], { env: { ...process.env, ...TEST_ENV, INLET_CLICKHOUSE_URL: '', INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0] }, stdio: ['ignore', 'ignore', 'pipe'] });
    provider.child = process_;
    let errors = '';
    process_.stderr!.on('data', (chunk: Buffer) => (errors += chunk.toString()));
    const signal = await new Promise<string | null>((resolve) => process_.on('exit', (_code, by) => resolve(by)));
    provider.child = null;
    if (signal !== 'SIGKILL') return `was not killed: ${errors.slice(0, 500)}`;

    // What is left is for the next process, which knows only what PostgreSQL says.
    await ctx.db.execute(sql`update email_messages set not_before = now() where critical`);
    for (let n = 0; n < 200; n += 1) {
      await deliver(ctx);
      const open = await ctx.db.execute<{ n: number }>(sql`select ((select count(*) from email_messages where state in ('queued', 'sending')) + (select count(*) from email_send_batches where resolve_at is not null))::int as n`);
      if (open.rows[0]!.n === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const messages = await messagesOf(ctx, id);
    const wrong: string[] = [];
    if (messages.length !== MARKETING + CRITICAL) wrong.push(`${messages.length} messages`);
    for (const { id: message, state, critical } of messages) {
      const taken = provider.taken.get(message) ?? 0;
      if (mode === 'keys') {
        if (taken !== 1 || state !== 'accepted') wrong.push(`${message}: taken ${taken} times, ${state}`);
      } else {
        if (taken > (critical ? 2 : 1)) wrong.push(`${message}: taken ${taken} times`);
        if (state !== 'accepted' && state !== 'unknown') wrong.push(`${message}: ${state}`);
        if (state === 'accepted' && taken === 0) wrong.push(`${message}: accepted and never taken`);
      }
    }
    const doubtful = messages.filter(({ state }) => state === 'unknown').length;
    if (doubtful > 32 + CRITICAL) wrong.push(`${doubtful} in doubt`);
    const { counted, truth } = await countersAndTruth(ctx, id);
    // The critical ones were staged without their count.
    for (const figures of [counted, truth]) for (const name of Object.keys(figures)) if (name.endsWith('recipients')) delete figures[name];
    if (JSON.stringify(Object.entries(counted).sort()) !== JSON.stringify(Object.entries(truth).sort())) wrong.push(`counters ${JSON.stringify(counted)} for ${JSON.stringify(truth)}`);
    return wrong.length > 0 ? wrong.slice(0, 5).join('; ') : null;
  }

  it.each(['keys', 'no keys'] as const)('with %s, loses nothing and sends nothing twice', async (mode) => {
    const cases = CASES.filter((one) => one.mode === mode);
    const waiting = [...cases];
    adapters.set('fake', killAdapter(mode === 'keys' ? KEYS : {}));
    const failures: string[] = [];
    await Promise.all(Array.from({ length: WORKERS }, async (_, worker) => {
      for (let one = waiting.shift(); one; one = waiting.shift()) {
        const wrong = await run(worker, one);
        if (wrong) failures.push(`${one.point}: ${wrong}`);
      }
    }));
    expect(failures).toEqual([]);
    expect(cases).toHaveLength(54);
  }, 180_000);
});
