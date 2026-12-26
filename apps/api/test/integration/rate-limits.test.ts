import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLATFORM_CEILING } from '../../src/env.js';
import { ADMIN_EMAIL, ADMIN_PASSWORD } from '../setup/config.js';
import { createHarness, ids, referenceDefinition, type Harness } from '../setup/harness.js';
import {
  createDatabase,
  enableHostedForm,
  errorCode,
  publish,
  saveDraft,
  setupPublishedForm,
  withKey,
} from '../setup/api.js';

/**
 * FR-088: non-configurable platform security rate limits.
 *
 * The rest of the suite disables them so hundreds of assertions do not trip them.
 * This file is the one that turns them on, so the guarantee is actually exercised.
 */
describe('security rate limits', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness({ INLET_DISABLE_RATE_LIMITS: 'false' });
  });
  afterAll(async () => {
    await h.close();
  });

  /**
   * The twenty members of Customer Support 9.4 ask 900 times a minute before anybody opens a second conversation. Counted by
   * their office's address they were refused, and a new message was seen late (DECISIONS 38.22).
   */
  it('counts each signed-in session of its own, and whoever has none by their address', async () => {
    const office = '203.0.113.20';
    const signedIn = async () => {
      const response = await h.app.inject({ method: 'POST', url: '/v1/auth/sign-in', remoteAddress: office, payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
      return String(response.headers['set-cookie']).split(';')[0]!;
    };
    const left = async (method: 'GET' | 'POST', url: string, cookie?: string) =>
      Number((await h.app.inject({ method, url, remoteAddress: office, headers: cookie ? { cookie } : {}, ...(method === 'POST' ? { payload: { email: ADMIN_EMAIL, password: 'a-wrong-password' } } : {}) })).headers['x-ratelimit-remaining']);
    const [one, two] = [await signedIn(), await signedIn()];
    expect([await left('GET', '/v1/auth/me', one), await left('GET', '/v1/auth/me', one), await left('GET', '/v1/auth/me', two)]).toEqual([PLATFORM_CEILING - 1, PLATFORM_CEILING - 2, PLATFORM_CEILING - 1]);
    // A cookie Inlet did not sign is nobody's, so that making them up gives nothing.
    expect([await left('GET', '/v1/auth/me'), await left('GET', '/v1/auth/me', 'inlet_session=made.up'), await left('GET', '/v1/auth/me', 'inlet_session=an.other')]).toEqual([PLATFORM_CEILING - 1, PLATFORM_CEILING - 2, PLATFORM_CEILING - 3]);
    // An address counts by its network, or a host on IPv6 would have an allowance for each of its 2^64.
    const from = async (remoteAddress: string) => Number((await h.app.inject({ url: '/v1/auth/me', remoteAddress })).headers['x-ratelimit-remaining']);
    expect([await from('2001:db8:0:7::1'), await from('2001:db8:0:7:ffff::2'), await from('2001:db8:0:8::1')]).toEqual([PLATFORM_CEILING - 1, PLATFORM_CEILING - 2, PLATFORM_CEILING - 1]);
    // What is no key counts as nothing, or whoever is signed in would have an allowance for each word they put there.
    const claims = async (authorization: string) => Number((await h.app.inject({ url: '/v1/auth/me', remoteAddress: office, headers: { cookie: one, authorization } })).headers['x-ratelimit-remaining']);
    expect([await claims('Basic one'), await claims('two')]).toEqual([PLATFORM_CEILING - 3, PLATFORM_CEILING - 4]);
    // Nor is a session a way around the limit of signing in, or each would allow ten more.
    const attempts = await left('POST', '/v1/auth/sign-in');
    expect(await left('POST', '/v1/auth/sign-in', one)).toBe(attempts - 1);
  });

  it('throttles repeated sign-in attempts', async () => {
    let limited = false;
    for (let i = 0; i < 20 && !limited; i += 1) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/v1/auth/sign-in',
        payload: { email: 'attacker@example.com', password: 'guess' },
      });
      if (response.statusCode === 429) {
        expect(errorCode(response)).toBe('rate_limit_exceeded');
        expect(JSON.parse(response.body)).toEqual({
          error: {
            code: 'rate_limit_exceeded',
            message: 'Too many requests. Wait a moment and try again.',
          },
        });
        limited = true;
      }
    }
    expect(limited).toBe(true);
  });

  it('throttles submission-intent creation, the operation a public client can spam', async () => {
    const ctx = await setupPublishedForm(h, referenceDefinition(ids()));

    let limited = false;
    for (let i = 0; i < 90 && !limited; i += 1) {
      const response = await withKey(
        h.app,
        ctx.publishableKey,
        'POST',
        `/v1/feedback-databases/${ctx.databaseId}/submission-intents`,
        {},
      );
      if (response.statusCode === 429) {
        expect(errorCode(response)).toBe('rate_limit_exceeded');
        limited = true;
      }
    }
    expect(limited).toBe(true);
  });

  it('throttles invitation redemption, which needs no account to attempt', async () => {
    // The token is nonsense on purpose: the limiter runs before the token is looked
    // up, so guessing at addresses is bounded whether or not any of them exist.
    let limited = false;
    for (let i = 0; i < 40 && !limited; i += 1) {
      const response = await h.app.inject({
        method: 'POST',
        url: `/v1/invitations/guess-${i}/redeem`,
        payload: { email: 'nobody@example.com', password: 'a-long-enough-password' },
      });
      if (response.statusCode === 429) {
        expect(errorCode(response)).toBe('rate_limit_exceeded');
        limited = true;
      }
    }
    expect(limited).toBe(true);
  });

  describe('a hosted form (FR-149)', () => {
    /**
     * The address half of FR-149 is the shared limiter every route gets. This covers
     * the slug half, which is the one a public link actually needs: an address-keyed
     * limit bounds one caller and says nothing about one form, so the check rotates
     * the address on every request. Nothing but the per-slug limiter can refuse these.
     */
    it('limits per slug, not only per address, and leaves other forms alone', async () => {
      const busy = await setupPublishedForm(h, referenceDefinition(ids()));
      const busySlug = (await enableHostedForm(h, busy.databaseId)).slug;

      const quietId = await createDatabase(h, busy.projectId, 'Quiet');
      await saveDraft(h, quietId, referenceDefinition(ids()));
      await publish(h, quietId);
      const quietSlug = (await enableHostedForm(h, quietId)).slug;

      let refusal: { statusCode: number; body: string; headers: Record<string, unknown> } | null =
        null;
      for (let i = 0; i < 700 && !refusal; i += 1) {
        const response = await h.app.inject({
          method: 'POST',
          url: `/v1/hosted/${busySlug}/submission-intents`,
          // A different caller every time, so the address-keyed limits never trip.
          remoteAddress: `10.${Math.floor(i / 65536) % 256}.${Math.floor(i / 256) % 256}.${i % 256}`,
        });
        if (response.statusCode === 429) refusal = response;
      }

      expect(refusal).not.toBeNull();
      expect(errorCode(refusal!)).toBe('rate_limit_exceeded');
      // The wording identifies which limiter refused: the per-address one says
      // "Too many requests", this one names the form.
      expect(JSON.parse(refusal!.body).error.message).toContain('This form is receiving too many');
      // FD-030: a 429 says how long to wait.
      expect(Number(refusal!.headers['retry-after'])).toBeGreaterThan(0);

      // A second form is a second slug, so it is untouched by the first one's flood.
      const other = await h.app.inject({
        method: 'POST',
        url: `/v1/hosted/${quietSlug}/submission-intents`,
        remoteAddress: '198.51.100.7',
      });
      expect(other.statusCode).toBe(201);
    });
  });
});
