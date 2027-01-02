import { useState } from 'react';
import type { ChartMark, ExperimentResults } from '@inlet/shared';
import { axisTicks, useWidth } from '@/lib/chart';
import { differenceText, isShare } from '@/lib/experiments';
import { notEnough } from './metric-table';
import { TrendChart, seriesColor, type ChartAnswer } from '@/components/trend-chart';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';

type Results = ExperimentResults;
type Metric = Results['metrics'][number];

const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

const markText = (mark: ChartMark) =>
  mark.kind === 'appVersion'
    ? `App ${mark.version} first seen`
    : mark.kind === 'planned'
      ? 'Planned number reached'
      : `${mark.version ? `Version ${mark.version}` : 'A publication'} ${mark.effect === 'ends' ? 'ended the run' : mark.effect === 'values' ? 'changed what a variant gives' : 'changed the population'}`;

const INTERRUPTED = { store_away: 'the event store was away', events_refused: 'events were refused', retention: 'storage had dropped the events' };

type Note = { number: number; from: string; to: string; text: string; kind: 'mark' | 'interruption' };
/** EX-057, EX-042: what the chart marks, in order, each with the number it has on the drawing. What happened on one day has one. */
function notesOf({ chart, interruptions }: Results): Note[] {
  const marks = new Map<string, string[]>();
  for (const mark of chart.marks) marks.set(mark.day, [...(marks.get(mark.day) ?? []), markText(mark)]);
  return [
    ...[...marks].map(([day, texts]) => ({ from: day, to: day, kind: 'mark' as const, text: `${shortDay(day)}: ${texts.join('. ')}.` })),
    ...interruptions.map(({ from, to, reason }) => {
      const days = [from, to].map((at) => at.slice(0, 10)) as [string, string];
      return { from: days[0], to: days[1], kind: 'interruption' as const, text: `${days.map(shortDay).join(' to ')}: interruption, ${INTERRUPTED[reason]}.` };
    }),
  ]
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
    .map((note, at) => ({ ...note, number: at + 1 }));
}

/** Every day from the first to the last of what is drawn, those without a figure too. */
function everyDay(days: string[]): string[] {
  const sorted = days.toSorted();
  const out: string[] = [];
  for (let at = Date.parse(sorted[0]!); at <= Date.parse(sorted.at(-1)!); at += 86_400_000) out.push(new Date(at).toISOString().slice(0, 10));
  return out;
}

/** EX-057: the difference on the primary metric with its range as it was known each day, then each variant by day of enrolment. */
export function ResultChart({ results, metric, control }: { results: Results; metric: Metric; control: string }) {
  const { days, enrolledOn } = results.chart;
  const notes = notesOf(results);
  const others = metric.variants.map(({ variant }) => variant).filter((variant) => variant !== control);
  const scale = isShare(metric.metric) ? 100 : 1;
  const byDay: ChartAnswer = {
    interval: 'day',
    range: { from: enrolledOn[0]?.day ?? '', to: enrolledOn.at(-1)?.day ?? '' },
    timezone: 'UTC',
    keptFrom: null,
    series: metric.variants.map(({ variant }) => ({
      label: isShare(metric.metric) ? `${variant} (%)` : variant,
      points: enrolledOn.map((one) => {
        const value = one.variants.find((entry) => entry.variant === variant)?.value ?? null;
        return { start: one.day, label: shortDay(one.day), value: value === null ? null : value * scale, incomplete: false };
      }),
    })),
  } as unknown as ChartAnswer;

  if (days.length === 0) return <p className="text-sm text-muted-foreground">Nobody has been followed for the whole window yet, so there is nothing to draw.</p>;
  return (
    <Tabs defaultValue="difference">
      <TabsList aria-label="Chart">
        <TabsTrigger value="difference">Difference, day by day</TabsTrigger>
        <TabsTrigger value="enrolled">By day of enrolment</TabsTrigger>
      </TabsList>
      <TabsContent value="difference" className="mt-3 space-y-3">
        <Difference results={results} metric={metric} others={others} notes={notes} />
        <div className="max-h-64 overflow-auto rounded-md border" tabIndex={0} role="region" aria-label="The difference, day by day">
          <table className="w-full text-[13px]" data-testid="difference-table">
            <caption className="sr-only">The difference with {control} and its range, as known each day</caption>
            <thead className="sticky top-0 bg-rail text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Day
                </th>
                {others.map((variant) => (
                  <th key={variant} scope="col" className="px-3 py-2 font-medium">
                    {variant}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map((row) => (
                <tr key={row.day} className="border-t">
                  <th scope="row" className="whitespace-nowrap px-3 py-1.5 text-left font-normal">
                    {shortDay(row.day)}
                  </th>
                  {others.map((variant) => {
                    const range = row.variants.find((one) => one.variant === variant)?.difference;
                    return (
                      <td key={variant} className="numeric whitespace-nowrap px-3 py-1.5">
                        {range ? differenceText(metric.metric, range) : notEnough(results.run.finishedAt !== null)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </TabsContent>
      <TabsContent value="enrolled" className="mt-3">
        <TrendChart answer={byDay} />
      </TabsContent>
      {notes.length > 0 ? (
        <ol className="mt-2 space-y-0.5 text-xs text-muted-foreground" aria-label="What the chart marks" data-testid="chart-marks">
          {notes.map(({ number, text }) => (
            <li key={number}>
              <span className="numeric font-semibold text-foreground">{number}</span> {text}
            </li>
          ))}
        </ol>
      ) : null}
    </Tabs>
  );
}

/** A band for each range and a line for each difference, about zero. Drawn for the eye: the table says the same. */
function Difference({ results, metric, others, notes }: { results: Results; metric: Metric; others: string[]; notes: Note[] }) {
  const [frame, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const axis = everyDay([...results.chart.days.map(({ day }) => day), ...notes.flatMap(({ from, to }) => [from, to])]);
  const figures = new Map(results.chart.days.map((row) => [row.day, row]));
  const days = axis.map((day) => figures.get(day) ?? { day, variants: [] });
  const scale = isShare(metric.metric) ? 100 : 1;
  const of = (at: number, variant: string) => days[at]!.variants.find((one) => one.variant === variant)?.difference ?? null;
  const all = days.flatMap((_, at) => others.flatMap((variant) => (of(at, variant) ? [of(at, variant)!.low, of(at, variant)!.high] : [])));
  if (all.length === 0) return <p className="text-sm text-muted-foreground">No range yet: not enough people.</p>;
  const height = 240;
  const pad = { top: notes.length > 0 ? 24 : 12, right: 12, bottom: 26, left: 48 };
  const ticks = axisTicks(Math.max(...all.map(Math.abs)) * scale || 1, 2);
  const max = ticks.at(-1)!;
  const signedTicks = [...ticks.slice(1).map((tick) => -tick).reverse(), ...ticks];
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const x = (at: number) => pad.left + (days.length > 1 ? (at * innerW) / (days.length - 1) : innerW / 2);
  const y = (value: number) => pad.top + innerH / 2 - ((value * scale) / max) * (innerH / 2);
  const every = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(innerW / 80))));
  return (
    <div className="space-y-2">
      {others.length > 1 ? (
        <ul className="flex flex-wrap gap-x-4 text-[13px]" aria-label="Series">
          {others.map((variant, index) => (
            <li key={variant} className="flex items-center gap-2">
              <span className="h-0.5 w-4" style={{ backgroundColor: seriesColor(index) }} aria-hidden="true" />
              {variant}
            </li>
          ))}
        </ul>
      ) : null}
      <div
        ref={frame}
        className="relative"
        onPointerLeave={() => setHover(null)}
        onPointerMove={(event) => {
          const at = event.clientX - event.currentTarget.getBoundingClientRect().left;
          setHover(Math.min(days.length - 1, Math.max(0, Math.round(((at - pad.left) / innerW) * (days.length - 1)))));
        }}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block max-w-full text-muted-foreground" aria-hidden="true" focusable="false" data-testid="difference-chart">
          <defs>
            <pattern id="interruption" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" x2="0" y1="0" y2="6" stroke="currentColor" strokeOpacity={0.35} strokeWidth={2} />
            </pattern>
          </defs>
          {signedTicks.map((tick) => (
            <g key={tick}>
              <line x1={pad.left} x2={width - pad.right} y1={y(tick / scale)} y2={y(tick / scale)} stroke={tick === 0 ? 'currentColor' : 'var(--border)'} />
              <text x={pad.left - 8} y={y(tick / scale) + 4} textAnchor="end" fontSize={11} fill="currentColor" className="numeric">
                {tick > 0 ? '+' : ''}
                {tick.toLocaleString()}
              </text>
            </g>
          ))}
          {days.map((row, at) =>
            at % every === 0 ? (
              <text key={row.day} x={x(at)} y={height - 8} textAnchor={at === 0 ? 'start' : x(at) > width - 40 ? 'end' : 'middle'} fontSize={11} fill="currentColor" className="numeric">
                {shortDay(row.day)}
              </text>
            ) : null,
          )}
          {notes.map(({ number, from, to, kind }, index) => {
            const [start, end] = [x(axis.indexOf(from)), x(axis.indexOf(to))];
            // A day is a point: an interruption within one is still seen.
            const width = Math.max(6, end - start);
            const middle = kind === 'mark' ? start : start + width / 2;
            return (
              <g key={number} data-kind={kind}>
                {kind === 'mark' ? (
                  <line x1={start} x2={start} y1={pad.top} y2={pad.top + innerH} stroke="currentColor" strokeOpacity={0.6} strokeDasharray="4 4" />
                ) : (
                  <rect x={start} width={width} y={pad.top} height={innerH} fill="url(#interruption)" stroke="currentColor" strokeOpacity={0.35} />
                )}
                {/* Two marks side by side have their numbers one above the other. */}
                <text x={middle} y={index % 2 ? 10 : 20} textAnchor="middle" fontSize={11} fontWeight={600} fill="var(--foreground)" className="numeric">
                  {number}
                </text>
              </g>
            );
          })}
          {others.map((variant, index) => {
            const color = others.length === 1 ? 'var(--primary)' : seriesColor(index);
            const points = days.flatMap((_, at) => (of(at, variant) ? [{ at, ...of(at, variant)! }] : []));
            const line = points.map((point) => `${x(point.at)},${y(point.value)}`).join('L');
            const band = [...points.map((point) => `${x(point.at)},${y(point.high)}`), ...points.toReversed().map((point) => `${x(point.at)},${y(point.low)}`)].join('L');
            return points.length === 0 ? null : (
              <g key={variant}>
                <path d={`M${band}Z`} fill={color} fillOpacity={0.14} />
                <path d={`M${line}`} fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" />
                {points.length === 1 ? <line x1={x(points[0]!.at)} x2={x(points[0]!.at)} y1={y(points[0]!.high)} y2={y(points[0]!.low)} stroke={color} /> : null}
                {points.length < 30 ? points.map((point) => <circle key={point.at} cx={x(point.at)} cy={y(point.value)} r={3} fill={color} stroke="var(--card)" />) : null}
              </g>
            );
          })}
          {hover !== null ? <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + innerH} stroke="currentColor" strokeOpacity={0.5} /> : null}
        </svg>
        {hover !== null && days[hover] ? (
          <div aria-hidden="true" className="pointer-events-none absolute top-2 z-10 rounded-md border bg-popover px-3 py-2 text-xs shadow-md" style={x(hover) > width / 2 ? { right: width - x(hover) + 12 } : { left: x(hover) + 12 }}>
            <p className="text-muted-foreground">{shortDay(days[hover].day)}</p>
            {others.map((variant) => (
              <p key={variant} className="numeric">
                {variant}: {of(hover, variant) ? differenceText(metric.metric, of(hover, variant)!) : '—'}
              </p>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
