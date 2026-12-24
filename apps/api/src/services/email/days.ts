import { ANALYTICS_RANGE_PRESETS, type AnalyticsRangePreset } from '@inlet/shared/analytics-core';
import { z } from 'zod';
import type { EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { localDay } from '../analytics-derive.js';
import { addDays, daysInRange, resolveRange } from '../analytics-query.js';

/** Calendar days in the timezone of an email database (EM-104, EM-266): ranges, and when a day begins. */

export type DayRange = { from: string; to: string };

export const today = (database: Pick<EmailDatabaseRow, 'timezone'>, now = Date.now()): string => localDay(now, database.timezone);

/**
 * The first instant of a day. Found by halving, so that a day whose midnight a clock change skips begins when it does,
 * and one of 23 or 25 hours is as long as it is.
 */
export function dayStart(day: string, timezone: string): Date {
  const near = Date.parse(`${day}T00:00:00Z`);
  let [before, from] = [near - 15 * 3_600_000, near + 15 * 3_600_000];
  while (from - before > 1) {
    const middle = Math.floor((before + from) / 2);
    if (localDay(middle, timezone) >= day) from = middle;
    else before = middle;
  }
  return new Date(from);
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date is YYYY-MM-DD.').refine((text) => new Date(`${text}T00:00:00Z`).toJSON()?.startsWith(text) === true, 'There is no such date.');
export const REPORT_PRESETS = [...ANALYTICS_RANGE_PRESETS, 'all'] as const;

/** The fields of a range in a query, both in the timezone of the email database. */
export const rangeFields = {
  preset: z.enum(REPORT_PRESETS).optional().describe('Ends today, which it includes, in the timezone of the email database. `last30Days` when nothing is given; `all` is since the first message.'),
  from: day.optional().describe('With `to`, in place of a preset: the first day.'),
  to: day.optional().describe('The last day, included.'),
};
/** EM-202, in an address. */
export const testInQuery = z.enum(['true', 'false']).transform((text) => text === 'true').optional().describe('`true`: the messages that went through the test connection, which are never among the others.');
export type RangeInput = { preset?: (typeof REPORT_PRESETS)[number] | undefined; from?: string | undefined; to?: string | undefined };

/** `firstDay`: where `all` begins. */
export function readRange(input: RangeInput, database: EmailDatabaseRow, now: number, firstDay: string | null = null, otherwise: AnalyticsRangePreset = 'last30Days'): DayRange {
  const invalid = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'invalid', message }]);
  if (input.from !== undefined || input.to !== undefined) {
    if (input.preset !== undefined) throw invalid('preset', 'Give a preset, or from and to.');
    if (input.from === undefined || input.to === undefined) throw invalid(input.from === undefined ? 'from' : 'to', 'Give both from and to.');
    if (input.from > input.to) throw invalid('to', 'to is on or after from.');
    if (input.from < '2000-01-01' || input.to > '2199-12-31') throw invalid('from', 'A range is within 2000 to 2199.');
    return { from: input.from, to: input.to };
  }
  if (input.preset === 'all') return { from: firstDay ?? today(database, now), to: today(database, now) };
  return resolveRange({ preset: input.preset ?? otherwise }, database.timezone, now);
}

/** As many days, just before (EM-104). */
export const rangeBefore = (range: DayRange): DayRange => ({ from: addDays(range.from, -daysInRange(range)), to: addDays(range.from, -1) });

/** A range as instants, the end excluded. */
export const instantsOf = ({ from, to }: DayRange, timezone: string): { from: Date; to: Date } => ({ from: dayStart(from, timezone), to: dayStart(addDays(to, 1), timezone) });
