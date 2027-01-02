import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, DownloadIcon, PencilIcon, RefreshCwIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { canonicalJson, EXPERIMENT_GROUPS, type ExperimentDetail, type ExperimentGroup, type ExperimentResults } from '@inlet/shared';
import { ApiError } from '@/lib/api';
import { daysRun, day, endText, experimentsApi, metricLabel, sharesText, unitWord, useConfigRole, valueText, type Activity } from '@/lib/experiments';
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
import { Said, Verdicts } from './said';
import { FIELD_LABELS, definitionTexts } from './words';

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

function Experiment({ databaseId, userId, canEdit, go, experiment }: Props & { experiment: ExperimentDetail }) {
  const [params, setParams] = useSearchParams();
  const { definition, state, runs, run } = experiment;
  const queryClient = useQueryClient();
  const title = useRef<HTMLHeadingElement>(null);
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

  // Asked to compute: read again until what comes is newer than what was there, or three minutes have passed.
  const [computing, setComputing] = useState<{ since: string | null; until: number } | null>(null);
  const resultsKey = ['experiment-results', databaseId, experiment.id];
  // Every act is of the latest run, whichever is on display.
  const latest = useQuery({
    queryKey: [...resultsKey, {}],
    queryFn: () => experimentsApi.results(databaseId, experiment.id),
    enabled: runs.length > 0,
    refetchInterval: computing ? 5_000 : false,
  });
  useEffect(() => {
    if (!computing || !latest.data) return;
    if (latest.data.computedAt !== computing.since) {
      setComputing(null);
      toast.success('Computed.');
      void queryClient.invalidateQueries({ queryKey: resultsKey });
    } else if (Date.now() > computing.until) setComputing(null);
  }, [latest.dataUpdatedAt, computing]);
  const results = useQuery({
    queryKey: [...resultsKey, { run: number, by }],
    queryFn: () => experimentsApi.results(databaseId, experiment.id, { ...(number ? { run: number } : {}), ...(by ? { by } : {}) }),
    enabled: runs.length > 0,
    placeholderData: keepPreviousData,
  });
  const refresh = useExperimentRefresh(databaseId, experiment.id);
  // The run that was on the screen when the dialog opened.
  const [ending, setEnding] = useState(0);
  const end = useMutation({
    mutationFn: () => experimentsApi.end(databaseId, experiment.id, ending),
    onSuccess: async () => {
      await refresh();
      setDialog(null);
      toast.success('Enrolment has stopped. Those enrolled already are still followed.');
    },
    onError: async (error) => {
      failed(error);
      setDialog(null);
      await refresh();
    },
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
    onSuccess: ({ asked, computedAt }) => {
      // Not asked and old: somebody asked already, and they are on their way.
      if (!asked && computedAt && Date.now() - Date.parse(computedAt) < 5 * 60_000) return toast.success('These results are less than five minutes old.');
      setComputing({ since: latest.data?.computedAt ?? null, until: Date.now() + 3 * 60_000 });
      toast.success('Asked: the results are computed within a minute, and shown here.');
    },
    onError: failed,
  });

  const source = definition.source;
  const measured = latest.data?.definition.source;
  const decided = run?.decision;
  // What was measured is what is shipped, whatever the experiment reads since.
  const shipped = decided && measured?.kind === 'split' ? (decided.decision === 'ship' ? decided.variant : decided.decision === 'control' ? latest.data!.control : null) : null;
  // EX-061: of the config database, whose membership is another one.
  const { canWrite: canShip } = useConfigRole(measured?.kind === 'split' ? measured.configDatabase : null, userId);
  const { canRead: canReadSplit, canWrite: canRedraw } = useConfigRole(source.kind === 'split' ? source.configDatabase : null, userId);
  const startable = state !== 'running' && !experiment.archived;
  // What opened a dialog may be gone with what the dialog did: the keyboard goes on from the name of the experiment.
  const wasOpen = useRef(false);
  useEffect(() => {
    const closed = wasOpen.current && dialog === null;
    wasOpen.current = dialog !== null;
    if (!closed) return;
    const timer = window.setTimeout(() => document.activeElement === document.body && title.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [dialog]);

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <Button variant="ghost" size="sm" className="-ml-2" onClick={() => go(null)}>
          <ArrowLeftIcon />
          All experiments
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 ref={title} tabIndex={-1} className="min-w-0 break-words text-[15px] font-semibold">
              {experiment.name}
            </h2>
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
                  <Button size="sm" disabled={!latest.data} onClick={() => setDialog('decide')}>
                    Decide
                  </Button>
                ) : null}
                {state === 'decided' && shipped && canShip ? (
                  <Button size="sm" onClick={() => setDialog('ship')}>
                    Ship {shipped} in the draft
                  </Button>
                ) : null}
                {state === 'running' ? (
                  <Button variant="outline" size="sm" onClick={() => (setEnding(run!.number), setDialog('end'))}>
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
                {source.kind === 'split' && canRedraw && state !== 'draft' && state !== 'running' ? (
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
        {canEdit && state === 'decided' && shipped && !canShip ? (
          <p className="text-[13px] text-muted-foreground" data-testid="ship-elsewhere">
            To ship <code className="font-mono text-xs">{shipped}</code>, somebody who may change the config database of its split puts it at 100% there.
          </p>
        ) : null}
      </div>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-4">
          {runs.length === 0 ? (
            <DraftPlan databaseId={databaseId} experiment={experiment} byHand={byHand} onByHand={canEdit ? setByHand : undefined} />
          ) : results.error ? (
            <p role="status" className="rounded-md border border-destructive/40 px-3 py-2 text-sm">
              {results.error instanceof ApiError ? results.error.message : 'The results could not be loaded.'}
            </p>
          ) : !results.data ? (
            <Skeleton className="h-64" />
          ) : (
            <Results databaseId={databaseId} experiment={experiment} results={results.data} by={by} onBy={setBy} onLatest={() => setNumber(undefined)} onCompute={() => compute.mutate()} computing={compute.isPending || computing !== null} />
          )}
          {runs.length > 1 || decided ? <Runs experiment={experiment} shown={number ?? run!.number} onShow={setNumber} /> : null}
          <History databaseId={databaseId} id={experiment.id} />
        </div>
        {runs.length > 0 && !results.data ? <Skeleton className="h-64" /> : <Definition experiment={experiment} results={results.data} canRead={canReadSplit} />}
      </div>

      {dialog === 'start' ? (
        <StartDialog databaseId={databaseId} experiment={experiment} given={givenOf(definition, byHand)} results={latest.data} onClose={() => setDialog(null)} onReshuffle={canRedraw ? () => setDialog('reshuffle') : undefined} />
      ) : null}
      {dialog === 'reshuffle' ? <ReshuffleDialog databaseId={databaseId} experiment={experiment} onClose={() => setDialog(null)} /> : null}
      {dialog === 'decide' && latest.data ? <DecideDialog databaseId={databaseId} experiment={experiment} results={latest.data} onClose={() => setDialog(null)} /> : null}
      {dialog === 'ship' && shipped && latest.data ? <ShipDialog databaseId={databaseId} experiment={experiment} results={latest.data} variant={shipped} onClose={() => setDialog(null)} /> : null}
      <ConfirmDialog
        open={dialog === 'end'}
        onOpenChange={(open) => !open && setDialog(null)}
        title={`End ${experiment.name}?`}
        confirmLabel="End"
        harmless
        pending={end.isPending}
        pendingLabel="Ending…"
        onConfirm={() => end.mutate()}
        description={<p>{ending > 1 ? `This ends run ${ending}. ` : ''}Nobody new is enrolled. Those enrolled already are followed until their window closes, and the results go on until then. The split goes on too: everybody keeps the variant they have.</p>}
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
function DraftPlan({ databaseId, experiment, byHand, onByHand }: { databaseId: string; experiment: ExperimentDetail; byHand: typeof NO_GIVEN; onByHand?: (given: typeof NO_GIVEN) => void }) {
  const { definition } = experiment;
  const plan = usePlan(databaseId, definition, givenOf(definition, byHand));
  return (
    <Card>
      <CardHeader>
        <CardTitle>How long will it take?</CardTitle>
        <CardDescription>Nothing is measured until it starts.</CardDescription>
      </CardHeader>
      <CardContent>
        <PlanPanel plan={plan} definition={definition} given={byHand} onGiven={onByHand} />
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
  onLatest,
  onCompute,
  computing,
}: {
  databaseId: string;
  experiment: ExperimentDetail;
  results: ExperimentResults;
  by: ExperimentGroup | undefined;
  onBy: (by: ExperimentGroup | undefined) => void;
  onLatest: () => void;
  onCompute: () => void;
  computing: boolean;
}) {
  // Of the run on display: the experiment may have been edited, and its split published anew, since.
  const { definition, control } = results;
  const finished = results.run.finishedAt !== null;
  const untrusted = results.verdicts.some((verdict) => verdict.verdict === 'untrusted');
  const cautions = [...new Set([...results.cautions, ...results.verdicts.flatMap((verdict) => verdict.cautions)])];
  const primary = results.metrics.find((metric) => metric.role === 'primary')!;
  const guardrails = results.metrics.filter((metric) => metric.role === 'guardrail');
  const secondary = results.metrics.filter((metric) => metric.role === 'secondary');
  const planned = results.variants.some((one) => one.planned);
  const enrolled = results.variants.reduce((sum, one) => sum + one.enrolled, 0);
  const known = results.variants.reduce((sum, one) => sum + one.knownBefore, 0) / enrolled;

  const figures = (
    <>
      <Card>
        <CardHeader>
          <CardTitle>{metricLabel(primary.metric, primary.funnelName)}</CardTitle>
          <CardDescription data-testid="range-note">The primary metric. This range holds however often you look.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <MetricTable metric={primary} control={control} finished={finished} />
          <ResultChart results={results} metric={primary} control={control} />
          <Explore databaseId={databaseId} results={results} />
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
              <MetricTable key={metric.key} metric={metric} control={control} finished={finished} />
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
              <MetricTable key={metric.key} metric={metric} control={control} finished={finished} />
            ))}
          </div>
        </details>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Who is counted</CardTitle>
          <CardDescription>
            Only {unitWord(definition.unit)} followed for the whole window are in the figures. People who refused analytics received a variant and are not counted. It is normally the same in every variant.
          </CardDescription>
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
          {enrolled > 0 ? (
            <p className="text-[13px] text-muted-foreground" data-testid="known-before">
              {known === 0 ? 'None' : known < 0.005 ? 'Less than 1%' : `${Math.round(known * 100)}%`} of those enrolled had their variant before this run began.
            </p>
          ) : null}
        </CardContent>
      </Card>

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
          {results.run.number !== experiment.runs[0]!.number ? (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="verdict-run">
              <span>
                <span className="font-semibold">
                  Run {results.run.number} of {experiment.runs.length}
                </span>
                , not the latest.
              </span>
              <Button variant="outline" size="sm" onClick={onLatest}>
                Show the latest
              </Button>
            </p>
          ) : null}
          <Verdicts of={results.verdicts} className="max-w-[60ch] text-2xl font-semibold leading-snug tracking-tight text-balance" data-testid="experiment-verdict" />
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
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
          <p data-testid="computed-at">
            {results.computedAt ? `Computed ${formatDateTime(results.computedAt)}${finished ? '.' : ', then each hour.'}` : 'Not computed yet: the first results come within the hour.'}
          </p>
          {finished ? null : (
            <Button variant="outline" size="sm" disabled={computing} onClick={onCompute}>
              <RefreshCwIcon />
              {computing ? 'Computing…' : 'Compute now'}
            </Button>
          )}
        </div>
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
function Explore({ databaseId, results }: { databaseId: string; results: ExperimentResults }) {
  const { definition, key } = results;
  const primary = definition.primary;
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
                  <Verdicts of={run.decision.verdicts} before="It said then: " className="text-[13px] text-muted-foreground" />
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
  const activity = useInfiniteQuery({
    queryKey: ['experiment-activity', databaseId, id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => experimentsApi.activity(databaseId, id, pageParam),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  return (
    <details className="rounded-lg border bg-card p-5">
      <summary className="cursor-pointer text-[15px] font-semibold">Activity</summary>
      <ul className="mt-3 space-y-1.5 text-[13px]" data-testid="experiment-activity">
        {(activity.data?.pages ?? []).flatMap((page) =>
          page.activity.map((entry) => (
            <li key={entry.id}>
              <span className="numeric text-muted-foreground">{formatDateTime(entry.at)}</span> {activityText(entry)}
              <span className="text-muted-foreground"> by {entry.actor ? (entry.actor.name ?? 'someone who left') : 'Inlet'}</span>
            </li>
          )),
        )}
      </ul>
      {activity.error ? <p className="mt-3 text-[13px]">The activity could not be loaded.</p> : null}
      {activity.hasNextPage ? (
        <Button variant="outline" size="sm" className="mt-3" disabled={activity.isFetchingNextPage} onClick={() => void activity.fetchNextPage()}>
          {activity.isFetchingNextPage ? 'Loading…' : 'Show older activity'}
        </Button>
      ) : null}
    </details>
  );
}

const withoutWords = ({ name: _name, hypothesis: _hypothesis, ...definition }: ExperimentDetail['definition']) => canonicalJson(definition);

/** What was chosen before the start, at the side (8.1): of the run on display, which froze it, and before the first of the experiment. */
function Definition({ experiment, results, canRead }: { experiment: ExperimentDetail; results: ExperimentResults | undefined; canRead: boolean | undefined }) {
  const definition = results?.definition ?? experiment.definition;
  const { split } = experiment;
  const { source, control } = definition;
  const isLatest = !results || results.run.number === experiment.run!.number;
  // The rules and the values of a split are those published now, which are those of a run only while it goes on.
  const isNow = !results || (isLatest && experiment.state === 'running');
  const isSameSplit = canonicalJson(source) === canonicalJson(experiment.definition.source);
  const texts = definitionTexts(definition, (id) => results?.metrics.find(({ metric }) => metric.kind === 'funnel' && metric.funnelId === id)?.funnelName);
  const rules = split?.rules.map(describeRule) ?? [];
  const key = results?.key ?? experiment.key;
  const rows: [string, ReactNode][] = [
    // A hypothesis stays editable, so the one of the latest run is the one written now.
    [FIELD_LABELS.hypothesis, isLatest ? experiment.definition.hypothesis : definition.hypothesis],
    [FIELD_LABELS.source, source.kind === 'split' ? (split && isSameSplit ? `${split.name}, in ${split.configDatabaseName}` : texts.source) : 'The application'],
    ['Experiment key', key ? <code className="break-all font-mono text-xs">{key}</code> : null],
    ['Variants', sharesText(results?.variants ?? experiment.variants, control)],
    [FIELD_LABELS.unit, texts.unit],
    [FIELD_LABELS.activation, texts.activation],
    [FIELD_LABELS.window, texts.window],
    [FIELD_LABELS.filters, [texts.filters, definition.newInstallations ? 'new installations' : '', ...(isNow ? rules : [])].filter(Boolean).join('; ')],
    [FIELD_LABELS.primary, texts.primary],
    [FIELD_LABELS.guardrails, texts.guardrails || 'None'],
    [FIELD_LABELS.secondary, texts.secondary],
    [FIELD_LABELS.longestDays, texts.longestDays],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Definition</CardTitle>
        {results && experiment.runs.length > 1 ? <CardDescription>Of run {results.run.number}.</CardDescription> : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {results && withoutWords(definition) !== withoutWords(experiment.definition) ? (
          <p className="text-[13px]" data-testid="definition-edited">
            This is what run {results.run.number} measured. The experiment was edited since, for the next run: Edit shows what it will measure.
          </p>
        ) : null}
        <dl className="space-y-2.5 text-sm" data-testid="definition">
          {rows.map(([label, value]) =>
            value ? (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="break-words">{value}</dd>
              </div>
            ) : null,
          )}
        </dl>
        {split && split.values.length > 0 ? (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">{isNow ? 'What each variant gives' : 'What the split published now gives'}</p>
            <ul className="space-y-0.5 font-mono text-xs">
              {split.values.map((value) => (
                <li key={`${value.parameter}-${value.variant}`} className="break-words">
                  {value.variant}: {value.parameter} = {JSON.stringify(value.value)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {source.kind === 'app' ? (
          <p className="text-[13px] text-muted-foreground">Inlet cannot know that the assignment is random.</p>
        ) : canRead && isSameSplit ? (
          <Link className="text-[13px] font-medium underline underline-offset-4" to={`/config-databases/${source.configDatabase}?view=conditions`}>
            Open the split
          </Link>
        ) : canRead === false ? (
          <p className="text-[13px] text-muted-foreground" data-testid="source-unread">
            Its config database is one you may not read, or is gone.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
