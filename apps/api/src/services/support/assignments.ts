import { asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { supportDatabases } from '../../db/schema.js';
import { recordSupportActivity } from './activity.js';
import { departureOf, lockDeparture } from './members.js';
import { announceActivity } from './notices.js';
import { lockSoon, lockWholeConversations, unassignAll } from './timeline.js';

/** SU-014: what a member who may no longer reply gives back. members.ts says how it meets whoever assigns them one. */

/**
 * Before a membership is written, in the transaction that calls `releaseAssignments` after it: a deletion
 * of the project or of a database takes them before the memberships, and would wait in a circle.
 */
export async function holdSupportDatabases(tx: Db, projectId: string): Promise<void> {
  await lockSoon(tx, sql`select id from projects where id = ${projectId} for key share`);
  await lockSoon(tx, sql`select id from support_databases where project_id = ${projectId} order by id for key share`);
}

/** After every change of a membership, of the project or of one of its support databases, in its transaction. Changes nothing for who may still reply. */
export async function releaseAssignments(tx: Db, projectId: string, userId: string): Promise<void> {
  await lockDeparture(tx, projectId, userId);
  for (const database of await tx.select().from(supportDatabases).where(eq(supportDatabases.projectId, projectId)).orderBy(asc(supportDatabases.id))) {
    const reason = await departureOf(tx, database, userId);
    if (!reason) continue;
    await lockWholeConversations(tx, database.id);
    const count = await unassignAll(tx, database.id, userId, reason);
    if (count === 0) continue;
    const activityId = await recordSupportActivity(tx, { databaseId: database.id, kind: 'conversations_unassigned', principal: null, subjectId: userId, details: { count, reason } });
    await announceActivity(tx, database.id, 'support_unassigned', activityId);
  }
}
