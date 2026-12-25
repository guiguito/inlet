import { asc, eq, sql } from 'drizzle-orm';
import { roleAtLeast } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { supportDatabases, type SupportDatabaseRow } from '../../db/schema.js';
import { supportDatabaseRoleOf } from '../access.js';
import { recordSupportActivity } from './activity.js';
import { lockWholeConversations, unassignAll } from './timeline.js';

/**
 * SU-014: a conversation that is not solved belongs only to a member who may reply.
 *
 * Whoever assigns takes a shared lock on that member before the conversation, then asks for their role;
 * whoever changes a membership takes it alone after writing it, then unassigns. So one of the two always
 * sees what the other did, whether the membership is a row that changes, goes or is not there yet.
 */

const member = (projectId: string, userId: string) => sql`hashtextextended(${`inlet.support.assignee ${projectId} ${userId}`}, 0)`;

const roleOf = (tx: Db, database: SupportDatabaseRow, userId: string) => supportDatabaseRoleOf(tx, { kind: 'user', userId, email: '' }, database);

/** Matrix 7.3: a Creator or an Admin, by the database or by the project. */
export async function mayReply(tx: Db, database: SupportDatabaseRow, userId: string): Promise<boolean> {
  const role = await roleOf(tx, database, userId);
  return role !== null && roleAtLeast(role, 'creator');
}

/** The same, and it stays true until the transaction ends. Before any other lock. */
export async function mayBeAssigned(tx: Db, database: SupportDatabaseRow, userId: string): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${member(database.projectId, userId)})`);
  return mayReply(tx, database, userId);
}

/**
 * Before a membership is written, in the transaction that calls `releaseAssignments` after it: a deletion
 * of the project or of a database takes them before the memberships, and would wait in a circle.
 */
export async function holdSupportDatabases(tx: Db, projectId: string): Promise<void> {
  await tx.execute(sql`select id from projects where id = ${projectId} for key share`);
  await tx.execute(sql`select id from support_databases where project_id = ${projectId} order by id for key share`);
}

/** After every change of a membership, of the project or of one of its support databases, in its transaction. Changes nothing for who may still reply. */
export async function releaseAssignments(tx: Db, projectId: string, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${member(projectId, userId)})`);
  for (const database of await tx.select().from(supportDatabases).where(eq(supportDatabases.projectId, projectId)).orderBy(asc(supportDatabases.id))) {
    const role = await roleOf(tx, database, userId);
    if (role !== null && roleAtLeast(role, 'creator')) continue;
    await lockWholeConversations(tx, database.id);
    const reason = role === null ? 'access_removed' : 'role_changed';
    const count = await unassignAll(tx, database.id, userId, reason);
    // What SU-130 announces.
    if (count > 0) await recordSupportActivity(tx, { databaseId: database.id, kind: 'conversations_unassigned', principal: null, subjectId: userId, details: { count, reason } });
  }
}
