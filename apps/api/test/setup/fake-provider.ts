import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { PROVIDER_EVENTS, type Capabilities, type CheckResult, type DomainOperations, type OutgoingMessage, type Outcome, type ProviderAccount, type ProviderAdapter, type ProviderEvent, type ReceivingOperations, type SendOptions, type SendResult, type SuppressionOperations } from '../../src/services/email/providers/contract.js';
import { adapters } from '../../src/services/email/providers/registry.js';

/**
 * A mail provider a test drives: it remembers what it accepted, answers what the test says, and posts
 * signed events. `installFakeProvider` puts it in the registry as any adapter, under the name `fake`.
 */

export const FAKE_CAPABILITIES: Capabilities = {
  batch: { messages: 1, bytes: 5_000_000, attachments: true, refusedWhole: false },
  idempotency: null,
  events: { arrive: 'webhook', proof: 'signature' },
  rate: { messages: null, calls: null },
  daily: { messages: null, window: 'utc_day' },
  tracking: { control: 'message', state: 'off' },
  keepsUnsubscribeHeaders: true,
  receives: false,
  messageBytes: 25_000_000,
  customHeaders: 20,
};
/** As a provider with all-or-nothing batches and keys of a day. */
export const BATCHES_WITH_KEYS: Partial<Capabilities> = { batch: { messages: 100, bytes: 40_000_000, attachments: false, refusedWhole: true }, idempotency: { hours: 24, repeat: 'first_answer' } };

export type FakeCall = { messages: OutgoingMessage[]; options: SendOptions; at: number };
export type FakeEvent = Partial<Omit<ProviderEvent, 'occurredAt'>> & { id?: string; occurredAt?: string };

export const signFakeEvent = (secret: string, body: string, at = Date.now()) => ({ 'x-fake-time': String(at), 'x-fake-signature': createHmac('sha256', secret).update(`${at}.${body}`).digest('hex') });

export class FakeProvider {
  capabilities: Capabilities = { ...FAKE_CAPABILITIES };
  calls: FakeCall[] = [];
  /** What it took, once each. */
  accepted: OutgoingMessage[] = [];
  private readonly byKey = new Map<string, { body: string; result: SendResult }>();
  /** Decides an answer; undefined accepts. It may take the messages first with `accept`, and then lose the answer. */
  answer: (call: FakeCall) => Promise<SendResult | undefined> | SendResult | undefined = () => undefined;
  check: () => CheckResult = () => ({ state: 'ready', reasons: [], capabilities: this.capabilities });
  latencyMs = 0;
  missed: { eventId: string; payload: unknown }[] = [];
  /** Set before a connection is first used, for a provider that has them. */
  domains: DomainOperations | null = null;
  suppressions: SuppressionOperations | null = null;
  receive: ((account: ProviderAccount) => ReceivingOperations) | null = null;

  use(change: Partial<Capabilities>): this {
    this.capabilities = { ...this.capabilities, ...change };
    return this;
  }

  /** As a provider does with a key: the first answer again, and nothing sent twice. */
  accept = ({ messages, options }: Pick<FakeCall, 'messages' | 'options'>): SendResult => {
    const body = JSON.stringify(messages);
    const known = options.idempotencyKey === null ? undefined : this.byKey.get(options.idempotencyKey);
    if (known) return known.body === body ? known.result : { outcomes: messages.map(() => ({ outcome: 'unknown', diagnostic: 'The key was used with another body', keyUsed: true })) };
    this.accepted.push(...messages);
    const result: SendResult = { outcomes: messages.map(() => ({ outcome: 'accepted', providerMessageId: `fake-${randomUUID()}` })) };
    if (options.idempotencyKey !== null) this.byKey.set(options.idempotencyKey, { body, result });
    return result;
  };

  readonly adapter: ProviderAdapter = {
    assumed: FAKE_CAPABILITIES,
    form: () => ({
      name: 'Fake',
      notes: [],
      fields: [
        { name: 'region', label: 'Region', kind: 'text', store: 'settings', pattern: '[a-z]{2}-[a-z]+-\\d' },
        { name: 'dailyLimit', label: 'Daily limit', kind: 'number', store: 'settings', min: 1, max: 1_000_000 },
        { name: 'apiKey', label: 'API key', kind: 'text', store: 'credential', required: true },
        { name: 'signingSecret', label: 'Signing secret', kind: 'text', store: 'signingSecret' },
      ],
      credentialSteps: ['Make a key at the fake provider.'],
      permissions: [{ feature: 'Send', permissions: ['send'] }],
      policy: '{"allow":["send"]}',
      eventAddressHelp: 'Post every event here.',
      domainHelp: 'Verify it at the fake provider.',
    }),
    connect: (account) => ({
      send: async (messages, options) => {
        const call: FakeCall = { messages, options, at: Date.now() };
        this.calls.push(call);
        if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
        return (await this.answer(call)) ?? this.accept(call);
      },
      ...(this.domains ? { domains: this.domains } : {}),
      ...(this.receive ? { receive: this.receive(account) } : {}),
      ...(this.suppressions ? { suppressions: this.suppressions } : {}),
      checkConnection: async () => this.check(),
      readEvents: ({ headers, body, now }) => {
        const { signingSecret } = account;
        const at = Number(headers['x-fake-time']);
        const given = Buffer.from(String(headers['x-fake-signature'] ?? ''), 'hex');
        if (!signingSecret || !Number.isFinite(at) || Math.abs(now.getTime() - at) > 5 * 60_000) return null;
        const expected = Buffer.from(signFakeEvent(signingSecret, body.toString('utf8'), at)['x-fake-signature'], 'hex');
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
        const parsed = JSON.parse(body.toString('utf8')) as FakeEvent | FakeEvent[];
        return (Array.isArray(parsed) ? parsed : [parsed]).map((event) => ({ eventId: event.id!, payload: event }));
      },
      interpretEvent: (payload) => {
        const { id: _id, occurredAt, type = 'informational', reference = null, providerMessageId = null, recipient = null, diagnostic = null, ...rest } = payload as FakeEvent;
        return { type: PROVIDER_EVENTS.includes(type) ? type : 'informational', reference, providerMessageId, recipient, diagnostic, occurredAt: new Date(occurredAt ?? Date.now()), ...rest };
      },
      missedEvents: async function* (this: void) {
        yield fake.missed;
      },
    }),
  };
}

let fake: FakeProvider;
/** A new one for each test; what `adapterOf('fake')` answers from now on. */
export function installFakeProvider(): FakeProvider {
  fake = new FakeProvider();
  adapters.set('fake', fake.adapter);
  return fake;
}

export const every = (messages: readonly unknown[], outcome: Outcome): SendResult => ({ outcomes: messages.map(() => outcome) });
