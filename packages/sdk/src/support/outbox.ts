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
  /** Final, and in memory only: the server answered. */
  reason?: SupportErrorReason;
  /** Its images expired and were uploaded once more. */
  again?: boolean;
};

export const OUTBOX_MAX = 20;
export const OUTBOX_MAX_AGE_MS = 7 * 86_400_000;

/** Whether the server knows this conversation. */
export const isOpened = (conversation: string): boolean => conversation.startsWith('cnv_');

const isItem = (value: unknown): value is Item => {
  const item = value as Item | null;
  return typeof item?.messageId === 'string' && typeof item.conversation === 'string' && typeof item.at === 'number' && typeof item.body?.text === 'string' && Array.isArray(item.images) && (item.owner === null || typeof item.owner === 'string');
};

export class Outbox {
  items: Item[] = [];
  /** Settles when what was asked to be stored is, or could not be. */
  saved: Promise<void> = Promise.resolve();
  /** Every message this client has held: what the store holds beside them is another tab's, and is left there. */
  readonly #known = new Set<string>();

  /** What an earlier run left is not to come back. */
  #cleared = false;
  #closed = false;
  readonly #store: QueueStore;
  readonly #key: string;
  readonly #refused: () => void;

  /** `refused`: the store would not take it. */
  constructor(store: QueueStore, key: string, refused: () => void) {
    this.#store = store;
    this.#key = key;
    this.#refused = refused;
  }

  add(item: Item): void {
    if (this.#closed) return;
    this.#known.add(item.messageId);
    this.items.push(item);
    this.save();
  }

  remove(item: Item): void {
    this.items = this.items.filter((other) => other !== item);
    this.save();
  }

  /**
   * What an earlier run left, before what was written since. `owner`: who takes over what nobody signed in had
   * written, asked once the store has answered. Whoever signs in while it is read is the first, and the next is not (SU-163).
   */
  async load(owner: () => string | null, now: number): Promise<void> {
    this.saved = this.saved.then(async () => {
      const stored = await this.#stored();
      if (this.#closed) return;
      const first = owner();
      const restored = stored.filter((item) => !this.#cleared && !this.#known.has(item.messageId) && now - item.at < OUTBOX_MAX_AGE_MS);
      for (const item of stored) this.#known.add(item.messageId);
      for (const item of restored) item.owner ??= first;
      this.items = [...restored, ...this.items];
    });
    await this.saved;
    this.save();
  }

  /** Also once closed: what is forgotten must not leave at the next launch. */
  clear(): void {
    this.#cleared = true;
    this.items = [];
    // Read first: a store of several tabs takes away what it was last seen to hold.
    this.saved = this.saved.then(async () => {
      await this.#stored();
      await this.#write([]);
    });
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
    this.saved = this.saved.then(async () => {
      const others = (await this.#stored()).filter((item) => !this.#known.has(item.messageId));
      for (const item of others) item.owner ??= owner;
      // What was refused has its answer. The latest 20: those of somebody who left never keep the next from writing.
      const mine = this.items.filter((item) => item.reason === undefined);
      if (others.length + mine.length > 0 || this.#known.size > 0) await this.#write([...others, ...mine].slice(-OUTBOX_MAX));
    });
  }

  async #stored(): Promise<Item[]> {
    try {
      const parsed: unknown = JSON.parse((await this.#store.get(this.#key)) || '[]');
      return Array.isArray(parsed) ? parsed.filter(isItem) : [];
    } catch {
      // Nothing that can be read: nothing waits.
      return [];
    }
  }

  async #write(items: Item[]): Promise<void> {
    try {
      await this.#store.set(this.#key, JSON.stringify(items));
    } catch {
      // Kept in memory, for as long as the page or process lives.
      this.#refused();
    }
  }
}

/** The names under which a deployment and database keep theirs, so that two never mix. `digest`: of both. */
export const storageKeys = (digest: string) => ({ queue: `support-queue:${digest}`, participant: `${IDENTITY_KEYS.supportParticipant}:${digest}` });
