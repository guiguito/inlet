import { and, desc, eq, isNull } from 'drizzle-orm';
import { newId, type Role } from '@inlet/shared';
import type { AppContext } from '../context.js';
import type { Db } from '../db/index.js';
import {
  feedbackDatabaseMemberships,
  feedbackDatabases,
  invitations,
  projectMemberships,
  projects,
  users,
  type InvitationRow,
  crashDatabaseMemberships,
  crashDatabases,
  analyticsDatabaseMemberships,
  analyticsDatabases,
  configDatabaseMemberships,
  configDatabases,
  emailDatabaseMemberships,
  emailDatabases,
  supportDatabaseMemberships,
  supportDatabases,
} from '../db/schema.js';
import { apiError, errors } from '../lib/errors.js';
import type { Principal } from './access.js';
import { actorOf } from './config-databases.js';
import { recordEmailActivity } from './email/activity.js';
import { recordSupportActivity } from './support/activity.js';
import { holdSupportDatabases, releaseAssignments } from './support/assignments.js';
import { shareDatabase } from './support/timeline.js';
import { hashPassword, randomToken, sha256 } from '../lib/crypto.js';

/**
 * Invitations (FR-001A, FR-005 to FR-007, journey 7.4).
 *
 * An invitation is the only way an account comes into existence apart from the
 * deployment bootstrap. It is single-use, expiring, revocable before redemption, and
 * grants exactly the role and scope recorded on it whatever address the redeemer uses
 * (FR-007). Possession of the link is the only proof of identity the MVP asks for
 * (FR-005), so the token is high-entropy and only its hash is stored.
 */

/** Section 17: seven days, long enough to reach someone and short enough to lapse. */
export const INVITATION_TTL_DAYS = 7;

export type InvitationScope =
  | { kind: 'project'; projectId: string }
  | { kind: 'feedbackDatabase'; feedbackDatabaseId: string }
  /** FD-007: the third scope, Release 6. */
  | { kind: 'crashDatabase'; crashDatabaseId: string }
  /** FD-007: the fourth scope, Release 8. */
  | { kind: 'analyticsDatabase'; analyticsDatabaseId: string }
  /** Foundations 10.6: the fifth scope, Release 9. */
  | { kind: 'configDatabase'; configDatabaseId: string }
  /** Foundations 10.6: the sixth scope, Release 10. */
  | { kind: 'emailDatabase'; emailDatabaseId: string }
  /** Foundations 10.6: the seventh scope, Release 13. */
  | { kind: 'supportDatabase'; supportDatabaseId: string };

export type InvitationScopeName = 'project' | 'feedback_database' | 'crash_database' | 'analytics_database' | 'config_database' | 'email_database' | 'support_database';

function scopeOfRow(row: InvitationRow): InvitationScopeName {
  if (row.projectId) return 'project';
  if (row.analyticsDatabaseId) return 'analytics_database';
  if (row.configDatabaseId) return 'config_database';
  if (row.emailDatabaseId) return 'email_database';
  if (row.supportDatabaseId) return 'support_database';
  return row.crashDatabaseId ? 'crash_database' : 'feedback_database';
}

export type InvitationView = {
  id: string;
  role: Role;
  scope: InvitationScopeName;
  projectId: string | null;
  feedbackDatabaseId: string | null;
  crashDatabaseId: string | null;
  analyticsDatabaseId: string | null;
  configDatabaseId: string | null;
  emailDatabaseId: string | null;
  supportDatabaseId: string | null;
  /** What the invitation grants access to, for a listing that reads without a join. */
  scopeName: string;
  status: 'pending' | 'redeemed' | 'revoked' | 'expired';
  createdAt: Date;
  expiresAt: Date;
  redeemedAt: Date | null;
  redeemedByEmail: string | null;
  revokedAt: Date | null;
};

/** The public view of an unredeemed invitation, shown before someone accepts it. */
export type InvitationPreview = {
  role: Role;
  scope: InvitationScopeName;
  scopeName: string;
  projectName: string;
  expiresAt: Date;
  /** Whether the redeemer has to choose a password, or is already signed in. */
  requiresAccount: boolean;
};

export function invitationStatus(row: InvitationRow): InvitationView['status'] {
  if (row.revokedAt) return 'revoked';
  if (row.redeemedAt) return 'redeemed';
  if (row.expiresAt.getTime() <= Date.now()) return 'expired';
  return 'pending';
}

/**
 * FR-071A: a feedback-database assignment cannot reduce a project Admin's access, and
 * the product must not offer one. Refusing it here means no route can create one by
 * mistake, whatever the interface does.
 */
async function assertAssignable(db: Db, scope: InvitationScope, role: Role): Promise<void> {
  if (scope.kind === 'project' || role === 'admin') return;
  if (scope.kind === 'crashDatabase') {
    const rows = await db.select({ id: crashDatabases.id }).from(crashDatabases).where(eq(crashDatabases.id, scope.crashDatabaseId)).limit(1);
    if (!rows[0]) throw apiError('crash_database_not_found', 'That crash database does not exist.');
    return;
  }
  if (scope.kind === 'analyticsDatabase') {
    const rows = await db.select({ id: analyticsDatabases.id }).from(analyticsDatabases).where(eq(analyticsDatabases.id, scope.analyticsDatabaseId)).limit(1);
    if (!rows[0]) throw apiError('analytics_database_not_found', 'That analytics database does not exist.');
    return;
  }
  if (scope.kind === 'configDatabase') {
    const rows = await db.select({ id: configDatabases.id }).from(configDatabases).where(eq(configDatabases.id, scope.configDatabaseId)).limit(1);
    if (!rows[0]) throw apiError('config_database_not_found', 'That config database does not exist.');
    return;
  }
  if (scope.kind === 'emailDatabase') {
    const rows = await db.select({ id: emailDatabases.id }).from(emailDatabases).where(eq(emailDatabases.id, scope.emailDatabaseId)).limit(1);
    if (!rows[0]) throw apiError('email_database_not_found', 'That email database does not exist.');
    return;
  }
  if (scope.kind === 'supportDatabase') {
    const rows = await db.select({ id: supportDatabases.id }).from(supportDatabases).where(eq(supportDatabases.id, scope.supportDatabaseId)).limit(1);
    if (!rows[0]) throw apiError('support_database_not_found', 'That support database does not exist.');
    return;
  }
  const rows = await db
    .select({ projectId: feedbackDatabases.projectId })
    .from(feedbackDatabases)
    .where(eq(feedbackDatabases.id, scope.feedbackDatabaseId))
    .limit(1);
  const projectId = rows[0]?.projectId;
  if (!projectId) throw errors.databaseNotFound();
}

/** FR-006: creates a single-use, expiring invitation and returns its one-time token. */
export async function createInvitation(
  ctx: AppContext,
  scope: InvitationScope,
  role: Role,
  principal: Principal,
): Promise<{ invitation: InvitationView; token: string }> {
  await assertAssignable(ctx.db, scope, role);

  const token = randomToken();
  const actor = actorOf(principal);
  const row = await ctx.db.transaction(async (tx) => {
    if (scope.kind === 'supportDatabase') await shareDatabase(tx, scope.supportDatabaseId);
    const [inserted] = await tx
      .insert(invitations)
      .values({
        id: newId('invitation'),
        tokenHash: sha256(token),
        role,
        createdBy: actor.userId,
        createdByCredentialId: actor.credentialId,
        expiresAt: new Date(Date.now() + INVITATION_TTL_DAYS * 86_400_000),
        ...(scope.kind === 'project'
          ? { projectId: scope.projectId }
          : scope.kind === 'crashDatabase'
            ? { crashDatabaseId: scope.crashDatabaseId }
            : scope.kind === 'analyticsDatabase'
              ? { analyticsDatabaseId: scope.analyticsDatabaseId }
              : scope.kind === 'configDatabase'
                ? { configDatabaseId: scope.configDatabaseId }
                : scope.kind === 'emailDatabase'
                  ? { emailDatabaseId: scope.emailDatabaseId }
                  : scope.kind === 'supportDatabase'
                    ? { supportDatabaseId: scope.supportDatabaseId }
                    : { feedbackDatabaseId: scope.feedbackDatabaseId }),
      })
      .returning();
    // Email EM-150, Customer Support SU-134: a key can invite a person, and a person may do what the
    // key may not, so the activity of every such database the invitation opens names who made it.
    const byKey = principal.kind === 'credential';
    const details = { role, scope: scope.kind === 'project' ? 'project' : 'database' };
    if (scope.kind === 'emailDatabase' || (scope.kind === 'project' && byKey)) {
      const opened = scope.kind === 'emailDatabase' ? eq(emailDatabases.id, scope.emailDatabaseId) : eq(emailDatabases.projectId, scope.projectId);
      for (const { id } of await tx.select({ id: emailDatabases.id }).from(emailDatabases).where(opened)) {
        await recordEmailActivity(tx, { databaseId: id, kind: 'member_invited', principal, details });
      }
    }
    if (scope.kind === 'supportDatabase' || (scope.kind === 'project' && byKey)) {
      const opened = scope.kind === 'supportDatabase' ? eq(supportDatabases.id, scope.supportDatabaseId) : eq(supportDatabases.projectId, scope.projectId);
      for (const { id } of await tx.select({ id: supportDatabases.id }).from(supportDatabases).where(opened)) {
        await recordSupportActivity(tx, { databaseId: id, kind: 'member_invited', principal, details });
      }
    }
    return inserted;
  });
  if (!row) throw apiError('internal_error', 'The invitation could not be created.');
  return { invitation: await toView(ctx.db, row), token };
}

/** FR-006: revocable by an Admin of its scope, before redemption. */
export async function revokeInvitation(
  ctx: AppContext,
  invitationId: string,
  scope: InvitationScope,
): Promise<InvitationView> {
  const rows = await ctx.db
    .select()
    .from(invitations)
    .where(and(eq(invitations.id, invitationId), scopeCondition(scope)))
    .limit(1);
  const existing = rows[0];
  if (!existing) throw apiError('not_found', 'That invitation does not exist.');

  if (existing.redeemedAt) {
    throw apiError(
      'invitation_already_redeemed',
      'That invitation has been redeemed. Remove the member instead.',
    );
  }
  if (existing.revokedAt) return toView(ctx.db, existing);

  const row = await ctx.db.transaction(async (tx) => {
    if (scope.kind === 'supportDatabase') await shareDatabase(tx, scope.supportDatabaseId);
    const [updated] = await tx.update(invitations).set({ revokedAt: new Date() }).where(eq(invitations.id, invitationId)).returning();
    return updated;
  });
  if (!row) throw apiError('not_found', 'That invitation does not exist.');
  return toView(ctx.db, row);
}

export async function listInvitations(
  ctx: AppContext,
  scope: InvitationScope,
): Promise<InvitationView[]> {
  const rows = await ctx.db
    .select()
    .from(invitations)
    .where(scopeCondition(scope))
    .orderBy(desc(invitations.createdAt));
  return Promise.all(rows.map((row) => toView(ctx.db, row)));
}

/** What a redeemer sees before accepting. Never reveals the inviter or other members. */
export async function previewInvitation(
  ctx: AppContext,
  token: string,
  signedIn: boolean,
): Promise<InvitationPreview> {
  const row = await requireRedeemable(ctx.db, token);
  const named = await scopeNames(ctx.db, row);
  return {
    role: row.role,
    scope: scopeOfRow(row),
    scopeName: named.scopeName,
    projectName: named.projectName,
    expiresAt: row.expiresAt,
    requiresAccount: !signedIn,
  };
}

export type RedeemResult = {
  userId: string;
  created: boolean;
  role: Role;
  projectId: string;
  feedbackDatabaseId: string | null;
  crashDatabaseId: string | null;
  analyticsDatabaseId: string | null;
  configDatabaseId: string | null;
  emailDatabaseId: string | null;
  supportDatabaseId: string | null;
};

/**
 * Journey 7.4: redeeming grants exactly the recorded role at the recorded scope and
 * consumes the invitation.
 *
 * Everything happens in one transaction that locks the invitation row, so two people
 * opening the same link at the same moment cannot both redeem it. FR-007 is why the
 * email is never compared against anything: whoever holds the link gets the role.
 */
export async function redeemInvitation(
  ctx: AppContext,
  token: string,
  account: { userId: string } | { email: string; password: string; displayName?: string },
): Promise<RedeemResult> {
  const passwordHash =
    'password' in account ? await hashPassword(account.password) : undefined;

  return ctx.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(invitations)
      .where(eq(invitations.tokenHash, sha256(token)))
      .for('update')
      .limit(1);
    const row = rows[0];
    assertRedeemable(row);

    let userId: string;
    let created = false;

    if ('userId' in account) {
      userId = account.userId;
    } else {
      const existing = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, account.email))
        .limit(1);

      if (existing[0]) {
        // The address already has an account. An invitation is not proof of control
        // over that address, so it cannot be used to set its password.
        throw apiError(
          'invitation_invalid',
          'That email address already has an account. Sign in first, then open the link again.',
        );
      }

      userId = newId('user');
      await tx.insert(users).values({
        id: userId,
        email: account.email,
        passwordHash: passwordHash ?? '',
        displayName: account.displayName?.trim() || account.email.split('@')[0] || 'Member',
      });
      created = true;
    }

    const grant = await grantRole(tx, row, userId);

    await tx
      .update(invitations)
      .set({ redeemedBy: userId, redeemedAt: new Date() })
      .where(eq(invitations.id, row.id));

    return { userId, created, role: row.role, ...grant };
  });
}

/** Upserts the membership the invitation describes, at its own scope. */
async function grantRole(
  tx: Db,
  row: InvitationRow,
  userId: string,
): Promise<Omit<RedeemResult, 'userId' | 'created' | 'role'>> {
  if (row.projectId) {
    // Customer Support SU-014: it may give less than they had, so it releases as memberships.ts does.
    await holdSupportDatabases(tx, row.projectId);
    await tx
      .insert(projectMemberships)
      .values({ projectId: row.projectId, userId, role: row.role })
      .onConflictDoUpdate({
        target: [projectMemberships.projectId, projectMemberships.userId],
        set: { role: row.role, updatedAt: new Date() },
      });
    await releaseAssignments(tx, row.projectId, userId);
    return { projectId: row.projectId, feedbackDatabaseId: null, crashDatabaseId: null, analyticsDatabaseId: null, configDatabaseId: null, emailDatabaseId: null, supportDatabaseId: null };
  }

  if (row.crashDatabaseId) {
    const crashRows = await tx.select({ projectId: crashDatabases.projectId }).from(crashDatabases).where(eq(crashDatabases.id, row.crashDatabaseId)).limit(1);
    const projectId = crashRows[0]?.projectId;
    if (!projectId) throw apiError('crash_database_not_found', 'That crash database no longer exists.');
    await tx
      .insert(crashDatabaseMemberships)
      .values({ crashDatabaseId: row.crashDatabaseId, userId, role: row.role })
      .onConflictDoUpdate({
        target: [crashDatabaseMemberships.crashDatabaseId, crashDatabaseMemberships.userId],
        set: { role: row.role, updatedAt: new Date() },
      });
    return { projectId, feedbackDatabaseId: null, crashDatabaseId: row.crashDatabaseId, analyticsDatabaseId: null, configDatabaseId: null, emailDatabaseId: null, supportDatabaseId: null };
  }

  if (row.analyticsDatabaseId) {
    const analyticsRows = await tx.select({ projectId: analyticsDatabases.projectId }).from(analyticsDatabases).where(eq(analyticsDatabases.id, row.analyticsDatabaseId)).limit(1);
    const projectId = analyticsRows[0]?.projectId;
    if (!projectId) throw apiError('analytics_database_not_found', 'That analytics database no longer exists.');
    await tx
      .insert(analyticsDatabaseMemberships)
      .values({ analyticsDatabaseId: row.analyticsDatabaseId, userId, role: row.role })
      .onConflictDoUpdate({
        target: [analyticsDatabaseMemberships.analyticsDatabaseId, analyticsDatabaseMemberships.userId],
        set: { role: row.role, updatedAt: new Date() },
      });
    return { projectId, feedbackDatabaseId: null, crashDatabaseId: null, analyticsDatabaseId: row.analyticsDatabaseId, configDatabaseId: null, emailDatabaseId: null, supportDatabaseId: null };
  }

  if (row.configDatabaseId) {
    const configRows = await tx.select({ projectId: configDatabases.projectId }).from(configDatabases).where(eq(configDatabases.id, row.configDatabaseId)).limit(1);
    const projectId = configRows[0]?.projectId;
    if (!projectId) throw apiError('config_database_not_found', 'That config database no longer exists.');
    await tx
      .insert(configDatabaseMemberships)
      .values({ configDatabaseId: row.configDatabaseId, userId, role: row.role })
      .onConflictDoUpdate({
        target: [configDatabaseMemberships.configDatabaseId, configDatabaseMemberships.userId],
        set: { role: row.role, updatedAt: new Date() },
      });
    return { projectId, feedbackDatabaseId: null, crashDatabaseId: null, analyticsDatabaseId: null, configDatabaseId: row.configDatabaseId, emailDatabaseId: null, supportDatabaseId: null };
  }

  if (row.emailDatabaseId) {
    const emailRows = await tx.select({ projectId: emailDatabases.projectId }).from(emailDatabases).where(eq(emailDatabases.id, row.emailDatabaseId)).limit(1);
    const projectId = emailRows[0]?.projectId;
    if (!projectId) throw apiError('email_database_not_found', 'That email database no longer exists.');
    await tx
      .insert(emailDatabaseMemberships)
      .values({ emailDatabaseId: row.emailDatabaseId, userId, role: row.role })
      .onConflictDoUpdate({
        target: [emailDatabaseMemberships.emailDatabaseId, emailDatabaseMemberships.userId],
        set: { role: row.role, updatedAt: new Date() },
      });
    return { projectId, feedbackDatabaseId: null, crashDatabaseId: null, analyticsDatabaseId: null, configDatabaseId: null, emailDatabaseId: row.emailDatabaseId, supportDatabaseId: null };
  }

  if (row.supportDatabaseId) {
    const supportRows = await tx.select({ projectId: supportDatabases.projectId }).from(supportDatabases).where(eq(supportDatabases.id, row.supportDatabaseId)).limit(1);
    const projectId = supportRows[0]?.projectId;
    if (!projectId) throw apiError('support_database_not_found', 'That support database no longer exists.');
    await holdSupportDatabases(tx, projectId);
    await tx
      .insert(supportDatabaseMemberships)
      .values({ supportDatabaseId: row.supportDatabaseId, userId, role: row.role })
      .onConflictDoUpdate({
        target: [supportDatabaseMemberships.supportDatabaseId, supportDatabaseMemberships.userId],
        set: { role: row.role, updatedAt: new Date() },
      });
    await releaseAssignments(tx, projectId, userId);
    return { projectId, feedbackDatabaseId: null, crashDatabaseId: null, analyticsDatabaseId: null, configDatabaseId: null, emailDatabaseId: null, supportDatabaseId: row.supportDatabaseId };
  }

  if (!row.feedbackDatabaseId) {
    throw apiError('invitation_invalid', 'That invitation has no scope.');
  }

  const databaseRows = await tx
    .select({ projectId: feedbackDatabases.projectId })
    .from(feedbackDatabases)
    .where(eq(feedbackDatabases.id, row.feedbackDatabaseId))
    .limit(1);
  const projectId = databaseRows[0]?.projectId;
  if (!projectId) throw errors.databaseNotFound();

  await tx
    .insert(feedbackDatabaseMemberships)
    .values({ feedbackDatabaseId: row.feedbackDatabaseId, userId, role: row.role })
    .onConflictDoUpdate({
      target: [
        feedbackDatabaseMemberships.feedbackDatabaseId,
        feedbackDatabaseMemberships.userId,
      ],
      set: { role: row.role, updatedAt: new Date() },
    });

  return { projectId, feedbackDatabaseId: row.feedbackDatabaseId, crashDatabaseId: null, analyticsDatabaseId: null, configDatabaseId: null, emailDatabaseId: null, supportDatabaseId: null };
}

async function requireRedeemable(db: Db, token: string): Promise<InvitationRow> {
  const rows = await db
    .select()
    .from(invitations)
    .where(eq(invitations.tokenHash, sha256(token)))
    .limit(1);
  const row = rows[0];
  assertRedeemable(row);
  return row;
}

/**
 * FR-006: a second use, an expiry, or a revocation all fail, and each is reported
 * distinctly so the person holding the link knows which happened.
 */
function assertRedeemable(row: InvitationRow | undefined): asserts row is InvitationRow {
  if (!row) throw apiError('invitation_invalid', 'That invitation link is not valid.');
  if (row.revokedAt) {
    throw apiError('invitation_invalid', 'That invitation has been revoked.');
  }
  if (row.redeemedAt) {
    throw apiError('invitation_already_redeemed', 'That invitation has already been used.');
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    throw apiError('invitation_expired', 'That invitation has expired. Ask for a new link.');
  }
}

function scopeCondition(scope: InvitationScope) {
  if (scope.kind === 'project') {
    return and(
      eq(invitations.projectId, scope.projectId),
      isNull(invitations.feedbackDatabaseId),
      isNull(invitations.crashDatabaseId),
      isNull(invitations.analyticsDatabaseId),
      isNull(invitations.configDatabaseId),
      isNull(invitations.emailDatabaseId),
      isNull(invitations.supportDatabaseId),
    );
  }
  if (scope.kind === 'crashDatabase') return eq(invitations.crashDatabaseId, scope.crashDatabaseId);
  if (scope.kind === 'analyticsDatabase') return eq(invitations.analyticsDatabaseId, scope.analyticsDatabaseId);
  if (scope.kind === 'configDatabase') return eq(invitations.configDatabaseId, scope.configDatabaseId);
  if (scope.kind === 'emailDatabase') return eq(invitations.emailDatabaseId, scope.emailDatabaseId);
  if (scope.kind === 'supportDatabase') return eq(invitations.supportDatabaseId, scope.supportDatabaseId);
  return eq(invitations.feedbackDatabaseId, scope.feedbackDatabaseId);
}

async function scopeNames(
  db: Db,
  row: InvitationRow,
): Promise<{ scopeName: string; projectName: string }> {
  if (row.projectId) {
    const rows = await db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, row.projectId))
      .limit(1);
    const name = rows[0]?.name ?? 'a project';
    return { scopeName: name, projectName: name };
  }

  if (row.crashDatabaseId) {
    const crashRows = await db
      .select({ database: crashDatabases.name, project: projects.name })
      .from(crashDatabases)
      .innerJoin(projects, eq(projects.id, crashDatabases.projectId))
      .where(eq(crashDatabases.id, row.crashDatabaseId))
      .limit(1);
    return { scopeName: crashRows[0]?.database ?? 'a crash database', projectName: crashRows[0]?.project ?? 'a project' };
  }

  if (row.analyticsDatabaseId) {
    const analyticsRows = await db
      .select({ database: analyticsDatabases.name, project: projects.name })
      .from(analyticsDatabases)
      .innerJoin(projects, eq(projects.id, analyticsDatabases.projectId))
      .where(eq(analyticsDatabases.id, row.analyticsDatabaseId))
      .limit(1);
    return { scopeName: analyticsRows[0]?.database ?? 'an analytics database', projectName: analyticsRows[0]?.project ?? 'a project' };
  }

  if (row.configDatabaseId) {
    const configRows = await db
      .select({ database: configDatabases.name, project: projects.name })
      .from(configDatabases)
      .innerJoin(projects, eq(projects.id, configDatabases.projectId))
      .where(eq(configDatabases.id, row.configDatabaseId))
      .limit(1);
    return { scopeName: configRows[0]?.database ?? 'a config database', projectName: configRows[0]?.project ?? 'a project' };
  }

  if (row.emailDatabaseId) {
    const emailRows = await db
      .select({ database: emailDatabases.name, project: projects.name })
      .from(emailDatabases)
      .innerJoin(projects, eq(projects.id, emailDatabases.projectId))
      .where(eq(emailDatabases.id, row.emailDatabaseId))
      .limit(1);
    return { scopeName: emailRows[0]?.database ?? 'an email database', projectName: emailRows[0]?.project ?? 'a project' };
  }

  if (row.supportDatabaseId) {
    const supportRows = await db
      .select({ database: supportDatabases.name, project: projects.name })
      .from(supportDatabases)
      .innerJoin(projects, eq(projects.id, supportDatabases.projectId))
      .where(eq(supportDatabases.id, row.supportDatabaseId))
      .limit(1);
    return { scopeName: supportRows[0]?.database ?? 'a support database', projectName: supportRows[0]?.project ?? 'a project' };
  }

  const rows = await db
    .select({ database: feedbackDatabases.name, project: projects.name })
    .from(feedbackDatabases)
    .innerJoin(projects, eq(projects.id, feedbackDatabases.projectId))
    .where(eq(feedbackDatabases.id, row.feedbackDatabaseId ?? ''))
    .limit(1);
  return {
    scopeName: rows[0]?.database ?? 'a feedback database',
    projectName: rows[0]?.project ?? 'a project',
  };
}

async function toView(db: Db, row: InvitationRow): Promise<InvitationView> {
  const named = await scopeNames(db, row);
  const redeemer = row.redeemedBy
    ? await db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, row.redeemedBy))
        .limit(1)
    : [];

  return {
    id: row.id,
    role: row.role,
    scope: scopeOfRow(row),
    projectId: row.projectId,
    feedbackDatabaseId: row.feedbackDatabaseId,
    crashDatabaseId: row.crashDatabaseId,
    analyticsDatabaseId: row.analyticsDatabaseId,
    configDatabaseId: row.configDatabaseId,
    emailDatabaseId: row.emailDatabaseId,
    supportDatabaseId: row.supportDatabaseId,
    scopeName: named.scopeName,
    status: invitationStatus(row),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    redeemedAt: row.redeemedAt,
    redeemedByEmail: redeemer[0]?.email ?? null,
    revokedAt: row.revokedAt,
  };
}
