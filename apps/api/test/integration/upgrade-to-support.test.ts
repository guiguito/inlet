import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDrizzleJson, generateMigration, type DrizzleSnapshotJSON } from 'drizzle-kit/api';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, schema, type DbHandle } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrate.js';
import { catalog, contents, recorded, tablesOf } from '../setup/catalog.js';
import { TEST_DATABASE } from '../setup/config.js';
import { fillRelease10 } from '../setup/email.js';

/**
 * A database of Release 10, which is deployed, becomes one of the version with Support by the ordinary migration (DECISIONS 38.1):
 * the same as a new one, with its data in it. And going back is starting the version before again: it only adds.
 * So does a database of stage A of Release 13, by the migration of stage B, one of both, by that of Release 11, which was merged after them, and one of
 * Release 11, by that of the email channel (stage C), one of stage C by that of the figures (stage D), and one of stage D, which is the version
 * deployed before Release 15, by that of Experiments.
 */
// `drop database` has PostgreSQL write to disk whatever the suites before left in memory, 20 seconds and more when three run at once.
vi.setConfig({ testTimeout: 120_000 });
const SERVER = process.env.INLET_TEST_UPGRADE_URL ?? 'postgresql://inlet:inlet@127.0.0.1:5433';
const DRIZZLE = fileURLToPath(new URL('../../drizzle', import.meta.url));
const OLD = `${TEST_DATABASE}_release_10`;
const STAGE_A = `${TEST_DATABASE}_stage_a`;
const RELEASE_13 = `${TEST_DATABASE}_release_13`;
const RELEASE_11 = `${TEST_DATABASE}_release_11`;
const STAGE_C = `${TEST_DATABASE}_stage_c`;
const STAGE_D = `${TEST_DATABASE}_stage_d`;
const FRESH = `${TEST_DATABASE}_fresh_support`;

const quiet = { info: () => undefined, warn: () => undefined };
const admin = new Client({ connectionString: `${SERVER}/postgres` });
const folder = mkdtempSync(path.join(tmpdir(), 'inlet-release-10-'));
const folderA = mkdtempSync(path.join(tmpdir(), 'inlet-stage-a-'));
const folder13 = mkdtempSync(path.join(tmpdir(), 'inlet-release-13-'));
const folder11 = mkdtempSync(path.join(tmpdir(), 'inlet-release-11-'));
const folderC = mkdtempSync(path.join(tmpdir(), 'inlet-stage-c-'));
const folderD = mkdtempSync(path.join(tmpdir(), 'inlet-stage-d-'));

const recreate = async (name: string): Promise<DbHandle> => {
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.query(`create database ${name}`);
  return createDb(`${SERVER}/${name}`);
};

const migrationFiles = () => readMigrationFiles({ migrationsFolder: DRIZZLE }).length;
const release10 = (of: DbHandle) => migrate(of.db, { migrationsFolder: folder, migrationsTable: 'inlet_migrations' });
const stageA = (of: DbHandle) => migrate(of.db, { migrationsFolder: folderA, migrationsTable: 'inlet_migrations' });
const release13 = (of: DbHandle) => migrate(of.db, { migrationsFolder: folder13, migrationsTable: 'inlet_migrations' });
const release11 = (of: DbHandle) => migrate(of.db, { migrationsFolder: folder11, migrationsTable: 'inlet_migrations' });
const stageC = (of: DbHandle) => migrate(of.db, { migrationsFolder: folderC, migrationsTable: 'inlet_migrations' });
const stageD = (of: DbHandle) => migrate(of.db, { migrationsFolder: folderD, migrationsTable: 'inlet_migrations' });

/** The columns that 0003 (Release 11) adds to a table there was. */
const ADDED_11 = [
  'credential_id', 'email_activity_id', 'tracking_wording', 'issue_id', 'sender_names', 'link_params', 'cap_messages', 'cap_days', 'quiet_from', 'quiet_to', 'analytics_database_id', 'analytics_linked_at',
  'custom_event_months', 'welcome_on', 'welcome_draft', 'welcome_revision', 'welcome_version_id', 'welcome_published_revision', 'welcome_published_at', 'counts_toward_cap',
];
/** The columns the migrations add to a table there was. */
const ADDED = ['support_database_id', 'user_token_secret', 'support_conversation_id', 'support_activity_id', 'support_assignee_id', 'support_database_ids', ...ADDED_11];
/** And 0002 to the tables of 0001. */
const ADDED_B = ['snoozed_group', 'session_ids', ...ADDED_11];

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

/** Two conversations of stage A, one of them snoozed, and somebody who gave no session. */
const ROWS_A = `
  insert into support_databases (id, project_id, name, public_name, default_language, secret) values ('sup_1', 'prj_1', 'Support', 'Harbour', 'en', 's');
  insert into support_conversations (id, support_database_id, number, subject, source, awaiting_since, snoozed_until_reply) values ('cnv_1', 'sup_1', 1, 'It crashes', 'app', now(), false), ('cnv_2', 'sup_1', 2, 'Again', 'app', now(), true);
  insert into support_participants (id, support_database_id, conversation_id, is_requester, session_id) values ('prt_1', 'sup_1', 'cnv_1', true, 'ses_1'), ('prt_2', 'sup_1', 'cnv_2', true, null);`;

/** What the version with both stages of Support writes of its own: a wait for a crash group, and what is announced of a conversation. */
const ROWS_13 = `
  insert into support_activity (support_database_id, kind) values ('sup_1', 'database_created');
  insert into support_devices (id, support_database_id, secret_hash) values ('dev_1', 'sup_1', 'hash-device');
  insert into support_tags (id, support_database_id, name, name_key, color) values ('tag_1', 'sup_1', 'Billing', 'billing', 'gray');
  insert into notification_deliveries (kind, support_conversation_id, feedback_database_id) values ('support_conversation_opened', 'cnv_1', 'sup_1');
  update support_conversations set snoozed_group = 'cgr_1' where id = 'cnv_2';
  update support_participants set session_ids = '{ses_1,ses_0}' where id = 'prt_1';`;

/** The entries, the attachments and the members' names of a conversation, which stage C adds columns to, as the version before writes them. */
const ROWS_11 = `
  insert into support_entries (id, support_database_id, conversation_id, position, client_position, kind, participant_id, channel, text) values ('ent_1', 'sup_1', 'cnv_1', 1, 1, 'message', 'prt_1', 'app', 'It crashes');
  insert into support_attachments (id, support_database_id, entry_id, position, owner_key, name, declared_type, stored_type, bytes, width, height, storage_key) values ('sat_1', 'sup_1', 'ent_1', 1, 'x', 'a.png', 'image/png', 'image/webp', 10, 1, 1, 'support/a');
  insert into support_members (support_database_id, user_id, shown_name) values ('sup_1', 'usr_1', 'Ada');`;

/** What creating an email database makes, for the mail of `fillRelease10`. */
const MAIL = `
  insert into email_lists (id, email_database_id, key, name) values ('lst_1', 'eml_1', 'news', 'News');
  insert into email_connections (id, email_database_id, name, provider, state) values ('ecn_1', 'eml_1', 'Test', 'test', 'ready');
  insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain) values ('snd_1', 'eml_1', 'S', 'S', 's@test.inlet', 'test.inlet');
  insert into email_stream_assignments (email_database_id, stream, connection_id, default_sender_id) values ('eml_1', 'marketing', 'ecn_1', 'snd_1');`;

beforeAll(async () => {
  await admin.connect();
  const journal = JSON.parse(readFileSync(path.join(DRIZZLE, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string }[] };
  for (const [to, count] of [[folder, 1], [folderA, 2], [folder13, 3], [folder11, 4], [folderC, 5], [folderD, 6]] as const) {
    const entries = journal.entries.slice(0, count);
    mkdirSync(path.join(to, 'meta'));
    for (const { tag } of entries) cpSync(path.join(DRIZZLE, `${tag}.sql`), path.join(to, `${tag}.sql`));
    writeFileSync(path.join(to, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
  }
});
afterAll(async () => {
  for (const name of [OLD, STAGE_A, RELEASE_13, RELEASE_11, STAGE_C, STAGE_D, FRESH]) await admin.query(`drop database if exists ${name} with (force)`);
  await admin.end();
  for (const one of [folder, folderA, folder13, folder11, folderC, folderD]) rmSync(one, { recursive: true });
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

  it.each([[1, '0001_support.sql', []], [2, '0002_support_links.sql', [expect.stringMatching(/^UPDATE "support_participants" SET "session_ids"/)]], [3, '0003_newsletters_and_campaigns.sql', []], [4, '0004_support_email.sql', []], [5, '0005_support_figures.sql', []], [6, '0006_experiments.sql', []]])('%i says what its snapshot says, and what no snapshot can', async (at, file, more) => {
    const written = readFileSync(path.join(DRIZZLE, file), 'utf8').split('--> statement-breakpoint').map((one) => one.trim());
    const ofRows = (one: string) => one.startsWith('UPDATE');
    expect((await generateMigration(snapshot(names[at - 1]!), snapshot(names[at]!))).map((one) => one.trim())).toEqual(written.filter((one) => !ofRows(one)));
    expect(written.filter(ofRows)).toEqual(more);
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

it('a database of stage A becomes the same as a new one, keeps every row and the session of each person, and stage A finds nothing to do on it', async () => {
  const [old, fresh] = [await recreate(STAGE_A), await recreate(FRESH)];
  try {
    await stageA(old);
    await old.pool.query(ROWS + ROWS_A);
    await runMigrations(fresh.db, quiet);
    const tables = await tablesOf(old);
    const [before, schema] = [await contents(old, tables, ADDED_B), await catalog(old)];
    expect(schema).not.toEqual(await catalog(fresh));

    await runMigrations(old.db, quiet);
    expect(await catalog(old)).toEqual(await catalog(fresh));
    expect(await contents(old, tables, ADDED_B)).toEqual(before);
    expect((await old.pool.query('select id, session_ids from support_participants order by id')).rows).toEqual([{ id: 'prt_1', session_ids: ['ses_1'] }, { id: 'prt_2', session_ids: [] }]);

    // Two indexes leave out, or take in, what waits for a crash group. Nothing else of stage A has changed, but for enums that have more values.
    const now = new Set(await catalog(old));
    expect(schema.filter((line) => !now.has(line) && !line.startsWith('enum ')).map((line) => /^index CREATE INDEX (\w+)/.exec(line)?.[1] ?? line).toSorted()).toEqual(['support_conversations_snoozed_idx', 'support_conversations_to_answer_idx']);
    await stageA(old);
    expect(await recorded(old)).toEqual(await recorded(fresh));
  } finally {
    await old.pool.end();
    await fresh.pool.end();
  }
});

it('a database with Support becomes the same as a new one, keeps every row of its conversations and of its mail, and the version before still writes to it', async () => {
  const [old, fresh] = [await recreate(RELEASE_13), await recreate(FRESH)];
  try {
    await release13(old);
    expect(await recorded(old)).toHaveLength(3);
    await old.pool.query(ROWS + ROWS_A + ROWS_13 + MAIL);
    await fillRelease10(old.db, 'eml_1');
    await runMigrations(fresh.db, quiet);
    const tables = await tablesOf(old);
    const [before, schema] = [await contents(old, tables, ADDED_11), await catalog(old)];
    expect(before.support_conversations).toHaveLength(2);
    expect(before.email_messages).toHaveLength(1);

    await runMigrations(old.db, quiet);
    expect(await catalog(old)).toEqual(await catalog(fresh));
    expect(await contents(old, tables, ADDED_11)).toEqual(before);
    expect(await recorded(old)).toEqual(await recorded(fresh));
    // No table there was already had a column of one of these names, which the comparison above would pass over.
    expect(schema.filter((line) => ADDED_11.some((name) => new RegExp(`^column (notification_deliveries|analytics_pending_erasures|email_(confirmations|content_versions|databases|lists|messages)) ${name} `).test(line)))).toEqual([]);

    const now = new Set(await catalog(old));
    expect(schema.filter((line) => !now.has(line) && !line.startsWith('enum '))).toEqual([]);
    await release13(old);
    expect(await recorded(old)).toEqual(await recorded(fresh));

    // Its statements name the columns it knows, and no other: every new one has to do without.
    const again = (sql: string) => sql.replace(/insert into (users|projects|project_memberships) [^;]*;/g, '').replaceAll(/'(eml|adb|sup|cnv|prt|dev|tag|inv|lst|ecn|snd)_(\d)'/g, "'$1_$2b'").replaceAll("'hash'", "'hash-b'").replaceAll("'hash-device'", "'hash-device-b'");
    await old.pool.query(again(ROWS + ROWS_A + ROWS_13 + MAIL).replace(/insert into analytics_pending_erasures [^;]*;/, ''));
    await fillRelease10(old.db, 'eml_1b', 'b');
    expect((await old.pool.query('select id from support_conversations order by id')).rows.map((row) => row.id)).toEqual(['cnv_1', 'cnv_1b', 'cnv_2', 'cnv_2b']);
    expect((await old.pool.query('select counts_toward_cap from email_messages')).rows).toEqual([{ counts_toward_cap: false }, { counts_toward_cap: false }]);
  } finally {
    await old.pool.end();
    await fresh.pool.end();
  }
});

it('a database of Release 11 becomes the same as a new one, keeps every row, and Release 11 still writes to it, and deletes from it', async () => {
  const [old, fresh] = [await recreate(RELEASE_11), await recreate(FRESH)];
  try {
    await release11(old);
    expect(await recorded(old)).toHaveLength(4);
    await old.pool.query(ROWS + ROWS_A + ROWS_13 + ROWS_11 + MAIL);
    await fillRelease10(old.db, 'eml_1');
    await runMigrations(fresh.db, quiet);
    const tables = await tablesOf(old);
    const [before, schema] = [await contents(old, tables, []), await catalog(old)];
    expect(before.support_entries).toHaveLength(1);

    await runMigrations(old.db, quiet);
    expect(await catalog(old)).toEqual(await catalog(fresh));
    expect(await contents(old, tables, [])).toEqual(before);
    const now = new Set(await catalog(old));
    expect(schema.filter((line) => !now.has(line) && !line.startsWith('enum '))).toEqual([]);
    // Nobody has a channel by email, nor anything held, by having been there.
    expect((await old.pool.query('select email_database_id, email_delay_minutes, acknowledges, hold_label from support_databases')).rows).toEqual([{ email_database_id: null, email_delay_minutes: 10, acknowledges: false, hold_label: null }]);
    await release11(old);
    expect(await recorded(old)).toEqual(await recorded(fresh));

    // By the columns it knows, and no other. Two participants without a reply address are no trouble to the unique index.
    const again = (sql: string) => sql.replace(/insert into (users|projects|project_memberships) [^;]*;/g, '').replaceAll(/'(eml|adb|sup|cnv|prt|dev|tag|inv|lst|ecn|snd|ent|sat)_(\d)'/g, "'$1_$2b'").replaceAll("'hash'", "'hash-b'").replaceAll("'hash-device'", "'hash-device-b'");
    await old.pool.query(again(ROWS + ROWS_A + ROWS_13 + ROWS_11 + MAIL).replace(/insert into analytics_pending_erasures [^;]*;/, ''));
    await fillRelease10(old.db, 'eml_1b', 'b');
    // Linked by the version after, and then deleted by this one, which knows of no link.
    await old.pool.query(`
      insert into email_receiving_domains (id, email_database_id, connection_id, name) values ('rcd_1', 'eml_1b', 'ecn_1b', 'help.example.com');
      update support_databases set email_database_id = 'eml_1b', email_sender_id = 'snd_1b', receiving_domain_id = 'rcd_1' where id = 'sup_1b';
      insert into support_addresses (id, support_database_id, receiving_domain_id, address, name) values ('sad_1', 'sup_1b', 'rcd_1', 'support@help.example.com', 'Support');
      delete from email_databases where id = 'eml_1b';`);
    expect((await old.pool.query("select id, email_database_id, email_sender_id, receiving_domain_id from support_databases where id = 'sup_1b'")).rows).toEqual([{ id: 'sup_1b', email_database_id: null, email_sender_id: null, receiving_domain_id: null }]);
    expect((await old.pool.query('select id from support_addresses')).rows).toEqual([]);
  } finally {
    await old.pool.end();
    await fresh.pool.end();
  }
});

it('a database of stage C becomes the same as a new one, keeps every row, and stage C still writes to it, and leaves no measure that leads to what it deletes', async () => {
  const [old, fresh] = [await recreate(STAGE_C), await recreate(FRESH)];
  try {
    await stageC(old);
    expect(await recorded(old)).toHaveLength(5);
    await old.pool.query(ROWS + ROWS_A + ROWS_13 + ROWS_11);
    await runMigrations(fresh.db, quiet);
    const tables = await tablesOf(old);
    const [before, schema] = [await contents(old, tables, []), await catalog(old)];

    await runMigrations(old.db, quiet);
    expect(await catalog(old)).toEqual(await catalog(fresh));
    expect(await contents(old, tables, [])).toEqual(before);
    const now = new Set(await catalog(old));
    expect(schema.filter((line) => !now.has(line) && !line.startsWith('enum '))).toEqual([]);
    // Nobody is Late, nor asked anything, by having been there.
    expect((await old.pool.query('select reply_target_hours, ratings from support_databases')).rows).toEqual([{ reply_target_hours: null, ratings: false }]);
    await stageC(old);
    expect(await recorded(old)).toEqual(await recorded(fresh));

    // Measured by the version after, then written to and deleted by this one, which knows of no measure.
    await old.pool.query(`
      insert into support_measures (conversation_id, support_database_id, opened_at, by_team, channel, measured_at) select id, support_database_id, now(), false, 'app', updated_at from support_conversations;
      insert into support_conversations (id, support_database_id, number, subject, source) values ('cnv_3', 'sup_1', 3, 'Later', 'app');
      delete from support_conversations where id = 'cnv_1';`);
    expect((await old.pool.query('select conversation_id from support_measures order by 1')).rows).toEqual([{ conversation_id: 'cnv_2' }, { conversation_id: null }]);
    await old.pool.query("delete from support_databases where id = 'sup_1'");
    expect((await old.pool.query('select 1 from support_measures')).rowCount).toBe(0);
  } finally {
    await old.pool.end();
    await fresh.pool.end();
  }
});

it('a database of stage D becomes the same as a new one, keeps every row, and stage D still writes to it, and deletes an analytics database with its experiments', async () => {
  const [old, fresh] = [await recreate(STAGE_D), await recreate(FRESH)];
  try {
    await stageD(old);
    expect(await recorded(old)).toHaveLength(6);
    await old.pool.query(ROWS + ROWS_A + ROWS_13 + ROWS_11);
    await runMigrations(fresh.db, quiet);
    const tables = await tablesOf(old);
    const [before, schema] = [await contents(old, tables, []), await catalog(old)];

    await runMigrations(old.db, quiet);
    expect(await catalog(old)).toEqual(await catalog(fresh));
    expect(await contents(old, tables, [])).toEqual(before);
    const now = new Set(await catalog(old));
    expect(schema.filter((line) => !now.has(line) && !line.startsWith('enum '))).toEqual([]);
    await stageD(old);
    expect(await recorded(old)).toEqual(await recorded(fresh));

    // Measured by the version after, then written to and deleted by this one, which knows of no experiment.
    await old.pool.query(`
      insert into analytics_experiments (id, analytics_database_id, name, definition) values ('aex_1', 'adb_1', 'Paywall copy', '{}');
      insert into analytics_experiment_runs (experiment_id, analytics_database_id, database_key, number, experiment_key, frozen, longest_ends_at) select 'aex_1', id, key, 1, 'paywall', '{}', now() from analytics_databases;
      insert into analytics_experiment_figures (run_id, metric, variant, segment, value, day, units, sum, squares, raw_sum) select id, 'm', 'a', 'all', '', '2027-01-02', 1, 1, 1, 1 from analytics_experiment_runs;
      insert into analytics_experiment_activity (experiment_id, run_id, kind) select 'aex_1', id, 'verdict' from analytics_experiment_runs;
      insert into notification_deliveries (kind, experiment_activity_id, feedback_database_id) select 'experiment_verdict', id, 'adb_1' from analytics_experiment_activity;
      insert into notification_deliveries (kind, feedback_database_id) values ('analytics_data_health', 'adb_1');`);
    // EX-005: one run enrols by a key, and another once that one has ended.
    const another = `insert into analytics_experiment_runs (experiment_id, analytics_database_id, database_key, number, experiment_key, frozen, longest_ends_at) select 'aex_1', id, key, 2, 'paywall', '{}', now() from analytics_databases`;
    await expect(old.pool.query(another)).rejects.toThrow('analytics_experiment_runs_key_idx');
    await old.pool.query('update analytics_experiment_runs set ended_at = now()');
    await old.pool.query(another);
    await old.pool.query("delete from analytics_databases where id = 'adb_1'");
    for (const table of ['analytics_experiments', 'analytics_experiment_runs', 'analytics_experiment_figures', 'analytics_experiment_activity']) expect((await old.pool.query(`select 1 from ${table}`)).rowCount, table).toBe(0);
    expect((await old.pool.query("select 1 from notification_deliveries where kind = 'experiment_verdict'")).rowCount).toBe(0);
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
