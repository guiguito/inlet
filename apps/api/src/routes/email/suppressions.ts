import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailSourceEnum, emailSuppressionReasonEnum } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import { liftEverywhere } from '../../services/email/provider-suppressions.js';
import { searchSuppressions } from '../../services/email/suppressions.js';
import { addSuppression } from '../../services/email/suppressions-add.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Suppressions (Email PRD 6.4, 7.1). An address travels in a body only, in the search too. */

const reason = z.enum(emailSuppressionReasonEnum.enumValues);
const address = z.string().max(1_000);

export function emailSuppressionRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/email-databases/:databaseId/suppressions/search',
      {
        schema: {
          tags: ['Email suppressions'],
          summary: 'List and search suppressions',
          description: 'EM-053, EM-056. Viewer or above. Those in force, newest first. An address suppressed for several reasons has a row for each, and `inForce` marks the strongest, which decides what it still receives. A `POST` that changes nothing: a search may hold an address, which must not reach a log in a query string.',
          params: databaseIdParam,
          body: z.object({
            search: z.string().trim().min(1).max(254).optional().describe('Any part of the address.'),
            reason: reason.optional(),
            limit: z.int().min(1).max(200).default(50),
            cursor: z.string().max(2_000).optional().describe('The `nextCursor` of the previous page.'),
          }),
          response: {
            200: z.object({
              suppressions: z.array(
                z.object({
                  address: z.string(),
                  reason,
                  inForce: z.boolean(),
                  note: z.string().nullable(),
                  source: z.enum(emailSourceEnum.enumValues),
                  contactId: z.string().nullable(),
                  messageId: z.string().nullable().describe('The message that bounced or was reported.'),
                  createdAt: z.date(),
                }),
              ),
              total: z.int(),
              byHashOnly: z.int().nullable().describe('On the first page: how many more addresses receive nothing, of which only a keyed hash is kept. They were erased, or a provider’s list holds them and this email database never wrote to them.'),
              nextCursor: z.string().nullable(),
            }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { limit, cursor, ...filter } = request.body;
        return searchSuppressions(ctx, database.id, filter, { limit, cursor });
      },
    );

    app.post(
      '/email-databases/:databaseId/suppressions',
      {
        schema: {
          tags: ['Email suppressions'],
          summary: 'Stop writing to an address',
          description:
            'EM-055. Creator or Admin. The address need not be a contact. `manual` stops everything but critical messages. `unsubscribed_all` records that the person asked to leave everything: every subscription ends, transactional messages still reach them, and only they can come back.',
          params: databaseIdParam,
          body: z.object({ address, reason: z.enum(['manual', 'unsubscribed_all']).default('manual'), note: z.string().trim().max(1_000).optional().describe('Why, for your team.') }),
          response: { 200: z.object({ added: z.boolean().describe('False when it was suppressed for this reason already.'), inForce: reason.describe('The strongest reason of this address.') }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return addSuppression(ctx, database, principal, request.body);
      },
    );

    app.post(
      '/email-databases/:databaseId/suppressions/remove',
      {
        schema: {
          tags: ['Email suppressions'],
          summary: 'Lift a suppression',
          description:
            'EM-055. Database or project Admin. Lifts one reason; the next strongest stays in force and is answered. `hard_bounce` and `complaint` need the address repeated as `confirm` (`confirmation_mismatch` otherwise): writing again to an address that refused mail, or to a person who reported it, harms your reputation. `unsubscribed_all` is refused with `contact_unsubscribed`: only the person comes back. With `atProvider`, the provider is asked first, and nothing is lifted when it refuses (`provider_refused`). No subscription changes. Recorded in the activity, without the address.',
          params: databaseIdParam,
          body: z.object({ address, reason, confirm: address.optional(), atProvider: z.boolean().optional().describe('Also remove the address from the suppression list of the mail provider, for every application of its account. Required, true or false, for one that is only known from there.') }),
          response: { 200: z.object({ inForce: reason.nullable().describe('Why the address is still suppressed, or null.'), removedAtProvider: z.array(z.string()).describe('The connections whose provider no longer holds it.') }), ...errorsFor(400, 401, 403, 404, 409, 502) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        return liftEverywhere(ctx, database, principal, request.body);
      },
    );
  };
}
