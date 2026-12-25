import { and, arrayOverlaps, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { supportConversations, supportDatabases, supportParticipants, users, type SupportConversationRow } from '../../db/schema.js';
import { listAccessibleSupportDatabaseIds, requireProject, type Principal } from '../access.js';
import type { FoundBy } from './context.js';

/**
 * The conversations that carry an ID, for the pages of the other capabilities (SU-104): a profile, a contact, a submission, a
 * crash report. By the rights of the reader, who is told nothing of a support database they cannot read, nor that there is one.
 */

/** As they are stored: UUIDs lowercase and dashed, addresses by their key. */
export type AskedIds = { userIds: string[]; installationIds: string[]; sessionIds: string[]; addresses: string[] };

export type FoundConversation = Pick<SupportConversationRow, 'id' | 'number' | 'subject' | 'state'> & {
  supportDatabaseId: string;
  supportDatabaseName: string;
  assignee: string | null;
  foundBy: FoundBy[];
};

const SHOWN = 20;
const c = supportConversations;
const p = supportParticipants;

/**
 * The latest 20. Any participant answers and not the requester alone, as in an erasure (SU-142): a merge leaves those of the other
 * conversation, who are the same person (SU-017). A merged conversation has none, and is found where it went.
 *
 * Whoever has neither a role in the project nor a support database of it is told that the project does not exist, as by the
 * other lists of a project; which support databases it has changes nothing to that.
 */
export async function findConversations(ctx: AppContext, principal: Principal, projectId: string, { userIds, installationIds, sessionIds, addresses }: AskedIds): Promise<FoundConversation[]> {
  const databases = await ctx.db
    .select({ id: supportDatabases.id, name: supportDatabases.name })
    .from(supportDatabases)
    .where(and(eq(supportDatabases.projectId, projectId), inArray(supportDatabases.id, await listAccessibleSupportDatabaseIds(ctx.db, principal))));
  if (databases.length === 0) {
    await requireProject(ctx.db, principal, projectId, 'viewer');
    return [];
  }

  const user = inArray(p.userId, userIds);
  const address = inArray(sql`lower(${p.email})`, addresses);
  const installation = inArray(p.installationId, installationIds);
  const session = sessionIds.length === 0 ? sql`false` : arrayOverlaps(p.sessionIds, sessionIds);
  // The surest, where several participants or several IDs of a kind match.
  const any = (way: SQL | undefined) => sql<boolean>`coalesce(bool_or(${way}), false)`;
  const found = ctx.db
    .select({
      conversationId: p.conversationId,
      user: any(user).as('by_user'),
      verified: any(and(user, p.userIdVerified)).as('verified'),
      installation: any(installation).as('by_installation'),
      session: any(session).as('by_session'),
      address: any(address).as('by_address'),
      vouched: any(and(address, eq(p.emailCertainty, 'vouched'))).as('vouched'),
    })
    .from(p)
    .where(and(inArray(p.supportDatabaseId, databases.map(({ id }) => id)), or(user, installation, session, address)))
    .groupBy(p.conversationId)
    .as('found');
  // Theirs are found first, and each is then read by its ID, which the limit of 1 holds PostgreSQL to. It would otherwise read every
  // conversation of the deployment, even for one, or walk the index of dates back from the latest.
  const one = ctx.db.select().from(c).where(eq(c.id, found.conversationId)).limit(1).as('one');
  const rows = await ctx.db
    .select({
      id: one.id,
      supportDatabaseId: one.supportDatabaseId,
      number: one.number,
      subject: one.subject,
      state: one.state,
      assignee: users.displayName,
      user: found.user,
      verified: found.verified,
      installation: found.installation,
      session: found.session,
      address: found.address,
      vouched: found.vouched,
    })
    .from(found)
    .innerJoinLateral(one, sql`true`)
    .leftJoin(users, eq(users.id, one.assigneeId))
    .where(and(isNull(one.mergedInto), isNull(one.filteredReason)))
    .orderBy(desc(one.lastEntryAt), desc(one.id))
    .limit(SHOWN);

  const names = new Map(databases.map(({ id, name }) => [id, name]));
  return rows.map(({ id, supportDatabaseId, number, subject, state, assignee, ...by }) => ({
    supportDatabaseId,
    supportDatabaseName: names.get(supportDatabaseId)!,
    id,
    number,
    subject,
    state,
    assignee,
    foundBy: [
      ...(by.user ? [{ kind: 'user', proof: by.verified ? 'verified' : 'claimed' } as const] : []),
      ...(by.installation ? [{ kind: 'installation', proof: 'claimed' } as const] : []),
      ...(by.session ? [{ kind: 'session', proof: 'claimed' } as const] : []),
      ...(by.address ? [{ kind: 'address', proof: by.vouched ? 'vouched' : 'claimed' } as const] : []),
    ],
  }));
}
