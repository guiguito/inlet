import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { isRfc3339 } from '@inlet/shared';
import { CONTENT_CHECKS, HELD_REASONS, languageSchema, localTimeSchema, sendingPatchSchema, SENDING_STATES, testSchema } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { readIn, readMarkdown } from '../../services/email/content.js';
import { FOLLOW_UPS, followUp, retryFailures } from '../../services/email/follow-ups.js';
import { DELIVERY_CHECKS } from '../../services/email/preflight.js';
import { chooseVariant, confirmHeld, hold, pause, preflightOf, release, resume, schedule, sendNow, stop, unschedule, updateScheduled, versionCounted } from '../../services/email/sending-acts.js';
import { findSending, withNewsletter, type SendingRow } from '../../services/email/sending-states.js';
import { readSending } from '../../services/email/sendings.js';
import { PROMOTES_NOTHING } from '../../services/email/sending-to-many.js';
import { sendTest, TEST_RECIPIENTS_MAX, testOfSending } from '../../services/email/test-messages.js';
import { TEST_FIGURES } from '../../services/email/variants.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { bodyAsSchema, contentBodySchema, contentSchemaOut, presentContent } from './content.js';

/** What is done with an issue or a campaign (Email Content and Newsletters 4), and how both are answered. */

export const actor = z.object({ kind: z.enum(['user', 'key']), id: z.string() }).nullable();
const measured = { crossed: z.boolean(), count: z.int(), of: z.int(), limitPercent: z.number() };
const guardPause = z.object({
  bounces: z.object(measured), complaints: z.object(measured),
  domains: z.array(z.object({ domain: z.string(), count: z.int(), of: z.int() })), imports: z.array(z.object({ importId: z.string(), count: z.int(), of: z.int() })),
  waveHeld: z.boolean().optional().describe('Its next wave was on hold, and is again once it is resumed.'),
});
const judged = z.object({ ...measured, minimum: z.int().describe('Fewer pause nothing.') });
const grouped = z.object({ count: z.int().describe('Who reached the goal.'), of: z.int() });
const variantShare = z.object({ count: z.int(), of: z.int() });
const variantFigures = z.object(Object.fromEntries(TEST_FIGURES.map((name) => [name, z.int()])) as Record<(typeof TEST_FIGURES)[number], z.ZodInt>);
const inTotal = z.object({ clicks: z.int().nullable().describe('Null: nobody counts them.'), opens: z.int().nullable() });
const variantComparison = z.object({
  a: variantShare, b: variantShare, difference: z.number().nullable().describe('B minus A, with its 95% interval. Null below 30 people for either.'), low: z.number().nullable(), high: z.number().nullable(), clear: z.boolean().nullable().describe('False: not enough people to tell.'),
});
export const sendingStateSchema = z.enum(SENDING_STATES);

const summaryShape = {
  id: z.string().describe('Prefixed cmp_ for a campaign, iss_ for an issue.'),
  kind: z.enum(['issue', 'campaign']),
  state: sendingStateSchema.describe('EM-217.'),
  name: z.string(),
  key: z.string().nullable().describe('What `utm_campaign` is by default. Made of the first name, and kept.'),
  revision: z.int().describe('EM-405: send it back with a save.'),
  changesNotInVersion: z.boolean().describe('EM-472: what is written differs from the version that is scheduled or held.'),
  schedule: z.object({ at: z.date(), local: z.string(), timezone: z.string(), resolved: z.enum(['exact', 'skipped', 'repeated']).describe('A time that a clock change skips is the first valid one after it; one it repeats is the first of the two.') }).nullable(),
  held: z.object({ reason: z.enum(HELD_REASONS).nullable(), at: z.date().nullable(), details: z.object({ checks: z.array(z.object({ check: z.string(), message: z.string() })).optional(), confirmed: z.int().optional(), recipients: z.int().optional(), accepted: z.int().optional(), silent: z.int().optional(), failed: z.int().optional(), unknown: z.int().optional(), waveHeld: z.literal(true).optional().describe('Once confirmed, its next wave is on hold again.'), guard: z.literal(true).optional().describe('The guard had paused it: confirming it goes past that.'), paused: z.object({ by: z.enum(['person', 'guard']), until: z.string().nullable().describe('When a person’s pause would have ended by itself.'), figures: guardPause.nullable().describe('EM-263: what the guard found.') }).optional().describe('It was paused when it was held because key sending was turned off, or brought back by a backup. Confirming it does not put the pause back: it leaves at once. Tell whoever confirms it. Absent when it was not paused, and of one held before this was kept.'), eventsMissing: z.literal(true).optional().describe('It was held for want of news of its messages: confirming it goes past that.'), hadLeft: z.boolean().optional().describe('Of one that a backup brought back: what somebody has answered, while its work is not done. The same answer again finishes it, and the other is refused.') }).describe('The checks that failed, the number that was confirmed and the one there is, of how many of the messages accepted nothing was heard, or how many failed or are unknown when none was accepted.') }).nullable(),
  paused: z.object({ by: z.enum(['person', 'guard']).nullable(), until: z.date().nullable().describe('When it resumes by itself.'), figures: guardPause.nullable().describe('EM-263: what the guard found, and the domains and imports whose own share passes the limit.') }).nullable(),
  confirmedCount: z.int().nullable(),
  startedBy: actor.describe('Whose act makes it leave.'),
  audience: z.object({ size: z.int(), heldOut: z.int(), testSize: z.int(), leftOut: z.record(z.string(), z.int()), released: z.int().describe('The last place released.') }).nullable().describe('Who was drawn, once it has started.'),
  followsId: z.string().nullable().describe('EM-218: the one it follows, from which its audience is taken.'),
  followsWhat: z.enum(FOLLOW_UPS).nullable(),
  issue: z.object({
    newsletterId: z.string(), timezone: z.string().describe('Of its newsletter, by whose clocks it is scheduled.'),
    slug: z.string().nullable().describe('Null for a follow-up, which has no page of its own.'), address: z.string().nullable(), public: z.boolean().describe('False: private.'),
    onWeb: z.boolean().describe('EM-466: its page is public, once its first message was accepted or it was published there. It answers 404 all the same while the newsletter has its archive or its reader off.'),
    addressFixed: z.boolean().describe('EM-470: readers may hold its address, so `slug` cannot change any more, though it is private by now.'),
    publishedAt: z.date().nullable(), correctedAt: z.date().nullable().describe('EM-472: its page shows a text corrected since.'), removedAt: z.date().nullable().describe('EM-477: deleted, its report kept.'),
  }).nullable().describe('Of an issue. Null for a campaign.'),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
  archivedAt: z.date().nullable(),
  updatedBy: actor,
  createdAt: z.date(),
  updatedAt: z.date(),
};
export const sendingSummarySchema = z.object(summaryShape);
/** EM-478, EM-672: one of a list, with what it did. */
export const sendingListedSchema = sendingSummarySchema.extend({
  figures: z.object({ recipients: z.int(), accepted: z.int(), delivered: z.int(), bouncedHard: z.int(), complained: z.int(), clicks: z.int().nullable().describe('Null: nobody counts them.'), unsubscribed: z.int(), goalReached: z.int() }).nullable().describe('Over its whole life. Null until messages are made.'),
});
export const sendingSchema = z.object({
  ...summaryShape,
  draft: z.looseObject({ name: z.string(), content: contentSchemaOut, stream: z.enum(['marketing', 'service']), listId: z.string().nullable(), senderId: z.string().nullable(), senderName: z.string().nullable().optional().describe('In place of the name of the sender.'), brandId: z.string().nullable() }).describe('What is written, in the shape that a save takes. An issue shows the list, the sender and the brand of its newsletter, and its `newsletter` choices, none of which a save takes.'),
  updateAvailable: z.boolean().describe('EM-453: the brand, the sender, the layout or the name of the list changed since it was scheduled, or the newsletter of an issue. It leaves as it was until it is updated.'),
  nothingLeft: z.boolean().describe('EM-477, EM-605: none of its messages left, or may have. A Creator deletes it, whole. False while it leaves and once it did: an Admin deletes it with its report, once it is over.'),
  followUps: z.int().describe('EM-218: how many follow it, those that follow these included. They are deleted with it.'),
  waves: z.array(z.object({ number: z.int(), people: z.int(), releasedBy: actor.describe('Null: by itself.'), releasedAt: z.date(), handedOverAt: z.date().nullable().describe('When its last message was attempted.'),
    figures: z.object({ accepted: z.int(), delivered: z.int(), bouncedHard: z.int(), bouncedSoft: z.int(), complained: z.int(), failed: z.int(), unknown: z.int(), skippedFrequencyCap: z.int().describe('EM-622: they had received enough. A follow-up of `capped` is for them.'), trackedClicked: z.int().describe('People, of those tracked one by one.'), goalReached: z.int() }),
  })),
  nextWave: z.object({ number: z.int(), people: z.int(), release: z.enum(['by_hand', 'by_itself']), at: z.date().nullable().describe('When it leaves by itself, if the guard finds nothing and at least 80% of the messages accepted were heard of. Null: once the wave before was handed over, when a person releases it, or while it waits for the winner of the test (`test.waiting`).') }).nullable(),
  waits: z.array(z.object({
    for: z.enum(['quiet_hours', 'warmup', 'quota']).describe('`quiet_hours`: it is night for whoever they are for. `warmup`: the day of the warm-up of the domain is full. `quota`: the daily quota of the connection is used up, less the tenth kept for transactional messages. Others may be added: show what you do not know as a wait.'),
    connection: z.string().nullable().describe('Of `quota`: the name of the connection.'), domain: z.string().nullable().describe('Of `warmup`.'), people: z.int().describe('How many released messages wait for this.'),
    until: z.date().nullable().describe('When the first of them may leave. Null for a quota that renews little by little, over any 24 hours.'),
    expectedEnd: z.date().nullable().describe('When the last of them should leave: for a quota, if nothing else takes it; for a warm-up, the day, if every day goes well. Null for a warm-up when transactional messages take the whole of each day.'),
  })).describe('EM-227, EM-266, EM-621: what the messages released wait for, while it is being sent or only its next wave is held. Empty when they are leaving, or nothing is left of them.'),
  guard: z.object({ bounces: judged, complaints: judged }).nullable().describe('EM-260: what the guard sees, since a person resumed it if it paused.'),
  guardCause: z.object({ imports: z.array(z.string()), domains: z.array(z.string()) }).nullable().describe('EM-263: what `excludeCause` of a follow-up leaves out, of one that the guard has paused, now or before. Null otherwise.'),
  changes: z.object({ id: z.string(), name: z.string() }).nullable().describe('EM-472: the draft that keeps what was written beside the version that left. Null when nothing was, or once it is deleted.'),
  goal: z.object({
    reached: z.int().describe('People who did it after their message was accepted, within the window. After, and not because of it: the comparison says that.'),
    delivered: z.int(), share: z.number().nullable().describe('Of those delivered, who did it.'), medianMinutes: z.number().nullable().describe('From the acceptance of the message to the event, for half of them.'),
    withoutUserId: z.int().describe('EM-627: people without a user ID when their wave left. They are in neither side of the share nor of a comparison of a goal on a product event, since nobody can tell what they did.'),
    comparison: z.object({
      treated: grouped, heldOut: grouped, difference: z.number().nullable(), low: z.number().nullable(), high: z.number().nullable(), clear: z.boolean().nullable().describe('False: not enough people to tell.'),
    }).nullable().describe('EM-626: everybody drawn into each group whose wave was released, delivered or not, from its release. The difference with its 95% interval, null below 30 people in either group. Null without a holdout.'),
    until: z.date().nullable().describe('When the last window ends, as far as is known. Null before the first wave.'), final: z.boolean().describe('Its time is over, and the figures do not change any more.'),
    refreshedAt: z.date().nullable().describe('EM-627: a goal on a product event is read each hour from the event store, and this is the last time. Null for an event that your backend reports, which counts at once.'),
    note: z.string().nullable().describe('What to say of figures that wait for the event store, or that ended with the link to the analytics database.'),
  }).nullable().describe('EM-624 to EM-626. Null without a goal, and until people are drawn.'),
  test: z.object({
    size: z.int().describe('The last place of the test, those held out among them included. 0: it rounds to nobody, and everybody receives A.'),
    waiting: z.boolean().describe('The test is out, and the others wait for the winner: `POST /choose-variant`, or the rule.'),
    winner: z.enum(['a', 'b']).nullable(), winnerBy: z.enum(['person', 'rule', 'unclear']).nullable().describe('`unclear`: the rule could not tell, and A leaves.'), winnerAt: z.date().nullable(),
    decidesAt: z.date().nullable().describe('When the rule decides, once the last message of the test has left. Later while too little was heard of them. Null when a person chooses.'), note: z.string().nullable().describe('What to say of a choice that was not clear, or of a rule that waits for the figures of the goal.'),
    counted: z.object({ a: inTotal, b: inTotal }).nullable().describe('EM-618: clicks and openings in total, which are of no person and decide nothing. Null once anybody outside the test has received the version that won: they cannot be told apart from theirs.'),
    figures: z.object({ a: variantFigures, b: variantFigures }).describe('Of the test alone: what leaves after the choice is not in them.'),
    clicks: variantComparison.describe('People who clicked, of those tracked individually whose message was delivered.'), goal: variantComparison.nullable().describe('People who reached the goal after their message, of those delivered. Null without a goal.'),
  }).nullable().describe('EM-617 to EM-619. Null without a test, and until people are drawn.'),
  news: z.object({ accepted: z.int(), silent: z.int().describe('Neither delivered nor bounced so far.') }).nullable().describe('EM-262: of the messages the guard judges.'),
});

/** What a save takes, with bodies in Markdown too (EM-400). */
const testInput = z.preprocess((value, context) => {
  const { what, b } = (typeof value === 'object' && value !== null ? value : {}) as { what?: unknown; b?: { content?: unknown } };
  return what === 'content' && typeof b === 'object' && b !== null ? { ...(value as object), b: { ...b, ...(b.content === undefined ? {} : { content: readMarkdown(b.content, context) }) } } : value;
}, testSchema.nullable());
export const sendingFieldsSchema = sendingPatchSchema.extend({ content: contentBodySchema.optional().describe('Every language: what is left out is removed.'), test: testInput.optional().describe('EM-617: `{what: "subject" | "sender_name" | "content", b, sharePercent, splitPercent, choose}`, or null.') });

const instant = z.string().max(64).refine(isRfc3339, 'Give an RFC 3339 time with its offset, such as 2027-01-31T09:00:00Z.').transform((value) => new Date(value));
export const pausedUntilSchema = instant.nullable().describe('EM-604: when a pause that a person made ends by itself; null for not by itself.');

const promotesNothing = z.boolean().optional().describe(`EM-602: true for a service campaign, whose Admin states: "${PROMOTES_NOTHING}"`);
const confirmedFields = {
  confirmRecipientCount: z.int().min(0).optional().describe('EM-151: the exact number of people it is meant for now, as pre-flight gives it.'),
  promotesNothing,
  revision: z.int().min(0).optional().describe('The revision you read. Given, it is refused with `stale_revision` when somebody saved since.'),
};

const HAD_LEFT = 'Of one that is held as `restored_from_backup`, and then needed: whether it had left after the backup was taken, which only a signed-in person can say.';
const hadLeft = z.boolean().optional().describe(`${HAD_LEFT} False lets it go on, and what a provider may have taken already is not sent again. With true, on \`/confirm\`, nothing leaves: it ends, and whoever it was for is recorded as \`unknown\`.`);

const CHECKS = [...DELIVERY_CHECKS, ...CONTENT_CHECKS, 'audience'] as const;
const count = z.record(z.string(), z.int());
export const audienceCountSchema = z.object({
  recipients: z.int().describe('EM-151: who would receive it now, without those held out. Those over the frequency cap then are in `leftOut`: they are drawn too, and receive it if the cap lets them by their turn, a tenth or ten more than confirmed at most. The number to confirm.'),
  matched: z.int(),
  leftOut: count.describe('By reason, the others.'),
  languages: z.array(z.object({ language: z.string(), people: z.int(), edition: z.string().describe('What they read.') })),
  emptyValues: count.describe('By merge tag without a fallback, those who have nothing for it.'),
});
const preflightSchema = z.object({
  sendable: z.boolean(),
  checks: z.array(z.object({
    check: z.enum(CHECKS), status: z.enum(['pass', 'warning', 'failure']),
    findings: z.array(z.object({ status: z.enum(['warning', 'failure']), language: z.string().optional(), variant: z.literal('b').optional(), path: z.string().optional(), line: z.int().optional(), column: z.int().optional(), message: z.string() })),
  })),
  recipients: z.int().nullable().describe('EM-151: the number to confirm. Of a version whose people are drawn already, those who are still to receive it. Null when it cannot be counted: the check `audience` says why.'),
  audience: audienceCountSchema.nullable().describe('Null too for a version whose people are drawn already.'),
});

/** EM-400: with each body of blocks as its Markdown, when asked. */
export async function presentSending(ctx: AppContext, database: Parameters<typeof readSending>[1], row: SendingRow, as: 'blocks' | 'markdown' = 'blocks') {
  const read = await readSending(ctx, database, row);
  if (as === 'blocks') return read;
  const { content, test } = read.draft;
  return { ...read, draft: { ...read.draft, content: presentContent(content, as), test: test?.what === 'content' ? { ...test, b: { content: presentContent(test.b.content, as) } } : test } } as typeof read;
}

export function emailSendingRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/sendings/:sendingId';
    const tags = ['Email issues and campaigns'];
    const params = databaseIdParam.extend({ sendingId: z.string().min(1).max(64).describe('Of an issue or a campaign.') });
    const access = async (request: FastifyRequest<{ Params: z.infer<typeof params> }>, role: 'viewer' | 'creator' = 'creator') => {
      const principal = await requireManagementPrincipal(ctx, request);
      return { principal, ...(await requireEmailDatabase(ctx.db, principal, request.params.databaseId, role)) };
    };
    const answers = { 200: sendingSchema, ...errorsFor(400, 401, 403, 404, 409, 503) };
    const TO_MANY = 'Creator or Admin; a key only while key sending is on (`key_sending_disabled`), and a service campaign by a signed-in Admin alone, with `promotesNothing: true`. `recipient_count_mismatch` gives the present number, and `preflight_failed` the checks that failed.';

    app.post(
      `${base}/preflight`,
      {
        schema: {
          tags, summary: 'Check an issue or a campaign, and count who it is for',
          description: 'EM-440. Viewer or above. Every edition and both versions of a test, the connection, the domain, the sender and the audience. A failure stops it from being sent; a warning does not.',
          params, body: z.object({ of: z.enum(['draft', 'version']).default('draft').describe('What is written, or the version that is scheduled or held.'), at: instant.optional().describe('When it is to leave, for one that you are about to schedule: whoever is over the frequency cap now may not be then. Left out: now, or the time it is scheduled at.') }), response: { 200: preflightSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const { database } = await access(request, 'viewer');
        const sending = await findSending(ctx.db, database.id, request.params.sendingId);
        return preflightOf(ctx, database, sending, request.body.of === 'version' ? versionCounted(sending) : 'draft', request.body.at);
      },
    );

    app.post(
      `${base}/test`,
      {
        schema: {
          tags, summary: 'Send a test of what is written',
          description: `EM-442, EM-152. Creator or Admin. One message to each address, ${TEST_RECIPIENTS_MAX} at most, with \`[Test]\` before its subject and links that change nothing. A key writes to members of the project only. It counts in no report.`,
          params,
          body: z.object({ to: z.array(z.string().max(1_000)).min(1).max(TEST_RECIPIENTS_MAX), language: languageSchema.optional(), variant: z.enum(['a', 'b']).optional().describe('EM-617: of a test of two versions. Left out: a.'), contactId: z.string().max(64).optional().describe('Fill the tags with the fields of this contact.') }),
          response: { 202: z.object({ messages: z.array(z.object({ id: z.string(), to: z.string(), state: z.enum(['queued', 'skipped']) })) }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request);
        const { to, language, variant, contactId } = request.body;
        const sending = await findSending(ctx.db, database.id, request.params.sendingId);
        const draft = await withNewsletter(ctx.db, sending, sending.draft);
        return reply.code(202).send({ messages: await sendTest(ctx, readIn(database, draft), principal, { ...testOfSending({ ...sending, draft }, variant), to, language, contactId }) });
      },
    );

    app.post(
      `${base}/send`,
      { schema: { tags, summary: 'Send at once', description: `EM-471, EM-151. ${TO_MANY} Only a draft: \`sending_state_conflict\` otherwise.`, params, body: z.object(confirmedFields), response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await sendNow(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.put(
      `${base}/schedule`,
      {
        schema: {
          tags, summary: 'Schedule, or move to another time',
          description: `EM-151, EM-471. ${TO_MANY} \`local\` is what the clocks of \`timezone\` show; \`schedule.at\` is the instant it leaves at. A draft is fixed as it is written now. One already scheduled, or held before anything left, is moved with the version it has. When more than a tenth, or ten people, have joined by then, it is held until somebody confirms the new number.`,
          params, body: z.object({ local: localTimeSchema, timezone: z.string().min(1).max(100).optional().describe('Left out: that of the newsletter of an issue, which is the only one it takes, or of the email database.'), hadLeft, ...confirmedFields }), response: answers,
        },
      },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await schedule(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.delete(
      `${base}/schedule`,
      { schema: { tags, summary: 'Back to a draft', description: 'EM-217, EM-472. Creator or Admin. One that is scheduled, held or failed, while none of its messages has left. What was written since it was scheduled is kept.', params, querystring: z.object({ hadLeft: z.enum(['true', 'false']).transform((text) => text === 'true').optional().describe(`${HAD_LEFT} Only \`false\`.`) }), response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await unschedule(ctx, database, principal, request.params.sendingId, request.query));
      },
    );

    app.post(
      `${base}/update-scheduled`,
      { schema: { tags, summary: 'Send what is written now in place of the scheduled version', description: `EM-472, EM-453. ${TO_MANY} With the brand and the sender of now; its time stays. One that is held stays held, to be confirmed.`, params, body: z.object(confirmedFields), response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await updateScheduled(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.post(
      `${base}/confirm`,
      { schema: { tags, summary: 'Let a held one go on', description: `EM-151, EM-217. ${TO_MANY} Held at its time, it leaves at once. The number is that of its version: ask pre-flight with \`of: "version"\`. One that a backup brought back needs \`hadLeft\`, by a signed-in person, once the email database is released.`, params, body: z.object({ hadLeft, ...confirmedFields }), response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await confirmHeld(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.post(
      `${base}/release`,
      {
        schema: {
          tags, summary: 'Release the next wave now',
          description: `EM-613. ${TO_MANY} Of a size, in people or in percent of everybody it was drawn for, without those held out; no further than a test of two versions until its winner is chosen; and \`confirmRecipientCount\`, the number of people that is, which is never more than remain. \`wave\` is the number of the wave you saw coming: once it is released, by somebody else or by the same request, \`sending_state_conflict\`. The news of the waves before does not hold it back: look at \`guard\` and \`news\` first.`,
          params,
          body: z.strictObject({ people: z.int().min(1).optional(), percent: z.int().min(1).max(100).optional(), wave: z.int().min(1).describe('`nextWave.number` as you read it.'), confirmRecipientCount: confirmedFields.confirmRecipientCount, promotesNothing })
            .refine(({ people, percent }) => (people === undefined) !== (percent === undefined), { path: ['people'], message: 'Give the size of the wave, in people or in percent.' }),
          response: answers,
        },
      },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await release(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.post(
      `${base}/choose-variant`,
      {
        schema: {
          tags, summary: 'Choose the version that the others receive',
          description: `EM-618. ${TO_MANY} Once everybody of the test was released, before its rule or without one, and once: a winner does not change. Whoever reads a language that only one version has receives that one. It releases nothing that waits for a person, the guard or a pause; the plan goes on from the test. Of a campaign that is over it is kept for the report.`,
          params, body: z.object({ winner: z.enum(['a', 'b']), promotesNothing }), response: answers,
        },
      },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await chooseVariant(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.post(
      `${base}/hold`,
      { schema: { tags, summary: 'Hold the next wave', description: 'EM-612. Creator or Admin. What was released goes on, and the next wave waits until somebody confirms the campaign or releases it. With `wave`, only that one is held: `sending_state_conflict` when another one is next by now.', params, body: z.strictObject({ wave: z.int().min(1).nullable().optional().describe('`nextWave.number` as you read it, or null when `nextWave` was null. Left out: whichever is next.') }).nullish(), response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await hold(ctx, database, principal, request.params.sendingId, request.body?.wave));
      },
    );

    app.post(
      `${base}/retry-failures`,
      {
        schema: {
          tags, summary: 'Send the failed messages again',
          description: `EM-226. ${TO_MANY} While it is in progress or paused; afterwards, follow it up. \`confirmRecipientCount\` is the number of messages that go again: those that failed and, with \`mayReceiveTwice: true\`, those that are \`unknown\`, whose people may then receive it twice. Consent, suppressions and limits are looked at as for a new message.`,
          params, body: z.object({ mayReceiveTwice: z.boolean().optional(), confirmRecipientCount: confirmedFields.confirmRecipientCount, promotesNothing }),
          response: {
            ...answers,
            200: sendingSchema.extend({
              retried: z.object({
                queued: z.int(), contentRemoved: z.int().describe('EM-141: their content is no longer kept, so they cannot be sent again.'),
                unknown: z.int().describe('Nobody knows whether they left. They were left alone: `mayReceiveTwice` was not given.'), beingRepeated: z.int().describe('EM-224: nobody knows either, and Inlet asks the provider again without sending twice.'),
              }),
            }),
          },
        },
      },
      async (request) => {
        const { principal, database } = await access(request);
        const { mayReceiveTwice, ...confirmed } = request.body;
        const { sending, retried } = await retryFailures(ctx, database, principal, request.params.sendingId, { ...confirmed, unknown: mayReceiveTwice });
        return { ...(await presentSending(ctx, database, sending)), retried };
      },
    );

    app.post(
      `${base}/follow-up`,
      {
        schema: {
          tags, summary: 'Write to whoever it left',
          description: 'EM-218. Creator or Admin. Once it is over: a draft with the same content, linked to it, or, of a test, with the version that won, A when none was chosen; for `capped`, those over the frequency cap; `joined_since`, those who joined the list since; `not_released`, those it was stopped before; or `not_received`, those whose message failed or is `unknown`, the last with `mayReceiveTwice: true`. Of one that had begun when the backup was taken that the email database was restored from, each is for a signed-in person, with `mayReceiveTwice: true` when nobody has said whether it had left. Nobody that it or another of its follow-ups was for is among them. It is checked, counted and sent as any other. `excludeCause` leaves out the imports and the domains that the guard named (EM-263).',
          params, body: z.object({ what: z.enum(FOLLOW_UPS), mayReceiveTwice: z.boolean().optional(), excludeCause: z.boolean().optional() }), response: { 201: sendingSchema, ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request);
        const { what, ...input } = request.body;
        return reply.code(201).send(await presentSending(ctx, database, await followUp(ctx, database, principal, request.params.sendingId, what, input)));
      },
    );

    app.post(
      `${base}/pause`,
      { schema: { tags, summary: 'Pause', description: 'EM-229, EM-604. Creator or Admin. No message is attempted from then on. With `until` it resumes by itself, which only who may resume it can ask for.', params, body: z.object({ until: instant.optional(), promotesNothing }), response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await pause(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.post(
      `${base}/resume`,
      { schema: { tags, summary: 'Resume', description: 'EM-229. Creator or Admin; a key only while key sending is on, and a service campaign by a signed-in Admin alone, with `promotesNothing: true`. It goes on where it stopped; when the guard paused it while its next wave was on hold, it is held again.', params, body: z.object({ promotesNothing }), response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await resume(ctx, database, principal, request.params.sendingId, request.body));
      },
    );

    app.post(
      `${base}/stop`,
      { schema: { tags, summary: 'Stop for good', description: 'EM-229, EM-616. Creator or Admin. What has not left is canceled, within seconds, and it is never started again.', params, response: answers } },
      async (request) => {
        const { principal, database } = await access(request);
        return presentSending(ctx, database, await stop(ctx, database, principal, request.params.sendingId));
      },
    );
  };
}
