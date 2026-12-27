import { and, desc, eq, isNull } from 'drizzle-orm';
import { completeLanguages, markdownToBlocks, type Content, type Edition } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { emailSendings, emailSubscriptions, type EmailDatabaseRow } from '../db/schema.js';
import { apiError } from '../lib/errors.js';
import { previewContent, readIn } from '../services/email/content.js';
import { pageFacts, pageOf, publishedAtOf } from '../services/email/issue-pages.js';
import { assertShowable, findIssue, publicIssues, type IssueShown } from '../services/email/issues.js';
import { editedNewsletter, type NewsletterPatch } from '../services/email/newsletters.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { subscribe } from './newsletter-views.js';
import { documentOf, type Page } from './page.js';
import { articlesOf, editionFor, editionsOf, reader, roomOf, shownOf, subscribable } from './reader.js';

/**
 * The pages and a message of a newsletter as they would be with words that are not saved yet (EM-486), made by the code that serves and sends them. HTML in an answer to a
 * member, and never a page of its own: the interface shows it in a frame that runs nothing. Nobody is counted.
 */

const LATEST = 6;
/** ponytail: the newest five, whose contents are read whole. Older ones say no more about how a page looks. */
const LOOKED_AT = 5;

/** Until an issue has an edition in that language. Long enough for the card in the middle. */
const SAMPLE = markdownToBlocks(`This is a sample, to show how your issues will look. Its text is in English in every language, and nobody receives it.

## What a page does with it

${'Your own issues take its place here as soon as one is written in this language. Everything around the text is as your readers will see it: the title, the date, the time it takes to read, the buttons and the cards. '.repeat(2)}

[CTA: A button looks like this -> https://example.com]

## And after that

${'The cards ask people to subscribe, and lead to your form. One stands in the middle of a long issue and one at its end. You choose their words, or leave them out. The words you leave empty are said by Inlet, in the language of the page. '.repeat(2)}`).blocks;
const sampleEdition: Edition = { format: 'blocks', subject: 'A first issue', preheader: 'What an inbox shows after the subject', blocks: SAMPLE };

export type PreviewAsk = { what: 'subscribe' | 'embed' | 'reader' | 'message'; language?: string | undefined; issueId?: string | undefined; /** EM-472: what the page of `issueId` would say. */ correction?: { title: string; content: Content } | undefined } & Omit<NewsletterPatch, 'slug' | 'embedding' | 'embedOrigins'>;

export async function previewNewsletter(ctx: AppContext, database: EmailDatabaseRow, id: string, { what, language: asked, issueId, correction, ...patch }: PreviewAsk) {
  const newsletter = await editedNewsletter(ctx, database, id, patch);
  const saved = await roomOf(ctx, newsletter);
  if (!saved) throw apiError('not_found', 'That newsletter does not exist.');
  const { name, description, senderId } = newsletter;
  // As a save would write it (EM-030).
  const room = { ...saved, list: { ...saved.list, name, description, senderId } };
  const language = asked ?? newsletter.defaultLanguage;
  /** Without what is for programs and the script: the frame runs none, and the button that needs it is shown all the same, as readers find it. */
  const document = ({ script: _, head: __, ...page }: Page): string => documentOf(page).text.replace(/(<button type="button" id="copy"[^>]*) hidden>/, '$1>');
  const plain = { sample: false, issue: null, message: null };

  if (what === 'subscribe' || what === 'embed') {
    const shown = await shownOf(ctx, room, language);
    if (what === 'embed') return { ...plain, language, html: document(subscribe(shown, { placement: 'embed', trackingKey: '', frame: {} })) };
    const readers = room.pages.readerCount ? Number(await ctx.db.$count(emailSubscriptions, and(eq(emailSubscriptions.listId, room.list.id), eq(emailSubscriptions.state, 'subscribed')))) : null;
    return { ...plain, language, html: document(subscribe(shown, { placement: 'subscribe_page', trackingKey: '', readers, issues: room.pages.latestIssues ? await publicIssues(ctx.db, newsletter, { limit: LATEST }) : [] })) };
  }

  const found = await issueToShow(ctx, database, id, issueId, language, what);
  const issue = correction ? { ...found, ...correction, correctedAt: new Date(ctx.now()) } : found;
  const shownIn = issueId === undefined ? language : (editionFor(editionsOf(issue, true), [language], newsletter) ?? language);
  const about = { sample: issue.id === '', issue: issue.id === '' ? null : { id: issue.id, name: issue.title }, language: shownIn };
  if (what === 'message') {
    const { html, subject, preheader, from } = await previewContent(ctx, readIn(database, { newsletter }), {
      kind: 'marketing', source: { content: issue.content }, language: shownIn, given: {}, listName: listWords(database, room.list, shownIn).name, senderId: newsletter.senderId ?? undefined, brandId: newsletter.brandId ?? undefined,
    });
    return { ...about, html, message: { subject, preheader, from } };
  }
  const [article] = await articlesOf(ctx, room, [{ edition: issue.content[shownIn]!, language: shownIn }]);
  // A correction that could not be published says where its mistakes are, and is not shown as a page without its text (EM-407).
  if (!article && correction) await assertShowable(ctx, ctx.db, database, newsletter, correction.content);
  const more = (await publicIssues(ctx.db, newsletter, { limit: LATEST + 1 })).filter((one) => one.id !== issue.id).slice(0, LATEST);
  return { ...about, message: null, html: document(reader(ctx, room, { issue, language: shownIn, article: article ?? null, preview: false, more, subscribable: subscribable(room), referrer: '' })) };
}

/** The one asked for, as it is written; else the newest that is whole in this language; else the sample, without an ID. */
async function issueToShow(ctx: AppContext, database: EmailDatabaseRow, newsletterId: string, issueId: string | undefined, language: string, as: 'reader' | 'message'): Promise<IssueShown> {
  const rows = issueId === undefined
    ? await ctx.db.select().from(emailSendings).where(and(eq(emailSendings.newsletterId, newsletterId), isNull(emailSendings.webRemovedAt), isNull(emailSendings.followsId))).orderBy(desc(emailSendings.createdAt), desc(emailSendings.id)).limit(LOOKED_AT)
    : [await findIssue(ctx.db, database.id, issueId)];
  if (issueId !== undefined && rows[0]!.newsletterId !== newsletterId) throw apiError('not_found', 'That issue is not of this newsletter.');
  const facts = await pageFacts(ctx.db, rows.map(({ id }) => id));
  for (const row of rows) {
    const { onWeb, reached } = facts.get(row.id) ?? { onWeb: false, reached: false };
    // Until its page is public, and as a message, what is written now, and not what was scheduled before.
    const shown = onWeb && as === 'reader' ? pageOf(row, reached) : { title: row.name, content: row.version && row.startedAt ? row.version.content : row.draft.content, correctedAt: null };
    if (issueId !== undefined || completeLanguages(shown.content).includes(language)) return { id: row.id, slug: row.slug ?? 'issue', publishedAt: publishedAtOf(row) ?? new Date(ctx.now()), ...shown };
  }
  return { id: '', slug: 'sample', title: sampleEdition.subject, content: { [language]: sampleEdition }, publishedAt: new Date(ctx.now()), correctedAt: null };
}
