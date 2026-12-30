import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalyticsClient } from '../src/analytics/client.js';
import * as config from '../src/config/index.js';
import { CrashClient } from '../src/crash/client.js';
import { FeedbackClient } from '../src/feedback/client.js';
import { capabilities } from '../src/health.js';
import { resetSharedIdentity } from '../src/identity.js';
import { MemoryStore } from '../src/store.js';
import { FakeInlet, START, json } from './analytics-helpers.js';
import { FakeConfig, resetConfigSlots } from './config-helpers.js';
import { FakeInlet as FakeFeedback, QUESTION, pngBytes } from './feedback-server.js';

/**
 * While Inlet is replaced, what stands in front of it answers: a proxy's 404, a sign-in page, a company proxy's 403 or
 * 407. None is an answer of Inlet, whose refusals carry `{"error": {"code"}}`: nothing is dropped, nothing fails for good.
 */

const page = (status: number) => new Response(status === 204 ? null : '<html>404 page not found</html>', { status, headers: { 'content-type': 'text/html' } });
const PROXIES: [string, () => Response][] = [
  ['a 404 of a reverse proxy', () => page(404)],
  ['a 403 of a company proxy', () => page(403)],
  ['a 407', () => page(407)],
  ['a 401 whose JSON is not Inlet’s', () => json(401, { message: 'sign in' })],
  ['a sign-in page', () => page(200)],
  ['a 200 whose JSON is not Inlet’s', () => json(200, {})],
];

let clock = START;
const now = () => clock;

afterEach(() => {
  clock = START;
  resetSharedIdentity();
  resetConfigSlots();
});

/** `real`, behind a proxy while `proxy` is set, on the paths that hold `route`. */
function behind(real: typeof fetch, answer: () => Response, route: string) {
  const state = { proxy: true, fetch: (async (input, init) => (state.proxy && String(input).includes(route) ? answer() : real(input, init))) as typeof fetch };
  return state;
}

describe.each(PROXIES)('%s', (_name, answer) => {
  it('keeps a crash report, alone or in a batch', async () => {
    for (const messages of [['one'], ['one', 'two']]) {
      const server = new FakeInlet();
      const proxy = behind(server.fetch, answer, '/reports');
      const drops: string[] = [];
      const sent: unknown[] = [];
      const client = new CrashClient({
        baseUrl: 'https://inlet.test', publishableKey: 'ipk_test', crashDatabaseId: 'cdb_test', release: '1.0.0', fetch: proxy.fetch,
        appRoots: ['/app'], dedupe: false, now, onDrop: (reason) => drops.push(reason), onSent: (report) => sent.push(report),
      });
      for (const message of messages) await client.captureMessage(message);
      await client.flush();
      expect(drops).toEqual([]);
      expect(sent).toEqual([]);
      proxy.proxy = false;
      clock += 10 * 60_000;
      await client.flush();
      expect(sent).toHaveLength(messages.length);
    }
  });

  it('keeps an analytics event', async () => {
    const server = new FakeInlet();
    const proxy = behind(server.fetch, answer, '/batch');
    const drops: string[] = [];
    const client = new AnalyticsClient({ baseUrl: 'https://inlet.test', publishableKey: 'ipk_test', analyticsDatabaseId: 'adb_test', app: { version: '1.0.0' }, fetch: proxy.fetch, now, onDrop: (reason) => drops.push(reason) }, 'server');
    client.track('clicked', { userId: 'u1' });
    await client.flush();
    expect(drops).toEqual([]);
    proxy.proxy = false;
    clock += 10 * 60_000;
    await client.flush();
    expect(server.events('clicked')).toHaveLength(1);
    client.close?.();
  });

  it('leaves config asking', async () => {
    const server = new FakeConfig();
    server.publish({ version: 1, values: { limit: 5 } });
    const proxy = behind(server.fetch, answer, '/fetch');
    const reasons: string[] = [];
    const client = config.init({ baseUrl: 'https://inlet.test', publishableKey: 'ipk_test', databaseId: 'cfg_test', app: { version: '1.0.0' }, defaults: { limit: 3 }, fetch: proxy.fetch, onError: (reason) => reasons.push(reason) });
    await client.refresh();
    expect(reasons).toContain('network');
    expect(reasons).not.toContain('refused');
    expect(reasons).not.toContain('not-found');
    proxy.proxy = false;
    expect(await client.refresh()).toBe(true);
    client.close();
  });

  it('delivers a submission later, and reads the form again', async () => {
    const server = new FakeFeedback();
    const proxy = behind(server.fetch, answer, 'fdb_test');
    const client = new FeedbackClient({ baseUrl: 'https://inlet.example', publishableKey: 'ipk_test', feedbackDatabaseId: 'fdb_test', fetch: proxy.fetch, store: new MemoryStore(), now });
    expect(await client.getForm()).toMatchObject({ ok: false, error: { code: 'network_unavailable' } });
    proxy.proxy = false;
    const created = await client.createSession();
    if (!created.ok) throw new Error(created.error.code);
    const controller = created.value;
    controller.setAnswer(QUESTION.mood, { optionId: 'op_aaaaaaaaaaaa' });
    controller.setAnswer(QUESTION.detail, { value: 'It broke.' });

    // The intent and the upload first, then the finalization.
    proxy.proxy = true;
    expect(await controller.addScreenshot(QUESTION.shot, pngBytes())).toMatchObject({ ok: false, error: { code: 'network_unavailable' } });
    proxy.proxy = false;
    expect(await controller.addScreenshot(QUESTION.shot, pngBytes())).toMatchObject({ ok: true });
    proxy.proxy = true;
    expect(await controller.submit()).toMatchObject({ status: 'pending' });
    proxy.proxy = false;
    clock += 10 * 60_000;
    await client.flush();
    expect(controller.getSnapshot().status).toBe('submitted');
    client.close();
  });
});

it('takes a health answer without capabilities for none', async () => {
  for (const [, answer] of PROXIES) expect(await capabilities('https://inlet.test', async () => answer())).toBeNull();
});

it('still takes a 413 for final, whoever says it', async () => {
  const server = new FakeInlet();
  const proxy = behind(server.fetch, () => page(413), '/reports');
  const drops = vi.fn();
  const client = new CrashClient({ baseUrl: 'https://inlet.test', publishableKey: 'ipk_test', crashDatabaseId: 'cdb_test', release: '1.0.0', fetch: proxy.fetch, appRoots: ['/app'], onDrop: drops });
  await client.captureMessage('big');
  await client.flush();
  expect(drops).toHaveBeenCalledWith('refused', expect.objectContaining({ code: 'http_413' }));
});
