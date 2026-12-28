import { expect, test } from '@playwright/test';
import { sql } from './support-mail-helpers';
import { memberPage, seed, signIn, unreadable, write, type Seeded } from './support-helpers';

/** How a team sees how it answers (Customer Support SU-120 to SU-125): the reply target and Late, and Reports. */

const reports = (s: Seeded, more = '') => `/support-databases/${s.databaseId}?tab=reports${more}`;

/** A measure, as the worker would leave it for a conversation that is gone by now. */
const measure = (databaseId: string, daysAgo: number, { firstReply = null as number | null, solved = false, yes = false, assigneeId = null as string | null, version = null as string | null } = {}) =>
  sql(
    `with at as (select date_trunc('hour', now() - $2 * interval '1 day') as at)
     insert into support_measures (support_database_id, opened_at, solved_at, rated_yes_at, first_reply_seconds, solution_seconds, by_team, channel, assignee_id, app_version)
     select $1, at, case when $3 then array[at] else '{}' end, case when $4 then array[at] else '{}' end, $5, case when $3 then 7200 end, false, 'app', $6, $7 from at`,
    [databaseId, daysAgo, solved, yes, firstReply, assigneeId, version],
  );

const settings = (id: string) => `/support-databases/${id}?tab=settings&panel=general`;

test('a reply target is set by an Admin, read by a Viewer, and a wait that is longer says Late in words', async ({ page, request, browser }) => {
  const s = await seed(request, 'late');
  const { id } = await write(browser, s, 'The export stays empty.');
  await signIn(page);
  await page.goto(settings(s.databaseId));
  const read = async () => (await request.get(s.base)).json();

  const target = page.getByRole('switch', { name: 'Mark conversations Late' });
  await expect(target).not.toBeChecked();
  await target.click();
  const hours = page.getByLabel('Hours somebody may wait');
  await expect(hours).toHaveValue('24');
  await hours.fill('169');
  await page.getByRole('button', { name: 'Save the reply target' }).click();
  expect(await hours.evaluate((input: HTMLInputElement) => input.validity.rangeOverflow)).toBe(true);
  expect((await read()).replyTargetHours).toBeNull();
  await hours.fill('4');
  await page.getByRole('button', { name: 'Save the reply target' }).dblclick();
  await expect(page.getByText('The reply target is saved.')).toHaveCount(1);
  expect((await read()).replyTargetHours).toBe(4);

  await page.goto(`/support-databases/${s.databaseId}`);
  const list = page.getByRole('list', { name: 'Conversations' });
  await expect(list).toContainText('The export stays empty.');
  await expect(list.getByText('Late', { exact: true })).toHaveCount(0);
  await sql(`update support_conversations set awaiting_since = now() - interval '5 hours' where id = $1`, [id]);
  await page.reload();
  await expect(list.getByText('Late', { exact: true })).toBeVisible();
  await list.getByRole('link').first().click();
  await expect(page.getByRole('region', { name: 'Conversation' }).getByText('Late', { exact: true })).toBeVisible();

  const conversation = page.url();
  for (const theme of ['light', 'dark']) {
    await page.evaluate((chosen) => localStorage.setItem('inlet-theme', chosen), theme);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      for (const [name, url, shown] of [
        ['late', conversation, page.getByRole('region', { name: 'Conversation' }).getByText('Late', { exact: true })],
        ['late-list', `/support-databases/${s.databaseId}`, list.getByText('Late', { exact: true })],
        ['target', settings(s.databaseId), page.getByLabel('Hours somebody may wait')],
      ] as const) {
        await page.goto(url);
        await expect(shown).toBeVisible();
        if (process.env.INLET_SHOTS) await page.screenshot({ path: `${process.env.INLET_SHOTS}/${name}-${theme}-${width}.png` });
        expect(await page.evaluate(unreadable), `${theme} ${width} ${name}`).toEqual([]);
      }
    }
  }

  const viewer = await memberPage(browser, request, s, 'viewer');
  await viewer.goto(settings(s.databaseId));
  await expect(viewer.getByRole('switch', { name: 'Mark conversations Late' })).toBeChecked();
  await expect(viewer.getByRole('switch', { name: 'Mark conversations Late' })).toBeDisabled();
  await expect(viewer.getByLabel('Hours somebody may wait')).toHaveValue('4');
  await expect(viewer.getByRole('button', { name: 'Save the reply target' })).toHaveCount(0);
  await viewer.context().close();
});

test('Reports: an empty range is said, each figure has its definition and says what it is of, and can be split', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'reports');
  await signIn(page);
  await page.goto(reports(s));
  await expect(page.getByRole('tab', { name: 'Reports' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Nothing was opened or solved in these days')).toBeVisible();
  await expect(page.getByTestId('figure-waiting')).toContainText('0');
  await expect(page.getByTestId('figure-ratings')).toContainText('Fewer than 10 answers');

  const admin = (await (await request.get('/v1/auth/me')).json()) as { user?: { id: string }; id?: string };
  const adminId = admin.user?.id ?? admin.id!;
  await measure(s.databaseId, 2, { firstReply: 600, solved: true, yes: true, assigneeId: adminId, version: '2.1.0' });
  await measure(s.databaseId, 3, { firstReply: 1200, version: '2.1.0' });
  await measure(s.databaseId, 20, { firstReply: 1800 });
  await measure(s.databaseId, 40, { firstReply: 3600 });
  await write(browser, s, 'Nobody has answered this.');
  await page.reload();

  const opened = page.getByTestId('figure-opened');
  // The one written just now is measured within half a minute: three or four.
  await expect(opened).toContainText(/[34]/);
  await expect(opened).toContainText('Before: 1');
  const first = page.getByTestId('figure-first-reply');
  await expect(first).toContainText('20 min');
  await expect(first).toContainText('Of 3 conversations');
  await expect(page.getByTestId('figure-solution')).toContainText('2 h');
  await expect(page.getByTestId('figure-solution')).toContainText('Of 1 conversation');
  await expect(page.getByTestId('figure-ratings')).toContainText('Fewer than 10 answers');
  await expect(page.getByTestId('figure-ratings')).not.toContainText('%');
  await expect(page.getByTestId('figure-waiting')).toContainText('1');
  await expect(page.getByText(/Read .*what changed in the last minute may be missing/)).toBeVisible();
  await expect(page.getByText('nights and weekends included', { exact: false }).first()).toBeVisible();

  // One press, by the keyboard as by the pointer, and the focus stays.
  const definition = first.getByText('Definition');
  await definition.focus();
  await page.keyboard.press('Enter');
  await expect(first).toContainText('to the first reply that left');
  await expect(first.locator('summary')).toBeFocused();

  await page.getByLabel('Range').selectOption('7');
  await expect(first).toContainText('Of 2 conversations');
  await page.getByLabel('Split by').selectOption('channel');
  const split = page.getByRole('region', { name: 'By channel' });
  await expect(split).toContainText('Not by email');
  await page.getByLabel('Split by').selectOption('assignee');
  await expect(page.getByRole('region', { name: 'By assignee' })).toContainText('Unassigned');
  await expect(page.getByRole('region', { name: 'App versions' })).toContainText('2.1.0');
  await expect(page).toHaveURL(/split=assignee/);

  // SU-123: no member is named to another who is not an Admin.
  const creator = await memberPage(browser, request, s, 'creator');
  await creator.goto(reports(s, '&split=assignee'));
  const theirs = creator.getByRole('region', { name: 'By assignee' });
  await expect(theirs).toContainText('Other members');
  await expect(theirs).not.toContainText('Operator');
  await creator.context().close();

  for (const theme of ['light', 'dark']) {
    await page.evaluate((chosen) => localStorage.setItem('inlet-theme', chosen), theme);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(reports(s, '&split=assignee'));
      await expect(page.getByRole('region', { name: 'By assignee' })).toBeVisible();
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark)/);
      if (process.env.INLET_SHOTS) await page.screenshot({ path: `${process.env.INLET_SHOTS}/reports-${theme}-${width}.png`, fullPage: true });
      expect(await page.evaluate(unreadable), `${theme} ${width}`).toEqual([]);
    }
  }
});

test('Reports: one that took too long, and crash-free sessions that are missing, are said', async ({ page, request }) => {
  const s = await seed(request, 'refused');
  await measure(s.databaseId, 1, { version: '3.0.0' });
  await signIn(page);
  let refuse = true;
  await page.route('**/report?*', async (route) => {
    if (refuse) return route.fulfill({ status: 503, json: { error: { code: 'support_busy', message: 'The report could not be read in time. Try again in a moment, or a shorter range.' } } });
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...(await answer.json()), crashFreeMissing: true } });
  });
  await page.goto(reports(s));
  await expect(page.getByRole('alert')).toContainText('could not be read in time');
  await expect(page.getByTestId('figure-opened')).toHaveCount(0);
  refuse = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByTestId('figure-opened')).toContainText('1');
  await expect(page.getByText('crash-free sessions may be missing')).toBeVisible();
});

test('Reports: an emptied date is asked for, and the small print of each figure is there', async ({ page, request, browser }) => {
  const s = await seed(request, 'fixes');
  await measure(s.databaseId, 1, { firstReply: 600, version: '1.0.0' });
  await write(browser, s, 'Still waiting.');
  await signIn(page);
  await page.route('**/report?*', async (route) => {
    const answer = await route.fetch();
    const body = await answer.json();
    body.current.ratings = { answers: 10_000, share: 0.99999 };
    body.versions = [{ version: '1.0.0', conversations: 1, previous: 0, crashFree: [{ database: { id: 'adb_1', name: 'Usage' }, rate: 0.00001, sessions: 900, lowConfidence: false }] }];
    await route.fulfill({ response: answer, json: body });
  });
  await page.goto(reports(s, '&split=channel'));
  await expect(page.getByTestId('figure-ratings')).toContainText('99.9%');
  await expect(page.getByRole('region', { name: 'App versions' })).toContainText('0.1% of 900 sessions');
  await expect(page.getByText('Today is not over yet')).toBeVisible();
  const split = page.getByRole('region', { name: 'By channel' });
  await expect(split).toContainText('Not by email');
  await expect(split).toContainText('90th percentile 10 min');
  await expect(split).toContainText(/Oldest for \d+ min/);
  for (const cell of [split.locator('thead th').first(), split.locator('tbody th').first()]) {
    expect(await cell.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft))).toBeGreaterThanOrEqual(16);
  }
  await expect(page.getByRole('region', { name: /^Time to first reply by day/ }).getByRole('columnheader', { name: 'Conversations' })).toBeVisible();
});

test('Reports: an emptied date is asked for', async ({ page, request }) => {
  const s = await seed(request, 'emptied');
  await signIn(page);
  await page.goto(reports(s, '&days=custom'));
  await expect(page.getByTestId('figure-opened')).toBeVisible();
  await page.getByLabel('From').fill('');
  await expect(page.getByText('Choose both days')).toBeVisible();
  await expect(page.getByTestId('figure-opened')).toHaveCount(0);
});

test('an emptied number does not keep a switch from being turned off, and a lost answer is read again', async ({ page, request }) => {
  const s = await seed(request, 'switches');
  const read = async () => (await request.get(s.base)).json();
  expect((await request.patch(s.base, { data: { replyTargetHours: 4, autoSolveDays: 3, retentionMonths: 6 } })).ok()).toBe(true);
  await signIn(page);
  await page.goto(settings(s.databaseId));
  for (const [toggle, field, save, key] of [
    ['Mark conversations Late', 'Hours somebody may wait', 'Save the reply target', 'replyTargetHours'],
    ['Solve them after some days', 'Days without an answer', 'Save automatic solving', 'autoSolveDays'],
    ['Delete old conversations', 'Months without anything new', 'Save retention', 'retentionMonths'],
  ] as const) {
    await page.getByLabel(field).fill('');
    await expect(page.getByRole('button', { name: save })).toBeDisabled();
    await page.getByRole('switch', { name: toggle }).click();
    await page.getByRole('button', { name: save }).click();
    await expect.poll(async () => (await read())[key]).toBeNull();
  }
});

test('after a lost answer the switch of ratings shows what holds', async ({ page, request }) => {
  const s = await seed(request, 'lost');
  await signIn(page);
  await page.goto(settings(s.databaseId));
  await page.route(`**${s.base}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await route.fetch();
    await route.abort();
  });
  const ratings = page.getByRole('switch', { name: 'Ask whether it solved their problem' });
  await ratings.click();
  await expect(ratings).toBeChecked();
});
