import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { judgeGuard, type GuardLimits, type GuardPause, type GuardVerdict, type SendingDraft } from '@inlet/shared/email';
import type { Db } from '../../db/index.js';
import { emailActivity, type EmailDatabaseRow } from '../../db/schema.js';
import { Lru } from '../../lib/lru.js';
import { sumCounters } from './reports.js';
import { guardLimitsOf } from './reputation.js';
import type { SendingRow } from './sending-states.js';

/**
 * The guard on an issue or a campaign (EM-260 to EM-263): what it finds, and whether enough is known for a plan to go on by itself (EM-262).
 * It reads; the runner pauses and holds. One on the test connection is judged by its own simulated news (EM-202).
 */

/** EM-262. */
const HEARD_SHARE = 0.8;
const SILENT_AFTER_MS = 2 * 3_600_000;

/** EM-260: of the email database, or of the sending where it is stricter. */
export const strictest = (limits: GuardLimits, own: SendingDraft['guard'] | undefined): GuardLimits => ({ bouncePercent: Math.min(own?.bouncePercent ?? Infinity, limits.bouncePercent), complaintPercent: Math.min(own?.complaintPercent ?? Infinity, limits.complaintPercent) });

type Judged = Pick<SendingRow, 'id' | 'emailDatabaseId' | 'guardSince' | 'version'>;
type Account = { accepted: number; delivered: number; bouncedHard: number; complained: number; /** Delivered, bounced, or given up by the provider: something was heard. */ heard: number; /** When the last one was accepted, in milliseconds. */ lastAt: number | null };

const totalsOf = async (db: Db, { id, emailDatabaseId }: Judged) => (await sumCounters(db, sql`c.email_database_id = ${emailDatabaseId} and c.sending_id = ${id} and c.dimension = 'total'`))[0]!;

const BOUNCED = sql`m.bounce_class = 'hard' and m.state_reason is distinct from 'provider_list'`;
/** Accepted, and since the guard was told to begin again (EM-263): one sent once more by its last attempt. */
const accepted = ({ id, guardSince }: Judged): SQL => sql`m.sending_id = ${id} and m.accepted_at is not null${guardSince === null ? sql`` : sql` and greatest(m.accepted_at, m.last_attempt_at) >= ${guardSince.toISOString()}::timestamptz`}`;

/**
 * Counted from the messages, which reads all those of the sending, and again only when what is given in `moved` has changed.
 *
 * ponytail: 15 to 30 ms for a hundred thousand messages that PostgreSQL has in memory, once a second at most, while the news of a wave that is due keeps coming.
 */
const counted = new Lru<string, { moved: string; account: Account }>(500);
async function accountOf(db: Db, sending: Judged, what: 'guard' | 'news', moved: string, fresh = false): Promise<Account> {
  const key = `${what} ${sending.id} ${sending.guardSince?.getTime() ?? ''}`;
  const known = counted.get(key);
  if (known?.moved === moved && !fresh) return known.account;
  const { rows: [account] } = await db.execute<Account>(sql`
    select count(*)::float8 as accepted, count(m.delivered_at)::float8 as delivered, count(*) filter (where ${BOUNCED})::float8 as "bouncedHard", count(m.complained_at)::float8 as complained,
      count(*) filter (where m.delivered_at is not null or m.bounced_at is not null or m.state = 'failed')::float8 as heard,
      extract(epoch from max(greatest(m.accepted_at, m.last_attempt_at)))::float8 * 1000 as "lastAt" from email_messages m where ${accepted(sending)}`);
  counted.set(key, { moved, account: account! });
  return account!;
}

/** What the guard finds now: by the counters or, once somebody resumed, by the messages accepted since. `fresh` for a page, which shows what cannot pass a limit too. */
export async function guardOf(db: Db, database: EmailDatabaseRow, sending: Judged, fresh = false): Promise<GuardVerdict> {
  const limits = strictest(guardLimitsOf(database), sending.version?.guard);
  const totals = await totalsOf(db, sending);
  // Only another bounce, another complaint or another limit can pass one: what is accepted or delivered lowers both shares.
  return judgeGuard(sending.guardSince === null ? totals : await accountOf(db, sending, 'guard', `${totals.bouncedHard} ${totals.complained} ${limits.bouncePercent} ${limits.complaintPercent}`, fresh), limits);
}

export const crossed = ({ bounces, complaints }: GuardVerdict): boolean => bounces.crossed || complaints.crossed;

type News = { accepted: number; silent: number; lastAt: number | null };
/** EM-262: whether some were accepted, and enough of them heard of. */
export const heardEnough = ({ accepted: taken, silent }: Pick<News, 'accepted' | 'silent'>): boolean => taken > 0 && taken - silent >= taken * HEARD_SHARE;

/** EM-262: how many of the messages accepted, since a person resumed or confirmed it, nothing was heard of. */
export async function newsOf(db: Db, sending: Judged): Promise<News> {
  const { accepted: taken, delivered, bouncedHard, bouncedSoft, bouncedSuppressed, failed, attempted } = await totalsOf(db, sending);
  const account = await accountOf(db, sending, 'news', [taken, delivered, bouncedHard, bouncedSoft, bouncedSuppressed, failed, attempted].join(' '));
  return { accepted: account.accepted, silent: account.accepted - account.heard, lastAt: account.lastAt };
}

/** Of those attempted since then too, what the provider refused, and what nobody knows of; and whether one is still to be attempted, or again, those that wait for the morning too. */
async function notAccepted(db: Db, { id, guardSince }: Judged): Promise<{ failed: number; unknown: number; open: boolean }> {
  const { rows } = await db.execute<{ failed: number; unknown: number; open: boolean }>(sql`
    select exists (select 1 from email_messages where sending_id = ${id} and state in ('queued', 'sending') and sending_kind in ('issue', 'campaign')) as open,
      count(*) filter (where state = 'failed')::int as failed, count(*) filter (where state = 'unknown')::int as unknown from email_messages
    where sending_id = ${id} and state in ('failed', 'unknown')${guardSince === null ? sql`` : sql` and coalesce(last_attempt_at, state_at) >= ${guardSince.toISOString()}::timestamptz`}`);
  return rows[0]!;
}

/**
 * EM-262: whether a plan may go on by itself, once its last wave was handed over at `since`. A guard that hears nothing has not found nothing. `silent`: two
 * hours after the last message was accepted, too few were heard of. `refused`: none was accepted, and some should have been; while
 * one is still to be attempted, or sent again, it waits: in the night too, or a plan would release everybody before the first of them had left, and they would leave together in the morning. Where everybody was skipped there is nothing to hear, and it goes on.
 */
export async function mayContinue(db: Db, sending: Judged, since: Date, now = new Date()): Promise<{ verdict: 'yes' | 'wait' | 'silent' | 'refused'; accepted: number; silent: number; failed: number; unknown: number }> {
  const { lastAt, ...news } = await newsOf(db, sending);
  if (news.accepted === 0) {
    const { open, ...lost } = await notAccepted(db, sending);
    return { ...news, ...lost, verdict: open ? 'wait' : lost.failed + lost.unknown > 0 ? 'refused' : 'yes' };
  }
  const from = Math.max(since.getTime(), sending.guardSince?.getTime() ?? 0, lastAt ?? 0);
  return { ...news, failed: 0, unknown: 0, verdict: heardEnough(news) ? 'yes' : now.getTime() - from >= SILENT_AFTER_MS ? 'silent' : 'wait' };
}

const NAMED_MOST = 3;

/**
 * EM-263: what a person is told of a pause. A source is a domain written to, or the last import that brought the contact on a list; those are named
 * whose own share passes the limit, the most of it first, so that a mailbox provider that everybody uses is not blamed for being used.
 */
export async function pauseOf(db: Db, sending: Judged, verdict: GuardVerdict): Promise<GuardPause> {
  const measure = verdict.bounces.crossed ? 'bounces' : 'complaints';
  const [bad, of] = measure === 'bounces' ? [BOUNCED, sql`true`] : [sql`m.complained_at is not null`, sql`m.delivered_at is not null`];
  const { rows } = await db.execute<{ domain: string | null; import: string | null; count: number; of: number }>(sql`
    with judged as materialized (
      select m.recipient_domain as domain, coalesce(${bad}, false) as bad,
        (select r.import_id from email_consent_records r where r.contact_id = m.contact_id and r.import_id is not null order by r.created_at desc, r.id desc limit 1) as import
      from email_messages m where ${accepted(sending)} and ${of})
    select domain, import, count(*)::int as of, count(*) filter (where bad)::int as count from judged group by grouping sets ((domain), (import)) having count(*) filter (where bad) > 0 order by count desc, domain, import`);
  const over = rows.filter((row) => (row.count / row.of) * 100 > verdict[measure].limitPercent);
  const told = ({ crossed: passed, count, of: basis, limitPercent }: GuardVerdict['bounces']) => ({ crossed: passed, count, of: basis, limitPercent });
  return {
    bounces: told(verdict.bounces), complaints: told(verdict.complaints),
    domains: over.flatMap((row) => (row.domain === null ? [] : [{ domain: row.domain, count: row.count, of: row.of }])).slice(0, NAMED_MOST),
    imports: over.flatMap((row) => (row.import === null ? [] : [{ importId: row.import, count: row.count, of: row.of }])).slice(0, NAMED_MOST),
  };
}

/**
 * EM-263: what a copy leaves out so as not to be paused for the same reason: the imports the guard named when at least half of what it found came
 * from them, and otherwise the domains with them. From the activity, which keeps what each pause found. Null when it never paused it.
 */
export async function causeOf(db: Db, { id, emailDatabaseId }: Pick<SendingRow, 'id' | 'emailDatabaseId'>): Promise<{ imports: string[]; domains: string[] } | null> {
  const pauses = await db.select({ details: emailActivity.details }).from(emailActivity)
    .where(and(eq(emailActivity.emailDatabaseId, emailDatabaseId), eq(emailActivity.kind, 'sending_paused'), eq(emailActivity.subjectId, id), sql`${emailActivity.details} ->> 'by' = 'guard'`)).orderBy(desc(emailActivity.id));
  if (pauses.length === 0) return null;
  const [imports, domains] = [new Set<string>(), new Set<string>()];
  for (const { details } of pauses) {
    const found = details as unknown as GuardPause;
    for (const { importId } of found.imports) imports.add(importId);
    const all = (found.bounces.crossed ? found.bounces : found.complaints).count;
    if (found.imports.reduce((sum, { count }) => sum + count, 0) * 2 < all) for (const { domain } of found.domains) domains.add(domain);
  }
  return { imports: [...imports], domains: [...domains] };
}
