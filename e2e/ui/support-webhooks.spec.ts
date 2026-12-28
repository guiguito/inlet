import { expect, test } from '@playwright/test';
import { Receiver, verify } from '../../apps/api/test/setup/webhook-receiver';
import { E2E } from '../env';
import { memberPage, seed, signIn, unreadable, write } from './support-helpers';

/** The webhooks of a support database (Customer Support SU-133, 8.1), on the panel of Email: what leaves is said before an address is added. */

const program = new Receiver();
test.beforeAll(() => program.start(E2E.webhookPort));
test.afterAll(() => program.stop());

test('an endpoint is added with what leaves said first, tested, paused and its deliveries read; only an Admin', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'webhooks');
  program.reset();
  await signIn(page);
  await page.goto(`/support-databases/${s.databaseId}?tab=settings&panel=webhooks`);
  await expect(page.getByText('No webhook')).toBeVisible();
  // Said before anybody presses anything.
  await expect(page.getByText(/what people write.*leaves? Inlet/i)).toBeVisible();
  await page.getByRole('link', { name: 'New webhook' }).click();
  await expect(page.getByText(/what people and your team write.*address and the user ID.*Notes are never sent/)).toBeVisible();
  await expect(page.getByLabel('Name')).toHaveAttribute('placeholder', 'Issue tracker');
  await page.getByLabel('Name').fill('Tracker');
  await page.getByLabel('Address', { exact: true }).fill(`${E2E.webhookOrigin}/issues`);
  await expect(page.getByText('Only these lists')).toHaveCount(0);
  await expect(page.getByLabel('Only messages with one of these labels')).toHaveCount(0);
  await page.getByRole('checkbox', { name: /A conversation is opened/ }).click();
  await page.getByRole('button', { name: 'Create the webhook' }).dblclick();
  await expect(page.getByText('Copy the secret now. It is not shown again.')).toBeVisible();
  const secret = await page.getByRole('note').filter({ hasText: 'Copy the secret now' }).locator('code').innerText();
  expect(secret).toMatch(/^whsec_/);
  await expect(page.getByRole('note').filter({ hasText: 'Copy the secret now' })).toContainText('docs/SUPPORT.md');
  await page.getByRole('button', { name: 'I have stored it' }).click();
  await expect(page.getByText(secret)).toHaveCount(0);
  expect((await (await request.get(`${s.base}/webhooks`)).json()).webhooks).toHaveLength(1);

  const log = page.getByTestId('deliveries');
  await log.getByRole('button', { name: 'Send a test' }).click();
  await expect(log).toContainText(/Your program took the test: HTTP 200/, { timeout: 15_000 });
  expect(verify(secret, program.received[0]!.headers, program.received[0]!.raw)).toBe(true);
  await write(browser, s, 'The export stays empty.');
  const row = page.getByTestId('delivery-row').filter({ hasText: 'conversation.opened' });
  await expect(row).toContainText('Taken', { timeout: 15_000 });
  await row.getByRole('button', { name: /^conversation.opened/ }).click();
  await expect(log.getByText('"The export stays empty."')).toBeVisible();
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByText('Its events wait, for 30 days at most, and leave when you resume.')).toBeVisible();

  const creator = await memberPage(browser, request, s, 'creator');
  await creator.goto(`/support-databases/${s.databaseId}?tab=settings&panel=webhooks`);
  await expect(creator.getByText('Webhooks are for Admins')).toBeVisible();
  await expect(creator.getByRole('link', { name: 'New webhook' })).toHaveCount(0);
  await creator.context().close();

  for (const theme of ['light', 'dark']) {
    await page.evaluate((chosen) => localStorage.setItem('inlet-theme', chosen), theme);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      for (const open of ['', '&open=new-webhook']) {
        await page.goto(`/support-databases/${s.databaseId}?tab=settings&panel=webhooks${open}`);
        await expect(open ? page.getByRole('button', { name: 'Create the webhook' }) : page.getByTestId('webhook-row')).toBeVisible();
        if (process.env.INLET_SHOTS) await page.screenshot({ path: `${process.env.INLET_SHOTS}/webhooks-${theme}-${width}${open ? '-new' : ''}.png`, fullPage: true });
        expect(await page.evaluate(unreadable), `${theme} ${width} ${open}`).toEqual([]);
      }
    }
  }
});

test('a restored database says that its webhooks wait for the release too', async ({ page, request }) => {
  const s = await seed(request, 'held');
  await page.route('**/hold', (route) =>
    route.fulfill({ json: { held: true, emailDatabaseHeld: false, label: 'restored', since: null, waiting: { fromBackup: 0, acceptedSince: 0, webhooks: 3 }, lastActivityAt: null, mailMissing: null, toDecide: { replies: 0, conversations: [] } } }),
  );
  await signIn(page);
  await page.goto(`/support-databases/${s.databaseId}`);
  await page.getByRole('button', { name: 'Release it' }).click();
  await expect(page.getByRole('dialog')).toContainText('3 deliveries of webhooks wait, and leave after the release.');
});
