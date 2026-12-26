import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { compileContent, completeLanguages, newsletterPagesSchema, sendingDraftSchema, type Content, type SendingPatch } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailNewsletters, emailNewsletterSlugs, emailSendings, type EmailDatabaseRow, type EmailNewsletterRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { compileContext, contentInvalid, emptyContent } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { assertSlugFree, freeSlug, onWebSql, pageFacts, pageOf, publishedAtOf, reachedSql, type ShownPage } from './issue-pages.js';
import { findNewsletter, findSending, isUnsent, moveSending, OVER, stateConflict, type SendingRow } from './sending-states.js';
import { assertMayExempt, deleteSending, listSendings, readDraft, same, staleRevision, type SendingFilter } from './sendings.js';
import { contentOfTemplate } from './templates.js';

/**
 * What is an issue's alone (EM-466, EM-470 to EM-478): how one begins, its page on the web, and its deletion in two steps. It is saved, checked, scheduled and sent as a
 * campaign is, with the list, the sender and the brand of its newsletter (`withNewsletter`).
 */

export async function findIssue(db: Db, databaseId: string, id: string, lock = false): Promise<SendingRow> {
  const row = await findSending(db, databaseId, id, lock);
  if (row.kind !== 'issue') throw apiError('not_found', 'That issue does not exist.');
  return row;
}

export type IssueCreation = Omit<SendingPatch, 'stream' | 'listId' | 'senderId' | 'brandId'> & { name: string; slug?: string | undefined; templateId?: string | undefined };

/** EM-470, EM-422: a draft in the default language of its newsletter, with an address made of its title unless one is given. */
export async function createIssue(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, newsletterId: string, { templateId, slug, ...input }: IssueCreation): Promise<SendingRow> {
  const content = templateId === undefined ? undefined : await contentOfTemplate(ctx.db, database.id, templateId);
  const actor = actorOf(principal);
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const newsletter = await findNewsletter(tx, database.id, newsletterId);
    const draft = sendingDraftSchema.parse({ content: emptyContent(newsletter.defaultLanguage), ...(await readDraft(ctx, tx, database, { ...input, ...(content ? { content } : {}) })) });
    if (draft.capExempt) await assertMayExempt(tx, database, principal);
    if (slug !== undefined) await assertSlugFree(tx, newsletterId, slug);
    const [row] = await tx.insert(emailSendings).values({
      id: newId('emailIssue'), emailDatabaseId: database.id, kind: 'issue', newsletterId, name: draft.name, slug: slug ?? (await freeSlug(tx, newsletterId, draft.name)), public: draft.public, draft, updatedByUserId: actor.userId, updatedByCredentialId: actor.credentialId,
    }).returning();
    return row!;
  });
}

/** EM-478: those of a newsletter, newest first, with what each did. */
export async function listIssues(ctx: AppContext, database: EmailDatabaseRow, newsletterId: string, filter: Omit<SendingFilter, 'listId' | 'newsletterId'>, page: { cursor?: string | undefined; limit: number }) {
  await findNewsletter(ctx.db, database.id, newsletterId);
  const { sendings, nextCursor } = await listSendings(ctx, database, 'issue', { ...filter, newsletterId }, page);
  return { issues: sendings, nextCursor };
}

// --- Its page ----------------------------------------------------------------------

/** That each edition a page would show can be shown, the default one of its newsletter among them. What only a message needs, such as a way to leave, is not asked. */
export async function assertShowable(ctx: AppContext, tx: Db, database: EmailDatabaseRow, newsletter: EmailNewsletterRow, content: Content): Promise<void> {
  const languages = completeLanguages(content);
  if (!languages.includes(newsletter.defaultLanguage)) throw contentInvalid(`The edition in ${newsletter.defaultLanguage}, the default language of the newsletter, needs a subject and a body.`, [], newsletter.defaultLanguage);
  const context = await compileContext(ctx, tx, database, content, { kind: 'marketing', senderId: newsletter.senderId, brandId: newsletter.brandId });
  for (const language of languages) {
    const compiled = compileContent(content[language]!, { ...context, language });
    if (!compiled.ok) throw contentInvalid('This content has problems to correct before it can be shown.', compiled.problems, language);
  }
}

/** Holds the issue and hands over whether its page is public. Its page belongs to its revision: of two people who write it, the second is told. */
async function changePage(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, revision: number, change: (tx: Db, row: SendingRow, facts: { onWeb: boolean; reached: boolean }) => Promise<Partial<typeof emailSendings.$inferInsert> | null>): Promise<SendingRow> {
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id);
    const row = await findIssue(tx, database.id, id, true);
    if (revision !== row.revision) throw staleRevision(row, revision);
    const patch = await change(tx, row, (await pageFacts(tx, [id])).get(id)!);
    if (patch === null) return row;
    const { userId, credentialId } = actorOf(principal);
    return (await moveSending(tx, id, [row.state], { ...patch, revision: row.revision + 1, updatedByUserId: userId, updatedByCredentialId: credentialId }))!;
  });
}

/** EM-476: on the web alone, as it is written, or as it is scheduled. It sends nothing, and may be sent afterwards; its page then shows what was sent. */
export const publishOnWeb = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, revision: number): Promise<SendingRow> =>
  changePage(ctx, database, principal, id, revision, async (tx, row, { onWeb, reached }) => {
    if (row.slug === null) throw stateConflict(row, 'be published on the web: it is a follow-up, and has no page');
    if (row.webRemovedAt !== null) throw stateConflict(row, 'be published on the web: it was deleted. Duplicate it');
    if (!row.public) throw stateConflict(row, 'be published on the web while it is private. Make it public first');
    if (onWeb) throw stateConflict(row, 'be published on the web again: it is there. Correct its page');
    const { title, content } = pageOf(row, reached);
    await assertShowable(ctx, tx, database, await findNewsletter(tx, database.id, row.newsletterId!), content);
    return { web: { title, content }, webPublishedAt: new Date() };
  });

const NO_PAGE = 'have its page corrected: it has no public page';
/** What a correction changes: the page as anybody reads it, an earlier correction included, or what is being sent of one that has begun. Of one that is over and reached nobody, the page. */
const correctable = (row: SendingRow, reached: boolean) => pageOf(row, reached || (row.startedAt !== null && row.finishedAt === null));
/** EM-472: the text of its page, for the next correction to begin with. */
export async function readWebPage(ctx: AppContext, database: EmailDatabaseRow, id: string) {
  const row = await findIssue(ctx.db, database.id, id);
  const { onWeb, reached } = (await pageFacts(ctx.db, [id])).get(id)!;
  if (!onWeb) throw stateConflict(row, NO_PAGE);
  return { ...correctable(row, reached), revision: row.revision };
}

/** EM-472: the text of a public page, whatever was sent, which stays as it was. The page, the feed and the archive show it, and say since when. */
export const correctWebPage = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, revision: number, correction: { title?: string | undefined; content?: Content | undefined }): Promise<SendingRow> =>
  changePage(ctx, database, principal, id, revision, async (tx, row, { onWeb, reached }) => {
    if (!onWeb) throw stateConflict(row, NO_PAGE);
    const shown = pageOf(row, reached);
    // Once it has started, what is published before gives way to what is sent, though nobody has it yet: a correction begins there, or it would keep the old text.
    const { title, content } = correctable(row, reached);
    const web = { title: correction.title ?? title, content: correction.content ?? content };
    if (same(web, { title, content }) && same(web, { title: shown.title, content: shown.content })) return null;
    await assertShowable(ctx, tx, database, await findNewsletter(tx, database.id, row.newsletterId!), web.content);
    return { web, webCorrectedAt: new Date() };
  });

/**
 * EM-477. One of which nothing has left is deleted. One that was sent leaves the archive, and its report stays, among those archived, until an Admin asks for that
 * too with `report`: asked twice by a program that did not hear the answer, the first deletion deletes no report.
 */
export async function deleteIssue(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, report: boolean): Promise<{ deleted: boolean; followUps: number }> {
  if (!report) {
    const kept = await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, database.id);
      const row = await findIssue(tx, database.id, id, true);
      if (!OVER.includes(row.state) || (await isUnsent(tx, row))) return false;
      const now = new Date();
      await moveSending(tx, id, [row.state], { webRemovedAt: row.webRemovedAt ?? now, archivedAt: row.archivedAt ?? now });
      return true;
    });
    if (kept) return { deleted: false, followUps: 0 };
  }
  await findIssue(ctx.db, database.id, id);
  return { deleted: true, followUps: await deleteSending(ctx, database, principal, id) };
}

// --- For the public pages --------------------------------------------

/**
 * The newsletter at an address, or the one that had it: `moved`, to be answered by a redirect to `newsletter.slug` (EM-460). `linkHosts`: the link domains it was asked at
 * (EM-246). One that an email database has shows the newsletters of those that have it, and no other. One that none has any more shows all, so that addresses readers hold still lead somewhere.
 */
export async function newsletterAt(db: Db, slug: string, linkHosts: readonly string[] = []): Promise<{ newsletter: EmailNewsletterRow; moved: boolean } | null> {
  const here = linkHosts.length === 0 ? undefined : sql`not exists (select 1 from email_databases d where d.link_domain = any(${sql.param([...linkHosts])}::text[])
    and d.link_domain is distinct from (select own.link_domain from email_databases own where own.id = ${emailNewsletters.emailDatabaseId}))`;
  const [found] = await db.select().from(emailNewsletters).where(and(eq(emailNewsletters.slug, slug), here));
  if (found) return { newsletter: found, moved: false };
  const [former] = await db.select({ newsletter: emailNewsletters }).from(emailNewsletterSlugs).innerJoin(emailNewsletters, eq(emailNewsletters.id, emailNewsletterSlugs.newsletterId)).where(and(eq(emailNewsletterSlugs.slug, slug), here));
  return former ? { newsletter: former.newsletter, moved: true } : null;
}

// Who may see what of the issues of a newsletter, asked here and nowhere else (EM-466, EM-467).
//
// - Anybody: what `openedBy` says is on, of the issues that `onWebSql` says are public. The page of an issue, its sharing image, its figures and every link to it are the reader's;
//   the lists, on the subscribe page and under an issue, are the archive's; the feed is its own, and holds whole issues whether the reader is on or not. Nothing is without the archive.
// - A signed-in member with access: any issue that has an address and was not deleted, as a preview (`issueForMember`).
// - The holder of a message: the edition it was sent with, by its own link (`public-email/web-version.ts`), which asks none of this.

export type Opened = { archive: boolean; reader: boolean; feed: boolean };
export function openedBy({ pages }: Pick<EmailNewsletterRow, 'pages'>): Opened {
  const { archive, reader, feed } = newsletterPagesSchema.parse(pages);
  return { archive, reader: archive && reader, feed: archive && feed };
}

export type PublicIssue = ShownPage & { id: string; slug: string; publishedAt: Date };
export type IssueShown = Omit<PublicIssue, 'publishedAt'> & { publishedAt: Date | null };
const shown = (row: SendingRow, reached: boolean): IssueShown => ({ id: row.id, slug: row.slug!, publishedAt: publishedAtOf(row), ...pageOf(row, reached) });

/** Those of `newsletter` that anybody may open. */
const publicSql = (newsletter: EmailNewsletterRow, slug: string | null): SQL => sql`from email_sendings s where s.newsletter_id = ${newsletter.id} and ${slug === null ? sql`true` : sql`s.slug = ${slug}`} and ${onWebSql}`;
const NEWEST = sql`order by coalesce(s.web_published_at, s.started_at) desc, s.id desc`;

const publicRows = async (db: Db, newsletter: EmailNewsletterRow, slug: string | null, limit: number, offset: number): Promise<PublicIssue[]> => {
  const { rows } = await db.execute<{ id: string }>(sql`select s.id ${publicSql(newsletter, slug)} ${NEWEST} limit ${limit} offset ${offset}`);
  const ids = rows.map(({ id }) => id);
  if (ids.length === 0) return [];
  // Read before the facts: one made private or corrected in between is left out or shown as it was, never the other way.
  const found = new Map((await db.select().from(emailSendings).where(sql`${emailSendings.id} = any(${sql.param(ids)}::text[])`)).map((row) => [row.id, row]));
  const facts = await pageFacts(db, ids);
  return ids.flatMap((id) => (found.has(id) && facts.get(id)?.onWeb ? [shown(found.get(id)!, facts.get(id)!.reached) as PublicIssue] : []));
};

/** What the subscribe page, an issue and the feed list: the newest first, as their pages show them. None while the archive is off. */
export const publicIssues = async (db: Db, newsletter: EmailNewsletterRow, { limit, offset = 0 }: { limit: number; offset?: number }): Promise<PublicIssue[]> => (openedBy(newsletter).archive ? publicRows(db, newsletter, null, limit, offset) : []);

/**
 * What `publicIssues` would answer, as a fingerprint that PostgreSQL makes: so that a feed is not made again while it is the same. Not of the whole row, which an issue on its way
 * changes each second. To keep something under it, read both in one repeatable-read transaction.
 */
export async function publicIssuesStamp(db: Db, newsletter: EmailNewsletterRow, limit: number): Promise<string> {
  if (!openedBy(newsletter).archive) return '';
  const { rows } = await db.execute<{ stamp: string }>(sql`select concat_ws(' ', s.id, md5(jsonb_build_array(s.slug, s.web, s.web_published_at, s.web_corrected_at, s.started_at, s.winner, coalesce(s.version, s.draft), ${reachedSql})::text)) as stamp ${publicSql(newsletter, null)} ${NEWEST} limit ${limit}`);
  return rows.map(({ stamp }) => stamp).join('\n');
}

/** The issue at an address of this newsletter, or null: there is none, it is private or was deleted, nothing of it was published, or the reader or the archive is off. All of them answer 404 alike. */
export const publicIssue = async (db: Db, newsletter: EmailNewsletterRow, slug: string): Promise<PublicIssue | null> => (openedBy(newsletter).reader ? ((await publicRows(db, newsletter, slug, 1, 0))[0] ?? null) : null);

/** The same, for whoever needs only to know which it is. */
export async function publicIssueId(db: Db, newsletter: EmailNewsletterRow, slug: string): Promise<string | null> {
  if (!openedBy(newsletter).reader) return null;
  return (await db.execute<{ id: string }>(sql`select s.id ${publicSql(newsletter, slug)}`)).rows[0]?.id ?? null;
}

/** ponytail: the 5,000 newest. An index of sitemaps when a newsletter has more. */
const ADDRESSES_MOST = 5_000;
/** The addresses of the pages that are public, for the sitemap, without their content. */
export async function publicAddresses(db: Db, newsletter: EmailNewsletterRow): Promise<{ slug: string; changedAt: Date }[]> {
  if (!openedBy(newsletter).reader) return [];
  const { rows } = await db.execute<{ slug: string; changed: string }>(sql`select s.slug, greatest(s.web_published_at, s.started_at, s.web_corrected_at) as changed ${publicSql(newsletter, null)} ${NEWEST} limit ${ADDRESSES_MOST}`);
  return rows.map(({ slug, changed }) => ({ slug, changedAt: new Date(changed) }));
}

/** EM-467: what a member with access is shown at an address, sent or not, private or not. Not one that was deleted. The caller has checked the access. */
export async function issueForMember(db: Db, newsletter: EmailNewsletterRow, slug: string): Promise<IssueShown | null> {
  const [row] = await db.select().from(emailSendings).where(and(eq(emailSendings.newsletterId, newsletter.id), eq(emailSendings.slug, slug), isNull(emailSendings.webRemovedAt)));
  return row ? shown(row, (await pageFacts(db, [row.id])).get(row.id)?.reached ?? false) : null;
}
