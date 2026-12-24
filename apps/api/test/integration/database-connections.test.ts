import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { Client } from 'pg';
import { createDb, type Db } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrate.js';
import { TEST_DATABASE, TEST_ENV } from '../setup/config.js';

/** JIT is off for Inlet's queries (DECISIONS 37.17), directly and behind a pooler that shares connections. */
describe('connections to PostgreSQL', () => {
  /** What a connection has that nothing was said on, as the one a pooler opens for Inlet. */
  const given = async () => {
    const client = new Client({ connectionString: TEST_ENV.INLET_DATABASE_URL });
    await client.connect();
    try {
      return (await client.query<{ jit: string }>('show jit')).rows[0]!.jit;
    } finally {
      await client.end();
    }
  };
  const inRole = async (statement: string) => {
    const { db, pool } = createDb(TEST_ENV.INLET_DATABASE_URL);
    await db.execute(sql.raw(`alter role current_user in database ${TEST_DATABASE} ${statement}`));
    await pool.end();
  };
  const migrate = async () => {
    const { db, pool } = createDb(TEST_ENV.INLET_DATABASE_URL);
    await runMigrations(db);
    await pool.end();
  };
  afterEach(() => inRole('set jit = off'));

  it('says it on each connection of the pool, whatever the role has', async () => {
    await inRole('set jit = on');
    const { db, pool } = createDb(TEST_ENV.INLET_DATABASE_URL);
    const answers = await Promise.all(Array.from({ length: 10 }, () => db.execute<{ jit: string; pid: number }>(sql`select current_setting('jit') as jit, pg_backend_pid() as pid from pg_sleep(0.05)`)));
    await pool.end();
    expect(new Set(answers.map(({ rows }) => rows[0]!.pid)).size).toBeGreaterThan(1);
    expect(new Set(answers.map(({ rows }) => rows[0]!.jit))).toEqual(new Set(['off']));
  });

  it('gives it to the role with the migrations, once, and leaves what an operator chose', async () => {
    await inRole('reset jit');
    expect(await given()).toBe('on');
    await migrate();
    expect(await given()).toBe('off');
    await inRole('set jit = on');
    await migrate();
    expect(await given()).toBe('on');
  });

  it('starts all the same, and says so once, where the role may not have it', async () => {
    const { db, pool } = createDb(TEST_ENV.INLET_DATABASE_URL);
    const said: string[] = [];
    const refused = Object.assign(Object.create(db) as Db, { execute: (query: SQL) => (JSON.stringify(query).includes('alter role') ? Promise.reject(new Error('permission denied')) : db.execute(query)) });
    await runMigrations(refused, { info: () => undefined, warn: (_, message) => said.push(message) });
    await pool.end();
    expect(said).toEqual([expect.stringContaining('DEPLOYMENT.md')]);
  });

  /** Vitest fails a run in which an error reaches the process, as Node ends one. */
  it('outlives a connection that PostgreSQL closes, idle or in a transaction', async () => {
    const { db, pool } = createDb(TEST_ENV.INLET_DATABASE_URL);
    const other = createDb(TEST_ENV.INLET_DATABASE_URL);
    const close = async (from: Db) => {
      const { rows } = await from.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await other.db.execute(sql`select pg_terminate_backend(${rows[0]!.pid})`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await close(db);
    await expect(db.transaction(async (tx) => {
      await close(tx);
      await tx.execute(sql`select 1`);
    })).rejects.toThrow();
    expect((await db.execute(sql`select 1 as one`)).rows).toEqual([{ one: 1 }]);
    await Promise.all([pool.end(), other.pool.end()]);
  });

  it('refuses the query, and only it, when the connection is lost before it says so', async () => {
    let lose = true;
    const { hostname, port } = new URL(TEST_ENV.INLET_DATABASE_URL);
    const between = net.createServer((from) => {
      const to = net.connect(Number(port), hostname);
      from.on('data', (bytes) => (lose && bytes.includes('set jit') ? from.destroy() : to.write(bytes)));
      to.on('data', (bytes) => from.write(bytes));
      for (const [one, two] of [[from, to], [to, from]] as const) one.on('error', () => undefined).on('close', () => two.destroy());
    });
    await new Promise<void>((resolve) => between.listen(0, '127.0.0.1', resolve));
    const { db, pool } = createDb(TEST_ENV.INLET_DATABASE_URL.replace(`:${port}/`, `:${(between.address() as net.AddressInfo).port}/`));
    const answers = await Promise.allSettled(Array.from({ length: 15 }, () => db.execute(sql`select 1`)));
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set(['rejected']));
    lose = false;
    expect((await db.execute(sql`select current_setting('jit') as jit`)).rows).toEqual([{ jit: 'off' }]);
    await pool.end();
    between.close();
  });
});
