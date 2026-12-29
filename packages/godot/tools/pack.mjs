/**
 * The release of the addon (GD-104): `inlet-godot-<version>.zip` with `addons/inlet`, its licence and README, and nothing else.
 *   node tools/pack.mjs [folder]     the folder is build/ unless given
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const LARGEST = 300 * 1024;

const read = (file) => readFileSync(path.join(project, 'addons/inlet', file), 'utf8');
const version = /^version="([^"]+)"$/m.exec(read('plugin.cfg'))?.[1];
const inCode = /^const VERSION := "([^"]+)"$/m.exec(read('core/context.gd'))?.[1];
if (!version || version !== inCode) throw new Error(`plugin.cfg says ${version}, core/context.gd says ${inCode}.`);
if (!read('CHANGELOG.md').includes(`## ${version}`)) throw new Error(`CHANGELOG.md says nothing of ${version}.`);

const out = path.resolve(process.argv[2] ?? path.join(project, 'build'));
mkdirSync(out, { recursive: true });
const zip = path.join(out, `inlet-godot-${version}.zip`);
rmSync(zip, { force: true });
// What the editor makes of the sources on a developer's machine is not of the release.
execFileSync('zip', ['-qrX9', zip, 'addons/inlet', '-x', '*.uid', '*.import', '*/.DS_Store'], { cwd: project });
const size = statSync(zip).size;
if (size >= LARGEST) throw new Error(`${zip} is ${size} bytes: the bound is ${LARGEST}.`);
console.log(`${zip}  ${(size / 1024).toFixed(0)} KB`);
