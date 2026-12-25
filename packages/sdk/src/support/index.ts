import { identityStorageOver } from '../store.js';
import { CLIENT_SLOT, participantKey, SupportClient, type SupportAdapter } from './client.js';
import type { SupportInitOptions } from './types.js';

/**
 * `inlet-sdk/support` (Customer Support SU-160): `init` and `getClient`.
 *
 * The core: any runtime with `fetch`, everything in memory unless given a `store`. The other entries are
 * the same client with their runtime's storage, context and lifecycle. It draws nothing.
 *
 * CR-110: one client per application on `globalThis`, whatever entry initialised it, because each entry
 * is bundled standalone.
 */

type Slot = { [CLIENT_SLOT]?: SupportClient | null };
const slot = () => globalThis as unknown as Slot;

/** For adapters: builds the client with what the runtime supplies and makes it the application's. */
export function initWith(options: SupportInitOptions, adapter: SupportAdapter): SupportClient {
  const existing = getClient();
  if (existing) {
    // eslint-disable-next-line no-console
    console.warn('inlet-sdk/support: init() was called again; the application already has a support client, which is returned. Call close() on it first to start another.');
    return existing;
  }
  return (slot()[CLIENT_SLOT] = new SupportClient(options, adapter));
}

/** The core: memory, or `options.store` for what waits and for the device's secret. */
export function init(options: SupportInitOptions): SupportClient {
  if (!options?.store) return initWith(options, {});
  const { storage, ready } = identityStorageOver(options.store, [participantKey(options)]);
  return initWith(options, { storage, ...(ready ? { storageReady: ready } : {}) });
}

/** The application's client. Null before `init`. */
export function getClient(): SupportClient | null {
  return slot()[CLIENT_SLOT] ?? null;
}

export { participantKey, SDK_NAME, SDK_VERSION, SupportClient } from './client.js';
export type { SupportAdapter } from './client.js';
export { SupportConversation } from './conversation.js';
export type * from './types.js';
