import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { contactUserIdSchema } from '@inlet/shared/email';
import { sanitizeText } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { SupportBlockRow, SupportConversationRow } from '../../db/schema.js';
import { requireSupportDatabase } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { blockSender, listBlocks, markSpam, restoreConversation, unblock } from '../../services/support/triage.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** What the team does with conversations and the people in them (Customer Support 7.2, 7.3). A secret key or a session. */

const blockSchema = z.object({
  id: z.string().describe('Prefixed blk_.'),
  kind: z.enum(['device', 'user']),
  value: z.string().describe('The device participant’s ID, or the verified user ID.'),
  note: z.string().nullable(),
  createdByUserId: z.string().nullable(),
  createdByCredentialId: z.string().nullable(),
  createdAt: z.date(),
});
const note = z
  .string()
  .overwrite((value) => sanitizeText(value).trim())
  .max(500)
  .nullish()
  .describe('For the team: why.');
const blockBodySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('device'), value: z.string().min(1).max(64), note }),
  z.object({ kind: z.literal('user'), value: contactUserIdSchema, note }),
]);
const blockParams = databaseIdParam.extend({ blockId: z.string().min(1) });

const conversationParams = databaseIdParam.extend({ conversationId: z.string().min(1) });
const filteredSchema = z.object({
  id: z.string().describe('The conversation asked for, or the one it was merged into.'),
  state: z.enum(['new', 'open', 'waiting', 'solved']),
  filteredReason: z.string().nullable().describe('`held`, `spam` or `blocked`; null in the inbox.'),
  filteredAt: z.date().nullable().describe('It is deleted 30 days later.'),
});

export function supportConversationRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support conversations'];
    const presentBlock = (row: SupportBlockRow) => ({
      id: row.id,
      kind: row.kind,
      value: row.value,
      note: row.note,
      createdByUserId: row.actorUserId,
      createdByCredentialId: row.actorCredentialId,
      createdAt: row.createdAt,
    });
    const presentFiltered = ({ id, state, filteredReason, filteredAt }: SupportConversationRow) => ({ id, state, filteredReason, filteredAt });

    app.get(
      '/support-databases/:databaseId/blocks',
      {
        schema: {
          tags,
          summary: 'List the people who are blocked',
          description: 'SU-064. Viewer or above. The latest first.',
          params: databaseIdParam,
          response: { 200: z.array(blockSchema), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return (await listBlocks(ctx.db, database.id)).map(presentBlock);
      },
    );

    app.post(
      '/support-databases/:databaseId/blocks',
      {
        schema: {
          tags,
          summary: 'Block a person',
          description:
            'SU-064. Creator or Admin. A device participant or a verified user ID, who is refused with `support_blocked` when they write and still reads what they have. A device whose person signs in, or has signed in since, is blocked as that user ID. Blocking somebody again returns the block there is.',
          params: databaseIdParam,
          body: blockBodySchema,
          response: { 201: blockSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(presentBlock(await blockSender(ctx, database.id, principal, request.body)));
      },
    );

    app.delete(
      '/support-databases/:databaseId/blocks/:blockId',
      {
        schema: {
          tags,
          summary: 'Lift a block',
          description: 'SU-064. Creator or Admin.',
          params: blockParams,
          response: { 204: z.undefined().describe('Lifted.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await unblock(ctx, database.id, principal, request.params.blockId);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/spam',
      {
        schema: {
          tags,
          summary: 'Mark a conversation as spam',
          description: 'SU-063, SU-064. Creator or Admin. It leaves the inbox for Filtered, and is deleted 30 days later unless it is brought back. The person is not told.',
          params: conversationParams,
          response: { 200: filteredSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return presentFiltered(await markSpam(ctx, database.id, principal, request.params.conversationId));
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/restore',
      {
        schema: {
          tags,
          summary: 'Bring a conversation back from Filtered',
          description: 'SU-012, SU-063. Creator or Admin. It is `new` again. One that is not filtered stays as it is.',
          params: conversationParams,
          response: { 200: filteredSchema, ...errorsFor(401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return presentFiltered(await restoreConversation(ctx, database.id, principal, request.params.conversationId));
      },
    );
  };
}
