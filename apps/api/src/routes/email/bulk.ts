import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { bulkEdit, bulkSchema } from '../../services/email/bulk.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { automaticMessagesHeld } from './contacts.js';

/** One change to many contacts (Email PRD EM-022, EM-024, 7.1). */
export function emailBulkRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/email-databases/:databaseId/contacts/bulk',
      {
        schema: {
          tags: ['Email contacts'],
          summary: 'Change many contacts',
          description:
            'EM-022, EM-024. Creator or Admin; `delete` takes a database or project Admin. On `contactIds`, or on everything a `filter` matches. The first request answers `contacts`, how many it concerns, and changes nothing. Send it again with `confirmContactCount` set to that number: `409 recipient_count_mismatch` gives the new one when it has changed. Up to 500 contacts are changed by request: send the same body with `cursor` until `nextCursor` is null. A person who left a list, or is suppressed, is refused and stays as they are. No message is sent, unless `sendConfirmations` asks people to confirm that they want to be on the list: then repeat `recipients` as `confirmRecipientCount` too, and a key needs key sending (`403 key_sending_disabled`). `sendWelcome` with a `consent` sends those it subscribes the welcome message, under the same rule. The activity keeps the figures of the run, unfinished ones included.',
          params: databaseIdParam,
          body: bulkSchema,
          response: {
            200: z.object({
              contacts: z.int().describe('How many it concerns.'),
              recipients: z.int().nullable().describe('With `sendConfirmations` or `sendWelcome`: how many would receive a message now. Null otherwise.'),
              started: z.boolean().describe('False when the number was not confirmed: nothing was changed.'),
              changed: z.int().describe('Since the run began, as the two below.'),
              unchanged: z.int(),
              refused: z.int(),
              refusals: z.array(z.object({ contactId: z.string(), code: z.string(), message: z.string() })).describe('Of this batch, the first 100.'),
              automaticMessagesHeld,
              nextCursor: z.string().nullable(),
            }),
            ...errorsFor(400, 401, 403, 404, 409, 503),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, request.body.action.do === 'delete' ? 'admin' : 'creator');
        return bulkEdit(ctx, database, principal, request.body);
      },
    );
  };
}
