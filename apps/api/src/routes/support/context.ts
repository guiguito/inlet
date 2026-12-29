import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ANALYTICS_LIMITS, identityUuidSchema, sanitizeText } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireDatabase, requireSupportDatabase } from '../../services/access.js';
import { clientGoneSignal } from '../../services/analytics-query.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { configPart, conversationsPart, crashesPart, emailPart, linksPart, submissionsPart, usagePart } from '../../services/support/context.js';
import { linkCrashGroup, linksOf, unlinkCrashGroup } from '../../services/support/links.js';
import { findConversations } from '../../services/support/lookup.js';
import { findConversation } from '../../services/support/replies.js';
import { supportOfSubmission } from '../../services/support/submissions.js';
import { emailMessageStateEnum, emailSendingKindEnum } from '../../db/schema.js';
import { withoutTheId } from '../erasures.js';
import { errorsFor, projectIdParam, submissionIdParam } from '../schemas.js';
import { conversationParams, readInletAs } from './conversations.js';

/** What a conversation is tied to in the rest of Inlet (Customer Support 6.6, 7.2). The team's: no client route tells of it (SU-039). */

const linkSchema = z.discriminatedUnion('readable', [
  z.object({
    groupId: z.string().describe('Prefixed cgr_.'),
    linkedAt: z.date(),
    readable: z.literal(true),
    crashDatabaseId: z.string(),
    crashDatabaseName: z.string(),
    title: z.string(),
    state: z.enum(['open', 'resolved', 'ignored']),
    resolvedIn: z.string().nullable().describe('The release it was last resolved in, when one was given.'),
  }),
  z.object({
    groupId: z.string(),
    linkedAt: z.date(),
    readable: z.literal(false).describe('You cannot read its crash database, or it was deleted.'),
    deleted: z.boolean().describe('The group is gone, and the link stays until it is removed. Told to a reader of its crash database, and to everybody once that database is gone too.'),
  }),
]);
const linksSchema = z.object({ links: z.array(linkSchema).describe('In the order they were linked.') });

const openedFromSchema = z
  .array(
    z.object({
      submissionId: z.string(),
      readable: z.boolean().describe('Whether you can read its feedback database. The fields below are null otherwise.'),
      deleted: z.boolean().describe('It was deleted since, or its database. Not told to who cannot read a database that is there.'),
      feedbackDatabaseId: z.string().nullable(),
      feedbackDatabaseName: z.string().nullable(),
    }),
  )
  .describe('SU-010, SU-070: the submissions the conversation was opened from: none, one, or more after a merge.');
const supportOfSubmissionSchema = z.object({
  databases: z.array(
    z.object({
      supportDatabaseId: z.string(),
      name: z.string(),
      mayOpen: z.boolean().describe('You are a Creator or Admin there: `POST …/conversations` with `from: submission` opens one.'),
      conversation: z
        .object({ id: z.string(), number: z.int(), state: z.enum(['new', 'open', 'waiting', 'solved']), assignee: z.string().nullable().describe('The name of the member it is assigned to.'), filtered: z.boolean().describe('It is in Filtered.') })
        .nullable()
        .describe('The one that was opened from this submission.'),
      pending: z.boolean().describe('SU-071: a rule asks for one, which Inlet opens within seconds, or tries again for a day.'),
      problem: z.string().nullable().describe('Why there is none yet, or, once `pending` is false, why none was opened: a person may still do so.'),
      unreachable: z.enum(['no_address', 'not_linked', 'suppressed', 'channel_problem']).nullable().describe('SU-070: to say before one is opened. Nobody would receive a reply: no address was given, the support database has no email, the address is suppressed, or email does not work there now.'),
    }),
  ),
});

const KINDS = ['user', 'installation', 'session', 'address', 'device'] as const;
const foundBySchema = z.object({
  kind: z.enum(KINDS),
  proof: z.enum(['verified', 'vouched', 'claimed']).describe('How sure it is that the ID is theirs. An installation and a session are always claimed: they are what the application said.'),
});
const claimed = z
  .array(z.enum(KINDS))
  .describe('SU-103: the warning at the head of the part names these. What found something here, on this page or not, and that this person only claims. An installation or a session is named only when something you can read carries it with somebody else’s identity. Each item says apart how it was found.');
const partSchema = z.discriminatedUnion('part', [
  z.object({
    part: z.literal('conversations'),
    claimed,
    items: z
      .array(z.object({ id: z.string(), number: z.int(), subject: z.string(), state: z.enum(['new', 'open', 'waiting', 'solved']), lastEntryAt: z.date(), foundBy: z.array(foundBySchema).describe('An address is as sure as the less sure of the two conversations makes it.') }))
      .describe('SU-100: the latest 20 others of this support database, by verified user ID, device or address.'),
  }),
  z.object({
    part: z.literal('crashes'),
    claimed,
    items: z
      .array(
        z.object({
          crashDatabaseId: z.string(),
          crashDatabaseName: z.string(),
          groupId: z.string(),
          title: z.string(),
          state: z.enum(['open', 'resolved', 'ignored']),
          resolvedIn: z.string().nullable().describe('The release it was last resolved in, when one was given.'),
          reports: z.int().describe('Those that carry one of the IDs.'),
          lastReceivedAt: z.date(),
          by: z.array(foundBySchema),
          linked: z.boolean().describe('SU-072: the conversation is linked to it.'),
        }),
      )
      .describe('SU-101: the groups met in a session of the conversation, then the latest. 20 at most.'),
  }),
  z.object({
    part: z.literal('submissions'),
    claimed,
    openedFrom: openedFromSchema,
    items: z
      .array(z.object({ feedbackDatabaseId: z.string(), feedbackDatabaseName: z.string(), submissionId: z.string(), receivedAt: z.date(), firstTextAnswer: z.string().nullable(), by: z.array(foundBySchema) }))
      .describe('SU-101: the latest 20.'),
  }),
  z.object({
    part: z.literal('usage'),
    claimed,
    databases: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          answer: z.enum(['ok', 'partial', 'unavailable']).describe('`partial`: the older events were not read in time, and the rest is there. `unavailable`: the event store did not answer within a second, or is busy. That there is no profile is said with `ok`.'),
          profile: z
            .object({
              installationId: z.string().describe('Of a user ID: the installation seen last.'),
              userId: z.string().nullable().describe('Of an installation: the user ID seen last on it.'),
              installations: z.int().describe('How many the user ID was seen on. 1 for an installation.'),
              platform: z.string().nullable(),
              platformVersion: z.string().nullable(),
              appVersion: z.string().nullable(),
              country: z.string().nullable(),
              firstSeen: z.string().nullable(),
              lastSeen: z.string().nullable(),
            })
            .nullable()
            .describe('That of the verified user ID, else of the installation, else of the user ID they claim. One, and `by` says of which.'),
          events: z.array(z.object({ name: z.string(), at: z.string(), screen: z.string().nullable().describe('Of `screen_viewed`: the screen, as the application named it. Null for any other event.') })).describe('Of that profile: the last 20 before the person’s latest message, newest first.'),
          by: z.array(foundBySchema),
        }),
      )
      .describe('SU-101: each analytics database you can read.'),
  }),
  z.object({
    part: z.literal('email'),
    claimed,
    databases: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          contact: z.object({ id: z.string(), address: z.string() }).nullable(),
          messages: z.array(z.object({ id: z.string(), sendingKind: z.enum(emailSendingKindEnum.enumValues).describe('`support`: a reply of a support database, whose words are in its conversation alone.'), subject: z.string().nullable().describe('Null until the message is written, as of a campaign that waits for its wave, when its content is not kept (`storeContent` false), and once it was deleted (`contentRemovedAt`).'), state: z.enum(emailMessageStateEnum.enumValues), storeContent: z.boolean(), contentRemovedAt: z.date().nullable(), at: z.date() })).describe('The last 5 of the contact; without a contact, those to the address.'),
          suppressed: z.boolean().describe('Of the contact’s address, or without a contact of the person’s.'),
          by: z.array(foundBySchema),
        }),
      )
      .describe('SU-101: each email database you can read. The contact of the verified user ID, else of the address, else of the user ID they claim.'),
  }),
  z.object({
    part: z.literal('config'),
    claimed: claimed.describe('SU-103: of what this person only claims, that without which the values would be others.'),
    country: z.string().nullable().describe('The one you gave. Null: none was used.'),
    computedAt: z.date().describe('Now: what their app would receive, not what it did.'),
    databases: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          version: z.int(),
          parameters: z.array(z.object({ key: z.string(), value: z.unknown(), defaultValue: z.unknown(), condition: z.string().nullable().describe('The name of the condition that gave the value.') })).describe('Those whose value is not the default.'),
        }),
      )
      .describe('SU-102: the active version of each config database you can read. One with nothing published is left out.'),
  }),
]);
const ASKED_MAX = 20;
const askedList = <T extends z.ZodType>(id: T) => z.array(id).max(ASKED_MAX).default([]);
/** SU-104. Each as it is stored, so that what a page holds finds what a client sent. */
const findBodySchema = z
  .strictObject({
    userIds: askedList(z.string().overwrite(sanitizeText).min(1).max(ANALYTICS_LIMITS.userIdMaxLength)),
    installationIds: askedList(identityUuidSchema),
    sessionIds: askedList(identityUuidSchema),
    addresses: askedList(
      z.string().max(320).transform((value, issues) => {
        const address = normalizeAddress(value);
        if (address) return address.key;
        issues.addIssue({ code: 'custom', message: 'That is not an email address.' });
        return z.NEVER;
      }),
    ),
  })
  .refine((ids) => {
    const asked = Object.values(ids).flat().length;
    return asked >= 1 && asked <= ASKED_MAX;
  }, `Ask for 1 to ${ASKED_MAX} IDs in all.`);
const foundSchema = z.object({
  items: z
    .array(
      z.object({
        supportDatabaseId: z.string(),
        supportDatabaseName: z.string(),
        id: z.string(),
        number: z.int(),
        subject: z.string(),
        state: z.enum(['new', 'open', 'waiting', 'solved']),
        assignee: z.string().nullable().describe('The name of the member it is assigned to.'),
        foundBy: z.array(foundBySchema).describe('The kinds that matched, whichever participant has them. Where several of a kind did, the surest.'),
      }),
    )
    .describe('The latest 20.'),
});
const PARTS = { conversations: conversationsPart, crashes: crashesPart, submissions: submissionsPart, usage: usagePart, email: emailPart, config: configPart };

export function supportContextRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support conversations'];
    readInletAs(ctx, app);

    app.post(
      '/projects/:projectId/support-conversations/find',
      {
        schema: {
          tags,
          summary: 'Find the conversations that carry an ID or an address',
          description: 'SU-104. For a page that holds the IDs: a profile, a contact, a submission, a crash report. The conversations of the support databases of the project that you can read; the others are not mentioned. Neither those in Filtered nor those merged into another. 1 to 20 IDs in all. A POST, since an address does not belong in a URL. Empty, whatever the reason, when you can read no support database there. `503 support_busy` when support does not answer within a second: it is then not known whether there are any.',
          params: projectIdParam,
          body: findBodySchema,
          response: { 200: foundSchema, ...errorsFor(400, 401, 403, 503) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        return withoutTheId(request, async () => ({ items: await findConversations(ctx, principal, request.params.projectId, request.body) }), 'finding conversations failed');
      },
    );

    app.get(
      '/feedback-databases/:databaseId/submissions/:submissionId/support-conversations',
      {
        schema: {
          tags,
          summary: 'Read what support has of a submission',
          description: 'SU-070, SU-071, FR-213. Viewer or above of the feedback database. Each support database of the project that you can read, with the conversation opened from this submission, or why there is none; the others are not mentioned. `503 support_busy` when support does not answer within a second: it is then not known.',
          params: submissionIdParam,
          response: { 200: supportOfSubmissionSchema, ...errorsFor(401, 403, 404, 503) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { databaseId, submissionId } = request.params;
        await requireDatabase(ctx.db, principal, databaseId, 'viewer');
        return { databases: await supportOfSubmission(ctx, principal, databaseId, submissionId) };
      },
    );

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/context/:part',
      {
        schema: {
          tags,
          summary: 'Read one part of what Inlet knows of the person of a conversation',
          description: 'SU-100 to SU-103. Viewer or above. Each part is asked for apart. It is found by the IDs of the requester alone, in the databases of the project that you can read: nothing says that there are others. `503 support_busy` when a part cannot be read within five seconds: what it holds is then not known.',
          params: conversationParams.extend({ part: z.enum(['conversations', 'crashes', 'submissions', 'usage', 'email', 'config']) }),
          querystring: z.object({ country: z.string().regex(/^[A-Za-z]{2}$/).toUpperCase().optional().describe('Of `config` alone: the country to compute with, as ISO 3166-1 alpha-2. None is used otherwise.') }),
          response: { 200: partSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request, reply) => {
        const gone = clientGoneSignal(reply);
        const principal = await requireManagementPrincipal(ctx, request);
        const { databaseId, conversationId, part } = request.params;
        const { database } = await requireSupportDatabase(ctx.db, principal, databaseId, 'viewer');
        return PARTS[part](ctx, principal, database, conversationId, { country: request.query.country, gone });
      },
    );

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/links',
      {
        schema: {
          tags,
          summary: 'List the crash groups a conversation is linked to',
          description: 'SU-072, SU-101. Viewer or above. A group is described only to a reader of its crash database. `503 support_busy` when they cannot be read within five seconds.',
          params: conversationParams,
          response: { 200: linksSchema, ...errorsFor(401, 403, 404, 503) },
        },
      },
      async (request, reply) => {
        const gone = clientGoneSignal(reply);
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { links: await linksPart(ctx, principal, database, request.params.conversationId, { gone }) };
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/links',
      {
        schema: {
          tags,
          summary: 'Link a conversation to a crash group',
          description: 'SU-072. Creator or Admin, who can read the crash group: `crash_group_not_found` otherwise, whatever the reason. A group of the same project, and ten to a conversation. One that is linked already is answered with 200.',
          params: conversationParams,
          body: z.strictObject({ crashDatabaseId: z.string().min(1).max(64), groupId: z.string().min(1).max(64) }),
          response: { 200: linksSchema.describe('It was linked already.'), 201: linksSchema.describe('Linked.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const id = await findConversation(ctx.db, access.database.id, request.params.conversationId);
        const isNew = await linkCrashGroup(ctx, access, principal, id, request.body);
        // It may have been merged meanwhile.
        return reply.code(isNew ? 201 : 200).send({ links: await linksOf(ctx, principal, await findConversation(ctx.db, access.database.id, id)) });
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId/links/:groupId',
      {
        schema: {
          tags,
          summary: 'Remove the link to a crash group',
          description: 'SU-072. Creator or Admin. Also of a group that was deleted, or that you cannot read.',
          params: conversationParams.extend({ groupId: z.string().min(1) }),
          response: { 204: z.undefined().describe('Removed.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await unlinkCrashGroup(ctx, access, principal, await findConversation(ctx.db, access.database.id, request.params.conversationId), request.params.groupId);
        return reply.code(204).send();
      },
    );
  };
}
