import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailSubscriptionStateEnum, type EmailDatabaseRow, type EmailListRow } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import { setSubscription, subscriptionRequestSchema } from '../../services/email/contacts.js';
import { CONTENT_BODY_LIMIT } from '../../services/email/content.js';
import { publishConfirmation, readConfirmation, saveConfirmation } from '../../services/email/list-confirmation.js';
import { createList, deleteList, findList, listCreateSchema, listPatchSchema, listUses, readList, readLists, updateList } from '../../services/email/lists.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { contactRefSchema } from './contacts.js';
import { bodyAsSchema, checksSchema, contentBodySchema, contentSchemaOut, presentContent } from './content.js';

/** Lists and who is on them (Email PRD 6.3, 7.1). The confirmation message of a list (EM-464) is a draft and what was published of it. */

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
  newsletterId: z.string().nullable().describe('EM-030: the newsletter it belongs to, which gives it its name, its description and its sender, and with which alone it is deleted.'),
  counts: z.object({ subscribed: z.int(), pending: z.int(), unsubscribed: z.int() }),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const confirmationSchema = z.object({
  listId: z.string(),
  ownWords: z.boolean().describe('False: Inlet’s own words.'),
  content: contentSchemaOut,
  revision: z.int().describe('EM-405: send it back with a save or a publication.'),
  checks: checksSchema,
  sendable: z.boolean().describe('False when a check fails: the draft is kept, and cannot be published.'),
  publishedAt: z.date().nullable().describe('Null: never published, so people receive Inlet’s words.'),
  hasUnpublishedChanges: z.boolean(),
  updateAvailable: z.boolean().describe('EM-453: the brand, the sender or the layout changed since. Publish again to take them.'),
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
          description: 'EM-037. Creator or Admin, with `confirm` set to its exact name (`400 confirmation_mismatch` otherwise). Every subscription to it goes. `409 list_in_use` while a sending depends on it, and for the list of a newsletter, which goes with it.',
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

    const confirmation = '/email-databases/:databaseId/lists/:listId/confirmation';
    const present = async (database: EmailDatabaseRow, list: EmailListRow, as: 'blocks' | 'markdown') => {
      const found = await readConfirmation(ctx, database, list);
      return { ...found, content: presentContent(found.content, as) };
    };

    app.get(
      confirmation,
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Read the confirmation message of a list',
          description: 'EM-464. Viewer or above. The draft in every language, with its checks. `ownWords` is false while the list sends Inlet’s own words, which exist in 18 languages and are where you start from.',
          params: listIdParam,
          querystring: bodyAsSchema,
          response: { 200: confirmationSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return present(database, await findList(ctx.db, database.id, request.params.listId), request.query.body);
      },
    );

    app.put(
      confirmation,
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags: ['Email lists'],
          summary: 'Save the draft of the confirmation message',
          description: 'EM-454, EM-464, EM-405. Creator or Admin. Every language: what is left out is removed. `content: null` goes back to Inlet’s words. Nobody receives it before it is published. Saved whatever problems it has, which `checks` lists: it must hold `{{confirm_url}}`. `stale_revision` when somebody saved since you read it.',
          params: listIdParam,
          querystring: bodyAsSchema,
          body: z.object({ revision: z.int().min(0), content: contentBodySchema.nullable() }),
          response: { 200: confirmationSchema, ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { revision, content } = request.body;
        return present(database, await saveConfirmation(ctx, database, request.params.listId, revision, content), request.query.body);
      },
    );

    app.post(
      `${confirmation}/publish`,
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Publish the confirmation message',
          description: 'EM-453, EM-150. Creator or Admin. From now on, whoever joins the list receives the draft, with the brand and the sender of the list as they are now. A key needs key sending: `403 key_sending_disabled` otherwise, with the page where a person can do it. `content_invalid` lists what to correct.',
          params: listIdParam,
          querystring: bodyAsSchema,
          body: z.object({ revision: z.int().min(0).describe('The revision you read: what you publish is what you saw.') }),
          response: { 200: confirmationSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return present(database, await publishConfirmation(ctx, database, principal, request.params.listId, request.body.revision), request.query.body);
      },
    );

    app.post(
      '/email-databases/:databaseId/lists/:listId/subscriptions',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Change one contact’s subscription',
          description:
            'EM-031 to EM-033. Creator or Admin. Names an existing contact by `contactId`, `address` or `userId`. `subscribed` on a list with double opt-in leaves it `pending` and sends the person a message to confirm (EM-033), unless `consent` says where they already did. `contact_unsubscribed` for a person who left: only they can come back, and `askAgain: true` asks them. `recipient_suppressed` for an address that receives nothing. An address is asked at most once an hour and three times a day: beyond, the answer is the same and nothing is sent (EM-035).',
          params: listIdParam,
          body: contactRefSchema.and(subscriptionRequestSchema),
          response: {
            200: z.object({ contactId: z.string(), listId: z.string(), listKey: z.string(), state: z.enum(emailSubscriptionStateEnum.enumValues).nullable().describe('The state it is in now; null when the contact is not on the list.') }),
            ...errorsFor(400, 401, 403, 404, 409, 429),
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
