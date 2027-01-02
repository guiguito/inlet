import { useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { ArrowLeftIcon, DownloadIcon, PencilIcon, RefreshCwIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { EXPERIMENT_GROUPS, type ExperimentDetail, type ExperimentGroup, type ExperimentResults } from '@inlet/shared';
import { ApiError } from '@/lib/api';
import { daysRun, day, endText, experimentsApi, metricLabel, unitWord, valueText, type Activity } from '@/lib/experiments';
import { formatDateTime, pluralize } from '@/lib/format';
import { SELECT, LABELS } from '@/components/analytics-events';
import { describeRule } from '@/components/config/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ResultChart } from './chart';
import { DecideDialog, ReshuffleDialog, ShipDialog, StartDialog, useExperimentRefresh } from './decide';
import { decisionText } from './list';
import { MetricTable } from './metric-table';
import type { PanelProps } from './panel';
import { PlanPanel, givenOf, usePlan } from './plan';
import { Said } from './said';

const STATES = { draft: 'Not started', running: 'Running', ended: 'Ended', decided: 'Decided' };
const NO_GIVEN = { value: '', unitsPerDay: '', variance: '' };

type Props = PanelProps & { experimentId: string };

export function ExperimentPage(props: Props) {
  const { databaseId, experimentId } = props;
  const experiment = useQuery({ queryKey: ['experiment', databaseId, experimentId], queryFn: () => experimentsApi.get(databaseId, experimentId) });
  if (experiment.isLoading) return <Skeleton className="h-64" />;
  if (!experiment.data) {
    return (
      <EmptyState
        title="This experiment could not be loaded"
        description={experiment.error instanceof ApiError ? experiment.error.message : 'Try reloading the page.'}
        action={
          <Button variant="outline" onClick={() => props.go(null)}>
            All experiments
          </Button>
        }
      />
    );
  }
  return <Experiment {...props} experiment={experiment.data} />;
}

type Dialogs = 'start' | 'reshuffle' | 'decide' | 'ship' | 'end' | 'delete' | null;

function Experiment({ databaseId, canEdit, unreachable, go, experiment }: Props & { experiment: ExperimentDetail }) {
  const [params, setParams] = useSearchParams();
  const { definition, state, runs, run } = experiment;
  const [number, setNumber] = useState<number | undefined>();
  const [by, setBy] = useState<ExperimentGroup | undefined>();
  // From the editor: "Save and start", "Reshuffle with a new key".
  const asked = params.get('start') ? 'start' : params.get('reshuffle') ? 'reshuffle' : null;
  const [dialog, setDialog] = useState<Dialogs>(canEdit ? asked : null);
  const given = (() => {
    try {
      return { ...NO_GIVEN, ...(JSON.parse(params.get('given') ?? '{}') as typeof NO_GIVEN) };
    } catch {
      return NO_GIVEN;
    }
  })();
  const [byHand, setByHand] = useState(given);
  // The address is the experiment's own once what it asked for is on screen: it is the one to copy and send.
  useEffect(() => {
    if (asked) setParams({ tab: 'insights', panel: 'experiments', experiment: experiment.id }, { replace: true });
  }, [asked]);

  const results = useQuery({
    queryKey: ['experiment-results', databaseId, experiment.id, { run: number, by }],
    queryFn: () => experimentsApi.results(databaseId, experiment.id, { ...(number ? { run: number } : {}), ...(by ? { by } : {}) }),
    enabled: runs.length > 0,
    placeholderData: keepPreviousData,
  });
  const refresh = useExperimentRefresh(databaseId, experiment.id);
  const end = useMutation({
    mutationFn: () => experimentsApi.end(databaseId, experiment.id),
    onSuccess: async () => {
      await refresh();
      setDialog(null);
      toast.success('Enrolment has stopped. Who was enrolled is still followed.');
    },
    onError: failed,
  });
  const archive = useMutation({
    mutationFn: () => experimentsApi.update(databaseId, experiment.id, { archived: !experiment.archived }),
    onSuccess: async () => {
      await refresh();
      toast.success(experiment.archived ? 'Taken out of the archive.' : 'Archived.');
    },
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: () => experimentsApi.remove(databaseId, experiment.id, experiment.name),
    onSuccess: async () => {
      await refresh();
      toast.success('Experiment deleted.');
      go(null);
    },
    onError: failed,
  });
  const compute = useMutation({
    mutationFn: () => experimentsApi.refresh(databaseId, experiment.id),
    onSuccess: (answer) => toast.success(answer.asked ? 'Asked: the results are computed within a minute.' : 'These results are recent, or final. Nothing to compute.'),
    onError: failed,
  });

  const source = definition.source;
  const decided = run?.decision;
  const shipped = decided && source.kind === 'split' ? (decided.decision === 'ship' ? decided.variant : decided.decision === 'control' ? definition.control : null) : null;
  const waiting = (results.data?.variants ?? []).reduce((sum, one) => sum + one.waiting, 0);
  const startable = state !== 'running' && !experiment.archived;

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <Button variant="ghost" size="sm" className="-ml-2" onClick={() => go(null)}>
          <ArrowLeftIcon />
          All experiments
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-semibold">{experiment.name}</h2>
            <Badge variant={state === 'running' ? 'primary' : 'outline'}>{STATES[state]}</Badge>
            {experiment.archived ? <Badge variant="muted">Archived</Badge> : null}
            {run ? (
              <span className="numeric text-[13px] text-muted-foreground">
                Run {run.number}, {state === 'running' ? `${pluralize(daysRun(run), 'day')} running` : `${endText(run).toLowerCase()} on ${day(run.endedAt!)}`}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {canEdit ? (
              <>
                {state === 'running' || state === 'ended' ? (
                  <Button size="sm" onClick={() => setDialog('decide')}>
                    Decide
                  </Button>
                ) : null}
                {state === 'decided' && shipped ? (
                  <Button size="sm" onClick={() => setDialog('ship')}>
                    Ship {shipped} in the draft
                  </Button>
                ) : null}
                {state === 'running' ? (
                  <Button variant="outline" size="sm" onClick={() => setDialog('end')}>
                    End
                  </Button>
                ) : null}
                {startable ? (
                  <Button size="sm" variant={state === 'draft' ? 'default' : 'outline'} onClick={() => setDialog('start')}>
                    {state === 'draft' ? 'Start' : 'Start a new run'}
                  </Button>
                ) : null}
                <Button variant="outline" size="sm" onClick={() => go(experiment.id, { edit: '1' })}>
                  <PencilIcon />
                  Edit
                </Button>
                {source.kind === 'split' && state !== 'draft' && state !== 'running' ? (
                  <Button variant="outline" size="sm" onClick={() => setDialog('reshuffle')}>
                    Reshuffle
                  </Button>
                ) : null}
                {state !== 'running' ? (
                  <>
                    <Button variant="ghost" size="sm" disabled={archive.isPending} onClick={() => archive.mutate()}>
                      {experiment.archived ? 'Unarchive' : 'Archive'}
                    </Button>
                    <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive" onClick={() => setDialog('delete')}>
                      <TrashIcon />
                      Delete
                    </Button>
                  </>
                ) : null}
              </>
            ) : null}
            {(['csv', 'json'] as const).map((format) => (
              <Button key={format} variant="outline" size="sm" asChild>
                <a href={experimentsApi.exportHref(databaseId, experiment.id, format)} download>
                  <DownloadIcon />
                  {format.toUpperCase()}
                </a>
              </Button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-4">
          {runs.length === 0 ? (
            <DraftPlan databaseId={databaseId} experiment={experiment} unreachable={unreachable} byHand={byHand} onByHand={canEdit ? setByHand : undefined} />
          ) : results.error ? (
            <p role="status" className="rounded-md border border-destructive/40 px-3 py-2 text-sm">
              {results.error instanceof ApiError ? results.error.message : 'The results could not be loaded.'}
            </p>
          ) : !results.data ? (
            <Skeleton className="h-64" />
          ) : (
            <Results databaseId={databaseId} experiment={experiment} results={results.data} by={by} onBy={setBy} onCompute={() => compute.mutate()} computing={compute.isPending} />
          )}
          {runs.length > 1 || decided ? <Runs experiment={experiment} shown={number ?? run!.number} onShow={setNumber} /> : null}
          <History databaseId={databaseId} id={experiment.id} />
        </div>
        <Definition experiment={experiment} results={results.data} />
      </div>

      {dialog === 'start' ? (
        <StartDialog databaseId={databaseId} experiment={experiment} given={givenOf(definition, byHand)} results={results.data} onClose={() => setDialog(null)} onReshuffle={() => setDialog('reshuffle')} />
      ) : null}
      {dialog === 'reshuffle' ? <ReshuffleDialog databaseId={databaseId} experiment={experiment} onClose={() => setDialog(null)} /> : null}
      {dialog === 'decide' ? <DecideDialog databaseId={databaseId} experiment={experiment} results={results.data} onClose={() => setDialog(null)} /> : null}
      {dialog === 'ship' && shipped ? <ShipDialog databaseId={databaseId} experiment={experiment} variant={shipped} waiting={waiting} onClose={() => setDialog(null)} /> : null}
      <ConfirmDialog
        open={dialog === 'end'}
        onOpenChange={(open) => !open && setDialog(null)}
        title={`End ${experiment.name}?`}
        confirmLabel="End"
        harmless
        pending={end.isPending}
        pendingLabel="Ending…"
        onConfirm={() => end.mutate()}
        description={<p>Nobody new is enrolled. Who is enrolled is followed until their window closes, and the results go on until then. Nothing of what anybody receives changes.</p>}
      />
      <ConfirmDialog
        open={dialog === 'delete'}
        onOpenChange={(open) => !open && setDialog(null)}
        title={`Delete ${experiment.name}?`}
        confirmText={experiment.name}
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
        description={<p>Its runs, their results and its decisions are deleted. The events and the split stay.</p>}
      />
    </div>
  );
}

const failed = (error: unknown) => toast.error(error instanceof ApiError ? error.message : 'The change did not complete.');

/** Before the first run: what it would take (EX-030). */
function DraftPlan({ databaseId, experiment, unreachable, byHand, onByHand }: { databaseId: string; experiment: ExperimentDetail; unreachable: string; byHand: typeof NO_GIVEN; onByHand?: (given: typeof NO_GIVEN) => void }) {
  const { definition } = experiment;
  const plan = usePlan(databaseId, definition, givenOf(definition, byHand));
  return (
    <Card>
      <CardHeader>
        <CardTitle>How long will it take?</CardTitle>
        <CardDescription>Nothing is measured until it starts.</CardDescription>
      </CardHeader>
      <CardContent>
        <PlanPanel plan={plan} definition={definition} unreachable={unreachable} given={byHand} onGiven={onByHand} />
      </CardContent>
    </Card>
  );
}

const number = (value: number) => Math.round(value).toLocaleString('en-US');

function Results({
  databaseId,
  experiment,
  results,
  by,
  onBy,
  onCompute,
  computing,
}: {
  databaseId: string;
  experiment: ExperimentDetail;
  results: ExperimentResults;
  by: ExperimentGroup | undefined;
  onBy: (by: ExperimentGroup | undefined) => void;
  onCompute: () => void;
  computing: boolean;
}) {
  const { definition } = experiment;
  const control = definition.control;
  const several = results.verdicts.length > 1;
  const untrusted = results.verdicts.some((verdict) => verdict.verdict === 'untrusted');
  // One sentence says it, whichever variant is asked about.
  const verdicts = untrusted ? results.verdicts.slice(0, 1) : results.verdicts;
  const cautions = [...new Set([...results.cautions, ...results.verdicts.flatMap((verdict) => verdict.cautions)])];
  const primary = results.metrics.find((metric) => metric.role === 'primary')!;
  const guardrails = results.metrics.filter((metric) => metric.role === 'guardrail');
  const secondary = results.metrics.filter((metric) => metric.role === 'secondary');
  const planned = results.variants.some((one) => one.planned);

  const figures = (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>Who is counted</CardTitle>
            <CardDescription>
              {results.computedAt ? `Computed ${formatDateTime(results.computedAt)}, then each hour.` : 'Not computed yet: the first results come within the hour.'}
              {results.run.number !== experiment.run!.number ? ` Figures of run ${results.run.number}.` : ''}
            </CardDescription>
          </div>
          {results.run.finishedAt === null ? (
            <Button variant="outline" size="sm" disabled={computing} onClick={onCompute}>
              <RefreshCwIcon />
              Compute now
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-3">
          <Table region="Who is counted" data-testid="units-table">
              <TableHeader>
                <TableRow>
                  <TableHead>Variant</TableHead>
                  <TableHead className="text-right">Enrolled</TableHead>
                  <TableHead className="text-right">Expected</TableHead>
                  <TableHead className="text-right">Followed</TableHead>
                  <TableHead className="text-right">Waiting</TableHead>
                  {planned ? <TableHead className="text-right">Planned</TableHead> : null}
                  <TableHead className="text-right">Left out</TableHead>
                  <TableHead className="text-right">Seen with another variant</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {results.variants.map((one) => (
                  <TableRow key={one.key}>
                    <TableCell className="font-mono text-xs">
                      {one.key}
                      {one.key === control ? <span className="font-sans text-muted-foreground"> (control)</span> : null}
                    </TableCell>
                    {[one.enrolled, one.expected, one.matured, one.waiting, ...(planned ? [one.planned ?? 0] : []), one.leftOut, one.otherVariant].map((value, index) => (
                      <TableCell key={index} className="numeric text-right">
                        {number(value)}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
          </Table>
          <p className="text-[13px] text-muted-foreground">Only {unitWord(definition.unit)} followed for the whole window are in the figures. People who refused analytics received a variant and are not counted. It is normally the same in every variant.</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{metricLabel(primary.metric, primary.funnelName)}</CardTitle>
          <CardDescription data-testid="range-note">The primary metric. This range holds however often you look.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <MetricTable metric={primary} control={control} />
          <ResultChart results={results} metric={primary} control={control} />
          <Explore databaseId={databaseId} experiment={experiment} results={results} />
        </CardContent>
      </Card>

      {guardrails.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Guardrails</CardTitle>
            <CardDescription>What must not get worse.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {guardrails.map((metric) => (
              <MetricTable key={metric.key} metric={metric} control={control} />
            ))}
            {guardrails.some((metric) => metric.metric.kind === 'crashFree') ? <p className="text-[13px] text-muted-foreground">A person who never opens the application again reports no crash: the balance of the variants and those who came back show them.</p> : null}
          </CardContent>
        </Card>
      ) : null}

      {secondary.length > 0 ? (
        <details className="rounded-lg border bg-card p-5" data-testid="secondary-metrics">
          <summary className="cursor-pointer text-[15px] font-semibold">To understand, not to decide</summary>
          <div className="mt-4 space-y-5" data-slot="card-content">
            <p className="text-[13px] text-muted-foreground">With enough metrics, one will move by chance.</p>
            {secondary.map((metric) => (
              <MetricTable key={metric.key} metric={metric} control={control} />
            ))}
          </div>
        </details>
      ) : null}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>By group</CardTitle>
            <CardDescription>{results.groups?.note ?? 'Shares and means, without a range or a verdict.'}</CardDescription>
          </div>
          <select className={SELECT} aria-label="Group by" value={by ?? ''} onChange={(event) => onBy((event.target.value || undefined) as ExperimentGroup | undefined)}>
            <option value="">No group</option>
            {EXPERIMENT_GROUPS.map((group) => (
              <option key={group} value={group}>
                {group === 'installs' ? 'New or returning' : LABELS.field[group]}
              </option>
            ))}
          </select>
        </CardHeader>
        {results.groups ? (
          <CardContent>
            <Groups results={results} />
          </CardContent>
        ) : null}
      </Card>
    </>
  );

  return (
    <>
      <section className="space-y-3" aria-label="Verdict">
        <div className="space-y-2">
          {verdicts.map((verdict) => (
            <p key={verdict.variant} className="max-w-[60ch] text-2xl font-semibold leading-snug tracking-tight text-balance" data-testid="experiment-verdict">
              <Said>{`${several && !untrusted ? `\`${verdict.variant}\`: ` : ''}${verdict.sentence}`}</Said>
            </p>
          ))}
        </div>
        {cautions.length > 0 ? (
          <ul className="max-w-[84ch] space-y-1.5 text-sm" data-testid="experiment-cautions">
            {cautions.map((caution) => (
              <li key={caution} className="rounded-md border border-warning/50 bg-warning/8 px-3 py-2">
                <Said>{caution}</Said>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      {untrusted ? (
        <details className="space-y-4" data-testid="unread-figures">
          <summary className="cursor-pointer text-sm font-medium">The figures, not to be read</summary>
          <div className="mt-4 space-y-4">{figures}</div>
        </details>
      ) : (
        figures
      )}
    </>
  );
}

function Groups({ results }: { results: ExperimentResults }) {
  const groups = results.groups!;
  return (
    <div className="space-y-4">
      {results.metrics.map((metric) => (
        <Table key={metric.key} region={metricLabel(metric.metric, metric.funnelName)} data-testid="groups-table">
            <TableHeader>
              <TableRow>
                <TableHead>{metricLabel(metric.metric, metric.funnelName)}</TableHead>
                {results.variants.map((variant) => (
                  <TableHead key={variant.key} className="text-right">
                    {variant.key}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {groups.values.map((group) => (
                <TableRow key={group.value}>
                  <TableCell>{group.value === '*' ? 'Others' : group.value || 'None'}</TableCell>
                  {group.metrics
                    .find((one) => one.key === metric.key)
                    ?.variants.map((one) => (
                      <TableCell key={one.variant} className="numeric text-right">
                        {one.value === null ? '—' : valueText(metric.metric, one.value)}
                        <span className="text-muted-foreground"> of {one.units.toLocaleString('en-US')}</span>
                      </TableCell>
                    ))}
                </TableRow>
              ))}
            </TableBody>
        </Table>
      ))}
    </div>
  );
}

/** EX-059: the funnel and the trend of UX Analytics split by the experiment, whose figures differ, and why. */
function Explore({ databaseId, experiment, results }: { databaseId: string; experiment: ExperimentDetail; results: ExperimentResults }) {
  const { definition, key } = experiment;
  const primary = definition.primary;
  if (!key) return null;
  const from = results.run.startedAt.slice(0, 10);
  const to = (results.run.endedAt ?? new Date().toISOString()).slice(0, 10);
  const event = primary.kind === 'did' || primary.kind === 'count' || primary.kind === 'sum' || primary.kind === 'returned' ? primary.event : null;
  const page = (params: Record<string, string>) => `/analytics-databases/${databaseId}?${new URLSearchParams({ tab: 'insights', ...params })}`;
  const chart = event
    ? page({
        panel: 'events',
        chart: JSON.stringify({ range: { from, to }, interval: 'day', series: [{ event, metric: definition.unit === 'user' ? 'users' : 'installations', filters: primary.kind === 'crashFree' || primary.kind === 'funnel' ? [] : primary.filters }], filters: [], split: { field: 'experiment', key } }),
      })
    : null;
  const funnel =
    primary.kind === 'funnel'
      ? page({ panel: 'funnels', funnel: primary.funnelId, split: key })
      : event
        ? page({ panel: 'funnels', funnel: 'new', split: key, steps: [definition.activation?.event ?? 'app_started', event].join(',') })
        : null;
  return (
    <div className="space-y-1 text-[13px]" data-testid="explore">
      <p className="flex flex-wrap gap-x-4 gap-y-1">
        {funnel ? (
          <Link className="font-medium underline underline-offset-4" to={funnel}>
            Funnel split by {key}
          </Link>
        ) : null}
        {chart ? (
          <Link className="font-medium underline underline-offset-4" to={chart}>
            Trend split by {key}
          </Link>
        ) : null}
      </p>
      <p className="text-muted-foreground">Their figures differ from these: they count everyone in a range of days, and this page only those followed for the whole window.</p>
    </div>
  );
}

function Runs({ experiment, shown, onShow }: { experiment: ExperimentDetail; shown: number; onShow: (run: number | undefined) => void }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Runs and decisions</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="divide-y rounded-lg border">
          {experiment.runs.map((run) => (
            <li key={run.number} className="space-y-1 px-4 py-3 text-sm" data-testid={`run-${run.number}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  Run {run.number}, from {day(run.startedAt)}
                  <span className="font-normal text-muted-foreground">{run.endedAt ? `. ${endText(run)} on ${day(run.endedAt)}.` : ', running.'}</span>
                </span>
                {experiment.runs.length > 1 ? (
                  <Button variant="outline" size="sm" aria-pressed={shown === run.number} onClick={() => onShow(run.number === experiment.runs[0]!.number ? undefined : run.number)}>
                    Show its figures
                  </Button>
                ) : null}
              </div>
              {run.decision ? (
                <div className="space-y-1" data-testid="decision">
                  <p>
                    <span className="font-semibold">{decisionText(run.decision)}</span>, by {run.decision.decidedBy?.name ?? 'Inlet'} on {day(run.decision.decidedAt)}
                    {run.decision.reason ? `: ${run.decision.reason}` : '.'}
                  </p>
                  {run.decision.mark ? <Badge variant="outline">{run.decision.mark}</Badge> : null}
                  {run.decision.verdicts.map((verdict) => (
                    <p key={verdict.variant} className="text-[13px] text-muted-foreground">
                      It said then: <Said>{verdict.sentence}</Said>
                    </p>
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

const DID: Record<string, string> = {
  created: 'Created',
  changed: 'Changed',
  archived: 'Archived',
  unarchived: 'Taken out of the archive',
  started: 'Started',
  ended: 'Ended',
  decided: 'Decided',
  shipped: 'Variant written in the config draft',
  redrawn: 'New salt and key written in the config draft',
  source_changed: 'A publication changed what the split gives or its population',
  cut_off: 'Those still followed were left out',
  metric_ended: 'A metric ended',
  verdict: 'A verdict was reached',
  untrusted: 'The balance check failed',
  guardrail_harmed: 'A guardrail is harmed',
};

function activityText({ kind, details, run }: Activity): string {
  const version = typeof details.version === 'number' ? ` (version ${details.version})` : '';
  const variant = typeof details.variant === 'string' ? ` (${details.variant})` : '';
  const fields = Array.isArray(details.fields) ? `: ${details.fields.join(', ')}` : '';
  return `${kind === 'ended' ? endText({ endReason: details.reason as never, endedByVersion: (details.version as number) ?? null }) : `${DID[kind] ?? kind}${version}${variant}${fields}`}${run ? `, run ${run}` : ''}`;
}

/** EX-071. */
function History({ databaseId, id }: { databaseId: string; id: string }) {
  const activity = useQuery({ queryKey: ['experiment-activity', databaseId, id], queryFn: () => experimentsApi.activity(databaseId, id) });
  return (
    <details className="rounded-lg border bg-card p-5">
      <summary className="cursor-pointer text-[15px] font-semibold">Activity</summary>
      <ul className="mt-3 space-y-1.5 text-[13px]" data-testid="experiment-activity">
        {(activity.data?.activity ?? []).map((entry) => (
          <li key={entry.id}>
            <span className="numeric text-muted-foreground">{formatDateTime(entry.at)}</span> {activityText(entry)}
            <span className="text-muted-foreground"> by {entry.actor ? (entry.actor.name ?? 'someone who left') : 'Inlet'}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** What was chosen before the start, at the side (8.1). */
function Definition({ experiment, results }: { experiment: ExperimentDetail; results: ExperimentResults | undefined }) {
  const { definition, split, key } = experiment;
  const source = definition.source;
  const name = (metric: ExperimentDetail['definition']['primary'] | ExperimentDetail['definition']['secondary'][number]) =>
    metricLabel(metric, results?.metrics.find((one) => one.metric.kind === 'funnel' && metric.kind === 'funnel' && one.metric.funnelId === metric.funnelId)?.funnelName);
  const rows: [string, ReactNode][] = [
    ['Hypothesis', definition.hypothesis || null],
    ['Variants assigned by', source.kind === 'split' ? (split ? `${split.name}, in ${split.configDatabaseName}` : 'A split of Remote Config') : 'The application'],
    ['Experiment key', key ? <code className="font-mono text-xs">{key}</code> : null],
    ['Variants', experiment.variants.map((variant) => `${variant.key} ${variant.weight / 100}%${variant.key === definition.control ? ' (control)' : ''}`).join(', ') || null],
    ['Counted', unitWord(definition.unit)],
    ['From', definition.activation ? <>their first <code className="font-mono text-xs">{definition.activation.event}</code></> : 'their variant'],
    ['Each followed for', pluralize(definition.window.value, definition.window.unit)],
    [
      'Only',
      [...definition.filters.map((filter) => `${LABELS.field[filter.field]} ${LABELS.op[filter.op]} ${(filter.values ?? []).join(', ')}`), ...(definition.newInstallations ? ['new installations'] : []), ...(split?.rules.map(describeRule) ?? [])].join('; ') ||
        null,
    ],
    ['Primary', `${name(definition.primary)}. Matters from ${definition.primary.smallest * 100}% relative.`],
    ['Guardrails', definition.guardrails.map(name).join('; ') || 'None'],
    ['Also watched', definition.secondary.map(name).join('; ') || null],
    ['Longest duration', definition.longestDays ? pluralize(definition.longestDays, 'day') : null],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Definition</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="space-y-2.5 text-sm" data-testid="definition">
          {rows.map(([label, value]) =>
            value ? (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd>{value}</dd>
              </div>
            ) : null,
          )}
        </dl>
        {split && split.values.length > 0 ? (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">What each variant gives</p>
            <ul className="space-y-0.5 font-mono text-xs">
              {split.values.map((value) => (
                <li key={`${value.parameter}-${value.variant}`} className="break-words">
                  {value.variant}: {value.parameter} = {JSON.stringify(value.value)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {source.kind === 'app' ? <p className="text-[13px] text-muted-foreground">Inlet cannot know that the assignment is random.</p> : null}
        {source.kind === 'split' ? (
          <Link className="text-[13px] font-medium underline underline-offset-4" to={`/config-databases/${source.configDatabase}?view=conditions`}>
            Open the split
          </Link>
        ) : null}
      </CardContent>
    </Card>
  );
}
