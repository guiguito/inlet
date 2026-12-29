import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import { emailConnectionStateEnum, emailStreamEnum } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { requireEmailDatabase, type Principal } from '../../services/access.js';
import { addConnection, assignStream, changeConnection, checkConnection, deleteConnection, findConnection, listAssignments, listConnections, pauseConnection, readConnection, resumeConnection, setUpEvents, streamView, WAITING_COUNTED } from '../../services/email/connections.js';
import { askForSuppressions } from '../../services/email/provider-suppressions.js';
import { providerForms } from '../../services/email/provider-settings.js';
import { createSender, deleteSender, listSenders, readSender, updateSender } from '../../services/email/senders.js';
import { sendDiagnostic } from '../../services/email/test-messages.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Connections, streams and senders (EM-200 to EM-208, EM-245, the matrix of 7.2). */

const line = (max: number) => z.string().overwrite((text) => sanitizeText(text).replace(/\s+/g, ' ').trim()).min(1).max(max);
const stream = z.enum(emailStreamEnum.enumValues);
const reasonSchema = z.object({ code: z.string(), message: z.string().describe('What is wrong and what to do.') });
const resourceSchema = z.object({ kind: z.string(), name: z.string() });

const connectionSchema = z.object({
  id: z.string().describe('Prefixed ecn_.'),
  name: z.string(),
  provider: z.string(),
  test: z.boolean().describe('The test connection: it accepts every message and delivers none.'),
  state: z.enum(emailConnectionStateEnum.enumValues).describe('`limited` sends, with the limits in `reasons`. `paused` and `failing` send nothing: what was accepted waits. A new request is refused with `connection_not_ready`, unless `pausedUntil` says when it goes on.'),
  reasons: z.array(reasonSchema),
  pausedBy: z.enum(['person', 'provider']).nullable(),
  pausedUntil: z.date().nullable().describe('When it goes on by itself; null while it waits for a person or for a check.'),
  streams: z.array(stream).describe('What leaves through it.'),
  settings: z.record(z.string(), z.unknown()).describe('Without the credential, which is never answered.'),
  credentialHint: z.string().nullable().describe('The last characters.'),
  signingSecretHint: z.string().nullable(),
  capabilities: z.looseObject({}).describe('EM-212: what this account can do, as the last check found it.'),
  transactionalOnly: z.array(reasonSchema).describe('Why it cannot carry the marketing and service streams; empty when it can.'),
  usageToday: z.int().describe('Messages counted toward the daily quota.'),
  waiting: z.int().describe(`Messages due that wait to leave through it, whatever holds them. Counted up to ${WAITING_COUNTED.toLocaleString('en-US')}: one more means that there are more.`),
  eventAddress: z.string().nullable().describe('Where the provider posts its events, when it posts them.'),
  lastCheckAt: z.date().nullable(),
  lastEventAt: z.date().nullable(),
  eventsRefused: z.int().describe('Events that did not prove where they came from.'),
  eventsUnmatched: z.int().describe('Events dropped after seven days without their message, and those of mail that arrived for none of the receiving domains.'),
  suppressionList: z.object({ readAt: z.date().nullable(), nextAt: z.date().nullable().describe('Null: within half a minute, whole.'), problem: z.string().nullable() }).nullable().describe('EM-236: the provider’s own list, whose hard bounces and complaints are read each day. Null on the test connection.'),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const settingsSchema = z
  .record(z.string().max(100), z.union([z.string().max(4_000), z.number(), z.boolean(), z.null()]))
  .describe('The fields of the provider’s form (`GET …/providers`), the credential among them. Encrypted where the form says so, and never answered.');

const fieldSchema = z.object({
  name: z.string(), label: z.string(), help: z.string().optional(), kind: z.enum(['text', 'number', 'checkbox', 'select']), store: z.enum(['settings', 'credential', 'signingSecret']), required: z.boolean().optional(), unless: z.string().optional(), bySetUp: z.boolean().optional().describe('`setup-events` fills it in: leave it out of a new connection, unless events are set up already.'),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional().describe('Every choice of a `select`. For a `text`, proposals: others are accepted.'), pattern: z.string().optional(), min: z.number().optional(), max: z.number().optional(), placeholder: z.string().optional(),
});
const formSchema = z.object({
  provider: z.string(), name: z.string(), notes: z.array(z.string()), fields: z.array(fieldSchema),
  credentialSteps: z.array(z.string()).describe('How to get a credential at the provider, in order.'),
  permissions: z.array(z.object({ feature: z.string(), permissions: z.array(z.string()), policy: z.string().optional().describe('The smallest policy for this feature alone, ready to copy.') })).describe('What each feature needs of the credential.'),
  policy: z.string().nullable().describe('The smallest policy that covers them, ready to copy.'),
  eventAddressHelp: z.string().nullable(),
  domainHelp: z.string().describe('How to verify a domain at the provider itself, for a credential that may not.'),
});

const assignmentSchema = z.object({ stream, connectionId: z.string(), defaultSenderId: z.string(), updatedAt: z.date() });
const senderSchema = z.object({
  id: z.string().describe('Prefixed snd_.'), label: z.string(), fromName: z.string(), fromAddress: z.string(), replyTo: z.string().nullable(), postalAddress: z.string().nullable(), brandId: z.string().nullable(),
  sample: z.boolean().describe('The one a database starts with, for the test connection only.'), defaultOf: z.array(stream), createdAt: z.date(), updatedAt: z.date(),
});
const senderFields = {
  label: line(120).describe('How your team calls it.'),
  fromName: line(200).describe('What readers see. Any character: it is encoded.'),
  fromAddress: z.string().max(1_000).describe('On a sending domain of this email database.'),
  replyTo: z.string().max(1_000).nullable().optional(),
  postalAddress: z.string().overwrite((text) => sanitizeText(text).replace(/\r\n?/g, '\n').trim()).max(500).nullable().optional().describe('Every message shows it when there is one, and a marketing message must.'),
  brandId: z.string().max(64).nullable().optional(),
};

const connectionParam = databaseIdParam.extend({ connectionId: z.string().min(1).max(64) });
const senderParam = databaseIdParam.extend({ senderId: z.string().min(1).max(64) });

const personOnly = (principal: Principal, what: string) => {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', `Only a signed-in Admin can ${what}. An API key cannot.`);
};

export function emailConnectionRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId';
    const tags = ['Email delivery'];
    const access = async (request: Parameters<typeof requireManagementPrincipal>[1], role: 'viewer' | 'creator' | 'admin') => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireEmailDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, role);
      return { principal, database };
    };

    app.get(
      `${base}/providers`,
      { schema: { tags, summary: 'List the mail providers', description: 'EM-200, EM-216. Creator or Admin. Each with the form of its settings, the permissions its credential needs and the smallest policy that grants them.', params: databaseIdParam, response: { 200: z.object({ providers: z.array(formSchema), canStoreCredentials: z.boolean().describe('False while the deployment has no INLET_ENCRYPTION_KEY: a credential would be refused with `encryption_key_missing`.') }), ...errorsFor(401, 403, 404) } } },
      async (request) => {
        await access(request, 'creator');
        return { providers: providerForms(ctx), canStoreCredentials: ctx.env.encryptionKeys.length > 0 };
      },
    );

    app.get(
      `${base}/connections`,
      { schema: { tags, summary: 'List the connections', description: 'EM-203. Creator or Admin. What each can do, its state and why, and which streams leave through it. No answer holds a credential.', params: databaseIdParam, response: { 200: z.object({ connections: z.array(connectionSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ connections: await listConnections(ctx, (await access(request, 'creator')).database) }),
    );

    app.post(
      `${base}/connections`,
      {
        schema: {
          tags,
          summary: 'Connect a mail provider',
          description: 'EM-200, EM-203. A signed-in Admin. At most five beside the test connection. It is checked before the answer, which says what the account may do and what is missing; one that does not work is kept, with its reason, to be corrected. `encryption_key_missing` when the deployment has no INLET_ENCRYPTION_KEY.',
          params: databaseIdParam,
          body: z.object({ name: line(120), provider: z.string().max(50), settings: settingsSchema.default({}) }),
          response: { 201: connectionSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'admin');
        personOnly(principal, 'connect a mail provider');
        return reply.code(201).send(await addConnection(ctx, database, principal, request.body));
      },
    );

    app.get(
      `${base}/connections/:connectionId`,
      { schema: { tags, summary: 'Read a connection', description: 'EM-203. Creator or Admin.', params: connectionParam, response: { 200: connectionSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => readConnection(ctx, (await access(request, 'creator')).database, request.params.connectionId),
    );

    app.patch(
      `${base}/connections/:connectionId`,
      {
        schema: {
          tags,
          summary: 'Rename a connection, or replace its credential',
          description: 'EM-206. A signed-in Admin. Send only what changes; a credential of several parts is replaced whole. Its messages and their history stay. It is checked again before the answer.',
          params: connectionParam,
          body: z.object({ name: line(120).optional(), settings: settingsSchema.optional() }).refine((body) => body.name !== undefined || body.settings !== undefined, 'Send a name or settings.'),
          response: { 200: connectionSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        personOnly(principal, 'change a connection');
        return changeConnection(ctx, database, principal, request.params.connectionId, request.body);
      },
    );

    app.delete(
      `${base}/connections/:connectionId`,
      {
        schema: {
          tags,
          summary: 'Delete a connection',
          description: 'EM-206, EM-006. A signed-in Admin. `sending_state_conflict` while a stream uses it, or while messages of the last seven days wait for their outcome, unless `acceptLosingEvents=true`. Nothing is deleted at the provider: `remainsAtProvider` names what stays there.',
          params: connectionParam,
          querystring: z.object({ acceptLosingEvents: z.enum(['true', 'false']).default('false') }),
          response: { 200: z.object({ deleted: z.literal(true), remainsAtProvider: z.array(resourceSchema) }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        personOnly(principal, 'delete a connection');
        return { deleted: true as const, remainsAtProvider: await deleteConnection(ctx, database, principal, request.params.connectionId, request.query.acceptLosingEvents === 'true') };
      },
    );

    app.post(
      `${base}/connections/:connectionId/check`,
      { schema: { tags, summary: 'Check a connection now', description: 'EM-203. Creator or Admin. It is checked every 15 minutes besides. Asked twice within a minute, it answers what it found the first time.', params: connectionParam, response: { 200: connectionSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { database } = await access(request, 'creator');
        await findConnection(ctx.db, database.id, request.params.connectionId);
        await checkConnection(ctx, request.params.connectionId);
        return readConnection(ctx, database, request.params.connectionId);
      },
    );

    app.post(
      `${base}/connections/:connectionId/pause`,
      { schema: { tags, summary: 'Pause a connection', description: 'EM-229. Creator or Admin. No message is handed over from this moment on; those that were being handed over finish, and the others wait. Requests that would send at once are refused with `connection_not_ready`.', params: connectionParam, response: { 200: connectionSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return pauseConnection(ctx, database, principal, request.params.connectionId);
      },
    );

    app.post(
      `${base}/connections/:connectionId/resume`,
      { schema: { tags, summary: 'Resume a connection', description: 'A signed-in Admin. What waited leaves, in its order. The connection is checked, and says so if it still does not work.', params: connectionParam, response: { 200: connectionSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        personOnly(principal, 'resume a connection');
        return resumeConnection(ctx, database, principal, request.params.connectionId);
      },
    );

    app.post(
      `${base}/connections/:connectionId/setup-events`,
      {
        schema: {
          tags,
          summary: 'Set up the events of a connection',
          description: 'EM-283, EM-293. A signed-in Admin. Without `create`, answers the names of what would be created at the provider and, where there is one, a template that does the same. With `create: true`, creates it. `provider_refused` carries the provider’s words.',
          params: connectionParam,
          body: z.object({ create: z.boolean().default(false) }).default({ create: false }),
          response: { 200: z.object({ resources: z.array(resourceSchema), template: z.string().nullable(), templateSteps: z.array(z.string()).optional().describe('How to use the template at the provider.'), created: z.boolean() }), ...errorsFor(400, 401, 403, 404, 502) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        personOnly(principal, 'set up the events of a connection');
        return setUpEvents(ctx, database, principal, request.params.connectionId, request.body.create);
      },
    );

    app.post(
      `${base}/connections/:connectionId/diagnostic`,
      {
        schema: {
          tags,
          summary: 'Send a diagnostic message',
          description: 'EM-205. Creator or Admin. To one member of the project, through this connection whatever the streams use: `userId`, or the `email` they sign in with; left out, yourself. Read the message it names: `accepted` says that mail leaves, and its first event that events come back.',
          params: connectionParam,
          body: z.object({ userId: z.string().max(64).optional(), email: z.string().max(1_000).optional() }).default({}),
          response: { 202: z.object({ messageId: z.string() }), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return reply.code(202).send(await sendDiagnostic(ctx, database, principal, request.params.connectionId, request.body));
      },
    );

    app.post(
      `${base}/connections/:connectionId/import-suppressions`,
      { schema: { tags, summary: 'Read the provider’s suppression list again', description: 'EM-056, EM-236. Creator or Admin. The whole list, within half a minute; what is new is read each day besides, and a new connection is read at once. Hard bounces and complaints are taken in, with the source `provider`. An address that is no contact, and to which this email database never wrote, is kept as a keyed hash only. `suppressionList` of the connection says when it was read, or what is wrong.', params: connectionParam, response: { 202: z.object({ started: z.literal(true) }), ...errorsFor(400, 401, 403, 404) } } },
      async (request, reply) => {
        const { database } = await access(request, 'creator');
        await askForSuppressions(ctx, database, request.params.connectionId);
        return reply.code(202).send({ started: true as const });
      },
    );

    // --- Streams ---

    app.get(
      `${base}/streams`,
      { schema: { tags, summary: 'Read which connection each stream uses', description: 'EM-201. Creator or Admin.', params: databaseIdParam, response: { 200: z.object({ streams: z.array(assignmentSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ streams: (await listAssignments(ctx.db, (await access(request, 'creator')).database.id)).map(streamView) }),
    );

    app.put(
      `${base}/streams/:stream`,
      {
        schema: {
          tags,
          summary: 'Assign a connection and a default sender to a stream',
          description: 'EM-201. A signed-in Admin. `domain_not_verified`, naming the senders, until the domains of the default sender, of those of published templates and of messages that wait are verified on the connection. `connection_not_ready` when it cannot carry this stream. It changes messages not yet attempted, and none that left.',
          params: databaseIdParam.extend({ stream }),
          body: z.object({ connectionId: z.string().max(64).optional(), defaultSenderId: z.string().max(64).optional() }).refine((body) => body.connectionId !== undefined || body.defaultSenderId !== undefined, 'Send a connectionId or a defaultSenderId.'),
          response: { 200: assignmentSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        personOnly(principal, 'assign a connection to a stream');
        return assignStream(ctx, database, principal, request.params.stream, request.body);
      },
    );

    // --- Senders ---

    app.get(
      `${base}/senders`,
      { schema: { tags, summary: 'List the senders', description: 'EM-245. Viewer or above.', params: databaseIdParam, response: { 200: z.object({ senders: z.array(senderSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ senders: await listSenders(ctx, (await access(request, 'viewer')).database.id) }),
    );

    app.post(
      `${base}/senders`,
      { schema: { tags, summary: 'Create a sender', description: 'EM-245. A signed-in Creator or Admin, because a reply-to address outlives the key that would set it. Its address is on one of the sending domains of the email database.', params: databaseIdParam, body: z.object(senderFields), response: { 201: senderSchema, ...errorsFor(400, 401, 403, 404) } } },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return reply.code(201).send(await createSender(ctx, database, principal, request.body));
      },
    );

    app.get(
      `${base}/senders/:senderId`,
      { schema: { tags, summary: 'Read a sender', description: 'Viewer or above.', params: senderParam, response: { 200: senderSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => readSender(ctx, (await access(request, 'viewer')).database.id, request.params.senderId),
    );

    app.patch(
      `${base}/senders/:senderId`,
      {
        schema: {
          tags,
          summary: 'Change a sender',
          description: 'EM-245, EM-453. A signed-in Creator or Admin. Published templates and messages that wait keep the sender as it was; a template then says `updateAvailable`.',
          params: senderParam,
          body: z.object({ label: senderFields.label.optional(), fromName: senderFields.fromName.optional(), fromAddress: senderFields.fromAddress.optional(), replyTo: senderFields.replyTo, postalAddress: senderFields.postalAddress, brandId: senderFields.brandId }).refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one field.'),
          response: { 200: senderSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return updateSender(ctx, database, principal, request.params.senderId, Object.fromEntries(Object.entries(request.body).filter(([, value]) => value !== undefined)));
      },
    );

    app.delete(
      `${base}/senders/:senderId`,
      { schema: { tags, summary: 'Delete a sender', description: 'EM-245. A signed-in Creator or Admin. `sending_state_conflict` while it is the default of a stream or messages wait to leave with it.', params: senderParam, response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(401, 403, 404, 409) } } },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        await deleteSender(ctx, database, principal, request.params.senderId);
        return { deleted: true as const };
      },
    );
  };
}
