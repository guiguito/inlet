import { useQuery } from '@tanstack/react-query';
import type {
  EndReason,
  ExperimentActor,
  ExperimentDefinition,
  ExperimentDetail,
  ExperimentGroup,
  ExperimentMetric,
  ExperimentResults,
  ExperimentSummary,
  ExperimentWarning,
  PlanAnswer,
  UnmeasuredSplit,
} from '@inlet/shared';
import { api, ApiError, query, request } from '@/lib/api';

/** Experiments (Experiments PRD 7), as the API answers them. */

export type Plan = PlanAnswer & { sentence: string };
export type Given = { value: number; variance?: number; unitsPerDay: number };
export type Drafted = { configDatabaseId: string; revision: number };
export type Activity = { id: number; kind: string; run: number | null; actor: ExperimentActor; details: Record<string, unknown>; at: string };
export type ConfigExperiment = ExperimentSummary & { analyticsDatabaseId: string; analyticsDatabaseName: string };

const base = (databaseId: string) => `/v1/analytics-databases/${databaseId}/experiments`;
const one = (databaseId: string, id: string) => `${base(databaseId)}/${id}`;
const search = (params: Record<string, string | number | undefined>) => {
  const text = query(params);
  return text ? `?${text}` : '';
};

export const experimentsApi = {
  list: (databaseId: string, params: { query?: string; archived?: 'true'; event?: string; cursor?: string } = {}) =>
    request<{ experiments: ExperimentSummary[]; nextCursor: string | null; unmeasured: UnmeasuredSplit[] }>(`${base(databaseId)}${search({ ...params, limit: 200 })}`),
  get: (databaseId: string, id: string) => request<ExperimentDetail>(one(databaseId, id)),
  create: (databaseId: string, definition: ExperimentDefinition) => request<ExperimentDetail>(base(databaseId), { method: 'POST', body: definition }),
  update: (databaseId: string, id: string, body: { revision?: number; definition?: ExperimentDefinition; archived?: boolean }) => request<ExperimentDetail>(one(databaseId, id), { method: 'PATCH', body }),
  remove: (databaseId: string, id: string, confirm: string) => request<unknown>(`${one(databaseId, id)}${search({ confirm })}`, { method: 'DELETE' }),
  plan: (databaseId: string, definition: ExperimentDefinition, given: Given | undefined, signal?: AbortSignal) =>
    request<Plan>(`${base(databaseId)}/plan`, { method: 'POST', body: { definition, ...(given ? { given } : {}) }, ...(signal ? { signal } : {}) }),
  start: (databaseId: string, id: string, revision: number, given?: Given) => request<ExperimentDetail>(`${one(databaseId, id)}/start`, { method: 'POST', body: { revision, ...(given ? { given } : {}) } }),
  /** `run`: the one on the screen, here and in a decision. Another that was started since is refused. */
  end: (databaseId: string, id: string, run: number) => request<ExperimentDetail>(`${one(databaseId, id)}/end`, { method: 'POST', body: { run } }),
  decide: (databaseId: string, id: string, body: { run: number; decision: 'ship' | 'control' | 'none'; variant?: string; reason: string }) => request<ExperimentDetail>(`${one(databaseId, id)}/decide`, { method: 'POST', body }),
  ship: (databaseId: string, id: string) => request<Drafted>(`${one(databaseId, id)}/ship`, { method: 'POST' }),
  redraw: (databaseId: string, id: string, key: string) => request<Drafted>(`${one(databaseId, id)}/redraw`, { method: 'POST', body: { key } }),
  results: (databaseId: string, id: string, params: { run?: number; by?: ExperimentGroup } = {}) => request<ExperimentResults>(`${one(databaseId, id)}/results${search(params)}`),
  refresh: (databaseId: string, id: string) => request<{ asked: boolean; computedAt: string | null }>(`${one(databaseId, id)}/results/refresh`, { method: 'POST' }),
  activity: (databaseId: string, id: string, cursor?: string) => request<{ activity: Activity[]; nextCursor: string | null }>(`${one(databaseId, id)}/activity${search({ cursor })}`),
  exportHref: (databaseId: string, id: string | null, format: 'csv' | 'json') => `${id ? one(databaseId, id) : base(databaseId)}/export?format=${format}`,
  ofConfig: (configDatabaseId: string) => request<{ experiments: ConfigExperiment[]; ifUnpublished: ExperimentWarning[] }>(`/v1/config-databases/${configDatabaseId}/experiments`),
};

/** The address of one experiment: the one Slack links to. */
export const experimentPath = (databaseId: string, experiment: string, extra: Record<string, string> = {}) =>
  `/analytics-databases/${databaseId}?${new URLSearchParams({ tab: 'insights', panel: 'experiments', experiment, ...extra })}`;

export const unitWord = (unit: 'installation' | 'user') => (unit === 'user' ? 'people' : 'installations');

export const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/** Whole days since a run began, or that it lasted. */
export const daysRun = (run: { startedAt: string; endedAt: string | null }) => Math.max(0, Math.floor(((run.endedAt ? Date.parse(run.endedAt) : Date.now()) - Date.parse(run.startedAt)) / 86_400_000));

export function metricLabel(metric: ExperimentMetric, funnelName?: string): string {
  switch (metric.kind) {
    case 'did':
      return `Did ${metric.event}`;
    case 'funnel':
      return `Finished ${funnelName ?? 'a funnel'}`;
    case 'returned':
      return `Came back (${metric.event}, days ${metric.fromDay} to ${metric.toDay})`;
    case 'count':
      return `How many ${metric.event}`;
    case 'sum':
      return `Sum of ${metric.param} in ${metric.event}`;
    case 'crashFree':
      return 'Crash-free';
  }
}

const number = (value: number, digits = 2) => value.toLocaleString('en-US', { maximumFractionDigits: digits });
export const isShare = (metric: ExperimentMetric) => metric.kind !== 'count' && metric.kind !== 'sum';
export const valueText = (metric: ExperimentMetric, value: number) => (isShare(metric) ? `${number(value * 100)}%` : number(value));

/** A fraction as a percentage, with two decimals at most: 0.07 × 100 is 7.000000000000001. */
export const percentText = (fraction: number) => `${number(fraction * 100)}%`;
/** The variants with their shares: the weights of a test the application assigns need not add up to a hundred. */
export function sharesText(variants: { key: string; weight: number }[], control?: string): string {
  const total = variants.reduce((sum, { weight }) => sum + weight, 0);
  return variants.map(({ key, weight }) => `${key} ${percentText(weight / total)}${key === control ? ' (control)' : ''}`).join(', ');
}

const signed = (value: number) => `${value > 0 ? '+' : ''}${number(value)}`;
/** A difference and its range: "+1.2 points (−0.3 to +2.7)". A share differs in points. */
export function differenceText(metric: ExperimentMetric, range: { value: number; low: number; high: number }, relative = false): string {
  const scale = relative || isShare(metric) ? 100 : 1;
  const unit = relative ? '%' : isShare(metric) ? ' points' : '';
  return `${signed(range.value * scale)}${unit} (${signed(range.low * scale)} to ${signed(range.high * scale)})`;
}

const END: Record<EndReason, string> = {
  hand: 'Ended by hand',
  decided: 'Ended by the decision',
  longest: 'Ended at its longest duration',
  split_changed: 'Ended by a publication that changed the split',
  config_unpublished: 'Ended because the config was unpublished',
  config_deleted: 'Ended because the config database was deleted',
  event_deleted: 'Ended because an event it reads was deleted',
  event_blocked: 'Ended because an event it reads was blocked',
};
/** EX-041: an end by a publication names the version. */
export const endText = (run: { endReason: EndReason | null; endedByVersion: number | null }) =>
  run.endReason ? `${END[run.endReason]}${run.endedByVersion ? ` (version ${run.endedByVersion})` : ''}` : 'Ended';

// --- Who may read the split (EX-078) ----------------------------------------------------------------

/**
 * What the caller may do in the config database of a split, which another membership decides: nothing of it is offered that would be
 * refused. Undefined while it is asked; null for who may not read it, or where it is gone.
 */
export function useConfigRole(configDatabase: string | null, userId: string) {
  const members = useQuery({
    queryKey: ['members', 'configDatabase', configDatabase],
    queryFn: () => api.listDatabaseMembers(configDatabase!),
    enabled: configDatabase !== null,
    staleTime: 60_000,
  });
  const role = configDatabase === null || (members.error instanceof ApiError && [403, 404].includes(members.error.status)) ? null : members.data ? (members.data.find((member) => member.userId === userId)?.effectiveRole ?? null) : undefined;
  return { canRead: role === undefined ? undefined : role !== null, canWrite: role === 'creator' || role === 'admin' };
}
