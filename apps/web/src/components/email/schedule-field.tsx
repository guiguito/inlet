import { useMemo } from 'react';
import { Input } from '@/components/ui/input';
import { Field } from './parts';
import { BothTimes, cityOf, clockChange, readerZone, readLocal } from './sending-parts';

/** A date, a time and a zone chosen from a list, with the result in both that zone and the reader's (hub 8.1). */

export type When = { date: string; time: string; timezone: string };
/** Tomorrow at nine, there. */
export const tomorrow = (timezone: string): When => ({ date: new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now() + 86_400_000), time: '09:00', timezone });
/** `zone`: that of the newsletter of an issue, which may be another since it was scheduled. The instant stays. */
export function whenOf({ at, local, timezone }: { at: string; local: string; timezone: string }, zone = timezone): When {
  if (zone === timezone) return { date: local.slice(0, 10), time: local.slice(11, 16), timezone };
  const there = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(at));
  return { date: there.slice(0, 10), time: there.slice(11, 16), timezone: zone };
}
export const localOf = ({ date, time }: When) => `${date}T${time}`;
/** The instant, or what is wrong with it. */
export function readWhen(when: When): { at: Date; resolved: 'exact' | 'skipped' | 'repeated' } | { problem: string } {
  const found = readLocal(localOf(when), when.timezone);
  if (!found || when.date < '2000') return { problem: 'Give a date and a time.' };
  return found.at.getTime() <= Date.now() ? { problem: `That time has passed in ${cityOf(when.timezone)}. Choose a later one.` } : found;
}

/** `zoneFixed`: an issue leaves by the clocks of its newsletter, and no other. */
export function ScheduleField({ when, onChange, zoneFixed = false, verb = 'It leaves' }: { when: When; onChange: (when: When) => void; zoneFixed?: boolean; verb?: string }) {
  const zones = useMemo(() => [...new Set([when.timezone, readerZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])].sort(), [when.timezone]);
  const found = readWhen(when);
  const change = 'at' in found ? clockChange(localOf(when), when.timezone, found.resolved, found.at) : null;
  return (
    <div className="space-y-3" data-testid="schedule-field">
      <div className="grid grid-cols-2 items-start gap-3 sm:grid-cols-[auto_auto_minmax(0,1fr)]">
        <Field label="Date">{(id) => <Input id={id} type="date" min="2000-01-01" max="2199-12-31" value={when.date} onChange={(event) => onChange({ ...when, date: event.target.value })} />}</Field>
        <Field label="Time">{(id) => <Input id={id} type="time" value={when.time} onChange={(event) => onChange({ ...when, time: event.target.value })} />}</Field>
        <Field label="Timezone" className="col-span-2 sm:col-span-1">
          {(id) => (
            <select id={id} className="select-native w-full" value={when.timezone} disabled={zoneFixed} onChange={(event) => onChange({ ...when, timezone: event.target.value })}>
              {zones.map((zone) => (
                <option key={zone} value={zone}>
                  {zone.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <div className="space-y-1 text-sm" aria-live="polite">
        {'problem' in found ? (
          <p className="text-destructive">{found.problem}</p>
        ) : (
          <>
            <p>
              {verb} on <BothTimes at={found.at} timezone={when.timezone} />.
            </p>
            {change ? <p className="font-medium">{change}</p> : null}
          </>
        )}
      </div>
    </div>
  );
}
