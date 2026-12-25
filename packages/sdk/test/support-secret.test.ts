import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedIdentity } from '../src/identity.js';
import { getClient, init, participantKey, type SupportClient, type SupportInitOptions } from '../src/support/index.js';
import { init as initReactNative } from '../src/support/react-native.js';
import { DATABASE, FakeSupport, KEY, resetSupportSlots } from './support-helpers.js';

/**
 * A device's secret that cannot be read at launch, in a store that is asynchronous (Customer Support SU-165, ruling R35): it
 * is not taken for none, or the next message would replace it and its conversations could not be read any more.
 */

let inlet: FakeSupport;
let said: string[];
let values: Map<string, string>;
/** The secret, and nothing else, cannot be read. */
let unreadable: boolean;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00.000Z') });
  resetSupportSlots();
  inlet = new FakeSupport();
  said = [];
  values = new Map();
  unreadable = false;
});
afterEach(() => {
  getClient()?.close();
  vi.useRealTimers();
  resetSupportSlots();
});
const settle = (ms = 2_000) => vi.advanceTimersByTimeAsync(ms);
const read = async (key: string) => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (unreadable && key.includes('participant')) throw new Error('unreadable');
  return values.get(key) ?? null;
};
const options = (more: Partial<SupportInitOptions>): SupportInitOptions => ({ baseUrl: 'https://inlet.example.com', publishableKey: KEY, databaseId: DATABASE, app: { version: '1.0.0' }, fetch: inlet.fetch, debug: (message) => said.push(message), ...more });

const entries: [string, (more?: Partial<SupportInitOptions>) => SupportClient][] = [
  ['the bare entry with a store', (more = {}) => init(options({ store: { get: read, set: async (key, value) => void values.set(key, value) }, ...more }))],
  [
    'React Native',
    (more = {}) => {
      const { store: _, ...rest } = options(more);
      const store = { getItem: read, setItem: async (key: string, value: string) => void values.set(key, value), removeItem: async (key: string) => void values.delete(key) };
      return initReactNative({ ...rest, Platform: { OS: 'ios', Version: '17.4' }, AppState: { addEventListener: () => ({ remove() {} }) }, store });
    },
  ],
];

describe.each(entries)('%s', (_name, start) => {
  const secret = () => [...values].find(([key]) => key.endsWith(participantKey(options({}))))?.[1];
  const subjects = () => getClient()!.getSnapshot().conversations.map((c) => c.subject);
  /** A run that wrote, and the next, which cannot read its secret. */
  async function launch(more: Partial<SupportInitOptions> = {}): Promise<SupportClient> {
    start(more).openConversation({ text: 'before' });
    await settle();
    getClient()!.close();
    resetSupportSlots();
    said = [];
    unreadable = true;
    const client = start();
    client.subscribe(() => {});
    await settle();
    return client;
  }

  it('uses it once it can be read, without anything else having to happen', async () => {
    await launch();
    expect(subjects()).toEqual([]);
    unreadable = false;
    await settle(10_000);
    expect(subjects()).toEqual(['before']);
  });

  it('keeps the one of what is written meanwhile in memory, says so once, and leaves it where it is', async () => {
    const client = await launch();
    const stored = secret();
    expect(stored).toContain('isp_');
    const c = client.openConversation({ text: 'meanwhile' });
    await settle();
    c.send({ text: 'again' });
    await settle(20_000);
    unreadable = false;
    await settle(20_000);
    expect(c.getSnapshot().entries.map((entry) => entry.text)).toEqual(['meanwhile', 'again']);
    expect(inlet.devices).toHaveLength(2);
    expect(secret()).toBe(stored);
    expect(said.filter((line) => /storage/i.test(line))).toHaveLength(1);
    client.close();
    resetSupportSlots();
    void start().refresh();
    await settle();
    expect(subjects()).toEqual(['before']);
  });

  it('is of the first who signed in meanwhile, and not of the next', async () => {
    const client = await launch();
    client.setUserId('A');
    client.setUserId('B');
    unreadable = false;
    await settle(10_000);
    expect(subjects()).toEqual([]);
    client.setUserId('A');
    await settle();
    expect(subjects()).toEqual(['before']);
  });

  it('goes when whoever it is bound to signed out meanwhile, and with forget', async () => {
    for (const leave of [
      (client: SupportClient) => {
        client.setUserId('A');
        client.setUserId(null);
      },
      (client: SupportClient) => void client.forget(),
    ]) {
      const client = await launch();
      leave(client);
      await settle();
      unreadable = false;
      await settle(10_000);
      expect(secret()).toBe('');
      expect(subjects()).toEqual([]);
      client.close();
      resetSupportSlots();
      expect(sharedIdentity().userId).toBeNull();
    }
  });

  it('is not looked for any more once the client is closed', async () => {
    (await launch()).close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
