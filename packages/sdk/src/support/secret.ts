import { sharedIdentity } from '../identity.js';
import { watchUserId } from '../identity-keys.js';
import { identityStorageOver, type QueueStore } from '../store.js';
import { ownerOf, participantKey, type Device, type SupportAdapter } from './client.js';
import { unref } from './outbox.js';
import type { SupportInitOptions } from './types.js';

const AGAIN_MS = 5_000;

/**
 * The device's secret in the store of an application (Customer Support SU-165), which may be asynchronous: it is then read once at
 * launch. One that cannot be read is not taken for none, as a file is not (ruling R35): `read` throws, so that the client
 * leaves it where it is and keeps in memory the one of what is written meanwhile. It is read again until it can be.
 */
export function secretIn(store: QueueStore, options: SupportInitOptions): Pick<SupportAdapter, 'storage' | 'storageReady' | 'lifecycle'> {
  const key = participantKey(options);
  const { storage, ready, unread, again } = identityStorageOver(store, [key]);
  if (!ready) return { storage };
  /** Who came and left before it could be read, for whom it is to be then: the first binds it, and a sign-out ends a bound one. */
  const owners: (string | null)[] = [];

  return {
    storage: {
      read: (name) => {
        if (unread.has(name)) throw new Error('The secret could not be read.');
        return storage.read(name);
      },
      write: (name, value) => {
        if (value === null && unread.delete(name)) {
          // Forgotten, or signed out: whatever it is.
          void Promise.resolve(store.set(name, '')).catch(() => {});
        } else storage.write(name, value);
      },
    },
    storageReady: ready,
    lifecycle: (client) => {
      const identity = sharedIdentity();
      let timer: ReturnType<typeof setTimeout>;
      const came = (userId: string | null) => owners.push(ownerOf(userId));
      if (identity.userId !== null) came(identity.userId);
      const unwatch = watchUserId(identity, came);
      const wait = () => {
        if (!unread.has(key)) return;
        timer = unref(
          setTimeout(async () => {
            await again();
            if (unread.has(key)) return wait();
            follow();
            client.resume();
          }, AGAIN_MS),
        );
      };
      const follow = () => {
        try {
          const stored = storage.read(key);
          let device = JSON.parse(stored ?? 'null') as Device | null;
          for (const owner of owners) if (device) device = owner !== null && device.owner === null ? { ...device, owner } : owner === null && device.owner !== null ? null : device;
          const value = device && JSON.stringify(device);
          if (stored !== null && value !== stored) storage.write(key, value);
        } catch {
          // Not one of ours: the client takes it for none.
        }
      };
      let isOpen = true;
      void ready.then(() => isOpen && wait());
      return () => {
        isOpen = false;
        clearTimeout(timer);
        unwatch();
      };
    },
  };
}
