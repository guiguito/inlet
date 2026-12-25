import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { requireSupportDatabase } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { conversationsPart, crashesPart, submissionsPart } from '../../services/support/context.js';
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

const KINDS = ['user', 'installation', 'session', 'address', 'device'] as const;
const foundBySchema = z.object({
  kind: z.enum(KINDS),
  proof: z.enum(['verified', 'vouched', 'claimed']).describe('How sure it is that the ID is theirs. An installation and a session are always claimed: they are what the application said.'),
});
const claimed = z
  .array(z.enum(KINDS))
  .describe('SU-103: the warning at the head of the part names these. What found something here, on this page or not, and that this person only claims. An installation or a session is named only when something you can read carries it with somebody else’s identity. Each item says apart how it was found.');
const partSchema = z.discriminatedUnion('part', [
  z.object({
    part: z.literal('conversations'),
    claimed,
    items: z
      .array(z.object({ id: z.string(), number: z.int(), subject: z.string(), state: z.enum(['new', 'open', 'waiting', 'solved']), lastEntryAt: z.date(), foundBy: z.array(foundBySchema).describe('An address is as sure as the less sure of the two conversations makes it.') }))
      .describe('SU-100: the latest 20 others of this support database, by verified user ID, device or address.'),
  }),
  z.object({
    part: z.literal('crashes'),
    claimed,
    items: z
      .array(
        z.object({
          crashDatabaseId: z.string(),
          crashDatabaseName: z.string(),
          groupId: z.string(),
          title: z.string(),
          state: z.enum(['open', 'resolved', 'ignored']),
          resolvedIn: z.string().nullable().describe('The release it was last resolved in, when one was given.'),
          reports: z.int().describe('Those that carry one of the IDs.'),
          lastReceivedAt: z.date(),
          by: z.array(foundBySchema),
          linked: z.boolean().describe('SU-072: the conversation is linked to it.'),
        }),
      )
      .describe('SU-101: the groups met in a session of the conversation, then the latest. 20 at most.'),
  }),
  z.object({
    part: z.literal('submissions'),
    claimed,
    items: z
      .array(z.object({ feedbackDatabaseId: z.string(), feedbackDatabaseName: z.string(), submissionId: z.string(), receivedAt: z.date(), firstTextAnswer: z.string().nullable(), by: z.array(foundBySchema) }))
      .describe('SU-101: the latest 20.'),
  }),
]);
const PARTS = { conversations: conversationsPart, crashes: crashesPart, submissions: submissionsPart };

export function supportContextRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support conversations'];
    readInletAs(ctx, app);

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/context/:part',
      {
        schema: {
          tags,
          summary: 'Read one part of what Inlet knows of the person of a conversation',
          description: 'SU-100, SU-101, SU-103. Viewer or above. Each part is asked for apart. It is found by the IDs of the requester alone, in the databases of the project that you can read: nothing says that there are others.',
          params: conversationParams.extend({ part: z.enum(['conversations', 'crashes', 'submissions']) }),
          response: { 200: partSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { databaseId, conversationId, part } = request.params;
        const { database } = await requireSupportDatabase(ctx.db, principal, databaseId, 'viewer');
        return PARTS[part](ctx, principal, database, conversationId);
      },
    );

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
