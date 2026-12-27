import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Role } from '@inlet/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { desc, eq } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { emailReceivingStateEnum, supportDatabases, type SupportDatabaseRow } from '../../db/schema.js';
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
import { createAddress, deleteAddress, linkChannel, listAddresses, readChannel, testAddress, unlinkChannel, updateAddress } from '../../services/support/channel.js';
import { oneLine } from '../../services/support/client.js';
import { shownNameSchema } from '../../services/support/library.js';
import { CHANNEL_PROBLEMS } from '../../services/support-slack-message.js';
import { personOnly } from '../../services/email/databases.js';
import { pageSchema } from '../email/databases.js';
import { acceptLosingRepliesQuery, createDatabaseBodySchema, databaseIdParam, errorsFor, projectIdParam } from '../schemas.js';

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
  addresses: z.array(z.string()).describe('Its support addresses, to which mailboxes may go on forwarding.'),
  notice: z.string(),
});

const receivingDomainSchema = z.object({ id: z.string(), name: z.string(), state: z.enum(emailReceivingStateEnum.enumValues).describe('Of its MX record. The record to create is on its page in the email database.') });
const channelSchema = z.object({
  linked: z
    .object({
      emailDatabaseId: z.string(),
      name: z.string().nullable().describe('Null for who cannot open that email database.'),
      sender: z.object({ id: z.string(), fromName: z.string(), fromAddress: z.string() }).describe('Who replies come from.'),
      receivingDomain: receivingDomainSchema.extend({ unknownMail: z.int().describe('Messages that came to it for no address in use, deleted unread.') }).describe('The domain that the answers to replies come to.'),
      testConnection: z.boolean().describe('Replies leave through the test connection, which delivers nothing.'),
      problems: z.array(z.object({ code: z.enum(Object.keys(CHANNEL_PROBLEMS) as [keyof typeof CHANNEL_PROBLEMS]), message: z.string() })).describe('What does not work now. The email database says why.'),
    })
    .nullable(),
  repliesWaiting: z.int().describe('Replies that wait to leave by email: above 0, unlinking is refused with `support_replies_pending` unless their loss is accepted.'),
});
const addressSchema = z.object({
  id: z.string().describe('Prefixed sad_.'),
  address: z.string(),
  name: z.string(),
  tagIds: z.array(z.string()).describe('Given to what it receives.'),
  receivingDomain: receivingDomainSchema,
  automaticMailUntil: z.date().describe('SU-062: until then automatic mail opens a conversation, so that the confirmation of a mailbox that forwards here is seen. Later it goes to Filtered.'),
  lastMailAt: z.date().nullable().describe('When the last message came.'),
  test: z.object({ sentAt: z.date(), receivedAt: z.date().nullable().describe('Null: it has not come back.') }).nullable().describe('The last test message.'),
  createdAt: z.date(),
});
const addressName = z.string().overwrite(oneLine).min(1).max(100).describe('For the team.');
const addressTags = z.array(z.string().max(64)).max(20).describe('IDs of tags. One that is deleted later is passed over.');
const addressParam = databaseIdParam.extend({ addressId: z.string().min(1).max(64) });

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

    /** Matrix 7.3: read by a Viewer, tested by a Creator or a key, changed by a signed-in Admin alone. */
    const at = async (request: FastifyRequest, databaseId: string, role: Role, act?: string) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireSupportDatabase(ctx.db, principal, databaseId, role);
      if (act !== undefined && principal.kind === 'credential') throw personOnly(act);
      return { principal, database };
    };

    app.get(
      '/support-databases/:databaseId/channel',
      {
        schema: {
          tags,
          summary: 'Read the email channel',
          description: 'SU-050. Viewer or above. The linked email database, the sender replies come from, the receiving domain their answers come to, and what does not work.',
          params: databaseIdParam,
          response: { 200: channelSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const { principal, database } = await at(request, request.params.databaseId, 'viewer');
        return readChannel(ctx.db, principal, database.id);
      },
    );

    app.put(
      '/support-databases/:databaseId/channel',
      {
        schema: {
          tags,
          summary: 'Link an email database, or change the sender or the receiving domain',
          description:
            'SU-050. A signed-in Admin of this support database and of the email database, which is of the same project; never a key. The sender and the receiving domain are of that email database. Replies leave on its transactional stream. To link another email database, unlink this one first.',
          params: databaseIdParam,
          body: z.strictObject({ emailDatabaseId: z.string().min(1).max(64), senderId: z.string().min(1).max(64), receivingDomainId: z.string().min(1).max(64) }),
          response: { 200: channelSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const { principal, database } = await at(request, request.params.databaseId, 'admin', 'link an email database');
        await linkChannel(ctx, principal, database, request.body);
        return readChannel(ctx.db, principal, database.id);
      },
    );

    app.delete(
      '/support-databases/:databaseId/channel',
      {
        schema: {
          tags,
          summary: 'Unlink the email database',
          description:
            'SU-050. A signed-in Admin of this support database; never a key. New mail and replies by email stop, and the support addresses are deleted; every conversation stays. Answers to replies already sent still arrive. `support_replies_pending` while replies wait to leave, unless `acceptLosingReplies=true`: they then fail in their conversations.',
          params: databaseIdParam,
          querystring: acceptLosingRepliesQuery,
          response: { 200: channelSchema, ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request) => {
        const { principal, database } = await at(request, request.params.databaseId, 'admin', 'unlink the email database');
        await unlinkChannel(ctx, principal, database.id, request.query.acceptLosingReplies === 'true');
        return readChannel(ctx.db, principal, database.id);
      },
    );

    app.get(
      '/support-databases/:databaseId/addresses',
      {
        schema: {
          tags,
          summary: 'List the support addresses',
          description: 'SU-052, SU-053. Viewer or above. Each with the time of the last message it received, and how its last test went.',
          params: databaseIdParam,
          response: { 200: z.object({ addresses: z.array(addressSchema) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const { database } = await at(request, request.params.databaseId, 'viewer');
        return { addresses: await listAddresses(ctx.db, database.id) };
      },
    );

    app.post(
      '/support-databases/:databaseId/addresses',
      {
        schema: {
          tags,
          summary: 'Add a support address',
          description: 'SU-052. A signed-in Admin; never a key. On a receiving domain of the linked email database. `support_address_taken` when it is one already, here or in another support database; `support_limit_reached` at the most a support database holds, 10 unless the operator changed it.',
          params: databaseIdParam,
          body: z.strictObject({ address: z.string().max(320), name: addressName, tagIds: addressTags.default([]) }),
          response: { 201: addressSchema, ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await at(request, request.params.databaseId, 'admin', 'add a support address');
        return reply.code(201).send(await createAddress(ctx, principal, database.id, request.body));
      },
    );

    app.patch(
      '/support-databases/:databaseId/addresses/:addressId',
      {
        schema: {
          tags,
          summary: 'Change a support address',
          description: 'SU-052, SU-062. A signed-in Admin; never a key. Its name, its tags, or `forwarding: true` when its page is opened to set up forwarding, which lets automatic mail open conversations for 24 hours.',
          params: addressParam,
          body: z.strictObject({ name: addressName.optional(), tagIds: addressTags.optional(), forwarding: z.literal(true).optional() }).refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one change.'),
          response: { 200: addressSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const { principal, database } = await at(request, request.params.databaseId, 'admin', 'change a support address');
        return updateAddress(ctx, principal, database.id, request.params.addressId, request.body);
      },
    );

    app.delete(
      '/support-databases/:databaseId/addresses/:addressId',
      {
        schema: {
          tags,
          summary: 'Delete a support address',
          description: 'SU-052. A signed-in Admin; never a key. Mail to it is deleted unread from then on, and counted. Its conversations stay.',
          params: addressParam,
          response: { 204: z.null(), ...errorsFor(401, 403, 404, 503) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await at(request, request.params.databaseId, 'admin', 'delete a support address');
        await deleteAddress(ctx, principal, database.id, request.params.addressId);
        return reply.code(204).send(null);
      },
    );

    app.post(
      '/support-databases/:databaseId/addresses/:addressId/test',
      {
        schema: {
          tags,
          summary: 'Send a test message to a support address',
          description: 'SU-053. Creator or Admin, or a key. It leaves as a reply would, and opens no conversation: `test.receivedAt` says when it came back. `connection_not_ready` or `domain_not_verified` when nothing can leave.',
          params: addressParam,
          response: { 200: addressSchema, ...errorsFor(401, 403, 404, 409, 429, 503) },
        },
      },
      async (request) => {
        const { principal, database } = await at(request, request.params.databaseId, 'creator');
        return testAddress(ctx, principal, database, request.params.addressId);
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
