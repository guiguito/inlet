import { expect, test, type APIRequestContext, type Browser, type Page, type Route } from '@playwright/test';
import { Client } from 'pg';
import { noSubject } from '../../apps/web/src/lib/email-messages';
import { E2E } from '../env';

/**
 * What limits a sending, and what waits for a person (EM-620 to EM-623, EM-150, EM-153, EM-106, EM-227, EM-104, EM-120, EM-422), in the browser against the real server and
 * its worker. The last test leaves a picture of each screen, in both themes, at 1440 and 390 pixels.
 */

test.use({ viewport: { width: 1440, height: 900 } });

type Json = Record<string, any>;
type Seeded = Awaited<ReturnType<typeof seed>>;
const CONTENT = { en: { format: 'blocks', subject: 'Offline mode is here', preheader: 'It works on a train', markdown: 'Hello, it works without a network.\n\n[CTA: Try it -> https://example.com/offline]' } };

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
  for (const { id } of (await api('/senders')).senders) await api(`/senders/${id}`, { postalAddress: '1 Quay Street, 29200 Brest, France' }, 'PATCH');
  const people = async (addresses: string[], more: Json = {}): Promise<void> => {
    const { id } = await api('/imports', { csv: ['email', ...addresses].join('\n'), filename: 'people.csv' });
    await api(`/imports/${id}/start`, { header: true, columns: [{ column: 0, to: 'address' }], list: list.id, consent: 'They asked for it on example.com', ...more });
    await expect.poll(async () => (await api(`/imports/${id}`)).state, { timeout: 20_000 }).toBe('finished');
  };
  const secret = (await (await request.post(`/v1/projects/${projectId}/credentials`, { data: { type: 'secret', label: 'The shop' } })).json()).secret as string;
  const byKey = async (path: string, body: unknown, method = 'POST'): Promise<Json> => {
    const response = await fetch(`${E2E.baseUrl}/v1/email-databases/${databaseId}${path}`, { method, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const answer = (await response.json()) as Json;
    expect(response.ok, `${path}: ${JSON.stringify(answer)}`).toBe(true);
    return answer;
  };
  const write = (more: Json = {}) => api('/campaigns', { name: 'Offline mode', content: CONTENT, listId: list.id, ...more });
  const read = (id: string) => api(`/campaigns/${id}`);
  const count = async (id: string) => (await api(`/sendings/${id}/preflight`, {})).recipients as number;
  const sendNow = async (id: string) => api(`/sendings/${id}/send`, { confirmRecipientCount: await count(id) });
  const state = (id: string, is: string) => expect.poll(async () => (await read(id)).state, { timeout: 30_000 }).toBe(is);
  /** So many people whom a key subscribed, and whose welcome waits: nobody's may leave by itself. */
  const waiting = async (addresses: string[]) => {
    await api(`/lists/${list.id}`, { welcomeOn: true, doubleOptIn: false }, 'PATCH');
    await api('', { keyLimits: { automaticPerHour: 1, automaticPerDay: 1 } }, 'PATCH');
    await byKey('/contacts', { address: 'first@example.com', subscriptions: [{ list: list.id }] });
    for (const address of addresses) expect((await byKey('/contacts', { address, subscriptions: [{ list: list.id }] })).automaticMessagesHeld).toBe(1);
  };
  const at = (tab: string, search = '') => `/email-databases/${databaseId}?tab=${tab}${search}`;
  return { projectId, databaseId, request, raw, api, byKey, list, people, write, read, count, sendNow, state, waiting, at };
}
const signIn = (page: Page) => page.context().request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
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
const dialog = (page: Page) => page.getByRole('dialog');
const noSideways = async (page: Page, what: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), what).toBeLessThanOrEqual(0);
/** The next one arrives only when it is let go. */
async function slow(page: Page, method: string, url: RegExp): Promise<{ asked: Promise<void>; go: () => void }> {
  let go = () => {};
  let ask = () => {};
  const gate = new Promise<void>((resolve) => (go = resolve));
  const asked = new Promise<void>((resolve) => (ask = resolve));
  let held = false;
  await page.route(url, async (route) => {
    if (held || route.request().method() !== method) return route.fallback();
    held = true;
    ask();
    await gate;
    await route.continue();
  });
  return { asked, go };
}
/** The next one arrives, and its answer does not. */
async function losing(page: Page, method: string, url: RegExp) {
  let done = false;
  await page.route(url, async (route) => {
    if (done || route.request().method() !== method) return route.fallback();
    done = true;
    await route.fetch();
    await route.abort();
  });
}

/** What the server does by the day in UTC is begun and looked at on one day. */
async function onOneDay(minutes = 3): Promise<void> {
  const left = 86_400_000 - (Date.now() % 86_400_000);
  if (left > minutes * 60_000) return;
  test.setTimeout(test.info().timeout + left);
  await new Promise((resolve) => setTimeout(resolve, left + 1_000));
}

// --- The cap and the night ------------------------------------------------------------------------

test('sets a cap and a night, and the campaign says how many it will skip', async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Cap');
  await s.people(named('often', 3));
  const earlier = await s.write({ name: 'Earlier' });
  await s.sendNow(earlier.id);
  await s.state(earlier.id, 'sent');
  // As if a provider had taken them: nobody receives anything through the test connection, which the cap knows.
  await sql(`update email_messages set on_test_connection = false where sending_id = $1`, [earlier.id]);
  await s.people(named('new', 4));

  await signIn(page);
  await page.goto(s.at('delivery', '&panel=limits'));
  const limits = page.getByTestId('cap-and-night');
  await expect(limits).toContainText('Receipts, service messages, confirmations and tests are outside both');
  // Off, with what is proposed once it is on.
  const cap = limits.getByRole('switch', { name: 'Limit how often one person is written to' });
  await expect(cap).not.toBeChecked();
  await cap.click();
  await expect(limits.getByLabel('Marketing messages')).toHaveValue('2');
  await expect(limits.getByLabel('In so many days')).toHaveValue('7');
  await limits.getByLabel('Marketing messages').fill('1');
  const night = limits.getByRole('switch', { name: 'Let people sleep' });
  await night.click();
  await expect(limits.getByLabel('From', { exact: true })).toHaveValue('22:00');
  await expect(limits.getByLabel('Until', { exact: true })).toHaveValue('08:00');
  await expect(limits).toContainText('Not saved yet');

  // What is typed while it is being saved is kept, and is not said to be saved.
  const held = await slow(page, 'PATCH', /\/limits$/);
  await limits.getByRole('button', { name: 'Save' }).click();
  await held.asked;
  await limits.getByLabel('In so many days').fill('30');
  held.go();
  await expect.poll(async () => (await s.api('/limits')).frequencyCap).toEqual({ messages: 1, days: 7 });
  await expect(limits.getByLabel('In so many days')).toHaveValue('30');
  await expect(limits).toContainText('Not saved yet');
  await limits.getByRole('button', { name: 'Save' }).click();
  await expect(limits).not.toContainText('Not saved yet');
  expect(await s.api('/limits')).toMatchObject({ frequencyCap: { messages: 1, days: 30 }, quietHours: { from: '22:00', to: '08:00' } });
  // A field that is empty stops the save, by name.
  await limits.getByLabel('In so many days').fill('');
  await expect(limits.getByRole('button', { name: 'Save' })).toBeDisabled();
  await expect(limits).toContainText('A whole number, from 1 to 90');
  await limits.getByLabel('In so many days').fill('30');

  // The campaign, before anything is sent.
  const { id } = await s.write();
  await page.goto(s.at('messages', `&panel=campaigns&open=${id}`));
  await expect(page.getByTestId('audience-count')).toContainText('4 people');
  await expect(page.getByTestId('audience-count')).toContainText('3 people left out: over the frequency cap');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(page)).toContainText('3 people left out: over the frequency cap');
  await expect(dialog(page).getByRole('button', { name: 'Send to 4 people' })).toBeEnabled();
  await page.keyboard.press('Escape');

  // The other half of the promise: who may change it, and what each does, for somebody who may not.
  const viewer = await as(browser, s, 'viewer');
  await viewer.goto(s.at('delivery', '&panel=limits'));
  await expect(viewer.getByTestId('cap-and-night').getByRole('switch').first()).toBeDisabled();
  await expect(viewer.getByTestId('cap-and-night')).toContainText('Only an Admin changes');
  await viewer.context().close();

  // Off again: said in the activity.
  await page.goto(s.at('delivery', '&panel=limits'));
  await cap.click();
  await limits.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await s.api('/limits')).frequencyCap).toBeNull();
});

test('a campaign says who sleeps and until when, also while its next wave is on hold', async ({ page, request }) => {
  test.setTimeout(60_000);
  await onOneDay();
  const s = await seed(request, 'Asleep');
  await s.people(named('p', 10));
  const { id } = await s.write({ plan: { steps: [{ people: 6, release: 'by_itself' }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
  // The night is all day but for an hour, twelve hours from now. Read once: the test may go on in the next minute.
  const from = Date.now();
  const at = (minutes: number) => new Date(from + minutes * 60_000).toISOString().slice(11, 16);
  await s.api('/limits', { quietHours: { from: at(-660), to: at(720) } }, 'PATCH');
  await s.sendNow(id);
  await expect.poll(async () => (await s.read(id)).waits.map((one: Json) => [one.for, one.people]), { timeout: 30_000 }).toEqual([['quiet_hours', 6]]);
  await signIn(page);
  await page.goto(s.at('messages', `&panel=campaigns&open=${id}`));
  await expect(page.getByTestId('waits')).toContainText('6 messages wait for the end of the quiet hours of whoever they are for');
  await expect(page.getByTestId('waits')).toContainText(at(720));
  await page.getByRole('button', { name: 'Hold the next wave' }).click();
  await expect(page.getByTestId('why')).toContainText('Its next wave is on hold');
  await expect(page.getByTestId('waits')).toContainText('6 messages wait');
  await expect(page.getByText('The last messages are leaving')).toHaveCount(0);
  // Its messages have no subject yet: nothing of them was deleted.
  await page.goto(s.at('messages', '&panel=log'));
  await expect(page.getByText('Written when it leaves')).toHaveCount(10);
  await expect(page.getByText('Content deleted')).toHaveCount(0);
});

test('a campaign that waits for a warm-up says when it should finish', async ({ page, request }) => {
  test.setTimeout(60_000);
  await onOneDay();
  const s = await seed(request, 'Warming up');
  await s.people(named('p', 25));
  // The test connection has no domains of its own: one is put there, as if a provider had verified it.
  await sql(`insert into email_domains (id, email_database_id, connection_id, name, state) select 'edm_' || substr(md5(d.id), 1, 12), d.id, a.connection_id, lower(split_part(n.from_address, '@', 2)), 'verified'
    from email_databases d join email_stream_assignments a on a.email_database_id = d.id and a.stream = 'marketing' join email_senders n on n.id = a.default_sender_id where d.id = $1`, [s.databaseId]);
  const [{ id: domainId }] = (await sql('select id from email_domains where email_database_id = $1', [s.databaseId])).rows;
  const plan = await s.api('/warmups', { domainId, firstVolume: 10, targetVolume: 100, days: 5 });
  const { id } = await s.write();
  await s.sendNow(id);
  await expect.poll(async () => (await s.read(id)).waits[0]?.people, { timeout: 20_000 }).toBe(15);
  await signIn(page);
  await page.goto(s.at('messages', `&panel=campaigns&open=${id}`));
  await expect(page.getByTestId('waits')).toContainText('15 messages wait for the next day of the warm-up of');
  await expect(page.getByTestId('waits')).toContainText(/The last should leave on .+ if every day goes well/);
  for (const [width, theme] of [[1440, 'light'], [390, 'dark']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    await page.reload();
    await expect(page.getByTestId('waits')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`warming-${width}-${theme}.png`), animations: 'disabled' });
  }
  // Receipts that take the whole of each day leave no end to say, while the plan is paused.
  await s.api(`/warmups/${plan.id}`, { state: 'paused' }, 'PATCH');
  await sql(`insert into email_counters (email_database_id, day, sending_kind, sending_id, stream, dimension, value, on_test_connection, accepted)
    select $1, current_date - 1, 'transactional', '', 'transactional', 'sender_domain', (select name from email_domains where id = $2), false, 7000`, [s.databaseId, domainId]);
  await expect(page.getByTestId('waits')).toContainText('Receipts take the whole volume of each day', { timeout: 10_000 });
});

test('a message without a subject is said to be deleted only when its content was', () => {
  const when = (state: string, more: object = {}) => noSubject({ state, storeContent: true, contentRemovedAt: null, ...more });
  for (const state of ['pending', 'queued', 'sending']) expect(when(state), state).toBe('Written when it leaves');
  for (const state of ['accepted', 'delivered', 'bounced', 'failed', 'canceled', 'skipped']) expect(when(state), state).toBe('Never written');
  expect(when('unknown')).toBe('Not known here');
  for (const state of ['pending', 'queued', 'sending', 'accepted', 'delivered', 'bounced', 'failed', 'unknown', 'canceled', 'skipped']) {
    expect(when(state, { contentRemovedAt: '2026-12-01T00:00:00Z' }), state).toBe('Content deleted');
    expect(when(state, { storeContent: false }), state).toBe('Content not kept');
  }
});

test('a save whose page cannot be read again keeps what was saved', async ({ page, request }) => {
  const s = await seed(request, 'Saved, and unread');
  await signIn(page);
  await page.goto(s.at('delivery', '&panel=limits'));
  const limits = page.getByTestId('cap-and-night');
  const cap = limits.getByRole('switch', { name: 'Limit how often one person is written to' });
  await expect(cap).not.toBeChecked();
  await page.route(/\/limits$/, (route) => (route.request().method() === 'GET' ? route.abort() : route.continue()));
  await cap.click();
  await limits.getByLabel('Marketing messages').fill('3');
  await limits.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Limits saved.')).toBeVisible();
  await expect(cap).toBeChecked();
  await expect(limits.getByLabel('Marketing messages')).toHaveValue('3');
  const guard = page.getByTestId('guard');
  await guard.getByLabel('Refused for good, in % of accepted').fill('1.5');
  await guard.getByRole('button', { name: 'Save' }).click();
  await expect(guard.getByRole('button', { name: 'Save' })).toBeDisabled();
  await expect(guard.getByLabel('Refused for good, in % of accepted')).toHaveValue('1.5');
  expect(await s.api('/limits')).toMatchObject({ frequencyCap: { messages: 3 }, guard: { bouncePercent: 1.5 } });
});

// --- What a key made wait -----------------------------------------------------------------------------

test('releases what a key made wait', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Held');
  await s.waiting(['ada@example.com', 'bob@example.com', 'cy@example.com', 'dee@example.com', 'eve@example.com']);
  // Who left since is not among those it is sent to.
  await s.api(`/lists/${s.list.id}/subscriptions`, { address: 'cy@example.com', state: 'unsubscribed' });
  await signIn(page);

  // The Overview, Deliverability, the list and its welcome message all lead there.
  await page.goto(s.at('messages'));
  await page.getByTestId('attention').getByRole('link', { name: 'Send them or drop them' }).click();
  const held = page.getByTestId('held');
  await expect(held).toContainText('5 people');
  await expect(held).toContainText('4 of them would receive one now');
  await page.goto(s.at('delivery', '&panel=health'));
  await page.getByTestId('incidents-open').getByRole('link', { name: 'Send them or drop them' }).click();
  await expect(held).toBeVisible();
  for (const on of ['', '&on=welcome']) {
    await page.goto(s.at('people', `&panel=lists&open=${s.list.id}${on}`));
    await expect(page.getByTestId('held-note')).toContainText('5 people');
    await page.getByTestId('held-note').getByRole('link').click();
    await expect(held).toBeVisible();
  }

  // Some of them: the number is the server's, of that moment, and is on the button.
  await held.getByRole('listitem').filter({ hasText: 'ada@example.com' }).getByRole('checkbox').click();
  await held.getByRole('listitem').filter({ hasText: 'cy@example.com' }).getByRole('checkbox').click();
  await held.getByRole('button', { name: 'Send the 2 chosen' }).click();
  await expect(dialog(page)).toContainText('1 person');
  await expect(dialog(page)).toContainText('left since');
  await dialog(page).getByRole('button', { name: 'Send to 1 person' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(held).toContainText('3 people');
  await expect.poll(async () => (await s.api('/messages/search', { address: 'ada@example.com' })).messages[0].state, { timeout: 20_000 }).toMatch(/accepted|delivered/);
  expect((await s.api('/messages/search', { address: 'cy@example.com' })).messages[0].state).toBe('skipped');

  // Somebody leaves while the question is on screen: nothing is sent to a number nobody read.
  await held.getByRole('button', { name: 'Send them all' }).click();
  await expect(dialog(page).getByRole('button', { name: 'Send to 3 people' })).toBeEnabled();
  await s.api(`/lists/${s.list.id}/subscriptions`, { address: 'bob@example.com', state: 'unsubscribed' });
  await dialog(page).getByRole('button', { name: 'Send to 3 people' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('It is for 2 people now, not 3. Nothing was sent.');
  expect((await s.api('/held')).people).toBe(3);
  // Its answer is lost: the page looks, and does not send twice.
  await losing(page, 'POST', /\/held\/release$/);
  await dialog(page).getByRole('button', { name: 'Send to 2 people' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(held).toContainText('Nothing waits for you');
  expect((await s.api('/held')).people).toBe(0);
  expect((await s.api('/activity?limit=50')).activity.filter((one: Json) => one.kind === 'automatic_released').map((one: Json) => one.details)).toEqual([{ messages: 2, skipped: 1 }, { messages: 1, skipped: 1 }]);

  // Dropped, they are never sent: with the number, which holds everybody. A Creator may, a Viewer may not.
  for (const address of ['fay@example.com', 'gus@example.com']) await s.byKey('/contacts', { address, subscriptions: [{ list: s.list.id }] });
  const viewer = await as(browser, s, 'viewer');
  await viewer.goto(s.at('settings', '&panel=keys'));
  await expect(viewer.getByTestId('held')).toContainText('2 people');
  await expect(viewer.getByTestId('held').getByRole('button')).toHaveCount(0);
  await expect(viewer.getByTestId('held')).toContainText('A Creator or an Admin sends them or drops them');
  await viewer.context().close();
  const creator = await as(browser, s, 'creator');
  await creator.goto(s.at('settings', '&panel=keys'));
  await creator.getByTestId('held').getByRole('button', { name: 'Drop them all' }).click();
  await expect(dialog(creator)).toContainText('never');
  await dialog(creator).getByRole('button', { name: 'Drop those of 2 people' }).click();
  await expect(creator.getByTestId('held')).toContainText('Nothing waits for you');
  expect((await s.api('/messages/search', { address: 'fay@example.com' })).messages[0].state).toBe('canceled');
  await creator.context().close();
});

test('the switch of key sending says what it holds, and what it does not let go', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Switch');
  await s.people(named('p', 6));
  await signIn(page);
  await page.goto(s.at('settings', '&panel=keys'));
  const key = page.getByRole('switch', { name: 'Let keys and agents send to many people' });
  await key.click();
  await expect(dialog(page)).toContainText('to everybody it can reach');
  expect((await s.api('')).keySending).toBe(false);
  // What the page reads again comes late, as on a slow line: the keyboard goes back to the switch all the same.
  const late = async (route: Route) => (route.request().method() === 'GET' && (await new Promise((resolve) => setTimeout(resolve, 1_500))), route.fallback());
  await page.route('**/v1/**', late);
  await dialog(page).getByRole('button', { name: 'Let keys send' }).click();
  await expect(key).toBeChecked();
  await expect(key).toBeFocused();
  await page.unroute('**/v1/**', late);

  const { id } = await s.write({ name: 'By an agent' });
  await s.byKey(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 6 }, 'PUT');
  const { id: mine } = await s.write({ name: 'By a person' });
  await s.api(`/sendings/${mine}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 6 }, 'PUT');
  await key.click();
  await expect(dialog(page)).toContainText('By an agent');
  await expect(dialog(page)).not.toContainText('By a person');
  await dialog(page).getByRole('button', { name: 'Turn it off, and hold 1 issue or campaign' }).click();
  await expect(key).not.toBeChecked();
  await expect(page.getByTestId('held')).toContainText('By an agent');
  expect((await s.read(id)).held.reason).toBe('key_sending_off');
  expect((await s.read(mine)).state).toBe('scheduled');

  // On again, it stays where it is until a person says so, which is said before.
  await key.click();
  await expect(dialog(page)).toContainText('1 issue or campaign');
  await expect(dialog(page)).toContainText('still waits for a person');
  await dialog(page).getByRole('button', { name: 'Let keys send' }).click();
  await expect(key).toBeChecked();
  expect((await s.read(id)).state).toBe('held');
  await page.getByTestId('held').getByRole('link', { name: 'By an agent' }).click();
  await expect(page.getByTestId('why')).toContainText('Key sending was turned off');

  // The activity names what it is about, and leads to it.
  await page.goto(s.at('settings', '&panel=activity'));
  await expect(page.getByTestId('activity-row').filter({ hasText: 'By an agent is held: key sending was turned off.' })).toHaveCount(1);
  await expect(page.getByTestId('activity-row').filter({ hasText: 'By a person was scheduled to Tuesday, March 4, 2031 at 09:00 in UTC' }).getByRole('link')).toHaveAttribute('href', new RegExp(mine));
});

// --- The link to analytics --------------------------------------------------------------------------------

test('links an analytics database and says what is copied', async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Link');
  const create = async (name: string) => (await (await request.post(`/v1/projects/${s.projectId}/analytics-databases`, { data: { name, timezone: 'UTC' } })).json()).id as string;
  await signIn(page);
  await page.goto(s.at('settings', '&panel=general'));
  const link = page.getByTestId('analytics-link');
  await expect(link).toContainText('This project has no analytics database');
  const [app, site] = [await create('Harbour app'), await create('Harbour site')];
  await page.reload();
  await expect(link).toContainText('Not linked');
  await link.getByLabel('Analytics database').selectOption({ label: 'Harbour app' });
  await link.getByRole('button', { name: 'Link it' }).click();
  await expect(dialog(page)).toContainText('sent, delivered, bounced, reported as spam and unsubscribed');
  await expect(dialog(page)).toContainText('agreed to be tracked individually');
  await expect(dialog(page)).toContainText('Openings are never copied');
  await expect(dialog(page)).toContainText('nothing from before');
  await dialog(page).getByRole('button', { name: 'Link Harbour app' }).click();
  await expect(link).toContainText('Linked to Harbour app');
  expect((await s.api('/analytics-link')).linked.analyticsDatabaseId).toBe(app);

  // What waits and what was refused, in words.
  await s.api('/contacts', { address: 'ada@example.com', userId: 'user_1', subscriptions: [{ list: s.list.id, consent: 'x' }] });
  const { id } = await s.write({ goal: { source: 'analytics', event: 'chart_opened', windowHours: 168 } });
  await s.sendNow(id);
  await s.state(id, 'sent');
  await sql(`insert into email_analytics_refusals (email_database_id, code, events, last_at) values ($1, 'event_name_limit', 12, now()), ($1, 'event_blocked', 3, now()), ($1, 'something_new', 1, now())`, [s.databaseId]);
  await page.reload();
  await expect(link).toContainText('12 events: it has no room for another event name');
  await expect(link).toContainText('3 events: somebody blocked');
  await expect(link).not.toContainText(/event_name_limit|event_blocked|something_new/);

  // Another one: what goes, and which goals end, before it does.
  await link.getByLabel('Analytics database').selectOption({ label: 'Harbour site' });
  await link.getByRole('button', { name: 'Change the link' }).click();
  await expect(dialog(page)).toContainText('The clicks that were copied to Harbour app are deleted there');
  await expect(dialog(page)).toContainText('Offline mode');
  await expect(dialog(page)).toContainText('ends');
  await expect(dialog(page)).toContainText('A test that this goal decides, and that has no winner yet, waits for a person to choose.');
  await dialog(page).getByRole('button', { name: 'Link Harbour site instead' }).click();
  await expect(link).toContainText('Linked to Harbour site');
  expect((await s.api('/analytics-link')).linked.analyticsDatabaseId).toBe(site);
  await link.getByRole('button', { name: 'Take the link away' }).click();
  await dialog(page).getByRole('button', { name: 'Take it away' }).click();
  await expect(link).toContainText('Not linked');

  // A colleague links the same one while this page is open: said, and nothing is asked that would undo it.
  await link.getByLabel('Analytics database').selectOption({ label: 'Harbour app' });
  await s.api('/analytics-link', { analyticsDatabaseId: app }, 'PUT');
  await link.getByRole('button', { name: 'Link it' }).click();
  await expect(page.getByText('Harbour app is linked already.')).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await expect(link).toContainText('Linked to Harbour app');
  // And while the question is open, by its answer.
  await link.getByLabel('Analytics database').selectOption({ label: 'Harbour site' });
  await link.getByRole('button', { name: 'Change the link' }).click();
  await s.api('/analytics-link', { analyticsDatabaseId: site }, 'PUT');
  await dialog(page).getByRole('button', { name: 'Link Harbour site instead' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(link).toContainText('Linked to Harbour site');

  const creator = await as(browser, s, 'creator');
  await creator.goto(s.at('settings', '&panel=general'));
  await expect(creator.getByTestId('analytics-link')).toContainText('An Admin of both');
  await expect(creator.getByTestId('analytics-link').getByRole('button')).toHaveCount(0);
  await creator.context().close();
});

// --- What had no screen -----------------------------------------------------------------------------------------

test('custom events are listed with their parameters and their last use', async ({ page, request }) => {
  const s = await seed(request, 'Custom events');
  await signIn(page);
  await page.goto(s.at('settings', '&panel=general'));
  const events = page.getByTestId('custom-events');
  await expect(events).toContainText('Nothing was reported yet');
  await s.api('/contacts', { address: 'ada@example.com' });
  await s.api('/events', { contact: { address: 'ada@example.com' }, name: 'order_paid', params: { total: 42, currency: 'EUR', gift: true } });
  await s.api('/events', { contact: { address: 'ada@example.com' }, name: 'signed_out' });
  await page.reload();
  await expect(events.getByRole('listitem').filter({ hasText: 'order_paid' })).toContainText('total (number)');
  await expect(events.getByRole('listitem').filter({ hasText: 'order_paid' })).toContainText('currency (text)');
  await expect(events.getByRole('listitem').filter({ hasText: 'order_paid' })).toContainText('gift (yes or no)');
  await expect(events.getByRole('listitem').filter({ hasText: 'signed_out' })).toContainText('No parameter');
  await expect(events.getByRole('listitem').first()).toContainText(/Last .*(now|ago)/);
  // An emptied limit of a key is no limit of nothing.
  await page.goto(s.at('settings', '&panel=keys'));
  await page.getByLabel('People a day, automatic messages').fill('');
  await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
  await page.getByLabel('People a day, automatic messages').fill('400');
  await expect(page.getByRole('button', { name: 'Save' })).toBeEnabled();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Limits saved.')).toBeVisible();
  await page.goto(s.at('settings', '&panel=general'));
  // A number that was emptied is a change too: leaving asks for the others.
  await page.getByLabel('Messages, in months').fill('24');
  await page.getByLabel('Events, in days').fill('');
  await page.getByRole('tab', { name: 'People' }).click();
  await expect(dialog(page)).toContainText('What you changed in these settings is not saved.');
});

test('a segment that a scheduled campaign uses says so before its rules are saved', async ({ page, request }) => {
  const s = await seed(request, 'Segment in use');
  await s.people(named('p', 3));
  const made = await s.api('/segments', { name: 'With an address', definition: { groups: [{ rules: [{ field: 'addressDomain', operator: 'equals', value: 'example.com' }] }] } });
  await signIn(page);
  await page.goto(s.at('people', `&panel=segments&open=${made.id}`));
  const value = page.getByTestId('segment-rule').getByLabel('Value');
  await expect(value).toBeVisible();
  // Scheduled since the page was read: found as it is saved, and nothing is.
  const { id } = await s.write({ name: 'For the segment', audience: { segmentId: made.id } });
  await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 3 }, 'PUT');
  await value.fill('example.org');
  await page.getByRole('button', { name: 'Save the segment' }).click();
  await expect(page.getByTestId('segment-users')).toContainText('For the segment');
  await expect(page.getByTestId('segment-users')).toContainText('changes who receives it');
  await expect(page.getByTestId('segment-users')).toContainText('Up to ten more people than were confirmed, or a tenth more if that is a larger number, are written to without asking.');
  expect((await s.api(`/segments/${made.id}`)).definition.groups[0].rules[0].value).toBe('example.com');
  await page.getByRole('button', { name: 'Save the segment' }).click();
  await expect(page.getByText('Segment saved.')).toBeVisible();
  expect((await s.api(`/segments/${made.id}`)).definition.groups[0].rules[0].value).toBe('example.org');
  await expect(page.getByTestId('segment-users')).toHaveCount(0);
  await value.fill('example.net');
  await expect(page.getByTestId('segment-users')).toContainText('For the segment');
});

/** What the event store would answer after ten weeks through a provider: the test connection, which is all there is here, is not counted. */
const domainTrend = () => {
  const monday = Date.now() - ((new Date().getUTCDay() + 6) % 7) * 86_400_000;
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const points = (accepted: number, refused: (week: number) => number) => Array.from({ length: 10 }, (_, week) => ({ day: day(monday - (9 - week) * 7 * 86_400_000), accepted: accepted + week * 20, delivered: accepted + week * 20 - refused(week), bouncedHard: refused(week), complained: week % 4 === 0 ? 1 : 0 }));
  return {
    range: { from: day(Date.now() - 89 * 86_400_000), to: day(Date.now()), timezone: 'UTC' }, interval: 'week',
    domains: [{ domain: 'gmail.com', points: points(900, () => 3) }, { domain: 'outlook.com', points: points(400, (week) => (week > 6 ? 260 : 2)) }, { domain: 'orange.fr', points: points(150, () => 0) }],
    history: { since: new Date(monday - 9 * 7 * 86_400_000).toISOString(), behindSince: null },
  };
};

test('the trend by recipient domain is on Health, and the lists of sendings compare what was refused', async ({ page, request }) => {
  const s = await seed(request, 'Domains over time');
  await s.people(['ada@example.com']);
  const { id } = await s.write();
  await s.sendNow(id);
  await s.state(id, 'sent');
  await signIn(page);
  await page.goto(s.at('delivery', '&panel=health'));
  const trend = page.getByTestId('domain-trend');
  await expect(trend).toContainText('What goes through the test connection does not count.');
  await page.route(/history\/recipient-domains/, (route) => route.fulfill({ json: domainTrend() }));
  await page.reload();
  await expect(trend.getByTestId('trend-table').getByRole('columnheader')).toHaveText(['Period', 'gmail.com', 'outlook.com', 'orange.fr']);
  await trend.getByLabel('Messages').selectOption({ label: 'Refused for good' });
  await expect(trend.getByTestId('trend-table').getByRole('row').last()).toContainText('260');
  await page.unroute(/history\/recipient-domains/);
  await page.route(/history\/recipient-domains/, (route) => route.fulfill({ status: 409, json: { error: { code: 'analytics_not_enabled', message: 'Analytics needs its event store.' } } }));
  await page.reload();
  await expect(trend).toContainText('Analytics needs its event store.');
  await page.goto(s.at('messages', '&panel=campaigns'));
  await expect(page.getByRole('columnheader', { name: 'Bounced for good' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Spam' })).toBeVisible();
});

// --- The rest of the records ----------------------------------------------------------------------------------

test('the Overview leads to what is being sent, what waits for its time and what was sent last', async ({ page, request }) => {
  test.setTimeout(60_000);
  const s = await seed(request, 'Overview');
  await s.people(named('p', 4));
  const [last, later, going] = [await s.write({ name: 'Last week' }), await s.write({ name: 'Next year' }), await s.write({ name: 'Under way', plan: { steps: [{ people: 1, release: 'by_itself' }, { rest: true }], release: 'by_hand', everyMinutes: 240 } })];
  await s.sendNow(last.id);
  await s.state(last.id, 'sent');
  await s.api(`/sendings/${later.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 4 }, 'PUT');
  await s.sendNow(going.id);
  await signIn(page);
  await page.goto(s.at('messages'));
  const sendings = page.getByTestId('overview-sendings');
  for (const [title, name, id] of [['Being sent', 'Under way', going.id], ['Waiting for their time', 'Next year', later.id], ['The last ones', 'Last week', last.id]] as const) {
    const group = sendings.getByRole('region', { name: title });
    await expect(group.getByRole('link', { name })).toHaveAttribute('href', new RegExp(id));
  }
  await expect(sendings).toContainText('2031');
});

test('an issue and a campaign become templates, with what was typed a moment ago', async ({ page, request }) => {
  const s = await seed(request, 'Templates');
  await s.people(named('p', 2));
  const { id } = await s.write();
  await signIn(page);
  await page.goto(s.at('messages', `&panel=campaigns&open=${id}`));
  await page.getByLabel('Subject', { exact: true }).fill('Typed a moment ago');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save as a template' }).click();
  await expect(dialog(page).getByLabel('Name')).toHaveValue('Offline mode');
  await dialog(page).getByRole('button', { name: 'Create the template' }).click();
  await expect(page).toHaveURL(/panel=templates/);
  const [made] = (await s.api('/templates')).templates;
  expect(made).toMatchObject({ name: 'Offline mode', purpose: 'campaign', publishedVersion: null });
  expect((await s.api(`/templates/${made.id}`)).content.en.subject).toBe('Typed a moment ago');

  const newsletter = await s.api('/newsletters', { name: 'Harbour Notes' });
  const issue = await s.api(`/newsletters/${newsletter.id}/issues`, { name: 'Winter tides', content: CONTENT });
  await page.goto(s.at('messages', `&panel=newsletters&open=${issue.id}`));
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save as a template' }).click();
  await dialog(page).getByRole('button', { name: 'Create the template' }).click();
  await expect.poll(async () => (await s.api('/templates')).templates.find((one: Json) => one.name === 'Winter tides')).toMatchObject({ purpose: 'newsletter' });
});

test('a read that fails behind a page leaves what the page has', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Failed reads');
  await s.people(['ada@example.com']);
  const connection = (await s.api('/connections')).connections[0].id as string;
  const sender = (await s.api('/senders')).senders[0].id as string;
  const { id: imported } = await s.api('/imports', { csv: 'email\nnot an address' });
  await s.api(`/imports/${imported}/start`, { header: true, columns: [{ column: 0, to: 'address' }], list: s.list.id, consent: 'x' });
  await expect.poll(async () => (await s.api(`/imports/${imported}`)).state).toBe('finished');
  await signIn(page);
  const places: [string, string, RegExp][] = [
    ['delivery', '&panel=connections', /Test connection/], ['delivery', `&panel=connections&open=${connection}`, /Test connection/], ['delivery', '&panel=health', /Not enough mail to judge/], ['delivery', '&panel=limits', /The guard/],
    ['delivery', `&panel=domains&open=${sender}`, /From name/], ['settings', '&panel=webhooks', /No webhook/], ['settings', '&panel=activity', /import/i], ['people', `&open=${imported}`, /What was refused or left out/], ['settings', '&panel=keys', /Nothing waits for you/],
  ];
  for (const [tab, search, has] of places) {
    await page.goto(s.at(tab, search));
    await expect(page.locator('main')).toContainText(has);
    await page.waitForLoadState('networkidle');
    const block = (route: { abort: () => Promise<void> }) => route.abort();
    await page.route(/\/v1\/email-databases\/[^/]+\/.+/, block);
    // As when the network comes back, everything that is no longer fresh is read again.
    await page.waitForTimeout(5_200);
    const failed = page.waitForEvent('requestfailed');
    await page.evaluate(() => (window.dispatchEvent(new Event('offline')), window.dispatchEvent(new Event('online'))));
    await failed;
    await page.waitForTimeout(500);
    await expect(page.locator('main'), search).toContainText(has);
    await page.unroute(/\/v1\/email-databases\/[^/]+\/.+/, block);
  }
});

// --- Pictures ----------------------------------------------------------------------------------------------

test('every screen of limits and of what waits, in both themes, at 1440 and 390 pixels', async ({ page, request }) => {
  test.setTimeout(420_000);
  const s = await seed(request, 'Screens');
  await s.people(named('p', 12));
  // Of key sending: what was held, and what would be.
  await s.api('', { keySending: true }, 'PATCH');
  const byAgent = await s.write({ name: 'The autumn release, as an agent wrote it for everybody who follows the harbour charts and their many updates' });
  await s.byKey(`/sendings/${byAgent.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 12 }, 'PUT');
  await s.api('', { keySending: false }, 'PATCH');
  await s.waiting(['ada.of.a.very.long.address.that.does.not.end@subsidiary.example.com', ...named('customer', 30)]);
  await s.api(`/lists/${s.list.id}/subscriptions`, { address: 'customer1@example.com', state: 'unsubscribed' });
  await s.api('/limits', { frequencyCap: { messages: 2, days: 7 }, quietHours: { from: '22:00', to: '08:00' } }, 'PATCH');
  // Two sent, one going on and one to come.
  const last = await s.write({ name: 'Last week' });
  await s.sendNow(last.id);
  const minute = (from: number) => new Date(Date.now() + from * 60_000).toISOString().slice(11, 16);
  const asleep = await s.write({ name: 'To those who sleep', plan: { steps: [{ people: 6, release: 'by_itself' }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
  await s.api('/limits', { quietHours: { from: minute(-660), to: minute(720) } }, 'PATCH');
  await s.sendNow(asleep.id);
  await expect.poll(async () => (await s.read(asleep.id)).waits.length, { timeout: 30_000 }).toBe(1);
  await s.api('/limits', { quietHours: { from: '22:00', to: '08:00' } }, 'PATCH');
  const everybody = await s.api('/segments', { name: 'With an address', definition: { groups: [{ rules: [{ field: 'addressDomain', operator: 'exists' }] }] } });
  const later = await s.write({ name: 'Next year', audience: { segmentId: everybody.id } });
  await s.api(`/sendings/${later.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'Asia/Tokyo', confirmRecipientCount: await s.count(later.id) }, 'PUT');
  // The link, with something late and something refused.
  for (const name of ['Harbour app', 'Harbour site']) await request.post(`/v1/projects/${s.projectId}/analytics-databases`, { data: { name, timezone: 'UTC' } });
  const [app] = (await (await request.get(`/v1/projects/${s.projectId}/analytics-databases`)).json()) as { id: string; name: string }[];
  await s.api('/analytics-link', { analyticsDatabaseId: app!.id }, 'PUT');
  await sql(`insert into email_analytics_refusals (email_database_id, code, events, last_at) values ($1, 'event_name_limit', 1204, now()), ($1, 'event_too_old', 3, now())`, [s.databaseId]);
  await s.api('/events', { contact: { address: 'p1@example.com' }, name: 'order_paid', params: { total: 42, currency: 'EUR' } });
  await s.api('/segments', { name: 'Buyers', description: '', definition: { match: 'all', groups: [{ match: 'all', rules: [{ field: 'event', name: 'order_paid', operator: 'performed', days: 30, times: 2 }, { field: 'engagement', operator: 'reached_goal', days: 90, sending: last.id }] }] } });
  const segment = (await s.api('/segments')).segments.find(({ name }: { name: string }) => name === 'Buyers');
  await page.route(/history\/recipient-domains/, (route) => route.fulfill({ json: domainTrend() }));
  const [contact] = (await s.api('/contacts/search', { search: 'p1@' })).contacts;

  await signIn(page);
  await page.goto(s.at('messages'));
  const press = (name: string | RegExp, role: 'button' | 'switch' = 'button') => async () => {
    await page.getByRole(role, { name }).first().click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).not.toContainText(/Counting|Looking at/);
  };
  const imported = async () => {
    await page.getByRole('tab', { name: 'Paste rows' }).click();
    await page.getByRole('textbox').first().fill('email\nnew1@example.com\nnew2@example.com');
    await page.getByRole('button', { name: /^Read the/ }).click();
    await page.getByLabel('Where did they agree?').fill('Sign-up form, 2025');
    await page.getByRole('switch', { name: 'Send them the welcome message' }).click();
  };
  const screens: [string, string, (() => Promise<void>)?][] = [
    ['overview', s.at('messages')], ['health', s.at('delivery', '&panel=health')], ['limits', s.at('delivery', '&panel=limits')],
    ['keys', s.at('settings', '&panel=keys')], ['send-held', s.at('settings', '&panel=keys'), press('Send them all')], ['drop-held', s.at('settings', '&panel=keys'), press('Drop them all')], ['switch-on', s.at('settings', '&panel=keys'), press(/Let keys and agents/, 'switch')],
    ['general', s.at('settings', '&panel=general')], ['unlink', s.at('settings', '&panel=general'), press('Take the link away')], ['activity', s.at('settings', '&panel=activity')], ['notify', s.at('settings', '&panel=notifications')],
    ['list', s.at('people', `&panel=lists&open=${s.list.id}`)], ['segment', s.at('people', `&panel=segments&open=${segment.id}`)], ['segment-used', s.at('people', `&panel=segments&open=${everybody.id}`), async () => { await page.getByRole('button', { name: 'Add a rule' }).click(); await page.getByTestId('segment-users').scrollIntoViewIfNeeded(); await page.getByRole('button', { name: 'Save the segment' }).scrollIntoViewIfNeeded(); }], ['campaigns', s.at('messages', '&panel=campaigns'), async () => { await expect(page.getByTestId('campaign-row')).toHaveCount(4); }],
    ['contact', s.at('people', `&open=${contact.id}`)], ['asleep', s.at('messages', `&panel=campaigns&open=${asleep.id}`)],
    ['template', s.at('messages', `&panel=campaigns&open=${last.id}`), async () => { await page.getByRole('button', { name: 'More', exact: true }).click(); await page.getByRole('menuitem', { name: 'Save as a template' }).click(); }],
    ['import', s.at('people', `&open=import&to=${s.list.id}`), imported], ['import-asks', s.at('people', `&open=import&to=${s.list.id}`), async () => { await imported(); await page.getByRole('button', { name: 'Import 2 lines' }).click(); await expect(dialog(page)).toBeVisible(); }],
    ['samples', s.at('messages', '&panel=transactional&open=samples')],
  ];
  for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const [name, href, then] of screens) {
      // One that was typed in asks before it is left, in the browser's own words.
      await page.goto('about:blank').catch(() => undefined);
      await page.goto(href);
      await expect(page.locator('main .animate-pulse')).toHaveCount(0);
      await then?.();
      await noSideways(page, `${name} at ${width}`);
      const unnamed = await page.evaluate(() =>
        [...document.querySelectorAll('main :is(input:not([type=file]), select, textarea, button, iframe), [role=dialog] :is(input, select, textarea, button)')]
          .filter((one) => !(one as HTMLInputElement).labels?.length && !one.getAttribute('aria-label') && !one.getAttribute('aria-labelledby') && !one.getAttribute('title') && !one.textContent?.trim() && !one.hasAttribute('aria-hidden'))
          .map((one) => one.outerHTML.slice(0, 200)),
      );
      expect(unnamed, name).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}.png`), fullPage: !then || name === 'import', animations: 'disabled' });
    }
  }
  // What turning key sending off would hold, once a key has something under way.
  await s.api('', { keySending: true }, 'PATCH');
  const again = await s.write({ name: 'The winter release, as an agent wrote it for everybody who follows the harbour charts' });
  await s.byKey(`/sendings/${again.id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: await s.count(again.id) }, 'PUT');
  for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    await page.goto(s.at('settings', '&panel=keys'));
    await press(/Let keys and agents/, 'switch')();
    const button = await dialog(page).getByRole('button', { name: /^Turn it off, and hold/ }).boundingBox();
    const box = await dialog(page).boundingBox();
    expect(button!.x + button!.width).toBeLessThanOrEqual(box!.x + box!.width);
    await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-switch-off.png`), animations: 'disabled' });
  }
});
