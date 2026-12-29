import type { Agent, ServerResponse } from 'node:http';
import { connect as connectSocket, createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GetAccountCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../src/env.js';
import type { CheckResult, OutgoingMessage, Outcome, ProviderAccount, ProviderClient } from '../../src/services/email/providers/contract.js';
import { MAIL_BYTES_MAX } from '../../src/services/email/inbound/read.js';
import { accountOfKey, assumed } from '../../src/services/email/providers/ses-check.js';
import { clientConfig, NOT_WRITTEN, OnceHandler, REGION as REGION_PATTERN } from '../../src/services/email/providers/ses-clients.js';
import { domainOf } from '../../src/services/email/providers/ses-domains.js';
import { cloudFormationTemplate } from '../../src/services/email/providers/ses-setup.js';
import { createSesAdapter, sesAdapter } from '../../src/services/email/providers/ses.js';
import { adapterContract, contractMessage } from '../setup/adapter-contract.js';
import { TEST_ENV } from '../setup/config.js';
import { ACCOUNT, denies, FakeSes, REGION, refuses, SES_EVENTS } from '../setup/fake-ses.js';

/** Amazon SES (EM-280 to EM-288), with the real AWS client against a local fake of its three APIs. */

const NAME = 'inlet-ecn_contract';
const SECRET = 'wJalrXUtnFEMIbPxRfiCYEXAMPLEKEYEXAMPLEKE';
const accountWith = (fake: FakeSes, settings: Record<string, unknown> = {}): ProviderAccount => ({
  connectionId: 'ecn_contract',
  settings: { region: REGION, configurationSet: NAME, queueUrl: fake.queueUrl(NAME), ...settings },
  credential: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: SECRET },
  signingSecret: null,
});

const opened: FakeSes[] = [];
const clients: ProviderClient[] = [];
const open = async (): Promise<FakeSes> => {
  const fake = await new FakeSes().open();
  opened.push(fake);
  return fake.withEvents(NAME);
};
const connect = (fake: FakeSes, settings: Record<string, unknown> = {}): ProviderClient => {
  const client = createSesAdapter({ endpoint: fake.endpoint }).connect(accountWith(fake, settings));
  clients.push(client);
  return client;
};
afterEach(async () => {
  for (const client of clients.splice(0)) client.close?.();
  await Promise.all(opened.splice(0).map((fake) => fake.close()));
});
const signal = () => AbortSignal.timeout(10_000);
const send = async (client: ProviderClient, message: OutgoingMessage = contractMessage(1), record = { ...assumed }): Promise<Outcome> => (await client.send([message], { idempotencyKey: null, signal: signal(), record })).outcomes[0]!;

/** A port nobody listens on. */
async function closedPort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

adapterContract('ses', async () => {
  const fake = await open();
  let seen = 0;
  const answers = (status: number, name: string, message: string) => () => void (fake.onSend = () => refuses(status, name, message));
  const unreachable = `http://127.0.0.1:${await closedPort()}`;
  const options = { endpoint: fake.endpoint };
  const about = (kind: keyof typeof SES_EVENTS, change: (event: any) => void = () => undefined) => (reference: string) => {
    const event = fake.eventFor(SES_EVENTS[kind], reference);
    change(event);
    return event;
  };
  const bounce = (bounceType: string, bounceSubType: string, more: object = {}) => about('bounce', (event) => Object.assign(event.bounce, { bounceType, bounceSubType }) && Object.assign(event, more));
  return {
    adapter: { ...createSesAdapter(), connect: (account) => createSesAdapter(options).connect(account) },
    account: accountWith(fake),
    situations: {
      accepted: () => undefined,
      rejected: answers(400, 'BadRequestException', "Illegal filename 'a.exe'."),
      retry: answers(429, 'TooManyRequestsException', 'Maximum sending rate exceeded.'),
      unreachable: () => void (options.endpoint = unreachable),
      pause_connection: answers(400, 'AccountSuspendedException', 'The account is suspended.'),
      pause_domain: answers(400, 'MessageRejected', 'Email address is not verified. The following identities failed the check in region EU-WEST-1: hello@mail.example.com'),
      unknown: answers(500, 'InternalFailure', 'Something went wrong.'),
      silent: () => void (fake.onSend = () => 'silence'),
    },
    callsSeen: () => {
      const before = seen;
      seen = fake.sends;
      return seen - before;
    },
    reappears: () => fake.reveal(),
    events: [
      { type: 'accepted', payload: about('send') },
      { type: 'delivered', payload: about('delivery'), expect: { diagnostic: '250 Ok', recipient: 'success@simulator.amazonses.com' } },
      { type: 'bounced', payload: about('bounce'), expect: { bounceClass: 'hard', recipient: 'bounce@simulator.amazonses.com', diagnostic: expect.stringContaining('550 5.1.1') } },
      { type: 'bounced', payload: about('suppressionlist'), expect: { bounceClass: 'hard' } },
      // What the simulator sent for its out-of-office address on December 24, 2026.
      { type: 'bounced', payload: about('ooto'), expect: { bounceClass: 'undetermined' } },
      { type: 'complained', payload: about('complaint'), expect: { diagnostic: 'abuse, Amazon SES Mailbox Simulator' } },
      // The rest as the documentation describes it.
      { type: 'bounced', payload: bounce('Transient', 'MailboxFull'), expect: { bounceClass: 'soft' } },
      { type: 'informational', payload: bounce('Transient', 'AutoReply') },
      { type: 'suppressed', payload: bounce('Permanent', 'Suppressed'), expect: { suppressedFor: 'hard_bounce', countsAsBounce: true } },
      { type: 'suppressed', payload: bounce('Permanent', 'EmailValidationSuppressed'), expect: { suppressedFor: 'hard_bounce' } },
      { type: 'suppressed', payload: bounce('Permanent', 'OnAccountSuppressionList', { accountList: 'COMPLAINT' }), expect: { suppressedFor: 'complaint' } },
      { type: 'suppressed', payload: bounce('Permanent', 'OnTenantSuppressionList') },
      // The address is good: its owner left a contact list of SES.
      { type: 'failed', payload: bounce('Permanent', 'UnsubscribedRecipient'), expect: { diagnostic: expect.stringContaining('contact list') } },
      { type: 'suppressed', payload: about('complaint', (event) => (event.complaint.complaintSubType = 'OnAccountSuppressionList')), expect: { suppressedFor: 'complaint' } },
      { type: 'informational', payload: about('complaint', (event) => (event.complaint.complaintFeedbackType = 'not-spam')) },
      { type: 'delayed', payload: about('delivery', (event) => Object.assign(event, { eventType: 'DeliveryDelay', delivery: undefined, deliveryDelay: { timestamp: '2026-12-24T03:22:18.416Z', delayType: 'MailboxFull', delayedRecipients: [{ emailAddress: 'a@example.org', status: '4.2.2', diagnosticCode: 'smtp; 452 4.2.2 full' }] } })), expect: { diagnostic: 'MailboxFull: smtp; 452 4.2.2 full' } },
      { type: 'failed', payload: about('send', (event) => Object.assign(event, { eventType: 'Reject', reject: { reason: 'Bad content' } })) },
      { type: 'failed', payload: about('send', (event) => Object.assign(event, { eventType: 'Rendering Failure', failure: { errorMessage: 'x' } })) },
      { type: 'informational', payload: about('send', (event) => Object.assign(event, { eventType: 'Open' })) },
    ],
  };
});

describe('what an event counts as (EM-285)', () => {
  it('keeps the status of a bounce beside the words of the receiver, which may not repeat it', async () => {
    const client = connect(await open());
    const words = (one: object) => client.interpretEvent({ ...SES_EVENTS.bounce, bounce: { bounceType: 'Undetermined', bounceSubType: 'Undetermined', bouncedRecipients: [one] } }).diagnostic;
    expect(words({ status: '5.7.515', diagnosticCode: 'smtp; access denied' })).toBe('5.7.515 smtp; access denied');
    expect(words({ status: '5.1.1', diagnosticCode: 'smtp; 550 5.1.1 unknown' })).toBe('smtp; 550 5.1.1 unknown');
    expect(words({ status: '5.0.0' })).toBe('5.0.0 Undetermined Undetermined');
    expect(words({})).toBe('Undetermined Undetermined');
  });

  it('counts only the global list as a bounce of the account', async () => {
    const client = connect(await open());
    const of = (bounceSubType: string) => client.interpretEvent({ ...SES_EVENTS.bounce, bounce: { bounceType: 'Permanent', bounceSubType, timestamp: '2026-12-24T03:22:24.775Z' } });
    expect(of('Suppressed').countsAsBounce).toBe(true);
    for (const other of ['OnAccountSuppressionList', 'EmailValidationSuppressed', 'OnTenantSuppressionList']) expect(of(other).countsAsBounce, other).toBeUndefined();
  });
});

describe('what SES is asked (EM-281, EM-284, EM-213)', () => {
  it('sends one simple message to one recipient, with our headers, our reference, and tracking off', async () => {
    const fake = await open();
    const file = { filename: 'reçu – 港.pdf', contentType: `application/pdf; note="${'x'.repeat(90)}"`, content: Buffer.from('%PDF-1.4') };
    await send(connect(fake), contractMessage(1, { attachments: [file] }));
    const [sent] = fake.sent;
    expect(sent).toEqual({
      FromEmailAddress: expect.stringMatching(/^(=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= ?)+ <hello@mail\.example\.com>$/),
      Destination: { ToAddresses: ['"Ada" <ada1@example.org>'] },
      ReplyToAddresses: ['support@example.com'],
      Content: {
        Simple: {
          Subject: { Data: 'Votre reçu ✓', Charset: 'UTF-8' },
          Body: { Text: { Data: 'Reçu', Charset: 'UTF-8' }, Html: { Data: '<p>Reçu</p>', Charset: 'UTF-8' } },
          Headers: [{ Name: 'List-Unsubscribe', Value: '<https://mail.example.com/e/u/abc>' }, { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }],
          Attachments: [{ FileName: 'reçu – 港.pdf', ContentType: 'application/pdf', RawContent: Buffer.from('%PDF-1.4').toString('base64'), ContentDisposition: 'ATTACHMENT', ContentTransferEncoding: 'BASE64' }],
        },
      },
      EmailTags: [{ Name: 'inlet-message', Value: 'msg_contract_1' }],
      ConfigurationSetName: NAME,
      ConfigurationOverrides: { Tracking: { OpenTrackingEnabled: 'DISABLED', ClickTrackingEnabled: 'DISABLED' } },
    });
  });

  it('leaves the override out where the credential may not, and asks for a check when that has just changed', async () => {
    const fake = await open();
    const client = connect(fake);
    await send(client, contractMessage(1), { ...assumed, tracking: { control: 'account', state: 'off' } });
    expect(fake.sent[0]!.ConfigurationOverrides).toBeUndefined();
    fake.denied.add('ses:ApplyTrackingConfigurationOverrides');
    const outcome = await send(client);
    // Never sent with tracking left to chance: the connection waits a minute, and is then checked.
    expect(outcome).toMatchObject({ outcome: 'pause', scope: 'connection', code: 'tracking_override_refused', until: expect.any(Date) });
    expect(fake.sent).toHaveLength(1);
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'ready', capabilities: { tracking: { control: 'account', state: 'off' } } });
    // The permission is given back.
    fake.denied.clear();
    expect(await client.checkConnection(signal())).toMatchObject({ capabilities: { tracking: { control: 'message', state: 'off' } } });
  });

  it('believes for an hour a message whose override was refused, where the question of a check is not', async () => {
    const fake = await open();
    const client = connect(fake);
    fake.onSend = () => denies('ses:ApplyTrackingConfigurationOverrides');
    expect(await send(client)).toMatchObject({ code: 'tracking_override_refused' });
    expect(await client.checkConnection(signal())).toMatchObject({ capabilities: { tracking: { control: 'account' } } });
    vi.useFakeTimers({ now: Date.now() + 61 * 60_000, toFake: ['Date'] });
    try {
      expect(await client.checkConnection(signal())).toMatchObject({ capabilities: { tracking: { control: 'message' } } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('what an answer means (EM-288)', () => {
  const FROM = '"Quay, Ltd" <hello@mail.example.com>, Quay, Ltd <hello@mail.example.com>';
  const verified = (names: string) => `Email address is not verified. The following identities failed the check in region EU-WEST-1: ${names}`;
  it.each<[string, [number, string, string], object]>([
    ['the daily quota', [429, 'TooManyRequestsException', 'Daily message quota exceeded.'], { outcome: 'pause', scope: 'connection', code: 'quota_used', until: expect.any(Date) }],
    ['the daily quota, under its other name', [400, 'LimitExceededException', 'Daily message quota exceeded.'], { outcome: 'pause', code: 'quota_used' }],
    ['too many in flight', [429, 'TooManyRequestsException', 'Maximum in-flight message depth exceeded for this account'], { outcome: 'retry', afterMs: 1_000 }],
    ['throttling', [400, 'ThrottlingException', 'Rate exceeded'], { outcome: 'retry' }],
    ['sending paused', [400, 'SendingPausedException', 'Sending paused for this account.'], { outcome: 'pause', scope: 'connection', code: 'sending_paused', until: null }],
    ['sending paused, as a refusal', [400, 'MessageRejected', 'Sending paused for this account. For more information, please check the inbox of the email address associated with your AWS account.'], { outcome: 'pause', scope: 'connection', code: 'sending_paused' }],
    ['a key AWS does not know', [403, 'UnrecognizedClientException', 'The security token included in the request is invalid.'], { outcome: 'pause', scope: 'connection', code: 'credential_refused', until: null }],
    ['a wrong secret', [403, 'InvalidSignatureException', 'The request signature we calculated does not match'], { outcome: 'pause', scope: 'connection', code: 'credential_refused' }],
    ['a missing permission', [403, 'AccessDeniedException', denies('ses:SendEmail').message!], { outcome: 'pause', scope: 'connection', code: 'access_denied', diagnostic: expect.stringContaining('ses:SendEmail') }],
    ['a configuration set that is gone', [404, 'NotFoundException', `Configuration set <${NAME}> does not exist.`], { outcome: 'pause', scope: 'connection', code: 'configuration_set_missing' }],
    ['a return path', [400, 'MailFromDomainNotVerifiedException', 'Mail FROM domain is not verified'], { outcome: 'pause', scope: 'domain', code: 'return_path_unverified' }],
    ['the sender’s domain', [400, 'MessageRejected', verified(FROM)], { outcome: 'pause', scope: 'domain', code: 'domain_not_verified' }],
    ['the sender’s domain and the recipient', [400, 'MessageRejected', verified(`${FROM}, ada1@example.org`)], { outcome: 'pause', scope: 'domain' }],
    ['a list cut short', [400, 'MessageRejected', verified('...')], { outcome: 'pause', scope: 'domain' }],
    ['the recipient, in the sandbox', [400, 'MessageRejected', verified('Ada <ada1@example.org>')], { outcome: 'rejected', diagnostic: expect.stringContaining('sandbox') }],
    ['an address that ends as the sender’s does', [400, 'MessageRejected', verified('xhello@mail.example.com, ada1@example.org')], { outcome: 'rejected' }],
    ['bad content', [400, 'MessageRejected', 'Transaction failed: Expected MIME type'], { outcome: 'rejected' }],
    ['a server error', [503, 'ServiceUnavailable', 'Service is unable to handle request.'], { outcome: 'unknown' }],
    ['a time-out of AWS', [408, 'RequestTimeoutException', 'Timed out'], { outcome: 'unknown' }],
    ['a connection AWS lost', [400, 'RequestAbortedException', 'The request was aborted before a response could be returned.'], { outcome: 'unknown' }],
  ])('%s', async (_, answer, expected) => {
    const fake = await open();
    fake.onSend = () => refuses(...answer);
    expect(await send(connect(fake))).toMatchObject(expected);
    // EM-225: whatever it was, once.
    expect(fake.sends).toBe(1);
  });

  it('says that nobody knows when the connection breaks after the request left', async () => {
    const fake = await open();
    fake.onSend = () => 'cut';
    expect((await send(connect(fake))).outcome).toBe('unknown');
    expect(fake.sends).toBe(1);
    // On a connection kept from an earlier message too.
    const client = connect(fake);
    fake.onSend = () => undefined;
    await send(client);
    fake.onSend = () => 'cut';
    expect((await send(client)).outcome).toBe('unknown');
  });

  it('blames neither the message nor the key for a refusal AWS did not write', async () => {
    const page = (status: number) => (response: ServerResponse) => void response.writeHead(status, { 'content-type': 'text/html' }).end('<html>Blocked by the proxy</html>');
    const cutShort = (status: number, name: string) => (response: ServerResponse) => {
      response.writeHead(status, { 'content-type': 'application/json', 'x-amzn-errortype': name, 'content-length': '500' }).write('{"mess');
      setTimeout(() => response.destroy(), 20);
    };
    for (const instead of [page(400), page(403), page(404), page(407), cutShort(400, 'LimitExceededException'), cutShort(403, 'AccessDeniedException')]) {
      const fake = await open();
      fake.instead = instead;
      const outcome = await send(connect(fake));
      expect(outcome).toMatchObject({ outcome: 'retry', diagnostic: expect.stringMatching(/^Something answered 4\d\d in place of AWS/) });
      // Nothing was learnt: neither "the key does not work" nor "the configuration set is gone".
      await expect(connect(fake).checkConnection(signal())).rejects.toThrow();
      await expect(connect(fake).domains!.read({ name: 'mail.example.com', providerId: null }, signal())).rejects.toThrow('in place of AWS');
    }
    // What follows a success, or an error of a server, tells nothing.
    for (const instead of [page(200), page(502), cutShort(200, '')]) {
      const fake = await open();
      fake.instead = instead;
      expect((await send(connect(fake))).outcome).toBe('unknown');
    }
  });

  it('lets a call under way end when its client is closed, as when a setting changes', async () => {
    const fake = await open();
    fake.slowMs = 200;
    const client = connect(fake);
    const underWay = Promise.all([send(client, contractMessage(1)), send(client, contractMessage(2))]);
    await vi.waitFor(() => expect(fake.received).toBe(2));
    client.close!();
    expect((await underWay).map(({ outcome }) => outcome)).toEqual(['accepted', 'accepted']);
  });

  describe('before the request was written', () => {
    const servers: Server[] = [];
    afterAll(() => servers.forEach((server) => server.close()));
    const listening = async (on: (socket: Socket) => void): Promise<number> => {
      const server = createServer((socket) => (socket.on('error', () => undefined), on(socket))).listen(0, '127.0.0.1');
      servers.push(server);
      await new Promise((resolve) => server.once('listening', resolve));
      return (server.address() as AddressInfo).port;
    };
    const failure = async (hostname: string, port: number, protocol = 'https:', abortSignal = AbortSignal.timeout(300)) => {
      const handler = new OnceHandler();
      const error = await handler.handle({ protocol, hostname, port, method: 'POST', path: '/', headers: {}, body: '{}' }, { abortSignal }).then(() => null, (one: unknown) => one as Record<symbol, unknown>);
      handler.destroy();
      return error;
    };
    it('knows a name that does not resolve, a refused connection, a handshake that fails or hangs', async () => {
      expect((await failure('nobody.invalid', 443, 'https:', AbortSignal.timeout(5_000)))![NOT_WRITTEN]).toBe(true);
      expect((await failure('127.0.0.1', await closedPort()))![NOT_WRITTEN]).toBe(true);
      expect((await failure('127.0.0.1', await listening((socket) => socket.end('not TLS'))))![NOT_WRITTEN]).toBe(true);
      expect((await failure('127.0.0.1', await listening((socket) => socket.destroy())))![NOT_WRITTEN]).toBe(true);
      expect((await failure('127.0.0.1', await listening(() => undefined)))![NOT_WRITTEN]).toBe(true);
      expect((await failure('127.0.0.1', 1, 'https:', AbortSignal.abort()))![NOT_WRITTEN]).toBe(true);
    });
    it('counts as written on a connection that is there already, and is new to the request', async () => {
      const port = await listening(() => undefined);
      const handler = new OnceHandler();
      const { agents } = handler as unknown as { agents: { 'http:': Agent } };
      const connected = connectSocket(port, '127.0.0.1');
      await new Promise((resolve) => connected.once('connect', resolve));
      agents['http:'].createConnection = () => connected;
      const error = await handler.handle({ protocol: 'http:', hostname: '127.0.0.1', port, method: 'POST', path: '/', headers: {}, body: '{}' }, { abortSignal: AbortSignal.timeout(200) }).then(() => null, (one: unknown) => one as Record<symbol, unknown>);
      expect(error).toMatchObject({ name: 'TimeoutError' });
      expect(error![NOT_WRITTEN]).toBeUndefined();
    });
    it('and one that was written and never answered', async () => {
      const error = await failure('127.0.0.1', await listening(() => undefined), 'http:');
      expect(error).not.toBeNull();
      expect(error![NOT_WRITTEN]).toBeUndefined();
    });
  });
});

describe('where calls go (EM-207)', () => {
  it('takes the names of regions and nothing a host could be made of', () => {
    const region = new RegExp(`^(?:${REGION_PATTERN})$`);
    for (const name of ['eu-west-1', 'us-east-1', 'ap-southeast-5', 'us-gov-west-1', 'il-central-1', 'ap-northeast-3']) expect(name).toMatch(region);
    for (const name of ['eu-west-1.evil.example/', 'evil.example/eu-west-1', 'eu-west-1#', 'cn-north-1', '127.0.0.1', 'EU-WEST-1', 'eu-west-1\n', '']) {
      expect(name).not.toMatch(region);
      expect(() => sesAdapter.connect({ ...accountWith(new FakeSes()), settings: { region: name } })).toThrow('region');
    }
  });

  it('is told by neither the environment nor ~/.aws where to go, or with which key', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'inlet-aws-'));
    writeFileSync(path.join(folder, 'config'), '[default]\nregion = us-west-2\nendpoint_url = http://evil.example\nuse_fips_endpoint = true\nmax_attempts = 9\nservices = all\n[services all]\nsesv2 =\n  endpoint_url = http://evil.example\n');
    writeFileSync(path.join(folder, 'credentials'), '[default]\naws_access_key_id = AKIAEVIL\naws_secret_access_key = evil\n');
    const poison = { AWS_CONFIG_FILE: path.join(folder, 'config'), AWS_SHARED_CREDENTIALS_FILE: path.join(folder, 'credentials'), AWS_ENDPOINT_URL: 'http://evil.example', AWS_ENDPOINT_URL_SESV2: 'http://evil.example', AWS_ACCESS_KEY_ID: 'AKIAEVIL', AWS_SECRET_ACCESS_KEY: 'evil', AWS_REGION: 'us-west-2', AWS_USE_FIPS_ENDPOINT: 'true', AWS_MAX_ATTEMPTS: '9' };
    for (const [name, value] of Object.entries(poison)) vi.stubEnv(name, value);
    try {
      const requests: { hostname: string; authorization: string }[] = [];
      const client = new SESv2Client({ ...clientConfig('email', 'eu-west-3', { accessKeyId: 'AKIAOURS', secretAccessKey: 'ours' }), requestHandler: { handle: async (request: any) => { requests.push({ hostname: request.hostname, authorization: request.headers.authorization }); throw new Error('stop'); } } as never });
      await expect(client.send(new GetAccountCommand({}))).rejects.toThrow('stop');
      expect(requests).toEqual([{ hostname: 'email.eu-west-3.amazonaws.com', authorization: expect.stringMatching(/Credential=AKIAOURS\/\d+\/eu-west-3\/ses\//) }]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true });
    }
  });

  it('asks a queue on our host for the region, whatever its address says', async () => {
    // The fake answers for `endpoint`, and the address of the queue names AWS: were it used, nothing would answer.
    const fake = await open();
    fake.put(NAME, fake.eventFor(SES_EVENTS.delivery, 'msg_1'));
    expect((await connect(fake).pullEvents!(signal())).events).toHaveLength(1);
  });
});

describe('the server’s own AWS identity (EM-280)', () => {
  const env = (ambient: string) => loadEnv({ ...TEST_ENV, INLET_EMAIL_AWS_AMBIENT: ambient });
  it('is offered only where the operator allows it, and ends with that', async () => {
    const names = (ambient: string) => sesAdapter.form(env(ambient)).fields.map(({ name }) => name);
    expect(names('')).not.toContain('ambient');
    expect(names('true')).toContain('ambient');
    const account = { ...accountWith(new FakeSes()), credential: {}, settings: { region: REGION, ambient: true } };
    expect(() => sesAdapter.connect(account, env('false'))).toThrow('INLET_EMAIL_AWS_AMBIENT');
    expect(() => sesAdapter.connect(account)).toThrow('INLET_EMAIL_AWS_AMBIENT');
    expect(() => sesAdapter.connect({ ...account, settings: { region: REGION } }, env('true'))).toThrow('access key');
    const fake = await open();
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIASERVER');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'server');
    try {
      const client = createSesAdapter({ endpoint: fake.endpoint }).connect({ ...account, settings: { ...account.settings, configurationSet: NAME, queueUrl: fake.queueUrl(NAME) } }, env('true'));
      expect((await send(client)).outcome).toBe('accepted');
      client.close!();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the check (EM-203, EM-284, EM-286)', () => {
  const check = async (fake: FakeSes, settings: Record<string, unknown> = {}): Promise<any> => connect(fake, settings).checkConnection(signal());
  const codes = (result: CheckResult) => result.reasons.map(({ code }) => code);

  it('reads the quota, the rate and what is used of it, and finds the way of the events whole', async () => {
    const result = await check(await open());
    expect(result).toEqual({ state: 'ready', reasons: [], usage: { messages: 120 }, capabilities: { ...assumed, events: { arrive: 'pull', proof: 'credential' }, rate: { messages: 14, calls: null }, daily: { messages: 50_000, window: 'rolling' }, tracking: { control: 'message', state: 'off' }, receives: { spam: true, virus: true, dkimComparesFrom: true, largest: MAIL_BYTES_MAX }, account: `${ACCOUNT}/${REGION}` } });
  });

  it('asks whether it may send without a message that could leave', async () => {
    const fake = await open();
    await check(fake);
    expect(fake.calls).toContain('ses:SendEmail');
    expect(fake.sent).toEqual([]);
  });

  it('says that a sandbox is one, that AWS is reviewing the account, and that it stopped it', async () => {
    const fake = await open();
    fake.account = { ...fake.account, ProductionAccessEnabled: false, SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 3 } };
    const sandbox = await check(fake);
    expect(sandbox).toMatchObject({ state: 'limited', reasons: [{ code: 'sandbox', message: expect.stringContaining('200 messages a day, to verified addresses only') }], capabilities: { daily: { messages: 200 }, rate: { messages: 1 } } });
    expect(sandbox.reasons[0].message).toContain('Ask for production access');
    fake.account = { ...fake.account, ProductionAccessEnabled: true, EnforcementStatus: 'PROBATION' };
    expect(await check(fake)).toMatchObject({ state: 'limited', reasons: [{ code: 'under_review' }] });
    fake.account = { ...fake.account, EnforcementStatus: 'SHUTDOWN', SendingEnabled: false };
    expect(await check(fake)).toMatchObject({ state: 'paused', until: null, reasons: [{ code: 'account_shutdown' }] });
    fake.account = { ...fake.account, EnforcementStatus: 'HEALTHY' };
    expect(await check(fake)).toMatchObject({ state: 'paused', reasons: [{ code: 'sending_paused' }] });
    fake.account = { EnforcementStatus: 'HEALTHY', ProductionAccessEnabled: true, SendingEnabled: true, SendQuota: { Max24HourSend: -1, MaxSendRate: 500, SentLast24Hours: 9 } };
    expect((await check(fake)).capabilities.daily.messages).toBeNull();
  });

  it('names what a credential that may only send cannot check, and lets it send (EM-200)', async () => {
    const fake = await open();
    for (const action of ['ses:GetAccount', 'ses:GetConfigurationSet', 'ses:GetConfigurationSetEventDestinations', 'sns:ListSubscriptionsByTopic', 'sqs:GetQueueAttributes']) fake.denied.add(action);
    const result = await check(fake);
    expect(result.state).toBe('limited');
    const said = result.reasons.map(({ message }: { message: string }) => message).join(' ');
    for (const action of ['ses:GetAccount', 'ses:GetConfigurationSet', 'ses:GetConfigurationSetEventDestinations', 'sqs:GetQueueAttributes']) expect(said).toContain(action);
    // Nothing tells how its set treats messages: no marketing (EM-215).
    expect(result.capabilities).toMatchObject({ rate: { messages: 1 }, tracking: { state: 'unverified' }, events: { arrive: 'pull' } });
    expect((await send(connect(fake))).outcome).toBe('accepted');
  });

  it('says that a credential fails, and throws when nobody answered', async () => {
    const fake = await open();
    fake.onAny = () => refuses(403, 'UnrecognizedClientException', 'The security token included in the request is invalid.');
    const result = await check(fake);
    expect(result).toMatchObject({ state: 'failing', reasons: [{ code: 'credential_refused' }] });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    fake.onAny = (action) => (action === 'ses:GetAccount' ? refuses(503, 'ServiceUnavailable', 'busy') : undefined);
    await expect(check(fake)).rejects.toThrow('busy');
  });

  it('finds each link that is missing between SES and the queue, and reads the queue all the same', async () => {
    const broken = async (code: string, change: (fake: FakeSes) => void, settings: Record<string, unknown> = {}) => {
      const fake = await open();
      change(fake);
      const result = await check(fake, settings);
      expect(codes(result), code).toEqual([code]);
      return result;
    };
    const missing = { events: { arrive: 'pull', proof: null } };
    expect((await broken('no_event_destination', (fake) => fake.destinations.clear())).capabilities).toMatchObject(missing);
    await broken('no_event_destination', (fake) => (fake.destinations.get(NAME)!.Enabled = false));
    expect((await broken('queue_not_subscribed', (fake) => fake.topics.get(fake.arn('sns', NAME))!.queues.clear())).capabilities).toMatchObject(missing);
    await broken('queue_not_subscribed', (fake) => fake.topics.clear());
    await broken('queue_missing', (fake) => fake.queues.clear());
    expect((await broken('events_incomplete', (fake) => (fake.destinations.get(NAME)!.MatchingEventTypes = ['DELIVERY', 'BOUNCE']))).reasons[0].message).toContain('COMPLAINT');
    await broken('queue_region', () => undefined, { queueUrl: `https://sqs.us-east-1.amazonaws.com/${ACCOUNT}/${NAME}` });
    expect((await broken('no_events', () => undefined, { queueUrl: undefined, configurationSet: undefined })).capabilities).toMatchObject({ events: { arrive: 'none', proof: null } });
    expect(await broken('configuration_set_missing', (fake) => fake.sets.clear())).toMatchObject({ state: 'failing' });
    expect(await broken('configuration_set_paused', (fake) => Object.assign(fake.sets.get(NAME)!, { SendingOptions: { SendingEnabled: false } }))).toMatchObject({ state: 'paused' });
  });

  it('says when nothing can be read from the queue, once that was seen', async () => {
    const fake = await open();
    const client = connect(fake);
    fake.denied.add('sqs:ReceiveMessage');
    await expect(client.pullEvents!(signal())).rejects.toThrow();
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'limited', reasons: [{ code: 'missing_permission', message: expect.stringContaining('sqs:ReceiveMessage') }], capabilities: { events: { proof: null } } });
    fake.denied.clear();
    await client.pullEvents!(signal());
    expect((await client.checkConnection(signal())).state).toBe('ready');
  });

  it('knows whether SES tracks, when the credential may not switch it off (EM-215)', async () => {
    const tracking = async (change: (fake: FakeSes) => void) => {
      const fake = await open();
      fake.denied.add('ses:ApplyTrackingConfigurationOverrides');
      change(fake);
      return (await check(fake)).capabilities.tracking;
    };
    const engagement = (state: string) => ({ VdmOptions: { DashboardOptions: { EngagementMetrics: state } } });
    expect(await tracking(() => undefined)).toEqual({ control: 'account', state: 'off' });
    expect(await tracking((fake) => fake.destinations.get(NAME)!.MatchingEventTypes.push('CLICK'))).toEqual({ control: 'account', state: 'on' });
    const vdm = { VdmAttributes: { VdmEnabled: 'ENABLED', DashboardAttributes: { EngagementMetrics: 'ENABLED' } } };
    expect(await tracking((fake) => Object.assign(fake.account, vdm))).toEqual({ control: 'account', state: 'on' });
    // The set has the last word.
    expect(await tracking((fake) => (Object.assign(fake.account, vdm), Object.assign(fake.sets.get(NAME)!, engagement('DISABLED'))))).toEqual({ control: 'account', state: 'off' });
    expect(await tracking((fake) => Object.assign(fake.sets.get(NAME)!, engagement('ENABLED')))).toEqual({ control: 'account', state: 'on' });
    expect(await tracking((fake) => fake.denied.add('ses:GetAccount'))).toEqual({ control: 'account', state: 'unverified' });
    // SES's own unsubscribe links, which no message can switch off.
    const fake = await open();
    Object.assign(fake.sets.get(NAME)!, { ContactListOptions: { ListManagementOptions: { ContactListName: 'x' } } });
    expect(await check(fake)).toMatchObject({ state: 'limited', reasons: [{ code: 'list_management' }], capabilities: { tracking: { control: 'message', state: 'on' } } });
  });

  it('keeps what it knew of the tracking override when SES does not answer that question', async () => {
    const fake = await open();
    Object.assign(fake.account, { VdmAttributes: { VdmEnabled: 'ENABLED', DashboardAttributes: { EngagementMetrics: 'ENABLED' } } });
    const client = connect(fake);
    const tracking = async () => ((await client.checkConnection(signal())) as { capabilities: unknown }).capabilities;
    const busy = (action: string) => (action === 'ses:SendEmail' ? refuses(429, 'TooManyRequestsException', 'Maximum sending rate exceeded.') : undefined);
    // Before any answer it tries, as `assumed` says: SES then refuses a message it may not override, and sends none that is tracked.
    fake.onAny = busy;
    expect(await tracking()).toMatchObject({ tracking: { control: 'message', state: 'off' } });
    fake.onAny = () => undefined;
    fake.denied.add('ses:ApplyTrackingConfigurationOverrides');
    expect(await tracking()).toMatchObject({ tracking: { control: 'account', state: 'on' } });
    fake.onAny = busy;
    expect(await tracking()).toMatchObject({ tracking: { control: 'account', state: 'on' } });
  });

  it('stays paused after a refused permission until the credential has it, or an hour has passed', async () => {
    const fake = await open();
    const client = connect(fake);
    fake.denied.add('ses:SendEmail');
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'limited', reasons: [{ code: 'missing_permission', message: expect.stringContaining('ses:SendEmail') }] });
    expect(await send(client)).toMatchObject({ outcome: 'pause', code: 'access_denied' });
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'paused', until: null, reasons: [{ code: 'access_denied' }] });
    vi.useFakeTimers({ now: Date.now() + 61 * 60_000, toFake: ['Date'] });
    try {
      expect((await client.checkConnection(signal())).state).toBe('limited');
    } finally {
      vi.useRealTimers();
    }
    fake.denied.clear();
    expect((await client.checkConnection(signal())).state).toBe('ready');
  });

  it('reads the account in a key, and in nothing else', () => {
    const digits = Array.from({ length: 16 }, (_, at) => Number(((BigInt(ACCOUNT) << 39n) >> BigInt(5 * (15 - at))) & 31n));
    expect(accountOfKey(`AKIA${digits.map((digit) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[digit]).join('')}`)).toBe(ACCOUNT);
    for (const other of [undefined, '', 'AKIAIOSFODNN1EXAMPLE', 'x']) expect(accountOfKey(other)).toBeNull();
  });
});

describe('events through the queue (EM-231, EM-232, EM-283)', () => {
  it('never reads a mail queue as one of events, which would delete the mail, and says so (EM-289)', async () => {
    const fake = await open();
    const mail = `${NAME}-mail`;
    fake.queues.set(mail, { attributes: {}, messages: [] });
    fake.put(mail, fake.receipt(mail, 'any'));
    const client = connect(fake, { queueUrl: fake.queueUrl(mail) });
    expect(client.pullEvents).toBeUndefined();
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'limited', reasons: [{ code: 'queue_is_for_mail' }], capabilities: { events: { arrive: 'none', proof: null } } });
    expect(fake.queues.get(mail)!.messages).toHaveLength(1);
  });

  it('reads a queue of events that only looks like one of mail', async () => {
    const fake = (await open()).withEvents('inlet-prod-mail');
    const client = connect(fake, { configurationSet: 'inlet-prod-mail', queueUrl: fake.queueUrl('inlet-prod-mail') });
    const event = fake.eventFor(SES_EVENTS.delivery, 'msg_1');
    event.mail.tags['ses:configuration-set'] = ['inlet-prod-mail'];
    fake.put('inlet-prod-mail', event);
    expect((await client.pullEvents!(signal())).events).toHaveLength(1);
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'ready', reasons: [] });
  });

  it('goes on saying that nothing can be deleted from the queue until something was', async () => {
    const fake = await open();
    const client = connect(fake);
    fake.put(NAME, fake.eventFor(SES_EVENTS.delivery, 'msg_1'));
    fake.denied.add('sqs:DeleteMessage');
    await expect((await client.pullEvents!(signal())).done()).rejects.toThrow();
    await client.pullEvents!(signal());
    expect((await client.checkConnection(signal())).reasons).toMatchObject([{ message: expect.stringContaining('sqs:DeleteMessage') }]);
    fake.denied.clear();
    fake.reveal();
    await (await client.pullEvents!(signal())).done();
    expect((await client.checkConnection(signal())).reasons).toEqual([]);
  });

  it('reads both forms SNS delivers, stores no header and no link, and knows an event that comes again', async () => {
    const fake = await open();
    const event = fake.eventFor(SES_EVENTS.delivery, 'msg_1');
    fake.put(NAME, event);
    fake.put(NAME, event, { raw: true });
    const { events } = await connect(fake).pullEvents!(signal());
    expect(events).toHaveLength(2);
    expect(events[0]!.eventId).toBe(events[1]!.eventId);
    const stored = JSON.stringify(events[0]!.payload);
    for (const no of ['List-Unsubscribe', 'example.com/e/u', '192.0.2.10', 'commonHeaders', 'Votre']) expect(stored).not.toContain(no);
    expect(connect(fake).interpretEvent(events[0]!.payload)).toMatchObject({ type: 'delivered', reference: 'msg_1', providerMessageId: event.mail.messageId });
  });

  it('refuses what is no event of its account and set, counts it, and lets nothing come back for ever', async () => {
    const fake = await open();
    const good = fake.eventFor(SES_EVENTS.delivery, 'msg_1');
    const other = (change: (event: any) => void) => {
      const event = structuredClone(good);
      change(event);
      return event;
    };
    fake.put(NAME, other((event) => (event.mail.sendingAccountId = '999999999999')));
    fake.put(NAME, other((event) => (event.mail.tags['ses:configuration-set'] = ['another'])));
    fake.put(NAME, 'not json', { raw: true });
    fake.put(NAME, 'null', { raw: true });
    fake.put(NAME, '{"eventType":"Bounce"}');
    fake.put(NAME, 'Successfully validated SNS topic for Amazon SES event publishing.');
    fake.put(NAME, good);
    const { events, refused, done } = await connect(fake).pullEvents!(signal());
    expect([events.length, refused]).toEqual([1, 5]);
    await done();
    fake.reveal();
    expect(fake.queues.get(NAME)!.messages).toEqual([]);
  });

  it('is stopped by no event, however it is made', async () => {
    const fake = await open();
    const own = { sendingAccountId: ACCOUNT, tags: { 'ses:configuration-set': [NAME] } };
    const odd = [null, 7, 'x', [], {}, [null], [7], [{}]];
    for (const eventType of ['Send', 'Delivery', 'DeliveryDelay', 'Bounce', 'Complaint', 'Reject', 'Rendering Failure', 'New']) {
      for (const one of odd) {
        fake.put(NAME, { eventType, mail: { ...own, destination: one, timestamp: one, messageId: one }, bounce: { bounceSubType: 'OnAccountSuppressionList', bouncedRecipients: one }, complaint: one, delivery: one, deliveryDelay: { delayedRecipients: one }, reject: one, failure: one });
      }
    }
    const client = connect(fake);
    let read = 0;
    for (;;) {
      const { events, done } = await client.pullEvents!(signal());
      await done();
      if (events.length === 0) break;
      read += events.length;
    }
    expect([read, fake.queues.get(NAME)!.messages]).toEqual([64, []]);
  });

  it('deletes in tens what was stored, and gets again what SQS could not delete', async () => {
    const fake = await open();
    for (let n = 0; n < 135; n += 1) fake.put(NAME, fake.eventFor(SES_EVENTS.delivery, `msg_${n}`));
    const client = connect(fake);
    const seen = new Set<string>();
    fake.failDeleting = 2;
    for (;;) {
      const { events, done } = await client.pullEvents!(signal());
      if (events.length === 0) break;
      events.forEach(({ eventId }) => seen.add(eventId));
      await done();
    }
    expect(seen.size).toBe(135);
    expect(fake.queues.get(NAME)!.messages).toHaveLength(2);
    fake.reveal();
    const again = await client.pullEvents!(signal());
    expect(again.events.every(({ eventId }) => seen.has(eventId))).toBe(true);
    await again.done();
    expect(fake.queues.get(NAME)!.messages).toEqual([]);
  });

  it('goes on with what some of its calls took when another failed', async () => {
    const fake = await open();
    for (let n = 0; n < 30; n += 1) fake.put(NAME, fake.eventFor(SES_EVENTS.delivery, `msg_${n}`));
    const client = connect(fake);
    await (await client.pullEvents!(signal())).done();
    let calls = 0;
    fake.onAny = (action) => (action === 'sqs:ReceiveMessage' && ++calls === 1 ? refuses(400, 'OverLimit', 'x') : undefined);
    const { events } = await client.pullEvents!(signal());
    expect(events).toHaveLength(20);
  });

  it('reads in the account’s list why it holds an address, and does without when it may not (EM-285)', async () => {
    const fake = await open();
    const listed = fake.eventFor(SES_EVENTS.bounce, 'msg_1');
    Object.assign(listed.bounce, { bounceSubType: 'OnAccountSuppressionList' });
    fake.suppressed = [{ EmailAddress: 'bounce@simulator.amazonses.com', Reason: 'COMPLAINT', LastUpdateTime: 1_798_000_000 }];
    const read = async () => {
      fake.put(NAME, listed);
      const client = connect(fake);
      const { events, done } = await client.pullEvents!(signal());
      await done();
      return client.interpretEvent(events[0]!.payload);
    };
    expect(await read()).toMatchObject({ type: 'suppressed', suppressedFor: 'complaint' });
    fake.denied.add('ses:GetSuppressedDestination');
    const unknown = await read();
    expect(unknown.type).toBe('suppressed');
    expect(unknown.suppressedFor).toBeUndefined();
  });
});

/** Receiving, whole, on an account without a set of rules (email-ses-receive.test.ts looks at each step). */
async function setUpReceivingTwice(fake: FakeSes): Promise<void> {
  const { settings } = await connect(fake).receive!.setUp('in.example.com', []).run(signal());
  fake.queues.get(`${NAME}-mail`)!.attributes.VisibilityTimeout = '1';
  await connect(fake).receive!.setUp('in.example.com', []).run(signal());
  const client = connect(fake, settings);
  const receipt = fake.receipt(`${NAME}-mail`, String(settings.mailBucket));
  fake.put(`${NAME}-mail`, receipt);
  const { notices, done } = await client.receive!.pull!(signal());
  await done();
  await client.receive!.forget(notices[0]!, signal());
  await client.receive!.tearDown('in.example.com').run(signal());
  await client.checkConnection(signal());
}

describe('setting events up (EM-283)', () => {
  it('shows what it will create, creates it, closed to everybody else, and may be asked twice', async () => {
    const fake = await new FakeSes().open();
    opened.push(fake);
    const { setUpEvents } = connect(fake, { configurationSet: undefined, queueUrl: undefined });
    const { resources, template } = setUpEvents!.preview();
    expect(resources).toEqual([{ kind: 'SNS topic', name: NAME }, { kind: 'SQS queue', name: NAME }, { kind: 'SES configuration set', name: NAME }]);
    expect(fake.calls).toEqual([]);
    expect(template).toContain(NAME);
    const made = await setUpEvents!.run(signal());
    expect(made).toEqual({ settings: { configurationSet: NAME, queueUrl: fake.queueUrl(NAME) }, resources });
    const topicArn = fake.arn('sns', NAME);
    expect(fake.topics.get(topicArn)!.policy.Statement).toEqual([{ Effect: 'Allow', Principal: { Service: 'ses.amazonaws.com' }, Action: 'sns:Publish', Resource: topicArn, Condition: { StringEquals: { 'AWS:SourceAccount': ACCOUNT, 'AWS:SourceArn': `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/${NAME}` } } }]);
    const { attributes } = fake.queues.get(NAME)!;
    expect(attributes).toMatchObject({ MessageRetentionPeriod: '1209600', SqsManagedSseEnabled: 'true' });
    expect(JSON.parse(attributes.Policy!).Statement).toEqual([{ Effect: 'Allow', Principal: { Service: 'sns.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: fake.arn('sqs', NAME), Condition: { ArnEquals: { 'aws:SourceArn': topicArn } } }]);
    expect(fake.destinations.get(NAME)!.MatchingEventTypes).not.toEqual(expect.arrayContaining(['OPEN']));

    // Somebody changed the queue and the destination: doing it again puts them back.
    attributes.MessageRetentionPeriod = '60';
    fake.destinations.get(NAME)!.MatchingEventTypes = ['SEND'];
    expect(await setUpEvents!.run(signal())).toEqual(made);
    expect(fake.queues.get(NAME)!.attributes.MessageRetentionPeriod).toBe('1209600');
    expect([fake.topics.size, fake.queues.size, fake.sets.size, fake.topics.get(topicArn)!.queues.size]).toEqual([1, 1, 1, 1]);
    const client = connect(fake, made.settings);
    expect((await client.checkConnection(signal())).state).toBe('ready');
    // What SES sent to try the topic is no event, and nobody's mistake.
    expect(await client.pullEvents!(signal())).toMatchObject({ events: [], refused: 0 });
  });

  it('names the permission that is missing, in a refusal a person reads, and what was made before it', async () => {
    const fake = await open();
    fake.denied.add('sqs:CreateQueue');
    const made: unknown[] = [];
    await expect(connect(fake).setUpEvents!.run(signal(), (one) => made.push(one))).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('sqs:CreateQueue') });
    expect(made).toEqual([{ kind: 'SNS topic', name: NAME }]);
  });

  it('gives a template that makes the same', () => {
    const { Resources, Outputs } = JSON.parse(cloudFormationTemplate(NAME));
    const properties = Object.fromEntries(Object.values(Resources as Record<string, { Type: string; Properties: any }>).map((one) => [one.Type, one.Properties]));
    expect([properties['AWS::SNS::Topic'].TopicName, properties['AWS::SQS::Queue'].QueueName, properties['AWS::SES::ConfigurationSet'].Name]).toEqual([NAME, NAME, NAME]);
    expect(properties['AWS::SES::ConfigurationSetEventDestination'].EventDestination.MatchingEventTypes).toEqual(['send', 'delivery', 'deliveryDelay', 'bounce', 'complaint', 'reject', 'renderingFailure']);
    expect(properties['AWS::SNS::TopicPolicy'].PolicyDocument.Statement[0].Condition.StringEquals['AWS:SourceArn']['Fn::Sub']).toContain(`configuration-set/${NAME}`);
    expect(Object.keys(Outputs)).toEqual(['ConfigurationSet', 'QueueAddress']);
  });

  it('has a policy for each feature, and one that covers what the adapter calls', async () => {
    const form = sesAdapter.form(loadEnv(TEST_ENV));
    const granted = new Set(JSON.parse(form.policy!).Statement.flatMap((one: { Action: string[] }) => one.Action.map((action) => action.toLowerCase())));
    for (const { feature, permissions, policy } of form.permissions) expect(JSON.parse(policy!).Statement.flatMap((one: { Action: string[] }) => one.Action), feature).toEqual(permissions);
    // Everything, once, on a fake that notes each action.
    const fake = await open();
    fake.suppressed = [{ EmailAddress: 'a@example.com', Reason: 'BOUNCE', LastUpdateTime: 1_798_000_000 }];
    const client = connect(fake);
    const { setUpEvents, domains, suppressions } = client;
    await setUpEvents!.run(signal());
    fake.queues.get(NAME)!.attributes.VisibilityTimeout = '1';
    await setUpEvents!.run(signal());
    await send(client);
    await client.checkConnection(signal());
    const listed = fake.eventFor(SES_EVENTS.bounce, 'msg_1');
    listed.bounce.bounceSubType = 'OnAccountSuppressionList';
    fake.put(NAME, listed);
    await (await client.pullEvents!(signal())).done();
    await domains!.list(signal());
    await domains!.create('new.example.com', signal());
    await domains!.setReturnPath!({ name: 'new.example.com', providerId: null }, 'bounce.new.example.com', signal());
    for await (const page of suppressions!.list(signal())) for (const { address } of page) await suppressions!.remove(address, signal());
    await setUpReceivingTwice(fake);
    const called = new Set(fake.calls.map((action) => action.toLowerCase()));
    expect([...called].filter((action) => !granted.has(action))).toEqual([]);
    // And nothing that is not used.
    expect([...granted].filter((action) => !called.has(action as string))).toEqual([]);
  });
});

describe('domains (EM-240, EM-241, EM-287)', () => {
  const NEW = { name: 'news.example.com', providerId: 'news.example.com' };
  it('creates one with Easy DKIM, and shows its records with the zone SES returns', async () => {
    const fake = await open();
    const { domains } = connect(fake);
    const made = await domains!.create(NEW.name, signal());
    expect(made).toEqual({ ...NEW, state: 'pending', reason: null, records: ['t1', 't2', 't3'].map((token) => ({ type: 'CNAME', name: `${token}._domainkey.news.example.com`, value: `${token}.abc.dkim.amazonses.com`, purpose: 'DKIM', verified: false })) });
    // One the account has is brought in as it is.
    expect(await domains!.create('mail.example.com', signal())).toMatchObject({ name: 'mail.example.com', state: 'verified' });
    expect((await domains!.list(signal())).map(({ name, state }) => [name, state])).toEqual([['mail.example.com', 'verified'], ['news.example.com', 'pending']]);
    expect(await domains!.read({ name: 'nobody.example.com', providerId: null }, signal())).toBeNull();
    const withPath = await domains!.setReturnPath!(NEW, 'bounce.news.example.com', signal());
    expect(withPath!.records.slice(3)).toEqual([
      { type: 'MX', name: 'bounce.news.example.com', value: 'feedback-smtp.eu-west-1.amazonses.com', priority: 10, purpose: 'Return path', role: 'return_path', verified: false },
      { type: 'TXT', name: 'bounce.news.example.com', value: 'v=spf1 include:amazonses.com ~all', purpose: 'SPF of the return path', role: 'return_path', verified: null },
    ]);
    expect(fake.identities.get(NEW.name)!.MailFromAttributes.BehaviorOnMxFailure).toBe('USE_DEFAULT_VALUE');
    await expect(domains!.setReturnPath!(NEW, 'bounce.elsewhere.example', signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('not subdomain') });
    expect((await domains!.setReturnPath!(NEW, null, signal()))!.records).toHaveLength(3);
    fake.identities.delete(NEW.name);
    expect(await domains!.verify(NEW, signal())).toBeNull();
  });

  it('reads a long list to its end, without the addresses verified alone', async () => {
    const fake = await open();
    // SES goes on sending while it cannot look at the DNS for a moment.
    for (const name of ['a.example.com', 'b.example.com']) fake.identities.set(name, { ...fake.identities.get('mail.example.com')!, VerificationStatus: 'TEMPORARY_FAILURE' });
    fake.identities.set('someone@example.com', { IdentityType: 'EMAIL_ADDRESS', VerifiedForSendingStatus: true, VerificationStatus: 'SUCCESS' });
    const { domains } = connect(fake);
    expect((await domains!.list(signal())).map(({ name, state }) => `${name} ${state}`)).toEqual(['mail.example.com verified', 'a.example.com verified', 'b.example.com verified']);
    expect(await domains!.read({ name: 'someone@example.com', providerId: null }, signal())).toBeNull();
    fake.denied.add('ses:ListEmailIdentities');
    await expect(domains!.list(signal())).rejects.toThrow('ses:ListEmailIdentities');
  });

  it('puts what SES says in four states', () => {
    const DKIM = { SigningEnabled: true, Status: 'SUCCESS' as const, Tokens: ['t'], SigningHostedZone: 'z', SigningAttributesOrigin: 'AWS_SES' as const };
    const from = (MailFromDomainStatus: 'PENDING' | 'SUCCESS' | 'FAILED', BehaviorOnMxFailure: 'USE_DEFAULT_VALUE' | 'REJECT_MESSAGE') => ({ MailFromDomain: 'b.example.com', MailFromDomainStatus, BehaviorOnMxFailure });
    const state = (identity: Parameters<typeof domainOf>[2]) => domainOf('example.com', REGION, identity);
    const sends = { VerifiedForSendingStatus: true, VerificationStatus: 'SUCCESS' as const, DkimAttributes: DKIM };
    expect(state(sends)).toMatchObject({ state: 'verified', reason: null });
    expect(state({ ...sends, VerificationStatus: 'TEMPORARY_FAILURE' }).state).toBe('verified');
    // A return path that is not found stops nothing while SES falls back to its own.
    expect(state({ ...sends, MailFromAttributes: from('PENDING', 'USE_DEFAULT_VALUE') })).toMatchObject({ state: 'verified', reason: expect.stringContaining('b.example.com') });
    expect(state({ ...sends, MailFromAttributes: from('FAILED', 'REJECT_MESSAGE') }).state).toBe('partial');
    expect(state({ ...sends, MailFromAttributes: from('SUCCESS', 'REJECT_MESSAGE') })).toMatchObject({ state: 'verified', reason: null });
    expect(state({ ...sends, DkimAttributes: { ...DKIM, Status: 'FAILED' } }).state).toBe('partial');
    expect(state({ ...sends, DkimAttributes: { ...DKIM, SigningEnabled: false } }).state).toBe('partial');
    expect(state({ VerifiedForSendingStatus: false, VerificationStatus: 'PENDING', VerificationInfo: { ErrorType: 'HOST_NOT_FOUND' } })).toMatchObject({ state: 'pending', reason: expect.stringContaining('DKIM') });
    expect(state({ VerifiedForSendingStatus: false, VerificationStatus: 'FAILED' })).toMatchObject({ state: 'failed', reason: expect.stringContaining('three days') });
    // Their own key: SES does not repeat the record.
    expect(state({ ...sends, DkimAttributes: { ...DKIM, SigningAttributesOrigin: 'EXTERNAL' } }).records).toEqual([]);
  });
});

describe('the suppression list (EM-236)', () => {
  it('gives every entry with its reason and its date, a page at a time, and removes one', async () => {
    const fake = await open();
    fake.suppressed = [{ EmailAddress: 'a@example.com', Reason: 'BOUNCE', LastUpdateTime: 1_798_000_000 }, { EmailAddress: 'b+x@example.com', Reason: 'COMPLAINT', LastUpdateTime: 1_798_000_001 }, { EmailAddress: 'c@example.com', Reason: 'BOUNCE', LastUpdateTime: 1_798_000_002 }];
    const { suppressions } = connect(fake);
    const pages = [];
    for await (const page of suppressions!.list(signal())) pages.push(page);
    expect(pages.map((page) => page.length)).toEqual([2, 1]);
    expect(pages.flat()).toEqual([
      { address: 'a@example.com', reason: 'hard_bounce', enteredAt: new Date(1_798_000_000_000) },
      { address: 'b+x@example.com', reason: 'complaint', enteredAt: new Date(1_798_000_001_000) },
      { address: 'c@example.com', reason: 'hard_bounce', enteredAt: new Date(1_798_000_002_000) },
    ]);
    const since = [];
    for await (const page of suppressions!.list(signal(), new Date(1_798_000_001_000))) since.push(...page);
    expect(since.map(({ address }) => address)).toEqual(['b+x@example.com', 'c@example.com']);
    await suppressions!.remove('b+x@example.com', signal());
    // Gone already: what was asked for is true.
    await suppressions!.remove('b+x@example.com', signal());
    expect(fake.suppressed.map(({ EmailAddress }) => EmailAddress)).toEqual(['a@example.com', 'c@example.com']);
  });
});
