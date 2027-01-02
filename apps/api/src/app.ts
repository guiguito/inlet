import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DrizzleQueryError } from 'drizzle-orm';
import { stdSerializers } from 'pino';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  createJsonSchemaTransform,
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { LIMITS, statusForErrorCode, type ErrorCode, type ErrorDetail } from '@inlet/shared';
import {
  frameHeaders,
  hostedFormStyle,
  resolveSlug,
  type ResolvedHostedForm,
} from './services/hosted-forms.js';
import type { AppContext } from './context.js';
import { PLATFORM_CEILING } from './env.js';
import { ApiError } from './lib/errors.js';
import { addressNetwork } from './lib/ip.js';
import { readSessionCookie } from './lib/session.js';
import { bearerToken } from './services/principal.js';
import { authRoutes } from './routes/auth.js';
import { clientRoutes } from './routes/client.js';
import {
  databaseRoutes,
  hostedFormRoutes,
  slackNotificationRoutes,
} from './routes/databases.js';
import { hostedRoutes } from './routes/hosted.js';
import { memberRoutes } from './routes/members.js';
import { crashRoutes } from './routes/crashes.js';
import { crashReadRoutes } from './routes/crash-reads.js';
import { analyticsRoutes } from './routes/analytics.js';
import { analyticsEventRoutes } from './routes/analytics-events.js';
import { analyticsOverviewRoutes } from './routes/analytics-overview.js';
import { analyticsStorageRoutes } from './routes/analytics-storage.js';
import { analyticsProfileRoutes } from './routes/analytics-profiles.js';
import { analyticsFunnelRoutes } from './routes/analytics-funnels.js';
import { analyticsCohortRoutes } from './routes/analytics-cohorts.js';
import { analyticsExportRoutes } from './routes/analytics-export.js';
import { configRoutes } from './routes/config.js';
import { experimentRoutes } from './routes/experiments.js';
import { configDraftRoutes } from './routes/config-draft.js';
import { configPublishRoutes } from './routes/config-publish.js';
import { configFetchRoutes } from './routes/config-fetch.js';
import { emailBrandRoutes } from './routes/email/brands.js';
import { emailContentRoutes } from './routes/email/content.js';
import { emailContactRoutes } from './routes/email/contacts.js';
import { emailDatabaseRoutes } from './routes/email/databases.js';
import { emailListRoutes } from './routes/email/lists.js';
import { emailSuppressionRoutes } from './routes/email/suppressions.js';
import { emailCustomEventRoutes } from './routes/email/custom-events.js';
import { emailCalendarRoutes } from './routes/email/calendar.js';
import { emailCampaignRoutes } from './routes/email/campaigns.js';
import { emailIssueRoutes } from './routes/email/issues.js';
import { emailNewsletterRoutes } from './routes/email/newsletters.js';
import { emailSegmentRoutes } from './routes/email/segments.js';
import { emailSendingRoutes } from './routes/email/sendings.js';
import { emailBulkRoutes } from './routes/email/bulk.js';
import { emailHeldRoutes } from './routes/email/held.js';
import { emailExportRoutes } from './routes/email/exports.js';
import { emailImportRoutes } from './routes/email/imports.js';
import { emailMediaRoutes, publicMediaRoute } from './routes/email/media.js';
import { emailTemplateRoutes } from './routes/email/templates.js';
import { emailConnectionRoutes } from './routes/email/connections.js';
import { emailDomainRoutes } from './routes/email/domains.js';
import { emailReceivingDomainRoutes } from './routes/email/receiving-domains.js';
import { emailMessageRoutes } from './routes/email/messages.js';
import { emailProviderEventRoutes } from './routes/email/provider-events.js';
import { emailWebhookRoutes } from './routes/email/webhooks.js';
import { emailReportRoutes } from './routes/email/reports.js';
import { emailDeliverabilityRoutes } from './routes/email/deliverability.js';
import { newsletterRoutes } from './public-email/newsletter-routes.js';
import { supportClientRoutes } from './routes/support/client.js';
import { supportContextRoutes } from './routes/support/context.js';
import { supportConversationRoutes } from './routes/support/conversations.js';
import { supportDatabaseRoutes } from './routes/support/databases.js';
import { supportLibraryRoutes } from './routes/support/library.js';
import { supportReportRoutes } from './routes/support/reports.js';
import { supportWebhookRoutes } from './routes/support/webhooks.js';
import { ratingRoutes } from './public-email/rating.js';
import { publicEmailRoutes } from './public-email/routes.js';
import { linkDomainAnswerRoute, onlyLinksOnLinkDomains } from './public-email/link-domain.js';
import { LINK_PATHS } from './services/email/link-domain.js';
import { erasureRoutes } from './routes/erasures.js';
import { requireAnalyticsDatabase, requireConfigDatabase, requireCrashDatabase, requireEmailDatabase, requireSupportDatabase } from './services/access.js';
import { heldDatabases } from './services/email/hold.js';
import { mcpRoutes } from './routes/mcp.js';
import { projectRoutes } from './routes/projects.js';
import { userTokenRoutes } from './routes/user-tokens.js';
import { attachmentRoutes, submissionRoutes } from './routes/submissions.js';
import { openapiDocument } from './openapi.js';

/**
 * Builds the HTTP application.
 *
 * Takes its context as an argument rather than reading module state, so the
 * integration suite can run the real app against its own database and bucket.
 */
export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    // AN-019, CR-015: one request serializer for every route.
    loggerInstance: ctx.log.child({}, { serializers: { req: serializeRequest, err: serializeError } }),
    // FR-062C: the deployment decides which proxies may report the client address. A hop count is
    // given as a function: Fastify 5.12 takes a number and then trusts nobody.
    trustProxy: hopsOrList(ctx.env.trustProxy),
    bodyLimit: 1024 * 1024,
    // Remote Config RC-010: a parameter key of up to 128 characters is a path segment of the
    // draft routes; the router's default of 100 would answer 414 before the route is reached. The
    // token of a public email link has 236 (EM-042), and more when a mail program glues words to it.
    routerOptions: { maxParamLength: 8_192 },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(cookie, { secret: ctx.env.INLET_SESSION_SECRET, hook: 'onRequest' });

  await app.register(multipart, {
    limits: {
      // One image per request, capped at the platform's per-file limit so an
      // oversized upload is refused while streaming rather than after buffering.
      files: 1,
      fields: 4,
      fileSize: LIMITS.imageMaxSourceBytes,
    },
  });

  // FR-088: non-configurable security rate limits. Per-route overrides tighten the
  // public operations; this is the global ceiling.
  if (!ctx.env.INLET_DISABLE_RATE_LIMITS) {
    await app.register(rateLimit, {
      global: true,
      max: PLATFORM_CEILING,
      timeWindow: '1 minute',
      // A project credential identifies a server-to-server integrator better than an
      // IP does, and a session a member better than the address of their office, where
      // everybody's inbox asks every four seconds (Customer Support 9.4). Nothing here is
      // looked up: an invented key counts of its own until its route refuses it, so a route
      // that refuses nobody counts by address (`perAddress` of lib/rate-limit.ts). A session is
      // told by the signature of its cookie: one that has ended keeps its allowance, and
      // reaches nothing. It counts for the ceiling alone, and for no tighter limit.
      keyGenerator: (request) => {
        const key = bearerToken(request);
        if (key) return `key:${key.slice(-16)}`;
        const session = request.routeOptions.config.rateLimit === undefined ? readSessionCookie(request) : null;
        return session ? `session:${session.slice(-16)}` : `ip:${addressNetwork(request.ip)}`;
      },
    });
  }

  onlyLinksOnLinkDomains(app, ctx.env.linkDomains);
  registerCrossOriginCollection(app);
  await registerDocs(app, ctx);
  registerErrorHandler(app);

  await app.register(
    async (v1) => {
      v1.get('/health', { schema: { hide: true } }, async () => {
        await ctx.db.execute('select 1');
        // FD-013: what this deployment serves. 'mcp' announces the Streamable HTTP endpoint at
        // /v1/mcp (FR-126). 'analytics' once the event store has been ready since start (FD-015,
        // UX Analytics 9.4), and still through a later outage: failing or shrinking the probe then
        // would restart the container, or make an SDK think the deployment lost the capability.
        // 'config' unconditionally: Remote Config needs no optional service (RC-049, FD-009).
        // 'email' likewise: an email database works on PostgreSQL alone (Email EM-002). And 'support' (Customer Support SU-002, SU-042).
        const capabilities = ['feedback', 'crash', 'mcp', 'config', 'email', 'support'];
        if (ctx.eventStore?.readySinceStart) capabilities.push('analytics');
        // Email PRD section 11: a restored deployment that nobody has released sends nothing, which a monitor should say.
        const held = await heldDatabases(ctx);
        return { status: 'ok', capabilities, ...held };
      });

      await v1.register(authRoutes(ctx), { prefix: '/auth' });
      await v1.register(projectRoutes(ctx), { prefix: '/projects' });
      // The proof of a user ID, for the client flows that take one (Foundations FD-036).
      await v1.register(userTokenRoutes(ctx), { prefix: '/projects' });
      await v1.register(databaseRoutes(ctx), { prefix: '/feedback-databases' });
      await v1.register(clientRoutes(ctx), { prefix: '/feedback-databases' });
      await v1.register(submissionRoutes(ctx), { prefix: '/feedback-databases' });
      await v1.register(attachmentRoutes(ctx), { prefix: '/attachments' });
      await v1.register(hostedFormRoutes(ctx), { prefix: '/feedback-databases' });
      await v1.register(slackNotificationRoutes(ctx), { prefix: '/feedback-databases' });
      await v1.register(hostedRoutes(ctx), { prefix: '/hosted' });
      await v1.register(memberRoutes(ctx));
      await v1.register(crashRoutes(ctx));
      await v1.register(crashReadRoutes(ctx));
      await v1.register(mcpRoutes(ctx, app));
      // The shared Slack settings plugin, a second time, for crash databases (CR-050).
      await v1.register(
        slackNotificationRoutes(ctx, async (principal, databaseId) => {
          const { database } = await requireCrashDatabase(ctx.db, principal, databaseId, 'creator');
          return { name: database.name };
        }),
        { prefix: '/crash-databases' },
      );
      // UX Analytics, Release 8: analytics databases (AN-001 to AN-005).
      await v1.register(analyticsRoutes(ctx));
      // The catalog, the Lexicon, filter values and trends (AN-050 to AN-069).
      await v1.register(analyticsEventRoutes(ctx));
      // The Overview (AN-140 to AN-144).
      await v1.register(analyticsOverviewRoutes(ctx));
      // Profiles and the Usage profile link of crash reports and submissions (AN-120 to AN-126, AN-154).
      await v1.register(analyticsProfileRoutes(ctx));
      // Settings → Storage and data health (AN-160 to AN-169).
      await v1.register(analyticsStorageRoutes(ctx));
      // Saved funnels, runs and the drill-down (AN-080 to AN-089).
      await v1.register(analyticsFunnelRoutes(ctx));
      // Saved cohorts and runs (AN-100 to AN-109).
      await v1.register(analyticsCohortRoutes(ctx));
      // Experiments (Release 15): EX-001 to EX-006, EX-060 to EX-063, EX-071.
      await v1.register(experimentRoutes(ctx));
      // The event export (AN-210) and the project's erasure of an installation or user ID (FD-033, AN-183 to AN-185).
      await v1.register(analyticsExportRoutes(ctx));
      await v1.register(erasureRoutes(ctx));
      // And a third time for analytics databases (AN-190). Their messages announce data-health
      // incidents and experiments, and carry no content, so `contentLevel` is stored like any database's and never read for them.
      await v1.register(
        slackNotificationRoutes(ctx, async (principal, databaseId) => {
          const { database } = await requireAnalyticsDatabase(ctx.db, principal, databaseId, 'creator');
          return { name: database.name };
        }),
        { prefix: '/analytics-databases' },
      );
      // Remote Config, Release 9: config databases (RC-001 to RC-004).
      await v1.register(configRoutes(ctx));
      await v1.register(configDraftRoutes(ctx));
      await v1.register(configPublishRoutes(ctx));
      // The fetch, preview and reach (RC-040 to RC-049, RC-060, RC-070 to RC-072).
      await v1.register(configFetchRoutes(ctx));
      // And a fourth time for config databases (RC-080). Their messages carry no content, so
      // `contentLevel` is stored like any database's and never read for them.
      await v1.register(
        slackNotificationRoutes(ctx, async (principal, databaseId) => {
          const { database } = await requireConfigDatabase(ctx.db, principal, databaseId, 'creator');
          return { name: database.name };
        }),
        { prefix: '/config-databases' },
      );
      // Email, Release 10: email databases (EM-001 to EM-006, EM-120).
      await v1.register(emailDatabaseRoutes(ctx));
      // Contacts, lists with their subscriptions, and suppressions (EM-010 to EM-037, EM-050 to EM-057).
      await v1.register(emailContactRoutes(ctx));
      await v1.register(emailListRoutes(ctx));
      await v1.register(emailSuppressionRoutes(ctx));
      // Segments, what is done to many contacts at once, imports and exports (EM-060 to EM-068, EM-022, EM-017, EM-143).
      await v1.register(emailSegmentRoutes(ctx));
      await v1.register(emailBulkRoutes(ctx));
      await v1.register(emailHeldRoutes(ctx));
      await v1.register(emailImportRoutes(ctx));
      await v1.register(emailExportRoutes(ctx));
      // Content, templates, brands and media (EM-400 to EM-441).
      await v1.register(emailContentRoutes(ctx));
      await v1.register(emailTemplateRoutes(ctx));
      await v1.register(emailBrandRoutes(ctx));
      await v1.register(emailMediaRoutes(ctx));
      // Connections, streams and senders, messages and their log, and what providers report (EM-070 to EM-094, EM-200 to EM-235).
      await v1.register(emailConnectionRoutes(ctx));
      // Sending domains, the inspector and the link domain (EM-240 to EM-246, EM-273).
      await v1.register(emailDomainRoutes(ctx));
      await v1.register(emailReceivingDomainRoutes(ctx));
      await v1.register(emailMessageRoutes(ctx));
      await v1.register(emailProviderEventRoutes(ctx));
      // Outbound webhooks (EM-130 to EM-132, Foundations FD-034).
      await v1.register(emailWebhookRoutes(ctx));
      // Reports and the Overview, deliverability, sending limits and warm-up (EM-100 to EM-108, EM-260 to EM-272).
      await v1.register(emailReportRoutes(ctx));
      await v1.register(emailDeliverabilityRoutes(ctx));
      // Release 11: campaigns, and what is done with any sending (EM-600 to EM-606, EM-217, EM-440, EM-471).
      await v1.register(emailCustomEventRoutes(ctx));
      await v1.register(emailCampaignRoutes(ctx));
      await v1.register(emailCalendarRoutes(ctx));
      await v1.register(emailSendingRoutes(ctx));
      // Newsletters and their issues (EM-460, EM-470 to EM-478).
      await v1.register(emailNewsletterRoutes(ctx));
      await v1.register(emailIssueRoutes(ctx));
      // And a fifth time for email databases (EM-121). Their messages carry no content either (EM-122).
      await v1.register(
        slackNotificationRoutes(ctx, async (principal, databaseId) => {
          const { database } = await requireEmailDatabase(ctx.db, principal, databaseId, 'creator');
          return { name: database.name };
        }),
        { prefix: '/email-databases' },
      );
      // Customer Support, Release 13: support databases (SU-001 to SU-005).
      await v1.register(supportDatabaseRoutes(ctx));
      await v1.register(supportConversationRoutes(ctx));
      await v1.register(supportContextRoutes(ctx));
      await v1.register(supportLibraryRoutes(ctx));
      await v1.register(supportReportRoutes(ctx));
      await v1.register(supportWebhookRoutes(ctx));
      // What an application calls, with its public key and the proof of a person (SU-030 to SU-042).
      await v1.register(supportClientRoutes(ctx));
      // And a sixth time for support databases (Customer Support 6.10).
      await v1.register(
        slackNotificationRoutes(ctx, async (principal, databaseId) => {
          const { database } = await requireSupportDatabase(ctx.db, principal, databaseId, 'creator');
          return { name: database.name };
        }),
        { prefix: '/support-databases' },
      );
    },
    { prefix: '/v1' },
  );

  // The files messages show, at an address without a credential (EM-431).
  await app.register(publicMediaRoute(ctx));
  // The pages and the tracked links that messages lead to (EM-035, EM-040 to EM-046, EM-250 to EM-255).
  await app.register(publicEmailRoutes(ctx));
  // The question at the foot of an email of support (Customer Support SU-125).
  await app.register(ratingRoutes(ctx));
  // Newsletters: the subscribe page and its embed (EM-461, EM-462).
  await app.register(newsletterRoutes(ctx));
  await app.register(linkDomainAnswerRoute(ctx));
  await registerSpa(app, ctx);

  return app;
}

function hopsOrList(trust: boolean | number | string[]): boolean | string[] | ((address: string, hop: number) => boolean) {
  return typeof trust === 'number' ? (_address, hop) => hop < trust : trust;
}

/**
 * The request as it reaches the log (Foundations §12.2, CR-015, UX Analytics AN-019).
 *
 * Fastify's default serializer writes the full URL, the client address and its port. The
 * URL is replaced by the route pattern, so no installation, session or user ID in a path or
 * a query string reaches the log; the address and the port are left out on every route, so
 * that no ingest request's address is ever logged. A request that matched no route is
 * logged without its path for the same reason.
 *
 * Rejected: dropping the address on the ingest routes only. The feedback flow stores the
 * observed address with the submission anyway (FR-062C), so keeping it in the log bought an
 * operator nothing the submission does not already hold, at the cost of a second branch.
 */
export function serializeRequest(request: {
  method: string;
  routeOptions?: { url?: string };
}): { method: string; route: string } {
  return { method: request.method, route: request.routeOptions?.url ?? '(no route)' };
}

/**
 * An error as it reaches the log, from a route or a worker. A failed query names the query and what
 * PostgreSQL said, and not the values it was given: Drizzle puts them all in its message, and
 * PostgreSQL the whole row in `detail`, where an email address, a session or the signing secret of
 * an email database would be printed (Foundations 12.1, Email PRD section 11).
 */
export function serializeError(error: Error): object {
  if (error instanceof DrizzleQueryError) {
    const cause = error.cause && (serializeError(error.cause) as { message?: string });
    return { type: 'DrizzleQueryError', message: `Failed query: ${cause?.message ?? 'no answer'}`, query: error.query, cause, stack: error.stack?.split(error.message).at(-1) };
  }
  const { detail, where, internalQuery, ...rest } = stdSerializers.err(error) as Record<string, unknown>;
  return rest;
}

/** OpenAPI 3.1 generated from the same Zod schemas the routes validate against. */
async function registerDocs(app: FastifyInstance, ctx: AppContext): Promise<void> {
  await app.register(swagger, {
    openapi: openapiDocument(ctx.env.INLET_PUBLIC_URL),
    transform: createJsonSchemaTransform({ skipList: ['/v1/health'] }),
    transformObject: jsonSchemaTransformObject,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true },
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
}

/**
 * The collection surface a browser on another origin may reach (FD-015).
 *
 * Everything else in Inlet stays same-origin, which is what section 13 of DECISIONS.md
 * describes and why there is no CORS plugin here. This is the one exception, and FD-015
 * enumerates it in this one place: the health probe, crash ingest, the four feedback
 * collection routes, and, each for its own method (`CROSS_ORIGIN_BY_METHOD`), analytics ingest, the
 * config fetch and the client routes of support databases. The
 * browser adapters of `inlet-sdk` run on the integrator's own origin by definition, and send
 * an `authorization` header, which forces a preflight. Without this the preflight 404s and
 * the browser never sends anything at all.
 *
 * Widening this set is a change to the Foundations PRD first, and
 * `apps/api/test/integration/cors.test.ts` pins both halves of the boundary.
 *
 * Three details are load-bearing:
 *
 * The hook goes on the root instance, not in a scope around the routes. A preflight
 * matches no route — `OPTIONS` is never declared — so Fastify serves it from the 404
 * context, and that context is built from the *root* instance's hooks. A hook registered
 * inside an encapsulated child would never run for the request that needs it most.
 *
 * The path is matched on `request.url` rather than on the resolved route, for the same
 * reason: an unmatched preflight has no route to read.
 *
 * And the pattern is anchored and segment-counted rather than prefix-matched, so that
 * `/v1/feedback-databases/{id}/submissions` — the route that returns collected responses
 * — stays shut while `/v1/feedback-databases/{id}/form` opens.
 */
const CROSS_ORIGIN_COLLECTION = new RegExp(
  [
    '^/v1/(',
    'health',
    // Crash Reports (CR-010): one report, or a batch.
    '|crash-databases/[^/]+/reports(/batch)?',
    // Feedback Collection (FR-090 to FR-099A): the published form, an intent, an
    // attachment under that intent, and finalization.
    '|feedback-databases/[^/]+/(form|submission-intents(/[^/]+/(attachments(/[^/]+)?|submit))?)',
    ')$',
  ].join(''),
);

/**
 * Routes open for one method only, as FD-015 asks of analytics ingest (and, with Release 9,
 * the config fetch): the path alone would also open whatever another method does there.
 * A preflight is matched by the method it asks about.
 */
const CROSS_ORIGIN_BY_METHOD: { path: RegExp; method: string }[] = [
  // UX Analytics AN-010, section 7.1: the batch route, and nothing else under /analytics-databases.
  { path: /^\/v1\/analytics-databases\/[^/]+\/batch$/, method: 'POST' },
  // Remote Config RC-049, section 7.1: the fetch, and nothing else under /config-databases.
  { path: /^\/v1\/config-databases\/[^/]+\/fetch$/, method: 'POST' },
  // Customer Support SU-042, section 7.1: the client routes, and nothing else under /support-databases.
  { path: /^\/v1\/support-databases\/[^/]+\/client\/conversations$/, method: 'POST' },
  { path: /^\/v1\/support-databases\/[^/]+\/client\/conversations(\/[^/]+)?$/, method: 'GET' },
  { path: /^\/v1\/support-databases\/[^/]+\/client\/conversations\/[^/]+\/(messages|read|rating)$/, method: 'POST' },
  { path: /^\/v1\/support-databases\/[^/]+\/client\/uploads$/, method: 'POST' },
  { path: /^\/v1\/support-databases\/[^/]+\/client\/uploads\/[^/]+$/, method: 'DELETE' },
  { path: /^\/v1\/support-databases\/[^/]+\/client\/attachments\/[^/]+$/, method: 'GET' },
];

/** The methods a preflight may be told, or null when the request is not cross-origin at all. */
function crossOriginMethods(request: { url: string; method: string; headers: Record<string, string | string[] | undefined> }): string | null {
  const path = request.url.split('?')[0] ?? '';
  // DELETE is here for one route only: releasing a screenshot before submitting.
  if (CROSS_ORIGIN_COLLECTION.test(path)) return 'POST, GET, DELETE, OPTIONS';
  const asked = request.method === 'OPTIONS' ? String(request.headers['access-control-request-method'] ?? '').toUpperCase() : request.method;
  const open = CROSS_ORIGIN_BY_METHOD.find((entry) => entry.method === asked && entry.path.test(path));
  return open ? `${open.method}, OPTIONS` : null;
}

function registerCrossOriginCollection(app: FastifyInstance): void {
  app.addHook('onRequest', (request, reply, done) => {
    const methods = crossOriginMethods(request);
    if (methods === null) return done();

    /*
     * No `access-control-allow-credentials`, ever. That absence is the security property:
     * a browser will not attach the session cookie to these requests, so the management
     * session cannot be replayed from another origin. Ingest carries its own bearer
     * publishable key, which was always meant to travel in public code.
     */
    reply.header('access-control-allow-origin', '*');
    /*
     * CR-016: the SDK honours `Retry-After` on a 429. It is not a CORS-safelisted response
     * header, so without this a cross-origin client reads null and backs off on a guess
     * instead of on the number the server sent.
     */
    reply.header('access-control-expose-headers', 'retry-after');

    // Set before any handler runs, so a 401 or a 429 carries them too. A cross-origin
    // error response without them is an opaque network failure to `fetch`, and the SDK
    // would requeue for ever a report the server has already refused.
    if (request.method !== 'OPTIONS') return done();

    reply
      .header('access-control-allow-methods', methods)
      // Exactly what the modules send, and no more. A static list rather than an
      // echo of `access-control-request-headers`, so a client that adds a header gets a
      // clean preflight failure instead of a silently widened surface. The intent token
      // is the feedback module's, and the last two are the support module's proofs (SU-030).
      .header('access-control-allow-headers', 'authorization, content-type, x-inlet-intent-token, inlet-participant, inlet-user-token')
      .header('access-control-max-age', '86400')
      .code(204)
      .send();
  });
}

/**
 * One error handler for the whole API, so section 9.5's shape is produced in exactly
 * one place and no route formats its own errors.
 */
function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    // An analytics query whose client went away (AN-205, `clientGoneSignal`): nobody reads the
    // answer, and it is not a failure worth an error in the log.
    if ((error as Error).name === 'AbortError' && reply.raw.destroyed) {
      request.log.info('client closed the connection before its analytics query answered');
      return reply.code(499).send();
    }
    if (error instanceof ApiError) {
      // The event store down, warming up, or a query past its limit is an expected answer
      // (AN-005, AN-205), not a fault: at warn, without a stack, so an outage does not fill
      // the log with errors (release 8 hardening). Every other 5xx stays an error.
      if (EXPECTED_UNAVAILABILITY.has(error.code)) request.log.warn({ code: error.code }, error.message);
      else if (error.status >= 500) request.log.error({ err: error }, 'request failed');
      if (error.retryAfterSeconds !== undefined) reply.header('retry-after', String(error.retryAfterSeconds));
      return reply.code(error.status).send(error.toBody());
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      const details: ErrorDetail[] = error.validation.map((issue) => ({
        path: issue.instancePath.replace(/^\//, '').replaceAll('/', '.'),
        code: issue.keyword,
        message: issue.message ?? 'Invalid value.',
      }));
      return reply.code(400).send({
        error: {
          code: 'validation_failed',
          message: 'The request does not match the expected shape.',
          details,
        },
      });
    }

    if (isResponseSerializationError(error)) {
      request.log.error({ err: error, issues: error.cause.issues }, 'response did not serialize');
      return reply.code(500).send({
        error: { code: 'internal_error', message: 'The server produced an invalid response.' },
      });
    }

    // U+0000, in text or in jsonb: the one character PostgreSQL stores nowhere. A schema that keeps text
    // removes it (`sanitizeText`); in an ID, a search or a cursor it finds nothing, on every route.
    if (error instanceof DrizzleQueryError && ['22021', '22P05'].includes((error.cause as { code?: string } | undefined)?.code ?? '')) {
      return reply.code(400).send({ error: { code: 'validation_failed', message: 'The request holds a null character (U+0000), which stands in no text. Remove it.' } });
    }

    const mapped = mapFrameworkError(error as FastifyError);
    if (mapped) return reply.code(statusForErrorCode(mapped.code)).send({ error: mapped });

    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send({
      error: { code: 'internal_error', message: 'Something went wrong on our side.' },
    });
  });
}

/** The 503s that are answered by design; logged at warn by the error handler. */
const EXPECTED_UNAVAILABILITY: ReadonlySet<string> = new Set(['analytics_unavailable', 'analytics_busy', 'query_limit_exceeded', 'support_busy']);

/**
 * Fastify and plugin errors carry their own codes and statuses; map them into the
 * section 9.5 shape.
 *
 * The status fallback at the end matters: a plugin that throws a 4xx (the rate
 * limiter, for one) would otherwise be reported as an internal error, telling a
 * client to retry when it should back off.
 */
function mapFrameworkError(
  error: FastifyError,
): { code: ErrorCode; message: string } | null {
  switch (error.code) {
    case 'FST_ERR_CTP_EMPTY_JSON_BODY':
    case 'FST_ERR_CTP_INVALID_JSON_BODY':
      return { code: 'malformed_json', message: 'The request body is not valid JSON.' };
    case 'FST_ERR_CTP_BODY_TOO_LARGE':
      return { code: 'payload_too_large', message: 'The request body is too large.' };
    case 'FST_REQ_FILE_TOO_LARGE':
      return {
        code: 'file_too_large',
        message: `A file may be at most ${Math.floor(LIMITS.imageMaxSourceBytes / (1024 * 1024))} MB.`,
      };
    case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
      return {
        code: 'unsupported_media_type',
        message: 'That content type is not accepted on this endpoint.',
      };
    default:
      break;
  }

  const status = error.statusCode;
  if (status === undefined || status < 400 || status >= 500) return null;

  const byStatus: Record<number, ErrorCode> = {
    400: 'validation_failed',
    401: 'unauthenticated',
    403: 'forbidden',
    404: 'not_found',
    405: 'not_found',
    409: 'name_conflict',
    413: 'payload_too_large',
    415: 'unsupported_media_type',
    429: 'rate_limit_exceeded',
  };
  const code = byStatus[status];
  if (!code) return null;

  return {
    code,
    message:
      status === 429
        ? 'Too many requests. Wait a moment and try again.'
        : error.message || 'The request could not be completed.',
  };
}

/**
 * The hosted form page (FR-130, FR-135, FR-138).
 *
 * A route of its own rather than a fall-through to the single-page app, because two
 * things have to happen per slug before any HTML is sent: the framing headers the
 * operator chose, which a browser only honours on the document itself, and the
 * branding, injected so the first paint is already theirs.
 */
async function registerHostedPage(
  app: FastifyInstance,
  ctx: AppContext,
  root: string,
): Promise<void> {
  const shell = await readFile(path.join(root, 'index.html'), 'utf8');

  app.get<{ Params: { slug: string } }>(
    '/f/:slug',
    { schema: { hide: true } },
    async (request, reply) => {
      reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');

      let resolved;
      try {
        resolved = await resolveSlug(ctx, request.params.slug);
      } catch {
        // An unknown address still renders the page, which says so civilly rather
        // than showing a browser error. Framing is denied, since there is no
        // operator choice to honour.
        return reply
          .code(404)
          .header('content-security-policy', "frame-ancestors 'self'")
          .header('x-frame-options', 'SAMEORIGIN')
          .send(unbranded(shell).replace('<title>Inlet</title>', '<title>Form not found</title>'));
      }

      for (const [name, value] of Object.entries(frameHeaders(resolved.hosted))) {
        reply.header(name, value);
      }

      return reply.send(hostedShell(shell, resolved));
    },
  );
}

/**
 * Inlet's own mark and descriptor, removed from a hosted page (FR-144).
 *
 * The shell is the management interface's `index.html`, which carries a favicon
 * pointing at the Inlet mark and a meta description naming the product. Both reach a
 * respondent — the mark in the browser tab, the descriptor in every chat preview of a
 * shared link — so neither may survive into a page the operator shares as theirs.
 *
 * Matched by pattern rather than by literal because the bundler is free to rewrite an
 * asset href, and a hosted page that silently regained our favicon would look like a
 * build artefact rather than the requirement breach it is.
 */
function unbranded(shell: string): string {
  return shell
    .replace(/\s*<link\b[^>]*\brel="icon"[^>]*>/gi, '')
    .replace(/\s*<meta\b[^>]*\bname="description"[^>]*>/gi, '');
}

/**
 * The tab icon for a hosted page: the operator's logo, or nothing (FR-144).
 *
 * There is deliberately no fallback mark. Anything we ship in that slot is our brand
 * sitting on their form, which is the thing FR-144 forbids; an empty slot leaves the
 * browser's own blank-page glyph, which belongs to nobody.
 */
function hostedIcon(resolved: ResolvedHostedForm): string {
  if (!resolved.hosted.logoStorageKey) return '';
  const slug = encodeURIComponent(resolved.hosted.slug);
  return `<link rel="icon" href="/v1/hosted/${slug}/logo" type="image/webp">`;
}

/**
 * The hosted page's initial HTML.
 *
 * Four substitutions on the built shell. The title is the feedback database's name,
 * because a shared link shows up in a tab and in a chat preview and should say what it
 * is. The root class swaps the management interface's stored theme for the hosted one,
 * so the page never paints in a theme the respondent's browser happens to remember.
 * The style block carries the branding, so the operator's colours are on the first
 * paint rather than one round trip later (FR-138). And Inlet's own mark and descriptor
 * come out, replaced by the operator's logo where they have one (FR-144).
 */
function hostedShell(shell: string, resolved: ResolvedHostedForm): string {
  return unbranded(shell)
    .replace('<title>Inlet</title>', `<title>${escapeHtml(resolved.database.name)}</title>`)
    .replace('<html lang="en" class="dark">', '<html lang="en" class="inlet-hosted">')
    .replace(
      '</head>',
      `${hostedIcon(resolved)}<style>${hostedFormStyle(resolved.hosted)}</style></head>`,
    );
}

/** For the one place a stored name reaches HTML: the hosted page's title. */
function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Serves the built management interface from the same origin as the API, so the
 * bundled deployment is one container and the session cookie is first-party.
 *
 * The not-found handler is installed here, once, because it has to know whether an
 * unmatched path should fall through to the single-page app or be reported as a
 * missing API route.
 */
async function registerSpa(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const configured = ctx.env.INLET_WEB_DIST.trim();
  const root = configured ? path.resolve(configured) : '';
  const serveSpa = root !== '' && existsSync(root);

  if (configured && !serveSpa) {
    ctx.log.warn({ root }, 'INLET_WEB_DIST does not exist; not serving the web app');
  }
  if (serveSpa) {
    await app.register(fastifyStatic, { root, prefix: '/', wildcard: false });
    await registerHostedPage(app, ctx, root);
  }

  app.setNotFoundHandler((request, reply) => {
    const isApiPath =
      request.url.startsWith('/v1/') ||
      request.url.startsWith('/openapi') ||
      request.url.startsWith('/docs') ||
      // Email EM-246: these answer on link domains, where the interface is never shown.
      LINK_PATHS.some((prefix) => request.url.startsWith(prefix)) ||
      // The links of ratings, whatever follows: a customer is never shown the sign-in of the team.
      request.url.startsWith('/s/');

    // Only a navigation falls through to the single-page app. A missing script or
    // stylesheet must be a real 404: answering it with index.html turns a stale asset
    // reference into an opaque MIME-type error in the browser console instead of the
    // 404 that says what actually happened.
    const wantsHtml = (request.headers.accept ?? '').includes('text/html');

    if (serveSpa && !isApiPath && request.method === 'GET' && wantsHtml) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({
      error: {
        code: 'not_found',
        message: `No route matches ${request.method} ${request.url}.`,
      },
    });
  });
}
