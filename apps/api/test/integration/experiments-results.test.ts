import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { metricKey, type ExperimentMetric } from '@inlet/shared';
import { analyticsExperimentActivity, analyticsExperimentDays, analyticsExperimentFigures, analyticsExperimentInterruptions, analyticsExperimentRuns, analyticsExperiments, notificationDeliveries, type RunRow } from '../../src/db/schema.js';
import { judge } from '../../src/services/experiments/judge.js';
import { summariesOf } from '../../src/services/experiments/experiments.js';
import { runExperiments } from '../../src/services/experiments/pass.js';
import { DAY, HOUR, installation, world } from '../setup/experiment-runs.js';
import { CONDITION, experimentSetup, template, type ExperimentFixture, type Json } from '../setup/experiments.js';
import { createHarness, type Harness } from '../setup/harness.js';

/** What a run says from its figures, to whom, and once (Experiments 6.5 to 6.8, 9.2). */

const crashFree = { kind: 'crashFree', direction: 'up' };
const [C, V] = ['control', 'annual_first'];

describe('the results of an experiment', () => {
  let h: Harness;
  let fx: ExperimentFixture;
  let start: number;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fx = await experimentSetup(h);
    start = Date.UTC(2031, 2, 3);
    at(0);
  });

  const at = (day: number) => {
    h.ctx.now = () => start + day * DAY + HOUR;
  };
  const date = (day: number) => new Date(start + day * DAY).toISOString().slice(0, 10);
  const url = (one: Json, path = '') => `${fx.experiments}/${one.id}${path}`;
  const results = (one: Json, query = ''): Promise<Json> => fx.call('GET', url(one, `/results${query}`));
  const runOf = async (one: Json) => (await fx.runs(one)).at(-1)!;
  const keyOf = (run: RunRow, role: string, at = 0) => run.frozen.metrics.filter((metric) => metric.role === role)[at]!.key;

  type Of = { metric?: string; segment?: 'all' | 'platform' | 'appVersion' | 'country' | 'enrolledOn' | 'installs'; value?: string; day?: number; squares?: [number, number]; raw?: number; capped?: number; variants?: string[] };
  /** Units and how many of them did it, for each variant. */
  const figures = (run: RunRow, groups: [units: number, sum: number][], { metric = keyOf(run, 'primary'), segment = 'all', value = '', day = 20, squares, raw, capped = 0, variants = [C, V] }: Of = {}) =>
    h.ctx.db.insert(analyticsExperimentFigures).values(groups.map(([units, sum], n) => ({ runId: run.id, metric, variant: variants[n]!, segment, value, day: date(day), units, sum, squares: squares?.[n] ?? sum, rawSum: raw ?? sum, capped })));
  const stands = (run: RunRow, enrolled: number[], { day = 20, variants = [C, V], ...more }: { day?: number; variants?: string[]; waiting?: number; leftOut?: number; otherVariant?: number; knownBefore?: number } = {}) =>
    h.ctx.db.insert(analyticsExperimentDays).values(enrolled.map((n, v) => ({ runId: run.id, variant: variants[v]!, day: date(day), enrolled: n, ...more })));
  const judged = (run: RunRow, day = 20) => h.ctx.db.transaction((tx) => judge(tx, run, start + day * DAY + HOUR));
  const told = async (one: Json) => (await h.ctx.db.select().from(analyticsExperimentActivity).where(eq(analyticsExperimentActivity.experimentId, one.id)).orderBy(analyticsExperimentActivity.id)).filter(({ kind }) => ['verdict', 'untrusted', 'guardrail_harmed'].includes(kind)).map(({ kind, details }) => ({ kind, ...details }));
  const sent = async () => (await h.ctx.db.select().from(notificationDeliveries).orderBy(notificationDeliveries.id)).map(({ kind }) => kind);
  const slack = (kinds?: Json) => fx.call('PATCH', `${fx.base}/slack-notifications`, { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T0/B0/abc', ...(kinds ? { analyticsKinds: kinds } : {}) });
  const set = (run: RunRow, values: Partial<RunRow>) => h.ctx.db.update(analyticsExperimentRuns).set(values).where(eq(analyticsExperimentRuns.id, run.id));
  const better: [number, number][] = [[4000, 200], [4000, 320]];
  const three = { source: { kind: 'app', key: 'checkout', variants: ['a', 'b', 'c'].map((key) => ({ key, weight: 1 })) }, control: 'a' };

  it('answers the sentence first, then the reasons for doubt, then the figures', async () => {
    const one = await fx.running({ guardrails: [crashFree], secondary: [{ kind: 'sum', event: 'purchase_completed', param: 'amount', cap: 200, direction: 'up' }] });
    const run = await runOf(one);
    await set(run, { plannedUnits: 7600, readAt: new Date(start + 20 * DAY) });
    await figures(run, better);
    await figures(run, [[3900, 3880], [3900, 3875]], { metric: keyOf(run, 'guardrail') });
    await figures(run, [[4000, 4000], [4000, 4100]], { metric: keyOf(run, 'secondary'), squares: [90_000, 90_000], raw: 8000, capped: 3 });
    await stands(run, [5000, 5050], { waiting: 1000, otherVariant: 80, knownBefore: 900 });
    await h.ctx.db.insert(analyticsExperimentInterruptions).values({ runId: run.id, reason: 'store_away', fromAt: new Date(start + 4 * DAY), toAt: new Date(start + 6 * DAY) });
    at(20);
    const answer = await results(one);
    expect(Object.keys(answer).slice(0, 3)).toEqual(['sentence', 'cautions', 'verdicts']);
    expect(answer.sentence).toMatch(/^Better\. With `annual_first`, between \d+% and \d+% more installations did `subscription_started` than with `control`\.$/);
    expect(answer.verdicts).toEqual([{ variant: V, verdict: 'better', sentence: answer.sentence, cautions: [] }]);
    expect(answer.cautions).toEqual([
      'The event store was away from March 7 to March 9. Whoever was being followed then counts two days after.',
      expect.stringMatching(/^1\.6% of installations were seen with another variant too\./),
      expect.stringMatching(/^18% of installations had their variant before this run began/),
    ]);
    expect(answer.variants).toEqual([
      { key: C, weight: 5000, enrolled: 5000, expected: 5025, matured: 4000, waiting: 1000, planned: 3800, leftOut: 0, otherVariant: 80, knownBefore: 900 },
      { key: V, weight: 5000, enrolled: 5050, expected: 5025, matured: 4000, waiting: 1000, planned: 3800, leftOut: 0, otherVariant: 80, knownBefore: 900 },
    ]);
    const [primary, guardrail, secondary] = answer.metrics;
    expect(primary).toMatchObject({ role: 'primary', confidence: 0.95, variants: [{ variant: C, units: 4000, value: 0.05, difference: null, relative: null }, { variant: V, units: 4000, value: 0.08, difference: { value: expect.closeTo(0.03, 9) }, relative: { value: expect.closeTo(0.6, 9) } }] });
    expect(primary.variants[1].difference.low).toBeGreaterThan(0);
    expect(guardrail.variants[1]).toMatchObject({ harmed: false });
    // EX-056: a range, and nothing that judges.
    expect(secondary.variants[1]).toMatchObject({ units: 4000, value: 1.025, difference: { low: expect.any(Number), high: expect.any(Number) }, capped: 3, uncapped: 2 });
    expect(JSON.stringify(secondary)).not.toMatch(/harmed|verdict/);
    expect(answer).toMatchObject({ run: { number: 1, plannedUnits: 7600 }, computedAt: new Date(start + 20 * DAY).toISOString(), groups: null });
    // The lists, the page and the config say the same.
    for (const said of [(await fx.call('GET', fx.experiments)).experiments[0], await fx.read(one), (await fx.call('GET', `${fx.config}/experiments`)).experiments[0]]) expect(said).toMatchObject({ id: one.id, cleanUp: false, verdicts: answer.verdicts });
  });

  it('says when to come back, and that it cannot be told once everybody was followed', async () => {
    const one = await fx.running();
    const run = await runOf(one);
    await set(run, { plannedUnits: 7600 });
    // 400 a day: 19 days for 7,600, and nine to follow the last.
    for (let day = 0; day < 12; day += 1) await stands(run, [200 * (day + 1), 200 * (day + 1)], { day, waiting: 1 });
    await figures(run, [[960, 48], [960, 55]], { day: 12 });
    at(12);
    expect((await results(one)).sentence).toBe('Too early to tell. 960 of 3,800 installations with `annual_first` have been followed for 7 days. Come back in 16 days.');
    await fx.end(one);
    at(14);
    expect((await results(one)).sentence).toContain('Come back in 7 days.');
    // After a publication that cut it off nobody more is waited for, but the last late events.
    await set(run, { cutoffAt: new Date(start + 13 * DAY) });
    expect((await results(one)).sentence).toContain('Come back in 1 day.');
    await set(run, { finishedAt: new Date(start + 21 * DAY) });
    at(22);
    expect((await results(one)).verdicts[0]).toMatchObject({ verdict: 'couldNotTell', sentence: 'Could not tell. Nobody is followed any more, and the range still holds zero.' });
  });

  it('shows nobody waiting once the deletion of its event has finished a run: they are left out', async () => {
    const one = await fx.running();
    const run = await runOf(one);
    await stands(run, [500, 510], { waiting: 100, leftOut: 7 });
    await figures(run, [[400, 20], [410, 22]]);
    await fx.call('DELETE', `${fx.base}/events/subscription_started?confirm=subscription_started`);
    const answer = await results(one);
    expect(answer.variants).toMatchObject([{ waiting: 0, leftOut: 107 }, { waiting: 0, leftOut: 107 }]);
    expect(answer.cautions.join()).toContain('214 installations are left out');
  });

  it('announces no verdict of a run that is decided, and keeps it', async () => {
    await slack();
    const one = await fx.running();
    const run = await runOf(one);
    await fx.decide(one, { decision: 'none' });
    await figures(run, better);
    await judged(run);
    expect(await told(one)).toMatchObject([{ kind: 'verdict', verdict: 'better' }]);
    expect(await sent()).toEqual([]);
  });

  it('reads a list while one of its experiments is started again, or deleted', async () => {
    const one = await fx.running();
    await fx.decide(one, { decision: 'control' });
    const two = await fx.create({ name: 'Gone' });
    const rows = [await fx.row(one), { ...(await fx.row(two)), state: 'decided' as const }];
    await fx.start(one);
    await fx.call('DELETE', `${url(two)}?confirm=Gone`);
    at(40);
    expect(await summariesOf(h.ctx, rows)).toMatchObject([{ id: one.id, cleanUp: false }, { id: two.id, run: null, cleanUp: false }]);
  });

  it('gives counts alone below the minimums, on every route', async () => {
    const one = await fx.running({ guardrails: [crashFree] });
    const run = await runOf(one);
    await figures(run, [[99, 1], [4000, 400]]);
    await figures(run, [[99, 1], [4000, 400]], { segment: 'platform', value: 'ios' });
    await figures(run, [[99, 1], [4000, 400]], { segment: 'enrolledOn', value: date(3) });
    // Of a share, fewer than ten that did not.
    await figures(run, [[2000, 1996], [2000, 1995]], { metric: keyOf(run, 'guardrail') });
    at(20);
    const counts = { value: null, difference: null, relative: null };
    const answer = await results(one, '?by=platform');
    expect(answer.metrics.map((metric: Json) => metric.variants)).toEqual([
      [{ variant: C, units: 99, ...counts }, { variant: V, units: 4000, ...counts }],
      [{ variant: C, units: 2000, ...counts }, { variant: V, units: 2000, ...counts }],
    ]);
    // "No harm seen" is said of a range.
    expect(JSON.stringify(answer)).not.toContain('harmed');
    expect(answer.sentence).toMatch(/^No verdict yet\. /);
    expect(answer.chart.days[0].variants[1]).toEqual({ variant: V, units: 4000, difference: null, relative: null });
    expect([answer.chart.enrolledOn[0].variants, answer.groups.values[0].metrics[0].variants]).toEqual(Array(2).fill([{ variant: C, units: 99, value: null }, { variant: V, units: 4000, value: null }]));
    for (const body of [await fx.read(one), await fx.call('GET', fx.experiments), await fx.call('GET', `${fx.config}/experiments`), await fx.call('GET', url(one, '/export')), await fx.call('GET', `${fx.experiments}/export`)]) expect(JSON.stringify(body)).not.toMatch(/"(low|high)"|"verdict":"/);
    await judged(run);
    expect(await told(one)).toEqual([]);
    // The hundredth, and there is a range.
    await figures(run, [[1, 0]], { day: 21 });
    expect((await results(one)).metrics[0].variants[1].difference).not.toBeNull();
  });

  it('puts "Do not read this result" in the place of the verdict for 4,890 and 4,120, and not for 5,020 and 4,980; once a day', async () => {
    const one = await fx.running({ guardrails: [crashFree] });
    const run = await runOf(one);
    await figures(run, better);
    await figures(run, [[4000, 3990], [4000, 3600]], { metric: keyOf(run, 'guardrail') });
    await stands(run, [5020, 4980], { day: 19 });
    await judged(run, 19);
    at(19);
    expect((await results(one)).verdicts[0].verdict).toBe('better');
    // The first pass of the day makes the check, and what comes after it waits for the next day.
    const of = (day: number) => and(eq(analyticsExperimentDays.runId, run.id), eq(analyticsExperimentDays.day, date(day)), eq(analyticsExperimentDays.variant, V));
    const probability = async (day: number) => (await h.ctx.db.select().from(analyticsExperimentDays).where(of(day)))[0]!.probability;
    const first = await probability(19);
    expect(first).toBeCloseTo(0.689, 3);
    await h.ctx.db.update(analyticsExperimentDays).set({ enrolled: 4000 }).where(of(19));
    await judged(run, 19);
    expect(await probability(19)).toBe(first);
    await stands(run, [4890, 4120]);
    at(20);
    expect((await results(one)).balance).toEqual({ day: date(19), probability: first });
    await judged(run);
    const answer = await results(one);
    expect(answer.sentence).toBe('Do not read this result. `annual_first` received 4,120 installations and `control` 4,890, and equal shares were expected.');
    expect(answer.verdicts).toMatchObject([{ verdict: 'untrusted' }]);
    expect(answer.balance).toEqual({ day: date(20), probability: expect.any(Number) });
    expect(answer.balance.probability).toBeLessThan(0.001);
    expect(answer.variants.map((variant: Json) => variant.expected)).toEqual([4505, 4505]);
    expect(answer.metrics[0].variants[1].value).toBe(0.08);
    expect((await fx.read(one)).verdicts[0].verdict).toBe('untrusted');
    // Nothing is said of a guardrail in data that is not to be read.
    expect((await told(one)).filter(({ kind }) => kind === 'untrusted')).toEqual([{ kind: 'untrusted', day: date(20) }]);
  });

  it('finds the causes it can: crash-free that differs, a variant absent from a platform or a version, an activation only one variant has', async () => {
    const one = await fx.running({ guardrails: [crashFree], activation: { event: 'paywall_viewed' } });
    const run = await runOf(one);
    await stands(run, [4890, 4120]);
    await judged(run);
    at(20);
    expect((await results(one)).cautions).toEqual([expect.stringMatching(/^Inlet found no cause by itself\. The usual ones: .*activation event/)]);
    await figures(run, [[4000, 3960], [3000, 2730]], { metric: keyOf(run, 'guardrail') });
    await figures(run, [[900, 9], [900, 9]], { segment: 'platform', value: 'ios' });
    await figures(run, [[40, 9]], { segment: 'platform', value: 'android' });
    await figures(run, [[9, 9]], { segment: 'platform', value: 'web' });
    await figures(run, [[30, 9]], { segment: 'appVersion', value: '2.1.0', variants: [V] });
    await figures(run, [[500, 9]], { segment: 'country', value: 'FR' });
    await h.ctx.db.update(analyticsExperimentDays).set({ enrolled: 12 }).where(and(eq(analyticsExperimentDays.runId, run.id), eq(analyticsExperimentDays.variant, V)));
    expect((await results(one)).cautions).toEqual([
      'Almost nobody with `annual_first` did `paywall_viewed`, which enrols. It has to happen as often in every variant.',
      '91% of those with `annual_first` had no crash, and 99% of those with `control`. Who crashes early may never be counted.',
      'Nobody in version 2.1.0 has `control`.',
      'Nobody on android has `annual_first`.',
      expect.stringMatching(/^Other usual causes: /),
    ]);
  });

  it('finds that setExperiment is called late, from the events of a day', async () => {
    const w = await world(h, 'UTC', fx.adb);
    start = w.start;
    at(0);
    const one = await fx.running({ source: fx.app('exp').source, control: 'a' });
    const run = await runOf(one);
    const t = start + DAY + HOUR;
    await w.send([1, 2, 3, 4, 5].flatMap((unit) => [{ at: t, unit, name: 'app_started' }, { at: t + (unit < 3 ? 60_000 : 1000), unit, variant: unit % 2 ? 'a' : 'b', key: 'exp' }]).toSorted((x, y) => x.at - y.at));
    await w.pass(start + DAY + 2 * HOUR);
    await h.ctx.db.update(analyticsExperimentDays).set({ enrolled: 500, probability: 1e-9 }).where(eq(analyticsExperimentDays.runId, run.id));
    at(2);
    const answer = await results(one);
    expect(answer.cautions[0]).toMatch(/^40% of installations had sent events before they carried the experiment\. Call `setExperiment`/);
    for (const unit of [1, 2, 3, 4, 5]) expect(JSON.stringify(answer)).not.toContain(installation(unit));
    // Away, one cause less is looked for, and the version is not on the chart.
    expect(answer.chart.marks).toEqual([{ kind: 'appVersion', day: date(1), version: '1.0.0' }]);
    const store = h.ctx.eventStore;
    h.ctx.eventStore = null;
    try {
      const away = await results(one);
      expect(away).toMatchObject({ sentence: answer.sentence, computedAt: answer.computedAt, chart: { marks: [] } });
      expect(away.cautions).toHaveLength(answer.cautions.length - 1);
    } finally {
      h.ctx.eventStore = store;
    }
  });

  it('asks the event store for all it adds at the same time, and waits 200 ms for it in all', async () => {
    const one = await fx.running({ source: fx.app('exp').source, control: 'a' });
    const run = await runOf(one);
    await h.ctx.db.insert(analyticsExperimentDays).values(['a', 'b'].map((variant, n) => ({ runId: run.id, variant, day: date(1), enrolled: n ? 100 : 500, probability: 1e-9 })));
    at(2);
    const store = h.ctx.eventStore!;
    const asked: number[] = [];
    const query = (_sql: string, _params: unknown, _settings: unknown, signal: AbortSignal) => {
      asked.push(performance.now());
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)));
    };
    h.ctx.eventStore = Object.assign(Object.create(store) as typeof store, { query });
    try {
      const began = performance.now();
      const answer = await results(one);
      const over = performance.now() - asked[0]!;
      expect(answer.sentence).toMatch(/^Do not read this result\./);
      expect(answer.chart.marks).toEqual([]);
      expect(asked).toHaveLength(2);
      expect(asked[1]! - asked[0]!).toBeLessThan(100);
      expect(over).toBeLessThan(400);
      expect(performance.now() - began).toBeGreaterThan(150);
    } finally {
      h.ctx.eventStore = store;
    }
  });

  it('divides the 5% by the variants beside control for the primary metric and the guardrails, and not for the others', async () => {
    const one = await fx.running({ ...three, guardrails: [crashFree], secondary: [{ kind: 'did', event: 'project_created', direction: 'up' }] });
    const run = await runOf(one);
    const variants = ['a', 'b', 'c'];
    // 10% and 12.25%: a difference with the whole 5%, from 0.11 points up, and none with half of it, from 0.06 points below zero.
    const groups: [number, number][] = [[4000, 400], [4000, 490], [4000, 300]];
    for (const role of ['primary', 'guardrail', 'secondary']) await figures(run, groups, { metric: keyOf(run, role), variants });
    await stands(run, [4000, 4000, 4000], { variants });
    at(20);
    const answer = await results(one);
    const [primary, guardrail, secondary] = answer.metrics;
    expect([primary.confidence, guardrail.confidence, secondary.confidence]).toEqual([0.975, 0.975, 0.95]);
    expect(guardrail.variants[1].difference).toEqual(primary.variants[1].difference);
    expect(secondary.variants[1].difference.low).toBeCloseTo(0.0011, 4);
    expect(primary.variants[1].difference.low).toBeCloseTo(-0.0006, 4);
    expect(answer.verdicts.map((one: Json) => [one.variant, one.verdict])).toEqual([['b', 'tooEarly'], ['c', 'worse']]);
    expect(answer.sentence).toBe(answer.verdicts.map((one: Json) => `\`${one.variant}\`: ${one.sentence}`).join(' '));
    expect(answer.verdicts[1].sentence).toMatch(/^Worse, but it harms crash-free use\./);
    await judged(run);
    await judged(run);
    const all = await told(one);
    expect(all.filter(({ kind }) => kind === 'guardrail_harmed')).toMatchObject([{ variant: 'c' }]);
  });

  it('gives a group no value of a variant below the minimums, beside two that are past them', async () => {
    const one = await fx.running({ ...three, secondary: [{ kind: 'did', event: 'project_created', direction: 'up' }] });
    const run = await runOf(one);
    const variants = ['a', 'b', 'c'];
    for (const segment of ['all', 'platform', 'enrolledOn'] as const) {
      const value = { all: '', platform: 'ios', enrolledOn: date(3) }[segment];
      await figures(run, [[4000, 400], [4000, 400], [99, 20]], { variants, segment, value });
      await figures(run, [[4000, 400], [99, 20], [4000, 400]], { variants, segment, value, metric: keyOf(run, 'secondary') });
    }
    at(20);
    const { metrics, groups, chart } = await results(one, '?by=platform');
    const values = (all: Json[]) => all.map(({ value }) => value);
    const [primary, secondary] = [[0.1, 0.1, null], [0.1, null, 0.1]];
    expect(metrics.map((metric: Json) => values(metric.variants))).toEqual([primary, secondary]);
    expect(groups.values[0].metrics.map((metric: Json) => values(metric.variants))).toEqual([primary, secondary]);
    expect(values(chart.enrolledOn[0].variants)).toEqual(primary);
  });

  it('reads by group without a verdict or a range, the ten largest and the others together', async () => {
    const one = await fx.running();
    const run = await runOf(one);
    await figures(run, better);
    for (let n = 1; n <= 12; n += 1) await figures(run, [[100 * n, n], [100 * n, 2 * n]], { segment: 'country', value: `C${n}` });
    await figures(run, [[50, 5], [50, 5]], { segment: 'country', value: '*' });
    await figures(run, [[50, 5], [0, 0]], { segment: 'installs', value: 'new' });
    at(20);
    const { groups, verdicts } = await results(one, '?by=country');
    expect(groups).toMatchObject({ by: 'country', note: 'Differences between groups are often chance.' });
    expect(groups.values.map(({ value }: Json) => value)).toEqual(['C12', 'C11', 'C10', 'C9', 'C8', 'C7', 'C6', 'C5', 'C4', 'C3', '*']);
    expect(groups.values[0].metrics).toEqual([{ key: keyOf(run, 'primary'), variants: [{ variant: C, units: 1200, value: 0.01 }, { variant: V, units: 1200, value: 0.02 }] }]);
    expect(groups.values[10].metrics[0].variants).toEqual([{ variant: C, units: 350, value: 8 / 350 }, { variant: V, units: 350, value: expect.closeTo(11 / 350, 12) }]);
    expect(verdicts).toHaveLength(1);
    expect((await results(one, '?by=installs')).groups.values[0].metrics[0].variants[1]).toEqual({ variant: V, units: 0, value: null });
    expect(await fx.refused('GET', url(one, '/results?by=locale'))).toMatchObject({ status: 400 });
  });

  it('has the chart by day as it was known, with the publications, the interruptions and the day of the planned size', async () => {
    const one = await fx.running();
    const run = await runOf(one);
    await set(run, { plannedUnits: 4000 });
    await figures(run, [[1000, 50], [1000, 80]], { day: 9 });
    await figures(run, [[1500, 75], [900, 72]], { day: 10 });
    const early = (await results(one)).chart.days;
    await figures(run, [[1500, 300], [1500, 90]], { day: 11 });
    await figures(run, [[500, 50], [500, 20]], { segment: 'enrolledOn', value: date(1), day: 10 });
    await figures(run, [[500, 50], [500, 30]], { segment: 'enrolledOn', value: date(1), day: 11 });
    await figures(run, [[500, 50], [500, 30]], { segment: 'enrolledOn', value: date(0), day: 9 });
    const { chart, metrics } = await results(one);
    expect(chart.days.map(({ day }: Json) => day)).toEqual([9, 10, 11].map(date));
    // What was known is what is shown, whatever came after.
    expect(chart.days.slice(0, 2)).toEqual(early);
    expect(chart.days[2].variants[1]).toEqual({ variant: V, units: 3400, difference: metrics[0].variants[1].difference, relative: metrics[0].variants[1].relative });
    expect(chart.enrolledOn).toEqual([{ day: date(0), variants: [{ variant: C, units: 500, value: 0.1 }, { variant: V, units: 500, value: 0.06 }] }, { day: date(1), variants: [{ variant: C, units: 1000, value: 0.1 }, { variant: V, units: 1000, value: 0.05 }] }]);
    expect(chart.marks).toEqual([{ kind: 'planned', day: date(11) }]);
    // One that changes a value marks it, and one that draws anew ends it.
    await fx.publish(template({}, { conditional: [{ condition: CONDITION, variant: V, value: 'Three months free' }] }));
    await fx.publish(template({ variants: [{ key: C, weight: 6000 }, { key: V, weight: 4000 }] }));
    const after = await results(one);
    expect(after.chart.marks.filter(({ kind }: Json) => kind === 'publication')).toMatchObject([{ version: 2, effect: 'values' }, { version: 3, effect: 'ends' }]);
    expect(after.cautions).toEqual([expect.stringMatching(/^What a variant gives was changed during this run/)]);
  });

  it('announces a verdict once a run, a failed balance once, each harmed guardrail once, and nothing that is switched off', async () => {
    await slack();
    const one = await fx.running({ guardrails: [crashFree, { kind: 'did', event: 'paywall_viewed', direction: 'up' }] });
    const run = await runOf(one);
    await figures(run, better);
    await figures(run, [[4000, 3990], [4000, 3600]], { metric: keyOf(run, 'guardrail') });
    await stands(run, [4000, 4000]);
    // Two at once: the run is held by the first, and the second finds what it said.
    await Promise.all([judged(run), judged(run)]);
    await judged(run);
    const verdict = { kind: 'verdict', variant: V, verdict: 'better', day: date(20) };
    const harmed = { kind: 'guardrail_harmed', metric: keyOf(run, 'guardrail'), variant: V, day: date(20) };
    expect(await told(one)).toEqual([verdict, harmed]);
    expect(await sent()).toEqual(['experiment_verdict', 'experiment_guardrail']);
    at(20);
    expect((await results(one)).sentence).toMatch(/^Better, and it harms crash-free use\. /);

    // Another verdict is kept, and announced no more; what it said before is not taken back without a word.
    await figures(run, [[6000, 600], [6000, 200]], { day: 21 });
    await figures(run, [[6000, 3000], [6000, 2000]], { day: 21, metric: keyOf(run, 'guardrail', 1) });
    await judged(run, 21);
    expect(await told(one)).toEqual([verdict, harmed, { ...verdict, verdict: 'worse', day: date(21), again: true }, { ...harmed, metric: keyOf(run, 'guardrail', 1), day: date(21) }]);
    expect((await results(one)).verdicts[0].cautions).toEqual(['It said Better on March 23.']);
    for (const day of [22, 23]) {
      await stands(run, [4890, 4120], { day });
      await judged(run, day);
    }
    expect(await sent()).toEqual(['experiment_verdict', 'experiment_guardrail', 'experiment_guardrail', 'experiment_untrusted']);

    await slack({ experiment_verdict: false });
    await fx.end(one);
    await fx.start(one);
    const second = await runOf(one);
    await figures(second, better);
    await judged(second);
    expect((await told(one)).at(-1)).toEqual(verdict);
    expect(await sent()).toHaveLength(4);
  });

  it('announces what a run could not tell when the pass finishes it, and waits for nobody who changes the experiment', async () => {
    const w = await world(h, 'UTC', fx.adb);
    await slack();
    const run = await w.begin();
    await w.change(run, { endedAt: new Date(w.start + DAY) });
    await figures(run, [[4000, 200], [4000, 230]], { variants: ['a', 'b'] });
    // One a day: more than a day without is an interruption, and the end waits for what comes after it.
    await w.daily(w.start + 0.9 * DAY, w.start + 2.9 * DAY);
    expect(await sent()).toEqual([]);
    const held = await h.handle.pool.connect();
    try {
      await held.query('begin');
      await held.query('select 1 from analytics_experiments where id = $1 for update', [run.experimentId]);
      // Nothing is waited for, nor lost: the pass writes nothing.
      await runExperiments(h.ctx, () => w.start + 3 * DAY + 3 * HOUR);
      expect((await w.runOf(run)).finishedAt).toBeNull();
    } finally {
      await held.query('rollback');
      held.release();
    }
    // And the next one, a minute later, does it.
    await w.pass(w.start + 3 * DAY + 3 * HOUR + 60_000);
    expect((await w.runOf(run)).finishedAt).not.toBeNull();
    expect(await told({ id: run.experimentId })).toMatchObject([{ kind: 'verdict', verdict: 'couldNotTell' }]);
    expect(await sent()).toEqual(['experiment_verdict']);
  });

  it('announces, once, the last verdict of a run that the deletion of an event finishes', async () => {
    await slack();
    const remove = (name: string) => fx.call('DELETE', `${fx.base}/events/${name}?confirm=${name}`);
    const verdicts = async (one: Json) => (await told(one)).map(({ kind, verdict }: Json) => [kind, verdict]);
    // One that runs, whose activation goes, and one that had ended and still followed some.
    const one = await fx.running({ activation: { event: 'paywall_viewed' } });
    const two = await fx.call('POST', fx.experiments, fx.app('checkout', { primary: { kind: 'did', event: 'project_created', direction: 'up', smallest: 0.4 } }), 201);
    await fx.start(two);
    await fx.end(two);
    await figures(await runOf(one), better);
    await figures(await runOf(two), [[4000, 200], [4000, 240]], { variants: ['a', 'b'] });
    await remove('paywall_viewed');
    expect((await runOf(one)).finishedAt).not.toBeNull();
    expect(await verdicts(one)).toEqual([['verdict', 'better']]);
    await remove('project_created');
    expect((await runOf(two)).finishedAt).not.toBeNull();
    expect(await verdicts(two)).toEqual([['verdict', 'couldNotTell']]);
    expect(await sent()).toEqual(['experiment_verdict', 'experiment_verdict']);
    // Neither another deletion nor a pass says it again.
    await remove('subscription_started');
    await runExperiments(h.ctx, h.ctx.now);
    expect([await verdicts(one), await verdicts(two)]).toEqual([[['verdict', 'better']], [['verdict', 'couldNotTell']]]);
    expect(await sent()).toHaveLength(2);
  });

  it('keeps what was decided with the verdict, the figures and the range of that moment, and marks what goes against it', async () => {
    const one = await fx.running();
    const run = await runOf(one);
    await figures(run, [[1000, 50], [1000, 55]]);
    at(20);
    const before = await results(one);
    const decided = await fx.decide(one, { decision: 'ship', variant: V, reason: 'We like it.' });
    expect(decided.run.decision).toMatchObject({ verdicts: before.verdicts, mark: 'Decided while it was too early to tell.' });
    await figures(run, [[6000, 200], [6000, 900]], { day: 21 });
    const after = await fx.read(one);
    expect(after.verdicts[0].verdict).toBe('better');
    expect(after.run.decision).toEqual(decided.run.decision);
    const kept = { metrics: before.metrics, variants: before.variants, balance: null };
    expect(after.runs[0].decisionFigures).toEqual(kept);
    expect(kept.metrics[0].variants[1].difference.low).toBeLessThan(0);
    // In the exports too, beside the figures that moved since.
    expect((await fx.call('GET', url(one, '/export?format=json'))).runs[0]).toMatchObject({ decisionFigures: kept, metrics: [{ variants: [{}, { units: 7000 }] }] });
    expect((await fx.call('GET', `${fx.experiments}/export?format=json`)).experiments[0].run.decisionFigures).toEqual(kept);
    const csv = (await fx.as(fx.secret)('GET', url(one, '/export?format=csv'))).body.trim().split('\r\n');
    expect(csv[0]!.endsWith(',unitsAtDecision,valueAtDecision,differenceAtDecision,differenceLowAtDecision,differenceHighAtDecision,relativeAtDecision,relativeLowAtDecision,relativeHighAtDecision')).toBe(true);
    const { value, low, high } = before.metrics[0].variants[1].difference;
    const ofVariant = csv.filter((line) => line.includes(`,${V},${date(20)},`) || line.includes(`,${V},${date(21)},`));
    expect(ofVariant).toHaveLength(2);
    for (const line of ofVariant) expect(line.endsWith(`,1000,0.055,${value},${low},${high},,,`)).toBe(true);
    expect((await fx.as(fx.secret)('GET', `${fx.experiments}/export?format=csv`)).body).toContain('""units"":1000');
    expect((await fx.start(one)).runs.map(({ decisionFigures }: Json) => decisionFigures)).toEqual([null, kept]);
    await figures(await runOf(one), better);
    expect((await fx.decide(one, { decision: 'control' })).run.decision.mark).toBe('Decided against the verdict.');
    expect((await results(one, '?run=1')).run).toMatchObject({ number: 1, decision: decided.run.decision });
    expect(await fx.refused('GET', url(one, '/results?run=3'))).toMatchObject({ status: 404, code: 'experiment_not_found' });
    expect(await fx.refused('GET', url(await fx.create({ name: 'Draft' }), '/results'))).toMatchObject({ status: 409, code: 'experiment_state_conflict' });
  });

  it('exports no unit, and neutralises a formula in a CSV', async () => {
    const w = await world(h, 'UTC', fx.adb);
    start = w.start;
    at(0);
    const one = await fx.running({ name: '=cmd()', hypothesis: '+1', source: fx.app('exp').source, control: 'a' });
    await w.send([{ at: start + HOUR, unit: 7, variant: 'a', key: 'exp' }, { at: start + HOUR, unit: 8, variant: 'b', key: 'exp' }]);
    await w.daily(start + 2 * HOUR, start + 10 * DAY);
    at(10);
    await fx.decide(one, { decision: 'none', reason: '@nobody came' });
    const viewer = await fx.member(fx.base, 'viewer');
    const file = async (path: string) => {
      const answer = await viewer('GET', path);
      expect(answer.statusCode, answer.body).toBe(200);
      expect(answer.headers['content-disposition']).toMatch(/^attachment; filename="inlet-/);
      expect(answer.body).not.toContain(installation(7));
      expect(answer.body).not.toContain(installation(8));
      return answer.body;
    };
    const whole = JSON.parse(await file(url(one, '/export?format=json')));
    expect(whole).toMatchObject({ experiment: { id: one.id, definition: { hypothesis: '+1' } }, runs: [{ number: 1, sentence: expect.stringMatching(/^No verdict/), decision: { decision: 'none', reason: '@nobody came' } }] });
    expect(whole.runs[0].figures).toEqual(['a', 'b'].map((variant) => ({ metric: metricKey(one.definition.primary as ExperimentMetric), variant, day: date(9), units: 1, sum: 0, squares: 0, capped: 0, sumWithoutCap: 0 })));
    expect(whole.runs[0].days.length).toBeGreaterThan(10);
    const lines = (await file(url(one, '/export?format=csv'))).trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(`${one.id},'=cmd(),'+1,`);
    expect(lines[1]).toContain(",'@nobody came,");
    // Decided with one unit in it, and nothing to compare.
    expect(lines[1]!.endsWith(`,a,${date(9)},1,0,0,0,0,1,,,,,,,`)).toBe(true);
    const [header, learnt, ...others] = (await file(`${fx.experiments}/export?format=csv`)).trim().split('\r\n');
    expect(others).toEqual([]);
    expect(header).toContain('hypothesis,state,archived');
    expect(learnt).toContain(`${one.id},'=cmd(),'+1,decided,false,`);
    // One that never ran has a line too.
    const draft = await fx.create();
    expect((await file(url(draft, '/export?format=csv'))).trim().split('\r\n')).toHaveLength(2);
    expect(JSON.parse(await file(`${fx.experiments}/export`)).experiments).toHaveLength(2);
    // The hypothesis of the latest run is the one of now, and an earlier one keeps its own.
    const reworded = async (hypothesis: string) => fx.call('PATCH', url(one), { revision: (await fx.read(one)).revision, definition: { ...one.definition, hypothesis } });
    await fx.start(await reworded('Second'));
    await reworded('Said better');
    const cells = (await file(url(one, '/export?format=csv'))).trim().split('\r\n').slice(1).map((line) => line.split(',')[2]);
    expect([...new Set(cells)]).toEqual(["'+1", 'Said better']);
    for (const path of [url(one, '/export'), `${fx.experiments}/export`, url(one, '/results'), `${fx.config}/experiments`]) expect((await fx.as(fx.publishable)('GET', path)).statusCode).toBe(403);
  });

  it('marks one decided 30 days ago whose split is still published', async () => {
    const one = await fx.running();
    await fx.decide(one, { decision: 'control' });
    const marked = async () => [(await fx.read(one)).cleanUp, (await fx.call('GET', fx.experiments)).experiments[0].cleanUp];
    at(30);
    expect(await marked()).toEqual([false, false]);
    at(31);
    expect(await marked()).toEqual([true, true]);
    // While another measures the split, it is not to be taken out.
    const two = await fx.running({ name: 'Again' });
    const cleanUp = async () => (await fx.read(one)).cleanUp;
    expect(await cleanUp()).toBe(false);
    await fx.end(two);
    expect(await cleanUp()).toBe(true);
    await fx.call('DELETE', `${url(two)}?confirm=Again`);
    await fx.publish({ parameters: [], conditions: [] });
    expect(await marked()).toEqual([false, false]);
  });

  it('answers with the key, the control and the definition that the run froze, whatever was published or edited since; and ships what was measured', async () => {
    const one = await fx.running();
    const frozen = { key: 'paywall', control: C, definition: expect.objectContaining({ control: C, primary: expect.objectContaining({ event: 'subscription_started', smallest: 0.4 }) }) };
    expect(await results(one)).toMatchObject(frozen);
    await fx.end(one);
    // Another split under another key, and the next run asks something else of it.
    await fx.publish(template({ experiment: 'paywall_2', variants: [{ key: 'monthly_first', weight: 5000 }, { key: 'control', weight: 2000 }, { key: V, weight: 3000 }] }));
    const { revision } = await fx.read(one);
    await fx.call('PATCH', url(one), { revision, definition: fx.definition({ control: 'monthly_first', primary: { kind: 'did', event: 'project_created', direction: 'up', smallest: 0.1 } }) });
    expect((await fx.read(one)).variants.map(({ key }: Json) => key)).toEqual(['monthly_first', 'control', V]);
    for (const query of ['', '?run=1']) {
      const answer = await results(one, query);
      expect(answer).toMatchObject(frozen);
      expect(answer.variants.map(({ key }: Json) => key)).toEqual([C, V]);
    }
    await fx.decide(one, { decision: 'ship', variant: V });
    expect((await fx.call('POST', url(one, '/ship'))).condition.variants).toEqual([{ key: 'monthly_first', weight: 0 }, { key: 'control', weight: 0 }, { key: V, weight: 10_000 }]);
  });

  it('shows the experiments of a config database to who may read both', async () => {
    const one = await fx.running();
    await fx.create({ ...three, name: 'Elsewhere' });
    const reader = await fx.member(fx.config, 'viewer');
    expect((await reader('GET', `${fx.config}/experiments`)).json()).toEqual({
      experiments: [],
      // RC-130: that there is one, without its name.
      ifUnpublished: [{ experimentId: null, name: null, effect: 'ends', message: expect.stringContaining('an experiment that you may not open') }],
    });
    const both = (await fx.as(fx.secret)('GET', `${fx.config}/experiments`)).json() as Json;
    expect(both.experiments).toMatchObject([{ id: one.id, analyticsDatabaseId: fx.adb, analyticsDatabaseName: 'Usage', run: { number: 1 }, verdicts: [{ variant: V, verdict: null }] }]);
    expect(both.ifUnpublished).toMatchObject([{ experimentId: one.id, name: 'Paywall copy', effect: 'ends' }]);
    expect((await fx.call('GET', `${fx.config}/deletion-impact`)).experimentWarnings).toEqual(both.ifUnpublished);
    expect((await (await fx.member(fx.base, 'viewer'))('GET', `${fx.config}/experiments`)).statusCode).toBe(404);
  });

  it('asks for a pass at most every five minutes, and never for a run that is over', async () => {
    const one = await fx.running();
    const run = await runOf(one);
    const ask = async () => (await fx.call('POST', url(one, '/results/refresh'), undefined, 202)).asked;
    const asked = async () => (await h.ctx.db.select().from(analyticsExperiments).where(eq(analyticsExperiments.id, one.id)))[0]!.refreshAskedAt;
    expect([await ask(), await ask()]).toEqual([true, false]);
    expect(await asked()).toEqual(new Date(h.ctx.now()));
    const now = h.ctx.now();
    h.ctx.now = () => now + 6 * 60_000;
    await set(run, { readAt: new Date(now + 2 * 60_000) });
    expect(await ask()).toBe(false);
    await set(run, { readAt: new Date(now) });
    expect(await ask()).toBe(true);
    h.ctx.now = () => now + DAY;
    await set(run, { finishedAt: new Date(now) });
    expect(await ask()).toBe(false);
  });
});
