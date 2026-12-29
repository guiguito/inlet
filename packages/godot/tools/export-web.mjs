/**
 * Exports the project for the web, release and without threads, as a store that hosts games takes it:
 *   node tools/export-web.mjs <folder> [res://scene.tscn]
 * Without a scene, the project's own first one. From a copy, with a preset of its own, so that the project keeps none.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST, godot } from './godot.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));

const PRESET = `[preset.0]
name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter="*.json"
exclude_filter=""
[preset.0.options]
variant/thread_support=false
vram_texture_compression/for_desktop=true
html/canvas_resize_policy=2
`;

/** `inlet`: settings of the addon by their names without `inlet/`. */
export async function exportWeb(to, scene, inlet = {}) {
  const executable = await godot(LATEST, { templates: true });
  const copy = mkdtempSync(path.join(tmpdir(), 'inlet-godot-web-'));
  try {
    cpSync(project, copy, { recursive: true, filter: (from) => !/[\\/](\.godot|node_modules|build)$/.test(from) });
    writeFileSync(path.join(copy, 'export_presets.cfg'), PRESET);
    const file = path.join(copy, 'project.godot');
    let settings = readFileSync(file, 'utf8');
    if (scene) settings = settings.replace(/^run\/main_scene=.*\n/m, '').replace('[application]', `[application]\nrun/main_scene="${scene}"`);
    const lines = Object.entries(inlet).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
    if (lines.length > 0) settings = settings.replace('[editor_plugins]', `[inlet]\n\n${lines.join('\n')}\n\n[editor_plugins]`);
    writeFileSync(file, settings);
    mkdirSync(to, { recursive: true });
    const { stdout, stderr } = spawnSync(executable, ['--headless', '--path', copy, '--export-release', 'Web', path.resolve(to, 'index.html')], { encoding: 'utf8', timeout: 600_000 });
    // It ends with 0 also when it could not.
    if (!existsSync(path.join(to, 'index.wasm')) || /SCRIPT ERROR/.test(stdout + stderr)) throw new Error(`The export failed.\n${stderr}`);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await exportWeb(process.argv[2] ?? path.join(project, 'build/web'), process.argv[3]);
