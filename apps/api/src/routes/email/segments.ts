import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText } from '@inlet/shared';
import { SEGMENT_REFERENCE } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { createSegment, deleteSegment, duplicateSegment, listSegments, previewSegment, readSegmentRow, updateSegment } from '../../services/email/segments.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { contactSchema } from './contacts.js';

/** Segments (Email PRD 6.5, 7.1). */

const name = z.string().overwrite(sanitizeText).trim().min(1).max(200);
const description = z.string().overwrite(sanitizeText).trim().max(2_000);
/** Checked by the service, which answers `segment_invalid` with the place of each mistake (EM-063). */
const definition = z.record(z.string(), z.unknown()).describe(SEGMENT_REFERENCE);

const segmentSchema = z.object({
  id: z.string().describe('Prefixed seg_.'),
  name: z.string(),
  description: z.string(),
  definition: z.unknown().describe('As it was understood: lists by their ID, languages and addresses in canonical form.'),
  problems: z.array(z.object({ path: z.string(), message: z.string() })).describe('Why it can no longer be used, such as a list that was deleted. Empty when it can.'),
  usedBy: z.array(z.object({ id: z.string(), kind: z.enum(['issue', 'campaign']), name: z.string() })).describe('EM-068: the issues and campaigns that wait for their time and are for this segment, or leave it out. A change of its rules changes who receives them.'),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const segmentParam = databaseIdParam.extend({ segmentId: z.string().min(1).max(64) });

export function emailSegmentRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/segments';
    const tags = ['Email segments'];

    app.get(
      base,
      {
        schema: { tags, summary: 'List segments', description: 'EM-060. Viewer or above. By name. Count one with `POST /segments/preview`.', params: databaseIdParam, response: { 200: z.object({ segments: z.array(segmentSchema) }), ...errorsFor(401, 403, 404) } },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { segments: await listSegments(ctx, database) };
      },
    );

    app.post(
      base,
      {
        schema: {
          tags,
          summary: 'Create a segment',
          description: 'EM-060 to EM-064. Creator or Admin. `400 segment_invalid` names the path of each mistake: an unknown field, operator or value, an empty attribute key, no rule, an attribute or a list this database does not have. Nothing is ever read as a rule that holds for everyone.',
          params: databaseIdParam,
          body: z.object({ name, description: description.optional(), definition }),
          response: { 201: segmentSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await createSegment(ctx, database, request.body));
      },
    );

    app.post(
      `${base}/preview`,
      {
        schema: {
          tags,
          summary: 'Count the contacts of a segment',
          description:
            'EM-067. Viewer or above. Of a saved segment, or of a definition not saved yet: how many contacts it selects now, and the 25 newest. For rules on opens and clicks, `tracking` says how many contacts accept individual tracking and how many each rule can judge. `503 query_limit_exceeded` past 20 seconds.',
          params: databaseIdParam,
          body: z.union([z.strictObject({ segmentId: z.string().min(1).max(64) }), z.strictObject({ definition })]),
          response: {
            200: z.object({
              total: z.int(),
              contacts: z.array(contactSchema),
              tracking: z
                .object({ contacts: z.int().describe('In this database.'), acceptTracking: z.int(), rules: z.array(z.object({ path: z.string(), contacts: z.int().describe('Whom this rule can judge: they accept, and one message tracked individually reached them in its window.') })) })
                .nullable()
                .describe('Null without a rule on opens or clicks.'),
            }),
            ...errorsFor(400, 401, 403, 404, 503),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return previewSegment(ctx, database, request.body);
      },
    );

    app.get(
      `${base}/:segmentId`,
      { schema: { tags, summary: 'Read a segment', description: 'Viewer or above.', params: segmentParam, response: { 200: segmentSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readSegmentRow(ctx, database, request.params.segmentId);
      },
    );

    app.patch(
      `${base}/:segmentId`,
      {
        schema: {
          tags,
          summary: 'Change a segment',
          description: 'EM-068. Creator or Admin. Send what changes; `definition` replaces the whole of it. A sending that has started keeps the people it had; one that waits for its time, which `usedBy` names, does not, so a key changes those rules only with key sending on (`403 key_sending_disabled`).',
          params: segmentParam,
          body: z.object({ name: name.optional(), description: description.optional(), definition: definition.optional() }).refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one change.'),
          response: { 200: segmentSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return updateSegment(ctx, database, principal, request.params.segmentId, request.body);
      },
    );

    app.post(
      `${base}/:segmentId/duplicate`,
      { schema: { tags, summary: 'Copy a segment', description: 'EM-068. Creator or Admin.', params: segmentParam, response: { 201: segmentSchema, ...errorsFor(400, 401, 403, 404, 409) } } },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await duplicateSegment(ctx, database, request.params.segmentId));
      },
    );

    app.delete(
      `${base}/:segmentId`,
      {
        schema: {
          tags,
          summary: 'Delete a segment',
          description: 'EM-068. Creator or Admin. `409 segment_in_use` while a scheduled or held sending, or a flow, uses it. No contact changes.',
          params: segmentParam,
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await deleteSegment(ctx, database, request.params.segmentId);
        return { deleted: true as const };
      },
    );
  };
}
