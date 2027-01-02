import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** DECISIONS 38.1: what a live server has applied is never edited, and what follows only adds, so that the version before still runs on the result. */
const folder = new URL('../../drizzle/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, folder), 'utf8');
const files = readdirSync(folder).filter((name) => name.endsWith('.sql')).toSorted();
/** Or asks a column of who does not know it. */
const TAKES_AWAY = /\bADD COLUMN\b(?![^;]*\bDEFAULT\b)[^;]*\bNOT NULL\b|\bDROP\b|\bRENAME\b|\bALTER\s+COLUMN\b[^;]*\bTYPE\b|\bSET\s+NOT\s+NULL\b/i;

/**
 * What a later migration may not say. The one thing it may take away is an index that it creates again itself, as one that is not unique:
 * the version before asks for no such index by name, and is refused nothing without it. A unique one it does count on, in its `on conflict`,
 * so the one that goes may not have been unique either, by the latest creation of that name: in this file, or in `before`, the files before it.
 */
const refused = (sql: string, before = '') => {
  const split = (text: string) => text.split('--> statement-breakpoint').map((one) => one.trim());
  const statements = split(sql);
  const wasUnique = (index: string, at: number) =>
    [...split(before), ...statements.slice(0, at)].findLast((one) => one.startsWith(`CREATE INDEX ${index} ON `) || one.startsWith(`CREATE UNIQUE INDEX ${index} ON `))?.startsWith('CREATE UNIQUE') ?? false;
  return statements.filter((statement, at) => {
    const dropped = /^DROP INDEX ("[^"]+");?$/.exec(statement)?.[1];
    return !(dropped && statements.slice(at + 1).some((one) => one.startsWith(`CREATE INDEX ${dropped} ON `)) && !wasUnique(dropped, at)) && TAKES_AWAY.test(statement);
  });
};

/**
 * What a later migration asks of rows that are there already: a CHECK, a unique index or constraint, a primary key, on a table that an earlier file made. A live server may hold a row that breaks it, and then does not start.
 * A foreign key may stand on a column that the same file adds, which is null everywhere. For anything else, write why no row can break it, and let it through here by its name.
 */
const asksOfRows = (sql: string) => {
  const statements = sql.split('--> statement-breakpoint').map((one) => one.trim());
  const made = new Set(statements.flatMap((one) => /^CREATE TABLE (?:IF NOT EXISTS )?("[^"]+")/i.exec(one)?.[1] ?? []));
  const added = new Set(statements.flatMap((one) => { const [, table, column] = /^ALTER TABLE ("[^"]+") ADD COLUMN (?:IF NOT EXISTS )?("[^"]+")(?![^;]*\bDEFAULT\b)/i.exec(one) ?? []; return table ? [`${table} ${column}`] : []; }));
  return statements.filter((one) => {
    const [, index] = /^CREATE UNIQUE INDEX [^;]*? ON (?:ONLY )?("[^"]+")/i.exec(one) ?? [];
    if (index) return !made.has(index);
    const [, table, rest] = /^ALTER TABLE (?:ONLY )?("[^"]+") (ADD [^;]*)/i.exec(one) ?? [];
    if (!table || made.has(table)) return false;
    if (/\b(?:CHECK|UNIQUE|PRIMARY KEY|EXCLUDE)\b/i.test(rest!)) return true;
    const [, column] = /\bFOREIGN KEY \(("[^"]+")\)/i.exec(rest!) ?? [];
    return /\bFOREIGN KEY\b/i.test(rest!) && !added.has(`${table} ${column}`);
  });
};

/**
 * Those let through. `reply_hash` (Customer Support SU-067) is a column of the same file, so it is null in every row that is there, and a unique
 * index holds any number of nulls. The version before does not know the column, and writes null.
 */
const NO_ROW_BREAKS = ['CREATE UNIQUE INDEX "support_participants_reply_idx" ON "support_participants" USING btree ("reply_hash");'];

describe('the PostgreSQL migrations', () => {
  it('the baseline of Release 10 is byte for byte what the live server applied', () => {
    // `git show 87c2e79:apps/api/drizzle/0000_initial_schema.sql | shasum -a 256`
    expect(files[0]).toBe('0000_initial_schema.sql');
    expect(createHash('sha256').update(read(files[0]!)).digest('hex')).toBe('4a57f269814d2d59e05e22418a49e4ac3352865fb9b88d70ea1ea0fe72e51c04');
  });

  it('a later migration only adds', () => {
    for (const statement of ['DROP INDEX "a"', 'DROP TABLE "a"', 'ALTER TABLE "a" DROP COLUMN "b"', 'ALTER TABLE "a" RENAME COLUMN "b" TO "c"', 'ALTER TABLE "a" ALTER COLUMN "b" SET DATA TYPE bigint', 'ALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL', 'ALTER TABLE "a" ADD COLUMN "b" text NOT NULL;']) expect(refused(statement)).toEqual([statement]);
    const later = files.slice(1);
    expect(later).toEqual(expect.arrayContaining(['0001_support.sql', '0002_support_links.sql', '0003_newsletters_and_campaigns.sql', '0004_support_email.sql', '0005_support_figures.sql', '0006_experiments.sql']));
    for (const name of later) expect(refused(read(name), files.slice(0, files.indexOf(name)).map(read).join('--> statement-breakpoint\n')), name).toEqual([]);
  });

  it('an index may go only where the same file creates it again, and not as a unique one', () => {
    const file = (...statements: string[]) => refused(statements.join('--> statement-breakpoint\n'));
    const [drop, create] = ['DROP INDEX "a_idx";', 'CREATE INDEX "a_idx" ON "a" USING btree ("b") WHERE "c" is null;'];
    expect(file(drop, create)).toEqual([]);
    expect(file(drop, create.replace('INDEX', 'UNIQUE INDEX'))).toEqual([drop]);
    expect(file(drop, create.replace('a_idx', 'b_idx'))).toEqual([drop]);
    expect(file(create, drop)).toEqual([drop]);
    // Nor where the one that goes was unique, in a file before or in this one: `on conflict` counts on it, whatever takes its name.
    const slug = ['DROP INDEX "email_newsletters_slug_idx";', 'CREATE INDEX "email_newsletters_slug_idx" ON "email_newsletters" USING btree ("slug");'] as const;
    expect(refused(slug.join('--> statement-breakpoint\n'), files.map(read).join('--> statement-breakpoint\n'))).toEqual([slug[0]]);
    const unique = create.replace('INDEX', 'UNIQUE INDEX');
    expect(file(unique, drop, create)).toEqual([drop]);
    // The latest one of that name says what it was.
    expect(refused([drop, create].join('--> statement-breakpoint\n'), [unique, create].join('--> statement-breakpoint\n'))).toEqual([]);
    // Nothing else hides behind it.
    expect(file(drop, create, 'DROP TABLE "a";')).toEqual(['DROP TABLE "a";']);
    expect(file(`${drop} DROP TABLE "a";`, create)).toEqual([`${drop} DROP TABLE "a";`]);
  });

  it('a later migration asks nothing of the rows of a table that is there already, which could refuse on a live server', () => {
    const file = (...statements: string[]) => asksOfRows(statements.join('--> statement-breakpoint\n'));
    const [table, column] = ['CREATE TABLE "a" (\n\t"b" text\n);', 'ALTER TABLE "a" ADD COLUMN "c" text;'];
    const foreign = 'ALTER TABLE "a" ADD CONSTRAINT "a_c_fk" FOREIGN KEY ("c") REFERENCES "public"."d"("id") ON DELETE cascade;';
    for (const asks of ['ALTER TABLE "a" ADD CONSTRAINT "a_b" CHECK ("a"."b" <> \'\');', 'ALTER TABLE "a" ADD CONSTRAINT "a_b" UNIQUE("b");', 'ALTER TABLE "a" ADD PRIMARY KEY ("b");', 'CREATE UNIQUE INDEX "a_b_idx" ON "a" USING btree ("b") WHERE "a"."b" is not null;', 'ALTER TABLE "a" ADD COLUMN "e" integer DEFAULT 0 CHECK ("e" > 0);']) {
      expect(file(column, asks)).toEqual([asks]);
      expect(file(table, asks)).toEqual([]);
    }
    expect([file(foreign), file(column, foreign), file(table, foreign)]).toEqual([[foreign], [], []]);
    // A column that has a value in every row at once may point at nothing.
    expect(file(column.replace(';', " DEFAULT 'x';"), foreign)).toEqual([foreign]);
    expect(file('CREATE INDEX "a_b_idx" ON "a" USING btree ("b");', column)).toEqual([]);
    for (const name of files.slice(1)) expect(asksOfRows(read(name)).filter((one) => !NO_ROW_BREAKS.includes(one)), name).toEqual([]);
    expect(read('0004_support_email.sql')).toContain('ALTER TABLE "support_participants" ADD COLUMN "reply_hash" text;');
  });

  // The migrator applies only what is dated after the last one it applied.
  it('are dated in the order they are applied, the first as deployed servers recorded it', () => {
    const { entries } = JSON.parse(read('meta/_journal.json')) as { entries: { tag: string; when: number }[] };
    expect(entries.map(({ tag }) => `${tag}.sql`)).toEqual(files);
    expect(entries[0]!.when).toBe(1798129147669);
    const whens = entries.map(({ when }) => when);
    expect(whens).toEqual([...new Set(whens)].toSorted((a, b) => a - b));
  });

  it('are generated by adding a file', () => {
    expect((JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }).scripts['db:generate']).toBe('drizzle-kit generate');
  });

  /** Email PRD 9.1. drizzle-kit cannot say it, so it is in the frozen file alone. */
  it('the baseline partitions email_message_events', () => {
    expect(read(files[0]!)).toContain(') PARTITION BY RANGE ("recorded_at");');
    expect(read(files[0]!)).toContain('CREATE TABLE "email_message_events_default" PARTITION OF "email_message_events" DEFAULT;');
  });

  it('a value added to a type is not used by the migration that adds it, which PostgreSQL refuses', () => {
    for (const name of files.slice(1)) {
      const statements = read(name).split('--> statement-breakpoint');
      const added = statements.flatMap((one) => /ADD VALUE (?:IF NOT EXISTS )?'([^']+)'/.exec(one)?.[1] ?? []);
      for (const statement of statements.filter((one) => !one.includes('ADD VALUE'))) for (const value of added) expect(statement, name).not.toContain(`'${value}'`);
    }
  });
});
