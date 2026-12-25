import { z } from 'zod';

/** Times as a person reads them on a clock of a timezone (EM-151, EM-621), through `Intl`. Pure. */

const DAY = 86_400_000;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** A local time read as if it were UTC, or null when the calendar has no such time. */
function asUtc(local: string): number | null {
  if (!LOCAL.test(local)) return null;
  const at = Date.parse(`${local}:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 16) !== local ? null : at;
}

export const localTimeSchema = z.string().refine((value) => asUtc(value) !== null, 'Give a local time such as 2027-03-28T02:30.');

const formats = new Map<string, Intl.DateTimeFormat>();

/** What the clocks of `timezone` show at an instant, read as if it were UTC, to the second. */
function wall(at: number, timezone: string): number {
  let format = formats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formats.set(timezone, format);
  }
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
}

/**
 * The instant at which the clocks of `timezone` show `local`. A time a clock change skips is the first valid instant
 * after it, `skipped`; a time it repeats is the first of the two, `repeated`.
 */
export function instantOf(local: string, timezone: string): { at: Date; resolved: 'exact' | 'skipped' | 'repeated' } {
  const target = asUtc(local);
  if (target === null) throw new RangeError(`Not a local time: ${local}`);
  // The offsets on either side of any change near that time, two days apart so that a skipped day is covered.
  const offsets = [-2 * DAY, 2 * DAY].map((away) => wall(target + away, timezone) - (target + away));
  const found = [...new Set(offsets.map((offset) => target - offset))].filter((at) => wall(at, timezone) === target).sort((a, b) => a - b);
  if (found.length > 0) return { at: new Date(found[0]!), resolved: found.length > 1 ? 'repeated' : 'exact' };
  // Skipped: the change is between the two readings. The clocks pass `target` there.
  let [low, high] = [target - Math.max(...offsets), target - Math.min(...offsets)];
  while (high - low > 1_000) {
    const middle = Math.floor((low + high) / 2_000) * 1_000;
    if (wall(middle, timezone) < target) low = middle;
    else high = middle;
  }
  return { at: new Date(high), resolved: 'skipped' };
}

/**
 * EM-621: when the quiet hours that `now` falls in end, or null outside them. `from` and `to` are whole hours of the
 * timezone's clocks, `from` included and `to` not; they may cross midnight. The same hour twice is no quiet hours.
 */
export function quietUntil(now: Date, timezone: string, { from, to }: { from: number; to: number }): Date | null {
  const local = new Date(wall(now.getTime(), timezone));
  const hour = local.getUTCHours();
  if (from < to ? hour < from || hour >= to : from === to || (hour < from && hour >= to)) return null;
  const day = new Date(local.getTime() + (hour < to ? 0 : DAY)).toISOString().slice(0, 10);
  const end = instantOf(`${day}T${String(to).padStart(2, '0')}:00`, timezone).at;
  return end > now ? end : null;
}
