import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetCrashRateLimits } from '../../src/services/crashes.js';
import { createHarness, ids, referenceDefinition, type Harness } from '../setup/harness.js';
import {
  asAdmin,
  createCredential,
  createIntent,
  createProject,
  setupPublishedForm,
  withKey,
} from '../setup/api.js';

/**
 * The cross-origin collection surface (FD-015).
 *
 * The browser adapters of `inlet-sdk` run on the integrator's own origin, so the health
 * probe, crash ingest, the four feedback collection routes, analytics ingest and the config
 * fetch (for POST only) answer cross-origin, and everything else does not. What is worth pinning here is the boundary, in both
 * directions: the paths that must work from a browser, and a list of near neighbours —
 * including the route that returns collected responses — that must not.
 *
 * `inject` does not enforce CORS the way a browser does; it lets us observe exactly what
 * the server granted, which is the stronger assertion. The browser half is
 * `e2e/api/sdk-browser.spec.ts` and `e2e/api/sdk-feedback-browser.spec.ts`, which drive
 * real Chromium from a real second origin.
 */
describe('cross-origin collection', () => {
  let h: Harness;
  let projectId: string;
  let crashDatabaseId: string;
  let publishable: string;
  let feedback: Awaited<ReturnType<typeof setupPublishedForm>>;
  let analyticsDatabaseId: string;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
    resetCrashRateLimits();
    projectId = await createProject(h);
    crashDatabaseId = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/crash-databases`, { name: 'Desktop app' })).json().id;
    publishable = (await createCredential(h, projectId, 'publishable')).secret;
    feedback = await setupPublishedForm(h, referenceDefinition(ids()));
    analyticsDatabaseId = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/analytics-databases`, { name: 'Web app', timezone: 'UTC' })).json().id;
  });

  const envelope = () => ({
    eventId: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    sdk: { name: 'inlet-sdk', version: '0.1.0' },
    kind: 'exception',
    release: { version: '1.4.0' },
    exception: { type: 'TypeError', message: 'boom', handled: false, frames: [{ function: 'run', file: 'main.js', inApp: true }] },
  });

  /** A browser's preflight: no body, no credential, just the question. */
  const preflight = (url: string, method = 'POST', requestHeaders = 'authorization,content-type') =>
    h.app.inject({
      method: 'OPTIONS',
      url,
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': method,
        'access-control-request-headers': requestHeaders,
      },
    });

  it('answers the ingest preflight, so a browser on another origin may report at all', async () => {
    for (const url of [`/v1/crash-databases/${crashDatabaseId}/reports`, `/v1/crash-databases/${crashDatabaseId}/reports/batch`]) {
      const response = await preflight(url);
      expect(response.statusCode, url).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe('*');
      expect(response.headers['access-control-allow-headers']).toContain('authorization');
      expect(response.headers['access-control-allow-headers']).toContain('content-type');
      expect(response.headers['access-control-allow-methods']).toContain('POST');
      expect(response.headers['access-control-max-age']).toBe('86400');
      // The absence is the security property: without it a browser sends no cookie, so a
      // management session can never be replayed from another origin.
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  /**
   * FD-015: the four feedback collection routes, each with the method the SDK uses.
   *
   * The intent token is the one header the crash routes never needed, and a preflight
   * that does not name it fails in the browser without ever reaching a handler, so it is
   * asserted on every route that carries one.
   */
  it('answers the preflight on each of the four feedback collection routes', async () => {
    const db = `/v1/feedback-databases/${feedback.databaseId}`;
    const intent = await createIntent(h, feedback.publishableKey, feedback.databaseId);
    const routes: [string, string][] = [
      [`${db}/form`, 'GET'],
      [`${db}/submission-intents`, 'POST'],
      [`${db}/submission-intents/${intent.intentId}/attachments`, 'POST'],
      [`${db}/submission-intents/${intent.intentId}/attachments/att_whatever`, 'DELETE'],
      [`${db}/submission-intents/${intent.intentId}/submit`, 'POST'],
    ];
    for (const [url, method] of routes) {
      const response = await preflight(url, method, 'authorization,content-type,x-inlet-intent-token');
      expect(response.statusCode, `${method} ${url}`).toBe(204);
      expect(response.headers['access-control-allow-origin'], url).toBe('*');
      expect(response.headers['access-control-allow-headers'], url).toContain('x-inlet-intent-token');
      expect(response.headers['access-control-allow-methods'], url).toContain(method);
      expect(response.headers['access-control-allow-credentials'], url).toBeUndefined();
    }
  });

  it('carries the origin on the answer, on a refusal, and on the health probe', async () => {
    const accepted = await withKey(h.app, publishable, 'POST', `/v1/crash-databases/${crashDatabaseId}/reports`, envelope());
    expect(accepted.statusCode).toBe(201);
    expect(accepted.headers['access-control-allow-origin']).toBe('*');
    // CR-016: Retry-After is not CORS-safelisted, so a cross-origin client cannot read it
    // unless it is exposed, and would back off on a guess instead of the server's number.
    expect(accepted.headers['access-control-expose-headers']).toContain('retry-after');
    expect(accepted.headers['access-control-allow-credentials']).toBeUndefined();

    // A cross-origin error response without the header is an opaque network failure to
    // fetch, and the SDK would requeue for ever a report the server has already refused.
    const refused = await withKey(h.app, 'ipk_not_a_real_key', 'POST', `/v1/crash-databases/${crashDatabaseId}/reports`, envelope());
    expect(refused.statusCode).toBe(401);
    expect(refused.headers['access-control-allow-origin']).toBe('*');

    // The same on the feedback side, on the answer and on the refusal.
    const form = await withKey(h.app, feedback.publishableKey, 'GET', `/v1/feedback-databases/${feedback.databaseId}/form`);
    expect(form.statusCode).toBe(200);
    expect(form.headers['access-control-allow-origin']).toBe('*');
    const wrongKey = await withKey(h.app, 'ipk_not_a_real_key', 'GET', `/v1/feedback-databases/${feedback.databaseId}/form`);
    expect(wrongKey.statusCode).toBe(401);
    expect(wrongKey.headers['access-control-allow-origin']).toBe('*');

    // FD-013: the analytics and config modules read this before they send, so it has to be
    // readable cross-origin too.
    const health = await h.app.inject({ method: 'GET', url: '/v1/health' });
    expect(health.headers['access-control-allow-origin']).toBe('*');
  });

  /**
   * FD-015, UX Analytics 7.1: analytics ingest is open for POST and its preflight only, matched
   * by method as well as path, and no other analytics route answers cross-origin, the catalog
   * least of all.
   */
  it('answers the analytics ingest preflight for POST, and nothing else under /analytics-databases', async () => {
    const batch = `/v1/analytics-databases/${analyticsDatabaseId}/batch`;
    const open = await preflight(batch, 'POST');
    expect(open.statusCode).toBe(204);
    expect(open.headers['access-control-allow-origin']).toBe('*');
    expect(open.headers['access-control-allow-methods']).toBe('POST, OPTIONS');
    expect(open.headers['access-control-allow-headers']).toContain('authorization');
    expect(open.headers['access-control-allow-headers']).toContain('content-type');
    expect(open.headers['access-control-allow-credentials']).toBeUndefined();

    // The same path for another method stays shut.
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const shut = await preflight(batch, method);
      expect(shut.statusCode, method).toBe(404);
      expect(shut.headers['access-control-allow-origin'], method).toBeUndefined();
    }
    const read = await h.app.inject({ method: 'GET', url: batch, headers: { origin: 'https://app.example.com' } });
    expect(read.headers['access-control-allow-origin']).toBeUndefined();

    const closed: [string, string][] = [
      [`/v1/analytics-databases/${analyticsDatabaseId}/events`, 'GET'],
      [`/v1/analytics-databases/${analyticsDatabaseId}/live`, 'GET'],
      [`/v1/analytics-databases/${analyticsDatabaseId}/test-event`, 'POST'],
      [`/v1/analytics-databases/${analyticsDatabaseId}`, 'GET'],
      [`/v1/analytics-databases/${analyticsDatabaseId}`, 'PATCH'],
      [`/v1/analytics-databases/${analyticsDatabaseId}/deletion-impact`, 'GET'],
      [`/v1/analytics-databases/${analyticsDatabaseId}/batch/extra`, 'POST'],
      [`/v1/analytics-databases/${analyticsDatabaseId}/members`, 'GET'],
      [`/v1/projects/${projectId}/analytics-databases`, 'GET'],
    ];
    for (const [url, method] of closed) {
      const response = await preflight(url, method);
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      expect(response.headers['access-control-allow-origin'], url).toBeUndefined();
    }

    // The answer itself, accepted or refused, carries the origin and exposes Retry-After.
    const sent = await withKey(h.app, publishable, 'POST', batch, {
      sentAt: new Date().toISOString(),
      events: [{ eventId: crypto.randomUUID(), timestamp: new Date().toISOString(), name: 'page_opened', installationId: crypto.randomUUID(), app: { version: '1.0.0' }, sdk: { name: 'inlet-sdk', version: '0.3.0' } }],
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.headers['access-control-allow-origin']).toBe('*');
    expect(sent.headers['access-control-expose-headers']).toContain('retry-after');
    const refused = await withKey(h.app, 'ipk_not_a_real_key', 'POST', batch, { sentAt: new Date().toISOString(), events: [] });
    expect(refused.statusCode).toBe(401);
    expect(refused.headers['access-control-allow-origin']).toBe('*');
  });

  /**
   * Remote Config RC-049, FD-015: the fetch is open for POST and its preflight only, whose answer
   * a browser may cache for a day; the draft, preview and reach stay same-origin.
   */
  it('answers the config fetch preflight for POST with a day-long max-age, and nothing else under /config-databases', async () => {
    const configDatabaseId = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/config-databases`, { name: 'Mobile app' })).json().id;
    const fetchPath = `/v1/config-databases/${configDatabaseId}/fetch`;
    const open = await preflight(fetchPath, 'POST');
    expect(open.statusCode).toBe(204);
    expect(open.headers['access-control-allow-origin']).toBe('*');
    expect(open.headers['access-control-allow-methods']).toBe('POST, OPTIONS');
    expect(open.headers['access-control-allow-headers']).toContain('authorization');
    expect(open.headers['access-control-allow-headers']).toContain('content-type');
    expect(open.headers['access-control-max-age']).toBe('86400');
    expect(open.headers['access-control-allow-credentials']).toBeUndefined();
    for (const method of ['GET', 'PUT', 'DELETE']) expect((await preflight(fetchPath, method)).statusCode, method).toBe(404);

    const closed: [string, string][] = [
      [`/v1/config-databases/${configDatabaseId}/draft`, 'GET'],
      [`/v1/config-databases/${configDatabaseId}/draft`, 'PUT'],
      [`/v1/config-databases/${configDatabaseId}/preview`, 'POST'],
      [`/v1/config-databases/${configDatabaseId}/reach`, 'GET'],
      [`/v1/config-databases/${configDatabaseId}/publish`, 'POST'],
      [`/v1/config-databases/${configDatabaseId}/versions`, 'GET'],
      [`/v1/config-databases/${configDatabaseId}`, 'GET'],
      [`/v1/config-databases/${configDatabaseId}/fetch/extra`, 'POST'],
    ];
    for (const [url, method] of closed) {
      const response = await preflight(url, method);
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      expect(response.headers['access-control-allow-origin'], url).toBeUndefined();
    }
    const draft = await asAdmin(h, 'GET', `/v1/config-databases/${configDatabaseId}/draft`);
    expect(draft.headers['access-control-allow-origin']).toBeUndefined();

    const sent = await withKey(h.app, publishable, 'POST', fetchPath, {}, { origin: 'https://app.example.com' });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.headers['access-control-allow-origin']).toBe('*');
    expect(sent.headers['access-control-expose-headers']).toContain('retry-after');
    const refused = await withKey(h.app, 'ipk_not_a_real_key', 'POST', fetchPath, {});
    expect(refused.statusCode).toBe(401);
    expect(refused.headers['access-control-allow-origin']).toBe('*');
  });

  /** Customer Support SU-042, 7.1: each client route for its own method, with the two headers of a proof. */
  it('answers the preflight of the client routes of support databases, and nothing else under /support-databases', async () => {
    const id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: 'Support' })).json().id;
    const base = `/v1/support-databases/${id}`;
    const routes: [string, string][] = [
      [`${base}/client/conversations`, 'POST'],
      [`${base}/client/conversations`, 'GET'],
      [`${base}/client/conversations/cnv_x`, 'GET'],
      [`${base}/client/conversations/cnv_x/messages`, 'POST'],
      [`${base}/client/conversations/cnv_x/read`, 'POST'],
      [`${base}/client/conversations/cnv_x/rating`, 'POST'],
      [`${base}/client/uploads`, 'POST'],
      [`${base}/client/uploads/sat_x`, 'DELETE'],
      [`${base}/client/attachments/sat_x`, 'GET'],
    ];
    for (const [url, method] of routes) {
      const open = await preflight(url, method, 'authorization,content-type,inlet-participant,inlet-user-token');
      expect(open.statusCode, `${method} ${url}`).toBe(204);
      expect(open.headers['access-control-allow-origin']).toBe('*');
      expect(open.headers['access-control-allow-methods']).toBe(`${method}, OPTIONS`);
      expect(open.headers['access-control-allow-headers']).toContain('inlet-participant, inlet-user-token');
      expect(open.headers['access-control-allow-credentials']).toBeUndefined();
    }
    const closed: [string, string][] = [
      [`${base}/conversations`, 'GET'],
      [`${base}/conversations/cnv_x`, 'GET'],
      [`${base}/client/conversations`, 'DELETE'],
      [`${base}/client/conversations/cnv_x`, 'POST'],
      [`${base}/client/conversations/cnv_x/messages`, 'GET'],
      [`${base}/client/conversations/cnv_x/rating`, 'GET'],
      [`${base}/client/uploads`, 'GET'],
      [`${base}/client/uploads/sat_x`, 'GET'],
      [`${base}/client/attachments/sat_x`, 'DELETE'],
      [`${base}/client/attachments`, 'GET'],
      [`${base}/uploads`, 'POST'],
      [`${base}/client`, 'GET'],
      [base, 'GET'],
      [base, 'DELETE'],
      [`/v1/projects/${projectId}/user-tokens`, 'POST'],
    ];
    for (const [url, method] of closed) {
      const shut = await preflight(url, method);
      expect(shut.statusCode, `${method} ${url}`).toBe(404);
      expect(shut.headers['access-control-allow-origin'], url).toBeUndefined();
    }
    // A refusal carries the origin too, or the application could not read it.
    const refused = await withKey(h.app, publishable, 'GET', `${base}/client/conversations`, undefined, { 'inlet-participant': 'isp_no' });
    expect([refused.statusCode, refused.headers['access-control-allow-origin']]).toEqual([401, '*']);
  });

  it('leaves every other route same-origin', async () => {
    const closed = [
      `/v1/crash-databases/${crashDatabaseId}`,
      `/v1/projects/${projectId}/crash-databases`,
      // The nearest misses to the pattern: crash routes under the same prefix.
      `/v1/crash-databases/${crashDatabaseId}/reports/crp_whatever`,
      `/v1/crash-databases/${crashDatabaseId}/groups`,
      '/v1/feedback-databases',
      // And the feedback ones. The first of these is the whole point of the boundary:
      // collecting a response is open, reading collected responses is not.
      `/v1/feedback-databases/${feedback.databaseId}/submissions`,
      `/v1/feedback-databases/${feedback.databaseId}/submissions/sub_whatever`,
      `/v1/feedback-databases/${feedback.databaseId}`,
      `/v1/feedback-databases/${feedback.databaseId}/versions`,
      `/v1/feedback-databases/${feedback.databaseId}/form/draft`,
      `/v1/feedback-databases/${feedback.databaseId}/hosted-form`,
      `/v1/feedback-databases/${feedback.databaseId}/submission-intents/si_whatever`,
      '/v1/attachments/att_whatever',
      // The hosted form is served by Inlet itself and stays closed (FD-015).
      '/v1/hosted/some-slug/form',
      '/v1/hosted/some-slug/submission-intents',
      '/v1/auth/sign-in',
      '/v1/auth/me',
      '/',
    ];
    for (const url of closed) {
      const response = await preflight(url, 'GET');
      expect(response.statusCode, url).toBe(404);
      expect(response.headers['access-control-allow-origin'], url).toBeUndefined();
    }

    // And on the real answers, not only on the preflights.
    const managed = await asAdmin(h, 'GET', `/v1/crash-databases/${crashDatabaseId}`);
    expect(managed.statusCode).toBe(200);
    expect(managed.headers['access-control-allow-origin']).toBeUndefined();
    const responses = await asAdmin(h, 'GET', `/v1/feedback-databases/${feedback.databaseId}/submissions`);
    expect(responses.statusCode).toBe(200);
    expect(responses.headers['access-control-allow-origin']).toBeUndefined();
    const session = await asAdmin(h, 'GET', '/v1/auth/me');
    expect(session.headers['access-control-allow-origin']).toBeUndefined();
  });
});
