import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** DECISIONS 38.1: what a live server has applied is never edited, and what follows only adds, so that the version before still runs on the result. */
const folder = new URL('../../drizzle/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, folder), 'utf8');
const files = readdirSync(folder).filter((name) => name.endsWith('.sql')).toSorted();
/** Or asks a column of who does not know it. */
const TAKES_AWAY = /\bADD COLUMN\b(?![^;]*\bDEFAULT\b)[^;]*\bNOT NULL\b|\bDROP\b|\bRENAME\b|\bALTER\s+COLUMN\b[^;]*\bTYPE\b|\bSET\s+NOT\s+NULL\b/i;

describe('the PostgreSQL migrations', () => {
  it('the baseline of Release 10 is byte for byte what the live server applied', () => {
    // `git show 87c2e79:apps/api/drizzle/0000_initial_schema.sql | shasum -a 256`
    expect(files[0]).toBe('0000_initial_schema.sql');
    expect(createHash('sha256').update(read(files[0]!)).digest('hex')).toBe('4a57f269814d2d59e05e22418a49e4ac3352865fb9b88d70ea1ea0fe72e51c04');
  });

  it('a later migration only adds', () => {
    for (const statement of ['DROP INDEX "a"', 'ALTER TABLE "a" RENAME COLUMN "b" TO "c"', 'ALTER TABLE "a" ALTER COLUMN "b" SET DATA TYPE bigint', 'ALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL', 'ALTER TABLE "a" ADD COLUMN "b" text NOT NULL;']) expect(statement).toMatch(TAKES_AWAY);
    const later = files.slice(1);
    expect(later).toContain('0001_newsletters_and_campaigns.sql');
    for (const name of later) for (const statement of read(name).split('--> statement-breakpoint')) expect(statement, name).not.toMatch(TAKES_AWAY);
  });

  it('a value added to a type is not used by the migration that adds it, which PostgreSQL refuses', () => {
    for (const name of files.slice(1)) {
      const statements = read(name).split('--> statement-breakpoint');
      const added = statements.flatMap((one) => /ADD VALUE (?:IF NOT EXISTS )?'([^']+)'/.exec(one)?.[1] ?? []);
      for (const statement of statements.filter((one) => !one.includes('ADD VALUE'))) for (const value of added) expect(statement, name).not.toContain(`'${value}'`);
    }
  });
});
