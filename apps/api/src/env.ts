import { z } from 'zod';
import { ANALYTICS_DEFAULTS as A, CONFIG_DEFAULTS as C, DEFAULT_SLACK_WEBHOOK_ORIGIN } from '@inlet/shared';
import { domainToAscii, isWebhookAddress } from '@inlet/shared/email';
import { parseEncryptionKeys, type EncryptionKeys } from './lib/secrets.js';

/**
 * Deployment configuration (PRD section 12.6).
 *
 * Everything that differs between the bundled Docker stack and an external
 * PostgreSQL or S3 provider is an environment variable, so switching providers is a
 * configuration change with no code change.
 *
 * Product limits are *not* here: they live in @inlet/shared/limits because they are
 * part of the API contract. The exception is `OPERATOR_LIMITS` below (Foundations
 * FD-032): collection rate limits and retention bounds the deployment operator may
 * override, within hard limits, and platform users still cannot.
 */

const bool = z
  .string()
  .transform((value) => ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase()));

/**
 * A ClickHouse address (UX Analytics 9.4, Foundations FD-009): unset or empty means none.
 * The database is INLET_CLICKHOUSE_DATABASE, never the URL's path, so one address can serve
 * the test and end-to-end databases and there is one place that names it.
 */
// URL.parse, not `new URL`: the refinements run even when `.url()` has already failed, and
// the TypeError `new URL` throws would crash startup printing the whole URL, password included.
const clickhouseUrl = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .url()
    .refine((value) => ['http:', 'https:'].includes(URL.parse(value)?.protocol ?? ''), 'must be an http or https URL')
    .refine((value) => ['', '/'].includes(URL.parse(value)?.pathname ?? ''), 'must not name a database; set INLET_CLICKHOUSE_DATABASE instead')
    .optional(),
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  INLET_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  INLET_HOST: z.string().default('0.0.0.0'),
  INLET_PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  /** Absolute base URL of this deployment. Used to build stable attachment URLs. */
  INLET_PUBLIC_URL: z.string().url().default('http://localhost:3000'),

  INLET_DATABASE_URL: z.string().min(1),
  /** Run pending migrations at startup. On for the bundled single-container deployment. */
  INLET_MIGRATE_ON_START: bool.default(true),

  /** FR-001B: the first Admin account, provisioned at first start. */
  INLET_ADMIN_EMAIL: z.string().min(3).optional(),
  INLET_ADMIN_PASSWORD: z.string().min(12).optional(),
  INLET_ADMIN_NAME: z.string().min(1).default('Admin'),

  /** Signs the session cookie. Rotating it invalidates every existing session. */
  INLET_SESSION_SECRET: z.string().min(32),
  INLET_SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  /**
   * FR-062C, section 12.1: which reverse proxies may set X-Forwarded-For.
   * Accepts "false" (trust nothing), a hop count, or a comma-separated list of IPs
   * and CIDRs. Defaults to trusting nothing, which is correct for a direct listener.
   */
  INLET_TRUSTED_PROXIES: z.string().default('false'),

  INLET_S3_ENDPOINT: z.string().url().optional(),
  INLET_S3_REGION: z.string().default('us-east-1'),
  INLET_S3_BUCKET: z.string().min(1).default('inlet'),
  INLET_S3_ACCESS_KEY_ID: z.string().min(1),
  INLET_S3_SECRET_ACCESS_KEY: z.string().min(1),
  /** RustFS and most self-hosted gateways need path-style addressing. */
  INLET_S3_FORCE_PATH_STYLE: bool.default(true),
  /** Create the bucket at startup when it is missing. Off for managed buckets. */
  INLET_S3_CREATE_BUCKET: bool.default(true),

  /**
   * FR-092: how long an intent authorizes uploads and one finalization. Short by
   * design; it bounds a single respondent's form session, not the storage lifetime
   * of pending bytes.
   */
  INLET_INTENT_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),

  /**
   * The object-storage lifecycle rule that expires unreferenced uploads (FR-067,
   * section 12.3). S3 lifecycle granularity is one day, so this is the floor.
   */
  INLET_PENDING_UPLOAD_EXPIRY_DAYS: z.coerce.number().int().min(1).max(30).default(1),

  /**
   * Malware scanning of uploads (PRD section 21.2). Unset disables it; a ClamAV
   * clamd host and port enable it.
   */
  INLET_CLAMAV_HOST: z.string().optional(),
  INLET_CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  /**
   * Whether an unreachable scanner blocks uploads. Off by default, so a scanner
   * outage degrades to "accepted and recorded as unscanned" rather than stopping the
   * product from collecting feedback. A deployment that would rather refuse the
   * upload sets this.
   */
  INLET_MALWARE_SCAN_REQUIRED: bool.default(false),

  /**
   * Which origins a Slack notification may be POSTed to (FR-157).
   *
   * An exact-origin allowlist is the whole answer to server-side request forgery for
   * this feature rather than a mitigation of it: an operator-supplied URL whose origin
   * is not on this list never receives a request, so there is no private-address
   * denylist to get wrong and no DNS-rebinding window to close.
   *
   * Configurable rather than hard-coded so a deployment can target a Slack-compatible
   * relay deliberately, and so the tests can point at a local fake. Widening it is a
   * deliberate act with a stated cost: every origin here is somewhere this server can be
   * made to send a request.
   */
  INLET_SLACK_WEBHOOK_ORIGINS: z.string().default(DEFAULT_SLACK_WEBHOOK_ORIGIN),

  /**
   * Which origins an outbound webhook may be posted to (FD-034): the same rule as for Slack, and none by default, so
   * that no project can make this server send anything anywhere until its operator says where. A name on
   * the list may resolve to a private address: listing it is what allows that.
   */
  INLET_WEBHOOK_ORIGINS: z.string().default(''),

  /**
   * The analytics event store (UX Analytics 9.4). Unset means none: analytics is off and
   * everything else runs unchanged (FD-009). The URL carries the credentials of the user
   * that writes — inserts, deletes and the migrations' DDL — as
   * `http://user:password@host:8123`.
   */
  INLET_CLICKHOUSE_URL: clickhouseUrl,
  /**
   * A read-only user for analytics queries (UX Analytics 9.5, "reading as a read-only user
   * and writing as another"). Unset, reads use the writer's credentials with `readonly = 2`
   * sent on every read, which the server enforces just the same, and startup says so.
   */
  INLET_CLICKHOUSE_READ_URL: clickhouseUrl,
  /** Created by the migrations when missing. */
  INLET_CLICKHOUSE_DATABASE: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'must be a plain identifier')
    .default('inlet'),

  /**
   * EM-280: whether an Admin may let an SES connection use the AWS identity of this server, such as the
   * role of its instance, in place of an access key of their own. Off by default: that identity
   * belongs to the deployment, and may do more than send mail.
   */
  INLET_EMAIL_AWS_AMBIENT: bool.default(false),

  /**
   * EM-246: the host names, separated by commas, that an email database may use for its links, pages and images in place of
   * INLET_PUBLIC_URL. The reverse proxy must bring each here. On these hosts Inlet answers those addresses and nothing else.
   */
  INLET_EMAIL_LINK_DOMAINS: z.string().default(''),

  /**
   * Email PRD section 11: set to a new label, such as the date, before starting on a database restored from a backup.
   * No message and no outbound webhook of an email database leaves until an Admin releases it for that label.
   */
  INLET_EMAIL_HOLD: z.string().trim().regex(/^[\w.:-]{0,64}$/, 'must be a short label such as 2026-12-24, of letters, digits and . : _ -').default(''),

  /**
   * UX Analytics AN-033, Foundations §12.1, FD-032: the header in which a trusted reverse
   * proxy reports the client's country, such as Cloudflare's `CF-IPCountry`. Honoured only
   * for a request whose address was resolved through a proxy INLET_TRUSTED_PROXIES names.
   * Empty: the bundled IP-to-country database alone.
   */
  INLET_COUNTRY_HEADER: z.string().default(''),
  /**
   * AN-033: a DB-IP Lite (or MaxMind-format) country database. Empty means the one bundled
   * with the platform, `apps/api/ip-country/dbip-country-lite.mmdb`, which the Docker image
   * fetches at build and `npm run services:up` fetches for development.
   */
  INLET_IP_COUNTRY_DB: z.string().default(''),

  /**
   * Foundations FD-035: encrypts the credentials of outside services in PostgreSQL. One base64
   * key of 32 random bytes, or the new and the old one separated by a comma while rotating.
   * Unset, Inlet runs and refuses to store such a credential. Read through `env.encryptionKeys`.
   */
  INLET_ENCRYPTION_KEY: z.string().default(''),

  /** Directory holding the built management interface. Empty disables SPA serving. */
  INLET_WEB_DIST: z.string().default(''),

  /**
   * Test-only escape hatch for the security rate limits. Honored only when
   * NODE_ENV is "test", so FR-088's non-configurable guarantee holds in production.
   */
  INLET_DISABLE_RATE_LIMITS: bool.default(false),
});

/** FR-088: requests a minute of one key, or of one address without a key, on every route that has no limit of its own. */
export const PLATFORM_CEILING = 1_000;

/**
 * Foundations FD-032: what the deployment operator may override, and the hard limits
 * outside which a value is refused at startup. `docs/DEPLOYMENT.md` renders this table;
 * change one and change the other.
 *
 * The feedback limits apply to the API collection routes and the hosted form routes
 * alike, because they are the same four operations reached two ways.
 */
export const OPERATOR_LIMITS = {
  crashPerKeyFiveMinutes: { env: 'INLET_LIMIT_CRASH_PER_KEY_5M', default: 300, min: 10, max: 100_000 },
  crashPerKeyHour: { env: 'INLET_LIMIT_CRASH_PER_KEY_HOUR', default: 2_000, min: 10, max: 1_000_000 },
  crashPerFingerprintBurst: { env: 'INLET_LIMIT_CRASH_PER_FINGERPRINT_BURST', default: 10, min: 1, max: 10_000 },
  crashPerFingerprintIntervalSeconds: { env: 'INLET_LIMIT_CRASH_PER_FINGERPRINT_INTERVAL_S', default: 60, min: 1, max: 3_600 },
  feedbackFormReadsPerFiveMinutes: { env: 'INLET_LIMIT_FEEDBACK_FORM_PER_5M', default: 600, min: 10, max: 100_000 },
  feedbackIntentsPerHour: { env: 'INLET_LIMIT_FEEDBACK_INTENTS_PER_HOUR', default: 60, min: 1, max: 100_000 },
  feedbackUploadsPerHour: { env: 'INLET_LIMIT_FEEDBACK_UPLOADS_PER_HOUR', default: 120, min: 1, max: 100_000 },
  feedbackSubmitsPerHour: { env: 'INLET_LIMIT_FEEDBACK_SUBMITS_PER_HOUR', default: 60, min: 1, max: 100_000 },
  hostedPerSlugPerHour: { env: 'INLET_LIMIT_HOSTED_PER_FORM_PER_HOUR', default: 600, min: 10, max: 1_000_000 },
  crashRetentionReportsMin: { env: 'INLET_CRASH_RETENTION_REPORTS_MIN', default: 1_000, min: 100, max: 1_000_000 },
  crashRetentionReportsMax: { env: 'INLET_CRASH_RETENTION_REPORTS_MAX', default: 100_000, min: 100, max: 1_000_000 },
  crashRetentionReportsDefault: { env: 'INLET_CRASH_RETENTION_REPORTS_DEFAULT', default: 10_000, min: 100, max: 1_000_000 },
  crashRetentionDaysMin: { env: 'INLET_CRASH_RETENTION_DAYS_MIN', default: 7, min: 1, max: 3_650 },
  crashRetentionDaysMax: { env: 'INLET_CRASH_RETENTION_DAYS_MAX', default: 365, min: 1, max: 3_650 },
  crashRetentionDaysDefault: { env: 'INLET_CRASH_RETENTION_DAYS_DEFAULT', default: 90, min: 1, max: 3_650 },

  // --- UX Analytics (section 14's defaults; DECISIONS 33.2 justifies each hard limit) ---
  /** AN-001: each database adds about 57 weekly partitions at 13 months; 175 keeps a deployment near 10,000. */
  analyticsDatabasesMax: { env: 'INLET_ANALYTICS_DATABASES_MAX', default: A.databasesPerDeployment, min: 1, max: 175 },
  /** AN-021: distinct event names per database, at most 5,000 by the PRD. */
  analyticsEventNamesMax: { env: 'INLET_ANALYTICS_EVENT_NAMES_MAX', default: A.eventNameLimit, min: 10, max: A.eventNameLimitMax },
  analyticsNewEventNamesPerHour: { env: 'INLET_ANALYTICS_NEW_EVENT_NAMES_PER_HOUR', default: A.newEventNamesPerHour, min: 1, max: A.eventNameLimitMax },
  /** AN-022. */
  analyticsParamKeysPerEvent: { env: 'INLET_ANALYTICS_PARAM_KEYS_PER_EVENT', default: A.paramKeysPerEventName, min: 1, max: 1_000 },
  analyticsCategoriesPerEvent: { env: 'INLET_ANALYTICS_CATEGORIES_PER_EVENT', default: A.categoriesPerEventName, min: 1, max: 100 },
  /** AN-160: the storage settings' defaults and bounds. The operator sets the defaults too. */
  analyticsMaxAgeDaysMin: { env: 'INLET_ANALYTICS_MAX_AGE_DAYS_MIN', default: A.maxAgeDaysMin, min: 7, max: 3_650 },
  analyticsMaxAgeDaysMax: { env: 'INLET_ANALYTICS_MAX_AGE_DAYS_MAX', default: A.maxAgeDaysMax, min: 7, max: 3_650 },
  analyticsMaxAgeDaysDefault: { env: 'INLET_ANALYTICS_MAX_AGE_DAYS_DEFAULT', default: A.maxAgeDays, min: 7, max: 3_650 },
  // Above 2^31, below 2^53: parsed exactly as a JavaScript number and stored as a bigint.
  analyticsMaxEventsMin: { env: 'INLET_ANALYTICS_MAX_EVENTS_MIN', default: A.maxEventsMin, min: 10_000, max: 1_000_000_000_000 },
  analyticsMaxEventsMax: { env: 'INLET_ANALYTICS_MAX_EVENTS_MAX', default: A.maxEventsMax, min: 10_000, max: 1_000_000_000_000 },
  analyticsMaxEventsDefault: { env: 'INLET_ANALYTICS_MAX_EVENTS_DEFAULT', default: A.maxEvents, min: 10_000, max: 1_000_000_000_000 },
  analyticsLatenessDaysMin: { env: 'INLET_ANALYTICS_LATENESS_DAYS_MIN', default: A.latenessDaysMin, min: 1, max: 365 },
  analyticsLatenessDaysMax: { env: 'INLET_ANALYTICS_LATENESS_DAYS_MAX', default: A.latenessDaysMax, min: 1, max: 365 },
  analyticsLatenessDaysDefault: { env: 'INLET_ANALYTICS_LATENESS_DAYS_DEFAULT', default: A.latenessDays, min: 1, max: 365 },
  /** AN-020: ingest, counted in events. */
  analyticsPerKeyFiveMinutes: { env: 'INLET_LIMIT_ANALYTICS_PER_KEY_5M', default: A.perCredentialPerFiveMinutes, min: 1_000, max: 100_000_000 },
  analyticsPerKeyHour: { env: 'INLET_LIMIT_ANALYTICS_PER_KEY_HOUR', default: A.perCredentialPerHour, min: 1_000, max: 1_000_000_000 },
  analyticsPerInstallationFiveMinutes: { env: 'INLET_LIMIT_ANALYTICS_PER_INSTALLATION_5M', default: A.perInstallationPerFiveMinutes, min: 10, max: 1_000_000 },
  analyticsPerAddressPerMinute: { env: 'INLET_LIMIT_ANALYTICS_PER_ADDRESS_PER_MINUTE', default: A.perAddressRequestsPerMinute, min: 60, max: 1_000_000 },
  /** AN-205, section 9.5. At least two, because one is kept for signed-in users. */
  analyticsQuerySlots: { env: 'INLET_ANALYTICS_QUERY_SLOTS', default: A.querySlots, min: 2, max: 64 },
  analyticsQueryTimeSeconds: { env: 'INLET_ANALYTICS_QUERY_TIME_S', default: A.queryTimeSeconds, min: 1, max: 600 },
  analyticsFunnelTrendTimeSeconds: { env: 'INLET_ANALYTICS_FUNNEL_TREND_TIME_S', default: A.funnelTrendTimeSeconds, min: 1, max: 3_600 },
  /**
   * Section 9.5: sized for the Small host, whose ClickHouse is capped at about 3 GB. Three
   * slots at 768 MiB hold 2.25 GiB, leaving the rest to inserts and merges.
   */
  analyticsQueryMemoryBytes: { env: 'INLET_ANALYTICS_QUERY_MEMORY_BYTES', default: 805_306_368, min: 67_108_864, max: 1_099_511_627_776 },
  /**
   * Section 9.5: half the cores per query. 0, the default, means exactly that: half of what
   * the event store reports as its own `max_threads`, resolved by the query layer, since the
   * API cannot know the cores of a ClickHouse on another host.
   */
  analyticsQueryThreads: { env: 'INLET_ANALYTICS_QUERY_THREADS', default: 0, min: 0, max: 256 },
  /** AN-184: the bound within which erased events leave the event store's files. The operator may only shorten it. */
  analyticsErasureFileRemovalDays: { env: 'INLET_ANALYTICS_ERASURE_BOUND_DAYS', default: A.erasureFileRemovalDays, min: 1, max: A.erasureFileRemovalDays },

  /** Experiments EX-004, per analytics database: each one running costs the hourly pass its statements. */
  analyticsExperimentsMax: { env: 'INLET_ANALYTICS_EXPERIMENTS_MAX', default: 500, min: 1, max: 10_000 },
  analyticsExperimentsRunningMax: { env: 'INLET_ANALYTICS_EXPERIMENTS_RUNNING_MAX', default: 20, min: 1, max: 200 },

  // --- Remote Config (section 14's defaults; DECISIONS 34.2 justifies each hard limit) ---
  /**
   * RC-002: the refresh interval's bounds and the default a new database starts at, in
   * minutes. One minute to one week: shorter would make every installation a steady load,
   * longer would leave a kill switch that is not live unapplied for days.
   */
  configRefreshMinutesMin: { env: 'INLET_CONFIG_REFRESH_MINUTES_MIN', default: C.refreshIntervalMinutesMin, min: 1, max: 10_080 },
  configRefreshMinutesMax: { env: 'INLET_CONFIG_REFRESH_MINUTES_MAX', default: C.refreshIntervalMinutesMax, min: 1, max: 10_080 },
  configRefreshMinutesDefault: { env: 'INLET_CONFIG_REFRESH_MINUTES_DEFAULT', default: C.refreshIntervalMinutes, min: 1, max: 10_080 },
  /** RC-046, FR-088: the fetch, counted in requests. Piece 5 applies them. */
  configFetchPerKeyFiveMinutes: { env: 'INLET_LIMIT_CONFIG_PER_KEY_5M', default: 900_000, min: 1_000, max: 100_000_000 },
  configFetchPerKeyHour: { env: 'INLET_LIMIT_CONFIG_PER_KEY_HOUR', default: 9_000_000, min: 1_000, max: 1_000_000_000 },
  configFetchPerInstallationFiveMinutes: { env: 'INLET_LIMIT_CONFIG_PER_INSTALLATION_5M', default: 30, min: 5, max: 100_000 },
  configFetchPerAddressPerMinute: { env: 'INLET_LIMIT_CONFIG_PER_ADDRESS_PER_MINUTE', default: 6_000, min: 60, max: 1_000_000 },

  // --- Email (Email PRD section 14's defaults; DECISIONS 37.2 justifies each hard limit) ---
  /** EM-007: what one email database holds. Newsletters apply from Release 11, active flows from Release 12. */
  emailContactsMax: { env: 'INLET_EMAIL_CONTACTS_MAX', default: 1_000_000, min: 100, max: 10_000_000 },
  emailListsMax: { env: 'INLET_EMAIL_LISTS_MAX', default: 100, min: 1, max: 1_000 },
  emailSegmentsMax: { env: 'INLET_EMAIL_SEGMENTS_MAX', default: 200, min: 1, max: 2_000 },
  emailNewslettersMax: { env: 'INLET_EMAIL_NEWSLETTERS_MAX', default: 50, min: 1, max: 1_000 },
  emailActiveFlowsMax: { env: 'INLET_EMAIL_ACTIVE_FLOWS_MAX', default: 100, min: 1, max: 1_000 },
  emailDomainsMax: { env: 'INLET_EMAIL_DOMAINS_MAX', default: 100, min: 1, max: 1_000 },
  /** EM-079: the transactional route, per credential. */
  emailSendPerKeyMinute: { env: 'INLET_LIMIT_EMAIL_SEND_PER_KEY_MINUTE', default: 600, min: 10, max: 100_000 },
  emailSendPerKeyHour: { env: 'INLET_LIMIT_EMAIL_SEND_PER_KEY_HOUR', default: 20_000, min: 10, max: 1_000_000 },
  /** EM-079: different addresses a key reaches in a day, and further ones by critical messages. The default holds until an Admin raises it, to MAX at most. */
  emailKeyAddressesPerDayDefault: { env: 'INLET_EMAIL_KEY_ADDRESSES_PER_DAY_DEFAULT', default: 10_000, min: 1, max: 10_000_000 },
  emailKeyAddressesPerDayMax: { env: 'INLET_EMAIL_KEY_ADDRESSES_PER_DAY_MAX', default: 1_000_000, min: 1, max: 10_000_000 },
  emailKeyCriticalAddressesPerDayDefault: { env: 'INLET_EMAIL_KEY_CRITICAL_ADDRESSES_PER_DAY_DEFAULT', default: 2_000, min: 1, max: 10_000_000 },
  emailKeyCriticalAddressesPerDayMax: { env: 'INLET_EMAIL_KEY_CRITICAL_ADDRESSES_PER_DAY_MAX', default: 1_000_000, min: 1, max: 10_000_000 },
  /** EM-153: people who receive an automatic message because of a key's calls. */
  emailAutomaticPerHourDefault: { env: 'INLET_EMAIL_AUTOMATIC_PER_HOUR_DEFAULT', default: 100, min: 1, max: 1_000_000 },
  emailAutomaticPerHourMax: { env: 'INLET_EMAIL_AUTOMATIC_PER_HOUR_MAX', default: 100_000, min: 1, max: 1_000_000 },
  emailAutomaticPerDayDefault: { env: 'INLET_EMAIL_AUTOMATIC_PER_DAY_DEFAULT', default: 500, min: 1, max: 10_000_000 },
  emailAutomaticPerDayMax: { env: 'INLET_EMAIL_AUTOMATIC_PER_DAY_MAX', default: 1_000_000, min: 1, max: 10_000_000 },
  /** EM-140. Ten years at most, as the other types' retention. */
  emailMessageMonthsMin: { env: 'INLET_EMAIL_MESSAGE_MONTHS_MIN', default: 1, min: 1, max: 120 },
  emailMessageMonthsMax: { env: 'INLET_EMAIL_MESSAGE_MONTHS_MAX', default: 60, min: 1, max: 120 },
  emailMessageMonthsDefault: { env: 'INLET_EMAIL_MESSAGE_MONTHS_DEFAULT', default: 13, min: 1, max: 120 },
  emailContentDaysMin: { env: 'INLET_EMAIL_CONTENT_DAYS_MIN', default: 0, min: 0, max: 3_650 },
  emailContentDaysMax: { env: 'INLET_EMAIL_CONTENT_DAYS_MAX', default: 365, min: 0, max: 3_650 },
  emailContentDaysDefault: { env: 'INLET_EMAIL_CONTENT_DAYS_DEFAULT', default: 30, min: 0, max: 3_650 },
  emailEventDaysMin: { env: 'INLET_EMAIL_EVENT_DAYS_MIN', default: 30, min: 7, max: 3_650 },
  emailEventDaysMax: { env: 'INLET_EMAIL_EVENT_DAYS_MAX', default: 395, min: 7, max: 3_650 },
  emailEventDaysDefault: { env: 'INLET_EMAIL_EVENT_DAYS_DEFAULT', default: 90, min: 7, max: 3_650 },
  /** EM-105, EM-140: how long the event store keeps its copy of the events, for every email database. */
  emailEventStoreDays: { env: 'INLET_EMAIL_EVENT_STORE_DAYS', default: 395, min: 30, max: 3_650 },
  /** Email PRD 7.1 and 14: the public pages. Per address only behind a trusted proxy. */
  emailPublicSubscribePerMinute: { env: 'INLET_LIMIT_EMAIL_SUBSCRIBE_PER_ADDRESS_PER_MINUTE', default: 10, min: 1, max: 100_000 },
  emailPublicPreferencesPerMinute: { env: 'INLET_LIMIT_EMAIL_PREFERENCES_PER_ADDRESS_PER_MINUTE', default: 60, min: 1, max: 100_000 },
  emailPublicFailuresPerMinute: { env: 'INLET_LIMIT_EMAIL_FAILURES_PER_MINUTE', default: 60, min: 1, max: 100_000 },
  /** Past these, clicks and opens are counted together and not stored one by one; nothing is refused. */
  emailTrackedPerMessageMinute: { env: 'INLET_LIMIT_EMAIL_EVENTS_PER_MESSAGE_PER_MINUTE', default: 60, min: 1, max: 100_000 },
  emailTrackedPerLinkMinute: { env: 'INLET_LIMIT_EMAIL_EVENTS_PER_LINK_PER_MINUTE', default: 6_000, min: 60, max: 10_000_000 },

  // --- Customer Support ---
  /** SU-005: what one support database holds; entries are per conversation. */
  supportConversationsMax: { env: 'INLET_SUPPORT_CONVERSATIONS_MAX', default: 1_000_000, min: 1_000, max: 10_000_000 },
  supportEntriesMax: { env: 'INLET_SUPPORT_ENTRIES_MAX', default: 2_000, min: 100, max: 20_000 },
  supportTagsMax: { env: 'INLET_SUPPORT_TAGS_MAX', default: 200, min: 10, max: 2_000 },
  supportSavedRepliesMax: { env: 'INLET_SUPPORT_SAVED_REPLIES_MAX', default: 500, min: 10, max: 5_000 },
  supportBlocksMax: { env: 'INLET_SUPPORT_BLOCKS_MAX', default: 1_000, min: 10, max: 100_000 },
  supportAddressesMax: { env: 'INLET_SUPPORT_ADDRESSES_MAX', default: 10, min: 1, max: 100 },
  /** SU-041: the client routes, per person (a device or a verified user ID). */
  supportOpensPerHour: { env: 'INLET_LIMIT_SUPPORT_OPENS_PER_HOUR', default: 5, min: 1, max: 1_000 },
  supportMessagesPerFiveMinutes: { env: 'INLET_LIMIT_SUPPORT_MESSAGES_PER_5M', default: 30, min: 1, max: 10_000 },
  supportUploadsPerHour: { env: 'INLET_LIMIT_SUPPORT_UPLOADS_PER_HOUR', default: 20, min: 1, max: 10_000 },
  /** At least what one conversation shown asks: every five seconds. */
  supportReadsPerMinute: { env: 'INLET_LIMIT_SUPPORT_READS_PER_MINUTE', default: 60, min: 12, max: 6_000 },
  supportPerAddressPerMinute: { env: 'INLET_LIMIT_SUPPORT_PER_ADDRESS_PER_MINUTE', default: 600, min: 60, max: 1_000_000 },
  /** SU-041: what comes without a user token, everybody together. Beyond them a conversation is held, never refused; an image is refused. */
  supportAnonymousOpensPerHour: { env: 'INLET_LIMIT_SUPPORT_ANONYMOUS_OPENS_PER_HOUR', default: 100, min: 1, max: 100_000 },
  supportAnonymousOpensPerAddressPerHour: { env: 'INLET_LIMIT_SUPPORT_ANONYMOUS_OPENS_PER_ADDRESS_PER_HOUR', default: 10, min: 1, max: 10_000 },
  supportAnonymousImagesPerHour: { env: 'INLET_LIMIT_SUPPORT_ANONYMOUS_IMAGES_PER_HOUR', default: 300, min: 1, max: 100_000 },
  supportHeldMax: { env: 'INLET_LIMIT_SUPPORT_HELD', default: 10_000, min: 100, max: 1_000_000 },
  /** SU-063: what arrives by email. Beyond them nothing is refused nor lost: it goes in Filtered, and in a conversation that exists its files are left out. */
  supportMailPerHour: { env: 'INLET_LIMIT_SUPPORT_MAIL_PER_HOUR', default: 1_000, min: 10, max: 1_000_000 },
  supportMailMegabytesPerDay: { env: 'INLET_LIMIT_SUPPORT_MAIL_MB_PER_DAY', default: 1_000, min: 50, max: 1_000_000 },
  supportMailOpensPerAddressPerHour: { env: 'INLET_LIMIT_SUPPORT_MAIL_OPENS_PER_ADDRESS_PER_HOUR', default: 20, min: 1, max: 10_000 },
  /** SU-140. */
  supportRetentionMonthsMin: { env: 'INLET_SUPPORT_RETENTION_MONTHS_MIN', default: 1, min: 1, max: 120 },
  supportRetentionMonthsMax: { env: 'INLET_SUPPORT_RETENTION_MONTHS_MAX', default: 120, min: 1, max: 600 },
} as const;

/** The days in a number of average months: 1 is 30, 13 are 395. How EM-140's months and days compare. */
export const daysInMonths = (months: number): number => Math.floor((months * 365) / 12);

/** The fewest days that so many months of the calendar in a row may have: 1 has 28, 2 have 59, 3 have 89. What is deleted by the calendar is there for as long, and no longer. */
export const leastDaysInMonths = (months: number): number => Math.min(...Array.from({ length: 12 }, (_, from) => (Date.UTC(2026, from + months, 1) - Date.UTC(2026, from, 1)) / 86_400_000));

export type OperatorLimits = { -readonly [K in keyof typeof OPERATOR_LIMITS]: number };

/** The values of `OPERATOR_LIMITS`, from the environment or their defaults. Throws on a value outside its hard limits. */
export function parseOperatorLimits(source: NodeJS.ProcessEnv): OperatorLimits {
  const out = {} as OperatorLimits;
  const problems: string[] = [];
  for (const [key, spec] of Object.entries(OPERATOR_LIMITS) as [keyof OperatorLimits, (typeof OPERATOR_LIMITS)[keyof OperatorLimits]][]) {
    const raw = source[spec.env]?.trim();
    if (raw === undefined || raw === '') {
      out[key] = spec.default;
      continue;
    }
    const value = Number(raw);
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      problems.push(`  ${spec.env}: must be an integer from ${spec.min} to ${spec.max}; got "${raw}"`);
      continue;
    }
    out[key] = value;
  }
  for (const [prefix, min, def, max] of [
    ['INLET_CRASH_RETENTION_REPORTS', out.crashRetentionReportsMin, out.crashRetentionReportsDefault, out.crashRetentionReportsMax],
    ['INLET_CRASH_RETENTION_DAYS', out.crashRetentionDaysMin, out.crashRetentionDaysDefault, out.crashRetentionDaysMax],
    ['INLET_ANALYTICS_MAX_AGE_DAYS', out.analyticsMaxAgeDaysMin, out.analyticsMaxAgeDaysDefault, out.analyticsMaxAgeDaysMax],
    ['INLET_ANALYTICS_MAX_EVENTS', out.analyticsMaxEventsMin, out.analyticsMaxEventsDefault, out.analyticsMaxEventsMax],
    ['INLET_ANALYTICS_LATENESS_DAYS', out.analyticsLatenessDaysMin, out.analyticsLatenessDaysDefault, out.analyticsLatenessDaysMax],
    ['INLET_CONFIG_REFRESH_MINUTES', out.configRefreshMinutesMin, out.configRefreshMinutesDefault, out.configRefreshMinutesMax],
    ['INLET_EMAIL_MESSAGE_MONTHS', out.emailMessageMonthsMin, out.emailMessageMonthsDefault, out.emailMessageMonthsMax],
    ['INLET_EMAIL_CONTENT_DAYS', out.emailContentDaysMin, out.emailContentDaysDefault, out.emailContentDaysMax],
    ['INLET_EMAIL_EVENT_DAYS', out.emailEventDaysMin, out.emailEventDaysDefault, out.emailEventDaysMax],
  ] as const) {
    if (problems.length === 0 && !(min <= def && def <= max)) {
      problems.push(`  ${prefix}_*: MIN ≤ DEFAULT ≤ MAX must hold; got ${min}, ${def}, ${max}`);
    }
  }
  // AN-160: the lateness window is never longer than the maximum age.
  if (problems.length === 0 && out.analyticsLatenessDaysDefault > out.analyticsMaxAgeDaysDefault) {
    problems.push(
      `  INLET_ANALYTICS_LATENESS_DAYS_DEFAULT: must not exceed INLET_ANALYTICS_MAX_AGE_DAYS_DEFAULT; got ${out.analyticsLatenessDaysDefault} and ${out.analyticsMaxAgeDaysDefault}`,
    );
  }
  // EM-079, EM-153: a ceiling's default is one an Admin could set.
  for (const [prefix, def, max] of [
    ['INLET_EMAIL_KEY_ADDRESSES_PER_DAY', out.emailKeyAddressesPerDayDefault, out.emailKeyAddressesPerDayMax],
    ['INLET_EMAIL_KEY_CRITICAL_ADDRESSES_PER_DAY', out.emailKeyCriticalAddressesPerDayDefault, out.emailKeyCriticalAddressesPerDayMax],
    ['INLET_EMAIL_AUTOMATIC_PER_HOUR', out.emailAutomaticPerHourDefault, out.emailAutomaticPerHourMax],
    ['INLET_EMAIL_AUTOMATIC_PER_DAY', out.emailAutomaticPerDayDefault, out.emailAutomaticPerDayMax],
  ] as const) {
    if (problems.length === 0 && def > max) problems.push(`  ${prefix}_*: DEFAULT ≤ MAX must hold; got ${def}, ${max}`);
  }
  if (problems.length === 0 && out.supportRetentionMonthsMin > out.supportRetentionMonthsMax) {
    problems.push(`  INLET_SUPPORT_RETENTION_MONTHS_*: MIN ≤ MAX must hold; got ${out.supportRetentionMonthsMin}, ${out.supportRetentionMonthsMax}`);
  }
  // EM-140: the content of a message is never kept longer than the message.
  if (problems.length === 0 && out.emailContentDaysDefault > daysInMonths(out.emailMessageMonthsDefault)) {
    problems.push(`  INLET_EMAIL_CONTENT_DAYS_DEFAULT: must not exceed INLET_EMAIL_MESSAGE_MONTHS_DEFAULT; got ${out.emailContentDaysDefault} days and ${out.emailMessageMonthsDefault} months`);
  }
  if (problems.length > 0) throw new Error(`Invalid Inlet configuration:\n${problems.join('\n')}`);
  return out;
}

export type Env = Omit<z.infer<typeof envSchema>, 'INLET_ENCRYPTION_KEY'> & {
  trustProxy: boolean | number | string[];
  slackWebhookOrigins: string[];
  webhookOrigins: string[];
  linkDomains: string[];
  /** FD-035: opaque key objects, so that nothing printing the configuration prints a key. Empty when none is set. */
  encryptionKeys: EncryptionKeys;
  limits: OperatorLimits;
};

let cached: Env | undefined;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid Inlet configuration:\n${lines.join('\n')}`);
  }
  const { INLET_ENCRYPTION_KEY: encryptionKey, ...env } = parsed.data;
  if (env.NODE_ENV !== 'test' && env.INLET_DISABLE_RATE_LIMITS) {
    throw new Error('INLET_DISABLE_RATE_LIMITS is only honored when NODE_ENV=test.');
  }
  return {
    ...env,
    trustProxy: parseTrustProxy(env.INLET_TRUSTED_PROXIES),
    slackWebhookOrigins: parseOrigins(env.INLET_SLACK_WEBHOOK_ORIGINS),
    webhookOrigins: parseWebhookOrigins(env.INLET_WEBHOOK_ORIGINS),
    linkDomains: parseLinkDomains(env.INLET_EMAIL_LINK_DOMAINS, env.INLET_PUBLIC_URL),
    encryptionKeys: readEncryptionKeys(encryptionKey),
    limits: parseOperatorLimits(source),
  };
}

function readEncryptionKeys(raw: string): EncryptionKeys {
  try {
    return parseEncryptionKeys(raw);
  } catch (error) {
    throw new Error(`Invalid Inlet configuration:\n  ${(error as Error).message}`);
  }
}

export function env(): Env {
  cached ??= loadEnv();
  return cached;
}

/** Only used by tests that build an app with a bespoke configuration. */
export function resetEnvCache(): void {
  cached = undefined;
}

/** Normalises the allowlist to origins, so a trailing path in configuration cannot widen it. */
export function parseOrigins(raw: string, variable = 'INLET_SLACK_WEBHOOK_ORIGINS'): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      try {
        return new URL(entry).origin;
      } catch {
        throw new Error(`${variable} contains an invalid origin: ${entry}`);
      }
    });
}

/** FD-034: exact origins, over HTTPS but for this machine. One that could never match is refused at start, not found out later. */
function parseWebhookOrigins(raw: string): string[] {
  const origins = parseOrigins(raw, 'INLET_WEBHOOK_ORIGINS');
  const wrong = origins.find((origin) => origin.includes('*') || !isWebhookAddress(origin));
  if (wrong !== undefined) throw new Error(`INLET_WEBHOOK_ORIGINS holds ${wrong === 'null' ? 'an entry without https://' : wrong}. Give exact origins such as https://hooks.example.com, separated by commas; a wildcard matches nothing.`);
  return origins;
}

/** EM-246: names and no addresses. The host of the interface among them would shut everybody out of it. */
function parseLinkDomains(raw: string, publicUrl: string): string[] {
  return raw.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '').map((entry) => {
    const host = domainToAscii(entry);
    if (host === null) throw new Error(`INLET_EMAIL_LINK_DOMAINS holds ${entry}. Give host names such as links.example.com, separated by commas, without https://, a port or a path.`);
    if (host === new URL(publicUrl).hostname) throw new Error(`INLET_EMAIL_LINK_DOMAINS holds ${host}, the host of INLET_PUBLIC_URL. A link domain serves links and pages alone, so nobody could sign in there.`);
    return host;
  });
}

export function parseTrustProxy(raw: string): boolean | number | string[] {
  const value = raw.trim();
  if (value === '' || value.toLowerCase() === 'false') return false;
  if (value.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}
