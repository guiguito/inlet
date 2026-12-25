import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { E2E } from '../env';

/**
 * Support databases in the interface (Customer Support 8.1, journey 5.1): creating one, how an application is
 * connected, its settings by role, and the addresses that Slack links to. The inbox itself has its own file.
 */
async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(E2E.adminEmail);
  await page.getByLabel('Password').fill(E2E.adminPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

async function seed(request: APIRequestContext, label: string) {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `Support ${label} ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/support-databases`, { data: { name: 'Mobile support' } })).json()).id as string;
  const key = async (type: 'publishable' | 'secret') => (await (await request.post(`/v1/projects/${projectId}/credentials`, { data: { type, label: `${type} key` } })).json()).secret as string;
  return { projectId, databaseId, base: `/v1/support-databases/${databaseId}`, publishable: await key('publishable'), secret: await key('secret') };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

/** Somebody writes from their application, signed in when `userId` is given. */
async function write(browser: Browser, s: Seeded, text: string, userId?: string) {
  const app = await browser.newContext({ baseURL: E2E.baseUrl });
  try {
    const token = userId && ((await (await app.request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: { authorization: `Bearer ${s.secret}` }, data: { userId, name: 'Ana Ruiz' } })).json()).token as string);
    const opened = await app.request.post(`${s.base}/client/conversations`, { headers: { authorization: `Bearer ${s.publishable}`, ...(token ? { 'inlet-user-token': token } : {}) }, data: { messageId: randomUUID(), text } });
    expect(opened.status(), await opened.text()).toBe(201);
    return (await opened.json()).conversation as { id: string; number: number };
  } finally {
    await app.close();
  }
}

/** Somebody of the team with this role, signed in. */
async function memberPage(browser: Browser, request: APIRequestContext, s: Seeded, role: 'viewer' | 'creator' | 'admin') {
  const { token } = (await (await request.post(`${s.base}/invitations`, { data: { role } })).json()) as { token: string };
  const context = await browser.newContext({ baseURL: E2E.baseUrl });
  const redeemed = await context.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `support-${role}-${Date.now()}@example.com`, password: 'a-long-enough-password' } });
  expect(redeemed.status()).toBe(200);
  return context.newPage();
}

const settings = (s: Seeded, panel: string) => `/support-databases/${s.databaseId}?tab=settings&panel=${panel}`;

test('an Admin creates a support database and learns how to connect an application', async ({ page, request, browser }) => {
  const s = await seed(request, 'create');
  await signIn(page);
  await page.goto(`/projects/${s.projectId}`);
  await expect(page.getByRole('heading', { name: 'Support databases' })).toBeVisible();
  await page.getByRole('button', { name: 'New support database' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill('Web support');
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();

  // 5.1: it opens on Channels. Reports is not built, so it is not named.
  await expect(page.getByRole('heading', { name: 'Web support' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Channels' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Reports' })).toHaveCount(0);
  const databaseId = new URL(page.url()).pathname.split('/').pop()!;
  expect(databaseId).toMatch(/^sup_/);
  const snippet = page.getByTestId('support-snippet-Browser');
  await expect(snippet).toContainText(databaseId);
  await expect(snippet).toContainText(s.publishable);
  await expect(snippet).not.toContainText('getUserToken');
  await expect(page.getByTestId('user-token-route-Node')).toHaveCount(0);

  const question = page.getByRole('radiogroup', { name: 'Do your users sign in?' });
  await question.getByRole('radio', { name: 'Yes' }).click();
  await expect(snippet).toContainText('getUserToken');
  await expect(snippet).toContainText('setUserId(null)');
  await expect(page.getByTestId('user-token-route-Node')).toContainText(`/v1/projects/${s.projectId}/user-tokens`);
  await expect(page.getByText('cannot read the answer on another')).toBeVisible();

  // The project page says how many wait for the team.
  await write(browser, s, 'The export stays empty.');
  await page.goto(`/projects/${s.projectId}`);
  const row = page.getByRole('row').filter({ hasText: 'Mobile support' });
  await expect(row.getByRole('cell').nth(1)).toHaveText('1');
  // And so does the switcher.
  await row.getByRole('link').click();
  await page.getByTestId('database-switcher').click();
  await expect(page.getByRole('menuitem', { name: /Mobile support.*1 waiting/ })).toBeVisible();
});

test('the general settings are saved, bounds are said, and deletion takes the exact name', async ({ page, request, browser }) => {
  const s = await seed(request, 'general');
  await write(browser, s, 'Hello');
  await signIn(page);
  await page.goto(settings(s, 'general'));
  const read = async () => (await request.get(s.base)).json();

  await page.getByLabel('Name people see').fill('Harbour help');
  await page.getByLabel('Default language').fill('pt-br');
  await page.getByRole('button', { name: 'Save what people see' }).click();
  await expect(page.getByText('What people see is saved.')).toBeVisible();
  await expect(page.getByLabel('Default language')).toHaveValue('pt-BR');

  // It cuts off every version that sends none, so it is asked about.
  await page.getByRole('switch', { name: 'Refuse whoever has no user token' }).click();
  await expect(page.getByRole('dialog')).toContainText('sends no user token');
  expect((await read()).userTokensRequired).toBe(false);
  await page.getByRole('dialog').getByRole('button', { name: 'Require user tokens' }).click();
  await expect(page.getByText('User tokens are required.')).toBeVisible();
  // The keyboard goes on from the switch that asked.
  await expect(page.getByRole('switch', { name: 'Refuse whoever has no user token' })).toBeFocused();

  const solving = page.getByRole('switch', { name: 'Solve them after some days' });
  await expect(solving).not.toBeChecked();
  await solving.click();
  const days = page.getByLabel('Days without an answer');
  await expect(days).toHaveValue('7');
  await days.fill('91');
  await page.getByRole('button', { name: 'Save automatic solving' }).click();
  // The browser says the bounds, and nothing is sent.
  expect(await days.evaluate((input: HTMLInputElement) => input.validity.rangeOverflow)).toBe(true);
  expect((await read()).autoSolveDays).toBeNull();
  await days.fill('14');
  await page.getByRole('button', { name: 'Save automatic solving' }).click();
  await expect(page.getByText('Automatic solving is saved.')).toBeVisible();

  // Keeping less is asked about, and keeping for ever is not.
  await page.getByLabel('Months without anything new').fill('6');
  await page.getByRole('button', { name: 'Save retention' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Shorten and delete' }).click();
  await expect(page.getByText('Retention is saved.')).toBeVisible();
  expect(await read()).toMatchObject({ publicName: 'Harbour help', defaultLanguage: 'pt-BR', userTokensRequired: true, autoSolveDays: 14, retentionMonths: 6 });
  await page.getByRole('switch', { name: 'Delete old conversations' }).click();
  await page.getByRole('button', { name: 'Save retention' }).click();
  await expect.poll(async () => (await read()).retentionMonths).toBeNull();

  // SU-134: who changed what.
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(page.getByTestId('activity-row').first()).toContainText('retention from 6 months to without limit');

  await page.getByRole('tab', { name: 'General' }).click();
  // Nothing is deleted before what goes with it could be said.
  await page.route('**/deletion-impact', (route) => route.abort());
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/to confirm/).fill('Mobile support');
  await expect(dialog.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
  await page.unroute('**/deletion-impact');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog).toContainText('This deletes 1 conversation');
  await expect(dialog).toContainText('1 waits for your team');
  await expect(dialog.getByRole('link', { name: 'as JSON' })).toHaveAttribute('href', `${s.base}/export?view=all&format=json`);
  await dialog.getByLabel(/to confirm/).fill('Mobile');
  await expect(dialog.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
  await dialog.getByLabel(/to confirm/).fill('Mobile support');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${s.projectId}$`));
  expect((await request.get(s.base)).status()).toBe(404);
});

test('one’s own name, tags, and a saved reply whose gaps are shown before it is used', async ({ page, request }) => {
  const s = await seed(request, 'replies');
  await signIn(page);
  await page.goto(settings(s, 'replies'));

  const name = page.getByLabel('Your name for the people you answer');
  await expect(name).toHaveValue('Support');
  await name.fill('Léa');
  await page.getByRole('button', { name: 'Save your name' }).click();
  await expect(page.getByText('People now see Léa on your replies.')).toBeVisible();

  await page.getByRole('button', { name: 'New tag' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill('Billing');
  await page.getByRole('dialog').getByRole('radio', { name: 'Teal' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Billing' })).toContainText('0');
  // SU-087: unique whatever its case, said where it was typed.
  await page.getByRole('button', { name: 'New tag' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill('billing');
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('billing');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'New saved reply' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Refund');
  await page.getByLabel('Shortcut').fill('refund');
  await page.getByRole('checkbox', { name: 'Billing' }).click();
  await page.getByLabel('Text in English').fill('Hello {{name | "there"}}, your refund for **{{appVersion}}** left. {{agent}}, about {{number}}');
  const preview = page.getByTestId('saved-reply-preview');
  await expect(preview).toContainText('Hello Ana, your refund for 1.4.2 left. Léa, about 1042');
  await page.getByRole('radio', { name: 'Who gave nothing' }).click();
  await expect(preview).toContainText('Hello there, your refund for {{appVersion}} left.');
  await expect(preview.getByRole('mark')).toHaveText('{{appVersion}}');
  await expect(page.getByTestId('saved-reply-gaps')).toContainText('appVersion');

  await page.getByLabel('Another language').fill('fr');
  await page.getByRole('button', { name: 'Add the language' }).click();
  await page.getByLabel('Text in French').fill('Bonjour');
  await page.getByRole('button', { name: 'Create the saved reply' }).click();
  const row = page.getByRole('row').filter({ hasText: 'Refund' });
  await expect(row).toContainText('English and French');
  const [saved] = (await (await request.get(`${s.base}/saved-replies`)).json()).savedReplies;
  expect(saved).toMatchObject({ name: 'Refund', shortcut: 'refund', texts: { fr: 'Bonjour' } });
  expect(saved.tagIds).toHaveLength(1);

  // What was typed is not lost to a press elsewhere.
  await row.getByRole('link', { name: 'Refund' }).click();
  await page.getByLabel('Text in French').fill('Bonsoir');
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Keep editing' }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Refund' })).toBeVisible();
  expect((await (await request.get(`${s.base}/saved-replies`)).json()).savedReplies[0].texts.fr).toBe('Bonsoir');

  await page.getByRole('button', { name: 'Delete the tag Billing' }).click();
  await expect(page.getByRole('dialog')).toContainText('0 conversations');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('No tags yet.')).toBeVisible();
});

test('key replies are off, and turning them on says what an agent reads here and asks for a name', async ({ page, request }) => {
  const s = await seed(request, 'keys');
  await signIn(page);
  await page.goto(settings(s, 'keys'));
  const toggle = page.getByRole('switch', { name: 'Let keys reply to people' });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('written by strangers');
  expect((await (await request.get(s.base)).json()).keyReplies).toBe(false);
  const confirm = dialog.getByRole('button', { name: 'Let keys reply' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Name people see on their replies').fill('Harbour assistant');
  await confirm.click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeFocused();
  expect(await (await request.get(s.base)).json()).toMatchObject({ keyReplies: true, keyReplyName: 'Harbour assistant' });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
});

test('a block is listed and lifted, and an erased person is called one', async ({ page, request, browser }) => {
  const s = await seed(request, 'blocked');
  await write(browser, s, 'Hello', 'user_ana');
  expect((await request.post(`${s.base}/blocks`, { data: { kind: 'user', value: 'user_ana', note: 'Insults' } })).status()).toBe(201);
  await signIn(page);
  await page.goto(settings(s, 'blocked'));
  await expect(page.getByRole('row').filter({ hasText: 'user_ana' })).toContainText('Insults');

  // SU-142: the block stands, and nothing says whose it is.
  await request.post(`/v1/projects/${s.projectId}/erasures`, { data: { kind: 'user', id: 'user_ana', confirm: 'user_ana', databases: [s.databaseId] } });
  await page.reload();
  const erased = page.getByRole('row').filter({ hasText: 'An erased person' });
  await expect(erased).toBeVisible();
  await expect(page.getByText('erased:')).toHaveCount(0);
  await erased.getByRole('button', { name: 'Lift' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Lift the block' }).click();
  await expect(page.getByText('Nobody is blocked')).toBeVisible();
  // The button went with its row: the keyboard goes on from the panel.
  await expect(page.getByText('can no longer write from your app')).toBeFocused();
});

test('Slack is told what the team chooses, at two levels of content', async ({ page, request }) => {
  const s = await seed(request, 'slack');
  await signIn(page);
  await page.goto(settings(s, 'notifications'));
  await expect(page.getByRole('radio')).toHaveCount(2);
  await expect(page.getByText('email address', { exact: false })).toHaveCount(0);
  await expect(page.getByText('the account name of whoever it is assigned to')).toBeVisible();
  for (const kind of ['A new conversation', 'A new message', 'A conversation is assigned', 'Conversations lose their assignee', 'Proposed replies wait', 'Conversations are held']) await expect(page.getByRole('switch', { name: kind })).toBeChecked();
  await page.getByRole('switch', { name: 'A new message' }).click();
  await expect(page.getByRole('switch', { name: 'A new message' })).not.toBeChecked();
  expect((await (await request.get(`${s.base}/slack-notifications`)).json()).supportKinds.support_person_replied).toBe(false);
});

test('a Viewer reads the settings and changes none; a Creator changes what is theirs', async ({ request, browser }) => {
  const s = await seed(request, 'roles');
  await request.post(`${s.base}/tags`, { data: { name: 'Billing' } });
  await request.post(`${s.base}/saved-replies`, { data: { name: 'Refund', shortcut: 'refund', texts: { en: 'Your refund left.' } } });
  await request.post(`${s.base}/blocks`, { data: { kind: 'user', value: 'user_bo' } });
  for (const role of ['viewer', 'creator'] as const) {
    const page = await memberPage(browser, request, s, role);
    const refused: string[] = [];
    page.on('response', (response) => response.status() === 403 && refused.push(`${response.request().method()} ${new URL(response.url()).pathname}`));
    const canEdit = role === 'creator';

    await page.goto(settings(s, 'general'));
    await expect(page.getByLabel('Name', { exact: true })).toBeEnabled({ enabled: canEdit });
    await expect(page.getByLabel('Name people see')).toBeDisabled();
    for (const name of ['Refuse whoever has no user token', 'Solve them after some days', 'Delete old conversations']) await expect(page.getByRole('switch', { name })).toBeDisabled();
    await expect(page.getByText(canEdit ? 'You can rename it. Only an Admin can change the rest.' : 'Only an Admin can change these settings.')).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Notifications' })).toHaveCount(canEdit ? 1 : 0);
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);

    await page.goto(settings(s, 'replies'));
    await expect(page.getByRole('row').filter({ hasText: 'Refund' })).toBeVisible();
    for (const name of ['New tag', 'New saved reply', 'Save your name', 'Edit the tag Billing']) await expect(page.getByRole('button', { name })).toHaveCount(canEdit ? 1 : 0);
    await page.getByRole('link', { name: 'Refund' }).click();
    await expect(page.getByLabel('Text in English')).toBeEnabled({ enabled: canEdit });

    await page.goto(settings(s, 'keys'));
    await expect(page.getByRole('switch', { name: 'Let keys reply to people' })).toBeDisabled();
    await page.goto(settings(s, 'blocked'));
    await expect(page.getByText('user_bo')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Lift' })).toHaveCount(canEdit ? 1 : 0);

    // Channels: the keys are a project Admin's to read, and the snippet keeps a placeholder.
    await page.goto(`/support-databases/${s.databaseId}?tab=channels`);
    await expect(page.getByTestId('support-snippet-Browser')).toContainText('ipk_your_publishable_client_key');
    await expect(page.getByText('managed by a project Admin')).toBeVisible();
    expect(refused.filter((one) => !one.endsWith('/credentials') && !one.startsWith('GET /v1/projects/'))).toEqual([]);
    await page.context().close();
  }
});

test('an Admin of the support database alone goes back to the projects once it is deleted', async ({ request, browser }) => {
  const s = await seed(request, 'alone');
  const page = await memberPage(browser, request, s, 'admin');
  await page.goto(settings(s, 'general'));
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog').getByLabel(/to confirm/).fill('Mobile support');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page).toHaveURL(`${E2E.baseUrl}/`);
  await page.context().close();
});

test('a saved reply keeps what a colleague wrote meanwhile', async ({ page, request }) => {
  const s = await seed(request, 'colleague');
  await request.post(`${s.base}/tags`, { data: { name: 'Billing' } });
  const reply = (await (await request.post(`${s.base}/saved-replies`, { data: { name: 'Refund', shortcut: 'refund', texts: { en: 'Old', fr: 'Ancien' } } })).json()).id as string;
  await signIn(page);
  await page.goto(`${settings(s, 'replies')}&open=${reply}`);
  await expect(page.getByLabel('Text in English')).toHaveValue('Old');
  await page.getByRole('tab', { name: 'Channels' }).click();
  await request.patch(`${s.base}/saved-replies/${reply}`, { data: { texts: { en: 'New', fr: 'Ancien' } } });
  // Past the five seconds a read is trusted for: the page opens on the old text, and reads again.
  await page.waitForTimeout(5_500);
  await page.goBack();
  await expect(page.getByLabel('Text in English')).toHaveValue('New');
  await page.getByLabel('Text in French').fill('Nouveau');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Refund' })).toBeVisible();
  expect((await (await request.get(`${s.base}/saved-replies`)).json()).savedReplies[0].texts).toEqual({ en: 'New', fr: 'Nouveau' });

  // Written while the reply is open: only the language that is changed here is replaced.
  await page.getByRole('link', { name: 'Refund' }).click();
  // A tag ticked and unticked is no change.
  await page.getByRole('checkbox', { name: 'Billing' }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await page.getByRole('checkbox', { name: 'Billing' }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByLabel('Text in French').fill('Encore');
  await request.patch(`${s.base}/saved-replies/${reply}`, { data: { name: 'Refunds', texts: { en: 'Newer', fr: 'Nouveau' } } });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Refunds' })).toBeVisible();
  expect((await (await request.get(`${s.base}/saved-replies`)).json()).savedReplies[0].texts).toEqual({ en: 'Newer', fr: 'Encore' });
});

test('a message shows in the inbox by itself', async ({ page, request, browser }) => {
  const s = await seed(request, 'live');
  await signIn(page);
  await page.goto(`/support-databases/${s.databaseId}?tab=inbox`);
  await expect(page.getByText('Nobody has written yet')).toBeVisible();
  const { id } = await write(browser, s, 'Is anybody there?');
  await expect(page.getByRole('row').filter({ hasText: 'Is anybody there?' })).toBeVisible({ timeout: 8_000 });
  await page.getByRole('link', { name: 'Is anybody there?' }).click();
  await request.post(`${s.base}/conversations/${id}/notes`, { data: { markdown: 'I take it.' } });
  await expect(page.getByText('I take it.')).toBeVisible({ timeout: 8_000 });
});

test('a switch that is on, and code beside its copy button, can be read', async ({ page, request }) => {
  const s = await seed(request, 'parts');
  await signIn(page);
  await page.evaluate(() => localStorage.setItem('inlet-theme', 'dark'));
  await page.goto(settings(s, 'notifications'));
  const parts = page.getByRole('switch', { name: 'A new message' });
  await expect(parts).toBeChecked();
  const [track, thumb] = await parts.evaluate((root) => {
    const canvas = document.createElement('canvas').getContext('2d')!;
    return [root, root.firstElementChild!].map((part) => {
      canvas.fillStyle = getComputedStyle(part).backgroundColor;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    });
  });
  expect((Math.max(track!, thumb!) + 0.05) / (Math.min(track!, thumb!) + 0.05)).toBeGreaterThan(3);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/support-databases/${s.databaseId}?tab=channels`);
    const code = (await page.getByTestId('support-snippet-Browser').boundingBox())!;
    const copy = (await page.getByRole('button', { name: 'Copy the Browser snippet' }).boundingBox())!;
    expect(code.x + code.width).toBeLessThanOrEqual(copy.x);
  }
});

test('the addresses Slack links to open what they name, and conversations can be exported', async ({ page, request, browser }) => {
  const s = await seed(request, 'inbox');
  await signIn(page);
  await page.goto(`/support-databases/${s.databaseId}`);
  await expect(page.getByRole('tab', { name: 'Inbox' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('link', { name: 'Connect an application' }).click();
  await expect(page.getByRole('tab', { name: 'Channels' })).toHaveAttribute('aria-selected', 'true');

  const first = await write(browser, s, 'The export stays empty.', 'user_ana');
  const second = await write(browser, s, '<img src=x onerror=alert(1)> buy this');
  await request.post(`${s.base}/conversations/${second.id}/spam`);

  await page.goto(`/support-databases/${s.databaseId}?tab=inbox`);
  await expect(page.getByRole('row').filter({ hasText: 'The export stays empty.' })).toContainText('New');
  await page.goto(`/support-databases/${s.databaseId}?tab=inbox&view=unassigned`);
  await expect(page.getByLabel('View')).toHaveValue('unassigned');
  await expect(page.getByRole('row').filter({ hasText: 'The export stays empty.' })).toBeVisible();
  await page.goto(`/support-databases/${s.databaseId}?tab=inbox&view=filtered`);
  await expect(page.getByRole('link', { name: '<img src=x onerror=alert(1)> buy this' })).toBeVisible();
  await page.goto(`/support-databases/${s.databaseId}?tab=inbox&conversation=${first.id}`);
  await expect(page.getByRole('heading', { name: 'The export stays empty.' })).toBeVisible();
  await expect(page.getByText(`Conversation ${first.number}`)).toBeVisible();
  await page.getByRole('button', { name: 'Inbox', exact: true }).click();
  await expect(page.getByLabel('View')).toHaveValue('to_answer');

  await page.getByRole('button', { name: 'Export' }).click();
  await expect(page.getByRole('menuitem', { name: /JSON/ })).toHaveAttribute('href', `${s.base}/export?view=all&format=json`);
  await page.getByRole('menuitem', { name: /One person/ }).click();
  await page.getByRole('dialog').getByLabel('Their user ID').fill('user_ana');
  const download = page.waitForEvent('download');
  await page.getByRole('dialog').getByRole('button', { name: 'Export' }).click();
  expect((await download).suggestedFilename()).toContain(s.databaseId);
});

test('a project Admin ends every user token', async ({ page, request }) => {
  const s = await seed(request, 'tokens');
  const token = (await (await request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: { authorization: `Bearer ${s.secret}` }, data: { userId: 'user_ana' } })).json()).token as string;
  const asAna = () => request.get(`${s.base}/client/conversations`, { headers: { authorization: `Bearer ${s.publishable}`, 'inlet-user-token': token } });
  expect((await asAna()).status()).toBe(200);
  await signIn(page);
  await page.goto(`/projects/${s.projectId}?tab=keys`);
  await page.getByRole('button', { name: 'End all tokens' }).click();
  await expect(page.getByRole('dialog')).toContainText('stops working at once');
  // What fails is said in the dialog, which stays.
  await page.route('**/user-tokens/revoke', (route) => route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'Something went wrong.' } } }));
  await page.getByRole('dialog').getByRole('button', { name: 'End all tokens' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Something went wrong.');
  await page.unroute('**/user-tokens/revoke');
  await page.getByRole('dialog').getByRole('button', { name: 'End all tokens' }).click();
  await expect(page.getByText('Every user token has ended.')).toBeVisible();
  expect((await asAna()).status()).toBe(401);
});

test('every screen reads at AA in both themes, fits a phone, and is reached by keyboard', async ({ page, request, browser }) => {
  const s = await seed(request, 'looks');
  await request.post(`${s.base}/tags`, { data: { name: 'Billing' } });
  await request.post(`${s.base}/saved-replies`, { data: { name: 'Refund', shortcut: 'refund', texts: { en: 'Hello {{name}}, your refund left.' } } });
  await request.post(`${s.base}/blocks`, { data: { kind: 'user', value: 'user_bo', note: 'Insults' } });
  await write(browser, s, 'The export stays empty.');
  await signIn(page);
  const screens = ['tab=inbox', 'tab=channels', ...['general', 'replies', 'keys', 'blocked', 'notifications', 'access', 'activity'].map((panel) => `tab=settings&panel=${panel}`)];
  for (const [theme, width] of [['light', 1280], ['dark', 1280], ['light', 390], ['dark', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const screen of screens) {
      await page.goto(`/support-databases/${s.databaseId}?${screen}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Mobile support' })).toBeVisible();
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
      expect(await page.evaluate(unreadable), `${theme} ${width} ${screen}`).toEqual([]);
    }
  }
  // Keyboard: along the tabs, and into the open one.
  await page.goto(`/support-databases/${s.databaseId}?tab=inbox`);
  await page.getByRole('tab', { name: 'Inbox' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Channels' })).toBeFocused();
  await expect(page.getByRole('radio', { name: 'No' })).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('radio', { name: 'No' })).toBeFocused();
  // As long as a finger does: Radix chooses while the key is down.
  await page.keyboard.press('ArrowUp', { delay: 50 });
  await expect(page.getByTestId('user-token-route-Node')).toBeVisible();
});

/** In the page: what is wider than the screen, and every text under 4.5:1 on what is behind it. What is disabled or decorative is exempt (WCAG 1.4.3). */
function unreadable(): string[] {
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const rgba = (color: string) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
    return [r!, g!, b!, a! / 255] as const;
  };
  const over = (top: readonly number[], under: readonly number[]) => [0, 1, 2].map((i) => top[i]! * top[3]! + under[i]! * (1 - top[3]!));
  const behind = (element: Element | null): number[] => {
    if (!element) return [255, 255, 255];
    const color = rgba(getComputedStyle(element).backgroundColor);
    return color[3] === 1 ? [...color] : over(color, behind(element.parentElement));
  };
  const light = (color: readonly number[]) => [0.2126, 0.7152, 0.0722].reduce((sum, share, i) => sum + share * (color[i]! / 255 <= 0.04045 ? color[i]! / 255 / 12.92 : ((color[i]! / 255 + 0.055) / 1.055) ** 2.4), 0);
  const found = document.documentElement.scrollWidth > document.documentElement.clientWidth ? ['scrolls sideways'] : [];
  for (const element of document.querySelectorAll('body *')) {
    const own = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim());
    if (!own || element.closest('option, [aria-hidden="true"], :disabled, [data-disabled], .sr-only, script, style') || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const back = behind(element);
    const [a, b] = [light(over(rgba(getComputedStyle(element).color), back)), light(back)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) found.push(`${ratio.toFixed(2)}: ${element.textContent!.trim().slice(0, 50)}`);
  }
  return found;
}
