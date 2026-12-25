import type { Db } from '../../db/index.js';
import { supportActivity } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';

/** The activity log of a support database (SU-134). Every piece adds the kinds of what it records. */
export const SUPPORT_ACTIVITY_KINDS = ['settings_changed', 'key_replies_changed', 'member_invited', 'sender_blocked', 'sender_unblocked', 'conversation_deleted', 'conversations_unassigned'] as const;

export type SupportActivityKind = (typeof SUPPORT_ACTIVITY_KINDS)[number];

/**
 * Called in the transaction of what it records. `principal` null means Inlet itself. `details`
 * holds counts, and settings before and after; never a text or an address. Returns the entry's ID.
 */
export async function recordSupportActivity(
  tx: Db,
  entry: { databaseId: string; kind: SupportActivityKind; principal: Principal | null; subjectId?: string; details?: Record<string, unknown> },
): Promise<number> {
  const actor = entry.principal ? actorOf(entry.principal) : { userId: null, credentialId: null };
  const [row] = await tx
    .insert(supportActivity)
    .values({
      supportDatabaseId: entry.databaseId,
      kind: entry.kind,
      actorUserId: actor.userId,
      actorCredentialId: actor.credentialId,
      subjectId: entry.subjectId ?? null,
      details: entry.details ?? {},
    })
    .returning({ id: supportActivity.id });
  return row!.id;
}
