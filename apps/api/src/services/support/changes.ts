import { and, asc, eq, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { TAG_COLORS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportConversations, supportConversationTags, supportDatabases, supportTags, type SupportConversationRow, type SupportTagRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal, SupportDatabaseAccess } from '../access.js';
import { invalidField } from '../email/databases.js';
import { mayBeAssigned } from './assignments.js';
import { appendActivity, applyCause, databaseNotFound, endSnooze, updateConversation, type Actor } from './timeline.js';
import { changing, conversationActor, filterConversation } from './triage.js';

/** What a member changes in a conversation, alone or in two hundred at once (SU-010 to SU-016, SU-087, SU-088), and what time changes by itself (SU-015, SU-019). */

const c = supportConversations;

export type ConversationPatch = {
  state?: 'open' | 'waiting' | 'solved' | undefined;
  assigneeId?: string | null | undefined;
  priority?: 'normal' | 'urgent' | undefined;
  subject?: string | undefined;
  /** By name. One that does not exist is created as it is used (SU-087). */
  tags?: { add?: string[] | undefined; remove?: string[] | undefined } | undefined;
  snooze?: { until: string } | { untilReply: true } | null | undefined;
};
export type BulkPatch = Pick<ConversationPatch, 'state' | 'assigneeId' | 'tags' | 'snooze'> & { spam?: true | undefined };

// --- Tags (SU-087) ---------------------------------------------------------------------------------

/** What makes two names the same tag. */
export const tagKey = (name: string): string => name.normalize('NFKC').toLowerCase();

/** The tags of these keys there are, held so that a deletion of one waits. */
const heldTags = (tx: Db, databaseId: string, keys: string[]): Promise<SupportTagRow[]> =>
  tx.select().from(supportTags).where(and(eq(supportTags.supportDatabaseId, databaseId), inArray(supportTags.nameKey, keys))).orderBy(asc(supportTags.id)).for('key share');

/** The tags of these names, those that are missing created one transaction at a time, for the count. */
async function tagsNamed(tx: Db, databaseId: string, names: Map<string, string>, max: number): Promise<SupportTagRow[]> {
  const keys = [...names.keys()];
  const there = await heldTags(tx, databaseId, keys);
  if (there.length === keys.length) return there;
  const [database] = await tx.select({ id: supportDatabases.id }).from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update');
  if (!database) throw databaseNotFound();
  const now = await heldTags(tx, databaseId, keys);
  const missing = keys.filter((key) => !now.some(({ nameKey }) => nameKey === key));
  if (missing.length === 0) return now;
  const count = await tx.$count(supportTags, eq(supportTags.supportDatabaseId, databaseId));
  if (count + missing.length > max) throw apiError('support_limit_reached', `This support database holds at most ${max.toLocaleString('en-US')} tags (INLET_SUPPORT_TAGS_MAX).`);
  const made = await tx
    .insert(supportTags)
    .values(missing.map((nameKey, i) => ({ id: newId('supportTag'), supportDatabaseId: databaseId, name: names.get(nameKey)!, nameKey, color: TAG_COLORS[(count + i) % TAG_COLORS.length]! })))
    .returning();
  return [...now, ...made];
}

async function changeTags(tx: Db, conversation: SupportConversationRow, actor: Actor, { add = [], remove = [] }: NonNullable<ConversationPatch['tags']>, max: number): Promise<void> {
  const t = supportConversationTags;
  const names = new Map(add.map((name) => [tagKey(name), name]));
  const wanted = names.size > 0 ? await tagsNamed(tx, conversation.supportDatabaseId, names, max) : [];
  const has = await tx.select({ id: supportTags.id, name: supportTags.name, nameKey: supportTags.nameKey }).from(t).innerJoin(supportTags, eq(supportTags.id, t.tagId)).where(eq(t.conversationId, conversation.id));
  const unwanted = new Set(remove.map(tagKey));
  const removed = has.filter(({ nameKey }) => unwanted.has(nameKey) && !names.has(nameKey));
  const added = wanted.filter(({ id }) => !has.some((one) => one.id === id));
  if (removed.length > 0) await tx.delete(t).where(and(eq(t.conversationId, conversation.id), inArray(t.tagId, removed.map(({ id }) => id))));
  if (added.length > 0) await tx.insert(t).values(added.map(({ id }) => ({ conversationId: conversation.id, tagId: id })));
  const byName = (a: { nameKey: string }, b: { nameKey: string }) => a.nameKey.localeCompare(b.nameKey);
  for (const [kind, tags] of [['tag_removed', removed], ['tag_added', added]] as const) {
    for (const { id, name } of tags.toSorted(byName)) await appendActivity(tx, conversation, actor, kind, { tagId: id, name });
  }
}

// --- A change by a member or a key --------------------------------------------------------------------

/** What is wrong whatever the conversation. */
function requireFuture(ctx: AppContext, { snooze }: ConversationPatch): void {
  if (snooze && 'until' in snooze && Date.parse(snooze.until) <= ctx.now()) throw invalidField('snooze.until', 'Choose a time to come.');
}

async function requireAssignable(tx: Db, { database }: SupportDatabaseAccess, { assigneeId }: ConversationPatch): Promise<void> {
  if (assigneeId && !(await mayBeAssigned(tx, database, assigneeId))) throw invalidField('assigneeId', 'Assign it to a member who may reply here: a Creator or an Admin.');
}

/** One activity for each thing that changes. The state first: assigning a new conversation makes it open, unless it is given another state. */
async function applyPatch(tx: Db, conversation: SupportConversationRow, actor: Actor, patch: ConversationPatch, tagsMax: number): Promise<void> {
  const { state, assigneeId, priority, subject, tags, snooze } = patch;
  if (state) await applyCause(tx, conversation, `set_${state}`, actor);
  if (assigneeId !== undefined && assigneeId !== conversation.assigneeId) {
    const from = conversation.assigneeId;
    await updateConversation(tx, conversation, { assigneeId });
    await appendActivity(tx, conversation, actor, 'assigned', { from, to: assigneeId });
    if (assigneeId !== null) await applyCause(tx, conversation, 'assigned', actor);
  }
  if (priority && priority !== conversation.priority) {
    const from = conversation.priority;
    await updateConversation(tx, conversation, { priority });
    await appendActivity(tx, conversation, actor, 'priority_changed', { from, to: priority });
  }
  if (subject && subject !== conversation.subject) {
    const from = conversation.subject;
    await updateConversation(tx, conversation, { subject });
    await appendActivity(tx, conversation, actor, 'subject_changed', { from, to: subject });
  }
  if (tags) await changeTags(tx, conversation, actor, tags, tagsMax);
  if (snooze === null) await endSnooze(tx, conversation, actor);
  else if (snooze) {
    if (conversation.state === 'solved') throw invalidField('snooze', 'A solved conversation cannot be snoozed. Open it first.');
    const until = 'until' in snooze ? new Date(snooze.until) : null;
    if (conversation.snoozedUntil?.getTime() === until?.getTime() && conversation.snoozedUntilReply === (until === null)) return;
    await updateConversation(tx, conversation, { snoozedUntil: until, snoozedUntilReply: until === null });
    await appendActivity(tx, conversation, actor, 'snoozed', until ? { until: until.toISOString() } : { untilReply: true });
  }
}

export async function changeConversation(ctx: AppContext, access: SupportDatabaseAccess, principal: Principal, conversationId: string, patch: ConversationPatch): Promise<void> {
  requireFuture(ctx, patch);
  await changing(
    ctx,
    access.database.id,
    conversationId,
    (tx, conversation) => applyPatch(tx, conversation, conversationActor(principal), patch, ctx.env.limits.supportTagsMax),
    (tx) => requireAssignable(tx, access, patch),
  );
}

/** SU-088. */
export const BULK_MAX = 200;

/**
 * SU-088: one after the other, each in a transaction of its own, so that nobody waits for more than one of
 * them and they hold one connection. `changed` counts those that are now as asked, also when they were
 * already. What is wrong for all is refused before the first.
 */
export async function changeMany(ctx: AppContext, access: SupportDatabaseAccess, principal: Principal, ids: string[], { spam, ...patch }: BulkPatch): Promise<{ changed: number; refused: { id: string; code: string }[] }> {
  if (ids.length > BULK_MAX) throw invalidField('ids', `Choose at most ${BULK_MAX} conversations.`);
  requireFuture(ctx, patch);
  await requireAssignable(ctx.db, access, patch);
  const actor = conversationActor(principal);
  let changed = 0;
  const refused: { id: string; code: string }[] = [];
  for (const id of new Set(ids)) {
    try {
      await changing(
        ctx,
        access.database.id,
        id,
        async (tx, conversation) => {
          await applyPatch(tx, conversation, actor, patch, ctx.env.limits.supportTagsMax);
          if (spam) await filterConversation(tx, conversation, 'spam', actor);
        },
        (tx) => requireAssignable(tx, access, patch),
      );
      changed += 1;
    } catch (error) {
      // The others were changed, or will be: whoever asked must know which one was not.
      if (!(error instanceof ApiError)) ctx.log.error({ err: error, conversationId: id }, 'a conversation of a selection could not be changed');
      refused.push({ id, code: error instanceof ApiError ? error.code : 'internal_error' });
    }
  }
  return { changed, refused };
}

// --- What time changes ------------------------------------------------------------------------------------

/** ponytail: this many a pass, one after the other; the next pass takes the rest. */
const PASS_BATCH = 500;
const INLET: Actor = { kind: 'inlet' };

/** Each conversation that is `due`, asked again under its lock. One that fails keeps no other back. Returns how many `work` was done on. */
async function eachDue(ctx: AppContext, due: SQL | undefined, order: SQL, what: string, work: (tx: Db, conversation: SupportConversationRow) => Promise<unknown>): Promise<number> {
  const found = await ctx.db.select({ id: c.id, databaseId: c.supportDatabaseId }).from(c).where(due).orderBy(order).limit(PASS_BATCH);
  let done = 0;
  for (const { id, databaseId } of found) {
    try {
      done += await changing(ctx, databaseId, id, async (tx, conversation) => {
        if ((await tx.$count(c, and(eq(c.id, conversation.id), due))) === 0) return 0;
        await work(tx, conversation);
        return 1;
      });
    } catch (error) {
      ctx.log.error({ err: error, conversationId: id }, what);
    }
  }
  return done;
}

/** SU-015: the snoozes whose time has come. A new conversation stays new, and one that waited for the person is the team's again (SU-012). */
export const wakeSnoozed = (ctx: AppContext, now: number = ctx.now()): Promise<number> =>
  eachDue(ctx, and(lte(c.snoozedUntil, new Date(now)), isNull(c.mergedInto)), asc(c.snoozedUntil), 'a snooze could not be ended', async (tx, conversation) => {
    await endSnooze(tx, conversation, INLET, { reason: 'time' });
    await applyCause(tx, conversation, 'snooze_ended', INLET);
  });

/**
 * SU-019: the days run from the last reply that left, or from when a member made it `waiting` after that:
 * they have just decided to wait. A reply on its way is an answer the person cannot have read, and a
 * snooze is a decision to come back.
 */
export const solveSilent = (ctx: AppContext, now: number = ctx.now()): Promise<number> =>
  eachDue(
    ctx,
    and(
      inArray(c.supportDatabaseId, sql`(select id from support_databases where auto_solve_days is not null)`),
      eq(c.state, 'waiting'),
      isNull(c.mergedInto),
      isNull(c.filteredReason),
      isNull(c.snoozedUntil),
      eq(c.snoozedUntilReply, false),
      sql`greatest(${c.lastRepliedAt}, ${c.stateSince}) <= ${new Date(now).toISOString()}::timestamptz - (select d.auto_solve_days * interval '24 hours' from support_databases d where d.id = ${c.supportDatabaseId})`,
      sql`not exists (select 1 from support_entries r where r.conversation_id = ${c.id} and r.kind = 'reply' and r.released_at is null)`,
    ),
    asc(c.lastEntryAt),
    'a conversation without an answer could not be solved',
    (tx, conversation) => applyCause(tx, conversation, 'auto_solved', INLET),
  );
