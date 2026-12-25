import { sha256Hex } from '@inlet/shared/text';
import type { ReactNativeAppState } from '../config/react-native.js';
import { reactNativeContext, type ReactNativePlatform } from '../context.js';
import { ReactNativeStore, type ReactNativeStorage } from '../store-react-native.js';
import { identityStorageOver } from '../store.js';
import { decodeBase64 } from './base64.js';
import { participantKey, queueKey, type SupportClient } from './client.js';
import { initWith } from './index.js';
import type { SupportInitOptions } from './types.js';

export * from './index.js';
export type { ReactNativeStorage } from '../store-react-native.js';
export type { ReactNativePlatform } from '../context.js';

export type ReactNativeSupportInitOptions = Omit<SupportInitOptions, 'store'> & {
  /** `Platform` from `react-native`. */
  Platform: ReactNativePlatform;
  /** `AppState` from `react-native`: nothing is asked for in the background. */
  AppState: ReactNativeAppState & { currentState?: string | null };
  /** AsyncStorage, or a synchronous store behind the same three methods (MMKV). The device's secret and the messages that wait are kept in it. */
  store: ReactNativeStorage;
  /** What the messages that wait may take in the store, in UTF-8 bytes, the oldest going first. Default 1 MB (AN-239). */
  maxStoreBytes?: number;
  /** Fills a buffer with random bytes, where neither the runtime nor a polyfill has `crypto.getRandomValues`. */
  random?: (bytes: Uint8Array) => void;
};

/**
 * `inlet-sdk/support/react-native` (Customer Support SU-165, SU-169; UX Analytics AN-239).
 *
 * Takes React Native's `Platform` and `AppState` and an AsyncStorage-compatible store, and imports nothing. The
 * store is read once at launch: what is written before it has answered waits for it. An image is what a
 * picker returns, `{ uri, name, type }`, and React Native reads its file when it is uploaded.
 */
export function init(options: ReactNativeSupportInitOptions): SupportClient {
  const { Platform, AppState, store, maxStoreBytes = 1024 * 1024, random, ...rest } = options;
  let locale: string | undefined;
  try {
    locale = Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    // Left out.
  }
  const prefixed = new ReactNativeStore(store, {
    prefix: 'inlet-sdk:',
    queueKeys: [queueKey(rest)],
    maxBytes: maxStoreBytes,
    // This store writes an item once, and a message that waits changes: its images, or whose it is.
    itemId: (item) => `${(item as { messageId: string }).messageId}:${sha256Hex(new TextEncoder().encode(JSON.stringify(item))).slice(0, 8)}`,
    ...(rest.debug ? { debug: rest.debug } : {}),
  });
  const { storage, ready } = identityStorageOver(prefixed, [participantKey(rest)]);
  const isAway = () => AppState.currentState === 'background';

  return initWith(
    { ...rest, store: prefixed },
    {
      storage,
      ...(ready ? { storageReady: ready } : {}),
      context: reactNativeContext(Platform, locale),
      foreground: !isAway(),
      atob: decodeBase64,
      ...(random ? { random } : {}),
      lifecycle: (client) => {
        // `inactive` is a call, or the application switcher over it: still there.
        const subscription = AppState.addEventListener('change', (state) => {
          if (state === 'background') client.background();
          else if (state === 'active') client.foreground();
        });
        // It may have left while the store was read.
        if (isAway()) client.background();
        return () => subscription.remove();
      },
    },
  );
}
