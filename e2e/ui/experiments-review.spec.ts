import { expect, test, type Page } from '@playwright/test';
import { address, ok, seed, setup, shoot, signIn, signInAs, template } from './experiments-data';

/** Experiments where more than one person, run, variant or database is in play, and where something is refused. */

const THREE = ['control', 'annual_first', 'monthly_first'];

/** What a browser does when its connection comes back: whatever is over five seconds old is read again behind the page. */
async function readAgainBehind(page: Page) {
  await page.waitForTimeout(5_200);
  const answer = page.waitForResponse((response) => /\/experiments\/aex_\w+$/.test(response.url()));
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
  });
  await answer;
}

test('an edit never erases what somebody else saved meanwhile: it is refused, read again, and what was typed stays', async ({ page, request }) => {
  const { adb, create, read, edit } = await setup(request, 20);
  const one = await create();
  await signIn(page);
  await page.goto(address(adb, one.id));
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  // Nothing typed: leaving asks nothing.
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Paywall copy');
  await page.getByRole('button', { name: 'Paywall copy' }).click();
  await expect(page.getByRole('heading', { name: 'Definition' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();

  await page.getByLabel('Name', { exact: true }).fill('Paywall words');
  await edit(one, { name: 'Paywall title', hypothesis: 'Somebody else thought again.' });
  await readAgainBehind(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('experiment-conflict')).toContainText('Somebody changed this experiment');
  expect(await read(one)).toMatchObject({ name: 'Paywall title', definition: { hypothesis: 'Somebody else thought again.' } });
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Paywall words');

  await page.getByRole('button', { name: 'Read it again' }).click();
  await expect(page.getByLabel('Hypothesis (optional)')).toHaveValue('Somebody else thought again.');
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Paywall words');
  await expect(page.getByTestId('experiment-merged')).toContainText('Name: Paywall title');
  await shoot(page, 'conflict');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paywall words' })).toBeVisible();
  expect(await read(one)).toMatchObject({ name: 'Paywall words', definition: { hypothesis: 'Somebody else thought again.' } });
});

test('a run that somebody started meanwhile fixes what was typed: it is said, and the rest can still be saved', async ({ page, request }) => {
  const { adb, create, start, read } = await setup(request, 20);
  const one = await create();
  await signIn(page);
  await page.goto(`${address(adb, one.id)}&edit=1`);
  await page.getByLabel('Name', { exact: true }).fill('Paywall words');
  await page.getByLabel('The smallest difference that matters, relative to control (%)').fill('7');
  await start(one);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('experiment-conflict')).toContainText('While a run goes on, primary cannot change');
  await page.getByRole('button', { name: 'Read it again' }).click();
  await expect(page.getByTestId('experiment-merged')).toContainText('Primary: Did subscription_started. Matters from 7% relative.');
  await expect(page.getByTestId('fixed-note')).toBeVisible();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paywall words' })).toBeVisible();
  expect(await read(one)).toMatchObject({ name: 'Paywall words', state: 'running', definition: { primary: { smallest: 0.4 } } });
});

test('what nobody touched is saved as it was read: a third, which the form shows as 33.33, neither stops an edit nor changes by one', async ({ page, request }) => {
  const { adb, create, start, read, definition } = await setup(request, 20);
  const fields = {
    window: { value: 36, unit: 'hour' },
    filters: [{ field: 'country', op: 'is', values: ['FR', 'BE'] }],
    primary: { kind: 'sum', event: 'subscription_started', param: 'amount', cap: 0.1 + 0.2, direction: 'up', smallest: 1 / 3 },
    source: { kind: 'app', key: 'thirds', variants: [{ key: 'a', weight: 3333 }, { key: 'b', weight: 6667 }] },
    control: 'b',
    longestDays: 30,
  };
  const [one, two] = [await create(fields), await create({ ...fields, name: 'Draft' })];
  await start(one);
  await signIn(page);
  await page.goto(`${address(adb, one.id)}&edit=1`);
  await page.getByLabel('Name', { exact: true }).fill('Renamed');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible();
  expect((await read(one)).definition).toEqual({ ...one.definition, name: 'Renamed' });

  // Beside an answer of the same question that did change too.
  await page.goto(`${address(adb, two.id)}&edit=1`);
  await expect(page.getByLabel('The smallest difference that matters, relative to b (%)')).toHaveValue('33.33');
  await page.getByLabel('Event of the primary metric').fill('paywall_viewed');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Definition' })).toBeVisible();
  expect((await read(two)).definition).toEqual({ ...two.definition, primary: { ...two.definition.primary, event: 'paywall_viewed' } });
  expect(definition().primary.smallest).toBe(0.4);
});

test('an experiment of new installations can be changed to count user IDs, which asks for no new installation', async ({ page, request }) => {
  const { adb, create, read } = await setup(request, 20);
  const one = await create({ source: { kind: 'app', key: 'fresh', variants: [{ key: 'a', weight: 1 }, { key: 'b', weight: 1 }] }, control: 'a', newInstallations: true });
  await signIn(page);
  await page.goto(`${address(adb, one.id)}&edit=1`);
  await page.getByLabel('Unit', { exact: true }).selectOption('user');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  expect((await read(one)).definition).toMatchObject({ unit: 'user', newInstallations: false });
});

test('a decision and an end are of the run on the screen, and never of one that somebody has started since', async ({ page, request }) => {
  const { adb, running, start, end, read } = await setup(request, 20);
  const one = await running();
  await seed(one.id, { matured: [3900, 3900], converted: [200, 300] });
  await signIn(page);
  await page.goto(address(adb, one.id));
  const again = async () => {
    await end(one);
    await start(await read(one));
  };
  await page.getByRole('button', { name: 'Decide' }).click();
  const decide = page.getByRole('dialog', { name: 'Decide' });
  await decide.getByRole('radio', { name: 'Ship annual_first' }).click();
  await again();
  await readAgainBehind(page);
  await expect(decide).toContainText('Better.');
  await decide.getByRole('button', { name: 'Keep this decision' }).click();
  await expect(decide).toContainText('the latest of this experiment is run 2');
  expect(await read(one)).toMatchObject({ state: 'running', run: { number: 2, decision: null } });
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'End', exact: true }).click();
  const ending = page.getByRole('dialog', { name: 'End Paywall copy?' });
  await expect(ending).toContainText('This ends run 2.');
  await again();
  await ending.getByRole('button', { name: 'End', exact: true }).click();
  await expect(page.getByText('the latest of this experiment is run 3')).toBeVisible();
  expect(await read(one)).toMatchObject({ state: 'running', run: { number: 3 } });
});

test('a publication that ends an experiment started during its review says so once it is done', async ({ page, request }) => {
  const { cfg, create, start } = await setup(request, 20);
  const one = await create();
  await ok(await request.put(`/v1/config-databases/${cfg}/draft`, { data: { template: template([6000, 4000]) } }));
  await signIn(page);
  await page.goto(`/config-databases/${cfg}`);
  await page.getByRole('button', { name: 'Publish', exact: false }).first().click();
  await expect(page.getByTestId('publish-review')).toBeVisible();
  await expect(page.getByTestId('experiment-warnings')).toHaveCount(0);
  await start(one);
  await page.getByRole('button', { name: 'Publish version 2' }).click();
  const done = page.getByRole('dialog', { name: 'Version 2 is published' });
  await expect(done.getByTestId('experiment-warnings')).toContainText('This ends "Paywall copy"');
  await done.getByRole('button', { name: 'Close' }).first().click();
  await expect(done).toBeHidden();
});

test('an ended run is shown, decided and shipped with the variants it measured, whatever was published or edited since', async ({ page, request }) => {
  const { adb, cfg, running, end, edit, publish } = await setup(request, 20);
  const one = await running();
  await end(one);
  await seed(one.id, { matured: [3900, 3900], converted: [200, 300], finished: true });
  const next = template([2000, 4000, 4000], ['monthly_first', 'control', 'annual_first']);
  next.conditions[0]!.experiment = 'paywall_2';
  await publish(next);
  await edit(one, { control: 'monthly_first', primary: { kind: 'did', event: 'paywall_viewed', direction: 'up', smallest: 0.07 } });
  await signIn(page);
  await page.goto(address(adb, one.id));

  await expect(page.getByTestId('experiment-verdict')).toContainText('than with control');
  await expect(page.getByTestId('units-table').getByRole('row', { name: /^control \(control\)/ })).toBeVisible();
  const definition = page.getByTestId('definition');
  await expect(definition).toContainText('control 50% (control), annual_first 50%');
  await expect(definition).toContainText('Did subscription_started. Matters from 40% relative.');
  await expect(definition).not.toContainText('paywall_2');
  await expect(page.getByTestId('definition-edited')).toContainText('the next run');
  await expect(page.getByRole('link', { name: 'Trend split by paywall', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Decide' }).click();
  const decide = page.getByRole('dialog', { name: 'Decide' });
  await expect(decide.getByRole('radio')).toHaveCount(3);
  await expect(decide.getByRole('radio', { name: 'Keep control' })).toBeVisible();
  await decide.getByRole('radio', { name: 'Ship annual_first' }).click();
  await decide.getByRole('button', { name: 'Keep this decision' }).click();
  await page.getByRole('button', { name: 'Ship annual_first in the draft' }).click();
  await page.getByRole('button', { name: 'Write it in the draft' }).click();
  await expect(page.getByTestId('drafted')).toContainText('A draft waits with annual_first at 100%.');
  const draft = await ok(await request.get(`/v1/config-databases/${cfg}/draft`));
  expect(draft.template.conditions[0].variants).toEqual([{ key: 'monthly_first', weight: 0 }, { key: 'control', weight: 0 }, { key: 'annual_first', weight: 10_000 }]);
});

test('with an earlier run on display, the page says which, and every act is of the latest', async ({ page, request }) => {
  const { adb, running, start, end, read } = await setup(request, 20);
  const one = await running();
  await end(one);
  await seed(one.id, { matured: [3900, 3900], converted: [200, 300], finished: true });
  await start(await read(one));
  await seed(one.id, { matured: [3900, 3900], converted: [300, 200], waiting: 35 });
  await signIn(page);
  await page.goto(address(adb, one.id));
  await expect(page.getByTestId('experiment-verdict')).toContainText('Worse.');
  await expect(page.getByTestId('verdict-run')).toHaveCount(0);
  await page.getByTestId('run-1').getByRole('button', { name: 'Show its figures' }).click();
  await expect(page.getByTestId('experiment-verdict')).toContainText('Better.');
  await expect(page.getByTestId('verdict-run')).toContainText('Run 1 of 2');
  await shoot(page, 'earlier-run');

  await page.getByRole('button', { name: 'Decide' }).click();
  const decide = page.getByRole('dialog', { name: 'Decide' });
  await expect(decide).toContainText('Run 2');
  await expect(decide).toContainText('Worse.');
  await expect(decide).not.toContainText('Better.');
  await decide.getByRole('radio', { name: 'Keep control' }).click();
  await decide.getByRole('button', { name: 'Keep this decision' }).click();
  await page.getByRole('button', { name: 'Ship control in the draft' }).click();
  await expect(page.getByTestId('ship-waiting')).toContainText('70 installations');
  await page.keyboard.press('Escape');
  await page.getByTestId('verdict-run').getByRole('button', { name: 'Show the latest' }).click();
  await expect(page.getByTestId('experiment-verdict')).toContainText('Worse.');
  await expect(page.getByTestId('run-2').getByTestId('decision')).toContainText('Keep control');
});

test('a plan that is refused says why above the fields that correct it, and can be asked again', async ({ page, request }) => {
  const { adb, create } = await setup(request, 20);
  const one = await create({ primary: { kind: 'did', event: 'never_sent', direction: 'up', smallest: 0.2 } });
  await signIn(page);
  await page.goto(address(adb, one.id));
  await page.getByLabel('Present value (%)').fill('120');
  await page.getByLabel('Installations a day').fill('50');
  const error = page.getByTestId('plan-error');
  await expect(error).toContainText('This metric is a share: give less than 100%.');
  await expect(page.getByLabel('Present value (%)')).toHaveValue('120');
  const [above, below] = [await error.boundingBox(), await page.getByLabel('Present value (%)').boundingBox()];
  expect(above!.y).toBeLessThan(below!.y);
  await shoot(page, 'plan-error');
  await page.getByLabel('Present value (%)').fill('10');
  await expect(page.getByTestId('plan-sentence')).toContainText('This plan is a guess.');

  await page.route('**/experiments/plan', (route) => route.fulfill({ status: 503, json: { error: { code: 'query_limit_exceeded', message: 'The event store could not measure the last 28 days within its limits.' } } }));
  await page.getByLabel('Present value (%)').fill('11');
  await expect(error).toContainText('could not measure the last 28 days');
  await expect(page.getByLabel('Present value (%)')).toBeVisible();
  await page.unroute('**/experiments/plan');
  await error.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByTestId('plan-sentence')).toContainText('11%');
});

test('a refused save says each problem at its field, in plain words, and goes to the first', async ({ page, request }) => {
  const { adb } = await setup(request, 20);
  await signIn(page);
  await page.goto(address(adb, 'new'));
  await page.getByLabel('Split', { exact: true }).selectOption({ label: 'Paywall copy split (paywall)' });
  await page.getByRole('button', { name: 'Add a metric' }).click();
  await page.getByRole('button', { name: 'Add a metric' }).click();
  await page.getByLabel('Event of secondary metric 1').fill('paywall_viewed');
  await page.getByLabel('Each is followed for').fill('90');
  await page.getByRole('button', { name: 'Save as a draft' }).click();

  const name = page.getByLabel('Name', { exact: true });
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toHaveAccessibleDescription(/Give it a name/);
  await expect(page.getByLabel('Event of the primary metric')).toHaveAccessibleDescription(/Name an event/);
  await expect(page.getByLabel('Event of secondary metric 2')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Event of secondary metric 1')).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Each is followed for')).toHaveAccessibleDescription(/from one hour to 28 days/i);
  await expect(page.getByTestId('experiment-problems')).toContainText('Secondary metric 2: Name an event');
  await expect(page.getByText(/expected string|Invalid input|Too small/)).toHaveCount(0);
  await shoot(page, 'refused');

  // What only the server knows comes back at its field too.
  await name.fill('Paywall copy');
  await page.getByLabel('Each is followed for').fill('7');
  await page.getByLabel('Event of the primary metric').fill('subscription_started');
  await page.getByRole('button', { name: 'Remove secondary metric 1' }).click();
  await page.getByLabel('Event of secondary metric 1').fill('project_created');
  await page.route('**/experiments', (route) =>
    route.request().method() === 'POST' ? route.fulfill({ status: 400, json: { error: { code: 'experiment_invalid', message: 'x', details: [{ path: 'secondary.0.event', code: 'custom', message: '"project_created" is blocked, so it would not be counted.' }] } } }) : route.continue(),
  );
  await page.getByRole('button', { name: 'Save as a draft' }).click();
  await expect(page.getByLabel('Event of secondary metric 1')).toBeFocused();
  await expect(page.getByLabel('Event of secondary metric 1')).toHaveAccessibleDescription(/is blocked/);
});

test('several variants: each sentence says whose it is, and on a phone the difference and the harm need no scroll', async ({ page, request }) => {
  const { adb, cfg, running } = await setup(request, 20, template([3400, 3300, 3300], THREE));
  const one = await running();
  await seed(one.id, { matured: [3900, 3900, 3900], converted: [200, 205, 330], crashed: [5, 5, 400], knownBefore: 78 });
  await signIn(page);
  const both = async (where: ReturnType<Page['locator']>) => {
    await expect(where).toContainText('annual_first: No difference that matters');
    await expect(where).toContainText('monthly_first: Better');
  };
  await page.goto(address(adb));
  await both(page.getByTestId(`experiment-row-${one.id}`));
  await page.goto(`/config-databases/${cfg}?view=conditions`);
  await both(page.getByTestId('split-experiment'));
  await page.goto(address(adb, one.id));
  await both(page.getByRole('region', { name: 'Verdict' }));
  await expect(page.getByTestId('known-before')).toContainText('2%');

  await page.setViewportSize({ width: 390, height: 844 });
  for (const text of ['Harmed', '+3.33 points']) {
    const found = page.getByTestId(/^metric-/).getByText(text).locator('visible=true').first();
    const box = (await found.boundingBox())!;
    expect(box.x, text).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, text).toBeLessThanOrEqual(390);
  }
  for (const metric of await page.getByTestId(/^metric-/).locator('visible=true').all()) expect(await metric.evaluate((element) => [element, ...element.querySelectorAll('*')].some((each) => each.clientWidth > 0 && each.scrollWidth > each.clientWidth + 1 && getComputedStyle(each).overflowX !== 'visible'))).toBe(false);
  await page.setViewportSize({ width: 1280, height: 720 });
  await shoot(page, 'several');

  await page.getByRole('button', { name: 'Decide' }).click();
  await both(page.getByRole('dialog', { name: 'Decide' }));
  await page.getByRole('radio', { name: 'Ship monthly_first' }).click();
  await shoot(page, 'several-decide');
  await page.getByRole('button', { name: 'Keep this decision' }).click();
  await both(page.getByTestId('decision'));
  await page.goto(address(adb));
  await both(page.getByTestId(`experiment-row-${one.id}`));
});

test('who may read only the analytics database sees the source as text, and is offered nothing that is then refused', async ({ page, request }) => {
  const { adb, running, create } = await setup(request, 20);
  const one = await running();
  await seed(one.id, { matured: [3900, 3900], converted: [200, 300] });
  const draft = await create({ name: 'Paywall again' });
  await signInAs(page, request, `analytics-databases/${adb}`, 'creator');
  await page.goto(address(adb, one.id));
  await expect(page.getByTestId('experiment-verdict')).toContainText('Better.');
  await expect(page.getByTestId('source-unread')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open the split' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Decide' }).click();
  await page.getByRole('radio', { name: 'Ship annual_first' }).click();
  await page.getByRole('button', { name: 'Keep this decision' }).click();
  await expect(page.getByTestId('decision')).toContainText('Ship annual_first');
  await expect(page.getByTestId('ship-elsewhere')).toContainText('may change the config database');
  for (const name of [/^Ship /, /^Reshuffle/]) await expect(page.getByRole('button', { name })).toHaveCount(0);
  await shoot(page, 'analytics-only');

  await page.goto(`${address(adb, draft.id)}&edit=1`);
  await expect(page.getByTestId('fixed-source')).toContainText('A split of Remote Config');
  await expect(page.getByLabel('Config database')).toHaveCount(0);
  await expect(page.getByLabel('Control, which the others are compared with')).toHaveValue('control');
  await shoot(page, 'analytics-only-editor');
  await page.getByLabel('Name', { exact: true }).fill('Paywall once more');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paywall once more' })).toBeVisible();
});

test('unpublishing or deleting a config database, and rolling it back, name the experiments they end', async ({ page, request }) => {
  const { cfg, running, publish } = await setup(request, 20, template([6000, 4000]));
  const second = template([5000, 5000]);
  second.conditions[0]!.experiment = 'paywall_2';
  await publish(second);
  await running();
  await signIn(page);
  await page.goto(`/config-databases/${cfg}?tab=history`);
  await page.getByRole('button', { name: 'Unpublish' }).click();
  await expect(page.getByRole('dialog').getByTestId('experiment-warnings')).toContainText('This ends "Paywall copy"');
  await shoot(page, 'unpublish');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Roll back to this version' }).click();
  await expect(page.getByRole('dialog').getByTestId('experiment-warnings')).toContainText('This ends "Paywall copy"');
  await shoot(page, 'rollback');
  await page.keyboard.press('Escape');
  await page.goto(`/config-databases/${cfg}?tab=settings&panel=general`);
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('dialog').getByTestId('experiment-warnings')).toContainText('This ends "Paywall copy"');
  await shoot(page, 'config-delete');
});

test('a run is ended, its experiment archived, taken out and deleted; the keyboard is never lost, and a new result shows by itself', async ({ page, request }) => {
  const { adb, running, base } = await setup(request, 20);
  const one = await running();
  await seed(one.id, { matured: [3900, 3900], converted: [200, 300] });
  await signIn(page);
  await page.goto(address(adb, one.id));
  await expect(page.getByTestId('computed-at')).toContainText('then each hour');

  // The pass is asked, and what it writes is shown without a reload.
  const before = await page.getByTestId('experiment-verdict').textContent();
  await page.route('**/results/refresh', (route) => route.fulfill({ status: 202, json: { asked: true, computedAt: null } }));
  await page.getByRole('button', { name: 'Compute now' }).click();
  await expect(page.getByRole('button', { name: 'Computing…' })).toBeDisabled();
  await seed(one.id, { matured: [390, 390], converted: [5, 250] });
  await expect(page.getByTestId('experiment-verdict')).not.toHaveText(before!);
  await expect(page.getByRole('button', { name: 'Compute now' })).toBeEnabled();

  await page.getByRole('button', { name: 'End', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'End Paywall copy?' });
  await expect(dialog).toContainText('everybody keeps the variant they have');
  await shoot(page, 'end');
  await dialog.getByRole('button', { name: 'End', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Ended by hand on', { exact: false }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paywall copy' })).toBeFocused();

  await page.getByRole('button', { name: 'Archive' }).click();
  await expect(page.getByText('Archived', { exact: true })).toBeVisible();
  await page.goto(address(adb));
  await expect(page.getByTestId(`experiment-row-${one.id}`)).toHaveCount(0);
  await expect(page.getByText('No experiment yet')).toBeVisible();
  await page.goto(address(adb, one.id));
  await page.getByRole('button', { name: 'Unarchive' }).click();
  await expect(page.getByRole('button', { name: 'Start a new run' })).toBeVisible();

  await page.getByRole('button', { name: 'Delete' }).click();
  const remove = page.getByRole('dialog', { name: 'Delete Paywall copy?' });
  await expect(remove.getByRole('button', { name: 'Delete' })).toBeDisabled();
  await remove.getByLabel(/to confirm/).fill('Paywall copy');
  await remove.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('No experiment yet')).toBeVisible();
  expect((await request.get(`${base}/${one.id}`)).status()).toBe(404);
});

test('a new draw is recommended after another primary metric was seen, and where many had their variant already', async ({ page, request }) => {
  const { adb, cfg, running, end, edit, create } = await setup(request, 200);
  const one = await running();
  await end(one);
  await seed(one.id, { matured: [3900, 3900], converted: [200, 300], finished: true });
  await edit(one, { primary: { kind: 'returned', event: 'app_started', fromDay: 2, toDay: 7, direction: 'up', smallest: 0.4 } });
  await signIn(page);
  await page.goto(address(adb, one.id));
  await page.getByRole('button', { name: 'Start a new run' }).click();
  await expect(page.getByTestId('reshuffle-advice')).toContainText('The primary metric is not the one of the last run');
  await expect(page.getByTestId('start-plan')).toBeVisible();
  await page.getByRole('button', { name: 'Reshuffle with a new key' }).click();
  await expect(page.getByLabel('New experiment key')).toHaveValue('paywall_2');
  await page.getByRole('button', { name: 'Write it in the draft' }).click();
  await expect(page.getByTestId('drafted')).toContainText('paywall_2');
  expect((await ok(await request.get(`/v1/config-databases/${cfg}/draft`))).template.conditions[0].experiment).toBe('paywall_2');

  // EX-014, as the server says it: how many is its to measure, and measured in its own tests.
  const other = await create({ name: 'Paywall again' });
  const caution = '40% of installations had their variant already, and have lived with it. Reshuffle the split under a new key before the start, so that everybody begins alike.';
  await page.route('**/experiments/plan', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), knownBefore: 0.4, cautions: [caution] } });
  });
  await page.goto(address(adb, other.id));
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const start = page.getByRole('dialog', { name: 'Start Paywall again?' });
  await expect(start.getByTestId('plan-cautions')).toContainText('40% of installations');
  await shoot(page, 'start-reshuffle');
  await start.getByRole('button', { name: 'Reshuffle with a new key' }).click();
  await expect(page.getByRole('dialog', { name: 'Draw everybody anew' })).toBeVisible();

  // A plan that fails does not pass for one that has nothing to say.
  await page.unroute('**/experiments/plan');
  await page.route('**/experiments/plan', (route) => route.fulfill({ status: 503, json: { error: { code: 'analytics_busy', message: 'Every query slot is busy.' } } }));
  await page.goto(address(adb, other.id));
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('dialog').getByTestId('plan-error')).toContainText('Every query slot is busy.');
});

test('a test that the application assigns: its key, its variants and unequal weights, a sum with its cap, started', async ({ page, request }) => {
  const { adb } = await setup(request);
  await signIn(page);
  await page.goto(address(adb, 'new'));
  await page.getByLabel('Name', { exact: true }).fill('Checkout order');
  await page.getByLabel('Variants are assigned by').selectOption('app');
  await page.getByLabel('Experiment key').fill('checkout');
  await page.getByRole('button', { name: 'Add a variant' }).click();
  for (const [at, [key, weight]] of [['a', '50'], ['b', '30'], ['c', '20']].entries()) {
    await page.getByLabel(`Variant ${at + 1}`, { exact: true }).fill(key!);
    await page.getByLabel('Weight (%)').nth(at).fill(weight!);
  }
  await page.getByLabel('Control, which the others are compared with').selectOption('a');
  await page.getByLabel('Kind of the primary metric').selectOption('sum');
  await page.getByLabel('Event of the primary metric').fill('subscription_started');
  await page.getByLabel('Param of the primary metric').fill('amount');
  await page.getByLabel('Event of the primary metric').press('Tab');
  // Each variant needs its own number, and the page says which.
  await expect(page.getByTestId('plan-figures')).toContainText(/installations with a, [\d,]+ with b and [\d,]+ with c/);
  await expect(page.getByTestId('proposed-cap')).toContainText('Proposed cap: 30');
  await shoot(page, 'editor-app');
  await page.getByRole('button', { name: 'Use this cap' }).click();
  await expect(page.getByLabel('Cap of the primary metric')).toHaveValue('30');
  await expect(page.getByTestId('proposed-cap')).toHaveCount(0);
  await page.waitForResponse((response) => response.url().endsWith('/experiments/plan'));
  await expect(page.getByTestId('proposed-cap')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save and start' }).click();
  await page.getByRole('dialog', { name: 'Start Checkout order?' }).getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByTestId('experiment-verdict')).toHaveCount(2);
  await expect(page.getByTestId('definition')).toContainText('a 50% (control), b 30%, c 20%');
  await expect(page.getByText('Inlet cannot know that the assignment is random.')).toBeVisible();
});

test('the chart marks what happened, on days without a figure too; a finished run waits for nobody; long lists go on', async ({ page, request }) => {
  const { adb, running, create, end, publish, base } = await setup(request, 20);
  const one = await running();
  const marked = template();
  marked.parameters[0]!.conditional[0]!.value = 'Three months free';
  await publish(marked);
  await end(one);
  // The publication is of today, and the last figure of yesterday.
  await seed(one.id, { matured: [3900, 3900], converted: [200, 300], interrupted: [9, 6], finished: true });
  const small = await create({ name: 'Small', source: { kind: 'app', key: 'small', variants: [{ key: 'a', weight: 1 }, { key: 'b', weight: 1 }] }, control: 'a' });
  await ok(await request.post(`${base}/${small.id}/start`, { data: { revision: small.revision } }));
  await end(small);
  await seed(small.id, { matured: [60, 60], converted: [6, 7], finished: true });
  await signIn(page);
  await page.goto(address(adb, one.id));
  const chart = page.getByTestId('difference-chart');
  await expect(chart.locator('[data-kind="interruption"]')).toHaveCount(1);
  const marks = page.getByTestId('chart-marks').getByRole('listitem');
  await expect(page.getByTestId('chart-marks')).toContainText('interruption, the event store was away');
  await expect(page.getByTestId('chart-marks')).toContainText('changed what a variant gives');
  await expect(chart.locator('[data-kind]')).toHaveCount(await marks.count());
  await shoot(page, 'marks');

  await page.goto(address(adb, small.id));
  await expect(page.getByTestId('definition')).toContainText('a 50% (control), b 50%');
  await expect(page.getByRole('cell', { name: 'Not enough people', exact: true }).first()).toBeVisible();
  await expect(page.getByText('Not enough people yet')).toHaveCount(0);
  await page.route('**/activity', (route) => route.continue({ url: `${route.request().url()}?limit=2` }));
  await page.route('**/activity?*', (route) => route.continue({ url: `${route.request().url()}&limit=2` }));
  await page.reload();
  await page.getByText('Activity', { exact: true }).click();
  await expect(page.getByTestId('experiment-activity').getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Show older activity' }).click();
  await expect(page.getByTestId('experiment-activity')).toContainText('Created');

  await page.route('**/experiments?*', (route) => route.continue({ url: route.request().url().replace('limit=200', 'limit=1') }));
  await page.goto(address(adb));
  await expect(page.getByTestId(/^experiment-row-/)).toHaveCount(1);
  await page.getByRole('button', { name: 'Show older experiments' }).click();
  await expect(page.getByTestId(/^experiment-row-/)).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Show older experiments' })).toHaveCount(0);
});
