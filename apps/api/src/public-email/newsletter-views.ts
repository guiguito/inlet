import { fillWords, formatDate, formatList, WORDS_LANGUAGES, wordsFor, type NewsletterAsks, type NewsletterPages, type SignUpPlacement } from '@inlet/shared/email';
import type { EmailDatabaseRow, EmailListRow, EmailNewsletterRow } from '../db/schema.js';
import { openedBy, type PublicIssue } from '../services/email/issues.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { Html, html, say, type Page } from './page.js';
import { act, page, spokenIn, type Look } from './views.js';

/** The subscribe page of a newsletter and its embed (EM-461 to EM-463), in the team's words where it wrote some, and else in Inlet's (EM-454). */

export type Shown = {
  look: Look;
  /** One of the newsletter's, which Inlet may not speak: its own words are then English. */
  language: string;
  database: EmailDatabaseRow;
  newsletter: EmailNewsletterRow;
  pages: NewsletterPages;
  asks: NewsletterAsks;
  /** Its own first, then those that joining it brings (EM-036). */
  lists: readonly [EmailListRow, ...EmailListRow[]];
  sender: string;
};

/** The words that a consent record keeps, as the page shows them. */
export function wordingOf({ look, language, database, newsletter, lists, sender }: Shown): { names: string; subscription: string; tracking: string } {
  const names = formatList(lists.map((list) => listWords(database, list, language).name), look.language);
  return { names, subscription: fillWords(look.words.subscribePage.consent, { list: names }), tracking: newsletter.words[language]?.trackingConsent || fillWords(look.words.subscribePage.trackingConsent, { sender }) };
}

const CSS = `
form.subscribe>*+*{margin-top:1.25rem}
.subscribe .choice{padding:0;min-height:1.75rem}
.empty{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}`;
const FRAMED_CSS = `
body{background:var(--surface)}
.page{max-width:none;padding:0}
main{border:0;border-radius:0;padding:1rem}`;

/** FR-153, EM-461: the frame says how tall it is, and nothing else, to whoever frames it. As it is laid out, so that it shrinks too. */
const heightScript = (slug: string): string =>
  `if(parent!==window){new ResizeObserver(function(){parent.postMessage({source:'inlet',type:'height',slug:'${slug}',height:Math.ceil(document.documentElement.getBoundingClientRect().height)},'*')}).observe(document.documentElement)}`;

const laidOut = ({ newsletter }: Shown, frame: Record<string, string> | undefined): Partial<Page> => (frame ? { css: CSS + FRAMED_CSS, frame, script: heightScript(newsletter.slug) } : { css: CSS + LIST_CSS });

/** In its own language. */
export const nameOf = (language: string): string => ((WORDS_LANGUAGES as string[]).includes(language) ? wordsFor(language).words.name : (new Intl.DisplayNames([language], { type: 'language' }).of(language) ?? language));

export const LIST_CSS = `
.issues{list-style:none;margin:.5rem 0 0;padding:0}
.issues li{padding:.625rem 0}
.issues a{display:inline-block;padding:.125rem 0}
.issues b{font-weight:600}
.issues time{display:block;font-size:.875rem}`;

/** What merge tags leave of a title, which no edition compiles. */
const untagged = (title: string): string => title.replace(/\{\{[^{}]*\}\}|\{%[^{}]*%\}/g, ' ').replace(/\s+/g, ' ').trim();
/** An edition in another language says its title in its subject, unless that holds a tag, which only a message fills. The title of an issue is in the default language. */
export function titleIn(issue: Pick<PublicIssue, 'title' | 'content'>, language: string, { name, defaultLanguage }: Pick<EmailNewsletterRow, 'name' | 'defaultLanguage'>): { text: string; language: string } {
  const subject = issue.content[language]?.subject;
  if (language !== defaultLanguage && subject && !/\{[{%]/.test(subject)) return { text: subject, language };
  return { text: untagged(issue.title) || name, language: defaultLanguage };
}

/** Issues by title and date, as links while the reader is on. */
export function issueList({ look, language, newsletter }: Pick<Shown, 'look' | 'language' | 'newsletter'>, heading: string, issues: readonly PublicIssue[]): Html | null {
  if (issues.length === 0) return null;
  const linked = openedBy(newsletter).reader;
  return html`<section class="apart"><h2>${heading}</h2>
<ul class="issues">${issues.map((issue) => {
    const title = titleIn(issue, language, newsletter);
    const words = html`<b${spokenIn(look, title.language)}>${title.text}</b>`;
    // In the language of this page, unless that is what the address says by itself.
    const wanted = language === newsletter.defaultLanguage || !issue.content[language] ? null : html`?language=${language}`;
    return html`<li>${linked ? html`<a href="/n/${newsletter.slug}/${issue.slug}${wanted}">${words}</a>` : words}<time datetime="${issue.publishedAt.toISOString()}">${formatDate(issue.publishedAt, look.language, newsletter.timezone)}</time></li>`;
  })}</ul></section>`;
}

/** JSON inside a script element: no character of it can end the element, or begin a comment. */
const jsonIn = (value: unknown): Html => new Html(JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, '0')}`));

export type Meta = {
  title: string; description: string; site: string;
  /** Whole addresses. */
  canonical: string; image: string;
  /** Each language with its address, the one for everybody else first. */
  languages: readonly (readonly [string, string])[];
  feed: { title: string; address: string } | null;
  article?: { publishedAt: Date | null; changedAt: Date | null; language: string; logo: string | null };
};
/** EM-469: what search engines, feed readers and sites that show a link read of a page. */
export const metaOf = ({ title, description, site, canonical, image, languages, feed, article }: Meta): Html => html`<meta name="description" content="${description}">
<link rel="canonical" href="${canonical}">
${languages.length > 1 ? html`${languages.map(([, address], at) => (at === 0 ? html`<link rel="alternate" hreflang="x-default" href="${address}">\n` : null))}${languages.map(([language, address]) => html`<link rel="alternate" hreflang="${language}" href="${address}">\n`)}` : null}${feed ? html`<link rel="alternate" type="application/rss+xml" title="${feed.title}" href="${feed.address}">\n` : null}<meta property="og:type" content="${article ? 'article' : 'website'}">
<meta property="og:site_name" content="${site}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">${article ? html`
<script type="application/ld+json">${jsonIn({
    '@context': 'https://schema.org', '@type': 'Article', headline: title, description, inLanguage: article.language, mainEntityOfPage: canonical, url: canonical, image,
    ...(article.publishedAt ? { datePublished: article.publishedAt.toISOString(), dateModified: (article.changedAt ?? article.publishedAt).toISOString() } : {}),
    author: { '@type': 'Organization', name: site }, publisher: { '@type': 'Organization', name: site, ...(article.logo ? { logo: { '@type': 'ImageObject', url: article.logo } } : {}) },
  })}</script>` : null}`;

/** What was typed, when the form is shown again with what is wrong. */
export type Typed = { email: string; firstName: string; language: string; tracking: boolean };
export type More = {
  placement: SignUpPlacement;
  /** `hashOf` the words of the box. */
  trackingKey: string;
  frame?: Record<string, string> | undefined;
  typed?: Typed;
  problem?: string;
  status?: number;
  readers?: number | null;
  issues?: readonly PublicIssue[];
  /** What led here, for the form to say: the parameters of its address, but for `from` and `language`. */
  trail?: string;
  /** `metaOf` it. */
  head?: Html;
};

/** The page, and the embed when it has a `frame`. */
export function subscribe(shown: Shown, { placement, trackingKey, frame, typed, problem, status, readers, issues = [], trail = '', head }: More): Page {
  const { look, language, database, newsletter, pages, asks, lists } = shown;
  const { subscribePage: w, preferencesPage: p } = look.words;
  const own = newsletter.words[language] ?? {};
  const as = spokenIn(look, language);
  const list = listWords(database, lists[0], language);
  const description = own.description ? html`<p class="text"${as}>${own.description}</p>` : list.description ? html`<p class="text"${spokenIn(look, list.language)}>${list.description}</p>` : null;
  const wording = wordingOf(shown);
  const chosen = typed && newsletter.languages.includes(typed.language) ? typed.language : language;
  return page(look, own.headline || fillWords(w.headline, { list: list.name }), html`${description}
${readers ? html`<p>${say(w.readers, { count: new Intl.NumberFormat(look.language).format(readers) })}</p>` : null}
${problem ? html`<p class="status" role="alert" id="problem">${problem}</p>` : null}
<form method="post" action="/n/${newsletter.slug}/subscribe?from=${placement}&amp;language=${language}${trail}" class="wide subscribe">${act('subscribe')}
<label class="field"><span>${w.email}</span><input type="email" name="email" value="${typed?.email ?? ''}" required maxlength="320" autocomplete="email" dir="ltr"${problem ? html` aria-invalid="true" aria-describedby="problem"` : null}></label>
${asks.firstName ? html`<label class="field"><span>${w.firstName}</span><input name="first_name" value="${typed?.firstName ?? ''}" maxlength="200" autocomplete="given-name" dir="auto"></label>` : null}
${asks.language && newsletter.languages.length > 1 ? html`<label class="field"><span>${p.language}</span><select name="language">${newsletter.languages.map((one) => html`<option value="${one}" lang="${one}"${one === chosen ? html` selected` : null}>${nameOf(one)}</option>`)}</select></label>` : null}
${asks.trackingConsent ? html`<label class="choice"><input type="checkbox" name="tracking" value="1"${typed?.tracking ? html` checked` : null}><span class="text"${own.trackingConsent ? as : null}>${wording.tracking}</span></label><input type="hidden" name="tracking_words" value="${trackingKey}">` : null}
<div class="empty" aria-hidden="true"><label>${w.leaveEmpty}<input name="homepage" tabindex="-1" autocomplete="off"></label></div>
<p class="note">${say(w.consent, { list: wording.names })}</p>
<p><button type="submit"${own.formButton ? as : null}>${own.formButton || w.button}</button></p>
</form>
${issueList(shown, w.latestIssues, issues)}`,
  { ...laidOut(shown, frame), icon: `/n/${newsletter.slug}/icon`, ...(head ? { head } : {}), index: !frame && !problem && !pages.noindex, ...(status ? { status } : {}) }, own.headline ? as : null);
}

/** EM-462: the same whoever the address belongs to. What it says is of the list. */
export const subscribed = (shown: Shown, frame: Record<string, string> | undefined): Page => {
  const { look, lists: [list] } = shown;
  const { subscribePage: w, preferencesPage: p } = look.words;
  return page(look, list.doubleOptIn ? p.checkInbox : w.thanksTitle, list.doubleOptIn ? html`` : html`<p>${w.thanksBody}</p>`, laidOut(shown, frame));
};
