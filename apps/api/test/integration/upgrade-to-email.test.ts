import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type DbHandle } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrate.js';
import { TEST_DATABASE } from '../setup/config.js';
import { fillRelease10 } from '../setup/email.js';

/**
 * The one upgrade in place, from the version before Email (DECISIONS 37.20): an upgraded database is a fresh one with its data
 * in it. Another PostgreSQL is checked with INLET_TEST_UPGRADE_URL, a server where this user may create databases.
 */
const SERVER = process.env.INLET_TEST_UPGRADE_URL ?? 'postgresql://inlet:inlet@127.0.0.1:5433';
const BEFORE = fileURLToPath(new URL('../../upgrade/before-email.sql', import.meta.url));
const DRIZZLE = fileURLToPath(new URL('../../drizzle', import.meta.url));
/** Every one of them follows the upgrade, which stands for the first. */
const MIGRATIONS = readMigrationFiles({ migrationsFolder: DRIZZLE }).length;
const OLD = `${TEST_DATABASE}_before_email`;
const FRESH = `${TEST_DATABASE}_fresh_email`;
const LIVE = `${TEST_DATABASE}_release_10`;

const quiet = { info: () => undefined, warn: () => undefined };
const admin = new Client({ connectionString: `${SERVER}/postgres` });
const folder = mkdtempSync(path.join(tmpdir(), 'inlet-before-email-'));
let old: DbHandle;

const recreate = async (name: string) => {
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.query(`create database ${name}`);
  return createDb(`${SERVER}/${name}`);
};

/** Everything a schema is, one line each, whatever the order of the columns of a table. */
async function catalog(of: DbHandle): Promise<string[]> {
  const { rows } = await of.pool.query<{ line: string }>(`
    with mine as (select c.* from pg_class c where c.relnamespace = 'public'::regnamespace)
    select concat_ws(' ', 'relation', relname, relkind, relpersistence, relreplident, relrowsecurity, relispartition, reloptions::text, pg_get_partkeydef(oid), pg_get_expr(relpartbound, oid), case when relkind in ('v', 'm') then pg_get_viewdef(oid) end) as line from mine
    union all select concat_ws(' ', 'column', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), 'not null', a.attnotnull, 'identity', a.attidentity, 'generated', a.attgenerated, 'storage', a.attstorage, 'collation', a.attcollation, 'default', pg_get_expr(d.adbin, d.adrelid))
      from mine c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p') left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    union all select concat_ws(' ', 'constraint', conrelid::regclass, conname, 'valid', convalidated, pg_get_constraintdef(oid)) from pg_constraint where connamespace = 'public'::regnamespace
    union all select concat_ws(' ', 'index', pg_get_indexdef(i.indexrelid), 'valid', i.indisvalid, i.indisready, 'unique', i.indisunique, i.indisprimary) from pg_index i join mine c on c.oid = i.indexrelid
    union all select concat_ws(' ', 'enum', t.typname, string_agg(e.enumlabel, ',' order by e.enumsortorder)) from pg_type t join pg_enum e on e.enumtypid = t.oid where t.typnamespace = 'public'::regnamespace group by t.typname
    union all select concat_ws(' ', 'sequence', sequencename, data_type, start_value, min_value, max_value, increment_by, cycle, cache_size) from pg_sequences where schemaname = 'public'
    union all select concat_ws(' ', 'trigger', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled) from pg_trigger t join mine c on c.oid = t.tgrelid where not t.tgisinternal
    union all select concat_ws(' ', 'routine', case when prokind in ('f', 'p') then pg_get_functiondef(oid) else oid::regprocedure::text end) from pg_proc where pronamespace = 'public'::regnamespace
    union all select concat_ws(' ', 'policy', tablename, policyname, permissive, roles, cmd, qual, with_check) from pg_policies where schemaname = 'public'
    order by 1`);
  return rows.map((row) => row.line);
}

/** Every row of every table there was before, without the columns that are new. */
async function contents(of: DbHandle, tables: string[]): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const { rows } = await of.pool.query<{ row: unknown }>(`select to_jsonb(t) - '{email_database_id,created_by_credential_id,email_incident_id,email_activity_id,muted_kinds}'::text[] as row from "${table}" t order by t::text`);
    out[table] = rows.map((one) => one.row);
  }
  return out;
}

const tablesOf = async (of: DbHandle) => (await of.pool.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' order by 1")).rows.map((row) => row.name);
const recorded = async (of: DbHandle) => (await of.pool.query<{ hash: string }>('select hash from drizzle.inlet_migrations order by id')).rows.map((row) => row.hash);

const ROWS = `
  insert into users (id, email, display_name, password_hash) values ('usr_1', 'ada@example.com', 'Ada', 'x');
  insert into projects (id, name) values ('prj_1', 'Harbour');
  insert into project_memberships (project_id, user_id, role) values ('prj_1', 'usr_1', 'admin');
  insert into project_credentials (id, project_id, type, label, publishable_key, prefix, last_four) values ('key_1', 'prj_1', 'publishable', 'App', 'inlet_pk_shipped', 'inlet_pk', 'pped');
  insert into invitations (id, token_hash, project_id, role, created_by, expires_at) values ('inv_1', 'hash', 'prj_1', 'viewer', 'usr_1', now() + interval '1 day');
  insert into slack_notifications (feedback_database_id, enabled, webhook_url) values ('adb_1', true, 'https://hooks.slack.com/services/x');
  insert into notification_deliveries (kind, analytics_resolution, feedback_database_id) values ('analytics_data_health', true, 'adb_1');`;

/** What creating an email database makes, as Release 10 writes it. */
const MAIL = `
  insert into projects (id, name) values ('prj_1', 'Harbour');
  insert into email_databases (id, project_id, name, timezone, default_language, signing_secret, message_retention_months, content_retention_days, event_retention_days) values ('eml_1', 'prj_1', 'Harbour', 'Europe/Paris', 'en', 's', 13, 30, 90);
  insert into email_lists (id, email_database_id, key, name) values ('lst_1', 'eml_1', 'news', 'News');
  insert into email_connections (id, email_database_id, name, provider, state) values ('ecn_1', 'eml_1', 'Test', 'test', 'ready');
  insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain) values ('snd_1', 'eml_1', 'S', 'S', 's@test.inlet', 'test.inlet');
  insert into email_stream_assignments (email_database_id, stream, connection_id, default_sender_id) values ('eml_1', 'marketing', 'ecn_1', 'snd_1');`;

/** One of each kind that an upgrade could leave behind, made one after another. */
const DIFFERENCES = [
  'alter table users add column extra integer',
  'alter table users alter column extra type bigint',
  'alter table users alter column extra set default 1',
  'alter table users alter column extra set not null',
  'alter table users add constraint extra_positive check (extra > 0) not valid',
  'alter table users validate constraint extra_positive',
  'alter table project_memberships drop constraint project_memberships_user_id_users_id_fk, add constraint project_memberships_user_id_users_id_fk foreign key (user_id) references users (id)',
  'create index extra_idx on users (extra)',
  'drop index extra_idx; create index extra_idx on users (extra) where extra > 1',
  "alter type inlet_delivery_kind add value 'extra' before 'config_published'",
  "create type extra_type as enum ('a')",
  "create table email_message_events_extra partition of email_message_events for values from ('2000-01-01') to ('2000-02-01')",
  "alter table email_message_events detach partition email_message_events_extra",
  'create function extra_fn() returns trigger language plpgsql as $$ begin return new; end $$',
  'create or replace function extra_fn() returns trigger language plpgsql as $$ begin return null; end $$',
  'create trigger extra_trigger before insert on users for each row execute function extra_fn()',
  'alter table users disable trigger extra_trigger',
  'alter sequence erasures_id_seq increment by 2',
  'alter table erasures alter column id set generated always',
  'create view extra_view as select id from users',
  'create or replace view extra_view as select email as id from users',
  'create policy extra_policy on users using (true)',
];

beforeAll(async () => {
  await admin.connect();
  mkdirSync(path.join(folder, 'meta'));
  cpSync(BEFORE, path.join(folder, '0000_initial_schema.sql'));
  // The journal of that commit.
  writeFileSync(path.join(folder, 'meta', '_journal.json'), JSON.stringify({ version: '7', dialect: 'postgresql', entries: [{ idx: 0, version: '7', when: 1790582204659, tag: '0000_initial_schema', breakpoints: true }] }));
});
beforeEach(async () => {
  old = await recreate(OLD);
  await migrate(old.db, { migrationsFolder: folder, migrationsTable: 'inlet_migrations' });
  await old.pool.query(ROWS);
});
afterEach(() => old.pool.end());
afterAll(async () => {
  for (const name of [OLD, FRESH, LIVE]) await admin.query(`drop database if exists ${name} with (force)`);
  await admin.end();
  rmSync(folder, { recursive: true });
});

describe('the upgrade to the version with Email', () => {
  it('knows the database that is deployed: the baseline of 369f878, unedited', () => {
    expect(createHash('sha256').update(readFileSync(BEFORE)).digest('hex')).toBe('a09e65ea70131cc7f1570b17394c17678d7e57ba576a099300f82e993ae3e337');
  });

  it('makes the same schema as a new installation, keeps every row, and is done once', async () => {
    const fresh = await recreate(FRESH);
    try {
      await runMigrations(fresh.db, quiet);
      const tables = await tablesOf(old);
      const before = await contents(old, tables);
      expect(await catalog(old)).not.toEqual(await catalog(fresh));

      const said: string[] = [];
      await runMigrations(old.db, { ...quiet, info: (_, message) => said.push(message) });
      expect(said).toEqual([expect.stringContaining('upgrading it in place'), 'The database is upgraded to the version with Email.']);
      expect(await catalog(old)).toEqual(await catalog(fresh));
      expect(await contents(old, tables)).toEqual(before);
      expect((await recorded(old)).slice(1)).toEqual(await recorded(fresh));

      await runMigrations(old.db, { ...quiet, info: (_, message) => said.push(message) });
      expect(said).toHaveLength(2);
      expect(await recorded(old)).toHaveLength(1 + MIGRATIONS);
    } finally {
      await fresh.pool.end();
    }
  });

  it('compares schemas so that no kind of difference escapes', async () => {
    const fresh = await recreate(FRESH);
    try {
      await runMigrations(fresh.db, quiet);
      let last = await catalog(fresh);
      const unseen: string[] = [];
      for (const change of DIFFERENCES) {
        await fresh.pool.query(change);
        const now = await catalog(fresh);
        if (isDeepStrictEqual(now, last)) unseen.push(change);
        last = now;
      }
      expect(unseen).toEqual([]);
    } finally {
      await fresh.pool.end();
    }
  });

  it('is done by one of two that start at once', async () => {
    const second = createDb(`${SERVER}/${OLD}`);
    try {
      await Promise.all([runMigrations(old.db, quiet), runMigrations(second.db, quiet)]);
      expect(await recorded(old)).toHaveLength(1 + MIGRATIONS);
    } finally {
      await second.pool.end();
    }
  });

  it('changes nothing when a table stays locked, says what to do, and succeeds afterwards', async () => {
    const before = await catalog(old);
    const other = await old.pool.connect();
    await other.query('begin; lock table notification_deliveries in access share mode');
    await expect(runMigrations(old.db, quiet)).rejects.toThrow(/changed nothing: .*lock timeout.*55P03.*DEPLOYMENT\.md/);
    expect(await catalog(old)).toEqual(before);
    expect(await recorded(old)).toHaveLength(1);
    await other.query('commit');
    other.release();
    await runMigrations(old.db, quiet);
    expect(await recorded(old)).toHaveLength(1 + MIGRATIONS);
  }, 20_000);

  it('changes nothing when its last steps fail', async () => {
    // The last index of the baseline: everything before it was done.
    const statement = readFileSync(fileURLToPath(new URL('../../drizzle/0000_initial_schema.sql', import.meta.url)), 'utf8').split('--> statement-breakpoint').at(-1)!;
    const name = /INDEX "([^"]+)"/.exec(statement)![1]!;
    await old.pool.query(`create index "${name}" on users (created_at)`);
    const before = await catalog(old);
    await expect(runMigrations(old.db, quiet)).rejects.toThrow(`"${name}" already exists (42P07)`);
    expect(await catalog(old)).toEqual(before);
    expect(await recorded(old)).toHaveLength(1);
  });

  it('leaves a database it does not know to the ordinary migration, which refuses it as before', async () => {
    await old.pool.query("update drizzle.inlet_migrations set hash = 'another'");
    const before = await catalog(old);
    await expect(runMigrations(old.db, quiet)).rejects.toThrow('CREATE TYPE');
    expect(await catalog(old)).toEqual(before);
  });
});

/** DECISIONS 38.1: the live server has the first migration, and mail in it. The ones after it are applied at its next start. */
describe('the upgrade from Release 10', () => {
  const release10 = mkdtempSync(path.join(tmpdir(), 'inlet-release-10-'));
  let live: DbHandle;

  beforeAll(() => {
    mkdirSync(path.join(release10, 'meta'));
    cpSync(path.join(DRIZZLE, '0000_initial_schema.sql'), path.join(release10, '0000_initial_schema.sql'));
    const journal = JSON.parse(readFileSync(path.join(DRIZZLE, 'meta', '_journal.json'), 'utf8')) as { entries: unknown[] };
    writeFileSync(path.join(release10, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }));
  });
  beforeEach(async () => {
    live = await recreate(LIVE);
    await migrate(live.db, { migrationsFolder: release10, migrationsTable: 'inlet_migrations' });
    await live.pool.query(MAIL);
    await fillRelease10(live.db, 'eml_1');
  });
  afterEach(() => live.pool.end());
  afterAll(() => rmSync(release10, { recursive: true }));

  /** Every row as text, by the columns its table has now. */
  const rowsOf = async (columns: Record<string, string>) => {
    const out: Record<string, string[]> = {};
    for (const [table, names] of Object.entries(columns)) out[table] = (await live.pool.query<{ row: string }>(`select row(${names})::text as row from "${table}" order by 1`)).rows.map(({ row }) => row);
    return out;
  };

  it('a database of Release 10 with mail in it keeps every row', async () => {
    const columns = Object.fromEntries((await live.pool.query<{ name: string; columns: string }>("select table_name as name, string_agg(quote_ident(column_name), ',' order by ordinal_position) as columns from information_schema.columns where table_schema = 'public' group by 1")).rows.map((one) => [one.name, one.columns]));
    const before = await rowsOf(columns);
    expect(Object.entries(before).filter(([name, rows]) => name.startsWith('email_') && rows.length === 0).map(([name]) => name).toSorted()).toEqual(['email_database_memberships', 'email_database_removals', 'email_pending_erasures']);

    await runMigrations(live.db, quiet);
    expect(await recorded(live)).toHaveLength(MIGRATIONS);
    expect(await rowsOf(columns)).toEqual(before);

    const fresh = await recreate(FRESH);
    try {
      await runMigrations(fresh.db, quiet);
      expect(await catalog(live)).toEqual(await catalog(fresh));
    } finally {
      await fresh.pool.end();
    }
  });

  it('Release 10 still writes to the upgraded database', async () => {
    await runMigrations(live.db, quiet);
    // Its statements name the columns it knows, and no other: every new one has to do without.
    await live.pool.query(MAIL.replaceAll('_1', '_2'));
    await fillRelease10(live.db, 'eml_2', 'b');
    for (const table of ['email_messages', 'email_lists', 'email_databases']) expect((await live.pool.query(`select 1 from ${table}`)).rowCount, table).toBe(2);
    expect((await live.pool.query("select counts_toward_cap from email_messages where email_database_id = 'eml_2'")).rows).toEqual([{ counts_toward_cap: false }]);
  });

  it('is done by one of two that start at once', async () => {
    const second = createDb(`${SERVER}/${LIVE}`);
    try {
      await Promise.all([runMigrations(live.db, quiet), runMigrations(second.db, quiet)]);
      expect(await recorded(live)).toHaveLength(MIGRATIONS);
    } finally {
      await second.pool.end();
    }
  });
});
