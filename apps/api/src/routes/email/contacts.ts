import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailConsentStateEnum, emailSourceEnum, emailSubscriptionStateEnum, emailSuppressionReasonEnum, emailTrackingChoiceEnum } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import {
  CONTACT_BATCH_MAX,
  contactPatchSchema,
  contactUpsertSchema,
  deleteContact,
  findContact,
  patchContact,
  upsertContact,
  upsertContacts,
  type WrittenContact,
} from '../../services/email/contacts.js';
import { contactFilterSchema, contactLinks, contactsOfUser, contactTimeline, readAttributeKeys, readContact, readTags, searchContacts } from '../../services/email/contacts-read.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorResponseSchema, errorsFor } from '../schemas.js';

/**
 * Contacts (Email PRD 6.2, 7.1). An address travels in a body only, so that it reaches no log of a
 * proxy: that is why the list and its search are a `POST`, and a path holds a contact's ID.
 */

const reason = z.enum(emailSuppressionReasonEnum.enumValues);
const source = z.enum(emailSourceEnum.enumValues);
const subscriptionState = z.enum(emailSubscriptionStateEnum.enumValues);

export const contactSchema = z.object({
  id: z.string().describe('Prefixed ctc_.'),
  address: z.string(),
  userId: z.string().nullable(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  company: z.string().nullable(),
  language: z.string().nullable(),
  timezone: z.string().nullable(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  tags: z.array(z.string()),
  trackingChoice: z.enum(emailTrackingChoiceEnum.enumValues).describe('Whether this person agreed to individual opens and clicks (EM-251).'),
  marketingPausedUntil: z.date().nullable().describe('Set by the person, in their preference centre.'),
  suppression: reason.nullable().describe('The strongest reason not to write to this address, or null (EM-053).'),
  source: source.describe('How the contact was created.'),
  lastMessageAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const contactDetailSchema = contactSchema.extend({
  subscriptions: z.array(
    z.object({ listId: z.string(), listKey: z.string(), listName: z.string(), public: z.boolean(), state: subscriptionState, since: z.date().describe('When it entered this state.'), source }),
  ),
  consent: z
    .array(
      z.object({
        id: z.int(),
        listId: z.string().nullable().describe('Null for the choice about individual tracking.'),
        viaListId: z.string().nullable().describe('The list whose "Also subscribe to" added this one (EM-036).'),
        state: z.enum(emailConsentStateEnum.enumValues).describe('`removed`: the team took the contact off the list. `granted` and `refused`: individual tracking.'),
        source,
        placement: z.string().nullable().describe('Where on a page, or where the person agreed in the words of the request.'),
        wordingVersion: z.string().nullable(),
        wording: z.string().nullable().describe('The words shown, when there were any.'),
        language: z.string().nullable(),
        pageAddress: z.string().nullable(),
        requestedAt: z.date().nullable().describe('For a confirmation, when it was asked for.'),
        reason: z.string().nullable().describe('Why the person left, when they said.'),
        messageId: z.string().nullable(),
        importId: z.string().nullable(),
        actorUserId: z.string().nullable(),
        actorCredentialId: z.string().nullable(),
        createdAt: z.date(),
      }),
    )
    .describe('The proof behind each state, newest first, the last 200 (EM-034).'),
  suppressions: z.array(z.object({ reason, note: z.string().nullable(), source, createdAt: z.date() })).describe('Every reason in force, the strongest first.'),
});

const subscriptionAnswer = z.object({ listId: z.string(), listKey: z.string(), state: subscriptionState.nullable().describe('Null when the contact is not on the list.') });
const outcome = z.enum(['created', 'updated', 'unchanged']);
/** EM-153. */
export const automaticMessagesHeld = z.int().describe('How many of the messages this call caused by itself, such as a welcome, wait for a person: with key sending off, a key causes them for so many people an hour and a day. `GET …/held` lists them.');
const writtenSchema = z.object({
  outcome,
  contact: contactDetailSchema,
  subscriptions: z.array(subscriptionAnswer).describe('Each list the request named, with the state it is in now. `pending`: a confirmation is awaited.'),
  automaticMessagesHeld,
});

export const contactRefSchema = z
  .object({ contactId: z.string().min(1).max(64).optional(), address: z.string().max(1_000).optional(), userId: z.string().min(1).max(128).optional() })
  .refine((who) => [who.contactId, who.address, who.userId].filter((value) => value !== undefined).length === 1, 'Name the contact by one of contactId, address and userId.');

const contactIdParam = databaseIdParam.extend({ contactId: z.string().min(1).max(64) });
const limit = z.coerce.number().int().min(1).max(200).default(50);
const cursor = z.string().max(2_000).optional().describe('The `nextCursor` of the previous page.');

/** 1,000 contacts, each with its 16 KiB of attributes at most. */
const BATCH_BODY_LIMIT = 24 * 1024 * 1024;

export function emailContactRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const written = async (databaseId: string, { outcome: what, contactId, subscriptions, automaticMessagesHeld: held }: WrittenContact & { automaticMessagesHeld: number }) => ({ outcome: what, contact: await readContact(ctx, databaseId, contactId), subscriptions, automaticMessagesHeld: held });

    app.post(
      '/email-databases/:databaseId/contacts',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Create or update a contact',
          description:
            'EM-012 to EM-015, EM-023, EM-031 to EM-033. Creator or Admin. Finds the contact by `address`, by `userId`, or by both when they agree, and creates it when there is none. A field left out stays as it is, and null clears it. Subscriptions change only when `subscriptions` names them. Joining a list with double opt-in leaves it `pending` and asks the person to confirm, unless `consent` says where they already did. When anything is refused nothing is written: `contact_unsubscribed` for a person who left, `recipient_suppressed`, `contact_conflict` when the address and the user ID belong to two contacts, `address_change_required` when the user ID’s contact has another address.',
          params: databaseIdParam,
          body: contactUpsertSchema,
          response: { 200: writtenSchema, 201: writtenSchema, ...errorsFor(400, 401, 403, 404, 409, 429) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const answer = await upsertContact(ctx, database, principal, request.body);
        return reply.code(answer.outcome === 'created' ? 201 : 200).send(await written(database.id, answer));
      },
    );

    app.post(
      '/email-databases/:databaseId/contacts/batch',
      {
        bodyLimit: BATCH_BODY_LIMIT,
        schema: {
          tags: ['Email contacts'],
          summary: 'Create or update up to 1,000 contacts',
          description:
            'EM-016, EM-024. Creator or Admin. Each item is the body of `POST /contacts`, and succeeds or fails alone, in order. It sends no message, so an item that joins a list with double opt-in must state `consent`; without it, or for a person who left, the contact is written and its `subscriptions` entry carries the error. `changeAddress` and `askAgain` are for one contact at a time.\n\n`sendConfirmations: true` asks each person who joins a list without a `consent` to confirm by message. That is a sending to many: `409 recipient_count_mismatch` gives the number of people, to repeat in `confirmRecipientCount`, and a key needs key sending (`403 key_sending_disabled`). `sendWelcome: true` sends those who become subscribed the welcome message of their lists, where it is on, under the same rule; the number is then of everybody who would receive one or the other.',
          params: databaseIdParam,
          body: z.object({
            contacts: z.array(z.record(z.string(), z.unknown())).min(1).max(CONTACT_BATCH_MAX).describe('Each as `POST /contacts` takes it.'),
            sendConfirmations: z.boolean().optional(),
            sendWelcome: z.boolean().optional(),
            confirmRecipientCount: z.int().min(0).optional(),
          }),
          response: {
            200: z.object({
              results: z.array(
                z.object({
                  index: z.int().describe('Its place in the request, from 0.'),
                  outcome: z.enum([...outcome.options, 'refused']),
                  contactId: z.string().optional(),
                  subscriptions: z.array(subscriptionAnswer.extend({ error: z.object({ code: z.string(), message: z.string() }).optional() })).optional(),
                  error: errorResponseSchema.shape.error.optional(),
                }),
              ),
              counts: z.object({ created: z.int(), updated: z.int(), unchanged: z.int(), refused: z.int() }),
              automaticMessagesHeld,
            }),
            ...errorsFor(400, 401, 403, 404, 409, 413, 429),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { contacts, ...confirmations } = request.body;
        return upsertContacts(ctx, database, principal, contacts, confirmations);
      },
    );

    app.post(
      '/email-databases/:databaseId/contacts/search',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'List and search contacts',
          description: 'EM-019. Viewer or above. Newest first, or by last message with those never written to at the end. `total` counts what the filters match. A `POST` that changes nothing: a search may hold an address, which must not reach a log in a query string.',
          params: databaseIdParam,
          body: contactFilterSchema.extend({ sort: z.enum(['created', 'lastMessage']).default('created'), limit, cursor }),
          response: { 200: z.object({ contacts: z.array(contactSchema), total: z.int(), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { sort, limit: size, cursor: from, ...filter } = request.body;
        return searchContacts(ctx, database, filter, { sort, limit: size, cursor: from });
      },
    );

    app.post(
      '/email-databases/:databaseId/contacts/find',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Find a contact by its address or user ID',
          description: 'Viewer or above. The whole contact, as `GET /contacts/{contactId}`, or `404 not_found`. In a body, so that neither reaches a log.',
          params: databaseIdParam,
          body: contactRefSchema,
          response: { 200: contactDetailSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readContact(ctx, database.id, await findContact(ctx, database, request.body));
      },
    );

    app.get(
      '/email-databases/:databaseId/contacts/:contactId',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Read a contact',
          description: 'EM-020. Viewer or above. Its fields, its subscriptions with the consent behind them, its tracking choice and its suppressions.',
          params: contactIdParam,
          response: { 200: contactDetailSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readContact(ctx, database.id, request.params.contactId);
      },
    );

    app.patch(
      '/email-databases/:databaseId/contacts/:contactId',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Change a contact',
          description:
            'EM-021, EM-023. Creator or Admin. As `POST /contacts`, for the contact named. `address` is its new address: what the person left follows them, lists with double opt-in return to `pending` until the new address confirms, and `contact_conflict` answers when another contact has it. `user_id_taken` names the contact that holds the user ID; `moveUserId: true` takes it.',
          params: contactIdParam,
          body: contactPatchSchema,
          response: { 200: writtenSchema, ...errorsFor(400, 401, 403, 404, 409, 429) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return written(database.id, await patchContact(ctx, database, principal, request.params.contactId, request.body));
      },
    );

    app.delete(
      '/email-databases/:databaseId/contacts/:contactId',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Delete a contact',
          description:
            'EM-021. Database or project Admin. Its subscriptions, consent records, tags and custom events go; its messages stay in the reports without its address or their content, and those that had not left are skipped. Its suppressions and the lists it left are remembered, so that creating or importing the address again cannot subscribe it. To forget the person entirely, erase the address.',
          params: contactIdParam,
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        await deleteContact(ctx, database, principal, request.params.contactId);
        return { deleted: true as const };
      },
    );

    app.get(
      '/email-databases/:databaseId/contacts/:contactId/timeline',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Read what happened with a contact',
          description:
            'EM-020. Viewer or above. Messages, what became of them, subscriptions, tracking choices and custom events, newest first. `details` depends on `kind`: a `message` has messageId, sendingKind, stream, subject, state and stateReason; an `event` messageId, type, bounceClass, machine, count, linkId and diagnostic; a `subscription` or a `tracking` listId, listName, state, source, placement, reason and messageId; a `custom_event` eventId, name and params.',
          params: contactIdParam,
          querystring: z.object({ cursor, limit }),
          response: {
            200: z.object({ timeline: z.array(z.object({ at: z.date(), kind: z.enum(['message', 'event', 'subscription', 'tracking', 'custom_event']), details: z.record(z.string(), z.unknown()) })), nextCursor: z.string().nullable() }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return contactTimeline(ctx, database.id, request.params.contactId, request.query);
      },
    );

    app.get(
      '/projects/:projectId/email-contacts',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Find a user ID among the contacts of a project',
          description: 'Email 8.1. The contact that carries this user ID in each email database of the project that you can open, for a link from an analytics profile, a crash report or a submission. The databases you cannot open are not mentioned, so the answer may be empty. It never holds an address.',
          params: z.object({ projectId: z.string() }),
          querystring: z.object({ userId: z.string().min(1).max(128) }),
          response: { 200: z.object({ contacts: z.array(z.object({ emailDatabaseId: z.string(), emailDatabaseName: z.string(), contactId: z.string() })) }), ...errorsFor(400, 401, 403) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        return { contacts: await contactsOfUser(ctx, principal, request.params.projectId, request.query.userId) };
      },
    );

    app.get(
      '/email-databases/:databaseId/contacts/:contactId/links',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Read what the project’s other databases hold for a contact',
          description:
            'EM-020. Viewer or above. The crash groups, submissions and analytics profiles that carry the contact’s user ID, in the databases you can open; the others are not mentioned. Empty without a user ID. The profiles are left out while the event store does not answer.',
          params: contactIdParam,
          response: {
            200: z.object({
              userId: z.string().nullable(),
              crashGroups: z.array(z.object({ crashDatabaseId: z.string(), crashDatabaseName: z.string(), groupId: z.string(), title: z.string(), reports: z.int(), lastReceivedAt: z.date() })),
              submissions: z.array(z.object({ feedbackDatabaseId: z.string(), feedbackDatabaseName: z.string(), submissionId: z.string(), receivedAt: z.date(), firstTextAnswer: z.string().nullable() })),
              truncated: z.object({ crashGroups: z.boolean(), submissions: z.boolean() }).describe('There are more than the 100 newest listed.'),
              profiles: z.array(z.object({ analyticsDatabaseId: z.string(), analyticsDatabaseName: z.string(), lastSeen: z.string() })),
            }),
            ...errorsFor(401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return contactLinks(ctx, principal, database, request.params.contactId);
      },
    );

    app.get(
      '/email-databases/:databaseId/attributes',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'List the attributes contacts carry',
          description: 'EM-015. Viewer or above. Every key seen, 500 at most, with the types observed: `string`, `number`, `boolean`, `instant`.',
          params: databaseIdParam,
          response: { 200: z.object({ attributes: z.array(z.object({ key: z.string(), types: z.array(z.string()), firstSeenAt: z.date() })) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { attributes: await readAttributeKeys(ctx.db, database.id) };
      },
    );

    app.get(
      '/email-databases/:databaseId/tags',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'List the tags contacts carry',
          description: 'Viewer or above. By name, with how many contacts carry each. A tag that nobody carries any more is not listed.',
          params: databaseIdParam,
          querystring: z.object({ cursor: z.string().max(200).regex(/^[^\u0000]*$/).optional().describe('The `nextCursor` of the previous page.'), limit }),
          response: { 200: z.object({ tags: z.array(z.object({ tag: z.string(), contacts: z.int() })), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readTags(ctx.db, database.id, { after: request.query.cursor, limit: request.query.limit });
      },
    );
  };
}
