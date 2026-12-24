import { pino } from 'pino';
import type { AppContext } from '../../src/context.js';
import { createDb } from '../../src/db/index.js';
import { loadEnv } from '../../src/env.js';
import { MalwareScanner } from '../../src/lib/malware.js';
import { Storage } from '../../src/lib/storage.js';
import { WebhookSender } from '../../src/services/email/webhook-sender.js';
import { TEST_ENV } from './config.js';

/** The real sender in a process of its own, which kills itself once its requests are answered and before it writes one of the answers (FD-034). */
const { database, origin, key } = JSON.parse(process.argv[2]!) as { database: string; origin: string; key: string };
const env = loadEnv({ ...TEST_ENV, INLET_DATABASE_URL: TEST_ENV.INLET_DATABASE_URL.replace(/[^/]+$/, database), INLET_ENCRYPTION_KEY: key, INLET_WEBHOOK_ORIGINS: origin });
const { db } = createDb(env.INLET_DATABASE_URL);
let statements = 0;
const execute = db.execute.bind(db);
// The first is the claim; the next would be the first answer written.
db.execute = ((query: never) => ((statements += 1) === 1 ? execute(query) : new Promise(() => setTimeout(() => process.kill(process.pid, 'SIGKILL'), 300)))) as typeof db.execute;
const ctx: AppContext = { env, db, eventStore: null, storage: new Storage(env), scanner: new MalwareScanner(env), log: pino({ level: 'silent' }), now: Date.now };
await new WebhookSender(ctx).drain();
