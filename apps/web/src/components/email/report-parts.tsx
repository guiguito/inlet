import { useId, useState, type ReactNode } from 'react';
import type { RateName } from '@inlet/shared/email';
import type { DayRange, Figures, Rate, RangeAsk, RateValues } from '@/lib/email-messages';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { dayText, percentText } from './delivery-parts';
import { usePlace } from './parts';

/** What the Overview and the reports share: the range, a figure with what it is a figure of (EM-101), and the words of each. */

const PRESETS = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['last7Days', 'Last 7 days'],
  ['last30Days', 'Last 30 days'],
  ['last90Days', 'Last 90 days'],
  ['last12Months', 'Last 12 months'],
  ['thisMonth', 'This month'],
  ['thisYear', 'This year'],
  ['all', 'Since the first message'],
] as const;
const DAY = /^\d{4}-\d\d-\d\d$/;

/** The range is in the address, so that a view can be sent to a colleague. */
export function useRange(): RangeAsk {
  const { params } = usePlace();
  const [from, to] = [params.get('from'), params.get('until')];
  if (from && to && DAY.test(from) && DAY.test(to)) return { from, to };
  return { preset: PRESETS.some(([preset]) => preset === params.get('range')) ? params.get('range')! : 'last30Days' };
}
export function RangeField({ range, today }: { range: RangeAsk; today: string }) {
  const { go } = usePlace();
  const id = useId();
  const custom = 'from' in range;
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="space-y-1.5">
        <Label htmlFor={id}>Range</Label>
        <select
          id={id}
          className="select-native block"
          value={custom ? 'custom' : range.preset}
          onChange={(event) => go(event.target.value === 'custom' ? { range: null, from: today, until: today } : { range: event.target.value === 'last30Days' ? null : event.target.value, from: null, until: null }, { replace: true })}
        >
          {PRESETS.map(([value, words]) => (
            <option key={value} value={value}>
              {words}
            </option>
          ))}
          <option value="custom">Choose days</option>
        </select>
      </div>
      {custom ? (
        <>
          {/* A day past the other end takes it along. */}
          <DayField label="From" day={range.from} onDay={(from) => go({ from, ...(from > range.to ? { until: from } : {}) }, { replace: true })} />
          <DayField label="To" day={range.to} onDay={(until) => go({ until, ...(until < range.from ? { from: until } : {}) }, { replace: true })} />
        </>
      ) : null}
    </div>
  );
}
/** A year typed digit by digit passes through the years 2, 20 and 202: a day is taken once it can be one of a report. */
function DayField({ label, day, onDay }: { label: string; day: string; onDay: (day: string) => void }) {
  const [typed, setTyped] = useState({ text: day, day });
  return (
    <Input
      type="date"
      className="w-auto"
      aria-label={label}
      min="2000-01-01"
      max="2199-12-31"
      value={typed.day === day ? typed.text : day}
      onChange={({ target: { value } }) => {
        const next = DAY.test(value) && value >= '2000' && value < '2200' ? value : day;
        setTyped({ text: value, day: next });
        if (next !== day) onDay(next);
      }}
    />
  );
}
export const rangeText = ({ from, to }: DayRange) => (from === to ? dayText(from) : `${dayText(from)} to ${dayText(to)}`);
export const todayIn = (timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

// --- Rates ----------------------------------------------------------------------

export const RATE_WORDS: Record<RateName, string> = {
  delivery: 'Delivered',
  bounce: 'Bounced',
  hardBounce: 'Bounced for good',
  complaint: 'Reported as spam',
  unsubscribe: 'Unsubscribed',
  failed: 'Failed',
  unknown: 'Outcome unknown',
  clicksPerDelivered: 'Clicks per message',
  opensPerDelivered: 'Openings per message',
  click: 'Clicked, of those tracked',
  open: 'Opened, of those tracked',
};
const isCount = (name: RateName) => name === 'clicksPerDelivered' || name === 'opensPerDelivered';
/** A share, or for clicks a number per message, which is no share of people. */
export const rateText = (name: RateName, value: number | null) => (value === null ? '—' : isCount(name) ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : percentText(value));

function changeText(name: RateName, now: number, before: number): string {
  // Between the two as they are written, so that whoever subtracts finds the same.
  const parts = isCount(name) ? 100 : 10_000;
  const gap = (Math.round(now * parts) - Math.round(before * parts)) / parts;
  const size = isCount(name) ? Math.abs(gap).toLocaleString(undefined, { maximumFractionDigits: 2 }) : `${(Math.abs(gap) * 100).toLocaleString(undefined, { maximumFractionDigits: 2 })} points`;
  if (/^0(?: points)?$/.test(size)) return 'as before';
  return `${gap > 0 ? 'up' : 'down'} ${size}`;
}
/** The share is written large just above: once is enough. */
const belowFigure = (says: string) => says.replace(/: [\d.,]+%\.$/, '.');
/** EM-101: a figure never stands without what it is a figure of. `before`: the same over the days before (EM-104). */
export function RateFigure({ name, rate, before }: { name: RateName; rate: Rate | null; before?: Rate | null }) {
  return (
    <div className="min-w-0 space-y-1 px-4 py-4 sm:px-5" data-testid={`rate-${name}`}>
      <dt className="text-[13px] text-muted-foreground">{RATE_WORDS[name]}</dt>
      <dd className="space-y-1">
        <span className="block text-xl font-semibold leading-none">{rate === null ? 'Not counted' : rateText(name, rate.value)}</span>
        {rate ? <span className="block text-[13px] leading-snug text-muted-foreground">{belowFigure(rate.says)}</span> : null}
        {before !== undefined && rate?.value != null ? <span className="numeric block text-[13px]">{before?.value == null ? 'Nothing before to compare with' : `Before: ${rateText(name, before.value)}, ${changeText(name, rate.value, before.value)}`}</span> : null}
      </dd>
    </div>
  );
}
export function Strip({ children, className }: { children: ReactNode; className?: string }) {
  // One panel divided by hairlines: each cell draws its own, and the last of a row and of a column falls outside.
  return (
    <div className={cn('overflow-hidden rounded-lg border bg-card shadow-xs', className)}>
      <dl className="-mb-px -mr-px grid grid-cols-1 min-[480px]:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(13rem,1fr))] [&>*]:border-b [&>*]:border-r">{children}</dl>
    </div>
  );
}
export function Figure({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1 px-4 py-4 sm:px-5">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="space-y-1">
        <span className="block text-xl font-semibold leading-none">{value}</span>
        {children ? <span className="block text-[13px] leading-snug text-muted-foreground">{children}</span> : null}
      </dd>
    </div>
  );
}

export const FIGURE_WORDS: Record<string, string> = {
  recipients: 'Written',
  accepted: 'Taken by the provider',
  delivered: 'Delivered',
  bouncedHard: 'Bounced for good',
  bouncedSoft: 'Bounced for now',
  bouncedSuppressed: 'On the provider’s own list',
  complained: 'Reported as spam',
  unsubscribed: 'Unsubscribed',
  failed: 'Failed',
  unknown: 'Outcome unknown',
  canceled: 'Canceled',
  skipped: 'Not sent',
  clicks: 'Clicks',
  machineClicks: 'Clicks by machines',
  opens: 'Openings',
  machineOpens: 'Openings by machines',
};
export const count = (value: number | null | undefined) => (value === null || value === undefined ? '—' : value.toLocaleString());

/** The columns of every table of reports. */
export const COLUMNS: { label: string; cell: (row: { figures: Figures; rates: RateValues }) => string }[] = [
  { label: 'Messages', cell: ({ figures }) => count(figures.recipients) },
  { label: 'Delivered', cell: ({ rates }) => percentText(rates.delivery) },
  { label: 'Bounced', cell: ({ rates }) => percentText(rates.bounce) },
  { label: 'Spam', cell: ({ rates }) => percentText(rates.complaint) },
  { label: 'Clicks', cell: ({ figures }) => count(figures.clicks) },
];
