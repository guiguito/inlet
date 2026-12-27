import { pino } from 'pino';
import type { AppContext } from '../../src/context.js';
import { createDb } from '../../src/db/index.js';
import { loadEnv } from '../../src/env.js';
import { MalwareScanner } from '../../src/lib/malware.js';
import { Storage } from '../../src/lib/storage.js';
import { registerConsumer, takeMail } from '../../src/services/email/inbound/mail.js';
import { MailPulls } from '../../src/services/email/provider-pulls.js';
import type { ReceivedNotice } from '../../src/services/email/providers/contract.js';
import { FakeProvider, installFakeProvider } from './fake-provider.js';
import { testConsumer } from './mailroom.js';

/**
 * The ledger in a process of its own, which kills itself at the nth time it passes a point: `begin` or `commit` of a transaction, `put`
 * of the storage, and each call to the provider, `<name>` before it and `<name> answered` after. The provider is the test's, over HTTP, and goes on.
 */
const { databaseUrl, url, point } = JSON.parse(process.argv[2]!) as { databaseUrl: string; url: string; point: string };
const [where, nth] = point.split(':');
let passed = 0;
const at = (now: string): void => {
  if (now !== where || (passed += 1) !== Number(nth)) return;
  process.kill(process.pid, 'SIGKILL');
  for (;;);
};

const ask = async (name: string, body: object = {}): Promise<Record<string, unknown>> => {
  at(name);
  const response = await fetch(`${url}/${name}`, { method: 'POST', body: JSON.stringify(body) });
  const answer = (await response.json()) as Record<string, unknown>;
  at(`${name} answered`);
  return answer;
};
const fake: FakeProvider = installFakeProvider();
fake.receive = () => ({
  pull: async () => {
    const { notices } = (await ask('pull')) as { notices: (Omit<ReceivedNotice, 'receivedAt'> & { receivedAt: string })[] };
    return { notices: notices.map((one) => ({ ...one, receivedAt: new Date(one.receivedAt) })), done: async () => void (await ask('done', { ids: notices.map(({ providerMessageId }) => providerMessageId) })) };
  },
  fetch: async ({ locator }) => {
    const { original } = await ask('fetch', locator);
    return { original: Buffer.from(original as string, 'base64'), verdicts: { spam: 'pass', virus: 'pass', spf: 'pass', dkim: 'pass', dmarc: 'pass' } };
  },
  forget: async ({ locator }) => void (await ask('forget', locator)),
  setUp: () => { throw new Error('not here'); },
  tearDown: () => { throw new Error('not here'); },
  check: async () => [],
  mx: async () => ({ host: 'mx.example.net', priority: 10 }),
});

const env = loadEnv({ ...process.env, INLET_DATABASE_URL: databaseUrl });
const { db, pool } = createDb(env.INLET_DATABASE_URL);
const storage = new Storage(env);
const put = storage.putBound.bind(storage);
storage.putBound = async (...given) => {
  at('put');
  await put(...given);
  at('put answered');
};
const transaction = db.transaction.bind(db);
db.transaction = (async (work: Parameters<typeof transaction>[0]) => {
  const result = await transaction(async (tx) => {
    const done = await work(tx);
    at('commit');
    return done;
  });
  at('committed');
  return result;
}) as typeof db.transaction;
const ctx: AppContext = { env, db, eventStore: null, storage, scanner: new MalwareScanner(env), log: pino({ level: 'silent' }), now: Date.now };

registerConsumer(testConsumer().consumer);
const pulls = new MailPulls(ctx);
await pulls.drain();
await takeMail(ctx);
await pool.end();
process.exit(0);
