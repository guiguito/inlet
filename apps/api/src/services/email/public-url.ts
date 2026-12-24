import type { AppContext } from '../../context.js';
import type { EmailDatabaseRow } from '../../db/schema.js';

/** Whether a reader's mail client could open an address of this host: encrypted, and not of a private network. */
export function readersCanOpen(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  return protocol === 'https:' && hostname.includes('.') && !/\.(?:localhost|local|internal|test)$/.test(hostname) && !/^(?:0|127|10)\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(hostname);
}

/** The deployment's own, without a link domain. */
export const ownAddress = (ctx: AppContext): string => ctx.env.INLET_PUBLIC_URL.replace(/\/+$/, '');

/**
 * The public address of something of an email database: a file, a tracked link or a page of 7.1. On its link domain while that
 * is in use (EM-246), else on the deployment's. Every public address is built here, so that one place decides the host. `path` begins with `/`.
 */
export function emailPublicUrl(ctx: AppContext, database: Pick<EmailDatabaseRow, 'linkDomain' | 'linkDomainVerifiedAt'>, path: string): string {
  // One the operator has taken off the list is no longer known to lead here.
  const ours = database.linkDomain !== null && database.linkDomainVerifiedAt !== null && ctx.env.linkDomains.includes(database.linkDomain);
  return `${ours ? `https://${database.linkDomain}` : ownAddress(ctx)}${path}`;
}
