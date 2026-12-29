import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { isRfc3339, sanitizeText } from '@inlet/shared';
import { CONTENT_CHECKS, KEY_PATTERN, languageSchema, MESSAGE_KINDS } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailBounceClassEnum, emailEventTypeEnum, emailMessageStateEnum, emailSendingKindEnum, emailStreamEnum } from '../../db/schema.js';
import { PLATFORM_CEILING } from '../../env.js';
import { apiError } from '../../lib/errors.js';
import { requireEmailDatabase } from '../../services/access.js';
import { ATTACHMENTS_BYTES_MAX, ATTACHMENTS_MAX } from '../../services/email/attachments.js';
import { CONTENT_BODY_LIMIT } from '../../services/email/content.js';
import { cancelMessage, resendMessage, SCHEDULE_DAYS, sendMessage } from '../../services/email/messages.js';
import { listLabels, readMessage, readMessageContent, readMessageEvents, searchMessages } from '../../services/email/messages-read.js';
import { DELIVERY_CHECKS, preflight } from '../../services/email/preflight.js';
import { sendTest, TEST_RECIPIENTS_MAX } from '../../services/email/test-messages.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { contentBodySchema } from './content.js';

/** Messages: sending one, the log, tests and pre-flight (EM-070 to EM-094, EM-440, EM-442). An address travels in a body only. */

/** Attachments in base64, and the content beside them. */
const SEND_BODY_LIMIT = Math.ceil((ATTACHMENTS_BYTES_MAX * 4) / 3) + CONTENT_BODY_LIMIT;

const text = (max: number) => z.string().overwrite((value) => sanitizeText(value).replace(/\s+/g, ' ').trim()).min(1).max(max);
const valueKey = z.string().regex(KEY_PATTERN, 'A key begins with a letter and holds letters, digits and _.');
const valuesSchema = z
  .record(valueKey, z.union([z.string().max(10_000).overwrite(sanitizeText), z.number(), z.boolean(), z.null()]))
  .refine((values) => Object.keys(values).length <= 100, 'At most 100 values.')
  .describe('For `{{value.key}}`, by key. One that has the name of a field or an attribute of the contact stands in for it in this message.');
const instant = z.string().max(64).refine(isRfc3339, 'Give an RFC 3339 time with its offset, such as 2027-01-31T09:00:00Z.').transform((value) => new Date(value));

const attachmentSchema = z
  .object({
    filename: z.string().min(1).max(255).optional(),
    contentType: z.string().regex(/^[\w.+-]{1,100}\/[\w.+-]{1,100}$/, 'Give a media type such as application/pdf.').optional(),
    content: z.string().optional().describe('The bytes, in base64.'),
    mediaId: z.string().max(64).optional().describe('In place of `content`: a file of the media library.'),
  })
  .superRefine((file, context) => {
    if ((file.content === undefined) === (file.mediaId === undefined)) context.addIssue({ code: 'custom', path: ['content'], message: 'Send either content or mediaId.' });
    if (file.content !== undefined && (!file.filename || !file.contentType)) context.addIssue({ code: 'custom', path: ['filename'], message: 'Give a filename and a contentType with the content.' });
  });

const sendBody = z
  .object({
    to: z.string().max(1_000).describe('One address. It need not be a contact.'),
    name: text(200).optional().describe('The recipient’s name, beside the address.'),
    template: z.string().max(64).optional().describe('A transactional template, by its key or its ID: its published version is sent, or the `version` named.'),
    version: z.int().min(1).max(2_147_483_647).optional().describe('EM-421: a published version of the template, by its number.'),
    content: contentBodySchema.optional().describe('In place of `template`: the content of this message alone, by language.'),
    values: valuesSchema.optional(),
    senderId: z.string().max(64).optional().describe('Left out: the default sender of the transactional stream, or the one the template was published with.'),
    replyTo: z.string().max(1_000).optional(),
    language: languageSchema.optional().describe('Left out: the contact’s, else the default of the email database.'),
    attachments: z.array(attachmentSchema).max(ATTACHMENTS_MAX).optional().describe('EM-076: ten at most, 10 MB together before encoding. Programs and scripts are refused.'),
    sendAt: instant.optional().describe(`At most ${SCHEDULE_DAYS} days ahead. Left out: at once.`),
    labels: z.array(text(64)).max(10).overwrite((labels) => [...new Set(labels)]).optional().describe('To find and count messages by.'),
    critical: z.boolean().optional().describe('EM-073: for a message the person needs whatever they asked before, such as a security alert. It reaches an address suppressed by a complaint or by hand, and may arrive twice after an outage. Marketing sent as critical, or as transactional, breaks the law in many countries.'),
    storeContent: z.boolean().optional().describe('EM-078: false for a message that holds a secret, such as a sign-in link. Its content is deleted at its first outcome, 24 hours after it was due at the latest, and it cannot be sent again.'),
  })
  .refine((body) => (body.template === undefined) !== (body.content === undefined), { path: ['template'], message: 'Send either template or content.' })
  .refine((body) => body.version === undefined || body.template !== undefined, { path: ['version'], message: 'A version belongs to a template.' });

const sentSchema = z.object({ id: z.string().describe('Prefixed msg_.'), state: z.literal('queued'), scheduledAt: z.string().nullable(), unusedValues: z.array(z.string()).describe('The keys of `values` that the content does not read and the template does not declare: nothing is wrong with them, unless one is misspelt.') });
const idempotencyHeaders = z.looseObject({ 'idempotency-key': z.string().optional().describe('EM-072: 1 to 256 characters. The same request with the same key, within 24 hours, answers the first answer and sends nothing more.') });

/** Read by hand, so that an empty one is refused and not ignored. */
export function idempotencyKey(headers: Record<string, unknown>): string | null {
  const given = headers['idempotency-key'];
  if (given === undefined) return null;
  if (typeof given !== 'string' || !/^[\x20-\x7E]{1,256}$/.test(given) || given.trim() === '') throw apiError('validation_failed', 'An Idempotency-Key has 1 to 256 printable characters.', [{ path: 'Idempotency-Key', code: 'invalid', message: '1 to 256 characters.' }]);
  return given;
}

const kind = z.enum(emailSendingKindEnum.enumValues);
const stream = z.enum(emailStreamEnum.enumValues);
const state = z.enum(emailMessageStateEnum.enumValues);
const time = z.date().nullable();
const messageShape = {
  id: z.string(),
  to: z.string().nullable().describe('Null when `recipientDeleted`.'),
  recipientDeleted: z.boolean().describe('It went to a contact since deleted or erased.'),
  recipientName: z.string().nullable(),
  contactId: z.string().nullable(),
  sendingKind: kind,
  sendingId: z.string().nullable().describe('The template of a transactional message, the list of a confirmation.'),
  sendingName: z.string().nullable().describe('Of an issue or a campaign.'),
  conversation: z.object({ supportDatabaseId: z.string(), conversationId: z.string() }).nullable().describe('EM-095. Of a message of Customer Support (`sendingKind: support`), in place of its content: the conversation its words are in. Null once that is deleted.'),
  stream,
  listId: z.string().nullable(),
  labels: z.array(z.string()),
  critical: z.boolean(),
  test: z.boolean().describe('It delivered nothing, or was a test: no report counts it.'),
  language: z.string().nullable(),
  variant: z.string().nullable(),
  templateId: z.string().nullable(),
  templateVersion: z.int().nullable(),
  subject: z.string().nullable().describe('Null once the content is deleted (`contentRemovedAt`), when it is not kept (`storeContent`), and until a message to many has left: it is written for each person at that moment.'),
  storeContent: z.boolean(),
  contentRemovedAt: time,
  senderId: z.string().nullable(),
  senderDomain: z.string(),
  resendOf: z.string().nullable().describe('The message this one sends again.'),
  connectionId: z.string().nullable(),
  state,
  reason: z.string().nullable().describe('Why it was skipped (`suppressed`, `not_subscribed`, `marketing_paused`, `frequency_cap`, `contact_deleted`), canceled or failed; or, of an `unknown` one that was to be sent again, that the frequency cap kept it (`frequency_cap`).'),
  stateAt: z.date(),
  waitingFor: z.object({ reason: z.enum(['hold', 'schedule', 'retry', 'warmup', 'connection', 'domain', 'quota', 'turn', 'person', 'sending', 'wave', 'winner', 'quiet_hours']), until: time }).nullable().describe('What a message that has not left waits for. `sending`: its issue or campaign is paused or held. `wave`: its wave is not released. `winner`: the winner of a test of two versions is not chosen (EM-618).'),
  scheduledAt: time,
  diagnostic: z.string().nullable().describe('The provider’s last words. Written outside your team.'),
  attempts: z.int(),
  lastAttemptAt: time,
  providerMessageId: z.string().nullable(),
  acceptedAt: time, deliveredAt: time, bouncedAt: time, bounceClass: z.enum(emailBounceClassEnum.enumValues).nullable(), complainedAt: time, firstOpenedAt: time, firstClickedAt: time, unsubscribedAt: time,
  createdAt: z.date(),
  causedBy: z.object({ kind: z.enum(['user', 'key']), id: z.string() }).nullable(),
};
const messageSchema = z.object(messageShape);
const eventSchema = z.object({ type: z.enum(emailEventTypeEnum.enumValues), occurredAt: z.date(), bounceClass: z.enum(emailBounceClassEnum.enumValues).nullable(), machine: z.boolean(), count: z.int(), linkId: z.string().nullable(), diagnostic: z.string().nullable() });

const messageParam = databaseIdParam.extend({ messageId: z.string().min(1).max(64) });

export function emailMessageRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId';
    const tags = ['Email messages'];
    const access = async (request: Parameters<typeof requireManagementPrincipal>[1], role: 'viewer' | 'creator') => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireEmailDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, role);
      return { principal, database };
    };

    app.post(
      `${base}/messages`,
      {
        // The ceiling of the platform follows the limit of a key where the operator raised it (FD-032), or it would refuse first.
        config: { rateLimit: { max: Math.max(PLATFORM_CEILING, ctx.env.limits.emailSendPerKeyMinute) } },
        bodyLimit: SEND_BODY_LIMIT,
        schema: {
          tags,
          summary: 'Send one message',
          description:
            'EM-070 to EM-079. A secret key, or a Creator or Admin. One transactional message to one address: a receipt, a security alert. The answer is `202` once it is in the queue, and does not wait for the provider: read the message to know what became of it. Send an `Idempotency-Key` header, and the request can be repeated safely for 24 hours. Refused: a value that is missing or of another type (`validation_failed`), content that cannot be rendered (`content_invalid`), a suppressed address (`recipient_suppressed`, logged as a skipped message), a connection that nobody can say will send again (`connection_not_ready`), more messages or more different addresses than a key may send (`rate_limit_exceeded`, with `Retry-After`).',
          params: databaseIdParam,
          headers: idempotencyHeaders,
          body: sendBody,
          response: { 202: sentSchema, ...errorsFor(400, 401, 403, 404, 409, 413, 429) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return reply.code(202).send(await sendMessage(ctx, database, principal, request.body, idempotencyKey(request.headers)));
      },
    );

    app.post(
      `${base}/messages/search`,
      {
        schema: {
          tags,
          summary: 'Search the log',
          description: 'EM-090. Viewer or above. Every message, newest first. An address, a user ID, a message ID and the provider’s ID are compared whole. A `POST` that changes nothing, since an address must not reach a log in a query string.',
          params: databaseIdParam,
          body: z.object({
            address: z.string().max(1_000).optional(), userId: z.string().max(128).optional(), contactId: z.string().max(64).optional(), messageId: z.string().max(64).optional(), providerMessageId: z.string().max(500).optional(),
            sendingId: z.string().max(64).optional().describe('Such as the ID of a template.'), stream: stream.optional(), state: state.optional(), label: z.string().max(64).optional(),
            from: instant.optional(), to: instant.optional().describe('Before this time.'),
            limit: z.int().min(1).max(200).default(50), cursor: z.string().max(2_000).optional(),
          }),
          response: { 200: z.object({ messages: z.array(messageSchema), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { database } = await access(request, 'viewer');
        const { limit, cursor, ...filter } = request.body;
        return searchMessages(ctx, database, filter, { limit, cursor });
      },
    );

    app.get(
      `${base}/messages/:messageId`,
      { schema: { tags, summary: 'Read a message', description: 'EM-092. Viewer or above. Its state and why, what it waits for, its attachments and its events. Its content is a request of its own.', params: messageParam, response: { 200: z.object({ ...messageShape, attachments: z.array(z.object({ filename: z.string(), contentType: z.string(), bytes: z.int() })), events: z.array(eventSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => readMessage(ctx, (await access(request, 'viewer')).database, request.params.messageId),
    );

    app.get(
      `${base}/messages/:messageId/events`,
      { schema: { tags, summary: 'List the events of a message', description: 'Viewer or above. Oldest first.', params: messageParam, response: { 200: z.object({ events: z.array(eventSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ events: await readMessageEvents(ctx, (await access(request, 'viewer')).database, request.params.messageId) }),
    );

    app.get(
      `${base}/messages/:messageId/content`,
      {
        schema: {
          tags,
          summary: 'Read what a message said',
          description: 'EM-092, EM-094. Viewer or above. This is reading a person’s mail. Rebuilt from its content and its values. The links that act for the recipient (confirm, unsubscribe, preferences) lead to `https://preview.invalid`, and no answer ever holds a working one. `content` is null once it was deleted (`removedAt`), or when the request asked not to keep it (`notStored`). Show the HTML in a sandboxed frame that runs no script and loads nothing until the reader asks.',
          params: messageParam,
          response: {
            200: z.object({
              removedAt: time, notStored: z.boolean(),
              content: z.object({ language: z.string(), direction: z.enum(['ltr', 'rtl']), from: z.object({ name: z.string(), address: z.string(), replyTo: z.string().nullable() }), subject: z.string(), preheader: z.string(), html: z.string().nullable(), text: z.string() }).nullable(),
            }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => readMessageContent(ctx, (await access(request, 'viewer')).database, request.params.messageId),
    );

    app.post(
      `${base}/messages/:messageId/cancel`,
      { schema: { tags, summary: 'Cancel a message', description: 'EM-075. Creator or Admin. Until it is handed to the provider; afterwards `sending_state_conflict` names its state.', params: messageParam, response: { 200: z.object({ id: z.string(), state: z.literal('canceled') }), ...errorsFor(401, 403, 404, 409) } } },
      async (request) => {
        const { database } = await access(request, 'creator');
        await cancelMessage(ctx, database, request.params.messageId);
        return { id: request.params.messageId, state: 'canceled' as const };
      },
    );

    app.post(
      `${base}/messages/:messageId/resend`,
      { schema: { tags, summary: 'Send a transactional message again', description: 'EM-093. Creator or Admin. A new message with the same content to the same address, that names the first. `sending_state_conflict` while the first has no outcome yet, or once its content is gone. One whose outcome is `unknown` may have left: `confirmation_mismatch` until the body says `mayReceiveTwice: true` (EM-226). Takes an `Idempotency-Key`.', params: messageParam, headers: idempotencyHeaders, body: z.object({ mayReceiveTwice: z.boolean().optional().describe('For a message that is `unknown`: the person may receive it twice.') }).nullish(), response: { 202: sentSchema, ...errorsFor(400, 401, 403, 404, 409, 429) } } },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return reply.code(202).send(await resendMessage(ctx, database, principal, request.params.messageId, idempotencyKey(request.headers), request.body?.mayReceiveTwice));
      },
    );

    app.get(
      `${base}/labels`,
      { schema: { tags, summary: 'List the labels in use', description: 'EM-080. Viewer or above. Those on the most messages first, 200 at most.', params: databaseIdParam, response: { 200: z.object({ labels: z.array(z.object({ label: z.string(), messages: z.int() })) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ labels: await listLabels(ctx.db, (await access(request, 'viewer')).database.id) }),
    );

    // --- Before anything is sent ---

    app.post(
      `${base}/tests`,
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags,
          summary: 'Send a test',
          description: `EM-442, EM-152. Creator or Admin. One message to each of up to ${TEST_RECIPIENTS_MAX} addresses, with \`[Test]\` before the subject, links that work and change nothing, and no place in any report. A signed-in person writes to anybody, a key to members of the project only, 50 a day in all.`,
          params: databaseIdParam,
          body: z
            .object({
              to: z.array(z.string().max(1_000)).min(1).max(TEST_RECIPIENTS_MAX),
              template: z.string().max(64).optional().describe('By its key or its ID: its draft, or the `version` named.'),
              version: z.int().min(1).max(2_147_483_647).optional(),
              content: contentBodySchema.optional(),
              kind: z.enum(MESSAGE_KINDS).optional().describe('With `content`: what it is for. `transactional` when left out.'),
              language: languageSchema.optional(),
              contactId: z.string().max(64).optional().describe('Fill it with this contact’s fields. Left out: a sample contact.'),
              values: valuesSchema.optional(),
              senderId: z.string().max(64).optional(),
            })
            .superRefine((body, context) => {
              const wrong = (path: string, message: string) => context.addIssue({ code: 'custom', path: [path], message });
              if ((body.template === undefined) === (body.content === undefined)) wrong('template', 'Send either template or content.');
              if (body.version !== undefined && body.template === undefined) wrong('version', 'A version belongs to a template.');
              if (body.kind !== undefined && body.template !== undefined) wrong('kind', 'The purpose of the template decides the kind.');
            }),
          response: { 202: z.object({ messages: z.array(z.object({ id: z.string(), to: z.string(), state: z.enum(['queued', 'skipped']).describe('`skipped`: the address is suppressed.') })) }), ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return reply.code(202).send({ messages: await sendTest(ctx, database, principal, request.body) });
      },
    );

    app.post(
      `${base}/preflight`,
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags,
          summary: 'Check a content and the way it would leave',
          description: 'EM-440. Viewer or above. The connection of its stream, the public address of the deployment, the domain and the sender, then the checks of the content. `sendable` is false when one fails.',
          params: databaseIdParam,
          body: z.object({ content: contentBodySchema, kind: z.enum(MESSAGE_KINDS).default('transactional'), senderId: z.string().max(64).optional(), brandId: z.string().max(64).optional(), values: z.array(valueKey).max(100).optional(), recipients: z.int().min(1).max(10_000_000).optional().describe('How many people it is for, when you know.') }),
          response: {
            200: z.object({
              sendable: z.boolean(),
              checks: z.array(z.object({ check: z.enum([...DELIVERY_CHECKS, ...CONTENT_CHECKS]), status: z.enum(['pass', 'warning', 'failure']), findings: z.array(z.object({ status: z.enum(['warning', 'failure']), language: z.string().optional(), path: z.string().optional(), line: z.int().optional(), column: z.int().optional(), message: z.string() })) })),
            }),
            ...errorsFor(400, 401, 403, 404, 413),
          },
        },
      },
      async (request) => preflight(ctx, (await access(request, 'viewer')).database, request.body),
    );
  };
}
