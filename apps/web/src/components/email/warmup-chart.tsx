import { useId } from 'react';
import { axisTicks, roundedTop, useWidth } from '@/lib/chart';

/**
 * The volumes of a warm-up plan, a bar a day (EM-265). One series, so it takes the accent. `day`: where the plan is; the days that
 * are still to come are lighter, and today says so in words. The table under it holds every figure.
 */
export function WarmupChart({ volumes, day }: { volumes: readonly number[]; day?: number }) {
  const id = useId();
  const [frame, width] = useWidth<HTMLDivElement>();
  const height = 200;
  const ticks = axisTicks(Math.max(...volumes));
  const max = ticks.at(-1)!;
  const pad = { top: 22, right: 8, bottom: 24, left: 14 + 7 * max.toLocaleString().length };
  const base = height - pad.bottom;
  const slot = (width - pad.left - pad.right) / volumes.length;
  const bar = Math.max(2, Math.min(40, slot - 2));
  const y = (volume: number) => base - (volume / max) * (base - pad.top);
  const every = Math.max(1, Math.ceil(26 / slot));
  const last = volumes.length - 1;
  return (
    <figure className="space-y-2" aria-labelledby={id}>
      <figcaption id={id} className="text-[13px] text-muted-foreground">
        Messages a day, from {volumes[0]!.toLocaleString()} to {volumes[last]!.toLocaleString()} in {volumes.length} days
      </figcaption>
      <div ref={frame}>
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block max-w-full text-muted-foreground" aria-hidden="true" focusable="false">
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke="var(--border)" />
              <text x={pad.left - 8} y={y(tick) + 4} textAnchor="end" fontSize={11} fill="currentColor" className="numeric">
                {tick.toLocaleString()}
              </text>
            </g>
          ))}
          {volumes.map((volume, index) => {
            const left = pad.left + index * slot;
            const today = day === index + 1;
            const centre = left + slot / 2;
            return (
              <g key={index} className="group">
                {/* The whole column answers the pointer, not only its bar. */}
                <rect x={left} y={pad.top} width={slot} height={base - pad.top} fill="transparent" className="group-hover:fill-foreground/5" />
                <path d={roundedTop(centre - bar / 2, Math.min(y(volume), base - 1), bar, Math.max(1, base - y(volume)))} fill={day !== undefined && index + 1 > day ? 'color-mix(in oklab, var(--primary) 45%, var(--card))' : 'var(--primary)'} />
                {today ? (
                  <text x={Math.min(width - 24, Math.max(pad.left + 18, centre))} y={y(volume) - 7} textAnchor="middle" fontSize={11} fontWeight={600} fill="var(--foreground)" stroke="var(--card)" strokeWidth={3} paintOrder="stroke">
                    Today
                  </text>
                ) : null}
                {index % every === 0 ? (
                  <text x={centre} y={base + 16} textAnchor="middle" fontSize={11} fill="currentColor" className="numeric">
                    {index + 1}
                  </text>
                ) : null}
                <title>{`Day ${index + 1}: ${volume.toLocaleString()} messages`}</title>
              </g>
            );
          })}
        </svg>
      </div>
      <details className="text-[13px]">
        <summary className="text-muted-foreground">Every day in figures</summary>
        <ol className="numeric mt-2 grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-x-4 gap-y-1" data-testid="warmup-volumes">
          {volumes.map((volume, index) => (
            <li key={index} className="flex justify-between gap-2">
              <span className="text-muted-foreground">Day {index + 1}</span>
              <span>{volume.toLocaleString()}</span>
            </li>
          ))}
        </ol>
      </details>
    </figure>
  );
}
