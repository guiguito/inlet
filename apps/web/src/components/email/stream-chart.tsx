import { useId, useState } from 'react';
import type { Overview } from '@/lib/email-messages';
import { STREAMS, type Stream } from '@/lib/email-delivery';
import { axisTicks, roundedTop, useWidth } from '@/lib/chart';
import { dayText, STREAM_WORDS } from './delivery-parts';

/**
 * Messages taken by the provider, a bar a day, in parts by stream (EM-104). With one stream there is one series, in the accent; with
 * more, each keeps its place and colour whatever the others do. The drawing is hidden from a screen reader, which has the table under it.
 */
const COLOURS: Record<Stream, string> = { transactional: 'var(--series-1)', service: 'var(--series-2)', marketing: 'var(--series-3)' };
const GAP = 2;

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** Every day of the range, those without a message included: a gap in time is part of what the chart says. */
export function daysOf({ range, messages }: Pick<Overview, 'range' | 'messages'>): Overview['messages']['days'] {
  const known = new Map(messages.days.map((one) => [one.day, one]));
  const none = { accepted: 0, delivered: 0 };
  const days: Overview['messages']['days'] = [];
  for (let day = range.from; day <= range.to && days.length < 4_000; day = nextDay(day)) days.push(known.get(day) ?? { day, transactional: none, service: none, marketing: none });
  return days;
}

export function StreamChart({ days }: { days: Overview['messages']['days'] }) {
  const id = useId();
  const [frame, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const used = STREAMS.filter((stream) => days.some((day) => day[stream].accepted > 0));
  const streams = used.length === 0 ? (['transactional'] as const) : used;
  const colour = (stream: Stream) => (streams.length === 1 ? 'var(--primary)' : COLOURS[stream]);
  const total = (day: (typeof days)[number]) => streams.reduce((sum, stream) => sum + day[stream].accepted, 0);
  const height = 240;
  const ticks = axisTicks(Math.max(1, ...days.map(total)));
  const max = ticks.at(-1)!;
  const pad = { top: 12, right: 8, bottom: 26, left: 14 + 7 * max.toLocaleString().length };
  const base = height - pad.bottom;
  const inner = width - pad.left - pad.right;
  const slot = inner / days.length;
  const bar = Math.min(24, Math.max(1, slot - Math.max(1, Math.min(GAP + 2, slot * 0.3))));
  const y = (value: number) => base - (value / max) * (base - pad.top);
  const every = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(inner / 84))));
  const shown = hover === null ? null : days[hover];
  return (
    <figure className="space-y-3" aria-labelledby={id} data-testid="stream-chart">
      <figcaption id={id} className="sr-only">
        Messages taken by the provider, by day and stream
      </figcaption>
      {streams.length > 1 ? (
        <ul className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]" aria-label="Streams">
          {streams.map((stream) => (
            <li key={stream} className="flex items-center gap-2">
              <span aria-hidden="true" className="size-2.5 rounded-sm" style={{ backgroundColor: colour(stream) }} />
              {STREAM_WORDS[stream].name}
            </li>
          ))}
        </ul>
      ) : null}
      <div
        ref={frame}
        className="relative"
        onPointerLeave={() => setHover(null)}
        onPointerMove={(event) => {
          const at = Math.floor((event.clientX - event.currentTarget.getBoundingClientRect().left - pad.left) / slot);
          setHover(at >= 0 && at < days.length ? at : null);
        }}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block max-w-full text-muted-foreground" aria-hidden="true" focusable="false">
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke="var(--border)" />
              <text x={pad.left - 8} y={y(tick) + 4} textAnchor="end" fontSize={11} fill="currentColor" className="numeric">
                {tick.toLocaleString()}
              </text>
            </g>
          ))}
          {hover === null ? null : <rect x={pad.left + hover * slot} y={pad.top} width={slot} height={base - pad.top} className="fill-foreground/5" />}
          {days.map((day, index) => {
            const left = pad.left + index * slot + (slot - bar) / 2;
            const parts = streams.filter((stream) => day[stream].accepted > 0);
            let sum = 0;
            return (
              <g key={day.day}>
                {parts.map((stream, at) => {
                  const bottom = y(sum) - (at > 0 ? GAP : 0);
                  sum += day[stream].accepted;
                  const tall = Math.max(1, bottom - y(sum));
                  // Rounded at the data end alone: the part on top.
                  return at === parts.length - 1 ? <path key={stream} d={roundedTop(left, bottom - tall, bar, tall)} fill={colour(stream)} /> : <rect key={stream} x={left} y={bottom - tall} width={bar} height={tall} fill={colour(stream)} />;
                })}
                {index % every === 0 ? (
                  <text x={Math.min(width - 22, pad.left + index * slot + slot / 2)} y={base + 17} textAnchor="middle" fontSize={11} fill="currentColor" className="numeric">
                    {new Date(`${day.day}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
        {shown && hover !== null ? (
          <div aria-hidden="true" className="pointer-events-none absolute top-2 z-10 min-w-40 rounded-md border bg-popover px-3 py-2 text-xs shadow-md" style={hover > days.length / 2 ? { right: width - (pad.left + hover * slot) + 8 } : { left: pad.left + (hover + 1) * slot + 8 }}>
            <p className="mb-1 text-muted-foreground">{dayText(shown.day)}</p>
            {streams.map((stream) => (
              <p key={stream} className="flex items-center gap-2 py-0.5">
                <span className="size-2 rounded-sm" style={{ backgroundColor: colour(stream) }} />
                {STREAM_WORDS[stream].name}
                <span className="numeric ml-auto pl-3 font-semibold">{shown[stream].accepted.toLocaleString()}</span>
              </p>
            ))}
          </div>
        ) : null}
      </div>
      <details className="text-[13px]">
        <summary className="text-muted-foreground">Every day in figures</summary>
        <div className="mt-2 max-h-72 overflow-auto rounded-md border" tabIndex={0} role="region" aria-label="Messages by day">
          <table className="w-full" data-testid="stream-table">
            <caption className="sr-only">Messages taken by the provider and delivered, by day</caption>
            <thead className="sticky top-0 bg-rail text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Day
                </th>
                {streams.map((stream) => (
                  <th key={stream} scope="col" className="px-3 py-2 text-right font-medium">
                    {STREAM_WORDS[stream].name}
                  </th>
                ))}
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Delivered
                </th>
              </tr>
            </thead>
            <tbody>
              {[...days].reverse().map((day) => (
                <tr key={day.day} className="border-t">
                  <th scope="row" className="whitespace-nowrap px-3 py-1.5 text-left font-normal">
                    {dayText(day.day)}
                  </th>
                  {streams.map((stream) => (
                    <td key={stream} className="numeric px-3 py-1.5 text-right">
                      {day[stream].accepted.toLocaleString()}
                    </td>
                  ))}
                  <td className="numeric px-3 py-1.5 text-right">{streams.reduce((sum, stream) => sum + day[stream].delivered, 0).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
