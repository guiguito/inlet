import type { IdentityStorage } from '../identity-keys.js';
import type { QueueStore } from '../store.js';

/** Names and values that several tabs or processes share: `localStorage`, or the files of a directory. */
export type SharedPlace = {
  keys(): string[];
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
};

/**
 * The messages that wait, one under a name of its own (SU-163), for those who share the store: two tabs that
 * write at the same instant touch different names, so neither takes the other's away, and storing needs no lock.
 * Only what changed since it was read here is written, and only what was read here is taken away. Which tab sends a
 * message, and what a tab does with one that is gone from here, is for `Outbox`.
 */
export class MessageStore implements QueueStore {
  #seen = new Map<string, string | null>();
  readonly #place: SharedPlace;

  constructor(place: SharedPlace) {
    this.#place = place;
  }

  get(key: string): string {
    const place = this.#place;
    this.#seen = new Map(place.keys().flatMap((name) => (name.startsWith(`${key}:`) ? [[name, place.getItem(name)]] : [])));
    const items = [...this.#seen.values()].flatMap((value) => {
      try {
        return [JSON.parse(value!) as { at: number } | null];
      } catch {
        // Taken away at the next write.
        return [];
      }
    });
    return JSON.stringify(items.sort((a, b) => a?.at! - b?.at!));
  }

  set(key: string, value: string): void {
    const items = new Map((JSON.parse(value) as { messageId: string }[]).map((item) => [`${key}:${item.messageId}`, JSON.stringify(item)]));
    // First what leaves, which makes room.
    for (const name of this.#seen.keys()) if (!items.has(name)) this.#place.removeItem(name);
    for (const [name, item] of items) if (this.#seen.get(name) !== item) this.#place.setItem(name, item);
  }
}

/** What a client keeps in such a place: what waits, and the device's secret. */
export const over = (place: SharedPlace): { store: QueueStore; storage: IdentityStorage } => ({
  store: new MessageStore(place),
  storage: {
    read: (name) => place.getItem(name),
    write: (name, value) => (value === null ? place.removeItem(name) : place.setItem(name, value)),
  },
});
