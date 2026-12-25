import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb, type Db } from './index.js';
import { upgradeToEmail } from './upgrade-to-email.js';
import { loadEnv } from '../env.js';

const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle');

type Log = Record<'info' | 'warn', (about: object, message: string) => void>;
const consoleLog: Log = { info: (_, message) => console.log(message), warn: (about, message) => console.warn(message, about) };

export async function runMigrations(db: Db, log: Log = consoleLog): Promise<void> {
  await upgradeToEmail(db, migrationsFolder, log);
  // Two that start at once: the migrator reads what is applied before its transaction, so the second would apply it again.
  // The lock is held on a connection of its own, and ends with it.
  await db.transaction(async (lock) => {
    // It waits idle while the other migrates: a server that ends idle transactions would end the lock with it.
    await lock.execute(sql`set local idle_in_transaction_session_timeout = 0`);
    await lock.execute(sql`select pg_advisory_xact_lock(hashtext('inlet.migrations'))`);
    await migrate(db, { migrationsFolder, migrationsTable: 'inlet_migrations' });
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
