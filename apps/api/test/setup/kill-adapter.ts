import type { Capabilities, ProviderAdapter, SendResult } from '../../src/services/email/providers/contract.js';
import { FAKE_CAPABILITIES } from './fake-provider.js';

/** The adapter of the kill test: a provider in another process, over HTTP, which goes on when this one dies. */
export const killAdapter = (capabilities: Partial<Capabilities>, answered: () => void = () => undefined): ProviderAdapter => {
  const record = { ...FAKE_CAPABILITIES, ...capabilities };
  return {
    assumed: record,
    form: () => ({ name: 'Kill', notes: [], fields: [], credentialSteps: [], permissions: [], policy: null, eventAddressHelp: null, domainHelp: '' }),
    connect: ({ settings }) => ({
      send: async (messages, { idempotencyKey, signal }): Promise<SendResult> => {
        try {
          const response = await fetch(settings.url as string, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: idempotencyKey, messages: messages.map(({ reference }) => reference) }) });
          const result = (await response.json()) as SendResult;
          answered();
          return result;
        } catch (error) {
          return { outcomes: messages.map(() => ({ outcome: 'unknown', diagnostic: String(error) })) };
        }
      },
      checkConnection: async () => ({ state: 'ready', reasons: [], capabilities: record }),
      readEvents: () => null,
      interpretEvent: () => ({ type: 'informational', occurredAt: new Date(), reference: null, providerMessageId: null, recipient: null, diagnostic: null }),
    }),
  };
};

/** Short enough to see a recovery to its end, long enough for a call on a busy machine. */
export const KILL_TIMINGS = { leaseMs: 1_500, firstRepeatMs: 50, criticalAfterMs: 300, eventWaitMs: 600 };
