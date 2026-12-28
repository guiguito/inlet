import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { canonicalLocale, newId, sanitizeText } from '@inlet/shared';
import { savedReplyGaps, SUPPORT_LIMITS, TAG_COLORS, unreadableFallbacks, type TagColor } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportConversationTags, supportDatabases, supportMembers, supportSavedReplies, supportTags, type SupportDatabaseRow, type SupportSavedReplyRow, type SupportTagRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { invalidField } from '../email/databases.js';
import { recordSupportActivity } from './activity.js';
import { oneLine } from './client.js';
import { COUNTED_LIVE, rememberCount } from './live.js';
import { inDatabase, shareDatabase } from './timeline.js';

/**
 * What a team prepares for its answers: tags (SU-087), saved replies (SU-086) and the names people are
 * shown (SU-083). The caller has checked the role. Clients see the names, copied into replies, and nothing else.
 *
 * Locks: the database's row first, for the counts, then tags, then saved replies. A deletion shares that row
 * first (`shareDatabase`): its activity asks for it at the end, while a deletion of the database would hold it
 * and wait for the tag. Whoever renames a tag shares it alone.
 */

/** One creation at a time, for the count. */
async function lockDatabase(tx: Db, databaseId: string): Promise<void> {
  await shareDatabase(tx, databaseId);
  await tx.select({ id: supportDatabases.id }).from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update');
}

/** Something of this database that another has already, which its unique index found. */
const isTaken = (error: unknown) => ((error as { cause?: { code?: unknown } }).cause?.code ?? (error as { code?: unknown }).code) === '23505';

// --- Tags (SU-087) ---------------------------------------------------------------------------------

const g = supportTags;
const t = supportConversationTags;

/** What makes two names the same tag. */
export const tagKey = (name: string): string => name.normalize('NFKC').toLowerCase();
const tagTaken = (name: string) => apiError('name_conflict', `There is a tag named ${name} already, whatever its case.`, [{ path: 'name', code: 'name_conflict', message: 'Choose another name.' }]);
const tagNotFound = () => apiError('not_found', 'That tag does not exist, or was deleted.');

/** The tags of these keys there are, held so that a deletion of one waits. */
const heldTags = (tx: Db, databaseId: string, keys: string[]): Promise<SupportTagRow[]> =>
  tx.select().from(g).where(and(eq(g.supportDatabaseId, databaseId), inArray(g.nameKey, keys))).orderBy(asc(g.id)).for('key share');

/** Under the database's lock. Without those whose name another tag was given at this moment. */
async function createTags(tx: Db, databaseId: string, names: Map<string, string>, max: number, color?: TagColor): Promise<SupportTagRow[]> {
  const count = await tx.$count(g, eq(g.supportDatabaseId, databaseId));
  if (count + names.size > max) throw apiError('support_limit_reached', `This support database holds at most ${max.toLocaleString('en-US')} tags (INLET_SUPPORT_TAGS_MAX).`);
  return tx
    .insert(g)
    .values(Array.from(names, ([nameKey, name], i) => ({ id: newId('supportTag'), supportDatabaseId: databaseId, name, nameKey, color: color ?? TAG_COLORS[(count + i) % TAG_COLORS.length]! })))
    .onConflictDoNothing()
    .returning();
}

/** The tags of these names, by key, those that are missing created. */
export async function tagsNamed(tx: Db, databaseId: string, names: Map<string, string>, max: number): Promise<SupportTagRow[]> {
  const keys = [...names.keys()];
  const there = await heldTags(tx, databaseId, keys);
  if (there.length === keys.length) return there;
  await lockDatabase(tx, databaseId);
  for (;;) {
    const now = await heldTags(tx, databaseId, keys);
    const missing = new Map([...names].filter(([key]) => !now.some(({ nameKey }) => nameKey === key)));
    if (missing.size === 0) return now;
    const made = await createTags(tx, databaseId, missing, max);
    // Else one was renamed to that name meanwhile, and is there at the next look.
    if (made.length === missing.size) return [...now, ...made];
  }
}

export type TagView = Pick<SupportTagRow, 'id' | 'name' | 'color'> & { conversations: number };

/** By name, with how many conversations have each, those in Filtered too: as a view is counted, live up to a thousand and once a minute above. */
export async function listTags(ctx: AppContext, databaseId: string, id?: string): Promise<TagView[]> {
  const tags = await ctx.db
    .select({ id: g.id, name: g.name, color: g.color, conversations: sql<number>`(select count(*)::int from (select 1 from support_conversation_tags u where u.tag_id = ${g.id} limit ${COUNTED_LIVE + 1}) few)` })
    .from(g)
    .where(and(eq(g.supportDatabaseId, databaseId), id === undefined ? undefined : eq(g.id, id)))
    .orderBy(asc(g.nameKey));
  for (const tag of tags) {
    if (tag.conversations > COUNTED_LIVE) tag.conversations = Math.max(tag.conversations, await rememberCount(`${databaseId}\0tag\0${tag.id}`, ctx.now(), () => ctx.db.$count(t, eq(t.tagId, tag.id))));
  }
  return tags;
}

/** With an ID, changes that one: conversations and saved replies hold the ID, so its name changes in all of them at once. */
export async function saveTag(ctx: AppContext, databaseId: string, input: { name?: string | undefined; color?: TagColor | undefined }, id?: string): Promise<TagView> {
  const { name, color } = input;
  if (id === undefined) {
    if (name === undefined) throw invalidField('name', 'Give the tag a name.');
    const names = new Map([[tagKey(name), name]]);
    id = await ctx.db.transaction(async (tx) => {
      await lockDatabase(tx, databaseId);
      if ((await heldTags(tx, databaseId, [...names.keys()])).length > 0) throw tagTaken(name);
      const [made] = await createTags(tx, databaseId, names, ctx.env.limits.supportTagsMax, color);
      if (!made) throw tagTaken(name);
      return made.id;
    });
  } else {
    try {
      const own = and(eq(g.id, id), eq(g.supportDatabaseId, databaseId));
      const changed = await inDatabase(ctx, databaseId, (tx) => tx.update(g).set({ ...(color && { color }), ...(name !== undefined && { name, nameKey: tagKey(name) }) }).where(own).returning({ id: g.id }));
      if (!changed[0]) throw tagNotFound();
    } catch (error) {
      throw name !== undefined && isTaken(error) ? tagTaken(name) : error;
    }
  }
  const [view] = await listTags(ctx, databaseId, id);
  if (!view) throw tagNotFound();
  return view;
}

const UNTAGGED_BATCH = 5_000;

/**
 * SU-087: from every conversation and saved reply, answering how many conversations lost it.
 *
 * A tag may be on 100,000 conversations, and whoever changes one of those, or tags another with it, would
 * wait for all of them. So they lose it some thousands at a time, each a transaction, and the tag goes last
 * with what was tagged since. One that fails half-way leaves a tag on fewer conversations: delete it again.
 */
export async function deleteTag(ctx: AppContext, databaseId: string, principal: Principal, id: string): Promise<{ conversations: number }> {
  const own = and(eq(g.id, id), eq(g.supportDatabaseId, databaseId));
  if ((await ctx.db.$count(g, own)) === 0) throw tagNotFound();
  let conversations = 0;
  for (let taken = UNTAGGED_BATCH; taken === UNTAGGED_BATCH; conversations += taken) {
    // Whoever holds one of these rows is changing or deleting that conversation: the end takes what they leave.
    const { rowCount } = await ctx.db.execute(sql`
      delete from support_conversation_tags where ctid = any(array(select ctid from support_conversation_tags where tag_id = ${id} limit ${UNTAGGED_BATCH} for update skip locked))`);
    taken = rowCount ?? 0;
  }
  return ctx.db.transaction(async (tx) => {
    await shareDatabase(tx, databaseId);
    // Alone from here on: a conversation that takes it, and a saved reply, hold it until they are written.
    const [tag] = await tx.select({ id: g.id }).from(g).where(own).for('update');
    if (!tag) throw tagNotFound();
    conversations += (await tx.delete(t).where(eq(t.tagId, id))).rowCount ?? 0;

    await tx.update(r).set({ tagIds: sql`array_remove(${r.tagIds}, ${id})` }).where(and(eq(r.supportDatabaseId, databaseId), sql`${id} = any(${r.tagIds})`));
    await tx.delete(g).where(own);
    // By its ID and not its name, which is the team's text and may be about somebody (SU-134).
    await recordSupportActivity(tx, { databaseId, kind: 'tag_deleted', principal, subjectId: id, details: { conversations } });
    return { conversations };
  });
}

// --- Saved replies (SU-086) ----------------------------------------------------------------------------

const r = supportSavedReplies;
const replyNotFound = () => apiError('not_found', 'That saved reply does not exist, or was deleted.');

export type SavedReplyInput = { name?: string | undefined; shortcut?: string | undefined; tagIds?: string[] | undefined; texts?: Record<string, string> | undefined };
export type SavedReplyView = Omit<SupportSavedReplyRow, 'supportDatabaseId'>;
const replyColumns = { id: r.id, name: r.name, shortcut: r.shortcut, tagIds: r.tagIds, texts: r.texts, createdAt: r.createdAt, updatedAt: r.updatedAt };

/** ponytail: all of them, with their texts, for the interface to search as one types; page them when a team's 500 weigh too much. */
export const listSavedReplies = (db: Db, databaseId: string): Promise<SavedReplyView[]> => db.select(replyColumns).from(r).where(eq(r.supportDatabaseId, databaseId)).orderBy(asc(r.name), asc(r.id));

/** By canonical language. A text whose fallback nobody could use is refused now, and not in front of a person. */
export function readTexts(texts: Record<string, string>, path = 'texts'): Record<string, string> {
  const read = new Map<string, string>();
  for (const [given, text] of Object.entries(texts)) {
    const language = canonicalLocale(given);
    if (language === null) throw invalidField(`${path}.${given}`, `${given} is not a language. Use a code such as en, fr or pt-BR.`);
    if (read.has(language)) throw invalidField(`${path}.${given}`, `There are two texts in ${language}.`);
    if (text.trim() === '') throw invalidField(`${path}.${given}`, 'Write something.');
    const [wrong] = unreadableFallbacks(text);
    if (wrong) throw invalidField(`${path}.${given}`, `Write the fallback of ${wrong} between straight quotes: {{${wrong} | "there"}}.`);
    read.set(language, text);
  }
  if (read.size === 0) throw invalidField(path, 'Write the text in one language at least.');
  return Object.fromEntries(read);
}

/** With an ID, changes what is given of that one, `texts` as a whole. A new one needs everything but tags. */
export async function saveSavedReply(ctx: AppContext, databaseId: string, input: SavedReplyInput, id?: string): Promise<SavedReplyView> {
  const { name } = input;
  const shortcut = input.shortcut === undefined ? undefined : tagKey(input.shortcut);
  const texts = input.texts && readTexts(input.texts);
  const tagIds = input.tagIds && [...new Set(input.tagIds)];
  try {
    return await ctx.db.transaction(async (tx) => {
      await lockDatabase(tx, databaseId);
      if (tagIds && tagIds.length > 0) {
        // Held until the end, or a tag deleted at this moment would stay in it.
        const there = await tx.select({ id: g.id }).from(g).where(and(eq(g.supportDatabaseId, databaseId), inArray(g.id, tagIds))).orderBy(asc(g.id)).for('key share');
        if (there.length < tagIds.length) throw invalidField('tagIds', 'One of these tags does not exist here, or was deleted.');
      }
      if (id !== undefined) {
        const set = { ...(name !== undefined && { name }), ...(shortcut !== undefined && { shortcut }), ...(tagIds && { tagIds }), ...(texts && { texts }), updatedAt: new Date() };
        const [changed] = await tx.update(r).set(set).where(and(eq(r.id, id), eq(r.supportDatabaseId, databaseId))).returning(replyColumns);
        if (!changed) throw replyNotFound();
        return changed;
      }
      if (name === undefined || shortcut === undefined || !texts) throw invalidField('texts', 'Give a name, a shortcut and a text.');
      const max = ctx.env.limits.supportSavedRepliesMax;
      if ((await tx.$count(r, eq(r.supportDatabaseId, databaseId))) >= max) throw apiError('support_limit_reached', `This support database holds at most ${max.toLocaleString('en-US')} saved replies (INLET_SUPPORT_SAVED_REPLIES_MAX).`);
      const [made] = await tx.insert(r).values({ id: newId('savedReply'), supportDatabaseId: databaseId, name, shortcut, tagIds: tagIds ?? [], texts }).returning(replyColumns);
      return made!;
    });
  } catch (error) {
    if (!isTaken(error)) throw error;
    throw apiError('name_conflict', `Another saved reply has the shortcut ${shortcut}.`, [{ path: 'shortcut', code: 'name_conflict', message: 'Choose another shortcut.' }]);
  }
}

export async function deleteSavedReply(ctx: AppContext, databaseId: string, principal: Principal, id: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await shareDatabase(tx, databaseId);
    const gone = await tx.delete(r).where(and(eq(r.id, id), eq(r.supportDatabaseId, databaseId))).returning({ id: r.id });
    if (!gone[0]) throw replyNotFound();
    await recordSupportActivity(tx, { databaseId, kind: 'saved_reply_deleted', principal, subjectId: id });
  });
}

// --- The name people are shown, and what is under one's emails (SU-083) --------------------------------------

/** Given to strangers: one line, without the marks that turn the direction of what follows, and with something to see. */
export const shownNameSchema = z
  .string()
  .overwrite((value) => oneLine(value.replace(/[\u202A-\u202E\u2066-\u2069]/g, '')))
  .regex(/[\p{L}\p{N}\p{P}\p{S}]/u, 'Write a name people can see.')
  .max(SUPPORT_LIMITS.shownNameMax);

const UNNAMED = 'Support';
const m = supportMembers;

async function chosenName(db: Db, databaseId: string, userId: string): Promise<string | null> {
  const [row] = await db.select({ shownName: m.shownName }).from(m).where(and(eq(m.supportDatabaseId, databaseId), eq(m.userId, userId)));
  return row?.shownName ?? null;
}

export const shownName = async (tx: Db, databaseId: string, userId: string): Promise<string> => (await chosenName(tx, databaseId, userId)) ?? UNNAMED;

/** What a person sees as the author of a reply: the member's own name here, or the one the database gives to its keys (SU-151). Never an account's name or address. */
export const replyName = async (tx: Db, database: Pick<SupportDatabaseRow, 'id' | 'keyReplyName'>, principal: Principal): Promise<string> =>
  principal.kind === 'user' ? shownName(tx, database.id, principal.userId) : (database.keyReplyName ?? UNNAMED);

/** Markdown, as a reply is. Nothing fills in a value of a saved reply here. An empty one is none. */
export const signatureSchema = z
  .string()
  .overwrite((value) => sanitizeText(value).trim())
  .max(1_000)
  .refine((value) => savedReplyGaps(value).length === 0, 'Values such as {{name}} are of saved replies, and would be sent as they are written.')
  .transform((value) => value || null);

/** SU-066, SU-083: what stands under an email of this author: the common one in place of a member's own. A key has no other. As it is now: a reply keeps it. */
export async function signatureOf(tx: Db, databaseId: string, principal: Principal): Promise<string | null> {
  const [row] = await tx
    .select({ common: supportDatabases.commonSignature, own: m.signature })
    .from(supportDatabases)
    .leftJoin(m, and(eq(m.supportDatabaseId, supportDatabases.id), eq(m.userId, principal.kind === 'user' ? principal.userId : '')))
    .where(eq(supportDatabases.id, databaseId));
  return row?.common ?? row?.own ?? null;
}

/** One's own, for the interface: `chosen` is false while the name is only the common one. */
export async function readMember(db: Db, databaseId: string, userId: string): Promise<{ shownName: string; chosen: boolean; signature: string | null }> {
  const [row] = await db.select({ shownName: m.shownName, signature: m.signature }).from(m).where(and(eq(m.supportDatabaseId, databaseId), eq(m.userId, userId)));
  return { shownName: row?.shownName ?? UNNAMED, chosen: row?.shownName != null, signature: row?.signature ?? null };
}

/** What is given of the two. Null: the common name again, or no signature. What was sent keeps what it was sent with. */
export async function setMember(ctx: AppContext, databaseId: string, userId: string, set: { shownName?: string | null | undefined; signature?: string | null | undefined }): Promise<void> {
  await inDatabase(ctx, databaseId, (tx) => tx.insert(m).values({ supportDatabaseId: databaseId, userId, ...set }).onConflictDoUpdate({ target: [m.supportDatabaseId, m.userId], set }));
}
