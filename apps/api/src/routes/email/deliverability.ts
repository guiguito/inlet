import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { clockSchema, FREQUENCY_CAP, GUARD, WARMUP } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { limitsView, readDeliverability, updateLimits } from '../../services/email/reputation.js';
import { changeWarmup, listWarmups, readWarmup, startWarmup } from '../../services/email/warmups.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { reputationSchema } from './reports.js';

/** Deliverability, sending limits and warm-up (EM-260, EM-261, EM-265 to EM-272, the matrix of 7.2). */

const n = z.number();
const percents = z.object({ bouncePercent: n.describe('Of accepted messages, hard bounces.'), complaintPercent: n.describe('Of delivered messages.') });
const capSchema = z.object({ messages: z.int().min(1).max(FREQUENCY_CAP.messagesMax), days: z.int().min(1).max(FREQUENCY_CAP.daysMax) });
const nightSchema = z.object({ from: clockSchema, to: clockSchema }).describe('On the clocks of the contact’s timezone, or of the email database’s when the contact has none. They may cross midnight.');
const limitsSchema = z.object({
  frequencyCap: capSchema.nullable().describe('EM-620: at most so many marketing messages to one person in so many days, counting campaigns, and the issues of the newsletters that choose it. A campaign skips whoever is over it (`frequency_cap`). Null: none.'),
  quietHours: nightSchema.nullable().describe('EM-621: when marketing messages wait, until the end, and are never dropped. An issue does when its newsletter chooses it. Null: none.'),
  proposed: z.object({ frequencyCap: capSchema, quietHours: nightSchema }).describe('What to propose when they are switched on.'),
  guard: percents
    .extend({ defaults: percents, maximums: percents, minimums: z.object({ bounces: z.int(), complaints: z.int() }).describe('Fewer than these never cross it, whatever the rate.'), windowDays: z.int() })
    .describe('EM-260, EM-261. It watches the transactional stream over seven days: it says when a limit is passed, and never stops it.'),
});
const measure = z.object({ crossed: z.boolean(), count: n, of: n, minimum: z.int(), limitPercent: n });

const deliverabilitySchema = z.object({
  days: z.int(),
  minimumMessages: z.int().describe('Below it there is no score.'),
  overall: reputationSchema,
  domains: z.array(reputationSchema.extend({ domain: z.string() })).describe('Each sending domain, the busiest first.'),
  guard: z.object({ bounces: measure, complaints: measure, windowDays: z.int() }).describe('EM-261: the transactional stream.'),
  ledger: z
    .array(
      z.object({
        sendingKind: z.string(), sendingId: z.string().nullable().describe('Null for the transactional stream, which is one line.'), sendingName: z.string().nullable().describe('Of an issue or a campaign. Null once it is deleted.'), lastDay: z.string(), effect: z.enum(['none', 'watch', 'harmful']), accepted: n,
        rates: z.object({ delivery: n.nullable(), hardBounce: n.nullable(), complaint: n.nullable(), unsubscribe: n.nullable() }),
      }),
    )
    .describe('EM-271: what each did to the score, the newest first.'),
  incidents: z.array(z.object({ id: z.string(), kind: z.string(), subject: z.string(), figures: z.record(z.string(), z.unknown()), openedAt: z.date(), closedAt: z.date().nullable() })).describe('Those that are open, and those of the last 30 days.'),
  notSeen: z.array(z.object({ provider: z.string(), message: z.string(), url: z.string() })).describe('EM-272: what Inlet cannot see.'),
});

const warmupSchema = z.object({
  id: z.string(), domainId: z.string(), domain: z.string(), connectionId: z.string(),
  state: z.enum(['running', 'paused', 'ended']).describe('`paused`: its day comes again, and still holds what is beyond it.'),
  advisory: z.boolean().describe('It only warns, and holds nothing.'),
  firstVolume: z.int(), targetVolume: z.int(), volumes: z.array(z.int()).describe('One a day.'), day: z.int().describe('From 1.'), days: z.int(),
  today: z.object({ date: z.string(), volume: z.int(), sent: z.int().describe('Of every stream.'), left: z.int(), over: z.boolean() }).nullable(),
  waiting: n.describe('Marketing and service messages that wait to leave from the domain.'),
  transactionalPerDay: n.describe('Transactional messages a day from the domain, the mean of the last seven days. They never wait and take their part of each day, which `finishesOn` counts.'),
  finishesOn: z.string().nullable().describe('An estimate: the day the last of them leaves, if the plan advances every day and transactional mail stays as it was. Null: nothing waits, or nothing can leave while the plan is paused.'),
  sendings: z.array(z.object({ sendingKind: z.string(), sendingId: z.string().nullable(), waiting: n, finishesOn: z.string().nullable() })),
  createdAt: z.date(), endedAt: z.date().nullable(),
});
const startSchema = z
  .object({
    domainId: z.string().min(1).max(64).describe('From GET …/domains.'),
    firstVolume: z.int().min(WARMUP.firstVolumeMin).max(WARMUP.targetVolumeMax).describe('Messages on the first day.'),
    targetVolume: z.int().min(WARMUP.firstVolumeMin).max(WARMUP.targetVolumeMax).describe('Messages on the last.'),
    days: z.int().min(WARMUP.daysMin).max(WARMUP.daysMax),
    advisory: z.boolean().default(false).describe('True: only warn.'),
  })
  .refine((body) => body.targetVolume >= body.firstVolume, { path: ['targetVolume'], message: 'The target is at least the first volume.' });
const changeSchema = z
  .object({ state: z.enum(['running', 'paused', 'ended']).optional(), day: z.int().min(1).max(WARMUP.daysMax).optional().describe('The day after the present one, to advance now. What was sent today still counts.'), advisory: z.boolean().optional() })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send what changes.');

const percent = (most: number) => z.number().min(0.01).max(most).multipleOf(0.001).optional().describe(`Up to ${most}.`);

export function emailDeliverabilityRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId';
    const tags = ['Email deliverability'];
    const as = async (request: Parameters<typeof requireManagementPrincipal>[1], role: 'viewer' | 'creator' | 'admin') => {
      const principal = await requireManagementPrincipal(ctx, request);
      return { principal, ...(await requireEmailDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, role)) };
    };
    const warmupParam = databaseIdParam.extend({ warmupId: z.string().min(1).max(64) });

    app.get(
      `${base}/deliverability`,
      { schema: { tags, summary: 'Read the deliverability', description: 'EM-270 to EM-272. Viewer or above. The reputation score over 30 days, of the whole and of each sending domain, with what lowered it and what to do; the guard on the transactional stream; the ledger; the incidents.', params: databaseIdParam, response: { 200: deliverabilitySchema, ...errorsFor(401, 403, 404) } } },
      async (request) => readDeliverability(ctx, (await as(request, 'viewer')).database),
    );

    app.get(
      `${base}/limits`,
      { schema: { tags, summary: 'Read the sending limits', description: 'Viewer or above.', params: databaseIdParam, response: { 200: limitsSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => limitsView((await as(request, 'viewer')).database),
    );

    app.patch(
      `${base}/limits`,
      {
        schema: {
          tags, summary: 'Change the sending limits', description: 'EM-260, EM-620, EM-621. Admin. Send what changes, `null` to switch the cap or quiet hours off. An API key may only make them stricter (`insufficient_scope` otherwise): a lower share for the guard; no more messages in no fewer days for the cap; a night that holds the whole of the present one; and switching either on. Messages must be kept for as long as the cap looks back (`setting_out_of_bounds`). What already waits for the morning leaves when it was going to.', params: databaseIdParam,
          body: z.object({
            frequencyCap: capSchema.nullable().optional(),
            quietHours: nightSchema.refine(({ from, to }) => from !== to, { path: ['to'], message: 'Give another end than the beginning, or null for no quiet hours.' }).nullable().optional(),
            guard: z.object({ bouncePercent: percent(GUARD.bounces.maxPercent), complaintPercent: percent(GUARD.complaints.maxPercent) }).refine((guard) => Object.values(guard).some((value) => value !== undefined), 'Send a limit.').optional(),
          }).refine((body) => Object.values(body).some((value) => value !== undefined), 'Send what changes.'),
          response: { 200: limitsSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { database, principal } = await as(request, 'admin');
        return limitsView(await updateLimits(ctx, database.id, principal, request.body));
      },
    );

    app.get(
      `${base}/warmups`,
      { schema: { tags, summary: 'List the warm-up plans', description: 'EM-265. Viewer or above. Those under way first.', params: databaseIdParam, response: { 200: z.object({ warmups: z.array(warmupSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ warmups: await listWarmups(ctx.db, (await as(request, 'viewer')).database.id) }),
    );

    app.post(
      `${base}/warmups`,
      {
        schema: {
          tags, summary: 'Start a warm-up plan',
          description: 'EM-265, EM-266. Creator or Admin. From today, marketing and service messages from the domain beyond the day’s volume wait for the next day, in the timezone of the email database. Transactional messages count and never wait. A day advances by itself when at least half of its volume was sent and the guard’s limits held. One plan at a time for a domain (`sending_state_conflict`).',
          params: databaseIdParam, body: startSchema, response: { 201: warmupSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { database, principal } = await as(request, 'creator');
        return reply.code(201).send(await startWarmup(ctx, database, principal, request.body));
      },
    );

    app.get(
      `${base}/warmups/:warmupId`,
      { schema: { tags, summary: 'Read a warm-up plan', description: 'EM-266. Viewer or above. With what waits and when it will have left.', params: warmupParam, response: { 200: warmupSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => readWarmup(ctx.db, (await as(request, 'viewer')).database.id, request.params.warmupId),
    );

    app.patch(
      `${base}/warmups/:warmupId`,
      {
        schema: {
          tags, summary: 'Pause, resume, advance or end a warm-up plan', description: 'EM-267. Creator or Admin. An API key may pause, resume and advance one, and not end it or make it only warn, after which nothing holds its mail (`insufficient_scope`).', params: warmupParam, body: changeSchema,
          response: { 200: warmupSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { database, principal } = await as(request, 'creator');
        return changeWarmup(ctx, database, principal, request.params.warmupId, request.body);
      },
    );
  };
}
