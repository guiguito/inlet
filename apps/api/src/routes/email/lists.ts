import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailSubscriptionStateEnum, type EmailDatabaseRow, type EmailListRow } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import { setSubscription, subscriptionRequestSchema } from '../../services/email/contacts.js';
import { CONTENT_BODY_LIMIT } from '../../services/email/content.js';
import { publishListMessage, readListMessage, saveListMessage, type ListMessage } from '../../services/email/list-confirmation.js';
import { createList, deleteList, findList, listChangeSchema, listCreateSchema, listUses, readList, readLists, updateList } from '../../services/email/lists.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { automaticMessagesHeld, contactRefSchema } from './contacts.js';
import { bodyAsSchema, checksSchema, contentBodySchema, contentSchemaOut, presentContent } from './content.js';

/** Lists and who is on them (Email PRD 6.3, 7.1). The confirmation message of a list (EM-464) and its welcome message (EM-465) are each a draft and what was published of it. */

const listSchema = z.object({
  id: z.string().describe('Prefixed lst_.'),
  key: z.string().describe('What a program and a condition of a message call it. Fixed.'),
  name: z.string().describe('In the database’s default language.'),
  description: z.string(),
  translations: z.record(z.string(), z.object({ name: z.string(), description: z.string() })),
  senderId: z.string().nullable().describe('Null: the default sender of the marketing stream.'),
  public: z.boolean(),
  doubleOptIn: z.boolean(),
  welcomeOn: z.boolean().describe('EM-465: whether whoever joins receives its welcome message.'),
  alsoSubscribeTo: z.array(z.string()),
  newsletterId: z.string().nullable().describe('EM-030: the newsletter it belongs to, which gives it its name, its description and its sender, and with which alone it is deleted.'),
  counts: z.object({ subscribed: z.int(), pending: z.int(), unsubscribed: z.int() }),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const messageSchema = z.object({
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
const welcomeSchema = messageSchema.extend({ on: z.boolean().describe('EM-465: whether it is sent. `PATCH …/lists/{id}` with `welcomeOn` switches it.') });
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
          description: 'EM-030, EM-036. Creator or Admin. Send only what changes. Nobody’s subscription changes: `alsoSubscribeTo`, `doubleOptIn` and `welcomeOn` apply to those who join from now on. A key switches the welcome message on only while key sending is on (`403 key_sending_disabled`), and `content_invalid` says why it could not be sent.',
          params: listIdParam,
          body: listChangeSchema.refine((patch) => Object.values(patch).some((value) => value !== undefined), 'Send at least one change.'),
          response: { 200: listSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return updateList(ctx, database, principal, request.params.listId, request.body);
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

    // The two messages of a list are read, written and published alike.
    const words = {
      confirmation: {
        name: 'confirmation message', schema: messageSchema, more: () => ({}),
        read: 'EM-464. Viewer or above. The draft in every language, with its checks. `ownWords` is false while the list sends Inlet’s own words, which exist in 18 languages and are where you start from.',
        save: 'EM-454, EM-464, EM-405. Creator or Admin. Every language: what is left out is removed. `content: null` goes back to Inlet’s words. Nobody receives it before it is published. Saved whatever problems it has, which `checks` lists: it must hold `{{confirm_url}}`. `stale_revision` when somebody saved since you read it.',
      },
      welcome: {
        name: 'welcome message', schema: welcomeSchema, more: (list: EmailListRow) => ({ on: list.welcomeOn }),
        read: 'EM-465. Viewer or above. Sent once to each contact who becomes subscribed, by joining the list or one that brings it, while it is `on`; never by an import, a batch or a bulk action, unless a person asks with the number. It is marketing: it waits for the morning, and carries its way out. The draft in every language, with its checks; `ownWords` is false while the list sends Inlet’s own words, which exist in 18 languages.',
        save: 'EM-454, EM-465, EM-405. Creator or Admin. Every language: what is left out is removed. `content: null` goes back to Inlet’s words. Nobody receives it before it is published. Saved whatever problems it has, which `checks` lists. `stale_revision` when somebody saved since you read it.',
      },
    } as const satisfies Record<ListMessage, { name: string; schema: typeof messageSchema; more: (list: EmailListRow) => object; read: string; save: string }>;

    for (const which of ['confirmation', 'welcome'] as const) {
      const { name, schema, more, read, save } = words[which];
      const path = `/email-databases/:databaseId/lists/:listId/${which}`;
      const present = async (database: EmailDatabaseRow, list: EmailListRow, as: 'blocks' | 'markdown') => {
        const found = await readListMessage(ctx, database, which, list);
        return { ...found, ...more(list), content: presentContent(found.content, as) } as z.input<typeof schema>;
      };

      app.get(
        path,
        { schema: { tags: ['Email lists'], summary: `Read the ${name} of a list`, description: read, params: listIdParam, querystring: bodyAsSchema, response: { 200: schema, ...errorsFor(401, 403, 404) } } },
        async (request) => {
          const principal = await requireManagementPrincipal(ctx, request);
          const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
          return present(database, await findList(ctx.db, database.id, request.params.listId), request.query.body);
        },
      );

      app.put(
        path,
        {
          bodyLimit: CONTENT_BODY_LIMIT,
          schema: {
            tags: ['Email lists'], summary: `Save the draft of the ${name}`, description: save, params: listIdParam, querystring: bodyAsSchema,
            body: z.object({ revision: z.int().min(0), content: contentBodySchema.nullable() }),
            response: { 200: schema, ...errorsFor(400, 401, 403, 404, 409, 413) },
          },
        },
        async (request) => {
          const principal = await requireManagementPrincipal(ctx, request);
          const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
          const { revision, content } = request.body;
          return present(database, await saveListMessage(ctx, database, which, request.params.listId, revision, content), request.query.body);
        },
      );

      app.post(
        `${path}/publish`,
        {
          schema: {
            tags: ['Email lists'], summary: `Publish the ${name}`,
            description: `EM-453, EM-150. Creator or Admin. From now on, whoever joins the list receives the draft, with the brand and the sender of the list as they are now${which === 'welcome' ? ', while the message is on' : ''}. A key needs key sending: \`403 key_sending_disabled\` otherwise, with the page where a person can do it. \`content_invalid\` lists what to correct.`,
            params: listIdParam, querystring: bodyAsSchema,
            body: z.object({ revision: z.int().min(0).describe('The revision you read: what you publish is what you saw.') }),
            response: { 200: schema, ...errorsFor(400, 401, 403, 404, 409) },
          },
        },
        async (request) => {
          const principal = await requireManagementPrincipal(ctx, request);
          const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
          return present(database, await publishListMessage(ctx, database, principal, which, request.params.listId, request.body.revision), request.query.body);
        },
      );
    }

    app.post(
      '/email-databases/:databaseId/lists/:listId/subscriptions',
      {
        schema: {
          tags: ['Email lists'],
          summary: 'Change one contact’s subscription',
          description:
            'EM-031 to EM-033. Creator or Admin. Names an existing contact by `contactId`, `address` or `userId`. `subscribed` on a list with double opt-in leaves it `pending` and sends the person a message to confirm (EM-033), unless `consent` says where they already did. `contact_unsubscribed` for a person who left: only they can come back, and `askAgain: true` asks them. `recipient_suppressed` for an address that receives nothing. An address is asked at most once an hour and three times a day: beyond, the answer is the same and nothing is sent (EM-035). Whoever becomes `subscribed` receives the welcome message, once, where it is on (EM-465).',
          params: listIdParam,
          body: contactRefSchema.and(subscriptionRequestSchema),
          response: {
            200: z.object({ contactId: z.string(), listId: z.string(), listKey: z.string(), state: z.enum(emailSubscriptionStateEnum.enumValues).nullable().describe('The state it is in now; null when the contact is not on the list.'), automaticMessagesHeld }),
            ...errorsFor(400, 401, 403, 404, 409, 429),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { contactId, address, userId, ...change } = request.body;
        const answer = await setSubscription(ctx, database, principal, request.params.listId, { contactId, address, userId }, change);
        return { contactId: answer.contactId, ...answer.subscription, automaticMessagesHeld: answer.automaticMessagesHeld };
      },
    );
  };
}
