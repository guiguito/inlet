import { expect, test } from '@playwright/test';
import { E2E } from '../env';
import { sql } from './support-mail-helpers';
import { memberPage, person, seed, signIn, unreadable } from './support-helpers';

/** Whether it solved the problem (Customer Support SU-125): switched on by an Admin, and what was answered read in the conversation. */

test('ratings are switched on by an Admin, read by a Viewer, and an answer with its comment stands in the conversation', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'ratings');
  await signIn(page);
  await page.goto(`/support-databases/${s.databaseId}?tab=settings&panel=general`);
  const ratings = page.getByRole('switch', { name: 'Ask whether it solved their problem' });
  await expect(ratings).not.toBeChecked();
  await ratings.click();
  await expect(page.getByText('Ratings are on.')).toBeVisible();
  await expect(ratings).toBeFocused();
  expect((await (await request.get(s.base)).json()).ratings).toBe(true);

  const ana = await person(browser, s, { userId: 'ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('The export stays empty.');
  expect((await request.patch(`${s.base}/conversations/${id}`, { data: { state: 'solved' } })).ok()).toBe(true);
  const app = await browser.newContext({ baseURL: E2E.baseUrl });
  const token = (await (await app.request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: { authorization: `Bearer ${s.secret}` }, data: { userId: 'ana' } })).json()).token as string;
  const headers = { authorization: `Bearer ${s.publishable}`, 'inlet-user-token': token };
  const read = async () => (await (await app.request.get(`${s.base}/client/conversations/${id}`, { headers })).json()).conversation;
  const solution = (await read()).rating.solution as string;
  const answered = await app.request.post(`${s.base}/client/conversations/${id}/rating`, { headers, data: { solution, answer: 'no', comment: 'Still <b>empty</b>\non my phone.' } });
  expect(answered.ok(), await answered.text()).toBe(true);
  await ana.close();

  await page.goto(`/support-databases/${s.databaseId}?conversation=${id}`);
  const timeline = page.getByRole('region', { name: 'Timeline' });
  const rating = timeline.getByTestId('rating');
  await expect(rating).toContainText('No, it did not solve their problem');
  await expect(rating).toContainText('Still <b>empty</b>');
  await expect(rating).toContainText('on my phone.');
  await expect(timeline).toContainText('Open again: they said it did not solve their problem');

  // A long one is folded. It may be changed for seven days.
  expect((await app.request.post(`${s.base}/client/conversations/${id}/rating`, { headers, data: { solution, answer: 'no', comment: `${'Nothing comes out of it. '.repeat(30)}The last words.` } })).ok()).toBe(true);
  await app.close();
  await page.reload();
  const more = rating.getByRole('button', { name: 'Show the whole comment' });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  expect(await rating.locator('p.line-clamp-4').evaluate((p) => p.scrollHeight > p.clientHeight)).toBe(true);
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(rating.getByRole('button', { name: 'Show less of the comment' })).toBeFocused();
  await expect(rating).toContainText('Changed on');
  await expect(rating).not.toContainText('forwarded');
  // Who pressed in an email is not proven.
  const asked = new RegExp(`/conversations/${id}(\\?.*)?$`);
  await page.route(asked, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const answer = await route.fetch();
    const body = await answer.json();
    for (const one of body.ratings) one.by = 'email';
    await route.fulfill({ response: answer, json: body });
  });
  await page.reload();
  await expect(rating).toContainText('somebody it was forwarded to may have followed');
  await page.unroute(asked);

  for (const theme of ['light', 'dark']) {
    await page.evaluate((chosen) => localStorage.setItem('inlet-theme', chosen), theme);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(`/support-databases/${s.databaseId}?conversation=${id}`);
      await expect(page.getByTestId('rating')).toBeVisible();
      if (process.env.INLET_SHOTS) await page.screenshot({ path: `${process.env.INLET_SHOTS}/rating-${theme}-${width}.png` });
      expect(await page.evaluate(unreadable), `${theme} ${width}`).toEqual([]);
    }
  }

  const viewer = await memberPage(browser, request, s, 'viewer');
  await viewer.goto(`/support-databases/${s.databaseId}?tab=settings&panel=general`);
  await expect(viewer.getByRole('switch', { name: 'Ask whether it solved their problem' })).toBeChecked();
  await expect(viewer.getByRole('switch', { name: 'Ask whether it solved their problem' })).toBeDisabled();
  await viewer.goto(`/support-databases/${s.databaseId}?conversation=${id}`);
  await expect(viewer.getByTestId('rating')).toContainText('The last words.');
  await viewer.context().close();
});

test('an answer from a later day stands under the day it was given', async ({ page, request, browser }) => {
  const s = await seed(request, 'late-answer');
  expect((await request.patch(s.base, { data: { ratings: true } })).ok()).toBe(true);
  const ana = await person(browser, s, { userId: 'ana' });
  const { id } = await ana.open('The export stays empty.');
  expect((await request.patch(`${s.base}/conversations/${id}`, { data: { state: 'solved' } })).ok()).toBe(true);
  await ana.close();
  const app = await browser.newContext({ baseURL: E2E.baseUrl });
  const token = (await (await app.request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: { authorization: `Bearer ${s.secret}` }, data: { userId: 'ana' } })).json()).token as string;
  const headers = { authorization: `Bearer ${s.publishable}`, 'inlet-user-token': token };
  const solution = (await (await app.request.get(`${s.base}/client/conversations/${id}`, { headers })).json()).conversation.rating.solution as string;
  expect((await app.request.post(`${s.base}/client/conversations/${id}/rating`, { headers, data: { solution, answer: 'no' } })).ok()).toBe(true);
  await app.close();

  await signIn(page);
  const lines = page.locator('ol[data-entries] > li');
  // The message and its solution were four days ago; the No and what it caused are of today.
  const age = (which: string) => sql(`update support_entries set created_at = created_at - interval '4 days' where conversation_id = $1 and ${which}`, [id]);
  await age(`created_at < (select created_at from support_ratings where conversation_id = $1) and coalesce(details->>'cause', '') <> 'rated_no'`);
  await page.goto(`/support-databases/${s.databaseId}?conversation=${id}`);
  await expect(page.getByTestId('rating')).toBeVisible();
  await expect(lines).toHaveText([/^(?!Today)/, /The export stays empty/, /solved it/, 'Today', /No, it did not/, /Open again/]);

  // With nothing after it: the No it caused was four days ago too, and the answer is of today.
  await age(`details->>'cause' = 'rated_no'`);
  await page.reload();
  await expect(page.getByTestId('rating')).toBeVisible();
  await expect(lines).toHaveText([/^(?!Today)/, /The export stays empty/, /solved it.*Open again/, 'Today', /No, it did not/]);
});
