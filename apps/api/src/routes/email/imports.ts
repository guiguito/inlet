import { Readable } from 'node:stream';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailImportKindEnum, emailImportStateEnum } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { fromForm } from '../../lib/multipart.js';
import { requireEmailDatabase } from '../../services/access.js';
import { SEPARATORS } from '../../services/email/import-csv.js';
import { importColumnSchema, importStartSchema } from '../../services/email/import-map.js';
import { IMPORT_MAX_BYTES, listImportProblems, listImports, readImport, startImport, uploadImport } from '../../services/email/imports.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Imports (Email PRD EM-017, EM-018, EM-056, 7.1). */

/** A text in a JSON body is held in memory whole; a larger one is sent as a file, whatever it was pasted from. */
const PASTED_MAX = 10 * 1024 * 1024;

const separator = z.enum(SEPARATORS as [',', ';', '\t']);
const counts = z.object({
  created: z.int(),
  updated: z.int(),
  unchanged: z.int(),
  refused: z.int(),
  leftAlone: z.int().describe('Contacts written without the subscription or the tracking the file asked for, because they had left, are suppressed or had refused.'),
});
const importShape = {
  id: z.string().describe('Prefixed imp_.'),
  kind: z.enum(emailImportKindEnum.enumValues),
  state: z.enum(emailImportStateEnum.enumValues).describe('`uploaded` waits to be started.'),
  filename: z.string().nullable(),
  bytes: z.int(),
  separator,
  records: z.int().describe('Lines of the file that hold something, its header included.'),
  processed: z.int(),
  counts,
  listId: z.string().nullable(),
  consent: z.string().nullable(),
  tags: z.array(z.string()),
  error: z.string().nullable().describe('Why it failed.'),
  createdAt: z.date(),
  finishedAt: z.date().nullable(),
  filesDeletedAt: z.date().nullable().describe('The file and the refusals are deleted seven days after the end.'),
};
const preview = z
  .object({
    columns: z.array(z.object({ column: z.int(), name: z.string(), samples: z.array(z.string()).describe('Up to 20 different values of the first lines, cut at 300 characters.'), proposed: importColumnSchema.nullable().describe('What it seems to be; null is not imported.') })),
    rows: z.array(z.array(z.string())).describe('The first line and the ten that follow, their values cut at 300 characters.'),
  })
  .nullable()
  .describe('While it waits to be started.');
const importSchema = z.object({ ...importShape, preview });
const importParam = databaseIdParam.extend({ importId: z.string().min(1).max(64) });

export function emailImportRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/imports';
    const tags = ['Email imports'];

    app.post(
      base,
      {
        // JSON writes a quote or an accent in more bytes than the text has.
        bodyLimit: PASTED_MAX * 2,
        schema: {
          tags,
          summary: 'Upload a file to import',
          description:
            'EM-017, EM-056. Creator or Admin. A CSV of at most 50 MB, in UTF-8, as multipart/form-data in a part named `file`; or a text of at most 10 MB as JSON, `{"csv": "…"}`. Separated by commas, semicolons or tabs, found by itself. Nothing is written yet: the answer shows the first rows and what each column seems to be, and `POST …/imports/{importId}/start` begins. `problems` names the first lines whose quotes are wrong, which will be refused.',
          params: databaseIdParam,
          querystring: z.object({ kind: z.enum(emailImportKindEnum.enumValues).default('contacts'), separator: separator.optional().describe('When the one found is wrong.') }),
          consumes: ['multipart/form-data', 'application/json'],
          response: { 201: importSchema.extend({ problems: z.array(z.object({ line: z.int(), message: z.string() })) }), ...errorsFor(400, 401, 403, 404, 413, 415) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const required = () => apiError('validation_failed', 'Send the CSV in a part named file, or as {"csv": "…"}.', [{ path: 'file', code: 'required', message: 'file is required.' }]);
        if (!request.isMultipart()) {
          const body = z.object({ csv: z.string().max(PASTED_MAX), filename: z.string().max(400).optional() }).safeParse(request.body);
          if (!body.success) throw body.error.issues[0]?.code === 'too_big' ? apiError('payload_too_large', 'Send a text of more than 10 MB as a file.') : required();
          return reply.code(201).send(await uploadImport(ctx, database, principal, { ...request.query, source: Readable.from([Buffer.from(body.data.csv, 'utf8')]), filename: body.data.filename ?? null }));
        }
        const parts = request.parts({ limits: { fileSize: IMPORT_MAX_BYTES + 1, files: 1 } });
        for await (const part of fromForm(parts)) {
          if (part.type !== 'file') continue;
          if (part.fieldname !== 'file') break;
          // The file ends with the form, so that a second one is refused before the first is kept.
          const whole = async function* () {
            yield* part.file;
            for await (const more of parts) void more;
          };
          return reply.code(201).send(await uploadImport(ctx, database, principal, { ...request.query, source: fromForm(whole()), filename: part.filename || null }));
        }
        throw required();
      },
    );

    app.post(
      `${base}/:importId/start`,
      {
        schema: {
          tags,
          summary: 'Start an import',
          description:
            'EM-017, EM-018, EM-056. Creator or Admin. Says what the columns are and begins in the background; read the import to follow it. Without `columns`, those the upload proposed. Subscribing anybody needs `consent`, kept as the proof. A person who left a list, or is suppressed, is written and left alone (`counts.leftAlone`). An empty cell changes nothing. No message is sent and no address changes. `409 sending_state_conflict` when it was started already.',
          params: importParam,
          body: importStartSchema,
          response: { 202: importSchema, ...errorsFor(400, 401, 403, 404, 409, 429) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(202).send(await startImport(ctx, database, principal, request.params.importId, request.body));
      },
    );

    app.get(
      base,
      {
        schema: {
          tags,
          summary: 'List imports',
          description: 'EM-017. Viewer or above. Newest first.',
          params: databaseIdParam,
          querystring: z.object({ cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
          response: { 200: z.object({ imports: z.array(z.object(importShape)), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return listImports(ctx, database.id, request.query);
      },
    );

    app.get(
      `${base}/:importId`,
      { schema: { tags, summary: 'Read an import', description: 'EM-017. Viewer or above. Its state and figures, and before it is started its first rows with what each column seems to be.', params: importParam, response: { 200: importSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readImport(ctx, database, request.params.importId);
      },
    );

    app.get(
      `${base}/:importId/problems`,
      {
        schema: {
          tags,
          summary: 'Read what an import refused',
          description: 'EM-017, EM-018. Viewer or above. In the order of the file, by its line number: `refused` lines, and what was left out of the others. Deleted with the file, seven days after the end.',
          params: importParam,
          querystring: z.object({ cursor: z.coerce.number().int().min(0).optional().describe('The `nextCursor` of the previous page.'), limit: z.coerce.number().int().min(1).max(1_000).default(200).describe('How many lines.') }),
          response: {
            200: z.object({ problems: z.array(z.object({ line: z.int(), refused: z.boolean(), column: z.string().describe('Its name in the file, or empty.'), code: z.string(), message: z.string() })), nextCursor: z.string().nullable() }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return listImportProblems(ctx, database.id, request.params.importId, { after: request.query.cursor, limit: request.query.limit });
      },
    );
  };
}
