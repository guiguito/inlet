import { expect, test, type Page } from '@playwright/test';
import { Client } from 'pg';
import { wordsFor } from '@inlet/shared/email';
import { confirmSecret, linkPath, writeLinkToken, type LinkPurpose } from '../../apps/api/src/services/email/public-tokens.js';
import { addressHash } from '../../apps/api/src/services/email/suppressions.js';
import { E2E } from '../env';

/**
 * The public pages of messages (Email PRD 5.8, EM-035, EM-040 to EM-046, section 11) as a reader has them: on a
 * telephone, without JavaScript, in English, French and Arabic, against the running server. Each page leaves a
 * picture in `test-results-<slot>/`.
 */
test.use({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });

const SHOTS = process.env.INLET_TEST_SLOT ? `test-results-${process.env.INLET_TEST_SLOT}` : 'test-results';

/** What a tool such as axe would look for, on pages this small: names, contrast, sizes, order and overflow (WCAG 2.2 AA). */
async function accessible(page: Page, name: string): Promise<void> {
  const problems = await page.evaluate(() => {
    const found: string[] = [];
    const channels = (text: string) => (text.match(/[\d.]+/g) ?? []).map(Number);
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const rgb = (text: string): number[] => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = text;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data];
    };
    const light = (color: number[]) => color.slice(0, 3).map((part) => part / 255).map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4)).reduce((sum, part, i) => sum + part * [0.2126, 0.7152, 0.0722][i]!, 0);
    const ratio = (a: number[], b: number[]) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
    const behind = (element: Element): number[] => {
      for (let one: Element | null = element; one; one = one.parentElement) {
        const color = getComputedStyle(one).backgroundColor;
        if (channels(color)[3] !== 0) return rgb(color);
      }
      return [255, 255, 255];
    };
    if (!document.documentElement.lang || !document.documentElement.dir) found.push('no language or direction');
    if (!document.title || document.querySelectorAll('h1').length !== 1 || !document.querySelector('main')) found.push('no title, main or single h1');
    if (document.documentElement.scrollWidth > innerWidth) found.push(`scrolls sideways: ${document.documentElement.scrollWidth}`);
    for (const element of document.querySelectorAll('body *')) {
      const own = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim());
      if (!own || element.closest('option,select')) continue;
      const style = getComputedStyle(element);
      let opacity = 1;
      for (let one: Element | null = element; one; one = one.parentElement) opacity *= Number(getComputedStyle(one).opacity);
      const back = behind(element);
      const ink = rgb(style.color).map((part, i) => part * opacity + (back[i] ?? 255) * (1 - opacity));
      if (ratio(ink, back) < 4.5) found.push(`contrast ${ratio(ink, back).toFixed(2)}: ${element.textContent!.trim().slice(0, 40)}`);
    }
    for (const control of document.querySelectorAll<HTMLInputElement>('input:not([type=hidden]),select,button,a')) {
      const label = control.labels?.[0]?.textContent ?? control.textContent;
      if (!label?.trim()) found.push(`without a name: ${control.outerHTML.slice(0, 80)}`);
      const area = (control.closest('label.choice') ?? control).getBoundingClientRect();
      if (area.height < 24) found.push(`too small: ${control.outerHTML.slice(0, 80)}`);
    }
    for (const group of document.querySelectorAll('fieldset')) if (!group.querySelector('legend')?.textContent) found.push('a group without a legend');
    return found;
  });
  expect(problems, name).toEqual([]);
}

test('a reader confirms, chooses, leaves and comes back, in three languages, without a script', async ({ page, playwright }) => {
  const api = await playwright.request.newContext({ baseURL: E2E.baseUrl });
  expect((await api.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } })).status()).toBe(200);
  const projectId = (await (await api.post('/v1/projects', { data: { name: `Pages ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await api.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour' } })).json()).id as string;
  const at = (path: string) => `/v1/email-databases/${databaseId}${path}`;
  // Colours that are just readable on the card, and not on what surrounds it.
  const brand = await (await api.post(at('/brands'), { data: { name: 'Harbour Notes', light: { accent: '#0F766E', background: '#10201D', surface: '#FFFFFF', text: '#667085' }, dark: { accent: '#5EEAD4', background: '#0B1211', surface: '#141D1B', text: '#E6EFED' }, cornerRadius: 'round' } })).json();
  const sql = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await sql.connect();
  const database = { id: databaseId, signingSecret: (await sql.query('select signing_secret from email_databases where id = $1', [databaseId])).rows[0].signing_secret as string };
  await sql.query('update email_senders set brand_id = $1, from_name = $2 where email_database_id = $3', [brand.id, 'Harbour', databaseId]);

  const [updates] = (await (await api.get(at('/lists'))).json()).lists;
  await api.patch(at(`/lists/${updates.id}`), { data: { description: 'What is new in the product, about twice a month.', translations: { fr: { name: 'Nouveautés du produit', description: 'Ce qui change dans le produit, environ deux fois par mois.' }, ar: { name: 'أخبار المنتج', description: 'ما الجديد في المنتج، مرتين في الشهر تقريبًا.' } } } });
  const notes = await (await api.post(at('/lists'), { data: { name: 'Harbour Notes', description: 'A letter on the first Thursday of the month.', public: true, translations: { fr: { name: 'Le journal du port', description: 'Une lettre, le premier jeudi du mois.' } } } })).json();
  const beta = await (await api.post(at('/lists'), { data: { name: 'Beta testers' } })).json();

  for (const [language, address] of [['en', 'ada@example.com'], ['fr', 'zoe@example.com'], ['ar', 'layla@example.com']] as const) {
    const { words } = wordsFor(language);
    const shot = async (name: string) => {
      await accessible(page, `${language} ${name}`);
      await page.screenshot({ path: `${SHOTS}/email-${name}-${language}-390.png`, fullPage: true });
    };
    const written = await (await api.post(at('/contacts'), { data: { address, language, subscriptions: [{ list: beta.id, consent: 'Asked by mail' }, { list: updates.id }] } })).json();
    const contactId = written.contact.id as string;
    const link = (purpose: LinkPurpose, listId: string) => linkPath(purpose, writeLinkToken(database, purpose, { contactId, addressHash: addressHash(database, { key: address }), listId, sendingId: null, messageId: null, test: false }));
    const states = async () => Object.fromEntries((await (await api.get(at(`/contacts/${contactId}`))).json()).subscriptions.map((one: { listId: string; state: string }) => [one.listId, one.state]));

    // Confirm, by a press. The message left by the server's own queue.
    const [{ id: messageId }] = (await (await api.post(at('/messages/search'), { data: { address } })).json()).messages;
    await page.goto(`/e/c/${confirmSecret(database, messageId)}`);
    await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
    await shot('confirm');
    expect((await states())[updates.id]).toBe('pending');
    await page.getByRole('button', { name: words.confirmationPage.button, exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(words.confirmationPage.doneTitle);
    await shot('confirmed');
    expect((await states())[updates.id]).toBe('subscribed');

    // To the preference centre: join one, a new name, a pause, by keyboard as much as by finger.
    await page.getByRole('link', { name: words.unsubscribePage.managePreferences }).click();
    await shot('preferences');
    await page.getByRole('checkbox').nth(1).check();
    await page.getByLabel(words.preferencesPage.firstName).fill('Zoé');
    await page.getByLabel(words.preferencesPage.pause30).check();
    await page.getByLabel(words.preferencesPage.trackingRefuse, { exact: true }).check();
    await page.getByRole('button', { name: words.preferencesPage.save, exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toHaveText(words.preferencesPage.saved);
    await shot('preferences-saved');
    expect(await states()).toEqual({ [updates.id]: 'subscribed', [notes.id]: 'subscribed', [beta.id]: 'subscribed' });
    expect(await (await api.get(at(`/contacts/${contactId}`))).json()).toMatchObject({ firstName: 'Zoé', language });

    // Leave one list, say why, undo, then leave everything.
    await page.goto(link('unsubscribe', updates.id));
    await shot('unsubscribe');
    await page.getByRole('button', { name: words.unsubscribePage.button, exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(words.unsubscribePage.doneTitle);
    await shot('unsubscribed');
    expect((await states())[updates.id]).toBe('unsubscribed');
    await page.getByLabel(words.unsubscribePage.reasons.tooMany).check();
    await page.getByRole('button', { name: words.unsubscribePage.reasonSend, exact: true }).click();
    await expect(page.getByRole('status')).toHaveText(words.unsubscribePage.reasonThanks);
    await page.getByRole('button', { name: words.unsubscribePage.undo, exact: true }).click();
    await shot('undone');
    expect((await states())[updates.id]).toBe('subscribed');
    await page.goto(link('preferences', updates.id));
    await page.getByRole('button', { name: words.preferencesPage.leaveAllButton }).click();
    await shot('left-everything');
    expect(new Set(Object.values(await states()))).toEqual(new Set(['unsubscribed']));
    await page.getByRole('button', { name: words.unsubscribePage.undo, exact: true }).click();
    expect(new Set(Object.values(await states()))).toEqual(new Set(['subscribed']));
    expect(await page.context().cookies()).toEqual([]);
  }

  await page.goto('/e/u/not-a-link');
  await accessible(page, 'invalid');
  await page.screenshot({ path: `${SHOTS}/email-invalid-390.png`, fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(linkPath('preferences', writeLinkToken(database, 'preferences', { contactId: null, addressHash: addressHash(database, { key: 'ada@example.com' }), listId: updates.id, sendingId: null, messageId: null, test: false })));
  await accessible(page, 'dark');
  await page.screenshot({ path: `${SHOTS}/email-preferences-dark-1280.png`, fullPage: true });
  await sql.end();
  await api.dispose();
});

test('another site can neither frame a page nor post its form without the link', async ({ page, baseURL }) => {
  await page.setContent(`<iframe src="${baseURL}/e/u/anything" title="framed"></iframe><form method="post" action="${baseURL}/e/p/guess"><input name="act" value="leave"><button>Win a prize</button></form>`);
  await expect.poll(() => page.frames()[1]?.url()).toMatch(/^chrome-error:/);
  await page.getByRole('button', { name: 'Win a prize' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('This link is not valid.');
});
