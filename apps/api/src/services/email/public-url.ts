import type { AppContext } from '../../context.js';
import type { EmailDatabaseRow } from '../../db/schema.js';

/**
 * The public address of something of an email database: a file, and with later pieces a tracked link
 * or a page of 7.1. On its link domain once that was verified (EM-246), else on the deployment's.
 * Every public address is built here, so that one place decides the host. `path` begins with `/`.
 */
export function emailPublicUrl(ctx: AppContext, database: Pick<EmailDatabaseRow, 'linkDomain' | 'linkDomainVerifiedAt'>, path: string): string {
  const base = database.linkDomain && database.linkDomainVerifiedAt ? `https://${database.linkDomain}` : ctx.env.INLET_PUBLIC_URL.replace(/\/+$/, '');
  return `${base}${path}`;
}
