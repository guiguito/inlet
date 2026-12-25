import { and, arrayOverlaps, desc, eq, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { crashReports, submissions, supportConversations, supportCrashLinks, supportParticipants, type SupportConversationRow, type SupportDatabaseRow, type SupportParticipantRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { idsCarried, linkedCrashGroups, linkedSubmissions, readableDatabases, type IdentitySet, type LinkKind } from '../identity-links.js';
import { findConversation } from './replies.js';

/**
 * What else Inlet knows of the person of a conversation (SU-100, SU-101), in parts that are each asked for apart, so that a slow
 * one delays no other. Read when it is shown, by the rights of the reader, and never kept: a database they cannot read is left
 * out before anything is looked for, so that no count and no limit tells of it.
 *
 * Asked with the IDs of the requester alone. Another participant may be somebody else.
 *
 * **What is warned of (SU-103).** Every item says how it was found, and how sure that is. `claimed` is for the warning at the
 * head: what this person only claims, and that found something in the part, on its page or not. A user ID that is not verified
 * is always named. An installation or a session is only what the application said (SU-035), and naming each would put the
 * warning above everybody who has no account, until nobody reads it: it is named once anything the reader can read carries
 * it with somebody else's identity (`ofSomebodyElse`), as when a stranger sends an installation ID that is not theirs.
 */

export type FoundBy = { kind: 'user' | 'installation' | 'session' | 'address' | 'device'; proof: 'verified' | 'vouched' | 'claimed' };
type Part<Name extends string, Item> = { part: Name; claimed: FoundBy['kind'][]; items: Item[] };

const SHOWN = 20;
const c = supportConversations;
const p = supportParticipants;

/** Of the conversation that an ID leads to (SU-017). The caller has checked that they may read it. */
async function requesterOf(ctx: AppContext, databaseId: string, conversationId: string): Promise<SupportParticipantRow> {
  const id = await findConversation(ctx.db, databaseId, conversationId);
  const [row] = await ctx.db.select().from(p).where(and(eq(p.conversationId, id), eq(p.isRequester, true)));
  // Deleted or merged between the two.
  if (!row) throw apiError('conversation_not_found', 'That conversation does not exist.');
  return row;
}

const idsOf = ({ userId, installationId, sessionIds }: SupportParticipantRow): IdentitySet => ({
  userIds: userId === null ? [] : [userId],
  installationIds: installationId === null ? [] : [installationId],
  sessionIds,
});

/**
 * Of the installation and the sessions, those that are known with another identity than the one proven here: a user ID in any
 * crash report or submission that the reader can read, a verified user ID or a vouched address in any other conversation of
 * this support database. It is of the ID and not of what a part shows: Zoe's crashes name her, her submission may not, and
 * whoever sends her installation ID is shown both.
 */
async function ofSomebodyElse(ctx: AppContext, readable: Awaited<ReturnType<typeof readableDatabases>>, requester: SupportParticipantRow): Promise<{ installationIds: string[]; sessionIds: string[] }> {
  const { installationId, sessionIds, emailCertainty } = requester;
  if (installationId === null && sessionIds.length === 0) return { installationIds: [], sessionIds: [] };
  const userId = requester.userIdVerified ? requester.userId : null;
  const email = emailCertainty === 'claimed' ? null : requester.email;
  const ids = { ...idsOf(requester), userIds: [] };
  const carries = or(...(installationId === null ? [] : [eq(p.installationId, installationId)]), ...(sessionIds.length === 0 ? [] : [arrayOverlaps(p.sessionIds, sessionIds)]));
  const [crashes, sent, talks] = await Promise.all([
    idsCarried(ctx, crashReports, readable.crash, ids, { userId }),
    idsCarried(ctx, submissions, readable.feedback, ids, { userId }),
    ctx.db
      .selectDistinct({ installationId: p.installationId, sessionIds: p.sessionIds })
      .from(p)
      // The address is asked where no user ID is proven: one person may have changed theirs.
      .where(and(eq(p.supportDatabaseId, requester.supportDatabaseId), ne(p.conversationId, requester.conversationId), carries, sql`case when ${p.userId} is not null and ${p.userIdVerified} then ${p.userId} is distinct from ${userId} when ${p.emailCertainty} <> 'claimed' then lower(${p.email}) is distinct from lower(${email}) else false end`)),
  ]);
  const known = new Set([...crashes.installationIds, ...crashes.sessionIds, ...sent.installationIds, ...sent.sessionIds, ...talks.flatMap((talk) => [talk.installationId, ...talk.sessionIds])]);
  return { installationIds: ids.installationIds.filter((id) => known.has(id)), sessionIds: sessionIds.filter((id) => known.has(id)) };
}

/** What the head of a part warns of: of what is claimed, that which found something there. */
async function claimedIn(ctx: AppContext, table: typeof crashReports | typeof submissions, readable: Awaited<ReturnType<typeof readableDatabases>>, requester: SupportParticipantRow): Promise<LinkKind[]> {
  const claimed = { ...(await ofSomebodyElse(ctx, readable, requester)), userIds: requester.userIdVerified ? [] : idsOf(requester).userIds };
  const found = await idsCarried(ctx, table, table === crashReports ? readable.crash : readable.feedback, claimed);
  return [...(found.userIds.length > 0 ? (['user'] as const) : []), ...(found.installationIds.length > 0 ? (['installation'] as const) : []), ...(found.sessionIds.length > 0 ? (['session'] as const) : [])];
}

/** How each was found, and how sure that is. */
const proven = <T extends { by: LinkKind[] }>({ userIdVerified }: SupportParticipantRow, items: T[]) =>
  items.map((item) => ({ ...item, by: item.by.map((kind): FoundBy => ({ kind, proof: kind === 'user' && userIdVerified ? 'verified' : 'claimed' })) }));

/** SU-101. */
export async function crashesPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const readable = await readableDatabases(ctx, principal, database.projectId);
  const l = supportCrashLinks;
  const [{ items }, claimed, links] = await Promise.all([
    linkedCrashGroups(ctx, readable.crash, idsOf(requester), SHOWN),
    claimedIn(ctx, crashReports, readable, requester),
    ctx.db.select({ groupId: l.crashGroupId }).from(l).where(eq(l.conversationId, requester.conversationId)),
  ]);
  const linked = new Set(links.map(({ groupId }) => groupId));
  return { part: 'crashes' as const, claimed, items: proven(requester, items).map((item) => ({ ...item, linked: linked.has(item.groupId) })) };
}

/** SU-101. */
export async function submissionsPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const readable = await readableDatabases(ctx, principal, database.projectId);
  const [{ items }, claimed] = await Promise.all([linkedSubmissions(ctx, readable.feedback, idsOf(requester), SHOWN), claimedIn(ctx, submissions, readable, requester)]);
  return { part: 'submissions' as const, claimed, items: proven(requester, items) };
}

type OtherConversation = Pick<SupportConversationRow, 'id' | 'number' | 'subject' | 'state' | 'lastEntryAt'> & { foundBy: FoundBy[] };

/**
 * SU-100: their others in this support database. By a user ID that is verified on both sides, or somebody who claims it would be
 * shown as its owner, or its owner as them. By their device, which its secret proves. By an address whatever its certainty:
 * as sure as the less sure of the two.
 */
export async function conversationsPart(ctx: AppContext, _principal: Principal, database: SupportDatabaseRow, conversationId: string): Promise<Part<'conversations', OtherConversation>> {
  const { conversationId: own, userId, userIdVerified, deviceId, email, emailCertainty } = await requesterOf(ctx, database.id, conversationId);
  const user = userId !== null && userIdVerified ? sql`(${p.userId} = ${userId} and ${p.userIdVerified})` : null;
  const device = deviceId === null ? null : eq(p.deviceId, deviceId);
  const address = email === null ? null : sql`lower(${p.email}) = lower(${email})`;
  const ways = [user, device, address].filter((way) => way !== null);
  // Nothing to look for is nobody, and never everybody.
  if (ways.length === 0) return { part: 'conversations', claimed: [], items: [] };

  // Whichever participant has it: a merge leaves those of the other conversation, who are the same person.
  const any = (way: SQL | null) => (way ? sql<boolean>`coalesce(bool_or(${way}), false)` : sql<boolean>`false`);
  const rows = await ctx.db
    .select({ id: c.id, number: c.number, subject: c.subject, state: c.state, lastEntryAt: c.lastEntryAt, user: any(user), device: any(device), address: any(address), vouched: any(address && sql`(${address} and ${p.emailCertainty} = 'vouched')`) })
    .from(p)
    .innerJoin(c, eq(c.id, p.conversationId))
    .where(and(eq(p.supportDatabaseId, database.id), or(...ways), ne(c.id, own), isNull(c.mergedInto), isNull(c.filteredReason)))
    .groupBy(c.id)
    .orderBy(desc(c.lastEntryAt), desc(c.id))
    .limit(SHOWN);
  const items = rows.map(({ user: byUser, device: byDevice, address: byAddress, vouched, ...row }) => ({
    ...row,
    foundBy: [
      ...(byUser ? [{ kind: 'user', proof: 'verified' } as const] : []),
      ...(byDevice ? [{ kind: 'device', proof: 'verified' } as const] : []),
      ...(byAddress ? [{ kind: 'address', proof: vouched && emailCertainty === 'vouched' ? 'vouched' : 'claimed' } as const] : []),
    ],
  }));
  return { part: 'conversations', claimed: emailCertainty === 'claimed' && items.some(({ foundBy }) => foundBy.every(({ kind }) => kind === 'address')) ? ['address'] : [], items };
}
