import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailSubscriptionStateEnum } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import { setSubscription, subscriptionRequestSchema } from '../../services/email/contacts.js';
import { createList, deleteList, listCreateSchema, listPatchSchema, listUses, readList, readLists, updateList } from '../../services/email/lists.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { contactRefSchema } from './contacts.js';

/** Lists and who is on them (Email PRD 6.3, 7.1). The confirmation message of a list has routes of its own (EM-464). */

const listSchema = z.object({
  id: z.string().describe('Prefixed lst_.'),
  key: z.string().describe('What a program and a condition of a message call it. Fixed.'),
  name: z.string().describe('In the database’s default language.'),
  description: z.string(),
  translations: z.record(z.string(), z.object({ name: z.string(), description: z.string() })),
  senderId: z.string().nullable().describe('Null: the default sender of the marketing stream.'),
  public: z.boolean(),
  doubleOptIn: z.boolean(),
  alsoSubscribeTo: z.array(z.string()),
  counts: z.object({ subscribed: z.int(), pending: z.int(), unsubscribed: z.int() }),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const listIdParam = databaseIdParam.extend({ listId: z.string().min(1).max(64) });

export function emailListRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/email-databases/:databaseId/lists',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'List the lists',
          description: 'EM-030. Viewer or above. All of them, oldest first, with how many contacts are in each state.',
          params: databaseIdParam,
          response: { 200: z.object({ lists: z.array(listSchema) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { lists: await readLists(ctx.db, database.id) };
      },
    );

    app.post(
      '/email-databases/:databaseId/lists',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Create a list',
          description: 'EM-030. Creator or Admin. Private and with double opt-in unless you say otherwise. `name_conflict` when the key is taken, `email_limit_reached` at the most lists a database holds.',
          params: databaseIdParam,
          body: listCreateSchema,
          response: { 201: listSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await createList(ctx, database, request.body));
      },
    );

    app.get(
      '/email-databases/:databaseId/lists/:listId',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Read a list',
          description: 'Viewer or above. With `usedBy`, how many sendings depend on it: above 0, it cannot be deleted (EM-037).',
          params: listIdParam,
          response: { 200: listSchema.extend({ usedBy: z.int() }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const list = await readList(ctx.db, database.id, request.params.listId);
        return { ...list, usedBy: await listUses(ctx.db, database.id, list.id) };
      },
    );

    app.patch(
      '/email-databases/:databaseId/lists/:listId',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Change a list',
          description: 'EM-030, EM-036. Creator or Admin. Send only what changes. Nobody’s subscription changes: `alsoSubscribeTo` and `doubleOptIn` apply to those who join from now on.',
          params: listIdParam,
          body: listPatchSchema.refine((patch) => Object.values(patch).some((value) => value !== undefined), 'Send at least one change.'),
          response: { 200: listSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return updateList(ctx, database, request.params.listId, request.body);
      },
    );

    app.delete(
      '/email-databases/:databaseId/lists/:listId',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Delete a list',
          description: 'EM-037. Creator or Admin, with `confirm` set to its exact name (`400 confirmation_mismatch` otherwise). Every subscription to it goes. `409 list_in_use` while a sending depends on it.',
          params: listIdParam,
          querystring: z.object({ confirm: z.string().max(400).describe('The exact name of the list.') }),
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await deleteList(ctx, database, principal, request.params.listId, request.query.confirm);
        return { deleted: true as const };
      },
    );

    app.post(
      '/email-databases/:databaseId/lists/:listId/subscriptions',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Change one contact’s subscription',
          description:
            'EM-031 to EM-033. Creator or Admin. Names an existing contact by `contactId`, `address` or `userId`. `subscribed` on a list with double opt-in leaves it `pending` and asks the person to confirm, unless `consent` says where they already did. `contact_unsubscribed` for a person who left: only they can come back, and `askAgain: true` asks them. `recipient_suppressed` for an address that receives nothing.',
          params: listIdParam,
          body: contactRefSchema.and(subscriptionRequestSchema),
          response: {
            200: z.object({ contactId: z.string(), listId: z.string(), listKey: z.string(), state: z.enum(emailSubscriptionStateEnum.enumValues).nullable().describe('The state it is in now; null when the contact is not on the list.') }),
            ...errorsFor(400, 401, 403, 404, 409),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { contactId, address, userId, ...change } = request.body;
        const answer = await setSubscription(ctx, database, principal, request.params.listId, { contactId, address, userId }, change);
        return { contactId: answer.contactId, ...answer.subscription };
      },
    );
  };
}
