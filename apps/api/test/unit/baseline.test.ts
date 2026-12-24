import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { partitionBaseline } from '../../src/db/baseline.js';

/** Email PRD 9.1: `npm run db:generate` partitions `email_message_events`, which drizzle-kit cannot say. */
const generated = (primaryKey = '"email_database_id","recorded_at","id"') =>
  `CREATE TABLE "a" (\n\t"id" text\n);\n--> statement-breakpoint\nCREATE TABLE "email_message_events" (\n\t"id" uuid,\n\tCONSTRAINT "pk" PRIMARY KEY(${primaryKey})\n);\n--> statement-breakpoint\nCREATE TABLE "b" (\n\t"id" text\n);\n`;

describe('partitionBaseline', () => {
  it('partitions the one table and leaves the rest as generated', () => {
    const sql = partitionBaseline(generated());
    expect(sql).toContain('PRIMARY KEY("email_database_id","recorded_at","id")\n) PARTITION BY RANGE ("recorded_at");\n--> statement-breakpoint\nCREATE TABLE "email_message_events_default" PARTITION OF "email_message_events" DEFAULT;\n--> statement-breakpoint\nCREATE TABLE "b"');
    expect(sql.match(/PARTITION BY/g)).toHaveLength(1);
    expect(sql.startsWith('CREATE TABLE "a" (\n\t"id" text\n);\n')).toBe(true);
  });

  it('fails rather than writing a baseline without the partitions', () => {
    expect(() => partitionBaseline('CREATE TABLE "a" (\n);\n')).toThrow(/no CREATE TABLE "email_message_events"/);
    expect(() => partitionBaseline(partitionBaseline(generated()))).toThrow();
    expect(() => partitionBaseline(generated('"id"'))).toThrow(/must include "recorded_at"/);
  });

  it('has been applied to the committed baseline', () => {
    const committed = readFileSync(new URL('../../drizzle/0000_initial_schema.sql', import.meta.url), 'utf8');
    expect(committed).toContain(') PARTITION BY RANGE ("recorded_at");');
    expect(committed).toContain('CREATE TABLE "email_message_events_default" PARTITION OF "email_message_events" DEFAULT;');
  });
});
