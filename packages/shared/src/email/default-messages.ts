import type { Edition } from './blocks.js';
import { WORDS_LANGUAGES, wordsFor, fillWords, type WordsLanguage } from './words.js';

/** The messages Inlet writes itself, as content a team can edit (EM-454, EM-464). */

const LIST = '{{list_name}}';

/** What a list's confirmation message begins as. Of the kind `confirmation`. */
export function confirmationEdition(language: string): Extract<Edition, { format: 'blocks' }> {
  const { subject, body, button, expiry, ignore } = wordsFor(language).words.confirmationMessage;
  return {
    format: 'blocks',
    subject: fillWords(subject, { list: LIST }),
    preheader: '',
    blocks: [
      { type: 'text', text: fillWords(body, { list: `**${LIST}**` }) },
      { type: 'button', label: button, href: '{{confirm_url}}' },
      { type: 'text', text: `${expiry} ${ignore}` },
    ],
  };
}

/** In every language Inlet speaks: what a new list holds. */
export const confirmationContent = (): Record<WordsLanguage, Edition> =>
  Object.fromEntries(WORDS_LANGUAGES.map((language) => [language, confirmationEdition(language)])) as Record<WordsLanguage, Edition>;

/** What a list's welcome message begins as (EM-465). Of the kind `marketing`. */
export function welcomeEdition(language: string): Extract<Edition, { format: 'blocks' }> {
  const { subject, body } = wordsFor(language).words.welcomeMessage;
  return { format: 'blocks', subject: fillWords(subject, { list: LIST }), preheader: '', blocks: [{ type: 'text', text: fillWords(body, { list: `**${LIST}**` }) }] };
}

export const welcomeContent = (): Record<WordsLanguage, Edition> =>
  Object.fromEntries(WORDS_LANGUAGES.map((language) => [language, welcomeEdition(language)])) as Record<WordsLanguage, Edition>;

/**
 * What a person already subscribed receives when their address is given again (EM-462). Of the kind
 * `service`: it links to the preference centre, and its footer does too.
 */
export function alreadySubscribedEdition(language: string, list: string): Extract<Edition, { format: 'blocks' }> {
  const { subject, body, button } = wordsFor(language).words.alreadySubscribedMessage;
  // The name is the team's, and this content is compiled: its braces and stars are only characters.
  // A subject has no way to write a backslash before braces, so the name loses it there.
  const name = list.replace(/[\\`*~[\]{}]/g, '\\$&');
  return {
    format: 'blocks',
    subject: fillWords(subject, { list: list.replace(/\\*(\{[{%])/g, '\\$1') }),
    preheader: '',
    blocks: [
      { type: 'text', text: fillWords(body, { list: name }) },
      { type: 'button', label: button, href: '{{preferences_url}}' },
    ],
  };
}
