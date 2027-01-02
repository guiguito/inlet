import http from 'node:http';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bucket } from '@inlet/shared';
import { analyticsDatabases, analyticsExperimentDays, analyticsExperimentFigures, configVersions, type RunRow } from '../../src/db/schema.js';
import { analyticsUnavailable } from '../../src/db/clickhouse.js';
import { runAnalyticsRetention } from '../../src/services/analytics-retention.js';
import { judge } from '../../src/services/experiments/judge.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import { DAY, HOUR, installation, session, world, type Sent, type World } from '../setup/experiment-runs.js';
import { CONDITION, experimentSetup, split, template, type ExperimentFixture, type Json } from '../setup/experiments.js';
import { createHarness, type Harness } from '../setup/harness.js';

/**
 * What section 12 of the Experiments PRD asks and no other test proves, and journeys 5.1 to 5.5, by the API with a secret key and by the
 * MCP tools. The units are counted by the real pass. Which test proves which criterion: docs/plans/experiments-release-15-acceptance.md.
 */
describe('the acceptance of experiments', () => {
  let h: Harness;
  let fx: ExperimentFixture;
  let w: World;
  let s: number;
  let slack: http.Server;
  let webhook: string;
  let received: string[] = [];

  beforeAll(async () => {
    slack = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => slack.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(slack.address() as { port: number }).port}`;
    h = await createHarness({ INLET_SLACK_WEBHOOK_ORIGINS: origin });
    webhook = `${origin}/services/T00EXAMPLE1/B00EXAMPLE2/example-webhook-secret-9xyz`;
  });
  afterAll(async () => {
    await h.close();
    slack.closeAllConnections();
    await new Promise<void>((resolve) => slack.close(() => resolve()));
  });
  beforeEach(async () => {
    await h.reset();
    received = [];
    fx = await experimentSetup(h);
    w = await world(h, 'UTC', fx.adb);
    s = w.start;
  });

  /** The clock of the API and of the pass. */
  const at = (ms: number) => {
    h.ctx.now = () => ms;
  };
  const pass = (ms: number) => (at(ms), w.pass(ms));
  const daily = async (from: number, to: number) => {
    for (let ms = from; ms <= to; ms += DAY) await pass(ms);
  };
  const runOf = async (one: Json): Promise<RunRow> => (await fx.runs(one)).at(-1)!;

  /** A tool as an agent calls it: its parts of text, and whether it failed. */
  const call = async (name: string, args: Json = {}) => {
    const answer = await h.app.inject({
      method: 'POST',
      url: '/v1/mcp',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${fx.secret}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    const { result } = answer.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { failed: result.isError === true, parts: result.content.map(({ text }) => text) };
  };
  /** The data of a tool of experiments, which stands after its mark. */
  const use = async (name: string, args: Json = {}): Promise<Json> => {
    const { failed, parts } = await call(name, { analyticsDatabaseId: fx.adb, ...args });
    expect(failed, `${name}: ${parts.join('\n').slice(0, 400)}`).toBe(false);
    return JSON.parse(parts.at(-1)!) as Json;
  };
  /** What an agent reads first. */
  const said = async (one: Json) => (await call('get_experiment_results', { analyticsDatabaseId: fx.adb, experimentId: one.id })).parts[0]!.split('\n')[0];
  /** What the page reads, with a key. */
  const results = async (one: Json): Promise<Json> => (await fx.as(fx.secret)('GET', `${fx.experiments}/${one.id}/results`)).json() as Json;

  const activeSalt = async () => (await h.ctx.db.select().from(configVersions).orderBy(configVersions.number)).at(-1)!.template.conditions.find(({ id }) => id === CONDITION) as unknown as { salt: string };
  const drawnBy = (salt: string, control = 5000) => (unit: number) => (bucket(salt, 'v', installation(unit)) < control ? 'control' : 'annual_first');

  it('journeys 5.1, 5.2, 5.4 and 5.5: planned, looked at every morning, shipped into a draft, and cleaned up; then nobody is named, and the result stays', { timeout: 300_000 }, async () => {
    at(s);
    await fx.call('PATCH', `${fx.base}/slack-notifications`, { webhookUrl: webhook, enabled: true });

    // 5.1: a fifth more takes too long, and two fifths do not.
    const definition = (smallest: number) => fx.definition({ activation: { event: 'paywall_viewed' }, primary: { kind: 'did', event: 'subscription_started', direction: 'up', smallest } });
    const given = { value: 0.05, unitsPerDay: 640 };
    const plan = async (smallest: number) => (await use('plan_experiment', { definition: definition(smallest), given })).sentence as string;
    expect(await plan(0.2)).toContain('You need 13,900 in each variant: about 53 days.');
    expect(await plan(0.4)).toContain('You need 3,800 in each variant: about 21 days.');
    const made = await use('create_experiment', { definition: definition(0.4) });
    const id = { experimentId: made.id as string };
    expect(await use('start_experiment', { ...id, revision: made.revision, given })).toMatchObject({ state: 'running', key: 'paywall', run: { number: 1, configVersion: 1 } });

    // 640 people a day see the paywall. One in twenty subscribes with control, and one in twelve with the variant.
    const drawn = drawnBy((await activeSalt()).salt);
    const seen: Record<string, number> = { control: 0, annual_first: 0 };
    let unit = 0;
    const live = async (day: number) => {
      const sent: Sent[] = [];
      for (let n = 0; n < 640; n += 1) {
        unit += 1;
        const variant = drawn(unit);
        sent.push({ at: s + day * DAY + HOUR + n, unit, variant, key: 'paywall', name: 'paywall_viewed' });
        if ((seen[variant]! += 1) % (variant === 'control' ? 20 : 12) === 0) sent.push({ at: s + day * DAY + 2 * HOUR + n, unit, name: 'subscription_started' });
      }
      await w.send(sent, s + day * DAY + 3 * HOUR);
      await pass(s + day * DAY + 4 * HOUR);
    };
    for (let day = 0; day <= 11; day += 1) await live(day);

    // 5.2 and 5.4: the page and the agent say the same, asked once or twice.
    const early = /^Too early to tell\. [\d,]+ of 3,7\d\d installations with `annual_first` have been followed for 7 days\. Come back in \d+ days\.$/;
    const first = await results(made);
    expect(first.sentence).toMatch(early);
    for (let look = 0; look < 2; look += 1) expect(await said(made)).toBe(first.sentence);
    const range = first.metrics[0].variants[1].difference as { low: number; high: number };
    expect([range.low < 0, range.high > 0]).toEqual([true, true]);
    // What decides was chosen before the start (EX-003), for a tool too.
    const other = await call('update_experiment', { analyticsDatabaseId: fx.adb, ...id, revision: made.revision, definition: definition(0.1) });
    expect([other.failed, other.parts.join('\n')]).toEqual([true, expect.stringContaining('experiment_state_conflict')]);

    for (let day = 12; day <= 21; day += 1) await live(day);
    const better = await results(made);
    expect(better.sentence).toMatch(/^Better\. With `annual_first`, between \d+% and \d+% more installations did `subscription_started` than with `control`\.$/);
    expect(await said(made)).toBe(better.sentence);
    expect(better.variants.every((one: Json) => one.planned <= 3800 && one.matured > one.planned)).toBe(true);

    const decidedAt = s + 21 * DAY + 5 * HOUR;
    at(decidedAt);
    expect(await use('decide_experiment', { ...id, decision: 'ship', variant: 'annual_first', reason: 'More of them subscribe.' })).toMatchObject({ state: 'decided', run: { decision: { mark: null, verdicts: better.verdicts } } });
    await use('ship_experiment_variant', id);
    const config = async () => (await fx.call('GET', fx.config)).activeVersion;
    const draft = await fx.call('GET', `${fx.config}/draft`);
    expect([await config(), draft.template.conditions[0].variants]).toEqual([1, [{ key: 'control', weight: 0 }, { key: 'annual_first', weight: 10_000 }]]);
    // A person publishes it. Whoever was still followed lives otherwise from then on.
    const { experimentWarnings } = await fx.call('POST', `${fx.config}/publish`, { revision: draft.revision }, 201);
    expect(experimentWarnings).toMatchObject([{ effect: 'ends', message: expect.stringContaining('left out') }]);
    await daily(s + 22 * DAY + 4 * HOUR, s + 33 * DAY);
    const run = await runOf(made);
    expect(run.finishedAt).not.toBeNull();
    const last = await results(made);
    expect(last.sentence).toMatch(/^Better\. /);
    const sum = (of: string) => last.variants.reduce((total: number, one: Json) => total + one[of], 0) as number;
    expect([sum('enrolled'), sum('waiting'), sum('leftOut') > 0, sum('matured') + sum('leftOut')]).toEqual([22 * 640, 0, true, 22 * 640]);

    // Retention takes the first weeks: no figure moves.
    await h.ctx.db.update(analyticsDatabases).set({ maxAgeDays: h.ctx.env.limits.analyticsMaxAgeDaysMin, latenessDays: 1 }).where(eq(analyticsDatabases.id, fx.adb));
    const oldest = async () => Number((await h.ctx.eventStore!.query<{ n: string }>('SELECT count() AS n FROM events WHERE effective_time < {at:DateTime64(3)}', { at: new Date(s + 7 * DAY).toISOString().slice(0, 23).replace('T', ' ') }))[0]!.n);
    expect(await oldest()).toBeGreaterThan(0);
    const later = run.finishedAt!.getTime() + h.ctx.env.limits.analyticsMaxAgeDaysMin * DAY;
    await w.send([{ at: later, unit: 999_999, name: 'app_started' }]);
    await runAnalyticsRetention(h.ctx, later + HOUR);
    expect(await oldest()).toBe(0);
    await pass(later + 2 * HOUR);
    const { chart, ...figures } = last;
    const { chart: chartNow, ...now } = await results(made);
    expect(now).toEqual(figures);
    expect([chartNow.days, chartNow.enrolledOn]).toEqual([chart.days, chart.enrolledOn]);

    // Thirty days after the run finished nothing names a unit of it, in either store.
    await pass(run.finishedAt!.getTime() + Math.max(30 * DAY, later - run.finishedAt!.getTime() + DAY));
    expect(await w.rows(run)).toBe(0);
    const { rows: tables } = await h.ctx.db.execute<{ name: string }>(sql`select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
    for (const { name } of tables) {
      const { rows } = await h.ctx.db.execute(sql`select 1 from ${sql.identifier(name)} t where t::text like ${`%${installation(1).slice(0, 24)}%`} limit 1`);
      expect(rows, name).toEqual([]);
    }

    // 5.5: after a month the list says that the split is still there, until it has become the default.
    at(decidedAt + 60 * DAY);
    const listed = async () => (await use('list_experiments')).experiments[0].cleanUp as boolean;
    expect(await listed()).toBe(true);
    await fx.publish({ parameters: [{ key: 'paywall_copy', type: 'string', default: 'Two months free' }], conditions: [] });
    expect(await listed()).toBe(false);
    expect(await fx.read(made)).toMatchObject({ state: 'decided', run: { decision: { reason: 'More of them subscribe.' } } });

    await runNotificationBatch(h.ctx, { paceMs: 0 });
    const messages = received.filter((text) => text.includes('Paywall copy'));
    expect(messages).toEqual([expect.stringContaining('Paywall copy has a verdict')]);
  });

  it('journey 5.3: 4,890 and 4,120 give no verdict on the page nor by the tool, and name the crash; a new run with 5,020 and 4,980 gives one', { timeout: 300_000 }, async () => {
    at(s);
    const own = { kind: 'app', key: 'onboarding', variants: [{ key: 'control', weight: 1 }, { key: 'new_flow', weight: 1 }] };
    await w.send([{ at: s - DAY, unit: 999_999, name: 'app_started', sessionId: session(999_999), params: { trigger: 'launch', crashReporting: true } }, { at: s - DAY, unit: 999_999, name: 'session_crashed', sessionId: session(999_999), params: { kind: 'native', crashedAt: new Date(s - DAY).toISOString() } }]);
    const one = await fx.create({ name: 'Onboarding', source: own, window: { value: 1, unit: 'hour' }, primary: { kind: 'did', event: 'project_created', direction: 'up', smallest: 0.2 }, guardrails: [{ kind: 'crashFree', direction: 'up' }] });
    await fx.start(one, { given: { value: 0.05, unitsPerDay: 5000 } });
    let unit = 0;
    const arrive = async (from: number, groups: [variant: string, units: number, didOf: number, crashOf: number][]) => {
      const sent: Sent[] = [];
      for (const [variant, units, didOf, crashOf] of groups) {
        for (let n = 1; n <= units; n += 1) {
          unit += 1;
          sent.push({ at: from + n, unit, variant, key: 'onboarding', name: 'app_started', sessionId: session(unit), params: { trigger: 'launch', crashReporting: true } });
          if (n % didOf === 0) sent.push({ at: from + 60_000 + n, unit, name: 'project_created' });
          if (n % crashOf === 0) sent.push({ at: from + 120_000 + n, unit, name: 'session_crashed', sessionId: session(unit), params: { kind: 'native', crashedAt: new Date(from + 120_000 + n).toISOString() } });
        }
      }
      await w.send(sent, from + HOUR);
      await daily(from + 2 * HOUR, from + 3 * DAY + 2 * HOUR);
    };
    await arrive(s + HOUR, [['control', 4890, 20, 200], ['new_flow', 4120, 5, 11]]);
    const broken = await results(one);
    expect(broken.sentence).toBe('Do not read this result. `new_flow` received 4,120 installations and `control` 4,890, and equal shares were expected.');
    expect(broken.verdicts).toMatchObject([{ verdict: 'untrusted' }]);
    expect(await said(one)).toBe(broken.sentence);
    expect(broken.cautions[0]).toBe('90.9% of those with `new_flow` had no crash, and 99.5% of those with `control`. Who crashes early may never be counted.');

    // The crash is corrected, and a new run started.
    await fx.call('POST', `${fx.experiments}/${one.id}/end`);
    await fx.start(one, { given: { value: 0.05, unitsPerDay: 5000 } });
    await arrive(s + 5 * DAY, [['control', 5020, 20, 200], ['new_flow', 4980, 5, 200]]);
    const sound = await results(one);
    expect(sound).toMatchObject({ run: { number: 2 }, verdicts: [{ verdict: 'better' }], variants: [{ enrolled: 5020 }, { enrolled: 4980 }] });
    expect(await said(one)).toBe(sound.sentence);
  });

  it('after a redraw at 90/10 with returning devices and no difference: balanced, neither Better nor Worse, nobody by the old key, and each in the group of its draw', { timeout: 300_000 }, async () => {
    const before = drawnBy((await activeSalt()).salt);
    const one = await fx.create({ window: { value: 1, unit: 'day' } });
    // Other weights under the old key are refused, though everything else is ready.
    const weights = { variants: [{ key: 'control', weight: 9000 }, { key: 'annual_first', weight: 1000 }] };
    await fx.publish(template(weights));
    expect(await fx.refused('POST', `${fx.experiments}/${one.id}/start`, { revision: one.revision })).toMatchObject({ status: 409, code: 'experiment_key_reused' });
    const { revision } = await fx.call('POST', `${fx.experiments}/${one.id}/redraw`, { key: 'paywall_2' });
    await fx.call('POST', `${fx.config}/publish`, { revision }, 201);
    at(s);
    await fx.start(one, { given: { value: 0.05, unitsPerDay: 400 } });
    const after = drawnBy((await activeSalt()).salt, 9000);

    // 4,000 devices that had the old draw come back on one day or another. Each lives on its last answer for a launch; one in ten for good.
    const people = 4000;
    for (let day = 0; day < 10; day += 1) {
      const sent: Sent[] = [];
      for (let unit = 1; unit <= people; unit += 1) {
        if ((unit + day) % 5) continue;
        const moment = s + day * DAY + HOUR + unit;
        const isFirst = day < 5;
        sent.push(unit % 10 === 0 || isFirst ? { at: moment, unit, variant: before(unit), key: 'paywall' } : { at: moment, unit, variant: after(unit), key: 'paywall_2' });
        // For one moment after another person signed in, the new key with what is not theirs.
        if (!isFirst && unit % 10 === 3) sent.push({ at: moment - 1, unit, variant: after(unit) === 'control' ? 'annual_first' : 'control', key: 'paywall_2' });
        if (Math.imul(unit, 2_654_435_761) >>> 0 < 0.05 * 2 ** 32) sent.push({ at: moment + HOUR, unit, name: 'subscription_started' });
      }
      await w.send(sent, s + day * DAY + 3 * HOUR);
      await pass(s + day * DAY + 4 * HOUR);
    }
    await daily(s + 10 * DAY + 4 * HOUR, s + 14 * DAY);
    const enrolled = await w.enrolled(await runOf(one));
    expect(enrolled).toHaveLength(people * 0.9);
    expect(enrolled.filter(({ unit, variant }) => Number(unit) % 10 === 0 || after(Number(unit)) !== variant)).toEqual([]);
    const answer = await results(one);
    expect(answer.balance.probability).toBeGreaterThan(0.001);
    expect(answer.variants.reduce((sum: number, { matured }: Json) => sum + matured, 0)).toBe(people * 0.9);
    expect(['tooEarly', 'noDifference']).toContain(answer.verdicts[0].verdict);
  });

  it('with an activation: who never performs it is not counted, who converted before is counted as not converted; and one that one variant alone has fails the balance', async () => {
    at(s);
    const own = (key: string) => fx.app(key, { activation: { event: 'paywall_viewed' }, window: { value: 1, unit: 'hour' } });
    const begin = async (key: string) => fx.start(await fx.call('POST', fx.experiments, own(key), 201), { given: { value: 0.05, unitsPerDay: 640 } });
    const [sound, broken] = [await begin('sound'), await begin('broken')];
    const views = (unit: number, moment: number): Sent => ({ at: moment, unit, name: 'paywall_viewed' });
    const buys = (unit: number, moment: number): Sent => ({ at: moment, unit, name: 'subscription_started' });
    const sent: Sent[] = [
      // 1 bought before, 2 before and after, 3 after, and 4 and 5 never saw it.
      ...[1, 2, 3, 4, 5].map((unit) => ({ at: s + HOUR, unit, variant: 'a', key: 'sound' })),
      buys(1, s + HOUR + 1), buys(2, s + HOUR + 1), buys(4, s + HOUR + 1), views(1, s + HOUR + 2), views(2, s + HOUR + 2), views(3, s + HOUR + 2), buys(2, s + HOUR + 3), buys(3, s + HOUR + 3),
    ];
    // Pressing the button that b alone has.
    for (let unit = 101; unit <= 700; unit += 1) {
      const variant = unit % 2 ? 'a' : 'b';
      sent.push({ at: s + HOUR, unit, variant, key: 'broken' });
      if (variant === 'b' || unit % 100 === 1) sent.push(views(unit, s + HOUR + 1));
    }
    await w.send(sent, s + 2 * HOUR);
    await daily(s + 3 * HOUR, s + 3 * DAY + 3 * HOUR);
    expect(await w.totals(await runOf(sound))).toMatchObject({ a: { units: 3, sum: 2 } });
    const answer = await results(broken);
    expect(answer.sentence).toBe('Do not read this result. `b` received 300 installations and `a` 6, and equal shares were expected.');
    expect(answer.cautions[0]).toMatch(/^Almost nobody with `a` did `paywall_viewed`, which enrols\./);
    expect(await said(broken)).toBe(answer.sentence);
  });

  const acts: Record<string, { warned: () => Promise<Json>; act: () => Promise<unknown> }> = {
    '60/40 over 50/50': { warned: () => drafted(template({ variants: [{ key: 'control', weight: 6000 }, { key: 'annual_first', weight: 4000 }] })), act: () => publishDraft() },
    'the split removed': { warned: () => drafted({ parameters: [], conditions: [] }), act: () => publishDraft() },
    'the config unpublished': { warned: async () => ({ experimentWarnings: (await use('list_config_experiments', { configDatabaseId: fx.cfg })).ifUnpublished }), act: () => fx.call('POST', `${fx.config}/unpublish`, { confirm: 'Mobile app' }) },
    'the config database deleted': { warned: () => tool('get_deletion_impact', { databaseId: fx.cfg }), act: () => fx.call('DELETE', fx.config) },
  };
  const tool = async (name: string, args: Json): Promise<Json> => JSON.parse((await call(name, args)).parts.at(-1)!) as Json;
  /** The review reads the difference; the route that validates and both tools say the same. */
  const drafted = async (next: Json): Promise<Json> => {
    await fx.draft(next);
    const answers = [await fx.call('GET', `${fx.config}/diff`), await fx.call('POST', `${fx.config}/draft/validate`), await tool('diff_config', { configDatabaseId: fx.cfg }), await tool('validate_config_draft', { configDatabaseId: fx.cfg })];
    for (const { experimentWarnings } of answers) expect(experimentWarnings).toEqual(answers[0]!.experimentWarnings);
    return answers[0]!;
  };
  const publishDraft = async () => fx.call('POST', `${fx.config}/publish`, { revision: (await fx.call('GET', `${fx.config}/draft`)).revision }, 201);

  it.each(Object.entries(acts))('%s: warned of, ends the run, says so, and leaves out who was still in their window', async (_what, { warned, act }) => {
    // A publication has the time it is: the run began twelve days ago.
    h.ctx.now = Date.now;
    const now = Date.now();
    const one = await fx.running();
    const run = await runOf(one);
    await w.change(run, { startedAt: new Date(now - 12 * DAY), readAt: new Date(now) });
    const drawn = drawnBy((await activeSalt()).salt);
    // One followed to the end, one in the two days after its window, and one in it.
    await w.send([11, 8, 3].map((days, n) => ({ at: now - days * DAY, unit: n + 1, variant: drawn(n + 1), key: 'paywall' })), now);
    expect((await warned()).experimentWarnings).toMatchObject([{ experimentId: one.id, name: 'Paywall copy', effect: 'ends' }]);
    await act();
    expect(await fx.read(one)).toMatchObject({ state: 'ended' });
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'ended' });
    for (const hours of [2, 26, 50, 74]) await w.pass(now + hours * HOUR);
    h.ctx.now = () => now + 75 * HOUR;
    const answer = await results(one);
    const sum = (of: string) => answer.variants.reduce((total: number, row: Json) => total + row[of], 0) as number;
    expect([sum('enrolled'), sum('matured'), sum('leftOut'), sum('waiting')]).toEqual([3, 2, 1, 0]);
    expect(answer.cautions).toContain('1 installations are left out: they were still being followed when what they receive changed.');
    expect(answer.chart.marks).toContainEqual(expect.objectContaining({ kind: 'publication', effect: 'ends' }));
    expect((await runOf(one)).finishedAt).not.toBeNull();
  });

  /** Units and how many of them did it, as a pass adds them. */
  const figures = (run: RunRow, groups: [units: number, sum: number][], role = 'primary') =>
    h.ctx.db.insert(analyticsExperimentFigures).values(groups.map(([units, sum], n) => ({ runId: run.id, metric: run.frozen.metrics.find((metric) => metric.role === role)!.key, variant: run.frozen.variants[n]!.key, segment: 'all' as const, value: '', day: new Date(s + 9 * DAY).toISOString().slice(0, 10), units, sum, squares: sum, rawSum: sum })));

  it('says No difference that matters, and not Too early, where the range holds zero and lies within the smallest difference', async () => {
    at(s);
    const one = await fx.running();
    await figures(await runOf(one), [[20_000, 1000], [20_000, 1010]]);
    at(s + 10 * DAY);
    const answer = await results(one);
    const { low, high } = answer.metrics[0].variants[1].difference as { low: number; high: number };
    expect([low < 0, high > 0, Math.max(-low, high) < 0.4 * 0.05]).toEqual([true, true, true]);
    expect(answer.verdicts[0].verdict).toBe('noDifference');
    expect(answer.sentence).toMatch(/^No difference that matters\./);
    expect(await said(one)).toBe(answer.sentence);
  });

  it('shows the last result with its time while the event store is away', async () => {
    at(s);
    const one = await fx.running();
    await figures(await runOf(one), [[4000, 200], [4000, 320]]);
    await pass(s + 9 * DAY);
    const before = await results(one);
    expect([before.verdicts[0].verdict, before.computedAt]).toEqual(['better', new Date(s + 9 * DAY).toISOString()]);
    const store = h.ctx.eventStore!;
    const away = () => Promise.reject(analyticsUnavailable());
    for (const gone of [null, Object.assign(Object.create(store) as typeof store, { query: away, command: away })]) {
      h.ctx.eventStore = gone;
      at(s + 9 * DAY + 6 * HOUR);
      try {
        expect(await results(one)).toEqual(before);
        expect(await said(one)).toBe(before.sentence);
      } finally {
        h.ctx.eventStore = store;
      }
    }
  });

  it('writes to Slack of a verdict, a guardrail, a failed balance and an end without a variant, a key, an event or a figure', async () => {
    at(s);
    await fx.call('PATCH', `${fx.base}/slack-notifications`, { webhookUrl: webhook, enabled: true });
    const guarded = { guardrails: [{ kind: 'did', event: 'project_created', direction: 'up' }] };
    const one = await fx.running(guarded);
    const two = await fx.start(await fx.call('POST', fx.experiments, fx.app('checkout'), 201));
    const [first, second] = [await runOf(one), await runOf(two)];
    await figures(first, [[4000, 200], [4000, 320]]);
    await figures(first, [[4000, 2000], [4000, 1000]], 'guardrail');
    const day = new Date(s + 9 * DAY).toISOString().slice(0, 10);
    await h.ctx.db.insert(analyticsExperimentDays).values([['a', 4890], ['b', 4120]].map(([variant, enrolled]) => ({ runId: second.id, variant: variant as string, day, enrolled: enrolled as number })));
    for (const run of [first, second]) await h.ctx.db.transaction((tx) => judge(tx, run, s + 9 * DAY + HOUR));
    await fx.publish({ parameters: [], conditions: [split({ variants: [{ key: 'control', weight: 6000 }, { key: 'annual_first', weight: 4000 }] })] });
    await runNotificationBatch(h.ctx, { paceMs: 0 });
    const messages = received.filter((text) => text.includes('panel=experiments'));
    expect(messages).toHaveLength(4);
    for (const words of ['has a verdict', 'harms something', 'cannot be read', 'has ended']) expect(messages.filter((text) => text.includes(words)), words).toHaveLength(1);
    for (const text of messages) {
      const shown = text.replaceAll(/<http[^|>]*\|/g, '').replaceAll(/"(type|emoji)":\s*"?\w+"?/g, '');
      expect(shown).not.toMatch(/annual_first|control|paywall(?! copy)|checkout|subscription_started|project_created|better|worse|%/);
      expect(shown).not.toMatch(/\d/);
    }
  });
});
