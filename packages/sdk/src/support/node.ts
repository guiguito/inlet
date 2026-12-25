import { release } from 'node:os';
import { nodeContext, serverRuntime } from '../context.js';
import type { SupportClient } from './client.js';
import { filesIn } from './files.js';
import { initWith } from './index.js';
import type { SupportInitOptions } from './types.js';

export * from './index.js';

export type NodeSupportInitOptions = SupportInitOptions & {
  /** Where the device's secret and the messages that wait live across runs, in a directory `support` of their own. */
  persistenceDir?: string;
  /** The operating system, instead of the kernel version Node reports on macOS. */
  os?: { name: string; version?: string };
};

/**
 * `inlet-sdk/support/node` (Customer Support SU-160, SU-165): a command-line tool, or a desktop application without
 * Electron. One person at a time uses it. A backend is not one: it writes for its users with a secret key, over
 * the API.
 */
export function init(options: NodeSupportInitOptions): SupportClient {
  const { persistenceDir, os, ...rest } = options;
  let kernel: string | undefined;
  let locale: string | undefined;
  try {
    if (!os) kernel = release();
    locale = Intl.DateTimeFormat().resolvedOptions().locale;
  } catch (error) {
    rest.debug?.('The operating system version or the locale could not be read; it is left out.', error);
  }
  if (!persistenceDir && !rest.store) rest.debug?.('Without persistenceDir everything is kept in memory: the next run cannot read what this one wrote.');
  const { store, ...kept } = persistenceDir ? filesIn(persistenceDir, rest.timeoutMs) : {};
  return initWith(
    { ...(store ? { store } : {}), ...rest },
    {
      ...kept,
      context: nodeContext({
        mode: 'device',
        runtime: serverRuntime(globalThis as Parameters<typeof serverRuntime>[0], process.versions),
        platform: process.platform,
        ...(kernel ? { release: kernel } : {}),
        ...(os ? { os } : {}),
        ...(locale ? { locale } : {}),
      }),
    },
  );
}
