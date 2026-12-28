import { join } from 'node:path';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { electronMainContext } from '../electron-main.js';
import type { SupportClient } from './client.js';
import type { SupportConversation } from './conversation.js';
import { SUPPORT_IPC_CHANNEL, SUPPORT_STATE_CHANNEL, type SupportState } from './electron-renderer.js';
import { filesIn } from './files.js';
import { initWith } from './index.js';
import type { ConversationSnapshot, SupportError, SupportImage, SupportInitOptions, SupportSnapshot } from './types.js';

export * from './index.js';
// The renderer half is `inlet-sdk/support/electron-renderer`, which is browser-safe.
export { SUPPORT_IPC_CHANNEL, SUPPORT_STATE_CHANNEL, type RendererSupportMessage, type SupportReply, type SupportState } from './electron-renderer.js';

/**
 * `inlet-sdk/support/electron`, the main process (Customer Support SU-165, SU-169; Crash Reports CR-111).
 *
 * The one client is here, with the key, `getUserToken`, the device's secret and what waits, under the application's
 * user-data directory. A window says what the person wrote and what it shows, and is sent snapshots. Whatever
 * comes from a window is untrusted: only the fields below are read, by type and by size, and who the person is, the
 * context and the attributes are main's alone.
 *
 * `electron` is imported lazily and typed minimally, so this module loads outside Electron.
 */

type Listener = (...args: never[]) => void;
type WebContentsLike = { send(channel: string, payload: unknown): void; isDestroyed?(): boolean; on?(event: string, listener: () => void): unknown; off?(event: string, listener: () => void): unknown };
export type ElectronSupportModule = {
  app: { getPath(name: 'userData'): string; getVersion(): string; getName(): string };
  ipcMain: {
    on(channel: string, listener: (event: { sender?: WebContentsLike }, payload: unknown) => void): unknown;
    off?(channel: string, listener: Listener): unknown;
    removeListener?(channel: string, listener: Listener): unknown;
  };
  webContents?: { getAllWebContents(): WebContentsLike[] };
};

async function electron(): Promise<ElectronSupportModule> {
  // A string variable keeps bundlers from trying to resolve the module for the browser.
  const name = 'electron';
  return (await import(name)) as ElectronSupportModule;
}

export type ElectronSupportInitOptions = Omit<SupportInitOptions, 'app' | 'store'> & {
  /** Each part defaults to the application's own: `app.getVersion()`, and `app.getName()` for `id`. */
  app?: { version?: string; build?: string; id?: string };
  /** Where the secret and what waits live, in a directory `support` of their own. Defaults to `<userData>/inlet`. */
  persistenceDir?: string;
};

export type ElectronMainSupport = SupportClient & {
  /** Stops listening and sending to windows. The client stays; `close()` it too. */
  uninstall(): void;
};

/** What a window may hold open: the oldest goes first, and those that are shown last. */
const HELD_MAX = 200;
/** Images a window may be adding, in all its conversations. */
const IMAGES_MAX = 20;
/** Of one image. The server has its own limit, which its operator sets. */
const IMAGE_BYTES_MAX = 25 * 1024 * 1024;

/** A conversation under the name a page gave it. Windows that show the same one have the same object, so also its images being added. */
type Held = { conversation: SupportConversation; stop: (() => void) | null; sent: ConversationSnapshot | null };
type Window = { contents: WebContentsLike; unwatch: () => void; visible: boolean; sent: SupportSnapshot | null; lists: Map<string, () => void>; held: Map<string, Held> };

/** Cut one past its limit, so that what is too long is still refused and shown so, without being carried around whole. */
const bounded = (value: unknown, max: number): string | undefined => (typeof value === 'string' ? value.slice(0, max + 1) : undefined);
const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64;

/** Not an image: null, which the client refuses as any other. */
function imageOf(value: unknown): SupportImage {
  const { name, type, bytes } = Object(value) as Record<string, unknown>;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > IMAGE_BYTES_MAX) return null as unknown as SupportImage;
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: bounded(type, 100) ?? '' });
  return Object.assign(blob, { name: bounded(name, 200) || 'image' });
}

/**
 * Starts the one support client in the main process and answers windows. Async because Electron is imported
 * lazily; `await` it in `app.whenReady()`, before creating windows.
 */
export async function installElectronMain(
  options: ElectronSupportInitOptions,
  /** Tests pass a fake `electron`; applications leave it out. */
  deps: { electron?: ElectronSupportModule } = {},
): Promise<ElectronMainSupport> {
  const { app, ipcMain, webContents } = deps.electron ?? (await electron());
  const { persistenceDir, app: appOptions, ...rest } = options;
  const debug = rest.debug ?? (() => {});
  const id = appOptions?.id ?? app.getName();
  const { store, ...kept } = filesIn(persistenceDir ?? join(app.getPath('userData'), 'inlet'), rest);
  const client = initWith(
    { ...rest, store, app: { version: appOptions?.version ?? app.getVersion(), ...(appOptions?.build ? { build: appOptions.build } : {}), ...(id ? { id } : {}) } },
    { ...kept, context: electronMainContext(debug) },
  );
  // Installed already: a second listener would send every message twice.
  if (client.onChange) return client as ElectronMainSupport;

  const windows = new Map<WebContentsLike, Window>();

  const send = ({ contents }: Pick<Window, 'contents'>, state: SupportState) => {
    try {
      if (!contents.isDestroyed?.()) contents.send(SUPPORT_STATE_CHANNEL, state);
    } catch (error) {
      debug('The support state could not be sent to a window.', error);
    }
  };
  /** To each window, what changed of what it has. A snapshot is the same object until it does. */
  const push = () => {
    for (const window of windows.values()) {
      const list = client.getSnapshot();
      if (list !== window.sent) send(window, { list: (window.sent = list) });
      for (const [at, held] of window.held) {
        const conversation = held.conversation.getSnapshot();
        if (conversation !== held.sent) send(window, { at, id: held.conversation.key, conversation: (held.sent = conversation) });
      }
    }
  };
  client.onChange = push;

  const everyHeld = () => [...windows.values()].flatMap(({ held }) => [...held.values()]);
  const release = (held: Held) => {
    held.stop?.();
    held.stop = null;
    if (!everyHeld().some((other) => other.conversation === held.conversation && other.stop)) held.conversation.release();
  };
  const see = (window: Window, visible: boolean) => {
    window.visible = visible;
    if (visible) client.foreground();
    // SU-167: in the background when no window can be seen.
    else if (![...windows.values()].some((other) => other.visible)) client.background();
  };
  /** Its page shows nothing any more. What it held is still there for the next one. */
  const hide = (window: Window) => {
    for (const stop of window.lists.values()) stop();
    window.lists.clear();
    for (const held of window.held.values()) {
      held.stop?.();
      held.stop = null;
    }
    see(window, false);
  };
  const windowOf = (contents: WebContentsLike): Window => {
    let window = windows.get(contents);
    if (!window) {
      const made: Window = (window = { contents, unwatch: () => {}, visible: true, sent: null, lists: new Map(), held: new Map() });
      windows.set(contents, made);
      const onGone = () => hide(made);
      const onDestroyed = () => {
        hide(made);
        windows.delete(contents);
        for (const held of made.held.values()) release(held);
      };
      contents.on?.('render-process-gone', onGone);
      contents.on?.('destroyed', onDestroyed);
      made.unwatch = () => {
        contents.off?.('render-process-gone', onGone);
        contents.off?.('destroyed', onDestroyed);
      };
    }
    return window;
  };
  const hold = (window: Window, at: string, conversation: SupportConversation) => {
    if (window.held.size >= HELD_MAX) {
      const [name, left] = [...window.held].find(([, held]) => !held.stop) ?? [...window.held][0]!;
      window.held.delete(name);
      left.stop?.();
      if (left.conversation !== conversation && !everyHeld().some((other) => other.conversation === left.conversation)) left.conversation.release();
    }
    window.held.set(at, { conversation, stop: null, sent: null });
  };

  const handle = (contents: WebContentsLike, message: Record<string, unknown>) => {
    const window = windowOf(contents);
    const { op, at, shown } = message;
    switch (op) {
      case 'hello':
        // A new page of this window has nothing yet.
        window.sent = null;
        return;
      case 'visible':
        return see(window, message.visible === true);
      case 'refresh': {
        const { request } = message;
        if (isName(request)) void client.refresh().then(() => send(window, { reply: request }));
        return;
      }
    }
    if (!isName(at)) return;
    if (op === 'loadImage') {
      const { request, id } = message;
      if (!isName(request) || !isName(id)) return;
      const conversation = window.held.get(at)?.conversation;
      // The client gives those of the entries of that conversation alone.
      void (async () => {
        if (!conversation) return send(window, { reply: request, reason: 'not-found' });
        try {
          const image = await conversation.loadImage(id);
          send(window, { reply: request, type: image.type, bytes: new Uint8Array(await image.arrayBuffer()) });
        } catch (error) {
          send(window, { reply: request, reason: (error as Partial<SupportError>).reason ?? 'network' });
        }
      })();
      return;
    }
    if (op === 'rate') {
      const { request, answer } = message;
      if (!isName(request)) return;
      const conversation = window.held.get(at)?.conversation;
      if (!conversation) return send(window, { reply: request, reason: 'not-found' });
      // The client refuses what is no answer, and a comment that is too long.
      const comment = bounded(message.comment, SUPPORT_LIMITS.ratingCommentMax);
      void conversation.rate({ answer: answer as 'yes' | 'no', ...(comment !== undefined && { comment }) }).then((result) => send(window, { reply: request, ...(!result.ok && { reason: result.reason }) }));
      return;
    }
    if (op === 'list') {
      window.lists.get(at)?.();
      window.lists.delete(at);
      if (shown === true && window.lists.size < HELD_MAX) window.lists.set(at, client.subscribe(() => {}));
      return;
    }
    const held = window.held.get(at);
    if (!held) {
      if (op === 'open' && typeof message.text === 'string') {
        const [subject, email, name] = [bounded(message.subject, SUPPORT_LIMITS.subjectMax), bounded(message.email, 254), bounded(message.name, 100)];
        // One past the limit too, for the client to refuse.
        const images = Array.isArray(message.images) ? message.images.slice(0, SUPPORT_LIMITS.imagesPerMessage + 1).map(imageOf) : [];
        hold(window, at, client.openConversation({ text: bounded(message.text, SUPPORT_LIMITS.textMax)!, images, ...(subject && { subject }), ...(email && { email }), ...(name && { name }) }));
      } else if (op === 'take' && isName(message.id)) {
        const { id } = message;
        const fresh = client.conversation(id);
        hold(window, at, everyHeld().find(({ conversation }) => conversation.person === fresh.person && conversation.key === id)?.conversation ?? fresh);
      }
      return;
    }
    const { conversation } = held;
    switch (op) {
      case 'show':
        if (shown !== true) {
          held.stop?.();
          held.stop = null;
        } else held.stop ??= conversation.subscribe(() => {});
        return;
      case 'send':
        if (typeof message.text === 'string') conversation.send({ text: bounded(message.text, SUPPORT_LIMITS.textMax)! });
        return;
      case 'image':
        // The window gives the ID, which it has returned already.
        if (isName(message.id) && [...new Set([...window.held.values()].map((one) => one.conversation))].reduce((sum, one) => sum + one.getSnapshot().images.length, 0) < IMAGES_MAX) client.addImage(conversation, imageOf(message.image), false, message.id);
        return;
      case 'removeImage':
        if (isName(message.id)) conversation.removeImage(message.id);
        return;
      case 'discard':
        if (isName(message.messageId)) conversation.discard(message.messageId);
        return;
      case 'read':
        return conversation.markRead();
      case 'release':
        return release(held);
    }
  };
  const onIpc = ({ sender }: { sender?: WebContentsLike }, payload: unknown) => {
    if (!sender || typeof payload !== 'object' || payload === null || Array.isArray(payload)) return;
    try {
      handle(sender, payload as Record<string, unknown>);
      // What a new page or conversation is to show first.
      push();
    } catch (error) {
      debug('A message of a window failed.', error);
    }
  };
  ipcMain.on(SUPPORT_IPC_CHANNEL, onIpc);
  // Pages that are open already, as after `uninstall`, say again what they show.
  for (const contents of webContents?.getAllWebContents() ?? []) send({ contents }, { hello: true });

  return Object.assign(client, {
    uninstall: () => {
      (ipcMain.off ?? ipcMain.removeListener)?.call(ipcMain, SUPPORT_IPC_CHANNEL, onIpc as Listener);
      client.onChange = null;
      for (const window of windows.values()) {
        window.unwatch();
        for (const stop of window.lists.values()) stop();
        for (const { stop } of window.held.values()) stop?.();
      }
      windows.clear();
    },
  });
}
