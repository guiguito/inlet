import { IDENTITY_KEYS } from '../identity-keys.js';
import type { QueueStore } from '../store.js';
import type { OutgoingMessage, SupportErrorReason } from './types.js';

/**
 * The messages that wait for the server's answer (SU-163, Foundations FD-012): one stored document of
 * at most 20, in the order they were written.
 *
 * Each is kept with whose it is. `owner` is the hash of the user ID that was set, or null for whoever uses
 * this device without one: there is only one such participant at a time, and what they wrote passes to the
 * first who signs in, as their conversations do (SU-033).
 */

/** An image of a message. Its bytes are in the memory of the client alone. */
export type ItemImage = {
  id: string;
  name: string;
  /** Once uploaded. Stored: a retry must name the same images (SU-037). */
  attachmentId?: string;
  /** Refused: the message goes without it, or failed with it. */
  left?: true;
};

export type Item = {
  messageId: string;
  owner: string | null;
  /** A conversation of the server, or a key of our own for one it does not know yet: the first message of that one opens it. */
  conversation: string;
  /** What `beforeSend` returned, as it is sent each time. */
  body: OutgoingMessage;
  images: ItemImage[];
  /** Written without a token at hand: the hash of the device's secret it was written under (SU-163), empty when there was none yet. */
  device?: string;
  at: number;
  /** The ID of the last entry it was written after; empty when there was none, absent when that was not known. A message that failed stands there. */
  after?: string;
  /** The tab or process that sends it, while it lives. None: whoever finds it. */
  by?: string;
  /** Another tab had it before, and may still show it. */
  taken?: true;
  /** The key of our own that its conversation had, before it was opened. */
  opened?: string;
  /** Not a message: it left, and tells whoever shows `opened` which conversation that became. It holds no text. */
  left?: true;
  /** Final, and in memory only: the server answered. */
  reason?: SupportErrorReason;
  /** Its images expired and were uploaded once more. */
  again?: boolean;
};

export const OUTBOX_MAX = 20;
export const OUTBOX_MAX_AGE_MS = 7 * 86_400_000;
const AGAIN_MS = 5_000;

/** A timer that keeps no process alive. */
export const unref = (timer: ReturnType<typeof setTimeout>) => ((timer as { unref?: () => void }).unref?.(), timer);

/** Whether the server knows this conversation. */
export const isOpened = (conversation: string): boolean => conversation.startsWith('cnv_');

const isItem = (value: unknown): value is Item => {
  const item = value as Item | null;
  return typeof item?.messageId === 'string' && typeof item.conversation === 'string' && typeof item.at === 'number' && typeof item.body?.text === 'string' && Array.isArray(item.images) && (item.owner === null || typeof item.owner === 'string');
};

/** One of several clients over one store: a tab, or a process. */
export type Tab = {
  id: string;
  /** Whether that other one is still there, and sends what it holds. */
  lives: (id: string) => boolean | Promise<boolean>;
};

/** What the client tells its queue, and is told. */
type Hooks = {
  /** Whose messages this client sends now. */
  owner: () => string | null;
  /** Something is not in the store: why. */
  unstored: (why?: string) => void;
  /** These were sent or forgotten elsewhere, or somebody else sends them now. */
  changed: (dropped: Item[]) => void;
  /** Another tab opened this conversation. */
  opened: (key: string, conversation: string) => void;
};

/**
 * **Several tabs over one store.** A message is of the tab that `by` names, for as long as it lives and its person is there: no
 * other sends it. The store decides, and is read before anything is stored or sent.
 *
 * - One that is gone from it was sent or forgotten elsewhere, and leaves the memory of every tab.
 * - One that is found under another name was taken over while this tab did not answer. It is still shown here, as **another's**:
 *   not sent, not stored, and what is written after it waits for it.
 * - One with an image that was not uploaded is never taken over, since only its tab has the image. Where that tab does not answer it is
 *   shown as another's that failed; it leaves when that tab comes back, when somebody discards it, or after seven days.
 *
 * Whoever opens a conversation says so in the store, for the tab that shows it under the key it had before.
 */
export class Outbox {
  items: Item[] = [];
  /** Settles when what was asked to be stored is, or could not be. */
  saved: Promise<void> = Promise.resolve();
  /** Every message this client has held: what the store holds beside them is another tab's, and is left there. */
  readonly #known = new Set<string>();
  /** What the store held when it was last read, with several tabs. */
  #seen = new Set<string>();
  /** Keys of our own whose conversation was opened, here or elsewhere. */
  readonly #opened = new Map<string, string>();
  /** What this client says of those it opened (`left`). */
  #said: Item[] = [];
  /** Keys it was said of: once each, and never again when it was forgotten since. */
  readonly #noted = new Set<string>();

  /** Until when everything is to be forgotten, for as long as the store was not emptied of it. 0: nothing is. */
  #cleared = 0;
  /** What is done again when the store could not be read. */
  #again: ReturnType<typeof setTimeout> | undefined;
  /** What an earlier run left was never read. */
  #unread: (() => Promise<boolean>) | undefined;
  /** Who signed in while the store could not be read. */
  #first: string | null = null;
  #closed = false;
  readonly #store: QueueStore;
  readonly #key: string;
  readonly #tab: Tab | undefined;
  readonly #hooks: Hooks;

  constructor(store: QueueStore, key: string, tab: Tab | undefined, hooks: Hooks) {
    this.#store = store;
    this.#key = key;
    this.#tab = tab;
    this.#hooks = hooks;
  }

  add(item: Item): void {
    if (this.#closed) return;
    this.#known.add(item.messageId);
    this.items.push(item);
    this.save();
  }

  /** Sent, or discarded: also out of the store when it is another's. */
  remove(item: Item): void {
    this.#known.add(item.messageId);
    this.items = this.items.filter((other) => other !== item);
    if (item.opened && (item.taken || this.isOthers(item)) && !this.#noted.has(item.opened)) {
      this.#noted.add(item.opened);
      this.#said.push({ messageId: item.messageId, owner: item.owner, conversation: item.conversation, body: { text: '' }, images: [], at: Date.now(), opened: item.opened, left: true });
    }
    this.save();
  }

  /** Another tab sends it, or would if it came back. */
  isOthers({ by }: Item): boolean {
    return this.#tab !== undefined && by !== undefined && by !== this.#tab.id;
  }

  /** Whether it is here, to be sent. */
  holds(item: Item): boolean {
    return this.items.includes(item) && !this.isOthers(item);
  }

  /** `from` became `to`, for what waits here and in the store. */
  move(from: string, to: string): void {
    if (this.#tab && !isOpened(from) && isOpened(to)) this.#opened.set(from, to);
    for (const item of this.items) {
      if (item.conversation !== from) continue;
      item.conversation = to;
      if (this.#opened.has(from)) item.opened = from;
      if (!isOpened(to)) item.device = '';
    }
    this.save();
  }

  /**
   * What an earlier run or a tab that is gone left, before what was written since. `owner`: who takes over what nobody signed in had
   * written, asked once the store has answered. Whoever signs in while it is read is the first, and the next is not (SU-163).
   * Answers whether anything changed.
   */
  async load(owner: () => string | null, now: number): Promise<boolean> {
    await this.saved;
    /** Whose messages may be taken. A tab that took one over meanwhile is not among them. */
    const gone = new Set<string | undefined>([undefined, this.#tab?.id]);
    const others = this.#tab ? new Set((await this.#read())?.map(({ by }) => by)) : [];
    await Promise.all([...others].map(async (by) => gone.has(by) || (await this.#tab!.lives(by!)) || gone.add(by)));
    let changed = false;
    this.saved = this.saved.then(async () => {
      const stored = await this.#read();
      if (this.#closed) return;
      if (!stored) {
        this.#unread = () => this.load(owner, Date.now());
        return this.#later();
      }
      this.#unread = undefined;
      this.#sync(stored);
      const first = this.#first ?? owner();
      const restored: Item[] = [];
      /** Conversations in which somebody else has one written earlier: those after it wait for it, wherever they are. */
      const behind = new Set<string>();
      for (const item of stored) {
        const { messageId, by } = item;
        const here = this.items.find((other) => other.messageId === messageId);
        // Here already, or sent since: it leaves the store below.
        if (here ? !this.isOthers(here) : this.#known.has(messageId)) continue;
        const old = now - item.at >= OUTBOX_MAX_AGE_MS;
        const isLeft = gone.has(by) && !behind.has(item.conversation);
        if (!isLeft && !item.left) behind.add(item.conversation);
        const isStuck = this.isOthers(item) && item.images.some((image) => !image.attachmentId && !image.left);
        if (old && isLeft) this.#known.add(messageId);
        else if (item.left) continue;
        else if (isLeft) {
          if (!isStuck) {
            this.#known.add(messageId);
            if (by && by !== this.#tab?.id) item.taken = true;
            delete item.by;
          }
          item.owner ??= first;
          restored.push(item);
          // It is sent by a tab that lives: shown where it was written alone.
        } else if (here && !isStuck) restored.push(here);
      }
      const others = this.items.filter((item) => this.isOthers(item));
      changed = restored.length + others.length > 0;
      // As they were written, whichever tab had them meanwhile.
      this.items = [...restored, ...this.items.filter((item) => !others.includes(item))].sort((a, b) => a.at - b.at);
      await this.#put(stored, null);
    });
    await this.saved;
    return changed;
  }

  /** Also once closed: what is forgotten must not leave at the next launch. */
  clear(): void {
    this.#cleared = Math.max(Date.now(), ...this.items.map(({ at }) => at));
    this.items = [];
    this.#said = [];
    this.saved = this.saved.then(() => this.#save(null));
  }

  /** Whether something is still in the store that was to be forgotten. */
  get isClearing(): boolean {
    return this.#cleared > 0;
  }

  /** The store could not be read: once more in a moment, so that nothing is in memory alone, or left there, for long. */
  #later(): void {
    this.#again ??= unref(
      setTimeout(() => {
        this.#again = undefined;
        if (this.#unread && !this.#closed) void this.#unread().then((any) => any && this.#hooks.changed([]));
        else if (!this.#closed || this.#cleared) this.saved = this.saved.then(() => this.#save(null));
      }, AGAIN_MS),
    );
  }

  /** Finishes what was asked for, and holds and stores nothing more. `clear` still empties the store. */
  close(): void {
    this.saved = this.saved.then(() => {
      this.items = [];
    });
    this.#closed = true;
  }

  /** `owner`: who has just signed in, and takes over what another tab stored of nobody. */
  save(owner: string | null = null): void {
    if (this.#closed) return;
    this.saved = this.saved.then(() => this.#save(owner));
  }

  /** Before something is sent: is it still this client's? */
  look(): Promise<void> {
    if (this.#tab) this.saved = this.saved.then(async () => this.#sync(await this.#read()));
    return this.saved;
  }

  async #save(owner: string | null): Promise<void> {
    const stored = await this.#read();
    // Written now, it would take away what is there.
    if (!stored) {
      this.#first ??= owner;
      return this.#later();
    }
    this.#sync(stored);
    await this.#put(stored, this.#first ?? owner);
  }

  async #put(stored: Item[], owner: string | null): Promise<void> {
    const clearing = this.#cleared;
    const others = stored.filter((item) => (item.left ? Date.now() - item.at < OUTBOX_MAX_AGE_MS : !this.#known.has(item.messageId)));
    for (const item of others) item.owner ??= owner;
    // What was refused has its answer. The latest 20: those of somebody who left never keep the next from writing.
    const mine = this.items.filter((item) => item.reason === undefined && !this.isOthers(item));
    if (mine.length > OUTBOX_MAX) this.#hooks.unstored('Only the latest 20 messages are stored.');
    // One of somebody who is not here is free for the tab where they are.
    for (const item of mine) item.by = item.owner === this.#hooks.owner() ? this.#tab?.id : undefined;
    if ((others.length + mine.length > 0 || this.#known.size > 0 || clearing) && (await this.#write([...others, ...this.#said, ...mine.slice(-OUTBOX_MAX)]))) {
      this.#said = [];
      this.#first = null;
      if (this.#cleared === clearing) this.#cleared = 0;
    }
    if (this.#cleared) this.#later();
    // What it really took: one that never was there is not one that is gone.
    const now = this.#tab && (await this.#read());
    if (now) this.#seen = new Set(now.map(({ messageId }) => messageId));
  }

  #sync(stored: Item[] | null): void {
    if (!this.#tab || !stored) return;
    let changed = false;
    const now = new Map<string, Item>();
    for (const item of stored) {
      if (!item.left) now.set(item.messageId, item);
      if (!item.opened || this.#opened.has(item.opened)) continue;
      this.#opened.set(item.opened, item.conversation);
      this.#hooks.opened(item.opened, item.conversation);
    }
    // What another tab wrote under a key goes where that led.
    for (const item of stored) {
      const to = this.#opened.get(item.conversation);
      if (to) Object.assign(item, { opened: item.conversation, conversation: to });
    }
    const dropped: Item[] = [];
    for (const item of this.items) {
      const there = now.get(item.messageId);
      if (!there) {
        if (this.#seen.has(item.messageId)) dropped.push(item);
      } else if (there.by !== item.by && this.isOthers(there)) {
        item.by = there.by;
        // It stays in the store as that one has it.
        changed = this.#known.delete(item.messageId) || changed;
      }
    }
    this.#seen = new Set(now.keys());
    this.items = this.items.filter((item) => !dropped.includes(item));
    if (changed || dropped.length > 0) this.#hooks.changed(dropped);
  }

  /** Without what is to be forgotten. Null when it could not be read, which says nothing of what is there. */
  async #read(): Promise<Item[] | null> {
    let value: string | null;
    try {
      value = await this.#store.get(this.#key);
    } catch {
      this.#hooks.unstored();
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(value || '[]');
      return Array.isArray(parsed) ? parsed.filter(isItem).filter(({ at }) => at > this.#cleared) : [];
    } catch {
      // Nothing that can be read: nothing waits.
      return [];
    }
  }

  async #write(items: Item[]): Promise<boolean> {
    try {
      await this.#store.set(this.#key, JSON.stringify(items));
      return true;
    } catch {
      // Kept in memory, for as long as the page or process lives.
      this.#hooks.unstored();
      return false;
    }
  }
}

/** The names under which a deployment and database keep theirs, so that two never mix. `digest`: of both. */
export const storageKeys = (digest: string) => ({ queue: `support-queue:${digest}`, participant: `${IDENTITY_KEYS.supportParticipant}:${digest}` });
