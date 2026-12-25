import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { contactUserIdSchema } from '@inlet/shared/email';
import { sanitizeText } from '@inlet/shared';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { SupportBlockRow, SupportConversationRow } from '../../db/schema.js';
import { readUpload } from '../../lib/multipart.js';
import { apiError } from '../../lib/errors.js';
import { requireSupportDatabase } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { oneLine } from '../../services/support/client.js';
import { BULK_MAX, changeConversation, changeMany } from '../../services/support/changes.js';
import { mergeConversation } from '../../services/support/merge.js';
import { findConversation, saveDraft, sendReply, teamOwner, undoReply, writeNote } from '../../services/support/replies.js';
import { blockSender, deleteConversation, listBlocks, markSpam, restoreConversation, unblock } from '../../services/support/triage.js';
import { uploadForTeam } from '../../services/support/uploads.js';
import { databaseIdParam, errorResponseSchema, errorsFor } from '../schemas.js';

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

const attachmentSchema = z.object({ id: z.string().describe('Prefixed sat_.'), name: z.string(), width: z.int(), height: z.int() });
/** An entry as the team sees it. Never for a client. */
export const entryViewSchema = z.object({
  id: z.string().describe('Prefixed ent_.'),
  position: z.int().describe('Its place in the timeline: send the last one you saw as `lastSeen`.'),
  kind: z.enum(['message', 'reply', 'note', 'activity']),
  createdAt: z.date(),
  author: z.object({ kind: z.enum(['person', 'user', 'key', 'inlet']), id: z.string().nullable(), name: z.string().nullable() }),
  shownName: z.string().nullable().describe('Of a reply: the name the person sees.'),
  preparedByCredentialId: z.string().nullable().describe('The key that proposed what a member sent.'),
  text: z.string().nullable(),
  markdown: z.string().nullable(),
  status: z.enum(['leaving', 'sent', 'read']).nullable().describe('Of a reply. `leaving`: its author can still take it back.'),
  leavesAt: z.date().nullable(),
  releasedAt: z.date().nullable(),
  activity: z.object({ kind: z.string(), details: z.record(z.string(), z.unknown()) }).nullable(),
  mentions: z.array(z.string()),
  attachments: z.array(attachmentSchema),
});
const conversationChangedSchema = z
  .object({
    error: z.object({
      code: z.literal('conversation_changed'),
      message: z.string(),
      details: z.object({ conversationId: z.string().describe('The one asked for, or the one it was merged into.'), entries: z.array(entryViewSchema).describe('What was written after `lastSeen`, by anybody, their own entries included: the latest 50. All of the latest when it was merged since.') }),
    }),
  })
  .describe('SU-082: something was written since, or the conversation was merged.');

const markdown = z.string().overwrite(sanitizeText).max(SUPPORT_LIMITS.replyMax).describe('Paragraphs, bold, italic, lists, quotes, links and code (SU-081).');
const attachmentIds = z.array(z.string().max(64)).max(SUPPORT_LIMITS.imagesPerReply).default([]).describe('Images uploaded within the hour by the same member or key, 10 MB in all.');
const replyBodySchema = z.object({
  markdown,
  attachmentIds,
  then: z.enum(['wait', 'solve', 'open']).default('wait').describe('What the conversation becomes: `waiting`, `solved` or `open`.'),
  lastSeen: z.int().min(0).describe('The `position` of the last entry its author saw.'),
  assign: z.boolean().default(true).describe('Assign the conversation to its author when it has no assignee.'),
});
const noteBodySchema = z.object({ markdown, attachmentIds, mentions: z.array(z.string().max(64)).max(50).default([]).describe('User IDs. Those who cannot read the database are left out.') });
const replyParams = conversationParams.extend({ entryId: z.string().min(1) });
const draftBodySchema = z.object({ kind: z.enum(['reply', 'note']), markdown: markdown.describe('An empty text removes the draft.') });

const tagNames = z.array(z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.tagNameMax)).max(20).optional();
/** Matrix 7.3: what a selection takes too (SU-088). */
const bulkChange = {
  state: z.enum(['open', 'waiting', 'solved']).optional().describe('SU-012. Solving ends the wait and the snooze.'),
  assigneeId: z.string().max(64).nullable().optional().describe('SU-014: the user ID of a Creator or Admin of the database; null for nobody. A new conversation becomes `open`.'),
  tags: z.strictObject({ add: tagNames, remove: tagNames }).optional().describe('SU-087: by name, whatever its case. One that does not exist is created. A name in both is added.'),
  snooze: z
    .union([z.strictObject({ until: z.iso.datetime({ offset: true }) }), z.strictObject({ untilReply: z.literal(true) })])
    .nullable()
    .optional()
    .describe('SU-015: until a time to come, or until the person writes, which ends either. Null ends it. Refused for a solved conversation.'),
};
const something = (patch: object) => Object.values(patch).some((value) => value !== undefined);
const patchBodySchema = z
  .strictObject({
    ...bulkChange,
    priority: z.enum(['normal', 'urgent']).optional(),
    subject: z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.subjectMax).optional().describe('The person sees it.'),
  })
  .refine(something, 'Send at least one change.');
const bulkBodySchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(BULK_MAX),
  change: z.strictObject({ ...bulkChange, spam: z.literal(true).optional().describe('SU-063: to Filtered.') }).refine(something, 'Send at least one change.'),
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

    app.patch(
      '/support-databases/:databaseId/conversations/:conversationId',
      {
        schema: {
          tags,
          summary: 'Change a conversation',
          description: 'SU-010 to SU-016. Creator or Admin. State, assignee, priority, subject, tags and snooze, each with its activity when it changes. All of them, or none.',
          params: conversationParams,
          body: patchBodySchema,
          response: { 204: z.undefined().describe('It is as asked.'), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await changeConversation(ctx, access, principal, request.params.conversationId, request.body);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/bulk',
      {
        schema: {
          tags,
          summary: 'Change up to 200 conversations',
          description: 'SU-088. Creator or Admin. Each is changed by itself: those that could not be are in `refused`, and the others are changed all the same. There is no bulk reply.',
          params: databaseIdParam,
          body: bulkBodySchema,
          response: {
            200: z.object({ changed: z.int().describe('How many are as asked, those that were already included.'), refused: z.array(z.object({ id: z.string(), code: z.string().describe('The error code that changing this one alone would answer.') })) }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return changeMany(ctx, access, principal, request.body.ids, request.body.change);
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/merge',
      {
        schema: {
          tags,
          summary: 'Merge a conversation into another',
          description:
            'SU-017. Creator or Admin, signed in. It cannot be undone. Both must be of the same person, by the same verified user ID or the same device, else `merge_refused`. The entries of the first take their place by time in `into`, which keeps its assignee and subject, and the ID of the first leads to it from then on.',
          params: conversationParams,
          body: z.object({ into: z.string().min(1).max(64).describe('The conversation that stays.') }),
          response: { 204: z.undefined().describe('Merged.'), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await mergeConversation(ctx, access, principal, request.params.conversationId, request.body.into);
        return reply.code(204).send();
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId',
      {
        schema: {
          tags,
          summary: 'Permanently delete a conversation',
          description: 'SU-018. Admin, with `confirm` set to its number (`400 confirmation_mismatch` otherwise). Its entries and files go with it, and the person can no longer read it.',
          params: conversationParams,
          body: z.object({ confirm: z.string().max(20).describe('The number of the conversation.') }),
          response: { 204: z.undefined().describe('Deleted.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        await deleteConversation(ctx, access, principal, request.params.conversationId, request.body.confirm);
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

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/replies',
      {
        schema: {
          tags,
          summary: 'Reply to the person',
          description:
            'SU-082. Creator or Admin. It leaves ten seconds later, and its author can take it back until then. Refused with `conversation_changed`, and the entries since, when anything but an activity was written after `lastSeen`, by the sender too, so that a reply sent twice leaves once; with `recipient_unreachable` when nobody would receive it; and in a filtered conversation until it is brought back. An API key is refused with `key_replies_disabled` (SU-151).',
          params: conversationParams,
          body: replyBodySchema,
          response: { 201: entryViewSchema, ...errorsFor(400, 401, 403, 404), 409: z.union([errorResponseSchema, conversationChangedSchema]) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await sendReply(ctx, access, principal, request.params.conversationId, request.body));
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/replies/:entryId/undo',
      {
        schema: {
          tags,
          summary: 'Take a reply back',
          description: 'SU-082. Its author, until it leaves; `reply_already_sent` afterwards. The conversation is as it was, but for what changed since. The text is their draft again, and the images can be sent again within the hour.',
          params: replyParams,
          response: { 200: z.object({ markdown: z.string(), attachments: z.array(attachmentSchema) }), ...errorsFor(401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return undoReply(ctx, access, principal, request.params.conversationId, request.params.entryId);
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/notes',
      {
        schema: {
          tags,
          summary: 'Write a note for the team',
          description: 'SU-085. Creator or Admin. The person never sees it, and it changes no state.',
          params: conversationParams,
          body: noteBodySchema,
          response: { 201: entryViewSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await writeNote(ctx, access, principal, request.params.conversationId, request.body));
      },
    );

    /** Matrix 7.3: a draft is a member's own, and a key has none. */
    const draftOf = async (request: FastifyRequest, { databaseId, conversationId }: z.output<typeof conversationParams>) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireSupportDatabase(ctx.db, principal, databaseId, 'creator');
      if (principal.kind !== 'user') throw apiError('insufficient_scope', 'A draft belongs to a signed-in member. An API key has none.');
      return [principal.userId, await findConversation(ctx.db, database.id, conversationId)] as const;
    };

    app.put(
      '/support-databases/:databaseId/conversations/:conversationId/draft',
      {
        schema: {
          tags,
          summary: 'Keep one’s unsent text',
          description: 'SU-085. Creator or Admin, signed in. One for each member and conversation, seen by nobody else. Sending it removes it.',
          params: conversationParams,
          body: draftBodySchema,
          response: { 204: z.undefined().describe('Kept.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        await saveDraft(ctx, ...(await draftOf(request, request.params)), request.body);
        return reply.code(204).send();
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId/draft',
      {
        schema: {
          tags,
          summary: 'Discard one’s unsent text',
          description: 'SU-085. Creator or Admin, signed in.',
          params: conversationParams,
          response: { 204: z.undefined().describe('Discarded.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        await saveDraft(ctx, ...(await draftOf(request, request.params)), null);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/uploads',
      {
        schema: {
          tags,
          summary: 'Upload an image for a reply or a note',
          description: 'SU-081. Creator or Admin. Multipart, with the image in a part named `file`: PNG, JPEG or WebP, at most 10 MB. It is encoded again without its metadata. Name it in `attachmentIds` within the hour.',
          params: databaseIdParam,
          consumes: ['multipart/form-data'],
          response: { 201: attachmentSchema, ...errorsFor(400, 401, 403, 404, 413, 415, 500) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { file, filename, mediaType } = await readUpload(request);
        if (!file) throw apiError('validation_failed', 'Send the image in a part named file.', [{ path: 'file', code: 'required', message: 'file is required.' }]);
        return reply.code(201).send(await uploadForTeam(ctx, access, teamOwner(principal), file, filename, mediaType));
      },
    );
  };
}
