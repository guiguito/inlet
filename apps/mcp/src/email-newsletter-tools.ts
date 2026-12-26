import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { EMBEDDING_MODES } from '@inlet/shared';
import { newsletterAsksPatchSchema, newsletterPagesPatchSchema, newsletterWordsSchema, SENDING_STATES } from '@inlet/shared/email';
import { InletError, type InletClient } from './client.js';
import { content } from './email-content-tools.js';
import { assertNamed, withPlanOfDraft, destroys, HELD, page, queryOf, reads, sendingFields, writes } from './email-sending-tools.js';
import { data, emailDatabaseId, guard, json } from './email-tools.js';

/** Newsletters, their issues and their public pages (Email PRD 8.3, Email Content and Newsletters EM-460 to EM-487). What is done with an issue is in `email-sending-tools.ts`. */

const newsletterId = z.string().describe('The newsletter’s identifier, like nwl_3vq8n2mx7kcd.');
const issueId = z.string().describe('The issue’s identifier, like iss_3vq8n2mx7kcd.');

export function registerEmailNewsletterTools(server: McpServer, client: InletClient): void {
  const at = (id: string, path: string) => `/v1/email-databases/${id}${path}`;

  // --- Newsletters ----------------------------------------------------------------

  server.registerTool(
    'list_newsletters',
    { title: 'List the newsletters', description: 'All of them, by name, each whole: its list, its address, its sender, its languages, its pages and how many people read it.', inputSchema: { emailDatabaseId }, annotations: reads },
    async ({ emailDatabaseId: id }) => guard(async () => json(await client.request('GET', at(id, '/newsletters')))),
  );

  server.registerTool(
    'get_newsletter',
    {
      title: 'Read a newsletter',
      description: 'Its settings, with the `revision` a save needs, the address of its subscribe page and its readers. Its people are those of the list `listId`: list_email_contacts with that list, and the confirmation and welcome messages with list_email_lists.',
      inputSchema: { emailDatabaseId, newsletterId },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, newsletterId: one }) => guard(async () => json(await client.request('GET', at(id, `/newsletters/${one}`)))),
  );

  server.registerTool(
    'save_newsletter',
    {
      title: 'Create or change a newsletter',
      description:
        'Without newsletterId, creates one from a `name`, with a list of its own, public and with double opt-in, and its public pages on at once: say so. With it, changes only what is passed and needs the `revision` you read (stale_revision otherwise). Its pages change at once; an issue that is scheduled or under way keeps the sender, the brand and the choices it had. Sends nothing. A key switches `frequencyCap` and `quietHours` on, and never off (insufficient_scope).',
      inputSchema: {
        emailDatabaseId, newsletterId: newsletterId.optional(),
        revision: z.int().min(0).optional().describe('Required with newsletterId.'),
        name: z.string().optional(), description: z.string().optional(),
        slug: z.string().optional().describe('Of its address, /n/{slug}. Made of the name, and free, when left out. The former one redirects.'),
        senderId: z.string().nullable().optional(), brandId: z.string().nullable().optional().describe('Null: that of its sender.'),
        timezone: z.string().optional().describe('In which its issues are scheduled.'),
        defaultLanguage: z.string().optional(), languages: z.array(z.string()).optional(),
        words: z.record(z.string(), newsletterWordsSchema).optional().describe('Your own words on its pages, by language. Replaces them all; Inlet’s own are shown for what is left out.'),
        pages: newsletterPagesPatchSchema.optional().describe('What is on. Only the switches that change. Without `archive` there is neither reader nor feed.'),
        asks: newsletterAsksPatchSchema.optional().describe('What the form asks beside the address.'),
        embedding: z.enum(EMBEDDING_MODES).optional().describe('Who may show the form in a frame.'), embedOrigins: z.array(z.string()).optional().describe('For `listed`.'),
        frequencyCap: z.boolean().optional().describe('Its issues count toward the frequency cap, and skip whoever is over it.'),
        quietHours: z.boolean().optional().describe('Its issues wait for the end of the quiet hours.'),
      },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, newsletterId: one, revision, ...body }) =>
      guard(async () => json(one === undefined ? await client.request('POST', at(id, '/newsletters'), body) : await client.request('PATCH', at(id, `/newsletters/${one}`), { revision, ...body }))),
  );

  server.registerTool(
    'get_newsletter_report',
    {
      title: 'Read what a newsletter brought',
      description: 'Its readers gained and lost by day and by language; the figures of its public pages, from views to sign-ups to confirmed subscriptions, by placement, by issue and by where visitors came from; and what each issue did by mail. Pages count events and never people: say views, not visitors. `mail` is over the whole life of an issue, whatever the days. get_email_report has the detail of one issue.',
      inputSchema: { emailDatabaseId, newsletterId, days: z.literal([7, 30, 90, 365]).optional().describe('Today included. 30 when left out.') },
      annotations: reads,
    },
    // The addresses that visitors came from are theirs to write.
    async ({ emailDatabaseId: id, newsletterId: one, days }) => guard(async () => data(await client.request('GET', at(id, `/newsletters/${one}/report${queryOf({ days })}`)))),
  );

  server.registerTool(
    'delete_newsletter',
    {
      title: 'Permanently delete a newsletter',
      description: 'Its list with every subscription, its issues, their reports and its public pages go at once. First call it without confirm: nothing is deleted, and the answer says how many readers, issues and reports would go. Tell the user, then pass the newsletter’s exact name as confirm. Refused with list_in_use while an issue, or a campaign to its list, is scheduled, held or under way.',
      inputSchema: { emailDatabaseId, newsletterId, confirm: z.string().optional().describe('The newsletter’s exact name. Left out: what would go.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, newsletterId: one, confirm }) =>
      guard(async () => json(confirm === undefined ? await client.request('GET', at(id, `/newsletters/${one}/deletion-impact`)) : await client.request('DELETE', at(id, `/newsletters/${one}${queryOf({ confirm })}`)))),
  );

  // --- Issues ---------------------------------------------------------------------

  server.registerTool(
    'list_newsletter_issues',
    {
      title: 'List the issues of a newsletter',
      description: `Newest first, each with its state, its page and \`figures\` over its whole life, null until messages are made. \`archived\` true lists those that were deleted once sent, whose reports are kept. Follow nextCursor until it is null. \`held\` waits for somebody: read the one it is, which says for whom and what for.`,
      inputSchema: { emailDatabaseId, newsletterId, state: z.enum(SENDING_STATES).optional(), ...page },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, newsletterId: one, ...filter }) => guard(async () => data(await client.request('GET', at(id, `/newsletters/${one}/issues${queryOf(filter)}`)))),
  );

  server.registerTool(
    'get_newsletter_issue',
    {
      title: 'Read an issue',
      description: `What is written, with bodies as Markdown, and the \`revision\` that a save or a sending needs; its state and why; its page (\`issue\`); its waves, test and goal once it has started. Its list, sender and brand are those of its newsletter. With \`page\` true, the text of its public page alone, corrections included: read it before you correct the page. ${HELD}`,
      inputSchema: { emailDatabaseId, issueId, page: z.boolean().optional().describe('True: what its public page says, in place of what is written.') },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, issueId: one, page: ofPage }) => guard(async () => data(await client.request('GET', at(id, `/issues/${one}${ofPage ? '/web-page' : ''}?body=markdown`)))),
  );

  server.registerTool(
    'save_newsletter_issue',
    {
      title: 'Write or change an issue',
      description:
        'A draft, which nothing sends until preflight_email_sending and send_email_sending or schedule_email_sending. Pass newsletterId and a `name`, its title, to write a new one, with `templateId` for the content of a template; or issueId, what changes, each field whole, and the `revision` you read (stale_revision otherwise). It goes to the readers of its newsletter, narrowed by `audience`. What is scheduled keeps the version it has until update_scheduled_email_sending. One that has started takes its `guard` alone here, and no looser one from a key. `public` changes at any time and at once: false makes its page answer 404. The list, the sender and the brand are changed with save_newsletter.',
      inputSchema: {
        emailDatabaseId, newsletterId: newsletterId.optional(), issueId: issueId.optional(),
        revision: z.int().min(0).optional().describe('Required with issueId.'),
        name: z.string().optional(),
        slug: z.string().optional().describe('Of its page. Made of the title when left out, and fixed once it was published or sent.'),
        public: z.boolean().optional(),
        templateId: z.string().optional().describe('For a new one, in place of `content`.'),
        ...sendingFields,
      },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, newsletterId: newsletter, issueId: one, revision, ...fields }) =>
      guard(async () => {
        if ((newsletter === undefined) === (one === undefined)) throw new InletError(400, 'validation_failed', 'Pass newsletterId to write a new issue, or issueId to change one.');
        if (one === undefined) return data(await client.request('POST', at(id, `/newsletters/${newsletter}/issues?body=markdown`), fields));
        const path = at(id, `/issues/${one}?body=markdown`);
        return data(await client.request('PATCH', path, { revision, ...(await withPlanOfDraft(client, path, fields)) }));
      }),
  );

  server.registerTool(
    'duplicate_newsletter_issue',
    { title: 'Copy an issue', description: 'A draft with its editions and settings, an address of its own and none of its results, from any state.', inputSchema: { emailDatabaseId, issueId }, annotations: writes },
    async ({ emailDatabaseId: id, issueId: one }) => guard(async () => data(await client.request('POST', at(id, `/issues/${one}/duplicate`)))),
  );

  server.registerTool(
    'publish_newsletter_issue_on_web',
    {
      title: 'Publish an issue on the web, or correct its page',
      description: 'Without `title` and `content`: puts an issue on its public page, where anybody reads it, as it is written or scheduled. No message leaves, it needs no key sending, and it can still be sent. Its address can never change afterwards, even once it is private again. Ask the user first. With one of them, corrects the page of an issue that is public or was sent, in the archive and the feed too (`content` replaces every language: begin with that of get_newsletter_issue with `page` true): nothing that was sent changes, and the page says when it was corrected. save_newsletter_issue with `public` false takes a page away.',
      inputSchema: {
        emailDatabaseId, issueId, revision: z.int().min(0).describe('The one you read and showed. stale_revision when somebody saved since.'),
        title: z.string().optional(), content: content.optional(),
      },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, issueId: one, revision, ...correction }) =>
      guard(async () =>
        data(Object.values(correction).some((value) => value !== undefined)
          ? await client.request('PATCH', at(id, `/issues/${one}/web-page?body=markdown`), { revision, ...correction })
          : await client.request('POST', at(id, `/issues/${one}/publish-web`), { revision }))),
  );

  server.registerTool(
    'delete_newsletter_issue',
    {
      title: 'Delete an issue',
      description: 'One of which nothing has left is deleted for good. One that was sent leaves the archive and its page answers 404, but its report is kept: `deleted` is then false, and the answer says so. `report` true deletes that too, with everything that follows the issue (`followUps` of get_newsletter_issue). Refused with sending_state_conflict while it is under way. Pass the issue’s exact title as confirm.',
      inputSchema: { emailDatabaseId, issueId, confirm: z.string().describe('The issue’s exact title.'), report: z.boolean().optional().describe('True: its report too, for good.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, issueId: one, confirm, report }) =>
      guard(async () => {
        const path = at(id, `/issues/${one}`);
        assertNamed('This issue', (await client.request<{ name: string }>('GET', path)).name, confirm);
        const answer = await client.request<{ deleted: boolean }>('DELETE', `${path}${queryOf({ report })}`);
        return { content: [...json(answer).content, ...(answer.deleted ? [] : [{ type: 'text' as const, text: 'It had been sent, so its report was kept: it is out of the archive, and its page answers 404. To delete the report as well, call again with report true.' }])] };
      }),
  );
}
