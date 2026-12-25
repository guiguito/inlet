import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { BRANDING_LIMITS, EMBEDDING_MODES, originSchema, sanitizeText } from '@inlet/shared';
import {
  languageSchema, newsletterAsksPatchSchema, newsletterAsksSchema, newsletterPagesPatchSchema, newsletterPagesSchema, newsletterSlugSchema, newsletterWordsByLanguageSchema, newsletterWordsSchema, timezoneSchema,
} from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { createNewsletter, deleteNewsletter, listNewsletters, newsletterImpact, proposeSlug, readNewsletter, saveNewsletter } from '../../services/email/newsletters.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Newsletters (EM-460, Email Content and Newsletters 4). Their issues are in `issues.ts`, and their public pages are not under `/v1`. */

const nameSchema = z.string().overwrite((text) => sanitizeText(text).replace(/\s+/g, ' ').trim()).min(1).max(200);
const PAGES = 'What is on: the pages `subscribe`, `archive`, `reader` and `feed`; on the subscribe page `latestIssues` and `readerCount`; on the reader `subscribeButton`, `middleCard`, `endCard`, `shareBar` and `ownButton`; and `noindex`, which asks search engines to leave them out. All on when a newsletter is created but `readerCount`, `ownButton` and `noindex`.';
const ASKS = 'What the form asks beside the address: `firstName`, on when a newsletter is created, `language`, and `trackingConsent`, a box that starts empty (EM-463).';
const WORDS = 'EM-454: your own words, by language: `headline`, `description`, `formButton`, `trackingConsent`, `subscribeButton`, `middleCard` and `endCard` (`title`, `text`, `button`), `shareBar`, `ownButton` (`label`, `url`). Inlet’s own are shown for what is left out.';

const newsletterSchema = z.object({
  id: z.string().describe('Prefixed nwl_.'),
  listId: z.string().describe('Its own list: who is on it reads this newsletter. Its confirmation message, double opt-in and people are there.'),
  name: z.string(),
  slug: z.string(),
  address: z.string().describe('Of its subscribe page.'),
  formerSlugs: z.array(z.string()).describe('They redirect to the present one until another newsletter takes them.'),
  description: z.string(),
  senderId: z.string().nullable().describe('Null: the default sender of the marketing stream.'),
  brandId: z.string().nullable().describe('Null: that of its sender.'),
  timezone: z.string().describe('In which its issues are scheduled.'),
  defaultLanguage: z.string(),
  languages: z.array(z.string()).describe('The default one first.'),
  words: z.record(z.string(), newsletterWordsSchema).describe(WORDS),
  pages: newsletterPagesSchema.describe(PAGES),
  asks: newsletterAsksSchema.describe(ASKS),
  embedding: z.enum(EMBEDDING_MODES).describe('EM-461: who may show the form in a frame.'),
  embedOrigins: z.array(z.string()),
  frequencyCap: z.boolean().describe('EM-474: whether its issues count toward the frequency cap of the email database, and skip whoever is over it.'),
  quietHours: z.boolean().describe('EM-474: whether its issues wait for the end of the quiet hours.'),
  doubleOptIn: z.boolean().describe('Of its list, where it is changed.'),
  readers: z.object({ subscribed: z.int(), pending: z.int(), unsubscribed: z.int() }),
  issues: z.int().describe('Without those that were deleted from the archive.'),
  revision: z.int().describe('EM-405: send it back with a save.'),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const fields = {
  slug: newsletterSlugSchema.optional().describe('Of `/n/{slug}`, unique in the deployment. Made of the name when left out. Changed, the former one redirects until another newsletter takes it.'),
  description: z.string().overwrite((text) => sanitizeText(text).trim()).max(2_000).optional(),
  senderId: z.string().min(1).max(64).nullable().optional(),
  brandId: z.string().min(1).max(64).nullable().optional(),
  timezone: timezoneSchema.optional().describe('That of the email database when left out.'),
  defaultLanguage: languageSchema.optional().describe('That of the email database when left out.'),
  languages: z.array(languageSchema).max(50).optional().describe('The default one is always among them.'),
  words: newsletterWordsByLanguageSchema.optional().describe(`${WORDS} Replaces them all.`),
  pages: newsletterPagesPatchSchema.optional().describe(`${PAGES} Send only the switches that change.`),
  asks: newsletterAsksPatchSchema.optional().describe(`${ASKS} Send only the switches that change.`),
  embedding: z.enum(EMBEDDING_MODES).optional(),
  embedOrigins: z.array(originSchema).max(BRANDING_LIMITS.allowedOriginsMax).optional().describe('For `listed`.'),
  frequencyCap: z.boolean().optional(),
  quietHours: z.boolean().optional(),
};

export function emailNewsletterRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/newsletters';
    const tags = ['Email newsletters'];
    const params = databaseIdParam.extend({ newsletterId: z.string().min(1).max(64) });
    const access = async (request: FastifyRequest<{ Params: { databaseId: string } }>, role: 'viewer' | 'creator' | 'admin') => {
      const principal = await requireManagementPrincipal(ctx, request);
      return { principal, ...(await requireEmailDatabase(ctx.db, principal, request.params.databaseId, role)) };
    };

    app.get(
      base,
      { schema: { tags, summary: 'List the newsletters', description: 'EM-460. Viewer or above. All of them, by name, with how many read each.', params: databaseIdParam, response: { 200: z.object({ newsletters: z.array(newsletterSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ newsletters: await listNewsletters(ctx, (await access(request, 'viewer')).database) }),
    );

    app.post(
      base,
      {
        schema: {
          tags, summary: 'Create a newsletter',
          description: 'EM-460. Creator or Admin. With its own list, public and with double opt-in, and its pages on. `name_conflict` when a newsletter of the deployment has the address you ask for, `email_limit_reached` at the most newsletters or lists a database holds.',
          params: databaseIdParam, body: z.strictObject({ ...fields, name: nameSchema }), response: { 201: newsletterSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => reply.code(201).send(await createNewsletter(ctx, (await access(request, 'creator')).database, request.body)),
    );

    app.get(
      `${base}/free-slug`,
      { schema: { tags, summary: 'Propose an address for a newsletter', description: 'EM-460. Creator or Admin. Made of its name, and free now: nothing keeps it for you.', params: databaseIdParam, querystring: z.object({ name: nameSchema }), response: { 200: z.object({ slug: z.string() }), ...errorsFor(400, 401, 403, 404) } } },
      async (request) => {
        await access(request, 'creator');
        return { slug: await proposeSlug(ctx.db, request.query.name) };
      },
    );

    app.get(
      `${base}/:newsletterId`,
      { schema: { tags, summary: 'Read a newsletter', description: 'Viewer or above.', params, response: { 200: newsletterSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => readNewsletter(ctx, (await access(request, 'viewer')).database, request.params.newsletterId),
    );

    app.patch(
      `${base}/:newsletterId`,
      {
        schema: {
          tags, summary: 'Save a newsletter',
          description: 'EM-460, EM-453. Creator or Admin. Send only what changes, with the `revision` you read: `stale_revision` when somebody saved since. Its pages change at once. An issue that is scheduled or being sent keeps the sender, the brand, the language, the cap and the quiet hours it began with, and one that is scheduled says `updateAvailable`. Another timezone moves nothing that is scheduled. Its list takes its name, its description and its sender; what is scheduled leaves under the former name. A key switches `frequencyCap` and `quietHours` on, and never off (`403 insufficient_scope`).',
          params, body: z.strictObject({ ...fields, name: nameSchema.optional(), revision: z.int().min(0) }), response: { 200: newsletterSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        const { revision, ...patch } = request.body;
        return saveNewsletter(ctx, database, principal, request.params.newsletterId, revision, patch);
      },
    );

    app.get(
      `${base}/:newsletterId/deletion-impact`,
      {
        schema: {
          tags, summary: 'What deleting a newsletter would remove', description: 'EM-037, EM-460. Admin.', params,
          response: { 200: z.object({ name: z.string().describe('To be repeated.'), readers: newsletterSchema.shape.readers, issues: z.int(), reports: z.int().describe('Of its issues, those that were sent, whose reports go too.'), usedBy: z.int().describe('Above 0 it is refused with `list_in_use`.'), notice: z.string() }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => newsletterImpact(ctx, (await access(request, 'admin')).database, request.params.newsletterId),
    );

    app.delete(
      `${base}/:newsletterId`,
      {
        schema: {
          tags, summary: 'Delete a newsletter',
          description: 'EM-460, EM-037. Admin, with `confirm` set to its exact name (`400 confirmation_mismatch` otherwise). Its public pages disappear at once, and its list, its issues and their reports go with it. `409 list_in_use` while one of its issues, or a campaign to its list, is scheduled, held, being sent or paused.',
          params, querystring: z.object({ confirm: z.string().max(400).describe('The exact name of the newsletter.') }), response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        await deleteNewsletter(ctx, database, principal, request.params.newsletterId, request.query.confirm);
        return { deleted: true as const };
      },
    );
  };
}
