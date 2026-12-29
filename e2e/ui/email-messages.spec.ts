import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test';
import { Client } from 'pg';
import { blocksToMarkdown, markdownToBlocks, type Block } from '../../packages/shared/src/email/index';
import { diffLines, into, linesOfList, listOfLines, moveTo, outOf, sameValue, step } from '../../apps/web/src/lib/email-blocks';
import { E2E } from '../env';

/**
 * Messages of an email database in the browser (hub 8.1, EM-080 to EM-105, EM-400 to EM-442): a template written from nothing, published,
 * sent, followed and read again, through the real server and its worker on the test connection. The last test leaves a picture of each
 * screen in the output directory.
 */

test.use({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });

async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(E2E.adminEmail);
  await page.getByLabel('Password').fill(E2E.adminPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

type Answer = Record<string, any>;
type Seeded = { projectId: string; databaseId: string; request: APIRequestContext; api: (path: string, body?: unknown, method?: string) => Promise<Answer>; at: (search: string) => string };
async function seed(request: APIRequestContext, name: string): Promise<Seeded> {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `${name} ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const api: Seeded['api'] = async (path, body, method) => {
    const response = await request.fetch(`/v1/email-databases/${databaseId}${path}`, { method: method ?? (body === undefined ? 'GET' : 'POST'), ...(body === undefined ? {} : { data: body }) });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  return { projectId, databaseId, request, api, at: (search) => `/email-databases/${databaseId}?tab=messages${search}` };
}
async function as(browser: Browser, s: Seeded, role: 'viewer' | 'creator' | 'admin'): Promise<Page> {
  const { token } = await s.api('/invitations', { role });
  const guest = await browser.newContext({ baseURL: E2E.baseUrl, viewport: { width: 1440, height: 900 } });
  expect((await guest.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `${role}-${Date.now()}-${Math.random()}@example.com`, displayName: `A ${role}`, password: 'a-long-enough-password' } })).ok()).toBe(true);
  return guest.newPage();
}
const secretKey = async (s: Seeded): Promise<string> => (await (await s.request.post(`/v1/projects/${s.projectId}/credentials`, { data: { type: 'secret', label: 'e2e' } })).json()).secret;

const RECEIPT = (words = 'Order {{value.order}} is paid, {{first_name | "friend"}}.') => ({
  name: 'Receipt', key: 'receipt', purpose: 'transactional',
  content: { en: { format: 'blocks', subject: 'Receipt for {{value.order}}', preheader: 'Thank you', markdown: `# Thank you\n\n${words}\n\n[CTA: See it -> https://example.com/orders]` } },
  values: [{ key: 'order', type: 'string', required: true, example: 'A-1' }, { key: 'total', type: 'number', required: true, example: 12.5 }],
});
async function published(s: Seeded, body: Answer = RECEIPT()): Promise<Answer> {
  const made = await s.api('/templates', body);
  return (await s.api(`/templates/${made.id}/publish`, { revision: made.revision })).template;
}

const editor = (page: Page) => page.getByTestId('block-editor');
const block = (within: Locator, type: string) => within.locator(`[data-type="${type}"]`);
const saved = (page: Page) => expect(page.getByTestId('save-state')).toHaveText('Saved', { timeout: 15_000 });
const preview = (page: Page) => page.getByTestId('preview').frameLocator('iframe');
/** By the menu of the toolbar, or by the button at the end of a list. */
async function add(page: Page, kind: string, from: Locator = page.getByRole('toolbar', { name: 'Write in the message' }).getByRole('button', { name: 'Add a block' })) {
  await from.click();
  await page.getByRole('menuitem', { name: new RegExp(`^${kind}`) }).click();
  // It is added once the menu is gone, and the cursor is then in it.
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-block]') !== null)).toBe(true);
}
/** As a hand does: Chromium begins a drag only once the pointer has moved a little while it is down. */
async function drag(page: Page, from: Locator, to: Locator, y: number) {
  await to.scrollIntoViewIfNeeded();
  const [start, end] = [(await from.boundingBox())!, (await to.boundingBox())!];
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 20, start.y + 24, { steps: 4 });
  await page.mouse.move(end.x + 40, end.y + y, { steps: 8 });
  await page.mouse.up();
}
/** The end of a text, on every system. */
const toEnd = (field: Locator) => field.evaluate((one: HTMLTextAreaElement) => (one.focus(), one.setSelectionRange(one.value.length, one.value.length)));
const storedBlocks = async (s: Seeded, id: string, language = 'en'): Promise<Block[]> => (await s.api(`/templates/${id}`)).content[language].blocks;

// --- What the editor does to a body, without a page -------------------------------------------

test('moving blocks reaches every place, loses none and never puts one into itself', () => {
  const t = (text: string): Block => ({ type: 'text', text });
  const body: Block[] = [t('a'), { type: 'columns', left: [t('b')], right: [t('c'), t('d')] }, { type: 'condition', branches: [{ if: 'x', blocks: [t('e')] }], else: [t('f')] }, t('g')];
  const words = (blocks: Block[]) => JSON.stringify(blocks).match(/"text":"\w"/g)!.sort().join();
  // From the first place to the last, one step at a time, through every list on the way, and back.
  let [now, path] = [body, [0] as readonly (string | number)[]];
  const order: string[] = [];
  const where = (blocks: Block[], list: Block[] = blocks, at: (string | number)[] = []): (string | number)[] | null => {
    for (const [index, one] of list.entries()) {
      if (one.type === 'text' && one.text === 'a') return [...at, index];
      const parts: [Block[], (string | number)[]][] = one.type === 'columns' ? [[one.left, ['left']], [one.right, ['right']]] : one.type === 'condition' ? [[one.branches[0]!.blocks, ['branches', 0, 'blocks']], [one.else ?? [], ['else']]] : [];
      for (const [inner, step] of parts) { const found = where(blocks, inner, [...at, index, ...step]); if (found) return found; }
    }
    return null;
  };
  for (const by of [1, -1] as const) {
    for (let to = step(now, path, by); to; to = step(now, path, by)) {
      now = moveTo(now, path, to.list, to.index);
      expect(words(now)).toBe(words(body));
      path = where(now)!;
      order.push(path.join('.'));
      expect(order.length).toBeLessThan(40);
    }
  }
  expect(now).toEqual(body);
  // Over the columns as a whole it goes to what follows them, not into them; "Move into" is what enters.
  expect(order.slice(0, 2)).toEqual(['1', '2']);
  expect(into(body, [2])).toEqual({ list: [1, 'right'], index: 2 });
  const inside = moveTo(body, [0], [1, 'right'], 1);
  expect(inside[0]).toEqual({ type: 'columns', left: [t('b')], right: [t('c'), t('a'), t('d')] });
  expect(outOf(inside, [0, 'right', 1])).toEqual({ list: [], index: 1 });
  expect(moveTo(body, [1], [1, 'left'], 0)).toBe(body);
  expect(moveTo(body, [2], [1, 'left'], 1)[1]).toMatchObject({ left: [t('b'), body[2]] });

  const list: Extract<Block, { type: 'list' }> = { type: 'list', ordered: true, items: [{ text: 'One', items: { ordered: true, items: ['Two', 'Three'] } }, { text: 'Four' }] };
  expect(listOfLines(linesOfList(list), list)).toEqual(list);
  expect(listOfLines('One\n\n', list).items).toEqual([{ text: 'One' }]);
  expect(diffLines('a\nb\nc', 'a\nx\nc').map(({ kind, text }) => `${kind[0]}${text}`)).toEqual(['sa', 'rb', 'ax', 'sc']);
  expect(diffLines('', 'a')).toEqual([{ kind: 'added', text: 'a' }]);
  expect(sameValue({ a: 1, b: { c: 2, d: undefined } }, { b: { c: 2 }, a: 1, plainTextFor: 'x' })).toBe(true);
});

// --- Writing -----------------------------------------------------------------------------------

test('writes a template from nothing with every block, in two languages, publishes it, sends it and follows it to its content', async ({ page, request }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'Every block');
  await s.api('/contacts', { address: 'ada@example.com', firstName: 'Ada', attributes: { plan: 'pro' }, tags: { add: ['vip'] } });
  await signIn(page);
  // With a contact, the page opens on Messages.
  await page.goto(`/email-databases/${s.databaseId}`);
  await expect(page.getByRole('tab', { name: 'Messages' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('email-overview')).toContainText('Every message goes to the test connection, which delivers nothing.');
  await page.getByRole('tab', { name: 'Templates and media' }).click();
  await page.getByRole('link', { name: 'New template' }).first().click();
  // Nothing is created before it is asked for (EM-405).
  expect((await s.api('/templates')).templates).toHaveLength(0);
  await page.getByLabel('Name', { exact: true }).fill('Order shipped');
  await page.getByRole('button', { name: 'Create the template' }).click();
  const body = editor(page);
  await expect(body).toBeVisible();
  const id = new URL(page.url()).searchParams.get('open')!;

  await page.getByRole('textbox', { name: 'Subject' }).fill('Your order  is on its way');
  await page.getByRole('textbox', { name: 'Subject' }).evaluate((field: HTMLInputElement) => field.setSelectionRange(11, 11));
  await page.getByRole('button', { name: 'Add a tag to the subject' }).click();
  await page.getByRole('menuitem', { name: 'first_name' }).click();
  await expect(page.getByRole('textbox', { name: 'Subject' })).toHaveValue('Your order {{first_name}} is on its way');
  await page.getByRole('textbox', { name: 'Preheader' }).fill('It leaves today');

  await add(page, 'Heading');
  await page.keyboard.type('Good news');
  await block(body, 'heading').getByLabel('Size of the heading').selectOption({ label: 'Large' });
  await block(body, 'heading').getByRole('textbox', { name: 'Heading' }).click();
  await add(page, 'Text');
  await page.keyboard.type('It is packed. Read the terms first.');
  const words = block(body, 'text').first().getByRole('textbox', { name: 'Text' });
  await words.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(6, 12));
  await page.getByRole('button', { name: 'Bold' }).click();
  await words.evaluate((field: HTMLTextAreaElement) => { const at = field.value.indexOf('terms'); field.setSelectionRange(at, at + 5); });
  await page.getByRole('button', { name: 'Add a link' }).click();
  await page.getByLabel('Where it leads').fill('https://example.com/a (b)?x=1&y=2');
  await page.getByRole('checkbox', { name: 'Do not count its clicks' }).click();
  await page.getByRole('button', { name: 'Add the link' }).click();
  await expect(words).toHaveValue('It is **packed**. Read the [terms](<https://example.com/a (b)?x=1&y=2>){untracked} first.');
  await words.evaluate((field: HTMLTextAreaElement) => { const at = field.value.indexOf(' first.'); field.setSelectionRange(at, at + 6); });
  await page.getByRole('toolbar').getByRole('button', { name: 'Condition' }).click();
  await page.getByLabel('What to look at').selectOption('tag');
  await page.getByLabel('Compared with').fill('vip');
  await page.getByRole('button', { name: 'Add the condition' }).click();
  await expect(words).toHaveValue(/\{% if tag == "vip" %\} first\{% endif %\}\.$/);
  // Enter twice begins another paragraph, and Backspace in an empty one goes back.
  await toEnd(words);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(block(body, 'text')).toHaveCount(2);
  await page.keyboard.press('Backspace');
  await expect(block(body, 'text')).toHaveCount(1);
  await expect(words).toBeFocused();

  await add(page, 'Button');
  await page.getByLabel('Words on the button').fill('Follow it');
  await page.getByLabel('Where it leads').fill('https://example.com/track/{{value.order}}');
  await expect(block(body, 'button')).toContainText('its clicks are never counted');
  await add(page, 'List');
  await block(body, 'list').getByRole('textbox').fill('One hat\n  in blue\nTwo gloves');
  await add(page, 'Quote');
  await page.keyboard.type('Somebody said this');
  await add(page, 'Code');
  await page.keyboard.type('npm start');
  await add(page, 'Divider');
  await block(body, 'code').getByRole('textbox', { name: 'Code' }).click();
  await add(page, 'Space');
  await block(body, 'spacer').getByRole('spinbutton').fill('40');
  await add(page, 'Safe HTML');
  await page.keyboard.type('<p style="color:#555555">Small print</p>');
  await add(page, 'Hero');
  await block(body, 'hero').getByLabel('Title').fill('A hero');
  await block(body, 'hero').getByRole('button', { name: 'With a button' }).click();
  await block(body, 'hero').getByLabel('Words on the button').fill('Look');
  await block(body, 'hero').getByLabel('Where it leads').fill('https://example.com/hero');
  await add(page, 'Callout');
  await block(body, 'callout').getByRole('textbox', { name: 'Text' }).fill('Worth noticing');
  // A field that is in no block, so that what follows goes after the callout and not into it.
  await add(page, 'Two columns', body.getByRole('button', { name: 'Add a block', exact: true }).last());
  await block(body, 'columns').getByRole('group', { name: 'Left column' }).getByRole('textbox').fill('On the left');
  await block(body, 'columns').getByRole('group', { name: 'Right column' }).getByRole('textbox').fill('On the right');
  await add(page, 'Condition', body.getByRole('button', { name: 'Add a block', exact: true }).last());
  const condition = block(body, 'condition');
  await condition.getByRole('button', { name: 'Choose' }).click();
  await page.getByLabel('What to look at').selectOption('attr.plan');
  await page.getByLabel('Compared with').fill('pro');
  await page.getByRole('button', { name: 'Use this test' }).click();
  await expect(condition.getByLabel('Shown if')).toHaveValue('attr.plan == "pro"');
  await condition.getByRole('textbox', { name: 'Text' }).fill('For Pro');
  await condition.getByRole('button', { name: 'Something for everybody else' }).click();
  await condition.getByRole('group', { name: 'Shown otherwise' }).getByRole('textbox', { name: 'Text' }).fill('For everyone else');

  // A picture, by dropping it: its alternative text and that it is public come first.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');
  const files = await page.evaluateHandle((bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(bytes), (one) => one.charCodeAt(0))], 'hat.png', { type: 'image/png' }));
    return data;
  }, png.toString('base64'));
  await block(body, 'heading').dispatchEvent('dragover', { dataTransfer: files, clientY: -9999 });
  await block(body, 'heading').dispatchEvent('drop', { dataTransfer: files, clientY: -9999 });
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('The file becomes public');
  expect((await s.api('/media')).media).toHaveLength(0);
  await dialog.getByLabel('Alternative text').fill('A blue hat');
  await dialog.getByRole('button', { name: 'Add the picture' }).click();
  await expect(block(body, 'image').getByLabel('Alternative text')).toHaveValue('A blue hat');
  await expect(body.locator('[data-path]').first()).toHaveAttribute('data-type', 'image');

  // A tag of the request that is not declared is a mistake, shown at its block after the save; declared, it is gone.
  await expect(block(body, 'button').getByTestId('findings')).toContainText('value.order is not among the values this template expects');
  await page.getByRole('button', { name: 'Add a value' }).click();
  await expect(page.getByTestId('expected-values')).toContainText('Name each value.');
  await expect(page.getByTestId('save-state')).toContainText('Not saved');
  await page.getByTestId('expected-value').getByLabel('Name').fill('order');
  await page.getByTestId('expected-value').getByLabel('Example').fill('A-1');
  await saved(page);
  await expect(block(body, 'button').getByTestId('findings')).toHaveCount(0);

  // The other view and back: not a character differs, and the blocks are as they were typed.
  const before = await storedBlocks(s, id);
  expect(new Set(before.map((one) => one.type))).toEqual(new Set(['image', 'heading', 'text', 'button', 'list', 'quote', 'code', 'divider', 'spacer', 'html', 'hero', 'callout', 'columns', 'condition']));
  await page.getByRole('button', { name: 'Markdown' }).click();
  const source = page.getByRole('textbox', { name: 'Body in Markdown' });
  await expect(source).toHaveValue(blocksToMarkdown(before));
  expect(markdownToBlocks(await source.inputValue()).blocks).toEqual(before);
  await toEnd(source);
  await page.keyboard.type('\n\nThe last word.');
  await page.getByRole('button', { name: 'Blocks' }).click();
  await expect(block(body, 'text').last().getByRole('textbox')).toHaveValue('The last word.');
  await saved(page);
  expect(await storedBlocks(s, id)).toEqual([...before, { type: 'text', text: 'The last word.' }]);

  // The preview is the server's, for a sample, for a contact, in the dark, on a phone, as text and as source.
  await expect(preview(page).getByRole('heading', { name: 'Good news' })).toBeVisible();
  await expect(preview(page).getByText('For everyone else')).toBeVisible();
  await page.getByRole('button', { name: 'Show for a contact' }).click();
  await dialog.getByLabel('Their address').fill('ada@example.com');
  await dialog.getByRole('button', { name: 'Show it' }).click();
  await expect(preview(page).getByText('For Pro')).toBeVisible();
  await expect(page.getByTestId('message-heads')).toContainText('Your order Ada is on its way');
  const ground = () => preview(page).locator('body').evaluate((element) => getComputedStyle(element).backgroundColor);
  const light = await ground();
  await page.getByRole('button', { name: 'Dark' }).click();
  await expect.poll(ground).not.toBe(light);
  await page.getByRole('button', { name: 'Phone' }).click();
  expect(await page.getByTestId('preview').locator('iframe').evaluate((frame: HTMLIFrameElement) => [frame.offsetWidth, frame.getAttribute('sandbox')])).toEqual([390, '']);
  await page.getByRole('button', { name: 'Plain text' }).click();
  await expect(page.getByTestId('message-text')).toContainText('Follow it');
  await page.getByRole('button', { name: 'Source' }).click();
  await expect(page.getByTestId('message-source')).toContainText('<!doctype html');

  // A second language, from a copy, beside the first.
  await page.getByRole('button', { name: 'Add a language' }).click();
  await dialog.getByLabel('Language code').fill('fr');
  await expect(dialog).toContainText('French');
  await dialog.getByRole('button', { name: 'Add it' }).click();
  await expect(page.getByRole('textbox', { name: 'Subject' })).toHaveValue('Your order {{first_name}} is on its way');
  await page.getByRole('textbox', { name: 'Subject' }).fill('');
  await expect(page.getByTestId('completeness')).toContainText('French has no subject');
  await page.getByRole('button', { name: 'The English one', exact: true }).click();
  await expect(page.getByTestId('beside')).toContainText('Your order {{first_name}} is on its way');
  await page.getByRole('textbox', { name: 'Subject' }).fill('Votre commande part');
  await block(body, 'heading').getByRole('textbox', { name: 'Heading' }).fill('Bonne nouvelle');
  await expect(page.getByTestId('completeness')).toContainText('All 2 languages are complete');
  await saved(page);

  await page.getByRole('button', { name: 'Check the way it leaves' }).click();
  await expect(page.getByTestId('checks')).toContainText('This leaves through the test connection');

  // A test of what is on screen, before anything is published.
  await page.getByRole('button', { name: 'Send a test' }).click();
  await dialog.getByLabel('To').fill('delivered@test.inlet');
  await dialog.getByRole('button', { name: 'Send the test' }).click();
  await expect(dialog).toContainText('On its way to delivered@test.inlet');
  await dialog.getByRole('button', { name: 'Close' }).first().click();

  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(dialog).toContainText('This is its first version.');
  await dialog.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByText('Version 1 is published.')).toBeVisible();

  // Sent by hand, with its value typed: the example is never sent.
  await page.getByRole('tab', { name: 'Transactional' }).click();
  await page.getByRole('link', { name: 'Send a message' }).click();
  await page.getByLabel('To', { exact: true }).fill('ada@example.com');
  await page.getByRole('button', { name: 'Send to ada@example.com' }).click();
  await expect(page.getByRole('alert')).toContainText('order is required.');
  await page.getByLabel('order', { exact: true }).fill('B-7');
  await page.getByText('Language, labels and time').click();
  await page.getByLabel('Labels').fill('shipping');
  await page.getByRole('button', { name: 'Send to ada@example.com' }).click();
  const message = page.getByTestId('message-page');
  await expect(message.getByTestId('message-state')).toHaveText('Delivered', { timeout: 20_000 });
  await expect(message.getByTestId('message-timeline')).toContainText('Taken by the provider');
  await expect(message).toContainText('Asked by');
  const first = new URL(page.url()).searchParams.get('open')!;

  // Found again in the log by the address, which stays out of the address of the page.
  await page.getByRole('button', { name: 'Log', exact: true }).click();
  await page.getByLabel('Address, whole').fill('ADA@example.com');
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByTestId('message-row')).toHaveCount(1);
  expect(page.url()).not.toContain('example.com');
  await expect(page.getByTestId('message-row')).toContainText('Order shipped');
  await page.getByTestId('message-row').getByRole('link').click();

  // Its content is read on a press only, and shows nothing from elsewhere until asked.
  let read = false;
  page.on('request', (one) => { if (one.url().endsWith('/content')) read = true; });
  await expect(message.getByTestId('message-content')).toContainText('This is somebody’s mail');
  expect(read).toBe(false);
  await message.getByRole('button', { name: 'Open the message' }).click();
  const frame = message.frameLocator('iframe');
  await expect(frame.getByText('For Pro')).toBeVisible();
  await expect(frame.getByRole('link', { name: 'Follow it' })).toHaveAttribute('href', 'https://example.com/track/B-7');
  const picture = () => frame.getByRole('img', { name: 'A blue hat' }).evaluate((image: HTMLImageElement) => image.naturalWidth);
  expect(await picture()).toBe(0);
  await message.getByRole('button', { name: 'Load the pictures' }).click();
  await expect.poll(picture).toBeGreaterThan(0);

  // From the message to the contact and back, and once more.
  await message.getByTestId('message-contact').click();
  await expect(page.getByTestId('contact-page')).toContainText('Ada');
  await page.getByTestId('contact-timeline').getByRole('link', { name: /Your order Ada/ }).click();
  await message.getByRole('button', { name: 'Send again' }).click();
  await dialog.getByRole('button', { name: 'Send it again' }).click();
  await expect(message.getByRole('link', { name: 'The first message' })).toHaveAttribute('href', new RegExp(first));
  await expect(message.getByTestId('message-state')).toHaveText('Delivered', { timeout: 20_000 });

  // By label and by template, on the side of the test connection.
  await page.getByRole('tab', { name: 'Transactional' }).click();
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByTestId('reports-label').getByTestId('report-row')).toContainText('shipping');
  await page.getByTestId('reports-transactional').getByRole('link', { name: 'Order shipped' }).click();
  await expect(page.getByTestId('rate-delivery')).toContainText('2 of 2 accepted messages were delivered.');
});

test('writes, moves, duplicates, deletes and undoes with the keyboard alone', async ({ page, request }) => {
  // The menu is open before the first letter, and has followed the letters before it is told yes.
  const fromMenu = async (word: string) => {
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem').first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[role="menu"]') !== null)).toBe(true);
    await page.keyboard.type(word, { delay: 60 });
    await expect(page.getByRole('menuitem', { name: new RegExp(`^${word}`) }).first()).toBeFocused();
    await page.keyboard.press('Enter');
  };
  const s = await seed(request, 'Keyboard');
  const { id } = await s.api('/templates', { name: 'Keys', purpose: 'transactional' });
  await signIn(page);
  await page.goto(s.at(`&panel=templates&open=${id}`));
  const { keyboard } = page;
  const pick = async (kind: string) => {
    await keyboard.press('Enter');
    await expect(page.getByRole('menuitem').first()).toBeFocused();
    // As a person types: the menu follows from one letter to the next.
    await keyboard.type(kind, { delay: 60 });
    await expect(page.getByRole('menuitem', { name: new RegExp(`^${kind}`) })).toBeFocused();
    await keyboard.press('Enter');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.matches('[data-write]'))).toBe(true);
  };
  const order = () => editor(page).locator('[data-path]').evaluateAll((all) => all.map((one) => `${one.getAttribute('data-path')}:${one.getAttribute('data-type')}`));

  await page.getByRole('textbox', { name: 'Subject' }).focus();
  await keyboard.type('By keyboard');
  // To the toolbar, whose first button adds a block.
  for (let presses = 0; presses < 20 && (await page.evaluate(() => document.activeElement?.textContent)) !== 'Add a block'; presses += 1) await keyboard.press('Tab');
  await pick('Text');
  await keyboard.type('First words');
  await keyboard.press('ControlOrMeta+b');
  await keyboard.type('bold');
  await expect(editor(page).getByRole('textbox', { name: 'Text' })).toHaveValue('First words**bold**');
  await keyboard.press('ArrowRight');
  await keyboard.press('ArrowRight');
  await keyboard.press('Enter');
  await keyboard.press('Enter');
  await keyboard.type('Second');
  expect(await order()).toEqual(['blocks.0:text', 'blocks.1:text']);
  await keyboard.press('Alt+Shift+ArrowUp');
  await expect(editor(page).getByRole('textbox', { name: 'Text' }).first()).toHaveValue('Second');
  // Still in it: one goes on writing where one was.
  await keyboard.type(' first');
  await expect(editor(page).getByRole('textbox', { name: 'Text' }).first()).toHaveValue('Second first');

  // Into a callout and out of it, by its menu, which does what dragging does.
  await editor(page).getByRole('button', { name: 'Add a block', exact: true }).last().focus();
  await pick('Callout');
  expect(await order()).toEqual(['blocks.0:text', 'blocks.1:text', 'blocks.2:callout', 'blocks.2.blocks.0:text']);
  await editor(page).getByRole('button', { name: 'What to do with Text, block 2' }).focus();
  await fromMenu('Move down');
  await expect.poll(order).toEqual(['blocks.0:text', 'blocks.1:callout', 'blocks.1.blocks.0:text', 'blocks.2:text']);
  await editor(page).getByRole('button', { name: 'What to do with Text, block 3' }).focus();
  await fromMenu('Move into');
  await expect.poll(order).toEqual(['blocks.0:text', 'blocks.1:callout', 'blocks.1.blocks.0:text', 'blocks.1.blocks.1:text']);
  await expect(editor(page).getByRole('textbox', { name: 'Text' }).last()).toBeFocused();
  await keyboard.press('Alt+Shift+ArrowDown');
  await expect.poll(order).toEqual(['blocks.0:text', 'blocks.1:callout', 'blocks.1.blocks.0:text', 'blocks.2:text']);

  await editor(page).getByRole('button', { name: 'What to do with Text, block 3' }).focus();
  await fromMenu('Dup');
  await expect.poll(async () => (await order()).length).toBe(5);
  await editor(page).getByRole('button', { name: 'What to do with Callout, block 2' }).focus();
  await fromMenu('Del');
  await expect(editor(page).getByRole('status')).toContainText('Callout deleted.');
  await expect.poll(async () => (await order()).length).toBe(3);
  await expect(editor(page).getByRole('status').getByRole('button', { name: 'Undo' })).toBeFocused();
  await keyboard.press('Enter');
  await expect.poll(async () => (await order()).length).toBe(5);
  // Everything is taken back, not the deletion alone: the copy, the moves, the callout, then the words. And done again.
  for (const length of [4, 4, 4, 4, 2]) {
    await keyboard.press('ControlOrMeta+z');
    await expect.poll(async () => (await order()).length).toBe(length);
  }
  for (let presses = 0; presses < 5; presses += 1) await keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(async () => (await order()).length).toBe(5);
  await saved(page);
  expect(blocksToMarkdown(await storedBlocks(s, id))).toBe('Second first\n\n:::callout\n\\\n:::\n\nFirst words**bold**\n\nFirst words**bold**');
});

test('drags a block, cuts a text at the cursor, pastes paragraphs and pictures', async ({ page, request }) => {
  const s = await seed(request, 'Mouse');
  const { id } = await s.api('/templates', { name: 'Mouse', purpose: 'transactional', content: { en: { format: 'blocks', subject: 'Hello', markdown: '# One\n\nTwo and three\n\n:::columns\nLeft\n+++\nRight\n:::' } } });
  await signIn(page);
  await page.goto(s.at(`&panel=templates&open=${id}`));
  const body = editor(page);
  // The heading, dropped under the word of the right column.
  await expect(preview(page).getByText('Two and three')).toBeVisible();
  await drag(page, block(body, 'heading').getByTestId('drag-handle'), body.getByRole('group', { name: 'Right column' }).locator('[data-type="text"]'), 70);
  await expect(body.getByRole('group', { name: 'Right column' }).locator('[data-type="heading"]')).toHaveCount(1);
  await saved(page);
  expect(blocksToMarkdown(await storedBlocks(s, id))).toBe('Two and three\n\n:::columns\nLeft\n+++\nRight\n\n# One\n:::');
  // The columns cannot go into themselves.
  await drag(page, block(body, 'columns').getByTestId('drag-handle').first(), body.getByRole('group', { name: 'Left column' }).locator('[data-type="text"]'), 60);
  await expect(block(body, 'columns')).toHaveCount(1);

  const words = block(body, 'text').first().getByRole('textbox', { name: 'Text' });
  await words.evaluate((field: HTMLTextAreaElement) => (field.focus(), field.setSelectionRange(3, 3)));
  await add(page, 'Divider');
  await saved(page);
  expect(blocksToMarkdown((await storedBlocks(s, id)).slice(0, 3))).toBe('Two\n\n---\n\n and three');

  await words.click();
  await toEnd(words);
  await page.evaluate(() => navigator.clipboard.writeText('\n## Pasted\n\nA paragraph\n\n- one\n- two'));
  await page.keyboard.press('ControlOrMeta+v');
  await expect(block(body, 'list')).toHaveCount(1);
  await saved(page);
  expect(blocksToMarkdown((await storedBlocks(s, id)).slice(0, 4))).toBe('Two\n\n## Pasted\n\nA paragraph\n\n- one\n- two');
  // Taken back with the keys of the browser, a letter is a letter.
  await words.click();
  await page.keyboard.type('!');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(words).toHaveValue('Two');
});

test('two people write one template: the second is told, compares, and nothing is lost', async ({ page, request, browser }) => {
  const s = await seed(request, 'Conflict');
  const { id } = await s.api('/templates', { name: 'Shared', key: 'shared', purpose: 'transactional', content: { en: { format: 'blocks', subject: 'Hello', markdown: 'As it was.' } } });
  const other = await as(browser, s, 'creator');
  await signIn(page);
  await page.goto(s.at(`&panel=templates&open=${id}`));
  await other.goto(s.at(`&panel=templates&open=${id}`));
  const text = (on: Page) => editor(on).getByRole('textbox', { name: 'Text' });
  await expect(text(page)).toHaveValue('As it was.');
  await text(other).fill('Theirs.');
  await saved(other);
  await text(page).fill('Mine.');
  const conflict = page.getByTestId('conflict');
  await expect(conflict).toContainText('Somebody saved this template (A creator', { timeout: 10_000 });
  await expect(text(page)).toHaveValue('Mine.');
  // One writes far below the title: it is said in the corner too, with the way to the choice.
  await page.locator('[data-sonner-toast]').getByRole('button', { name: 'Choose' }).click();
  await expect(conflict).toBeFocused();
  // Leaving now would lose it: that is asked, whichever way one leaves.
  await page.getByRole('tab', { name: 'People' }).click();
  await expect(page.getByRole('dialog')).toContainText('Leave before it is saved?');
  await page.getByRole('button', { name: 'Stay here' }).click();
  await conflict.getByRole('button', { name: 'Compare' }).click();
  await expect(page.getByTestId('changes')).toContainText('Removed: Theirs.');
  await expect(page.getByTestId('changes')).toContainText('Added: Mine.');
  await page.getByRole('dialog').getByRole('button', { name: 'Keep mine as a copy' }).click();
  await expect(page.getByRole('heading', { name: 'Shared (copy)' })).toBeVisible();
  await expect(text(page)).toHaveValue('Mine.');
  expect(blocksToMarkdown(await storedBlocks(s, id))).toBe('Theirs.');

  // Again, and this time over theirs, on purpose.
  await page.goto(s.at(`&panel=templates&open=${id}`));
  await expect(text(page)).toHaveValue('Theirs.');
  await text(other).fill('Theirs again.');
  await saved(other);
  await text(page).fill('Mine after all.');
  await conflict.getByRole('button', { name: 'Replace theirs with mine' }).click();
  await saved(page);
  expect(blocksToMarkdown(await storedBlocks(s, id))).toBe('Mine after all.');
  // And the other way round: reading theirs, in the Markdown view too.
  await other.getByRole('button', { name: 'Markdown' }).click();
  await other.getByRole('textbox', { name: 'Body in Markdown' }).fill('Lost on purpose.');
  await other.getByTestId('conflict').getByRole('button', { name: 'Read theirs' }).click();
  await expect(text(other)).toHaveValue('Mine after all.');

  await other.context().close();
});

test('nothing typed is lost: left at once, on a slow network, with a server that is away and once the session has ended', async ({ page, request }) => {
  const s = await seed(request, 'Kept');
  const { id } = await s.api('/templates', { name: 'Kept', purpose: 'transactional', content: { en: { format: 'blocks', subject: 'Hello', markdown: 'One' } } });
  await page.clock.install();
  await signIn(page);
  const text = editor(page).getByRole('textbox', { name: 'Text' });
  const open = async () => (await page.goto(s.at(`&panel=templates&open=${id}`)), await expect(text).toBeVisible());
  const stored = async () => blocksToMarkdown(await storedBlocks(s, id));
  const corner = page.locator('[data-sonner-toast]');
  await open();

  // Leaving saves first. Nobody is asked about what a moment settles.
  await text.fill('Left at once');
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.getByLabel('Address, whole')).toBeVisible();
  expect(await stored()).toBe('Left at once');

  // A slow answer: asked, and gone on from by itself once it is there.
  await open();
  let answer = () => {};
  await page.route('**/templates/tpl_*', async (route) => {
    if (route.request().method() === 'PATCH') await new Promise<void>((resolve) => (answer = resolve));
    await route.continue();
  });
  await text.fill('Slowly');
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.getByRole('dialog')).toContainText('still on its way');
  answer();
  await expect(page.getByLabel('Address, whole')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await stored()).toBe('Slowly');
  await page.unroute('**/templates/tpl_*');

  // No answer: said beside the title and in the corner, and saved without a press once the network is back.
  await open();
  await page.route('**/templates/tpl_*', (route) => (route.request().method() === 'PATCH' ? route.abort() : route.continue()));
  await text.fill('While away');
  await expect(page.getByTestId('save-state')).toContainText('What you typed is still here');
  await expect(corner).toContainText('Not saved');
  await page.unroute('**/templates/tpl_*');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await saved(page);
  await expect(corner).toHaveCount(0);
  expect(await stored()).toBe('While away');

  // A night later the session has ended and the network comes back: the page stays, with what is on it.
  const cookies = await page.context().cookies();
  await page.context().clearCookies();
  await text.fill('The next morning');
  await expect(corner).toContainText('Your session has ended');
  await page.context().setOffline(true);
  await page.clock.fastForward('02:00');
  await page.context().setOffline(false);
  await expect(page.getByTestId('save-state')).toContainText('Your session has ended');
  await expect(text).toHaveValue('The next morning');
  // Signed in again in another tab, and back to this one.
  await page.context().addCookies(cookies);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await saved(page);
  expect(await stored()).toBe('The next morning');
});

test('what comes from Google Docs, Word and a web page keeps its headings, lists, links and marks, and can be taken back', async ({ page, request }) => {
  const s = await seed(request, 'Paste');
  const { id } = await s.api('/templates', { name: 'Paste', purpose: 'transactional', content: { en: { format: 'blocks', subject: 'Hello', markdown: 'Start here.' } } });
  await signIn(page);
  await page.goto(s.at(`&panel=templates&open=${id}`));
  const body = editor(page);
  /** As the browser gives it, without the cleaning of a page that writes to the clipboard. */
  const paste = (html: string, plain: string, picture = false) =>
    page.evaluate(([html, plain, picture]) => {
      const data = new DataTransfer();
      data.setData('text/html', html as string);
      data.setData('text/plain', plain as string);
      if (picture) data.items.add(new File([new Uint8Array(4)], 'image.png', { type: 'image/png' }));
      document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, [html, plain, picture] as const);
  const words = body.getByRole('textbox', { name: 'Text' }).first();
  const markdown = async () => (await saved(page), blocksToMarkdown(await storedBlocks(s, id)));

  await words.click();
  await words.evaluate((field: HTMLTextAreaElement) => field.select());
  await paste('<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><h1 dir="ltr"><span style="font-size:20pt;font-weight:400">Tideline 3 🎉</span></h1><p dir="ltr"><span style="font-weight:400">We rebuilt the </span><span style="font-weight:700">whole map</span><span style="font-weight:400">. Read </span><a href="https://example.com/notes?a=1&amp;b=2"><span>the notes</span></a><span style="font-style:italic"> today</span><span>, 5*3.</span></p><ul><li dir="ltr"><p dir="ltr"><span>Faster</span></p></li><ul><li dir="ltr"><p><span>On Android too</span></p></li></ul></ul><p><span><img src="https://lh7-rt.googleusercontent.com/docsz/x" width="600"></span></p></b>', 'Tideline 3 🎉\nWe rebuilt the whole map.');
  await expect(body.getByRole('status')).toContainText('3 blocks pasted. 1 picture did not come along');
  expect(await markdown()).toBe('# Tideline 3 🎉\n\nWe rebuilt the **whole map**. Read [the notes](https://example.com/notes?a=1&b=2) *today*, 5\\*3.\n\n- Faster\n  - On Android too');
  await body.getByRole('status').getByRole('button', { name: 'Undo' }).click();
  await expect(words).toHaveValue('Start here.');

  // Word sends a picture of the words beside them. The words are meant.
  await words.evaluate((field: HTMLTextAreaElement) => (field.focus(), field.select()));
  await paste("<html xmlns:o='urn:schemas-microsoft-com:office:office'><head><style>p{margin:0}</style></head><body><p class=MsoNormal>Dear <b>customer</b>,<o:p></o:p></p><p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><![if !supportLists]><span style='mso-list:Ignore'>1.<span>&nbsp;&nbsp;</span></span><![endif]>First<o:p></o:p></p><p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><![if !supportLists]><span style='mso-list:Ignore'>2.<span>&nbsp;&nbsp;</span></span><![endif]><a href='https://example.com/2'>Second</a></p></body></html>", 'Dear customer,\r\n1. First\r\n2. Second', true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await markdown()).toBe('Dear **customer**,\n\n1. First\n2. [Second](https://example.com/2)');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(words).toHaveValue('Start here.');

  // A few words go where the cursor is, and what a page hides or runs stays there.
  await words.evaluate((field: HTMLTextAreaElement) => (field.focus(), field.setSelectionRange(5, 5)));
  await paste('<span>by <a href="https://example.com/moon">the moon</a></span><a href="javascript:alert(1)"> now</a><script>alert(1)</script><span style="display:none">hidden</span>', 'by the moon now');
  await expect(words).toHaveValue('Startby [the moon](https://example.com/moon) now here.');
  // Code copied from an editor has colours and nothing else: its text is Markdown.
  await words.evaluate((field: HTMLTextAreaElement) => (field.focus(), field.select()));
  await paste('<div style="color:#fff"><div><span style="color:#569cd6"># Title</span></div><br><div><span>Words</span></div></div>', '# Title\n\nWords');
  expect(await markdown()).toBe('# Title\n\nWords');
});

test('blocks go where the cursor is, and every act is taken back, a case and its blocks included', async ({ page, request }) => {
  const s = await seed(request, 'Undo');
  const { id } = await s.api('/templates', { name: 'Undo', purpose: 'transactional', content: { en: { format: 'blocks', subject: 'Hello', markdown: 'One\n\n{% if first_name %}\nKnown\n{% else %}\nWritten with care\n{% endif %}' } }, values: [{ key: 'a', type: 'number', required: true, example: 1 }, { key: 'b', type: 'number', required: true, example: 22 }] });
  await signIn(page);
  await page.goto(s.at(`&panel=templates&open=${id}`));
  const body = editor(page);
  const types = () => body.locator('[data-path]').evaluateAll((all) => all.map((one) => one.getAttribute('data-type')).join());
  await block(body, 'text').first().getByRole('textbox').click();
  // A divider holds no text, and what is added next follows it all the same.
  await add(page, 'Divider');
  await add(page, 'Heading');
  await page.keyboard.type('What is new');
  // One line: Enter goes on with a paragraph.
  await page.keyboard.press('Enter');
  await page.keyboard.type('This is.');
  expect(await types()).toBe('text,divider,heading,text,condition,text,text');
  await block(body, 'condition').getByRole('button', { name: 'Nothing for everybody else' }).click();
  await expect(block(body, 'condition').getByRole('textbox', { name: 'Text' })).toHaveCount(1);
  await page.getByRole('toolbar', { name: 'Write in the message' }).getByRole('button', { name: 'Undo' }).click();
  await expect(block(body, 'condition').getByRole('group', { name: 'Shown otherwise' }).getByRole('textbox')).toHaveValue('Written with care');
  // It is kept while one reads the Markdown.
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  await page.getByRole('button', { name: 'Blocks', exact: true }).click();
  const undo = page.getByRole('toolbar', { name: 'Write in the message' }).getByRole('button', { name: 'Undo' });
  for (let presses = 0; presses < 10 && (await undo.isEnabled()); presses += 1) await undo.click();
  expect(await types()).toBe('text,condition,text,text');

  // The example of the value that is left is its own, and not that of the line that went.
  await page.getByRole('button', { name: 'Remove a', exact: true }).click();
  await expect(page.getByTestId('expected-value').getByLabel('Example')).toHaveValue('22');
  // A value the message reads is declared by a press, in a tag or in a test, and the words of a text are none.
  await block(body, 'text').first().getByRole('textbox').fill('Order {{value.order | "x"}}{% if value.b > 1 and value.gift %}!{% endif %} of value.html');
  await expect(page.getByTestId('values-read').getByRole('button')).toHaveText(['Add order', 'Add gift']);
  await page.getByRole('button', { name: 'Add order' }).click();
  await expect(page.getByTestId('expected-value').last().getByLabel('Name')).toHaveValue('order');
});

test('a page with nothing on it asks for words and reports no mistake', async ({ page, request }) => {
  const s = await seed(request, 'Blank');
  const { id } = await s.api('/templates', { name: 'Blank', purpose: 'transactional' });
  await signIn(page);
  await page.goto(s.at(`&panel=templates&open=${id}`));
  await expect(page.getByTestId('checks-card')).toContainText('Nothing is written yet.');
  await expect(page.getByTestId('completeness')).toHaveText('It needs a subject and a body.');
  await expect(page.getByTestId('findings')).toHaveCount(0);
  await page.getByRole('button', { name: /^Write here/ }).click();
  await page.keyboard.type('Hello');
  await expect(editor(page).getByRole('textbox', { name: 'Text' })).toHaveValue('Hello');
  await expect(page.getByTestId('findings').first()).toContainText('The subject is empty.');
  // The default language stands in for the others: without it, nobody receives anything.
  await page.getByRole('button', { name: 'Add a language' }).click();
  await page.getByRole('dialog').getByLabel('Language code').fill('ar');
  await page.getByRole('dialog').getByRole('button', { name: 'Add it' }).click();
  await expect(page.getByTestId('completeness')).toContainText('English, the default, has no subject. Nothing can be sent before');
});

test('a message sent by hand is shown as this person receives it', async ({ page, request }) => {
  const s = await seed(request, 'Recipient');
  await s.api('/contacts', { address: 'grace@example.com', firstName: 'Grace', language: 'fr' });
  const { content, ...receipt } = RECEIPT();
  await published(s, { ...receipt, content: { ...content, fr: { format: 'blocks', subject: 'Reçu {{value.order}}', preheader: 'Merci', markdown: 'Merci {{first_name | "à vous"}} ({{email}})' } } });
  await signIn(page);
  await page.goto(s.at('&panel=transactional&open=send'));
  await expect(page.getByTestId('shown-for')).toContainText('Ada Lovelace, a sample contact');
  await expect(preview(page).getByText('is paid, Ada.')).toBeVisible();
  await page.getByLabel('To', { exact: true }).fill('Grace@example.com');
  await expect(preview(page).getByText('Merci Grace (grace@example.com)')).toBeVisible();
  await page.getByLabel('To', { exact: true }).fill('nobody@example.com');
  await expect(preview(page).getByText('is paid, friend.')).toBeVisible();
  await expect(page.getByTestId('shown-for')).toContainText('of no contact');
  expect(page.url()).not.toContain('example.com');
});

test('versions are compared and restored, the key and the format changed on purpose, and the deletion says what uses it', async ({ page, request }) => {
  const s = await seed(request, 'Versions');
  const template = await published(s);
  await signIn(page);
  await page.goto(s.at(`&panel=templates&open=${template.id}`));
  const dialog = page.getByRole('dialog');
  await editor(page).getByRole('textbox', { name: 'Text' }).fill('Order {{value.order}} is paid. Thanks.');
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(dialog).toContainText('What changes since version 1');
  await expect(dialog.getByTestId('changes')).toContainText('Added: Order {{value.order}} is paid. Thanks.');
  await dialog.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByText('Version 2 published')).toBeVisible();

  await page.getByRole('link', { name: 'Versions', exact: true }).click();
  await page.getByRole('button', { name: 'Version 1' }).click();
  await expect(preview(page).getByText('Order A-1 is paid, Ada.')).toBeVisible();
  await expect(page.getByTestId('changes')).toContainText('Removed: Order {{value.order}} is paid, {{first_name');
  await page.getByRole('button', { name: 'Restore it' }).click();
  await dialog.getByRole('button', { name: 'Publish it again' }).click();
  await expect(page.getByRole('button', { name: 'Version 3' })).toContainText('from version 1');
  await page.getByRole('button', { name: 'Receipt', exact: true }).click();
  await expect(editor(page).getByRole('textbox', { name: 'Text' })).toHaveValue(/\{\{first_name/);

  await s.api('/messages', { to: 'delivered@test.inlet', template: 'receipt', values: { order: 'Z', total: 1 } });
  await page.reload();
  await page.getByRole('link', { name: 'Details' }).click();
  await page.getByLabel('Key').fill('invoice');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toContainText('requests that name receipt are refused');
  await dialog.getByRole('button', { name: 'Change the key' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  expect((await request.post(`/v1/email-databases/${s.databaseId}/messages`, { data: { to: 'a@b.example', template: 'receipt' } })).status()).toBe(404);

  await page.getByLabel('Written as').selectOption('text');
  await page.getByRole('button', { name: 'Change the format' }).click();
  await dialog.getByRole('button', { name: 'Change the format' }).click();
  await expect(page.getByRole('textbox', { name: 'Text of the message' })).toHaveValue(/# Thank you/);
  await page.getByRole('link', { name: 'Details' }).click();
  await page.getByLabel('Written as').selectOption('html');
  await page.getByRole('button', { name: 'Change the format' }).click();
  await expect(dialog).toContainText('The body is emptied');
  await dialog.getByRole('button', { name: 'Change the format' }).click();
  await page.getByRole('textbox', { name: 'HTML' }).fill('<p>Hello <script>alert(1)</script></p>');
  await expect(page.getByTestId('findings').filter({ hasText: 'script' })).toBeVisible();
  await page.getByRole('textbox', { name: 'HTML' }).fill('<p style="color:red">Order {{value.order}}</p>');
  await expect(preview(page).getByText('Order A-1')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Write the plain text by hand' }).click();
  await page.getByRole('textbox', { name: 'Plain text' }).fill('Order {{value.order}}, by hand');
  await saved(page);
  expect((await s.api(`/templates/${template.id}`)).content.en.plainText).toBe('Order {{value.order}}, by hand');

  await page.getByRole('link', { name: 'Details' }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog).toContainText('Last used');
  await expect(dialog.getByRole('button', { name: 'Delete the template' })).toBeDisabled();
  await dialog.getByLabel('Type invoice to confirm').fill('invoice');
  await dialog.getByRole('button', { name: 'Delete the template' }).click();
  await expect(page.getByText('No templates')).toBeVisible();
});

test('starters, brands and media: chosen, previewed before they are saved, and deleted knowingly', async ({ page, request }) => {
  const s = await seed(request, 'Brand');
  await signIn(page);
  await page.goto(s.at('&panel=templates&open=new-brand'));
  await page.getByLabel('Name', { exact: true }).fill('Tideline');
  await expect(preview(page).getByText('Tideline').first()).toBeVisible();
  // Every field shows at once, and nothing is stored.
  await page.getByLabel('Accent', { exact: true }).first().fill('#AA0055');
  // Asked by the locator, which asks again when the preview is drawn anew meanwhile.
  await expect(preview(page).locator('td', { has: page.getByRole('link', { name: 'A button' }) }).last()).toHaveCSS('background-color', 'rgb(170, 0, 85)');
  await page.getByLabel('Type', { exact: true }).selectOption('serif');
  await page.getByLabel('Corners').selectOption('round');
  await page.getByLabel('Logo or name').selectOption('center');
  await page.getByRole('button', { name: 'Add a link' }).click();
  await page.getByTestId('brand-link').getByRole('combobox').selectOption('github');
  await page.getByTestId('brand-link').getByRole('textbox').fill('https://github.com/example');
  await page.getByRole('button', { name: 'Add a text' }).click();
  await page.getByTestId('brand-footer').getByRole('textbox', { name: 'Text' }).fill('Made by the sea');
  await page.getByRole('switch', { name: 'Say that messages are sent with Inlet' }).click();
  await expect(preview(page).getByText('Made by the sea')).toBeVisible();
  await expect(preview(page).getByRole('link', { name: 'GitHub' })).toBeVisible();
  await expect(preview(page).getByText(/Inlet/)).toBeVisible();
  expect((await s.api('/brands')).brands).toHaveLength(0);

  // A logo, from the computer, through the library.
  await page.getByRole('button', { name: 'Choose the logo' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('dialog').getByRole('button', { name: 'From your computer' }).click();
  await (await chooser).setFiles({ name: 'mark <b>.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#a05"/></svg>') });
  await page.getByRole('dialog', { name: 'Add a picture' }).getByLabel('Alternative text').fill('Tideline, a wave');
  await page.getByRole('button', { name: 'Add the picture' }).click();
  await expect(preview(page).getByRole('img', { name: 'Tideline, a wave' })).toBeVisible();
  await page.getByRole('button', { name: 'Create the brand' }).click();
  await expect(page.getByText('Brand created.')).toBeVisible();
  const [brand] = (await s.api('/brands')).brands;
  expect(brand).toMatchObject({ name: 'Tideline', typeface: 'serif', cornerRadius: 'round', headerAlign: 'center', links: [{ kind: 'github', url: 'https://github.com/example' }], footerText: { en: 'Made by the sea' }, sentWithInlet: true });
  // Only what is changed is sent; leaving with a change asks.
  await page.getByLabel('Name', { exact: true }).fill('Tideline 2');
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.getByRole('dialog')).toContainText('What you changed in Tideline is lost.');
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await page.getByRole('button', { name: 'Save the brand' }).click();
  await expect(page.getByText('Brand saved.')).toBeVisible();

  // The file, its name as text, its uses, and what its deletion takes away.
  await page.goto(s.at('&panel=templates'));
  await page.getByLabel('Search the media by name or alternative text').fill('wave');
  await page.getByTestId('media-card').getByRole('link', { name: /mark/ }).click();
  await expect(page.getByTestId('media-uses')).toContainText('Tideline 2');
  await page.getByLabel('Alternative text').fill('A wave');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('dialog')).toContainText('It is used in Tideline 2');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete the file' }).click();
  await expect(page.getByTestId('media-card')).toContainText('No file yet.');

  // A starter, ready to send.
  await page.getByRole('link', { name: 'New template' }).first().click();
  await page.getByRole('radio', { name: /^Receipt/ }).click();
  await page.getByRole('button', { name: 'Create the template' }).click();
  await expect(page.getByTestId('template-page')).toContainText('Transactional');
  await expect(preview(page).getByText('Thank you, we received your payment')).toBeVisible();
  await expect(page.getByTestId('expected-value').first()).toBeVisible();
});

test('the code samples run as they are printed', async ({ page, request }) => {
  const s = await seed(request, 'Samples');
  await published(s);
  const key = await secretKey(s);
  await signIn(page);
  await page.goto(s.at('&panel=transactional'));
  await page.getByRole('link', { name: 'Code samples' }).click();
  await expect(page.getByTestId('key-sending')).toContainText('Key sending is off, and everything on this page works.');
  const env = { ...process.env, INLET_SECRET_KEY: key };
  const sent = JSON.parse(execFileSync('bash', ['-c', (await page.getByTestId('message-curl').textContent())!], { env, encoding: 'utf8' }));
  expect(sent).toMatchObject({ state: 'queued', unusedValues: [] });
  await page.getByRole('tab', { name: 'Node' }).first().click();
  // The same Idempotency-Key and the same body: the first answer, and no second message.
  await expect(page.getByText("export INLET_SECRET_KEY='…'")).toBeVisible();
  const again = execFileSync('node', ['--input-type=module', '-e', (await page.getByTestId('message-Node').textContent())!], { env, encoding: 'utf8' });
  expect(again).toContain(sent.id);
  const contact = JSON.parse(execFileSync('bash', ['-c', (await page.getByTestId('contact-curl').textContent())!], { env, encoding: 'utf8' }));
  expect(contact).toMatchObject({ outcome: 'created', contact: { address: 'ada@example.com', subscriptions: [{ listKey: 'product-updates', state: 'pending' }] } });
  await page.getByRole('tab', { name: 'Node' }).nth(1).click();
  expect(execFileSync('node', ['--input-type=module', '-e', (await page.getByTestId('contact-Node').textContent())!], { env, encoding: 'utf8' })).toContain('unchanged');
  // What they did, twice with the same eventId: on their timeline once.
  execFileSync('bash', ['-c', (await page.getByTestId('event-curl').textContent())!], { env });
  await page.getByRole('tab', { name: 'Node' }).last().click();
  execFileSync('node', ['--input-type=module', '-e', (await page.getByTestId('event-Node').textContent())!], { env });
  expect((await s.api(`/contacts/${contact.contact.id}/timeline`)).timeline.filter(({ kind }: { kind: string }) => kind === 'custom_event')).toHaveLength(1);
  await page.reload();
  await expect(page.getByTestId('labels')).toContainText('receipt');
  // And found by its own ID.
  await page.goto(s.at('&panel=log'));
  await page.getByLabel('Address, whole').fill(sent.id);
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByTestId('message-row')).toHaveCount(1);
});

test('a confirmation message is written, published and received, and asked of many with their number', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Confirmation');
  const { lists } = await s.api('/lists');
  await signIn(page);
  await page.goto(`/email-databases/${s.databaseId}?tab=people&panel=lists&open=${lists[0].id}`);
  await expect(page.getByTestId('confirmation-line')).toContainText('Inlet’s own words');
  await page.getByTestId('confirmation-line').getByRole('link', { name: 'Write it' }).click();
  const at = page.getByTestId('confirmation-page');
  await expect(at.getByTestId('completeness')).toContainText('All 18 languages are complete');
  await expect(preview(page).getByText('Product updates').first()).toBeVisible();
  // Without its link nobody could confirm: said at once, and never published.
  const button = block(editor(page), 'button').getByLabel('Where it leads');
  await button.fill('https://example.com');
  await expect(at).toContainText('nobody can confirm. It is missing in English.');
  await at.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByRole('dialog')).toContainText('It cannot be published yet');
  await page.getByRole('button', { name: 'Back to the draft' }).click();
  await button.fill('');
  await at.getByRole('toolbar').getByRole('button', { name: 'Tag' }).click();
  await page.getByRole('menuitem', { name: 'confirm_url' }).click();
  await expect(button).toHaveValue('{{confirm_url}}');
  await at.getByRole('textbox', { name: 'Subject' }).fill('One press left for {{list_name}}');
  await editor(page).getByRole('textbox', { name: 'Text' }).first().fill('Our own words.');
  await at.getByRole('button', { name: 'Publish' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByText('Whoever joins Product updates receives this from now on.')).toBeVisible();

  // Received: by one person added by hand, whose message is in the log with its link inert.
  await s.api('/contacts', { address: 'grace@example.com', subscriptions: [{ list: 'product-updates' }] });
  await page.goto(s.at('&panel=log'));
  await page.getByTestId('message-row').filter({ hasText: 'One press left for Product updates' }).getByRole('link').click();
  await page.getByRole('button', { name: 'Open the message' }).click();
  const frame = page.getByTestId('message-content').frameLocator('iframe');
  await expect(frame.getByText('Our own words.')).toBeVisible();
  await expect(frame.getByRole('link').first()).toHaveAttribute('href', /^https:\/\/preview\.invalid/);

  // In bulk: the button says how many would receive a message, which is not how many were chosen (EM-151).
  for (const name of ['one', 'two', 'three']) await s.api('/contacts', { address: `${name}@example.com`, tags: { add: ['old'] } });
  await page.goto(`/email-databases/${s.databaseId}?tab=people`);
  await page.getByTestId('contact-row').first().getByRole('checkbox').click();
  await page.getByRole('button', { name: /Select all/ }).click();
  await page.getByRole('button', { name: 'Change them' }).click();
  await page.getByRole('menuitem', { name: 'Subscribe to a list' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('List').selectOption({ label: 'Product updates' });
  await dialog.getByRole('radio', { name: 'Ask each of them to confirm' }).click();
  await expect(dialog.getByTestId('recipients')).toContainText('3 people would receive a message now, of 4 contacts chosen.');
  await dialog.getByRole('button', { name: 'Send to 3 people' }).click();
  await expect(dialog).toContainText('Finished.');
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  expect((await s.api('/messages/search', { sendingId: lists[0].id })).messages).toHaveLength(4);

  // And by an import, which says the number before it begins.
  await page.goto(`/email-databases/${s.databaseId}?tab=people&open=import&to=${lists[0].id}`);
  await page.getByRole('tab', { name: 'Paste rows' }).click();
  await page.getByRole('textbox').first().fill('address\nfour@example.com\nfive@example.com\none@example.com');
  await page.getByRole('button', { name: /^Read the/ }).click();
  await page.getByRole('radio', { name: 'Ask each of them to confirm' }).click();
  await page.getByRole('button', { name: 'Import 3 lines' }).click();
  await expect(dialog).toContainText('Send a message to 2 people?');
  await dialog.getByRole('button', { name: 'Import, and ask 2 people' }).click();
  await expect(page.getByTestId('import-page')).toContainText('Done', { timeout: 20_000 });
  await expect.poll(async () => (await s.api('/messages/search', { sendingId: lists[0].id })).messages.length).toBe(6);
});

test('what is hostile in names, values, files and HTML is shown and does nothing', async ({ page, request }) => {
  const s = await seed(request, 'Hostile');
  const bad = '<img src=x onerror="window.top.hacked=1">{{attr.plan}}';
  await s.api('/contacts', { address: 'mallory@example.com', firstName: bad, attributes: { plan: 'secret-plan' } });
  const outside: string[] = [];
  // What the policy of the frame stops never gets as far as this.
  await page.context().route(/elsewhere\.invalid/, (route) => (outside.push(route.request().url()), route.abort()));
  await published(s, { ...RECEIPT(), name: `Receipt ${bad}`, content: { en: { format: 'html', subject: 'For {{first_name}}', html: '<html><head><style>@import "https://elsewhere.invalid/a.css"; body{background:url(https://elsewhere.invalid/b.png)}</style></head><body><p>Hello {{first_name}} {{value.order}}</p><img src="https://elsewhere.invalid/c.png" alt="x"><a href="{{value.link}}" target="_top">Go</a></body></html>' } }, values: [{ key: 'order', type: 'string', required: true, example: 'x' }, { key: 'link', type: 'string', required: true, example: 'https://example.com' }] });
  const sent = await s.api('/messages', { to: 'mallory@example.com', template: 'receipt', values: { order: '<script>window.top.hacked=2</script>', link: 'https://elsewhere.invalid/leave' }, labels: ['<b>x</b>'] });
  await signIn(page);
  await page.goto(s.at(`&panel=log&open=${sent.id}`));
  await expect(page.getByTestId('message-state')).toHaveText('Delivered', { timeout: 20_000 });
  await expect(page.getByTestId('message-page')).toContainText(`For ${bad}`);
  await page.getByRole('button', { name: 'Open the message' }).click();
  const frame = page.getByTestId('message-content').frameLocator('iframe');
  await expect(frame.locator('p')).toHaveText(`Hello ${bad} <script>window.top.hacked=2</script>`);
  await frame.getByRole('link', { name: 'Go' }).click();
  await page.waitForTimeout(500);
  await expect(frame.locator('p')).toBeVisible();
  expect(page.url()).toContain(sent.id);
  expect(page.context().pages()).toHaveLength(1);
  expect(outside).toEqual([]);
  await page.goto(s.at('&panel=log'));
  await expect(page.getByTestId('message-row')).toContainText('<b>x</b>');
  await page.goto(s.at('&panel=templates'));
  await expect(page.getByTestId('template-row')).toContainText(bad);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
});

test('the log: a message that waits, one canceled, one that bounced, one nobody knows about, and the filters', async ({ page, request }) => {
  const s = await seed(request, 'Log');
  await published(s);
  const values = { order: 'A', total: 1 };
  const later = await s.api('/messages', { to: 'delivered@test.inlet', template: 'receipt', values, sendAt: new Date(Date.now() + 86_400_000).toISOString() });
  const bounced = await s.api('/messages', { to: 'bounced@test.inlet', template: 'receipt', values, labels: ['paid'] });
  const unknown = await s.api('/messages', { to: 'unknown@test.inlet', template: 'receipt', values });
  const secret = await s.api('/messages', { to: 'delivered@test.inlet', template: 'receipt', values, storeContent: false });
  await expect.poll(async () => (await s.api(`/messages/${unknown.id}`)).state, { timeout: 30_000 }).toBe('unknown');
  await expect.poll(async () => (await s.api(`/messages/${bounced.id}`)).state).toBe('bounced');
  await signIn(page);
  await page.goto(s.at(`&panel=log&open=${later.id}`));
  await expect(page.getByTestId('waiting-for')).toContainText('It waits: it leaves on');
  await page.getByRole('button', { name: 'Cancel it' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel the message' }).click();
  await expect(page.getByTestId('message-state')).toHaveText('Canceled, by your team');

  await page.goto(s.at(`&panel=log&open=${unknown.id}`));
  await page.getByRole('button', { name: 'Send again' }).click();
  await expect(page.getByRole('dialog')).toContainText('receives it twice');
  await page.getByRole('button', { name: 'Send it, they may receive it twice' }).click();
  await expect(page.getByRole('link', { name: 'The first message' })).toBeVisible();

  await page.goto(s.at(`&panel=log&open=${secret.id}`));
  await expect(page.getByTestId('message-content')).toContainText('asked not to keep it');
  await expect(page.getByRole('button', { name: 'Send again' })).toHaveCount(0);

  // EM-422: a message sent with a template leads to it, and one written by its request makes one.
  await page.goto(s.at(`&panel=log&open=${bounced.id}`));
  await expect(page.getByRole('button', { name: 'Save as a template' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open its template' }).click();
  await expect(page.getByRole('heading', { name: 'Receipt', exact: true })).toBeVisible();
  const inline = await s.api('/messages', { to: 'ada@example.com', content: { en: { subject: 'Seat {{value.seat}}', preheader: 'p', markdown: 'Your seat is {{value.seat}}.' } }, values: { seat: 'SEAT-OF-ADA' } });
  await page.goto(s.at(`&panel=log&open=${inline.id}`));
  await page.getByRole('button', { name: 'Save as a template' }).click();
  await expect(page.getByRole('dialog')).toContainText('Look for one before you publish');
  await page.screenshot({ path: test.info().outputPath('save-as-template.png'), animations: 'disabled' });
  await page.getByRole('dialog').getByLabel('Name').fill('Seat');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('expected-value').getByLabel('Name')).toHaveValue('seat');
  await expect(page.getByTestId('expected-value').getByLabel('Example')).toHaveValue('');
  await expect(page.locator('main')).not.toContainText('SEAT-OF-ADA');

  await page.goto(s.at('&panel=log'));
  await page.getByLabel('State', { exact: true }).selectOption({ label: 'Bounced' });
  await expect(page.getByTestId('message-row')).toHaveCount(1);
  expect(page.url()).toContain('state=bounced');
  await page.getByTestId('message-row').getByRole('link').click();
  // Nothing was delivered, and nobody is suppressed for it.
  await expect(page.getByTestId('message-page')).toContainText('On the test connection');
  await expect(page.getByTestId('message-page')).toContainText('It delivers nothing: nobody received this.');
  await expect(page.getByTestId('message-page')).not.toContainText('no more');
  await page.getByRole('button', { name: 'Log', exact: true }).click();
  await page.getByLabel('State', { exact: true }).selectOption('');
  await page.getByLabel('Label').selectOption('paid');
  await expect(page.getByTestId('message-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page.getByTestId('message-row')).toHaveCount(6);
});

test('an analytics profile and a crash report lead to the contact, for whoever may open it', async ({ page, request, browser }) => {
  const s = await seed(request, 'Profile');
  const { contact } = await s.api('/contacts', { address: 'ada@example.com', userId: 'user 1&x' });
  const found = await request.get(`/v1/projects/${s.projectId}/email-contacts?userId=${encodeURIComponent('user 1&x')}`);
  expect(await found.json()).toEqual({ contacts: [{ emailDatabaseId: s.databaseId, emailDatabaseName: 'Harbour mail', contactId: contact.id }] });
  // Somebody of another project learns nothing, not even that it exists.
  const stranger = await as(browser, await seed(request, 'Elsewhere'), 'admin');
  expect(await (await stranger.request.get(`/v1/projects/${s.projectId}/email-contacts?userId=${encodeURIComponent('user 1&x')}`)).json()).toEqual({ contacts: [] });
  await stranger.context().close();

  const key = (await (await request.post(`/v1/projects/${s.projectId}/credentials`, { data: { type: 'publishable', label: 'app' } })).json()).secret as string;
  const headers = { authorization: `Bearer ${key}` };
  const analytics = (await (await request.post(`/v1/projects/${s.projectId}/analytics-databases`, { data: { name: 'Usage', timezone: 'UTC' } })).json()).id as string;
  const event = { eventId: randomUUID(), timestamp: new Date().toISOString(), name: 'checkout', installationId: randomUUID(), platform: 'web', app: { version: '1.0' }, sdk: { name: 'inlet-sdk', version: '0.5.0' }, userId: 'user 1&x' };
  // A server just started answers 503 for two seconds after its event store becomes ready.
  await expect.poll(async () => (await request.post(`/v1/analytics-databases/${analytics}/batch`, { headers, data: { sentAt: new Date().toISOString(), events: [event] } })).status()).toBe(200);
  const crashes = (await (await request.post(`/v1/projects/${s.projectId}/crash-databases`, { data: { name: 'Crashes' } })).json()).id as string;
  const report = await request.post(`/v1/crash-databases/${crashes}/reports`, { headers, data: { eventId: randomUUID(), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.5.0' }, kind: 'exception', release: { version: '1.0' }, exception: { type: 'TypeError', message: 'boom', handled: false, frames: [] }, user: { id: 'user 1&x' } } });
  expect(report.ok(), await report.text()).toBe(true);
  await signIn(page);
  await expect.poll(async () => (await request.get(`/v1/analytics-databases/${analytics}/profiles/users/${encodeURIComponent('user 1&x')}`)).status()).toBe(200);
  await page.goto(`/analytics-databases/${analytics}?tab=users&user=${encodeURIComponent('user 1&x')}`);
  await page.getByRole('link', { name: 'Contact in Harbour mail' }).click();
  await expect(page.getByTestId('contact-page')).toContainText('ada@example.com');
  const group = (await (await request.get(`/v1/crash-databases/${crashes}/groups`)).json()).groups[0].id as string;
  await page.goto(`/crash-databases/${crashes}/groups/${group}`);
  await page.getByRole('row').filter({ hasText: 'user 1&x' }).getByRole('button').first().click();
  await expect(page.getByRole('link', { name: 'Contact in Harbour mail' })).toBeVisible();
});

test('a Viewer reads and a Creator writes, and an empty database opens on People', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'Roles');
  const template = await published(s);
  await signIn(page);
  await page.goto(`/email-databases/${s.databaseId}`);
  await expect(page.getByText('No contacts yet')).toBeVisible();
  await expect(page).toHaveURL(/tab=people/);

  const { id } = await s.api('/messages', { to: 'delivered@test.inlet', template: 'receipt', values: { order: 'A', total: 1 } });
  const viewer = await as(browser, s, 'viewer');
  await viewer.goto(s.at(''));
  await expect(viewer.getByTestId('email-overview')).toContainText('A Creator or Admin connects a mail provider.');
  await expect(viewer.getByTestId('setup-steps')).toHaveCount(0);
  await viewer.goto(s.at(`&panel=templates&open=${template.id}`));
  await expect(viewer.getByText('A Creator or Admin edits templates.')).toBeVisible();
  await expect(preview(viewer).getByText('Order A-1 is paid')).toBeVisible();
  await expect(viewer.getByRole('toolbar')).toHaveCount(0);
  for (const name of ['Publish', 'Send a test', 'Add a language', 'Add a value']) await expect(viewer.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(editor(viewer).getByRole('textbox', { name: 'Text' })).toBeDisabled();
  await viewer.goto(s.at(`&panel=log&open=${id}`));
  await viewer.getByRole('button', { name: 'Open the message' }).click();
  await expect(viewer.getByTestId('message-content').frameLocator('iframe').getByText('Order A is paid')).toBeVisible();
  await expect(viewer.getByRole('button', { name: 'Send again' })).toHaveCount(0);
  await viewer.goto(s.at('&panel=transactional&open=send'));
  await expect(viewer.getByText('A Creator or Admin sends messages')).toBeVisible();
  await viewer.goto(s.at('&panel=templates'));
  await expect(viewer.getByRole('link', { name: 'New template' })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: 'Add a file' })).toHaveCount(0);

  const creator = await as(browser, s, 'creator');
  await creator.goto(s.at(`&panel=templates&open=${template.id}`));
  await editor(creator).getByRole('textbox', { name: 'Text' }).fill('By a creator, {{value.order}}.');
  await creator.getByRole('button', { name: 'Publish', exact: true }).click();
  await creator.getByRole('dialog').getByRole('button', { name: 'Publish' }).click();
  await expect(creator.getByText('Version 2 published')).toBeVisible();
  for (const one of [viewer, creator]) await one.context().close();
});

// --- The screens ----------------------------------------------------------------------------------

test('figures of a range, compared, by stream and day, with what needs a person', async ({ page, request }) => {
  const s = await seed(request, 'Figures');
  await seedFigures(s);
  await signIn(page);
  await page.goto(s.at(''));
  const overview = page.getByTestId('email-overview');
  await expect(overview).toContainText('messages taken by the provider');
  await expect(page.getByTestId('rate-delivery')).toContainText(/of .* accepted messages were delivered/);
  await expect(page.getByTestId('rate-delivery')).toContainText('Before:');
  await expect(overview.getByRole('list', { name: 'Streams' })).toContainText('Marketing');
  await page.getByText('Every day in figures').click();
  await expect(page.getByTestId('stream-table').getByRole('row')).toHaveCount(31);
  await expect(page.getByTestId('overview-score')).toContainText('of 100');
  await expect(page.getByTestId('attention')).toContainText('news.example.com');
  await page.getByLabel('Range').selectOption('last7Days');
  await expect(page.getByTestId('stream-table').getByRole('row')).toHaveCount(8);
  await expect(page).toHaveURL(/range=last7Days/);
  await page.getByLabel('Range').selectOption('custom');
  // Typed digit by digit, a year passes through others, and a day after the last one takes it along: the page stays.
  await page.getByLabel('From', { exact: true }).fill('0202-12-01');
  await expect(overview).toBeVisible();
  await page.getByLabel('To', { exact: true }).fill('2026-12-05');
  await page.getByLabel('From', { exact: true }).fill('2026-12-09');
  await expect(page.getByLabel('To', { exact: true })).toHaveValue('2026-12-09');
  await expect(page).toHaveURL(/from=2026-12-09&until=2026-12-09/);
  await expect(overview).toBeVisible();
  await page.getByTestId('attention').getByRole('link', { name: 'Open its records' }).click();
  await expect(page.getByRole('heading', { name: 'news.example.com' })).toBeVisible();

  await page.goto(s.at('&panel=transactional'));
  await page.getByTestId('reports-transactional').getByRole('link', { name: 'Receipt' }).click();
  await expect(page.getByTestId('rate-delivery')).toContainText(/accepted messages were delivered/);
  await expect(page.getByTestId('report-page')).toContainText('By recipient domain');
  await expect(page.getByTestId('report-detail').or(page.getByTestId('no-event-store'))).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: /^CSV/ }).click();
  expect((await download).suggestedFilename()).toMatch(/\.csv$/);
});

/** Thirty days of counters, a score and a domain that waits, written as the worker writes them. Test connection apart, nothing real leaves a suite. */
async function seedFigures(s: Seeded): Promise<string> {
  const template = await published(s);
  const db = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await db.connect();
  try {
    for (let back = 0; back < 60; back += 1) {
      const day = new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
      for (const [stream, kind, sending, n] of [['transactional', 'transactional', template.id, 40 + ((back * 7) % 23)], ['marketing', 'issue', 'iss_e2e', back % 7 === 2 ? 220 : 0], ['service', 'campaign', 'cmp_e2e', back % 14 === 5 ? 60 : 0]] as const) {
        if (n === 0) continue;
        for (const [dimension, value] of [['total', ''], ['domain', 'gmail.com'], ['language', 'en'], ['sender_domain', 'mail.example.com']] as const) {
          await db.query(
            `insert into email_counters (email_database_id, sending_kind, sending_id, step, wave, variant, day, stream, on_test_connection, dimension, value, recipients, attempted, accepted, delivered, bounced_hard, complained, clicks, unsubscribed)
             values ($1, $2, $3, '', 0, '', $4, $5, false, $6, $7, $8, $8, $8, $9, $10, $11, $12, $13)`,
            [s.databaseId, kind, sending, day, stream, dimension, value, n, n - 2, back % 5 === 0 ? 1 : 0, back % 11 === 0 && stream === 'marketing' ? 1 : 0, Math.round(n / 9), stream === 'marketing' ? 2 : 0],
          );
        }
      }
    }
    await db.query(`insert into email_domains (id, email_database_id, connection_id, name, state, records, next_check_at) select 'edm_' || substr(md5($1), 1, 12), $1, id, 'news.example.com', 'pending', '[]', now() + interval '1 day' from email_connections where email_database_id = $1`, [s.databaseId]);
  } finally {
    await db.end();
  }
  return template.id;
}

test('every screen of Messages, in both themes, at 1440, 390 and 1920 pixels', async ({ page, request }) => {
  test.setTimeout(420_000);
  const s = await seed(request, 'Screens');
  const id = await seedFigures(s);
  const { contact } = await s.api('/contacts', { address: 'ada@example.com', firstName: 'Ada', attributes: { plan: 'pro' } });
  const [list] = (await s.api('/lists')).lists;
  const file = await (await request.post(`/v1/email-databases/${s.databaseId}/media`, { multipart: { alternativeText: 'A wave', file: { name: 'wave.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="240"><rect width="600" height="240" fill="#0b6e8a"/><circle cx="430" cy="100" r="60" fill="#f2a600"/></svg>') } } })).json();
  const brand = await s.api('/brands', { name: 'Tideline', logoMediaId: file.id, light: { accent: '#0B6E8A', background: '#EEF6F8', surface: '#FFFFFF', text: '#12262E' }, footerText: { en: 'Made by the sea' }, links: [{ kind: 'website', url: 'https://example.com' }] });
  const rich = await s.api('/templates', {
    name: 'Order shipped', purpose: 'transactional',
    content: {
      en: { format: 'blocks', subject: 'Your order {{value.order}} is on its way', preheader: 'It leaves today', markdown: `![A wave](${file.url})\n\n# Good news\n\nHello {{first_name | "there"}}, your order is **packed**.\n\n[CTA: Follow it -> https://example.com/track/{{value.order}}]\n\n:::callout\nIt arrives on Friday.\n:::\n\n:::columns\nLeft\n+++\nRight\n:::\n\n{% if attr.plan == "pro" %}\nThank you for being on Pro.\n{% else %}\nHave you seen Pro?\n{% endif %}\n\n- One hat\n- Two gloves\n\nA mistake: {{firstname}}` },
      fr: { format: 'blocks', subject: '', preheader: '', markdown: 'Bonjour' },
    },
    values: [{ key: 'order', type: 'string', required: true, example: 'A-1042' }],
  });
  const send = (body: Answer) => s.api('/messages', { template: 'receipt', values: { order: 'A-7', total: 3 }, labels: ['receipt'], ...body });
  const sent = await send({ to: 'ada@example.com' });
  const bounced = await send({ to: 'bounced@test.inlet' });
  await send({ to: 'delivered@test.inlet', sendAt: new Date(Date.now() + 3_600_000).toISOString() });
  await expect.poll(async () => (await s.api(`/messages/${bounced.id}`)).state, { timeout: 20_000 }).toBe('bounced');
  await signIn(page);
  const screens: [string, string][] = [
    ['overview', s.at('')], ['transactional', s.at('&panel=transactional')], ['transactional-test', s.at('&panel=transactional&test=true')], ['report', s.at(`&panel=transactional&open=report:${id}`)], ['send', s.at(`&panel=transactional&open=send&template=${id}`)], ['samples', s.at('&panel=transactional&open=samples')],
    ['templates', s.at('&panel=templates')], ['new-template', s.at('&panel=templates&open=new-template')], ['editor', s.at(`&panel=templates&open=${rich.id}`)], ['versions', s.at(`&panel=templates&open=${id}&on=versions`)], ['details', s.at(`&panel=templates&open=${id}&on=details`)],
    ['brand', s.at(`&panel=templates&open=${brand.id}`)], ['media', s.at(`&panel=templates&open=${file.id}`)], ['log', s.at('&panel=log')], ['message', s.at(`&panel=log&open=${sent.id}`)], ['bounced', s.at(`&panel=log&open=${bounced.id}`)],
    ['confirmation', `/email-databases/${s.databaseId}?tab=people&panel=lists&open=${list.id}&on=confirmation`], ['list', `/email-databases/${s.databaseId}?tab=people&panel=lists&open=${list.id}`], ['contact', `/email-databases/${s.databaseId}?tab=people&open=${contact.id}`],
  ];
  for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [1920, 'light']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const [name, address] of screens) {
      await page.goto(address);
      await page.waitForLoadState('networkidle');
      if (name === 'message') await page.getByRole('button', { name: 'Open the message' }).click();
      await expect(page.locator('main [data-slot="skeleton"], main .animate-pulse')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} at ${width}`).toBeLessThanOrEqual(0);
      const unnamed = await page.evaluate(() =>
        [...document.querySelectorAll('main input:not([type=file]), main select, main textarea, main button, main iframe')]
          .filter((one) => !(one as HTMLInputElement).labels?.length && !one.getAttribute('aria-label') && !one.getAttribute('aria-labelledby') && !one.getAttribute('title') && !one.textContent?.trim() && !one.hasAttribute('aria-hidden'))
          .map((one) => one.outerHTML.slice(0, 200)),
      );
      expect(unnamed, name).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}.png`), fullPage: true, animations: 'disabled' });
    }
  }
});
