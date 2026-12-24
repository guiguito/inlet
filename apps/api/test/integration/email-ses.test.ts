import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { AppContext } from '../../src/context.js';
import { emailConnections, emailIncidents, emailProviderEvents, emailSuppressions } from '../../src/db/schema.js';
import { checkConnection } from '../../src/services/email/connections.js';
import { EventPulls } from '../../src/services/email/provider-pulls.js';
import { adapters } from '../../src/services/email/providers/registry.js';
import { createSesAdapter, sesAdapter } from '../../src/services/email/providers/ses.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { FakeSes, REGION, refuses, SES_EVENTS } from '../setup/fake-ses.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { deliver, settleEvents } from '../setup/mail.js';

/** Amazon SES under the whole of Inlet: the routes, the queue, the events and what they change. AWS is a local fake. */

const SECRET = 'wJalrXUtnFEMIbPxRfiCYEXAMPLEKEYEXAMPLEKE';

describe('an SES connection, end to end', () => {
  let h: Harness;
  let id: string;
  let fake: FakeSes;
  const answers: string[] = [];

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = await new FakeSes().open();
    adapters.set('ses', createSesAdapter({ endpoint: fake.endpoint }));
    id = await newDatabase('Shop');
  });
  afterEach(async () => {
    adapters.set('ses', sesAdapter);
    await fake.close();
  });

  const newDatabase = async (project: string): Promise<string> => (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, project)}/email-databases`, { name: 'Harbour' })).json().id;
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, status = 200, database = id) => {
    const answer = await asAdmin(h, method, `/v1/email-databases/${database}${path}`, body);
    answers.push(answer.body);
    expect(answer.statusCode, answer.body).toBe(status);
    return answer.json();
  };
  const add = (database = id) => call('POST', '/connections', { name: 'SES', provider: 'ses', settings: { region: REGION, accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: SECRET } }, 201, database);
  const receipt = async (to: string): Promise<string> => (await call('POST', '/messages', { to, content: { en: { format: 'text', subject: 'Your receipt ✓', preheader: '', text: 'Thank you' } } }, 202)).id;
  /** One round of the worker. */
  const work = async () => {
    await deliver(h.ctx);
    const pulls = new EventPulls(h.ctx);
    await pulls.drain();
    await pulls.stop();
    await settleEvents(h.ctx);
  };
  const ready = async (): Promise<string> => {
    const { id: connectionId } = await add();
    await call('POST', `/connections/${connectionId}/setup-events`, { create: true });
    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_1', ${id}, ${connectionId}, 'mail.example.com', 'verified')`);
    const sender = await call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: 'hello@mail.example.com', postalAddress: '1 Quay' }, 201);
    await call('PUT', '/streams/transactional', { connectionId, defaultSenderId: sender.id });
    return connectionId;
  };

  it('sets events up, sends a receipt, hears that it arrived, and what the simulator says of the rest', async () => {
    const { id: connectionId, ...added } = await add();
    expect(added).toMatchObject({ state: 'limited', reasons: [{ code: 'no_events' }], credentialHint: '…MPLE', transactionalOnly: [{ code: 'no_events' }] });
    const shown = await call('POST', `/connections/${connectionId}/setup-events`, {});
    expect(shown).toMatchObject({ created: false, resources: [{ name: `inlet-${connectionId}` }, {}, {}], template: expect.stringContaining('AWS::SQS::Queue') });
    expect(fake.queues.size).toBe(0);
    expect(await call('POST', `/connections/${connectionId}/setup-events`, { create: true })).toMatchObject({ created: true });
    expect(await call('GET', `/connections/${connectionId}`)).toMatchObject({ state: 'ready', reasons: [], transactionalOnly: [], settings: { configurationSet: `inlet-${connectionId}`, queueUrl: fake.queueUrl(`inlet-${connectionId}`) } });

    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_1', ${id}, ${connectionId}, 'mail.example.com', 'verified')`);
    const sender = await call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: 'hello@mail.example.com', postalAddress: '1 Quay' }, 201);
    for (const stream of ['transactional', 'marketing']) await call('PUT', `/streams/${stream}`, { connectionId, defaultSenderId: sender.id });
    const message = await receipt('ada@example.org');
    await work();
    expect(await call('GET', `/messages/${message}`)).toMatchObject({ state: 'delivered' });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.ConfigurationOverrides).toBeDefined();

    // The simulator's own events, for messages of ours.
    const set = `inlet-${connectionId}`;
    const hear = async (kind: 'bounce' | 'complaint' | 'ooto') => {
      const to = `${kind}@simulator.amazonses.com`;
      const reference = await receipt(to);
      await deliver(h.ctx);
      const event = fake.eventFor(SES_EVENTS[kind], reference);
      event.mail.tags['ses:configuration-set'] = [set];
      fake.put(set, event);
      await work();
      const [suppressed] = await h.ctx.db.select().from(emailSuppressions).where(eq(emailSuppressions.address, to));
      return [(await call('GET', `/messages/${reference}`)).state, suppressed?.reason ?? null];
    };
    expect(await hear('bounce')).toEqual(['bounced', 'hard_bounce']);
    expect(await hear('complaint')).toEqual(['delivered', 'complaint']);
    // After its delivery, a bounce that says nothing: an automatic reply (EM-234).
    expect(await hear('ooto')).toEqual(['delivered', null]);
    // Nothing is left in the queue, and what was kept holds no subject.
    expect(fake.queues.get(set)!.messages).toEqual([]);
    expect(JSON.stringify(await h.ctx.db.select().from(emailProviderEvents))).not.toContain('receipt');
    expect((await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]).toMatchObject({ eventsRefused: 0 });
  });

  it('counts what is no event of its own, stores none of it, and forgets it', async () => {
    const connectionId = await ready();
    const set = `inlet-${connectionId}`;
    fake.queues.get(set)!.messages = [];
    fake.put(set, SES_EVENTS.bounce);
    fake.put(set, 'nonsense', { raw: true });
    await work();
    expect(await h.ctx.db.select().from(emailProviderEvents)).toEqual([]);
    expect(await call('GET', `/connections/${connectionId}`)).toMatchObject({ eventsRefused: 2 });
    fake.reveal();
    expect(fake.queues.get(set)!.messages).toEqual([]);
  });

  it('reads its own events behind a flood of others in one go', async () => {
    const connectionId = await ready();
    const set = `inlet-${connectionId}`;
    const message = await receipt('ada@example.org');
    await deliver(h.ctx);
    const own = fake.queues.get(set)!.messages.splice(0);
    for (let n = 0; n < 450; n += 1) fake.put(set, SES_EVENTS.bounce);
    fake.queues.get(set)!.messages.push(...own);
    await work();
    expect((await call('GET', `/messages/${message}`)).state).toBe('delivered');
    expect(await call('GET', `/connections/${connectionId}`)).toMatchObject({ eventsRefused: 450 });
    expect(fake.queues.get(set)!.messages).toEqual([]);
  });

  it('loses no event and counts none twice when it dies between the queue and the table, on either side (EM-232)', async () => {
    const connectionId = await ready();
    const set = `inlet-${connectionId}`;
    const message = await receipt('ada@example.org');
    await deliver(h.ctx);
    const pull = async (ctx: AppContext) => {
      const pulls = new EventPulls(ctx);
      await pulls.drain();
      await pulls.stop();
    };
    // Before it is stored: it is still in the queue.
    await pull({ ...h.ctx, db: new Proxy(h.ctx.db, { get: (db, name) => (name === 'transaction' ? () => Promise.reject(new Error('This process is dead.')) : Reflect.get(db, name)) }) });
    expect([fake.queues.get(set)!.messages.length > 0, await h.ctx.db.$count(emailProviderEvents)]).toEqual([true, 0]);
    // After, and before it is deleted: it comes again, and is known.
    fake.reveal();
    fake.denied.add('sqs:DeleteMessage');
    await pull(h.ctx);
    expect([fake.queues.get(set)!.messages.length > 0, await h.ctx.db.$count(emailProviderEvents)]).toEqual([true, 1]);
    fake.denied.clear();
    fake.reveal();
    await pull({ ...h.ctx });
    expect([fake.queues.get(set)!.messages, await h.ctx.db.$count(emailProviderEvents)]).toEqual([[], 1]);
    await settleEvents(h.ctx);
    const { events } = await call('GET', `/messages/${message}`);
    expect(events.map(({ type }: { type: string }) => type).sort()).toEqual(['accepted', 'delivered']);
  });

  it('names what a set-up that was refused half-way left at AWS, when the connection or the database goes (EM-006, EM-206)', async () => {
    const { id: connectionId } = await add();
    fake.denied.add('ses:CreateConfigurationSet');
    const refused = await call('POST', `/connections/${connectionId}/setup-events`, { create: true }, 502);
    expect(refused.error).toMatchObject({ code: 'provider_refused', message: expect.stringContaining('ses:CreateConfigurationSet') });
    const left = [{ kind: 'SNS topic', name: `inlet-${connectionId}` }, { kind: 'SQS queue', name: `inlet-${connectionId}` }];
    expect((await call('GET', '/deletion-impact')).remainsAtProvider).toEqual(left.map((one) => ({ connectionId, connection: 'SES', ...one })));
    expect(await call('DELETE', `/connections/${connectionId}`)).toMatchObject({ remainsAtProvider: left });
  });

  it('keeps an event it cannot read while the credential cannot be opened', async () => {
    const connectionId = await ready();
    const message = await receipt('ada@example.org');
    await deliver(h.ctx);
    const pulls = new EventPulls(h.ctx);
    await pulls.drain();
    await pulls.stop();
    // Inlet is started without its key.
    const { credentialEncrypted } = (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!;
    await h.ctx.db.execute(sql`update email_connections set credential_encrypted = 'v1.gone.x.y' where id = ${connectionId}`);
    await settleEvents(h.ctx);
    expect(await h.ctx.db.$count(emailProviderEvents, sql`processed_at is null`)).toBe(1);
    await h.ctx.db.update(emailConnections).set({ credentialEncrypted }).where(eq(emailConnections.id, connectionId));
    await h.ctx.db.execute(sql`update email_provider_events set next_attempt_at = now()`);
    await settleEvents(h.ctx);
    expect((await call('GET', `/messages/${message}`)).state).toBe('delivered');
  });

  it('pauses for a revoked key and a used-up quota, and fails no message', async () => {
    const connectionId = await ready();
    fake.onSend = () => refuses(429, 'TooManyRequestsException', 'Daily message quota exceeded.');
    const first = await receipt('ada@example.org');
    await work();
    expect(await call('GET', `/connections/${connectionId}`)).toMatchObject({ state: 'paused', pausedBy: 'provider', reasons: [{ code: 'quota_used' }], pausedUntil: expect.any(String) });
    // Its end is known, so messages are taken and wait.
    const second = await receipt('grace@example.org');
    fake.onSend = () => undefined;
    await call('POST', `/connections/${connectionId}/resume`);
    fake.onAny = () => refuses(403, 'UnrecognizedClientException', 'The security token included in the request is invalid.');
    await work();
    await checkConnection(h.ctx, connectionId, { now: true });
    expect(await call('GET', `/connections/${connectionId}`)).toMatchObject({ state: 'failing', reasons: [{ code: 'credential_refused' }] });
    for (const message of [first, second]) expect((await call('GET', `/messages/${message}`)).state).toBe('queued');
    fake.onAny = () => undefined;
    await checkConnection(h.ctx, connectionId, { now: true });
    await h.ctx.db.execute(sql`update email_messages set not_before = now() where state = 'queued'`);
    await work();
    for (const message of [first, second]) expect((await call('GET', `/messages/${message}`)).state).toBe('delivered');
  });

  it('shows an account AWS stopped as paused at the next check, and as working once AWS lets it (section 6)', async () => {
    const connectionId = await ready();
    fake.account = { ...fake.account, EnforcementStatus: 'SHUTDOWN' };
    // Read again every quarter of an hour, and told once.
    for (let n = 0; n < 3; n += 1) await checkConnection(h.ctx, connectionId, { now: true });
    const [{ nextCheckAt }] = (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId))) as [{ nextCheckAt: Date }];
    expect(nextCheckAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    expect(await h.ctx.db.select().from(emailIncidents)).toMatchObject([{ kind: 'connection', closedAt: null, figures: { code: 'account_shutdown' } }]);
    expect(await call('GET', `/connections/${connectionId}`)).toMatchObject({ state: 'paused', pausedBy: 'provider', reasons: [{ code: 'account_shutdown' }] });
    fake.account = { ...fake.account, EnforcementStatus: 'HEALTHY' };
    await checkConnection(h.ctx, connectionId, { now: true });
    expect((await call('GET', `/connections/${connectionId}`)).state).toBe('ready');
  });

  it('says that an account serves another email database too, without naming it (section 7)', async () => {
    const connectionId = await ready();
    const other = await newDatabase('Another project');
    const { reasons } = await add(other);
    const shared = reasons.find(({ code }: { code: string }) => code === 'account_shared');
    // The first knows its account by its queue, the second by its key: this key is AWS's example, of no such account.
    expect(shared).toBeUndefined();
    const second = (await call('GET', '/connections', undefined, 200, other)).connections.find((one: { test: boolean }) => !one.test);
    await call('POST', `/connections/${second.id}/setup-events`, { create: true }, 200, other);
    await checkConnection(h.ctx, connectionId, { now: true });
    for (const [one, database] of [[connectionId, id], [second.id, other]]) {
      const view = await call('GET', `/connections/${one}`, undefined, 200, database);
      expect(view).toMatchObject({ state: 'ready', reasons: [{ code: 'account_shared', message: expect.stringContaining('1 other email database of this deployment') }] });
      expect(JSON.stringify(view)).not.toContain('Another project');
    }
  });

  it('offers the identity of the server only where the operator allows it (EM-280)', async () => {
    const fields = (await call('GET', '/providers')).providers.find(({ provider }: { provider: string }) => provider === 'ses').fields.map(({ name }: { name: string }) => name);
    expect(fields).not.toContain('ambient');
    await call('POST', '/connections', { name: 'x', provider: 'ses', settings: { region: REGION, ambient: true } }, 400);
    await call('POST', '/connections', { name: 'x', provider: 'ses', settings: { region: 'evil.example/', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: SECRET } }, 400);
  });

  it('answered the secret nowhere (FD-035)', () => {
    expect(answers.length).toBeGreaterThan(20);
    for (const answer of answers) expect(answer).not.toContain(SECRET);
  });
});
