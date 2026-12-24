import type { AppContext } from '../../context.js';
import type { EmailConnectionRow } from '../../db/schema.js';
import { sha256 } from '../../lib/crypto.js';
import { openSecret } from '../secrets.js';
import type { Capabilities, ProviderAccount, ProviderClient, Reason } from './providers/contract.js';
import { adapterOf } from './providers/registry.js';
import { emailPublicUrl } from './public-url.js';

/** Between a connection's row and its adapter: its client, what it can do, and whether it can carry a stream. */

type Clients = Map<string, { made: string; client: ProviderClient }>;
/** By context, so that two applications of one process, as in tests, share nothing. */
const clients = new WeakMap<AppContext, Clients>();
const clientsOf = (ctx: AppContext): Clients => {
  let known = clients.get(ctx);
  if (!known) clients.set(ctx, (known = new Map()));
  return known;
};

export const CREDENTIAL_UNREADABLE: Reason = { code: 'credential_unreadable', message: 'The key of this deployment (INLET_ENCRYPTION_KEY) no longer opens this credential. Put the earlier key back, or enter the credential again.' };

/** EM-293. On the deployment's own address, which stays when a link domain changes. */
export const eventAddressOf = (ctx: AppContext, connectionId: string): string => emailPublicUrl(ctx, { linkDomain: null, linkDomainVerifiedAt: null }, `/v1/email-provider-events/${connectionId}`);

/** The settings and secrets of a connection, for its adapter. Throws `SecretUnreadableError`. */
export function accountOf(ctx: AppContext, connection: Pick<EmailConnectionRow, 'id' | 'settings' | 'credentialEncrypted' | 'signingSecretEncrypted'>): ProviderAccount {
  return {
    connectionId: connection.id,
    settings: connection.settings,
    credential: connection.credentialEncrypted ? (JSON.parse(openSecret(ctx, 'connectionCredential', connection.id, connection.credentialEncrypted)) as Record<string, string>) : {},
    signingSecret: connection.signingSecretEncrypted ? openSecret(ctx, 'connectionSigningSecret', connection.id, connection.signingSecretEncrypted) : null,
    eventAddress: eventAddressOf(ctx, connection.id),
  };
}

/** One client for a connection, kept until its settings or secrets change: it holds the sockets and, in the test one, its events. */
export function clientOf(ctx: AppContext, connection: EmailConnectionRow): ProviderClient {
  const known = clientsOf(ctx);
  const made = sha256(JSON.stringify([connection.provider, connection.settings, connection.credentialEncrypted, connection.signingSecretEncrypted]));
  const found = known.get(connection.id);
  if (found?.made === made) return found.client;
  const client = adapterOf(connection.provider).connect(accountOf(ctx, connection), ctx.env);
  found?.client.close?.();
  known.set(connection.id, { made, client });
  return client;
}

export const openClients = (ctx: AppContext): string[] => [...clientsOf(ctx).keys()];

export function closeClient(ctx: AppContext, connectionId: string): void {
  clientsOf(ctx).get(connectionId)?.client.close?.();
  clientsOf(ctx).delete(connectionId);
}

/** EM-212: what the last check found, or what the adapter assumes before one. */
export const capabilitiesOf = (connection: Pick<EmailConnectionRow, 'capabilities' | 'provider'>): Capabilities =>
  'batch' in connection.capabilities ? (connection.capabilities as Capabilities) : adapterOf(connection.provider).assumed;

export const isSimulated = (connection: Pick<EmailConnectionRow, 'provider'>): boolean => adapterOf(connection.provider).simulated === true;

/** EM-203, EM-215: why a connection carries neither the marketing nor the service stream; empty when it may. */
export function bulkObstacles(record: Capabilities): Reason[] {
  const found: Reason[] = [];
  if (record.events.arrive === 'none' || record.events.proof === null) {
    found.push({ code: 'no_events', message: 'No event can arrive on this connection, so nobody would know about bounces and complaints. Set up its events first.' });
  }
  if (record.tracking.state === 'on') found.push({ code: 'provider_tracking', message: 'The provider tracks opens or clicks, or adds its own unsubscribe link. That would track people who did not agree and rewrite unsubscribe links. Turn it off at the provider, then check again.' });
  if (record.tracking.state === 'unverified') found.push({ code: 'provider_tracking_unverified', message: 'Inlet cannot tell whether the provider tracks opens and clicks. Give it a credential that can read it, or confirm in the settings of the connection that it is off.' });
  if (!record.keepsUnsubscribeHeaders) found.push({ code: 'unsubscribe_headers', message: 'The provider replaces the unsubscribe headers that every marketing message must carry.' });
  return found;
}

/** EM-207: ten seconds, and no longer than the worker lives. */
const CALL_LIMIT_MS = 10_000;
export const callSignal = (stopping?: AbortSignal): AbortSignal => (stopping ? AbortSignal.any([AbortSignal.timeout(CALL_LIMIT_MS), stopping]) : AbortSignal.timeout(CALL_LIMIT_MS));

/** What a log line may hold of an adapter's error: its message may quote an address, a body or a credential. */
export const errorName = (error: unknown): string => {
  const { name, code } = error as { name?: string; code?: unknown };
  return [name ?? typeof error, code].filter((part) => typeof part === 'string').join(' ');
};
