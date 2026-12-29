import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { chromium, expect, firefox, test, webkit, type Browser, type Page } from '@playwright/test';

/**
 * The frame that shows the HTML of a stranger (Customer Support SU-059, Email EM-092), against what each engine makes of it: the page is parsed here, written, and
 * parsed again by the frame. Firefox and WebKit are used where they are installed, or by INLET_FIREFOX and INLET_WEBKIT, the paths of their programs.
 */
const ENGINES = [['chromium', chromium, undefined], ['firefox', firefox, process.env.INLET_FIREFOX], ['webkit', webkit, process.env.INLET_WEBKIT]] as const;
const source = stripTypeScriptTypes(readFileSync(new URL('../../apps/web/src/lib/email-frame.ts', import.meta.url), 'utf8'));

type Shown = { source: string | null; links: { words: string; url: string | null; misleads: boolean }[]; remote: boolean };
const show = (page: Page, html: string, remote = false): Promise<Shown> =>
  page.evaluate(async ([given, loads]) => {
    const { frameDocument, linksOf, loadsRemote } = (window as any).lib;
    const srcdoc = frameDocument(given, { stranger: true, remote: loads });
    document.querySelector('iframe')?.remove();
    (window as any).loads = 0;
    if (srcdoc !== null) {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', '');
      frame.style.cssText = 'width:700px;height:500px';
      frame.srcdoc = srcdoc;
      await new Promise((resolve) => {
        frame.onload = () => ((window as any).loads += 1, resolve(null));
        document.body.append(frame);
      });
    }
    return { source: srcdoc, links: linksOf(given), remote: loadsRemote(given) };
  }, [html, remote] as const);

const EVIL = 'https://evil.example/';
/** Each has a link, or something like one, that has led out of a frame. */
const ESCAPES: Record<string, string> = {
  'markup that changes when it is written again': `<form><math><mtext></form><form><mglyph><style></math><a href="${EVIL}1">Open your invoice</a>`,
  'a row of a formula': `<math><mrow href="${EVIL}2"><mtext>Open your invoice</mtext></mrow></math>`,
  'a link in a formula': `<math><a href="${EVIL}3"><mtext>Open your invoice</mtext></a></math>`,
  'a shadow tree': `<div><template shadowrootmode="open"><a href="${EVIL}4">Open your invoice</a></template></div>`,
  'a drawing': `<svg width="300" height="40"><a xlink:href="${EVIL}5"><set attributeName="target" to="_self"/><text y="20">Open your invoice</text></a></svg>`,
  'a style in a drawing': `<svg><style><a title="</style><a href='${EVIL}6'>Open your invoice</a>">`,
  'a form in a table': `<table><form><tr><td><form><a href="${EVIL}7">Open your invoice</a></form></table>`,
  'an area': `<img usemap="#m" width="200" height="60" alt="Open your invoice"><map name="m"><area shape="rect" coords="0,0,200,60" href="${EVIL}8"></map>`,
  'a button': `<form action="${EVIL}9"><button>Open your invoice</button></form>`,
};
const REMOTE: Record<string, string> = {
  src: '<img src="http://out.example/1">',
  srcset: '<img srcset="http://out.example/2">',
  picture: '<picture><source srcset="http://out.example/3"><img alt="x"></picture>',
  background: '<table background="http://out.example/4"><tr><td>x</table>',
  'css url': '<style>p{background:url(http://out.example/5)}</style><p>x',
  'css import': '<style>@import "http://out.example/6";</style>',
  'css image-set': '<p style="background:image-set(\'http://out.example/7\' 1x)">x',
  'image of a drawing': '<svg><image href="http://out.example/8" width="9" height="9"/></svg>',
  'css url, escaped': '<p style="background:u\\72 l(\' http://out.example/12\')">x',
  'old image of a drawing': '<svg><image xlink:href="http://out.example/9" width="9" height="9"/></svg>',
  poster: '<video poster="http://out.example/10"></video>',
  input: '<input type="image" src="http://out.example/11">',
};

for (const [name, engine, path] of ENGINES)
  test.describe(name, () => {
    let browser: Browser | undefined;
    let page: Page;
    let asked: string[];
    test.beforeAll(async () => {
      browser = await engine.launch(path ? { executablePath: path } : {}).catch(() => undefined);
    });
    test.afterAll(() => browser?.close());
    test.beforeEach(async () => {
      test.skip(!browser, `${name} is not installed.`);
      page = await browser!.newPage();
      asked = [];
      await page.route(/.*/, (route) => {
        const url = route.request().url();
        if (url === 'http://here.example/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' });
        // WebKit draws the controls of a video from its own.
        if (!url.startsWith('blob:')) asked.push(url);
        return route.fulfill({ contentType: 'text/html', body: 'Their page' });
      });
      await page.goto('http://here.example/');
      await page.addScriptTag({ type: 'module', content: `${source}\nwindow.lib = { frameDocument, linksOf, loadsRemote };` });
      await page.waitForFunction(() => 'lib' in window);
    });
    test.afterEach(() => page?.close());

    test('no link takes the frame elsewhere, and each that is there is listed', async () => {
      for (const [what, html] of Object.entries(ESCAPES)) {
        const { source: shown, links } = await show(page, html);
        expect(shown, what).not.toBeNull();
        const frame = page.frames()[1]!;
        const there = frame.getByText('Open your invoice').or(frame.locator('a, area, button, img'));
        for (let at = 0; at < (await there.count()); at += 1) {
          const box = await there.nth(at).boundingBox();
          if (box) await page.mouse.click(box.x + Math.min(box.width / 2, 40), box.y + box.height / 2);
        }
        await page.waitForTimeout(400);
        expect(asked, what).toEqual([]);
        expect(await page.evaluate(() => (window as any).loads), what).toBe(1);
        const hrefs = await frame.locator('a[href], area[href], a[*|href]').count();
        expect(links.filter(({ url }) => url !== null), what).toHaveLength(hrefs);
      }
    });

    test('nothing is asked of another server until the reader wants it, and what would be is known', async () => {
      for (const [what, html] of Object.entries(REMOTE)) {
        const { source: shown, remote } = await show(page, html);
        await page.waitForTimeout(200);
        expect(asked, what).toEqual([]);
        expect(shown, what).not.toBeNull();
        expect(remote, what).toBe(what !== 'css import');
      }
      expect((await show(page, '<p>x</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">')).remote).toBe(false);
      await show(page, REMOTE.src!, true);
      await expect.poll(() => asked).toEqual(['http://out.example/1']);
    });

    test('names in the message shadow nothing of the page, and what is written is written the same again', async () => {
      const names = ['querySelectorAll', 'createElement', 'head', 'body', 'documentElement', 'removeAttribute', 'getAttribute', 'hasAttribute', 'setAttribute', 'replaceWith', 'remove', 'childNodes', 'firstChild', 'textContent', 'outerHTML', 'attributes', 'parentNode', 'append'];
      for (const one of names)
        for (const html of [`<form name="${one}"></form>`, `<img name="${one}">`, `<form title="a"><input name="${one}"><input id="${one}">`, `<object id="${one}"></object>`]) expect((await show(page, `<p>Hello</p>${html}`)).source, html).toContain('Hello');
      for (const html of ['', '<pre>\n\n\n\nx</pre>', '<p>a<table><tr><td>b</table>', '<a>1<a>2', '<b><p>x</b>y</p>', '<plaintext>x', '<frameset><frame src="x"></frameset>', '<textarea>\n\nx</textarea>', '<!-- a --><!doctype html><html class="x"><head><title>t</title></head><body class="y">z']) expect((await show(page, html)).source, html).not.toBeNull();
    });

    test('a small message costs little time, whatever is in it', async () => {
      const n = (text: string, times: number) => text.repeat(times);
      const link = (words: string) => `<a href="${EVIL}">${words}</a>`;
      const heavy: Record<string, string> = {
        'image-set and spaces': `<style>p{background:image-set(${n(' ', 5_000)}x</style>`,
        'many image-set': `<style>${n('image-set(', 20_000)}</style>`,
        'url and spaces': `<style>p{background:url(${n(' ', 100_000)}x</style>`,
        'many url': `<p style="${n('url( ', 40_000)}">x</p>`,
        escapes: `<style>${n('\\75 ', 50_000)}</style>`,
        themes: `<style>${n('(', 50_000)}${n(' ', 100_000)}prefers-color-scheme${n(' ', 100_000)}</style>`,
        srcset: `<img srcset="data:${n(' ', 100_000)}1.1.1${n(' ', 100_000)}z">`,
        'marks in a link': link(n('!', 50_000)),
        'letters in a link': link(n('a', 100_000)),
        'labels in a link': link(n('a-', 50_000)),
        'dots in a link': link(n('a.', 50_000)),
        'signs in a link': link(n('a@', 50_000)),
        'spaces in a link': link(n('a ', 50_000) + n(' ', 50_000)),
        'nested boxes': n('<div>', 50_000),
        'nested boxes, fewer': n('<div>', 15_000),
        'nested boxes, as many as are taken': n('<div>', 9_900),
        'nested fonts': n('<font><p>', 4_900),
        'links in drawings': n('<svg><a href="https://evil.example/">x', 4_900),
        'many boxes': n('<p>x</p>', 100_000),
      };
      const slow: string[] = [];
      for (const [what, html] of Object.entries(heavy)) {
        const took = await page.evaluate((given) => {
          const { frameDocument, linksOf, loadsRemote } = (window as any).lib;
          const from = performance.now();
          linksOf(given);
          loadsRemote(given);
          frameDocument(given, { stranger: true });
          return performance.now() - from;
        }, html);
        if (process.env.INLET_TIMES) console.log(name, what, Math.round(took));
        if (took > 1_000) slow.push(`${what}: ${Math.round(took)} ms`);
      }
      expect(slow).toEqual([]);
      // Ordinary mail of some size is shown.
      expect((await show(page, `<table>${n('<tr><td><table><tr><td><a href="https://shop.example/">Read more</a></td></tr></table></td></tr>', 1_000)}</table>`)).source).not.toBeNull();
      // Words are cut, and the name before the cut is seen.
      const [cut] = (await show(page, link(`bank.example ${n('x', 5_000)}`))).links;
      expect(cut!.words.length).toBeLessThan(400);
      expect(cut!.misleads).toBe(true);
    });

    test('words that name another place are said to, and names of files and of the sender are not', async () => {
      const misleads = (words: string, url = `${EVIL}x`, sender: string | null = null) => page.evaluate(([html, from]) => (window as any).lib.linksOf(html, from)[0].misleads, [`<a href="${url}">${words}</a>`, sender] as const);
      for (const words of ['https://bank.example', 'Log in at bank.example', 'Go to www.bank.example/login now', 'bank\u200b.example', '<img alt="bank.example">', 'See (bank.example).']) expect(await misleads(words), words).toBe(true);
      for (const words of ['Read more', 'evil.example', 'www.evil.example', 'invoice.pdf', 'Open invoice.pdf now', 'Written in Node.js', 'It is done.Thank you']) expect(await misleads(words), words).toBe(false);
      expect(await misleads('bank.example', 'https://login.bank.example/')).toBe(false);
      expect(await misleads('help.shop.example', 'https://click.shop.example/', 'news@shop.example')).toBe(false);
      expect(await misleads('help.shop.example', 'https://click.shop.example/', 'news@other.example')).toBe(true);
      expect(await misleads('bücher.example', 'https://xn--bcher-kva.example/')).toBe(false);
    });
  });
