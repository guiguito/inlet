import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { sanitizeText } from '@inlet/shared';
import { SUPPORT_LIMITS, TAG_COLORS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import { apiError } from '../../lib/errors.js';
import { requireSupportDatabase } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { oneLine } from '../../services/support/client.js';
import { deleteSavedReply, deleteTag, listSavedReplies, listTags, readMember, saveSavedReply, saveTag, setMember, shownNameSchema, signatureSchema } from '../../services/support/library.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Tags, saved replies and the name a member is shown under (Customer Support 7.2, 7.3). A secret key or a session. */

const tagSchema = z.object({
  id: z.string().describe('Prefixed tag_.'),
  name: z.string(),
  color: z.enum(TAG_COLORS),
  conversations: z.int().describe('How many have it, those in Filtered too: exact up to 1,000, and at most a minute old above.'),
});
const tagName = z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.tagNameMax).describe('Unique in the database, whatever its case.');
const tagColor = z.enum(TAG_COLORS).optional();
const tagParams = databaseIdParam.extend({ tagId: z.string().min(1) });

const savedReplySchema = z.object({
  id: z.string().describe('Prefixed srp_.'),
  name: z.string(),
  shortcut: z.string(),
  tagIds: z.array(z.string()),
  texts: z.record(z.string(), z.string()).describe('By BCP 47 language.'),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const LANGUAGES_MAX = 20;
const savedReplyBodySchema = z.strictObject({
  name: z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.savedReplyNameMax),
  shortcut: z.string().max(SUPPORT_LIMITS.shortcutMax).regex(/^[^\s\p{C}]+$/u, 'One word, without spaces.').describe('One word, kept in lower case, that no other saved reply of the database has.'),
  tagIds: z.array(z.string().max(64)).max(20).default([]).describe('The tags to apply with it. A tag that is deleted is taken out.'),
  texts: z
    .record(z.string().max(35), z.string().overwrite(sanitizeText).max(SUPPORT_LIMITS.replyMax))
    .refine((texts) => Object.keys(texts).length <= LANGUAGES_MAX, `At most ${LANGUAGES_MAX} languages.`)
    .describe('Markdown, by BCP 47 language. It may hold `{{name}}`, `{{agent}}`, `{{number}}` and `{{appVersion}}`, each with a fallback between straight quotes, `{{name | "there"}}`, in which `\\"` and `\\\\` stand for a quote and a backslash. A value that is missing and has no fallback is a gap its author fills: a reply with one left is refused.'),
});
const savedReplyParams = databaseIdParam.extend({ savedReplyId: z.string().min(1) });
const something = (body: object) => Object.values(body).some((value) => value !== undefined);

const memberSchema = z.object({ shownName: z.string().describe('What people see on one’s replies.'), chosen: z.boolean().describe('False: it is the common one, "Support".'), signature: z.string().nullable().describe('Under one’s replies by email, unless the database has a common one.') });

export function supportLibraryRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support library'];
    const at = async (request: FastifyRequest, databaseId: string, role: 'viewer' | 'creator') => {
      const principal = await requireManagementPrincipal(ctx, request);
      return { principal, ...(await requireSupportDatabase(ctx.db, principal, databaseId, role)) };
    };

    app.get(
      '/support-databases/:databaseId/tags',
      {
        schema: {
          tags,
          summary: 'List the tags',
          description: 'SU-087. Viewer or above. By name.',
          params: databaseIdParam,
          response: { 200: z.object({ tags: z.array(tagSchema) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const { database } = await at(request, request.params.databaseId, 'viewer');
        return { tags: await listTags(ctx, database.id) };
      },
    );

    app.post(
      '/support-databases/:databaseId/tags',
      {
        schema: {
          tags,
          summary: 'Create a tag',
          description: 'SU-087. Creator or Admin. Tagging a conversation with a new name creates it too. `name_conflict` when there is one of that name, `support_limit_reached` at the most tags a database holds.',
          params: databaseIdParam,
          body: z.strictObject({ name: tagName, color: tagColor.describe('The next of the eight when left out.') }),
          response: { 201: tagSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { database } = await at(request, request.params.databaseId, 'creator');
        return reply.code(201).send(await saveTag(ctx, database.id, request.body));
      },
    );

    app.patch(
      '/support-databases/:databaseId/tags/:tagId',
      {
        schema: {
          tags,
          summary: 'Rename a tag or change its colour',
          description: 'SU-087. Creator or Admin. Everywhere at once. `name_conflict` when another tag has that name.',
          params: tagParams,
          body: z.strictObject({ name: tagName.optional(), color: tagColor }).refine(something, 'Send at least one change.'),
          response: { 200: tagSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { database } = await at(request, request.params.databaseId, 'creator');
        return saveTag(ctx, database.id, request.body, request.params.tagId);
      },
    );

    app.delete(
      '/support-databases/:databaseId/tags/:tagId',
      {
        schema: {
          tags,
          summary: 'Delete a tag',
          description: 'SU-087. Creator or Admin. It is taken from every conversation and every saved reply, and cannot be brought back. The list says beforehand how many conversations have it. If the request fails half-way, send it again.',
          params: tagParams,
          response: { 200: z.object({ conversations: z.int().describe('How many conversations lost it.') }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const { principal, database } = await at(request, request.params.databaseId, 'creator');
        return deleteTag(ctx, database.id, principal, request.params.tagId);
      },
    );

    app.get(
      '/support-databases/:databaseId/saved-replies',
      {
        schema: {
          tags,
          summary: 'List the saved replies',
          description: 'SU-086. Viewer or above. All of them, by name, with their texts as they were written.',
          params: databaseIdParam,
          response: { 200: z.object({ savedReplies: z.array(savedReplySchema) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const { database } = await at(request, request.params.databaseId, 'viewer');
        return { savedReplies: await listSavedReplies(ctx.db, database.id) };
      },
    );

    app.post(
      '/support-databases/:databaseId/saved-replies',
      {
        schema: {
          tags,
          summary: 'Create a saved reply',
          description: 'SU-086. Creator or Admin. `name_conflict` when another has the shortcut, `support_limit_reached` at the most a database holds.',
          params: databaseIdParam,
          body: savedReplyBodySchema,
          response: { 201: savedReplySchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { database } = await at(request, request.params.databaseId, 'creator');
        return reply.code(201).send(await saveSavedReply(ctx, database.id, request.body));
      },
    );

    app.patch(
      '/support-databases/:databaseId/saved-replies/:savedReplyId',
      {
        schema: {
          tags,
          summary: 'Change a saved reply',
          description: 'SU-086. Creator or Admin. Send only what changes. `tagIds` and `texts` replace those there are, so send every language.',
          params: savedReplyParams,
          // Without the default: tags that are not sent stay.
          body: savedReplyBodySchema.extend({ tagIds: savedReplyBodySchema.shape.tagIds.unwrap() }).partial().refine(something, 'Send at least one change.'),
          response: { 200: savedReplySchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { database } = await at(request, request.params.databaseId, 'creator');
        return saveSavedReply(ctx, database.id, request.body, request.params.savedReplyId);
      },
    );

    app.delete(
      '/support-databases/:databaseId/saved-replies/:savedReplyId',
      {
        schema: {
          tags,
          summary: 'Delete a saved reply',
          description: 'SU-086. Creator or Admin. Replies that were sent with it stay as they are.',
          params: savedReplyParams,
          response: { 204: z.undefined().describe('Deleted.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await at(request, request.params.databaseId, 'creator');
        await deleteSavedReply(ctx, database.id, principal, request.params.savedReplyId);
        return reply.code(204).send();
      },
    );

    /** Matrix 7.3: one's own, by who may reply. */
    const memberAt = async (request: FastifyRequest, databaseId: string) => {
      const { principal, database } = await at(request, databaseId, 'creator');
      if (principal.kind !== 'user') throw apiError('insufficient_scope', 'A shown name belongs to a signed-in member. The one on the replies of keys is `keyReplyName` of the database.');
      return { userId: principal.userId, databaseId: database.id };
    };

    app.get(
      '/support-databases/:databaseId/members/me',
      {
        schema: {
          tags,
          summary: 'Read the name one is shown under, and one’s signature',
          description: 'SU-083. Creator or Admin, signed in.',
          params: databaseIdParam,
          response: { 200: memberSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const { userId, databaseId } = await memberAt(request, request.params.databaseId);
        return readMember(ctx.db, databaseId, userId);
      },
    );

    app.patch(
      '/support-databases/:databaseId/members/me',
      {
        schema: {
          tags,
          summary: 'Choose the name one is shown under, or one’s signature',
          description: 'SU-083. Creator or Admin, signed in. In this database alone. Send only what changes. Replies already written keep the name and the signature they were sent with. The signature is for emails, and is not shown in the application; the common one of the database is used in its place.',
          params: databaseIdParam,
          body: z
            .strictObject({
              shownName: shownNameSchema.nullable().optional().describe('At most 60 characters, for people outside the team to read. Null for "Support".'),
              signature: signatureSchema.nullable().optional().describe('Markdown, at most 1,000 characters. Null for none.'),
            })
            .refine(something, 'Send a name or a signature.'),
          response: { 200: memberSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { userId, databaseId } = await memberAt(request, request.params.databaseId);
        await setMember(ctx, databaseId, userId, request.body);
        return readMember(ctx.db, databaseId, userId);
      },
    );
  };
}
