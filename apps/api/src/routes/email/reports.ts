import { z } from 'zod';
import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { HELD_REASONS, RATE_BASES, RATE_NAMES, REPUTATION_LEVELS, REPUTATION_SIGNALS } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailStreamEnum } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import { clientGoneSignal } from '../../services/analytics-query.js';
import { rangeFields, testInQuery } from '../../services/email/days.js';
import { compareSendings, HISTORY_KINDS, readDomainTrend, readHours, readTimeToClick } from '../../services/email/event-store-reads.js';
import { readOverview } from '../../services/email/overview.js';
import { readWholeReport } from '../../services/email/sending-reports.js';
import { listReports, REPORT_FIGURES, REPORT_KINDS, type ReportFigure } from '../../services/email/reports.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { FOLLOW_UPS } from '../../services/email/follow-ups.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { actor, sendingSchema, sendingStateSchema } from './sendings.js';

/** Reports, the Overview, and what the event store adds to them (EM-080, EM-081, EM-100 to EM-108). Everything reads, for a Viewer or above, a key included. */

const n = z.number();
const dayRange = z.object({ from: z.string(), to: z.string() });
const range = dayRange.extend({ timezone: z.string() }).describe('Both days included, in the timezone of the email database.');

const FIGURE_WORDS: Partial<Record<ReportFigure, string>> = {
  recipients: 'Messages written, whatever became of them.', attempted: 'Accepted, failed or of unknown outcome: the basis of those two rates.', bouncedSuppressed: 'Refused by the provider’s own list, so in no rate.',
  skipped: 'Of every reason.', skippedHeldOut: 'Of a flow. Whoever a campaign holds out has no message, and is in none of these figures.', goalReached: 'EM-625: people who did it after their message was accepted.', clicks: 'Clicks, not people. Null: not counted, or not told apart here.', machineClicks: 'By scanners and the like; in no rate.', opens: 'As clicks.',
  trackedDelivered: 'Delivered to readers who accept individual tracking: the basis of the click and open rates.',
};
const figures = z
  .object(Object.fromEntries(REPORT_FIGURES.map((name) => [name, FIGURE_WORDS[name] ? n.nullable().describe(FIGURE_WORDS[name]) : n.nullable()])) as Record<ReportFigure, z.ZodNullable<z.ZodNumber>>)
  .describe('EM-101: each message counts once for every outcome it had, so a complaint or a late bounce takes nothing from `delivered`.');
const rate = z
  .object({ value: n.nullable().describe('`count` over `of`. Null when there is nothing to divide by, and when a share would pass the whole, since an outcome counts on the day it comes.'), count: n, of: n, basis: z.enum(RATE_BASES), says: z.string() })
  .nullable()
  .describe('Null where clicks or opens are not counted.');
const rates = z.object(Object.fromEntries(RATE_NAMES.map((name) => [name, rate])) as Record<(typeof RATE_NAMES)[number], typeof rate>);
const rateValues = z.object(Object.fromEntries(RATE_NAMES.map((name) => [name, n.nullable()])) as Record<(typeof RATE_NAMES)[number], z.ZodNullable<z.ZodNumber>>).describe('The values alone, on the bases of `rates`.');
const rows = z.array(z.object({ value: z.string().describe('Empty for all those beyond the ones told apart (EM-100).'), name: z.string().nullable(), figures, rates: rateValues }));

const reportSchema = z.object({
  kind: z.enum(REPORT_KINDS),
  id: z.string(),
  name: z.string().nullable().describe('Null for a label, for `inline`, and once the template or the list is deleted.'),
  range,
  testConnection: z.boolean().describe('EM-202: whether these are the messages of the test connection, which are never among the others.'),
  messagesOnTheOtherSide: n.describe('How many messages of the same range are on the other side of `test`.'),
  figures,
  rates,
  machineRules: z.int().describe('EM-255: the version of the rules that tell machines from people.'),
  notes: z.array(z.string()).describe('What to say beside the figures.'),
  days: z.array(z.object({ day: z.string(), figures })).describe('A day without any is left out. Each figure is on the day it happened.'),
  languages: rows.nullable(),
  recipientDomains: rows.nullable().describe('The large mailbox providers and the first hundred others by name; the rest under an empty value.'),
  labels: rows.nullable(),
  links: z.array(z.object({ url: z.string(), tracked: z.boolean(), clicks: n.nullable(), machineClicks: n.nullable() })).nullable().describe('The 200 most clicked, by address, over every version of the content. `tracked` false: nobody counts its clicks.'),
  templates: rows.nullable().describe('For a label: the templates it was on.'),
  waves: z.array(rows.element.extend({ release: z.object({ people: n, releasedBy: actor.describe('Null: by itself.'), releasedAt: z.date(), handedOverAt: z.date().nullable() }).nullable().describe('EM-615. Of an issue or a campaign.') })).nullable(),
  variants: rows.nullable().describe('Of a test of two versions, everybody who received each, after the choice too. `test` has those of the test alone.'),
  test: sendingSchema.shape.test,
  goal: sendingSchema.shape.goal,
  leftOut: z.record(z.string(), n).nullable().describe('Of an issue or a campaign: by reason, how many were refused when its people were drawn, and have no message.'),
  followUps: z.array(z.object({ id: z.string(), name: z.string(), state: sendingStateSchema, followsId: z.string(), what: z.enum(FOLLOW_UPS), startedAt: z.date().nullable(), figures, rates: rateValues })).nullable().describe('EM-218: those that follow it, over their whole life.'),
});

export const reputationSchema = z.object({
  score: z.int().nullable().describe('0 to 100. Null: not enough mail to judge.'),
  level: z.enum(REPUTATION_LEVELS).nullable(),
  messages: n.describe('Accepted in 30 days, and more than an hour ago.'),
  causes: z.array(z.object({ signal: z.enum(REPUTATION_SIGNALS), penalty: z.int().describe('What it takes from 100. 0: too few to lower the score, and enough to watch.'), count: n.nullable(), of: n.nullable(), message: z.string(), todo: z.string() })),
});

const streamDay = z.object({ accepted: n, delivered: n });
const moved = { gained: n, lost: n.describe('Who left, and whom the team took off or deleted.') };
const sendingLine = z.object({
  id: z.string(), kind: z.enum(['issue', 'campaign']), name: z.string(), state: sendingStateSchema, heldReason: z.enum(HELD_REASONS).nullable(), scheduledAt: z.date().nullable(), scheduledTimezone: z.string().nullable(), startedAt: z.date().nullable(), finishedAt: z.date().nullable(),
  audience: n.nullable().describe('Who it is for, without those held out; before they are drawn, the number confirmed.'), accepted: n, delivered: n,
});
const overviewSchema = z.object({
  range,
  rangeBefore: dayRange.describe('As many days, just before.'),
  messages: z.object({ accepted: n, acceptedBefore: n, days: z.array(z.object({ day: z.string(), transactional: streamDay, service: streamDay, marketing: streamDay })) }),
  rates,
  ratesBefore: rates,
  contacts: z.object({ total: n, added: n.describe('Created in the range and still there.'), lists: z.array(z.object({ id: z.string(), name: z.string(), subscribed: n.describe('Now.'), ...moved, before: z.object(moved) })) }),
  sendings: z.object({ inProgress: z.array(sendingLine), scheduled: z.array(sendingLine).describe('Held before they began too.'), last: z.array(sendingLine).describe('The five that ended last.') }).describe('EM-104: issues and campaigns, whatever the range.'),
  reputation: reputationSchema.describe('EM-270, over the last 30 days whatever the range.'),
  attention: z
    .array(z.object({ about: z.enum(['hold', 'connection', 'domain', 'link_domain', 'events_missing', 'guard', 'key_ceiling', 'automatic_held', 'webhook', 'sending', 'receiving_domain', 'receiving']), subjectId: z.string(), name: z.string().nullable(), message: z.string(), since: z.date().nullable() }))
    .describe('What needs a person: an ID to open, and what is wrong.'),
  onTestConnection: z.array(z.enum(emailStreamEnum.enumValues)).describe('EM-202: the streams that deliver nothing, since they leave through the test connection. None of their messages is counted above.'),
});

const kindParam = databaseIdParam.extend({ kind: z.enum(REPORT_KINDS).describe('`transactional`: a template. `confirmation`: the confirmations of a list. `issue`, `campaign`: one of them. `label`: every message with it.') });
const reportParam = kindParam.extend({ sendingId: z.string().min(1).max(100).describe('The ID of the template, of the list, of the issue or of the campaign, or the label. `inline`: transactional messages that had no template.') });
const historyParam = databaseIdParam.extend({ kind: z.enum(HISTORY_KINDS), sendingId: reportParam.shape.sendingId });
const historyKind = z.enum(HISTORY_KINDS);
const query = z.object({ ...rangeFields, test: testInQuery }).strict();

const history = z
  .object({ since: z.date().nullable().describe('EM-108: from when there is detail. Null: nothing was copied yet.'), behindSince: z.date().nullable().describe('Events recorded since then are still to be copied. Null: none.') })
  .describe('What the event store holds of this email database.');
const NEEDS_STORE = 'Needs the event store (Foundations FD-009): `analytics_not_enabled` says what would enable it, `analytics_unavailable` that it is away.';

export function emailReportRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId';
    const tags = ['Email reports'];
    const viewer = async (request: Parameters<typeof requireManagementPrincipal>[1]) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireEmailDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, 'viewer');
      return { principal, database };
    };
    const asked = async (request: Parameters<typeof viewer>[0], reply: unknown, test?: boolean) => {
      const { principal, database } = await viewer(request);
      return { database, by: { principal, test, signal: clientGoneSignal(reply as FastifyReply) } };
    };

    app.get(
      `${base}/overview`,
      { schema: { tags, summary: 'Read the Overview', description: 'EM-104. Messages by stream and day, each rate against the range before, contacts and what each list gained and lost, the reputation score, and what needs attention. Nothing of the test connection is in it.', params: databaseIdParam, querystring: z.object(rangeFields).strict(), response: { 200: overviewSchema, ...errorsFor(400, 401, 403, 404) } } },
      async (request) => readOverview(ctx, (await viewer(request)).database, request.query),
    );

    app.get(
      `${base}/reports/:kind`,
      {
        schema: {
          tags, summary: 'List the reports of a kind', description: 'EM-081. Every template, list, issue, campaign or label with messages in the range, the most used first, 200 at most.', params: kindParam, querystring: query,
          response: { 200: z.object({ kind: z.enum(REPORT_KINDS), range, testConnection: z.boolean(), total: z.int(), reports: z.array(z.object({ id: z.string(), name: z.string().nullable(), figures, rates: rateValues })) }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => listReports(ctx, (await viewer(request)).database, request.params.kind, request.query),
    );

    app.get(
      `${base}/reports/:kind/:sendingId`,
      {
        schema: {
          tags, summary: 'Read a report',
          description: 'EM-100 to EM-103. What became of the messages of a template, of the confirmations of a list, of an issue, of a campaign, or of a label, with every rate and what it is a rate of, by day, language, link and recipient domain. Read from counters, which stay when the messages are deleted. Of an issue or a campaign, its whole life when no range is given, with its waves, its test, its goal, who was left out and what follows it; it goes when it is deleted. `GET …/export/report?kind=…&sending=…` gives it as a file.',
          params: reportParam, querystring: query, response: { 200: reportSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => readWholeReport(ctx, (await viewer(request)).database, request.params.kind, request.params.sendingId, request.query),
    );

    const counts = { accepted: n, delivered: n, bouncedHard: n, complained: n };
    app.get(
      `${base}/reports/:kind/:sendingId/hours`,
      {
        schema: {
          tags, summary: 'Read a report by hour', description: `EM-105. 31 days at most, the last seven when no range is given. ${NEEDS_STORE}`, params: historyParam, querystring: query,
          response: { 200: z.object({ range, hours: z.array(z.object({ hour: z.date(), ...counts, bouncedSoft: n, failed: n, unsubscribed: n, clicks: n, machineClicks: n, opens: n, machineOpens: n })).describe('What was reported in each hour. One without anything is left out, and a delivery that only a click or a complaint proved is in the report and not here.'), history }), ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const { test, ...input } = request.query;
        const { database, by } = await asked(request, reply, test);
        return readHours(ctx, database, request.params.kind, request.params.sendingId, input, by);
      },
    );

    app.get(
      `${base}/reports/:kind/:sendingId/time-to-click`,
      {
        schema: {
          tags, summary: 'Read how long people take to click', description: `EM-105. From the delivery to the first click of a person, for the messages tracked individually that arrived in the range. ${NEEDS_STORE}`, params: historyParam, querystring: query,
          response: {
            200: z.object({ range: range.nullable(), messagesClicked: n, medianSeconds: n.nullable(), ninetiethSeconds: n.nullable().describe('Nine of ten were clicked by then.'), within: z.array(z.object({ name: z.string(), seconds: n, messages: n.describe('Clicked within that time.') })), note: z.string(), history }),
            ...errorsFor(400, 401, 403, 404, 409, 503),
          },
        },
      },
      async (request, reply) => {
        const { test, ...input } = request.query;
        const { database, by } = await asked(request, reply, test);
        return readTimeToClick(ctx, database, request.params.kind, request.params.sendingId, input, by);
      },
    );

    app.get(
      `${base}/history/sendings`,
      {
        schema: {
          tags, summary: 'Compare sendings', description: `EM-105. The hundred last of a kind side by side, over all the event store keeps. ${NEEDS_STORE}`, params: databaseIdParam, querystring: z.object({ kind: historyKind.default('transactional'), test: testInQuery }).strict(),
          response: { 200: z.object({ kind: historyKind, sendings: z.array(z.object({ id: z.string(), name: z.string().nullable(), firstAt: z.date(), lastAt: z.date(), ...counts, unsubscribed: n, clicks: n, opens: n })), history }), ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const { database, by } = await asked(request, reply, request.query.test);
        return compareSendings(ctx, database, request.query.kind, by);
      },
    );

    app.get(
      `${base}/history/recipient-domains`,
      {
        schema: {
          tags, summary: 'Follow recipient domains', description: `EM-105. What was reported of the messages to each, by day or week, of every sending together. ${NEEDS_STORE}`, params: databaseIdParam,
          querystring: query.extend({ domain: z.string().min(1).max(253).optional().describe('One, such as gmail.com. Otherwise the ten with the most messages.'), interval: z.enum(['day', 'week']).default('day').describe('Weeks begin on Monday.') }),
          response: { 200: z.object({ range, interval: z.enum(['day', 'week']), domains: z.array(z.object({ domain: z.string(), points: z.array(z.object({ day: z.string(), ...counts })) })), history }), ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const { test, ...input } = request.query;
        const { database, by } = await asked(request, reply, test);
        return readDomainTrend(ctx, database, input, by);
      },
    );
  };
}
