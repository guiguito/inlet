import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import { experimentPath, experimentsApi, unitWord } from '@/lib/experiments';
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
import type { PanelProps } from './panel';
import { PlanPanel, givenOf, usePlan } from './plan';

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

const WHERE: Record<string, string> = {
  name: 'Name',
  hypothesis: 'Hypothesis',
  source: 'What are you testing',
  control: 'Control',
  unit: 'Unit',
  activation: 'Activation event',
  window: 'Window',
  filters: 'Population filters',
  primary: 'What should get better',
  secondary: 'Also watched',
  guardrails: 'What must not get worse',
  longestDays: 'Longest duration',
};
const named = (path: string, message: string) => `${WHERE[path.split('.')[0]!] ?? path}: ${message}`;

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
function Editor({ databaseId, projectId, unreachable, go, saved, initial, canEdit }: Props & { saved: ExperimentDetail | null; initial: Draft }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(initial);
  const [started] = useState(initial);
  const [given, setGiven] = useState({ value: '', unitsPerDay: '', variance: '' });
  const [problems, setProblems] = useState<string[]>([]);
  const running = saved?.state === 'running';
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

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

  // The only config database is the one meant; a split gives its unit, and its first variant is proposed as control (EX-010).
  useEffect(() => {
    if (!saved && draft.sourceKind === 'split' && !draft.configDatabase && configs.data?.length === 1) set({ configDatabase: configs.data[0]!.id });
  }, [configs.data, draft.sourceKind]);
  const variantKeys = draft.sourceKind === 'split' ? (split?.variants.map(({ key }) => key) ?? []) : draft.appVariants.map(({ key }) => key);
  useEffect(() => {
    if (split && split.unit !== draft.unit) set({ unit: split.unit });
    if (variantKeys.length > 0 && !variantKeys.includes(draft.control)) set({ control: variantKeys[0]! });
  }, [split, variantKeys.join('\n')]);

  // EX-023: crash-free is a guardrail of every new experiment where sessions say whether they report crashes. Once, and it can be taken out.
  const appStarted = useQuery({ queryKey: ['analytics-event', databaseId, 'app_started'], queryFn: () => api.getAnalyticsEvent(databaseId, 'app_started'), enabled: !saved, retry: false });
  const proposed = useRef(false);
  useEffect(() => {
    const param = appStarted.data?.params.find((one) => one.key === 'crashReporting');
    // The values counted are of the last week: where there are none, that the application sends the param at all is what is known.
    if (proposed.current || !param || (param.topValues.length > 0 && !param.topValues.some((top) => top.value === 'true'))) return;
    proposed.current = true;
    setDraft((current) => (current.guardrails.some((one) => one.kind === 'crashFree') ? current : { ...current, guardrails: [metric('crashFree'), ...current.guardrails] }));
  }, [appStarted.data]);

  const parsed = useMemo(() => experimentDefinitionSchema.safeParse(candidateOf(draft)), [draft]);
  const planned = useMemo(() => {
    const result = experimentDefinitionSchema.safeParse({ ...candidateOf(draft), name: 'Experiment' });
    return result.success ? result.data : null;
  }, [draft]);
  const byHand = givenOf(planned, given);
  const plan = usePlan(databaseId, planned, byHand);

  const save = useMutation({
    mutationFn: async (definition: ExperimentDefinition) =>
      saved ? experimentsApi.update(databaseId, saved.id, { revision: saved.revision, definition }) : experimentsApi.create(databaseId, definition),
    onSuccess: async (answer) => {
      queryClient.setQueryData(['experiment', databaseId, answer.id], answer);
      await queryClient.invalidateQueries({ queryKey: ['experiments', databaseId] });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'experiment_invalid') setProblems(error.details.map((detail) => named((detail as { path?: string }).path ?? '', detail.message)));
      else setProblems([error instanceof ApiError ? error.message : 'The experiment could not be saved.']);
    },
  });

  /** `then`: what the page of the experiment does once it is there. */
  function submit(then: 'save' | 'start' | 'reshuffle') {
    setProblems([]);
    if (!parsed.success) {
      setProblems([...new Set(parsed.error.issues.map((issue) => named(issue.path.join('.'), issue.message)))]);
      return;
    }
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
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit('save');
      }}
      aria-label="Experiment"
    >
      <AskBeforeLeaving when={JSON.stringify(draft) !== JSON.stringify(started) && !save.isSuccess} lost="What you wrote for this experiment is not saved." />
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
              <Field label="Name" htmlFor="experiment-name">
                <Input id="experiment-name" value={draft.name} autoComplete="off" autoFocus={!saved} onChange={(event) => set({ name: event.target.value })} />
              </Field>
              <Field label="Variants are assigned by" htmlFor="experiment-source">
                <select id="experiment-source" className={SELECT} value={draft.sourceKind} disabled={running} onChange={(event) => set({ sourceKind: event.target.value as Draft['sourceKind'], control: '' })}>
                  <option value="split">A split of Remote Config</option>
                  <option value="app">The application itself</option>
                </select>
              </Field>
            </div>
            <Field label="Hypothesis (optional)" htmlFor="experiment-hypothesis">
              <Textarea id="experiment-hypothesis" rows={2} maxLength={EXPERIMENT_LIMITS.hypothesisMaxLength} value={draft.hypothesis} onChange={(event) => set({ hypothesis: event.target.value })} />
            </Field>
            <fieldset disabled={running} className="space-y-3">
              {draft.sourceKind === 'split' ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Config database" htmlFor="experiment-config">
                    <select id="experiment-config" className={SELECT} value={draft.configDatabase} onChange={(event) => set({ configDatabase: event.target.value, condition: '', control: '' })}>
                      <option value="">Choose a config database</option>
                      {(configs.data ?? []).map((config) => (
                        <option key={config.id} value={config.id}>
                          {config.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Split" htmlFor="experiment-split">
                    <select id="experiment-split" className={SELECT} value={draft.condition} disabled={!draft.configDatabase} onChange={(event) => set({ condition: event.target.value, control: '' })}>
                      <option value="">Choose a split</option>
                      {(splits.data ?? []).map(({ split: one, published }) => (
                        <option key={one.id} value={one.id}>
                          {one.name} ({one.experiment}){published ? '' : ', not published'}
                        </option>
                      ))}
                    </select>
                  </Field>
                  {split ? (
                    <p className="text-[13px] text-muted-foreground sm:col-span-2" data-testid="split-summary">
                      {split.variants.map((variant) => `${variant.key} ${variant.weight / 100}%`).join(', ')}, by {split.unit}.
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-[13px] text-muted-foreground">The application reports the variant with setExperiment. Inlet cannot know that the assignment is random.</p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Experiment key" htmlFor="experiment-key">
                      <Input id="experiment-key" className="font-mono" value={draft.appKey} autoComplete="off" onChange={(event) => set({ appKey: event.target.value })} />
                    </Field>
                    <Field label="Unit" htmlFor="experiment-unit">
                      <select id="experiment-unit" className={SELECT} value={draft.unit} onChange={(event) => set({ unit: event.target.value as Draft['unit'] })}>
                        <option value="installation">Installation</option>
                        <option value="user">User ID</option>
                      </select>
                    </Field>
                  </div>
                  {draft.appVariants.map((variant, at) => (
                    <div key={at} className="flex items-end gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <Label htmlFor={`variant-${at}`}>Variant {at + 1}</Label>
                        <Input id={`variant-${at}`} className="font-mono" value={variant.key} onChange={(event) => set({ appVariants: draft.appVariants.map((other, i) => (i === at ? { ...other, key: event.target.value } : other)), control: draft.control === variant.key ? event.target.value : draft.control })} />
                      </div>
                      <div className="w-28 space-y-1">
                        <Label htmlFor={`weight-${at}`}>Weight (%)</Label>
                        <Input id={`weight-${at}`} type="number" min={0.01} max={100} step={0.01} className="numeric" value={variant.percent} onChange={(event) => set({ appVariants: draft.appVariants.map((other, i) => (i === at ? { ...other, percent: event.target.value } : other)) })} />
                      </div>
                      {draft.appVariants.length > EXPERIMENT_LIMITS.variantsMin ? (
                        <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove variant ${variant.key || at + 1}`} onClick={() => set({ appVariants: draft.appVariants.filter((_, i) => i !== at) })}>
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
                <Field label="Control, which the others are compared with" htmlFor="experiment-control">
                  <select id="experiment-control" className={SELECT} value={draft.control} onChange={(event) => set({ control: event.target.value })}>
                    {variantKeys.map((key) => (
                      <option key={key} value={key}>
                        {key}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
            </fieldset>
          </Question>

          <Question number={2} title="Who counts, and from when?">
            <fieldset disabled={running} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Activation event (optional)" htmlFor="experiment-activation" hint="It must happen as often in every variant: opening the paywall, not pressing a button that only one variant has. Without one, receiving the variant is enough.">
                  <Input id="experiment-activation" className="font-mono" list="experiment-events" value={draft.activation} autoComplete="off" onChange={(event) => set({ activation: event.target.value })} />
                </Field>
                <Field label="Each is followed for" htmlFor="experiment-window" hint="The same for every unit and metric, from 1 hour to 28 days.">
                  <span className="flex gap-2">
                    <Input id="experiment-window" type="number" min={1} className="numeric w-24" value={draft.windowValue} onChange={(event) => set({ windowValue: event.target.value })} />
                    <select className={SELECT} aria-label="Window unit" value={draft.windowUnit} onChange={(event) => set({ windowUnit: event.target.value as 'hour' | 'day' })}>
                      <option value="hour">Hours</option>
                      <option value="day">Days</option>
                    </select>
                  </span>
                </Field>
              </div>
              <div className="space-y-1.5">
                <p className="text-sm font-medium">Only these {unitWord(draft.unit)} (optional)</p>
                <FilterList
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
              <MetricFields name="the primary metric" databaseId={databaseId} events={events} funnels={usable} value={draft.primary} onChange={(primary) => set({ primary })} />
              <div className="space-y-1.5">
                <Label htmlFor="experiment-smallest">The smallest difference that matters, relative to control (%)</Label>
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
                  <Input id="experiment-smallest" type="number" min={0.1} max={1000} step="any" className="numeric w-24" value={draft.smallest} onChange={(event) => set({ smallest: event.target.value })} />
                </div>
                <p className="text-xs text-muted-foreground">A change smaller than this is one you would not care about.</p>
              </div>
            </fieldset>
            <div className="space-y-2 border-t pt-3">
              <p className="text-sm font-medium">Also watched, to understand and not to decide</p>
              <Metrics name="secondary metric" databaseId={databaseId} events={events} funnels={usable} max={EXPERIMENT_LIMITS.secondaryMax} value={draft.secondary} onChange={(secondary) => set({ secondary })} add="Add a metric" />
            </div>
          </Question>

          <Question number={4} title="What must not get worse?">
            <fieldset disabled={running} className="space-y-2">
              <Metrics name="guardrail" databaseId={databaseId} events={events} funnels={usable} max={EXPERIMENT_LIMITS.guardrailsMax} value={draft.guardrails} onChange={(guardrails) => set({ guardrails })} add="Add a guardrail" />
              <p className="text-xs text-muted-foreground">A guardrail that gets worse is said with the verdict. Crash-free use is proposed where the application reports crashes.</p>
            </fieldset>
          </Question>
        </div>

        <div className="min-w-0 xl:sticky xl:top-19 xl:max-h-[calc(100vh-6rem)] xl:overflow-y-auto">
          <Question number={5} title="How long will it take?">
            <PlanPanel
              plan={plan}
              definition={planned}
              unreachable={unreachable}
              given={given}
              onGiven={setGiven}
              onSmallest={running ? undefined : (smallest) => set({ smallest: String(smallest * 100) })}
              onCap={(key, cap) => {
                const apply = (one: MetricDraft) => (one.kind === 'sum' && keyOf(one) === key ? { ...one, cap: String(cap) } : one);
                setDraft((current) => ({ ...current, primary: apply(current.primary), secondary: current.secondary.map(apply), guardrails: current.guardrails.map(apply) }));
              }}
              onReshuffle={running || draft.sourceKind !== 'split' ? undefined : () => submit('reshuffle')}
            />
            <Field label="Longest duration, in days (optional)" htmlFor="experiment-longest" hint="Inlet ends the run then. Without one: one and a half times the plan, 90 days at most.">
              <Input id="experiment-longest" type="number" min={1} max={EXPERIMENT_LIMITS.longestDaysMax} className="numeric w-28" value={draft.longestDays} disabled={running} onChange={(event) => set({ longestDays: event.target.value })} />
            </Field>
          </Question>
        </div>
      </div>

      <datalist id="experiment-events">
        {events.map((event) => (
          <option key={event} value={event} />
        ))}
      </datalist>

      {problems.length > 0 ? (
        <div className="rounded-md border border-destructive/40 px-3 py-2" data-testid="experiment-problems">
          {problems.map((problem) => (
            <Problem key={problem}>{problem}</Problem>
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

function Field({ label, htmlFor, hint, children }: { label: string; htmlFor: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={htmlFor} className="block">
        {label}
      </Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

type Funnels = { id: string; name: string }[];

function Metrics({ name, value, onChange, max, add, ...rest }: { name: string; databaseId: string; events: string[]; funnels: Funnels; value: MetricDraft[]; onChange: (value: MetricDraft[]) => void; max: number; add: string }) {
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
          <MetricFields {...rest} name={`${name} ${at + 1}`} value={one} onChange={(next) => onChange(value.map((other, i) => (i === at ? next : other)))} />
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

function MetricFields({ name, databaseId, events, funnels, value, onChange }: { name: string; databaseId: string; events: string[]; funnels: Funnels; value: MetricDraft; onChange: (value: MetricDraft) => void }) {
  const set = (patch: Partial<MetricDraft>) => onChange({ ...value, ...patch });
  const event = useQuery({ queryKey: ['analytics-event', databaseId, value.event], queryFn: () => api.getAnalyticsEvent(databaseId, value.event), enabled: value.kind === 'sum' && events.includes(value.event), retry: false });
  const params = (event.data?.params ?? []).filter((param) => param.types.includes('number')).map((param) => param.key);
  const id = name.replace(/\W+/g, '-');
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-[13px]">
          <span className="block font-medium">Measure</span>
          <select className={SELECT} aria-label={`Kind of ${name}`} value={value.kind} onChange={(event) => onChange(metric(event.target.value as Kind, { event: value.event }))}>
            {Object.entries(KINDS).map(([kind, label]) => (
              <option key={kind} value={kind}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {value.kind === 'funnel' ? (
          <label className="space-y-1 text-[13px]">
            <span className="block font-medium">Funnel</span>
            <select className={SELECT} aria-label={`Funnel of ${name}`} value={value.funnelId} onChange={(event) => set({ funnelId: event.target.value })}>
              <option value="">Choose a closed funnel</option>
              {funnels.map((funnel) => (
                <option key={funnel.id} value={funnel.id}>
                  {funnel.name}
                </option>
              ))}
            </select>
          </label>
        ) : value.kind === 'crashFree' ? null : (
          <label className="space-y-1 text-[13px]">
            <span className="block font-medium">Event</span>
            <Input className="h-9 w-56 font-mono" list="experiment-events" autoComplete="off" aria-label={`Event of ${name}`} value={value.event} onChange={(event) => set({ event: event.target.value })} />
          </label>
        )}
        {value.kind === 'sum' ? (
          <>
            <label className="space-y-1 text-[13px]">
              <span className="block font-medium">Number param</span>
              <Input className="h-9 w-36 font-mono" list={`params-${id}`} autoComplete="off" aria-label={`Param of ${name}`} value={value.param} onChange={(event) => set({ param: event.target.value })} />
              <datalist id={`params-${id}`}>
                {params.map((param) => (
                  <option key={param} value={param} />
                ))}
              </datalist>
            </label>
            <label className="space-y-1 text-[13px]">
              <span className="block font-medium">Cap for each (optional)</span>
              <Input type="number" min={0} step="any" className="numeric h-9 w-28" aria-label={`Cap of ${name}`} value={value.cap} onChange={(event) => set({ cap: event.target.value })} />
            </label>
          </>
        ) : null}
        {value.kind === 'returned' ? (
          <>
            {(['fromDay', 'toDay'] as const).map((field) => (
              <label key={field} className="space-y-1 text-[13px]">
                <span className="block font-medium">{field === 'fromDay' ? 'From day' : 'To day'}</span>
                <Input type="number" min={2} max={28} className="numeric h-9 w-20" aria-label={`${field === 'fromDay' ? 'From day' : 'To day'} of ${name}`} value={value[field]} onChange={(event) => set({ [field]: event.target.value })} />
              </label>
            ))}
          </>
        ) : null}
        {value.kind === 'crashFree' ? (
          <p className="pb-2 text-[13px] text-muted-foreground">Sessions without a crash. A person who never opens the application again reports none.</p>
        ) : (
          <label className="space-y-1 text-[13px]">
            <span className="block font-medium">Wished</span>
            <select className={SELECT} aria-label={`Wished direction of ${name}`} value={value.direction} onChange={(event) => set({ direction: event.target.value as 'up' | 'down' })}>
              <option value="up">More is better</option>
              <option value="down">Less is better</option>
            </select>
          </label>
        )}
      </div>
      {value.kind !== 'funnel' && value.kind !== 'crashFree' ? (
        <FilterList databaseId={databaseId} event={value.event || '*'} filters={value.filters} label={name} onChange={(filters) => set({ filters })} />
      ) : null}
    </div>
  );
}
