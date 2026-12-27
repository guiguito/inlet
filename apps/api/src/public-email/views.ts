import { fillWords, formatDate, formatList, formatMinutes, languageDirection, WORDS_LANGUAGES, wordsFor, type Brand, type Words, type WordsLanguage } from '@inlet/shared/email';
import type { EmailContactRow, EmailDatabaseRow, EmailListRow } from '../db/schema.js';
import { listWords } from '../services/email/subscriptions-confirmation.js';
import type { ShownList } from './acts.js';
import { html, say, type Html, type Page } from './page.js';

/** What each public page shows, in Inlet's words and the team's (EM-450, EM-454). Every form posts to the page's own address. */

export type Look = { language: WordsLanguage; words: Words; brand: Brand };

export const act = (name: string) => html`<input type="hidden" name="act" value="${name}">`;
const button = (name: string, label: string, options: { quiet?: boolean; more?: Html } = {}): Html =>
  html`<form method="post" class="wide">${act(name)}${options.more ?? null}<button type="submit"${options.quiet ? html` class="quiet"` : null}>${label}</button></form>`;

/** The lists as a sentence names them: "A, B et C". */
export const namesOf = (lists: readonly EmailListRow[], database: EmailDatabaseRow, language: string): string => formatList(lists.map((list) => listWords(database, list, language).name), language);

/** The language of the team's words where the page speaks another: a screen reader then says them in theirs. */
export const spokenIn = (look: Look, language: string): Html | null => (language.split('-')[0] === look.language ? null : html` lang="${language}" dir="${languageDirection(language)}"`);

export const page = ({ language, brand }: Look, title: string, body: Html, more: Partial<Page> = {}, spoken: Html | null = null): Page => ({ language, brand, title, body: html`<h1${spoken}>${title}</h1>
${body}`, ...more });

export const problem = (look: Look, which: 'invalidLink' | 'notFound' | 'failed', status: number): Page =>
  page(look, look.words.errors[`${which}Title`], html`<p>${look.words.errors[`${which}Body`]}</p>`, { status });

/** A message that has no HTML, as a page. */
export const plainMessage = (look: Look, { subject, text }: { subject: string; text: string }, language: string): Page =>
  ({ ...look, title: subject, body: html`<div lang="${language}" dir="${languageDirection(language)}"><h1>${subject}</h1>
<p class="text">${text}</p></div>` });

/** How long to wait: a minute, or as many as it takes. */
export const waiting = ({ words: { errors }, language }: Look, seconds: number): string => (seconds <= 60 ? errors.tooManyBody : fillWords(errors.tooManyWait, { time: formatMinutes(Math.ceil(seconds / 60), language) }));
export const tooMany = (look: Look, seconds: number): Page => page(look, look.words.errors.tooManyTitle, html`<p>${waiting(look, seconds)}</p>`, { status: 429 });

// --- Unsubscribing ------------------------------------------------------------------------

/** EM-041: asks, and does nothing. `list` null leaves everything. */
export const askToLeave = (look: Look, list: string | null): Page => {
  const { unsubscribePage: w, preferencesPage: p } = look.words;
  return page(look, list === null ? p.leaveAllTitle : w.title, html`<p>${list === null ? p.leaveAllBody : say(w.question, { list })}</p>
${button('leave', list === null ? p.leaveAllButton : w.button)}`);
};

/** EM-044. */
export const hasLeft = (look: Look, shown: { list: string | null; everything: boolean; thanked: boolean; canUndo: boolean; ended?: readonly string[]; preferences: string | null }): Page => {
  const { unsubscribePage: w } = look.words;
  const reasons = [['too_many', w.reasons.tooMany], ['not_relevant', w.reasons.notRelevant], ['never_signed_up', w.reasons.neverSignedUp], ['other', w.reasons.other]] as const;
  const ended = html`${(shown.ended ?? []).map((id) => html`<input type="hidden" name="ended" value="${id}">`)}`;
  return page(look, w.doneTitle, html`${shown.everything ? html`<p>${w.doneAllBody}</p>` : shown.list === null ? null : html`<p>${say(w.doneBody, { list: shown.list })}</p>`}
${shown.canUndo ? button('undo', w.undo, { quiet: true, more: ended }) : null}
${shown.thanked
    ? html`<p class="status" role="status">${w.reasonThanks}</p>`
    : html`<form method="post">${act('reason')}${ended}
<fieldset><legend>${w.reasonTitle}</legend>
<div class="choices">${reasons.map(([value, label]) => html`<label class="choice"><input type="radio" name="reason" value="${value}" required><span>${label}</span></label>`)}</div>
</fieldset>
<p><button type="submit" class="quiet">${w.reasonSend}</button></p></form>`}
${shown.preferences ? html`<p class="end"><a href="${shown.preferences}">${w.managePreferences}</a></p>` : null}`);
};

export const undone = (look: Look, list: string | null, preferences: string | null): Page => {
  const { unsubscribePage: w, preferencesPage: p } = look.words;
  return page(look, list === null ? p.saved : p.title, html`${list === null ? null : html`<p class="status" role="status">${say(w.undone, { list })}</p>`}
${preferences ? html`<p class="end"><a href="${preferences}">${w.managePreferences}</a></p>` : null}`);
};

// --- The preference centre ------------------------------------------------------------------

type Preferences = {
  database: EmailDatabaseRow;
  contact: EmailContactRow | null;
  lists: readonly ShownList[];
  sender: string;
  saved?: boolean;
  failed?: boolean;
  /** Seconds, when only a part of the form was saved: the page shows which. */
  wait?: number;
};

const was = (name: string, value: string) => html`<input type="hidden" name="was.${name}" value="${value}">`;

/**
 * EM-040. Each choice carries what the page showed, so that only what the person touched is saved. A link whose
 * address is nobody's any more shows no name, no list and no address: it can only leave everything.
 */
export function preferences(look: Look, { database, contact, lists, sender, saved, failed, wait }: Preferences): Page {
  const { words, language } = look;
  const { preferencesPage: p } = words;
  const leaveAll = html`<h2>${p.leaveAllTitle}</h2>
<p class="note">${p.leaveAllBody}</p>
${button('leave', p.leaveAllButton, { quiet: true })}`;
  if (!contact) return page(look, p.title, html`<div class="end">${leaveAll}</div>`);

  const paused = contact.marketingPausedUntil && contact.marketingPausedUntil > new Date() ? contact.marketingPausedUntil : null;
  const row = ({ list, state }: ShownList) => {
    const own = listWords(database, list, language);
    const on = state === 'subscribed';
    const as = spokenIn(look, own.language);
    return html`<label class="choice"><input type="checkbox" name="list.${list.id}" value="1"${on ? html` checked` : null}><span><b${as}>${own.name}</b>${was(`list.${list.id}`, on ? '1' : '0')}
${own.description ? html`<small${as}>${own.description}</small>` : null}${state === 'pending' ? html`<small>${p.pending}</small>` : null}${on && !list.public ? html`<small>${p.leaveOnly}</small>` : null}</span></label>`;
  };
  const radio = (name: string, value: string, label: string | Html, checked: boolean) => html`<label class="choice"><input type="radio" name="${name}" value="${value}"${checked ? html` checked` : null}><span>${label}</span></label>`;
  // The one messages come in, whatever the browser asked this page for.
  const known = wordsFor(contact.language ?? database.defaultLanguage).language;
  return page(look, p.title, html`<p>${say(p.intro, { email: contact.address })}</p>
${saved ? html`<p class="status" role="status">${p.saved}</p>` : null}${failed ? html`<p class="status" role="alert">${words.errors.failedTitle} ${words.errors.failedBody}</p>` : null}${wait ? html`<p class="status" role="alert">${words.errors.tooManyTitle} ${waiting(look, wait)}</p>` : null}
<form method="post">${act('save')}
${lists.length === 0 ? null : html`<fieldset><legend>${p.listsTitle}</legend><div class="choices">${lists.map(row)}</div></fieldset>`}
<fieldset><legend>${p.pauseTitle}</legend>${was('pause', paused ? 'keep' : 'none')}
<div class="choices">${paused ? radio('pause', 'keep', say(p.pausedUntil, { date: formatDate(paused, language, contact.timezone ?? database.timezone) }), true) : null}${radio('pause', 'none', p.pauseNone, !paused)}${radio('pause', '30', p.pause30, false)}${radio('pause', '90', p.pause90, false)}</div>
</fieldset>
<fieldset><legend>${p.detailsTitle}</legend>
<label class="field"><span>${p.firstName}</span>${was('first_name', contact.firstName ?? '')}<input name="first_name" value="${contact.firstName ?? ''}" maxlength="200" autocomplete="given-name" dir="auto"></label>
<label class="field"><span>${p.language}</span>${was('language', known)}<select name="language" autocomplete="language">${WORDS_LANGUAGES.map((one) => html`<option value="${one}" lang="${one}"${one === known ? html` selected` : null}>${wordsFor(one).words.name}</option>`)}</select></label>
</fieldset>
<fieldset><legend>${p.trackingTitle}</legend>${was('tracking', contact.trackingChoice)}
<p>${say(p.trackingQuestion, { sender })}</p>
<div class="choices">${radio('tracking', 'granted', p.trackingAllow, contact.trackingChoice === 'granted')}${radio('tracking', 'refused', p.trackingRefuse, contact.trackingChoice === 'refused')}</div>
<p class="note">${p.trackingExplanation}</p><p class="note">${p.trackingWithdrawal}</p>
</fieldset>
<p class="end"><button type="submit">${p.save}</button></p>
</form>
<section class="apart">${leaveAll}</section>`);
}

// --- Confirming -----------------------------------------------------------------------------

/** `asked`: the words of the box for tracking that came ticked with the request (EM-463). Here is a box of its own, empty, since whoever ticked the first may have been anybody. */
export const confirming = (look: Look, state: 'open' | 'expired' | 'confirmed' | 'over' | 'asked', list: string, preferences: string | null, asked: { trackingWording: string | null; language: string | null } = { trackingWording: null, language: null }): Page => {
  const { confirmationPage: c, preferencesPage: p, unsubscribePage: u } = look.words;
  if (state === 'open') return page(look, c.title, html`<p>${say(c.body, { list })}</p>
${button('confirm', c.button, asked.trackingWording === null ? {} : { more: html`<label class="choice"><input type="checkbox" name="tracking" value="1"><span class="text"${spokenIn(look, asked.language ?? look.language)}>${asked.trackingWording}</span></label>` })}`);
  if (state === 'confirmed') return page(look, c.doneTitle, html`<p>${say(c.doneBody, { list })}</p>
${preferences ? html`<p class="end"><a href="${preferences}">${u.managePreferences}</a></p>` : null}`);
  if (state === 'asked') return page(look, c.title, html`<p class="status" role="status">${p.checkInbox}</p>`);
  return page(look, c.expiredTitle, html`<p>${c.expiredBody}</p>
${state === 'expired' ? button('again', c.expiredAgain) : null}`, { status: 410 });
};
