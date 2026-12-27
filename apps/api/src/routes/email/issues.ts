import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText } from '@inlet/shared';
import { issueSlugSchema } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { CONTENT_BODY_LIMIT } from '../../services/email/content.js';
import { correctWebPage, createIssue, deleteIssue, findIssue, listIssues, publishOnWeb, readWebPage } from '../../services/email/issues.js';
import { duplicateSending, saveSending } from '../../services/email/sendings.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { bodyAsSchema, contentBodySchema, contentSchemaOut, presentContent } from './content.js';
import { pausedUntilSchema, presentSending, sendingFieldsSchema, sendingSchema, sendingStateSchema, sendingListedSchema } from './sendings.js';

/** Issues as they are written and published (Email Content and Newsletters 4). What is done with one is in `sendings.ts`, as for a campaign. */

const titleSchema = z.string().overwrite((text) => sanitizeText(text).replace(/\s+/g, ' ').trim()).min(1).max(200);
/** EM-470: its list, its sender, its brand and its stream are those of its newsletter. */
const issueFields = sendingFieldsSchema.omit({ stream: true, listId: true, senderId: true, senderName: true, brandId: true }).extend({
  slug: issueSlugSchema.optional().describe('Of its page, unique in the newsletter. Made of the title when left out. It changes until it was published or sent, and then stays, whatever becomes of the page.'),
  public: z.boolean().optional().describe('EM-466: whether it has a page. False, it is private: its page answers 404, now or once it is sent. It may change at any time.'),
});
const BODY_LIMIT = 2 * CONTENT_BODY_LIMIT;

export function emailIssueRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const database = '/email-databases/:databaseId';
    const tags = ['Email issues and campaigns'];
    const ofNewsletter = databaseIdParam.extend({ newsletterId: z.string().min(1).max(64) });
    const params = databaseIdParam.extend({ issueId: z.string().min(1).max(64) });
    const access = async (request: FastifyRequest<{ Params: { databaseId: string } }>, role: 'viewer' | 'creator' = 'creator') => {
      const principal = await requireManagementPrincipal(ctx, request);
      return { principal, ...(await requireEmailDatabase(ctx.db, principal, request.params.databaseId, role)) };
    };

    app.get(
      `${database}/newsletters/:newsletterId/issues`,
      {
        schema: {
          tags, summary: 'List the issues of a newsletter', description: 'EM-478. Viewer or above. Newest first, without what is written of each. Those that were deleted once sent are listed apart, with `archived=true`, for their reports.', params: ofNewsletter,
          querystring: z.object({ state: sendingStateSchema.optional(), search: z.string().max(200).optional().describe('In the title.'), archived: z.enum(['true', 'false']).default('false').transform((text) => text === 'true'), cursor: z.string().max(2_000).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
          response: {
            200: z.object({
              issues: z.array(sendingListedSchema),
              nextCursor: z.string().nullable(),
            }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const { database: row } = await access(request, 'viewer');
        const { cursor, limit, ...filter } = request.query;
        return listIssues(ctx, row, request.params.newsletterId, filter, { cursor, limit });
      },
    );

    app.post(
      `${database}/newsletters/:newsletterId/issues`,
      {
        bodyLimit: BODY_LIMIT,
        schema: {
          tags, summary: 'Write an issue',
          description: 'EM-470. Creator or Admin. A draft, which nothing sends until somebody does. `name` is its title. It goes to the subscribers of its newsletter, narrowed by `audience` when you want, and takes its sender, its brand and its timezone. `templateId` gives it the content of a template (EM-422).',
          params: ofNewsletter, querystring: bodyAsSchema,
          body: issueFields.extend({ name: titleSchema, templateId: z.string().min(1).max(64).optional() }).refine((body) => body.templateId === undefined || body.content === undefined, { path: ['content'], message: 'The template gives it: leave this out.' }),
          response: { 201: sendingSchema, ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request, reply) => {
        const { principal, database: row } = await access(request);
        return reply.code(201).send(await presentSending(ctx, row, await createIssue(ctx, row, principal, request.params.newsletterId, request.body), request.query.body));
      },
    );

    app.get(
      `${database}/issues/:issueId`,
      { schema: { tags, summary: 'Read an issue', description: 'Viewer or above. What is written, its state and why, its waves, and its page. Its list, its sender and its brand are those its newsletter has now.', params, querystring: bodyAsSchema, response: { 200: sendingSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { database: row } = await access(request, 'viewer');
        return presentSending(ctx, row, await findIssue(ctx.db, row.id, request.params.issueId), request.query.body);
      },
    );

    app.patch(
      `${database}/issues/:issueId`,
      {
        bodyLimit: BODY_LIMIT,
        schema: {
          tags, summary: 'Save an issue',
          description: 'EM-405, EM-472. Creator or Admin. As a campaign is saved: send only what changes, each field whole, with the `revision` you read. `public` changes at any time and at once; `slug` until it was published or sent. The list, the sender, the brand and the timezone are changed on the newsletter.',
          params, querystring: bodyAsSchema, body: issueFields.extend({ revision: z.int().min(0), name: titleSchema.optional(), pausedUntil: pausedUntilSchema.optional() }), response: { 200: sendingSchema, ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request) => {
        const { principal, database: row } = await access(request);
        const { id } = await findIssue(ctx.db, row.id, request.params.issueId);
        const { revision, ...change } = request.body;
        return presentSending(ctx, row, await saveSending(ctx, row, principal, id, revision, change), request.query.body);
      },
    );

    app.delete(
      `${database}/issues/:issueId`,
      {
        schema: {
          tags, summary: 'Delete an issue',
          description: 'EM-477. Creator or Admin. While none of its messages has left, it is deleted. Once it was sent it leaves the archive, its page answers 404, and its report stays: `deleted` is false. `report=true` deletes that too, with all that follows it (EM-218), and takes an Admin. `sending_state_conflict` while it is under way.',
          params, querystring: z.object({ report: z.enum(['true', 'false']).default('false').transform((text) => text === 'true') }), response: { 200: z.object({ deleted: z.boolean().describe('False: its report is kept.'), followUps: z.int().describe('How many were deleted with it.') }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database: row } = await access(request);
        return deleteIssue(ctx, row, principal, request.params.issueId, request.query.report);
      },
    );

    app.post(
      `${database}/issues/:issueId/duplicate`,
      { schema: { tags, summary: 'Copy an issue', description: 'EM-477. Creator or Admin. A draft with its editions and settings, an address of its own and none of its results, from any state.', params, response: { 201: sendingSchema, ...errorsFor(401, 403, 404) } } },
      async (request, reply) => {
        const { principal, database: row } = await access(request);
        const { id } = await findIssue(ctx.db, row.id, request.params.issueId);
        return reply.code(201).send(await presentSending(ctx, row, await duplicateSending(ctx, row, principal, id)));
      },
    );

    app.post(
      `${database}/issues/:issueId/publish-web`,
      {
        schema: {
          tags, summary: 'Publish an issue on the web without sending it',
          description: 'EM-476. Creator or Admin, and a key, since no message leaves. As it is written, or as it is scheduled. It can still be sent; its page then shows what was sent. `content_invalid` when an edition cannot be shown, `sending_state_conflict` for one that is private or on the web already.',
          params, body: z.strictObject({ revision: z.int().min(0) }), response: { 200: sendingSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database: row } = await access(request);
        return presentSending(ctx, row, await publishOnWeb(ctx, row, principal, request.params.issueId, request.body.revision));
      },
    );

    app.get(
      `${database}/issues/:issueId/web-page`,
      {
        schema: {
          tags, summary: 'Read the text of the page of an issue',
          description: 'EM-472. Viewer or above. What its public page says, corrections included: a new correction begins there, since `content` replaces every language. `sending_state_conflict` for one that has no public page.',
          params, querystring: bodyAsSchema,
          response: { 200: z.object({ title: z.string(), content: contentSchemaOut, correctedAt: z.date().nullable(), revision: z.int().describe('Send it back with the correction.') }), ...errorsFor(401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { database: row } = await access(request, 'viewer');
        const page = await readWebPage(ctx, row, request.params.issueId);
        return { ...page, content: presentContent(page.content, request.query.body) };
      },
    );

    app.patch(
      `${database}/issues/:issueId/web-page`,
      {
        bodyLimit: BODY_LIMIT,
        schema: {
          tags, summary: 'Correct the page of an issue',
          description: 'EM-472. Creator or Admin. The text of its public page, its feed and the archive, and nothing that was sent; the page says when. `content` replaces every language.',
          params, querystring: bodyAsSchema, body: z.strictObject({ revision: z.int().min(0), title: titleSchema.optional(), content: contentBodySchema.optional() }).refine(({ title, content }) => title !== undefined || content !== undefined, 'Send a title or a content.'), response: { 200: sendingSchema, ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request) => {
        const { principal, database: row } = await access(request);
        const { revision, ...correction } = request.body;
        return presentSending(ctx, row, await correctWebPage(ctx, row, principal, request.params.issueId, revision, correction), request.query.body);
      },
    );
  };
}
