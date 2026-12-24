import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { emailConnections, emailDomains, type EmailConnectionRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { recordEmailActivity } from './activity.js';
import { connectionProblem, connectionRecovered, domainProblem, domainRecovered } from './notices.js';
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

/**
 * EM-203: refuses what is asked for now on a connection nobody can say will send again: one that fails,
 * or that is paused without an end. One paused until a known time, for its quota or an outage, takes the
 * message, which waits: a receipt asked for during an outage must not be lost.
 */
export function assertConnectionReady(connection: Pick<EmailConnectionRow, 'name' | 'state' | 'stateReasons' | 'pausedBy' | 'pausedUntil'>): void {
  if (connection.state === 'ready' || connection.state === 'limited' || (connection.state === 'paused' && connection.pausedUntil !== null)) return;
  const why = connection.stateReasons[0]?.message;
  const what = connection.state === 'failing' ? 'does not work' : connection.pausedBy === 'person' ? 'was paused' : 'was paused by the provider';
  throw apiError('connection_not_ready', `The connection ${connection.name} ${what}, so nothing was sent.${why ? ` ${why}` : ''}`, connection.stateReasons.map(({ code, message }) => ({ path: 'connection', code, message })));
}

type Named = Pick<EmailConnectionRow, 'id' | 'emailDatabaseId' | 'name'>;

/** EM-211: the provider, or ten failures in a row, stopped the connection. A person's pause is left alone. Announced once. */
export async function pauseByProvider(tx: Db, connection: Named, reason: Reason, until: Date | null): Promise<void> {
  const [paused] = await tx
    .update(emailConnections)
    .set({ state: 'paused', pausedBy: 'provider', pausedUntil: until, stateReasons: [reason], updatedAt: new Date() })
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
  if (probed && row.pausedUntil !== null && row.pausedUntil.getTime() > Date.now()) return;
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

/** The domains of a connection that send nothing now, with when one message tries again, and those whose pause has ended without a message to prove it. */
export async function pausedDomains(db: Db, connectionId: string): Promise<{ paused: string[]; until: Map<string, Date | null>; toProve: string[] }> {
  const rows = await db
    .select({ name: emailDomains.name, until: emailDomains.pausedUntil, over: sql<boolean>`coalesce(${emailDomains.pausedUntil} <= now(), false)` })
    .from(emailDomains)
    .where(and(eq(emailDomains.connectionId, connectionId), isNotNull(emailDomains.pausedAt)));
  const paused = rows.filter(({ over }) => !over);
  return { paused: paused.map(({ name }) => name), until: new Map(paused.map(({ name, until }) => [name, until])), toProve: rows.filter(({ over }) => over).map(({ name }) => name) };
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
 * EM-211, EM-264: nothing leaves from this domain on this connection; its other domains go on. Without a
 * time from the provider a message tries again after an hour, and a check of the domain (piece 9) or
 * `resumeDomain` ends it sooner. The domain is recorded when it was not: the provider has just named it.
 */
export async function pauseDomain(tx: Db, domain: { databaseId: string; connectionId: string; name: string }, reason: Reason, until: Date | null): Promise<void> {
  const pause = { pausedAt: new Date(), pausedUntil: until ?? new Date(Date.now() + DOMAIN_RETRY_MS), pauseReason: reason.message, updatedAt: new Date() };
  await tx
    .insert(emailDomains)
    .values({ id: newId('emailDomain'), emailDatabaseId: domain.databaseId, connectionId: domain.connectionId, name: domain.name, state: 'failed', reason: reason.message, ...pause })
    .onConflictDoUpdate({ target: [emailDomains.connectionId, emailDomains.name], set: pause });
  await domainProblem(tx, domain, reason);
}

/** The domain sends again: a message from it was accepted, or a check found it verified. */
export async function resumeDomain(tx: Db, domain: { databaseId: string; connectionId: string; name: string }): Promise<void> {
  const resumed = await tx
    .update(emailDomains)
    .set({ pausedAt: null, pausedUntil: null, pauseReason: null, updatedAt: new Date() })
    .where(and(eq(emailDomains.connectionId, domain.connectionId), eq(emailDomains.name, domain.name), isNotNull(emailDomains.pausedAt)))
    .returning({ id: emailDomains.id });
  if (resumed.length > 0) await domainRecovered(tx, domain);
}
