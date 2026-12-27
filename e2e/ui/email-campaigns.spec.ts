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
  // What may spoil a reputation comes after what does not, and not as the main act.
  expect(await acts(page)).toEqual(['Stop', 'More']);
  expect((await why.getByRole('button').allTextContents())).toEqual(['Go on in a copy without them', 'Resume']);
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

  // Before any wave has left, everyone left in one wave still begins with it.
  const waits = await s.write({ name: 'By hand', plan: { steps: [{ percent: 50 }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
  await s.sendNow(waits.id);
  await page.goto(s.at(`&open=${waits.id}`));
  await expect(page.getByTestId('next-wave')).toContainText('wave 1', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Change the plan' }).click();
  await expect(dialog(page)).toContainText('A first tenth of 500 people as soon as the campaign goes on, and everyone else 30 min after it, if nothing is wrong.');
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

  // Cut short after a "no", it may be a draft instead: that says the same.
  const undecided = await restored('Cut short');
  await sql(`update email_sendings set held_details = '{"hadLeft": false}' where id = $1`, [undecided]);
  await page.goto(s.at(`&open=${undecided}`));
  await expect(why.getByRole('button')).toHaveText(['Finish that', 'Make it a draft']);
  await why.getByRole('button', { name: 'Make it a draft' }).click();
  await dialog(page).getByRole('button', { name: 'It had not left: make it a draft' }).click();
  await expect(page.getByTestId('sending-state')).toContainText('Draft');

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

// --- Found in review ---------------------------------------------------------------------------------

test('somebody chosen to be left out and not added yet stops the send, and is asked about', async ({ page, request }) => {
  const s = await seed(request, 'Not added');
  await s.people([...named('p', 4), 'x@bad.example']);
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await expect(page.getByTestId('audience-count')).toContainText('5 people');
  await page.getByLabel('Leave out', { exact: true }).selectOption({ label: 'The addresses of a domain' });
  await page.getByLabel('Domain', { exact: true }).fill('bad.example');
  await expect(page.getByTestId('audience-count')).toContainText('not left out yet');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByTestId('unfinished')).toContainText('not left out yet');
  await expect(dialog(page)).toHaveCount(0);
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(dialog(page)).toContainText('not left out yet');
  await dialog(page).getByRole('button', { name: 'Stay here' }).click();
  await page.getByRole('button', { name: 'Leave them out' }).click();
  await expect(page.getByTestId('unfinished')).toHaveCount(0);
  await expect(page.getByTestId('audience-count')).toContainText('4 people');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(page).getByRole('button', { name: 'Send to 4 people' })).toBeEnabled();
});

test('what a colleague did meanwhile is said, and not taken for what was asked', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Meanwhile');
  await s.people(named('p', 10));
  await signIn(page);
  const toasts = page.locator('[data-sonner-toast]');
  const draft = await s.write({ name: 'Scheduled by another' });
  await page.goto(s.at(`&open=${draft.id}`));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const send = dialog(page).getByRole('button', { name: 'Send to 10 people' });
  await expect(send).toBeEnabled();
  await s.api(`/sendings/${draft.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 10 }, 'PUT');
  await send.click();
  await expect(dialog(page).getByRole('alert')).toContainText('This campaign is now scheduled');
  await expect(dialog(page)).not.toContainText('would receive it now');
  await expect(send).toHaveCount(0);
  await expect(toasts.filter({ hasText: 'on its way' })).toHaveCount(0);
  await dialog(page).getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(page.getByTestId('sending-state')).toContainText('Scheduled');

  // Sent by another, the page becomes the one that follows it, and the dialog goes with the editor.
  const sent = await s.write({ name: 'Sent by another' });
  await page.goto(s.at(`&open=${sent.id}`));
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  const schedules = dialog(page).getByRole('button', { name: 'Schedule for 10 people' });
  await expect(schedules).toBeEnabled();
  await s.sendNow(sent.id);
  await schedules.click();
  await expect(page.getByTestId('control-room')).toBeVisible();
  await expect(toasts.filter({ hasText: /This campaign is now (being sent|sent)\. Somebody changed it/ })).toBeVisible();
  await expect(toasts.filter({ hasText: 'It leaves at that time' })).toHaveCount(0);

  for (const [act, open, press, before] of [['pause', 'Resume', 'Resume, for 8 people', 'Paused'], ['hold', 'Let it go on', 'Let it go on, for 8 people', 'On hold']] as const) {
    const { id } = await s.write({ name: `To ${act}`, plan: BY_HAND(20) });
    await s.sendNow(id);
    await s.handed(id);
    await s.api(`/sendings/${id}/${act}`, {});
    await page.goto(s.at(`&open=${id}`));
    await expect(page.getByTestId('sending-state')).toContainText(before);
    await page.getByRole('button', { name: open, exact: true }).click();
    const button = dialog(page).getByRole('button', { name: press });
    await expect(button).toBeEnabled();
    await s.api(`/sendings/${id}/stop`, {});
    await button.click();
    await expect(dialog(page).getByRole('alert')).toContainText('This campaign is now stopped');
    await expect(toasts.filter({ hasText: 'It goes on.' })).toHaveCount(0);
  }
});

test('a version B that was written comes back when what differs is changed and changed back, or the test is turned off and on', async ({ page, request }) => {
  const s = await seed(request, 'Two contents');
  await s.people(named('p', 4));
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  const toggle = page.getByRole('switch', { name: 'Test two versions' });
  await toggle.click();
  const what = page.getByLabel('What differs in version B');
  await page.getByLabel('Subject of version B').fill('Other words');
  await what.selectOption({ label: 'The whole message' });
  // A content of its own, begun as a copy of A.
  await page.getByRole('button', { name: 'Version B' }).click();
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('Offline mode is here');
  await page.getByLabel('Subject', { exact: true }).fill('B from the start');
  await saved(page);
  await what.selectOption({ label: 'The subject' });
  await expect(page.getByLabel('Subject of version B')).toHaveValue('Other words');
  await what.selectOption({ label: 'The whole message' });
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('B from the start');
  await toggle.click();
  await toggle.click();
  await expect(what).toHaveValue('content');
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('B from the start');
  await page.getByRole('button', { name: 'Version A' }).click();
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('Offline mode is here');
  await saved(page);
  expect((await s.read(id)).draft).toMatchObject({ content: { en: { subject: 'Offline mode is here' } }, test: { what: 'content', b: { content: { en: { subject: 'B from the start' } } } } });
});

test('a copy of A that nobody touched does not come back as version B once A was rewritten', async ({ page, request }) => {
  const s = await seed(request, 'Old copy');
  await s.people(named('p', 4));
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  const toggle = page.getByRole('switch', { name: 'Test two versions' });
  await toggle.click();
  await page.getByLabel('What differs in version B').selectOption({ label: 'The whole message' });
  await saved(page);
  await toggle.click();
  await page.getByLabel('Subject', { exact: true }).fill('A, written again');
  await saved(page);
  await toggle.click();
  await expect(page.getByLabel('What differs in version B')).toHaveValue('content');
  await saved(page);
  await page.getByRole('button', { name: 'Version B' }).click();
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('A, written again');
  expect((await s.read(id)).draft.test.b.content.en.subject).toBe('A, written again');
});

test('one that begins to leave under somebody who writes keeps their words, and says where the others went', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Begins');
  await s.people(named('p', 5));
  await signIn(page);
  const scheduled = async (name: string) => {
    const { id } = await s.write({ name });
    await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 5 }, 'PUT');
    await page.goto(s.at(`&open=${id}`));
    await expect(page.getByTestId('sending-state')).toContainText('Scheduled');
    return id;
  };
  const begins = (id: string) => sql(`update email_sendings set scheduled_at = date_trunc('milliseconds', now()) where id = $1`, [id]);

  // (b) What was saved beside the version is in a draft of its own.
  const first = await scheduled('Saved beside');
  await page.getByLabel('Subject', { exact: true }).fill('Better words');
  await saved(page);
  await begins(first);
  await s.state(first, 'sent');
  await page.reload();
  await page.getByTestId('control-room').getByRole('link', { name: 'Saved beside (changes)' }).click();
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('Better words');

  // (a) A rule half written is still there.
  const second = await scheduled('Half a rule');
  await page.getByLabel('Narrowed by').selectOption({ label: 'Rules written here' });
  await page.getByLabel('Field').selectOption({ label: 'Address' });
  await begins(second);
  await s.state(second, 'sent');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const note = page.getByTestId('began');
  await expect(note).toContainText('It began to leave while you were writing', { timeout: 40_000 });
  await expect(page.getByLabel('Field')).toHaveValue('address');
  await note.getByRole('button', { name: 'Keep mine as a copy' }).click();
  await expect(note).toContainText('Finish the rules');
  await expect(note).toBeFocused();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(dialog(page)).toContainText('It began to leave while you were writing');
  await expect(dialog(page)).not.toContainText('the rest is saved');
  await dialog(page).getByRole('button', { name: 'Stay here' }).click();
  // The closing dialog gives the keyboard back first.
  await expect(page.getByRole('tab', { name: 'Campaigns' })).toBeFocused();
  await expect(page.getByTestId('save-state')).toHaveCount(0);
  await page.getByLabel('Value').fill('p1@example.com');
  await note.getByRole('button', { name: 'Keep mine as a copy' }).click();
  await expect(page.getByRole('heading', { name: 'Half a rule (copy)', level: 2 })).toBeVisible();
  await expect(page.getByTestId('audience-count')).toContainText('1 person');

  // (c) What cannot be saved any more is said in words, with what can be done, wherever one writes.
  const third = await scheduled('Typing');
  await begins(third);
  await s.state(third, 'sent');
  await page.getByLabel('Subject', { exact: true }).fill('Too late');
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Not saved' });
  await expect(toast).toContainText('It began to leave while you were writing', { timeout: 20_000 });
  await expect(page.getByText('cannot change')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(dialog(page)).toContainText('Stay to keep it as a copy');
  await expect(dialog(page)).not.toContainText('cannot change');
  await dialog(page).getByRole('button', { name: 'Stay here' }).click();
  await expect(page.getByRole('tab', { name: 'Campaigns' })).toBeFocused();
  await toast.getByRole('button', { name: 'Keep mine as a copy' }).click();
  await expect(page.getByRole('heading', { name: 'Typing (copy)', level: 2 })).toBeVisible();
  await expect(page.getByLabel('Subject', { exact: true })).toHaveValue('Too late');
});

test('another plan for what is under way: everyone left in one wave is not "at once"', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Another plan');
  await s.people(named('p', 20));
  const { id } = await s.write({ plan: { steps: [{ percent: 20, release: 'by_itself' }, { percent: 30 }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
  await s.sendNow(id);
  await s.handed(id);
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('button', { name: 'Change the plan' }).click();
  await expect(dialog(page).getByRole('radio', { name: 'At once' })).toHaveCount(0);
  await expect(dialog(page)).not.toContainText('first tenth');
  await dialog(page).getByRole('radio', { name: 'Everyone left in one wave' }).click();
  await expect(dialog(page)).toContainText(/16 people, 4 h after the wave before: .*\d:\d\d/);
  await dialog(page).getByRole('radio', { name: 'In waves' }).click();
  await dialog(page).getByLabel('Plan', { exact: true }).selectOption({ label: 'Sizes of your own' });
  await dialog(page).getByLabel('Size of wave 2').fill('50');
  await dialog(page).getByRole('button', { name: 'Use it for the 16 people left' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByTestId('next-wave')).toContainText('wave 2: 10 people');
  await page.getByRole('button', { name: 'Change the plan' }).click();
  await dialog(page).getByRole('radio', { name: 'Everyone left in one wave' }).click();
  await dialog(page).getByRole('button', { name: 'Use it for the 16 people left' }).click();
  await expect(page.getByTestId('next-wave')).toContainText('wave 2: 16 people');
  await expect(page.getByTestId('next-wave')).toContainText(/In (?:4 h|3 h \d+ min)/);

  // Nobody after a test leaves before a version has won.
  const tested = await s.write({ name: 'With a test', test: { what: 'subject', b: { subjects: { en: 'No network' } }, sharePercent: 20, splitPercent: 50, choose: 'person' } });
  await s.sendNow(tested.id);
  await s.handed(tested.id);
  await page.goto(s.at(`&open=${tested.id}`));
  await expect(page.getByTestId('next-wave')).toContainText('The others wait for the version you choose');
  await page.getByRole('button', { name: 'Change the plan' }).click();
  await expect(dialog(page)).toContainText('16 people, once a version has won');
});

test('a pause ends at a time that somebody chooses, or not', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'End of a pause');
  await s.people(named('p', 10));
  const { id } = await s.write({ plan: BY_HAND(20) });
  await s.sendNow(id);
  await s.handed(id);
  await s.api(`/sendings/${id}/pause`, {});
  // As on a slow machine: a frame comes before what a press changes is drawn.
  await page.addInitScript(() => {
    const frame = window.requestAnimationFrame.bind(window);
    let last = -Infinity;
    window.requestAnimationFrame = (then) => {
      const [now, early] = [performance.now(), performance.now() - last > 100];
      last = now;
      if (early) queueMicrotask(() => then(now));
      return early ? 0 : frame(then);
    };
  });
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  const why = page.getByTestId('why');
  await why.getByRole('button', { name: 'Resume it at a time' }).click();
  await why.getByLabel('Date').fill('2031-07-01');
  await why.getByLabel('Time', { exact: true }).fill('09:00');
  await why.getByLabel('Timezone').selectOption('Asia/Tokyo');
  await why.getByRole('button', { name: 'Resume it then' }).click();
  // In the zone of the email database, and in the reader's.
  await expect(why).toContainText('It goes on by itself on Tuesday, July 1, 2031 at 00:00 in UTC');
  await expect(why).toContainText('for you');
  await expect(why.getByRole('button', { name: 'Change that time' })).toBeFocused();
  expect((await s.read(id)).paused.until).toBe('2031-07-01T00:00:00.000Z');
  await why.getByRole('button', { name: 'Keep it paused' }).click();
  await expect(why).toContainText('Nothing more leaves until somebody resumes it.');
  await expect(why.getByRole('button', { name: 'Resume it at a time' })).toBeFocused();
});

test('each reason for which one is held says what it waits for, and what going on does', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Held');
  await s.people(named('p', 10));
  await signIn(page);
  const hold = (id: string, reason: string, details: Json) => sql(`update email_sendings set state = 'held', held_reason = $2, held_at = now(), held_details = $3 where id = $1`, [id, reason, JSON.stringify(details)]);
  const table = [
    { reason: 'audience_grew', details: { confirmed: 2, recipients: 10 }, begun: false, says: ['More people would receive it than you confirmed', '10 people now, and 2 were confirmed'], acts: ['Send a test', 'Let it go on', 'Change the time', 'Back to draft', 'Stop', 'More'], dialog: ['2 people first, then 1 more wave', 'It begins to leave as soon as you press'], count: 10 },
    { reason: 'preflight_failed', details: { checks: [{ check: 'sender', message: 'The sender Harbour has no postal address. Add one.' }] }, begun: false, says: ['A check failed', 'The sender Harbour has no postal address. Add one.'], acts: ['Send a test', 'Let it go on', 'Change the time', 'Back to draft', 'Stop', 'More'], dialog: ['It leaves once every check passes'], count: 10 },
    { reason: 'events_missing', details: { accepted: 2, silent: 2 }, begun: true, says: ['No news of its messages arrives', 'Nothing was heard of 2 of 2 messages'], acts: ['Let it go on', 'Release a wave', 'Stop', 'More'], dialog: ['Check first that events arrive'], count: 8 },
    { reason: 'key_sending_off', details: {}, begun: true, says: ['Key sending was turned off'], acts: ['Let it go on', 'Stop', 'More'], dialog: ['It goes on from where it was'], count: 8 },
  ];
  for (const row of table) {
    const { id } = await s.write({ name: row.reason, plan: BY_HAND(20) });
    if (row.begun) {
      await s.sendNow(id);
      await s.handed(id);
    } else {
      await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 10 }, 'PUT');
      await sql(`update email_sendings set scheduled_at = now() - interval '1 minute' where id = $1`, [id]).then(() => hold(id, row.reason, row.details));
    }
    if (row.begun) await hold(id, row.reason, row.details);
    await page.goto(s.at(`&open=${id}`));
    const why = page.getByTestId('why');
    for (const words of row.says) await expect(why, row.reason).toContainText(words);
    await expect.poll(() => acts(page), { message: row.reason }).toEqual(row.acts);
    await page.getByRole('button', { name: 'Let it go on' }).click();
    for (const words of row.dialog) await expect(dialog(page), row.reason).toContainText(words);
    await expect(dialog(page), row.reason).not.toContainText('It leaves at once');
    await dialog(page).getByRole('button', { name: `Let it go on, for ${row.count} people` }).click();
    await expect(page.getByTestId('sending-state'), row.reason).toContainText('Being sent');
  }
});

test('one that was paused when it was held says so, by whom and why, before anybody lets it go on', async ({ page, request }, info) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Held after a pause');
  await s.people(named('p', 10));
  await signIn(page);
  const measured = (crossed: boolean) => ({ crossed, count: 24, of: 400, limitPercent: 2 });
  const figures = { bounces: measured(true), complaints: measured(false), domains: [{ domain: 'old.example', count: 20, of: 31 }], imports: [] };
  const [until, off] = ['2031-07-01T09:00:00.000Z', 'Key sending was turned off'];
  const table = [
    { name: 'By a person', details: { paused: { by: 'person', until: null, figures: null } }, says: [off, 'Your team had paused it, until somebody resumed it. That pause does not come back: it leaves at once if somebody lets it go on.'], dialog: ['Your team had paused it', 'it leaves at once'] },
    { name: 'With an end', details: { paused: { by: 'person', until, figures: null } }, says: ['Your team had paused it until Tuesday, July 1, 2031 at 09:00 in UTC'], dialog: ['paused it until Tuesday, July 1, 2031', 'it leaves at once'] },
    { name: 'By the guard', details: { guard: true, paused: { by: 'guard', until: null, figures } }, says: ['The guard had paused it.', '24 of 400 messages bounced for good: 6%, over the limit of 2%.', 'old.example: 20 of 31'], dialog: ['The guard had paused it. 24 of 400 messages bounced for good', 'it leaves at once'], copy: true },
    { name: 'And on hold', details: { waveHeld: true, guard: true, paused: { by: 'guard', until: null, figures } }, says: ['what was released leaves at once if somebody lets it go on, and its next wave is on hold again'], dialog: ['its next wave is on hold again'], copy: true },
    { name: 'By the guard, before', details: { guard: true }, says: ['The guard had paused it.'], dialog: ['The guard had paused it.'], copy: true },
    { name: 'Before this was kept', details: {}, says: [off], dialog: ['It goes on from where it was'], silent: true },
    { name: 'Restored', restored: true, details: { paused: { by: 'person', until, figures: null } }, says: ['Had it left?', 'Your team had paused it until'], dialog: ['Your team had paused it until', 'it leaves at once'] },
  ];
  for (const row of table) {
    const { id } = await s.write({ name: row.name, plan: BY_HAND(20) });
    await s.sendNow(id);
    await s.handed(id);
    await sql(`update email_sendings set state = 'held', held_reason = $2, held_at = now(), held_details = $3, guard_cause = $4 where id = $1`, [id, row.restored ? 'restored_from_backup' : 'key_sending_off', JSON.stringify(row.details), row.copy ? '{"imports": [], "domains": ["old.example"]}' : null]);
    await page.goto(s.at(`&open=${id}`));
    const why = page.getByTestId('why');
    for (const words of row.says) await expect(why, row.name).toContainText(words);
    if (row.silent) await expect(why).not.toContainText('paused');
    await expect(why.getByRole('button', { name: 'Go on in a copy without them' }), row.name).toHaveCount(row.copy ? 1 : 0);
    const ask = async () => page.getByRole('button', { name: row.restored ? 'It had not left' : 'Let it go on' }).click();
    if (row.copy || row.restored) {
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await page.reload();
          await expect(why).toContainText(row.says[0]!);
          await why.scrollIntoViewIfNeeded();
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${row.name} at ${width}`).toBe(true);
          await page.screenshot({ path: info.outputPath(`${row.name}-${theme}-${width}.png`) });
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await ask();
    for (const words of row.dialog) await expect(dialog(page), row.name).toContainText(words);
    if (row.silent) await expect(dialog(page)).not.toContainText('paused');
    await expect(dialog(page).getByRole('button', { name: /^Let it go on, for/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`${row.name}-dialog.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
  }
});

test('an answer that takes long is looked up, and the dialog can be closed without a word that nothing was sent', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Slow');
  await s.people(named('p', 3));
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  let go = () => {};
  const gate = new Promise<void>((resolve) => (go = resolve));
  await page.route('**/send', async (route) => (await gate, route.continue()));
  await dialog(page).getByRole('button', { name: 'Send to 3 people' }).click();
  const alert = dialog(page).getByRole('alert');
  await expect(alert).toContainText('No answer yet. It may have been sent', { timeout: 20_000 });
  await dialog(page).getByRole('button', { name: 'Look again' }).click();
  await expect(alert).toContainText('No answer yet');
  await expect(dialog(page)).not.toContainText('was not sent');
  await expect(dialog(page)).not.toContainText('Nothing was sent');
  await dialog(page).getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(dialog(page)).toHaveCount(0);
  go();
  // The page follows once the answer comes.
  await expect(page.getByTestId('control-room')).toBeVisible();
  await s.state(id, 'sent');
});

test('once the quota of the day is used up, the page says when it expects to finish', async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Quota');
  await s.people(named('p', 60));
  // The check by the clock would write the capabilities of the test connection again, which has no quota.
  await sql(`update email_connections set capabilities = jsonb_set($2::jsonb, '{daily}', '{"messages": 30, "window": "utc_day"}'), last_check_at = now(), next_check_at = now() + interval '1 day' where email_database_id = $1`, [s.databaseId, JSON.stringify((await s.api('/connections')).connections[0].capabilities)]);
  const { id } = await s.write({ plan: BY_HAND(20) });
  await s.sendNow(id);
  await s.handed(id);
  await signIn(page);
  const viewer = await as(browser, s, 'viewer');
  // Open before the quota is used up: the pages learn it by themselves.
  for (const one of [page, viewer]) {
    await one.goto(s.at(`&open=${id}`));
    await expect(one.getByTestId('next-wave')).toContainText('wave 2: 48 people');
    await expect(one.getByTestId('waits')).toHaveCount(0);
  }
  await s.api(`/sendings/${id}/release`, { people: 48, wave: 2, confirmRecipientCount: 48 });
  for (const one of [page, viewer]) {
    await expect(one.getByTestId('waits')).toHaveText(/^Everybody was released\. 33 messages wait for the daily quota of Test connection, which renews on \w+, \w+ \d+, \d+ at \d\d:\d\d in \w+, (the same time for you|which is .+ for you, in \w+)\. It should finish around \w+ \d+\.$/, { timeout: 30_000 });
    await expect(one.getByTestId('wave-table')).toContainText('33 wait for the quota');
    await expect(one.getByTestId('wave-table')).not.toContainText('leaving now');
    await expect(one.getByText('The last messages are leaving')).toHaveCount(0);
  }
  await viewer.context().close();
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
  const waves = await s.write({ name: 'In three waves', audience: { segmentId: segment.id }, plan: { steps: [{ percent: 20, release: 'by_itself' }, { percent: 30 }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
  await s.sendNow(waves.id);
  await s.handed(waves.id);
  await s.handed(tested.id);
  await signIn(page);
  await page.goto(s.at());
  const press = (name: string | RegExp) => async () => {
    await page.getByRole('button', { name }).first().click();
    await expect(dialog(page).locator('[aria-busy="true"]')).toHaveCount(0);
  };
  const screens: [string, string, (() => Promise<void>)?][] = [
    ['list', ''], ['new', '&open=new-campaign'], ['editor', `&open=${full.id}`], ['scheduled', `&open=${scheduled.id}`], ['test', `&open=${tested.id}`], ['guard', `&open=${paused.id}`], ['sent', `&open=${over.id}`], ['restored', `&open=${held.id}`], ['large', `&open=${many}`],
    ['send', `&open=${full.id}`, press(/^Send$/)], ['schedule', `&open=${full.id}`, press('Schedule')], ['resume', `&open=${paused.id}`, press('Resume')], ['follow-up', `&open=${over.id}`, press('Follow it up')], ['choose', `&open=${tested.id}`, press('Choose B for the others')], ['waves', `&open=${waves.id}`], ['plan', `&open=${waves.id}`, press('Change the plan')],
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
