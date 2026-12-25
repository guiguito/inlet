import { sharedIdentity } from '../identity.js';
import type { QueueStore } from '../store.js';
import { ownerOf, participantKey, type Device, type SupportAdapter, type SupportClient } from './client.js';
import { unref } from './outbox.js';
import type { SupportInitOptions } from './types.js';

const AGAIN_MS = 5_000;
const GIVE_UP_MS = 30_000;

/** Where the secret is. An empty value is none. */
export type SecretPlace = {
  get(key: string): string | null | Promise<string | null>;
  set(key: string, value: string): void | Promise<void>;
  /** Read again each time, for what several processes share. It answers at once. */
  shared?: boolean;
};

/** What stands for a secret that was not read: somebody else's. The client neither uses nor replaces such a one, and a sign-out deletes it. */
const UNREAD = JSON.stringify({ secret: '', owner: '?' } satisfies Device);

/**
 * Who has the secret of a key now, in this process. Its reads and writes are one at a time, in the order they were asked for, also those of a client
 * that was closed and of the next. ponytail: one that never answers holds back all that follow, the deletion too, until the process ends.
 */
const turns = new Map<string, Promise<void>>();
function inTurn(key: string, work: () => Promise<void> | void): void {
  const going = turns.get(key)?.then(work) ?? work();
  if (!going) return;
  turns.set(key, going);
  void going.then(() => turns.get(key) === going && turns.delete(key));
}

/** Tells how it went, at once where the answer is there at once. */
function attempt<T>(work: () => T | Promise<T>, done: (value: T) => void, failed: () => void): Promise<void> | void {
  let value: T | Promise<T>;
  try {
    value = work();
  } catch {
    return failed();
  }
  if (value instanceof Promise || typeof (value as { then?: unknown } | null)?.then === 'function') return (value as Promise<T>).then(done, failed);
  done(value as T);
}

const parsed = (value: string | null): Device | null => {
  try {
    const device = JSON.parse(value || 'null') as Device | null;
    return typeof device?.secret === 'string' ? device : null;
  } catch {
    // Not one of ours: the client takes it for none.
    return null;
  }
};

/** SU-165: the first who signs in binds it, and a sign-out ends a bound one. */
const after = (device: Device | null, owner: string | null): Device | null => {
  if (!device || device.owner === owner) return device;
  if (owner === null) return null;
  return device.owner === null ? { ...device, owner } : device;
};

/**
 * The device's secret in a place that may be asynchronous, and may refuse to be read or written for a while (Customer Support SU-165, ruling R36).
 *
 * - **Until it was read** the client waits with whatever depends on it (`known`), and it is tried again every five seconds. After 30 the run goes on
 *   with a device in memory, and does not use the stored one any more.
 * - **Meanwhile only its deletion touches it**: `forget`, a sign-out, or a second person. When in doubt it is deleted, never handed over. After one
 *   person alone it stays, and the next launch binds it.
 * - **From when it is read, or to be deleted**, `value` is what the place shall hold, and is written until it does.
 * - **Closed**, nothing runs. If the place still holds what it should not, it is emptied, once: in its turn, so before the next client reads.
 */
export function secretIn(place: SecretPlace, options: Pick<SupportInitOptions, 'baseUrl' | 'databaseId' | 'debug'>): Required<Pick<SupportAdapter, 'storage' | 'storageReady' | 'lifecycle' | 'known' | 'said'>> {
  const key = participantKey(options);
  /** `value` holds: it was read, or is to be deleted. */
  let isOpen = false;
  let value: string | null = null;
  /** What the place holds. Undefined: not known. */
  let stored: string | null | undefined;
  let hasFailed = false;
  let hasGivenUp = false;
  let isClosed = false;
  let isEmptied = false;
  /** Who came and left before it was open. */
  const people: (string | null)[] = [];
  let client: SupportClient | undefined;
  let again: ReturnType<typeof setTimeout> | undefined;
  let end: ReturnType<typeof setTimeout> | undefined;
  let ready = () => {};
  const storageReady = new Promise<void>((resolve) => (ready = resolve));
  let waiting: (() => void)[] = [];

  /** Whoever waits looks again: it is known, nothing is to be waited for any more, or somebody else is there. */
  const release = () => {
    for (const go of waiting.splice(0)) go();
  };
  const later = () => {
    if (!isClosed)
      again ??= unref(
        setTimeout(() => {
          again = undefined;
          if (isOpen) save();
          else if (!hasGivenUp) look();
        }, AGAIN_MS),
      );
  };
  const open = (next: string | null) => {
    isOpen = true;
    value = next;
    clearTimeout(end);
    ready();
    release();
  };
  const isSecond = () => new Set(people.filter((one) => one !== null)).size > 1;
  const isInDoubt = () => people.includes(null) || isSecond();

  const empty = () => {
    if (isEmptied) return;
    isEmptied = true;
    return attempt(() => place.set(key, ''), () => void (stored = null), () => {});
  };
  const save = () =>
    inTurn(key, () => {
      if (stored === value) return;
      if (isClosed) return stored === null ? undefined : empty();
      const next = value;
      return attempt(
        () => place.set(key, next ?? ''),
        () => void (stored = next),
        () => {
          // It may have been written all the same.
          stored = undefined;
          later();
        },
      );
    });
  const drop = () => {
    open(null);
    save();
  };
  const put = (device: Device | null) => {
    value = device && JSON.stringify(device);
    save();
  };

  const look = () =>
    inTurn(key, () => {
      if (isOpen || hasGivenUp) return;
      if (isClosed) return isInDoubt() ? empty() : undefined;
      let owed = false;
      const looked = attempt(
        () => place.get(key),
        (found) => {
          if (isOpen || hasGivenUp) return;
          const device = parsed(found);
          const next = people.reduce(after, device);
          if (isClosed) {
            // It was read, so a null before the first who signed in is known to be no sign-out.
            owed = next !== device && (next === null || isSecond());
            return;
          }
          stored = found || null;
          open(stored);
          // In the same tick, so that whoever comes next finds it bound.
          if (next !== device) put(next);
          client?.resume();
        },
        () => {
          if (isOpen || hasGivenUp) return;
          if (isClosed) return void (owed = isInDoubt());
          fail();
          if (!isOpen) later();
        },
      );
      return looked ? looked.then(() => (owed ? empty() : undefined)) : undefined;
    });
  const fail = () => {
    if (!hasFailed) {
      hasFailed = true;
      try {
        options.debug?.('The secret of this device cannot be read for now: what depends on it waits, for 30 seconds at most.');
      } catch {
        // Theirs.
      }
    }
    if (isInDoubt()) drop();
    ready();
  };

  return {
    storage: {
      read: () => {
        if (!isOpen) return isClosed ? null : UNREAD;
        // Unless something is to be written yet.
        if (place.shared && stored === value) attempt(() => place.get(key), (found) => void (stored = value = found as string | null), () => {});
        return value;
      },
      write: (_name, next) => {
        // The client then has it in memory.
        if (!isOpen && next !== null) throw new Error('The stored secret was not read.');
        if (!isOpen) return drop();
        if (isClosed && next !== null) return;
        value = next;
        save();
      },
    },
    storageReady,
    known: () => (isOpen || hasGivenUp || isClosed ? undefined : new Promise<void>((resolve) => waiting.push(resolve))),
    said: (owner) => {
      if (isClosed) return;
      if (isOpen) {
        // The client does the same once it has begun; until then it may be closed.
        const device = parsed(value);
        const next = after(device, owner);
        if (next !== device) put(next);
        return;
      }
      people.push(owner);
      if (hasFailed && isInDoubt()) drop();
      release();
    },
    lifecycle: (by) => {
      client = by;
      const { userId } = sharedIdentity();
      if (userId !== null) people.push(ownerOf(userId));
      end = unref(
        setTimeout(() => {
          fail();
          if (isOpen) return;
          hasGivenUp = true;
          release();
        }, GIVE_UP_MS),
      );
      look();
      return () => {
        isClosed = true;
        clearTimeout(again);
        clearTimeout(end);
        ready();
        release();
        if (isOpen) save();
      };
    },
  };
}

/** The store of an application: read once at launch. One that answers at once is read each time. */
export function secretInStore(store: QueueStore, options: SupportInitOptions): ReturnType<typeof secretIn> {
  if (!store.getSync || !store.setSync) return secretIn(store, options);
  return secretIn({ get: (key) => store.getSync!(key) || null, set: (key, value) => store.setSync!(key, value), shared: true }, options);
}
