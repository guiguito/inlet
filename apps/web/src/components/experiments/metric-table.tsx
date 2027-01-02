import type { ReactNode } from 'react';
import type { ExperimentResults } from '@inlet/shared';
import { differenceText, isShare, metricLabel, valueText } from '@/lib/experiments';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Metric = ExperimentResults['metrics'][number];

/** EX-055. Once nobody is followed any more, no more will come. */
export const notEnough = (finished: boolean) => (finished ? 'Not enough people' : 'Not enough people yet');

/**
 * EX-050: a metric, variant by variant, against control. A range that is not there says that there are not enough people, and never that
 * there is no harm (EX-054, EX-055). Where it has no room for a table, each variant is a block, its difference and its harm first.
 */
export function MetricTable({ metric, control, finished }: { metric: Metric; control: string; finished: boolean }) {
  const name = metricLabel(metric.metric, metric.funnelName);
  const wished = metric.metric.kind === 'crashFree' || metric.metric.direction === 'up' ? 'more is better' : 'less is better';
  const cap = metric.metric.kind === 'sum' ? metric.metric.cap : undefined;
  const value = isShare(metric.metric) ? 'Share' : 'Mean';
  const rows = metric.variants.map((one) => {
    const isControl = one.variant === control;
    return {
      ...one,
      isControl,
      name: (
        <>
          <span className="break-all font-mono text-xs">{one.variant}</span>
          {isControl ? <span className="text-xs text-muted-foreground"> (control)</span> : null}
        </>
      ),
      units: one.units.toLocaleString('en-US'),
      value: one.value === null ? '—' : valueText(metric.metric, one.value),
      difference: isControl ? '—' : one.difference ? differenceText(metric.metric, one.difference) : notEnough(finished),
      relative: one.relative ? differenceText(metric.metric, one.relative, true) : '—',
      harm: isControl ? '—' : one.harmed === undefined ? notEnough(finished) : one.harmed ? 'Harmed' : 'No harm seen',
      uncapped: cap === undefined ? null : `${one.uncapped === null || one.uncapped === undefined ? '—' : valueText(metric.metric, one.uncapped)} (${(one.capped ?? 0).toLocaleString('en-US')} capped at ${cap.toLocaleString('en-US')})`,
    };
  });
  const isGuardrail = metric.role === 'guardrail';
  const harmed = 'font-semibold text-destructive';
  return (
    <div className="@container space-y-2" data-testid={`metric-${metric.key}`}>
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h4 className="min-w-0 break-words text-sm font-semibold">{name}</h4>
        <span className="text-[13px] text-muted-foreground">{wished}</span>
        {metric.addedAt ? <span className="text-[13px] text-muted-foreground">Added during the run: measured on those who matured since.</span> : null}
        {metric.endedAt ? <span className="text-[13px] font-medium">Ended: it keeps its last result.</span> : null}
      </div>
      <ul className="divide-y rounded-lg border @2xl:hidden" aria-label={name}>
        {rows.map((one) => (
          <li key={one.variant} className="space-y-1.5 px-3 py-2.5 text-sm">
            <p>{one.name}</p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
              {one.isControl ? null : (
                <>
                  <Fact label="Difference">{one.difference}</Fact>
                  {isGuardrail ? (
                    <Fact label="Harm" className={one.harmed ? harmed : ''}>
                      {one.harm}
                    </Fact>
                  ) : null}
                  {one.relative === '—' ? null : <Fact label="Relative">{one.relative}</Fact>}
                </>
              )}
              <Fact label={value}>{one.value}</Fact>
              <Fact label="Followed">{one.units}</Fact>
              {one.uncapped === null ? null : <Fact label="Without the cap">{one.uncapped}</Fact>}
            </dl>
          </li>
        ))}
      </ul>
      <div className="hidden @2xl:block">
        <Table region={name}>
          <TableHeader>
            <TableRow>
              <TableHead>Variant</TableHead>
              <TableHead>Difference with {control}</TableHead>
              {isGuardrail ? <TableHead>Harm</TableHead> : null}
              <TableHead>Relative</TableHead>
              <TableHead className="text-right">{value}</TableHead>
              <TableHead className="text-right">Followed</TableHead>
              {cap === undefined ? null : <TableHead className="text-right">Without the cap</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((one) => (
              <TableRow key={one.variant}>
                <TableCell>{one.name}</TableCell>
                <TableCell className="numeric">{one.difference}</TableCell>
                {isGuardrail ? <TableCell className={one.harmed ? `whitespace-nowrap ${harmed}` : 'whitespace-nowrap'}>{one.harm}</TableCell> : null}
                <TableCell className="numeric">{one.relative}</TableCell>
                <TableCell className="numeric text-right">{one.value}</TableCell>
                <TableCell className="numeric text-right">{one.units}</TableCell>
                {one.uncapped === null ? null : <TableCell className="numeric text-right">{one.uncapped}</TableCell>}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function Fact({ label, className = '', children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className={`numeric ${className}`}>{children}</dd>
    </>
  );
}
