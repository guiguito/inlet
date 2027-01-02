import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import pg from 'pg';
import { E2E } from '../env';

/**
 * Experiments (Experiments PRD 5, 8.1), in a browser against the running server. The figures of a run are written in PostgreSQL as the
 * hourly pass would have written them: no spec waits for a window to close.
 */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const DAY = 86_400_000;
const SHOTS = process.env.EXPERIMENT_SHOTS;

const CONDITION = 'cnd_paywall';
const template = (weights = [5000, 5000]) => ({
  parameters: [{ key: 'paywall_copy', type: 'string', default: 'Go Pro', conditional: [{ condition: CONDITION, variant: 'annual_first', value: 'Two months free' }] }],
  conditions: [
    {
      id: CONDITION,
      name: 'Paywall copy split',
      kind: 'split',
      experiment: 'paywall',
      unit: 'installation',
      rules: [],
      variants: [
        { key: 'control', weight: weights[0] },
        { key: 'annual_first', weight: weights[1] },
      ],
    },
  ],
});

async function signIn(page: Page, email = E2E.adminEmail, password = E2E.adminPassword) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

async function ok(response: Awaited<ReturnType<APIRequestContext['get']>>): Promise<Json> {
  expect(response.ok(), `${response.url()}: ${await response.text()}`).toBe(true);
  return response.json();
}

/** A published split, an analytics database with three weeks of people who saw the paywall, and one in ten who subscribed. */
async function setup(request: APIRequestContext, people = 600) {
  await ok(await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } }));
  const projectId = (await ok(await request.post('/v1/projects', { data: { name: `Experiments ${randomUUID().slice(0, 8)}` } }))).id as string;
  const adb = (await ok(await request.post(`/v1/projects/${projectId}/analytics-databases`, { data: { name: 'Mobile usage', timezone: 'UTC' } }))).id as string;
  const cfg = (await ok(await request.post(`/v1/projects/${projectId}/config-databases`, { data: { name: 'Mobile app' } }))).id as string;
  const key = (await ok(await request.post(`/v1/projects/${projectId}/credentials`, { data: { type: 'publishable', label: 'app' } }))).secret as string;
  const publish = async (next: Json) => {
    const { revision } = await ok(await request.put(`/v1/config-databases/${cfg}/draft`, { data: { template: next } }));
    return ok(await request.post(`/v1/config-databases/${cfg}/publish`, { data: { revision } }));
  };
  await publish(template());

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
  return { projectId, adb, cfg, publish, base, definition, create, start, running: async (fields: Json = {}) => start(await create(fields)) };
}

type Seeded = { matured: [number, number]; converted: [number, number]; probability?: number; days?: number; crashed?: [number, number] };

/** What the pass would have written over `days` days: how each variant stands, and what it matured on each day. */
async function seed(experimentId: string, { matured, converted, probability = 0.6, days = 14, crashed = [5, 5] }: Seeded) {
  const client = new pg.Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await client.connect();
  try {
    const { rows } = await client.query('select id, frozen from analytics_experiment_runs where experiment_id = $1 order by number desc limit 1', [experimentId]);
    const run = rows[0] as { id: number; frozen: { metrics: { key: string; role: string }[]; variants: { key: string }[] } };
    await client.query(
      `update analytics_experiment_runs set started_at = now() - make_interval(days => $2), longest_ends_at = now() + interval '40 days', planned_units = 7600, read_at = now(), read_through = now() where id = $1`,
      [run.id, days + 9],
    );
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
      await client.query('insert into analytics_experiment_days (run_id, variant, day, enrolled, waiting, probability) values ($1,$2,$3,$4,$5,$6)', [run.id, variant.key, day(1), matured[v]! + 120, 120, probability]);
    }
  } finally {
    await client.end();
  }
}

const address = (adb: string, experiment?: string) => `/analytics-databases/${adb}?tab=insights&panel=experiments${experiment ? `&experiment=${experiment}` : ''}`;

/** Reaches a control by the keyboard alone, as somebody without a pointer does. */
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let presses = 0; presses < 250; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('The control cannot be reached with Tab.');
}

/** Both themes at a phone's and a desktop's width, when asked for. */
async function shoot(page: Page, name: string) {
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

test('journey 5.1: from a split to a started experiment in five questions, by the keyboard', async ({ page, request }) => {
  const { adb, cfg } = await setup(request);
  await signIn(page);

  // The empty panel says what an experiment is and lists the split that nobody measures.
  await page.goto(address(adb));
  await expect(page.getByText('No experiment yet')).toBeVisible();
  await expect(page.getByTestId('unmeasured-splits')).toContainText('Paywall copy split');
  await shoot(page, 'empty');

  await page.goto(`/config-databases/${cfg}?view=conditions`);
  await tabTo(page, page.getByRole('link', { name: 'Measure this split' }));
  await page.keyboard.press('Enter');
  for (const question of ['What are you testing?', 'Who counts, and from when?', 'What should get better, and by how much would it matter?', 'What must not get worse?', 'How long will it take?']) {
    await expect(page.getByRole('heading', { name: question })).toBeVisible();
  }
  await expect(page.getByTestId('split-summary')).toContainText('control 50%, annual_first 50%, by installation.');
  // EX-023: proposed where the application reports crashes.
  await expect(page.getByLabel('Kind of guardrail 1')).toHaveValue('crashFree');

  await tabTo(page, page.getByLabel('Name', { exact: true }));
  await page.keyboard.type('Paywall copy');
  await tabTo(page, page.getByLabel('Hypothesis (optional)'));
  await page.keyboard.type('Putting the annual plan first brings more subscriptions.');
  await tabTo(page, page.getByLabel('Activation event (optional)'));
  await page.keyboard.type('paywall_viewed');
  await tabTo(page, page.getByLabel('Event of the primary metric'));
  await page.keyboard.type('subscription_started');

  // The plan answers as it is written: the server's sentence, and three choices.
  await expect(page.getByTestId('plan-sentence')).toContainText('You need');
  await expect(page.getByTestId('plan-choices').getByRole('button')).toHaveCount(3);
  const figures = await page.getByTestId('plan-figures').textContent();
  await tabTo(page, page.getByLabel('Smallest difference, slider'));
  for (let i = 0; i < 20; i += 1) await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('plan-figures')).not.toHaveText(figures!);
  await tabTo(page, page.getByRole('button', { name: /^Two fifths/ }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /^Two fifths/ })).toHaveAttribute('aria-pressed', 'true');
  await shoot(page, 'editor');

  await tabTo(page, page.getByRole('button', { name: 'Save and start' }));
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Start Paywall copy?' });
  await expect(dialog).toContainText('fixed');
  await expect(page).toHaveURL(/experiment=aex_/);
  await shoot(page, 'start');
  await tabTo(page, dialog.getByRole('button', { name: 'Start', exact: true }));
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('experiment-verdict')).toContainText('No verdict yet');
  await expect(page.getByTestId('definition')).toContainText('paywall_viewed');

  // The split now shows its experiment.
  await page.goto(`/config-databases/${cfg}?view=conditions`);
  await expect(page.getByTestId('split-experiment')).toContainText('No verdict yet');
  await shoot(page, 'split');
});

test('a result: the verdict first, then the figures, a decision, and the draft that waits in the config database', async ({ page, request }) => {
  const { adb, cfg, running, base } = await setup(request, 120);
  const experiment = await running();
  await seed(experiment.id, { matured: [3900, 3900], converted: [200, 300] });
  await signIn(page);

  await page.goto(address(adb));
  const row = page.getByTestId(`experiment-row-${experiment.id}`);
  await expect(row).toContainText('Better.');
  await expect(row.getByRole('progressbar')).toBeVisible();
  await expect(row).toContainText('followed');
  await shoot(page, 'list');
  await row.getByRole('link', { name: 'Paywall copy' }).click();

  // The verdict is the largest text of the page, then what qualifies it, then the rest in the order of 8.1.
  const verdict = page.getByTestId('experiment-verdict');
  await expect(verdict).toContainText('Better.');
  const sizes = await page.locator('main *').evaluateAll((elements) => elements.filter((element) => element.childElementCount === 0 && element.textContent?.trim()).map((element) => parseFloat(getComputedStyle(element).fontSize)));
  expect(parseFloat(await verdict.evaluate((element) => getComputedStyle(element).fontSize))).toBeGreaterThan(Math.max(...sizes));
  const order = [verdict, page.getByTestId('range-note'), page.getByRole('heading', { name: 'Guardrails' }), page.getByTestId('secondary-metrics')];
  const tops = await Promise.all(order.map(async (one) => (await one.boundingBox())!.y));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  await expect(page.getByText(/significant|confident|winner/i)).toHaveCount(0);

  await expect(page.getByTestId('difference-chart')).toBeVisible();
  await expect(page.getByTestId('difference-table').getByRole('row')).toHaveCount(15);
  await page.getByRole('tab', { name: 'By day of enrolment' }).click();
  await expect(page.getByTestId('trend-table')).toBeVisible();
  await page.getByRole('tab', { name: 'Difference, day by day' }).click();
  await expect(page.getByRole('cell', { name: 'No harm seen' })).toBeVisible();
  await expect(page.getByTestId('secondary-metrics').getByRole('table')).toBeHidden();
  await page.getByText('To understand, not to decide').click();
  await expect(page.getByTestId('secondary-metrics').getByRole('table')).toBeVisible();
  await page.getByLabel('Group by').selectOption('platform');
  await expect(page.getByTestId('groups-table').first()).toContainText('ios');
  await expect(page.getByText('Differences between groups are often chance.')).toBeVisible();
  await shoot(page, 'experiment');

  // Publishing another split while it runs is said before it is done.
  const draft = await ok(await request.put(`/v1/config-databases/${cfg}/draft`, { data: { template: template([6000, 4000]) } }));
  expect(draft.revision).toBeGreaterThan(0);
  await page.goto(`/config-databases/${cfg}`);
  await page.getByRole('button', { name: 'Publish', exact: false }).first().click();
  await expect(page.getByTestId('experiment-warnings')).toContainText('Paywall copy');
  await shoot(page, 'publish-review');
  await page.keyboard.press('Escape');
  await ok(await request.put(`/v1/config-databases/${cfg}/draft`, { data: { template: template() } }));

  await page.goto(address(adb, experiment.id));
  await page.getByRole('button', { name: 'Decide' }).click();
  const decide = page.getByRole('dialog', { name: 'Decide' });
  await decide.getByRole('radio', { name: 'Ship annual_first' }).click();
  await decide.getByLabel('Why, in a line').fill('Half as many again subscribe.');
  await shoot(page, 'decide');
  await decide.getByRole('button', { name: 'Keep this decision' }).click();
  await expect(page.getByTestId('decision')).toContainText('Ship annual_first');
  await expect(page.getByTestId('decision')).toContainText('It said then: Better.');

  await page.getByRole('button', { name: 'Ship annual_first in the draft' }).click();
  const ship = page.getByRole('dialog');
  await expect(ship.getByTestId('ship-waiting')).toContainText('240 installations are still being followed');
  await expect(ship).toContainText('giving the winning value');
  await ship.getByRole('button', { name: 'Write it in the draft' }).click();
  await expect(ship.getByTestId('drafted')).toContainText('A draft waits');
  await ship.getByRole('link', { name: 'Review the draft and publish it' }).click();
  await expect(page).toHaveURL(new RegExp(`/config-databases/${cfg}`));
  const written = await ok(await request.get(`/v1/config-databases/${cfg}/draft`));
  expect(written.template.conditions[0].variants).toEqual([{ key: 'control', weight: 0 }, { key: 'annual_first', weight: 10_000 }]);
  await shoot(page, 'decided-draft');

  await page.goto(address(adb));
  await expect(page.getByRole('region', { name: 'Decided' })).toContainText('Half as many again subscribe.');
  expect((await ok(await request.get(`${base}/${experiment.id}`))).state).toBe('decided');

  // Reshuffle under a new key writes the draft too.
  await page.goto(address(adb, experiment.id));
  await page.getByRole('button', { name: 'Reshuffle' }).click();
  await page.getByLabel('New experiment key').fill('paywall_3');
  await page.getByRole('button', { name: 'Write it in the draft' }).click();
  await expect(page.getByTestId('drafted')).toContainText('paywall_3');
});

test('data that cannot be trusted, and the links to the funnel and the trend split by the key', async ({ page, request }) => {
  const { adb, running } = await setup(request, 120);
  const experiment = await running();
  await seed(experiment.id, { matured: [4890, 4120], converted: [250, 320], probability: 0.000001 });
  await signIn(page);
  await page.goto(address(adb, experiment.id));
  await expect(page.getByTestId('experiment-verdict')).toContainText('Do not read this result.');
  await expect(page.getByTestId('experiment-verdict')).toHaveCount(1);
  await expect(page.getByTestId('units-table')).toBeHidden();
  await shoot(page, 'untrusted');
  await page.getByText('The figures, not to be read').click();
  await expect(page.getByTestId('units-table')).toBeVisible();

  const explore = page.getByTestId('explore');
  await expect(explore).toContainText('Their figures differ');
  await explore.getByRole('link', { name: 'Trend split by paywall' }).click();
  await expect(page.getByTestId('split-descriptive')).toContainText('differ');
  await page.goBack();
  await page.getByText('The figures, not to be read').click();
  await page.getByRole('link', { name: 'Funnel split by paywall' }).click();
  await expect(page.getByLabel('Event of step 2')).toHaveValue('subscription_started');
  await expect(page.getByTestId('split-descriptive')).toContainText('its figures differ');
});

test('an event that a running experiment reads says so; a Viewer reads all and changes nothing; Slack is switched by kind', async ({ page, request }) => {
  const { adb, running, create } = await setup(request, 120);
  const experiment = await running();
  await seed(experiment.id, { matured: [60, 60], converted: [6, 7], days: 3 });
  const drafted = await create({ name: 'Onboarding order', source: { kind: 'app', key: 'onboarding', variants: [{ key: 'a', weight: 5000 }, { key: 'b', weight: 5000 }] }, control: 'a' });
  await signIn(page);

  await page.goto(address(adb, experiment.id));
  // Below the minimums there is no range and no verdict, and never "no harm seen".
  await expect(page.getByTestId('experiment-verdict')).toContainText('No verdict yet');
  await expect(page.getByText('No harm seen')).toHaveCount(0);
  await expect(page.getByRole('cell', { name: 'Not enough people yet' }).first()).toBeVisible();

  await page.goto(`/analytics-databases/${adb}?tab=insights&panel=events`);
  await page.getByRole('button', { name: 'Details of subscription_started' }).click();
  await page.getByRole('button', { name: 'Block' }).click();
  await expect(page.getByRole('dialog', { name: 'Block subscription_started?' }).getByTestId('event-experiments')).toContainText('Paywall copy');
  await page.getByRole('dialog', { name: 'Block subscription_started?' }).getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByTestId('event-experiments')).toContainText('Paywall copy');

  await page.goto(`/analytics-databases/${adb}?tab=settings&panel=general`);
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByTestId('deleted-experiments')).toContainText('Running now: Paywall copy.');
  await page.keyboard.press('Escape');

  await page.goto(`/analytics-databases/${adb}?tab=settings&panel=notifications`);
  await expect(page.getByRole('switch', { name: 'An experiment has a verdict' })).toBeChecked();
  await page.getByRole('switch', { name: 'A guardrail is harmed' }).click();
  await expect(page.getByRole('switch', { name: 'A guardrail is harmed' })).not.toBeChecked();
  await shoot(page, 'notifications');

  const { token } = await ok(await request.post(`/v1/analytics-databases/${adb}/invitations`, { data: { role: 'viewer' } }));
  const email = `viewer-${randomUUID()}@example.com`;
  await page.context().clearCookies();
  await ok(await page.request.post(`/v1/invitations/${token}/redeem`, { data: { email, password: 'a-long-enough-password' } }));
  await page.context().clearCookies();
  await signIn(page, email, 'a-long-enough-password');
  await page.goto(address(adb, experiment.id));
  await expect(page.getByTestId('experiment-verdict')).toBeVisible();
  await expect(page.getByRole('link', { name: 'CSV' })).toBeVisible();
  for (const name of ['Decide', 'End', 'Edit', 'Delete', 'Start']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await page.goto(address(adb, drafted.id));
  await expect(page.getByTestId('plan-sentence')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  await page.goto(address(adb));
  await expect(page.getByRole('button', { name: 'New experiment' })).toHaveCount(0);
});
