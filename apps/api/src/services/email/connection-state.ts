import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { emailConnections, emailDomains, type EmailConnectionRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { recordEmailActivity } from './activity.js';
import { MAILBOX_PROVIDERS } from './counters.js';
import { connectionProblem, connectionRecovered, domainProblem, domainRecovered, domainTroubleBefore, forgetDomainTrouble } from './notices.js';
import type { Reason } from './providers/contract.js';

/**
 * Whether a connection, or a domain on it, may send now, and what changes that by itself (EM-203, EM-211,
 * EM-224). What people do to a connection is in `connections.ts`.
 */

/** EM-224: this many unknown answers or failed connections in a row, and the connection tries one message at a time. */
export const FAILURES_TO_PAUSE = 10;
const PROBE_FIRST_MS = 30_000;
const PROBE_MOST_MS = 10 * 60_000;
/** How long a domain waits before a message tries it again, when the provider named no time. */
const DOMAIN_RETRY_MS = 60 * 60_000;

/** `probe`: one message at a time, until one is accepted. */
export type Gate = 'open' | 'probe' | 'closed';

export function gateOf(connection: Pick<EmailConnectionRow, 'state' | 'pausedBy' | 'pausedUntil' | 'consecutiveFailures'>, now = Date.now()): Gate {
  if (connection.state === 'ready' || connection.state === 'limited') return 'open';
  const over = connection.pausedUntil !== null && connection.pausedUntil.getTime() <= now;
  return connection.state === 'paused' && connection.pausedBy === 'provider' && over && connection.consecutiveFailures >= FAILURES_TO_PAUSE ? 'probe' : 'closed';
}

/** Whether it takes a message now, to send at once or when a pause that has an end is over. */
export const takesMessages = ({ state, pausedUntil }: Pick<EmailConnectionRow, 'state' | 'pausedUntil'>): boolean => state === 'ready' || state === 'limited' || (state === 'paused' && pausedUntil !== null);

/**
 * EM-203: refuses what is asked for now on a connection nobody can say will send again: one that fails,
 * or that is paused without an end. One paused until a known time, for its quota or an outage, takes the
 * message, which waits: a receipt asked for during an outage must not be lost.
 */
export function assertConnectionReady(connection: Pick<EmailConnectionRow, 'name' | 'state' | 'stateReasons' | 'pausedBy' | 'pausedUntil'>): void {
  if (takesMessages(connection)) return;
  const why = connection.stateReasons[0]?.message;
  const what = connection.state === 'failing' ? 'does not work' : connection.pausedBy === 'person' ? 'was paused' : 'was paused by the provider';
  throw apiError('connection_not_ready', `The connection ${connection.name} ${what}, so nothing was sent.${why ? ` ${why}` : ''}`, connection.stateReasons.map(({ code, message }) => ({ path: 'connection', code, message })));
}

type Named = Pick<EmailConnectionRow, 'id' | 'emailDatabaseId' | 'name'>;

/**
 * EM-211: the provider, or ten failures in a row, stopped the connection. A person's pause is left alone. Announced once.
 * `tryOne`: nobody knows that it is over by then, so it ends as after those failures, a message at a time (EM-295). So
 * does a refusal without an end: a check may find nothing wrong with an account whose messages are refused.
 */
export async function pauseByProvider(tx: Db, connection: Named, reason: Reason, until: Date | null, tryOne = false): Promise<void> {
  const [paused] = await tx
    .update(emailConnections)
    .set({ state: 'paused', pausedBy: 'provider', pausedUntil: until, stateReasons: [reason], ...(tryOne || until === null ? { consecutiveFailures: FAILURES_TO_PAUSE } : {}), updatedAt: new Date() })
    .where(and(eq(emailConnections.id, connection.id), sql`${emailConnections.pausedBy} is distinct from 'person'`))
    .returning({ id: emailConnections.id });
  if (paused && (await connectionProblem(tx, connection, reason, until))) {
    await recordEmailActivity(tx, { databaseId: connection.emailDatabaseId, kind: 'connection_paused', principal: null, subjectId: connection.id, details: { by: 'provider', code: reason.code } });
  }
}

/** The connection works again: an answer or a check said so. */
export async function connectionWorks(tx: Db, connection: Named): Promise<void> {
  const back = await tx
    .update(emailConnections)
    .set({
      consecutiveFailures: 0,
      state: sql`case when ${emailConnections.state} = 'paused' and ${emailConnections.pausedBy} = 'provider' then 'ready' else ${emailConnections.state} end`,
      stateReasons: sql`case when ${emailConnections.state} = 'paused' and ${emailConnections.pausedBy} = 'provider' then '[]'::jsonb else ${emailConnections.stateReasons} end`,
      pausedUntil: sql`case when ${emailConnections.pausedBy} = 'provider' then null else ${emailConnections.pausedUntil} end`,
      pausedBy: sql`nullif(${emailConnections.pausedBy}, 'provider')`,
      // Whether it is limited, and by what, is for a check to say again.
      nextCheckAt: sql`case when ${emailConnections.pausedBy} = 'provider' then now() else ${emailConnections.nextCheckAt} end`,
    })
    .where(eq(emailConnections.id, connection.id))
    .returning({ state: emailConnections.state });
  if (back[0]?.state !== 'paused' && (await connectionRecovered(tx, connection))) {
    await recordEmailActivity(tx, { databaseId: connection.emailDatabaseId, kind: 'connection_resumed', principal: null, subjectId: connection.id, details: { by: 'provider' } });
  }
}

/**
 * EM-224: `trailing` calls in a row had no trustworthy answer or no connection. `broken`: an answer came
 * before them. The tenth pauses the connection; each failed probe after it doubles the wait. The other
 * calls that were under way when it was paused say nothing new: thirty of them are not thirty probes.
 */
export async function countFailures(tx: Db, connection: Named, trailing: number, broken: boolean, words: string): Promise<void> {
  const [row] = await tx
    .select({ failures: emailConnections.consecutiveFailures, pausedUntil: emailConnections.pausedUntil })
    .from(emailConnections)
    .where(eq(emailConnections.id, connection.id))
    .for('no key update');
  if (!row) return;
  const before = broken ? 0 : row.failures;
  const probed = before >= FAILURES_TO_PAUSE;
  if (probed && (row.pausedUntil === null || row.pausedUntil.getTime() > Date.now())) return;
  const failures = probed ? before + 1 : Math.min(FAILURES_TO_PAUSE, before + trailing);
  await tx.update(emailConnections).set({ consecutiveFailures: failures }).where(eq(emailConnections.id, connection.id));
  if (failures < FAILURES_TO_PAUSE) return;
  const until = new Date(Date.now() + Math.min(PROBE_MOST_MS, PROBE_FIRST_MS * 2 ** Math.min(10, failures - FAILURES_TO_PAUSE)));
  await pauseByProvider(tx, connection, { code: 'unreachable', message: `The provider did not answer ${failures} times in a row, so Inlet tries one message at a time until one is accepted. ${words}`.trim() }, until);
}

/**
 * A pause the provider gave an end to is over. One for failures goes on, a message at a time. `usedUp`
 * answers until when a quota has nothing left: that of any 24 hours is known to be free again only by a
 * check, and the same pause then goes on, rather than one more that is announced again.
 */
export async function endPauses(db: Db, usedUp: (connection: EmailConnectionRow) => Date | null): Promise<number> {
  const over = await db
    .select()
    .from(emailConnections)
    .where(and(eq(emailConnections.state, 'paused'), eq(emailConnections.pausedBy, 'provider'), sql`${emailConnections.pausedUntil} <= now()`, sql`${emailConnections.consecutiveFailures} < ${FAILURES_TO_PAUSE}`));
  for (const connection of over) {
    const until = usedUp(connection);
    if (until === null) await db.transaction((tx) => connectionWorks(tx, connection));
    else await db.update(emailConnections).set({ pausedUntil: until }).where(and(eq(emailConnections.id, connection.id), eq(emailConnections.pausedBy, 'provider'), sql`${emailConnections.pausedUntil} <= now()`));
  }
  return over.length;
}

// --- Domains -----------------------------------------------------------------

/**
 * The domains of a connection that send nothing now, with when one message tries again; those whose pause has ended without
 * a message to prove it; those from which only transactional messages leave (EM-264); and those the credential may not ask the
 * provider about, which the first message it takes proves (EM-244).
 */
export async function pausedDomains(db: Db, connectionId: string): Promise<{ paused: string[]; until: Map<string, Date | null>; toProve: string[]; bulkPaused: string[]; unproven: string[] }> {
  const rows = await db
    .select({ name: emailDomains.name, pausedAt: emailDomains.pausedAt, until: emailDomains.pausedUntil, over: sql<boolean>`coalesce(${emailDomains.pausedUntil} <= now(), false)`, bulk: emailDomains.bulkPausedAt, unproven: sql<boolean>`${unprovenSql}` })
    .from(emailDomains)
    .where(and(eq(emailDomains.connectionId, connectionId), or(isNotNull(emailDomains.pausedAt), isNotNull(emailDomains.bulkPausedAt), unprovenSql)));
  const stopped = rows.filter(({ pausedAt }) => pausedAt !== null);
  const paused = stopped.filter(({ over }) => !over);
  const names = (some: typeof rows) => some.map(({ name }) => name);
  return { paused: names(paused), until: new Map(paused.map(({ name, until }) => [name, until])), toProve: names(stopped.filter(({ over }) => over)), bulkPaused: names(rows.filter(({ bulk }) => bulk !== null)), unproven: names(rows.filter(({ unproven }) => unproven)) };
}

/** One the provider never told us about: `domains.ts` records it without an ID when the credential may not read it. */
const unprovenSql = and(eq(emailDomains.state, 'pending'), isNull(emailDomains.providerId))!;

/** EM-244: the provider took a message from a domain it lets us read nothing of, so it is verified there. */
export async function provedByMessage(tx: Db, domain: { databaseId: string; connectionId: string; name: string }): Promise<void> {
  await tx
    .update(emailDomains)
    .set({ state: 'verified', verifiedAt: new Date(), reason: 'The provider took a message from it. This credential may not read more.', updatedAt: new Date() })
    .where(and(eq(emailDomains.connectionId, domain.connectionId), eq(emailDomains.name, domain.name), unprovenSql));
}

/** Whether the caller's message is the one that tries a domain whose pause has ended. It goes on for the others, until the answer or `until`. */
export async function tryDomain(tx: Db, connectionId: string, name: string, until: Date): Promise<boolean> {
  const taken = await tx
    .update(emailDomains)
    .set({ pausedUntil: until })
    .where(and(eq(emailDomains.connectionId, connectionId), eq(emailDomains.name, name), isNotNull(emailDomains.pausedAt), sql`${emailDomains.pausedUntil} <= now()`))
    .returning({ id: emailDomains.id });
  return taken.length > 0;
}

/**
 * EM-211: the provider sends nothing from this domain on this connection; its other domains go on. Without a
 * time from the provider a message tries again after an hour, and a check that finds it verified again, or a
 * person, ends it sooner. The domain is recorded when it was not: the provider has just named it.
 */
export async function pauseDomain(tx: Db, domain: DomainNamed, reason: Reason, until: Date | null): Promise<void> {
  const pause = { pausedAt: new Date(), pausedUntil: until ?? new Date(Date.now() + DOMAIN_RETRY_MS), pauseReason: reason.message, ...checkSoon, updatedAt: new Date() };
  await tx
    .insert(emailDomains)
    .values({ id: newId('emailDomain'), emailDatabaseId: domain.databaseId, connectionId: domain.connectionId, name: domain.name, state: 'failed', reason: reason.message, ...pause })
    .onConflictDoUpdate({ target: [emailDomains.connectionId, emailDomains.name], set: pause });
  await domainProblem(tx, domain, reason);
}

type DomainNamed = { databaseId: string; connectionId: string; name: string };
const checkSoon = { nextCheckAt: sql`now()`, checkInterval: null };
const isDomain = (domain: DomainNamed) => and(eq(emailDomains.connectionId, domain.connectionId), eq(emailDomains.name, domain.name));

/** The domain sends again: a message from it was accepted, a check found it verified again, or a person said so. */
export async function resumeDomain(tx: Db, domain: DomainNamed, endedBy?: string): Promise<boolean> {
  const resumed = await tx
    .update(emailDomains)
    .set({ pausedAt: null, pausedUntil: null, pauseReason: null, updatedAt: new Date() })
    .where(and(isDomain(domain), isNotNull(emailDomains.pausedAt)))
    .returning({ id: emailDomains.id });
  if (resumed.length > 0) await domainRecovered(tx, domain, 'sending', endedBy);
  return resumed.length > 0;
}

// --- Receivers that refuse a domain for its authentication (EM-264) --------------------------

/** As many receivers within an hour, or one large mailbox provider, and marketing and service messages wait. */
const RECEIVERS_TO_PAUSE = 3;
/** The records were right when it began, so finding them right says something only later: twice as late each time it came back within a week, or somebody would be told every hour. */
const believedAfterHours = (timesBefore: number): number => Math.min(24, 2 ** Math.min(timesBefore, 5));

/**
 * Whose a recipient domain is, so that the names somebody gives to one server are one receiver.
 * ponytail: the last two labels, or three under the usual second levels of a country, and not the list of public suffixes. A suffix it does
 * not know makes one receiver of several, which pauses less; that list would be the way to know them all.
 */
const holderOf = (domain: string): string => domain.split('.').slice(/\.(?:ac|co|com|edu|gob|gouv|gov|go|ne|net|or|org)\.[a-z]{2}$/.test(domain) ? -3 : -2).join('.');

/**
 * EM-264: receivers refused mail from this domain because it is not authenticated. It says nothing of the people, so
 * nobody is suppressed. It opens an incident, and when it is no longer one server's opinion marketing and service messages wait.
 * Transactional messages always go on: anybody can own a server that refuses, and it must not be able to stop receipts.
 * `recipientDomains`: of the messages this is about, which are not marked yet.
 */
export async function refusedForAuthentication(tx: Db, domain: DomainNamed, recipientDomains: ReadonlySet<string>): Promise<void> {
  const [row] = await tx.select().from(emailDomains).where(isDomain(domain)).for('no key update');
  if (!row || row.bulkPausedAt !== null) return;
  // What was refused before a person resumed it does not pause it again.
  const { over: since } = await domainTroubleBefore(tx, domain, 'authentication_pause');
  const before = await tx.execute<{ recipient_domain: string }>(sql`
    select distinct recipient_domain from email_messages
    where email_database_id = ${domain.databaseId} and state = 'failed' and created_at > now() - interval '8 days'
      and state_reason = 'authentication' and connection_id = ${domain.connectionId} and sender_domain = ${domain.name}
      and state_at > greatest(now() - interval '1 hour', ${since?.toISOString() ?? null}::timestamptz) limit 1000`);
  const receivers = new Set([...recipientDomains, ...before.rows.map((one) => one.recipient_domain)].map(holderOf));
  const pauses = [...recipientDomains].some((one) => MAILBOX_PROVIDERS.has(one)) || receivers.size >= RECEIVERS_TO_PAUSE;
  const reason = { code: 'authentication', message: `Check the SPF, DKIM and DMARC records of ${domain.name}.` };
  const about = pauses ? 'authentication_pause' : 'authentication';
  if (pauses) await forgetDomainTrouble(tx, domain, ['authentication']);
  const { lately } = await domainTroubleBefore(tx, domain, about);
  const opened = await domainProblem(tx, domain, reason, about);
  // One more refusal does not put off the check that ends it.
  const right = row.dnsFindings?.readyForBulk === true;
  const nextCheckAt = !right ? sql`now()` : opened ? sql`now() + make_interval(hours => ${believedAfterHours(lately)})` : undefined;
  await tx.update(emailDomains).set({ ...(nextCheckAt ? { nextCheckAt, checkInterval: null } : {}), ...(pauses ? { bulkPausedAt: new Date(), bulkPauseReason: 'Mailbox providers refuse mail from this domain because it is not authenticated. Correct its records and check it, or resume it.' } : {}), updatedAt: new Date() }).where(eq(emailDomains.id, row.id));
  if (pauses) await recordEmailActivity(tx, { databaseId: domain.databaseId, kind: 'domain_paused', principal: null, subjectId: row.id, details: { name: domain.name, code: 'authentication' } });
}

/** Its records were found right, or a person said so. Answers whether it was paused. */
export async function resumeBulk(tx: Db, domain: DomainNamed, endedBy?: string): Promise<boolean> {
  const resumed = await tx.update(emailDomains).set({ bulkPausedAt: null, bulkPauseReason: null, updatedAt: new Date() }).where(and(isDomain(domain), isNotNull(emailDomains.bulkPausedAt))).returning({ id: emailDomains.id });
  await domainRecovered(tx, domain, 'authentication', endedBy);
  if (resumed.length > 0) await domainRecovered(tx, domain, 'authentication_pause', endedBy);
  return resumed.length > 0;
}
