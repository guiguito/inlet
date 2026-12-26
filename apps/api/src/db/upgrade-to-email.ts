import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { Db } from './index.js';

/**
 * The one upgrade in place, from the baseline before Email to the 0000 baseline (DECISIONS 37.20),
 * after which the migrator runs what was added since (38.1). An exception for one known
 * schema, and not a migration system: this file, `apps/api/upgrade/` and its test go once that deployment is upgraded.
 */

/** The baseline of commit 369f878, byte for byte: a database that has it recorded the hash of this file. */
const BEFORE = fileURLToPath(new URL('../../upgrade/before-email.sql', import.meta.url));

/**
 * What changes in tables and types that exist already. All of it only adds, so the version before Email still runs on the
 * result, which is the way back. A value added to a type cannot be used in the same transaction, and nothing here does.
 */
const CHANGED = [
  ...['email_connection_problem', 'email_domain_problem', 'email_transactional_guard', 'email_key_ceiling', 'email_webhook_disabled'].map((kind) => `ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE '${kind}'`),
  `ALTER TYPE "public"."inlet_erasure_kind" ADD VALUE 'address'`,
  `ALTER TABLE "invitations" ADD COLUMN "email_database_id" text, ADD COLUMN "created_by_credential_id" text`,
  `ALTER TABLE "notification_deliveries" ADD COLUMN "email_incident_id" text`,
  `ALTER TABLE "slack_notifications" ADD COLUMN "muted_kinds" text[] DEFAULT '{}'::text[] NOT NULL`,
  `DROP INDEX "config_activity_db_created_idx"`,
];

const statementsOf = (baseline: string): string[] => baseline.split('--> statement-breakpoint').map((one) => one.trim());
const created = (statement: string): string | undefined => /^CREATE (?:TYPE|TABLE) \S+/.exec(statement)?.[0];

/** `CHANGED`, then every statement of today's baseline that the one before did not have, so that nothing new can be missing. */
export function upgradeStatements(before: string, today: string): string[] {
  const old = statementsOf(before);
  const known = new Set([...old, ...old.flatMap((one) => created(one) ?? [])]);
  return [...CHANGED, ...statementsOf(today).filter((one) => !known.has(one) && !known.has(created(one) ?? one))];
}

/** "inle" and "mail" as one number: whoever starts second waits for the first, and finds the work done. */
const LOCK = 0x696e6c65_6d61696cn;

type Log = { info(about: object, message: string): void };

/** Before the ordinary migration. Does nothing on any other database: a new one, one already upgraded, one it does not know. */
export async function upgradeToEmail(db: Db, migrationsFolder: string, log: Log): Promise<void> {
  const before = readFileSync(BEFORE, 'utf8');
  const hash = createHash('sha256').update(before).digest('hex');
  const isBefore = async (on: Pick<Db, 'execute'>): Promise<boolean> => {
    const table = await on.execute<{ found: boolean }>(sql`select to_regclass('drizzle.inlet_migrations') is not null as found`);
    if (!table.rows[0]!.found) return false;
    return (await on.execute<{ hash: string }>(sql`select hash from drizzle.inlet_migrations order by created_at desc limit 1`)).rows[0]?.hash === hash;
  };
  if (!(await isBefore(db))) return;

  const [today] = readMigrationFiles({ migrationsFolder });
  const started = performance.now();
  log.info({}, 'This database is of the version before Email: upgrading it in place. Its data stays, and nothing changes unless all of it succeeds.');
  try {
    const done = await db.transaction(async (tx) => {
      // Somebody else's lock ends the attempt, and not the service of whoever queues behind it.
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(${LOCK.toString()}::bigint)`);
      if (!(await isBefore(tx))) return false;
      for (const statement of upgradeStatements(before, today!.sql.join('--> statement-breakpoint'))) await tx.execute(sql.raw(statement));
      await tx.execute(sql`insert into drizzle.inlet_migrations (hash, created_at) values (${today!.hash}, ${today!.folderMillis})`);
      return true;
    });
    log.info({ milliseconds: Math.round(performance.now() - started) }, done ? 'The database is upgraded to the version with Email.' : 'Another start of Inlet has upgraded the database.');
  } catch (error) {
    // Not the error itself: its detail may quote a row.
    const reason = (error instanceof Error && error.cause instanceof Error ? error.cause : error) as Error & { code?: string };
    throw new Error(
      `The upgrade of the database to the version with Email did not succeed, and changed nothing: ${reason.message}${reason.code ? ` (${reason.code})` : ''}. ` +
        'Inlet does not start on it. With Docker Compose it tries again by itself, which is enough when something held a lock, such as a backup under way. ' +
        'If this message keeps coming, start the previous version of Inlet again: it runs on this database as before. See "To the release with Email" in docs/DEPLOYMENT.md.',
    );
  }
}
