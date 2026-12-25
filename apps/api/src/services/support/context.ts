import { and, desc, eq, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { supportConversations, supportCrashLinks, supportParticipants, type SupportConversationRow, type SupportDatabaseRow, type SupportParticipantRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { linkedCrashGroups, linkedSubmissions, readableDatabases, type IdentitySet, type LinkedCrashGroup, type LinkedSubmission } from '../identity-links.js';
import { findConversation } from './replies.js';

/**
 * What else Inlet knows of the person of a conversation (SU-100, SU-101), in parts that are each asked for apart, so that a slow
 * one delays no other. Read when it is shown, by the rights of the reader, and never kept: a database they cannot read is left
 * out before anything is looked for, so that no count and no limit tells of it.
 *
 * Asked with the IDs of the requester alone. Another participant may be somebody else.
 *
 * **What is warned of (SU-103).** Every item says how it was found, and how sure that is. `claimed` is for the warning at the
 * head: a user ID or an address that this person only claims, and that found something nothing surer found. An installation or a
 * session is always only what the application said (SU-035), and warning of each would put the warning above everybody who has
 * no account, until nobody reads it. It is there when what they found carries the ID of a user this person does not give:
 * then it may be somebody else's account, as when a stranger sends an installation ID that is not theirs.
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

/** How each was found, in place of the kinds alone, and what the head of the part warns of. */
function proven<T extends LinkedCrashGroup | LinkedSubmission>({ userIdVerified }: SupportParticipantRow, found: T[]) {
  const claimed = (['user', 'installation', 'session'] as const).filter((kind) => found.some(({ by, otherUserBy }) => (kind === 'user' ? !userIdVerified && by.includes(kind) : otherUserBy.includes(kind))));
  const items = found.map(({ otherUserBy: _, by, ...rest }) => ({ ...rest, by: by.map((kind): FoundBy => ({ kind, proof: kind === 'user' && userIdVerified ? 'verified' : 'claimed' })) }));
  return { claimed, items };
}

/** SU-101. */
export async function crashesPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const { crash } = await readableDatabases(ctx, principal, database.projectId);
  const found = proven(requester, (await linkedCrashGroups(ctx, crash, idsOf(requester), SHOWN)).items);
  const l = supportCrashLinks;
  const links = await ctx.db.select({ groupId: l.crashGroupId }).from(l).where(eq(l.conversationId, requester.conversationId));
  const linked = new Set(links.map(({ groupId }) => groupId));
  return { part: 'crashes' as const, claimed: found.claimed, items: found.items.map((item) => ({ ...item, linked: linked.has(item.groupId) })) };
}

/** SU-101. */
export async function submissionsPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const { feedback } = await readableDatabases(ctx, principal, database.projectId);
  return { part: 'submissions' as const, ...proven(requester, (await linkedSubmissions(ctx, feedback, idsOf(requester), SHOWN)).items) };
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
