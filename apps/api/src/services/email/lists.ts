import { and, asc, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { newId, sanitizeText } from '@inlet/shared';
import { languageSchema } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailLists, emailNewsletters, emailSenders, emailSendings, type EmailDatabaseRow, type EmailListRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { contactTransaction } from './contacts-transaction.js';
import { switchWelcome } from './list-welcome.js';
import { usingSendings } from './sendings.js';

/** Lists (EM-030, EM-036, EM-037): what a contact can agree to receive, in the words of each language. */

const descriptionSchema = z.string().overwrite(sanitizeText).trim().max(2_000);
const wordsSchema = z.object({ name: z.string().overwrite(sanitizeText).trim().min(1).max(200), description: descriptionSchema.default('') });
/** What a program calls a list, and what a condition of a message compares (`list == "beta"`). Fixed once created. */
const listKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'Lower-case letters, digits and -, 64 characters at most.');

export const listPatchSchema = z.object({
  name: wordsSchema.shape.name.optional().describe('In the database’s default language.'),
  description: descriptionSchema.optional().describe('What people receive, as the preference centre shows it.'),
  translations: z.record(z.string(), wordsSchema).optional().describe('The name and description in other languages, by BCP 47 code. Replaces them all.'),
  senderId: z.string().nullable().optional().describe('Null: the default sender of the marketing stream.'),
  public: z.boolean().optional().describe('Shown in the preference centre, where anyone can join it. Otherwise only you or a key add people, and they can leave.'),
  doubleOptIn: z.boolean().optional().describe('Ask for a confirmation by message. Without it you lose the proof that an address belongs to the person (EM-464).'),
  alsoSubscribeTo: z.array(z.string()).max(100).optional().describe('EM-036: IDs or keys of lists that new subscribers of this one join too. Never applied to earlier subscribers.'),
});
export const listCreateSchema = listPatchSchema.extend({
  name: wordsSchema.shape.name.describe('In the database’s default language.'),
  key: listKeySchema.optional().describe('Made from the name when left out. It cannot change.'),
  public: z.boolean().default(false).describe('Shown in the preference centre, where anyone can join it.'),
  doubleOptIn: z.boolean().default(true).describe('Ask for a confirmation by message.'),
});
/** EM-465: of a list there is, since it is sent in the name of its sender. */
export const listChangeSchema = listPatchSchema.extend({ welcomeOn: z.boolean().optional().describe('EM-465: whether whoever joins from now on receives the welcome message. It has to be one that can be sent (`content_invalid`), and a key switches it on only while key sending is on.') });
type ListPatch = z.infer<typeof listPatchSchema>;

const listNotFound = () => apiError('not_found', 'That list does not exist in this email database.');

/** By its ID or its key: an ID holds a `_`, which no key does. */
export async function findList(db: Db, databaseId: string, idOrKey: string): Promise<EmailListRow> {
  const [list] = await db.select().from(emailLists).where(and(eq(emailLists.emailDatabaseId, databaseId), or(eq(emailLists.id, idOrKey), eq(emailLists.key, idOrKey))));
  if (!list) throw listNotFound();
  return list;
}

export type ListWithCounts = EmailListRow & { /** EM-030: the one it belongs to, and goes with. */ newsletterId: string | null; counts: { subscribed: number; pending: number; unsubscribed: number } };

/** In the order they were created. `id` reads one of them. */
export async function readLists(db: Db, databaseId: string, id?: string): Promise<ListWithCounts[]> {
  const rows = await db
    .select({ list: emailLists, newsletterId: emailNewsletters.id })
    .from(emailLists)
    .leftJoin(emailNewsletters, eq(emailNewsletters.listId, emailLists.id))
    .where(and(eq(emailLists.emailDatabaseId, databaseId), id === undefined ? undefined : eq(emailLists.id, id)))
    .orderBy(asc(emailLists.createdAt), asc(emailLists.id));
  const lists = rows.map(({ list, newsletterId }) => ({ ...list, newsletterId }));
  const found =
    lists.length === 0
      ? []
      : (
          await db.execute<{ list_id: string; state: keyof ListWithCounts['counts']; n: number }>(sql`
            select list_id, state, count(*)::int as n from email_subscriptions where list_id in (${sql.join(lists.map((list) => sql`${list.id}`), sql`, `)}) group by list_id, state`)
        ).rows;
  return lists.map((list) => ({
    ...list,
    counts: { subscribed: 0, pending: 0, unsubscribed: 0, ...Object.fromEntries(found.filter((row) => row.list_id === list.id).map((row) => [row.state, row.n])) },
  }));
}

export async function readList(db: Db, databaseId: string, id: string): Promise<ListWithCounts> {
  const [list] = await readLists(db, databaseId, id);
  if (!list) throw listNotFound();
  return list;
}

const invalid = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'invalid', message }]);

/** What a creation and a change check alike, in the transaction that writes it. */
async function checked(tx: Db, database: EmailDatabaseRow, patch: ListPatch, listId: string | null): Promise<Partial<typeof emailLists.$inferInsert>> {
  const { translations, senderId, alsoSubscribeTo, ...plain } = patch;
  const set: Partial<typeof emailLists.$inferInsert> = Object.fromEntries(Object.entries(plain).filter(([, value]) => value !== undefined));
  if (translations) {
    set.translations = {};
    for (const [code, words] of Object.entries(translations)) {
      const language = languageSchema.safeParse(code);
      if (!language.success) throw invalid(`translations.${code}`, `${code} is not a language. Use a code such as fr or pt-BR.`);
      if (language.data === database.defaultLanguage) throw invalid(`translations.${code}`, `${code} is the default language: its words are \`name\` and \`description\`.`);
      set.translations[language.data] = words;
    }
  }
  if (senderId !== undefined) {
    if (senderId !== null) {
      const [sender] = await tx.select({ id: emailSenders.id }).from(emailSenders).where(and(eq(emailSenders.id, senderId), eq(emailSenders.emailDatabaseId, database.id)));
      if (!sender) throw invalid('senderId', 'That sender does not exist in this email database.');
    }
    set.senderId = senderId;
  }
  if (alsoSubscribeTo) {
    const others = alsoSubscribeTo.length === 0 ? [] : await tx.select({ id: emailLists.id, key: emailLists.key }).from(emailLists).where(and(eq(emailLists.emailDatabaseId, database.id), or(inArray(emailLists.id, alsoSubscribeTo), inArray(emailLists.key, alsoSubscribeTo))));
    const missing = alsoSubscribeTo.find((ref) => !others.some((list) => list.id === ref || list.key === ref));
    if (missing !== undefined) throw invalid('alsoSubscribeTo', `The list ${missing} does not exist in this email database.`);
    if (others.some((list) => list.id === listId)) throw invalid('alsoSubscribeTo', 'A list cannot also subscribe to itself.');
    set.alsoSubscribeTo = others.map((list) => list.id);
  }
  return set;
}

/** Lists of one database are written one at a time: the limit, the free key and "Also subscribe to" are read before. */
async function lockLists(tx: Db, databaseId: string): Promise<void> {
  const found = await tx.select({ id: emailDatabases.id }).from(emailDatabases).where(eq(emailDatabases.id, databaseId)).for('no key update');
  if (found.length === 0) throw apiError('email_database_not_found', 'That email database does not exist.');
}

export async function createList(ctx: AppContext, database: EmailDatabaseRow, input: z.infer<typeof listCreateSchema>): Promise<ListWithCounts> {
  return ctx.db.transaction(async (tx) => {
    await lockLists(tx, database.id);
    return readList(tx, database.id, await insertList(ctx, tx, database, input));
  });
}

/** A list, by whoever holds the database: on its own, or with its newsletter (EM-030). Answers its ID. */
export async function insertList(ctx: AppContext, tx: Db, database: EmailDatabaseRow, { key: wanted, ...rest }: z.infer<typeof listCreateSchema>): Promise<string> {
  const keys = new Set((await tx.select({ key: emailLists.key }).from(emailLists).where(eq(emailLists.emailDatabaseId, database.id))).map((row) => row.key));
  const max = ctx.env.limits.emailListsMax;
  if (keys.size >= max) throw apiError('email_limit_reached', `This email database holds ${max} lists, the most this deployment allows (INLET_EMAIL_LISTS_MAX).`);
  if (wanted !== undefined && keys.has(wanted)) throw apiError('name_conflict', `Another list has the key ${wanted}.`, [{ path: 'key', code: 'name_conflict', message: 'Choose another key.' }]);
  const set = await checked(tx, database, rest, null);
  const id = newId('emailList');
  await tx.insert(emailLists).values({ ...set, id, emailDatabaseId: database.id, name: rest.name, key: wanted ?? freeKey(rest.name, keys) });
  return id;
}

function freeKey(name: string, taken: Set<string>): string {
  const base = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 56).replace(/-+$/, '') || 'list';
  let key = base;
  for (let n = 2; taken.has(key); n += 1) key = `${base}-${n}`;
  return key;
}

export async function updateList(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, listId: string, { welcomeOn, ...patch }: z.infer<typeof listChangeSchema>): Promise<ListWithCounts> {
  return ctx.db.transaction(async (tx) => {
    await lockLists(tx, database.id);
    const set = await checked(tx, database, patch, listId);
    await assertNotItsNewsletters(tx, database.id, listId, set);
    if (welcomeOn !== undefined) {
      // With the sender it is given in the same request.
      await switchWelcome(ctx, tx, database, principal, { ...(await readList(tx, database.id, listId)), ...set } as EmailListRow, welcomeOn);
      set.welcomeOn = welcomeOn;
    }
    const updated = await tx
      .update(emailLists)
      .set({ ...set, updatedAt: new Date() })
      .where(and(eq(emailLists.id, listId), eq(emailLists.emailDatabaseId, database.id)))
      .returning({ id: emailLists.id });
    if (updated.length === 0) throw listNotFound();
    return readList(tx, database.id, listId);
  });
}

async function newsletterOf(tx: Db, listId: string): Promise<{ id: string; name: string } | undefined> {
  return (await tx.select({ id: emailNewsletters.id, name: emailNewsletters.name }).from(emailNewsletters).where(eq(emailNewsletters.listId, listId)))[0];
}

/** What the list of a newsletter has of it, so that a confirmation, an unsubscribe page and an issue say the same: changed there, and written here with it. */
const ITS_NEWSLETTERS = ['name', 'description', 'senderId'] as const;
async function assertNotItsNewsletters(tx: Db, databaseId: string, listId: string, set: Partial<typeof emailLists.$inferInsert>): Promise<void> {
  if (!ITS_NEWSLETTERS.some((field) => set[field] !== undefined)) return;
  const newsletter = await newsletterOf(tx, listId);
  if (!newsletter) return;
  const list = await readList(tx, databaseId, listId);
  const refused = ITS_NEWSLETTERS.filter((field) => set[field] !== undefined && set[field] !== list[field]);
  if (refused.length > 0) throw apiError('validation_failed', `This is the list of the newsletter "${newsletter.name}", which gives it its name, its description and its sender. Change them there.`, refused.map((path) => ({ path, code: 'of_newsletter', message: 'Change it on the newsletter.' })));
}

/** EM-037's one question: how many issues and campaigns depend on this list: as theirs, as one they leave out, or in a rule or a segment of their audience. Release 12 adds its flows. */
export const listUses = (db: Db, databaseId: string, listId: string): Promise<number> =>
  db.$count(emailSendings, usingSendings(databaseId, sql`(list_id = ${listId} or version #> '{audience,exclude,lists}' ? ${listId} or ${namesList(sql`version #> '{audience,rules}'`, listId)}
    or exists (select 1 from email_segments g where g.id = any(segment_ids) and ${namesList(sql`g.definition`, listId)}))`));
const namesList = (definition: SQL, listId: string): SQL => sql`coalesce(jsonb_path_exists(${definition}, '$.groups[*].rules[*] ? (@.list == $list)', jsonb_build_object('list', ${listId}::text)), false)`;

/**
 * EM-037: refused while something depends on it, and unless its exact name is repeated. Its
 * subscriptions go; what each person left is remembered by the opt-outs, whose list no longer exists.
 */
export async function deleteList(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, listId: string, confirm: string): Promise<void> {
  await contactTransaction(ctx, async (tx) => {
    await lockLists(tx, database.id);
    const list = await readList(tx, database.id, listId);
    const newsletter = await newsletterOf(tx, listId);
    if (newsletter) throw apiError('list_in_use', `This is the list of the newsletter "${newsletter.name}", and goes with it. Delete the newsletter.`);
    if (confirm.trim() !== list.name) throw apiError('confirmation_mismatch', 'Repeat the exact name of the list as `confirm` to delete it.');
    const uses = await listUses(tx, database.id, listId);
    if (uses > 0) throw apiError('list_in_use', `${uses === 1 ? 'A sending uses' : `${uses} sendings use`} this list. Stop ${uses === 1 ? 'it' : 'them'}, then delete the list.`);
    await removeList(tx, database.id, listId);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'list_deleted', principal, subjectId: listId, details: { name: list.name, ...list.counts } });
  });
}

/** The row, what names it in the other lists, and its subscriptions. The caller holds the database and has asked what uses it. */
export async function removeList(tx: Db, databaseId: string, listId: string): Promise<void> {
  await tx
    .update(emailLists)
    .set({ alsoSubscribeTo: sql`array_remove(${emailLists.alsoSubscribeTo}, ${listId})` })
    .where(and(eq(emailLists.emailDatabaseId, databaseId), ne(emailLists.id, listId), sql`${listId} = any(${emailLists.alsoSubscribeTo})`));
  await tx.delete(emailLists).where(eq(emailLists.id, listId));
}
