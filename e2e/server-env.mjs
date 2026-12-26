import { fileURLToPath } from 'node:url';
import { clickhouseReadUrl, clickhouseUrl } from '../scripts/local-services.mjs';
import { E2E } from './env.ts';

/** The environment of the server under test: of the one Playwright starts, and of one a test starts beside it. */
export const serverEnv = () => ({
  NODE_ENV: 'test',
  INLET_LOG_LEVEL: 'warn',
  INLET_HOST: '127.0.0.1',
  INLET_PORT: String(E2E.port),
  INLET_PUBLIC_URL: E2E.baseUrl,
  INLET_DATABASE_URL: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}`,
  INLET_MIGRATE_ON_START: 'true',
  INLET_SESSION_SECRET: 'end-to-end-session-secret-at-least-32-chars',
  INLET_ADMIN_EMAIL: E2E.adminEmail,
  INLET_ADMIN_PASSWORD: E2E.adminPassword,
  INLET_ADMIN_NAME: 'Operator',
  INLET_TRUSTED_PROXIES: 'false',
  INLET_S3_ENDPOINT: 'http://127.0.0.1:9010',
  INLET_S3_REGION: 'us-east-1',
  INLET_S3_BUCKET: E2E.bucket,
  INLET_S3_ACCESS_KEY_ID: 'inletdev',
  INLET_S3_SECRET_ACCESS_KEY: 'inletdevsecret',
  INLET_S3_FORCE_PATH_STYLE: 'true',
  INLET_CLICKHOUSE_URL: clickhouseUrl(),
  INLET_CLICKHOUSE_READ_URL: clickhouseReadUrl(),
  INLET_CLICKHOUSE_DATABASE: E2E.database,
  INLET_INTENT_TTL_MINUTES: '30',
  INLET_WEB_DIST: fileURLToPath(new URL(`../${E2E.webDist}`, import.meta.url)),
  // The fake Slack the suite starts.
  INLET_SLACK_WEBHOOK_ORIGINS: `https://hooks.slack.com,${E2E.slackOrigin}`,
  INLET_WEBHOOK_ORIGINS: E2E.webhookOrigin,
  INLET_EMAIL_LINK_DOMAINS: E2E.linkDomain,
  // For the secrets the suite stores (FD-035).
  INLET_ENCRYPTION_KEY: E2E.encryptionKey,
  // The suite makes hundreds of requests in a minute; the limits themselves are
  // covered by the API integration tests.
  INLET_DISABLE_RATE_LIMITS: 'true',
  // Both projects run on one server in CI, and make more databases than a deployment's default of 50. The limit has its own test.
  INLET_ANALYTICS_DATABASES_MAX: '175',
});
