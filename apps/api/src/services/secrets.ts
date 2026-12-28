import { and, eq, isNotNull } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { AppContext } from '../context.js';
import { emailConnections, emailWebhookEndpoints, supportWebhookEndpoints } from '../db/schema.js';
import { decryptSecret, encryptSecret, isUnderCurrentKey, SecretUnreadableError, type SecretPlace } from '../lib/secrets.js';

/**
 * Every column that holds a secret of `lib/secrets.ts`. A new one is added here, or a key
 * rotation would leave it under the key the operator is about to remove.
 */
type SecretColumn = { table: PgTable & { id: PgColumn }; field: string; column: PgColumn; name: Omit<SecretPlace, 'id'> };
const secretColumn = <T extends PgTable & { id: PgColumn }>(table: T, tableName: string, field: keyof T & string): SecretColumn => {
  const column = table[field] as PgColumn;
  return { table, field, column, name: { table: tableName, column: column.name } };
};

export const SECRET_COLUMNS = {
  connectionCredential: secretColumn(emailConnections, 'email_connections', 'credentialEncrypted'),
  connectionSigningSecret: secretColumn(emailConnections, 'email_connections', 'signingSecretEncrypted'),
  webhookSecret: secretColumn(emailWebhookEndpoints, 'email_webhook_endpoints', 'secretEncrypted'),
  webhookPreviousSecret: secretColumn(emailWebhookEndpoints, 'email_webhook_endpoints', 'previousSecretEncrypted'),
  supportWebhookSecret: secretColumn(supportWebhookEndpoints, 'support_webhook_endpoints', 'secretEncrypted'),
  supportWebhookPreviousSecret: secretColumn(supportWebhookEndpoints, 'support_webhook_endpoints', 'previousSecretEncrypted'),
} as const;

/** `sealSecret(ctx, 'connectionCredential', id, secret)`: the value to store in that column of that row. */
export function sealSecret(ctx: AppContext, column: keyof typeof SECRET_COLUMNS, id: string, secret: string): string {
  return encryptSecret(ctx.env.encryptionKeys, secret, { ...SECRET_COLUMNS[column].name, id });
}

export function openSecret(ctx: AppContext, column: keyof typeof SECRET_COLUMNS, id: string, stored: string): string {
  return decryptSecret(ctx.env.encryptionKeys, stored, { ...SECRET_COLUMNS[column].name, id });
}

/**
 * FD-035's rotation, at start: what the second key protects is encrypted again under the first.
 * Each row changes only if it still holds what was read, so a rotation that stopped goes on at the
 * next start. A secret no key opens is left as it is and logged by its place, so that a wrong key,
 * or none, costs a warning and not the secret.
 */
export async function rotateStoredSecrets(ctx: AppContext): Promise<{ rotated: number; unreadable: number }> {
  const keys = ctx.env.encryptionKeys;
  let rotated = 0;
  const unreadable: string[] = [];
  for (const { table, field, column, name } of Object.values(SECRET_COLUMNS)) {
    const rows = await ctx.db.select({ id: table.id, stored: column }).from(table).where(isNotNull(column));
    for (const row of rows as { id: string; stored: string }[]) {
      const place = { ...name, id: row.id };
      try {
        const secret = decryptSecret(keys, row.stored, place);
        if (isUnderCurrentKey(keys, row.stored)) continue;
        await ctx.db.update(table).set({ [field]: encryptSecret(keys, secret, place) }).where(and(eq(table.id, row.id), eq(column, row.stored)));
        rotated += 1;
      } catch (error) {
        if (!(error instanceof SecretUnreadableError)) throw error;
        unreadable.push(`${place.table}.${place.column} of ${place.id}`);
      }
    }
  }
  if (rotated > 0) ctx.log.info({ rotated }, 'stored secrets are now encrypted with the first key of INLET_ENCRYPTION_KEY; the second can be removed');
  if (unreadable.length > 0) ctx.log.warn({ unreadable }, 'some stored secrets cannot be read with INLET_ENCRYPTION_KEY; put back the key they were stored with, or enter them again');
  return { rotated, unreadable: unreadable.length };
}
