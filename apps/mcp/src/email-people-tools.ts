import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InletError, type InletClient } from './client.js';
import { content } from './email-content-tools.js';
import { data, emailDatabaseId, guard, json } from './email-tools.js';
import { CONVERSATIONS_ADDED, withConversations } from './support-tools.js';

/**
 * Contacts, lists and suppressions (Email PRD 8.3, piece 3). An address goes in a request's body,
 * never in its path, and what people outside the team wrote is answered with a notice (EM-156).
 */

const contactId = z.string().describe('The contact’s identifier, like ctc_7h2k9m4q1x0b.');
const listId = z.string().describe('The list’s identifier, like lst_5waxfxyby3st.');
const cursor = z.string().optional().describe('The nextCursor of a previous call.');
const limit = z.int().min(1).max(200).optional().describe('Default 50.');
const suppressionReason = z.enum(['hard_bounce', 'complaint', 'manual', 'unsubscribed_all']);
const who = {
  contactId: contactId.optional(),
  address: z.string().optional(),
  userId: z.string().optional().describe('The ID the product’s backend and the SDK use for this person.'),
};

const subscription = z.object({
  list: z.string().describe('The ID or the key of a list.'),
  state: z.enum(['subscribed', 'unsubscribed', 'removed']).optional(),
  consent: z.string().optional().describe('Where the person already agreed and confirmed, in words kept as the proof. Never invent it.'),
  askAgain: z.boolean().optional(),
});
const contact = z.object({
  address: z.string().optional(),
  userId: z.string().nullable().optional(),
  changeAddress: z.boolean().optional().describe('One contact at a time: `address` is the new address of the contact with this userId.'),
  moveUserId: z.boolean().optional().describe('Take the user ID from the contact that holds it.'),
  firstName: z.string().nullable().optional(),
  lastName: z.string().nullable().optional(),
  company: z.string().nullable().optional(),
  language: z.string().nullable().optional(),
  timezone: z.string().nullable().optional(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe('Merged key by key; null removes a key.'),
  tags: z.object({ set: z.array(z.string()).optional(), add: z.array(z.string()).optional(), remove: z.array(z.string()).optional() }).optional(),
  subscriptions: z.array(subscription).optional(),
  tracking: z.object({ choice: z.enum(['granted', 'refused']), consent: z.string().optional() }).optional().describe('The person’s choice about individual opens and clicks. `granted` needs `consent`: where they agreed.'),
});

const reads = { readOnlyHint: true, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const destroys = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export function registerEmailPeopleTools(server: McpServer, client: InletClient): void {
  const at = (id: string, path: string) => `/v1/email-databases/${id}${path}`;
  const query = (values: Record<string, string | number | undefined>): string => {
    const text = new URLSearchParams(Object.entries(values).flatMap(([name, value]): [string, string][] => (value === undefined ? [] : [[name, String(value)]]))).toString();
    return text ? `?${text}` : '';
  };
  const mismatch = (what: string, exact: string, given: string) => new InletError(400, 'confirmation_mismatch', `Refusing to continue. ${what} is "${exact}", but the confirmation said "${given.trim()}". Read it first, then pass it exactly.`);

  // --- Contacts ---------------------------------------------------------------

  server.registerTool(
    'find_email_contact',
    { title: 'Find one contact', description: 'The whole contact with this address or this user ID. get_email_contact adds what carries its IDs. Pass one of the two. not_found when nobody has it.', inputSchema: { emailDatabaseId, address: who.address, userId: who.userId }, annotations: reads },
    async ({ emailDatabaseId: id, ...body }) => guard(async () => data(await client.request('POST', at(id, '/contacts/find'), body))),
  );

  server.registerTool(
    'list_email_contacts',
    {
      title: 'List and search contacts',
      description: 'Newest first, with `total`, the number the filters match. Follow nextCursor until it is null. Each contact shows its fields, tags, tracking choice and strongest suppression; get_email_contact adds its subscriptions and consent.',
      inputSchema: {
        emailDatabaseId,
        search: z.string().optional().describe('Any part of the address, the name, the company or the user ID.'),
        list: z.string().optional().describe('The ID or the key of a list the contact is on.'),
        subscription: z.enum(['pending', 'subscribed', 'unsubscribed']).optional().describe('With `list`: in this state only.'),
        tag: z.string().optional(),
        language: z.string().optional().describe('`fr` also finds `fr-CA`.'),
        suppression: z.enum([...suppressionReason.options, 'any', 'none']).optional(),
        source: z.enum(['user', 'key', 'import', 'bulk', 'public_page']).optional().describe('How the contact was created.'),
        segment: z.string().optional().describe('The ID of a segment the contact is in (list_email_segments).'),
        sort: z.enum(['created', 'lastMessage']).optional().describe('`lastMessage`: the last written to first, those never written to at the end.'),
        limit,
        cursor,
      },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, ...body }) => guard(async () => data(await client.request('POST', at(id, '/contacts/search'), body))),
  );

  server.registerTool(
    'get_email_contact',
    {
      title: 'Read a contact',
      description: `Its fields, its lists with the state of each, the consent records behind them, its choice about individual tracking and every suppression in force. When it has a user ID, \`links\` holds the crash groups, submissions and analytics profiles that carry it. ${CONVERSATIONS_ADDED} They are looked for by its address too.`,
      inputSchema: { emailDatabaseId, contactId },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, contactId: one }) =>
      guard(async () => {
        const found = await client.request<{ userId: string | null; address: string }>('GET', at(id, `/contacts/${one}`));
        const whole = found.userId === null ? found : { ...found, links: await client.request('GET', at(id, `/contacts/${one}/links`)) };
        return withConversations(client, whole, { userIds: [found.userId], addresses: [found.address] }, data);
      }),
  );

  server.registerTool(
    'get_email_contact_timeline',
    { title: 'Read what happened with a contact', description: 'Messages, what became of them (delivered, bounced, clicked and so on), subscriptions and tracking choices, newest first. Follow nextCursor until it is null.', inputSchema: { emailDatabaseId, contactId, limit, cursor }, annotations: reads },
    async ({ emailDatabaseId: id, contactId: one, ...page }) => guard(async () => data(await client.request('GET', at(id, `/contacts/${one}/timeline${query(page)}`)))),
  );

  server.registerTool(
    'list_email_attributes',
    {
      title: 'List the attributes, tags and labels in use',
      description: 'Every attribute key of contacts with the types seen, at most 500; the tags with how many contacts carry each; and the labels of messages with how many carry each, the 200 most used. Read it before writing a merge tag, a condition or a filter. `cursor` continues the tags.',
      inputSchema: { emailDatabaseId, limit, cursor },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, ...page }) =>
      guard(async () => {
        const [{ attributes }, { tags, nextCursor }, { labels }] = await Promise.all([
          client.request<{ attributes: unknown[] }>('GET', at(id, '/attributes')),
          client.request<{ tags: unknown[]; nextCursor: string | null }>('GET', at(id, `/tags${query(page)}`)),
          client.request<{ labels: unknown[] }>('GET', at(id, '/labels')),
        ]);
        return data({ attributes, tags, nextCursor, labels });
      }),
  );

  server.registerTool(
    'upsert_email_contacts',
    {
      title: 'Create or update contacts',
      description:
        'Up to 1,000. Each is found by address or userId, or created. A field left out stays, null clears it. Subscriptions change only when named. One contact alone may join a list with double opt-in, and is then asked to confirm; it may change its address (changeAddress) and ask a person who left to confirm (askAgain); any refusal writes nothing. Several contacts are written one by one, each succeeding or failing alone: no message is sent, no address changes, and joining a list with double opt-in needs `consent`, or bulk_edit_email_contacts afterwards to ask them all. A person who left a list is never put back: contact_unsubscribed. Whoever joins a list whose welcome message is on, alone in a call, receives it once; several receive none, unless bulk_edit_email_contacts or import_email_contacts subscribes them with sendWelcome. `automaticMessagesHeld` above 0: with key sending off, what a key causes by itself goes to so many people an hour and a day, and that many messages wait for a person instead. Say so; list_held_email_messages shows them.',
      inputSchema: { emailDatabaseId, contacts: z.array(contact).min(1).max(1_000) },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, contacts }) =>
      guard(async () => data(contacts.length === 1 ? await client.request('POST', at(id, '/contacts'), contacts[0]) : await client.request('POST', at(id, '/contacts/batch'), { contacts }))),
  );

  server.registerTool(
    'delete_email_contact',
    {
      title: 'Permanently delete a contact',
      description:
        'Its subscriptions, consent records and tags go; its messages stay counted, without its address or their content, and those not yet sent are skipped. Its suppressions and the lists it left are remembered, so that creating it again cannot subscribe it. To honour a request to be forgotten, use the erasure tools instead. Pass the contact’s exact address as confirm.',
      inputSchema: { emailDatabaseId, contactId, confirm: z.string().describe('The contact’s exact address.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, contactId: one, confirm }) =>
      guard(async () => {
        const { address } = await client.request<{ address: string }>('GET', at(id, `/contacts/${one}`));
        if (confirm.trim().toLowerCase() !== address.toLowerCase()) throw mismatch('This contact’s address', address, confirm);
        return json(await client.request('DELETE', at(id, `/contacts/${one}`)));
      }),
  );

  // --- Lists --------------------------------------------------------------------

  server.registerTool(
    'list_email_lists',
    { title: 'List the lists', description: 'What contacts can subscribe to: each list with its key, its words, whether it is public and asks for a confirmation (doubleOptIn), the lists its new subscribers also join, and how many contacts are subscribed, pending and unsubscribed. With listId, that list alone with `confirmation`, the message that asks people to confirm: its draft in every language, its revision and checks, and whether it has changes that are not published; and `welcome`, the same of the message that whoever joins receives while it is `on`.', inputSchema: { emailDatabaseId, listId: listId.optional() }, annotations: reads },
    async ({ emailDatabaseId: id, listId: one }) =>
      guard(async () => {
        if (one === undefined) return data(await client.request('GET', at(id, '/lists')));
        const [list, confirmation, welcome] = await Promise.all([client.request<object>('GET', at(id, `/lists/${one}`)), ...(['confirmation', 'welcome'] as const).map((which) => client.request('GET', at(id, `/lists/${one}/${which}?body=markdown`)))]);
        return data({ ...list, confirmation, welcome });
      }),
  );

  server.registerTool(
    'save_email_list',
    {
      title: 'Create or change a list',
      description:
        'Without listId, creates one: `name` is needed, and it is private with double opt-in unless you say otherwise. With listId, changes only what is passed; the key cannot change. Turning doubleOptIn off loses the proof that an address belongs to the person: ask the user first. Changes apply to those who join from now on. `confirmation` saves the draft of the message that asks people to confirm, and `welcome` that of the message sent once to whoever joins. Nobody receives a draft until publish_email_list_message, which also switches the welcome message on; this tool only switches it off. Read them with list_email_lists first. The list of a newsletter takes its name, its description and its sender from save_newsletter.',
      inputSchema: {
        emailDatabaseId,
        listId: listId.optional(),
        key: z.string().optional().describe('At creation only. Lower-case letters, digits and -; made from the name when left out.'),
        name: z.string().optional().describe('In the database’s default language.'),
        description: z.string().optional(),
        translations: z.record(z.string(), z.object({ name: z.string(), description: z.string().optional() })).optional().describe('By language code, such as fr. Replaces them all.'),
        senderId: z.string().nullable().optional(),
        public: z.boolean().optional().describe('Shown in the preference centre, where anyone can join it.'),
        doubleOptIn: z.boolean().optional(),
        alsoSubscribeTo: z.array(z.string()).optional().describe('IDs or keys of lists that new subscribers of this one join too.'),
        confirmation: z
          .object({ revision: z.int().describe('The one you read; 0 for a new list. stale_revision when somebody saved since.'), content: content.nullable().describe('Every language, since what is left out is removed. The body must hold a link or a button to {{confirm_url}}. Null: Inlet’s own words.') })
          .optional(),
        welcome: z.object({ revision: z.int().describe('As for `confirmation`.'), content: content.nullable().describe('Every language. Null: Inlet’s own words.') }).optional(),
        welcomeOn: z.literal(false).optional().describe('false switches the welcome message off, for those who join from now on.'),
      },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, listId: one, key, confirmation, welcome, ...body }) =>
      guard(async () => {
        if (one !== undefined && key !== undefined) throw new InletError(400, 'validation_failed', 'The key of a list cannot change. Leave it out.');
        const drafts = Object.entries({ confirmation, welcome }).filter(([, draft]) => draft !== undefined);
        const changes = Object.values(body).some((value) => value !== undefined);
        // A new list has its welcome message off already.
        const { welcomeOn: _, ...created } = body;
        const list = one === undefined ? await client.request<{ id: string }>('POST', at(id, '/lists'), { key, ...created }) : changes || drafts.length === 0 ? await client.request<{ id: string }>('PATCH', at(id, `/lists/${one}`), body) : { id: one };
        const saved: Record<string, unknown> = {};
        for (const [which, draft] of drafts) saved[which] = await client.request('PUT', at(id, `/lists/${one ?? list.id}/${which}?body=markdown`), draft);
        return data({ ...list, ...saved });
      }),
  );

  server.registerTool(
    'publish_email_list_message',
    {
      title: 'Publish the confirmation or the welcome message of a list',
      description:
        'Say which `message`: `confirmation` asks whoever joins to confirm; `welcome` is sent once to whoever has joined. From then on, everybody who joins receives the draft, frozen with the brand and the sender of now; a welcome only while it is on, and `switchOn` switches it on. Nobody already on the list receives anything. It concerns many people, so it needs key sending: without it a key saves drafts (save_email_list), and neither publishes one nor switches the welcome on. key_sending_disabled then holds the page where a person can. Show the user the message first (render_email_preview, with the kind confirmation or marketing), and pass the revision you showed.',
      inputSchema: { emailDatabaseId, listId, message: z.enum(['confirmation', 'welcome']), revision: z.int(), switchOn: z.literal(true).optional().describe('With `welcome`.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, listId: one, message, revision, switchOn }) =>
      guard(async () => {
        if (switchOn && message !== 'welcome') throw new InletError(400, 'validation_failed', 'Only the welcome message is switched on. Nothing was published.');
        const published = await client.request<object>('POST', at(id, `/lists/${one}/${message}/publish?body=markdown`), { revision });
        if (!switchOn) return json(published);
        await client.request('PATCH', at(id, `/lists/${one}`), { welcomeOn: true }).catch((error: unknown) => {
          const why = error instanceof Error ? error.message : String(error);
          // Only a refusal says that nothing was switched: an answer that was lost, or a failure of the server, may have come after.
          if (error instanceof InletError && error.status < 500) throw new InletError(error.status, error.code, `The welcome message is published, and still off: nobody receives it. ${why}`, error.details);
          throw new Error(`The welcome message is published. Nobody knows whether it was switched on: look at \`welcomeOn\` with list_email_lists before you try again. ${why}`);
        });
        return json({ ...published, on: true });
      }),
  );

  server.registerTool(
    'list_held_email_messages',
    {
      title: 'List the automatic messages that wait for a person',
      description:
        'With key sending off, what a key causes by itself, such as the welcome of a customer it subscribes, leaves for so many people an hour and a day (`keyLimits`). The rest waits here, the oldest first, for as long as it takes. `recipients` is how many people would receive one now. Only a signed-in person sends or drops them, in Settings, Keys and agents: tell them how many wait. Follow nextCursor until it is null.',
      inputSchema: { emailDatabaseId, limit, cursor },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, ...page }) => guard(async () => data(await client.request('GET', at(id, `/held${query(page)}`)))),
  );

  // --- Custom events --------------------------------------------------------------

  server.registerTool(
    'track_email_event',
    {
      title: 'Report what a contact did',
      description:
        'One event of one person, such as order_paid, as a backend reports it. Goals and segments read it, and it is on the contact’s timeline. Sends nothing. Read list_email_event_names first and use a name in use: a new spelling is another event. Pass an `eventId` of your own, such as the ID of the order, and the call can be repeated: `repeated` true means that the first one stands. contact_not_found unless `createContact`, with an address, which puts them on no list. Never report what did not happen: goals would count it.',
      inputSchema: {
        emailDatabaseId,
        ...who,
        name: z.string().describe('Small letters, digits and _.'),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('25 at most.'),
        occurredAt: z.string().optional().describe('RFC 3339. Now when left out.'),
        eventId: z.string().optional(),
        createContact: z.boolean().optional(),
      },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, contactId: one, address, userId, ...event }) => guard(async () => json(await client.request('POST', at(id, '/events'), { contact: { contactId: one, address, userId }, ...event }))),
  );

  server.registerTool(
    'list_email_event_names',
    {
      title: 'List the custom events in use',
      description: 'Every name reported by the backend or by track_email_event, with the parameters seen and their types, and when it was first and last used. Read it before a goal or a segment names an event.',
      inputSchema: { emailDatabaseId },
      annotations: reads,
    },
    async ({ emailDatabaseId: id }) => guard(async () => data(await client.request('GET', at(id, '/event-names')))),
  );

  server.registerTool(
    'delete_email_list',
    {
      title: 'Permanently delete a list',
      description: 'Every subscription to it goes. Refused with list_in_use while a sending depends on it. Tell the user how many subscribers it has (list_email_lists) before. Pass the list’s exact name as confirm.',
      inputSchema: { emailDatabaseId, listId, confirm: z.string().describe('The list’s exact name.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, listId: one, confirm }) => guard(async () => json(await client.request('DELETE', at(id, `/lists/${one}${query({ confirm })}`)))),
  );

  server.registerTool(
    'set_email_subscription',
    {
      title: 'Change one contact’s subscription to a list',
      description:
        '`subscribed`: on a list with double opt-in the contact becomes pending and is asked to confirm, unless `consent` states where they already did. `unsubscribed`: the person asked you to leave, and only they can come back. `removed`: a correction of the team’s, which can be undone. contact_unsubscribed answers for a person who left; `askAgain` sends them one message asking to confirm. Whoever becomes subscribed receives the welcome message of the list, once, where it is on. `automaticMessagesHeld` above 0: with key sending off, what a key causes by itself goes to so many people an hour and a day, and that many messages wait for a person instead. Say so; list_held_email_messages shows them. Name an existing contact by one of contactId, address and userId.',
      inputSchema: { emailDatabaseId, listId, ...who, state: z.enum(['subscribed', 'unsubscribed', 'removed']), consent: subscription.shape.consent, askAgain: subscription.shape.askAgain },
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ emailDatabaseId: id, listId: one, ...body }) => guard(async () => json(await client.request('POST', at(id, `/lists/${one}/subscriptions`), body))),
  );

  // --- Suppressions -------------------------------------------------------------

  server.registerTool(
    'list_email_suppressions',
    {
      title: 'List suppressed addresses',
      description: 'The addresses that must not be written to, newest first, with the reason, its source and the team’s note. One address may have several; `inForce` marks the strongest. unsubscribed_all stops marketing and service messages only; complaint and manual all but critical ones; hard_bounce everything.',
      inputSchema: { emailDatabaseId, search: z.string().optional().describe('Any part of the address.'), reason: suppressionReason.optional(), limit, cursor },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, ...body }) => guard(async () => data(await client.request('POST', at(id, '/suppressions/search'), body))),
  );

  server.registerTool(
    'add_email_suppression',
    {
      title: 'Stop writing to an address',
      description: '`manual`, the default, stops everything but critical messages. `unsubscribed_all` records that the person asked to leave everything: every subscription ends and only they can come back. The address need not be a contact.',
      inputSchema: { emailDatabaseId, address: z.string(), reason: z.enum(['manual', 'unsubscribed_all']).optional(), note: z.string().optional().describe('Why, for the team.') },
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ emailDatabaseId: id, ...body }) => guard(async () => json(await client.request('POST', at(id, '/suppressions'), body))),
  );

  server.registerTool(
    'lift_email_suppression',
    {
      title: 'Lift a suppression',
      description:
        'Lifts one reason; the answer’s inForce says what still stops the address. Lifting hard_bounce or complaint can harm the team’s reputation: ask the user first. unsubscribed_all cannot be lifted: only the person comes back. Pass the address again as confirm. The mail provider may hold the address on a list of its own and go on refusing it: atProvider true removes it there too, for every application of the account.',
      inputSchema: { emailDatabaseId, address: z.string(), reason: suppressionReason, confirm: z.string().describe('The address, repeated.'), atProvider: z.boolean().optional().describe('Needed, true or false, when the address is known from the provider’s list alone.') },
      annotations: destroys,
    },
    async ({ emailDatabaseId: id, address, reason, confirm, atProvider }) =>
      guard(async () => {
        if (confirm.trim().toLowerCase() !== address.trim().toLowerCase()) throw mismatch('The address', address.trim(), confirm);
        return json(await client.request('POST', at(id, '/suppressions/remove'), { address, reason, confirm, ...(atProvider === undefined ? {} : { atProvider }) }));
      }),
  );
}
