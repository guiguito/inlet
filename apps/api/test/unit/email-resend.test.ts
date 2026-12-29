import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EventRequest, ProviderAccount, ProviderClient } from '../../src/services/email/providers/contract.js';
import { createResendAdapter } from '../../src/services/email/providers/resend.js';
import { RESEND_EVENTS } from '../../src/services/email/providers/resend-events.js';
import { adapterContract, contractMessage } from '../setup/adapter-contract.js';
import { domainOf, failure, FakeResend, FULL_KEY, HARD_BOUNCE, LIST_BOUNCE, proxyPage, receivingRecord, recordsOf, resendEvent, SENDING_KEY, signPost } from '../setup/fake-resend.js';

/** Resend (EM-290 to EM-296), against a local copy of its HTTP API and the payloads of its documentation. */

const SECRET = 'whsec_plJ3nmyCDGBKInavdOK15jsl';
const ADDRESS = 'https://inlet.example.com/v1/email-provider-events/ecn_1';
const hook = (more: object = {}) => ({ id: 'wh_1', status: 'enabled', endpoint: ADDRESS, events: [...RESEND_EVENTS], signing_secret: SECRET, ...more });
const signal = () => AbortSignal.timeout(5_000);

const opened: FakeResend[] = [];
const start = async (): Promise<FakeResend> => {
  const fake = await new FakeResend().start();
  opened.push(fake);
  fake.domains = [domainOf('mail.example.com')];
  fake.webhooks = [hook()];
  return fake;
};
afterEach(async () => void (await Promise.all(opened.splice(0).map((fake) => fake.stop()))));

const account = (more: Partial<ProviderAccount> = {}): ProviderAccount => ({ connectionId: 'ecn_1', settings: {}, credential: { apiKey: FULL_KEY }, signingSecret: SECRET, eventAddress: ADDRESS, ...more });
const connect = (fake: Pick<FakeResend, 'origin'>, more: Partial<ProviderAccount> = {}): ProviderClient => createResendAdapter({ origin: fake.origin }).connect(account(more));

adapterContract('resend', async () => {
  const fake = await start();
  let origin = fake.origin;
  const answers = (reply: ReturnType<typeof failure>) => () => void (fake.instead = () => reply);
  return {
    get adapter() { return createResendAdapter({ origin }); },
    account: account(),
    situations: {
      accepted: () => undefined,
      rejected: answers(failure(422, 'validation_error', 'Invalid `to` field.')),
      retry: answers(failure(429, 'rate_limit_exceeded', 'Too many requests.', { 'retry-after': '2' })),
      unreachable: () => void (origin = 'http://127.0.0.1:59999'),
      pause_connection: answers(failure(401, 'validation_error', 'API key is invalid')),
      pause_domain: answers(failure(403, 'validation_error', 'The `mail.example.com` domain is not verified. Please, add and verify your domain.')),
      unknown: answers(failure(500, 'application_error', 'An unexpected error occurred.')),
      silent: () => void (fake.instead = () => 'hang'),
      one_bad: answers(failure(422, 'validation_error', 'Invalid `to` field.')),
      key_used: answers(failure(409, 'invalid_idempotent_request', 'This idempotency key has been used, but the request body was modified.')),
    },
    callsSeen: () => fake.requests.splice(0).length,
    events: [
      { type: 'accepted', payload: (id) => resendEvent('email.sent', id) },
      { type: 'delivered', payload: (id) => resendEvent('email.delivered', id), expect: { recipient: 'delivered@resend.dev', providerMessageId: '56761188-7520-42d8-8898-ff6fc54ce618' } },
      { type: 'delayed', payload: (id) => resendEvent('email.delivery_delayed', id) },
      { type: 'bounced', payload: (id) => resendEvent('email.bounced', id, HARD_BOUNCE), expect: { bounceClass: 'hard', diagnostic: expect.stringContaining('550 5.5.0') } },
      { type: 'bounced', payload: (id) => resendEvent('email.bounced', id, { bounce: { type: 'Transient', subType: 'MailboxFull', message: 'full' } }), expect: { bounceClass: 'soft' } },
      { type: 'bounced', payload: (id) => resendEvent('email.bounced', id, { bounce: { type: 'Undetermined', subType: 'Undetermined', message: '?' } }), expect: { bounceClass: 'undetermined' } },
      { type: 'suppressed', payload: (id) => resendEvent('email.bounced', id, LIST_BOUNCE), expect: { suppressedFor: 'hard_bounce', countsAsBounce: true } },
      { type: 'suppressed', payload: (id) => resendEvent('email.suppressed', id, { suppressed: { message: 'Resend has suppressed sending to this address because it is on the account-level suppression list.', type: 'OnAccountSuppressionList' } }) },
      { type: 'complained', payload: (id) => resendEvent('email.complained', id) },
      { type: 'failed', payload: (id) => resendEvent('email.failed', id, { failed: { reason: 'reached_daily_quota' } }), expect: { diagnostic: 'reached_daily_quota' } },
      { type: 'delivered', payload: () => resendEvent('email.delivered', null), expect: { reference: null } },
      ...['email.scheduled', 'email.opened', 'email.clicked', 'email.received', 'suppression.added', 'domain.updated'].map((type) => ({ type: 'informational' as const, payload: (id: string) => resendEvent(type, id) })),
    ],
    webhook: { secret: SECRET, sign: (payloads, { at, secret }) => { const body = JSON.stringify(payloads[0]); return { headers: signPost(secret, 'msg_1', body, at.getTime()), body: Buffer.from(body), query: {} }; } },
  };
});

describe('sending through Resend', () => {
  let fake: FakeResend;
  beforeEach(async () => void (fake = await start()));
  const sendOne = async (client = connect(fake), idempotencyKey: string | null = 'ebt_1') => (await client.send([contractMessage(1)], { idempotencyKey, signal: signal() })).outcomes[0]!;

  it('writes one recipient, our reference and our headers, and nothing Resend would add to (EM-213, EM-214, EM-290)', async () => {
    await connect(fake).send([contractMessage(1), contractMessage(2)], { idempotencyKey: 'ebt_1', signal: signal() });
    const [request] = fake.requests;
    expect(request).toMatchObject({ method: 'POST', path: '/emails/batch', key: 'ebt_1', auth: `Bearer ${FULL_KEY}` });
    expect(request!.headers['user-agent']).toBe('Inlet');
    expect((request!.body as unknown[])[0]).toEqual({
      from: '=?UTF-8?B?Wm/DqSAiUXVheSIsIEx0ZCA8eEBldmlsLmV4YW1wbGU+?= <hello@mail.example.com>', to: ['"Ada" <ada1@example.org>'], reply_to: ['support@example.com'], subject: 'Votre reçu ✓', html: '<p>Reçu</p>', text: 'Reçu',
      headers: { 'List-Unsubscribe': '<https://mail.example.com/e/u/abc>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }, tags: [{ name: 'inlet_message', value: 'msg_contract_1' }],
    });
  });

  it('sends an attachment alone, with its type and its bytes (EM-291)', async () => {
    await connect(fake).send([contractMessage(1, { attachments: [{ filename: 'reçu.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') }] })], { idempotencyKey: 'ebt_1', signal: signal() });
    expect(fake.requests[0]).toMatchObject({ path: '/emails', body: { attachments: [{ filename: 'reçu.pdf', content_type: 'application/pdf', content: 'JVBERg==' }] } });
  });

  it('leaves in doubt what a first call under the key still does, and then answers what it answered (EM-292)', async () => {
    fake.slow = 300;
    const client = connect(fake);
    const first = sendOne(client);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Not `retry`, after which the messages would leave under a new key as well.
    expect(await sendOne(client)).toEqual({ outcome: 'unknown', diagnostic: expect.stringContaining('another request in progress') });
    expect(await sendOne(client, 'ebt_2')).toMatchObject({ outcome: 'accepted' });
    expect(await sendOne(client)).toEqual(await first);
    expect(fake.sent).toHaveLength(2);
  });

  it('reads a 429 by its kind (EM-295)', async () => {
    const midnight = new Date(new Date().setUTCHours(24, 0, 0, 0));
    fake.instead = () => failure(429, 'rate_limit_exceeded', 'Too many requests.', { 'retry-after': '3' });
    expect(await sendOne()).toMatchObject({ outcome: 'retry', afterMs: 3_000 });
    fake.instead = () => failure(429, 'daily_quota_exceeded', 'You have exceeded your daily email sending quota.');
    expect(await sendOne()).toEqual({ outcome: 'pause', scope: 'connection', code: 'daily_quota_used', diagnostic: 'You have exceeded your daily email sending quota.', until: midnight });
    fake.instead = () => failure(429, 'monthly_quota_exceeded', 'You have exceeded your monthly email sending quota.');
    expect(await sendOne()).toMatchObject({ outcome: 'pause', scope: 'connection', code: 'monthly_quota_used', until: midnight });
  });

  it('waits for midnight by the clock of Resend, and says when one message has to go first (EM-295)', async () => {
    const at = (name: string, date: string) => {
      fake.instead = () => failure(429, name, 'Used up.', { date });
      return sendOne();
    };
    // Our clock is ahead or behind: the day that is used up is the one Resend is in.
    expect(await at('daily_quota_exceeded', 'Thu, 24 Dec 2026 23:59:58 GMT')).toEqual({ outcome: 'pause', scope: 'connection', code: 'daily_quota_used', diagnostic: 'Used up.', until: new Date('2026-12-25T00:00:00Z') });
    expect(await at('monthly_quota_exceeded', 'Thu, 31 Dec 2026 00:00:01 GMT')).toMatchObject({ until: new Date('2027-01-01T00:00:00Z'), tryOne: true });
  });

  it('believes no refusal that is not Resend’s: the page of a proxy fails nothing, and leaves a batch in doubt', async () => {
    for (const status of [400, 401, 403, 404, 407, 413, 421, 451, 502]) {
      fake.instead = () => proxyPage(status);
      const { outcomes } = await connect(fake).send([contractMessage(1), contractMessage(2)], { idempotencyKey: 'ebt_1', signal: signal() });
      expect(outcomes, String(status)).toEqual(Array(2).fill({ outcome: 'unknown', diagnostic: `Something answered ${status} in place of Resend.` }));
    }
    // It asks to slow down, whoever says it, and took nothing.
    fake.instead = () => proxyPage(429);
    expect(await sendOne()).toMatchObject({ outcome: 'retry' });
    fake.instead = () => ({ status: 200, html: '<html>Sign in to the network</html>' });
    expect(await sendOne()).toMatchObject({ outcome: 'unknown' });
  });

  it('reads a 401 and a 403 by what they name (EM-295)', async () => {
    const said = async (status: number, name: string, message: string) => {
      fake.instead = () => failure(status, name, message);
      const outcome = await sendOne();
      return outcome.outcome === 'pause' ? outcome.scope : outcome.outcome;
    };
    expect(await said(401, 'missing_api_key', 'Missing API Key')).toBe('connection');
    expect(await said(403, 'suspended_api_key', 'This API key is suspended')).toBe('connection');
    expect(await said(403, 'restricted_api_key', 'API key is not active')).toBe('connection');
    expect(await said(403, 'validation_error', 'This API key is not authorized to send emails from mail.example.com')).toBe('domain');
    expect(await said(403, 'validation_error', 'You can only send testing emails to your own email address (youremail@domain.com). To send emails to other recipients, please verify a domain at resend.com/domains, and change the `from` address to an email using this domain.')).toBe('domain');
    // The API changed, or an object of ours is not at fault: nothing fails for it.
    expect(await said(404, 'not_found', 'The requested endpoint does not exist.')).toBe('retry');
    expect(await said(503, 'service_unavailable', 'API is temporarily unavailable')).toBe('unknown');
  });

  it('answers what the plan has used, and that the month’s is used up (EM-295)', async () => {
    fake.usage = { 'x-resend-daily-quota': '42', 'x-resend-monthly-quota': '2999' };
    const client = connect(fake, { settings: { dailyLimit: 100, monthlyLimit: 3_000 } });
    const answer = await client.send([contractMessage(1)], { idempotencyKey: null, signal: signal() });
    expect(answer.usage).toEqual({ messages: 42 });
    expect(answer.exhausted).toBeUndefined();
    fake.usage['x-resend-monthly-quota'] = '3000';
    expect(await client.send([contractMessage(1)], { idempotencyKey: null, signal: signal() })).toMatchObject({ outcomes: [{ outcome: 'accepted' }], exhausted: { code: 'monthly_quota_used', message: expect.stringContaining('3,000 messages a month') } });
    fake.usage = {};
    expect(await client.send([contractMessage(1)], { idempotencyKey: null, signal: signal() })).toEqual({ outcomes: [{ outcome: 'accepted', providerMessageId: expect.any(String) }] });
  });

  it('follows no redirect, and sends the credential nowhere else (EM-207)', async () => {
    const other = await start();
    fake.instead = () => ({ status: 307, headers: { location: `${other.origin}/emails` } });
    expect(await sendOne()).toMatchObject({ outcome: 'unknown' });
    expect(other.requests).toEqual([]);
    expect((await connect(fake).checkConnection(signal())).state).not.toBe('ready');
  });

  it('tells a failure before the request was written from one after it (EM-211)', async () => {
    // Out of time before anything was written, from the first call of the process on.
    expect((await connect(fake).send([contractMessage(1)], { idempotencyKey: 'ebt_8', signal: AbortSignal.abort() })).outcomes[0]).toMatchObject({ outcome: 'retry', unreachable: true });
    expect((await sendOne()).outcome).toBe('accepted');
    // Reached and silent, after the request was written.
    const mute = createServer(() => undefined).listen(0, '127.0.0.1');
    await new Promise((resolve) => mute.once('listening', resolve));
    const { port } = mute.address() as AddressInfo;
    try {
      const over = (origin: string) => connect({ origin }).send([contractMessage(1)], { idempotencyKey: 'ebt_9', signal: AbortSignal.timeout(300) });
      expect((await over(`http://127.0.0.1:${port}`)).outcomes[0]).toMatchObject({ outcome: 'unknown' });
      expect((await over('https://nothing.invalid')).outcomes[0]).toMatchObject({ outcome: 'retry', unreachable: true });
      // The connection is there, and the TLS handshake never ends.
      expect((await over(`https://127.0.0.1:${port}`)).outcomes[0]).toMatchObject({ outcome: 'retry', unreachable: true });
    } finally {
      mute.close();
    }
    // Two calls at once, under one key too: each knows of itself alone.
    fake.instead = () => 'hang';
    const client = connect(fake);
    const short = (idempotencyKey: string) => client.send([contractMessage(1)], { idempotencyKey, signal: AbortSignal.timeout(300) });
    for (const { outcomes } of await Promise.all(['ebt_a', 'ebt_a', 'ebt_b'].map(short))) expect(outcomes[0]).toMatchObject({ outcome: 'unknown' });
    // Taken, and cut before the answer, on a connection that is used again.
    fake.instead = null;
    fake.loseAnswer = true;
    expect(await sendOne(connect(fake), 'ebt_10')).toMatchObject({ outcome: 'unknown' });
    expect(fake.sent).toHaveLength(2);
  });

  it('trusts no answer that lacks an ID for each message', async () => {
    fake.instead = () => ({ status: 200, body: { data: [{ id: 'one' }] } });
    const { outcomes } = await connect(fake).send([contractMessage(1), contractMessage(2)], { idempotencyKey: 'ebt_1', signal: signal() });
    expect(outcomes.map(({ outcome }) => outcome)).toEqual(['unknown', 'unknown']);
  });
});

describe('the proof of an event (EM-231, EM-293)', () => {
  const client = connect({ origin: 'http://127.0.0.1:59999' });
  const post = (headers: Record<string, string>, body: string, now: Date): EventRequest => ({ headers, body: Buffer.from(body), query: {}, now });

  it('accepts the example published by Svix, and one of several signatures', () => {
    // docs.svix.com/receiving/verifying-payloads/how-manual, "Example signatures".
    const at = new Date(1_731_705_121_000);
    const headers = { 'svix-id': 'msg_loFOjxBNrRLzqYUf', 'svix-timestamp': '1731705121', 'svix-signature': 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=' };
    const body = '{"event_type":"ping","data":{"success":true}}';
    expect(client.readEvents(post(headers, body, at))).toMatchObject([{ eventId: 'msg_loFOjxBNrRLzqYUf' }]);
    const several = { ...headers, 'svix-signature': `v1,bm9ldHUjKzFob2VudXRob2VodWUzMjRvdWVvdW9ldQo= v2,MzJsNDk4MzI0K2VvdSMjMTEjQEBAQDEyMzMzMzEyMwo= ${headers['svix-signature']}` };
    expect(client.readEvents(post(several, body, at))).toHaveLength(1);
    expect(client.readEvents(post({ ...headers, 'svix-signature': headers['svix-signature'].replace('v1,', 'v2,') }, body, at))).toBeNull();
    // The ID is signed with the rest, so a repeat cannot pass for another event.
    expect(client.readEvents(post({ ...headers, 'svix-id': 'msg_other' }, body, at))).toBeNull();
  });

  it('believes no header twice over, no secret that is none, and no time that is none', () => {
    const body = JSON.stringify(resendEvent('email.sent', 'msg_1'));
    const headers = signPost(SECRET, 'msg_1', body);
    const read = (change: Record<string, string | string[]>, using = client) => using.readEvents({ headers: { ...headers, ...change }, body: Buffer.from(body), query: {}, now: new Date() });
    expect(read({})).toHaveLength(1);
    // As Node joins a header that came twice.
    expect(read({ 'svix-signature': `v1,AAAA, ${headers['svix-signature']}` })).toHaveLength(1);
    for (const change of [{ 'svix-id': 'msg_1, msg_1' }, { 'svix-id': ['msg_1', 'msg_1'] }, { 'svix-id': '' }, { 'svix-timestamp': `${headers['svix-timestamp']}.0` }, { 'svix-timestamp': `-${headers['svix-timestamp']}` }, { 'svix-timestamp': '' }, { 'svix-signature': '' }, { 'svix-signature': 'v1,' }, { 'svix-signature': headers['svix-signature']!.slice(3) }] as Record<string, string | string[]>[]) expect(read(change), JSON.stringify(change)).toBeNull();
    // A secret of which nothing can be read is not an empty key that anybody could sign with.
    const empty = signPost('whsec_', 'msg_1', body);
    for (const signingSecret of ['whsec_', '', 'whsec_!!!!']) expect(read(empty, connect({ origin: 'http://127.0.0.1:59999' }, { signingSecret })), signingSecret).toBeNull();
  });

  it('has a window of five minutes, on both sides', () => {
    const body = JSON.stringify(resendEvent('email.sent', 'msg_1'));
    const at = 1_731_705_121_000;
    const read = (seconds: number) => client.readEvents(post(signPost(SECRET, 'msg_1', body, at), body, new Date(at + seconds * 1_000)));
    expect([-301, -299, 299, 301].map((seconds) => read(seconds) !== null)).toEqual([false, true, true, false]);
  });

  it('keeps neither the subject nor the headers, which Resend repeats and which hold the unsubscribe link (EM-078, EM-092)', () => {
    const body = JSON.stringify(resendEvent('email.bounced', 'msg_1', { ...HARD_BOUNCE, headers: [{ name: 'List-Unsubscribe', value: '<https://inlet.example.com/e/u/secret>' }] }));
    const [event] = client.readEvents(post(signPost(SECRET, 'msg_1', body), body, new Date()))!;
    expect(JSON.stringify(event)).not.toMatch(/secret|Sending this example|onboarding/);
    expect(client.interpretEvent(event!.payload)).toMatchObject({ type: 'bounced', bounceClass: 'hard', reference: 'msg_1', recipient: 'delivered@resend.dev', occurredAt: new Date('2026-11-22T23:41:12.126Z') });
  });
});

describe('the messages of other applications of the account', () => {
  const client = connect({ origin: 'http://127.0.0.1:59999' });
  const stored = (payload: object) => {
    const body = JSON.stringify(payload);
    return client.readEvents({ headers: signPost(SECRET, 'msg_1', body), body: Buffer.from(body), query: {}, now: new Date() })![0]!.payload;
  };

  it('nothing kept of an event says to whom, unless it carries our reference', () => {
    const theirs = resendEvent('email.bounced', null, { to: ['Cy <cy@client.example>'], tags: { customer: 'cy-4711' }, bounce: { ...HARD_BOUNCE.bounce, message: 'cy@client.example does not exist', diagnosticCode: ['smtp; 550 5.1.1 <cy@client.example> unknown'] } });
    expect(JSON.stringify(stored(theirs))).not.toMatch(/cy|client\.example/i);
    // Its ID still finds a message of ours whose tag was lost.
    expect(client.interpretEvent(stored(theirs))).toMatchObject({ type: 'bounced', bounceClass: 'hard', reference: null, recipient: null, providerMessageId: '56761188-7520-42d8-8898-ff6fc54ce618' });
    expect(client.interpretEvent(stored(resendEvent('email.bounced', null, LIST_BOUNCE)))).toMatchObject({ type: 'suppressed', suppressedFor: 'hard_bounce' });
    for (const payload of [{ type: 'contact.created', created_at: 'x', data: { email: 'cy@client.example', first_name: 'Cy' } }, resendEvent('email.received', null, { to: ['cy@client.example'] })]) expect(JSON.stringify(stored(payload))).not.toMatch(/cy|client\.example/i);
  });

  it('of ours, the Message-ID is kept, and of others it is not (SU-056)', () => {
    const header = '<111-222-333@email.example.com>';
    expect(client.interpretEvent(stored(resendEvent('email.delivered', 'msg_1', { message_id: header })))).toMatchObject({ messageIdHeader: header });
    expect(JSON.stringify(stored(resendEvent('email.delivered', null, { message_id: header })))).not.toContain('111-222');
    for (const message_id of [undefined, 7, 'none', '<two words@x>', `<${'a'.repeat(1_000)}@x>`]) expect(client.interpretEvent(stored(resendEvent('email.delivered', 'msg_1', { message_id })))).not.toHaveProperty('messageIdHeader');
  });

  it('of ours, the tags of others are not kept either', () => {
    expect(stored(resendEvent('email.delivered', 'msg_1'))).toEqual({ type: 'email.delivered', created_at: '2026-11-22T23:41:12.126Z', data: { email_id: '56761188-7520-42d8-8898-ff6fc54ce618', message_id: '<111-222-333@email.example.com>', to: ['delivered@resend.dev'], tags: { inlet_message: 'msg_1' } } });
  });
});

describe('the check of a Resend account (EM-203, EM-290, EM-294)', () => {
  let fake: FakeResend;
  beforeEach(async () => void (fake = await start()));
  const check = async (more: Partial<ProviderAccount> = {}, domains?: string[]) => connect(fake, more).checkConnection(signal(), domains);
  const codes = (result: Awaited<ReturnType<typeof check>>) => result.reasons.map(({ code }) => code);

  it('is ready with a full key, a verified domain without tracking and a webhook that posts all', async () => {
    expect(await check({ settings: { dailyLimit: 100 } })).toMatchObject({ state: 'ready', reasons: [], capabilities: { tracking: { state: 'off' }, events: { arrive: 'webhook', proof: 'signature' }, daily: { messages: 100, window: 'utc_day' }, rate: { calls: 10 } } });
    expect(fake.requests.every(({ method }) => method === 'GET')).toBe(true);
  });

  it('knows two keys of one team by its oldest domain, whatever is added later', async () => {
    const team = async () => { const result = await check(); return 'capabilities' in result ? result.capabilities.account : null; };
    const { id } = fake.domains[0]!;
    fake.domains.unshift(domainOf('new.example', { created_at: '2026-12-01 08:00:00+00' }));
    expect(await team()).toBe(id);
  });

  it('works with a key that may only send, and says what it cannot do', async () => {
    const result = await check({ credential: { apiKey: SENDING_KEY } });
    expect(result).toMatchObject({ state: 'limited', capabilities: { tracking: { state: 'unverified' }, events: { proof: 'signature' } } });
    expect(codes(result)).toEqual(['sending_only']);
    expect(await check({ credential: { apiKey: SENDING_KEY }, settings: { trackingOff: true }, signingSecret: null })).toMatchObject({ capabilities: { tracking: { state: 'off' }, events: { proof: null } } });
  });

  it('believes what it reads of the tracking rather than what was confirmed, on the domains Inlet has there', async () => {
    fake.domains.push(domainOf('shop.example', { click_tracking: true }));
    expect(await check({ settings: { trackingOff: true } }, ['shop.example'])).toMatchObject({ state: 'limited', capabilities: { tracking: { state: 'on', offFor: [] } } });
    expect(await check({}, ['mail.example.com'])).toMatchObject({ state: 'ready', capabilities: { tracking: { state: 'off' } } });
    // Only those of Inlet that were read are cleared: neither one that is tracked, nor one Resend does not list.
    fake.domains.push(domainOf('MÜNCHEN.example'));
    expect(await check({}, ['mail.example.com', 'xn--mnchen-3ya.example', 'unknown.example'])).toMatchObject({ capabilities: { tracking: { state: 'off', offFor: ['mail.example.com', 'xn--mnchen-3ya.example'] } } });
    // Before Inlet has any, nobody is told to turn off the tracking of another application, and none is cleared.
    expect(await check()).toMatchObject({ state: 'ready', capabilities: { tracking: { state: 'off', offFor: [] } } });
    const on = await check({}, ['mail.example.com', 'shop.example']);
    expect(on).toMatchObject({ capabilities: { tracking: { offFor: ['mail.example.com'] } } });
    expect(on).toMatchObject({ capabilities: { tracking: { state: 'on' } } });
    expect(on.reasons[0]!.message).toContain('shop.example');
  });

  it('says when no event would arrive', async () => {
    // Inlet's own, and the deployment has moved since.
    fake.webhooks = [hook({ endpoint: 'https://old.example.com/v1/email-provider-events/ecn_1' })];
    expect(codes(await check({ settings: { webhookId: 'wh_1' } }))).toEqual(['webhook_address']);
    for (const [webhooks, signingSecret, code] of [[[], SECRET, 'webhook_missing'], [[hook({ status: 'disabled' })], SECRET, 'webhook_disabled'], [[hook({ events: ['email.sent'] })], SECRET, 'webhook_events_missing'], [[hook()], null, 'signing_secret_missing'], [[hook({ signing_secret: 'whsec_replaced0123456789' })], SECRET, 'signing_secret_wrong']] as const) {
      fake.webhooks = [...webhooks];
      const result = await check({ signingSecret });
      expect(codes(result)).toEqual([code]);
      expect(result).toMatchObject({ state: 'limited', capabilities: { events: { proof: null } } });
    }
  });

  it('says when the account can write to nobody else', async () => {
    fake.domains = [domainOf('mail.example.com', { status: 'pending', records: recordsOf('mail.example.com', 'pending') })];
    expect(codes(await check())).toEqual(['no_verified_domain']);
  });

  it('asks for the page of a domain before it says that none is verified: the list has no records (EM-203, EM-297)', async () => {
    const lost = (name: string, status: string) => domainOf(name, { status, records: [...recordsOf(name, 'verified'), receivingRecord(name, status)] });
    for (const status of ['pending', 'temporary_failure', 'failed']) {
      fake.domains = [lost('mail.example.com', status)];
      expect(await check(), status).toMatchObject({ state: 'ready', reasons: [] });
    }
    // Those of Inlet first, and no more than a few: each is a question. One that is gone meanwhile is no fault of the key.
    fake.domains = [...Array.from({ length: 8 }, (_, at) => domainOf(`old${at}.example.com`, { status: 'failed', records: recordsOf(`old${at}.example.com`, 'failed') })), lost('mail.example.com', 'pending')];
    fake.requests.length = 0;
    expect(await check({}, ['mail.example.com'])).toMatchObject({ state: 'ready', reasons: [] });
    expect(fake.requests.filter(({ path }) => /^\/domains\/./.test(path))).toHaveLength(1);
    fake.requests.length = 0;
    expect(codes(await check())).toEqual(['no_verified_domain']);
    expect(fake.requests.filter(({ path }) => /^\/domains\/./.test(path))).toHaveLength(5);
    fake.instead = ({ path }) => (/^\/domains\/./.test(path) ? failure(404, 'not_found', 'Domain not found') : null);
    expect(codes(await check())).toEqual(['no_verified_domain']);
  });

  it('tells a refused key, a suspended one and no answer apart', async () => {
    expect(await check({ credential: { apiKey: 're_wrong' } })).toMatchObject({ state: 'failing', reasons: [{ code: 'credential_refused' }] });
    fake.instead = () => failure(403, 'suspended_api_key', 'This API key is suspended');
    expect((await check()).state).toBe('paused');
    for (const reply of [failure(500, 'application_error', 'An unexpected error occurred.'), failure(429, 'rate_limit_exceeded', 'Too many requests.'), proxyPage(403), proxyPage(404)]) {
      fake.instead = () => reply;
      expect((await check()).state).toBe('unanswered');
    }
    expect((await connect({ origin: 'http://127.0.0.1:59999' }).checkConnection(signal())).state).toBe('unanswered');
  });
});

describe('the webhook Inlet creates (EM-293)', () => {
  let fake: FakeResend;
  const foreign = { id: 'wh_other', status: 'enabled', endpoint: 'https://shop.example/hook', events: ['email.sent'], signing_secret: SECRET };
  beforeEach(async () => {
    fake = await start();
    fake.webhooks = [{ ...foreign }];
  });

  it('creates one, remembers its ID, and changes that one alone', async () => {
    expect(connect(fake).setUpEvents!.preview()).toEqual({ resources: [{ kind: 'webhook', name: ADDRESS }], template: null });
    const made = await connect(fake, { signingSecret: null }).setUpEvents!.run(signal());
    const ours = fake.webhooks[1]!;
    expect(made).toEqual({ settings: { webhookId: ours.id }, signingSecret: ours.signing_secret, resources: [{ kind: 'webhook', name: ADDRESS }] });
    expect(ours).toMatchObject({ endpoint: ADDRESS, events: RESEND_EVENTS });

    // Turned off after an outage, and the deployment has moved: the same one is put right.
    Object.assign(ours, { status: 'disabled', events: [] });
    const moved = 'https://new.example.com/v1/email-provider-events/ecn_1';
    const again = await connect(fake, { settings: made.settings, eventAddress: moved }).setUpEvents!.run(signal());
    expect(again).toMatchObject({ settings: made.settings, signingSecret: ours.signing_secret });
    expect(ours).toMatchObject({ endpoint: moved, status: 'enabled', events: RESEND_EVENTS });
    expect(fake.webhooks).toHaveLength(2);
    expect(fake.webhooks[0]).toEqual(foreign);
    expect(fake.requests.filter(({ method, path }) => method !== 'GET' && path.includes('wh_other'))).toEqual([]);
  });

  it('uses one a person made for this address without touching it, and refuses to repair it', async () => {
    fake.webhooks.push(hook());
    expect(await connect(fake).setUpEvents!.run(signal())).toEqual({ settings: {}, signingSecret: SECRET, resources: [] });
    fake.webhooks[1]!.status = 'disabled';
    await expect(connect(fake).setUpEvents!.run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('did not create') });
    expect(fake.requests.every(({ method }) => method === 'GET')).toBe(true);
  });

  it('says why it cannot: a key that may only send, an address that is not public', async () => {
    await expect(connect(fake, { credential: { apiKey: SENDING_KEY } }).setUpEvents!.run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('may only send') });
    await expect(connect(fake, { eventAddress: 'http://localhost:3000/x' }).setUpEvents!.run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal' });
    // No answer is said as such, and is no fault of Inlet's.
    await expect(connect({ origin: 'http://127.0.0.1:59999' }).setUpEvents!.run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: 'Resend could not be reached (ECONNREFUSED). Nothing was sent to it.' });
  });
});

describe('events missed during an outage (EM-235)', () => {
  let fake: FakeResend;
  const since = new Date('2026-11-22T10:00:00Z');
  beforeEach(async () => void (fake = await start()));
  const missed = async (more: Partial<ProviderAccount> = {}) => {
    const client = connect(fake, more);
    const events = [];
    for await (const page of client.missedEvents!(since, AbortSignal.timeout(20_000))) events.push(...page);
    return events.map(({ eventId, payload }) => ({ eventId, ...client.interpretEvent(payload) }));
  };

  it('reads those the webhook could not post, with the ID they are posted with', async () => {
    const event = (id: string, type: string, status: string, at = '2026-11-22T23:41:12.126Z') => ({ id, type, status, created_at: at, payload: resendEvent(type, 'msg_1', type === 'email.bounced' ? HARD_BOUNCE : {}) });
    fake.events = [event('msg_a', 'email.bounced', 'failed'), event('msg_b', 'email.sent', 'success'), event('msg_c', 'email.opened', 'failed'), event('msg_d', 'email.sent', 'attempting'), event('msg_e', 'email.sent', 'failed', '2026-11-22T09:00:00Z')];
    // Busy once: it waits, and does not begin again.
    let busy = true;
    fake.instead = ({ path }) => (busy && path.endsWith('/events/msg_d') ? ((busy = false), failure(429, 'rate_limit_exceeded', 'Too many requests.')) : null);
    expect(await missed()).toMatchObject([{ eventId: 'msg_a', type: 'bounced', bounceClass: 'hard', reference: 'msg_1' }, { eventId: 'msg_d', type: 'accepted' }]);
  });

  it('reads the last event of recent messages when the webhook is off or gone', async () => {
    const email = (id: string, last: string, at: string, more: object = {}) => ({ id, last_event: last, created_at: at, to: ['ada@example.com'], subject: 'x', ...more });
    fake.emails = [email('e1', 'clicked', '2026-11-22 23:00:00.1+00'), email('e2', 'bounced', '2026-11-22 09:00:00.1+00', HARD_BOUNCE), email('e3', 'queued', '2026-11-22 08:00:00+00'), email('e4', 'delivered', '2026-11-20 08:00:00+00')];
    fake.webhooks = [hook({ status: 'disabled' })];
    expect(await missed()).toMatchObject([{ eventId: 'e1 email.delivered', type: 'delivered', providerMessageId: 'e1' }, { eventId: 'e2 email.bounced', type: 'bounced', bounceClass: 'hard' }]);
    fake.webhooks = [];
    expect(await missed()).toHaveLength(2);
  });

  it('reads a long list slowly, and waits out a refusal in the middle of it: the rate is of every application', async () => {
    const event = (n: number) => ({ id: `msg_${n}`, type: 'email.sent', status: 'success', created_at: '2026-11-22T23:41:12.126Z' });
    fake.events = Array.from({ length: 250 }, (_, n) => event(n));
    let refusals = 1;
    const at: number[] = [];
    fake.instead = ({ path }) => {
      if (!path.includes('/events?')) return null;
      at.push(Date.now());
      return path.includes('after=') && refusals-- > 0 ? failure(429, 'rate_limit_exceeded', 'Too many requests.') : null;
    };
    expect(await missed()).toEqual([]);
    // Three pages, one of them asked for twice, and none begun again.
    expect(at).toHaveLength(4);
    for (const [n, time] of at.entries()) if (n > 0) expect(time - at[n - 1]!).toBeGreaterThan(450);
  });

  it('reads nothing with a key that may only send', async () => {
    expect(await missed({ credential: { apiKey: SENDING_KEY } })).toEqual([]);
  });
});

describe('the domains of a Resend account (EM-240, EM-241, EM-244)', () => {
  let fake: FakeResend;
  beforeEach(async () => void (fake = await start()));

  it('creates one without tracking in the region chosen, and gives its records whole', async () => {
    const made = await connect(fake, { settings: { region: 'eu-west-1' } }).domains!.create('news.example.com', signal());
    expect(fake.requests.at(-1)).toMatchObject({ method: 'POST', path: '/domains', body: { name: 'news.example.com', region: 'eu-west-1', open_tracking: false, click_tracking: false } });
    expect(made).toMatchObject({ name: 'news.example.com', state: 'pending', tracking: 'off', providerId: expect.any(String) });
    expect(made.records).toEqual([
      { type: 'TXT', name: 'resend._domainkey.news.example.com', value: 'p=MIGfMA0G', purpose: 'DKIM', verified: null },
      { type: 'MX', name: 'send.news.example.com', value: 'feedback-smtp.us-east-1.amazonses.com', priority: 10, purpose: 'SPF', role: 'return_path', verified: null },
      { type: 'TXT', name: 'send.news.example.com', value: 'v=spf1 include:amazonses.com ~all', purpose: 'SPF', role: 'return_path', verified: null },
    ]);
    await expect(connect(fake).domains!.create('news.example.com', signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('registered already') });
  });

  it('puts every status in the four states', async () => {
    const cname = (status: string) => ({ record: 'SPF', name: 'mail', type: 'CNAME', status, value: 'send.forge.rmta.net' });
    const tracking = { record: 'Tracking', name: 'links.example.com', type: 'CNAME', status: 'failed', value: 'links1.resend-dns.com' };
    const cases: [string, object, string][] = [
      ...([['not_started', 'pending'], ['pending', 'pending'], ['verified', 'verified'], ['failed', 'failed'], ['temporary_failure', 'failed']] as const).map(([status, state]): [string, object, string] => [status, { records: recordsOf('a.com', status) }, state]),
      // A record that is lost, or looked for, and is not of sending: here that of receiving. Mail goes on leaving.
      ...['temporary_failure', 'failed', 'pending'].map((status): [string, object, string] => [status, { records: [...recordsOf('a.com', 'verified'), receivingRecord('a.com', status)] }, 'verified']),
      ['temporary_failure', { records: [...recordsOf('a.com', 'verified').slice(0, 2), recordsOf('a.com', 'temporary_failure')[2], receivingRecord('a.com', 'verified')] }, 'failed'],
      // Nothing to decide by.
      ['temporary_failure', { records: [receivingRecord('a.com', 'verified')] }, 'failed'], ['temporary_failure', { records: undefined }, 'failed'],
      ['partially_verified', { records: [...recordsOf('a.com', 'verified').slice(1), { ...recordsOf('a.com', 'pending')[0] }] }, 'partial'],
      // As the account this was tried on: mail leaves, and only the record for tracking is missing.
      ['partially_failed', { records: [...recordsOf('a.com', 'verified'), tracking] }, 'verified'],
      ['verified', { capabilities: { sending: 'disabled', receiving: 'enabled' } }, 'failed'],
      // Domains since August 2026 have two CNAME records in place of the MX and the TXT, and send with one. On the way to Resend's new servers, a domain sends through its old records.
      ['partially_verified', { records: [recordsOf('a.com', 'verified')[0], cname('verified'), cname('pending')] }, 'verified'],
      ['partially_verified', { records: [recordsOf('a.com', 'verified')[0], cname('pending'), cname('pending')] }, 'partial'],
      ['partially_verified', { records: [...recordsOf('a.com', 'verified'), cname('pending')] }, 'verified'],
      ['partially_verified', { records: [recordsOf('a.com', 'pending')[0], cname('verified'), cname('verified')] }, 'partial'],
    ];
    for (const [status, more, state] of cases) {
      fake.domains = [domainOf('a.com', { status, ...more })];
      const found = await connect(fake).domains!.read({ name: 'a.com', providerId: null }, signal());
      expect(found!.state, status).toBe(state);
      expect(found!.reason === null, status).toBe(state === 'verified' || state === 'pending');
    }
  });

  it('lists what the account has, a page at a time, and asks for a check', async () => {
    fake.domains = Array.from({ length: 130 }, (_, n) => domainOf(`d${n}.example`, { open_tracking: n === 0 }));
    const { domains } = connect(fake);
    const all = await domains!.list(signal());
    expect(all).toHaveLength(130);
    expect(all[0]).toMatchObject({ tracking: 'on', state: 'verified' });
    // One that sends goes on while Resend looks again, since its records stay verified.
    expect(await domains!.verify({ name: 'd3.example', providerId: null }, signal())).toMatchObject({ state: 'verified' });
    fake.domains.push(domainOf('new.example', { status: 'not_started', records: recordsOf('new.example', 'pending') }));
    expect(await domains!.verify({ name: 'new.example', providerId: null }, signal())).toMatchObject({ state: 'pending' });
    expect(await domains!.read({ name: 'gone.example', providerId: 'nothing' }, signal())).toBeNull();
    expect(await domains!.read({ name: 'gone.example', providerId: null }, signal())).toBeNull();
    await expect(connect(fake, { credential: { apiKey: SENDING_KEY } }).domains!.list(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('may only send') });
    // Resend's own sender writes to the owner of the account alone, so a message it takes proves no domain of theirs (EM-204, EM-244).
    const limited = connect(fake, { credential: { apiKey: SENDING_KEY } }).domains!;
    for (const ask of [limited.read, limited.verify]) await expect(ask({ name: 'resend.dev', providerId: null }, signal())).rejects.toMatchObject({ name: 'ProviderRefusal', permission: false });
    await expect(limited.read({ name: 'mail.example.com', providerId: null }, signal())).rejects.toMatchObject({ permission: true });
  });
});

describe('the suppression list of a Resend account (EM-236)', () => {
  it('reads every page with the reason and the time, and removes one address', async () => {
    const fake = await start();
    fake.suppressions = Array.from({ length: 101 }, (_, n) => ({ id: `s${n}`, email: `p${n}+x@example.com`, origin: ['bounce', 'complaint', 'manual'][n % 3], source_id: null, created_at: '2026-10-06 23:47:56.678+00' }));
    const { suppressions } = connect(fake);
    const pages = [];
    for await (const page of suppressions!.list(signal())) pages.push(page);
    expect(pages.map(({ length }) => length)).toEqual([100, 1]);
    expect(pages[0]!.slice(0, 3)).toEqual(['hard_bounce', 'complaint', 'manual'].map((reason, n) => ({ address: `p${n}+x@example.com`, reason, enteredAt: new Date('2026-10-06T23:47:56.678Z') })));
    // The newest come first, so it stops at a page that ends before.
    let read = 0;
    for await (const page of suppressions!.list(signal(), new Date('2026-11-01T00:00:00Z'))) read += page.length;
    expect(read).toBe(100);
    await suppressions!.remove('p1+x@example.com', signal());
    // Gone already is what was wanted.
    await suppressions!.remove('p1+x@example.com', signal());
    expect(fake.suppressions).toHaveLength(100);
    // A proxy that knows nothing of the address does not say that it is gone.
    fake.instead = () => proxyPage(404);
    await expect(suppressions!.remove('p2+x@example.com', signal())).rejects.toMatchObject({ name: 'ProviderRefusal' });
  });
});
