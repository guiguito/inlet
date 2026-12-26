import { createHmac } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailOptOuts, emailSuppressions, emailSuppressionReasonEnum, type EmailContactRow, type EmailDatabaseRow, type EmailMessageRow, type EmailSuppressionRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { recordEmailActivity } from './activity.js';
import type { EmailSource, Proof } from './consent.js';
import { announce, contactTransaction, lockAddress } from './contacts-transaction.js';

/**
 * Suppressions and opt-outs (EM-050 to EM-057), and the one answer to "may this address receive
 * this". An opt-out is written with every suppression and every unsubscribe and removed with the
 * lift or the return, so `email_opt_outs` alone says what stops an address, contact or not, erased
 * or not; `email_suppressions` keeps what people read: when, why, by whom.
 */

export type SuppressionReason = EmailSuppressionRow['reason'];
/** Strongest first (EM-053). */
export const SUPPRESSION_REASONS = emailSuppressionReasonEnum.enumValues;
const isReason = (value: string): value is SuppressionReason => (SUPPRESSION_REASONS as readonly string[]).includes(value);

/** EM-057: what remains of an address once it is deleted. The only place that computes it. */
export function addressHash(database: Pick<EmailDatabaseRow, 'signingSecret'>, address: Pick<NormalizedAddress, 'key'>): string {
  return createHmac('sha256', database.signingSecret).update(`address:${address.key}`).digest('base64url');
}

/** EM-011, or `invalid_email_address`. The refusal does not repeat what was typed. */
export function readAddress(input: string): NormalizedAddress {
  const address = normalizeAddress(input);
  if (!address) throw apiError('invalid_email_address', 'That is not an email address Inlet can write to. Give one such as ada@example.com, without accents or quotes before the @.');
  return address;
}

/**
 * The contact of an address, else those whose address it was (EM-023), with `alsoId` whatever its
 * address; their rows locked. Once somebody else holds the address, what comes for it is theirs.
 * The caller holds the address.
 */
export async function lockHolders(tx: Db, databaseId: string, hash: string, alsoId?: string): Promise<EmailContactRow[]> {
  const found = await tx
    .select()
    .from(emailContacts)
    .where(alsoId === undefined ? heldAddress(databaseId, hash) : sql`(${emailContacts.id} = ${alsoId} and ${emailContacts.emailDatabaseId} = ${databaseId}) or ${heldAddress(databaseId, hash)}`)
    .orderBy(emailContacts.id)
    .for('update');
  const held = found.some((contact) => contact.addressHash === hash);
  return found.filter((contact) => contact.id === alsoId || contact.addressHash === hash || !held);
}

/** Contacts who have this address, or had it. */
export const heldAddress = (databaseId: string, hash: string): SQL =>
  sql`(${emailContacts.emailDatabaseId} = ${databaseId} and (${emailContacts.addressHash} = ${hash} or (${emailContacts.formerAddressHashes} <> '{}' and ${emailContacts.formerAddressHashes} @> array[${hash}]::text[])))`;

/** What an address left or is suppressed for: list IDs and reasons. */
export async function optOutsOf(tx: Db, databaseId: string, hash: string): Promise<{ lists: Set<string>; reason: SuppressionReason | null }> {
  const rows = await tx.select({ subject: emailOptOuts.subject }).from(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, databaseId), eq(emailOptOuts.addressHash, hash)));
  const subjects = new Set(rows.map((row) => row.subject));
  return { lists: new Set([...subjects].filter((subject) => !isReason(subject))), reason: SUPPRESSION_REASONS.find((reason) => subjects.has(reason)) ?? null };
}

// --- Suppressing ------------------------------------------------------------

export type SuppressionInput = {
  address: NormalizedAddress;
  reason: SuppressionReason;
  source: EmailSource;
  note?: string | null;
  messageId?: string;
  connectionId?: string;
  /** Left out when no user and no key asked for it. */
  actor?: Proof['actor'];
  /** EM-236: when a provider's list says so. An entry older than a lift is not added again. */
  enteredAt?: Date;
};

/**
 * EM-052, EM-055, EM-236: one more reason not to write to an address. A reason in force keeps its
 * time and source; a lifted one comes back. A complaint or a manual suppression of a former address
 * follows the contact to its present one, as when it changed (EM-023); a hard bounce does not, nor
 * does an entry a provider's list still holds and Inlet knew, which may have been lifted there since.
 * Changes no subscription, so `unsubscribed_all` is `recordLeftEverything`'s. Answers whether the
 * address was not yet suppressed for this reason.
 */
export async function suppressAddress(tx: Db, database: EmailDatabaseRow, input: SuppressionInput & { reason: Exclude<SuppressionReason, 'unsubscribed_all'> }): Promise<boolean> {
  const hash = addressHash(database, input.address);
  await lockAddress(tx, hash);
  const holders = await lockHolders(tx, database.id, hash);
  const added = await writeSuppression(tx, database, input, hash, holders.some((contact) => contact.addressHash === hash));
  if (input.reason !== 'hard_bounce' && (added || !input.enteredAt)) {
    for (const contact of holders.filter((holder) => holder.addressHash !== hash)) {
      await writeSuppression(tx, database, { ...input, address: { address: contact.address, key: contact.addressNormalized } }, contact.addressHash, true);
    }
  }
  return added;
}

/** The row and its opt-out, for one address. The caller holds the contact of that address, or the address when it has none. */
export async function writeSuppression(tx: Db, database: EmailDatabaseRow, input: SuppressionInput, hash: string, isContact: boolean): Promise<boolean> {
  const history = await tx
    .select({ reason: emailSuppressions.reason, liftedAt: emailSuppressions.liftedAt })
    .from(emailSuppressions)
    .where(and(eq(emailSuppressions.emailDatabaseId, database.id), eq(emailSuppressions.addressNormalized, input.address.key)));
  const known = history.find((row) => row.reason === input.reason);
  if (known?.liftedAt && input.enteredAt && input.enteredAt <= known.liftedAt) return false;

  const before = await optOutsOf(tx, database.id, hash);
  const optedOut = await tx.insert(emailOptOuts).values({ emailDatabaseId: database.id, addressHash: hash, subject: input.reason, source: input.source }).onConflictDoNothing().returning({ subject: emailOptOuts.subject });
  // EM-057: what a provider says of an address known by its hash alone never stores the address again.
  const erased = !isContact && history.length === 0 && (before.lists.size > 0 || before.reason !== null) && (input.source === 'provider' || input.source === 'bounce' || input.source === 'complaint');
  if (erased || (known && !known.liftedAt)) return optedOut.length > 0;

  await putInForce(tx, [
    {
      emailDatabaseId: database.id,
      address: input.address.address,
      addressNormalized: input.address.key,
      addressHash: hash,
      reason: input.reason,
      note: input.note ?? null,
      source: input.source,
      messageId: input.messageId ?? null,
      connectionId: input.connectionId ?? null,
      actorUserId: input.actor?.userId ?? null,
      actorCredentialId: input.actor?.credentialId ?? null,
      createdAt: new Date(),
    },
  ]);
  const [contact] = isContact ? await tx.select({ id: emailContacts.id, userId: emailContacts.userId }).from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), eq(emailContacts.addressNormalized, input.address.key))) : [];
  announce(tx, database.id, {
    event: 'contact.suppressed', occurredAt: new Date(), person: { contactId: contact?.id ?? null, address: input.address.address, addressKey: input.address.key, userId: contact?.userId ?? null },
    data: { reason: input.reason, source: input.source, messageId: input.messageId ?? null },
  });
  return true;
}

/** Of two for one reason, the one in force keeps its time and source; one that was lifted comes back with those given. */
export async function putInForce(tx: Db, rows: (typeof emailSuppressions.$inferInsert)[]): Promise<void> {
  if (rows.length === 0) return;
  const given = (column: AnyPgColumn) => sql`excluded.${sql.identifier(column.name)}`;
  const { note, source, messageId, connectionId, actorUserId, actorCredentialId, createdAt } = emailSuppressions;
  await tx
    .insert(emailSuppressions)
    .values(rows)
    .onConflictDoUpdate({
      target: [emailSuppressions.emailDatabaseId, emailSuppressions.addressNormalized, emailSuppressions.reason],
      set: {
        note: given(note), source: given(source), messageId: given(messageId), connectionId: given(connectionId), actorUserId: given(actorUserId), actorCredentialId: given(actorCredentialId), createdAt: given(createdAt),
        liftedAt: null, liftedByUserId: null, liftedByCredentialId: null, providerEntryRemovedAt: null,
      },
      setWhere: isNotNull(emailSuppressions.liftedAt),
    });
}

/** Ends one reason and forgets its opt-out. The caller holds what `writeSuppression` asks for. */
export async function endSuppression(tx: Db, databaseId: string, address: { key: string; hash: string }, reason: SuppressionReason, by: Proof['actor']): Promise<boolean> {
  const lifted = await tx
    .update(emailSuppressions)
    .set({ liftedAt: new Date(), liftedByUserId: by.userId, liftedByCredentialId: by.credentialId })
    .where(and(eq(emailSuppressions.emailDatabaseId, databaseId), eq(emailSuppressions.addressNormalized, address.key), eq(emailSuppressions.reason, reason), isNull(emailSuppressions.liftedAt)))
    .returning({ reason: emailSuppressions.reason });
  const forgotten = await tx
    .delete(emailOptOuts)
    .where(and(eq(emailOptOuts.emailDatabaseId, databaseId), eq(emailOptOuts.addressHash, address.hash), eq(emailOptOuts.subject, reason)))
    .returning({ subject: emailOptOuts.subject });
  return lifted.length > 0 || forgotten.length > 0;
}

export type LiftInput = { address: string; reason: SuppressionReason; confirm?: string | undefined };

/** What a lift asks of the person, before anything is touched. Answers the address. */
export function assertLiftable(input: LiftInput): NormalizedAddress {
  const address = readAddress(input.address);
  if (input.reason === 'unsubscribed_all') {
    throw apiError('contact_unsubscribed', 'This person left everything. Only they can return, from their preference centre or by confirming.');
  }
  if ((input.reason === 'hard_bounce' || input.reason === 'complaint') && normalizeAddress(input.confirm ?? '')?.key !== address.key) {
    throw apiError(
      'confirmation_mismatch',
      input.reason === 'hard_bounce'
        ? 'This address refused mail for good. Writing to it again harms your reputation unless its mailbox was repaired. To lift it, repeat the address as `confirm`.'
        : 'This person reported a message as spam. Writing to them again harms your reputation unless they asked for it. To lift it, repeat the address as `confirm`.',
    );
  }
  return address;
}

export const notSuppressed = (reason: SuppressionReason) => apiError('not_found', `That address is not suppressed for the reason ${reason}.`);

/** By its hash, contact or not. */
export async function isSuppressedFor(db: Db, database: EmailDatabaseRow, address: NormalizedAddress, reason: SuppressionReason): Promise<boolean> {
  const found = await db.select({ subject: emailOptOuts.subject }).from(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, database.id), eq(emailOptOuts.addressHash, addressHash(database, address)), eq(emailOptOuts.subject, reason)));
  return found.length > 0;
}

/**
 * EM-055: an Admin lifts one reason. The caller has checked the role. It works for an address known
 * by its hash alone, after an erasure. Answers the reason that stays in force. `liftEverywhere`
 * (`provider-suppressions.ts`) also asks the provider.
 */
export async function liftSuppression(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: LiftInput): Promise<SuppressionReason | null> {
  const address = assertLiftable(input);
  return contactTransaction(ctx, async (tx) => {
    const hash = addressHash(database, address);
    await lockAddress(tx, hash);
    await lockHolders(tx, database.id, hash);
    if (!(await endSuppression(tx, database.id, { key: address.key, hash }, input.reason, actorOf(principal)))) throw notSuppressed(input.reason);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'suppression_lifted', principal, details: { reason: input.reason } });
    return (await optOutsOf(tx, database.id, hash)).reason;
  });
}

// --- May this address receive this? -----------------------------------------

/** EM-091's reasons for a skipped message, and the suppression behind the first. */
export type Refusal = { reason: 'suppressed'; suppression: SuppressionReason } | { reason: 'not_subscribed' | 'marketing_paused' | 'contact_deleted' | 'frequency_cap' };

/** Reads what `refusalSql` answered. */
export function readRefusal(code: string | null): Refusal | null {
  if (code === null) return null;
  return isReason(code) ? { reason: 'suppressed', suppression: code } : { reason: code as Exclude<Refusal['reason'], 'suppressed'> };
}

/**
 * EM-051, EM-054, EM-057, EM-228: null when it may leave now, else why not, as one SQL expression
 * over whatever rows the caller joins. Each part is a column or a value: `contactId` null when the
 * contact is gone, `addressHash` that of the address the message goes to, which for marketing and
 * service is the contact's present one. It never says `frequency_cap`, which is asked apart, holding the contacts (`cap.ts`).
 *
 * `s.list_id || ''` keeps PostgreSQL from the index of lists. Of a list it has no statistics of, as after an import, it expects one row, and read the
 * whole list for each person of it: 100,000 were not counted in 20 seconds (DECISIONS 39.20). Somebody is on a few lists, found by their own index.
 */
export function refusalSql(message: { databaseId: SQL | string; addressHash: SQL; contactId: SQL; pausedUntil: SQL; stream: SQL; critical: SQL; listId: SQL }): SQL<string | null> {
  const { databaseId, addressHash: hash, contactId, pausedUntil, stream, critical, listId } = message;
  const optOut = (subject: SQL) => sql`exists (select 1 from email_opt_outs o where o.email_database_id = ${databaseId} and o.address_hash = ${hash} and o.subject = ${subject})`;
  return sql<string | null>`(case
    when ${hash} is null then 'contact_deleted'
    when ${optOut(sql`'hard_bounce'`)} then 'hard_bounce'
    when not (${critical} and ${stream} = 'transactional') and ${optOut(sql`'complaint'`)} then 'complaint'
    when not (${critical} and ${stream} = 'transactional') and ${optOut(sql`'manual'`)} then 'manual'
    when ${stream} = 'transactional' then null
    when ${contactId} is null then 'contact_deleted'
    when ${optOut(sql`'unsubscribed_all'`)} then 'unsubscribed_all'
    when ${stream} = 'service' then null
    when ${optOut(listId)} or not exists (select 1 from email_subscriptions s where s.contact_id = ${contactId} and s.list_id || '' = ${listId} and s.state = 'subscribed') then 'not_subscribed'
    when ${pausedUntil} > now() then 'marketing_paused'
  end)`;
}

export type Recipient = Pick<EmailMessageRow, 'contactId' | 'stream' | 'critical' | 'listId'> & {
  /** `normalizeAddress(…).key`: the address a transactional message was given. For the other streams the contact's present one counts. */
  addressNormalized: string | null;
};

/** The same answer for messages at hand, one or many, in their order: one query. */
export async function refusalsFor(db: Db, database: EmailDatabaseRow, recipients: readonly Recipient[]): Promise<(Refusal | null)[]> {
  if (recipients.length === 0) return [];
  const rows = recipients.map((recipient) => ({
    hash: recipient.addressNormalized === null ? null : addressHash(database, { key: recipient.addressNormalized }),
    contact_id: recipient.contactId,
    stream: recipient.stream,
    critical: recipient.critical,
    list_id: recipient.listId,
  }));
  const found = await db.execute<{ refusal: string | null }>(sql`
    select ${refusalSql({
      databaseId: database.id,
      addressHash: sql`(case when r.stream = 'transactional' then r.hash else c.address_hash end)`,
      contactId: sql`c.id`,
      pausedUntil: sql`c.marketing_paused_until`,
      stream: sql`r.stream`,
      critical: sql`r.critical`,
      listId: sql`r.list_id`,
    })} as refusal
    from rows from (jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as (hash text, contact_id text, stream text, critical boolean, list_id text)) with ordinality as r (hash, contact_id, stream, critical, list_id, place)
    left join email_contacts c on c.id = r.contact_id and c.email_database_id = ${database.id}
    order by r.place`);
  return found.rows.map((row) => readRefusal(row.refusal));
}

// --- Reading ----------------------------------------------------------------

/** Every reason in force for each address, the strongest first, by its normalised form. */
export async function suppressionsOf(db: Db, databaseId: string, addresses: readonly string[]): Promise<Map<string, EmailSuppressionRow[]>> {
  const rows =
    addresses.length === 0
      ? []
      : await db
          .select()
          .from(emailSuppressions)
          .where(and(eq(emailSuppressions.emailDatabaseId, databaseId), inArray(emailSuppressions.addressNormalized, [...addresses]), isNull(emailSuppressions.liftedAt)))
          .orderBy(emailSuppressions.reason);
  return grouped(rows, (row) => row.addressNormalized);
}

export type SuppressionFilter = { search?: string | undefined; reason?: SuppressionReason | undefined };

/** EM-056: those in force, newest first. A page and the number that match. */
export async function searchSuppressions(ctx: AppContext, databaseId: string, filter: SuppressionFilter, page: { cursor?: string | undefined; limit: number }) {
  const matching = and(
    eq(emailSuppressions.emailDatabaseId, databaseId),
    isNull(emailSuppressions.liftedAt),
    filter.reason && eq(emailSuppressions.reason, filter.reason),
    filter.search ? sql`${emailSuppressions.addressNormalized} like ${likePattern(filter.search)}` : undefined,
  );
  const after = readCursor(page.cursor, 3);
  if (after && !isReason(after[2] ?? '')) throw badCursor();
  const rows = await ctx.db
    .select({
      suppression: emailSuppressions,
      contactId: emailContacts.id,
      at: sql<string>`${emailSuppressions.createdAt}::text`,
      strongest: sql<SuppressionReason>`(select min(s.reason) from email_suppressions s where s.email_database_id = ${databaseId} and s.address_normalized = ${emailSuppressions.addressNormalized} and s.lifted_at is null)`,
    })
    .from(emailSuppressions)
    .leftJoin(emailContacts, and(eq(emailContacts.emailDatabaseId, databaseId), eq(emailContacts.addressNormalized, emailSuppressions.addressNormalized)))
    .where(and(matching, after && sql`(${emailSuppressions.createdAt}, ${emailSuppressions.addressNormalized}, ${emailSuppressions.reason}) < (${after[0]}::timestamptz, ${after[1]}, ${after[2]}::inlet_email_suppression_reason)`))
    .orderBy(sql`${emailSuppressions.createdAt} desc, ${emailSuppressions.addressNormalized} desc, ${emailSuppressions.reason} desc`)
    .limit(page.limit + 1);
  const total = await ctx.db.$count(emailSuppressions, matching);
  // Not on every page, since it reads all the opt-outs. A reason in force without its row: erased, or on a provider's list and never met here.
  // `except` reads each side once, whatever the planner believes of their sizes; `not exists` took minutes for 200,000.
  const byHashOnly = page.cursor !== undefined ? null : Number((await ctx.db.execute<{ n: string }>(sql`
    select count(*) as n from (
      select address_hash from email_opt_outs where email_database_id = ${databaseId} and subject = any(${sql.param([...SUPPRESSION_REASONS])}::text[])
      except select address_hash from email_suppressions where email_database_id = ${databaseId} and lifted_at is null
    ) unnamed`)).rows[0]!.n);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  return {
    suppressions: shown.map(({ suppression, contactId, strongest }) => ({ ...suppression, contactId, inForce: suppression.reason === strongest })),
    total,
    byHashOnly,
    nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.suppression.addressNormalized, last.suppression.reason) : null,
  };
}

// --- What the lists of people share -----------------------------------------

export function grouped<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return groups;
}

/** Any part of a text, in lower case, with nothing in it a wildcard. */
export const likePattern = (search: string): string => `%${search.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;

/** Opaque: it may hold an address, so routes take it in the body. The time is PostgreSQL's own text, to the microsecond. */
export const writeCursor = (...parts: (string | null)[]): string => Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');

/** What PostgreSQL reads: it has no year 0, and no offset of 16 hours. */
const TIME = /^(?!0000)\d{4}-\d\d-\d\d ([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?[+-](0\d|1[0-5])(:[0-5]\d){0,2}$/;
const isTime = (part: string): boolean => {
  const day = part.slice(0, 10);
  const parsed = TIME.test(part) ? new Date(`${day}T00:00:00Z`) : null;
  return parsed !== null && !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day);
};
/** The parts of a cursor, the first a time or null; undefined without one. */
export function readCursor(cursor: string | undefined, length: number): (string | null)[] | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parts) && parts.length === length && parts.every((part, index) => (typeof part === 'string' && !part.includes('\u0000') && (index > 0 || isTime(part))) || (part === null && index === 0))) return parts as (string | null)[];
  } catch {
    // Not one of ours.
  }
  throw badCursor();
}

export const badCursor = () => apiError('validation_failed', 'The cursor is not one a previous page gave.', [{ path: 'cursor', code: 'invalid', message: 'Pass the nextCursor of the previous page.' }]);
