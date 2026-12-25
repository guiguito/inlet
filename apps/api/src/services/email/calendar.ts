import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { emailLists, emailNewsletters, emailSendings, emailWaves, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { localDay } from '../analytics-derive.js';
import { daysInRange } from '../analytics-query.js';
import { instantsOf, readRange } from './days.js';
import { nextWave, nextWaveAt } from './waves.js';

/**
 * The calendar (EM-479): what left and what is to leave across newsletters and campaigns, by day of the email database, so that two sendings to the same people on one day are seen. A sending is on
 * the day it starts, on that of each wave that left later, and, when its plan goes on by itself, on that of its next one; the waves after it have no time yet.
 */

const DAYS_MOST = 366;
const MOST = 2_000;

export async function readCalendar(ctx: AppContext, database: EmailDatabaseRow, asked: { from: string; to: string }) {
  const range = readRange(asked, database, ctx.now());
  if (daysInRange(range) > DAYS_MOST) throw apiError('validation_failed', `The calendar shows ${DAYS_MOST} days at most.`, [{ path: 'to', code: 'invalid', message: 'Ask for a shorter range.' }]);
  const { from, to } = instantsOf(range, database.timezone);
  const inRange = (at: Date | null): at is Date => at !== null && at >= from && at < to;
  const starts = sql`coalesce(${emailSendings.startedAt}, ${emailSendings.scheduledAt})`;
  const waveInRange = sql`${emailWaves.createdAt} >= ${from.toISOString()}::timestamptz and ${emailWaves.createdAt} < ${to.toISOString()}::timestamptz`;
  const found = await ctx.db
    .select({ sending: emailSendings, list: emailLists.name, newsletter: emailNewsletters.name })
    .from(emailSendings)
    .leftJoin(emailLists, eq(emailLists.id, emailSendings.listId))
    .leftJoin(emailNewsletters, eq(emailNewsletters.id, emailSendings.newsletterId))
    .where(and(eq(emailSendings.emailDatabaseId, database.id), inArray(emailSendings.state, ['scheduled', 'held', 'sending', 'paused', 'sent', 'stopped', 'failed']),
      sql`((${starts} >= ${from.toISOString()}::timestamptz and ${starts} < ${to.toISOString()}::timestamptz) or (${emailSendings.state} = 'sending' and ${emailSendings.nextWaveAt} is not null)
        or exists (select 1 from ${emailWaves} where ${emailWaves.sendingId} = ${emailSendings.id} and ${waveInRange}))`))
    .orderBy(starts, emailSendings.id)
    .limit(MOST + 1);
  const rows = found.slice(0, MOST);
  const released = await ctx.db.select().from(emailWaves).where(and(inArray(emailWaves.sendingId, rows.map(({ sending }) => sending.id)), waveInRange));
  const entries = (await Promise.all(rows.map(async ({ sending, list, newsletter }) => {
    const { id, kind, name, state, stream, listId, newsletterId, startedAt, scheduledAt, audienceSize, heldOut, confirmedCount } = sending;
    const about = { id, kind: kind as 'issue' | 'campaign', name, state, stream, listId, list, newsletterId, newsletter };
    const first = startedAt ?? scheduledAt;
    const next = state === 'sending' && sending.nextWaveAt !== null ? await nextWave(ctx.db, sending) : null;
    const at = next && (await nextWaveAt(ctx.db, sending, next));
    const day = (when: Date) => localDay(when.getTime(), database.timezone);
    // The first wave leaves as it starts, unless a person released it on a later day.
    const left = released.filter((wave) => wave.sendingId === id && (first === null || day(wave.createdAt) !== day(first)));
    return [
      ...(inRange(first) ? [{ ...about, at: first, what: 'starts' as const, recipients: audienceSize === null ? confirmedCount : audienceSize - heldOut }] : []),
      ...left.map((wave) => ({ ...about, at: wave.createdAt, what: 'wave' as const, recipients: wave.people })),
      ...(inRange(at) ? [{ ...about, at, what: 'wave' as const, recipients: next!.people }] : []),
    ];
  }))).flat().sort((a, b) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : 1)).map((entry) => ({ day: localDay(entry.at.getTime(), database.timezone), ...entry }));
  // Everybody may be of a service campaign, whatever their lists.
  const meets = (a: (typeof entries)[number], b: (typeof entries)[number]) => a.id !== b.id && a.day === b.day && (a.listId === b.listId || a.stream === 'service' || b.stream === 'service');
  return { range: { ...range, timezone: database.timezone }, truncated: found.length > MOST, entries: entries.map((entry) => ({ ...entry, sameList: [...new Set(entries.filter((other) => meets(entry, other)).map(({ id }) => id))] })) };
}
