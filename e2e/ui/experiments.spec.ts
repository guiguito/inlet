import { expect, test } from '@playwright/test';
import { address, ok, seed, setup, shoot, signIn, signInAs, tabTo, template } from './experiments-data';

/**
 * Experiments (Experiments PRD 5, 8.1), in a browser against the running server. The figures of a run are written in PostgreSQL as the
 * hourly pass would have written them: no spec waits for a window to close.
 */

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
  const order = [verdict, page.getByTestId('range-note'), page.getByRole('heading', { name: 'Guardrails' }), page.getByTestId('secondary-metrics'), page.getByRole('heading', { name: 'Who is counted' })];
  const tops = await Promise.all(order.map(async (one) => (await one.boundingBox())!.y));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  await expect(page.getByText(/significant|confident|winner/i)).toHaveCount(0);

  await expect(page.getByTestId('difference-chart')).toBeVisible();
  await expect(page.getByTestId('difference-table').getByRole('row')).toHaveCount(15);
  await page.getByRole('tab', { name: 'By day of enrolment' }).click();
  await expect(page.getByTestId('trend-table')).toBeVisible();
  await page.getByRole('tab', { name: 'Difference, day by day' }).click();
  await expect(page.getByText('No harm seen').locator('visible=true')).toBeVisible();
  await expect(page.getByTestId('secondary-metrics').getByText('How many paywall_viewed')).toBeHidden();
  await page.getByText('To understand, not to decide').click();
  await expect(page.getByTestId('secondary-metrics').getByText('How many paywall_viewed')).toBeVisible();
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
  await expect(page.getByText('Not enough people yet').locator('visible=true').first()).toBeVisible();

  await page.goto(`/analytics-databases/${adb}?tab=insights&panel=events`);
  await page.getByRole('button', { name: 'Details of subscription_started' }).click();
  await page.getByRole('button', { name: 'Block' }).click();
  await expect(page.getByRole('dialog', { name: 'Block subscription_started?' }).getByTestId('event-experiments')).toContainText('Experiments that still read it: Paywall copy.');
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

  await signInAs(page, request, `analytics-databases/${adb}`, 'viewer');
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
