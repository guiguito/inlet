import type { LookupFunction } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bulkObstacles } from '../../src/services/email/provider-clients.js';
import type { ProviderAccount, ProviderClient, ReceivedNotice, Verdicts } from '../../src/services/email/providers/contract.js';
import { createResendAdapter } from '../../src/services/email/providers/resend.js';
import { RESEND_EVENTS } from '../../src/services/email/providers/resend-events.js';
import { adapterContract } from '../setup/adapter-contract.js';
import { FakeDns } from '../setup/fake-dns.js';
import { domainOf, DOWNLOADS, failure, FakeResend, FULL_KEY, mailOf, proxyPage, receivedEvent, receivingRecord, resendEvent, resolvesTo, SENDING_KEY, signPost, throughFake } from '../setup/fake-resend.js';

/** Receiving through Resend (EM-297), against a local copy of its HTTP API. Nothing here leaves this machine. */

const SECRET = 'whsec_plJ3nmyCDGBKInavdOK15jsl';
const ADDRESS = 'https://inlet.example.com/v1/email-provider-events/ecn_1';
const DOMAIN = 'in.example.com';
const RECEIVING = { receivingDomains: [DOMAIN] };
const ALL = [...RESEND_EVENTS, 'email.received'];
const hook = (more: object = {}) => ({ id: 'wh_1', status: 'enabled', endpoint: ADDRESS, events: [...RESEND_EVENTS], signing_secret: SECRET, ...more });
const signal = () => AbortSignal.timeout(5_000);
const on = (name: string, more: object = {}) => domainOf(name, { capabilities: { sending: 'enabled', receiving: 'enabled' }, records: [receivingRecord(name, 'verified')], ...more });

const opened: FakeResend[] = [];
const start = async (): Promise<FakeResend> => {
  const fake = await new FakeResend().start();
  opened.push(fake);
  fake.domains = [domainOf('mail.example.com'), on(DOMAIN)];
  fake.webhooks = [hook({ events: ALL })];
  return fake;
};
afterEach(async () => void (await Promise.all(opened.splice(0).map((fake) => fake.stop()))));

const account = (more: Partial<ProviderAccount> = {}): ProviderAccount => ({ connectionId: 'ecn_1', settings: RECEIVING, credential: { apiKey: FULL_KEY }, signingSecret: SECRET, eventAddress: ADDRESS, ...more });
const adapterFor = (fake: FakeResend, lookup: LookupFunction = resolvesTo('93.184.216.34')) => createResendAdapter({ origin: fake.origin, lookup, agent: throughFake(fake) });
const connect = (fake: FakeResend, more: Partial<ProviderAccount> = {}, lookup?: LookupFunction): ProviderClient => adapterFor(fake, lookup).connect(account(more));
const posted = (payload: object, secret = SECRET) => {
  const body = JSON.stringify(payload);
  return { headers: signPost(secret, 'msg_1', body), body: Buffer.from(body), query: {} };
};
const read = (client: ProviderClient, payload: object, secret?: string) => client.readEvents({ ...posted(payload, secret), now: new Date() });
const noticeOf = (client: ProviderClient, more: Record<string, unknown> = {}): ReceivedNotice | undefined => read(client, receivedEvent(mailOf('em_1', more)))![0]!.notice;

adapterContract('resend, receiving', async () => {
  const fake = await start();
  return {
    adapter: adapterFor(fake),
    account: account(),
    situations: { accepted: () => undefined },
    callsSeen: () => fake.requests.splice(0).length,
    events: [{ type: 'delivered', payload: (id) => resendEvent('email.delivered', id) }],
    webhook: { secret: SECRET, sign: (payloads, { at, secret }) => { const body = JSON.stringify(payloads[0]); return { headers: signPost(secret, 'msg_1', body, at.getTime()), body: Buffer.from(body), query: {} }; } },
    receiving: {
      arrives: ({ original, recipients, verdicts: { spf, dkim, dmarc } }) => {
        const mail = mailOf('em_1', { original, to: recipients, authentication: { spf, dkim, dmarc } });
        fake.received.push(mail);
        return posted(receivedEvent(mail));
      },
      untold: { returnPath: true, verdicts: ['spam', 'virus'] },
      keeps: true,
      loses: () => void (fake.received = []),
      refuses: () => void (fake.instead = () => failure(401, 'restricted_api_key', 'This API key is restricted to only send emails')),
      fails: () => void (fake.instead = () => failure(500, 'application_error', 'An unexpected error occurred.')),
    },
  };
});

describe('what Resend tells of mail that arrived (EM-247, EM-297, SU-051)', () => {
  let fake: FakeResend;
  beforeEach(async () => void (fake = await start()));

  it('turns a signed email.received into a notice, and an unsigned one into a refusal', () => {
    const client = connect(fake);
    expect(noticeOf(client)).toEqual({ providerMessageId: 'em_1', recipients: ['help@in.example.com'], returnPath: null, from: 'ada@example.org', subject: 'The window', receivedAt: new Date('2026-11-22T23:41:11.894Z'), locator: { id: 'em_1' } });
    expect(read(client, receivedEvent(mailOf('em_1')), 'whsec_AAAAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
    expect(client.readEvents({ ...posted(receivedEvent(mailOf('em_1'))), headers: {}, now: new Date() })).toBeNull();
    // Nothing a database could refuse, no date that is none, and no ID that would lead elsewhere in the API.
    expect(noticeOf(client, { subject: 'a\u0000b', created_at: 'never' })).toMatchObject({ subject: 'ab', receivedAt: expect.any(Date) });
    for (const id of ['../domains', '', 7]) expect(read(client, receivedEvent(mailOf('em_1', { id })))![0]!.notice).toBeFalsy();
  });

  it('takes the recipients from received_for, to and cc, those on the receiving domain only', () => {
    const client = connect(fake);
    const to = (more: object) => noticeOf(client, { to: [], ...more })?.recipients;
    // Forwarded: the message names the public address, and Resend the one it came to.
    expect(to({ to: ['support@example.com'], received_for: ['help@in.example.com'] })).toEqual(['help@in.example.com']);
    expect(to({ to: ['Help <Help@IN.example.com>', 'cy@client.example'], cc: ['reply+abc@in.example.com'], received_for: ['Help@IN.example.com'] })).toEqual(['Help@IN.example.com', 'reply+abc@in.example.com']);
    expect(to({ to: ['a@sub.in.example.com', 'b@example.com', 'c@in.example.com.evil.example', 'in.example.com', 7, null] })).toBeUndefined();
  });

  it('keeps nothing of mail that is not for a receiving domain, nor on a connection without one, where it changes nothing', () => {
    const theirs = receivedEvent(mailOf('em_1', { to: ['cy@client.example'], from: 'eve@client.example' }));
    for (const [client, event] of [[connect(fake), theirs], [connect(fake, { settings: {} }), theirs], [connect(fake, { settings: {} }), receivedEvent(mailOf('em_1'))]] as const) {
      const [stored] = read(client, event)!;
      expect(stored!.notice).toBeFalsy();
      expect(JSON.stringify(stored)).not.toMatch(/client\.example|help@|ada@|window/);
      expect(client.interpretEvent(stored!.payload).type).toBe('informational');
    }
    // Told apart where there is a receiving domain, for the ledger to count.
    expect(read(connect(fake), theirs)![0]!.notice).toBeNull();
    expect(read(connect(fake, { settings: {} }), theirs)![0]).not.toHaveProperty('notice');
    expect(read(connect(fake), resendEvent('email.delivered', 'msg_1'))![0]).not.toHaveProperty('notice');
  });

  it('finds in the list what no event told of, whatever the order of the list', async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 10, 22, 12, n)).toISOString();
    fake.pageMost = 3;
    const wanted = Array.from({ length: 6 }, (_, n) => mailOf(`em_${n}`, { created_at: at((n * 7) % 5) }));
    // The list names one of its addresses, and only its page the other.
    wanted[0] = mailOf('em_0', { created_at: at(0), received_for: ['reply+abc@in.example.com'] });
    // One that was forwarded, which the list does not say; one of another application; one from before, in the middle.
    wanted.splice(3, 0, mailOf('em_forwarded', { created_at: at(1), to: ['support@example.com'], received_for: ['help@in.example.com'] }), mailOf('em_theirs', { created_at: at(1), to: ['cy@client.example'] }), mailOf('em_old', { created_at: '2026-11-22T10:00:00Z' }));
    fake.received = wanted;
    const found = await connect(fake).receive!.missed!(new Date('2026-11-22T12:00:00Z'), AbortSignal.timeout(20_000));
    expect(found.map(({ providerMessageId }) => providerMessageId)).toEqual(wanted.map(({ id }) => id).filter((id) => id !== 'em_theirs' && id !== 'em_old'));
    expect(found.find(({ providerMessageId }) => providerMessageId === 'em_forwarded')).toMatchObject({ recipients: ['help@in.example.com'], locator: { id: 'em_forwarded' } });
    // The same as the post would have told.
    expect(found[0]!.recipients).toEqual(['reply+abc@in.example.com', 'help@in.example.com']);
    expect(found[0]).toEqual(read(connect(fake), receivedEvent(wanted[0]!))![0]!.notice);
    fake.requests = [];
    expect(await connect(fake, { settings: {} }).receive!.missed!(new Date(0), signal())).toEqual([]);
    expect(fake.requests).toEqual([]);
  }, 30_000);
});

describe('the original', () => {
  let fake: FakeResend;
  const notice: ReceivedNotice = { providerMessageId: 'em_1', recipients: ['help@in.example.com'], returnPath: null, from: null, subject: null, receivedAt: new Date('2026-11-22T23:41:11.894Z'), locator: { id: 'em_1' } };
  const fetched = (client = connect(fake), until = signal()) => client.receive!.fetch(notice, until);
  const downloads = () => fake.requests.filter(({ headers }) => headers.host === DOWNLOADS);
  /** Resend answers this address for the original. */
  const given = (download_url: unknown) => void (fake.instead = ({ headers }) => (headers.host === DOWNLOADS ? null : { status: 200, body: { id: 'em_1', authentication: null, raw: download_url === null ? null : { download_url } } }));
  beforeEach(async () => {
    fake = await start();
    fake.received = [mailOf('em_1')];
  });

  it('downloads the original from https alone, at most 40 MB, following no redirect, and never sends it our key', async () => {
    expect((await fetched()).original.toString()).toContain('Hello');
    expect(downloads()).toHaveLength(1);
    expect(JSON.stringify(downloads()[0]!.headers)).not.toContain(FULL_KEY);
    expect(downloads()[0]!.auth).toBe('');

    for (const address of [`http://${DOWNLOADS}/x`, `https://${DOWNLOADS}:8443/x`, `https://a:b@${DOWNLOADS}/x`, 'file:///etc/passwd', 'not an address', '', null]) {
      given(address);
      const error = await fetched().catch((one: unknown) => one as Error);
      expect(error, String(address)).toBeInstanceOf(Error);
      expect((error as Error).name).not.toBe('ReceivingFailure');
    }
    expect(downloads()).toHaveLength(1);

    const answers = (reply: object) => void (fake.instead = ({ headers }) => (headers.host === DOWNLOADS ? { status: 200, ...reply } : null));
    answers({ status: 302, headers: { location: `https://${DOWNLOADS}/elsewhere` } });
    await expect(fetched()).rejects.toThrow(/302/);
    expect(downloads()).toHaveLength(2);

    answers({ html: Buffer.alloc(41 * 1024 * 1024, 'x') });
    await expect(fetched()).rejects.toMatchObject({ name: 'ReceivingFailure', reason: 'too_large' });
    answers({ html: 'x', headers: { 'content-length': String(41 * 1024 * 1024) } });
    await expect(fetched()).rejects.toMatchObject({ name: 'ReceivingFailure', reason: 'too_large' });
    const large = Buffer.alloc(40 * 1024 * 1024, 'x');
    answers({ html: large });
    expect((await fetched()).original.equals(large)).toBe(true);
  }, 30_000);

  it('refuses a download address whose host is a private address', async () => {
    for (const host of ['127.0.0.1', '2130706433', '0x7f.1', '[::1]', '[::ffff:10.0.0.1]', '169.254.169.254', '93.184.216.34']) {
      given(`https://${host}/x`);
      await expect(fetched(), host).rejects.toThrow(/does not ask/);
    }
    // A name that leads there, also as one address of several: looked up once, by the connection itself, so it cannot change in between.
    fake.instead = null;
    for (const addresses of [['10.0.0.8'], ['93.184.216.34', '127.0.0.1'], ['fd00::1'], ['::ffff:192.168.1.1'], []]) {
      await expect(fetched(connect(fake, {}, resolvesTo(...addresses))), addresses.join()).rejects.toThrow(/private/);
      // Without the agent of the tests: Node itself asks the same.
      await expect(createResendAdapter({ origin: fake.origin, lookup: resolvesTo(...addresses) }).connect(account()).receive!.fetch(notice, signal()), addresses.join()).rejects.toThrow(/private/);
    }
    expect(downloads()).toEqual([]);
    let looked = 0;
    await fetched(connect(fake, {}, (host, options, done) => { looked += 1; resolvesTo('2606:2800:220:1::1')(host, options, done); }));
    expect(looked).toBe(1);
  });

  it('asks for the content again when the address has expired', async () => {
    let first = true;
    fake.instead = ({ headers }) => {
      if (headers.host === DOWNLOADS && first) { first = false; fake.expire(); }
      return null;
    };
    expect((await fetched()).original.toString()).toContain('Hello');
    expect(fake.requests).toHaveLength(4);
    // Once: an address refused twice is not a matter of time.
    fake.requests = [];
    fake.instead = ({ headers }) => (headers.host === DOWNLOADS ? { status: 403 } : null);
    await expect(fetched()).rejects.toThrow(/403|refused/);
    expect(fake.requests).toHaveLength(4);
  });

  it('is tried again when its host does not end in time', async () => {
    fake.instead = ({ headers }) => (headers.host === DOWNLOADS ? 'hang' : null);
    const error = await fetched(connect(fake), AbortSignal.timeout(300)).catch((one: unknown) => one as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).not.toBe('ReceivingFailure');
  });

  it('says of the verdicts what Resend says, and nothing of spam and viruses, which it does not look for (SU-055)', async () => {
    const said = async (authentication: unknown): Promise<Verdicts> => {
      fake.received = [mailOf('em_1', { authentication })];
      return (await fetched()).verdicts;
    };
    const none = { spam: 'unknown', virus: 'unknown', spf: 'unknown', dkim: 'unknown', dmarc: 'unknown' };
    expect(await said({ spf: 'fail', dkim: 'gray', dmarc: 'pass' })).toEqual({ ...none, spf: 'fail', dkim: 'gray', dmarc: 'pass' });
    for (const authentication of [null, undefined, 'pass', { spf: 'processing_failed', dkim: 'unknown', dmarc: 'constructor' }, { spf: ['pass'] }]) expect(await said(authentication)).toEqual(none);
  });

  it('takes only Resend’s own word that a message is gone, or that the key may not', async () => {
    const reason = async (reply: ReturnType<typeof failure>) => {
      fake.instead = () => reply;
      return fetched().then(() => 'none', (error: { reason?: string }) => error.reason ?? 'again');
    };
    expect(await reason(failure(404, 'not_found', 'Email not found'))).toBe('gone');
    // The API changed, or a proxy answers.
    expect(await reason(failure(404, 'not_found', 'The requested endpoint does not exist.'))).toBe('again');
    for (const status of [403, 404, 502]) expect(await reason(proxyPage(status))).toBe('again');
    expect(await reason(failure(400, 'validation_error', 'API key is invalid'))).toBe('denied');
    expect(await reason(failure(403, 'suspended_api_key', 'This API key is suspended'))).toBe('denied');
    expect(await reason(failure(429, 'rate_limit_exceeded', 'Too many requests.'))).toBe('again');
  });

  it('is tried again when it came above the quota, which is no fault of the key', async () => {
    fake.aboveQuota.add('em_1');
    const error = await fetched().catch((one: unknown) => one as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).not.toBe('ReceivingFailure');
    expect((error as Error).message).toMatch(/quota/);
    expect((error as Error).message).not.toMatch(/key/i);
    // The plan was raised.
    fake.aboveQuota.clear();
    expect((await fetched()).original.toString()).toContain('Hello');
  });

  it('is not said to be gone in the first minutes, when Resend may have told of it before it can give it', async () => {
    fake.received = [];
    const at = (msAgo: number) => connect(fake).receive!.fetch({ ...notice, receivedAt: new Date(Date.now() - msAgo) }, signal()).catch((error: { reason?: string }) => error.reason ?? 'again');
    expect([await at(0), await at(9 * 60_000), await at(11 * 60_000)]).toEqual(['again', 'again', 'gone']);
  });

  it('goes past what came above the quota when it looks for what was missed, and says what it could not look at', async () => {
    fake.received = [mailOf('em_1', { to: ['support@example.com'] }), mailOf('em_2'), mailOf('em_3')];
    fake.aboveQuota = new Set(['em_1', 'em_2']);
    const client = connect(fake);
    const missed = async () => (await client.receive!.missed!(new Date(0), signal())).map(({ providerMessageId, recipients }) => `${providerMessageId} ${recipients}`);
    const said = async () => (await client.checkConnection(signal())).reasons;
    // The list says whose the second is, which `fetch` then tries. Of the first nothing says it.
    expect(await missed()).toEqual(['em_2 help@in.example.com', 'em_3 help@in.example.com']);
    expect(await said()).toEqual([{ code: 'receiving_unread', message: expect.stringContaining(' 1 message,') }]);
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'ready' });
    fake.aboveQuota.clear();
    await missed();
    expect(await said()).toEqual([]);
  });

  it('gives up a message whose page is larger than any it reads, and looks for the others all the same', async () => {
    fake.received = [mailOf('em_1', { to: ['support@example.com'] }), mailOf('em_2')];
    fake.instead = ({ path }) => (path.startsWith('/emails/receiving/em_1') ? { status: 200, html: Buffer.alloc(51_000_000, 'x') } : null);
    await expect(fetched()).rejects.toMatchObject({ reason: 'too_large' });
    const client = connect(fake);
    expect((await client.receive!.missed!(new Date(0), signal())).map(({ providerMessageId }) => providerMessageId)).toEqual(['em_2']);
    expect((await client.checkConnection(signal())).reasons).toMatchObject([{ code: 'receiving_unread' }]);
  });
});

describe('setting it up, and ending it', () => {
  let fake: FakeResend;
  const dns = new FakeDns();
  beforeAll(() => dns.start());
  afterAll(() => dns.stop());
  beforeEach(async () => {
    fake = await start();
    fake.domains = [domainOf('mail.example.com'), domainOf(DOMAIN)];
    fake.webhooks = [hook()];
  });
  const changes = () => fake.requests.filter(({ method }) => method !== 'GET').map(({ method, path, body }) => ({ method, path, body }));
  const codes = (reasons: { code: string }[]) => reasons.map(({ code }) => code);
  const OURS = { webhookId: 'wh_1' };

  it('asks a webhook for email.received only when the connection has a receiving domain', async () => {
    const check = async (settings: object) => {
      const result = await connect(fake, { settings: { ...settings } }).checkConnection(signal(), ['mail.example.com']);
      return { result, record: 'capabilities' in result ? result.capabilities : null };
    };
    const without = await check(OURS);
    expect(without.result).toMatchObject({ state: 'ready', reasons: [], capabilities: { receives: { spam: false, virus: false, dkimComparesFrom: true } } });
    expect(bulkObstacles(without.record!)).toEqual([]);
    // With one it is said, and marketing goes on: the state is that of sending.
    const lacking = await check({ ...OURS, ...RECEIVING });
    expect(lacking.result).toMatchObject({ state: 'ready', reasons: [{ code: 'webhook_receiving_missing' }], capabilities: { events: { proof: 'signature' } } });
    expect(bulkObstacles(lacking.record!)).toEqual([]);

    // Setting up events again asks for what the connection needs, and no more.
    for (const [settings, events] of [[OURS, RESEND_EVENTS], [{ ...OURS, ...RECEIVING }, ALL]] as const) {
      await connect(fake, { settings }).setUpEvents!.run(signal());
      expect(fake.webhooks[0]!.events).toEqual(events);
    }
    expect((await check({ ...OURS, ...RECEIVING })).result.reasons).toEqual([]);
    // One of a person that lacks it alone goes on carrying the events.
    fake.webhooks = [hook()];
    expect(await connect(fake).setUpEvents!.run(signal())).toMatchObject({ signingSecret: SECRET, resources: [] });
  });

  it('switches receiving on for a domain and reads the MX record that Resend gives for it', async () => {
    const { receive } = connect(fake, { settings: OURS });
    await expect(receive!.mx(DOMAIN, signal())).rejects.toMatchObject({ name: 'ProviderRefusal' });
    const setUp = receive!.setUp(DOMAIN, []);
    expect(await setUp.preview(signal())).toEqual({ resources: [{ kind: 'webhook', name: ADDRESS }, { kind: 'receiving on the domain', name: DOMAIN }], template: null, warnings: [] });
    expect(changes()).toEqual([]);
    const made: unknown[] = [];
    const result = await setUp.run(signal(), (one) => made.push(one));
    expect(result).toEqual({ settings: { receivingDomains: [DOMAIN] }, resources: made, warnings: [] });
    expect(changes()).toEqual([
      { method: 'PATCH', path: '/webhooks/wh_1', body: { endpoint: ADDRESS, status: 'enabled', events: ALL } },
      { method: 'PATCH', path: `/domains/${fake.domains[1]!.id}`, body: { capabilities: { receiving: 'enabled' } } },
    ]);
    expect(await receive!.mx(DOMAIN, signal())).toEqual({ host: 'inbound-smtp.us-east-1.amazonaws.com', priority: 10 });
    // Twice changes nothing more, and the others of the connection stay.
    fake.domains.push(domainOf('in.example.net'));
    expect((await connect(fake, { settings: { ...OURS, ...result.settings } }).receive!.setUp('in.example.net', [DOMAIN]).run(signal())).settings).toEqual({ receivingDomains: ['in.example.com', 'in.example.net'] });
    expect(fake.webhooks[0]!.events).toEqual(ALL);
  });

  it('touches no webhook that Inlet did not make, and says what to select in it', async () => {
    const setUp = connect(fake, { settings: {} }).receive!.setUp(DOMAIN, []);
    expect(codes((await setUp.preview(signal())).warnings)).toEqual(['webhook_receiving_missing']);
    const { warnings, resources } = await setUp.run(signal());
    expect(warnings).toMatchObject([{ code: 'webhook_receiving_missing', message: expect.stringContaining('email.received') }]);
    expect(resources).toEqual([{ kind: 'receiving on the domain', name: DOMAIN }]);
    expect(changes().filter(({ path }) => path.startsWith('/webhooks'))).toEqual([]);
    fake.webhooks = [];
    expect(codes((await setUp.run(signal())).warnings)).toEqual(['webhook_missing']);
  });

  it('refuses a domain that the account does not have, before it changes anything, and only warns of another', async () => {
    const { receive } = connect(fake, { settings: OURS });
    expect(codes((await receive!.setUp('in.example.net', []).preview(signal())).warnings)).toEqual(['receiving_domain_missing']);
    await expect(receive!.setUp('in.example.net', [DOMAIN]).run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('in.example.net') });
    expect(changes()).toEqual([]);
    expect(codes((await receive!.setUp(DOMAIN, ['in.example.net']).run(signal())).warnings)).toEqual(['receiving_domain_missing']);
    // The preview is given also when nobody answers.
    fake.instead = () => proxyPage(502);
    expect(await receive!.setUp(DOMAIN, []).preview(signal())).toMatchObject({ resources: expect.any(Array), warnings: [{ code: 'unanswered' }] });
  });

  it('switches receiving off, and nothing else of the domain', async () => {
    fake.domains = [on(DOMAIN), on('only.example.com', { capabilities: { sending: 'disabled', receiving: 'enabled' } })];
    const { receive } = connect(fake, { settings: { ...OURS, receivingDomains: [DOMAIN, 'only.example.com'] } });
    expect(await receive!.tearDown(DOMAIN).run(signal())).toEqual({ settings: { receivingDomains: ['only.example.com'] }, resources: [{ kind: 'receiving on the domain', name: DOMAIN }], left: [] });
    expect(changes()).toEqual([{ method: 'PATCH', path: `/domains/${fake.domains[0]!.id}`, body: { capabilities: { receiving: 'disabled' } } }]);
    expect(fake.domains[0]!.capabilities).toEqual({ sending: 'enabled', receiving: 'disabled' });
    for (const gone of [DOMAIN, 'never.example.com']) expect(await receive!.tearDown(gone).run(signal())).toMatchObject({ resources: [], left: [] });
    // Resend refuses to switch off the last capability of a domain: a person deletes it.
    expect(await receive!.tearDown('only.example.com').run(signal())).toEqual({ settings: { receivingDomains: [DOMAIN] }, resources: [], left: [{ kind: 'domain that only receives', name: 'only.example.com' }] });
    expect(changes()).toHaveLength(1);
  });

  it('says what keeps the mail of a domain from arriving', async () => {
    const check = async (settings: object = { ...OURS, ...RECEIVING }) => codes(await connect(fake, { settings: { ...settings } }).receive!.check(DOMAIN, signal()));
    expect(await check()).toEqual(['receiving_off', 'webhook_receiving_missing']);
    fake.webhooks = [hook({ events: ALL })];
    fake.domains = [on(DOMAIN, { records: [receivingRecord(DOMAIN, 'pending')] })];
    // Resend drops mail until it has found the record itself. It is asked to look once the record is there, and not before.
    const asked = () => changes().map(({ method, path }) => `${method} ${path}`);
    for (const MX of [undefined, ['mx.other.example'], 'broken'] as const) {
      dns.zone.clear();
      if (MX === 'broken') dns.set(DOMAIN, 'broken');
      else if (MX) dns.set(DOMAIN, { MX: [...MX] });
      expect(await check()).toEqual(['receiving_not_verified']);
      expect(asked()).toEqual([]);
    }
    dns.zone.clear();
    dns.set(DOMAIN, { MX: ['Inbound-SMTP.us-east-1.amazonaws.com'] });
    expect(await check()).toEqual(['receiving_not_verified']);
    expect(asked()).toEqual([`POST /domains/${fake.domains[0]!.id}/verify`]);
    // Refused: what was found is said all the same.
    fake.instead = ({ path }) => (path.endsWith('/verify') ? failure(500, 'application_error', 'An unexpected error occurred.') : null);
    expect(await check()).toEqual(['receiving_not_verified']);
    fake.instead = null;
    fake.domains = [on(DOMAIN)];
    expect(await check()).toEqual([]);
    expect(await check(OURS)).toEqual(['receiving_not_set_up']);
    fake.webhooks = [hook({ events: ALL, status: 'disabled' })];
    expect(await check()).toEqual(['webhook_disabled']);
    fake.webhooks = [hook({ events: ALL, signing_secret: 'whsec_replaced0123456789' })];
    fake.domains = [];
    expect(await check()).toEqual(['receiving_domain_missing', 'signing_secret_wrong']);
    fake.instead = () => proxyPage(502);
    await expect(check()).rejects.toThrow();
  });

  it('says that a key which may only send cannot receive', async () => {
    const client = connect(fake, { credential: { apiKey: SENDING_KEY } });
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'limited', capabilities: { receives: false }, reasons: expect.arrayContaining([expect.objectContaining({ code: 'receiving_permission' })]) });
    // Of a connection that receives nothing, nothing is said.
    expect(codes((await connect(fake, { credential: { apiKey: SENDING_KEY }, settings: {} }).checkConnection(signal())).reasons)).toEqual(['sending_only']);
    const receive = client.receive!;
    const setUp = receive.setUp(DOMAIN, []);
    await expect(setUp.run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', permission: true, message: expect.stringContaining('full access') });
    expect(codes((await setUp.preview(signal())).warnings)).toEqual(['receiving_permission']);
    expect(codes(await receive.check(DOMAIN, signal()))).toEqual(['receiving_permission']);
    await expect(receive.missed!(new Date(0), signal())).rejects.toMatchObject({ reason: 'denied' });
    // Inlet takes its mail no more, whatever Resend goes on doing.
    expect(await receive.tearDown(DOMAIN).run(signal())).toEqual({ settings: { receivingDomains: [] }, resources: [], left: [{ kind: 'receiving on the domain, if it is on', name: DOMAIN }] });
  });

  it('says that Resend keeps the mail for 30 days, which Inlet cannot shorten', () => {
    expect(createResendAdapter().form({} as never).notes.join(' ')).toMatch(/30 days/);
  });
});
