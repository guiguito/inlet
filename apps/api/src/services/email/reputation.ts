import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import {
  clockOf, FREQUENCY_CAP, GMAIL_NOTICE, GMAIL_POSTMASTER_URL, GUARD, GUARD_MEASURES, judgeGuard, ledgerEffect, minutesOf, QUIET_HOURS_PROPOSED, REPUTATION, scoreReputation, type GuardFigures, type GuardLimits, type FrequencyCap, type GuardVerdict, type LedgerEffect, type QuietHours, type Reputation, type ReputationFigures,
} from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailDomains, emailIncidents, type EmailDatabaseRow } from '../../db/schema.js';
import { leastDaysInMonths } from '../../env.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { addDays } from '../analytics-query.js';
import { recordEmailActivity } from './activity.js';
import { capKept, capOf, nightKept, nightOf } from './cap.js';
import type { Figure } from './counters.js';
import { effectiveEmailRetention } from './databases.js';
import { dayStart, today, type DayRange } from './days.js';
import { statusOf } from './domain-inspection.js';
import { guardBack, guardCrossed } from './notices.js';
import { namesOf, ratesOf, sumCounters, within } from './reports.js';

/**
 * Deliverability (EM-260, EM-261, EM-270 to EM-272): the score of each sending domain and of the whole, the ledger, and the
 * guard on the transactional stream. Read from the counters, and from the messages of the last hour, which cannot have been
 * heard of yet. The test connection enters none of it (EM-202). What the figures mean is in `@inlet/shared/email`.
 */

const lastDays = (database: EmailDatabaseRow, days: number, now: number): DayRange => ({ from: addDays(today(database, now), 1 - days), to: today(database, now) });

// --- What DNS says ---------------------------------------------------------------

type Dns = ReputationFigures['dns'];
const UNJUDGED: Dns = { authenticated: null, dmarc: null };
/** A domain on two connections passes when it does on both: the one that fails sends mail too. */
const worse = (a: boolean | null, b: boolean | null): boolean | null => (a === false || b === false ? false : (a ?? b));
const together = (a: Dns, b: Dns): Dns => ({ authenticated: worse(a.authenticated, b.authenticated), dmarc: worse(a.dmarc, b.dmarc) });

/** The one place that reads what the last check of each domain found (EM-242). A domain nobody has looked at, and a lookup that failed, are unjudged. */
export async function dnsOf(db: Db, databaseId: string): Promise<Map<string, Dns>> {
  const rows = await db.select({ name: emailDomains.name, findings: emailDomains.dnsFindings }).from(emailDomains).where(eq(emailDomains.emailDatabaseId, databaseId));
  const found = new Map<string, Dns>();
  for (const { name, findings } of rows) {
    const status = (check: 'spf' | 'dkim' | 'dmarc'): boolean | null => {
      const said = findings ? statusOf(findings, check) : 'unknown';
      return said === 'unknown' ? null : said === 'pass';
    };
    const [spf, dkim] = [status('spf'), status('dkim')];
    const one: Dns = { authenticated: spf === false || dkim === false ? false : spf && dkim ? true : null, dmarc: status('dmarc') };
    found.set(name, together(found.get(name) ?? one, one));
  }
  return found;
}

// --- The figures of the score -----------------------------------------------------------

type Judged = Omit<ReputationFigures, 'dns'>;
type Group = { key: string; kind: string; stream: string };
/** What a line of the ledger is: each sending to many, and the transactional stream as one, whatever its templates. */
const SENDING = (table: 'c' | 'm') => sql.raw(`case when ${table}.stream = 'transactional' then '' else coalesce(${table}.sending_id, '') end`);
const KIND = (table: 'c' | 'm') => sql.raw(`case when ${table}.stream = 'transactional' then 'transactional' else ${table}.sending_kind::text end`);

/**
 * Messages not to judge yet, or that have not been heard of, by domain, sending and stream. Those accepted less than an hour ago are found by
 * the events of that hour, which their acceptance or the news of it wrote, so the whole log is not read; those neither
 * delivered nor bounced an hour later, given up by the provider included, by the index of states.
 */
async function unheard(db: Db, databaseId: string, since: string, by: 'domain' | 'sending'): Promise<{ recent: (Group & Judged)[]; undelivered: (Group & { n: number })[] }> {
  const keys = sql`${by === 'domain' ? sql`m.sender_domain` : SENDING('m')} as key, ${KIND('m')} as kind, m.stream::text as stream`;
  const real = sql`m.email_database_id = ${databaseId} and not m.on_test_connection and m.sending_kind not in ('test', 'diagnostic')`;
  const [recent, undelivered] = await Promise.all([
    db.execute<Group & Judged>(sql`
      select ${keys}, count(*)::float8 as accepted, count(m.delivered_at)::float8 as delivered, count(*) filter (where m.bounce_class = 'hard' and m.state_reason is distinct from 'provider_list')::float8 as "bouncedHard",
        count(m.complained_at)::float8 as complained, 0::float8 as undelivered, count(m.delivered_at) filter (where m.stream = 'marketing')::float8 as "marketingDelivered", count(m.unsubscribed_at) filter (where m.stream = 'marketing')::float8 as "marketingUnsubscribed"
      from (select distinct message_id from email_message_events where email_database_id = ${databaseId} and recorded_at > now() - interval '1 hour' and message_id is not null) e
        join email_messages m on m.id = e.message_id
      where ${real} and m.accepted_at > now() - interval '1 hour' group by 1, 2, 3`),
    db.execute<Group & { n: number }>(sql`
      select ${keys}, count(*)::float8 as n from email_messages m
      where ${real} and m.state in ('accepted', 'failed') and m.delivered_at is null and m.created_at > ${since}::timestamptz - interval '31 days' and m.accepted_at >= ${since}::timestamptz and m.accepted_at <= now() - interval '1 hour' group by 1, 2, 3`),
  ]);
  return { recent: recent.rows, undelivered: undelivered.rows };
}

const NOTHING: Judged = { accepted: 0, delivered: 0, bouncedHard: 0, complained: 0, undelivered: 0, marketingDelivered: 0, marketingUnsubscribed: 0 };
const add = (to: Judged, one: Judged, sign: 1 | -1 = 1): Judged => Object.fromEntries((Object.keys(NOTHING) as (keyof Judged)[]).map((name) => [name, to[name] + sign * one[name]])) as Judged;
const judgedOf = (row: Record<Figure, number>, stream: string): Judged => ({
  accepted: row.accepted, delivered: row.delivered, bouncedHard: row.bouncedHard, complained: row.complained, undelivered: 0,
  marketingDelivered: stream === 'marketing' ? row.delivered : 0, marketingUnsubscribed: stream === 'marketing' ? row.unsubscribed : 0,
});

/** The counters of 30 days without the last hour, by sending domain or by line of the ledger. An outcome is counted on the day it came, so a figure may be ahead of its messages by a few: never below zero. */
async function judgedBy(db: Db, database: EmailDatabaseRow, by: 'domain' | 'sending', now: number): Promise<Map<string, Judged & { kind: string }>> {
  const range = lastDays(database, REPUTATION.days, now);
  // Where the days of the counters begin, or messages would be undelivered that are not among the accepted.
  const since = dayStart(range.from, database.timezone).toISOString();
  const real = sql`${within(database.id, by === 'domain' ? 'sender_domain' : 'total', range)} and not c.on_test_connection`;
  const [rows, { recent, undelivered }] = await Promise.all([
    sumCounters(db, real, { key: by === 'domain' ? sql`c.value` : SENDING('c'), kind: KIND('c'), stream: sql`c.stream` }),
    unheard(db, database.id, since, by),
  ]);
  const found = new Map<string, Judged & { kind: string }>();
  const put = (key: string, kind: string, one: Judged, sign: 1 | -1 = 1) => found.set(key, { kind, ...add(found.get(key) ?? NOTHING, one, sign) });
  for (const row of rows) put(row.key, row.kind, judgedOf(row, row.stream));
  for (const row of recent) if (found.has(row.key)) put(row.key, row.kind, row, -1);
  for (const row of undelivered) if (found.has(row.key)) put(row.key, row.kind, { ...NOTHING, undelivered: row.n });
  for (const one of found.values()) for (const name of Object.keys(NOTHING) as (keyof Judged)[]) one[name] = Math.max(0, one[name]);
  return found;
}

export type DomainReputation = Reputation & { domain: string };

/** EM-270: the whole, and each domain that sent or is set up here, the busiest first. */
export async function readReputation(db: Db, database: EmailDatabaseRow, now = Date.now()): Promise<{ overall: Reputation; domains: DomainReputation[] }> {
  const [byDomain, dns] = await Promise.all([judgedBy(db, database, 'domain', now), dnsOf(db, database.id)]);
  const names = [...new Set([...byDomain.keys(), ...dns.keys()])].filter((name) => name !== '');
  const domains = names.map((domain) => ({ domain, ...scoreReputation({ ...(byDomain.get(domain) ?? NOTHING), dns: dns.get(domain) ?? UNJUDGED }) }));
  const sent = [...byDomain].filter(([, { accepted }]) => accepted > 0);
  // One line each, at its worst: of the domains that sent, and not of one that waits to be used.
  const overall = scoreReputation({ ...sent.reduce((sum, [, one]) => add(sum, one), NOTHING), dns: sent.map(([name]) => dns.get(name) ?? UNJUDGED).reduce(together, UNJUDGED) });
  return { overall, domains: domains.sort((a, b) => b.messages - a.messages || (a.domain < b.domain ? -1 : 1)) };
}

// --- The ledger (EM-271) --------------------------------------------------------------------

export type LedgerEntry = { sendingKind: string; sendingId: string | null; /** Of an issue or a campaign, unless it is deleted. */ sendingName: string | null; lastDay: string; effect: LedgerEffect; accepted: number; rates: { delivery: number | null; hardBounce: number | null; complaint: number | null; unsubscribe: number | null } };

/** Newest first: by the last day anything of it was accepted. */
export async function readLedger(db: Db, database: EmailDatabaseRow, now = Date.now()): Promise<LedgerEntry[]> {
  const range = lastDays(database, REPUTATION.days, now);
  const real = sql`${within(database.id, 'total', range)} and not c.on_test_connection`;
  const [judged, whole, days] = await Promise.all([
    judgedBy(db, database, 'sending', now),
    sumCounters(db, real, { sending: SENDING('c') }),
    db.execute<{ sending: string; day: string }>(sql`select ${SENDING('c')} as sending, max(c.day)::text as day from email_counters c where ${real} and c.accepted > 0 group by 1`),
  ]);
  const names = new Map<string, string>((await Promise.all((['issue', 'campaign'] as const).map((kind) => namesOf(db, database.id, kind, [...judged].filter(([, one]) => one.kind === kind).map(([id]) => id))))).flatMap((some) => [...some]));
  const last = new Map(days.rows.map(({ sending, day }) => [sending, day]));
  return whole
    .filter((row) => row.accepted > 0)
    .map((row): LedgerEntry => {
      const one = judged.get(row.sending)!;
      const rates = ratesOf(row);
      return { sendingKind: one.kind, sendingId: row.sending || null, sendingName: names.get(row.sending) ?? null, lastDay: last.get(row.sending) ?? range.to, effect: ledgerEffect(one), accepted: row.accepted, rates: { delivery: rates.delivery!.value, hardBounce: rates.hardBounce!.value, complaint: rates.complaint!.value, unsubscribe: rates.unsubscribe!.value } };
    })
    .sort((a, b) => (a.lastDay === b.lastDay ? b.accepted - a.accepted : a.lastDay < b.lastDay ? 1 : -1));
}

// --- The guard on the transactional stream (EM-260, EM-261, EM-264) ----------------------------

export const guardLimitsOf = (database: Pick<EmailDatabaseRow, 'guardBouncePercent' | 'guardComplaintPercent'>): GuardLimits => ({ bouncePercent: database.guardBouncePercent, complaintPercent: database.guardComplaintPercent });

/** The seven days of the guard: of one stream, or of one sending domain whatever the stream (EM-267). */
export async function guardFigures(db: Db, database: EmailDatabaseRow, of: { stream: EmailStream } | { domain: string }, now = Date.now()): Promise<GuardFigures> {
  const range = lastDays(database, GUARD.windowDays, now);
  const [row] = await sumCounters(db, 'domain' in of ? sql`${within(database.id, 'sender_domain', range)} and not c.on_test_connection and c.value = ${of.domain}` : sql`${within(database.id, 'total', range)} and not c.on_test_connection and c.stream = ${of.stream}::inlet_email_stream`);
  return row!;
}
type EmailStream = 'transactional' | 'service' | 'marketing';

export const readTransactionalGuard = async (db: Db, database: EmailDatabaseRow, now = Date.now()): Promise<GuardVerdict> => judgeGuard(await guardFigures(db, database, { stream: 'transactional' }, now), guardLimitsOf(database));

/**
 * EM-261: judges the transactional stream of every email database that used it lately, or whose guard is open. It announces, and
 * stops nothing. A pass of the worker, twice a minute.
 */
export async function watchTransactional(ctx: AppContext, stopping: () => boolean = () => false): Promise<void> {
  const due = await ctx.db.select().from(emailDatabases).where(or(
    // A day more than the window, since it is counted in each database's own days.
    sql`exists (select 1 from email_counters c where c.email_database_id = ${emailDatabases.id} and c.dimension = 'total' and c.day >= current_date - ${GUARD.windowDays}::int and c.stream = 'transactional' and not c.on_test_connection)`,
    sql`exists (select 1 from email_incidents i where i.email_database_id = ${emailDatabases.id} and i.kind = 'guard' and i.closed_at is null)`,
  ));
  for (const database of due) {
    if (stopping()) return;
    const verdict = await readTransactionalGuard(ctx.db, database, ctx.now());
    await ctx.db.transaction(async (tx) => {
      for (const measure of GUARD_MEASURES) {
        const { crossed, count, of, limitPercent } = verdict[measure];
        if (crossed) await guardCrossed(tx, database.id, { measure, count, messages: of, limitPercent });
        else await guardBack(tx, database.id, measure);
      }
    }).catch((error: unknown) => {
      // Deleted meanwhile.
      if ((error as { cause?: { code?: unknown } }).cause?.code !== '23503') throw error;
    });
  }
}

// --- Sending limits (`/limits`) --------------------------------------------------------------------

const clocks = (night: Readonly<QuietHours> | null) => night && { from: clockOf(night.from), to: clockOf(night.to) };

export const limitsView = (database: EmailDatabaseRow) => ({
  frequencyCap: capOf(database),
  quietHours: clocks(nightOf(database)),
  proposed: { frequencyCap: FREQUENCY_CAP.proposed, quietHours: clocks(QUIET_HOURS_PROPOSED)! },
  guard: { ...guardLimitsOf(database), defaults: { bouncePercent: GUARD.bounces.defaultPercent, complaintPercent: GUARD.complaints.defaultPercent }, maximums: { bouncePercent: GUARD.bounces.maxPercent, complaintPercent: GUARD.complaints.maxPercent }, minimums: { bounces: GUARD.bounces.minimum, complaints: GUARD.complaints.minimum }, windowDays: GUARD.windowDays },
});

export type LimitsPatch = {
  guard?: { [K in keyof GuardLimits]?: number | undefined } | undefined;
  /** Null: no cap, no quiet hours. */
  frequencyCap?: FrequencyCap | null | undefined;
  quietHours?: { from: string; to: string } | null | undefined;
};

const looser = (what: string) => apiError('insufficient_scope', `Only a signed-in Admin can loosen ${what}. An API key can make it stricter.`);

/** The matrix of 7.2: an Admin, and a key to make them stricter only (`cap.ts` says what that is). What a request repeats without changing is no change. */
export async function updateLimits(ctx: AppContext, databaseId: string, principal: Principal, patch: LimitsPatch): Promise<EmailDatabaseRow> {
  const byKey = principal.kind === 'credential';
  return ctx.db.transaction(async (tx) => {
    const [database] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, databaseId)).for('no key update');
    if (!database) throw apiError('email_database_not_found', 'That email database does not exist.');
    const set: Partial<typeof emailDatabases.$inferInsert> = {};
    const record = (kind: 'guard_limits_changed' | 'cap_changed' | 'quiet_hours_changed', before: unknown, after: unknown) => recordEmailActivity(tx, { databaseId, kind, principal, details: { before, after } });

    const guard = guardLimitsOf(database);
    const asked = { bouncePercent: patch.guard?.bouncePercent ?? guard.bouncePercent, complaintPercent: patch.guard?.complaintPercent ?? guard.complaintPercent };
    if (asked.bouncePercent !== guard.bouncePercent || asked.complaintPercent !== guard.complaintPercent) {
      if (byKey && (asked.bouncePercent > guard.bouncePercent || asked.complaintPercent > guard.complaintPercent)) throw looser('the guard');
      Object.assign(set, { guardBouncePercent: asked.bouncePercent, guardComplaintPercent: asked.complaintPercent });
      await record('guard_limits_changed', guard, asked);
    }

    const { frequencyCap: cap } = patch;
    const capped = capOf(database);
    if (cap !== undefined && (cap?.messages !== capped?.messages || cap?.days !== capped?.days)) {
      if (byKey && !capKept(capped, cap)) throw looser('the frequency cap');
      // EM-140: what has been deleted is not counted.
      const kept = leastDaysInMonths(effectiveEmailRetention(database, ctx.env.limits).messageMonths);
      if (cap !== null && cap.days > kept) {
        const message = `Messages are kept ${kept} days at the least, and the cap counts those it can still see. Look back ${kept} days at most, or keep messages longer first.`;
        throw apiError('setting_out_of_bounds', message, [{ path: 'frequencyCap.days', code: 'setting_out_of_bounds', message }]);
      }
      Object.assign(set, { capMessages: cap?.messages ?? null, capDays: cap?.days ?? null });
      await record('cap_changed', capped, cap);
    }

    if (patch.quietHours !== undefined) {
      const before = nightOf(database);
      const night = patch.quietHours && { from: minutesOf(patch.quietHours.from), to: minutesOf(patch.quietHours.to) };
      if (night?.from !== before?.from || night?.to !== before?.to) {
        if (byKey && !nightKept(before, night)) throw looser('quiet hours');
        Object.assign(set, { quietFrom: night?.from ?? null, quietTo: night?.to ?? null });
        await record('quiet_hours_changed', clocks(before), clocks(night));
      }
    }

    if (Object.keys(set).length === 0) return database;
    const [row] = await tx.update(emailDatabases).set({ ...set, updatedAt: new Date() }).where(eq(emailDatabases.id, databaseId)).returning();
    return row!;
  });
}

// --- `/deliverability` --------------------------------------------------------------------------------

export async function readIncidents(db: Db, databaseId: string, since: Date | null): Promise<{ id: string; kind: string; subject: string; figures: Record<string, unknown>; openedAt: Date; closedAt: Date | null }[]> {
  const { emailDatabaseId, ...columns } = { id: emailIncidents.id, emailDatabaseId: emailIncidents.emailDatabaseId, kind: emailIncidents.kind, subject: emailIncidents.subject, figures: emailIncidents.figures, openedAt: emailIncidents.openedAt, closedAt: emailIncidents.closedAt };
  return db.select(columns).from(emailIncidents).where(and(eq(emailDatabaseId, databaseId), since ? or(isNull(emailIncidents.closedAt), gt(emailIncidents.openedAt, since)) : isNull(emailIncidents.closedAt))).orderBy(desc(emailIncidents.openedAt)).limit(200);
}

export async function readDeliverability(ctx: AppContext, database: EmailDatabaseRow) {
  const now = ctx.now();
  const [reputation, ledger, guard, incidents] = await Promise.all([readReputation(ctx.db, database, now), readLedger(ctx.db, database, now), readTransactionalGuard(ctx.db, database, now), readIncidents(ctx.db, database.id, new Date(now - REPUTATION.days * 86_400_000))]);
  return { days: REPUTATION.days, minimumMessages: REPUTATION.minimumMessages, ...reputation, guard: { ...guard, windowDays: GUARD.windowDays }, ledger, incidents, notSeen: [{ provider: 'Gmail', message: GMAIL_NOTICE, url: GMAIL_POSTMASTER_URL }] };
}
