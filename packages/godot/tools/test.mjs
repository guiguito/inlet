/**
 * Runs the tests of a folder of tests/ on one version of Godot, or on all of them: node tools/test.mjs unit [filter] [--godot=4.5.2|all]
 * Each version has a copy of the project, since what the editor imports is of one version, and a `user://` of its own.
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST, VERSIONS, godot } from './godot.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const asked = process.argv.slice(2);
const [folder = 'unit', filter = ''] = asked.filter((one) => !one.startsWith('--'));
const which = asked.find((one) => one.startsWith('--godot='))?.slice(8) ?? process.env.GODOT_VERSION ?? LATEST;

/** Where Godot puts a `user://` that has a name of its own. */
const userDirs = process.platform === 'darwin' ? path.join(homedir(), 'Library/Application Support') : (process.env.XDG_DATA_HOME ?? path.join(homedir(), '.local/share'));

const UNREAD = /SCRIPT ERROR: (?:Parse|Compile) Error/;

async function run(version) {
  const executable = await godot(version);
  const copy = mkdtempSync(path.join(tmpdir(), `inlet-godot-${version}-`));
  const start = (args) => new Promise((resolve) => {
    const child = spawn(executable, ['--headless', '--path', copy, ...args]);
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (out += data));
    // A test that never ends has its own limit; this is for an engine that hangs.
    const limit = setTimeout(() => child.kill('SIGKILL'), 600_000);
    child.on('close', (code) => (clearTimeout(limit), resolve({ code: code ?? 1, out })));
  });
  try {
    cpSync(project, copy, { recursive: true, filter: (from) => !/[\\/](\.godot|node_modules|build)$/.test(from) });
    // Without the window of the demo: a test that presses on a place of the screen counts its pixels. Nor its way to start.
    const settings = path.join(copy, 'project.godot');
    writeFileSync(settings, readFileSync(settings, 'utf8').replace(/^window\/.*\n/gm, '').replace(/^auto_start=.*\n/m, '').replace('[application]', `[application]\nconfig/use_custom_user_dir=true\nconfig/custom_user_dir_name="${path.basename(copy)}"`));
    const imported = await start(['--import']);
    if (UNREAD.test(imported.out)) return { version, code: 1, out: imported.out };
    const ran = await start(['-s', 'res://tests/run.gd', '--', folder, filter]);
    // A script that cannot be read ends with 0 all the same: only a run that counted its tests has passed.
    return { version, out: ran.out, code: ran.code || (/^[1-9]\d* tests, 0 failed$/m.test(ran.out) && !UNREAD.test(ran.out) ? 0 : 1) };
  } finally {
    rmSync(copy, { recursive: true, force: true });
    rmSync(path.join(userDirs, path.basename(copy)), { recursive: true, force: true });
  }
}

const results = await Promise.all((which === 'all' ? VERSIONS : [which]).map(run));
for (const { version, code, out } of results) console.log(`Godot ${version}\n${out.replace(/^Godot Engine.*\n\n?/m, '').trimEnd()}\n${code === 0 ? 'passed' : `FAILED (${code})`}\n`);
// Not `process.exit`, which leaves out what a pipe has not taken yet: the end, where the failures are.
process.exitCode = results.some(({ code }) => code !== 0) ? 1 : 0;
