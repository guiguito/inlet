import { useId, useState } from 'react';
import { axisTicks, useWidth } from '@/lib/chart';
import type { AnalyticsTrendAnswer, AnalyticsTrendPoint } from '@/lib/api';
import { cn } from '@/lib/utils';

/**
 * A trend (UX Analytics AN-060 to AN-067, PRD 8.1 Insights → Events): a line per series or
 * split value, in plain SVG as the crash timeline is drawn — no chart library.
 *
 * - An incomplete period (the one containing now, or one the covered range cuts) is drawn
 *   dashed and its point hollow, so it is marked by shape and not by colour alone (section 11).
 * - Any part of the range before the oldest event kept is shaded, with the note of AN-065.
 * - Below the drawing, a table of every value per period, which is also the chart's accessible
 *   table: the drawing itself is `aria-hidden`.
 *
 * - Optional markers (the Overview's app versions, AN-142): a dashed vertical line on the period
 *   each starts, and the same list as text under the drawing.
 *
 * - A gap (a point whose value is null: a funnel's entry group with no entries, whose conversion
 *   is undefined rather than 0%) has no point, breaks the line, and reads "—" in the table.
 *
 * Every label is user-authored or data (event names, split values) and is rendered as text.
 */

/** A trend answer whose points may be gaps (`value: null`); every trend answer is one. */
export type ChartPoint = Omit<AnalyticsTrendPoint, 'value'> & { value: number | null };
export type ChartAnswer = Omit<AnalyticsTrendAnswer, 'series'> & {
  series: (Omit<AnalyticsTrendAnswer['series'][number], 'points'> & { points: ChartPoint[] })[];
};

/** The series colours of index.css, in fixed order; Other and None are the neutral ones. */
export function seriesColor(index: number, group?: string): string {
  if (group === 'none' || group === 'other' || index > 9) return 'var(--series-other)';
  return `var(--series-${index + 1})`;
}

const format = (value: number) => (Number.isInteger(value) ? value.toLocaleString() : value.toLocaleString(undefined, { maximumFractionDigits: 2 }));

/** "Events are kept from September 1. Earlier days have no data." (AN-065, PRD 8.1). */
export function keptFromNote(keptFrom: string): string {
  const date = new Date(`${keptFrom}T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return `Events are kept from ${date}. Earlier days have no data.`;
}

/** The wash under one line: a closed shape per unbroken run of points. */
function areaUnder(points: ([number, number] | null)[], base: number): string {
  const runs: [number, number][][] = [[]];
  for (const point of points) {
    if (point) runs.at(-1)!.push(point);
    else runs.push([]);
  }
  return runs
    .filter((run) => run.length > 1)
    .map((run) => `M${run[0]![0]},${base}L${run.map((point) => point.join(',')).join('L')}L${run.at(-1)![0]},${base}Z`)
    .join('');
}

export type ChartMarker = { day: string; label: string };

/** `counts`: of how many each period's values are, one more column of the table. It is not drawn. */
export function TrendChart({ answer, markers = [], className, counts }: { answer: ChartAnswer; markers?: ChartMarker[]; className?: string; counts?: { label: string; values: number[] } }) {
  const id = useId();
  const periods = answer.series[0]?.points ?? [];
  const [frame, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const height = 272;
  const ticks = axisTicks(Math.max(1, ...answer.series.flatMap((series) => series.points.flatMap((point) => (point.value === null ? [] : [point.value])))));
  const max = ticks.at(-1)!;
  const pad = { top: 20, right: 16, bottom: 28, left: 14 + 7 * Math.max(...ticks.map((tick) => format(tick).length)) };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const step = periods.length > 1 ? innerW / (periods.length - 1) : innerW;
  const x = (index: number) => pad.left + (periods.length > 1 ? index * step : innerW / 2);
  const y = (value: number) => pad.top + innerH - (value / max) * innerH;
  const labelEvery = Math.max(1, Math.ceil(periods.length / Math.max(2, Math.floor(innerW / 96))));
  // The day each period starts on, to compare with the oldest day kept (an hour's local date).
  const dayOf = (start: string) => start.slice(0, 10);
  const keptFrom = answer.keptFrom;
  // The periods wholly before the oldest day kept: each ends before the next one starts. The
  // period that holds that day is cut, and marked incomplete rather than shaded.
  const shaded =
    keptFrom && answer.range.from < keptFrom
      ? periods.filter((_, index) => {
          const next = periods[index + 1];
          return next ? dayOf(next.start) <= keptFrom : answer.range.to < keptFrom;
        }).length
      : 0;
  // With many periods the line alone reads better; a point stays where it is the only mark there is.
  const pointShown = (points: ChartPoint[], index: number) => step >= 18 || points[index]!.incomplete || ((points[index - 1]?.value ?? null) === null && (points[index + 1]?.value ?? null) === null);
  // Versions first seen on one day share a line and a label.
  const markersByDay = [...new Set(markers.map((marker) => marker.day))].map((day) => ({ day, label: markers.filter((marker) => marker.day === day).map((marker) => marker.label).join(', ') }));
  // The table sits beside the drawing where the page is wide and its columns are few.
  const beside = answer.series.length <= 2 && !counts;

  return (
    <div className={cn('@container space-y-4', className)}>
      {shaded > 0 && keptFrom ? (
        <p className="text-[13px] text-muted-foreground" data-testid="kept-from-note">
          {keptFromNote(keptFrom)}
        </p>
      ) : null}
      {answer.series.some((series) => series.notice === 'range_outside_retention') ? (
        <p className="text-[13px] text-muted-foreground" data-testid="range-outside-retention">
          This range is entirely before the oldest event kept, so it has no data.
        </p>
      ) : null}

      <div className={cn('grid grid-cols-1 gap-6', beside && '@4xl:grid-cols-[minmax(0,1fr)_20rem]')}>
        <div className="min-w-0 space-y-3">
          {answer.series.length > 1 ? (
            <ul className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]" aria-label="Series">
              {answer.series.map((series, index) => (
                <li key={`${series.label}-${index}`} className="flex items-center gap-2">
                  <span className="h-0.5 w-4 rounded-full" style={{ backgroundColor: seriesColor(index, series.group) }} aria-hidden="true" />
                  <span>{series.label}</span>
                </li>
              ))}
            </ul>
          ) : null}

          <div
            ref={frame}
            className="relative"
            onPointerLeave={() => setHover(null)}
            onPointerMove={(event) => {
              if (periods.length === 0) return;
              const at = event.clientX - event.currentTarget.getBoundingClientRect().left;
              setHover(Math.min(periods.length - 1, Math.max(0, Math.round((at - pad.left) / step))));
            }}
          >
            <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block max-w-full text-muted-foreground" aria-hidden="true" focusable="false" data-testid="trend-chart">
              {ticks.map((tick) => (
                <g key={tick}>
                  <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke="var(--border)" />
                  <text x={pad.left - 8} y={y(tick) + 4} textAnchor="end" fontSize={11} fill="currentColor" className="numeric">
                    {format(tick)}
                  </text>
                </g>
              ))}
              {shaded > 0 ? (
                <rect
                  x={pad.left}
                  y={pad.top}
                  width={Math.max(2, x(Math.max(0, shaded - 1)) - pad.left + (shaded === periods.length ? 0 : step / 2))}
                  height={innerH}
                  fill="currentColor"
                  fillOpacity={0.09}
                  data-testid="kept-from-band"
                />
              ) : null}
              {periods.map((point, index) =>
                index % labelEvery === 0 ? (
                  <text key={point.start} x={x(index)} y={height - 8} textAnchor={index === 0 ? 'start' : x(index) > width - 48 ? 'end' : 'middle'} fontSize={11} fill="currentColor" className="numeric">
                    {point.label}
                  </text>
                ) : null,
              )}
              {markersByDay.map((marker) => {
                const index = periods.findIndex((point) => dayOf(point.start) === marker.day);
                if (index === -1) return null;
                const right = x(index) > width - 24 - marker.label.length * 7;
                return (
                  <g key={`${marker.day}-${marker.label}`} data-testid="chart-marker">
                    <line x1={x(index)} x2={x(index)} y1={pad.top - 6} y2={pad.top + innerH} stroke="currentColor" strokeOpacity={0.6} strokeDasharray="4 4" />
                    <text x={x(index) + (right ? -5 : 5)} y={pad.top - 6} textAnchor={right ? 'end' : 'start'} fontSize={11} fontWeight={600} fill="currentColor">
                      {marker.label}
                    </text>
                  </g>
                );
              })}
              {hover !== null ? <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + innerH} stroke="currentColor" strokeOpacity={0.5} /> : null}
              {answer.series.map((series, seriesIndex) => {
                const color = answer.series.length === 1 ? 'var(--primary)' : seriesColor(seriesIndex, series.group);
                return (
                  <g key={`${series.label}-${seriesIndex}`} data-testid="trend-line">
                    {answer.series.length === 1 ? <path d={areaUnder(series.points.map((point, index) => (point.value === null ? null : [x(index), y(point.value)])), y(0))} fill={color} fillOpacity={0.1} /> : null}
                    {series.points.slice(1).map((point, index) => {
                      const previous = series.points[index]!;
                      if (previous.value === null || point.value === null) return null;
                      return (
                          <line key={point.start} x1={x(index)} y1={y(previous.value)} x2={x(index + 1)} y2={y(point.value)} stroke={color} strokeWidth={2} strokeLinecap="round" strokeDasharray={point.incomplete || previous.incomplete ? '4 5' : undefined} />
                      );
                    })}
                    {series.points.map((point, index) =>
                      point.value === null || !(pointShown(series.points, index) || hover === index) ? null : (
                        <circle key={point.start} cx={x(index)} cy={y(point.value)} r={hover === index ? 5 : point.incomplete ? 4 : 3} stroke={point.incomplete ? color : 'var(--card)'} strokeWidth={point.incomplete ? 1.75 : 1.5} fill={point.incomplete ? 'var(--card)' : color} />
                      ),
                    )}
                  </g>
                );
              })}
            </svg>
            {hover !== null && periods[hover] ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-2 z-10 min-w-36 max-w-64 rounded-md border bg-popover px-3 py-2 text-xs shadow-md"
                style={x(hover) > width / 2 ? { right: width - x(hover) + 12 } : { left: x(hover) + 12 }}
              >
                <p className="mb-1 text-muted-foreground">
                  {periods[hover].label}
                  {periods[hover].incomplete ? ' (incomplete)' : ''}
                </p>
                {answer.series.map((series, index) => {
                  const value = series.points[hover]?.value;
                  return (
                    <p key={`${series.label}-${index}`} className="flex items-center gap-2 py-0.5">
                      <span className="h-0.5 w-3 shrink-0 rounded-full" style={{ backgroundColor: answer.series.length === 1 ? 'var(--primary)' : seriesColor(index, series.group) }} />
                      <span className="truncate">{series.label}</span>
                      <span className="numeric ml-auto pl-3 font-semibold">{value === null || value === undefined ? '—' : format(value)}</span>
                    </p>
                  );
                })}
              </div>
            ) : null}
          </div>
          <div className="max-w-[80ch] space-y-1 text-xs text-muted-foreground">
            <p>A dashed segment and a hollow point mark a period that is not complete: the one under way, or one the data kept only partly covers.</p>
            {markers.length > 0 ? <p data-testid="chart-markers">{markers.map((marker) => `${marker.label} on ${marker.day}`).join('; ')}.</p> : null}
          </div>
        </div>

        <div className={cn('relative max-h-80 self-start overflow-auto rounded-md border', beside && '@4xl:max-h-[21rem]')} tabIndex={0} role="region" aria-label="Values per period">
          <table className="w-full text-[13px]" aria-labelledby={`${id}-caption`} data-testid="trend-table">
            <caption id={`${id}-caption`} className="sr-only">
              The values of every series per period
            </caption>
            <thead className="sticky top-0 bg-rail text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">
                Period
              </th>
              {answer.series.map((series, index) => (
                <th key={`${series.label}-${index}`} scope="col" className="px-3 py-2 text-right font-medium">
                  {series.label}
                </th>
              ))}
              {counts ? (
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  {counts.label}
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {periods.map((point, row) => (
              <tr key={point.start} className="border-t">
                <th scope="row" className="whitespace-nowrap px-3 py-1.5 text-left font-normal">
                  {point.label}
                  {point.incomplete ? <span className="text-muted-foreground"> (incomplete)</span> : null}
                </th>
                {answer.series.map((series, index) => (
                  <td key={`${series.label}-${index}`} className="numeric px-3 py-1.5 text-right">
                    {series.points[row]?.value === null ? '—' : format(series.points[row]?.value ?? 0)}
                  </td>
                ))}
                {counts ? <td className="numeric px-3 py-1.5 text-right">{format(counts.values[row] ?? 0)}</td> : null}
              </tr>
            ))}
          </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
