import { eq, inArray, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { SHARE_CHANNELS, SIGN_UP_PLACEMENTS, type SignUpPlacement } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailNewsletters, emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { Lru } from '../../lib/lru.js';
import { addDays } from '../analytics-query.js';
import { afterCommit, contextOf } from './contacts-transaction.js';
import { today } from './days.js';
import { listIssues } from './issues.js';
import { emailPublicUrl, ownAddress } from './public-url.js';
import { findNewsletter } from './sending-states.js';
import type { SubscriptionChange } from './subscriptions.js';

/**
 * What happens on the pages of newsletters (EM-480, EM-481): events counted by page, language, day and referring site, and never by whom. A request is answered first and noted
 * here in memory; every two seconds, and when the process stops, what was noted is added to `email_page_counters`. A crash loses those two seconds and no more.
 */

const COLUMNS = { views: 'views', presses: 'presses', buttonPresses: 'button_presses', shares: 'shares', signUps: 'sign_ups', confirmed: 'confirmed' } as const;
export type PageFigure = keyof typeof COLUMNS;
type Counts = Record<PageFigure, number>;
const NONE: Counts = { views: 0, presses: 0, buttonPresses: 0, shares: 0, signUps: 0, confirmed: 0 };

export type PageEvent = {
  newsletterId: string;
  issueId?: string | null | undefined;
  language: string;
  /** The page that was opened, what was pressed, or `share_` and the channel. */
  placement: string;
  /** `referrerOf` a request. */
  referrer?: string;
};

/** Of one newsletter in one day, the lines that may name a referrer. Past them it is `other`, so that nobody fills the table by inventing some. */
const REFERRED_MOST = 2_000;
/** Kept in memory while PostgreSQL does not answer. A line is of a page that exists, so few of them ever stand here. */
const NOTED_MOST = 50_000;

class Notes {
  waiting = new Map<string, Counts>();
  private readonly referred = new Lru<string, Set<string>>(1_000);

  add(day: string, { newsletterId, issueId, language, placement, referrer = '' }: PageEvent, figure: PageFigure): void {
    const place = [issueId ?? '', language, placement];
    let from = referrer;
    if (from !== '') {
      const whose = `${newsletterId} ${day}`;
      const known = this.referred.get(whose) ?? new Set();
      const line = JSON.stringify([...place, from]);
      if (!known.has(line) && known.size >= REFERRED_MOST) from = 'other';
      else known.add(line);
      this.referred.set(whose, known);
    }
    this.keep(JSON.stringify([newsletterId, ...place, from, day]), { ...NONE, [figure]: 1 });
  }

  keep(key: string, more: Counts): void {
    const held = this.waiting.get(key);
    if (held) for (const name of Object.keys(COLUMNS) as PageFigure[]) held[name] += more[name];
    else if (this.waiting.size < NOTED_MOST) this.waiting.set(key, { ...more });
  }
}

const notes = new WeakMap<AppContext, Notes>();
const notesOf = (ctx: AppContext): Notes => {
  let found = notes.get(ctx);
  if (!found) notes.set(ctx, (found = new Notes()));
  return found;
};

/** One more, on this day of the email database. Waits for nothing. */
export const notePage = (ctx: AppContext, database: Pick<EmailDatabaseRow, 'timezone'>, event: PageEvent, figure: PageFigure): void => notesOf(ctx).add(today(database), event, figure);

/** Writes what was noted: a pass of the worker, and the last act of a stop. */
export async function flushPageFigures(ctx: AppContext): Promise<void> {
  const own = notesOf(ctx);
  const taken = own.waiting;
  if (taken.size === 0) return;
  own.waiting = new Map();
  const rows = [...taken].map(([key, counts]) => {
    const [newsletter_id, issue_id, language, placement, referrer, day] = JSON.parse(key) as string[];
    return { newsletter_id, issue_id, language, placement, referrer, day, ...Object.fromEntries((Object.keys(COLUMNS) as PageFigure[]).map((name) => [COLUMNS[name], counts[name]])) };
  });
  const names = Object.values(COLUMNS).map((name) => sql.identifier(name));
  try {
    // One whose newsletter was deleted has nowhere to go.
    await ctx.db.execute(sql`
      insert into email_page_counters as c (newsletter_id, issue_id, language, placement, referrer, day, ${sql.join(names, sql`, `)})
      select f.newsletter_id, f.issue_id, f.language, f.placement, f.referrer, f.day, ${sql.join(names.map((name) => sql`f.${name}`), sql`, `)}
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as f (newsletter_id text, issue_id text, language text, placement text, referrer text, day date, ${sql.join(names.map((name) => sql`${name} int`), sql`, `)})
      join email_newsletters n on n.id = f.newsletter_id order by 1, 2, 3, 4, 5, 6
      on conflict (newsletter_id, issue_id, language, placement, referrer, day) do update set ${sql.join(names.map((name) => sql`${name} = c.${name} + excluded.${name}`), sql`, `)}`);
  } catch (error) {
    for (const [key, counts] of taken) own.keep(key, counts);
    throw error;
  }
}

// --- Where a visitor came from --------------------------------------------------------

/** The name of a public site. Not an address of a network, which may be that of a person. */
const SITE = /^(?=.{4,100}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/;
const REF = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** EM-480: `ref` of the address, else the host that the browser names, without its path. Empty for a page of ours, and for what is neither. */
export function referrerOf(ctx: AppContext, database: EmailDatabaseRow, request: FastifyRequest, ref: unknown): string {
  const own = typeof ref === 'string' ? ref.toLowerCase() : '';
  if (REF.test(own)) return own;
  const from = request.headers.referer;
  if (from === undefined || !URL.canParse(from)) return '';
  const host = new URL(from).hostname.toLowerCase();
  const ours = [request.hostname.toLowerCase(), ...[ownAddress(ctx), emailPublicUrl(ctx, database, '')].map((address) => new URL(address).hostname)];
  return SITE.test(host) && !ours.includes(host) ? host.replace(/^www\./, '') : '';
}

// --- Conversions ------------------------------------------------------------------------

const isPlacement = (placement: string | null | undefined): placement is SignUpPlacement => (SIGN_UP_PLACEMENTS as readonly string[]).includes(placement ?? '');

/**
 * EM-481: a sign-up is a conversion once the subscription is there: at once, or when it is confirmed, by the placement of its consent record. Once, since only a change is told here. Not of a list
 * that the newsletter's brings.
 */
export async function conversionListener(tx: Db, { database, list, to, proof, viaListId }: SubscriptionChange): Promise<void> {
  const { placement, issueId, language } = proof;
  if (to !== 'subscribed' || proof.source !== 'public_page' || viaListId !== null || !isPlacement(placement)) return;
  const [newsletter] = await tx.select({ id: emailNewsletters.id, defaultLanguage: emailNewsletters.defaultLanguage }).from(emailNewsletters).where(eq(emailNewsletters.listId, list.id));
  if (!newsletter) return;
  const ctx = contextOf(tx);
  afterCommit(tx, () => notePage(ctx, database, { newsletterId: newsletter.id, issueId, language: language ?? newsletter.defaultLanguage, placement }, 'confirmed'));
}

// --- Reading them (EM-481) -----------------------------------------------------------------

export const NEWSLETTER_REPORT_DAYS = [7, 30, 90, 365] as const;
const SITES_MOST = 50;
const ISSUES_MOST = 100;

/** The figures of the pages, the readers, and what each issue did by mail, over the last `days` days, today included. */
export async function readNewsletterReport(ctx: AppContext, database: EmailDatabaseRow, id: string, days: (typeof NEWSLETTER_REPORT_DAYS)[number]) {
  const { db } = ctx;
  const newsletter = await findNewsletter(db, database.id, id);
  const to = today(database, ctx.now());
  const from = addDays(to, 1 - days);
  const sums = sql.join((Object.entries(COLUMNS) as [PageFigure, string][]).map(([name, column]) => sql`coalesce(sum(c.${sql.identifier(column)}), 0)::float8 as ${sql.identifier(name)}`), sql`, `);
  const counted = async (value: ReturnType<typeof sql>, rest = sql``) =>
    (await db.execute<{ value: string } & Counts>(sql`select ${value} as value, ${sums} from email_page_counters c where c.newsletter_id = ${id} and c.day between ${from} and ${to} group by 1 ${rest}`)).rows;
  const most = (figure: string, count: number) => sql`order by sum(c.${sql.identifier(figure)}) desc, 1 limit ${count}`;
  const [totals, byDay, placements, byIssue, sites, daily, languages, now, mailed] = await Promise.all([
    counted(sql`''`),
    counted(sql`c.day::text`, sql`order by 1`),
    counted(sql`c.placement`, most('views', 100)),
    counted(sql`c.issue_id`, sql`having c.issue_id <> '' ${most('views', ISSUES_MOST)}`),
    counted(sql`c.referrer`, sql`having c.referrer <> '' ${most('views', SITES_MOST)}`),
    db.execute<{ day: string; gained: number; lost: number }>(sql`select d.day::text as day, d.subscribed::float8 as gained, (d.unsubscribed + d.removed)::float8 as lost from email_list_daily d where d.list_id = ${newsletter.listId} and d.day between ${from} and ${to} order by 1`),
    db.execute<{ language: string | null; readers: number }>(sql`select c.language, count(*)::float8 as readers from email_subscriptions s join email_contacts c on c.id = s.contact_id where s.list_id = ${newsletter.listId} and s.state = 'subscribed' group by 1 order by 2 desc, 1`),
    db.execute<{ readers: number }>(sql`select count(*)::float8 as readers from email_subscriptions s where s.list_id = ${newsletter.listId} and s.state = 'subscribed'`),
    listIssues(ctx, database, id, { archived: false }, { limit: ISSUES_MOST }),
  ]);
  // One that was deleted from the archive has figures, and is not in the list.
  const elsewhere = byIssue.map(({ value }) => value).filter((one) => !mailed.issues.some((issue) => issue.id === one));
  const names = new Map([...mailed.issues, ...(elsewhere.length === 0 ? [] : await db.select({ id: emailSendings.id, name: emailSendings.name }).from(emailSendings).where(inArray(emailSendings.id, elsewhere)))].map((one) => [one.id, one.name]));
  const pages = new Map(byIssue.map(({ value, ...figures }) => [value, figures]));
  const known = new Map(mailed.issues.map((issue) => [issue.id, issue]));
  const { value: _, ...total } = totals[0] ?? { value: '', ...NONE };
  const isShare = (placement: string): boolean => placement.startsWith('share_');
  return {
    newsletterId: id, days, range: { from, to, timezone: database.timezone },
    readers: { now: now.rows[0]!.readers, gained: daily.rows.reduce((sum, one) => sum + one.gained, 0), lost: daily.rows.reduce((sum, one) => sum + one.lost, 0), days: daily.rows, languages: languages.rows },
    pages: {
      total, days: byDay.map(({ value: day, ...figures }) => ({ day, ...figures })),
      placements: placements.filter(({ value }) => !isShare(value)).map(({ value: placement, ...figures }) => ({ placement, ...figures })),
      shares: SHARE_CHANNELS.map((channel) => ({ channel, shares: placements.find(({ value }) => value === `share_${channel}`)?.shares ?? 0 })),
      referrers: sites.map(({ value: referrer, views, signUps }) => ({ referrer, views, signUps })),
    },
    issues: [...new Set([...mailed.issues.filter(({ figures }) => figures !== null).map((one) => one.id), ...pages.keys()])].map((issueId) => ({
      id: issueId, name: names.get(issueId) ?? null, pages: pages.get(issueId) ?? NONE, mail: known.get(issueId)?.figures ?? null,
    })),
  };
}
