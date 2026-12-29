/**
 * The store and the page of a web build, in Chromium, from another origin than Inlet's (GD-025, GD-034):
 *   INLET_TEST_SLOT=3 node tools/with-server.mjs --built -- node tools/web-core.mjs [folder of an export already made]
 * The export of tests/web/core.tscn does what the address says, and prints what it found.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { exportWeb } from './export-web.mjs';

const env = (name) => process.env[`INLET_TEST_${name}`];
const made = process.argv[2] ? null : mkdtempSync(path.join(tmpdir(), 'inlet-web-core-'));
const folder = process.argv[2] ?? made;
if (made) await exportWeb(made, 'res://tests/web/core.tscn');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png' };
const server = createServer((request, response) => {
  const name = path.basename(new URL(request.url, 'http://x').pathname) || 'index.html';
  try {
    const body = readFileSync(path.join(folder, name));
    // Without 'unsafe-eval': the engine needs none, and the addon may not either.
    response.writeHead(200, { 'content-type': TYPES[path.extname(name)] ?? 'application/octet-stream', 'content-security-policy': "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://localhost:${server.address().port}`;

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const problems = [];
const sent = [];

/** A page of the game, and what it has told so far. */
async function open(context, asked) {
  const page = await context.newPage();
  const told = [];
  page.on('console', (message) => {
    if (message.text().startsWith('TRIAL ')) told.push(JSON.parse(message.text().slice(6)));
    else if (message.type() === 'error' && !/ERR_CONNECTION_REFUSED|status of 4\d\d|SecurityError|QuotaExceeded|localStorage|setItem|Failed to fetch|is not https|push_warning/.test(message.text())) problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('request', (request) => request.url().startsWith(env('URL')) && sent.push(request));
  await page.goto(`${origin}/?${new URLSearchParams({ url: env('URL'), key: env('PUBLISHABLE'), crash: env('CRASH'), support: env('SUPPORT'), ...asked })}`);
  const next = async (what = () => true) => {
    const end = Date.now() + 40_000;
    while (!told.some(what)) {
      if (Date.now() > end) throw new Error(`The game said nothing of the kind: ${JSON.stringify(told)} ${problems.join('\n')}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return told.splice(told.findIndex(what), 1)[0];
  };
  return { page, next };
}

const trials = {
  async 'what is stored is there at the next load'() {
    const context = await browser.newContext({ locale: 'fr-CA' });
    const first = await open(context, { do: 'write', tab: 'one' });
    const wrote = await first.next();
    assert.deepEqual(wrote.a, { text: 'é😀\n"', tab: 'one', again: true });
    assert.equal(wrote.lasting, true);
    assert.equal(wrote.platform, 'web');
    assert.equal(wrote.locale, 'fr-CA');
    assert.ok(['macOS', 'Linux', 'Windows'].includes(wrote.os.name) && !wrote.os.version, JSON.stringify(wrote.os));
    await first.page.goto('about:blank');
    const read = await (await open(context, { do: 'read' })).next();
    assert.deepEqual(read.a, wrote.a);
    assert.equal(read.gone, false);
    assert.deepEqual(read.rows, [0, 1, 2, 3, 4].map((number) => ({ tab: 'one', number })));
    assert.equal(read.installation, wrote.installation);
    assert.equal(read.ephemeral, false);
    await context.close();
  },

  async 'two tabs lose nothing of each other’s'() {
    const context = await browser.newContext();
    const [one, two] = await Promise.all([open(context, { do: 'write', tab: 'one' }), open(context, { do: 'write', tab: 'two' })]);
    const told = [await one.next(), await two.next()];
    assert.notEqual(told[0].run, told[1].run);
    const read = await (await open(context, { do: 'read' })).next();
    for (const tab of ['one', 'two']) assert.deepEqual(read.rows.filter((row) => row.tab === tab).map((row) => row.number), [0, 1, 2, 3, 4], tab);
    assert.equal(read.runs, 3);
    assert.ok(told.some((tab) => tab.installation === read.installation));
    await context.close();
  },

  async 'a request outlives the page'() {
    for (const how of ['hidden', 'closed', 'left']) {
      const context = await browser.newContext();
      const { page, next } = await open(context, { do: 'leave', tab: how });
      await next();
      if (how === 'closed') await page.close({ runBeforeUnload: true });
      if (how === 'left') await page.goto('about:blank');
      if (how === 'hidden') {
        // Chromium without a window never hides a tab by itself.
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        const left = await next((one) => 'sent' in one);
        assert.equal(left.sent, 3);
        assert.equal(left.is_too_much, true);
        console.log(`    three requests begun in ${left.ms.toFixed(1)} ms`);
        for (let at = 0; at < 3; at += 1) assert.ok([200, 201].includes((await next((one) => 'answered' in one)).answered));
      }
      const end = Date.now() + 10_000;
      let found = 0;
      while (found < 3 && Date.now() < end) {
        const answer = await fetch(`${env('URL')}/v1/crash-databases/${env('CRASH')}/groups`, { headers: { authorization: `Bearer ${env('SECRET')}` } });
        found = (await answer.json()).groups.find((group) => group.exceptionType === `Leaving_${how}`)?.count ?? 0;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      assert.equal(found, 3, how);
      await context.close();
    }
  },

  async 'answers, refusals and proofs from another origin'() {
    const context = await browser.newContext();
    const told = await (await open(context, { do: 'send' })).next();
    assert.equal(told.health, true);
    assert.ok(told.refused >= 400 && told.refused < 500 && told.code, JSON.stringify(told));
    assert.equal(told.nobody, 'network');
    assert.ok(told.turns > 0, 'the page has a timer of its own');
    assert.ok(told.proofs >= 200 && told.proofs < 500, `${told.proofs}`);
    await context.close();
  },

  async 'a browser that refuses to store, or is full'() {
    for (const [how, script] of Object.entries({
      refused: () => Object.defineProperty(window, 'localStorage', { get: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); } }),
      full: () => { Storage.prototype.setItem = () => { throw new DOMException('Full.', 'QuotaExceededError'); }; },
    })) {
      const context = await browser.newContext();
      await context.addInitScript(script);
      const told = await (await open(context, { do: 'write', tab: how })).next();
      assert.equal(told.lasting, false, how);
      assert.equal(told.ephemeral, true, how);
      assert.equal(told.a.again, true, how);
      assert.equal(told.rows.length, 5, how);
      await context.close();
    }
  },

  async 'no header but those the server allows'() {
    assert.ok(sent.length > 5);
    // The browser's own, which no page can leave out, and ours.
    const allowed = /^(authorization|content-type|x-inlet-intent-token|inlet-participant|inlet-user-token|accept|accept-encoding|accept-language|connection|content-length|host|origin|referer|user-agent|cache-control|pragma|priority|sec-.*|access-control-request-.*)$/;
    for (const request of sent) for (const name of Object.keys(request.headers())) assert.match(name, allowed, request.url());
  },
};

let failed = 0;
try {
  for (const [name, trial] of Object.entries(trials)) {
    try {
      await trial();
      if (problems.length > 0) throw new Error(problems.splice(0).join('\n'));
      console.log(`  ok    ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`  FAIL  ${name}\n${error.stack}`);
      problems.length = 0;
    }
  }
} finally {
  await browser.close();
  server.close();
  if (made) rmSync(made, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
