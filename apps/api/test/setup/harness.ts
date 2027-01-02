import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { newId, type FormDefinition } from '@inlet/shared';
import { buildApp } from '../../src/app.js';
import type { AppContext } from '../../src/context.js';
import { createEventStore } from '../../src/db/clickhouse.js';
import { createDb, type DbHandle } from '../../src/db/index.js';
import { loadEnv } from '../../src/env.js';
import { MalwareScanner } from '../../src/lib/malware.js';
import { Storage } from '../../src/lib/storage.js';
import { analyticsIngestTimings, resetAnalyticsIngestState } from '../../src/services/analytics-ingest.js';
import { resetAnalyticsQueryState } from '../../src/services/analytics-query.js';
import { bootstrapAdmin } from '../../src/services/bootstrap.js';
import { dnsLookups } from '../../src/services/email/domain-inspection.js';
import { resetConfigDeliveryState } from '../../src/services/config-delivery.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { resetSupportState } from '../../src/services/support/live.js';
import { resetSupportProofs } from '../../src/services/support/proof.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { forgetUserTokenSecret } from '../../src/services/user-tokens.js';
import { ADMIN_EMAIL, ADMIN_PASSWORD, TEST_ENV } from './config.js';

/**
 * One harness for every integration test: a real app, a real database, real object
 * storage, and helpers for the setup each test would otherwise repeat.
 */

/** No test asks the real DNS: one that needs an answer starts `fake-dns.ts`. */
dnsLookups.servers = ['127.0.0.1:9'];

export type Harness = {
  app: FastifyInstance;
  ctx: AppContext;
  handle: DbHandle;
  /** Session cookie for the bootstrapped Admin. */
  cookie: string;
  reset: () => Promise<void>;
  close: () => Promise<void>;
};

const TABLES = [
  'notification_deliveries',
  'analytics_experiment_activity',
  'analytics_experiment_interruptions',
  'analytics_experiment_days',
  'analytics_experiment_figures',
  'analytics_experiment_runs',
  'analytics_experiments',
  'email_page_counters',
  'email_event_names',
  'email_custom_events',
  'email_audience',
  'email_waves',
  'email_sendings',
  'email_newsletter_slugs',
  'email_newsletters',
  'support_measures',
  'support_ratings',
  'support_webhook_deliveries',
  'support_webhook_endpoints',
  'support_submission_links',
  'support_submission_rules',
  'support_deliveries',
  'support_emails',
  'support_addresses',
  'support_conversation_tags',
  'support_crash_links',
  'support_tags',
  'support_saved_replies',
  'support_members',
  'support_drafts',
  'support_proposals',
  'support_key_replies',
  'support_idempotency_keys',
  'support_read_markers',
  'support_mentions',
  'support_attachments',
  'support_entries',
  'support_participants',
  'support_conversations',
  'support_devices',
  'support_blocks',
  'support_activity',
  'support_database_memberships',
  'support_databases',
  'email_webhook_deliveries',
  'email_webhook_endpoints',
  'email_activity',
  'email_key_reach',
  'email_confirmations_sent',
  'email_recipients',
  'email_counters',
  'email_provider_events',
  'email_message_events',
  'email_send_batches',
  'email_idempotency_keys',
  'email_attachments',
  'email_messages',
  'email_incidents',
  'email_inbound_mail',
  'email_receiving_domains',
  'email_warmups',
  'email_domains',
  'email_stream_assignments',
  'email_senders',
  'email_connections',
  'email_links',
  'email_content_versions',
  'email_template_versions',
  'email_templates',
  'email_brands',
  'email_media',
  'email_segments',
  'email_import_problems',
  'email_imports',
  'email_opt_outs',
  'email_suppressions',
  'email_confirmations',
  'email_consent_records',
  'email_list_daily',
  'email_welcomed',
  'email_subscriptions',
  'email_lists',
  'email_attribute_keys',
  'email_contact_tags',
  'email_contacts',
  'email_pending_erasures',
  'email_click_removals',
  'email_analytics_copies',
  'email_analytics_refusals',
  'email_database_removals',
  'email_database_memberships',
  'email_databases',
  'config_reach',
  'config_activity',
  'config_versions',
  'config_drafts',
  'config_database_memberships',
  'config_databases',
  'analytics_database_removals',
  'analytics_pending_erasures',
  'analytics_dropped_counts',
  'analytics_event_name_deletions',
  'analytics_event_categories',
  'analytics_event_params',
  'analytics_event_names',
  'analytics_incidents',
  'analytics_cohorts',
  'analytics_funnels',
  'analytics_database_memberships',
  'analytics_databases',
  'erasures',
  'crash_reports',
  'crash_group_daily',
  'crash_group_users',
  'crash_groups',
  'crash_releases',
  'crash_dropped_counts',
  'crash_database_memberships',
  'crash_databases',
  'submission_views',
  'slack_notifications',
  'storage_purge_queue',
  'attachments',
  'submissions',
  'submission_intents',
  'hosted_forms',
  'form_versions',
  'form_drafts',
  'invitations',
  'project_credentials',
  'feedback_database_memberships',
  'feedback_databases',
  'project_memberships',
  'projects',
  'sessions',
  'users',
];

/**
 * Every event-store table that holds data (UX Analytics 11: the harness resets the tables
 * of a real ClickHouse). `events_ingest` stores nothing and the views hold no rows.
 */
const EVENT_STORE_TABLES = ['events', 'installations', 'installation_users', 'installation_first', 'user_first', 'version_first', 'analytics_erasure_targets', 'installation_index', 'session_rollup', 'email_events', 'experiment_enrolments'];

/**
 * `overrides` replaces TEST_ENV's values. `{ INLET_CLICKHOUSE_URL: '' }` builds an app with
 * no event store; an address nothing answers on builds one whose store stays pending.
 */
export async function createHarness(
  overrides: Record<string, string> = {},
  options: { log?: FastifyBaseLogger } = {},
): Promise<Harness> {
  const env = loadEnv({ ...process.env, ...TEST_ENV, ...overrides });
  const handle = createDb(env.INLET_DATABASE_URL);
  const storage = new Storage(env);
  const scanner = new MalwareScanner(env);
  // Silent unless a test captures what the server logs (AN-019).
  const log = options.log ?? pino({ level: 'silent' });
  // The store is ready the moment the harness connects it, so ingest's two-second warm-up
  // (DECISIONS 31.3.3) would refuse every test's first batch; its own test sets it back.
  analyticsIngestTimings.warmupMs = 0;
  const eventStore = createEventStore(env, log);
  const ctx: AppContext = { env, db: handle.db, eventStore, storage, scanner, log, now: Date.now };

  // The global setup has migrated the test database, so a reachable store is ready at once.
  // One that is not keeps retrying in the background, as the server's does.
  await eventStore?.connect().catch(() => eventStore.start());

  await storage.ensureBucket(true);
  await storage.ensureLifecycleRule();

  // As the server does before its workers.
  registerContentSource('support', supportSource);
  const app = await buildApp(ctx);
  await app.ready();

  const harness: Harness = {
    app,
    ctx,
    handle,
    cookie: '',
    reset: async () => {
      await handle.db.execute(sql.raw(`truncate table ${TABLES.join(', ')} cascade`));
      if (eventStore?.readySinceStart) {
        for (const table of EVENT_STORE_TABLES) await eventStore.command(`TRUNCATE TABLE ${table}`);
      }
      // The analytics in-memory state (caches, keys in flight, rate limits, floors, live feed,
      // counters), so no test inherits another's (UX Analytics 11).
      resetAnalyticsIngestState();
      // The query layer's (slots, the erasure and deletion skip cache).
      resetAnalyticsQueryState();
      // The config fetch path's (caches, compiled versions, answers, rate limits, reach counters).
      resetConfigDeliveryState();
      // The projects' user-token secrets (FD-036).
      forgetUserTokenSecret();
      // The remembered answers of support conversations, and the databases and devices held (SU-040).
      resetSupportState();
      resetSupportProofs();
      await bootstrapAdmin(ctx);
      harness.cookie = await signIn(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    },
    close: async () => {
      await app.close();
      storage.destroy();
      await eventStore?.close();
      await handle.pool.end();
    },
  };

  await harness.reset();
  return harness;
}

export async function signIn(
  app: FastifyInstance,
  email: string,
  password: string,
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/sign-in',
    payload: { email, password },
  });
  if (response.statusCode !== 200) {
    throw new Error(`sign-in failed: ${response.statusCode} ${response.body}`);
  }
  const setCookie = response.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!raw) throw new Error('sign-in returned no session cookie');
  return raw.split(';')[0] ?? '';
}

// --- Fixtures ---------------------------------------------------------------

/** Stable IDs so a test can name the question it is asserting about. */
export function ids() {
  return {
    page1: newId('page'),
    page2: newId('page'),
    title: newId('element'),
    intro: newId('element'),
    mood: newId('element'),
    areas: newId('element'),
    detail: newId('element'),
    email: newId('element'),
    shot: newId('element'),
    moodOptions: [newId('option'), newId('option'), newId('option')] as const,
    areaOptions: [newId('option'), newId('option'), newId('option')] as const,
  };
}

export type Fixture = ReturnType<typeof ids>;

/**
 * The reference form: two pages, content between questions, emoji single-select,
 * text multi-select, a required multi-line free-text question with a placeholder, an
 * optional email question, and an optional screenshot question.
 *
 * This is the template the acceptance criteria of section 14 describe.
 */
export function referenceDefinition(f: Fixture): FormDefinition {
  return {
    pages: [
      {
        id: f.page1,
        elements: [
          { id: f.title, type: 'title', text: 'Tell us how it went' },
          { id: f.intro, type: 'body_text', text: 'Two short pages, nothing shared outside the team.' },
          {
            id: f.mood,
            type: 'choice',
            label: 'How do you feel about the app?',
            required: true,
            optionKind: 'emoji',
            selection: 'single',
            orientation: 'horizontal',
            options: [
              { id: f.moodOptions[0], label: 'Love it', emoji: '😍' },
              { id: f.moodOptions[1], label: 'Fine', emoji: '🙂' },
              { id: f.moodOptions[2], label: 'Broken', emoji: '😡' },
            ],
          },
          {
            id: f.areas,
            type: 'choice',
            label: 'Which areas did you use?',
            required: false,
            optionKind: 'text',
            selection: 'multi',
            orientation: 'vertical',
            options: [
              { id: f.areaOptions[0], label: 'Payments' },
              { id: f.areaOptions[1], label: 'Cards' },
              { id: f.areaOptions[2], label: 'Support' },
            ],
          },
        ],
      },
      {
        id: f.page2,
        elements: [
          {
            id: f.detail,
            type: 'text',
            label: 'What should we fix first?',
            required: true,
            multiline: true,
            maxLength: 500,
            placeholder: 'Start typing…',
          },
          {
            id: f.email,
            type: 'email',
            label: 'Email for follow-up',
            required: false,
            helperText: 'Only used to reply to this feedback.',
          },
          {
            id: f.shot,
            type: 'screenshot',
            label: 'Attach a screenshot',
            required: false,
            maxCount: 3,
          },
        ],
      },
    ],
  };
}

/** A valid, minimal answer set for the reference form. */
export function referenceAnswers(f: Fixture) {
  return {
    [f.mood]: { optionId: f.moodOptions[0] },
    [f.detail]: { value: 'The card freeze toggle takes three taps.' },
  };
}
