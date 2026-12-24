import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * `npm run db:generate`: regenerates the one baseline migration from the schema (DECISIONS 35.2)
 * and adds what drizzle-kit cannot say, that `email_message_events` is partitioned by month
 * (Email PRD 9.1).
 */

const PARTITIONED = 'email_message_events';
const PARTITION_KEY = 'recorded_at';

/**
 * Turns the generated `CREATE TABLE "email_message_events" (…);` into a partitioned table with a
 * default partition, which catches a month nobody created. Throws when the statement is not there
 * or already names a partition key, so that a change in what drizzle-kit writes fails the
 * generation and not a deployment.
 */
export function partitionBaseline(sql: string): string {
  const head = `CREATE TABLE "${PARTITIONED}" (`;
  const start = sql.indexOf(head);
  const end = start === -1 ? -1 : sql.indexOf('\n);\n', start);
  if (end === -1) throw new Error(`The generated migration has no CREATE TABLE "${PARTITIONED}" to partition.`);
  if (sql.includes('PARTITION BY') || sql.indexOf(head, start + 1) !== -1) throw new Error(`"${PARTITIONED}" is already partitioned or created twice.`);
  const primaryKey = /PRIMARY KEY\(([^)]*)\)/.exec(sql.slice(start, end));
  if (!primaryKey?.[1]?.includes(`"${PARTITION_KEY}"`)) throw new Error(`The primary key of "${PARTITIONED}" must include "${PARTITION_KEY}".`);
  return (
    `${sql.slice(0, end)}\n) PARTITION BY RANGE ("${PARTITION_KEY}");\n--> statement-breakpoint\n` +
    `CREATE TABLE "${PARTITIONED}_default" PARTITION OF "${PARTITIONED}" DEFAULT;\n${sql.slice(end + '\n);\n'.length)}`
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const folder = path.join(api, 'drizzle');
  const previous = `${folder}-previous`;
  const read = (from: string) => readFileSync(path.join(from, '0000_initial_schema.sql'), 'utf8');
  renameSync(folder, previous);
  // Unless the schema changed, the previous files come back: the migrator goes by the time in the
  // journal, and with a new one it would run the baseline again on every database that has it.
  let changed = false;
  try {
    execFileSync('npx', ['drizzle-kit', 'generate', '--name', 'initial_schema'], { cwd: api, stdio: 'inherit' });
    writeFileSync(path.join(folder, '0000_initial_schema.sql'), partitionBaseline(read(folder)));
    changed = read(folder) !== read(previous);
  } finally {
    if (!changed) {
      rmSync(folder, { recursive: true, force: true });
      renameSync(previous, folder);
    }
  }
  if (changed) rmSync(previous, { recursive: true });
  console.log(changed ? `The baseline changed. ${PARTITIONED} is partitioned by month in it.` : 'The baseline is up to date.');
}
