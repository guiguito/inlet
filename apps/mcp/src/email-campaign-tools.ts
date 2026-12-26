import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SENDING_STATES } from '@inlet/shared/email';
import { InletError, type InletClient } from './client.js';
import { assertNamed, withPlanOfDraft, audience, destroys, HELD, page, queryOf, reads, sendingFields, writes } from './email-sending-tools.js';
import { data, emailDatabaseId, guard, json } from './email-tools.js';

/** Campaigns as they are written, who they are for, and the calendar (Email PRD 8.3, Email Campaigns 3.1). What is done with one is in `email-sending-tools.ts`. */

const campaignId = z.string().describe('The campaign’s identifier, like cmp_3vq8n2mx7kcd.');
const stream = z.enum(['marketing', 'service']).optional().describe('`marketing`, the default, goes to the subscribers of a list. `service` concerns how people use the product, reaches them whatever their lists, and only a signed-in Admin sends it.');
const listId = z.string().nullable().optional().describe('The ID or the key of the list, for a marketing one.');

export function registerEmailCampaignTools(server: McpServer, client: InletClient): void {
  const at = (id: string, path: string) => `/v1/email-databases/${id}${path}`;

  server.registerTool(
    'list_email_campaigns',
    {
      title: 'List the campaigns',
      description: `Newest first, each with its state, its revision and \`figures\`, over its whole life: recipients, accepted, delivered, clicks, unsubscribed, goalReached. Null figures: no message was made yet; null clicks: nobody counts them. get_email_report has the rest. Follow nextCursor until it is null. \`held\` waits for somebody: read the one it is, which says for whom and what for.`,
      inputSchema: {
        emailDatabaseId, state: z.enum(SENDING_STATES).optional(), listId: z.string().optional(),
        from: z.string().optional().describe('YYYY-MM-DD, with `to`: those that began in these days, are to begin in them, or, of a draft, were made in them.'),
        to: z.string().optional().describe('YYYY-MM-DD, included.'),
        ...page,
      },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, ...filter }) => guard(async () => data(await client.request('GET', at(id, `/campaigns${queryOf(filter)}`)))),
  );

  server.registerTool(
    'get_email_campaign',
    {
      title: 'Read a campaign',
      description: `What is written, with bodies as Markdown, and the \`revision\` that a save or a sending needs; its state and why; \`waves\`, \`nextWave\`, \`guard\`, \`news\`, \`test\` and \`goal\` once it has started; \`waits\` when released messages wait for the daily quota, with \`until\` and \`expectedEnd\`, which ends by itself: do not send again. \`changesNotInVersion\`: what is written differs from what is scheduled. \`updateAvailable\`: the brand, the sender or the list changed since. ${HELD}`,
      inputSchema: { emailDatabaseId, campaignId },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, campaignId: one }) => guard(async () => data(await client.request('GET', at(id, `/campaigns/${one}?body=markdown`)))),
  );

  server.registerTool(
    'save_email_campaign',
    {
      title: 'Create or change a campaign',
      description:
        'A draft, which nothing sends until preflight_email_sending and send_email_sending or schedule_email_sending. Without campaignId, creates one from a `name`, with `templateId` for the content of a template. With it, changes only what is passed, each field whole, and needs the `revision` you read: stale_revision means somebody saved since. What is scheduled keeps the version it has until update_scheduled_email_sending. One that has started takes its `guard` alone here, and no looser one from a key. `archived`, passed alone, takes one that is over out of the list, or brings it back; its report stays. An exemption from the frequency cap is a signed-in Admin’s, and goes when you change the content or the audience.',
      inputSchema: {
        emailDatabaseId, campaignId: campaignId.optional(),
        revision: z.int().min(0).optional().describe('Required with campaignId.'),
        name: z.string().optional(), stream, listId,
        templateId: z.string().optional().describe('At creation, in place of `content`.'),
        senderId: z.string().nullable().optional().describe('Null: the default sender of the stream.'),
        senderName: z.string().nullable().optional().describe('In place of the name of the sender.'),
        brandId: z.string().nullable().optional(),
        ...sendingFields,
        archived: z.boolean().optional(),
      },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, campaignId: one, revision, archived, ...fields }) =>
      guard(async () => {
        if (archived !== undefined) {
          if (one === undefined || Object.values(fields).some((value) => value !== undefined)) throw new InletError(400, 'validation_failed', 'Pass `archived` with campaignId, and nothing else to change.');
          return data(await client.request('POST', at(id, `/campaigns/${one}/archive`), { archived }));
        }
        if (one === undefined) return data(await client.request('POST', at(id, '/campaigns?body=markdown'), fields));
        const path = at(id, `/campaigns/${one}?body=markdown`);
        return data(await client.request('PATCH', path, { revision, ...(await withPlanOfDraft(client, path, fields)) }));
      }),
  );

  server.registerTool(
    'duplicate_email_campaign',
    { title: 'Copy a campaign', description: 'A draft with all its settings and none of its results, from any state. It is for the same audience: to write only to those that a finished one did not reach, follow_up_email_sending.', inputSchema: { emailDatabaseId, campaignId }, annotations: writes },
    async ({ emailDatabaseId: id, campaignId: one }) => guard(async () => data(await client.request('POST', at(id, `/campaigns/${one}/duplicate`)))),
  );

  server.registerTool(
    'delete_email_campaign',
    {
      title: 'Permanently delete a campaign',
      description: 'With its report once it was sent, and with everything that follows it: `followUps` of get_email_campaign says how many, so tell the user first. To keep the report, archive it with save_email_campaign. Refused with sending_state_conflict while it or one of these is under way. Pass the campaign’s exact name as confirm.',
      inputSchema: { emailDatabaseId, campaignId, confirm: z.string().describe('The campaign’s exact name.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, campaignId: one, confirm }) =>
      guard(async () => {
        const path = at(id, `/campaigns/${one}`);
        assertNamed('This campaign', (await client.request<{ name: string }>('GET', path)).name, confirm);
        return json(await client.request('DELETE', path));
      }),
  );

  server.registerTool(
    'count_email_audience',
    {
      title: 'Count who a campaign would reach',
      description: 'As it is saved, or with the changes passed here, which are not saved: `recipients`, who is left out and why, the languages they read, and the 25 newest contacts. For building an audience. The number to confirm before a sending is that of preflight_email_sending, which also counts an issue.',
      inputSchema: {
        emailDatabaseId, campaignId, stream, listId, audience: audience.optional(), holdoutPercent: sendingFields.holdoutPercent,
        compare: z.object({ from: z.number().min(0).max(1), to: z.number().min(0).max(1) }).optional().describe('With a holdout: the share who would reach the goal by themselves and the one you hope for, such as 0.1 and 0.12. `comparison` says how many people it takes to see the difference.'),
      },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, campaignId: one, ...body }) => guard(async () => data(await client.request('POST', at(id, `/campaigns/${one}/audience`), body))),
  );

  server.registerTool(
    'get_email_calendar',
    {
      title: 'Read the calendar of issues and campaigns',
      description: 'What left and what is to leave, by day, across newsletters and campaigns, without drafts. Read it before proposing a time: `sameList` names the others of that day which go to the same list. A `wave` is a later wave of one that started another day. 366 days at most; `truncated` means that the latest are missing.',
      inputSchema: { emailDatabaseId, from: z.string().describe('YYYY-MM-DD, in the timezone of the email database.'), to: z.string().describe('YYYY-MM-DD, included.') },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, ...range }) => guard(async () => json(await client.request('GET', at(id, `/calendar${queryOf(range)}`)))),
  );
}
