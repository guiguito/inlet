import { getTableColumns, sql, type SQL } from 'drizzle-orm';
import { boolean, check, customType, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { SupportState, TagColor } from '@inlet/shared/support-core';
import { projects, users } from './schema.js';
import { roleEnum } from './schema-enums.js';

// ---------------------------------------------------------------------------
// Customer Support (Customer Support PRD section 9.3). Release 13. A deleted database takes its rows
// with it by cascade, and an actor is a user ID or a credential ID without a foreign key, as in
// schema-email.ts.
// ---------------------------------------------------------------------------

const SUPPORT_STATES = ['new', 'open', 'waiting', 'solved'] as const satisfies readonly SupportState[];
export const supportStateEnum = pgEnum('inlet_support_state', SUPPORT_STATES);
export const supportPriorityEnum = pgEnum('inlet_support_priority', ['normal', 'urgent']);
export const supportSourceEnum = pgEnum('inlet_support_source', ['app', 'team', 'backend']);
export const supportEmailCertaintyEnum = pgEnum('inlet_support_email_certainty', ['claimed', 'vouched']);
export const supportEntryKindEnum = pgEnum('inlet_support_entry_kind', ['message', 'reply', 'note', 'activity']);
export const supportChannelEnum = pgEnum('inlet_support_channel', ['app']);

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
    /** The number the next conversation takes. */
    nextNumber: integer('next_number').notNull().default(1),
    /** SU-041: how many held conversations were deleted because there were too many. */
    heldDeleted: integer('held_deleted').notNull().default(0),
    /** Section 9.3: never returned, exported or logged. */
    secret: text('secret').notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt,
    updatedAt,
  },
  (table) => [index('support_databases_project_idx').on(table.projectId)],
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
 * SU-064: who may no longer write. `value` is a device ID or a verified user ID, without a foreign key:
 * the block holds whether or not they are known here.
 */
export const supportBlocks = pgTable(
  'support_blocks',
  {
    id: text('id').primaryKey(),
    supportDatabaseId: databaseId(),
    /** Text, because the email channel adds an address and a domain. */
    kind: text('kind').$type<'device' | 'user'>().notNull(),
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
    index('support_conversations_merged_idx').on(table.mergedInto).where(sql`${table.mergedInto} is not null`),
    index('support_conversations_snoozed_idx').on(table.supportDatabaseId, table.snoozedUntil, table.id).where(sql`${table.snoozedUntil} is not null or ${table.snoozedUntilReply} or ${table.snoozedGroup} is not null`),
    // Those that wait for a crash group, whatever the database: the worker asks for them every few seconds.
    index('support_conversations_snoozed_group_idx').on(table.snoozedGroup).where(sql`${table.snoozedGroup} is not null`),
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
    createdAt,
  },
  (table) => [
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
    index('support_entries_due_idx').on(table.leavesAt).where(sql`${table.kind} = 'reply' and ${table.releasedAt} is null`),
    check('support_entries_one_author', sql`num_nonnulls(${table.participantId}, ${table.userId}, ${table.credentialId}) <= 1`),
    check('support_entries_activity', sql`(${table.kind} = 'activity') = (${table.text} is null) and (${table.kind} = 'activity') = (${table.activityKind} is not null)`),
    check('support_entries_reply_leaves', sql`${table.kind} <> 'reply' or ${table.leavesAt} is not null`),
    check('support_entries_client_sees', sql`${table.clientPosition} is null or ${table.kind} in ('message', 'reply')`),
  ],
);

/**
 * SU-038: an image, re-encoded, of a person or of a member. It belongs to who uploaded it until an entry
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
    storedType: text('stored_type').notNull(),
    bytes: integer('bytes').notNull(),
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
export type SupportEntryRow = Omit<typeof supportEntries.$inferSelect, 'search'>;
