import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { E2E } from '../env';

/**
 * Erasing a person by their address (Email PRD EM-145, EM-146, Foundations FD-033), in a browser against the running server: from
 * the project's settings with the offer to erase their user ID elsewhere, and from the dialog that deletes a contact, by an Admin of that email
 * database alone. The address never reaches the address bar.
 */

async function signIn(page: Page, email: string = E2E.adminEmail, password: string = E2E.adminPassword) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

async function seed(request: APIRequestContext) {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const post = async (path: string, data: unknown) => {
    const answer = await request.post(path, { data });
    expect(answer.ok(), `${path}: ${await answer.text()}`).toBe(true);
    return answer.json();
  };
  const projectId = (await post('/v1/projects', { name: `Forget me ${Date.now()}` })).id as string;
  const databaseId = (await post(`/v1/projects/${projectId}/email-databases`, { name: 'Harbour mail' })).id as string;
  await post(`/v1/projects/${projectId}/crash-databases`, { name: 'Harbour crashes' });
  const contactId = (await post(`/v1/email-databases/${databaseId}/contacts`, { address: 'Ada@example.com', userId: 'user-ada', firstName: 'Ada' })).contact.id as string;
  await post(`/v1/email-databases/${databaseId}/messages`, { to: 'ada@example.com', content: { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } } });
  return { projectId, databaseId, contactId, post };
}

test('from the project’s settings: an address, its email database, then its user ID in the others', async ({ page, request }, info) => {
  const { projectId } = await seed(request);
  await signIn(page);
  await page.goto(`/projects/${projectId}?tab=settings`);
  const panel = page.getByTestId('erase-panel');
  await panel.getByLabel('Kind').click();
  await page.getByRole('option', { name: 'Email address' }).click();
  await panel.getByLabel('Address').fill('ADA@example.com');
  await panel.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = panel.getByTestId('erase-preview');
  await expect(preview.getByRole('row', { name: /Harbour mail/ })).toContainText('1 contact, 1 message');
  await expect(preview.getByRole('row', { name: /Harbour crashes/ })).toHaveCount(0);
  await expect(preview).toContainText('in email and support databases only');
  await expect(preview).toContainText('mail provider');
  const act = preview.getByRole('button', { name: 'Erase in 1 database' });
  await preview.getByLabel('Erase in Harbour mail').check();
  await expect(act).toBeDisabled();
  await preview.getByLabel('Type ADA@example.com to confirm').fill('ADA@example.com');
  for (const [name, width] of [['wide', 1440], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await panel.screenshot({ path: info.outputPath(`erase-${name}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await act.click();
  const result = panel.getByTestId('erase-result');
  await expect(result).toContainText('Harbour mail: 1 contact, 1 message');
  // The contact that said it is gone, and the offer stays.
  await result.getByRole('button', { name: 'Preview the erasure of user-ada' }).click();
  await expect(panel.getByLabel('ID', { exact: true })).toHaveValue('user-ada');
  await expect(preview.getByRole('row', { name: /Harbour crashes/ })).toContainText('0 crash reports');
  expect(page.url()).not.toMatch(/ada/i);
});

test('from the dialog that deletes a contact, by an Admin of the email database who is no member of the project', async ({ page, request, playwright, baseURL }) => {
  const { databaseId, contactId, post } = await seed(request);
  const { token } = await post(`/v1/email-databases/${databaseId}/invitations`, { role: 'admin' });
  const email = `eve-${Date.now()}@inlet.test`;
  const other = await playwright.request.newContext({ baseURL: baseURL! });
  expect((await other.post(`/v1/invitations/${token}/redeem`, { data: { email, password: 'a-long-password-1' } })).ok()).toBe(true);
  await other.dispose();
  await signIn(page, email, 'a-long-password-1');
  await page.goto(`/email-databases/${databaseId}?tab=people&open=${contactId}`);
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'erase them instead' }).click();
  const panel = page.getByRole('dialog').getByTestId('erase-panel');
  await expect(panel.getByLabel('Address')).toHaveValue('Ada@example.com');
  const preview = panel.getByTestId('erase-preview');
  await expect(preview.getByLabel('Erase in Harbour mail')).toBeChecked();
  await preview.getByLabel('Type Ada@example.com to confirm').fill('Ada@example.com');
  await preview.getByRole('button', { name: 'Erase in 1 database' }).click();
  await expect(panel.getByTestId('erase-result')).toContainText('1 contact');
  expect(page.url()).not.toMatch(/ada/i);
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await expect(page.getByText('No contacts yet')).toBeVisible();
});
