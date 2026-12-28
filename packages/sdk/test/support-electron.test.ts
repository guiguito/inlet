import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserSafe } from '../build-checks.mjs';
import { sharedIdentity } from '../src/identity.js';
import { createElectronRenderer, type RendererSupportMessage } from '../src/support/electron-renderer.js';
import { installElectronMain, type ElectronSupportInitOptions, type ElectronSupportModule } from '../src/support/electron.js';
import { init as initNode } from '../src/support/node.js';
import { getClient, type SupportClient } from '../src/support/index.js';
import { ARRIVALS, DATABASE, FakeSupport, KEY, MOMENTS, resetSupportSlots } from './support-helpers.js';

/**
 * `inlet-sdk/support/electron`, `/electron-renderer` and `/node` (Customer Support SU-165, SU-169; Crash Reports
 * CR-111), against a fake `electron` whose IPC clones every message as Electron does.
 */

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'inlet-support-'));
  dirs.push(dir);
  return dir;
};
let inlet: FakeSupport;
let errors: string[];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00.000Z') });
  resetSupportSlots();
  inlet = new FakeSupport();
  errors = [];
});
afterEach(() => {
  getClient()?.close();
  vi.useRealTimers();
  resetSupportSlots();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const settle = (ms = 2_000) => vi.advanceTimersByTimeAsync(ms);

class Contents {
  readonly listeners = new Map<string, ((payload: unknown) => void)[]>();
  readonly events = new Map<string, (() => void)[]>();
  readonly received: unknown[] = [];
  destroyed = false;
  isDestroyed = () => this.destroyed;
  send(channel: string, payload: unknown) {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.received.push(payload);
    for (const listener of this.listeners.get(channel) ?? []) listener(structuredClone(payload));
  }
  on(event: string, listener: () => void) {
    this.events.set(event, [...(this.events.get(event) ?? []), listener]);
  }
  off(event: string, listener: () => void) {
    this.events.set(event, (this.events.get(event) ?? []).filter((one) => one !== listener));
  }
  emit(event: string) {
    if (event === 'destroyed') this.destroyed = true;
    for (const listener of this.events.get(event) ?? []) listener();
  }
}
class Page {
  document = { visibilityState: 'visible' };
  readonly listeners = new Map<string, (() => void)[]>();
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
  show(visible: boolean) {
    this.document.visibilityState = visible ? 'visible' : 'hidden';
    this.fire('visibilitychange');
  }
}

function fakeElectron(userData = tempDir()) {
  const ipc = new Map<string, Set<(event: { sender?: Contents }, payload: unknown) => void>>();
  const toMain = (channel: string, sender: Contents, payload: unknown) => ipc.get(channel)?.forEach((listener) => listener({ sender }, payload));
  const sent: RendererSupportMessage[] = [];
  const all: Contents[] = [];
  const electron: ElectronSupportModule = {
    webContents: { getAllWebContents: () => all },
    app: { getPath: () => userData, getVersion: () => '3.1.0', getName: () => 'HappyVibe' },
    ipcMain: { on: (channel, listener) => void ipc.set(channel, (ipc.get(channel) ?? new Set()).add(listener as never)), off: (channel, listener) => void ipc.get(channel)?.delete(listener as never) },
  };
  /** A page of a window: a reload is a new page of the same contents. */
  const load = (contents: Contents) => {
    contents.listeners.clear();
    if (!all.includes(contents)) all.push(contents);
    const page = new Page();
    const client = createElectronRenderer(
      {
        send: (channel, message) => {
          const cloned = structuredClone(message);
          sent.push(cloned);
          toMain(channel, contents, cloned);
        },
        on: (channel, listener) => contents.listeners.set(channel, [...(contents.listeners.get(channel) ?? []), listener]),
      },
      { page },
    );
    return Object.assign(client, { page, contents });
  };
  const raw = (contents: Contents, payload: unknown) => toMain('inlet:support', contents, payload);
  return { electron, ipc, sent, raw, userData, load, window: () => load(new Contents()) };
}
const install = (electron: ElectronSupportModule, more: Partial<ElectronSupportInitOptions> = {}) =>
  installElectronMain({ baseUrl: 'https://inlet.example.com', publishableKey: KEY, databaseId: DATABASE, fetch: inlet.fetch, onError: (reason) => errors.push(reason), ...more }, { electron });
const texts = (c: { getSnapshot(): { entries: { text: string }[] } }) => c.getSnapshot().entries.map((e) => e.text);
const png = (name = 'a.png') => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });

describe('Electron (SU-169, CR-111)', () => {
  it('a window writes, sees it at once, is answered, and every window sees the same', async () => {
    const { electron, window } = fakeElectron();
    await install(electron);
    const [one, two] = [window(), window()];
    let told = 0;
    inlet.respond = () => new Promise((resolve) => setTimeout(resolve, 50, undefined));
    two.subscribe(() => (told += 1));
    const c = one.openConversation({ text: 'Hello', images: [png()], subject: 'Help', email: 'a@example.com', name: 'Ann' });
    await settle(0);
    expect(c.getSnapshot().entries).toMatchObject([{ text: 'Hello', status: 'sending', images: [{ name: 'a.png' }] }]);
    await settle();
    expect(c.getSnapshot()).toMatchObject({ conversation: { number: 1, subject: 'Help' }, entries: [{ text: 'Hello', status: 'sent', attachments: [{ name: 'a.png' }] }] });
    expect(inlet.asked('POST', '/conversations')[0]!.body).toMatchObject({ subject: 'Help', email: 'a@example.com', name: 'Ann', context: { app: { version: '3.1.0', id: 'HappyVibe' } } });
    expect(two.getSnapshot()).toEqual(one.getSnapshot());
    expect(told).toBeGreaterThan(0);

    const other = two.conversation(two.getSnapshot().conversations[0]!.id);
    let shown = 0;
    other.subscribe(() => (shown += 1));
    c.send({ text: 'Again' });
    inlet.reply(inlet.conversations[0]!.id, 'Hi Ann');
    await settle(6_000);
    expect(texts(other)).toEqual(expect.arrayContaining(['Hello', 'Again', 'Hi Ann']));
    expect(other.getSnapshot()).toEqual(c.getSnapshot());
    expect(shown).toBeGreaterThan(0);
    // The same object until something changes, as `useSyncExternalStore` asks.
    expect(other.getSnapshot()).toBe(other.getSnapshot());
    other.markRead();
    await settle();
    expect(one.getSnapshot().unread).toBe(0);
    expect(inlet.asked('POST', /\/read$/)).toHaveLength(1);
  });

  it('the renderer sends the text, the images, the subject, the address and the name, and nothing more', async () => {
    const { electron, window, sent } = fakeElectron();
    await install(electron);
    const one = window();
    const c = one.openConversation({ text: 'Hello', images: [new Uint8Array([1])], subject: 's', email: 'a@example.com', name: 'n', userId: 'x', attributes: { a: 1 } } as never);
    c.send({ text: 'Again', userId: 'x' } as never);
    c.addImage(png());
    await one.refresh();
    await settle();
    void c.rate({ answer: 'yes', comment: 'c', solution: 'x', by: 'x' } as never);
    await settle();
    const allowed: Record<string, string[]> = { open: ['at', 'text', 'images', 'subject', 'email', 'name'], send: ['at', 'text'], image: ['at', 'id', 'image'], visible: ['visible'], hello: [], refresh: ['request'], rate: ['at', 'answer', 'comment', 'request'] };
    for (const { op, ...fields } of sent) expect(allowed[op], op).toEqual(expect.arrayContaining(Object.keys(fields)));
    expect(new Set(sent.map(({ op }) => op))).toEqual(new Set(['hello', 'visible', 'open', 'send', 'image', 'refresh', 'rate']));
  });

  it('a window rates through main, which takes an answer and a comment and gives the solution itself (SU-125)', async () => {
    const { electron, window, raw } = fakeElectron();
    await install(electron);
    const one = window();
    const c = one.openConversation({ text: 'Hello' });
    c.subscribe(() => {});
    await settle();
    expect(c.getSnapshot()).toMatchObject({ canRate: false, rating: null });
    expect(await c.rate({ answer: 'no' })).toEqual({ ok: false, reason: 'refused' });
    const solution = inlet.solve(inlet.conversations[0]!.id);
    await settle(6_000);
    expect(c.getSnapshot().canRate).toBe(true);
    const answers = () => inlet.asked('POST', /\/rating$/).map(({ body }) => body);
    const at = c.at;
    for (const payload of [{ answer: 'no' }, { answer: 'no', request: 5 }, { answer: { toString: () => 'no' }, request: 'a' }, { answer: ['no'], request: 'b' }, { answer: 'no', comment: 'x'.repeat(5_000_000), request: 'c' }, { answer: 'no', at: 'zz', request: 'd' }]) raw(one.contents, { op: 'rate', at, ...payload });
    await settle();
    expect(answers()).toEqual([]);
    expect(one.contents.received.filter((payload) => 'reply' in (payload as object))).toEqual(expect.arrayContaining([{ reply: 'c', reason: 'refused' }, { reply: 'd', reason: 'not-found' }]));
    raw(one.contents, { op: 'rate', at, answer: 'yes', comment: 7, solution: '2020-01-01T00:00:00.000Z', request: 'e' });
    await settle();
    expect(answers()).toEqual([{ solution, answer: 'yes' }]);
    const rated = c.rate({ answer: 'no', comment: 'Still' });
    await settle();
    expect(await rated).toEqual({ ok: true });
    expect(c.getSnapshot()).toMatchObject({ canRate: true, rating: { answer: 'no', comment: 'Still' }, conversation: { state: 'open' } });
    // No main to ask.
    expect(await createElectronRenderer({}, { page: {} }).conversation('cnv_x').rate({ answer: 'yes' })).toEqual({ ok: false, reason: 'network' });
  });

  it('main ignores or bounds whatever else a renderer sends', async () => {
    const { electron, raw } = fakeElectron();
    const main = await install(electron, { userId: 'ann' });
    const contents = new Contents();
    for (const payload of [null, 1, 'x', [], {}, { op: 'nope' }, { op: 'open' }, { op: 'open', at: 'a' }, { op: 'open', at: 'a', text: { toString: () => 'x' } }, { op: 'open', at: 'x'.repeat(100), text: 'a' }, { op: 'send', at: 'a', text: 'no such' }, { op: 'take', at: 'b', id: 5 }, { op: 'show', at: 'zz', shown: true }, { op: 'image', at: 'a', id: 'x', image: {} }, { op: '__proto__' }, { op: 'constructor' }]) raw(contents, payload);
    await settle();
    expect(main.getSnapshot().conversations).toEqual([]);
    expect(inlet.asked('POST', '/conversations')).toEqual([]);

    raw(contents, { op: 'hello' });
    raw(contents, { op: 'open', at: 'a', text: 'Hello', email: 7, name: null, subject: ['x'], userId: 'bob', attributes: { admin: true }, context: { platform: 'ios' }, messageId: 'mine', installationId: 'x' });
    await settle();
    const { body } = inlet.asked('POST', '/conversations')[0]!;
    expect(body).toMatchObject({ text: 'Hello', userId: 'ann' });
    expect(body.context.platform).not.toBe('ios');
    expect(body.messageId).not.toBe('mine');
    for (const field of ['email', 'name', 'subject', 'attributes', 'installationId']) expect(body).not.toHaveProperty(field);

    // Too long: refused and shown, not carried around whole. Too many images: refused. Not an image: refused.
    raw(contents, { op: 'open', at: 'b', text: 'x'.repeat(5_000_000) });
    raw(contents, { op: 'open', at: 'c', text: 'many', images: Array.from({ length: 1000 }, () => ({ name: 'a.png', type: 'image/png', bytes: new Uint8Array(1) })) });
    raw(contents, { op: 'open', at: 'd', text: 'odd', images: [{ name: 'a.png', bytes: 'text' }] });
    raw(contents, { op: 'open', at: 'e', text: 'huge', images: [{ name: 'a.png', bytes: { byteLength: 1 } }] });
    raw(contents, { op: 'open', at: 'f', text: 'large', images: [{ name: 'a.png', bytes: new Uint8Array(25 * 1024 * 1024 + 1) }] });
    await settle();
    expect(errors.filter((reason) => reason === 'refused').length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(contents.received).length).toBeLessThan(200_000);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
  });

  it('a reload loses nothing: what was sent, what waits, and the images being added', async () => {
    const { electron, load, window } = fakeElectron();
    await install(electron);
    const before = window();
    before.openConversation({ text: 'Hello' });
    await settle();
    const { id } = before.getSnapshot().conversations[0]!;
    const c = before.conversation(id);
    c.subscribe(() => {});
    const image = c.addImage(png('kept.png'));
    await settle();
    expect(c.getSnapshot().images).toEqual([{ id: image, state: 'uploaded' }]);
    inlet.offline = true;
    before.openConversation({ text: 'Waiting' });
    await settle(100);
    before.page.fire('pagehide');
    const after = load(before.contents);
    expect(after.getSnapshot().conversations.map((one) => one.subject)).toEqual(['Waiting', 'Hello']);
    const again = after.conversation(id);
    expect(again.getSnapshot().images).toEqual([{ id: image, state: 'uploaded' }]);
    again.send({ text: 'With it' });
    inlet.offline = false;
    await settle(60_000);
    expect(inlet.conversations[0]!.entries.at(-1)).toMatchObject({ text: 'With it', attachments: [{ name: 'kept.png' }] });
    expect(inlet.conversations.map((one) => one.subject)).toEqual(['Hello', 'Waiting']);
  });

  it('asks only while a window is visible, and for a conversation only while one shows it', async () => {
    const { electron, window } = fakeElectron();
    await install(electron);
    const [one, two] = [window(), window()];
    const c = one.openConversation({ text: 'Hello' });
    await settle();
    const { id } = inlet.conversations[0]!;
    const during = async (path: string | RegExp, ms = 60_000) => {
      const before = inlet.asked('GET', path).length;
      await settle(ms);
      return inlet.asked('GET', path).length - before;
    };
    expect(await during(`/conversations/${id}`)).toBe(0);
    const stop = c.subscribe(() => {});
    expect(await during(`/conversations/${id}`)).toBeGreaterThanOrEqual(10);
    one.page.show(false);
    // The other is still there.
    expect(await during(`/conversations/${id}`)).toBeGreaterThanOrEqual(10);
    two.page.show(false);
    expect(await during(/./, 600_000)).toBe(0);
    one.page.show(true);
    expect(await during(`/conversations/${id}`, 100)).toBe(1);
    stop();
    expect(await during(`/conversations/${id}`)).toBeLessThanOrEqual(1);
    // A window that closes shows nothing any more, whatever it had said.
    c.subscribe(() => {});
    await settle(100);
    one.contents.emit('destroyed');
    expect(await during(/./, 600_000)).toBe(0);
  });

  it('makes no request by itself, and pushes nothing to a window that did not ask', async () => {
    const { electron, window } = fakeElectron();
    const main = await install(electron);
    const one = window();
    one.subscribe(() => {});
    await settle(600_000);
    expect(inlet.requests).toEqual([]);
    const stranger = new Contents();
    main.openConversation({ text: 'from main' });
    await settle();
    expect(one.getSnapshot().conversations).toHaveLength(1);
    expect(stranger.received).toEqual([]);
  });

  it('what a window typed for one person never leaves as the next', async () => {
    const { electron, window } = fakeElectron();
    const main = await install(electron, { getUserToken: async () => inlet.token(sharedIdentity().userId!), userId: 'ann' });
    const one = window();
    const c = one.openConversation({ text: 'of Ann' });
    await settle();
    main.setUserId('bob');
    expect(c.getSnapshot().entries).toEqual([]);
    expect(one.getSnapshot().conversations).toEqual([]);
    c.send({ text: 'still of Ann' });
    await settle();
    expect(errors).toContain('not-found');
    expect(inlet.messagesOf('bob')).toEqual([]);
    expect(inlet.asked('POST', /messages$/)).toEqual([]);
  });

  it('a window opens a conversation again for whoever has it now, not as the person before had it', async () => {
    const { electron, window } = fakeElectron();
    const main = await install(electron, { getUserToken: async () => inlet.token(sharedIdentity().userId!), userId: 'ann' });
    const one = window();
    one.openConversation({ text: 'of Ann' });
    await settle();
    const { id } = one.getSnapshot().conversations[0]!;
    one.conversation(id);
    main.setUserId('bob');
    main.setUserId('ann');
    await settle();
    main.setUserId(null);
    main.setUserId('bob');
    inlet.conversations[0]!.owner = 'u:bob';
    const c = one.conversation(id);
    c.subscribe(() => {});
    await settle();
    expect(texts(c)).toEqual(['of Ann']);
  });

  it('release takes back the images, unless another window shows the conversation', async () => {
    const { electron, window } = fakeElectron();
    await install(electron);
    const [one, two] = [window(), window()];
    const c = one.openConversation({ text: 'Hello' });
    await settle();
    const other = two.conversation(inlet.conversations[0]!.id);
    other.subscribe(() => {});
    c.addImage(png());
    await settle();
    c.release();
    await settle();
    expect(other.getSnapshot().images).toHaveLength(1);
    other.release();
    await settle();
    expect(inlet.uploads).toEqual([]);
    const again = one.conversation(inlet.conversations[0]!.id);
    const image = again.addImage(png());
    await settle();
    again.removeImage(image);
    await settle();
    expect(again.getSnapshot().images).toEqual([]);
    // As in a browser, one that was released goes on when it is used again.
    again.release();
    again.subscribe(() => {});
    again.send({ text: 'After' });
    await settle();
    expect(again.getSnapshot().entries.at(-1)).toMatchObject({ text: 'After', status: 'sent' });
  });

  it('keeps the secret and what waits in main, across a restart, readable by its user alone', async () => {
    const userData = tempDir();
    inlet.offline = true;
    const first = fakeElectron(userData);
    await install(first.electron);
    const window = first.window();
    window.openConversation({ text: 'Hello' });
    await settle(100);
    const dir = join(userData, 'inlet', 'support');
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      for (const file of readdirSync(dir)) expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    }
    getClient()!.close();
    resetSupportSlots();
    inlet.offline = false;
    const next = fakeElectron(userData);
    await install(next.electron);
    await settle();
    expect(inlet.conversations.map((one) => one.subject)).toEqual(['Hello']);
    const page = next.window();
    expect(page.getSnapshot().conversations).toHaveLength(1);
    expect(JSON.stringify([window.contents.received, page.contents.received])).not.toContain('isp_');
  });

  it('a second install answers each message once, and uninstall stops', async () => {
    const { electron, ipc, window } = fakeElectron();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const main = await install(electron);
    expect(await install(electron)).toBe(main);
    window().openConversation({ text: 'Hello' });
    await settle();
    expect(inlet.conversations).toHaveLength(1);
    main.uninstall();
    expect(ipc.get('inlet:support')!.size).toBe(0);
  });

  it('uninstall leaves no listener on a window, and an install after it serves the page that is open', async () => {
    const { electron, window } = fakeElectron();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const main = await install(electron);
    const one = window();
    const c = one.openConversation({ text: 'Hello' });
    c.subscribe(() => {});
    one.subscribe(() => {});
    await settle();
    inlet.offline = true;
    const waiting = one.openConversation({ text: 'Waits' });
    await settle(100);
    main.uninstall();
    expect([...one.contents.events.values()].flat()).toEqual([]);
    await install(electron);
    expect([...one.contents.events.values()].flat()).toHaveLength(2);
    inlet.offline = false;
    inlet.reply(inlet.conversations[0]!.id, 'Still here');
    await settle(60_000);
    expect(c.getSnapshot().entries.at(-1)).toMatchObject({ text: 'Still here' });
    waiting.send({ text: 'And this' });
    await settle(6_000);
    expect(texts(waiting)).toEqual(['Waits', 'And this']);
  });

  it('bounds what a window can make main hold: IDs it invents, openings that are refused, images', async () => {
    const { electron, raw } = fakeElectron();
    const main = await install(electron);
    const contents = new Contents();
    raw(contents, { op: 'open', at: 'real', text: 'Hello' });
    await settle();
    for (let at = 0; at < 250; at += 1) {
      raw(contents, { op: 'take', at: `t${at}`, id: `cnv_no${at}` });
      raw(contents, { op: 'show', at: `t${at}`, shown: true });
      raw(contents, { op: 'open', at: `o${at}`, text: '' });
    }
    for (let at = 0; at < 200; at += 1) raw(contents, { op: 'image', at: `t${at + 50}`, id: `i${at}`, image: { name: 'a.png', type: '', bytes: new Uint8Array(1) } });
    contents.received.length = 0;
    expect(main.getSnapshot().conversations.length).toBeLessThanOrEqual(101);
    await settle(5_000);
    const before = inlet.requests.length;
    await settle(60_000);
    expect(inlet.requests.length - before).toBeLessThanOrEqual(20);
    raw(contents, { op: 'open', at: 'after', text: 'Still works' });
    expect(main.getSnapshot().conversations.map((one) => one.subject)).toContain('Still works');
  }, 30_000);

  it('a window loads an image of a conversation it shows, over main, and no other (SU-081)', async () => {
    const { electron, window, raw, sent } = fakeElectron();
    const main = await install(electron);
    const one = window();
    const c = one.openConversation({ text: 'Hello' });
    c.subscribe(() => {});
    await settle();
    const image = inlet.replyWithImage(c.getSnapshot().conversation!.id, 'Look');
    const elsewhere = one.openConversation({ text: 'Another' });
    await settle(7_000);
    const blob = await c.loadImage(image);
    expect([blob.type, [...new Uint8Array(await blob.arrayBuffer())]]).toEqual(['image/webp', [82, 73, 70, 70]]);
    const asked = () => inlet.requests.filter(({ path }) => path.startsWith('/attachments/')).length;
    expect(asked()).toBe(1);
    // Of the same person, and not of the conversation it names; of one that main does not hold; and what is no request.
    await expect(elsewhere.loadImage(image)).rejects.toMatchObject({ reason: 'not-found' });
    raw(one.contents, { op: 'loadImage', at: 'invented', id: image, request: 'r1' });
    raw(one.contents, { op: 'loadImage', at: c.at, id: image, request: { a: 1 } });
    raw(one.contents, { op: 'loadImage', at: c.at, id: 7, request: 'r2' });
    await settle();
    expect(asked()).toBe(1);
    expect(one.contents.received).toContainEqual({ reply: 'r1', reason: 'not-found' });
    inlet.offline = true;
    await expect(c.loadImage(image)).rejects.toMatchObject({ reason: 'network' });
    inlet.offline = false;
    expect(JSON.stringify([sent, one.contents.received])).not.toContain(inlet.devices[0]!.secret);

    // Main is installed again before it answered: nobody waits for ever.
    main.uninstall();
    const waits = c.loadImage(image);
    void waits.catch(() => {});
    await install(electron);
    await expect(waits).rejects.toMatchObject({ reason: 'network' });
  });

  it('a renderer without a bridge throws nothing', async () => {
    const debug = vi.fn();
    const client = createElectronRenderer({ debug });
    client.openConversation({ text: 'Hello' }).send({ text: 'x' });
    await client.refresh();
    await expect(client.conversation('cnv_1').loadImage('sat_1')).rejects.toMatchObject({ reason: 'network' });
    expect(client.getSnapshot().status).toBe('idle');
    expect(debug).toHaveBeenCalled();
  });

  it('the renderer bundle holds no key, no transport and no Node import', async () => {
    const outfile = join(tempDir(), 'renderer.js');
    await build({ entryPoints: ['src/support/electron-renderer.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['node:*'], outfile });
    browserSafe([outfile]);
    const code = readFileSync(outfile, 'utf8');
    for (const word of ['fetch(', 'fetchImpl', 'ipk_', 'publishableKey', 'inlet-participant', 'authorization', 'getUserToken']) expect(code).not.toContain(word);
  });
});

describe('Node (SU-165)', () => {
  const options = { baseUrl: 'https://inlet.example.com', publishableKey: KEY, databaseId: DATABASE, app: { version: '1.0.0' } };

  it('writes the secret for its user alone, in a directory of its own, and only once the person has written', async () => {
    const persistenceDir = join(tempDir(), 'app');
    mkdirSync(persistenceDir, { mode: 0o755 });
    chmodSync(persistenceDir, 0o755);
    const client = initNode({ ...options, persistenceDir, fetch: inlet.fetch });
    await settle();
    expect(readdirSync(persistenceDir)).toEqual([]);
    client.openConversation({ text: 'Hello' });
    await settle();
    const dir = join(persistenceDir, 'support');
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0]!), 'utf8')).toContain(inlet.devices[0]!.secret);
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, files[0]!)).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      // The application's own directory is left as it was.
      expect(statSync(persistenceDir).mode & 0o777).toBe(0o755);
    }
    expect(inlet.asked('POST', '/conversations')[0]!.body.context).toMatchObject({ runtime: { name: 'node' } });
  });

  it('works in memory without a directory, or with one that cannot be written, and says so once', async () => {
    const file = join(tempDir(), 'file');
    writeFileSync(file, '');
    for (const more of [{}, { persistenceDir: file }]) {
      const said: string[] = [];
      const client = initNode({ ...options, ...more, fetch: inlet.fetch, debug: (message) => said.push(message) });
      const c = client.openConversation({ text: 'Hello' });
      await settle();
      c.send({ text: 'Again' });
      await settle();
      expect(texts(c)).toEqual(['Hello', 'Again']);
      expect(said.filter((line) => /memory|storage/i.test(line))).toHaveLength(1);
      client.close();
      resetSupportSlots();
    }
  });

  it.each(ARRIVALS)('%s, said while it starts: the first who signed in reads what nobody had written, and nobody else (round 5)', async (_said, people, reads) => {
    for (const [before, between] of MOMENTS) {
      inlet = new FakeSupport();
      const persistenceDir = tempDir();
      const start = () => initNode({ ...options, persistenceDir, fetch: inlet.fetch });
      const end = () => {
        getClient()!.close();
        resetSupportSlots();
      };
      start().openConversation({ text: 'before' });
      await settle();
      end();
      const client = start();
      if (before > 0) await settle(before);
      for (const [at, person] of people.entries()) {
        if (at === 1 && between > 0) await settle(between);
        client.setUserId(person);
      }
      void client.refresh();
      await settle();
      expect(client.getSnapshot().conversations.map(({ subject }) => subject), `${before} ms, then ${between}`).toEqual(reads ? ['before'] : []);
      end();
    }
  });

  /** Ruling R36, as in a store that is asynchronous: `support-secret.test.ts` has the whole of it. */
  describe('a secret that cannot be read', () => {
    /** A run that wrote, and the next, whose file cannot be read. `inlet.token` of whoever is signed in, if there are to be tokens. */
    async function locked(more: Partial<Parameters<typeof initNode>[0]> = {}) {
      const persistenceDir = tempDir();
      const said: string[] = [];
      const start = () => initNode({ ...options, persistenceDir, fetch: inlet.fetch, debug: (message) => said.push(message), ...more });
      start().openConversation({ text: 'before' });
      await settle();
      getClient()!.close();
      resetSupportSlots();
      const dir = join(persistenceDir, 'support');
      const file = join(dir, readdirSync(dir)[0]!);
      const kept = readFileSync(file, 'utf8');
      chmodSync(file, 0o000);
      const next = async () => {
        getClient()!.close();
        resetSupportSlots();
        const client = start();
        void client.refresh();
        await settle();
        return subjects(client);
      };
      const client = start();
      await settle(500);
      return { client, said, file, kept, next, unlock: () => chmodSync(file, 0o600) };
    }
    const subjects = (client: SupportClient) => client.getSnapshot().conversations.map((one) => one.subject);
    const can = process.platform !== 'win32' && process.getuid?.() !== 0;

    it.runIf(can)('is waited for, and after 30 seconds left where it is, while the run goes on in memory and says so once', async () => {
      const { client, said, file, kept, next, unlock } = await locked();
      const c = client.openConversation({ text: 'meanwhile' });
      await settle();
      expect(c.getSnapshot().entries.map(({ status }) => status)).toEqual(['sending']);
      await settle(30_000);
      c.send({ text: 'again' });
      await settle();
      expect(texts(c)).toEqual(['meanwhile', 'again']);
      expect(c.getSnapshot().entries.map(({ status }) => status)).toEqual(['sent', 'sent']);
      expect(said.filter((line) => /secret of this device cannot be read/.test(line))).toHaveLength(1);
      unlock();
      client.setUserId('A');
      await settle();
      expect(readFileSync(file, 'utf8')).toBe(kept);
      expect(await next()).toEqual(['before']);
    });

    it.runIf(can)('is of the first who signed in meanwhile, and not of the next', async () => {
      const { client, file, next } = await locked();
      client.setUserId('A');
      client.setUserId('B');
      void client.refresh();
      await settle(10_000);
      expect(subjects(client)).toEqual([]);
      expect(existsSync(file)).toBe(false);
      expect(await next()).toEqual([]);
    });

    it.runIf(can)('stays when somebody with a token claims the one in memory', async () => {
      const { client, unlock, file, kept } = await locked({ getUserToken: async () => inlet.token('A') });
      client.openConversation({ text: 'meanwhile' });
      await settle(31_000);
      client.setUserId('A');
      void client.refresh();
      await settle();
      expect(inlet.devices[1]!.claimedBy).toBe('A');
      unlock();
      expect(readFileSync(file, 'utf8')).toBe(kept);
    });

    it.runIf(can)('is deleted by forget, also when its directory cannot be written for a while', async () => {
      const { client, unlock, file, next } = await locked();
      const dir = join(file, '..');
      unlock();
      await settle(6_000);
      chmodSync(dir, 0o500);
      void client.forget();
      await settle();
      expect(existsSync(file)).toBe(true);
      chmodSync(dir, 0o700);
      await settle(6_000);
      expect(existsSync(file)).toBe(false);
      expect(await next()).toEqual([]);
    });
  });

  it('a message that another process holds is left to it, and one that a dead process left is sent', async () => {
    const persistenceDir = tempDir();
    inlet.offline = true;
    initNode({ ...options, persistenceDir, fetch: inlet.fetch }).openConversation({ text: 'Hello' });
    await settle();
    getClient()!.close();
    resetSupportSlots();
    inlet.offline = false;
    const dir = join(persistenceDir, 'support');
    const file = join(dir, readdirSync(dir).find((name) => name.includes('queue'))!);
    const item = JSON.parse(readFileSync(file, 'utf8')) as { by: string };
    const [, ...rest] = item.by.split(' ');
    // The parent of this process lives; that other number does not.
    for (const [pid, sent] of [[process.ppid, 0], [999_999_999, 1]]) {
      writeFileSync(file, JSON.stringify({ ...item, by: [pid, ...rest].join(' ') }));
      initNode({ ...options, persistenceDir, fetch: inlet.fetch });
      await settle();
      expect(inlet.conversations).toHaveLength(sent!);
      getClient()!.close();
      resetSupportSlots();
    }
  });

  it('takes over the lock of a process that died', async () => {
    const persistenceDir = tempDir();
    const dir = join(persistenceDir, 'support');
    mkdirSync(dir);
    writeFileSync(join(dir, 'device.lock'), '999999999');
    initNode({ ...options, persistenceDir, fetch: inlet.fetch }).openConversation({ text: 'Hello' });
    await settle();
    expect(inlet.conversations).toHaveLength(1);
    expect(readdirSync(dir)).not.toContain('device.lock');
    // One that has the number of a process that lives is taken after a while.
    getClient()!.close();
    resetSupportSlots();
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    writeFileSync(join(dir, 'device.lock'), String(process.pid));
    utimesSync(join(dir, 'device.lock'), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
    initNode({ ...options, persistenceDir, fetch: inlet.fetch }).openConversation({ text: 'Two' });
    await settle();
    expect(inlet.conversations).toHaveLength(2);
  });

  it('two processes that write first at the same moment make one device, and both conversations are read', async () => {
    vi.useRealTimers();
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        setTimeout(async () => {
          const answer = await inlet.fetch(`http://x${request.url}`, { method: request.method!, headers: request.headers as Record<string, string>, ...(body ? { body } : {}) });
          response.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
        }, 50);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const persistenceDir = tempDir();
      const outfile = join(tempDir(), 'node.mjs');
      await build({ entryPoints: ['src/support/node.ts'], bundle: true, format: 'esm', platform: 'node', outfile });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const code = (text: string) => `import { init } from ${JSON.stringify(outfile)};
        const client = init({ baseUrl: '${url}', publishableKey: '${KEY}', databaseId: '${DATABASE}', app: { version: '1' }, persistenceDir: ${JSON.stringify(persistenceDir)} });
        client.openConversation({ text: '${text}' });
        await client.flush(10_000);`;
      const run = promisify(execFile);
      await Promise.all(['one', 'two', 'three'].map((text) => run(process.execPath, ['--input-type=module', '-e', code(text)])));
      expect(inlet.devices).toHaveLength(1);
      const reader = initNode({ ...options, baseUrl: url, persistenceDir });
      await reader.refresh();
      expect(reader.getSnapshot().conversations.map((c) => c.subject).toSorted()).toEqual(['one', 'three', 'two']);
    } finally {
      server.close();
    }
  }, 30_000);
});
