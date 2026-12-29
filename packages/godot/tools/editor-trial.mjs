/**
 * GD-009 in a real editor run, as when Play is pressed: a game whose plain settings lead nowhere and whose `.debug` settings lead
 * to a real Inlet. It is killed once it has said its things, run again for longer than an unclean end takes, and Inlet is asked
 * what came: a report, `app_started` and an event, and no unclean end. About two minutes.
 *   INLET_TEST_SLOT=4 node tools/with-server.mjs --built -- node tools/editor-trial.mjs [--godot=4.8]
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST, godot } from './godot.mjs';

const env = (name) => process.env[`INLET_TEST_${name}`];
const check = (words, holds, detail = '') => (console.log(`  ${holds ? 'ok  ' : 'FAIL'}  ${words}${holds ? '' : ` ${JSON.stringify(detail)}`}`), holds || (process.exitCode = 1));
async function api(route) {
  const response = await fetch(`${env('URL')}/v1${route}`, { headers: { authorization: `Bearer ${env('SECRET')}` } });
  if (!response.ok) throw new Error(`${route} answered ${response.status}: ${await response.text()}`);
  return response.json();
}

const MODULES = { crash: 'cdb', analytics: 'adb', config: 'cfg', feedback: 'fdb', support: 'sup' };
const project = mkdtempSync(path.join(tmpdir(), 'inlet-editor-trial-'));
const user = path.basename(project);
const userDir = path.join(process.platform === 'darwin' ? path.join(homedir(), 'Library/Application Support') : (process.env.XDG_DATA_HOME ?? path.join(homedir(), '.local/share')), user);

cpSync(fileURLToPath(new URL('../addons', import.meta.url)), path.join(project, 'addons'), { recursive: true });
writeFileSync(path.join(project, 'project.godot'), `config_version=5

[application]
config/name="Editor trial"
config/version="0.9.0"
config/use_custom_user_dir=true
config/custom_user_dir_name="${user}"
run/main_scene="res://game.tscn"
run/flush_stdout_on_print=true

[autoload]
Inlet="*res://addons/inlet/inlet.gd"

[inlet]
base_url="${env('URL')}"
publishable_key="ipk_the_players_key_which_leads_nowhere"
publishable_key.debug="${env('PUBLISHABLE')}"
${Object.entries(MODULES).map(([module, prefix]) => `${module}/database_id="${prefix}_players00000"\n${module}/database_id.debug="${env(module.toUpperCase())}"`).join('\n')}
`);
writeFileSync(path.join(project, 'game.tscn'), '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://game.gd" id="1"]\n[node name="Game" type="Node"]\nscript = ExtResource("1")\n');
writeFileSync(path.join(project, 'game.gd'), `extends Node

func _ready() -> void:
	Inlet.crash.capture_message("says whether it runs")
	push_error("broken in the editor")
	Inlet.analytics.track("trial_event")
	var seconds := float(OS.get_cmdline_user_args()[0])
	var ready: bool = await Inlet.config.ready(10.0)
	var form: Dictionary = await Inlet.feedback.get_form()
	Inlet.support.open_conversation("written from the editor")
	await Inlet.flush(10.0)
	print("TOLD ", JSON.stringify({"editor": OS.has_feature("editor"), "debug": OS.has_feature("debug"), "installation": Inlet.analytics.get_installation_id(), "config": ready, "boss_health": Inlet.config.get_int("boss_health", 0), "form": form["ok"]}))
	await get_tree().create_timer(seconds).timeout
	get_tree().quit()
`);

const executable = await godot(process.argv.find((one) => one.startsWith('--godot='))?.slice(8) ?? LATEST);
/** One run of the game: it is told how long to stay, and is killed with no warning when `kill`. */
function run(seconds, kill) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--headless', '--path', project, '--', String(seconds)]);
    let out = '';
    const limit = setTimeout(() => child.kill('SIGKILL'), (seconds + 60) * 1000);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (data) => {
        out += data;
        if (kill && /^TOLD .*$/m.test(out)) child.kill('SIGKILL');
      });
    }
    child.on('close', () => {
      clearTimeout(limit);
      const told = /^TOLD (.*)$/m.exec(out);
      told ? resolve({ told: JSON.parse(told[1]), out }) : reject(new Error(`The game told nothing.\n${out}`));
    });
  });
}

try {
  spawn(executable, ['--headless', '--path', project, '--import']);
  await new Promise((resolve) => setTimeout(resolve, 8000));
  const first = await run(600, true);
  check('it is an editor run, with the feature debug', first.told.editor && first.told.debug, first.told);
  check('the config answer arrives', first.told.config && first.told.boss_health === 240, first.told);
  check('the form is read', first.told.form, first.told);
  // Longer than the second look for a run that left no mark behind (GD-046).
  await run(80, false);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const groups = JSON.stringify((await api(`/crash-databases/${env('CRASH')}/groups`)).groups);
  check('the pushed error is a report', groups.includes('PushedError'), groups);
  check('the killed run is no unclean end', !groups.includes('unclean'), groups);
  const events = (await api(`/analytics-databases/${env('ANALYTICS')}/profiles/installations/${first.told.installation}/events`)).events.map(({ name }) => name);
  check('app_started and the event arrived', events.includes('app_started') && events.includes('trial_event'), events);
  const talks = (await api(`/support-databases/${env('SUPPORT')}/conversations?view=all`)).conversations;
  check('the message is in the inbox', talks.length >= 1, talks);
} finally {
  rmSync(project, { recursive: true, force: true });
  rmSync(userDir, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
