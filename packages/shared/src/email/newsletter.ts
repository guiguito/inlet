/** The addresses of issues (EM-470, Email Newsletters section 8). Pure. */

/** What `/n/{slug}/…` already serves: no issue takes one of these. */
export const RESERVED_ISSUE_SLUGS = ['embed', 'subscribe', 'feed.xml', 'sitemap.xml', 'image', 'icon', 'seen'];

/** The Latin letters that no decomposition gives a plain one. */
const SPELT: Record<string, string> = { œ: 'oe', æ: 'ae', ß: 'ss', ø: 'o', ł: 'l', đ: 'd' };

/**
 * A title as a slug: its Latin letters and digits, joined by `-`, 64 at most; `fallback` when it has none. A reserved
 * word gets `-issue`. Making it unique in its newsletter is the server's.
 */
export function slugOf(title: string, fallback: string): string {
  const slug = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[œæßøłđ]/g, (letter) => SPELT[letter]!).replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '');
  if (!slug) return fallback;
  return RESERVED_ISSUE_SLUGS.includes(slug) ? `${slug}-issue` : slug;
}
