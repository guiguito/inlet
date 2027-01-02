import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { Client } from 'pg';
import { pino } from 'pino';
import { startLocalServices } from '../../../../scripts/local-services.mjs';
import { EventStore } from '../../src/db/clickhouse.js';
import { createDb } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrate.js';
import { TEST_CLICKHOUSE_DATABASE, TEST_DATABASE, TEST_ENV } from './config.js';

/**
 * Brings up a real PostgreSQL, a real RustFS and a real ClickHouse once for the whole run,
 * then creates and migrates a dedicated test database in PostgreSQL and in ClickHouse.
 *
 * Real services rather than fakes because the behaviour under test is largely
 * transactional: row locks for concurrent finalization, cascading deletes, and
 * object tagging against a live lifecycle rule.
 */
export default async function setup(): Promise<void> {
  await startLocalServices();

  const admin = new Client({ connectionString: 'postgresql://inlet:inlet@127.0.0.1:5433/inlet' });
  await admin.connect();
  const existing = await admin.query('select 1 from pg_database where datname = $1', [
    TEST_DATABASE,
  ]);
  // A migration not yet deployed is deleted and generated again (DECISIONS 38.1), so a database that
  // recorded other files is dropped rather than migrated.
  if (existing.rowCount === 0 || !(await hasCurrentMigrations())) {
    await admin.query(`drop database if exists ${TEST_DATABASE} with (force)`);
    await admin.query(`create database ${TEST_DATABASE}`);
  }
  await admin.end();

  const { db, pool } = createDb(TEST_ENV.INLET_DATABASE_URL);
  await runMigrations(db);
  await pool.end();

  // Creates the database when missing and applies what is not yet recorded, as the server
  // does at start; the harness then starts with migrations off and finds them applied.
  const eventStore = new EventStore({
    url: TEST_ENV.INLET_CLICKHOUSE_URL,
    database: TEST_CLICKHOUSE_DATABASE,
    migrate: true,
    log: pino({ level: 'silent' }),
  });
  await eventStore.connect();
  // A file of it not yet deployed is edited in place too, and the store records its version alone: the hash of their text is kept beside it.
  const folder = new URL('../../clickhouse/', import.meta.url);
  const text = createHash('sha256');
  for (const name of (await readdir(folder)).filter((one) => one.endsWith('.sql')).sort()) text.update(await readFile(new URL(name, folder)));
  const hash = text.digest('hex');
  await eventStore.command('CREATE TABLE IF NOT EXISTS test_baseline (hash String) ENGINE = TinyLog');
  if (!(await eventStore.query<{ hash: string }>('SELECT hash FROM test_baseline')).some((row) => row.hash === hash)) {
    await eventStore.command('DROP DATABASE {database:Identifier} SYNC', { database: TEST_CLICKHOUSE_DATABASE });
    await eventStore.connect();
    await eventStore.command('CREATE TABLE test_baseline (hash String) ENGINE = TinyLog');
    await eventStore.insert('test_baseline', [{ hash }]);
  }
  await eventStore.close();
}

/** Whether the test database was created from the migrations of this working tree, by what the migrator compares and by their text. */
async function hasCurrentMigrations(): Promise<boolean> {
  const files = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
  const client = new Client({ connectionString: TEST_ENV.INLET_DATABASE_URL });
  await client.connect();
  try {
    const applied = await client.query<{ hash: string; created_at: string }>('select hash, created_at from drizzle.inlet_migrations order by created_at');
    return applied.rows.length === files.length && files.every((file, at) => applied.rows[at]!.hash === file.hash && Number(applied.rows[at]!.created_at) === file.folderMillis);
  } catch {
    return false;
  } finally {
    await client.end();
  }
}
