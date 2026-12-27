import { z } from 'zod';
import { sanitizeText } from '../text.js';
import { languageSchema } from './contact.js';
import { safeAddress } from './links.js';

/**
 * Newsletters (EM-460 to EM-463, EM-468, EM-469): the switches and the words of their pages, what their form asks, and the
 * addresses of newsletters and of their issues (EM-470, Email Newsletters section 8). Pure.
 */

// --- Addresses ----------------------------------------------------------------

/** What `/n/{slug}/…` already serves: no issue takes one of these. */
export const RESERVED_ISSUE_SLUGS: readonly string[] = ['embed', 'subscribe', 'feed.xml', 'sitemap.xml', 'image', 'icon', 'seen'];

/** The Latin letters that no decomposition gives a plain one. */
const SPELT: Record<string, string> = { œ: 'oe', æ: 'ae', ß: 'ss', ø: 'o', ł: 'l', đ: 'd' };

/**
 * A title as a slug: its Latin letters and digits, joined by `-`, 64 at most; `fallback` when it has none. A reserved
 * word gets `-issue`: an issue's, unless others are given. Making it unique is the server's.
 */
export function slugOf(title: string, fallback: string, reserved: readonly string[] = RESERVED_ISSUE_SLUGS): string {
  const slug = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[œæßøłđ]/g, (letter) => SPELT[letter]!).replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '');
  if (!slug) return fallback;
  return reserved.includes(slug) ? `${slug}-issue` : slug;
}

/** Of `/n/{slug}`. */
export const newsletterSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, 'Lower-case letters, digits and -, 64 characters at most, beginning and ending with a letter or a digit.');
/** Of `/n/{newsletter}/{slug}`. */
export const issueSlugSchema = newsletterSlugSchema.refine((slug) => !RESERVED_ISSUE_SLUGS.includes(slug), 'This word is reserved: the pages of the newsletter use it. Choose another one.');

// --- What is on --------------------------------------------------------------------

/** Each switch of the pages, as it is when a newsletter is created (EM-460). */
export const NEWSLETTER_PAGES = {
  /** The four pages. */
  subscribe: true, archive: true, reader: true, feed: true,
  /** On the subscribe page (EM-461). */
  latestIssues: true, readerCount: false,
  /** On the reader (EM-468): in the bar at the top, in the middle, at the end, to share, and a button of the team's own. */
  subscribeButton: true, middleCard: true, endCard: true, shareBar: true, ownButton: false,
  /** EM-469: asks search engines to leave its pages out. */
  noindex: false,
};
/** EM-462, EM-463: what the form asks beside the address. The language is asked when somebody says so: with one language there is nothing to ask. */
export const NEWSLETTER_ASKS = { firstName: true, language: false, trackingConsent: false };

/** What leads from the reader to the form (EM-468), whose sign-ups say so: in the bar at the top, in the middle and at the end of an issue. */
export const SUBSCRIBE_PLACEMENTS = ['subscribe_button', 'middle_card', 'end_card'] as const;
/** Where a form stands that subscribes, or what led to it, as `/n/{slug}/subscribe?from=` says it (EM-034, EM-480). `form`: on another site, which is also what anything else is taken for. */
export const SIGN_UP_PLACEMENTS = ['subscribe_page', 'embed', 'form', ...SUBSCRIBE_PLACEMENTS] as const;
export type SignUpPlacement = (typeof SIGN_UP_PLACEMENTS)[number];

/** EM-480: how an issue is shared, which is also the `ref` of the link that is shared. */
export const SHARE_CHANNELS = ['copy', 'x', 'linkedin', 'email'] as const;
export type ShareChannel = (typeof SHARE_CHANNELS)[number];
/** What a page tells `POST /n/{slug}/seen`: a press that subscribes, one of the team's own button, or a share by its channel. Nothing else, and nothing of who pressed. */
export const pagePressSchema = z.union([
  z.strictObject({ placement: z.enum([...SUBSCRIBE_PLACEMENTS, 'own_button']), issue: z.string().max(64).optional() }),
  z.strictObject({ placement: z.literal('share_bar'), channel: z.enum(SHARE_CHANNELS), issue: z.string().max(64).optional() }),
]);
export type PagePress = z.infer<typeof pagePressSchema>;

type Switches = Record<string, boolean>;
const every = <S extends Switches, T extends z.ZodType>(defaults: S, make: (on: boolean) => T) => z.strictObject(Object.fromEntries(Object.entries(defaults).map(([name, on]) => [name, make(on)])) as Record<keyof S, T>);
const whole = <S extends Switches>(defaults: S) => every(defaults, (on) => z.boolean().default(on));
/** A change of some, without the defaults. */
const some = <S extends Switches>(defaults: S) => every(defaults, () => z.boolean().optional());

/** What is stored, with the default of a switch that came later. */
export const newsletterPagesSchema = whole(NEWSLETTER_PAGES);
export const newsletterAsksSchema = whole(NEWSLETTER_ASKS);
export type NewsletterPages = z.infer<typeof newsletterPagesSchema>;
export type NewsletterAsks = z.infer<typeof newsletterAsksSchema>;
export const newsletterPagesPatchSchema = some(NEWSLETTER_PAGES);
export const newsletterAsksPatchSchema = some(NEWSLETTER_ASKS);

// --- Its own words -----------------------------------------------------------------

const line = (max: number) => z.string().overwrite((value) => sanitizeText(value).replace(/\s+/g, ' ').trim()).max(max);
const lines = (max: number) => z.string().overwrite((value) => sanitizeText(value).replace(/\r\n?/g, '\n').trim()).max(max);
const card = z.strictObject({ title: line(200), text: lines(1_000), button: line(80) }).partial();

/** EM-454: the team's words in one language. What is left out or empty is said in Inlet's own. */
export const newsletterWordsSchema = z.strictObject({
  /** The subscribe page and the embed (EM-461). */
  headline: line(200), description: lines(2_000), formButton: line(80),
  /** EM-463: beside the box, and kept in the consent record as they were shown. */
  trackingConsent: lines(1_000),
  /** The reader (EM-468). */
  subscribeButton: line(80), middleCard: card, endCard: card, shareBar: line(200),
  ownButton: z.strictObject({ label: line(80), url: z.string().trim().max(2_000).refine((value) => safeAddress(value, ['https:', 'http:']) !== null, 'Give a whole address, such as https://example.com.') }),
}).partial();
export type NewsletterWords = z.infer<typeof newsletterWordsSchema>;
/** By canonical language tag. */
export const newsletterWordsByLanguageSchema = z.record(languageSchema, newsletterWordsSchema);
