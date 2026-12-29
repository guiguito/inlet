import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type { BrandColors, CompiledTemplate, Content, GuardPause, HeldDetails, HeldReason, SegmentDefinition, Sender, SendingDraft, SendingVersion, NewsletterAsks, NewsletterPages, NewsletterWords, TemplateValues } from '@inlet/shared/email';
import { analyticsDatabases, projects, users } from './schema.js';
import type { Separator } from '../services/email/import-csv.js';
import type { ImportCounts, ImportPlan } from '../services/email/import-map.js';
import type { DomainInspection } from '../services/email/domain-inspection.js';
import type { Capabilities, DnsRecord, Reason, ReceivedNotice, Verdicts } from '../services/email/providers/contract.js';
import { cornerRadiusEnum, deliveryStatusEnum, embeddingEnum, roleEnum, scanStatusEnum, typefaceEnum } from './schema-enums.js';

// ---------------------------------------------------------------------------
// Email (Email PRD section 9.1, Email Delivery and Providers section 5, Email Content and
// Newsletters section 5, Email Campaigns section 5). Releases 10 and 11: every table of a release
// comes with its first piece, so later pieces add routes and workers, not tables. DECISIONS 37.2,
// 38.1 and 39.1 have the reasons. A change here is a new migration that only adds: `npm run db:generate`.
//
// Conventions, which later pieces rely on:
//
// - *Cascades.* A deleted database takes its rows with it, and every column a cascade looks up
//   leads an index. What belongs to one contact (tags, subscriptions, consent, recipients) hangs
//   from the contact. The five tables that grow with mail and with what a backend reports (messages,
//   their events, send batches, provider events, custom events) have no foreign key: at the reference workload a cascade through them takes
//   minutes, so the deleting transaction records the database in `email_database_removals` and
//   the worker empties them in batches (services/email/removals.ts). Nothing reads them without
//   their database's row, which is gone at once.
// - *References without a foreign key* are checked by the service that writes them. A dangling
//   one (a list since deleted, a connection since removed) is a fact of history, not an error.
// - *Actors* are the pair the config tables use, a user ID or a credential ID, without a foreign
//   key. Both null means Inlet itself: the guard, a worker, a public page.
// - *Addresses.* `address` and `address_normalized` are the `address` and `key` of
//   `normalizeAddress` in @inlet/shared/email: the first is sent to, the second is the only one
//   compared (EM-011). `address_hash` is the keyed
//   hash of EM-057, HMAC-SHA256 under the database's signing secret.
// - *Newest first* is an ascending index read backwards, which `order by created_at desc` can use.
//   Never `.desc()` in an index: drizzle-kit writes it `DESC NULLS LAST`, an order that no
//   `desc(…)` of a query asks for, and PostgreSQL then sorts the whole table for one page.
// - *Secrets* are written by `lib/secrets.ts` only, into columns named `*_encrypted`, each listed
//   in `SECRET_COLUMNS` of `services/secrets.ts` so that a key rotation reaches it (FD-035).
// ---------------------------------------------------------------------------

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const time = (name: string) => timestamp(name, { withTimezone: true });
/** The database a row belongs to and goes with, by cascade. */
const databaseId = () =>
  text('email_database_id')
    .notNull()
    .references((): AnyPgColumn => emailDatabases.id, { onDelete: 'cascade' });

/** The same for the five large tables, which the removal worker empties instead. */
const largeTableDatabaseId = () => text('email_database_id').notNull();

/** Email PRD section 4, Stream. */
export const emailStreamEnum = pgEnum('inlet_email_stream', ['transactional', 'service', 'marketing']);
/** EM-250. */
export const emailTrackingModeEnum = pgEnum('inlet_email_tracking_mode', ['off', 'total', 'individual']);
/** EM-251: what the person answered. */
export const emailTrackingChoiceEnum = pgEnum('inlet_email_tracking_choice', ['unknown', 'granted', 'refused']);
/** EM-031. A contact the team took off a list has no subscription. */
export const emailSubscriptionStateEnum = pgEnum('inlet_email_subscription_state', ['pending', 'subscribed', 'unsubscribed']);
/** EM-034. `removed`: the team took the contact off. The last two are a tracking choice. */
export const emailConsentStateEnum = pgEnum('inlet_email_consent_state', ['pending', 'subscribed', 'unsubscribed', 'removed', 'granted', 'refused']);
/** EM-010, EM-034, EM-050: where a contact, a consent or a suppression came from. */
export const emailSourceEnum = pgEnum('inlet_email_source', ['user', 'key', 'import', 'bulk', 'public_page', 'mail_client', 'complaint', 'bounce', 'provider']);
/** EM-050, strongest first (EM-053): the enum's order is the order of strength. */
export const emailSuppressionReasonEnum = pgEnum('inlet_email_suppression_reason', ['hard_bounce', 'complaint', 'manual', 'unsubscribed_all']);
/** What produced a message (section 4, Sending). Nothing makes a `flow` before Release 12. `support`: a message of Customer Support, whose words are in `support_emails` and its timeline (SU-069). */
export const emailSendingKindEnum = pgEnum('inlet_email_sending_kind', ['transactional', 'confirmation', 'welcome', 'issue', 'campaign', 'flow', 'test', 'diagnostic', 'already_subscribed', 'support']);
/** EM-091, EM-220. */
export const emailMessageStateEnum = pgEnum('inlet_email_message_state', [
  'pending',
  'queued',
  'sending',
  'accepted',
  'delivered',
  'bounced',
  'failed',
  'unknown',
  'canceled',
  'skipped',
]);
/** EM-230, and what Inlet itself records of a message: openings, clicks, unsubscribes. */
export const emailEventTypeEnum = pgEnum('inlet_email_event_type', [
  'accepted',
  'delayed',
  'delivered',
  'bounced',
  'complained',
  'suppressed',
  'failed',
  'informational',
  'opened',
  'clicked',
  'unsubscribed',
]);
export const emailBounceClassEnum = pgEnum('inlet_email_bounce_class', ['hard', 'soft', 'undetermined']);
/** EM-203. */
export const emailConnectionStateEnum = pgEnum('inlet_email_connection_state', ['ready', 'limited', 'paused', 'failing']);
/** EM-241. */
export const emailDomainStateEnum = pgEnum('inlet_email_domain_state', ['pending', 'verified', 'partial', 'failed']);
/** EM-247, of the MX record alone. `pending`: never found yet. `lost`: it was found, and is not any more. */
export const emailReceivingStateEnum = pgEnum('inlet_email_receiving_state', ['pending', 'found', 'lost']);
/** SU-054. `stored`: told of. `fetched`: the original is in Inlet's storage. `done`: dealt with, by a consumer or because nobody claimed it. `failed`: given up, and handed over as lost. */
export const emailInboundStateEnum = pgEnum('inlet_email_inbound_state', ['stored', 'fetched', 'done', 'failed']);
/** EM-211: a batch's outcome; null while no answer is recorded. `split`: refused whole and sent again message by message (EM-223). */
export const emailBatchOutcomeEnum = pgEnum('inlet_email_batch_outcome', ['answered', 'retry', 'paused', 'split', 'unknown']);
export const emailTemplatePurposeEnum = pgEnum('inlet_email_template_purpose', ['campaign', 'newsletter', 'flow', 'transactional']);
export const emailHeaderAlignmentEnum = pgEnum('inlet_email_header_alignment', ['start', 'center']);
export const emailImportKindEnum = pgEnum('inlet_email_import_kind', ['contacts', 'suppressions']);
export const emailImportStateEnum = pgEnum('inlet_email_import_state', ['uploaded', 'running', 'finished', 'failed']);
/** EM-217: the states of an issue or a campaign. */
export const emailSendingStateEnum = pgEnum('inlet_email_sending_state', ['draft', 'scheduled', 'held', 'sending', 'paused', 'sent', 'stopped', 'failed']);
export const emailWarmupStateEnum = pgEnum('inlet_email_warmup_state', ['running', 'paused', 'ended']);

// --- The database -----------------------------------------------------------

/** EM-001 to EM-007, EM-140, EM-150 to EM-153, EM-246, EM-250, EM-260. */
export const emailDatabases = pgTable(
  'email_databases',
  {
    id: text('id').primaryKey(),
    /**
     * The event store's key for this database (section 9.2), an identity so that it is never
     * reused: the store may still hold its rows until the removal worker has dropped them
     * (`email_database_removals`), as `analytics_databases.key`.
     */
    key: integer('key').notNull().generatedAlwaysAsIdentity(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** An IANA name. The default of schedules, warm-up days and of a contact without one. */
    timezone: text('timezone').notNull(),
    /** The zones before it, oldest first, each with when it ended: a day of the counters is one of the zone in force then, so that a correction finds the row it corrects. */
    previousTimezones: jsonb('previous_timezones').$type<{ timezone: string; until: string }[]>().notNull().default([]),
    /** Canonical BCP 47 (EM-451). */
    defaultLanguage: text('default_language').notNull(),
    /**
     * EM-001: signs public links and keys the hash of an address. Never returned or logged, and
     * not one of FD-035's secrets: losing the operator's key must break no unsubscribe link.
     */
    signingSecret: text('signing_secret').notNull(),
    // --- EM-250 ---
    trackClicks: emailTrackingModeEnum('track_clicks').notNull().default('total'),
    trackOpens: emailTrackingModeEnum('track_opens').notNull().default('off'),
    // --- EM-140: stored as set; a read applies the operator's current bounds (FD-032) ---
    messageRetentionMonths: integer('message_retention_months').notNull(),
    contentRetentionDays: integer('content_retention_days').notNull(),
    eventRetentionDays: integer('event_retention_days').notNull(),
    // --- EM-150, EM-079, EM-153. A null ceiling follows the operator's default. ---
    keySending: boolean('key_sending').notNull().default(false),
    keyAddressesPerDay: integer('key_addresses_per_day'),
    keyCriticalAddressesPerDay: integer('key_critical_addresses_per_day'),
    automaticPerHour: integer('automatic_per_hour'),
    automaticPerDay: integer('automatic_per_day'),
    /** EM-260: percentages, up to 5 and 0.3. Release 10 judges the transactional stream with them. */
    guardBouncePercent: doublePrecision('guard_bounce_percent').notNull().default(2),
    guardComplaintPercent: doublePrecision('guard_complaint_percent').notNull().default(0.1),
    /** EM-246: a host of INLET_EMAIL_LINK_DOMAINS, used only while `link_domain_verified_at` is set. */
    linkDomain: text('link_domain'),
    linkDomainVerifiedAt: time('link_domain_verified_at'),
    linkDomainCheckedAt: time('link_domain_checked_at'),
    /** Daily while it answers, and more often while it does not. Null: at once. */
    linkDomainNextCheckAt: time('link_domain_next_check_at'),
    /** What the last check found wrong. */
    linkDomainProblem: text('link_domain_problem'),
    /** Section 11: the INLET_EMAIL_HOLD label an Admin released this database for; it sends while the two are equal. */
    releasedHoldLabel: text('released_hold_label'),
    /** The label this database was first started under, when that was, and the last sign of life it then held: what is older than `hold_since` was staged before the restore (`hold.ts`). */
    holdLabel: text('hold_label'),
    holdSince: time('hold_since'),
    holdLastActivityAt: time('hold_last_activity_at'),
    /** The PostgreSQL database, by its OID, in which the two labels were written: restored from a dump they are in another, and say nothing there. */
    holdLabelsIn: bigint('hold_labels_in', { mode: 'number' }),
    /** EM-620: at most so many marketing messages to one person in so many days. Both null: no cap. */
    capMessages: integer('cap_messages'),
    capDays: integer('cap_days'),
    /** EM-621: minutes after midnight, in the contact's timezone. Both null: no quiet hours. */
    quietFrom: integer('quiet_from'),
    quietTo: integer('quiet_to'),
    /** EM-106. */
    analyticsDatabaseId: text('analytics_database_id').references((): AnyPgColumn => analyticsDatabases.id, { onDelete: 'set null' }),
    analyticsLinkedAt: time('analytics_linked_at'),
    /** EM-631. */
    customEventMonths: integer('custom_event_months').notNull().default(13),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt,
    updatedAt,
  },
  (table) => [
    index('email_databases_project_idx').on(table.projectId),
    uniqueIndex('email_databases_key_idx').on(table.key),
    index('email_databases_analytics_idx').on(table.analyticsDatabaseId),
  ],
);

/** Same shape as the other database memberships (Foundations 10.6, FD-007). */
export const emailDatabaseMemberships = pgTable(
  'email_database_memberships',
  {
    emailDatabaseId: databaseId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull(),
    createdAt,
    updatedAt,
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.userId] }), index('email_database_memberships_user_idx').on(table.userId)],
);

/**
 * EM-004, Foundations FD-005: a deleted database whose rows remain in the large tables or in the
 * event store. Written in the deleting transaction; deleted by the worker once none remains.
 */
export const emailDatabaseRemovals = pgTable('email_database_removals', {
  emailDatabaseId: text('email_database_id').primaryKey(),
  databaseKey: integer('email_database_key').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * EM-146, EM-251: rows that must leave the event store, as AN-184 describes. An `erasure` deletes
 * those of a contact; a `withdrawal` its individual openings and clicks only; `event` one event that
 * was taken back, an unsubscribe that was undone. Keyed by the database's key, with no foreign key,
 * so that a deleted database's rows here do no harm.
 */
export const emailPendingErasures = pgTable(
  'email_pending_erasures',
  {
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    databaseKey: integer('email_database_key').notNull(),
    kind: text('kind').$type<'erasure' | 'withdrawal' | 'event' | 'message'>().notNull(),
    /** The contact's ID, the event's, or the message's. */
    subject: text('subject').notNull(),
    /** Rows recorded before this moment are concerned: a person may agree to tracking again. */
    createdAt,
    /** No row is left to read. The record stays until no file of the event store holds one either. */
    deletedAt: time('deleted_at'),
  },
  (table) => [index('email_pending_erasures_open_idx').on(table.databaseKey).where(sql`${table.deletedAt} is null`)],
);

/**
 * EM-106, EM-251: `email_clicked` events to delete from an analytics database, in one batch a day. No foreign key: they outlive the link, the email
 * database and the contact. The person is their server installation there (UX Analytics AN-017), so that no user ID is kept.
 */
export const emailClickRemovals = pgTable(
  'email_click_removals',
  {
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    emailDatabaseId: text('email_database_id').notNull(),
    analyticsDatabaseKey: integer('analytics_database_key').notNull(),
    /** Null: of everybody, when the link is changed or removed. */
    installationId: uuid('installation_id'),
    /** Clicks until this moment: a person may agree to tracking again. */
    createdAt,
    /** The batch it is in. */
    begunAt: time('begun_at'),
  },
  (table) => [index('email_click_removals_created_idx').on(table.createdAt)],
);

/**
 * EM-106, EM-107: the events of a batch that the analytics database is being asked to take, written before it is asked and deleted once its answer is. Whatever is here may be there. It is asked again as it was, under the same user ID,
 * so that it is the same event. No foreign key: the answer may come after the email database or the contact has gone.
 */
export const emailAnalyticsCopies = pgTable(
  'email_analytics_copies',
  {
    emailDatabaseId: text('email_database_id').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    eventId: uuid('event_id').notNull(),
    analyticsDatabaseKey: integer('analytics_database_key').notNull(),
    userId: text('user_id').notNull(),
    /** Of the first time it was asked, and the last. */
    begunAt: timestamp('begun_at', { withTimezone: true }).notNull().defaultNow(),
    askedAt: timestamp('asked_at', { withTimezone: true }).notNull().defaultNow(),
    /** The user ID was erased from that analytics database meanwhile: what arrives is erased too. */
    erased: boolean('erased').notNull().default(false),
    /** A pending erasure was written for it already. The last one follows once nothing can arrive any more. */
    covered: boolean('covered').notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.recordedAt, table.eventId] })],
);

/** EM-106: the events that the linked analytics database refused for good, by why, since it was linked. */
export const emailAnalyticsRefusals = pgTable(
  'email_analytics_refusals',
  {
    emailDatabaseId: databaseId(),
    code: text('code').notNull(),
    events: integer('events').notNull(),
    lastAt: time('last_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.code] })],
);

// --- People -----------------------------------------------------------------

/** EM-010 to EM-016, EM-023, EM-040, EM-251. */
export const emailContacts = pgTable(
  'email_contacts',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    address: text('address').notNull(),
    addressNormalized: text('address_normalized').notNull(),
    /** EM-057: how an opt-out finds a contact, and a link its holder once a contact is deleted. */
    addressHash: text('address_hash').notNull(),
    /** EM-023: a link sent to a former address still acts on this contact. */
    formerAddressHashes: text('former_address_hashes').array().notNull().default(sql`'{}'::text[]`),
    /** EM-012: the opaque ID of FD-016, on at most one contact of a database. */
    userId: text('user_id'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    company: text('company'),
    language: text('language'),
    timezone: text('timezone'),
    /** EM-015: strings, finite numbers, booleans and RFC 3339 instants. */
    attributes: jsonb('attributes').$type<Record<string, string | number | boolean>>().notNull().default({}),
    trackingChoice: emailTrackingChoiceEnum('tracking_choice').notNull().default('unknown'),
    /** EM-040. */
    marketingPausedUntil: time('marketing_paused_until'),
    source: emailSourceEnum('source').notNull(),
    /** EM-010: the last message handed to a provider. */
    lastMessageAt: time('last_message_at'),
    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex('email_contacts_address_idx').on(table.emailDatabaseId, table.addressNormalized),
    uniqueIndex('email_contacts_user_idx').on(table.emailDatabaseId, table.userId).where(sql`${table.userId} is not null`),
    index('email_contacts_hash_idx').on(table.emailDatabaseId, table.addressHash),
    // Partial: few contacts ever change their address. A lookup repeats the predicate.
    index('email_contacts_former_hash_idx').using('gin', table.formerAddressHashes).where(sql`${table.formerAddressHashes} <> '{}'`),
    // EM-019's two sorts, each with the ID as the cursor's tie-break. The second is
    // `order by last_message_at desc nulls last, id desc`: contacts never written to come last.
    index('email_contacts_created_idx').on(table.emailDatabaseId, table.createdAt, table.id),
    index('email_contacts_last_message_idx').on(table.emailDatabaseId, table.lastMessageAt.asc().nullsFirst(), table.id),
  ],
);

/** EM-015: at most 50 a contact, compared without regard to case. */
export const emailContactTags = pgTable(
  'email_contact_tags',
  {
    contactId: text('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    /** Lower case, the one compared. */
    tagNormalized: text('tag_normalized').notNull(),
    tag: text('tag').notNull(),
    /** For the list of tags and a segment's tag rule. No foreign key: the contact's cascade covers it. */
    emailDatabaseId: text('email_database_id').notNull(),
  },
  (table) => [primaryKey({ columns: [table.contactId, table.tagNormalized] }), index('email_contact_tags_tag_idx').on(table.emailDatabaseId, table.tagNormalized, table.contactId)],
);

/** EM-015: the attribute keys of a database (at most 500), with the types observed. */
export const emailAttributeKeys = pgTable(
  'email_attribute_keys',
  {
    emailDatabaseId: databaseId(),
    key: text('key').notNull(),
    /** Of `string`, `number`, `boolean`, `instant`. */
    observedTypes: text('observed_types').array().notNull().default(sql`'{}'::text[]`),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.key] })],
);

/** EM-030, EM-036, EM-464. */
export const emailLists = pgTable(
  'email_lists',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    key: text('key').notNull(),
    /** In the database's default language; what the team reads and what a deletion asks for. */
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** The other languages the team writes, by canonical tag. */
    translations: jsonb('translations').$type<Record<string, { name: string; description: string }>>().notNull().default({}),
    /** Null: the default sender of the marketing stream. */
    senderId: text('sender_id').references((): AnyPgColumn => emailSenders.id, { onDelete: 'set null' }),
    public: boolean('public').notNull().default(false),
    doubleOptIn: boolean('double_opt_in').notNull().default(true),
    /** EM-036: IDs of lists of this database. */
    alsoSubscribeTo: text('also_subscribe_to').array().notNull().default(sql`'{}'::text[]`),
    /** EM-464: the team's own confirmation message; null while Inlet's (`confirmationContent()`) is untouched. */
    confirmationDraft: jsonb('confirmation_draft').$type<Content>(),
    /** EM-405's revision of that draft. */
    confirmationRevision: integer('confirmation_revision').notNull().default(0),
    /** EM-453: the content version in use; null means Inlet's own text. */
    confirmationVersionId: text('confirmation_version_id'),
    /** The revision that was published last: another one now means changes that are not. */
    confirmationPublishedRevision: integer('confirmation_published_revision').notNull().default(0),
    confirmationPublishedAt: time('confirmation_published_at'),
    /** EM-465: the welcome message, off until somebody switches it on. The five below are as those of the confirmation. */
    welcomeOn: boolean('welcome_on').notNull().default(false),
    welcomeDraft: jsonb('welcome_draft').$type<Content>(),
    welcomeRevision: integer('welcome_revision').notNull().default(0),
    welcomeVersionId: text('welcome_version_id'),
    welcomePublishedRevision: integer('welcome_published_revision').notNull().default(0),
    welcomePublishedAt: time('welcome_published_at'),
    createdAt,
    updatedAt,
  },
  (table) => [uniqueIndex('email_lists_key_idx').on(table.emailDatabaseId, table.key), index('email_lists_sender_idx').on(table.senderId)],
);

/** EM-031. */
export const emailSubscriptions = pgTable(
  'email_subscriptions',
  {
    contactId: text('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    listId: text('list_id')
      .notNull()
      .references(() => emailLists.id, { onDelete: 'cascade' }),
    state: emailSubscriptionStateEnum('state').notNull(),
    /** Since when it is in this state; for `subscribed`, the time of subscription (EM-061). */
    since: timestamp('since', { withTimezone: true }).notNull().defaultNow(),
    source: emailSourceEnum('source').notNull(),
    /** EM-032: the last confirmation asked for a contact who left, at most one in 30 days. */
    reconfirmationAt: time('reconfirmation_at'),
  },
  (table) => [
    primaryKey({ columns: [table.contactId, table.listId] }),
    // The audience of a list, its counts and its cascade; EM-035's sweep of old `pending` rows.
    index('email_subscriptions_list_idx').on(table.listId, table.state, table.since),
  ],
);

/**
 * EM-465: that a contact had the welcome message of a list, or was on it before they changed address, so that it is sent once for good. Neither the subscription, which
 * goes when they are taken off, nor the message, which goes with time, could say it. It goes with the contact: added again, they are another person.
 */
export const emailWelcomed = pgTable(
  'email_welcomed',
  {
    contactId: text('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    listId: text('list_id')
      .notNull()
      .references(() => emailLists.id, { onDelete: 'cascade' }),
    createdAt,
  },
  (table) => [primaryKey({ columns: [table.contactId, table.listId] }), index('email_welcomed_list_idx').on(table.listId)],
);

/** EM-104: subscriptions gained and lost per list and day (the email database's), which survive a contact's deletion. */
export const emailListDaily = pgTable(
  'email_list_daily',
  {
    listId: text('list_id')
      .notNull()
      .references(() => emailLists.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    subscribed: integer('subscribed').notNull().default(0),
    unsubscribed: integer('unsubscribed').notNull().default(0),
    removed: integer('removed').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.listId, table.day] })],
);

/**
 * EM-034: append-only. `list_id` null means individual tracking. Never the requester's network
 * address or user agent. `list_id` has no foreign key: the proof outlives the list.
 */
export const emailConsentRecords = pgTable(
  'email_consent_records',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    contactId: text('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    listId: text('list_id'),
    /** EM-036: the list whose "Also subscribe to" added this one. */
    viaListId: text('via_list_id'),
    state: emailConsentStateEnum('state').notNull(),
    source: emailSourceEnum('source').notNull(),
    /** Where on a public page, or what a request stated ("where" of EM-033, EM-018). */
    placement: text('placement'),
    wordingVersion: text('wording_version'),
    wording: text('wording'),
    language: text('language'),
    /** Without its query. */
    pageAddress: text('page_address'),
    /** For a confirmation, the time of the request it confirms. */
    requestedAt: time('requested_at'),
    /** EM-044: `too_many`, `not_relevant`, `never_signed_up`, `other`. */
    reason: text('reason'),
    /** The message whose link or header was used, when there was one (EM-045). */
    messageId: text('message_id'),
    importId: text('import_id'),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    createdAt,
  },
  (table) => [
    index('email_consent_records_contact_idx').on(table.contactId, table.createdAt),
    check('email_consent_records_one_actor', sql`num_nonnulls(${table.actorUserId}, ${table.actorCredentialId}) <= 1`),
  ],
);

/** EM-035: a confirmation asked for, with the hash of its single-use secret. */
export const emailConfirmations = pgTable(
  'email_confirmations',
  {
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    contactId: text('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    listId: text('list_id')
      .notNull()
      .references(() => emailLists.id, { onDelete: 'cascade' }),
    /** SHA-256 of the secret, which is the message's own. */
    secretHash: text('secret_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: time('used_at'),
    messageId: text('message_id'),
    /** What the consent record of the confirmation will say (EM-034). */
    source: emailSourceEnum('source').notNull(),
    placement: text('placement'),
    wordingVersion: text('wording_version'),
    wording: text('wording'),
    language: text('language'),
    pageAddress: text('page_address'),
    /** EM-463: the words of the box for individual tracking that was ticked with the request, to ask the person themselves beside them. */
    trackingWording: text('tracking_wording'),
    /** EM-480: the issue whose page led here, for its figures. Without a foreign key: a deleted issue leaves it. */
    issueId: text('issue_id'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('email_confirmations_secret_idx').on(table.secretHash),
    index('email_confirmations_contact_idx').on(table.contactId, table.listId),
    index('email_confirmations_list_idx').on(table.listId),
  ],
);

/**
 * EM-050 to EM-056. In force while `lifted_at` is null; the strongest of an address's rows in
 * force applies (EM-053), and `order by reason` gives it. A lifted row stays, so that a
 * provider's list does not bring back an older entry (EM-236).
 */
export const emailSuppressions = pgTable(
  'email_suppressions',
  {
    emailDatabaseId: databaseId(),
    addressNormalized: text('address_normalized').notNull(),
    reason: emailSuppressionReasonEnum('reason').notNull(),
    address: text('address').notNull(),
    addressHash: text('address_hash').notNull(),
    note: text('note'),
    source: emailSourceEnum('source').notNull(),
    /** The message that bounced or was complained about, and the connection it went through. */
    messageId: text('message_id'),
    connectionId: text('connection_id'),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    createdAt,
    liftedAt: time('lifted_at'),
    liftedByUserId: text('lifted_by_user_id'),
    liftedByCredentialId: text('lifted_by_credential_id'),
    /** EM-055, EM-236: when the lift also removed the provider's own entry. */
    providerEntryRemovedAt: time('provider_entry_removed_at'),
  },
  (table) => [
    primaryKey({ columns: [table.emailDatabaseId, table.addressNormalized, table.reason] }),
    index('email_suppressions_created_idx').on(table.emailDatabaseId, table.createdAt),
  ],
);

/**
 * EM-057: what an address left, as a keyed hash, so that it outlives the contact and an erasure.
 * `subject` is a list ID, or a suppression reason; leaving everything is `unsubscribed_all`.
 */
export const emailOptOuts = pgTable(
  'email_opt_outs',
  {
    emailDatabaseId: databaseId(),
    addressHash: text('address_hash').notNull(),
    subject: text('subject').notNull(),
    source: emailSourceEnum('source').notNull(),
    createdAt,
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.addressHash, table.subject] })],
);

/** EM-017, EM-018, EM-056. The file and the refusals go seven days after the end. */
export const emailImports = pgTable(
  'email_imports',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    kind: emailImportKindEnum('kind').notNull(),
    state: emailImportStateEnum('state').notNull().default('uploaded'),
    /** Object storage key, null once deleted. */
    fileKey: text('file_key'),
    filename: text('filename'),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    separator: text('separator').$type<Separator>().notNull().default(','),
    /** `ImportPlan` of services/email/import-map.ts: what each column is, the statuses, the separator. Null until it is started. */
    mapping: jsonb('mapping').$type<ImportPlan>(),
    listId: text('list_id'),
    /** EM-018: where the consent comes from, copied to every consent record. */
    statedConsent: text('stated_consent'),
    /** The records of the file, its header included, counted when it was uploaded. */
    records: integer('records').notNull().default(0),
    /** `ImportCounts` of services/email/import-map.ts. Written with each line, in its transaction. */
    counts: jsonb('counts').$type<ImportCounts>().notNull().default({ created: 0, updated: 0, unchanged: 0, refused: 0, leftAlone: 0 }),
    /** The line of the file last dealt with, in the transaction that wrote its contact: where a restart goes on. */
    processedLines: integer('processed_lines').notNull().default(0),
    leaseExpiresAt: time('lease_expires_at'),
    error: text('error'),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    createdAt,
    finishedAt: time('finished_at'),
    filesDeletedAt: time('files_deleted_at'),
  },
  (table) => [
    index('email_imports_db_idx').on(table.emailDatabaseId, table.createdAt),
    index('email_imports_open_idx').on(table.createdAt).where(sql`${table.filesDeletedAt} is null`),
    check('email_imports_one_actor', sql`num_nonnulls(${table.actorUserId}, ${table.actorCredentialId}) = 1`),
  ],
);

/** EM-017: what was refused or left out, by line. Never the address or what the line holds: only where and why. Goes with the file. */
export const emailImportProblems = pgTable(
  'email_import_problems',
  {
    importId: text('import_id')
      .notNull()
      .references(() => emailImports.id, { onDelete: 'cascade' }),
    line: integer('line').notNull(),
    /** Several in one line. */
    position: smallint('position').notNull(),
    /** Whether the whole line was refused, or the contact written without this. */
    refused: boolean('refused').notNull(),
    /** The column, by its name in the file; empty when it concerns the line. */
    columnName: text('column_name').notNull().default(''),
    code: text('code').notNull(),
    message: text('message').notNull(),
  },
  (table) => [primaryKey({ columns: [table.importId, table.line, table.position] })],
);

/** EM-060 to EM-063, EM-068. */
export const emailSegments = pgTable(
  'email_segments',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** As `checkSegment` answered it, and checked again at each use. */
    definition: jsonb('definition').$type<SegmentDefinition>().notNull(),
    createdAt,
    updatedAt,
  },
  (table) => [index('email_segments_db_idx').on(table.emailDatabaseId)],
);

// --- Content ----------------------------------------------------------------

/** EM-430 to EM-432. Served at `/m/{publicKey}`; the row is what authorizes it (FR-027). */
export const emailMedia = pgTable(
  'email_media',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    publicKey: text('public_key').notNull(),
    storageKey: text('storage_key').notNull(),
    filename: text('filename').notNull(),
    mediaType: text('media_type').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    alternativeText: text('alternative_text').notNull().default(''),
    scanStatus: scanStatusEnum('scan_status').notNull().default('skipped'),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    createdAt,
  },
  (table) => [uniqueIndex('email_media_public_key_idx').on(table.publicKey), index('email_media_db_idx').on(table.emailDatabaseId, table.createdAt)],
);

/** EM-425: `Brand` of @inlet/shared/email, its logo and icon being files of the media library. */
export const emailBrands = pgTable(
  'email_brands',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    name: text('name').notNull(),
    logoMediaId: text('logo_media_id').references(() => emailMedia.id, { onDelete: 'set null' }),
    iconMediaId: text('icon_media_id').references(() => emailMedia.id, { onDelete: 'set null' }),
    light: jsonb('light').$type<BrandColors>().notNull(),
    dark: jsonb('dark').$type<BrandColors>().notNull(),
    typeface: typefaceEnum('typeface').notNull().default('sans'),
    headerAlignment: emailHeaderAlignmentEnum('header_alignment').notNull().default('start'),
    cornerRadius: cornerRadiusEnum('corner_radius').notNull().default('soft'),
    /** The website and the social profiles, by `BRAND_LINKS` kind. */
    links: jsonb('links').$type<{ kind: string; url: string }[]>().notNull().default([]),
    /** By canonical language tag. */
    footerText: jsonb('footer_text').$type<Record<string, string>>().notNull().default({}),
    sentWithInlet: boolean('sent_with_inlet').notNull().default(false),
    createdAt,
    updatedAt,
  },
  (table) => [
    index('email_brands_db_idx').on(table.emailDatabaseId),
    index('email_brands_logo_idx').on(table.logoMediaId),
    index('email_brands_icon_idx').on(table.iconMediaId),
  ],
);

/** EM-420, EM-077: what a template holds: its content by language, the values a request gives it, and whether it is counted. */
export type EmailTemplateContent = {
  content: Content;
  values: { key: string; type: 'string' | 'number' | 'boolean' | 'instant'; required: boolean; example: string | number | boolean }[];
  /** In total only, for a transactional template that asks for it (EM-250). */
  tracking: { clicks: boolean; opens: boolean };
};

/** EM-420 to EM-424. */
export const emailTemplates = pgTable(
  'email_templates',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    /** For a backend; unique in the database. */
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    purpose: emailTemplatePurposeEnum('purpose').notNull(),
    /** EM-420: the newsletter it belongs to, when it belongs to one. */
    newsletterId: text('newsletter_id'),
    draft: jsonb('draft').$type<EmailTemplateContent>().notNull(),
    revision: integer('revision').notNull().default(0),
    /** EM-421: what a transactional request uses; null before the first publish. */
    publishedVersion: integer('published_version'),
    updatedByUserId: text('updated_by_user_id'),
    updatedByCredentialId: text('updated_by_credential_id'),
    /** EM-424: the last transactional request that used it. */
    lastUsedAt: time('last_used_at'),
    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex('email_templates_key_idx').on(table.emailDatabaseId, table.key),
    check('email_templates_one_actor', sql`num_nonnulls(${table.updatedByUserId}, ${table.updatedByCredentialId}) <= 1`),
  ],
);

/** EM-421: immutable. */
export const emailTemplateVersions = pgTable(
  'email_template_versions',
  {
    templateId: text('template_id')
      .notNull()
      .references(() => emailTemplates.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    content: jsonb('content').$type<EmailTemplateContent>().notNull(),
    /** EM-453: the frozen content version messages are sent from. */
    contentVersionId: text('content_version_id').notNull(),
    draftRevision: integer('draft_revision').notNull(),
    restoredFrom: integer('restored_from'),
    authorUserId: text('author_user_id'),
    authorCredentialId: text('author_credential_id'),
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.templateId, table.number] }),
    check('email_template_versions_one_actor', sql`num_nonnulls(${table.authorUserId}, ${table.authorCredentialId}) = 1`),
  ],
);

/**
 * EM-222, EM-453: compiled content, immutable, with the brand and sender as they were. Kept for the
 * life of the database, because its links must keep working whatever retention deletes (EM-253).
 */
export const emailContentVersions = pgTable(
  'email_content_versions',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    sendingKind: emailSendingKindEnum('sending_kind').notNull(),
    /** The template, list, issue, campaign or flow it was frozen for. */
    sendingId: text('sending_id'),
    /** Of what is below: freezing the same content again reuses the row. */
    hash: text('hash').notNull(),
    rendererVersion: integer('renderer_version').notNull(),
    defaultLanguage: text('default_language').notNull(),
    /** By variant (empty when there is one), then by language. Each holds the brand and the sender's words in it. */
    compiled: jsonb('compiled').$type<Record<string, Record<string, CompiledTemplate>>>().notNull(),
    /** Every value one of them reads, which a staged message must carry. */
    valuesRead: text('values_read').array().notNull().default(sql`'{}'::text[]`),
    /** As it was, for the headers. */
    sender: jsonb('sender').$type<Sender>().notNull(),
    /** EM-617: the name a variant is sent under, by variant, where it is not the sender's. */
    senderNames: jsonb('sender_names').$type<Record<string, string>>(),
    /** EM-606: what is added to its links, by parameter. Null: nothing. */
    linkParams: jsonb('link_params').$type<Record<string, string>>(),
    trackClicks: emailTrackingModeEnum('track_clicks').notNull().default('off'),
    trackOpens: emailTrackingModeEnum('track_opens').notNull().default('off'),
    createdAt,
  },
  (table) => [uniqueIndex('email_content_versions_hash_idx').on(table.emailDatabaseId, table.hash), index('email_content_versions_sending_idx').on(table.sendingId)],
);

/** EM-252: the ID in the address, never the destination. One per link of a language and variant, whoever receives it. */
export const emailLinks = pgTable(
  'email_links',
  {
    id: text('id').primaryKey(),
    contentVersionId: text('content_version_id')
      .notNull()
      .references(() => emailContentVersions.id, { onDelete: 'cascade' }),
    language: text('language').notNull(),
    variant: text('variant').notNull().default(''),
    position: integer('position').notNull(),
    url: text('url').notNull(),
    /** False for a link the report names and that is not rewritten (a merge tag in it, "do not track"), and for the image that counts opens, at position -1 with no address. */
    tracked: boolean('tracked').notNull(),
  },
  (table) => [uniqueIndex('email_links_place_idx').on(table.contentVersionId, table.language, table.variant, table.position)],
);

// --- Delivery ---------------------------------------------------------------

/** EM-200 to EM-208, EM-212. The provider is text: an adapter adds no value to an enum (EM-216). */
export const emailConnections = pgTable(
  'email_connections',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    name: text('name').notNull(),
    /** `test`, `ses`, `resend`: the registry's key. */
    provider: text('provider').notNull(),
    /** What the adapter's settings form holds: region, configuration set, queue address, plan limits. Never a secret. */
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    /** What setting up created at the provider, which a deletion names and leaves there (EM-006). */
    providerResources: jsonb('provider_resources').$type<{ kind: string; name: string }[]>().notNull().default([]),
    // --- FD-035: written by lib/secrets.ts; the hints are all an answer may carry ---
    credentialEncrypted: text('credential_encrypted'),
    credentialHint: text('credential_hint'),
    /** Proves the provider's events (EM-231). */
    signingSecretEncrypted: text('signing_secret_encrypted'),
    signingSecretHint: text('signing_secret_hint'),
    /** EM-212: the adapter's record, refreshed by a check. */
    capabilities: jsonb('capabilities').$type<Capabilities | Record<string, never>>().notNull().default({}),
    state: emailConnectionStateEnum('state').notNull().default('failing'),
    /** Codes and words of why it is limited, paused or failing. */
    stateReasons: jsonb('state_reasons').$type<{ code: string; message: string }[]>().notNull().default([]),
    /** `person` or `provider`; a person's pause is ended by a person only. */
    pausedBy: text('paused_by').$type<'person' | 'provider'>(),
    /** EM-211: null while paused means until someone resumes it. */
    pausedUntil: time('paused_until'),
    /** EM-224: ten in a row pause it, then one message is tried at a time. */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    lastCheckAt: time('last_check_at'),
    nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull().defaultNow(),
    /** EM-204's age of the last event; also where EM-235 reads again from. */
    lastEventAt: time('last_event_at'),
    /** EM-231, EM-233: events refused for want of proof, and dropped after seven days without their message. */
    eventsRefused: integer('events_refused').notNull().default(0),
    eventsUnmatched: integer('events_unmatched').notNull().default(0),
    /** EM-236: when the provider's own suppression list was last read, which is daily. */
    suppressionsReadAt: time('suppressions_read_at'),
    /** When it is read next. Null: it is read whole, at once. */
    suppressionsNextAt: time('suppressions_next_at'),
    /** Why the last reading failed; null once one succeeded. */
    suppressionsProblem: text('suppressions_problem'),
    /** EM-227: messages attempted in the provider's quota day, counted here so that a restart keeps it. */
    usageDay: date('usage_day', { mode: 'string' }),
    usageCount: integer('usage_count').notNull().default(0),
    /** SU-054: until when what the provider received is known here: when the last `missed` or the last pull that was answered began. Null: never. Written by the ledger (inbound/mail.ts). */
    mailReadAt: time('mail_read_at'),
    createdAt,
    updatedAt,
  },
  (table) => [
    index('email_connections_db_idx').on(table.emailDatabaseId),
    // EM-202: exactly the one a database starts with.
    uniqueIndex('email_connections_test_idx').on(table.emailDatabaseId).where(sql`${table.provider} = 'test'`),
  ],
);

/** EM-245, EM-425. */
export const emailSenders = pgTable(
  'email_senders',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    label: text('label').notNull(),
    fromName: text('from_name').notNull(),
    fromAddress: text('from_address').notNull(),
    /** Normalised, to find its domain's row, its pause and its warm-up. */
    fromDomain: text('from_domain').notNull(),
    replyTo: text('reply_to'),
    /** EM-077, EM-245: every message shows it when there is one; a marketing message must have it. */
    postalAddress: text('postal_address'),
    brandId: text('brand_id').references(() => emailBrands.id, { onDelete: 'set null' }),
    /** EM-201: the sample sender serves the test connection only. */
    sample: boolean('sample').notNull().default(false),
    createdAt,
    updatedAt,
  },
  (table) => [
    index('email_senders_db_idx').on(table.emailDatabaseId),
    index('email_senders_brand_idx').on(table.brandId),
  ],
);

/**
 * EM-201, EM-245: three rows a database, created with it. The two references refuse the deletion
 * of what a stream uses, and let a database's own deletion through, since they are checked at the
 * end of the statement.
 */
export const emailStreamAssignments = pgTable(
  'email_stream_assignments',
  {
    emailDatabaseId: databaseId(),
    stream: emailStreamEnum('stream').notNull(),
    connectionId: text('connection_id').notNull(),
    defaultSenderId: text('default_sender_id').notNull(),
    updatedAt,
  },
  (table) => [
    primaryKey({ columns: [table.emailDatabaseId, table.stream] }),
    foreignKey({ name: 'email_streams_connection_fk', columns: [table.connectionId], foreignColumns: [emailConnections.id] }),
    foreignKey({ name: 'email_streams_sender_fk', columns: [table.defaultSenderId], foreignColumns: [emailSenders.id] }),
    index('email_stream_assignments_connection_idx').on(table.connectionId),
    index('email_stream_assignments_sender_idx').on(table.defaultSenderId),
  ],
);

/** EM-240 to EM-244. */
export const emailDomains = pgTable(
  'email_domains',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => emailConnections.id, { onDelete: 'cascade' }),
    /** Lower case ASCII. */
    name: text('name').notNull(),
    providerId: text('provider_id'),
    state: emailDomainStateEnum('state').notNull().default('pending'),
    /** The provider's words for the state. */
    reason: text('reason'),
    /** The records to create, as the provider returns them, each with its state. */
    records: jsonb('records').$type<DnsRecord[]>().notNull().default([]),
    /** EM-242: what public DNS said at the last check. Null before one. */
    dnsFindings: jsonb('dns_findings').$type<DomainInspection>(),
    /** EM-211, EM-264: sending from this domain is paused; `paused_until` null means until someone resumes it. */
    pausedAt: time('paused_at'),
    pausedUntil: time('paused_until'),
    pauseReason: text('pause_reason'),
    /** EM-264: receivers refuse its mail for its authentication, so marketing and service messages wait, until its check passes or a person resumes it. */
    bulkPausedAt: time('bulk_paused_at'),
    bulkPauseReason: text('bulk_pause_reason'),
    verifiedAt: time('verified_at'),
    lastCheckAt: time('last_check_at'),
    nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull().defaultNow(),
    /** EM-241: what separated the last two checks of one that is not in order, in seconds. Null: nothing to grow from. */
    checkInterval: integer('check_interval'),
    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex('email_domains_name_idx').on(table.connectionId, table.name),
    index('email_domains_db_idx').on(table.emailDatabaseId, table.name),
    index('email_domains_check_idx').on(table.nextCheckAt),
  ],
);

/**
 * EM-247: a domain whose mail one connection receives, of one email database in the deployment. Written by inbound/domains.ts,
 * but for its last two figures, which the ledger moves.
 */
export const emailReceivingDomains = pgTable(
  'email_receiving_domains',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => emailConnections.id, { onDelete: 'cascade' }),
    /** Lower case ASCII. */
    name: text('name').notNull(),
    state: emailReceivingStateEnum('state').notNull().default('pending'),
    /** The MX record to create, as the provider gives it. Null while it gives none, as Resend before receiving is set up. */
    mxHost: text('mx_host'),
    mxPriority: integer('mx_priority'),
    /** The MX records public DNS had at the last check that it answered, the first to be asked first. Null: it never answered. */
    mxFound: jsonb('mx_found').$type<{ host: string; priority: number }[]>(),
    /** The DNS zone that holds it, for the relative form of the record's name. Null: not known. */
    zone: text('zone'),
    /** What else keeps its mail from arriving, in the words of the adapter's `check`; empty when nothing does. Of the last time it learnt anything. */
    problems: jsonb('problems').$type<Reason[]>().notNull().default([]),
    /** When that was. Null: never. */
    problemsReadAt: time('problems_read_at'),
    /** When the last set-up began, and when what it answered was stored: mail that came in between was told of and not recognised, so `missed` is asked from the first. It keeps the earlier beginning when that set-up was not finished, or `mail_read_at` of the connection is not past it. Of every domain it was done for. */
    setUpBeganAt: time('set_up_began_at'),
    setUpAt: time('set_up_at'),
    /** The first time the record was found, and the last. */
    foundAt: time('found_at'),
    lastFoundAt: time('last_found_at'),
    lastCheckAt: time('last_check_at'),
    nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull().defaultNow(),
    /** SU-053: the last message received at any of its addresses, and how many were for an address nobody uses, deleted unread. */
    lastMailAt: time('last_mail_at'),
    unknownMail: integer('unknown_mail').notNull().default(0),
    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex('email_receiving_domains_name_idx').on(table.name),
    index('email_receiving_domains_db_idx').on(table.emailDatabaseId),
    index('email_receiving_domains_connection_idx').on(table.connectionId),
    index('email_receiving_domains_check_idx').on(table.nextCheckAt),
  ],
);

/** EM-265 to EM-268. */
export const emailWarmups = pgTable(
  'email_warmups',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    domainId: text('domain_id')
      .notNull()
      .references(() => emailDomains.id, { onDelete: 'cascade' }),
    firstVolume: integer('first_volume').notNull(),
    targetVolume: integer('target_volume').notNull(),
    /** Appendix B.2, computed once when the plan starts: one volume a day. */
    volumes: integer('volumes').array().notNull(),
    /** Index into `volumes`, from 1; it repeats when EM-267 does not let it advance. */
    day: integer('day').notNull().default(1),
    /** The calendar day `day` runs on, in the database's timezone. */
    dayDate: date('day_date', { mode: 'string' }).notNull(),
    /** Messages of every stream handed over on that day (EM-268). */
    daySent: integer('day_sent').notNull().default(0),
    state: emailWarmupStateEnum('state').notNull().default('running'),
    /** EM-266: only warns. */
    advisory: boolean('advisory').notNull().default(false),
    createdAt,
    updatedAt,
    endedAt: time('ended_at'),
  },
  (table) => [
    index('email_warmups_db_idx').on(table.emailDatabaseId),
    index('email_warmups_domain_idx').on(table.domainId),
    uniqueIndex('email_warmups_open_idx').on(table.domainId).where(sql`${table.state} <> 'ended'`),
  ],
);

/** EM-211, EM-241, EM-261, EM-123: a condition that lasts, announced when it opens and when it closes. */
export const emailIncidents = pgTable(
  'email_incidents',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    /** `IncidentKind` of services/email/notices.ts: text, a later release adds its own. */
    kind: text('kind').notNull(),
    /** The connection, domain, stream, credential or endpoint concerned: an ID first, and after a space what of it. */
    subject: text('subject').notNull().default(''),
    /** Counts and the provider's words. Never an address (EM-122). */
    figures: jsonb('figures').$type<Record<string, unknown>>().notNull().default({}),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: time('closed_at'),
  },
  (table) => [
    uniqueIndex('email_incidents_open_idx').on(table.emailDatabaseId, table.kind, table.subject).where(sql`${table.closedAt} is null`),
    index('email_incidents_db_idx').on(table.emailDatabaseId, table.openedAt),
  ],
);

// --- Messages ---------------------------------------------------------------

/**
 * EM-090, EM-091, EM-220 to EM-228: the queue, the log and the record of delivery in one table.
 * Written by `queueMessage` alone, moved by `services/email/states.ts` alone (piece 5).
 */
export const emailMessages = pgTable(
  'email_messages',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: largeTableDatabaseId(),
    // --- Who ---
    /** Null for an address that is no contact, or whose contact was deleted. */
    contactId: text('contact_id'),
    /** Both null once `address_removed` (EM-021, EM-146). */
    address: text('address'),
    addressNormalized: text('address_normalized'),
    addressRemoved: boolean('address_removed').notNull().default(false),
    /** EM-070: the name a request gave. */
    recipientName: text('recipient_name'),
    /** Kept when the address goes: the reports and the event store count by it. */
    recipientDomain: text('recipient_domain').notNull(),
    // --- What produced it ---
    sendingKind: emailSendingKindEnum('sending_kind').notNull(),
    /** The template of a transactional message, the list of a confirmation, the issue, campaign or flow. */
    sendingId: text('sending_id'),
    step: text('step'),
    enrolmentId: text('enrolment_id'),
    wave: integer('wave'),
    variant: text('variant'),
    /** The place drawn when a sending is staged (Email Campaigns A.1): the order messages leave in. */
    place: integer('place').notNull().default(0),
    stream: emailStreamEnum('stream').notNull(),
    listId: text('list_id'),
    labels: text('labels').array().notNull().default(sql`'{}'::text[]`),
    /** EM-073. */
    critical: boolean('critical').notNull().default(false),
    /** Both null when a person's own act on a public page, or Inlet, caused it (EM-150, EM-153). */
    causedByUserId: text('caused_by_user_id'),
    causedByCredentialId: text('caused_by_credential_id'),
    /** EM-093: the message this one sends again. */
    resendOf: text('resend_of'),
    /** EM-442: of a test, the contact whose values it shows to somebody else. It goes with that contact (EM-021, EM-146). */
    showsContactId: text('shows_contact_id'),
    // --- Content ---
    language: text('language'),
    templateId: text('template_id'),
    templateVersion: integer('template_version'),
    contentVersionId: text('content_version_id'),
    /**
     * EM-070's inline content, compiled, and its sender as it was: it has no version and goes with the message.
     * `source` is what the request wrote, in every language, to make a template of (EM-422); never with `storeContent` false.
     */
    inlineContent: jsonb('inline_content').$type<{ template: CompiledTemplate; sender: Sender; source?: Content }>(),
    /** What the content reads, and no more (EM-222). */
    values: jsonb('values').$type<TemplateValues>(),
    /** The subject as sent, for the log; goes with the content. */
    subject: text('subject'),
    /** EM-078: false deletes the content at the first outcome. */
    storeContent: boolean('store_content').notNull().default(true),
    /** Set when `inline_content`, `values`, `subject` and the attachments are deleted. */
    contentRemovedAt: time('content_removed_at'),
    senderId: text('sender_id'),
    senderDomain: text('sender_domain').notNull(),
    replyTo: text('reply_to'),
    // --- When ---
    /** 0 critical, 1 transactional, 2 service, 3 marketing (EM-227): the order of the claim. */
    priority: smallint('priority').notNull(),
    /** EM-075: the time asked for; null for at once. */
    scheduledAt: time('scheduled_at'),
    /** The earliest next attempt, moved by a schedule, a backoff, a quota, a warm-up day. */
    notBefore: timestamp('not_before', { withTimezone: true }).notNull().defaultNow(),
    /** Email Campaigns A.2: why it waits, for its page; `automatic_held` for EM-153. */
    waitReason: text('wait_reason'),
    // --- Delivery ---
    state: emailMessageStateEnum('state').notNull(),
    /** Why it was skipped (EM-091), canceled or failed. */
    stateReason: text('state_reason'),
    stateAt: timestamp('state_at', { withTimezone: true }).notNull().defaultNow(),
    /** The provider's last words, which may quote the address: cleared by an erasure (EM-146). */
    diagnostic: text('diagnostic'),
    /** Set at the attempt; before that, only for a message bound to one connection (a diagnostic, a test). */
    connectionId: text('connection_id'),
    /** EM-202: went through a test connection, so it enters no total. */
    onTestConnection: boolean('on_test_connection').notNull().default(false),
    attempts: smallint('attempts').notNull().default(0),
    firstAttemptAt: time('first_attempt_at'),
    lastAttemptAt: time('last_attempt_at'),
    leaseExpiresAt: time('lease_expires_at'),
    batchId: text('batch_id'),
    batchPosition: smallint('batch_position'),
    /** EM-223: a batch it was in was refused whole, so it leaves by itself. */
    sendAlone: boolean('send_alone').notNull().default(false),
    /** EM-224: a critical message sent once more after an unknown outcome, which happens once. */
    repeatedAt: time('repeated_at'),
    providerMessageId: text('provider_message_id'),
    /** EM-251: decided when it is rendered. */
    trackedIndividually: boolean('tracked_individually').notNull().default(false),
    // --- One time per outcome (EM-101 counts every one it had) ---
    acceptedAt: time('accepted_at'),
    deliveredAt: time('delivered_at'),
    bouncedAt: time('bounced_at'),
    bounceClass: emailBounceClassEnum('bounce_class'),
    complainedAt: time('complained_at'),
    firstOpenedAt: time('first_opened_at'),
    firstClickedAt: time('first_clicked_at'),
    /** EM-064: of a message tracked individually, the last time a person, and not a machine, did. A segment reads these: events go sooner than messages. */
    lastOpenedAt: time('last_opened_at'),
    lastClickedAt: time('last_clicked_at'),
    unsubscribedAt: time('unsubscribed_at'),
    /** EM-044: `too_many`, `not_relevant`, `never_signed_up`, `other`; what the reports count beside the unsubscribe. */
    unsubscribeReason: text('unsubscribe_reason').$type<'too_many' | 'not_relevant' | 'never_signed_up' | 'other'>(),
    goalReachedAt: time('goal_reached_at'),
    /** EM-620: a campaign's always, an issue's when its newsletter chooses so. */
    countsTowardCap: boolean('counts_toward_cap').notNull().default(false),
    createdAt,
  },
  (table) => [
    // The log, newest first, the retention pass and the removal of a deleted database.
    index('email_messages_log_idx').on(table.emailDatabaseId, table.createdAt, table.id),
    // EM-090's filters whose answer may be rare or empty, which reading the log backwards would
    // look for in all of it: every state but the ones the queue has an index for and `delivered`,
    // and the streams beside the transactional one. Also what waits for an outcome (EM-206, EM-270).
    index('email_messages_state_idx').on(table.emailDatabaseId, table.state, table.createdAt, table.id).where(sql`${table.state} in ('accepted', 'bounced', 'failed', 'unknown', 'canceled', 'skipped')`),
    index('email_messages_stream_idx').on(table.emailDatabaseId, table.stream, table.createdAt, table.id).where(sql`${table.stream} <> 'transactional'`),
    // A contact's messages (EM-020), and the search by user ID through its contact.
    index('email_messages_contact_idx').on(table.contactId, table.createdAt).where(sql`${table.contactId} is not null`),
    index('email_messages_shows_idx').on(table.showsContactId).where(sql`${table.showsContactId} is not null`),
    // EM-064: what a contact who accepts individual tracking received, opened and clicked, read for each contact of a segment.
    index('email_messages_tracked_idx').on(table.contactId, table.acceptedAt).where(sql`${table.trackedIndividually}`),
    index('email_messages_opened_idx').on(table.contactId, table.lastOpenedAt).where(sql`${table.lastOpenedAt} is not null`),
    index('email_messages_clicked_idx').on(table.contactId, table.lastClickedAt).where(sql`${table.lastClickedAt} is not null`),
    // The log by address, EM-035's bound on confirmations, the erasure of an address. A hash index
    // here and for the provider's ID: both are only ever compared whole, at a quarter of the size.
    index('email_messages_address_idx').using('hash', table.addressNormalized),
    // The erasure of an address that answers were to go to (EM-146). Partial: few messages name one.
    index('email_messages_reply_to_idx').on(sql`lower(${table.replyTo})`).where(sql`${table.replyTo} is not null`),
    // The people of a sending, and the log filtered by one.
    index('email_messages_sending_idx').on(table.sendingId, table.createdAt).where(sql`${table.sendingId} is not null`),
    // EM-233, and the log by the provider's ID.
    index('email_messages_provider_idx').using('hash', table.providerMessageId),
    // EM-090's filter by label; a query repeats the predicate.
    index('email_messages_labels_idx').using('gin', table.labels).where(sql`${table.labels} <> '{}'`),
    // The claim (EM-227): per database, the due rows of each priority, in the order drawn.
    index('email_messages_queue_idx').on(table.emailDatabaseId, table.priority, table.notBefore, table.place).where(sql`${table.state} = 'queued'`),
    // The few bound to a connection before they leave, a test or a diagnostic: a connection without a stream finds
    // that it has none without reading the queue of another.
    index('email_messages_bound_idx').on(table.connectionId, table.priority, table.notBefore, table.place).where(sql`${table.state} = 'queued' and ${table.connectionId} is not null`),
    // The leases that ended (EM-224).
    index('email_messages_lease_idx').on(table.leaseExpiresAt).where(sql`${table.state} = 'sending'`),
    // The release of a wave (EM-604).
    index('email_messages_pending_idx').on(table.emailDatabaseId, table.sendingId, table.wave, table.place).where(sql`${table.state} = 'pending'`),
    // The automatic messages that wait for a person (EM-153), the oldest first.
    index('email_messages_held_idx').on(table.emailDatabaseId, table.stateAt, table.id).where(sql`${table.state} = 'pending' and ${table.waitReason} = 'automatic_held'`),
    // Whether a wave is handed over (EM-612), and whether a sending has anything left to leave.
    index('email_messages_wave_idx').on(table.sendingId, table.wave).where(sql`${table.state} in ('queued', 'sending') and ${table.sendingKind} in ('issue', 'campaign')`),
    // EM-620, read at each attempt for each contact of a batch, and for everybody a sending is counted for. By the last attempt, which is the one that was taken: the
    // first may have been put off by a server, days before. One that a backup left in doubt had none, and counts from then.
    index('email_messages_cap_idx').on(table.contactId, sql`coalesce(${table.lastAttemptAt}, ${table.stateAt})`).where(sql`${table.countsTowardCap}`),
    // EM-064: who reached a goal.
    index('email_messages_goal_idx').on(table.contactId, table.goalReachedAt).where(sql`${table.goalReachedAt} is not null`),
    // EM-141: content past its retention, from the last attempt, or from the end of a message that
    // was never attempted. Not what may still leave, however long it waits.
    index('email_messages_content_idx').on(table.emailDatabaseId, sql`coalesce(${table.lastAttemptAt}, ${table.stateAt})`).where(sql`${table.contentRemovedAt} is null and ${table.state} not in ('pending', 'queued', 'sending')`),
    // EM-078: at the latest 24 hours after it was due, which a backoff or a quota does not postpone.
    index('email_messages_secret_content_idx').on(sql`coalesce(${table.scheduledAt}, ${table.createdAt})`).where(sql`${table.contentRemovedAt} is null and not ${table.storeContent}`),
    // Section 9.1: a fault may not queue a person twice.
    uniqueIndex('email_messages_once_idx').on(table.sendingId, table.contactId).where(sql`${table.sendingKind} in ('issue', 'campaign') and ${table.contactId} is not null`),
    uniqueIndex('email_messages_step_once_idx').on(table.enrolmentId, table.step).where(sql`${table.sendingKind} = 'flow'`),
    check('email_messages_address_or_removed', sql`${table.addressRemoved} = (${table.address} is null) and (${table.address} is null) = (${table.addressNormalized} is null)`),
    check('email_messages_one_cause', sql`num_nonnulls(${table.causedByUserId}, ${table.causedByCredentialId}) <= 1`),
  ],
);

/** EM-076. `storage_key` is the attachment's own object, a copy when it came from the media library. */
export const emailAttachments = pgTable(
  'email_attachments',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    messageId: text('message_id').notNull(),
    position: smallint('position').notNull(),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull(),
    storageKey: text('storage_key').notNull(),
    scanStatus: scanStatusEnum('scan_status').notNull().default('skipped'),
  },
  (table) => [uniqueIndex('email_attachments_message_idx').on(table.messageId, table.position), index('email_attachments_db_idx').on(table.emailDatabaseId)],
);

/**
 * EM-072: 24 hours. `answer` is the first answer, returned again as it was. The row is written in the
 * transaction that queues the message.
 */
export const emailIdempotencyKeys = pgTable(
  'email_idempotency_keys',
  {
    emailDatabaseId: databaseId(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    messageId: text('message_id').notNull(),
    answer: jsonb('answer').$type<unknown>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.key] }), index('email_idempotency_keys_expiry_idx').on(table.expiresAt)],
);

/**
 * EM-222: what the bytes of a batch depend on beside its messages and their content versions, which
 * hold the sender. `messages` is in the order sent: the headers added to each, by name, and how its
 * links and opens are counted.
 */
export type EmailBatchRequest = {
  renderer: number;
  /** The public address links and pages are built on, `https://mail.example.com`. */
  linkBase: string;
  messages: { headers: string[]; clicks: 'off' | 'total' | 'individual'; opens: 'off' | 'total' | 'individual' }[];
};

/** EM-222, EM-224, EM-225: written before the call; `outcome` null until an answer is recorded. */
export const emailSendBatches = pgTable(
  'email_send_batches',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: largeTableDatabaseId(),
    connectionId: text('connection_id').notNull(),
    /** In the order sent; `email_messages.batch_position` is the index. */
    messageIds: text('message_ids').array().notNull(),
    /** Null for a provider without one, and once the key can no longer be used (EM-224). */
    idempotencyKey: text('idempotency_key'),
    /**
     * What the bytes depend on beside the messages and their content: renderer version, link host,
     * sender, headers, tracking of each message. Never an address or a contact's ID, which an
     * erasure would have to look for here: a header made from them is made again.
     */
    request: jsonb('request').$type<EmailBatchRequest>().notNull(),
    requestHash: text('request_hash').notNull(),
    attempts: smallint('attempts').notNull().default(1),
    firstAttemptAt: timestamp('first_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    outcome: emailBatchOutcomeEnum('outcome'),
    /** EM-224: when to repeat it, to stop waiting for an event, or to send a critical message once more. */
    resolveAt: time('resolve_at'),
  },
  (table) => [
    index('email_send_batches_db_idx').on(table.emailDatabaseId, table.firstAttemptAt),
    index('email_send_batches_open_idx').on(table.resolveAt).where(sql`${table.resolveAt} is not null`),
  ],
);

/**
 * EM-103, section 9.1: partitioned by month on `recorded_at`, with a default partition; `ensureEventPartitions` creates
 * months ahead. drizzle-kit cannot say it: it is in the frozen `drizzle/0000_initial_schema.sql` alone (DECISIONS 38.1).
 * The time it was recorded and not the provider's, so that a row always falls in an existing month
 * and a late event is not dropped with an old one.
 *
 * No message ID for an opening or a click counted in total (EM-251): the link, or the content
 * version with `language` and `variant`, says of what. The copy reads the rest from the message.
 */
export const emailMessageEvents = pgTable(
  'email_message_events',
  {
    emailDatabaseId: largeTableDatabaseId(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    /** Also the event store's event ID, so that a repeated copy is one row there (EM-107). */
    id: uuid('id').notNull().defaultRandom(),
    messageId: text('message_id'),
    contentVersionId: text('content_version_id'),
    linkId: text('link_id'),
    /** Of an opening counted in total, which has neither a message nor a link to read them from. */
    language: text('language'),
    variant: text('variant'),
    type: emailEventTypeEnum('type').notNull(),
    /** The provider's time, or the moment of the click. */
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    bounceClass: emailBounceClassEnum('bounce_class'),
    /** EM-255. */
    machine: boolean('machine').notNull().default(false),
    /** EM-202: of an opening or a click counted in total, which has no message to read it from. */
    onTestConnection: boolean('on_test_connection').notNull().default(false),
    /** Section 7.1: how many it stands for, past 60 events a minute. */
    count: integer('count').notNull().default(1),
    /** May quote the address: cleared by an erasure. */
    diagnostic: text('diagnostic'),
    providerEventId: text('provider_event_id'),
    /** EM-107, EM-108: false until the row is in the event store, whether or not one is configured. */
    copiedToEventStore: boolean('copied_to_event_store').notNull().default(false),
    /** EM-106: null when no analytics database is linked, false while it is due. */
    copiedToAnalytics: boolean('copied_to_analytics'),
  },
  (table) => [
    // The database first: its retention and its removal read by it.
    primaryKey({ columns: [table.emailDatabaseId, table.recordedAt, table.id] }),
    index('email_message_events_message_idx').on(table.messageId).where(sql`${table.messageId} is not null`),
    index('email_message_events_copy_idx').on(table.recordedAt).where(sql`not ${table.copiedToEventStore}`),
    index('email_message_events_analytics_idx').on(table.emailDatabaseId, table.recordedAt).where(sql`${table.copiedToAnalytics} = false`),
  ],
);

/** EM-231 to EM-233: written before it is answered, processed afterwards, deleted after seven days. An erasure empties the payload sooner. */
export const emailProviderEvents = pgTable(
  'email_provider_events',
  {
    connectionId: text('connection_id').notNull(),
    emailDatabaseId: largeTableDatabaseId(),
    /** The provider's event ID, the same across its retries. */
    eventId: text('event_id').notNull(),
    payload: jsonb('payload').$type<unknown>(),
    /** The message once matched. */
    messageId: text('message_id'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: time('processed_at'),
    attempts: smallint('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.connectionId, table.eventId] }),
    index('email_provider_events_due_idx').on(table.nextAttemptAt).where(sql`${table.processedAt} is null`),
    index('email_provider_events_received_idx').on(table.emailDatabaseId, table.receivedAt),
    index('email_provider_events_message_idx').on(table.messageId).where(sql`${table.messageId} is not null`),
  ],
);

/**
 * SU-054: the ledger of what arrived, one row for each recipient of ours. Written by inbound/mail.ts alone, before the provider is
 * answered, and kept 30 days like the original. The connection has no foreign key: what arrived stays when it is deleted.
 */
export const emailInboundMail = pgTable(
  'email_inbound_mail',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    connectionId: text('connection_id').notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    /** Normalised. Of the envelope. It may be a reply address, in clear while the row is kept: no answer, export or log shows it (SU-067). */
    recipient: text('recipient').notNull(),
    /** What the provider told, but for what is in columns of its own: names the sender. Null once the provider's copy is gone and there is no original here: an erasure finds what a person wrote by it. */
    notice: jsonb('notice').$type<Omit<ReceivedNotice, 'providerMessageId' | 'recipients' | 'receivedAt'>>(),
    /** The provider's, with the original. Null before. */
    verdicts: jsonb('verdicts').$type<Verdicts>(),
    /** Of the original in Inlet's storage, one for all the rows of a message: it is purged with the last row that names it. Written before the upload, so in state `stored` it may not be there yet. Null before, and once it is deleted. */
    storageKey: text('storage_key'),
    /** Of the original. */
    bytes: integer('bytes'),
    state: emailInboundStateEnum('state').notNull().default('stored'),
    attempts: smallint('attempts').notNull().default(0),
    /** The next try, or the end of the lease of who is at it. */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    /** Why the last try failed, in words without an address. */
    problem: text('problem'),
    /** Who took it, such as `support`, for which of its databases, and what it made of it, in its own word. All null: nobody claimed it. */
    consumer: text('consumer'),
    consumerDatabaseId: text('consumer_database_id'),
    outcome: text('outcome'),
    /** When the provider's copy was deleted, or there was nothing more to try. Null: it still has to be. */
    forgottenAt: time('forgotten_at'),
    /** The provider's time. */
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    /** Ours. The 24 hours of its tries and the 30 days it is kept are counted from here. */
    createdAt,
  },
  (table) => [
    uniqueIndex('email_inbound_mail_once_idx').on(table.connectionId, table.providerMessageId, table.recipient),
    index('email_inbound_mail_due_idx').on(table.nextAttemptAt).where(sql`${table.state} in ('stored', 'fetched') or ${table.forgottenAt} is null`),
    index('email_inbound_mail_db_idx').on(table.emailDatabaseId, table.createdAt),
    index('email_inbound_mail_storage_idx').on(table.storageKey).where(sql`${table.storageKey} is not null`),
    // How much one of a consumer's databases received in an hour and in a day.
    index('email_inbound_mail_consumer_idx').on(table.consumerDatabaseId, table.createdAt).where(sql`${table.consumerDatabaseId} is not null`),
  ],
);

/**
 * EM-100 to EM-104, EM-081: what every report reads, kept as long as the database. One row per
 * sending, step, wave, variant, day (in the timezone the email database then had) and dimension: `total` (value empty), or the same
 * messages told apart by `language`, `domain` (the recipient's), `sender_domain`, `link` or
 * `label`. A dimension's rows are summed among themselves and never with another's. Written in the
 * transaction that records the event, in primary-key order, so that two workers cannot deadlock.
 */
export const emailCounters = pgTable(
  'email_counters',
  {
    emailDatabaseId: databaseId(),
    /** Empty for a message of no sending, such as a transactional one with inline content. */
    sendingId: text('sending_id').notNull().default(''),
    dimension: text('dimension').$type<'total' | 'language' | 'domain' | 'sender_domain' | 'link' | 'label'>().notNull(),
    value: text('value').notNull().default(''),
    day: date('day', { mode: 'string' }).notNull(),
    step: text('step').notNull().default(''),
    wave: integer('wave').notNull().default(0),
    variant: text('variant').notNull().default(''),
    stream: emailStreamEnum('stream').notNull(),
    sendingKind: emailSendingKindEnum('sending_kind').notNull(),
    /** EM-202: apart, so that the Overview and the score leave them out. */
    onTestConnection: boolean('on_test_connection').notNull().default(false),
    // --- Messages, each counted once per outcome it had (EM-101) ---
    recipients: integer('recipients').notNull().default(0),
    attempted: integer('attempted').notNull().default(0),
    accepted: integer('accepted').notNull().default(0),
    delivered: integer('delivered').notNull().default(0),
    bouncedHard: integer('bounced_hard').notNull().default(0),
    bouncedSoft: integer('bounced_soft').notNull().default(0),
    /** EM-264: refused by the provider's own list, so outside the guard and the bounce rate. */
    bouncedSuppressed: integer('bounced_suppressed').notNull().default(0),
    complained: integer('complained').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    unknown: integer('unknown').notNull().default(0),
    canceled: integer('canceled').notNull().default(0),
    skippedSuppressed: integer('skipped_suppressed').notNull().default(0),
    skippedNotSubscribed: integer('skipped_not_subscribed').notNull().default(0),
    skippedMarketingPaused: integer('skipped_marketing_paused').notNull().default(0),
    skippedFrequencyCap: integer('skipped_frequency_cap').notNull().default(0),
    skippedHeldOut: integer('skipped_held_out').notNull().default(0),
    skippedContactDeleted: integer('skipped_contact_deleted').notNull().default(0),
    unsubscribed: integer('unsubscribed').notNull().default(0),
    unsubscribedTooMany: integer('unsubscribed_too_many').notNull().default(0),
    unsubscribedNotRelevant: integer('unsubscribed_not_relevant').notNull().default(0),
    unsubscribedNeverSignedUp: integer('unsubscribed_never_signed_up').notNull().default(0),
    unsubscribedOther: integer('unsubscribed_other').notNull().default(0),
    // --- Clicks and opens, not people; machines apart (EM-102) ---
    clicks: integer('clicks').notNull().default(0),
    machineClicks: integer('machine_clicks').notNull().default(0),
    opens: integer('opens').notNull().default(0),
    machineOpens: integer('machine_opens').notNull().default(0),
    // --- Of the messages tracked individually, the basis of the two rates (EM-101) ---
    trackedDelivered: integer('tracked_delivered').notNull().default(0),
    trackedClicked: integer('tracked_clicked').notNull().default(0),
    trackedOpened: integer('tracked_opened').notNull().default(0),
    goalReached: integer('goal_reached').notNull().default(0),
  },
  (table) => [
    primaryKey({
      name: 'email_counters_pk',
      columns: [table.emailDatabaseId, table.sendingId, table.dimension, table.value, table.day, table.step, table.wave, table.variant, table.stream, table.sendingKind, table.onTestConnection],
    }),
    // The Overview, the guard on a stream and the score: every sending of a range of days.
    index('email_counters_day_idx').on(table.emailDatabaseId, table.dimension, table.day),
  ],
);

/** EM-142, EM-064: that a contact received an issue, a campaign or a flow step, which outlives the message. */
export const emailRecipients = pgTable(
  'email_recipients',
  {
    contactId: text('contact_id')
      .notNull()
      .references(() => emailContacts.id, { onDelete: 'cascade' }),
    sendingId: text('sending_id').notNull(),
    step: text('step').notNull().default(''),
    sendingKind: emailSendingKindEnum('sending_kind').notNull(),
    listId: text('list_id'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.contactId, table.sendingId, table.step] }), index('email_recipients_sending_idx').on(table.sendingId, table.contactId)],
);

/**
 * EM-079, EM-153: the different people a key reached in a day (UTC). `purpose` is `message`,
 * `critical` or `automatic`. A person counts once a day; the hour of EM-153 reads `reached_at`,
 * the last time, so that a person reached again in another hour counts in that one. Rows are
 * deleted two days later.
 */
export const emailKeyReach = pgTable(
  'email_key_reach',
  {
    emailDatabaseId: databaseId(),
    day: date('day', { mode: 'string' }).notNull(),
    purpose: text('purpose').$type<'message' | 'critical' | 'automatic'>().notNull(),
    credentialId: text('credential_id').notNull(),
    addressHash: text('address_hash').notNull(),
    reachedAt: timestamp('reached_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.day, table.purpose, table.credentialId, table.addressHash] })],
);

/**
 * EM-035: when a confirmation left for an address whose contact is gone since, and whose messages no longer say
 * to whom they went: deleting a contact and making it again resets no limit. The keyed hash of the address and
 * nothing else, for a day.
 */
export const emailConfirmationsSent = pgTable(
  'email_confirmations_sent',
  {
    emailDatabaseId: databaseId(),
    addressHash: text('address_hash').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.addressHash, table.sentAt] })],
);

// --- Newsletters and campaigns ----------------------------------------------

/** EM-460 to EM-469. Its confirmation and its welcome message are its list's. */
export const emailNewsletters = pgTable(
  'email_newsletters',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    /** Its own list, which goes with it: the reference refuses the deletion of the list alone, and lets a database's through, as those of `email_stream_assignments`. */
    listId: text('list_id')
      .notNull()
      .references(() => emailLists.id),
    name: text('name').notNull(),
    /** Of `/n/{slug}`, unique in the deployment. */
    slug: text('slug').notNull(),
    description: text('description').notNull().default(''),
    /** Null: the default sender of the marketing stream. */
    senderId: text('sender_id').references(() => emailSenders.id, { onDelete: 'set null' }),
    /** Null: its sender's. */
    brandId: text('brand_id').references(() => emailBrands.id, { onDelete: 'set null' }),
    timezone: text('timezone').notNull(),
    defaultLanguage: text('default_language').notNull(),
    languages: text('languages').array().notNull().default(sql`'{}'::text[]`),
    /** The words of its pages, by canonical language tag. */
    words: jsonb('words').$type<Record<string, NewsletterWords>>().notNull().default({}),
    /** Each switch of EM-460, EM-468 and EM-469, by name. */
    pages: jsonb('pages').$type<Partial<NewsletterPages>>().notNull().default({}),
    /** EM-461, as hosted forms have it (FR-135). */
    embedding: embeddingEnum('embedding').notNull().default('anywhere'),
    embedOrigins: text('embed_origins').array().notNull().default(sql`'{}'::text[]`),
    /** EM-462, EM-463: what the form asks beside the address: the first name, the language, the consent to tracking. */
    asks: jsonb('asks').$type<Partial<NewsletterAsks>>().notNull().default({}),
    /** EM-474: whether its issues count toward the cap and wait for the end of the night. */
    frequencyCap: boolean('frequency_cap').notNull().default(false),
    quietHours: boolean('quiet_hours').notNull().default(false),
    revision: integer('revision').notNull().default(0),
    createdAt,
    updatedAt,
  },
  (table) => [
    uniqueIndex('email_newsletters_list_idx').on(table.listId),
    uniqueIndex('email_newsletters_slug_idx').on(table.slug),
    index('email_newsletters_db_idx').on(table.emailDatabaseId),
    index('email_newsletters_sender_idx').on(table.senderId),
    index('email_newsletters_brand_idx').on(table.brandId),
  ],
);

/** EM-460: an address a newsletter had, which redirects until another newsletter takes it. */
export const emailNewsletterSlugs = pgTable(
  'email_newsletter_slugs',
  {
    slug: text('slug').primaryKey(),
    newsletterId: text('newsletter_id')
      .notNull()
      .references(() => emailNewsletters.id, { onDelete: 'cascade' }),
    createdAt,
  },
  (table) => [index('email_newsletter_slugs_newsletter_idx').on(table.newsletterId)],
);

/**
 * EM-217, EM-453, EM-470 to EM-478, EM-600 to EM-619: issues and campaigns, told apart by `kind`. What a person edits
 * is `draft`; scheduling or sending copies it to `version` and freezes its content, and a worker reads the frozen side
 * alone. `state` is changed under a condition on the state it leaves.
 */
export const emailSendings = pgTable(
  'email_sendings',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    /** `issue` or `campaign`. */
    kind: emailSendingKindEnum('kind').notNull(),
    state: emailSendingStateEnum('state').notNull().default('draft'),
    /** The title of an issue. */
    name: text('name').notNull(),
    /** EM-606: the `utm_campaign` of a campaign. */
    key: text('key'),
    draft: jsonb('draft').$type<SendingDraft>().notNull(),
    revision: integer('revision').notNull().default(0),
    // --- Frozen when it is scheduled or sent (EM-472) ---
    version: jsonb('version').$type<SendingVersion>(),
    /** The revision of the draft it was copied from: another one now means changes that are not in it. */
    versionRevision: integer('version_revision'),
    contentVersionId: text('content_version_id'),
    stream: emailStreamEnum('stream'),
    listId: text('list_id'),
    /** EM-068: every segment the audience or an exclusion names. */
    segmentIds: text('segment_ids').array().notNull().default(sql`'{}'::text[]`),
    // --- Of an issue ---
    newsletterId: text('newsletter_id').references(() => emailNewsletters.id, { onDelete: 'cascade' }),
    /** Unique in its newsletter. */
    slug: text('slug'),
    public: boolean('public').notNull().default(true),
    /** What was published on the web alone, or corrected since: `pageOf` says when its page shows it, in place of what was sent. */
    web: jsonb('web').$type<{ title: string; content: Content }>(),
    webPublishedAt: time('web_published_at'),
    webCorrectedAt: time('web_corrected_at'),
    webRemovedAt: time('web_removed_at'),
    // --- When (EM-151): the instant that was shown, and what a person typed to choose it ---
    scheduledAt: time('scheduled_at'),
    /** `2027-03-28T02:30`. */
    scheduledLocal: text('scheduled_local'),
    scheduledTimezone: text('scheduled_timezone'),
    confirmedCount: integer('confirmed_count'),
    /** Whose act makes it leave (EM-153): turning key sending off holds what a key started. */
    startedByUserId: text('started_by_user_id'),
    startedByCredentialId: text('started_by_credential_id'),
    heldReason: text('held_reason').$type<HeldReason>(),
    heldAt: time('held_at'),
    /** What was found: the checks that failed, or the number confirmed and the present one. */
    heldDetails: jsonb('held_details').$type<HeldDetails>(),
    pausedBy: text('paused_by').$type<'person' | 'guard'>(),
    /** EM-604: when a person's pause ends by itself. Never the guard's. */
    pausedUntil: time('paused_until'),
    pausedFigures: jsonb('paused_figures').$type<GuardPause>(),
    // --- The audience as drawn (EM-604) ---
    /** What the draws hash with each contact (Email Campaigns A.1). */
    salt: text('salt'),
    /** Null until it is drawn. */
    audienceSize: integer('audience_size'),
    heldOut: integer('held_out').notNull().default(0),
    /** The last place of the test, those held out among them included: 0 without one, or when it rounds to nobody. A wave goes no further until there is a winner. */
    testSize: integer('test_size').notNull().default(0),
    /** How many were refused when it was drawn, by reason. */
    leftOut: jsonb('left_out').$type<Record<string, number>>().notNull().default({}),
    /** The last place that has its message: where a restart goes on. */
    stagedPlace: integer('staged_place').notNull().default(0),
    /** All of them have it. */
    stagedAt: time('staged_at'),
    // --- Waves (EM-610 to EM-616) ---
    /** The last place released. */
    releasedPlace: integer('released_place').notNull().default(0),
    nextWaveAt: time('next_wave_at'),
    // --- The test (EM-618, EM-619). `unclear`: the rule could not tell, and A was sent ---
    winner: text('winner').$type<'a' | 'b'>(),
    winnerBy: text('winner_by').$type<'person' | 'rule' | 'unclear'>(),
    winnerAt: time('winner_at'),
    /** EM-260: after a resume, the guard judges what was accepted since. */
    guardSince: time('guard_since'),
    /** EM-263: the imports and the domains to leave out of what follows it, of every pause of the guard. */
    guardCause: jsonb('guard_cause').$type<{ imports: string[]; domains: string[] }>(),
    /** EM-472: the draft that holds what was typed beside the version that left. It may be deleted since. */
    changesId: text('changes_id'),
    // --- The goal (EM-624 to EM-627): when it stops being read, and its figures from then on ---
    goalUntil: time('goal_until'),
    goalFigures: jsonb('goal_figures').$type<Record<string, unknown>>(),
    /** EM-627: when the last whole reading of a goal on a product event began. */
    goalRefreshedAt: time('goal_refreshed_at'),
    /** EM-218: the sending it follows, and whom of it. */
    followsId: text('follows_id'),
    followsWhat: text('follows_what').$type<'capped' | 'joined_since' | 'not_released' | 'not_received'>(),
    startedAt: time('started_at'),
    finishedAt: time('finished_at'),
    archivedAt: time('archived_at'),
    updatedByUserId: text('updated_by_user_id'),
    updatedByCredentialId: text('updated_by_credential_id'),
    createdAt,
    updatedAt,
  },
  (table) => [
    index('email_sendings_state_idx').on(table.emailDatabaseId, table.state),
    uniqueIndex('email_sendings_slug_idx').on(table.newsletterId, table.slug),
    // Read each second, by the runner for what is due and by the queue for what it passes over: whatever is not over, a stopped one included
    // until its last message is canceled. They are few, so that no other index is needed for a time that has come.
    index('email_sendings_open_idx').on(table.emailDatabaseId).where(sql`${table.finishedAt} is null and ${table.state} <> 'draft'`),
    check('email_sendings_kind', sql`${table.kind} in ('issue', 'campaign') and (${table.kind} = 'issue') = (${table.newsletterId} is not null)`),
    check('email_sendings_one_starter', sql`num_nonnulls(${table.startedByUserId}, ${table.startedByCredentialId}) <= 1`),
    check('email_sendings_one_actor', sql`num_nonnulls(${table.updatedByUserId}, ${table.updatedByCredentialId}) <= 1`),
  ],
);

/** EM-611 to EM-615: a wave from its release on. Its messages follow in batches, and `released_at` is when the last has left `pending`. */
export const emailWaves = pgTable(
  'email_waves',
  {
    sendingId: text('sending_id')
      .notNull()
      .references(() => emailSendings.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    /** The places it takes, both included. */
    fromPlace: integer('from_place').notNull(),
    toPlace: integer('to_place').notNull(),
    people: integer('people').notNull(),
    /** Both null: by itself. */
    releasedByUserId: text('released_by_user_id'),
    releasedByCredentialId: text('released_by_credential_id'),
    createdAt,
    releasedAt: time('released_at'),
    handedOverAt: time('handed_over_at'),
  },
  (table) => [
    primaryKey({ columns: [table.sendingId, table.number] }),
    check('email_waves_one_actor', sql`num_nonnulls(${table.releasedByUserId}, ${table.releasedByCredentialId}) <= 1`),
  ],
);

/** EM-604, EM-617, EM-626: everybody a sending was drawn for, once, those deleted since included and nobody any more. Somebody held out has a row here and no message. */
export const emailAudience = pgTable(
  'email_audience',
  {
    sendingId: text('sending_id')
      .notNull()
      .references(() => emailSendings.id, { onDelete: 'cascade' }),
    /** Without a foreign key: the row outlives its contact, or the two groups of a comparison would lose different people. What deletes a contact puts a mark in its place (`forgetAudience`). */
    contactId: text('contact_id').notNull(),
    /** The order of leaving, from 1. Those held out have one too: `waveEnd` turns a number of people into places. */
    place: integer('place').notNull(),
    heldOut: boolean('held_out').notNull().default(false),
    inTest: boolean('in_test').notNull().default(false),
    /** EM-151, EM-620: over the cap when they were drawn, and one more than the number confirmed allows: skipped, even if the cap has freed them by then. */
    capped: boolean('capped').notNull().default(false),
    /** `a` or `b`; null when there is one version, for who waits for the winner, and for who is held out. */
    variant: text('variant'),
    /** The edition they read. */
    language: text('language'),
    /** EM-626: the release of the wave their place falls in, held out or not. */
    startedAt: time('started_at'),
    goalReachedAt: time('goal_reached_at'),
    /** EM-627: whether they had a user ID when their time began. Decided then, held out or not, since an account opened after the message may be its effect. */
    knownByUserId: boolean('known_by_user_id').notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.sendingId, table.contactId] }),
    index('email_audience_place_idx').on(table.sendingId, table.place),
    index('email_audience_contact_idx').on(table.contactId),
  ],
);

/** EM-630, EM-631. A large table: so no foreign key to the contact either: what deletes a contact deletes them. */
export const emailCustomEvents = pgTable(
  'email_custom_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    emailDatabaseId: largeTableDatabaseId(),
    /** The caller's, which makes a repetition of no effect, or one made for it. */
    eventId: text('event_id').notNull(),
    contactId: text('contact_id').notNull(),
    name: text('name').notNull(),
    params: jsonb('params').$type<Record<string, string | number | boolean>>().notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('email_custom_events_event_idx').on(table.emailDatabaseId, table.eventId),
    index('email_custom_events_contact_idx').on(table.contactId, table.occurredAt),
    index('email_custom_events_recorded_idx').on(table.emailDatabaseId, table.recordedAt),
  ],
);

/** EM-630, EM-631: the event names of a database (at most 500), as `email_attribute_keys`. */
export const emailEventNames = pgTable(
  'email_event_names',
  {
    emailDatabaseId: databaseId(),
    name: text('name').notNull(),
    /** By parameter, the types seen: `string`, `number`, `boolean`. */
    params: jsonb('params').$type<Record<string, string[]>>().notNull().default({}),
    firstUsedAt: timestamp('first_used_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.emailDatabaseId, table.name] })],
);

/** EM-480, EM-481: what happened on the public pages, counted and never by whom. */
export const emailPageCounters = pgTable(
  'email_page_counters',
  {
    newsletterId: text('newsletter_id')
      .notNull()
      .references(() => emailNewsletters.id, { onDelete: 'cascade' }),
    /** Empty for a page of no issue. */
    issueId: text('issue_id').notNull().default(''),
    language: text('language').notNull(),
    /** The page that was opened, what was pressed, or, of a share, its channel: `share_x`. */
    placement: text('placement').notNull(),
    /** The referring host, or `ref`. */
    referrer: text('referrer').notNull().default(''),
    day: date('day', { mode: 'string' }).notNull(),
    views: integer('views').notNull().default(0),
    presses: integer('presses').notNull().default(0),
    buttonPresses: integer('button_presses').notNull().default(0),
    shares: integer('shares').notNull().default(0),
    signUps: integer('sign_ups').notNull().default(0),
    confirmed: integer('confirmed').notNull().default(0),
  },
  (table) => [primaryKey({ name: 'email_page_counters_pk', columns: [table.newsletterId, table.issueId, table.language, table.placement, table.referrer, table.day] })],
);

// --- Activity and webhooks --------------------------------------------------

/** EM-120: written by `recordEmailActivity` alone. Never an address. Kept for the life of the database. */
export const emailActivity = pgTable(
  'email_activity',
  {
    id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
    emailDatabaseId: databaseId(),
    /** `EmailActivityKind` of services/email/activity.ts: text, because every piece adds its own. */
    kind: text('kind').notNull(),
    actorUserId: text('actor_user_id'),
    actorCredentialId: text('actor_credential_id'),
    /** The ID of what was acted on, when there is one. */
    subjectId: text('subject_id'),
    /** Counts, names of settings and their values, before and after. */
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt,
  },
  (table) => [
    index('email_activity_db_idx').on(table.emailDatabaseId, table.id),
    check('email_activity_one_actor', sql`num_nonnulls(${table.actorUserId}, ${table.actorCredentialId}) <= 1`),
  ],
);

/** FD-034, EM-130 to EM-132. */
export const emailWebhookEndpoints = pgTable(
  'email_webhook_endpoints',
  {
    id: text('id').primaryKey(),
    emailDatabaseId: databaseId(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    /** Of EM-131, or `*`. */
    events: text('events').array().notNull(),
    /** EM-131: empty means no limit. */
    listIds: text('list_ids').array().notNull().default(sql`'{}'::text[]`),
    streams: text('streams').array().notNull().default(sql`'{}'::text[]`),
    labels: text('labels').array().notNull().default(sql`'{}'::text[]`),
    secretEncrypted: text('secret_encrypted').notNull(),
    secretHint: text('secret_hint').notNull(),
    /** FD-034: the old secret signs beside the new one for 24 hours. */
    previousSecretEncrypted: text('previous_secret_encrypted'),
    previousSecretUntil: time('previous_secret_until'),
    /** A person or a key paused it. */
    pausedAt: time('paused_at'),
    /** Failing for three days disabled it. */
    disabledAt: time('disabled_at'),
    /** The first failure since the last success, from which the three days run. */
    failingSince: time('failing_since'),
    lastDeliveryAt: time('last_delivery_at'),
    createdBy: text('created_by'),
    createdAt,
    updatedAt,
  },
  (table) => [index('email_webhook_endpoints_db_idx').on(table.emailDatabaseId)],
);

/**
 * FD-034: the queue and the log in one table. `id` is the `Inlet-Webhook-Id` of every attempt. Kept 30 days, and
 * emptied of an endpoint that is gone, by `forgetOldDeliveries`. It grows with the mail, so it has no foreign key,
 * whose check would cost each insert a read and a lock, and no index that is not read.
 */
export const emailWebhookDeliveries = pgTable(
  'email_webhook_deliveries',
  {
    id: text('id').primaryKey(),
    endpointId: text('endpoint_id').notNull(),
    event: text('event').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    /** Carries the address and the user ID (EM-132): an erasure deletes the row, which `address_hash` finds. */
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    contactId: text('contact_id'),
    /** EM-145, EM-057: of the address in `data`; null when there is none. */
    addressHash: text('address_hash'),
    status: deliveryStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    /** The epoch: a person asked for it, so it goes first, and even while the endpoint is paused. */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: time('last_attempt_at'),
    responseStatus: integer('response_status'),
    durationMs: integer('duration_ms'),
    /** The first 500 characters of the answer, or why there was none. */
    responseText: text('response_text'),
    createdAt,
  },
  (table) => [
    index('email_webhook_deliveries_due_idx').on(table.endpointId, table.nextAttemptAt).where(sql`${table.status} = 'pending'`),
    index('email_webhook_deliveries_endpoint_idx').on(table.endpointId, table.createdAt),
    index('email_webhook_deliveries_failed_idx').on(table.endpointId, table.createdAt).where(sql`${table.status} = 'failed'`),
    index('email_webhook_deliveries_address_idx').using('hash', table.addressHash).where(sql`${table.addressHash} is not null`),
  ],
);

export type EmailDatabaseRow = typeof emailDatabases.$inferSelect;
export type EmailContactRow = typeof emailContacts.$inferSelect;
export type EmailListRow = typeof emailLists.$inferSelect;
export type EmailSubscriptionRow = typeof emailSubscriptions.$inferSelect;
export type EmailSuppressionRow = typeof emailSuppressions.$inferSelect;
export type EmailImportRow = typeof emailImports.$inferSelect;
export type EmailSegmentRow = typeof emailSegments.$inferSelect;
export type EmailMediaRow = typeof emailMedia.$inferSelect;
export type EmailBrandRow = typeof emailBrands.$inferSelect;
export type EmailTemplateRow = typeof emailTemplates.$inferSelect;
export type EmailTemplateVersionRow = typeof emailTemplateVersions.$inferSelect;
export type EmailContentVersionRow = typeof emailContentVersions.$inferSelect;
export type EmailLinkRow = typeof emailLinks.$inferSelect;
export type EmailConnectionRow = typeof emailConnections.$inferSelect;
export type EmailSenderRow = typeof emailSenders.$inferSelect;
export type EmailStreamAssignmentRow = typeof emailStreamAssignments.$inferSelect;
export type EmailDomainRow = typeof emailDomains.$inferSelect;
export type EmailReceivingDomainRow = typeof emailReceivingDomains.$inferSelect;
export type EmailInboundMailRow = typeof emailInboundMail.$inferSelect;
export type EmailWarmupRow = typeof emailWarmups.$inferSelect;
export type EmailIncidentRow = typeof emailIncidents.$inferSelect;
export type EmailMessageRow = typeof emailMessages.$inferSelect;
export type EmailSendBatchRow = typeof emailSendBatches.$inferSelect;
export type EmailMessageEventRow = typeof emailMessageEvents.$inferSelect;
export type EmailProviderEventRow = typeof emailProviderEvents.$inferSelect;
export type EmailNewsletterRow = typeof emailNewsletters.$inferSelect;
export type EmailSendingRow = typeof emailSendings.$inferSelect;
export type EmailWaveRow = typeof emailWaves.$inferSelect;
export type EmailAudienceRow = typeof emailAudience.$inferSelect;
export type EmailCustomEventRow = typeof emailCustomEvents.$inferSelect;
export type EmailActivityRow = typeof emailActivity.$inferSelect;
export type EmailWebhookEndpointRow = typeof emailWebhookEndpoints.$inferSelect;
export type EmailWebhookDeliveryRow = typeof emailWebhookDeliveries.$inferSelect;
