import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import { createAddressCeiling } from '../../lib/address-ceiling.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { readUpload } from '../../lib/multipart.js';
import { credentialFor, isKnownCredential } from '../../services/config-delivery.js';
import { bearerToken } from '../../services/principal.js';
import { spend, tooMany, trackSupportCeiling, type ClientLimitKind } from '../../services/support/client-limits.js';
import { listOwn, markRead, messageBodySchema, openConversation, openingBodySchema, rateOwn, readOwn, sendMessage } from '../../services/support/client.js';
import { listKey } from '../../services/support/live.js';
import { authorKey, proofOf } from '../../services/support/proof.js';
import { commentOf } from '../../services/support/ratings.js';
import { attachmentNotFound } from '../../services/support/timeline.js';
import { admitUpload, attachmentFor, discardUpload, uploadForPerson } from '../../services/support/uploads.js';
import { readUserToken } from '../../services/user-tokens.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { sendAttachment } from './download.js';

/**
 * The client routes of a support database (Customer Support SU-030 to SU-042, 7.1): what an
 * application calls with its public key and the proof of a person. Open to other origins, each for its
 * own method (`CROSS_ORIGIN_BY_METHOD` in app.ts).
 */

const attachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().nullable().describe('What its bytes are, whatever its name says. Null: not known.'),
  bytes: z.int(),
  width: z.int().nullable().describe('Null, as the height, for a file that is not an image: offer it as a download.'),
  height: z.int().nullable(),
});
const entrySchema = z.object({
  id: z.string(),
  position: z.int().describe('Its place among what the person sees, from 1.'),
  kind: z.enum(['message', 'reply']),
  at: z.iso.datetime(),
  text: z.string(),
  markdown: z.string().nullable().describe('Of a reply: what `text` says, with its marks.'),
  author: z.string().nullable().describe('Of a reply: the name its author shows to people.'),
  messageId: z.string().nullable().describe('Of a message: the ID the client gave it.'),
  attachments: z.array(attachmentSchema),
});
const conversationSchema = z.object({
  id: z.string(),
  number: z.int(),
  subject: z.string(),
  state: z.enum(['open', 'answered', 'solved']),
  writable: z.boolean().describe('False once it has been solved for more than 30 days, when a message sent to it opens another, and for a person who is blocked.'),
  createdAt: z.iso.datetime(),
  unread: z.int(),
  continues: z.string().nullable().describe('The ID of the conversation this one follows.'),
  lastEntry: entrySchema.nullable(),
  rating: z
    .object({
      solution: z.iso.datetime().describe('When it was solved. Send it back with the answer.'),
      canRate: z.boolean().describe('Whether an answer is taken now: a first one, or for seven days another in its place.'),
      answer: z.enum(['yes', 'no']).nullable(),
      comment: z.string().nullable(),
    })
    .nullable()
    .describe('SU-125: “Did this solve your problem?”, about the last solution by the team. Null when there is nothing to ask.'),
});
const pollsSchema = z.object({ shownSeconds: z.int(), foregroundSeconds: z.int() }).describe('SU-040: how often to ask, while a conversation is shown and while the application is in the foreground with one not solved.');
const notModifiedSchema = z.object({ notModified: z.literal(true), polls: pollsSchema }).describe('Nothing has changed since `cursor`.');
const listSchema = z.object({ cursor: z.string(), polls: pollsSchema, canWrite: z.boolean().describe('False for a person who is blocked: whatever they send is `support_blocked`.'), unread: z.int(), conversations: z.array(conversationSchema).describe('The latest 200, the last written to first.') });
const readSchema = z.object({
  cursor: z.string(),
  restart: z.boolean().describe('True when `entries` begin at the first one and replace all that the client holds: no cursor was given, or a merge changed the positions.'),
  polls: pollsSchema,
  conversation: conversationSchema.describe('The one asked for, or the one it was merged into: go on with its ID.'),
  entries: z.array(entrySchema).describe('Those after the cursor, at most 500.'),
  more: z.boolean().describe('Ask again at once with the new cursor.'),
});

const cursorQuery = z.object({ cursor: z.string().max(100).optional().describe('The `cursor` of the last answer.') });
const attachmentParams = databaseIdParam.extend({ attachmentId: z.string().min(1) });
const conversationParams = databaseIdParam.extend({ conversationId: z.string().min(1) });

const PROOF = 'Send the project’s publishable or secret key as the bearer token, and who is asking: the participant secret as `Inlet-Participant`, or a user token as `Inlet-User-Token`. Both together hand the device’s conversations to the user and end the secret (SU-033).';

export function supportClientRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support client'];
    const security = [{ projectKey: [] }];
    // FD-030, SU-041: every installation shares one key, so its ceiling would refuse everybody for one.
    const config = { rateLimit: false as const };
    /** The longest text with everything else at its bounds, escaped, is under it. */
    const bodyLimit = 192 * 1024;

    // One address answers each person with what is theirs, by headers no cache knows to tell apart.
    app.addHook('onRequest', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
    });

    const perAddress = { limitPerMinute: ctx.env.limits.supportPerAddressPerMinute, log: ctx.log };
    const ceiling = trackSupportCeiling(createAddressCeiling({ ...perAddress, name: 'the support client routes', trustProxy: ctx.env.trustProxy }));
    /** Keys never seen, from an address past its ceiling: each costs a query. Asked only where that ceiling is on. */
    const unknownKeys = trackSupportCeiling(createAddressCeiling({ ...perAddress, name: 'unknown keys on the support client routes', trustProxy: true }));

    /** Whether a user token proves who asks. The key and the project's secret are in memory, but for a key never seen. */
    const isProven = async (request: FastifyRequest): Promise<boolean> => {
      const token = request.headers['inlet-user-token'];
      const key = bearerToken(request);
      if (token === undefined || !key) return false;
      if (!isKnownCredential(key) && unknownKeys.check(request.ip, ctx.now()) !== null) return false;
      try {
        await readUserToken(ctx, (await credentialFor(ctx, key)).projectId, String(token));
        return true;
      } catch (error) {
        if (error instanceof ApiError) return false;
        throw error;
      }
    };
    // SU-041. Many people may share an address: one who proves who they are is not refused for the others' requests.
    app.addHook('onRequest', async (request) => {
      if (ctx.env.INLET_DISABLE_RATE_LIMITS) return;
      const wait = ceiling.check(request.ip, ctx.now());
      if (wait !== null && !(await isProven(request))) throw tooMany('Too many requests from this address; slow down.', wait);
    });

    /** Without a trusted proxy it would be the proxy's, and count everybody as one. */
    const addressOf = (request: FastifyRequest) => (ctx.env.trustProxy === false ? null : request.ip);
    /** Who asks, within their own limit. The key alone reads nothing, and has none. */
    const reader = async (request: FastifyRequest, databaseId: string, kind: ClientLimitKind) => {
      const proof = await proofOf(ctx, request, databaseId);
      if (proof.owner) spend(ctx, listKey(proof.owner), kind);
      return proof;
    };

    /** Section 9.1: an unknown field is refused by its name. Everything else goes to the handler of the whole API. */
    app.setErrorHandler((error, _request, _reply) => {
      // Deleted while the request waited for it (`shareDatabase`): to a client, as one that never was (7.4).
      if (error instanceof ApiError && error.code === 'support_database_not_found') {
        throw apiError('support_database_inaccessible', 'That support database does not belong to this API key’s project.');
      }
      const unknown = hasZodFastifySchemaValidationErrors(error) ? error.validation.find((issue) => issue.keyword === 'unrecognized_keys') : undefined;
      if (!unknown) throw error;
      const under = unknown.instancePath.split('/').filter(Boolean);
      const paths = (unknown.params as { keys: string[] }).keys.map((key) => [...under, key].join('.'));
      throw apiError(
        'unknown_field',
        'The request carries a field Inlet does not accept here.',
        paths.map((path) => ({ path, code: 'unknown_field', message: 'Not a field of this request (Customer Support 9.1).' })),
      );
    });

    app.post(
      '/support-databases/:databaseId/client/conversations',
      {
        config,
        bodyLimit,
        schema: {
          tags,
          summary: 'Open a conversation',
          description: `SU-030, SU-031. ${PROOF} With the key alone it makes a device participant and returns its secret, this once: keep it, for it is what reads the answer. Sent again with the same \`messageId\` and content, it returns the first result, with a secret that works if the first was never used. An image named in \`attachmentIds\` and missing from \`entry.attachments\` could not be sent: without a user token, images are left out while too many people write at once (SU-041).`,
          security,
          params: databaseIdParam,
          body: openingBodySchema,
          response: {
            201: z.object({ conversation: conversationSchema, entry: entrySchema, participantSecret: z.string().nullable().describe('Prefixed isp_. Null when a proof was sent.') }),
            ...errorsFor(400, 401, 403, 409, 413, 429),
          },
        },
      },
      async (request, reply) => reply.code(201).send(await openConversation(ctx, await proofOf(ctx, request, request.params.databaseId), request.body, addressOf(request))),
    );

    app.get(
      '/support-databases/:databaseId/client/conversations',
      {
        config,
        schema: {
          tags,
          summary: 'List one’s own conversations',
          description: `SU-040. ${PROOF} With the key alone the list is empty.`,
          security,
          params: databaseIdParam,
          querystring: cursorQuery,
          response: { 200: z.union([listSchema, notModifiedSchema]), ...errorsFor(400, 401, 403, 429) },
        },
      },
      async (request) => listOwn(ctx, await reader(request, request.params.databaseId, 'read'), request.query.cursor),
    );

    app.get(
      '/support-databases/:databaseId/client/conversations/:conversationId',
      {
        config,
        schema: {
          tags,
          summary: 'Read one of one’s own conversations',
          description: `SU-039, SU-040. ${PROOF} Messages and replies since the cursor. A conversation of somebody else is \`conversation_not_found\`, as one that does not exist.`,
          security,
          params: conversationParams,
          querystring: cursorQuery,
          response: { 200: z.union([readSchema, notModifiedSchema]), ...errorsFor(400, 401, 403, 404, 429) },
        },
      },
      async (request) => readOwn(ctx, await reader(request, request.params.databaseId, 'read'), request.params.conversationId, request.query.cursor),
    );

    app.post(
      '/support-databases/:databaseId/client/conversations/:conversationId/messages',
      {
        config,
        bodyLimit,
        schema: {
          tags,
          summary: 'Send a message',
          description: `SU-012, SU-013, SU-037. ${PROOF} It opens the conversation again when it was answered or solved. One solved for more than 30 days, or full, is left as it is: the message opens another, returned as \`conversation\`, and \`continues\` names the earlier one.`,
          security,
          params: conversationParams,
          body: messageBodySchema,
          response: { 201: z.object({ conversation: conversationSchema, entry: entrySchema, continues: z.string().nullable() }), ...errorsFor(400, 401, 403, 404, 409, 413, 429) },
        },
      },
      async (request, reply) => reply.code(201).send(await sendMessage(ctx, await proofOf(ctx, request, request.params.databaseId), request.params.conversationId, request.body, addressOf(request))),
    );

    app.post(
      '/support-databases/:databaseId/client/conversations/:conversationId/read',
      {
        config,
        bodyLimit,
        schema: {
          tags,
          summary: 'Mark a conversation as read',
          description: `${PROOF} Up to the \`position\` of an entry. It never goes back.`,
          security,
          params: conversationParams,
          body: z.strictObject({ position: z.int().min(0).describe('The `position` of the last entry the person saw.') }),
          response: { 204: z.undefined().describe('Noted.'), ...errorsFor(400, 401, 403, 404, 429) },
        },
      },
      async (request, reply) => {
        await markRead(ctx, await reader(request, request.params.databaseId, 'read'), request.params.conversationId, request.body.position);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/client/conversations/:conversationId/rating',
      {
        config,
        bodyLimit,
        schema: {
          tags,
          summary: 'Say whether a solution helped',
          description: `SU-125. ${PROOF} About the solution that \`rating.solution\` of the conversation names. A No opens the conversation again. The answer may be changed for seven days, until the conversation is solved once more; the same one again changes nothing. \`rating_closed\`: nothing is asked about that solution, or not any more.`,
          security,
          params: conversationParams,
          body: z.strictObject({
            solution: z.iso.datetime(),
            answer: z.enum(['yes', 'no']),
            comment: z.string().max(SUPPORT_LIMITS.ratingCommentMax).nullish().describe('Plain text. Left out, what was written with this same answer stays; null removes it.'),
          }),
          response: { 200: z.object({ conversation: conversationSchema }), ...errorsFor(400, 401, 403, 404, 409, 413, 429) },
        },
      },
      async (request) => {
        const { solution, answer, comment } = request.body;
        return { conversation: await rateOwn(ctx, await proofOf(ctx, request, request.params.databaseId), request.params.conversationId, { solution: new Date(solution), answer, comment: comment == null ? comment : commentOf(comment) }) };
      },
    );

    app.post(
      '/support-databases/:databaseId/client/uploads',
      {
        config,
        schema: {
          tags,
          summary: 'Upload an image',
          description: `SU-030, SU-031, SU-038. ${PROOF} Multipart, with the image in a part named \`file\`: PNG, JPEG or WebP, at most 10 MB. It is encoded again without its metadata, and belongs to the person who sent it: name it in \`attachmentIds\` of a message within the hour. Without a user token it may be \`rate_limit_exceeded\` while too many people write at once: send the text without it (SU-041). With the key alone it makes a device participant and returns its secret, this once: send the message with it.`,
          security,
          params: databaseIdParam,
          consumes: ['multipart/form-data'],
          response: {
            201: z.object({ attachment: attachmentSchema, participantSecret: z.string().nullable().describe('Prefixed isp_. Null when a proof was sent.') }),
            ...errorsFor(400, 401, 403, 413, 415, 429, 500),
          },
        },
      },
      async (request, reply) => {
        const proof = await proofOf(ctx, request, request.params.databaseId);
        await admitUpload(ctx, proof, addressOf(request));
        const { file, filename, mediaType } = await readUpload(request);
        if (!file) throw apiError('validation_failed', 'Send the image in a part named file.', [{ path: 'file', code: 'required', message: 'file is required.' }]);
        return reply.code(201).send(await uploadForPerson(ctx, proof, file, filename, mediaType));
      },
    );

    app.delete(
      '/support-databases/:databaseId/client/uploads/:attachmentId',
      {
        config,
        schema: {
          tags,
          summary: 'Take back an image that was not sent',
          description: `${PROOF} One that a message holds stays with it, and is \`attachment_not_found\` here.`,
          security,
          params: attachmentParams,
          response: { 204: z.undefined().describe('Removed.'), ...errorsFor(400, 401, 403, 404, 429) },
        },
      },
      async (request, reply) => {
        const { database, owner } = await proofOf(ctx, request, request.params.databaseId);
        if (!owner) throw attachmentNotFound();
        await discardUpload(ctx, database.id, authorKey(owner), request.params.attachmentId);
        return reply.code(204).send();
      },
    );

    app.get(
      '/support-databases/:databaseId/client/attachments/:attachmentId',
      {
        config,
        schema: {
          tags,
          summary: 'Download an image or a file of one’s own conversation',
          description: `SU-038, SU-039. ${PROOF} Of a message or a reply the person can read. Any other is \`attachment_not_found\`, as one that does not exist. A browser shows an image from a blob, since an \`<img>\` sends no header. What came by email may be any other file: it is \`application/octet-stream\`, to be saved and never opened in a page.`,
          security,
          params: attachmentParams,
          produces: ['image/webp', 'application/octet-stream'],
          // No response schema: the body is the file, streamed from storage.
        },
      },
      async (request, reply) => {
        const proof = await reader(request, request.params.databaseId, 'download');
        const attachment = await attachmentFor(ctx, { proof }, request.params.attachmentId);
        return sendAttachment(ctx, reply, attachment);
      },
    );
  };
}
