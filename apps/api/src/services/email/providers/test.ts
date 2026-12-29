import { randomUUID } from 'node:crypto';
import { MAIL_BYTES_MAX } from '../inbound/read.js';
import { PROVIDER_EVENTS, ReceivingFailure, type Capabilities, type OutgoingMessage, type Outcome, type ProviderAdapter, type ProviderEvent, type ReceivedEvent, type ReceivedNotice, type Verdicts } from './contract.js';

/**
 * EM-202: the test connection. It delivers nothing and produces what its simulated addresses ask
 * for, `bounced@test.inlet` a hard bounce, and so on; any other address counts as delivered. Text
 * after a `+` is free, so that a test can have as many of each as it wants. What follows from an
 * answer or an event is decided above, as for every provider: no other code simulates one.
 *
 * ponytail: its events wait in this process, which stores them when it is stopped. A process that is
 * killed loses those not read yet, a second's worth, and their messages stay `accepted`.
 */

const HOST = '@test.inlet';

const capabilities: Capabilities = {
  batch: { messages: 100, bytes: 5_000_000, attachments: true, refusedWhole: false },
  idempotency: null,
  events: { arrive: 'pull', proof: 'credential' },
  rate: { messages: null, calls: null },
  daily: { messages: null, window: 'utc_day' },
  tracking: { control: 'none', state: 'off' },
  keepsUnsubscribeHeaders: true,
  receives: { spam: true, virus: true, dkimComparesFrom: true, largest: MAIL_BYTES_MAX },
  messageBytes: 25_000_000,
  customHeaders: 50,
};

type Simulated = { type: ProviderEvent['type']; bounceClass?: 'hard' | 'soft'; diagnostic?: string };
const EVENTS: Record<string, Simulated[]> = {
  bounced: [{ type: 'bounced', bounceClass: 'hard', diagnostic: '550 5.1.1 The address does not exist (simulated)' }],
  soft: [{ type: 'bounced', bounceClass: 'soft', diagnostic: '452 4.2.2 The mailbox is full (simulated)' }],
  complained: [{ type: 'delivered' }, { type: 'complained', diagnostic: 'Reported as spam (simulated)' }],
  delayed: [{ type: 'delayed', diagnostic: '421 4.4.1 The server does not answer yet (simulated)' }, { type: 'delivered' }],
  failed: [{ type: 'failed', diagnostic: 'The provider gave up (simulated)' }],
};

const simulatedName = ({ to }: OutgoingMessage): string => {
  const address = to.address.toLowerCase();
  return address.endsWith(HOST) ? address.slice(0, -HOST.length).split('+')[0]! : 'delivered';
};

// --- Mail it receives, which only `arrivesInTest` brings ------------------------------------

type TestMail = { notice: ReceivedNotice; original: Buffer; verdicts: Verdicts; told: boolean };
/** By connection, and not in its client, which is opened anew when a setting changes. */
const mailboxes = new Map<string, Map<string, TestMail>>();
const mailboxOf = (connectionId: string): Map<string, TestMail> => {
  let found = mailboxes.get(connectionId);
  if (!found) mailboxes.set(connectionId, (found = new Map()));
  return found;
};
const PASSED: Verdicts = { spam: 'pass', virus: 'pass', spf: 'pass', dkim: 'pass', dmarc: 'pass' };

/** A message arrives on a test connection. Its ID is answered. */
export function arrivesInTest(connectionId: string, original: Buffer, told: Pick<ReceivedNotice, 'recipients'> & Partial<Omit<ReceivedNotice, 'locator'>>, verdicts: Partial<Verdicts> = {}): string {
  const providerMessageId = told.providerMessageId ?? `test-${randomUUID()}`;
  const notice = { returnPath: null, from: null, subject: null, receivedAt: new Date(), ...told, providerMessageId, locator: { id: providerMessageId } };
  mailboxOf(connectionId).set(providerMessageId, { notice, original, verdicts: { ...PASSED, ...verdicts }, told: false });
  return providerMessageId;
}

type Payload = Simulated & { at: string; reference: string; providerMessageId: string; recipient: string };

export const testAdapter: ProviderAdapter = {
  simulated: true,
  eventsInMemory: true,
  assumed: capabilities,
  form: () => ({ name: 'Test connection', notes: ['Accepts every message and delivers none.'], fields: [], credentialSteps: [], permissions: [], policy: null, eventAddressHelp: null, domainHelp: '' }),
  connect: ({ connectionId }) => {
    let waiting: ReceivedEvent[] = [];
    const mailbox = mailboxOf(connectionId);
    return {
      send: async (messages) => ({
        outcomes: messages.map((message): Outcome => {
          const name = simulatedName(message);
          if (name === 'unknown') return { outcome: 'unknown', diagnostic: 'The provider did not answer in time (simulated)' };
          const providerMessageId = `test-${randomUUID()}`;
          const at = new Date().toISOString();
          for (const event of EVENTS[name] ?? [{ type: 'delivered' }]) {
            const payload: Payload = { ...event, at, reference: message.reference, providerMessageId, recipient: message.to.address };
            waiting.push({ eventId: randomUUID(), payload });
          }
          return { outcome: 'accepted', providerMessageId };
        }),
      }),
      checkConnection: async () => ({ state: 'ready', reasons: [], capabilities }),
      readEvents: () => null,
      interpretEvent: (payload) => {
        const { type, bounceClass, diagnostic = null, at, reference = null, providerMessageId = null, recipient = null } = payload as Partial<Payload>;
        return { type: type && PROVIDER_EVENTS.includes(type) ? type : 'informational', occurredAt: new Date(at ?? Date.now()), reference, providerMessageId, recipient, diagnostic, ...(bounceClass ? { bounceClass } : {}) };
      },
      pullEvents: async () => {
        const events = waiting.slice(0, 500);
        return { events, done: async () => void (waiting = waiting.slice(events.length)) };
      },
      receive: {
        pull: async () => {
          const mail = [...mailbox.values()].filter(({ told }) => !told).slice(0, 10);
          return { notices: mail.map(({ notice }) => notice), done: async () => mail.forEach((one) => (one.told = true)) };
        },
        fetch: async ({ locator }) => {
          const mail = mailbox.get(locator.id ?? '');
          if (!mail) throw new ReceivingFailure('gone', 'The message is not there any more (simulated).');
          return { original: mail.original, verdicts: mail.verdicts };
        },
        forget: async ({ locator }) => void mailbox.delete(locator.id ?? ''),
        setUp: () => ({ preview: async () => ({ resources: [], template: null, warnings: [] }), run: async () => ({ settings: {}, resources: [], warnings: [] }) }),
        tearDown: () => ({ preview: async () => ({ resources: [] }), run: async () => ({ resources: [], left: [] }) }),
        check: async () => [],
        mx: async () => ({ host: `mx${HOST.replace('@', '.')}`, priority: 10 }),
      },
    };
  },
};
