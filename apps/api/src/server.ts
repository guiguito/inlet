import { pino } from 'pino';
import { buildApp, serializeError } from './app.js';
import type { AppContext } from './context.js';
import { createEventStore } from './db/clickhouse.js';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { loadEnv } from './env.js';
import { MalwareScanner } from './lib/malware.js';
import { Storage } from './lib/storage.js';
import { deleteExpiredSessions } from './lib/session.js';
import { bootstrapAdmin } from './services/bootstrap.js';
import { startPurgeWorker } from './services/purge.js';
import { startNotificationWorker } from './services/notifications.js';
import { startCrashRetentionWorker } from './services/crashes.js';
import { startAnalyticsWorker } from './services/analytics-worker.js';
import { startConfigWorker } from './services/config-worker.js';
import { beginHold } from './services/email/hold.js';
import { registerConsumer } from './services/email/inbound/mail.js';
import { startEmailWorker } from './services/email/worker.js';
import { beginSupportHold } from './services/support/hold.js';
import { registerContentSource } from './services/email/outgoing.js';
import { supportConsumer } from './services/support/inbound.js';
import { supportSource } from './services/support/support-mail.js';
import { startSupportWorker } from './services/support/worker.js';
import { rotateStoredSecrets } from './services/secrets.js';

/** Process entry point for the bundled deployment. */
const env = loadEnv();
const log = pino({
  level: env.INLET_LOG_LEVEL,
  serializers: { err: serializeError },
  // Never log a secret, an invitation token or an intent token (section 12.1).
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-inlet-intent-token"]',
      // FD-036, SU-031: either lets its holder read a person's conversations.
      'req.headers["inlet-user-token"]',
      'req.headers["inlet-participant"]',
    // A Slack webhook URL is a bearer credential; nothing should log it, and if a field
    // named this way ever reaches a log line, it is censored rather than printed.
    'webhookUrl',
    '*.webhookUrl',
      'res.headers["set-cookie"]',
    ],
    censor: '[redacted]',
  },
});

const { db, pool } = createDb(env.INLET_DATABASE_URL);
const storage = new Storage(env);
const scanner = new MalwareScanner(env);
const eventStore = createEventStore(env, log);
const ctx: AppContext = { env, db, eventStore, storage, scanner, log, now: Date.now };

if (env.INLET_MIGRATE_ON_START) {
  await runMigrations(db, log);
  log.info('database schema is up to date');
}

// In the background: nothing in Inlet waits on the analytics event store (FD-009). It
// becomes ready, and /v1/health lists `analytics`, once it answers and is migrated.
eventStore?.start();

await storage.ensureBucket(env.INLET_S3_CREATE_BUCKET);
if (!(await storage.ensureLifecycleRule())) {
  log.warn(
    'The object store rejected the pending-upload expiry rule. Unreferenced screenshot uploads will not expire on their own.',
  );
}

// Report an unreachable scanner at startup rather than on the first upload.
if (scanner.configured && !(await scanner.ping(log))) {
  log.warn(
    { required: env.INLET_MALWARE_SCAN_REQUIRED },
    env.INLET_MALWARE_SCAN_REQUIRED
      ? 'The malware scanner is unreachable and scanning is required, so uploads will be refused.'
      : 'The malware scanner is unreachable. Uploads will be accepted and recorded as unscanned.',
  );
}

await bootstrapAdmin(ctx);
await deleteExpiredSessions(db);
// Foundations FD-035: with two keys configured, what the old one protects moves to the new one.
await rotateStoredSecrets(ctx);

// Email PRD section 11, before a request or a worker: what this database holds when it was restored from a backup.
// Support first: what the email databases say of the label tells it a restore from an upgrade.
await beginSupportHold(ctx);
await beginHold(ctx);

const app = await buildApp(ctx);
const stopPurgeWorker = startPurgeWorker(ctx);
const stopNotificationWorker = startNotificationWorker(ctx);
const stopCrashRetentionWorker = startCrashRetentionWorker(ctx);
// UX Analytics 11: counters (AN-006) now; later pieces add their passes to this worker.
const stopAnalyticsWorker = startAnalyticsWorker(ctx);
// Remote Config: reach counts (RC-071), the fetch's credential last-used times (RC-047), reach retention (RC-004).
const stopConfigWorker = startConfigWorker(ctx);
// Before the email worker, which deletes at the provider what nobody claims (SU-051).
registerConsumer(supportConsumer);
// And before its queue, which reads there what a reply says (EM-095).
registerContentSource('support', supportSource);
// Email: month partitions, and the rows of deleted databases (services/email/worker.ts).
const stopEmailWorker = startEmailWorker(ctx);
// Customer Support: images nobody sent (section 7.1), and filtered conversations of 30 days (SU-063).
const stopSupportWorker = startSupportWorker(ctx);

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  // A second signal (an impatient Ctrl-C, an orchestrator's repeat) must not end the pool twice:
  // that rejection would kill the process before the workers' last flush.
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'shutting down');
  stopPurgeWorker();
  stopCrashRetentionWorker();
  // Awaited, unlike the purge worker: a Slack request in flight when the pool closes
  // cannot record that it succeeded, so its lease would expire and the message would be
  // delivered a second time. That makes an ordinary deploy the likeliest duplicate.
  await stopNotificationWorker();
  await app.close();
  // After the app, so the last batches' counters are in memory when it writes them.
  await stopAnalyticsWorker();
  await stopConfigWorker();
  await stopEmailWorker();
  await stopSupportWorker();
  storage.destroy();
  await eventStore?.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: env.INLET_HOST, port: env.INLET_PORT });
log.info(
  { url: env.INLET_PUBLIC_URL, docs: `${env.INLET_PUBLIC_URL}/docs` },
  'Inlet is listening',
);
