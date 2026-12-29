/**
 * Starts Inlet the way the deployment does, against the end-to-end database and
 * bucket. Playwright owns the process lifecycle.
 *
 * Everything the server needs is prepared here rather than in a Playwright global
 * setup, because Playwright launches the web server before global setup runs.
 */
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { E2E } from '../e2e/env.ts';
import { serverEnv } from '../e2e/server-env.mjs';
import { clickhouseUrl, startLocalServices } from './local-services.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATABASE = E2E.database;
const WEB_DIST = path.join(repoRoot, E2E.webDist);

await startLocalServices();

// A clean database per run, so a suite never inherits another run's state.
const admin = new Client({ connectionString: 'postgresql://inlet:inlet@127.0.0.1:5433/inlet' });
await admin.connect();
await admin.query(
  'select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()',
  [DATABASE],
);
await admin.query(`drop database if exists ${DATABASE}`);
await admin.query(`create database ${DATABASE}`);
await admin.end();

// The same for the analytics event store. The server migrates it at start, as it does
// PostgreSQL, and lists `analytics` once it has.
for (const statement of [`DROP DATABASE IF EXISTS ${DATABASE}`, `CREATE DATABASE ${DATABASE}`]) {
  const writer = new URL(clickhouseUrl());
  const response = await fetch(`${writer.origin}/`, {
    method: 'POST',
    body: statement,
    headers: { 'X-ClickHouse-User': decodeURIComponent(writer.username), 'X-ClickHouse-Key': decodeURIComponent(writer.password) },
  });
  if (!response.ok) throw new Error(`ClickHouse refused "${statement}": ${await response.text()}`);
}

// Build what the server actually serves, so the suite tests the shipped artefacts.
// The web app goes to the run's own directory. The rest of the build is rewritten in place;
// the server loads it into memory when it starts.
// INLET_E2E_BUILD=0 serves what was built before, for a run that changes nothing of it (packages/godot).
if (process.env.INLET_E2E_BUILD !== '0')
  execFileSync('npm', ['run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, INLET_WEB_OUT_DIR: WEB_DIST },
  });

const child = spawn('node', ['--import', './e2e/server-watch.mjs', '--import', './e2e/server-fakes.mjs', 'apps/api/dist/server.js'], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, ...serverEnv() },
});

const stop = () => child.kill('SIGTERM');
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => process.exit(code ?? 0));
