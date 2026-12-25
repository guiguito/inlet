import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type APIRequestContext, type Frame, type Page } from '@playwright/test';
import { Client } from 'pg';
import { fillWords, wordsFor } from '@inlet/shared/email';
import { confirmSecret } from '../../apps/api/src/services/email/public-tokens.js';
import { E2E } from '../env';

/**
 * The public pages of a newsletter (Email Newsletters EM-460 to EM-463, EM-461) as a visitor has them: on a telephone, without JavaScript, in English, French and
 * Arabic, in both themes, against the running server. Each page leaves a picture in `test-results-<slot>/`.
 */
test.use({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });

const SHOTS = process.env.INLET_TEST_SLOT ? `test-results-${process.env.INLET_TEST_SLOT}` : 'test-results';
const LANGUAGES = ['en', 'fr', 'ar'] as const;

/** Names, contrast, sizes, overflow and order, on pages this small (WCAG 2.2 AA). */
async function accessible(page: Page | Frame, name: string): Promise<void> {
  const problems = await page.evaluate(() => {
    const found: string[] = [];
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
        const color = rgb(getComputedStyle(one).backgroundColor);
        if (color[3] !== 0) return color;
      }
      return [255, 255, 255];
    };
    if (!document.documentElement.lang || !document.documentElement.dir) found.push('no language or direction');
    if (!document.title || document.querySelectorAll('h1').length !== 1 || !document.querySelector('main')) found.push('no title, main or single h1');
    if (document.documentElement.scrollWidth > innerWidth) found.push(`scrolls sideways: ${document.documentElement.scrollWidth}`);
    for (const element of document.querySelectorAll('body *:not([aria-hidden=true] *)')) {
      const own = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim());
      if (!own || element.closest('option,select,script')) continue;
      const contrast = ratio(rgb(getComputedStyle(element).color), behind(element));
      if (contrast < 4.5) found.push(`contrast ${contrast.toFixed(2)}: ${element.textContent!.trim().slice(0, 40)}`);
    }
    for (const control of document.querySelectorAll<HTMLInputElement>('input:not([type=hidden]),select,button,a')) {
      if (control.closest('[aria-hidden=true]')) {
        if (control.tabIndex >= 0) found.push('the field for programs is met by the keyboard');
        continue;
      }
      if (!(control.labels?.[0]?.textContent ?? control.textContent)?.trim()) found.push(`without a name: ${control.outerHTML.slice(0, 80)}`);
      if ((control.closest('label.choice') ?? control).getBoundingClientRect().height < 24) found.push(`too small: ${control.outerHTML.slice(0, 80)}`);
    }
    return found;
  });
  expect(problems, name).toEqual([]);
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Made = { databaseId: string; api: APIRequestContext; at: (path: string) => string; newsletter: Json; change: (more: Json) => Promise<void>; slug: string };

async function newsletter(playwright: { request: { newContext: (options: { baseURL: string }) => Promise<APIRequestContext> } }): Promise<Made> {
  const api = await playwright.request.newContext({ baseURL: E2E.baseUrl });
  expect((await api.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } })).status()).toBe(200);
  const projectId = (await (await api.post('/v1/projects', { data: { name: `Newsletters ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await api.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour' } })).json()).id as string;
  const at = (path: string) => `/v1/email-databases/${databaseId}${path}`;
  const brand = await (await api.post(at('/brands'), { data: { name: 'Harbour Notes', light: { accent: '#0F766E', background: '#E9F1EF', surface: '#FFFFFF', text: '#16302B' }, dark: { accent: '#5EEAD4', background: '#0B1211', surface: '#141D1B', text: '#E6EFED' }, cornerRadius: 'round' } })).json();
  const slug = `harbour-${Date.now()}`;
  let made: Json = await (await api.post(at('/newsletters'), { data: {
    name: 'Harbour Notes', slug, brandId: brand.id, description: 'A letter on the first Thursday of the month: the tides, the boats and who came in.', languages: ['en', 'fr', 'ar'], asks: { firstName: true, language: true, trackingConsent: true }, pages: { readerCount: true },
    words: { fr: { headline: 'Le journal du port', description: 'Une lettre, le premier jeudi du mois : les marées, les bateaux et qui est arrivé.' }, ar: { headline: 'رسائل الميناء', description: 'رسالة في أول خميس من كل شهر: المد والجزر والقوارب ومن وصل.' } },
  } })).json();
  const change = async (more: Json) => {
    const answer = await api.patch(at(`/newsletters/${made.id}`), { data: { revision: made.revision, ...more } });
    expect(answer.status(), await answer.text()).toBe(200);
    made = await answer.json();
  };
  for (const name of ['What the spring tide left on the slipway', 'Two new moorings, and the old crane']) {
    const issue = await (await api.post(at(`/newsletters/${made.id}/issues`), { data: { name, content: { en: { format: 'blocks', subject: name, preheader: '', blocks: [{ type: 'text', text: 'Hello.' }] } } } })).json();
    expect((await api.post(at(`/issues/${issue.id}/publish-web`), { data: { revision: issue.revision } })).status()).toBe(200);
  }
  await api.post(at('/contacts'), { data: { address: 'reader@example.com', subscriptions: [{ list: made.listId, consent: 'At the counter' }] } });
  return { databaseId, api, at, newsletter: made, change, slug };
}

for (const theme of ['light', 'dark'] as const) {
  test(`a visitor subscribes on the page and in the embed, in three languages, without a script, in the ${theme} theme`, async ({ page, playwright }) => {
    const { databaseId, api, at, slug } = await newsletter(playwright);
    const sql = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
    await sql.connect();
    const signingSecret = (await sql.query('select signing_secret from email_databases where id = $1', [databaseId])).rows[0].signing_secret as string;
    await sql.end();
    await page.emulateMedia({ colorScheme: theme });
    for (const language of LANGUAGES) {
      const { subscribePage: w, preferencesPage: p } = wordsFor(language).words;
      for (const where of ['page', 'embed'] as const) {
        const shot = async (name: string) => {
          await accessible(page, `${language} ${where} ${name}`);
          await page.screenshot({ path: `${SHOTS}/email-subscribe-${where}-${name}-${language}-${theme}-390.png`, fullPage: true });
        };
        await page.goto(`/n/${slug}${where === 'embed' ? '/embed' : ''}?language=${language}`);
        await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await expect(page.getByLabel(p.language)).toHaveValue(language);
        await shot('form');

        const address = `${where}.${language}.${theme}@example.com`;
        await page.getByLabel(w.email).fill('ada@');
        await page.getByLabel(w.firstName).fill('Zoé');
        // The browser says it first, and the server when the browser does not.
        await page.locator('form').evaluate((form: HTMLFormElement) => { form.noValidate = true; });
        await page.getByRole('button', { name: w.button, exact: true }).click();
        await expect(page.getByRole('alert')).toHaveText(w.invalidAddress);
        await expect(page.getByLabel(w.firstName)).toHaveValue('Zoé');
        await shot('invalid');

        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await page.getByRole('checkbox').check();
        await page.getByLabel(w.email).fill(address);
        await page.keyboard.press('Enter');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(p.checkInbox);
        await shot('sent');
        const found = await (await api.post(at('/contacts/find'), { data: { address } })).json();
        expect(found.contact ?? found).toMatchObject({ firstName: 'Zoé', language, subscriptions: [{ state: 'pending' }] });

        // The page of the confirmation asks again, in a box that is empty: the first tick may have been anybody's.
        const [{ id: messageId }] = (await (await api.post(at('/messages/search'), { data: { address } })).json()).messages;
        await page.goto(`/e/c/${confirmSecret({ id: databaseId, signingSecret }, messageId)}`);
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await shot('confirm');
        // The page by a tick, the embed without one.
        if (where === 'page') await page.getByRole('checkbox', { name: fillWords(w.trackingConsent, { sender: 'Harbour' }) }).check();
        await page.getByRole('button', { name: wordsFor(language).words.confirmationPage.button, exact: true }).click();
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(wordsFor(language).words.confirmationPage.doneTitle);
        const confirmed = await (await api.post(at('/contacts/find'), { data: { address } })).json();
        expect(JSON.stringify(confirmed.contact ?? confirmed)).toContain(where === 'page' ? '"granted"' : '"unknown"');
      }
    }
    expect(await page.context().cookies()).toEqual([]);
    await api.dispose();
  });
}

test.describe('in a frame', () => {
  test.use({ javaScriptEnabled: true });

  test('the embed tells its height to a page of a listed site, grows and shrinks, and another site cannot frame it', async ({ page, playwright }) => {
    const { api, change, slug } = await newsletter(playwright);
    const host = createServer((_request, response) => response.setHeader('content-type', 'text/html').end(`<!doctype html><title>Shop</title><body style="margin:0"><iframe src="${E2E.baseUrl}/n/${slug}/embed?language=en" title="Subscribe" style="border:0;width:100%;height:120px"></iframe>
<script>heights=[];addEventListener('message',function(e){var f=document.querySelector('iframe');if(e.source!==f.contentWindow||e.data.source!=='inlet'||e.data.type!=='height')return;heights.push(e.data);f.style.height=e.data.height+'px'})</script>`));
    await new Promise<void>((resolve) => void host.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
    const violations: string[] = [];
    page.on('console', (message) => void (message.type() === 'error' && violations.push(message.text())));
    try {
      await change({ embedding: 'listed', embedOrigins: [origin] });
      await page.goto(origin);
      const frame = page.frameLocator('iframe');
      const heights = () => page.evaluate(() => (globalThis as unknown as { heights: { slug: string; height: number }[] }).heights);
      await expect(frame.getByRole('button', { name: 'Subscribe', exact: true })).toBeVisible();
      await expect.poll(async () => (await heights()).at(-1)?.height ?? 0).toBeGreaterThan(300);
      expect((await heights())[0]!.slug).toBe(slug);
      const tall = (await heights()).at(-1)!.height;
      const inside = page.frames()[1]!;
      // Nothing is cut and nothing scrolls inside.
      expect(await inside.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `${SHOTS}/email-subscribe-framed-390.png`, fullPage: true });
      await frame.getByLabel('Email address').fill('framed@example.com');
      await frame.getByRole('button', { name: 'Subscribe', exact: true }).click();
      await expect(frame.getByRole('heading', { level: 1 })).toHaveText('Check your inbox to confirm.');
      await expect.poll(async () => (await heights()).at(-1)!.height).toBeLessThan(tall / 2);
      expect(violations).toEqual([]);

      await change({ embedOrigins: ['https://shop.example.com'] });
      await page.goto(origin);
      await expect.poll(() => page.frames()[1]?.url()).toMatch(/^chrome-error:/);
    } finally {
      host.close();
      await api.dispose();
    }
  });
});
