import { testSlot } from '../../../../scripts/local-services.mjs';

/**
 * The fixed configuration the test suite runs against.
 *
 * Deliberately constant rather than injected: the global setup and every worker
 * compute the same values independently, so nothing has to be passed between
 * processes. INLET_TEST_SLOT, inherited by every worker, suffixes the database and
 * bucket names so two runs do not truncate each other's tables.
 */
const SLOT = testSlot();
export const TEST_DATABASE = SLOT ? `inlet_test_${SLOT}` : 'inlet_test';
export const TEST_BUCKET = SLOT ? `inlet-test-${SLOT}` : 'inlet-test';
/** The ClickHouse database, on the local server scripts/local-services.mjs runs. */
export const TEST_CLICKHOUSE_DATABASE = TEST_DATABASE;

export const ADMIN_EMAIL = 'admin@inlet.test';
export const ADMIN_PASSWORD = 'inlet-test-password';

/** Two keys for INLET_ENCRYPTION_KEY, which is unset in TEST_ENV: a test that stores a credential passes one to `createHarness`. */
export const TEST_ENCRYPTION_KEYS = ['q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQ7rvM3f4BIzQ=', 'Zp4y0s8Gk1vXb7QeTn3uJ5hRw2mCaFdL9oYxKtNiV6E='] as const;

export const TEST_ENV = {
  NODE_ENV: 'test',
  INLET_LOG_LEVEL: 'silent',
  INLET_PUBLIC_URL: 'http://inlet.test',
  INLET_DATABASE_URL: `postgresql://inlet:inlet@127.0.0.1:5433/${TEST_DATABASE}`,
  INLET_MIGRATE_ON_START: 'false',
  INLET_SESSION_SECRET: 'test-session-secret-at-least-32-characters',
  INLET_SESSION_TTL_DAYS: '30',
  INLET_ADMIN_EMAIL: ADMIN_EMAIL,
  INLET_ADMIN_PASSWORD: ADMIN_PASSWORD,
  INLET_ADMIN_NAME: 'Test Admin',
  INLET_TRUSTED_PROXIES: 'false',
  INLET_S3_ENDPOINT: 'http://127.0.0.1:9010',
  INLET_S3_REGION: 'us-east-1',
  INLET_S3_BUCKET: TEST_BUCKET,
  INLET_S3_ACCESS_KEY_ID: 'inletdev',
  INLET_S3_SECRET_ACCESS_KEY: 'inletdevsecret',
  INLET_S3_FORCE_PATH_STYLE: 'true',
  INLET_S3_CREATE_BUCKET: 'true',
  INLET_INTENT_TTL_MINUTES: '30',
  INLET_PENDING_UPLOAD_EXPIRY_DAYS: '1',
  INLET_WEB_DIST: '',
  // The writer and the read-only user of scripts/local-services.mjs.
  INLET_CLICKHOUSE_URL: 'http://inlet:inlet@127.0.0.1:8124',
  INLET_CLICKHOUSE_READ_URL: 'http://inlet_reader:inlet_reader@127.0.0.1:8124',
  INLET_CLICKHOUSE_DATABASE: TEST_CLICKHOUSE_DATABASE,
  // FR-088's limits are real and non-configurable in production; the suite turns them
  // off so hundreds of assertions in one minute do not trip them. One test re-enables
  // them to prove they work.
  INLET_DISABLE_RATE_LIMITS: 'true',
} as const;
