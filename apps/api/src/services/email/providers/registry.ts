import type { ProviderAdapter } from './contract.js';
import { resendAdapter } from './resend.js';
import { sesAdapter } from './ses.js';
import { testAdapter } from './test.js';

/**
 * EM-216: the providers, one line each. The key is what `email_connections.provider` holds.
 * A `Map`, so that a test can add a fake provider of its own.
 */
export const adapters = new Map<string, ProviderAdapter>([['test', testAdapter], ['ses', sesAdapter], ['resend', resendAdapter]]);

export function adapterOf(provider: string): ProviderAdapter {
  const adapter = adapters.get(provider);
  if (!adapter) throw new Error(`No adapter is registered for the provider ${provider}.`);
  return adapter;
}
