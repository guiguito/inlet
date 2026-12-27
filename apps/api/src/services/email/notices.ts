import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { newId, type EmailNotificationKind } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { emailIncidents } from '../../db/schema.js';

/**
 * What the team is told (EM-121, EM-123): one function for each notice, called in the transaction of what
 * it announces. Each opens or closes an incident, which the Overview and Delivery show, and queues one Slack
 * message when the condition is new and one when it is over: nothing else announces anything about an email database.
 * `email-slack-message.ts` words them, from the incident as it stands when the message leaves.
 *
 * Figures hold counts, names of settings and the provider's words about the account. Never an address
 * (EM-122), so a refusal that names a recipient is not passed here.
 */

export type IncidentKind = 'connection' | 'events_missing' | 'domain' | 'guard' | 'key_ceiling' | 'automatic_held' | 'webhook' | 'sending_paused' | 'sending_held' | 'receiving_domain' | 'receiving';
type Condition = { databaseId: string; kind: IncidentKind; subject: string };

/** EM-123: the kind each is announced as, and switched off by. */
export const ANNOUNCED_AS: Record<IncidentKind, EmailNotificationKind> = {
  connection: 'email_connection_problem',
  events_missing: 'email_connection_problem',
  domain: 'email_domain_problem',
  guard: 'email_transactional_guard',
  key_ceiling: 'email_key_ceiling',
  automatic_held: 'email_automatic_held',
  webhook: 'email_webhook_disabled',
  sending_paused: 'email_sending_paused',
  sending_held: 'email_sending_held',
  receiving_domain: 'email_domain_problem',
  receiving: 'email_connection_problem',
};

/** Those whose end is told at once: a domain is looked at again later each time it comes back (`refusedForAuthentication`), which counts its incidents, and each pause or hold of a sending is one that somebody has to end. */
const ENDS_AT_ONCE: ReadonlySet<IncidentKind> = new Set(['domain', 'sending_paused', 'sending_held']);

/**
 * FD-006, FR-158: queued with what it announces, while notifications are on and this kind is not switched off.
 *
 * `settles`: an end that nobody made. When the same thing had ended within the hour before it began again, it comes and goes,
 * as a quota of any 24 hours does that frees a little at a time: its end is told once it has held for half an hour, and `opened`
 * takes it back when it is over sooner. So a day of it is four messages, and not two every quarter of an hour.
 */
async function announceIncident(tx: Db, { databaseId, kind }: Pick<Condition, 'databaseId' | 'kind'>, incidentId: string, over: boolean, settles = false): Promise<void> {
  const comesAndGoes = sql`exists (
    select 1 from email_incidents i join email_incidents b on b.email_database_id = i.email_database_id and b.kind = i.kind and b.subject = i.subject and b.id <> i.id
    where i.id = ${incidentId} and b.closed_at > i.opened_at - interval '1 hour')`;
  await tx.execute(sql`
    insert into notification_deliveries (kind, email_incident_id, analytics_resolution, feedback_database_id, next_attempt_at)
    select ${ANNOUNCED_AS[kind]}::inlet_delivery_kind, ${incidentId}, ${over}, feedback_database_id, ${settles ? sql`case when ${comesAndGoes} then now() + interval '30 minutes' else now() end` : sql`now()`} from slack_notifications
    where feedback_database_id = ${databaseId} and enabled and webhook_url is not null and not ${ANNOUNCED_AS[kind]} = any(muted_kinds)`);
}

/** The ends of these incidents that still wait to be told are not told. Answers whose they were. */
async function takeBackEnds(tx: Db, incidents: SQL | undefined): Promise<{ id: string; code: string | null }[]> {
  const { rows } = await tx.execute<{ id: string; code: string | null }>(sql`
    delete from notification_deliveries d using email_incidents
    where ${emailIncidents.id} = d.email_incident_id and ${incidents} and d.analytics_resolution and d.status = 'pending' and d.attempts = 0 and d.next_attempt_at > now()
    returning ${emailIncidents.id} as id, ${emailIncidents.figures} ->> 'code' as code`);
  return rows;
}

/** One open incident for a condition (its partial unique index). Answers whether it began now. */
async function opened(tx: Db, condition: Condition, figures: Record<string, unknown>): Promise<boolean> {
  const { databaseId, kind, subject } = condition;
  // Its end is not told yet, so for whoever reads the channel it has not ended. Another cause is news.
  const [untold] = await takeBackEnds(tx, and(eq(emailIncidents.emailDatabaseId, databaseId), eq(emailIncidents.kind, kind), eq(emailIncidents.subject, subject)));
  if (untold && untold.code === (figures.code ?? null)) {
    await tx.update(emailIncidents).set({ closedAt: null, figures }).where(eq(emailIncidents.id, untold.id));
    return true;
  }
  const [row] = await tx
    .insert(emailIncidents)
    .values({ id: newId('emailIncident'), emailDatabaseId: databaseId, kind, subject, figures })
    .onConflictDoNothing({ target: [emailIncidents.emailDatabaseId, emailIncidents.kind, emailIncidents.subject], where: sql`${emailIncidents.closedAt} is null` })
    .returning({ id: emailIncidents.id });
  if (row) await announceIncident(tx, condition, row.id, false);
  return row !== undefined;
}

/** Answers whether one was open. `endedBy`: the user who ended it, when one did (EM-122). */
async function closed(tx: Db, condition: Condition, endedBy?: string): Promise<boolean> {
  const { databaseId, kind, subject } = condition;
  const [row] = await tx
    .update(emailIncidents)
    .set({ closedAt: new Date(), ...(endedBy ? { figures: sql`${emailIncidents.figures} || jsonb_build_object('endedBy', ${endedBy}::text)` } : {}) })
    .where(and(eq(emailIncidents.emailDatabaseId, databaseId), eq(emailIncidents.kind, kind), eq(emailIncidents.subject, subject), isNull(emailIncidents.closedAt)))
    .returning({ id: emailIncidents.id });
  if (row) await announceIncident(tx, condition, row.id, true, endedBy === undefined && !ENDS_AT_ONCE.has(kind));
  return row !== undefined;
}

async function forget(tx: Db, incidents: SQL | undefined): Promise<void> {
  await takeBackEnds(tx, incidents);
  await tx.update(emailIncidents).set({ closedAt: new Date() }).where(and(incidents, isNull(emailIncidents.closedAt)));
}

/** What was wrong with a connection and its domains, or a webhook, that somebody deletes is over, and it works no better: closed, and not announced. `subject` is that of the incidents, or how it begins, up to a space. */
export async function forgetIncidents(tx: Db, databaseId: string, subject: string): Promise<void> {
  await forget(tx, and(eq(emailIncidents.emailDatabaseId, databaseId), sql`(${emailIncidents.subject} = ${subject} or starts_with(${emailIncidents.subject}, ${`${subject} `}))`));
}

/** `email_connection_problem`: a connection paused or throttled by the provider, or that no longer works. */
export const connectionProblem = (tx: Db, connection: { id: string; emailDatabaseId: string; name: string }, reason: { code: string; message: string }, until: Date | null): Promise<boolean> =>
  opened(tx, { databaseId: connection.emailDatabaseId, kind: 'connection', subject: connection.id }, { connection: connection.name, code: reason.code, message: reason.message, until: until?.toISOString() ?? null });

export const connectionRecovered = (tx: Db, connection: { id: string; emailDatabaseId: string }, endedBy?: string): Promise<boolean> => closed(tx, { databaseId: connection.emailDatabaseId, kind: 'connection', subject: connection.id }, endedBy);

/** `email_connection_problem` too: messages left and nothing came back. */
export const eventsMissing = (tx: Db, connection: { id: string; emailDatabaseId: string; name: string }, figures: { messages: number; since: Date }): Promise<boolean> =>
  opened(tx, { databaseId: connection.emailDatabaseId, kind: 'events_missing', subject: connection.id }, { connection: connection.name, messages: figures.messages, since: figures.since.toISOString() });

export const eventsBack = (tx: Db, connection: { id: string; emailDatabaseId: string }): Promise<boolean> => closed(tx, { databaseId: connection.emailDatabaseId, kind: 'events_missing', subject: connection.id });

/**
 * `email_domain_problem`: what is wrong with a sending domain. Each may come and go without the others, so each is an incident of its own:
 * the provider refuses to send from it (`sending`), the provider no longer finds it verified, a receiver refused its mail for
 * its authentication, and enough of them did for marketing and service messages to wait (EM-264).
 */
export type DomainTrouble = 'sending' | 'verification' | 'authentication' | 'authentication_pause';
type DomainNamed = { databaseId: string; connectionId: string; name: string };
const domainSubject = ({ connectionId, name }: DomainNamed, about: DomainTrouble) => `${connectionId} ${name}${about === 'sending' ? '' : ` ${about}`}`;

export const domainProblem = (tx: Db, domain: DomainNamed, reason: { code: string; message: string }, about: DomainTrouble = 'sending'): Promise<boolean> =>
  opened(tx, { databaseId: domain.databaseId, kind: 'domain', subject: domainSubject(domain, about) }, { domain: domain.name, about, code: reason.code, message: reason.message });

export const domainRecovered = (tx: Db, domain: DomainNamed, about: DomainTrouble = 'sending', endedBy?: string): Promise<boolean> => closed(tx, { databaseId: domain.databaseId, kind: 'domain', subject: domainSubject(domain, about) }, endedBy);

/** `over`: when it last was, so that what came before is not held against it again. `lately`: how often in the last seven days. */
export async function domainTroubleBefore(tx: Db, domain: DomainNamed, about: DomainTrouble): Promise<{ over: Date | null; lately: number }> {
  const [row] = await tx.select({ at: sql<string | null>`max(${emailIncidents.closedAt})::text`, lately: sql<string>`count(*) filter (where ${emailIncidents.closedAt} > now() - interval '7 days')` }).from(emailIncidents).where(and(eq(emailIncidents.emailDatabaseId, domain.databaseId), eq(emailIncidents.kind, 'domain'), eq(emailIncidents.subject, domainSubject(domain, about))));
  return { over: row?.at ? new Date(row.at) : null, lately: Number(row?.lately ?? 0) };
}

/**
 * `email_domain_problem` too (EM-246): the host the links of new messages led to no longer answers as this deployment. `meanwhile` is where
 * they lead now, null when there is nowhere better. `linkDomainSubject` for `forgetIncidents`, when another host is chosen.
 */
export const linkDomainSubject = 'link_domain';
export const linkDomainProblem = (tx: Db, databaseId: string, domain: string, message: string, meanwhile: string | null): Promise<boolean> =>
  opened(tx, { databaseId, kind: 'domain', subject: `${linkDomainSubject} ${domain}` }, { domain, about: 'link_domain', code: 'link_domain', message, meanwhile });
export const linkDomainRecovered = (tx: Db, databaseId: string, domain: string): Promise<boolean> => closed(tx, { databaseId, kind: 'domain', subject: `${linkDomainSubject} ${domain}` });

/**
 * `email_domain_problem` too (EM-247): mail for a receiving domain that arrived does not any more. `record`: its MX record leads elsewhere, or
 * is gone. `provider`: something stands in the way there. `forgetIncidents` with its ID when it is deleted.
 */
type ReceivingNamed = { id: string; emailDatabaseId: string; name: string };
const receivingCondition = ({ id, emailDatabaseId }: ReceivingNamed, about: 'record' | 'provider'): Condition => ({ databaseId: emailDatabaseId, kind: 'receiving_domain', subject: `${id} ${about}` });
export const receivingDomainProblem = (tx: Db, domain: ReceivingNamed, about: 'record' | 'provider', reason: { code: string; message: string }): Promise<boolean> =>
  opened(tx, receivingCondition(domain, about), { domain: domain.name, about, code: reason.code, message: reason.message });
export const receivingDomainRecovered = (tx: Db, domain: ReceivingNamed, about: 'record' | 'provider'): Promise<boolean> => closed(tx, receivingCondition(domain, about));

/** `email_connection_problem` too (SU-053, SU-054). `reading`: the provider does not tell of the mail a connection received. `hanging`: it tells of it, and never gives it. `lost`: some of it was given up, or could not be written down. None hides another. */
export type ReceivingTrouble = 'reading' | 'hanging' | 'lost';
export const receivingSubject = (connectionId: string, about: ReceivingTrouble): string => `${connectionId} ${about}`;
export const receivingProblem = (tx: Db, connection: { id: string; emailDatabaseId: string; name: string }, about: ReceivingTrouble, reason: { code: string; message: string }): Promise<boolean> =>
  opened(tx, { databaseId: connection.emailDatabaseId, kind: 'receiving', subject: receivingSubject(connection.id, about) }, { connection: connection.name, about, code: reason.code, message: reason.message });
export const receivingRecovered = (tx: Db, connection: { id: string; emailDatabaseId: string }, about: ReceivingTrouble): Promise<boolean> => closed(tx, { databaseId: connection.emailDatabaseId, kind: 'receiving', subject: receivingSubject(connection.id, about) });

/** A domain somebody deletes, or a trouble that a graver one replaces: closed, and not announced. */
export async function forgetDomainTrouble(tx: Db, domain: DomainNamed, about: readonly DomainTrouble[] = ['sending', 'verification', 'authentication', 'authentication_pause']): Promise<void> {
  await forget(tx, and(eq(emailIncidents.emailDatabaseId, domain.databaseId), eq(emailIncidents.kind, 'domain'), inArray(emailIncidents.subject, about.map((one) => domainSubject(domain, one)))));
}

/** `email_key_ceiling` (EM-079): a key is near the number of people it may reach in a day. Closed when the day ends. */
export const keyNearCeiling = (tx: Db, key: { databaseId: string; credentialId: string }, figures: { purpose: 'message' | 'critical'; reached: number; ceiling: number }): Promise<boolean> =>
  opened(tx, { databaseId: key.databaseId, kind: 'key_ceiling', subject: `${key.credentialId} ${figures.purpose}` }, { credentialId: key.credentialId, ...figures });

/** `email_automatic_held` (EM-153): automatic messages wait for a person. Told once: it is closed when none waits any more, and nobody is told of that (`forgetIncidents`). */
export const automaticHeld = (tx: Db, databaseId: string, limits: { perHour?: number; perDay?: number }): Promise<boolean> => opened(tx, { databaseId, kind: 'automatic_held', subject: 'automatic' }, limits);

/** The ceilings of EM-079 are counted by UTC day. */
export async function closeKeyCeilings(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    const over = await tx.execute<{ id: string; email_database_id: string }>(sql`
      update email_incidents set closed_at = now() where kind = 'key_ceiling' and closed_at is null and opened_at < date_trunc('day', now() at time zone 'utc') at time zone 'utc'
      returning id, email_database_id`);
    for (const { id, email_database_id: databaseId } of over.rows) await announceIncident(tx, { databaseId, kind: 'key_ceiling' }, id, true);
  });
}

/** `email_webhook_disabled` (FD-034): an endpoint that failed for three days is sent nothing more, until somebody resumes it. */
export const webhookDisabled = (tx: Db, webhook: { id: string; databaseId: string; name: string }, figures: { since: Date; status: number | null }): Promise<boolean> =>
  opened(tx, { databaseId: webhook.databaseId, kind: 'webhook', subject: webhook.id }, { webhook: webhook.name, since: figures.since.toISOString(), status: figures.status });

export const webhookResumed = (tx: Db, webhook: { id: string; databaseId: string }, endedBy?: string): Promise<boolean> => closed(tx, { databaseId: webhook.databaseId, kind: 'webhook', subject: webhook.id }, endedBy);

/**
 * `email_transactional_guard` (EM-261): over the last seven days, too many messages of the transactional stream bounced
 * for good or were reported as spam. Nothing is stopped, which the message says. One incident for each measure.
 */
export type GuardFigures = { measure: 'bounces' | 'complaints'; count: number; messages: number; limitPercent: number };
export const guardCrossed = (tx: Db, databaseId: string, figures: GuardFigures): Promise<boolean> => opened(tx, { databaseId, kind: 'guard', subject: `transactional ${figures.measure}` }, figures);

export const guardBack = (tx: Db, databaseId: string, measure: GuardFigures['measure']): Promise<boolean> => closed(tx, { databaseId, kind: 'guard', subject: `transactional ${measure}` });

// --- Issues and campaigns -------------------------------------------------------------

/** Called by `sendingMoved` alone, in the transaction that moved it. The name is that of the moment, and `reason` the cause: held for another one, it is news again. */
type SendingNamed = { databaseId: string; sendingId: string; name: string; what: string };
const OF_SENDINGS = ['sending_paused', 'sending_held'] as const satisfies readonly IncidentKind[];

/** `email_sending_paused`: by the guard (EM-263). A person who pauses one knows. */
export async function sendingPaused(tx: Db, sending: SendingNamed, figures: { measure: GuardFigures['measure']; count: number; of: number; limitPercent: number; sent: number; people: number }): Promise<boolean> {
  await settleSending(tx, sending, 'sending_paused');
  return opened(tx, { databaseId: sending.databaseId, kind: 'sending_paused', subject: sending.sendingId }, { sending: sending.name, what: sending.what, ...figures });
}

/** `email_sending_held`, with what it waits for (EM-217). Answers whether it is news. */
export async function sendingHeld(tx: Db, sending: SendingNamed, { reason, ...figures }: { reason: string | null; confirmed?: number; recipients?: number; message: string | null; openedBy: string | null; credentialId: string | null }): Promise<boolean> {
  const [open] = await tx.select({ code: sql<string | null>`${emailIncidents.figures} ->> 'code'` }).from(emailIncidents).where(and(eq(emailIncidents.emailDatabaseId, sending.databaseId), eq(emailIncidents.kind, 'sending_held'), eq(emailIncidents.subject, sending.sendingId), isNull(emailIncidents.closedAt)));
  if (open?.code === reason) return false;
  await settleSending(tx, sending);
  return opened(tx, { databaseId: sending.databaseId, kind: 'sending_held', subject: sending.sendingId }, { sending: sending.name, what: sending.what, code: reason, ...figures });
}

/** It sends again, or waits for its time. */
export async function sendingGoesOn(tx: Db, { databaseId, sendingId }: SendingNamed, endedBy?: string): Promise<void> {
  for (const kind of OF_SENDINGS) await closed(tx, { databaseId, kind, subject: sendingId }, endedBy);
}

/** Over without going on: it was stopped or made a draft again, is deleted, or waits for another reason (all but `but`). Nobody is told. */
export const settleSending = (tx: Db, { databaseId, sendingId }: Pick<SendingNamed, 'databaseId' | 'sendingId'>, but?: IncidentKind): Promise<void> =>
  forget(tx, and(eq(emailIncidents.emailDatabaseId, databaseId), inArray(emailIncidents.kind, OF_SENDINGS.filter((kind) => kind !== but)), eq(emailIncidents.subject, sendingId)));

/** `email_sending_finished` and `email_sending_failed`: over at once, so they are told from the entry of the activity (FD-006). */
export async function announceEntry(tx: Db, databaseId: string, kind: EmailNotificationKind, activityId: number): Promise<void> {
  await tx.execute(sql`
    insert into notification_deliveries (kind, email_activity_id, feedback_database_id)
    select ${kind}::inlet_delivery_kind, ${activityId}, feedback_database_id from slack_notifications
    where feedback_database_id = ${databaseId} and enabled and webhook_url is not null and not ${kind} = any(muted_kinds)`);
}
