import { and, eq, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailKeyReach, type EmailDatabaseRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { effectiveEmailKeyLimits } from './databases.js';
import { nextUtcDay } from './delivery.js';
import { keyNearCeiling } from './notices.js';

/**
 * EM-079: how many different addresses a key may write to in a day (UTC). An address counts once a day.
 * Critical messages use the same ceiling while there is room, and past it a further one of their own, since
 * a security alert cannot wait for tomorrow and a leaked key must still stop somewhere.
 *
 * The rows say who was reached; how many is counted once for each key, day and process and kept up to
 * date in memory, because counting a million rows for each message would cost more than sending it.
 * ponytail: a message whose transaction fails leaves the figure one too high; it is counted again once the
 * ceiling is reached and nobody was added for ten seconds. A second instance would let through as many again.
 */

type Purpose = 'message' | 'critical';
const reached = new Map<string, { addresses: number; countedAt: number }>();
const RECOUNT_MS = 10_000;
export const forgetReach = (): void => reached.clear();

/** EM-079: when the team is told. */
const NOTICE = { message: 0.8, critical: 0.5 } as const;

export async function countKeyReach(ctx: AppContext, tx: Db, database: EmailDatabaseRow, credentialId: string, addressHash: string, critical: boolean): Promise<void> {
  const limits = effectiveEmailKeyLimits(database, ctx.env.limits);
  const ceilings = { message: limits.addressesPerDay, critical: limits.criticalAddressesPerDay };
  const day = new Date().toISOString().slice(0, 10);
  const mine = and(eq(emailKeyReach.emailDatabaseId, database.id), eq(emailKeyReach.day, day), eq(emailKeyReach.credentialId, credentialId));
  const already = await tx.select({ purpose: emailKeyReach.purpose }).from(emailKeyReach).where(and(mine, eq(emailKeyReach.addressHash, addressHash)));
  if (already.some(({ purpose }) => purpose === 'message' || (critical && purpose === 'critical'))) return;

  const count = async (purpose: Purpose) => {
    const key = `${day} ${database.id} ${credentialId} ${purpose}`;
    let known = reached.get(key);
    if (!known || (known.addresses >= ceilings[purpose] && Date.now() - known.countedAt > RECOUNT_MS)) {
      const addresses = await tx.$count(emailKeyReach, and(mine, eq(emailKeyReach.purpose, purpose)));
      // Another request may have counted meanwhile, and added its own since.
      if (!known) known = reached.get(key);
      if (known) known.addresses = Math.max(addresses, known.countedAt > Date.now() - RECOUNT_MS ? known.addresses : 0);
      else {
        if (reached.size > 10_000) reached.clear();
        reached.set(key, (known = { addresses, countedAt: Date.now() }));
      }
      known.countedAt = Date.now();
    }
    return known;
  };

  for (const purpose of critical ? (['message', 'critical'] as const) : (['message'] as const)) {
    const known = await count(purpose);
    if (known.addresses >= ceilings[purpose]) continue;
    known.addresses += 1;
    // Counting again waits until this one is committed, or it would be forgotten and leave room for another.
    known.countedAt = Date.now();
    await tx.insert(emailKeyReach).values({ emailDatabaseId: database.id, day, purpose, credentialId, addressHash }).onConflictDoNothing();
    if (known.addresses >= ceilings[purpose] * NOTICE[purpose]) await keyNearCeiling(tx, { databaseId: database.id, credentialId }, { purpose, reached: known.addresses, ceiling: ceilings[purpose] });
    return;
  }
  const ceiling = critical ? ceilings.message + ceilings.critical : ceilings.message;
  throw new ApiError(
    'rate_limit_exceeded',
    `This key has written to ${ceiling.toLocaleString('en-US')} different addresses today, ${critical ? 'the most it may with critical messages included' : 'the most it may'} (keyLimits.${critical ? 'criticalAddressesPerDay' : 'addressesPerDay'}). The count starts again at midnight UTC. A signed-in Admin can raise it in Settings, Keys and agents.`,
    [{ path: critical ? 'keyLimits.criticalAddressesPerDay' : 'keyLimits.addressesPerDay', code: 'ceiling_reached', message: `${ceiling.toLocaleString('en-US')} addresses a day` }],
    { retryAfterSeconds: Math.ceil((nextUtcDay().getTime() - Date.now()) / 1000) },
  );
}

/** Two days later nobody asks about them any more, nor after one about a confirmation whose contact is gone (EM-035). */
export async function forgetOldReach(db: Db): Promise<void> {
  await db.execute(sql`delete from email_key_reach where day < (now() at time zone 'utc')::date - 1`);
  await db.execute(sql`delete from email_confirmations_sent where sent_at < now() - interval '1 day'`);
}
