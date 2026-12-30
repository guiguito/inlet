/**
 * Runs a command beside a real Inlet that has one project with a database of each kind, a published form with every type of
 * question and a published config version: INLET_TEST_SLOT=3 node tools/with-server.mjs [--built] -- <command>
 * The command finds them in INLET_TEST_*. `--built`: the server was built before, and is not built again.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E } from '../../../e2e/env.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const at = process.argv.indexOf('--');
const command = process.argv.slice(at + 1);
if (at < 0 || command.length === 0) throw new Error('What is to be run comes after --');
const built = process.argv.slice(2, at).includes('--built') && existsSync(path.join(root, 'apps/api/dist/server.js'));

const server = spawn('node', ['scripts/e2e-server.mjs'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...(built ? { INLET_E2E_BUILD: '0' } : {}) } });
let ended = false;
server.on('exit', () => (ended = true));

let cookie = '';
async function call(method, route, body) {
  const response = await fetch(`${E2E.baseUrl}/v1${route}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), origin: E2E.baseUrl, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route} answered ${response.status}: ${text}`);
  const set = response.headers.getSetCookie();
  if (set.length > 0) cookie = set.map((one) => one.split(';')[0]).join('; ');
  return text === '' ? null : JSON.parse(text);
}

async function seed() {
  await call('POST', '/auth/sign-in', { email: E2E.adminEmail, password: E2E.adminPassword });
  const project = (await call('POST', '/projects', { name: `Godot ${Date.now()}` })).id;
  const key = async (type) => (await call('POST', `/projects/${project}/credentials`, { type, label: type })).secret;
  const database = async (kind, more = {}) => (await call('POST', `/projects/${project}/${kind}-databases`, { name: kind, ...more })).id;
  const env = {
    URL: E2E.baseUrl, PROJECT: project, PUBLISHABLE: await key('publishable'), SECRET: await key('secret'),
    FEEDBACK: await database('feedback'), CRASH: await database('crash'), ANALYTICS: await database('analytics', { timezone: 'UTC' }), CONFIG: await database('config'), SUPPORT: await database('support'),
  };
  // Only a signed-in Admin lets a key answer people (SU-151).
  await call('PATCH', `/support-databases/${env.SUPPORT}`, { keyReplies: true, keyReplyName: 'Sam', ratings: true });
  const choice = (id, label, selection, letters) => ({ id, type: 'choice', label, required: false, optionKind: 'text', selection, orientation: 'vertical', options: letters.map((one) => ({ id: `op_${one.repeat(12)}`, label: one })) });
  await call('PUT', `/feedback-databases/${env.FEEDBACK}/form/draft`, { definition: { pages: [
    { id: 'pg_111111111111', elements: [{ id: 'el_000000000001', type: 'title', text: 'The third level' }, { ...choice('el_000000000002', 'Which door?', 'single', ['a', 'b', 'c']), required: true }, choice('el_000000000003', 'Which keys?', 'multi', ['d', 'e', 'f'])] },
    { id: 'pg_222222222222', elements: [
      { id: 'el_000000000004', type: 'text', label: 'What went wrong?', required: false, multiline: true, maxLength: 500 },
      { id: 'el_000000000005', type: 'email', label: 'Your address', required: false },
      { id: 'el_000000000006', type: 'screenshot', label: 'A picture', required: false, maxCount: 2 },
    ] },
  ] } });
  await call('POST', `/feedback-databases/${env.FEEDBACK}/form/publish`, {});
  const { revision } = await call('PUT', `/config-databases/${env.CONFIG}/draft`, { template: { conditions: [], parameters: [
    { key: 'boss_health', type: 'number', default: 240 }, { key: 'drop_rate', type: 'number', default: 5.5 }, { key: 'greeting', type: 'string', default: 'Hello from Inlet' },
    { key: 'shop_open', type: 'boolean', default: true, live: true }, { key: 'waves', type: 'json', default: { first_wave: [1, 2, 3], itemName: 'Orc' } },
  ] } });
  await call('POST', `/config-databases/${env.CONFIG}/publish`, { revision });
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [`INLET_TEST_${name}`, value]));
}

let code = 1;
try {
  const end = Date.now() + 300_000;
  // The event store may be ready a moment after the server answers, and no analytics database is made before.
  while (!(await fetch(`${E2E.baseUrl}/v1/health`).then((r) => r.json(), () => null))?.capabilities?.includes('analytics')) {
    if (ended || Date.now() > end) throw new Error('The server did not start.');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const env = { ...process.env, ...(await seed()) };
  code = await new Promise((resolve) => spawn(command[0], command.slice(1), { stdio: 'inherit', env }).on('exit', (status) => resolve(status ?? 1)));
} finally {
  if (!ended) await new Promise((resolve) => (server.once('exit', resolve), server.kill('SIGTERM')));
}
process.exit(code);
