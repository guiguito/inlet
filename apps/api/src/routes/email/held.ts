import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { dropHeld, listHeld, releaseHeld } from '../../services/email/automatic.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** The automatic messages that wait for a person (Email PRD EM-153, 7.1). */

const tags = ['Email messages'];
const named = z.object({ id: z.string(), kind: z.enum(['issue', 'campaign']), name: z.string() });
const choice = z
  .strictObject({
    messageIds: z.array(z.string().min(1).max(64)).min(1).max(1_000).optional().describe('These, one or several.'),
    all: z.literal(true).optional().describe('Or every one that waits.'),
    confirmRecipientCount: z.int().min(0).optional().describe('EM-151: the exact number of people. `409 recipient_count_mismatch` gives it.'),
  })
  .refine((body) => (body.messageIds === undefined) !== (body.all === undefined), 'Send `messageIds` or `all: true`, one of the two.');

export function emailHeldRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/email-databases/:databaseId/held',
      {
        schema: {
          tags,
          summary: 'List the automatic messages that wait',
          description:
            'EM-153. Viewer or above. With key sending off, what a key causes by itself, such as the welcome of a customer it subscribes, leaves for `keyLimits.automaticPerHour` people an hour and `automaticPerDay` a day. The rest waits here, the oldest first, until a person releases or drops it.',
          params: databaseIdParam,
          querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().max(2_000).optional().describe('The `nextCursor` of the previous page.'),
            listId: z.string().max(64).optional().describe('Those of one list alone, in the numbers too.'),
            wouldHold: z.enum(['true', 'false']).transform((text) => text === 'true').optional().describe('Say in `wouldHold` what turning key sending off would hold now.'),
          }),
          response: {
            200: z.object({
              messages: z.array(
                z.object({
                  id: z.string(), kind: z.string().describe('`welcome`, or `confirmation` for a person who left and is asked to come back.'), contactId: z.string().nullable(), to: z.string().nullable(), listId: z.string().nullable(), listName: z.string().nullable(),
                  causedBy: z.object({ kind: z.literal('key'), id: z.string() }).nullable(), createdAt: z.date(), heldAt: z.date(),
                }),
              ),
              people: z.int().describe('How many people all of them are for, on every page: the number that dropping them asks for.'),
              recipients: z.int().describe('Of these, how many would receive one now: not who has left since, nor who has no question to answer any more. The number that releasing them asks for.'),
              sendings: z.array(named).describe('The issues and campaigns that were held when key sending was turned off, the first 50. Neither act of `/held` concerns them, nor does turning it on: a person confirms or stops each.'),
              wouldHold: z.object({ sendings: z.array(named).describe('What a key scheduled, released or resumed last and that has messages left.'), messages: z.int().describe('Welcome messages that a key caused and that have not left.') }).nullable().describe('Null unless it is asked for.'),
              nextCursor: z.string().nullable(),
            }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return listHeld(ctx, database, request.query);
      },
    );

    app.post(
      '/email-databases/:databaseId/held/release',
      {
        schema: {
          tags,
          summary: 'Send automatic messages that wait',
          description: 'EM-153, EM-151. A signed-in Creator or Admin, never a key. `confirmRecipientCount` is how many people would receive one now. Whoever left the list meanwhile, or was suppressed, receives nothing, and their message says why.',
          params: databaseIdParam,
          body: choice,
          response: { 200: z.object({ released: z.int(), skipped: z.int().describe('Messages to people who may not receive them any more, or who no longer have what a confirmation asks to answer.') }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return releaseHeld(ctx, database, principal, request.body);
      },
    );

    app.post(
      '/email-databases/:databaseId/held/drop',
      {
        schema: {
          tags,
          summary: 'Drop automatic messages that wait',
          description: 'EM-153. A signed-in Creator or Admin, never a key. They are never sent: a welcome is once for each contact and list, so it is not made again either. `confirmRecipientCount` is how many people they are for.',
          params: databaseIdParam,
          body: choice,
          response: { 200: z.object({ dropped: z.int() }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return dropHeld(ctx, database, principal, request.body);
      },
    );
  };
}
