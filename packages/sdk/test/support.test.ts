import { CONFIG_ATTRIBUTE_KEY_PATTERN, CONFIG_CONTEXT_LIMITS } from '@inlet/shared/config-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init as initCrash } from '../src/crash/index.js';
import { sharedIdentity } from '../src/identity.js';
import { SupportClient, getClient, init, initWith, type OutgoingMessage, type SupportInitOptions } from '../src/support/index.js';
import { emailAddressSchema } from '@inlet/shared/email';
import { ADDRESS, ATTRIBUTES } from '../src/support/client.js';
import { json } from './analytics-helpers.js';
import { DATABASE, DiskStore, FakeSupport, KEY, resetSupportSlots } from './support-helpers.js';

const START = Date.parse('2026-12-25T10:00:00.000Z');
const BASE = 'https://inlet.example.com';
let inlet: FakeSupport;
let store: DiskStore;
let errors: [string, unknown][];

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  resetSupportSlots();
  inlet = new FakeSupport();
  store = new DiskStore();
  errors = [];
});
afterEach(() => {
  getClient()?.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const options = (more: Partial<SupportInitOptions> = {}): SupportInitOptions => ({
  baseUrl: BASE,
  publishableKey: KEY,
  databaseId: DATABASE,
  app: { version: '1.2.0' },
  store,
  fetch: inlet.fetch,
  onError: (reason, detail) => errors.push([reason, detail]),
  ...more,
});
/** With a backend that gives a token to whoever is signed in. */
const signedIn = (more: Partial<SupportInitOptions> = {}) => options({ getUserToken: async () => inlet.token(sharedIdentity().userId!), ...more });
const settle = (ms = 2_000) => vi.advanceTimersByTimeAsync(ms);
const restart = (o = options()) => {
  getClient()?.close();
  resetSupportSlots();
  return init(o);
};
const texts = (c: { getSnapshot(): { entries: { text: string }[] } }) => c.getSnapshot().entries.map((e) => e.text);
const statuses = (c: { getSnapshot(): { entries: { status: string }[] } }) => c.getSnapshot().entries.map((e) => e.status);
const reasons = () => errors.map(([reason]) => reason);
const png = (name = 'shot.png') => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
const secretOf = (r: { headers: Record<string, string> }) => r.headers['inlet-participant'];
const tokenOf = (r: { headers: Record<string, string> }) => r.headers['inlet-user-token'];

describe('requests', () => {
  it('makes no request for a person who never wrote, without getUserToken (SU-167)', async () => {
    const client = init(options());
    client.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(600_000);
    await client.refresh();
    expect(inlet.requests).toEqual([]);
    expect(store.dump()).toBe('[]');
  });

  it('makes none with getUserToken either, until somebody is signed in and the application asks', async () => {
    const ask = vi.fn(async () => inlet.token('A'));
    const client = init(options({ getUserToken: ask }));
    client.subscribe(() => {});
    await settle(600_000);
    expect(ask).not.toHaveBeenCalled();
    expect(inlet.requests).toEqual([]);
    client.setUserId('A');
    await settle();
    expect(inlet.asked('GET', '/conversations')).toHaveLength(1);
    expect(client.getSnapshot().status).toBe('ready');
  });

  it('polls every 5 s shown, 60 s in the foreground with something not solved, never in the background, within 10%', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'Hello' });
    await settle();
    const id = c.getSnapshot().conversation!.id;
    const times = async (path: string, ms: number) => {
      const before = inlet.asked('GET', path).length;
      await settle(ms);
      return inlet.asked('GET', path).length - before;
    };
    const lists = await times('/conversations', 660_000);
    expect(lists).toBeGreaterThanOrEqual(10);
    expect(lists).toBeLessThanOrEqual(12);
    expect(inlet.asked('GET', `/conversations/${id}`)).toHaveLength(0);

    const stop = c.subscribe(() => {});
    const reads = await times(`/conversations/${id}`, 55_000);
    expect(reads).toBeGreaterThanOrEqual(10);
    expect(reads).toBeLessThanOrEqual(13);

    client.background();
    expect(await times(`/conversations/${id}`, 600_000)).toBe(0);
    client.foreground();
    expect(await times(`/conversations/${id}`, 100)).toBe(1);
    stop();
    inlet.reply(id, 'Done.', 'solved');
    await client.refresh();
    expect(await times('/conversations', 600_000)).toBe(0);
  });

  it('varies each wait by up to 10%', async () => {
    const waits: number[] = [];
    const client = init(options());
    client.openConversation({ text: 'Hello' });
    await settle();
    let last = 0;
    inlet.respond = ({ method, path }) => {
      if (method === 'GET' && path.startsWith('/conversations')) {
        if (last) waits.push(Date.now() - last);
        last = Date.now();
      }
      return undefined;
    };
    await settle(3_600_000);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(54_000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(66_100);
    expect(new Set(waits).size).toBeGreaterThan(5);
  });

  it('waits Retry-After on 429', async () => {
    const client = init(options());
    let refuse = true;
    inlet.respond = ({ method }) => (method === 'POST' && refuse ? json(429, { error: { code: 'rate_limit_exceeded' } }, { 'retry-after': '120' }) : undefined);
    const c = client.openConversation({ text: 'one' });
    await settle();
    client.openConversation({ text: 'two' });
    await client.refresh();
    client.foreground();
    refuse = false;
    await settle(110_000);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
    expect(statuses(c)).toEqual(['sending']);
    await settle(30_000);
    expect(inlet.conversations.map((x) => x.subject)).toEqual(['one', 'two']);
    expect(reasons()).toEqual(['rate-limited']);

    inlet.respond = ({ method }) => (method === 'GET' ? json(429, {}, { 'retry-after': '300' }) : undefined);
    await client.refresh();
    const asked = inlet.asked('GET', /^\/conv/).length;
    inlet.respond = null;
    await client.refresh();
    await settle(290_000);
    expect(inlet.asked('GET', /^\/conv/)).toHaveLength(asked);
    await settle(45_000);
    expect(inlet.asked('GET', /^\/conv/).length).toBeGreaterThan(asked);
  });

  it('waits for a deployment that has no support, and says so once', async () => {
    inlet.caps = ['feedback'];
    const client = init(options());
    const c = client.openConversation({ text: 'Hello' });
    await settle(60_000);
    expect(reasons()).toEqual(['capability-missing']);
    expect(client.getSnapshot().status).toBe('unavailable');
    inlet.caps = ['support'];
    await settle(600_000);
    expect(statuses(c)).toEqual(['sent']);
  });
});

describe('messages', () => {
  it('shows a message at once, sends it in order, and keeps it through a restart', async () => {
    inlet.offline = true;
    const c = init(options()).openConversation({ text: 'one', subject: 'Help', email: 'a@example.com', name: 'Ada' });
    expect(texts(c)).toEqual(['one']);
    expect(statuses(c)).toEqual(['sending']);
    c.send({ text: 'two' });
    c.send({ text: 'three' });
    expect(texts(c)).toEqual(['one', 'two', 'three']);
    await settle();

    const client = restart();
    await settle(10);
    // Not opened yet: listed under an ID of the module's own, so that it can be shown.
    const [waiting] = client.getSnapshot().conversations;
    expect(waiting).toMatchObject({ number: 0, subject: 'Help', state: 'open' });
    const again = client.conversation(waiting!.id);
    expect(texts(again)).toEqual(['one', 'two', 'three']);
    inlet.offline = false;
    const flushed = vi.fn();
    void client.flush().then(flushed);
    await settle();
    expect(flushed).toHaveBeenCalled();
    expect(inlet.conversations).toHaveLength(1);
    expect(inlet.conversations[0]!.entries.map((e) => e.text)).toEqual(['one', 'two', 'three']);
    expect(statuses(again)).toEqual(['sent', 'sent', 'sent']);
    expect(again.getSnapshot().conversation).toMatchObject({ number: 1, subject: 'Help' });
    expect(client.getSnapshot().conversations).toHaveLength(1);
    // Asked for by the ID it had in an earlier snapshot, too.
    expect(texts(client.conversation(waiting!.id))).toEqual(['one', 'two', 'three']);
    expect(store.dump()).not.toContain('three');
  });

  it('stores a message once when its answer is lost, with the same body each time (Review Focus 1)', async () => {
    inlet.loseAnswers = 1;
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    await settle(30_000);
    inlet.loseAnswers = 1;
    client.setAttributes({ plan: 'pro' });
    c.send({ text: 'two' });
    await settle(30_000);
    expect(inlet.conversations).toHaveLength(1);
    expect(inlet.conversations[0]!.entries.map((e) => e.text)).toEqual(['one', 'two']);
    expect(statuses(c)).toEqual(['sent', 'sent']);
    const [first, repeat] = inlet.asked('POST', '/conversations');
    expect(repeat!.body).toEqual(first!.body);
    const sends = inlet.asked('POST', /messages$/);
    expect(sends[1]!.body).toEqual(sends[0]!.body);
    // The secret of the second answer is the one that works.
    expect(secretOf(sends[0]!)).toBe(inlet.devices[0]!.secret);
  });

  it('keeps the subject, the address and the name to the opening, and sends attributes when they change', async () => {
    const client = init(options({ attributes: { plan: 'free' }, locale: 'fr_FR', userId: 'A' }));
    const c = client.openConversation({ text: 'one', subject: 'S', email: 'a@example.com', name: 'Ada' });
    await settle();
    c.send({ text: 'two' });
    client.setAttributes({ plan: 'pro', beta: true });
    c.send({ text: 'three' });
    await settle();
    expect(errors).toEqual([]);
    const [open, two, three] = inlet.asked('POST', /^\/conversations/).map((r) => r.body);
    expect(open).toMatchObject({ subject: 'S', email: 'a@example.com', name: 'Ada', attributes: { plan: 'free' }, userId: 'A', context: { platform: 'other', locale: 'fr-FR', app: { version: '1.2.0' }, sdk: { name: 'inlet-sdk' } } });
    expect(open.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(open).not.toHaveProperty('installationId');
    expect(two).not.toHaveProperty('attributes');
    expect(three.attributes).toEqual({ plan: 'pro', beta: true });
  });

  it('attaches no identity with identity: false', async () => {
    init(options({ identity: false, userId: 'A' })).openConversation({ text: 'one' });
    await settle();
    expect(Object.keys(inlet.asked('POST', '/conversations')[0]!.body).sort()).toEqual(['context', 'messageId', 'text']);
  });

  it('queues what beforeSend returned, drops what it returned null for, and never sends what it failed on', async () => {
    let mode = 'change';
    const beforeSend = (message: OutgoingMessage) => {
      if (mode === 'null') return null;
      if (mode === 'throw') throw new Error('mine');
      return { ...message, text: message.text.replace('4242', '****'), extra: 1 } as OutgoingMessage;
    };
    const c = init(options({ beforeSend })).openConversation({ text: 'card 4242' });
    expect(texts(c)).toEqual(['card ****']);
    await settle();
    mode = 'null';
    c.send({ text: 'dropped' });
    mode = 'throw';
    c.send({ text: 'failed' });
    await settle();
    expect(c.getSnapshot().entries.map((e) => [e.text, e.status])).toEqual([['card ****', 'sent'], ['failed', 'failed']]);
    expect(inlet.stored).toHaveLength(1);
    expect(store.dump()).not.toContain('4242');
  });

  it('takes a refusal as final, says why, and goes on with the next', async () => {
    const client = init(options());
    const bad = client.openConversation({ text: 'x', name: 'n'.repeat(101) });
    const good = client.openConversation({ text: 'y' });
    const empty = client.openConversation({ text: '  ' });
    await settle(600_000);
    expect(bad.getSnapshot().entries).toMatchObject([{ status: 'failed', reason: 'refused' }]);
    expect(empty.getSnapshot().entries).toMatchObject([{ status: 'failed', reason: 'refused' }]);
    expect(statuses(good)).toEqual(['sent']);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(2);
  });

  it('retries a 5xx and a lost network with a growing wait, and at once when the person writes again', async () => {
    let down = true;
    inlet.respond = ({ method }) => (down && method === 'POST' ? json(503, {}) : undefined);
    const client = init(options());
    client.openConversation({ text: 'one' });
    await settle(600_000);
    const tries = inlet.asked('POST', '/conversations').length;
    expect(tries).toBeGreaterThan(4);
    expect(tries).toBeLessThan(15);
    down = false;
    client.openConversation({ text: 'two' });
    await settle(1_000);
    expect(inlet.conversations.map((c) => c.subject)).toEqual(['one', 'two']);
  });

  const page = (status: number, body = '404 page not found', type = 'text/plain') => new Response(body, { status, headers: { 'content-type': type } });
  it.each([
    ['a 404 page', () => page(404)],
    ['a 401 page', () => page(401, '<!doctype html>', 'text/html')],
    ['a 403 that is JSON of somebody else', () => json(403, { error: 'forbidden' })],
    ['a code that is a number', () => json(400, { error: { code: 1010 } })],
    ['a 200 page', () => page(200, '<!doctype html>', 'text/html')],
  ])('takes %s of a proxy for no answer: keeps the message, and goes on reading', async (_what, answer) => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    c.subscribe(() => {});
    client.subscribe(() => {});
    await settle();
    const id = c.getSnapshot().conversation!.id;
    inlet.reply(id, 'Hello');
    await settle(6_000);
    inlet.respond = () => answer();
    c.send({ text: 'two' });
    c.markRead();
    const opening = client.openConversation({ text: 'three' });
    await settle(60_000);
    expect(statuses(c)).toEqual(['sent', 'sent', 'sending']);
    expect(statuses(opening)).toEqual(['sending']);
    expect(client.getSnapshot().status).toBe('ready');
    expect(new Set(reasons())).toEqual(new Set(['network']));
    // Also for the next run.
    const again = restart();
    again.subscribe(() => {});
    await settle();
    inlet.respond = null;
    await settle(700_000);
    expect(inlet.conversations.map((one) => one.entries.map((entry) => entry.text))).toEqual([['one', 'Hello', 'two'], ['three']]);
    expect(again.getSnapshot().conversations).toHaveLength(2);
  });

  it('asks again soon whether support is there, when a page answered for the deployment', async () => {
    let proxied = true;
    const fetchImpl: typeof fetch = async (input, more) => (proxied && String(input).endsWith('/health') ? page(200, '<!doctype html>', 'text/html') : inlet.fetch(input, more));
    const c = init(options({ fetch: fetchImpl })).openConversation({ text: 'one' });
    await settle();
    expect(reasons()).toEqual(['network']);
    proxied = false;
    await settle(60_000);
    expect(statuses(c)).toEqual(['sent']);
  });

  it('leaves out an address that cannot be one, says so, and sends the message', async () => {
    const debug = vi.fn();
    const client = init(options({ debug }));
    for (const email of ['ana@', '', ' ana@example.com ']) client.openConversation({ text: `with ${email}`, email });
    await settle();
    expect(inlet.asked('POST', '/conversations').map(({ body }) => body.email)).toEqual([undefined, undefined, 'ana@example.com']);
    expect(inlet.conversations).toHaveLength(3);
    expect(debug.mock.calls.flat().filter((said) => /address/i.test(String(said)))).toHaveLength(2);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('ana@');
    expect(errors).toEqual([]);
  });

  it('takes for an address what the server does (EM-011)', () => {
    const some = ['a@b.co', 'ana.ruiz+x@mail.example.com', "o'neil@example.com", 'ana@bücher.example', 'ana@例え.jp', 'ANA@EXAMPLE.COM', 'a@b-c.co', 'a@xn--bcher-kva.example'];
    const none = ['', 'ana', 'ana@', '@example.com', 'ana@example', 'ana@example.', 'ana@.com', 'ana@exa mple.com', 'a b@example.com', 'anä@example.com', 'a@b@c.co', 'ana@example..com', 'ana@-a.com', 'ana@a-.com', 'ana@1.2.3.4', 'ana@[1.2.3.4]', 'ana@a_b.com', 'ana@a.com/x', 'ana@a.com:25', `ana@${'a'.repeat(64)}.com`, `${'a'.repeat(250)}@a.com`, 'ana@example.123'];
    for (const [list, is] of [[some, true], [none, false]] as const) {
      for (const address of list) {
        expect(emailAddressSchema.safeParse(address).success, address).toBe(is);
        expect(ADDRESS.test(address), address).toBe(is);
      }
    }
  });

  it('holds at most 20, and says that the next one was not taken', async () => {
    inlet.offline = true;
    const client = init(options());
    const c = client.openConversation({ text: '1' });
    for (let n = 2; n <= 21; n += 1) c.send({ text: String(n) });
    await settle();
    expect(c.getSnapshot().entries.filter((e) => e.status === 'sending')).toHaveLength(20);
    expect(c.getSnapshot().entries.at(-1)).toMatchObject({ text: '21', status: 'failed', reason: 'refused' });
    expect(JSON.parse([...store.map].find(([key]) => key.startsWith('support-queue'))![1])).toHaveLength(20);
  });

  it('deletes at launch what waited for seven days', async () => {
    inlet.offline = true;
    init(options()).openConversation({ text: 'old' });
    await settle();
    getClient()!.close();
    vi.setSystemTime(START + 7 * 86_400_000 + 5_000);
    inlet.offline = false;
    const client = restart();
    await settle();
    expect(client.getSnapshot().conversations).toEqual([]);
    expect(inlet.stored).toEqual([]);
    expect(store.dump()).not.toContain('old');
  });

  it('says that the person is blocked, who still reads what they have', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    await settle();
    inlet.blocked.add(`d:${inlet.devices[0]!.id}`);
    c.send({ text: 'two' });
    await settle();
    expect(c.getSnapshot().entries).toMatchObject([{ status: 'sent' }, { status: 'failed', reason: 'blocked' }]);
    expect(client.getSnapshot().canWrite).toBe(false);
    expect(reasons()).toEqual(['blocked']);
  });

  it('follows a message that went into another conversation (SU-013), and leaves the earlier one readable', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    await settle();
    const earlier = c.getSnapshot().conversation!.id;
    Object.assign(inlet.conversations[0]!, { state: 'solved', closed: true });
    c.send({ text: 'two' });
    c.send({ text: 'three' });
    await settle();
    expect(c.getSnapshot().conversation).toMatchObject({ continues: earlier, number: 2 });
    expect(texts(c)).toEqual(['two', 'three']);
    expect(inlet.conversations).toHaveLength(2);
    expect(texts(client.conversation(earlier))).toEqual(['one']);
  });
});

describe('reading', () => {
  it('adds replies, counts them as unread, and tells the server once they were seen', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    const heard = vi.fn();
    c.subscribe(heard);
    await settle();
    const { id } = c.getSnapshot().conversation!;
    inlet.reply(id, 'Hi');
    await settle(6_000);
    expect(texts(c)).toEqual(['one', 'Hi']);
    expect(client.getSnapshot()).toMatchObject({ unread: 1, conversations: [{ state: 'answered', unread: 1 }] });
    inlet.offline = true;
    c.markRead();
    expect(client.getSnapshot().unread).toBe(0);
    await settle(1_000);
    inlet.offline = false;
    await settle(30_000);
    expect(inlet.asked('POST', `/conversations/${id}/read`).map((r) => r.body)).toEqual([{ position: 2 }]);
    expect(inlet.conversations[0]!.read).toBe(2);
  });

  it('gives the same snapshot until something changes', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    client.subscribe(() => {});
    const heard = vi.fn();
    await settle();
    c.subscribe(heard);
    await settle(10_000);
    heard.mockClear();
    const [list, one] = [client.getSnapshot(), c.getSnapshot()];
    await settle(120_000);
    expect(client.getSnapshot()).toBe(list);
    expect(c.getSnapshot()).toBe(one);
    expect(heard).not.toHaveBeenCalled();
    const other = client.openConversation({ text: 'another' });
    expect(c.getSnapshot()).toBe(one);
    expect(client.getSnapshot()).not.toBe(list);
    other.release();
  });

  it('replaces everything it holds on restart, and goes on under the ID of a merged conversation', async () => {
    const client = init(options());
    const a = client.openConversation({ text: 'a' });
    const b = client.openConversation({ text: 'b' });
    a.subscribe(() => {});
    b.subscribe(() => {});
    await settle(6_000);
    const [from, into] = [a.getSnapshot().conversation!.id, b.getSnapshot().conversation!.id];
    inlet.merge(from, into);
    await settle(6_000);
    await client.refresh();
    expect(texts(a)).toEqual(['a', 'b']);
    expect(texts(b)).toEqual(['a', 'b']);
    expect(a.getSnapshot().conversation!.id).toBe(into);
    expect(client.getSnapshot().conversations).toHaveLength(1);
  });

  it('does not lose a message from the snapshot to a read that left before it was sent', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    c.subscribe(() => {});
    await settle();
    let release = () => {};
    let once = true;
    inlet.respond = async ({ method, path }) => {
      if (method !== 'GET' || !path.startsWith('/conversations/') || !once) return undefined;
      once = false;
      const old = { cursor: '0.1.old', restart: true, polls: {}, conversation: client.getSnapshot().conversations[0], entries: c.getSnapshot().entries, more: false };
      await new Promise<void>((resolve) => (release = resolve));
      return json(200, old);
    };
    await settle(6_000);
    c.send({ text: 'two' });
    await settle(500);
    expect(texts(c)).toEqual(['one', 'two']);
    release();
    await settle(10);
    expect(texts(c)).toEqual(['one', 'two']);
    expect(statuses(c)).toEqual(['sent', 'sent']);
  });

  it('says that a conversation is not there, and stops asking for it', async () => {
    const client = init(options());
    client.openConversation({ text: 'mine' });
    await settle();
    const c = client.conversation('cnv_of_somebody');
    c.subscribe(() => {});
    await settle(60_000);
    expect(c.getSnapshot()).toMatchObject({ conversation: null, entries: [], status: 'unavailable' });
    expect(inlet.asked('GET', '/conversations/cnv_of_somebody')).toHaveLength(1);
    expect(reasons()).toEqual(['not-found']);
  });
});

describe('who is asking', () => {
  it('keeps the secret apart, bound to who was signed in (SU-165)', async () => {
    const sent: string[] = [];
    const recording: typeof fetch = async (input, init) => (sent.push(String(input) + JSON.stringify(init)), json(200, {}));
    const crash = initCrash({ baseUrl: BASE, publishableKey: KEY, crashDatabaseId: 'cdb_1', release: '1.2.0', fetch: recording } as never);
    const client = init(options());
    client.setUserId('A');
    await settle();
    expect(store.dump()).toBe('[]');
    const c = client.openConversation({ text: 'one' });
    await settle();
    const secret = inlet.devices[0]!.secret;
    const held = () => [...store.map].find(([key]) => key.startsWith('support-participant'))?.[1] ?? '';
    expect(held()).toContain(secret);
    expect(JSON.parse(held()).owner).toMatch(/^[0-9a-f]{64}$/);
    // In nothing another module sends, nor in the shared identity.
    expect(JSON.stringify(sharedIdentity())).not.toContain(secret);
    await crash.captureException(new Error('boom'));
    await settle();
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.join()).not.toContain(secret);

    // The next launch, before anybody is signed in: not used, and not lost.
    let next = restart();
    next.subscribe(() => {});
    await settle();
    expect(next.getSnapshot().conversations).toEqual([]);
    next.setUserId('A');
    await settle();
    expect(next.getSnapshot().conversations).toHaveLength(1);
    expect(held()).toContain(secret);

    next.setUserId(null);
    expect(next.getSnapshot().conversations).toEqual([]);
    await settle();
    expect(held()).toBe('');
    next = restart(options({ userId: 'A' }));
    await next.refresh();
    expect(next.getSnapshot().conversations).toEqual([]);
    // Of a client that was closed: it hears of nobody who comes or goes.
    expect(texts(c)).toEqual([]);
  });

  it('binds the secret of somebody who was not signed in to the first who signs in, and deletes it as they leave', async () => {
    const client = init(options());
    client.openConversation({ text: 'one' });
    await settle();
    sharedIdentity().userId = 'A';
    await settle();
    await client.refresh();
    expect(client.getSnapshot().conversations).toHaveLength(1);
    client.setUserId('B');
    await client.refresh();
    expect(client.getSnapshot().conversations).toEqual([]);
    client.setUserId('A');
    await client.refresh();
    expect(client.getSnapshot().conversations).toHaveLength(1);
    client.setUserId(null);
    client.setUserId('A');
    await client.refresh();
    expect(client.getSnapshot().conversations).toEqual([]);
  });

  it.each(['with tokens', 'without'])('sends nothing A wrote as B, and gives it back to A (section 12), %s', async (how) => {
    const client = init(how === 'without' ? options() : signedIn());
    client.setUserId('A');
    inlet.offline = true;
    const c = client.openConversation({ text: 'from A' });
    await settle();
    client.setUserId(null);
    client.setUserId('B');
    inlet.offline = false;
    client.subscribe(() => {});
    await settle(60_000);
    expect(inlet.messagesOf('B')).toEqual([]);
    expect(inlet.stored).toEqual([]);
    expect(texts(c)).toEqual([]);
    expect(client.getSnapshot().conversations).toEqual([]);
    client.setUserId('A');
    await settle();
    expect(inlet.messagesOf('A')).toHaveLength(1);
    expect(texts(c)).toEqual(['from A']);
  });

  it('writes nothing of B into a conversation of A', async () => {
    const client = init(signedIn({ userId: 'A' }));
    const c = client.openConversation({ text: 'from A' });
    await settle();
    client.setUserId('B');
    c.send({ text: 'from B' });
    c.addImage(png());
    await settle();
    expect(inlet.messagesOf('A')).toEqual(['from A']);
    expect(inlet.messagesOf('B')).toEqual([]);
    expect(inlet.uploads).toEqual([]);
    expect(reasons()).toEqual(['not-found', 'not-found']);
  });

  it("clears the snapshot of A in the same tick as setUserId('B')", async () => {
    const client = init(signedIn({ userId: 'A' }));
    const c = client.openConversation({ text: 'from A' });
    await settle();
    const seen: number[] = [];
    client.subscribe(() => seen.push(client.getSnapshot().conversations.length));
    c.subscribe(() => {});
    await settle();
    seen.length = 0;
    expect(client.getSnapshot().conversations).toHaveLength(1);
    // Through another module of the SDK.
    sharedIdentity().userId = 'B';
    expect(client.getSnapshot()).toMatchObject({ conversations: [], unread: 0 });
    expect(c.getSnapshot()).toMatchObject({ conversation: null, entries: [], images: [] });
    expect(seen).toEqual([0]);
  });

  it('throws away an answer and a token that arrive for the person before', async () => {
    let arrive: (token: string) => void = () => {};
    const ask = vi.fn(() => new Promise<string>((resolve) => (arrive = resolve)));
    const client = init(options({ userId: 'A', getUserToken: ask }));
    client.subscribe(() => {});
    await settle();
    client.setUserId('B');
    const late = arrive;
    late(inlet.token('A'));
    await settle();
    client.openConversation({ text: 'from B' });
    await settle();
    expect(inlet.requests.filter((r) => r.path !== '/health')).toEqual([]);
    arrive(inlet.token('B'));
    await settle();
    expect(inlet.messagesOf('A')).toEqual([]);
    expect(inlet.messagesOf('B')).toEqual(['from B']);

    let release = () => {};
    inlet.respond = async ({ method }) => {
      if (method !== 'GET') return undefined;
      await new Promise<void>((resolve) => (release = resolve));
      return json(200, { cursor: 'x', polls: {}, canWrite: true, unread: 3, conversations: [{ id: 'cnv_b', state: 'open', unread: 3 }] });
    };
    void client.refresh();
    await settle();
    client.setUserId('C');
    inlet.respond = null;
    release();
    await settle();
    expect(client.getSnapshot()).toMatchObject({ unread: 0, conversations: [] });
  });

  it('keeps no secret from an answer that arrives after the person left, and still stores the message once', async () => {
    const client = init(options({ userId: 'A' }));
    let release = () => {};
    let once = true;
    inlet.respond = async ({ method }) => {
      if (method === 'POST' && once) {
        once = false;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return undefined;
    };
    client.openConversation({ text: 'from A' });
    await settle();
    client.setUserId(null);
    release();
    await settle();
    expect([...store.map.keys()].filter((key) => key.startsWith('support-participant') && store.map.get(key))).toEqual([]);
    client.subscribe(() => {});
    await settle(120_000);
    expect(client.getSnapshot().conversations).toEqual([]);
    client.setUserId('A');
    await settle();
    expect(inlet.conversations).toHaveLength(1);
    expect(client.getSnapshot().conversations).toHaveLength(1);
  });

  it('asks for a token a minute before its end and once after a refusal, and never falls back to a device', async () => {
    let answer: () => Promise<string | null> = async () => inlet.token('A');
    const ask = vi.fn(() => answer());
    const client = init(options({ userId: 'A', getUserToken: ask }));
    const c = client.openConversation({ text: 'one' });
    c.subscribe(() => {});
    await settle(3_530_000);
    expect(ask).toHaveBeenCalledTimes(1);
    await settle(30_000);
    expect(ask).toHaveBeenCalledTimes(2);

    inlet.revokeTokens();
    await settle(10_000);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(errors).toEqual([]);

    // Refused again: the backend signs with something else. It is not asked for ever.
    inlet.respond = ({ headers }) => (headers['inlet-user-token'] ? json(401, { error: { code: 'user_token_invalid' } }) : undefined);
    ask.mockClear();
    c.send({ text: 'two' });
    await settle(600_000);
    expect(ask.mock.calls.length).toBeLessThanOrEqual(2);
    expect(client.getSnapshot().status).toBe('waiting-for-token');
    expect(statuses(c)).toEqual(['sent', 'sending']);

    inlet.respond = null;
    answer = async () => {
      throw new Error('the backend is down');
    };
    inlet.revokeTokens();
    c.send({ text: 'three' });
    await settle(60_000);
    expect(new Set(reasons())).toEqual(new Set(['token-unavailable']));
    expect(inlet.devices).toEqual([]);
    expect(inlet.requests.filter((r) => r.path !== '/health').every((r) => tokenOf(r))).toBe(true);
    answer = async () => inlet.token('A');
    await settle(300_000);
    expect(statuses(c)).toEqual(['sent', 'sent', 'sent']);
    expect(client.getSnapshot().status).toBe('ready');
  });

  it('uses neither when the token names somebody else, and reports token-unavailable', async () => {
    const ask = vi.fn(async () => inlet.token('Zoé'));
    const client = init(options({ userId: 'A', getUserToken: ask }));
    const c = client.openConversation({ text: 'one' });
    await settle(600_000);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(inlet.requests.filter((r) => r.path !== '/health')).toEqual([]);
    expect(new Set(reasons())).toEqual(new Set(['token-unavailable']));
    expect(client.getSnapshot().status).toBe('waiting-for-token');
    expect(statuses(c)).toEqual(['sending']);
    client.setUserId('Zoé');
    client.openConversation({ text: 'mine' });
    await settle();
    expect(inlet.messagesOf('Zoé')).toEqual(['mine']);
  });

  it('uses no token where none can be read', async () => {
    vi.stubGlobal('atob', undefined);
    init(signedIn({ userId: 'A' })).openConversation({ text: 'one' });
    await settle();
    vi.unstubAllGlobals();
    expect(inlet.requests.filter((r) => r.path !== '/health')).toEqual([]);
    expect(new Set(reasons())).toEqual(new Set(['token-unavailable']));
  });

  it('acts as a device when getUserToken says that nobody is signed in, and waits where tokens are required', async () => {
    let token: string | null = null;
    const client = init(options({ userId: 'A', getUserToken: async () => token }));
    client.openConversation({ text: 'one' });
    await settle();
    expect(inlet.devices).toHaveLength(1);
    inlet.tokensRequired = true;
    client.openConversation({ text: 'two' });
    await settle(5_000);
    expect(client.getSnapshot().status).toBe('waiting-for-token');
    token = inlet.token('A');
    await settle(60_000);
    expect(inlet.messagesOf('A')).toEqual(['one', 'two']);
    expect(client.getSnapshot().conversations).toHaveLength(2);
  });

  it('passes a device’s queued messages to the user who claims it (SU-163)', async () => {
    const client = init(signedIn());
    const c = client.openConversation({ text: 'one' });
    await settle();
    const secret = inlet.devices[0]!.secret;
    inlet.offline = true;
    c.send({ text: 'two' });
    await settle();
    client.setUserId('A');
    inlet.offline = false;
    await settle();
    expect(inlet.conversations).toHaveLength(1);
    expect(inlet.messagesOf('A')).toEqual(['one', 'two']);
    await client.refresh();
    expect(texts(client.conversation(client.getSnapshot().conversations[0]!.id))).toContain('two');
    // The claim ended the secret: dropped, and not sent again.
    expect(store.dump()).not.toContain(secret);
    c.send({ text: 'three' });
    await settle();
    expect(secretOf(inlet.asked('POST', /messages$/).at(-1)!)).toBeUndefined();
    expect(texts(c)).toContain('three');
  });

  it('stores once a first message whose answer was lost before the person signed in (Review Focus 4)', async () => {
    inlet.loseAnswers = 1;
    const client = init(signedIn());
    client.openConversation({ text: 'one' });
    await settle(500);
    client.setUserId('A');
    await settle();
    expect(inlet.conversations).toHaveLength(1);
    expect(inlet.messagesOf('A')).toEqual(['one']);
  });

  it('drops a secret the server no longer knows, and opens a new conversation with what was unsent (SU-168)', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    await settle();
    inlet.offline = true;
    c.send({ text: 'two' });
    c.send({ text: 'three' });
    await settle();
    // A backup was restored.
    inlet.devices.length = inlet.conversations.length = inlet.stored.length = 0;
    inlet.offline = false;
    await settle(30_000);
    expect(inlet.conversations).toHaveLength(1);
    expect(inlet.conversations[0]!.entries.map((e) => e.text)).toEqual(['two', 'three']);
    expect(texts(c)).toEqual(['two', 'three']);
    expect(inlet.devices).toHaveLength(1);
    expect(store.dump()).toContain(inlet.devices[0]!.secret);
  });

  it('opens a new conversation for what A had not sent, when their secret went with their sign-out', async () => {
    const client = init(options({ userId: 'A' }));
    const c = client.openConversation({ text: 'one' });
    await settle();
    inlet.offline = true;
    c.send({ text: 'two' });
    client.setUserId(null);
    inlet.offline = false;
    client.openConversation({ text: 'somebody' });
    await settle();
    // Takes over the device of whoever wrote without signing in, which cannot read the first conversation.
    client.setUserId('A');
    await settle();
    expect(inlet.conversations.map((x) => x.entries.map((e) => e.text))).toEqual([['one'], ['somebody'], ['two']]);
  });

  it('drops an ended secret and sends with the token alone (rulings R17 and R28)', async () => {
    const client = init(signedIn());
    client.openConversation({ text: 'one' });
    await settle();
    inlet.devices.length = 0;
    client.setUserId('A');
    client.openConversation({ text: 'two' });
    await settle();
    expect(inlet.messagesOf('A')).toEqual(['two']);
    expect(store.dump()).not.toContain('isp_');
  });

  it('drops a first message whose conversation was erased meanwhile', async () => {
    const client = init(options());
    inlet.respond = ({ method }) => (method === 'POST' ? json(404, { error: { code: 'conversation_not_found' } }) : undefined);
    const c = client.openConversation({ text: 'erased' });
    await settle(30_000);
    expect(texts(c)).toEqual([]);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
    expect(reasons()).toEqual(['not-found']);
    expect(store.dump()).not.toContain('erased');
  });

  it('forgets the secret, what waits and what it shows', async () => {
    const client = init(options());
    client.openConversation({ text: 'one' });
    await settle();
    inlet.offline = true;
    client.openConversation({ text: 'two' });
    client.subscribe(() => {});
    await client.forget();
    expect(client.getSnapshot().conversations).toEqual([]);
    expect(store.dump()).not.toMatch(/isp_|two/);
    inlet.offline = false;
    const before = inlet.requests.length;
    await settle(300_000);
    expect(inlet.requests).toHaveLength(before);
    client.openConversation({ text: 'three' });
    await settle();
    expect(inlet.devices).toHaveLength(2);
  });

  it('forgets what an earlier run left, and not what is written after, also before the storage was read', async () => {
    const first = init(options());
    first.openConversation({ text: 'one' });
    await settle();
    inlet.offline = true;
    first.openConversation({ text: 'two' });
    await settle();
    inlet.offline = false;
    const client = restart();
    void client.forget();
    client.openConversation({ text: 'three' });
    await settle();
    expect(inlet.conversations.map((c) => c.subject)).toEqual(['one', 'three']);
    expect(inlet.devices).toHaveLength(2);
    expect(client.getSnapshot().conversations.map((c) => c.subject)).toEqual(['three']);
  });

  it('drops the installation ID from what waits when another module forgets it (FD-016)', async () => {
    Object.assign(sharedIdentity(), { analyticsEnabled: true, installationId: '7f9c0000-0000-4000-8000-000000000001' });
    inlet.offline = true;
    const client = init(options());
    client.openConversation({ text: 'one' });
    await settle();
    expect(store.dump()).toContain('7f9c0000');
    await sharedIdentity().forgetQueued(null);
    await settle(10);
    expect(store.dump()).not.toContain('7f9c0000');
  });
});

describe('a store that cannot be read for a while', () => {
  /** What an earlier run left, and a run that begins while it cannot be read. */
  async function leftBehind() {
    inlet.offline = true;
    init(options()).openConversation({ text: 'before' });
    await settle();
    store.unreadable = true;
  }

  it('keeps what an earlier run left when something is written meanwhile, and sends both', async () => {
    await leftBehind();
    restart().openConversation({ text: 'now' });
    await settle();
    expect(store.dump()).toContain('before');
    store.unreadable = false;
    await settle(20_000);
    for (const text of ['before', 'now']) expect(store.dump()).toContain(text);
    inlet.offline = false;
    await settle(600_000);
    expect(inlet.conversations.map((c) => c.subject).toSorted()).toEqual(['before', 'now']);
    expect(store.dump()).not.toMatch(/before|now/);
  });

  it('gives it to the first who signed in meanwhile, and not to the next', async () => {
    await leftBehind();
    const client = restart(signedIn());
    await settle();
    client.setUserId('A');
    await settle();
    client.setUserId('B');
    store.unreadable = false;
    inlet.offline = false;
    await settle(600_000);
    expect(inlet.conversations).toEqual([]);
    client.setUserId('A');
    await settle(600_000);
    expect(inlet.messagesOf('A')).toEqual(['before']);
  });

  it('and to whoever is still there', async () => {
    await leftBehind();
    const client = restart(signedIn());
    await settle();
    client.setUserId('A');
    await settle();
    store.unreadable = false;
    inlet.offline = false;
    await settle(20_000);
    expect(inlet.messagesOf('A')).toEqual(['before']);
  });

  it('forgets once it can, also when it is writing that fails', async () => {
    await leftBehind();
    store.unreadable = false;
    store.full = true;
    const client = restart();
    await settle();
    await Promise.all([client.forget(), settle()]);
    store.full = false;
    await settle(20_000);
    expect(store.dump()).not.toContain('before');
  });

  it('forgets once it can, sends nothing of it until then, and does not say that it did', async () => {
    await leftBehind();
    const said: string[] = [];
    const client = restart(options({ debug: (message) => said.push(message) }));
    await Promise.all([client.forget(), settle()]);
    expect(said.filter((line) => /forgotten/i.test(line))).toHaveLength(1);
    client.openConversation({ text: 'after' });
    await settle();
    store.unreadable = false;
    inlet.offline = false;
    await settle(600_000);
    expect(inlet.conversations.map((c) => c.subject)).toEqual(['after']);
    expect(store.dump()).not.toContain('before');
    restart();
    await settle(600_000);
    expect(inlet.conversations).toHaveLength(1);
  });

  it('forgets also when it was closed meanwhile', async () => {
    await leftBehind();
    const client = restart();
    await Promise.all([client.forget(), settle()]);
    client.close();
    store.unreadable = false;
    await settle(20_000);
    expect(store.dump()).not.toContain('before');
  });
});

describe('whatever happens on a shared device', () => {
  /** Reproducible: each seed is one story. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const SEEDS = Number(process.env.SEEDS ?? 60);
  it.each(['with tokens', 'without'])('shows and sends nobody’s words as another’s, and loses none, %s', async (how) => {
    for (let seed = Number(process.env.FROM ?? 1); seed <= SEEDS; seed += 1) {
      const next = random(seed);
      const pick = <T>(of: T[]) => of[Math.floor(next() * of.length)]!;
      resetSupportSlots();
      inlet = new FakeSupport();
      // Not what these stories are about: their waits are hours.
      inlet.limits.open = inlet.limits.message = [1_000, 1];
      store = new DiskStore(pick([0, 50]));
      vi.spyOn(Math, 'random').mockImplementation(next);
      // The network takes its time, so that people come and go while something is on its way.
      const slow: typeof fetch = async (input, init) => {
        await new Promise((resolve) => setTimeout(resolve, next() * 3_000));
        const answer = await inlet.fetch(input, init);
        await new Promise((resolve) => setTimeout(resolve, next() * 3_000));
        return answer;
      };
      const made = () => (how === 'without' ? options({ fetch: slow }) : signedIn({ fetch: slow }));
      let client = init(made());
      let who: string | null = null;
      let open: ReturnType<SupportClient['openConversation']>[] = [];
      const written: string[] = [];
      // SU-033: what nobody signed in had written is of the next who signs in.
      const mayBe = (text: string, user: string | null) => text.startsWith(`${user ?? '-'}:`) || text.startsWith('-:');
      const look = () => {
        // What is mine is still shown: while it waits, and once it is there.
        const shown = new Set(client.getSnapshot().conversations.map(({ id }) => id));
        for (const c of open) {
          const { conversation, entries } = c.getSnapshot();
          if (entries.length > 0 && conversation && !shown.has(conversation.id)) throw new Error(`seed ${seed}: ${conversation.id} is not listed`);
        }
        for (const c of [...open, ...client.getSnapshot().conversations.map(({ id }) => client.conversation(id))]) {
          for (const text of texts(c)) if (!mayBe(text, who)) throw new Error(`seed ${seed}: ${who} saw "${text}"`);
        }
        for (const { subject } of client.getSnapshot().conversations) if (!mayBe(subject, who)) throw new Error(`seed ${seed}: ${who} saw the subject "${subject}"`);
      };
      const fails = next() < 0.5;
      for (let step = 0; step < 40; step += 1) {
        // Now and then, for as long as a step or two.
        store.unreadable = fails && next() < 0.3;
        // SU-163: beyond 20 waiting, those written first are not kept through a restart.
        const full = written.length - inlet.stored.length >= 20;
        const act = pick(full ? ['person', 'network', 'wait', 'restart'] : ['write', 'write', 'send', 'person', 'person', 'network', 'lose', 'restart', 'wait', 'wait', 'show']);
        if (act === 'write') {
          written.push(`${who ?? '-'}:${step}`);
          open.push(client.openConversation({ text: written.at(-1)! }));
        } else if (act === 'send') {
          const c = open.at(-1);
          if (c && texts(c).length > 0) {
            written.push(`${who ?? '-'}:${step}`);
            c.send({ text: written.at(-1)! });
          }
        } else if (act === 'person') {
          who = pick([null, 'A', 'B']);
          if (next() < 0.5) client.setUserId(who);
          else sharedIdentity().userId = who;
        } else if (act === 'network') inlet.offline = !inlet.offline;
        else if (act === 'lose') inlet.loseAnswers = 1;
        else if (act === 'show') pick([client, ...open]).subscribe(look);
        else if (act === 'restart') {
          // What is in memory alone dies with it: it had the time to be stored.
          store.unreadable = false;
          await settle(fails ? 6_000 : 10);
          store.unreadable = fails && next() < 0.3;
          client = restart(made());
          open = [];
          who = null;
        } else await settle(next() * 20_000);
        look();
      }
      store.unreadable = false;
      inlet.offline = false;
      inlet.loseAnswers = 0;
      client.subscribe(look);
      for (const person of [null, 'A', 'B', 'A', 'B']) {
        client.setUserId((who = person));
        for (const c of open) c.subscribe(look);
        await settle(400_000);
        look();
        const owned = inlet.conversations.filter((c) => !c.mergedInto && c.owner === `u:${person}`);
        if (how === 'with tokens' && person) {
          expect(client.getSnapshot().conversations.map(({ id }) => id).sort(), `seed ${seed}`).toEqual(owned.map(({ id }) => id).sort());
          // Whoever shows a conversation of this person sees all of it.
          for (const c of open) {
            const { conversation, status } = c.getSnapshot();
            const real = owned.find(({ id }) => id === conversation?.id);
            if (real) expect([status, texts(c)], `seed ${seed}`).toEqual(['ready', real.entries.map((e) => e.text)]);
            else if (status === 'loading') throw new Error(`seed ${seed}: loading for good`);
          }
        }
      }
      for (const c of inlet.conversations) {
        const people = new Set(c.entries.map((e) => e.text.split(':')[0]).filter((name) => name !== '-'));
        if (people.size > 1) throw new Error(`seed ${seed}: ${[...people]} in one conversation`);
        if (c.owner.startsWith('u:') && [...people].some((name) => `u:${name}` !== c.owner)) throw new Error(`seed ${seed}: ${c.owner} has the words of ${[...people]}`);
      }
      const arrived = inlet.conversations.flatMap((c) => c.entries.map((e) => e.text));
      expect(written.filter((text) => !arrived.includes(text)), `seed ${seed}`).toEqual([]);
      // One of nobody may be there twice: stored, its answer lost, and its secret gone with a sign-out before the claim.
      const proven = arrived.filter((text) => !text.startsWith('-:'));
      if (how === 'with tokens') expect(proven.length, `seed ${seed}`).toBe(new Set(proven).size);
      client.close();
    }
  }, 60_000 + SEEDS * 60);
});

describe('found by the review of Task 17', () => {
  /** Keeps the first request like this on its way until it is let go. */
  const hold = (method: string, path: string | RegExp, answer?: () => Response) => {
    let go = () => {};
    const gone = new Promise<void>((resolve) => (go = resolve));
    let once = true;
    inlet.respond = async (asked) => {
      if (!once || asked.method !== method || !(typeof path === 'string' ? asked.path === path : path.test(asked.path))) return undefined;
      once = false;
      await gone;
      return answer?.();
    };
    return go;
  };

  it('shows nothing of a person whose answer comes in the instant that somebody else signs in', async () => {
    for (let ticks = 0; ticks < 40; ticks += 1) {
      getClient()?.close();
      resetSupportSlots();
      inlet = new FakeSupport();
      const client = init(signedIn());
      client.setUserId('A');
      const c = client.openConversation({ text: 'of A' });
      await settle();
      const { id } = c.getSnapshot().conversation!;
      // The next asks for all of it.
      client.setUserId(null);
      client.setUserId('A');
      const go = hold('GET', new RegExp(`^/conversations/${id}`));
      client.conversation(id).subscribe(() => {});
      await settle();
      go();
      for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
      client.setUserId('B');
      await settle();
      expect(client.getSnapshot().conversations, `after ${ticks} ticks`).toEqual([]);
      expect(texts(client.conversation(id)), `after ${ticks} ticks`).toEqual([]);
    }
  });

  it.each(['with tokens', 'without'])('shows a conversation whose opening was answered after its person signed in, %s (I1)', async (how) => {
    const client = init(how === 'without' ? options() : signedIn());
    client.openConversation({ text: 'before' });
    await settle();
    const go = hold('POST', '/conversations');
    const c = client.openConversation({ text: 'mine' });
    c.subscribe(() => {});
    await settle();
    client.setUserId('A');
    await settle();
    go();
    await settle(20_000);
    expect(texts(c)).toEqual(['mine']);
    expect(c.getSnapshot()).toMatchObject({ status: 'ready', conversation: { subject: 'mine' } });
    expect(client.getSnapshot().conversations.map((x) => x.subject).sort()).toEqual(['before', 'mine']);
  });

  it.each([0, 10, 25, 49, 50, 51, 99, 100, 101, 149, 150])('gives what nobody had queued to the first who signs in, %i ms after a launch with a slow store (I2)', async (ms) => {
    inlet.offline = true;
    store = new DiskStore(50);
    init(options()).openConversation({ text: 'from nobody' });
    await settle();
    const client = restart(signedIn());
    await settle(ms);
    client.setUserId('A');
    await settle(ms);
    client.setUserId('B');
    inlet.offline = false;
    client.subscribe(() => {});
    await settle(60_000);
    expect(inlet.messagesOf('B')).toEqual([]);
    expect(client.getSnapshot().conversations).toEqual([]);
    client.setUserId('A');
    await settle(60_000);
    expect(inlet.messagesOf('A')).toEqual(['from nobody']);
  });

  it('gives it to the first also when another tab had queued it (I2)', async () => {
    const here = new SupportClient(signedIn());
    const other = new SupportClient(options());
    await settle();
    inlet.offline = true;
    other.openConversation({ text: 'from nobody' });
    await settle();
    other.close();
    here.setUserId('A');
    await settle();
    here.close();
    resetSupportSlots();
    const client = init(signedIn({ userId: 'B' }));
    inlet.offline = false;
    await settle();
    expect(client.getSnapshot().conversations).toEqual([]);
    expect(inlet.messagesOf('B')).toEqual([]);
  });

  it('fails a message whose image was refused while it was sent (I3)', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    await settle();
    let go = hold('POST', '/uploads', () => json(415, { error: { code: 'unsupported_media_type' } }));
    c.addImage(png('a.png'));
    await settle(500);
    c.send({ text: 'look' });
    go();
    await settle();
    expect(c.getSnapshot().entries.at(-1)).toMatchObject({ text: 'look', status: 'failed', reason: 'refused', images: [{ name: 'a.png', state: 'failed' }] });
    expect(inlet.conversations[0]!.entries).toHaveLength(1);

    // And one that was taken is known after a restart.
    go = hold('POST', '/uploads');
    c.addImage(png('b.png'));
    await settle(500);
    c.send({ text: 'again' });
    await settle(500);
    inlet.respond = ({ path }) => (path.endsWith('/messages') ? json(503, {}) : undefined);
    go();
    await settle(500);
    inlet.respond = null;
    restart();
    await settle();
    expect(inlet.conversations[0]!.entries.at(-1)).toMatchObject({ text: 'again', attachments: [{ name: 'b.png' }] });
  });

  it.each([
    ['answers later', async (m: OutgoingMessage) => m],
    ['fails later', async () => Promise.reject(new Error('mine'))],
    ['drops the text', ({ text: _text, ...rest }: OutgoingMessage) => rest],
    ['returns nothing', () => undefined],
  ])('shows a message as failed when beforeSend %s (I4)', async (_name, beforeSend) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const client = init(options({ beforeSend: beforeSend as never }));
    const c = client.openConversation({ text: 'one' });
    expect(client.getSnapshot().conversations).toMatchObject([{ subject: 'one' }]);
    expect(c.getSnapshot().entries).toMatchObject([{ text: 'one', status: 'failed', reason: 'refused' }]);
    await settle();
    expect(inlet.stored).toEqual([]);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 5));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('goes on with the messages of other conversations while openings wait (I5)', async () => {
    const client = init(options());
    const first = client.openConversation({ text: '1' });
    for (let n = 2; n <= 5; n += 1) client.openConversation({ text: String(n) });
    await settle();
    // The sixth in an hour.
    const sixth = client.openConversation({ text: '6' });
    sixth.send({ text: '6b' });
    await settle();
    expect(reasons()).toEqual(['rate-limited']);
    first.send({ text: '1b' });
    first.send({ text: '1c' });
    await settle();
    expect(texts(first)).toEqual(['1', '1b', '1c']);
    expect(statuses(first)).toEqual(['sent', 'sent', 'sent']);
    expect(statuses(sixth)).toEqual(['sending', 'sending']);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(6);
    await settle(4_000_000);
    expect(inlet.conversations.at(-1)!.entries.map((e) => e.text)).toEqual(['6', '6b']);
    expect(statuses(sixth)).toEqual(['sent', 'sent']);
  });

  it('tells `debug` what happens, never a text, a token or a secret (I6)', async () => {
    const debug = vi.fn();
    const client = init(signedIn({ debug, userId: 'A' }));
    inlet.offline = true;
    client.openConversation({ text: 'private words' });
    await settle();
    inlet.offline = false;
    client.setAttributes({ 'not a key': 1 });
    await settle(60_000);
    expect(debug).toHaveBeenCalledWith(expect.any(String), expect.anything());
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/private words|iut_|isp_/);
  });

  it('marks nobody with the failure of whoever a listener signs out (M1)', async () => {
    let client: SupportClient | undefined;
    const onError = () => client!.setUserId('B');
    client = init(signedIn({ userId: 'A', onError }));
    inlet.respond = ({ method }) => (method === 'POST' ? json(429, {}, { 'retry-after': '3000' }) : undefined);
    client.openConversation({ text: 'from A' });
    await settle();
    inlet.respond = null;
    client.openConversation({ text: 'from B' });
    await settle();
    expect(inlet.messagesOf('B')).toEqual(['from B']);

    inlet.respond = ({ method }) => (method === 'GET' ? json(403, { error: { code: 'support_database_inaccessible' } }) : undefined);
    resetSupportSlots();
    client.close();
    client = init(signedIn({ userId: 'A', onError: () => ((inlet.respond = null), client!.setUserId('B')) }));
    client.subscribe(() => {});
    await settle();
    expect(client.getSnapshot()).toMatchObject({ status: 'ready', conversations: [{ subject: 'from B' }] });
  });

  it('asks through the adapter under another key once the device is another (M2)', async () => {
    const keys: string[] = [];
    const client = initWith(options(), { ask: (key, go) => (keys.push(key), go()) });
    client.openConversation({ text: 'one' });
    await settle();
    await client.forget();
    client.openConversation({ text: 'two' });
    await settle();
    const first = keys.filter((key) => key.endsWith(' /conversations'));
    expect(new Set(first).size).toBe(2);
    expect(keys.join()).not.toContain('isp_');
  });

  it('keeps what was written just before it closed, and writes nothing afterwards (M3)', async () => {
    inlet.offline = true;
    const client = init(options());
    await settle();
    client.openConversation({ text: 'last words', images: [png()] });
    client.close();
    await settle();
    expect(store.dump()).toContain('last words');
    const before = store.dump();
    client.openConversation({ text: 'after' });
    client.setUserId('A');
    client.conversation('cnv_1').send({ text: 'after' });
    await client.flush();
    await settle();
    expect(store.dump()).toBe(before);
    expect(client.getSnapshot().conversations).toEqual([]);
  });

  it('waits with an image of a person who is signed in, and never sends without it (M4)', async () => {
    const client = init(signedIn({ userId: 'A' }));
    inlet.limits.upload = [1, 60_000];
    const c = client.openConversation({ text: 'look', images: [png('a.png'), png('b.png')] });
    await settle(10_000);
    expect(statuses(c)).toEqual(['sending']);
    client.openConversation({ text: 'meanwhile' });
    await settle();
    expect(inlet.messagesOf('A')).toEqual(['meanwhile']);
    await settle(70_000);
    expect(inlet.conversations.find((x) => x.subject === 'look')!.entries[0]!.attachments).toHaveLength(2);
  });

  it('sends the attributes to each conversation, until one took them (M5)', async () => {
    const client = init(options());
    const [a, b] = [client.openConversation({ text: 'a' }), client.openConversation({ text: 'b' })];
    await settle();
    client.setAttributes({ plan: 'pro' });
    inlet.respond = ({ path }) => (path.endsWith('/messages') ? json(400, { error: { code: 'validation_failed' } }) : undefined);
    a.send({ text: 'refused' });
    await settle();
    inlet.respond = null;
    for (const c of [a, a, b]) {
      c.send({ text: 'x' });
      await settle();
    }
    expect(inlet.asked('POST', /messages$/).map((r) => r.body.attributes)).toEqual([{ plan: 'pro' }, { plan: 'pro' }, undefined, { plan: 'pro' }]);
  });

  it('leaves a failed message where it was written (M6), until it is discarded (M8, ruling R32)', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'one' });
    c.send({ text: ' ' });
    c.send({ text: 'two' });
    expect(texts(c)).toEqual(['one', ' ', 'two']);
    await settle();
    expect(texts(c)).toEqual(['one', ' ', 'two']);
    inlet.reply(c.getSnapshot().conversation!.id, 'reply');
    c.subscribe(() => {});
    await settle(6_000);
    expect(texts(c)).toEqual(['one', ' ', 'two', 'reply']);

    inlet.offline = true;
    c.send({ text: 'waiting' });
    const [, failed, , , waiting] = c.getSnapshot().entries as { messageId: string }[];
    c.discard(waiting!.messageId);
    c.discard('none');
    c.discard(failed!.messageId);
    expect(texts(c)).toEqual(['one', 'two', 'reply', 'waiting']);
  });

  it('leaves two failed messages where they were written (M6)', async () => {
    const c = init(options()).openConversation({ text: '1' });
    for (const text of [' ', '2', '  ', '3']) c.send({ text });
    expect(texts(c)).toEqual(['1', ' ', '2', '  ', '3']);
    await settle();
    expect(texts(c)).toEqual(['1', ' ', '2', '  ', '3']);
    expect(statuses(c)).toEqual(['sent', 'failed', 'sent', 'failed', 'sent']);
  });

  it('forgets also once it is closed (N1)', async () => {
    const client = init(options());
    client.openConversation({ text: 'one' });
    await settle();
    inlet.offline = true;
    client.openConversation({ text: 'private words' });
    await settle();
    client.close();
    await client.forget();
    expect(store.dump()).not.toMatch(/private words|isp_/);
    inlet.offline = false;
    const next = restart();
    await settle();
    expect(next.getSnapshot().conversations).toEqual([]);
    expect(inlet.conversations.map((x) => x.subject)).toEqual(['one']);
  });

  it('goes on with other conversations after a restart, when one that is closed meets the limit for openings (N2)', async () => {
    const client = init(options());
    const [a, b] = [client.openConversation({ text: 'a' }), client.openConversation({ text: 'b' })];
    await settle();
    Object.assign(inlet.conversations[0]!, { state: 'solved', closed: true });
    inlet.limits.open = [2, 3_600_000];
    inlet.offline = true;
    a.send({ text: 'a2' });
    b.send({ text: 'b2' });
    await settle();
    // The list is not there to say that it is closed.
    inlet.respond = ({ method }) => (method === 'GET' ? json(503, {}) : undefined);
    inlet.offline = false;
    restart();
    await settle();
    expect(inlet.conversations.map((x) => x.entries.map((e) => e.text))).toEqual([['a'], ['b', 'b2']]);
    inlet.respond = null;
    await settle(4_000_000);
    expect(inlet.conversations.map((x) => x.entries.map((e) => e.text))).toEqual([['a'], ['b', 'b2'], ['a2']]);
  });

  it('discards for good a message whose images were lost (M8)', async () => {
    inlet.offline = true;
    init(options()).openConversation({ text: 'look', images: [png()] });
    await settle();
    let client = restart();
    await settle();
    const c = client.conversation(client.getSnapshot().conversations[0]!.id);
    c.discard((c.getSnapshot().entries[0] as { messageId: string }).messageId);
    expect(client.getSnapshot().conversations).toEqual([]);
    await settle();
    client = restart();
    await settle();
    expect(client.getSnapshot().conversations).toEqual([]);
  });
});

describe('images', () => {
  it('uploads first, then names them in the message', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'look', images: [png('a.png'), new Uint8Array([1])] });
    expect(c.getSnapshot().entries[0]).toMatchObject({ status: 'sending', images: [{ name: 'a.png', state: 'uploading' }, { name: 'image', state: 'uploading' }] });
    await settle();
    expect(inlet.devices).toHaveLength(1);
    expect(inlet.conversations[0]!.entries[0]!.attachments.map((a) => a.name)).toEqual(['a.png', 'image']);
    const id = c.addImage(png('b.png'));
    const gone = c.addImage(png('c.png'));
    expect(c.getSnapshot().images).toEqual([{ id, state: 'uploading' }, { id: gone, state: 'uploading' }]);
    await settle();
    expect(c.getSnapshot().images).toEqual([{ id, state: 'uploaded' }, { id: gone, state: 'uploaded' }]);
    c.removeImage(gone);
    await settle();
    expect(inlet.uploads.map((u) => u.name)).toEqual(['a.png', 'image', 'b.png']);
    c.send({ text: 'and this' });
    expect(c.getSnapshot().images).toEqual([]);
    await settle();
    expect(inlet.conversations[0]!.entries[1]!.attachments.map((a) => a.name)).toEqual(['b.png']);
  });

  it('fails a message whose images were lost, and says which', async () => {
    inlet.offline = true;
    const client = init(options());
    client.openConversation({ text: 'look', images: [png('a.png')] });
    await settle();
    inlet.offline = false;
    for (let launch = 0; launch < 2; launch += 1) {
      const c = restart();
      await settle();
      const [waiting] = c.getSnapshot().conversations;
      expect(c.conversation(waiting!.id).getSnapshot().entries).toMatchObject([{ text: 'look', status: 'failed', reason: 'images-lost', images: [{ name: 'a.png', state: 'failed' }] }]);
    }
    expect(inlet.stored).toEqual([]);
  });

  it('sends the same images again after a restart, and uploads again those that expired', async () => {
    const client = init(options());
    client.openConversation({ text: 'first' });
    await settle();
    inlet.loseAnswers = 2;
    // The upload's answer is lost, and then the message's.
    client.openConversation({ text: 'look', images: [png('a.png')] });
    await settle(400);
    inlet.loseAnswers = 0;
    await settle(30_000);
    inlet.loseAnswers = 1;
    client.openConversation({ text: 'again', images: [png('b.png')] });
    inlet.loseAnswers = 0;
    inlet.respond = ({ path }) => {
      if (path === '/conversations') {
        inlet.respond = null;
        inlet.loseAnswers = 1;
      }
      return undefined;
    };
    await settle(500);
    restart();
    await settle(30_000);
    expect(inlet.conversations.map((c) => [c.subject, c.entries[0]!.attachments.map((a) => a.name)])).toEqual([['first', []], ['look', ['a.png']], ['again', ['b.png']]]);

    // Expired between the upload and the message.
    inlet.respond = ({ method, path }) => {
      if (method !== 'POST' || path !== '/conversations') return undefined;
      inlet.respond = null;
      inlet.uploads = [];
      return undefined;
    };
    const c = getClient()!.openConversation({ text: 'late', images: [png('c.png')] });
    await settle();
    expect(c.getSnapshot().entries).toMatchObject([{ status: 'sent', attachments: [{ name: 'c.png' }] }]);
  });

  it('sends the text alone when images are refused for now, and says so (SU-041)', async () => {
    inlet.imagesRefused = true;
    const client = init(options());
    const c = client.openConversation({ text: 'look', images: [png('a.png')] });
    await settle();
    expect(statuses(c)).toEqual(['sent']);
    expect(errors).toEqual([['rate-limited', expect.objectContaining({ images: ['a.png'] })]]);
    expect(c.getSnapshot().images).toEqual([{ id: expect.any(String), state: 'failed' }]);
    c.removeImage(c.getSnapshot().images[0]!.id);
    expect(c.getSnapshot().images).toEqual([]);
  });

  it('says that the images of a held conversation were left out (SU-041)', async () => {
    inlet.holding = true;
    const c = init(options()).openConversation({ text: 'look', images: [png('a.png')] });
    await settle();
    expect(c.getSnapshot()).toMatchObject({ entries: [{ status: 'sent', attachments: [] }], images: [{ state: 'failed' }] });
    expect(errors).toEqual([['rate-limited', expect.objectContaining({ images: ['a.png'] })]]);
  });

  it('takes a 413 for final, also one of a proxy that lets no such image through, and sends the rest', async () => {
    inlet.respond = ({ path }) => (path === '/uploads' ? new Response('<html>413 Request Entity Too Large</html>', { status: 413, headers: { 'content-type': 'text/html' } }) : undefined);
    const client = init(options());
    const c = client.openConversation({ text: 'look', images: [png('large.png')] });
    c.send({ text: 'words alone' });
    const other = client.openConversation({ text: 'another' });
    await settle(5_000);
    expect(c.getSnapshot().entries.map(({ text, status }) => [text, status])).toEqual(expect.arrayContaining([['look', 'failed'], ['words alone', 'sent']]));
    expect(c.getSnapshot().entries.find(({ status }) => status === 'failed')).toMatchObject({ reason: 'refused', images: [{ name: 'large.png', state: 'failed' }] });
    expect(statuses(other)).toEqual(['sent']);
    expect(inlet.asked('POST', '/uploads')).toHaveLength(1);
    expect(reasons()).toEqual(['refused']);
  });

  it('fails a message with a file that is no image, and marks one added by hand', async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'look', images: [png('a.txt')] });
    await settle();
    expect(c.getSnapshot().entries).toMatchObject([{ status: 'failed', reason: 'refused', images: [{ name: 'a.txt', state: 'failed' }] }]);
    c.addImage(png('b.txt'));
    await settle();
    expect(c.getSnapshot().images).toMatchObject([{ state: 'failed' }]);
    c.send({ text: 'without' });
    await settle();
    expect(inlet.conversations.map((x) => x.subject)).toEqual(['without']);
  });
});

describe('loadImage (SU-038, SU-081)', () => {
  const shown = async (more: Partial<SupportInitOptions> = {}) => {
    const client = init(options(more));
    if (more.getUserToken) client.setUserId('A');
    const c = client.openConversation({ text: 'one' });
    c.subscribe(() => {});
    await settle();
    const image = inlet.replyWithImage(c.getSnapshot().conversation!.id, 'Look here');
    await settle(7_000);
    return { client, c, image };
  };
  const reasonOf = (work: Promise<unknown>) => work.then(() => 'loaded', (error: { reason?: string }) => (error instanceof Error ? error.reason : 'no error'));

  it('gives the bytes of an image of the team, with the proof of that moment, and holds nothing', async () => {
    const { c, image } = await shown();
    const entry = c.getSnapshot().entries.at(-1) as { attachments: { id: string }[] };
    expect(entry.attachments.map(({ id }) => id)).toEqual([image]);
    const blob = await c.loadImage(image);
    expect(blob.type).toBe('image/webp');
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([82, 73, 70, 70]);
    await c.loadImage(image);
    const asked = inlet.asked('GET', `/attachments/${image}`);
    expect(asked).toHaveLength(2);
    expect(secretOf(asked[0]!)).toBe(inlet.devices[0]!.secret);
    expect(store.dump()).not.toContain(image);
  });

  it('with a user token, and with another once it was refused', async () => {
    const { c, image } = await shown({ getUserToken: async () => inlet.token(sharedIdentity().userId!) });
    inlet.revokeTokens();
    expect((await c.loadImage(image)).size).toBe(4);
    const asked = inlet.asked('GET', `/attachments/${image}`);
    expect(asked.map((one) => tokenOf(one) !== undefined)).toEqual([true, true]);
  });

  it('rejects with the reason: not one of this conversation, limited, a proxy, no network, somebody else', async () => {
    const { client, c, image } = await shown({ getUserToken: async () => inlet.token(sharedIdentity().userId!) });
    const before = inlet.requests.length;
    expect(await reasonOf(c.loadImage('sat_other'))).toBe('not-found');
    expect(inlet.requests).toHaveLength(before);
    const asks = ({ path }: { path: string }) => path.startsWith('/attachments/');
    inlet.respond = (asked) => (asks(asked) ? json(404, { error: { code: 'attachment_not_found' } }) : undefined);
    expect(await reasonOf(c.loadImage(image))).toBe('not-found');
    inlet.respond = (asked) => (asks(asked) ? json(429, {}, { 'retry-after': '5' }) : undefined);
    expect(await reasonOf(c.loadImage(image))).toBe('rate-limited');
    inlet.respond = (asked) => (asks(asked) ? new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }) : undefined);
    expect(await reasonOf(c.loadImage(image))).toBe('network');
    inlet.respond = null;
    inlet.offline = true;
    expect(await reasonOf(c.loadImage(image))).toBe('network');
    inlet.offline = false;
    // Its bytes come once somebody else is there: they are nobody's.
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    inlet.respond = async (asked) => (asks(asked) ? (await held, undefined) : undefined);
    const late = reasonOf(c.loadImage(image));
    await settle(10);
    client.setUserId('B');
    go();
    expect(await late).toBe('not-found');
    expect(await reasonOf(c.loadImage(image))).toBe('not-found');
  });
});

describe('never in the way', () => {
  const garbage: [string, typeof fetch][] = [
    ['nonsense', async (input) => (String(input).endsWith('/health') ? json(200, { capabilities: ['support'] }) : new Response('<html>', { status: 200 }))],
    ['wrong shapes', async (input) => (String(input).endsWith('/health') ? json(200, { capabilities: ['support'] }) : json(200, { conversation: 4, conversations: [null, {}], entries: 'x', participantSecret: 7, polls: 'no', more: true, cursor: {} }))],
    ['a refusal without words', async (input) => (String(input).endsWith('/health') ? json(200, { capabilities: ['support'] }) : new Response(null, { status: 418 }))],
    ['a synchronous throw', () => { throw new Error('sync'); }],
    ['nothing', (async () => undefined) as never],
  ];
  it.each(garbage)('never throws after init: %s', async (_name, bad) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const thrower = () => {
      throw new Error('mine');
    };
    const client = init(options({ fetch: bad, store: { get: thrower, set: thrower }, onError: thrower, getUserToken: thrower as never, beforeSend: (m) => m, debug: false }));
    for (const id of [null, 'A']) {
      client.setUserId(id);
      client.subscribe(thrower);
      const c = client.openConversation({ text: 'one', images: [png(), 5 as never] });
      c.subscribe(thrower);
      c.send({ text: 'two' });
      c.send(undefined as never);
      c.removeImage(c.addImage(png()));
      c.removeImage('none');
      c.markRead();
      client.conversation('cnv_1').subscribe(thrower);
      client.conversation(undefined as never).send({ text: 'x' });
      client.setAttributes({ a: 1, 'not a key': 2, b: null });
      client.setAttributes(undefined as never);
      client.openConversation(undefined as never);
      client.background();
      client.foreground();
      await settle(400_000);
      const settled = vi.fn();
      void client.refresh().then(settled);
      void client.flush(10).then(settled);
      await settle();
      expect(settled).toHaveBeenCalledTimes(2);
      expect(client.getSnapshot().conversations.every((x) => typeof x.id === 'string')).toBe(true);
      c.release();
    }
    await client.forget();
    client.close();
    client.close();
    client.openConversation({ text: 'after' });
    await client.refresh();
    await client.flush();
    client.foreground();
    await settle(60_000);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 5));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('does not hammer a server that answers nonsense', async () => {
    let count = 0;
    const client = init(options({ userId: 'A', getUserToken: async () => inlet.token('A'), fetch: async (input) => (String(input).endsWith('/health') ? json(200, { capabilities: ['support'] }) : ((count += 1), json(200, { more: true, cursor: 'x', entries: [], polls: { shownSeconds: 0 }, conversation: { id: 'cnv_1', state: 'open', unread: 0 } }))) }));
    client.conversation('cnv_1').subscribe(() => {});
    await settle(60_000);
    expect(count).toBeLessThan(30);
  });

  it('refuses a secret key, an empty version and an ID not prefixed sup_', () => {
    expect(() => init(options({ publishableKey: 'isk_secret' }))).toThrow(/publishable/);
    expect(() => init(options({ app: { version: ' ' } }))).toThrow(/version/);
    expect(() => init(options({ databaseId: 'fdb_1' }))).toThrow(/sup_/);
    expect(() => init(options({ baseUrl: '' }))).toThrow(/baseUrl/);
    expect(getClient()).toBeNull();
  });

  it('bounds attributes as the server does', () => {
    expect(ATTRIBUTES).toEqual({ key: CONFIG_ATTRIBUTE_KEY_PATTERN, max: CONFIG_CONTEXT_LIMITS.attributesMax, valueMax: CONFIG_CONTEXT_LIMITS.attributeValueMaxLength });
  });

  it('is one client per application', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = init(options());
    expect(client).toBeInstanceOf(SupportClient);
    expect(init(options())).toBe(client);
    expect(getClient()).toBe(client);
    expect(warn).toHaveBeenCalledTimes(1);
    client.close();
    expect(getClient()).toBeNull();
  });
});

describe('whether it was solved (SU-125)', () => {
  const solved = async () => {
    const client = init(options());
    const c = client.openConversation({ text: 'It crashes' });
    c.subscribe(() => {});
    await settle();
    const { id } = inlet.conversations[0]!;
    inlet.reply(id, 'Fixed');
    const solution = inlet.solve(id);
    await settle(6_000);
    return { client, c, id, solution };
  };
  const sent = () => inlet.asked('POST', /\/rating$/);

  it('asks once the team solved it, sends the answer about that solution, and shows it at once', async () => {
    const client = init(options());
    const early = client.openConversation({ text: 'Hello' });
    expect(early.getSnapshot()).toMatchObject({ canRate: false, rating: null });
    expect(await early.rate({ answer: 'no' })).toEqual({ ok: false, reason: 'refused' });
    client.close();
    resetSupportSlots();
    [inlet, store] = [new FakeSupport(), new DiskStore()];

    const { c, solution } = await solved();
    expect(c.getSnapshot()).toMatchObject({ canRate: true, rating: null });
    expect(await c.rate({ answer: 'no', comment: 'It still crashes' })).toEqual({ ok: true });
    expect(sent().map(({ body }) => body)).toEqual([{ solution, answer: 'no', comment: 'It still crashes' }]);
    expect(c.getSnapshot()).toMatchObject({ conversation: { state: 'open' }, canRate: true, rating: { answer: 'no', comment: 'It still crashes' } });
    // One after the other, in the order they were pressed.
    const both = [c.rate({ answer: 'yes' }), c.rate({ answer: 'no', comment: '' })];
    await settle();
    expect(await Promise.all(both)).toEqual([{ ok: true }, { ok: true }]);
    expect(c.getSnapshot().rating).toEqual({ answer: 'no', comment: null });
  });

  it('says why an answer did not arrive, keeps nothing of it, and takes it again', async () => {
    const { c, id, client } = await solved();
    inlet.offline = true;
    expect(await c.rate({ answer: 'no' })).toEqual({ ok: false, reason: 'network' });
    expect(c.getSnapshot()).toMatchObject({ canRate: true, rating: null });
    inlet.offline = false;
    // Stored, and its answer lost: the same again is harmless.
    inlet.loseAnswers = 1;
    expect(await c.rate({ answer: 'no' })).toEqual({ ok: false, reason: 'network' });
    expect(await c.rate({ answer: 'no' })).toEqual({ ok: true });
    expect(sent()).toHaveLength(2);

    // Solved once more, and not seen yet: it is no answer about that one, and the new question comes.
    vi.advanceTimersByTime(1_000);
    const second = inlet.solve(id);
    expect(await c.rate({ answer: 'yes' })).toEqual({ ok: false, reason: 'refused' });
    await settle();
    expect(c.getSnapshot()).toMatchObject({ canRate: true, rating: null, conversation: { rating: { solution: second } } });

    const count = sent().length;
    for (const wrong of [{ answer: 'maybe' }, {}, undefined, { answer: 'yes', comment: 'x'.repeat(1_001) }]) expect(await c.rate(wrong as never)).toEqual({ ok: false, reason: 'refused' });
    expect(sent()).toHaveLength(count);

    inlet.blocked.add(inlet.conversations[0]!.owner);
    expect(await c.rate({ answer: 'yes' })).toEqual({ ok: false, reason: 'blocked' });
    expect(reasons()).toContain('blocked');
    client.close();
    expect(await c.rate({ answer: 'yes' })).toEqual({ ok: false, reason: 'not-found' });
  });

  it('is of the person who was asked, and of nobody who came since', async () => {
    const { c, client } = await solved();
    inlet.respond = (asked) => (asked.path.endsWith('/rating') ? new Promise((resolve) => setTimeout(resolve, 500, undefined)) : undefined);
    client.setUserId('A');
    await settle();
    const late = c.rate({ answer: 'yes' });
    await settle(100);
    client.setUserId(null);
    await settle();
    expect(await late).toEqual({ ok: false, reason: 'not-found' });
    expect(client.getSnapshot().conversations).toEqual([]);
    expect(await c.rate({ answer: 'yes' })).toEqual({ ok: false, reason: 'not-found' });
  });

  it('asks nothing on a server that has no ratings', async () => {
    inlet.asksNothing = true;
    const { c } = await solved();
    expect(c.getSnapshot()).toMatchObject({ conversation: { state: 'solved' }, canRate: false, rating: null });
    expect(await c.rate({ answer: 'yes' })).toEqual({ ok: false, reason: 'refused' });
    expect(sent()).toEqual([]);
  });
});

describe('what an adapter supplies', () => {
  it('makes a device inside the lock, which reads the stored secret again', async () => {
    const values = new Map<string, string>();
    const storage = { read: (key: string) => values.get(key) ?? null, write: (key: string, value: string | null) => void (value === null ? values.delete(key) : values.set(key, value)) };
    let chain: Promise<unknown> = Promise.resolve();
    const exclusive = <T>(work: () => Promise<T>) => (chain = chain.then(work, work)) as Promise<T>;
    const [a, b] = [1, 2].map(() => new SupportClient(options({ store: new DiskStore() }), { storage, exclusive }));
    a!.openConversation({ text: 'one' });
    b!.openConversation({ text: 'two' });
    await settle();
    expect(inlet.devices).toHaveLength(1);
    await a!.refresh();
    expect(a!.getSnapshot().conversations.map((c) => c.subject).sort()).toEqual(['one', 'two']);
    a!.close();
    b!.close();
  });

  it('asks through the adapter, which may answer for several, with a key that tells people apart', async () => {
    const keys: string[] = [];
    const client = initWith(signedIn({ userId: 'A' }), { ask: (key, go) => (keys.push(key), go()), context: { platform: 'web' } });
    client.subscribe(() => {});
    await settle();
    client.setUserId('B');
    await settle();
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
});
