import { fillWords, formatDate, formatList, WORDS_LANGUAGES, wordsFor, type NewsletterAsks, type NewsletterPages, type SignUpPlacement } from '@inlet/shared/email';
import type { EmailDatabaseRow, EmailListRow, EmailNewsletterRow } from '../db/schema.js';
import type { PublicIssue } from '../services/email/issues.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import { html, say, type Html, type Page } from './page.js';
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
.empty{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.issues{list-style:none;margin:.5rem 0 0;padding:0}
.issues li{padding:.625rem 0}
.issues b{font-weight:600}
.issues time{display:block;font-size:.875rem}`;
const FRAMED_CSS = `
body{background:var(--surface)}
.page{max-width:none;padding:0}
main{border:0;border-radius:0;padding:1rem}`;

/** FR-153, EM-461: the frame says how tall it is, and nothing else, to whoever frames it. As it is laid out, so that it shrinks too. */
const heightScript = (slug: string): string =>
  `if(parent!==window){new ResizeObserver(function(){parent.postMessage({source:'inlet',type:'height',slug:'${slug}',height:Math.ceil(document.documentElement.getBoundingClientRect().height)},'*')}).observe(document.documentElement)}`;

const laidOut = ({ newsletter }: Shown, frame: Record<string, string> | undefined): Partial<Page> => (frame ? { css: CSS + FRAMED_CSS, frame, script: heightScript(newsletter.slug) } : { css: CSS });

/** In its own language. */
const nameOf = (language: string): string => ((WORDS_LANGUAGES as string[]).includes(language) ? wordsFor(language).words.name : (new Intl.DisplayNames([language], { type: 'language' }).of(language) ?? language));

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
};

/** Titles lead nowhere until the reader is there: Task 14 takes this away, and asks `pages.reader`. */
const READER_IS_THERE: boolean = false;

/** The page, and the embed when it has a `frame`. */
export function subscribe(shown: Shown, { placement, trackingKey, frame, typed, problem, status, readers, issues = [] }: More): Page {
  const { look, language, database, newsletter, pages, asks, lists } = shown;
  const { subscribePage: w, preferencesPage: p } = look.words;
  const own = newsletter.words[language] ?? {};
  const as = spokenIn(look, language);
  const list = listWords(database, lists[0], language);
  const description = own.description ? html`<p class="text"${as}>${own.description}</p>` : list.description ? html`<p class="text"${spokenIn(look, list.language)}>${list.description}</p>` : null;
  const wording = wordingOf(shown);
  const chosen = typed && newsletter.languages.includes(typed.language) ? typed.language : language;
  // An edition says its title in its subject, which may hold a tag that only a message fills.
  const title = (issue: PublicIssue): Html => {
    const subject = issue.content[language]?.subject;
    const translated = language !== newsletter.defaultLanguage && subject && !/\{[{%]/.test(subject);
    const words = html`<b${spokenIn(look, translated ? language : newsletter.defaultLanguage)}>${translated ? subject : issue.title}</b>`;
    return READER_IS_THERE ? html`<a href="/n/${newsletter.slug}/${issue.slug}">${words}</a>` : words;
  };
  return page(look, own.headline || fillWords(w.headline, { list: list.name }), html`${description}
${readers ? html`<p>${say(w.readers, { count: new Intl.NumberFormat(look.language).format(readers) })}</p>` : null}
${problem ? html`<p class="status" role="alert" id="problem">${problem}</p>` : null}
<form method="post" action="/n/${newsletter.slug}/subscribe?from=${placement}&amp;language=${language}" class="wide subscribe">${act('subscribe')}
<label class="field"><span>${w.email}</span><input type="email" name="email" value="${typed?.email ?? ''}" required maxlength="320" autocomplete="email" dir="ltr"${problem ? html` aria-invalid="true" aria-describedby="problem"` : null}></label>
${asks.firstName ? html`<label class="field"><span>${w.firstName}</span><input name="first_name" value="${typed?.firstName ?? ''}" maxlength="200" autocomplete="given-name" dir="auto"></label>` : null}
${asks.language && newsletter.languages.length > 1 ? html`<label class="field"><span>${p.language}</span><select name="language">${newsletter.languages.map((one) => html`<option value="${one}" lang="${one}"${one === chosen ? html` selected` : null}>${nameOf(one)}</option>`)}</select></label>` : null}
${asks.trackingConsent ? html`<label class="choice"><input type="checkbox" name="tracking" value="1"${typed?.tracking ? html` checked` : null}><span class="text"${own.trackingConsent ? as : null}>${wording.tracking}</span></label><input type="hidden" name="tracking_words" value="${trackingKey}">` : null}
<div class="empty" aria-hidden="true"><label>${w.leaveEmpty}<input name="homepage" tabindex="-1" autocomplete="off"></label></div>
<p class="note">${say(w.consent, { list: wording.names })}</p>
<p><button type="submit"${own.formButton ? as : null}>${own.formButton || w.button}</button></p>
</form>
${issues.length === 0 ? null : html`<section class="apart"><h2>${w.latestIssues}</h2>
<ul class="issues">${issues.map((issue) => html`<li>${title(issue)}<time datetime="${issue.publishedAt.toISOString()}">${formatDate(issue.publishedAt, look.language, newsletter.timezone)}</time></li>`)}</ul></section>`}`,
  { ...laidOut(shown, frame), index: !frame && !problem && !pages.noindex, ...(status ? { status } : {}) }, own.headline ? as : null);
}

/** EM-462: the same whoever the address belongs to. What it says is of the list. */
export const subscribed = (shown: Shown, frame: Record<string, string> | undefined): Page => {
  const { look, lists: [list] } = shown;
  const { subscribePage: w, preferencesPage: p } = look.words;
  return page(look, list.doubleOptIn ? p.checkInbox : w.thanksTitle, list.doubleOptIn ? html`` : html`<p>${w.thanksBody}</p>`, laidOut(shown, frame));
};
