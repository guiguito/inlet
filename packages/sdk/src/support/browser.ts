import type { LockManagerLike } from '../analytics/client.js';
import { browserContext } from '../context.js';
import { timeoutSignal } from '../health.js';
import { participantKey, type SupportClient } from './client.js';
import { initWith } from './index.js';
import { over, type SharedPlace } from './message-store.js';
import type { SupportInitOptions } from './types.js';

export * from './index.js';

type ChannelLike = { onmessage: ((event: { data: any }) => void) | null; postMessage(data: unknown): void; close(): void };
/** `window`: where `visibilitychange`, which bubbles, and `online` are heard. */
type PageLike = {
  document?: { visibilityState: string };
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
};

/**
 * `inlet-sdk/support/browser` (Customer Support SU-165 to SU-169).
 *
 * The device's secret and the messages that wait are in `localStorage`, shared by the tabs of the origin. The
 * tab that makes the device does it alone, under a Web Lock, so that two first messages at the same moment
 * are of one device. A page that is hidden does not ask.
 *
 * **One tab asks for all.** What a tab is told it tells the others, over a `BroadcastChannel`: whose turn comes
 * asks, and the others wait half an interval longer than it from then on. No tab is in charge, so
 * none has to be replaced when it closes, is hidden, frozen or crashes. A question names the person, the device
 * and the cursor, and the channel the deployment, the key and the database. Answers are in memory only.
 *
 * Without `localStorage`, or when it is full, everything is in memory for the page, and `debug` says so. Without
 * Web Locks (a page over plain HTTP), two tabs whose very first messages leave at the same moment each make a
 * device and the second replaces the first, whose conversation the team has and the person cannot read any more.
 */
export function init(
  options: SupportInitOptions,
  /** Tests pass a page's own. */
  deps: { localStorage?: Storage | null; locks?: LockManagerLike | null; channel?: ((name: string) => ChannelLike) | null; page?: PageLike } = {},
): SupportClient {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  const page = deps.page ?? (globalThis as unknown as PageLike);
  const locks = deps.locks === undefined ? (nav as { locks?: LockManagerLike } | undefined)?.locks : deps.locks;
  const open = deps.channel === undefined ? (name: string) => new BroadcastChannel(name) as unknown as ChannelLike : deps.channel;
  const isHidden = () => page.document?.visibilityState === 'hidden';

  let local: Storage | null | undefined;
  try {
    local = deps.localStorage === undefined ? globalThis.localStorage : deps.localStorage;
  } catch {
    // Blocked: reading the property throws.
  }
  if (!local) options?.debug?.('No localStorage: kept in memory.');

  let channel: ChannelLike | undefined;
  /** Who this tab last asked for, and what other tabs were told last about them, by path. */
  let who = '';
  const heard = new Map<string, { key: string; at: number; answer: unknown }>();
  /** When this tab last asked, by path. */
  const asked = new Map<string, number>();
  const pathOf = (key: string) => key.slice(who.length).split('?')[0]!;

  const { store, ...shared } = local ? over(placeOf(local)) : {};
  return initWith({ ...options, ...((options?.store ?? store) && { store: options.store ?? store }) }, {
    ...shared,
    context: browserContext(nav?.userAgent ?? '', nav?.language),
    foreground: !isHidden(),
    ...(locks && {
      exclusive: async <T>(work: () => Promise<T>): Promise<T> => {
        let working: Promise<T> | undefined;
        // As long as an image may take to leave. Who holds it longer is frozen, and would keep this person from writing.
        const { signal, clear } = timeoutSignal(6 * (options.timeoutMs ?? 20_000));
        try {
          await locks.request(`inlet-sdk:${participantKey(options)}`, { ...(signal && { signal }) }, async () => {
            await (working = work());
            // Another process sees what is written to `localStorage` a moment later, and may have the lock before.
            await new Promise((resolve) => setTimeout(resolve, 50));
          });
        } catch {
          // Of `work`, which is told below; or there is no lock to be had.
        }
        clear();
        return working ?? work();
      },
    }),
    ask: async (key, since, go) => {
      who = key.slice(0, key.lastIndexOf(' ') + 1);
      const path = pathOf(key);
      const other = heard.get(path);
      if (other?.key === key && other.at > since) return other.answer;
      // No two alike: of two tabs that asked together, one goes on, and not both or neither.
      const at = Date.now() - Math.random();
      asked.set(path, at);
      const answer = await go();
      try {
        channel?.postMessage({ key, at, answer });
      } catch {
        // Closed meanwhile.
      }
      return answer;
    },
    left: () => {
      who = '';
      heard.clear();
      asked.clear();
    },
    lifecycle: (client) => {
      const onChange = () => (isHidden() ? client.background() : client.foreground());
      for (const type of ['visibilitychange', 'online']) page.addEventListener?.(type, onChange);
      if (isHidden()) client.background();
      try {
        channel = open?.(`inlet-sdk:${participantKey(options)}:${options.publishableKey}`);
        if (channel)
          channel.onmessage = ({ data: { key, at, answer } }) => {
            if (!who || !key.startsWith(who)) return;
            const path = pathOf(key);
            heard.set(path, { key, at, answer });
            if (!(asked.get(path)! > at)) client.heard(path);
          };
      } catch {
        // No channel here: each tab asks for itself.
      }
      return () => {
        for (const type of ['visibilitychange', 'online']) page.removeEventListener?.(type, onChange);
        channel?.close();
      };
    },
  });
}

const placeOf = (local: Storage, prefix = 'inlet-sdk:'): SharedPlace => ({
  keys: () => Array.from({ length: local.length }, (_, at) => local.key(at)!).flatMap((name) => (name.startsWith(prefix) ? [name.slice(prefix.length)] : [])),
  getItem: (name: string) => local.getItem(prefix + name),
  setItem: (name: string, value: string) => local.setItem(prefix + name, value),
  removeItem: (name: string) => local.removeItem(prefix + name),
});
