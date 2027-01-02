import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { analyticsDatabases, analyticsExperimentRuns, analyticsExperiments } from '../../src/db/schema.js';
import { endOverdueRuns } from '../../src/services/experiments/runs.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { asAdmin } from '../setup/api.js';
import { CONDITION, experimentSetup, split, template, type ExperimentFixture, type Json, type Method } from '../setup/experiments.js';

/** Experiments, their states, their runs and their decisions (Experiments PRD 6.1, 6.3, 6.7, 7). What ties them to a split is `experiments-source.test.ts`. */

const DAY = 86_400_000;

describe('experiments', () => {
  let h: Harness;
  let fx: ExperimentFixture;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
    fx = await experimentSetup(h);
  });
  const at = (one: Json, path: string) => `${fx.experiments}/${one.id}${path}`;
  const conflict = { status: 409, code: 'experiment_state_conflict' };

  it('goes from state to state by the table of EX-002 and no other way', async () => {
    const one = await fx.create();
    expect(one).toMatchObject({ id: expect.stringMatching(/^aex_/), state: 'draft', archived: false, revision: 1, run: null, runs: [], verdicts: [], key: 'paywall' });
    const none = { decision: 'none', reason: 'Too few people.' };
    expect(await fx.refused('POST', at(one, '/end'))).toMatchObject(conflict);
    expect(await fx.refused('POST', at(one, '/decide'), none)).toMatchObject(conflict);

    const begun = await fx.start(one);
    expect(begun).toMatchObject({ state: 'running', run: { number: 1, configVersion: 1, endedAt: null, plannedUnits: null, decision: null } });
    expect(Date.parse(begun.run.longestEndsAt) - Date.parse(begun.run.startedAt)).toBe(90 * DAY);
    expect(await fx.refused('POST', at(one, '/start'), { revision: 1 })).toMatchObject(conflict);
    expect(await fx.refused('PATCH', at(one, ''), { archived: true })).toMatchObject(conflict);

    const over = await fx.call('POST', at(one, '/end'));
    expect(over).toMatchObject({ state: 'ended', run: { endReason: 'hand', endedAt: expect.any(String), finishedAt: null } });
    expect((await fx.runs(one))[0]!.cutoffAt).toBeNull();
    expect(await fx.refused('POST', at(one, '/end'))).toMatchObject(conflict);

    expect(await fx.call('POST', at(one, '/decide'), none)).toMatchObject({ state: 'decided', run: { decision: { decision: 'none', variant: null, reason: 'Too few people.' } } });
    expect(await fx.refused('POST', at(one, '/decide'), none)).toMatchObject(conflict);
    expect(await fx.refused('POST', at(one, '/end'))).toMatchObject(conflict);

    // Archived, it does not start; and archiving hides it from the list.
    expect(await fx.call('PATCH', at(one, ''), { archived: true })).toMatchObject({ archived: true });
    expect((await fx.call('GET', fx.experiments)).experiments).toEqual([]);
    expect((await fx.call('GET', `${fx.experiments}?archived=true`)).experiments).toMatchObject([{ id: one.id }]);
    expect(await fx.refused('POST', at(one, '/start'), { revision: 1 })).toMatchObject(conflict);
    await fx.call('PATCH', at(one, ''), { archived: false });

    // A new run, from `decided`; decided while it runs, it is ended first.
    expect(await fx.start(one)).toMatchObject({ state: 'running', run: { number: 2, decision: null } });
    expect(await fx.call('POST', at(one, '/decide'), { decision: 'control', reason: '' })).toMatchObject({ state: 'decided', run: { number: 2, endReason: 'decided', decision: { decision: 'control' } } });
    expect((await fx.activity(one)).map((entry) => entry.kind)).toEqual(['decided', 'ended', 'started', 'unarchived', 'archived', 'decided', 'ended', 'started', 'created']);
    expect((await fx.activity(one))[0]).toMatchObject({ actor: { kind: 'user', name: expect.any(String) }, run: 2, details: { decision: 'control' } });
  });

  it('ends a run at its longest duration, by Inlet, and lets who was enrolled be followed (EX-033)', async () => {
    const now = Date.now();
    h.ctx.now = () => now - 3 * DAY;
    const one = await fx.running({ longestDays: 2 });
    expect(await endOverdueRuns(h.ctx, now - 2 * DAY)).toBe(0);
    expect(await endOverdueRuns(h.ctx, now)).toBe(1);
    expect(await endOverdueRuns(h.ctx, now)).toBe(0);
    // At the end of its two days, however late Inlet comes.
    expect(await fx.read(one)).toMatchObject({ state: 'ended', run: { endReason: 'longest', endedAt: new Date(now - DAY).toISOString(), finishedAt: null } });
    expect((await fx.runs(one))[0]!.cutoffAt).toBeNull();
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'ended', actor: null, details: { reason: 'longest' } });
  });

  it('refuses, by path, what sections 6.1 to 6.3 do not allow', async () => {
    const [open, people, installed, good] = [await fx.funnel({ mode: 'open' }, 'Open'), await fx.funnel({ unit: 'user' }, 'People'), await fx.funnel({ steps: [{ event: 'app_installed' }, { event: 'paywall_viewed' }] }, 'Installed'), await fx.funnel()];
    const by = (funnelId: string) => ({ primary: { kind: 'funnel', funnelId, direction: 'up', smallest: 0.2 } });
    const back = { kind: 'returned', fromDay: 5, toDay: 7, direction: 'up', smallest: 0.2 };
    const wrong: [Json, string][] = [
      [{ hypothesis: 'x'.repeat(501) }, 'hypothesis'],
      [by(open), 'primary.funnelId'],
      [by(people), 'primary.funnelId'],
      [by(installed), 'primary.funnelId'],
      [by('afn_0000000000'), 'primary.funnelId'],
      [{ primary: { ...back, fromDay: 1 } }, 'primary.fromDay'],
      [{ primary: { ...back, toDay: 8 } }, 'primary.toDay'],
      [{ window: { value: 29, unit: 'day' } }, 'window.value'],
      [{ filters: [{ field: 'locale', op: 'is', values: ['fr'] }] }, 'filters.0.field'],
      [{ filters: [{ field: 'userId', op: 'is', values: ['42'] }] }, 'filters.0.field'],
      [{ guardrails: [{ kind: 'did', event: 'paywall_viewed', direction: 'up', filters: [{ field: 'installationId', op: 'is', values: ['no-uuid'] }] }] }, 'guardrails.0.filters.0.values.0'],
      [{ control: 'nobody' }, 'control'],
      [{ unit: 'user' }, 'unit'],
      [{ source: { kind: 'split', configDatabase: 'cfg_0000000000', condition: CONDITION } }, 'source.configDatabase'],
      [{ source: { kind: 'app', key: 'checkout', variants: [{ key: 'a', weight: 1 }] }, control: 'a' }, 'source.variants'],
      [{ secondary: Array.from({ length: 6 }, (_, n) => ({ kind: 'count', event: `event_${n}`, direction: 'up' })) }, 'secondary'],
      [{ longestDays: 91 }, 'longestDays'],
    ];
    for (const [fields, path] of wrong) {
      const refusal = await fx.refused('POST', fx.experiments, fx.definition(fields));
      expect([refusal.status, refusal.code, refusal.paths[0]], path).toEqual([400, 'experiment_invalid', path]);
    }
    // The config database of another project is as one that does not exist.
    const elsewhere = (await fx.call('POST', '/v1/projects', { name: 'Other' }, 201)).id as string;
    const theirs = (await fx.call('POST', `/v1/projects/${elsewhere}/config-databases`, { name: 'Theirs' }, 201)).id as string;
    expect((await fx.refused('POST', fx.experiments, fx.definition({ source: { kind: 'split', configDatabase: theirs, condition: CONDITION } }))).paths).toEqual(['source.configDatabase']);

    const one = await fx.create({ ...by(good), filters: [{ field: 'country', op: 'is', values: ['FR'] }] });
    expect(one.definition).toMatchObject({ window: { value: 7, unit: 'day' }, unit: 'installation', guardrails: [], newInstallations: false });
    // An edit is held to the same.
    expect((await fx.refused('PATCH', at(one, ''), { revision: 1, definition: fx.definition(by(open)) })).paths).toEqual(['primary.funnelId']);
    expect(await fx.refused('PATCH', at(one, ''), { revision: 7, definition: fx.definition() })).toMatchObject(conflict);
    expect(await fx.refused('PATCH', at(one, ''), { definition: fx.definition() })).toMatchObject({ status: 400 });
  });

  it('freezes what it reads at the start, and asks that each event be known and not blocked', async () => {
    const funnelId = await fx.funnel();
    const one = await fx.create({
      activation: { event: 'paywall_viewed' },
      primary: { kind: 'funnel', funnelId, direction: 'up', smallest: 0.2 },
      guardrails: [{ kind: 'crashFree', direction: 'up' }],
      secondary: [{ kind: 'sum', event: 'purchase_completd', param: 'amount', direction: 'up' }],
    });
    // A name nobody ever sent is a mistake, or too early.
    expect(await fx.refused('POST', at(one, '/start'), { revision: 1 })).toMatchObject({ status: 400, code: 'experiment_invalid', paths: ['secondary.0.event'] });
    const fixed = await fx.call('PATCH', at(one, ''), { revision: 1, definition: { ...one.definition, secondary: [{ kind: 'sum', event: 'purchase_completed', param: 'amount', direction: 'up' }] } });
    expect(fixed.revision).toBe(2);
    await fx.call('PUT', `${fx.base}/events/purchase_completed/blocked`, { blocked: true });
    expect(await fx.refused('POST', at(one, '/start'), { revision: 2 })).toMatchObject({ code: 'experiment_invalid', paths: ['secondary.0.event'] });
    await fx.call('PUT', `${fx.base}/events/purchase_completed/blocked`, { blocked: false });
    expect(await fx.refused('POST', at(one, '/start'), { revision: 1 })).toMatchObject(conflict);
    await fx.start(fixed, { given: { value: 0.03, unitsPerDay: 120 } });

    // Later edits of the funnel change nothing in it, and it outlives the funnel.
    await fx.call('PATCH', `${fx.base}/funnels/${funnelId}`, { name: 'Renamed', definition: { steps: [{ event: 'app_started' }, { event: 'project_created' }] } });
    await fx.call('DELETE', `${fx.base}/funnels/${funnelId}`);
    const [run] = await fx.runs(one);
    expect(run).toMatchObject({ experimentKey: 'paywall', databaseKey: fx.key, configDatabaseId: fx.cfg, configVersion: 1, planGuess: true, plan: { given: { value: 0.03, unitsPerDay: 120 } }, plannedUnits: null });
    expect(run!.frozen).toMatchObject({ key: 'paywall', unit: 'installation', control: 'control', variants: split().variants, salt: expect.stringMatching(/^\w{16}$/), activation: { name: 'paywall_viewed', id: expect.any(Number) } });
    expect(run!.frozen.metrics.map(({ role, metric, events, funnelName }) => [role, metric.kind, events.map(({ name }) => name), funnelName])).toEqual([
      ['primary', 'funnel', ['paywall_viewed', 'subscription_started'], 'Onboarding'],
      // Never received here, and known to the platform: its ID is taken now, and is the one that its first event will have.
      ['guardrail', 'crashFree', ['session_crashed', 'app_started'], undefined],
      ['secondary', 'sum', ['purchase_completed'], undefined],
    ]);
    expect(run!.frozen.metrics.flatMap(({ events }) => events).every(({ id }) => id > 0)).toBe(true);
    // A funnel that is gone stops nobody from changing the name.
    await fx.call('PATCH', at(one, ''), { revision: 2, definition: { ...fixed.definition, name: 'Paywall, renamed' } });
  });

  it('fixes what EX-003 names while a run goes on, by every route, and lets the name, the hypothesis and the secondary metrics change', async () => {
    const one = await fx.running({ secondary: [{ kind: 'count', event: 'project_created', direction: 'up' }] });
    const fixed: Json = {
      source: { kind: 'app', key: 'checkout', variants: [{ key: 'control', weight: 1 }, { key: 'b', weight: 1 }] },
      control: 'annual_first',
      unit: 'user',
      activation: { event: 'paywall_viewed' },
      window: { value: 3, unit: 'day' },
      filters: [{ field: 'platform', op: 'is', values: ['ios'] }],
      newInstallations: true,
      primary: { ...one.definition.primary, smallest: 0.1 },
      guardrails: [{ kind: 'crashFree', direction: 'up' }],
      longestDays: 10,
    };
    for (const [field, value] of Object.entries(fixed)) {
      expect(await fx.refused('PATCH', at(one, ''), { revision: 1, definition: { ...one.definition, [field]: value } }), field).toMatchObject({ ...conflict, paths: [field] });
    }
    expect((await fx.refused('PATCH', at(one, ''), { revision: 1, definition: { ...one.definition, primary: { ...one.definition.primary, direction: 'down' } } })).paths).toEqual(['primary']);

    const renamed = await fx.call('PATCH', at(one, ''), { revision: 1, definition: { ...one.definition, name: 'Paywall, annual', hypothesis: 'Another reason.' } });
    expect(renamed).toMatchObject({ name: 'Paywall, annual', revision: 2, state: 'running', definition: { hypothesis: 'Another reason.' } });
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'changed', details: { fields: ['name', 'hypothesis'] } });
    // Once it has ended, everything changes again, for the next run.
    await fx.call('POST', at(one, '/end'));
    expect((await fx.call('PATCH', at(one, ''), { revision: 2, definition: { ...renamed.definition, window: { value: 3, unit: 'day' } } })).definition.window.value).toBe(3);
    expect((await fx.runs(one))[0]!.frozen.definition.window.value).toBe(7);
  });

  it('takes a secondary metric added during a run from then on, and says so', async () => {
    const projects = { kind: 'count', event: 'project_created', filters: [], direction: 'up' };
    const viewed = { kind: 'did', event: 'paywall_viewed', filters: [], direction: 'up' };
    const one = await fx.running({ secondary: [projects] });
    const metrics = async () => (await fx.runs(one))[0]!.frozen.metrics.map(({ role, metric, addedAt, endedAt }) => [role, 'event' in metric ? metric.event : metric.kind, metric.direction, addedAt !== undefined, endedAt !== undefined]);
    const save = async (revision: number, secondary: Json[]) => fx.call('PATCH', at(one, ''), { revision, definition: { ...one.definition, secondary } });
    const primary = ['primary', 'subscription_started', 'up', false, false];

    expect((await fx.refused('PATCH', at(one, ''), { revision: 1, definition: { ...one.definition, secondary: [projects, { ...viewed, event: 'never_sent' }] } })).paths).toEqual(['secondary.1.event']);
    await save(1, [{ ...projects, direction: 'down' }, viewed]);
    expect(await metrics()).toEqual([primary, ['secondary', 'project_created', 'down', false, false], ['secondary', 'paywall_viewed', 'up', true, false]]);
    // One that is taken out ends, and keeps what it has; put back, it goes on from then.
    await save(2, [viewed]);
    expect(await metrics()).toEqual([primary, ['secondary', 'project_created', 'down', false, true], ['secondary', 'paywall_viewed', 'up', true, false]]);
    await save(3, [viewed, projects]);
    expect(await metrics()).toEqual([primary, ['secondary', 'paywall_viewed', 'up', true, false], ['secondary', 'project_created', 'up', true, false]]);
  });

  it('starts one of two that are started at once on one key, and names it to the other', async () => {
    const [one, two] = [await fx.create({ name: 'First' }), await fx.create({ name: 'Second' })];
    const answers = await Promise.all([one, two].map((each) => asAdmin(h, 'POST', at(each, '/start'), { revision: 1 })));
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    const [won, lost] = answers[0]!.statusCode === 200 ? answers : answers.toReversed();
    expect(lost!.json().error).toMatchObject({ code: 'experiment_key_in_use', message: expect.stringContaining(won!.json().name) });
    expect(await h.ctx.db.select().from(analyticsExperimentRuns)).toHaveLength(1);
    // A key is used in one analytics database; another one has its own.
    await fx.call('POST', at(won!.json(), '/end'));
    await fx.start(answers[0] === won ? two : one);
  });

  it('holds the limits of EX-004, and those the operator sets', async () => {
    const limits = h.ctx.env.limits;
    const before = { ...limits };
    expect([limits.analyticsExperimentsMax, limits.analyticsExperimentsRunningMax]).toEqual([500, 20]);
    try {
      limits.analyticsExperimentsMax = 2;
      limits.analyticsExperimentsRunningMax = 1;
      const one = await fx.create();
      const two = await fx.call('POST', fx.experiments, fx.app(), 201);
      expect(await fx.refused('POST', fx.experiments, fx.app('other'))).toMatchObject({ status: 409, code: 'experiment_limit_reached', message: expect.stringContaining('2') });
      await fx.start(one);
      expect(await fx.refused('POST', at(two, '/start'), { revision: 1 })).toMatchObject({ status: 409, code: 'experiment_limit_reached' });
      await fx.call('POST', at(one, '/end'));
      await fx.start(two);
    } finally {
      Object.assign(limits, before);
    }
  });

  it('keeps the decision of each run when another begins', async () => {
    const one = await fx.running();
    const reason = 'Annual first brings more.';
    for (const [body, path] of [[{ decision: 'ship' }, 'variant'], [{ decision: 'ship', variant: 'nobody' }, 'variant'], [{ decision: 'ship', variant: 'control' }, 'variant'], [{ decision: 'none', variant: 'annual_first' }, 'variant']] as const) {
      expect(await fx.refused('POST', at(one, '/decide'), { reason, ...body })).toMatchObject({ status: 400, code: 'experiment_invalid', paths: [path] });
    }
    expect((await fx.refused('POST', at(one, '/decide'), { decision: 'none', reason: 'x'.repeat(1001) })).status).toBe(400);
    expect((await fx.read(one)).state).toBe('running');
    await fx.call('POST', at(one, '/decide'), { decision: 'ship', variant: 'annual_first', reason });
    await fx.start(one);
    const { run, runs } = await fx.read(one);
    expect(run).toMatchObject({ number: 2, decision: null });
    expect(runs).toMatchObject([{ number: 2 }, { number: 1, decision: { decision: 'ship', variant: 'annual_first', reason, decidedAt: expect.any(String), decidedBy: { kind: 'user' }, verdicts: [] } }]);
  });

  it('lists the running first, a page at a time, by state, by words and by what they read, with the splits that nobody measures', async () => {
    const one = await fx.create();
    const two = await fx.call('POST', fx.experiments, fx.app('checkout', { hypothesis: 'Fewer STEPS', primary: { kind: 'did', event: 'project_created', direction: 'up', smallest: 0.2 } }), 201);
    const three = await fx.call('POST', fx.experiments, fx.app('third', { name: '100%_sure' }), 201);
    const list = async (query = '') => fx.call('GET', `${fx.experiments}${query}`);
    const names = async (query: string) => (await list(query)).experiments.map(({ id }: Json) => id);
    expect((await list()).unmeasured).toEqual([{ configDatabase: fx.cfg, configDatabaseName: 'Mobile app', condition: CONDITION, name: 'Paywall split', key: 'paywall' }]);
    await fx.start(one);
    const all = await list();
    expect(all.unmeasured).toEqual([]);
    expect(all.experiments.map(({ id, state, run }: Json) => [id, state, run?.number])).toEqual([[one.id, 'running', 1], [three.id, 'draft', undefined], [two.id, 'draft', undefined]]);
    const first = await list('?limit=2');
    expect(await names(`?limit=2&cursor=${first.nextCursor}`)).toEqual([two.id]);
    expect((await list(`?limit=2&cursor=${first.nextCursor}`)).nextCursor).toBeNull();
    expect((await fx.refused('GET', `${fx.experiments}?cursor=abc`)).status).toBe(400);
    expect(await names('?state=running')).toEqual([one.id]);
    expect(await names('?query=steps')).toEqual([two.id]);
    expect(await names('?query=0%25_s')).toEqual([three.id]);
    // The dialogs of AN-056 and AN-059: those that run.
    expect(await names('?event=project_created')).toEqual([]);
    await fx.start(two);
    expect(await names('?event=project_created')).toEqual([two.id]);
    await fx.call('POST', at(two, '/decide'), { decision: 'none', reason: 'Nobody Came' });
    expect(await names('?event=project_created')).toEqual([]);
    expect(await names('?query=nobody%20came')).toEqual([two.id]);

    // A split that one variant has whole is over, and not one to measure.
    await fx.call('POST', at(one, '/end'));
    await fx.publish(template({ variants: [{ key: 'control', weight: 0 }, { key: 'annual_first', weight: 10_000 }] }));
    expect((await list()).unmeasured).toEqual([]);
  });

  it('deletes with the exact name, and never while it runs; the impact of the database names those running', async () => {
    const one = await fx.running();
    await fx.call('POST', fx.experiments, fx.app(), 201);
    const impact = await fx.call('GET', `${fx.base}/deletion-impact`);
    expect(impact).toMatchObject({ experiments: 2, runningExperiments: ['Paywall copy'], notice: expect.stringContaining('experiment') });
    const remove = (name: string) => `${at(one, '')}?confirm=${encodeURIComponent(name)}`;
    expect(await fx.refused('DELETE', remove('Paywall copy'))).toMatchObject(conflict);
    await fx.call('POST', at(one, '/end'));
    expect(await fx.refused('DELETE', remove('paywall copy'))).toMatchObject({ status: 400, code: 'confirmation_mismatch' });
    await fx.call('DELETE', remove('Paywall copy'));
    expect(await fx.refused('GET', at(one, ''))).toMatchObject({ status: 404, code: 'experiment_not_found' });
    expect(await h.ctx.db.select().from(analyticsExperimentRuns)).toEqual([]);
    expect((await fx.call('GET', fx.config)).activeVersion).toBe(1);
    await fx.call('DELETE', fx.base);
    expect(await h.ctx.db.select().from(analyticsExperiments)).toEqual([]);
  });

  it('refuses a window longer than what storage surely keeps (experiment_window_too_long)', async () => {
    const one = await fx.create({ window: { value: 7, unit: 'day' } });
    const keep = (maxAgeDays: number) => h.ctx.db.update(analyticsDatabases).set({ maxAgeDays, latenessDays: 1 }).where(eq(analyticsDatabases.id, fx.adb));
    const limits = h.ctx.env.limits;
    const before = { ...limits };
    try {
      limits.analyticsMaxAgeDaysMin = 1;
      limits.analyticsMaxEventsMin = 1;
      await keep(8);
      expect(await fx.refused('POST', at(one, '/start'), { revision: 1 })).toMatchObject({ status: 409, code: 'experiment_window_too_long' });
      // By what was measured: 30 events a day and room for 450 keep between 8 and 15 days.
      await keep(300);
      const sent = Array.from({ length: 30 }, () => ({ eventId: randomUUID(), timestamp: new Date().toISOString(), name: 'paywall_viewed', installationId: randomUUID(), platform: 'ios', app: { version: '1.0.0' }, sdk: { name: 'inlet-sdk', version: '0.6.0' } }));
      const batch = await fx.as(fx.publishable)('POST', `${fx.base}/batch`, { sentAt: new Date().toISOString(), events: sent });
      expect(batch.json(), batch.body).toMatchObject({ accepted: 30 });
      await h.ctx.db.update(analyticsDatabases).set({ maxEvents: 450 }).where(eq(analyticsDatabases.id, fx.adb));
      expect(await fx.refused('POST', at(one, '/start'), { revision: 1 })).toMatchObject({ code: 'experiment_window_too_long' });
      await h.ctx.db.update(analyticsDatabases).set({ maxEvents: 480 }).where(eq(analyticsDatabases.id, fx.adb));
      await fx.start(one);
    } finally {
      Object.assign(limits, before);
    }
  });

  it('gives each credential and role what the matrix of 7.1 does, and a publishable key nothing', { timeout: 60_000 }, async () => {
    const one = await fx.create();
    const roles = {
      viewer: await fx.member(fx.base, 'viewer'),
      creator: await fx.member(fx.base, 'creator'),
      secret: fx.as(fx.secret),
      publishable: fx.as(fx.publishable),
      stranger: await fx.member(fx.config, 'admin'),
    };
    const routes: [Method, string, Json | undefined, 'read' | 'write'][] = [
      ['GET', fx.experiments, undefined, 'read'],
      ['GET', at(one, ''), undefined, 'read'],
      ['GET', at(one, '/activity'), undefined, 'read'],
      ['POST', fx.experiments, fx.app('roles'), 'write'],
      ['PATCH', at(one, ''), { archived: false }, 'write'],
      ['POST', at(one, '/start'), { revision: 99 }, 'write'],
      ['POST', at(one, '/end'), undefined, 'write'],
      ['POST', at(one, '/decide'), { decision: 'none', reason: '' }, 'write'],
      ['POST', at(one, '/ship'), undefined, 'write'],
      ['POST', at(one, '/redraw'), { key: 'paywall_2' }, 'write'],
      ['DELETE', `${at(one, '')}?confirm=wrong`, undefined, 'write'],
    ];
    for (const [method, url, body, kind] of routes) {
      const status = async (who: keyof typeof roles) => (await roles[who](method, url, body)).statusCode;
      const label = `${method} ${url}`;
      expect(await status('publishable'), label).toBe(403);
      expect(await status('stranger'), label).toBe(404);
      const viewer = await roles.viewer(method, url, body);
      if (kind === 'write') expect([viewer.statusCode, viewer.json().error.code], label).toEqual([403, 'forbidden']);
      else expect(viewer.statusCode, label).toBe(200);
      for (const who of ['creator', 'secret'] as const) {
        const response = await roles[who](method, url, body);
        // The draft of the config database asks for its own role too, and this creator has none there.
        if (who === 'creator' && url.endsWith('/redraw')) expect(response.json().error.code, label).toBe('config_database_not_found');
        else expect([200, 201, 400, 409], `${who} ${label}: ${response.body}`).toContain(response.statusCode);
      }
    }
    // A key does everything, from the creation to the deletion, and is named in the activity.
    const key = async (method: Method, url: string, body?: Json) => {
      const response = await fx.as(fx.secret)(method, url, body);
      expect(response.statusCode, response.body).toBeLessThan(300);
      return response.json() as Json;
    };
    const two = await key('POST', fx.experiments, fx.app('by_key', { name: 'By key' }));
    await key('POST', at(two, '/start'), { revision: 1 });
    expect(await key('POST', at(two, '/decide'), { decision: 'ship', variant: 'b', reason: 'By a key.' })).toMatchObject({ run: { decision: { decidedBy: { kind: 'key', name: 'secret' } } } });
    expect((await key('GET', at(two, '/activity'))).activity[0].actor).toMatchObject({ kind: 'key', name: 'secret' });
    await key('DELETE', `${at(two, '')}?confirm=By%20key`);
  });

  it('hides the rules and the values of the split from who may not read the config database (EX-078)', async () => {
    const one = await fx.create();
    const reader = await fx.member(fx.base, 'creator');
    for (const act of ['', '/start', '/end']) {
      if (act) await fx.call('POST', at(one, act), { revision: 1 });
      const mine = await fx.read(one);
      expect(mine).toMatchObject({
        key: 'paywall',
        variants: split().variants,
        split: { configDatabaseName: 'Mobile app', name: 'Paywall split', rules: split().rules, values: [{ parameter: 'paywall_copy', live: false, variant: 'annual_first', value: 'Two months free' }] },
      });
      const theirs = await reader('GET', at(one, ''));
      expect(theirs.json()).toMatchObject({ key: 'paywall', variants: split().variants, split: null });
      for (const hidden of ['Two months free', 'paywall_copy', 'Mobile app', 'Paywall split', mine.salt ?? 'salt']) expect(theirs.body).not.toContain(hidden);
    }
    // Nor are its splits named to them, nor may they measure one.
    expect((await reader('GET', fx.experiments)).json().unmeasured).toEqual([]);
    expect((await reader('POST', fx.experiments, fx.definition())).json().error).toMatchObject({ code: 'experiment_invalid', details: [{ path: 'source.configDatabase' }] });
    // What is not of the split stays theirs to change.
    expect((await reader('PATCH', at(one, ''), { revision: 1, definition: { ...one.definition, name: 'Mine' } })).statusCode).toBe(200);
  });
});
