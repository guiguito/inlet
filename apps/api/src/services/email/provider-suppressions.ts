import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailConnections, emailDatabases, emailOptOuts, emailSuppressions, type EmailConnectionRow, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { findConnection, refusedByProvider } from './connections.js';
import { contactTransaction } from './contacts-transaction.js';
import { isHeld } from './hold.js';
import { callSignal, clientOf, errorName, isSimulated } from './provider-clients.js';
import { ProviderRefusal } from './providers/contract.js';
import { adapters } from './providers/registry.js';
import { addressHash, assertLiftable, isSuppressedFor, liftSuppression, notSuppressed, suppressAddress, type LiftInput, type SuppressionReason } from './suppressions.js';

/**
 * The suppression lists of the providers (EM-236). Each is of a whole account, which may serve other applications: an address
 * this email database has nothing to do with is refused here by its keyed hash, and never written down.
 */

const DAY_MS = 24 * 3_600_000;
const AFTER_FAILURE_MS = 3_600_000;
/** Read again besides what is new, since the clocks and the indexes of a provider are not ours. */
const OVERLAP_MS = DAY_MS;

/** So often is a list that is due looked for while others are read. */
export const suppressionTimings = { lookAgainMs: 20_000 };
const READ_AT_ONCE = 5;

type Entry = { address: NormalizedAddress; hash: string; reason: 'hard_bounce' | 'complaint'; enteredAt: Date };
export type ListReading = { entries: number; added: number; byHashOnly: number };

const underWay = new Set<string>();

/**
 * One list, whole or what was entered since the last reading. A provider that refuses is asked again tomorrow, one that does
 * not answer in an hour; the connection says why.
 */
export async function readSuppressionList(ctx: AppContext, connectionId: string, stopping: AbortSignal): Promise<ListReading | null> {
  if (underWay.has(connectionId)) return null;
  underWay.add(connectionId);
  try {
    const [found] = await ctx.db.select({ connection: emailConnections, database: emailDatabases }).from(emailConnections).innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId)).where(eq(emailConnections.id, connectionId));
    if (!found) return null;
    const { connection, database } = found;
    const begun = new Date();
    const whole = connection.suppressionsNextAt === null;
    const since = whole || connection.suppressionsReadAt === null ? undefined : new Date(connection.suppressionsReadAt.getTime() - OVERLAP_MS);
    const reading: ListReading = { entries: 0, added: 0, byHashOnly: 0 };
    // One asked for whole while this one ran stays asked for.
    const next = (inMs: number) => {
      const at = sql`${new Date(Date.now() + inMs).toISOString()}::timestamptz`;
      return whole ? at : sql`case when ${emailConnections.suppressionsNextAt} is null then null else ${at} end`;
    };
    try {
      const list = clientOf(ctx, connection).suppressions?.list(stopping, since);
      if (list) for await (const page of list) await takeIn(ctx, database, connection, page, reading);
    } catch (error) {
      if (stopping.aborted) return null;
      if ((error as { code?: unknown }).code === 'email_database_not_found') return null;
      ctx.log.warn({ error: errorName(error), connectionId }, 'the suppression list of a mail provider could not be read');
      const refused = error instanceof ProviderRefusal;
      await ctx.db.update(emailConnections).set({ suppressionsProblem: refused ? error.message : 'The provider did not answer. Its list is read again in an hour.', suppressionsNextAt: next(refused ? DAY_MS : AFTER_FAILURE_MS) }).where(eq(emailConnections.id, connectionId));
      return null;
    }
    await ctx.db.transaction(async (tx) => {
      const [row] = await tx.update(emailConnections).set({ suppressionsReadAt: begun, suppressionsProblem: null, suppressionsNextAt: next(DAY_MS) }).where(eq(emailConnections.id, connectionId)).returning({ id: emailConnections.id });
      if (row && reading.added > 0) await recordEmailActivity(tx, { databaseId: database.id, kind: 'provider_suppressions_read', principal: null, subjectId: connectionId, details: reading });
    });
    return reading;
  } finally {
    underWay.delete(connectionId);
  }
}

async function takeIn(ctx: AppContext, database: EmailDatabaseRow, connection: EmailConnectionRow, page: readonly { address: string; reason: string | null; enteredAt: Date | null }[], reading: ListReading): Promise<void> {
  reading.entries += page.length;
  const entries = page.flatMap(({ address: given, reason, enteredAt }): Entry[] => {
    // What somebody put there by hand is a decision about another application, or none we know the reason of.
    const address = reason === 'hard_bounce' || reason === 'complaint' ? normalizeAddress(given) : null;
    // One without a date is as old as can be: it never undoes a lift.
    return address ? [{ address, hash: addressHash(database, address), reason: reason as Entry['reason'], enteredAt: enteredAt ?? new Date(0) }] : [];
  });
  if (entries.length === 0) return;
  const hashes = entries.map(({ hash }) => hash);
  const stopped = await ctx.db.select({ hash: emailOptOuts.addressHash, subject: emailOptOuts.subject }).from(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, database.id), inArray(emailOptOuts.addressHash, hashes)));
  const known = new Set(stopped.map(({ hash, subject }) => `${hash} ${subject}`));
  const fresh = entries.filter(({ hash, reason }) => !known.has(`${hash} ${reason}`));
  if (fresh.length === 0) return;

  const keys = sql`${sql.param(fresh.map(({ address }) => address.key))}::text[]`;
  const ours = sql`${sql.param(fresh.map(({ hash }) => hash))}::text[]`;
  const met = await ctx.db.execute<{ who: string }>(sql`
    select address_hash as who from email_contacts where email_database_id = ${database.id} and address_hash = any(${ours})
    union select unnest(former_address_hashes) from email_contacts where email_database_id = ${database.id} and former_address_hashes <> '{}' and former_address_hashes && ${ours}
    union select address_normalized from email_suppressions where email_database_id = ${database.id} and address_normalized = any(${keys})
    union select address_normalized from email_messages where address_normalized = any(${keys}) and email_database_id = ${database.id}`);
  const people = new Set(met.rows.map(({ who }) => who));
  const strangers: Entry[] = [];
  for (const entry of fresh) {
    if (!people.has(entry.hash) && !people.has(entry.address.key)) strangers.push(entry);
    else if (await contactTransaction(ctx, (tx) => suppressAddress(tx, database, { address: entry.address, reason: entry.reason, source: 'provider', connectionId: connection.id, enteredAt: entry.enteredAt }))) reading.added += 1;
  }
  if (strangers.length === 0) return;
  const kept = await ctx.db.insert(emailOptOuts).values(strangers.map(({ hash, reason }) => ({ emailDatabaseId: database.id, addressHash: hash, subject: reason, source: 'provider' as const }))).onConflictDoNothing().returning({ subject: emailOptOuts.subject });
  reading.added += kept.length;
  reading.byHashOnly += kept.length;
}

/** The worker's pass: a new connection at once, the others each day. A list of 200,000 may take half an hour, which holds back none that comes meanwhile. */
export async function readDueSuppressions(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const providers = [...adapters].filter(([, adapter]) => !adapter.simulated).map(([provider]) => provider);
  const stopped = new AbortController();
  const watch = setInterval(() => stopping() && stopped.abort(), 200);
  const running = new Map<string, Promise<unknown>>();
  /** When each was begun: one that could not even say that it failed is not asked for without a pause. */
  const begun = new Map<string, number>();
  let read = 0;
  try {
    while (!stopping()) {
      for (const [id, at] of begun) if (Date.now() - at >= suppressionTimings.lookAgainMs && !running.has(id)) begun.delete(id);
      const due = running.size >= READ_AT_ONCE ? [] : await ctx.db
        .select({ id: emailConnections.id })
        .from(emailConnections)
        .innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId))
        .where(and(inArray(emailConnections.provider, providers), notInArray(emailConnections.id, [...begun.keys()]), sql`coalesce(${emailConnections.suppressionsNextAt}, 'epoch') <= now()`))
        .limit(READ_AT_ONCE - running.size);
      for (const { id } of due) {
        begun.set(id, Date.now());
        running.set(id, readSuppressionList(ctx, id, stopped.signal).catch((error: unknown) => ctx.log.error({ err: error, connectionId: id }, 'the suppression list of a mail provider could not be taken in')).finally(() => running.delete(id)));
      }
      read += due.length;
      if (running.size === 0) break;
      await Promise.race([...running.values(), sleep(suppressionTimings.lookAgainMs, undefined, { ref: false })]);
    }
    await Promise.all(running.values());
  } finally {
    clearInterval(watch);
  }
  return read;
}

/** EM-056: the whole list again, by the next pass of the worker. `suppressionList` of the connection says when it was read. */
export async function askForSuppressions(ctx: AppContext, database: EmailDatabaseRow, connectionId: string): Promise<void> {
  const connection = await findConnection(ctx.db, database.id, connectionId);
  if (isSimulated(connection)) throw apiError('validation_failed', 'The test connection has no suppression list.');
  await ctx.db.update(emailConnections).set({ suppressionsNextAt: null, suppressionsProblem: null }).where(eq(emailConnections.id, connectionId));
}

/** Known by nothing but a hash, because a provider's list holds it. */
async function heldByListAlone(ctx: AppContext, database: EmailDatabaseRow, address: NormalizedAddress, reason: SuppressionReason): Promise<boolean> {
  const found = await ctx.db.execute(sql`
    select 1 from email_opt_outs o where o.email_database_id = ${database.id} and o.address_hash = ${addressHash(database, address)} and o.subject = ${reason} and o.source = 'provider'
      and not exists (select 1 from email_suppressions s where s.email_database_id = o.email_database_id and s.address_normalized = ${address.key} and s.reason = ${reason}::inlet_email_suppression_reason and s.lifted_at is null)`);
  return found.rows.length > 0;
}

/**
 * EM-236, EM-055: the one thing Inlet writes to a provider's list. From every connection that has one, since the entry may be on
 * any of them; an entry that is not there is what was asked for. The first refusal stops it, before anything is lifted here.
 */
async function removeAtProviders(ctx: AppContext, database: EmailDatabaseRow, address: NormalizedAddress): Promise<string[]> {
  const removed: string[] = [];
  const connections = await ctx.db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, database.id));
  for (const connection of connections) {
    if (isSimulated(connection)) continue;
    try {
      const { suppressions } = clientOf(ctx, connection);
      if (!suppressions) continue;
      await suppressions.remove(address.address, callSignal());
      removed.push(connection.name);
    } catch (error) {
      try {
        refusedByProvider(error);
      } catch (refusal) {
        throw apiError('provider_refused', `Nothing was lifted here. ${connection.name}: ${(refusal as { code?: unknown }).code === 'provider_refused' ? (refusal as Error).message : 'the provider could not be asked.'}`);
      }
    }
  }
  return removed;
}


/**
 * EM-055: lifts a reason here and, when asked, removes the entry at the provider first. One known by its hash alone leaves no
 * trace of its lift, and the provider refuses the address as well: then the question has to be answered.
 */
export async function liftEverywhere(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: LiftInput & { atProvider?: boolean | undefined }) {
  const address = assertLiftable(input);
  const { reason, atProvider } = input;
  if (atProvider === true && isHeld(ctx, database)) throw apiError('sending_state_conflict', 'This email database was restored from a backup and is held: nothing is written to your mail provider until an Admin releases it. Lift the address here alone, or after the release.');
  if (!(await isSuppressedFor(ctx.db, database, address, reason))) throw notSuppressed(reason);
  if (atProvider === undefined && (await heldByListAlone(ctx, database, address, reason))) {
    throw apiError('validation_failed', 'This address is suppressed because the list of your mail provider holds it. Lifted here alone, the provider still refuses it, and the next reading of its list may bring it back. Pass atProvider=true to remove it there too, or false if you did it yourself.', [{ path: 'atProvider', code: 'required', message: 'Pass true or false.' }]);
  }
  const removedAt = atProvider === true ? await removeAtProviders(ctx, database, address) : [];
  const inForce = await liftSuppression(ctx, database, principal, input);
  if (removedAt.length > 0) await ctx.db.update(emailSuppressions).set({ providerEntryRemovedAt: new Date() }).where(and(eq(emailSuppressions.emailDatabaseId, database.id), eq(emailSuppressions.addressNormalized, address.key), eq(emailSuppressions.reason, reason), isNotNull(emailSuppressions.liftedAt)));
  return { inForce, removedAtProvider: removedAt };
}
