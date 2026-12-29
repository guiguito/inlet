import { and, eq, sql, type SQLWrapper } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { projectCredentials, supportProposals, users } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal, SupportDatabaseAccess } from '../access.js';
import { actorOf } from '../config-databases.js';
import { answered } from './idempotency.js';
import { announceProposal } from './notices.js';
import { ConversationChanged, plainText, replyView, sendReply, type EntryView, type ReplyInput } from './replies.js';
import { countsSql, lockConversation } from './timeline.js';

/**
 * Proposed replies (SU-152): a key writes, and a member sends under their own name. One to a conversation, a
 * later one in the place of the one before. No client is ever told of one (SU-039).
 */

const q = supportProposals;
const notFound = () => apiError('not_found', 'No reply is proposed in that conversation. It may have been sent or discarded.');

export type ProposalView = {
  markdown: string;
  reason: string | null;
  author: { kind: 'user' | 'key'; id: string; name: string | null };
  /** Which one it is: whoever sends it says so. */
  createdAt: Date;
  /** The person has written since what its author had read. */
  stale: boolean;
};

/** The person has written after the position a proposal was written at. By the index of the positions. */
export const staleSql = (conversationId: SQLWrapper, lastSeen: SQLWrapper) => sql<boolean>`exists (select 1 from support_entries w where w.conversation_id = ${conversationId} and w.kind = 'message' and ${countsSql('w')} and w.position > ${lastSeen})`;

export async function proposalOf(db: Db, conversationId: string): Promise<ProposalView | null> {
  const [row] = await db
    .select({
      markdown: q.markdown,
      reason: q.reason,
      userId: q.userId,
      credentialId: q.credentialId,
      name: sql<string | null>`coalesce(${users.displayName}, ${projectCredentials.label})`,
      createdAt: q.createdAt,
      stale: staleSql(q.conversationId, q.lastSeen),
    })
    .from(q)
    .leftJoin(users, eq(users.id, q.userId))
    .leftJoin(projectCredentials, eq(projectCredentials.id, q.credentialId))
    .where(eq(q.conversationId, conversationId));
  if (!row) return null;
  const { userId, credentialId, name, ...proposal } = row;
  return { ...proposal, author: { kind: userId ? 'user' : 'key', id: (userId ?? credentialId)!, name } };
}

export async function readProposal(db: Db, conversationId: string): Promise<ProposalView> {
  const proposal = await proposalOf(db, conversationId);
  if (!proposal) throw notFound();
  return proposal;
}

/**
 * A position past the end counts as the end, or the proposal would never be marked. One of a conversation that was
 * merged since is of another numbering: its author has read nothing of what is there now.
 */
export async function propose(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, input: { markdown: string; reason?: string | null | undefined; lastSeen: number }): Promise<ProposalView> {
  plainText({ markdown: input.markdown, attachmentIds: [] });
  return ctx.db.transaction(async (tx) => {
    const conversation = await lockConversation(tx, database.id, conversationId);
    const lastSeen = conversation.id === conversationId ? Math.min(input.lastSeen, conversation.lastPosition) : 0;
    const values = { markdown: input.markdown, reason: input.reason || null, ...actorOf(principal), lastSeen, createdAt: new Date() };
    await tx.insert(q).values({ conversationId: conversation.id, ...values }).onConflictDoUpdate({ target: q.conversationId, set: values });
    await announceProposal(tx, conversation);
    return readProposal(tx, conversation.id);
  });
}

export async function discardProposal(ctx: AppContext, { database }: SupportDatabaseAccess, conversationId: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const { id } = await lockConversation(tx, database.id, conversationId);
    if ((await tx.delete(q).where(eq(q.conversationId, id)).returning({ id: q.conversationId })).length === 0) throw notFound();
  });
}

/**
 * By a member, under their name: a reply as any other, and the timeline says which key prepared it. It leaves
 * the conversation in the same transaction, so that of two members one sends it.
 *
 * `createdAt` is of the proposal they read. A key may replace it at any moment, and what nobody read must not
 * leave under a member's name: another one there by now is refused, as anything written since is.
 */
export async function sendProposal(ctx: AppContext, access: SupportDatabaseAccess, userId: string, conversationId: string, input: Pick<ReplyInput, 'then' | 'lastSeen' | 'assign'> & { markdown?: string | undefined; createdAt: Date }, idempotencyKey: string | null = null): Promise<EntryView> {
  const { createdAt, then, lastSeen, assign } = input;
  const request = { proposal: conversationId, by: userId, then, lastSeen, assign, markdown: input.markdown ?? null, createdAt: createdAt.toISOString() };
  const [proposal] = await ctx.db.select().from(q).where(eq(q.conversationId, conversationId));
  // Read after the proposal, which goes in the same commit: one that is gone because this key has sent it is found here.
  const before = idempotencyKey === null ? null : await answered(ctx.db, access.database, idempotencyKey, request);
  if (before) return replyView(ctx.db, before.entryId);
  if (!proposal) throw notFound();
  const reply = { markdown: input.markdown ?? proposal.markdown, attachmentIds: [], then, lastSeen, assign };
  return sendReply(ctx, access, { kind: 'user', userId, email: '' }, conversationId, reply, {
    idempotencyKey,
    request,
    preparedBy: proposal.credentialId ?? undefined,
    take: async (tx, { id }) => {
      const taken = await tx.delete(q).where(and(eq(q.conversationId, id), eq(q.createdAt, createdAt))).returning({ id: q.conversationId });
      if (taken.length === 0) throw new ConversationChanged({ conversationId: id, before: null, entries: [] }, 'This proposal was replaced since you read it. Read the new one, then send it.');
    },
  });
}
