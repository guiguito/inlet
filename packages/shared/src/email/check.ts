import { bodyBytes, CONTENT_LIMITS, plainTextIsOlder, type Content, type Edition } from './blocks.js';
import { compileContent, type CompileContext, type CompiledContent } from './compile.js';
import { resolveLanguage } from './language.js';
import { alwaysHolds, largestBytes, outline } from './parts.js';
import type { CompiledTemplate } from './render.js';
import type { ContentProblem, MessageKind, ProblemCode } from './tags.js';

/**
 * The content rows of pre-flight (EM-440), on every language of a content. The rows that need a
 * connection, a domain, a sender or an audience are added by the services that hold them.
 */

export const CONTENT_CHECKS = ['subject', 'body', 'tags', 'unsubscribe', 'links', 'size', 'images', 'plain_text', 'languages', 'words'] as const;
export type ContentCheckName = (typeof CONTENT_CHECKS)[number];
export type CheckStatus = 'pass' | 'warning' | 'failure';

export interface CheckFinding {
  status: 'warning' | 'failure';
  /** The edition it concerns. */
  language: string;
  /** EM-617: version B's alone. */
  variant?: 'b';
  /** Where, as a problem of compiling says it. */
  path?: string;
  line?: number;
  column?: number;
  /** What is wrong and what to do, in a sentence or two. */
  message: string;
}
export interface ContentCheck {
  check: ContentCheckName;
  /** The worst of its findings; `pass` when there is none. */
  status: CheckStatus;
  findings: CheckFinding[];
}

export interface ContentCheckOptions extends Omit<CompileContext, 'language'> {
  defaultLanguage: string;
  /** How many people read each language, when the audience is known, to say how many get the default. */
  readers?: Readonly<Record<string, number>> | undefined;
}

export interface ContentCheckResult {
  checks: ContentCheck[];
  /** False when any check fails: the content cannot be sent. */
  sendable: boolean;
  /** What compiled, by language: what pre-flight and the send service go on with. */
  templates: Record<string, CompiledTemplate>;
}

export const SUBJECT_WARNING = 90;
export const SIZE_WARNING_BYTES = 95_000;
const IMAGE_SHARE_WARNING = 2 / 3;

const SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 't.co', 'tinyurl.com', 'goo.gl', 'ow.ly', 'is.gd', 'v.gd', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'tiny.cc', 't.ly', 'rb.gy',
  'shorturl.at', 'lnkd.in', 'bl.ink', 's.id', 'short.io', 'adf.ly', 'soo.gd', 'clck.ru', 'dub.sh', 'shorturl.gg',
]);

/** Phrases filters have learnt to distrust, in the languages most of them were learnt in. */
const DISTRUSTED = [
  '100% free', 'act now', 'risk free', 'risk-free', 'no obligation', 'click here now', 'double your income', 'earn money', 'extra income', 'cash bonus',
  'free money', 'guaranteed income', 'limited time only', 'make money fast', 'once in a lifetime', 'order now', 'this is not spam', 'you are a winner',
  'you have been selected', 'you won', 'dear friend', 'miracle cure', 'lowest price', 'no credit check',
  '100 % gratuit', 'agissez maintenant', 'gagnez de l’argent', "gagnez de l'argent", 'argent facile', 'félicitations, vous avez gagné', 'sans engagement de votre part',
  'garantiert gewinnen', 'geld verdienen', 'jetzt zuschlagen', 'sie haben gewonnen', 'gana dinero', 'actúe ahora', 'has ganado', 'dinero fácil', 'guadagna subito', 'hai vinto', 'ganhe dinheiro', 'você ganhou',
];

const CHECK_OF: Partial<Record<ProblemCode, ContentCheckName>> = {
  link_syntax: 'links', link_scheme: 'links', link_tag: 'links', image_address: 'images', html_too_large: 'size', body_too_large: 'size',
  unknown_block: 'body', block_place: 'body', html_not_allowed: 'body', html_unbalanced: 'body',
};

/** Whether an address leads to the machine it is opened on, or to one only its own network reaches. */
function isLocal(host: string): boolean {
  return /\.(?:localhost|local|internal|test)$/.test(host) || /^(?:0|127|10)\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host) || /^\[(?:::1?|::ffff:.*|f[cd][0-9a-f]{2}:.*|fe80:.*)\]$/.test(host) || !host.includes('.') && !host.startsWith('[');
}

const isEmptyEdition = (edition: Edition): boolean => (edition.format === 'blocks' ? edition.blocks.length === 0 : (edition.format === 'html' ? edition.html : edition.text).trim() === '');
/** EM-452: an edition is complete with a subject and a body, and only then is it sent. */
export const isCompleteEdition = (edition: Edition): boolean => edition.subject.trim() !== '' && !isEmptyEdition(edition);

/** The editions that are sent: the complete ones, and what a reader's language is matched with (EM-451). */
export const completeLanguages = (content: Content): string[] => Object.keys(content).filter((language) => isCompleteEdition(content[language]!));

export function checkContent(content: Content, options: ContentCheckOptions): ContentCheckResult {
  const findings = new Map<ContentCheckName, CheckFinding[]>(CONTENT_CHECKS.map((check) => [check, []]));
  const templates: Record<string, CompiledTemplate> = {};
  const { defaultLanguage, readers, ...context } = options;
  const complete = completeLanguages(content);

  for (const [language, edition] of Object.entries(content)) {
    const add = (check: ContentCheckName, status: 'warning' | 'failure', message: string, place: Pick<ContentProblem, 'path' | 'line' | 'column'> | null = null) =>
      findings.get(check)!.push({ status, language, ...(place ?? {}), message });
    // What is not sent is only said to be missing, below.
    if (!complete.includes(language) && language !== defaultLanguage) continue;

    if (edition.subject === '') add('subject', 'failure', 'The subject is empty. Write one.', { path: 'subject' });
    if (bodyBytes(edition) > CONTENT_LIMITS.bodyBytes) add('size', 'failure', 'The body is over 512 KiB. Shorten it.');
    const result = compileContent(edition, { ...context, language });
    if (!result.ok) {
      for (const { code, message, path, line, column } of result.problems) {
        add(CHECK_OF[code] ?? 'tags', 'failure', message, { path, ...(line === undefined ? {} : { line, column: column! }) });
      }
      if (isEmptyEdition(edition)) add('body', 'failure', 'The body is empty. Write one.');
      continue;
    }
    templates[language] = result.template;
    checkEdition(edition, result, context.kind, add);
  }

  const missing = (message: string, language = defaultLanguage, status: 'warning' | 'failure' = 'warning') => findings.get('languages')!.push({ status, language, message });
  if (!Object.hasOwn(content, defaultLanguage)) missing(`There is no edition in the default language, ${defaultLanguage}. Write it: everyone without an edition of their own receives it.`, defaultLanguage, 'failure');
  for (const [language, edition] of Object.entries(content)) {
    if (language === defaultLanguage || complete.includes(language)) continue;
    missing(`The ${language} edition has no ${edition.subject === '' ? 'subject' : 'body'}, so it is not sent. Its readers receive the ${defaultLanguage} one.`, language);
  }
  for (const [language, people] of Object.entries(readers ?? {})) {
    if (people === 0 || resolveLanguage(language, complete, '') !== '') continue;
    missing(`${people} ${people === 1 ? 'person reads' : 'people read'} ${language}, which has no complete edition: they receive the ${defaultLanguage} one.`, language);
  }

  const checks = CONTENT_CHECKS.map((check): ContentCheck => {
    const found = findings.get(check)!;
    return { check, status: worst(found), findings: found };
  });
  return { checks, sendable: checks.every((one) => one.status !== 'failure'), templates };
}

/** EM-617: what version B of a test is, whole. An edition it does not have takes no part in the test. */
export interface Variants {
  b: Content;
  /** The name it is sent under, when that is what differs. */
  senderNameB?: string | undefined;
}

/**
 * The same checks on both versions of a test. Only A must have the default language. What is wrong with both is said once, and
 * a language that one version lacks is named with its readers, who receive the other.
 */
export function checkVariants(content: Content, { b, senderNameB }: Variants, options: ContentCheckOptions): Omit<ContentCheckResult, 'templates'> & { templates: Record<'a' | 'b', Record<string, CompiledTemplate>> } {
  const { defaultLanguage, readers = {}, sender } = options;
  const [inA, inB] = [completeLanguages(content), completeLanguages(b)];
  const either = [...new Set([...inA, ...inB])];
  const first = checkContent(content, { ...options, readers: Object.fromEntries(Object.entries(readers).filter(([language]) => resolveLanguage(language, inB, '') === '')) });
  const second = checkContent(b, { ...options, readers: undefined, sender: { ...sender, name: senderNameB ?? sender.name }, defaultLanguage: inB.includes(defaultLanguage) ? defaultLanguage : (inB[0] ?? defaultLanguage) });

  const languages: CheckFinding[] = either.filter((language) => !inA.includes(language) || !inB.includes(language)).flatMap((language) => {
    const [lacking, other] = inA.includes(language) ? ['B', 'A'] : ['A', 'B'];
    const people = options.readers && Object.entries(readers).reduce((sum, [wanted, count]) => (resolveLanguage(wanted, either, defaultLanguage) === language ? sum + count : sum), 0);
    if (people === 0) return [];
    const who = people === undefined ? 'its readers receive' : people === 1 ? '1 person receives' : `${people} people receive`;
    return [{ status: 'warning' as const, language, message: `Version ${lacking} is not written in ${language}: ${who} version ${other} and ${people === 1 ? 'takes' : 'take'} no part in the test.` }];
  });
  // One begun in B alone: `first` does not see it.
  for (const [language, edition] of Object.entries(b)) {
    if (inB.includes(language) || Object.hasOwn(content, language)) continue;
    languages.push({ status: 'warning', language, variant: 'b', message: `The ${language} edition has no ${edition.subject.trim() === '' ? 'subject' : 'body'}, so it is not sent. Its readers receive the ${defaultLanguage} one.` });
  }
  if (inB.length === 0) languages.push({ status: 'failure', language: defaultLanguage, variant: 'b', message: 'Version B is not written. Write what differs from version A, in one language at least.' });
  else if (inA.length > 0 && !inA.some((language) => inB.includes(language))) languages.push({ status: 'failure', language: defaultLanguage, message: 'No language has both versions, so nobody would take part in the test. Write both in one language at least.' });

  const checks = first.checks.map(({ check, findings }, index): ContentCheck => {
    const said = new Set(findings.map((one) => JSON.stringify(one)));
    const all = check === 'languages'
      ? [...findings.filter((one) => one.status === 'failure' || !inB.includes(one.language)), ...languages]
      : [...findings, ...second.checks[index]!.findings.filter((one) => !said.has(JSON.stringify(one))).map((one) => ({ ...one, variant: 'b' as const }))];
    if (check === 'subject' && senderNameB?.trim() === '') all.push({ status: 'failure', language: defaultLanguage, variant: 'b', path: 'senderName', message: 'Version B has no sender name. Write the one to compare.' });
    return { check, status: worst(all), findings: all };
  });
  return { checks, sendable: checks.every((one) => one.status !== 'failure'), templates: { a: first.templates, b: second.templates } };
}

const worst = (findings: readonly CheckFinding[]): CheckStatus => (findings.some((one) => one.status === 'failure') ? 'failure' : findings.length > 0 ? 'warning' : 'pass');

type Add = (check: ContentCheckName, status: 'warning' | 'failure', message: string, place?: Pick<ContentProblem, 'path'>) => void;

function checkEdition(edition: Edition, { template, body, images }: CompiledContent, kind: MessageKind, add: Add): void {
  const subject = outline(template.subject);
  const length = [...outline(template.subject, undefined, (branches) => branches.reduce((longest, one) => (one.length > longest.length ? one : longest)))].length;
  if (length > SUBJECT_WARNING) add('subject', 'warning', `The subject has ${length} characters, and most inboxes show fewer than ${SUBJECT_WARNING}. Shorten it.`, { path: 'subject' });
  const letters = subject.replace(/\P{L}/gu, '');
  if (letters.length >= 5 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) add('subject', 'warning', 'The subject is all capitals, which filters distrust. Write it as a sentence.', { path: 'subject' });
  if (edition.format === 'blocks' && edition.preheader === '') add('subject', 'warning', 'There is no preheader: inboxes show the first words of the body after the subject. Write one.', { path: 'preheader' });
  if (edition.format !== 'blocks' && edition.preheader !== '') add('subject', 'warning', `The ${edition.format} format is sent as written, without the preheader${edition.format === 'html' ? '. Put it in your HTML' : ''}.`, { path: 'preheader' });

  const visible = outline(body, (ref, fallback) => fallback ?? ref);
  if (visible.trim() === '' && images.count === 0) add('body', 'failure', 'The body is empty once the layout is set aside. Write one.', { path: edition.format });

  if (edition.format === 'html') {
    // The parts a reader sees: an address in a comment or a style is not one. Only what no condition hides counts.
    if (kind === 'marketing') {
      if (!alwaysHolds(body, ['unsubscribe_url', 'preferences_url'])) add('unsubscribe', 'failure', 'No link lets every reader leave. Add a link to {{unsubscribe_url}} or {{preferences_url}}, outside any condition.', { path: 'html' });
      if (!alwaysHolds(body, ['postal_address'])) add('unsubscribe', 'failure', 'The postal address is missing. Add {{postal_address}}, outside any condition.', { path: 'html' });
    } else if (kind === 'service' && !alwaysHolds(body, ['preferences_url'])) {
      add('unsubscribe', 'failure', 'No link lets every reader change what they receive. Add a link to {{preferences_url}}, outside any condition.', { path: 'html' });
    }
  }
  const confirms = (parts: CompiledTemplate['text']) => alwaysHolds(parts, ['confirm_url']);
  if (kind === 'confirmation' && !(confirms(template.text) && (template.html === null || confirms(template.html)))) {
    add('links', 'failure', 'Nobody could confirm: add a link to {{confirm_url}} to the message and to its plain text, outside any condition.');
  }

  for (const { address } of template.links) {
    if (!/^https?:/i.test(address)) continue;
    const place = { path: edition.format };
    // As a browser reads it: 0x7f.1 and 2130706433 are 127.0.0.1.
    const host = URL.canParse(address) ? new URL(address).hostname.replace(/\.$/, '') : '';
    if (host === '') continue;
    if (isLocal(host)) add('links', 'failure', `${address} leads to this machine or its own network, where no reader is. Give its public address.`, place);
    else if (/^http:/i.test(address)) add('links', 'warning', `${address} is not encrypted. Use https if the site has it.`, place);
    if (SHORTENERS.has(host.replace(/^www\./, ''))) add('links', 'warning', `${address} goes through a public link shortener, which filters distrust. Link to the page itself.`, place);
  }

  if (template.html) {
    const size = largestBytes(template.html);
    if (size > SIZE_WARNING_BYTES) add('size', 'warning', `The message is ${Math.ceil(size / 1000)} KB. Gmail cuts what follows about 100 KB, and the unsubscribe link with it. Shorten it.`);
    if (images.withoutAlt > 0) add('images', 'warning', `${images.withoutAlt} of ${images.count} images ${images.withoutAlt === 1 ? 'has' : 'have'} no alternative text. Describe ${images.withoutAlt === 1 ? 'it' : 'each'} for readers who do not see it.`);
    // ponytail: heights are estimated from 70 characters a line, since nothing here lays a message out.
    const textHeight = Math.max(1, visible.length / 70) * 26;
    if (images.count > 0 && images.height / (images.height + textHeight) > IMAGE_SHARE_WARNING) add('images', 'warning', 'Images take more than two thirds of the message. Say in text what matters: many readers see no image.');
    if (/\bsrc="http:/i.test(outline(template.html))) add('images', 'warning', 'An image is loaded over plain HTTP, which mail clients may block. Use https.');
  }

  if (template.html && (('plainText' in edition ? edition.plainText : undefined) ?? visible).trim() === '') add('plain_text', 'failure', 'The plain-text part is empty. Add text, or alternative text to the images, or write it by hand.', { path: 'plainText' });
  if (plainTextIsOlder(edition)) add('plain_text', 'warning', 'The plain text was written by hand before the last change of the body. Update it, or remove it to have it derived.', { path: 'plainText' });

  const prose = `${subject}\n${outline(template.preheader)}\n${visible}`;
  const lower = prose.toLowerCase();
  const phrases = DISTRUSTED.filter((phrase) => new RegExp(`(?<![\\p{L}\\p{N}])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(lower));
  if (phrases.length > 0) add('words', 'warning', `Filters distrust ${phrases.slice(0, 5).map((one) => JSON.stringify(one)).join(', ')}. Say it another way.`);
  if (/[!！]{2,}|[?？]{3,}|[$€£]{2,}/.test(prose)) add('words', 'warning', 'Repeated punctuation such as !! or $$$ is what filters look for. Write each sign once.');
}
