import { expect, test, type Page } from '@playwright/test';
import { E2E } from '../env';

/**
 * Email databases in the browser (Email PRD 8.1): an Admin creates one from the project page,
 * renames it, changes its retention and what keys may do, invites someone into it, and deletes it
 * by typing its name. Once on a wide screen in the dark theme and once at 390 pixels in the light
 * one, where no screen may scroll sideways.
 */
async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(E2E.adminEmail);
  await page.getByLabel('Password').fill(E2E.adminPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

for (const look of [
  { theme: 'dark', width: 1440, height: 900 },
  { theme: 'light', width: 390, height: 844 },
] as const) {
  test.describe(`email databases, ${look.theme} at ${look.width} px`, () => {
    test.use({ viewport: { width: look.width, height: look.height }, timezoneId: 'Europe/Paris' });

    test('creates one, renames it, sets its retention and keys, invites into it and deletes it', async ({ page, request, browser }) => {
      await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
      const projectId = (await (await request.post('/v1/projects', { data: { name: `Email UI ${look.theme} ${Date.now()}` } })).json()).id as string;
      await page.addInitScript((theme) => localStorage.setItem('inlet-theme', theme), look.theme);
      await signIn(page);
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(look.theme === 'dark');
      /** A settled screen, for a person to look at in the trace, and no wider than the window. */
      const seen = async (name: string) => {
        await page.waitForLoadState('networkidle');
        await test.info().attach(name, { body: await page.screenshot({ fullPage: true, animations: 'disabled' }), contentType: 'image/png' });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), name).toBeLessThanOrEqual(0);
      };

      await page.goto(`/projects/${projectId}`);
      await expect(page.getByText('No email databases yet.')).toBeVisible();
      await seen('project');
      await page.getByRole('button', { name: 'New email database' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText('a test connection that delivers nothing')).toBeVisible();
      await dialog.getByLabel('Name').fill('Harbour');
      await dialog.getByRole('button', { name: 'Create' }).click();

      // Empty, it opens where its contacts will be (8.1).
      await expect(page.getByRole('heading', { name: 'Harbour', level: 1 })).toBeVisible();
      await expect(page.getByText('No contacts yet')).toBeVisible();
      const databaseId = new URL(page.url()).pathname.split('/').pop()!;
      expect(databaseId).toMatch(/^eml_/);
      expect(await page.evaluate(() => document.documentElement.dataset.module)).toBe('email');
      await page.getByRole('tab', { name: 'Settings' }).click();
      // The browser's timezone.
      await expect(page.getByLabel('Timezone')).toHaveValue('Europe/Paris');
      const general = page.getByRole('tabpanel', { name: 'General' });
      await seen('general');

      await general.getByLabel('Name', { exact: true }).fill('Harbour notes');
      await general.getByRole('button', { name: 'Rename' }).click();
      await expect(page.getByRole('heading', { name: 'Harbour notes', level: 1 })).toBeVisible();

      await general.getByLabel('Default language').fill('pt-br');
      await expect(general.getByText('Brazilian Portuguese')).toBeVisible();
      await general.getByRole('button', { name: 'Save' }).first().click();
      await expect(page.getByText('Timezone and language saved.')).toBeVisible();
      // As it was stored, so that nothing looks left to save.
      await expect(general.getByLabel('Default language')).toHaveValue('pt-BR');
      await expect(general.getByRole('button', { name: 'Save' }).first()).toBeDisabled();

      // A bound refused where it was typed, then a value that fits.
      const content = general.getByLabel('Their content, in days');
      await content.fill('400');
      await general.getByRole('button', { name: 'Save' }).last().click();
      await expect(general.getByRole('alert')).toHaveText('The content of messages is kept from 0 to 365 days on this deployment.');
      await content.fill('7');
      await general.getByRole('button', { name: 'Save' }).last().click();
      // Shorter means deleted, so it asks.
      await expect(page.getByRole('dialog')).toContainText('the text and values of messages older than 7 days');
      await page.getByRole('dialog').getByRole('button', { name: 'Shorten and delete' }).click();
      await expect(page.getByText('Retention saved.')).toBeVisible();
      await expect(general.getByRole('alert')).toHaveCount(0);

      await page.getByRole('tab', { name: 'Keys and agents' }).click();
      const sending = page.getByRole('switch', { name: 'Let keys and agents send to many people' });
      await expect(sending).not.toBeChecked();
      // What it lets happen is said first.
      await sending.click();
      await page.getByRole('dialog').getByRole('button', { name: 'Let keys send' }).click();
      await expect(sending).toBeChecked();
      await page.getByLabel('People an hour, automatic messages').fill('250');
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByText('Limits saved.')).toBeVisible();
      await seen('keys');
      expect(await (await request.get(`/v1/email-databases/${databaseId}`)).json()).toMatchObject({
        name: 'Harbour notes',
        defaultLanguage: 'pt-BR',
        retention: { contentDays: 7 },
        keySending: true,
        keyLimits: { automaticPerHour: 250 },
      });

      await page.getByRole('tab', { name: 'Notifications' }).click();
      await expect(page.getByText('Include the answers')).toHaveCount(0);
      await seen('notifications');

      // Access: the link is made here and opened by someone with no account, who gets a Viewer's page.
      await page.getByRole('tab', { name: 'Access', exact: true }).click();
      await page.getByRole('button', { name: /invite/i }).first().click();
      const invite = page.getByRole('dialog');
      await invite.getByRole('combobox').click();
      await page.getByRole('option', { name: 'Viewer' }).click();
      const answered = page.waitForResponse((response) => response.url().endsWith(`/v1/email-databases/${databaseId}/invitations`) && response.request().method() === 'POST');
      await invite.getByRole('button', { name: /create/i }).click();
      const { token } = (await (await answered).json()) as { token: string };
      const guest = await browser.newContext({ baseURL: E2E.baseUrl, viewport: { width: look.width, height: look.height } });
      const redeemed = await guest.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `email-${look.theme}-${Date.now()}@example.com`, password: 'a-long-enough-password' } });
      expect(redeemed.status()).toBe(200);
      const theirs = await guest.newPage();
      await theirs.goto(`/email-databases/${databaseId}?tab=settings`);
      await expect(theirs.getByRole('heading', { name: 'Harbour notes', level: 1 })).toBeVisible();
      await expect(theirs.getByText('Only an Admin can change these settings.')).toBeVisible();
      await expect(theirs.getByLabel('Name', { exact: true })).toBeDisabled();
      await expect(theirs.getByRole('button', { name: 'Delete' })).toHaveCount(0);
      await guest.close();
      await page.keyboard.press('Escape');
      await seen('access');

      await page.getByRole('tab', { name: 'General' }).click();
      await page.getByRole('button', { name: 'Delete' }).click();
      const confirm = page.getByRole('dialog');
      await expect(confirm.getByText('This deletes 0 contacts, 0 of them subscribed, 0 newsletters and 0 messages.')).toBeVisible();
      await expect(confirm.getByText(/suppressions and opt-outs go too/)).toBeVisible();
      const download = page.waitForEvent('download');
      await confirm.getByRole('link', { name: 'the suppressions and opt-outs' }).click();
      expect((await download).suggestedFilename()).toMatch(new RegExp(`^inlet-${databaseId}-suppressions-.*\\.csv$`));
      await expect(confirm.getByRole('link', { name: 'the contacts with their consent' })).toBeVisible();
      await seen('delete');
      const destroy = confirm.getByRole('button', { name: 'Delete', exact: true });
      await confirm.getByLabel(/to confirm/).fill('Harbour');
      await expect(destroy).toBeDisabled();
      await confirm.getByLabel(/to confirm/).fill('Harbour notes');
      await destroy.click();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectId}$`));
      await expect(page.getByText('No email databases yet.')).toBeVisible();
      expect((await request.get(`/v1/email-databases/${databaseId}`)).status()).toBe(404);
    });
  });
}
