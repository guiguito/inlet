import { and, asc, eq, gte, sql } from 'drizzle-orm';
import type { InterruptionReason } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { analyticsDroppedCounts } from '../../db/schema.js';
import { analyticsExperimentInterruptions as interruptions, type RunRow } from '../../db/schema-experiments.js';
import { DAY_MS, HOUR_MS } from './enrol.js';

/**
 * When a run could not hear from the people it follows (Experiments EX-042, EX-022): a unit whose window one touches waits until two days
 * after it, so that nobody is taken for having done nothing.
 */

/** A day of it is an interruption. */
const LONG_MS = DAY_MS;

/** The one that goes on is made longer, never written twice. */
export async function recordInterruption(db: Db, runId: number, reason: InterruptionReason, from: Date, to: Date): Promise<void> {
  const of = and(eq(interruptions.runId, runId), eq(interruptions.reason, reason));
  const [open] = await db.select().from(interruptions).where(and(of, gte(interruptions.toAt, from))).orderBy(asc(interruptions.fromAt)).limit(1);
  if (!open) await db.insert(interruptions).values({ runId, reason, fromAt: from, toAt: to });
  else if (to > open.toAt) await db.update(interruptions).set({ toAt: to }).where(and(of, eq(interruptions.fromAt, open.fromAt)));
}

/** Called once the event store has answered: while it does not, nobody knows until when it is away. */
export async function findInterruptions(db: Db, run: RunRow, nowMs: number): Promise<{ from: Date; to: Date }[]> {
  const heard = run.readAt ?? run.startedAt;
  if (nowMs - heard.getTime() > LONG_MS) await recordInterruption(db, run.id, 'store_away', heard, new Date(nowMs));
  for (const { from, to } of await refusedFor(db, run, nowMs)) await recordInterruption(db, run.id, 'events_refused', from, to);
  const rows = await db.select().from(interruptions).where(eq(interruptions.runId, run.id));
  // What retention took is not waited for: it does not come back.
  return rows.filter((row) => row.reason !== 'retention').map((row) => ({ from: row.fromAt, to: row.toAt }));
}

/** The stretches of a day or more, since the run began, of whole hours that each refused more events for their rate than they accepted. */
async function refusedFor(db: Db, run: RunRow, nowMs: number): Promise<{ from: Date; to: Date }[]> {
  const refused = sql<boolean>`${analyticsDroppedCounts.rateLimitExceeded} + ${analyticsDroppedCounts.installationRateLimited} > ${analyticsDroppedCounts.accepted}`;
  const hours = await db
    .select({ hour: analyticsDroppedCounts.hour })
    .from(analyticsDroppedCounts)
    .where(and(eq(analyticsDroppedCounts.databaseKey, run.databaseKey), gte(analyticsDroppedCounts.hour, run.startedAt), refused))
    .orderBy(asc(analyticsDroppedCounts.hour));
  const stretches: { from: number; to: number }[] = [];
  for (const { hour } of hours) {
    const from = hour.getTime();
    if (from + HOUR_MS > nowMs) break;
    const last = stretches.at(-1);
    if (last?.to === from) last.to = from + HOUR_MS;
    else stretches.push({ from, to: from + HOUR_MS });
  }
  return stretches.filter(({ from, to }) => to - from >= LONG_MS).map(({ from, to }) => ({ from: new Date(from), to: new Date(to) }));
}
