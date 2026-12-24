import { and, eq, isNull, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { emailIncidents } from '../../db/schema.js';

/**
 * What the team is told (EM-121, EM-123): one function for each notice, called in the transaction of what
 * it announces. Each opens or closes an incident, which the Overview and Delivery show. Piece 12 adds the
 * Slack message to these functions and nowhere else: when `opened` or `closed` answers true, the condition
 * is new or over, and is announced once.
 *
 * Figures hold counts, names of settings and the provider's words about the account. Never an address
 * (EM-122), so a refusal that names a recipient is not passed here.
 */

type Condition = { databaseId: string; kind: string; subject: string };

/** One open incident for a condition (its partial unique index). Answers whether it is new. */
async function opened(tx: Db, { databaseId, kind, subject }: Condition, figures: Record<string, unknown>): Promise<boolean> {
  const rows = await tx
    .insert(emailIncidents)
    .values({ id: newId('emailIncident'), emailDatabaseId: databaseId, kind, subject, figures })
    .onConflictDoNothing({ target: [emailIncidents.emailDatabaseId, emailIncidents.kind, emailIncidents.subject], where: sql`${emailIncidents.closedAt} is null` })
    .returning({ id: emailIncidents.id });
  return rows.length > 0;
}

/** Answers whether one was open. */
async function closed(tx: Db, { databaseId, kind, subject }: Condition): Promise<boolean> {
  const rows = await tx
    .update(emailIncidents)
    .set({ closedAt: new Date() })
    .where(and(eq(emailIncidents.emailDatabaseId, databaseId), eq(emailIncidents.kind, kind), eq(emailIncidents.subject, subject), isNull(emailIncidents.closedAt)))
    .returning({ id: emailIncidents.id });
  return rows.length > 0;
}

/** `email_connection_problem`: a connection paused or throttled by the provider, or that no longer works. */
export const connectionProblem = (tx: Db, connection: { id: string; emailDatabaseId: string; name: string }, reason: { code: string; message: string }, until: Date | null): Promise<boolean> =>
  opened(tx, { databaseId: connection.emailDatabaseId, kind: 'connection', subject: connection.id }, { connection: connection.name, code: reason.code, message: reason.message, until: until?.toISOString() ?? null });

export const connectionRecovered = (tx: Db, connection: { id: string; emailDatabaseId: string }): Promise<boolean> => closed(tx, { databaseId: connection.emailDatabaseId, kind: 'connection', subject: connection.id });

/** `email_connection_problem` too: messages left and nothing came back. */
export const eventsMissing = (tx: Db, connection: { id: string; emailDatabaseId: string; name: string }, figures: { messages: number; since: Date }): Promise<boolean> =>
  opened(tx, { databaseId: connection.emailDatabaseId, kind: 'events_missing', subject: connection.id }, { connection: connection.name, messages: figures.messages, since: figures.since.toISOString() });

export const eventsBack = (tx: Db, connection: { id: string; emailDatabaseId: string }): Promise<boolean> => closed(tx, { databaseId: connection.emailDatabaseId, kind: 'events_missing', subject: connection.id });

/** `email_domain_problem`: a sending domain is paused. Its subject is the domain on its connection. */
export const domainProblem = (tx: Db, domain: { databaseId: string; connectionId: string; name: string }, reason: { code: string; message: string }): Promise<boolean> =>
  opened(tx, { databaseId: domain.databaseId, kind: 'domain', subject: `${domain.connectionId} ${domain.name}` }, { domain: domain.name, code: reason.code, message: reason.message });

export const domainRecovered = (tx: Db, domain: { databaseId: string; connectionId: string; name: string }): Promise<boolean> => closed(tx, { databaseId: domain.databaseId, kind: 'domain', subject: `${domain.connectionId} ${domain.name}` });

/** `email_key_ceiling` (EM-079): a key is near the number of people it may reach in a day. Closed when the day ends. */
export const keyNearCeiling = (tx: Db, key: { databaseId: string; credentialId: string }, figures: { purpose: 'message' | 'critical'; reached: number; ceiling: number }): Promise<boolean> =>
  opened(tx, { databaseId: key.databaseId, kind: 'key_ceiling', subject: `${key.credentialId} ${figures.purpose}` }, { credentialId: key.credentialId, ...figures });

/** The ceilings of EM-079 are counted by UTC day. */
export async function closeKeyCeilings(tx: Db): Promise<void> {
  await tx.execute(sql`update email_incidents set closed_at = now() where kind = 'key_ceiling' and closed_at is null and opened_at < date_trunc('day', now() at time zone 'utc') at time zone 'utc'`);
}
