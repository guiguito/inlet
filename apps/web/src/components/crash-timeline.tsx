import { useId } from 'react';
import { axisTicks, useWidth } from '@/lib/chart';
import type { CrashTimeline as Timeline } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * CR-048, CR-049: reports per day as bars, new groups per day as a second row of bars
 * on their own scale (never a second axis over the first), and a marker on the day each release was first seen. Plain SVG, no chart library: two series and a few
 * vertical lines do not need one, and a dependency is a thing to audit.
 *
 * Accessibility (section 11): the drawing is `aria-hidden`; the numbers are in a
 * visually hidden table beside it, so a screen reader gets the data and not the picture.
 */
export const TIMELINE_RANGES = [7, 30, 90] as const;
export type TimelineRange = (typeof TIMELINE_RANGES)[number];

export function CrashTimelineChart({
  timeline,
  range,
  onRangeChange,
  title,
  showNewGroups = true,
  className,
}: {
  timeline: Timeline | undefined;
  range: TimelineRange;
  onRangeChange: (range: TimelineRange) => void;
  title: string;
  /** Off for a single group, whose "new groups" series is always zero. */
  showNewGroups?: boolean;
  className?: string;
}) {
  const id = useId();
  const days = timeline?.days ?? [];
  const [frame, width] = useWidth<HTMLDivElement>();
  const lane = showNewGroups ? 44 : 0;
  const height = 196 + lane;
  const ticks = axisTicks(Math.max(1, ...days.map((d) => d.reports)), 3);
  const maxReports = ticks.at(-1)!;
  const maxGroups = Math.max(1, ...days.map((d) => d.newGroups));
  const pad = { top: 20, right: 8, bottom: 24 + lane, left: 14 + 7 * maxReports.toLocaleString().length };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const slot = days.length > 0 ? innerW / days.length : innerW;
  const bar = Math.min(28, Math.max(1.5, slot - Math.max(2, slot * 0.28)));
  const x = (index: number) => pad.left + index * slot;
  const yReports = (value: number) => pad.top + innerH - (value / maxReports) * innerH;
  const base = pad.top + innerH;
  const laneBase = height - 4;
  const laneH = lane - 22;
  const dayIndex = new Map(days.map((d, i) => [d.day, i]));
  const total = days.reduce((sum, d) => sum + d.reports, 0);
  const totalGroups = days.reduce((sum, d) => sum + d.newGroups, 0);
  const labelEvery = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(innerW / 72))));

  return (
    <div className={cn('space-y-2', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] text-muted-foreground" id={`${id}-title`}>
          {title}: <span className="numeric text-foreground">{total}</span> reports
          {showNewGroups ? (
            <>
              , <span className="numeric text-foreground">{totalGroups}</span> new groups
            </>
          ) : null}{' '}
          in the last {range} days
        </p>
        <div className="flex gap-0.5 rounded-lg bg-secondary p-1" role="group" aria-label="Timeline range">
          {TIMELINE_RANGES.map((option) => (
            <Button
              key={option}
              size="sm"
              variant="ghost"
              className={cn('h-6 px-2.5', option === range ? 'bg-card shadow-xs hover:bg-card' : 'text-muted-foreground')}
              aria-pressed={option === range}
              onClick={() => onRangeChange(option)}
            >
              {option}d
            </Button>
          ))}
        </div>
      </div>

      <div ref={frame}>
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block max-w-full text-muted-foreground" aria-hidden="true" focusable="false">
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={pad.left} x2={width - pad.right} y1={yReports(tick)} y2={yReports(tick)} stroke="var(--border)" />
              <text x={pad.left - 8} y={yReports(tick) + 4} textAnchor="end" fontSize={11} fill="currentColor" className="numeric">
                {tick.toLocaleString()}
              </text>
            </g>
          ))}
          {showNewGroups ? (
            <text x={pad.left} y={laneBase - laneH - 5} fontSize={11} fill="currentColor">
              New groups
            </text>
          ) : null}
          {days.map((d, i) => {
            const left = x(i) + (slot - bar) / 2;
            const top = yReports(d.reports);
            const groupsH = d.newGroups === 0 ? 0 : Math.max(3, (d.newGroups / maxGroups) * (laneH - 4));
            return (
              <g key={d.day} className="group">
                {/* The whole column answers the pointer, not only its bar. */}
                <rect x={x(i)} y={pad.top} width={slot} height={height - pad.top} fill="transparent" className="group-hover:fill-foreground/5" />
                {d.reports > 0 ? <path d={roundedTop(left, top, bar, base - top)} className="fill-primary" /> : null}
                {groupsH > 0 ? <path d={roundedTop(left, laneBase - groupsH, bar, groupsH)} className="fill-foreground/70" /> : null}
                {i % labelEvery === 0 ? (
                  <text x={x(i) + slot / 2} y={base + 16} textAnchor="middle" fontSize={11} fill="currentColor" className="numeric">
                    {d.day.slice(5)}
                  </text>
                ) : null}
                <title>{`${d.day}: ${d.reports} reports${showNewGroups ? `, ${d.newGroups} new groups` : ''}`}</title>
              </g>
            );
          })}
          {(timeline?.releases ?? []).map((release) => {
            const index = dayIndex.get(release.day);
            if (index === undefined) return null;
            const px = x(index) + slot / 2;
            const right = px > width - 64;
            return (
              <g key={`${release.version}-${release.day}`} className="pointer-events-none">
                <line x1={px} x2={px} y1={pad.top - 6} y2={base} stroke="currentColor" strokeDasharray="4 4" strokeOpacity={0.7} />
                <text x={px + (right ? -5 : 5)} y={pad.top - 6} textAnchor={right ? 'end' : 'start'} fontSize={11} fontWeight={600} fill="currentColor">
                  {release.version}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* On a wrapper: a table ignores the clipped width sr-only gives it and widens the page. */}
      <div className="sr-only">
      <table aria-labelledby={`${id}-title`}>
        <thead>
          <tr>
            <th>Day</th>
            <th>Reports</th>
            {showNewGroups ? <th>New groups</th> : null}
            <th>Releases first seen</th>
          </tr>
        </thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.day}>
              <td>{d.day}</td>
              <td>{d.reports}</td>
              {showNewGroups ? <td>{d.newGroups}</td> : null}
              <td>{(timeline?.releases ?? []).filter((r) => r.day === d.day).map((r) => r.version).join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  );
}

/** A bar square at its baseline and rounded at its data end. */
function roundedTop(x: number, y: number, width: number, height: number): string {
  const r = Math.min(3, width / 2, height);
  return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
}

/** CR-049: the small per-row sparkline, with its numbers as the accessible name. */
export function Sparkline({ values, className }: { values: number[]; className?: string }) {
  const width = 96;
  const height = 24;
  const max = Math.max(1, ...values);
  const slot = values.length > 0 ? width / values.length : width;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className={cn('h-6 w-24 text-primary', className)}
      role="img"
      aria-label={`Reports per day, last ${values.length} days: ${values.join(', ')}`}
    >
      {values.map((value, index) => (
        <rect
          key={index}
          x={index * slot + slot * 0.2}
          y={height - (value / max) * height}
          width={Math.max(1, slot * 0.6)}
          height={(value / max) * height}
          fill="currentColor"
        />
      ))}
    </svg>
  );
}
