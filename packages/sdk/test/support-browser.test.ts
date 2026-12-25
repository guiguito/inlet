import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedIdentity } from '../src/identity.js';
import { init } from '../src/support/browser.js';
import { MessageStore } from '../src/support/message-store.js';
import type { SupportClient, SupportInitOptions } from '../src/support/index.js';
import { browserSize } from '../build-checks.mjs';
import { CHROME_MAC, fakeLocks } from './analytics-helpers.js';
import { DATABASE, FakeSupport, KEY, resetSupportSlots } from './support-helpers.js';

/**
 * `inlet-sdk/support/browser` (Customer Support SU-165 to SU-169): the tabs of one origin, several clients in
 * one process over one `localStorage`, one lock manager and one broadcast channel.
 */

type Listener = () => void;
class Page {
  document = { visibilityState: 'visible' };
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
  show(visible: boolean) {
    this.document.visibilityState = visible ? 'visible' : 'hidden';
    this.fire('visibilitychange');
  }
}

/** One origin. `lag`: how long the other tabs, which may be other processes, take to see what one writes. */
class Origin {
  readonly disk = new Map<string, string>();
  readonly locks = fakeLocks();
  readonly said: string[] = [];
  private readonly views = new Set<Map<string, string>>();
  private readonly channels = new Set<{ name: string; onmessage: ((event: { data: unknown }) => void) | null }>();
  full = false;
  constructor(readonly lag = 0) {}

  storage(): Storage {
    const mine = new Map(this.disk);
    this.views.add(mine);
    const write = (apply: (map: Map<string, string>) => void) => {
      apply(mine);
      apply(this.disk);
      for (const view of this.views) if (view !== mine) this.lag ? setTimeout(() => apply(view), this.lag) : apply(view);
    };
    return {
      get length() {
        return mine.size;
      },
      key: (at: number) => [...mine.keys()][at] ?? null,
      getItem: (key: string) => mine.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (this.full) throw new DOMException('full', 'QuotaExceededError');
        write((map) => map.set(key, value));
      },
      removeItem: (key: string) => write((map) => map.delete(key)),
      clear: () => write((map) => map.clear()),
    };
  }
  channel = (name: string) => {
    const self = {
      name,
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (data: unknown) => {
        if (!this.channels.has(self)) throw new DOMException('closed', 'InvalidStateError');
        this.said.push(JSON.stringify(data));
        for (const other of this.channels) if (other !== self && other.name === name) setTimeout(() => this.channels.has(other) && other.onmessage?.({ data: structuredClone(data) }), 1);
      },
      close: () => void this.channels.delete(self),
    };
    this.channels.add(self);
    return self;
  };
  get open() {
    return this.channels.size;
  }
}

let inlet: FakeSupport;
let errors: string[];
let said: string[];
const tabs: SupportClient[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00.000Z') });
  vi.stubGlobal('navigator', { userAgent: CHROME_MAC, language: 'en_GB' });
  resetSupportSlots();
  inlet = new FakeSupport();
  errors = [];
  said = [];
});
afterEach(() => {
  for (const tab of tabs.splice(0)) tab.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetSupportSlots();
});

const settle = (ms = 2_000) => vi.advanceTimersByTimeAsync(ms);
const done = async (work: Promise<void>) => {
  await settle(200);
  await work;
};
const minutes = (n: number) => settle(n * 60_000);
type Deps = NonNullable<Parameters<typeof init>[1]>;

/** A network takes a while, which is when tabs meet. */
const slow: typeof fetch = async (...request) => {
  await new Promise((resolve) => setTimeout(resolve, 30));
  return inlet.fetch(...request);
};

/** A page load: its own client and its own shared identity. */
function open(origin: Origin, more: Partial<SupportInitOptions> = {}, deps: Partial<Deps> = {}): SupportClient & { page: Page } {
  resetSupportSlots();
  const page = new Page();
  const client = init(
    { baseUrl: 'https://inlet.example.com', publishableKey: KEY, databaseId: DATABASE, app: { version: '1.2.0' }, fetch: slow, onError: (reason) => errors.push(reason), debug: (message) => said.push(message), ...more },
    { localStorage: origin.storage(), locks: origin.locks, channel: origin.channel, page, ...deps },
  );
  tabs.push(client);
  return Object.assign(client, { page });
}
const subjects = (client: SupportClient) => client.getSnapshot().conversations.map((c) => c.subject).toSorted();
const reads = (id: string) => inlet.asked('GET', `/conversations/${id}`).length;

describe('several tabs that write', () => {
  for (const lag of [0, 20]) {
    it(`keeps both conversations when two tabs write first at the same moment (Review Focus 5), ${lag} ms apart`, async () => {
      const origin = new Origin(lag);
      const [tabA, tabB] = [open(origin), open(origin)];
      tabA.openConversation({ text: 'one' });
      tabB.openConversation({ text: 'two' });
      await settle();
      expect(inlet.devices).toHaveLength(1);
      const fresh = open(origin);
      await done(fresh.refresh());
      expect(subjects(fresh)).toEqual(['one', 'two']);
    });
  }

  it('makes one device too when both add an image first', async () => {
    const origin = new Origin();
    const png = () => new File([new Uint8Array([1])], 'a.png', { type: 'image/png' });
    open(origin).openConversation({ text: 'one', images: [png()] });
    open(origin).openConversation({ text: 'two', images: [png()] });
    await settle();
    expect(inlet.devices).toHaveLength(1);
    expect(inlet.conversations).toHaveLength(2);
  });

  it('stores what two tabs write at the same instant, without locks too, and a page opened later sends both, in order', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const [tabA, tabB] = [open(origin, {}, { locks: null }), open(origin, {}, { locks: null })];
    await settle();
    const a = tabA.openConversation({ text: 'a1' });
    const b = tabB.openConversation({ text: 'b1' });
    a.send({ text: 'a2' });
    b.send({ text: 'b2' });
    a.send({ text: 'a3' });
    await settle();
    for (const tab of tabs.splice(0)) tab.close();
    inlet.offline = false;
    open(origin);
    await settle();
    expect(inlet.conversations.map((c) => c.entries.map((e) => e.text)).toSorted()).toEqual([['a1', 'a2', 'a3'], ['b1', 'b2']]);
    expect([...origin.disk.keys()].filter((key) => key.includes('queue'))).toEqual([]);
  });

  it('a tab does not store again what another has sent meanwhile', () => {
    const map = new Map<string, string>();
    const place = { keys: () => [...map.keys()], getItem: (name: string) => map.get(name) ?? null, setItem: (name: string, value: string) => void map.set(name, value), removeItem: (name: string) => void map.delete(name) };
    const [one, two] = [new MessageStore(place), new MessageStore(place)];
    one.set('q', JSON.stringify([{ messageId: 'a', at: 1 }]));
    const seen = two.get('q');
    one.get('q');
    one.set('q', '[]');
    two.set('q', seen);
    expect([...map]).toEqual([]);
  });

  it('forget takes away what another tab had stored too', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const [tabA, tabB] = [open(origin), open(origin)];
    await settle();
    tabB.openConversation({ text: 'secret words' });
    await settle();
    expect(JSON.stringify([...origin.disk])).toContain('secret words');
    await tabA.forget();
    expect(JSON.stringify([...origin.disk])).not.toContain('secret words');
  });

  it('goes on without the lock when none can be had, and does the work once', async () => {
    const origin = new Origin();
    const refusing = { request: async () => Promise.reject(new DOMException('no', 'SecurityError')) };
    // Another page holds it, frozen: the request ends by its signal.
    const frozen = { request: (_name: string, { signal }: { signal?: AbortSignal }) => new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted')))) };
    open(origin, {}, { locks: refusing }).openConversation({ text: 'one' });
    await settle();
    expect(inlet.conversations).toHaveLength(1);
    open(new Origin(), {}, { locks: frozen }).openConversation({ text: 'two' });
    await minutes(3);
    expect(inlet.conversations).toHaveLength(2);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(2);
  });

  it('does the work once when it fails under the lock', async () => {
    const client = open(new Origin());
    inlet.loseAnswers = 1;
    client.openConversation({ text: 'one' });
    await settle(1_000);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
    await minutes(1);
    expect(inlet.conversations).toHaveLength(1);
  });
});

describe('several tabs that read', () => {
  /** Tabs of one person, each showing the same conversation. */
  async function showing(count: number, more: Partial<SupportInitOptions> = {}) {
    const origin = new Origin();
    const first = open(origin, more);
    first.openConversation({ text: 'Hello' });
    await settle();
    const { id } = inlet.conversations[0]!;
    const all = [first, ...Array.from({ length: count - 1 }, () => open(origin, more))].map((client) => {
      const c = client.conversation(id);
      c.subscribe(() => {});
      client.subscribe(() => {});
      return Object.assign(c, { client });
    });
    await settle();
    return { origin, id, all };
  }

  it('one tab asks for all of an origin, and another goes on when it closes, is hidden or crashes', async () => {
    const { origin, id, all } = await showing(3);
    const during = async (ms: number) => {
      const before = reads(id);
      await settle(ms);
      return reads(id) - before;
    };
    // Alone, a tab asks about 60 times in five minutes.
    expect(await during(300_000)).toBeLessThanOrEqual(64);
    const lists = inlet.asked('GET', '/conversations').length;
    await minutes(10);
    expect(inlet.asked('GET', '/conversations').length - lists).toBeLessThanOrEqual(12);

    (all[0]!.client as unknown as { page: Page }).page.show(false);
    const left = await during(300_000);
    expect(left).toBeGreaterThanOrEqual(50);
    expect(left).toBeLessThanOrEqual(64);
    all[1]!.client.close();
    expect(await during(300_000)).toBeGreaterThanOrEqual(50);
    expect(origin.open).toBe(2);
  });

  it('a reply reaches every tab with the one that asked', async () => {
    const { id, all } = await showing(3);
    for (let round = 0; round < 10; round += 1) {
      inlet.reply(id, `Reply ${round}`);
      await settle(5_600);
      for (const c of all) expect(c.getSnapshot().entries.at(-1)).toMatchObject({ text: `Reply ${round}` });
    }
  });

  it('a hidden tab does not ask, and catches up when shown', async () => {
    const { id, all } = await showing(1);
    const { page } = all[0]!.client as unknown as { page: Page };
    page.show(false);
    const before = inlet.requests.length;
    await minutes(10);
    expect(inlet.requests.length).toBe(before);
    inlet.reply(id, 'Done.');
    page.show(true);
    await settle(100);
    expect(all[0]!.getSnapshot().entries.at(-1)).toMatchObject({ text: 'Done.' });
  });

  it('a page opened hidden asks once and does not go on, and one that comes online again asks at once', async () => {
    const { id, all, origin } = await showing(1);
    all[0]!.client.close();
    const page = new Page();
    page.document.visibilityState = 'hidden';
    const client = open(origin, {}, { page });
    client.subscribe(() => {});
    await minutes(10);
    expect(inlet.asked('GET', '/conversations').length).toBeLessThanOrEqual(3);
    page.show(true);
    client.conversation(id).subscribe(() => {});
    inlet.offline = true;
    await minutes(10);
    inlet.offline = false;
    inlet.reply(id, 'Back.');
    page.fire('online');
    await settle(100);
    expect(client.conversation(id).getSnapshot().entries.at(-1)).toMatchObject({ text: 'Back.' });
  });

  it('never takes for its own changes an answer from before them', async () => {
    const { id, all } = await showing(2);
    const [a, b] = all;
    for (let round = 0; round < 8; round += 1) {
      inlet.reply(id, `Reply ${round}`);
      await settle(5_700);
      expect(a!.getSnapshot().entries.at(-1)).toMatchObject({ text: `Reply ${round}` });
      a!.markRead();
      b!.client.openConversation({ text: `Other ${round}` });
      for (let step = 0; step < 12; step += 1) {
        await settle(500);
        expect(a!.getSnapshot().conversation!.unread).toBe(0);
        expect(b!.client.getSnapshot().conversations.some((c) => c.subject === `Other ${round}`)).toBe(true);
      }
      inlet.limits.open = [1000, 1000];
    }
  });

  it('does not take an answer that another tab asked for before this one wrote', async () => {
    const origin = new Origin();
    let late = 0;
    const lagging: typeof fetch = async (...request) => {
      const answer = await inlet.fetch(...request);
      await new Promise((resolve) => setTimeout(resolve, late));
      return answer;
    };
    const a = open(origin);
    a.openConversation({ text: 'first' });
    await settle();
    const b = open(origin, { fetch: lagging });
    for (const client of [a, b]) client.subscribe(() => {});
    await done(b.refresh());
    await done(a.refresh());
    late = 1_000;
    // So that the answer is a whole list, without what is written next.
    inlet.reply(inlet.conversations[0]!.id, 'Hi');
    const asked = b.refresh();
    await settle(100);
    a.openConversation({ text: 'second' });
    for (let step = 0; step < 20; step += 1) {
      await settle(100);
      expect(subjects(a)).toEqual(['first', 'second']);
    }
    await asked;
  });

  it('refresh asks the server, whatever another tab got a moment ago', async () => {
    const { id, all } = await showing(2);
    await done(all[0]!.client.refresh());
    inlet.reply(id, 'New.');
    await done(all[1]!.client.refresh());
    expect(all[1]!.getSnapshot().entries.at(-1)).toMatchObject({ text: 'New.' });
  });

  it('tabs of different people, databases or keys never share an answer, and none is held once its person left', async () => {
    const origin = new Origin();
    const as = (userId: string) => ({ userId, getUserToken: async () => inlet.token(userId) });
    const [ann, bob] = [open(origin, as('ann')), open(origin, as('bob'))];
    for (const client of [ann, bob]) client.subscribe(() => {});
    ann.openConversation({ text: 'of Ann' });
    bob.openConversation({ text: 'of Bob' });
    await minutes(10);
    expect(subjects(ann)).toEqual(['of Ann']);
    expect(subjects(bob)).toEqual(['of Bob']);
    const asked = inlet.asked('GET', '/conversations').length;
    await minutes(10);
    expect(inlet.asked('GET', '/conversations').length - asked).toBeGreaterThanOrEqual(18);

    // Another key: another channel. What passes there names the person by a hash, and holds no secret, token or key.
    expect(origin.said.length).toBeGreaterThan(10);
    for (const secret of ['ann', 'isp_', 'iut_', 'authorization']) expect(origin.said.join()).not.toContain(secret);
    const names: string[] = [];
    const channel = (name: string) => (names.push(name), origin.channel(name));
    open(origin, {}, { channel });
    open(origin, { publishableKey: 'ipk_other' }, { channel });
    open(origin, { databaseId: 'sup_other' }, { channel });
    open(origin, { baseUrl: 'https://other.example.com' }, { channel });
    await settle(10);
    expect(new Set(names).size).toBe(4);
  });

  it('somebody who comes back to a tab is not shown what the tab had heard before they left', async () => {
    const origin = new Origin();
    const as = { userId: 'ann', getUserToken: async () => inlet.token('ann') };
    const [one, two] = [open(origin, as), open(origin, as)];
    for (const client of [one, two]) client.subscribe(() => {});
    one.openConversation({ text: 'first' });
    await minutes(3);
    two.setUserId(null);
    expect(two.getSnapshot().conversations).toEqual([]);
    inlet.conversations[0]!.subject = 'renamed';
    two.setUserId('ann');
    await settle(100);
    expect(subjects(two)).toEqual(['renamed']);
  });
});

describe('where something is missing', () => {
  it('works in memory without localStorage, locks or a channel, and says so once', async () => {
    const client = open(new Origin(), {}, { localStorage: null, locks: null, channel: null });
    const c = client.openConversation({ text: 'Hello' });
    await settle();
    c.send({ text: 'Again' });
    c.subscribe(() => {});
    await minutes(1);
    expect(inlet.conversations[0]!.entries.map((e) => e.text)).toEqual(['Hello', 'Again']);
    expect(said.filter((line) => /storage/i.test(line))).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('works in memory when the store is full or refuses, and says so once', async () => {
    const origin = new Origin();
    origin.full = true;
    const client = open(origin);
    const c = client.openConversation({ text: 'Hello' });
    await settle();
    c.send({ text: 'Again' });
    await settle();
    expect(inlet.devices).toHaveLength(1);
    expect(inlet.conversations[0]!.entries.map((e) => e.text)).toEqual(['Hello', 'Again']);
    expect(said.filter((line) => /storage/i.test(line))).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('works where reading localStorage or opening a channel throws', async () => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new DOMException('no', 'SecurityError'); } });
    try {
      const client = open(new Origin(), {}, { localStorage: undefined, channel: () => { throw new DOMException('no', 'SecurityError'); } });
      client.openConversation({ text: 'Hello' });
      await settle();
      expect(inlet.conversations).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });
});

describe('the entry', () => {
  it('stores the secret in localStorage once the person has written, and never before (SU-165)', async () => {
    const origin = new Origin();
    const client = open(origin);
    client.subscribe(() => {});
    await minutes(1);
    expect(origin.disk.size).toBe(0);
    expect(inlet.requests).toEqual([]);
    client.openConversation({ text: 'Hello' });
    await settle();
    expect([...origin.disk.keys()]).toEqual([expect.stringMatching(/^inlet-sdk:support-participant:/)]);
    expect([...origin.disk.values()][0]).toContain(inlet.devices[0]!.secret);
  });

  it('says the context of a page, without its address or its user agent (SU-166)', async () => {
    open(new Origin()).openConversation({ text: 'Hello' });
    await settle();
    const [{ body }] = inlet.asked('POST', '/conversations') as [{ body: unknown }];
    expect(body).toMatchObject({ context: { platform: 'web', os: { name: 'macOS' }, runtime: { name: 'Chrome' }, locale: 'en-GB', app: { version: '1.2.0' } } });
    expect(JSON.stringify(body)).not.toContain('Mozilla');
  });

  it('leaves no listener and no channel behind when closed', async () => {
    const origin = new Origin();
    const client = open(origin);
    await settle();
    expect(origin.open).toBe(1);
    client.close();
    expect(origin.open).toBe(0);
    expect([...client.page.listeners.values()].every((set) => set.size === 0)).toBe(true);
    expect(sharedIdentity()).toBeDefined();
  });

  it('stays under its limit (SU-169)', async () => {
    expect(await browserSize('src/support/browser.ts', 15)).toBeLessThanOrEqual(15 * 1024);
  });
});
