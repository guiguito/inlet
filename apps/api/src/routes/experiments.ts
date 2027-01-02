import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { configTemplateSchema, EXPERIMENT_DECISIONS, EXPERIMENT_GROUPS, EXPERIMENT_LIMITS, EXPERIMENT_STATES, EVENT_NAME_PATTERN, CONFIG_EXPERIMENT_KEY_PATTERN, experimentDefinitionSchema, planSentence } from '@inlet/shared';
import type { AppContext } from '../context.js';
import { requireAnalyticsDatabase } from '../services/access.js';
import { clientGoneSignal } from '../services/analytics-query.js';
import { listExperimentActivity } from '../services/experiments/activity.js';
import { redrawExperiment, shipExperiment } from '../services/experiments/draft.js';
import { createExperiment, deleteExperiment, experimentInvalid, experimentRow, getExperiment, listExperiments, updateExperiment } from '../services/experiments/experiments.js';
import { exportExperiment, exportExperiments } from '../services/experiments/export.js';
import { planExperiment } from '../services/experiments/plan.js';
import { experimentResults, refreshResults } from '../services/experiments/results.js';
import { decideExperiment, endExperiment, startExperiment } from '../services/experiments/runs.js';
import { requireManagementPrincipal } from '../services/principal.js';
import { databaseIdParam, errorsFor, exportQuerySchema } from './schemas.js';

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
      .object({ decision: z.enum(EXPERIMENT_DECISIONS), variant: z.string().nullable(), reason: z.string(), decidedAt: time, decidedBy: actorSchema, verdicts: verdictsSchema.describe('As they were at that moment.'), mark: z.string().nullable().describe('EX-060: that it went against the verdict, or came before one.') })
      .nullable(),
  })
  .register(z.globalRegistry, { id: 'ExperimentRun' });

export const experimentSummarySchema = z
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
    verdicts: verdictsSchema.describe('Of the latest run, as they are now. Empty before the first.'),
    cleanUp: z.boolean().describe('EX-062: decided more than 30 days ago, and its split is still published.'),
  })
  .register(z.globalRegistry, { id: 'Experiment' });

const range = z.object({ value: z.number(), low: z.number(), high: z.number() }).nullable();
const groupValues = z.array(z.object({ variant: z.string(), units: z.int(), value: z.number().nullable() }));
const day = z.string().describe('YYYY-MM-DD, in the reporting timezone.');
const metricSchema = z.any().describe('As in the definition.');
/** What a result is made of, and what a decision keeps of it (EX-060). */
const figuresSchema = z.object({
  variants: z.array(
    z.object({
      key: z.string(),
      weight: z.int(),
      enrolled: z.int(),
      expected: z.number().describe('Of all those enrolled, this variant’s by its weight.'),
      matured: z.int().describe('Followed for the whole window, and in the figures of the primary metric.'),
      waiting: z.int(),
      planned: z.number().nullable(),
      leftOut: z.int(),
      otherVariant: z.int().describe('Seen with another variant too (EX-012).'),
      knownBefore: z.int().describe('Had their variant before the run (EX-014).'),
    }),
  ),
  balance: z.object({ day, probability: z.number() }).nullable().describe('EX-040: the latest daily check. Below 0.001 the result is not to be read. Null: too few units.'),
  metrics: z.array(
    z.object({
      key: z.string(),
      role: z.enum(['primary', 'guardrail', 'secondary']).describe('A secondary metric is there to understand, not to decide.'),
      metric: metricSchema,
      funnelName: z.string().optional(),
      confidence: z.number(),
      addedAt: time.optional(),
      endedAt: time.optional(),
      variants: z.array(
        z.object({
          variant: z.string(),
          units: z.int(),
          value: z.number().nullable().describe('Null, with what follows, below 100 units in a variant, or for a share below 10 that did and 10 that did not (EX-055).'),
          difference: range.describe('Against control, with a range that holds however often you look.'),
          relative: range.describe('The same, relative to control.'),
          capped: z.int().optional(),
          uncapped: z.number().nullable().optional(),
          harmed: z.boolean().optional().describe('A guardrail only, and not before it has a range. False is no harm seen, which is not safe.'),
        }),
      ),
    }),
  ),
});

const detailSchema = experimentSummarySchema
  .extend({
    runs: z
      .array(runSchema.extend({ decisionFigures: figuresSchema.nullable().describe('EX-060: the figures and the ranges of the moment of its decision, as the results gave them. They do not move with what came after.') }))
      .describe('Newest first, each with its own decision.'),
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

const resultsSchema = z
  .object({
    sentence: z.string().describe('The verdict. Read this first, and report it.'),
    cautions: z.array(z.string()).describe('The reasons to doubt it. Where the balance check failed, its causes: those Inlet found, then those to look for.'),
    verdicts: verdictsSchema,
    run: runSchema,
    key: z.string().describe('The experiment key of this run, its control and its definition, as they were fixed at its start (EX-003). The experiment may have been edited, and its split published anew, since.'),
    control: z.string(),
    definition: z.any().describe('The definition of section 9.1 that this run measures.'),
    variants: figuresSchema.shape.variants,
    balance: figuresSchema.shape.balance,
    interruptions: z.array(z.object({ from: time, to: time, reason: z.enum(['store_away', 'events_refused', 'retention']) })),
    metrics: figuresSchema.shape.metrics,
    chart: z
      .object({
        days: z.array(z.object({ day, variants: z.array(z.object({ variant: z.string(), units: z.int(), difference: range, relative: range })) })).describe('As it was known each day.'),
        enrolledOn: z.array(z.object({ day, variants: groupValues })).describe('By day of enrolment.'),
        marks: z.array(
          z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('appVersion'), day, version: z.string() }),
            z.object({ kind: z.literal('publication'), day, version: z.int().nullable(), effect: z.enum(['values', 'population', 'ends']) }),
            z.object({ kind: z.literal('planned'), day }),
          ]),
        ),
      })
      .describe('EX-057, of the primary metric.'),
    groups: z
      .object({ by: z.enum(EXPERIMENT_GROUPS), note: z.string(), values: z.array(z.object({ value: z.string(), metrics: z.array(z.object({ key: z.string(), variants: groupValues })) })) })
      .nullable()
      .describe('EX-058, with `by`: the ten largest, and the others together under `*`. Without a range or a verdict.'),
    computedAt: time.nullable().describe('The last pass. Older than an hour: the event store is away.'),
  })
  .register(z.globalRegistry, { id: 'ExperimentResults' });

const givenSchema = z
  .strictObject({
    value: z.number().min(0).describe('Of a share, which every metric but `count` and `sum` is, between 0 and 1: 0.05 is 5%. One of 1 or more is refused with `experiment_invalid`.'),
    variance: z.number().min(0).optional(),
    unitsPerDay: z.number().positive(),
  })
  .optional()
  .describe('EX-032: without past data, the present value of the primary metric and how many would be enrolled each day. The plan is then a guess. A sum needs its variance to have a planned size.');
const planChoice = z.object({ change: z.number(), total: z.number(), perVariant: z.array(z.number()), days: z.int().nullable().describe('Null: never at that pace.') });
const planSchema = z
  .object({
    sentence: z.string(),
    unit: z.enum(['installation', 'user']),
    metric: z.object({ metric: metricSchema, funnelName: z.string().optional() }),
    variants: variantsSchema,
    control: z.string(),
    measured: z.object({
      value: z.number().nullable(),
      variance: z.number().nullable(),
      newUnitsByDay: z.array(z.number()),
      from: z.enum(['variant', 'everybody', 'given']).describe('Who was measured: those who carry the experiment key, where it has been live for a week and 100 of them were followed for the whole window, or everybody the filters let through, or nobody: the figures you gave.'),
    }),
    guess: z.boolean(),
    change: z.number(),
    chosen: planChoice.nullable().describe('For the smallest difference of the definition. Null: no plan can be made, and the sentence says why.'),
    choices: z.array(planChoice).describe('A tenth, a fifth and two fifths.'),
    longestDays: z.int(),
    sums: z.array(z.object({ key: z.string(), cap: z.number().nullable(), notNumbers: z.number().nullable() })).describe('EX-024: of each sum, the cap to propose, and the share of its events whose param is no number.'),
    knownBefore: z.number().nullable().describe('EX-014: the share of units that had their variant already.'),
    cautions: z.array(z.string()),
  })
  .register(z.globalRegistry, { id: 'ExperimentPlan' });

const readRun = z.int().min(1).max(2_147_483_647).describe('The number of the run that you read. `experiment_state_conflict` when it is not the latest: somebody has started another since.');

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

const download = (reply: FastifyReply, name: string, format: 'json' | 'csv', body: string) =>
  reply
    .type(format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8')
    .header('content-disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.${format}"`)
    .send(body);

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
            'EX-062, EX-063. Viewer or above. Those that run first, then the newest. `query` looks in the name, the hypothesis and the reasons of the decisions; `event` keeps those that still read that event, which run or still follow somebody, the archived ones included, for who is about to delete or block it (UX Analytics AN-056, AN-059); `archived=true` lists the archived ones instead. Beside them, `unmeasured`: the splits of published configs of the project, those the caller may read, that no running experiment measures.',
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
              experiments: z.array(experimentSummarySchema),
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
        return listExperiments(ctx, database, principal, { ...filters, archived: archived && archived === 'true' });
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

    app.post(
      `${base}/plan`,
      {
        attachValidation: true,
        schema: {
          tags,
          summary: 'Plan an experiment',
          description:
            'EX-030 to EX-033. Viewer or above; a query slot. Takes a definition, saved or not, and writes nothing. Measures the people of the last 28 days that could be followed for the whole window, and answers how many units and days it takes to see the smallest difference that matters, four times in five, beside what a tenth, a fifth and two fifths would take. Past 90 days it says that the question cannot be answered, and refuses nothing. `cautions` names a live parameter of the split, people who had their variant already, and values that are no number.',
          params: databaseIdParam,
          body: z.strictObject({ definition: experimentDefinitionSchema, given: givenSchema }),
          response: { 200: planSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'viewer');
        const body = request.body as { definition?: unknown } | null;
        const definition = parsed(experimentDefinitionSchema, body?.definition);
        const { given } = parsed(z.strictObject({ definition: z.unknown(), given: givenSchema }), body);
        const plan = await planExperiment(ctx, database, principal, definition, given, clientGoneSignal(reply));
        return { sentence: planSentence(plan), ...plan };
      },
    );

    app.get(
      `${base}/export`,
      {
        schema: {
          tags,
          summary: 'Export what was learnt',
          description: 'EX-063. Viewer or above. Every experiment, those archived included, with its hypothesis, its verdict, its decision and the reason, as JSON or CSV.',
          params: databaseIdParam,
          querystring: exportQuerySchema,
          response: { 200: z.any(), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const { database } = await access(request, 'viewer');
        const { format } = request.query;
        return download(reply, `inlet-${database.id}-experiments`, format, await exportExperiments(ctx, database, format));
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
            'EX-002, EX-003. Creator or Admin. While a run goes on, what was chosen before it is fixed: `experiment_state_conflict` names each field. A secondary metric added then is measured on the people followed to the end from then on; its event is held to the same as at a start. One taken out keeps its figures, if it has any, and a run holds 20 metrics in all (`experiment_limit_reached`). Archiving hides it from the list, and is refused while it runs.',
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
            'EX-002, EX-010, EX-012. Creator or Admin. Plans the run first (`/plan`), which fixes its planned size and, without `longestDays`, its longest duration; one that cannot be planned for want of past data starts without a size. Planning has ten seconds: past them, or past what a query may take, `query_limit_exceeded`, and `given` starts it without measuring. Freezes what the run reads: the split of the active version with its weights and its salt, the metrics, and the funnels as they are. Refused with `experiment_source_missing` where the split is not published, `experiment_key_in_use` where another experiment runs on the key, `experiment_key_reused` where the key was drawn otherwise before (redraw, and publish), `experiment_window_too_long` where storage may not keep the events long enough, `experiment_limit_reached` past 20 running (EX-004), and `experiment_invalid` for an event that is blocked. An event that was never received is accepted: it gets its entry in the catalog, which its first event takes, and a slot under the event-name limit but not of the hourly allowance. Where no slot is left, `experiment_invalid` says so at its path.',
          params: experimentParam,
          body: z.strictObject({
            revision: z.int().min(1).describe('The revision of the definition that you read.'),
            given: givenSchema,
          }),
          response: { 200: detailSchema, ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return startExperiment(ctx, database, principal, request.params.experimentId, request.body, undefined, clientGoneSignal(reply));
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
          body: z.strictObject({ run: readRun }),
          response: { 200: detailSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return endExperiment(ctx, database, principal, request.params.experimentId, request.body.run);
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
            run: readRun,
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
      `${one}/results`,
      {
        schema: {
          tags,
          summary: 'Read the results of an experiment',
          description:
            'EX-050 to EX-058, EX-073. Viewer or above. The verdict as a sentence, then the reasons to doubt it, then the figures of the latest run, or of `run`. Report the verdict: "Too early to tell" is an answer, and a difference alone is none. Only units followed for the whole window count. Below 100 of them in a variant there are counts alone. Computed each hour; while the event store is away, the last result with its time.',
          params: experimentParam,
          querystring: z.object({ run: z.coerce.number().int().min(1).max(2_147_483_647).optional(), by: z.enum(EXPERIMENT_GROUPS).optional() }),
          response: { 200: resultsSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'viewer');
        return experimentResults(ctx, database, principal, request.params.experimentId, request.query);
      },
    );

    app.post(
      `${one}/results/refresh`,
      {
        schema: {
          tags,
          summary: 'Compute the results sooner',
          description: 'EX-074. Viewer or above. Asks for a pass within the minute, in the background. `asked` is false, and nothing is done, where the results are less than five minutes old, were asked for in that time, or cannot change any more.',
          params: experimentParam,
          response: { 202: z.object({ asked: z.boolean(), computedAt: time.nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const { database } = await access(request, 'viewer');
        return reply.code(202).send(await refreshResults(ctx, database, request.params.experimentId));
      },
    );

    app.get(
      `${one}/export`,
      {
        schema: {
          tags,
          summary: 'Export an experiment',
          description: 'EX-077. Viewer or above. Its definition, its runs with their daily figures, their verdicts and their decision, as JSON, or as CSV with a line for each run, metric, variant and day. It names no installation and nobody.',
          params: experimentParam,
          querystring: exportQuerySchema,
          response: { 200: z.any(), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'viewer');
        const { format } = request.query;
        return download(reply, `inlet-${request.params.experimentId}`, format, await exportExperiment(ctx, database, principal, request.params.experimentId, format));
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
