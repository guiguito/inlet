/**
 * Analyses the package and runs a folder of test/ on one version of Flutter, or on all: node tool/test.mjs unit [filter] [--flutter=3.41.9|all] [--lowest]
 * `example` analyses and tests the example application.
 * Each version has a copy of the package, since what `pub get` leaves is of one version. `--lowest`: with the oldest dependencies allowed.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST, VERSIONS, flutter } from './flutter.mjs';

const packages = fileURLToPath(new URL('../../', import.meta.url));
const asked = process.argv.slice(2);
const [folder = 'unit', filter = ''] = asked.filter((one) => !one.startsWith('--'));
const which = asked.find((one) => one.startsWith('--flutter='))?.slice(10) ?? process.env.FLUTTER_VERSION ?? LATEST;
const lowest = asked.includes('--lowest');

async function run(version) {
  const executable = await flutter(version);
  const root = mkdtempSync(path.join(tmpdir(), `inlet-flutter-${version}-`));
  const copy = path.join(root, 'inlet_flutter');
  const cwd = folder === 'example' ? path.join(copy, 'example') : copy;
  let out = '';
  const start = (...args) => new Promise((resolve) => {
    const child = spawn(executable, ['--suppress-analytics', '--no-version-check', ...args], { cwd });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (out += data));
    const limit = setTimeout(() => child.kill('SIGKILL'), 600_000);
    child.on('close', (code) => (clearTimeout(limit), resolve(code === 0)));
  });
  try {
    cpSync(path.join(packages, 'inlet_flutter'), copy, { recursive: true, filter: (from) => !/[\\/](\.dart_tool|build|ephemeral|pubspec\.lock)$/.test(from) });
    cpSync(path.join(packages, 'godot/tests/examples'), path.join(root, 'godot/tests/examples'), { recursive: true });
    const tests = folder === 'example' ? 'test' : path.join('test', folder);
    const files = readdirSync(path.join(cwd, tests), { recursive: true }).filter((one) => one.endsWith('_test.dart') && one.includes(filter)).map((one) => path.join(tests, one));
    if (files.length === 0) return { version, ok: false, out: `No test in test/${folder} has "${filter}" in its name.` };
    const ok = await start('pub', 'get')
      // Ours alone: the oldest of what they bring themselves does not compile with the Dart of today (platform 3.0.0).
      && (!lowest || await start('pub', 'downgrade', 'crypto', 'path_provider', 'web'))
      && (filter !== '' || (folder !== 'unit' && folder !== 'example') || await start('analyze', '--no-pub', 'lib', 'test'))
      && await start('test', '--no-pub', '--reporter=failures-only', ...(folder === 'web' ? ['--platform=chrome'] : []), ...(folder === 'contract' ? ['--concurrency=1'] : []), ...files);
    return { version, ok, out };
  } finally {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
}

const results = await Promise.all((which === 'all' ? VERSIONS : [which]).map(run));
for (const { version, ok, out } of results) console.log(`Flutter ${version}\n${ok ? out.trimEnd().split('\n').slice(-6).join('\n') : out.trimEnd()}\n${ok ? 'passed' : 'FAILED'}\n`);
process.exitCode = results.every(({ ok }) => ok) ? 0 : 1;
