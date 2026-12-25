import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedIdentity } from '../src/identity.js';
import { init } from '../src/support/browser.js';
import { queueKey } from '../src/support/client.js';
import { MessageStore } from '../src/support/message-store.js';
import type { SupportClient, SupportInitOptions } from '../src/support/index.js';
import { browserSize } from '../build-checks.mjs';
import { CHROME_MAC, fakeLocks } from './analytics-helpers.js';
import { ARRIVALS, DATABASE, FakeSupport, KEY, MOMENTS, resetSupportSlots } from './support-helpers.js';

/**
 * `inlet-sdk/support/browser` (Customer Support SU-165 to SU-169): the tabs of one origin, several clients in
 * one process over one `localStorage`, one lock manager and one broadcast channel.
 */

type Listener = (event: { key?: string | null }) => void;
class Page {
  document = { visibilityState: 'visible' };
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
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
  private readonly views = new Map<Map<string, string>, Page | undefined>();
  private readonly channels = new Set<{ name: string; onmessage: ((event: { data: unknown }) => void) | null }>();
  full = false;
  /** The messages that wait cannot be read. */
  unreadable = false;
  constructor(readonly lag = 0) {}

  private readonly mapOf = new Map<Storage, Map<string, string>>();
  /** Where the changes of the other tabs are told, as the `storage` event. */
  tell(storage: Storage, page: Page) {
    this.views.set(this.mapOf.get(storage)!, page);
  }
  storage(page?: Page): Storage {
    const mine = new Map(this.disk);
    this.views.set(mine, page);
    const write = (key: string | null, apply: (map: Map<string, string>) => void) => {
      apply(mine);
      apply(this.disk);
      // What the others come to see is what is stored by then: of two that wrote together, all see the last.
      for (const [view, other] of this.views) {
        if (view === mine) continue;
        const tell = () => {
          view.clear();
          for (const [name, value] of this.disk) view.set(name, value);
          other?.fire('storage', { key });
        };
        this.lag ? setTimeout(tell, this.lag) : tell();
      }
    };
    const storage = {
      get length() {
        return mine.size;
      },
      key: (at: number) => [...mine.keys()][at] ?? null,
      getItem: (key: string) => {
        if (this.unreadable && key.includes('queue')) throw new DOMException('no', 'InvalidStateError');
        return mine.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (this.full) throw new DOMException('full', 'QuotaExceededError');
        write(key, (map) => map.set(key, value));
      },
      // Nothing is told of what was not there.
      removeItem: (key: string) => void (mine.has(key) && write(key, (map) => map.delete(key))),
      clear: () => write(null, (map) => map.clear()),
    };
    this.mapOf.set(storage, mine);
    return storage;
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
    { localStorage: origin.storage(page), locks: origin.locks, channel: origin.channel, page, ...deps },
  );
  tabs.push(client);
  return Object.assign(client, { page });
}
/** A tab that can be stopped, as a phone does with the page that was just left: it answers nobody, and hears of no answer. */
function suspendable(origin: Origin, more: Partial<SupportInitOptions> = {}, deps: Partial<Deps> = {}) {
  let awake: Promise<void> | null = null;
  let wake = () => {};
  const channel = (name: string) => {
    const real = origin.channel(name);
    return { postMessage: real.postMessage, close: real.close, set onmessage(hear: (event: { data: unknown }) => void) { real.onmessage = (event) => void (awake || hear(event)); } };
  };
  const stops: typeof fetch = async (...request) => {
    await awake;
    try {
      return await slow(...request);
    } finally {
      await awake;
    }
  };
  // How often it looks in the store.
  let reads = 0;
  const local = origin.storage();
  const { getItem } = local;
  local.getItem = (key) => ((reads += 1), getItem(key));
  const client = open(origin, { fetch: stops, ...more }, { channel, localStorage: local, ...deps });
  origin.tell(local, client.page);
  return Object.assign(client, {
    reads: () => reads,
    suspend: () => {
      awake ??= new Promise((resolve) => (wake = resolve));
    },
    wake: () => {
      awake = null;
      wake();
      client.page.fire('visibilitychange');
    },
    isSuspended: () => awake !== null,
  });
}

const subjects = (client: SupportClient) => client.getSnapshot().conversations.map((c) => c.subject).toSorted();
const reads = (id: string) => inlet.asked('GET', `/conversations/${id}`).length;

describe('who comes while it starts', () => {
  it.each(ARRIVALS)('%s: the first who signed in reads what nobody had written, and nobody else (round 5)', async (_said, people, reads) => {
    for (const [before, between] of MOMENTS) {
      inlet = new FakeSupport();
      const origin = new Origin();
      const first = open(origin);
      first.openConversation({ text: 'before' });
      await settle();
      first.close();
      const client = open(origin);
      if (before > 0) await settle(before);
      for (const [at, person] of people.entries()) {
        if (at === 1 && between > 0) await settle(between);
        client.setUserId(person);
      }
      void client.refresh();
      await settle();
      expect(subjects(client), `${before} ms, then ${between}`).toEqual(reads ? ['before'] : []);
      client.close();
    }
  });
});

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
    expect([...origin.disk].filter(([key, value]) => key.includes('queue') && !JSON.parse(value).left)).toEqual([]);
    expect(JSON.stringify([...origin.disk])).not.toContain('"text":"a');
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

  it('a store that cannot be read for a moment is not taken for an empty one', async () => {
    const origin = new Origin();
    const local = origin.storage();
    const { getItem } = local;
    inlet.offline = true;
    const client = open(origin, {}, { localStorage: local });
    client.openConversation({ text: 'Hello' });
    await settle();
    local.getItem = () => {
      throw new DOMException('no', 'InvalidStateError');
    };
    client.page.fire('visibilitychange');
    await settle();
    local.getItem = getItem;
    inlet.offline = false;
    client.page.fire('online');
    await settle();
    expect(subjects(client)).toEqual(['Hello']);
    expect(inlet.conversations).toHaveLength(1);
  });

  it('what a tab writes while it cannot read the store takes nothing of another tab away, and is stored soon after', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const [a, b] = [open(origin), open(origin)];
    await settle();
    b.openConversation({ text: 'of B' });
    await settle();
    origin.unreadable = true;
    a.openConversation({ text: 'of A' });
    await settle();
    expect(JSON.stringify([...origin.disk])).toContain('of B');
    origin.unreadable = false;
    await settle(15_000);
    for (const text of ['of A', 'of B']) expect(JSON.stringify([...origin.disk])).toContain(text);
    expect(subjects(a)).toEqual(['of A']);
  });

  it('what was sent while the store could not be read is not taken for something that waits', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const client = open(origin);
    const c = client.openConversation({ text: 'Look', images: [new File([new Uint8Array([1])], 'a.png')] });
    await settle();
    origin.unreadable = true;
    inlet.offline = false;
    client.page.fire('online');
    await settle(3_000);
    expect(c.getSnapshot().entries).toMatchObject([{ text: 'Look', status: 'sent' }]);
    origin.unreadable = false;
    await settle(15_000);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
    expect(client.getSnapshot().conversations).toHaveLength(1);
    expect(JSON.stringify([...origin.disk])).not.toContain('Look');
  });

  it('forget at a launch where the store cannot be read is done once it can, also when the client was closed since', async () => {
    for (const closes of [false, true]) {
      const origin = new Origin();
      inlet.offline = true;
      const before = open(origin);
      before.openConversation({ text: 'old' });
      await settle();
      before.close();
      origin.unreadable = true;
      const client = open(origin);
      await done(client.forget());
      if (closes) client.close();
      origin.unreadable = false;
      inlet.offline = false;
      await settle(20_000);
      expect(JSON.stringify([...origin.disk]), String(closes)).not.toContain('old');
      expect(inlet.conversations).toEqual([]);
    }
  });

  it('forget leaves what another tab writes after it, also when it could be done only later', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const [a, b] = [open(origin), open(origin)];
    a.openConversation({ text: 'old' });
    await settle();
    origin.unreadable = true;
    await done(a.forget());
    origin.unreadable = false;
    b.openConversation({ text: 'new' });
    await settle(15_000);
    expect(JSON.stringify([...origin.disk])).not.toContain('old');
    expect(JSON.stringify([...origin.disk])).toContain('new');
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

describe('several tabs, and a message that waits', () => {
  /** Without what only says which conversation a key became. */
  const waiting = (origin: Origin) => [...origin.disk].filter(([key, value]) => key.includes('queue') && !JSON.parse(value).left);
  const shot = () => new File([new Uint8Array([1])], 'a.png', { type: 'image/png' });
  /** Requests on this path take that long. */
  const slowly = (path: string, ms: number) => {
    inlet.respond = async (asked) => {
      if (asked.method === 'POST' && asked.path === path) await new Promise((resolve) => setTimeout(resolve, ms));
      return undefined;
    };
  };
  const failed = (client: SupportClient) => client.getSnapshot().conversations.flatMap(({ id }) => client.conversation(id).getSnapshot().entries).filter(({ status }) => status === 'failed');

  it('one whose image is on its way is not shown as failed by a tab that opens meanwhile, nor stored again', async () => {
    const origin = new Origin();
    slowly('/uploads', 4_000);
    open(origin).openConversation({ text: 'Look', images: [shot()] });
    await settle(500);
    const later = open(origin);
    later.subscribe(() => {});
    for (let step = 0; step < 20; step += 1) {
      await settle(500);
      expect(failed(later)).toEqual([]);
    }
    expect(waiting(origin)).toEqual([]);
    expect(inlet.conversations.map((c) => c.entries.length)).toEqual([1]);
    expect(subjects(later)).toEqual(['Look']);
  });

  it('what one tab forgets no other sends, whoever wrote it', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const a = open(origin);
    await settle();
    a.openConversation({ text: 'of A' });
    await settle();
    const c = open(origin);
    await settle();
    c.openConversation({ text: 'of C' });
    await settle();
    await done(a.forget());
    inlet.offline = false;
    for (const client of [a, c]) (client as unknown as { page: Page }).page.fire('online');
    await minutes(10);
    expect(inlet.conversations).toEqual([]);
    expect(inlet.devices).toEqual([]);
    expect(subjects(c)).toEqual([]);
    expect(origin.disk.size).toBe(0);
  });

  it('nor when it waited for its turn to make the device, or with an image that waited for the network', async () => {
    const origin = new Origin();
    const [a, b, c] = [open(origin), open(origin), open(origin)];
    await settle();
    slowly('/conversations', 3_000);
    a.openConversation({ text: 'on its way' });
    await settle(500);
    b.openConversation({ text: 'waits its turn' });
    await settle(500);
    await done(c.forget());
    await minutes(5);
    expect(inlet.conversations.map((one) => one.subject)).toEqual(['on its way']);

    await done(c.forget());
    inlet.offline = true;
    b.openConversation({ text: 'Look', images: [shot()] });
    await settle();
    await done(c.forget());
    inlet.offline = false;
    await minutes(10);
    expect(inlet.uploads).toEqual([]);
    expect(inlet.conversations).toHaveLength(1);
  });

  it('without locks, a tab that opens does not send the first message of another too', async () => {
    const origin = new Origin();
    slowly('/conversations', 3_000);
    open(origin, {}, { locks: null }).openConversation({ text: 'Hello' });
    await settle(300);
    const later = open(origin, {}, { locks: null });
    await settle(8_000);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
    await done(later.refresh());
    await settle(5_000);
    expect(subjects(later)).toEqual(['Hello']);
  });

  const arrived = () => inlet.conversations.map((c) => c.entries.map((entry) => [entry.text, entry.attachments.length]));

  it('an image that waits offline in a tab that is suspended is not lost to the tab that opens', async () => {
    const origin = new Origin();
    const a = suspendable(origin);
    await settle();
    inlet.offline = true;
    a.openConversation({ text: 'Look', images: [shot()] });
    await settle();
    a.suspend();
    const c = open(origin);
    await settle();
    expect(failed(c)).toMatchObject([{ text: 'Look', reason: 'images-lost' }]);
    c.page.fire('visibilitychange');
    await settle();
    expect(failed(c)).toHaveLength(1);
    inlet.offline = false;
    a.wake();
    await settle(5_000);
    expect(arrived()).toEqual([[['Look', 1]]]);
    expect(failed(c)).toEqual([]);
    expect(waiting(origin)).toEqual([]);
  });

  it('and is not shown as failed any more once its tab answers again, offline still', async () => {
    const origin = new Origin();
    const a = suspendable(origin);
    await settle();
    inlet.offline = true;
    a.openConversation({ text: 'Look', images: [shot()] });
    await settle();
    a.suspend();
    const c = open(origin);
    await settle();
    expect(failed(c)).toHaveLength(1);
    a.wake();
    c.page.fire('visibilitychange');
    await settle();
    expect(failed(c)).toEqual([]);
    expect(a.getSnapshot().conversations).toHaveLength(1);
  });

  it('what another tab has now is waited for in peace, and taken back when that tab is gone and somebody writes', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const a = suspendable(origin);
    const shown = a.openConversation({ text: 'Hello' });
    await settle();
    a.suspend();
    const c = suspendable(origin);
    await settle();
    a.wake();
    await settle();
    c.suspend();
    inlet.offline = false;
    await settle(20_000);
    const before = a.reads();
    await settle(20_000);
    expect(a.reads() - before).toBeLessThan(100);
    expect(arrived()).toEqual([]);
    c.close();
    shown.send({ text: 'More' });
    await settle(20_000);
    expect(arrived()).toEqual([[['Hello', 0], ['More', 0]]]);
  });

  it('nor one whose upload was under way', async () => {
    const origin = new Origin();
    slowly('/uploads', 5_000);
    const a = suspendable(origin);
    a.openConversation({ text: 'Look', images: [shot()] });
    await settle(500);
    a.suspend();
    const c = open(origin);
    await settle(2_000);
    expect(failed(c)).toHaveLength(1);
    a.wake();
    await settle(5_000);
    expect(arrived()).toEqual([[['Look', 1]]]);
    expect(failed(c)).toEqual([]);
  });

  it('one whose tab never comes back stays failed in each tab, until it is discarded in one or seven days have passed', async () => {
    const origin = new Origin();
    inlet.offline = true;
    for (const text of ['one', 'two']) {
      const a = open(origin);
      a.openConversation({ text, images: [shot()] });
      await settle();
      a.close();
    }
    const [c, d] = [open(origin), open(origin)];
    await settle();
    for (const client of [c, d]) expect(failed(client).map(({ text }) => text).toSorted()).toEqual(['one', 'two']);
    const one = c.getSnapshot().conversations.find(({ subject }) => subject === 'one')!;
    const conversation = c.conversation(one.id);
    conversation.discard((conversation.getSnapshot().entries[0] as { messageId: string }).messageId);
    await settle();
    for (const client of [c, d]) expect(failed(client).map(({ text }) => text)).toEqual(['two']);
    vi.setSystemTime(Date.now() + 8 * 86_400_000);
    const later = open(origin);
    await settle();
    expect(failed(later)).toEqual([]);
    expect(waiting(origin)).toEqual([]);
  });

  it('a conversation that is shown follows its message when another tab sends it', async () => {
    for (const sentFirst of [true, false]) {
      inlet = new FakeSupport();
      const origin = new Origin();
      inlet.offline = true;
      const a = suspendable(origin);
      const shown = a.openConversation({ text: 'Hello' });
      shown.subscribe(() => {});
      await settle();
      a.suspend();
      const c = open(origin);
      await settle();
      if (sentFirst) {
        inlet.offline = false;
        c.page.fire('online');
        await settle(3_000);
      }
      a.wake();
      await settle();
      expect(shown.getSnapshot().entries.map(({ text }) => text), String(sentFirst)).toEqual(['Hello']);
      shown.send({ text: 'More' });
      await settle();
      inlet.offline = false;
      for (const { page } of [c, a]) page.fire('online');
      await settle(10_000);
      expect(arrived(), String(sentFirst)).toEqual([[['Hello', 0], ['More', 0]]]);
      expect(shown.getSnapshot().entries.map(({ text, status }) => [text, status])).toEqual([['Hello', 'sent'], ['More', 'sent']]);
      for (const tab of tabs.splice(0)) tab.close();
    }
  });

  it('what says that a conversation was opened makes no page ask that did not show it (SU-167), and is not written again once forgotten', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const a = suspendable(origin);
    a.openConversation({ text: 'Hello' }).send({ text: 'and more' });
    await settle();
    a.suspend();
    const c = open(origin);
    await settle();
    inlet.offline = false;
    c.page.fire('online');
    await settle(5_000);
    const notes = () => [...origin.disk].filter(([key, value]) => key.includes(queueKey({ baseUrl: 'https://inlet.example.com', databaseId: DATABASE } as SupportInitOptions)) && JSON.parse(value).left);
    expect(notes()).toHaveLength(1);
    c.page.show(false);
    const before = inlet.requests.length;
    const idle = open(origin);
    await minutes(10);
    expect(inlet.requests.length).toBe(before);
    expect(idle.getSnapshot().status).toBe('idle');

    await done(idle.forget());
    expect(notes()).toEqual([]);
    c.page.show(true);
    c.openConversation({ text: 'Another' });
    await settle(5_000);
    expect(notes()).toEqual([]);
  });

  it('one taken over goes to the conversation that was opened meanwhile', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const c = open(origin);
    c.openConversation({ text: 'Hello' });
    await settle();
    const [[name, stored]] = waiting(origin) as [[string, string]];
    inlet.offline = false;
    c.page.fire('online');
    await settle(3_000);
    expect(arrived()).toEqual([[['Hello', 0]]]);
    // What a tab that is gone had written after it, under the key it knew.
    const item = JSON.parse(stored) as { messageId: string; at: number; body: object };
    const messageId = 'b0e42fe7-31a5-4894-a441-007e5256afea';
    origin.storage().setItem(name.replace(item.messageId, messageId), JSON.stringify({ ...item, messageId, at: item.at + 1, by: 'gone', body: { ...item.body, text: 'More' } }));
    c.page.fire('online');
    await settle(10_000);
    expect(arrived()).toEqual([[['Hello', 0], ['More', 0]]]);
  });

  it('what is written elsewhere under a message whose image waits opens the one conversation', async () => {
    const origin = new Origin();
    const a = suspendable(origin);
    await settle();
    inlet.offline = true;
    const shown = a.openConversation({ text: 'Look', images: [shot()] });
    shown.subscribe(() => {});
    await settle();
    a.suspend();
    const c = open(origin);
    await settle();
    inlet.offline = false;
    c.conversation(c.getSnapshot().conversations[0]!.id).send({ text: 'Do you see it?' });
    await settle(3_000);
    a.wake();
    await settle(5_000);
    expect(arrived()).toEqual([[['Do you see it?', 0], ['Look', 1]]]);
    expect(shown.getSnapshot().entries).toHaveLength(2);
  });

  it('a client closed while it asks whether another tab lives fails nowhere (SU-168)', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const a = open(origin);
    a.openConversation({ text: 'Hello' });
    await settle();
    const rejections: unknown[] = [];
    const hear = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', hear);
    try {
      open(origin).close();
      await settle();
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', hear);
    }
  });

  it('one of a tab that does not answer is taken over, and that tab leaves it when it comes back', async () => {
    const origin = new Origin();
    inlet.offline = true;
    let sent = 0;
    const own: typeof fetch = (input, init) => (init?.method === 'POST' && (sent += 1), slow(input, init));
    let isFrozen = false;
    const channel = (name: string) => {
      const real = origin.channel(name);
      return { postMessage: real.postMessage, close: real.close, set onmessage(hear: (event: { data: unknown }) => void) { real.onmessage = (event) => void (isFrozen || hear(event)); } };
    };
    const frozen = open(origin, { fetch: own }, { channel });
    await settle();
    frozen.openConversation({ text: 'Hello' });
    await settle();
    isFrozen = true;
    const next = open(origin);
    await settle();
    expect(subjects(next)).toEqual(['Hello']);
    isFrozen = false;
    sent = 0;
    inlet.offline = false;
    frozen.page.fire('online');
    await settle();
    expect(sent).toBe(0);
    next.page.fire('online');
    await settle();
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
  });

  it('one that a closed tab left is sent by the tab that is open, once it is online again', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const [a, b] = [open(origin), open(origin)];
    await settle();
    a.openConversation({ text: 'left behind' });
    await settle();
    a.close();
    inlet.offline = false;
    b.page.fire('online');
    await settle(3_000);
    expect(inlet.conversations.map((c) => c.subject)).toEqual(['left behind']);
  });

  it('one of somebody who left a tab that is still open is sent by the tab where they are', async () => {
    const origin = new Origin();
    const as = { userId: 'ann', getUserToken: async () => inlet.token(sharedIdentity().userId!) };
    const b = open(origin, { getUserToken: async () => inlet.token('ann') });
    await settle();
    const a = open(origin, as);
    inlet.offline = true;
    a.openConversation({ text: 'of Ann' });
    await settle();
    a.setUserId(null);
    inlet.offline = false;
    await settle();
    b.setUserId('ann');
    await settle(4_000);
    expect(inlet.messagesOf('ann')).toEqual(['of Ann']);
  });

  it('never takes those of another tab out of the store to make room', async () => {
    const origin = new Origin();
    inlet.offline = true;
    const [a, b] = [open(origin), open(origin)];
    await settle();
    for (const client of [a, b]) {
      for (let at = 0; at < 15; at += 1) client.openConversation({ text: `${at}` });
      await settle();
    }
    expect(waiting(origin)).toHaveLength(30);
  });
});

describe('random stories of several tabs', () => {
  /** mulberry32 */
  const dice = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const SEEDS = Number(process.env.SEEDS ?? 40);

  it('each message arrives once, whichever tab closes, hides, opens or loses an answer', async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const roll = dice(seed);
      const pick = <T>(from: T[]) => from[Math.floor(roll() * from.length)]!;
      inlet = new FakeSupport();
      inlet.limits.open = inlet.limits.message = inlet.limits.read = [10_000, 1_000];
      const origin = new Origin(pick([0, 5]));
      const withLocks = roll() < 0.5;
      const go = () => suspendable(origin, {}, withLocks ? {} : { locks: null });
      let here = [go()];
      let broke = false;
      const wrote: string[] = [];
      /** Each beside one that was shown in its conversation. */
      const together: [string, string][] = [];
      const withImage = new Map<string, SupportClient>();
      /** The tab that has their image was closed: they may have left before. */
      const lost = new Set<string>();
      const write = (client: SupportClient) => {
        const text = `m${wrote.length}`;
        const mine = client.getSnapshot().conversations;
        const images = roll() < 0.3 ? [new File([new Uint8Array([1])], `${text}.png`, { type: 'image/png' })] : [];
        wrote.push(text);
        if (images.length > 0) withImage.set(text, client);
        if (mine.length > 0 && roll() < 0.6) {
          const c = client.conversation(pick(mine).id);
          const shown = c.getSnapshot().entries[0];
          // When the first waits with its image in one tab, another opens the conversation with the next, and both may at the same moment.
          if (shown && (shown.status === 'sent' || shown.images.length === 0)) together.push([shown.text, text]);
          for (const image of images) c.addImage(image);
          c.send({ text });
        } else client.openConversation({ text, images });
      };
      // Without locks, two that begin together are the exception that the README names.
      write(here[0]!);
      if (!withLocks) await settle(3_000);
      for (let step = 0; step < 25; step += 1) {
        const act = roll();
        if (act < 0.4) write(pick(here));
        else if (act < 0.5 && here.length < 4) here.push(go());
        else if (act < 0.6 && here.length > 1) {
          const gone = pick(here);
          // What is in memory alone dies with it: it had the time to be stored.
          if (broke) {
            origin.unreadable = broke = false;
            await settle(6_000);
          }
          here = here.filter((one) => one !== gone);
          for (const [text, by] of withImage) if (by === gone) lost.add(text);
          gone.close();
          // A page that is closed keeps no lock and no request, whatever it was doing.
          gone.wake();
        } else if (act < 0.7) inlet.offline = !inlet.offline;
        else if (act < 0.8) inlet.loseAnswers += 1;
        else if (act < 0.9) pick(here).page.show(roll() < 0.5);
        else if (act < 0.95) pick(here).suspend();
        else if (act < 0.97) origin.unreadable = broke = true;
        else pick(here).wake();
        await settle(pick([0, 1, 40, 400, 3_000]));
        if (roll() < 0.5) origin.unreadable = false;
      }
      inlet.offline = false;
      inlet.loseAnswers = 0;
      origin.unreadable = false;
      for (const client of here) {
        client.wake();
        client.page.show(true);
      }
      await minutes(12);
      for (const { page } of here) page.fire('online');
      await minutes(2);
      // A tab closed before the answer to its very first message took its device along: that message is sent again as another's
      // (DECISIONS 38.17), and nothing else is there twice, or out of reach.
      const secret = JSON.parse([...origin.disk].find(([key]) => key.includes('participant'))![1]).secret;
      const device = inlet.devices.find((one) => one.secret === secret)!;
      const readable = inlet.conversations.filter((c) => c.owner === `d:${device.id}`);
      const arrived = new Map(readable.flatMap((c) => c.entries.map((entry) => [entry.text, c.id] as const)));
      expect(readable.flatMap((c) => c.entries), `seed ${seed}: once`).toHaveLength(arrived.size);
      for (const c of inlet.conversations) if (!readable.includes(c)) expect(c.entries.filter(({ text }) => !arrived.has(text)), `seed ${seed}: out of reach`).toEqual([]);
      expect(wrote.filter((text) => !arrived.has(text) && !lost.has(text)), `seed ${seed}: lost`).toEqual([]);
      for (const [one, two] of together) if (arrived.has(one) && arrived.has(two)) expect([one, two, arrived.get(two)], `seed ${seed}`).toEqual([one, two, arrived.get(one)]);
      expect([...origin.disk].filter(([key, value]) => key.includes('queue') && !JSON.parse(value).left && !lost.has(JSON.parse(value).body.text)), `seed ${seed}`).toEqual([]);
      // All of them can be read, also where a lost answer had the server make a second device.
      for (const client of here) {
        await done(client.refresh());
        expect(client.getSnapshot().conversations.filter(({ number }) => number > 0), `seed ${seed}`).toHaveLength(readable.length);
      }
      for (const tab of tabs.splice(0)) tab.close();
    }
  }, 60_000 + SEEDS * 1_000);
});

describe('several tabs, one of which signs in without tokens (R33)', () => {
  it('a tab where nobody is signed in does not take the place of a secret that is bound', async () => {
    const origin = new Origin();
    const a = open(origin, { userId: 'ann' });
    a.openConversation({ text: 'of Ann' });
    await settle();
    const bound = [...origin.disk.values()][0]!;
    const b = open(origin);
    const c = b.openConversation({ text: 'of nobody' });
    c.subscribe(() => {});
    await settle();
    expect([...origin.disk.values()]).toEqual([bound]);
    expect(said.filter((line) => /secret/.test(line))).toHaveLength(1);
    inlet.reply(inlet.conversations[1]!.id, 'Hi nobody');
    await settle(6_000);
    expect(c.getSnapshot().entries.at(-1)).toMatchObject({ text: 'Hi nobody' });
    // Its own ends: that of Ann stays.
    inlet.devices[1]!.secret = 'isp_other';
    await settle(6_000);
    expect([...origin.disk.values()]).toEqual([bound]);
    await done(a.refresh());
    expect(subjects(a)).toEqual(['of Ann']);
  });

  it('claims both when that somebody signs in there too, and what waited goes where it was written', async () => {
    const origin = new Origin();
    const more = { getUserToken: async () => inlet.token(sharedIdentity().userId!) };
    const a = open(origin, more);
    const c = a.openConversation({ text: 'first' });
    await settle();
    inlet.offline = true;
    a.setUserId('ann');
    c.send({ text: 'second' });
    await settle();
    a.close();
    inlet.offline = false;
    const b = open(origin, more);
    b.openConversation({ text: 'of nobody' });
    await settle(3_000);
    b.setUserId('ann');
    await settle(20_000);
    expect(inlet.conversations.map((one) => [one.owner, ...one.entries.map((entry) => entry.text)])).toEqual([['u:ann', 'first', 'second'], ['u:ann', 'of nobody']]);
    expect(errors.filter((reason) => reason === 'not-found')).toEqual([]);
  });

  it('and signs Ann out of the device all the same when it is told that nobody is there', async () => {
    const origin = new Origin();
    open(origin, { userId: 'ann' }).openConversation({ text: 'of Ann' });
    await settle();
    const b = open(origin);
    b.openConversation({ text: 'of nobody' });
    await settle();
    b.setUserId(null);
    expect([...origin.disk.values()].join()).not.toContain(inlet.devices[0]!.secret);
    expect([...origin.disk.values()].join()).toContain(inlet.devices[1]!.secret);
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

  it('a tab that subscribed before anybody wrote is told of the conversation another opens', async () => {
    const origin = new Origin();
    const [a, b] = [open(origin), open(origin)];
    b.subscribe(() => {});
    await minutes(1);
    a.openConversation({ text: 'Hello' });
    await settle();
    expect(subjects(b)).toEqual(['Hello']);
  });

  it('subscribing again at each render asks no more than the interval does, and does not put the next off', async () => {
    const { id, all } = await showing(1);
    const { client } = all[0]!;
    const c = client.conversation(id);
    const render = (times: number, ms: number) => {
      let stops: (() => void)[] = [];
      return (async () => {
        for (let at = 0; at < times; at += 1) {
          for (const stop of stops) stop();
          stops = [c.subscribe(() => {}), client.subscribe(() => {})];
          await settle(ms);
        }
        for (const stop of stops) stop();
      })();
    };
    all[0]!.release();
    let before = inlet.requests.length;
    await render(40, 50);
    expect(inlet.requests.length - before).toBeLessThanOrEqual(2);
    inlet.reply(id, 'Still asked for.');
    await render(12, 500);
    expect(c.getSnapshot().entries.at(-1)).toMatchObject({ text: 'Still asked for.' });
    // Nor does it try to send, or ask for a token, at each of them.
    let tried = 0;
    inlet.respond = ({ method }) => (method === 'POST' ? ((tried += 1), new Response(null, { status: 503 })) : undefined);
    const fresh = client.openConversation({ text: 'Not sent yet' });
    for (let at = 0; at < 40; at += 1) {
      fresh.subscribe(() => {})();
      await settle(50);
    }
    expect(tried).toBeLessThanOrEqual(2);
    before = inlet.requests.length;
  });

  it('pauses after a read that took all its time, whether it failed or not', async () => {
    const { id, all } = await showing(1);
    all[0]!.client.close();
    for (const answers of [false, true]) {
      const times: [from: number, to: number][] = [];
      const hanging: typeof fetch = async (input, request) => {
        if (request?.method !== 'GET' || !String(input).includes(id)) return inlet.fetch(input, request);
        const at = Date.now();
        try {
          await new Promise<void>((resolve, reject) => {
            if (answers) setTimeout(resolve, 15_000);
            request.signal!.addEventListener('abort', () => reject(new Error('aborted')));
          });
          return await inlet.fetch(input, request);
        } finally {
          times.push([at, Date.now()]);
        }
      };
      const client = open(new Origin(), { fetch: hanging, userId: 'ann', getUserToken: async () => inlet.token('ann') });
      inlet.conversations[0]!.owner = 'u:ann';
      const c = client.conversation(id);
      c.subscribe(() => {});
      for (let at = 0; at < 600; at += 1) {
        // Drawn again meanwhile.
        c.subscribe(() => {})();
        await settle(500);
      }
      const pauses = times.slice(1).map(([from], index) => from - times[index]![1]);
      expect(pauses.length).toBeGreaterThan(5);
      expect(Math.min(...pauses), String(answers)).toBeGreaterThanOrEqual(4_400);
      client.close();
    }
  });

  it('a page shown while an asynchronous store is read asks', async () => {
    const origin = new Origin();
    open(origin).openConversation({ text: 'Hello' });
    await settle();
    const page = new Page();
    page.document.visibilityState = 'hidden';
    const slowStore = { get: () => new Promise<null>((resolve) => setTimeout(resolve, 200, null)), set: () => {} };
    const client = open(origin, { store: slowStore }, { page });
    client.subscribe(() => {});
    await settle(50);
    page.show(true);
    await minutes(3);
    expect(subjects(client)).toEqual(['Hello']);
    const asked = inlet.requests.length;
    await minutes(3);
    expect(inlet.requests.length - asked).toBeGreaterThanOrEqual(2);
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
    expect(await browserSize('src/support/browser.ts', 16)).toBeLessThanOrEqual(16 * 1024);
  });
});
