import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { configTemplateSchema, EXPERIMENT_DECISIONS, EXPERIMENT_LIMITS, EXPERIMENT_STATES, EVENT_NAME_PATTERN, CONFIG_EXPERIMENT_KEY_PATTERN, experimentDefinitionSchema } from '@inlet/shared';
import type { AppContext } from '../context.js';
import { requireAnalyticsDatabase } from '../services/access.js';
import { listExperimentActivity } from '../services/experiments/activity.js';
import { redrawExperiment, shipExperiment } from '../services/experiments/draft.js';
import { createExperiment, deleteExperiment, experimentInvalid, experimentRow, getExperiment, listExperiments, updateExperiment } from '../services/experiments/experiments.js';
import { decideExperiment, endExperiment, startExperiment } from '../services/experiments/runs.js';
import { requireManagementPrincipal } from '../services/principal.js';
import { databaseIdParam, errorsFor } from './schemas.js';

/**
 * Experiments (Experiments PRD 7): a Viewer reads, a Creator or Admin does the rest, and a secret key everything (EX-072). Every route
 * refuses a publishable key. A definition outside sections 6.1 to 6.3 answers `experiment_invalid`, each problem with its path.
 */

const experimentParam = databaseIdParam.extend({ experimentId: z.string().regex(/^aex_[0-9a-z]+$/, 'An experiment ID starts with aex_.') });
const time = z.string();
const actorSchema = z.object({ kind: z.enum(['user', 'key']), id: z.string(), name: z.string().nullable() }).nullable().describe('Null: Inlet itself.');
const variantsSchema = z.array(z.object({ key: z.string(), weight: z.int() }));
const verdictsSchema = z.array(
  z.object({
    variant: z.string(),
    verdict: z.enum(['better', 'worse', 'noDifference', 'tooEarly', 'couldNotTell', 'untrusted']).nullable(),
    sentence: z.string(),
    cautions: z.array(z.string()),
  }),
);

const runSchema = z
  .object({
    number: z.int(),
    startedAt: time,
    longestEndsAt: time.describe('EX-033: when Inlet ends it.'),
    endedAt: time.nullable(),
    endReason: z.enum(['hand', 'decided', 'longest', 'split_changed', 'config_unpublished', 'config_deleted', 'event_deleted', 'event_blocked']).nullable(),
    endedByVersion: z.int().nullable().describe('EX-041: the config version that ended it.'),
    finishedAt: time.nullable().describe('When nobody was followed any more.'),
    configVersion: z.int().nullable().describe('The version whose split it reads; null where the application assigns.'),
    plannedUnits: z.int().nullable(),
    planGuess: z.boolean(),
    decision: z
      .object({ decision: z.enum(EXPERIMENT_DECISIONS), variant: z.string().nullable(), reason: z.string(), decidedAt: time, decidedBy: actorSchema, verdicts: verdictsSchema.describe('As they were at that moment.') })
      .nullable(),
  })
  .register(z.globalRegistry, { id: 'ExperimentRun' });

const summarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    state: z.enum(EXPERIMENT_STATES),
    archived: z.boolean(),
    revision: z.int().describe('Grows with each change of the definition. A change and a start name the one they were read at.'),
    definition: z.any().describe('The definition of section 9.1, with its defaults applied.'),
    createdAt: time,
    updatedAt: time,
    run: runSchema.nullable().describe('The latest.'),
    verdicts: verdictsSchema,
  })
  .register(z.globalRegistry, { id: 'Experiment' });

const detailSchema = summarySchema
  .extend({
    runs: z.array(runSchema).describe('Newest first, each with its own decision.'),
    key: z.string().nullable().describe('The experiment key its events carry. Null while its split is not published.'),
    variants: variantsSchema.describe('In the order of the draw.'),
    split: z
      .object({
        configDatabaseName: z.string(),
        name: z.string(),
        rules: z.array(configTemplateSchema.shape.conditions.element.options[1].shape.rules.element),
        values: z.array(z.object({ parameter: z.string(), live: z.boolean(), variant: z.string(), value: z.any() })),
      })
      .nullable()
      .describe('EX-078: of the published split, for who may read its config database. Null for the others.'),
  })
  .register(z.globalRegistry, { id: 'ExperimentDetail' });

const draftedSchema = z.object({ configDatabaseId: z.string(), revision: z.int().describe('Of the draft, to publish once it has been reviewed.'), condition: configTemplateSchema.shape.conditions.element.options[1] });

const cursor = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/, 'the nextCursor of the previous page')
  .refine((value) => Number(value) <= 2_147_483_647, 'the nextCursor of the previous page');
const limit = z.coerce.number().int().min(1).max(200).default(50);

/** A failure of the schema is a definition outside the PRD, and not a request that could not be read (7.2). */
function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw experimentInvalid(result.error.issues.map(({ path, code, message }) => ({ path: path as (string | number)[], code, message })));
  return result.data;
}

const updateSchema = z.strictObject({
  revision: z.int().min(1).optional().describe('With a definition: the revision it was read at.'),
  definition: experimentDefinitionSchema.optional().describe('The whole definition. While a run goes on, only its name, its hypothesis and its secondary metrics may differ (EX-003).'),
  archived: z.boolean().optional().describe('Hides it from the list. Refused while it runs.'),
}).refine((body) => body.definition === undefined || body.revision !== undefined, { path: ['revision'], message: 'Name the revision the definition was read at.' })
  .refine((body) => body.definition !== undefined || body.archived !== undefined, 'Send a definition, archived, or both.');

const tags = ['Experiments'];
const base = '/analytics-databases/:databaseId/experiments';
const one = `${base}/:experimentId`;

export function experimentRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const access = async (request: FastifyRequest<{ Params: { databaseId: string } }>, role: 'viewer' | 'creator') => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireAnalyticsDatabase(ctx.db, principal, request.params.databaseId, role);
      return { principal, database };
    };

    app.get(
      base,
      {
        schema: {
          tags,
          summary: 'List the experiments',
          description:
            'EX-062, EX-063. Viewer or above. Those that run first, then the newest. `query` looks in the name, the hypothesis and the reasons of the decisions; `event` keeps the running ones that read that event, for who is about to delete or block it (UX Analytics AN-056, AN-059); `archived=true` lists the archived ones instead. Beside them, `unmeasured`: the splits of published configs of the project, those the caller may read, that no running experiment measures.',
          params: databaseIdParam,
          querystring: z.object({
            state: z.enum(EXPERIMENT_STATES).optional(),
            archived: z.enum(['true', 'false']).optional(),
            query: z.string().max(200).optional(),
            event: z.string().regex(EVENT_NAME_PATTERN).optional(),
            cursor: z.string().max(500).optional(),
            limit,
          }),
          response: {
            200: z.object({
              experiments: z.array(summarySchema),
              nextCursor: z.string().nullable(),
              unmeasured: z.array(z.object({ configDatabase: z.string(), configDatabaseName: z.string(), condition: z.string(), name: z.string(), key: z.string() })),
            }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'viewer');
        const { archived, ...filters } = request.query;
        return listExperiments(ctx, database, principal, { ...filters, archived: archived === 'true' });
      },
    );

    app.post(
      base,
      {
        attachValidation: true,
        schema: {
          tags,
          summary: 'Create an experiment',
          description:
            'EX-001, EX-010, EX-011. Creator or Admin. The definition of section 9.1: what assigns the variants (a split of a config database of the project that you may read, or the application itself), a control, a unit, a window of one hour to 28 days, a primary metric with the smallest difference that matters, up to five secondary metrics and five guardrails. It starts as a draft. `experiment_invalid` lists each problem with its path; `experiment_limit_reached` past the experiments a database holds (500 by default).',
          params: databaseIdParam,
          body: experimentDefinitionSchema,
          response: { 201: detailSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return reply.code(201).send(await createExperiment(ctx, database, principal, parsed(experimentDefinitionSchema, request.body)));
      },
    );

    app.get(
      one,
      {
        schema: {
          tags,
          summary: 'Read an experiment',
          description: 'Viewer or above. Its definition, its runs with the decision of each, and the key and the variants it reads. The rules and the values of its split are only for who may read the config database (EX-078).',
          params: experimentParam,
          response: { 200: detailSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'viewer');
        return getExperiment(ctx, database, principal, request.params.experimentId);
      },
    );

    app.patch(
      one,
      {
        attachValidation: true,
        schema: {
          tags,
          summary: 'Change or archive an experiment',
          description:
            'EX-002, EX-003. Creator or Admin. While a run goes on, what was chosen before it is fixed: `experiment_state_conflict` names each field. A secondary metric added then is measured on the people followed to the end from then on; its event is held to the same as at a start. Archiving hides it from the list, and is refused while it runs.',
          params: experimentParam,
          body: updateSchema,
          response: { 200: detailSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        // The paths are those of the definition, as at the creation.
        const body = request.body as { definition?: unknown } | null;
        const definition = body?.definition === undefined ? undefined : parsed(experimentDefinitionSchema, body.definition);
        return updateExperiment(ctx, database, principal, request.params.experimentId, parsed(updateSchema, { ...body, definition }));
      },
    );

    app.delete(
      one,
      {
        schema: {
          tags,
          summary: 'Delete an experiment and its results',
          description: 'EX-006. Creator or Admin. `confirm` is its exact name (`confirmation_mismatch` otherwise). Its runs, enrolments and results go; the events and the split stay. Refused while it runs.',
          params: experimentParam,
          querystring: z.object({ confirm: z.string().max(200).optional().describe('The exact name of the experiment.') }),
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { database } = await access(request, 'creator');
        await deleteExperiment(ctx, database, request.params.experimentId, request.query.confirm);
        return { deleted: true as const };
      },
    );

    app.post(
      `${one}/start`,
      {
        schema: {
          tags,
          summary: 'Start a run',
          description:
            'EX-002, EX-010, EX-012. Creator or Admin. Freezes what the run reads: the split of the active version with its weights and its salt, the metrics, and the funnels as they are. Refused with `experiment_source_missing` where the split is not published, `experiment_key_in_use` where another experiment runs on the key, `experiment_key_reused` where the key was drawn otherwise before (redraw, and publish), `experiment_window_too_long` where storage may not keep the events long enough, `experiment_limit_reached` past 20 running (EX-004), and `experiment_invalid` for an event that is blocked. An event that was never received is accepted: it gets its entry in the catalog, which its first event takes, and a slot under the event-name limit but not of the hourly allowance. Where no slot is left, `experiment_invalid` says so at its path.',
          params: experimentParam,
          body: z.strictObject({
            revision: z.int().min(1).describe('The revision of the definition that you read.'),
            given: z
              .strictObject({ value: z.number().min(0), variance: z.number().min(0).optional(), unitsPerDay: z.number().positive() })
              .optional()
              .describe('EX-032: without past data, the present value of the primary metric and how many would be enrolled each day. The plan is then a guess.'),
          }),
          response: { 200: detailSchema, ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return startExperiment(ctx, database, principal, request.params.experimentId, request.body);
      },
    );

    app.post(
      `${one}/end`,
      {
        schema: {
          tags,
          summary: 'End the run',
          description: 'EX-002. Creator or Admin. Nobody more is enrolled, and those who were are followed to the end of their window.',
          params: experimentParam,
          response: { 200: detailSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return endExperiment(ctx, database, principal, request.params.experimentId);
      },
    );

    app.post(
      `${one}/decide`,
      {
        schema: {
          tags,
          summary: 'Decide',
          description: 'EX-060. Creator or Admin. Ship a variant, keep control, or no conclusion, with a reason of at most 1,000 characters. It is the decision of the latest run, which is ended first if it goes on, and it changes nothing that anybody receives: `ship` writes it in the draft of the config.',
          params: experimentParam,
          body: z.strictObject({
            decision: z.enum(EXPERIMENT_DECISIONS),
            variant: z.string().max(200).optional().describe('With `ship`: the variant.'),
            reason: z.string().trim().max(EXPERIMENT_LIMITS.reasonMaxLength).default(''),
          }),
          response: { 200: detailSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return decideExperiment(ctx, database, principal, request.params.experimentId, request.body);
      },
    );

    app.post(
      `${one}/ship`,
      {
        schema: {
          tags,
          summary: 'Write the decision in the draft of the config',
          description:
            'EX-061. Creator or Admin of the analytics database and of the config database. Puts the variant that was decided, or control, at 100% of the split in the draft, and the others at 0%. The population, the values and the salt stay. Publishes nothing: review the draft, then publish it.',
          params: experimentParam,
          response: { 200: draftedSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return shipExperiment(ctx, database, principal, request.params.experimentId);
      },
    );

    app.post(
      `${one}/redraw`,
      {
        schema: {
          tags,
          summary: 'Draw everybody anew, in the draft of the config',
          description:
            'EX-012, EX-014. Creator or Admin of the analytics database and of the config database. Gives the split a new salt and a new experiment key in the draft, so that everybody is drawn again and every device waits alike for its answer. `experiment_key_reused` where a version, another split or a run has had the key. Publishes nothing; once it is published, a run under the old key ends.',
          params: experimentParam,
          body: z.strictObject({ key: z.string().regex(CONFIG_EXPERIMENT_KEY_PATTERN, 'An experiment key holds 1 to 40 letters, digits, _, . and -.') }),
          response: { 200: draftedSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return redrawExperiment(ctx, database, principal, request.params.experimentId, request.body.key);
      },
    );

    app.get(
      `${one}/activity`,
      {
        schema: {
          tags,
          summary: 'List the activity of an experiment',
          description: 'EX-071. Viewer or above. Every start, end, decision and change, newest first, with who did it, when, and the run. 50 a page by default; pass `nextCursor` back as `cursor`.',
          params: experimentParam,
          querystring: z.object({ cursor: cursor.optional(), limit }),
          response: {
            200: z.object({
              activity: z.array(z.object({ id: z.int(), kind: z.string(), run: z.int().nullable(), actor: actorSchema, details: z.record(z.string(), z.any()), at: time })),
              nextCursor: z.string().nullable(),
            }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const { database } = await access(request, 'viewer');
        const { id } = await experimentRow(ctx.db, database, request.params.experimentId);
        const { cursor: before, limit: size } = request.query;
        return listExperimentActivity(ctx, id, { before: before === undefined ? undefined : Number(before), limit: size });
      },
    );
  };
}
