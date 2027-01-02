import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { analyticsExperimentRuns, analyticsExperiments, configDatabases, configVersions, notificationDeliveries } from '../../src/db/schema.js';
import { recordExperimentActivity } from '../../src/services/experiments/activity.js';
import { endOverdueRuns } from '../../src/services/experiments/runs.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { asAdmin } from '../setup/api.js';
import { CONDITION, copy, experimentSetup, split, template, type ExperimentFixture, type Json } from '../setup/experiments.js';

/** What ties a run to its split in Remote Config, and to the events it reads (Experiments PRD EX-010 to EX-012, EX-025, EX-041, EX-061, EX-070; Remote Config RC-130). */

const DAY = 86_400_000;
const WEIGHTS = { variants: [{ key: 'control', weight: 4000 }, { key: 'annual_first', weight: 6000 }] };

describe('the source of a run', () => {
  let h: Harness;
  let fx: ExperimentFixture;
  let server: http.Server;
  let webhook: string;
  let received: string[] = [];

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    h = await createHarness({ INLET_SLACK_WEBHOOK_ORIGINS: origin });
    webhook = `${origin}/services/T00EXAMPLE1/B00EXAMPLE2/example-webhook-secret-9xyz`;
  });
  afterAll(async () => {
    await h.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(async () => {
    await h.reset();
    received = [];
    fx = await experimentSetup(h);
  });
  const at = (one: Json, path: string) => `${fx.experiments}/${one.id}${path}`;
  const start = (one: Json) => fx.refused('POST', at(one, '/start'), { revision: one.revision });
  const reshuffle = () => fx.call('POST', `${fx.config}/draft/conditions/${CONDITION}/reshuffle`);
  const publishDraft = async () => fx.call('POST', `${fx.config}/publish`, { revision: (await fx.call('GET', `${fx.config}/draft`)).revision }, 201);
  const run = async (one: Json) => (await fx.runs(one)).at(-1)!;
  const kinds = async (one: Json) => (await fx.activity(one)).map(({ kind }) => kind);
  const publishedAt = async (number: number) => (await h.ctx.db.select({ at: configVersions.publishedAt }).from(configVersions).where(eq(configVersions.number, number)))[0]!.at;

  it('takes the key, the variants, the weights, the order, the unit and the salt of the active version', async () => {
    const variants = [{ key: 'z', weight: 1000 }, { key: 'control', weight: 7000 }, { key: 'b', weight: 2000 }];
    await fx.publish(template({ variants, unit: 'user', experiment: 'paywall_users' }, { conditional: [] }));
    const one = await fx.create({ unit: 'user' });
    // The draft has moved on, and the run does not read it.
    await fx.draft(template({ ...WEIGHTS, unit: 'user', experiment: 'later' }));
    await fx.start(one);
    const [{ template: active }] = (await h.ctx.db.select({ template: configVersions.template }).from(configVersions).where(eq(configVersions.number, 2))) as [{ template: Json }];
    expect(await run(one)).toMatchObject({ configVersion: 2, experimentKey: 'paywall_users', frozen: { key: 'paywall_users', unit: 'user', variants, salt: active.conditions[0].salt, control: 'control' } });
  });

  it('refuses a split that is not published, or with a variant of weight 0', async () => {
    const one = await fx.create();
    await fx.publish(template({ variants: [{ key: 'control', weight: 0 }, { key: 'annual_first', weight: 10_000 }] }));
    expect(await start(one)).toMatchObject({ status: 400, code: 'experiment_invalid', paths: ['source'] });
    await fx.publish({ parameters: [], conditions: [] });
    expect(await start(one)).toMatchObject({ status: 409, code: 'experiment_source_missing' });
    await fx.call('POST', `${fx.config}/unpublish`, { confirm: 'Mobile app' });
    expect(await start(one)).toMatchObject({ code: 'experiment_source_missing' });
    // One that is still a draft may be prepared, and its control is looked at once it is published.
    await fx.draft(template({ id: 'cnd_later' }, { conditional: [] }));
    const later = await fx.create({ source: { kind: 'split', configDatabase: fx.cfg, condition: 'cnd_later' }, control: 'nobody' });
    await publishDraft();
    expect(await start(later)).toMatchObject({ code: 'experiment_invalid', paths: ['control'] });
    await fx.call('DELETE', fx.config);
    expect(await start(one)).toMatchObject({ code: 'experiment_source_missing' });
  });

  it('refuses a key that an earlier version drew otherwise, and takes it after a redraw (experiment_key_reused)', async () => {
    const one = await fx.create();
    const reused = { status: 409, code: 'experiment_key_reused' };
    const others: Json[] = [
      WEIGHTS,
      { variants: [{ key: 'control', weight: 5000 }, { key: 'other', weight: 5000 }] },
      { variants: split().variants.toReversed() },
      { unit: 'user' },
    ];
    // Each against the same first version, whatever the last one was.
    for (const fields of others) {
      await fx.publish(template(fields, { conditional: [] }));
      const revised = { ...one, ...(fields.unit ? await fx.call('PATCH', at(one, ''), { revision: 1, definition: { ...one.definition, unit: 'user' } }) : {}) };
      expect(await start(revised), JSON.stringify(fields)).toMatchObject(reused);
    }
    await fx.publish(template());
    await fx.call('PATCH', at(one, ''), { revision: 2, definition: one.definition });
    const now = { ...one, revision: 3 };
    await reshuffle();
    await publishDraft();
    expect(await start(now)).toMatchObject(reused);

    await fx.call('POST', at(one, '/redraw'), { key: 'paywall_2' });
    await publishDraft();
    expect(await fx.start(now)).toMatchObject({ state: 'running', key: 'paywall_2' });

    // For a test the application assigns, an earlier run is what says it.
    const two = await fx.call('POST', fx.experiments, fx.app(), 201);
    await fx.start(two);
    await fx.end(two);
    const variants = [{ key: 'b', weight: 5000 }, { key: 'a', weight: 5000 }];
    const next = async (revision: number, source: Json) => fx.call('PATCH', at(two, ''), { revision, definition: { ...two.definition, source: { ...two.definition.source, ...source } } });
    // The order says nothing of a draw that Inlet does not make, and its weights are shares.
    await fx.start(await next(1, { variants: variants.map(({ key }) => ({ key, weight: 1 })) }));
    await fx.end(two);
    expect(await start(await next(2, { variants: [{ key: 'a', weight: 9000 }, { key: 'b', weight: 1000 }] }))).toMatchObject(reused);
    await fx.start(await next(3, { key: 'checkout_2', variants: [{ key: 'a', weight: 9000 }, { key: 'b', weight: 1000 }] }));
  });

  const changes: Record<string, { act: () => Promise<unknown>; reason: string; version: number | null }> = {
    weights: { act: () => fx.publish(template(WEIGHTS)), reason: 'split_changed', version: 2 },
    order: { act: () => fx.publish(template({ variants: split().variants.toReversed() })), reason: 'split_changed', version: 2 },
    'a variant': { act: () => fx.publish(template({ variants: [{ key: 'control', weight: 5000 }, { key: 'annual_first', weight: 2500 }, { key: 'c', weight: 2500 }] })), reason: 'split_changed', version: 2 },
    'the unit': { act: () => fx.publish(template({ unit: 'user' })), reason: 'split_changed', version: 2 },
    'the salt': { act: async () => (await reshuffle(), publishDraft()), reason: 'split_changed', version: 2 },
    'the key': { act: () => fx.publish(template({ experiment: 'paywall_2' })), reason: 'split_changed', version: 2 },
    'its removal': { act: () => fx.publish({ parameters: [], conditions: [] }), reason: 'split_changed', version: 2 },
    unpublish: { act: () => fx.call('POST', `${fx.config}/unpublish`, { confirm: 'Mobile app' }), reason: 'config_unpublished', version: null },
    'the deletion of the config database': { act: () => fx.call('DELETE', fx.config), reason: 'config_deleted', version: null },
  };
  it.each(Object.entries(changes))('ends the run at the instant of %s, in the same transaction, with the version and the cutoff', async (_what, { act, reason, version }) => {
    const one = await fx.running();
    await act();
    const ended = await run(one);
    expect(ended).toMatchObject({ endReason: reason, endedByVersion: version, finishedAt: null });
    expect(ended.cutoffAt).toEqual(ended.endedAt);
    if (version) expect(ended.endedAt).toEqual(await publishedAt(version));
    expect(await fx.read(one)).toMatchObject({ state: 'ended' });
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'ended', actor: { kind: 'user', name: expect.any(String) }, details: { reason, ...(version ? { version } : {}) } });
  });

  it('ends the run at the instant of a rollback, and not by one that changes nothing of it', async () => {
    await fx.publish(template({ ...WEIGHTS, experiment: 'paywall_2' }));
    const one = await fx.running();
    await fx.publish({ ...template({ ...WEIGHTS, experiment: 'paywall_2', name: 'Another name' }), parameters: [copy(), copy({ key: 'other', conditional: [] })] });
    expect(await kinds(one)).toEqual(['started', 'created']);
    await fx.call('POST', `${fx.config}/rollback`, { version: 1 }, 201);
    expect(await run(one)).toMatchObject({ endReason: 'split_changed', endedByVersion: 4, endedAt: await publishedAt(4) });
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'ended', actor: { kind: 'user' } });

    // By a key, which is named.
    await fx.start(one);
    const byKey = await fx.as(fx.secret)('POST', `${fx.config}/rollback`, { version: 2 });
    expect(byKey.statusCode, byKey.body).toBe(201);
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'ended', actor: { kind: 'key', name: 'secret' }, details: { version: 5 } });
  });

  it('leaves no publication without its effect: a start waits for the one that is under way, and the next one for the start', async () => {
    const one = await fx.create();
    // A publication that has written its version and not yet committed.
    let commit!: () => void;
    const held = new Promise<void>((resolve) => (commit = resolve));
    let written!: () => void;
    const ready = new Promise<void>((resolve) => (written = resolve));
    const publication = h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from config_drafts where config_database_id = ${fx.cfg} for update`);
      await tx.execute(sql`insert into config_versions (config_database_id, number, template, published_by_user_id, draft_revision, change_summary)
        select config_database_id, 2, jsonb_set(template, '{conditions,0,experiment}', '"paywall_2"'), published_by_user_id, draft_revision, change_summary from config_versions where number = 1`);
      await tx.update(configDatabases).set({ activeVersionNumber: 2 }).where(eq(configDatabases.id, fx.cfg));
      written();
      await held;
    });
    await ready;
    const starting = fx.start(one);
    expect(await Promise.race([starting, new Promise((resolve) => setTimeout(resolve, 300, 'waits'))])).toBe('waits');
    commit();
    await publication;
    expect(await starting).toMatchObject({ key: 'paywall_2', run: { configVersion: 2 } });

    // However a start and a publication fall, no run goes on under a draw that is no longer published.
    await fx.end(one);
    for (let round = 0; round < 6; round += 1) {
      const key = `race_${round}`;
      await fx.publish(template({ experiment: key }));
      const revision = await fx.draft(template({ experiment: `${key}_next` }));
      const answers = await Promise.all([asAdmin(h, 'POST', at(one, '/start'), { revision: 1 }), asAdmin(h, 'POST', `${fx.config}/publish`, { revision })]);
      expect(answers.map(({ statusCode }) => statusCode), answers.map(({ body }) => body).join()).toEqual([200, 201]);
      const last = await run(one);
      if (last.endedAt === null) expect(last.experimentKey).toBe(`${key}_next`);
      else expect(last).toMatchObject({ experimentKey: key, endReason: 'split_changed' });
      expect(last.endedAt === null || last.endedAt >= last.startedAt).toBe(true);
      if (last.endedAt === null) await fx.end(one);
    }
  });

  it('cuts off a run ended by hand whose units still wait, and lets one that is finished be', async () => {
    const one = await fx.running();
    await fx.end(one);
    const byHand = await run(one);
    expect(byHand.cutoffAt).toBeNull();
    const answer = await fx.publish(template(WEIGHTS));
    expect(answer.experimentWarnings).toEqual([{ experimentId: one.id, name: 'Paywall copy', effect: 'ends', message: expect.stringContaining('left out') }]);
    expect(await run(one)).toMatchObject({ endReason: 'hand', endedAt: byHand.endedAt, endedByVersion: null, cutoffAt: await publishedAt(2), finishedAt: null });
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'cut_off', actor: { kind: 'user' }, details: { version: 2 } });
    // Once is enough.
    expect((await fx.publish(template({ experiment: 'paywall_3' }))).experimentWarnings).toEqual([]);
    expect((await run(one)).cutoffAt).toEqual(await publishedAt(2));

    const two = await fx.running({ name: 'Finished' });
    await fx.end(two);
    await h.ctx.db.update(analyticsExperimentRuns).set({ finishedAt: new Date() }).where(eq(analyticsExperimentRuns.experimentId, two.id));
    expect((await fx.publish(template({ experiment: 'paywall_4' }))).experimentWarnings).toEqual([]);
    expect((await run(two)).cutoffAt).toBeNull();
    expect(await kinds(two)).toEqual(['ended', 'started', 'created']);
  });

  it('marks and does not end for a population, a value, a default, or a condition control falls to', async () => {
    const french = { id: 'cnd_french', name: 'French', kind: 'match', rules: [{ attribute: 'country', operator: 'in', value: ['FR'] }] };
    const own = copy().conditional;
    const one = await fx.running();
    const marks: [Json, string][] = [
      [template({ rules: [] }), 'population'],
      [template({ rules: [] }, { conditional: [{ ...own[0], value: 'Three months free' }] }), 'values'],
      [template({ rules: [] }, { default: 'Go further', conditional: [{ ...own[0], value: 'Three months free' }] }), 'values'],
      [{ parameters: [copy({ default: 'Go further', conditional: [{ ...own[0], value: 'Three months free' }, { condition: 'cnd_french', value: 'Passez Pro' }] })], conditions: [split({ rules: [] }), french] }, 'values'],
    ];
    for (const [index, [next, change]] of marks.entries()) {
      const { experimentWarnings } = await fx.publish(next);
      expect(experimentWarnings, change).toEqual([{ experimentId: one.id, name: 'Paywall copy', effect: 'marks', message: expect.any(String) }]);
      expect((await fx.activity(one))[0]).toMatchObject({ kind: 'source_changed', actor: { kind: 'user' }, run: 1, details: { change, version: index + 2 } });
    }
    expect(await run(one)).toMatchObject({ endedAt: null, cutoffAt: null });

    // Of one that has ended and still follows some, nothing says that it measures on.
    await fx.end(one);
    for (const next of [template({ rules: [] }), template()]) {
      const { experimentWarnings } = await fx.publish(next);
      expect(experimentWarnings).toEqual([{ experimentId: one.id, name: 'Paywall copy', effect: 'marks', message: expect.stringContaining('has ended') }]);
      expect(experimentWarnings[0].message).not.toMatch(/goes on|measures/);
    }
  });

  it('warns of each before, in the validation, the difference and the answer, without the name to who may not read the experiment', async () => {
    const one = await fx.running();
    const editor = await fx.member(fx.config, 'creator');
    const named = [{ experimentId: one.id, name: 'Paywall copy', effect: 'ends', message: expect.stringContaining('Paywall copy') }];
    const unnamed = [{ experimentId: null, name: null, effect: 'ends', message: expect.not.stringContaining('Paywall copy') }];
    const validate = `${fx.config}/draft/validate`;
    expect((await fx.call('POST', validate)).experimentWarnings).toEqual([]);

    const revision = await fx.draft(template(WEIGHTS));
    expect((await fx.call('POST', validate)).experimentWarnings).toEqual(named);
    expect((await fx.call('GET', `${fx.config}/diff`)).experimentWarnings).toEqual(named);
    expect((await editor('POST', validate)).json().experimentWarnings).toEqual(unnamed);
    expect((await editor('GET', `${fx.config}/diff`)).json().experimentWarnings).toEqual(unnamed);
    // Between two that are not what is published, nothing would happen.
    expect((await fx.call('GET', `${fx.config}/diff?from=draft&to=active`)).experimentWarnings).toEqual([]);
    expect((await fx.call('GET', `${fx.config}/deletion-impact`)).experimentWarnings).toEqual(named);
    expect((await fx.read(one)).state).toBe('running');

    const published = await editor('POST', `${fx.config}/publish`, { revision });
    expect(published.json(), published.body).toMatchObject({ created: true, experimentWarnings: unnamed });
    expect((await fx.call('POST', `${fx.config}/publish`, { revision })).experimentWarnings).toEqual([]);
    expect(await fx.read(one)).toMatchObject({ state: 'ended', run: { endedByVersion: 2 } });

    // A rollback, and an unpublication.
    await fx.publish(template({ experiment: 'again' }));
    await fx.start(one);
    expect((await fx.call('GET', `${fx.config}/diff?from=active&to=2`)).experimentWarnings).toEqual(named);
    expect((await fx.call('POST', `${fx.config}/rollback`, { version: 2 }, 201)).experimentWarnings).toEqual(named);
    await fx.publish(template({ experiment: 'once_more' }));
    await fx.start(one);
    expect((await fx.call('POST', `${fx.config}/unpublish`, { confirm: 'Mobile app' })).experimentWarnings).toEqual(named);
  });

  it('ends the metric whose event was deleted or blocked, and the run when it is the primary metric or the activation', async () => {
    const block = (name: string) => fx.call('PUT', `${fx.base}/events/${name}/blocked`, { blocked: true });
    const remove = (name: string) => fx.call('DELETE', `${fx.base}/events/${name}?confirm=${name}`);
    const metric = (event: string) => ({ kind: 'did', event, direction: 'up' });
    await fx.know('a', 'b');
    const one = await fx.running({ activation: { event: 'paywall_viewed' }, secondary: [metric('a')], guardrails: [metric('b')] });
    await block('a');
    await remove('b');
    await block('purchase_completed');
    const ended = (await run(one)).frozen.metrics.map(({ role, endedAt }) => [role, endedAt !== undefined]);
    expect(ended).toEqual([['primary', false], ['guardrail', true], ['secondary', true]]);
    expect((await fx.activity(one)).slice(0, 2)).toMatchObject([{ kind: 'metric_ended', actor: { kind: 'user' }, details: { event: 'b', how: 'deleted' } }, { kind: 'metric_ended', actor: { kind: 'user' }, details: { event: 'a', how: 'blocked' } }]);
    expect(await run(one)).toMatchObject({ endedAt: null });

    // The activation: who was followed to the end by then still counts, since the events are there.
    await block('paywall_viewed');
    const blocked = await run(one);
    expect(blocked).toMatchObject({ endReason: 'event_blocked', finishedAt: null });
    expect(blocked.cutoffAt).toEqual(blocked.endedAt);
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'ended', actor: { kind: 'user' }, details: { reason: 'event_blocked', event: 'paywall_viewed' } });

    // The primary metric, deleted with its data: nobody more.
    const two = await fx.call('POST', fx.experiments, fx.app(), 201);
    await fx.start(two);
    await remove('subscription_started');
    const deleted = await run(two);
    expect(deleted).toMatchObject({ endReason: 'event_deleted', cutoffAt: deleted.endedAt, finishedAt: deleted.endedAt });
    expect((await fx.read(two)).state).toBe('ended');
    expect((await fx.activity(two))[0]).toMatchObject({ kind: 'ended', actor: { kind: 'user' }, details: { reason: 'event_deleted', event: 'subscription_started' } });

    // Of a run that had ended and still followed some.
    const three = await fx.call('POST', fx.experiments, fx.app('third', { primary: { ...metric('project_created'), smallest: 0.2 } }), 201);
    await fx.start(three);
    await fx.end(three);
    await remove('project_created');
    const waited = await run(three);
    expect(waited).toMatchObject({ endReason: 'hand', cutoffAt: waited.finishedAt, finishedAt: expect.any(Date) });
    expect((await fx.activity(three))[0]).toMatchObject({ kind: 'cut_off', actor: { kind: 'user' }, details: { event: 'project_created', how: 'deleted' } });
  });

  it('ships a variant into the draft at 100% with the others at 0, population, values and salt kept, and publishes nothing', async () => {
    const one = await fx.running();
    const before = (await fx.call('GET', `${fx.config}/draft`)) as Json;
    expect(await fx.refused('POST', at(one, '/ship'))).toMatchObject({ status: 409, code: 'experiment_state_conflict' });
    await fx.decide(one, { decision: 'ship', variant: 'annual_first', reason: 'Better.' });
    const shipped = await fx.call('POST', at(one, '/ship'));
    expect(shipped).toEqual({ configDatabaseId: fx.cfg, revision: before.revision + 1, condition: { ...before.template.conditions[0], variants: [{ key: 'control', weight: 0 }, { key: 'annual_first', weight: 10_000 }] } });
    const after = await fx.call('GET', `${fx.config}/draft`);
    expect(after.template).toEqual({ parameters: before.template.parameters, conditions: [shipped.condition] });
    expect([after.problems, (await fx.call('GET', fx.config)).activeVersion]).toEqual([[], 1]);
    expect((await run(one)).cutoffAt).toBeNull();
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'shipped', details: { variant: 'annual_first', revision: shipped.revision } });
    // Publishing it, which is somebody's act, leaves out whoever still waited.
    await publishDraft();
    expect((await run(one)).cutoffAt).toEqual(await publishedAt(2));

    await fx.publish(template({ experiment: 'paywall_2' }));
    await fx.start(one);
    await fx.decide(one, { decision: 'control', reason: '' });
    expect((await fx.call('POST', at(one, '/ship'))).condition.variants).toEqual([{ key: 'control', weight: 10_000 }, { key: 'annual_first', weight: 0 }]);
    // Neither without a conclusion, nor where the draft no longer has the split or the application assigns.
    await fx.draft({ parameters: [], conditions: [] });
    expect(await fx.refused('POST', at(one, '/ship'))).toMatchObject({ status: 409, code: 'experiment_source_missing' });
    const two = await fx.call('POST', fx.experiments, fx.app(), 201);
    await fx.start(two);
    await fx.decide(two, { decision: 'ship', variant: 'b', reason: '' });
    expect(await fx.refused('POST', at(two, '/ship'))).toMatchObject({ code: 'experiment_source_missing' });
  });

  it('looks at the experiment again once it holds the draft, before it ships or redraws', async () => {
    const meanwhile = async (act: () => Promise<unknown>, url: string, body?: Json) => {
      let asked!: Promise<{ statusCode: number; json: () => Json }>;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select 1 from config_drafts where config_database_id = ${fx.cfg} for update`);
        asked = asAdmin(h, 'POST', url, body);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await act();
      });
      const answer = await asked;
      return [answer.statusCode, answer.json().error?.code];
    };
    const decided = async () => {
      const one = await fx.running();
      await fx.decide(one, { decision: 'ship', variant: 'annual_first', reason: '' });
      return one;
    };
    const { revision } = await fx.call('GET', `${fx.config}/draft`);
    const remove = (one: Json) => fx.call('DELETE', `${at(one, '')}?confirm=Paywall%20copy`);
    const one = await decided();
    expect(await meanwhile(() => h.ctx.db.update(analyticsExperiments).set({ state: 'running' }).where(eq(analyticsExperiments.id, one.id)), at(one, '/ship'))).toEqual([409, 'experiment_state_conflict']);
    await h.ctx.db.update(analyticsExperiments).set({ state: 'decided' }).where(eq(analyticsExperiments.id, one.id));
    expect(await meanwhile(() => remove(one), at(one, '/ship'))).toEqual([404, 'experiment_not_found']);
    const two = await fx.create();
    expect(await meanwhile(() => remove(two), at(two, '/redraw'), { key: 'paywall_b' })).toEqual([404, 'experiment_not_found']);
    expect((await fx.call('GET', `${fx.config}/draft`)).revision).toBe(revision);
  });

  it('redraws with a new salt and a new key, which is refused when a version or another split has it', async () => {
    const one = await fx.create();
    await fx.publish({ parameters: [copy()], conditions: [split(), split({ id: 'cnd_other', name: 'Other', experiment: 'taken' })] });
    await fx.publish({ parameters: [copy()], conditions: [split({ experiment: 'old_name' })] });
    const revision = await fx.draft({ parameters: [copy()], conditions: [split({ experiment: 'old_name' }), split({ id: 'cnd_new', name: 'New', experiment: 'drafted' })] });
    const before = (await fx.call('GET', `${fx.config}/draft`)).template.conditions as Json[];
    for (const key of ['paywall', 'taken', 'old_name', 'drafted']) expect(await fx.refused('POST', at(one, '/redraw'), { key }), key).toMatchObject({ status: 409, code: 'experiment_key_reused' });
    const two = await fx.call('POST', fx.experiments, fx.app('by_the_app'), 201);
    await fx.start(two);
    expect(await fx.refused('POST', at(one, '/redraw'), { key: 'by_the_app' })).toMatchObject({ code: 'experiment_key_reused' });
    expect((await fx.refused('POST', at(one, '/redraw'), { key: 'no spaces' })).status).toBe(400);

    const redrawn = await fx.call('POST', at(one, '/redraw'), { key: 'paywall_b' });
    expect(redrawn).toEqual({ configDatabaseId: fx.cfg, revision: revision + 1, condition: { ...before[0], experiment: 'paywall_b', salt: expect.stringMatching(/^\w{16}$/) } });
    expect(redrawn.condition.salt).not.toBe(before[0]!.salt);
    expect((await fx.call('GET', fx.config)).activeVersion).toBe(3);
    expect((await fx.activity(one))[0]).toMatchObject({ kind: 'redrawn', details: { key: 'paywall_b' } });
    expect(await fx.refused('POST', at(two, '/redraw'), { key: 'x' })).toMatchObject({ code: 'experiment_source_missing' });
  });

  it('says of a harmed guardrail what can still be done: of a run that has ended, only to see what', async () => {
    await fx.call('PATCH', `${fx.base}/slack-notifications`, { webhookUrl: webhook, enabled: true });
    const one = await fx.running();
    const harmed = async () => {
      received = [];
      await recordExperimentActivity(h.ctx.db, { experimentId: one.id, runId: (await run(one)).id }, 'guardrail_harmed', { metric: 'x' });
      await runNotificationBatch(h.ctx, { paceMs: 0 });
      expect(received).toHaveLength(1);
      return received[0]!;
    };
    expect(await harmed()).toContain('See what, and whether to end it.');
    await fx.end(one);
    const over = await harmed();
    expect(over).toContain('Paywall copy harms something it must not. See what.');
    expect(over).not.toContain('end it');
  });

  it('announces an end by a publication or by its duration, as a kind that can be switched off, without a figure or a name of a variant', async () => {
    const slack = `${fx.base}/slack-notifications`;
    const all = { analytics_data_health: true, experiment_verdict: true, experiment_untrusted: true, experiment_guardrail: true, experiment_ended: true };
    expect((await fx.call('GET', slack)).analyticsKinds).toEqual(all);
    await fx.call('PATCH', slack, { webhookUrl: webhook, enabled: true });
    const deliver = async () => (received = [], await runNotificationBatch(h.ctx, { paceMs: 0 }), received.filter((text) => !text.includes('Config published')));
    const hidden = ['annual_first', 'control', 'subscription_started', 'paywall'];

    const one = await fx.running({ name: 'Annual <plan> first' });
    await fx.publish(template(WEIGHTS));
    const [message, ...more] = await deliver();
    expect(more).toEqual([]);
    expect(message).toContain('Annual &lt;plan&gt; first has ended');
    expect(message).toContain('Usage');
    expect(message).toContain(`/analytics-databases/${fx.adb}?tab=insights&panel=experiments&experiment=${one.id}|Open in Inlet>`);
    for (const word of hidden) expect(message).not.toContain(word);

    // By its duration too; by a hand, a decision or an event that went, nobody is told: who did it knows.
    const now = Date.now();
    h.ctx.now = () => now - 3 * DAY;
    const two = await fx.call('POST', fx.experiments, fx.app('longest', { longestDays: 1 }), 201);
    await fx.start(two);
    await endOverdueRuns(h.ctx, now);
    expect(await deliver()).toEqual([expect.stringContaining('longest duration')]);
    h.ctx.now = Date.now;
    await fx.start({ ...two });
    await fx.end(two);
    expect(await deliver()).toEqual([]);

    // Switched off, before it is queued or after.
    await fx.publish(template({ experiment: 'paywall_2' }));
    await fx.start(one);
    await fx.publish(template({ experiment: 'paywall_3' }));
    expect(await fx.call('PATCH', slack, { analyticsKinds: { experiment_ended: false } })).toMatchObject({ analyticsKinds: { ...all, experiment_ended: false } });
    expect(await deliver()).toEqual([]);
    await fx.start(one);
    await fx.publish(template({ experiment: 'paywall_4' }));
    expect(await h.ctx.db.select().from(notificationDeliveries).where(eq(notificationDeliveries.status, 'pending'))).toEqual([]);
    expect(await fx.refused('PATCH', `${fx.config}/slack-notifications`, { analyticsKinds: { experiment_ended: false } })).toMatchObject({ status: 400, paths: ['analyticsKinds'] });
  });
});
