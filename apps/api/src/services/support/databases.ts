import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportAddresses, supportAttachments, supportConversations, supportDatabases, type SupportDatabaseRow } from '../../db/schema.js';
import type { OperatorLimits } from '../../env.js';
import { randomToken } from '../../lib/crypto.js';
import { apiError, errors } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { invalidField, personOnly, readLanguage } from '../email/databases.js';
import { deleteNotificationRows } from '../projects.js';
import { savedReplyGaps } from '@inlet/shared/support-core';
import { here } from '../email/hold.js';
import { recordSupportActivity } from './activity.js';
import { forgetDatabaseAnswers } from './live.js';
import { forgetEmailsOfDatabase, forgetSentBy } from './forgotten-mail.js';
import { readTexts } from './library.js';
import { forgetSupportDatabase } from './proof.js';
import { purgeSupportFiles } from './uploads.js';
import { inDatabase } from './timeline.js';

/**
 * Support databases (SU-001 to SU-005): creation, the settings a read reports and a change checks,
 * deletion and its impact. PostgreSQL only, and nothing needed from the operator (SU-002).
 */

const notFound = () => apiError('support_database_not_found', 'That support database does not exist.');

/** SU-019. */
const AUTO_SOLVE_DAYS = { min: 1, max: 90 };
/** SU-065. */
const EMAIL_DELAY_MINUTES_MAX = 1_440;
/** SU-124. */
const REPLY_TARGET_HOURS = { min: 1, max: 168 };

export const supportRetentionBounds = (limits: OperatorLimits) => ({ min: limits.supportRetentionMonthsMin, max: limits.supportRetentionMonthsMax });

/**
 * SU-140, FD-032: the retention in force, in months, at the operator's current bounds; null keeps
 * without limit. Narrowing the bounds rewrites nobody's row.
 */
export function effectiveSupportRetention(row: Pick<SupportDatabaseRow, 'retentionMonths'>, limits: OperatorLimits): number | null {
  const { min, max } = supportRetentionBounds(limits);
  return row.retentionMonths === null ? null : Math.min(max, Math.max(min, row.retentionMonths));
}

/** SU-001. The project row is key-share locked, as for the other types, so a creation racing its project's deletion answers 404. */
export async function createSupportDatabase(
  ctx: AppContext,
  input: { projectId: string; name: string; publicName?: string | undefined; defaultLanguage?: string | undefined; principal: Principal },
): Promise<SupportDatabaseRow> {
  const defaultLanguage = readLanguage(input.defaultLanguage ?? 'en');
  return ctx.db.transaction(async (tx) => {
    const project = await tx.execute(sql`select id from projects where id = ${input.projectId} for key share`);
    if (project.rows.length === 0) throw errors.projectNotFound();
    const [database] = await tx
      .insert(supportDatabases)
      .values({
        id: newId('supportDatabase'),
        projectId: input.projectId,
        name: input.name,
        publicName: input.publicName ?? input.name,
        defaultLanguage,
        secret: randomToken(),
        // Section 11: nothing of one made under a hold comes from a backup.
        releasedHoldLabel: ctx.env.INLET_EMAIL_HOLD || null,
        holdLabelsIn: here,
        createdBy: actorOf(input.principal).userId,
      })
      .returning();
    return database!;
  });
}

export type SupportDatabasePatch = {
  [K in 'name' | 'publicName' | 'defaultLanguage' | 'userTokensRequired' | 'autoSolveDays' | 'keyReplies' | 'keyReplyName' | 'retentionMonths' | 'emailDelayMinutes' | 'commonSignature' | 'acknowledges' | 'acknowledgements' | 'replyTargetHours' | 'ratings']?: SupportDatabaseRow[K] | undefined;
};

/** What needs an Admin of the database or the project (SU-003); a name alone takes a Creator (Foundations 9.6). */
export function changesSupportSettings(patch: SupportDatabasePatch): boolean {
  return Object.entries(patch).some(([field, value]) => field !== 'name' && value !== undefined);
}

/** Recorded by name alone: the activity holds no text (SU-134). */
const TEXTS = ['publicName', 'keyReplyName', 'commonSignature', 'acknowledgements'] as const;
const VALUES = ['defaultLanguage', 'userTokensRequired', 'autoSolveDays', 'retentionMonths', 'acknowledges', 'emailDelayMinutes', 'replyTargetHours', 'ratings'] as const;

/** SU-061, by canonical language. No text at all is for one that is off. */
function readAcknowledgements(given: Record<string, string>): Record<string, string> {
  if (Object.keys(given).length === 0) return {};
  const texts = readTexts(given, 'acknowledgements');
  for (const [language, text] of Object.entries(texts)) {
    if (savedReplyGaps(text).length > 0) throw invalidField(`acknowledgements.${language}`, 'Values such as {{name}} are of saved replies, and would be sent as they are written.');
  }
  return texts;
}
/** Two that hold the same are the same: PostgreSQL keeps the languages in an order of its own. */
const isSame = (a: unknown, b: unknown): boolean => {
  const flat = (value: unknown) => (typeof value === 'object' && value !== null ? JSON.stringify(Object.entries(value).sort(([x], [y]) => (x < y ? -1 : 1))) : value);
  return flat(a) === flat(b);
};

/**
 * SU-003 with the rows of 7.3: the caller has checked the role, this checks what a key may not do
 * and the bounds. What a request repeats without changing is no change: a key that sends back the
 * settings it read is refused nothing, and the activity says nothing.
 */
export async function updateSupportDatabase(ctx: AppContext, databaseId: string, principal: Principal, patch: SupportDatabasePatch): Promise<SupportDatabaseRow> {
  const limits = ctx.env.limits;
  const byKey = principal.kind === 'credential';
  const change = inDatabase(ctx, databaseId, async (tx) => {
    const [row] = await tx.select().from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update').limit(1);
    if (!row) throw notFound();
    const current = { ...row, retentionMonths: effectiveSupportRetention(row, limits) };
    const asked = { ...patch, ...(patch.defaultLanguage === undefined ? {} : { defaultLanguage: readLanguage(patch.defaultLanguage) }), ...(patch.acknowledgements && { acknowledgements: readAcknowledgements(patch.acknowledgements) }) };
    const set = Object.fromEntries(Object.entries(asked).filter(([field, value]) => value !== undefined && !isSame(value, current[field as keyof SupportDatabasePatch]))) as SupportDatabasePatch;
    if (Object.keys(set).length === 0) return row;

    if (byKey) {
      if (set.publicName !== undefined) throw personOnly('change the public name');
      if (set.keyReplyName !== undefined) throw personOnly('change the name shown on key replies');
      if (set.keyReplies) throw personOnly('let keys reply to people');
      if (set.commonSignature !== undefined) throw personOnly('change the common signature');
      if (set.acknowledges !== undefined || set.acknowledgements !== undefined) throw personOnly('change the acknowledgement');
    }
    const after = { ...row, ...set };
    if (after.acknowledges && after.acknowledgements[after.defaultLanguage] === undefined) {
      throw invalidField('acknowledgements', `Write the acknowledgement in ${after.defaultLanguage}, the default language: whoever writes in a language that has no text is sent that one.`);
    }
    if (typeof set.emailDelayMinutes === 'number' && (set.emailDelayMinutes < 0 || set.emailDelayMinutes > EMAIL_DELAY_MINUTES_MAX)) {
      throw invalidField('emailDelayMinutes', `A reply waits from 0 to ${EMAIL_DELAY_MINUTES_MAX.toLocaleString('en-US')} minutes to be read in the application before it is emailed.`);
    }
    const bounds = supportRetentionBounds(limits);
    if (typeof set.retentionMonths === 'number' && (set.retentionMonths < bounds.min || set.retentionMonths > bounds.max)) {
      throw invalidField('retentionMonths', `Conversations are kept from ${bounds.min} to ${bounds.max} months on this deployment.`);
    }
    if (typeof set.autoSolveDays === 'number' && (set.autoSolveDays < AUTO_SOLVE_DAYS.min || set.autoSolveDays > AUTO_SOLVE_DAYS.max)) {
      throw invalidField('autoSolveDays', `A waiting conversation is solved by itself after ${AUTO_SOLVE_DAYS.min} to ${AUTO_SOLVE_DAYS.max} days.`);
    }
    if (typeof set.replyTargetHours === 'number' && (set.replyTargetHours < REPLY_TARGET_HOURS.min || set.replyTargetHours > REPLY_TARGET_HOURS.max)) {
      throw invalidField('replyTargetHours', `The reply target is from ${REPLY_TARGET_HOURS.min} to ${REPLY_TARGET_HOURS.max} hours.`);
    }

    const values = VALUES.filter((field) => set[field] !== undefined);
    const changed = [...TEXTS.filter((field) => set[field] !== undefined), ...values];
    if (changed.length > 0) {
      const of = (from: SupportDatabasePatch) => Object.fromEntries(values.map((field) => [field, from[field]]));
      await recordSupportActivity(tx, { databaseId, kind: 'settings_changed', principal, details: { changed, before: of(current), after: of(set) } });
    }
    if (set.keyReplies !== undefined) await recordSupportActivity(tx, { databaseId, kind: 'key_replies_changed', principal, details: { keyReplies: set.keyReplies } });

    const [updated] = await tx.update(supportDatabases).set({ ...set, updatedAt: new Date() }).where(eq(supportDatabases.id, databaseId)).returning();
    return updated!;
  });
  // In force for the next client request, and after a failure too: it may have been done.
  return change.finally(() => {
    forgetSupportDatabase(databaseId);
    // Whether a conversation can be rated is in every answer.
    if (patch.ratings !== undefined) forgetDatabaseAnswers(databaseId);
  });
}

export const SUPPORT_DELETION_NOTICE =
  'Deleting removes the conversations with their entries, attachments and participants, the tags, saved replies, blocks and webhooks, the memberships, invitations and notification settings. People can no longer read their conversations in the application. The export contains no attachment: download those you need first. A mailbox that forwards to one of its support addresses goes on forwarding, and nobody receives that mail: end it there.';

/** SU-004, FD-008. An image no entry holds is nobody's to miss, and is not counted. */
export async function supportDeletionImpact(db: Db, databaseId: string) {
  const c = supportConversations;
  const [counts] = await db
    .select({
      conversations: sql<number>`count(*)::int`,
      waitingForTeam: sql<number>`(count(*) filter (where ${c.state} in ('new', 'open') and ${c.filteredReason} is null))::int`,
    })
    .from(c)
    .where(and(eq(c.supportDatabaseId, databaseId), isNull(c.mergedInto)));
  const attachments = await db.$count(supportAttachments, and(eq(supportAttachments.supportDatabaseId, databaseId), isNotNull(supportAttachments.entryId)));
  const addresses = await db.select({ address: supportAddresses.address }).from(supportAddresses).where(eq(supportAddresses.supportDatabaseId, databaseId)).orderBy(supportAddresses.address);
  return { ...counts!, attachments, addresses: addresses.map(({ address }) => address), notice: SUPPORT_DELETION_NOTICE };
}

/** SU-004: the row takes everything with it by cascade but the notification rows, the files, and what the email log holds of its messages (SU-018). */
export async function deleteSupportDatabase(ctx: AppContext, database: SupportDatabaseRow, confirm: string): Promise<void> {
  if (confirm.trim() !== database.name) throw apiError('confirmation_mismatch', 'Repeat the exact name of the support database as `confirm` to delete it.');
  try {
    await forgetEmailsOfDatabase(ctx, database.id);
    await ctx.db.transaction(async (tx) => {
      await purgeSupportFiles(tx, sql`select ${database.id}`);
      await forgetSentBy(tx, database.id);
      await deleteNotificationRows(tx, sql`select ${database.id}`);
      const deleted = await tx.delete(supportDatabases).where(eq(supportDatabases.id, database.id)).returning({ id: supportDatabases.id });
      if (!deleted[0]) throw notFound();
    });
  } finally {
    forgetSupportDatabase(database.id);
  }
}
