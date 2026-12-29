import { spawn, type ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { FakeSes, REGION } from '../../apps/api/test/setup/fake-ses';
import { E2E } from '../env';
import { serverEnv } from '../server-env.mjs';

/**
 * An email database restored from a backup (hub section 11): a second server is started on the same data under INLET_EMAIL_HOLD, as an
 * operator does after a restore, and an Admin reads what waits before releasing it.
 */
const PORT = E2E.linkDomainPort + 20;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const LABEL = 'after-the-restore';
let held: ChildProcess;
const ses = new FakeSes();

test.beforeAll(async () => void (await ses.open(E2E.sesPort)));
test.afterAll(async () => {
  await ses.close();
  if (held && held.exitCode === null) await new Promise((resolve) => (held.once('exit', resolve), held.kill('SIGTERM')));
});

test('says that nothing is sent, what waits and what is lost, and an Admin releases it', async ({ request, browser }) => {
  test.setTimeout(90_000);
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `Restored ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const at = `/v1/email-databases/${databaseId}`;
  const sent = await request.post(`${at}/messages`, { data: { to: 'ada@test.inlet', sendAt: new Date(Date.now() + 86_400_000).toISOString(), content: { en: { format: 'text', subject: 'Later', preheader: '', text: 'Later.' } } } });
  expect(sent.status(), await sent.text()).toBe(202);
  const { id: messageId } = await sent.json();
  const connected = await request.post(`${at}/connections`, { data: { name: 'Amazon SES', provider: 'ses', settings: { region: REGION, accessKeyId: 'AKIAE2ETEST000000001', secretAccessKey: 'e2eSecretOfNobody0123456789abcdefghijkl' } } });
  expect(connected.status(), await connected.text()).toBe(201);
  // Its suppression list is long to read again: two a page and a second between pages, so for as long as this test may take.
  ses.suppressed = Array.from({ length: 1_000 }, (_, i) => ({ EmailAddress: `gone-${i}@example.org`, Reason: 'BOUNCE', LastUpdateTime: 1_700_000_000 }));

  held = spawn('node', ['--import', './e2e/server-fakes.mjs', 'apps/api/dist/server.js'], { env: { ...process.env, ...serverEnv(), INLET_PORT: String(PORT), INLET_PUBLIC_URL: ORIGIN, INLET_EMAIL_HOLD: LABEL }, stdio: 'ignore' });
  await expect.poll(async () => (await fetch(`${ORIGIN}/v1/health`).catch(() => null))?.status, { timeout: 40_000 }).toBe(200);

  const { token } = await (await request.post(`${at}/invitations`, { data: { role: 'viewer' } })).json();
  const guest = await browser.newContext({ baseURL: ORIGIN });
  await guest.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `held-${Date.now()}@example.com`, password: 'a-long-enough-password' } });
  const viewer = await guest.newPage();
  await viewer.goto(`/email-databases/${databaseId}`);
  await expect(viewer.getByTestId('hold')).toContainText('Only an Admin can release it.');
  await expect(viewer.getByRole('button', { name: 'Release it' })).toHaveCount(0);
  await guest.close();

  const context = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 1440, height: 900 } });
  await context.request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const page = await context.newPage();
  // Over every group, and on a phone.
  for (const [width, tab, theme] of [[390, 'people', 'light'], [1440, 'settings', 'dark'], [1440, 'delivery', 'light']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/email-databases/${databaseId}?tab=${tab}`);
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    await page.reload();
    const banner = page.getByTestId('hold');
    await expect(banner.getByRole('heading', { name: 'Nothing is sent: this email database was restored from a backup' })).toBeVisible();
    await expect(banner).toContainText('1 transactional');
    await expect(banner).toContainText('They may have left since, so none is sent');
    await expect(banner).toContainText('The last activity in the backup');
    // What to do before the release is said before it, with the way.
    await expect(banner.getByRole('link', { name: 'import it as suppressions' })).toHaveAttribute('href', /panel=suppressions/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath(`hold-${width}-${theme}.png`), fullPage: true });
  }
  // While a list is read the release waits, and says for what. One that cannot be read does not hold it for ever.
  const banner = page.getByTestId('hold');
  await expect(banner).toContainText('The suppression list of Amazon SES is being read again.');
  await expect(banner.getByRole('button', { name: 'Release it' })).toBeDisabled();
  await expect(banner).toContainText('Once the lists below are read');
  ses.denied.add('ses:ListSuppressedDestinations');
  await expect(banner).toContainText('The suppression list of Amazon SES could not be read', { timeout: 45_000 });
  await expect(banner).toContainText('Whoever it holds could be written to again.');
  await page.getByRole('button', { name: 'Release it' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('1 message that waited in the backup will be marked as unknown');
  await expect(dialog).toContainText('is not known here as having left');
  await expect(dialog.getByRole('button', { name: 'Release it' })).toBeDisabled();
  await dialog.getByLabel(/to confirm/).fill(LABEL);
  await dialog.getByRole('button', { name: 'Release it' }).click();
  await expect(page.getByTestId('hold')).toHaveCount(0);
  expect((await (await request.get(`${at}/messages/${messageId}`)).json()).state).toBe('unknown');
  await page.goto(`/email-databases/${databaseId}?tab=settings&panel=activity`);
  await expect(page.getByText('Released after a restore from a backup: 1 message marked as unknown.')).toBeVisible();
  await context.close();
});

test('answers whether a restored campaign had left', async ({ request, browser }) => {
  test.setTimeout(120_000);
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `Restored campaigns ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const at = `/v1/email-databases/${databaseId}`;
  const ok = async (path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') => {
    const answer = await request.fetch(`${at}${path}`, { method, ...(data === undefined ? {} : { data }) });
    expect(answer.ok(), `${path} ${await answer.text()}`).toBe(true);
    return answer.json();
  };
  const [list] = (await ok('/lists')).lists;
  for (const { id } of (await ok('/senders')).senders) await ok(`/senders/${id}`, { postalAddress: '1 Quay Street, Brest' }, 'PATCH');
  for (const n of [1, 2, 3]) await ok('/contacts', { address: `p${n}@example.com`, subscriptions: [{ list: list.id, consent: 'x' }] });
  const ids: string[] = [];
  for (const name of ['Autumn release', 'Winter sale']) {
    const { id } = await ok('/campaigns', { name, listId: list.id, content: { en: { format: 'blocks', subject: name, preheader: '', markdown: 'It is here.' } } });
    await ok(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'Europe/Paris', confirmRecipientCount: 3 }, 'PUT');
    ids.push(id);
  }
  // Under a label of its own, on a server of its own: the one before may still be there.
  const port = PORT + 20;
  const origin = `http://127.0.0.1:${port}`;
  const label = 'restored-again';
  const server = spawn('node', ['--import', './e2e/server-fakes.mjs', 'apps/api/dist/server.js'], { env: { ...process.env, ...serverEnv(), INLET_PORT: String(port), INLET_PUBLIC_URL: origin, INLET_EMAIL_HOLD: label }, stdio: 'ignore' });
  try {
    await expect.poll(async () => (await fetch(`${origin}/v1/health`).catch(() => null))?.status, { timeout: 40_000 }).toBe(200);
    const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
    await context.request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
    const page = await context.newPage();
    await page.goto(`/email-databases/${databaseId}?tab=people`);
    const waiting = page.getByTestId('hold-sendings');
    await expect(waiting).toContainText('Had they left?');
    await expect(waiting).toContainText('The release sends none of them');
    await expect(waiting.getByRole('listitem')).toHaveCount(2);
    await expect(waiting.getByRole('listitem').first()).toContainText('3 people');
    for (const [width, theme] of [[1440, 'light'], [390, 'dark']] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
      await page.reload();
      await expect(waiting).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: test.info().outputPath(`hold-sendings-${width}-${theme}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole('button', { name: 'Release it' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('2 issues and campaigns are not sent by this');
    await dialog.getByLabel(/to confirm/).fill(label);
    await dialog.getByRole('button', { name: 'Release it' }).click();
    await expect(page.getByTestId('hold')).toHaveCount(0);
    // The banner has gone, and the questions have not.
    await page.goto(`/email-databases/${databaseId}`);
    await expect(page.getByTestId('attention').getByRole('link', { name: 'Open the campaign' })).toHaveCount(2);

    await page.goto(`/email-databases/${databaseId}?tab=messages&panel=campaigns&open=${ids[0]}`);
    await page.getByTestId('why').getByRole('button', { name: 'It had left' }).click();
    await dialog.getByRole('button', { name: 'It had left' }).click();
    await expect(page.getByTestId('sending-state')).toContainText('Stopped');
    await page.goto(`/email-databases/${databaseId}?tab=messages&panel=campaigns&open=${ids[1]}`);
    await page.getByTestId('why').getByRole('button', { name: 'It had not left' }).click();
    await dialog.getByRole('button', { name: /to 3 people|3 people/ }).click();
    await expect(page.getByTestId('sending-state')).toContainText('Scheduled');
    expect((await ok(`/campaigns/${ids[1]}`)).state).toBe('scheduled');
    await context.close();
  } finally {
    if (server.exitCode === null) await new Promise((resolve) => (server.once('exit', resolve), server.kill('SIGTERM')));
  }
});
