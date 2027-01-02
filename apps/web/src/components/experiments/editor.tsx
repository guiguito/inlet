import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, PlusIcon, XIcon } from 'lucide-react';
import { toast } from 'sonner';
import {
  CONFIG_LIMITS,
  EXPERIMENT_FILTER_FIELDS,
  EXPERIMENT_LIMITS,
  experimentDefinitionSchema,
  metricKey,
  type AnalyticsFilter,
  type ConfigSplitCondition,
  type ConfigTemplate,
  type ExperimentDefinition,
  type ExperimentDetail,
  type ExperimentMetric,
} from '@inlet/shared';
import { api, ApiError } from '@/lib/api';
import { funnelsApi } from '@/lib/analytics-funnels';
import { experimentPath, experimentsApi, sharesText, unitWord, useConfigRole } from '@/lib/experiments';
import { FilterList, SELECT, complete } from '@/components/analytics-events';
import { EmptyState } from '@/components/empty-state';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import type { PanelProps } from './panel';
import { PlanPanel, givenOf, usePlan } from './plan';
import { FIELD_LABELS, definitionTexts, namedProblem, plainProblem, type FieldProblem } from './words';

type Kind = ExperimentMetric['kind'];
type MetricDraft = { kind: Kind; event: string; filters: AnalyticsFilter[]; direction: 'up' | 'down'; funnelId: string; fromDay: string; toDay: string; param: string; cap: string };
type Draft = {
  name: string;
  hypothesis: string;
  sourceKind: 'split' | 'app';
  configDatabase: string;
  condition: string;
  appKey: string;
  appVariants: { key: string; percent: string }[];
  control: string;
  unit: 'installation' | 'user';
  activation: string;
  windowValue: string;
  windowUnit: 'hour' | 'day';
  filters: AnalyticsFilter[];
  newInstallations: boolean;
  primary: MetricDraft;
  smallest: string;
  guardrails: MetricDraft[];
  secondary: MetricDraft[];
  longestDays: string;
};

const KINDS: Record<Kind, string> = {
  did: 'Did it',
  funnel: 'Finished a funnel',
  returned: 'Came back',
  count: 'How many times',
  sum: 'How much (sum of a param)',
  crashFree: 'Crash-free',
};

const metric = (kind: Kind = 'did', fields: Partial<MetricDraft> = {}): MetricDraft => ({
  kind,
  event: kind === 'returned' ? 'app_started' : '',
  filters: [],
  direction: 'up',
  funnelId: '',
  fromDay: '2',
  toDay: '7',
  param: '',
  cap: '',
  ...fields,
});

const metricDraft = (saved: ExperimentMetric): MetricDraft =>
  metric(saved.kind, {
    direction: saved.direction,
    ...(saved.kind === 'crashFree' ? {} : saved.kind === 'funnel' ? { funnelId: saved.funnelId } : { event: saved.event, filters: saved.filters }),
    ...(saved.kind === 'returned' ? { fromDay: String(saved.fromDay), toDay: String(saved.toDay) } : {}),
    ...(saved.kind === 'sum' ? { param: saved.param, cap: saved.cap === undefined ? '' : String(saved.cap) } : {}),
  });

function metricOf(draft: MetricDraft): Record<string, unknown> {
  const { kind, direction } = draft;
  const filters = complete(draft.filters);
  if (kind === 'crashFree') return { kind, direction: 'up' };
  if (kind === 'funnel') return { kind, funnelId: draft.funnelId, direction };
  if (kind === 'returned') return { kind, event: draft.event, filters, fromDay: Number(draft.fromDay), toDay: Number(draft.toDay), direction };
  if (kind === 'sum') return { kind, event: draft.event, param: draft.param, filters, ...(draft.cap === '' ? {} : { cap: Number(draft.cap) }), direction };
  return { kind, event: draft.event, filters, direction };
}

/** Which of the plan's sums this is: what it measures, its cap included. */
const keyOf = (draft: MetricDraft) => metricKey(metricOf(draft) as ExperimentMetric);

const EMPTY: Draft = {
  name: '',
  hypothesis: '',
  sourceKind: 'split',
  configDatabase: '',
  condition: '',
  appKey: '',
  appVariants: [
    { key: 'control', percent: '50' },
    { key: 'treatment', percent: '50' },
  ],
  control: '',
  unit: 'installation',
  activation: '',
  windowValue: '7',
  windowUnit: 'day',
  filters: [],
  newInstallations: false,
  primary: metric(),
  smallest: '20',
  guardrails: [],
  secondary: [],
  longestDays: '',
};

function draftOf({ definition }: ExperimentDetail): Draft {
  const { source, primary } = definition;
  return {
    ...EMPTY,
    name: definition.name,
    hypothesis: definition.hypothesis,
    sourceKind: source.kind,
    ...(source.kind === 'split'
      ? { configDatabase: source.configDatabase, condition: source.condition }
      : { appKey: source.key, appVariants: source.variants.map((variant) => ({ key: variant.key, percent: String(variant.weight / 100) })) }),
    control: definition.control,
    unit: definition.unit,
    activation: definition.activation?.event ?? '',
    windowValue: String(definition.window.value),
    windowUnit: definition.window.unit,
    filters: definition.filters,
    newInstallations: definition.newInstallations,
    primary: metricDraft(primary),
    smallest: String(Math.round(primary.smallest * 10_000) / 100),
    guardrails: definition.guardrails.map(metricDraft),
    secondary: definition.secondary.map(metricDraft),
    longestDays: definition.longestDays === undefined ? '' : String(definition.longestDays),
  };
}

const candidateOf = (draft: Draft) => ({
  name: draft.name,
  hypothesis: draft.hypothesis,
  source:
    draft.sourceKind === 'split'
      ? { kind: 'split', configDatabase: draft.configDatabase, condition: draft.condition }
      : { kind: 'app', key: draft.appKey, variants: draft.appVariants.map((variant) => ({ key: variant.key, weight: Math.round(Number(variant.percent) * 100) })) },
  control: draft.control,
  unit: draft.unit,
  ...(draft.activation.trim() ? { activation: { event: draft.activation.trim() } } : {}),
  window: { value: Number(draft.windowValue), unit: draft.windowUnit },
  filters: complete(draft.filters),
  newInstallations: draft.unit === 'installation' && draft.newInstallations,
  primary: { ...metricOf(draft.primary), smallest: Number(draft.smallest) / 100 },
  secondary: draft.secondary.map(metricOf),
  guardrails: draft.guardrails.map(metricOf),
  ...(draft.longestDays === '' ? {} : { longestDays: Number(draft.longestDays) }),
});

/** What of the draft writes each answer of the definition. The source goes with its control and its unit: one without the others means nothing. */
const ANSWERS: [fields: (keyof ExperimentDefinition)[], keys: (keyof Draft)[]][] = [
  [['name'], ['name']],
  [['hypothesis'], ['hypothesis']],
  [
    ['source', 'control', 'unit'],
    ['sourceKind', 'configDatabase', 'condition', 'appKey', 'appVariants', 'control', 'unit'],
  ],
  [['activation'], ['activation']],
  [['window'], ['windowValue', 'windowUnit']],
  [['filters'], ['filters']],
  [['newInstallations'], ['newInstallations']],
  [['primary'], ['primary', 'smallest']],
  [['secondary'], ['secondary']],
  [['guardrails'], ['guardrails']],
  [['longestDays'], ['longestDays']],
];
/** EX-003. */
const EDITABLE: readonly string[] = ['name', 'hypothesis', 'secondary'];

const same = (a: Draft, b: Draft, keys: (keyof Draft)[]) => keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
/** What was read, as the form has it and as it was: the form shows a third as 33.33%. */
type Read = { draft: Draft; definition: ExperimentDefinition | undefined };

/** What the form says, and where nobody touched an answer, that answer exactly as it was read. */
function definitionOf(draft: Draft, { draft: was, definition }: Read): Record<string, unknown> {
  const said: Record<string, unknown> = candidateOf(draft);
  if (!definition) return said;
  if (draft.smallest === was.smallest) said.primary = { ...(said.primary as object), smallest: definition.primary.smallest };
  for (const [fields, keys] of ANSWERS) {
    if (!same(draft, was, keys)) continue;
    for (const field of fields) {
      if (definition[field] === undefined) delete said[field];
      else said[field] = definition[field];
    }
  }
  // Asked of installations alone, and its switch is not there to turn off once user IDs are counted.
  if (draft.unit === 'user') said.newInstallations = false;
  return said;
}

type Note = { field: keyof ExperimentDefinition; text: string };
type Merged = { draft: Draft; theirs: Note[]; dropped: Note[] };

/**
 * What somebody else saved meanwhile, with what was typed here over it. `theirs`: what both changed, as it is saved now. `dropped`: what
 * was typed here and a run that has begun since fixes.
 */
function merge(before: Read, mine: Draft, latest: ExperimentDetail): Merged {
  const read = before.draft;
  const now = draftOf(latest);
  const texts = { now: definitionTexts(latest.definition), mine: definitionTexts(definitionOf(mine, before) as unknown as ExperimentDefinition) };
  const merged: Merged = { draft: { ...now }, theirs: [], dropped: [] };
  for (const [fields, keys] of ANSWERS) {
    if (same(read, mine, keys) || same(mine, now, keys)) continue;
    const notes = (of: Record<string, string>) => fields.filter((field) => texts.now[field] !== texts.mine[field]).map((field) => ({ field, text: of[field] || 'nothing' }));
    if (latest.state === 'running' && !EDITABLE.includes(fields[0]!)) {
      merged.dropped.push(...notes(texts.mine));
      continue;
    }
    for (const key of keys) (merged.draft as Record<string, unknown>)[key] = mine[key];
    if (!same(read, now, keys)) merged.theirs.push(...notes(texts.now));
  }
  return merged;
}

/** A filter without a value is not sent, and would leave out nobody without a word. */
const unfinished = (draft: Draft): FieldProblem[] =>
  [
    { path: 'filters', filters: draft.filters },
    { path: 'primary.filters', filters: draft.primary.filters },
    ...draft.guardrails.map(({ filters }, at) => ({ path: `guardrails.${at}.filters`, filters })),
    ...draft.secondary.map(({ filters }, at) => ({ path: `secondary.${at}.filters`, filters })),
  ]
    .filter(({ filters }) => complete(filters).length < filters.length)
    .map(({ path }) => ({ path, message: 'A filter has no value yet. Give it one, or remove it.' }));

type Props = PanelProps & { experimentId: string | null; preset: { config: string | null; condition: string | null } };

export function ExperimentEditorFor(props: Props) {
  const saved = useQuery({
    queryKey: ['experiment', props.databaseId, props.experimentId],
    queryFn: () => experimentsApi.get(props.databaseId, props.experimentId!),
    enabled: props.experimentId !== null,
  });
  if (props.experimentId === null) {
    return <Editor {...props} saved={null} initial={{ ...EMPTY, configDatabase: props.preset.config ?? '', condition: props.preset.condition ?? '' }} />;
  }
  if (saved.isLoading) return <Skeleton className="h-64" />;
  if (!saved.data) {
    return (
      <EmptyState
        title="This experiment could not be loaded"
        description={saved.error instanceof ApiError ? saved.error.message : 'Try reloading the page.'}
        action={
          <Button variant="outline" onClick={() => props.go(null)}>
            All experiments
          </Button>
        }
      />
    );
  }
  return <Editor {...props} saved={saved.data} initial={draftOf(saved.data)} />;
}

/** The editor (8.1): a page in five questions, with the plan beside it as the author writes. */
function Editor({ databaseId, projectId, userId, go, saved, initial, canEdit }: Props & { saved: ExperimentDetail | null; initial: Draft }) {
  const queryClient = useQueryClient();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(initial);
  // What was read, with the revision it was read at: a save names that one, whatever is read again behind the page meanwhile.
  const [read, setRead] = useState({ revision: saved?.revision, draft: initial, definition: saved?.definition });
  const [given, setGiven] = useState({ value: '', unitsPerDay: '', variance: '' });
  // `tried`: a save was refused, and what is wrong is said as it is corrected. `refused`: what only the server knows.
  const [tried, setTried] = useState(0);
  const [refused, setRefused] = useState<FieldProblem[]>([]);
  const [conflict, setConflict] = useState<string | null>(null);
  const [merged, setMerged] = useState<Merged | null>(null);
  const running = saved?.state === 'running';
  const dirty = JSON.stringify(draft) !== JSON.stringify(read.draft);
  const set = (patch: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    // What the server said of an answer is no longer of this one.
    const changed = ANSWERS.filter(([, keys]) => keys.some((key) => key in patch)).flatMap(([fields]) => fields as string[]);
    setRefused((current) => current.filter(({ path }) => path !== '' && !changed.includes(path.split('.')[0]!)));
  };
  /** What the page fills in by itself is nothing that somebody typed, and would lose. */
  const fill = (change: (current: Draft) => Draft) => {
    setDraft(change);
    // Of a saved experiment it is a change like another, which is said before it is lost.
    if (!saved) setRead((current) => ({ ...current, draft: change(current.draft) }));
  };
  const load = (latest: ExperimentDetail, next: Draft) => {
    setRead({ revision: latest.revision, draft: draftOf(latest), definition: latest.definition });
    setDraft(next);
  };
  // Read again behind the page before anything was typed: the page follows.
  useEffect(() => {
    if (saved && saved.revision !== read.revision && !dirty && !save.isPending) load(saved, draftOf(saved));
  }, [saved]);

  const catalog = useQuery({ queryKey: ['analytics-events', databaseId, 'picker'], queryFn: () => api.listAnalyticsEvents(databaseId) });
  const events = (catalog.data?.events ?? []).map((entry) => entry.name);
  const funnels = useQuery({ queryKey: ['analytics-funnels', databaseId], queryFn: () => funnelsApi.list(databaseId) });
  const usable = (funnels.data?.funnels ?? []).filter(({ definition }) => definition.mode === 'closed' && definition.unit === draft.unit && definition.steps[0]?.event !== 'app_installed');

  const configs = useQuery({ queryKey: ['config-databases', projectId], queryFn: () => api.listConfigDatabases(projectId) });
  const splits = useQuery({
    queryKey: ['experiment-splits', draft.configDatabase],
    enabled: draft.configDatabase !== '',
    retry: false,
    queryFn: async () => {
      const [active, edited] = await Promise.all([
        api.exportConfig(draft.configDatabase, 'active', 'json').then((text) => (JSON.parse(text) as ConfigTemplate).conditions, (): ConfigTemplate['conditions'] => []),
        api.getConfigDraft(draft.configDatabase).then((answer) => answer.template.conditions),
      ]);
      const published = active.filter((condition): condition is ConfigSplitCondition => condition.kind === 'split');
      const drafted = edited.filter((condition): condition is ConfigSplitCondition => condition.kind === 'split' && !published.some((other) => other.id === condition.id));
      return [...published.map((split) => ({ split, published: true })), ...drafted.map((split) => ({ split, published: false }))];
    },
  });
  const split = splits.data?.find((entry) => entry.split.id === draft.condition)?.split;
  const { canWrite } = useConfigRole(draft.sourceKind === 'split' && draft.configDatabase ? draft.configDatabase : null, userId);
  // EX-078: who may not read the config database of the split sees the source as it is, and edits the rest.
  const unread = saved !== null && draft.sourceKind === 'split' && !configs.isLoading && !configs.data?.some(({ id }) => id === draft.configDatabase);

  // The only config database is the one meant; a split gives its unit, and its first variant is proposed as control (EX-010).
  useEffect(() => {
    const only = configs.data?.length === 1 ? configs.data[0]!.id : undefined;
    if (!saved && draft.sourceKind === 'split' && !draft.configDatabase && only) fill((current) => ({ ...current, configDatabase: only }));
  }, [configs.data, draft.sourceKind]);
  const variantKeys = unread ? saved.variants.map(({ key }) => key) : draft.sourceKind === 'split' ? (split?.variants.map(({ key }) => key) ?? []) : draft.appVariants.map(({ key }) => key);
  useEffect(() => {
    if (split && split.unit !== draft.unit) fill((current) => ({ ...current, unit: split.unit }));
    if (variantKeys.length > 0 && !variantKeys.includes(draft.control)) fill((current) => ({ ...current, control: variantKeys[0]! }));
  }, [split, variantKeys.join('\n')]);

  // EX-023: crash-free is a guardrail of every new experiment where sessions say whether they report crashes. Once, and it can be taken out.
  const appStarted = useQuery({ queryKey: ['analytics-event', databaseId, 'app_started'], queryFn: () => api.getAnalyticsEvent(databaseId, 'app_started'), enabled: !saved, retry: false });
  const proposed = useRef(false);
  useEffect(() => {
    const param = appStarted.data?.params.find((one) => one.key === 'crashReporting');
    // The values counted are of the last week: where there are none, that the application sends the param at all is what is known.
    if (proposed.current || !param || (param.topValues.length > 0 && !param.topValues.some((top) => top.value === 'true'))) return;
    proposed.current = true;
    fill((current) => (current.guardrails.some((one) => one.kind === 'crashFree') ? current : { ...current, guardrails: [metric('crashFree'), ...current.guardrails] }));
  }, [appStarted.data]);

  const parsed = useMemo(() => experimentDefinitionSchema.safeParse(definitionOf(draft, read)), [draft, read]);
  const planned = useMemo(() => {
    const result = experimentDefinitionSchema.safeParse({ ...definitionOf(draft, read), name: 'Experiment' });
    return result.success ? result.data : null;
  }, [draft, read]);
  const byHand = givenOf(planned, given);
  const plan = usePlan(databaseId, planned, byHand);

  const problems = [...(tried && !parsed.success ? parsed.error.issues.map(plainProblem) : []), ...(tried ? unfinished(draft) : []), ...refused]
    .filter((one, at, all) => all.findIndex((other) => namedProblem(other) === namedProblem(one)) === at)
    // Two metrics without an event are the same one, until each has its own: what is missing is enough to say.
    .filter(({ path }, _, all) => path === '' || !all.some((other) => other.path.startsWith(`${path}.`)));
  // The first field that is wrong has the focus, after each refusal and not as it is corrected.
  useEffect(() => {
    if (tried) form.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid]')?.focus();
  }, [tried]);

  const save = useMutation({
    mutationFn: async (definition: ExperimentDefinition) =>
      saved ? experimentsApi.update(databaseId, saved.id, { revision: read.revision!, definition }) : experimentsApi.create(databaseId, definition),
    onSuccess: async (answer) => {
      queryClient.setQueryData(['experiment', databaseId, answer.id], answer);
      await queryClient.invalidateQueries({ queryKey: ['experiments', databaseId] });
    },
    onError: (error) => {
      if (saved && error instanceof ApiError && error.code === 'experiment_state_conflict') {
        setMerged(null);
        setConflict(error.details.length > 0 ? error.message : 'Somebody changed this experiment since you read it.');
        return;
      }
      if (error instanceof ApiError && error.code === 'experiment_invalid' && error.details.length > 0) setRefused(error.details.map(({ path = '', message }) => ({ path, message })));
      else setRefused([{ path: '', message: error instanceof ApiError ? error.message : 'The experiment could not be saved.' }]);
      setTried((times) => times + 1);
    },
  });
  /** What is saved now, under what was typed here. */
  const readAgain = useMutation({
    mutationFn: () => experimentsApi.get(databaseId, saved!.id),
    onSuccess: (latest) => {
      const next = merge(read, draft, latest);
      queryClient.setQueryData(['experiment', databaseId, latest.id], latest);
      load(latest, next.draft);
      setMerged(next);
      setConflict(null);
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : 'The experiment could not be read.'),
  });

  /** `then`: what the page of the experiment does once it is there. */
  function submit(then: 'save' | 'start' | 'reshuffle') {
    setRefused([]);
    setConflict(null);
    if (!parsed.success || unfinished(draft).length > 0) return setTried((times) => times + 1);
    save.mutate(parsed.data, {
      onSuccess: (answer) => {
        toast.success(saved ? 'Experiment saved.' : 'Experiment created.');
        go(answer.id, then === 'save' ? {} : { [then]: '1', ...(byHand ? { given: JSON.stringify(given) } : {}) }, true);
      },
    });
  }

  if (!canEdit) {
    return <EmptyState title="A Creator or Admin writes an experiment" description="You can read the experiments of this database." action={<Button variant="outline" onClick={() => go(null)}>All experiments</Button>} />;
  }

  return (
    <Problems.Provider value={problems}>
      <form
        ref={form}
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit('save');
        }}
        aria-label="Experiment"
      >
        <AskBeforeLeaving when={dirty && !save.isSuccess} lost="What you wrote for this experiment is not saved." />
        <div className="space-y-1">
          <Button type="button" variant="ghost" size="sm" className="-ml-2" onClick={() => go(saved?.id ?? null)}>
            <ArrowLeftIcon />
            {saved ? saved.name : 'All experiments'}
          </Button>
          <h2 className="text-[22px] font-semibold tracking-tight">{saved ? 'Edit the experiment' : 'New experiment'}</h2>
          {running ? (
            <p className="max-w-[70ch] text-sm" data-testid="fixed-note">
              While a run goes on, only the name, the hypothesis and the secondary metrics change: a rule chosen after seeing the data finds what it looks for. To change the rest, end this run and start a new one.
            </p>
          ) : null}
        </div>

        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(22rem,28rem)]">
          <div className="min-w-0 space-y-4">
            <Question number={1} title="What are you testing?">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Name" htmlFor="experiment-name" path="name">
                  {(control) => <Input {...control} value={draft.name} autoComplete="off" autoFocus={!saved} onChange={(event) => set({ name: event.target.value })} />}
                </Field>
                {unread ? null : (
                  <Field label="Variants are assigned by" htmlFor="experiment-source">
                    {(control) => (
                      <select {...control} className={SELECT} value={draft.sourceKind} disabled={running} onChange={(event) => set({ sourceKind: event.target.value as Draft['sourceKind'], control: '' })}>
                        <option value="split">A split of Remote Config</option>
                        <option value="app">The application itself</option>
                      </select>
                    )}
                  </Field>
                )}
              </div>
              <Field label="Hypothesis (optional)" htmlFor="experiment-hypothesis" path="hypothesis">
                {(control) => <Textarea {...control} rows={2} maxLength={EXPERIMENT_LIMITS.hypothesisMaxLength} value={draft.hypothesis} onChange={(event) => set({ hypothesis: event.target.value })} />}
              </Field>
              <fieldset disabled={running} className="space-y-3">
                {unread ? (
                  <div className="space-y-1 text-sm" data-testid="fixed-source">
                    <p>
                      A split of Remote Config{saved.key ? <>, under the key <code className="font-mono text-xs">{saved.key}</code></> : ''}: {sharesText(saved.variants) || 'not published'}, by {draft.unit}.
                    </p>
                    <p className="text-[13px] text-muted-foreground">Its config database is one you may not read, or is gone, so the split cannot be changed here.</p>
                  </div>
                ) : draft.sourceKind === 'split' ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Config database" htmlFor="experiment-config" path="source.configDatabase" {...(configs.data?.length === 0 ? { hint: 'There is none in this project that you may read. A test that the application assigns itself needs none.' } : {})}>
                      {(control) => (
                        <select {...control} className={SELECT} value={draft.configDatabase} onChange={(event) => set({ configDatabase: event.target.value, condition: '', control: '' })}>
                          <option value="">Choose a config database</option>
                          {(configs.data ?? []).map((config) => (
                            <option key={config.id} value={config.id}>
                              {config.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </Field>
                    <Field label="Split" htmlFor="experiment-split" path="source.condition">
                      {(control) => (
                        <select {...control} className={SELECT} value={draft.condition} disabled={!draft.configDatabase} onChange={(event) => set({ condition: event.target.value, control: '' })}>
                          <option value="">Choose a split</option>
                          {(splits.data ?? []).map(({ split: one, published }) => (
                            <option key={one.id} value={one.id}>
                              {one.name} ({one.experiment}){published ? '' : ', not published'}
                            </option>
                          ))}
                        </select>
                      )}
                    </Field>
                    {split ? (
                      <p className="text-[13px] text-muted-foreground sm:col-span-2" data-testid="split-summary">
                        {sharesText(split.variants)}, by {split.unit}.
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <p className="text-[13px] text-muted-foreground">The application reports the variant with setExperiment. Inlet cannot know that the assignment is random.</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="Experiment key" htmlFor="experiment-key" path="source.key">
                        {(control) => <Input {...control} className="font-mono" value={draft.appKey} autoComplete="off" onChange={(event) => set({ appKey: event.target.value })} />}
                      </Field>
                      <Field label="Unit" htmlFor="experiment-unit" path="unit">
                        {(control) => (
                          <select {...control} className={SELECT} value={draft.unit} onChange={(event) => set({ unit: event.target.value as Draft['unit'] })}>
                            <option value="installation">Installation</option>
                            <option value="user">User ID</option>
                          </select>
                        )}
                      </Field>
                    </div>
                    {draft.appVariants.map((variant, at) => (
                      <div key={at} className="flex items-start gap-2">
                        <Field label={`Variant ${at + 1}`} htmlFor={`variant-${at}`} path={`source.variants.${at}.key`} className="flex-1">
                          {(control) => <Input {...control} className="font-mono" value={variant.key} onChange={(event) => set({ appVariants: draft.appVariants.map((other, i) => (i === at ? { ...other, key: event.target.value } : other)), control: draft.control === variant.key ? event.target.value : draft.control })} />}
                        </Field>
                        <Field label="Weight (%)" htmlFor={`weight-${at}`} path={`source.variants.${at}.weight`} className="w-28">
                          {(control) => <Input {...control} type="number" min={0.01} max={100} step={0.01} className="numeric" value={variant.percent} onChange={(event) => set({ appVariants: draft.appVariants.map((other, i) => (i === at ? { ...other, percent: event.target.value } : other)) })} />}
                        </Field>
                        {draft.appVariants.length > EXPERIMENT_LIMITS.variantsMin ? (
                          <Button type="button" variant="ghost" size="icon-sm" className="mt-[22px]" aria-label={`Remove variant ${variant.key || at + 1}`} onClick={() => set({ appVariants: draft.appVariants.filter((_, i) => i !== at) })}>
                            <XIcon />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                    {draft.appVariants.length < CONFIG_LIMITS.variantsMax && draft.appVariants.length < EXPERIMENT_LIMITS.variantsMax ? (
                      <Button type="button" variant="outline" size="sm" onClick={() => set({ appVariants: [...draft.appVariants, { key: `variant_${draft.appVariants.length + 1}`, percent: '0' }] })}>
                        <PlusIcon />
                        Add a variant
                      </Button>
                    ) : null}
                  </div>
                )}
                {variantKeys.length > 0 ? (
                  <Field label="Control, which the others are compared with" htmlFor="experiment-control" path="control">
                    {(control) => (
                      <select {...control} className={SELECT} value={draft.control} onChange={(event) => set({ control: event.target.value })}>
                        {variantKeys.map((key) => (
                          <option key={key} value={key}>
                            {key}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                ) : null}
              </fieldset>
            </Question>

            <Question number={2} title="Who counts, and from when?">
              <fieldset disabled={running} className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Activation event (optional)" htmlFor="experiment-activation" hint="It must happen as often in every variant: opening the paywall, not pressing a button that only one variant has. Without one, receiving the variant is enough." path="activation">
                    {(control) => <Input {...control} className="font-mono" list="experiment-events" value={draft.activation} autoComplete="off" onChange={(event) => set({ activation: event.target.value })} />}
                  </Field>
                  <Field label="Each is followed for" htmlFor="experiment-window" hint="The same for every unit and metric, from 1 hour to 28 days." path="window">
                    {(control) => (
                      <span className="flex gap-2">
                        <Input {...control} type="number" min={1} className="numeric w-24" value={draft.windowValue} onChange={(event) => set({ windowValue: event.target.value })} />
                        <select className={SELECT} aria-label="Window unit" value={draft.windowUnit} onChange={(event) => set({ windowUnit: event.target.value as 'hour' | 'day' })}>
                          <option value="hour">Hours</option>
                          <option value="day">Days</option>
                        </select>
                      </span>
                    )}
                  </Field>
                </div>
                <div className="space-y-1.5">
                  <p className="text-sm font-medium">Only these {unitWord(draft.unit)} (optional)</p>
                  <Filters
                    path="filters"
                    databaseId={databaseId}
                    event={draft.activation || 'app_started'}
                    filters={draft.filters}
                    label="the population"
                    fields={EXPERIMENT_FILTER_FIELDS.filter((field) => draft.unit === 'installation' || field !== 'installAttribution')}
                    onChange={(filters) => set({ filters })}
                  />
                </div>
                {draft.unit === 'installation' ? (
                  <div className="flex items-center gap-2">
                    <Switch id="experiment-new" checked={draft.newInstallations} disabled={running} onCheckedChange={(newInstallations) => set({ newInstallations })} />
                    <Label htmlFor="experiment-new">New installations only, those installed during the run</Label>
                  </div>
                ) : null}
              </fieldset>
            </Question>

            <Question number={3} title="What should get better, and by how much would it matter?">
              <fieldset disabled={running} className="space-y-3">
                <MetricFields name="the primary metric" path="primary" databaseId={databaseId} events={events} funnels={usable} value={draft.primary} onChange={(primary) => set({ primary })} />
                <Field
                  label={`The smallest difference that matters, relative to ${draft.control || 'control'} (%)`}
                  htmlFor="experiment-smallest"
                  hint="A change smaller than this is one you would not care about."
                  path="primary.smallest"
                >
                  {(control) => (
                    <div className="flex items-center gap-3">
                      <input
                        type="range"
                        min={1}
                        max={100}
                        aria-label="Smallest difference, slider"
                        className="h-6 min-w-0 flex-1 accent-primary"
                        value={Math.min(100, Number(draft.smallest) || 1)}
                        onChange={(event) => set({ smallest: event.target.value })}
                      />
                      <Input {...control} type="number" min={0.1} max={1000} step="any" className="numeric w-24" value={draft.smallest} onChange={(event) => set({ smallest: event.target.value })} />
                    </div>
                  )}
                </Field>
              </fieldset>
              <div className="space-y-2 border-t pt-3">
                <p className="text-sm font-medium">Also watched, to understand and not to decide</p>
                <Metrics name="secondary metric" path="secondary" databaseId={databaseId} events={events} funnels={usable} max={EXPERIMENT_LIMITS.secondaryMax} value={draft.secondary} onChange={(secondary) => set({ secondary })} add="Add a metric" />
              </div>
            </Question>

            <Question number={4} title="What must not get worse?">
              <fieldset disabled={running} className="space-y-2">
                <Metrics name="guardrail" path="guardrails" databaseId={databaseId} events={events} funnels={usable} max={EXPERIMENT_LIMITS.guardrailsMax} value={draft.guardrails} onChange={(guardrails) => set({ guardrails })} add="Add a guardrail" />
                <p className="text-xs text-muted-foreground">A guardrail that gets worse is said with the verdict. Crash-free use is proposed where the application reports crashes.</p>
              </fieldset>
            </Question>
          </div>

          <div className="min-w-0 xl:sticky xl:top-19 xl:max-h-[calc(100vh-6rem)] xl:overflow-y-auto">
            <Question number={5} title="How long will it take?">
              <PlanPanel
                plan={plan}
                definition={planned}
                given={given}
                onGiven={setGiven}
                onSmallest={running ? undefined : (smallest) => set({ smallest: String(Math.round(smallest * 10_000) / 100) })}
                onCap={(key, cap) => {
                  const apply = (one: MetricDraft) => (one.kind === 'sum' && keyOf(one) === key ? { ...one, cap: String(cap) } : one);
                  set({ primary: apply(draft.primary), secondary: draft.secondary.map(apply), guardrails: draft.guardrails.map(apply) });
                }}
                onReshuffle={running || draft.sourceKind !== 'split' || !canWrite ? undefined : () => submit('reshuffle')}
              />
              <Field label="Longest duration, in days (optional)" htmlFor="experiment-longest" hint="Inlet ends the run then. Without one: one and a half times the plan, 90 days at most." path="longestDays">
                {(control) => <Input {...control} type="number" min={1} max={EXPERIMENT_LIMITS.longestDaysMax} className="numeric w-28" value={draft.longestDays} disabled={running} onChange={(event) => set({ longestDays: event.target.value })} />}
              </Field>
            </Question>
          </div>
        </div>

        <datalist id="experiment-events">
          {events.map((event) => (
            <option key={event} value={event} />
          ))}
        </datalist>

        {conflict !== null ? (
          <div role="alert" className="space-y-2 rounded-md border border-destructive/40 px-3 py-2 text-sm" data-testid="experiment-conflict">
            <p>{conflict} Nothing was saved, and what you typed is still here.</p>
            <Button type="button" variant="outline" size="sm" disabled={readAgain.isPending} onClick={() => readAgain.mutate()}>
              Read it again
            </Button>
          </div>
        ) : null}
        {merged ? (
          <div role="status" className="space-y-2 rounded-md border px-3 py-2 text-sm" data-testid="experiment-merged">
            <Conflict>This is what is saved now, with what you typed over it. Look at it, then save.</Conflict>
            {merged.theirs.length > 0 ? <Conflict notes={merged.theirs}>Somebody else changed these too. Saving replaces what they wrote:</Conflict> : null}
            {merged.dropped.length > 0 ? <Conflict notes={merged.dropped}>A run has begun, which fixes these. What you typed is not in the form any more:</Conflict> : null}
          </div>
        ) : null}
        {problems.length > 0 ? (
          <div className="rounded-md border border-destructive/40 px-3 py-2" data-testid="experiment-problems">
            {problems.map((problem) => (
              <Problem key={namedProblem(problem)}>{namedProblem(problem)}</Problem>
            ))}
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {!running && saved?.state !== 'decided' ? (
            <Button type="button" disabled={save.isPending} onClick={() => submit('start')}>
              {saved?.run ? 'Save and start a new run' : 'Save and start'}
            </Button>
          ) : null}
          <Button type="submit" variant={running ? 'default' : 'outline'} disabled={save.isPending}>
            {saved ? 'Save' : 'Save as a draft'}
          </Button>
          <Button type="button" variant="ghost" asChild>
            <Link to={saved ? experimentPath(databaseId, saved.id) : `/analytics-databases/${databaseId}?tab=insights&panel=experiments`}>Cancel</Link>
          </Button>
        </div>
      </form>
    </Problems.Provider>
  );
}

/** Somebody else saved meanwhile: nothing of theirs is replaced unseen, and nothing typed here is lost. */
function Conflict({ children, notes }: { children: ReactNode; notes?: Note[] }) {
  return (
    <>
      <p>{children}</p>
      {notes ? (
        <ul className="space-y-0.5">
          {notes.map(({ field, text }) => (
            <li key={field} className="break-words">
              <span className="font-medium">{FIELD_LABELS[field]}:</span> {text}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function Question({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <span className="numeric text-muted-foreground">{number}.</span> {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

const Problems = createContext<readonly FieldProblem[]>([]);
/** What is wrong at a path and under it. `exact`: at it alone, since what is under it has fields of its own. */
function useProblems(path: string | undefined, exact = false): string[] {
  return useContext(Problems)
    .filter((one) => path !== undefined && (one.path === path || (!exact && one.path.startsWith(`${path}.`))))
    .map(({ message }) => message);
}

type Control = { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string };

/** A control with its label, and its hint and what is wrong with it tied to it. */
function Field({ label, htmlFor, hint, path, exact = false, className, children }: { label: string; htmlFor: string; hint?: string; path?: string; exact?: boolean; className?: string; children: (control: Control) => ReactNode }) {
  const problems = useProblems(path, exact);
  const described = [...(hint ? [`${htmlFor}-hint`] : []), ...(problems.length > 0 ? [`${htmlFor}-problem`] : [])].join(' ');
  return (
    <div className={cn('min-w-0 space-y-1.5', className)}>
      <Label htmlFor={htmlFor} className="block">
        {label}
      </Label>
      {children({ id: htmlFor, ...(problems.length > 0 ? { 'aria-invalid': true as const } : {}), ...(described ? { 'aria-describedby': described } : {}) })}
      {hint ? (
        <p id={`${htmlFor}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
      <FieldProblems id={`${htmlFor}-problem`} problems={problems} />
    </div>
  );
}

const FieldProblems = ({ id, problems }: { id: string; problems: string[] }) =>
  problems.length === 0 ? null : (
    <p id={id} className="max-w-prose text-[13px] text-destructive">
      {problems.join(' ')}
    </p>
  );

/** Filters are rows of their own: what is wrong with one is said under them, and the group takes the focus. */
function Filters({ path, label, ...rest }: { path: string; label: string } & Omit<Parameters<typeof FilterList>[0], 'label'>) {
  const problems = useProblems(path);
  const id = `${path.replace(/\W+/g, '-')}-problem`;
  return (
    <div role="group" aria-label={`Filters of ${label}`} className="space-y-1.5" {...(problems.length > 0 ? { tabIndex: -1, 'data-invalid': '', 'aria-describedby': id } : {})}>
      <FilterList {...rest} label={label} />
      <FieldProblems id={id} problems={problems} />
    </div>
  );
}

type Funnels = { id: string; name: string }[];

function Metrics({ name, path, value, onChange, max, add, ...rest }: { name: string; path: string; databaseId: string; events: string[]; funnels: Funnels; value: MetricDraft[]; onChange: (value: MetricDraft[]) => void; max: number; add: string }) {
  return (
    <div className="space-y-2">
      {value.map((one, at) => (
        <div key={at} className="rounded-md border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium">
              {name[0]!.toUpperCase() + name.slice(1)} {at + 1}
            </span>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove ${name} ${at + 1}`} onClick={() => onChange(value.filter((_, i) => i !== at))}>
              <XIcon />
            </Button>
          </div>
          <MetricFields {...rest} name={`${name} ${at + 1}`} path={`${path}.${at}`} value={one} onChange={(next) => onChange(value.map((other, i) => (i === at ? next : other)))} />
        </div>
      ))}
      {value.length < max ? (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...value, metric()])}>
          <PlusIcon />
          {add}
        </Button>
      ) : null}
    </div>
  );
}

function MetricFields({ name, path, databaseId, events, funnels, value, onChange }: { name: string; path: string; databaseId: string; events: string[]; funnels: Funnels; value: MetricDraft; onChange: (value: MetricDraft) => void }) {
  const set = (patch: Partial<MetricDraft>) => onChange({ ...value, ...patch });
  const event = useQuery({ queryKey: ['analytics-event', databaseId, value.event], queryFn: () => api.getAnalyticsEvent(databaseId, value.event), enabled: value.kind === 'sum' && events.includes(value.event), retry: false });
  const params = (event.data?.params ?? []).filter((param) => param.types.includes('number')).map((param) => param.key);
  const id = path.replace(/\W+/g, '-');
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-start gap-3">
        {/* What is wrong with the metric as a whole, such as that another measures the same, is said here. */}
        <Field label="Measure" htmlFor={`${id}-kind`} path={path} exact>
          {(control) => (
            <select {...control} className={SELECT} aria-label={`Kind of ${name}`} value={value.kind} onChange={(event) => onChange(metric(event.target.value as Kind, { event: value.event }))}>
              {Object.entries(KINDS).map(([kind, label]) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        {value.kind === 'funnel' ? (
          <Field label="Funnel" htmlFor={`${id}-funnel`} path={`${path}.funnelId`}>
            {(control) => (
              <select {...control} className={SELECT} aria-label={`Funnel of ${name}`} value={value.funnelId} onChange={(event) => set({ funnelId: event.target.value })}>
                <option value="">Choose a closed funnel</option>
                {funnels.map((funnel) => (
                  <option key={funnel.id} value={funnel.id}>
                    {funnel.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ) : value.kind === 'crashFree' ? null : (
          <Field label="Event" htmlFor={`${id}-event`} path={`${path}.event`} className="w-56">
            {(control) => <Input {...control} className="font-mono" list="experiment-events" autoComplete="off" aria-label={`Event of ${name}`} value={value.event} onChange={(event) => set({ event: event.target.value })} />}
          </Field>
        )}
        {value.kind === 'sum' ? (
          <>
            <Field label="Number param" htmlFor={`${id}-param`} path={`${path}.param`} className="w-36">
              {(control) => (
                <>
                  <Input {...control} className="font-mono" list={`${id}-params`} autoComplete="off" aria-label={`Param of ${name}`} value={value.param} onChange={(event) => set({ param: event.target.value })} />
                  <datalist id={`${id}-params`}>
                    {params.map((param) => (
                      <option key={param} value={param} />
                    ))}
                  </datalist>
                </>
              )}
            </Field>
            <Field label="Cap for each (optional)" htmlFor={`${id}-cap`} path={`${path}.cap`} className="w-40">
              {(control) => <Input {...control} type="number" min={0} step="any" className="numeric" aria-label={`Cap of ${name}`} value={value.cap} onChange={(event) => set({ cap: event.target.value })} />}
            </Field>
          </>
        ) : null}
        {value.kind === 'returned'
          ? (['fromDay', 'toDay'] as const).map((field) => (
              <Field key={field} label={field === 'fromDay' ? 'From day' : 'To day'} htmlFor={`${id}-${field}`} path={`${path}.${field}`} className="w-28">
                {(control) => <Input {...control} type="number" min={2} max={28} className="numeric w-20" aria-label={`${field === 'fromDay' ? 'From day' : 'To day'} of ${name}`} value={value[field]} onChange={(event) => set({ [field]: event.target.value })} />}
              </Field>
            ))
          : null}
        {value.kind === 'crashFree' ? (
          <p className="basis-full text-[13px] text-muted-foreground">Sessions without a crash. A person who never opens the application again reports none.</p>
        ) : (
          <Field label="Wished" htmlFor={`${id}-direction`}>
            {(control) => (
              <select {...control} className={SELECT} aria-label={`Wished direction of ${name}`} value={value.direction} onChange={(event) => set({ direction: event.target.value as 'up' | 'down' })}>
                <option value="up">More is better</option>
                <option value="down">Less is better</option>
              </select>
            )}
          </Field>
        )}
      </div>
      {value.kind !== 'funnel' && value.kind !== 'crashFree' ? (
        <Filters path={`${path}.filters`} databaseId={databaseId} event={value.event || '*'} filters={value.filters} label={name} onChange={(filters) => set({ filters })} />
      ) : null}
    </div>
  );
}
