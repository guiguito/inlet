import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDrizzleJson, generateMigration, type DrizzleSnapshotJSON } from 'drizzle-kit/api';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, schema, type DbHandle } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrate.js';
import { catalog, contents, recorded, tablesOf } from '../setup/catalog.js';
import { TEST_DATABASE } from '../setup/config.js';

/**
 * A database of Release 10, which is deployed, becomes one of the version with Support by the ordinary migration (DECISIONS 38.1):
 * the same as a new one, with its data in it. And going back is starting the version before again: it only adds.
 */
const SERVER = process.env.INLET_TEST_UPGRADE_URL ?? 'postgresql://inlet:inlet@127.0.0.1:5433';
const DRIZZLE = fileURLToPath(new URL('../../drizzle', import.meta.url));
const OLD = `${TEST_DATABASE}_release_10`;
const FRESH = `${TEST_DATABASE}_fresh_support`;

const quiet = { info: () => undefined, warn: () => undefined };
const admin = new Client({ connectionString: `${SERVER}/postgres` });
const folder = mkdtempSync(path.join(tmpdir(), 'inlet-release-10-'));

const recreate = async (name: string): Promise<DbHandle> => {
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.query(`create database ${name}`);
  return createDb(`${SERVER}/${name}`);
};

const migrationFiles = () => readMigrationFiles({ migrationsFolder: DRIZZLE }).length;
const release10 = (of: DbHandle) => migrate(of.db, { migrationsFolder: folder, migrationsTable: 'inlet_migrations' });

/** The columns the migration adds to a table there was. */
const ADDED = ['support_database_id', 'user_token_secret', 'support_conversation_id', 'support_activity_id', 'support_assignee_id', 'support_database_ids'];

/** A row in each table that the migration changes or refers to, and one of Email. */
const ROWS = `
  insert into users (id, email, display_name, password_hash) values ('usr_1', 'ada@example.com', 'Ada', 'x');
  insert into projects (id, name) values ('prj_1', 'Harbour');
  insert into project_memberships (project_id, user_id, role) values ('prj_1', 'usr_1', 'admin');
  insert into email_databases (id, project_id, name, timezone, default_language, signing_secret, message_retention_months, content_retention_days, event_retention_days) values ('eml_1', 'prj_1', 'Mail', 'UTC', 'en', 's', 13, 30, 90);
  insert into invitations (id, token_hash, email_database_id, role, created_by, expires_at) values ('inv_1', 'hash', 'eml_1', 'viewer', 'usr_1', now() + interval '1 day');
  insert into notification_deliveries (kind, analytics_resolution, feedback_database_id) values ('analytics_data_health', true, 'adb_1'), ('email_key_ceiling', false, 'eml_1');
  insert into analytics_databases (id, project_id, name, timezone, max_age_days, max_events, lateness_days, installation_secret) values ('adb_1', 'prj_1', 'Usage', 'UTC', 395, 1000, 7, 's');
  insert into analytics_pending_erasures (database_key, kind, erased_id) select key, 'user', 'user-1' from analytics_databases;`;

beforeAll(async () => {
  await admin.connect();
  mkdirSync(path.join(folder, 'meta'));
  cpSync(path.join(DRIZZLE, '0000_initial_schema.sql'), path.join(folder, '0000_initial_schema.sql'));
  const journal = JSON.parse(readFileSync(path.join(DRIZZLE, 'meta', '_journal.json'), 'utf8')) as { entries: unknown[] };
  writeFileSync(path.join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }));
});
afterAll(async () => {
  for (const name of [OLD, FRESH]) await admin.query(`drop database if exists ${name} with (force)`);
  await admin.end();
  rmSync(folder, { recursive: true });
});

/** Both databases below are made from the same files, so they are alike also when a file is behind the code: the files are compared with it here. */
describe('the migrations', () => {
  const snapshot = (name: string) => JSON.parse(readFileSync(path.join(DRIZZLE, 'meta', name), 'utf8')) as DrizzleSnapshotJSON;
  const names = readdirSync(path.join(DRIZZLE, 'meta')).filter((name) => name.endsWith('_snapshot.json')).sort();

  it('are those of the schema in the code: nothing is left to generate, and what is not in them would be', async () => {
    const last = snapshot(names.at(-1)!);
    expect(await generateMigration(last, generateDrizzleJson(schema))).toEqual([]);
    const extra = pgTable('extra', { id: text('id').primaryKey() });
    expect(await generateMigration(last, generateDrizzleJson({ ...schema, extra }))).toEqual([expect.stringContaining('CREATE TABLE "extra"')]);
  });

  it('0001 says what its snapshot says', async () => {
    const written = readFileSync(path.join(DRIZZLE, '0001_support.sql'), 'utf8').split('--> statement-breakpoint').map((one) => one.trim());
    expect((await generateMigration(snapshot(names[0]!), snapshot(names[1]!))).map((one) => one.trim())).toEqual(written);
  });
});

it('a database of Release 10 becomes the same as a new one, keeps every row, and the version before finds nothing to do on it', async () => {
  const [old, fresh] = [await recreate(OLD), await recreate(FRESH)];
  try {
    await release10(old);
    await old.pool.query(ROWS);
    await runMigrations(fresh.db, quiet);
    const tables = await tablesOf(old);
    const [before, schema] = [await contents(old, tables, ADDED), await catalog(old)];
    expect(schema).not.toEqual(await catalog(fresh));

    await runMigrations(old.db, quiet);
    expect(await catalog(old)).toEqual(await catalog(fresh));
    expect(await contents(old, tables, ADDED)).toEqual(before);
    expect(await recorded(old)).toEqual(await recorded(fresh));

    // Whatever was there still is: no column, constraint or index that the version before counts on has gone. Enums have more values.
    const now = new Set(await catalog(old));
    expect(schema.filter((line) => !now.has(line) && !line.startsWith('enum '))).toEqual([]);
    await release10(old);
    expect(await recorded(old)).toEqual(await recorded(fresh));
    expect(await catalog(old)).toEqual(await catalog(fresh));
  } finally {
    await old.pool.end();
    await fresh.pool.end();
  }
});

/** Whoever reads a table, as a backup does, holds it against a migration; and whoever reads it after that waits behind the migration. */
describe('while something else holds a table it changes', () => {
  let old: DbHandle;
  beforeEach(async () => {
    old = await recreate(OLD);
    await release10(old);
    await old.pool.query(ROWS);
  });
  afterEach(() => old.pool.end());

  const PATIENCE = { lockMs: 500, pauseMs: 500, tries: 3 };
  const holding = async () => {
    const reader = await old.pool.connect();
    await reader.query('begin; select count(*) from projects');
    return async () => {
      await reader.query('commit');
      reader.release();
    };
  };
  /** The migration has asked for `projects`, and waits. */
  const waits = () => expect.poll(async () => (await old.pool.query("select 1 from pg_locks where relation = 'projects'::regclass and not granted")).rowCount, { interval: 20 }).toBe(1);

  it('gives up, tries again, and is done once it is let go', async () => {
    const letGo = await holding();
    const said: string[] = [];
    const migration = runMigrations(old.db, { ...quiet, warn: (_, message) => said.push(message) }, { ...PATIENCE, tries: 20 });
    await expect.poll(() => said.length).toBeGreaterThan(0);
    await letGo();
    await migration;
    expect(said[0]).toContain('it tries again');
    expect(await recorded(old)).toHaveLength(migrationFiles());
  });

  it('ends with what to do when it is never let go, with nothing changed, and others read the table between two tries', async () => {
    const tables = await tablesOf(old);
    const [schema, rows] = [await catalog(old), await contents(old, tables, [])];
    const letGo = await holding();
    let over = false;
    const migration = runMigrations(old.db, quiet, PATIENCE).then(
      () => 'migrated',
      (error: Error) => error.message,
    );
    void migration.then(() => (over = true));
    await waits();
    // Behind the migration, and answered before it ends.
    expect((await old.pool.query('select id from projects')).rowCount).toBe(1);
    expect(over).toBe(false);

    expect(await migration).toMatch(/not migrated, and is as it was: .*a backup.*55P03; tried 3 times.*start Inlet again.*DEPLOYMENT\.md/);
    expect(await catalog(old)).toEqual(schema);
    expect(await contents(old, tables, [])).toEqual(rows);
    expect(await recorded(old)).toHaveLength(1);
    await letGo();
    await runMigrations(old.db, quiet);
    expect(await recorded(old)).toHaveLength(migrationFiles());
  });
});
