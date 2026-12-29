import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { SUPPORT_WEBHOOK_EVENTS } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireSupportDatabase } from '../../services/access.js';
import { webhookView } from '../../services/email/webhooks.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { supportWebhooks } from '../../services/support/webhooks.js';
import { webhookEvents, webhookLine, webhookParam, webhookPersonOnly, webhookRoutes, webhookSchema, webhookSecret, webhookUrl } from '../email/webhooks.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Outbound webhooks (Customer Support SU-133, section 7.2, the matrix of 7.3): the routes of Email, without its filters. */
export function supportWebhookRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/support-databases/:databaseId/webhooks';
    const tags = ['Support webhooks'];
    const admin = async (request: FastifyRequest) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireSupportDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, 'admin');
      return { principal, database };
    };
    await app.register(webhookRoutes(ctx, { base, tags, admin, webhooks: supportWebhooks, schema: webhookSchema, view: webhookView }));

    const fields = { name: webhookLine(120), url: webhookUrl, events: webhookEvents(SUPPORT_WEBHOOK_EVENTS) };

    app.post(
      base,
      {
        schema: {
          tags,
          summary: 'Create a webhook',
          description: 'SU-133. A signed-in Admin. At most ten. What it is sent carries what people and the team write to each other, and the address and the user ID of the person, with whether each is verified; never a note. Nothing is sent of a conversation in Filtered, nor of an erasure. `secret` signs every request and is shown in this answer only. `encryption_key_missing` when the deployment has no INLET_ENCRYPTION_KEY. Events of before are not sent.',
          params: databaseIdParam,
          body: z.strictObject(fields),
          response: { 201: webhookSchema.extend(webhookSecret), ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await admin(request);
        webhookPersonOnly(principal, 'create a webhook');
        const { row, secret } = await supportWebhooks.create(ctx, database.id, principal, request.body);
        return reply.code(201).send({ ...webhookView(row), secret });
      },
    );

    app.patch(
      `${base}/:webhookId`,
      {
        schema: {
          tags,
          summary: 'Change a webhook',
          description: 'SU-133. A signed-in Admin. Send only what changes. What is waiting goes to the new address.',
          params: webhookParam,
          body: z.strictObject(fields).partial().refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one field.'),
          response: { 200: webhookSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const { principal, database } = await admin(request);
        webhookPersonOnly(principal, 'change a webhook');
        return webhookView(await supportWebhooks.change(ctx, database.id, principal, request.params.webhookId, request.body));
      },
    );
  };
}
