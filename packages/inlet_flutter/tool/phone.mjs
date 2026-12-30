/**
 * The five modules in an application on an Android emulator or device that adb sees (a release), or on an iPhone simulator (a debug
 * build, which is all one takes), beside a real Inlet: a run put away, ended there, swiped away, left with the back button, killed in
 * front, closed, started for a message, used without a network, behind a proxy that knows no Inlet, and told to forget, as
 * packages/godot/tools/phone.mjs does (section 12 of the PRD: Crash, Identity and consent, Delivery). A simulator makes no swipe, back
 * button, background start or missing permission.
 *
 *   INLET_TEST_SLOT=6 node ../godot/tools/with-server.mjs --built -- node tool/phone.mjs [--ios] [--only=hidden,back] [--figures] [--flutter=3.50.4]
 *
 * --figures: what 9.5 budgets, in place of the trials, on Android.
 * The application reaches Inlet through this process, which can refuse it: that is losing the network, for this application alone.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request as forward } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { LATEST, run } from './flutter.mjs';

const asked = process.argv.slice(2);
const version = asked.find((one) => one.startsWith('--flutter='))?.slice(10) ?? LATEST;
const only = asked.find((one) => one.startsWith('--only='))?.slice(7).split(',');
const env = (name) => process.env[`INLET_TEST_${name}`] ?? assert.fail(`INLET_TEST_${name} is not there: run it with with-server.mjs.`);
const home = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'inlet-flutter-phone-'));
const APP = 'test.inlet.phone';
const isIos = asked.includes('--ios');
const sdk = process.env.ANDROID_HOME ?? path.join(homedir(), 'Library/Android/sdk');
// Never awaited in turn with the application, which asks this process what to do as it starts.
const adb = async (...args) => (await promisify(execFile)(path.join(sdk, 'platform-tools/adb'), args, { maxBuffer: 1 << 28 })).stdout;
const shell = (...args) => adb('shell', ...args);
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

async function api(route, body) {
  const response = await fetch(`${env('URL')}/v1${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${env('SECRET')}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  if (!response.ok) throw new Error(`${route} answered ${response.status}: ${await response.text()}`);
  return response.json();
}

// --- What the application is told, and what it says ---

let plan = {};
let commands = [];
let told = [];
const listener = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
    if (request.url === '/told') told.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(200).end(JSON.stringify(request.url === '/plan' ? plan : request.url === '/next' ? commands.shift() ?? {} : {}));
  });
});

// --- The way to Inlet: open, closed, or behind a proxy that does not know it ---

let way = 'open';
let turnedAway = 0;
const proxy = createServer((request, response) => {
  if (way === 'closed') return request.socket.destroy();
  if (way === 'lost') {
    turnedAway += 1;
    return request.resume().on('end', () => response.writeHead(404, { 'content-type': 'text/plain' }).end('404 page not found\n'));
  }
  const to = new URL(env('URL'));
  const onward = forward({ host: to.hostname, port: to.port, method: request.method, path: request.url, headers: { ...request.headers, host: to.host } }, (answer) => {
    response.writeHead(answer.statusCode, answer.headers);
    answer.pipe(response);
  });
  onward.on('error', () => request.socket.destroy());
  request.pipe(onward);
});
/** Also the connections that are open are of the way there was. */
const through = (next) => {
  way = next;
  proxy.closeAllConnections();
};
const network = (isThere) => through(isThere ? 'open' : 'closed');

async function until(words, holds, seconds = 40) {
  for (const end = Date.now() + seconds * 1000; ; await sleep(0.3)) {
    const found = await holds();
    if (found) return found;
    if (Date.now() > end) throw new Error(`Never ${words}. The application said:\n${told.slice(-25).map((one) => `${one.what} ${JSON.stringify(one.detail)}`).join('\n')}`);
  }
}
const said = (what, detail) => told.find((one) => one.what === what && (detail === undefined || one.detail === detail));
const heard = async (what, detail, seconds) => (await until(`said ${what} ${detail ?? ''}`, () => said(what, detail), seconds)).detail;
const tell = async (name, more = {}) => {
  told = told.filter((one) => !(one.what === 'done' && one.detail === name));
  commands.push({ do: name, ...more });
  await heard('done', name, 60);
};

// --- The device ---

const simctl = async (...args) => (await promisify(execFile)('xcrun', ['simctl', ...args], { maxBuffer: 1 << 26 })).stdout;
/** The simulator of this trial, and whether it was off before. */
let udid;
let wasOff = false;
const ports = () => [listener, proxy].map((one) => one.address().port);

const android = {
  platforms: 'android,web',
  async open() {
    console.log(`Flutter ${version}, Android ${await this.version()} on ${(await shell('getprop', 'ro.product.model')).trim()}`);
  },
  version: async () => (await shell('getprop', 'ro.build.version.release')).trim(),
  install: (app) => adb('install', '-r', app),
  wipe: () => shell('pm', 'clear', APP),
  async show() {
    for (const port of ports()) await adb('reverse', `tcp:${port}`, `tcp:${port}`);
    await shell('input', 'keyevent', 'KEYCODE_WAKEUP');
    await shell('am', 'start', '-W', '-n', `${APP}/.MainActivity`);
  },
  home: () => shell('input', 'keyevent', 'KEYCODE_HOME'),
  pid: async () => (await shell('pidof', APP).catch(() => '')).trim(),
  /** As the system does it to a process that nobody sees: the application is told nothing. */
  end: () => shell('am', 'kill', APP),
  kill: () => shell('am', 'force-stop', APP),
  async close() {
    await this.kill().catch(() => {});
    await adb('uninstall', APP).catch(() => {});
    for (const port of ports()) await adb('reverse', '--remove', `tcp:${port}`).catch(() => {});
  },
};

const ios = {
  platforms: 'ios',
  app: undefined,
  async open() {
    const all = Object.entries(JSON.parse(await simctl('list', 'devices', 'available', '--json')).devices)
      .filter(([runtime]) => runtime.includes('iOS'))
      .flatMap(([, devices]) => devices);
    // One that nobody uses, if there is one.
    const chosen = all.find((one) => one.state === 'Shutdown' && /^iPhone 17e/.test(one.name)) ?? all.find((one) => one.state === 'Shutdown') ?? all[0];
    assert.ok(chosen, 'There is no iPhone simulator.');
    udid = chosen.udid;
    wasOff = chosen.state === 'Shutdown';
    if (wasOff) await simctl('boot', udid);
    await simctl('bootstatus', udid);
    console.log(`Flutter ${version}, iOS ${await this.version()} on the simulator ${chosen.name}, a debug build`);
  },
  version: async () => (await simctl('getenv', udid, 'SIMULATOR_RUNTIME_VERSION')).trim(),
  async install(app) {
    this.app = app;
    await simctl('install', udid, app);
  },
  async wipe() {
    await simctl('uninstall', udid, APP);
    await simctl('install', udid, this.app);
  },
  show: () => simctl('launch', udid, APP),
  /** Another application is opened over it. */
  home: () => simctl('launch', udid, 'com.apple.Preferences'),
  pid: async () => (await simctl('spawn', udid, 'launchctl', 'list')).split('\n').find((line) => line.includes(`UIKitApplication:${APP}[`))?.split('\t')[0].replace('-', '') ?? '',
  end: () => simctl('terminate', udid, APP).catch(() => {}),
  /** A process of this machine, which the simulator is told nothing about. */
  async kill() {
    const pid = Number(await this.pid());
    if (pid > 0) process.kill(pid, 'SIGKILL');
  },
  async close() {
    if (!udid) return;
    await simctl('uninstall', udid, APP).catch(() => {});
    await simctl('terminate', udid, 'com.apple.Preferences').catch(() => {});
    if (wasOff) await simctl('shutdown', udid).catch(() => {});
  },
};
const device = isIos ? ios : android;

async function endedBySystem() {
  await until('ended by the system', async () => {
    await device.end();
    return (await device.pid()) === '';
  }, 20);
}
/** At once, and gone before what comes next. */
async function killed() {
  await device.kill();
  await until('killed', async () => (await device.pid()) === '', 15);
}

async function start() {
  told = [];
  commands = [];
  await device.show();
  const started = await heard('started', undefined, 90);
  return { ...started, ...(await heard('ready', undefined, 90)) };
}

/** A device that has never seen the application, and databases of its own for one trial. */
async function fresh(name) {
  network(true);
  await device.wipe();
  const database = async (kind, more = {}) => (await api(`/projects/${env('PROJECT')}/${kind}-databases`, { name: `${name} ${Date.now()}`, ...more })).id;
  const own = { crash: await database('crash'), analytics: await database('analytics', { timezone: 'UTC' }), support: await database('support') };
  plan = { ...own, version: '1.0.0' };
  return own;
}

// --- What the server has ---

const groups = async (db) => (await api(`/crash-databases/${db.crash}/groups`)).groups;
const unclean = async (db) => (await groups(db)).filter((one) => JSON.stringify(one).includes('unclean-exit')).reduce((sum, one) => sum + one.count, 0);
async function reports(db) {
  const all = [];
  for (const { id } of await groups(db)) {
    for (const one of Object.values(await api(`/crash-databases/${db.crash}/groups/${id}/reports`)).find(Array.isArray)) {
      const whole = await api(`/crash-databases/${db.crash}/reports/${one.id}`);
      all.push(whole.envelope ?? whole);
    }
  }
  return all;
}
async function events(db, installation) {
  const all = [];
  for (let cursor = ''; cursor !== null; ) {
    const page = await api(`/analytics-databases/${db.analytics}/profiles/installations/${installation}/events${cursor && `?cursor=${encodeURIComponent(cursor)}`}`).catch((error) => (/ 404: /.test(error.message) ? { events: [] } : Promise.reject(error)));
    all.push(...page.events);
    cursor = page.nextCursor ?? null;
  }
  return all;
}
const named = async (db, installation, name) => (await events(db, installation)).filter((one) => one.name === name);
const arrives = (db, installation, name, count = 1) => until(`${count} of ${name} at the server`, async () => (await named(db, installation, name)).length >= count);
const talks = async (db) => (await api(`/support-databases/${db.support}/conversations?view=all`)).conversations;
const entries = async (db, id) => (await api(`/support-databases/${db.support}/conversations/${id}`)).entries;

/** What waited of the runs before is sent before what is captured now: once this has arrived, so has it. */
async function settle(db) {
  const before = (await reports(db)).filter((one) => one.kind === 'message').length;
  await tell('capture', { text: 'settle' });
  await tell('flush');
  await until('the last report there', async () => (await reports(db)).filter((one) => one.kind === 'message').length > before);
}

let failed = 0;
const check = (words, holds, detail) => {
  console.log(`  ${holds ? 'ok  ' : 'FAIL'}  ${words}${holds || detail === undefined ? '' : ` ${JSON.stringify(detail)?.slice(0, 1500)}`}`);
  if (!holds) failed += 1;
};
const none = async (db, words) => check(`${words} is no crash`, (await unclean(db)) === 0, await reports(db));

// --- The trials ---

const trials = {
  async front() {
    const db = await fresh('front');
    const submissions = async () => (await api(`/feedback-databases/${env('FEEDBACK')}/submissions`)).submissions?.length;
    const before = await submissions();
    const run = await start();
    check('a config value arrives', run.bossHealth === 240, run);
    // A simulator makes no tap. A first one can fall on what Android still shows as it starts an application.
    if (!isIos) await until('tapped', async () => {
      if (said('tapped')) return true;
      await shell('input', 'tap', '540', '1000');
      await sleep(1);
      return false;
    }, 15);
    await tell('timer');
    await tell('build');
    await tell('submit');
    check('a submission with a picture is stored', said('pictured')?.detail === null && said('submitted')?.detail === 'accepted' && (await submissions()) === before + 1, [said('pictured'), said('submitted')]);
    await tell('message', { text: 'quill writes', picture: true });
    await heard('talk', undefined);
    await until('the message in the inbox', async () => (await talks(db)).length === 1);
    await tell('flush');
    // Which one is missing is said below.
    const errors = [['a tap', 'StateError', 'Till.payOnTap'], ['a timer', 'FormatException', 'Till.payLater'], ['a build', 'ArgumentError', 'Broken.build']].slice(isIos ? 1 : 0);
    await until('a group for each', async () => (await groups(db)).length >= errors.length).catch(() => {});
    const found = await reports(db);
    for (const [words, type, name] of errors) {
      const one = found.filter((report) => report.exception.type === type);
      check(`an error of ${words} is a group with the application's function`, one.length === 1 && JSON.stringify(one[0].exception.frames).includes(name), one.length === 1 ? one[0].exception : found.map((report) => report.exception));
    }
    check('and no other, with no word that was written', (await groups(db)).length === errors.length && !JSON.stringify(found).includes('quill'), await groups(db));
    await arrives(db, run.installation, 'app_started');
    check('app_started once', (await named(db, run.installation, 'app_started')).length === 1, await events(db, run.installation));
    const all = await events(db, run.installation);
    check('one session', new Set(all.map((one) => one.sessionId)).size === 1 && all[0].sessionId === run.session, all.map((one) => [one.name, one.sessionId]));
    const profile = await api(`/analytics-databases/${db.analytics}/profiles/installations/${run.installation}`);
    const release = await device.version();
    const [system, os] = [isIos ? 'iOS' : 'Android', found[0]?.os];
    check(`the version of ${system} is ${release}, as a person reads it`, os?.name === system && os?.version === release && JSON.stringify(profile).includes(`"${release}"`), { os, profile });
    check('nothing was dropped', !said('dropped'), told.filter((one) => one.what === 'dropped'));
    check('no unclean end', (await unclean(db)) === 0);
  },

  async home() {
    const db = await fresh('home');
    const run = await start();
    await arrives(db, run.installation, 'app_started');
    await device.home();
    await arrives(db, run.installation, 'put_away');
    check("what the application's own handler tracked as it was put away arrives, while it is hidden", true);
    // And when the system ends it there, at once.
    await device.show();
    await heard('state', 'resumed');
    await device.home();
    // Its own handler has run once the application says so: a simulator ends an application that was not told yet.
    await heard('put_away', 2);
    await endedBySystem();
    const before = (await named(db, run.installation, 'put_away')).length;
    await start();
    await tell('flush');
    await arrives(db, run.installation, 'put_away', 2);
    check('also when the system ends it there at once', (await named(db, run.installation, 'put_away')).length === 2, { before });
  },

  async hidden() {
    const db = await fresh('hidden');
    await start();
    await device.home();
    await heard('state', 'paused');
    await sleep(2);
    await endedBySystem();
    await start();
    await settle(db);
    await none(db, 'a run that the system ended while hidden');
  },

  async swipe() {
    const db = await fresh('swipe');
    await start();
    // A busy device is not always showing the recent ones by the time of the swipe: once more, from the home screen.
    let attempts = 0;
    await until('gone from the recent ones', async () => {
      if (attempts++) await device.home();
      await shell('input', 'keyevent', 'KEYCODE_APP_SWITCH');
      await sleep(2);
      await shell('input', 'swipe', '540', '1300', '540', '100', '150');
      await sleep(1);
      const gone = !(await shell('am', 'stack', 'list')).includes(APP);
      if (!gone && process.env.PHONE_SHOT) {
        await shell('screencap', '-p', '/sdcard/phone.png');
        await adb('pull', '/sdcard/phone.png', path.join(process.env.PHONE_SHOT, `swipe-${attempts}.png`));
        await shell('rm', '/sdcard/phone.png');
        console.log((await shell('am', 'stack', 'list')).split('\n').filter((line) => /test\.|example|taskId/.test(line)).join('\n'));
      }
      return gone;
    }, 25);
    await sleep(2);
    console.log(`        swiped away, it was told: ${told.filter((one) => one.what === 'state').map((one) => one.detail).join(', ')}; the process ${(await device.pid()) ? 'lives on' : 'is gone'}`);
    await device.home();
    await start();
    await settle(db);
    await none(db, 'a run swiped away from the recent ones');
  },

  async back() {
    const db = await fresh('back');
    network(false);
    plan.version = '1.0.0';
    const first = await start();
    await tell('message', { text: 'written without a network' });
    await sleep(2);
    check('nothing has left without a network', (await talks(db)).length === 0);
    await shell('input', 'keyevent', 'KEYCODE_BACK');
    // What it says as its engine is destroyed cannot leave any more: the activity is gone.
    await until('its activity gone', async () => !(await shell('dumpsys', 'activity', 'activities')).includes(`${APP}/.MainActivity`), 15);
    await sleep(2);
    check('the process lives on after the back button', (await device.pid()) === String(first.pid), [await device.pid(), first.pid]);
    network(true);
    const second = await start();
    check('opened again, `main` runs in the same process', second.pid === first.pid, [first.pid, second.pid]);
    await until('the message leaves in the second run', async () => (await talks(db)).length > 0, 90);
    await tell('flush');
    await sleep(5);
    const list = await talks(db);
    const written = list.length === 1 ? (await entries(db, list[0].id)).filter((one) => JSON.stringify(one).includes('written without a network')) : [];
    check('and is sent once', list.length === 1 && written.length === 1, { list, written });
    await settle(db);
    await none(db, 'a run left with the back button');
  },

  async killed() {
    const db = await fresh('killed');
    const run = await start();
    await arrives(db, run.installation, 'app_started');
    await killed();
    plan.version = '2.0.0';
    await start();
    await settle(db);
    await until('its session said to have crashed', async () => (await named(db, run.installation, 'session_crashed')).length > 0);
    const ends = (await reports(db)).filter((one) => one.kind === 'unclean-exit');
    check('killed in front, it is exactly one unclean end', (await unclean(db)) === 1 && ends.length === 1, await reports(db));
    check('in the version that ran', ends[0]?.release?.version === '1.0.0', ends[0]?.release);
    // Once more, so that a second telling would be seen.
    await device.home();
    await heard('state', 'paused');
    await endedBySystem();
    await start();
    await settle(db);
    const crashed = await named(db, run.installation, 'session_crashed');
    check('its session crashed once, in that version', crashed.length === 1 && crashed[0].sessionId === run.session && JSON.stringify(crashed[0]).includes('1.0.0') && !JSON.stringify(crashed[0]).includes('2.0.0'), { crashed, session: run.session });
    check('and it stays one', (await unclean(db)) === 1, await groups(db));
  },

  async close() {
    const db = await fresh('close');
    await start();
    commands.push({ do: 'close' });
    await heard('closed');
    await until('gone', async () => (await device.pid()) === '', 20);
    await start();
    await settle(db);
    await none(db, 'a run that called `Inlet.close()` and then `exit`');
  },

  async offline() {
    const db = await fresh('offline');
    const warm = await start();
    await arrives(db, warm.installation, 'app_started');
    await killed();
    network(false);
    const without = await start();
    check('without a network a config value is there', without.bossHealth === 240, without);
    check('and the installation is the same', without.installation === warm.installation, [warm.installation, without.installation]);
    await tell('track', { n: 200, text: 'offline_event' });
    await tell('capture', { text: 'offline report' });
    await tell('message', { text: 'offline message' });
    await sleep(2);
    if (!isIos) {
      const log = await adb('logcat', '-d', `--pid=${await device.pid()}`);
      check('without a network the console says nothing of a permission', !log.includes('may not use the network'), log.split('\n').filter((line) => line.includes('Inlet')));
    }
    await killed();
    check('nothing had left', (await named(db, warm.installation, 'offline_event')).length === 0);
    network(true);
    await start();
    await tell('flush');
    await arrives(db, warm.installation, 'offline_event', 200);
    await until('the message there', async () => (await talks(db)).length > 0, 90);
    await settle(db);
    // Once more, so that what would be sent a second time is.
    await device.home();
    await heard('state', 'paused');
    await endedBySystem();
    await start();
    await tell('flush');
    await sleep(10);
    const arrived = await named(db, warm.installation, 'offline_event');
    check('200 events tracked without a network arrive after a kill, once each', arrived.length === 200 && new Set(arrived.map((one) => one.params.i)).size === 200, { count: arrived.length });
    const list = await talks(db);
    check('the message once', list.length === 1 && (await entries(db, list[0].id)).length === 1, list);
    const messages = (await groups(db)).filter((one) => !JSON.stringify(one).includes('unclean-exit')).reduce((sum, one) => sum + one.count, 0);
    const offline = (await reports(db)).filter((one) => one.kind === 'message');
    check('each report once', messages === offline.length && offline.length === 2, { groups: await groups(db) });
  },

  async proxied() {
    const db = await fresh('proxied');
    const submissions = async () => (await api(`/feedback-databases/${env('FEEDBACK')}/submissions`)).submissions?.length;
    const before = await submissions();
    const run = await start();
    await arrives(db, run.installation, 'app_started');
    await tell('session');
    network(false);
    await tell('track', { n: 200, text: 'waiting_event' });
    await tell('capture', { text: 'waiting report' });
    await tell('capture', { text: 'waiting report' });
    await tell('message', { text: 'waiting message' });
    await tell('submit');
    check('everything waits', said('submitted')?.detail === 'pending' && (await talks(db)).length === 0 && (await submissions()) === before && (await reports(db)).length === 0, said('submitted'));
    await sleep(2);
    await killed();
    turnedAway = 0;
    through('lost');
    await start();
    await tell('flush');
    await sleep(8);
    check('a proxy answered what was sent with a 404', turnedAway > 0, turnedAway);
    check('and nothing was dropped for it', !said('dropped'), told.filter((one) => one.what === 'dropped'));
    await killed();
    through('open');
    await start();
    await tell('flush');
    await arrives(db, run.installation, 'waiting_event', 200);
    await until('the message there', async () => (await talks(db)).length > 0, 90);
    await until('the submission there', async () => (await submissions()) > before, 90);
    await settle(db);
    await tell('flush');
    await sleep(8);
    const arrived = await named(db, run.installation, 'waiting_event');
    check('Inlet back, 200 events arrive, once each', arrived.length === 200 && new Set(arrived.map((one) => one.params.i)).size === 200, { count: arrived.length });
    const list = await talks(db);
    check('the message once', list.length === 1 && (await entries(db, list[0].id)).length === 1, list);
    check('the submission once', (await submissions()) === before + 1, [before, await submissions()]);
    const count = (await groups(db)).filter((one) => !JSON.stringify(one).includes('unclean-exit')).reduce((sum, one) => sum + one.count, 0);
    // Two that waited, and the one of `settle`.
    check('each report once', count === 3, await groups(db));
  },

  async forget() {
    const db = await fresh('forget');
    const run = await start();
    await arrives(db, run.installation, 'app_started');
    await killed();
    network(false);
    await start();
    await tell('track', { n: 3, text: 'before_forget' });
    await tell('capture', { text: 'kept without a network' });
    await sleep(2);
    // A dead run holds the ID in its mark and its queue.
    await killed();
    await start();
    await tell('forget');
    await tell('track', { n: 3, text: 'after_forget' });
    network(true);
    await settle(db);
    await sleep(5);
    await device.home();
    await heard('state', 'paused');
    await endedBySystem();
    await start();
    await settle(db);
    const old = await events(db, run.installation);
    check('after forget, nothing that waited and nothing new arrives with the old ID', !old.some((one) => /forget/.test(one.name)), old.map((one) => one.name));
    const found = await reports(db);
    check('nor does a report, of this run or of a dead one, hold it', !JSON.stringify(found).includes(run.installation), found.map((one) => [one.kind, one.user, one.installationId]));
    await tell('enable');
    await tell('ids');
    const next = said('ids').detail.installation;
    check('and the next yes makes another', typeof next === 'string' && next !== run.installation, [run.installation, next]);
  },

  async background() {
    const db = await fresh('background');
    const run = await start();
    await arrives(db, run.installation, 'app_started');
    await device.home();
    await heard('state', 'paused');
    await endedBySystem();
    told = [];
    commands = [{ do: 'track', n: 1, text: 'woken' }, { do: 'capture', text: 'woken' }];
    const receiver = shell('am', 'broadcast', '-n', `${APP}/.Wake`);
    const woken = await heard('ready');
    check('started for a message in the background, there is no session', woken.session === null, woken);
    await heard('done', 'capture');
    // A report waits five seconds for a session before it leaves without one (FL-021).
    await sleep(7);
    await tell('flush');
    await receiver;
    await endedBySystem();
    check('nothing was shown', !told.some((one) => one.what === 'state' && one.detail === 'resumed'), told.filter((one) => one.what === 'state'));
    const after = await events(db, run.installation);
    check('no session: no second app_started', after.filter((one) => one.name === 'app_started').length === 1, after.map((one) => [one.name, one.sessionId]));
    await start();
    await settle(db);
    await arrives(db, run.installation, 'woken');
    check('what was tracked there arrives', true);
    await none(db, 'a run started in the background');
  },

  async permission(apks) {
    network(true);
    await adb('install', '-r', apks.without);
    try {
      await shell('pm', 'clear', APP);
      await shell('am', 'start', '-W', '-n', `${APP}/.MainActivity`);
      const running = await until('running', device.pid);
      const log = await until('the missing line said', async () => {
        const text = await adb('logcat', '-d', `--pid=${running}`);
        return text.includes('may not use the network') && text;
      }, 40).catch(async () => adb('logcat', '-d', `--pid=${running}`));
      check('without the INTERNET permission the console says which line is missing', log.includes('<uses-permission android:name="android.permission.INTERNET"/>'), log.split('\n').filter((line) => /flutter|Inlet/.test(line)).slice(-10));
    } finally {
      await adb('install', '-r', apks.with);
    }
  },
};

// --- The application ---

const WAKE = `package ${APP}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.embedding.engine.dart.DartExecutor

/** As a message wakes an application: Dart runs, and nothing is shown. */
class Wake : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val pending = goAsync()
        val engine = FlutterEngine(context.applicationContext)
        engine.dartExecutor.executeDartEntrypoint(DartExecutor.DartEntrypoint.createDefault())
        Handler(Looper.getMainLooper()).postDelayed({ engine.destroy(); pending.finish() }, 25000)
    }
}
`;

async function flutter(args, cwd) {
  const { status, stdout, stderr } = await run(version, args, { cwd, stdio: 'pipe', encoding: 'utf8', maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(`flutter ${args.join(' ')} failed:\n${stdout}${stderr}`);
  return stdout;
}

/** The package as it is committed, so that what others are changing in the tree is not tried. */
function copyOfThePackage() {
  const tar = execFileSync('git', ['archive', 'HEAD', '.'], { cwd: home, maxBuffer: 1 << 28 });
  const copy = path.join(root, 'inlet_flutter');
  mkdirSync(copy);
  execFileSync('tar', ['-x', '-C', copy], { input: tar });
  return copy;
}

async function project(name, hasPackage) {
  const cwd = path.join(root, name, 'phone');
  mkdirSync(path.dirname(cwd));
  await flutter(['create', `--platforms=${device.platforms}`, '--org=test.inlet', '--empty', 'phone'], path.dirname(cwd));
  if (hasPackage) await flutter(['pub', 'add', 'inlet_flutter', '--path=../../inlet_flutter'], cwd);
  cpSync(path.join(home, 'test/phone'), path.join(cwd, 'lib'), { recursive: true, filter: (from) => hasPackage || !/(main|size_with)\.dart$/.test(from) });
  return cwd;
}

const manifestOf = (cwd) => path.join(cwd, 'android/app/src/main/AndroidManifest.xml');

async function apk(cwd, target, defines, as) {
  await flutter(['build', 'apk', '--release', '--target-platform=android-arm64', `--target=lib/${target}.dart`, ...dartDefines(defines)], cwd);
  const file = path.join(root, `${as}.apk`);
  cpSync(path.join(cwd, 'build/app/outputs/flutter-apk/app-release.apk'), file);
  return file;
}

const definesOf = () => ({ INLET: `http://127.0.0.1:${proxy.address().port}`, KEY: env('PUBLISHABLE'), TOLD: `http://127.0.0.1:${listener.address().port}`, CRASH: env('CRASH'), ANALYTICS: env('ANALYTICS'), CONFIG: env('CONFIG'), FEEDBACK: env('FEEDBACK'), SUPPORT: env('SUPPORT') });
const dartDefines = (defines) => Object.entries(defines).map(([name, value]) => `--dart-define=${name}=${value}`);

async function buildIos() {
  const cwd = await project('trial', true);
  await flutter(['build', 'ios', '--simulator', '--debug', '--target=lib/main.dart', ...dartDefines({ ...definesOf(), UNCLEAN: 'true' })], cwd);
  return { with: path.join(cwd, 'build/ios/iphonesimulator/Runner.app') };
}

async function build() {
  const cwd = await project('trial', true);
  const manifest = readFileSync(manifestOf(cwd), 'utf8');
  writeFileSync(path.join(cwd, 'android/app/src/main/kotlin/test/inlet/phone/Wake.kt'), WAKE);
  const whole = manifest.replace('</application>', '    <receiver android:name=".Wake" android:exported="true"/>\n    </application>');
  const defines = definesOf();
  // The template allows the network in debug and profile builds alone.
  assert.ok(!whole.includes('android.permission.INTERNET'));
  writeFileSync(manifestOf(cwd), whole);
  const without = await apk(cwd, 'main', defines, 'without');
  writeFileSync(manifestOf(cwd), whole.replace('<application', '<uses-permission android:name="android.permission.INTERNET"/>\n    <application'));
  return { cwd, without, with: await apk(cwd, 'main', defines, 'with') };
}

// --- The figures of 9.5 ---

async function sizes(trial) {
  const plain = await project('plain', false);
  const web = async (cwd, target) => {
    const out = path.join(root, `web-${target}`);
    await flutter(['build', 'web', '--release', '--no-wasm-dry-run', `--target=lib/${target}.dart`, `--output=${out}`], cwd);
    const code = readFileSync(path.join(out, 'main.dart.js'));
    return [gzipSync(code, { level: 9 }).length, brotliCompressSync(code).length];
  };
  for (const cwd of [plain, trial]) writeFileSync(manifestOf(cwd), readFileSync(manifestOf(cwd), 'utf8').replace(/\s*<receiver[^>]*\/>/, ''));
  rmSync(path.join(trial, 'android/app/src/main/kotlin/test/inlet/phone/Wake.kt'));
  const without = await apk(plain, 'size_without', {}, 'size-without');
  const with_ = await apk(trial, 'size_with', {}, 'size-with');
  const listing = (file) => new Map(execFileSync('unzip', ['-v', file], { encoding: 'utf8' }).split('\n').map((line) => line.trim().split(/\s+/)).filter((cells) => cells.length === 8 && /^\d+$/.test(cells[0])).map((cells) => [cells[7], Number(cells[2])]));
  const [a, b] = [listing(without), listing(with_)];
  const grown = [...b].map(([name, size]) => [name, size - (a.get(name) ?? 0)]).filter(([, more]) => Math.abs(more) > 4096).sort((x, y) => y[1] - x[1]);
  console.log(`        arm64 release: ${statSync(with_).size - statSync(without).size} bytes more (${statSync(without).size} without), of which ${grown.map(([name, more]) => `${name} ${more}`).join(', ')}`);
  const [plainWeb, withWeb] = [await web(plain, 'size_without'), await web(trial, 'size_with')];
  console.log(`        web, main.dart.js: ${withWeb[0] - plainWeb[0]} bytes more gzipped (${plainWeb[0]} without), ${withWeb[1] - plainWeb[1]} with Brotli`);
  // Which packages of Dart the code of the release with it is.
  const report = await flutter(['build', 'apk', '--release', '--target-platform=android-arm64', '--analyze-size', '--target=lib/size_with.dart'], trial);
  console.log(report.split('\n').filter((line) => /(package:|dart:)[a-z_.]+ /.test(line) && /(inlet|path_provider|jni|crypto|dart:(_http|io|convert|async|core))/.test(line)).join('\n'));
}

async function figures(apks) {
  const db = await fresh('figures');
  const inits = [];
  for (let i = 0; i < 5; i += 1) {
    inits.push((await start()).initUs);
    await killed();
  }
  await start();
  commands.push({ do: 'figures' });
  const measured = await heard('figures', undefined, 120);
  console.log(`        init, five starts, us: ${inits.join(', ')}`);
  console.log(`        calls and gaps, us: ${JSON.stringify(measured)}`);
  // The longest piece of a start: with nothing on the device, then with everything waiting.
  const gapOfAStart = async () => {
    plan.gap = true;
    await start();
    const gap = await heard('startGap', undefined, 40);
    delete plan.gap;
    await killed();
    return gap;
  };
  const gaps = { empty: [], waiting: [] };
  for (let i = 0; i < 3; i += 1) {
    await killed();
    network(true);
    await device.wipe();
    gaps.empty.push(await gapOfAStart());
    await start();
    await tell('session');
    network(false);
    await tell('track', { n: 500, text: 'waiting' });
    for (let n = 0; n < 20; n += 1) await tell('capture', { text: `waiting ${n}` });
    await tell('message', { text: 'waiting', picture: true });
    await tell('submit');
    await sleep(2);
    await killed();
    network(true);
    gaps.waiting.push(await gapOfAStart());
  }
  console.log(`        longest piece of the main isolate [idle before, from init on], us: ${JSON.stringify(gaps)}`);
  await sizes(apks.cwd);
}

/** What a simulator cannot make. */
const ofAndroid = ['swipe', 'back', 'background', 'permission'];

try {
  for (const one of [listener, proxy]) await new Promise((resolve) => one.listen(0, '127.0.0.1', resolve));
  await device.open();
  copyOfThePackage();
  const apps = await (isIos ? buildIos() : build());
  await device.install(apps.with);
  if (asked.includes('--figures')) await figures(apps);
  else {
    for (const name of only ?? Object.keys(trials).filter((one) => !isIos || !ofAndroid.includes(one))) {
      console.log(name);
      const began = Date.now();
      network(true);
      try {
        await trials[name](apps);
      } catch (error) {
        check(`the trial ${name} went to its end`, false, undefined);
        console.log(error.message);
      }
      await killed();
      console.log(`        ${Math.round((Date.now() - began) / 1000)} s`);
    }
    console.log(failed ? `${failed} FAILED` : 'all passed');
  }
} finally {
  await device.close();
  for (const one of [listener, proxy]) {
    one.close();
    one.closeAllConnections();
  }
  rmSync(root, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
