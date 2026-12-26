import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { isRfc3339 } from '@inlet/shared';
import { CUSTOM_EVENT_LIMITS, customEventNameSchema, customEventParamsSchema } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { PLATFORM_CEILING } from '../../env.js';
import { requireEmailDatabase } from '../../services/access.js';
import { readEventNames, reportEvent } from '../../services/email/custom-events.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { contactRefSchema } from './contacts.js';

/** Custom events (Email Campaigns 3.6): reporting one, and the names in use. */

const eventBody = z
  .object({
    contact: contactRefSchema.describe('Whom it is about: one of `contactId`, `address` and `userId`.'),
    name: customEventNameSchema.describe(`Such as order_paid. ${CUSTOM_EVENT_LIMITS.names} different ones at most.`),
    params: customEventParamsSchema.optional().describe(`${CUSTOM_EVENT_LIMITS.params} at most: strings, numbers and booleans.`),
    occurredAt: z.string().max(64).refine(isRfc3339, 'Give an RFC 3339 time with its offset, such as 2027-01-31T09:00:00Z.').transform((value) => new Date(value)).optional().describe('Now when left out. Not in the future, nor older than events are kept.'),
    eventId: z.string().regex(/^[\x20-\x7E]{1,256}$/, '1 to 256 printable characters.').optional().describe('Yours, such as the ID of the order: the same one again records nothing more. Made for you when left out.'),
    createContact: z.boolean().optional().describe('Create the contact when nobody has the `address`. It is on no list, and receives nothing for it.'),
  })
  .refine(({ contact, createContact }) => !createContact || contact.address !== undefined, { path: ['contact', 'address'], message: 'Name the contact by its address to create it.' });

export function emailCustomEventRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId';
    const tags = ['Email contacts'];

    app.post(
      `${base}/events`,
      {
        config: { rateLimit: { max: Math.max(PLATFORM_CEILING, ctx.env.limits.emailSendPerKeyMinute) } },
        schema: {
          tags, summary: 'Report what a contact did',
          description: 'EM-630. A secret key, or a Creator or Admin. It is on the timeline of the contact, and goals and segments read it. With an `eventId` the request can be repeated safely: the first one stands, whatever the others say, and `repeated` is true. `contact_not_found` when nobody is meant and `createContact` is not given. `email_limit_reached` for one name too many. As many a minute and an hour as messages, counted apart (`rate_limit_exceeded`, with `Retry-After`).',
          params: databaseIdParam, body: eventBody, response: { 202: z.object({ eventId: z.string(), repeated: z.boolean() }), ...errorsFor(400, 401, 403, 404, 409, 429) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(202).send(await reportEvent(ctx, database, principal, request.body));
      },
    );

    app.get(
      `${base}/event-names`,
      {
        schema: {
          tags, summary: 'List the custom events in use', description: 'EM-631. Viewer or above. Every name ever reported, with the parameters seen, by the types they had, and when it was last used, to the minute.',
          params: databaseIdParam, response: { 200: z.object({ events: z.array(z.object({ name: z.string(), params: z.record(z.string(), z.array(z.string())), firstUsedAt: z.date(), lastUsedAt: z.date() })) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { events: await readEventNames(ctx.db, database.id) };
      },
    );
  };
}
