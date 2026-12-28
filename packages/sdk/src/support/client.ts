import type { ConfigAttributeValue } from '@inlet/shared/config-core';
import { CLIENT_LIMITS, subjectFrom, type ClientConversation, type ClientEntry, type ClientList, type ClientRead, type Polls } from '@inlet/shared/support-core';
import { sha256Hex, truncateText, uuidV4 } from '@inlet/shared/text';
import { normalizeLocale, type EventContext } from '../context.js';
import { capabilities, defaultFetch, settleWithin, timeoutSignal } from '../health.js';
import { sharedIdentity, type Identity } from '../identity.js';
import { MemoryIdentityStorage, watchUserId, type IdentityStorage } from '../identity-keys.js';
import { MemoryStore } from '../store.js';
import { notifyAll, SupportConversation, unchanged, type Person } from './conversation.js';
import { isOpened, Outbox, OUTBOX_MAX, storageKeys, unref, type Item, type ItemImage, type Tab } from './outbox.js';
import type { ConversationSnapshot, OpenConversationInput, OutgoingMessage, PendingEntry, RatingInput, SupportErrorReason, SupportImage, SupportInitOptions, SupportResult, SupportSnapshot } from './types.js';

export const SDK_NAME = 'inlet-sdk';
export const SDK_VERSION = '0.6.0';

/** The key on `globalThis` holding the application's support client (CR-110). */
export const CLIENT_SLOT = Symbol.for('inlet-sdk.support.current');

const HEALTH_RETRY_MS = 10 * 60_000;
const BACKOFF_BASE_MS = 10_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** FD-012: between two messages. */
const PACE_MS = 100;
/** How long "nobody is signed in" from `getUserToken` is believed. */
const NOBODY_MS = 60_000;
/** A page of entries is 500, and a conversation holds a bounded number: a server that always says `more` is broken. */
const PAGES_MAX = 100;
/** Section 9.1, as Remote Config 9.2 bounds them. Written out rather than imported, for the size of the browser entry; a test keeps them equal. */
export const ATTRIBUTES = { key: /^[A-Za-z][A-Za-z0-9_]{0,39}$/, max: 20, valueMax: 256 };
/** What the server takes for an address (EM-011). Written out: its own reader needs `URL.canParse`, which React Native has not. */
export const ADDRESS = /^(?=.{1,254}$)[\w.!#$%&'*+/=?^`{|}~-]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?\.)+(?!\d+$)[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?$/u;
const USER_ID_MAX = 128;
/** Messages that were refused, and conversations that are not there, kept to be shown as such. */
const FAILED_MAX = 50;
const LIST = 'list';
const CLOSED = 'closed';
/** What goes on the wire besides `messageId` and `attachmentIds` (section 9.1). The server refuses any other field. */
const FIELDS = ['text', 'subject', 'email', 'name', 'context', 'attributes', 'userId', 'sessionId', 'installationId'] as const;

/**
 * What a runtime supplies. The bare entry supplies nothing but the store of its options.
 *
 * `exclusive` and `ask` are for the tabs of an origin (Task 18): each tab has its own client over one storage.
 */
export type SupportAdapter = {
  /** Synchronous storage for the device's secret. Absent: memory. It is read again each time. */
  storage?: IdentityStorage;
  /** Resolves once `storage` can be read. */
  storageReady?: Promise<void>;
  /** For a `storage` that may not be readable for a while: resolves when it is known whether there is a secret, when nothing waits for it any more, or when somebody else is there. */
  known?: () => Promise<void> | undefined;
  /** Who is there now, null for a sign-out, also one said again: also before the client has begun, for a secret that is not known yet. */
  said?: (owner: string | null) => void;
  context?: EventContext;
  /** Whether the application starts in the foreground. Default true. */
  foreground?: boolean;
  /** For a store that several clients share, tabs or processes. */
  tab?: Tab;
  /** Wires the runtime's events to `foreground` and `background`, before anything is read; returns what undoes it. */
  lifecycle?: (client: SupportClient) => () => void;
  /** Fills a buffer with random bytes, for runtimes without `crypto.getRandomValues`. */
  random?: (bytes: Uint8Array) => void;
  /** Runs `work`, which makes a device participant, while no other tab does. It must run it, once, also when it can lock nothing. */
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
  /**
   * Runs `go`, one request that reads, or answers with what another tab got for the same `key`: it names the
   * person, the device, the path and the cursor, so that an equal key means an equal answer. One that was asked for at
   * `since` or before is too old. What it answers with is a person's words: it must be in memory only.
   */
  ask?: (key: string, since: number, go: () => Promise<unknown>) => Promise<unknown>;
  /** The person left, or the client closed: nothing that `ask` was told may be held any more. */
  left?: () => void;
};

/** The secret of the device participant, and the hash of the user ID it is bound to, or null for none (SU-165). */
export type Device = { secret: string; owner: string | null };
type Held = { conversation: ClientConversation | null; entries: ClientEntry[]; cursor?: string; loaded: boolean; missing?: boolean; readTo?: number; /** The last it took: section 9.1, "when they change". */ attributes?: string };
type Written = { conversation: ClientConversation; entry: ClientEntry; participantSecret?: unknown; continues?: string | null };

/** Also what `loadImage` rejects with (`SupportError`). `wait`: tried again, after that many milliseconds or the backoff when it is null. Undefined: final. */
class Failure extends Error {
  constructor(
    readonly reason: SupportErrorReason,
    readonly detail: unknown,
    readonly wait?: number | null,
    readonly code?: string,
    /** Reported already. */
    readonly quiet = false,
  ) {
    super(reason);
  }
}
/** `conversations`, `messages`, `uploads`; or a conversation, by its ID, as long as it is not known whether it is closed. */
type Route = string;
/** Tokens that serve nothing were given twice: none is asked for until something happens. */
const REFUSED = { value: null, until: 0 };
/** The person changed while something was on its way: it is nobody's any more. */
const LEFT = new Error('left');

const hashOf = (value: string) => sha256Hex(new TextEncoder().encode(`inlet-support:${value}`));
/** Whose something is, as it is stored: never the ID itself. */
export const ownerOf = (userId: string | null) => (userId === null ? null : hashOf(`user ${userId}`));
const jitter = (ms: number) => ms * (0.9 + Math.random() * 0.2);
const backoff = (failures: number) => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1)) * (0.5 + Math.random() / 2);
const seconds = (value: unknown, fallback: number) => (typeof value === 'number' && value >= 1 ? value : fallback);

type Deployment = Pick<SupportInitOptions, 'baseUrl' | 'databaseId'>;

const isConversation = (value: unknown): value is ClientConversation => typeof (value as ClientConversation | null)?.id === 'string' && typeof (value as ClientConversation).state === 'string';
const isEntry = (value: unknown): value is ClientEntry => typeof (value as ClientEntry | null)?.id === 'string' && typeof (value as ClientEntry).position === 'number';
/** An answer that is not one, as from a network that answers for the server: asked again. */
const malformed = () => new Failure('network', 'The answer is not one of Inlet.', null);

/** The user ID and the end of a token (FD-036), read and not verified: only to compare the ID with the one that is set. */
export function readToken(token: unknown): { userId: string; expiresAt: number } | null {
  try {
    const base64 = /^iut_([\w-]+)\./.exec(token as string)![1]!.replace(/-/g, '+').replace(/_/g, '/');
    const utf8 = Array.from(atob(base64), (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
    const claims = JSON.parse(decodeURIComponent(utf8)) as unknown[];
    return typeof claims[1] === 'string' && typeof claims[4] === 'number' ? { userId: claims[1], expiresAt: claims[4] * 1000 } : null;
  } catch {
    return null;
  }
}

const keysOf = ({ baseUrl, databaseId }: Deployment) => storageKeys(hashOf(`${String(baseUrl).replace(/\/$/, '')} ${databaseId}`).slice(0, 16));
/** Where the device's secret is, for a store that is read into memory first. */
export const participantKey = (options: Deployment): string => keysOf(options).participant;
/** Where what waits is. */
export const queueKey = (options: SupportInitOptions): string => keysOf(options).queue;

/** FD-011, SU-161: a secret key in an application is a leak; the rest are misconfigurations. */
function check(options: SupportInitOptions): void {
  const need = (what: string, given: unknown, prefix = '') => {
    if (typeof given !== 'string' || !given.trim() || !given.startsWith(prefix)) throw new Error(`inlet-sdk/support: init needs ${what}.`);
  };
  need('a publishable client key (ipk_…), never a secret one', options?.publishableKey, 'ipk_');
  need('the app version', options.app?.version);
  need('a support database ID (sup_…)', options.databaseId, 'sup_');
  need('baseUrl', options.baseUrl);
}

/**
 * The support client (Customer Support SU-160 to SU-168): what an application uses to let its person
 * write to a team and read the answers.
 *
 * **One person at a time.** `person` is who is there now, and `turn` counts how often that changed. Whatever
 * waits for something remembers the turn it began in, and is worth nothing in another: its answer is
 * dropped, its token too, and it touches no secret. A message carries whose it is, and is looked for by that.
 *
 * After `init` nothing is thrown into the application: a failure is a reason of `onError`.
 */
export class SupportClient {
  /** @internal Changes with every change of a snapshot. */
  version = 0;
  /** @internal The Electron main process, told of every change, whether or not somebody subscribes. */
  onChange: (() => void) | null = null;
  /** @internal Conversations that became another, in order, for those who show them. */
  readonly moves: [from: string, to: string][] = [];
  readonly #options: SupportInitOptions;
  readonly #adapter: SupportAdapter;
  #person: Person = { owner: null };
  #turn = 0;
  readonly #identity: Identity;
  readonly #outbox: Outbox;
  readonly #storage: IdentityStorage;
  readonly #keys: ReturnType<typeof storageKeys>;
  /** What the storage would not take, a deletion too, for as long as the page or process lives. */
  #unstored: Device | null | undefined;
  #toldFull = false;
  readonly #base: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  readonly #boot: Promise<void>;
  #booted = false;
  /** Who came and left before the storage was read, to be told to what is found there. */
  readonly #early: (string | null)[] = [];
  #forgetAtBoot = false;
  #closed = false;
  readonly #cleanups: (() => void)[] = [];
  readonly #listeners = new Set<() => void>();
  readonly #shown = new Set<SupportConversation>();
  #snapshot: SupportSnapshot | null = null;
  #snapshotVersion = -1;

  // --- Of the person who is there, and dropped with them (`reset`)
  #conversations: ClientConversation[] = [];
  #listCursor: string | undefined;
  #loaded = false;
  #held = new Map<string, Held>();
  #canWrite = true;
  #status: SupportSnapshot['status'] = 'idle';
  #attributes: Record<string, ConfigAttributeValue> = {};
  /** `value` null: nobody is signed in. */
  #token: { value: string | null; until: number } | null = null;
  #askingToken: Promise<string | null> | null = null;
  #composing: { image: ItemImage; by: SupportConversation }[] = [];
  #leftOut: { id: string; key: string }[] = [];
  /** The bytes of images not uploaded yet, or that may have to be again. */
  readonly #files = new Map<string, { file: unknown }>();
  /** When this client last changed something by itself: a read that left before says nothing of it. Never twice the same. */
  #wroteAt = 0;
  /** The last answer to a rating: the next leaves after it, or an earlier press could win. */
  #rated: Promise<unknown> = Promise.resolve();

  // --- Reading (SU-167)
  /** Somebody wrote, subscribed or asked. */
  #active = false;
  #foregrounded: boolean;
  #polls: Polls = { shownSeconds: CLIENT_LIMITS.pollShownSeconds, foregroundSeconds: CLIENT_LIMITS.pollForegroundSeconds };
  readonly #asks = new Map<string, Promise<void>>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** What another tab asks for: this one's turn comes half an interval later, so that the other goes on, and this one when it stops. */
  readonly #yields = new Set<string>();
  /** When each was last asked for, answered or subscribed to. */
  readonly #readAt = new Map<string, number>();
  #readFailures = 0;
  #readAfter = 0;
  /** The server refuses to be read: until something happens. */
  #stopped = false;

  // --- Sending
  #sending: Promise<void> | null = null;
  #wake = false;
  #sendFailures = 0;
  #sendAfter = 0;
  /** Until when a 429 pauses each route (FD-012), which nothing shortens. */
  readonly #pauses = new Map<Route, number>();
  #sendTimer: ReturnType<typeof setTimeout> | null = null;

  #capable: boolean | null = null;
  /** The last answer about the deployment was not one of Inlet, which lists something always. */
  #strange = false;
  #healthAfter = 0;

  constructor(options: SupportInitOptions, adapter: SupportAdapter = {}) {
    check(options);
    this.#options = options;
    this.#adapter = adapter;
    this.#base = options.baseUrl.replace(/\/$/, '');
    this.#fetchImpl = options.fetch ?? defaultFetch;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#foregrounded = adapter.foreground !== false;
    this.#keys = keysOf(options);
    this.#storage = adapter.storage ?? new MemoryIdentityStorage();
    this.#outbox = new Outbox(options.store ?? new MemoryStore(), this.#keys.queue, adapter.tab, {
      owner: () => this.#person.owner,
      unstored: (why) => this.#unstorable(why),
      changed: (dropped) => {
        for (const item of dropped) this.#forgetFiles(item);
        this.#changed();
        this.#kick();
      },
      opened: (key, conversation) => {
        // SU-167: nobody here shows it. Whoever comes to is led there.
        if (![...this.#shown].some((by) => by.key === key) && !this.#outbox.items.some((item) => item.conversation === key)) return void this.moves.push([key, conversation]);
        this.#move(key, conversation);
        this.#active = true;
        this.#changed();
        this.resume();
      },
    });
    this.#mergeAttributes(options.attributes);

    this.#identity = sharedIdentity();
    this.#identity.useRandom(adapter.random);
    if (options.userId !== undefined) this.#identity.userId = bounded(options.userId);
    this.#person = { owner: this.#ownerNow() };
    // Nobody yet is not a sign-out: the application may say who it is in a moment.
    if (this.#person.owner !== null) this.#early.push(this.#person.owner);
    this.#cleanups.push(watchUserId(this.#identity, () => this.#personChanged()));
    this.#cleanups.push(this.#identity.onForget((installationId) => this.#forgetInstallation(installationId)));
    this.#boot = this.#start();
  }

  async #start(): Promise<void> {
    try {
      const cleanup = this.#adapter.lifecycle?.(this);
      if (cleanup) this.#cleanups.push(cleanup);
    } catch (error) {
      this.#debug('No lifecycle.', error);
    }
    try {
      await this.#adapter.storageReady;
    } catch (error) {
      this.#debug('Storage unreadable.', error);
    }
    // What nobody signed in had written is of the first who did since.
    await this.#outbox.load(() => this.#early.find((owner) => owner !== null) ?? null, Date.now());
    if (this.#forgetAtBoot) this.#saveDevice(null);
    // Where the adapter was told of each, it did: gone through twice, a null before the first who signed in would be their sign-out.
    else if (!this.#adapter.said) for (const owner of this.#early) this.#follow(owner);
    this.#booted = true;
    if (this.#closed) return;
    this.#active ||= this.#next() !== undefined;
    this.#changed();
    this.resume();
  }

  // --- Public surface (SU-162) -------------------------------------------------------------

  openConversation(input: OpenConversationInput): SupportConversation {
    const conversation = new SupportConversation(this, this.#newId(), this.#person);
    const images = Array.isArray(input?.images) ? input.images : [];
    for (const image of images) this.addImage(conversation, image, true);
    this.#write(conversation, { text: input?.text, subject: input?.subject, email: input?.email, name: input?.name } as OutgoingMessage, true);
    return conversation;
  }

  /** One that the snapshot lists. Keep the object: its snapshot is the same until something changes. */
  conversation(id: string): SupportConversation {
    return new SupportConversation(this, String(id), this.#person);
  }

  getSnapshot(): SupportSnapshot {
    if (this.#snapshot && this.#snapshotVersion === this.version) return this.#snapshot;
    this.#snapshotVersion = this.version;
    const conversations = [...this.#waiting(), ...this.#conversations];
    return (this.#snapshot = unchanged(this.#snapshot, {
      conversations,
      unread: conversations.reduce((sum, { unread }) => sum + (unread || 0), 0),
      canWrite: this.#canWrite,
      status: this.#status,
    }));
  }

  subscribe(listener: () => void): () => void {
    const own = () => listener();
    this.#listeners.add(own);
    this.#active = true;
    if (!this.#loaded) this.#showing(LIST);
    else if (!this.#timers.has(LIST)) this.#schedule(LIST);
    return () => this.#listeners.delete(own);
  }

  /** Asks now, for the list and what is shown. Resolves when it is answered, or could not be. */
  async refresh(): Promise<void> {
    this.#active = true;
    await this.#boot;
    this.#sendNow();
    await Promise.all([LIST, ...this.#shownKeys()].map((key) => this.#ask(key)));
  }

  /** The shared user ID of every module (FD-016). Call it with null at a sign-out: the next person must not read this one's conversations. */
  setUserId(id: string | null): void {
    const value = bounded(id);
    const changes = value !== this.#identity.userId;
    this.#identity.userId = value;
    // Said again of nobody, as at a launch after the session ended: what is bound goes all the same.
    if (!changes && value === null) this.#recorded(null);
  }

  /** Merged into those held, null removing one. They go back to those of `init` when the person leaves. */
  setAttributes(attributes: Record<string, ConfigAttributeValue | null>): void {
    this.#mergeAttributes(attributes);
  }

  /** SU-165: deletes the secret of this device and every message that waits on it. */
  async forget(): Promise<void> {
    this.#forgetAtBoot = !this.#booted;
    this.#wipe();
    await this.#boot;
    await this.#outbox.saved;
    if (this.#outbox.isClearing) this.#debug('Not forgotten yet: storage unavailable.');
  }

  /** Sends what waits, and resolves when it is sent, when something stops it, or after `timeoutMs`. */
  async flush(timeoutMs?: number): Promise<void> {
    const work = (async () => {
      await this.#boot;
      this.#sendNow();
      await this.#sending;
      await this.#outbox.saved;
    })();
    await (timeoutMs === undefined ? work : settleWithin(work, timeoutMs));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    // It hears of no change of person any more, so it shows and holds nobody's.
    this.#person = { owner: CLOSED };
    this.#reset();
    this.#outbox.close();
    this.version += 1;
    if (this.#sendTimer) clearTimeout(this.#sendTimer);
    for (const cleanup of this.#cleanups.splice(0)) cleanup();
    this.#listeners.clear();
    this.#shown.clear();
    const holder = globalThis as unknown as Record<symbol, unknown>;
    if (holder[CLIENT_SLOT] === this) holder[CLIENT_SLOT] = null;
  }

  // --- Adapter hooks -----------------------------------------------------------------------

  /** Another tab was answered on this path, as `ask` names it: takes that now. */
  heard(path: string): void {
    // The list has no turn of its own while there is nothing to expect in it.
    for (const key of new Set([LIST, ...this.#timers.keys()])) if (path === pathOf(key) && this.#active && this.#foregrounded) void this.#ask(key, true);
  }

  /** Shown to the person again, or online again: asks and sends at once. */
  foreground(): void {
    this.#foregrounded = true;
    this.resume();
    this.#takeOver();
  }

  /** Another tab changed what waits. */
  stored(): void {
    void this.#outbox.look();
  }

  /** What a tab that is gone left, or one where this person is not any more. */
  #takeOver(): void {
    if (!this.#booted || !this.#adapter.tab) return;
    void this.#outbox.load(() => this.#person.owner, Date.now()).then((any) => {
      if (!any || this.#closed) return;
      this.#active = true;
      this.#changed();
      this.#sendNow();
    });
  }

  /** Asks for nothing until `foreground`. What was written still leaves. */
  background(): void {
    this.#foregrounded = false;
    this.#clearTimers();
  }

  // --- For SupportConversation ---------------------------------------------------------------

  #isHere(by: SupportConversation): boolean {
    return by.person.owner === this.#person.owner;
  }

  #notHere(): void {
    this.#report(new Failure('not-found', 'That conversation is of somebody who is not signed in now.'));
  }

  /** @internal */
  view(by: SupportConversation): ConversationSnapshot {
    if (!this.#isHere(by)) return { conversation: null, entries: [], images: [], canRate: false, rating: null, status: this.#status };
    const { key } = by;
    const held = this.#held.get(key);
    const conversation = this.#known(key) ?? null;
    const { canRate = false, answer, comment = null } = conversation?.rating ?? {};
    const entries = held?.entries ?? [];
    const sent = new Set(entries.map((entry) => entry.messageId));
    const shown: ConversationSnapshot['entries'] = entries.map((entry) => ({ ...entry, status: 'sent' }));
    let at = 0;
    let put = 0;
    for (const item of this.#mine()) {
      // Or a read found it already, while its own answer was lost.
      if (item.conversation !== key || sent.has(item.messageId)) continue;
      // One that failed stands where it was written, and never before one written earlier. The others come last.
      const after = item.after === '' ? 0 : entries.findIndex(({ id }) => id === item.after) + 1 || Infinity;
      // `after` counts entries, and `shown` has those put in before as well.
      at = Math.max(at, this.#failureOf(item) ? after + put : Infinity);
      shown.splice(at, 0, this.#pending(item));
      at += 1;
      put += 1;
    }
    return {
      conversation,
      entries: shown,
      images: [
        ...this.#composing.filter((one) => one.by === by).map(({ image }) => ({ id: image.id, state: this.#stateOf(image) })),
        ...this.#leftOut.filter((one) => one.key === key).map(({ id }) => ({ id, state: 'failed' as const })),
      ],
      canRate,
      rating: answer ? { answer, comment } : null,
      status: this.#statusOf(by, key, held),
    };
  }

  #known(key: string): ClientConversation | undefined {
    return this.#held.get(key)?.conversation ?? this.#conversations.find(({ id }) => id === key);
  }

  #statusOf(by: SupportConversation, key: string, held: Held | undefined): SupportSnapshot['status'] {
    if (held?.missing) return 'unavailable';
    if (this.#status === 'waiting-for-token' || this.#status === 'unavailable' || !isOpened(key)) return this.#status;
    if (held?.loaded) return 'ready';
    return by.isShown ? 'loading' : 'idle';
  }

  /** @internal Subscribed to, or not any more. */
  show(by: SupportConversation): void {
    if (this.#closed) return;
    if (!by.isShown) {
      this.#shown.delete(by);
      if (this.#isHere(by)) this.#schedule(by.key);
      return;
    }
    if (this.#shown.has(by)) return;
    this.#shown.add(by);
    this.#active = true;
    this.#showing(by.key);
  }

  /** Subscribed to: asked for at once, unless it just was. A component may subscribe again each time it is drawn. */
  #showing(key: string): void {
    if (Date.now() - (this.#readAt.get(key) ?? 0) < this.#interval(key)) return this.#schedule(key);
    if (this.#readAt.size > 500) this.#readAt.clear();
    this.#readAt.set(key, Date.now());
    this.resume();
  }

  /** @internal */
  send(by: SupportConversation, text: string): void {
    if (!this.#isHere(by)) return this.#notHere();
    this.#write(by, { text });
  }

  /** @internal `opening`: it waits for the message it was given with. */
  addImage(by: SupportConversation, source: SupportImage, opening = false, id = this.#newId()): string {
    const image: ItemImage = { id, name: 'image' };
    if (!this.#isHere(by)) {
      this.#notHere();
      return image.id;
    }
    try {
      const named = source as { name?: unknown; uri?: unknown };
      if (typeof named.name === 'string' && named.name) image.name = named.name;
      // A copy: the application may write over its buffer. React Native reads the file of a `uri` by itself.
      const file = source instanceof Uint8Array ? new Blob([source as Uint8Array<ArrayBuffer>]) : source;
      if (typeof named.uri !== 'string' && !(file instanceof Blob)) throw new Error('Not an image.');
      this.#files.set(image.id, { file });
    } catch (error) {
      image.left = true;
      this.#report(new Failure('refused', error));
    }
    this.#composing.push({ image, by });
    if (!opening) {
      this.#changed();
      this.#sendNow();
    }
    return image.id;
  }

  /** @internal */
  removeImage(by: SupportConversation, id: string): void {
    const found = this.#composing.find((one) => one.image.id === id && one.by === by);
    this.#composing = this.#composing.filter((one) => one !== found);
    this.#leftOut = this.#leftOut.filter((one) => one.id !== id);
    this.#files.delete(id);
    // Best effort: one that no message takes is deleted within the hour.
    if (found?.image.attachmentId) void this.#call(this.#turn, 'DELETE', `/uploads/${encodeURIComponent(found.image.attachmentId)}`).catch(() => {});
    this.#changed();
  }

  /** @internal SU-081: asked for each time, as whoever is there now, and held nowhere. */
  async loadImage(by: SupportConversation, id: string): Promise<Blob> {
    const turn = this.#turn;
    try {
      if (!this.#isHere(by) || !this.#held.get(by.key)?.entries.some(({ attachments }) => attachments?.some((one) => one.id === id))) throw LEFT;
      const image = (await this.#call(turn, 'GET', `/attachments/${encodeURIComponent(id)}`, undefined, true)) as Blob;
      this.#still(turn);
      return image;
    } catch (error) {
      throw error === LEFT ? new Failure('not-found', 'That image is not of this conversation, or its person is not there any more.') : error;
    }
  }

  /** @internal */
  discard(by: SupportConversation, messageId: string): void {
    const item = this.#isHere(by) && this.#mine().find((one) => one.messageId === messageId && this.#failureOf(one));
    if (!item) return;
    this.#forgetFiles(item);
    this.#outbox.remove(item);
    this.#changed();
  }

  #forgetFiles({ images }: Item): void {
    for (const { id } of images) this.#files.delete(id);
  }

  /** @internal */
  markRead(by: SupportConversation): void {
    const { key } = by;
    const held = this.#isHere(by) ? this.#held.get(key) : undefined;
    const last = held?.entries.at(-1)?.position;
    if (!held?.conversation?.unread || last === undefined) return;
    held.readTo = last;
    this.#wrote();
    this.#put({ ...held.conversation, unread: 0 });
    this.#changed();
    // After one that is under way, which may have passed the point where it says so.
    void (this.#asks.get(key) ?? Promise.resolve()).then(() => this.#ask(key));
  }

  /** @internal SU-125. About the solution that was shown when it was pressed: the server takes it for no other. */
  rate(by: SupportConversation, input: RatingInput): Promise<SupportResult> {
    const turn = this.#turn;
    const { key } = by;
    const shown = this.#isHere(by) ? this.#known(key)?.rating : undefined;
    const go = async (): Promise<SupportResult> => {
      try {
        if (!this.#isHere(by)) throw LEFT;
        const { answer, comment } = input ?? {};
        if (!shown?.canRate || (answer !== 'yes' && answer !== 'no') || String(comment ?? '').length > CLIENT_LIMITS.ratingCommentMax) throw new Failure('refused', 'Nothing is asked, or that is no answer.');
        this.#still(turn);
        const answered = (await this.#call(turn, 'POST', `${pathOf(key)}/rating`, () => JSON.stringify({ solution: shown.solution, answer, comment }))) as { conversation?: unknown } | null;
        this.#still(turn);
        if (!isConversation(answered?.conversation)) throw malformed();
        this.#wrote();
        if (answered.conversation.id !== key) {
          this.#move(key, answered.conversation.id);
          this.#gone(key);
        }
        this.#put(answered.conversation);
        this.#changed();
        // One that was solved was not asked for any more.
        this.#schedule(LIST);
        return { ok: true };
      } catch (error) {
        const failure = error instanceof Failure ? error : new Failure('not-found', 'That conversation is of somebody who is not signed in now.');
        // Another solution came, or it is too late: what is asked now is shown.
        if (turn === this.#turn && failure.code) void this.#ask(key);
        this.#report(failure);
        return { ok: false, reason: failure.reason };
      }
    };
    const answer = this.#rated.then(go);
    this.#rated = answer;
    return answer;
  }

  // --- Who is there (SU-164, SU-165) -------------------------------------------------------------

  #ownerNow(): string | null {
    return ownerOf(this.#identity.userId);
  }

  /** In the tick of the change, whichever module made it. */
  #personChanged(): void {
    const owner = this.#ownerNow();
    // Signing in: the same person goes on, with what they wrote (SU-033). Anything else is somebody else.
    if (this.#person.owner === null && owner !== null) {
      for (const item of this.#outbox.items) item.owner ??= owner;
      this.#person.owner = owner;
    } else {
      this.#person = { owner };
      this.#attributes = {};
      this.#mergeAttributes(this.#options.attributes);
    }
    this.#outbox.save(owner);
    this.#recorded(owner);
    // One that waits to be opened is shown too, and what they wrote is to be read once it is there.
    this.#active = this.#listeners.size > 0 || [...this.#shown].some((by) => this.#isHere(by)) || this.#next() !== undefined;
    this.#reset();
    this.#changed();
    this.resume();
    this.#takeOver();
  }

  #recorded(owner: string | null): void {
    if (this.#booted) this.#follow(owner);
    else this.#early.push(owner);
    this.#adapter.said?.(owner);
  }

  /** SU-165: the first who signs in binds the secret, and a sign-out deletes a bound one. Only once the storage can be read. */
  #follow(owner: string | null): void {
    const device = this.#storedDevice();
    if (owner === null) {
      if (device?.owner) this.#saveDevice(null);
      else if (this.#inStore()?.owner) {
        this.#saveDevice(null);
        this.#saveDevice(device);
      }
    } else if (device && device.owner === null) this.#saveDevice({ ...device, owner });
  }

  /** What is held of the person before, whoever comes next. */
  #reset(): void {
    this.#turn += 1;
    this.#adapter.left?.();
    this.#wrote();
    this.#conversations = [];
    this.#listCursor = undefined;
    this.#loaded = false;
    this.#held = new Map();
    this.#canWrite = true;
    this.#status = 'idle';
    this.#token = null;
    this.#askingToken = null;
    this.#leftOut = [];
    this.#composing = this.#composing.filter(({ by }) => this.#isHere(by));
    // What the server refused is remembered for whoever sees it, and nobody does any more.
    this.#outbox.items = this.#outbox.items.filter((item) => item.reason === undefined || item.owner === this.#person.owner);
    const kept = new Set([...this.#composing.map(({ image }) => image.id), ...this.#mine().flatMap((item) => item.images.map(({ id }) => id))]);
    for (const id of [...this.#files.keys()]) if (!kept.has(id)) this.#files.delete(id);
    this.#clearTimers();
    this.#asks.clear();
    this.#readAt.clear();
    this.#readFailures = this.#sendFailures = this.#readAfter = this.#sendAfter = 0;
    this.#pauses.clear();
    this.#stopped = false;
  }

  #wipe(): void {
    this.#person = { owner: this.#person.owner };
    this.#composing = [];
    this.#outbox.clear();
    this.#saveDevice(null);
    this.#reset();
    // Shown or not: until they write or ask again.
    this.#active = false;
    this.#changed();
  }

  /** The secret, when it is of who is there now. */
  #device(): Device | null {
    const device = this.#storedDevice();
    if (device && device.owner === null && this.#person.owner !== null) {
      // Another tab wrote it before anybody signed in there.
      this.#follow(this.#person.owner);
      return this.#storedDevice();
    }
    return device?.owner === this.#person.owner ? device : null;
  }

  /** Which device writes, for `Item.device`. */
  #tag(): string {
    const device = this.#booted ? this.#device() : null;
    return device ? hashOf(device.secret) : '';
  }

  #storedDevice(): Device | null {
    return this.#unstored === undefined ? this.#inStore() : this.#unstored;
  }

  #inStore(): Device | null {
    try {
      const device = JSON.parse(this.#storage.read(this.#keys.participant) || 'null') as Device | null;
      return typeof device?.secret === 'string' && (device.owner === null || typeof device.owner === 'string') ? device : null;
    } catch {
      return null;
    }
  }

  /** ponytail: one secret, so on a device without tokens the next who signs in and writes takes the place of who did not sign out. One per person if that is ever missed. */
  #saveDevice(device: Device | null): void {
    const value = device && JSON.stringify(device);
    this.#unstored = undefined;
    try {
      const { participant } = this.#keys;
      // One that cannot be read throws here, and stays where it is. One that is forgotten goes all the same.
      if (value !== null) this.#storage.read(participant);
      const other = value && this.#inStore();
      // It is of somebody who is signed in in another tab, and nobody is here, or they have another already.
      if (other && other.owner !== null && other.secret !== device!.secret && (device!.owner ?? other.owner) === other.owner) {
        this.#unstored = device;
        return this.#debug('Another secret stays where it is: this one is in memory.');
      }
      this.#storage.write(participant, value);
      if ((this.#storage.read(participant) || null) === value) return;
    } catch {
      // Below.
    }
    this.#unstored = device;
    this.#unstorable();
  }

  /** Said once: from then on it is in memory. */
  #unstorable(why = 'Storage unavailable or full.'): void {
    if (!this.#toldFull) this.#debug(why);
    this.#toldFull = true;
  }

  /** SU-168, SU-033: a secret that ended, unless another took its place. */
  #dropDevice(secret: string): void {
    if (this.#storedDevice()?.secret !== secret) return;
    // One in memory beside that of somebody else, which stays.
    if (this.#unstored && this.#inStore()?.owner && this.#inStore()!.secret !== secret) this.#unstored = undefined;
    else this.#saveDevice(null);
  }

  /** The secret is gone: its conversations cannot be read. What waits for one opens another (`deliver`, SU-168). */
  #startOver(): void {
    this.#conversations = [];
    this.#listCursor = undefined;
    this.#loaded = false;
    this.#status = 'idle';
    this.#held = new Map();
    this.#wrote();
    this.#changed();
  }

  /** Who asks, for one request: a token, or null when nobody is signed in. Throws while there should be one and is not. */
  #tokenOf(turn: number): Promise<string | null> {
    const { getUserToken } = this.#options;
    const user = this.#identity.userId;
    if (!getUserToken || user === null) return Promise.resolve(null);
    if (this.#token === REFUSED) return Promise.reject(new Failure('token-unavailable', null, null, undefined, true));
    if (this.#token && Date.now() < this.#token.until) return Promise.resolve(this.#token.value);
    if (this.#askingToken) return this.#askingToken;
    const asking = (async () => {
      for (let attempt = 0; ; attempt += 1) {
        let value: string | null | undefined;
        try {
          value = await inTime(getUserToken(), this.#timeoutMs);
        } catch (error) {
          throw new Failure('token-unavailable', error, null);
        }
        this.#still(turn);
        if (value === null || value === undefined) {
          this.#token = { value: null, until: Date.now() + NOBODY_MS };
          return null;
        }
        const claims = readToken(value);
        if (claims?.userId === user) {
          // A minute before its end. One that ends sooner by this clock is a clock that is wrong: used until it is refused.
          const until = claims.expiresAt - 60_000;
          this.#token = { value, until: until > Date.now() ? until : Infinity };
          return value;
        }
        const failure = new Failure('token-unavailable', 'The token is not one of the user ID that is set.', null);
        if (attempt === 1) {
          this.#token = REFUSED;
          throw failure;
        }
        this.#report(failure);
      }
    })();
    this.#askingToken = asking;
    const done = () => {
      if (this.#askingToken === asking) this.#askingToken = null;
    };
    asking.then(done, done);
    return asking;
  }

  // --- One request ---------------------------------------------------------------------------------

  /** FD-009: the shared probe. A deployment without `support` is asked again after ten minutes. */
  async #healthy(): Promise<void> {
    if (this.#capable) return;
    const again = this.#capable === false;
    if (again && Date.now() < this.#healthAfter) throw new Failure('capability-missing', null, this.#healthAfter - Date.now(), undefined, true);
    const listed = await capabilities(this.#base, this.#fetchImpl, this.#timeoutMs, again || this.#strange);
    this.#strange = listed?.length === 0;
    if (!listed?.length) throw new Failure('network', { health: 'unreachable' }, null);
    const known = this.#capable === false && Date.now() < this.#healthAfter;
    this.#capable = listed.includes('support');
    if (this.#capable) return;
    if (!known) this.#healthAfter = Date.now() + HEALTH_RETRY_MS;
    throw new Failure('capability-missing', { capabilities: listed }, this.#healthAfter - Date.now(), undefined, known);
  }

  /** Asked again after each wait: also where a function that asked it has just returned, since somebody else may come in between. */
  #still(turn: number): void {
    if (turn !== this.#turn) throw LEFT;
  }

  /** What stands for the person: checked, and of this turn. */
  async #authorize(turn: number): Promise<{ token: string | null; device: Device | null }> {
    await this.#healthy();
    this.#still(turn);
    const token = await this.#tokenOf(turn);
    if (!token) await this.#adapter.known?.();
    this.#still(turn);
    return { token, device: this.#device() };
  }

  /**
   * One request as the person of `turn`, and the answer's body, a `Blob` when it is to be an `image`. A refusal of the proof is dealt with here:
   * a secret that ended is dropped, a token is asked for once more.
   */
  async #call(turn: number, method: string, path: string, body?: () => FormData | string, image?: boolean): Promise<unknown> {
    for (let again = false; ; again = true) {
      const { token, device } = await this.#authorize(turn);
      this.#still(turn);
      try {
        // Nothing between here and the request may wait, or it could leave as somebody else's.
        const answer = await this.#exchange(method, path, body?.(), token, device, image);
        // SU-033: both together were a claim. The conversations are the user's now.
        if (token && device) this.#dropDevice(device.secret);
        if (turn === this.#turn && this.#status === 'waiting-for-token') this.#setStatus(this.#loaded ? 'ready' : 'loading');
        return answer;
      } catch (error) {
        this.#still(turn);
        const { code, detail } = error as Failure;
        if (code === 'participant_invalid' && device) {
          this.#dropDevice(device.secret);
          if (token) continue;
          this.#startOver();
          throw new Failure('refused', detail, 0);
        }
        if (code === 'user_token_invalid' && token) {
          if (this.#token?.value === token) this.#token = again ? REFUSED : null;
          if (!again) continue;
          throw new Failure('token-unavailable', detail, null);
        }
        if (code === 'user_token_required') {
          // That nobody is signed in is not believed for a minute more. SU-034: somebody may still sign in.
          this.#token = null;
          throw new Failure('token-unavailable', detail, this.#options.getUserToken && null);
        }
        throw error;
      }
    }
  }

  /**
   * The body of the answer, or a `Failure`. Inlet refuses with a code of its own. A refusal without one is of a proxy,
   * as while the server is being replaced, and says nothing of the message: it is no answer, and asked again. But a 413.
   */
  async #exchange(method: string, path: string, body: FormData | string | undefined, token: string | null, device: Device | null, image?: boolean): Promise<unknown> {
    const timeout = timeoutSignal(this.#timeoutMs * (image || typeof body === 'object' ? 6 : 1));
    let response: Response;
    let parsed: { error?: { code?: unknown; details?: unknown } } | null = null;
    try {
      response = await this.#fetchImpl(`${this.#base}/v1/support-databases/${encodeURIComponent(this.#options.databaseId)}/client${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.#options.publishableKey}`,
          ...(typeof body === 'string' && { 'content-type': 'application/json' }),
          ...(token && { 'inlet-user-token': token }),
          ...(device && { 'inlet-participant': device.secret }),
        },
        ...(body && { body }),
        ...(timeout.signal && { signal: timeout.signal }),
      });
      if (image && response.ok && /^image\//.test(response.headers.get('content-type')!)) return await response.blob();
      try {
        parsed = await response.json();
      } catch (error) {
        if (timeout.signal?.aborted) throw error;
      }
      if (response.ok && !image && (parsed || response.status === 204)) return parsed;
    } catch (error) {
      throw new Failure(timeout.signal?.aborted ? 'timeout' : 'network', error, null);
    } finally {
      timeout.clear();
    }
    const { status } = response;
    const given = parsed?.error?.code;
    const code = typeof given === 'string' ? given : undefined;
    const failure = (reason: SupportErrorReason, wait?: number | null) => new Failure(reason, { status, code, details: parsed?.error?.details }, wait, code);
    if (status === 429) {
      const after = Number(response.headers.get('retry-after'));
      // Up to 10% more, so that they do not all return at once.
      throw failure('rate-limited', (after > 0 ? after * 1000 : 60_000) * (1 + Math.random() * 0.1));
    }
    // A 413 is final, whoever says it: the same image would be too large each time, and hold back all that waits behind it.
    if (status < 400 || status >= 500 || (!code && status !== 413)) throw failure('network', null);
    throw failure(code === 'support_blocked' ? 'blocked' : status === 404 ? 'not-found' : 'refused');
  }

  /** `go` with a proof, or alone in making the device that will be one: two at once would each get a secret, and one would be lost. */
  async #proven<T>(turn: number, go: () => Promise<T>): Promise<T> {
    const { token, device } = await this.#authorize(turn);
    return token || device || !this.#adapter.exclusive ? go() : this.#adapter.exclusive(go);
  }

  /** SU-031: the secret of the device that was just made. Never for somebody who came since. */
  #keepSecret(turn: number, answer: unknown): void {
    const secret = (answer as { participantSecret?: unknown } | null)?.participantSecret;
    if (turn === this.#turn && typeof secret === 'string') this.#saveDevice({ secret, owner: this.#person.owner });
  }

  // --- Writing (SU-163) --------------------------------------------------------------------------------

  #mine(): Item[] {
    return this.#outbox.items.filter((item) => item.owner === this.#person.owner);
  }

  /** The next to leave. What waits for its route holds back the rest of its conversation, and nobody else's. */
  #next(): Item | undefined {
    const waiting = new Set<string>();
    return this.#mine().find((item) => {
      if (this.#failureOf(item) || waiting.has(item.conversation)) return false;
      if (!this.#outbox.isOthers(item) && !this.#isPaused(this.#routeOf(item))) return true;
      waiting.add(item.conversation);
      return false;
    });
  }

  /** Where it goes first. A message to a conversation that is closed counts as an opening (SU-013). None: an image being added. */
  #routeOf(item?: Item): Route {
    if (!item || item.images.some((image) => this.#stateOf(image) === 'uploading')) return 'uploads';
    const { conversation } = item;
    const known = this.#known(conversation);
    return !isOpened(conversation) || known?.writable === false ? 'conversations' : known ? 'messages' : conversation;
  }
  #isPaused(route: Route): boolean {
    return (this.#pauses.get(route) ?? 0) > Date.now();
  }

  /** Images are in memory only: after a restart, or once their person left, those not uploaded are gone. */
  #isLost = (image: ItemImage): boolean => !image.left && !image.attachmentId && !this.#files.has(image.id);
  #failureOf(item: Item): PendingEntry['reason'] {
    return item.reason ?? (item.images.some(this.#isLost) ? 'images-lost' : undefined);
  }
  #stateOf(image: ItemImage): 'uploading' | 'uploaded' | 'failed' {
    if (image.left || this.#isLost(image)) return 'failed';
    return image.attachmentId ? 'uploaded' : 'uploading';
  }

  #pending(item: Item): PendingEntry {
    const reason = this.#failureOf(item);
    return { messageId: item.messageId, text: item.body.text, status: reason ? 'failed' : 'sending', ...(reason ? { reason } : {}), images: item.images.map((image) => ({ name: image.name, state: this.#stateOf(image) })) };
  }

  /** Conversations the server does not know yet, so that they can be shown after a restart. */
  #waiting(): ClientConversation[] {
    const waiting = new Map<string, ClientConversation>();
    for (const { conversation: id, body, at } of this.#mine()) {
      if (isOpened(id) || waiting.has(id)) continue;
      waiting.set(id, { id, number: 0, subject: body.subject || subjectFrom(body.text), state: 'open', writable: true, createdAt: new Date(at).toISOString(), unread: 0, continues: null, lastEntry: null, rating: null });
    }
    return [...waiting.values()].reverse();
  }

  /** `opening`: from `openConversation`, with images of its own. */
  #write(by: SupportConversation, said: OutgoingMessage, opening = false): void {
    const { key } = by;
    const held = this.#held.get(key);
    const item: Item = { messageId: this.#newId(), owner: this.#person.owner, conversation: key, body: { text: String(said.text ?? '') }, images: [], at: Math.max(Date.now(), (this.#outbox.items.at(-1)?.at ?? 0) + 1), after: held?.entries.at(-1)?.id ?? (isOpened(key) ? undefined : '') };
    const taken = this.#composing.filter((one) => one.by === by);
    let refusal: Failure | undefined;
    try {
      if (this.#closed) throw new Error('The client is closed.');
      const { app, locale } = this.#options;
      const asked = (locale && normalizeLocale(locale)) || this.#adapter.context?.locale;
      const short = (value: string | undefined) => (value ? truncateText(String(value).trim(), 64) : undefined);
      const message: OutgoingMessage = {
        ...said,
        text: item.body.text,
        context: {
          ...(this.#adapter.context ?? { platform: 'other' }),
          ...(asked ? { locale: asked } : {}),
          app: { version: short(app.version)!, build: short(app.build), id: short(app.id) },
          sdk: { name: SDK_NAME, version: SDK_VERSION },
        },
        ...(JSON.stringify(this.#attributes) !== (held?.attributes ?? '{}') && { attributes: this.#attributes }),
        ...this.#identityFields(),
      };
      const { beforeSend } = this.#options;
      // Copies: what is queued is what is sent each time, whatever the application does with its objects.
      const copy = (value: OutgoingMessage) => JSON.parse(JSON.stringify(value)) as OutgoingMessage;
      const returned = beforeSend ? beforeSend(copy(message)) : message;
      if (returned === null) {
        for (const { image } of taken) this.#files.delete(image.id);
        this.#composing = this.#composing.filter((one) => !taken.includes(one));
        this.#changed();
        return;
      }
      // One that is asynchronous returns no message, and must not fail by itself later.
      void Promise.resolve(returned).catch(() => {});
      const body = copy(returned);
      const checked = Object.fromEntries(FIELDS.filter((field) => body[field] !== undefined && body[field] !== null).map((field) => [field, body[field]])) as OutgoingMessage;
      const { text } = checked;
      // What the server would refuse is said now, also to somebody who is offline.
      if (typeof text !== 'string' || !text.trim() || text.length > CLIENT_LIMITS.textMax) throw new Error('The text is empty or too long.');
      if (taken.filter(({ image }) => opening || !image.left).length > CLIENT_LIMITS.imagesPerMessage) throw new Error('Too many images.');
      if (this.#mine().filter((other) => this.#failureOf(other) === undefined).length >= OUTBOX_MAX) throw new Error('Too many messages wait to be sent.');
      // SU-035: typed by the person, and it may be half of one. The server would refuse the whole message for it.
      if (checked.email !== undefined && !ADDRESS.test((checked.email = String(checked.email).trim()))) {
        delete checked.email;
        this.#debug('Address left out: it cannot be one.');
      }
      item.body = checked;
    } catch (error) {
      item.reason = 'refused';
      refusal = new Failure('refused', error);
    }
    // One added by hand was shown as failed before they sent. One given with an opening was not: that message fails.
    item.images = taken.map(({ image }) => image).filter((image) => opening || !image.left);
    if (item.reason === undefined && item.images.some((image) => image.left)) item.reason = 'refused';
    this.#composing = this.#composing.filter((one) => !taken.includes(one));
    this.#leftOut = this.#leftOut.filter((one) => one.key !== key);
    if (item.reason === undefined && !this.#token?.value) item.device = this.#tag();
    if (item.reason !== undefined) this.#final(item);
    this.#outbox.add(item);
    // It waits for one that another tab has, which may be gone since.
    if (this.#outbox.items.some((other) => this.#outbox.isOthers(other))) this.#takeOver();
    this.#active = true;
    this.#changed();
    this.#sendNow();
    if (refusal) this.#report(refusal);
  }

  /** SU-166, FD-016: the rule of the crash and feedback modules. */
  #identityFields(): Pick<OutgoingMessage, 'userId' | 'sessionId' | 'installationId'> {
    if (this.#options.identity === false) return {};
    const identity = this.#identity;
    return {
      sessionId: identity.sessionId(Date.now()),
      ...(identity.userId ? { userId: identity.userId } : {}),
      ...(identity.analyticsEnabled && identity.installationId ? { installationId: identity.installationId } : {}),
    };
  }

  async #forgetInstallation(installationId: string | null): Promise<void> {
    await this.#boot;
    for (const { body } of this.#outbox.items) if (installationId === null || body.installationId === installationId) delete body.installationId;
    this.#outbox.save();
    await this.#outbox.saved;
  }

  /** Something happened: no wait but the server's own stands in the way. */
  #sendNow(): void {
    this.#stopped = false;
    if (this.#token === REFUSED) this.#token = null;
    this.#sendAfter = 0;
    this.#kick();
  }

  #kick(): void {
    if (!this.#booted || this.#closed) return;
    this.#wake = true;
    this.#sending ??= this.#drain().finally(() => {
      this.#sending = null;
      // Asked for between its last look and now.
      if (this.#wake) this.#kick();
    });
  }

  async #drain(): Promise<void> {
    for (let first = true; ; first = false) {
      this.#wake = false;
      // Another tab may have forgotten it, or taken it over.
      await this.#outbox.look();
      if (!first) await new Promise<void>((resolve) => unref(setTimeout(resolve, PACE_MS)));
      const turn = this.#turn;
      const item = this.#next();
      // One thing at a time: an image being added uploads between two messages.
      const image = item || this.#isPaused('uploads') ? undefined : this.#composing.find((one) => this.#stateOf(one.image) === 'uploading')?.image;
      if (this.#closed) return;
      const now = Date.now();
      // What waits for the network, or for a route.
      const until = this.#sendAfter > now ? this.#sendAfter : !item && !image ? Math.min(...[...this.#pauses.values()].filter((at) => at > now)) : 0;
      if (until) {
        if (this.#sendTimer) clearTimeout(this.#sendTimer);
        if (until < Infinity) this.#sendTimer = unref(setTimeout(() => this.#kick(), Math.min(until - now, 2 ** 31 - 1)));
        return;
      }
      try {
        if (item) await this.#deliver(turn, item);
        else await this.#upload(turn, image!);
        if (turn === this.#turn) this.#sendFailures = 0;
      } catch (error) {
        if (turn !== this.#turn) continue;
        const failure = error instanceof Failure ? error : new Failure('network', error, null);
        if (failure.reason === 'rate-limited') this.#pauses.set(this.#routeOf(item), Date.now() + Math.ceil(failure.wait!));
        else if (failure.wait !== 0) this.#sendAfter = Date.now() + Math.ceil(failure.wait ?? backoff((this.#sendFailures += 1)));
        // Last: whoever hears of it may sign out, and nothing of this is the next person's.
        this.#failed(failure);
        this.#report(failure);
      }
    }
  }

  /** One attempt at a message. Returns when it was answered, whatever the answer; throws when it is to be tried again. */
  async #deliver(turn: number, item: Item): Promise<void> {
    /** The device it left with. */
    let by = '';
    try {
      for (const image of item.images) if (this.#stateOf(image) === 'uploading') await this.#upload(turn, image);
      if (item.reason !== undefined) return;
      const { token, device } = await this.#authorize(turn);
      by = this.#tag();
      // Whoever it was written as cannot prove it any more: their secret went when they left.
      if (!token && !device && isOpened(item.conversation)) this.#move(item.conversation, this.#newId());

      const opening = !isOpened(item.conversation);
      const { subject, email, name, ...rest } = item.body;
      const ids = item.images.flatMap((image) => (image.left ? [] : [image.attachmentId!]));
      const body = JSON.stringify({ messageId: item.messageId, ...rest, ...(opening ? { subject, email, name } : {}), ...(ids.length > 0 ? { attachmentIds: ids } : {}) });
      const answer = await this.#proven(turn, async () => {
        // It may have waited for another tab to make the device.
        await this.#outbox.look();
        if (!this.#outbox.holds(item)) return null;
        const answered = (await this.#call(turn, 'POST', opening ? pathOf(LIST) : `${pathOf(item.conversation)}/messages`, () => body)) as Written | null;
        if (!isConversation(answered?.conversation) || !isEntry(answered.entry)) throw malformed();
        this.#keepSecret(turn, answered);
        return answered;
      });
      if (answer) this.#delivered(turn, item, answer);
    } catch (error) {
      if (turn !== this.#turn || !(error instanceof Failure) || error.wait !== undefined) throw error;
      if (error.code === 'attachment_not_found') {
        // The hour is over, or the device that had uploaded them is gone.
        for (const image of item.images) delete image.attachmentId;
        if (item.again) this.#refuse(item, error);
        item.again = true;
        this.#outbox.save();
      } else if (error.code === 'conversation_not_found' && !isOpened(item.conversation)) {
        // What it had opened was erased since. Sent as a new one, it would bring that back (SU-142).
        this.#report(error);
        this.#outbox.remove(item);
      } else if (error.code === 'conversation_not_found' && item.device !== undefined && (item.device === '' || item.device !== by)) {
        // It was of another device: one that is there now, as when two are claimed one after the other, or that is no more (SU-168).
        if (!item.device || item.device !== this.#tag()) this.#move(item.conversation, this.#newId());
      } else {
        this.#refuse(item, error);
      }
      this.#changed();
    }
  }

  /** It will not be sent: its images are not needed, and the latest that failed are enough. */
  #final(item: Item): void {
    this.#forgetFiles(item);
    const failed = this.#outbox.items.filter(({ reason }) => reason !== undefined);
    if (failed.length > FAILED_MAX) this.#outbox.items = this.#outbox.items.filter((other) => other !== failed[0]);
  }

  #refuse(item: Item, failure: Failure): void {
    item.reason = failure.reason;
    this.#final(item);
    if (failure.reason === 'blocked') this.#canWrite = false;
    this.#outbox.save();
    this.#report(failure);
  }

  #delivered(turn: number, item: Item, { conversation, entry, continues, participantSecret }: Written): void {
    if (turn !== this.#turn) {
      // Stored, and not to be sent again. But with the secret that was dropped it could not be read: sent again, it is given another.
      if (participantSecret) return;
      this.#outbox.remove(item);
      this.#move(item.conversation, conversation.id);
      // Signed in meanwhile, or back again: it is theirs, and what they read since did not have it.
      if (item.owner === this.#person.owner) {
        this.#active = true;
        this.#wrote();
        this.#changed();
        this.resume();
        void this.#ask(LIST);
      }
      return;
    }
    this.#wrote();
    if (conversation.id !== item.conversation) {
      const from = item.conversation;
      this.#move(from, conversation.id);
      // Merged since. One that is continued stays, and can be read.
      if (!continues) this.#gone(from);
    }
    // What was written while it was being opened is of this device too.
    for (const other of this.#mine()) if (other.conversation === conversation.id && other.device === '') other.device = this.#tag();
    const held = this.#heldOf(conversation.id);
    held.entries = joined(held.entries, [entry]);
    if (item.body.attributes) held.attributes = JSON.stringify(item.body.attributes);
    // What was written after it stands after it, should it fail.
    const items = this.#outbox.items;
    for (const other of items.slice(items.indexOf(item))) if (other.conversation === conversation.id) other.after = entry.id;
    // The first of a conversation is all there is to it.
    held.loaded ||= entry.position === 1;
    this.#put(conversation, true);

    this.#outbox.remove(item);

    const kept = new Set((entry.attachments ?? []).map(({ id }) => id));
    const missing = item.images.filter((image) => image.left || !kept.has(image.attachmentId!));
    for (const image of item.images) this.#files.delete(image.id);
    if (missing.length > 0) {
      // SU-041: a conversation that is held keeps no image, and the server says nothing else of it.
      this.#leftOut.push(...missing.map(({ id }) => ({ id, key: conversation.id })));
      this.#report(new Failure('rate-limited', { conversationId: conversation.id, messageId: item.messageId, images: missing.map((image) => image.name) }));
    }
    this.#changed();
    if (this.#loaded) this.#schedule(LIST);
    else void this.#ask(LIST);
    for (const key of this.#shownKeys()) if (!this.#timers.has(key)) this.#schedule(key);
  }

  async #upload(turn: number, image: ItemImage): Promise<void> {
    /** The message that holds it now: it may have been sent while the image was on its way. None: it is being added. */
    const holder = () => this.#outbox.items.find((item) => item.images.includes(image));
    const { file } = this.#files.get(image.id)!;
    try {
      const answer = await this.#proven(turn, async () => {
        const answered = (await this.#call(turn, 'POST', '/uploads', () => {
          const form = new FormData();
          if (file instanceof Blob) form.append('file', file, image.name);
          else form.append('file', file as Blob);
          return form;
        })) as { attachment?: { id?: unknown } } | null;
        if (typeof answered?.attachment?.id !== 'string') throw malformed();
        this.#keepSecret(turn, answered);
        return answered.attachment.id;
      });
      if (turn !== this.#turn) return;
      image.attachmentId = answer;
    } catch (error) {
      if (turn !== this.#turn || !(error instanceof Failure)) throw error;
      const limited = error.reason === 'rate-limited';
      // A person with a token has their own limit alone, and it ends. Without one the text can still be sent (SU-041), and
      // `delivered` says that the image could not. Not an image, or too large: a message does not leave without what it was to show.
      if (limited ? this.#token?.value : error.wait !== undefined) throw error;
      image.left = true;
      const item = holder();
      if (item && !limited) this.#refuse(item, error);
      else if (!item) this.#report(error);
    }
    if (holder()) this.#outbox.save();
    this.#changed();
  }

  // --- Reading (SU-040, SU-167) -------------------------------------------------------------------------

  #shownKeys(): string[] {
    return [...new Set([...this.#shown].filter((by) => this.#isHere(by)).map((by) => by.key))].filter(isOpened);
  }

  /** Whether this is to be asked for by itself. */
  #wants(key: string): boolean {
    if (this.#closed || !this.#booted || !this.#active || !this.#foregrounded || this.#stopped || !this.#canAsk()) return false;
    if (key === LIST) return !this.#loaded || this.#conversations.some(({ state }) => state !== 'solved');
    return !this.#held.get(key)?.missing && this.#shownKeys().includes(key);
  }

  /** Whether there may be something to read. The key alone reads nothing. */
  #canAsk(): boolean {
    return this.#device() !== null || (this.#options.getUserToken !== undefined && this.#identity.userId !== null);
  }

  /** @internal Something happened: sends and asks at once for what is wanted. */
  resume(): void {
    if (!this.#booted || this.#closed) return;
    this.#sendNow();
    for (const key of [LIST, ...this.#shownKeys()]) if (this.#wants(key)) void this.#ask(key);
  }

  #clearTimers(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  #interval(key: string): number {
    return this.#polls[key === LIST ? 'foregroundSeconds' : 'shownSeconds'] * 1000;
  }

  #schedule(key: string): void {
    clearTimeout(this.#timers.get(key));
    this.#timers.delete(key);
    if (!this.#wants(key)) return;
    const wait = this.#readFailures > 0 ? Math.max(this.#interval(''), backoff(this.#readFailures)) : jitter(this.#interval(key) * (this.#yields.has(key) ? 1.5 : 1));
    // From when it was asked for, so that whoever subscribes again does not put it off.
    const since = Date.now() - (this.#readAt.get(key) ?? Date.now());
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      void this.#ask(key, true);
    }, Math.min(Math.max(wait - since, this.#readAfter - Date.now(), 0), 2 ** 31 - 1));
    this.#timers.set(key, unref(timer));
  }

  /** Asks for the list or a conversation, joining a request under way. `turned`: its turn came, and another tab's answer will do. Never rejects. */
  #ask(key: string, turned = false): Promise<void> {
    const running = this.#asks.get(key);
    if (running) return running;
    const asked = this.#read(key, turned).finally(() => {
      if (this.#asks.get(key) !== asked) return;
      this.#asks.delete(key);
      // The next wait counts from the answer, or from when none came.
      this.#readAt.set(key, Date.now());
      this.#schedule(key);
    });
    this.#asks.set(key, asked);
    return asked;
  }

  async #read(key: string, turned: boolean): Promise<void> {
    await this.#boot;
    const turn = this.#turn;
    if (this.#closed || this.#stopped || !this.#canAsk() || Date.now() < this.#readAfter) return;
    this.#readAt.set(key, Date.now());
    try {
      // Not each time a minute has passed and there is still nobody.
      if (this.#status === 'idle' && this.#token?.value !== null) this.#setStatus('loading');
      const { token, device } = await this.#authorize(turn);
      if (!token && !device) return this.#setStatus('idle');
      await this.#sayRead(turn);
      if (key === LIST) await this.#readList(turn, turned);
      else await this.#readConversation(turn, key, turned);
      if (turn === this.#turn) this.#readFailures = 0;
    } catch (error) {
      if (turn !== this.#turn) return;
      const failure = error instanceof Failure ? error : new Failure('network', error, null);
      if (key !== LIST && failure.code === 'conversation_not_found') {
        this.#gone(key);
        this.#heldOf(key).missing = true;
        // Whoever asks for IDs of their own invention must not fill the memory.
        const missing = [...this.#held].filter(([, held]) => held.missing);
        if (missing.length > FAILED_MAX) this.#held.delete(missing[0]![0]);
        this.#changed();
      } else {
        this.#readFailures += 1;
        this.#stopped = failure.wait === undefined;
        if (failure.wait) this.#readAfter = Date.now() + Math.ceil(failure.wait);
        if (failure.wait === 0) this.resume();
        // Last, as in `drain`: whoever hears of it may sign out.
        if (failure.wait === undefined) this.#setStatus('unavailable');
        else this.#failed(failure);
      }
      this.#report(failure);
    }
  }

  /** One read, again while this client changed something meanwhile: what it left with is older. Another tab's must be younger than the shortest interval that `jitter` makes. */
  async #get<T>(turn: number, key: string, turned: boolean): Promise<T> {
    for (;;) {
      const writes = this.#wroteAt;
      const at = pathOf(key) + query(key === LIST ? this.#listCursor : this.#held.get(key)?.cursor);
      this.#yields.add(key);
      const go = () => {
        this.#yields.delete(key);
        return this.#call(turn, 'GET', at);
      };
      const answer = await (this.#adapter.ask ? this.#adapter.ask(`${this.#person.owner} ${this.#tag()} ${at}`, turned ? Math.max(writes, Date.now() - 0.9 * this.#interval(key)) : Infinity, go) : go());
      this.#still(turn);
      if (typeof answer !== 'object' || answer === null) throw malformed();
      const { polls } = answer as { polls?: Partial<Polls> };
      this.#polls = { shownSeconds: seconds(polls?.shownSeconds, CLIENT_LIMITS.pollShownSeconds), foregroundSeconds: seconds(polls?.foregroundSeconds, CLIENT_LIMITS.pollForegroundSeconds) };
      if (writes === this.#wroteAt) return answer as T;
    }
  }

  async #readList(turn: number, turned: boolean): Promise<void> {
    const answer = await this.#get<ClientList & { notModified?: true }>(turn, LIST, turned);
    this.#still(turn);
    if (answer.notModified && this.#loaded) return this.#setStatus('ready');
    if (!answer.notModified) {
      if (!Array.isArray(answer.conversations) || !answer.conversations.every(isConversation) || typeof answer.cursor !== 'string') throw malformed();
      this.#listCursor = answer.cursor;
      this.#canWrite = answer.canWrite !== false;
      this.#conversations = answer.conversations;
      for (const conversation of answer.conversations) {
        const held = this.#held.get(conversation.id);
        if (held) held.conversation = conversation;
      }
    }
    this.#loaded = true;
    this.#status = 'ready';
    this.#changed();
  }

  async #readConversation(turn: number, asked: string, turned: boolean): Promise<void> {
    let key = asked;
    for (let page = 0; page < PAGES_MAX; page += 1) {
      const answer = await this.#get<ClientRead & { notModified?: true }>(turn, key, turned);
      this.#still(turn);
      if (answer.notModified) return;
      const { conversation, entries, cursor } = answer;
      if (!isConversation(conversation) || !Array.isArray(entries) || !entries.every(isEntry) || typeof cursor !== 'string') throw malformed();
      if (conversation.id !== key) {
        this.#move(key, conversation.id);
        this.#gone(key);
        key = conversation.id;
      }
      const held = this.#heldOf(key);
      const same = held.cursor === cursor;
      held.entries = answer.restart ? entries : joined(held.entries, entries);
      held.cursor = cursor;
      held.loaded = true;
      this.#put(conversation);
      this.#changed();
      if (!answer.more || same) break;
    }
    if (key !== asked) this.#schedule(key);
  }

  /** What the person saw, until the server knows: the team sees that a reply was read. Once replies are emailed too, it keeps them from being (SU-065). */
  async #sayRead(turn: number): Promise<void> {
    for (const [key, held] of this.#held) {
      const { readTo } = held;
      if (readTo === undefined) continue;
      try {
        await this.#call(turn, 'POST', `${pathOf(key)}/read`, () => JSON.stringify({ position: readTo }));
      } catch (error) {
        if (turn !== this.#turn || !(error instanceof Failure) || error.wait !== undefined) throw error;
        this.#report(error);
      }
      if (held.readTo === readTo) delete held.readTo;
      this.#wrote();
    }
  }

  // --- What is held ----------------------------------------------------------------------------------------

  #heldOf(key: string): Held {
    let held = this.#held.get(key);
    if (!held) this.#held.set(key, (held = { conversation: null, entries: [], loaded: false }));
    return held;
  }

  /** `first`: it was just written to, and the list is by that. */
  #put(conversation: ClientConversation, first = false): void {
    const held = this.#held.get(conversation.id);
    if (held) held.conversation = conversation;
    const at = this.#conversations.findIndex(({ id }) => id === conversation.id);
    if (at < 0 || first) this.#conversations = [conversation, ...this.#conversations.filter((_, index) => index !== at)];
    else this.#conversations = this.#conversations.map((other, index) => (index === at ? conversation : other));
  }

  #gone(key: string): void {
    this.#held.delete(key);
    this.#conversations = this.#conversations.filter(({ id }) => id !== key);
  }

  /** What waits for `from`, and whoever shows it, goes on with `to`. */
  #move(from: string, to: string): void {
    if (from === to) return;
    this.moves.push([from, to]);
    this.#outbox.move(from, to);
  }

  #wrote(): void {
    this.#wroteAt = Math.max(Date.now(), this.#wroteAt + 1);
  }

  #newId(): string {
    return uuidV4(this.#adapter.random);
  }

  #mergeAttributes(attributes: Record<string, ConfigAttributeValue | null> | undefined): void {
    const next = { ...this.#attributes };
    for (const [key, value] of Object.entries(attributes ?? {})) {
      const fits = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= ATTRIBUTES.valueMax);
      if (value === null || value === undefined) delete next[key];
      // One that the server refuses would take the message with it.
      else if (!fits || !ATTRIBUTES.key.test(key) || (!(key in next) && Object.keys(next).length >= ATTRIBUTES.max)) this.#debug('Attribute dropped: out of bounds.', key);
      else next[key] = value;
    }
    this.#attributes = next;
  }

  // --- Telling the application -------------------------------------------------------------------------------

  /** What a failure to send or to read says of the whole. */
  #failed({ reason, wait }: Failure): void {
    if (wait === 0) return;
    if (reason === 'token-unavailable') this.#setStatus('waiting-for-token');
    else if (reason === 'capability-missing' || (!this.#loaded && this.#status !== 'waiting-for-token')) this.#setStatus('unavailable');
  }

  #setStatus(status: SupportSnapshot['status']): void {
    if (this.#status === status) return;
    this.#status = status;
    this.#changed();
  }

  #changed(): void {
    this.version += 1;
    this.onChange?.();
    notifyAll(this.#listeners);
    for (const by of [...this.#shown]) by.notify();
  }

  #report(failure: Failure): void {
    if (failure.quiet) return;
    this.#debug(failure.reason, failure.detail);
    try {
      this.#options.onError?.(failure.reason, failure.detail);
    } catch {
      // SU-168: theirs.
    }
  }

  #debug(message: string, detail?: unknown): void {
    try {
      this.#options.debug?.(message, detail);
    } catch {
      // Theirs too.
    }
  }
}

const pathOf = (key: string) => (key === LIST ? '/conversations' : `/conversations/${encodeURIComponent(key)}`);
const query = (cursor: string | undefined) => (cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`);

function joined(entries: ClientEntry[], more: ClientEntry[]): ClientEntry[] {
  const known = new Set(entries.map(({ id }) => id));
  return [...entries, ...more.filter(({ id }) => !known.has(id))].sort((a, b) => a.position - b.position);
}

/** FD-016's user ID, as every module sets it. */
function bounded(id: string | null | undefined): string | null {
  return id === null || id === undefined ? null : truncateText(String(id), USER_ID_MAX) || null;
}

/** `work`, or a failure after `ms`: a function of the application may never answer. */
function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = unref(setTimeout(() => reject(new Error('It took too long.')), ms));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
