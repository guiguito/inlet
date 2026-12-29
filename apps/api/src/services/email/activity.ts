import { and, desc, eq, lt } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailActivity, emailSendings, projectCredentials, users } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';

/**
 * The activity log of an email database (EM-120). Every piece adds the kinds of what it records;
 * the list is what `GET /activity` can answer and what the interface has words for.
 */
export const EMAIL_ACTIVITY_KINDS = [
  'tracking_changed', 'retention_changed', 'key_sending_changed', 'key_limits_changed', 'member_invited', 'contacts_batch', 'contact_deleted', 'list_deleted', 'suppression_lifted',
  'connection_added', 'connection_changed', 'connection_deleted', 'connection_paused', 'connection_resumed', 'stream_assigned', 'sender_created', 'sender_changed', 'sender_deleted', 'test_sent', 'diagnostic_sent',
  'contacts_bulk', 'import_finished', 'import_failed', 'confirmation_published',
  'webhook_created', 'webhook_changed', 'webhook_secret_rotated', 'webhook_paused', 'webhook_resumed', 'webhook_disabled', 'webhook_deleted',
  'domain_added', 'domain_changed', 'domain_paused', 'domain_resumed', 'domain_deleted', 'receiving_domain_added', 'receiving_domain_set_up', 'receiving_domain_deleted', 'link_domain_changed', 'provider_suppressions_read',
  'guard_limits_changed', 'cap_changed', 'quiet_hours_changed', 'warmup_started', 'warmup_changed', 'warmup_ended',
  'restore_released',
  'sending_sent', 'sending_scheduled', 'sending_unscheduled', 'sending_updated', 'sending_confirmed', 'sending_paused', 'sending_resumed', 'sending_stopped', 'sending_finished', 'sending_failed', 'sending_held', 'sending_retried', 'wave_released', 'variant_chosen', 'analytics_linked', 'newsletter_deleted',
  'welcome_published', 'welcome_switched', 'automatic_released', 'automatic_dropped',
] as const;

export type EmailActivityKind = (typeof EMAIL_ACTIVITY_KINDS)[number];

/**
 * Called in the transaction of what it records. `principal` null means Inlet itself: the guard, a
 * worker. `details` holds counts, and settings before and after; never an address (EM-120).
 * `actor` in its place for who started what a worker finished. Returns the entry's ID, which a
 * notification can be sourced from (EM-123).
 */
export async function recordEmailActivity(
  tx: Db,
  entry: { databaseId: string; kind: EmailActivityKind; principal: Principal | null; actor?: ReturnType<typeof actorOf>; subjectId?: string; details?: Record<string, unknown> },
): Promise<number> {
  const actor = entry.actor ?? (entry.principal ? actorOf(entry.principal) : { userId: null, credentialId: null });
  const [row] = await tx
    .insert(emailActivity)
    .values({
      emailDatabaseId: entry.databaseId,
      kind: entry.kind,
      actorUserId: actor.userId,
      actorCredentialId: actor.credentialId,
      subjectId: entry.subjectId ?? null,
      details: entry.details ?? {},
    })
    .returning({ id: emailActivity.id });
  return row!.id;
}

/** Newest first, a page at a time. An actor whose account or key is gone keeps its ID and has no name. */
export async function listEmailActivity(ctx: AppContext, databaseId: string, page: { before?: number | undefined; limit: number }) {
  const rows = await ctx.db
    .select({ entry: emailActivity, userName: users.displayName, keyLabel: projectCredentials.label, sendingName: emailSendings.name })
    .from(emailActivity)
    .leftJoin(users, eq(users.id, emailActivity.actorUserId))
    .leftJoin(projectCredentials, eq(projectCredentials.id, emailActivity.actorCredentialId))
    .leftJoin(emailSendings, eq(emailSendings.id, emailActivity.subjectId))
    .where(and(eq(emailActivity.emailDatabaseId, databaseId), page.before === undefined ? undefined : lt(emailActivity.id, page.before)))
    .orderBy(desc(emailActivity.id))
    .limit(page.limit + 1);
  const activity = rows.slice(0, page.limit).map(({ entry, userName, keyLabel, sendingName }) => ({
    id: entry.id,
    kind: entry.kind as EmailActivityKind,
    actor: entry.actorUserId
      ? { kind: 'user' as const, id: entry.actorUserId, name: userName }
      : entry.actorCredentialId
        ? { kind: 'key' as const, id: entry.actorCredentialId, name: keyLabel }
        : null,
    subjectId: entry.subjectId,
    sendingName,
    details: entry.details,
    createdAt: entry.createdAt,
  }));
  return { activity, nextCursor: rows.length > page.limit ? String(activity.at(-1)!.id) : null };
}
