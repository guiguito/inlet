import { and, eq, ne, sql } from 'drizzle-orm';
import { judgeGuard, warmupAdvances, warmupLeft } from '@inlet/shared/email';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailDomains, emailWarmups, type EmailDatabaseRow, type EmailWarmupRow } from '../../db/schema.js';
import { recordEmailActivity } from './activity.js';
import { today } from './days.js';
import { guardFigures, guardLimitsOf } from './reputation.js';

/**
 * Where a warm-up plan meets the queue (EM-265 to EM-268). A plan is of a domain on one connection. Its day is one of
 * the email database's timezone, and begins when somebody first asks about it: the queue, a page, or the pass that looks
 * every minute. What people do to a plan is in `warmups.ts`.
 *
 * Locks: the plan's row after the connection's and those of messages, before the counters.
 */

/** Holding back is for a plan that is not over and does more than warn. A paused one holds as well: its day comes again. */
const HOLDS = and(ne(emailWarmups.state, 'ended'), eq(emailWarmups.advisory, false));

/** EM-267: the day a plan stood on is over. It is judged once, however long nobody looked: the days between saw no mail. */
export async function rollWarmup(tx: Db, plan: EmailWarmupRow, database: EmailDatabaseRow, now = Date.now()): Promise<EmailWarmupRow> {
  const day = today(database, now);
  if (plan.state === 'ended' || day <= plan.dayDate) return plan;
  const progress = { volumes: plan.volumes, day: plan.day, daySent: plan.daySent, paused: plan.state === 'paused' };
  const { bounces, complaints } = warmupAdvances(progress, true)
    ? judgeGuard(await guardFigures(tx, database, { domain: await domainName(tx, plan.domainId) }, now), guardLimitsOf(database))
    : { bounces: { crossed: true }, complaints: { crossed: true } };
  const advances = !bounces.crossed && !complaints.crossed;
  const over = advances && plan.day === plan.volumes.length;
  const [row] = await tx
    .update(emailWarmups)
    .set({ dayDate: day, daySent: 0, day: advances && !over ? plan.day + 1 : plan.day, ...(over ? { state: 'ended' as const, endedAt: new Date(now) } : {}), updatedAt: new Date(now) })
    .where(eq(emailWarmups.id, plan.id))
    .returning();
  if (over) await recordEmailActivity(tx, { databaseId: plan.emailDatabaseId, kind: 'warmup_ended', principal: null, subjectId: plan.domainId, details: { days: plan.volumes.length, targetVolume: plan.targetVolume, reached: true } });
  return row!;
}
const domainName = async (tx: Db, id: string): Promise<string> => (await tx.select({ name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.id, id)))[0]?.name ?? '';

/** The plan of a domain on a connection, its row held, on today's day. Null when there is none, or it is over. */
async function planOf(tx: Db, connectionId: string, senderDomain: string, now: Date): Promise<EmailWarmupRow | null> {
  const [found] = await tx
    .select({ plan: emailWarmups, database: emailDatabases })
    .from(emailWarmups)
    .innerJoin(emailDomains, eq(emailDomains.id, emailWarmups.domainId))
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailWarmups.emailDatabaseId))
    .where(and(eq(emailDomains.connectionId, connectionId), eq(emailDomains.name, senderDomain), ne(emailWarmups.state, 'ended')))
    .for('no key update', { of: emailWarmups });
  if (!found) return null;
  const plan = await rollWarmup(tx, found.plan, found.database, now.getTime());
  return plan.state === 'ended' ? null : plan;
}

/** EM-266: how many marketing and service messages may still leave today from a domain. Null: no plan holds them. */
export async function warmupRoom(tx: Db, connectionId: string, senderDomain: string, now = new Date()): Promise<number | null> {
  const plan = await planOf(tx, connectionId, senderDomain, now);
  return plan === null || plan.advisory ? null : warmupLeft(plan);
}

/**
 * EM-611: the size of a wave that follows the warm-up of the domain a frozen content leaves from: what is left of today's volume or, when nothing
 * is, a whole day's, which waits for the next. Null without a plan, or once it is over. `begin` takes the plan's row and begins its day: in the
 * transaction of a release alone.
 */
export async function warmupWave(db: Db, { emailDatabaseId, stream, contentVersionId }: { emailDatabaseId: string; stream: string | null; contentVersionId: string | null }, begin = false, now = new Date()): Promise<number | null> {
  if (stream === null || contentVersionId === null) return null;
  const [found] = await db
    .select({ plan: emailWarmups, database: emailDatabases, domain: emailDomains })
    .from(emailWarmups)
    .innerJoin(emailDomains, eq(emailDomains.id, emailWarmups.domainId))
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailWarmups.emailDatabaseId))
    .where(and(ne(emailWarmups.state, 'ended'), eq(emailDatabases.id, emailDatabaseId),
      sql`${emailDomains.connectionId} = (select connection_id from email_stream_assignments where email_database_id = ${emailDatabaseId} and stream = ${stream}::inlet_email_stream)`,
      sql`${emailDomains.name} = (select lower(split_part(sender ->> 'address', '@', 2)) from email_content_versions where id = ${contentVersionId})`));
  if (!found) return null;
  const plan = begin ? await planOf(db, found.domain.connectionId, found.domain.name, now) : found.plan;
  if (plan === null) return null;
  return (plan.dayDate === today(found.database, now.getTime()) && warmupLeft(plan)) || plan.volumes[plan.day - 1]!;
}

/** EM-268: messages of any stream were attempted from this domain. In the transaction that records the attempt. */
export async function countTowardWarmup(tx: Db, connectionId: string, senderDomain: string, now: Date, messages: number): Promise<void> {
  const plan = await planOf(tx, connectionId, senderDomain, now);
  if (plan) await tx.update(emailWarmups).set({ daySent: sql`${emailWarmups.daySent} + ${messages}` }).where(eq(emailWarmups.id, plan.id));
}

/** Of those attempted on `day`, some that the provider did not take: they reached nobody. Not once another day has begun. */
export async function uncountFromWarmup(tx: Db, connectionId: string, senderDomain: string, day: string, messages: number): Promise<void> {
  await tx.execute(sql`
    update email_warmups w set day_sent = greatest(0, w.day_sent - ${messages}) from email_domains e
    where e.id = w.domain_id and e.connection_id = ${connectionId} and e.name = ${senderDomain} and w.state <> 'ended' and w.day_date = ${day}::date`);
}

/**
 * The domains of a connection from which marketing and service messages wait for tomorrow, which the queue then leaves where
 * they are, in the order they were drawn.
 */
export async function warmupFull(db: Db, connectionId: string, timezone: string): Promise<string[]> {
  const rows = await db
    .select({ name: emailDomains.name })
    .from(emailWarmups)
    .innerJoin(emailDomains, eq(emailDomains.id, emailWarmups.domainId))
    // One that stands on an earlier day has today's volume before it.
    .where(and(eq(emailDomains.connectionId, connectionId), HOLDS, sql`${emailWarmups.dayDate} >= ${today({ timezone })}::date`, sql`${emailWarmups.daySent} >= ${emailWarmups.volumes}[${emailWarmups.day}]`));
  return rows.map(({ name }) => name);
}
