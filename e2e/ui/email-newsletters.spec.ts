import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { Client } from 'pg';
import { WORDS_LANGUAGES, wordsFor } from '@inlet/shared/email';
import { confirmSecret } from '../../apps/api/src/services/email/public-tokens.js';
import { E2E } from '../env';

/**
 * Newsletters in the browser (hub 5.2 and 8.1, EM-460 to EM-487): created, set up beside a live preview, written, sent, read on the web and counted, through the real
 * server, its worker and its public pages. The last test leaves a picture of each screen.
 */

test.use({ viewport: { width: 1440, height: 900 } });

type Json = Record<string, any>;
type Seeded = Awaited<ReturnType<typeof seed>>;
const HUMAN = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const words = (subject: string, markdown = 'The tide is high at 7:04.') => ({ format: 'blocks', subject, preheader: 'What the sea did', markdown });
const LONG = Array.from({ length: 12 }, (_, n) => `Paragraph ${n + 1}. The boats left before dawn and came back with the tide, and nobody on the quay could say how many there had been the year before.`).join('\n\n');

async function sql(text: string, values: unknown[] = []) {
  const db = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await db.connect();
  try {
    return await db.query(text, values);
  } finally {
    await db.end();
  }
}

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
  for (const { id } of (await api('/senders')).senders) await api(`/senders/${id}`, { postalAddress: '1 Quay Street, 29200 Brest, France' }, 'PATCH');
  const newsletter = (more: Json = {}) => api('/newsletters', { name: `Harbour Notes ${Date.now()}`, description: 'The sea, weekly.', ...more });
  const people = async (listId: string, addresses: string[], tags: string[] = []): Promise<void> => {
    const { id } = await api('/imports', { csv: ['email,first', ...addresses.map((address, n) => `${address},Person ${n + 1}`)].join('\n'), filename: 'people.csv' });
    await api(`/imports/${id}/start`, { header: true, columns: [{ column: 0, to: 'address' }, { column: 1, to: 'firstName' }], list: listId, consent: 'They asked for it on example.com', tags });
    await expect.poll(async () => (await api(`/imports/${id}`)).state, { timeout: 20_000 }).toBe('finished');
  };
  const write = (newsletterId: string, more: Json = {}): Promise<Json> => api(`/newsletters/${newsletterId}/issues`, { name: 'Winter tides', content: { en: words('Winter tides') }, ...more });
  const read = (id: string) => api(`/issues/${id}`);
  const count = async (id: string) => (await api(`/sendings/${id}/preflight`, {})).recipients as number;
  const send = async (id: string) => api(`/sendings/${id}/send`, { confirmRecipientCount: await count(id) });
  const state = (id: string, is: string) => expect.poll(async () => (await read(id)).state, { timeout: 30_000 }).toBe(is);
  return { projectId, databaseId, request, raw, api, newsletter, people, write, read, count, send, state, at: (search = '') => `/email-databases/${databaseId}?tab=messages&panel=newsletters${search}` };
}
const signIn = (page: Page) => page.context().request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
async function as(browser: Browser, s: Seeded, role: 'viewer' | 'creator'): Promise<Page> {
  const { token } = await s.api('/invitations', { role });
  const guest = await browser.newContext({ baseURL: E2E.baseUrl, viewport: { width: 1440, height: 900 } });
  expect((await guest.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `${role}-${Date.now()}-${Math.random()}@example.com`, displayName: `A ${role}`, password: 'a-long-enough-password' } })).ok()).toBe(true);
  return guest.newPage();
}
const named = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}@example.com`);
const saved = (page: Page) => expect(page.getByTestId('save-state')).toHaveText('Saved', { timeout: 15_000 });
const dialog = (page: Page) => page.getByRole('dialog');
const acts = async (page: Page) => (await page.getByTestId('campaign-acts').getByRole('button').allTextContents()).map((one) => one.trim());
const noSideways = async (page: Page, what: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), what).toBeLessThanOrEqual(0);
const framed = (page: Page) => page.getByTestId('pages-preview').locator('iframe').contentFrame();
const openId = (page: Page) => new URL(page.url()).searchParams.get('open')!;
/** The next one from now, there, as the field of a date takes it. */
function next(weekday: string, timeZone: string): string {
  for (let ahead = 2; ; ahead += 1) {
    const day = new Date(Date.now() + ahead * 86_400_000);
    if (new Intl.DateTimeFormat('en', { timeZone, weekday: 'long' }).format(day) === weekday) return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(day);
  }
}

// --- Hub 5.2, whole ------------------------------------------------------------------------------

test('creates Harbour Notes, a reader subscribes and confirms, the issue is previewed, tested, scheduled for Thursday, moved to Friday, and leaves on Friday once; the archive and the feed show it, and its report counts', async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'Journey');
  await signIn(page);
  await page.goto(s.at());
  await expect(page.getByText('No newsletter yet')).toBeVisible();
  await page.getByRole('link', { name: 'New newsletter' }).first().click();
  const name = `Harbour Notes ${Date.now()}`;
  await page.getByLabel('Name', { exact: true }).fill(name);
  await expect(page.getByLabel('Address of its pages')).toHaveValue(/^harbour-notes-\d+$/);
  await page.getByLabel('Description (optional)').fill('The sea, weekly.');
  await page.getByLabel('Timezone').selectOption('Asia/Tokyo');
  await page.getByRole('button', { name: 'Create the newsletter' }).click();
  await expect(page.getByRole('heading', { name, level: 2 })).toBeVisible();
  const newsletterId = openId(page);
  const { slug, listId } = await s.api(`/newsletters/${newsletterId}`);

  // Its look and its languages, beside what readers will see.
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Add a language').selectOption('fr');
  await page.getByLabel('Words in').selectOption('fr');
  await expect(page.getByLabel('Headline')).toHaveAttribute('placeholder', wordsFor('fr').words.subscribePage.headline.replace('{list}', name));
  await page.getByLabel('Headline').fill('Lisez le port');
  await expect(framed(page).getByRole('heading', { level: 1 })).toHaveText('Lisez le port');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('settings-state')).toContainText('Saved');

  // Shared.
  await page.getByRole('button', { name, exact: true }).click();
  await page.getByRole('link', { name: 'Share', exact: true }).click();
  await expect(page.getByTestId('share')).toContainText(`/n/${slug}`);
  await expect(page.getByTestId('snippet-frame')).toContainText(`/n/${slug}/embed`);
  await expect(page.getByTestId('snippet-form')).toContainText(`/n/${slug}/subscribe`);

  // Somebody joins.
  const visitor = await browser.newContext({ baseURL: E2E.baseUrl, userAgent: HUMAN });
  const reader = await visitor.newPage();
  await reader.goto(`/n/${slug}?language=en`);
  await reader.getByLabel('Email address').fill('ada@example.com');
  await reader.getByRole('button', { name: 'Subscribe' }).click();
  await expect(reader.getByRole('heading', { level: 1 })).toHaveText('Check your inbox to confirm.');
  const [{ id: asked }] = (await s.api('/messages/search', { address: 'ada@example.com' })).messages;
  const signingSecret = (await sql('select signing_secret as secret from email_databases where id = $1', [s.databaseId])).rows[0].secret;
  await reader.goto(`/e/c/${confirmSecret({ signingSecret }, asked)}`);
  await reader.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(reader.getByRole('heading', { level: 1 })).toHaveText('Your subscription is confirmed.');
  expect(JSON.stringify(await s.api('/contacts/find', { address: 'ada@example.com' }))).toContain('You will receive');

  // An issue.
  await page.goto(s.at(`&open=${newsletterId}`));
  await expect(page.getByTestId('readers')).toContainText('1');
  // EM-485: its people are the contacts of its list, with their filters, their import and their export.
  await page.getByTestId('readers').getByRole('link', { name: /Readers/ }).click();
  await expect(page).toHaveURL(new RegExp(`panel=contacts.*list=${listId}.*subscription=subscribed`));
  await expect(page.getByRole('link', { name: 'ada@example.com' })).toBeVisible();
  await page.goBack();
  await page.getByRole('link', { name: 'Write an issue' }).first().click();
  await page.getByLabel('Title', { exact: true }).fill('Winter tides');
  await page.getByRole('button', { name: 'Create the issue' }).click();
  await expect(page.getByRole('heading', { name: 'Winter tides', level: 2 })).toBeVisible();
  const issueId = openId(page);
  await page.getByLabel('Subject', { exact: true }).fill('Winter tides are here');
  await page.getByRole('toolbar', { name: 'Write in the message' }).getByRole('button', { name: 'Add a block' }).click();
  await page.getByRole('menuitem', { name: /^Text/ }).click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-block]') !== null)).toBe(true);
  await page.keyboard.type('High water at seven.');
  await saved(page);
  const preview = page.getByTestId('preview');
  await expect(preview.locator('iframe').contentFrame().getByText('High water at seven.')).toBeVisible();
  for (const choice of ['Phone', 'Dark', 'Desktop']) await preview.getByRole('button', { name: choice, exact: true }).click();
  await expect(preview.locator('iframe').contentFrame().getByText('High water at seven.')).toBeVisible();
  await page.getByRole('button', { name: 'On the web', exact: true }).click();
  await expect(framed(page).getByRole('heading', { level: 1 })).toHaveText('Winter tides');
  await expect(framed(page).getByText('High water at seven.')).toBeVisible();
  await expect(page.getByTestId('checks-card')).toContainText(/Connection|Audience/);

  await page.getByRole('button', { name: 'Send a test' }).click();
  await dialog(page).getByRole('button', { name: 'Send the test' }).click();
  await expect(dialog(page)).toContainText('On its way to');
  await dialog(page).getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(dialog(page)).toHaveCount(0);

  // Thursday at nine by the clocks of the newsletter, wherever this browser is.
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(dialog(page).getByLabel('Timezone')).toBeDisabled();
  await expect(dialog(page).getByLabel('Timezone')).toHaveValue('Asia/Tokyo');
  await dialog(page).getByLabel('Date').fill(next('Thursday', 'Asia/Tokyo'));
  await expect(dialog(page).getByTestId('schedule-field')).toContainText(/Thursday.* 09:00 in Tokyo/);
  await dialog(page).getByRole('button', { name: 'Schedule for 1 person' }).click();
  await expect(page.getByTestId('why')).toContainText(/Thursday.* in Tokyo/);
  await page.getByRole('button', { name: 'Change the time' }).click();
  await dialog(page).getByLabel('Date').fill(next('Friday', 'Asia/Tokyo'));
  await dialog(page).getByRole('button', { name: 'Move it, for 1 person' }).click();
  await expect(page.getByTestId('why')).toContainText(/Friday.* in Tokyo/);
  expect((await s.read(issueId)).schedule).toMatchObject({ timezone: 'Asia/Tokyo', local: expect.stringMatching(/T09:00/) });
  expect((await reader.goto(`/n/${slug}/winter-tides`))!.status()).toBe(404);

  // Friday comes.
  await sql(`update email_sendings set scheduled_at = date_trunc('milliseconds', now() - interval '1 second') where id = $1`, [issueId]);
  await s.state(issueId, 'sent');
  await expect(page.getByTestId('sending-state')).toContainText('Sent', { timeout: 40_000 });
  const mine = (await s.api('/messages/search', { sendingId: issueId })).messages.filter((one: Json) => one.sendingKind === 'issue');
  expect(mine).toHaveLength(1);
  expect((await reader.goto(`/n/${slug}/winter-tides`))!.status()).toBe(200);
  await expect(reader.getByRole('heading', { level: 1 })).toHaveText('Winter tides');
  await reader.goto(`/n/${slug}`);
  await expect(reader.getByRole('link', { name: /Winter tides/ })).toBeVisible();
  expect(await (await reader.request.get(`/n/${slug}/feed.xml`)).text()).toContain('High water at seven.');
  await expect(page.getByTestId('campaign-report')).toContainText('Delivered', { timeout: 15_000 });
  await expect(page.getByTestId('web-page')).toContainText('Anybody can read it');

  // What the pages brought, once the counts of these two seconds are written.
  await page.waitForTimeout(3_000);
  await page.goto(s.at(`&open=${newsletterId}&on=figures`));
  const figures = page.getByTestId('newsletter-figures');
  await expect(figures.getByTestId('figure-now')).toContainText('1');
  await expect(figures.getByTestId('by-placement')).toContainText(/The subscribe page/);
  await expect(figures.getByTestId('by-placement').getByRole('row', { name: /The subscribe page/ }).getByRole('cell')).toHaveText(['The subscribe page', '2', /Does not apply/, '1', '1']);
  await expect(figures.getByTestId('by-issue')).toContainText('Winter tides');
  expect(listId).toBeTruthy();
  await visitor.close();
});

test('typing in a scheduled issue says that the scheduled version is unchanged', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Beside');
  const n = await s.newsletter({ timezone: 'Europe/Paris' });
  await s.people(n.listId, named('p', 3));
  const { id } = await s.write(n.id);
  await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', confirmRecipientCount: 3 }, 'PUT');
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await expect(page.getByTestId('why')).toContainText('09:00 in Paris');
  await page.getByLabel('Subject', { exact: true }).fill('Spring tides');
  await saved(page);
  const why = page.getByTestId('why');
  await expect(why).toContainText('Changes not in the scheduled version');
  await expect(why).toContainText('the scheduled version leaves');
  expect(await acts(page)).toEqual(['Send a test', 'Back to draft', 'Change the time', 'More']);
  await why.getByRole('button', { name: 'Update the scheduled version' }).click();
  await dialog(page).getByRole('button', { name: 'Update it, for 3 people' }).click();
  await expect(why).not.toContainText('Changes not in the scheduled version');
  expect(await s.read(id)).toMatchObject({ state: 'scheduled', changesNotInVersion: false, draft: { content: { en: { subject: 'Spring tides' } } } });

  // What its newsletter gives changes it too, and is said.
  await s.api(`/newsletters/${n.id}`, { revision: n.revision, name: `${n.name} renamed` }, 'PATCH');
  await page.reload();
  await expect(why).toContainText('The newsletter or its brand changed since');
});

test('the slug that is taken is answered with a free one', async ({ page, request }) => {
  const s = await seed(request, 'Address');
  const taken = await s.newsletter();
  await signIn(page);
  await page.goto(s.at('&open=new-newsletter'));
  // One of the same name is given another address by itself.
  await page.getByLabel('Name', { exact: true }).fill(taken.name);
  await expect(page.getByLabel('Address of its pages')).toHaveValue(`${taken.slug}-2`);
  // Typed by hand, a taken one is refused with one that is free, and nothing else that was typed is lost.
  await page.getByLabel('Address of its pages').fill(taken.slug);
  await page.getByLabel('Description (optional)').fill('Kept');
  await page.getByRole('button', { name: 'Create the newsletter' }).click();
  await expect(page.getByTestId('slug-field')).toContainText('Another newsletter has this address');
  await page.getByRole('button', { name: `Use ${taken.slug}-2` }).click();
  await expect(page.getByLabel('Address of its pages')).toHaveValue(`${taken.slug}-2`);
  await expect(page.getByLabel('Address of its pages')).toBeFocused();
  await page.getByRole('button', { name: 'Create the newsletter' }).click();
  await expect(page.getByRole('heading', { name: taken.name, level: 2 })).toBeVisible();
  expect(await s.api(`/newsletters/${openId(page)}`)).toMatchObject({ slug: `${taken.slug}-2`, description: 'Kept' });

  // Changed later, the former one leads to the new one, which is said before.
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  const field = page.getByLabel('Address of its pages');
  await field.fill('Not An Address');
  await expect(page.getByTestId('slug-field')).toContainText('Lower-case letters');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await field.fill(taken.slug);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('slug-field')).toContainText('Another newsletter has this address');
  const free = page.getByTestId('slug-field').getByRole('button', { name: /^Use / });
  const proposed = (await free.textContent())!.replace('Use ', '').trim();
  await free.click();
  await expect(page.getByTestId('slug-field')).toContainText(`/n/${taken.slug}-2 leads to the new address`);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('settings-state')).toContainText('Saved');
  const moved = await page.request.get(`/n/${taken.slug}-2`, { maxRedirects: 0 });
  expect([moved.status(), moved.headers().location]).toEqual([302, `/n/${proposed}`]);
});

// --- Settings (EM-486) ----------------------------------------------------------------------------

test('the previews show what readers will see, in 18 languages, and run nothing of what a team wrote', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Previews');
  const evil = '<img src=x onerror="parent.document.title=1"><script>parent.document.title="taken"</script>';
  const n = await s.newsletter({ languages: WORDS_LANGUAGES.filter((one) => one !== 'en'), words: { en: { headline: evil } } });
  const title = 'Harbour';
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=settings`));
  const pages = page.getByTestId('pages-preview');
  await expect(framed(page).getByRole('heading', { level: 1 })).toHaveText(evil);
  expect(await pages.locator('iframe').getAttribute('sandbox')).toBe('');
  await page.evaluate((value) => (document.title = value), title);
  for (const language of WORDS_LANGUAGES) {
    await page.getByLabel('Words in').selectOption(language);
    await expect(framed(page).getByRole('button', { name: wordsFor(language).words.subscribePage.button, exact: true }), language).toBeVisible();
    await expect(framed(page).locator('html'), language).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
  }
  await page.getByLabel('Words in').selectOption('ar');
  for (const [view, says] of [['An issue', 'This is a sample'], ['Embed', wordsFor('ar').words.subscribePage.button], ['Message', 'This is a sample']] as const) {
    await pages.getByRole('button', { name: view, exact: true }).click();
    await expect(framed(page).getByText(says, { exact: view === 'Embed' }).first(), view).toBeVisible();
  }
  await expect(pages).toContainText('No issue is written in Arabic yet');
  // What is typed is shown before it is saved; a switch too.
  await pages.getByRole('button', { name: 'Subscribe page', exact: true }).click();
  await page.getByLabel('Label of the button that subscribes').fill('انضم');
  await expect(framed(page).getByRole('button', { name: 'انضم' })).toBeVisible();
  await page.getByRole('switch', { name: 'Ask for a first name' }).click();
  await expect(framed(page).getByRole('textbox')).toHaveCount(2); // The address, and the field that nobody sees.
  expect(await page.title()).toBe(title);
  expect(await s.api(`/newsletters/${n.id}`)).toMatchObject({ revision: 0 });
});

test('two people change the settings, and neither loses a word', async ({ page, request }) => {
  const s = await seed(request, 'Two');
  const n = await s.newsletter({ languages: ['fr'] });
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=settings`));
  await page.getByLabel('Description', { exact: true }).fill('Mine');
  await page.getByLabel('Headline').fill('My headline');
  await s.api(`/newsletters/${n.id}`, { revision: 0, timezone: 'Asia/Tokyo', words: { fr: { headline: 'La leur' } } }, 'PATCH');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const state = page.getByTestId('settings-state');
  await expect(state).toContainText('Somebody saved these settings while you were changing them');
  await expect(page.getByLabel('Timezone')).toHaveValue('Asia/Tokyo');
  await expect(page.getByLabel('Description', { exact: true })).toHaveValue('Mine');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(state).toContainText('Saved');
  expect(await s.api(`/newsletters/${n.id}`)).toMatchObject({ description: 'Mine', timezone: 'Asia/Tokyo', words: { en: { headline: 'My headline' }, fr: { headline: 'La leur' } } });

  // The same field: it is named, and theirs can be read.
  await page.getByLabel('Description', { exact: true }).fill('Mine again');
  await s.api(`/newsletters/${n.id}`, { revision: 2, description: 'Theirs' }, 'PATCH');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(state).toContainText('You both changed: Description');
  await page.getByRole('button', { name: 'Take theirs' }).click();
  await expect(page.getByLabel('Description', { exact: true })).toHaveValue('Theirs');

  // A language taken away keeps its words, which come back with it. Leaving asks.
  await page.getByRole('button', { name: 'Remove French' }).click();
  await expect(page.getByTestId('languages')).toContainText('Its words are kept');
  await page.getByLabel('Add a language').selectOption('fr');
  await page.getByLabel('Words in').selectOption('fr');
  await expect(page.getByLabel('Headline')).toHaveValue('La leur');
  await page.getByLabel('Headline').fill('Autre');
  await page.getByRole('link', { name: 'Overview' }).or(page.getByRole('tab', { name: 'Overview' })).first().click();
  await expect(dialog(page)).toContainText('What you changed in the settings');
  await dialog(page).getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.getByLabel('Headline')).toHaveValue('Autre');
});

// --- Slow answers, lost answers, failed reads --------------------------------------------------------

/** Holds the next request of this kind until `go`, which lets its answer through. */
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
const NO_REVISION = /revision/i;

test('what is typed while the settings are being saved stays, is not said to be saved, and is asked about on leaving', async ({ page, request }) => {
  const s = await seed(request, 'Slow settings');
  const n = await s.newsletter();
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=settings`));
  const description = page.getByLabel('Description', { exact: true });
  const state = page.getByTestId('settings-state');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await description.fill('Sent');
  const first = await slow(page, 'PATCH', /\/newsletters\/nwl_[^/]+$/);
  await save.click();
  await first.asked;
  await description.fill('Sent, and typed since');
  await page.getByLabel('Headline').fill('Typed since');
  // Leaving meanwhile asks.
  await page.getByRole('link', { name: 'Overview' }).or(page.getByRole('tab', { name: 'Overview' })).first().click();
  await expect(dialog(page)).toContainText('What you changed in the settings');
  await dialog(page).getByRole('button', { name: 'Keep editing' }).click();
  first.go();
  await expect(save).toBeEnabled();
  await expect(description).toHaveValue('Sent, and typed since');
  await expect(page.getByLabel('Headline')).toHaveValue('Typed since');
  await expect(state).toContainText('Not saved yet');
  expect(await s.api(`/newsletters/${n.id}`)).toMatchObject({ description: 'Sent', words: {} });

  // A colleague's save is found while one types on: the three are kept.
  await s.api(`/newsletters/${n.id}`, { revision: 1, timezone: 'Asia/Tokyo' }, 'PATCH');
  const second = await slow(page, 'PATCH', /\/newsletters\/nwl_[^/]+$/);
  await save.click();
  await second.asked;
  await page.getByLabel('Headline').fill('Typed later still');
  second.go();
  await expect(state).toContainText('Somebody saved these settings');
  await expect(page.getByLabel('Headline')).toHaveValue('Typed later still');
  await expect(page.getByLabel('Timezone')).toHaveValue('Asia/Tokyo');
  await save.click();
  await expect(state).toContainText('Saved. Its pages show it now.');
  expect(await s.api(`/newsletters/${n.id}`)).toMatchObject({ description: 'Sent, and typed since', timezone: 'Asia/Tokyo', words: { en: { headline: 'Typed later still' } } });
});

test('a save of the settings whose answer is lost is one’s own, and not somebody else’s', async ({ page, request }) => {
  const s = await seed(request, 'Lost settings');
  const n = await s.newsletter();
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=settings`));
  const state = page.getByTestId('settings-state');
  // Written in another order than the database keeps, and with spaces that it takes away.
  await page.getByLabel('Description', { exact: true }).fill('The sea, daily. ');
  await page.getByText('The button and the bar of an issue').click();
  await page.getByLabel('Above the bar to share').fill('Pass it on ');
  await page.getByLabel('Headline').fill(' Read  the harbour');
  await page.getByLabel('Who may show it in a frame').selectOption('listed');
  await page.getByLabel('These sites, one on each line').fill('https://Example.com/');
  await losing(page, 'PATCH', /\/newsletters\/nwl_[^/]+$/);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(state).toContainText('Saved. Its pages show it now.');
  await expect(state).not.toContainText('Somebody');
  await expect(page.getByLabel('Description', { exact: true })).toHaveValue('The sea, daily.');
  expect(await s.api(`/newsletters/${n.id}`)).toMatchObject({ revision: 1, description: 'The sea, daily.', words: { en: { headline: 'Read the harbour', shareBar: 'Pass it on' } }, embedOrigins: ['https://example.com'] });
  // A space at the end is nothing to save.
  await page.getByLabel('Description', { exact: true }).fill('The sea, daily. ');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await expect(state).not.toContainText('Not saved yet');
});

test('a read that fails in the background takes no editor away', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Failed reads');
  const n = await s.newsletter();
  const { id } = await s.write(n.id);
  await s.api(`/issues/${id}/publish-web`, { revision: 0 });
  await signIn(page);
  for (const [open, label] of [[`&open=${id}&on=page`, 'Title of the page'], [`&open=${n.id}&on=settings`, 'Headline'], [`&open=${id}`, 'Preheader']] as const) {
    await page.goto(s.at(open));
    const field = page.getByLabel(label, { exact: true });
    await field.fill('Half a sentence');
    // Past the time for which an answer is fresh, the network goes and comes back, and the server does not answer yet.
    await page.waitForTimeout(5_500);
    let failed = 0;
    await page.route(/\/v1\/email-databases\/[^?]*\/(issues|newsletters)\/[^/?]+(\?|$)/, (route) => (route.request().method() === 'GET' ? ((failed += 1), route.fulfill({ status: 503, contentType: 'text/plain', body: 'no' })) : route.fallback()));
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await expect.poll(() => failed, { message: open }).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    await expect(field, open).toHaveValue('Half a sentence');
    await page.unroute(/\/v1\/email-databases\/[^?]*\/(issues|newsletters)\/[^/?]+(\?|$)/);
    if (label !== 'Preheader') {
      await page.getByRole('link', { name: 'Overview' }).or(page.getByRole('tab', { name: 'Overview' })).first().click();
      await dialog(page).getByRole('button', { name: 'Leave without saving' }).click();
    } else await saved(page);
  }
});

test('what is typed while a correction is being published stays, and is said not to be public', async ({ page, request }) => {
  const s = await seed(request, 'Slow correction');
  const n = await s.newsletter();
  const { id } = await s.write(n.id);
  await s.api(`/issues/${id}/publish-web`, { revision: 0 });
  await signIn(page);
  await page.goto(s.at(`&open=${id}&on=page`));
  const title = page.getByLabel('Title of the page');
  await title.fill('First');
  const held = await slow(page, 'PATCH', /\/web-page$/);
  await page.getByRole('button', { name: 'Correct the page' }).click();
  await held.asked;
  await title.fill('First, and second');
  held.go();
  await expect(page.getByTestId('correction-state')).toContainText('What you typed since is not public yet');
  await expect(title).toHaveValue('First, and second');
  expect((await s.api(`/issues/${id}/web-page`)).title).toBe('First');
  // Its answer is lost this time: it is public all the same, and the page closes.
  await losing(page, 'PATCH', /\/web-page$/);
  await page.getByRole('button', { name: 'Correct the page' }).click();
  await expect(page.getByTestId('web-page')).toContainText('Corrected');
  expect((await s.api(`/issues/${id}/web-page`)).title).toBe('First, and second');
});

test('a correction with a mistake says where it is, and leaving while one is published goes where one was going', async ({ page, request }) => {
  const s = await seed(request, 'Correction with a mistake');
  const n = await s.newsletter();
  const { id } = await s.write(n.id);
  await s.api(`/issues/${id}/publish-web`, { revision: 0 });
  await signIn(page);
  await page.goto(s.at(`&open=${id}&on=page`));
  const text = page.getByTestId('correction').getByRole('textbox', { name: 'Text', exact: true }).first();
  await text.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' {{#if first_name}}Hello');
  // Before it is pressed, by the preview.
  await expect(page.getByTestId('pages-preview').getByTestId('checks')).toContainText('means nothing here');
  await page.getByRole('button', { name: 'Correct the page' }).click();
  await expect(page.getByTestId('correction')).toContainText('Body: to correct');
  await page.getByRole('button', { name: 'Go to it' }).first().click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-block]') !== null)).toBe(true);

  await page.goto(s.at(`&open=${id}&on=page`));
  page.on('dialog', (asked) => void asked.accept());
  await page.getByLabel('Title of the page').fill('Tides of winter');
  const held = await slow(page, 'PATCH', /\/web-page$/);
  await page.getByRole('button', { name: 'Correct the page' }).click();
  await held.asked;
  await page.getByRole('tab', { name: 'People' }).click();
  await expect(dialog(page)).toContainText('is being corrected');
  held.go();
  await expect(page).toHaveURL(/tab=people/);
  await expect(dialog(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(new URL(page.url()).searchParams.get('open')).toBeNull();
  expect((await s.api(`/issues/${id}/web-page`)).title).toBe('Tides of winter');
});

test('public, its address and its publication: a lost answer and a colleague’s save are told truly, without a number', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Lost acts');
  const n = await s.newsletter();
  const { id, issue } = await s.write(n.id);
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  const card = page.getByTestId('web-page');
  const isPublic = card.getByRole('switch', { name: 'Public' });
  const ONE = /\/(issues|sendings)\/iss_[^/]+$/;
  // Done, though nobody answered.
  await losing(page, 'PATCH', ONE);
  await isPublic.click();
  await expect(card).toContainText('Private');
  await expect(card.getByRole('alert')).toHaveCount(0);
  await isPublic.click();
  await expect(card).not.toContainText('Private');
  await losing(page, 'PATCH', ONE);
  await card.getByRole('button', { name: 'Change the address' }).click();
  await dialog(page).getByLabel('Address of its page').fill('tides');
  await dialog(page).getByRole('button', { name: 'Use this address' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(card).toContainText(`/n/${n.slug}/tides`);
  expect(issue.slug).not.toBe('tides');

  // A colleague saved meanwhile, and nothing is typed here: what they wrote is on the page, and one presses again.
  const now = await s.read(id);
  await s.api(`/issues/${id}`, { revision: now.revision, name: 'Renamed by another' }, 'PATCH');
  await card.getByRole('button', { name: 'Publish it on the web' }).click();
  await dialog(page).getByRole('button', { name: 'Publish the page' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('Somebody saved');
  await expect(dialog(page).getByRole('alert')).not.toContainText(NO_REVISION);
  await expect(page.locator('input[value="Renamed by another"]')).toHaveCount(1);
  await losing(page, 'POST', /\/publish-web$/);
  await dialog(page).getByRole('button', { name: 'Publish the page' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(card).toContainText('Anybody can read it');

  // Something is typed while it is refused: the two are compared.
  const latest = await s.read(id);
  await s.api(`/issues/${id}`, { revision: latest.revision, name: 'Renamed again' }, 'PATCH');
  const held = await slow(page, 'PATCH', ONE);
  await isPublic.click();
  await held.asked;
  await page.getByLabel('Preheader', { exact: true }).fill('Typed meanwhile');
  held.go();
  await expect(page.getByTestId('conflict')).toBeVisible();
  await expect(page.getByLabel('Preheader', { exact: true })).toHaveValue('Typed meanwhile');
  await expect(page.locator('body')).not.toContainText(/revision \d/);

  // Of one that was sent, which nobody writes any more.
  const over = await s.write(n.id, { name: 'Over' });
  await s.people(n.listId, named('p', 1));
  await s.send(over.id);
  await s.state(over.id, 'sent');
  await page.goto(s.at(`&open=${over.id}`));
  await expect(card).toContainText('Anybody can read it');
  await s.api(`/issues/${over.id}/web-page`, { revision: (await s.read(over.id)).revision, title: 'Corrected by another' }, 'PATCH');
  await isPublic.click();
  await expect(card.getByRole('alert')).toContainText('Somebody saved');
  await expect(card.getByRole('alert')).not.toContainText(NO_REVISION);
  await expect(card).toContainText('Corrected on');
  await isPublic.click();
  await expect(card).toContainText('Private');
});

test('one of which nothing left is deleted whole by a Creator, and the words say what goes', async ({ request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Failed');
  const n = await s.newsletter();
  await s.people(n.listId, ['failed+1@test.inlet', 'failed+2@test.inlet']);
  // The test connection accepts before it gives up: as if its provider had refused each of them.
  const refusedAll = async (id: string) => {
    await s.send(id);
    await expect.poll(async () => (await s.api(id.startsWith('iss_') ? `/issues/${id}` : `/campaigns/${id}`)).state, { timeout: 30_000 }).toBe('sent');
    await expect.poll(async () => (await sql(`select count(*)::int as n from email_messages where sending_id = $1 and state = 'failed'`, [id])).rows[0].n, { timeout: 30_000 }).toBe(2);
    await sql('update email_messages set accepted_at = null where sending_id = $1', [id]);
    await sql('delete from email_recipients where sending_id = $1', [id]);
    await sql(`update email_sendings set state = 'failed' where id = $1`, [id]);
  };
  const failed = await s.write(n.id, { name: 'All failed' });
  await refusedAll(failed.id);
  const early = await s.write(n.id, { name: 'Failed early' });
  await sql(`update email_sendings set state = 'failed', finished_at = now() where id = $1`, [early.id]);
  const campaign = await s.api('/campaigns', { name: 'Campaign failed', content: { en: words('Offline') }, listId: n.listId });
  await refusedAll(campaign.id);
  const page = await as(browser, s, 'creator');
  for (const { id } of [failed, early, campaign]) {
    await page.goto(id.startsWith('iss_') ? s.at(`&open=${id}`) : `/email-databases/${s.databaseId}?tab=messages&panel=campaigns&open=${id}`);
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await expect(dialog(page)).toContainText('None of its messages left');
    await expect(dialog(page)).not.toContainText(/report is kept|out of the archive|stay in/);
    await dialog(page).getByRole('button', { name: /^Delete the / }).click();
    await expect(page.getByText('Deleted.', { exact: true })).toBeVisible();
    expect((await s.raw(id.startsWith('iss_') ? `/issues/${id}` : `/campaigns/${id}`)).status()).toBe(404);
  }
  // Once something may have left, its report is kept, and an Admin deletes that.
  const late = await s.write(n.id, { name: 'Late news' });
  await refusedAll(late.id);
  await sql(`update email_messages set delivered_at = now() where id = (select id from email_messages where sending_id = $1 limit 1)`, [late.id]);
  await page.goto(s.at(`&open=${late.id}`));
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await expect(dialog(page)).toContainText('Its report is kept');
  await page.context().close();
});

test('a correction is seen before it is public, in words of a page and not of a message', async ({ page, request }) => {
  const s = await seed(request, 'Seen');
  const n = await s.newsletter({ defaultLanguage: 'fr', languages: ['en'] });
  const { id } = await s.write(n.id, { name: 'Marées', content: { fr: words('Marées d’hiver'), en: words('Winter tides') } });
  await s.api(`/issues/${id}/publish-web`, { revision: 0 });
  await signIn(page);
  await page.goto(s.at(`&open=${id}&on=page`));
  const correction = page.getByTestId('correction');
  await expect(framed(page).getByRole('heading', { level: 1 })).toHaveText('Marées');
  await expect(framed(page).locator('body')).not.toContainText('Corrigé');
  await page.getByLabel('Title of the page').fill('Les marées');
  await expect(framed(page).getByRole('heading', { level: 1 })).toHaveText('Les marées');
  await expect(framed(page).locator('body')).toContainText('Corrigé');
  expect(await (await page.request.get(`/n/${n.slug}/marees`)).text()).not.toContain('Les marées');
  await correction.getByLabel('Language', { exact: true }).selectOption('en');
  await expect(correction.getByLabel('Title in English')).toHaveValue('Winter tides');
  await expect(framed(page).getByRole('heading', { level: 1 })).toHaveText('Winter tides');
  await expect(correction).not.toContainText(/inbox|plain text|every message|Preheader|receives/i);
  // The name of its list is in the default language of the newsletter.
  await page.goto(`/email-databases/${s.databaseId}?tab=people&panel=lists&open=${n.listId}`);
  await expect(page.getByLabel('Name, in French')).toBeDisabled();
});

test('the most newsletters there may be, the settings of a closed page and what a scheduled page shows are said to a person', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Said');
  const n = await s.newsletter({ pages: { subscribe: false } });
  await s.people(n.listId, named('p', 2));
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=share`));
  await page.getByRole('link', { name: 'Open the settings' }).click();
  await expect(page.getByTestId('newsletter-settings')).toContainText('Switch it on below');
  await page.goto(s.at(`&open=${n.id}&on=figures`));
  await expect(page.getByTestId('newsletter-figures')).toContainText('The last bar is today, still under way');
  const { id } = await s.write(n.id);
  await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', confirmRecipientCount: 2 }, 'PUT');
  await page.goto(s.at(`&open=${id}`));
  await page.getByRole('button', { name: 'On the web', exact: true }).click();
  await expect(page.getByText('As it will read on its page.')).toBeVisible();
  await page.getByLabel('Subject', { exact: true }).fill('Newer');
  await expect(page.getByText('Its page shows the scheduled version until you update that.')).toBeVisible();
  await saved(page);
  await expect(page.getByText('Its page shows the scheduled version until you update that.')).toBeVisible();
  for (let made = 1; made < 50; made += 1) await s.newsletter({ name: `Number ${made} ${Date.now()}` });
  await page.goto(s.at('&open=new-newsletter'));
  await page.getByLabel('Name', { exact: true }).fill('One too many');
  await page.getByRole('button', { name: 'Create the newsletter' }).click();
  const refused = page.getByRole('alert').filter({ hasText: '50 newsletters' });
  await expect(refused).toContainText('Whoever runs this Inlet server can allow more.');
  await expect(refused).not.toContainText('INLET_');
});

test('a list made private closes the subscribe page, and both places say so', async ({ page, request }) => {
  const s = await seed(request, 'Private');
  const n = await s.newsletter();
  await signIn(page);
  await page.goto(`/email-databases/${s.databaseId}?tab=people&panel=lists&open=${n.listId}`);
  const list = page.getByTestId('list-page');
  // What its newsletter gives it is not offered here, and it is deleted with it.
  await expect(list).toContainText('This is the list of the newsletter');
  await expect(list.getByLabel('Name, in English')).toBeDisabled();
  await expect(list.getByRole('button', { name: 'Delete' })).toHaveCount(0);
  await list.getByRole('switch', { name: 'Anyone can join' }).click();
  await expect(list).toContainText('Its subscribe page and its embed close');
  await list.getByRole('button', { name: 'Save the list' }).click();
  await expect(page.getByText('List saved.')).toBeVisible();
  expect((await page.request.get(`/n/${n.slug}`)).status()).toBe(404);
  for (const on of ['settings', 'share']) {
    await page.goto(s.at(`&open=${n.id}&on=${on}`));
    await expect(page.getByTestId('private-list')).toContainText('Its list is private');
  }
  await page.goto(s.at(`&open=${n.id}&on=settings`));
  await page.getByTestId('private-list').getByRole('link').click();
  await expect(list).toBeVisible();
});

test('a welcome message is written and switched on, and one that cannot be sent is refused with why', async ({ page, request }) => {
  const s = await seed(request, 'Welcome');
  const n = await s.newsletter();
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=settings`));
  await page.getByRole('link', { name: 'Write the welcome message' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome message', level: 2 })).toBeVisible();
  await expect(page.getByTestId('confirmation-page')).toContainText('It is off');
  await page.getByLabel('Subject', { exact: true }).fill('Welcome aboard');
  await saved(page);
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await dialog(page).getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await page.getByRole('button', { name: n.name, exact: true }).click();
  await page.getByRole('switch', { name: 'Welcome whoever joins' }).click();
  await page.getByRole('button', { name: 'Save the list' }).click();
  await expect(page.getByText('List saved.')).toBeVisible();
  expect(await s.api(`/lists/${n.listId}`)).toMatchObject({ welcomeOn: true });
  expect(await s.api(`/lists/${n.listId}/welcome`)).toMatchObject({ on: true, content: { en: { subject: 'Welcome aboard' } } });
});

// --- An issue on the web --------------------------------------------------------------------------------

test('an issue is published on the web alone, corrected twice, made private, and its team is told what the page shows', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'On the web');
  const n = await s.newsletter();
  await s.people(n.listId, named('p', 2));
  const { id } = await s.write(n.id);
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  const card = page.getByTestId('web-page');
  await expect(card).toContainText('Its page opens with the first message that leaves');
  // Its address, while nobody holds it.
  await card.getByRole('button', { name: 'Change the address' }).click();
  await dialog(page).getByLabel('Address of its page').fill('embed');
  await expect(dialog(page)).toContainText('This word is reserved');
  await dialog(page).getByLabel('Address of its page').fill('tides');
  await dialog(page).getByRole('button', { name: 'Use this address' }).click();
  await expect(card).toContainText(`/n/${n.slug}/tides`);
  // Seen by its team, and by nobody else.
  expect((await page.request.get(`/n/${n.slug}/tides`)).status()).toBe(200);
  expect((await request.storageState()).cookies.length).toBeGreaterThan(0);
  await expect(card.getByRole('link', { name: /See it as a preview/ })).toHaveAttribute('href', `/n/${n.slug}/tides`);

  await card.getByRole('button', { name: 'Publish it on the web' }).click();
  await expect(dialog(page)).toContainText('No message leaves');
  await expect(dialog(page)).toContainText('address cannot change any more');
  await dialog(page).getByRole('button', { name: 'Publish the page' }).click();
  await expect(card).toContainText('Anybody can read it');
  await expect(card.getByRole('button', { name: 'Change the address' })).toHaveCount(0);
  expect(await acts(page)).toEqual(['Send a test', 'Schedule', 'Send', 'More']);
  // Typing in the issue goes on, and does not touch the page.
  await page.getByLabel('Preheader', { exact: true }).fill('Typed after');
  await saved(page);
  await expect(card).toContainText('What you write here does not change its page');

  await card.getByRole('link', { name: 'Correct its page' }).click();
  await page.getByLabel('Title of the page').fill('Tides of winter');
  await page.getByRole('button', { name: 'Correct the page' }).click();
  await expect(page.getByTestId('web-page')).toContainText('Corrected');
  expect(await (await page.request.get(`/n/${n.slug}/tides`)).text()).toContain('Tides of winter');
  // The second correction begins with the first, and a colleague's is not written over.
  await page.getByTestId('web-page').getByRole('link', { name: 'Correct its page' }).click();
  await expect(page.getByLabel('Title of the page')).toHaveValue('Tides of winter');
  await page.getByLabel('Title of the page').fill('Mine');
  await s.api(`/issues/${id}/web-page`, { revision: (await s.read(id)).revision, title: 'Theirs' }, 'PATCH');
  await page.getByRole('button', { name: 'Correct the page' }).click();
  await expect(page.getByTestId('conflict')).toBeVisible();
  await page.getByRole('button', { name: 'Replace theirs with mine' }).click();
  await expect(page.getByTestId('web-page')).toBeVisible();
  expect(await (await page.request.get(`/n/${n.slug}/tides`)).text()).toContain('Mine');

  await card.getByRole('switch', { name: 'Public' }).click();
  await expect(card).toContainText('Private');
  await expect(card).toContainText('opens their own copy from the message');
  // Readers may hold its address all the same.
  await expect(card).toContainText('Readers may hold this address, so it stays as it is.');
  await expect(card.getByRole('button', { name: 'Change the address' })).toHaveCount(0);
  const outside = await (await page.context().browser()!.newContext({ baseURL: E2E.baseUrl })).newPage();
  expect((await outside.goto(`/n/${n.slug}/tides`))!.status()).toBe(404);
  await outside.context().close();

  // An issue in HTML has no layout there.
  const html = await s.write(n.id, { name: 'In HTML', content: { en: { format: 'html', subject: 'In HTML', preheader: '', html: '<table><tr><td>Hello</td></tr></table><p><a href="{{unsubscribe_url}}">Leave</a> {{postal_address}}</p>' } } });
  await page.goto(s.at(`&open=${html.id}`));
  await expect(card).toContainText('without the layout you gave it');
  // With its archive off, a public page is not open all the same.
  await s.api(`/newsletters/${n.id}`, { revision: n.revision, pages: { archive: false } }, 'PATCH');
  await page.goto(s.at(`&open=${id}`));
  await card.getByRole('switch', { name: 'Public' }).click();
  await expect(card).toContainText('archive is off');
});

test('every state of an issue offers its acts and no other, and words of a campaign are not said of it', async ({ page, request }) => {
  test.setTimeout(150_000);
  const s = await seed(request, 'States');
  const n = await s.newsletter({ timezone: 'Europe/Paris' });
  await s.people(n.listId, named('p', 10));
  const slow = { steps: [{ percent: 20, release: 'by_itself' }, { rest: true }], release: 'by_hand', everyMinutes: 240 };
  await signIn(page);
  const see = async (id: string, state: string, offered: string[]) => {
    await page.goto(s.at(`&open=${id}`));
    await expect(page.getByTestId('sending-state')).toContainText(state, { timeout: 20_000 });
    await expect.poll(() => acts(page), { message: state }).toEqual(offered);
    // But for the parameter of links and those that may be left out, which are campaigns.
    const said = (await page.locator('[data-testid=control-room], [data-testid=campaign-page]').innerText()).split('\n').filter((line) => /campaign/i.test(line) && !/utm_campaign|Whoever received an issue or a campaign/.test(line));
    expect(said, state).toEqual([]);
  };
  const draft = await s.write(n.id, { name: 'Draft' });
  await see(draft.id, 'Draft', ['Send a test', 'Schedule', 'Send', 'More']);
  await s.api(`/sendings/${draft.id}/schedule`, { local: '2031-03-04T09:00', confirmRecipientCount: 10 }, 'PUT');
  await see(draft.id, 'Scheduled', ['Send a test', 'Back to draft', 'Change the time', 'More']);
  const waves = await s.write(n.id, { name: 'Waves', plan: slow });
  await s.send(waves.id);
  await expect.poll(async () => (await s.read(waves.id)).waves[0]?.handedOverAt ?? null, { timeout: 30_000 }).not.toBeNull();
  await see(waves.id, 'Being sent', ['Pause', 'Release a wave', 'Hold the next wave', 'Stop', 'More']);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await see(waves.id, 'Paused', ['Resume', 'Stop', 'More']);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(dialog(page)).toContainText('8 people have not been written to, and will not be by this issue.');
  await dialog(page).getByRole('button', { name: 'Stop it for good' }).click();
  await see(waves.id, 'Stopped', ['Follow it up', 'More']);
  await expect(page.getByTestId('web-page')).toContainText('left through the test connection, which delivers to nobody');
  await page.getByRole('button', { name: 'Follow it up' }).click();
  await dialog(page).getByRole('button', { name: 'Make the draft' }).click();
  await expect(page.getByRole('heading', { name: 'Waves (follow-up)', level: 2 })).toBeVisible();
  await expect(page.getByTestId('web-page')).toContainText('has no page');
  await expect(page.getByTestId('audience-count')).toContainText('8 people');

  // A deletion of one that was sent: out of the archive, the report kept, and then that too with what follows it.
  await page.goto(s.at(`&open=${waves.id}`));
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(dialog(page)).toContainText('Its report is kept');
  await dialog(page).getByRole('button', { name: 'Take it out of the archive' }).click();
  await expect(page.getByTestId('newsletter-page')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Waves', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'See the deleted ones' }).click();
  await page.getByRole('link', { name: 'Waves', exact: true }).click();
  await expect(page.getByTestId('web-page')).toContainText('taken out of the archive');
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Delete its report' }).click();
  await expect(dialog(page)).toContainText('1 issue that follows it is deleted too');
  await dialog(page).getByRole('button', { name: 'Delete 2 issues' }).click();
  await expect(page.getByTestId('newsletter-page')).toBeVisible();
  expect((await s.raw(`/issues/${waves.id}`)).status()).toBe(404);
});

test('what is typed and not added yet stops the send by name; one that begins to leave keeps the words', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Not added');
  const n = await s.newsletter();
  await s.people(n.listId, named('p', 4), ['staff']);
  const { id } = await s.write(n.id);
  await signIn(page);
  await page.goto(s.at(`&open=${id}`));
  await expect(page.getByTestId('audience-count')).toContainText('4 people');
  await expect(page.getByTestId('audience-field')).toContainText(`The readers of ${n.name}`);
  await page.getByLabel('Leave out', { exact: true }).selectOption({ label: 'The addresses of a domain' });
  await page.getByLabel('Domain', { exact: true }).fill('example.com');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByTestId('unfinished')).toContainText('example.com: not left out yet');
  await page.getByRole('button', { name: 'Leave them out' }).click();
  await expect(page.getByTestId('audience-count')).toContainText('0 people', { timeout: 15_000 });
  await page.getByRole('button', { name: /^Do not leave out/ }).click();
  await saved(page);

  await page.route('**/issues/iss_*', async (route) => (route.request().method() === 'PATCH' ? route.abort() : route.continue()));
  await page.getByLabel('Preheader', { exact: true }).fill('Typed too late');
  await s.send(id);
  await page.unroute('**/issues/iss_*');
  await expect(page.getByTestId('began')).toContainText('It began to leave while you were writing', { timeout: 30_000 });
  await page.getByTestId('began').getByRole('button', { name: 'Keep mine as a copy' }).click();
  await expect(page.getByRole('heading', { name: 'Winter tides (copy)', level: 2 })).toBeVisible();
  await expect(page.getByLabel('Preheader', { exact: true })).toHaveValue('Typed too late');
});

test('what a role may not do is not offered, or says who can', async ({ request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Roles');
  const n = await s.newsletter();
  await s.people(n.listId, named('p', 2));
  const { id } = await s.write(n.id);
  const viewer = await as(browser, s, 'viewer');
  await viewer.goto(s.at());
  await expect(viewer.getByRole('link', { name: n.name })).toBeVisible();
  await expect(viewer.getByRole('link', { name: 'New newsletter' })).toHaveCount(0);
  await viewer.goto(s.at(`&open=${n.id}`));
  await expect(viewer.getByRole('link', { name: 'Winter tides' })).toBeVisible();
  await expect(viewer.getByRole('link', { name: 'Write an issue' })).toHaveCount(0);
  await viewer.goto(s.at(`&open=${n.id}&on=settings`));
  await expect(viewer.getByText('A Creator or Admin changes these settings.')).toBeVisible();
  await expect(viewer.getByLabel('Headline')).toBeDisabled();
  await expect(framed(viewer).getByRole('heading', { level: 1 })).toBeVisible();
  await viewer.goto(s.at(`&open=${id}`));
  await expect(viewer.getByTestId('web-page')).toBeVisible();
  await expect(viewer.getByRole('button', { name: /^(?:Send|Schedule|Publish|Change the address)/ })).toHaveCount(0);
  const creator = await as(browser, s, 'creator');
  await creator.goto(s.at(`&open=${n.id}&on=settings`));
  await expect(creator.getByText('Only an Admin deletes a newsletter.')).toBeVisible();
  await expect(creator.getByRole('button', { name: 'Delete the newsletter' })).toHaveCount(0);
  await viewer.context().close();
  await creator.context().close();
});

test('deleting a newsletter says what goes with it, and is refused while an issue waits', async ({ page, request }) => {
  const s = await seed(request, 'Deletion');
  const n = await s.newsletter();
  await s.people(n.listId, named('p', 3));
  const { id } = await s.write(n.id);
  await s.api(`/sendings/${id}/schedule`, { local: '2031-03-04T09:00', confirmRecipientCount: 3 }, 'PUT');
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=settings`));
  await page.getByRole('button', { name: 'Delete the newsletter' }).click();
  await expect(dialog(page)).toContainText('1 issue or campaign of it is scheduled or under way');
  await expect(dialog(page).getByRole('button', { name: 'Delete the newsletter' })).toBeDisabled();
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await s.api(`/sendings/${id}/schedule`, undefined, 'DELETE');
  await page.getByRole('button', { name: 'Delete the newsletter' }).click();
  for (const said of ['3 people', '1 issue', 'subscribe page', 'answer 404']) await expect(dialog(page)).toContainText(said);
  await dialog(page).getByRole('textbox').fill(n.name);
  await dialog(page).getByRole('button', { name: 'Delete the newsletter' }).click();
  await expect(page.getByText('No newsletter yet')).toBeVisible();
  expect((await page.request.get(`/n/${n.slug}`)).status()).toBe(404);
});

// --- The calendar and the figures --------------------------------------------------------------------------

test('the calendar shows two sendings to one list on one day, in the days of the email database, and speaks of lists', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Calendar');
  await s.api('', { timezone: 'Pacific/Auckland' }, 'PATCH');
  const n = await s.newsletter({ timezone: 'UTC' });
  const other = await s.newsletter({ name: `Other ${Date.now()}`, timezone: 'UTC' });
  await s.people(n.listId, named('p', 2));
  await s.people(other.listId, named('p', 2));
  const at = async (name: string, of: string, local: string) => {
    const { id } = await s.write(of, { name });
    await s.api(`/sendings/${id}/schedule`, { local, confirmRecipientCount: 2 }, 'PUT');
  };
  // 20:00 in London is the next morning in Auckland.
  await at('One', n.id, '2031-03-04T20:00');
  await at('Two', n.id, '2031-03-05T08:00');
  await at('Elsewhere', other.id, '2031-03-05T09:00');
  await signIn(page);
  await page.goto(s.at('&open=calendar&month=2031-03'));
  const calendar = page.getByTestId('calendar');
  await expect(calendar).toContainText('days of Auckland');
  const day = calendar.getByRole('cell', { name: /^5 March/ });
  await expect(day.getByRole('link')).toHaveCount(3);
  await expect(day).toContainText('2 to the same list');
  const of = (name: string) => calendar.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
  await expect(of('One')).toContainText('09:00');
  // Said once a day, by the notice.
  await expect(day).not.toContainText('Same readers');
  await expect(of('Elsewhere')).not.toContainText('Same readers');
  await expect(calendar).toContainText('Two lists may hold the same person');
  await page.getByRole('button', { name: 'Next month' }).click();
  await expect(calendar).toContainText('April 2031');
  await expect(calendar).toContainText('Nothing is scheduled');
  await expect(page.getByRole('button', { name: 'Next month' })).toBeFocused();
  await page.getByRole('button', { name: 'Previous month' }).click();
  await day.getByRole('link', { name: 'One', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'One', level: 2 })).toBeVisible();
  // On a phone, the days that hold something.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(s.at('&open=calendar&month=2031-03'));
  await expect(calendar.getByRole('listitem').filter({ has: page.getByRole('heading', { name: /5 March/ }) }).getByRole('link', { name: 'One', exact: true })).toBeVisible();
  await expect(calendar.getByRole('table')).toBeHidden();
  await noSideways(page, 'calendar');
});

/** Figures of a year for a newsletter of 100,000 readers, written as the tables hold them. */
async function busy(s: Seeded, n: Json, issueId: string) {
  await sql(`insert into email_list_daily (list_id, day, subscribed, unsubscribed, removed) select $1, current_date - d, 180 + (d * 37) % 160, 40 + (d * 13) % 50, d % 3 from generate_series(0, 364) d on conflict do nothing`, [n.listId]);
  for (const [placement, language, referrer, issue, views, presses, signUps, confirmed] of [
    ['subscribe_page', 'en', 'news.ycombinator.com', '', 4120, 0, 612, 431], ['subscribe_page', 'fr', 'lemonde.fr', '', 1830, 0, 240, 171], ['embed', 'en', 'harbour.example', '', 9200, 0, 410, 322],
    ['reader', 'en', 'x', issueId, 18200, 0, 0, 0], ['middle_card', 'en', '', issueId, 0, 540, 201, 148], ['end_card', 'en', '', issueId, 0, 911, 430, 360], ['subscribe_button', 'en', '', issueId, 0, 122, 31, 20], ['form', 'en', '', '', 0, 0, 52, 33],
  ] as const) {
    await sql(`insert into email_page_counters (newsletter_id, issue_id, language, placement, referrer, day, views, presses, sign_ups, confirmed) select $1, $2, $3, $4, $5, current_date - d, $6::int / 30, $7::int / 30, $8::int / 30, $9::int / 30 from generate_series(0, 29) d`, [n.id, issue, language, placement, referrer, views, presses, signUps, confirmed]);
  }
  for (const [channel, shares] of [['copy', 3], ['linkedin', 2]] as const) await sql(`insert into email_page_counters (newsletter_id, issue_id, language, placement, referrer, day, shares) values ($1, $2, 'en', $3, '', current_date, $4)`, [n.id, issueId, `share_${channel}`, shares]);
}

test('the figures say what they count, and what nobody counts is no zero', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'Figures');
  const n = await s.newsletter();
  await signIn(page);
  await page.goto(s.at(`&open=${n.id}&on=figures`));
  const figures = page.getByTestId('newsletter-figures');
  await expect(figures).toContainText('Nobody has opened a page yet');
  await s.people(n.listId, named('p', 2));
  await s.api('', { tracking: { clicks: 'off', opens: 'off' } }, 'PATCH');
  const { id } = await s.write(n.id, { content: { en: words('Winter tides', LONG) } });
  await s.send(id);
  await s.state(id, 'sent');
  await busy(s, n, id);
  await page.reload();
  await expect(figures).toContainText('Views, and not people');
  const row = figures.getByTestId('by-issue').getByRole('row', { name: /Winter tides/ });
  await expect(row).toContainText('Not counted');
  await expect(figures.getByTestId('by-placement')).toContainText('A form on another site');
  // Views of a form elsewhere are nobody's to count here.
  await expect(figures.getByTestId('by-placement').getByRole('row', { name: /A form on another site/ })).toContainText('Not counted');
  await expect(figures.getByTestId('by-source')).toContainText('news.ycombinator.com');
  await page.getByLabel('Days', { exact: true }).selectOption('365');
  await expect(page).toHaveURL(/days=365/);
  await figures.getByText('Every day in figures').click();
  await expect(figures.getByRole('table', { name: /Readers gained and lost/ }).getByRole('row')).toHaveCount(366);
});

test('with the keyboard alone: a newsletter is made, set and shared, and the focus keeps its place', async ({ page, request }) => {
  const s = await seed(request, 'Keyboard');
  await signIn(page);
  await page.goto(s.at('&open=new-newsletter'));
  await page.getByLabel('Name', { exact: true }).focus();
  await page.keyboard.type(`Quay ${Date.now()}`);
  await expect(page.getByLabel('Address of its pages')).toHaveValue(/^quay-/);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('newsletter-page')).toBeVisible();
  await expect(page.locator('main h2').first()).toBeFocused();
  await page.getByRole('link', { name: 'Settings', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Settings', level: 2 })).toBeFocused();
  await page.getByLabel('Add a language').selectOption('de');
  await page.getByRole('button', { name: 'Remove German' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Add a language')).toBeFocused();
  await page.getByRole('button', { name: 'Delete the newsletter' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Delete the newsletter' })).toBeFocused();
});

test('an empty email database offers a subscribe page to share', async ({ page, request }) => {
  const s = await seed(request, 'Empty');
  await signIn(page);
  const people = `/email-databases/${s.databaseId}?tab=people&panel=contacts`;
  await page.goto(people);
  await page.getByRole('link', { name: 'Share a subscribe page' }).click();
  await expect(page.getByRole('heading', { name: 'New newsletter', level: 2 })).toBeVisible();
  const n = await s.newsletter();
  await page.goto(people);
  await page.getByRole('link', { name: 'Share a subscribe page' }).click();
  await expect(page.getByTestId('share')).toContainText(`/n/${n.slug}`);
});

// --- Pictures ----------------------------------------------------------------------------------------------

test('every screen of newsletters, in both themes, at 1440, 390 and 1920 pixels', async ({ page, request }) => {
  test.setTimeout(420_000);
  const s = await seed(request, 'Screens');
  const long = 'Harbour Notes: everything that moved on the water, under it and along the quays of the whole western coast this week';
  const n = await s.newsletter({ name: long, slug: `harbour-notes-${Date.now()}`, languages: ['fr', 'ar'], timezone: 'Asia/Tokyo', words: { ar: { headline: 'أخبار الميناء كل أسبوع', middleCard: { title: 'هل أعجبك ما تقرأ؟' } } } });
  const small = await s.newsletter({ name: 'Crew only', pages: { archive: false, subscribe: false } });
  await s.people(n.listId, named('p', 40));
  const content = { en: words('Winter tides', LONG), fr: words('Marées d’hiver', LONG), ar: words('مد الشتاء', 'ارتفع المد اليوم.') };
  const sent = await s.write(n.id, { content });
  await s.send(sent.id);
  await s.state(sent.id, 'sent');
  await busy(s, n, sent.id);
  await sql(`insert into email_counters (email_database_id, sending_kind, sending_id, step, wave, variant, day, stream, on_test_connection, dimension, value, recipients, attempted, accepted, delivered, bounced_hard, clicks, unsubscribed) values ($1, 'issue', $2, '', 1, '', current_date, 'marketing', false, 'total', '', 100000, 100000, 99800, 98702, 210, 14210, 130) on conflict do nothing`, [s.databaseId, sent.id]);
  await sql(`update email_sendings set audience_size = 100000, released_place = 100000, staged_place = 100000 where id = $1`, [sent.id]);
  await sql(`update email_waves set people = 100000, to_place = 100000 where sending_id = $1`, [sent.id]);
  const draft = await s.write(n.id, { name: 'Spring, and what the harbour master said about the new pontoons, the ferry and the lights at the end of the pier', content });
  const scheduled = await s.write(n.id, { name: 'Summer tides' });
  await s.api(`/sendings/${scheduled.id}/schedule`, { local: '2031-03-04T09:00', confirmRecipientCount: 40 }, 'PUT');
  const campaign = await s.api('/campaigns', { name: 'Offline mode is here, for every boat and every crew', content: { en: words('Offline') }, listId: n.listId });
  await s.api(`/sendings/${campaign.id}/schedule`, { local: '2031-03-04T15:00', timezone: 'Asia/Tokyo', confirmRecipientCount: 40 }, 'PUT');
  const html = await s.write(small.id, { name: 'In HTML', public: false, content: { en: { format: 'html', subject: 'In HTML', preheader: '', html: '<p>Hi <a href="{{unsubscribe_url}}">Leave</a> {{postal_address}}</p>' } } });
  await signIn(page);
  await page.goto(s.at());
  const view = (name: string) => async () => {
    await page.getByTestId('pages-preview').getByRole('button', { name, exact: true }).click();
    await expect(page.getByTestId('pages-preview')).toHaveAttribute('aria-busy', 'false');
  };
  const press = (name: string | RegExp) => async () => {
    await page.getByRole('button', { name }).first().click();
    await expect(dialog(page).locator('[aria-busy="true"]')).toHaveCount(0);
  };
  const screens: [string, string, (() => Promise<void>)?, 'dialog'?][] = [
    ['list', ''], ['new', '&open=new-newsletter'], ['newsletter', `&open=${n.id}`], ['newsletter-empty', `&open=${small.id}&archived=true`], ['settings', `&open=${n.id}&on=settings`],
    ['settings-reader', `&open=${n.id}&on=settings`, view('An issue')], ['settings-embed', `&open=${n.id}&on=settings`, view('Embed')], ['settings-message', `&open=${n.id}&on=settings`, view('Message')],
    ['settings-arabic', `&open=${n.id}&on=settings`, async () => { await page.getByLabel('Words in').selectOption('ar'); await expect(framed(page).locator('html')).toHaveAttribute('dir', 'rtl'); }],
    ['share', `&open=${n.id}&on=share`], ['share-closed', `&open=${small.id}&on=share`], ['figures', `&open=${n.id}&on=figures&days=90`], ['new-issue', `&open=new-issue&newsletter=${n.id}`], ['issue', `&open=${draft.id}`],
    ['issue-scheduled', `&open=${scheduled.id}`], ['issue-sent', `&open=${sent.id}`], ['issue-html', `&open=${html.id}`], ['correction', `&open=${sent.id}&on=page`], ['calendar', '&open=calendar&month=2031-03'], ['calendar-now', '&open=calendar'],
    ['delete', `&open=${small.id}&on=settings`, press('Delete the newsletter'), 'dialog'], ['schedule', `&open=${draft.id}`, press('Schedule'), 'dialog'], ['address', `&open=${draft.id}`, press('Change the address'), 'dialog'], ['publish', `&open=${draft.id}`, press('Publish it on the web'), 'dialog'],
  ];
  for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [1920, 'light']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const [name, open, then, over] of screens) {
      await page.goto(s.at(open));
      await expect(page.locator('main .animate-pulse')).toHaveCount(0);
      await then?.();
      await noSideways(page, `${name} at ${width}`);
      const unnamed = await page.evaluate(() =>
        [...document.querySelectorAll('main :is(input:not([type=file]), select, textarea, button, iframe), [role=dialog] :is(input, select, textarea, button)')]
          .filter((one) => !(one as HTMLInputElement).labels?.length && !one.getAttribute('aria-label') && !one.getAttribute('aria-labelledby') && !one.getAttribute('title') && !one.textContent?.trim() && !one.hasAttribute('aria-hidden'))
          .map((one) => one.outerHTML.slice(0, 200)),
      );
      expect(unnamed, name).toEqual([]);
      const frame = page.getByTestId('pages-preview').locator('iframe');
      if (!over && (await frame.count())) {
        await expect(page.getByTestId('pages-preview')).toHaveAttribute('aria-busy', 'false');
        // A picture of the whole page leaves such a frame white: another one of what is in sight.
        await expect(frame.contentFrame().locator('main, table').first()).toBeVisible();
        await frame.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}-frame.png`), animations: 'disabled' });
      }
      await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}.png`), fullPage: !over, animations: 'disabled' });
    }
  }
});
