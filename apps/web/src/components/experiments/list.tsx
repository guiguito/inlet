import { useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { DownloadIcon, FlaskConicalIcon, PlusIcon } from 'lucide-react';
import type { ExperimentSummary, UnmeasuredSplit } from '@inlet/shared';
import { ApiError } from '@/lib/api';
import { daysRun, day, endText, experimentPath, experimentsApi, useConfigRole } from '@/lib/experiments';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { pluralize } from '@/lib/format';
import type { PanelProps } from './panel';
import { Verdicts } from './said';

/** The list (8.1, EX-062, EX-063): running first, then what waits for somebody, then what was learnt. */
export function ExperimentList({ databaseId, userId, canEdit, go }: PanelProps) {
  const [text, setText] = useState('');
  const [archived, setArchived] = useState(false);
  const list = useInfiniteQuery({
    queryKey: ['experiments', databaseId, { text, archived }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => experimentsApi.list(databaseId, { ...(text.trim() ? { query: text.trim() } : {}), ...(archived ? { archived: 'true' } : {}), ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
  });
  const all = list.data?.pages.flatMap((page) => page.experiments) ?? [];
  const unmeasured = list.data?.pages[0]?.unmeasured ?? [];
  const groups: [string, ExperimentSummary[]][] = [
    ['Running', all.filter((one) => one.state === 'running')],
    ['Ended, to decide', all.filter((one) => one.state === 'ended')],
    ['Not started', all.filter((one) => one.state === 'draft')],
    ['To clean up', all.filter((one) => one.cleanUp)],
    ['Decided', all.filter((one) => one.state === 'decided' && !one.cleanUp)],
  ];
  const isEmpty = !list.isLoading && !list.error && all.length === 0 && !text && !archived;

  const create = canEdit ? (
    <Button size="sm" onClick={() => go('new')}>
      <PlusIcon />
      New experiment
    </Button>
  ) : null;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Experiments</CardTitle>
          <CardDescription>Whether a variant is better, or nobody can tell yet.</CardDescription>
        </div>
        <div className="flex flex-wrap gap-2">
          {all.length > 0 ? (
            <>
              {(['csv', 'json'] as const).map((format) => (
                <Button key={format} variant="outline" size="sm" asChild>
                  <a href={experimentsApi.exportHref(databaseId, null, format)} download>
                    <DownloadIcon />
                    {format.toUpperCase()}
                  </a>
                </Button>
              ))}
            </>
          ) : null}
          {isEmpty ? null : create}
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {list.isLoading ? (
          <Skeleton className="h-40" />
        ) : list.error ? (
          <p role="status" className="text-sm">
            {list.error instanceof ApiError ? list.error.message : 'The experiments could not be loaded.'}
          </p>
        ) : isEmpty ? (
          <EmptyState
            icon={<FlaskConicalIcon />}
            title="No experiment yet"
            description="An experiment reads a split of Remote Config, or a test your application assigns itself, and follows each installation for the same length of time. It says whether a variant is better, worse, no different in a way that matters, or that it is too early to tell. It only measures: everybody goes on receiving the variant they have."
            action={create}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <Input className="max-w-xs" aria-label="Search experiments" placeholder="Search names, hypotheses and reasons" value={text} onChange={(event) => setText(event.target.value)} />
              <div className="flex items-center gap-2">
                <Switch id="experiments-archived" checked={archived} onCheckedChange={setArchived} />
                <Label htmlFor="experiments-archived">Archived</Label>
              </div>
            </div>
            {all.length === 0 ? <p className="text-sm text-muted-foreground">No experiment matches.</p> : null}
            {groups.map(([title, experiments]) =>
              experiments.length === 0 ? null : (
                <section key={title} className="space-y-2" aria-label={title}>
                  <h3 className="text-sm font-semibold">{title}</h3>
                  <ul className="divide-y rounded-lg border">
                    {experiments.map((one) => (
                      <Row key={one.id} databaseId={databaseId} userId={userId} experiment={one} />
                    ))}
                  </ul>
                </section>
              ),
            )}
            {list.hasNextPage ? (
              <Button variant="outline" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                {list.isFetchingNextPage ? 'Loading…' : 'Show older experiments'}
              </Button>
            ) : null}
          </>
        )}
        {unmeasured.length > 0 && !archived ? <Unmeasured databaseId={databaseId} splits={unmeasured} canEdit={canEdit} /> : null}
      </CardContent>
    </Card>
  );
}

function Row({ databaseId, userId, experiment }: { databaseId: string; userId: string; experiment: ExperimentSummary }) {
  const { run, verdicts, definition, state, cleanUp } = experiment;
  const decision = run?.decision;
  const source = definition.source;
  return (
    <li className="space-y-1.5 px-4 py-3" data-testid={`experiment-row-${experiment.id}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Link to={experimentPath(databaseId, experiment.id)} className="text-[15px] font-semibold underline-offset-4 hover:underline">
          {experiment.name}
        </Link>
        {run ? (
          <span className="numeric text-[13px] text-muted-foreground">
            {state === 'running' ? `${pluralize(daysRun(run), 'day')} running` : `${endText(run)} on ${day(run.endedAt ?? run.startedAt)}, after ${pluralize(daysRun(run), 'day')}`}
          </span>
        ) : null}
      </div>
      {state === 'running' ? <Progress databaseId={databaseId} id={experiment.id} /> : null}
      {state === 'decided' && decision ? (
        <div className="space-y-1 text-sm">
          {definition.hypothesis ? <p className="text-muted-foreground">{definition.hypothesis}</p> : null}
          <p>
            <span className="font-medium">{decisionText(decision)}</span>
            {decision.reason ? `: ${decision.reason}` : ''}
          </p>
          {decision.mark ? <Badge variant="outline">{decision.mark}</Badge> : null}
          <Verdicts of={decision.verdicts} className="text-[13px] text-muted-foreground" />
        </div>
      ) : (
        <Verdicts of={verdicts} className="max-w-[90ch] text-sm" />
      )}
      {state === 'draft' && definition.hypothesis ? <p className="text-sm text-muted-foreground">{definition.hypothesis}</p> : null}
      {cleanUp && source.kind === 'split' ? <CleanUp configDatabase={source.configDatabase} userId={userId} /> : null}
    </li>
  );
}

/** EX-062. */
function CleanUp({ configDatabase, userId }: { configDatabase: string; userId: string }) {
  const { canRead, canWrite } = useConfigRole(configDatabase, userId);
  return (
    <p className="text-[13px]">
      Its split is still published.{' '}
      {canRead ? (
        <Link className="font-medium underline underline-offset-4" to={`/config-databases/${configDatabase}?view=conditions`}>
          {canWrite ? 'Open the split to remove it' : 'Open the split'}
        </Link>
      ) : canRead === false ? (
        'Somebody who may change its config database can remove it.'
      ) : null}
    </p>
  );
}

export const decisionText = (decision: { decision: 'ship' | 'control' | 'none'; variant: string | null }) =>
  decision.decision === 'ship' ? `Ship ${decision.variant}` : decision.decision === 'control' ? 'Keep control' : 'No conclusion';

/** EX-050: how far towards the planned size, of the variant that is furthest from its share. */
function Progress({ databaseId, id }: { databaseId: string; id: string }) {
  const results = useQuery({ queryKey: ['experiment-results', databaseId, id, {}], queryFn: () => experimentsApi.results(databaseId, id) });
  const planned = (results.data?.variants ?? []).filter((one) => one.planned);
  if (planned.length === 0) return null;
  const last = planned.reduce((a, b) => (a.matured / a.planned! <= b.matured / b.planned! ? a : b));
  const [done, wanted] = [last.matured.toLocaleString('en-US'), Math.round(last.planned!).toLocaleString('en-US')];
  const label = last.matured > last.planned! ? `${done} followed, ${wanted} planned` : `${done} of ${wanted} followed`;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <div role="progressbar" aria-label="Progress towards the planned size" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((last.matured / last.planned!) * 100))} className="h-2 w-48 overflow-hidden rounded-full bg-secondary">
        <div className="h-full rounded-r-full bg-primary" style={{ width: `${Math.min(100, (last.matured / last.planned!) * 100)}%` }} />
      </div>
      <span className="numeric text-[13px]">{label}</span>
    </div>
  );
}

/** EX-062: the splits of published configs that nobody measures, each with a way to. */
function Unmeasured({ databaseId, splits, canEdit }: { databaseId: string; splits: UnmeasuredSplit[]; canEdit: boolean }) {
  return (
    <section className="space-y-2" aria-label="Splits that nobody measures">
      <h3 className="text-sm font-semibold">Splits that nobody measures</h3>
      <ul className="divide-y rounded-lg border" data-testid="unmeasured-splits">
        {splits.map((split) => (
          <li key={`${split.configDatabase}-${split.condition}`} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
            <span>
              <span className="font-medium">{split.name}</span> <span className="font-mono text-xs text-muted-foreground">{split.key}</span>{' '}
              <span className="text-muted-foreground">in {split.configDatabaseName}</span>
            </span>
            {canEdit ? (
              <Button variant="outline" size="sm" asChild>
                <Link to={experimentPath(databaseId, 'new', { config: split.configDatabase, condition: split.condition })}>Measure this split</Link>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
