import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { Client } from 'pg';
import { quotaLeft, timeToSend } from '../../apps/web/src/lib/email-sendings';
import { E2E } from '../env';

/**
 * Campaigns in the browser (hub 8.1, EM-600 to EM-672, EM-150, EM-151, EM-217 to EM-229, EM-260 to EM-263, EM-405): written, sent and watched from
 * one page, through the real server, its runner and its worker on the test connection. The last tests leave a picture of each screen.
 */

test.use({ viewport: { width: 1440, height: 900 } });

type Json = Record<string, any>;
type Seeded = Awaited<ReturnType<typeof seed>>;
const CONTENT = { en: { format: 'blocks', subject: 'Offline mode is here', preheader: 'It works on a train', markdown: 'Hello {{first_name | "there"}}, it works without a network.\n\n[CTA: Try it -> https://example.com/offline]' } };
const BY_HAND = (percent: number) => ({ steps: [{ percent, release: 'by_itself' }, { rest: true }], release: 'by_hand', everyMinutes: 240 });

async function seed(request: APIRequestContext, name: string) {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `${name} ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const raw = (path: string, body?: unknown, method?: string) => request.fetch(`/v1/email-databases/${databaseId}${path}`, { method: method ?? (body === undefined ? 'GET' : 'POST'), ...(body === undefined ? {} : { data: body }) });
  const api = async (path: string, body?: unknown, method?: string): Promise<Json> => {
    const response = await raw(path, body, method);
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const [list] = (await api('/lists')).lists;
  // EM-245: marketing needs one.
  for (const { id } of (await api('/senders')).senders) await api(`/senders/${id}`, { postalAddress: '1 Quay Street, 29200 Brest, France' }, 'PATCH');
  /** Through a file, so that each has the import they came from. */
  const people = async (addresses: string[], { filename = 'people.csv', tags = [] as string[] } = {}): Promise<string> => {
    const { id } = await api('/imports', { csv: ['email,first', ...addresses.map((address, n) => `${address},Person ${n + 1}`)].join('\n'), filename });
    await api(`/imports/${id}/start`, { header: true, columns: [{ column: 0, to: 'address' }, { column: 1, to: 'firstName' }], list: list.id, consent: 'They asked for it on example.com', tags });
    await expect.poll(async () => (await api(`/imports/${id}`)).state, { timeout: 20_000 }).toBe('finished');
    return id;
  };
  const write = (more: Json = {}): Promise<Json> => api('/campaigns', { name: 'Offline mode', content: CONTENT, listId: list.id, ...more });
  const read = (id: string) => api(`/campaigns/${id}`);
  const count = async (id: string) => (await api(`/sendings/${id}/preflight`, {})).recipients as number;
  const sendNow = async (id: string) => api(`/sendings/${id}/send`, { confirmRecipientCount: await count(id) });
  const state = (id: string, is: string, timeout = 30_000) => expect.poll(async () => (await read(id)).state, { timeout }).toBe(is);
  const handed = (id: string, wave = 1) => expect.poll(async () => (await read(id)).waves[wave - 1]?.handedOverAt ?? null, { timeout: 30_000 }).not.toBeNull();
  return { projectId, databaseId, request, raw, api, list, people, write, read, count, sendNow, state, handed, at: (search = '') => `/email-databases/${databaseId}?tab=messages&panel=campaigns${search}` };
}
async function signIn(page: Page) {
  await page.context().request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
}
async function as(browser: Browser, s: Seeded, role: 'viewer' | 'creator'): Promise<Page> {
  const { token } = await s.api('/invitations', { role });
  const guest = await browser.newContext({ baseURL: E2E.baseUrl, viewport: { width: 1440, height: 900 } });
  expect((await guest.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `${role}-${Date.now()}-${Math.random()}@example.com`, displayName: `A ${role}`, password: 'a-long-enough-password' } })).ok()).toBe(true);
  return guest.newPage();
}
async function sql(text: string, values: unknown[] = []) {
  const db = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await db.connect();
  try {
    return await db.query(text, values);
  } finally {
    await db.end();
  }
}
const named = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}@example.com`);
const saved = (page: Page) => expect(page.getByTestId('save-state')).toHaveText('Saved', { timeout: 15_000 });
const dialog = (page: Page) => page.getByRole('dialog');
const acts = async (page: Page) => (await page.getByTestId('campaign-acts').getByRole('button').allTextContents()).map((one) => one.trim());
const noSideways = async (page: Page, what: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), what).toBeLessThanOrEqual(0);

// --- Written and sent ---------------------------------------------------------------------------

test('writes a campaign for a list and a segment, tests two subjects, sets a goal, releases 5%, and the next wave leaves by itself', async ({ page, request }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'Written');
  await s.people(named('beta', 100), { tags: ['beta'] });
  await s.people(named('other', 20));
  await s.api('/segments', { name: 'Beta testers', description: '', definition: { match: 'all', groups: [{ match: 'all', rules: [{ field: 'tag', operator: 'equals', value: 'beta' }] }] } });
  await s.api('/events', { contact: { address: 'beta1@example.com' }, name: 'offline_used', params: { minutes: 3 } });
  await signIn(page);
  await page.goto(s.at());
  await expect(page.getByText('No campaign yet')).toBeVisible();
  await page.getByRole('link', { name: 'New campaign' }).first().click();
  await page.getByLabel('Name', { exact: true }).fill('Offline mode');
  await page.getByRole('button', { name: 'Create the campaign' }).click();
  await expect(page.getByRole('heading', { name: 'Offline mode', level: 2 })).toBeVisible();

  // Who.
  const count = page.getByTestId('audience-count');
  await expect(count).toContainText('120 people');
  await page.getByLabel('Narrowed by').selectOption({ label: 'A saved segment' });
  // Chosen and not said which: it never means everybody.
  await expect(count).toContainText('Choose a segment');
  await page.getByLabel('Segment', { exact: true }).selectOption({ label: 'Beta testers' });
  await expect(count).toContainText('100 people');

  // What.
  await page.getByLabel('Subject', { exact: true }).fill('Offline mode is here');
  await page.getByRole('toolbar', { name: 'Write in the message' }).getByRole('button', { name: 'Add a block' }).click();
  await page.getByRole('menuitem', { name: /^Text/ }).click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-block]') !== null)).toBe(true);
  await page.keyboard.type('It works on a train.');

  // Two subjects.
  await page.getByRole('switch', { name: 'Test two versions' }).click();
  await page.getByLabel('Subject of version B').fill('No network, no problem');
  await page.getByLabel('Share of the test, in %').fill('100');
  await expect(page.getByTestId('test-sizes')).toContainText('50 receive A and 50 receive B');

  // A goal.
  await page.getByRole('switch', { name: 'Set a goal' }).click();
  await expect(page.getByTestId('goal-field')).toContainText('Choose the event');
  await page.getByLabel('Event', { exact: true }).fill('offline_forgotten');
  await expect(page.getByTestId('goal-field')).toContainText('No event of this name was ever reported');
  await page.getByLabel('Event', { exact: true }).fill('offline_used');
  await expect(page.getByTestId('goal-field')).not.toContainText('No event of this name was ever reported');

  // 5%, and the rest by itself.
  await page.getByRole('radio', { name: 'In waves' }).click();
  await page.getByLabel('Plan', { exact: true }).selectOption({ label: '20%, then everyone left' });
  await page.getByLabel('Size of wave 1').fill('5');
  await expect(page.getByTestId('plan-field')).toContainText('5 people');
  await expect(page.getByTestId('plan-field')).toContainText('95 people');
  await page.getByLabel('Unit of: Time between two waves').selectOption('minutes');
  await page.getByLabel('Time between two waves', { exact: true }).fill('1');
  await saved(page);

  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(page)).toContainText('100 people');
  await expect(dialog(page)).toContainText('5 people first');
  await dialog(page).getByRole('button', { name: 'Send to 100 people' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByTestId('sending-state')).toContainText('Being sent');
  const waves = page.getByTestId('wave-table');
  await expect(waves).toContainText('5', { timeout: 20_000 });
  await expect(page.getByTestId('next-wave')).toContainText('95 people');
  await expect(page.getByTestId('next-wave')).toContainText(/In \d+ (?:s|min)/, { timeout: 20_000 });
  const id = new URL(page.url()).searchParams.get('open')!;
  expect(await s.read(id)).toMatchObject({ draft: { test: { what: 'subject', sharePercent: 100, b: { subjects: { en: 'No network, no problem' } } }, goal: { event: 'offline_used' } }, audience: { size: 100 } });
  // Nobody presses anything.
  await expect(page.getByTestId('sending-state')).toContainText('Sent', { timeout: 100_000 });
  await expect(waves.getByRole('row')).toHaveCount(3);
  await expect(waves).toContainText('By itself');
});

test('a bounce past the limit pauses it, the page says why, and a copy leaves out the import', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Bounces');
  await s.people(Array.from({ length: 40 }, (_, i) => `bounced+${i}@test.inlet`), { filename: 'old-tool.csv' });
  await s.people(named('good', 30));
  const { id } = await s.write({ plan: BY_HAND(64) });
  await s.sendNow(id);
  await s.state(id, 'paused');
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  const why = page.getByTestId('why');
  await expect(why).toContainText('The guard paused it');
  await expect(why).toContainText('bounced for good');
  await expect(why).toContainText('2%');
  await expect(why).toContainText('old-tool.csv');
  // Those of the test connection are a side of their own, and are shown when there is no other.
  await expect(page.getByTestId('campaign-report')).toContainText('Taken by the provider');
  expect(await acts(page)).toEqual(expect.arrayContaining(['Resume', 'Stop']));
  await why.getByRole('button', { name: 'Go on in a copy without them' }).click();
  await expect(dialog(page)).toContainText('old-tool.csv');
  await dialog(page).getByRole('button', { name: 'Stop it and make the copy' }).click();
  await expect(page.getByRole('heading', { name: 'Offline mode (follow-up)', level: 2 })).toBeVisible({ timeout: 30_000 });
  expect((await s.read(id)).state).toBe('stopped');
  const copy = await s.read(new URL(page.url()).searchParams.get('open')!);
  expect(copy).toMatchObject({ state: 'draft', followsId: id, followsWhat: 'not_released' });
  expect(copy.draft.audience.exclude.imports).toHaveLength(1);
  await expect(page.getByTestId('audience-field')).toContainText('old-tool.csv');
  await expect(page.getByTestId('audience-count')).toContainText(/\d+ (?:people|person)/);
});

test('somebody else edits the segment while the dialog is open: the new number is asked for', async ({ page, request }) => {
  const s = await seed(request, 'Another number');
  await s.people(named('a', 12), { tags: ['a'] });
  await s.people(named('b', 8), { tags: ['b'] });
  const definition = (tag: string) => ({ match: 'all', groups: [{ match: 'all', rules: [{ field: 'tag', operator: 'equals', value: tag }] }] });
  const segment = await s.api('/segments', { name: 'Some', description: '', definition: definition('a') });
  const { id } = await s.write({ audience: { segmentId: segment.id } });
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const send = dialog(page).getByRole('button', { name: 'Send to 12 people' });
  await expect(send).toBeEnabled();
  await s.api(`/segments/${segment.id}`, { definition: definition('b') }, 'PATCH');
  await send.click();
  await expect(dialog(page).getByRole('alert')).toContainText('It is for 8 people now, not 12. Nothing was sent.');
  expect((await s.read(id)).state).toBe('draft');
  // The keyboard is not on the button: a second Enter sends to nobody.
  await page.keyboard.press('Enter');
  expect((await s.read(id)).state).toBe('draft');
  await dialog(page).getByRole('button', { name: 'Send to 8 people' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await s.state(id, 'sent');
  expect((await s.read(id)).audience.size).toBe(8);
});

test('somebody else saves while the dialog is open: nothing is sent, and what they wrote is on the page', async ({ page, request }) => {
  const s = await seed(request, 'Stale');
  await s.people(named('p', 3));
  const made = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${made.id}`));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const send = dialog(page).getByRole('button', { name: 'Send to 3 people' });
  await expect(send).toBeEnabled();
  await s.api(`/campaigns/${made.id}`, { revision: made.revision, name: 'Theirs' }, 'PATCH');
  await send.click();
  await expect(dialog(page).getByRole('alert')).toContainText('Somebody changed this campaign since you opened this. It was not sent.');
  await expect(send).toHaveCount(0);
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { name: 'Theirs', level: 2 })).toBeVisible();
  expect((await s.read(made.id)).state).toBe('draft');
});

test('a double press sends once, an answer that is lost is looked up, and a failure is not taken for a send', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Once');
  await s.people(named('p', 3));
  await signIn(page);
  const posts: string[] = [];
  page.on('request', (one) => one.method() === 'POST' && one.url().endsWith('/send') && posts.push(one.url()));
  const open = async (id: string) => {
    await page.goto(s.at(`&open=${id}`));
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    return dialog(page).getByRole('button', { name: 'Send to 3 people' });
  };
  const first = await s.write({ name: 'Twice' });
  await (await open(first.id)).dblclick();
  await expect(page.getByTestId('sending-state')).toBeVisible();
  await s.state(first.id, 'sent');
  expect(posts).toHaveLength(1);

  // It was sent, and the answer never came.
  const second = await s.write({ name: 'Answer lost' });
  const lost = await open(second.id);
  await page.route('**/send', async (route) => (await route.fetch(), route.abort()));
  await lost.click();
  await expect(page.getByTestId('sending-state')).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await page.unroute('**/send');

  // It never arrived.
  const third = await s.write({ name: 'Never arrived' });
  const never = await open(third.id);
  await page.route('**/send', (route) => route.abort());
  await never.focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page).getByRole('alert')).toContainText('It was not sent');
  expect((await s.read(third.id)).state).toBe('draft');
  await page.unroute('**/send');

  // Nobody can tell: the page says so, and looks again before it offers to send.
  await page.route('**/v1/**', (route) => route.abort());
  await dialog(page).getByRole('button', { name: 'Send to 3 people' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('It may have been sent');
  await expect(dialog(page).getByRole('button', { name: /^Send to/ })).toHaveCount(0);
  await page.unroute('**/v1/**');
  await dialog(page).getByRole('button', { name: 'Look again' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('It was not sent');
  await expect(dialog(page).getByRole('button', { name: 'Send to 3 people' })).toBeVisible();
});

test('how long it takes is that of the slowest of three', () => {
  const connection = (rate: number | null, daily: number | null, usageToday = 0) => ({ usageToday, capabilities: { rate: { messages: rate }, daily: { messages: daily, window: 'utc_day' }, events: { arrive: 'webhook', proof: null } } }) as Parameters<typeof timeToSend>[1];
  expect(timeToSend(100_000, connection(null, null))).toEqual({ seconds: 250, days: 0 });
  // A tenth of the rate and of the quota is kept for receipts.
  expect(timeToSend(1_260, connection(14, null))).toEqual({ seconds: 100, days: 0 });
  expect(quotaLeft(connection(14, 50_000, 5_000))).toBe(40_000);
  expect(timeToSend(100_000, connection(14, 50_000, 5_000)).days).toBe(2);
  expect(timeToSend(1, connection(14, 50_000))).toEqual({ seconds: 1, days: 0 });
});

test('beyond 2,000 people a first tenth leaves, unless somebody says otherwise in the dialog', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'First tenth');
  await s.people(named('p', 2_100));
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(page)).toContainText('500 people first, then 1 more wave, 30 min after the one before.');
  await dialog(page).getByRole('checkbox', { name: 'Begin with a first tenth' }).click();
  await expect(dialog(page)).toContainText('Everybody at once.');
  // The choice was saved, on a revision of its own, which is the one that is sent.
  await dialog(page).getByRole('button', { name: 'Send to 2,100 people' }).click();
  await expect(page.getByTestId('wave-table')).toContainText('2,100', { timeout: 30_000 });
  expect((await s.read(id)).draft.skipFirstTenth).toBe(true);
});

test('failed messages are sent again by their number, and those nobody knows about only when somebody accepts it', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Again');
  await s.people([...named('p', 3), 'failed+1@test.inlet', 'failed+2@test.inlet', 'unknown+1@test.inlet']);
  const { id } = await s.write({ plan: { steps: [{ percent: 100, release: 'by_itself' }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
  await s.sendNow(id);
  await expect.poll(async () => (await s.read(id)).waves[0]?.figures.failed, { timeout: 30_000 }).toBe(2);
  // One that has nobody left ends, and is followed up instead.
  await s.state(id, 'sent');
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('button', { name: 'Follow it up' }).click();
  await dialog(page).getByRole('radio', { name: /Those whose message failed/ }).click();
  await expect(dialog(page)).toContainText('Nobody knows whether 1 message left');
  await expect(dialog(page).getByRole('button', { name: 'Make the draft' })).toBeDisabled();
  await dialog(page).getByRole('checkbox', { name: /may receive it twice/ }).click();
  await dialog(page).getByRole('button', { name: 'Make the draft' }).click();
  await expect(page.getByTestId('audience-count')).toContainText('3 people');

  // While it is under way they go again in place.
  const other = await s.write({ name: 'Under way', plan: { steps: [{ people: 5, release: 'by_itself' }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
  await s.sendNow(other.id);
  await s.handed(other.id);
  await expect.poll(async () => (await s.read(other.id)).waves[0].figures.failed, { timeout: 20_000 }).toBeGreaterThan(0);
  const failed = (await s.read(other.id)).waves[0].figures.failed as number;
  await page.goto(s.at(`&open=${other.id}`));
  await page.getByRole('button', { name: 'Send them again' }).click();
  await dialog(page).getByRole('button', { name: `Send again to ${failed} ${failed === 1 ? 'person' : 'people'}` }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(async () => (await s.api('/activity?limit=20')).activity.filter((one: Json) => one.kind === 'sending_retried').map((one: Json) => one.details.recipients)).toEqual([failed]);
});

test('a goal on an event of the product says whom it can count', async ({ page, request }) => {
  const s = await seed(request, 'Product goal');
  await s.people(named('p', 2));
  const analytics = await (await request.post(`/v1/projects/${s.projectId}/analytics-databases`, { data: { name: 'Harbour app', timezone: 'UTC' } })).json();
  await s.api('/analytics-link', { analyticsDatabaseId: analytics.id }, 'PUT');
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('switch', { name: 'Set a goal' }).click();
  const goal = page.getByTestId('goal-field');
  await goal.getByLabel('Where the event comes from').selectOption({ label: 'The product: Harbour app' });
  await goal.getByLabel('Event', { exact: true }).fill('chart_opened');
  await expect(goal).toContainText('Only people with a user ID can be followed into the product');
  await expect(goal).toContainText('No event of this name was ever reported');
  await saved(page);
  expect((await s.read(id)).draft.goal).toMatchObject({ source: 'analytics', event: 'chart_opened' });
});

// --- States -----------------------------------------------------------------------------------------

test('every state offers its acts and no other', async ({ page, request }) => {
  test.setTimeout(150_000);
  const s = await seed(request, 'States');
  await s.people(named('p', 20));
  await signIn(page);
  const shows = async (id: string, state: string, expected: string[]) => {
    await page.goto(s.at(`&open=${id}`));
    await expect(page.getByTestId('sending-state')).toContainText(state);
    await expect.poll(() => acts(page), { message: state }).toEqual(expected);
  };
  const draft = await s.write({ name: 'Draft', plan: BY_HAND(20) });
  await shows(draft.id, 'Draft', ['Send a test', 'Schedule', 'Send', 'More']);

  const scheduled = await s.write({ name: 'Scheduled' });
  await s.api(`/sendings/${scheduled.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'Asia/Tokyo', confirmRecipientCount: 20 }, 'PUT');
  await shows(scheduled.id, 'Scheduled', ['Send a test', 'Back to draft', 'Change the time', 'More']);
  await expect(page.getByTestId('why')).toContainText('09:00');
  await expect(page.getByTestId('why')).toContainText('Tokyo');
  await expect(page.getByTestId('why')).toContainText('for you');
  // EM-472: what is typed now is beside it, until it is put in its place.
  await page.getByLabel('Subject', { exact: true }).fill('Another subject');
  await saved(page);
  await expect(page.getByTestId('why')).toContainText('Changes not in the scheduled version');
  await page.getByRole('button', { name: 'Update the scheduled version' }).click();
  await dialog(page).getByRole('button', { name: 'Update it, for 20 people' }).click();
  await expect(page.getByTestId('why')).not.toContainText('Changes not in the scheduled version');
  expect((await s.read(scheduled.id)).changesNotInVersion).toBe(false);

  await s.sendNow(draft.id);
  await s.handed(draft.id);
  await shows(draft.id, 'Being sent', ['Pause', 'Release a wave', 'Hold the next wave', 'Stop', 'More']);
  await page.getByRole('button', { name: 'Hold the next wave' }).click();
  await expect(page.getByTestId('sending-state')).toContainText('On hold');
  await expect.poll(() => acts(page)).toEqual(['Let it go on', 'Release a wave', 'Stop', 'More']);
  await page.getByRole('button', { name: 'Release a wave' }).click();
  await dialog(page).getByLabel('How many').fill('3');
  await dialog(page).getByRole('button', { name: 'Release to 3 people' }).click();
  await expect(page.getByTestId('sending-state')).toContainText('Being sent');
  await expect(page.getByTestId('wave-table').getByRole('row')).toHaveCount(3);
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByTestId('sending-state')).toContainText('Paused');
  await expect(page.getByTestId('why')).toContainText('Your team paused it');
  await expect.poll(() => acts(page)).toEqual(['Resume', 'Stop', 'More']);
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await dialog(page).getByRole('button', { name: /^Resume, for 13 people/ }).click();
  await expect(page.getByTestId('sending-state')).toContainText('Being sent');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(dialog(page)).toContainText('13 people');
  await dialog(page).getByRole('button', { name: 'Stop it for good' }).click();
  await expect(page.getByTestId('sending-state')).toContainText('Stopped');
  await expect.poll(() => acts(page)).toEqual(['Follow it up', 'More']);
  await page.getByRole('button', { name: 'Follow it up' }).click();
  await dialog(page).getByRole('radio', { name: /Those it was stopped before/ }).click();
  await dialog(page).getByRole('button', { name: 'Make the draft' }).click();
  await expect(page.getByRole('heading', { name: 'Draft (follow-up)', level: 2 })).toBeVisible();
  await expect(page.getByTestId('audience-count')).toContainText('13 people');

  // The first one goes with what follows it, and says so.
  await page.goto(s.at(`&open=${draft.id}`));
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(dialog(page)).toContainText('1 campaign that follows it');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await expect(page.getByTestId('control-room').getByText('Archived', { exact: true })).toBeVisible();
  await page.goto(s.at());
  await expect(page.getByRole('link', { name: 'Draft', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Scheduled', exact: true })).toBeVisible();
});

test('a version is chosen by a person, once, and the others receive it', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Versions');
  await s.people(named('p', 40));
  const { id } = await s.write({ test: { what: 'subject', b: { subjects: { en: 'Other words' } }, sharePercent: 50, splitPercent: 50, choose: 'person' } });
  await s.sendNow(id);
  await s.handed(id);
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  const results = page.getByTestId('test-results');
  await expect(results).toContainText('Other words');
  await expect(page.getByTestId('next-wave')).toContainText('wait for the version you choose');
  await expect(page.getByRole('button', { name: 'Release a wave' })).toHaveCount(0);
  await results.getByRole('button', { name: 'Choose B for the others' }).click();
  // It is not a send: the plan says when they leave.
  await expect(dialog(page)).toContainText('4 h after the test');
  await dialog(page).getByRole('button', { name: 'Choose B for 20 people' }).click();
  await expect(results).toContainText('B was chosen');
  await expect(page.getByTestId('next-wave')).toContainText(/In (?:4 h|3 h 5\d min)/);
  await page.getByRole('button', { name: 'Release a wave' }).click();
  await dialog(page).getByRole('button', { name: 'Release to 20 people' }).click();
  await s.state(id, 'sent');
  await expect(results).toContainText('Clicks and openings in total are not shown any more');
});

test('a sending that a backup brought back asks whether it had left, and the first answer stands', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Restored');
  await s.people(named('p', 6));
  const restored = async (name: string) => {
    const { id } = await s.write({ name });
    await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 6 }, 'PUT');
    await sql(`update email_sendings set state = 'held', held_reason = 'restored_from_backup', held_at = now(), held_details = '{}', scheduled_at = now() - interval '1 hour' where id = $1`, [id]);
    return id;
  };
  await sql(`update email_databases set hold_since = now() where id = $1`, [s.databaseId]);
  const [not, had] = [await restored('Not left'), await restored('Had left')];
  await signIn(page);
  await page.goto(s.at(`&open=${not}`));
  const why = page.getByTestId('why');
  await expect(why).toContainText('Had it left?');
  await expect(why).toContainText('The first answer stands');
  expect(await acts(page)).toEqual(['Stop', 'More']);
  await why.getByRole('button', { name: 'It had not left' }).click();
  await dialog(page).getByRole('button', { name: 'Let it go on, for 6 people' }).click();
  await s.state(not, 'sent');

  // Cut short, it offers the same answer and no other.
  await sql(`update email_sendings set held_details = '{"hadLeft": true}' where id = $1`, [had]);
  await page.goto(s.at(`&open=${had}`));
  await expect(why).toContainText('Somebody said that it had left');
  await expect(why.getByRole('button', { name: 'It had not left' })).toHaveCount(0);
  await why.getByRole('button', { name: 'Finish that' }).click();
  await dialog(page).getByRole('button', { name: 'It had left' }).click();
  await expect(page.getByTestId('sending-state')).toContainText('Stopped');

  // What was over when the backup was taken may have been followed up since: a person accepts it before.
  await sql(`update email_databases set hold_since = now() + interval '1 second' where id = $1`, [s.databaseId]);
  await page.goto(s.at(`&open=${not}`));
  await page.getByRole('button', { name: 'Follow it up' }).click();
  await dialog(page).getByRole('button', { name: 'Make the draft' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('restored from');
  await expect(dialog(page).getByRole('button', { name: 'Make the draft' })).toBeDisabled();
  await dialog(page).getByRole('checkbox', { name: /may receive it twice/ }).click();
  await dialog(page).getByRole('button', { name: 'Make the draft' }).click();
  await expect(page.getByRole('heading', { name: 'Not left (follow-up)', level: 2 })).toBeVisible();
});

test('what a role may not do is not offered, or says who can', async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Roles');
  await s.people(named('p', 5));
  const marketing = await s.write({ name: 'Marketing one' });
  const service = await s.write({ name: 'Service one', stream: 'service', listId: null });
  const viewer = await as(browser, s, 'viewer');
  await viewer.goto(s.at(`&open=${marketing.id}`));
  await expect(viewer.getByTestId('sending-state')).toContainText('Draft');
  await expect(viewer.getByTestId('campaign-acts').getByRole('button')).toHaveCount(0);
  await expect(viewer.getByText('A Creator or Admin writes and sends campaigns.')).toBeVisible();
  await expect(viewer.getByLabel('Subject', { exact: true })).toBeDisabled();
  await viewer.context().close();
  const creator = await as(browser, s, 'creator');
  await creator.goto(s.at(`&open=${service.id}`));
  await expect(creator.getByText('Only an Admin sends a service campaign.')).toBeVisible();
  expect(await acts(creator)).toEqual(['Send a test', 'More']);
  await creator.goto(s.at(`&open=${marketing.id}`));
  await expect(creator.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await creator.context().close();
  // An Admin says what it is before.
  await signIn(page);
  await page.goto(s.at(`&open=${service.id}`));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const send = dialog(page).getByRole('button', { name: 'Send to 5 people' });
  await expect(send).toBeDisabled();
  await dialog(page).getByRole('checkbox', { name: 'This message concerns how these people use the product and promotes nothing.' }).click();
  await send.click();
  await s.state(service.id, 'sent');
});

// --- Writing ----------------------------------------------------------------------------------------

test('two people write one campaign, and an unfinished rule never means everybody', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Two people');
  await s.people(named('p', 4));
  const made = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${made.id}`));
  await page.getByLabel('Name', { exact: true }).fill('Mine');
  await s.api(`/campaigns/${made.id}`, { revision: made.revision, name: 'Theirs' }, 'PATCH');
  const conflict = page.getByTestId('conflict');
  await expect(conflict).toBeVisible({ timeout: 15_000 });
  await conflict.getByRole('button', { name: 'Compare' }).click();
  await expect(dialog(page)).toContainText('Theirs');
  await page.keyboard.press('Escape');
  await conflict.getByRole('button', { name: 'Keep mine as a copy' }).click();
  await expect(page.getByRole('heading', { name: 'Mine (copy)', level: 2 })).toBeVisible();
  expect((await s.read(made.id)).name).toBe('Theirs');

  await page.getByLabel('Narrowed by').selectOption({ label: 'Rules written here' });
  await expect(page.getByTestId('audience-count')).toContainText('Finish the rules');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByTestId('unfinished')).toContainText('Finish the rules');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(dialog(page)).toContainText('Finish the rules');
  await dialog(page).getByRole('button', { name: 'Stay here' }).click();
  // The dialog gives the keyboard back as it closes: what is typed in those milliseconds goes there.
  await expect(page.getByRole('tab', { name: 'Campaigns' })).toBeFocused();
  await page.getByLabel('Field').selectOption({ label: 'Address' });
  await page.getByLabel('Condition').selectOption({ label: 'is' });
  await page.getByLabel('Value').fill('p2@example.com');
  await expect(page.getByTestId('audience-count')).toContainText('1 person');
  await expect(page.getByTestId('unfinished')).toHaveCount(0);
  await saved(page);
});

test('a time is said in its zone and in the reader’s, and one that a clock change skips is named', async ({ page, request }) => {
  const s = await seed(request, 'Times');
  await s.people(named('p', 2));
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('button', { name: 'Schedule' }).click();
  await dialog(page).getByLabel('Date').fill('2031-03-30');
  await dialog(page).getByLabel('Time', { exact: true }).fill('02:30');
  await dialog(page).getByLabel('Timezone').selectOption('Europe/Paris');
  await expect(dialog(page)).toContainText('The clocks skip 02:30 that night in Paris, so it leaves at 03:00');
  await dialog(page).getByLabel('Date').fill('2031-10-26');
  await expect(dialog(page)).toContainText('The clocks show 02:30 twice that night in Paris: it leaves the first time');
  await dialog(page).getByLabel('Date').fill('2020-01-01');
  await expect(dialog(page)).toContainText('That time has passed');
  await expect(dialog(page).getByRole('button', { name: 'Schedule' })).toBeDisabled();
  await dialog(page).getByLabel('Date').fill('2031-05-05');
  await dialog(page).getByRole('button', { name: 'Schedule for 2 people' }).click();
  await expect(page.getByTestId('sending-state')).toContainText('Scheduled');
  expect((await s.read(id)).schedule).toMatchObject({ local: '2031-05-05T02:30', timezone: 'Europe/Paris', resolved: 'exact' });
});

test('with the keyboard alone: created, sent, and the focus keeps its place', async ({ page, request }) => {
  const s = await seed(request, 'Keyboard');
  await s.people(named('p', 2));
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at());
  await page.getByRole('link', { name: 'Offline mode' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Offline mode', level: 2 })).toBeFocused();
  await page.getByRole('button', { name: 'Send', exact: true }).focus();
  await page.keyboard.press('Enter');
  const send = dialog(page).getByRole('button', { name: 'Send to 2 people' });
  await expect(send).toBeEnabled();
  // Enter that is held or pressed again on opening sends nothing.
  await expect(send).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(send).toBeEnabled();
  for (let n = 0; n < 12 && !(await send.evaluate((one) => one === document.activeElement)); n += 1) await page.keyboard.press('Tab');
  await expect(send).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('sending-state')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Offline mode', level: 2 })).toBeFocused();
  await s.state(id, 'sent');
});

// --- Pictures ----------------------------------------------------------------------------------------

/** A campaign of 100,000 people in its third wave, written as the tables hold it. */
async function large(s: Seeded): Promise<string> {
  const { id } = await s.write({ name: 'Autumn release: everything that changed in the editor, the viewer and the way teams share a harbour chart', goal: { source: 'custom', event: 'offline_used', windowHours: 168 }, holdoutPercent: 10, plan: { steps: [{ percent: 5 }, { percent: 15 }, { percent: 30 }, { rest: true }], release: 'by_itself', everyMinutes: 240 } });
  await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: await s.count(id) }, 'PUT');
  await sql(`update email_sendings set state = 'paused', paused_by = 'person', scheduled_at = null, scheduled_local = null, scheduled_timezone = null, started_at = now() - interval '9 hours', audience_size = 111111, held_out = 11111, released_place = 55555, staged_place = 111111, staged_at = now(), confirmed_count = 100000, left_out = '{"suppressed": 1204, "marketing_paused": 87, "frequency_cap": 312}' where id = $1`, [id]);
  for (const [number, people, from] of [[1, 5000, 1], [2, 15000, 5556], [3, 30000, 22223]] as const) await sql(`insert into email_waves (sending_id, number, from_place, to_place, people, created_at, released_at, handed_over_at) values ($1, $2, $3, $4, $5, now() - make_interval(hours => $6), now(), $7)`, [id, number, from, from + people, people, 9 - number * 2, number === 3 ? null : new Date()]);
  const waves = [[1, 5000, 5000, 4931, 21, 1, 402], [2, 15000, 15000, 14760, 74, 4, 1190], [3, 30000, 18244, 17102, 81, 3, 640]] as const;
  for (const [wave, , accepted, delivered, bounced, complained, reached] of waves) {
    for (const [dimension, value] of [['total', ''], ['domain', 'gmail.com'], ['language', 'en']] as const) {
      await sql(`insert into email_counters (email_database_id, sending_kind, sending_id, step, wave, variant, day, stream, on_test_connection, dimension, value, recipients, attempted, accepted, delivered, bounced_hard, complained, clicks, unsubscribed, goal_reached)
        values ($1, 'campaign', $2, '', $3, '', current_date, 'marketing', false, $4, $5, $6, $6, $6, $7, $8, $9, $10, $11, $12)`, [s.databaseId, id, wave, dimension, value, accepted, delivered, bounced, complained, Math.round(delivered / 9), Math.round(delivered / 700), reached]);
    }
  }
  return id;
}

test('every screen of campaigns, in both themes, at 1440, 390 and 1920 pixels', async ({ page, request }) => {
  test.setTimeout(420_000);
  const s = await seed(request, 'Screens');
  await s.people(named('p', 60), { tags: ['beta'] });
  await s.people(Array.from({ length: 40 }, (_, i) => `bounced+${i}@test.inlet`), { filename: 'export-from-the-former-tool-2024-final.csv' });
  await s.api('/events', { contact: { address: 'p1@example.com' }, name: 'offline_used', params: { minutes: 3 } });
  const segment = await s.api('/segments', { name: 'Beta testers', description: '', definition: { match: 'all', groups: [{ match: 'all', rules: [{ field: 'tag', operator: 'equals', value: 'beta' }] }] } });
  const test_ = { what: 'subject', b: { subjects: { en: 'No network, no problem' } }, sharePercent: 40, splitPercent: 50, choose: 'person' };
  const full = await s.write({ name: 'Offline mode, for the beta testers', audience: { segmentId: segment.id, exclude: { domains: ['example.org'], tags: ['staff'] } }, test: test_, goal: { source: 'custom', event: 'offline_used', windowHours: 168 }, holdoutPercent: 10, plan: { steps: [{ percent: 5 }, { percent: 15 }, { percent: 30 }, { rest: true }] } });
  const scheduled = await s.write({ name: 'Spring news' });
  await s.api(`/sendings/${scheduled.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'Asia/Tokyo', confirmRecipientCount: 100 }, 'PUT');
  const tested = await s.write({ name: 'Two subjects', audience: { segmentId: segment.id }, test: test_ });
  await s.sendNow(tested.id);
  const paused = await s.write({ name: 'To everybody', plan: BY_HAND(60) });
  await s.sendNow(paused.id);
  await s.state(paused.id, 'paused');
  const over = await s.write({ name: 'A short word', audience: { segmentId: segment.id } });
  await s.sendNow(over.id);
  await s.state(over.id, 'sent');
  const held = await s.write({ name: 'Brought back' });
  await s.api(`/sendings/${held.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: await s.count(held.id) }, 'PUT');
  await sql(`update email_sendings set state = 'held', held_reason = 'restored_from_backup', held_at = now(), held_details = '{}' where id = $1`, [held.id]);
  const many = await large(s);
  await s.handed(tested.id);
  await signIn(page);
  await page.goto(s.at());
  const press = (name: string | RegExp) => async () => {
    await page.getByRole('button', { name }).first().click();
    await expect(dialog(page).locator('[aria-busy="true"]')).toHaveCount(0);
  };
  const screens: [string, string, (() => Promise<void>)?][] = [
    ['list', ''], ['new', '&open=new-campaign'], ['editor', `&open=${full.id}`], ['scheduled', `&open=${scheduled.id}`], ['test', `&open=${tested.id}`], ['guard', `&open=${paused.id}`], ['sent', `&open=${over.id}`], ['restored', `&open=${held.id}`], ['large', `&open=${many}`],
    ['send', `&open=${full.id}`, press(/^Send$/)], ['schedule', `&open=${full.id}`, press('Schedule')], ['resume', `&open=${paused.id}`, press('Resume')], ['follow-up', `&open=${over.id}`, press('Follow it up')], ['choose', `&open=${tested.id}`, press('Choose B for the others')],
  ];
  for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [1920, 'light']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const [name, open, then] of screens) {
      await page.goto(s.at(open));
      await expect(page.locator('main .animate-pulse')).toHaveCount(0);
      await then?.();
      if (name === 'editor') {
        const frame = page.getByTestId('preview').locator('iframe');
        await expect(frame.contentFrame().getByText('it works without a network')).toBeVisible();
        // A picture of the whole page leaves such a frame white: another one of what is in sight.
        await frame.scrollIntoViewIfNeeded();
        await page.waitForTimeout(400);
        await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-preview.png`), animations: 'disabled' });
      }
      await noSideways(page, `${name} at ${width}`);
      const unnamed = await page.evaluate(() =>
        [...document.querySelectorAll('main :is(input:not([type=file]), select, textarea, button, iframe), [role=dialog] :is(input, select, textarea, button)')]
          .filter((one) => !(one as HTMLInputElement).labels?.length && !one.getAttribute('aria-label') && !one.getAttribute('aria-labelledby') && !one.getAttribute('title') && !one.textContent?.trim() && !one.hasAttribute('aria-hidden'))
          .map((one) => one.outerHTML.slice(0, 200)),
      );
      expect(unnamed, name).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}.png`), fullPage: !then, animations: 'disabled' });
    }
  }
});
