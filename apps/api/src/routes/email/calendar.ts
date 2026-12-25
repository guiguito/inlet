import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailStreamEnum } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import { readCalendar } from '../../services/email/calendar.js';
import { rangeFields } from '../../services/email/days.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { sendingStateSchema } from './sendings.js';

/** The calendar of issues and campaigns (Email Content and Newsletters EM-479). */

const entry = z.object({
  day: z.string().describe('In the timezone of the email database.'),
  at: z.date(),
  what: z.enum(['starts', 'wave']).describe('`starts`: when it began, or is to begin. `wave`: a wave that left on a later day, or its next one, which leaves by itself if nothing holds it back. The waves after that have no time yet.'),
  id: z.string(),
  kind: z.enum(['issue', 'campaign']),
  name: z.string(),
  state: sendingStateSchema,
  stream: z.enum(emailStreamEnum.enumValues).nullable(),
  listId: z.string().nullable(),
  list: z.string().nullable(),
  newsletterId: z.string().nullable(),
  newsletter: z.string().nullable(),
  recipients: z.int().nullable().describe('How many it was drawn for, without those held out; before it starts, how many were confirmed; of a wave, how many it takes.'),
  sameList: z.array(z.string()).describe('The others of that day which go to the same list, or to everybody. Two lists may share people too: whoever is on both receives both, which the frequency cap bounds.'),
});

export function emailCalendarRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/email-databases/:databaseId/calendar',
      {
        schema: {
          tags: ['Email issues and campaigns'], summary: 'Read the calendar', description: 'EM-479. Viewer or above. What left and what is to leave, across newsletters and campaigns, by day. 366 days at most. Drafts are not in it.', params: databaseIdParam,
          querystring: z.object({ from: rangeFields.from.unwrap(), to: rangeFields.to.unwrap() }).strict(),
          response: { 200: z.object({ range: z.object({ from: z.string(), to: z.string(), timezone: z.string() }), truncated: z.boolean().describe('More than 2,000 issues and campaigns are in these days, and the latest are left out. Ask for a shorter range.'), entries: z.array(entry).describe('The earliest first.') }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readCalendar(ctx, database, request.query);
      },
    );
  };
}
