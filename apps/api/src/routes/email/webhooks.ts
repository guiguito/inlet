import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText } from '@inlet/shared';
import { WEBHOOK_EVENTS, WEBHOOK_LIMITS } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailStreamEnum } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { requireEmailDatabase, type Principal } from '../../services/access.js';
import { changeWebhook, createWebhook, emailWebhooks, emailWebhookView, webhookView, type Webhooks } from '../../services/email/webhooks.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/**
 * Outbound webhooks (Foundations FD-034, Email EM-130 to EM-132, the matrix of 7.2). Everything here is an Admin's: the log holds addresses, and an address may be a credential.
 * `webhookRoutes` are those that are the same for every type of database.
 */

export const webhookLine = (max: number) => z.string().overwrite((text) => sanitizeText(text).replace(/\s+/g, ' ').trim()).min(1).max(max);
const many = <T extends z.ZodType>(item: T) => z.array(item).max(WEBHOOK_LIMITS.filterValues).overwrite((values) => [...new Set(values)]);

const filterFields = {
  listIds: many(z.string().max(64)).describe('For subscription and message events: only of these lists. A message of no list is left out.'),
  streams: many(z.enum(emailStreamEnum.enumValues)).describe('For message events: only of these streams.'),
  labels: many(webhookLine(100)).describe('For message events: only with one of these labels.'),
};
export const webhookEvents = (events: readonly string[]) => z.array(z.string().max(50)).min(1).max(50).describe(`\`*\` for all, those of later versions included, or some of: ${events.join(', ')}.`);
const eventsField = webhookEvents(WEBHOOK_EVENTS);
export const webhookUrl = z.string().trim().max(WEBHOOK_LIMITS.urlLength).describe('An https:// address whose origin the operator listed in INLET_WEBHOOK_ORIGINS.');

/** Of every type. */
export const webhookSchema = z.object({
  id: z.string().describe('Prefixed whk_.'),
  name: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  state: z.enum(['active', 'failing', 'paused', 'disabled']).describe('`failing`: the last attempts failed, and one at a time is tried. `disabled`: it failed for three days. While `paused` or `disabled`, events are queued and wait, for 30 days at most.'),
  pausedAt: z.date().nullable(),
  disabledAt: z.date().nullable(),
  failingSince: z.date().nullable(),
  lastDeliveryAt: z.date().nullable().describe('The last one that was taken, to within ten seconds.'),
  secretHint: z.string().describe('The last characters.'),
  previousSecretUntil: z.date().nullable().describe('Until when the secret before this one signs too.'),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const emailWebhookSchema = z.object({
  ...webhookSchema.shape,
  filters: z.object({ listIds: z.array(z.string()), streams: z.array(z.string()), labels: z.array(z.string()) }).describe('Empty means no limit. A filter applies to the events that have what it names, and leaves the others.'),
});
export const webhookSecret = { secret: z.string().describe('Shown this once.') };
const deliverySchema = z.object({
  id: z.string().describe('The Inlet-Webhook-Id of every attempt.'),
  event: z.string(),
  occurredAt: z.date(),
  status: z.enum(['pending', 'sent', 'failed']).describe('`sent`: it was answered with a 2xx. `failed`: given up, after nine attempts.'),
  attempts: z.int(),
  lastAttemptAt: z.date().nullable(),
  nextAttemptAt: z.date().nullable().describe('Of one that is pending. While its webhook is paused or disabled, it waits past this time.'),
  responseStatus: z.int().nullable().describe('Null when there was no answer.'),
  responseText: z.string().nullable().describe('The first 500 characters of the last answer, or why there was none.'),
  durationMs: z.int().nullable(),
  data: z.record(z.string(), z.unknown()),
  createdAt: z.date(),
});

export const webhookParam = databaseIdParam.extend({ webhookId: z.string().min(1).max(64) });

export const webhookPersonOnly = (principal: Principal, what: string) => {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', `Only a signed-in Admin can ${what}. An API key cannot, because a webhook outlives the key that made it.`);
};

type Admin = (request: FastifyRequest) => Promise<{ principal: Principal; database: { id: string } }>;
type SharedRoutes = {
  base: string;
  tags: string[];
  admin: Admin;
  webhooks: Webhooks;
  /** What an answer holds of one. */
  schema: typeof webhookSchema;
  view: typeof webhookView;
};

export function webhookRoutes(ctx: AppContext, { base, tags, admin, webhooks, schema: webhookSchema, view: webhookView }: SharedRoutes): FastifyPluginAsyncZod {
  const withSecret = webhookSchema.extend(webhookSecret);
  return async (app) => {
    const one = `${base}/:webhookId`;

    app.get(
      base,
      { schema: { tags, summary: 'List the webhooks', description: 'FD-034. Admin. `allowedOrigins` is what the operator listed in INLET_WEBHOOK_ORIGINS: while it is empty, none can be created.', params: databaseIdParam, response: { 200: z.object({ webhooks: z.array(webhookSchema), allowedOrigins: z.array(z.string()), canStoreSecrets: z.boolean().describe('False while the deployment has no INLET_ENCRYPTION_KEY: a webhook would be refused with `encryption_key_missing`.') }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ webhooks: (await webhooks.list(ctx, (await admin(request)).database.id)).map(webhookView), allowedOrigins: ctx.env.webhookOrigins, canStoreSecrets: ctx.env.encryptionKeys.length > 0 }),
    );

    app.get(one, { schema: { tags, summary: 'Read a webhook', description: 'Admin.', params: webhookParam, response: { 200: webhookSchema, ...errorsFor(401, 403, 404) } } }, async (request) =>
      webhookView(await webhooks.find(ctx.db, (await admin(request)).database.id, request.params.webhookId)));

    app.delete(
      one,
      { schema: { tags, summary: 'Delete a webhook', description: 'Admin. Nothing more is sent to it, what was waiting included, and its log is deleted within minutes.', params: webhookParam, response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { principal, database } = await admin(request);
        await webhooks.remove(ctx, database.id, principal, request.params.webhookId);
        return { deleted: true as const };
      },
    );

    app.post(
      `${one}/rotate`,
      { schema: { tags, summary: 'Rotate the secret of a webhook', description: 'FD-034. A signed-in Admin. The answer shows the new secret once. For 24 hours each request carries two signatures, of the new secret and of the one it replaces; rotated again within them, the oldest stops at once.', params: webhookParam, response: { 200: withSecret, ...errorsFor(401, 403, 404, 409) } } },
      async (request) => {
        const { principal, database } = await admin(request);
        webhookPersonOnly(principal, 'rotate the secret of a webhook');
        const { row, secret } = await webhooks.rotate(ctx, database.id, principal, request.params.webhookId);
        return { ...webhookView(row), secret };
      },
    );

    app.post(
      `${one}/pause`,
      { schema: { tags, summary: 'Pause a webhook', description: 'Admin. Its events are queued and wait, for 30 days at most.', params: webhookParam, response: { 200: webhookSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { principal, database } = await admin(request);
        return webhookView(await webhooks.pause(ctx, database.id, principal, request.params.webhookId));
      },
    );

    app.post(
      `${one}/resume`,
      { schema: { tags, summary: 'Resume a webhook', description: 'A signed-in Admin. Ends a pause, or what three days of failures did. What waited leaves, the oldest first.', params: webhookParam, response: { 200: webhookSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { principal, database } = await admin(request);
        webhookPersonOnly(principal, 'resume a webhook');
        return webhookView(await webhooks.resume(ctx, database.id, principal, request.params.webhookId));
      },
    );

    app.post(
      `${one}/test`,
      {
        // It makes this server send a request on demand: to an origin the operator listed, and not as a flood.
        config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
        schema: { tags, summary: 'Send a test event', description: 'Admin. Queues an event `test` that names nobody and leaves within a second or two, even while the webhook is paused or disabled. It is tried once: read its answer in the deliveries.', params: webhookParam, response: { 202: deliverySchema, ...errorsFor(401, 403, 404, 429) } },
      },
      async (request, reply) => reply.code(202).send(await webhooks.test(ctx, (await admin(request)).database.id, request.params.webhookId)),
    );

    app.get(
      `${one}/deliveries`,
      {
        schema: {
          tags,
          summary: 'List the deliveries of a webhook',
          description: 'FD-034. Admin. Those of the last 30 days, newest first, each with its last answer. The data hold addresses.',
          params: webhookParam,
          querystring: z.object({ failed: z.enum(['true', 'false']).default('false').describe('Only those given up.'), cursor: z.string().max(500).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
          response: { 200: z.object({ deliveries: z.array(deliverySchema), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { failed, cursor, limit } = request.query;
        return webhooks.deliveries(ctx, (await admin(request)).database.id, request.params.webhookId, { failed: failed === 'true', cursor, limit });
      },
    );

    app.post(
      `${one}/deliveries/:deliveryId/redeliver`,
      { schema: { tags, summary: 'Send a delivery again', description: 'FD-034. Admin. The same ID and data, at once, even while the webhook is paused or disabled: a receiver that has it already drops it. It has its nine attempts again.', params: webhookParam.extend({ deliveryId: z.string().min(1).max(64) }), response: { 202: deliverySchema, ...errorsFor(401, 403, 404) } } },
      async (request, reply) => reply.code(202).send(await webhooks.redeliver(ctx, (await admin(request)).database.id, request.params.webhookId, request.params.deliveryId)),
    );
  };
}

export function emailWebhookRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/webhooks';
    const one = `${base}/:webhookId`;
    const tags = ['Email webhooks'];
    const admin = async (request: FastifyRequest) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireEmailDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, 'admin');
      return { principal, database };
    };
    await app.register(webhookRoutes(ctx, { base, tags, admin, webhooks: emailWebhooks, schema: emailWebhookSchema, view: emailWebhookView }));

    app.post(
      base,
      {
        schema: {
          tags,
          summary: 'Create a webhook',
          description: 'EM-130, EM-131. A signed-in Admin. At most ten. What it is sent carries the address and the user ID of the person each event is about. `secret` signs every request and is shown in this answer only. `encryption_key_missing` when the deployment has no INLET_ENCRYPTION_KEY. Events of before are not sent.',
          params: databaseIdParam,
          body: z.strictObject({ name: webhookLine(120), url: webhookUrl, events: eventsField, filters: z.strictObject({ listIds: filterFields.listIds.default([]), streams: filterFields.streams.default([]), labels: filterFields.labels.default([]) }).default({ listIds: [], streams: [], labels: [] }) }),
          response: { 201: emailWebhookSchema.extend(webhookSecret), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await admin(request);
        webhookPersonOnly(principal, 'create a webhook');
        return reply.code(201).send(await createWebhook(ctx, database, principal, request.body));
      },
    );

    app.patch(
      one,
      {
        schema: {
          tags,
          summary: 'Change a webhook',
          description: 'A signed-in Admin. Send only what changes; a filter given replaces that filter. What is waiting goes to the new address.',
          params: webhookParam,
          body: z
            .strictObject({ name: webhookLine(120).optional(), url: webhookUrl.optional(), events: eventsField.optional(), filters: z.strictObject({ listIds: filterFields.listIds.optional(), streams: filterFields.streams.optional(), labels: filterFields.labels.optional() }).optional() })
            .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one field.'),
          response: { 200: emailWebhookSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { principal, database } = await admin(request);
        webhookPersonOnly(principal, 'change a webhook');
        return changeWebhook(ctx, database, principal, request.params.webhookId, request.body);
      },
    );
  };
}
