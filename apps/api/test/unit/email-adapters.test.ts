import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { headerText, mailbox } from '../../src/services/email/providers/headers.js';
import { arrivesInTest, testAdapter } from '../../src/services/email/providers/test.js';
import { adapterContract, contractMessage } from '../setup/adapter-contract.js';
import { BATCHES_WITH_KEYS, every, FakeProvider, signFakeEvent } from '../setup/fake-provider.js';

/** The adapter contract (EM-210 to EM-216), run on the test connection and on the fake provider of the suites. */

adapterContract('test', () => {
  let calls = 0;
  // Its mail is kept by connection.
  const connectionId = `ecn_${randomUUID()}`;
  const ids: string[] = [];
  const event = (type: string, more: object = {}) => (reference: string) => ({ type, at: '2026-12-24T09:00:00Z', reference, providerMessageId: 'test-1', recipient: 'a@test.inlet', ...more });
  return {
    adapter: { ...testAdapter, connect: (account) => { const client = testAdapter.connect(account); return { ...client, send: (messages, options) => { calls += 1; return client.send(messages, options); } }; } },
    account: { connectionId, settings: {}, credential: {}, signingSecret: null },
    situations: { accepted: () => undefined },
    receiving: {
      arrives: ({ original, verdicts, ...told }) => void ids.push(arrivesInTest(connectionId, original, told, verdicts)),
      loses: () => ids.forEach((id) => void testAdapter.connect({ connectionId, settings: {}, credential: {}, signingSecret: null }).receive!.forget({ locator: { id } } as never, AbortSignal.timeout(1_000))),
    },
    callsSeen: () => calls,
    events: [
      { type: 'delivered', payload: event('delivered') },
      { type: 'delayed', payload: event('delayed') },
      { type: 'bounced', payload: event('bounced', { bounceClass: 'hard' }), expect: { bounceClass: 'hard' } },
      { type: 'complained', payload: event('complained') },
      { type: 'failed', payload: event('failed') },
    ],
  };
});

adapterContract('fake', () => {
  const fake = new FakeProvider().use(BATCHES_WITH_KEYS);
  const secret = 'whsec_0123456789abcdef';
  const answering = (outcome: Parameters<typeof every>[1]) => () => {
    fake.answer = ({ messages }) => every(messages, outcome);
  };
  return {
    adapter: { ...fake.adapter, assumed: fake.capabilities },
    account: { connectionId: 'ecn_1', settings: {}, credential: { apiKey: 'fake-secret-api-key' }, signingSecret: secret },
    situations: {
      accepted: () => undefined,
      rejected: answering({ outcome: 'rejected', diagnostic: 'no' }),
      retry: answering({ outcome: 'retry', diagnostic: '429' }),
      unreachable: answering({ outcome: 'retry', diagnostic: 'ENOTFOUND', unreachable: true }),
      pause_connection: answering({ outcome: 'pause', scope: 'connection', code: 'quota', diagnostic: 'quota', until: null }),
      pause_domain: answering({ outcome: 'pause', scope: 'domain', code: 'unverified', diagnostic: 'unverified', until: null }),
      unknown: answering({ outcome: 'unknown', diagnostic: '500' }),
      key_used: answering({ outcome: 'unknown', diagnostic: '409', keyUsed: true }),
      one_bad: answering({ outcome: 'rejected', diagnostic: 'one is invalid' }),
      silent: () => {
        fake.answer = ({ messages, options }) => new Promise((resolve) => options.signal.addEventListener('abort', () => resolve(every(messages, { outcome: 'unknown', diagnostic: 'timed out' }))));
      },
    },
    callsSeen: () => fake.calls.length,
    events: [{ type: 'delivered', payload: (reference) => ({ id: 'e1', type: 'delivered', reference }) }, { type: 'suppressed', payload: (reference) => ({ id: 'e2', type: 'suppressed', reference, suppressedFor: 'complaint' }), expect: { suppressedFor: 'complaint' } }],
    webhook: { secret, sign: (payloads, { at, secret: using }) => { const body = JSON.stringify(payloads); return { headers: signFakeEvent(using, body, at.getTime()), body: Buffer.from(body), query: {} }; } },
  };
});

describe('the test connection (EM-202)', () => {
  it('produces what each simulated address asks for, and delivers to any other', async () => {
    const client = testAdapter.connect({ connectionId: 'ecn_1', settings: {}, credential: {}, signingSecret: null });
    const names = ['delivered', 'bounced', 'soft', 'complained', 'delayed', 'failed', 'unknown', 'bounced+7'];
    const addresses = [...names.map((name) => `${name}@test.inlet`), 'bounced@example.com'];
    const { outcomes } = await client.send(addresses.map((address, n) => contractMessage(n, { reference: address, to: { name: null, address } })), { idempotencyKey: null, signal: AbortSignal.timeout(1_000) });
    expect(outcomes.map(({ outcome }) => outcome)).toEqual(['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'unknown', 'accepted', 'accepted']);
    const events = (await client.pullEvents!(AbortSignal.timeout(1_000))).events.map(({ payload }) => client.interpretEvent(payload));
    const of = (address: string) => events.filter(({ reference }) => reference === address).map(({ type, bounceClass }) => (bounceClass ? `${type} ${bounceClass}` : type));
    expect(addresses.map(of)).toEqual([['delivered'], ['bounced hard'], ['bounced soft'], ['delivered', 'complained'], ['delayed', 'delivered'], ['failed'], [], ['bounced hard'], ['delivered']]);
  });
});

describe('header encoding (EM-245)', () => {
  it('lets no name break the From header', () => {
    expect(mailbox('Harbour', 'a@b.co')).toBe('"Harbour" <a@b.co>');
    expect(mailbox('', 'a@b.co')).toBe('a@b.co');
    expect(mailbox(null, 'a@b.co')).toBe('a@b.co');
    expect(mailbox('Quay, "Ltd" <evil@x.co>\r\nBcc: all@x.co', 'a@b.co')).toBe('"Quay, \\"Ltd\\" <evil@x.co> Bcc: all@x.co" <a@b.co>');
    expect(mailbox('back\\slash', 'a@b.co')).toBe('"back\\\\slash" <a@b.co>');
    const long = mailbox('Le café du port — 港の新聞 '.repeat(8), 'a@b.co');
    const words = long.replace(/ <a@b\.co>$/, '').split(' ');
    for (const word of words) {
      expect(word.length).toBeLessThanOrEqual(75);
      expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    }
    expect(words.map((word) => Buffer.from(word.slice(10, -2), 'base64').toString('utf8')).join('')).toBe('Le café du port — 港の新聞 '.repeat(8).trim());
    expect(headerText('Plain')).toBe('Plain');
  });
});

describe('EM-212, section 6: no provider is named outside the adapters', () => {
  const src = fileURLToPath(new URL('../../src', import.meta.url));
  const files = (folder: string): string[] => readdirSync(folder).flatMap((name) => { const at = path.join(folder, name); return statSync(at).isDirectory() ? files(at) : at.endsWith('.ts') ? [at] : []; });
  // The registry and the settings forms are in providers/. `env.ts` may read the operator's switch for an adapter (EM-280).
  const ALLOWED = [/services\/email\/providers\//, /src\/env\.ts$/];

  it('in the code of the API', () => {
    const named = files(src).filter((file) => !ALLOWED.some((one) => one.test(file))).flatMap((file) =>
      readFileSync(file, 'utf8').split('\n').flatMap((line, at) => {
        // Comments may say why; the code may not know. In the schema the names are an example in a comment.
        const code = line.replace(/\/\/.*$|^\s*\*.*$|\/\*.*?(\*\/|$)/g, '');
        return /\b(ses|sesv2|amazonses|amazon|postmark|sendgrid|mailgun|brevo)\b|['"`]resend['"`]/i.test(code) || /\bResend\b/.test(code) ? [`${path.relative(src, file)}:${at + 1} ${line.trim()}`] : [];
      }));
    expect(named).toEqual([]);
  });
});
