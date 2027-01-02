import type { ExperimentResults } from '@inlet/shared';
import { differenceText, isShare, metricLabel, valueText } from '@/lib/experiments';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Metric = ExperimentResults['metrics'][number];

const NOT_ENOUGH = 'Not enough people yet';

/**
 * EX-050: a metric, variant by variant, against control. A range that is not there says that there are not enough people, and never that
 * there is no harm (EX-054, EX-055). `decides`: whether the verdict reads it.
 */
export function MetricTable({ metric, control }: { metric: Metric; control: string }) {
  const name = metricLabel(metric.metric, metric.funnelName);
  const wished = metric.metric.kind === 'crashFree' || metric.metric.direction === 'up' ? 'more is better' : 'less is better';
  const capped = metric.metric.kind === 'sum' && metric.metric.cap !== undefined ? metric.metric.cap : null;
  return (
    <div className="space-y-2" data-testid={`metric-${metric.key}`}>
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h4 className="text-sm font-semibold">{name}</h4>
        <span className="text-[13px] text-muted-foreground">{wished}</span>
        {metric.addedAt ? <span className="text-[13px] text-muted-foreground">Added during the run: measured on those who matured since.</span> : null}
        {metric.endedAt ? <span className="text-[13px] font-medium">Ended: it keeps its last result.</span> : null}
      </div>
      <Table region={name}>
          <TableHeader>
            <TableRow>
              <TableHead>Variant</TableHead>
              <TableHead className="text-right">Followed</TableHead>
              <TableHead className="text-right">{isShare(metric.metric) ? 'Share' : 'Mean'}</TableHead>
              <TableHead>Difference with {control}</TableHead>
              <TableHead>Relative</TableHead>
              {metric.role === 'guardrail' ? <TableHead>Harm</TableHead> : null}
              {capped !== null ? <TableHead className="text-right">Without the cap</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {metric.variants.map((one) => (
              <TableRow key={one.variant}>
                <TableCell className="font-mono text-xs">
                  {one.variant}
                  {one.variant === control ? <span className="font-sans text-muted-foreground"> (control)</span> : null}
                </TableCell>
                <TableCell className="numeric text-right">{one.units.toLocaleString('en-US')}</TableCell>
                <TableCell className="numeric text-right">{one.value === null ? '—' : valueText(metric.metric, one.value)}</TableCell>
                <TableCell className="numeric min-w-24">{one.variant === control ? '—' : one.difference ? differenceText(metric.metric, one.difference) : NOT_ENOUGH}</TableCell>
                <TableCell className="numeric whitespace-nowrap">{one.relative ? differenceText(metric.metric, one.relative, true) : '—'}</TableCell>
                {metric.role === 'guardrail' ? (
                  <TableCell className={one.harmed ? 'whitespace-nowrap font-semibold text-destructive' : 'whitespace-nowrap'}>
                    {one.variant === control ? '—' : one.harmed === undefined ? NOT_ENOUGH : one.harmed ? 'Harmed' : 'No harm seen'}
                  </TableCell>
                ) : null}
                {capped !== null ? (
                  <TableCell className="numeric text-right">
                    {one.uncapped === null || one.uncapped === undefined ? '—' : valueText(metric.metric, one.uncapped)} ({(one.capped ?? 0).toLocaleString('en-US')} capped at {capped.toLocaleString('en-US')})
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
      </Table>
    </div>
  );
}
