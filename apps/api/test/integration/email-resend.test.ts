import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { emailConnections, emailInboundMail, emailMessages, emailProviderEvents, emailSuppressions } from '../../src/db/schema.js';
import { deliveryTimings } from '../../src/services/email/delivery-timings.js';
import { forgetOldEvents } from '../../src/services/email/provider-events.js';
import { EventPulls } from '../../src/services/email/provider-pulls.js';
import { adapters } from '../../src/services/email/providers/registry.js';
import { createResendAdapter, resendAdapter } from '../../src/services/email/providers/resend.js';
import { RESEND_EVENTS } from '../../src/services/email/providers/resend-events.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { domainOf, failure, FakeResend, FULL_KEY, HARD_BOUNCE, mailOf, proxyPage, receivedEvent, resendEvent, SENDING_KEY, signPost } from '../setup/fake-resend.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { deliver, marketingVersion, messagesOf, settleEvents, stageBulk, stateCounts } from '../setup/mail.js';
import { receivingDomain } from '../setup/mailroom.js';

/** A connection to Resend as a person makes it, through the API, with the queue behind it (EM-290 to EM-296, Email Delivery section 6). */

const DOMAIN = 'mail.example.com';

describe('a Resend connection', () => {
  let h: Harness;
  let id: string;
  let fake: FakeResend;
  const repeats = deliveryTimings.firstRepeatMs;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(async () => {
    adapters.set('resend', resendAdapter);
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
    fake = await new FakeResend().start();
    fake.domains = [domainOf(DOMAIN)];
    adapters.set('resend', createResendAdapter({ origin: fake.origin }));
    const project = await createProject(h, 'Shop');
    const made = await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' });
    expect(made.statusCode, made.body).toBe(201);
    id = made.json().id;
  });
  afterEach(async () => {
    deliveryTimings.firstRepeatMs = repeats;
    await fake.stop();
  });

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  /** Added through the API, then with a verified domain, which piece 9 will write, and a sender on every stream. */
  const connect = async (settings: object = {}): Promise<{ connectionId: string; senderId: string }> => {
    const made = await call('POST', '/connections', { name: 'Resend', provider: 'resend', settings: { apiKey: FULL_KEY, ...settings } });
    expect(made.statusCode, made.body).toBe(201);
    const connectionId = made.json().id as string;
    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values (${newId('emailDomain')}, ${id}, ${connectionId}, ${DOMAIN}, 'verified')`);
    expect((await call('POST', `/connections/${connectionId}/setup-events`, { create: true })).statusCode).toBe(200);
    const senderId = (await call('POST', '/senders', { label: 'Harbour', fromName: 'Harbour', fromAddress: `hello@${DOMAIN}`, postalAddress: '1 Quay Street' })).json().id as string;
    for (const stream of ['transactional', 'service', 'marketing']) await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${connectionId}, default_sender_id = ${senderId} where email_database_id = ${id} and stream = ${stream}`);
    return { connectionId, senderId };
  };
  const connection = async (connectionId: string) => (await call('GET', `/connections/${connectionId}`)).json();
  const content = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };
  const send = async (to: string): Promise<string> => {
    const answer = await call('POST', '/messages', { to, content });
    expect(answer.statusCode, answer.body).toBe(202);
    return answer.json().id;
  };
  const read = async (messageId: string) => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, messageId)))[0]!;
  const post = (connectionId: string, eventId: string, payload: object, secret: string, at?: number) => {
    const body = JSON.stringify(payload);
    return h.app.inject({ method: 'POST', url: `/v1/email-provider-events/${connectionId}`, headers: { 'content-type': 'application/json', ...signPost(secret, eventId, body, at) }, payload: body });
  };

  it('is connected, sets up its events, sends a receipt and hears that it bounced; no answer holds a secret (EM-293, FD-035)', async () => {
    const { connectionId } = await connect();
    const [webhook] = fake.webhooks;
    expect(webhook).toMatchObject({ endpoint: `https://inlet.example.com/v1/email-provider-events/${connectionId}`, events: RESEND_EVENTS });
    const view = await connection(connectionId);
    expect(view).toMatchObject({ state: 'ready', transactionalOnly: [], settings: { webhookId: webhook!.id }, eventAddress: webhook!.endpoint });
    const secret = String(webhook!.signing_secret);
    for (const path of ['/connections', '/providers', '/activity']) expect((await call('GET', path)).body).not.toMatch(new RegExp(`${FULL_KEY}|${secret.slice(6, 20)}`));

    const message = await send('ada@example.org');
    await deliver(h.ctx);
    expect(await read(message)).toMatchObject({ state: 'accepted', providerMessageId: fake.sent[0]!.id });
    expect(fake.sent[0]!.reference).toBe(message);
    const bounce = resendEvent('email.bounced', message, { ...HARD_BOUNCE, email_id: fake.sent[0]!.id });
    // Forged, of another secret, six minutes old; then real, five times.
    const refused = [await post(connectionId, 'msg_1', bounce, 'whsec_plJ3nmyCDGBKInavdOK15jsl'), await post(connectionId, 'msg_1', bounce, secret, Date.now() - 6 * 60_000)];
    expect(refused.map(({ statusCode }) => statusCode)).toEqual([401, 401]);
    for (let n = 0; n < 5; n += 1) expect((await post(connectionId, 'msg_1', bounce, secret)).statusCode).toBe(200);
    await settleEvents(h.ctx);
    expect(await read(message)).toMatchObject({ state: 'bounced' });
    expect((await h.ctx.db.select().from(emailSuppressions)).map(({ address, reason }) => `${address} ${reason}`)).toEqual(['ada@example.org hard_bounce']);
    expect(await h.ctx.db.$count(emailProviderEvents)).toBe(1);

    // Its name and its limits change, the webhook it created is still known.
    expect((await call('PATCH', `/connections/${connectionId}`, { settings: { dailyLimit: 100 } })).json().settings).toEqual({ dailyLimit: 100, webhookId: webhook!.id });
  });

  it('receives for a domain from its set-up until it is deleted, and for the others of the connection all the same (EM-247, EM-297)', async () => {
    const { connectionId } = await connect();
    fake.domains.push(domainOf('in.example.com'), domainOf('in.example.net'));
    const added = [];
    for (const domain of ['in.example.com', 'in.example.net']) {
      const answer = await call('POST', '/receiving-domains', { connectionId, domain });
      expect([answer.statusCode, answer.json().record], answer.body).toEqual([201, null]);
      added.push(answer.json().id as string);
      const done = await call('POST', `/receiving-domains/${added.at(-1)}/setup`, { create: true });
      expect(done.json(), done.body).toMatchObject({ created: true, warnings: [], domain: { name: domain, record: { type: 'MX', value: 'inbound-smtp.us-east-1.amazonaws.com', priority: 10 } } });
    }
    expect((await connection(connectionId)).settings).toMatchObject({ webhookId: fake.webhooks[0]!.id, receivingDomains: ['in.example.com', 'in.example.net'] });
    expect((await call('DELETE', `/receiving-domains/${added[0]}`)).json()).toEqual({ deleted: true, remainsAtProvider: [], keptAtProvider: [], keptFor: ['in.example.net'], setUpBy: 'inlet', note: null, problem: null });
    expect((await connection(connectionId)).settings).toMatchObject({ webhookId: fake.webhooks[0]!.id, receivingDomains: ['in.example.net'] });
    expect(fake.domains.map(({ capabilities }) => capabilities)).toMatchObject([{ receiving: 'disabled' }, { receiving: 'disabled' }, { receiving: 'enabled' }]);
    // With the last one, the event that nobody needs any more is said.
    expect((await call('DELETE', `/receiving-domains/${added[1]}`)).json()).toMatchObject({ keptFor: [], note: expect.stringContaining('email.received') });
  });

  it('is told of mail that arrives: nothing changes without a receiving domain, and with one it is never answered and lost (SU-054)', async () => {
    const { connectionId } = await connect();
    const secret = String(fake.webhooks[0]!.signing_secret);
    const arrived = receivedEvent(mailOf('em_1', { to: ['help@in.example.com'] }));
    expect((await post(connectionId, 'msg_1', arrived, secret)).json()).toEqual({ received: 1 });
    await settleEvents(h.ctx);
    expect(await h.ctx.db.select().from(emailProviderEvents)).toMatchObject([{ eventId: 'msg_1', payload: null, processedAt: expect.any(Date) }]);

    // For the ledger, and not among the events.
    await receivingDomain(h.ctx, id, connectionId, 'in.example.com');
    await h.ctx.db.execute(sql`update email_connections set settings = settings || '{"receivingDomains": ["in.example.com"]}' where id = ${connectionId}`);
    expect((await post(connectionId, 'msg_2', arrived, secret)).json()).toEqual({ received: 1 });
    expect(await h.ctx.db.select().from(emailInboundMail)).toMatchObject([{ providerMessageId: 'em_1', recipient: 'help@in.example.com', state: 'stored' }]);
    expect((await post(connectionId, 'msg_3', receivedEvent(mailOf('em_2', { to: ['cy@client.example'] })), secret)).statusCode).toBe(200);
    expect((await h.ctx.db.select().from(emailProviderEvents)).map(({ eventId }) => eventId).sort()).toEqual(['msg_1', 'msg_3']);
    expect((await connection(connectionId)).eventsUnmatched).toBe(1);
    // What the set-up stored stays when a person changes a setting.
    expect((await call('PATCH', `/connections/${connectionId}`, { settings: { dailyLimit: 100 } })).json().settings).toMatchObject({ receivingDomains: ['in.example.com'], dailyLimit: 100 });
  });

  it('accepts 99 of a hundred with an invalid address among them, each once (EM-223, EM-291)', async () => {
    const { senderId } = await connect();
    await stageBulk(h.ctx, id, DOMAIN, await marketingVersion(h.ctx, id, senderId), 100);
    await h.ctx.db.execute(sql`update email_messages set address = 'invalid@example.com', address_normalized = 'invalid@example.com' where email_database_id = ${id} and place = 50`);
    await h.ctx.db.execute(sql`update email_contacts set address = 'invalid@example.com', address_normalized = 'invalid@example.com' where id = (select contact_id from email_messages where email_database_id = ${id} and place = 50)`);
    // The pace of ten calls a second, which this is not about.
    await h.ctx.db.execute(sql`update email_connections set capabilities = jsonb_set(capabilities, '{rate,calls}', '1000') where provider = 'resend'`);
    await deliver(h.ctx);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 99, failed: 1 });
    expect(new Set(fake.sent.map(({ reference }) => reference)).size).toBe(99);
    expect(fake.sent).toHaveLength(99);
    const keys = fake.sends().map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('repeats a batch whose answer was lost under its key, and everybody gets it once (EM-224, EM-292)', async () => {
    deliveryTimings.firstRepeatMs = 1;
    const { senderId } = await connect();
    await stageBulk(h.ctx, id, DOMAIN, await marketingVersion(h.ctx, id, senderId), 30);
    // The messages were taken and the answer never came. The repeat gets it.
    fake.loseAnswer = true;
    await deliver(h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await deliver(h.ctx);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 30 });
    expect(fake.sent).toHaveLength(30);
    const batches = fake.sends();
    expect(batches.length).toBeGreaterThanOrEqual(2);
    expect(new Set(batches.map(({ key, body }) => `${key} ${JSON.stringify(body)}`)).size).toBe(1);
    expect((await messagesOf(h.ctx, id)).map(({ providerMessageId }) => providerMessageId).sort()).toEqual(fake.sent.map(({ id: one }) => one).sort());
  });

  it('sends nobody a second message when what answers a repeat, or a first call, is no answer of Resend’s to it (EM-224)', async () => {
    deliveryTimings.firstRepeatMs = 1;
    const { senderId } = await connect();
    const version = await marketingVersion(h.ctx, id, senderId);
    const again = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await deliver(h.ctx);
    };
    // Taken, and the answer lost. Then a proxy answers in place of Resend, as it would to a message it finds too large.
    await stageBulk(h.ctx, id, DOMAIN, version, 5);
    fake.loseAnswer = true;
    fake.instead = ({ path }) => (path === '/emails/batch' && fake.sent.length > 0 ? proxyPage(413) : null);
    await deliver(h.ctx);
    fake.loseAnswer = false;
    await again();
    expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 5 });
    // Another call under the key is still running, says Resend to the first one Inlet knows of.
    await stageBulk(h.ctx, id, DOMAIN, version, 5, { prefix: 'q', sendingId: 'cmp_2' });
    let running = true;
    fake.instead = ({ path }) => (path === '/emails/batch' && running ? ((running = false), failure(409, 'concurrent_idempotent_requests', 'There is another request in progress with the same idempotency key.')) : null);
    for (let n = 0; n < 5; n += 1) await again();
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 10 });
    expect(fake.sent.map(({ reference }) => reference).sort()).toEqual((await messagesOf(h.ctx, id)).map((message) => message.id).sort());
    expect(new Set(fake.sends().map(({ key }) => key)).size).toBe(2);
  });

  it('tries one message a day while the month’s quota may still be used up, whoever says so, and announces one pause (EM-295)', async () => {
    const { connectionId, senderId } = await connect({ monthlyLimit: 3_000 });
    const nextDay = async () => {
      await h.ctx.db.update(emailConnections).set({ pausedUntil: new Date() }).where(eq(emailConnections.id, connectionId));
      fake.requests = [];
      await deliver(h.ctx);
      return fake.sends().map(({ body }) => (Array.isArray(body) ? body.length : 1));
    };
    await stageBulk(h.ctx, id, DOMAIN, await marketingVersion(h.ctx, id, senderId), 950);
    fake.instead = ({ path }) => (path.startsWith('/emails') ? failure(429, 'monthly_quota_exceeded', 'You have exceeded your monthly email sending quota.') : null);
    await deliver(h.ctx);
    expect(await connection(connectionId)).toMatchObject({ state: 'paused', reasons: [{ code: 'monthly_quota_used' }] });
    expect(await nextDay()).toEqual([1]);
    // The plan goes on and bills the excess, and the limit entered here is reached: one more a day, and not eight batches.
    fake.instead = null;
    fake.usage = { 'x-resend-monthly-quota': '3001' };
    expect([await nextDay(), await nextDay()]).toEqual([[1], [1]]);
    expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedUntil: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString() });
    expect((await h.ctx.db.execute(sql`select count(*)::int as n from email_incidents where kind = 'connection'`)).rows).toEqual([{ n: 1 }]);
    // A check of the account does not end it, and the month that begins does.
    expect((await call('POST', `/connections/${connectionId}/check`)).json().state).toBe('paused');
    fake.usage = { 'x-resend-monthly-quota': '1' };
    expect((await nextDay()).reduce((sum, n) => sum + n, 0)).toBeGreaterThan(100);
    expect((await connection(connectionId)).state).toBe('ready');
  });

  it('pauses until midnight in UTC when the day’s quota is used up, and until tried again when the month’s is; every message waits (EM-295)', async () => {
    const { connectionId } = await connect({ monthlyLimit: 3_000 });
    fake.instead = ({ path }) => (path === '/emails' ? failure(429, 'daily_quota_exceeded', 'You have exceeded your daily email sending quota.') : null);
    const message = await send('ada@example.org');
    await deliver(h.ctx);
    expect((await read(message)).state).toBe('queued');
    expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedBy: 'provider', pausedUntil: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString(), reasons: [{ code: 'daily_quota_used' }] });

    // It renews. The answer that takes the message says that the month's is used up: the next one waits.
    fake.instead = null;
    fake.usage = { 'x-resend-monthly-quota': '3000' };
    await h.ctx.db.update(emailConnections).set({ pausedUntil: new Date() }).where(eq(emailConnections.id, connectionId));
    await deliver(h.ctx);
    expect((await read(message)).state).toBe('accepted');
    expect(await connection(connectionId)).toMatchObject({ state: 'paused', reasons: [{ code: 'monthly_quota_used' }] });
    const next = await send('ben@example.org');
    await deliver(h.ctx);
    expect((await read(next)).state).toBe('queued');
    expect(fake.sent).toHaveLength(1);
  });

  it('pauses on a revoked key and fails nothing; one unverified domain stops nothing else (EM-211)', async () => {
    const { connectionId } = await connect();
    fake.instead = ({ path }) => (path === '/emails' ? failure(403, 'validation_error', `The \`${DOMAIN}\` domain is not verified. Please, add and verify your domain.`) : null);
    const first = await send('ada@example.org');
    await deliver(h.ctx);
    expect((await read(first)).state).toBe('queued');
    expect((await connection(connectionId)).state).toBe('ready');
    await h.ctx.db.execute(sql`update email_domains set paused_until = now()`);
    fake.instead = ({ path }) => (path === '/emails' ? failure(401, 'validation_error', 'API key is invalid') : null);
    await deliver(h.ctx);
    expect((await read(first)).state).toBe('queued');
    expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedUntil: null, reasons: [{ code: 'credential_refused' }] });
  });

  it('carries no marketing while Resend tracks its domain, or while nobody has said that it does not (EM-215, EM-294)', async () => {
    const { connectionId, senderId } = await connect();
    const assign = () => call('PUT', '/streams/marketing', { connectionId, defaultSenderId: senderId });
    const check = async () => {
      await h.ctx.db.update(emailConnections).set({ lastCheckAt: null }).where(eq(emailConnections.id, connectionId));
      return (await call('POST', `/connections/${connectionId}/check`)).json();
    };
    // Of another application on the same account: not Inlet's.
    fake.domains.push(domainOf('shop.example', { open_tracking: true }));
    expect((await check()).transactionalOnly).toEqual([]);
    fake.domains[0]!.click_tracking = true;
    expect((await check()).transactionalOnly).toMatchObject([{ code: 'provider_tracking' }]);
    expect((await assign()).json().error.code).toBe('connection_not_ready');
    const patch = async (settings: object) => (await call('PATCH', `/connections/${connectionId}`, { settings })).json();
    expect(await patch({ apiKey: SENDING_KEY })).toMatchObject({ state: 'limited', transactionalOnly: [{ code: 'provider_tracking_unverified' }] });
    expect(await patch({ trackingOff: true })).toMatchObject({ state: 'limited', transactionalOnly: [] });
    expect((await assign()).statusCode).toBe(200);
  });

  it('sends no marketing from a domain whose tracking nobody has read yet, whenever it was added (EM-215, EM-294)', async () => {
    const { connectionId, senderId } = await connect();
    const check = async () => {
      await h.ctx.db.update(emailConnections).set({ lastCheckAt: null }).where(eq(emailConnections.id, connectionId));
      return (await call('POST', `/connections/${connectionId}/check`)).json();
    };
    // Brought in after the last check: Resend tracks one of them.
    for (const name of ['quiet.example', 'tracked.example']) {
      fake.domains.push(domainOf(name, { open_tracking: name === 'tracked.example' }));
      await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values (${newId('emailDomain')}, ${id}, ${connectionId}, ${name}, 'verified')`);
    }
    const version = await marketingVersion(h.ctx, id, senderId);
    await stageBulk(h.ctx, id, DOMAIN, version, 3);
    await stageBulk(h.ctx, id, 'quiet.example', version, 3, { prefix: 'q', sendingId: 'cmp_2' });
    await stageBulk(h.ctx, id, 'tracked.example', version, 3, { prefix: 't', sendingId: 'cmp_3', stream: 'service' });
    await deliver(h.ctx);
    const left = async () => (await messagesOf(h.ctx, id)).filter(({ state }) => state === 'accepted').map(({ senderDomain }) => senderDomain).sort();
    expect(await left()).toEqual(Array(3).fill(DOMAIN));
    const { messages } = (await call('POST', '/messages/search', { state: 'queued' })).json();
    expect(messages).toHaveLength(6);
    for (const { waitingFor } of messages) expect(waitingFor).toEqual({ reason: 'domain', until: expect.any(String) });
    await h.ctx.db.execute(sql`insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain, postal_address) values ('snd_quiet', ${id}, 'Quiet', 'Quiet', 'hello@quiet.example', 'quiet.example', '1 Quay Street')`);
    const domainRow = async () => (await call('POST', '/preflight', { kind: 'marketing', senderId: 'snd_quiet', content: { en: { format: 'text', subject: 'News', preheader: '', text: 'News.' } } })).json().checks.find(({ check: row }: { check: string }) => row === 'domain');
    expect(await domainRow()).toMatchObject({ status: 'failure', findings: [{ message: expect.stringContaining('not track opens and clicks on quiet.example') }] });
    // The check finds one of them tracked: neither leaves until that ends.
    expect((await check()).transactionalOnly).toMatchObject([{ code: 'provider_tracking' }]);
    await deliver(h.ctx);
    expect(await left()).toHaveLength(3);
    fake.domains.at(-1)!.open_tracking = false;
    expect((await check()).transactionalOnly).toEqual([]);
    await deliver(h.ctx);
    expect(await left()).toHaveLength(9);
    expect(await domainRow()).toMatchObject({ status: 'pass' });
  });

  it('keeps nothing that names the recipients of other applications of the account, nor of its other email databases (EM-233)', async () => {
    const { connectionId } = await connect();
    const secret = String(fake.webhooks[0]!.signing_secret);
    const message = await send('ada@example.org');
    await deliver(h.ctx);
    const about = (reference: string | null, to: string) => resendEvent('email.bounced', reference, { to: [to], tags: reference === null ? { customer: to } : { inlet_message: reference }, bounce: { type: 'Permanent', subType: 'General', message: `${to} is unknown`, diagnosticCode: [`smtp; 550 5.1.1 <${to}>`] } });
    for (const [n, payload] of [about(null, 'cy@client.example'), about('msg_of_another_database', 'cy@client.example'), about(message, 'ada@example.org')].entries()) expect((await post(connectionId, `msg_${n}`, payload, secret)).statusCode).toBe(200);
    await settleEvents(h.ctx);
    expect((await read(message)).state).toBe('bounced');
    const rows = await h.ctx.db.select().from(emailProviderEvents).orderBy(emailProviderEvents.eventId);
    expect(rows.map(({ processedAt }) => processedAt === null)).toEqual([true, true, false]);
    expect(JSON.stringify(rows)).not.toContain('client.example');
    // Both are counted when their week is over, as any that found no message.
    await h.ctx.db.execute(sql`update email_provider_events set received_at = now() - interval '7 days 1 minute'`);
    await forgetOldEvents(h.ctx);
    expect((await connection(connectionId)).eventsUnmatched).toBe(2);
  });

  it('says in Resend’s absence that it did not answer, and is no error of the server', async () => {
    const { connectionId } = await connect();
    await fake.stop();
    const answer = await call('POST', `/connections/${connectionId}/setup-events`, { create: true });
    expect(answer.json().error).toMatchObject({ code: 'provider_refused', message: expect.stringContaining('Nothing was sent to it.') });
  });

  it('reads after an outage what the webhook could not post (EM-235)', async () => {
    const { connectionId } = await connect();
    const message = await send('ada@example.org');
    await deliver(h.ctx);
    const now = new Date().toISOString();
    fake.events = [{ id: 'msg_missed', type: 'email.delivered', status: 'failed', created_at: now, payload: resendEvent('email.delivered', message) }];
    await h.ctx.db.update(emailConnections).set({ createdAt: new Date(Date.now() - 600_000), lastEventAt: null }).where(eq(emailConnections.id, connectionId));
    const pulls = new EventPulls(h.ctx);
    await pulls.drain();
    await pulls.stop();
    await settleEvents(h.ctx);
    expect((await read(message)).state).toBe('delivered');
  });

  it('describes its form, and refuses a key or a secret of another form without repeating it', async () => {
    const form = (await call('GET', '/providers')).json().providers.find(({ provider }: { provider: string }) => provider === 'resend');
    expect(form.fields.map(({ name }: { name: string }) => name)).toEqual(['apiKey', 'signingSecret', 'dailyLimit', 'monthlyLimit', 'region', 'trackingOff']);
    expect(form.notes[0]).toBe('Resend keeps account data in the United States whatever region sends the mail.');
    const refused = await call('POST', '/connections', { name: 'Resend', provider: 'resend', settings: { apiKey: 'sk_live_secret', signingSecret: 'hush' } });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).not.toMatch(/sk_live_secret|hush/);
  });
});
