import { uuidV4 } from '@inlet/shared/text';
import type { ConversationSnapshot, OpenConversationInput, RatingInput, SupportErrorReason, SupportImage, SupportResult, SupportSnapshot } from './types.js';

/**
 * `inlet-sdk/support/electron-renderer` (Customer Support SU-169, Crash Reports CR-111), browser-safe (CR-109).
 *
 * This file must never import the support client: a renderer holds no key, no token and no secret, and makes no request.
 * `installElectronMain` in the main process has the one client. A window tells it what the person wrote and
 * what is shown, over `inlet:support`, and shows the snapshots it is sent back on `inlet:support:state`.
 *
 * The documented path is a preload script that exposes `window.inletSupport`, with context isolation on, as for
 * the other modules.
 */

export const SUPPORT_IPC_CHANNEL = 'inlet:support';
export const SUPPORT_STATE_CHANNEL = 'inlet:support:state';

/** An image as it crosses: Electron's IPC takes no `Blob`. `bytes` is null when it could not be read, and main refuses it. */
export type RendererImage = { name: string; type: string; bytes: Uint8Array | null };

/** What travels to main, which checks every field and reads no other. `at`: the name this page gave a conversation, or itself. */
export type RendererSupportMessage =
  | { op: 'hello' }
  | { op: 'visible'; visible: boolean }
  | { op: 'refresh'; request: string }
  /** The list is subscribed to, or not any more. */
  | { op: 'list'; at: string; shown: boolean }
  | { op: 'open'; at: string; text: string; images: RendererImage[]; subject?: string; email?: string; name?: string }
  | { op: 'take'; at: string; id: string }
  | { op: 'show'; at: string; shown: boolean }
  | { op: 'send'; at: string; text: string }
  | { op: 'image'; at: string; id: string; image: RendererImage }
  | { op: 'removeImage'; at: string; id: string }
  | { op: 'loadImage'; at: string; id: string; request: string }
  | { op: 'discard'; at: string; messageId: string }
  | { op: 'read'; at: string }
  | { op: 'rate'; at: string; answer: 'yes' | 'no'; comment?: string; request: string }
  | { op: 'release'; at: string };

/** The answer to a `request`: nothing for a `refresh`, for a `loadImage` its bytes, or why there are none, and for a `rate` why it did not arrive, or nothing. */
export type SupportReply = { reply: string; type?: string; bytes?: Uint8Array; reason?: SupportErrorReason };
/** What main sends: the whole of what changed. `id`: what the conversation is taken by. `hello`: it has just been installed. */
export type SupportState = { list: SupportSnapshot } | { at: string; id: string; conversation: ConversationSnapshot } | SupportReply | { hello: true };

export type ElectronSupportRendererOptions = {
  /** How to reach main. Defaults to `window.inletSupport.send` of the preload script. */
  send?: (channel: string, message: RendererSupportMessage) => void;
  /** How to hear main. Defaults to `window.inletSupport.on`. */
  on?: (channel: string, listener: (payload: unknown) => void) => void;
  debug?: (message: string, detail?: unknown) => void;
};

type PageLike = { document?: { visibilityState: string }; addEventListener?(type: string, listener: () => void): void };
type Post = (message: RendererSupportMessage) => boolean;
/** Resolves with what main answered. Null when there is no main, or it was installed anew meanwhile. */
type Ask = (message: (request: string) => RendererSupportMessage) => Promise<SupportReply | null>;

const NOTHING_LISTED: SupportSnapshot = { conversations: [], unread: 0, canWrite: true, status: 'idle' };
const NOTHING_SHOWN: ConversationSnapshot = { conversation: null, entries: [], images: [], canRate: false, rating: null, status: 'idle' };

/** A snapshot main sends, and those who listen to it. */
class Watched<T> {
  readonly #listeners = new Set<() => void>();
  readonly #watch: (shown: boolean) => void;
  #value: T;

  constructor(value: T, watch: (shown: boolean) => void) {
    this.#value = value;
    this.#watch = watch;
  }
  get = (): T => this.#value;
  get isShown(): boolean {
    return this.#listeners.size > 0;
  }
  set(value: T): void {
    this.#value = value;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // SU-168: a listener's failure is the application's, and stops nobody else's.
      }
    }
  }
  subscribe = (listener: () => void): (() => void) => {
    // Its own function: the same listener may subscribe twice.
    const own = () => listener();
    this.#listeners.add(own);
    if (this.#listeners.size === 1) this.#watch(true);
    return () => {
      if (this.#listeners.delete(own) && this.#listeners.size === 0) this.#watch(false);
    };
  };
  clear(): void {
    this.#listeners.clear();
  }
}

/** A conversation as a window has it: the functions of `SupportConversation`, carried out by main. */
export class ElectronSupportConversation {
  /** @internal */
  readonly at = uuidV4();
  /** @internal */
  readonly state: Watched<ConversationSnapshot>;
  /** @internal What main has it under, once it has said so. */
  id: string | undefined;
  readonly #post: Post;
  readonly #ask: Ask;
  /** While an image is read, what comes after it waits, so that main hears everything in order. */
  #line: Promise<void> | null = null;

  /** @internal `openConversation` and `conversation` make them. */
  constructor(post: Post, ask: Ask) {
    this.#post = post;
    this.#ask = ask;
    this.state = new Watched(NOTHING_SHOWN, (shown) => this.say({ op: 'show', at: this.at, shown }));
  }

  getSnapshot(): ConversationSnapshot {
    return this.state.get();
  }

  subscribe(listener: () => void): () => void {
    return this.state.subscribe(listener);
  }

  send(input: { text: string }): void {
    this.say({ op: 'send', at: this.at, text: String(input?.text ?? '') });
  }

  /** Uploads it now, for the next message. Returns the ID it has in the snapshot. */
  addImage(image: SupportImage): string {
    const id = uuidV4();
    this.say(crossing([image]).then(([read]) => ({ op: 'image', at: this.at, id, image: read! })));
    return id;
  }

  /** SU-081: an image of an entry shown here, which main asks for. Held nowhere: keep what you show. Rejects with a `SupportError`. */
  async loadImage(attachmentId: string): Promise<Blob> {
    const answer = await this.#ask((request) => ({ op: 'loadImage', at: this.at, id: attachmentId, request }));
    if (answer?.bytes) return new Blob([answer.bytes as Uint8Array<ArrayBuffer>], { type: answer.type ?? '' });
    const reason: SupportErrorReason = answer?.reason ?? 'network';
    throw Object.assign(new Error(reason), { reason });
  }

  removeImage(id: string): void {
    this.say({ op: 'removeImage', at: this.at, id });
  }

  /** Takes a failed message away. */
  discard(messageId: string): void {
    this.say({ op: 'discard', at: this.at, messageId });
  }

  markRead(): void {
    this.say({ op: 'read', at: this.at });
  }

  /** SU-125: whether the solution helped, while the snapshot says `canRate`. Main knows which it is about. It never rejects. */
  async rate(input: RatingInput): Promise<SupportResult> {
    const { answer, comment } = input ?? {};
    const said = await this.#ask((request) => ({ op: 'rate', at: this.at, answer, ...(comment !== undefined && { comment }), request }));
    return said && !said.reason ? { ok: true } : { ok: false, reason: said?.reason ?? 'network' };
  }

  /** No longer shown. Its images that were not sent are taken back, unless another window shows it. */
  release(): void {
    this.state.clear();
    this.say({ op: 'release', at: this.at });
  }

  /** @internal */
  say(message: RendererSupportMessage | Promise<RendererSupportMessage>): void {
    if (!this.#line && !(message instanceof Promise)) {
      this.#post(message);
      return;
    }
    const line = (this.#line ?? Promise.resolve()).then(async () => {
      this.#post(await message);
      if (this.#line === line) this.#line = null;
    });
    this.#line = line;
  }
}

/** What a window has of main's client (SU-169). Signing in and out, attributes and `forget` are main's. */
export class ElectronSupportRenderer {
  readonly #post: Post;
  readonly #at = uuidV4();
  readonly #list: Watched<SupportSnapshot>;
  // ponytail: those released stay here for the life of the page, a few hundred bytes each.
  readonly #conversations = new Map<string, ElectronSupportConversation>();
  readonly #requests = new Map<string, (answer: SupportReply | null) => void>();
  readonly #introduce: () => void;

  constructor(options: ElectronSupportRendererOptions = {}, deps: { page?: PageLike } = {}) {
    const debug = options.debug ?? (() => {});
    const bridge = (globalThis as { inletSupport?: Pick<ElectronSupportRendererOptions, 'send' | 'on'> }).inletSupport;
    const send = options.send ?? bridge?.send;
    const on = options.on ?? bridge?.on;
    if (!send || !on) debug('inlet-sdk/support/electron-renderer: no bridge to the main process. Expose window.inletSupport from the preload script, or pass `send` and `on`.');
    this.#post = (message) => {
      try {
        send?.(SUPPORT_IPC_CHANNEL, message);
        return send !== undefined;
      } catch (error) {
        debug('inlet-sdk/support/electron-renderer: the message to main failed.', error);
        return false;
      }
    };
    this.#list = new Watched(NOTHING_LISTED, (shown) => this.#post({ op: 'list', at: this.#at, shown }));
    on?.(SUPPORT_STATE_CHANNEL, (payload) => this.#receive(payload as SupportState | null));
    this.#post({ op: 'hello' });

    const page = deps.page ?? (globalThis as unknown as PageLike);
    /** `here`: whether this page is loaded. A reload leaves main with what the page before showed, until it says otherwise. */
    const say = (here: boolean) => {
      if (this.#list.isShown) this.#post({ op: 'list', at: this.#at, shown: here });
      for (const { at, state } of this.#conversations.values()) if (state.isShown) this.#post({ op: 'show', at, shown: here });
    };
    const look = () => this.#post({ op: 'visible', visible: page.document?.visibilityState !== 'hidden' });
    look();
    this.#introduce = () => {
      this.#post({ op: 'hello' });
      look();
      for (const { at, id } of this.#conversations.values()) if (id) this.#post({ op: 'take', at, id });
      say(true);
      // Whoever waits for an answer of the one before.
      for (const [request, resolve] of this.#requests) {
        this.#requests.delete(request);
        resolve(null);
      }
    };
    for (const type of ['visibilitychange', 'online']) page.addEventListener?.(type, look);
    page.addEventListener?.('pagehide', () => {
      say(false);
      this.#post({ op: 'visible', visible: false });
    });
    page.addEventListener?.('pageshow', () => {
      say(true);
      look();
    });
  }

  #receive(payload: SupportState | null): void {
    if (typeof payload !== 'object' || payload === null) return;
    if ('list' in payload) this.#list.set(payload.list);
    else if ('conversation' in payload) {
      const it = this.#conversations.get(payload.at);
      if (it) {
        it.id = payload.id;
        it.state.set(payload.conversation);
      }
    } else if ('hello' in payload) this.#introduce();
    else {
      this.#requests.get(payload.reply)?.(payload);
      this.#requests.delete(payload.reply);
    }
  }

  openConversation(input: OpenConversationInput): ElectronSupportConversation {
    const { at, it } = this.#new();
    const { text, subject, email, name, images } = input ?? {};
    const message = (read: RendererImage[]): RendererSupportMessage => ({ op: 'open', at, text: String(text ?? ''), images: read, ...(subject && { subject }), ...(email && { email }), ...(name && { name }) });
    const added = Array.isArray(images) ? images : [];
    it.say(added.length > 0 ? crossing(added).then(message) : message([]));
    return it;
  }

  /** One that the snapshot lists. Keep the object. */
  conversation(id: string): ElectronSupportConversation {
    const { at, it } = this.#new();
    it.id = String(id);
    it.say({ op: 'take', at, id: it.id });
    return it;
  }

  #new(): { at: string; it: ElectronSupportConversation } {
    const it = new ElectronSupportConversation(this.#post, this.#ask);
    this.#conversations.set(it.at, it);
    return { at: it.at, it };
  }

  getSnapshot(): SupportSnapshot {
    return this.#list.get();
  }

  subscribe(listener: () => void): () => void {
    return this.#list.subscribe(listener);
  }

  /** Main asks now. Resolves when it was answered, or could not be. */
  async refresh(): Promise<void> {
    await this.#ask((request) => ({ op: 'refresh', request }));
  }

  readonly #ask: Ask = (message) => {
    const request = uuidV4();
    return new Promise((resolve) => {
      this.#requests.set(request, resolve);
      if (this.#post(message(request))) return;
      this.#requests.delete(request);
      resolve(null);
    });
  };
}

export function createElectronRenderer(options: ElectronSupportRendererOptions = {}, /** Tests pass a page of their own. */ deps: { page?: PageLike } = {}): ElectronSupportRenderer {
  return new ElectronSupportRenderer(options, deps);
}

function crossing(images: SupportImage[]): Promise<RendererImage[]> {
  return Promise.all(
    images.map(async (image): Promise<RendererImage> => {
      const { name, type } = Object(image) as { name?: unknown; type?: unknown };
      let bytes: Uint8Array | null = null;
      try {
        // A copy: the application may write over its buffer.
        bytes = image instanceof Uint8Array ? image.slice() : new Uint8Array(await (image as Blob).arrayBuffer());
      } catch {
        // Main refuses it, and says so.
      }
      return { name: typeof name === 'string' ? name : '', type: typeof type === 'string' ? type : '', bytes };
    }),
  );
}
