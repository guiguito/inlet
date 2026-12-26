import { and, eq, inArray } from 'drizzle-orm';
import { articleStyle, compileContent, completeLanguages, fillWords, formatDate, formatMinutes, newsletterAsksSchema, newsletterPagesSchema, RADIUS_PX, renderArticle, resolveLanguage, safeAddress, wordsFor, type Article, type Brand, type Edition, type NewsletterPages, type NewsletterWords, type ShareChannel, type SignUpPlacement } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { emailDatabases, emailLists, type EmailDatabaseRow, type EmailListRow, type EmailNewsletterRow } from '../db/schema.js';
import { canonicalJson, sha256 } from '../lib/crypto.js';
import { Lru } from '../lib/lru.js';
import { loadBrand } from '../services/email/brands.js';
import { imageSizes, senderOfList } from '../services/email/content.js';
import { openedBy, type IssueShown, type PublicIssue } from '../services/email/issues.js';
import { emailPublicUrl } from '../services/email/public-url.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { issueList, LIST_CSS, metaOf, nameOf, titleIn, type Shown } from './newsletter-views.js';
import { html, Html, say, type Page } from './page.js';
import { page, spokenIn, type Look } from './views.js';

/** An issue as a page (EM-466 to EM-469): for anybody, or, marked so, for a member of the team before it is sent. It works without its script, which counts presses and copies the link. */

/** What the pages of a newsletter have in common. */
export type Room = {
  newsletter: EmailNewsletterRow;
  database: EmailDatabaseRow;
  list: EmailListRow;
  pages: NewsletterPages;
  brand: Brand;
  sender: Awaited<ReturnType<typeof senderOfList>>;
};

/** What the pages of `newsletter` are made of, its own row or one with words that are not saved yet. Null once it is deleted. */
export async function roomOf(ctx: AppContext, newsletter: EmailNewsletterRow): Promise<Room | null> {
  const [row] = await ctx.db.select({ list: emailLists, database: emailDatabases }).from(emailLists).innerJoin(emailDatabases, eq(emailDatabases.id, emailLists.emailDatabaseId)).where(eq(emailLists.id, newsletter.listId));
  if (!row) return null;
  const sender = await senderOfList(ctx.db, row.database.id, newsletter.senderId);
  return { ...row, newsletter, sender, pages: newsletterPagesSchema.parse(newsletter.pages), brand: await loadBrand(ctx, ctx.db, row.database, newsletter.brandId, sender?.brandId ?? null) };
}
/** Whether its subscribe page and its embed are there for anybody. */
export const subscribable = ({ pages: on, list }: Room): boolean => on.subscribe && list.public;

/** What its subscribe page shows, in one of its languages. */
export async function shownOf(ctx: AppContext, { newsletter, list, database, sender, brand, pages }: Room, language: string): Promise<Shown> {
  const brought = list.alsoSubscribeTo.length === 0 ? [] : await ctx.db.select().from(emailLists).where(and(eq(emailLists.emailDatabaseId, database.id), inArray(emailLists.id, list.alsoSubscribeTo))).orderBy(emailLists.createdAt, emailLists.id);
  return { look: { ...wordsFor(language), brand }, language, database, newsletter, pages, asks: newsletterAsksSchema.parse(newsletter.asks), lists: [list, ...brought], sender: sender?.fromName ?? database.name };
}

// --- Articles ---------------------------------------------------------------------

/** By everything they are made of, so that nothing old is ever shown. ponytail: 60, some 2 MB each at the very most; by size if memory matters. */
const articles = new Lru<string, Article>(60);

/** The editions as articles, with the brand and the names of now (EM-453). Null for one that has a mistake, which only a draft has: tags of an attribute or a list that was deleted since are no mistake here. */
export async function articlesOf(ctx: AppContext, { newsletter, database, list, brand, sender }: Room, editions: readonly { edition: Edition; language: string }[]): Promise<(Article | null)[]> {
  const images = await imageSizes(ctx.db, database.id, Object.fromEntries(editions.map(({ edition }, at) => [String(at), edition])));
  const from = { name: sender?.fromName ?? database.name, address: sender?.fromAddress ?? '', replyTo: null, postalAddress: sender?.postalAddress ?? null };
  return editions.map(({ edition, language }) => {
    const listName = listWords(database, list, language).name;
    const key = sha256(canonicalJson([edition, language, listName, brand, from, images]));
    const known = articles.get(key);
    if (known) return known;
    const compiled = compileContent(edition, { kind: 'marketing', language, brand, sender: from, images });
    const article = compiled.ok ? renderArticle(compiled, listName) : null;
    if (article) articles.set(key, article);
    return article;
  });
}

/** The languages an issue can be read in. Those of a draft, for its team, before any is complete. */
export const editionsOf = (issue: IssueShown, preview = false): string[] => {
  const complete = completeLanguages(issue.content);
  return complete.length === 0 && preview ? Object.keys(issue.content) : complete;
};
/** EM-451: the nearest of the languages asked for, else the default one of the newsletter, else whichever there is. */
export const editionFor = (editions: readonly string[], wanted: readonly string[], { defaultLanguage }: EmailNewsletterRow): string | null =>
  wanted.map((one) => resolveLanguage(one, editions, '')).find(Boolean) ?? (editions.includes(defaultLanguage) ? defaultLanguage : (editions[0] ?? null));

/** What a person reads in a minute: 220 words, or 500 characters where words are not spaced. */
function minutesOf(text: string): number {
  const characters = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const words = text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, ' ').match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu)?.length ?? 0;
  return Math.max(1, Math.round(words / 220 + characters / 500));
}
const beginning = (text: string): string => (text.length <= 200 ? text : `${text.slice(0, 200).replace(/\s+\S*$/, '')}…`);

// --- Addresses ----------------------------------------------------------------------

/**
 * EM-469: the one address of an edition, whichever address or host it was opened at: with the slug the newsletter has now, on the link domain in use. The default language needs no parameter.
 * A slug or a domain that changes changes it at once, and the former slug redirects.
 */
export const addressOf = (ctx: AppContext, { newsletter, database }: Pick<Room, 'newsletter' | 'database'>, path: string, language: string, parameters: Record<string, string> = {}): string => {
  const query = new URLSearchParams({ ...(language === newsletter.defaultLanguage ? {} : { language }), ...parameters }).toString();
  return emailPublicUrl(ctx, database, `/n/${newsletter.slug}${path}${query ? `?${query}` : ''}`);
};

const shareLinks = (address: (ref: ShareChannel) => string, title: string): { channel: ShareChannel; href: string; name: string | null }[] => [
  { channel: 'x', name: 'X', href: `https://x.com/intent/post?${new URLSearchParams({ text: title, url: address('x') })}` },
  { channel: 'linkedin', name: 'LinkedIn', href: `https://www.linkedin.com/sharing/share-offsite/?${new URLSearchParams({ url: address('linkedin') })}` },
  { channel: 'email', name: null, href: `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(address('email'))}` },
];

// --- The page --------------------------------------------------------------------------

const css = (brand: Brand): string => {
  const radius = RADIUS_PX[brand.cornerRadius];
  return `${LIST_CSS}
.page{max-width:44rem}
header:has(.go){display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem 1rem}
.go{display:inline-block;min-height:2.75rem;padding:.625rem 1.25rem;font-weight:600;line-height:1.3;color:var(--on-accent);background:var(--accent);border:1px solid var(--accent);border-radius:${Math.min(radius, 12)}px;text-decoration:none}
.go:hover{text-decoration:underline}
.meta,.languages{color:color-mix(in srgb,var(--text) 80%,var(--surface));font-size:.9375rem}
.languages{display:flex;flex-wrap:wrap;gap:0 1rem;list-style:none;margin:.5rem 0 0;padding:0}
.languages a{display:inline-block;padding:.375rem 0}
.languages [aria-current]{color:var(--text);font-weight:600;text-decoration:none}
.article{margin-top:1.75rem;line-height:1.65;overflow-x:auto}
.article img{max-width:100%;height:auto}
.article>:first-child{margin-top:0}
.theirs h2,.theirs h3,.theirs h4{margin:1.5rem 0 0;line-height:1.3}
.theirs :is(table,tbody,tr,td):not(:has(th),table:has(th) *){display:block}
.theirs pre{white-space:pre-wrap}
.card{margin:2rem 0;padding:1.25rem 1.5rem 1.5rem;background:var(--soft);color:var(--on-soft);border-radius:${radius}px}
.card .go,.own .go{margin-top:.25rem}
.own{margin:2rem 0 0}
.shares{display:flex;flex-wrap:wrap;gap:.5rem;list-style:none;margin:.75rem 0 0;padding:0}
.shares li:has([hidden]){display:none}
.shares button,.shares a{display:inline-block;min-height:2.75rem;padding:.625rem 1rem;font:inherit;line-height:1.3;font-weight:600;color:var(--text);background:var(--surface);border:1px solid color-mix(in srgb,var(--text) 80%,var(--surface));border-radius:${Math.min(radius, 12)}px;text-decoration:none}
.shares a:hover{text-decoration:underline}
@media print{header .go,.card,.own,.apart,.languages{display:none}}
${articleStyle(brand)}`;
};

/** EM-480: tells that something was pressed, and what, and nothing of who did. */
const SCRIPT = `(function(){var a=document.getElementById('issue'),u=a.dataset.seen,copy=document.getElementById('copy');
function tell(what){if(navigator.sendBeacon)navigator.sendBeacon(u,JSON.stringify(Object.assign(what,{issue:a.dataset.issue})))}
document.addEventListener('click',function(e){var on=e.target.closest('[data-press]');if(on)tell(on.dataset.channel?{placement:'share_bar',channel:on.dataset.channel}:{placement:on.dataset.press})});
if(navigator.clipboard){copy.hidden=false;copy.addEventListener('click',function(){navigator.clipboard.writeText(copy.value).then(function(){document.getElementById('copied').textContent=copy.dataset.copied;tell({placement:'share_bar',channel:'copy'})})})}})()`;

export type Reading = {
  issue: IssueShown;
  language: string;
  /** Null: it has mistakes, which its editor shows. */
  article: Article | null;
  /** EM-467. */
  preview: boolean;
  more: readonly PublicIssue[];
  /** Whether the subscribe page is there to lead to. */
  subscribable: boolean;
  /** `referrerOf` this visit, for the form it may lead to. */
  referrer: string;
};

export function reader(ctx: AppContext, room: Room, { issue, language, article, preview, more, subscribable, referrer }: Reading): Page {
  const { newsletter, database, list, pages, brand } = room;
  const look: Look = { ...wordsFor(language), brand };
  const { readerPage: w, subscribePage: s } = look.words;
  const own: NewsletterWords = newsletter.words[language] ?? {};
  const [as, title] = [spokenIn(look, language), titleIn(issue, language, newsletter)];
  const editions = inOrder(editionsOf(issue, preview), newsletter);
  const path = `/${issue.slug}`;
  const canonical = addressOf(ctx, room, path, language);

  const toForm = (from: SignUpPlacement): string => `/n/${newsletter.slug}?${new URLSearchParams({ from, issue: issue.slug, language, ...(referrer ? { ref: referrer } : {}) })}`;
  const press = (from: SignUpPlacement, label: string | undefined): Html => html`<a class="go" data-press="${from}" href="${toForm(from)}"${label ? as : null}>${label || s.button}</a>`;
  const card = (on: boolean, from: SignUpPlacement, said: NewsletterWords['endCard']): Html | null => (!on || !subscribable ? null : html`<aside class="card"><h2${said?.title ? as : null}>${said?.title || fillWords(s.headline, { list: listWords(database, list, language).name })}</h2>
<p class="text"${said?.text ? as : null}>${said?.text || w.cardText}</p>
<p>${press(from, said?.button)}</p></aside>`);
  const middle = article && article.middle !== null ? card(pages.middleCard, 'middle_card', own.middleCard) : null;

  // In this language, else in the default one: Inlet has no words for it.
  const [button, spoken] = own.ownButton?.label && own.ownButton.url ? [own.ownButton, language] : [newsletter.words[newsletter.defaultLanguage]?.ownButton, newsletter.defaultLanguage];
  const leads = pages.ownButton && button?.label ? safeAddress(button.url, ['https:', 'http:']) : null;
  const date = (at: Date): Html => html`<time datetime="${at.toISOString()}">${formatDate(at, look.language, newsletter.timezone)}</time>`;
  const [before, after] = w.corrected.split('{date}');
  const part = (from: number, to?: number): Html => html`<div class="article${brandless(issue, language)}"${as}>${new Html(article!.html.slice(from, to))}</div>`;
  const shared = (ref: ShareChannel) => addressOf(ctx, room, path, language, { ref });

  const body = html`<article id="issue"${preview ? null : html` data-seen="/n/${newsletter.slug}/seen?language=${language}" data-issue="${issue.slug}"`}>
${preview ? html`<p class="status" role="status">${w.preview}</p>` : null}
<p class="meta">${issue.publishedAt ? html`${date(issue.publishedAt)} · ` : null}${say(w.readingTime, { time: formatMinutes(minutesOf(article?.text ?? ''), look.language) })}</p>
${issue.correctedAt ? html`<p class="meta">${before!}${date(issue.correctedAt)}${after!}</p>` : null}
${editions.length < 2 ? null : html`<nav aria-label="${w.otherLanguages}"><ul class="languages">${editions.map((one) => html`<li><a href="/n/${newsletter.slug}${path}?language=${one}" lang="${one}" hreflang="${one}"${one === language ? html` aria-current="page"` : null}>${nameOf(one)}</a></li>`)}</ul></nav>`}
${article === null ? null : middle === null ? part(0) : html`${part(0, article.middle!)}
${middle}
${part(article.middle!)}`}
</article>
${leads === null ? null : html`<p class="own"><a class="go" data-press="own_button" href="${leads}" rel="noopener"${spokenIn(look, spoken)}>${button!.label}</a></p>`}
${card(pages.endCard, 'end_card', own.endCard)}
${!pages.shareBar ? null : html`<section class="apart"><h2${own.shareBar ? as : null}>${own.shareBar || w.share}</h2>
<ul class="shares"><li><button type="button" id="copy" value="${shared('copy')}" data-copied="${w.copied}" hidden>${w.copyLink}</button></li>${shareLinks(shared, title.text).map(({ channel, href, name }) => html`<li><a href="${href}" rel="noopener" data-press="share_bar" data-channel="${channel}">${name ?? w.byEmail}</a></li>`)}</ul>
<p class="note" id="copied" role="status"></p></section>`}
${issueList({ look, language, newsletter }, w.moreIssues, more)}
${openedBy(newsletter).feed ? html`<p class="end"><a href="/n/${newsletter.slug}/feed.xml?language=${language}">RSS</a></p>` : null}`;

  return page(look, title.text, body, {
    css: css(brand), article: true, icon: `/n/${newsletter.slug}/icon`,
    bar: pages.subscribeButton && subscribable ? press('subscribe_button', own.subscribeButton) : html``,
    ...(preview ? {} : {
      shared: true, index: !pages.noindex, script: SCRIPT,
      head: metaOf({
        title: title.text, description: article?.description || beginning(article?.text ?? ''), site: brand.name, canonical, image: addressOf(ctx, room, '/image', language, { issue: issue.slug }),
        languages: editions.map((one) => [one, addressOf(ctx, room, path, one)] as const),
        feed: feedOf(ctx, room, language), article: { publishedAt: issue.publishedAt, changedAt: issue.correctedAt, language, logo: brand.logo?.url ?? null },
      }),
    }),
  }, spokenIn(look, title.language));
}

/** The team's own document has the look of the page; blocks have their own. */
const brandless = (issue: IssueShown, language: string): string => (issue.content[language]?.format === 'html' ? ' theirs' : '');
/** As the newsletter has them, the default one first, whose address is the one for everybody else; then those it does not have. */
export const inOrder = (languages: readonly string[], newsletter: EmailNewsletterRow): string[] => {
  const place = (one: string): number => (one === newsletter.defaultLanguage ? -1 : newsletter.languages.includes(one) ? newsletter.languages.indexOf(one) : Infinity);
  return languages.toSorted((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b)));
};
export const feedOf = (ctx: AppContext, room: Room, language: string): { title: string; address: string } | null =>
  openedBy(room.newsletter).feed ? { title: listWords(room.database, room.list, language).name, address: addressOf(ctx, room, '/feed.xml', language) } : null;
