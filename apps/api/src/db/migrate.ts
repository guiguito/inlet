import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { readMigrationFiles, type MigrationConfig, type MigrationMeta } from 'drizzle-orm/migrator';
import { createDb, type Db } from './index.js';
import { upgradeToEmail } from './upgrade-to-email.js';
import { loadEnv } from '../env.js';

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle');

type Log = Record<'info' | 'warn', (about: object, message: string) => void>;
const consoleLog: Log = { info: (_, message) => console.log(message), warn: (about, message) => console.warn(message, about) };

/** How long one lock is waited for, how long the others then have, and how often: a little over a minute in all. */
const PATIENCE = { lockMs: 5_000, pauseMs: 2_000, tries: 10 };

/**
 * Every migration there is to apply, in one transaction, as Drizzle's `migrate`. A table that somebody holds is waited for a moment
 * only: whoever reads it meanwhile waits behind this, and that may be the version before, still serving. So it gives up, lets them
 * pass and begins again (DECISIONS 38.22), as the upgrade to Email leaves to the next start (37.20).
 */
async function migratePatiently(db: Db, log: Log, { lockMs, pauseMs, tries }: typeof PATIENCE): Promise<void> {
  const config: MigrationConfig = { migrationsFolder, migrationsTable: 'inlet_migrations' };
  // In the transaction itself, and not for the connection, which a pooler shares. The hash is of the file, and stays.
  const migrations = readMigrationFiles(config).map((one) => ({ ...one, sql: [`set local lock_timeout = ${lockMs}`, ...one.sql] }));
  // What `migrate` calls, with the files as they are: its own types hide these two.
  const { dialect, session } = db as unknown as { dialect: { migrate(migrations: MigrationMeta[], session: unknown, config: MigrationConfig): Promise<void> }; session: unknown };
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await dialect.migrate(migrations, session, config);
    } catch (error) {
      const reason = (error instanceof Error && error.cause instanceof Error ? error.cause : error) as Error & { code?: string };
      // A lock not given in time, or two that waited for each other.
      if (reason.code !== '55P03' && reason.code !== '40P01') throw error;
      if (attempt === tries) {
        throw new Error(
          `The database was not migrated, and is as it was: something else holds its tables, such as a backup under way or a long query (${reason.message}, ${reason.code}; tried ${tries} times). ` +
            'Inlet does not start on it. Wait for the backup to end, or end the query, then start Inlet again; with Docker Compose it tries again by itself. ' +
            'The previous version still runs on this database. See "Upgrading" in docs/DEPLOYMENT.md.',
        );
      }
      log.warn({ attempt, tries }, 'The migration of the database waits for something else that uses its tables, such as a backup or a long query. Nothing has changed yet; it tries again.');
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

export async function runMigrations(db: Db, log: Log = consoleLog, patience = PATIENCE): Promise<void> {
  await upgradeToEmail(db, migrationsFolder, log);
  // Two that start at once: the migrator reads what is applied before its transaction, so the second would apply it again.
  // The lock is held on a connection of its own, and ends with it.
  await db.transaction(async (lock) => {
    // It waits idle while the other migrates: a server that ends idle transactions would end the lock with it.
    await lock.execute(sql`set local idle_in_transaction_session_timeout = 0`);
    await lock.execute(sql`select pg_advisory_xact_lock(hashtext('inlet.migrations'))`);
    await migratePatiently(db, log, patience);
  });
  // What `createDb` sets for a connection, for every new one of this role in this database: behind a pooler, which
  // shares them, nothing else reaches them all. Any role may set its own defaults. Written once, and left alone after.
  // A provider that refuses it all the same keeps nothing from starting: without a pooler nothing is lost.
  const written = db.execute(sql`
    do $$ begin
      if not exists (
        select from pg_db_role_setting s join pg_database d on d.oid = s.setdatabase join pg_roles r on r.oid = s.setrole
        where d.datname = current_database() and r.rolname = current_user and exists (select from unnest(s.setconfig) one where one like 'jit=%')
      ) then
        execute format('alter role current_user in database %I set jit = off', current_database());
      end if;
    end $$`);
  await written.catch((error: unknown) => log.warn({ err: error }, 'JIT could not be turned off for the role of Inlet in its database. Only behind a connection pooler does it matter: see "PostgreSQL behind a pooler" in docs/DEPLOYMENT.md.'));
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const env = loadEnv();
  const { db, pool } = createDb(env.INLET_DATABASE_URL);
  await runMigrations(db);
  await pool.end();
  console.log('Migrations applied.');
}
