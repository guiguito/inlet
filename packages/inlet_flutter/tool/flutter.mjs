/**
 * The official Flutter of a version, kept in .dev/flutter and checked against the SHA-256 of Flutter's own list of releases,
 * which is pinned in flutter-releases.json. The Flutter that somebody uses here is never touched.
 *
 *   node tool/flutter.mjs 3.50.4 -- <arguments of flutter>
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import releases from './flutter-releases.json' with { type: 'json' };

export const VERSIONS = Object.keys(releases);
export const LATEST = VERSIONS.at(-1);
const home = fileURLToPath(new URL('../../../.dev/flutter/', import.meta.url));

/** The path of its executable. */
export async function flutter(version) {
  if (!releases[version]) throw new Error(`Flutter ${version} is not one of ${VERSIONS.join(', ')}.`);
  const asset = releases[version][`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`No Flutter is pinned for ${process.platform}-${process.arch}.`);
  const dir = path.join(home, version);
  const executable = path.join(dir, 'flutter/bin/flutter');
  if (existsSync(executable)) return executable;
  // Unpacked beside its place and then moved there, so that one cut short is not taken for whole.
  const part = `${dir}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  const archive = path.join(part, path.basename(asset[0]));
  const response = await fetch(`https://storage.googleapis.com/flutter_infra_release/releases/stable/${asset[0]}`);
  if (!response.ok) throw new Error(`Could not download ${asset[0]}: ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
  const hash = createHash('sha256');
  await pipeline(createReadStream(archive), hash);
  if (hash.digest('hex') !== asset[1]) {
    rmSync(part, { recursive: true });
    throw new Error(`${asset[0]} is not the file that was pinned. Refusing to run it.`);
  }
  if (archive.endsWith('.zip')) execFileSync('unzip', ['-qo', archive, '-d', part]);
  else execFileSync('tar', ['-xJf', archive, '-C', part]);
  rmSync(archive);
  renameSync(part, dir);
  return executable;
}

/** Runs it. It reports nothing to anybody: no analytics, no look for a newer version. */
export async function run(version, args, options = {}) {
  const executable = await flutter(version);
  return spawnSync(executable, ['--suppress-analytics', '--no-version-check', ...args], { stdio: 'inherit', ...options });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version = LATEST, separator, ...args] = process.argv.slice(2);
  if (separator === '--') process.exitCode = (await run(version, args)).status ?? 1;
  else console.log(await flutter(version));
}
