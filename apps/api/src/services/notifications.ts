import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  ANALYTICS_NOTIFICATION_KINDS,
  EMAIL_NOTIFICATION_KINDS,
  NOTIFICATION_LIMITS,
  SUPPORT_NOTIFICATION_KINDS,
  escapeSlackText,
  isAllowedWebhookOrigin,
  sanitizeText,
  type AnalyticsNotificationKind,
  type ConfigChangeSummary,
  type EmailNotificationKind,
  type SlackContentLevel,
  type SupportNotificationKind,
} from '@inlet/shared';
import type { AppContext } from '../context.js';
import type { Db } from '../db/index.js';
import {
  analyticsDatabases,
  analyticsExperimentActivity,
  analyticsExperimentRuns,
  analyticsExperiments,
  analyticsIncidents,
  configActivity,
  configDatabases,
  configVersions,
  emailActivity,
  emailDatabases,
  emailIncidents,
  emailSendings,
  formVersions,
  notificationDeliveries,
  crashGroups,
  projectCredentials,
  slackNotifications,
  submissions,
  supportActivity,
  supportConversations,
  supportDatabases,
  supportWebhookEndpoints,
  users,
  type SlackNotificationRow,
} from '../db/schema.js';
import { apiError, errors } from '../lib/errors.js';
import { submissionUrl } from './export.js';
import { buildCrashSlackMessage, buildSlackMessage, type SlackMessage } from './slack-message.js';
import { buildAnalyticsSlackMessage, buildExperimentSlackMessage, type IncidentFigures } from './analytics-slack-message.js';
import { buildConfigSlackMessage } from './config-slack-message.js';
import { countsOf } from './email/reports.js';
import { buildEmailSlackMessage, buildSendingEndedMessage } from './email-slack-message.js';
import { buildSupportSlackMessage, type ChannelProblem, type SupportDatabaseNews } from './support-slack-message.js';
import type { Principal } from './access.js';
import { recordSupportActivity } from './support/activity.js';
import { isLateSql, lateSql } from './support/inbox.js';
import { endOf, shareDatabase } from './support/timeline.js';

/**
 * Slack notifications (FR-155 to FR-172).
 *
 * The governing rule, which every choice below serves: Slack being down must never
 * change whether feedback is collected, and must never be visible to a respondent.
 * Nothing on the request path talks to Slack. Finalization writes one row to a queue in
 * the same transaction that stores the submission, and this worker delivers it later.
 */

/** How long a claimed row is left alone before another worker may take it. */
const LEASE_SECONDS = 60;
const BATCH_SIZE = 10;
/** Slack allows one message per second per channel, with short bursts tolerated. */
const DEFAULT_PACE_MS = 1_100;
/**
 * Fewer than the purge queue's ten. A dead webhook is diagnosed from the recorded Slack
 * error, not from persistence, and most terminal outcomes stop after one attempt anyway.
 */
const MAX_ATTEMPTS = 5;

/**
 * Slack error strings that no amount of retrying will fix.
 *
 * Split by whose problem it is. `invalid_payload` means our renderer produced something
 * Slack will not take, and no later attempt sends anything different. The rest mean the
 * webhook or its channel is gone, which a person has to fix in Slack or in the settings.
 */
const PERMANENT_SLACK_ERRORS = new Set([
  'invalid_payload',
  'action_prohibited',
  'no_service',
  'no_service_id',
  'no_team',
  'invalid_token',
  'no_active_hooks',
  'team_disabled',
  'channel_not_found',
  'channel_is_archived',
  'user_not_found',
]);

// --- Settings ---------------------------------------------------------------

/** The types that announce several things, each of which can be switched off, and the field of the settings that says which. */
const SWITCHABLE = {
  analyticsKinds: { prefix: 'adb_', type: 'an analytics database', kinds: ANALYTICS_NOTIFICATION_KINDS },
  emailKinds: { prefix: 'eml_', type: 'an email database', kinds: EMAIL_NOTIFICATION_KINDS },
  supportKinds: { prefix: 'sup_', type: 'a support database', kinds: SUPPORT_NOTIFICATION_KINDS },
} as const;

/** What a database announces of what it could, for the answers. Nothing for the types that are switched as a whole. */
export function announcedKinds({ feedbackDatabaseId, mutedKinds }: SlackNotificationRow): { analyticsKinds?: Record<AnalyticsNotificationKind, boolean>; emailKinds?: Record<EmailNotificationKind, boolean>; supportKinds?: Record<SupportNotificationKind, boolean> } {
  const own = Object.entries(SWITCHABLE).find(([, { prefix }]) => feedbackDatabaseId.startsWith(prefix));
  return own ? { [own[0]]: Object.fromEntries(own[1].kinds.map((kind) => [kind, !mutedKinds.includes(kind)])) } : {};
}

/** FR-156: created disabled on first read, as a hosted form is. */
export async function getSlackNotifications(
  ctx: AppContext,
  databaseId: string,
): Promise<SlackNotificationRow> {
  const existing = await ctx.db
    .select()
    .from(slackNotifications)
    .where(eq(slackNotifications.feedbackDatabaseId, databaseId))
    .limit(1);
  if (existing[0]) return existing[0];

  const inserted = await ctx.db
    .insert(slackNotifications)
    // Customer Support SU-131: what people write to a team stays out of Slack until somebody chooses otherwise.
    .values({ feedbackDatabaseId: databaseId, ...(databaseId.startsWith('sup_') && { contentLevel: 'link_only' as const }) })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return inserted[0];

  const raced = await ctx.db
    .select()
    .from(slackNotifications)
    .where(eq(slackNotifications.feedbackDatabaseId, databaseId))
    .limit(1);
  const row = raced[0];
  if (!row) throw apiError('internal_error', 'Notification settings could not be read.');
  return row;
}

export type SlackNotificationPatch = {
  enabled?: boolean;
  webhookUrl?: string | null;
  contentLevel?: SlackContentLevel;
  messageTitle?: string | null;
  channel?: string | null;
  username?: string | null;
  iconEmoji?: string | null;
  /** UX Analytics AN-190, Experiments EX-070. */
  analyticsKinds?: Partial<Record<AnalyticsNotificationKind, boolean>>;
  /** Email EM-121. */
  emailKinds?: Partial<Record<EmailNotificationKind, boolean>>;
  /** Customer Support SU-130. */
  supportKinds?: Partial<Record<SupportNotificationKind, boolean>>;
};

export async function updateSlackNotifications(
  ctx: AppContext,
  databaseId: string,
  { analyticsKinds, emailKinds, supportKinds, ...patch }: SlackNotificationPatch,
  principal: Principal,
): Promise<SlackNotificationRow> {
  for (const [path, sent] of Object.entries({ analyticsKinds, emailKinds, supportKinds })) {
    const { prefix, type } = SWITCHABLE[path as keyof typeof SWITCHABLE];
    if (sent && !databaseId.startsWith(prefix)) throw apiError('validation_failed', `Only ${type} has these announcements to switch off.`, [{ path, code: 'not_applicable', message: 'Leave it out.' }]);
  }
  // SU-131: never an address, whatever is chosen.
  if (patch.contentLevel === 'answers_with_email' && databaseId.startsWith('sup_')) {
    throw apiError('validation_failed', 'A message about a conversation never carries an address.', [{ path: 'contentLevel', code: 'not_applicable', message: 'Choose link_only or answers.' }]);
  }
  const switched: Partial<Record<string, boolean>> | undefined = analyticsKinds ?? emailKinds ?? supportKinds;
  if (typeof patch.webhookUrl === 'string') {
    assertWebhookAllowed(ctx, patch.webhookUrl);
  }
  // Creates the row there is to lock.
  await getSlackNotifications(ctx, databaseId);
  const isSupport = databaseId.startsWith('sup_');

  return ctx.db.transaction(async (tx) => {
    // A deletion takes the database before its settings, and the activity needs both.
    if (isSupport) await shareDatabase(tx, databaseId);
    const [current] = await tx.select().from(slackNotifications).where(eq(slackNotifications.feedbackDatabaseId, databaseId)).for('update');
    if (!current) throw errors.databaseNotFound();

    // Clearing the URL turns collection off with it, rather than leaving a switch on with
    // nowhere to send.
    const clearing = patch.webhookUrl === null;
    const url = clearing ? null : (patch.webhookUrl ?? current.webhookUrl);

    const enabled = clearing ? false : (patch.enabled ?? current.enabled);
    if (enabled && !url) {
      throw apiError(
        'validation_failed',
        'Add a Slack webhook URL before switching notifications on.',
        [{ path: 'webhookUrl', code: 'required', message: 'A webhook URL is needed.' }],
      );
    }

    const updated = await tx
      .update(slackNotifications)
      .set({
        ...patch,
        ...(clearing ? { webhookUrl: null, enabled: false } : {}),
        ...(switched ? { mutedKinds: SWITCHABLE[analyticsKinds ? 'analyticsKinds' : emailKinds ? 'emailKinds' : 'supportKinds'].kinds.filter((kind) => !(switched[kind] ?? !current.mutedKinds.includes(kind))) } : {}),
        enabled,
        updatedAt: new Date(),
      })
      .where(eq(slackNotifications.feedbackDatabaseId, databaseId))
      .returning();
    const row = updated[0];
    if (!row) throw errors.databaseNotFound();
    if (isSupport) await recordSettings(tx, databaseId, principal, current, row);
    return row;
  });
}

/** Customer Support SU-134: above all when people's text begins to go to Slack. Never the webhook's URL, a credential, but that it changed. */
async function recordSettings(tx: Db, databaseId: string, principal: Principal, before: SlackNotificationRow, after: SlackNotificationRow): Promise<void> {
  const changed = (['enabled', 'contentLevel', 'mutedKinds', 'webhookUrl', 'messageTitle', 'channel', 'username', 'iconEmoji'] as const).filter((field) => String(before[field]) !== String(after[field]));
  if (changed.length === 0) return;
  const told = ({ enabled, contentLevel, mutedKinds }: SlackNotificationRow) => ({ enabled, contentLevel, mutedKinds });
  await recordSupportActivity(tx, { databaseId, kind: 'notifications_changed', principal, details: { changed, before: told(before), after: told(after) } });
}

/**
 * FR-157: the origin check, applied when a URL is saved and again before every send.
 *
 * Checking twice is not belt and braces for its own sake: the second check is what covers
 * a row written before this validator existed, or edited directly in the database.
 */
function assertWebhookAllowed(ctx: AppContext, url: string): void {
  if (isAllowedWebhookOrigin(url, ctx.env.slackWebhookOrigins)) return;
  throw apiError(
    'validation_failed',
    `A Slack webhook URL must start with ${ctx.env.slackWebhookOrigins.join(' or ')}.`,
    [
      {
        path: 'webhookUrl',
        code: 'origin_not_allowed',
        message: 'That address is not a Slack webhook.',
      },
    ],
  );
}

// --- Enqueue ----------------------------------------------------------------

/**
 * FR-158: called inside the transaction that stores the submission.
 *
 * One statement, so there is no read-then-branch and no extra round trip, and the
 * `where exists` means nothing is queued when notifications are off. That last part is
 * what stops switching notifications on from announcing every historical submission at
 * once.
 *
 * `on conflict do nothing` against the unique index on `submission_id` makes a second
 * delivery for one submission impossible in the database rather than merely unreachable
 * through the finalization control flow.
 */
export async function enqueueNotification(
  tx: Db,
  databaseId: string,
  submissionId: string,
): Promise<void> {
  await tx.execute(sql`
    insert into notification_deliveries (submission_id, feedback_database_id)
    select ${submissionId}, ${databaseId}
    where exists (
      select 1 from slack_notifications
      where feedback_database_id = ${databaseId}
        and enabled
        and webhook_url is not null
    )
    on conflict (submission_id) do nothing
  `);
}

// --- Sending ----------------------------------------------------------------

export type SlackSendResult =
  | { kind: 'ok' }
  | { kind: 'retry'; reason: string; retryAfterSeconds?: number }
  | { kind: 'permanent'; reason: string };

/**
 * Returns a verdict instead of throwing, so the retry-or-give-up decision is one
 * exhaustive switch that a test can drive directly rather than an exception taxonomy.
 *
 * Nothing here ever includes the webhook URL in its reason. That string is shown to the
 * operator as `lastError`, and the URL is a credential.
 */
export async function sendSlackWebhook(
  url: string,
  payload: SlackMessage,
  allowedOrigins: readonly string[],
): Promise<SlackSendResult> {
  if (!isAllowedWebhookOrigin(url, allowedOrigins)) {
    return { kind: 'permanent', reason: 'origin_not_allowed' };
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      // Slack never redirects. Anything that does is not Slack, and following it is how a
      // request ends up somewhere nobody chose.
      redirect: 'manual',
      // Undici's defaults allow a peer to hold a request open for minutes; there is no
      // total-request timeout without this.
      signal: AbortSignal.timeout(NOTIFICATION_LIMITS.sendTimeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { kind: 'retry', reason: 'timeout' };
    }
    return { kind: 'retry', reason: 'network' };
  }

  if (response.status >= 300 && response.status < 400) {
    return { kind: 'permanent', reason: 'unexpected_redirect' };
  }
  if (response.type === 'opaqueredirect' || response.status === 0) {
    return { kind: 'permanent', reason: 'unexpected_redirect' };
  }

  // Kept in `lastError`: with a null character it could not be written, and the message would be sent again for ever.
  const body = sanitizeText(await readBounded(response, NOTIFICATION_LIMITS.responseReadMaxBytes)).trim();

  if (response.ok) {
    if (body === 'ok') return { kind: 'ok' };
    // Slack's contract is 200 with the body "ok". Something else answering 200 is not
    // actionable by retrying.
    return { kind: 'permanent', reason: body === '' ? 'empty_response' : `slack: ${body}` };
  }

  if (response.status === 429) {
    return {
      kind: 'retry',
      reason: 'rate_limited',
      retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after')),
    };
  }
  if (response.status >= 500 || response.status === 408) {
    return { kind: 'retry', reason: `http ${response.status}` };
  }
  if (PERMANENT_SLACK_ERRORS.has(body)) {
    return { kind: 'permanent', reason: `slack: ${body}` };
  }
  return { kind: 'permanent', reason: `http ${response.status}${body === '' ? '' : `: ${body}`}` };
}

/**
 * Reads at most `maxBytes` of the response. `response.text()` buffers whatever arrives before anything can bound it.
 * Slack's answers are one short word, so a kilobyte is generous there.
 */
export async function readBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      total += value.length;
    }
  } catch {
    // A truncated body is not worth failing over; the status already decided the verdict.
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString('utf8').slice(0, maxBytes);
}

/** `Retry-After` may be absent, non-numeric, or an HTTP date. Slack's own floor is one second. */
function parseRetryAfter(header: string | null): number {
  const seconds = Number.parseInt(header ?? '', 10);
  if (!Number.isFinite(seconds)) return 1;
  return Math.min(Math.max(seconds, 1), 300);
}

// --- The worker -------------------------------------------------------------

export type BatchOptions = {
  /** Milliseconds between sends. Tests pass 0; the default respects Slack's rate limit. */
  paceMs?: number;
};

/**
 * Delivers one batch. Returns how many messages Slack accepted.
 *
 * The claim is one atomic statement that leases the rows it takes, the same shape the
 * purge queue uses (section 12.3). Here the lease protects the message itself, because
 * sending a Slack message twice is not the no-op that deleting an object twice is. It
 * also increments `attempts` on claim rather than on failure, so a worker killed
 * mid-send has already spent an attempt and cannot spin, and the sixty-second lease
 * means a dead worker's row simply becomes due again with no sweeper to write.
 */
export async function runNotificationBatch(
  ctx: AppContext,
  options: BatchOptions = {},
): Promise<number> {
  const paceMs = options.paceMs ?? DEFAULT_PACE_MS;

  const claimed = await ctx.db.execute(sql`
    update notification_deliveries
       set attempts = attempts + 1,
           next_attempt_at = now() + make_interval(secs => ${LEASE_SECONDS})
     where id in (
       select id from notification_deliveries
        where status = 'pending' and next_attempt_at <= now()
        order by next_attempt_at
        limit ${BATCH_SIZE}
        for update skip locked
     )
    returning id, kind, submission_id, crash_group_id, analytics_incident_id, email_incident_id, email_activity_id, experiment_activity_id, analytics_resolution as resolution, config_activity_id, support_conversation_id, support_activity_id, support_assignee_id, feedback_database_id, attempts
  `);

  // `returning` promises no order, and an incident is announced before its end.
  const rows = ((claimed as unknown as { rows: DeliveryClaim[] }).rows ?? []).sort((a, b) => a.id - b.id);
  if (rows.length === 0) return 0;

  let delivered = 0;
  for (const [index, row] of rows.entries()) {
    // Between sends, not before the first, so a single-row batch is not delayed.
    if (index > 0 && paceMs > 0) await sleep(paceMs);
    if (await deliverOne(ctx, row)) delivered += 1;
  }
  return delivered;
}

type DeliveryClaim = {
  id: number;
  kind:
    | 'submission_received'
    | 'crash_group_opened'
    | 'crash_group_regressed'
    | AnalyticsNotificationKind
    | 'config_published'
    | 'config_rolled_back'
    | 'config_unpublished'
    | EmailNotificationKind
    | SupportNotificationKind;
  submission_id: string | null;
  crash_group_id: string | null;
  analytics_incident_id: number | null;
  email_incident_id: string | null;
  email_activity_id: number | null;
  experiment_activity_id: number | null;
  resolution: boolean;
  config_activity_id: number | null;
  support_conversation_id: string | null;
  support_activity_id: number | null;
  support_assignee_id: string | null;
  feedback_database_id: string;
  attempts: number;
};

async function deliverOne(ctx: AppContext, claim: DeliveryClaim): Promise<boolean> {
  const rendered = await render(ctx, claim);

  // Nothing to announce. A deleted submission, or notifications switched off between the
  // enqueue and now: the setting in force at delivery is the one that applies, and an
  // operator who deleted a response does not want it echoed into a channel afterwards.
  if (rendered === 'nothing') {
    await ctx.db.delete(notificationDeliveries).where(eq(notificationDeliveries.id, claim.id));
    return false;
  }

  const result = await sendSlackWebhook(
    rendered.url,
    rendered.message,
    ctx.env.slackWebhookOrigins,
  );

  if (result.kind === 'ok') {
    await ctx.db
      .update(notificationDeliveries)
      .set({ status: 'sent', sentAt: new Date(), lastError: null })
      .where(eq(notificationDeliveries.id, claim.id));
    await ctx.db
      .update(slackNotifications)
      .set({ lastDeliveryAt: new Date(), lastError: null, lastErrorAt: null })
      .where(eq(slackNotifications.feedbackDatabaseId, claim.feedback_database_id));
    return true;
  }

  const permanent = result.kind === 'permanent' || claim.attempts >= MAX_ATTEMPTS;
  ctx.log[permanent ? 'warn' : 'info'](
    {
      deliveryId: claim.id,
      submissionId: claim.submission_id,
      reason: result.reason,
      attempts: claim.attempts,
    },
    'slack notification not delivered',
  );

  if (permanent) {
    await ctx.db
      .update(notificationDeliveries)
      .set({ status: 'failed', lastError: result.reason.slice(0, 500) })
      .where(eq(notificationDeliveries.id, claim.id));
  } else if (result.retryAfterSeconds !== undefined) {
    // Being throttled is not the notification's fault, so the attempt is given back.
    // Otherwise a busy channel would drive a perfectly good message into `failed`.
    await ctx.db.execute(sql`
      update notification_deliveries
         set attempts = greatest(attempts - 1, 0),
             last_error = ${result.reason},
             next_attempt_at = now() + make_interval(secs => ${result.retryAfterSeconds})
       where id = ${claim.id}
    `);
  } else {
    const delaySeconds = Math.min(2 ** claim.attempts, 3600);
    await ctx.db.execute(sql`
      update notification_deliveries
         set last_error = ${result.reason},
             next_attempt_at = now() + make_interval(secs => ${delaySeconds})
       where id = ${claim.id}
    `);
  }

  // The operator sees the reason on the settings page; the queue row is the forensics.
  await ctx.db
    .update(slackNotifications)
    .set({ lastError: result.reason.slice(0, 500), lastErrorAt: new Date() })
    .where(eq(slackNotifications.feedbackDatabaseId, claim.feedback_database_id));

  return false;
}

/** Reads the submission and settings as they are now, and renders the message. */
/** FD-006: one renderer per kind. The worker, the queue and the retry contract are shared. */
async function render(
  ctx: AppContext,
  claim: DeliveryClaim,
): Promise<'nothing' | { url: string; message: SlackMessage }> {
  if (claim.kind === 'crash_group_opened' || claim.kind === 'crash_group_regressed') {
    return renderCrash(ctx, claim, claim.kind);
  }
  if (claim.kind === 'analytics_data_health') return renderAnalytics(ctx, claim);
  if (claim.kind === 'config_published' || claim.kind === 'config_rolled_back' || claim.kind === 'config_unpublished') return renderConfig(ctx, claim);
  if (claim.experiment_activity_id !== null) return renderExperiment(ctx, claim.kind as ExperimentNotificationKind, claim.experiment_activity_id);
  if (claim.email_incident_id !== null) return renderEmail(ctx, claim.kind as EmailNotificationKind, claim.email_incident_id, claim.resolution);
  if (claim.email_activity_id !== null) return renderSendingEnd(ctx, claim.kind as EmailNotificationKind, claim.email_activity_id);
  if (claim.support_conversation_id !== null) return renderConversation(ctx, claim.kind as ConversationKind, claim.support_conversation_id, claim.support_assignee_id, claim.feedback_database_id);
  if (claim.support_activity_id !== null) return renderSupportActivity(ctx, claim.kind as ActivityKind, claim.support_activity_id);
  if (!claim.submission_id) return 'nothing';
  const rows = await ctx.db
    .select({
      submission: submissions,
      settings: slackNotifications,
      definition: formVersions.definition,
      databaseName: sql<string>`(select name from feedback_databases where id = ${claim.feedback_database_id})`,
    })
    .from(submissions)
    .innerJoin(
      slackNotifications,
      eq(slackNotifications.feedbackDatabaseId, submissions.feedbackDatabaseId),
    )
    .leftJoin(formVersions, eq(formVersions.id, submissions.formVersionId))
    .where(eq(submissions.id, claim.submission_id))
    .limit(1);

  const found = rows[0];
  if (!found) return 'nothing';
  if (!found.settings.enabled || !found.settings.webhookUrl) return 'nothing';

  const answers = found.submission.answers;
  const attachmentCount = Object.values(answers).reduce(
    (total, answer) => total + (answer.type === 'screenshot' ? answer.attachmentIds.length : 0),
    0,
  );

  return {
    url: found.settings.webhookUrl,
    message: buildSlackMessage({
      databaseName: found.databaseName ?? 'a feedback database',
      databaseId: claim.feedback_database_id,
      submissionId: found.submission.id,
      submissionUrl: submissionUrl(ctx, claim.feedback_database_id, found.submission.id),
      formVersion: found.submission.formVersion,
      createdAt: found.submission.createdAt,
      answers,
      definition: found.definition ?? undefined,
      attachmentCount,
      via: arrivalPath(found.submission.clientContext),
      settings: found.settings,
    }),
  };
}

/**
 * CR-051, CR-052: rendered from the group as it stands at send time (FD-006), so the count
 * in the message is the count when Slack receives it. A deleted group, or a group ignored
 * between enqueue and send (CR-029), sends nothing.
 */
async function renderCrash(
  ctx: AppContext,
  claim: DeliveryClaim,
  kind: 'crash_group_opened' | 'crash_group_regressed',
): Promise<'nothing' | { url: string; message: SlackMessage }> {
  if (!claim.crash_group_id) return 'nothing';
  const rows = await ctx.db
    .select({
      group: crashGroups,
      settings: slackNotifications,
      databaseName: sql<string>`(select name from crash_databases where id = ${claim.feedback_database_id})`,
      lastRelease: sql<string | null>`(select version from crash_releases where id = ${crashGroups.lastReleaseId})`,
      resolvedInRelease: sql<string | null>`(select version from crash_releases where id = ${crashGroups.resolvedInReleaseId})`,
    })
    .from(crashGroups)
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, crashGroups.crashDatabaseId))
    .where(eq(crashGroups.id, claim.crash_group_id))
    .limit(1);
  const found = rows[0];
  if (!found) return 'nothing';
  if (!found.settings.enabled || !found.settings.webhookUrl) return 'nothing';
  if (found.group.state === 'ignored') return 'nothing';
  return {
    url: found.settings.webhookUrl,
    message: buildCrashSlackMessage({
      kind,
      databaseName: found.databaseName ?? 'a crash database',
      groupUrl: `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/crash-databases/${found.group.crashDatabaseId}/groups/${found.group.id}`,
      group: {
        kind: found.group.kind,
        exceptionType: found.group.exceptionType,
        topFrame: found.group.topFrame,
        module: found.group.module,
        count: found.group.count,
        affectedUsers: found.group.affectedUsers,
        firstSeenAt: found.group.firstSeenAt,
        lastRelease: found.lastRelease,
        resolvedInRelease: found.resolvedInRelease,
      },
      settings: found.settings,
    }),
  };
}

/** AN-191: the analytics database's Storage panel, where every incident's figures are. */
export function analyticsStorageUrl(ctx: AppContext, databaseId: string): string {
  return `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/analytics-databases/${databaseId}?tab=settings&panel=storage`;
}

/**
 * AN-190 to AN-192: rendered from the incident as it stands at send time (FD-006). The
 * delivery says whether it announces the opening or the resolution; a deleted database took
 * its incidents and their deliveries with it, and notifications switched off send nothing.
 */
async function renderAnalytics(ctx: AppContext, claim: DeliveryClaim): Promise<'nothing' | { url: string; message: SlackMessage }> {
  if (claim.analytics_incident_id === null) return 'nothing';
  const rows = await ctx.db
    .select({ incident: analyticsIncidents, settings: slackNotifications, databaseName: analyticsDatabases.name })
    .from(analyticsIncidents)
    .innerJoin(analyticsDatabases, eq(analyticsDatabases.id, analyticsIncidents.analyticsDatabaseId))
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, analyticsIncidents.analyticsDatabaseId))
    .where(eq(analyticsIncidents.id, claim.analytics_incident_id))
    .limit(1);
  const found = rows[0];
  if (!found) return 'nothing';
  if (!found.settings.enabled || !found.settings.webhookUrl || found.settings.mutedKinds.includes('analytics_data_health')) return 'nothing';
  return {
    url: found.settings.webhookUrl,
    message: buildAnalyticsSlackMessage({
      databaseName: found.databaseName,
      storageUrl: analyticsStorageUrl(ctx, found.incident.analyticsDatabaseId),
      incident: { ...found.incident, figures: found.incident.figures as IncidentFigures },
      resolution: claim.resolution,
      settings: found.settings,
    }),
  };
}

type ExperimentNotificationKind = Exclude<AnalyticsNotificationKind, 'analytics_data_health'>;

/** Experiments EX-070: from the activity, with the name the experiment has now. One deleted since took it along. */
async function renderExperiment(ctx: AppContext, kind: ExperimentNotificationKind, activityId: number): Promise<'nothing' | { url: string; message: SlackMessage }> {
  const [found] = await ctx.db
    .select({ id: analyticsExperiments.id, name: analyticsExperiments.name, details: analyticsExperimentActivity.details, endedAt: analyticsExperimentRuns.endedAt, databaseId: analyticsDatabases.id, databaseName: analyticsDatabases.name, settings: slackNotifications })
    .from(analyticsExperimentActivity)
    .innerJoin(analyticsExperiments, eq(analyticsExperiments.id, analyticsExperimentActivity.experimentId))
    .leftJoin(analyticsExperimentRuns, eq(analyticsExperimentRuns.id, analyticsExperimentActivity.runId))
    .innerJoin(analyticsDatabases, eq(analyticsDatabases.id, analyticsExperiments.analyticsDatabaseId))
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, analyticsDatabases.id))
    .where(eq(analyticsExperimentActivity.id, activityId));
  if (!found || !found.settings.enabled || !found.settings.webhookUrl || found.settings.mutedKinds.includes(kind)) return 'nothing';
  const { id, name, details, endedAt, databaseId, databaseName, settings } = found;
  const url = `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/analytics-databases/${databaseId}?tab=insights&panel=experiments&experiment=${id}`;
  return { url: settings.webhookUrl!, message: buildExperimentSlackMessage({ kind, databaseName, experimentName: name, isOverdue: details.reason === 'longest', isOver: endedAt !== null, url, settings }) };
}

/** RC-081, PRD 8.2: the History tab of a config database, the URL shape its page reads. */
export function configHistoryUrl(ctx: AppContext, databaseId: string): string {
  return `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/config-databases/${databaseId}?tab=history`;
}

/**
 * RC-080 to RC-082: rendered at send time from the activity (FD-006) and the version it
 * made active: the database's name, the actor's current name, the note, the changed keys
 * and condition counts, never a value, rule or list. A deleted database took its activity
 * and deliveries with it; notifications switched off send nothing.
 */
async function renderConfig(ctx: AppContext, claim: DeliveryClaim): Promise<'nothing' | { url: string; message: SlackMessage }> {
  if (claim.config_activity_id === null) return 'nothing';
  const rows = await ctx.db
    .select({
      activity: configActivity,
      settings: slackNotifications,
      databaseName: configDatabases.name,
      summary: configVersions.changeSummary,
      rolledBackFrom: configVersions.rolledBackFrom,
      userName: users.displayName,
      keyName: projectCredentials.label,
    })
    .from(configActivity)
    .innerJoin(configDatabases, eq(configDatabases.id, configActivity.configDatabaseId))
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, configActivity.configDatabaseId))
    .leftJoin(configVersions, and(eq(configVersions.configDatabaseId, configActivity.configDatabaseId), eq(configVersions.number, configActivity.versionNumber)))
    .leftJoin(users, eq(users.id, configActivity.actorUserId))
    .leftJoin(projectCredentials, eq(projectCredentials.id, configActivity.actorCredentialId))
    .where(eq(configActivity.id, claim.config_activity_id))
    .limit(1);
  const found = rows[0];
  if (!found) return 'nothing';
  if (!found.settings.enabled || !found.settings.webhookUrl) return 'nothing';
  const { activity } = found;
  return {
    url: found.settings.webhookUrl,
    message: buildConfigSlackMessage({
      kind: activity.kind,
      databaseName: found.databaseName,
      historyUrl: configHistoryUrl(ctx, activity.configDatabaseId),
      version: activity.versionNumber,
      rolledBackFrom: found.rolledBackFrom,
      actor: (activity.actorUserId ? found.userName : found.keyName) ?? (activity.actorUserId ? 'a deleted account' : 'a deleted key'),
      note: activity.note,
      summary: (found.summary as unknown as ConfigChangeSummary | null) ?? null,
      settings: found.settings,
    }),
  };
}

/** Email EM-121 to EM-123: from the incident as it stands. A kind switched off since is not sent, as when all are. */
async function renderEmail(ctx: AppContext, kind: EmailNotificationKind, incidentId: string, resolution: boolean): Promise<'nothing' | { url: string; message: SlackMessage }> {
  const [found] = await ctx.db
    .select({ incident: emailIncidents, settings: slackNotifications, databaseName: emailDatabases.name, keyLabel: projectCredentials.label, endedBy: users.displayName, openedBy: sql<string | null>`(select display_name from users where id = ${emailIncidents.figures} ->> 'openedBy')` })
    .from(emailIncidents)
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailIncidents.emailDatabaseId))
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, emailIncidents.emailDatabaseId))
    .leftJoin(projectCredentials, sql`${projectCredentials.id} = ${emailIncidents.figures} ->> 'credentialId'`)
    .leftJoin(users, sql`${users.id} = ${emailIncidents.figures} ->> 'endedBy'`)
    .where(eq(emailIncidents.id, incidentId));
  if (!found || !found.settings.enabled || !found.settings.webhookUrl || found.settings.mutedKinds.includes(kind)) return 'nothing';
  const { incident, settings, databaseName, keyLabel, endedBy, openedBy } = found;
  return {
    url: settings.webhookUrl!,
    message: buildEmailSlackMessage(kind, { databaseName, databaseUrl: emailUrl(ctx, incident.emailDatabaseId), incident, resolution, keyLabel, endedBy, openedBy, settings }),
  };
}
const emailUrl = (ctx: AppContext, databaseId: string): string => `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/email-databases/${databaseId}`;

/** Of an issue or a campaign that is over, from the entry that says so. One deleted since is not told. */
async function renderSendingEnd(ctx: AppContext, kind: EmailNotificationKind, activityId: number): Promise<'nothing' | { url: string; message: SlackMessage }> {
  const [found] = await ctx.db
    .select({ sending: emailSendings, settings: slackNotifications, databaseName: emailDatabases.name })
    .from(emailActivity)
    .innerJoin(emailSendings, eq(emailSendings.id, emailActivity.subjectId))
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailActivity.emailDatabaseId))
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, emailActivity.emailDatabaseId))
    .where(eq(emailActivity.id, activityId));
  if (!found || !found.settings.enabled || !found.settings.webhookUrl || found.settings.mutedKinds.includes(kind)) return 'nothing';
  const { sending, settings, databaseName } = found;
  const { bouncedHard, bouncedSoft, bouncedSuppressed, ...end } = await countsOf(ctx.db, sending);
  return { url: settings.webhookUrl!, message: buildSendingEndedMessage(kind, { databaseName, databaseUrl: emailUrl(ctx, sending.emailDatabaseId), settings, sending, end: { ...end, state: sending.state, bounced: bouncedHard + bouncedSoft + bouncedSuppressed } }) };
}

type ConversationKind = Extract<SupportNotificationKind, 'support_conversation_opened' | 'support_person_replied' | 'support_assigned' | 'support_late'>;

type ActivityKind = Exclude<SupportNotificationKind, 'support_conversation_opened' | 'support_person_replied'>;

/** The inbox of a support database, at a conversation or a view. */
const supportInboxUrl = (ctx: AppContext, databaseId: string, at = '', tab = 'inbox'): string => `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/support-databases/${databaseId}?tab=${tab}${at}`;

const sends = ({ enabled, webhookUrl, mutedKinds }: SlackNotificationRow, kind: SupportNotificationKind): boolean => enabled && webhookUrl !== null && !mutedKinds.includes(kind);

/**
 * Customer Support SU-131: from the conversation as it stands, or the one it was merged into (SU-017). Nothing is said of one that
 * is in Filtered since (SU-063), nor of an
 * assignment once the conversation was merged or given to another: it would name somebody it was not about. Nor of a long wait that has ended since (SU-124). What the person wrote is read only when it may be sent:
 * what opened the conversation when that is announced, else their last message. Of one that nothing proves to be theirs, not a word.
 */
async function renderConversation(ctx: AppContext, kind: ConversationKind, conversationId: string, assignedTo: string | null, databaseId: string): Promise<'nothing' | { url: string; message: SlackMessage }> {
  const c = supportConversations;
  const [found] = await ctx.db
    .select({
      id: c.id,
      number: c.number,
      source: c.source,
      settings: slackNotifications,
      databaseName: supportDatabases.name,
      assigneeId: c.assigneeId,
      isLate: lateSql(ctx.now()),
      targetHours: supportDatabases.replyTargetHours,
      assignee: users.displayName,
      announced: sql<number>`(select a.number from support_conversations a where a.id = ${conversationId})`,
      tags: sql<string[]>`array(select g.name from support_conversation_tags t join support_tags g on g.id = t.tag_id where t.conversation_id = ${c.id} order by g.name_key)`,
      excerpt: sql<string | null>`case when ${slackNotifications.contentLevel} = 'answers' then (
        select case when e.participant_id is not null and e.verdict is distinct from 'not_verified' and e.mail_fault is null then e.text end from support_entries e where e.conversation_id = ${c.id} and e.kind = 'message' and not e.automatic and e.folded_reason is null
         order by case when ${kind === 'support_conversation_opened'} and ${c.id} = ${conversationId} then e.position else -e.position end limit 1) end`,
    })
    .from(c)
    .innerJoin(supportDatabases, eq(supportDatabases.id, c.supportDatabaseId))
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, c.supportDatabaseId))
    .leftJoin(users, eq(users.id, c.assigneeId))
    .where(and(eq(c.id, endOf(databaseId, conversationId)), isNull(c.filteredReason)));
  if (!found || !sends(found.settings, kind) ) return 'nothing';
  const { id, announced, number, assigneeId, isLate, settings, ...about } = found;
  if (kind === 'support_late' && !isLate) return 'nothing';
  if (kind === 'support_assigned' && (id !== conversationId || assigneeId === null || assigneeId !== assignedTo)) return 'nothing';
  return {
    url: settings.webhookUrl!,
    message: buildSupportSlackMessage({ ...about, kind, number: announced, mergedInto: id === conversationId ? null : number, url: supportInboxUrl(ctx, databaseId, `&conversation=${id}`), settings }),
  };
}

/** SU-130: how many wait is counted now, and nothing is said once none does. Of Late, those alone that this message is about. What a departure left or a selection gave is counted as it was then. */
async function renderSupportActivity(ctx: AppContext, kind: ActivityKind, activityId: number): Promise<'nothing' | { url: string; message: SlackMessage }> {
  const [found] = await ctx.db
    .select({ activity: supportActivity.kind, details: supportActivity.details, subjectId: supportActivity.subjectId, subject: users.displayName, databaseId: supportDatabases.id, databaseName: supportDatabases.name, settings: slackNotifications })
    .from(supportActivity)
    .innerJoin(supportDatabases, eq(supportDatabases.id, supportActivity.supportDatabaseId))
    .innerJoin(slackNotifications, eq(slackNotifications.feedbackDatabaseId, supportActivity.supportDatabaseId))
    .leftJoin(users, eq(users.id, supportActivity.subjectId))
    .where(eq(supportActivity.id, activityId));
  if (!found || !sends(found.settings, kind)) return 'nothing';
  const { activity, details, subjectId, subject, databaseId, databaseName, settings } = found;
  const send = (view: string, about: SupportDatabaseNews) =>
    'count' in about && about.count === 0 ? ('nothing' as const) : { url: settings.webhookUrl!, message: buildSupportSlackMessage({ ...about, databaseName, url: supportInboxUrl(ctx, databaseId, view, 'count' in about ? undefined : kind === 'support_webhook_disabled' ? 'settings' : 'channels'), settings }) };
  const c = supportConversations;
  const mine = eq(c.supportDatabaseId, databaseId);
  switch (kind) {
    case 'support_assigned':
      return subject === null ? 'nothing' : send('', { kind, count: Number(details.count), assignee: subject });
    case 'support_unassigned':
      return send('&view=unassigned', { kind, count: Number(details.count), accessRemoved: details.reason === 'access_removed' });
    case 'support_held':
      return send('&view=filtered', { kind, mail: activity === 'mail_held', count: await ctx.db.$count(c, and(mine, eq(c.filteredReason, activity === 'mail_held' ? 'too_much_mail' : 'held'))) });
    case 'support_late': {
      const [target] = await ctx.db.select({ hours: supportDatabases.replyTargetHours }).from(supportDatabases).where(eq(supportDatabases.id, databaseId));
      return target?.hours ? send('&view=to_answer', { kind, targetHours: target.hours, count: await ctx.db.$count(c, and(mine, isLateSql(ctx.now()), sql`${c.awaitingSince} between ${String(details.since)}::timestamptz and ${String(details.until)}::timestamptz`)) }) : 'nothing';
    }
    case 'support_webhook_disabled': {
      // One that was resumed or deleted since is no news.
      const [webhook] = await ctx.db.select({ name: supportWebhookEndpoints.name }).from(supportWebhookEndpoints).where(and(eq(supportWebhookEndpoints.id, subjectId ?? ''), isNotNull(supportWebhookEndpoints.disabledAt)));
      return webhook ? send('&panel=webhooks', { kind, webhook: webhook.name, since: new Date(String(details.since)) }) : 'nothing';
    }
    case 'support_channel_problem':
      return send('&panel=email', { kind, problem: (details.code as ChannelProblem | undefined) ?? null });
    case 'support_proposals_waiting':
      return send('', { kind, count: await ctx.db.$count(c, and(mine, isNull(c.filteredReason), sql`${c.id} in (select conversation_id from support_proposals)`)) });
  }
}

/** How the submission arrived, for the metadata line. Never respondent-authored. */
function arrivalPath(clientContext: unknown): string | null {
  if (clientContext === null || typeof clientContext !== 'object') return null;
  const via = (clientContext as { via?: unknown }).via;
  if (via === 'hosted') return 'via the shared link';
  return 'via the API';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Starts the background worker.
 *
 * Unlike the purge worker's stopper, this one returns a promise and must be awaited
 * before the database pool closes. A send in flight when the pool goes away cannot record
 * that it succeeded, so its lease expires and Slack receives the message a second time —
 * which makes an ordinary deploy the most likely source of a duplicate.
 *
 * ponytail: in-process timer, one instance. The claim query already uses
 * `for update skip locked`, so a second instance would not double-send; it would just
 * share the work.
 */
export function startNotificationWorker(
  ctx: AppContext,
  intervalMs = 5_000,
): () => Promise<void> {
  let inFlight: Promise<unknown> = Promise.resolve();
  let running = false;

  const timer = setInterval(() => {
    if (running) return;
    running = true;
    inFlight = runNotificationBatch(ctx)
      .catch((error: unknown) => ctx.log.error({ err: error }, 'slack notification worker failed'))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();

  return async () => {
    clearInterval(timer);
    await inFlight;
  };
}

// --- The test message -------------------------------------------------------

/**
 * FR-168: sends a sample message immediately and reports what Slack said.
 *
 * Synchronous rather than queued, because the operator is standing there having just
 * pasted a URL, and the whole point is to turn a misconfigured webhook from a silent
 * asynchronous failure into an answer on screen.
 *
 * The content is placeholder text, never a real submission. That makes the privacy
 * setting concrete before it applies to anybody's actual answer, and means testing an
 * integration never exposes a respondent.
 */
export async function sendTestMessage(
  ctx: AppContext,
  databaseId: string,
  databaseName: string,
): Promise<{ delivered: true }> {
  const settings = await getSlackNotifications(ctx, databaseId);
  if (!settings.webhookUrl) {
    throw apiError('validation_failed', 'Add a Slack webhook URL first.', [
      { path: 'webhookUrl', code: 'required', message: 'A webhook URL is needed.' },
    ]);
  }

  // Foundations §23: an analytics database announces data-health incidents only, so its test
  // is one of those, with example figures, rather than the feedback sample; a config
  // database's is a sample publish, an email or a support database's says what it will announce.
  const message = databaseId.startsWith('eml_')
    ? plainTestMessage(ctx, `email-databases/${databaseId}`, databaseName, settings, 'messages arrive here when an issue or a campaign is sent, paused, held or fails, when a mail connection, a domain or a webhook needs attention, or when a key nears its daily limit. Never for one message or one contact.')
    : databaseId.startsWith('sup_')
    ? plainTestMessage(ctx, `support-databases/${databaseId}`, databaseName, settings, 'messages about its conversations arrive here.')
    : databaseId.startsWith('cfg_')
    ? configTestMessage(ctx, databaseId, databaseName, settings)
    : databaseId.startsWith('adb_')
    ? buildAnalyticsSlackMessage({
        databaseName,
        storageUrl: analyticsStorageUrl(ctx, databaseId),
        incident: { kind: 'rate_limited', openedAt: new Date(), resolvedAt: null, figures: { events: 12_480 } },
        resolution: false,
        // The heading is not escaped (it is the operator's), so the database name in the default one is.
        settings: { ...settings, messageTitle: settings.messageTitle ?? `Test message from Inlet · ${escapeSlackText(databaseName)}` },
      })
    : feedbackTestMessage(ctx, databaseId, databaseName, settings);

  const result = await sendSlackWebhook(
    settings.webhookUrl,
    message,
    ctx.env.slackWebhookOrigins,
  );

  if (result.kind === 'ok') {
    await ctx.db
      .update(slackNotifications)
      .set({ lastDeliveryAt: new Date(), lastError: null, lastErrorAt: null })
      .where(eq(slackNotifications.feedbackDatabaseId, databaseId));
    return { delivered: true };
  }

  await ctx.db
    .update(slackNotifications)
    .set({ lastError: result.reason.slice(0, 500), lastErrorAt: new Date() })
    .where(eq(slackNotifications.feedbackDatabaseId, databaseId));

  throw apiError('slack_delivery_failed', `Slack did not accept the message (${result.reason}).`, [
    { path: 'webhookUrl', code: result.reason, message: slackAdvice(result.reason) },
  ]);
}

/**
 * Foundations §23, Remote Config 8.2: a config database announces publishes, rollbacks and
 * unpublishes, so its test is a sample publish rendered by the real builder, with an example
 * version and no value, rule or list (RC-081).
 */
function configTestMessage(ctx: AppContext, databaseId: string, databaseName: string, settings: SlackNotificationRow): SlackMessage {
  return buildConfigSlackMessage({
    kind: 'publish',
    databaseName,
    historyUrl: configHistoryUrl(ctx, databaseId),
    version: 1,
    rolledBackFrom: null,
    actor: 'Inlet',
    note: 'This is a test; nothing was published.',
    summary: null,
    // The heading is not escaped (it is the operator's), so the database name in the default one is.
    settings: { ...settings, messageTitle: settings.messageTitle?.trim() || `Test message from Inlet · ${escapeSlackText(databaseName)}` },
  });
}

/** Email EM-121, EM-122, and support databases: what the real messages will be about, with no address and no figure. */
function plainTestMessage(ctx: AppContext, path: string, databaseName: string, settings: SlackNotificationRow, about: string): SlackMessage {
  const name = escapeSlackText(databaseName);
  const heading = settings.messageTitle?.trim() || `Test message from Inlet · ${name}`;
  const url = `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/${path}`;
  const text = `*${heading}*\n${name}: ${about}\n<${url}|Open in Inlet>`;
  return {
    text: heading,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
    ...(settings.channel ? { channel: settings.channel } : {}),
    ...(settings.username ? { username: settings.username } : {}),
    ...(settings.iconEmoji ? { icon_emoji: settings.iconEmoji } : {}),
  };
}

/** FR-168: the feedback sample, placeholder text and never a real submission. */
function feedbackTestMessage(ctx: AppContext, databaseId: string, databaseName: string, settings: SlackNotificationRow): SlackMessage {
  const note =
    settings.contentLevel === 'link_only'
      ? 'Real notifications will carry no answer content.'
      : settings.contentLevel === 'answers'
        ? 'Real notifications will include answer content.'
        : 'Real notifications will include answer content and collected email addresses.';

  return buildSlackMessage({
    databaseName,
    databaseId,
    submissionId: 'sub_example',
    submissionUrl: `${ctx.env.INLET_PUBLIC_URL.replace(/\/$/, '')}/databases/${databaseId}`,
    // A test message belongs to no published version, so it does not claim one.
    formVersion: null,
    createdAt: new Date(),
    answers: { el_example000: { type: 'text', value: `Example answer. ${note}` } },
    definition: {
      pages: [
        {
          id: 'pg_example00',
          elements: [
            {
              id: 'el_example000',
              type: 'text',
              label: 'Example question',
              required: false,
              multiline: false,
              maxLength: 500,
            },
          ],
        },
      ],
    },
    attachmentCount: 0,
    via: 'a test message',
    settings: {
      ...settings,
      // The operator's title is not escaped; the database name in the default one is.
      messageTitle: settings.messageTitle ?? `Test message from Inlet · ${escapeSlackText(databaseName)}`,
      contentLevel: settings.contentLevel === 'link_only' ? 'answers' : settings.contentLevel,
    },
  });
}

/** Turns a Slack error string into something an operator can act on. */
function slackAdvice(reason: string): string {
  if (reason.includes('no_service') || reason.includes('invalid_token')) {
    return 'Slack does not recognise this webhook. It may have been deleted or regenerated.';
  }
  if (reason.includes('channel_not_found')) return 'That channel does not exist in Slack.';
  if (reason.includes('channel_is_archived')) return 'That channel is archived in Slack.';
  if (reason.includes('action_prohibited')) return 'A Slack admin policy blocked the message.';
  if (reason === 'timeout' || reason === 'network') return 'Slack could not be reached. Try again.';
  if (reason === 'origin_not_allowed') return 'That address is not a Slack webhook.';
  return 'Slack refused the message.';
}
