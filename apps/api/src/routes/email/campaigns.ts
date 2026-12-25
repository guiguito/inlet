import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { createCampaign, findCampaign, previewAudience } from '../../services/email/campaigns.js';
import { rangeFields, readRange } from '../../services/email/days.js';
import { CONTENT_BODY_LIMIT } from '../../services/email/content.js';
import { archiveSending, deleteSending, duplicateSending, listSendings, saveSending } from '../../services/email/sendings.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { contactSchema } from './contacts.js';
import { bodyAsSchema } from './content.js';
import { audienceCountSchema, pausedUntilSchema, presentSending, sendingFieldsSchema, sendingSchema, sendingStateSchema, sendingListedSchema } from './sendings.js';

/** Campaigns as they are written (Email Campaigns 4). What is done with one is in `sendings.ts`, for issues too. */

const nameSchema = z.string().overwrite((text) => sanitizeText(text).replace(/\s+/g, ' ').trim()).min(1).max(200);
const share = z.number().min(0).max(1);
/** Two versions of a content, each in every language. */
const BODY_LIMIT = 2 * CONTENT_BODY_LIMIT;

export function emailCampaignRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/campaigns';
    const tags = ['Email issues and campaigns'];
    const params = databaseIdParam.extend({ campaignId: z.string().min(1).max(64) });
    const access = async (request: FastifyRequest<{ Params: { databaseId: string } }>, role: 'viewer' | 'creator' = 'creator') => {
      const principal = await requireManagementPrincipal(ctx, request);
      return { principal, ...(await requireEmailDatabase(ctx.db, principal, request.params.databaseId, role)) };
    };

    app.get(
      base,
      {
        schema: {
          tags, summary: 'List campaigns', description: 'EM-672. Viewer or above. Newest first, with what each did and without what is written of it. Those that are archived are listed apart.', params: databaseIdParam,
          querystring: z.object({ state: sendingStateSchema.optional(), listId: z.string().max(64).optional(), search: z.string().max(200).optional().describe('In the name.'), archived: z.enum(['true', 'false']).default('false').transform((text) => text === 'true'), from: rangeFields.from.describe('With `to`: those that began in these days, are to begin in them, or, of a draft, were made in them. In the timezone of the email database.'), to: rangeFields.to, cursor: z.string().max(2_000).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
          response: { 200: z.object({ campaigns: z.array(sendingListedSchema), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { database } = await access(request, 'viewer');
        const { cursor, limit, from, to, ...filter } = request.query;
        const period = from === undefined && to === undefined ? undefined : readRange({ from, to }, database, ctx.now());
        const { sendings, nextCursor } = await listSendings(ctx, database, 'campaign', { ...filter, period }, { cursor, limit });
        return { campaigns: sendings, nextCursor };
      },
    );

    app.post(
      base,
      {
        bodyLimit: BODY_LIMIT,
        schema: {
          tags, summary: 'Create a campaign',
          description: 'EM-600 to EM-602. Creator or Admin. A draft, which nothing sends until somebody does. A marketing one goes to the subscribers of its list, a service one to people whatever their lists. `templateId` gives it the content of a template (EM-422), published if it was. Lists may be named by their key, and are kept by their ID.',
          params: databaseIdParam, querystring: bodyAsSchema,
          body: sendingFieldsSchema.extend({ name: nameSchema, templateId: z.string().min(1).max(64).optional() }).refine((body) => body.templateId === undefined || body.content === undefined, { path: ['content'], message: 'The template gives it: leave this out.' }),
          response: { 201: sendingSchema, ...errorsFor(400, 401, 403, 404, 413) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request);
        return reply.code(201).send(await presentSending(ctx, database, await createCampaign(ctx, database, principal, request.body), request.query.body));
      },
    );

    app.get(
      `${base}/:campaignId`,
      { schema: { tags, summary: 'Read a campaign', description: 'Viewer or above. What is written, its state and why, and its waves. `GET /reports/campaign/{campaignId}` has its figures.', params, querystring: bodyAsSchema, response: { 200: sendingSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { database } = await access(request, 'viewer');
        return presentSending(ctx, database, await findCampaign(ctx, database.id, request.params.campaignId), request.query.body);
      },
    );

    app.patch(
      `${base}/:campaignId`,
      {
        bodyLimit: BODY_LIMIT,
        schema: {
          tags, summary: 'Save a campaign',
          description: 'EM-405, EM-472, EM-604. Creator or Admin. Send only what changes, each field whole, with the `revision` you read. A draft with problems is saved, and pre-flight names them. `stale_revision` when somebody saved since: nothing is changed. One that is scheduled or held keeps the version it has until it is updated. One that has started takes `plan`, `guard` and `pausedUntil`, and the rest is refused by name. An exemption from the frequency cap (`capExempt`) goes when anybody but a signed-in Admin changes `content`, `test`, `audience` or `listId`.',
          params, querystring: bodyAsSchema, body: sendingFieldsSchema.extend({ revision: z.int().min(0), name: nameSchema.optional(), pausedUntil: pausedUntilSchema.optional() }), response: { 200: sendingSchema, ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request);
        const { id } = await findCampaign(ctx, database.id, request.params.campaignId);
        const { revision, ...change } = request.body;
        return presentSending(ctx, database, await saveSending(ctx, database, principal, id, revision, change), request.query.body);
      },
    );

    app.delete(
      `${base}/:campaignId`,
      { schema: { tags, summary: 'Delete a campaign', description: 'EM-605. Creator or Admin while none of its messages has left. Once it is over, an Admin, with its report; its messages stay in the log. All that follows it is deleted with it (EM-218), and the answer says how many: `followUps` of the campaign says it before. `sending_state_conflict` while it or one of them is under way, and for a follow-up that was sent, which is deleted with the first one.', params, response: { 200: z.object({ deleted: z.literal(true), followUps: z.int() }), ...errorsFor(401, 403, 404, 409) } } },
      async (request) => {
        const { principal, database } = await access(request);
        const { id } = await findCampaign(ctx, database.id, request.params.campaignId);
        return { deleted: true as const, followUps: await deleteSending(ctx, database, principal, id) };
      },
    );

    app.post(
      `${base}/:campaignId/audience`,
      {
        schema: {
          tags, summary: 'Count who a campaign would reach',
          description: 'EM-601. Viewer or above. As it is saved, or with the changes sent here, which are not saved: how many, who is left out and why, the languages they read, and the 25 newest. EM-626: `compare` says how many people the comparison with a holdout needs.',
          params, body: sendingFieldsSchema.pick({ stream: true, listId: true, audience: true, holdoutPercent: true, capExempt: true }).extend({ compare: z.strictObject({ from: share, to: share }).refine(({ from, to }) => from !== to, { path: ['to'], message: 'Give two shares that differ.' }).optional().describe('The share of people who would reach the goal by themselves, and the one you hope for: 0.1 and 0.12.') }), response: { 200: audienceCountSchema.extend({ contacts: z.array(contactSchema), comparison: z.object({ needed: z.int().describe('In each group, for the difference to be seen four times in five.'), receiving: z.int(), heldOut: z.int(), enough: z.boolean().describe('The smaller group has as many.') }).nullable().describe('EM-626: with `compare`.') }), ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const { database } = await access(request, 'viewer');
        const { compare, ...changes } = request.body;
        return previewAudience(ctx, database, await findCampaign(ctx, database.id, request.params.campaignId), changes, compare);
      },
    );

    app.post(
      `${base}/:campaignId/duplicate`,
      { schema: { tags, summary: 'Copy a campaign', description: 'EM-605. Creator or Admin. A draft with all its settings and none of its results, from any state.', params, response: { 201: sendingSchema, ...errorsFor(401, 403, 404) } } },
      async (request, reply) => {
        const { principal, database } = await access(request);
        const { id } = await findCampaign(ctx, database.id, request.params.campaignId);
        return reply.code(201).send(await presentSending(ctx, database, await duplicateSending(ctx, database, principal, id)));
      },
    );

    app.post(
      `${base}/:campaignId/archive`,
      { schema: { tags, summary: 'Archive a campaign that is over', description: 'EM-605. Creator or Admin. Out of the list, with its report kept. `archived: false` brings it back.', params, body: z.object({ archived: z.boolean().default(true) }), response: { 200: sendingSchema, ...errorsFor(400, 401, 403, 404, 409) } } },
      async (request) => {
        const { database } = await access(request);
        const { id } = await findCampaign(ctx, database.id, request.params.campaignId);
        return presentSending(ctx, database, await archiveSending(ctx, database, id, request.body.archived));
      },
    );
  };
}
