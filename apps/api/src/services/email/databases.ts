import { and, desc, eq, gt, gte, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { canonicalLanguage, canonicalTimezone } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import {
  emailConnections,
  emailCounters,
  emailDatabases,
  emailDomains,
  emailLists,
  emailSenders,
  emailStreamAssignments,
  emailStreamEnum,
  supportDatabases,
  type EmailDatabaseRow,
} from '../../db/schema.js';
import { daysInMonths, leastDaysInMonths, type OperatorLimits } from '../../env.js';
import { randomToken } from '../../lib/crypto.js';
import { apiError, errors } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { deleteNotificationRows } from '../projects.js';
import { queueClickRemoval } from './analytics-link.js';
import { recordEmailActivity } from './activity.js';
import { holdForKeySending } from './automatic.js';
import { capOf, nightOf } from './cap.js';
import { contactTransaction } from './contacts-transaction.js';
import { longestOpenGoal } from './goals.js';
import { here } from './hold.js';
import { recordEmailRemoval } from './removals.js';
import { forgetTrackedLinks } from './tracked-links.js';
import { assertNoEmailSendingInProgress, emailSendingsInProgress } from './sendings.js';

/**
 * Email databases (EM-001 to EM-006): creation with what it starts with, the settings a read
 * reports and a change checks, deletion and its impact. PostgreSQL only (EM-002).
 */

export const DEFAULT_LIST_NAME = 'Product updates';
/** The host of the test connection's simulated addresses (EM-202) and of the sample sender. */
export const TEST_MAIL_DOMAIN = 'test.inlet';

// --- Settings in force ------------------------------------------------------

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export type EmailRetention = { messageMonths: number; contentDays: number; eventDays: number; customEventMonths: number };

export function emailRetentionBounds(limits: OperatorLimits) {
  return {
    messageMonths: { min: limits.emailMessageMonthsMin, max: limits.emailMessageMonthsMax },
    contentDays: { min: limits.emailContentDaysMin, max: limits.emailContentDaysMax },
    eventDays: { min: limits.emailEventDaysMin, max: limits.emailEventDaysMax },
    /** EM-631. */
    customEventMonths: { min: 1, max: 60 },
  };
}

/**
 * EM-140, FD-032: the stored retention at the operator's current bounds, the content never kept
 * longer than its message. Narrowing the bounds rewrites nobody's row; a read reports, and the
 * retention pass applies, the values in force.
 */
export function effectiveEmailRetention(
  database: Pick<EmailDatabaseRow, 'messageRetentionMonths' | 'contentRetentionDays' | 'eventRetentionDays' | 'customEventMonths'>,
  limits: OperatorLimits,
): EmailRetention {
  const bounds = emailRetentionBounds(limits);
  const messageMonths = clamp(database.messageRetentionMonths, bounds.messageMonths.min, bounds.messageMonths.max);
  return {
    messageMonths,
    contentDays: Math.min(daysInMonths(messageMonths), clamp(database.contentRetentionDays, bounds.contentDays.min, bounds.contentDays.max)),
    eventDays: clamp(database.eventRetentionDays, bounds.eventDays.min, bounds.eventDays.max),
    customEventMonths: database.customEventMonths,
  };
}

/** The ceilings of EM-079 and EM-153: what a key may cause without an Admin's word. */
export type EmailKeyLimits = { addressesPerDay: number; criticalAddressesPerDay: number; automaticPerHour: number; automaticPerDay: number };

const KEY_LIMITS = [
  { name: 'addressesPerDay', column: 'keyAddressesPerDay', fallback: 'emailKeyAddressesPerDayDefault', max: 'emailKeyAddressesPerDayMax' },
  { name: 'criticalAddressesPerDay', column: 'keyCriticalAddressesPerDay', fallback: 'emailKeyCriticalAddressesPerDayDefault', max: 'emailKeyCriticalAddressesPerDayMax' },
  { name: 'automaticPerHour', column: 'automaticPerHour', fallback: 'emailAutomaticPerHourDefault', max: 'emailAutomaticPerHourMax' },
  { name: 'automaticPerDay', column: 'automaticPerDay', fallback: 'emailAutomaticPerDayDefault', max: 'emailAutomaticPerDayMax' },
] as const satisfies readonly { name: keyof EmailKeyLimits; column: keyof EmailDatabaseRow; fallback: keyof OperatorLimits; max: keyof OperatorLimits }[];

/** The ceilings in force: the database's own, or the operator's default, within the operator's maximum. */
export function effectiveEmailKeyLimits(database: Pick<EmailDatabaseRow, (typeof KEY_LIMITS)[number]['column']>, limits: OperatorLimits): EmailKeyLimits {
  return Object.fromEntries(KEY_LIMITS.map(({ name, column, fallback, max }) => [name, Math.min(database[column] ?? limits[fallback], limits[max])])) as EmailKeyLimits;
}

export function emailKeyLimitMaximums(limits: OperatorLimits): EmailKeyLimits {
  return Object.fromEntries(KEY_LIMITS.map(({ name, max }) => [name, limits[max]])) as EmailKeyLimits;
}

export const invalidField = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'invalid', message }]);

/** Stored as `@inlet/shared/email` writes them; a zone or a language that does not exist is refused. */
function readTimezone(input: string): string {
  const timezone = canonicalTimezone(input);
  if (timezone === null) {
    const message = `${input} is not a timezone. Use a name such as Europe/Paris.`;
    throw apiError('timezone_invalid', message, [{ path: 'timezone', code: 'timezone_invalid', message }]);
  }
  return timezone;
}
export function readLanguage(input: string): string {
  const language = canonicalLanguage(input);
  if (language === null) throw invalidField('defaultLanguage', `${input} is not a language. Use a code such as en, fr or pt-BR.`);
  return language;
}

// --- Creation ---------------------------------------------------------------

/**
 * EM-001: the database, its public list with double opt-in, the test connection, a sample sender
 * and the three streams on them, in one transaction, so that it works at once and needs nothing
 * from the operator. The project row is key-share locked, as for the other types, so a creation
 * racing its project's deletion answers 404.
 */
export async function createEmailDatabase(
  ctx: AppContext,
  input: { projectId: string; name: string; timezone?: string | undefined; defaultLanguage?: string | undefined; principal: Principal },
): Promise<EmailDatabaseRow> {
  const timezone = readTimezone(input.timezone ?? 'UTC');
  const defaultLanguage = readLanguage(input.defaultLanguage ?? 'en');
  const limits = ctx.env.limits;
  return ctx.db.transaction(async (tx) => {
    const project = await tx.execute(sql`select id from projects where id = ${input.projectId} for key share`);
    if (project.rows.length === 0) throw errors.projectNotFound();
    const [database] = await tx
      .insert(emailDatabases)
      .values({
        id: newId('emailDatabase'),
        projectId: input.projectId,
        name: input.name,
        timezone,
        defaultLanguage,
        signingSecret: randomToken(),
        messageRetentionMonths: limits.emailMessageMonthsDefault,
        contentRetentionDays: limits.emailContentDaysDefault,
        eventRetentionDays: limits.emailEventDaysDefault,
        // Section 11: nothing of a database made under a hold comes from a backup.
        releasedHoldLabel: ctx.env.INLET_EMAIL_HOLD || null,
        holdLabelsIn: here,
        createdBy: actorOf(input.principal).userId,
      })
      .returning();
    if (!database) throw apiError('internal_error', 'The email database could not be created.');
    const emailDatabaseId = database.id;

    await tx.insert(emailLists).values({ id: newId('emailList'), emailDatabaseId, key: 'product-updates', name: DEFAULT_LIST_NAME, public: true, doubleOptIn: true });

    const connectionId = newId('emailConnection');
    // Ready from the start: nothing has to be checked, and nothing leaves (EM-202).
    await tx.insert(emailConnections).values({ id: connectionId, emailDatabaseId, name: 'Test connection', provider: 'test', state: 'ready' });
    const senderId = newId('emailSender');
    await tx.insert(emailSenders).values({
      id: senderId,
      emailDatabaseId,
      label: 'Sample sender',
      fromName: input.name,
      fromAddress: `sample@${TEST_MAIL_DOMAIN}`,
      fromDomain: TEST_MAIL_DOMAIN,
      sample: true,
    });
    await tx.insert(emailStreamAssignments).values(emailStreamEnum.enumValues.map((stream) => ({ emailDatabaseId, stream, connectionId, defaultSenderId: senderId })));
    return database;
  });
}

// --- Settings ---------------------------------------------------------------

export type EmailDatabasePatch = {
  name?: string | undefined;
  timezone?: string | undefined;
  defaultLanguage?: string | undefined;
  tracking?: { clicks?: EmailDatabaseRow['trackClicks'] | undefined; opens?: EmailDatabaseRow['trackOpens'] | undefined } | undefined;
  retention?: { [K in keyof EmailRetention]?: number | undefined } | undefined;
  keySending?: boolean | undefined;
  /** Null returns to the operator's default. */
  keyLimits?: { [K in keyof EmailKeyLimits]?: number | null | undefined } | undefined;
};

/** What needs an Admin of the database or the project (EM-003); a name alone takes a Creator (Foundations 9.6). */
export function changesEmailSettings(patch: EmailDatabasePatch): boolean {
  return Object.entries(patch).some(([field, value]) => field !== 'name' && value !== undefined);
}

export const personOnly = (what: string) => apiError('insufficient_scope', `Only a signed-in Admin can ${what}. An API key cannot.`);

const outOfBounds = (path: string, message: string) => apiError('setting_out_of_bounds', message, [{ path, code: 'setting_out_of_bounds', message }]);

const RETENTION_WORDS = {
  messageMonths: ['Messages are kept', 'months'],
  contentDays: ['The content of messages is kept', 'days'],
  eventDays: ['Events are kept', 'days'],
  customEventMonths: ['Custom events are kept', 'months'],
} as const satisfies Record<keyof EmailRetention, readonly [string, string]>;

/**
 * EM-003 with the rows of 7.2: the caller has checked the role, this checks what a key may not do
 * and the bounds. The row is locked, though not against who queues messages, so that turning key
 * sending off never waits for a staging to end. What a request repeats without changing is no
 * change: a key that sends back the settings it read is refused nothing, and the activity says
 * nothing. Turning key sending off holds what a key scheduled or released (EM-153).
 */
export async function updateEmailDatabase(ctx: AppContext, databaseId: string, principal: Principal, patch: EmailDatabasePatch): Promise<EmailDatabaseRow> {
  const limits = ctx.env.limits;
  const byKey = principal.kind === 'credential';
  // It runs again after a deadlock: turning key sending off holds what the queue and people are at work on.
  return contactTransaction(ctx, async (tx) => {
    const [database] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, databaseId)).for('no key update').limit(1);
    if (!database) throw apiError('email_database_not_found', 'That email database does not exist.');
    const set: Partial<typeof emailDatabases.$inferInsert> = {};
    const record = (kind: Parameters<typeof recordEmailActivity>[1]['kind'], details: Record<string, unknown>) => recordEmailActivity(tx, { databaseId, kind, principal, details });

    if (patch.name !== undefined) set.name = patch.name;
    if (patch.timezone !== undefined) set.timezone = readTimezone(patch.timezone);
    // It moves the night of everybody without a timezone of their own, which is not for a key to do (the matrix of 7.2).
    if (byKey && set.timezone !== undefined && set.timezone !== database.timezone && nightOf(database) !== null) throw personOnly('change the timezone while quiet hours are on, since the night moves with it');
    // The days counted so far stay those of the zone they were counted in. A second later, so that who counts before this commits, and reads the old zone, finds the same day again when it corrects a figure. ponytail: twenty changes are remembered.
    if (set.timezone !== undefined && set.timezone !== database.timezone) set.previousTimezones = [...database.previousTimezones, { timezone: database.timezone, until: new Date(Date.now() + 1_000).toISOString() }].slice(-20);
    if (patch.defaultLanguage !== undefined) set.defaultLanguage = readLanguage(patch.defaultLanguage);

    const tracking = { clicks: patch.tracking?.clicks ?? database.trackClicks, opens: patch.tracking?.opens ?? database.trackOpens };
    if (tracking.clicks !== database.trackClicks || tracking.opens !== database.trackOpens) {
      if (byKey) throw personOnly('change what is tracked');
      Object.assign(set, { trackClicks: tracking.clicks, trackOpens: tracking.opens });
      await record('tracking_changed', { before: { clicks: database.trackClicks, opens: database.trackOpens }, after: tracking });
    }

    const kept = effectiveEmailRetention(database, limits);
    const retention: EmailRetention = {
      messageMonths: patch.retention?.messageMonths ?? kept.messageMonths,
      contentDays: patch.retention?.contentDays ?? kept.contentDays,
      eventDays: patch.retention?.eventDays ?? kept.eventDays,
      customEventMonths: patch.retention?.customEventMonths ?? kept.customEventMonths,
    };
    const fields = Object.keys(RETENTION_WORDS) as (keyof EmailRetention)[];
    if (fields.some((field) => retention[field] !== kept[field])) {
      const bounds = emailRetentionBounds(limits);
      for (const field of fields) {
        const { min, max } = bounds[field];
        const [subject, unit] = RETENTION_WORDS[field];
        if (retention[field] < min || retention[field] > max) throw outOfBounds(`retention.${field}`, `${subject} from ${min} to ${max.toLocaleString('en-US')} ${unit} on this deployment.`);
      }
      if (retention.contentDays > daysInMonths(retention.messageMonths)) {
        const months = `${retention.messageMonths} ${retention.messageMonths === 1 ? 'month' : 'months'}`;
        throw outOfBounds('retention.contentDays', `Messages are kept ${months}, and their content cannot be kept longer: at most ${daysInMonths(retention.messageMonths)} days.`);
      }
      // Of the operator's bounds alone it may be shorter already, which nobody here can help.
      const cap = capOf(database);
      if (cap !== null && retention.messageMonths < kept.messageMonths && leastDaysInMonths(retention.messageMonths) < cap.days) {
        throw outOfBounds('retention.messageMonths', `The frequency cap counts the messages of ${cap.days} days, so they cannot be kept for less. Keep them longer, or have the cap look back less.`);
      }
      const goalHours = retention.messageMonths < kept.messageMonths ? await longestOpenGoal(tx, databaseId) : 0;
      if (goalHours > leastDaysInMonths(retention.messageMonths) * 24) {
        throw outOfBounds('retention.messageMonths', `The goal of a sending looks at what people do for ${Math.ceil(goalHours / 24)} days after its messages, so they cannot be kept for less until it is over.`);
      }
      Object.assign(set, { messageRetentionMonths: retention.messageMonths, contentRetentionDays: retention.contentDays, eventRetentionDays: retention.eventDays, customEventMonths: retention.customEventMonths });
      await record('retention_changed', { before: kept, after: retention });
    }

    if (patch.keySending !== undefined && patch.keySending !== database.keySending) {
      if (byKey && patch.keySending) throw personOnly('let keys send to many people');
      set.keySending = patch.keySending;
      await record('key_sending_changed', { keySending: patch.keySending });
      if (!patch.keySending) await holdForKeySending(tx, databaseId, principal);
    }

    const before = effectiveEmailKeyLimits(database, limits);
    const ceilings = { ...database };
    for (const { name, column, max } of KEY_LIMITS) {
      const asked = patch.keyLimits?.[name];
      // Stored only when it changes: a repeated default stays the operator's to move.
      if (asked === undefined || asked === before[name]) continue;
      if (asked !== null && (asked < 1 || asked > limits[max])) {
        throw outOfBounds(`keyLimits.${name}`, `This limit is from 1 to ${limits[max].toLocaleString('en-US')} on this deployment.`);
      }
      ceilings[column] = asked;
      set[column] = asked;
    }
    const after = effectiveEmailKeyLimits(ceilings, limits);
    if (KEY_LIMITS.some(({ name }) => after[name] !== before[name])) {
      if (byKey && KEY_LIMITS.some(({ name }) => after[name] > before[name])) throw personOnly('raise what a key may send');
      await record('key_limits_changed', { before, after });
    }

    if (Object.keys(set).length === 0) return database;
    const [row] = await tx.update(emailDatabases).set({ ...set, updatedAt: new Date() }).where(eq(emailDatabases.id, databaseId)).returning();
    return row!;
  });
}

// --- Deletion ---------------------------------------------------------------

/** EM-005: several countries require an unsubscribe link to work for 30 to 60 days. */
const UNSUBSCRIBE_LINK_DAYS = 60;

export const EMAIL_DELETION_NOTICE =
  'Deleting removes the contacts and their consent, the lists, the content, the newsletters with their public pages, the messages and their reports, the connections with their credentials, the webhooks, the memberships, invitations and notification settings. People who receive earlier messages can no longer unsubscribe through their links, and the images of those messages disappear. The conversations of the support databases linked to it stay, without the originals of their emails. The suppressions and opt-outs go too: export them first, and carry them to any tool that writes to these people next. That export cannot name a contact you deleted: only a keyed hash of the address was kept, to refuse it here.';

/** EM-005: how many replies of these support databases wait to leave by email, and were handed to no provider. `databaseIds` is a subquery. */
export async function repliesWaiting(db: Db, databaseIds: SQL): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    select count(distinct d.entry_id)::int as n from support_deliveries d left join email_messages m on m.id = d.message_id
    where d.support_database_id in (${databaseIds}) and d.channel = 'email' and d.state = 'waiting' and (d.message_id is null or m.state in ('pending', 'queued') or (m.state = 'sending' and m.batch_id is null))`);
  return rows[0]!.n;
}

/** EM-004 to EM-006, FD-008. */
export async function emailDeletionImpact(ctx: AppContext, database: EmailDatabaseRow) {
  const figures = await ctx.db.execute<{ contacts: string; subscribed: string; newsletters: string; messages: string }>(sql`
    select
      (select count(*) from email_contacts where email_database_id = ${database.id}) as contacts,
      (select count(distinct s.contact_id) from email_subscriptions s join email_lists l on l.id = s.list_id
        where l.email_database_id = ${database.id} and s.state = 'subscribed') as subscribed,
      (select count(*) from email_newsletters where email_database_id = ${database.id}) as newsletters,
      (select count(*) from email_messages where email_database_id = ${database.id}) as messages`);
  const since = new Date(ctx.now() - UNSUBSCRIBE_LINK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const [marketing] = await ctx.db
    .select({ day: emailCounters.day })
    .from(emailCounters)
    .where(
      and(
        eq(emailCounters.emailDatabaseId, database.id),
        eq(emailCounters.dimension, 'total'),
        gte(emailCounters.day, since),
        eq(emailCounters.stream, 'marketing'),
        eq(emailCounters.onTestConnection, false),
        gt(emailCounters.accepted, 0),
      ),
    )
    .orderBy(desc(emailCounters.day))
    .limit(1);
  const row = figures.rows[0]!;
  // EM-004, EM-005: how many, and not which: their names are for their own members.
  const linked = eq(supportDatabases.emailDatabaseId, database.id);
  return {
    contacts: Number(row.contacts),
    subscribedContacts: Number(row.subscribed),
    newsletters: Number(row.newsletters),
    messages: Number(row.messages),
    supportDatabases: await ctx.db.$count(supportDatabases, linked),
    supportRepliesWaiting: await repliesWaiting(ctx.db, sql`select id from support_databases where ${linked}`),
    sendingsInProgress: await emailSendingsInProgress(ctx.db, sql`select ${database.id}`),
    /** The day from which the unsubscribe links of the last marketing messages are no longer required; null when none is recent. */
    unsubscribeLinksUntil: marketing ? new Date(Date.parse(`${marketing.day}T00:00:00Z`) + UNSUBSCRIBE_LINK_DAYS * 86_400_000).toISOString().slice(0, 10) : null,
    remainsAtProvider: await remainsAtProvider(ctx, database.id),
    notice: EMAIL_DELETION_NOTICE,
  };
}

/** EM-006: what was created at a provider and stays there: domains, and what setting up events made. */
async function remainsAtProvider(ctx: AppContext, databaseId: string): Promise<{ connectionId: string; connection: string; kind: string; name: string }[]> {
  const connections = await ctx.db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, databaseId)).orderBy(emailConnections.createdAt);
  const domains = await ctx.db.select({ connectionId: emailDomains.connectionId, name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.emailDatabaseId, databaseId)).orderBy(emailDomains.name);
  return connections.flatMap((connection) => [
    ...domains.filter((domain) => domain.connectionId === connection.id).map((domain) => ({ connectionId: connection.id, connection: connection.name, kind: 'domain', name: domain.name })),
    ...connection.providerResources.map((resource) => ({ connectionId: connection.id, connection: connection.name, ...resource })),
  ]);
}

/**
 * EM-004, EM-005: refused while a sending is in progress. The row takes everything with it by
 * cascade but the notification rows, deleted here, and the four large tables, left to the worker
 * with the storage keys and the event store's copy (services/email/removals.ts).
 */
/**
 * Keeps an email database in place for a transaction that will write under it. Take it before any other
 * lock: its deletion takes this one first, and then those of its rows, so the other order waits for ever.
 * `no key update` also lets one such transaction through at a time.
 */
export async function lockEmailDatabase(tx: Db, databaseId: string, strength: 'key share' | 'no key update' = 'key share'): Promise<void> {
  const locked = await tx.execute(sql`select id from email_databases where id = ${databaseId} for ${sql.raw(strength)}`);
  if (locked.rows.length === 0) throw apiError('email_database_not_found', 'That email database does not exist.');
}

/** False, and nothing is deleted, while a support database is linked: `deleteLinkedEmailDatabase` of services/support/channel.ts, which the route calls, unlinks them first. */
export async function deleteEmailDatabase(ctx: AppContext, databaseId: string): Promise<boolean> {
  const ids = sql`select ${databaseId}`;
  const deleted = await ctx.db.transaction(async (tx) => {
    // Whoever links one waits for this lock, and then finds no email database.
    await tx.execute(sql`select id from email_databases where id = ${databaseId} for update`);
    if ((await tx.execute(sql`select 1 from support_databases where email_database_id = ${databaseId} limit 1`)).rows.length > 0) return false;
    await recordEmailRemoval(tx, ids);
    await assertNoEmailSendingInProgress(tx, ids);
    await deleteNotificationRows(tx, ids);
    // EM-106: with the link. Nobody could withdraw here any more.
    await queueClickRemoval(tx, databaseId, null);
    const deleted = await tx.delete(emailDatabases).where(eq(emailDatabases.id, databaseId)).returning({ id: emailDatabases.id });
    if (!deleted[0]) throw apiError('email_database_not_found', 'That email database does not exist.');
    return true;
  });
  if (deleted) forgetTrackedLinks();
  return deleted;
}
