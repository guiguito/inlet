import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { buildApp } from '../../src/app.js';
import type { AppContext } from '../../src/context.js';
import { emailConnections, emailContacts, emailLists, emailMessages, emailProviderEvents, emailSubscriptions, emailSuppressions, emailWebhookDeliveries } from '../../src/db/schema.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { contactUpsertSchema, writeContact } from '../../src/services/email/contacts.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { deliveryTimings } from '../../src/services/email/delivery-timings.js';
import { beginHold } from '../../src/services/email/hold.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { runImports } from '../../src/services/email/imports.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { guardCrossed } from '../../src/services/email/notices.js';
import { EventPulls } from '../../src/services/email/provider-pulls.js';
import { readDueSuppressions } from '../../src/services/email/provider-suppressions.js';
import { adapters } from '../../src/services/email/providers/registry.js';
import { createResendAdapter, resendAdapter } from '../../src/services/email/providers/resend.js';
import { createSesAdapter, sesAdapter } from '../../src/services/email/providers/ses.js';
import { personLeaves } from '../../src/services/email/subscriptions.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { WebhookSender } from '../../src/services/email/webhook-sender.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import { asAdmin, createCredential, createProject, errorCode, errorDetails, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { domainOf, FakeResend, FULL_KEY } from '../setup/fake-resend.js';
import { FakeSes, REGION } from '../setup/fake-ses.js';
import { findPerson } from '../setup/find-person.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { connectFake, databaseRow, deliver, marketingVersion, messagesOf, settleEvents, stageBulk, stateCounts } from '../setup/mail.js';
import { fill, linkOf, press, visit } from '../setup/public.js';
import { Receiver } from '../setup/webhook-receiver.js';

/**
 * What the pieces of Release 10 built and no test of theirs asserted: found by reading each requirement against its
 * evidence (docs/plans/email-release-10-acceptance.md). The probes over every route, code and tool are in `email-acceptance.test.ts`.
 */

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Answer = { statusCode: number; body: string; json: () => any };

const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };
const near = new Receiver();

describe('Release 10, what was left to prove', () => {
  let h: Harness;
  let id: string;
  let projectId: string;
  let key: string;
  let fake: FakeProvider;
  const timings = { ...deliveryTimings };

  beforeAll(async () => {
    await near.start();
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_WEBHOOK_ORIGINS: near.origin, INLET_SLACK_WEBHOOK_ORIGINS: near.origin, INLET_EMAIL_LINK_DOMAINS: 'links.example.com' });
  });
  afterAll(async () => {
    await h.close();
    await near.stop();
  });
  beforeEach(async () => {
    Object.assign(deliveryTimings, timings);
    await flushTracking(h.ctx);
    await h.reset();
    forgetReach();
    forgetSendRates();
    near.reset();
    fake = installFakeProvider();
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    key = (await createCredential(h, projectId, 'secret')).secret;
  });

  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const byKey = (method: Method, path: string, body?: unknown) => withKey(h.app, key, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (answer: Promise<Answer>) => {
    const response = await answer;
    if (response.statusCode >= 300) throw new Error(`${response.statusCode}: ${response.body}`);
    return response.json();
  };
  const contact = async (address: string) => (await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address)))[0]!;
  const PERSON = { source: 'public_page' as const, actor: { userId: null, credentialId: null } };

  describe('transactional messages', () => {
    it('a request names a version of its template, and gets the published one without (EM-421)', async () => {
      await connectFake(h.ctx, id);
      const words = (text: string) => ({ en: { format: 'text', subject: 'Receipt', preheader: '', text } });
      const made = await ok(call('POST', '/templates', { key: 'receipt', name: 'Receipt', purpose: 'transactional', content: words('The first.') }));
      await ok(call('POST', '/templates/receipt/publish', { revision: made.revision }));
      const edited = await ok(call('PATCH', '/templates/receipt', { revision: made.revision, content: words('The second.') }));
      await ok(call('POST', '/templates/receipt/publish', { revision: edited.revision }));
      // An edit in progress reaches nobody, whatever is asked.
      await ok(call('PATCH', '/templates/receipt', { revision: edited.revision, content: words('A draft.') }));
      const send = (more: object) => byKey('POST', '/messages', { to: 'ada@example.com', template: 'receipt', ...more });
      const [first, latest] = [await ok(send({ version: 1 })), await ok(send({}))];
      await deliver(h.ctx);
      const text = (one: string) => fake.accepted.find(({ reference }) => reference === one)!.text;
      expect([text(first.id), text(latest.id)]).toEqual([expect.stringContaining('The first.'), expect.stringContaining('The second.')]);
      expect([(await ok(call('GET', `/messages/${first.id}`))).templateVersion, (await ok(call('GET', `/messages/${latest.id}`))).templateVersion]).toEqual([1, 2]);
      const [none, wrong] = [await send({ version: 9 }), await byKey('POST', '/messages', { to: 'ada@example.com', content: TEXT, version: 1 })];
      expect([none.statusCode, errorCode(none), wrong.statusCode, errorDetails(wrong)[0]!.path]).toEqual([404, 'not_found', 400, 'version']);
    });

    it('a reply-to address reaches the provider, and an eleventh label is refused (EM-070)', async () => {
      await connectFake(h.ctx, id);
      await ok(byKey('POST', '/messages', { to: 'ada@example.com', content: TEXT, replyTo: 'support@example.com', labels: Array.from({ length: 10 }, (_, n) => `l${n}`) }));
      await deliver(h.ctx);
      expect(fake.accepted[0]!.replyTo).toBe('support@example.com');
      const eleven = await byKey('POST', '/messages', { to: 'ada@example.com', content: TEXT, labels: Array.from({ length: 11 }, (_, n) => `l${n}`) });
      expect([eleven.statusCode, errorCode(eleven)]).toEqual([400, 'validation_failed']);
    });

    it('a condition on a tag and one on a list choose what each recipient reads (newsletters section 6, EM-414)', async () => {
      await connectFake(h.ctx, id);
      await ok(call('POST', '/contacts', { address: 'vip@example.com', tags: { add: ['VIP'] }, subscriptions: [{ list: 'product-updates', consent: 'x' }] }));
      await ok(call('POST', '/contacts', { address: 'other@example.com', tags: { add: ['late'] } }));
      const markdown = '{% if tag == "vip" %}\nEarly.\n{% elif list == "product-updates" %}\nReader.\n{% else %}\nLater.\n{% endif %}';
      const content = { en: { format: 'blocks', subject: '{% if tag contains "vip" %}First{% else %}Then{% endif %}', preheader: '', markdown } };
      for (const to of ['vip@example.com', 'other@example.com', 'stranger@example.com']) await ok(byKey('POST', '/messages', { to, content }));
      await deliver(h.ctx);
      expect(Object.fromEntries(fake.accepted.map(({ to, subject, text }) => [to.address, `${subject} ${/Early|Reader|Later/.exec(text!)![0]}`]))).toEqual({ 'vip@example.com': 'First Early', 'other@example.com': 'Then Later', 'stranger@example.com': 'Then Later' });
      const open = await byKey('POST', '/messages', { to: 'vip@example.com', content: { en: { ...content.en, markdown: '{% if tag == "vip" %}\nEarly.' } } });
      expect([open.statusCode, errorCode(open)]).toEqual([400, 'content_invalid']);
    });

    it('a test shows the values of the contact chosen, to whoever receives it (EM-442)', async () => {
      await connectFake(h.ctx, id);
      const { contact: zoe } = await ok(call('POST', '/contacts', { address: 'zoe@example.com', firstName: 'Zoé' }));
      await ok(call('POST', '/tests', { to: ['colleague@example.com'], contactId: zoe.id, content: { en: { format: 'text', subject: 'Hello {{first_name}}', preheader: '', text: 'Dear {{first_name}}.' } } }));
      await deliver(h.ctx);
      expect(fake.accepted).toHaveLength(1);
      expect(fake.accepted[0]).toMatchObject({ to: { address: 'colleague@example.com' }, subject: '[Test] Hello Zoé', text: expect.stringContaining('Dear Zoé.') });
    });

    it('a key sends tests to members of the project only, with key sending on too (EM-152)', async () => {
      await ok(call('PATCH', '', { keySending: true }));
      const stranger = await byKey('POST', '/tests', { to: ['stranger@example.com'], content: TEXT });
      expect([stranger.statusCode, errorCode(stranger)]).toEqual([403, 'insufficient_scope']);
      expect((await byKey('POST', '/tests', { to: ['admin@inlet.test'], content: TEXT })).statusCode).toBeLessThan(300);
    });

    it('a burst reaches no more people than the ceilings of a key, though its figure is counted again meanwhile (EM-079)', async () => {
      await ok(call('PATCH', '', { keyLimits: { addressesPerDay: 60, criticalAddressesPerDay: 15 } }));
      await ok(byKey('POST', '/messages', { to: 'first@example.com', content: TEXT }));
      // Long enough after the first count for another to be due in the middle of the burst, whose messages are not all committed.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
      try {
        const answers = await Promise.all(Array.from({ length: 300 }, (_, n) => byKey('POST', '/messages', { to: `x${n}@example.com`, content: TEXT, critical: true })));
        expect(new Set(answers.map(({ statusCode }) => statusCode))).toEqual(new Set([202, 429]));
      } finally {
        vi.useRealTimers();
      }
      expect(new Set((await messagesOf(h.ctx, id)).map(({ address }) => address)).size).toBe(75);
    });

    it('a hard bounce suppresses the address whatever the message was (EM-052, Delivery section 6)', async () => {
      const { connectionId, senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 2);
      await deliver(h.ctx);
      const { event, happens } = fakeEvents(() => h, () => connectionId);
      const [first] = await messagesOf(h.ctx, id);
      await happens(event('bounced', first!.id, { bounceClass: 'hard' }));
      expect((await h.ctx.db.select().from(emailSuppressions)).map(({ address, reason }) => [address, reason])).toEqual([[first!.address, 'hard_bounce']]);
    });
  });

  describe('people and public pages', () => {
    it('a page takes neither a user ID nor an address from what is posted to it (EM-013)', async () => {
      await connectFake(h.ctx, id);
      await ok(call('POST', '/contacts', { address: 'ada@example.com', userId: 'user-1', subscriptions: [{ list: 'product-updates' }] }));
      await deliver(h.ctx);
      const forged = { user_id: 'evil', userId: 'evil', 'was.user_id': '', address: 'evil@example.com', 'was.address': '', email: 'evil@example.com' };
      const preferences = await linkOf(h.ctx, await databaseRow(h.ctx, id), 'preferences', 'ada@example.com');
      expect((await press(h.app, preferences, { ...fill((await visit(h.app, preferences)).body, 'save', { first_name: 'Ada' }), ...forged })).statusCode).toBeLessThan(400);
      const confirm = /https:\/\/inlet\.example\.com(\/e\/c\/[\w-]+)/.exec(fake.accepted[0]!.text!)![1]!;
      expect((await press(h.app, confirm, { act: 'confirm', ...forged })).statusCode).toBe(200);
      expect(await contact('ada@example.com')).toMatchObject({ firstName: 'Ada', userId: 'user-1', address: 'ada@example.com' });
      expect(await h.ctx.db.$count(emailContacts)).toBe(1);
      expect((await h.ctx.db.select().from(emailSubscriptions))[0]).toMatchObject({ state: 'subscribed' });
    });

    it('a pause of 90 days holds marketing for as long, and skips it for that reason (EM-040)', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 2);
      const link = await linkOf(h.ctx, await databaseRow(h.ctx, id), 'preferences', 'p1@example.com');
      await press(h.app, link, fill((await visit(h.app, link)).body, 'save', { pause: '90' }));
      expect(Math.round(((await contact('p1@example.com')).marketingPausedUntil!.getTime() - Date.now()) / 86_400_000)).toBe(90);
      await deliver(h.ctx);
      expect((await messagesOf(h.ctx, id)).map(({ address, state, stateReason }) => [address, state, stateReason])).toEqual([['p1@example.com', 'skipped', 'marketing_paused'], ['p2@example.com', 'accepted', null]]);
    });

    it('the address of a person who left, typed into a form of a list with single opt-in, is asked to confirm and joins nothing (EM-032)', async () => {
      await ok(call('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] }));
      const [list] = await h.ctx.db.select().from(emailLists);
      await ok(call('PATCH', `/lists/${list!.id}`, { doubleOptIn: false }));
      const database = await databaseRow(h.ctx, id);
      const ada = await contact('ada@example.com');
      const [single] = await h.ctx.db.select().from(emailLists);
      await contactTransaction(h.ctx, (tx) => personLeaves(tx, { database, contact: ada, list: single!, proof: PERSON }));
      // What the subscribe form of Release 11 calls.
      const form = (address: string) => contactTransaction(h.ctx, (tx) => writeContact(tx, h.ctx, database, contactUpsertSchema.parse({ address, subscriptions: [{ list: 'product-updates', askAgain: true }] }), { proof: PERSON, many: false }));
      await form('ada@example.com');
      await form('new@example.com');
      const states = await h.ctx.db.select({ address: emailContacts.address, state: emailSubscriptions.state }).from(emailSubscriptions).innerJoin(emailContacts, eq(emailContacts.id, emailSubscriptions.contactId)).orderBy(emailContacts.address);
      expect(states).toEqual([{ address: 'ada@example.com', state: 'unsubscribed' }, { address: 'new@example.com', state: 'subscribed' }]);
      expect((await messagesOf(h.ctx, id)).map(({ address, sendingKind, sendingId, state }) => [address, sendingKind, sendingId, state])).toEqual([['ada@example.com', 'confirmation', list!.id, 'queued']]);
    });

    it('stores neither the network address nor the browser of whoever opens a page, a link or an image (section 11, Foundations 12.2)', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await ok(call('PATCH', '', { tracking: { clicks: 'individual', opens: 'individual' } }));
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', '[One](https://shop.example/one)'), 1);
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
      await deliver(h.ctx);
      const headers = { 'x-forwarded-for': '203.0.113.9', 'user-agent': 'Probe/1.0 (nobody else)' };
      const opens = [...new Set([...`${fake.accepted[0]!.html}`.matchAll(/https:\/\/inlet\.example\.com(\/e\/[lo]\/[\w.-]+)/g)].map(([, path]) => path!))];
      expect(opens.length).toBeGreaterThanOrEqual(2);
      for (const url of opens) expect((await h.app.inject({ url, headers, remoteAddress: '203.0.113.9' })).statusCode).toBeLessThan(400);
      const database = await databaseRow(h.ctx, id);
      for (const purpose of ['preferences', 'unsubscribe'] as const) {
        const link = await linkOf(h.ctx, database, purpose, 'p1@example.com', purpose === 'unsubscribe' ? { listId: (await h.ctx.db.select().from(emailLists))[0]!.id } : {});
        const page = await visit(h.app, link, headers);
        expect(page.statusCode).toBe(200);
        await press(h.app, link, purpose === 'preferences' ? fill(page.body, 'save', { first_name: 'Ada' }) : { act: 'leave' }, headers);
      }
      await flushTracking(h.ctx);
      expect(await h.ctx.db.execute(sql`select 1 from email_message_events where type = 'clicked'`)).toMatchObject({ rowCount: 1 });
      expect((await contact('p1@example.com')).firstName).toBe('Ada');
      expect(await findPerson(h, ['203.0.113.9', 'Probe/1.0'])).toEqual([]);
    });

    it('answers no other origin: neither the routes of an email database, nor a provider’s address, nor a public page (FD-015)', async () => {
      for (const [url, method] of [[`/v1/email-databases/${id}`, 'GET'], [`/v1/email-databases/${id}/contacts`, 'POST'], [`/v1/email-databases/${id}/messages`, 'POST'], ['/v1/email-provider-events/ecn_x', 'POST'], ['/e/u/x', 'POST'], ['/e/p/x', 'POST'], ['/e/c/x', 'POST'], ['/e/l/x', 'GET'], ['/m/x', 'GET']] as const) {
        const preflight = await h.app.inject({ method: 'OPTIONS', url, headers: { origin: 'https://elsewhere.example', 'access-control-request-method': method } });
        const asked = await h.app.inject({ method, url, headers: { origin: 'https://elsewhere.example' } });
        for (const answer of [preflight, asked]) expect(answer.headers['access-control-allow-origin'], `${method} ${url}`).toBeUndefined();
        expect(preflight.statusCode, url).toBeGreaterThanOrEqual(400);
      }
    });

    it('warns before a deletion that links stop working and what the export holds and does not (EM-005)', async () => {
      const { notice } = await ok(call('GET', '/deletion-impact'));
      expect(notice).toContain('can no longer unsubscribe through their links');
      expect(notice).toContain('only a keyed hash of the address was kept');
    });
  });

  describe('delivery', () => {
    it('builds no batch above 5 MB, whatever the provider allows (EM-212)', async () => {
      fake.use({ ...BATCHES_WITH_KEYS, batch: { messages: 100, bytes: 50_000_000, attachments: false, refusedWhole: true } });
      const { senderId, domain } = await connectFake(h.ctx, id, { capabilities: fake.capabilities });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', 'Long. '.repeat(35_000)), 20);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 20 });
      const sizes = fake.calls.map(({ messages }) => Buffer.byteLength(JSON.stringify(messages)));
      expect(sizes.length).toBeGreaterThan(1);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(5_000_000);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(5_000_000);
    });

    it('ten answers in a row that say nothing pause the connection, which then tries one message at a time (EM-224)', async () => {
      const { senderId, domain, connectionId } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 200);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'socket hang up' });
      await deliver(h.ctx);
      const [connection] = await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId));
      expect(connection).toMatchObject({ state: 'paused', pausedBy: 'provider' });
      const { unknown = 0, sending = 0, queued = 0 } = await stateCounts(h.ctx, id);
      const inDoubt = unknown + sending;
      expect([inDoubt >= 10, inDoubt <= 50, inDoubt + queued]).toEqual([true, true, 200]);
      const calls = fake.calls.length;
      await h.ctx.db.execute(sql`update email_connections set paused_until = paused_until - interval '31 seconds'`);
      await deliver(h.ctx);
      expect(fake.calls.length).toBe(calls + 1);
    });

    it('a minute without DNS in the middle of a campaign leaves none unknown or failed, and all of them leave afterwards (section 6)', async () => {
      // The 10,000 of the criterion with INLET_ACCEPTANCE_FULL=1: twenty seconds.
      const n = process.env.INLET_ACCEPTANCE_FULL === '1' ? 10_000 : 2_000;
      const { senderId, domain, connectionId } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), n);
      let away = false;
      fake.answer = ({ messages }) => {
        away ||= fake.accepted.length >= n / 4;
        return away ? every(messages, { outcome: 'retry', diagnostic: 'getaddrinfo ENOTFOUND', unreachable: true }) : undefined;
      };
      await deliver(h.ctx);
      const { accepted, queued, ...others } = await stateCounts(h.ctx, id);
      expect([others, (accepted ?? 0) + (queued ?? 0), (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!.state]).toEqual([{}, n, 'paused']);
      expect(queued).toBeGreaterThan(n / 2);
      fake.answer = () => undefined;
      for (let round = 0; round < 3; round += 1) {
        await h.ctx.db.execute(sql`update email_connections set paused_until = paused_until - interval '1 hour'`);
        await h.ctx.db.execute(sql`update email_messages set not_before = not_before - interval '1 hour' where state = 'queued'`);
        await deliver(h.ctx);
      }
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: n });
      expect(new Set(fake.accepted.map(({ reference }) => reference)).size).toBe(n);
      expect(fake.accepted).toHaveLength(n);
    }, 120_000);

    it('refuses marketing where readers can open neither the link domain nor the deployment’s own address (EM-246)', async () => {
      await connectFake(h.ctx, id);
      await h.ctx.db.execute(sql`update email_databases set link_domain = 'links.example.com', link_domain_verified_at = now(), link_domain_problem = 'It answers 502.'`);
      const inside: AppContext = { ...h.ctx, env: { ...h.ctx.env, INLET_PUBLIC_URL: 'http://10.0.0.5:3000' } };
      const app = await buildApp(inside);
      await app.ready();
      try {
        const asked = (kind: string) => app.inject({ method: 'POST', url: `/v1/email-databases/${id}/preflight`, headers: { cookie: h.cookie }, payload: { kind, content: { en: { format: 'text', subject: 's', preheader: 'p', text: 'x' } } } });
        for (const kind of ['marketing', 'service']) {
          const { checks, sendable } = (await asked(kind)).json();
          expect([sendable, checks.find(({ check }: { check: string }) => check === 'public_address')], kind).toMatchObject([false, { status: 'failure' }]);
        }
      } finally {
        await app.close();
      }
    });

    it('150 customers a key signs up in one hour each receive their confirmation, with key sending off and the ceilings as they come (section 12)', async () => {
      await connectFake(h.ctx, id);
      expect(await ok(call('GET', ''))).toMatchObject({ keySending: false });
      for (let n = 0; n < 150; n += 1) expect((await byKey('POST', '/contacts', { address: `c${n}@example.com`, subscriptions: [{ list: 'product-updates' }] })).statusCode).toBe(201);
      await deliver(h.ctx);
      expect(new Set(fake.accepted.map(({ to }) => to.address)).size).toBe(150);
      expect(fake.accepted.every(({ text }) => text!.includes('/e/c/'))).toBe(true);
    });

    it('a Resend batch whose answer was lost is not sent again once the renderer was updated (section 6)', async () => {
      const resend = await new FakeResend().start();
      resend.domains = [domainOf('mail.example.com')];
      adapters.set('resend', createResendAdapter({ origin: resend.origin }));
      try {
        const { id: connectionId } = await ok(call('POST', '/connections', { name: 'Resend', provider: 'resend', settings: { apiKey: FULL_KEY } }));
        await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_r', ${id}, ${connectionId}, 'mail.example.com', 'verified')`);
        const sender = await ok(call('POST', '/senders', { label: 'Harbour', fromName: 'Harbour', fromAddress: 'hello@mail.example.com', postalAddress: '1 Quay Street' }));
        await ok(call('POST', `/connections/${connectionId}/setup-events`, { create: true }));
        await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${connectionId}, default_sender_id = ${sender.id} where email_database_id = ${id}`);
        await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, sender.id), 5);
        resend.loseAnswer = true;
        await deliver(h.ctx);
        resend.loseAnswer = false;
        expect(resend.sent).toHaveLength(5);
        // The new version starts: another process, whose renderer writes other bytes.
        await h.ctx.db.execute(sql`update email_send_batches set request = jsonb_set(request, '{renderer}', '0'), resolve_at = now()`);
        await new Delivery(h.ctx).drain();
        expect([resend.sends().length, resend.sent.length, await stateCounts(h.ctx, id)]).toEqual([1, 5, { unknown: 5 }]);
      } finally {
        adapters.set('resend', resendAdapter);
        await resend.stop();
      }
    });
  });

  it('the activity names what is done to connections, senders, domains and imports, with its actor and no address (EM-120)', async () => {
    fake.domains = { list: async () => [], create: async (name) => ({ name, providerId: 'd1', state: 'verified', reason: null, records: [] }), read: async ({ name }) => ({ name, providerId: 'd1', state: 'verified', reason: null, records: [] }), verify: async () => null };
    const connection = await ok(call('POST', '/connections', { name: 'Main', provider: 'fake', settings: { apiKey: 'fake-api-key-0123456789' } }));
    await ok(call('PATCH', `/connections/${connection.id}`, { name: 'Main account' }));
    const domain = await ok(call('POST', '/domains', { connectionId: connection.id, domain: 'mail.example.com' }));
    const sender = await ok(call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: 'hello@mail.example.com' }));
    await ok(call('PATCH', `/senders/${sender.id}`, { label: 'Boutique' }));
    await ok(call('POST', `/connections/${connection.id}/diagnostic`, { email: 'admin@inlet.test' }));
    await deliver(h.ctx);
    await ok(call('DELETE', `/senders/${sender.id}`));
    await ok(call('DELETE', `/domains/${domain.id}`));
    const file = await ok(byKey('POST', '/imports', { csv: 'email\nada@example.com' }));
    await ok(byKey('POST', `/imports/${file.id}/start`, {}));
    await h.ctx.db.execute(sql`update email_imports set file_key = 'email/gone.csv'`);
    await runImports(h.ctx);
    const { activity } = await ok(call('GET', '/activity?limit=100'));
    const kinds = new Map<string, string>(activity.map(({ kind, actor }: { kind: string; actor: { kind: string } | null }) => [kind, actor?.kind ?? 'inlet']));
    for (const kind of ['connection_added', 'connection_changed', 'domain_added', 'sender_created', 'sender_changed', 'diagnostic_sent', 'sender_deleted', 'domain_deleted']) expect([kind, kinds.get(kind)]).toEqual([kind, 'user']);
    expect(kinds.has('import_failed')).toBe(true);
    expect(JSON.stringify(activity.map(({ details }: { details: unknown }) => details))).not.toMatch(/@/);
  });

  describe('a restore under INLET_EMAIL_HOLD (section 11)', () => {
    const LABEL = '2026-12-24';
    let held: AppContext;
    beforeEach(() => {
      held = { ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: LABEL } };
    });

    it('takes no event out of a provider’s queue, and reads them once released', async () => {
      const ses = await new FakeSes().open();
      adapters.set('ses', createSesAdapter({ endpoint: ses.endpoint }));
      try {
        const { id: connectionId } = await ok(call('POST', '/connections', { name: 'SES', provider: 'ses', settings: { region: REGION, accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMIbPxRfiCYEXAMPLEKEYEXAMPLEKE' } }));
        await ok(call('POST', `/connections/${connectionId}/setup-events`, { create: true }));
        await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_1', ${id}, ${connectionId}, 'mail.example.com', 'verified')`);
        const sender = await ok(call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: 'hello@mail.example.com' }));
        await ok(call('PUT', '/streams/transactional', { connectionId, defaultSenderId: sender.id }));
        const message = await ok(call('POST', '/messages', { to: 'ada@example.org', content: TEXT }));
        await deliver(h.ctx);
        const queue = ses.queues.get(`inlet-${connectionId}`)!;
        // What SNS says of a new destination, and the delivery.
        const waiting = queue.messages.length;
        expect(waiting).toBeGreaterThan(0);
        const work = async () => {
          const pulls = new EventPulls(held);
          await pulls.drain();
          await pulls.stop();
          await settleEvents(held);
        };
        await beginHold(held);
        await work();
        expect([queue.messages.map(({ receipts }) => receipts), await h.ctx.db.$count(emailProviderEvents)]).toEqual([Array(waiting).fill(0), 0]);
        await readDueSuppressions(held);
        const app = await buildApp(held);
        await app.ready();
        try {
          const released = await app.inject({ method: 'POST', url: `/v1/email-databases/${id}/hold/release`, headers: { cookie: h.cookie }, payload: { label: LABEL } });
          expect(released.statusCode, released.body).toBe(200);
        } finally {
          await app.close();
        }
        await work();
        expect([queue.messages.length, (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, message.id)))[0]!.state]).toEqual([0, 'delivered']);
      } finally {
        adapters.set('ses', sesAdapter);
        await ses.close();
      }
    });

    it('does not hold Slack, and webhooks leave afterwards under the IDs they had', async () => {
      await connectFake(h.ctx, id);
      await ok(call('PATCH', '/slack-notifications', { webhookUrl: `${near.origin}/services/T0/B0/x`, enabled: true }));
      await ok(call('POST', '/webhooks', { name: 'CRM', url: `${near.origin}/crm`, events: ['*'] }));
      await ok(call('POST', '/contacts', { address: 'ada@example.com' }));
      const waited = (await h.ctx.db.select().from(emailWebhookDeliveries)).map((one) => one.id);
      expect(waited).toHaveLength(1);
      await h.ctx.db.transaction((tx) => guardCrossed(tx, id, { measure: 'bounces', count: 12, messages: 300, limitPercent: 2 }));
      await beginHold(held);
      await new WebhookSender(held).drain();
      await runNotificationBatch(held, { paceMs: 0 });
      expect(near.received.map(({ path }) => path)).toEqual(['/services/T0/B0/x']);
      near.reset();
      await readDueSuppressions(held);
      const app = await buildApp(held);
      await app.ready();
      try {
        expect((await app.inject({ method: 'POST', url: `/v1/email-databases/${id}/hold/release`, headers: { cookie: h.cookie }, payload: { label: LABEL } })).statusCode).toBe(200);
      } finally {
        await app.close();
      }
      await new WebhookSender(held).drain();
      expect(near.received.map(({ headers }) => headers['inlet-webhook-id'])).toEqual(waited);
    });
  });
});

describe('Release 10 on other deployments', () => {
  const on = async (settings: Record<string, string>, work: (h: Harness, id: string, key: string) => Promise<void>, log?: Parameters<typeof createHarness>[1]) => {
    const h = await createHarness(settings, log);
    try {
      installFakeProvider();
      forgetReach();
      forgetSendRates();
      const projectId = await createProject(h, 'Shop');
      const made = await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' });
      expect(made.statusCode, made.body).toBe(201);
      await work(h, made.json().id, (await createCredential(h, projectId, 'secret')).secret);
    } finally {
      await flushTracking(h.ctx);
      await h.close();
    }
  };

  it('sends on the test connection without the operator’s key and without an event store (section 12, EM-001)', async () => {
    await on({ INLET_ENCRYPTION_KEY: '', INLET_CLICKHOUSE_URL: '' }, async (h, id, key) => {
      expect(h.ctx.env.INLET_ENCRYPTION_KEY).toBeFalsy();
      const answer = await withKey(h.app, key, 'POST', `/v1/email-databases/${id}/messages`, { to: 'delivered@test.inlet', content: TEXT });
      expect(answer.statusCode, answer.body).toBe(202);
      await deliver(h.ctx);
      const pulls = new EventPulls(h.ctx);
      await pulls.drain();
      await pulls.stop();
      await settleEvents(h.ctx);
      expect((await asAdmin(h, 'GET', `/v1/email-databases/${id}/messages/${answer.json().id}`)).json()).toMatchObject({ state: 'delivered', test: true });
    });
  });

  it('answers every report of Release 10 while the event store it is configured with is down (section 12, EM-002)', async () => {
    await on({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: 'http://inlet:inlet@127.0.0.1:9', INLET_CLICKHOUSE_READ_URL: 'http://inlet:inlet@127.0.0.1:9' }, async (h, id, key) => {
      await connectFake(h.ctx, id);
      await withKey(h.app, key, 'POST', `/v1/email-databases/${id}/messages`, { to: 'ada@example.com', content: TEXT, labels: ['receipt'] });
      await withKey(h.app, key, 'POST', `/v1/email-databases/${id}/contacts`, { address: 'bob@example.com', subscriptions: [{ list: 'product-updates' }] });
      await deliver(h.ctx);
      const read = async (path: string) => {
        const answer = await asAdmin(h, 'GET', `/v1/email-databases/${id}${path}`);
        return [path, answer.statusCode, answer] as const;
      };
      const [list] = await h.ctx.db.select().from(emailLists);
      for (const path of ['/overview', '/reports/transactional', '/reports/transactional/inline', '/reports/label', '/reports/label/receipt', '/reports/confirmation', `/reports/confirmation/${list!.id}`, '/deliverability', '/limits', '/warmups', '/export/report?kind=transactional&sending=inline', '/activity']) {
        const [, status, answer] = await read(path);
        expect([path, status], answer.body).toEqual([path, 200]);
      }
      expect((await read('/reports/transactional/inline'))[2].json()).toMatchObject({ figures: { accepted: 1 } });
      for (const path of ['/reports/transactional/inline/hours', '/reports/transactional/inline/time-to-click', '/history/sendings', '/history/recipient-domains']) {
        const [, status, answer] = await read(path);
        // It never answered, as the ClickHouse the bundled stack names without its profile: what would enable it is what helps (EM-105). One that did is `analytics_unavailable` (event-store.test).
        expect([path, status, errorCode(answer)]).toEqual([path, 409, 'analytics_not_enabled']);
      }
    });
  });

  it('limits a key by the hour, and holds an email database to the domains the operator allows (EM-079, EM-007, FD-032)', async () => {
    await on({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_DISABLE_RATE_LIMITS: 'false', INLET_LIMIT_EMAIL_SEND_PER_KEY_HOUR: '10', INLET_EMAIL_DOMAINS_MAX: '1' }, async (h, id, key) => {
      const answers = [];
      for (let n = 0; n < 11; n += 1) answers.push(await withKey(h.app, key, 'POST', `/v1/email-databases/${id}/messages`, { to: 'ada@example.com', content: TEXT }));
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([...Array<number>(10).fill(202), 429]);
      expect(Number(answers.at(-1)!.headers['retry-after'])).toBeGreaterThan(60);

      installFakeProvider().domains = { list: async () => [], create: async (name) => ({ name, providerId: 'd', state: 'pending', reason: null, records: [] }), read: async () => null, verify: async () => null };
      const { connectionId } = await connectFake(h.ctx, id);
      const second = await asAdmin(h, 'POST', `/v1/email-databases/${id}/domains`, { connectionId, domain: 'news.example.com' });
      expect([second.statusCode, errorCode(second)]).toEqual([409, 'email_limit_reached']);
      expect(second.json().error.message).toContain('1 domain');
    });
  });

  it('lets a key send as many a minute as the operator allows, above the ceiling of the platform (FD-032)', async () => {
    await on({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_DISABLE_RATE_LIMITS: 'false', INLET_LIMIT_EMAIL_SEND_PER_KEY_MINUTE: '1200' }, async (h, id, key) => {
      // Refused for their content, which costs less than a message and counts the same for the ceiling.
      const statuses = new Set<number>();
      for (let at = 0; at < 1_100; at += 100) for (const { statusCode } of await Promise.all(Array.from({ length: 100 }, () => withKey(h.app, key, 'POST', `/v1/email-databases/${id}/messages`, {})))) statuses.add(statusCode);
      expect([...statuses]).toEqual([400]);
    });
  });

  it('serves a tracked link and its image to a thousand readers behind one address (FR-088, 7.1)', async () => {
    await on({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_DISABLE_RATE_LIMITS: 'false', INLET_TRUSTED_PROXIES: 'true' }, async (h, id) => {
      const fake = installFakeProvider();
      const { senderId, domain } = await connectFake(h.ctx, id);
      await asAdmin(h, 'PATCH', `/v1/email-databases/${id}`, { tracking: { clicks: 'total', opens: 'total' } });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', '[One](https://shop.example/one)'), 1);
      await deliver(h.ctx);
      const [link, image] = ['l', 'o'].map((letter) => new RegExp(`https://inlet\\.example\\.com(/e/${letter}/[\\w.-]+)`).exec(fake.accepted[0]!.html!)![1]!);
      const headers = { 'x-forwarded-for': '198.51.100.7', 'user-agent': 'Mozilla/5.0' };
      const statuses = new Map<string, number>();
      for (let at = 0; at < 1_100; at += 50) {
        for (const answer of await Promise.all(Array.from({ length: 50 }, () => [link!, image!].map((url) => h.app.inject({ url, headers }))).flat())) statuses.set(String(answer.statusCode), (statuses.get(String(answer.statusCode)) ?? 0) + 1);
      }
      expect(Object.fromEntries(statuses)).toEqual({ 200: 1_100, 302: 1_100 });
    });
  });

  it('writes no address, name or token in the log of a whole day of work, errors included (section 11)', async () => {
    const lines: string[] = [];
    await on({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' }, async (h, id, key) => {
      const fake = installFakeProvider();
      await connectFake(h.ctx, id);
      const url = `/v1/email-databases/${id}`;
      await withKey(h.app, key, 'POST', `${url}/contacts`, { address: 'ada.secret@example.com', firstName: 'Augusta', subscriptions: [{ list: 'product-updates' }] });
      fake.answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'No mailbox ada.secret@example.com' });
      await withKey(h.app, key, 'POST', `${url}/messages`, { to: 'ada.secret@example.com', content: TEXT });
      await withKey(h.app, key, 'POST', `${url}/contacts/find`, { address: 'ada.secret@example.com' });
      await withKey(h.app, key, 'POST', `${url}/messages/search`, { address: 'ada.secret@example.com' });
      await deliver(h.ctx);
      // PostgreSQL refuses a write in the middle: the query is logged without what it was given.
      await h.ctx.db.execute(sql`alter table email_contacts add constraint no_probe check (first_name is distinct from 'Broken')`);
      try {
        expect((await withKey(h.app, key, 'POST', `${url}/contacts`, { address: 'other.secret@example.com', firstName: 'Broken' })).statusCode).toBe(500);
      } finally {
        await h.ctx.db.execute(sql`alter table email_contacts drop constraint no_probe`);
      }
      const link = await linkOf(h.ctx, await databaseRow(h.ctx, id), 'preferences', 'ada.secret@example.com');
      await visit(h.app, link);
      const text = lines.join('');
      expect(lines.length).toBeGreaterThan(5);
      expect(text).toContain('no_probe');
      for (const secret of ['secret@example.com', 'Augusta', link.split('/').at(-1)!, key]) expect(text).not.toContain(secret);
    }, { log: pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) }) });
  });
});
