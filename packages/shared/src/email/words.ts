import { resolveLanguage } from './language.js';
import { ar } from './words/ar.js';
import { da } from './words/da.js';
import { de } from './words/de.js';
import { en } from './words/en.js';
import { es } from './words/es.js';
import { fi } from './words/fi.js';
import { fr } from './words/fr.js';
import { hi } from './words/hi.js';
import { it } from './words/it.js';
import { ja } from './words/ja.js';
import { ko } from './words/ko.js';
import { nl } from './words/nl.js';
import { no } from './words/no.js';
import { pl } from './words/pl.js';
import { pt } from './words/pt.js';
import { sv } from './words/sv.js';
import { tr } from './words/tr.js';
import { zh } from './words/zh.js';

/**
 * Everything Inlet itself says to a reader, in messages and on public pages (EM-450). One table per
 * language, and one type for all: a missing string does not build. `{list}`, `{sender}`, `{email}`,
 * `{date}` and `{time}` are places for `fillWords`; a test holds every language to the same ones.
 *
 * The voice is Foundations 20.6: plain words, present tense, no exclamation mark, and what to do next.
 */
export interface Words {
  /** The language's own name, for the choice of language. */
  name: string;
  footer: {
    /** `{list}`. */
    whySubscribed: string;
    /** `{sender}`. */
    whyService: string;
    unsubscribe: string;
    preferences: string;
    website: string;
    sentWithInlet: string;
  };
  /** EM-461 to EM-463: the subscribe page and the embed, where the team has no words of its own. */
  subscribePage: {
    /** `{list}`. */
    headline: string;
    email: string;
    firstName: string;
    button: string;
    /** `{list}`, with every list that joining brings (EM-036): beside the button, and the wording of the consent record. */
    consent: string;
    /** `{sender}`. Beside a box that starts empty. */
    trackingConsent: string;
    /** `{count}`, which stands apart so that no language has to agree with it. */
    readers: string;
    latestIssues: string;
    /** After the form, where the list asks nobody to confirm: whoever left it is asked all the same. */
    thanksTitle: string;
    thanksBody: string;
    invalidAddress: string;
    /** Beside the field that only programs fill, for whoever sees the page without its style. */
    leaveEmpty: string;
  };
  /** EM-466 to EM-468: an issue on the web. The title of its cards is the headline of the subscribe page, and their button its button. */
  readerPage: {
    /** `{time}`: "5 minutes". */
    readingTime: string;
    /** `{date}`. */
    corrected: string;
    /** To a signed-in member, above an issue that nobody else can open (EM-467). */
    preview: string;
    /** The name of a list of languages, for a screen reader. */
    otherLanguages: string;
    cardText: string;
    share: string;
    copyLink: string;
    copied: string;
    byEmail: string;
    moreIssues: string;
  };
  /** The message of EM-464, until the team writes its own. */
  confirmationMessage: {
    /** `{list}`. */
    subject: string;
    /** `{list}`. */
    body: string;
    button: string;
    /** A link lives seven days (EM-035). */
    expiry: string;
    ignore: string;
  };
  confirmationPage: {
    title: string;
    /** `{list}`, which may name several. */
    body: string;
    button: string;
    doneTitle: string;
    /** `{list}`. */
    doneBody: string;
    expiredTitle: string;
    expiredBody: string;
    /** The button of an expired link that asks for another message. */
    expiredAgain: string;
  };
  /** The message a person already subscribed receives (EM-462). */
  alreadySubscribedMessage: {
    /** `{list}`. */
    subject: string;
    /** `{list}`. */
    body: string;
    button: string;
  };
  /** EM-465: marketing, so its footer says who writes and how to leave. */
  welcomeMessage: {
    /** `{list}`. */
    subject: string;
    /** `{list}`. */
    body: string;
  };
  /** Customer Support SU-066: an email about a conversation that did not begin by email. Nothing that the person typed is in either. */
  supportMessage: {
    /** `{sender}`: the public name of the support database. */
    subject: string;
    /** `{sender}`. In the first one alone, on one line: where it comes from, where an answer goes, and that whoever did not write should not answer. */
    introduction: string;
    /** `{sender}`. In place of `subject`, to whom the line below is for. */
    openingSubject: string;
    /** `{sender}`. The same to whom the team wrote first, or whom a member added: they have written nothing. */
    opening: string;
  };
  /** Customer Support SU-125: the question at the foot of the email that solved a conversation, and the page its link opens, whose title after an answer is `subscribePage.thanksTitle`. */
  ratingPage: {
    question: string;
    /** The words of the link, under the question in the email. */
    link: string;
    yes: string;
    no: string;
    comment: string;
    saved: string;
    /** Too late, or another solution came after: nothing was recorded. */
    closedTitle: string;
    closedBody: string;
  };
  preferencesPage: {
    title: string;
    /** `{email}`. */
    intro: string;
    listsTitle: string;
    subscribed: string;
    notSubscribed: string;
    pending: string;
    /** Beside a list that is not public. */
    leaveOnly: string;
    /** After joining a list that asks for a confirmation. */
    checkInbox: string;
    pauseTitle: string;
    pauseNone: string;
    pause30: string;
    pause90: string;
    /** `{date}`. */
    pausedUntil: string;
    detailsTitle: string;
    firstName: string;
    language: string;
    trackingTitle: string;
    /** `{sender}`. */
    trackingQuestion: string;
    trackingExplanation: string;
    trackingAllow: string;
    trackingRefuse: string;
    /** EM-251: individual records are deleted within a day. */
    trackingWithdrawal: string;
    save: string;
    saved: string;
    leaveAllTitle: string;
    leaveAllBody: string;
    leaveAllButton: string;
  };
  unsubscribePage: {
    title: string;
    /** `{list}`. */
    question: string;
    button: string;
    doneTitle: string;
    /** `{list}`. */
    doneBody: string;
    doneAllBody: string;
    reasonTitle: string;
    reasons: { tooMany: string; notRelevant: string; neverSignedUp: string; other: string };
    reasonSend: string;
    reasonThanks: string;
    undo: string;
    /** `{list}`. */
    undone: string;
    managePreferences: string;
  };
  errors: {
    invalidLinkTitle: string;
    invalidLinkBody: string;
    notFoundTitle: string;
    notFoundBody: string;
    tooManyTitle: string;
    /** For a minute at most, and `{time}` for longer: "55 minutes". */
    tooManyBody: string;
    tooManyWait: string;
    failedTitle: string;
    failedBody: string;
  };
}

/** EM-455: a language that was not reviewed is withdrawn by removing its line here, and nothing else. */
const WORDS = {
  en,
  fr,
  es,
  de,
  it,
  pt,
  nl,
  pl,
  sv,
  da,
  no,
  fi,
  tr,
  ja,
  ko,
  zh,
  ar,
  hi,
} satisfies Record<string, Words> & { en: Words };

export type WordsLanguage = keyof typeof WORDS;
/** The languages Inlet speaks to readers. A content may be written in any other. */
export const WORDS_LANGUAGES = Object.keys(WORDS) as WordsLanguage[];

/** Inlet's words nearest to a language, English when it has none. */
export function wordsFor(language: string | null | undefined): { language: WordsLanguage; words: Words } {
  const nearest = resolveLanguage(language, WORDS_LANGUAGES, 'en') as WordsLanguage;
  return { language: nearest, words: WORDS[nearest] };
}

/** Fills the places of a string, once: what a value holds is not read again. Escaping is the caller's. */
export function fillWords(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{(\w+)\}/g, (place, name: string) => (Object.hasOwn(values, name) ? values[name]! : place));
}
