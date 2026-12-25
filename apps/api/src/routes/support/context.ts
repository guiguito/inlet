import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { requireSupportDatabase } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { linkCrashGroup, linksOf, unlinkCrashGroup } from '../../services/support/links.js';
import { findConversation } from '../../services/support/replies.js';
import { errorsFor } from '../schemas.js';
import { conversationParams, readInletAs } from './conversations.js';

/** What a conversation is tied to in the rest of Inlet (Customer Support 6.6, 7.2). The team's: no client route tells of it (SU-039). */

const linkSchema = z.discriminatedUnion('readable', [
  z.object({
    groupId: z.string().describe('Prefixed cgr_.'),
    linkedAt: z.date(),
    readable: z.literal(true),
    crashDatabaseId: z.string(),
    crashDatabaseName: z.string(),
    title: z.string(),
    state: z.enum(['open', 'resolved', 'ignored']),
    resolvedIn: z.string().nullable().describe('The release it was last resolved in, when one was given.'),
  }),
  z.object({
    groupId: z.string(),
    linkedAt: z.date(),
    readable: z.literal(false).describe('You cannot read its crash database, or it was deleted.'),
    deleted: z.boolean().describe('The group is gone, and the link stays until it is removed. Told to a reader of its crash database, and to everybody once that database is gone too.'),
  }),
]);
const linksSchema = z.object({ links: z.array(linkSchema).describe('In the order they were linked.') });

export function supportContextRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support conversations'];
    readInletAs(ctx, app);

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/links',
      {
        schema: {
          tags,
          summary: 'List the crash groups a conversation is linked to',
          description: 'SU-072, SU-101. Viewer or above. A group is described only to a reader of its crash database.',
          params: conversationParams,
          response: { 200: linksSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { links: await linksOf(ctx, principal, await findConversation(ctx.db, database.id, request.params.conversationId)) };
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/links',
      {
        schema: {
          tags,
          summary: 'Link a conversation to a crash group',
          description: 'SU-072. Creator or Admin, who can read the crash group: `crash_group_not_found` otherwise, whatever the reason. A group of the same project, and ten to a conversation. One that is linked already is answered with 200.',
          params: conversationParams,
          body: z.strictObject({ crashDatabaseId: z.string().min(1).max(64), groupId: z.string().min(1).max(64) }),
          response: { 200: linksSchema.describe('It was linked already.'), 201: linksSchema.describe('Linked.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const isNew = await linkCrashGroup(ctx, access, principal, request.params.conversationId, request.body);
        return reply.code(isNew ? 201 : 200).send({ links: await linksOf(ctx, principal, await findConversation(ctx.db, access.database.id, request.params.conversationId)) });
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId/links/:groupId',
      {
        schema: {
          tags,
          summary: 'Remove the link to a crash group',
          description: 'SU-072. Creator or Admin. Also of a group that was deleted, or that you cannot read.',
          params: conversationParams.extend({ groupId: z.string().min(1) }),
          response: { 204: z.undefined().describe('Removed.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await unlinkCrashGroup(ctx, access, principal, request.params.conversationId, request.params.groupId);
        return reply.code(204).send();
      },
    );
  };
}
