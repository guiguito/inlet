import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { slugOf, type Content } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailNewsletters, emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { emailPublicUrl } from './public-url.js';
import { stateConflict, type SendingRow } from './sending-states.js';
import { withoutTest } from './variants.js';

/** The page of an issue (EM-466, EM-470, EM-476): its address, whether anybody may open it, and what it shows. Under what writes, copies and lists sendings. */

/**
 * EM-466, of a row `s`: something of it has reached a reader, who may pass its address on. Its first wave does, days before a plan ends, and one that was stopped after it
 * has readers too. What the test connection took reached nobody, so of that one only the end counts.
 */
export const reachedSql = sql`(s.state = 'sent' or exists (select 1 from email_recipients r where r.sending_id = s.id))`;

/** The same for whoever asks from the public pages: an issue anybody may open. One without an address, a follow-up, has no page. */
export const onWebSql = sql`(s.kind = 'issue' and s.public and s.slug is not null and s.web_removed_at is null and (s.web_published_at is not null or ${reachedSql}))`;

type Facts = { reached: boolean; onWeb: boolean };
export async function pageFacts(db: Db, ids: readonly string[]): Promise<Map<string, Facts>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.execute<Facts & { id: string }>(sql`select s.id, ${reachedSql} as reached, ${onWebSql} as "onWeb" from email_sendings s where s.id = any(${sql.param([...ids])}::text[])`);
  return new Map(rows.map(({ id, ...facts }) => [id, facts]));
}

export type ShownPage = { title: string; content: Content; /** EM-472: when its text was corrected, if what is shown was. */ correctedAt: Date | null };

/**
 * What its page shows. Until it has reached a reader, what was published on the web, or, for a member who looks at it, what would be sent. From then on what was sent, with the
 * version of a test that won and A until there is one, unless somebody has corrected the page since: a text published before is not what readers got.
 */
export function pageOf(row: SendingRow, reached: boolean): ShownPage {
  const { web, webCorrectedAt, startedAt } = row;
  const corrected = webCorrectedAt !== null && (!reached || startedAt === null || webCorrectedAt > startedAt);
  if (web !== null && (!reached || corrected)) return { ...web, correctedAt: webCorrectedAt };
  const { name, content } = withoutTest(row.version ?? row.draft, row.winner);
  return { title: name, content, correctedAt: null };
}
/** The date of its page: when it was published there, or began to be sent. */
export const publishedAtOf = ({ webPublishedAt, startedAt }: SendingRow): Date | null => webPublishedAt ?? startedAt;

export type IssuePage = {
  newsletterId: string; slug: string | null; public: boolean;
  /** Its page can be opened, if the newsletter has its reader and its archive on. */
  onWeb: boolean;
  address: string | null; /** Readers may hold it. */ addressFixed: boolean; timezone: string; publishedAt: Date | null; correctedAt: Date | null; removedAt: Date | null;
};

/** What a member is shown of the pages of these issues, by their ID. Of a campaign there is none. */
export async function issuePagesOf(ctx: AppContext, database: EmailDatabaseRow, rows: readonly SendingRow[]): Promise<Map<string, IssuePage>> {
  const issues = rows.filter(({ newsletterId }) => newsletterId !== null);
  if (issues.length === 0) return new Map();
  const newsletters = new Map((await ctx.db.select().from(emailNewsletters).where(inArray(emailNewsletters.id, [...new Set(issues.map(({ newsletterId }) => newsletterId!))]))).map((one) => [one.id, one]));
  const facts = await pageFacts(ctx.db, issues.map(({ id }) => id));
  return new Map(issues.flatMap((row) => {
    const [newsletter, { onWeb, reached } = { onWeb: false, reached: false }] = [newsletters.get(row.newsletterId!), facts.get(row.id)];
    // Deleted meanwhile.
    if (!newsletter) return [];
    return [[row.id, {
      newsletterId: newsletter.id, slug: row.slug, public: row.public, onWeb, address: row.slug === null ? null : emailPublicUrl(ctx, database, `/n/${newsletter.slug}/${row.slug}`), addressFixed: isAddressFixed(row), timezone: newsletter.timezone,
      publishedAt: onWeb ? publishedAtOf(row) : null, correctedAt: onWeb ? pageOf(row, reached).correctedAt : null, removedAt: row.webRemovedAt,
    }] as const];
  }));
}

// --- Addresses --------------------------------------------------------------------

const slugsOf = async (tx: Db, newsletterId: string): Promise<Set<string>> =>
  new Set((await tx.select({ slug: emailSendings.slug }).from(emailSendings).where(and(eq(emailSendings.newsletterId, newsletterId), isNotNull(emailSendings.slug)))).map(({ slug }) => slug!));

/** `stem`, else `stem-2`, whichever nobody has, 64 characters at most. */
export function firstFree(stem: string, taken: ReadonlySet<string>): string {
  let free = stem;
  for (let n = 2; taken.has(free); n += 1) free = `${stem.slice(0, 63 - String(n).length).replace(/-+$/, '')}-${n}`;
  return free;
}

/** The first free address made of a title, `issue` when it has no Latin letter. The caller holds the database, so that two never choose one. */
export const freeSlug = async (tx: Db, newsletterId: string, title: string): Promise<string> => firstFree(slugOf(title, 'issue'), await slugsOf(tx, newsletterId));

/** EM-470: that nobody has it. The caller holds the database. */
export async function assertSlugFree(tx: Db, newsletterId: string, slug: string): Promise<void> {
  if ((await slugsOf(tx, newsletterId)).has(slug)) throw apiError('name_conflict', `Another issue of this newsletter has the address ${slug}.`, [{ path: 'slug', code: 'name_conflict', message: 'Choose another one.' }]);
}

/** Whether readers may hold its address, though it is private or deleted by now: published on the web once, or in a message of a wave that was released. */
const isAddressFixed = ({ webPublishedAt, releasedPlace }: SendingRow): boolean => webPublishedAt !== null || releasedPlace > 0;

/** Before an issue takes `slug` or becomes public: a follow-up has no page, and an address that readers may hold stays. */
export async function assertPage(tx: Db, row: SendingRow, slug: string | null): Promise<void> {
  if (row.followsId !== null) throw stateConflict(row, 'have a page: it is a follow-up, and its readers open that of the issue it follows');
  if (slug === row.slug) return;
  if (isAddressFixed(row)) throw stateConflict(row, 'have another address: readers may hold this one');
  if (row.newsletterId !== null && slug !== null) await assertSlugFree(tx, row.newsletterId, slug);
}
