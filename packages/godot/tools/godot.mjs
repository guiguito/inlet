/**
 * The official Godot of a version, kept in .dev/godot and checked against the SHA-512 its release gives, which is pinned in
 * godot-releases.json. Self-contained (`._sc_`), so that it neither reads nor writes the settings of a Godot somebody uses here.
 *
 *   node tools/godot.mjs 4.8 [--templates] -- <arguments of godot>
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import releases from './godot-releases.json' with { type: 'json' };

export const VERSIONS = Object.keys(releases);
export const LATEST = VERSIONS.at(-1);
const home = fileURLToPath(new URL('../../../.dev/godot/', import.meta.url));

async function download(version, [file, sha512], to) {
  mkdirSync(to, { recursive: true });
  const kept = path.join(to, file);
  if (!existsSync(kept)) {
    const response = await fetch(`https://github.com/godotengine/godot/releases/download/${version}-stable/${file}`);
    if (!response.ok) throw new Error(`Could not download ${file}: ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(`${kept}.part`));
    renameSync(`${kept}.part`, kept);
  }
  const hash = createHash('sha512');
  await pipeline(createReadStream(kept), hash);
  if (hash.digest('hex') === sha512) return kept;
  rmSync(kept);
  throw new Error(`${file} is not the file that was pinned. Refusing to run it.`);
}

/** The path of its executable, and what a run of it needs in its environment. */
export async function godot(version, { templates = false } = {}) {
  const release = releases[version];
  if (!release) throw new Error(`Godot ${version} is not one of ${VERSIONS.join(', ')}.`);
  const asset = release[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`No Godot is pinned for ${process.platform}-${process.arch}.`);
  const dir = path.join(home, version);
  const executable = process.platform === 'darwin' ? path.join(dir, 'Godot.app/Contents/MacOS/Godot') : path.join(dir, asset[0].replace(/\.zip$/, ''));
  if (!existsSync(executable)) {
    const zip = await download(version, asset, dir);
    execFileSync('unzip', ['-qo', zip, '-d', dir]);
    writeFileSync(path.join(dir, '._sc_'), '');
    rmSync(zip);
  }
  // On macOS a self-contained Godot looks beside Godot.app.
  const kept = path.join(dir, 'editor_data/export_templates', `${version}.stable`);
  if (templates && !existsSync(path.join(kept, 'version.txt'))) {
    const tpz = await download(version, release.templates, dir);
    mkdirSync(kept, { recursive: true });
    execFileSync('unzip', ['-qoj', tpz, '-d', kept]);
    rmSync(tpz);
  }
  return executable;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version = LATEST, ...rest] = process.argv.slice(2);
  const at = rest.indexOf('--');
  const executable = await godot(version, { templates: rest.slice(0, at < 0 ? undefined : at).includes('--templates') });
  if (at >= 0) process.exit(spawnSync(executable, rest.slice(at + 1), { stdio: 'inherit' }).status ?? 1);
  console.log(executable);
}
