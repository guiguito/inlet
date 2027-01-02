import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type APIRequestContext } from '@playwright/test';
import pg from 'pg';
import { E2E } from '../env';

/**
 * The last criterion of section 12 of the Experiments PRD, whole: an application on `inlet-sdk` 0.6.0, as npm has it, with its config and
 * analytics modules and no word about any experiment, whose split has been live for a week. It is then measured, by a secret key and by
 * the tools, without a new version of it. The package is installed outside the repository, so that nothing of it here can answer in its
 * place. The other criteria: apps/api/test/integration/experiments-acceptance.test.ts.
 */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const run = promisify(execFile);
const DAY = 86_400_000;
const DEVICES = 280;

/** The application. It was written before anybody thought of measuring it. */
const APP = `
const [, , sdk, dir, given] = process.argv;
const { baseUrl, publishableKey, config: databaseId, analytics: analyticsDatabaseId, buys } = JSON.parse(given);
const configuration = await import(sdk + '/config/node.js');
const analytics = await import(sdk + '/analytics/node.js');
const app = { version: '1.4.0' };
const config = configuration.init({ baseUrl, publishableKey, databaseId, app, defaults: { paywall_copy: 'Go Pro' }, mode: 'device', persistenceDir: dir });
await config.ready({ timeoutMs: 20000 });
analytics.init({ baseUrl, publishableKey, analyticsDatabaseId, app, mode: 'device', persistenceDir: dir });
const shown = config.get('paywall_copy');
analytics.track('paywall_viewed');
await new Promise((resolve) => setTimeout(resolve, 20));
if (buys.includes(shown)) analytics.track('subscription_started');
// The device was offline until now: it sends what it kept, each event with the time it happened.
globalThis.itIsNow();
// A flush that was under way when it came back has failed. Closing makes another.
await analytics.flush(20000);
await analytics.close(20000);
config.close();
process.stdout.write(shown);
`;
/** The day of a launch, for the whole process. Until it is now no event leaves: one just sent by this clock
 * would be one that just happened. */
const CLOCK = `
const real = Date.now;
const ago = Number(process.env.LAUNCHED_AGO_MS);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...of) { super(...(of.length ? of : [RealDate.now()])); }
};
RealDate.now = () => real() - ago;
globalThis.Date.now = () => RealDate.now();
const online = globalThis.fetch;
globalThis.fetch = (url, init) => (String(url).endsWith('/batch') ? Promise.reject(new TypeError('offline')) : online(url, init));
globalThis.itIsNow = () => { RealDate.now = real; globalThis.fetch = online; };
`;

const dirs: string[] = [];
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `inlet-experiments-${name}-`));
  dirs.push(dir);
  return dir;
};
test.afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function ok(response: Awaited<ReturnType<APIRequestContext['get']>>): Promise<Json> {
  expect(response.ok(), `${response.url()}: ${await response.text()}`).toBe(true);
  return response.json();
}

test('a split live for a week in an application on inlet-sdk 0.6.0 is measured without a new version of it', async ({ request }) => {
  test.setTimeout(300_000);
  const packages = tempDir('npm');
  writeFileSync(join(packages, 'package.json'), '{"private":true}');
  await run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', 'inlet-sdk@0.6.0'], { cwd: packages });
  const sdk = join(packages, 'node_modules/inlet-sdk');
  expect(JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8')).version).toBe('0.6.0');
  const code = tempDir('app');
  writeFileSync(join(code, 'app.mjs'), APP);
  writeFileSync(join(code, 'clock.mjs'), CLOCK);

  await ok(await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } }));
  const projectId = (await ok(await request.post('/v1/projects', { data: { name: `Experiments SDK ${Date.now()}` } }))).id as string;
  const adb = (await ok(await request.post(`/v1/projects/${projectId}/analytics-databases`, { data: { name: 'Usage', timezone: 'UTC' } }))).id as string;
  const cfg = (await ok(await request.post(`/v1/projects/${projectId}/config-databases`, { data: { name: 'App' } }))).id as string;
  const credential = async (type: string) => (await ok(await request.post(`/v1/projects/${projectId}/credentials`, { data: { type, label: type } }))).secret as string;
  const [publishableKey, secret] = [await credential('publishable'), await credential('secret')];
  await expect.poll(async () => ((await ok(await request.get('/v1/health'))).capabilities as string[]).includes('analytics'), { timeout: 30_000 }).toBe(true);
  // A server just started takes no event for its first two seconds.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const template = {
    parameters: [{ key: 'paywall_copy', type: 'string', default: 'Go Pro', conditional: [{ condition: 'cnd_paywall', variant: 'annual_first', value: 'Two months free' }] }],
    conditions: [{ id: 'cnd_paywall', name: 'Paywall copy', kind: 'split', experiment: 'paywall', unit: 'installation', rules: [], variants: [{ key: 'control', weight: 5000 }, { key: 'annual_first', weight: 5000 }] }],
  };
  const { revision } = await ok(await request.put(`/v1/config-databases/${cfg}/draft`, { data: { template } }));
  await ok(await request.post(`/v1/config-databases/${cfg}/publish`, { data: { revision } }));

  const devices = Array.from({ length: DEVICES }, (_, n) => ({ dir: tempDir(`device-${n}`), n }));
  /** What each showed, launched that many days ago. Half of those shown the annual plan buy, and a tenth of the others. */
  const launched = async (daysAgo: number, isBuying: boolean): Promise<string[]> => {
    const shown: string[] = [];
    const waiting = [...devices];
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let device = waiting.shift(); device; device = waiting.shift()) {
          const buys = isBuying ? [...(device.n % 2 ? ['Two months free'] : []), ...(device.n % 10 ? [] : ['Go Pro'])] : [];
          const given = JSON.stringify({ baseUrl: E2E.baseUrl, publishableKey, config: cfg, analytics: adb, buys });
          const { stdout } = await run(process.execPath, ['--import', join(code, 'clock.mjs'), join(code, 'app.mjs'), join(sdk, 'dist'), device.dir, given], { env: { ...process.env, LAUNCHED_AGO_MS: String(daysAgo * DAY) }, timeout: 45_000 });
          shown[device.n] = stdout;
        }
      }),
    );
    return shown;
  };
  const weekBefore = await launched(17, false);

  // Only now does somebody want to know, by the public API with a secret key.
  const headers = { authorization: `Bearer ${secret}` };
  const base = `/v1/analytics-databases/${adb}/experiments`;
  const definition = {
    name: 'Paywall copy',
    source: { kind: 'split', configDatabase: cfg, condition: 'cnd_paywall' },
    control: 'control',
    activation: { event: 'paywall_viewed' },
    primary: { kind: 'did', event: 'subscription_started', direction: 'up', smallest: 0.4 },
  };
  const made = await ok(await request.post(base, { headers, data: definition }));
  const started = await ok(await request.post(`${base}/${made.id}/start`, { headers, data: { revision: made.revision } }));
  expect(started).toMatchObject({ state: 'running', key: 'paywall', run: { configVersion: 1 } });
  const shown = await launched(10, true);
  expect(shown).toEqual(weekBefore);

  // Eleven days go by: the run began then, and its passes came every hour. The first one has ended, so that none is under way.
  const results = async () => ok(await request.get(`${base}/${made.id}/results`, { headers }));
  await expect.poll(async () => (await results()).computedAt, { timeout: 90_000, intervals: [1000] }).not.toBeNull();
  const client = new pg.Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await client.connect();
  try {
    await client.query("update analytics_experiment_runs set started_at = now() - interval '11 days', read_at = now() - interval '2 hours', read_through = null where experiment_id = $1", [made.id]);
  } finally {
    await client.end();
  }
  await expect.poll(async () => (await results()).variants.reduce((sum: number, one: Json) => sum + one.matured, 0), { timeout: 90_000, intervals: [1000] }).toBe(DEVICES);

  const answer = await results();
  const of = (copy: string) => shown.filter((one) => one === copy).length;
  expect(answer.variants).toMatchObject([
    { key: 'control', enrolled: of('Go Pro'), matured: of('Go Pro'), waiting: 0, otherVariant: 0 },
    { key: 'annual_first', enrolled: of('Two months free'), matured: of('Two months free'), waiting: 0, otherVariant: 0 },
  ]);
  const bought = (copy: string, every: number, rest: number) => shown.filter((one, n) => one === copy && n % every === rest).length;
  const values = answer.metrics[0].variants.map((one: Json) => Math.round(one.value * one.units));
  expect(values).toEqual([bought('Go Pro', 10, 0), bought('Two months free', 2, 1)]);
  expect(answer.sentence).toMatch(/^Better\. With `annual_first`/);
  // They had all lived with it for a week, which the page says.
  expect(answer.cautions).toEqual([expect.stringMatching(/^100% of installations had their variant before this run began/)]);

  const tool = await ok(
    await request.post('/v1/mcp', {
      headers: { ...headers, accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_experiment_results', arguments: { analyticsDatabaseId: adb, experimentId: made.id } } },
    }),
  );
  expect(tool.result.content[0].text.split('\n')[0]).toBe(answer.sentence);
});
