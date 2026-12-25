import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { E2E } from '../env';

/**
 * The frame around every page (Foundations PRD 20.5, Navigation): the sidebar's databases,
 * the Go to palette from the keyboard, the accent that says which database type is open, and
 * the same navigation on a phone, where nothing may be wider than the screen.
 */
async function seed(request: APIRequestContext, name: string) {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name } })).json()).id as string;
  const create = async (type: string, database: string) =>
    (await (await request.post(`/v1/projects/${projectId}/${type}-databases`, { data: { name: database } })).json()).id as string;
  return { projectId, feedbackId: await create('feedback', 'Harbor voices'), crashId: await create('crash', 'Harbor crashes'), configId: await create('config', 'Harbor flags'), emailId: await create('email', 'Harbor mail'), supportId: await create('support', 'Harbor help') };
}

async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(E2E.adminEmail);
  await page.getByLabel('Password').fill(E2E.adminPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

const accent = (page: Page) => page.evaluate(() => document.documentElement.dataset.module ?? 'inlet');

test('the sidebar moves between databases, and the accent follows the type', async ({ page, request }) => {
  const f = await seed(request, `Navigation ${Date.now()}`);
  await signIn(page);
  await page.goto(`/projects/${f.projectId}`);
  await expect.poll(() => accent(page)).toBe('inlet');

  const nav = page.getByRole('navigation', { name: 'Main' });
  await nav.getByRole('link', { name: 'Harbor crashes' }).click();
  await expect(page).toHaveURL(new RegExp(`/crash-databases/${f.crashId}`));
  await expect(nav.getByRole('link', { name: 'Harbor crashes' })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => accent(page)).toBe('crash');

  await nav.getByRole('link', { name: 'Harbor flags' }).click();
  await expect(page).toHaveURL(new RegExp(`/config-databases/${f.configId}`));
  await expect.poll(() => accent(page)).toBe('config');

  await nav.getByRole('link', { name: 'Harbor mail' }).click();
  await expect(page).toHaveURL(new RegExp(`/email-databases/${f.emailId}`));
  await expect.poll(() => accent(page)).toBe('email');
  await nav.getByRole('link', { name: 'Harbor help' }).click();
  await expect(page).toHaveURL(new RegExp(`/support-databases/${f.supportId}`));
  await expect.poll(() => accent(page)).toBe('support');
  await nav.getByRole('link', { name: 'Harbor flags' }).click();
  await expect(page).toHaveURL(new RegExp(`/config-databases/${f.configId}`));

  // Hidden, it stays hidden after a reload; the page keeps a way to bring it back.
  await page.getByRole('button', { name: 'Hide the sidebar' }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Harbor flags' })).toBeVisible();
  await expect(nav).toHaveCount(0);
  await page.getByRole('button', { name: 'Show the sidebar' }).click();
  await expect(nav).toBeVisible();
});

test('Go to finds a database of any project from the keyboard', async ({ page, request }) => {
  const f = await seed(request, `Palette ${Date.now()}`);
  await signIn(page);
  await page.goto(`/projects/${f.projectId}`);
  await expect(page.getByRole('heading', { name: 'Crash databases' })).toBeVisible();
  await page.keyboard.press('Control+k');
  const search = page.getByRole('combobox', { name: 'Go to' });
  await expect(search).toBeFocused();
  await search.fill('no such place');
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Nothing you can open matches');
  // An ID pasted from a log works as a name does.
  await search.fill(f.feedbackId);
  await expect(page.getByRole('option', { name: /Harbor voices/ })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/databases/${f.feedbackId}`));
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('on a phone the navigation opens over the page, and no page scrolls sideways', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await seed(request, `Phone ${Date.now()}`);
  await signIn(page);
  for (const address of [`/projects/${f.projectId}`, `/databases/${f.feedbackId}`, `/databases/${f.feedbackId}/builder`, `/databases/${f.feedbackId}?tab=collect&panel=link`, `/crash-databases/${f.crashId}`, `/config-databases/${f.configId}?tab=integrate`, `/email-databases/${f.emailId}`, `/email-databases/${f.emailId}?tab=people&panel=lists&open=new-list`, `/email-databases/${f.emailId}?tab=settings&panel=keys`, `/support-databases/${f.supportId}`, `/support-databases/${f.supportId}?tab=channels`, `/support-databases/${f.supportId}?tab=settings&panel=replies&open=new-reply`]) {
    await page.goto(address);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), address).toBeLessThanOrEqual(0);
  }
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'Harbor voices' }).click();
  await expect(page).toHaveURL(new RegExp(`/databases/${f.feedbackId}`));
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
