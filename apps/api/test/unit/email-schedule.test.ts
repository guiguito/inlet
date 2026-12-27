import { describe, expect, it } from 'vitest';
import { instantOf, localTimeSchema, quietUntil } from '@inlet/shared/email';

/** EM-151, EM-621: times as a person reads them on a clock. */

const at = (local: string, timezone: string) => {
  const read = instantOf(local, timezone);
  return [read.at.toISOString(), read.resolved];
};
const until = (now: string, timezone: string, from = 22, to = 8) => quietUntil(new Date(now), timezone, { from: from * 60, to: to * 60 })?.toISOString() ?? null;

describe('a local time', () => {
  it('9:00 in Paris is 8:00 UTC in January and 7:00 in July', () => {
    expect(at('2027-01-15T09:00', 'Europe/Paris')).toEqual(['2027-01-15T08:00:00.000Z', 'exact']);
    expect(at('2027-07-15T09:00', 'Europe/Paris')).toEqual(['2027-07-15T07:00:00.000Z', 'exact']);
  });

  it('02:30 on a night that skips it is the first valid instant, and says so', () => {
    expect(at('2027-03-28T02:30', 'Europe/Paris')).toEqual(['2027-03-28T01:00:00.000Z', 'skipped']);
    // Half an hour is skipped here, and a whole day in Samoa.
    expect(at('2027-10-03T02:15', 'Australia/Lord_Howe')).toEqual(['2027-10-02T15:30:00.000Z', 'skipped']);
    expect(at('2011-12-30T12:00', 'Pacific/Apia')).toEqual(['2011-12-30T10:00:00.000Z', 'skipped']);
  });

  it('02:30 on a night that repeats it is the first of the two', () => {
    expect(at('2027-10-31T02:30', 'Europe/Paris')).toEqual(['2027-10-31T00:30:00.000Z', 'repeated']);
    expect(at('2027-11-07T01:30', 'America/New_York')).toEqual(['2027-11-07T05:30:00.000Z', 'repeated']);
  });

  it('refuses what is no time', () => {
    for (const bad of ['2027-02-30T09:00', '2027-01-01T24:00', '2027-01-01T09:00:00Z', '2027-01-01']) {
      expect(() => instantOf(bad, 'Europe/Paris'), bad).toThrow(RangeError);
      expect(localTimeSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(localTimeSchema.safeParse('2028-02-29T23:59').success).toBe(true);
  });
});

describe('quiet hours', () => {
  it('at 23:00 in Tokyo and 15:00 in Paris only Tokyo waits, until 8:00', () => {
    const now = '2027-01-15T14:00:00Z';
    expect(until(now, 'Asia/Tokyo')).toBe('2027-01-15T23:00:00.000Z');
    expect(until(now, 'Europe/Paris')).toBeNull();
  });

  it('begin and end to the minute', () => {
    expect(until('2027-01-15T20:59:59Z', 'Europe/Paris')).toBeNull();
    expect(until('2027-01-15T21:00:00Z', 'Europe/Paris')).toBe('2027-01-16T07:00:00.000Z');
    expect(until('2027-01-16T06:59:30Z', 'Europe/Paris')).toBe('2027-01-16T07:00:00.000Z');
    expect(until('2027-01-16T07:00:00Z', 'Europe/Paris')).toBeNull();
  });

  it('the end follows a clock change', () => {
    expect(until('2027-03-27T22:00:00Z', 'Europe/Paris')).toBe('2027-03-28T06:00:00.000Z');
    expect(until('2027-10-30T21:00:00Z', 'Europe/Paris')).toBe('2027-10-31T07:00:00.000Z');
    expect(until('2027-03-28T00:30:00Z', 'Europe/Paris', 1, 2)).toBe('2027-03-28T01:00:00.000Z');
  });

  it('may begin and end within an hour, in a timezone that is not at a whole one', () => {
    expect(until('2027-01-15T16:59:59Z', 'Asia/Kolkata', 22.5, 7.25)).toBeNull();
    expect(until('2027-01-15T17:00:00Z', 'Asia/Kolkata', 22.5, 7.25)).toBe('2027-01-16T01:45:00.000Z');
    // The end comes twice, and the first one counts.
    expect(until('2027-10-31T00:10:00Z', 'Europe/Paris', 22, 2.5)).toBe('2027-10-31T00:30:00.000Z');
    expect(until('2027-10-31T01:10:00Z', 'Europe/Paris', 22, 2.5)).toBeNull();
  });

  it('hours that do not cross midnight', () => {
    expect(until('2027-01-15T12:30:00Z', 'UTC', 12, 14)).toBe('2027-01-15T14:00:00.000Z');
    expect(until('2027-01-15T11:59:00Z', 'UTC', 12, 14)).toBeNull();
    expect(until('2027-01-15T14:00:00Z', 'UTC', 12, 14)).toBeNull();
    expect(until('2027-01-15T14:00:00Z', 'UTC', 8, 8)).toBeNull();
    expect(until('2027-01-15T23:30:00Z', 'UTC', 22, 0)).toBe('2027-01-16T00:00:00.000Z');
  });
});
