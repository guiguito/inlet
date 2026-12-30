/**
 * An exported game on an Android emulator or device that adb sees: the five modules, a game put away, killed there, killed in
 * front, and played without a network (GD-033, GD-046, GD-102).
 *   INLET_TEST_SLOT=3 node tools/with-server.mjs --built -- node tools/phone.mjs [--debug] [--offline]
 * About nine minutes, since a run is known to be dead after three.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST, godot } from './godot.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const env = (name) => process.env[`INLET_TEST_${name}`];
const kind = process.argv.includes('--debug') ? 'debug' : 'release';
const APP = 'test.inlet.phone';
const sdk = process.env.ANDROID_HOME ?? path.join(homedir(), 'Library/Android/sdk');
const adb = (...args) => execFileSync(path.join(sdk, 'platform-tools/adb'), args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const shell = (...args) => adb('shell', ...args);
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const work = mkdtempSync(path.join(tmpdir(), 'inlet-godot-phone-'));

async function api(route) {
  const response = await fetch(`${env('URL')}/v1${route}`, { headers: { authorization: `Bearer ${env('SECRET')}` } });
  if (!response.ok) throw new Error(`${route} answered ${response.status}: ${await response.text()}`);
  return response.json();
}

async function build() {
  const executable = await godot(LATEST, { templates: true });
  const editor = path.join(path.dirname(executable), '../../../editor_data');
  // Of a Godot of its own (`._sc_`), and not of one somebody uses here.
  const settings = { java_sdk_path: process.env.JAVA_HOME ?? '/Applications/Android Studio.app/Contents/jbr/Contents/Home', android_sdk_path: sdk, debug_keystore: path.join(homedir(), '.android/debug.keystore'), debug_keystore_user: 'androiddebugkey', debug_keystore_pass: 'android' };
  mkdirSync(editor, { recursive: true });
  writeFileSync(path.join(editor, `editor_settings-${LATEST.split('.').slice(0, 2).join('.')}.tres`), `[gd_resource type="EditorSettings" format=3]\n\n[resource]\n${Object.entries(settings).map(([key, value]) => `export/android/${key} = ${JSON.stringify(value)}`).join('\n')}\n`);
  const copy = path.join(work, 'game');
  cpSync(project, copy, { recursive: true, filter: (from) => !/[\\/](\.godot|node_modules|build)$/.test(from) });
  const file = path.join(copy, 'project.godot');
  const url = env('URL').replace('127.0.0.1', '10.0.2.2');
  const ids = ['crash', 'analytics', 'config', 'feedback', 'support'].map((one) => `${one}/database_id="${env(one.toUpperCase())}"`).join('\n');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^run\/main_scene=.*\n/m, '').replace('auto_start=false', 'auto_start=true')
    .replace('[application]', '[application]\nrun/main_scene="res://tests/exported/phone.tscn"\nrun/flush_stdout_on_print=true')
    .replace('[debug]\n', '[debug]\n\nsettings/gdscript/always_track_call_stacks=true')
    .replace('[editor_plugins]', `[inlet]\n\nbase_url="${url}"\npublishable_key="${env('PUBLISHABLE')}"\n${ids}\n\n[editor_plugins]`));
  writeFileSync(path.join(copy, 'export_presets.cfg'), `[preset.0]\nname="android"\nplatform="Android"\nrunnable=true\nexport_filter="all_resources"\ninclude_filter=""\nexclude_filter=""\n[preset.0.options]\narchitectures/arm64-v8a=true\narchitectures/armeabi-v7a=false\npackage/unique_name="${APP}"\npermissions/internet=true\n`);
  const keys = Object.fromEntries([['PATH', settings.debug_keystore], ['USER', 'androiddebugkey'], ['PASSWORD', 'android']].map(([key, value]) => [`GODOT_ANDROID_KEYSTORE_RELEASE_${key}`, value]));
  const run = (...args) => spawnSync(executable, ['--headless', '--path', copy, ...args], { encoding: 'utf8', timeout: 600_000, env: { ...process.env, ...keys } });
  run('--import');
  const apk = path.join(work, 'game.apk');
  const { stdout, stderr } = run(`--export-${kind}`, 'android', apk);
  if (!existsSync(apk)) throw new Error(`The export failed.\n${stdout}${stderr}`);
  return apk;
}

const told = (what) => adb('logcat', '-d', '-s', 'godot:*').split('\n').flatMap((line) => (line.includes('TOLD ') ? [JSON.parse(line.slice(line.indexOf('TOLD ') + 5))] : [])).filter(([one]) => one === what).map(([, detail]) => detail);
async function until(what, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; told(what).length === 0; await sleep(0.5)) if (Date.now() > end) throw new Error(`Never ${what}.\n${adb('logcat', '-d', '-s', 'godot:*', 'AndroidRuntime:E')}`);
  return told(what)[0];
}
const start = () => (adb('logcat', '-c'), shell('am', 'start', '-W', '-n', `${APP}/com.godot.game.GodotAppLauncher`));
const home = () => shell('input', 'keyevent', 'KEYCODE_HOME');
/** As the system does it: at once, and the game is told nothing. */
const kill = () => shell('am', 'force-stop', APP);

const groups = async () => (await api(`/crash-databases/${env('CRASH')}/groups`)).groups;
const unclean = async () => (await groups()).filter((one) => JSON.stringify(one).includes('unclean-exit')).reduce((sum, one) => sum + one.count, 0);
async function events(installation) {
  const all = [];
  for (let cursor = ''; cursor !== null; ) {
    const page = await api(`/analytics-databases/${env('ANALYTICS')}/profiles/installations/${installation}/events${cursor && `?cursor=${encodeURIComponent(cursor)}`}`);
    all.push(...page.events);
    cursor = page.nextCursor ?? null;
  }
  return all;
}
const check = (words, holds, detail = '') => (console.log(`  ${holds ? 'ok  ' : 'FAIL'}  ${words}${holds ? '' : ` ${JSON.stringify(detail)}`}`), holds || (process.exitCode = 1));

try {
  adb('install', '-r', await build());
  shell('pm', 'clear', APP);
  start();
  const first = await until('started');
  const done = await until('done');
  console.log('  what it costs here, in us:', JSON.stringify(told('cost_us')[0]), 'worst frame, ms:', done.worst_frame_ms);
  check('the run is watched', first.watching === true, first);
  check('a config value arrives', told('config')[0].boss_health === 240, told('config'));
  check('a submission with a screenshot is stored', JSON.stringify(told('submitted')[0]) === '[true,"accepted"]', told('submitted'));
  check('nothing was dropped', told('crash_dropped').length + told('event_dropped').length === 0, [told('crash_dropped'), told('event_dropped')]);
  await sleep(6);
  const list = await groups();
  check('the pushed error is a group, with the function of the game', list.some((one) => JSON.stringify(one).includes('PushedError') && JSON.stringify(one).includes('_ready')), list);
  const profile = await api(`/analytics-databases/${env('ANALYTICS')}/profiles/installations/${done.installation}`);
  check('the version of Android is one a person reads', JSON.stringify(profile).includes('"android"') && !JSON.stringify(profile).includes(first.version), profile);
  const talks = await api(`/support-databases/${env('SUPPORT')}/conversations?view=all`);
  check('the message is in the inbox', talks.conversations.length === 1, talks);

  home();
  await sleep(6);
  check('what was tracked as it was put away has arrived', (await events(done.installation)).some(({ name }) => name === 'put_away'), (await events(done.installation)).slice(0, 5).map(({ name }) => name));
  // --offline: the last trial alone.
  if (!process.argv.includes('--offline')) {
    kill();
    start();
    await until('done');
    await sleep(200);
    check('a game that the system ended in the background is no crash', (await unclean()) === 0, await groups());

    kill();
    start();
    await until('done');
    await sleep(200);
    check('one that was killed in front is one unclean end', (await unclean()) === 1, await groups());
  }

  const before = (await events(done.installation)).filter(({ name }) => name === 'level_done').length;
  home();
  await sleep(3);
  kill();
  shell('cmd', 'connectivity', 'airplane-mode', 'enable');
  start();
  await until('done', 90);
  check('without a network a config value is there', told('config')[0].boss_health === 240, told('config'));
  await sleep(3);
  kill();
  shell('cmd', 'connectivity', 'airplane-mode', 'disable');
  await sleep(8);
  start();
  await until('done');
  // Three minutes, after which the run before is known to be dead and what it left is taken; then its batches leave, an interval
  // apart. A minute more than that, so that one that came twice is seen too.
  await sleep(260);
  const after = (await events(done.installation)).filter(({ name }) => name === 'level_done').length;
  check('what was tracked without a network arrives once, by the run after', after - before === 2, { before, after });
} finally {
  try {
    shell('cmd', 'connectivity', 'airplane-mode', 'disable');
    adb('uninstall', APP);
  } catch {}
  rmSync(work, { recursive: true, force: true });
}
