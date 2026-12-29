import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { supportConversations, supportDatabases, supportParticipants, users, type SupportConversationRow } from '../../db/schema.js';
import { listAccessibleSupportDatabaseIds, type Principal } from '../access.js';
import type { Db } from '../../db/index.js';
import { besideAPage } from './beside.js';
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
 * The participants that carry one of the sessions. Each session by itself, in the index of all sessions: PostgreSQL takes fourteen
 * together for a good part of the table, and compares all of it with every one. The database is compared as a text that no index has:
 * without statistics, as after a restore, PostgreSQL would read the whole database for each session.
 */
export async function participantsWith(db: Db, databaseIds: string[], sessionIds: string[]): Promise<string[]> {
  if (sessionIds.length === 0) return [];
  const { rows } = await db.execute<{ id: string }>(sql`
    select distinct o.id from unnest(${sql.param(sessionIds)}::text[]) s(id)
     cross join lateral (select q.id from support_participants q where q.session_ids @> array[s.id] and q.support_database_id || '' = any(${sql.param(databaseIds)}::text[]) offset 0) o`);
  return rows.map(({ id }) => id);
}

/**
 * The latest 20. Any participant answers and not the requester alone, as in an erasure (SU-142): a merge leaves those of the other
 * conversation, who are the same person (SU-017). Not one that a member added (SU-058): the conversation is somebody else's. A merged conversation has none, and is found where it went.
 *
 * Nothing to read is an empty list, whatever the reason, that the project does not exist included: a page of another capability
 * cannot know beforehand whether its reader has a support database there. That is looked at first, and waits for no conversation.
 * `support_busy` when it is not known within a second.
 */
export const findConversations = (ctx: AppContext, principal: Principal, projectId: string, asked: AskedIds): Promise<FoundConversation[]> =>
  besideAPage(ctx, async (inPlace, forRights) => {
    const databases = await forRights(async (tx) =>
      tx
        .select({ id: supportDatabases.id, name: supportDatabases.name })
        .from(supportDatabases)
        .where(and(eq(supportDatabases.projectId, projectId), inArray(supportDatabases.id, await listAccessibleSupportDatabaseIds(tx, principal)))),
    );
    return databases.length === 0 ? [] : inPlace((tx, goOn) => conversationsOf(tx, goOn, databases, asked));
  });

async function conversationsOf(tx: Db, goOn: () => void, databases: { id: string; name: string }[], { userIds, installationIds, sessionIds, addresses }: AskedIds): Promise<FoundConversation[]> {
  const databaseIds = databases.map(({ id }) => id);

  const user = inArray(p.userId, userIds);
  const address = inArray(sql`lower(${p.email})`, addresses);
  const installation = inArray(p.installationId, installationIds);
  goOn();
  const ofSessions = await participantsWith(tx, databaseIds, sessionIds);
  goOn();
  // One array, and not a parameter for each: any number of participants may carry a session.
  const session = sql`${p.id} = any(${sql.param(ofSessions)}::text[])`;
  // The surest, where several participants or several IDs of a kind match.
  const any = (way: SQL | undefined) => sql<boolean>`coalesce(bool_or(${way}), false)`;
  const found = tx
    .select({
      conversationId: p.conversationId,
      user: any(user).as('by_user'),
      verified: any(and(user, p.userIdVerified)).as('verified'),
      installation: any(installation).as('by_installation'),
      session: any(session).as('by_session'),
      address: any(address).as('by_address'),
      vouched: any(and(address, eq(p.emailCertainty, 'vouched'))).as('vouched'),
      wrote: any(and(address, eq(p.emailCertainty, 'verified'))).as('wrote'),
    })
    .from(p)
    .where(and(inArray(p.supportDatabaseId, databaseIds), isNull(p.addedAt), or(user, installation, session, address)))
    .groupBy(p.conversationId)
    .as('found');
  // Theirs are found first, and each is then read by its ID, which the limit of 1 holds PostgreSQL to. It would otherwise read every
  // conversation of the deployment, even for one, or walk the index of dates back from the latest.
  const one = tx.select().from(c).where(eq(c.id, found.conversationId)).limit(1).as('one');
  const rows = await tx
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
      wrote: found.wrote,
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
      ...(by.address ? [{ kind: 'address', proof: by.wrote ? 'verified' : by.vouched ? 'vouched' : 'claimed' } as const] : []),
    ],
  }));
}
