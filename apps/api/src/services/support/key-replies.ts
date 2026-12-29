import { and, eq, gt, lte, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportDatabases, supportEntries, supportKeyReplies, type SupportConversationRow, type SupportDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal, SupportDatabaseAccess } from '../access.js';
import { countsSql } from './timeline.js';

/**
 * SU-151: whether a key may write to a person. What an agent reads here was written by strangers, some of
 * whom write instructions to it, so by default it proposes and a member sends. Whatever a person would read
 * asks here first: a reply, an opening, a subject.
 */

const HOUR_MS = 3_600_000;
const PER_HOUR = 100;

const disabled = (what: string) => apiError('key_replies_disabled', `An API key cannot ${what} here. Propose the reply with propose_reply, and a member sends it.`);
const limited = (message: string) => apiError('key_reply_limit', `${message} Propose the reply with propose_reply, and a member sends it.`);

/** Before anything else is looked at, by the setting read with the access of this request. A member passes. */
export function refuseKey({ keyReplies }: Pick<SupportDatabaseRow, 'keyReplies'>, principal: Principal, what = 'reply to people'): void {
  if (principal.kind === 'credential' && !keyReplies) throw disabled(what);
}

/** The same under the conversation's lock: they may have been turned off since. The database's row stays locked until the commit. */
export async function requireKeyReplies(tx: Db, databaseId: string, what = 'reply to people'): Promise<void> {
  const [row] = await tx.select({ keyReplies: supportDatabases.keyReplies }).from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update');
  if (!row?.keyReplies) throw disabled(what);
}

/**
 * Under the conversation's lock, before the reply is written and `countKeyReply` counts it. The database's row is
 * locked by then, so that two replies in two conversations are counted one after the other.
 *
 * Whichever the key: neither limit is of one key, or a second one would be a way around it. A conversation
 * without an entry is being opened (SU-073), and only the hour counts.
 */
export async function assertKeyMayReply(ctx: AppContext, tx: Db, { database }: Pick<SupportDatabaseAccess, 'database'>, conversation: SupportConversationRow): Promise<void> {
  await requireKeyReplies(tx, database.id);
  if (conversation.lastPosition > 0) {
    const e = supportEntries;
    // SU-151: what the person wrote themselves. By email, when their provider says that it was them: nothing that a stranger, a robot or a forger sends.
    const theirs = sql`${countsSql('support_entries')} and ${e.verdict} is distinct from 'not_verified' and exists (select 1 from support_participants p where p.id = ${e.participantId} and p.added_at is null)`;
    // One a key added in their name does not count, on their behalf (SU-074) or through a client route, or an agent could answer itself.
    const lastKeyReply = sql`(select coalesce(max(r.position), 0) from support_entries r where r.conversation_id = ${conversation.id} and r.kind = 'reply' and r.credential_id is not null)`;
    const since = await tx.$count(e, and(eq(e.conversationId, conversation.id), eq(e.kind, 'message'), sql`${e.preparedByCredentialId} is null`, theirs, gt(e.position, lastKeyReply)));
    if (since === 0) throw limited('An API key replies once after each message the person wrote themselves, and they have written none since the last.');
  }

  const k = supportKeyReplies;
  await tx.delete(k).where(and(eq(k.supportDatabaseId, database.id), lte(k.createdAt, new Date(ctx.now() - HOUR_MS))));
  if ((await tx.$count(k, eq(k.supportDatabaseId, database.id))) >= PER_HOUR) throw limited(`API keys have sent ${PER_HOUR} replies here in the last hour, the most they may.`);
}

export const countKeyReply = (ctx: AppContext, tx: Db, databaseId: string, entryId: string) => tx.insert(supportKeyReplies).values({ entryId, supportDatabaseId: databaseId, createdAt: new Date(ctx.now()) });
/** It was not sent after all. */
export const uncountKeyReply = (tx: Db, entryId: string) => tx.delete(supportKeyReplies).where(eq(supportKeyReplies.entryId, entryId));

/** Asked when a reply leaves. The setting stays as it is until the commit: nothing leaves after the answer that turned it off. */
export async function keysMayReply(tx: Db, databaseId: string): Promise<boolean> {
  const [row] = await tx.select({ keyReplies: supportDatabases.keyReplies }).from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('share');
  return row?.keyReplies ?? false;
}
