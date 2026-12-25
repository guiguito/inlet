import { and, asc, eq, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { crashDatabases, crashGroups, crashReleases, supportCrashLinks } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { listAccessibleCrashDatabaseIds, listAccessibleSupportDatabaseIds, requireCrashDatabase, type Principal, type SupportDatabaseAccess } from '../access.js';
import { actorOf } from '../config-databases.js';
import { invalidField } from '../email/databases.js';
import { groupTitle } from '../identity-links.js';
import { appendActivity, endSnooze } from './timeline.js';
import { changing, conversationActor } from './triage.js';

/**
 * The crash groups a conversation is linked to (SU-072). Support keeps their IDs alone: what a group says is read when it is
 * shown, by the rights of the reader, so that a deletion or a right that was taken back in Crash Reports holds here.
 * The activities name the group alone: whoever reads the conversation reads them, and may not know of its crash database.
 */

const l = supportCrashLinks;
const g = crashGroups;

/** SU-072. A merge may leave more (SU-017). */
const CRASH_LINKS_MAX = 10;

export type CrashLinkView = { groupId: string; linkedAt: Date } & (
  | { readable: true; crashDatabaseId: string; crashDatabaseName: string; title: string; state: 'open' | 'resolved' | 'ignored'; resolvedIn: string | null }
  | { readable: false; deleted: boolean }
);

/** One answer whatever is wrong, or whoever links would learn which crash databases and groups exist. */
const groupNotFound = () => apiError('crash_group_not_found', 'No crash group that you can read in this project has that ID.');

export const notAwaitable = () => invalidField('snooze.crashGroupId', 'This is not a crash group that the conversation is linked to and that you can read.');

async function requireReadableGroup(ctx: AppContext, principal: Principal, projectId: string, crashDatabaseId: string, groupId: string): Promise<void> {
  const { database } = await requireCrashDatabase(ctx.db, principal, crashDatabaseId, 'viewer').catch((error: unknown) => {
    throw error instanceof ApiError ? groupNotFound() : error;
  });
  // A member may read another project too.
  if (database.projectId !== projectId || (await ctx.db.$count(g, and(eq(g.id, groupId), eq(g.crashDatabaseId, crashDatabaseId)))) === 0) throw groupNotFound();
}

/** Answers whether it is new: linked already, nothing is written. */
export async function linkCrashGroup(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, { crashDatabaseId, groupId }: { crashDatabaseId: string; groupId: string }): Promise<boolean> {
  // Before the lock, which the person's own messages wait for. A group deleted since is a link to a deleted group.
  await requireReadableGroup(ctx, principal, database.projectId, crashDatabaseId, groupId);
  return changing(ctx, database.id, conversationId, async (tx, conversation) => {
    const linked = await tx.select({ groupId: l.crashGroupId }).from(l).where(eq(l.conversationId, conversation.id));
    if (linked.some((one) => one.groupId === groupId)) return false;
    if (linked.length >= CRASH_LINKS_MAX) throw invalidField('groupId', `A conversation is linked to at most ${CRASH_LINKS_MAX} crash groups. Remove one first.`);
    await tx.insert(l).values({ conversationId: conversation.id, supportDatabaseId: database.id, crashDatabaseId, crashGroupId: groupId, linkedBy: actorOf(principal).userId });
    await appendActivity(tx, conversation, conversationActor(principal), 'crash_linked', { groupId });
    return true;
  });
}

/** Whether or not the group can be read, or is still there: the link is the conversation's. */
export async function unlinkCrashGroup(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, groupId: string): Promise<void> {
  await changing(ctx, database.id, conversationId, async (tx, conversation) => {
    const [gone] = await tx.delete(l).where(and(eq(l.conversationId, conversation.id), eq(l.crashGroupId, groupId))).returning({ groupId: l.crashGroupId });
    if (!gone) throw apiError('crash_group_not_found', 'This conversation is not linked to that crash group.');
    const actor = conversationActor(principal);
    await appendActivity(tx, conversation, actor, 'crash_unlinked', { groupId });
    if (conversation.snoozedGroup === groupId) await endSnooze(tx, conversation, actor);
  });
}

/**
 * SU-015: whether a conversation may wait for this group, whichever it is: asked before any lock, and once for a selection.
 * Whoever cannot read it is told what they would be of a group that is not linked, or a refusal would say what state it is in.
 */
export async function requireAwaitable(ctx: AppContext, principal: Principal, groupId: string): Promise<void> {
  const [group] = await ctx.db.select({ crashDatabaseId: g.crashDatabaseId, state: g.state }).from(g).where(eq(g.id, groupId));
  if (!group || !(await listAccessibleCrashDatabaseIds(ctx.db, principal)).includes(group.crashDatabaseId)) throw notAwaitable();
  // One that is resolved after this look is found by the next pass (`wakeForCrashGroups`).
  if (group.state !== 'open') throw invalidField('snooze.crashGroupId', 'That crash group is not open: there is nothing to wait for.');
}

/** Under the conversation's lock. A new wait begins, or one begins again: a regression from before it is no news. False when it is not linked to the group. */
export async function startWait(tx: Db, conversationId: string, groupId: string): Promise<boolean> {
  const { rowCount } = await tx.update(l).set({ wokenAt: null }).where(and(eq(l.conversationId, conversationId), eq(l.crashGroupId, groupId)));
  return Boolean(rowCount);
}

/** In the order they were linked. `conversationId` is that of `findConversation`, and the caller has checked that they may read it. */
export async function linksOf(ctx: AppContext, principal: Principal, conversationId: string): Promise<CrashLinkView[]> {
  const rows = await ctx.db
    .select({ groupId: l.crashGroupId, linkedAt: l.createdAt, group: g, database: { id: crashDatabases.id, name: crashDatabases.name }, resolvedIn: crashReleases.version })
    .from(l)
    .leftJoin(g, eq(g.id, l.crashGroupId))
    .leftJoin(crashDatabases, eq(crashDatabases.id, l.crashDatabaseId))
    .leftJoin(crashReleases, eq(crashReleases.id, g.resolvedInReleaseId))
    .where(eq(l.conversationId, conversationId))
    .orderBy(asc(l.createdAt), asc(l.crashGroupId));
  if (rows.length === 0) return [];
  const readable = new Set(await listAccessibleCrashDatabaseIds(ctx.db, principal));
  return rows.map(({ groupId, linkedAt, group, database, resolvedIn }) => {
    // With its database gone, nobody's right to it can be asked, and everybody is told.
    if (!database) return { groupId, linkedAt, readable: false, deleted: true };
    // Who cannot read it is not told what became of the group either.
    if (!group || !readable.has(database.id)) return { groupId, linkedAt, readable: false, deleted: readable.has(database.id) };
    return { groupId, linkedAt, readable: true, crashDatabaseId: database.id, crashDatabaseName: database.name, title: groupTitle(group), state: group.state, resolvedIn };
  });
}

type GroupCounts = { supportDatabaseId: string; name: string; linked: number; waiting: number }[];

const COUNT_MS = 1_000;
/** For the whole server: however many crash pages are open while support hangs, it holds two connections, and reports have the rest. */
const COUNTS_AT_ONCE = 2;
let counting = 0;
const queue: (() => void)[] = [];

/** A place among the two, waited for without a connection. Whoever `over` ends leaves the queue. */
async function takePlace(over: AbortSignal): Promise<void> {
  over.throwIfAborted();
  if (counting < COUNTS_AT_ONCE) {
    counting += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const enter = () => {
      over.removeEventListener('abort', leave);
      resolve();
    };
    const leave = () => {
      queue.splice(queue.indexOf(enter), 1);
      reject(over.reason as Error);
    };
    queue.push(enter);
    over.addEventListener('abort', leave, { once: true });
  });
}
/** To the next in the queue, or free. */
function leavePlace(): void {
  const next = queue.shift();
  if (next) next();
  else counting -= 1;
}

/**
 * CR-122: how many conversations are linked to a group and how many wait for it, in each support database that the principal can
 * read and that has one. Those in Filtered enter no figure (SU-063). The caller has checked that they may read the group.
 *
 * It is on the crash page, which support neither slows nor fails: it has a second for the rights, the wait for its turn and for a
 * connection, and the count. Past that, or whatever goes wrong, the answer is null: "not known", and never an empty list. For
 * who can read no support database nothing is counted.
 */
export async function supportOf(ctx: AppContext, principal: Principal, groupId: string): Promise<GroupCounts | null> {
  const over = AbortSignal.timeout(COUNT_MS);
  const late = new Promise<never>((_, reject) => over.addEventListener('abort', () => reject(over.reason as Error)));
  try {
    return await Promise.race([countsOf(ctx, principal, groupId, over), late]);
  } catch (error) {
    ctx.log.warn({ err: error, groupId }, 'the conversations of a crash group were not counted');
    return null;
  }
}

async function countsOf(ctx: AppContext, principal: Principal, groupId: string, over: AbortSignal): Promise<GroupCounts> {
  const readable = await listAccessibleSupportDatabaseIds(ctx.db, principal);
  if (readable.length === 0) return [];
  await takePlace(over);
  try {
    return await ctx.db.transaction(async (tx) => {
      // The connection came too late, and nobody waits for the answer.
      over.throwIfAborted();
      // The answer does not wait for a count that hangs, and PostgreSQL ends it, or it would keep its connection.
      await tx.execute(sql`select set_config('statement_timeout', ${String(COUNT_MS)}, true)`);
      // As in `linkedTo` of the inbox: each conversation by its ID, and no link of a database they cannot read.
      const { rows } = await tx.execute<GroupCounts[number]>(sql`
        with k as materialized (select conversation_id, support_database_id from support_crash_links where crash_group_id = ${groupId} and support_database_id = any(${sql.param(readable)}::text[]))
        select d.id as "supportDatabaseId", d.name, count(*)::int as linked, (count(*) filter (where o.snoozed_group = ${groupId}))::int as waiting
          from k join support_databases d on d.id = k.support_database_id
         cross join lateral (select snoozed_group, filtered_reason from support_conversations w where w.id = k.conversation_id limit 1) o
         where o.filtered_reason is null group by d.id order by d.name, d.id`);
      return rows;
    });
  } finally {
    leavePlace();
  }
}
