/**
 * What an exported game reports (GD-041 to GD-046), which the editor's own program cannot show: release exports with and
 * without call stacks and a debug one, of the oldest and the latest Godot that has templates here, run and killed on this Mac.
 *   INLET_TEST_SLOT=3 node tools/with-server.mjs --built -- node tools/crash-exported.mjs [--godot=4.8] [--quick]
 * It takes four minutes, three of them those after which a run that was killed is known to be dead; --quick leaves these out.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST, VERSIONS, godot } from './godot.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const env = (name) => process.env[`INLET_TEST_${name}`];
const versions = process.argv.find((one) => one.startsWith('--godot='))?.slice(8).split(',') ?? [VERSIONS[0], LATEST];
const isQuick = process.argv.includes('--quick');
const work = mkdtempSync(path.join(tmpdir(), 'inlet-godot-exported-'));
const userDirs = [];
const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(route, body) {
  const response = await fetch(`${env('URL')}/v1${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${env('SECRET')}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  if (!response.ok) throw new Error(`${route} answered ${response.status}: ${await response.text()}`);
  return response.json();
}

/** A build of its own database, and its folder of the player. One after the other: exports share a cache by the project's name. */
async function build(version, { kind, stacks }) {
  const name = `inlet-${version}-${kind}-${stacks ? 'stacks' : 'none'}-${path.basename(work)}`;
  const crash = (await api(`/projects/${env('PROJECT')}/crash-databases`, { name })).id;
  const copy = path.join(work, name);
  const executable = await godot(version, { templates: true });
  cpSync(project, copy, { recursive: true, filter: (from) => !/[\\/](\.godot|node_modules|build)$/.test(from) });
  const settings = path.join(copy, 'project.godot');
  const head = `[application]\nrun/main_scene="res://tests/exported/game.tscn"\nrun/flush_stdout_on_print=true\nconfig/use_custom_user_dir=true\nconfig/custom_user_dir_name="${name}"`;
  const inlet = `[inlet]\n\nbase_url="${env('URL')}"\npublishable_key="${env('PUBLISHABLE')}"\ncrash/database_id="${crash}"\n\n`;
  writeFileSync(settings, readFileSync(settings, 'utf8').replace(/^run\/main_scene=.*\n/m, '').replace('auto_start=false', 'auto_start=true').replace('config/name="Inlet demo"', `config/name="${name}"`).replace('[application]', head).replace('[debug]\n', `[debug]\n\nsettings/gdscript/always_track_call_stacks=${stacks}`).replace('[editor_plugins]', `${inlet}[editor_plugins]`));
  writeFileSync(path.join(copy, 'export_presets.cfg'), `[preset.0]\nname="mac"\nplatform="macOS"\nrunnable=true\nexport_filter="all_resources"\nexport_path=""\n[preset.0.options]\nbinary_format/architecture="universal"\napplication/bundle_identifier="test.inlet.${kind}"\ncodesign/codesign=1\n`);
  userDirs.push(path.join(homedir(), 'Library/Application Support', name));
  const run = (...args) => spawnSync(executable, ['--headless', '--path', copy, ...args], { encoding: 'utf8', timeout: 600_000 });
  run('--import');
  const zip = path.join(work, `${name}.zip`);
  const { stdout, stderr } = run(`--export-${kind}`, 'mac', zip);
  // It ends with 0 also when it could not.
  if (!existsSync(zip)) throw new Error(`The export failed.\n${stdout}${stderr}`);
  const out = path.join(work, `${name}-app`);
  execFileSync('unzip', ['-qo', zip, '-d', out]);
  rmSync(zip);
  const app = readdirSync(out).find((one) => one.endsWith('.app'));
  const macos = path.join(out, app, 'Contents/MacOS');
  return { name, crash, program: path.join(macos, readdirSync(macos)[0]) };
}

/** A run of the game: what it told, and all it printed. */
function play(game, mode) {
  const child = spawn(game.program, ['--headless', '--', mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const run = { child, out: '', ended: new Promise((resolve) => child.on('exit', (code, signal) => (children.delete(child), resolve(signal ?? code)))) };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (run.out += data));
  run.told = (what) => run.out.split('\n').filter((line) => line.startsWith('TOLD ')).map((line) => JSON.parse(line.slice(5))).filter(([one]) => one === what).map(([, detail]) => detail);
  run.until = async (what, seconds = 30) => {
    for (const end = Date.now() + seconds * 1000; run.told(what).length === 0; await sleep(50)) if (Date.now() > end) throw new Error(`${game.name} ${mode}: never ${what}\n${run.out}`);
    return run.told(what)[0];
  };
  return run;
}

async function reports(game) {
  const list = (answer) => Object.values(answer).find(Array.isArray);
  const found = [];
  for (const group of list(await api(`/crash-databases/${game.crash}/groups`))) {
    for (const { id } of list(await api(`/crash-databases/${game.crash}/groups/${group.id}/reports`))) found.push({ group, report: await api(`/crash-databases/${game.crash}/reports/${id}`) });
  }
  return found.map(({ group, report }) => ({ group, envelope: report.envelope ?? report }));
}

const top = ({ envelope }) => `${envelope.exception?.type} ${envelope.exception?.frames[0]?.function} ${envelope.exception?.frames[0]?.file}`;
const HERE = 'res://tests/exported/game.gd';

async function errors(game, expected, ofConsole) {
  const run = play(game, 'err');
  assert.equal(await run.ended, 0, run.out);
  const found = await reports(game);
  assert.deepEqual(found.map(top).sort(), [...expected].sort(), run.out);
  const all = JSON.stringify(found);
  for (const personal of ['Zo', 'zoe', 'bob@', 'hunter2', homedir(), 'The password', 'TOLD']) assert.ok(!all.includes(personal), `${personal} is in a report of ${game.name}`);
  for (const { envelope } of found) assert.equal(envelope.release.version, '1.0.0');
  assert.equal(run.out.split('this build keeps no call stacks').length - 1, ofConsole, run.out);
  console.log(`  ok    ${game.name}: ${found.length} reports, ${found.map(({ envelope }) => envelope.exception.message).join(' | ')}; a repeated error costs ${run.told('cost')[0].toFixed(4)} ms`);
}

async function everything(game) {
  const run = play(game, 'all');
  assert.equal(await run.ended, 0, run.out);
  assert.match(run.out, /TLS handshake error/);
  const found = await reports(game);
  assert.deepEqual(found.map(top).sort(), ['EngineError get_node <external>', 'PushedError push_error <external>'], run.out);
  console.log(`  ok    ${game.name}: engine errors asked for, without the SDK's own`);
}

async function ends(game, mode) {
  // Closed, it is no crash: `errors` ended by `quit`, so that the next start finds nothing.
  const count = (await reports(game)).length;
  const first = play(game, 'stay');
  assert.equal((await first.until('started')).watching, true);
  await sleep(1500);
  if (mode === 'die') assert.notEqual(await play(game, 'die').ended, 0);
  first.child.kill('SIGKILL');
  await first.ended;
  const next = play(game, 'stay');
  await next.until('started');
  await sleep(5000);
  assert.equal((await reports(game)).length, count, `${game.name}: reported before it could be known\n${first.out}\n${next.out}`);
  const report = await next.until('sent', 200);
  await sleep(1000);
  const found = (await reports(game)).slice(0).filter(({ envelope }) => envelope.kind === 'unclean-exit');
  assert.equal(found.length, 1);
  assert.equal(report.kind, 'unclean-exit');
  assert.equal(found[0].envelope.release.version, '1.0.0');
  assert.ok(found[0].envelope.exit.lastUptimeMs >= 0, JSON.stringify(found[0].envelope));
  // One that the system asks to leave, and one that is open: neither is a crash.
  next.child.kill('SIGKILL');
  await next.ended;
  console.log(`  ok    ${game.name}: ${mode === 'die' ? 'two runs that died, one of its engine' : 'a killed run'}, one unclean end, with ${found[0].envelope.exit.lastUptimeMs} ms`);
}

/** A game that dies soon after each start: no run of it looks again, and the fourth knows what two before it saw. */
async function atEachStart(game) {
  for (let start = 0; start < 3; start += 1) {
    const run = play(game, 'stay');
    await run.until('started');
    await sleep(2000);
    run.child.kill('SIGKILL');
    await run.ended;
  }
  assert.equal((await reports(game)).filter(({ envelope }) => envelope.kind === 'unclean-exit').length, 0);
  await sleep(180_000);
  const last = play(game, 'stay');
  assert.equal((await last.until('sent', 10)).kind, 'unclean-exit', last.out);
  last.child.kill('SIGKILL');
  await last.ended;
  console.log(`  ok    ${game.name}: died after two seconds, three times, and the fourth start reports it at once`);
}

let code = 1;
try {
  const long = [];
  for (const version of versions) {
    const kept = await build(version, { kind: 'release', stacks: true });
    const none = await build(version, { kind: 'release', stacks: false });
    const debug = await build(version, { kind: 'debug', stacks: false });
    const pushed = [`PushedError _open_the_door ${HERE}`, `PushedError _close_the_door ${HERE}`];
    const lost = `EngineError _look_for_the_door ${HERE}`;
    await errors(kept, [lost, ...pushed], 0);
    await errors(none, ['PushedError push_error <external>'], 1);
    await errors(debug, [lost, ...pushed, `ScriptError _read_the_handle ${HERE}`], 0);
    await everything(none);
    if (!isQuick) long.push(() => ends(kept, 'kill'), () => ends(none, 'die'), () => atEachStart(debug));
  }
  await Promise.all(long.map((trial) => trial()));
  code = 0;
} catch (error) {
  console.error(error);
} finally {
  for (const child of children) child.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
  for (const dir of userDirs) rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
