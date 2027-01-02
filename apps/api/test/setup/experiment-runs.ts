import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { experimentDefinitionSchema, metricKey, newId, type AnalyticsFunnelDefinition, type ExperimentMetric, type FrozenRun } from '@inlet/shared';
import { analyticsDatabases, analyticsEventNames, type AnalyticsDatabaseRow } from '../../src/db/schema.js';
import { analyticsExperimentDays, analyticsExperimentFigures, analyticsExperimentInterruptions, analyticsExperimentRuns, analyticsExperiments, type RunRow } from '../../src/db/schema-experiments.js';
import type { AppContext } from '../../src/context.js';
import type { EventStore } from '../../src/db/clickhouse.js';
import { ingestAnalyticsBatch } from '../../src/services/analytics-ingest.js';
import { runExperiments } from '../../src/services/experiments/pass.js';
import { asAdmin, createProject } from './api.js';
import type { Harness } from './harness.js';

/**
 * A run and its events, for the tests of the pass that counts (Experiments 6.2 to 6.5). Runs are written as the start of one writes them.
 * The clock is passed in and is years ahead: the received time of ingest never goes back, so a past one would be today's.
 */

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
let base = Date.UTC(2031, 0, 6);

export const SALT = 'abcdefgh12345678';
export const installation = (n: number) => `0192f5a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
export const session = (n: number) => `0192f5a0-5555-7000-8000-${String(n).padStart(12, '0')}`;
export const eventId = (n: number) => `0192f5a0-eeee-7000-8000-${String(n).padStart(12, '0')}`;
let events = 1_000_000;

/** The same event store, with something done before a statement, or told of one that failed. */
export function observed(store: EventStore, on: { before?: (sql: string, params: Record<string, unknown>) => unknown; failed?: (error: unknown) => void }): EventStore {
  const around = async <T>(sql: string, params: Record<string, unknown>, run: () => Promise<T>): Promise<T> => {
    await on.before?.(sql, params);
    return run().catch((error: unknown) => {
      on.failed?.(error);
      throw error;
    });
  };
  return Object.assign(Object.create(store) as EventStore, {
    query: (sql: string, params: Record<string, unknown> = {}, ...rest: [object?]) => around(sql, params, () => store.query(sql, params, ...rest)),
    command: (sql: string, params: Record<string, unknown> = {}, ...rest: [object?]) => around(sql, params, () => store.command(sql, params, ...rest)),
  });
}

export type Sent = { at: number; unit?: number; user?: string; name?: string; variant?: string; key?: string; id?: string; [field: string]: unknown };

export type Begin = {
  at?: number;
  unit?: 'installation' | 'user';
  variants?: FrozenRun['variants'];
  salt?: string | null;
  key?: string;
  activation?: string;
  window?: { value: number; unit: 'hour' | 'day' };
  metrics?: ExperimentMetric[];
  funnel?: AnalyticsFunnelDefinition;
  definition?: Record<string, unknown>;
  longest?: number;
  id?: number;
};

/** `databaseId`: of an analytics database that is there already. */
export async function world(h: Harness, timezone = 'UTC', databaseId?: string) {
  const start = (base += 210 * DAY);
  const projectId = databaseId ? '' : await createProject(h);
  const created = databaseId ? null : await asAdmin(h, 'POST', `/v1/projects/${projectId}/analytics-databases`, { name: 'App', timezone });
  if (created) expect(created.statusCode, created.body).toBe(201);
  const id = databaseId ?? (created!.json().id as string);
  const row = async (): Promise<AnalyticsDatabaseRow> => (await h.ctx.db.select().from(analyticsDatabases).where(eq(analyticsDatabases.id, id)))[0]!;
  const database = await row();

  /** Each event is received when it happened, or all of them at once. */
  const send = async (sent: Sent[], received?: number) => {
    const batches = received === undefined ? sent.map((one) => [one]) : Array.from({ length: Math.ceil(sent.length / 50) }, (_, n) => sent.slice(n * 50, (n + 1) * 50));
    for (const batch of batches) {
      const receivedMs = received ?? batch[0]!.at;
      const answer = await ingestAnalyticsBatch(h.ctx, {
        database: await row(), credentialId: 'crd_test', rateKey: 'test', sentAt: new Date(receivedMs).toISOString(), receivedMs, country: () => null,
        events: batch.map(({ at, unit, user, name = 'screen_viewed', variant, key = 'exp', id, ...rest }) => ({
          eventId: id ?? eventId((events += 1)), timestamp: new Date(at).toISOString(), name, platform: 'ios', app: { version: '1.0.0' }, sdk: { name: 'inlet-sdk', version: '0.6.0' },
          ...(unit === undefined ? {} : { installationId: installation(unit) }), ...(user === undefined ? {} : { userId: user }), ...(variant === undefined ? {} : { experiments: { [key]: variant } }), ...rest,
        })),
      });
      expect(answer.rejected).toEqual([]);
    }
  };

  const begin = async (options: Begin = {}): Promise<RunRow> => {
    const { at = start, unit = 'installation', variants = [{ key: 'a', weight: 5000 }, { key: 'b', weight: 5000 }], salt = null, key = 'exp', activation, window = { value: 7, unit: 'day' }, funnel, longest = 90 } = options;
    const metrics = options.metrics ?? [{ kind: 'did', event: 'bought', filters: [], direction: 'up' }];
    const definition = experimentDefinitionSchema.parse({
      name: 'Copy', source: { kind: 'app', key, variants }, control: variants[0]!.key, unit, window, ...(activation ? { activation: { event: activation } } : {}),
      primary: { ...metrics[0]!, smallest: 0.2 }, secondary: metrics.slice(1), ...options.definition,
    });
    const names = new Map((await h.ctx.db.select().from(analyticsEventNames).where(eq(analyticsEventNames.databaseKey, database.key))).map((one) => [one.name, Number(one.id)]));
    const reads = (metric: ExperimentMetric) => (metric.kind === 'funnel' ? funnel!.steps.map((step) => step.event) : metric.kind === 'crashFree' ? ['app_started', 'session_crashed'] : [metric.event]);
    const frozen: FrozenRun = {
      definition, key, unit, control: variants[0]!.key, variants, salt, activation: activation ? { name: activation, id: names.get(activation) ?? 0 } : null,
      metrics: metrics.map((metric, index) => ({
        key: metricKey(metric), role: index === 0 ? 'primary' : 'secondary', metric, ...(metric.kind === 'funnel' ? { funnel: funnel! } : {}),
        events: reads(metric).flatMap((name) => (names.has(name) ? [{ name, id: names.get(name)! }] : [])),
      })),
    };
    const experimentId = newId('analyticsExperiment');
    await h.ctx.db.insert(analyticsExperiments).values({ id: experimentId, analyticsDatabaseId: database.id, name: 'Copy', definition, state: 'running' });
    const [run] = await h.ctx.db
      .insert(analyticsExperimentRuns)
      .values({ ...(options.id ? { id: options.id } : {}), experimentId, analyticsDatabaseId: database.id, databaseKey: database.key, number: 1, experimentKey: key, frozen, startedAt: new Date(at), longestEndsAt: new Date(at + longest * DAY) })
      .returning();
    return run!;
  };

  const runOf = async (run: RunRow) => (await h.ctx.db.select().from(analyticsExperimentRuns).where(eq(analyticsExperimentRuns.id, run.id)))[0]!;
  const change = (run: RunRow, values: Partial<RunRow>) => h.ctx.db.update(analyticsExperimentRuns).set(values).where(eq(analyticsExperimentRuns.id, run.id));
  const figuresOf = (run: RunRow) => h.ctx.db.select().from(analyticsExperimentFigures).where(eq(analyticsExperimentFigures.runId, run.id)).orderBy(analyticsExperimentFigures.metric, analyticsExperimentFigures.variant, analyticsExperimentFigures.segment, analyticsExperimentFigures.value, analyticsExperimentFigures.day);
  /** Of a metric and a segment, over every day: `units`, `sum`, … by variant, or by variant and value. */
  const totals = async (run: RunRow, metric: ExperimentMetric = run.frozen.metrics[0]!.metric, segment = 'all') => {
    const out: Record<string, { units: number; sum: number; squares: number; rawSum: number; capped: number }> = {};
    for (const one of await figuresOf(run)) {
      if (one.metric !== metricKey(metric) || one.segment !== segment) continue;
      const key = segment === 'all' ? one.variant : `${one.variant} ${one.value}`;
      const sum = (out[key] ??= { units: 0, sum: 0, squares: 0, rawSum: 0, capped: 0 });
      sum.units += one.units;
      sum.sum += one.sum;
      sum.squares += one.squares;
      sum.rawSum += one.rawSum;
      sum.capped += one.capped;
    }
    return out;
  };
  const units = async (run: RunRow) => Object.fromEntries(Object.entries(await totals(run)).map(([variant, sum]) => [variant, sum.units]));
  /** How it stood on the last day written. */
  const standing = async (run: RunRow) => {
    const rows = await h.ctx.db.select().from(analyticsExperimentDays).where(eq(analyticsExperimentDays.runId, run.id));
    const last = rows.map((one) => one.day).sort().at(-1);
    return Object.fromEntries(rows.filter((one) => one.day === last).map(({ runId: _run, day: _day, probability: _probability, variant, ...counts }) => [variant, counts]));
  };
  const interruptions = (run: RunRow) => h.ctx.db.select().from(analyticsExperimentInterruptions).where(eq(analyticsExperimentInterruptions.runId, run.id));

  /** Who is enrolled, from the event store: the unit, its variant, and when after the start, in hours. */
  const enrolled = async (run: RunRow) => {
    const rows = await h.ctx.eventStore!.query<{ unit: string; variant: string; at: string; passes: number; fresh: number; platform: string; batch: string }>(
      `SELECT if(user_id = '', toString(installation_id), user_id) AS unit, min(assigned).3 AS variant, toUnixTimestamp64Milli(min(enrolled).1) AS at,
         min(enrolled).3 AS passes, min(enrolled).8 AS fresh, min(enrolled).5 AS platform, min(counted_in) AS batch
       FROM experiment_enrolments WHERE database_key = {key:UInt32} AND run = {run:UInt32} GROUP BY installation_id, user_id HAVING year(min(enrolled).1) < 2299 ORDER BY unit`,
      { key: database.key, run: run.id },
    );
    return rows.map((one) => ({ unit: one.unit.startsWith('0192f5a0') ? Number(one.unit.slice(-12)) : one.unit, variant: one.variant, hours: (Number(one.at) - run.startedAt.getTime()) / HOUR, passes: Number(one.passes) === 1, fresh: Number(one.fresh) === 1, platform: one.platform, batch: Number(one.batch) }));
  };
  const rows = async (run: RunRow) => Number((await h.ctx.eventStore!.query<{ n: string }>('SELECT count() AS n FROM experiment_enrolments WHERE run = {run:UInt32}', { run: run.id }))[0]!.n);
  /** One that says nothing went wrong, since a pass that fails only logs it. */
  const pass = async (at: number | (() => number), ctx: AppContext = h.ctx) => {
    const warned: unknown[] = [];
    const log = Object.assign(Object.create(ctx.log) as typeof ctx.log, { warn: (about: unknown) => warned.push(about) });
    const answer = await runExperiments({ ...ctx, log, eventStore: ctx.eventStore && observed(ctx.eventStore, { failed: (error) => warned.push(error) }) }, typeof at === 'number' ? () => at : at);
    expect(warned).toEqual([]);
    return answer;
  };
  /** One a day, so that none is missed: more than a day without is an interruption (EX-042). */
  const daily = async (from: number, to: number) => {
    let counted = 0;
    for (let at = from; at <= to; at += DAY) counted += (await pass(at)).counted;
    return counted;
  };

  return { start, projectId, database, send, begin, pass, daily, runOf, change, figuresOf, totals, units, standing, interruptions, enrolled, rows };
}
export type World = Awaited<ReturnType<typeof world>>;
