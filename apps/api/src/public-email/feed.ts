import { escapeHtml } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { canonicalJson, sha256 } from '../lib/crypto.js';
import { openedBy, publicAddresses, publicIssues, publicIssuesStamp, type PublicIssue } from '../services/email/issues.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { titleIn } from './newsletter-views.js';
import { addressOf, articlesOf, editionFor, editionsOf, type Room } from './reader.js';

/** The feed of a newsletter in one of its languages, and its sitemap (EM-469). Text that is made here: everything in it is escaped, and freed of what XML may not hold. */

const FEED_ISSUES = 25;

const xml = (text: string): string => escapeHtml(text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, ''));
const tag = (name: string, text: string, attributes = ''): string => `<${name}${attributes}>${xml(text)}</${name}>`;

/** Finished feeds, by everything they are made of: 25 long issues take a second of the processor. The oldest go first, past some 50 MB in all, a character taking two bytes at most. */
const finished = new Map<string, string>();
const making = new Map<string, Promise<string>>();
const KEPT_MOST = 25_000_000;
let kept = 0;
function keep(key: string, text: string): void {
  // Two may have made the same one.
  if (text.length > KEPT_MOST || finished.has(key)) return;
  finished.set(key, text);
  kept += text.length;
  for (const [one, { length }] of finished) {
    if (kept <= KEPT_MOST) break;
    finished.delete(one);
    kept -= length;
  }
}

/**
 * RSS 2.0, with whole issues. An issue without an edition in this language is there in the one its readers got. Null when the feed is off.
 *
 * An item is known by the ID of its issue and the language of the feed: no title, slug, domain or correction makes it a new one.
 */
export async function feed(ctx: AppContext, room: Room, language: string): Promise<string | null> {
  if (!openedBy(room.newsletter).feed) return null;
  const { newsletter, database, list, pages, brand, sender } = room;
  const keyOf = (stamp: string): string => sha256(canonicalJson([newsletter, database, list, pages, brand, sender, language, addressOf(ctx, room, '', language), stamp]));
  const key = keyOf(await publicIssuesStamp(ctx.db, newsletter, FEED_ISSUES));
  const known = finished.get(key) ?? making.get(key);
  if (known !== undefined) return known;
  // All who ask at once wait for one.
  const made = (async () => {
    // Its issues and the stamp it is kept under are read as of one instant: one that is published or withdrawn meanwhile is in both or in neither.
    const { stamp, issues } = await ctx.db.transaction(async (tx) => ({ stamp: await publicIssuesStamp(tx, newsletter, FEED_ISSUES), issues: await publicIssues(tx, newsletter, { limit: FEED_ISSUES }) }), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    const text = await compose(ctx, room, language, issues);
    keep(keyOf(stamp), text);
    return text;
  })();
  making.set(key, made);
  try {
    return await made;
  } finally {
    making.delete(key);
  }
}

async function compose(ctx: AppContext, room: Room, language: string, all: readonly PublicIssue[]): Promise<string> {
  const { newsletter, database, list, brand, pages } = room;
  const opened = openedBy(newsletter);
  const issues = all.flatMap((issue) => {
    const edition = editionFor(editionsOf(issue), [language], newsletter);
    return edition === null ? [] : [{ issue, edition }];
  });
  const articles = await articlesOf(ctx, room, issues.map(({ issue, edition }) => ({ edition: issue.content[edition]!, language: edition })));
  const items = issues.map(({ issue, edition }, at) => {
    const article = articles[at];
    return `<item>
${tag('title', titleIn(issue, edition, newsletter).text)}
${opened.reader ? `${tag('link', addressOf(ctx, room, `/${issue.slug}`, edition, { ref: 'feed' }))}\n` : ''}${tag('guid', `${issue.id}:${language}`, ' isPermaLink="false"')}
${tag('pubDate', issue.publishedAt.toUTCString())}
${issue.correctedAt ? `${tag('atom:updated', issue.correctedAt.toISOString())}\n` : ''}${article?.description ? `${tag('description', article.description)}\n` : ''}${article ? `${tag('content:encoded', article.html)}\n` : ''}</item>`;
  });
  const words = listWords(database, list, language);
  const own = newsletter.words[language];
  const changed = issues.map(({ issue }) => (issue.correctedAt ?? issue.publishedAt).getTime());
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
${tag('title', words.name)}
${tag('link', addressOf(ctx, room, pages.subscribe && list.public ? '' : '/feed.xml', language))}
<atom:link rel="self" type="application/rss+xml" href="${xml(addressOf(ctx, room, '/feed.xml', language))}"/>
${tag('description', own?.description || words.description || brand.name)}
${tag('language', language)}
${changed.length > 0 ? `${tag('lastBuildDate', new Date(Math.max(...changed)).toUTCString())}\n` : ''}${items.join('\n')}
</channel>
</rss>
`;
}

/** What may be found of a newsletter: its subscribe page and its issues, each at the address of its default language, where the others are named. Null while the archive is off, or when there is no page. */
export async function sitemap(ctx: AppContext, room: Room): Promise<string | null> {
  const { newsletter, list, pages } = room;
  if (!openedBy(newsletter).archive) return null;
  const issues = await publicAddresses(ctx.db, newsletter);
  const urls = [
    ...(pages.subscribe && list.public ? [`<url>${tag('loc', addressOf(ctx, room, '', newsletter.defaultLanguage))}</url>`] : []),
    ...issues.map(({ slug, changedAt }) => `<url>${tag('loc', addressOf(ctx, room, `/${slug}`, newsletter.defaultLanguage))}${tag('lastmod', changedAt.toISOString())}</url>`),
  ];
  if (urls.length === 0) return null;
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>
`;
}
