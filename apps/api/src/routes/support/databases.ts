import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { desc, eq } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { supportDatabases, type SupportDatabaseRow } from '../../db/schema.js';
import { listAccessibleSupportDatabaseIds, requireProject, requireSupportDatabase } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import {
  changesSupportSettings,
  createSupportDatabase,
  deleteSupportDatabase,
  effectiveSupportRetention,
  supportDeletionImpact,
  supportRetentionBounds,
  updateSupportDatabase,
} from '../../services/support/databases.js';
import { listSupportActivity, SUPPORT_ACTIVITY_KINDS } from '../../services/support/activity.js';
import { shownNameSchema } from '../../services/support/library.js';
import { pageSchema } from '../email/databases.js';
import { createDatabaseBodySchema, databaseIdParam, errorsFor, projectIdParam } from '../schemas.js';

/**
 * Support databases (Customer Support 6.1, 7.2 and 7.3). Registered without a prefix, as the email
 * routes are. Every route takes a secret key or a session; the client routes of 7.1 are apart.
 */

const nameSchema = createDatabaseBodySchema.shape.name;

const supportDatabaseSchema = z.object({
  id: z.string().describe('Stable public identifier, prefixed sup_ (SU-001).'),
  projectId: z.string(),
  type: z.literal('support').describe('Foundations FD-001: the database type, fixed at creation.'),
  name: z.string(),
  publicName: z.string().describe('The name people see.'),
  defaultLanguage: z.string().describe('Canonical BCP 47.'),
  userTokensRequired: z.boolean().describe('SU-034: whether a person must be proven by a user token.'),
  autoSolveDays: z.int().nullable().describe('SU-019: days without an answer after which a waiting conversation is solved; null when off.'),
  keyReplies: z.boolean().describe('SU-151: whether an API key, and so MCP, may send replies to people.'),
  keyReplyName: z.string().nullable().describe('SU-151: the name people see on them.'),
  retentionMonths: z.int().nullable().describe('SU-140: months a conversation is kept after its last entry, in force at the deployment’s current bounds; null without limit.'),
  retentionBounds: z.object({ min: z.int(), max: z.int() }).describe('FD-032: the bounds on this deployment.'),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const createBodySchema = createDatabaseBodySchema.extend({
  publicName: nameSchema.optional().describe('The name people see; `name` when left out.'),
  defaultLanguage: z.string().min(1).max(35).optional().describe('A BCP 47 code, `en` when left out.'),
});

const updateBodySchema = z
  .object({
    name: nameSchema.optional().describe('Creator or Admin. Everything else needs an Admin.'),
    publicName: nameSchema.optional().describe('A signed-in Admin only.'),
    defaultLanguage: createBodySchema.shape.defaultLanguage,
    userTokensRequired: z.boolean().optional(),
    autoSolveDays: z.int().nullable().optional().describe('1 to 90; null switches it off.'),
    keyReplies: z.boolean().optional().describe('A key may turn it off; only a signed-in Admin turns it on.'),
    keyReplyName: shownNameSchema.nullable().optional().describe('A signed-in Admin only.'),
    retentionMonths: z.int().nullable().optional().describe('Within `retentionBounds`; null keeps without limit.'),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one setting.');

const deletionImpactSchema = z.object({
  conversations: z.int(),
  waitingForTeam: z.int().describe('Those among them that wait for the team: `new` or `open`.'),
  attachments: z.int(),
  notice: z.string(),
});

const activitySchema = z.object({
  id: z.int(),
  kind: z.enum(SUPPORT_ACTIVITY_KINDS),
  summary: z.string().describe('What happened, in a sentence.'),
  actor: z
    .object({ kind: z.enum(['user', 'key']), id: z.string(), name: z.string().nullable().describe('Null once the account or the key is gone.') })
    .nullable()
    .describe('Null when Inlet itself acted.'),
  subjectId: z.string().nullable().describe('The ID of what was acted on: a block, a tag, a saved reply, or the member who lost or was given conversations.'),
  details: z.record(z.string(), z.unknown()).describe('Counts, and settings before and after. Never who wrote, nor what.'),
  createdAt: z.date(),
});

export function supportDatabaseRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support databases'];
    // Field by field: the secret never leaves (section 9.3).
    const present = (row: SupportDatabaseRow) => ({
      id: row.id,
      projectId: row.projectId,
      type: 'support' as const,
      name: row.name,
      publicName: row.publicName,
      defaultLanguage: row.defaultLanguage,
      userTokensRequired: row.userTokensRequired,
      autoSolveDays: row.autoSolveDays,
      keyReplies: row.keyReplies,
      keyReplyName: row.keyReplyName,
      retentionMonths: effectiveSupportRetention(row, ctx.env.limits),
      retentionBounds: supportRetentionBounds(ctx.env.limits),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });

    app.get(
      '/projects/:projectId/support-databases',
      {
        schema: {
          tags,
          summary: 'List the support databases of a project',
          description: 'The ones the caller can read, newest first.',
          params: projectIdParam,
          response: { 200: z.array(supportDatabaseSchema), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { role } = await requireProject(ctx.db, principal, request.params.projectId, 'viewer');
        const accessible = role === 'admin' ? null : new Set(await listAccessibleSupportDatabaseIds(ctx.db, principal));
        const rows = await ctx.db.select().from(supportDatabases).where(eq(supportDatabases.projectId, request.params.projectId)).orderBy(desc(supportDatabases.createdAt));
        return rows.filter((row) => accessible === null || accessible.has(row.id)).map(present);
      },
    );

    app.post(
      '/projects/:projectId/support-databases',
      {
        schema: {
          tags,
          summary: 'Create a support database',
          description: 'SU-001. Creator or Admin. It needs nothing from the operator: no mail provider, no ClickHouse and no `INLET_ENCRYPTION_KEY`.',
          params: projectIdParam,
          body: createBodySchema,
          response: { 201: supportDatabaseSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        await requireProject(ctx.db, principal, request.params.projectId, 'creator');
        return reply.code(201).send(present(await createSupportDatabase(ctx, { projectId: request.params.projectId, ...request.body, principal })));
      },
    );

    app.get(
      '/support-databases/:databaseId',
      {
        schema: {
          tags,
          summary: 'Read a support database',
          description: 'Viewer or above. Its settings in force, and the bounds of its retention on this deployment.',
          params: databaseIdParam,
          response: { 200: supportDatabaseSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return present(database);
      },
    );

    app.patch(
      '/support-databases/:databaseId',
      {
        schema: {
          tags,
          summary: 'Rename a support database or change its settings',
          description:
            'SU-003. Send only what changes. A name takes a Creator or Admin; everything else an Admin of the database or the project. An API key is refused with `insufficient_scope` for the public name, the name shown on key replies, and turning key replies on; it may turn them off. For an Admin or a key, repeating a setting as it is changes nothing and is not refused; a Creator sends `name` alone. Changes are recorded in the activity, without their texts.',
          params: databaseIdParam,
          body: updateBodySchema,
          response: { 200: supportDatabaseSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, changesSupportSettings(request.body) ? 'admin' : 'creator');
        return present(await updateSupportDatabase(ctx, database.id, principal, request.body));
      },
    );

    app.get(
      '/support-databases/:databaseId/activity',
      {
        schema: {
          tags,
          summary: 'List the activity',
          description:
            'SU-134. Viewer or above. What members, keys and Inlet did to the settings, the blocks and what was deleted, newest first, kept as long as the database. It names conversations by number, and the people who write not at all. 50 a page by default; pass `nextCursor` back as `cursor`.',
          params: databaseIdParam,
          querystring: pageSchema,
          response: { 200: z.object({ activity: z.array(activitySchema), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { cursor, limit } = request.query;
        return listSupportActivity(ctx, database.id, { before: cursor === undefined ? undefined : Number(cursor), limit });
      },
    );

    app.get(
      '/support-databases/:databaseId/deletion-impact',
      {
        schema: {
          tags,
          summary: 'What deleting this support database would remove',
          description: 'SU-004, FD-008. Database or project Admin.',
          params: databaseIdParam,
          response: { 200: deletionImpactSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        return supportDeletionImpact(ctx.db, request.params.databaseId);
      },
    );

    app.delete(
      '/support-databases/:databaseId',
      {
        schema: {
          tags,
          summary: 'Permanently delete a support database',
          description: 'SU-004. Database or project Admin, with `confirm` set to its exact name (`400 confirmation_mismatch` otherwise). Nothing of it can be read from then on, in the interface or in the application.',
          params: databaseIdParam,
          body: z.object({ confirm: z.string().max(400).describe('The exact name of the support database.') }),
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        await deleteSupportDatabase(ctx, database, request.body.confirm);
        return { deleted: true as const };
      },
    );
  };
}
