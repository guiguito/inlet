import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const file = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const journal = (): { entries: { tag: string; when: number }[] } => JSON.parse(file('drizzle/meta/_journal.json'));

describe('the PostgreSQL migrations', () => {
  it('is the baseline deployed servers recorded, and is never edited again (DECISIONS 38.1)', () => {
    const sql = file('drizzle/0000_initial_schema.sql');
    expect(createHash('sha256').update(sql).digest('hex')).toBe('4a57f269814d2d59e05e22418a49e4ac3352865fb9b88d70ea1ea0fe72e51c04');
    expect(journal().entries[0]).toMatchObject({ tag: '0000_initial_schema', when: 1798129147669 });
  });

  // The migrator runs what is newer than the last one recorded, so a file dated before the one it follows would be skipped.
  it('are dated in the order they are applied', () => {
    const whens = journal().entries.map((entry) => entry.when);
    expect(whens).toEqual([...new Set(whens)].sort((a, b) => a - b));
  });

  it('generates by adding a file', () => {
    expect(JSON.parse(file('package.json')).scripts['db:generate']).toBe('drizzle-kit generate');
  });

  /** Email PRD 9.1. drizzle-kit cannot say it, so it is in the frozen file alone. */
  it('partitions email_message_events in the baseline', () => {
    const sql = file('drizzle/0000_initial_schema.sql');
    expect(sql).toContain(') PARTITION BY RANGE ("recorded_at");');
    expect(sql).toContain('CREATE TABLE "email_message_events_default" PARTITION OF "email_message_events" DEFAULT;');
  });
});
