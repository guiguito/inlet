import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { goalSchema, linkParamsSchema, planSchema } from '@inlet/shared/email';
import { InletError, type InletClient } from './client.js';
import { content } from './email-content-tools.js';
import { data, emailDatabaseId, guard } from './email-tools.js';

/**
 * What is done with an issue or a campaign (Email PRD 8.3 "Sending", EM-150, EM-151). Whatever makes mail leave for many is here, is
 * destructive, and passes on the number that somebody was shown: no tool fills it in, and none repeats a refused one (EM-156). What is
 * written of them is in `email-newsletter-tools.ts` and `email-campaign-tools.ts`, whose saves make nothing leave.
 */

export const reads = { readOnlyHint: true, openWorldHint: false };
export const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const destroys = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
/** Mail leaves the deployment, for many. */
const sendsToMany = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const sendingId = z.string().describe('Of an issue (iss_…) or a campaign (cmp_…).');
const revision = z.int().min(0).describe('The `revision` you read and showed. stale_revision when somebody saved since: read it again.');
const confirmRecipientCount = z.int().min(0).describe('The exact number of people, that you were given by preflight_email_sending and that a person has agreed to. Never the number of a refusal that they have not seen.');

const TO_MANY = 'It needs key sending: with key_sending_disabled nothing is sent, and the answer holds the page where a person can do it. A service campaign is a signed-in Admin’s alone.';
/** EM-217, section 11. On every tool that reads an issue or a campaign. */
export const HELD = '`held` waits for somebody, and `held.reason` says for what: `audience_grew`, `preflight_failed`, `events_missing` and `wave_held` for confirm_email_sending once what it names is settled; `key_sending_off` and `restored_from_backup` for a signed-in person alone. The last came back with a backup and may have left since: only a person can say whether it had, in the interface, and only a person follows up what had begun before. `held.details.paused` says that it was paused when it was held, `by` a person, `until` when, or by the guard, with its `figures`: that pause does not come back, so it leaves at once if somebody lets it go on. Say so before they do.';

export const page = {
  search: z.string().optional().describe('In the name.'),
  archived: z.boolean().optional(),
  limit: z.int().min(1).max(200).optional().describe('Default 50.'),
  cursor: z.string().optional().describe('The nextCursor of the previous call.'),
};
export const queryOf = (fields: Record<string, unknown>): string => {
  const query = new URLSearchParams(Object.entries(fields).flatMap(([name, value]): [string, string][] => (value === undefined ? [] : [[name, String(value)]]))).toString();
  return query === '' ? '' : `?${query}`;
};
/** FD-022. */
export function assertNamed(what: string, name: string, confirm: string): void {
  if (confirm.trim() !== name) throw new InletError(400, 'confirmation_mismatch', `Refusing to continue. ${what} is named "${name}", but the confirmation said "${confirm.trim()}". Read it first, then pass its name exactly.`);
}

// --- What is written of either ------------------------------------------------------

const ids = z.array(z.string()).optional();
export const audience = z
  .strictObject({
    segmentId: z.string().optional(),
    rules: z.record(z.string(), z.unknown()).optional().describe('In place of segmentId: a `definition` as preview_email_segment takes it.'),
    tags: ids.describe('Whoever has one of them.'),
    exclude: z.strictObject({ lists: ids, segments: ids, tags: ids, sendings: ids.describe('Whoever these issues or campaigns, or what follows them, were for.'), imports: ids, domains: ids.describe('Such as example.com.') }).optional(),
  })
  .describe('Narrows the subscribers of the list. Replaced whole; {} is all of them.');

/** Each is replaced whole by a save. */
export const sendingFields = {
  content: content.optional(),
  audience: audience.optional(),
  plan: planSchema.nullable().optional().describe('The waves: {"steps": [{"percent": 5}, {"percent": 15}, {"percent": 30}, {"rest": true}], "release": "by_itself" or "by_hand", "everyMinutes": 240}, or {"warmup": true} to follow the warm-up of the domain. A step may have a `release` of its own; released by hand, the first wave waits too. Null: at once, though above 2,000 people a first tenth leaves 30 minutes before the rest.'),
  skipFirstTenth: z.boolean().optional(),
  test: z
    .strictObject({
      what: z.enum(['subject', 'sender_name', 'content']),
      b: z.strictObject({ subjects: z.record(z.string(), z.string()).optional().describe('By language.'), senderName: z.string().optional(), content: content.optional() }).describe('What differs in version B, the one that `what` names. A is what is written.'),
      sharePercent: z.int().min(1).max(100).optional().describe('Of the audience. 20 when left out.'),
      splitPercent: z.int().min(10).max(90).optional().describe('Of the test, who gets A. 50 when left out.'),
      choose: z.union([z.literal('person'), z.strictObject({ by: z.enum(['goal', 'clicks']), afterHours: z.int().min(1).max(168) })]).optional().describe('Who chooses the winner: a person, the default, or a rule.'),
    })
    .nullable()
    .optional()
    .describe('Two versions. The others wait for the winner.'),
  holdoutPercent: z.int().min(0).max(50).optional().describe('Who receives nothing, to compare the goal with. 0: nobody.'),
  goal: goalSchema.nullable().optional().describe('What people are to do after the message: an event of list_email_event_names (`custom`), or of the linked analytics database (`analytics`). 168 hours when windowHours is left out.'),
  tracking: z.strictObject({ clicks: z.enum(['off', 'total', 'individual']), opens: z.enum(['off', 'total', 'individual']) }).nullable().optional().describe('Never more than the email database allows. Null: as it does.'),
  guard: z.strictObject({ bouncePercent: z.number().nullable(), complaintPercent: z.number().nullable() }).nullable().optional().describe('Its own limits, at which it pauses by itself. Null: those of the email database.'),
  links: linkParamsSchema.optional().describe('The utm_ parameters of its links. On when left out.'),
};

type Read = { name: string; state: string; audience: unknown };
/** Its people are drawn, or about to be: only its plan and its guard still change (EM-604). */
const isUnderWay = ({ state, audience: drawn }: Read): boolean => state === 'sending' || state === 'paused' || (state === 'held' && drawn !== null);

/**
 * EM-150, EM-156: a plan given to one that is under way makes messages leave, which no save does: `update_scheduled_email_sending` takes it, with the number.
 * One that starts between this reading and the save is refused by the API, for the name: it takes none once it has started.
 */
export async function withPlanOfDraft<Fields extends { plan?: unknown; name?: string | undefined }>(client: InletClient, path: string, fields: Fields): Promise<Fields> {
  if (fields.plan === undefined) return fields;
  const read = await client.request<Read>('GET', path);
  if (isUnderWay(read)) {
    throw new InletError(409, 'sending_state_conflict', 'It is under way, so another plan makes messages leave. Nothing was saved. Change its plan with update_scheduled_email_sending, once a person has agreed to it.');
  }
  return { ...fields, name: fields.name ?? read.name };
}

export function registerEmailSendingTools(server: McpServer, client: InletClient): void {
  const at = (id: string, sending: string, path = '') => `/v1/email-databases/${id}/sendings/${sending}${path}`;
  /** Where it is written, by its kind. */
  const written = (id: string, sending: string) => `/v1/email-databases/${id}/${sending.startsWith('iss_') ? 'issues' : 'campaigns'}/${sending}?body=markdown`;

  /** EM-151, of what the API asks no number for: how many are still to receive the version that is under way. */
  const assertStillToReceive = async (id: string, sending: string, confirmed: number) => {
    const { recipients } = await client.request<{ recipients: number | null }>('POST', at(id, sending, '/preflight'), { of: 'version' });
    if (recipients === confirmed) return;
    // Said first, or an agent corrects the number and is refused again. The right number goes on, and the API says it.
    const { keySending } = await client.request<{ keySending?: boolean }>('GET', `/v1/email-databases/${id}`);
    if (keySending === false) throw new InletError(403, 'key_sending_disabled', `A key makes nothing leave while key sending is off in this email database. A person can do it on this Inlet server, at /email-databases/${id}?tab=messages&panel=${sending.startsWith('iss_') ? 'newsletters' : 'campaigns'}&open=${sending}, and a signed-in Admin can turn key sending on in Settings, Keys and agents.`);
    throw new InletError(409, 'recipient_count_mismatch', `${recipients ?? 'An unknown number of'} people are still to receive it, not ${confirmed}. Nothing was changed.`);
  };

  server.registerTool(
    'preflight_email_sending',
    {
      title: 'Check an issue or a campaign and count its recipients',
      description:
        'Before any sending: the checks of every language and version, the connection, the domain and the sender, and `recipients`, the exact number to confirm. Sends nothing. Show a person that number, who is left out and why, and each failure and warning, and wait for their agreement. `sendable` false: it cannot be sent until the failures are corrected. For one you are about to schedule pass `at`, or the number may be refused.',
      inputSchema: {
        emailDatabaseId, sendingId,
        of: z.enum(['draft', 'version']).optional().describe('`draft`, the default, is what is written; `version` is what is scheduled, held or under way: ask for that one before confirm_email_sending, resume_email_sending and choose_email_variant, and before a move to another time.'),
        at: z.string().optional().describe('RFC 3339: when it is to leave.'),
      },
      annotations: reads,
    },
    async ({ emailDatabaseId: id, sendingId: one, ...body }) => guard(async () => data(await client.request('POST', at(id, one, '/preflight'), body))),
  );

  server.registerTool(
    'send_email_sending',
    {
      title: 'Send an issue or a campaign to its audience now',
      description: `Mail to many people, which nothing calls back. Only once a person has seen the pre-flight and agreed to the number and to the content. Only a draft. With a plan the number is of the whole audience, and only the first wave leaves now, or none when that wave is released by hand: release_email_wave then. ${TO_MANY} recipient_count_mismatch: nothing is sent, the audience changed; show the new number and ask again. preflight_failed names what to correct.`,
      inputSchema: { emailDatabaseId, sendingId, revision, confirmRecipientCount },
      annotations: sendsToMany,
    },
    async ({ emailDatabaseId: id, sendingId: one, ...body }) => guard(async () => data(await client.request('POST', at(id, one, '/send'), body))),
  );

  server.registerTool(
    'schedule_email_sending',
    {
      title: 'Schedule an issue or a campaign, or move it',
      description: `It leaves by itself at that time, so ask a person as for send_email_sending, with a pre-flight for that time (\`at\`). A draft is fixed as it is written now. One already scheduled moves with the version it has. Check \`schedule.at\` in the answer: a clock change can move a local time. It may be \`held\` at its time instead of leaving, when more than a tenth more people, or ten, have joined, or a check fails: confirm_email_sending then. ${TO_MANY}`,
      inputSchema: {
        emailDatabaseId, sendingId, revision, confirmRecipientCount,
        local: z.string().describe('What clocks show there, such as 2027-01-31T09:00.'),
        timezone: z.string().optional().describe('Such as Europe/Paris. Left out: that of the newsletter, the only one an issue takes, or of the email database.'),
      },
      annotations: { ...sendsToMany, idempotentHint: true },
    },
    async ({ emailDatabaseId: id, sendingId: one, ...body }) => guard(async () => data(await client.request('PUT', at(id, one, '/schedule'), body))),
  );

  server.registerTool(
    'update_scheduled_email_sending',
    {
      title: 'Replace what is scheduled, or the plan of what is under way',
      description: `What was saved since it was scheduled or held takes the place of the version that waits, with the brand and the sender of now. Its time stays, and one that is held stays held. With \`plan\`, for one that has started: only its waves to come change, from now on. Pre-flight first, of the draft, or with \`plan\` of the version, whose number is who is still to receive it. ${TO_MANY}`,
      inputSchema: { emailDatabaseId, sendingId, revision, confirmRecipientCount, plan: planSchema.optional().describe('Of one that has started, and of no other. As the save of a campaign takes it.') },
      annotations: sendsToMany,
    },
    async ({ emailDatabaseId: id, sendingId: one, plan, ...confirmed }) =>
      guard(async () => {
        if (plan === undefined) return data(await client.request('POST', at(id, one, '/update-scheduled'), confirmed));
        if (!isUnderWay(await client.request<Read>('GET', written(id, one)))) throw new InletError(409, 'sending_state_conflict', 'It has not started: save its plan with the rest of it, and call this again without `plan` when it is scheduled. Nothing was changed.');
        await assertStillToReceive(id, one, confirmed.confirmRecipientCount);
        return data(await client.request('PATCH', written(id, one), { revision: confirmed.revision, plan }));
      }),
  );

  server.registerTool(
    'unschedule_email_sending',
    {
      title: 'Make a scheduled issue or campaign a draft again',
      description: 'Of one that is scheduled, held or failed, while none of its messages has left. What was written since is kept. Sends nothing, and needs no key sending. One held as `restored_from_backup` or `key_sending_off` is for a signed-in person: insufficient_scope.',
      inputSchema: { emailDatabaseId, sendingId },
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ emailDatabaseId: id, sendingId: one }) => guard(async () => data(await client.request('DELETE', at(id, one, '/schedule')))),
  );

  server.registerTool(
    'confirm_email_sending',
    {
      title: 'Let a held issue or campaign go on',
      description: `Read \`held\` first, and tell a person why it waits: \`audience_grew\` has the number confirmed and the one there is, \`preflight_failed\` the checks, \`events_missing\` how many messages nothing was heard of, and \`wave_held\` is a next wave somebody held. Held at its time, it leaves at once. The number is of its version: pre-flight with \`of: "version"\`. The answer may be \`scheduled\`, when its time has not come, or \`held\` again as \`wave_held\`, which waits for release_email_wave or another confirmation. ${TO_MANY} One held as \`key_sending_off\` or \`restored_from_backup\` is for a signed-in person, whatever key sending says: insufficient_scope.`,
      inputSchema: { emailDatabaseId, sendingId, revision, confirmRecipientCount },
      annotations: sendsToMany,
    },
    async ({ emailDatabaseId: id, sendingId: one, ...body }) => guard(async () => data(await client.request('POST', at(id, one, '/confirm'), body))),
  );

  server.registerTool(
    'release_email_wave',
    {
      title: 'Release the next wave now',
      description: `Read it first, and show a person \`nextWave\`, \`guard\` (bounces and complaints beside their limits) and \`news\` (what nothing was heard of): this does not wait for them. Pass \`wave\`, the \`nextWave.number\` you read, so that a wave nobody looked at is never released: sending_state_conflict when it left meanwhile. Give a size in people or in percent. After a test of two versions, choose_email_variant comes first. ${TO_MANY}`,
      inputSchema: {
        emailDatabaseId, sendingId,
        wave: z.int().min(1).describe('`nextWave.number` as you read it.'),
        people: z.int().min(1).optional().describe('`nextWave.people` is what the plan says.'),
        percent: z.int().min(1).max(100).optional().describe('In place of people: of everybody it was drawn for, without those held out.'),
        confirmRecipientCount: z.int().min(0).describe('How many people that is, never more than remain, that a person has agreed to.'),
      },
      annotations: sendsToMany,
    },
    async ({ emailDatabaseId: id, sendingId: one, ...body }) => guard(async () => data(await client.request('POST', at(id, one, '/release'), body))),
  );

  server.registerTool(
    'hold_email_wave',
    {
      title: 'Hold the next wave',
      description: 'What was released goes on, and the next wave waits until somebody confirms or releases it. To stop what was released too, pause_email_sending. Needs no key sending. Pass the `wave` you read: when another one is next by now, nothing is held and the answer says so.',
      inputSchema: { emailDatabaseId, sendingId, wave: z.int().min(1).nullable().describe('`nextWave.number` as you read it. Null when there was none yet.') },
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ emailDatabaseId: id, sendingId: one, wave }) => guard(async () => data(await client.request('POST', at(id, one, '/hold'), { wave }))),
  );

  server.registerTool(
    'pause_email_sending',
    {
      title: 'Pause an issue or a campaign',
      description: 'No message is attempted from then on, waves already released included. The one to use when something looks wrong: it needs no key sending, and nothing is lost. It stays paused until resume_email_sending.',
      inputSchema: { emailDatabaseId, sendingId },
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ emailDatabaseId: id, sendingId: one }) => guard(async () => data(await client.request('POST', at(id, one, '/pause'), {}))),
  );

  server.registerTool(
    'resume_email_sending',
    {
      title: 'Resume a paused issue or campaign',
      description: `Messages leave again where it stopped. Call preflight_email_sending with \`of: "version"\` first, and show a person its \`recipients\`, who are still to receive it: the number to confirm. When \`paused.by\` is \`guard\`, show a person \`paused.figures\` and settle the cause first. The answer may be \`held\`: its next wave was on hold when the guard paused it (\`wave_held\`), and waits for release_email_wave or confirm_email_sending. With \`until\`, it stays paused and resumes by itself then. ${TO_MANY}`,
      inputSchema: {
        emailDatabaseId, sendingId,
        confirmRecipientCount,
        until: z.string().optional().describe('RFC 3339. Only for a pause that a person or a key made.'),
        revision: revision.optional().describe('Needed with `until`: the `revision` you read.'),
      },
      annotations: sendsToMany,
    },
    async ({ emailDatabaseId: id, sendingId: one, confirmRecipientCount: confirmed, until, revision: read }) =>
      guard(async () => {
        await assertStillToReceive(id, one, confirmed);
        return data(until === undefined ? await client.request('POST', at(id, one, '/resume'), {}) : await client.request('PATCH', written(id, one), { revision: read, pausedUntil: until }));
      }),
  );

  server.registerTool(
    'stop_email_sending',
    {
      title: 'Stop an issue or a campaign for good',
      description: 'What has not left is canceled and it never starts again: ask a person first, and pause_email_sending meanwhile. follow_up_email_sending can write later to those it did not reach. Needs no key sending.',
      inputSchema: { emailDatabaseId, sendingId },
      annotations: { ...destroys, idempotentHint: true },
    },
    async ({ emailDatabaseId: id, sendingId: one }) => guard(async () => data(await client.request('POST', at(id, one, '/stop')))),
  );

  server.registerTool(
    'retry_email_sending_failures',
    {
      title: 'Send the failed messages again',
      description: `While it is under way or paused; once it is over, follow_up_email_sending. \`confirmRecipientCount\` is the number of messages that go again: the \`failed\` ones, from the waves or from list_email_messages. Those that are \`unknown\` may have arrived, and go only with \`mayReceiveTwice\`. \`retried\` says what became of each. ${TO_MANY} What was there before a restore from a backup is a signed-in person’s.`,
      inputSchema: { emailDatabaseId, sendingId, confirmRecipientCount: z.int().min(0).describe('The exact number of messages that go again, that a person has agreed to.'), mayReceiveTwice: z.boolean().optional().describe('A person accepts that those in doubt may arrive twice.') },
      annotations: sendsToMany,
    },
    async ({ emailDatabaseId: id, sendingId: one, ...body }) => guard(async () => data(await client.request('POST', at(id, one, '/retry-failures'), body))),
  );

  server.registerTool(
    'follow_up_email_sending',
    {
      title: 'Prepare a follow-up for whoever was not reached',
      description: 'Once it is over. Makes a draft with the same content, for the people it left out. Nobody that it reached is among them, but those in doubt whom a person accepts with `mayReceiveTwice`. Sends nothing: pre-flight it and send it as any other. A follow-up of what had begun before a restore from a backup is a signed-in person’s: insufficient_scope.',
      inputSchema: {
        emailDatabaseId, sendingId,
        what: z.enum(['capped', 'joined_since', 'not_released', 'not_received']).describe('`capped`: over the frequency cap. `joined_since`: joined the list after. `not_released`: it was stopped before their wave. `not_received`: their message failed or is unknown.'),
        mayReceiveTwice: z.boolean().optional().describe('With `not_received`: a person accepts that those whose message is `unknown` may receive it twice.'),
        excludeCause: z.boolean().optional().describe('Leave out the imports and the domains for which the guard paused it.'),
      },
      annotations: writes,
    },
    async ({ emailDatabaseId: id, sendingId: one, ...body }) => guard(async () => data(await client.request('POST', at(id, one, '/follow-up'), body))),
  );

  server.registerTool(
    'choose_email_variant',
    {
      title: 'Choose the winner of a test of two versions',
      description: `Everybody outside the test receives that version from then on, and the choice is final. Read \`test\` first: \`clear\` false means that there are not enough people to tell, so say it, and let a person choose. Call preflight_email_sending with \`of: "version"\` first, and show a person its \`recipients\`, who are still to receive it: the number to confirm, 0 once it is over. When the plan releases by itself, the others may leave at once. ${TO_MANY}`,
      inputSchema: { emailDatabaseId, sendingId, winner: z.enum(['a', 'b']), confirmRecipientCount },
      annotations: sendsToMany,
    },
    async ({ emailDatabaseId: id, sendingId: one, winner, confirmRecipientCount: confirmed }) =>
      guard(async () => {
        await assertStillToReceive(id, one, confirmed);
        return data(await client.request('POST', at(id, one, '/choose-variant'), { winner }));
      }),
  );
}
