import { expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { analyticsDatabases, analyticsEventNames, analyticsExperimentRuns, analyticsExperiments, type AnalyticsDatabaseRow, type RunRow } from '../../src/db/schema.js';
import { asAdmin, createCredential, createProject, withKey } from './api.js';
import { signIn, type Harness } from './harness.js';

/** A project with a config database whose split is published, an analytics database that knows a few events, and a clock for the experiments. */

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const CONDITION = 'cnd_paywall';
export const split = (fields: Json = {}) => ({
  id: CONDITION,
  name: 'Paywall split',
  kind: 'split',
  experiment: 'paywall',
  unit: 'installation',
  rules: [{ attribute: 'platform', operator: 'in', value: ['ios'] }],
  variants: [{ key: 'control', weight: 5000 }, { key: 'annual_first', weight: 5000 }],
  ...fields,
});
export const copy = (fields: Json = {}) => ({
  key: 'paywall_copy',
  type: 'string',
  default: 'Go Pro',
  conditional: [{ condition: CONDITION, variant: 'annual_first', value: 'Two months free' }],
  ...fields,
});
export const template = (fields: Json = {}, parameter: Json = {}) => ({ parameters: [copy(parameter)], conditions: [split(fields)] });

export const EVENTS = ['subscription_started', 'paywall_viewed', 'project_created', 'purchase_completed'];

export async function experimentSetup(h: Harness) {
  h.ctx.now = Date.now;
  const projectId = await createProject(h, 'Shop');
  const publishable = (await createCredential(h, projectId, 'publishable')).secret;
  const secret = (await createCredential(h, projectId, 'secret')).secret;

  const call = async (method: Method, url: string, payload?: unknown, status = 200): Promise<Json> => {
    const response = await asAdmin(h, method, url, payload);
    expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(status);
    return response.json();
  };
  /** The code, the message and the paths of a refusal. */
  const refused = async (method: Method, url: string, payload?: unknown) => {
    const response = await asAdmin(h, method, url, payload);
    expect(response.statusCode, `${method} ${url}: ${response.body}`).toBeGreaterThanOrEqual(400);
    const { code, message, details = [] } = response.json().error as { code: string; message: string; details?: { path: string }[] };
    return { status: response.statusCode, code, message, paths: details.map((detail) => detail.path) };
  };

  const adb = (await call('POST', `/v1/projects/${projectId}/analytics-databases`, { name: 'Usage', timezone: 'UTC' }, 201)).id as string;
  const cfg = (await call('POST', `/v1/projects/${projectId}/config-databases`, { name: 'Mobile app' }, 201)).id as string;
  const base = `/v1/analytics-databases/${adb}`;
  const config = `/v1/config-databases/${cfg}`;
  const experiments = `${base}/experiments`;

  const database = async (): Promise<AnalyticsDatabaseRow> => (await h.ctx.db.select().from(analyticsDatabases).where(eq(analyticsDatabases.id, adb)))[0]!;
  const { key } = await database();
  const know = (...names: string[]) => h.ctx.db.insert(analyticsEventNames).values(names.map((name) => ({ databaseKey: key, name, standard: name.startsWith('app_') }))).returning({ id: analyticsEventNames.id });
  await know('app_started', ...EVENTS);

  const draft = async (next: Json): Promise<number> => (await call('PUT', `${config}/draft`, { template: next })).revision;
  const publish = async (next: Json): Promise<Json> => call('POST', `${config}/publish`, { revision: await draft(next) }, 201);
  await publish(template());

  const definition = (fields: Json = {}): Json => ({
    name: 'Paywall copy',
    hypothesis: 'The annual plan first brings more subscriptions.',
    source: { kind: 'split', configDatabase: cfg, condition: CONDITION },
    control: 'control',
    primary: { kind: 'did', event: 'subscription_started', direction: 'up', smallest: 0.4 },
    ...fields,
  });
  const app = (key_ = 'checkout', fields: Json = {}): Json =>
    definition({ name: 'Checkout', source: { kind: 'app', key: key_, variants: [{ key: 'a', weight: 5000 }, { key: 'b', weight: 5000 }] }, control: 'a', ...fields });
  const create = (fields: Json = {}) => call('POST', experiments, definition(fields), 201);
  const start = (one: Json, body: Json = {}) => call('POST', `${experiments}/${one.id}/start`, { revision: one.revision, ...body });
  const running = async (fields: Json = {}) => start(await create(fields));
  const read = (one: Json) => call('GET', `${experiments}/${one.id}`);
  /** As who has read the latest run. */
  const named = async (one: Json) => ({ run: (await runs(one)).at(-1)!.number });
  const end = async (one: Json) => call('POST', `${experiments}/${one.id}/end`, await named(one));
  const decide = async (one: Json, body: Json) => call('POST', `${experiments}/${one.id}/decide`, { ...(await named(one)), ...body });
  const activity = async (one: Json) => (await call('GET', `${experiments}/${one.id}/activity`)).activity as Json[];
  const funnel = async (fields: Json = {}, name = 'Onboarding') =>
    (await call('POST', `${base}/funnels`, { name, definition: { steps: [{ event: 'paywall_viewed' }, { event: 'subscription_started' }], ...fields } }, 201)).id as string;
  const runs = (one: Json): Promise<RunRow[]> => h.ctx.db.select().from(analyticsExperimentRuns).where(eq(analyticsExperimentRuns.experimentId, one.id)).orderBy(analyticsExperimentRuns.number);
  const row = async (one: Json) => (await h.ctx.db.select().from(analyticsExperiments).where(eq(analyticsExperiments.id, one.id)))[0]!;

  let members = 0;
  /** A signed-in member of one database or of the project. */
  async function member(scope: string, role: 'viewer' | 'creator' | 'admin') {
    const email = `member-${++members}@example.com`;
    const invitation = await call('POST', `${scope}/invitations`, { role }, 201);
    expect((await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, payload: { email, password: 'a-long-enough-password' } })).statusCode).toBe(200);
    const cookie = await signIn(h.app, email, 'a-long-enough-password');
    const { id: userId } = (await h.app.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } })).json() as { id: string };
    const as = (method: Method, url: string, payload?: unknown) => h.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });
    return Object.assign(as, { userId });
  }
  const as = (secretKey: string) => (method: Method, url: string, payload?: unknown) => withKey(h.app, secretKey, method, url, payload);

  return { projectId, publishable, secret, adb, cfg, base, config, experiments, key, database, know, call, refused, draft, publish, definition, app, create, start, end, decide, running, read, activity, funnel, runs, row, member, as };
}
export type ExperimentFixture = Awaited<ReturnType<typeof experimentSetup>>;
