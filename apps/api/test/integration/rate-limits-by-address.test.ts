import { afterAll, beforeAll, expect, it } from 'vitest';
import { ADMIN_EMAIL, ADMIN_PASSWORD } from '../setup/config.js';
import { enableHostedForm, errorCode, setupPublishedForm } from '../setup/api.js';
import { createHarness, ids, referenceDefinition, type Harness } from '../setup/harness.js';

/**
 * FR-088, for the routes that nobody has to authenticate for: signing in, an invitation, a hosted form. Their limit is of the
 * address, whatever the request says of itself. Counted by the `Authorization` it carried, which these routes never look at,
 * each invented value had an allowance of its own, and passwords could be guessed without end.
 */
let h: Harness;
beforeAll(async () => {
  h = await createHarness({ INLET_DISABLE_RATE_LIMITS: 'false', INLET_LIMIT_FEEDBACK_FORM_PER_5M: '60', INLET_LIMIT_FEEDBACK_INTENTS_PER_HOUR: '10', INLET_LIMIT_FEEDBACK_UPLOADS_PER_HOUR: '10', INLET_LIMIT_FEEDBACK_SUBMITS_PER_HOUR: '10' });
});
afterAll(() => h.close());

/** Each time with another key that nobody made: the answer that ends the allowance, after how many. */
async function refusedAfter(remoteAddress: string, method: 'GET' | 'POST', url: string, tries: number, payload?: object): Promise<number | null> {
  for (let i = 0; i < tries; i += 1) {
    const answer = await h.app.inject({ method, url, remoteAddress, headers: { authorization: `Bearer invented-${i}-${crypto.randomUUID()}` }, ...(payload && { payload }) });
    if (answer.statusCode !== 429) continue;
    expect(errorCode(answer)).toBe('rate_limit_exceeded');
    return i;
  }
  return null;
}

it('refuses the eleventh sign-in of an address, whatever key it claims, and leaves another address alone', async () => {
  expect(await refusedAfter('203.0.113.1', 'POST', '/v1/auth/sign-in', 12, { email: ADMIN_EMAIL, password: 'a-wrong-guess' })).toBe(10);
  const other = await h.app.inject({ method: 'POST', url: '/v1/auth/sign-in', remoteAddress: '203.0.113.2', payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  expect(other.statusCode).toBe(200);
});

it('so for reading an invitation and for redeeming one', async () => {
  expect(await refusedAfter('203.0.113.3', 'GET', '/v1/invitations/a-guess', 32)).toBe(30);
  expect(await refusedAfter('203.0.113.3', 'POST', '/v1/invitations/a-guess/redeem', 22, { email: 'nobody@example.com', password: 'a-long-enough-password' })).toBe(20);
});

it('and for each route of a hosted form', async () => {
  const { slug } = await enableHostedForm(h, (await setupPublishedForm(h, referenceDefinition(ids()))).databaseId);
  const form = `/v1/hosted/${slug}`;
  expect({
    read: await refusedAfter('203.0.113.4', 'GET', form, 62),
    logo: await refusedAfter('203.0.113.4', 'GET', `${form}/logo`, 62),
    begin: await refusedAfter('203.0.113.4', 'POST', `${form}/submission-intents`, 12),
    upload: await refusedAfter('203.0.113.4', 'POST', `${form}/submission-intents/int_1/attachments`, 12),
    submit: await refusedAfter('203.0.113.4', 'POST', `${form}/submission-intents/int_1/submit`, 12, {}),
  }).toEqual({ read: 60, logo: 60, begin: 10, upload: 10, submit: 10 });
});

const guess = (remoteAddress: string) => h.app.inject({ method: 'POST', url: '/v1/auth/sign-in', remoteAddress, payload: { email: ADMIN_EMAIL, password: 'a-wrong-guess' } });
const statuses = async (addresses: string[]) => {
  const answers: number[] = [];
  for (const address of addresses) answers.push((await guess(address)).statusCode);
  return answers;
};

it('counts an IPv6 address by its /64, which is one host’s, and leaves the next one alone', async () => {
  const oneNetwork = Array.from({ length: 12 }, (_, i) => `2001:db8:0:7:${(i * 4_099).toString(16)}::${i + 1}`);
  expect(await statuses(oneNetwork)).toEqual([...Array<number>(10).fill(401), 429, 429]);
  expect(await statuses(['2001:db8:0:8::1'])).toEqual([401]);
});

it('counts an IPv4 address whole, and as one however it is written', async () => {
  // As a listener on both families gives it, in the two ways it can be written.
  expect(await statuses(Array.from({ length: 11 }, (_, i) => ['198.51.100.7', '::ffff:198.51.100.7', '::ffff:c633:6407'][i % 3]!))).toEqual([...Array<number>(10).fill(401), 429]);
  expect(await statuses(['198.51.100.8', '::ffff:198.51.100.9'])).toEqual([401, 401]);
});
