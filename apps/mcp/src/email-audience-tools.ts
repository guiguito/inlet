import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SEGMENT_REFERENCE } from '@inlet/shared/email';
import { InletError, type InletClient } from './client.js';
import { data } from './email-people-tools.js';
import { emailDatabaseId, guard, json } from './email-tools.js';

/**
 * Many contacts at once (Email PRD 8.3, piece 6): segments, bulk changes, imports and exports. Nothing here
 * sends a message but confirmations and welcome messages asked for by name (EM-024). Addresses go in bodies only, as in the other tools about people.
 */

const segmentId = z.string().describe('The segment’s identifier, like seg_4k2m9x7q1v0b.');
const definition = z.record(z.string(), z.unknown()).describe(SEGMENT_REFERENCE);
const cursor = z.string().optional().describe('The nextCursor of the previous call.');

/** What list_email_contacts filters by. Strict: a filter misspelt, once dropped, would leave `{}`, which is every contact. */
const filter = z.strictObject({
  search: z.string().optional(),
  list: z.string().optional().describe('The ID or the key of a list the contact is on.'),
  subscription: z.enum(['pending', 'subscribed', 'unsubscribed']).optional().describe('With `list`.'),
  tag: z.string().optional(),
  language: z.string().optional(),
  suppression: z.enum(['hard_bounce', 'complaint', 'manual', 'unsubscribed_all', 'any', 'none']).optional(),
  source: z.enum(['user', 'key', 'import', 'bulk', 'public_page']).optional(),
  segment: z.string().optional().describe('The ID of a segment.'),
});

const reads = { readOnlyHint: true, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const destroys = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export function registerEmailAudienceTools(server: McpServer, client: InletClient): void {
  const at = (id: string, path: string) => `/v1/email-databases/${id}${path}`;

  // --- Segments -----------------------------------------------------------------

  server.registerTool(
    'list_email_segments',
    { title: 'List the segments', description: 'The saved rules over contacts, each with its definition. `problems` says why one can no longer be used, such as a list that was deleted. Count one with preview_email_segment.', inputSchema: { emailDatabaseId }, annotations: reads },
    async ({ emailDatabaseId: id }) => guard(async () => data(await client.request('GET', at(id, '/segments')))),
  );

  server.registerTool(
    'preview_email_segment',
    {
      title: 'Count the contacts of a segment',
      description:
        'How many contacts a saved segment, or a definition not saved yet, selects now, and the 25 newest. With rules on opens or clicks, `tracking` says how many contacts accept individual tracking and how many each rule can judge: tell the user, since the others match neither the rule nor its negation. segment_invalid names the path of each mistake. Pass segmentId or definition.',
      inputSchema: { emailDatabaseId, segmentId: segmentId.optional(), definition: definition.optional() },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, ...body }) => guard(async () => data(await client.request('POST', at(id, '/segments/preview'), body))),
  );

  server.registerTool(
    'save_email_segment',
    {
      title: 'Create or change a segment',
      description: 'Without segmentId, creates one: `name` and `definition` are needed, or `copyOf` alone, to change afterwards. With it, changes only what is passed; `definition` replaces the whole of it. Read list_email_attributes and list_email_lists first: a rule on an attribute or a list that does not exist is refused.',
      inputSchema: { emailDatabaseId, segmentId: segmentId.optional(), copyOf: z.string().optional().describe('The ID of a segment to duplicate.'), name: z.string().optional(), description: z.string().optional(), definition: definition.optional() },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, segmentId: one, copyOf, ...body }) =>
      guard(async () => {
        if (copyOf === undefined) return json(one === undefined ? await client.request('POST', at(id, '/segments'), body) : await client.request('PATCH', at(id, `/segments/${one}`), body));
        if (one !== undefined || Object.values(body).some((value) => value !== undefined)) throw new InletError(400, 'validation_failed', 'Pass copyOf alone. Then change the copy with its own ID as segmentId.');
        return json(await client.request('POST', at(id, `/segments/${copyOf}/duplicate`)));
      }),
  );

  server.registerTool(
    'delete_email_segment',
    {
      title: 'Permanently delete a segment',
      description: 'The rule only: no contact changes. Refused with segment_in_use while a scheduled sending or a flow uses it. Pass the segment’s exact name as confirm.',
      inputSchema: { emailDatabaseId, segmentId, confirm: z.string().describe('The segment’s exact name.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, segmentId: one, confirm }) =>
      guard(async () => {
        const { name } = await client.request<{ name: string }>('GET', at(id, `/segments/${one}`));
        if (confirm.trim() !== name) throw new InletError(400, 'confirmation_mismatch', `Refusing to continue. This segment is named "${name}", but the confirmation said "${confirm.trim()}". Read it first, then pass its name exactly.`);
        return json(await client.request('DELETE', at(id, `/segments/${one}`)));
      }),
  );

  // --- Many contacts --------------------------------------------------------------

  server.registerTool(
    'bulk_edit_email_contacts',
    {
      title: 'Change many contacts at once',
      description:
        'Adds or removes tags, subscribes, unsubscribes, takes off a list, or permanently deletes, on contactIds or on everything `filter` matches (`{}` is every contact). First call it without confirmContactCount: it changes nothing and answers `contacts`. Tell the user that number, and what will happen to them; once they agree, call again with confirmContactCount set to it. Up to 500 are changed by call: go on with `cursor` until nextCursor is null, all else the same. `subscribe` needs `consent`, where these people agreed: never invent it. Without one, `sendConfirmations` asks each of them by message instead, which is a sending to many: it needs key sending (key_sending_disabled otherwise), and the first answer’s `recipients` repeated as confirmRecipientCount. With a `consent`, `sendWelcome` sends the welcome message of the list, where it is on, to those it subscribes, under the same rule. Nothing else sends a message, and nobody who left is put back. A deletion cannot be undone.',
      inputSchema: {
        emailDatabaseId,
        contactIds: z.array(z.string()).max(1_000).optional(),
        filter: filter.optional(),
        action: z.object({
          do: z.enum(['add_tags', 'remove_tags', 'subscribe', 'unsubscribe', 'take_off', 'delete']).describe('`unsubscribe`: they asked to leave, and only they can come back. `take_off`: a correction, which can be undone.'),
          tags: z.array(z.string()).optional(),
          list: z.string().optional().describe('The ID or the key of a list.'),
          consent: z.string().optional().describe('With `subscribe`: kept as the proof on each contact.'),
        }),
        confirmContactCount: z.int().min(0).optional(),
        sendConfirmations: z.boolean().optional().describe('With `subscribe`, in place of `consent`: each person receives a message and joins the list only when they confirm.'),
        sendWelcome: z.boolean().optional().describe('With `subscribe` and `consent`. A person must have asked for it.'),
        confirmRecipientCount: z.int().min(0).optional().describe('With sendConfirmations or sendWelcome: the exact number of people who will receive a message, that a person has agreed to.'),
        cursor,
      },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, ...body }) => guard(async () => json(await client.request('POST', at(id, '/contacts/bulk'), body))),
  );

  // --- Imports ----------------------------------------------------------------------

  server.registerTool(
    'import_email_contacts',
    {
      title: 'Import contacts or suppressions from CSV',
      description:
        'In two calls. First pass `csv`, the rows as text with a header, under 1 MB: nothing is written, and `preview.columns` shows what each column seems to be. Show the user that mapping. Then pass importId to start, with `columns` when the proposal is wrong, and follow it with get_email_import. Subscribing to `list` needs `consent`, where these people agreed, in the user’s words: ask for it, never invent it. Where nobody can say, `sendConfirmations` asks each of them by message instead, which is a sending to many: it needs key sending (key_sending_disabled otherwise), and the exact number as confirmRecipientCount. Left out, recipient_count_mismatch gives the number and nothing starts: tell the user, and repeat it once they agree. `sendWelcome`, with a `consent`, sends those who join the welcome message of the list, where it is on, under the same rule. Nothing else sends a message. A person who left or is suppressed is never subscribed or asked, no address changes, and an empty cell changes nothing. A larger file is uploaded in the interface.',
      inputSchema: {
        emailDatabaseId,
        csv: z.string().optional().describe('The first call.'),
        kind: z.enum(['contacts', 'suppressions']).optional().describe('With csv. `suppressions`: addresses that must not be written to. Default contacts.'),
        importId: z.string().optional().describe('The second call: the id the first one answered.'),
        columns: z
          .array(z.object({ column: z.int().describe('From 0.'), to: z.string().describe('address, userId, firstName, lastName, company, language, timezone, tags, status, tracking, attribute (with key and type), list (its state on the list named), listSince, listConsent, createdAt, and for suppressions address, status, note, leftList.'), key: z.string().optional(), type: z.enum(['text', 'number', 'boolean', 'instant', 'typed']).optional(), list: z.string().optional() }))
          .optional()
          .describe('All the columns to import. The proposal when left out.'),
        list: z.string().optional().describe('The ID or the key of the list they join, or that the `status` column is about.'),
        consent: z.string().optional(),
        sendConfirmations: z.boolean().optional().describe('With importId, in place of `consent`: each person receives a message and joins the list only when they confirm.'),
        sendWelcome: z.boolean().optional().describe('With importId and `consent`. A person must have asked for it.'),
        confirmRecipientCount: z.int().min(0).optional().describe('With sendConfirmations or sendWelcome: the exact number of people who will receive a message, that a person has agreed to.'),
        trackingConsent: z.string().optional().describe('Where they agreed to individual tracking, for a `tracking` column.'),
        statuses: z.record(z.string(), z.enum(['subscribed', 'unsubscribed', 'pending', 'hard_bounce', 'complaint', 'manual', 'unsubscribed_all', 'ignore'])).optional().describe('What the words of the `status` column mean, when they are not the usual ones.'),
        tags: z.array(z.string()).optional().describe('Added to every contact, so that this import can be found again.'),
        header: z.boolean().optional().describe('False when the first line is a contact.'),
      },
      // It may send to many.
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, csv, kind, importId, ...start }) =>
      guard(async () => {
        if ((csv === undefined) === (importId === undefined)) throw new InletError(400, 'validation_failed', 'Pass csv to upload rows, or importId to start what was uploaded.');
        if (importId !== undefined) return data(await client.request('POST', at(id, `/imports/${importId}/start`), start));
        return data(await client.request('POST', at(id, `/imports?kind=${kind ?? 'contacts'}`), { csv }));
      }),
  );

  server.registerTool(
    'get_email_import',
    {
      title: 'Follow an import',
      description: 'Its state and figures: contacts created, updated, unchanged, refused, and leftAlone, those written without the subscription asked because they had left or are suppressed. `problems` holds the line and reason of what was refused or left out, 200 lines at a time; pass the last `problemsCursor` for more. Without importId, the latest imports.',
      inputSchema: { emailDatabaseId, importId: z.string().optional(), problemsCursor: z.string().optional() },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, importId, problemsCursor }) =>
      guard(async () => {
        if (importId === undefined) return data(await client.request('GET', at(id, '/imports')));
        const [found, { problems, nextCursor }] = await Promise.all([
          client.request<object>('GET', at(id, `/imports/${importId}`)),
          client.request<{ problems: unknown[]; nextCursor: string | null }>('GET', at(id, `/imports/${importId}/problems${problemsCursor === undefined ? '' : `?cursor=${encodeURIComponent(problemsCursor)}`}`)),
        ]);
        return data({ ...found, problems, problemsCursor: nextCursor });
      }),
  );

  // --- Exports ----------------------------------------------------------------------

  server.registerTool(
    'export_email_data',
    {
      title: 'Export contacts, suppressions, messages, templates or a report',
      description:
        '`contacts` with their lists, consent and suppressions, those `filter` matches; `suppressions` with who left which list, which any tool that writes to these people next must have; `messages` of one `sending`, without their content; `people`, everybody an issue or a campaign was drawn for, with what became of their message; `templates` with their drafts; `issues` of one `newsletter`, with what is written of each and its figures; `report`, the figures of get_email_report as rows, for `kind` and `sending`; `contact`, everything held of the one named by contactId, to answer a person who asks. As JSON, a page at a time: follow nextCursor until it is null. The interface and GET …/export/{what} give whole files, as CSV too.',
      inputSchema: {
        emailDatabaseId,
        what: z.enum(['contacts', 'suppressions', 'messages', 'people', 'templates', 'issues', 'report', 'contact']),
        contactId: z.string().optional().describe('For `contact`.'),
        sending: z.string().optional().describe('For `messages`: the ID of a template, of a list for its confirmations, of an issue or a campaign, or `inline` for transactional messages without a template. For `people`: of an issue or a campaign. For `report`: the same, or a label.'),
        newsletter: z.string().optional().describe('For `issues`: the ID of the newsletter.'),
        kind: z.enum(['transactional', 'confirmation', 'issue', 'campaign', 'label']).optional().describe('For `report`.'),
        preset: z.string().optional().describe('For `report`: a range as get_email_report has them.'),
        filter: filter.optional().describe('For `contacts`.'),
        limit: z.int().min(1).max(1_000).optional().describe('Default 100, and at most 20 for templates and issues.'),
        cursor,
      },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, what, contactId, filter: matching, ...page }) =>
      guard(async () => {
        if (what !== 'contact') return data(await client.request('POST', at(id, `/export/${what}`), { ...matching, ...page }));
        if (contactId === undefined) throw new InletError(400, 'validation_failed', 'Pass the contactId whose record you want. find_email_contact gives it from an address.');
        return data(await client.request('GET', at(id, `/contacts/${contactId}/export`)));
      }),
  );
}
