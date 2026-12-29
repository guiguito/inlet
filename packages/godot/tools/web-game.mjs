/**
 * A web build that uses the five modules, and one of the demo, in Chromium, Firefox and WebKit, from another origin than Inlet's (section 12, "Delivery" and "Conformance"):
 *   INLET_TEST_SLOT=4 node tools/with-server.mjs --built -- node tools/web-game.mjs [--browser=firefox]
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as playwright from '@playwright/test';
import { exportWeb } from './export-web.mjs';

const env = (name) => process.env[`INLET_TEST_${name}`];
const folder = mkdtempSync(path.join(tmpdir(), 'inlet-web-game-'));
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const check = (words, holds, detail = '') => (console.log(`  ${holds ? 'ok  ' : 'FAIL'}  ${words}${holds ? '' : ` ${JSON.stringify(detail)}`}`), holds || (process.exitCode = 1));

async function api(route) {
  const response = await fetch(`${env('URL')}/v1${route}`, { headers: { authorization: `Bearer ${env('SECRET')}` } });
  if (!response.ok) throw new Error(`${route} answered ${response.status}: ${await response.text()}`);
  return response.json();
}
async function events(installation) {
  const all = [];
  for (let cursor = ''; cursor !== null; ) {
    const page = await api(`/analytics-databases/${env('ANALYTICS')}/profiles/installations/${installation}/events${cursor && `?cursor=${encodeURIComponent(cursor)}`}`);
    all.push(...page.events);
    cursor = page.nextCursor ?? null;
  }
  return all;
}

const ids = Object.fromEntries(['crash', 'analytics', 'config', 'feedback', 'support'].map((one) => [`${one}/database_id`, env(one.toUpperCase())]));
await exportWeb(folder, 'res://tests/exported/phone.tscn', { base_url: env('URL'), publishable_key: env('PUBLISHABLE'), ...ids });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png' };
// The demo as it is, its settings given as a project would, consent first.
const demo = path.join(folder, 'demo');
await exportWeb(demo, undefined, { base_url: env('URL'), publishable_key: env('PUBLISHABLE'), ...ids, 'analytics/enabled': false, 'config/installation_id': false });
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://x');
  const last = path.basename(pathname);
  const name = last === '' || last === 'demo' ? 'index.html' : last;
  try {
    response.writeHead(200, { 'content-type': TYPES[path.extname(name)] ?? 'application/octet-stream' }).end(readFileSync(path.join(pathname.startsWith('/demo/') ? demo : folder, name)));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let browser;

async function play(context) {
  const page = await context.newPage();
  const lines = [];
  const all = [];
  page.on('console', (message) => (message.text().startsWith('TOLD ') ? lines.push(JSON.parse(message.text().slice(5))) : all.push(message.text())));
  page.on('pageerror', (error) => all.push(String(error)));
  await page.goto(`http://localhost:${server.address().port}/`);
  const told = (what) => lines.filter(([one]) => one === what).map(([, detail]) => detail);
  const until = async (what) => {
    for (const end = Date.now() + 60_000; told(what).length === 0; await sleep(0.1)) if (Date.now() > end) throw new Error(`Never ${what}: ${JSON.stringify(lines)}\n${all.join('\n')}`);
    return told(what)[0];
  };
  return { page, told, until };
}

async function trial() {
  const context = await browser.newContext();
  const talks = (await api(`/support-databases/${env('SUPPORT')}/conversations?view=all`)).conversations.length;
  const first = await play(context);
  const done = await first.until('done');
  console.log('  what it costs here, in us:', JSON.stringify(first.told('cost_us')[0]), 'worst frame, ms:', done.worst_frame_ms);
  check('a config value arrives', first.told('config')[0].boss_health === 240, first.told('config'));
  check('a submission with a screenshot is stored', JSON.stringify(first.told('submitted')[0]) === '[true,"accepted"]', first.told('submitted'));
  check('nothing was dropped', first.told('crash_dropped').length + first.told('event_dropped').length === 0, [first.told('crash_dropped'), first.told('event_dropped')]);
  await sleep(6);
  const groups = (await api(`/crash-databases/${env('CRASH')}/groups`)).groups;
  check('the pushed error is a group', groups.some((one) => JSON.stringify(one).includes('PushedError')), groups);
  check('a web build is not watched, and says so', first.told('started')[0].watching === false, first.told('started'));
  check('the message is in the inbox', (await api(`/support-databases/${env('SUPPORT')}/conversations?view=all`)).conversations.length === talks + 1);

  // Two at once, and one of them closed a second after it began: what it tracked has not left by itself yet.
  const [second, third] = await Promise.all([play(context), play(context)]);
  await Promise.all([second.until('cost_us'), third.until('done')]);
  await sleep(1);
  await second.page.close();
  await sleep(10);
  const all = await events(done.installation);
  check('three pages are one installation, and three sessions', all.filter(({ name }) => name === 'app_started').length === 3, all.filter(({ name }) => name !== 'tick').map(({ name }) => name));
  check('fifty ticks of each arrived, once', all.filter(({ name }) => name === 'tick').length === 150, all.filter(({ name }) => name === 'tick').length);
  await context.close();

  const refusing = await browser.newContext();
  await refusing.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('no', 'SecurityError'); } }));
  const bodies = [];
  refusing.on('request', (request) => request.url().includes('/analytics-databases/') && request.method() === 'POST' && bodies.push(...JSON.parse(request.postData()).events));
  const without = await play(refusing);
  const last = await without.until('done');
  await sleep(6);
  const kept = await events(last.installation);
  check('where nothing can be stored, events arrive and say so', kept.length > 50 && bodies.length >= kept.length && bodies.every(({ ephemeral }) => ephemeral === true), [kept.length, bodies.length, bodies[0]]);
}

/** The demo, pressed through by its nav and the keyboard alone, as a player would: consent, the form, support. */
async function trialOfTheDemo(shots) {
  const context = await browser.newContext({ viewport: { width: 720, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => /^(SCRIPT |USER |SHADER )?ERROR/.test(message.text()) && errors.push(message.text()));
  const count = async (route, list) => (await api(route))[list].length;
  const feedback = `/feedback-databases/${env('FEEDBACK')}/submissions`;
  const support = `/support-databases/${env('SUPPORT')}/conversations?view=all`;
  const [submitted, talks] = [await count(feedback, 'submissions'), await count(support, 'conversations')];
  const events = [];
  page.on('request', (request) => request.url().includes('/analytics-databases/') && request.method() === 'POST' && events.push(...(JSON.parse(request.postData() ?? '{}').events ?? [])));
  const press = async (key, times = 1) => {
    for (let at = 0; at < times; at += 1) await page.keyboard.press(key, { delay: 60 }).then(() => sleep(0.15));
  };
  // The nav is where it is at every start: its buttons, in game pixels, which are the page's.
  const tab = async (x, y = 38) => (await page.mouse.click(x, y, { delay: 80 }), sleep(1));
  const shot = (name) => shots && page.screenshot({ path: path.join(shots, `demo-${name}.png`) });

  await page.goto(`http://localhost:${server.address().port}/demo/`);
  await sleep(8);
  await shot('1-start');

  // Consent: seven controls after its tab is the Yes button.
  await tab(164);
  await sleep(2);
  check('nothing is counted before the yes', events.length === 0, events);
  await press('Tab', 7);
  await press('Enter');
  await sleep(14);
  await shot('2-consent');
  check('after the yes, the session is sent', events.some(({ name }) => name === 'app_started'), events.map(({ name }) => name));

  // The form: Open is six controls after its tab. The focus it loses goes to the first choice.
  await tab(264);
  await press('Tab', 6);
  await press('Enter');
  await sleep(3);
  await press('Enter');
  await press('Tab', 7);
  await press('Enter');
  await sleep(1);
  await page.keyboard.type('Written in a browser.', { delay: 20 });
  await press('Tab', 4);
  await shot('3-form');
  await press('Enter');
  await sleep(6);
  await shot('4-sent');
  check('the form is sent', (await count(feedback, 'submissions')) === submitted + 1, await count(feedback, 'submissions'));

  // Support: the message field is five controls after its tab.
  await tab(364);
  await press('Tab', 5);
  await page.keyboard.type('Written in the demo, in a browser.', { delay: 20 });
  await press('Enter');
  await sleep(8);
  await shot('5-support');
  check('the message is in the inbox', (await count(support, 'conversations')) === talks + 1, await count(support, 'conversations'));
  check('the page says no error', errors.length === 0, errors);
  await context.close();
}

const asked = process.argv.find((one) => one.startsWith('--browser='))?.slice(10).split(',') ?? ['chromium', 'firefox', 'webkit'];
try {
  for (const name of asked) {
    console.log(name);
    browser = await playwright[name].launch(name === 'chromium' ? { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } : {});
    await trial();
    await trialOfTheDemo(process.argv.find((one) => one.startsWith('--shots='))?.slice(8));
    await browser.close();
  }
} finally {
  await browser?.close();
  server.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
