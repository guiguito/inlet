import { and, asc, eq, inArray, isNull, like, ne, or, sql } from 'drizzle-orm';
import { newId, type EmbeddingMode } from '@inlet/shared';
import { newsletterAsksSchema, newsletterPagesSchema, slugOf, type NewsletterAsks, type NewsletterPages, type NewsletterWords } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailBrands, emailLists, emailNewsletters, emailNewsletterSlugs, emailSenders, emailSendings, emailTemplates, type EmailDatabaseRow, type EmailNewsletterRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { contactTransaction } from './contacts-transaction.js';
import { lockEmailDatabase } from './databases.js';
import { firstFree } from './issue-pages.js';
import { insertList, listUses, readLists, removeList } from './lists.js';
import { emailPublicUrl } from './public-url.js';
import { findNewsletter } from './sending-states.js';

/**
 * Newsletters (EM-460): what one is made of, its list, which begins and ends with it, and its public address. Their issues are in
 * `issues.ts`. Locks: the email database, the addresses of every newsletter, the newsletter.
 */

type Some<T> = { [K in keyof T]?: T[K] | undefined };
export type NewsletterPatch = Some<{
  name: string; slug: string; description: string; senderId: string | null; brandId: string | null; timezone: string;
  defaultLanguage: string; languages: string[]; words: Record<string, NewsletterWords>; pages: Some<NewsletterPages>; asks: Some<NewsletterAsks>;
  embedding: EmbeddingMode; embedOrigins: string[]; frequencyCap: boolean; quietHours: boolean;
}>;

// --- Reading ----------------------------------------------------------------------

async function views(ctx: AppContext, db: Db, database: EmailDatabaseRow, rows: readonly EmailNewsletterRow[]) {
  if (rows.length === 0) return [];
  const ids = rows.map(({ id }) => id);
  const former = await db.select().from(emailNewsletterSlugs).where(inArray(emailNewsletterSlugs.newsletterId, ids)).orderBy(asc(emailNewsletterSlugs.slug));
  const issues = new Map((await db.select({ id: emailSendings.newsletterId, n: sql<number>`count(*)::int` }).from(emailSendings).where(and(inArray(emailSendings.newsletterId, ids), isNull(emailSendings.archivedAt))).groupBy(emailSendings.newsletterId)).map(({ id, n }) => [id, n]));
  const lists = new Map((await readLists(db, database.id)).map((list) => [list.id, list]));
  return rows.map(({ emailDatabaseId: _, pages, asks, ...row }) => {
    const list = lists.get(row.listId)!;
    return {
      ...row, pages: newsletterPagesSchema.parse(pages), asks: newsletterAsksSchema.parse(asks), address: emailPublicUrl(ctx, database, `/n/${row.slug}`), formerSlugs: former.filter(({ newsletterId }) => newsletterId === row.id).map(({ slug }) => slug),
      doubleOptIn: list.doubleOptIn, readers: list.counts, issues: issues.get(row.id) ?? 0,
    };
  });
}

/** By name. */
export const listNewsletters = async (ctx: AppContext, database: EmailDatabaseRow) =>
  views(ctx, ctx.db, database, await ctx.db.select().from(emailNewsletters).where(eq(emailNewsletters.emailDatabaseId, database.id)).orderBy(asc(sql`lower(${emailNewsletters.name})`), asc(emailNewsletters.id)));

export const readNewsletter = async (ctx: AppContext, database: EmailDatabaseRow, id: string, db: Db = ctx.db) => (await views(ctx, db, database, [await findNewsletter(db, database.id, id)]))[0]!;

// --- The address --------------------------------------------------------------------

/** One at a time in the whole deployment, whichever the email database, until the transaction ends. */
const holdSlugs = (tx: Db) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('email_newsletter_slugs', 0))`);

/** EM-460: a free address made of a name, `newsletter` when it has no Latin letter. One that still redirects is not proposed: taking it would end that. */
export async function proposeSlug(db: Db, name: string): Promise<string> {
  const stem = slugOf(name, 'newsletter', []);
  // Every address it could try begins so, however long the number after it.
  const begins = `${stem.slice(0, 50)}%`;
  const taken = [...(await db.select({ slug: emailNewsletters.slug }).from(emailNewsletters).where(like(emailNewsletters.slug, begins))), ...(await db.select({ slug: emailNewsletterSlugs.slug }).from(emailNewsletterSlugs).where(like(emailNewsletterSlugs.slug, begins)))];
  return firstFree(stem, new Set(taken.map(({ slug }) => slug)));
}

/** EM-460: what somebody asked for by name, unless a newsletter has it now. One that had it redirects no more. The caller holds the addresses. */
async function takeSlug(tx: Db, slug: string): Promise<string> {
  const [taken] = await tx.select({ id: emailNewsletters.id }).from(emailNewsletters).where(eq(emailNewsletters.slug, slug));
  if (taken) throw apiError('name_conflict', `Another newsletter has the address ${slug}.`, [{ path: 'slug', code: 'name_conflict', message: 'Choose another one.' }]);
  await tx.delete(emailNewsletterSlugs).where(eq(emailNewsletterSlugs.slug, slug));
  return slug;
}

// --- Writing ----------------------------------------------------------------------

const invalid = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'invalid', message }]);

/** The columns of a creation or a change, checked against this email database, but for the address. */
async function columnsOf(tx: Db, database: EmailDatabaseRow, { slug: _, pages, asks, ...plain }: NewsletterPatch, before?: EmailNewsletterRow): Promise<Partial<typeof emailNewsletters.$inferInsert>> {
  const set: Partial<typeof emailNewsletters.$inferInsert> = Object.fromEntries(Object.entries(plain).filter(([, value]) => value !== undefined));
  if (plain.senderId) {
    const [sender] = await tx.select({ id: emailSenders.id }).from(emailSenders).where(and(eq(emailSenders.id, plain.senderId), eq(emailSenders.emailDatabaseId, database.id)));
    if (!sender) throw invalid('senderId', 'That sender does not exist in this email database.');
  }
  if (plain.brandId) {
    const [brand] = await tx.select({ id: emailBrands.id }).from(emailBrands).where(and(eq(emailBrands.id, plain.brandId), eq(emailBrands.emailDatabaseId, database.id))).for('key share');
    if (!brand) throw invalid('brandId', 'That brand does not exist in this email database.');
  }
  if (pages) set.pages = newsletterPagesSchema.parse({ ...before?.pages, ...pages });
  if (asks) set.asks = newsletterAsksSchema.parse({ ...before?.asks, ...asks });
  // The default one is always among them, and first.
  const defaultLanguage = plain.defaultLanguage ?? before?.defaultLanguage ?? database.defaultLanguage;
  if (!before || plain.languages || plain.defaultLanguage) Object.assign(set, { defaultLanguage, languages: [...new Set([defaultLanguage, ...(plain.languages ?? before?.languages ?? [])])] });
  // FR-135: "listed" with nobody on the list would refuse every frame without a word.
  if ((plain.embedding ?? before?.embedding) === 'listed' && (plain.embedOrigins ?? before?.embedOrigins ?? []).length === 0) throw invalid('embedOrigins', 'Add at least one origin, or allow the frame anywhere or nowhere.');
  return set;
}

/** EM-486: the row that a save of `patch` would leave, checked as a save is, and not written. */
export const editedNewsletter = async (ctx: AppContext, database: EmailDatabaseRow, id: string, patch: NewsletterPatch): Promise<EmailNewsletterRow> => {
  const row = await findNewsletter(ctx.db, database.id, id);
  return { ...row, ...((await columnsOf(ctx.db, database, patch, row)) as Partial<EmailNewsletterRow>) };
};

/** EM-460, EM-030: with its list, public and with double opt-in, in one transaction. Its address is made of its name unless one is given. */
export async function createNewsletter(ctx: AppContext, database: EmailDatabaseRow, { slug, ...input }: NewsletterPatch & { name: string }) {
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const max = ctx.env.limits.emailNewslettersMax;
    if ((await tx.$count(emailNewsletters, eq(emailNewsletters.emailDatabaseId, database.id))) >= max) throw apiError('email_limit_reached', `This email database holds ${max} newsletters, the most this deployment allows (INLET_EMAIL_NEWSLETTERS_MAX).`);
    const set = await columnsOf(tx, database, input);
    const listId = await insertList(ctx, tx, database, { name: input.name, description: input.description ?? '', senderId: input.senderId ?? null, public: true, doubleOptIn: true });
    await holdSlugs(tx);
    const id = newId('emailNewsletter');
    await tx.insert(emailNewsletters).values({ timezone: database.timezone, defaultLanguage: database.defaultLanguage, ...set, id, emailDatabaseId: database.id, listId, name: input.name, slug: slug === undefined ? await proposeSlug(tx, input.name) : await takeSlug(tx, slug) });
    return readNewsletter(ctx, database, id, tx);
  });
}

/**
 * EM-460, EM-405: on the revision that was read. What is scheduled keeps what it took (EM-453), and its page says that an update is available. The address it leaves
 * redirects to the new one until another newsletter takes it. A key makes its issues stricter, and never looser: it takes away no cap and no night (EM-474, the matrix of 7.2).
 */
export async function saveNewsletter(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, revision: number, patch: NewsletterPatch) {
  return ctx.db.transaction(async (tx) => {
    // As an act on an issue does, which finds it as it was or as it is now.
    await lockEmailDatabase(tx, database.id, 'no key update');
    if (patch.slug !== undefined) await holdSlugs(tx);
    const row = await findNewsletter(tx, database.id, id, true);
    if (revision !== row.revision) throw apiError('stale_revision', `This newsletter changed since revision ${revision}: it is now at revision ${row.revision}. Read it again, and keep a copy of your changes.`);
    if (principal.kind === 'credential' && (['frequencyCap', 'quietHours'] as const).some((choice) => row[choice] && patch[choice] === false)) {
      throw apiError('insufficient_scope', 'Only a signed-in person can take a newsletter out of the frequency cap or the quiet hours. An API key can put it under them.');
    }
    const set = await columnsOf(tx, database, patch, row);
    if (patch.slug !== undefined && patch.slug !== row.slug) {
      set.slug = await takeSlug(tx, patch.slug);
      await tx.insert(emailNewsletterSlugs).values({ slug: row.slug, newsletterId: id });
    }
    await tx.update(emailNewsletters).set({ ...set, revision: revision + 1, updatedAt: new Date() }).where(eq(emailNewsletters.id, id));
    const { name, description, senderId } = { ...row, ...set };
    await tx.update(emailLists).set({ name, description, senderId, updatedAt: new Date() }).where(and(eq(emailLists.id, row.listId), or(ne(emailLists.name, name), ne(emailLists.description, description), sql`${emailLists.senderId} is distinct from ${senderId}`)));
    return readNewsletter(ctx, database, id, tx);
  });
}

// --- Removing ---------------------------------------------------------------------

/** What is under way with it: whatever its list is used for, and its issues whose last messages a stop still cancels. */
const usesOf = async (db: Db, { id, emailDatabaseId, listId }: EmailNewsletterRow): Promise<number> =>
  (await listUses(db, emailDatabaseId, listId)) + (await db.$count(emailSendings, sql`newsletter_id = ${id} and state = 'stopped' and finished_at is null`));

const NOTICE = 'Its subscribe page, its archive, the pages of its issues and its feed answer 404 at once, and its address is free for another newsletter. Its list goes with it, and the subscriptions; the contacts stay, and the unsubscribe links of its messages still answer that the person has left it. Its issues go with their reports; the messages stay in the log.';

/** EM-037, EM-460: what deleting it takes along. */
export async function newsletterImpact(ctx: AppContext, database: EmailDatabaseRow, id: string) {
  const newsletter = await findNewsletter(ctx.db, database.id, id);
  const [list] = await readLists(ctx.db, database.id, newsletter.listId);
  return { name: newsletter.name, readers: list!.counts, ...(await issueCounts(ctx.db, id)), usedBy: await usesOf(ctx.db, newsletter), notice: NOTICE };
}
async function issueCounts(db: Db, id: string): Promise<{ issues: number; reports: number }> {
  const [found] = await db.select({ issues: sql<number>`count(*)::int`, reports: sql<number>`count(*) filter (where ${emailSendings.startedAt} is not null)::int` }).from(emailSendings).where(eq(emailSendings.newsletterId, id));
  return found!;
}

/** EM-460, EM-037: with its exact name, its list, its issues and their reports. Refused while something of it is under way. */
export async function deleteNewsletter(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, confirm: string): Promise<void> {
  await contactTransaction(ctx, async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const row = await findNewsletter(tx, database.id, id, true);
    if (confirm.trim() !== row.name) throw apiError('confirmation_mismatch', 'Repeat the exact name of the newsletter as `confirm` to delete it.');
    const uses = await usesOf(tx, row);
    if (uses > 0) throw apiError('list_in_use', `${uses === 1 ? 'A sending uses' : `${uses} sendings use`} this newsletter or its list. Stop or unschedule ${uses === 1 ? 'it' : 'them'}, then delete the newsletter.`);
    const [list] = await readLists(tx, database.id, row.listId);
    const { issues } = await issueCounts(tx, id);
    await tx.update(emailTemplates).set({ newsletterId: null }).where(and(eq(emailTemplates.emailDatabaseId, database.id), eq(emailTemplates.newsletterId, id)));
    await tx.delete(emailNewsletters).where(eq(emailNewsletters.id, id));
    await removeList(tx, database.id, row.listId);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'newsletter_deleted', principal, subjectId: id, details: { name: row.name, ...list!.counts, issues } });
  });
}
