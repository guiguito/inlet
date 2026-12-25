import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { projects, users } from './schema.js';
import { roleEnum } from './schema-enums.js';

// ---------------------------------------------------------------------------
// Customer Support (Customer Support PRD section 9.3). Release 13. A deleted database takes its rows
// with it by cascade, and an actor is a user ID or a credential ID without a foreign key, as in
// schema-email.ts.
// ---------------------------------------------------------------------------

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
/** The database a row belongs to and goes with, by cascade. */
const databaseId = () =>
  text('support_database_id')
    .notNull()
    .references((): AnyPgColumn => supportDatabases.id, { onDelete: 'cascade' });

/** SU-001, SU-003. */
export const supportDatabases = pgTable(
  'support_databases',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** What people see. */
    publicName: text('public_name').notNull(),
    /** Canonical BCP 47. */
    defaultLanguage: text('default_language').notNull(),
    /** SU-034. */
    userTokensRequired: boolean('user_tokens_required').notNull().default(false),
    /** SU-019. Null: off. */
    autoSolveDays: integer('auto_solve_days'),
    /** SU-151, with the name people see on a reply a key sent. */
    keyReplies: boolean('key_replies').notNull().default(false),
    keyReplyName: text('key_reply_name'),
    /** SU-140. Null: without limit. Stored as set; a read applies the operator's current bounds (FD-032). */
    retentionMonths: integer('retention_months').default(24),
    /** The number the next conversation takes. */
    nextNumber: integer('next_number').notNull().default(1),
    /** Section 9.3: never returned, exported or logged. */
    secret: text('secret').notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt,
    updatedAt,
  },
  (table) => [index('support_databases_project_idx').on(table.projectId)],
);

/** Same shape as the other database memberships (Foundations 10.6, FD-007). */
export const supportDatabaseMemberships = pgTable(
  'support_database_memberships',
  {
    supportDatabaseId: databaseId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull(),
    createdAt,
    updatedAt,
  },
  (table) => [primaryKey({ columns: [table.supportDatabaseId, table.userId] }), index('support_database_memberships_user_idx').on(table.userId)],
);

/** SU-134, kept for the database's whole life. Both actors null means Inlet itself. */
export const supportActivity = pgTable(
  'support_activity',
  {
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    supportDatabaseId: databaseId(),
    /** `SupportActivityKind` of services/support/activity.ts: text, because every piece adds its own. */
    kind: text('kind').notNull(),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    /** The ID of what was acted on, when there is one. */
    subjectId: text('subject_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt,
  },
  (table) => [
    index('support_activity_db_idx').on(table.supportDatabaseId, table.id),
    check('support_activity_one_actor', sql`num_nonnulls(${table.actorUserId}, ${table.actorCredentialId}) <= 1`),
  ],
);

export type SupportDatabaseRow = typeof supportDatabases.$inferSelect;
