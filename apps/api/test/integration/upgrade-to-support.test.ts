import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, type DbHandle } from '../../src/db/index.js';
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
