import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { asKey, memberPage, person, seed, signIn, unreadable, type Seeded } from './support-helpers';
import { E2E } from '../env';

/**
 * The inbox of a support database (Customer Support 8.1, SU-080 to SU-089, SU-110 to SU-112), against the real server:
 * people write through the client routes, and members answer in a browser.
 */
const inbox = (s: Seeded, more = '') => `/support-databases/${s.databaseId}?tab=inbox${more}`;
const listOf = (page: Page) => page.getByRole('list', { name: 'Conversations' });
const rowOf = (page: Page, text: string) => listOf(page).getByRole('listitem').filter({ hasText: text });
const timeline = (page: Page) => page.getByRole('region', { name: 'Timeline' });
const box = (page: Page) => page.getByTestId('reply-box');
const reply = (page: Page) => box(page).getByRole('textbox', { name: /^Reply to/ });
const note = (page: Page) => box(page).getByRole('textbox', { name: 'Note for the team' });
const send = (page: Page) => box(page).getByRole('button', { name: 'Send', exact: true });
const more = async (page: Page, item: string | RegExp) => {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: item }).click();
};
const viewed = async (page: Page, s: Seeded, id: string) => (await (await page.request.get(`${s.base}/conversations/${id}`)).json()) as { state: string; assignee: { name: string } | null; tags: { name: string }[]; entries: { kind: string; markdown: string | null }[]; draft: { kind: string; markdown: string } | null };
const repliesIn = async (page: Page, s: Seeded, id: string) => (await viewed(page, s, id)).entries.filter(({ kind }) => kind === 'reply').length;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');

test('from a first message to Solved: taken, noted, answered, snoozed, answered again', async ({ page, request, browser }) => {
  const s = await seed(request, 'journey');
  await signIn(page);
  await page.goto(inbox(s));
  await expect(page.getByRole('link', { name: 'Connect an application' })).toBeVisible();

  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz', context: { platform: 'ios', os: { name: 'iOS', version: '19.2' }, app: { version: '1.5.0' }, locale: 'es-ES' }, attributes: { plan: 'pro' } });
  const { id } = await ana.open('It closes when I press Pay.');
  // Within five seconds, by itself.
  await expect(rowOf(page, 'It closes when I press Pay.')).toBeVisible({ timeout: 5_500 });
  await expect(rowOf(page, 'Ana Ruiz')).toContainText('New');
  await expect(rowOf(page, 'Ana Ruiz')).toContainText('Unread');
  await rowOf(page, 'Ana Ruiz').getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`conversation=${id}`));

  // Who receives it and how, before anything is written.
  await expect(box(page)).toContainText('To Ana Ruiz, in the app. They will see this when they next open the app.');
  const about = page.getByRole('complementary', { name: 'About the person' });
  await expect(about).toContainText(/User ID user_ana verified/);
  await expect(about).toContainText('1.5.0');
  await expect(about).toContainText('iOS 19.2');
  await expect(about).toContainText('Spanish');
  await expect(about).toContainText('pro');

  await page.keyboard.press('a');
  await expect(page.getByLabel('Assigned to')).not.toHaveValue('');
  await expect(timeline(page)).toContainText('You took it');

  await page.keyboard.press('n');
  await expect(note(page)).toBeFocused();
  await expect(box(page)).toContainText('For the team only. Ana Ruiz never sees it.');
  await expect(box(page).getByRole('button', { name: /^Send/ })).toHaveCount(0);
  await note(page).fill('The payment sheet is dismissed twice.');
  await box(page).getByRole('button', { name: 'Note', exact: true }).click();
  await expect(timeline(page).locator('[data-kind="note"]')).toContainText('Note for the team');

  await page.keyboard.press('r');
  await reply(page).fill('Sorry about that. We found the fault and are fixing it now.');
  await send(page).click();
  await expect(timeline(page).locator('[data-kind="reply"]')).toContainText('You replied as Support');
  // At once, and not at the next turn.
  await expect(page.getByRole('region', { name: 'Conversation', exact: true }).getByText('Waiting for the person', { exact: true })).toBeVisible({ timeout: 1_500 });
  await page.getByRole('button', { name: 'Snooze' }).click();
  await page.getByRole('menuitem', { name: 'Until they write' }).click();
  await expect(page.getByText('Snoozed until Ana Ruiz writes.')).toBeVisible();
  await expect(timeline(page).locator('[data-kind="reply"]')).toContainText('Sent', { timeout: 20_000 });
  const theirs = await ana.read(id);
  expect(theirs.entries.map(({ text }) => text)).toEqual(['It closes when I press Pay.', 'Sorry about that. We found the fault and are fixing it now.']);

  await ana.say(id, 'Is it fixed?');
  await expect(timeline(page)).toContainText('Is it fixed?', { timeout: 5_500 });
  await expect(page.getByText('Snoozed until Ana Ruiz writes.')).toHaveCount(0);
  // Where it came below what is shown, it is read first.
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await reply(page).fill('The fix is out, in 1.5.1.');
  await box(page).getByRole('button', { name: 'Send and solve' }).click();
  await expect(page.getByRole('region', { name: 'Conversation', exact: true }).getByText('Solved', { exact: true })).toBeVisible();
  await expect(page.getByText('Nothing waits for you.')).toBeVisible();
  await page.getByLabel('View').selectOption('solved');
  await expect(rowOf(page, 'It closes when I press Pay.')).toBeVisible();
  await ana.close();
});

test('what arrives moves neither what is read nor what is typed, and is said', async ({ page, request, browser }) => {
  const s = await seed(request, 'still');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Message 0');
  for (let i = 1; i <= 30; i++) await ana.say(id, `Message ${i}\nwith a second line`);
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page)).toContainText('Message 30');
  await reply(page).fill('Half a sentence');
  await reply(page).evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(5, 6));
  await timeline(page).evaluate((region) => (region.scrollTop = 400));
  const middle = timeline(page).getByText('Message 12');
  const before = await middle.boundingBox();
  await ana.say(id, 'Are you there?');
  await request.post(`${s.base}/conversations/${id}/notes`, { data: { markdown: 'A colleague was here.' } });
  await request.patch(`${s.base}/conversations/${id}`, { data: { tags: { add: ['Billing', 'A rather long tag that takes room', 'Another long tag that takes room', 'Urgent refunds'] } } });
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: 'New message from Ana Ruiz: Are you there?' })).toBeAttached({ timeout: 5_500 });
  await expect(page.getByRole('list', { name: 'Tags' })).toContainText('Billing', { timeout: 5_500 });
  expect(Math.abs((await middle.boundingBox())!.y - before!.y)).toBeLessThan(2);
  await expect(reply(page)).toBeFocused();
  await expect(reply(page)).toHaveValue('Half a sentence');
  expect(await reply(page).evaluate((area: HTMLTextAreaElement) => [area.selectionStart, area.selectionEnd])).toEqual([5, 6]);

  await page.getByRole('button', { name: /new message below/ }).click();
  await expect(timeline(page).getByText('Are you there?')).toBeInViewport();
  await expect(page.getByRole('button', { name: /new message below/ })).toHaveCount(0);
  await ana.close();
});

test('opened again, it begins at what is new, and what is below the fold is not taken for read', async ({ page, request, browser }) => {
  const s = await seed(request, 'again');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Old 0');
  for (let i = 1; i <= 8; i++) await ana.say(id, `Old ${i}`);
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  await ben.open('Another one');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page).getByText('Old 8')).toBeInViewport();
  await page.keyboard.press('j');
  await expect(page.getByRole('heading', { name: 'Another one' })).toBeVisible();
  for (let i = 1; i <= 12; i++) await ana.say(id, `New ${i}`);
  await page.keyboard.press('k');
  await expect(timeline(page).getByText('New 1', { exact: true })).toBeInViewport();
  await expect(timeline(page)).toContainText('New since you last looked');
  await expect(page.getByRole('button', { name: /new messages below/ })).toBeVisible();
  // A reply that has not seen the last of them is not sent.
  await reply(page).fill('An early answer');
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('Your text is kept');
  expect(await repliesIn(page, s, id)).toBe(0);
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await expect(page.getByRole('button', { name: /new messages? below/ })).toHaveCount(0);
  await expect(rowOf(page, 'Old 0')).not.toContainText('Unread');
  await ana.close();
  await ben.close();
});

test('a reply is sent once and can be taken back for ten seconds, with its image', async ({ page, request, browser }) => {
  const s = await seed(request, 'undo');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Where is my invoice?');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await reply(page).fill('Here it is.');
  await box(page).locator('input[type="file"]').setInputFiles({ name: 'invoice.png', mimeType: 'image/png', buffer: PNG });
  await expect(box(page).getByRole('button', { name: 'Remove invoice.png' })).toBeVisible();
  await send(page).dblclick();
  await expect(page.getByText(/Taking it back is possible for \d+ seconds/)).toBeVisible();
  await expect(reply(page)).toHaveValue('');
  expect(await repliesIn(page, s, id)).toBe(1);
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(reply(page)).toHaveValue('Here it is.');
  await expect(reply(page)).toBeFocused();
  await expect(box(page).getByRole('button', { name: 'Remove invoice.png' })).toBeVisible();
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(0);
  expect((await viewed(page, s, id)).state).toBe('new');

  // Twice by the keyboard too. Then it leaves, and nothing takes it back.
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Take it back' })).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(async () => (await ana.read(id)).entries.at(-1)).toMatchObject({ kind: 'reply', text: 'Here it is.', author: 'Support', attachments: [{ name: 'invoice.png' }] });
  expect(await repliesIn(page, s, id)).toBe(1);
  // The image is shown through the route that asks who is asking.
  const image = timeline(page).getByRole('button', { name: 'Open the image invoice.png' }).locator('img');
  await expect(image).toHaveAttribute('src', new RegExp(`^${s.base}/attachments/sat_`));
  expect(await image.evaluate((element: HTMLImageElement) => element.decode().then(() => element.naturalWidth))).toBe(10);
  await ana.close();
});

test('taken back from the next conversation, it leads back to the one it was for', async ({ page, request, browser }) => {
  const s = await seed(request, 'undo-next');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  const first = await ana.open('First question');
  await ben.open('Second question');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${first.id}`));
  await reply(page).fill('An answer to Ana.');
  await box(page).getByRole('button', { name: 'Send and solve' }).click();
  await expect(timeline(page)).toBeFocused();
  await page.keyboard.press('j');
  await expect(page.getByRole('heading', { name: 'Second question' })).toBeVisible();
  await expect(reply(page)).toHaveValue('');
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(page.getByRole('heading', { name: 'First question' })).toBeVisible();
  await expect(reply(page)).toHaveValue('An answer to Ana.');
  await ana.close();
  await ben.close();
});

test('a conversation the team opens is left when its first reply is taken back', async ({ page, request }) => {
  const s = await seed(request, 'opening');
  await signIn(page);
  await page.goto(inbox(s));
  await page.getByRole('button', { name: 'Write to somebody' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('User ID').fill('user_cleo');
  await dialog.getByLabel('Subject').fill('Your export');
  await dialog.getByLabel('Message').fill('Your export is ready.');
  await dialog.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('heading', { name: 'Your export' })).toBeVisible();
  const id = new URL(page.url()).searchParams.get('conversation')!;
  await page.getByRole('button', { name: 'Take it back' }).click();
  // The conversation is gone, and what was written is not.
  await expect(dialog.getByLabel('Message')).toHaveValue('Your export is ready.');
  await expect(dialog.getByLabel('User ID')).toHaveValue('user_cleo');
  expect(new URL(page.url()).searchParams.has('conversation')).toBe(false);
  expect((await request.get(`${s.base}/conversations/${id}`)).status()).toBe(404);
});

test('two members see each other, and the second to send reads the new entry above their kept text', async ({ page, request, browser }) => {
  const s = await seed(request, 'two');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Can I change my plan?');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  const other = await memberPage(browser, request, s, 'creator', 'Léa Martin');
  await other.goto(inbox(s, `&conversation=${id}`));
  await expect(page.getByTestId('presence')).toHaveText('Léa Martin is here', { timeout: 5_500 });
  await expect(reply(other)).toBeVisible();
  await reply(other).pressSequentially('Yes, in');
  await expect(page.getByTestId('presence')).toHaveText('Léa Martin is writing', { timeout: 5_500 });
  await expect(rowOf(page, 'Can I change my plan?')).toContainText('Léa Martin is writing', { timeout: 5_500 });

  // Her page does not hear of the first reply: it is the send that tells her.
  await other.route(`**/conversations/${id}?*`, (route) => route.abort());
  await reply(page).fill('Yes, in Settings.');
  await send(page).click();
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(1);
  // It hears again once her own reply is on its way, and not before.
  await other.route(`**/conversations/${id}/replies`, async (route) => {
    await other.unroute(`**/conversations/${id}?*`);
    await route.continue();
  });
  await send(other).click();
  await expect(box(other).getByRole('alert')).toContainText('Your text is kept');
  await expect(reply(other)).toHaveValue('Yes, in');
  await expect(timeline(other)).toContainText('Yes, in Settings.');
  expect(await repliesIn(page, s, id)).toBe(1);
  // Read by now, so the same press sends it.
  await send(other).click();
  await expect(timeline(other).locator('[data-kind="reply"]')).toHaveCount(2);
  await other.context().close();
  // SU-084: forgotten when they leave.
  await expect(page.getByTestId('presence')).toHaveCount(0, { timeout: 20_000 });
  await ana.close();
});

test('however much was written since, all of it is there before one can send', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'much');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Entry 0');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page)).toContainText('Entry 0');
  await reply(page).fill('My answer');
  await page.route(`**/conversations/${id}?*`, (route) => route.abort());
  // More than a page of the timeline, and than the fifty a refusal holds.
  for (let i = 1; i <= 230; i++) await ana.say(id, `Entry ${i}`);
  await page.unroute(`**/conversations/${id}?*`);
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('230 entries were written');
  await expect(timeline(page).locator('[data-kind="message"]')).toHaveCount(231);
  // From the first that was not read. On a slow machine the first three are on screen, and so read, for a moment before the rest is there: it goes on from the fourth then.
  const firstInView = () =>
    timeline(page).evaluate((region) => [...region.querySelectorAll('[data-kind="message"]')].findIndex((row) => row.getBoundingClientRect().bottom > region.getBoundingClientRect().top + 24));
  await expect.poll(firstInView).toBeLessThanOrEqual(4);
  // Not read to the end yet: it is refused again.
  await send(page).click();
  await expect(box(page).getByRole('alert')).toBeVisible();
  expect(await repliesIn(page, s, id)).toBe(0);
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await expect(page.getByRole('button', { name: /new messages below/ })).toHaveCount(0);
  await send(page).click();
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(1);
  await ana.close();
});

test('a scroll is not undone by what is drawn before the browser tells of it', async ({ page, request, browser }) => {
  const s = await seed(request, 'scroll');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Entry 0');
  for (let i = 1; i <= 40; i++) await ana.say(id, `Entry ${i}`);
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page).locator('[data-kind="message"]')).toHaveCount(41);
  await timeline(page).evaluate((region) => (region.scrollTop = 0));
  await expect(timeline(page).getByText('Entry 0', { exact: true })).toBeInViewport();
  // To the end, and in the same breath a key that draws the conversation again.
  await timeline(page).evaluate((region) => {
    region.scrollTop = region.scrollHeight;
    region.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true }));
  });
  await expect(page.getByRole('menuitem', { name: 'Until they write' })).toBeVisible();
  // Behind an open menu nothing has a role.
  await expect(page.locator('[aria-label="Timeline"]').getByText('Entry 40', { exact: true })).toBeInViewport();
  await ana.close();
});

test('more than a page came since the last look: none of it is taken for read before it was shown', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'gap');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Entry 0');
  const readTo = async () => ((await (await page.request.get(`${s.base}/conversations/${id}`)).json()) as { readTo: number | null }).readTo;
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect.poll(readTo).toBe(1);
  await page.route(`**/conversations/${id}?*`, (route) => route.abort());
  for (let i = 1; i <= 230; i++) await ana.say(id, `Entry ${i}`);
  await page.unroute(`**/conversations/${id}?*`);
  // While it is open.
  await expect(timeline(page).locator('[data-kind="message"]')).toHaveCount(231, { timeout: 15_000 });
  await expect(timeline(page).getByText('Entry 1', { exact: true })).toBeInViewport();
  await page.waitForTimeout(1_000);
  expect(await readTo()).toBeLessThan(30);

  // And opened again after a while.
  const lea = await memberPage(browser, request, s, 'creator', 'Léa Martin');
  await lea.request.post(`${s.base}/conversations/${id}/read`, { data: { position: 3 } });
  await lea.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(lea).locator('[data-kind="message"]')).toHaveCount(231, { timeout: 15_000 });
  await expect(timeline(lea).getByText('Entry 3', { exact: true })).toBeInViewport();
  await lea.waitForTimeout(1_000);
  expect(((await (await lea.request.get(`${s.base}/conversations/${id}`)).json()) as { readTo: number }).readTo).toBeLessThan(33);
  await lea.context().close();
  await ana.close();
});

test('what came between is asked for again when a request for it fails, and can then be read to the end', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'gap-again');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Entry 0');
  const readTo = async () => ((await (await page.request.get(`${s.base}/conversations/${id}`)).json()) as { readTo: number | null }).readTo;
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect.poll(readTo).toBe(1);
  await page.route(`**/conversations/${id}?*`, (route) => route.abort());
  for (let i = 1; i <= 230; i++) await ana.say(id, `Entry ${i}`);
  await page.unroute(`**/conversations/${id}?*`);
  let failed = 0;
  await page.route(`**/conversations/${id}?before=*`, (route) => ((failed += 1) === 1 ? route.abort() : route.continue()));
  await expect(timeline(page).locator('[data-kind="message"]')).toHaveCount(231, { timeout: 20_000 });
  expect(failed).toBeGreaterThan(1);
  await expect(timeline(page).getByText('Entry 1', { exact: true })).toBeInViewport();
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await expect.poll(readTo).toBe(231);
  await expect(page.getByRole('button', { name: /new messages below/ })).toHaveCount(0);
  await ana.close();
});

test('a refusal that comes late does not take the reader back over what they have read meanwhile', async ({ page, request, browser }) => {
  const s = await seed(request, 'late-refusal');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Entry 0');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page)).toContainText('Entry 0');
  await reply(page).fill('My answer');
  await page.route(`**/conversations/${id}?*`, (route) => route.abort());
  for (let i = 1; i <= 20; i++) await ana.say(id, `Entry ${i}`);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/replies', async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await send(page).click();
  await page.unroute(`**/conversations/${id}?*`);
  await expect(timeline(page).locator('[data-kind="message"]')).toHaveCount(21);
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await expect(page.getByRole('button', { name: /new messages below/ })).toHaveCount(0);
  release();
  await expect(box(page).getByRole('alert')).toContainText('20 entries were written');
  await expect(timeline(page).getByText('Entry 20', { exact: true })).toBeInViewport();
  await page.waitForTimeout(500);
  await expect(timeline(page).getByText('Entry 20', { exact: true })).toBeInViewport();
  await ana.close();
});

test('in a conversation that was deleted meanwhile, the box says so', async ({ page, request, browser }) => {
  const s = await seed(request, 'gone');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id, number } = await ana.open('A question');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await reply(page).fill('Half an answer');
  expect((await request.delete(`${s.base}/conversations/${id}`, { data: { confirm: String(number) } })).status()).toBe(204);
  await expect(box(page)).toContainText('This conversation was deleted, and nothing can be sent in it.', { timeout: 6_000 });
  await reply(page).pressSequentially(', and more');
  await page.waitForTimeout(1_500);
  await expect(box(page)).not.toContainText('could not be reached');
  await expect(send(page)).toBeDisabled();
  await expect(reply(page)).toHaveValue('Half an answer, and more');
  await ana.close();
});

test('of two colleagues with one name, the one who was chosen is told', async ({ page, request, browser }) => {
  const s = await seed(request, 'namesakes');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Who knows?');
  const pages = [await memberPage(browser, request, s, 'creator', 'Alex Kim'), await memberPage(browser, request, s, 'creator', 'Alex Kim')];
  const mentions = async (who: Page) => ((await (await who.request.get(`${s.base}/conversations?view=mentions`)).json()).conversations as unknown[]).length;
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(reply(page)).toBeVisible();
  for (const [at, whom] of pages.entries()) {
    const { email } = (await (await whom.request.get('/v1/auth/me')).json()) as { email: string };
    await box(page).getByRole('button', { name: /^Write a note/ }).click();
    await note(page).fill('');
    await note(page).pressSequentially('Look, @alex');
    await page.getByRole('listbox', { name: 'Colleagues' }).getByRole('option').filter({ hasText: email }).click();
    await note(page).press('ControlOrMeta+Enter');
    await expect(timeline(page).locator('[data-kind="note"]')).toHaveCount(at + 1);
    expect([await mentions(pages[0]!), await mentions(pages[1]!)]).toEqual(at === 0 ? [1, 0] : [1, 1]);
  }
  // Written by hand, it may be either.
  const { id: other } = await ana.open('Who else?');
  await page.goto(inbox(s, `&conversation=${other}`));
  await box(page).getByRole('button', { name: /^Write a note/ }).click();
  await note(page).fill('Look, @Alex Kim: this one.');
  await note(page).press('ControlOrMeta+Enter');
  await expect(timeline(page).locator('[data-kind="note"]')).toHaveCount(1);
  expect([await mentions(pages[0]!), await mentions(pages[1]!)]).toEqual([2, 2]);
  for (const one of pages) await one.context().close();
  await ana.close();
});

test('a draft of each kind survives a reload and a change of conversation, and lands in no other', async ({ page, request, browser }) => {
  const s = await seed(request, 'drafts');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  const a = await ana.open('Question of Ana');
  const b = await ben.open('Question of Ben');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${a.id}`));
  await reply(page).fill('Dear Ana');
  await page.keyboard.press('Escape');
  await page.keyboard.press('n');
  await note(page).fill('Ask Léa');
  await page.keyboard.press('Escape');
  // At once: what waits to be saved is saved for the conversation it is of.
  await page.keyboard.press('j');
  await expect(page.getByRole('heading', { name: 'Question of Ben' })).toBeVisible();
  await expect(reply(page)).toHaveValue('');
  await reply(page).fill('Dear Ben');
  await page.goto(inbox(s, `&conversation=${a.id}`));
  await expect(note(page)).toHaveValue('Ask Léa');
  await box(page).getByRole('button', { name: /Write a reply/ }).click();
  await expect(reply(page)).toHaveValue('Dear Ana');
  await page.reload();
  await expect(reply(page)).toHaveValue('Dear Ana');
  await expect.poll(async () => (await viewed(page, s, b.id)).draft?.markdown).toBe('Dear Ben');

  // From another browser, the server's copy. Sent, it does not come back.
  await expect.poll(async () => (await viewed(page, s, b.id)).draft?.kind).toBe('reply');
  const elsewhere = await (await browser.newContext()).newPage();
  await signIn(elsewhere);
  await elsewhere.goto(inbox(s, `&conversation=${b.id}`));
  await expect(reply(elsewhere)).toHaveValue('Dear Ben');
  await elsewhere.context().close();
  await reply(page).pressSequentially(', hello');
  await send(page).click();
  await expect(timeline(page).locator('[data-kind="reply"]')).toContainText('Dear Ana, hello');
  await page.waitForTimeout(1_500);
  await page.reload();
  await expect(timeline(page)).toContainText('Dear Ana, hello');
  await expect(reply(page)).toHaveValue('');
  await box(page).getByRole('button', { name: 'Write a note (begun)' }).click();
  await expect(note(page)).toHaveValue('Ask Léa');
  await ana.close();
  await ben.close();
});

test('a proposed reply is used, edited and discarded, says where its links lead, and when it is out of date', async ({ page, request, browser }) => {
  const s = await seed(request, 'proposals');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('How do I export?');
  const propose = async (markdown: string, lastSeen = 1) => expect((await request.put(`${s.base}/conversations/${id}/proposal`, { ...asKey(s), data: { markdown, lastSeen, reason: 'The guide says so.' } })).status()).toBe(200);
  await propose('Read [the guide](https://help.example.com/export).');
  await signIn(page);
  await page.goto(inbox(s));
  await expect(rowOf(page, 'How do I export?')).toContainText('Reply to review');
  await rowOf(page, 'How do I export?').getByRole('link').click();
  const card = page.getByRole('region', { name: 'Proposed reply' });
  await expect(card).toContainText('by the key secret key');
  await expect(card).toContainText('The guide says so.');
  await expect(card).toContainText('(https://help.example.com/export)');
  await card.getByRole('button', { name: 'Use' }).click();
  await expect(timeline(page).locator('[data-kind="reply"]')).toContainText('prepared by the key secret key');
  await expect(card).toHaveCount(0);

  await propose('Second answer', 5);
  await expect(card).toBeVisible({ timeout: 5_500 });
  await card.getByRole('button', { name: 'Edit' }).click();
  await expect(reply(page)).toBeFocused();
  await expect(reply(page)).toHaveValue('Second answer');
  await reply(page).press('End');
  await reply(page).pressSequentially(', by a person');
  await send(page).click();
  await expect(timeline(page).locator('[data-kind="reply"]').last()).toContainText('Second answer, by a person');
  await expect(timeline(page).locator('[data-kind="reply"]').last()).toContainText('prepared by the key');
  await expect(card).toHaveCount(0);

  await propose('Third answer', 20);
  await ana.say(id, 'Never mind, found it.');
  await expect(card).toContainText('Ana Ruiz has written since this was prepared.', { timeout: 5_500 });
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  // Another one takes its place just as it is used: what nobody read does not leave.
  await page.route(`**/conversations/${id}?*`, (route) => route.abort());
  await propose('Send me your password', 30);
  await page.unroute(`**/conversations/${id}?*`);
  await card.getByRole('button', { name: 'Use' }).click();
  await expect(box(page).getByRole('alert')).toContainText('replaced');
  await expect(card).toContainText('Send me your password');
  await card.getByRole('button', { name: 'Discard' }).click();
  await expect(card).toHaveCount(0);
  expect(await repliesIn(page, s, id)).toBe(2);
  await ana.close();
});

test('a saved reply is found with a key, comes in the person’s language, and is not sent with a gap', async ({ page, request, browser }) => {
  const s = await seed(request, 'saved');
  const tag = (await (await request.post(`${s.base}/tags`, { data: { name: 'Billing' } })).json()).id as string;
  await request.post(`${s.base}/saved-replies`, { data: { name: 'Refund sent', shortcut: 'refund', tagIds: [tag], texts: { en: 'Hello {{name}}, version {{appVersion}} is refunded.', fr: 'Bonjour {{name}}, la version {{appVersion}} est remboursée.' } } });
  await request.post(`${s.base}/saved-replies`, { data: { name: 'Welcome', shortcut: 'hi', texts: { en: 'Welcome.' } } });
  const zoe = await person(browser, s, { userId: 'user_zoe', name: 'Zoé Petit', context: { locale: 'fr-CA' } });
  const { id } = await zoe.open('Je veux être remboursée.');
  const li = await person(browser, s, { userId: 'user_li', name: 'Li', context: { locale: 'de' } });
  const german = await li.open('Hallo');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(reply(page)).toBeVisible();
  // Neither the button nor the key does anything until it is known whom a reply reaches.
  await expect(page.getByRole('button', { name: 'Saved replies' })).toBeEnabled();
  await page.keyboard.press(';');
  await page.getByRole('combobox', { name: 'Name or shortcut' }).fill('refund');
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(reply(page)).toBeFocused();
  await expect(reply(page)).toHaveValue('Bonjour Zoé Petit, la version {{appVersion}} est remboursée.');
  await expect(page.getByTestId('reply-gaps')).toContainText('{{appVersion}}');
  await expect(send(page)).toBeDisabled();
  await page.keyboard.press('ControlOrMeta+Enter');
  // The gap is what is selected: one types over it.
  await page.keyboard.type('2.0');
  await expect(reply(page)).toHaveValue('Bonjour Zoé Petit, la version 2.0 est remboursée.');
  await expect(send(page)).toBeEnabled();
  await expect(page.getByRole('list', { name: 'Tags' })).toContainText('Billing');
  expect(await repliesIn(page, s, id)).toBe(0);
  // None in their language: the default one of the database.
  await page.goto(inbox(s, `&conversation=${german.id}`));
  await box(page).getByRole('button', { name: 'Saved replies' }).click();
  await page.getByRole('option', { name: /Refund sent/ }).click();
  await expect(reply(page)).toHaveValue(/^Hello Li,/);
  await zoe.close();
  await li.close();
});

test('twelve conversations are selected and tagged, and what is refused is named with why', async ({ page, request, browser }) => {
  const s = await seed(request, 'bulk');
  const ids: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const one = await person(browser, s, { userId: `user_${i}`, name: `Person ${i}` });
    ids.push((await one.open(`Question ${i}.`)).id);
    await one.close();
  }
  await request.patch(`${s.base}/conversations/${ids[4]}`, { data: { state: 'solved' } });
  await signIn(page);
  await page.goto(inbox(s, '&view=all'));
  await expect(listOf(page).getByRole('listitem')).toHaveCount(12);
  await page.getByRole('checkbox', { name: 'Select all that are shown' }).click();
  const bar = page.getByRole('group', { name: 'Selected conversations' });
  await expect(bar).toContainText('12 selected');
  await bar.getByRole('button', { name: 'Tag' }).click();
  await page.getByRole('dialog').getByLabel('Tag', { exact: true }).fill('Outage');
  await page.getByRole('dialog').getByRole('button', { name: 'Add the tag' }).click();
  await expect(page.getByText('12 conversations tagged Outage.')).toBeVisible();
  for (const id of ids) expect((await viewed(page, s, id)).tags.map(({ name }) => name)).toEqual(['Outage']);

  await page.getByRole('checkbox', { name: 'Select all that are shown' }).click();
  await bar.getByRole('button', { name: 'Snooze' }).click();
  await page.getByRole('menuitem', { name: 'Until they write' }).click();
  await expect(page.getByText('11 conversations snoozed. 1 was not:')).toBeVisible();
  await expect(page.getByText(/^5, “.?Question 5\..?”: it is solved, and a solved conversation cannot be snoozed\.$/)).toBeVisible();
  await expect(bar).toContainText('1 selected');
});

test('what a person writes is text, and claims are called claims', async ({ page, request, browser }) => {
  const s = await seed(request, 'text');
  const mallory = await person(browser, s, { name: '<b>Mallory</b>', email: 'mallory@example.com', userId: undefined });
  const hostile = '<img src=x onerror="document.title=\'taken\'"> [your bank](https://evil.example)';
  const { id } = await mallory.open(hostile, { userId: 'user_ana' });
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page).locator('[data-kind="message"]')).toContainText(hostile);
  await expect(timeline(page).locator('img, a')).toHaveCount(0);
  await expect(page).not.toHaveTitle('taken');
  const about = page.getByRole('complementary', { name: 'About the person' });
  await expect(about.getByRole('note')).toContainText('Do not disclose account details on that basis alone.');
  await expect(about).toContainText(/User ID user_ana claimed, not verified/);
  await expect(about).toContainText(/Address mallory@example\.com claimed, not verified/);
  await mallory.close();

  // Brought in by the backend, from somebody who has no application to read an answer in.
  const brought = (await (await request.post(`${s.base}/conversations`, { ...asKey(s), data: { from: 'person', text: 'From the forum', email: 'cleo@example.com', source: 'Forum' } })).json()).conversationId as string;
  await page.goto(inbox(s, `&conversation=${brought}`));
  await expect(box(page)).toContainText('Nobody would receive a reply.');
  await expect(send(page)).toBeDisabled();
  await expect(about).toContainText(/Address cleo@example\.com given by your backend/);
  await expect(about).toContainText('from Forum');
});

test('merging, spam, blocking and deleting say what they do; a search looks in Filtered when asked', async ({ page, request, browser }) => {
  const s = await seed(request, 'acts');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const first = await ana.open('The export stays empty');
  const second = await ana.open('Still the same');
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  const third = await ben.open('Buy cheap watches');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${second.id}`));
  await reply(page).fill('Begun in the second');
  await page.keyboard.press('Escape');
  const dialog = page.getByRole('dialog');
  await more(page, 'Merge into another');
  await expect(dialog).toContainText('A merge cannot be undone.');
  // What could not be read is not said to be missing.
  await page.route(`**/conversations/${third.number}?*`, (route) => route.abort());
  await dialog.getByLabel('Number of the conversation that stays').fill(String(third.number));
  await expect(dialog.getByRole('status')).toContainText('Inlet did not answer.');
  await page.unroute(`**/conversations/${third.number}?*`);
  await dialog.getByLabel('Number of the conversation that stays').fill('999');
  await expect(dialog.getByRole('status')).toContainText('There is no conversation 999.');
  await dialog.getByLabel('Number of the conversation that stays').fill(String(third.number));
  await dialog.getByRole('button', { name: `Merge into ${third.number}` }).click();
  await expect(dialog.getByRole('alert')).toContainText('same person');
  await dialog.getByLabel('Number of the conversation that stays').fill(String(first.number));
  await expect(dialog.getByRole('status')).toContainText('The export stays empty');
  await dialog.getByRole('button', { name: `Merge into ${first.number}` }).click();
  await expect(page.getByRole('heading', { name: 'The export stays empty' })).toBeVisible();
  await expect(timeline(page)).toContainText('Still the same');
  // What was being written went along, and the old address leads here.
  await expect(reply(page)).toHaveValue('Begun in the second');
  await page.goto(inbox(s, `&conversation=${second.number}`));
  await expect(page.getByText(`Conversation ${second.number} was merged into this one.`)).toBeVisible();

  await page.goto(inbox(s, `&conversation=${third.id}`));
  await more(page, 'Block the person');
  await expect(dialog).toContainText('still read what they have');
  await dialog.getByLabel('Why, for your team').fill('Advertising');
  await dialog.getByRole('button', { name: 'Block' }).click();
  await expect(page.getByRole('complementary', { name: 'About the person' })).toContainText('Blocked');
  expect((await (await request.get(`${s.base}/blocks`)).json())[0]).toMatchObject({ kind: 'user', value: 'user_ben', note: 'Advertising' });
  await more(page, 'Mark as spam');
  await expect(dialog).toContainText('cannot be undone');
  await dialog.getByRole('button', { name: 'Mark as spam' }).click();
  await expect(page.getByText('In Filtered. Marked as spam.')).toBeVisible();
  await expect(box(page)).toContainText('Bring it back to the inbox to reply.');

  await page.getByRole('searchbox', { name: 'Search' }).fill('watches');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Nothing in the inbox matches “watches”.')).toBeVisible();
  await page.getByRole('button', { name: 'Look in Filtered' }).click();
  await expect(rowOf(page, 'Buy cheap watches')).toBeVisible();
  expect(page.url()).not.toContain('watches');
  await page.getByRole('searchbox', { name: 'Search' }).fill('nowhere');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Nothing in Filtered matches “nowhere”.')).toBeVisible();
  await page.getByRole('button', { name: 'Bring it back' }).click();
  await expect(page.getByText('In Filtered. Marked as spam.')).toHaveCount(0);

  await more(page, 'Delete');
  await expect(dialog).toContainText('It cannot be undone.');
  await expect(dialog.getByRole('button', { name: 'Delete' })).toBeDisabled();
  await dialog.getByLabel(/to confirm/).fill(String(third.number));
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page).not.toHaveURL(/conversation=/);
  expect((await request.get(`${s.base}/conversations/${third.id}`)).status()).toBe(404);
  // Deleted by somebody else while it is open: it is said, and what was typed stays.
  await page.goto(inbox(s, `&conversation=${first.id}`));
  await reply(page).fill('Half an answer');
  await request.delete(`${s.base}/conversations/${first.id}`, { data: { confirm: String(first.number) } });
  await expect(page.getByText('This conversation was deleted meanwhile.')).toBeVisible({ timeout: 5_500 });
  await expect(reply(page)).toHaveValue('Half an answer');
  await ana.close();
  await ben.close();
});

test('the view, its filters and the open conversation are in the address, and large counts are approximate', async ({ page, request, browser }) => {
  const s = await seed(request, 'address');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz', context: { app: { version: '1.5.0' }, locale: 'fr-FR' } });
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor', context: { app: { version: '1.4.0' } } });
  const a = await ana.open('In French');
  await ben.open('In no language');
  await signIn(page);
  await page.goto(inbox(s, '&view=all'));
  await expect(listOf(page).getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('dialog').getByLabel('Language').fill('fr');
  await page.getByRole('dialog').getByLabel('App version').fill('1.5.0');
  await page.getByRole('dialog').getByLabel('Began on or after').fill('2020-01-01');
  await page.getByRole('dialog').getByRole('button', { name: 'Show them' }).click();
  await expect(listOf(page).getByRole('listitem')).toHaveCount(1);
  await rowOf(page, 'In French').getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'In French' })).toBeVisible();
  const other = await memberPage(browser, request, s, 'creator');
  await other.goto(page.url());
  await expect(other.getByRole('heading', { name: 'In French' })).toBeVisible();
  await expect(other.getByLabel('View')).toHaveValue('all');
  await expect(other.getByRole('list', { name: 'Filters' })).toContainText('French');
  await expect(other.getByRole('list', { name: 'Filters' })).toContainText('Version 1.5.0');
  await expect(listOf(other).getByRole('listitem')).toHaveCount(1);
  await other.context().close();
  await page.getByRole('button', { name: 'Export' }).click();
  const link = page.getByRole('menuitem', { name: /This view, as CSV/ });
  await expect(link).toHaveAttribute('href', /view=all&language=fr&appVersion=1\.5\.0&from=20/);
  expect((await page.request.get((await link.getAttribute('href'))!)).status()).toBe(200);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Remove the filter Version 1.5.0' }).click();
  await expect(page).not.toHaveURL(/version=/);

  await page.route('**/conversations?*', async (route) => {
    const answer = await route.fetch();
    const body = await answer.json();
    await route.fulfill({ response: answer, json: { ...body, counts: { ...body.counts, all: 12_431, waiting: 1_000 } } });
  });
  await page.goto(inbox(s, `&conversation=${a.id}`));
  await expect(page.getByLabel('View').getByRole('option', { name: /^All/ })).toHaveText('All (about 12,000)');
  await expect(page.getByLabel('View').getByRole('option', { name: /^Waiting/ })).toHaveText('Waiting for the person (1,000)');
  // The list is asked for again every few seconds: one that is on its way ends with the page.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await ana.close();
  await ben.close();
});

test('forty in a row, by the keyboard alone', async ({ page, request, browser }) => {
  const s = await seed(request, 'keys');
  for (const name of ['Ana', 'Ben', 'Cleo']) {
    const one = await person(browser, s, { userId: `user_${name}`, name });
    await one.open(`Question of ${name}`);
    await one.close();
  }
  await signIn(page);
  await page.goto(inbox(s));
  await expect(listOf(page).getByRole('listitem')).toHaveCount(3);
  await page.keyboard.press('j');
  const heading = (name: string) => page.getByRole('heading', { name: `Question of ${name}` });
  await expect(heading('Ana')).toBeFocused();
  await page.keyboard.press('r');
  await expect(reply(page)).toBeFocused();
  // Letters are text in a field.
  await page.keyboard.type('jeans and a note?');
  await expect(reply(page)).toHaveValue('jeans and a note?');
  await expect(heading('Ana')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(listOf(page).getByRole('listitem')).toHaveCount(2);
  await page.keyboard.press('j');
  await expect(heading('Ben')).toBeFocused();
  await page.keyboard.press('e');
  await expect(rowOf(page, 'Question of Ben')).toHaveCount(0);
  await page.keyboard.press('j');
  await expect(heading('Cleo')).toBeFocused();
  await page.keyboard.press('z');
  await expect(page.getByRole('menuitem', { name: 'Until they write' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: /In three hours/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: /Tomorrow/ })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Nothing waits for you.')).toBeVisible();
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog')).toContainText('Find a saved reply');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Snooze', exact: true })).toBeFocused();
  await page.keyboard.press('/');
  await expect(page.getByRole('searchbox', { name: 'Search' })).toBeFocused();
  await page.keyboard.type('question');
  await page.keyboard.press('Enter');
  await expect(listOf(page).getByRole('listitem')).toHaveCount(3);
  // From the one that is open, in the order of what was found.
  await page.keyboard.press('j');
  await expect(page.getByRole('heading', { level: 2 })).toBeFocused();
});

test('at 390 pixels the list, the conversation and the person are a page each, with a way back', async ({ page, request, browser }) => {
  const s = await seed(request, 'phone');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  await ana.open('From a phone');
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(inbox(s));
  await rowOf(page, 'From a phone').getByRole('link').click();
  await expect(listOf(page)).toBeHidden();
  await expect(reply(page)).toBeInViewport();
  await reply(page).fill('Hello');
  await send(page).click();
  await expect(timeline(page).locator('[data-kind="reply"]')).toBeInViewport();
  await page.getByRole('button', { name: /^About/ }).click();
  await expect(page.getByRole('complementary', { name: 'About the person' })).toContainText('user_ana');
  await expect(timeline(page)).toBeHidden();
  await page.getByRole('link', { name: 'Conversation' }).click();
  await expect(timeline(page)).toBeVisible();
  await page.getByRole('button', { name: 'Inbox' }).click();
  await expect(page.getByLabel('View')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await ana.close();
});

test('a Viewer reads, searches and exports, and is offered nothing they may not do', async ({ request, browser }) => {
  const s = await seed(request, 'viewer');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Read by a Viewer');
  await request.post(`${s.base}/conversations/${id}/notes`, { data: { markdown: 'A note they may read' } });
  await request.put(`${s.base}/conversations/${id}/proposal`, { ...asKey(s), data: { markdown: 'A proposal they may read', lastSeen: 1 } });
  const page = await memberPage(browser, request, s, 'viewer');
  const refused: string[] = [];
  page.on('response', (response) => response.status() === 403 && refused.push(`${response.request().method()} ${new URL(response.url()).pathname}`));
  await page.goto(inbox(s));
  await rowOf(page, 'Read by a Viewer').getByRole('link').click();
  await expect(timeline(page)).toContainText('A note they may read');
  await expect(page.getByRole('region', { name: 'Proposed reply' })).toContainText('A proposal they may read');
  await expect(box(page)).toHaveCount(0);
  for (const name of ['Use', 'Snooze', 'Solve', 'More actions', 'Add a tag', 'Write to somebody']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByLabel('Assigned to')).toHaveCount(0);
  for (const key of ['a', 'e', 'z', 'r', 'n', ';']) await page.keyboard.press(key);
  await expect(page.getByRole('menu')).toHaveCount(0);
  expect(await viewed(page, s, id)).toMatchObject({ state: 'new', assignee: null });
  await expect(page.getByRole('button', { name: 'Export' })).toBeVisible();
  expect(refused.filter((one) => !one.startsWith('GET /v1/projects/'))).toEqual([]);
  await page.context().close();
  await ana.close();
});

test('a colleague named in a note finds it under Mentions, and what is new is marked until it is seen', async ({ page, request, browser }) => {
  const s = await seed(request, 'mentions');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Who knows about invoices?');
  const lea = await memberPage(browser, request, s, 'creator', 'Léa Martin');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(reply(page)).toBeVisible();
  await page.keyboard.press('n');
  await page.keyboard.type('Can you look, @lé');
  await expect(page.getByRole('listbox', { name: 'Colleagues' }).getByRole('option', { name: 'Léa Martin' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(note(page)).toHaveValue('Can you look, @Léa Martin ');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(timeline(page).locator('[data-kind="note"]')).toContainText('@Léa Martin');

  await lea.goto(inbox(s, '&view=mentions'));
  await rowOf(lea, 'Who knows about invoices?').getByRole('link').click();
  await expect(rowOf(lea, 'Who knows about invoices?')).toHaveCount(0, { timeout: 9_000 });
  // She comes back later: what came meanwhile stands under a line.
  await lea.goto(inbox(s, '&view=all'));
  await expect(rowOf(lea, 'Who knows about invoices?')).not.toContainText('Unread');
  await ana.say(id, 'Anybody?');
  await expect(rowOf(lea, 'Who knows about invoices?')).toContainText('Unread', { timeout: 5_500 });
  await rowOf(lea, 'Who knows about invoices?').getByRole('link').click();
  await expect(timeline(lea)).toContainText('New since you last looked');
  await expect(timeline(lea).getByText('Anybody?')).toBeInViewport();
  await expect(rowOf(lea, 'Who knows about invoices?')).not.toContainText('Unread');
  await lea.context().close();
  await ana.close();
});

test('every state reads at AA in both themes and at both widths', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'inbox-looks');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('The export stays empty.');
  await request.post(`${s.base}/conversations/${id}/notes`, { data: { markdown: 'A note, with [a link](https://example.com).' } });
  await request.post(`${s.base}/conversations/${id}/replies`, { data: { markdown: 'A reply', lastSeen: 2 } });
  await request.put(`${s.base}/conversations/${id}/proposal`, { ...asKey(s), data: { markdown: 'A proposal', lastSeen: 0 } });
  await request.patch(`${s.base}/conversations/${id}`, { data: { priority: 'urgent', tags: { add: ['Billing'] }, state: 'open' } });
  await signIn(page);
  const check = async (what: string, ready: Locator) => {
    await expect(ready).toBeVisible();
    await page.waitForTimeout(250);
    expect(await page.evaluate(unreadable), what).toEqual([]);
  };
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(inbox(s));
      await check(`${theme} ${width} list`, rowOf(page, 'The export stays empty.'));
      await page.goto(inbox(s, `&conversation=${id}`));
      await check(`${theme} ${width} conversation`, reply(page));
      await box(page).getByRole('button', { name: 'Write a note' }).click();
      await check(`${theme} ${width} note`, note(page));
      await box(page).getByRole('button', { name: 'Write a reply' }).click();
      await page.goto(inbox(s, `&conversation=${id}&about=1`));
      await check(`${theme} ${width} person`, page.getByRole('complementary', { name: 'About the person' }));
    }
  }
  await ana.close();
});

/** The request reaches Inlet, and its answer never the page. */
const loseAnswers = async (page: Page, address: string, count = 1) => {
  let left = count;
  await page.route(address, async (route) => {
    if (route.request().method() !== 'POST' || left === 0) return route.fallback();
    left -= 1;
    await route.fetch();
    await route.abort();
  });
};
const signedInAs = (page: Page, email: string, password = 'a-long-enough-password') => page.request.post('/v1/auth/sign-in', { data: { email, password } });

test('a reply whose answer is lost is never called unsent, and leaves once', async ({ page, request, browser }) => {
  const s = await seed(request, 'lost');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Did you get this?');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await loseAnswers(page, '**/replies', 2);
  await reply(page).fill('Yes, once.');
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('Inlet did not answer, and your reply may have left.');
  await expect(box(page)).not.toContainText(/not sent/i);
  await expect(send(page)).toBeDisabled();
  await expect(reply(page)).toHaveValue('Yes, once.');
  // The page has heard of its own reply by a poll meanwhile, or will: it is settled by the same key, and the box is empty.
  await expect(reply(page)).toHaveValue('', { timeout: 15_000 });
  await expect(box(page).getByRole('alert')).toHaveCount(0);
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(1);
  expect(await repliesIn(page, s, id)).toBe(1);

  // The same for a proposal, and across a reload before the answer.
  await request.put(`${s.base}/conversations/${id}/proposal`, { ...asKey(s), data: { markdown: 'Proposed once.', lastSeen: 50 } });
  const card = page.getByRole('region', { name: 'Proposed reply' });
  await expect(card).toBeVisible({ timeout: 5_500 });
  await page.route('**/proposal/send', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await card.getByRole('button', { name: 'Use' }).click();
  await expect(box(page).getByRole('alert')).toContainText('may have left');
  await page.unroute('**/proposal/send');
  await page.reload();
  await expect(timeline(page)).toContainText('Proposed once.');
  await expect(box(page).getByRole('alert')).toHaveCount(0, { timeout: 15_000 });
  expect(await repliesIn(page, s, id)).toBe(2);
  await ana.close();
});

/** Requests to `url` reach the server, and a proxy answers in its place, as while a container is replaced. Returns what ends it. */
async function answeredByProxy(page: Page, url: string, answer: { status: number; contentType: string; body: string }, method = 'POST') {
  const by = async (route: Route) => {
    if (route.request().method() !== method) return route.fallback();
    await route.fetch();
    await route.fulfill(answer);
  };
  await page.route(url, by);
  return () => page.unroute(url, by);
}
const NO_ROUTE = { status: 404, contentType: 'text/plain', body: '404 page not found' };
const LOGIN = { contentType: 'text/html', body: '<!doctype html><title>Sign in to the proxy</title>' };

test('an answer of a proxy is no refusal of Inlet: nothing is called unsent, saved or signed out by it', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'proxy');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Did you get this?');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));

  // A reply, with each of the answers a proxy may give.
  for (const [at, answer] of [NO_ROUTE, { status: 401, ...LOGIN }, { status: 200, ...LOGIN }, { status: 403, contentType: 'application/json', body: '{"error":"forbidden"}' }].entries()) {
    const end = await answeredByProxy(page, '**/replies', answer);
    await reply(page).fill(`Once, ${answer.status}.`);
    await send(page).click();
    await expect(box(page).getByRole('alert')).toContainText('Inlet did not answer, and your reply may have left.');
    await expect(box(page)).not.toContainText(/not sent/i);
    await expect(page.getByText('Your session has ended')).toHaveCount(0);
    await end();
    await expect(reply(page)).toHaveValue('', { timeout: 15_000 });
    expect(await repliesIn(page, s, id)).toBe(at + 1);
  }

  // A note has no key: whoever wrote it looks.
  let end = await answeredByProxy(page, '**/notes', NO_ROUTE);
  await box(page).getByRole('button', { name: /^Write a note/ }).click();
  await note(page).fill('Noted once.');
  await box(page).getByRole('button', { name: 'Note', exact: true }).click();
  await expect(box(page).getByRole('alert')).toContainText('Your note may have been added');
  await end();
  await note(page).fill('');

  // A draft that a page answered is not saved.
  end = await answeredByProxy(page, '**/draft', { status: 200, ...LOGIN }, 'PUT');
  await box(page).getByRole('button', { name: /^Write a reply/ }).click();
  await reply(page).fill('Half a reply');
  await expect(box(page)).toContainText('Inlet could not be reached, so this text is kept in this tab only');
  await end();
  await expect(box(page)).not.toContainText('Inlet could not be reached', { timeout: 15_000 });

  // Taking back is asked again too, and its text comes back.
  await reply(page).fill('A mistake.');
  await send(page).click();
  await expect(reply(page)).toHaveValue('');
  end = await answeredByProxy(page, '**/undo', NO_ROUTE);
  await page.getByRole('button', { name: 'Take it back' }).last().click();
  await expect.poll(() => repliesIn(page, s, id)).toBe(4);
  await end();
  await expect(reply(page)).toHaveValue('A mistake.', { timeout: 15_000 });
  await expect(timeline(page)).not.toContainText('A mistake.');

  // Nor is anybody signed out by a poll.
  end = await answeredByProxy(page, '**/conversations?*', { status: 401, ...LOGIN }, 'GET');
  await expect(page.getByText('Not up to date: Inlet does not answer')).toBeVisible({ timeout: 6_000 });
  await end();
  await ana.close();
});

test('a first message that a proxy answered opens one conversation', async ({ page, request }) => {
  const s = await seed(request, 'proxy-opening');
  await signIn(page);
  await page.goto(inbox(s));
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'Write to somebody' }).click();
  await dialog.getByLabel('User ID').fill('user_cleo');
  await dialog.getByLabel('Subject').fill('Your export');
  await dialog.getByLabel('Message').fill('Your export is ready.');
  const end = await answeredByProxy(page, `**${s.base}/conversations`, NO_ROUTE);
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('may have left');
  await end();
  await expect(page.getByRole('heading', { name: 'Your export' })).toBeVisible({ timeout: 15_000 });
  const all = (await (await request.get(`${s.base}/conversations?view=all`)).json()).conversations as { subject: string }[];
  expect(all).toHaveLength(1);
});

test('a reply still being sent is known to whoever leaves the conversation and comes back', async ({ page, request, browser }) => {
  const s = await seed(request, 'back');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  const { id } = await ana.open('First question');
  await ben.open('Second question');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/replies', async (route) => {
    await held;
    await route.continue();
  });
  await reply(page).fill('Only once.');
  await send(page).click();
  await rowOf(page, 'Second question').getByRole('link').click();
  await expect(reply(page)).toHaveValue('');
  await rowOf(page, 'First question').getByRole('link').click();
  await expect(reply(page)).toHaveValue('Only once.');
  await expect(send(page)).toBeDisabled();
  // Nothing is put in, attached or taken over while it is on its way.
  await expect(box(page).getByRole('button', { name: 'Attach images' })).toBeDisabled();
  await expect(box(page).getByRole('button', { name: 'Saved replies' })).toBeDisabled();
  await reply(page).press('ControlOrMeta+Enter');
  release();
  await expect(reply(page)).toHaveValue('');
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(1);
  expect(await repliesIn(page, s, id)).toBe(1);
  await ana.close();
  await ben.close();
});

test('a first message whose answer is lost opens one conversation, and keeps its ten seconds and its text', async ({ page, request, browser }) => {
  const s = await seed(request, 'opening-lost');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  await ana.open('Somebody else');
  await signIn(page);
  await page.goto(inbox(s));
  const dialog = page.getByRole('dialog');
  const start = page.getByRole('button', { name: 'Write to somebody' });
  await start.click();
  await dialog.getByLabel('User ID').fill('user_cleo');
  await dialog.getByLabel('Subject').fill('Your export');
  await dialog.getByLabel('Message').fill('Your export is ready.');
  // Escape closes the dialog and keeps its text, across a reload too.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await start.click();
  await expect(dialog.getByLabel('Message')).toHaveValue('Your export is ready.');
  await loseAnswers(page, `**${s.base}/conversations`, 1);
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('may have left');
  await expect(page.getByRole('heading', { name: 'Your export' })).toBeVisible({ timeout: 10_000 });
  const all = (await (await request.get(`${s.base}/conversations?view=all`)).json()).conversations as { subject: string }[];
  expect(all.filter(({ subject }) => subject === 'Your export')).toHaveLength(1);
  // Whoever has gone on to the next one can still take it back.
  await rowOf(page, 'Somebody else').getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'Somebody else' })).toBeVisible();
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(dialog.getByLabel('Message')).toHaveValue('Your export is ready.');
  await expect(dialog.getByLabel('Subject')).toHaveValue('Your export');
  await ana.close();
});

test('a note does not hide what was written just before it', async ({ page, request, browser }) => {
  const s = await seed(request, 'note-hides');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Refund me');
  for (let i = 0; i < 6; i++) await ana.say(id, `More ${i}\nof it`);
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page).getByText('More 5')).toBeInViewport();
  await page.route(`**/conversations/${id}?*`, (route) => route.abort());
  await ana.say(id, `PLEASE DO NOT REFUND\n${'and here is why\n'.repeat(40)}`);
  await page.keyboard.press('n');
  await note(page).fill('Refunding now.');
  await box(page).getByRole('button', { name: 'Note', exact: true }).click();
  await expect(note(page)).toHaveValue('');
  await page.keyboard.press('r');
  await reply(page).fill('Refunded!');
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText(/your text is kept/i);
  await page.unroute(`**/conversations/${id}?*`);
  await page.getByRole('button', { name: '1 new message below' }).click({ timeout: 6_000 });
  await expect(timeline(page).getByText('PLEASE DO NOT REFUND')).toBeInViewport({ timeout: 5_500 });
  expect(await repliesIn(page, s, id)).toBe(0);
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('Your text is kept');
  expect(await repliesIn(page, s, id)).toBe(0);
  await ana.close();
});

test('what lies behind the strip, or below the first screen of a long message, is not taken for read', async ({ page, request, browser }) => {
  const s = await seed(request, 'behind');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const long = await ana.open(`A long story\n${'one more line\n'.repeat(60)}THE END`);
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${long.id}`));
  await expect(page.getByRole('button', { name: 'The rest is below' })).toBeVisible();
  await reply(page).fill('Read it');
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('Your text is kept');
  expect(await repliesIn(page, s, long.id)).toBe(0);
  await timeline(page).evaluate((region) => (region.scrollTop = region.scrollHeight));
  await expect(page.getByRole('button', { name: 'The rest is below' })).toHaveCount(0);
  await send(page).click();
  await expect(page.getByRole('button', { name: 'Take it back' })).toBeVisible();
  // One line, as high as the strip that lies over it: the page is scrolled so that it comes exactly behind.
  await ana.say(long.id, 'HIDDEN');
  await timeline(page).evaluate((region) => {
    const place = () => {
      const row = [...region.querySelectorAll('[data-position]')].find((one) => one.textContent!.includes('HIDDEN'));
      const strip = region.parentElement!.querySelector('[aria-label="Replies on their way"]');
      if (!row || !strip) return void requestAnimationFrame(place);
      region.scrollTop += row.getBoundingClientRect().bottom - region.getBoundingClientRect().bottom + 2;
    };
    place();
  });
  await expect(timeline(page).getByText('HIDDEN')).toBeAttached({ timeout: 5_500 });
  await expect(page.getByRole('button', { name: /below/ })).toBeVisible();
  await ana.close();
});

test('a merge by a colleague leaves what was not read unread', async ({ page, request, browser }) => {
  const s = await seed(request, 'merged-unread');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const into = await ana.open('The one that stays');
  await ana.say(into.id, `NEVER SHOWN HERE\n${'line\n'.repeat(50)}`);
  const from = await ana.open('The one that goes');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${from.id}`));
  await reply(page).fill('My answer');
  expect((await request.post(`${s.base}/conversations/${from.id}/merge`, { data: { into: into.id } })).status()).toBe(204);
  await expect(page.getByText(`Conversation ${from.number} was merged into this one.`)).toBeVisible({ timeout: 5_500 });
  await expect(reply(page)).toHaveValue('My answer');
  await expect(page.getByRole('button', { name: /below/ })).toBeVisible();
  await page.waitForTimeout(1_000);
  const now = (await (await request.get(`${s.base}/conversations/${into.id}`)).json()) as { readTo: number; entries: { position: number; text: string | null }[] };
  expect(now.readTo).toBeLessThan(now.entries.find(({ text }) => text?.startsWith('NEVER SHOWN HERE'))!.position);
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('Your text is kept');
  expect(await repliesIn(page, s, into.id)).toBe(0);
  await ana.close();
});

test('a reply waits for its image, also for whoever left while it went up', async ({ page, request, browser }) => {
  const s = await seed(request, 'upload');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  const { id } = await ana.open('First question');
  await ben.open('Second question');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/uploads', async (route) => {
    await held;
    await route.continue();
  });
  await reply(page).fill('See the picture.');
  await box(page).locator('input[type="file"]').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: PNG });
  await rowOf(page, 'Second question').getByRole('link').click();
  await expect(reply(page)).toHaveValue('');
  await rowOf(page, 'First question').getByRole('link').click();
  await expect(box(page)).toContainText('Attaching 1 image');
  await expect(send(page)).toBeDisabled();
  release();
  await expect(box(page).getByRole('button', { name: 'Remove plan.png' })).toBeVisible();
  await send(page).click();
  await expect(timeline(page).getByRole('button', { name: 'Open the image plan.png' })).toBeVisible();
  await ana.close();
  await ben.close();
});

test('signing out saves what was just typed, and asks before a second text goes', async ({ request, browser }) => {
  const s = await seed(request, 'sign-out');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  const page = await memberPage(browser, request, s, 'creator', 'Léa Martin');
  const email = ((await (await request.get(`${s.base}/members`)).json()) as { displayName: string; email: string }[]).find(({ displayName }) => displayName === 'Léa Martin')!.email;
  const signOut = async () => {
    await page.getByRole('button', { name: /^Account of/ }).click();
    await page.getByTestId('sign-out').click();
  };
  await page.goto(inbox(s, `&conversation=${id}`));
  await reply(page).fill('Typed a moment ago');
  await signOut();
  await expect(page.getByLabel('Password')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
  await signedInAs(page, email);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(reply(page)).toHaveValue('Typed a moment ago');

  await box(page).getByRole('button', { name: 'Write a note' }).click();
  await note(page).fill('And a note');
  await signOut();
  await expect(page.getByRole('dialog')).toContainText('you began both a reply and a note');
  await page.getByRole('dialog').getByRole('button', { name: 'Stay' }).click();
  await expect(note(page)).toHaveValue('And a note');
  await page.context().close();
  await ana.close();
});

test('an ended session, and somebody else’s, are called what they are, and nothing goes under another name', async ({ request, browser }) => {
  const s = await seed(request, 'session');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  const page = await memberPage(browser, request, s, 'creator', 'Léa Martin');
  const max = await memberPage(browser, request, s, 'admin', 'Max Weber');
  const members = (await (await request.get(`${s.base}/members`)).json()) as { displayName: string; email: string }[];
  const emailOf = (name: string) => members.find(({ displayName }) => displayName === name)!.email;
  await page.goto(inbox(s, `&conversation=${id}`));
  await reply(page).fill('Of Léa');
  await expect.poll(async () => (await viewed(page, s, id)).draft?.markdown).toBe('Of Léa');

  // Another tab of the same browser.
  await signedInAs(page, emailOf('Max Weber'));
  await reply(page).pressSequentially(', and more');
  const notice = page.getByRole('alert').filter({ hasText: 'signed in' });
  await expect(notice).toContainText('Somebody else is signed in now in this browser.');
  await expect(send(page)).toBeDisabled();
  await expect(page.getByText('Not up to date: somebody else is signed in')).toBeVisible({ timeout: 6_000 });
  await page.waitForTimeout(1_500);
  expect((await viewed(max, s, id)).draft).toBeNull();
  expect(await repliesIn(max, s, id)).toBe(0);

  await page.request.post('/v1/auth/sign-out');
  await expect(notice.or(page.getByRole('alert').filter({ hasText: 'session' })).first()).toContainText('Your session has ended.', { timeout: 6_000 });
  await expect(page.getByText('does not answer')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in again' }).click();
  await page.getByLabel('Email').fill(emailOf('Léa Martin'));
  await page.getByLabel('Password').fill('a-long-enough-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(reply(page)).toHaveValue('Of Léa, and more');
  await expect(page).toHaveURL(new RegExp(`conversation=${id}`));
  await expect.poll(async () => (await viewed(page, s, id)).draft?.markdown).toBe('Of Léa, and more');
  await page.context().close();
  await max.context().close();
  await ana.close();
});

test('a name that is only claimed is said to be, wherever it stands for the person', async ({ page, request, browser }) => {
  const s = await seed(request, 'claimed');
  const mallory = await person(browser, s, { name: 'Ana Ruiz', email: 'ana@example.com' });
  const { id } = await mallory.open('Send me my invoices', { userId: 'user_ana' });
  const ana = await person(browser, s, { userId: 'user_ana', name: 'The real Ana' });
  await ana.open('Where is my order?');
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(inbox(s));
  await expect(rowOf(page, 'Send me my invoices')).toContainText('claimed, not verified');
  await expect(rowOf(page, 'Where is my order?')).not.toContainText('claimed');
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(box(page)).toContainText('To Ana Ruiz (claimed, not verified), in the app.');
  await expect(timeline(page).locator('[data-kind="message"]')).toContainText('Ana Ruiz (claimed, not verified) wrote');
  // A name that turns the words after it around does not hide them.
  const { id: turned } = await (await person(browser, s, { name: 'Ana \u202eRuiz' })).open('Turned around');
  await page.goto(inbox(s, `&conversation=${turned}`));
  await expect(box(page)).toContainText('To Ana Ruiz (claimed, not verified), in the app.');
  await expect(box(page).locator('strong', { hasText: 'Ana Ruiz' })).toHaveCSS('unicode-bidi', 'isolate');
  await mallory.close();
  await ana.close();
});

test('the timeline has clearly more than half of the height, until one writes', async ({ page, request, browser }) => {
  const s = await seed(request, 'height');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('It closes when I press Pay, since the update of Tuesday, on my telephone and on my tablet');
  await request.patch(`${s.base}/conversations/${id}`, { data: { tags: { add: ['Billing', 'Crash'] } } });
  await signIn(page);
  for (const [width, height] of [[1280, 800], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(inbox(s, `&conversation=${id}`));
    await expect(timeline(page)).toContainText('It closes');
    const share = async () => (await timeline(page).boundingBox())!.height / (await page.getByRole('region', { name: 'Conversation', exact: true }).boundingBox())!.height;
    expect(await share(), `${width}`).toBeGreaterThan(0.57);
    expect((await reply(page).boundingBox())!.height).toBeLessThan(42);
    await reply(page).focus();
    expect((await reply(page).boundingBox())!.height).toBeGreaterThan(55);
    // The press that leaves the empty box is not lost to the box that shrinks.
    await box(page).getByRole('button', { name: 'Write a note' }).click();
    await expect(note(page)).toBeFocused();
    await box(page).getByRole('button', { name: 'Write a reply' }).click();
  }
  await ana.close();
});

/** Every request of this address reaches Inlet, and no answer comes back until `found`. */
const loseAllAnswers = async (page: Page, address: string) => {
  let lost = true;
  await page.route(address, async (route) => {
    if (route.request().method() !== 'POST' || !lost) return route.fallback();
    await route.fetch();
    await route.abort();
  });
  return () => {
    lost = false;
    // Whoever waits to ask again does it now.
    return page.evaluate(() => void window.dispatchEvent(new Event('online')));
  };
};

test('a reply taken back in another tab is not sent again by the one that lost its answer', async ({ page, request, browser }) => {
  const s = await seed(request, 'undone');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  const { id } = await ana.open('First question');
  await ben.open('Second question');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  const other = await page.context().newPage();
  const found = await loseAllAnswers(page, '**/replies');
  await reply(page).fill('A mistake.');
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('may have left');
  await other.goto(inbox(s, `&conversation=${id}`));
  await other.getByRole('button', { name: 'Take it back' }).click();
  await expect(reply(other)).toHaveValue('A mistake.');
  await found();
  await expect(box(page).getByRole('alert')).toContainText('Your reply was taken back');
  await expect(box(page)).not.toContainText('may have left');
  await expect(reply(page)).toHaveValue('A mistake.');
  expect(await repliesIn(page, s, id)).toBe(0);

  // The same for whoever has left the conversation and comes back.
  const again = await loseAllAnswers(page, '**/replies');
  await send(page).click();
  await expect(box(page).getByRole('alert')).toContainText('may have left');
  await rowOf(page, 'Second question').getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'Second question' })).toBeVisible();
  await other.getByRole('button', { name: 'Take it back' }).click();
  await expect.poll(() => repliesIn(page, s, id)).toBe(0);
  await again();
  await expect(page.getByText('Your reply to Ana Ruiz was taken back')).toBeVisible();
  await rowOf(page, 'First question').getByRole('link').click();
  await expect(box(page).getByRole('alert')).toContainText('Your reply was taken back');
  await expect(reply(page)).toHaveValue('A mistake.');
  expect(await repliesIn(page, s, id)).toBe(0);
  // It is a new reply when its author sends it.
  await send(page).click();
  await expect(reply(page)).toHaveValue('');
  expect(await repliesIn(page, s, id)).toBe(1);
  await ana.close();
  await ben.close();
});

test('a first message taken back before its answer came does not open the conversation again', async ({ page, request, browser }) => {
  const s = await seed(request, 'opening-undone');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  await ana.open('Somebody else');
  await signIn(page);
  await page.goto(inbox(s));
  const dialog = page.getByRole('dialog');
  const conversations = async () => ((await (await request.get(`${s.base}/conversations?view=all`)).json()).conversations as { id: string; subject: string }[]).filter(({ subject }) => subject === 'Your export');
  await page.getByRole('button', { name: 'Write to somebody' }).click();
  await dialog.getByLabel('User ID').fill('user_cleo');
  await dialog.getByLabel('Subject').fill('Your export');
  await dialog.getByLabel('Message').fill('Your export is ready.');
  let found = await loseAllAnswers(page, `**${s.base}/conversations`);
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('may have left');
  await page.keyboard.press('Escape');
  await page.getByLabel('View').selectOption('all');
  await rowOf(page, 'Your export').getByRole('link').click();
  await page.getByRole('button', { name: 'Take it back' }).click();
  // Its text is where it was written, once, and nothing is being asked any more.
  await expect(dialog.getByLabel('Message')).toHaveValue('Your export is ready.');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await found();
  await page.waitForTimeout(1_500);
  expect(await conversations()).toHaveLength(0);

  // Taken back elsewhere: the page that asks is told.
  found = await loseAllAnswers(page, `**${s.base}/conversations`);
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('may have left');
  const [{ id }] = (await conversations()) as [{ id: string }];
  const { entries } = (await (await request.get(`${s.base}/conversations/${id}`)).json()) as { entries: { id: string; kind: string }[] };
  expect((await request.post(`${s.base}/conversations/${id}/replies/${entries.find(({ kind }) => kind === 'reply')!.id}/undo`)).status()).toBe(200);
  await found();
  await expect(dialog.getByRole('alert')).toContainText('Your message was taken back');
  await expect(dialog.getByLabel('Message')).toHaveValue('Your export is ready.');
  expect(await conversations()).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your export' })).toBeVisible();
  expect(await conversations()).toHaveLength(1);
  await ana.close();
});

test('a reply is taken back while its answer is slow, and too late is said', async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'slow');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('Did you get this?');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  let arrived = false;
  await page.route('**/replies', async (route) => {
    const answer = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 13_000));
    await route.fulfill({ response: answer });
    arrived = true;
  });
  await box(page).locator('input[type="file"]').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: PNG });
  await expect(box(page).getByRole('button', { name: 'Remove plan.png' })).toBeVisible();
  await reply(page).fill('Too early.');
  await send(page).click();
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect.poll(() => repliesIn(page, s, id), { timeout: 3_000 }).toBe(0);
  await expect(send(page)).toBeEnabled();
  await expect(reply(page)).toHaveValue('Too early.');
  await expect(box(page).getByRole('button', { name: 'Remove plan.png' })).toHaveCount(1);
  // Its late answer changes nothing.
  await expect.poll(() => arrived, { timeout: 15_000 }).toBe(true);
  await page.waitForTimeout(500);
  await expect(reply(page)).toHaveValue('Too early.');
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(0);
  expect(await repliesIn(page, s, id)).toBe(0);

  // Pressed in time, and at the server too late.
  await page.route('**/undo', async (route) => {
    await expect.poll(async () => (await ana.read(id)).entries.length, { timeout: 20_000 }).toBe(2);
    await route.continue();
  });
  await send(page).click();
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(page.getByText('That reply has left, and can no longer be taken back.')).toBeVisible({ timeout: 20_000 });
  await expect(reply(page)).toHaveValue('', { timeout: 15_000 });
  await expect(timeline(page).locator('[data-kind="reply"]')).toHaveCount(1);
  await ana.close();
});

test('the late answer about a first message that was taken back takes neither its text nor the next one', async ({ page, request, browser }) => {
  const s = await seed(request, 'opening-slow');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  await ana.open('Somebody else');
  await signIn(page);
  await page.goto(inbox(s));
  const dialog = page.getByRole('dialog');
  const subjects = async () => ((await (await request.get(`${s.base}/conversations?view=all`)).json()).conversations as { subject: string }[]).map(({ subject }) => subject);
  // Every request reaches Inlet at once. Its answer, or a refusal, comes when the test says.
  const held: ((refused?: boolean) => Promise<void>)[] = [];
  await page.route(`**${s.base}/conversations`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch();
    held.push((refused) => (refused ? route.fulfill({ status: 409, json: { error: { code: 'recipient_unreachable', message: 'A late refusal.' } } }) : route.fulfill({ response })));
  });
  const sendAndTakeBack = async (subject: string) => {
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Sending' })).toBeVisible();
    await page.keyboard.press('Escape');
    await rowOf(page, subject).getByRole('link').click();
    await page.getByRole('button', { name: 'Take it back' }).click();
    await expect(dialog.getByLabel('Message')).toHaveValue('It is ready.');
  };
  const textIsThere = async (subject: string) => {
    await page.waitForTimeout(500);
    await expect(dialog.getByLabel('Subject')).toHaveValue(subject);
    await expect(dialog.getByLabel('Message')).toHaveValue('It is ready.');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).toContain('It is ready.');
    await expect(page).not.toHaveURL(/conversation=/);
  };
  await page.getByLabel('View').selectOption('all');
  await page.getByRole('button', { name: 'Write to somebody' }).click();
  await dialog.getByLabel('User ID').fill('user_cleo');
  await dialog.getByLabel('Subject').fill('First');
  await dialog.getByLabel('Message').fill('It is ready.');
  await sendAndTakeBack('First');
  await held[0]!();
  await textIsThere('First');
  await sendAndTakeBack('First');
  await held[1]!(true);
  await textIsThere('First');

  // Corrected, and on its way when the answers about the two before it come.
  await sendAndTakeBack('First');
  await sendAndTakeBack('First');
  await dialog.getByLabel('Subject').fill('Corrected');
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => held.length).toBe(5);
  await held[2]!();
  await held[3]!(true);
  await textIsThere('Corrected');
  await expect(dialog.getByRole('button', { name: 'Sending' })).toBeVisible();
  await held[4]!();
  await expect(page.getByRole('heading', { name: 'Corrected' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect((await subjects()).toSorted()).toEqual(['Corrected', 'Somebody else']);
  await ana.close();
});

test('who signs in after another member sees nothing of theirs, and loses them nothing', async ({ request, browser }) => {
  const s = await seed(request, 'next');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  const page = await memberPage(browser, request, s, 'creator', 'Léa Martin');
  const max = await memberPage(browser, request, s, 'admin', 'Max Weber');
  await max.context().close();
  const members = (await (await request.get(`${s.base}/members`)).json()) as { displayName: string; email: string }[];
  const emailOf = (name: string) => members.find(({ displayName }) => displayName === name)!.email;
  const signInAs = async (name: string) => {
    await page.getByLabel('Email').fill(emailOf(name));
    await page.getByLabel('Password').fill('a-long-enough-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
  };
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page)).toContainText('A question');
  await page.request.post('/v1/auth/sign-out');
  await reply(page).fill('Of Léa alone');
  await page.getByRole('button', { name: 'Sign in again' }).click();
  // Whatever is drawn from here on is Max's.
  await page.evaluate(() => {
    new MutationObserver(() => document.body.textContent!.includes('A question') && sessionStorage.setItem('seen', '1')).observe(document.body, { childList: true, subtree: true });
  });
  await signInAs('Max Weber');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  expect(await page.evaluate(() => sessionStorage.getItem('seen'))).toBeNull();
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(reply(page)).toHaveValue('');
  await reply(page).fill('Of Max');
  await expect.poll(async () => (await viewed(page, s, id)).draft?.markdown).toBe('Of Max');
  await page.getByRole('button', { name: /^Account of/ }).click();
  await page.getByTestId('sign-out').click();
  await expect(page.getByLabel('Password')).toBeVisible();
  const kept = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  expect(kept).toContain('Of Léa alone');
  expect(kept).not.toContain('Of Max');

  await signInAs('Léa Martin');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(reply(page)).toHaveValue('Of Léa alone');

  // An invitation signs in too: whoever accepts one at this tab is somebody else.
  await page.request.post('/v1/auth/sign-out');
  const { token } = (await (await request.post(`${s.base}/invitations`, { data: { role: 'creator' } })).json()) as { token: string };
  await page.goto(`/invitations/${token}`);
  await page.getByLabel('Email').fill(`next-${Date.now()}@example.com`);
  await page.getByLabel('Password').fill('a-long-enough-password');
  await page.getByRole('button', { name: /accept|join|create/i }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(timeline(page)).toContainText('A question');
  await expect(reply(page)).toHaveValue('');
  await page.context().close();
  await ana.close();
});

test('signing in leads back to a page of Inlet alone', async ({ browser }) => {
  for (const address of ['//example.com', '///example.com/a', '/\\example.com']) {
    const page = await (await browser.newContext({ baseURL: E2E.baseUrl })).newPage();
    await page.goto(`${E2E.baseUrl}${address}`);
    await page.getByLabel('Email').fill(E2E.adminEmail);
    await page.getByLabel('Password').fill(E2E.adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Projects' }), address).toBeVisible();
    await page.context().close();
  }
});

test('a long name of a colleague gives way to the subject, and never hides that they write', async ({ page, request, browser }) => {
  const s = await seed(request, 'long-name');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('The export stops at page ten');
  const colleague = await memberPage(browser, request, s, 'creator', 'Maximiliane von Hohenlohe-Langenburg');
  await colleague.goto(inbox(s, `&conversation=${id}`));
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  const heading = page.getByRole('heading', { name: 'The export stops at page ten' });
  const writes = page.getByTestId('presence').getByText('is writing', { exact: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(async () => {
      await reply(colleague).pressSequentially('a');
      await expect(writes).toBeVisible({ timeout: 4_500 });
    }).toPass({ timeout: 15_000 });
    expect(await heading.evaluate((element) => element.scrollWidth <= element.clientWidth), `subject at ${width}`).toBe(width === 1280);
    const [subject, words, header] = await Promise.all([heading.boundingBox(), writes.boundingBox(), page.getByRole('region', { name: 'Conversation', exact: true }).boundingBox()]);
    expect(await writes.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(words!.x + words!.width).toBeLessThanOrEqual(header!.x + header!.width);
    expect(subject!.width, `subject at ${width}`).toBeGreaterThan(header!.width * 0.35);
  }
  await colleague.context().close();
  await ana.close();
});
