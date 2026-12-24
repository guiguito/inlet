import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { E2E } from '../env';

/**
 * What somebody is typing stays on the page when a later read of it fails: a computer that wakes up without its network, or once the
 * session has ended. The email editor's own test is in email-messages.spec.ts.
 */
async function signedIn(page: Page, request: APIRequestContext): Promise<string> {
  const admin = { email: E2E.adminEmail, password: E2E.adminPassword };
  await request.post('/v1/auth/sign-in', { data: admin });
  await page.request.post('/v1/auth/sign-in', { data: admin });
  await page.clock.install();
  return (await (await request.post('/v1/projects', { data: { name: `Second read ${Date.now()}` } })).json()).id;
}

/** The session ends, and the network comes back: whatever is older than its five seconds is read again. */
async function wakeUpSignedOut(page: Page, read: string): Promise<void> {
  await page.clock.fastForward('00:10');
  await page.context().clearCookies();
  const refused = page.waitForResponse((answer) => new URL(answer.url()).pathname === read && answer.status() === 401);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await refused;
  await page.clock.fastForward('00:01');
}

test('the form builder keeps the form on the page when its draft cannot be read again', async ({ page, request }) => {
  const projectId = await signedIn(page, request);
  const { id } = await (await request.post(`/v1/projects/${projectId}/feedback-databases`, { data: { name: 'Beta' } })).json();
  await page.goto(`/databases/${id}/builder`);
  await page.getByRole('button', { name: 'Add a page' }).or(page.getByRole('button', { name: 'Add the first page' })).first().click();
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-state', 'saved');
  await expect(page.getByText('This form cannot be published yet')).toBeVisible();
  await wakeUpSignedOut(page, `/v1/feedback-databases/${id}/form/draft`);
  await expect(page.getByText('This form cannot be published yet')).toBeVisible();
  await expect(page.getByText('This draft could not be loaded')).toHaveCount(0);
});

test('the form builder says that its draft could not be loaded, and does not wait for ever', async ({ page, request }) => {
  const projectId = await signedIn(page, request);
  const { id } = await (await request.post(`/v1/projects/${projectId}/feedback-databases`, { data: { name: 'Beta' } })).json();
  await page.route('**/form/draft', (route) => route.abort());
  await page.goto(`/databases/${id}/builder`);
  await expect(page.getByText('This draft could not be loaded')).toBeVisible();
});

test('the config editor keeps what is typed when its database cannot be read again', async ({ page, request }) => {
  const projectId = await signedIn(page, request);
  const { id } = await (await request.post(`/v1/projects/${projectId}/config-databases`, { data: { name: 'Mobile' } })).json();
  await page.goto(`/config-databases/${id}`);
  await page.getByRole('button', { name: 'Add a parameter' }).click();
  await page.getByRole('dialog').getByLabel('Key').fill('new_checkout');
  await wakeUpSignedOut(page, `/v1/config-databases/${id}`);
  await expect(page.getByRole('dialog').getByLabel('Key')).toHaveValue('new_checkout');
});

for (const [type, path, label] of [
  ['feedback', 'databases', 'Feedback database name'],
  ['crash', 'crash-databases', 'Name'],
] as const) {
  test(`the settings of a ${type} database keep a name being typed`, async ({ page, request }) => {
    const projectId = await signedIn(page, request);
    const { id } = await (await request.post(`/v1/projects/${projectId}/${type}-databases`, { data: { name: 'Beta' } })).json();
    await page.goto(`/${path}/${id}?tab=settings`);
    const name = page.getByLabel(label, { exact: true });
    await name.fill('Something longer');
    await wakeUpSignedOut(page, `/v1/${type}-databases/${id}`);
    await expect(name).toHaveValue('Something longer');
  });
}
