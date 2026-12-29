import { eq } from 'drizzle-orm';
import { Readable } from 'node:stream';
import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { contactUserIdSchema, emailAddressSchema, normalizeAddress } from '@inlet/shared/email';
import { canonicalLocale, roleAtLeast, sanitizeText } from '@inlet/shared';
import { SUPPORT_LIMITS, SUPPORT_VIEWS, TAG_COLORS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import { supportConversations, supportDeliveryStateEnum, supportEmailCertaintyEnum, supportSourceEnum, type SupportBlockRow, type SupportConversationRow } from '../../db/schema.js';
import { readUpload } from '../../lib/multipart.js';
import { apiError } from '../../lib/errors.js';
import { requireSupportDatabase } from '../../services/access.js';
import type { Principal } from '../../services/access.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { recordSupportActivity } from '../../services/support/activity.js';
import { addOnBehalf, openOnBehalf } from '../../services/support/behalf.js';
import { attributesSchema, oneLine } from '../../services/support/client.js';
import { BULK_MAX, changeConversation, changeMany } from '../../services/support/changes.js';
import { sendAgain } from '../../services/support/delivery-news.js';
import { isHeld } from '../../services/email/hold.js';
import { reach } from '../../services/support/deliveries.js';
import { exportConversations, exportConversationsPage, exportPerson } from '../../services/support/exports.js';
import { ENTRIES_MAX, listConversations, markReadByMember, readConversation, searchConversations } from '../../services/support/inbox.js';
import { mergeConversation } from '../../services/support/merge.js';
import { addParticipant, attachToUser, changeAddress, removeParticipant } from '../../services/support/participants.js';
import { absent, present } from '../../services/support/presence.js';
import { discardProposal, propose, readProposal, sendProposal } from '../../services/support/proposals.js';
import { findConversation, saveDraft, sendReply, startConversation, teamOwner, undoReply, writeNote } from '../../services/support/replies.js';
import { blockSender, deleteConversation, listBlocks, markSpam, restoreConversation, unblock } from '../../services/support/triage.js';
import { entryHtml, entryOriginal } from '../../services/support/files.js';
import { openFromSubmission } from '../../services/support/submissions.js';
import { attachmentNotFound, inDatabase, UNKNOWN_TYPE } from '../../services/support/timeline.js';
import { attachmentFor, uploadForTeam } from '../../services/support/uploads.js';
import { idempotencyKey } from '../email/messages.js';
import { withoutTheId } from '../erasures.js';
import { databaseIdParam, errorResponseSchema, errorsFor } from '../schemas.js';
import { asDownload, sendAttachment } from './download.js';

/** What the team does with conversations and the people in them (Customer Support 7.2, 7.3). A secret key or a session. */

const FILTERED_REASONS =
  'SU-063: `held`, `spam`, `blocked`, or of mail `automatic`, `too_many` from one address, `too_much_mail` for the database, `lost`, `conversation_full` or `database_full`. Null in the inbox.';

const blockSchema = z.object({
  id: z.string().describe('Prefixed blk_.'),
  kind: z.enum(['device', 'user', 'address', 'domain']),
  value: z.string().describe('The device participant’s ID, the verified user ID, the address or the domain. `erased:` and a keyed hash once the person was erased (SU-142): the block still holds.'),
  note: z.string().nullable(),
  createdByUserId: z.string().nullable(),
  createdByCredentialId: z.string().nullable(),
  createdAt: z.date(),
});
const note = z
  .string()
  .overwrite((value) => sanitizeText(value).trim())
  .max(500)
  .nullish()
  .describe('For the team: why.');
const blockBodySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('device'), value: z.string().min(1).max(64), note }),
  z.object({ kind: z.literal('user'), value: contactUserIdSchema, note }),
  z.object({ kind: z.literal('address'), value: z.string().min(1).max(320), note }),
  z.object({ kind: z.literal('domain'), value: z.string().min(1).max(255), note }),
]);
const blockParams = databaseIdParam.extend({ blockId: z.string().min(1) });

/** What is logged of a failure on the routes whose body names a person. */
const OPENING = 'opening a conversation failed';
const TAKING_PART = 'a change of who takes part failed';

export const conversationParams = databaseIdParam.extend({ conversationId: z.string().min(1) });
const entryParams = conversationParams.extend({ entryId: z.string().min(1) });
const filteredSchema = z.object({
  id: z.string().describe('The conversation asked for, or the one it was merged into.'),
  state: z.enum(['new', 'open', 'waiting', 'solved']),
  filteredReason: z.string().nullable().describe(FILTERED_REASONS),
  filteredAt: z.date().nullable().describe('It is deleted 30 days later.'),
});

const attachmentSchema = z.object({
  id: z.string().describe('Prefixed sat_.'),
  name: z.string().describe('As its sender named it.'),
  type: z.string().nullable().describe('SU-060: what its bytes are, whatever its name says. Null: not known.'),
  bytes: z.int(),
  width: z.int().nullable().describe('Null, as the height, for a file that is not an image: it is offered as a download, and never opened.'),
  height: z.int().nullable(),
});
/** An entry as the team sees it. Never for a client. */
export const entryViewSchema = z.object({
  id: z.string().describe('Prefixed ent_.'),
  position: z.int().describe('Its place in the timeline: send the last one you saw as `lastSeen`.'),
  kind: z.enum(['message', 'reply', 'note', 'activity']),
  createdAt: z.date(),
  author: z.object({ kind: z.enum(['person', 'user', 'key', 'inlet']), id: z.string().nullable(), name: z.string().nullable() }),
  shownName: z.string().nullable().describe('Of a reply: the name the person sees.'),
  preparedByCredentialId: z.string().nullable().describe('The key that proposed what a member sent, or the secret key that added a message in the person’s name. Null on a message: it came from the application.'),
  preparedByLabel: z.string().nullable().describe('The name of that key.'),
  text: z.string().nullable(),
  markdown: z.string().nullable(),
  status: z.enum(['leaving', 'sent', 'read']).nullable().describe('Of a reply. `leaving`: its author can still take it back.'),
  leavesAt: z.date().nullable(),
  releasedAt: z.date().nullable(),
  deliveries: z
    .array(z.object({ participantId: z.string(), state: z.enum(supportDeliveryStateEnum.enumValues), reason: z.string().nullable(), address: z.string().nullable().describe('Where it went, which may not be their address now. Null while it is in no message, and once the email log no longer has it.'), stateAt: z.string(), readAt: z.string().nullable().describe('When they read it in the application, before its email had left.'), test: z.boolean().describe('It went through the test connection: nobody received it, whatever `state` says.') }))
    .describe('SU-068. Of a reply: how it stands by email with each it is sent to, `canceled` when it did not have to leave. Empty when the application alone shows it.'),
  activity: z.object({ kind: z.string(), details: z.record(z.string(), z.unknown()) }).nullable(),
  mentions: z.array(z.string()),
  attachments: z.array(attachmentSchema),
  email: z
    .object({
      verified: z.boolean().describe('SU-055: the mail provider says that the sender is who the message says. False: anybody may have written it.'),
      sender: z.string().nullable().describe('Its address. Null when it is not known.'),
      partOfConversation: z.boolean().describe('SU-057. False: somebody else, who receives no reply.'),
      shownToPerson: z.boolean().describe('Their application shows it, if they have one: only what they wrote themselves, verified.'),
      automatic: z.boolean().describe('SU-062: such as an out-of-office answer. It changed nothing.'),
      fault: z.enum(['unreadable', 'lost']).nullable().describe('SU-054: `text` is then Inlet’s, and not the sender’s.'),
      folded: z.string().nullable().describe('SU-063: `blocked` or `spam`, when all of it is folded.'),
      subject: z.string().nullable().describe('Of this message, in the words of its sender.'),
      foldedText: z.string().nullable().describe('SU-059: what it quotes, and its signature.'),
      cc: z.array(z.string()).describe('SU-058. They receive nothing.'),
      leftOut: z.array(z.object({ name: z.string(), reason: z.string() })).describe(
          'SU-060: what of it is not here, and why: `program`, `infected`, `spam` or `blocked` for all files of such mail, `too_many_files` past 20, `too_large` past 25 MB in all, `not_scanned` when the scanner is there and did not get through it, `too_much_mail`, `too_long` for the end of a text, or `erased` for what it quoted of a person who was erased since (SU-142).',
        ),
      hasHtml: z.boolean().describe('SU-059: `/entries/{entryId}/html` gives it.'),
      hasOriginal: z.boolean().describe('SU-140: an Admin can download it, for 30 days, from `/entries/{entryId}/original`.'),
    })
    .nullable()
    .describe('Of a message that came by email, else null.'),
});
const stateSchema = z.enum(['new', 'open', 'waiting', 'solved']);
const requesterSchema = z.object({
  id: z.string().describe('Prefixed prt_.'),
  name: z.string().nullable(),
  email: z.string().nullable(),
  emailCertainty: z.enum(supportEmailCertaintyEnum.enumValues).nullable().describe('`claimed`: typed by the person, or given by a member. `vouched`: given by the team’s backend. `verified`: they wrote from it, and their provider says so.'),
  userId: z.string().nullable(),
  userIdVerified: z.boolean().describe('False: the person claims that user ID. Do not disclose account details on that basis alone (SU-103).'),
});
const conversationRowSchema = z.object({
  id: z.string().describe('Prefixed cnv_.'),
  number: z.int(),
  subject: z.string(),
  state: stateSchema,
  stateSince: z.date(),
  priority: z.enum(['normal', 'urgent']),
  source: z.enum(supportSourceEnum.enumValues),
  sourceLabel: z.string().nullable().describe('SU-074: where a backend says it comes from.'),
  language: z.string().nullable(),
  appVersion: z.string().nullable().describe('Of the latest message that gave one.'),
  snoozedUntil: z.date().nullable(),
  snoozedUntilReply: z.boolean(),
  snoozedGroup: z.string().nullable().describe('SU-015: the crash group whose resolution it waits for. What it is, `/links` says to who can read it.'),
  awaitingSince: z.date().nullable().describe('SU-124: since when the person waits for an answer.'),
  filteredReason: z.string().nullable().describe(FILTERED_REASONS),
  filteredAt: z.date().nullable().describe('It is deleted 30 days later.'),
  createdAt: z.date(),
  lastEntryAt: z.date(),
  lastPersonAt: z.date().nullable(),
  lastRepliedAt: z.date().nullable(),
  solvedAt: z.date().nullable().describe('The last time it was solved, kept when it is opened again.'),
  isLate: z.boolean().describe('SU-124: it is `new` or `open`, not snoozed, and the person has waited for longer than the reply target of the settings.'),
  assignee: z.object({ id: z.string(), name: z.string() }).nullable(),
  requester: requesterSchema,
  tags: z.array(z.object({ id: z.string(), name: z.string(), color: z.enum(TAG_COLORS) })),
  lastMessage: z.object({ kind: z.enum(['message', 'reply']), line: z.string(), leaving: z.boolean(), email: z.object({ verified: z.boolean(), sender: z.string().nullable(), partOfConversation: z.boolean() }).nullable().describe('Of a message that came by email: who sent it, and whether that is proven. It may not be the requester.') }).nullable().describe('The first line of the last message or reply. `leaving`: its author can still take it back.'),
  proposal: z.object({ stale: z.boolean() }).nullable().describe('SU-152: a reply waits there for a member to send it. `stale`: the person has written since what its author had read.'),
  unread: z.boolean().nullable().describe('SU-112: somebody else wrote since the reader’s own marker. Null for an API key.'),
  presence: z.array(z.object({ userId: z.string(), writing: z.boolean() })).describe('SU-084: the members looking at it now. Always empty for an API key.'),
});
const proposalSchema = z.object({
  markdown: z.string(),
  reason: z.string().nullable().describe('For the team.'),
  author: z.object({ kind: z.enum(['user', 'key']), id: z.string(), name: z.string().nullable() }),
  createdAt: z.date().describe('Which proposal it is: send it back with `/proposal/send`.'),
  stale: z.boolean().describe('The person has written since what its author had read.'),
});
const participantSchema = z.object({
  id: z.string().describe('Prefixed prt_.'),
  isRequester: z.boolean().describe('The conversation is theirs. The others receive the replies sent since they were added, by email, and read nothing in the application.'),
  name: z.string().nullable(),
  email: z.string().nullable(),
  emailCertainty: requesterSchema.shape.emailCertainty,
  givenByMember: z.boolean().describe('SU-065: a member gave this address, and replies go to it before any other.'),
  addedByUserId: z.string().nullable(),
  addedAt: z.date().nullable(),
  removedAt: z.date().nullable().describe('They receive nothing more since.'),
  merged: z.boolean().describe('SU-017: a second row of somebody who had been added to both of two conversations that were merged. They go on by the other.'),
});
const participantParams = conversationParams.extend({ participantId: z.string().min(1) });
const personMayReadAll = z.boolean().default(false).describe('Whoever asks knows that the person will read all of the conversation in the application.');
const ratingsSchema = z
  .array(z.object({ solution: z.date().describe('When it was solved, as it was asked about.'), answer: z.enum(['yes', 'no']), comment: z.string().nullable().describe('Written by a person.'), by: z.enum(['app', 'email']).describe('`email`: by the link of an email, which somebody it was forwarded to may have followed.'), createdAt: z.date(), changedAt: z.date() }))
  .describe('SU-125: what was answered to “Did this solve your problem?”, one for each solution, in their order.');
const conversationViewSchema = conversationRowSchema.extend({
  mergedFrom: z.object({ id: z.string(), number: z.int() }).nullable().describe('SU-017: the conversation asked for, when it was merged into this one.'),
  continues: z.string().nullable().describe('SU-013: the earlier conversation it follows.'),
  timesReopened: z.int(),
  firstRepliedAt: z.date().nullable(),
  firstContext: z.record(z.string(), z.unknown()).nullable().describe('Platform, system and application at the first message.'),
  latestContext: z.record(z.string(), z.unknown()).nullable(),
  attributes: z.record(z.string(), z.unknown()).describe('As the application sent them: claimed.'),
  requester: requesterSchema.extend({ deviceId: z.string().nullable().describe('What a block of kind `device` takes.'), installationId: z.string().nullable(), sessionId: z.string().nullable() }),
  participants: z.array(participantSchema).describe('SU-058: the person first, then those whom a member added.'),
  entries: z.array(entryViewSchema).describe('The latest, or those before `before`, in their order: 200, or `limit`.'),
  before: z.int().nullable().describe('Pass it as `before` to read the entries before these. Null when there are none.'),
  readTo: z.int().nullable().describe('SU-112: the last position the reader marked as read. Null for an API key.'),
  ratings: ratingsSchema,
  proposal: proposalSchema.nullable().describe('SU-152: a reply that waits for a member to send it.'),
  draft: z.object({ kind: z.enum(['reply', 'note']), markdown: z.string(), updatedAt: z.date() }).nullable().describe('The reader’s own unsent text.'),
});
const pageLimit = z.coerce.number().int().min(1).max(100).default(50);
const pageCursor = z.string().max(200).optional().describe('The `nextCursor` of the page before.');
/** In UTC from here on: PostgreSQL takes neither every year nor every offset that this format does. */
const instant = z.iso
  .datetime({ offset: true })
  .refine((value) => Date.parse(value) >= Date.UTC(2000) && Date.parse(value) < Date.UTC(2100), 'An instant from the year 2000 to 2099.')
  .transform((value) => new Date(value).toISOString())
  .optional();
const listQuery = z.object({
  view: z.enum(SUPPORT_VIEWS).default('to_answer').describe('SU-110. `mine`, `unassigned`, `to_answer` and `waiting` leave out what is solved or snoozed. `to_answer` has the longest wait first, `snoozed` the next to come back, and the others the latest first.'),
  tag: z.string().min(1).max(64).optional().describe('Its ID, or its name whatever its case.'),
  assigneeId: z.string().min(1).max(64).optional(),
  channel: z.enum(['app', 'email']).optional(),
  priority: z.enum(['normal', 'urgent']).optional(),
  state: stateSchema.optional(),
  language: z
    .string()
    .max(64)
    .refine((value) => canonicalLocale(value) !== null, 'A BCP 47 language tag, like fr or en-GB.')
    .transform((value) => canonicalLocale(value)!)
    .optional()
    .describe('`fr` takes `fr-CA` too.'),
  appVersion: z.string().min(1).max(64).optional(),
  from: instant.describe('Created at this instant or after.'),
  to: instant.describe('Created before this instant.'),
  crashGroupId: z.string().min(1).max(64).optional().describe('CR-122: those linked to this crash group. It matches the links that every reader of a conversation sees, and does not say whether the group exists.'),
  waits: z.enum(['true', 'false']).transform((value) => value === 'true').optional().describe('With `crashGroupId`: only those that wait for its resolution.'),
  cursor: pageCursor,
  limit: pageLimit,
});
/** Strict: a filter misspelt would be none, and the file would hold every conversation. */
const exportQuery = listQuery
  .omit({ view: true, cursor: true, limit: true })
  .extend({ view: z.enum(SUPPORT_VIEWS).exclude(['mine', 'mentions']).default('all').describe('SU-110. `all` is the whole inbox, and `filtered` what is not in it.'), format: z.enum(['csv', 'json']).default('csv') })
  .strict();
const exportPageBody = exportQuery.omit({ format: true }).extend({ waits: z.boolean().optional().describe('With `crashGroupId`: only those that wait for its resolution.'), cursor: pageCursor, limit: z.int().min(1).max(100).default(20).describe('A page also ends before the conversation that would take it past 200,000 characters. It holds one at least, however long.') });
const personBodySchema = z.strictObject({
  kind: z.enum(['user', 'installation', 'address']).describe('What `id` is, as for an erasure.'),
  id: z.string().min(1).max(1_000).describe('The user ID or the installation ID as the application sent it, or the address in any letter case.'),
});
const personHeldSchema = z.object({
  id: z.string(),
  number: z.int(),
  subject: z.string(),
  createdAt: z.date(),
  source: z.enum(supportSourceEnum.enumValues),
  sourceLabel: z.string().nullable(),
  language: z.string().nullable(),
  appVersion: z.string().nullable(),
  firstContext: z.record(z.string(), z.unknown()).nullable(),
  latestContext: z.record(z.string(), z.unknown()).nullable(),
  attributes: z.record(z.string(), z.unknown()),
});
const toldEntrySchema = z.object({ kind: z.enum(['message', 'reply']), at: z.date(), author: z.string().nullable().describe('Of a reply: the name the person sees.'), text: z.string(), foldedText: z.string().nullable().describe('SU-059: of a message by email, its signature and what it quotes.'), attachments: z.array(z.string()).describe('By name.'), email: z.object({ verified: z.boolean(), subject: z.string().nullable(), leftOut: z.array(z.object({ name: z.string(), reason: z.string() })) }).nullable().describe('SU-055: of a message that came by email.') });
const personConversationSchema = personHeldSchema.extend({
  merged: z.array(personHeldSchema).describe('SU-017: what the conversations merged into it still hold. Their entries are among its own.'),
  person: z
    .array(
      z.object({
        name: z.string().nullable(),
        email: z.string().nullable(),
        emailCertainty: z.enum(supportEmailCertaintyEnum.enumValues).nullable(),
        userId: z.string().nullable(),
        userIdVerified: z.boolean(),
        deviceId: z.string().nullable(),
        installationId: z.string().nullable(),
        sessionId: z.string().nullable(),
        sessionIds: z.array(z.string()).describe('The latest ten, that one included.'),
        createdAt: z.date(),
      }),
    )
    .describe('What is held of them there. Several after a merge.'),
  entries: z.array(toldEntrySchema),
  ratings: ratingsSchema,
  unproven: z.object({ why: z.string(), messages: z.array(toldEntrySchema) }).describe('What came by email under their address without a proof that they wrote it.'),
});
const personExportSchema = z.object({
  supportDatabaseId: z.string(),
  exportedAt: z.date(),
  subject: personBodySchema,
  about: z.string(),
  conversations: z.array(personConversationSchema),
  claimed: z.array(personConversationSchema).describe('Whose author gave the user ID or the address without a proof (SU-035).'),
  inOthers: z.object({ why: z.string(), messages: z.array(toldEntrySchema.extend({ conversation: z.int().describe('Its number.') })) }).describe('SU-057, SU-058: of an address, what came from it in conversations that are somebody else’s.'),
  notes: z.object({ why: z.string(), notes: z.array(z.object({ conversation: z.int().describe('Its number.'), at: z.date(), text: z.string(), attachments: z.array(z.string()) })) }).describe('The team’s, apart: the law of some countries includes them.'),
});
const countsSchema = z.object(Object.fromEntries(SUPPORT_VIEWS.map((view) => [view, z.int()])) as Record<(typeof SUPPORT_VIEWS)[number], z.ZodInt>);

const conversationChangedSchema = z
  .object({
    error: z.object({
      code: z.literal('conversation_changed'),
      message: z.string(),
      details: z.object({ conversationId: z.string().describe('The one asked for, or the one it was merged into.'), before: z.int().nullable().describe('Not null: more was written than the entries here. Read it with `before` in the conversation, before sending.'), entries: z.array(entryViewSchema).describe('What was written after `lastSeen`, by anybody, their own entries included: the latest 50. All of the latest when it was merged since.') }),
    }),
  })
  .describe('SU-082: something was written since, whom a reply reaches was changed, or the conversation was merged.');

const markdown = z.string().overwrite(sanitizeText).max(SUPPORT_LIMITS.replyMax).describe('Paragraphs, bold, italic, lists, quotes, links and code (SU-081).');
const attachmentIds = z.array(z.string().max(64)).max(SUPPORT_LIMITS.imagesPerReply).default([]).describe('SU-081: files uploaded within the hour by the same member or key, 10 MB in all. A reply that reaches the person in the application alone takes images alone.');
const replyBodySchema = z.object({
  markdown,
  attachmentIds,
  then: z.enum(['wait', 'solve', 'open']).default('wait').describe('What the conversation becomes: `waiting`, `solved` or `open`.'),
  lastSeen: z.int().min(0).describe('The `position` of the last entry its author saw.'),
  assign: z.boolean().default(true).describe('Assign the conversation to its author when it has no assignee.'),
});
const noteBodySchema = z.object({ markdown, attachmentIds, mentions: z.array(z.string().max(64)).max(50).default([]).describe('User IDs. Those who cannot read the database are left out.') });
const replyParams = conversationParams.extend({ entryId: z.string().min(1) });
const draftBodySchema = z.object({ kind: z.enum(['reply', 'note']), markdown: markdown.describe('An empty text removes the draft.') });

const proposalBodySchema = z.strictObject({
  markdown,
  reason: z.string().overwrite((value) => sanitizeText(value).trim()).max(500).nullish().describe('For the team: why this answer.'),
  lastSeen: z.int().min(0).describe('The `position` of the last entry its author read. The proposal is marked once the person has written after it.'),
});
const sendProposalBodySchema = z.strictObject({
  markdown: markdown.optional().describe('Edited. As it was proposed when left out.'),
  then: replyBodySchema.shape.then,
  lastSeen: replyBodySchema.shape.lastSeen,
  assign: replyBodySchema.shape.assign,
  createdAt: z.coerce.date().describe('The `createdAt` of the proposal that was read. `conversation_changed` when another has replaced it.'),
});

const text = z.string().overwrite(sanitizeText).min(1).max(SUPPORT_LIMITS.textMax).refine((value) => value.trim() !== '', 'Write something.');
const address = z.string().max(254).pipe(emailAddressSchema).transform((value) => normalizeAddress(value)!.address);
const openBodySchema = z.discriminatedUnion('from', [
  z
    .strictObject({
      from: z.literal('team').describe('SU-073: its first entry is a reply to somebody who has not written.'),
      userId: contactUserIdSchema.optional().describe('They find it in the application, under a user token.'),
      email: address.optional().describe('They receive it by email, and answer by it. `recipient_unreachable` where no email database is linked.'),
      subject: z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.subjectMax),
      markdown,
      assign: z.boolean().default(true).describe('Assign it to the member who opens it.'),
    })
    .refine(({ userId, email }) => (userId === undefined) !== (email === undefined), { path: ['userId'], message: 'Give a user ID or an address, and not both.' }),
  z
    .strictObject({
      from: z.literal('person').describe('SU-074: its first entry is a message in the person’s name. A secret key only.'),
      text,
      userId: contactUserIdSchema.optional().describe('Taken as verified: under a user token of this ID, the conversation can be read and answered in the application.'),
      email: address.optional().describe('Taken as vouched for by you.'),
      name: z.string().overwrite(oneLine).max(100).nullish(),
      source: z.string().overwrite(oneLine).max(60).nullish().describe('Where it comes from, for the team, such as Forum.'),
      tags: z.array(z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.tagNameMax)).max(20).optional().describe('By name. One that does not exist is created.'),
      attributes: attributesSchema.optional(),
    })
    .refine(({ userId, email }) => userId !== undefined || email !== undefined, { path: ['userId'], message: 'Say whose message it is, with a user ID or an address.' }),
  z.strictObject({
    from: z.literal('submission').describe('SU-070: its first entries are the answers of a submission.'),
    feedbackDatabaseId: z.string().min(1).max(64),
    submissionId: z.string().min(1).max(64),
  }),
]);
const openedSchema = z.object({
  conversationId: z.string(),
  number: z.int(),
  entryId: z.string(),
  continues: z.string().nullable().describe('SU-013: the conversation the message was sent to, which was closed or full.'),
});
const idempotencyHeaders = z.looseObject({ 'idempotency-key': z.string().optional().describe('1 to 256 characters. The same request with the same key, within 24 hours, is answered as the first and does nothing more; another request is refused with `idempotency_key_reused`. Once what it sent was taken back or deleted, it answers `already_taken_back` and sends nothing.') });

const asHeader = { 'inlet-as': z.string().optional().describe('SU-085. The user ID of the member the request is made for. Under the session of another member it is refused with `signed_in_as_another`, and nothing is read or done. It gives no right, and is not looked at with an API key.') };

const tagNames = z.array(z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.tagNameMax)).max(20).optional();
/** Matrix 7.3: what a selection takes too (SU-088). */
const bulkChange = {
  state: z.enum(['open', 'waiting', 'solved']).optional().describe('SU-012. Solving ends the wait and the snooze.'),
  assigneeId: z.string().max(64).nullable().optional().describe('SU-014: the user ID of a Creator or Admin of the database; null for nobody. A new conversation becomes `open`.'),
  tags: z.strictObject({ add: tagNames, remove: tagNames }).optional().describe('SU-087: by name, whatever its case. One that does not exist is created. A name in both is added.'),
  snooze: z
    .union([z.strictObject({ until: z.iso.datetime({ offset: true }) }), z.strictObject({ untilReply: z.literal(true) }), z.strictObject({ crashGroupId: z.string().min(1).max(64) })])
    .nullable()
    .optional()
    .describe('SU-015: until a time to come, until the person writes, or until a crash group is resolved, ignored or deleted: one that is open, that the conversation is linked to and that you can read. A message of the person ends any of them, and so does null. Refused for a solved conversation.'),
};
const something = (patch: object) => Object.values(patch).some((value) => value !== undefined);
const patchBodySchema = z
  .strictObject({
    ...bulkChange,
    priority: z.enum(['normal', 'urgent']).optional(),
    subject: z.string().overwrite(oneLine).min(1).max(SUPPORT_LIMITS.subjectMax).optional().describe('The person sees it, so an API key changes it only with key replies on (`key_replies_disabled`).'),
  })
  .refine(something, 'Send at least one change.');
const bulkBodySchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(BULK_MAX),
  change: z.strictObject({ ...bulkChange, spam: z.literal(true).optional().describe('SU-063: to Filtered.') }).refine(something, 'Send at least one change.'),
});

/**
 * SU-085: a page that was opened by one member may still be there when another has signed in, in another tab of the
 * browser. It says whose it is, in the request itself, so that nothing is read, saved or sent under the other's name.
 * For every route of the plugin that calls it, before its first.
 */
export function readInletAs(ctx: AppContext, app: Parameters<FastifyPluginAsyncZod>[0]): void {
  app.addHook('onRequest', async (request) => {
    const as = request.headers['inlet-as'];
    if (as === undefined) return;
    const principal = await requireManagementPrincipal(ctx, request);
    if (principal.kind === 'user' && principal.userId !== as) throw apiError('signed_in_as_another', 'Somebody else is signed in now in this browser. Sign in again to go on.');
  });
  // Said of every route there, since the hook above is of every one.
  app.addHook('onRoute', ({ schema }) => {
    if (!schema) return;
    schema.headers = ((schema.headers as z.ZodObject | undefined) ?? z.looseObject({})).extend(asHeader);
    if (schema.response) schema.response = { ...errorsFor(409), ...schema.response };
  });
}

export function supportConversationRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['Support conversations'];
    readInletAs(ctx, app);
    const presentBlock = (row: SupportBlockRow) => ({
      id: row.id,
      kind: row.kind,
      value: row.value,
      note: row.note,
      createdByUserId: row.actorUserId,
      createdByCredentialId: row.actorCredentialId,
      createdAt: row.createdAt,
    });
    const presentFiltered = ({ id, state, filteredReason, filteredAt }: SupportConversationRow) => ({ id, state, filteredReason, filteredAt });

    /** A member's own ID, for what a key has none of. */
    const readerOf = (principal: Principal) => (principal.kind === 'user' ? principal.userId : null);
    /** Matrix 7.3: a member's own marker and presence. */
    const memberAt = async (request: FastifyRequest, { databaseId, conversationId }: z.output<typeof conversationParams>) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database, role } = await requireSupportDatabase(ctx.db, principal, databaseId, 'viewer');
      if (principal.kind !== 'user') throw apiError('insufficient_scope', 'A read marker and presence belong to a signed-in member. An API key has neither.');
      return { userId: principal.userId, role, id: await findConversation(ctx.db, database.id, conversationId) };
    };

    /** Matrix 7.3: a member does not speak in a person's name. */
    const backendKey = (principal: Principal) => {
      if (principal.kind !== 'credential') throw apiError('insufficient_scope', 'Only a secret server key adds what a person said elsewhere.');
      return principal.credential.id;
    };

    app.get(
      '/support-databases/:databaseId/conversations',
      {
        schema: {
          tags,
          summary: 'List the conversations of a view',
          description: 'SU-110. Viewer or above. `counts` are of the whole views, whatever narrows this one: exact up to 1,000, and at most a minute old above. An API key has neither `mine` nor `mentions`.',
          params: databaseIdParam,
          querystring: listQuery,
          response: { 200: z.object({ conversations: z.array(conversationRowSchema), counts: countsSchema, nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { cursor, limit, ...filter } = request.query;
        return listConversations(ctx, access, readerOf(principal), filter, { cursor, limit });
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/search',
      {
        schema: {
          tags,
          summary: 'Search the conversations',
          description:
            'SU-111. Viewer or above. Whole words of messages, replies, notes and subjects, without stemming: `"exact words"`, `or`, and `-word` beside another. Also a whole address or user ID, the beginning of a name, and a number. The latest first. What is in Filtered is found with `in` alone. A `POST`, since a search may hold an address.',
          params: databaseIdParam,
          body: z.strictObject({ query: z.string().overwrite((value) => sanitizeText(value).trim()).min(1).max(500), in: z.enum(['inbox', 'filtered']).default('inbox').describe('SU-063: `filtered` looks there and nowhere else, for a person filtered by mistake.'), cursor: pageCursor, limit: pageLimit }),
          response: { 200: z.object({ conversations: z.array(conversationRowSchema), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { query, in: place, cursor, limit } = request.body;
        return searchConversations(ctx, access, readerOf(principal), query, { cursor, limit }, place);
      },
    );

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId',
      {
        schema: {
          tags,
          summary: 'Read a conversation',
          description: 'SU-100, SU-016. Viewer or above. By its ID or its number. One that was merged leads to the conversation it is in now, and `mergedFrom` says which was asked for. Reading marks nothing as read.',
          params: conversationParams,
          querystring: z.object({ before: z.coerce.number().int().min(0).optional().describe('The `before` of the last answer.'), limit: z.coerce.number().int().min(1).max(ENTRIES_MAX).default(ENTRIES_MAX).describe('How many entries.') }),
          response: { 200: conversationViewSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readConversation(ctx, access, readerOf(principal), request.params.conversationId, request.query);
      },
    );

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/entries/:entryId/html',
      {
        schema: {
          tags,
          summary: 'Read the HTML of a message that came by email',
          description:
            'SU-059, SU-067. Viewer or above. As a stranger wrote it: show it only in a sandboxed frame without scripts, under a policy that loads nothing remote. The images that it carries are written into it, and a reply address in it is replaced. `not_found` when it has none (`email.hasHtml`).',
          params: entryParams,
          response: { 200: z.object({ html: z.string() }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { databaseId, conversationId, entryId } = request.params;
        await requireSupportDatabase(ctx.db, principal, databaseId, 'viewer');
        const html = await entryHtml(ctx, databaseId, conversationId, entryId);
        return reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').send({ html });
      },
    );

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/entries/:entryId/original',
      {
        schema: {
          tags,
          summary: 'Download the original of a message that came by email',
          description:
            'SU-054, SU-140. Admin. The whole message as it was sent, with the files that were left out of the conversation, programs included, for a fault to be understood. Kept for 30 days, and `not_found` after them, or when a virus was found in it. Reply addresses are replaced (SU-067), so a signature in it may not verify any more. It is scanned again where a scanner is configured.',
          params: entryParams,
          response: { 200: { description: 'The message, in the format of RFC 5322.', content: { 'application/octet-stream': { schema: z.unknown() } } }, ...errorsFor(400, 401, 403, 404, 413, 500) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { databaseId, conversationId, entryId } = request.params;
        await requireSupportDatabase(ctx.db, principal, databaseId, 'admin');
        const original = await entryOriginal(ctx, databaseId, conversationId, entryId);
        return asDownload(reply, UNKNOWN_TYPE, `filename="${entryId}.eml"`).send(original);
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/read',
      {
        schema: {
          tags,
          summary: 'Mark a conversation as read by oneself',
          description: 'SU-112, SU-085. Viewer or above, signed in. Up to the `position` of an entry, never back, with the mentions up to there. No other member is told.',
          params: conversationParams,
          body: z.strictObject({ position: z.int().min(0) }),
          response: { 204: z.undefined().describe('Noted.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const { userId } = await memberAt(request, request.params);
        await markReadByMember(ctx, request.params.databaseId, userId, request.params.conversationId, request.body.position);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/presence',
      {
        schema: {
          tags,
          summary: 'Say that one is looking at a conversation',
          description: 'SU-084. Viewer or above, signed in. Forgotten after 12 seconds: say it every 4. `writing` counts for those who may reply. Members see it, and the person never does.',
          params: conversationParams,
          body: z.strictObject({ writing: z.boolean().default(false) }),
          response: { 204: z.undefined().describe('Noted.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const { userId, role, id } = await memberAt(request, request.params);
        present(id, userId, request.body.writing && roleAtLeast(role, 'creator'), ctx.now());
        return reply.code(204).send();
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId/presence',
      {
        schema: {
          tags,
          summary: 'Say that one has left a conversation',
          description: 'SU-084. Viewer or above, signed in.',
          params: conversationParams,
          response: { 204: z.undefined().describe('Noted.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const { userId, id } = await memberAt(request, request.params);
        absent(id, userId);
        return reply.code(204).send();
      },
    );

    app.get(
      '/support-databases/:databaseId/attachments/:attachmentId',
      {
        schema: {
          tags,
          summary: 'Download an image or a file of a conversation',
          description: 'SU-038, SU-060. Viewer or above. Of any entry. Always a download: a file that is not an image is `application/octet-stream`, whatever its name says. One that was not sent yet is `attachment_not_found`.',
          params: databaseIdParam.extend({ attachmentId: z.string().min(1) }),
          // The file is a stream, which no schema serializes.
          response: { 200: { description: 'The file.', content: { 'image/webp': { schema: z.unknown() }, 'application/octet-stream': { schema: z.unknown() } } }, ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const attachment = await attachmentFor(ctx, { principal: await requireManagementPrincipal(ctx, request) }, request.params.attachmentId);
        if (attachment.supportDatabaseId !== request.params.databaseId) throw attachmentNotFound();
        return sendAttachment(ctx, reply, attachment);
      },
    );

    app.get(
      '/support-databases/:databaseId/blocks',
      {
        schema: {
          tags,
          summary: 'List the people who are blocked',
          description: 'SU-064. Viewer or above. The latest first.',
          params: databaseIdParam,
          response: { 200: z.array(blockSchema), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return (await listBlocks(ctx.db, database.id)).map(presentBlock);
      },
    );

    app.post(
      '/support-databases/:databaseId/blocks',
      {
        schema: {
          tags,
          summary: 'Block a person',
          description:
            'SU-064. Creator or Admin. A device participant or a verified user ID, who is refused with `support_blocked` when they write and still reads what they have. A device whose person signs in, or has signed in since, is blocked as that user ID. An address or a domain is of mail: what comes from it goes in Filtered, or is folded in a conversation that exists. The domain of a public mailbox provider is refused with `block_invalid`. Blocking somebody again returns the block there is.',
          params: databaseIdParam,
          body: blockBodySchema,
          response: { 201: blockSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(presentBlock(await blockSender(ctx, database.id, principal, request.body)));
      },
    );

    app.delete(
      '/support-databases/:databaseId/blocks/:blockId',
      {
        schema: {
          tags,
          summary: 'Lift a block',
          description: 'SU-064. Creator or Admin.',
          params: blockParams,
          response: { 204: z.undefined().describe('Lifted.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await unblock(ctx, database.id, principal, request.params.blockId);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations',
      {
        schema: {
          tags,
          summary: 'Open a conversation',
          description:
            'With `from: team` (SU-073): Creator or Admin. A reply to one person who has not written, which leaves ten seconds later as any other; until then nobody is told of the conversation, and taking the reply back deletes it. An API key is refused with `key_replies_disabled` until an Admin lets keys reply. With `from: person` (SU-074): a secret key only, for your backend to bring in a message from elsewhere. The user ID is taken as verified and the address as vouched, and the team sees which key added it. Neither meets the limits of a person; `support_limit_reached` past those of the database, and `support_blocked` for somebody who is blocked, with `from: team` too. With `from: submission` (SU-070): Creator or Admin, or a key, who can read the submission, `submission_not_found` otherwise. It holds the text and choice answers, each under its question, and copies of the images; the user ID and the address are taken as claimed, and nothing is sent. `submission_has_conversation` when it has one here already, with its ID as the `code` of the detail.',
          params: databaseIdParam,
          headers: idempotencyHeaders,
          body: openBodySchema,
          response: { 201: openedSchema, ...errorsFor(400, 401, 403, 404, 409, 503) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { body } = request;
        const key = idempotencyKey(request.headers);
        if (body.from === 'team') return reply.code(201).send(await withoutTheId(request, () => startConversation(ctx, access, principal, body, key), OPENING));
        if (body.from === 'submission') return reply.code(201).send(await withoutTheId(request, () => openFromSubmission(ctx, access, principal, body, key), OPENING));
        return reply.code(201).send(await withoutTheId(request, () => openOnBehalf(ctx, access, backendKey(principal), body, key), OPENING));
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/messages',
      {
        schema: {
          tags,
          summary: 'Add a message on the person’s behalf',
          description:
            'SU-074. A secret key only. To the person it is a message of theirs like another; the team sees which key added it, and it gives a key no right to reply. It opens the conversation again as their own would, and opens another, which `continues` names, where this one is full or was solved for more than 30 days. `support_blocked` when the person is blocked.',
          params: conversationParams,
          headers: idempotencyHeaders,
          body: z.strictObject({ text }),
          response: { 201: openedSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await addOnBehalf(ctx, access, backendKey(principal), request.params.conversationId, request.body.text, idempotencyKey(request.headers)));
      },
    );

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/reach',
      {
        schema: {
          tags,
          summary: 'Read whom a reply would reach',
          description:
            'SU-065, SU-068. Viewer or above. Each who takes part, the person first. `app`: their application shows it. `email`: null where no address is known or no email database is linked. A reply is refused with `recipient_unreachable`, `recipient_suppressed`, `connection_not_ready` or `domain_not_verified` when it would reach nobody.',
          params: conversationParams,
          response: {
            200: z.object({
              position: z.int().describe('The last entry that this takes into account: it is newer than any change of who takes part up to there.'),
              problem: z.object({ code: z.enum(['connection_not_ready', 'domain_not_verified']), message: z.string() }).nullable().describe('SU-050: what keeps emails from leaving now. They wait, for 24 hours.'),
              held: z.boolean().describe('Section 11: this support database or its email database was restored from a backup, and is not released. Emails wait until both are.'),
              participants: z.array(
                z.object({
                  participantId: z.string(),
                  app: z.boolean(),
                  email: z
                    .object({
                      address: z.string(),
                      certainty: z.enum(supportEmailCertaintyEnum.enumValues),
                      suppressed: z.string().nullable().describe('Why nothing is sent to it, such as `hard_bounce`, `complaint` or `manual`.'),
                      when: z.enum(['now', 'if_unread']).describe('`if_unread`: after the delay of the support database, unless they have read it in the application.'),
                    })
                    .nullable(),
                }),
              ),
            }),
            ...errorsFor(401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const id = await findConversation(ctx.db, database.id, request.params.conversationId);
        // Before the rest is read: what changes meanwhile is then said to be missing, and not to be there.
        const [at] = await ctx.db.select({ position: supportConversations.lastPosition }).from(supportConversations).where(eq(supportConversations.id, id));
        const { channel, participants } = await reach(ctx.db, { id, supportDatabaseId: database.id });
        return { position: at?.position ?? 0, problem: channel?.problem ?? null, held: channel !== null && (isHeld(ctx, database) || isHeld(ctx, channel.emailDatabase)), participants };
      },
    );

    app.get(
      '/support-databases/:databaseId/conversations/:conversationId/proposal',
      {
        schema: {
          tags,
          summary: 'Read the proposed reply',
          description: 'SU-152. Viewer or above. `not_found` when there is none.',
          params: conversationParams,
          response: { 200: proposalSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readProposal(ctx.db, await findConversation(ctx.db, database.id, request.params.conversationId));
      },
    );

    app.put(
      '/support-databases/:databaseId/conversations/:conversationId/proposal',
      {
        schema: {
          tags,
          summary: 'Propose a reply',
          description: 'SU-152. Creator or Admin, and what an API key does in place of replying. It is sent to nobody until a member sends it. One to a conversation: it replaces the one before.',
          params: conversationParams,
          body: proposalBodySchema,
          response: { 200: proposalSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return propose(ctx, access, principal, request.params.conversationId, request.body);
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId/proposal',
      {
        schema: {
          tags,
          summary: 'Discard the proposed reply',
          description: 'SU-152. Creator or Admin.',
          params: conversationParams,
          response: { 204: z.undefined().describe('Discarded.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await discardProposal(ctx, access, request.params.conversationId);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/proposal/send',
      {
        schema: {
          tags,
          summary: 'Send the proposed reply',
          description:
            'SU-152. Creator or Admin, signed in: an API key is refused with `insufficient_scope`, whatever key replies say. As it is, or edited, under the member’s own name, by every rule of a reply; the timeline says which key prepared it. Taken back, its text is the member’s draft, and it is no proposal again.',
          params: conversationParams,
          headers: idempotencyHeaders,
          body: sendProposalBodySchema,
          response: { 201: entryViewSchema, ...errorsFor(400, 401, 403, 404), 409: z.union([errorResponseSchema, conversationChangedSchema]) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        if (principal.kind !== 'user') throw apiError('insufficient_scope', 'A signed-in member sends what a key proposed. An API key cannot.');
        return reply.code(201).send(await sendProposal(ctx, access, principal.userId, request.params.conversationId, request.body, idempotencyKey(request.headers)));
      },
    );

    app.patch(
      '/support-databases/:databaseId/conversations/:conversationId',
      {
        schema: {
          tags,
          summary: 'Change a conversation',
          description: 'SU-010 to SU-016. Creator or Admin. State, assignee, priority, subject, tags and snooze, each with its activity when it changes. All of them, or none.',
          params: conversationParams,
          body: patchBodySchema,
          response: { 204: z.undefined().describe('It is as asked.'), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await changeConversation(ctx, access, principal, request.params.conversationId, request.body);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/bulk',
      {
        schema: {
          tags,
          summary: 'Change up to 200 conversations',
          description: 'SU-088. Creator or Admin. Each is changed by itself: those that could not be are in `refused`, and the others are changed all the same. There is no bulk reply.',
          params: databaseIdParam,
          body: bulkBodySchema,
          response: {
            200: z.object({ changed: z.int().describe('How many are as asked, those that were already included.'), refused: z.array(z.object({ id: z.string(), code: z.string().describe('The error code that changing this one alone would answer.') })) }),
            ...errorsFor(400, 401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return changeMany(ctx, access, principal, request.body.ids, request.body.change);
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/merge',
      {
        schema: {
          tags,
          summary: 'Merge a conversation into another',
          description:
            'SU-017. Creator or Admin, signed in. It cannot be undone. Both must be of the same person, by the same verified user ID, the same device, or an address that is verified on both, else `merge_refused`. Where the person reads one of the two in the application and not the other, as one that began by email, they will read both: `confirmation_mismatch` until `personMayReadAll` is true. The entries of the first take their place by time in `into`, which keeps its assignee and subject, and the ID of the first leads to it from then on.',
          params: conversationParams,
          body: z.object({ into: z.string().min(1).max(64).describe('The conversation that stays.'), personMayReadAll }),
          response: { 204: z.undefined().describe('Merged.'), ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await mergeConversation(ctx, access, principal, request.params.conversationId, request.body.into, request.body.personMayReadAll);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/participants',
      {
        schema: {
          tags,
          summary: 'Add somebody to a conversation',
          description:
            'SU-058. Creator or Admin, signed in: an API key is refused with `insufficient_scope`. By address, ten at most (`support_limit_reached`). `support_blocked` for one that is blocked. They receive the replies sent from then on, each as an email of their own, and nothing earlier; what they answer is shown to the team alone. Somebody who is there already is answered as they are. `recipient_unreachable` where no email database is linked.',
          params: conversationParams,
          body: z.strictObject({ email: address }),
          response: { 201: participantSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await withoutTheId(request, () => addParticipant(ctx, access, principal, request.params.conversationId, request.body.email), TAKING_PART));
      },
    );

    app.patch(
      '/support-databases/:databaseId/conversations/:conversationId/participants/:participantId',
      {
        schema: {
          tags,
          summary: 'Change the address of the person',
          description:
            'SU-065. Creator or Admin, signed in. Of the person whose conversation it is. Replies go to it from then on, before any other address of theirs, and so do those that wait. It is `claimed`: their writing from it proves it, but nothing does where a device or a verified user ID reads the conversation in the application. `support_blocked` for one that is blocked. For somebody who was added, remove them and add the other address.',
          params: participantParams,
          body: z.strictObject({ email: address }),
          response: { 204: z.undefined().describe('Replies go there.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await withoutTheId(request, () => changeAddress(ctx, access, principal, request.params.conversationId, request.params.participantId, request.body.email), TAKING_PART);
        return reply.code(204).send();
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId/participants/:participantId',
      {
        schema: {
          tags,
          summary: 'Remove somebody who was added',
          description: 'SU-058. Creator or Admin, signed in. They receive nothing more, the replies that wait included. What they still send to their reply address is added to the conversation, marked as from somebody who is not part of it.',
          params: participantParams,
          response: { 204: z.undefined().describe('Removed.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await withoutTheId(request, () => removeParticipant(ctx, access, principal, request.params.conversationId, request.params.participantId), TAKING_PART);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/attach',
      {
        schema: {
          tags,
          summary: 'Attach a conversation to a user ID',
          description:
            'SU-032. Creator or Admin, signed in. For a conversation that began by email or on a device: whoever has a user token of that ID reads all of it in the application from then on, and answers there, so `confirmation_mismatch` until `personMayReadAll` is true, with what they will see. A subject that they are not shown to have written is replaced. A device that had it reads it no more, and a block on it holds for the user ID too. The user ID must be one that a user token or a secret key has given to the support of this project, and a conversation of another verified user ID is refused.',
          params: conversationParams,
          body: z.strictObject({ userId: contactUserIdSchema, personMayReadAll }),
          response: { 204: z.undefined().describe('It is theirs.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await withoutTheId(request, () => attachToUser(ctx, access, principal, request.params.conversationId, request.body), TAKING_PART);
        return reply.code(204).send();
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId',
      {
        schema: {
          tags,
          summary: 'Permanently delete a conversation',
          description: 'SU-018. Admin, with `confirm` set to its number (`400 confirmation_mismatch` otherwise). Its entries and files go with it, and the person can no longer read it.',
          params: conversationParams,
          body: z.object({ confirm: z.string().max(20).describe('The number of the conversation.') }),
          response: { 204: z.undefined().describe('Deleted.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'admin');
        await deleteConversation(ctx, access, principal, request.params.conversationId, request.body.confirm);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/spam',
      {
        schema: {
          tags,
          summary: 'Mark a conversation as spam',
          description: 'SU-063, SU-064. Creator or Admin. It leaves the inbox for Filtered, and is deleted 30 days later unless it is brought back. The person is not told.',
          params: conversationParams,
          response: { 200: filteredSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return presentFiltered(await markSpam(ctx, database.id, principal, request.params.conversationId));
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/restore',
      {
        schema: {
          tags,
          summary: 'Bring a conversation back from Filtered',
          description: 'SU-012, SU-063. Creator or Admin. It is `new` again. One that is not filtered stays as it is.',
          params: conversationParams,
          response: { 200: filteredSchema, ...errorsFor(401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return presentFiltered(await restoreConversation(ctx, database.id, principal, request.params.conversationId));
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/replies',
      {
        schema: {
          tags,
          summary: 'Reply to the person',
          description:
            'SU-082. Creator or Admin. It leaves ten seconds later, and its author can take it back until then. Refused with `conversation_changed`, and the entries since, when anything was written after `lastSeen`, or whom a reply reaches was changed (no other activity counts), by the sender too, so that a reply sent twice leaves once; with `recipient_unreachable` when nobody would receive it; and in a filtered conversation until it is brought back. An API key is refused with `key_replies_disabled` until an Admin lets keys reply, and then with `key_reply_limit` past one reply after each message the person wrote themselves, or a hundred an hour in all (SU-151).',
          params: conversationParams,
          headers: idempotencyHeaders,
          body: replyBodySchema,
          response: { 201: entryViewSchema, ...errorsFor(400, 401, 403, 404), 409: z.union([errorResponseSchema, conversationChangedSchema]) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await sendReply(ctx, access, principal, request.params.conversationId, request.body, { idempotencyKey: idempotencyKey(request.headers) }));
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/replies/:entryId/undo',
      {
        schema: {
          tags,
          summary: 'Take a reply back',
          description: 'SU-082. Its author, until it leaves; `reply_already_sent` afterwards. The conversation is as it was, but for what changed since. The text is their draft again, and the images can be sent again within the hour. One that opened a conversation in which nothing else was written takes the conversation with it.',
          params: replyParams,
          response: { 200: z.object({ markdown: z.string(), attachments: z.array(attachmentSchema) }), ...errorsFor(401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return undoReply(ctx, access, principal, request.params.conversationId, request.params.entryId);
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/replies/:entryId/resend',
      {
        schema: {
          tags,
          summary: 'Send a reply again by email',
          description:
            'SU-069. Creator or Admin, signed in: an API key is refused with `insufficient_scope`, whatever key replies say. To those whose email is `bounced`, `failed` or `unknown`, at the address they have now. For an unknown one, which may arrive twice, `mayReceiveTwice` is required. Refused with `sending_state_conflict` when nobody needs it, as when it was sent again already or was read in the application, and as a reply is when it would reach nobody.',
          params: replyParams,
          body: z.object({
            participantIds: z.array(z.string().min(1)).min(1).max(20).optional().describe('Of those, only these. All of them by default.'),
            mayReceiveTwice: z.boolean().default(false).describe('The person who asks knows that an `unknown` one may have arrived.'),
          }),
          response: { 200: entryViewSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return sendAgain(ctx, database, principal, request.params.conversationId, request.params.entryId, request.body);
      },
    );

    app.post(
      '/support-databases/:databaseId/conversations/:conversationId/notes',
      {
        schema: {
          tags,
          summary: 'Write a note for the team',
          description: 'SU-085. Creator or Admin. The person never sees it, and it changes no state.',
          params: conversationParams,
          body: noteBodySchema,
          response: { 201: entryViewSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await writeNote(ctx, access, principal, request.params.conversationId, request.body));
      },
    );

    /** Matrix 7.3: a draft is a member's own, and a key has none. */
    const draftOf = async (request: FastifyRequest, { databaseId, conversationId }: z.output<typeof conversationParams>) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireSupportDatabase(ctx.db, principal, databaseId, 'creator');
      if (principal.kind !== 'user') throw apiError('insufficient_scope', 'A draft belongs to a signed-in member. An API key has none.');
      return [principal.userId, await findConversation(ctx.db, database.id, conversationId)] as const;
    };

    app.put(
      '/support-databases/:databaseId/conversations/:conversationId/draft',
      {
        schema: {
          tags,
          summary: 'Keep one’s unsent text',
          description: 'SU-085. Creator or Admin, signed in. One for each member and conversation, seen by nobody else. Sending it removes it.',
          params: conversationParams,
          body: draftBodySchema,
          response: { 204: z.undefined().describe('Kept.'), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        await saveDraft(ctx, request.params.databaseId, ...(await draftOf(request, request.params)), request.body);
        return reply.code(204).send();
      },
    );

    app.delete(
      '/support-databases/:databaseId/conversations/:conversationId/draft',
      {
        schema: {
          tags,
          summary: 'Discard one’s unsent text',
          description: 'SU-085. Creator or Admin, signed in.',
          params: conversationParams,
          response: { 204: z.undefined().describe('Discarded.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        await saveDraft(ctx, request.params.databaseId, ...(await draftOf(request, request.params)), null);
        return reply.code(204).send();
      },
    );

    app.post(
      '/support-databases/:databaseId/uploads',
      {
        schema: {
          tags,
          summary: 'Upload a file for a reply or a note',
          description: 'SU-081. Creator or Admin. Multipart, with the file in a part named `file`, at most 10 MB. A PNG, JPEG or WebP is encoded again without its metadata, and any other file is kept as it is, by the type its bytes have; a program is refused. Name it in `attachmentIds` within the hour.',
          params: databaseIdParam,
          consumes: ['multipart/form-data'],
          response: { 201: attachmentSchema, ...errorsFor(400, 401, 403, 404, 413, 415, 500) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { file, filename, mediaType } = await readUpload(request);
        if (!file) throw apiError('validation_failed', 'Send the file in a part named file.', [{ path: 'file', code: 'required', message: 'file is required.' }]);
        return reply.code(201).send(await uploadForTeam(ctx, access, teamOwner(principal), file, filename, mediaType));
      },
    );

    app.get(
      '/support-databases/:databaseId/export',
      {
        schema: {
          tags,
          summary: 'Export conversations',
          description:
            'SU-141. Viewer or above. A file, streamed: JSON with the entries of each conversation, notes included, or CSV with one row each. The filters are those of the list. Images are named and not contained. In CSV, a cell that a spreadsheet would run as a formula begins with an apostrophe. A conversation written to meanwhile is as it was when it was read. In JSON, one that is merged meanwhile is written as the one it is in now, which may then be in the file twice: the later is whole. The activity log says that it was exported.',
          params: databaseIdParam,
          querystring: exportQuery,
          produces: ['text/csv', 'application/json'],
          response: errorsFor(400, 401, 403, 404),
        },
      },
      async (request, typedReply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { format, ...filter } = request.query;
        const { id: databaseId } = access.database;
        const text = exportConversations(ctx, access, { filter, format });
        // What fails before the first part is an answer.
        const first = await text.next();
        await inDatabase(ctx, databaseId, (tx) => recordSupportActivity(tx, { databaseId, kind: 'conversations_exported', principal, details: { format } }));
        const whole = async function* () {
          if (!first.done) yield first.value;
          yield* text;
        };
        // The 200 answer is a stream, which the error-only response schema does not describe.
        return (typedReply as unknown as FastifyReply)
          .type(format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8')
          .header('cache-control', 'no-store')
          .header('content-disposition', `attachment; filename="inlet-${databaseId}-conversations-${new Date().toISOString().slice(0, 10)}.${format}"`)
          .send(Readable.from(whole()));
      },
    );

    app.post(
      '/support-databases/:databaseId/export',
      {
        schema: {
          tags,
          summary: 'Read the export page by page',
          description:
            'SU-141. Viewer or above. The conversations of the JSON export with their entries, a page at a time, for MCP and for programs that follow `nextCursor`. A `POST` that changes nothing. One that is merged between two pages is given again as the conversation it is in now: keep the later. The activity log says once that it was exported.',
          params: databaseIdParam,
          body: exportPageBody,
          response: { 200: z.object({ nextCursor: z.string().nullable(), conversations: z.array(z.unknown()).describe('As in the JSON file.') }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { cursor, limit, ...filter } = request.body;
        const page = await exportConversationsPage(ctx, access, filter, { cursor, limit });
        if (cursor === undefined) await inDatabase(ctx, access.database.id, (tx) => recordSupportActivity(tx, { databaseId: access.database.id, kind: 'conversations_exported', principal, details: { format: 'json' } }));
        return reply.header('cache-control', 'no-store').send(page);
      },
    );

    app.post(
      '/support-databases/:databaseId/export/person',
      {
        schema: {
          tags,
          summary: 'Export the conversations of one person',
          description:
            'SU-141. Viewer or above. One JSON document, to answer a person who asks what you hold about them: their messages, the replies they were sent, and what is known of them. `claimed` holds apart the conversations that only claim the user ID or the address, and `notes` those of the team. A `POST` that changes nothing, since an address must not be in a path. The activity log says that somebody was exported, and not who.',
          params: databaseIdParam,
          body: personBodySchema,
          response: { 200: personExportSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const access = await requireSupportDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const person = await withoutTheId(request, () => exportPerson(ctx, access, request.body), 'the export of a person failed');
        await inDatabase(ctx, access.database.id, (tx) => recordSupportActivity(tx, { databaseId: access.database.id, kind: 'person_exported', principal }));
        return reply.header('cache-control', 'no-store').send(person);
      },
    );
  };
}
