import { expect, test } from '@playwright/test';
import { sql } from './support-mail-helpers';
import { memberPage, seed, signIn, write } from './support-helpers';

/** How a team sees how it answers (Customer Support SU-120 to SU-125): the reply target and Late, and Reports. */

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

  const viewer = await memberPage(browser, request, s, 'viewer');
  await viewer.goto(settings(s.databaseId));
  await expect(viewer.getByRole('switch', { name: 'Mark conversations Late' })).toBeChecked();
  await expect(viewer.getByRole('switch', { name: 'Mark conversations Late' })).toBeDisabled();
  await expect(viewer.getByLabel('Hours somebody may wait')).toHaveValue('4');
  await expect(viewer.getByRole('button', { name: 'Save the reply target' })).toHaveCount(0);
  await viewer.context().close();
});
