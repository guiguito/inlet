import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { isAnyOf } from '../db/any.js';
import type { Db } from '../db/index.js';
import { crashGroups, crashGroupUsers, crashReports, submissions } from '../db/schema.js';
import { deleteSubmissionRows } from './submissions.js';

/**
 * The crash and feedback halves of the project's erasure (Foundations FD-033, Crash Reports
 * CR-047, Feedback Collection FR-064A), inside the caller's transaction: the request's
 * (services/erasure.ts) and the analytics worker's, which erases the reports and submissions of
 * installations it resolves only once the event store answers (services/analytics-erasure.ts).
 */

export type IdentityIds = { installationIds: string[]; userIds: string[] };

export function carrying(installationColumn: typeof crashReports.installationId | typeof submissions.installationId, userColumn: typeof crashReports.userId | typeof submissions.userId, ids: IdentityIds): SQL {
  const parts = [
    ...(ids.installationIds.length > 0 ? [isAnyOf(installationColumn, ids.installationIds)] : []),
    ...(ids.userIds.length > 0 ? [isAnyOf(userColumn, ids.userIds)] : []),
  ];
  return parts.length > 0 ? or(...parts)! : sql`false`;
}

/** What the context panel finds a person's records by (SU-101). `addresses` by their keys. */
export type TakenIds = { installationIds: string[]; sessionIds: string[]; userIds: string[]; addresses: string[] };

/** SU-142: every ID on the reports and submissions that the erasure would take. A conversation with one of them shows less without those. */
export async function idsTaken(db: Db, databases: { crash: string[]; feedback: string[] }, ids: IdentityIds): Promise<TakenIds> {
  const of = (table: typeof crashReports | typeof submissions, where: SQL | undefined) => sql`select ${table.installationId}::text as i, ${table.sessionId}::text as s, ${table.userId} as u from ${table} where ${where}`;
  const all = (column: SQL) => sql`coalesce(array_agg(distinct ${column}) filter (where ${column} is not null), '{}')`;
  const { rows } = await db.execute<Omit<TakenIds, 'addresses'>>(sql`
    with taken as (
      ${of(crashReports, and(inArray(crashReports.crashDatabaseId, databases.crash), carrying(crashReports.installationId, crashReports.userId, ids)))}
      union ${of(submissions, and(inArray(submissions.feedbackDatabaseId, databases.feedback), carrying(submissions.installationId, submissions.userId, ids)))}
    ) select ${all(sql`i`)} as "installationIds", ${all(sql`s`)} as "sessionIds", ${all(sql`u`)} as "userIds" from taken`);
  return { ...rows[0]!, addresses: [] };
}

/**
 * CR-047 as the project's erasure asks it (AN-183): the reports carrying one of the IDs, and the
 * user ID's group-user associations, even in groups that no longer hold a report, each group's
 * affected users down by one; a group whose latest report is erased points to its newest
 * remaining one (or none). Its count, first and last seen, releases, daily rollups and state are
 * left as they are, as retention leaves them (CR-082).
 */
export async function eraseCrashReports(tx: Db, databaseId: string, ids: IdentityIds): Promise<Record<string, number>> {
  const removed = await tx
    .delete(crashReports)
    .where(and(eq(crashReports.crashDatabaseId, databaseId), carrying(crashReports.installationId, crashReports.userId, ids)))
    .returning({ id: crashReports.id });
  if (removed.length > 0) {
    await tx
      .update(crashGroups)
      .set({ latestReportId: sql`(select r.id from crash_reports r where r.crash_group_id = ${crashGroups.id} order by r.received_at desc, r.id desc limit 1)` })
      .where(and(eq(crashGroups.crashDatabaseId, databaseId), isAnyOf(crashGroups.latestReportId, removed.map((row) => row.id))));
  }
  let groupUsers = 0;
  if (ids.userIds.length > 0) {
    const associations = await tx
      .delete(crashGroupUsers)
      .where(and(isAnyOf(crashGroupUsers.userId, ids.userIds), inArray(crashGroupUsers.crashGroupId, tx.select({ id: crashGroups.id }).from(crashGroups).where(eq(crashGroups.crashDatabaseId, databaseId)))))
      .returning({ groupId: crashGroupUsers.crashGroupId });
    groupUsers = associations.length;
    // One association per user and group (the primary key), so each group loses one affected user.
    if (associations.length > 0) {
      await tx
        .update(crashGroups)
        .set({ affectedUsers: sql`greatest(${crashGroups.affectedUsers} - 1, 0)` })
        .where(isAnyOf(crashGroups.id, associations.map((row) => row.groupId)));
    }
  }
  return { reports: removed.length, groupUsers };
}

/** FR-064A, reused: the submissions carrying one of the IDs, with their attachments and the purge queue. */
export async function eraseSubmissions(tx: Db, databaseId: string, ids: IdentityIds): Promise<Record<string, number>> {
  const rows = await tx
    .select({ id: submissions.id, intentId: submissions.submissionIntentId })
    .from(submissions)
    .where(and(eq(submissions.feedbackDatabaseId, databaseId), carrying(submissions.installationId, submissions.userId, ids)));
  const keys = await deleteSubmissionRows(tx, rows);
  return { submissions: rows.length, attachments: keys.length };
}
