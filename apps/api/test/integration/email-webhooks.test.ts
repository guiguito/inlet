import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailContacts, emailIncidents, emailWebhookDeliveries, emailWebhookEndpoints } from '../../src/db/schema.js';
import { chooseTracking } from '../../src/services/email/consent.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { removeContact } from '../../src/services/email/contacts.js';
import { runImports } from '../../src/services/email/imports.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { forgetWebhookDeliveries } from '../../src/services/email/webhook-events.js';
import { claimSql, forgetOldDeliveries, RETRY_AFTER_MINUTES, WebhookSender, webhookTimings } from '../../src/services/email/webhook-sender.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { TEST_DATABASE, TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, signFakeEvent, type FakeEvent } from '../setup/fake-provider.js';
import { campaigns } from '../setup/campaigns.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { beginHold } from '../../src/services/email/hold.js';
import { addPeople, edition } from '../setup/sendings.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { connectFake, databaseRow, deliver, FAKE_SECRET, marketingVersion, settleEvents, stageBulk } from '../setup/mail.js';
import { linkOf, press, visit } from '../setup/public.js';
import { Receiver, verify } from '../setup/webhook-receiver.js';

/** Outbound webhooks (Foundations FD-034, Email EM-130 to EM-132), against a program that receives them. */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };

describe('outbound webhooks', () => {
  let h: Harness;
  let id: string;
  let projectId: string;
  let fake: ReturnType<typeof installFakeProvider>;
  const near = new Receiver();
  const far = new Receiver();
  const times = { ...webhookTimings };

  beforeAll(async () => {
    await Promise.all([near.start(), far.start()]);
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_WEBHOOK_ORIGINS: `${near.origin}/ignored, ${far.origin},https://hooks.example.com`, INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(async () => {
    await h.close();
    await Promise.all([near.stop(), far.stop()]);
  });
  beforeEach(async () => {
    Object.assign(webhookTimings, times, { timeoutMs: 400, restMs: 0 });
    await h.reset();
    near.reset();
    far.reset();
    fake = installFakeProvider();
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
  });

  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (method: Method, path: string, body?: unknown) => {
    const answer = await call(method, path, body);
    expect(answer.statusCode, answer.body).toBeLessThan(300);
    return answer.json();
  };
  const webhook = (more: Record<string, unknown> = {}) => ok('POST', '/webhooks', { name: 'CRM', url: `${near.origin}/crm`, events: ['*'], ...more }) as Promise<{ id: string; secret: string }>;
  const send = (ctx = h.ctx) => new WebhookSender(ctx).drain();
  const deliveries = async (webhookId: string, query = '') => (await ok('GET', `/webhooks/${webhookId}/deliveries${query}`)).deliveries;
  const rows = () => h.ctx.db.select().from(emailWebhookDeliveries).orderBy(emailWebhookDeliveries.createdAt);
  const endpoint = async (webhookId: string) => (await h.ctx.db.select().from(emailWebhookEndpoints).where(eq(emailWebhookEndpoints.id, webhookId)))[0]!;
  /** As if the wait before the next attempt were over. */
  const later = () => h.ctx.db.execute(sql`update email_webhook_deliveries set next_attempt_at = now() where status = 'pending'`);
  /** Deliveries of nothing in particular, already due. */
  const stage = (webhookId: string, n: number) =>
    h.ctx.db.execute(sql`insert into email_webhook_deliveries (id, endpoint_id, event, occurred_at, data) select ${webhookId} || '-' || i, ${webhookId}, 'contact.created', now(), jsonb_build_object('n', i) from generate_series(1, ${n}) i`);
  const ada = { address: 'Ada@example.com', userId: 'user-1' };

  describe('who may do what (7.2) and what is refused', () => {
    const body = () => ({ name: 'CRM', url: `${near.origin}/crm`, events: ['contact.created'] });

    it('lets a person create, change, rotate and resume, a key read, pause, test, redeliver and delete, and nobody below an Admin', async () => {
      const { id: made } = await webhook();
      const key = (await createCredential(h, projectId, 'secret')).secret;
      const at = `/v1/email-databases/${id}/webhooks`;
      const asKey = (method: Method, path: string, payload?: unknown) => withKey(h.app, key, method, `${at}${path}`, payload);
      for (const [method, path, payload] of [['POST', '', body()], ['PATCH', `/${made}`, { name: 'x' }], ['PATCH', `/${made}`, { url: `${far.origin}/mine` }], ['POST', `/${made}/rotate`], ['POST', `/${made}/resume`]] as [Method, string, unknown?][]) {
        const refused = await asKey(method, path, payload);
        expect([refused.statusCode, errorCode(refused)], `${method} ${path}`).toEqual([403, 'insufficient_scope']);
      }
      expect((await asKey('GET', '')).json()).toMatchObject({ webhooks: [{ id: made, state: 'active' }], allowedOrigins: [near.origin, far.origin, 'https://hooks.example.com'], canStoreSecrets: true });
      const test = await asKey('POST', `/${made}/test`);
      expect([test.statusCode, test.json().status, test.json().event]).toEqual([202, 'pending', 'test']);
      expect((await asKey('GET', `/${made}/deliveries`)).json().deliveries).toHaveLength(1);
      expect((await asKey('POST', `/${made}/deliveries/${test.json().id}/redeliver`)).statusCode).toBe(202);
      expect((await asKey('POST', `/${made}/pause`)).json().state).toBe('paused');
      const publishable = (await createCredential(h, projectId, 'publishable')).secret;
      expect((await withKey(h.app, publishable, 'GET', at)).statusCode).toBe(403);

      for (const role of ['viewer', 'creator'] as const) {
        const invitation = (await ok('POST', '/invitations', { role })).token as string;
        expect((await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation}/redeem`, payload: { email: `${role}@inlet.test`, password: 'a-long-password' } })).statusCode).toBeLessThan(300);
        const cookie = await signIn(h.app, `${role}@inlet.test`, 'a-long-password');
        for (const [method, path] of [['GET', ''], ['GET', `/${made}`], ['GET', `/${made}/deliveries`], ['POST', `/${made}/pause`], ['POST', `/${made}/test`], ['DELETE', `/${made}`]] as [Method, string][]) {
          expect((await h.app.inject({ method, url: `${at}${path}`, headers: { cookie } })).statusCode, `${role} ${method} ${path}`).toBe(403);
        }
      }

      const other = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Other' })).json().id;
      expect((await asAdmin(h, 'GET', `/v1/email-databases/${other}/webhooks/${made}`)).statusCode).toBe(404);
      expect((await asAdmin(h, 'POST', `/v1/email-databases/${other}/webhooks/${made}/deliveries/${test.json().id}/redeliver`)).statusCode).toBe(404);
      expect((await asKey('DELETE', `/${made}`)).statusCode).toBe(200);
      expect((await call('GET', `/webhooks/${made}`)).statusCode).toBe(404);
    });

    it('sends nowhere the operator did not list, over nothing but HTTPS, and says what to do', async () => {
      const refusal = async (change: Record<string, unknown>, on = call) => {
        const answer = await on('POST', '/webhooks', { ...body(), ...change });
        expect(answer.statusCode, answer.body).toBe(400);
        return answer.json().error.details[0];
      };
      for (const url of ['https://hooks.example.com.evil.test/x', 'https://hooks.example.com:8443/x', 'https://sub.hooks.example.com/x', 'https://169.254.169.254/latest']) expect((await refusal({ url })).code, url).toBe('origin_not_allowed');
      for (const url of ['http://hooks.example.com/x', 'https://a:b@hooks.example.com/x', 'https://hooks.example.com/x#y', 'ftp://hooks.example.com', 'javascript:1', 'x']) expect((await refusal({ url })).code, url).toBe('invalid_url');
      expect(await refusal({ events: ['contact.created', 'flow.completed'] })).toMatchObject({ path: 'events.1', code: 'not_available_yet', message: expect.stringContaining('flows') });
      expect((await refusal({ events: ['flow.completed'] })).message).toContain('flows');
      expect((await refusal({ events: ['contact.updated'] })).code).toBe('unknown_event');
      expect(await refusal({ filters: { listIds: ['lst_nobody'] } })).toMatchObject({ path: 'filters.listIds.0', code: 'not_found' });
      expect((await webhook({ url: 'https://hooks.example.com/a?token=1' })).id).toMatch(/^whk_/);
      // Shown as where it goes, however it was written.
      const { id: odd } = await webhook({ url: 'https://HOOKS.example.com:443\\@evil.test/a b' });
      expect((await ok('GET', `/webhooks/${odd}`)).url).toBe('https://hooks.example.com/@evil.test/a%20b');
      expect((await ok('PATCH', `/webhooks/${odd}`, { url: 'https://hooks.example.com/\t\nx' })).url).toBe('https://hooks.example.com/x');

      const bare = await createHarness({ INLET_CLICKHOUSE_URL: '', INLET_ENCRYPTION_KEY: '' });
      try {
        const project = await createProject(bare, 'Bare');
        const one = (await asAdmin(bare, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Bare' })).json().id;
        const on = (method: Method, path: string, payload?: unknown) => asAdmin(bare, method, `/v1/email-databases/${one}${path}`, payload);
        expect((await on('GET', '/webhooks')).json()).toEqual({ webhooks: [], allowedOrigins: [], canStoreSecrets: false });
        expect((await refusal({}, on)).message).toMatch(/nowhere yet.*INLET_WEBHOOK_ORIGINS/);
        bare.ctx.env.webhookOrigins.push(near.origin);
        expect(errorCode(await on('POST', '/webhooks', body()))).toBe('encryption_key_missing');
        expect(await bare.ctx.db.$count(emailWebhookEndpoints)).toBe(0);
      } finally {
        await bare.close();
      }
    });

    it('keeps the secret to the answer that makes it, and records each change without the address', async () => {
      const { id: made, secret } = await webhook({ url: `${near.origin}/crm/path-that-is-a-credential` });
      expect(secret).toMatch(/^whsec_[\w-]{43}$/);
      const changed = await ok('PATCH', `/webhooks/${made}`, { name: 'Back office', events: ['message.bounced', '*'], filters: { streams: ['marketing', 'marketing'] } });
      expect(changed).toMatchObject({ name: 'Back office', events: ['*'], filters: { listIds: [], streams: ['marketing'], labels: [] }, secretHint: `…${secret.slice(-4)}` });
      // What is said again is no change.
      await ok('PATCH', `/webhooks/${made}`, { name: 'Back office' });
      const { secret: next } = await ok('POST', `/webhooks/${made}/rotate`);
      await ok('POST', `/webhooks/${made}/pause`);
      await ok('POST', `/webhooks/${made}/pause`);
      await ok('POST', `/webhooks/${made}/resume`);
      const seen = [await ok('GET', '/webhooks'), await ok('GET', `/webhooks/${made}`), await ok('GET', '/activity'), await h.ctx.db.select().from(emailWebhookEndpoints)];
      await ok('DELETE', `/webhooks/${made}`);
      const { activity } = await ok('GET', '/activity');
      expect(activity.map(({ kind }: { kind: string }) => kind)).toEqual(['webhook_deleted', 'webhook_resumed', 'webhook_paused', 'webhook_secret_rotated', 'webhook_changed', 'webhook_created']);
      expect(activity[4]).toMatchObject({ subjectId: made, actor: { kind: 'user' }, details: { name: 'Back office', origin: near.origin, changed: ['name', 'streams'] } });
      expect(JSON.stringify(activity)).not.toContain('credential');
      for (const hidden of [secret, next]) expect(JSON.stringify([seen, activity])).not.toContain(hidden);
    });

    it('holds ten, however many are asked for at once', async () => {
      const answers = await Promise.all(Array.from({ length: 13 }, (_, n) => call('POST', '/webhooks', { ...body(), name: `W${n}` })));
      expect(answers.filter(({ statusCode }) => statusCode === 201)).toHaveLength(10);
      expect(new Set(answers.filter(({ statusCode }) => statusCode !== 201).map(errorCode))).toEqual(new Set(['email_limit_reached']));
    });
  });

  describe('what is told (EM-131, EM-132)', () => {
    const told = async () => (await rows()).map(({ event }) => event).sort();

    it('people: created, asked to confirm, on a list, gone from it, suppressed and deleted, each with who it is', async () => {
      const news = await ok('POST', '/lists', { name: 'News', key: 'news', doubleOptIn: false });
      const beta = await ok('POST', '/lists', { name: 'Beta', key: 'beta', doubleOptIn: true });
      await webhook();
      const { contact: { id: contactId } } = await ok('POST', '/contacts', { ...ada, firstName: 'Ada', attributes: { plan: 'secret-plan' }, subscriptions: [{ list: 'news' }, { list: 'beta' }] });
      await send();
      const person = { contactId, address: 'Ada@example.com', userId: 'user-1' };
      const received = () => near.received.map(({ body: { event, data } }) => ({ event, data })).sort((a, b) => a.event.localeCompare(b.event) || String(a.data.address).localeCompare(String(b.data.address)));
      expect(received()).toEqual([
        { event: 'contact.created', data: { ...person, source: 'user' } },
        { event: 'subscription.confirmed', data: { ...person, listId: news.id, listKey: 'news', previousState: null, state: 'subscribed', source: 'user', viaListId: null } },
        { event: 'subscription.pending', data: { ...person, listId: beta.id, listKey: 'beta', previousState: null, state: 'pending', source: 'user', viaListId: null } },
      ]);
      expect(JSON.stringify(near.received)).not.toMatch(/secret-plan|firstName/);

      near.reset();
      // An edit is no event; nor is what changes nothing.
      await ok('POST', '/contacts', { ...ada, firstName: 'Ada L.', subscriptions: [{ list: 'news' }] });
      // As a mail client does, twice.
      const database = await databaseRow(h.ctx, id);
      const link = await linkOf(h.ctx, database, 'unsubscribe', ada.address, { listId: news.id });
      for (let n = 0; n < 2; n += 1) expect((await press(h.app, link, { 'List-Unsubscribe': 'One-Click' })).statusCode).toBe(200);
      await ok('POST', '/suppressions', { address: ada.address, note: 'by phone' });
      await ok('POST', '/suppressions', { address: ada.address });
      await ok('POST', '/suppressions', { address: 'stranger@example.com' });
      await send();
      expect(received()).toMatchObject([
        { event: 'contact.suppressed', data: { ...person, reason: 'manual', source: 'user', messageId: null } },
        { event: 'contact.suppressed', data: { contactId: null, address: 'stranger@example.com', userId: null } },
        { event: 'subscription.ended', data: { ...person, listKey: 'news', previousState: 'subscribed', state: 'unsubscribed', source: 'mail_client' } },
      ]);
      expect(JSON.stringify(near.received)).not.toContain('by phone');

      near.reset();
      await ok('DELETE', `/contacts/${contactId}`);
      // Whoever comes back takes back what they had left, which ends nothing.
      await ok('POST', '/contacts', { address: ada.address });
      await send();
      expect(received().map(({ event, data }) => [event, data.address])).toEqual([['contact.created', 'Ada@example.com'], ['contact.deleted', 'Ada@example.com']]);
    });

    it('messages: accepted, delivered, bounced, complained and failed, once each, and no test', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      await webhook();
      const { contact: { id: contactId } } = await ok('POST', '/contacts', ada);
      const content = { en: { format: 'text', subject: 'Your code', preheader: '', text: 'The code is marmalade.' } };
      const message = async (to: string) => (await ok('POST', '/messages', { to, content, labels: ['receipt'] })).id as string;
      const [first, second, third] = [await message(ada.address), await message('bob@example.com'), await message('eve@example.com')];
      await deliver(h.ctx);
      await ok('POST', '/tests', { to: ['admin@inlet.test'], content });
      await deliver(h.ctx);
      let n = 0;
      const happens = async (...events: FakeEvent[]) => {
        const payload = JSON.stringify(events.map((event) => ({ id: `evt-${(n += 1)}`, ...event })));
        expect((await h.app.inject({ method: 'POST', url: `/v1/email-provider-events/${connectionId}`, headers: { 'content-type': 'application/json', ...signFakeEvent(FAKE_SECRET, payload) }, payload })).statusCode).toBe(200);
        await settleEvents(h.ctx);
      };
      await happens({ type: 'delivered', reference: first }, { type: 'delivered', reference: first });
      await happens({ type: 'complained', reference: first });
      await happens({ type: 'bounced', reference: second, bounceClass: 'soft', diagnostic: '452 mailbox full' }, { type: 'failed', reference: third, diagnostic: 'gave up' });
      await happens({ type: 'bounced', reference: second, bounceClass: 'hard', diagnostic: '550 5.1.1 no such user' });
      await send();
      const of = (reference: string) => near.received.filter(({ body }) => body.data.messageId === reference && body.event.startsWith('message.')).map(({ body }) => body);
      expect(of(first).map(({ event }) => event).sort()).toEqual(['message.accepted', 'message.complained', 'message.delivered']);
      expect(of(first)[0]!.data).toEqual({
        contactId, address: 'Ada@example.com', userId: 'user-1', messageId: first, stream: 'transactional', sendingKind: 'transactional', sendingId: null, listId: null, labels: ['receipt'], language: 'en', providerMessageId: expect.stringMatching(/^fake-/), test: false,
      });
      const bounces = of(second).filter(({ event }) => event === 'message.bounced').map(({ data }) => [data.bounceClass, data.diagnostic, data.contactId, data.address]);
      expect(bounces.sort()).toEqual([['hard', '550 5.1.1 no such user', null, 'bob@example.com'], ['soft', '452 mailbox full', null, 'bob@example.com']]);
      expect(of(third).find(({ event }) => event === 'message.failed')!.data).toMatchObject({ reason: 'provider_failed', diagnostic: 'gave up' });
      // One that says nothing of why may be followed by the delivery (EM-234): both are told, the second holds.
      const fourth = await message('fay@example.com');
      await deliver(h.ctx);
      await happens({ type: 'bounced', reference: fourth, bounceClass: 'undetermined', diagnostic: 'Out of office' });
      await happens({ type: 'delivered', reference: fourth });
      await send();
      const said = of(fourth).sort((x, y) => x.occurredAt.localeCompare(y.occurredAt)).map(({ event, data }) => [event, data.bounceClass]);
      expect(said).toEqual([['message.accepted', undefined], ['message.bounced', 'undetermined'], ['message.delivered', undefined]]);
      const suppressed = near.received.filter(({ body }) => body.event === 'contact.suppressed').map(({ body: { data } }) => [data.address, data.reason, data.messageId]);
      expect(suppressed.sort()).toEqual([['Ada@example.com', 'complaint', first], ['bob@example.com', 'hard_bounce', second]]);
      // Never what a message says (EM-132), and nothing of the test written to the team. A word: digits are in signatures too.
      expect(JSON.stringify(near.received)).not.toMatch(/marmalade|Your code|admin@inlet/);
      for (const { headers, raw } of near.received) expect(raw).toContain(String(headers['inlet-webhook-id']));
    });

    it('a click of a person who is tracked individually, and of nobody else, nor a machine’s', async () => {
      await h.ctx.db.execute(sql`update email_databases set track_clicks = 'individual', track_opens = 'individual' where id = ${id}`);
      const fake = installFakeProvider();
      const { senderId, domain } = await connectFake(h.ctx, id);
      const { listId } = await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', '[One](https://shop.example/one), [two](https://shop.example/two), [three](https://shop.example/three)'), 2);
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted', user_id = 'u1' where address_normalized = 'p1@example.com'`);
      await deliver(h.ctx);
      await h.ctx.db.execute(sql`update email_messages set accepted_at = accepted_at - interval '1 hour', created_at = created_at - interval '1 hour'`);
      await webhook({ events: ['message.clicked'] });
      for (const { to, text } of fake.accepted) {
        const [path] = /\/e\/l\/[\w.-]+/.exec(text!)!;
        await visit(h.app, path, BROWSER);
        await visit(h.app, path, BROWSER, 'HEAD');
        expect(to.address).toContain('@example.com');
      }
      await flushTracking(h.ctx);
      await send();
      expect(near.received.map(({ body }) => body)).toEqual([
        expect.objectContaining({ event: 'message.clicked', data: expect.objectContaining({ address: 'p1@example.com', userId: 'u1', listId, stream: 'marketing', url: 'https://shop.example/one', linkId: expect.stringMatching(/^lnk_/), count: 1 }) }),
      ]);
    });

    it('no click any more of a person who withdrew their agreement, one that waited included (EM-251)', async () => {
      await h.ctx.db.execute(sql`update email_databases set track_clicks = 'individual' where id = ${id}`);
      const fake = installFakeProvider();
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', '[One](https://shop.example/one), [two](https://shop.example/two), [three](https://shop.example/three)'), 2);
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
      await deliver(h.ctx);
      await h.ctx.db.execute(sql`update email_messages set accepted_at = accepted_at - interval '1 hour', created_at = created_at - interval '1 hour'`);
      const { id: made } = await webhook({ events: ['message.clicked', 'contact.suppressed'] });
      await ok('POST', `/webhooks/${made}/pause`);
      for (const { text } of fake.accepted) await visit(h.app, /\/e\/l\/[\w.-]+/.exec(text!)![0], BROWSER);
      await flushTracking(h.ctx);
      await ok('POST', '/suppressions', { address: 'p1@example.com' });
      expect(await told()).toEqual(['contact.suppressed', 'message.clicked', 'message.clicked']);
      await contactTransaction(h.ctx, async (tx) => {
        const [contact] = await tx.select().from(emailContacts).where(eq(emailContacts.addressNormalized, 'p1@example.com')).for('update');
        await chooseTracking(tx, contact!, 'refused', { source: 'public_page', actor: { userId: null, credentialId: null } });
      });
      await ok('POST', `/webhooks/${made}/resume`);
      await send();
      expect(near.received.map(({ body }) => [body.event, body.data.address]).sort()).toEqual([['contact.suppressed', 'p1@example.com'], ['message.clicked', 'p2@example.com']]);
    });

    it('an issue or a campaign that is paused, held, over or failed, once each with two workers, with figures and nobody in it (EM-131)', async () => {
      const c = await campaigns(h);
      id = c.id;
      const all = await webhook();
      const other = (await ok('POST', '/lists', { name: 'Other' })).id;
      // A limit by list or stream holds for them as for messages.
      const filters = { labels: [], streams: ['marketing'], listIds: [other] };
      const elsewhere = await webhook({ url: `${far.origin}/crm`, events: ['sending.finished', 'sending.paused', 'sending.held', 'sending.failed'], filters });
      await addPeople(h.ctx, id, 40, { lists: [c.listId] });
      const told = async (webhookId = all.id) => (await rows()).filter(({ event, endpointId }) => event.startsWith('sending.') && endpointId === webhookId).map(({ event, data, contactId, addressHash }) => [event, data, contactId, addressHash] as const);
      const twice = () => Promise.all([drainSendings(h.ctx), drainSendings(h.ctx)]);
      const { id: campaign, key } = await c.write({ name: 'Offline mode', plan: { steps: [{ percent: 50 }, { rest: true }], release: 'by_itself' } });
      await c.ok('POST', `/sendings/${campaign}/send`, { confirmRecipientCount: 40 });
      await c.leave();
      const about = { sendingId: campaign, sendingKind: 'campaign', name: 'Offline mode', key, newsletterId: null, stream: 'marketing', listId: c.listId };
      await c.ok('POST', `/sendings/${campaign}/pause`, {});
      await c.ok('POST', `/sendings/${campaign}/resume`, {});
      await c.ok('POST', `/sendings/${campaign}/hold`);
      await c.ok('POST', `/sendings/${campaign}/confirm`, { confirmRecipientCount: 20 });
      await c.heard(campaign, { bounced: 12 });
      await twice();
      const guard = { by: 'guard', until: null, bounces: { crossed: true, count: 12, of: 20, limitPercent: 2 }, complaints: { crossed: false, count: 0, of: 8, limitPercent: 0.1 } };
      expect(await told()).toEqual([
        ['sending.paused', { ...about, state: 'paused', by: 'person', until: null }, null, null], ['sending.held', { ...about, state: 'held', reason: 'wave_held' }, null, null], ['sending.paused', { ...about, state: 'paused', ...guard }, null, null],
      ]);
      // Stopped by a person, it is over once the last message is canceled.
      await c.ok('POST', `/sendings/${campaign}/stop`);
      await twice();
      await twice();
      const figures = { recipients: 40, accepted: 20, delivered: 8, bouncedHard: 12, bouncedSoft: 0, complained: 0, unsubscribed: 0, failed: 0, unknown: 0, canceled: 20, skipped: 0 };
      expect((await told()).slice(3)).toEqual([['sending.finished', { ...about, state: 'stopped', figures }, null, null]]);

      const { id: second } = await c.write({ name: 'Second' });
      const { recipients } = await c.ok('POST', `/sendings/${second}/preflight`, {});
      fake.answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'No p1@example.com.' });
      await c.ok('POST', `/sendings/${second}/send`, { confirmRecipientCount: recipients });
      await drainSendings(h.ctx);
      await deliver(h.ctx);
      await twice();
      expect((await told()).slice(4).map(([event, data]) => [event, data.state, (data.figures as Record<string, number>).failed])).toEqual([['sending.failed', 'failed', recipients]]);
      expect(JSON.stringify(await told())).not.toMatch(/@|Ada|ctc_/);
      expect(await told(elsewhere.id)).toEqual([]);
      await send();
      expect(near.received.filter(({ body }) => body.event.startsWith('sending.'))).toHaveLength(5);
    });

    it('an issue that is held for one reason and then another, when a key may send no more and when a backup is restored, and a pause for complaints (EM-131)', async () => {
      const c = await campaigns(h);
      id = c.id;
      await webhook({ events: ['sending.finished', 'sending.paused', 'sending.held', 'sending.failed'] });
      const told = async () => (await rows()).map(({ event, data }) => [event, data] as const);
      await c.ok('PATCH', '', { keySending: true });
      const { id: newsletterId, listId } = await c.ok('POST', '/newsletters', { name: 'Notes', senderId: c.senderId });
      await addPeople(h.ctx, id, 60, { lists: [listId] });
      const { id: issue, key } = await c.ok('POST', `/newsletters/${newsletterId}/issues`, { name: 'Tides', content: { en: edition('Tides', 'Hello') }, plan: { steps: [{ percent: 50 }, { rest: true }], release: 'by_itself' } });
      expect((await c.byKey('POST', `/sendings/${issue}/send`, { confirmRecipientCount: 60 })).statusCode).toBe(200);
      await c.leave();
      const about = { sendingId: issue, sendingKind: 'issue', name: 'Tides', key, newsletterId, stream: 'marketing', listId };
      await c.ok('PATCH', '', { keySending: false });
      expect(await told()).toEqual([['sending.held', { ...about, state: 'held', reason: 'key_sending_off' }]]);
      await c.ok('POST', `/sendings/${issue}/confirm`, { confirmRecipientCount: 30 });
      await c.heard(issue, { complained: 6 });
      await drainSendings(h.ctx);
      expect((await told()).slice(1)).toEqual([['sending.paused', { ...about, state: 'paused', by: 'guard', until: null, bounces: expect.objectContaining({ crossed: false }), complaints: { crossed: true, count: 6, of: 30, limitPercent: 0.1 } }]]);
      // Twice under one label: once told.
      const restored = { ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: '2026-12-25' } };
      for (let n = 0; n < 2; n += 1) await beginHold(restored);
      expect((await told()).slice(2)).toEqual([['sending.held', { ...about, state: 'held', reason: 'restored_from_backup' }]]);
    });

    it('only what each endpoint asked for, by event, list, stream and label', async () => {
      const news = await ok('POST', '/lists', { name: 'News', key: 'news', doubleOptIn: false });
      await ok('POST', '/lists', { name: 'Beta', key: 'beta', doubleOptIn: false });
      await webhook({ url: `${near.origin}/news`, filters: { listIds: [news.id] } });
      await webhook({ url: `${near.origin}/created`, events: ['contact.created'] });
      await webhook({ url: `${near.origin}/receipts`, events: ['message.accepted', 'subscription.confirmed'], filters: { labels: ['receipt'], streams: ['transactional'] } });
      await webhook({ url: `${near.origin}/marketing`, events: ['message.accepted'], filters: { streams: ['marketing'] } });
      await connectFake(h.ctx, id);
      await ok('POST', '/contacts', { ...ada, subscriptions: [{ list: 'news' }, { list: 'beta' }] });
      const content = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };
      for (const labels of [['receipt', 'eu'], ['alert'], []]) await ok('POST', '/messages', { to: ada.address, content, labels });
      await deliver(h.ctx);
      await send();
      // A message of no list is not one of this list; a contact is about no list, and `*` asked for it.
      expect(near.events('/news').sort()).toEqual(['contact.created', 'subscription.confirmed']);
      expect(near.events('/created')).toEqual(['contact.created']);
      expect(near.events('/receipts').sort()).toEqual(['message.accepted', 'subscription.confirmed', 'subscription.confirmed']);
      expect(near.events('/marketing')).toEqual([]);
    });

    it('nothing more of a list that is deleted, and no other list in its place', async () => {
      const beta = await ok('POST', '/lists', { name: 'Beta', key: 'beta', doubleOptIn: false });
      await ok('POST', '/lists', { name: 'News', key: 'news', doubleOptIn: false });
      const { id: made } = await webhook({ events: ['subscription.confirmed', 'subscription.ended'], filters: { listIds: [beta.id] } });
      await ok('POST', '/contacts', { ...ada, subscriptions: [{ list: 'beta' }] });
      await ok('DELETE', `/lists/${beta.id}?confirm=Beta`);
      await ok('POST', '/contacts', { ...ada, subscriptions: [{ list: 'news' }] });
      // Taking its people off it is no news of each (EM-131).
      expect((await rows()).map(({ event, data }) => [event, data.listKey])).toEqual([['subscription.confirmed', 'beta']]);
      // It can still be changed, and what it was limited to said again.
      expect(await ok('PATCH', `/webhooks/${made}`, { name: 'Beta team', filters: { listIds: [beta.id] } })).toMatchObject({ name: 'Beta team', filters: { listIds: [beta.id] } });
    });

    it('an import and a batch as one contact at a time, and nothing of what was rolled back or of another database', async () => {
      const other = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Other' })).json().id;
      await webhook();
      const [list] = (await ok('GET', '/lists')).lists;
      await asAdmin(h, 'POST', `/v1/email-databases/${other}/contacts`, ada);
      expect((await call('POST', '/contacts', { address: 'x@example.com', subscriptions: [{ list: 'none' }] })).statusCode).toBe(404);
      expect(await told()).toEqual([]);

      const upload = await ok('POST', '/imports', { csv: 'email\none@example.com\ntwo@example.com\nnot an address\n' });
      await ok('POST', `/imports/${upload.id}/start`, { columns: [{ column: 0, to: 'address' }], list: list.id, consent: 'Signed at the fair' });
      await runImports(h.ctx);
      expect(await told()).toEqual(['contact.created', 'contact.created', 'subscription.confirmed', 'subscription.confirmed']);
      expect((await rows()).every(({ data }) => data.source === 'import')).toBe(true);
      await ok('POST', '/contacts/batch', { contacts: [{ address: 'one@example.com', subscriptions: [{ list: list.key, state: 'unsubscribed' }] }, { address: 'three@example.com' }] });
      expect(await told()).toEqual(['contact.created', 'contact.created', 'contact.created', 'subscription.confirmed', 'subscription.confirmed', 'subscription.ended']);
    });

    it('about an address that is found, and forgotten, by its hash (EM-146)', async () => {
      await webhook();
      const { contact: { id: contactId } } = await ok('POST', '/contacts', ada);
      await ok('PATCH', `/contacts/${contactId}`, { address: 'ada@new.example' });
      await ok('POST', '/suppressions', { address: 'ada@new.example' });
      await ok('POST', '/contacts', { address: 'bob@example.com' });
      const [contact] = await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.id, contactId));
      expect((await rows()).filter((row) => row.contactId === contactId).map((row) => row.addressHash)).toEqual([contact!.formerAddressHashes[0], contact!.addressHash]);
      await contactTransaction(h.ctx, (tx) => forgetWebhookDeliveries(tx, [contact!.addressHash, ...contact!.formerAddressHashes]));
      expect((await rows()).map(({ data }) => data.address)).toEqual(['bob@example.com']);
      // An erasure is told to nobody: the news would hold what must go.
      await contactTransaction(h.ctx, (tx) => removeContact(tx, contact!, true));
      expect(await rows()).toHaveLength(1);
    });
  });

  describe('sending (FD-034)', () => {
    it('is a POST with three headers that the documented lines verify, the same ID at each attempt', async () => {
      const { id: made, secret } = await webhook({ url: `${near.origin}/crm?from=inlet` });
      near.answer = (response) => void response.writeHead(near.received.length < 3 ? 500 : 204).end();
      await ok('POST', '/contacts', ada);
      for (let n = 0; n < 3; n += 1) {
        await send();
        await later();
      }
      await send();
      expect(near.received).toHaveLength(3);
      const [first] = near.received;
      expect(first!.path).toBe('/crm?from=inlet');
      expect(Object.keys(first!.body)).toEqual(['id', 'event', 'occurredAt', 'databaseId', 'data']);
      expect(first!.body).toMatchObject({ event: 'contact.created', databaseId: id, id: expect.stringMatching(/^whd_\w{16}$/) });
      expect(new Date(first!.body.occurredAt).toISOString()).toBe(first!.body.occurredAt);
      expect(first!.headers['content-type']).toBe('application/json');
      for (const { headers, raw, body } of near.received) {
        expect([headers['inlet-webhook-id'], body.id]).toEqual([first!.body.id, first!.body.id]);
        expect(verify(secret, headers, raw)).toBe(true);
        expect(verify('another', headers, raw)).toBe(false);
        expect(verify(secret, headers, raw.replace('Ada', 'Eve'))).toBe(false);
        expect(verify(secret, { ...headers, 'inlet-webhook-timestamp': String(Number(headers['inlet-webhook-timestamp']) - 600) }, raw)).toBe(false);
        expect(verify(secret, { ...headers, 'inlet-webhook-timestamp': 'x' }, raw)).toBe(false);
      }
      expect(await deliveries(made)).toMatchObject([{ id: first!.body.id, status: 'sent', attempts: 3, responseStatus: 204, responseText: '', nextAttemptAt: null, data: { address: 'Ada@example.com' } }]);
      expect(await ok('GET', `/webhooks/${made}`)).toMatchObject({ state: 'active', failingSince: null, lastDeliveryAt: expect.any(String) });
    });

    it('is tried nine times over about 24 hours, then given up, and can be sent again', async () => {
      expect(RETRY_AFTER_MINUTES).toHaveLength(8);
      expect(RETRY_AFTER_MINUTES.reduce((sum, minutes) => sum + minutes, 0) / 60).toBeCloseTo(24, 0);
      const { id: made } = await webhook();
      near.answer = (response) => void response.writeHead(410).end('Gone away');
      await ok('POST', '/contacts', ada);
      const waits: number[] = [];
      for (let n = 0; n < 9; n += 1) {
        await send();
        const [row] = await rows();
        expect(row).toMatchObject({ attempts: n + 1, responseStatus: 410, responseText: 'Gone away', status: n < 8 ? 'pending' : 'failed' });
        if (n < 8) waits.push(Math.round((row!.nextAttemptAt.getTime() - row!.lastAttemptAt!.getTime()) / 60_000));
        await later();
      }
      expect(waits).toEqual([...RETRY_AFTER_MINUTES]);
      await send();
      expect(near.received).toHaveLength(9);
      expect((await ok('GET', `/webhooks/${made}`)).state).toBe('failing');
      const [given] = await deliveries(made, '?failed=true');
      near.reset();
      expect(await ok('POST', `/webhooks/${made}/deliveries/${given.id}/redeliver`)).toMatchObject({ id: given.id, status: 'pending', attempts: 0 });
      await send();
      expect(near.received.map(({ body }) => body.id)).toEqual([given.id]);
      expect(await deliveries(made, '?failed=true')).toEqual([]);
      expect(await deliveries(made)).toMatchObject([{ id: given.id, status: 'sent', attempts: 1 }]);
      expect((await call('POST', `/webhooks/${made}/deliveries/whd_nothing/redeliver`)).statusCode).toBe(404);
    });

    it('follows no redirect, waits no longer than it says, and keeps 500 characters of any answer', async () => {
      webhookTimings.timeoutMs = 2_000;
      const { id: made } = await webhook();
      const answerOf = async (answer: Receiver['answer']) => {
        near.answer = answer;
        await ok('POST', `/webhooks/${made}/test`);
        await send();
        return (await deliveries(made, '?limit=1'))[0];
      };
      expect(await answerOf((response) => void response.writeHead(302, { location: `${far.origin}/elsewhere` }).end())).toMatchObject({ status: 'failed', responseStatus: 302, responseText: expect.stringContaining('not followed') });
      expect(far.received).toEqual([]);
      expect(await answerOf(() => undefined)).toMatchObject({ status: 'failed', responseStatus: null, responseText: expect.stringMatching(/^No answer within/) });
      expect(await answerOf((response) => void response.destroy())).toMatchObject({ status: 'failed', responseStatus: null, responseText: expect.stringContaining('could not be reached') });
      // The status is the answer; what a body does after it changes nothing.
      expect(await answerOf((response) => void response.writeHead(200).write('taken'))).toMatchObject({ status: 'sent', responseStatus: 200, responseText: 'taken' });
      let written = 0;
      const endless = await answerOf((response) => {
        const more = (): void => {
          while (!response.destroyed && response.write('é😀\u0000'.repeat(10_000))) written += 1;
          if (!response.destroyed) response.once('drain', more);
        };
        response.writeHead(200);
        more();
      });
      expect([endless.status, [...endless.responseText].length]).toEqual(['sent', 500]);
      expect(endless.responseText).toMatch(/^(é😀)+$/);
      expect(written).toBeLessThan(200);
      // Made before it is asked for: the time it takes is not the endpoint's.
      const bomb = gzipSync(Buffer.alloc(50_000_000, 'a'));
      expect(await answerOf((response) => void response.writeHead(200, { 'content-encoding': 'gzip' }).end(bomb))).toMatchObject({ status: 'sent', responseText: 'a'.repeat(500) });
      // A test says nothing of how the endpoint does.
      expect(await ok('GET', `/webhooks/${made}`)).toMatchObject({ state: 'active', failingSince: null, lastDeliveryAt: null });
    });

    it('signs with both secrets for 24 hours after a rotation, then with the new one', async () => {
      const { id: made, secret: first } = await webhook();
      const signedWith = async (...secrets: string[]) => {
        near.reset();
        await ok('POST', `/webhooks/${made}/test`);
        await send();
        const [{ headers, raw }] = near.received as [Receiver['received'][number]];
        return [String(headers['inlet-webhook-signature']).split(',').length, ...secrets.map((secret) => verify(secret, headers, raw))];
      };
      const { secret: second, previousSecretUntil } = await ok('POST', `/webhooks/${made}/rotate`);
      expect(Date.parse(previousSecretUntil) - Date.now()).toBeGreaterThan(86_300_000);
      expect(await signedWith(first, second)).toEqual([2, true, true]);
      const { secret: third } = await ok('POST', `/webhooks/${made}/rotate`);
      expect(await signedWith(first, second, third)).toEqual([2, false, true, true]);
      await h.ctx.db.update(emailWebhookEndpoints).set({ previousSecretUntil: new Date(Date.now() - 1) });
      expect(await signedWith(second, third)).toEqual([1, false, true]);
      await forgetOldDeliveries(h.ctx);
      expect(await endpoint(made)).toMatchObject({ previousSecretEncrypted: null, previousSecretUntil: null });
    });

    it('stops when the operator takes the origin off the list, and says so', async () => {
      const { id: made } = await webhook();
      await ok('POST', '/contacts', ada);
      await send({ ...h.ctx, env: { ...h.ctx.env, webhookOrigins: [far.origin] } });
      expect(near.received).toEqual([]);
      expect(await deliveries(made)).toMatchObject([{ status: 'pending', attempts: 1, responseStatus: null, responseText: expect.stringContaining('INLET_WEBHOOK_ORIGINS') }]);
      // Changed in the database behind Inlet's back.
      await h.ctx.db.update(emailWebhookEndpoints).set({ url: 'http://169.254.169.254/latest' });
      await later();
      await send({ ...h.ctx, env: { ...h.ctx.env, webhookOrigins: ['http://169.254.169.254'] } });
      expect((await deliveries(made))[0]).toMatchObject({ attempts: 2, responseText: expect.stringContaining('INLET_WEBHOOK_ORIGINS') });
    });

    it('waits while its secret cannot be read', async () => {
      const { id: made } = await webhook();
      await ok('POST', '/contacts', ada);
      await send({ ...h.ctx, env: { ...h.ctx.env, encryptionKeys: [] } });
      expect(near.received).toEqual([]);
      expect((await deliveries(made))[0]).toMatchObject({ status: 'pending', responseText: expect.stringContaining('INLET_ENCRYPTION_KEY') });
    });

    it('does not let a slow or a dead endpoint hold back another, nor take more than its share', async () => {
      webhookTimings.timeoutMs = 5_000;
      const slow = await webhook({ name: 'Slow', url: `${far.origin}/slow` });
      const quick = await webhook({ name: 'Quick' });
      const gates: (() => void)[] = [];
      far.answer = (response) => void gates.push(() => void response.writeHead(500).end());
      await stage(slow.id, 50);
      const sender = new WebhookSender(h.ctx);
      sender.start();
      await expect.poll(() => far.open).toBe(8);
      await stage(quick.id, 200);
      await expect.poll(() => near.received.length, { timeout: 10_000 }).toBe(200);
      expect([far.open, far.received.length]).toEqual([8, 8]);
      expect(near.most).toBeLessThanOrEqual(8);
      // It fails now: one at a time until something is taken.
      for (const open of gates.splice(0)) open();
      await expect.poll(() => far.received.length, { timeout: 5_000 }).toBeGreaterThan(8);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(far.open).toBe(1);
      far.answer = (response) => void response.end();
      for (const open of gates.splice(0)) open();
      await expect.poll(() => far.received.length, { timeout: 10_000 }).toBe(50);
      await sender.stop();
      expect(new Set(far.received.map(({ body }) => body.id)).size).toBe(50);
    });

    it('looks for what is due without PostgreSQL compiling the question, whatever waits', async () => {
      const { id: dead } = await webhook();
      await stage(dead, 100_000);
      // As autovacuum leaves them: it reads the log again as it grows, and never a table of a few webhooks.
      await h.ctx.db.execute(sql`analyze email_webhook_deliveries`);
      const plan = (await h.ctx.db.execute<{ 'QUERY PLAN': { Plan: { 'Total Cost': number } }[] }>(sql`explain (format json) ${claimSql({}, 100)}`)).rows[0]!;
      // `jit_above_cost` is 100,000, and the official image compiles: a fifth of a second at each look.
      expect(plan['QUERY PLAN'][0]!.Plan['Total Cost']).toBeLessThan(20_000);
    });

    it('sends each once with two workers', async () => {
      const { id: made } = await webhook();
      await stage(made, 300);
      await Promise.all([send(), send()]);
      expect(near.received).toHaveLength(300);
      expect(new Set(near.received.map(({ body }) => body.id)).size).toBe(300);
      expect((await rows()).every(({ status, attempts }) => status === 'sent' && attempts === 1)).toBe(true);
    });

    it('loses nothing when the process is killed between the answer and its record: the same ID comes again', async () => {
      const { id: made } = await webhook();
      await stage(made, 3);
      const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../setup/webhook-child.ts', import.meta.url)), JSON.stringify({ database: TEST_DATABASE, origin: near.origin, key: TEST_ENCRYPTION_KEYS[0] })], { stdio: 'inherit' });
      // It dies once its requests are answered, and before it can write one of them.
      const gone = new Promise((resolve) => child.once('exit', (_, signal) => resolve(signal)));
      expect(await gone).toBe('SIGKILL');
      expect(near.received).toHaveLength(3);
      expect((await rows()).map(({ status, attempts }) => [status, attempts])).toEqual([['pending', 1], ['pending', 1], ['pending', 1]]);
      // Its claims are still its own.
      await send();
      expect(near.received).toHaveLength(3);
      await later();
      await send();
      const ids = near.received.map(({ body }) => body.id);
      expect([ids.length, new Set(ids).size]).toEqual([6, 3]);
      expect((await rows()).every(({ status }) => status === 'sent')).toBe(true);
    });

    it('does not write the answer of an attempt over what came after it', async () => {
      const { id: made } = await webhook();
      await stage(made, 1);
      let release = () => {};
      near.answer = (response) => void (release = () => void response.writeHead(500).end());
      const first = new WebhookSender(h.ctx).drain();
      await expect.poll(() => near.received.length).toBe(1);
      const [{ id: delivery }] = await deliveries(made);
      near.answer = (response) => void response.end();
      await ok('POST', `/webhooks/${made}/deliveries/${delivery}/redeliver`);
      await send();
      release();
      await first;
      expect(await deliveries(made)).toMatchObject([{ status: 'sent', attempts: 2, responseStatus: 200 }]);
    });
  });

  describe('pausing, and three days of failures', () => {
    it('keeps what happens while it is paused, and sends it when it is resumed; a test and one sent again leave meanwhile', async () => {
      const { id: made } = await webhook();
      await ok('POST', '/contacts', { address: 'before@example.com' });
      await send();
      const [{ id: before }] = await deliveries(made);
      await ok('POST', `/webhooks/${made}/pause`);
      await ok('POST', '/contacts', ada);
      near.reset();
      await send();
      expect(near.received).toEqual([]);
      await ok('POST', `/webhooks/${made}/test`);
      await ok('POST', `/webhooks/${made}/deliveries/${before}/redeliver`);
      await send();
      expect(near.events().sort()).toEqual(['contact.created', 'test']);
      expect((await ok('POST', `/webhooks/${made}/resume`)).state).toBe('active');
      await send();
      expect(near.received.at(-1)!.body.data.address).toBe('Ada@example.com');
      expect(near.received).toHaveLength(3);
    });

    it('is disabled at the first failure after three days without a success, once, and starts afresh when resumed', async () => {
      const { id: made } = await webhook();
      const ago = (days: number) => h.ctx.db.execute(sql`update email_webhook_endpoints set failing_since = now() - make_interval(hours => ${Math.round(days * 24)})`);
      near.answer = (response) => void response.writeHead(503).end();
      await stage(made, 5);
      await send();
      await ago(2.9);
      await later();
      await send();
      expect((await ok('GET', `/webhooks/${made}`)).state).toBe('failing');
      await ago(3.1);
      await later();
      await send();
      expect(await ok('GET', `/webhooks/${made}`)).toMatchObject({ state: 'disabled', disabledAt: expect.any(String) });
      const received = near.received.length;
      await ok('POST', '/contacts', ada);
      await later();
      await send();
      expect(near.received).toHaveLength(received);
      expect(await h.ctx.db.select().from(emailIncidents)).toMatchObject([{ kind: 'webhook', subject: made, closedAt: null, figures: { webhook: 'CRM', status: 503 } }]);
      expect((await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'webhook_disabled')))).toMatchObject([{ actorUserId: null, actorCredentialId: null, subjectId: made }]);

      near.reset();
      expect(await ok('POST', `/webhooks/${made}/resume`)).toMatchObject({ state: 'active', failingSince: null });
      expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).not.toBeNull();
      await send();
      expect(near.received).toHaveLength(6);
    });
  });

  describe('the log', () => {
    it('is read in pages, newest first, and kept for 30 days', async () => {
      const { id: made } = await webhook();
      await stage(made, 5);
      const page = await ok('GET', `/webhooks/${made}/deliveries?limit=3`);
      const rest = await ok('GET', `/webhooks/${made}/deliveries?limit=3&cursor=${page.nextCursor}`);
      expect([...page.deliveries, ...rest.deliveries].map(({ data }: { data: { n: number } }) => data.n)).toEqual([5, 4, 3, 2, 1]);
      expect(rest.nextCursor).toBeNull();
      expect((await call('GET', `/webhooks/${made}/deliveries?cursor=nonsense`)).statusCode).toBe(400);
      await h.ctx.db.execute(sql`update email_webhook_deliveries set created_at = now() - interval '31 days' where (data ->> 'n')::int <= 2`);
      expect(await forgetOldDeliveries(h.ctx)).toBe(2);
      expect(await deliveries(made)).toHaveLength(3);
    });

    it('goes with its webhook and with its email database, and nothing of either is sent once they are gone', async () => {
      const [mine, kept] = [await webhook(), await webhook({ name: 'Kept' })];
      await stage(mine.id, 6_000);
      await stage(kept.id, 2);
      await ok('DELETE', `/webhooks/${mine.id}`);
      await send();
      expect(near.received).toHaveLength(2);
      expect(await forgetOldDeliveries(h.ctx)).toBe(6_000);
      await stage(kept.id.replace('whk_', 'whk_x'), 1);
      expect((await call('DELETE', '')).statusCode).toBe(200);
      expect(await forgetOldDeliveries(h.ctx)).toBe(3);
      expect(await h.ctx.db.$count(emailWebhookDeliveries)).toBe(0);
    });
  });

});
