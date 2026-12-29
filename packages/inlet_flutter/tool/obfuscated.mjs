/**
 * What only a release shows, on an Android emulator or device that adb sees, and in browsers.
 *
 *   node tool/obfuscated.mjs shapes [android] [web] [--flutter=3.50.4]
 *     builds an application that makes every mistake of test/support/provoke.dart, and keeps what Dart and Flutter say of them in
 *     test/support/dart_shapes.json, which the unit tests hold the redaction to (FL-044).
 *   INLET_TEST_SLOT=6 node ../godot/tools/with-server.mjs --built -- node tool/obfuscated.mjs [--flutter=3.50.4]
 *     reads back from a real Inlet what an obfuscated release reported, and names its lines with Dart's decoder (FL-051, FL-052).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as playwright from '@playwright/test';
import { VERSIONS, run } from './flutter.mjs';

const asked = process.argv.slice(2);
const versions = asked.filter((one) => one.startsWith('--flutter=')).map((one) => one.slice(10));
if (versions.length === 0) versions.push(VERSIONS[0], VERSIONS.at(-1));
const root = mkdtempSync(path.join(tmpdir(), 'inlet-flutter-release-'));
const home = fileURLToPath(new URL('..', import.meta.url));
const APP = 'test.inlet.obfuscated';
/** Of this machine, that the device reaches as its own. Ours alone are given back: the device may be others' too. */
const ports = [];
const adb = (...args) => execFileSync(path.join(process.env.ANDROID_HOME ?? path.join(homedir(), 'Library/Android/sdk'), 'platform-tools/adb'), args, { encoding: 'utf8', maxBuffer: 1 << 28 });

/** An application of its own, with the package and what the tests share beside it. */
async function project(version) {
  const cwd = path.join(root, version, 'obfuscated');
  mkdirSync(path.dirname(cwd), { recursive: true });
  await flutter(version, ['create', '--platforms=android,web', '--org=test.inlet', '--empty', 'obfuscated'], path.dirname(cwd));
  cpSync(home, path.join(root, version, 'inlet_flutter'), { recursive: true, filter: (from) => !/[\\/](\.dart_tool|build|pubspec\.lock)$/.test(from) });
  await flutter(version, ['pub', 'add', 'inlet_flutter', '--path=../inlet_flutter'], cwd);
  for (const one of ['support', 'shapes']) cpSync(path.join(home, 'test', one), path.join(cwd, 'lib', one), { recursive: true, filter: (from) => !/(harness|fake_platform|probe_module|examples)\.dart$|\.json$/.test(from) });
  const manifest = path.join(cwd, 'android/app/src/main/AndroidManifest.xml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('<application', '<uses-permission android:name="android.permission.INTERNET"/>\n    <application'));
  return cwd;
}

async function flutter(version, args, cwd) {
  const { status, stdout, stderr } = await run(version, args, { cwd, stdio: 'pipe', encoding: 'utf8', maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(`flutter ${args.join(' ')} failed:\n${stdout}${stderr}`);
}

/** Listens for what an application says once. */
async function listener() {
  const told = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
      if (request.method === 'POST') told.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    close: () => server.close(),
    next: async (seconds = 100) => {
      for (const end = Date.now() + seconds * 1000; told.length === 0; await new Promise((resolve) => setTimeout(resolve, 100))) {
        if (Date.now() > end) throw new Error('The application said nothing.');
      }
      return told.shift();
    },
  };
}

async function onAndroid(version, cwd, target, defines, how) {
  const symbols = path.join(root, version, 'symbols');
  await flutter(version, ['build', 'apk', how === 'debug' ? '--debug' : '--release', '--target-platform=android-arm64', `--target=${target}`, ...(how === 'obfuscated' ? ['--obfuscate', `--split-debug-info=${symbols}`] : []), ...Object.entries(defines).map(([key, value]) => `--dart-define=${key}=${value}`)], cwd);
  adb('install', '-r', path.join(cwd, 'build/app/outputs', `flutter-apk/app-${how === 'debug' ? how : 'release'}.apk`));
  // Each time: whoever else uses the device may have taken them away.
  for (const one of ports) adb('reverse', `tcp:${one}`, `tcp:${one}`);
  adb('shell', 'am', 'start', '-W', '-n', `${APP}/.MainActivity`);
  return symbols;
}

async function inBrowsers(version, cwd, target, defines, kind, listen, hear) {
  const out = path.join(root, version, kind);
  await flutter(version, ['build', 'web', '--release', '--no-web-resources-cdn', `--target=${target}`, `--output=${out}`, ...(kind === 'wasm' ? ['--wasm'] : ['--no-wasm-dry-run']), ...Object.entries(defines).map(([key, value]) => `--dart-define=${key}=${value}`)], cwd);
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };
  const server = createServer((request, response) => {
    const file = path.join(out, path.normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname)).replace(/^\/$/, '/index.html'));
    if (!existsSync(file)) return response.writeHead(404).end();
    response.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const name of ['chromium', 'firefox', 'webkit']) {
      const browser = await playwright[name].launch();
      const printed = [];
      try {
        const page = await browser.newPage();
        page.on('console', (message) => printed.push(message.text()));
        await page.goto(`http://localhost:${server.address().port}/`);
        hear(name, await listen());
      } catch (error) {
        throw new Error(`${name}: ${error.message} It had printed:\n${printed.slice(-20).join('\n')}`);
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
  }
}

/** Each text once, with where it was said. */
function keep(found) {
  const file = path.join(home, 'test/support/dart_shapes.json');
  const rows = new Map();
  const add = (where, name, text) => {
    const key = JSON.stringify([name, text]);
    rows.set(key, { name, text, on: [...new Set([...(rows.get(key)?.on ?? []), where])].sort() });
  };
  if (existsSync(file)) for (const { name, text, on } of JSON.parse(readFileSync(file, 'utf8'))) for (const where of on) if (!(where in found)) add(where, name, text);
  // Ports and folders of one moment say nothing.
  const steady = (text) => text.replace(/localhost:\d+/g, 'localhost:40000').replace(/port = \d+/g, 'port = 40000').replace(/127\.0\.0\.1:(?!9\b)\d+/g, '127.0.0.1:40000').replace(/quillfeather[A-Za-z0-9]{6}(?=\/zoe)/g, 'quillfeatherABCDEF').replace(/(?<=#)[0-9a-f]{5}\b/g, '0a1b2');
  for (const [where, texts] of Object.entries(found)) for (const [name, text] of Object.entries(texts)) add(where, name, steady(text));
  writeFileSync(file, `[\n${[...rows.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.on[0] < b.on[0] ? -1 : 1).map((row) => JSON.stringify(row)).join(',\n')}\n]\n`);
}

async function shapes() {
  const kinds = asked.slice(1).filter((one) => !one.startsWith('--'));
  const wants = (kind) => kinds.length === 0 || kinds.includes(kind);
  const heard = (where, texts) => (console.log(`${where}: ${Object.keys(texts).length} errors`), keep({ [where]: texts }));
  const listen = await listener();
  const defines = { TOLD: `http://127.0.0.1:${listen.port}` };
  try {
    for (const version of versions) {
      const cwd = await project(version);
      if (wants('web')) for (const kind of ['js', 'wasm']) await inBrowsers(version, cwd, 'lib/shapes/main.dart', defines, kind, listen.next, (browser, texts) => heard(`${kind} ${version}, ${browser}`, texts));
      if (wants('android')) {
        ports.push(listen.port);
        for (const how of ['obfuscated', '', 'debug']) {
          await onAndroid(version, cwd, 'lib/shapes/main.dart', defines, how);
          heard(`android ${version}${how && `, ${how}`}`, await listen.next());
        }
      }
    }
  } finally {
    listen.close();
  }
}

const env = (name) => process.env[`INLET_TEST_${name}`] ?? (() => { throw new Error(`INLET_TEST_${name} is not there: run it with with-server.mjs.`); })();
async function api(route, body) {
  const response = await fetch(`${env('URL')}/v1${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${env('SECRET')}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  if (!response.ok) throw new Error(`${route} answered ${response.status}: ${await response.text()}`);
  return response.json();
}

/** Dart's own decoder, as the README shows it, in a project beside the application. */
function decoder(version) {
  const cwd = path.join(root, 'decoder');
  const dart = path.join(home, '../../.dev/flutter', VERSIONS.at(-1), 'flutter/bin/dart');
  if (!existsSync(cwd)) {
    mkdirSync(cwd);
    writeFileSync(path.join(cwd, 'pubspec.yaml'), 'name: decoder\nenvironment:\n  sdk: ^3.11.0\ndependencies:\n  native_stack_traces: ^0.7.0\n');
    execFileSync(dart, ['pub', 'get'], { cwd, stdio: 'pipe' });
  }
  return (trace, symbols) => {
    const file = path.join(cwd, `trace-${version}.txt`);
    writeFileSync(file, trace);
    return execFileSync(dart, ['run', 'native_stack_traces:decode', 'translate', '-d', path.join(symbols, 'app.android-arm64.symbols'), '-i', file], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
}

async function report(version) {
  const { id: database } = await api(`/projects/${env('PROJECT')}/crash-databases`, { name: `Flutter ${version}` });
  const cwd = await project(version);
  const listen = await listener();
  try {
    ports.push(listen.port, new URL(env('URL')).port);
    const symbols = await onAndroid(version, cwd, 'lib/shapes/report.dart', { INLET: env('URL'), KEY: env('PUBLISHABLE'), CRASH: database, TOLD: `http://127.0.0.1:${listen.port}` }, 'obfuscated');
    const pid = adb('shell', 'pidof', APP).trim();
    const cost = await listen.next();
    const found = [];
    for (const { id } of (await api(`/crash-databases/${database}/groups`)).groups) {
      const all = Object.values(await api(`/crash-databases/${database}/groups/${id}/reports`)).find(Array.isArray);
      for (const one of all) found.push(await api(`/crash-databases/${database}/reports/${one.id}`));
    }
    const envelopes = found.map((one) => one.envelope ?? one);
    // The one of 200 frames is that of 300 again.
    assert.equal(envelopes.length, 3, JSON.stringify(envelopes));
    const all = JSON.stringify(envelopes);
    assert.doesNotMatch(all, /quill|zoe/i);
    assert.doesNotMatch(all, /\bpid\b|\btid\b/);
    assert.ok(!all.includes(` ${pid},`));
    // What memory gives: a library of Android stands above 0x70_0000_0000.
    assert.doesNotMatch(all, /abs 0000007/);
    const timer = envelopes.find((one) => one.exception.type === 'StateError');
    const deep = envelopes.find((one) => one.context.cart);
    // Captured without a trace: the first frame is who called.
    const byHand = envelopes.find((one) => one !== timer && one !== deep);
    assert.equal(timer.exception.message, '<redacted>');
    assert.equal(deep.exception.message, 'Invalid radix-10 number (at character 1)');
    assert.equal(deep.context.cart.length, 12000);
    assert.equal(deep.exception.frames.length, 30);
    const decode = decoder(version);
    for (const [envelope, name] of [[timer, 'Till.payFor'], [deep, 'Till.deeper'], [byHand, 'Till.refund']]) {
      assert.ok(envelope.exception.frames.every((frame) => frame.inApp && /^\+0x[0-9a-f]+$/.test(frame.function)), JSON.stringify(envelope.exception.frames));
      const { buildId, architecture, trace } = envelope.context.flutter;
      assert.match(buildId, /^[0-9a-f]{32}$/);
      assert.equal(architecture, 'arm64');
      const named = decode(trace, symbols);
      const line = readFileSync(path.join(cwd, 'lib/shapes/report.dart'), 'utf8').split('\n').findIndex((one) => one.includes(` ${name.slice(5)}(`)) + 1;
      if (envelope === byHand) assert.match(named.split('\n').find((one) => /^#0/.test(one.trim())) ?? '', /Till\.refund/, named);
      assert.match(named, new RegExp(`${name.replace('.', '\\.')} \\(.*report\\.dart:${line}`), named);
    }
    console.log(`  ok    ${version}: ${envelopes.length} reports, and Dart's decoder names Till.payFor and Till.deeper with their lines. An error of 200 frames costs ${cost.first.toFixed(2)} ms, and ${cost.repeated.toFixed(3)} ms each time after`);
  } finally {
    listen.close();
  }
}

try {
  if (asked[0] === 'shapes') await shapes();
  else for (const version of versions) await report(version);
} finally {
  if (ports.length > 0) for (const end of [['uninstall', APP], ...ports.map((one) => ['reverse', '--remove', `tcp:${one}`])]) {
    try {
      adb(...end);
    } catch {
      // It was never there.
    }
  }
  rmSync(root, { recursive: true, force: true });
}
