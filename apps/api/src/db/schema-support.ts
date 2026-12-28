import { getTableColumns, sql, type SQL } from 'drizzle-orm';
import { bigint, boolean, check, customType, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Sender } from '@inlet/shared/email';
import type { SupportState, TagColor } from '@inlet/shared/support-core';
import { feedbackDatabases, projects, users } from './schema.js';
import { emailDatabases, emailReceivingDomains, emailSenders } from './schema-email.js';
import { deliveryStatusEnum, roleEnum } from './schema-enums.js';

// ---------------------------------------------------------------------------
// Customer Support (Customer Support PRD section 9.3). Release 13. A deleted database takes its rows
// with it by cascade, and an actor is a user ID or a credential ID without a foreign key, as in
// schema-email.ts.
// ---------------------------------------------------------------------------

const SUPPORT_STATES = ['new', 'open', 'waiting', 'solved'] as const satisfies readonly SupportState[];
export const supportStateEnum = pgEnum('inlet_support_state', SUPPORT_STATES);
export const supportPriorityEnum = pgEnum('inlet_support_priority', ['normal', 'urgent']);
export const supportSourceEnum = pgEnum('inlet_support_source', ['app', 'team', 'backend', 'email', 'submission']);
/** `verified`: they wrote from it, and their provider's verdict says so (SU-055). */
export const supportEmailCertaintyEnum = pgEnum('inlet_support_email_certainty', ['claimed', 'vouched', 'verified']);
export const supportEntryKindEnum = pgEnum('inlet_support_entry_kind', ['message', 'reply', 'note', 'activity']);
export const supportChannelEnum = pgEnum('inlet_support_channel', ['app', 'email']);
/** SU-068. `canceled`: it did not have to leave, as when it was read in the application, or was taken back. None is final: news may come after it. */
export const supportDeliveryStateEnum = pgEnum('inlet_support_delivery_state', ['waiting', 'sent', 'delivered', 'bounced', 'failed', 'unknown', 'canceled']);

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
/** The database a row belongs to and goes with, by cascade. */
const databaseId = () =>
  text('support_database_id')
    .notNull()
    .references((): AnyPgColumn => supportDatabases.id, { onDelete: 'cascade' });

/** SU-001, SU-003. */
export const supportDatabases = pgTable(
  'support_databases',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** What people see. */
    publicName: text('public_name').notNull(),
    /** Canonical BCP 47. */
    defaultLanguage: text('default_language').notNull(),
    /** SU-034. */
    userTokensRequired: boolean('user_tokens_required').notNull().default(false),
    /** SU-019. Null: off. */
    autoSolveDays: integer('auto_solve_days'),
    /** SU-151, with the name people see on a reply a key sent. */
    keyReplies: boolean('key_replies').notNull().default(false),
    keyReplyName: text('key_reply_name'),
    /** SU-140. Null: without limit. Stored as set; a read applies the operator's current bounds (FD-032). */
    retentionMonths: integer('retention_months').default(24),
    /** SU-124: how long somebody may wait before their conversation is Late. Null: off. */
    replyTargetHours: integer('reply_target_hours'),
    /** SU-125: whether people are asked if they were helped. */
    ratings: boolean('ratings').notNull().default(false),
    /** The number the next conversation takes. */
    nextNumber: integer('next_number').notNull().default(1),
    /** SU-041: how many held conversations were deleted because there were too many. */
    heldDeleted: integer('held_deleted').notNull().default(0),
    /** Section 9.3: never returned, exported or logged. */
    secret: text('secret').notNull(),
    // --- The email channel, written by services/support/channel.ts ---
    /** SU-050. Null: not linked. The three go one without the other only when what they name is deleted. */
    emailDatabaseId: text('email_database_id').references((): AnyPgColumn => emailDatabases.id, { onDelete: 'set null' }),
    emailSenderId: text('email_sender_id').references((): AnyPgColumn => emailSenders.id, { onDelete: 'set null' }),
    /** Of the reply addresses. */
    receivingDomainId: text('receiving_domain_id').references((): AnyPgColumn => emailReceivingDomains.id, { onDelete: 'set null' }),
    /** SU-065: how long a reply waits to be read in the application before its email leaves. */
    emailDelayMinutes: integer('email_delay_minutes').notNull().default(10),
    /** SU-061. The texts, by canonical BCP 47 language, stay when it is off. */
    acknowledges: boolean('acknowledges').notNull().default(false),
    acknowledgements: jsonb('acknowledgements').$type<Record<string, string>>().notNull().default({}),
    /** SU-083: in place of the members' own. */
    commonSignature: text('common_signature'),
    /** SU-130: what keeps the channel from working, as it was announced, and since when. Null: nothing. */
    channelProblem: text('channel_problem'),
    channelProblemSince: timestamp('channel_problem_since', { withTimezone: true }),
    /** Section 11, a restore: as the columns of these names of `email_databases`, for the replies of this one. Written by services/support/hold.ts. */
    releasedHoldLabel: text('released_hold_label'),
    holdLabel: text('hold_label'),
    holdSince: timestamp('hold_since', { withTimezone: true }),
    holdLastActivityAt: timestamp('hold_last_activity_at', { withTimezone: true }),
    holdLabelsIn: bigint('hold_labels_in', { mode: 'number' }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt,
    updatedAt,
  },
  (table) => [
    index('support_databases_project_idx').on(table.projectId),
    index('support_databases_email_idx').on(table.emailDatabaseId),
    index('support_databases_sender_idx').on(table.emailSenderId),
    index('support_databases_receiving_idx').on(table.receivingDomainId),
  ],
);

/** Same shape as the other database memberships (Foundations 10.6, FD-007). */
export const supportDatabaseMemberships = pgTable(
  'support_database_memberships',
  {
    supportDatabaseId: databaseId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull(),
    createdAt,
    updatedAt,
  },
  (table) => [primaryKey({ columns: [table.supportDatabaseId, table.userId] }), index('support_database_memberships_user_idx').on(table.userId)],
);

/** SU-134, kept for the database's whole life. Both actors null means Inlet itself. */
export const supportActivity = pgTable(
  'support_activity',
  {
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    supportDatabaseId: databaseId(),
    /** `SupportActivityKind` of services/support/activity.ts: text, because every piece adds its own. */
    kind: text('kind').notNull(),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    /** The ID of what was acted on, when there is one. */
    subjectId: text('subject_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt,
  },
  (table) => [
    index('support_activity_db_idx').on(table.supportDatabaseId, table.id),
    // The latest of a kind, asked while a conversation is opened (services/support/notices.ts).
    index('support_activity_kind_idx').on(table.supportDatabaseId, table.kind, table.id),
    check('support_activity_one_actor', sql`num_nonnulls(${table.actorUserId}, ${table.actorCredentialId}) <= 1`),
  ],
);

/** SU-031: one device that proved itself with a secret, which is stored as a hash only. */
export const supportDevices = pgTable(
  'support_devices',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    secretHash: text('secret_hash').notNull().unique(),
    /** SU-033: who claimed it, once. Its secret ends then. */
    userId: text('user_id'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    createdAt,
    /** Null until its secret is used: the answer that held it may have been lost. */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (table) => [index('support_devices_db_idx').on(table.supportDatabaseId)],
);

/**
 * SU-064: who may no longer write. `value` is a device ID or a verified user ID, without a foreign key: the block holds
 * whether or not they are known here. Or an address or a domain, normalised.
 */
export const supportBlocks = pgTable(
  'support_blocks',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    /** An address and a domain are of mail. */
    kind: text('kind').$type<'device' | 'user' | 'address' | 'domain'>().notNull(),
    value: text('value').notNull(),
    note: text('note'),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    createdAt,
  },
  (table) => [uniqueIndex('support_blocks_value_idx').on(table.supportDatabaseId, table.kind, table.value)],
);

/**
 * SU-010. Written under its row lock only (services/support/timeline.ts). `merged_into` and
 * `continues` have no foreign key: the conversation they name may have been deleted since.
 */
export const supportConversations = pgTable(
  'support_conversations',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    number: integer('number').notNull(),
    subject: text('subject').notNull(),
    state: supportStateEnum('state').notNull().default('new'),
    stateSince: timestamp('state_since', { withTimezone: true }).notNull().defaultNow(),
    assigneeId: text('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    priority: supportPriorityEnum('priority').notNull().default('normal'),
    language: text('language'),
    source: supportSourceEnum('source').notNull(),
    sourceLabel: text('source_label'),
    /** SU-015: until a time, or until the person writes. */
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
    snoozedUntilReply: boolean('snoozed_until_reply').notNull().default(false),
    /** Or until this crash group is resolved: one of `support_crash_links`, and without a foreign key as there. */
    snoozedGroup: text('snoozed_group'),
    /** SU-124: the first message of the person since the last reply. Null: nobody waits for the team. */
    awaitingSince: timestamp('awaiting_since', { withTimezone: true }),
    /** The `awaiting_since` it was announced as Late for: once for each wait, also when a reply that ended it is taken back. */
    lateToldFor: timestamp('late_told_for', { withTimezone: true }),
    firstRepliedAt: timestamp('first_replied_at', { withTimezone: true }),
    lastRepliedAt: timestamp('last_replied_at', { withTimezone: true }),
    /** The last time it was solved, kept when it is reopened (SU-121). Of SU-013's 30 days only while `state` is `solved`. */
    solvedAt: timestamp('solved_at', { withTimezone: true }),
    timesReopened: integer('times_reopened').notNull().default(0),
    lastPersonAt: timestamp('last_person_at', { withTimezone: true }),
    lastEntryAt: timestamp('last_entry_at', { withTimezone: true }).notNull().defaultNow(),
    /** The highest position given, and the highest the person may see. */
    lastPosition: integer('last_position').notNull().default(0),
    lastClientPosition: integer('last_client_position').notNull().default(0),
    /** Raised when a merge gives client positions again (SU-017): a cursor of an earlier one starts over. */
    clientEpoch: integer('client_epoch').notNull().default(0),
    /** SU-063. Null: in the inbox. Text, because every piece that filters adds its own. */
    filteredReason: text('filtered_reason'),
    filteredAt: timestamp('filtered_at', { withTimezone: true }),
    mergedInto: text('merged_into'),
    /** SU-013. */
    continues: text('continues'),
    /** Section 9.2, as the client sent it. */
    firstContext: jsonb('first_context').$type<Record<string, unknown>>(),
    latestContext: jsonb('latest_context').$type<Record<string, unknown>>(),
    appVersion: text('app_version'),
    attributes: jsonb('attributes').$type<Record<string, unknown>>().notNull().default({}),
    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex('support_conversations_number_idx').on(table.supportDatabaseId, table.number),
    index('support_conversations_to_answer_idx')
      .on(table.supportDatabaseId, table.awaitingSince, table.id)
      .where(sql`${table.state} in ('new', 'open') and ${table.filteredReason} is null and ${table.snoozedUntil} is null and not ${table.snoozedUntilReply} and ${table.snoozedGroup} is null`),
    // What the inbox holds, the latest first: by state, and whole (SU-110). A merged row is `solved`, and in neither.
    index('support_conversations_state_idx').on(table.supportDatabaseId, table.state, table.lastEntryAt, table.id).where(sql`${table.filteredReason} is null and ${table.mergedInto} is null`),
    index('support_conversations_latest_idx').on(table.supportDatabaseId, table.lastEntryAt, table.id).where(sql`${table.filteredReason} is null and ${table.mergedInto} is null`),
    index('support_conversations_assignee_idx').on(table.supportDatabaseId, table.assigneeId, table.state),
    index('support_conversations_filtered_idx').on(table.supportDatabaseId, table.filteredAt, table.id).where(sql`${table.filteredReason} is not null`),
    // SU-013: whether another goes on from this one.
    index('support_conversations_continues_idx').on(table.continues).where(sql`${table.continues} is not null`),
    index('support_conversations_merged_idx').on(table.mergedInto).where(sql`${table.mergedInto} is not null`),
    index('support_conversations_snoozed_idx').on(table.supportDatabaseId, table.snoozedUntil, table.id).where(sql`${table.snoozedUntil} is not null or ${table.snoozedUntilReply} or ${table.snoozedGroup} is not null`),
    // Those that wait for a crash group, whatever the database: the worker asks for them every few seconds.
    index('support_conversations_snoozed_group_idx').on(table.snoozedGroup).where(sql`${table.snoozedGroup} is not null`),
    // What changed of late, whatever the database: `measureChanged` asks every 30 seconds.
    index('support_conversations_updated_idx').on(table.updatedAt),
    index('support_conversations_subject_idx').using('gin', sql`to_tsvector('simple', ${table.subject})`),
  ],
);

/** What a reply changes in its conversation, its dates as ISO strings since it is kept as JSON (SU-012). */
export type ReplySituation = {
  state: SupportState;
  stateSince: string;
  solvedAt: string | null;
  timesReopened: number;
  assigneeId: string | null;
  snoozedUntil: string | null;
  snoozedUntilReply: boolean;
  snoozedGroup: string | null;
  awaitingSince: string | null;
};
/** SU-082: what taking a reply back restores. `conversationId` tells whether it was merged since; `activities` are the entries the reply wrote; `assign`, whether its author takes a conversation nobody has. */
export type ReplyUndo = { conversationId: string; before: ReplySituation; after: ReplySituation; activities: string[]; assign: boolean };

const conversationId = () =>
  text('conversation_id')
    .notNull()
    .references((): AnyPgColumn => supportConversations.id, { onDelete: 'cascade' });

/** Who takes part in one conversation. What is not verified is claimed, and gives access to nothing (SU-035). */
export const supportParticipants = pgTable(
  'support_participants',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    conversationId: conversationId(),
    isRequester: boolean('is_requester').notNull(),
    /** `support_devices.id`, without a foreign key: checked by the service that writes it. */
    deviceId: text('device_id'),
    userId: text('user_id'),
    userIdVerified: boolean('user_id_verified').notNull().default(false),
    email: text('email'),
    emailCertainty: supportEmailCertaintyEnum('email_certainty'),
    name: text('name'),
    installationId: text('installation_id'),
    /** The last one. */
    sessionId: text('session_id'),
    /** The latest of them, that one included: an application that crashed is opened again in another session. */
    sessionIds: text('session_ids').array().notNull().default([]),
    /** The last client position they have read. */
    readClientPosition: integer('read_client_position').notNull().default(0),
    /** SU-067: of the local part of their reply address alone, so that an answer still finds them when the receiving domain of the link has changed. The address is stored in clear nowhere but in the ledger of what arrived, for its 30 days. Null: nobody wrote to them by email yet. */
    replyHash: text('reply_hash'),
    /**
     * SU-058: the member who added them, and when. Without `added_at` it is the requester of this conversation, or of one that was merged, and
     * `added_by` is the member who gave their address, which goes before any other of theirs (SU-065): null when none did.
     */
    addedBy: text('added_by'),
    addedAt: timestamp('added_at', { withTimezone: true }),
    /** They receive nothing more since. The row stays, for their entries and their reply address. */
    removedAt: timestamp('removed_at', { withTimezone: true }),
    /** SU-142: the conversation they were the requester of until it was merged. An erasure then takes this one for theirs. With `added_at`: that of a row which a merge left aside, since the same person had been added to both. */
    mergedFrom: text('merged_from'),
    createdAt,
  },
  (table) => [
    uniqueIndex('support_participants_reply_idx').on(table.replyHash),
    index('support_participants_conversation_idx').on(table.conversationId),
    index('support_participants_user_idx').on(table.supportDatabaseId, table.userId),
    index('support_participants_device_idx').on(table.supportDatabaseId, table.deviceId),
    index('support_participants_email_idx').on(table.supportDatabaseId, sql`lower(${table.email})`),
    // SU-111: a name by its beginning, whatever its case.
    index('support_participants_name_idx').on(table.supportDatabaseId, sql`lower(${table.name}) text_pattern_ops`),
    index('support_participants_installation_idx').on(table.supportDatabaseId, table.installationId),
    // Without `fastupdate`, new entries wait in a list that every lookup reads whole until a vacuum: 20,000 of them took 16 s.
    index('support_participants_sessions_idx').using('gin', table.sessionIds).with({ fastupdate: false }),
    check('support_participants_email_certainty', sql`(${table.email} is null) = (${table.emailCertainty} is null)`),
  ],
);

/**
 * The timeline (SU-016), written by services/support/timeline.ts alone. `position` orders it for the
 * team. `client_position` is given when the person may see the entry, so that a reply released after a
 * later message is not skipped; a note or an activity can never have one (SU-039).
 */
export const supportEntries = pgTable(
  'support_entries',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    conversationId: conversationId(),
    position: integer('position').notNull(),
    clientPosition: integer('client_position'),
    kind: supportEntryKindEnum('kind').notNull(),
    /** The author: a participant, a user or a key. All null means Inlet itself. */
    participantId: text('participant_id'),
    userId: text('user_id'),
    credentialId: text('credential_id'),
    /** SU-150: the key that proposed what a member sent. Of a message, the secret key that added it in the person's name, on their behalf (SU-074) or through a client route: null, it came from the application. */
    preparedByCredentialId: text('prepared_by_credential_id'),
    /** The name shown to the person when it was written (SU-083). */
    authorName: text('author_name'),
    channel: supportChannelEnum('channel'),
    /** What is searched and shown without marks; `markdown` is what a member typed. */
    text: text('text'),
    markdown: text('markdown'),
    /** `ConversationActivityKind` of services/support/timeline.ts: text, because every piece adds its own. */
    activityKind: text('activity_kind'),
    details: jsonb('details').$type<Record<string, unknown>>(),
    /** SU-037: whose `client_message_id` it is, and the hash that tells a repeat from a reuse. */
    authorKey: text('author_key'),
    clientMessageId: text('client_message_id'),
    clientPayloadHash: text('client_payload_hash'),
    /** SU-013: of a message sent to a conversation that was closed or full, that one: it opened another, and a repeat is told so again, merged since or not. */
    continues: text('continues'),
    /** SU-082: when a reply may be released, when it was, and what taking it back restores. */
    leavesAt: timestamp('leaves_at', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    undo: jsonb('undo').$type<ReplyUndo>(),
    /** SU-017: of a reply the person had read before a merge, which may have placed it after one they had not. */
    readBeforeMerge: boolean('read_before_merge').notNull().default(false),
    // --- Of a message that came by email, written by services/support/inbound.ts ---
    /** SU-055: whether its sender is who it says. Null: it did not come by email. */
    verdict: text('verdict').$type<'verified' | 'not_verified'>(),
    /** SU-057: the address it came from, normalised. With no participant, that of somebody who is not part of the conversation. */
    senderAddress: text('sender_address'),
    /**
     * SU-054: of a message that could not be had whole, whose `text` is then Inlet's words and not the sender's. `unreadable`: it could not be
     * parsed, and the original is there to download. `lost`: it was never fetched, and only what the provider told is known. Null: it is whole.
     */
    mailFault: text('mail_fault').$type<'unreadable' | 'lost'>(),
    /** SU-062. */
    automatic: boolean('automatic').notNull().default(false),
    /** SU-063: why the whole entry is folded, such as `blocked` or `spam`. */
    foldedReason: text('folded_reason'),
    /** SU-059: what stood after `text` in the message: what it quotes, and the signature. */
    foldedText: text('folded_text'),
    /** SU-058: normalised, for the team alone. */
    cc: text('cc').array(),
    /** SU-059: its HTML, a file of its own in storage, which goes with the entry. */
    htmlKey: text('html_key'),
    /** `email_inbound_mail.id`, which has the original for 30 days. Without a foreign key: that row goes first. */
    inboundId: text('inbound_id'),
    /** SU-056: its own `Message-ID`, with its angle brackets, for the threading of the answers. */
    emailMessageId: text('email_message_id'),
    /** SU-060: the files that were not kept, by name, and why. */
    leftOut: jsonb('left_out').$type<{ name: string; reason: string }[]>(),
    /** SU-083: of a reply, what its emails end with, as it was when it was sent. */
    signature: text('signature'),
    createdAt,
    /** SU-111: without stemming. Never selected: see `supportEntryColumns`. */
    search: tsvector('search').generatedAlwaysAs((): SQL => sql`to_tsvector('simple', ${supportEntries.text})`),
  },
  (table) => [
    uniqueIndex('support_entries_position_idx').on(table.conversationId, table.position),
    uniqueIndex('support_entries_client_position_idx').on(table.conversationId, table.clientPosition).where(sql`${table.clientPosition} is not null`),
    // The message ID before its author: a first message sent again without a proof is found by it alone.
    uniqueIndex('support_entries_client_message_idx').on(table.supportDatabaseId, table.clientMessageId, table.authorKey),
    index('support_entries_search_idx').using('gin', table.search),
    index('support_entries_email_message_idx').on(table.supportDatabaseId, table.emailMessageId).where(sql`${table.emailMessageId} is not null`),
    index('support_entries_sender_idx').on(table.supportDatabaseId, table.senderAddress).where(sql`${table.senderAddress} is not null`),
    index('support_entries_inbound_idx').on(table.inboundId).where(sql`${table.inboundId} is not null`),
    index('support_entries_due_idx').on(table.leavesAt).where(sql`${table.kind} = 'reply' and ${table.releasedAt} is null`),
    check('support_entries_one_author', sql`num_nonnulls(${table.participantId}, ${table.userId}, ${table.credentialId}) <= 1`),
    check('support_entries_activity', sql`(${table.kind} = 'activity') = (${table.text} is null) and (${table.kind} = 'activity') = (${table.activityKind} is not null)`),
    check('support_entries_reply_leaves', sql`${table.kind} <> 'reply' or ${table.leavesAt} is not null`),
    check('support_entries_client_sees', sql`${table.clientPosition} is null or ${table.kind} in ('message', 'reply')`),
  ],
);

/**
 * SU-038, SU-060: an image, re-encoded, or another file as it was, of a person or of a member. It belongs to who uploaded it until an entry
 * takes it (`bindAttachments`), and goes with that entry; its file is queued by whoever deletes it (FD-005).
 */
export const supportAttachments = pgTable(
  'support_attachments',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    /** Null until an entry takes it. */
    entryId: text('entry_id').references(() => supportEntries.id, { onDelete: 'cascade' }),
    /** Its place in that entry, from 1: the order the sender gave. */
    position: integer('position'),
    /** `authorKey` of a person, or `memberKey` of a member. */
    ownerKey: text('owner_key').notNull(),
    name: text('name').notNull(),
    /** What the sender said it was: believed by nothing. */
    declaredType: text('declared_type').notNull(),
    /** What its bytes are. */
    storedType: text('stored_type').notNull(),
    /** SU-059: what the HTML of the email it came with calls it, without brackets. */
    contentId: text('content_id'),
    bytes: integer('bytes').notNull(),
    /** Both 0 for a file that is not an image, and null in every answer. */
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    storageKey: text('storage_key').notNull(),
    createdAt,
  },
  (table) => [
    index('support_attachments_entry_idx').on(table.entryId),
    index('support_attachments_owner_idx').on(table.supportDatabaseId, table.ownerKey),
    index('support_attachments_unused_idx').on(table.createdAt).where(sql`${table.entryId} is null`),
  ],
);

/** SU-087. `name_key` is the name in lower case: two tags never differ by case alone. */
export const supportTags = pgTable(
  'support_tags',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    color: text('color').$type<TagColor>().notNull(),
    createdAt,
  },
  (table) => [uniqueIndex('support_tags_name_idx').on(table.supportDatabaseId, table.nameKey)],
);

export const supportConversationTags = pgTable(
  'support_conversation_tags',
  {
    conversationId: conversationId(),
    tagId: text('tag_id')
      .notNull()
      .references(() => supportTags.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.tagId] }), index('support_conversation_tags_tag_idx').on(table.tagId)],
);

/**
 * SU-072. By IDs alone: what a crash group says is read when it is shown, by the rights of the reader. The group and its
 * database have no foreign key, or whoever writes to the conversation would wait for their deletion: a link may outlive them.
 */
export const supportCrashLinks = pgTable(
  'support_crash_links',
  {
    conversationId: conversationId(),
    supportDatabaseId: databaseId(),
    crashDatabaseId: text('crash_database_id').notNull(),
    crashGroupId: text('crash_group_id').notNull(),
    /** Null: a key, or somebody whose account is gone. The timeline says who. */
    linkedBy: text('linked_by').references(() => users.id, { onDelete: 'set null' }),
    /** SU-015: when a snooze on this group ended because of it. A regression afterwards is told there. */
    wokenAt: timestamp('woken_at', { withTimezone: true }),
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.crashGroupId] }),
    // With the database: a count reads nothing of one the reader cannot read (CR-122).
    index('support_crash_links_group_idx').on(table.crashGroupId, table.supportDatabaseId),
    index('support_crash_links_woken_idx').on(table.crashGroupId).where(sql`${table.wokenAt} is not null`),
  ],
);

/**
 * SU-086. `shortcut` is in lower case. `tag_ids` are of `support_tags`, without a foreign key: `deleteTag`
 * takes a tag out of them. `texts` is what was typed, by canonical BCP 47 language.
 */
export const supportSavedReplies = pgTable(
  'support_saved_replies',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    name: text('name').notNull(),
    shortcut: text('shortcut').notNull(),
    tagIds: text('tag_ids').array().notNull(),
    texts: jsonb('texts').$type<Record<string, string>>().notNull(),
    createdAt,
    updatedAt,
  },
  (table) => [uniqueIndex('support_saved_replies_shortcut_idx').on(table.supportDatabaseId, table.shortcut)],
);

/** SU-083: what a member chose for themselves in one database. Access is in the memberships, and may come from the project's. */
export const supportMembers = pgTable(
  'support_members',
  {
    supportDatabaseId: databaseId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Null: "Support". */
    shownName: text('shown_name'),
    /** For emails. */
    signature: text('signature'),
  },
  (table) => [primaryKey({ columns: [table.supportDatabaseId, table.userId] }), index('support_members_user_idx').on(table.userId)],
);

/** SU-085: the unsent text of a member in one conversation. */
export const supportDrafts = pgTable(
  'support_drafts',
  {
    conversationId: conversationId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'reply' | 'note'>().notNull(),
    markdown: text('markdown').notNull(),
    updatedAt,
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.userId] })],
);

/** SU-152: the one reply proposed in a conversation, by a key or a member. `last_seen` is the position it was written after. */
export const supportProposals = pgTable(
  'support_proposals',
  {
    conversationId: conversationId().primaryKey(),
    markdown: text('markdown').notNull(),
    /** For the team. */
    reason: text('reason'),
    userId: text('user_id'),
    credentialId: text('credential_id'),
    lastSeen: integer('last_seen').notNull(),
    /** Which proposal it is, too: whoever sends one says which they read. */
    createdAt,
  },
  (table) => [check('support_proposals_one_author', sql`num_nonnulls(${table.userId}, ${table.credentialId}) = 1`)],
);

/**
 * SU-151: the replies of keys in the last hour, for their limit. Without a foreign key to the entry: one that was
 * sent counts though its conversation is deleted, which a key may do. One taken back goes from here too.
 */
export const supportKeyReplies = pgTable('support_key_replies', { entryId: text('entry_id').primaryKey(), supportDatabaseId: databaseId(), createdAt }, (table) => [index('support_key_replies_db_idx').on(table.supportDatabaseId, table.createdAt)]);

/**
 * The first answer to a request that opens a conversation or adds a message, for 24 hours. It holds IDs, and
 * nothing of the person. `key` is a keyed hash, since a backend may name them in it. When what it sent is taken back or
 * deleted it stays, with neither hash, answer nor conversation, so that nothing is sent again.
 * `acknowledged:` and a keyed hash of an address: it was sent an acknowledgement (SU-061, services/support/acknowledgement.ts).
 */
export const supportIdempotencyKeys = pgTable(
  'support_idempotency_keys',
  {
    supportDatabaseId: databaseId(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    answer: jsonb('answer').$type<unknown>().notNull(),
    conversationId: text('conversation_id').references((): AnyPgColumn => supportConversations.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.supportDatabaseId, table.key] }), index('support_idempotency_keys_expiry_idx').on(table.expiresAt), index('support_idempotency_keys_conversation_idx').on(table.conversationId)],
);

/** SU-085: the members a note names, and when each saw it. */
export const supportMentions = pgTable(
  'support_mentions',
  {
    entryId: text('entry_id')
      .notNull()
      .references(() => supportEntries.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    seenAt: timestamp('seen_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.entryId, table.userId] }), index('support_mentions_unseen_idx').on(table.userId).where(sql`${table.seenAt} is null`)],
);

/** SU-112: the last position each member saw in a conversation. No row: nothing yet. */
export const supportReadMarkers = pgTable(
  'support_read_markers',
  {
    conversationId: conversationId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.userId] })],
);

// --- The email channel --------------------------------------------------------

/** SU-052: an address people write to, of one support database in the deployment. Written by services/support/channel.ts. Unlinking deletes it. */
export const supportAddresses = pgTable(
  'support_addresses',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    receivingDomainId: text('receiving_domain_id')
      .notNull()
      .references((): AnyPgColumn => emailReceivingDomains.id, { onDelete: 'cascade' }),
    /** Whole and normalised. */
    address: text('address').notNull(),
    name: text('name').notNull(),
    /** Given to what it receives. Of `support_tags`, without a foreign key: one that is deleted is passed over. */
    tagIds: text('tag_ids').array().notNull().default([]),
    /** SU-062: when it was made, or its page last opened to set up forwarding: automatic mail opens conversations for 24 hours after. */
    forwardingOpenedAt: timestamp('forwarding_opened_at', { withTimezone: true }).notNull().defaultNow(),
    /** SU-053: the last message, a test apart. Written by services/support/channel.ts, as the times of a test. */
    lastMailAt: timestamp('last_mail_at', { withTimezone: true }),
    /** SU-053: the last test: what its message carries to be known by, when it was sent, and when it came back. */
    testToken: text('test_token'),
    testSentAt: timestamp('test_sent_at', { withTimezone: true }),
    testReceivedAt: timestamp('test_received_at', { withTimezone: true }),
    /** When a test came back for the last time, whichever: another one that is sent does not take it away. */
    testBackAt: timestamp('test_back_at', { withTimezone: true }),
    createdAt,
  },
  (table) => [uniqueIndex('support_addresses_address_idx').on(table.address), index('support_addresses_db_idx').on(table.supportDatabaseId), index('support_addresses_domain_idx').on(table.receivingDomainId)],
);

/**
 * SU-066, SU-069: what a message of the kind `support` says, beside the replies, which are read from the timeline when it leaves.
 * Written when it is queued (services/support/deliveries.ts), and not changed once the message was attempted, so that a batch in doubt is
 * sent again with the same bytes. The email side writes `moved_at`, and the `Message-ID` where a provider tells it, alone. No foreign key to `email_messages`, whose log forgets its messages first.
 */
export const supportEmails = pgTable(
  'support_emails',
  {
    /** `email_messages.id`. */
    messageId: text('message_id').primaryKey(),
    supportDatabaseId: databaseId(),
    /** `test`: of an address (SU-053), in no conversation. */
    kind: text('kind').$type<'reply' | 'acknowledgement' | 'test'>().notNull(),
    /** A merge moves it to the conversation that is left. */
    conversationId: text('conversation_id').references((): AnyPgColumn => supportConversations.id, { onDelete: 'cascade' }),
    /** Whom it is for, and whose reply address it has. */
    participantId: text('participant_id'),
    /** The replies it holds, in order; none for an acknowledgement or a test. One joins only while the message was never attempted: the content is rebuilt from this list, never from `support_deliveries`, which a reply sent again leaves for another message. */
    entryIds: text('entry_ids').array().notNull(),
    sender: jsonb('sender').$type<Sender>().notNull(),
    subject: text('subject').notNull(),
    /** Those that thread it, and that say what is automatic. Never the reply address (SU-067), which is computed with this domain. */
    headers: jsonb('headers').$type<{ name: string; value: string }[]>().notNull().default([]),
    replyDomain: text('reply_domain'),
    /** SU-066: the first about a conversation that did not begin by email: it says in one line where it comes from. */
    introduces: boolean('introduces').notNull().default(false),
    /** Words that are in no entry: of an acknowledgement or a test, all of them; of a reply that `introduces`, its first line. */
    text: text('text'),
    /**
     * SU-125: the question at its foot, frozen with the rest, while it holds the reply `entryId` that solved the conversation. The address is without the
     * token of the link, which is stored nowhere and made of the two IDs each time (ratings.ts).
     */
    asks: jsonb('asks').$type<{ entryId: string; conversationId: string; solution: string; question: string; link: string; address: string }>(),
    /** SU-056: the `Message-ID` between its brackets, where an event of the provider told it; else the provider's ID, which it begins with at Amazon SES, copied by the pass since the log forgets its own. */
    providerMessageId: text('provider_message_id'),
    /** When the message last changed state, until the pass has carried the news to `support_deliveries`. Null: nothing new. */
    movedAt: timestamp('moved_at', { withTimezone: true }),
    createdAt,
  },
  (table) => [
    index('support_emails_db_idx').on(table.supportDatabaseId, table.createdAt),
    index('support_emails_conversation_idx').on(table.conversationId),
    index('support_emails_provider_idx').on(table.providerMessageId).where(sql`${table.providerMessageId} is not null`),
    index('support_emails_moved_idx').on(table.movedAt).where(sql`${table.movedAt} is not null`),
  ],
);

/**
 * SU-065, SU-068: how one reply stands for one participant. Several of one participant may name one message, which holds them all. Sent again, it
 * names the new message. Written by services/support/deliveries.ts. What the person read in the application is in `read_client_position`.
 */
export const supportDeliveries = pgTable(
  'support_deliveries',
  {
    entryId: text('entry_id')
      .notNull()
      .references(() => supportEntries.id, { onDelete: 'cascade' }),
    participantId: text('participant_id')
      .notNull()
      .references(() => supportParticipants.id, { onDelete: 'cascade' }),
    channel: supportChannelEnum('channel').notNull(),
    supportDatabaseId: databaseId(),
    /** `support_emails.message_id`. Null: not queued yet, as while support is held. */
    messageId: text('message_id'),
    state: supportDeliveryStateEnum('state').notNull().default('waiting'),
    /** Why it failed or was canceled: a code, or the reason of a suppression. */
    reason: text('reason'),
    stateAt: timestamp('state_at', { withTimezone: true }).notNull().defaultNow(),
    /** When its email may leave. 24 hours later one that still waits has failed (SU-050). */
    dueAt: timestamp('due_at', { withTimezone: true }),
    /** When they read it in the application, if its email had not left. */
    readAt: timestamp('read_at', { withTimezone: true }),
    /** When its failure opened the conversation or was written in the timeline, which happens once for a message. */
    failureToldAt: timestamp('failure_told_at', { withTimezone: true }),
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.participantId, table.channel] }),
    index('support_deliveries_participant_idx').on(table.participantId),
    index('support_deliveries_message_idx').on(table.messageId).where(sql`${table.messageId} is not null`),
    index('support_deliveries_waiting_idx').on(table.dueAt).where(sql`${table.state} = 'waiting'`),
    // With the one above, what `missedNews` compares each minute. A delivery leaves it once it is settled and told.
    index('support_deliveries_unsettled_idx').on(table.state, table.stateAt).where(sql`${table.state} = 'sent' or (${table.state} in ('bounced', 'failed') and ${table.failureToldAt} is null)`),
    index('support_deliveries_db_idx').on(table.supportDatabaseId),
  ],
);

// --- Submissions ---------------------------------------------------------------

/** SU-071: the submissions of a feedback database that open a conversation. Written by services/support/submissions.ts. */
export const supportSubmissionRules = pgTable(
  'support_submission_rules',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    feedbackDatabaseId: text('feedback_database_id')
      .notNull()
      .references((): AnyPgColumn => feedbackDatabases.id, { onDelete: 'cascade' }),
    /** A choice question, and the options that count. Both null: every submission. */
    questionId: text('question_id'),
    optionIds: text('option_ids').array(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** What was stored before is not concerned. */
    createdAt,
  },
  (table) => [
    index('support_submission_rules_db_idx').on(table.supportDatabaseId),
    index('support_submission_rules_feedback_idx').on(table.feedbackDatabaseId),
    index('support_submission_rules_creator_idx').on(table.createdBy),
    check('support_submission_rules_options', sql`(${table.questionId} is null) = (${table.optionIds} is null)`),
  ],
);

/**
 * SU-070: the one conversation of a submission in a support database, or the wish for one. The submission's own transaction writes the wish, of a
 * rule, and must wait for nobody: hence no foreign key to the support database, whose deletion would hold it back. The support worker opens the
 * conversation, and deletes a wish whose support database or submission is gone. The row of a conversation stays when its submission is deleted.
 */
export const supportSubmissionLinks = pgTable(
  'support_submission_links',
  {
    supportDatabaseId: text('support_database_id').notNull(),
    submissionId: text('submission_id').notNull(),
    feedbackDatabaseId: text('feedback_database_id').notNull(),
    /** Null: to be opened. */
    conversationId: text('conversation_id').references((): AnyPgColumn => supportConversations.id, { onDelete: 'cascade' }),
    /** Null: a person or a key opened it. */
    ruleId: text('rule_id'),
    attempts: integer('attempts').notNull().default(0),
    /** Null once it is opened, or given up. */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    /** Why there is no conversation yet, or will be none, in words. */
    problem: text('problem'),
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.supportDatabaseId, table.submissionId] }),
    index('support_submission_links_submission_idx').on(table.submissionId),
    index('support_submission_links_conversation_idx').on(table.conversationId),
    index('support_submission_links_due_idx').on(table.nextAttemptAt).where(sql`${table.nextAttemptAt} is not null`),
  ],
);

// --- Figures, ratings and webhooks (stage D) --------------------------------------

/**
 * SU-123: what the reports count of one conversation, and all that is left of it once it is gone. Written by services/support/measures.ts alone, from
 * the conversation and its activities, and never by whoever changes one.
 *
 * **It leads to nobody.** The times are cut to the quarter of an hour, which every time zone has its midnight on, and the two durations are whole
 * minutes: an exact time would find the same person in the log of a mail server. It has no key of its own either, whose order would tell which conversation it was.
 */
export const supportMeasures = pgTable(
  'support_measures',
  {
    /** Null once it is gone. By a foreign key too, for the version before, which deletes conversations and knows nothing of this. */
    conversationId: text('conversation_id').references((): AnyPgColumn => supportConversations.id, { onDelete: 'set null' }),
    supportDatabaseId: databaseId(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    /** Each time it was solved, and each time it was opened again after. */
    solvedAt: timestamp('solved_at', { withTimezone: true }).array().notNull().default([]),
    reopenedAt: timestamp('reopened_at', { withTimezone: true }).array().notNull().default([]),
    /** SU-121. Null: not yet, or never. */
    firstReplySeconds: integer('first_reply_seconds'),
    solutionSeconds: integer('solution_seconds'),
    /** The team wrote first: it is in neither time. */
    byTeam: boolean('by_team').notNull(),
    channel: supportChannelEnum('channel').notNull(),
    /** Of `support_tags`, without a foreign key: one that is deleted is passed over. */
    tagIds: text('tag_ids').array().notNull().default([]),
    appVersion: text('app_version'),
    /** Without a foreign key, as an actor. */
    assigneeId: text('assignee_id'),
    /** SU-125: when what was rated was solved, one for each answer. Not the last answer alone: a No opens the conversation again, and the next answer would hide it. */
    ratedYesAt: timestamp('rated_yes_at', { withTimezone: true }).array().notNull().default([]),
    ratedNoAt: timestamp('rated_no_at', { withTimezone: true }).array().notNull().default([]),
    /** The `updated_at` of the conversation when it was measured. The conversation has another one by now: it is measured again. Null once it is gone. */
    measuredAt: timestamp('measured_at', { withTimezone: true }),
  },
  (table) => [uniqueIndex('support_measures_conversation_idx').on(table.conversationId), index('support_measures_db_idx').on(table.supportDatabaseId, table.openedAt)],
);

/** SU-125: one answer for each time the team solved it. A merge moves it with the conversation. */
export const supportRatings = pgTable(
  'support_ratings',
  {
    conversationId: conversationId(),
    /** `solved_at` of the conversation, as it was asked about. */
    solution: timestamp('solution', { withTimezone: true }).notNull(),
    answer: text('answer').$type<'yes' | 'no'>().notNull(),
    comment: text('comment'),
    by: text('by').$type<'app' | 'email'>().notNull(),
    createdAt,
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.solution] }),
    check('support_ratings_answer', sql`${table.answer} in ('yes', 'no') and ${table.by} in ('app', 'email')`),
  ],
);

/** FD-034, SU-133: as `email_webhook_endpoints`, whose sender serves both. */
export const supportWebhookEndpoints = pgTable(
  'support_webhook_endpoints',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    /** Of SU-133, or `*`. */
    events: text('events').array().notNull(),
    secretEncrypted: text('secret_encrypted').notNull(),
    secretHint: text('secret_hint').notNull(),
    previousSecretEncrypted: text('previous_secret_encrypted'),
    previousSecretUntil: timestamp('previous_secret_until', { withTimezone: true }),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    failingSince: timestamp('failing_since', { withTimezone: true }),
    lastDeliveryAt: timestamp('last_delivery_at', { withTimezone: true }),
    createdBy: text('created_by'),
    createdAt,
    updatedAt,
  },
  (table) => [index('support_webhook_endpoints_db_idx').on(table.supportDatabaseId)],
);

/** FD-034: as `email_webhook_deliveries`, without a foreign key for the same reasons. */
export const supportWebhookDeliveries = pgTable(
  'support_webhook_deliveries',
  {
    id: text('id').primaryKey(),
    endpointId: text('endpoint_id').notNull(),
    event: text('event').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    /** Carries the text, the address and the user ID: whatever deletes the conversation or erases the person deletes the row. */
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    /** Whose it is, in place of the contact of Email's. */
    conversationId: text('conversation_id'),
    /** Of the address in `data`, null when there is none. */
    addressHash: text('address_hash'),
    status: deliveryStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    responseStatus: integer('response_status'),
    durationMs: integer('duration_ms'),
    responseText: text('response_text'),
    createdAt,
  },
  (table) => [
    index('support_webhook_deliveries_due_idx').on(table.endpointId, table.nextAttemptAt).where(sql`${table.status} = 'pending'`),
    index('support_webhook_deliveries_endpoint_idx').on(table.endpointId, table.createdAt),
    index('support_webhook_deliveries_failed_idx').on(table.endpointId, table.createdAt).where(sql`${table.status} = 'failed'`),
    index('support_webhook_deliveries_address_idx').using('hash', table.addressHash).where(sql`${table.addressHash} is not null`),
    index('support_webhook_deliveries_conversation_idx').on(table.conversationId).where(sql`${table.conversationId} is not null`),
  ],
);

const { search: _search, ...entryColumns } = getTableColumns(supportEntries);
/** What every query takes of an entry: its search index is for `where` alone, and as long as its text. */
export const supportEntryColumns = entryColumns;

export type SupportDatabaseRow = typeof supportDatabases.$inferSelect;
export type SupportBlockRow = typeof supportBlocks.$inferSelect;
export type SupportTagRow = typeof supportTags.$inferSelect;
export type SupportSavedReplyRow = typeof supportSavedReplies.$inferSelect;
export type SupportDeviceRow = typeof supportDevices.$inferSelect;
export type SupportConversationRow = typeof supportConversations.$inferSelect;
export type SupportParticipantRow = typeof supportParticipants.$inferSelect;
export type SupportAttachmentRow = typeof supportAttachments.$inferSelect;
export type SupportAddressRow = typeof supportAddresses.$inferSelect;
export type SupportEmailRow = typeof supportEmails.$inferSelect;
export type SupportDeliveryRow = typeof supportDeliveries.$inferSelect;
export type SupportSubmissionRuleRow = typeof supportSubmissionRules.$inferSelect;
export type SupportSubmissionLinkRow = typeof supportSubmissionLinks.$inferSelect;
export type SupportMeasureRow = typeof supportMeasures.$inferSelect;
export type SupportRatingRow = typeof supportRatings.$inferSelect;
export type SupportWebhookEndpointRow = typeof supportWebhookEndpoints.$inferSelect;
export type SupportWebhookDeliveryRow = typeof supportWebhookDeliveries.$inferSelect;
export type SupportEntryRow = Omit<typeof supportEntries.$inferSelect, 'search'>;
