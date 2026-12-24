import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { DeleteConfigurationSetCommand, GetConfigurationSetCommand } from '@aws-sdk/client-sesv2';
import { DeleteTopicCommand, ListSubscriptionsByTopicCommand, UnsubscribeCommand } from '@aws-sdk/client-sns';
import { DeleteQueueCommand, GetQueueUrlCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { emailProviderEvents, emailSuppressions } from '../../src/db/schema.js';
import { openClients, type SesClients } from '../../src/services/email/providers/ses-clients.js';
import { REFERENCE_TAG } from '../../src/services/email/providers/ses-send.js';
import { sesAdapter } from '../../src/services/email/providers/ses.js';
import { startEmailWorker } from '../../src/services/email/worker.js';
import { contractMessage } from '../setup/adapter-contract.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';

/**
 * Amazon SES itself, from an Inlet that runs: events set up, a receipt sent, and its delivery heard through SQS.
 *
 * The other suites run on a fake whose answers were recorded here. This one proves that AWS still answers so. It is
 * skipped unless INLET_TEST_SES_FROM names an address on a domain verified in the account; the key and the region
 * are AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_REGION, from the environment or `.env`:
 *
 *     INLET_TEST_SES_FROM=inlet@mail.example.com npm run test:live -w @inlet/api
 *
 * It writes five messages to the mailbox simulator, which count in no quota, creates a topic, a queue and a configuration
 * set named `inlet-ecn_…`, and deletes them. It changes no domain.
 */

const from = process.env.INLET_TEST_SES_FROM?.trim();
const aws = (() => {
  try {
    return { ...parseEnv(readFileSync(new URL('../../../../.env', import.meta.url), 'utf8')), ...process.env };
  } catch {
    return process.env;
  }
})();
const region = aws.AWS_REGION ?? '';
const credential = { accessKeyId: aws.AWS_ACCESS_KEY_ID ?? '', secretAccessKey: aws.AWS_SECRET_ACCESS_KEY ?? '' };

describe.skipIf(!from)('sending through a real SES account', { timeout: 120_000 }, () => {
  let h: Harness;
  let id: string;
  let connectionId = '';
  let clients: SesClients;
  let stopWorker: () => Promise<void>;
  const domain = from?.split('@')[1] ?? '';

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    await h.reset();
    id = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Live')}/email-databases`, { name: 'Live' })).json().id;
    clients = openClients({ connectionId: '', settings: { region }, credential, signingSecret: null }, false, {});
    stopWorker = startEmailWorker(h.ctx);
  });

  afterAll(async () => {
    await stopWorker?.();
    await h?.close();
    if (!connectionId) return;
    const name = `inlet-${connectionId}`;
    const { QueueUrl } = await clients.sqs.send(new GetQueueUrlCommand({ QueueName: name }));
    const [, , , accountId] = QueueUrl!.split('/');
    const TopicArn = `arn:aws:sns:${region}:${accountId}:${name}`;
    await clients.ses.send(new DeleteConfigurationSetCommand({ ConfigurationSetName: name }));
    const { Subscriptions = [] } = await clients.sns.send(new ListSubscriptionsByTopicCommand({ TopicArn }));
    for (const { SubscriptionArn } of Subscriptions) await clients.sns.send(new UnsubscribeCommand({ SubscriptionArn }));
    await clients.sns.send(new DeleteTopicCommand({ TopicArn }));
    await clients.sqs.send(new DeleteQueueCommand({ QueueUrl }));
    await expect(clients.ses.send(new GetConfigurationSetCommand({ ConfigurationSetName: name }))).rejects.toMatchObject({ name: 'NotFoundException' });
    clients.close();
  });

  const call = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, status = 200) => {
    const answer = await asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
    expect(answer.body).not.toContain(credential.secretAccessKey);
    expect(answer.statusCode, answer.body).toBe(status);
    return answer.json();
  };
  const receipt = async (to: string): Promise<string> => (await call('POST', '/messages', { to: `${to}@simulator.amazonses.com`, content: { en: { format: 'text', subject: 'Votre reçu ✓', preheader: '', text: 'Merci' } } }, 202)).id;
  const reaches = async (message: string, ...states: string[]) => {
    await expect.poll(async () => (await call('GET', `/messages/${message}`)).state, { timeout: 60_000, interval: 500 }).toSatisfy((state: string) => states.includes(state));
  };
  const suppressedFor = async (to: string) => (await h.ctx.db.select().from(emailSuppressions).where(eq(emailSuppressions.address, `${to}@simulator.amazonses.com`)))[0]?.reason ?? null;

  it('adds the account, sets its events up twice, and finds the whole way', async () => {
    const added = await call('POST', '/connections', { name: 'SES', provider: 'ses', settings: { region, ...credential } }, 201);
    connectionId = added.id;
    expect(added.reasons.map(({ code }: { code: string }) => code)).toContain('no_events');
    for (let n = 0; n < 2; n += 1) expect(await call('POST', `/connections/${connectionId}/setup-events`, { create: true })).toMatchObject({ created: true });
    const view = await call('GET', `/connections/${connectionId}`);
    // The sandbox may be the one thing left to say.
    expect(view.reasons.filter(({ code }: { code: string }) => code !== 'sandbox')).toEqual([]);
    expect(view).toMatchObject({ transactionalOnly: [], capabilities: { events: { arrive: 'pull', proof: 'credential' }, tracking: { control: 'message', state: 'off' } } });
    expect(view.capabilities.daily.messages).toBeGreaterThan(0);
  });

  it('hears of a delivery, a bounce, a complaint and an out-of-office reply', async () => {
    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_live', ${id}, ${connectionId}, ${domain}, 'verified')`);
    const sender = await call('POST', '/senders', { label: 'Live', fromName: 'Zoé, “Quay”', fromAddress: from, postalAddress: '1 Quay' }, 201);
    await call('PUT', '/streams/transactional', { connectionId, defaultSenderId: sender.id });

    const [success, bounce, complaint, ooto] = [await receipt('success'), await receipt('bounce'), await receipt('complaint'), await receipt('ooto')];
    await reaches(success, 'delivered');
    await reaches(bounce, 'bounced');
    await expect.poll(() => suppressedFor('bounce'), { timeout: 60_000 }).toBe('hard_bounce');
    await expect.poll(() => suppressedFor('complaint'), { timeout: 60_000 }).toBe('complaint');
    // Its reply comes after the delivery, as a bounce that says nothing (`Undetermined`): it is information (EM-234).
    await expect.poll(async () => (await h.ctx.db.select().from(emailProviderEvents).where(eq(emailProviderEvents.messageId, ooto))).some(({ payload }) => (payload as { eventType?: string } | null)?.eventType === 'Bounce'), { timeout: 60_000 }).toBe(true);
    await reaches(ooto, 'delivered');
    expect((await call('GET', `/messages/${ooto}`)).bouncedAt).toBeNull();
    expect([await suppressedFor('ooto'), await suppressedFor('success')]).toEqual([null, null]);
    expect((await call('GET', `/connections/${connectionId}`)).eventsRefused).toBe(0);
  });

  it('keeps both unsubscribe headers, a subject and a file name that are not ASCII', async () => {
    // Read from the queue itself, since the adapter stores no header: the worker must not empty it first.
    await stopWorker();
    stopWorker = async () => undefined;
    const name = `inlet-${connectionId}`;
    const { QueueUrl } = await clients.sqs.send(new GetQueueUrlCommand({ QueueName: name }));
    const client = sesAdapter.connect({ connectionId, settings: { region, configurationSet: name, queueUrl: QueueUrl }, credential, signingSecret: null });
    const message = contractMessage(1, { from: { name: 'Zoé “Quay”', address: from! }, to: { name: null, address: 'success+headers@simulator.amazonses.com' }, attachments: [{ filename: 'reçu – 港.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4') }] });
    expect((await client.send([message], { idempotencyKey: null, signal: AbortSignal.timeout(10_000) })).outcomes).toEqual([{ outcome: 'accepted', providerMessageId: expect.any(String) }]);
    let mail: { headers: { name: string; value: string }[]; tags: Record<string, string[]> } | undefined;
    for (const end = Date.now() + 60_000; !mail && Date.now() < end; ) {
      const { Messages = [] } = await clients.sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 5, MaxNumberOfMessages: 10 }));
      mail = Messages.map(({ Body }) => JSON.parse(JSON.parse(Body!).Message).mail).find((one) => one.tags[REFERENCE_TAG]?.[0] === message.reference);
    }
    const header = (wanted: string) => mail!.headers.find(({ name: one }) => one === wanted)?.value;
    expect([header('List-Unsubscribe'), header('List-Unsubscribe-Post'), header('Subject'), header('From')]).toEqual([message.headers[0]!.value, 'List-Unsubscribe=One-Click', 'Votre reçu ✓', expect.stringContaining('Zoé “Quay”')]);
    client.close!();
  });

  it('reads the domain and the suppression list, and changes neither', async () => {
    const client = sesAdapter.connect({ connectionId, settings: { region }, credential, signingSecret: null });
    const read = await client.domains!.read({ name: domain, providerId: domain }, AbortSignal.timeout(10_000));
    expect(read).toMatchObject({ name: domain, state: 'verified' });
    expect(read!.records.filter(({ purpose }) => purpose === 'DKIM')).toHaveLength(3);
    expect((await client.domains!.list(AbortSignal.timeout(10_000))).map(({ name }) => name)).toContain(domain);
    for await (const page of client.suppressions!.list(AbortSignal.timeout(10_000))) expect(Array.isArray(page)).toBe(true);
    client.close!();
  });
});
