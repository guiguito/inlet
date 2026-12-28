import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { TAG_COLORS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import { requireSupportDatabase } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { REPORT_SPLITS, readReport } from '../../services/support/reports.js';
import { clientGoneSignal } from '../../services/analytics-query.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** The report of a support database (Customer Support 6.9, 7.2 and 7.3). A secret key or a session. */

const n = z.int();
const day = z.iso.date('A date is YYYY-MM-DD, and is in the calendar.');
const times = (what: string) => z.object({ count: n.describe('How many conversations it is of.'), median: n.nullable(), p90: n.nullable().describe('Nine of ten took as long or less.') }).describe(`SU-121: ${what} In seconds, to the minute, nights and weekends included. Conversations that the team opened are left out.`);
const figures = {
  opened: n,
  solved: n.describe('Times a conversation was solved: one that was opened again and solved once more counts twice.'),
  reopened: n.describe('Times a conversation was opened again after it was solved.'),
  firstReply: times('From the person’s first message to the first reply that left, an acknowledgement apart, by the day the conversation was opened. One without a reply yet is not in it.'),
  solution: times('From the person’s first message to the last time it was solved, by the day of that solution.'),
  ratings: z.object({ answers: n, share: z.number().nullable().describe('Of Yes, from 0 to 1. Null below 10 answers.') }).describe('SU-125: whether it solved the problem, by the day of the solution.'),
};
const figuresSchema = z.object(figures);
const waiting = z.object({ count: n, oldestSince: z.date().nullable().describe('When the longest wait began.') }).describe('Conversations that wait for the team now, whatever the range: those of the view To answer.');
const range = z.object({ from: z.string(), to: z.string() });

const reportSchema = z.object({
  range: range.describe('Both days included.'),
  previousRange: range.describe('As many days, just before.'),
  timezone: z.string(),
  readAt: z.date().describe('A change of the last minute before it may be missing.'),
  waiting,
  current: figuresSchema,
  previous: figuresSchema,
  days: z.array(z.object({ day: z.string(), ...figures })).describe('Every day of the range.'),
  split: z
    .object({
      by: z.enum(REPORT_SPLITS),
      more: n.describe('Groups left out, past the 50 with the most conversations opened.'),
      groups: z.array(
        z.object({
          key: z.string().nullable().describe('`app` or `email`, the ID of a tag or of a member, or an app version. Null: none, or `others`.'),
          name: z.string().nullable().describe('Null for a member whose account is gone.'),
          others: z.boolean().describe('SU-123: every member but the reader, together, for who is not an Admin.'),
          waiting,
          current: figuresSchema,
          previous: figuresSchema,
        }),
      ),
    })
    .nullable()
    .describe('A conversation with two tags is in both groups.'),
  tags: z.array(z.object({ id: z.string(), name: z.string(), color: z.enum(TAG_COLORS), conversations: n, previous: n })).describe('SU-122: the ten tags with the most conversations opened in the range, and how many in the one before.'),
  versions: z
    .array(
      z.object({
        version: z.string(),
        conversations: n,
        previous: n,
        crashFree: z.array(z.object({ database: z.object({ id: z.string(), name: z.string() }), rate: z.number().describe('Of its sessions, from 0 to 1.'), sessions: n, lowConfidence: z.boolean().describe('Fewer than 100 sessions.') })).describe('Crash-free sessions over the same days, one for each analytics database that measures them and that the caller can read.'),
      }),
    )
    .describe('The ten app versions with the most.'),
  crashFreeMissing: z.boolean().describe('An analytics database did not answer within a second: `crashFree` may lack something.'),
});

export function supportReportRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/support-databases/:databaseId/report',
      {
        schema: {
          tags: ['Support databases'],
          summary: 'Read the report',
          description:
            'SU-120 to SU-125. Viewer or above. What was opened, solved and opened again over a range and over the one before, how long people waited, what waits now, and the tags and app versions with the most conversations. Kept when the conversations are deleted; those in Filtered are left out, and one that was merged counts once. Split by assignee, a member is named only to an Admin or to themselves. It is there to share the work, and ranks nobody. `support_busy` when it cannot be read in time.',
          params: databaseIdParam,
          querystring: z.strictObject({
            from: day.describe('The first day, in `timezone`.'),
            to: day.describe('The last day, included. At most 366 days.'),
            split: z.enum(REPORT_SPLITS).optional(),
            timezone: z.string().max(64).default('UTC').describe('An IANA name, such as Europe/Paris: that of the reader.'),
          }),
          response: { 200: reportSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request, reply) => {
        const gone = clientGoneSignal(reply);
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readReport(ctx, access, principal, request.query, gone);
      },
    );
  };
}
