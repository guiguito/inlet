import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserSafe, reactNativeSafe } from '../build-checks.mjs';
import { getClient } from '../src/support/index.js';
import { init, type ReactNativeSupportInitOptions } from '../src/support/react-native.js';
import type { ReactNativeStorage } from '../src/store-react-native.js';
import { DATABASE, FakeSupport, KEY, resetSupportSlots } from './support-helpers.js';

/** `inlet-sdk/support/react-native` (Customer Support SU-165, SU-169; UX Analytics AN-239), over fakes of `AppState` and of AsyncStorage. */

const ios = { OS: 'ios', Version: '17.4', constants: { reactNativeVersion: { major: 0, minor: 73, patch: 1 } } };

/** AsyncStorage: every call takes a while. */
class AsyncStorageFake implements ReactNativeStorage {
  fails = false;
  constructor(readonly values = new Map<string, string>(), private readonly ms = 5) {}
  private async do<T>(work: () => T): Promise<T> {
    await new Promise((resolve) => setTimeout(resolve, this.ms));
    if (this.fails) throw new Error('disk full');
    return work();
  }
  getItem = (key: string) => this.do(() => this.values.get(key) ?? null);
  setItem = (key: string, value: string) => this.do(() => void this.values.set(key, value));
  removeItem = (key: string) => this.do(() => void this.values.delete(key));
}
function fakeAppState(currentState = 'active') {
  const listeners = new Set<(state: string) => void>();
  const self = {
    currentState,
    addEventListener: (_type: 'change', listener: (state: string) => void) => (listeners.add(listener), { remove: () => listeners.delete(listener) }),
    set: (state: string) => {
      self.currentState = state;
      listeners.forEach((listener) => listener(state));
    },
    listeners,
  };
  return self;
}

let inlet: FakeSupport;
let said: string[];
let errors: string[];
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00.000Z') });
  resetSupportSlots();
  inlet = new FakeSupport();
  said = [];
  errors = [];
});
afterEach(() => {
  getClient()?.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetSupportSlots();
});
const settle = (ms = 2_000) => vi.advanceTimersByTimeAsync(ms);
const rn = (store: ReactNativeStorage, AppState = fakeAppState(), more: Partial<ReactNativeSupportInitOptions> = {}) =>
  init({ baseUrl: 'https://inlet.example.com', publishableKey: KEY, databaseId: DATABASE, app: { version: '2.1.0' }, fetch: inlet.fetch, Platform: ios, AppState, store, debug: (message) => said.push(message), onError: (reason) => errors.push(reason), ...more });
const relaunch = () => {
  getClient()!.close();
  resetSupportSlots();
};

describe('React Native', () => {
  it('asks while the application is active and not in the background', async () => {
    const AppState = fakeAppState();
    const c = rn(new AsyncStorageFake(), AppState).openConversation({ text: 'Hello' });
    c.subscribe(() => {});
    await settle();
    expect(inlet.asked('POST', '/conversations')[0]!.body.context).toMatchObject({ platform: 'ios', os: { name: 'iOS', version: '17.4' }, runtime: { name: 'react-native', version: '0.73.1' } });
    const during = async (ms: number) => {
      const before = inlet.requests.length;
      await settle(ms);
      return inlet.requests.length - before;
    };
    expect(await during(60_000)).toBeGreaterThanOrEqual(10);
    AppState.set('inactive');
    expect(await during(60_000)).toBeGreaterThanOrEqual(10);
    AppState.set('background');
    expect(await during(600_000)).toBe(0);
    inlet.reply(inlet.conversations[0]!.id, 'Done.');
    AppState.set('active');
    await settle(100);
    expect(c.getSnapshot().entries.at(-1)).toMatchObject({ text: 'Done.' });
    getClient()!.close();
    expect(AppState.listeners.size).toBe(0);
  });

  it('launched in the background, also while the store is read, it does not ask until it is shown', async () => {
    const values = new Map<string, string>();
    rn(new AsyncStorageFake(values)).openConversation({ text: 'Hello' });
    await settle();
    for (const early of [true, false]) {
      relaunch();
      const AppState = fakeAppState(early ? 'background' : 'active');
      const client = rn(new AsyncStorageFake(values, 100), AppState);
      client.subscribe(() => {});
      AppState.set('background');
      const before = inlet.asked('GET', '/conversations').length;
      await settle(600_000);
      expect(inlet.asked('GET', '/conversations').length - before).toBeLessThanOrEqual(1);
      AppState.set('active');
      await settle();
      expect(client.getSnapshot().conversations).toHaveLength(1);
    }
  });

  it('shown while the store is read, it asks', async () => {
    const values = new Map<string, string>();
    rn(new AsyncStorageFake(values)).openConversation({ text: 'Hello' });
    await settle();
    relaunch();
    const AppState = fakeAppState('background');
    const client = rn(new AsyncStorageFake(values, 100), AppState);
    client.subscribe(() => {});
    await settle(50);
    AppState.set('active');
    const before = inlet.asked('GET', '/conversations').length;
    await settle(600_000);
    expect(inlet.asked('GET', '/conversations').length - before).toBeGreaterThanOrEqual(9);
  });

  it('finds its conversations and what waits after a launch, in a store that is slow', async () => {
    const store = new AsyncStorageFake();
    const c = rn(store).openConversation({ text: 'one' });
    await settle();
    inlet.offline = true;
    c.send({ text: 'two' });
    c.send({ text: 'three' });
    await settle();
    expect([...store.values.keys()].every((key) => key.startsWith('inlet-sdk:support-'))).toBe(true);
    relaunch();
    inlet.offline = false;
    rn(store);
    await settle();
    expect(inlet.devices).toHaveLength(1);
    expect(inlet.conversations[0]!.entries.map((e) => e.text)).toEqual(['one', 'two', 'three']);
    expect([...store.values.keys()].filter((key) => /queue.*:.*:/.test(key.slice(10)))).toEqual([]);
  });

  it('stores what changes of a message that waits: whose it became', async () => {
    const store = new AsyncStorageFake();
    inlet.offline = true;
    const client = rn(store);
    client.openConversation({ text: 'before' });
    await settle();
    client.setUserId('ann');
    await settle();
    relaunch();
    inlet.offline = false;
    rn(store, undefined, { userId: 'bob', getUserToken: async () => inlet.token('bob') });
    await settle();
    expect(inlet.conversations).toEqual([]);
    relaunch();
    rn(store, undefined, { userId: 'ann', getUserToken: async () => inlet.token('ann') });
    await settle();
    expect(inlet.messagesOf('ann')).toEqual(['before']);
  });

  it('keeps what it stores under maxStoreBytes, the oldest going first, and says so', async () => {
    const store = new AsyncStorageFake();
    inlet.offline = true;
    const client = rn(store, undefined, { maxStoreBytes: 20_000 });
    for (let at = 0; at < 5; at += 1) client.openConversation({ text: `${at} ${'é'.repeat(4_000)}` });
    await settle();
    const stored = JSON.stringify([...store.values.values()]);
    expect(new TextEncoder().encode(stored).length).toBeLessThan(25_000);
    expect(stored).toContain('4 é');
    expect(stored).not.toContain('0 é');
    expect(said.join()).toContain('oldest');
  });

  it('works in memory when the store fails, and says so', async () => {
    const store = new AsyncStorageFake();
    store.fails = true;
    const c = rn(store).openConversation({ text: 'Hello' });
    // The secret may be there: it is waited for (ruling R36).
    await settle(31_000);
    c.send({ text: 'Again' });
    await settle();
    expect(inlet.devices).toHaveLength(1);
    expect(inlet.conversations[0]!.entries.map((e) => e.text)).toEqual(['Hello', 'Again']);
    expect(said.filter((line) => /storage/i.test(line))).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('reads a user token, whatever its length and letters', async () => {
    for (const userId of ['a', 'zoé', 'ann', '日本']) {
      const client = rn(new AsyncStorageFake(), undefined, { userId, getUserToken: async () => inlet.token(userId) });
      client.openConversation({ text: `of ${userId}` });
      await settle();
      expect(inlet.messagesOf(userId)).toEqual([`of ${userId}`]);
      relaunch();
    }
    expect(errors).toEqual([]);
  });

  it('sends the images of a picker as React Native takes them, { uri, name, type }', async () => {
    const parts: unknown[] = [];
    vi.stubGlobal('FormData', class { append(...part: unknown[]) { parts.push(part); } });
    inlet.respond = ({ path }) => (path === '/uploads' ? Response.json({ attachment: { id: 'sat_1' }, participantSecret: null }) : undefined);
    const file = { uri: 'file:///a.jpg', name: 'a.jpg', type: 'image/jpeg' };
    const fetchImpl: typeof fetch = (input, init) => inlet.fetch(input, String(input).endsWith('/uploads') ? { method: 'POST' } : init);
    rn(new AsyncStorageFake(), undefined, { fetch: fetchImpl }).openConversation({ text: 'Look', images: [file] });
    await settle();
    expect(parts[0]).toEqual(['file', file]);
  });

  it('uses the source of random values it is given', async () => {
    const random = vi.fn((bytes: Uint8Array) => bytes.fill(7));
    rn(new AsyncStorageFake(), undefined, { random }).openConversation({ text: 'Hello' });
    expect(random).toHaveBeenCalled();
  });

  it('imports nothing, and touches no browser global when loaded (SU-169)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inlet-support-rn-'));
    try {
      const outfile = join(dir, 'react-native.mjs');
      await build({ entryPoints: ['src/support/react-native.ts'], bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], external: ['react', 'react-native', '@react-native*', 'node:*'], outfile });
      browserSafe([outfile]);
      reactNativeSafe([outfile]);
      expect(readFileSync(outfile, 'utf8')).not.toMatch(/^\s*import\s|\brequire\(/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
