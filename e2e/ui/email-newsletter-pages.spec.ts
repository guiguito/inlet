import { writeFileSync } from 'node:fs';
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
      if (!own || element.closest('option,select,script,[hidden]')) continue;
      const contrast = ratio(rgb(getComputedStyle(element).color), behind(element));
      if (contrast < 4.5) found.push(`contrast ${contrast.toFixed(2)}: ${element.textContent!.trim().slice(0, 40)}`);
    }
    for (const control of document.querySelectorAll<HTMLInputElement>('input:not([type=hidden]),select,button,a')) {
      if (control.closest('[aria-hidden=true]')) {
        if (control.tabIndex >= 0) found.push('the field for programs is met by the keyboard');
        continue;
      }
      if (control.hidden) continue;
      if (!(control.labels?.[0]?.textContent ?? control.textContent)?.trim()) found.push(`without a name: ${control.outerHTML.slice(0, 80)}`);
      // A link inside a sentence is as tall as its line.
      if (control.closest('.article') && !control.classList.contains('i-bl')) continue;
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

const ARTICLE: Record<(typeof LANGUAGES)[number], { subject: string; preheader: string; markdown: string }> = {
  en: { subject: 'What the spring tide left on the slipway', preheader: 'Rope, a green bottle and a boat nobody has claimed', markdown: `Hello {{first_name | "everybody"}}. The tide of the 12th was the highest in nine years, and the slipway was under water until **four in the morning**. [The table of heights](https://a.example/tides) says why.

![The slipway at dawn](SRC)

## What we found

Eleven metres of rope, a green bottle and a boat that nobody has claimed. She is moored by the crane, with her oars. If she is yours, come before Sunday, and bring something that shows it. We have dried the sails and put them in the shed, where they can stay until the end of the month.

- Rope, 11 m
- A green bottle, without a letter
- The boat

:::callout
**The crane is closed** on Thursday and Friday, for the yearly check.
:::

> The sea gives back what it has no use for.

## What comes next

The next high tide is on the 27th, an hour after midnight. Move what stands on the lower quay before then, and lash what cannot be moved. The harbour office is open until eight that evening, and lends straps to whoever asks. Somebody will be there all night, with coffee.

[CTA: See the tide table -> https://a.example/tides]

{% if tag == "member" %}The members' supper is on Friday.{% endif %}

[Unsubscribe]({{unsubscribe_url}})` },
  fr: { subject: 'Ce que la grande marée a laissé sur la cale', preheader: 'Un cordage, une bouteille verte et une barque sans maître', markdown: `Bonjour {{first_name | "à tous"}}. La marée du 12 était la plus haute depuis neuf ans, et la cale est restée sous l’eau jusqu’à **quatre heures du matin**. [La table des hauteurs](https://a.example/marees) dit pourquoi.

## Ce que nous avons trouvé

Onze mètres de cordage, une bouteille verte et une barque que personne n’a réclamée. Elle est amarrée près de la grue, avec ses rames. Si elle est à vous, passez avant dimanche avec de quoi le montrer. Nous avons séché les voiles et les avons rangées dans le hangar, où elles peuvent rester jusqu’à la fin du mois.

## La suite

La prochaine grande marée est le 27, une heure après minuit. Déplacez d’ici là ce qui se trouve sur le quai bas, et arrimez ce qui ne peut pas bouger. La capitainerie est ouverte jusqu’à vingt heures ce soir-là et prête des sangles à qui en demande. Quelqu’un y sera toute la nuit, avec du café.

Si vous voulez aider, venez à vingt-deux heures avec des gants et une lampe. Nous nous partagerons les deux quais jusqu’à ce que l’eau se retire, et le petit déjeuner est offert à ceux qui restent.` },
  ar: { subject: 'ما تركه المد العالي على المنحدر', preheader: 'حبل وزجاجة خضراء وقارب بلا صاحب', markdown: `مرحبًا {{first_name | "بالجميع"}}. كان مد يوم 12 هو الأعلى منذ تسع سنوات، وبقي المنحدر تحت الماء حتى **الرابعة صباحًا**. [جدول الارتفاعات](https://a.example/tides) يبيّن السبب.

## ما وجدناه

أحد عشر مترًا من الحبال، وزجاجة خضراء، وقارب لم يطالب به أحد. إنه راسٍ قرب الرافعة ومعه مجاديفه. إن كان لك فتعال قبل يوم الأحد ومعك ما يثبت ذلك. جففنا الأشرعة ووضعناها في المخزن، ويمكن أن تبقى هناك حتى نهاية الشهر.

- حبل بطول 11 مترًا
- زجاجة خضراء بلا رسالة

## ما القادم

المد العالي القادم في يوم 27، بعد منتصف الليل بساعة. انقلوا قبل ذلك ما على الرصيف السفلي، واربطوا ما لا يمكن نقله. مكتب الميناء مفتوح حتى الثامنة مساءً في ذلك اليوم، ويعير الأحزمة لمن يطلبها. سيكون هناك من يسهر طوال الليل ومعه القهوة. ومن أراد المساعدة فليأتِ عند العاشرة، ومعه قفازات ومصباح، وسنقسم العمل بيننا على الرصيفين حتى ينحسر الماء.

أما من لا يستطيع الحضور فليترك رقم هاتفه لدى المكتب، حتى نتصل به إن تحرك قاربه من مكانه. ونشكر كل من ساعد في المرة الماضية، فقد عدنا جميعًا إلى بيوتنا قبل شروق الشمس ولم نفقد إلا دلوًا واحدًا وحبلًا قديمًا.` },
};

/** An issue in three languages, on the web, with every part of the reader switched on. */
async function published({ api, at, newsletter: made }: Made): Promise<Json> {
  const picture = await (await api.post(at('/media'), { multipart: { file: { name: 'dawn.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="500"><rect width="1200" height="500" fill="#F6C9A8"/><rect y="300" width="1200" height="200" fill="#2F6F73"/><circle cx="820" cy="300" r="70" fill="#F2764B"/></svg>') } } })).json();
  const content = Object.fromEntries(LANGUAGES.map((language) => [language, { subject: ARTICLE[language].subject, preheader: ARTICLE[language].preheader, markdown: ARTICLE[language].markdown.replace('SRC', picture.url ?? picture.address) }]));
  const written = await api.post(at(`/newsletters/${made.id}/issues`), { data: { name: ARTICLE.en.subject, slug: 'spring-tide', content } });
  expect(written.status(), await written.text()).toBe(201);
  const issue = await written.json();
  const answer = await api.post(at(`/issues/${issue.id}/publish-web`), { data: { revision: issue.revision } });
  expect(answer.status(), await answer.text()).toBe(200);
  return answer.json();
}

for (const theme of ['light', 'dark'] as const) {
  test(`an issue is read in three languages, on a telephone and on a wide screen, without a script, in the ${theme} theme`, async ({ page, playwright }) => {
    const made = await newsletter(playwright);
    await made.change({ pages: { ownButton: true }, words: { ...made.newsletter.words, en: { ownButton: { label: 'Visit the harbour', url: 'https://harbour.example' } } } });
    await published(made);
    const violations: string[] = [];
    page.on('console', (message) => void (message.type() === 'error' && violations.push(message.text())));
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const language of LANGUAGES) {
        const { readerPage: w, subscribePage: s } = wordsFor(language).words;
        await page.goto(`/n/${made.slug}/spring-tide?language=${language}`);
        await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(ARTICLE[language].subject);
        // The bar, the card in the middle and the one at the end.
        await expect(page.locator('a.go[data-press]:not([data-press=own_button])')).toHaveCount(3);
        await expect(page.getByRole('link', { name: 'Visit the harbour' })).toHaveAttribute('href', 'https://harbour.example/');
        await expect(page.locator('body')).not.toContainText(/\{\{|\{%|Unsubscribe|supper/);
        // What needs the script is not shown without it.
        await expect(page.getByRole('button', { name: w.copyLink })).toHaveCount(0);
        await accessible(page, `${language} reader ${width}`);
        await page.screenshot({ path: `${SHOTS}/email-reader-${language}-${theme}-${width}.png`, fullPage: true });
        await page.getByRole('link', { name: s.button, exact: true }).last().click();
        await expect(page).toHaveURL(new RegExp(`/n/${made.slug}\\?from=end_card&issue=spring-tide&language=${language}`));
        await expect(page.locator('form')).toHaveAttribute('action', new RegExp('from=end_card&language=' + language + '&issue=spring-tide'));
      }
    }
    // The other edition, by its name.
    await page.goto(`/n/${made.slug}/spring-tide?language=en`);
    await page.getByRole('navigation').getByRole('link', { name: 'Français' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(ARTICLE.fr.subject);
    for (const language of LANGUAGES) {
      const image = await page.request.get(`/n/${made.slug}/image?issue=spring-tide&language=${language}`);
      expect(image.headers()['content-type']).toBe('image/png');
      if (theme === 'light') writeFileSync(`${SHOTS}/email-sharing-image-${language}.png`, await image.body());
    }
    expect(violations).toEqual([]);
    expect(await page.context().cookies()).toEqual([]);
    await made.api.dispose();
  });
}

test.describe('with a script', () => {
  test.use({ javaScriptEnabled: true, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', permissions: ['clipboard-read', 'clipboard-write'] });

  test('what is pressed on an issue is counted, the link is copied, and a member sees a draft as a preview', async ({ page, playwright }) => {
    const made = await newsletter(playwright);
    const issue = await published(made);
    const violations: string[] = [];
    page.on('console', (message) => void (message.type() === 'error' && violations.push(message.text())));
    await page.goto(`/n/${made.slug}/spring-tide`);
    await page.getByRole('button', { name: 'Copy the link' }).click();
    await expect(page.getByText('The link is copied.')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(new RegExp(`/n/${made.slug}/spring-tide\\?ref=copy$`));
    await accessible(page, 'reader with its script');
    await page.locator('[data-press=middle_card]').click();
    await expect(page).toHaveURL(/from=middle_card/);
    await page.getByLabel('Email address').fill('counted@example.com');
    await page.getByRole('button', { name: 'Subscribe', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Check your inbox to confirm.');
    await expect.poll(async () => {
      const { pages } = await (await made.api.get(made.at(`/newsletters/${made.newsletter.id}/report?days=7`))).json();
      return [pages.total.views, pages.total.presses, pages.total.shares, pages.total.signUps, pages.total.confirmed];
    }, { timeout: 15_000 }).toEqual([2, 1, 1, 1, 0]);
    expect(violations).toEqual([]);

    // Private: gone for everybody at the next visit, and a preview for whoever is signed in.
    expect((await made.api.patch(made.at(`/issues/${issue.id}`), { data: { revision: issue.revision, public: false } })).status()).toBe(200);
    expect((await page.goto(`/n/${made.slug}/spring-tide`))!.status()).toBe(404);
    await page.context().addCookies((await made.api.storageState()).cookies);
    expect((await page.goto(`/n/${made.slug}/spring-tide`))!.status()).toBe(200);
    await expect(page.getByRole('status').first()).toHaveText(wordsFor('en').words.readerPage.preview);
    await accessible(page, 'a preview');
    await page.screenshot({ path: `${SHOTS}/email-reader-preview-390.png`, fullPage: true });
    await made.api.dispose();
  });
});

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
