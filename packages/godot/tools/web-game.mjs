/**
 * A web build that uses the five modules, in Chromium, Firefox and WebKit, from another origin than Inlet's (section 12, "Delivery" and "Conformance"):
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
const server = createServer((request, response) => {
  const name = path.basename(new URL(request.url, 'http://x').pathname) || 'index.html';
  try {
    response.writeHead(200, { 'content-type': TYPES[path.extname(name)] ?? 'application/octet-stream' }).end(readFileSync(path.join(folder, name)));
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

const asked = process.argv.find((one) => one.startsWith('--browser='))?.slice(10).split(',') ?? ['chromium', 'firefox', 'webkit'];
try {
  for (const name of asked) {
    console.log(name);
    browser = await playwright[name].launch(name === 'chromium' ? { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } : {});
    await trial();
    await browser.close();
  }
} finally {
  await browser?.close();
  server.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
