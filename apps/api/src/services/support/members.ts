import { eq, sql } from 'drizzle-orm';
import { roleAtLeast } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { supportDatabases, type SupportDatabaseRow } from '../../db/schema.js';
import { supportDatabaseRoleOf } from '../access.js';

/**
 * SU-014: who may have a conversation that is not solved: a member who may reply.
 *
 * Whoever gives one to a member takes a shared lock on that member, then asks for their role; whoever
 * changes a membership takes it alone after writing it, then unassigns (assignments.ts). So one of the two
 * always sees what the other did, whether the membership is a row that changes, goes or is not there yet.
 *
 * To wait for it is allowed only before a conversation is locked: a departure waits for conversations.
 */

const lockOf = ({ projectId }: Pick<SupportDatabaseRow, 'projectId'>, userId: string) => sql`hashtextextended(${`inlet.support.assignee ${projectId} ${userId}`}, 0)`;

export const lockDeparture = (tx: Db, projectId: string, userId: string) => tx.execute(sql`select pg_advisory_xact_lock(${lockOf({ projectId }, userId)})`);

export type Departure = 'access_removed' | 'role_changed';

/** Matrix 7.3: a Creator or an Admin may reply, by the database or by the project. Null for one who may; else what they lost. */
export async function departureOf(tx: Db, database: SupportDatabaseRow, userId: string): Promise<Departure | null> {
  const role = await supportDatabaseRoleOf(tx, { kind: 'user', userId, email: '' }, database);
  if (role === null) return 'access_removed';
  return roleAtLeast(role, 'creator') ? null : 'role_changed';
}

/** Whether they may reply, which stays true until the transaction ends. Before any other lock, and several in the order of their IDs. */
export async function mayBeAssigned(tx: Db, database: SupportDatabaseRow, userId: string): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${lockOf(database, userId)})`);
  return (await departureOf(tx, database, userId)) === null;
}

/**
 * The same under a conversation's lock, and so without waiting: when their membership is being changed at
 * this moment, they count as gone. One who is being given more loses a conversation that anybody can give back.
 */
export async function departureNow(tx: Db, databaseId: string, userId: string): Promise<Departure | null> {
  const [database] = await tx.select().from(supportDatabases).where(eq(supportDatabases.id, databaseId));
  if (!database) return 'access_removed';
  const { rows } = await tx.execute<{ held: boolean }>(sql`select pg_try_advisory_xact_lock_shared(${lockOf(database, userId)}) as held`);
  return (await departureOf(tx, database, userId)) ?? (rows[0]!.held ? null : 'role_changed');
}
