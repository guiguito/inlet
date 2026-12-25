import { pino } from 'pino';
import type { AppContext } from '../../src/context.js';
import { createDb } from '../../src/db/index.js';
import { loadEnv } from '../../src/env.js';
import { MalwareScanner } from '../../src/lib/malware.js';
import { Storage } from '../../src/lib/storage.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { deliveryTimings } from '../../src/services/email/delivery-timings.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { adapters } from '../../src/services/email/providers/registry.js';
import { killAdapter, KILL_TIMINGS } from './kill-adapter.js';

/**
 * The real worker in a process of its own, which kills itself at one point (Email Delivery section 6).
 * `point` is `before-commit:<n>` or `after-commit:<n>`, of the nth transaction of the runner of sendings and then of the queue, or `answered:<n>`,
 * between the nth answer and its record. At the points of the provider, the test kills it.
 */
const { databaseUrl, point, capabilities } = JSON.parse(process.argv[2]!) as { databaseUrl: string; point: string; capabilities: object };
const [where, nth] = point.split(':');
const die = (): void => {
  process.kill(process.pid, 'SIGKILL');
  for (;;);
};
const reached = (now: string, n: number) => {
  if (where === now && Number(nth) === n) die();
};

Object.assign(deliveryTimings, KILL_TIMINGS);
let answers = 0;
adapters.set('fake', killAdapter(capabilities, () => reached('answered', (answers += 1))));

const env = loadEnv({ ...process.env, INLET_DATABASE_URL: databaseUrl });
const { db, pool } = createDb(env.INLET_DATABASE_URL);
const ctx: AppContext = { env, db, eventStore: null, storage: new Storage(env), scanner: new MalwareScanner(env), log: pino({ level: 'silent' }), now: Date.now };

let transactions = 0;
const transaction = db.transaction.bind(db);
db.transaction = (async (work: Parameters<typeof transaction>[0], ...rest: []) => {
  const n = (transactions += 1);
  const result = await transaction(async (tx) => {
    const done = await work(tx);
    reached('before-commit', n);
    return done;
  }, ...rest);
  reached('after-commit', n);
  return result;
}) as typeof db.transaction;

await drainSendings(ctx);
await new Delivery(ctx).drain();
await pool.end();
process.exit(0);
