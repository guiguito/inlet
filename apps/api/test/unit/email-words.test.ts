import { describe, expect, it } from 'vitest';
import { alreadySubscribedEdition, canonicalLanguage, canonicalTimezone, confirmationEdition, fillWords, formatDate, formatList, formatMinutes, languageDirection, resolveLanguage, welcomeEdition, WORDS_LANGUAGES, wordsFor } from '@inlet/shared/email';
import { LINKS, render } from './email-fixtures.js';

function strings(value: object, path = ''): Array<[string, string]> {
  return Object.entries(value).flatMap(([key, one]) => (typeof one === 'string' ? [[path + key, one] as [string, string]] : strings(one as object, `${path}${key}.`)));
}
const places = (text: string) => [...text.matchAll(/\{\w+\}/g)].map((one) => one[0]);
const english = new Map(strings(wordsFor('en').words));

describe('EM-450: the words of 18 languages', () => {
  it('are English, French, Spanish, German, Italian, Portuguese, Dutch, Polish, Swedish, Danish, Norwegian, Finnish, Turkish, Japanese, Korean, Chinese, Arabic and Hindi', () => {
    expect(WORDS_LANGUAGES).toEqual(['en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'pl', 'sv', 'da', 'no', 'fi', 'tr', 'ja', 'ko', 'zh', 'ar', 'hi']);
  });

  it.each(WORDS_LANGUAGES)('%s has every string, the places of the English one, and its voice', (language) => {
    const own = strings(wordsFor(language).words);
    expect(own.map(([key]) => key)).toEqual([...english.keys()]);
    for (const [key, text] of own) {
      expect(text.trim(), key).toBe(text);
      expect(text, key).not.toBe('');
      // Foundations 20.6: no exclamation mark anywhere.
      expect(text, key).not.toMatch(/[!！¡]/);
      expect(new Set(places(text)), key).toEqual(new Set(places(english.get(key)!)));
      expect(text.replace(/\{\w+\}/g, ''), key).not.toMatch(/[{}]/);
    }
    // The footer is cut in two around the list.
    expect(places(wordsFor(language).words.footer.whySubscribed)).toEqual(['{list}']);
    // Real words: hardly any string is the English one.
    if (language !== 'en') expect(own.filter(([key, text]) => english.get(key) === text && text.length > 12)).toEqual([]);
  });

  it('each of the 18 languages has every new string of the subscribe page, and says a list, a sender and a number where English does', () => {
    const keys = ['headline', 'email', 'firstName', 'button', 'consent', 'trackingConsent', 'readers', 'latestIssues', 'thanksTitle', 'thanksBody', 'invalidAddress', 'leaveEmpty'];
    const said = WORDS_LANGUAGES.map((language) => wordsFor(language).words);
    for (const { subscribePage } of said) {
      expect(Object.keys(subscribePage).toSorted()).toEqual(keys.toSorted());
      expect([subscribePage.headline, subscribePage.consent, subscribePage.trackingConsent, subscribePage.readers].map((text) => places(text))).toEqual([['{list}'], ['{list}'], ['{sender}'], ['{count}']]);
      expect(subscribePage.invalidAddress).toContain('ada@example.com');
    }
    // Nobody's words are another's: Danish and Norwegian alone share a few.
    expect(new Set(said.map(({ subscribePage }) => subscribePage.trackingConsent)).size).toBe(18);
    expect(new Set(said.map(({ subscribePage }) => subscribePage.consent)).size).toBe(18);
  });

  it('each of the 18 languages has every string of the reader, and says a time and a date where English does', () => {
    const said = WORDS_LANGUAGES.map((language) => wordsFor(language).words.readerPage);
    for (const words of said) {
      expect(Object.keys(words)).toEqual(['readingTime', 'corrected', 'preview', 'otherLanguages', 'cardText', 'share', 'copyLink', 'copied', 'byEmail', 'moreIssues']);
      expect([places(words.readingTime), places(words.corrected)]).toEqual([['{time}'], ['{date}']]);
    }
    expect(new Set(said.map(({ preview }) => preview)).size).toBe(18);
  });

  it.each(WORDS_LANGUAGES)("%s: Inlet's own messages compile and render", (language) => {
    const list = 'Tides {{x}} \\{{y}} **& more**';
    const confirmation = render(confirmationEdition(language), { list_name: list }, { language, kind: 'confirmation' });
    expect(confirmation.subject).toContain(list);
    expect(confirmation.text).toContain(LINKS.confirm_url);
    const welcome = render(welcomeEdition(language), { list_name: list }, { language, kind: 'marketing' });
    expect(welcome.subject).toContain(list);
    expect(welcome.text).toContain(list);
    expect(welcome.text).toContain(LINKS.unsubscribe_url);
    const already = render(alreadySubscribedEdition(language, list), {}, { language, kind: 'service' });
    expect(already.subject).toContain(list.replace('\\', ''));
    expect(already.text).toContain(list);
    expect(already.html).toContain('Tides {{x}} \\{{y}} **&amp; more**');
  });

  it('writes the end of a pause as a date is said, on any day', () => {
    const until = (language: string) => fillWords(wordsFor(language).words.preferencesPage.pausedUntil, { date: formatDate(new Date('2027-01-08T12:00:00Z'), language) });
    // "al 8" is wrong in Italian, and "all'8" would be on every other day.
    expect(until('it')).toBe('Newsletter e annunci sono in pausa fino al giorno 8 gennaio 2027.');
    expect(until('de')).toContain('bis zum 8. Januar 2027');
  });

  it.each([['en', 'Wait 55 minutes, then try again.'], ['fr', 'Patientez 55 minutes, puis réessayez.'], ['pl', 'Prosimy odczekać 55 minut i spróbować ponownie.'], ['ja', '55 分ほど待ってから、もう一度お試しください。'], ['ar', 'مدة الانتظار: 55 دقيقة. يُرجى المحاولة من جديد بعدها.']])('says a wait in %s', (language, said) => {
    expect(fillWords(wordsFor(language).words.errors.tooManyWait, { time: formatMinutes(55, language) }).replace(/\u00a0/g, ' ')).toBe(said);
  });

  it('keeps French punctuation on the line of its word', () => {
    expect(strings(wordsFor('fr').words).filter(([, text]) => / [:;?!»]|« /.test(text))).toEqual([]);
  });

  it('fills its places once', () => {
    expect(fillWords('{list} for {email}, {other}', { list: '{email}', email: 'a@b.example' })).toBe('{email} for a@b.example, {other}');
  });
});

describe('EM-451: languages', () => {
  it.each([['fr-ca', 'fr-CA'], ['fr_CA', 'fr-CA'], ['ZH-hant-tw', 'zh-Hant-TW'], ['iw', 'he'], ['en-u-ca-buddhist', 'en'], ['no', 'no'], ['xx', null], ['', null], ['fr-ZZ', null], ['french', null], ['und', null], ['a'.repeat(50), null]])('%j is %j', (input, expected) => {
    expect(canonicalLanguage(input)).toBe(expected);
  });

  it.each([
    ['fr-CA', ['en', 'fr', 'fr-CA'], 'fr-CA'], ['fr-CA', ['en', 'fr'], 'fr'], ['fr-CA', ['en', 'fr-FR'], 'en'], ['zh-Hant-TW', ['en', 'zh', 'zh-Hant'], 'zh-Hant'], ['nb-NO', ['en', 'no'], 'no'], ['no', ['en', 'nb'], 'nb'], [null, ['fr'], 'en'], ['nonsense!', ['fr'], 'en'],
  ])('%j among %j reads %j', (wanted, available, expected) => {
    expect(resolveLanguage(wanted, available, 'en')).toBe(expected);
  });

  it('knows the direction, the dates and the lists of each', () => {
    expect(['ar', 'he', 'fa-IR', 'ur', 'en', 'ja', 'pa-Arab'].map(languageDirection)).toEqual(['rtl', 'rtl', 'rtl', 'rtl', 'ltr', 'ltr', 'rtl']);
    expect(formatDate(new Date('2026-12-23T23:30:00Z'), 'fr', 'Europe/Paris')).toBe('24 décembre 2026');
    expect(formatList(['A', 'B', 'C'], 'fr')).toBe('A, B et C');
  });

  it.each([['Europe/Paris', 'Europe/Paris'], ['europe/paris', 'Europe/Paris'], ['Asia/Kolkata', 'Asia/Kolkata'], ['UTC', 'UTC'], ['+02:00', null], ['Mars/Base', null], ['', null]])('timezone %j is %j', (input, expected) => {
    expect(canonicalTimezone(input)).toBe(expected);
  });
});
