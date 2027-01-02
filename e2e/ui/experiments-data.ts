import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import pg from 'pg';
import { E2E } from '../env';

/** What the specs of experiments share: a project with a published split and some past, and the figures of a run as the hourly pass writes them. */

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const DAY = 86_400_000;
const SHOTS = process.env.EXPERIMENT_SHOTS;

export const CONDITION = 'cnd_paywall';
export const template = (weights = [5000, 5000], keys = ['control', 'annual_first']) => ({
  parameters: [{ key: 'paywall_copy', type: 'string', default: 'Go Pro', conditional: [{ condition: CONDITION, variant: 'annual_first', value: 'Two months free' }] }],
  conditions: [
    {
      id: CONDITION,
      name: 'Paywall copy split',
      kind: 'split',
      experiment: 'paywall',
      unit: 'installation',
      rules: [],
      variants: keys.map((key, at) => ({ key, weight: weights[at] })),
    },
  ],
});

export async function signIn(page: Page, email = E2E.adminEmail, password = E2E.adminPassword) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

export async function ok(response: Awaited<ReturnType<APIRequestContext['get']>>): Promise<Json> {
  expect(response.ok(), `${response.url()}: ${await response.text()}`).toBe(true);
  return response.json();
}

/** A published split, an analytics database with three weeks of people who saw the paywall, and one in ten who subscribed. */
export async function setup(request: APIRequestContext, people = 600, split = template()) {
  await ok(await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } }));
  const projectId = (await ok(await request.post('/v1/projects', { data: { name: `Experiments ${randomUUID().slice(0, 8)}` } }))).id as string;
  const adb = (await ok(await request.post(`/v1/projects/${projectId}/analytics-databases`, { data: { name: 'Mobile usage', timezone: 'UTC' } }))).id as string;
  const cfg = (await ok(await request.post(`/v1/projects/${projectId}/config-databases`, { data: { name: 'Mobile app' } }))).id as string;
  const key = (await ok(await request.post(`/v1/projects/${projectId}/credentials`, { data: { type: 'publishable', label: 'app' } }))).secret as string;
  const publish = async (next: Json) => {
    const { revision } = await ok(await request.put(`/v1/config-databases/${cfg}/draft`, { data: { template: next } }));
    return ok(await request.post(`/v1/config-databases/${cfg}/publish`, { data: { revision } }));
  };
  await publish(split);

  const events: Json[] = [];
  for (let n = 0; n < people; n += 1) {
    const installationId = randomUUID();
    const sessionId = randomUUID();
    const at = Date.now() - (10 + (n % 14)) * DAY;
    const event = (name: string, offset: number, params?: Json) => ({
      eventId: randomUUID(),
      timestamp: new Date(at + offset).toISOString(),
      name,
      installationId,
      sessionId,
      platform: n % 2 ? 'ios' : 'android',
      app: { version: '1.5.0' },
      sdk: { name: 'inlet-sdk', version: '0.6.0' },
      ...(params ? { params } : {}),
    });
    events.push(event('app_started', 0, { crashReporting: true }), event('paywall_viewed', 1000));
    if (n % 10 === 0) events.push(event('subscription_started', 2000, { amount: 30 }));
  }
  for (let at = 0; at < events.length; at += 100) {
    const post = () => request.post(`/v1/analytics-databases/${adb}/batch`, { headers: { authorization: `Bearer ${key}` }, data: { sentAt: new Date().toISOString(), events: events.slice(at, at + 100) } });
    let batch = await post();
    // A server just started answers 503 for two seconds after its event store becomes ready.
    for (let attempt = 0; batch.status() === 503 && attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      batch = await post();
    }
    await ok(batch);
  }
  const base = `/v1/analytics-databases/${adb}/experiments`;
  const definition = (fields: Json = {}): Json => ({
    name: 'Paywall copy',
    hypothesis: 'Putting the annual plan first brings more subscriptions.',
    source: { kind: 'split', configDatabase: cfg, condition: CONDITION },
    control: 'control',
    activation: { event: 'paywall_viewed' },
    primary: { kind: 'did', event: 'subscription_started', direction: 'up', smallest: 0.4 },
    guardrails: [{ kind: 'crashFree', direction: 'up' }],
    secondary: [{ kind: 'count', event: 'paywall_viewed', direction: 'up' }],
    ...fields,
  });
  const create = async (fields: Json = {}) => ok(await request.post(base, { data: definition(fields) }));
  const start = async (one: Json) => ok(await request.post(`${base}/${one.id}/start`, { data: { revision: one.revision } }));
  const read = async (one: Json) => ok(await request.get(`${base}/${one.id}`));
  const end = async (one: Json) => ok(await request.post(`${base}/${one.id}/end`, { data: { run: (await read(one)).run.number } }));
  const edit = async (one: Json, fields: Json) => ok(await request.patch(`${base}/${one.id}`, { data: { revision: (await read(one)).revision, definition: definition(fields) } }));
  return { projectId, adb, cfg, publish, base, definition, create, start, end, read, edit, running: async (fields: Json = {}) => start(await create(fields)) };
}

/** Each list has a figure for each variant, in the order of the draw. */
type Seeded = { matured: number[]; converted: number[]; probability?: number; days?: number; crashed?: number[]; knownBefore?: number; waiting?: number; planned?: number; interrupted?: [from: number, to: number]; finished?: boolean };

/** What the pass would have written over `days` days: how each variant stands, and what it matured on each day. */
export async function seed(experimentId: string, { matured, converted, probability = 0.6, days = 14, crashed = matured.map(() => 5), knownBefore = 0, waiting = 120, planned = 7600, interrupted, finished = false }: Seeded) {
  const client = new pg.Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await client.connect();
  try {
    const { rows } = await client.query('select id, frozen from analytics_experiment_runs where experiment_id = $1 order by number desc limit 1', [experimentId]);
    const run = rows[0] as { id: number; frozen: { metrics: { key: string; role: string }[]; variants: { key: string }[] } };
    await client.query(
      `update analytics_experiment_runs set started_at = now() - make_interval(days => $2), longest_ends_at = now() + interval '40 days', planned_units = $3, read_at = now(), read_through = now(), finished_at = case when $4 then now() end where id = $1`,
      [run.id, days + 9, planned, finished],
    );
    // Seeded again, as by a later pass.
    for (const table of ['figures', 'days', 'interruptions']) await client.query(`delete from analytics_experiment_${table} where run_id = $1`, [run.id]);
    const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
    for (const [v, variant] of run.frozen.variants.entries()) {
      for (let d = 1; d <= days; d += 1) {
        const ago = days - d + 1;
        const share = (total: number) => Math.floor((total * d) / days) - Math.floor((total * (d - 1)) / days);
        for (const metric of run.frozen.metrics) {
          const units = share(matured[v]!);
          const sum = metric.role === 'primary' ? share(converted[v]!) : metric.role === 'guardrail' ? units - share(crashed[v]!) : share(matured[v]! * 2);
          const squares = metric.role === 'secondary' ? sum * 3 : sum;
          const groups: [string, string, number][] = [['all', '', 1], ['platform', 'ios', 0.5], ['platform', 'android', 0.5], ['enrolledOn', day(ago + 9), 1]];
          for (const [segment, value, part] of groups) {
            await client.query('insert into analytics_experiment_figures (run_id, metric, variant, segment, value, day, units, sum, squares, raw_sum) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8)', [
              run.id, metric.key, variant.key, segment, value, day(ago), Math.round(units * part), Math.round(sum * part), Math.round(squares * part),
            ]);
          }
        }
      }
      await client.query('insert into analytics_experiment_days (run_id, variant, day, enrolled, waiting, probability, known_before) values ($1,$2,$3,$4,$5,$6,$7)', [run.id, variant.key, day(1), matured[v]! + waiting, waiting, probability, knownBefore]);
    }
    if (interrupted) await client.query("insert into analytics_experiment_interruptions (run_id, reason, from_at, to_at) values ($1, 'store_away', now() - make_interval(days => $2), now() - make_interval(days => $3))", [run.id, interrupted[0], interrupted[1]]);
  } finally {
    await client.end();
  }
}

export const address = (adb: string, experiment?: string) => `/analytics-databases/${adb}?tab=insights&panel=experiments${experiment ? `&experiment=${experiment}` : ''}`;

/** Reaches a control by the keyboard alone, as somebody without a pointer does. */
export async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let presses = 0; presses < 250; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('The control cannot be reached with Tab.');
}

/** Both themes at a phone's and a desktop's width, when asked for. */
export async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  const size = page.viewportSize()!;
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${SHOTS}/${name}-${width}-${colorScheme}.png`, fullPage: true });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${name} at ${width} scrolls sideways`).toBeLessThanOrEqual(0);
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(size);
}

/** Somebody invited to one database and to nothing else, signed in. */
export async function signInAs(page: Page, request: APIRequestContext, database: string, role: 'viewer' | 'creator') {
  const { token } = await ok(await request.post(`/v1/${database}/invitations`, { data: { role } }));
  const email = `${role}-${randomUUID()}@example.com`;
  await page.context().clearCookies();
  await ok(await page.request.post(`/v1/invitations/${token}/redeem`, { data: { email, password: 'a-long-enough-password' } }));
  await page.context().clearCookies();
  await signIn(page, email, 'a-long-enough-password');
}
