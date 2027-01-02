import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { AnalyticsNotificationKind, EndReason, ExperimentActivityKind, ExperimentActor } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { analyticsExperimentActivity, analyticsExperimentRuns, projectCredentials, users } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';

/** The activity of an experiment (Experiments PRD EX-071), and what of it goes to Slack (EX-070). */

/** EX-070: a run that ends otherwise was ended by somebody, who knows. */
const ANNOUNCED_ENDS: readonly unknown[] = ['longest', 'split_changed', 'config_unpublished', 'config_deleted'] satisfies EndReason[];

function announcedAs(kind: ExperimentActivityKind, details: { reason?: unknown; again?: unknown; decided?: unknown }): AnalyticsNotificationKind | null {
  switch (kind) {
    case 'verdict':
      // Once a run, and before its decision: what it says next is kept, and not announced.
      return details.again || details.decided ? null : 'experiment_verdict';
    case 'untrusted':
      return 'experiment_untrusted';
    case 'guardrail_harmed':
      return 'experiment_guardrail';
    case 'ended':
      return ANNOUNCED_ENDS.includes(details.reason) ? 'experiment_ended' : null;
    default:
      return null;
  }
}

/** In the transaction of what it records, with the delivery when the kind is announced. Without an actor it is Inlet itself. Returns the entry's ID. */
export async function recordExperimentActivity(tx: Db, run: { experimentId: string; runId: number | null }, kind: ExperimentActivityKind, details: Record<string, unknown>, actor?: Principal): Promise<number> {
  const by = actor ? actorOf(actor) : { userId: null, credentialId: null };
  const [row] = await tx
    .insert(analyticsExperimentActivity)
    .values({ ...run, kind, details, actorUserId: by.userId, actorCredentialId: by.credentialId })
    .returning({ id: analyticsExperimentActivity.id });
  const announced = announcedAs(kind, details);
  if (announced) {
    await tx.execute(sql`
      insert into notification_deliveries (kind, experiment_activity_id, feedback_database_id)
      select ${announced}::inlet_delivery_kind, ${row!.id}, s.feedback_database_id
        from analytics_experiments e join slack_notifications s on s.feedback_database_id = e.analytics_database_id
       where e.id = ${run.experimentId} and s.enabled and s.webhook_url is not null and not ${announced} = any(s.muted_kinds)`);
  }
  return row!.id;
}

export const namedActor = (userId: string | null, credentialId: string | null, userName: string | null, keyLabel: string | null): ExperimentActor =>
  userId ? { kind: 'user', id: userId, name: userName } : credentialId ? { kind: 'key', id: credentialId, name: keyLabel } : null;

/** Newest first. `run` is the number of the run, and null for what is not of one. */
export async function listExperimentActivity(ctx: AppContext, experimentId: string, page: { before?: number | undefined; limit: number }) {
  const a = analyticsExperimentActivity;
  const rows = await ctx.db
    .select({ entry: a, run: analyticsExperimentRuns.number, userName: users.displayName, keyLabel: projectCredentials.label })
    .from(a)
    .leftJoin(analyticsExperimentRuns, eq(analyticsExperimentRuns.id, a.runId))
    .leftJoin(users, eq(users.id, a.actorUserId))
    .leftJoin(projectCredentials, eq(projectCredentials.id, a.actorCredentialId))
    .where(and(eq(a.experimentId, experimentId), page.before === undefined ? undefined : lt(a.id, page.before)))
    .orderBy(desc(a.id))
    .limit(page.limit + 1);
  const activity = rows.slice(0, page.limit).map(({ entry, run, userName, keyLabel }) => ({
    id: entry.id,
    kind: entry.kind,
    run,
    actor: namedActor(entry.actorUserId, entry.actorCredentialId, userName, keyLabel),
    details: entry.details,
    at: entry.createdAt.toISOString(),
  }));
  return { activity, nextCursor: rows.length > page.limit ? String(activity.at(-1)!.id) : null };
}
