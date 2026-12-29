import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { domainToAscii } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { isAnyOf } from '../../db/any.js';
import type { Db } from '../../db/index.js';
import { supportBlocks, supportConversations, supportDatabases, supportDevices, supportParticipants, type SupportBlockRow, type SupportConversationRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal, SupportDatabaseAccess } from '../access.js';
import { actorOf } from '../config-databases.js';
import { invalidField } from '../email/databases.js';
import { readAddress } from '../email/suppressions.js';
import { recordSupportActivity } from './activity.js';
import { purgeMail } from './files.js';
import { emailsOf, forgetEmails, holdEmailDatabases } from './forgotten-mail.js';
import { forgetConversations } from './idempotency.js';
import { PUBLIC_MAILBOX_DOMAINS } from './inbound-rules.js';
import { forgetDatabaseAnswers, forgetOwnerAnswers, personSees, type Owner } from './live.js';
import { leaveMeasures } from './measures.js';
import { blockValues, deviceOwner, isErasedBlock, userOwner } from './proof.js';
import { appendActivity, applyCause, databaseNotFound, inDatabase, lockConversation, lockForDeletion, requireRoom, shareDatabase, updateConversation, type Actor } from './timeline.js';
import { forgetDeliveries, standingsOf, tellChanges } from './webhook-events.js';

/** What the team decides about conversations and people: blocks, Filtered (SU-041, SU-063, SU-064), and deletion. What it changes in one is in changes.ts, and merging in merge.ts. */

const c = supportConversations;
const b = supportBlocks;

export const conversationActor = (principal: Principal): Actor => (principal.kind === 'user' ? { kind: 'user', id: principal.userId } : { kind: 'key', id: principal.credential.id });

// --- Blocks (SU-064) -----------------------------------------------------------------------------

/** As a condition of a query, with the `blockValues` of the owner: a device with its secret or a proven user ID, never a claimed one. */
export const blockedSql = (owner: Owner, values: string[]) => sql<boolean>`exists (select 1 from support_blocks where support_database_id = ${owner.databaseId} and kind = ${owner.kind} and value = any(${sql.param(values)}::text[]))`;

/** Asked when they write, and not when they read: they keep what they have. */
export async function isBlocked(tx: Db, owner: Owner): Promise<boolean> {
  const { rows } = await tx.execute<{ blocked: boolean }>(sql`select ${blockedSql(owner, await blockValues(tx, owner.databaseId, owner.id))} as blocked`);
  return rows[0]!.blocked;
}

export async function refuseBlocked(tx: Db, owner: Owner): Promise<void> {
  if (await isBlocked(tx, owner)) throw apiError('support_blocked', 'You can no longer write here. What you have stays readable.');
}

const isOfClient = (kind: SupportBlockRow['kind']): boolean => kind === 'device' || kind === 'user';
const ownerOfBlock = ({ supportDatabaseId, kind, value }: Pick<SupportBlockRow, 'supportDatabaseId' | 'kind' | 'value'>) => (kind === 'device' ? deviceOwner : userOwner)(supportDatabaseId, value);

export const listBlocks = (db: Db, databaseId: string): Promise<SupportBlockRow[]> => db.select().from(b).where(eq(b.supportDatabaseId, databaseId)).orderBy(desc(b.createdAt), desc(b.id));

export type BlockInput = { kind: SupportBlockRow['kind']; value: string; note?: string | null | undefined };

/** SU-064: as the address of a message is compared. The domain of a mailbox provider is everybody's. */
function mailBlockValue(kind: 'address' | 'domain', value: string): string {
  if (kind === 'address') return readAddress(value).key;
  const domain = domainToAscii(value.trim().replace(/^@/, ''));
  if (domain === null) throw invalidField('value', 'Give a domain such as example.com.');
  if (PUBLIC_MAILBOX_DOMAINS.has(domain)) throw apiError('block_invalid', `Anybody may have a mailbox at ${domain}. Block the address, and not the domain.`, [{ path: 'value', code: 'block_invalid', message: 'Block the address of the person.' }]);
  return domain;
}

/**
 * A device that signed in since is blocked as the user it became, as `claimDevice` does with a block that
 * was there before: its row is locked first, so one of the two always sees the other. Blocking again
 * changes nothing and answers the block there is.
 */
export async function blockSender(ctx: AppContext, databaseId: string, principal: Principal, input: BlockInput): Promise<SupportBlockRow> {
  const max = ctx.env.limits.supportBlocksMax;
  let { kind, value } = input;
  if (kind === 'address' || kind === 'domain') value = mailBlockValue(kind, value);
  try {
    return await ctx.db.transaction(async (tx) => {
      await shareDatabase(tx, databaseId);
      if (kind === 'device') {
        const d = supportDevices;
        const [device] = await tx.select().from(d).where(and(eq(d.id, value), eq(d.supportDatabaseId, databaseId))).for('share');
        if (device?.claimedAt && device.userId !== null) [kind, value] = ['user', device.userId];
        else if (!device || device.claimedAt) throw invalidField('value', 'No device of this support database has that ID, or no longer.');
      }
      // One at a time, for the count. After the device, as an opening takes them.
      await tx.select({ id: supportDatabases.id }).from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update');
      const values = await blockValues(tx, databaseId, value);
      const find = async () => (await tx.select().from(b).where(and(eq(b.supportDatabaseId, databaseId), eq(b.kind, kind), inArray(b.value, values))))[0];
      const there = await find();
      if (there) return there;
      if ((await tx.$count(b, eq(b.supportDatabaseId, databaseId))) >= max) {
        throw apiError('support_limit_reached', `This support database holds ${max.toLocaleString('en-US')} blocks, the most this deployment allows (INLET_SUPPORT_BLOCKS_MAX).`);
      }
      const actor = actorOf(principal);
      const [block] = await tx
        .insert(b)
        .values({ id: newId('supportBlock'), supportDatabaseId: databaseId, kind, value, note: input.note || null, actorUserId: actor.userId, actorCredentialId: actor.credentialId })
        .onConflictDoNothing()
        .returning();
      if (!block) {
        // Their blocked device signed in meanwhile, and `claimDevice` was first.
        const moved = await find();
        if (moved) return moved;
        throw apiError('not_found', 'That block was lifted at this moment. Try again.');
      }
      // Who is blocked is in the block, and not in the log, which outlives it (SU-134, SU-142).
      await recordSupportActivity(tx, { databaseId, kind: 'sender_blocked', principal, subjectId: block.id, details: { kind } });
      return block;
    });
  } finally {
    // An address or a domain is of mail alone: no application is told of it.
    if (isOfClient(kind)) forgetOwnerAnswers(ownerOfBlock({ supportDatabaseId: databaseId, kind, value }));
  }
}

export async function unblock(ctx: AppContext, databaseId: string, principal: Principal, id: string): Promise<void> {
  let lifted: SupportBlockRow | undefined;
  try {
    await inDatabase(ctx, databaseId, async (tx) => {
      const [block] = await tx.delete(b).where(and(eq(b.id, id), eq(b.supportDatabaseId, databaseId))).returning();
      if (!block) throw apiError('not_found', 'That block does not exist, or was lifted.');
      lifted = block;
      await recordSupportActivity(tx, { databaseId, kind: 'sender_unblocked', principal, subjectId: id, details: { kind: block.kind } });
    });
  } finally {
    // Whose an erased one was is not known any more.
    if (lifted && isOfClient(lifted.kind)) isErasedBlock(lifted.value) ? forgetDatabaseAnswers(databaseId) : forgetOwnerAnswers(ownerOfBlock(lifted));
  }
}

// --- Filtered (SU-063) -----------------------------------------------------------------------------

/**
 * `held` is set where the conversation opens; what follows `spam` is of mail, which is filtered and not refused (inbound.ts): `too_many` from
 * one address, `too_much_mail` for the database, `lost` before Inlet had it, `conversation_full` and `database_full` for want of room.
 */
export type FilteredReason = 'held' | 'spam' | 'blocked' | 'automatic' | 'too_many' | 'too_much_mail' | 'lost' | 'conversation_full' | 'database_full';

/** Under the conversation's lock. The person is told nothing, and sees no difference. The 30 days run from the first reason. */
export async function filterConversation(tx: Db, conversation: SupportConversationRow, reason: FilteredReason, actor: Actor): Promise<void> {
  if (conversation.filteredReason === reason) return;
  await updateConversation(tx, conversation, { filteredReason: reason, filteredAt: conversation.filteredAt ?? new Date() });
  await appendActivity(tx, conversation, actor, 'filtered', { reason });
}

export const markSpam = (ctx: AppContext, databaseId: string, principal: Principal, conversationId: string): Promise<SupportConversationRow> =>
  ctx.db.transaction(async (tx) => {
    const conversation = await lockConversation(tx, databaseId, conversationId);
    await filterConversation(tx, conversation, 'spam', conversationActor(principal));
    return conversation;
  });

/** Whoever can read the conversations `ids` in the application. */
export async function readersOf(tx: Db, databaseId: string, ids: string[]): Promise<Owner[]> {
  const p = supportParticipants;
  const rows = await tx.select().from(p).where(and(isAnyOf(p.conversationId, ids), eq(p.isRequester, true)));
  return rows.flatMap(({ deviceId, userId, userIdVerified }) => [...(deviceId ? [deviceOwner(databaseId, deviceId)] : []), ...(userId && userIdVerified ? [userOwner(databaseId, userId)] : [])]);
}

/** One transaction under the conversation's lock, after which the webhooks are told what it changed (SU-133), and the person's remembered answers are forgotten. `first` is what must be held before it. */
export async function changing<T>(ctx: AppContext, databaseId: string, conversationId: string, work: (tx: Db, conversation: SupportConversationRow) => Promise<T>, first?: (tx: Db) => Promise<void>): Promise<T> {
  let id: string | null = null;
  try {
    return await ctx.db.transaction(async (tx) => {
      if (first) {
        await shareDatabase(tx, databaseId);
        await first(tx);
      }
      const conversation = await lockConversation(tx, databaseId, conversationId);
      id = conversation.id;
      const before = await standingsOf(tx, databaseId, [id]);
      const done = await work(tx, conversation);
      await tellChanges(tx, databaseId, before);
      return done;
    });
  } finally {
    // Asked after the commit: a device that was claimed while this was under way is its user by then.
    if (id !== null) personSees(await readersOf(ctx.db, databaseId, [id]), id);
  }
}

/** SU-012: brought back, it is `new`. It counts toward SU-005 again, so there must be room. One that is not filtered stays as it is. */
export async function restoreConversation(ctx: AppContext, databaseId: string, principal: Principal, conversationId: string): Promise<SupportConversationRow> {
  const owners: Owner[] = [];
  let id = conversationId;
  try {
    return await ctx.db.transaction(async (tx) => {
      const conversation = await lockConversation(tx, databaseId, conversationId);
      const reason = conversation.filteredReason;
      if (!reason) return conversation;
      id = conversation.id;
      owners.push(...(await readersOf(tx, databaseId, [id])));
      const limit = ctx.env.limits.supportConversationsMax;
      const [database] = await tx.select({ nextNumber: supportDatabases.nextNumber }).from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update');
      if (!database) throw databaseNotFound();
      if (database.nextNumber - 1 > limit) await requireRoom(tx, databaseId, limit);
      const actor = conversationActor(principal);
      const before = await standingsOf(tx, databaseId, [id]);
      await updateConversation(tx, conversation, { filteredReason: null, filteredAt: null });
      await appendActivity(tx, conversation, actor, 'restored', { reason });
      await applyCause(tx, conversation, 'restored', actor);
      await tellChanges(tx, databaseId, before);
      return conversation;
    });
  } finally {
    personSees(owners, id);
  }
}

// --- Deletion --------------------------------------------------------------------------------------

/**
 * SU-018: a whole conversation, with those merged into it, their entries and files, in a transaction of
 * its own. The one way to delete one: `lockForDeletion` says in what order, and the files are queued
 * before the rows that name them go (FD-005).
 *
 * `first` runs under the locks: it looks again at what made the caller choose this one, answers false to
 * leave it, and writes what must stand with the deletion. False too when it is gone or was merged.
 */
export async function deleteWhole(
  ctx: AppContext,
  databaseId: string,
  conversationId: string,
  first: (tx: Db, conversation: SupportConversationRow) => Promise<boolean> = async () => true,
): Promise<boolean> {
  let deleted: Deleted | null = null;
  try {
    return await ctx.db.transaction(async (tx) => {
      deleted = await deleteWholeIn(tx, databaseId, conversationId, first);
      return deleted !== null;
    });
  } finally {
    personSees((deleted as Deleted | null)?.owners ?? [], conversationId);
  }
}

/** Who could read it, and the files it had, which are queued already, as its HTML and originals are. */
type Deleted = { owners: Owner[]; storageKeys: string[] };

/**
 * The same in a transaction the caller has, and null for false. The caller tells the owners once it has committed. Of one conversation: after it the
 * transaction holds messages and counters, which come after every conversation. An erasure, which takes many, does the same in steps (erasure.ts).
 */
async function deleteWholeIn(tx: Db, databaseId: string, conversationId: string, first: (tx: Db, conversation: SupportConversationRow) => Promise<boolean> = async () => true): Promise<Deleted | null> {
  const locked = await lockForDeletion(tx, databaseId, conversationId);
  if (!locked || !(await first(tx, locked.conversation))) return null;
  await holdEmailDatabases(tx, databaseId);
  const deleted = await purgeWhole(tx, databaseId, locked.ids);
  await forgetEmails(tx, await emailsOf(tx, locked.ids), 'conversation_deleted');
  await dropWhole(tx, locked.ids);
  return deleted;
}

/** Of conversations that are held, with those merged into them: what the reports keep of them, which leads to nobody (SU-123), and their files, HTML and originals. The messages sent for them come after, whose locks are the last, and then the rows (`dropWhole`). */
export async function purgeWhole(tx: Db, databaseId: string, ids: string[]): Promise<Deleted> {
  const isIn = sql`conversation_id = any(${sql.param(ids)}::text[])`;
  const owners = await readersOf(tx, databaseId, ids);
  await leaveMeasures(tx, ids);
  const { rows } = await tx.execute<{ storage_key: string }>(sql`
    insert into storage_purge_queue (storage_key)
    select a.storage_key from support_attachments a join support_entries e on e.id = a.entry_id where e.${isIn} returning storage_key`);
  await purgeMail(tx, sql`select id from support_entries where ${isIn}`, databaseId, isIn);
  return { owners, storageKeys: rows.map((row) => row.storage_key) };
}

export async function dropWhole(tx: Db, ids: string[]): Promise<void> {
  await forgetConversations(tx, ids);
  await forgetDeliveries(tx, ids);
  await tx.delete(c).where(isAnyOf(c.id, ids));
}

/** SU-018: by an Admin, who repeats its number. One that was merged is deleted with the conversation it is in now, and not by its own ID. */
export async function deleteConversation(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, confirmNumber: string): Promise<void> {
  const gone = await deleteWhole(ctx, database.id, conversationId, async (tx, { number }) => {
    if (confirmNumber.trim() !== String(number)) throw apiError('confirmation_mismatch', 'Repeat the number of the conversation as `confirm` to delete it.');
    // Of the log, which outlives it: by its number, and nobody named (SU-134, SU-142).
    await recordSupportActivity(tx, { databaseId: database.id, kind: 'conversation_deleted', principal, details: { number } });
    return true;
  });
  if (!gone) throw apiError('conversation_not_found', 'That conversation does not exist, or was merged into another.');
}

/**
 * SU-041: past the most a database holds, the oldest held conversation is deleted and counted. After the
 * one that was just held is stored, and never at its expense: a failure is logged, and the next one tries again.
 *
 * ponytail: two at most each time, so that nobody waits for a backlog; it shrinks by one with each that is held.
 */
export async function trimHeld(ctx: AppContext, databaseId: string): Promise<void> {
  const held = and(eq(c.supportDatabaseId, databaseId), eq(c.filteredReason, 'held'), isNull(c.mergedInto));
  const excess = async (db: Db) => (await db.$count(c, held)) - ctx.env.limits.supportHeldMax;
  try {
    const over = await excess(ctx.db);
    if (over <= 0) return;
    const oldest = await ctx.db.select({ id: c.id }).from(c).where(held).orderBy(asc(c.filteredAt), asc(c.id)).limit(Math.min(over, 2));
    for (const { id } of oldest) {
      await deleteWhole(ctx, databaseId, id, async (tx, { filteredReason }) => {
        if (filteredReason !== 'held' || (await excess(tx)) <= 0) return false;
        await tx.update(supportDatabases).set({ heldDeleted: sql`${supportDatabases.heldDeleted} + 1` }).where(eq(supportDatabases.id, databaseId));
        return true;
      });
    }
  } catch (error) {
    ctx.log.error({ err: error }, 'the oldest held conversations could not be deleted');
  }
}

const FILTERED_MS = 30 * 86_400_000;
const FILTERED_BATCH = 1_000;

/** SU-063: what nobody brought back in 30 days. Returns how many went. ponytail: a thousand a run. */
export async function deleteFiltered(ctx: AppContext, now: Date): Promise<number> {
  const before = new Date(now.getTime() - FILTERED_MS);
  const due = await ctx.db
    .select({ id: c.id, databaseId: c.supportDatabaseId })
    .from(c)
    .where(and(sql`${c.filteredReason} is not null`, sql`${c.filteredAt} < ${before.toISOString()}`, isNull(c.mergedInto)))
    .orderBy(asc(c.filteredAt))
    .limit(FILTERED_BATCH);
  let gone = 0;
  for (const { id, databaseId } of due) {
    try {
      // It may have been brought back since.
      if (await deleteWhole(ctx, databaseId, id, async (_tx, { filteredAt }) => filteredAt !== null && filteredAt < before)) gone += 1;
    } catch (error) {
      // One that cannot be deleted, or whose database is being, keeps nothing else here.
      ctx.log.error({ err: error, conversationId: id }, 'a filtered conversation could not be deleted');
    }
  }
  return gone;
}
