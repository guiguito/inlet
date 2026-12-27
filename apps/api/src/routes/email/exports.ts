import { Readable } from 'node:stream';
import { z } from 'zod';
import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { contactFilterSchema } from '../../services/email/contacts-read.js';
import { rangeFields, testInQuery } from '../../services/email/days.js';
import { REPORT_KINDS } from '../../services/email/reports.js';
import { exportContact, exportFile, exportPage, EXPORTS } from '../../services/email/exports.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Exports (Email PRD EM-143, EM-005, 7.1). Viewer or above, as the matrix of 7.2 has every export. */

const exportParam = databaseIdParam.extend({ what: z.enum(EXPORTS).describe('`contacts` with their lists and consent; `suppressions` with who left which list; `messages` of one sending; `people`, everybody an issue or a campaign was drawn for with what became of their message; `templates`; `issues` of one newsletter with what is written of each; `report`, the figures of one sending or label.') });
const sending = z.string().min(1).max(100).optional().describe('For `messages`, needed: the ID of a template, of a list for its confirmations, of an issue or a campaign, or `inline` for transactional messages without a template. For `people`, needed: of an issue or a campaign. For `report`: the same, or a label.');
const newsletter = z.string().min(1).max(64).optional().describe('For `issues`, needed: the ID of the newsletter.');
const kind = z.enum(REPORT_KINDS).optional().describe('For `report`, needed.');

const send = (reply: FastifyReply, name: string, format: 'csv' | 'json', text: AsyncGenerator<string>) =>
  reply
    .type(format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8')
    .header('content-disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.${format}"`)
    .send(Readable.from(text));

export function emailExportRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/export/:what';
    const tags = ['Email exports'];

    app.get(
      base,
      {
        schema: {
          tags,
          summary: 'Export contacts, suppressions, messages, templates, issues or a report',
          description:
            'EM-143, EM-005. Viewer or above. A file, streamed. The CSV of `contacts` and that of `suppressions` import again as they are. A cell that a spreadsheet would run as a formula begins with an apostrophe, which an import takes away. `suppressions` holds the opt-outs too: carry it to any tool that writes to these people next. The filters are for `contacts`; a search may hold an address, so it is in the `POST` only. Never the content of a message; `issues` and `templates` have what is written for everybody.',
          params: exportParam,
          // Strict: a filter misspelt would be none, and the file would hold everybody.
          querystring: contactFilterSchema.omit({ search: true }).extend({ format: z.enum(['csv', 'json']).default('csv'), sending, newsletter, kind, ...rangeFields, test: testInQuery }).strict(),
          produces: ['text/csv', 'application/json'],
          response: errorsFor(400, 401, 403, 404, 503),
        },
      },
      async (request, typedReply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { format, ...filter } = request.query;
        const { what } = request.params;
        // The 200 answer is a stream, which the error-only response schema does not describe.
        return send(typedReply as unknown as FastifyReply, `inlet-${database.id}-${what}`, format, await exportFile(ctx, database, what, format, filter));
      },
    );

    app.post(
      base,
      {
        schema: {
          tags,
          summary: 'Read an export page by page',
          description: 'EM-143. Viewer or above. The items of the JSON export, with a cursor. A `POST` that changes nothing: a search and a cursor may hold an address.',
          params: exportParam,
          body: contactFilterSchema.extend({ sending, newsletter, kind, ...rangeFields, test: z.boolean().optional(), limit: z.int().min(1).max(1_000).default(100).describe('At most 20 for templates and issues.'), cursor: z.string().max(2_000).optional().describe('The `nextCursor` of the previous page.') }).strict(),
          response: { 200: z.object({ items: z.array(z.unknown()), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { limit, cursor, ...filter } = request.body;
        return exportPage(ctx, database, request.params.what, filter, { limit, cursor });
      },
    );

    app.get(
      '/email-databases/:databaseId/contacts/:contactId/export',
      {
        schema: {
          tags,
          summary: 'Export all that is held of a contact',
          description: 'EM-143. Viewer or above. One JSON document, to answer a person who asks what you hold about them: fields, lists, every consent record, suppressions, what they received, each message with its events and values, and the custom events reported of them. Not the links that unsubscribe or confirm in their place.',
          params: databaseIdParam.extend({ contactId: z.string().min(1).max(64) }),
          produces: ['application/json'],
          response: errorsFor(401, 403, 404),
        },
      },
      async (request, typedReply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return send(typedReply as unknown as FastifyReply, `inlet-${request.params.contactId}`, 'json', await exportContact(ctx, database, request.params.contactId));
      },
    );
  };
}
