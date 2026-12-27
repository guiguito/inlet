import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { desc, eq } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { emailDatabases, emailTrackingModeEnum, type EmailDatabaseRow } from '../../db/schema.js';
import { listAccessibleEmailDatabaseIds, requireEmailDatabase, requireProject } from '../../services/access.js';
import { linkAnalytics, readAnalyticsLink } from '../../services/email/analytics-link.js';
import { EMAIL_ACTIVITY_KINDS, listEmailActivity } from '../../services/email/activity.js';
import {
  changesEmailSettings,
  createEmailDatabase,
  effectiveEmailKeyLimits,
  effectiveEmailRetention,
  emailDeletionImpact,
  emailKeyLimitMaximums,
  emailRetentionBounds,
  updateEmailDatabase,
} from '../../services/email/databases.js';
import { isHeld, readHold, releaseHold } from '../../services/email/hold.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { deleteLinkedEmailDatabase } from '../../services/support/channel.js';
import { acceptLosingRepliesQuery, createDatabaseBodySchema, databaseIdParam, errorsFor, projectIdParam } from '../schemas.js';

/**
 * Email databases (Email PRD 6.1, 7.1 and 7.2). Registered without a prefix, as the config
 * routes are. Every route takes a secret key or a session; `requireManagementPrincipal` refuses a
 * publishable key, which does nothing in an email database (EM-013).
 */

const bounds = z.object({ min: z.int(), max: z.int() });
const trackingMode = z.enum(emailTrackingModeEnum.enumValues);

const keyLimitsSchema = z.object({
  addressesPerDay: z.int().describe('EM-079: different addresses a key reaches in a day through the transactional route.'),
  criticalAddressesPerDay: z.int().describe('EM-079: further addresses a day that messages marked `critical` may reach.'),
  automaticPerHour: z.int().describe('EM-153: people who receive an automatic message in an hour because of calls made with a key, all keys together, while key sending is off.'),
  automaticPerDay: z.int().describe('EM-153: the same in a day.'),
});

export const emailDatabaseSchema = z.object({
  id: z.string().describe('Stable public identifier, prefixed eml_ (EM-001).'),
  projectId: z.string(),
  name: z.string(),
  type: z.literal('email').describe('Foundations FD-001: the database type, fixed at creation.'),
  timezone: z.string().describe('IANA name: the default of schedules, and of a contact without one.'),
  defaultLanguage: z.string().describe('Canonical BCP 47.'),
  tracking: z.object({ clicks: trackingMode, opens: trackingMode }).describe('EM-250: for marketing and service messages.'),
  retention: z
    .object({
      messageMonths: z.int().describe('How long messages are kept.'),
      contentDays: z.int().describe('How long the content and values of a message are kept, from its last attempt; never longer than the message.'),
      eventDays: z.int().describe('How long the events behind them are kept in PostgreSQL.'),
      customEventMonths: z.int().describe('EM-631: how long the events your backend reports are kept.'),
    })
    .describe('EM-140: in force, the stored values at the deployment’s current bounds.'),
  retentionBounds: z.object({ messageMonths: bounds, contentDays: bounds, eventDays: bounds, customEventMonths: bounds }).describe('FD-032: the bounds on this deployment.'),
  keySending: z.boolean().describe('EM-150: whether an API key, and so MCP, may cause mail to many people.'),
  keyLimits: keyLimitsSchema.describe('In force: the database’s own, or the deployment’s default.'),
  keyLimitMaximums: keyLimitsSchema.describe('FD-032: the most an Admin may set on this deployment.'),
  analyticsDatabaseId: z.string().nullable().describe('EM-106: the analytics database it is linked to. See GET …/analytics-link.'),
  hold: z.object({ label: z.string(), since: z.date().nullable() }).nullable().describe('Section 11: this email database was restored from a backup, and sends nothing until a signed-in Admin releases it. See GET …/hold. Null otherwise.'),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const time = z.date().nullable();
const holdSchema = z.object({
  held: z.boolean(),
  label: z.string().nullable().describe('INLET_EMAIL_HOLD of this server, to repeat at the release. Null when it is not set.'),
  since: time.describe('When this server was first started under the label. What was staged before is marked `unknown` at the release; what was accepted after leaves then.'),
  lastActivityAt: time.describe('The last sign of life in the backup: it was taken after this.'),
  optOutsLostSince: time.describe('Unsubscribes, complaints and bounces after this are not known here.'),
  waiting: z
    .object({
      stagedBefore: z.object({ transactional: z.int(), service: z.int(), marketing: z.int() }).describe('Messages that waited when the backup was taken. They may have left since.'),
      inDoubt: z.int().describe('Messages whose outcome was awaited. They stay `unknown`, and none is repeated.'),
      acceptedSince: z.int().describe('Messages accepted under the hold: they leave at the release.'),
      sendings: z.int().describe('Issues and campaigns that wait, after the release, for a person to say whether each had left: `POST /sendings/{sendingId}/confirm` with `hadLeft`.'),
      webhooks: z.int().describe('Outbound webhooks that leave at the release, under the IDs they had: a receiver that has one already drops it.'),
    })
    .nullable(),
  suppressionLists: z.array(z.object({ connectionId: z.string(), name: z.string(), state: z.enum(['reading', 'read', 'failed']), readAt: time, problem: z.string().nullable() })).describe('The provider’s list of each real connection, read again since the hold began. The release waits for those that are `reading`.'),
  sendings: z.array(z.object({
    id: z.string(), kind: z.enum(['issue', 'campaign']), name: z.string(), scheduledAt: time, timezone: z.string().nullable().describe('The zone its time was set in.'), startedAt: time.describe('When it had begun, in the backup.'),
    people: z.int().nullable().describe('How many it was for.'), hadLeft: z.boolean().nullable().describe('What somebody answered already, when the work was cut short.'),
  })).describe('The first 50 of `waiting.sendings`. The release sends none of them, and answers for none.'),
  canRelease: z.boolean(),
  notice: z.string().nullable(),
});

const analyticsLinkSchema = z.object({
  linked: z
    .object({
      analyticsDatabaseId: z.string(),
      name: z.string().nullable().describe('Null when the caller may not open it.'),
      since: z.date().describe('Events recorded from then on are copied, and none before.'),
      waiting: z.object({ events: z.int(), since: time }).describe('Not copied yet. They wait while the event store is away, and nothing else does. A click rests fifteen seconds, in case a machine made it.'),
      refused: z.array(z.object({ code: z.string().describe('`event_too_old`: older than that database accepts, when an outage ended. `event_name_limit`: it has no room for another event name. `event_blocked`: somebody blocked the name there. Otherwise as in the answer of analytics ingest.'), events: z.int(), lastAt: z.date() })).describe('Refused for good since it was linked.'),
      openGoals: z.array(z.object({ id: z.string(), kind: z.enum(['issue', 'campaign']), name: z.string() })).describe('The issues and campaigns whose goal is still being read there: changing the link or taking it away ends it. The first 50.'),
    })
    .nullable(),
});

const createBodySchema = createDatabaseBodySchema.extend({
  timezone: z.string().min(1).max(64).optional().describe('An IANA name, UTC when left out.'),
  defaultLanguage: z.string().min(1).max(35).optional().describe('A BCP 47 code, `en` when left out.'),
});

const ceiling = z.int().nullable().optional();
const updateBodySchema = z
  .object({
    name: createDatabaseBodySchema.shape.name.optional().describe('Creator or Admin. Everything else needs an Admin.'),
    timezone: createBodySchema.shape.timezone,
    defaultLanguage: createBodySchema.shape.defaultLanguage,
    tracking: z.object({ clicks: trackingMode.optional(), opens: trackingMode.optional() }).optional().describe('A signed-in Admin only.'),
    retention: z
      .object({ messageMonths: z.int().optional(), contentDays: z.int().optional(), eventDays: z.int().optional(), customEventMonths: z.int().optional() })
      .optional()
      .describe('Within `retentionBounds`, else `setting_out_of_bounds`.'),
    keySending: z.boolean().optional().describe('A key may turn it off; only a signed-in Admin turns it on.'),
    keyLimits: z
      .object({ addressesPerDay: ceiling, criticalAddressesPerDay: ceiling, automaticPerHour: ceiling, automaticPerDay: ceiling })
      .optional()
      .describe('A key may lower one; only a signed-in Admin raises one, to `keyLimitMaximums` at most. Null returns to the deployment’s default.'),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one setting.');

const deletionImpactSchema = z.object({
  contacts: z.int(),
  subscribedContacts: z.int().describe('Contacts subscribed to at least one list.'),
  newsletters: z.int().describe('Their public pages answer 404 at once.'),
  messages: z.int().describe('Messages kept.'),
  supportDatabases: z.int().describe('EM-004: support databases linked to it, which lose their email channel.'),
  supportRepliesWaiting: z.int().describe('EM-005: replies of theirs that wait to leave. Above 0, deletion is refused with `support_replies_pending` unless their loss is accepted.'),
  sendingsInProgress: z.int().describe('EM-005: above 0, deletion is refused with `email_sending_in_progress`.'),
  unsubscribeLinksUntil: z
    .string()
    .nullable()
    .describe('EM-005: marketing was sent in the last 60 days, and several countries require its unsubscribe links to work until this day; null otherwise.'),
  remainsAtProvider: z
    .array(z.object({ connectionId: z.string(), connection: z.string().describe('Its name, which two may share.'), kind: z.string(), name: z.string() }))
    .describe('EM-006: domains, webhooks and queues that stay at the mail provider, to be removed there.'),
  notice: z.string(),
});

const activitySchema = z.object({
  id: z.int(),
  kind: z.enum(EMAIL_ACTIVITY_KINDS),
  actor: z
    .object({ kind: z.enum(['user', 'key']), id: z.string(), name: z.string().nullable().describe('Null once the account or the key is gone.') })
    .nullable()
    .describe('Null when Inlet itself acted.'),
  subjectId: z.string().nullable().describe('The ID of what was acted on.'),
  sendingName: z.string().nullable().describe('When that is an issue or a campaign, its name now. Null once it is deleted.'),
  details: z.record(z.string(), z.unknown()).describe('Counts, and settings before and after. Never an address.'),
  createdAt: z.date(),
});

export const pageSchema = z.object({
  cursor: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/, 'the nextCursor of the previous page')
    .refine((value) => Number(value) <= 2_147_483_647, 'the nextCursor of the previous page')
    .optional()
    .describe('The `nextCursor` of the previous page.'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function emailDatabaseRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    // Field by field: the signing secret never leaves (EM-001).
    const present = (row: EmailDatabaseRow) => ({
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      type: 'email' as const,
      timezone: row.timezone,
      defaultLanguage: row.defaultLanguage,
      tracking: { clicks: row.trackClicks, opens: row.trackOpens },
      retention: effectiveEmailRetention(row, ctx.env.limits),
      retentionBounds: emailRetentionBounds(ctx.env.limits),
      keySending: row.keySending,
      keyLimits: effectiveEmailKeyLimits(row, ctx.env.limits),
      keyLimitMaximums: emailKeyLimitMaximums(ctx.env.limits),
      analyticsDatabaseId: row.analyticsDatabaseId,
      hold: isHeld(ctx, row) ? { label: ctx.env.INLET_EMAIL_HOLD, since: row.holdSince } : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });

    app.get(
      '/projects/:projectId/email-databases',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'List the email databases of a project',
          description: 'The ones the caller can read, newest first.',
          params: projectIdParam,
          response: { 200: z.array(emailDatabaseSchema), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { role } = await requireProject(ctx.db, principal, request.params.projectId, 'viewer');
        const accessible = role === 'admin' ? null : new Set(await listAccessibleEmailDatabaseIds(ctx.db, principal));
        const rows = await ctx.db.select().from(emailDatabases).where(eq(emailDatabases.projectId, request.params.projectId)).orderBy(desc(emailDatabases.createdAt));
        return rows.filter((row) => accessible === null || accessible.has(row.id)).map(present);
      },
    );

    app.post(
      '/projects/:projectId/email-databases',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Create an email database',
          description:
            'EM-001. Creator or Admin. It works at once: every stream (transactional, service, marketing) goes through a test connection that delivers nothing, with a sample sender, and it holds one public list, "Product updates", with double opt-in. It needs no mail provider, no ClickHouse and no `INLET_ENCRYPTION_KEY`.',
          params: projectIdParam,
          body: createBodySchema,
          response: { 201: emailDatabaseSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        await requireProject(ctx.db, principal, request.params.projectId, 'creator');
        return reply.code(201).send(present(await createEmailDatabase(ctx, { projectId: request.params.projectId, ...request.body, principal })));
      },
    );

    app.get(
      '/email-databases/:databaseId',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Read an email database',
          description: 'Viewer or above. Its settings in force, and their bounds on this deployment.',
          params: databaseIdParam,
          response: { 200: emailDatabaseSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return present(database);
      },
    );

    app.patch(
      '/email-databases/:databaseId',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Rename an email database or change its settings',
          description:
            'EM-003. Send only what changes. A name takes a Creator or Admin; everything else an Admin of the database or the project. An API key may change the timezone, the language and the retention, turn key sending off and lower a limit; it is refused with `insufficient_scope` for what is tracked, turning key sending on and raising a limit. Repeating a setting as it is changes nothing and is never refused. Changes of tracking, retention, key sending and limits are recorded in the activity.',
          params: databaseIdParam,
          body: updateBodySchema,
          response: { 200: emailDatabaseSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, changesEmailSettings(request.body) ? 'admin' : 'creator');
        return present(await updateEmailDatabase(ctx, database.id, principal, request.body));
      },
    );

    app.get(
      '/email-databases/:databaseId/analytics-link',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Read the link to an analytics database',
          description: 'EM-106. Viewer or above. Which analytics database what happens to the messages is copied to, how far the copy is, and what was refused there.',
          params: databaseIdParam,
          response: { 200: analyticsLinkSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readAnalyticsLink(ctx, principal, database);
      },
    );

    app.put(
      '/email-databases/:databaseId/analytics-link',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Link an analytics database, or take the link away',
          description:
            'EM-106. A signed-in Admin of this email database and of the analytics database, which is of the same project; never a key. From then on, each message accepted, delivered, clicked, bounced, complained of or unsubscribed from, of a contact with a user ID, is also a background event of that user there: `email_sent`, `email_delivered`, `email_clicked`, `email_bounced`, `email_complained`, `email_unsubscribed`, of the category `email`. Those names are then refused from any other source. Clicks only of people who agreed to individual tracking, never openings, and nothing from before the link. Changing it or taking it away (null) deletes the clicks that were copied, and ends the goals on events of that database: their figures stay as they are.',
          params: databaseIdParam,
          body: z.strictObject({ analyticsDatabaseId: z.string().max(64).nullable() }),
          response: { 200: analyticsLinkSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        return readAnalyticsLink(ctx, principal, await linkAnalytics(ctx, database, principal, request.body.analyticsDatabaseId));
      },
    );

    app.get(
      '/email-databases/:databaseId/hold',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Whether it is held after a restore, and what waits',
          description: 'Email PRD section 11. Viewer or above. After a backup is restored, the server is started with `INLET_EMAIL_HOLD` at a new label, and no message and no webhook leaves until an Admin releases each email database. What to know before that: when the backup was last alive, what waits, and since when opt-outs are lost.',
          params: databaseIdParam,
          response: { 200: holdSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readHold(ctx, database);
      },
    );

    app.post(
      '/email-databases/:databaseId/hold/release',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Release it after a restore',
          description:
            'Email PRD section 11. A signed-in Admin, never a key. Messages that waited in the backup become `unknown`, and none of them leaves by itself: send a transactional one again with `POST …/messages/{messageId}/resend`. No batch in doubt is repeated. The suppression lists of the providers are read again. Then what was accepted since the restore leaves. `sending_state_conflict` when nothing is held, or while a suppression list is being read for the first time; `confirmation_mismatch` for another label. Asked for again, it goes on where it broke off, and changes nothing once it is done.',
          params: databaseIdParam,
          body: z.object({ label: z.string().max(64).describe('The label of the hold, from GET …/hold.') }),
          response: { 200: holdSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        await releaseHold(ctx, database.id, principal, request.body.label);
        return readHold(ctx, (await requireEmailDatabase(ctx.db, principal, database.id, 'admin')).database);
      },
    );

    app.get(
      '/email-databases/:databaseId/activity',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'List the activity',
          description:
            'EM-120. Viewer or above. What people, keys and Inlet did in this email database, newest first, with the actor, the time and the counts, and never an address. 50 a page by default; pass `nextCursor` back as `cursor`.',
          params: databaseIdParam,
          querystring: pageSchema,
          response: { 200: z.object({ activity: z.array(activitySchema), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { cursor, limit } = request.query;
        return listEmailActivity(ctx, database.id, { before: cursor === undefined ? undefined : Number(cursor), limit });
      },
    );

    app.get(
      '/email-databases/:databaseId/deletion-impact',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'What deleting this email database would remove',
          description: 'EM-004 to EM-006, FD-008. Database or project Admin.',
          params: databaseIdParam,
          response: { 200: deletionImpactSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        return emailDeletionImpact(ctx, database);
      },
    );

    app.delete(
      '/email-databases/:databaseId',
      {
        schema: {
          tags: ['Email databases'],
          summary: 'Permanently delete an email database',
          description:
            'EM-004. Database or project Admin. Refused with `email_sending_in_progress` while a sending is in progress, and with `support_replies_pending` while replies of a linked support database wait to leave, unless `acceptLosingReplies=true`. Those support databases are unlinked, and keep their conversations. Nothing of it can be read from then on, and its public pages and links stop resolving at once; its files, its messages and their events are erased from storage in the minutes that follow. Nothing is deleted at the mail provider. As for the other types, the HTTP route takes no confirmation; the interface and the MCP tool `delete_email_database` ask for the exact name (FD-022).',
          params: databaseIdParam,
          querystring: acceptLosingRepliesQuery,
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        await deleteLinkedEmailDatabase(ctx, principal, database.id, request.query.acceptLosingReplies === 'true');
        return { deleted: true as const };
      },
    );
  };
}
