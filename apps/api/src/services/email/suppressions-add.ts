import { sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { EmailDatabaseRow } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { requestProof } from './consent.js';
import { contactTransaction, lockAddress } from './contacts-transaction.js';
import { recordLeftEverything } from './subscriptions.js';
import { addressHash, optOutsOf, readAddress, suppressAddress, type SuppressionReason } from './suppressions.js';

/**
 * EM-055: an address the team stops writing to. `unsubscribed_all` is what the person asked for and
 * the team records (EM-031): it ends every subscription of the contact, as leaving everything does.
 */
export async function addSuppression(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: { address: string; reason: 'manual' | 'unsubscribed_all'; note?: string | undefined }): Promise<{ added: boolean; inForce: SuppressionReason }> {
  const { reason, note } = input;
  const address = readAddress(input.address);
  const hash = addressHash(database, address);
  const proof = requestProof(principal);
  return contactTransaction(ctx, async (tx) => {
    await lockAddress(tx, hash);
    const before = await tx.execute(sql`select 1 from email_opt_outs where email_database_id = ${database.id} and address_hash = ${hash} and subject = ${reason}`);
    if (reason === 'unsubscribed_all') await recordLeftEverything(tx, database, address, proof, note);
    else await suppressAddress(tx, database, { address, reason, source: proof.source, actor: proof.actor, note: note ?? null });
    return { added: before.rows.length === 0, inForce: (await optOutsOf(tx, database.id, hash)).reason! };
  });
}
