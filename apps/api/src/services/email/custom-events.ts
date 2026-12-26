import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { CUSTOM_EVENT_LIMITS, type CustomEventParams } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailCustomEvents, emailEventNames, type EmailDatabaseRow } from '../../db/schema.js';
import { leastDaysInMonths } from '../../env.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { requestProof } from './consent.js';
import { holdContact, writeContact, type ContactRef } from './contacts.js';
import { contactTransaction } from './contacts-transaction.js';
import { effectiveEmailRetention, lockEmailDatabase } from './databases.js';
import { goalsReached } from './goals.js';
import { assertSendRate, CLOCK_DRIFT_MS } from './messages.js';

/** What a backend reports of its people (EM-630, EM-631). Release 12 starts flows from here. */

export type ReportedEvent = { contact: ContactRef; name: string; params?: CustomEventParams | undefined; occurredAt?: Date | undefined; eventId?: string | undefined; createContact?: boolean | undefined };

/** Now, when nothing is said or a clock is a little ahead. What is yet to come, or older than what is kept, is a mistake that would be believed. */
function timeOf(ctx: AppContext, database: EmailDatabaseRow, at: Date | undefined): Date {
  const now = new Date();
  if (at === undefined) return now;
  const wrong = (code: string, message: string) => apiError('validation_failed', message, [{ path: 'occurredAt', code, message }]);
  if (at.getTime() > now.getTime() + CLOCK_DRIFT_MS) throw wrong('in_the_future', 'That time is yet to come. Leave occurredAt out for an event that happens now.');
  const kept = leastDaysInMonths(effectiveEmailRetention(database, ctx.env.limits).customEventMonths);
  if (at.getTime() < now.getTime() - kept * 86_400_000) throw wrong('event_too_old', `Custom events are kept ${kept} days here, and this one is older.`);
  return at > now ? now : at;
}

/**
 * EM-630: writes an event once. A second one with its ID changes nothing, whatever else it says, and is not read further. The contact is held from the start: nothing of it is written for
 * somebody who is being deleted, and `goals.ts` says what else depends on it.
 */
export async function reportEvent(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, { contact: who, name, params = {}, occurredAt: given, eventId: theirs, createContact = false }: ReportedEvent): Promise<{ eventId: string; repeated: boolean }> {
  assertSendRate(ctx, principal, 'events');
  const eventId = theirs ?? randomUUID();
  return contactTransaction(ctx, async (tx) => {
    await lockEmailDatabase(tx, database.id);
    if (theirs !== undefined) {
      // Before anybody is looked for, or created. Of two at the same moment the second is refused by the index, runs again with nothing kept, and finds it here.
      const [known] = await tx.select({ id: emailCustomEvents.id }).from(emailCustomEvents).where(and(eq(emailCustomEvents.emailDatabaseId, database.id), eq(emailCustomEvents.eventId, eventId)));
      if (known) return { eventId, repeated: true };
    }
    // After it: what was recorded once was in time then.
    const occurredAt = timeOf(ctx, database, given);
    const contactId = createContact
      ? (await writeContact(tx, ctx, database, { address: who.address }, { proof: requestProof(principal), many: false })).contactId
      : (await holdContact(tx, database.id, who))?.id;
    if (contactId === undefined) throw apiError('contact_not_found', 'No contact has that address, user ID or ID, so nothing was recorded. Create the contact first, or name it by its address with `createContact: true`.');
    await observeName(tx, database.id, name, params);
    await tx.insert(emailCustomEvents).values({ emailDatabaseId: database.id, eventId, contactId, name, params, occurredAt });
    await goalsReached(tx, contactId, { name, params, occurredAt });
    return { eventId, repeated: false };
  });
}

const USED_AGAIN_MS = 60_000;

/**
 * EM-630, EM-631: the names of the database, with the parameters seen and the last use. One known with what it carries costs a read, and a write once a minute; the others are written one at a time, for the limit.
 * ponytail: a name nobody reports any more keeps its place, as an attribute does.
 */
async function observeName(tx: Db, databaseId: string, name: string, params: CustomEventParams): Promise<void> {
  const row = and(eq(emailEventNames.emailDatabaseId, databaseId), eq(emailEventNames.name, name));
  const read = async () => {
    const [known] = await tx.select().from(emailEventNames).where(row);
    const seen: Record<string, string[]> = { ...known?.params };
    let more = false;
    for (const [key, value] of Object.entries(params)) {
      const types = Object.hasOwn(seen, key) ? seen[key]! : [];
      if (types.includes(typeof value) || (types.length === 0 && Object.keys(seen).length >= CUSTOM_EVENT_LIMITS.paramsPerName)) continue;
      seen[key] = [...types, typeof value];
      more = true;
    }
    return { known, seen, more };
  };
  const now = new Date();
  const settled = ({ known, more }: Awaited<ReturnType<typeof read>>) => known !== undefined && !more && now.getTime() - known.lastUsedAt.getTime() < USED_AGAIN_MS;
  if (settled(await read())) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.email_event_names ${databaseId}`}, 0))`);
  const found = await read();
  if (settled(found)) return;
  if (found.known) await tx.update(emailEventNames).set({ params: found.seen, lastUsedAt: now }).where(row);
  else {
    const max = CUSTOM_EVENT_LIMITS.names;
    if ((await tx.$count(emailEventNames, eq(emailEventNames.emailDatabaseId, databaseId))) >= max) {
      throw apiError('email_limit_reached', `An email database holds at most ${max} different event names, and ${name} would be a new one. Put what varies in a parameter.`, [{ path: 'name', code: 'email_limit_reached', message: `At most ${max} names.` }]);
    }
    await tx.insert(emailEventNames).values({ emailDatabaseId: databaseId, name, params: found.seen, firstUsedAt: now, lastUsedAt: now });
  }
}

export const readEventNames = (db: Db, databaseId: string) =>
  db.select({ name: emailEventNames.name, params: emailEventNames.params, firstUsedAt: emailEventNames.firstUsedAt, lastUsedAt: emailEventNames.lastUsedAt }).from(emailEventNames).where(eq(emailEventNames.emailDatabaseId, databaseId)).orderBy(asc(emailEventNames.name));
