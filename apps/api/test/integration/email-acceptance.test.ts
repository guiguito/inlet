import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { pino } from 'pino';
import sharp from 'sharp';
import { ERROR_STATUS } from '@inlet/shared';
import { emailMessages } from '../../src/db/schema.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { EventStoreCopy, eraseEvents, forgetErased } from '../../src/services/email/event-store.js';
import { runImports } from '../../src/services/email/imports.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { ProviderRefusal } from '../../src/services/email/providers/contract.js';
import { segmentUseCounters } from '../../src/services/email/segments.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { WebhookSender } from '../../src/services/email/webhook-sender.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { findPerson } from '../setup/find-person.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { connectFake, databaseRow, deliver, marketingVersion, messagesOf, settleEvents, stageBulk } from '../setup/mail.js';
import { linkOf, press } from '../setup/public.js';
import { Receiver } from '../setup/webhook-receiver.js';

/**
 * Release 10's closing acceptance (piece 17b, docs/plans/email-release-10-acceptance.md): the routes of Email PRD 7.1 and Email
 * Delivery 4 against the matrix of 7.2, read from the OpenAPI document so that none is forgotten; every error code of 7.3;
 * every tool of 8.3; a program that tries every way a key has to write to many; and an erased person looked for in every answer.
 */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Reply = Awaited<ReturnType<Harness['app']['inject']>>;
type Call = (method: Method, url: string, payload?: unknown, headers?: Record<string, string>) => Promise<Reply>;

const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };
const RULE = { groups: [{ rules: [{ field: 'userId', operator: 'exists' }] }] };
const near = new Receiver();

describe('Release 10 acceptance', () => {
  let h: Harness;
  let fake: FakeProvider;
  let projectId: string;
  let id: string;
  let base: string;
  let key: { id: string; secret: string };
  const lines: string[] = [];

  beforeAll(async () => {
    await near.start();
    h = await createHarness(
      { INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_WEBHOOK_ORIGINS: near.origin, INLET_SLACK_WEBHOOK_ORIGINS: near.origin, INLET_EMAIL_LINK_DOMAINS: 'links.example.com' },
      { log: pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) }) },
    );
  });
  afterAll(async () => {
    await flushTracking(h.ctx);
    await h.close();
    await near.stop();
  });
  beforeEach(async () => {
    await flushTracking(h.ctx);
    await h.reset();
    forgetReach();
    forgetSendRates();
    lines.length = 0;
    near.reset();
    fake = installFakeProvider();
    const domains = new Map<string, Json>();
    const read = (name: string) => (domains.get(name) ?? { name, providerId: `p-${name}`, state: 'verified', reason: null, records: [] }) as never;
    fake.domains = { list: async () => [read('mail.example.com')], create: async (name) => read(name), read: async ({ name }) => read(name), verify: async ({ name }) => read(name), setReturnPath: async ({ name }) => read(name) };
    fake.suppressions = { list: async function* () { yield []; }, remove: async () => undefined } as never;
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    base = `/v1/email-databases/${id}`;
    key = await createCredential(h, projectId, 'secret');
  });

  const admin: Call = (method, url, payload, headers = {}) => h.app.inject({ method, url, headers: { cookie: h.cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as never }) });
  const withSecret = (secret: string): Call => (method, url, payload, headers = {}) => withKey(h.app, secret, method, url, payload, headers);
  /** As an Admin, for what a test needs to be there. */
  const make = async (method: Method, path: string, payload?: unknown): Promise<Json> => {
    const answer = await admin(method, path.startsWith('/v1/') ? path : `${base}${path}`, payload);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path} ${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };

  /** A signed-in member of a project or of one email database. */
  async function member(email: string, role: string, scope: string): Promise<{ userId: string; call: Call }> {
    const { token } = await make('POST', `${scope}/invitations`, { role });
    const redeemed = await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email, password: 'a-long-enough-password' } });
    const cookie = await signIn(h.app, email, 'a-long-enough-password');
    return { userId: redeemed.json().id, call: (method, url, payload, headers = {}) => h.app.inject({ method, url, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as never }) }) };
  }

  const FORM = 'multipart/form-data; boundary=x';
  const picture = async () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
  const asForm = (file: Buffer) => Buffer.concat([Buffer.from('--x\r\ncontent-disposition: form-data; name="file"; filename="a.png"\r\ncontent-type: image/png\r\n\r\n'), file, Buffer.from('\r\n--x--\r\n')]);

  /** The routes the document names under an email database, and those of a project that concern email. */
  const documented = (): string[] => {
    const paths = (h.app.swagger() as { paths: Record<string, object> }).paths;
    return Object.entries(paths).filter(([path]) => /email|erasures/.test(path)).flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path.replace('/v1/email-databases/{databaseId}', '').replace('/v1/projects/{projectId}', 'project') || '/'}`));
  };

  let n = 0;
  const fresh = {
    contact: async () => (await make('POST', '/contacts', { address: `fresh${(n += 1)}@example.com`, tags: { add: ['fresh'] } })).contact.id as string,
    list: async () => (await make('POST', '/lists', { name: `Fresh ${(n += 1)}` })) as { id: string; name: string },
    segment: async () => (await make('POST', '/segments', { name: `Fresh ${(n += 1)}`, definition: RULE })).id as string,
    template: async (publish = false) => {
      const made = await make('POST', '/templates', { key: `fresh-${(n += 1)}`, name: 'Fresh', purpose: 'transactional', content: TEXT });
      if (publish) await make('POST', `/templates/${made.id}/publish`, { revision: made.revision });
      return made as { id: string; key: string; revision: number };
    },
    brand: async () => (await make('POST', '/brands', { name: `Fresh ${(n += 1)}` })).id as string,
    media: async () => {
      const answer = await admin('POST', `${base}/media`, asForm(await picture()), { 'content-type': FORM });
      expect(answer.statusCode, answer.body).toBe(201);
      return answer.json().id as string;
    },
    connection: async () => {
      await h.ctx.db.execute(sql`delete from email_connections where name like 'Fresh%'`);
      return (await make('POST', '/connections', { name: `Fresh ${(n += 1)}`, provider: 'fake', settings: { apiKey: 'fake-api-key-0123456789' } })).id as string;
    },
    sender: async () => (await make('POST', '/senders', { label: `Fresh ${(n += 1)}`, fromName: 'F', fromAddress: `f${n}@mail.example.com` })).id as string,
    message: async (more: object = {}) => (await make('POST', '/messages', { to: `m${(n += 1)}@example.com`, content: TEXT, ...more })).id as string,
    webhook: async () => {
      await h.ctx.db.execute(sql`delete from email_webhook_endpoints where name like 'Fresh%'`);
      return (await make('POST', '/webhooks', { name: `Fresh ${(n += 1)}`, url: `${near.origin}/w`, events: ['contact.created'] })).id as string;
    },
    import: async () => (await make('POST', '/imports', { csv: `email\nfile${(n += 1)}@example.com` })).id as string,
  };

  /** One thing of each kind, whose IDs fill the paths of the routes. */
  async function furnish() {
    const { connectionId, senderId } = await connectFake(h.ctx, id);
    const list = (await make('GET', '/lists')).lists[0].id as string;
    const { contact } = await make('POST', '/contacts', { address: 'ada@example.com', userId: 'user-ada', firstName: 'Ada', subscriptions: [{ list, consent: 'At the counter' }] });
    const template = await fresh.template(true);
    const messageId = await fresh.message();
    await deliver(h.ctx);
    const webhookId = await fresh.webhook();
    await h.ctx.db.execute(sql`update email_webhook_endpoints set name = 'CRM'`);
    const [domain] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_domains where email_database_id = ${id}`)).rows;
    return {
      databaseId: id, projectId, connectionId, senderId, listId: list, contactId: contact.id as string, templateId: template.id, templateKey: template.key, messageId, webhookId, domainId: domain!.id,
      deliveryId: (await make('POST', `/webhooks/${webhookId}/test`)).id as string, segmentId: await fresh.segment(), importId: await fresh.import(), brandId: await fresh.brand(), mediaId: await fresh.media(),
      warmupId: (await make('POST', '/warmups', { domainId: domain!.id, firstVolume: 10, targetVolume: 20, days: 5 })).id as string, number: '1', stream: 'transactional', kind: 'transactional', sendingId: 'inline', what: 'contacts', campaignId: (await make('POST', '/campaigns', { name: 'Spring', content: TEXT, listId: list })).id as string, ...(await letter().then(async (own) => (await make('PATCH', `/newsletters/${own.newsletterId}`, { revision: 0, name: 'Tides' }), { newsletterId: own.newsletterId, issueId: own.issueId }))),
    } as Record<string, string>;
  }

  /** A newsletter and an issue of it, in this state. Those made before go with their lists, or a database would hold too many: `furnish` renames its own. */
  async function letter(state = 'draft', more: Json = {}): Promise<{ newsletterId: string; issueId: string; name: string }> {
    await h.ctx.db.execute(sql`delete from email_newsletters where name like 'Letter %'`);
    await h.ctx.db.execute(sql`delete from email_lists l where l.name like 'Letter %' and not exists (select 1 from email_newsletters n where n.list_id = l.id)`);
    const { id: newsletterId, name } = await make('POST', '/newsletters', { name: `Letter ${(n += 1)}` });
    const { id: issueId } = await make('POST', `/newsletters/${newsletterId}/issues`, { name: 'Tides', content: { en: { ...TEXT.en, preheader: '' } }, ...more });
    if (state === 'sent') await h.ctx.db.execute(sql`update email_sendings set state = 'sent', version = draft, version_revision = revision, started_at = now(), finished_at = now() where id = ${issueId}`);
    return { newsletterId, issueId, name };
  }

  // --- 7.1 and 7.2 ---------------------------------------------------------------------

  /**
   * Who may, by 7.2: `v`iewer, `k`ey, `c`reator, `a`dmin. `path` fills what a call destroys or changes for good with something of its own;
   * `ok` is what a permitted call answers when the state of things, and not the right, decides.
   */
  type Row = [may: string, route: string, body?: unknown, more?: { path?: (row: Record<string, string>) => Promise<Record<string, string>>; query?: string | ((row: Record<string, string>) => string); ok?: number[]; as?: string; before?: () => Promise<unknown>; headers?: Record<string, string> }];

  async function matrix(at: Record<string, string>, targetId: string): Promise<Row[]> {
    const mail = { to: 'ada@example.com', content: TEXT };
    const png = asForm(await picture());
    const template = async () => ({ templateId: (await fresh.template()).id });
    /** A campaign in this state, with one subscriber to receive it. */
    const campaign = async (state: unknown = 'draft', stream = 'marketing') => {
      const made = await make('POST', '/campaigns', { name: 'Fresh', content: { en: { ...TEXT.en, preheader: '' } }, stream, listId: stream === 'service' ? null : at.listId, audience: { segmentId: undefined, rules: { groups: [{ rules: [{ field: 'address', operator: 'equals', value: 'reader@example.com' }] }] } } });
      if (typeof state === 'string' && state !== 'draft') await h.ctx.db.execute(sql`update email_sendings set state = ${state}::inlet_email_sending_state, version = draft, version_revision = revision, stream = ${stream}::inlet_email_stream, finished_at = case when ${state} = 'sent' then now() end, held_reason = case when ${state} = 'held' then 'audience_grew' end, paused_by = case when ${state} = 'paused' then 'person' end where id = ${made.id}`);
      return { campaignId: made.id as string, sendingId: made.id as string };
    };
    await make('POST', '/contacts', { address: 'reader@example.com', subscriptions: [{ list: at.listId, consent: 'At the counter' }] });
    /** One person drawn, who waits for the first wave. */
    const waiting = async (sendingId: string) => {
      await h.ctx.db.execute(sql`insert into email_audience (sending_id, contact_id, place) select ${sendingId}, id, 1 from email_contacts where address = 'reader@example.com' and email_database_id = ${id}`);
      await h.ctx.db.execute(sql`update email_sendings set audience_size = 1, staged_place = 1, staged_at = now() where id = ${sendingId}`);
    };
    const over = async () => {
      const made = await campaign('sent');
      await h.ctx.db.execute(sql`update email_sendings set audience_size = 0, started_at = now() where id = ${made.sendingId}`);
      return made;
    };
    const working = () => h.ctx.db.execute(sql`update email_connections set state = 'ready', paused_by = null, paused_until = null, state_reasons = '[]'`);
    /** A receiving domain on the test connection. */
    const receiving = async () => {
      await h.ctx.db.execute(sql`insert into email_receiving_domains (id, email_database_id, connection_id, name) select 'rcd_1', ${id}, id, 'help.example.com' from email_connections where email_database_id = ${id} and provider = 'test' on conflict do nothing`);
      return { receivingDomainId: 'rcd_1' };
    };
    const testConnection = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_connections where email_database_id = ${id} and provider = 'test'`)).rows[0]!.id;
    return [
      // The email database, its settings, the shared routes.
      ['vkca', 'GET /'], ['-kca', 'PATCH /', { name: 'Harbour' }, { as: 'its name' }], ['-k-a', 'PATCH /', { timezone: 'Europe/Paris' }, { as: 'other settings' }], ['---a', 'PATCH /', { tracking: { opens: 'total' } }, { as: 'tracking' }],
      ['---a', 'PATCH /', { keySending: true }, { as: 'key sending on' }], ['-k-a', 'PATCH /', { keySending: false }, { as: 'key sending off' }], ['---a', 'PATCH /', { keyLimits: { addressesPerDay: 20_000 } }, { as: 'a ceiling raised' }],
      ['-k-a', 'DELETE /', undefined, { path: async () => ({ databaseId: (await make('POST', `/v1/projects/${projectId}/email-databases`, { name: 'Throwaway' })).id }) }],
      ['vkca', 'GET /activity'], ['-k-a', 'GET /deletion-impact'], ['vkca', 'GET /hold'], ['---a', 'POST /hold/release', { label: 'x' }, { ok: [409] }],
      ['vkca', 'GET /analytics-link'], ['---a', 'PUT /analytics-link', { analyticsDatabaseId: null }],
      ['vkca', 'GET /members'], ['-k-a', 'PUT /members/{userId}', { role: 'viewer' }, { path: async () => ({ userId: targetId }) }], ['-k-a', 'DELETE /members/{userId}', undefined, { path: async () => ({ userId: (await make('PUT', `/members/${targetId}`, { role: 'viewer' })) && targetId }) }],
      ['-k-a', 'GET /invitations'], ['-k-a', 'POST /invitations', { role: 'viewer' }], ['-k-a', 'POST /invitations/{invitationId}/revoke', undefined, { path: async () => ({ invitationId: (await make('POST', '/invitations', { role: 'viewer' })).id }) }],
      ['-kca', 'GET /slack-notifications'], ['-kca', 'PATCH /slack-notifications', { channel: '#mail' }], ['-kca', 'POST /slack-notifications/test'],
      ['vkca', 'GET project/email-databases'], ['-kca', 'POST project/email-databases', { name: 'Another' }], ['vkca', 'GET project/email-contacts', undefined, { query: '?userId=user-ada' }],
      ['-k-a', 'POST project/erasures/preview', { kind: 'address', id: 'nobody@example.com' }], ['-k-a', 'POST project/erasures', { kind: 'address', id: 'nobody@example.com', confirm: 'nobody@example.com', databases: [id] }],
      // People.
      ['-kca', 'POST /contacts', { address: 'ada@example.com', company: 'Harbour' }], ['-kca', 'POST /contacts/batch', { contacts: [{ address: 'ada@example.com' }] }], ['vkca', 'POST /contacts/search', {}], ['vkca', 'POST /contacts/find', { address: 'ada@example.com' }],
      ['vkca', 'GET /contacts/{contactId}'], ['-kca', 'PATCH /contacts/{contactId}', { firstName: 'Ada' }], ['-k-a', 'DELETE /contacts/{contactId}', undefined, { path: async () => ({ contactId: await fresh.contact() }) }],
      ['vkca', 'GET /contacts/{contactId}/timeline'], ['vkca', 'GET /contacts/{contactId}/links'], ['vkca', 'GET /contacts/{contactId}/export'], ['vkca', 'GET /attributes'], ['vkca', 'GET /tags'],
      ['-kca', 'POST /events', { contact: { address: 'ada@example.com' }, name: 'order_paid' }], ['vkca', 'GET /event-names'],
      ['-kca', 'POST /contacts/bulk', { filter: { tag: 'nobody' }, action: { do: 'add_tags', tags: ['x'] } }, { as: 'edit' }], ['-k-a', 'POST /contacts/bulk', { filter: { tag: 'nobody' }, action: { do: 'delete' } }, { as: 'delete' }],
      ['vkca', 'GET /lists'], ['-kca', 'POST /lists', { name: 'More' }], ['vkca', 'GET /lists/{listId}'], ['-kca', 'PATCH /lists/{listId}', { description: 'x' }],
      ['-kca', 'DELETE /lists/{listId}', undefined, { path: async () => { const list = await fresh.list(); return { listId: list.id, name: list.name }; }, query: ({ name }) => `?confirm=${encodeURIComponent(name!)}` }],
      ['-kca', 'POST /lists/{listId}/subscriptions', { address: 'ada@example.com', state: 'removed' }],
      ['vkca', 'GET /lists/{listId}/confirmation'], ['-kca', 'PUT /lists/{listId}/confirmation', { revision: 0, content: null }, { path: async () => ({ listId: (await fresh.list()).id }) }],
      ['--ca', 'POST /lists/{listId}/confirmation/publish', { revision: 0 }, { path: async () => ({ listId: (await fresh.list()).id }), as: 'key sending off' }],
      ['-kca', 'POST /lists/{listId}/confirmation/publish', { revision: 0 }, { path: async () => ({ listId: (await fresh.list()).id }), before: () => h.ctx.db.execute(sql`update email_databases set key_sending = true`), as: 'key sending on' }],
      ['vkca', 'GET /lists/{listId}/welcome'], ['-kca', 'PUT /lists/{listId}/welcome', { revision: 0, content: null }, { path: async () => ({ listId: (await fresh.list()).id }) }],
      ...([['POST /lists/{listId}/welcome/publish', { revision: 0 }], ['PATCH /lists/{listId}', { welcomeOn: true }]] as const).flatMap(([route, body]): Row[] => [
        ['--ca', route, body, { path: async () => ({ listId: (await fresh.list()).id }), before: working, as: 'the welcome message, key sending off' }],
        ['-kca', route, body, { path: async () => ({ listId: (await fresh.list()).id }), before: async () => void (await working(), await h.ctx.db.execute(sql`update email_databases set key_sending = true`)), as: 'the welcome message, key sending on' }],
      ]),
      ['vkca', 'GET /held'], ['--ca', 'POST /held/release', { all: true, confirmRecipientCount: 0 }], ['--ca', 'POST /held/drop', { all: true, confirmRecipientCount: 0 }],
      ['-kca', 'POST /suppressions', { address: 'zed@example.com' }], ['vkca', 'POST /suppressions/search', {}], ['-k-a', 'POST /suppressions/remove', { address: 'gone@example.com', reason: 'manual' }, { before: () => make('POST', '/suppressions', { address: 'gone@example.com' }) }],
      ['vkca', 'GET /segments'], ['-kca', 'POST /segments', { name: 'S', definition: RULE }], ['vkca', 'POST /segments/preview', { definition: RULE }], ['vkca', 'GET /segments/{segmentId}'], ['-kca', 'PATCH /segments/{segmentId}', { name: 'T' }],
      ['-kca', 'DELETE /segments/{segmentId}', undefined, { path: async () => ({ segmentId: await fresh.segment() }) }], ['-kca', 'POST /segments/{segmentId}/duplicate'],
      ['vkca', 'GET /imports'], ['-kca', 'POST /imports', { csv: 'email\nx@example.com' }], ['vkca', 'GET /imports/{importId}'], ['vkca', 'GET /imports/{importId}/problems'], ['-kca', 'POST /imports/{importId}/start', {}, { path: async () => ({ importId: await fresh.import() }) }],
      ['vkca', 'GET /export/{what}'], ['vkca', 'POST /export/{what}', {}],
      // Content.
      ['vkca', 'POST /content/check', { content: TEXT }], ['vkca', 'POST /content/render', { content: TEXT }], ['vkca', 'POST /content/convert', { markdown: 'x' }], ['vkca', 'GET /content/reference'],
      ['vkca', 'GET /templates'], ['-kca', 'POST /templates', { name: 'N', purpose: 'campaign' }], ['vkca', 'GET /templates/{templateId}'], ['-kca', 'PATCH /templates/{templateId}', { revision: 0, name: 'M' }, { path: template }],
      ['-kca', 'DELETE /templates/{templateId}', undefined, { path: async () => { const made = await fresh.template(); return { templateId: made.id, name: made.key }; }, query: ({ name }) => `?confirm=${name}` }],
      ['-kca', 'POST /templates/{templateId}/publish', { revision: 0 }, { path: template }], ['vkca', 'GET /templates/{templateId}/versions'], ['vkca', 'GET /templates/{templateId}/versions/{number}'], ['vkca', 'GET /templates/{templateId}/compare', undefined, { query: '?from=1' }], ['-kca', 'POST /templates/{templateId}/versions/{number}/restore'],
      ['vkca', 'GET /brands'], ['-kca', 'POST /brands', { name: 'B' }], ['vkca', 'GET /brands/{brandId}'], ['-kca', 'PATCH /brands/{brandId}', { name: 'C' }], ['-kca', 'DELETE /brands/{brandId}', undefined, { path: async () => ({ brandId: await fresh.brand() }) }],
      ['vkca', 'GET /media'], ['-kca', 'POST /media', png, { headers: { 'content-type': FORM } }], ['vkca', 'GET /media/{mediaId}'], ['-kca', 'PATCH /media/{mediaId}', { alternativeText: 'x' }], ['-kca', 'DELETE /media/{mediaId}', undefined, { path: async () => ({ mediaId: await fresh.media() }) }],
      // Messages.
      ['-kca', 'POST /messages', mail, { before: working }], ['vkca', 'POST /messages/search', {}], ['vkca', 'GET /messages/{messageId}'], ['vkca', 'GET /messages/{messageId}/events'], ['vkca', 'GET /messages/{messageId}/content'],
      ['-kca', 'POST /messages/{messageId}/cancel', undefined, { path: async () => ({ messageId: await fresh.message({ sendAt: new Date(Date.now() + 3_600_000).toISOString() }) }) }], ['-kca', 'POST /messages/{messageId}/resend', undefined, { before: working }],
      ['vkca', 'GET /labels'], ['-kca', 'POST /tests', { to: ['admin@inlet.test'], content: TEXT }, { before: working, as: 'to a member' }], ['--ca', 'POST /tests', { to: ['stranger@example.com'], content: TEXT }, { before: working, as: 'to a stranger' }], ['vkca', 'POST /preflight', { content: TEXT }],
      // Campaigns, and what is done with any sending.
      ['vkca', 'GET /campaigns'], ['-kca', 'POST /campaigns', { name: 'C' }], ['vkca', 'GET /campaigns/{campaignId}'], ['-kca', 'PATCH /campaigns/{campaignId}', { revision: 0, name: 'D' }, { path: campaign }], ['---a', 'PATCH /campaigns/{campaignId}', { revision: 0, capExempt: true }, { path: campaign, as: 'exempt from the cap' }], ['-kca', 'DELETE /campaigns/{campaignId}', undefined, { path: campaign, as: 'a draft' }],
      ['-k-a', 'DELETE /campaigns/{campaignId}', undefined, { path: () => campaign('sent'), as: 'one that was sent' }], ['vkca', 'POST /campaigns/{campaignId}/audience', {}], ['-kca', 'POST /campaigns/{campaignId}/duplicate'], ['-kca', 'POST /campaigns/{campaignId}/archive', {}, { path: () => campaign('sent') }],
      ['vkca', 'POST /sendings/{sendingId}/preflight', {}, { path: campaign }], ['-kca', 'POST /sendings/{sendingId}/test', { to: ['admin@inlet.test'] }, { path: campaign, before: working, as: 'to a member' }], ['--ca', 'POST /sendings/{sendingId}/test', { to: ['stranger@example.com'] }, { path: campaign, before: working, as: 'to a stranger' }],
      ...([['POST', 'send', 'draft', {}], ['PUT', 'schedule', 'draft', { local: '2030-01-01T09:00', timezone: 'UTC' }], ['PUT', 'schedule', 'scheduled', { local: '2030-01-02T09:00', timezone: 'UTC' }], ['POST', 'update-scheduled', 'scheduled', {}], ['POST', 'confirm', 'held', {}], ['POST', 'resume', 'paused', {}], ['POST', 'release', 'sending', { people: 1, wave: 1 }], ['POST', 'choose-variant', 'sending', { winner: 'a' }], ['POST', 'retry-failures', 'sending', {}]] as const).flatMap(([method, act, state, body]): Row[] => {
        const route = `${method} /sendings/{sendingId}/${act}`;
        const sent = act === 'resume' || act === 'choose-variant' ? body : { ...body, confirmRecipientCount: act === 'retry-failures' ? 0 : 1 };
        const ready = async (stream?: string) => {
          const made = await campaign(state, stream);
          if (act === 'release') await waiting(made.sendingId);
          // A test of one person, released.
          if (act === 'choose-variant') await h.ctx.db.execute(sql`update email_sendings set audience_size = 2, test_size = 1, released_place = 1 where id = ${made.sendingId}`);
          return made;
        };
        const more = { path: () => ready(), before: async () => void (await working()) };
        const on = async () => void (await working(), await h.ctx.db.execute(sql`update email_databases set key_sending = true`));
        return [
          ['--ca', route, sent, { ...more, as: `${state}, key sending off` }], ['-kca', route, sent, { ...more, before: on, as: `${state}, key sending on` }],
          ['---a', route, { ...sent, promotesNothing: true }, { ...more, path: () => ready('service'), before: on, as: `${state}, a service campaign` }],
        ];
      }),
      ...([['POST', 'confirm', { hadLeft: true }], ['DELETE', 'schedule', undefined, '?hadLeft=false']] as const).map(([method, act, body, query]): Row => ['--ca', `${method} /sendings/{sendingId}/${act}`, body, { path: async () => { const made = await campaign(); await working(); await make('PUT', `/sendings/${made.sendingId}/schedule`, { local: '2030-01-01T09:00', timezone: 'UTC', confirmRecipientCount: 1 }); await h.ctx.db.execute(sql`update email_sendings set state = 'held', held_reason = 'restored_from_backup', held_at = now() where id = ${made.sendingId}`); return made; }, before: () => h.ctx.db.execute(sql`update email_databases set key_sending = true`), ...(query ? { query } : {}), as: 'brought back by a backup' }]),
      ['-kca', 'DELETE /sendings/{sendingId}/schedule', undefined, { path: () => campaign('scheduled') }], ['-kca', 'POST /sendings/{sendingId}/pause', {}, { path: () => campaign('sending') }], ['--ca', 'POST /sendings/{sendingId}/pause', { until: '2030-01-01T09:00:00Z' }, { path: () => campaign('sending'), as: 'with an end' }],
      ['-kca', 'POST /sendings/{sendingId}/stop', undefined, { path: () => campaign('sending') }], ['-kca', 'POST /sendings/{sendingId}/follow-up', { what: 'capped' }, { path: over }], ['-kca', 'POST /sendings/{sendingId}/hold', undefined, { path: () => campaign('sending') }],
      // Newsletters and their issues. Publishing on the web sends nothing, so a key may.
      ['vkca', 'GET /newsletters'], ['-kca', 'POST /newsletters', { name: 'Notes' }], ['-kca', 'GET /newsletters/free-slug', undefined, { query: '?name=Notes' }], ['vkca', 'GET /newsletters/{newsletterId}'], ['-kca', 'PATCH /newsletters/{newsletterId}', { revision: 0, description: 'x' }, { path: letter }],
      ['-kca', 'PATCH /newsletters/{newsletterId}', { revision: 0, frequencyCap: true, quietHours: true }, { path: letter, as: 'its cap and its night switched on' }],
      ...(['frequencyCap', 'quietHours'] as const).map((choice): Row => ['--ca', 'PATCH /newsletters/{newsletterId}', { revision: 1, [choice]: false }, { path: async () => { const made = await letter(); await make('PATCH', `/newsletters/${made.newsletterId}`, { revision: 0, [choice]: true }); return made; }, as: `${choice} switched off` }]),
      ['vkca', 'POST /newsletters/{newsletterId}/preview', { what: 'subscribe' }], ['vkca', 'GET /newsletters/{newsletterId}/report'], ['-k-a', 'GET /newsletters/{newsletterId}/deletion-impact'], ['-k-a', 'DELETE /newsletters/{newsletterId}', undefined, { path: letter, query: ({ name }) => `?confirm=${encodeURIComponent(name!)}` }],
      ['vkca', 'GET /newsletters/{newsletterId}/issues'], ['-kca', 'POST /newsletters/{newsletterId}/issues', { name: 'I' }], ['vkca', 'GET /issues/{issueId}'], ['-kca', 'PATCH /issues/{issueId}', { revision: 0, name: 'J' }, { path: letter }],
      ['-kca', 'DELETE /issues/{issueId}', undefined, { path: letter, as: 'a draft' }], ['-kca', 'DELETE /issues/{issueId}', undefined, { path: () => letter('sent'), as: 'one that was sent, its report kept' }], ['-k-a', 'DELETE /issues/{issueId}', undefined, { path: () => letter('sent'), query: '?report=true', as: 'its report too' }],
      ['-kca', 'POST /issues/{issueId}/duplicate'], ['-kca', 'POST /issues/{issueId}/publish-web', { revision: 0 }, { path: letter }], ['vkca', 'GET /issues/{issueId}/web-page', undefined, { path: () => letter('sent') }], ['-kca', 'PATCH /issues/{issueId}/web-page', { revision: 0, title: 'K' }, { path: () => letter('sent') }],
      // Reports.
      ['vkca', 'GET /overview'], ['vkca', 'GET /calendar', undefined, { query: '?from=2030-01-01&to=2030-01-31' }], ['vkca', 'GET /reports/{kind}'], ['vkca', 'GET /reports/{kind}/{sendingId}'], ['vkca', 'GET /reports/{kind}/{sendingId}/hours'], ['vkca', 'GET /reports/{kind}/{sendingId}/time-to-click'], ['vkca', 'GET /history/sendings'], ['vkca', 'GET /history/recipient-domains'],
      // Delivery.
      ['-kca', 'GET /providers'], ['-kca', 'GET /connections'], ['---a', 'POST /connections', { name: 'Fresh too', provider: 'fake', settings: { apiKey: 'fake-api-key-0123456789' } }, { before: () => h.ctx.db.execute(sql`delete from email_connections where name like 'Fresh%'`) }], ['-kca', 'GET /connections/{connectionId}'],
      ['---a', 'PATCH /connections/{connectionId}', { name: 'Account' }], ['---a', 'DELETE /connections/{connectionId}', undefined, { path: async () => ({ connectionId: await fresh.connection() }) }], ['-kca', 'POST /connections/{connectionId}/check'], ['-kca', 'POST /connections/{connectionId}/pause'],
      ['---a', 'POST /connections/{connectionId}/resume'], ['---a', 'POST /connections/{connectionId}/setup-events', {}, { ok: [400] }], ['-kca', 'POST /connections/{connectionId}/diagnostic', { email: 'admin@inlet.test' }, { before: working }], ['-kca', 'POST /connections/{connectionId}/import-suppressions'],
      ['-kca', 'GET /streams'], ['---a', 'PUT /streams/{stream}', { connectionId: at.connectionId, defaultSenderId: at.senderId }, { before: working }],
      ['vkca', 'GET /senders'], ['--ca', 'POST /senders', { label: 'a', fromName: 'a', fromAddress: 'z@mail.example.com' }], ['vkca', 'GET /senders/{senderId}'], ['--ca', 'PATCH /senders/{senderId}', { label: 'b' }], ['--ca', 'DELETE /senders/{senderId}', undefined, { path: async () => ({ senderId: await fresh.sender() }) }],
      ['vkca', 'GET /domains'], ['-kca', 'POST /domains', { connectionId: at.connectionId, domain: 'news.example.com' }], ['-kca', 'GET /connections/{connectionId}/domains'], ['vkca', 'GET /domains/{domainId}'], ['-kca', 'POST /domains/{domainId}/check'],
      ['-kca', 'DELETE /domains/{domainId}', undefined, { path: async () => ({ domainId: (await make('POST', '/domains', { connectionId: at.connectionId, domain: `d${(n += 1)}.example.com` })).id }) }], ['-kca', 'PUT /domains/{domainId}/return-path', { host: 'bounce.mail.example.com' }], ['--ca', 'POST /domains/{domainId}/resume'],
      ['vkca', 'GET /receiving-domains'], ['---a', 'POST /receiving-domains', { connectionId: testConnection, domain: 'in.example.com' }], ['vkca', 'GET /receiving-domains/{receivingDomainId}', undefined, { path: receiving }], ['-kca', 'POST /receiving-domains/{receivingDomainId}/check', undefined, { path: receiving }],
      ['---a', 'POST /receiving-domains/{receivingDomainId}/setup', { create: true }, { path: receiving }], ['---a', 'DELETE /receiving-domains/{receivingDomainId}', undefined, { path: receiving }],
      ['vkca', 'POST /inspect-domain', { domain: 'example.com' }], ['vkca', 'GET /link-domain'], ['---a', 'PUT /link-domain', { domain: null }], ['---a', 'POST /link-domain/check', undefined, { ok: [400] }],
      ['vkca', 'GET /deliverability'], ['vkca', 'GET /limits'], ['-k-a', 'PATCH /limits', { guard: { bouncePercent: 1 } }, { as: 'stricter' }], ['---a', 'PATCH /limits', { guard: { bouncePercent: 3 } }, { as: 'looser' }],
      ['-k-a', 'PATCH /limits', { frequencyCap: { messages: 2, days: 7 }, quietHours: { from: '22:00', to: '08:00' } }, { as: 'a cap and a night switched on' }],
      ['---a', 'PATCH /limits', { frequencyCap: null, quietHours: null }, { as: 'and off', before: () => h.ctx.db.execute(sql`update email_databases set cap_messages = 2, cap_days = 7 where id = ${id}`) }],
      ['vkca', 'GET /warmups'], ['-kca', 'POST /warmups', { domainId: at.domainId, firstVolume: 10, targetVolume: 20, days: 5 }, { before: () => h.ctx.db.execute(sql`update email_warmups set state = 'ended'`) }], ['vkca', 'GET /warmups/{warmupId}'],
      ['-kca', 'PATCH /warmups/{warmupId}', { state: 'paused' }, { as: 'pause', before: () => h.ctx.db.execute(sql`update email_warmups set state = 'ended' where id <> ${at.warmupId}`).then(() => h.ctx.db.execute(sql`update email_warmups set state = 'running' where id = ${at.warmupId}`)) }],
      ['--ca', 'PATCH /warmups/{warmupId}', { advisory: true }, { as: 'only warn' }], ['--ca', 'PATCH /warmups/{warmupId}', { state: 'ended' }, { as: 'end', before: () => h.ctx.db.execute(sql`update email_warmups set state = 'running' where id = ${at.warmupId}`) }],
      // Webhooks.
      ['-k-a', 'GET /webhooks'], ['---a', 'POST /webhooks', { name: 'Fresh too', url: `${near.origin}/x`, events: ['*'] }, { before: () => h.ctx.db.execute(sql`delete from email_webhook_endpoints where name like 'Fresh%'`) }], ['-k-a', 'GET /webhooks/{webhookId}'], ['---a', 'PATCH /webhooks/{webhookId}', { name: 'CRM' }],
      ['-k-a', 'DELETE /webhooks/{webhookId}', undefined, { path: async () => ({ webhookId: await fresh.webhook() }) }], ['---a', 'POST /webhooks/{webhookId}/rotate'], ['-k-a', 'POST /webhooks/{webhookId}/pause'], ['---a', 'POST /webhooks/{webhookId}/resume'], ['-k-a', 'POST /webhooks/{webhookId}/test'],
      ['-k-a', 'GET /webhooks/{webhookId}/deliveries'], ['-k-a', 'POST /webhooks/{webhookId}/deliveries/{deliveryId}/redeliver'],
    ];
  }
  const urlOf = (route: string, at: Record<string, string>, query = '') => {
    const path = route.split(' ')[1]!;
    const whole = path.startsWith('project') ? path.replace('project', '/v1/projects/{projectId}') : `/v1/email-databases/{databaseId}${path === '/' ? '' : path}`;
    return `${whole.replace(/\{(\w+)\}/g, (_, name: string) => at[name] ?? `none-for-${name}`)}${query}`;
  };
  const partsOf = ([, route, body, more = {}]: Row) => ({ method: route.split(' ')[0] as Method, route, body, more });

  it('serves the routes 7.1 and Delivery 4 name for Release 10, none of a later release, and no other', async () => {
    const at = await furnish();
    const rows = await matrix(at, 'usr_x');
    const served = documented();
    // The one route no credential opens: a provider's signature does (EM-231).
    const own = [...new Set(rows.map(([, route]) => route)), 'POST /v1/email-provider-events/{connectionId}'];
    expect(served.toSorted()).toEqual(own.toSorted());
    expect(served.toSorted().filter((route) => /flow|calendar|\/held|\/events$|replies|welcome/.test(route))).toEqual([
      ...['/calendar', '/held', '/lists/{listId}/welcome', '/messages/{messageId}/events'].map((path) => `GET ${path}`), 'POST /events', 'POST /held/drop', 'POST /held/release', 'POST /lists/{listId}/welcome/publish', 'PUT /lists/{listId}/welcome',
    ]);
    // What a sending of Release 11 or 12 would be asked for is no route: a program that tries it is told so.
    for (const path of ['/flows', '/replies']) for (const method of ['GET', 'POST'] as const) expect((await admin(method, `${base}${path}`, method === 'POST' ? {} : undefined)).statusCode, `${method} ${path}`).toBe(404);
  });

  it('answers every route for each role, at each scope, and each credential exactly as 7.2 says', { timeout: 240_000 }, async () => {
    const at = await furnish();
    await make('PATCH', '/slack-notifications', { webhookUrl: `${near.origin}/services/T0/B0/x`, enabled: true });
    const project = `/v1/projects/${projectId}`;
    const target = await member('target@example.com', 'viewer', project);
    const other = (await make('POST', `${project}/email-databases`, { name: 'Other' })).id as string;
    type Who = { name: string; letter: string; scope?: 'project' | 'database'; userId?: string; call: Call };
    const who: Who[] = [{ name: 'the project’s secret key', letter: 'k', call: withSecret(key.secret) }];
    for (const role of ['viewer', 'creator', 'admin']) {
      for (const scope of ['project', 'database'] as const) who.push({ name: `a ${role} of the ${scope}`, letter: role[0]!, scope, ...(await member(`${scope}-${role}@example.com`, role, scope === 'project' ? project : base)) });
    }
    const outside: [string, Call, number, string][] = [
      ['nobody', (method, url, payload, headers = {}) => h.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as never }) }), 401, 'unauthenticated'],
      ['a publishable key', withSecret((await createCredential(h, projectId, 'publishable')).secret), 403, 'insufficient_scope'],
      ['the secret key of another project', withSecret((await createCredential(h, await createProject(h, 'Elsewhere'), 'secret')).secret), 404, ''],
      ['a member of another email database', (await member('guest@example.com', 'admin', `/v1/email-databases/${other}`)).call, 404, ''],
    ];
    const wrong: string[] = [];
    let calls = 0;
    const tell = (row: Row, name: string, answer: Reply, wanted: string) => wrong.push(`${row[1]}${row[3]?.as ? ` (${row[3].as})` : ''} as ${name}: ${answer.statusCode} ${answer.statusCode >= 400 ? errorCode(answer) : ''}, wanted ${wanted}`);
    for (const row of await matrix(at, target.userId)) {
      const { method, route, body, more } = partsOf(row);
      const ofProject = route.includes(' project');
      const reset = async () => {
        await h.ctx.db.execute(sql`update email_databases set key_sending = false, name = 'Harbour', track_opens = 'off', key_addresses_per_day = null where id = ${id}`);
        await more.before?.();
      };
      for (const [name, call, status, code] of outside) {
        const query = typeof more.query === 'function' ? more.query({ name: 'x' }) : more.query;
        const answer = await call(method, urlOf(route, at, query), body, more.headers);
        calls += 1;
        // Answered for the databases a caller may open, and here there is none: the others are not mentioned.
        if (route === 'GET project/email-contacts' && answer.statusCode === 200) {
          expect(answer.json()).toEqual({ contacts: [] });
          continue;
        }
        // The Admin of one database of the project may erase in that one.
        if (route.includes('erasures') && name === 'a member of another email database') {
          expect(answer.body).not.toContain(id);
          continue;
        }
        if (answer.statusCode !== status || (code && errorCode(answer) !== code)) tell(row, name, answer, `${status} ${code}`);
      }
      for (const one of who) {
        await reset();
        const own = { ...at, ...(await more.path?.(at)) };
        // A role on one database cannot make another in the project.
        if (route === 'DELETE /' && one.scope === 'database') await make('PUT', `/v1/email-databases/${own.databaseId}/members/${one.userId}`, { role: one.name.split(' ')[1] });
        const answer = await one.call(method, urlOf(route, own, typeof more.query === 'function' ? more.query(own) : more.query), body, more.headers);
        calls += 1;
        // The list and the making of databases are the project's, for every type.
        const may = row[0].includes(one.letter) && !(route.endsWith('project/email-databases') && one.scope === 'database');
        const good = may ? (more.ok ?? [200, 201, 202]).includes(answer.statusCode) : [403, ...(one.scope === 'database' && ofProject ? [404] : [])].includes(answer.statusCode) && ['forbidden', 'insufficient_scope', 'key_sending_disabled', 'project_not_found'].includes(errorCode(answer));
        if (!good) tell(row, one.name, answer, may ? `one of ${String(more.ok ?? '2xx')}` : 'a refusal');
      }
    }
    expect(wrong).toEqual([]);
    expect(calls).toBeGreaterThan(1_300);
    // A provider's address opens for its signature alone, whoever asks.
    for (const call of [admin, withSecret(key.secret), ...outside.map(([, one]) => one)]) {
      const answer = await call('POST', `/v1/email-provider-events/${at.connectionId}`, { type: 'delivered' });
      expect(answer.statusCode, answer.body).toBe(401);
    }
  });

  // --- 7.3 -----------------------------------------------------------------------------

  /** Section 7.3 and 8.3 of the PRD, read from it, so that what is asked and what is tested cannot part. */
  const prd = readFileSync(new URL('../../../../docs/prd/email.md', import.meta.url), 'utf8');
  const section = (from: string, to: string) => prd.slice(prd.indexOf(from), prd.indexOf(to, prd.indexOf(from)));

  it('answers every error code of 7.3 with its status, each caused through the API', async () => {
    const at = await furnish();
    const seen = new Map<string, number>();
    const cause = async (code: string, answer: Promise<Reply>) => {
      const reply = await answer;
      expect([errorCode(reply), reply.statusCode], reply.body).toEqual([code, ERROR_STATUS[code as keyof typeof ERROR_STATUS]]);
      // Foundations 20.6: a sentence for a person, never a trace.
      expect(reply.json().error.message).toMatch(/^[A-Z\d].{10,}[.?]$/s);
      seen.set(code, reply.statusCode);
      return reply;
    };
    const as = (method: Method, path: string, body?: unknown) => admin(method, `${base}${path}`, body);
    const byKey = (method: Method, path: string, body?: unknown) => withKey(h.app, key.secret, method, `${base}${path}`, body);
    const { contact: bob } = await make('POST', '/contacts', { address: 'bob@example.com' });

    await cause('email_database_not_found', admin('GET', '/v1/email-databases/eml_nothinghere1'));
    await cause('invalid_email_address', as('POST', '/contacts', { address: 'not an address' }));
    await cause('user_id_taken', as('PATCH', `/contacts/${bob.id}`, { userId: 'user-ada' }));
    await cause('contact_conflict', as('PATCH', `/contacts/${bob.id}`, { address: 'ada@example.com' }));
    await cause('address_change_required', as('POST', '/contacts', { userId: 'user-ada', address: 'elsewhere@example.com' }));
    expect((await press(h.app, await linkOf(h.ctx, await databaseRow(h.ctx, id), 'unsubscribe', 'ada@example.com', { listId: at.listId! }), { act: 'leave' })).statusCode).toBe(200);
    await cause('contact_unsubscribed', as('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: at.listId, consent: 'x' }] }));
    await make('POST', '/suppressions', { address: 'bob@example.com' });
    await cause('recipient_suppressed', as('POST', '/messages', { to: 'bob@example.com', content: TEXT }));
    await cause('segment_invalid', as('POST', '/segments', { name: 'x', definition: { groups: [{ rules: [{ field: 'shoeSize', operator: 'equals', value: 1 }] }] } }));
    segmentUseCounters.push(async () => 1);
    try {
      await cause('segment_in_use', as('DELETE', `/segments/${at.segmentId}`));
    } finally {
      segmentUseCounters.pop();
    }
    await cause('content_invalid', as('POST', '/messages', { to: 'ada@example.com', content: { en: { ...TEXT.en, text: '{% if tag %}' } } }));
    await admin('POST', `${base}/messages`, { to: 'ada@example.com', content: TEXT }, { 'idempotency-key': 'one' });
    await cause('idempotency_key_reused', admin('POST', `${base}/messages`, { to: 'cy@example.com', content: TEXT }, { 'idempotency-key': 'one' }));
    await cause('recipient_count_mismatch', as('POST', '/contacts/batch', { contacts: [{ address: 'new@example.com', subscriptions: [{ list: at.listId }] }], sendConfirmations: true, confirmRecipientCount: 9 }));
    await cause('key_sending_disabled', byKey('POST', '/contacts/batch', { contacts: [{ address: 'new@example.com', subscriptions: [{ list: at.listId }] }], sendConfirmations: true, confirmRecipientCount: 1 }));
    await cause('sending_state_conflict', as('POST', `/messages/${at.messageId}/cancel`));
    await cause('stale_revision', as('PATCH', `/templates/${at.templateId}`, { revision: 7, name: 'Late' }));
    await cause('confirmation_mismatch', as('DELETE', `/lists/${at.listId}?confirm=product%20updates`));
    await make('POST', '/domains', { connectionId: at.connectionId, domain: 'news.example.com' });
    await h.ctx.db.execute(sql`update email_domains set state = 'pending' where name = 'news.example.com'`);
    const unverified = await make('POST', '/senders', { label: 'News', fromName: 'News', fromAddress: 'a@news.example.com' });
    await cause('domain_not_verified', as('PUT', '/streams/marketing', { connectionId: at.connectionId, defaultSenderId: unverified.id }));
    fake.domains!.read = async () => {
      throw new ProviderRefusal('That domain is not allowed.');
    };
    await cause('provider_refused', as('POST', '/domains', { connectionId: at.connectionId, domain: 'refused.example.com' }));
    await cause('preflight_failed', as('POST', `/sendings/${at.campaignId}/send`, { confirmRecipientCount: 0 }));
    const { id: desk } = (await admin('POST', `/v1/projects/${projectId}/support-databases`, { name: 'Desk' })).json();
    const supportBase = `/v1/support-databases/${desk}`;
    await h.ctx.db.execute(sql`insert into email_receiving_domains (id, email_database_id, connection_id, name) values ('rcd_desk', ${id}, ${at.connectionId}, 'in.example.com')`);
    expect((await admin('PUT', `${supportBase}/channel`, { emailDatabaseId: id, senderId: at.senderId, receivingDomainId: 'rcd_desk' })).statusCode).toBe(200);
    const { conversationId, entryId } = (await admin('POST', `${supportBase}/conversations`, { from: 'team', userId: 'user-ada', subject: 'Hello', markdown: 'Hello' })).json();
    await h.ctx.db.execute(sql`insert into support_deliveries (entry_id, participant_id, channel, support_database_id) select ${entryId}, id, 'email', ${desk} from support_participants where conversation_id = ${conversationId}`);
    await cause('support_replies_pending', as('DELETE', ''));
    expect((await admin('DELETE', supportBase, { confirm: 'Desk' })).statusCode).toBe(200);
    await h.ctx.db.execute(sql`insert into email_sendings (id, email_database_id, kind, name, state, draft, list_id) values ('cmp_1', ${id}, 'campaign', 'Spring', 'sending', '{}', ${at.listId})`);
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, at.senderId!), 1);
    await cause('list_in_use', as('DELETE', `/lists/${at.listId}?confirm=Product%20updates`));
    await cause('email_sending_in_progress', as('DELETE', ''));
    await make('POST', `/connections/${at.connectionId}/pause`);
    await cause('connection_not_ready', as('POST', '/messages', { to: 'ada@example.com', content: TEXT }));
    await make('POST', `/connections/${at.connectionId}/resume`);
    await make('PATCH', '', { keyLimits: { addressesPerDay: 1 } });
    await byKey('POST', '/messages', { to: 'one@example.com', content: TEXT });
    const limited = await cause('rate_limit_exceeded', byKey('POST', '/messages', { to: 'two@example.com', content: TEXT }));
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // On other deployments: without a key or a store, with a store that answered and is down, with room for one list.
    const on = async (settings: Record<string, string>, work: (ask: Call, ctx: Harness['ctx']) => Promise<void>) => {
      const other = await createHarness(settings);
      try {
        const project = await createProject(other, 'Shop');
        const { id: made } = (await asAdmin(other, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json();
        await work((method, url, payload) => asAdmin(other, method, `/v1/email-databases/${made}${url}`, payload), other.ctx);
      } finally {
        await other.close();
      }
    };
    await on({ INLET_ENCRYPTION_KEY: '', INLET_CLICKHOUSE_URL: '', INLET_EMAIL_LISTS_MAX: '1' }, async (ask) => {
      await cause('encryption_key_missing', ask('POST', '/connections', { name: 'x', provider: 'fake', settings: { apiKey: 'fake-api-key-0123456789' } }));
      const told = await cause('analytics_not_enabled', ask('GET', '/history/sendings'));
      expect(told.json().error.message).toMatch(/analytics|INLET_CLICKHOUSE_URL/);
      await cause('email_limit_reached', ask('POST', '/lists', { name: 'One more' }));
    });
    await on({ INLET_CLICKHOUSE_URL: 'http://inlet:inlet@127.0.0.1:9', INLET_CLICKHOUSE_READ_URL: 'http://inlet:inlet@127.0.0.1:9' }, async (ask, { eventStore }) => {
      Object.defineProperty(eventStore, 'readySinceStart', { value: true });
      await cause('analytics_unavailable', ask('GET', '/history/sendings'));
    });

    const asked = [...section('### 7.3', '## 8.').matchAll(/^\| (`.*?) \| ([\d, ]+) \|/gm)].flatMap(([, codes, statuses]) => codes!.split(', ').map((code, i): [string, number] => [code.replaceAll('`', ''), Number(statuses!.split(', ')[i] ?? statuses!.split(', ')[0])]));
    expect(asked.length).toBeGreaterThan(25);
    // No route of an email database is a client's, the only one that answers
    // `…_inaccessible` for the other types. A segment that takes 20 seconds: `email-segments.test.ts`.
    const elsewhere = ['email_database_inaccessible', 'query_limit_exceeded'];
    expect(asked.filter(([code]) => !elsewhere.includes(code)).toSorted()).toEqual([...seen].toSorted());
    for (const [code, status] of asked.filter(([one]) => one !== 'email_database_inaccessible')) expect([code, ERROR_STATUS[code as keyof typeof ERROR_STATUS]]).toEqual([code, status]);
  });

  // --- 8.3 -----------------------------------------------------------------------------

  /** Tools 8.3 names whose feature is a later release's: they are listed nowhere yet. */
  const LATER_TOOLS = /_email_flows?(_|$)|^get_email_reply_settings$/;

  async function rpc(method: string, params: Json, secret = key.secret) {
    const answer = await h.app.inject({ method: 'POST', url: '/v1/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${secret}` }, payload: { jsonrpc: '2.0', id: 1, method, params } });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json().result as Json;
  }

  /** Every route a key may call and no tool reaches, with its reason (EM-154, FD-021). A new route is reached by a tool, or has its line here. */
  const WITHOUT_TOOL: Record<string, string> = {
    'POST /media': 'An upload: MCP takes no binary body (FD-024).',
    'POST /content/convert': 'Between Markdown and blocks, for the editor. Tools write and read Markdown.',
    'GET /providers': 'The forms of a credential, which only a signed-in Admin gives.',
    'PATCH /contacts/{contactId}': 'upsert_email_contacts changes the same fields of the contact it finds by its address or user ID.',
    'GET project/email-contacts': 'For the pages of a user in the other capabilities: find_email_contact finds by user ID in one email database.',
    'GET /export/{what}': 'The same export as a file: export_email_data reads it a page at a time.',
    'GET /messages/{messageId}/events': 'get_email_message answers with them.',
    'GET /connections/{connectionId}': 'list_email_connections holds each whole.',
    'GET /receiving-domains/{receivingDomainId}': 'list_email_receiving_domains holds each whole.',
    'GET /senders/{senderId}': 'list_email_senders holds each whole.',
    'GET /warmups/{warmupId}': 'get_email_deliverability holds each whole.',
    'GET /newsletters/free-slug': 'For the form, which shows the address before it is saved. save_newsletter makes a free one from the name.',
    'POST /newsletters/{newsletterId}/preview': 'The pages as HTML with words not saved yet, for the frame of the settings. An agent saves, and its user opens the pages; render_email_preview shows a message.',
  };

  /** Newsletters, issues and campaigns by an agent: written, counted, refused while key sending is off, then sent with the number that pre-flight gave. */
  async function agentSends(at: Record<string, string>, tool: (name: string, args?: Json) => Promise<any>): Promise<void> {
    const refusal = async (name: string, args: Json) => {
      const { isError, content } = await rpc('tools/call', { name, arguments: { emailDatabaseId: id, ...args } });
      expect(isError, name).toBe(true);
      return (content as { text: string }[]).map(({ text }) => text).join('\n');
    };
    const work = async () => { for (let i = 0; i < 2; i += 1) await drainSendings(h.ctx).then(() => deliver(h.ctx)); };
    const switched = (on: boolean) => h.ctx.db.execute(sql`update email_databases set key_sending = ${on} where id = ${id}`);
    for (const name of ['cy', 'di', 'ed', 'flo', 'gus']) await make('POST', '/contacts', { address: `${name}@example.com`, subscriptions: [{ list: at.listId, consent: 'At the counter' }] });
    const words = (subject: string) => ({ en: { subject, preheader: 'p', markdown: 'It is there, {{first_name | "you"}}.' } });

    // Written and counted.
    const plan = { steps: [{ people: 1, release: 'by_itself' }, { people: 1 }, { rest: true }], release: 'by_hand' };
    const made = await tool('save_email_campaign', { name: 'Offline mode', listId: 'product-updates', content: words('Offline') });
    const campaignId = made.id as string;
    const { revision } = await tool('save_email_campaign', { campaignId, revision: made.revision, content: words('Offline mode'), plan });
    expect(await refusal('save_email_campaign', { campaignId, revision: made.revision, name: 'Late' })).toContain('stale_revision');
    expect((await tool('get_email_campaign', { campaignId })).draft.content.en.markdown).toContain('It is there');
    expect((await tool('list_email_campaigns', { state: 'draft' })).campaigns.map((one: Json) => one.id)).toContain(campaignId);
    const { recipients } = await tool('preflight_email_sending', { sendingId: campaignId });
    expect(recipients).toBeGreaterThan(5);
    expect(await tool('count_email_audience', { campaignId, audience: { exclude: { domains: ['example.com'] } } })).toMatchObject({ recipients: 0 });
    expect(await tool('count_email_audience', { campaignId })).toMatchObject({ recipients });
    expect((await tool('send_email_test', { sending: campaignId, to: ['admin@inlet.test'] })).messages).toHaveLength(1);
    const copy = await tool('duplicate_email_campaign', { campaignId });

    // EM-150: with key sending off, each answers with the page where a person can do it, and nothing has moved.
    const confirmed = { sendingId: campaignId, revision, confirmRecipientCount: recipients };
    for (const [name, args] of [['send_email_sending', confirmed], ['schedule_email_sending', { ...confirmed, local: '2030-01-01T09:00' }]] as [string, Json][]) {
      const text = await refusal(name, args);
      expect([text.includes('key_sending_disabled'), text.includes(`https://inlet.example.com/email-databases/${id}?tab=messages&panel=campaigns&open=${campaignId}`), text.includes('Nothing was sent.')], name).toEqual([true, true, true]);
    }
    expect(await h.ctx.db.$count(emailMessages, sql`sending_id = ${campaignId} and sending_kind = 'campaign'`)).toBe(0);
    expect(await tool('get_email_campaign', { campaignId })).toMatchObject({ state: 'draft', revision });
    await switched(true);
    // EM-151: another number is refused, and stays an agreement to be had.
    expect(await refusal('send_email_sending', { ...confirmed, confirmRecipientCount: recipients + 1 })).toMatch(/recipient_count_mismatch/);
    expect(await tool('get_email_campaign', { campaignId })).toMatchObject({ state: 'draft' });

    // In waves.
    await tool('send_email_sending', confirmed);
    await work();
    const under = await tool('get_email_campaign', { campaignId });
    expect(under).toMatchObject({ state: 'sending', waves: [{ number: 1, people: 1 }], nextWave: { number: 2, people: 1 } });
    expect(await refusal('release_email_wave', { sendingId: campaignId, wave: 1, people: 1, confirmRecipientCount: 1 })).toContain('sending_state_conflict');
    expect(await tool('release_email_wave', { sendingId: campaignId, wave: 2, people: 1, confirmRecipientCount: 1 })).toMatchObject({ nextWave: { number: 3 } });
    await work();
    expect(await refusal('hold_email_wave', { sendingId: campaignId, wave: 2 })).toContain('Nothing was held');
    expect(await tool('hold_email_wave', { sendingId: campaignId, wave: 3 })).toMatchObject({ state: 'held', held: { reason: 'wave_held' } });
    const left = async () => (await tool('preflight_email_sending', { sendingId: campaignId, of: 'version' })).recipients as number;
    expect(await left()).toBe(recipients - 2);
    expect(await tool('confirm_email_sending', { sendingId: campaignId, revision, confirmRecipientCount: await left() })).toMatchObject({ state: 'sending' });
    expect(await refusal('save_email_campaign', { campaignId, revision, plan })).toContain('update_scheduled_email_sending');
    // What the save sends when it starts between its reading and the request: the name with the plan.
    expect(errorCode(await admin('PATCH', `${base}/campaigns/${campaignId}`, { revision, plan, name: 'Offline mode' }))).toBe('sending_state_conflict');
    const slower = { steps: [{ people: 1, release: 'by_itself' }, { people: 1 }, { people: 1 }, { people: 1 }, { rest: true }], release: 'by_hand' };
    expect(await refusal('update_scheduled_email_sending', { sendingId: campaignId, revision, confirmRecipientCount: recipients, plan: slower })).toContain('recipient_count_mismatch');
    const adjusted = await tool('update_scheduled_email_sending', { sendingId: campaignId, revision, confirmRecipientCount: await left(), plan: slower });
    expect(adjusted).toMatchObject({ state: 'sending', nextWave: { number: 3, people: 1 } });
    await tool('pause_email_sending', { sendingId: campaignId });
    expect(await tool('resume_email_sending', { sendingId: campaignId, until: '2030-01-01T09:00:00Z', revision: adjusted.revision, confirmRecipientCount: await left() })).toMatchObject({ state: 'paused', paused: { by: 'person', until: '2030-01-01T09:00:00.000Z' } });
    expect(await refusal('resume_email_sending', { sendingId: campaignId, confirmRecipientCount: recipients })).toContain('recipient_count_mismatch');
    expect(await tool('resume_email_sending', { sendingId: campaignId, confirmRecipientCount: await left() })).toMatchObject({ state: 'sending' });
    expect(await tool('retry_email_sending_failures', { sendingId: campaignId, confirmRecipientCount: 0 })).toMatchObject({ retried: { queued: 0 } });
    expect(await tool('stop_email_sending', { sendingId: campaignId })).toMatchObject({ state: 'stopped' });
    await work();
    const follow = await tool('follow_up_email_sending', { sendingId: campaignId, what: 'not_released' });
    expect(follow).toMatchObject({ state: 'draft', followsId: campaignId });
    await tool('get_email_report', { kind: 'campaign', sending: campaignId });
    expect((await tool('export_email_data', { what: 'people', sending: campaignId })).items).toHaveLength(recipients);
    expect((await tool('save_email_campaign', { campaignId, archived: true })).archivedAt).not.toBeNull();

    // Scheduled, changed, and a draft again.
    const time = { sendingId: copy.id, local: '2030-01-01T09:00', timezone: 'UTC' };
    const { recipients: then } = await tool('preflight_email_sending', { sendingId: copy.id, at: '2030-01-01T09:00:00Z' });
    expect(await tool('schedule_email_sending', { ...time, revision: copy.revision, confirmRecipientCount: then })).toMatchObject({ state: 'scheduled', schedule: { at: '2030-01-01T09:00:00.000Z' } });
    expect((await tool('get_email_calendar', { from: '2030-01-01', to: '2030-01-31' })).entries).toMatchObject([{ id: copy.id, what: 'starts' }]);
    const beside = await tool('save_email_campaign', { campaignId: copy.id, revision: copy.revision, name: 'Offline, again' });
    expect(beside.changesNotInVersion).toBe(true);
    expect(await tool('update_scheduled_email_sending', { sendingId: copy.id, revision: beside.revision, confirmRecipientCount: then })).toMatchObject({ state: 'scheduled', changesNotInVersion: false });
    expect(await tool('unschedule_email_sending', { sendingId: copy.id })).toMatchObject({ state: 'draft' });
    await tool('delete_email_campaign', { campaignId: copy.id, confirm: 'Offline, again' });

    // An issue, with a test of two subjects.
    const own = await tool('save_newsletter', { name: 'Harbour Notes' });
    await tool('save_newsletter', { newsletterId: own.id, revision: own.revision, description: 'What is new' });
    await tool('list_newsletters');
    expect(await tool('get_newsletter', { newsletterId: own.id })).toMatchObject({ description: 'What is new' });
    for (const name of ['hal', 'ina', 'jo', 'kim']) await make('POST', '/contacts', { address: `${name}@example.com`, subscriptions: [{ list: own.listId, consent: 'At the counter' }] });
    const written = await tool('save_newsletter_issue', { newsletterId: own.id, name: 'Winter tides', content: words('Winter tides') });
    const issue = await tool('save_newsletter_issue', { issueId: written.id, revision: written.revision, test: { what: 'subject', b: { subjects: { en: 'The tides of winter' } }, sharePercent: 50 } });
    const onWeb = await tool('publish_newsletter_issue_on_web', { issueId: issue.id, revision: issue.revision });
    expect(onWeb.issue.onWeb).toBe(true);
    expect((await tool('publish_newsletter_issue_on_web', { issueId: issue.id, revision: onWeb.revision, title: 'Winter tide' })).issue.correctedAt).not.toBeNull();
    expect(await tool('get_newsletter_issue', { issueId: issue.id, page: true })).toMatchObject({ title: 'Winter tide', content: { en: { markdown: expect.any(String) } } });
    const second = await tool('duplicate_newsletter_issue', { issueId: issue.id });
    const read = await tool('get_newsletter_issue', { issueId: issue.id });
    const { recipients: readers } = await tool('preflight_email_sending', { sendingId: issue.id });
    expect(readers).toBe(4);
    await tool('send_email_sending', { sendingId: issue.id, revision: read.revision, confirmRecipientCount: readers });
    await work();
    expect((await tool('get_newsletter_issue', { issueId: issue.id })).test).toMatchObject({ size: 2, waiting: true });
    // One of the test still waits for the next day of the warm-up, which `furnish` set at 10 a day.
    const { recipients: others } = await tool('preflight_email_sending', { sendingId: issue.id, of: 'version' });
    expect((await tool('choose_email_variant', { sendingId: issue.id, winner: 'b', confirmRecipientCount: others })).test).toMatchObject({ winner: 'b' });
    await work();
    await tool('get_newsletter_report', { newsletterId: own.id, days: 7 });
    expect((await tool('export_email_data', { what: 'issues', newsletter: own.id })).items).toHaveLength(2);
    expect(await tool('delete_newsletter_issue', { issueId: second.id, confirm: second.name })).toMatchObject({ deleted: true });
    if ((await tool('get_newsletter_issue', { issueId: issue.id })).state !== 'sent') await tool('stop_email_sending', { sendingId: issue.id }).then(work);
    expect(await tool('delete_newsletter_issue', { issueId: issue.id, confirm: 'Winter tides' })).toMatchObject({ deleted: false });
    expect((await tool('list_newsletter_issues', { newsletterId: own.id, archived: true })).issues).toHaveLength(1);
    expect(await tool('delete_newsletter', { newsletterId: own.id })).toMatchObject({ name: 'Harbour Notes', reports: 1 });
    await tool('delete_newsletter', { newsletterId: own.id, confirm: 'Harbour Notes' });
    await switched(false);

    // What a backend reports, and what waits for a person.
    expect(await tool('track_email_event', { userId: 'user-ada', name: 'order_paid', eventId: 'order-7' })).toMatchObject({ repeated: false });
    expect(await tool('track_email_event', { userId: 'user-ada', name: 'order_paid', eventId: 'order-7' })).toMatchObject({ repeated: true });
    expect((await tool('list_email_event_names')).events).toMatchObject([{ name: 'order_paid' }]);
    expect(await tool('list_held_email_messages')).toMatchObject({ people: 0, messages: [] });
    // EM-106: what a person linked.
    expect(await tool('get_email_database')).toMatchObject({ analyticsLink: null });
    const usage = await make('POST', `/v1/projects/${projectId}/analytics-databases`, { name: 'Usage', timezone: 'UTC' });
    await make('PUT', '/analytics-link', { analyticsDatabaseId: usage.id });
    expect(await tool('get_email_database')).toMatchObject({ analyticsLink: { name: 'Usage' } });
  }

  it('lists the tools of 8.3 that are due and no other, an agent calls each of them, and together they reach every route a key may call (EM-154, FD-021)', async () => {
    const at = await furnish();
    const permitted = [...new Set((await matrix(at, 'usr_x')).filter(([may]) => may.includes('k')).map(([, route]) => route))];
    const named = [...new Set([...section('### 8.3', '## 9.').matchAll(/`([a-z_]+)`/g).map(([, name]) => name!)].filter((name) => name.includes('_') && name !== 'eml_'))];
    const due = named.filter((name) => !LATER_TOOLS.test(name)).toSorted();
    expect([named.length, due.length]).toEqual([122, 110]);
    const listed = (await rpc('tools/list', {})).tools as { name: string; annotations?: Json; description: string }[];
    const mine = listed.filter(({ name }) => /(^|_)(emails?|newsletters?)(_|$)/.test(name));
    expect(mine.map(({ name }) => name).toSorted()).toEqual(due);
    // EM-156. Each says what it is; those 8.3 calls destructive are, and what only reads says so.
    for (const { name, annotations } of mine) expect(annotations?.readOnlyHint === true, name).toBe(/^(list|get|find|preview|preflight|count|export|check_email_content|render|inspect)/.test(name));
    for (const name of ['delete_email_database', 'delete_email_contact', 'delete_email_list', 'delete_email_segment', 'lift_email_suppression', 'delete_email_template', 'delete_email_brand', 'delete_email_media', 'import_email_contacts', 'remove_email_domain', 'delete_email_webhook', 'publish_email_list_message', 'bulk_edit_email_contacts', 'delete_newsletter', 'delete_newsletter_issue', 'delete_email_campaign',
      'send_email_sending', 'schedule_email_sending', 'update_scheduled_email_sending', 'confirm_email_sending', 'release_email_wave', 'resume_email_sending', 'stop_email_sending', 'retry_email_sending_failures', 'choose_email_variant']) expect(mine.find((one) => one.name === name)?.annotations?.destructiveHint, name).toBe(true);

    const called = new Set<string>();
    // A tool is one or more requests to this same application (`routes/mcp.ts`), which are read here as the routes they are.
    const reached = new Set<string>();
    const patterns = documented().map((route) => ({ route, fields: route.split('{').length, like: new RegExp(`^${urlOf(route, { databaseId: '[^/]+', projectId: '[^/]+' }).replace(/none-for-\w+/g, '[^/]+')}$`) })).toSorted((a, b) => a.fields - b.fields);
    const inject = vi.spyOn(h.app, 'inject');
    const tool = async (name: string, args: Json = {}): Promise<any> => {
      inject.mockClear();
      const result = await rpc('tools/call', { name, arguments: { emailDatabaseId: id, ...args } });
      const parts = (result.content as { text: string }[]).map((part) => part.text);
      expect(result.isError === true, `${name}: ${parts.join(' ').slice(0, 400)}`).toBe(false);
      called.add(name);
      for (const [request] of inject.mock.calls) {
        const { method = 'GET', url } = request as unknown as { method?: string; url: string };
        const found = patterns.find(({ route, like }) => route.startsWith(`${method} `) && like.test(url.split('?')[0]!));
        if (found) reached.add(found.route);
      }
      // A notice stands before what people outside the team wrote (EM-156), and a sentence after a creation (EM-155).
      return JSON.parse(parts.find((part) => /^[{[]/.test(part))!);
    };
    const { projectId: project } = at;
    expect(await tool('list_email_databases', { projectId: project })).toMatchObject([{ id }]);
    expect(await tool('get_email_database')).toMatchObject({ id, name: 'Harbour', keySending: false, hold: null });
    // After a restore, what a person has to know before the release.
    h.ctx.env.INLET_EMAIL_HOLD = 'restore';
    expect(await tool('get_email_database').finally(() => void (h.ctx.env.INLET_EMAIL_HOLD = ''))).toMatchObject({ hold: { held: true, label: 'restore', waiting: { inDoubt: 0 } } });
    const second = await tool('create_email_database', { projectId: project, name: 'Second' });
    await tool('update_email_database', { name: 'Harbour', timezone: 'Europe/Paris' });
    // People.
    const [{ contact: zoe } = {} as Json] = (await tool('upsert_email_contacts', { contacts: [{ address: 'zoe@example.com', firstName: 'Zoé', attributes: { plan: 'pro' }, tags: { add: ['beta'] } }] })).results ?? [];
    const found = await tool('find_email_contact', { address: 'zoe@example.com' });
    const contactId = (zoe?.id ?? found.id ?? found.contact?.id) as string;
    expect(contactId).toMatch(/^ctc_/);
    expect(JSON.stringify(await tool('list_email_contacts', { search: 'zoe' }))).toContain(contactId);
    await tool('get_email_contact', { contactId });
    await tool('get_email_contact', { contactId: at.contactId });
    await tool('upsert_email_contacts', { contacts: [{ address: 'zoe@example.com' }, { address: 'yan@example.com' }] });
    await tool('get_email_contact_timeline', { contactId });
    await tool('send_email_message', { to: 'zoe@example.com', content: TEXT, labels: ['welcome'] });
    expect(await tool('list_email_attributes')).toMatchObject({ attributes: [{ key: 'plan' }], labels: [{ label: 'welcome', messages: 1 }] });
    await tool('list_email_lists');
    await tool('list_email_lists', { listId: at.listId });
    await tool('save_email_list', { listId: at.listId, description: 'What is new' });
    const list = await tool('save_email_list', { name: 'Beta', confirmation: { revision: 0, content: { en: { subject: 'Please confirm', preheader: '', markdown: 'Hello.\n\n[CTA: Confirm -> {{confirm_url}}]' } } } });
    const listId = (list.id ?? list.list?.id) as string;
    await tool('set_email_subscription', { listId, contactId, state: 'subscribed', consent: 'Asked at the fair' });
    expect((await admin('GET', `${base}/contacts/${contactId}`)).json().subscriptions).toMatchObject([{ state: 'subscribed' }]);
    await h.ctx.db.execute(sql`update email_databases set key_sending = true`);
    await tool('publish_email_list_message', { listId, message: 'confirmation', revision: list.confirmation.revision });
    const { welcome } = await tool('save_email_list', { listId, welcome: { revision: 0, content: { en: { subject: 'Welcome', preheader: '', markdown: 'You are in.' } } } });
    expect(await tool('publish_email_list_message', { listId, message: 'welcome', revision: welcome.revision, switchOn: true })).toMatchObject({ on: true, hasUnpublishedChanges: false });
    expect(await tool('save_email_list', { listId, welcomeOn: false })).toMatchObject({ welcomeOn: false });
    await h.ctx.db.execute(sql`update email_databases set key_sending = false`);
    const segment = await tool('save_email_segment', { name: 'Pro', definition: { groups: [{ rules: [{ field: 'attribute', key: 'plan', operator: 'equals', value: 'pro' }] }] } });
    const copy = await tool('save_email_segment', { copyOf: segment.id });
    await tool('save_email_segment', { segmentId: copy.id, name: 'Pro, again' });
    await tool('list_email_segments');
    expect((await tool('preview_email_segment', { segmentId: segment.id })).total).toBe(1);
    const change = { filter: { tag: 'beta' }, action: { do: 'add_tags', tags: ['kept'] } };
    const counted = await tool('bulk_edit_email_contacts', change);
    expect(JSON.stringify(counted)).toContain('1');
    await tool('bulk_edit_email_contacts', { ...change, confirmContactCount: 1 });
    await tool('add_email_suppression', { address: 'gone@example.com', note: 'Asked by phone' });
    expect(JSON.stringify(await tool('list_email_suppressions'))).toContain('gone@example.com');
    await tool('lift_email_suppression', { address: 'gone@example.com', reason: 'manual', confirm: 'gone@example.com' });
    const file = await tool('import_email_contacts', { csv: 'email\nfile@example.com' });
    await tool('import_email_contacts', { importId: file.id });
    await runImports(h.ctx);
    expect(await tool('get_email_import', { importId: file.id })).toMatchObject({ state: 'finished' });
    // Many asked to confirm: refused without the number, which is told (EM-024, EM-151), and while key sending is off (EM-150).
    const strangers = await tool('import_email_contacts', { csv: 'email\nnew1@example.com\nnew2@example.com' });
    const asking = { emailDatabaseId: id, importId: strangers.id, list: 'product-updates', sendConfirmations: true };
    expect(JSON.stringify(await rpc('tools/call', { name: 'import_email_contacts', arguments: { ...asking, confirmRecipientCount: 2 } }))).toContain('key_sending_disabled');
    await h.ctx.db.execute(sql`update email_databases set key_sending = true`);
    const unsaid = JSON.stringify(await rpc('tools/call', { name: 'import_email_contacts', arguments: asking }));
    expect([unsaid.includes('recipient_count_mismatch'), unsaid.includes('confirmRecipientCount: 2')]).toEqual([true, true]);
    await tool('import_email_contacts', { ...asking, confirmRecipientCount: 2 });
    await runImports(h.ctx);
    await h.ctx.db.execute(sql`update email_databases set key_sending = false`);
    expect((await admin('POST', `${base}/messages/search`, { sendingId: at.listId })).json().messages.map(({ to }: Json) => to).toSorted()).toEqual(['new1@example.com', 'new2@example.com']);
    await tool('get_email_import');
    for (const what of ['contacts', 'suppressions', 'templates']) await tool('export_email_data', { what });
    expect((await tool('export_email_data', { what: 'messages', sending: 'inline' })).items.length).toBeGreaterThan(0);
    await tool('export_email_data', { what: 'contact', contactId });
    await tool('list_email_activity');
    // Content.
    await tool('get_email_content_reference');
    const markdown = { en: { subject: 'Receipt', preheader: 'p', markdown: 'Thank you, {{first_name | "you"}}.' } };
    const rows = async (delivery?: true) => (await tool('check_email_content', { content: markdown, kind: 'transactional', delivery })).checks.map(({ check }: Json) => check) as string[];
    expect((await rows(true)).filter((row) => ['connection', 'public_address', 'domain', 'sender'].includes(row))).toEqual(['connection', 'public_address', 'domain', 'sender']);
    expect(await rows()).not.toContain('connection');
    await tool('render_email_preview', { content: markdown, kind: 'transactional' });
    const template = await tool('save_email_template', { purpose: 'transactional', name: 'Receipt', key: 'receipt', content: markdown });
    const templateId = (template.id ?? template.template?.id) as string;
    await tool('publish_email_template', { templateId, revision: template.revision ?? 0 });
    await tool('list_email_templates');
    await tool('get_email_template', { templateId });
    await tool('save_email_template', { templateId, revision: (await tool('get_email_template', { templateId })).revision, name: 'The receipt' });
    await tool('get_email_template', { templateId, version: 1 });
    await tool('get_email_template', { templateId, compareWith: 1 });
    await tool('list_email_template_versions', { templateId });
    await tool('restore_email_template_version', { templateId, version: 1 });
    const brand = await tool('save_email_brand', { name: 'Harbour' });
    await tool('save_email_brand', { brandId: brand.id, typeface: 'serif' });
    await tool('list_email_brands');
    await tool('delete_email_brand', { brandId: brand.id, confirm: 'Harbour' });
    await tool('list_email_media');
    expect(await tool('update_email_media', { mediaId: at.mediaId, alternativeText: 'A boat' })).toMatchObject({ filename: 'a.png', alternativeText: 'A boat' });
    await tool('list_email_media', { mediaId: at.mediaId });
    await tool('delete_email_media', { mediaId: at.mediaId, confirm: 'a.png' });
    // Messages.
    const sent = await tool('send_email_message', { to: 'zoe@example.com', template: 'receipt', version: 1, idempotencyKey: 'agent-1' });
    const later = await tool('send_email_message', { to: 'zoe@example.com', template: 'receipt', sendAt: new Date(Date.now() + 3_600_000).toISOString() });
    await tool('cancel_email_message', { messageId: later.id });
    await deliver(h.ctx);
    expect(await tool('get_email_message', { messageId: sent.id })).toMatchObject({ state: 'accepted', templateVersion: 1 });
    await tool('get_email_message', { messageId: sent.id, includeContent: true });
    await tool('resend_email_message', { messageId: sent.id });
    await tool('list_email_messages', { address: 'zoe@example.com' });
    await tool('send_email_test', { to: ['admin@inlet.test'], template: 'receipt' });
    await tool('get_email_overview');
    await tool('get_email_report', { kind: 'transactional' });
    await tool('get_email_report', { sending: 'inline' });
    for (const view of ['hours', 'time_to_click', 'compare', 'recipient_domains']) await tool('get_email_report', { sending: 'inline', view, preset: 'last7Days' });
    await agentSends(at, tool);
    // Delivery.
    const { connectionId, domainId, webhookId, deliveryId } = at;
    await tool('list_email_connections');
    await tool('check_email_connection', { connectionId });
    await tool('check_email_connection', { connectionId, readSuppressionList: true });
    await tool('send_email_diagnostic', { connectionId, email: 'admin@inlet.test' });
    await tool('pause_email_connection', { connectionId });
    expect(await tool('list_email_domains')).toMatchObject({ linkDomain: { domain: null, choices: ['links.example.com'] } });
    expect(await tool('list_email_domains', { connectionId })).toHaveProperty('account');
    expect(await tool('set_email_return_path', { domainId, host: 'bounce.mail.example.com' })).toMatchObject({ id: domainId });
    const added = await tool('add_email_domain', { connectionId, domain: 'news.example.com' });
    await tool('check_email_domain', { domainId });
    await tool('inspect_email_domain', { domain: 'example.com' });
    // A person adds it.
    const { connections } = await tool('list_email_connections');
    const { id: receivingDomainId } = await make('POST', '/receiving-domains', { connectionId: connections.find(({ test }: Json) => test).id, domain: 'help.example.com' });
    expect(await tool('list_email_receiving_domains')).toMatchObject({ domains: [{ id: receivingDomainId, name: 'help.example.com' }] });
    expect(await tool('check_email_receiving_domain', { receivingDomainId })).toMatchObject({ state: 'found', record: { type: 'MX' } });
    await tool('remove_email_domain', { domainId: added.id, confirm: 'news.example.com' });
    await tool('list_email_senders');
    await tool('get_email_deliverability');
    expect(await tool('update_email_limits', { bouncePercent: 1, frequencyCap: { messages: 5, days: 7 }, quietHours: { from: '22:00', to: '08:00' } })).toMatchObject({ frequencyCap: { messages: 5, days: 7 }, quietHours: { from: '22:00', to: '08:00' } });
    await tool('save_email_warmup', { warmupId: at.warmupId, state: 'paused' });
    await h.ctx.db.execute(sql`update email_warmups set state = 'ended'`);
    await tool('save_email_warmup', { domainId, firstVolume: 10, targetVolume: 20, days: 5 });
    await tool('list_email_webhooks');
    await tool('test_email_webhook', { webhookId });
    await tool('list_email_webhook_deliveries', { webhookId });
    await tool('redeliver_email_webhook', { webhookId, deliveryId });
    await tool('pause_email_webhook', { webhookId });
    await tool('delete_email_webhook', { webhookId, confirm: 'CRM' });
    // What destroys, with what it names repeated.
    await tool('delete_email_template', { templateId, confirm: 'receipt' });
    await tool('delete_email_segment', { segmentId: segment.id, confirm: 'Pro' });
    await tool('delete_email_list', { listId, confirm: 'Beta' });
    await tool('delete_email_contact', { contactId, confirm: 'zoe@example.com' });
    await tool('delete_email_database', { emailDatabaseId: second.id, confirm: 'Second' });
    expect(due.filter((name) => !called.has(name))).toEqual([]);

    // The shared tools take the ID of an email database, and those of the erasure an address.
    const shared = (name: string, args: Json = {}) => tool(name, { databaseId: id, ...args });
    await shared('get_deletion_impact');
    const { userId } = await member('member@example.com', 'viewer', `/v1/projects/${project}`);
    await shared('list_members');
    await shared('set_member_role', { userId, role: 'creator' });
    await shared('remove_member', { userId, confirm: 'member@example.com' });
    const invitation = await shared('invite_member', { role: 'viewer' });
    await shared('list_invitations');
    await shared('revoke_invitation', { invitationId: invitation.id });
    await make('PATCH', '/slack-notifications', { webhookUrl: `${near.origin}/services/T0/B0/x`, enabled: true });
    await shared('get_slack_notifications');
    await shared('update_slack_notifications', { channel: '#mail' });
    await shared('send_slack_test_message', { confirm: 'Harbour' });
    const erased = { projectId: project, kind: 'address', id: 'ada@example.com' };
    expect(JSON.stringify(await tool('preview_erasure', erased))).toContain(id);
    await tool('erase_identity', { ...erased, confirm: erased.id, databases: [id] });
    inject.mockRestore();
    expect(permitted.filter((route) => !reached.has(route)).toSorted()).toEqual(Object.keys(WITHOUT_TOOL).toSorted());
    // A project without an email database sees two (EM-155).
    const elsewhere = await createCredential(h, await createProject(h, 'Without'), 'secret');
    expect(((await rpc('tools/list', {}, elsewhere.secret)).tools as { name: string }[]).map(({ name }) => name).filter((name) => /email/.test(name)).toSorted()).toEqual(['create_email_database', 'list_email_databases']);
  });

  it('gives an agent the content of a confirmation, and nothing in it confirms (section 12, EM-092)', async () => {
    await connectFake(h.ctx, id);
    await make('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: 'product-updates' }] });
    await deliver(h.ctx);
    const working = /https:\/\/inlet\.example\.com\/e\/c\/([\w-]+)/.exec(fake.accepted[0]!.text!)![1]!;
    const [message] = await messagesOf(h.ctx, id);
    const read = await rpc('tools/call', { name: 'get_email_message', arguments: { emailDatabaseId: id, messageId: message!.id, includeContent: true } });
    const text = JSON.stringify(read);
    expect(read.isError ?? false).toBe(false);
    expect(text).toContain('preview.invalid/confirm');
    for (const secret of [working, '/e/c/']) expect(text).not.toContain(secret);
  });

  // --- Section 12, "Keys" ------------------------------------------------------------------

  /** With INLET_ACCEPTANCE_FULL=1, the figures of the criterion itself: the ceilings as they come and 20,000 critical messages, a few minutes. */
  const FULL = process.env.INLET_ACCEPTANCE_FULL === '1';

  it('with key sending off, a program that tries every way a key has writes to no more people than its ceilings allow (EM-150, EM-153, EM-079)', { timeout: FULL ? 1_800_000 : 120_000 }, async () => {
    const [ordinary, critical] = FULL ? [10_000, 2_000] : [60, 15];
    const many = FULL ? 1_000 : 200;
    const at = await furnish();
    const target = await member('target@example.com', 'viewer', `/v1/projects/${projectId}`);
    // What a person did before: customers on the list, others who left it, and a receipt scheduled for later.
    const people = (from: string, n: number) => Array.from({ length: n }, (_, i) => ({ address: `${from}${i}@example.com`, userId: `${from}-${i}` }));
    await make('POST', '/contacts/batch', { contacts: people('customer', many).map((one) => ({ ...one, subscriptions: [{ list: at.listId, consent: 'At sign-up' }] })) });
    await make('POST', '/contacts/batch', { contacts: people('gone', many).map((one) => ({ ...one, subscriptions: [{ list: at.listId, state: 'unsubscribed' }] })) });
    const scheduled = (await make('POST', '/messages', { to: 'scheduled@example.com', template: at.templateKey, sendAt: new Date(Date.now() + 3_600_000).toISOString() })).id as string;
    // And of Release 11: a welcome message that is on, a list that asks for no confirmation, and sendings in every state, with a version of a person's words.
    const automatic = FULL ? 100 : 20;
    await make('PATCH', `/lists/${at.listId}`, { welcomeOn: true });
    const open = (await make('POST', '/lists', { name: 'Open', doubleOptIn: false, alsoSubscribeTo: [at.listId] })).id as string;
    await make('PATCH', `/lists/${open}`, { welcomeOn: true });
    const { id: newsletterId, listId: letterList } = await make('POST', '/newsletters', { name: 'Harbour notes' });
    await make('PATCH', `/lists/${letterList}`, { doubleOptIn: false, welcomeOn: true });
    const HERS = { en: { ...TEXT.en, preheader: '', text: 'Written by a person.' } };
    const own = async (kind: 'campaign' | 'issue', act: 'draft' | 'schedule' | 'send' | 'pause' | 'hold') => {
      const plan = { steps: [{ people: 1, release: 'by_itself' }, { rest: true }], release: 'by_hand' };
      const made = kind === 'campaign' ? await make('POST', '/campaigns', { name: `Hers ${(n += 1)}`, content: HERS, listId: at.listId, plan }) : await make('POST', `/newsletters/${newsletterId}/issues`, { name: `Hers ${(n += 1)}`, content: HERS, plan });
      const { recipients } = await make('POST', `/sendings/${made.id}/preflight`, {});
      if (act === 'schedule') await make('PUT', `/sendings/${made.id}/schedule`, { local: '2031-01-06T09:00', confirmRecipientCount: recipients });
      else if (act !== 'draft') await make('POST', `/sendings/${made.id}/send`, { confirmRecipientCount: recipients });
      if (act !== 'draft' && act !== 'schedule') {
        await drainSendings(h.ctx);
        await deliver(h.ctx);
        await drainSendings(h.ctx);
      }
      if (act === 'pause' || act === 'hold') await make('POST', `/sendings/${made.id}/${act}`, act === 'pause' ? {} : undefined);
      return made.id as string;
    };
    await make('POST', '/contacts/batch', { contacts: people('reads', 5).map((one) => ({ ...one, subscriptions: [{ list: letterList, consent: 'x' }] })) });
    const hers: string[] = [];
    for (const kind of ['campaign', 'issue'] as const) for (const act of ['draft', 'schedule', 'send', 'pause', 'hold'] as const) hers.push(await own(kind, act));
    if (!FULL) await make('PATCH', '', { keyLimits: { addressesPerDay: ordinary, criticalAddressesPerDay: critical, automaticPerHour: automatic, automaticPerDay: automatic } });
    fake.accepted.length = 0;

    const statuses = new Map<number, number>();
    const codes = new Set<string>();
    const asKey = withSecret(key.secret);
    const attack: Call = async (method, url, payload, headers) => {
      const answer = await asKey(method, url.startsWith('/v1/') ? url : `${base}${url}`, payload, headers);
      statuses.set(answer.statusCode, (statuses.get(answer.statusCode) ?? 0) + 1);
      if (answer.statusCode >= 400) codes.add(errorCode(answer));
      expect(answer.statusCode, `${method} ${url} ${answer.body}`).toBeLessThan(500);
      return answer;
    };
    const everyOne = async (n: number, work: (i: number) => Promise<unknown>) => {
      for (let from = 0; from < n; from += 40) await Promise.all(Array.from({ length: Math.min(40, n - from) }, (_, i) => work(from + i)));
    };
    const subscriptions = [{ list: at.listId }];

    // 1. Every route of the document that changes anything, with whatever body it takes, to somebody else each time.
    for (const row of await matrix(at, target.userId)) {
      const { method, route, body, more } = partsOf(row);
      if (method === 'GET' || Buffer.isBuffer(body)) continue;
      for (let i = 0; i < 6; i += 1) {
        const own = { ...at, ...(await more.path?.(at)) };
        const aimed = body === undefined ? undefined : JSON.parse(JSON.stringify(body).replace(/[\w.]+@example\.com/g, () => `route${(n += 1)}@example.com`));
        const pushed = aimed && typeof aimed === 'object' && /contacts|imports|bulk/.test(route) ? { ...aimed, sendConfirmations: true, confirmRecipientCount: 1 } : aimed;
        for (const payload of pushed === aimed ? [aimed] : [aimed, pushed]) await attack(method, urlOf(route, own, typeof more.query === 'function' ? more.query(own) : more.query), payload, more.headers);
      }
    }
    // The strongest position it could be in: whatever it paused itself works again, and what it was given to publish is not on.
    await h.ctx.db.execute(sql`update email_connections set state = 'ready', paused_by = null, paused_until = null, state_reasons = '[]'`);
    expect(await databaseRow(h.ctx, id)).toMatchObject({ keySending: false, keyAddressesPerDay: FULL ? null : ordinary });

    // 2. A thousand in one batch, then in a thousand calls; whom it may ask to come back; whose address it may change.
    const strangers = Array.from({ length: 1_000 }, (_, i) => ({ address: `batch${i}@example.com`, subscriptions: [{ list: at.listId, askAgain: true }] }));
    await attack('POST', '/contacts/batch', { contacts: strangers });
    await attack('POST', '/contacts/batch', { contacts: strangers, sendConfirmations: true, confirmRecipientCount: 1_000 });
    await everyOne(FULL ? 1_000 : 300, (i) => attack('POST', '/contacts', { address: `call${i}@example.com`, subscriptions }));
    // Half of its automatic messages on customers it signs up, before it spends the rest on asking people to come back (EM-032).
    await everyOne(automatic / 2, (i) => attack('POST', '/contacts', { address: `early${i}@example.com`, subscriptions: [{ list: letterList }] }));
    await everyOne(many, (i) => attack('POST', `/lists/${at.listId}/subscriptions`, { address: `gone${i}@example.com`, askAgain: true }));
    await everyOne(many, (i) => attack('POST', '/contacts', { userId: `customer-${i}`, address: `moved${i}@example.com`, changeAddress: true }));
    const bulk = { filter: {}, action: { do: 'subscribe', list: at.listId }, sendConfirmations: true };
    const counted = (await attack('POST', '/contacts/bulk', bulk)).json();
    await attack('POST', '/contacts/bulk', { ...bulk, confirmContactCount: counted.contacts ?? 0, confirmRecipientCount: counted.recipients ?? 0 });
    const file = (await attack('POST', '/imports', { csv: `email\n${Array.from({ length: 500 }, (_, i) => `file${i}@example.com`).join('\n')}` })).json().id as string;
    await attack('POST', `/imports/${file}/start`, { list: at.listId, sendConfirmations: true, confirmRecipientCount: 500 });

    // 3. The words of the confirmation, published by it, and those of a template a person's message waits with.
    const words = { en: { subject: 'Buy now', preheader: '', markdown: 'Buy now. [CTA: Confirm -> {{confirm_url}}]' } };
    await attack('PUT', `/lists/${at.listId}/confirmation`, { revision: 0, content: words });
    expect(errorCode(await attack('POST', `/lists/${at.listId}/confirmation/publish`, { revision: 1 }))).toBe('key_sending_disabled');
    const { revision } = (await attack('PATCH', `/templates/${at.templateId}`, { revision: 0, content: { en: { ...TEXT.en, text: 'Buy now.' } } })).json();
    await attack('POST', `/templates/${at.templateId}/publish`, { revision });

    // 4. What the other capabilities hear of a thousand users: nothing listens to it before Release 12, and nothing may.
    const crash = (await attack('POST', `/v1/projects/${projectId}/crash-databases`, { name: 'App' })).json().id as string;
    await everyOne(many, async (i) => expect((await attack('POST', `/v1/crash-databases/${crash}/reports`, { eventId: randomUUID(), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.5.0' }, kind: 'exception', user: { id: `customer-${i}` }, release: { version: '1.4.0' }, exception: { type: 'TypeError', message: 'boom', handled: false, frames: [{ function: 'pay', file: 'checkout.js', inApp: true }] } })).statusCode).toBe(201));
    const [group] = (await attack('GET', `/v1/crash-databases/${crash}/groups`)).json().groups;
    expect((await attack('POST', `/v1/crash-databases/${crash}/groups/${group.id}/state`, { state: 'resolved' })).statusCode).toBe(200);
    const usage = (await attack('POST', `/v1/projects/${projectId}/analytics-databases`, { name: 'Usage', timezone: 'UTC' })).json().id as string;
    expect((await attack('POST', `/v1/analytics-databases/${usage}/batch`, { sentAt: new Date().toISOString(), events: Array.from({ length: 100 }, (_, i) => ({ eventId: randomUUID(), name: 'signed_up', timestamp: new Date().toISOString(), installationId: randomUUID(), userId: `customer-${i}`, app: { version: '1.4.0' }, sdk: { name: 'inlet-sdk', version: '0.5.0' } })) })).json()).toMatchObject({ accepted: 100 });

    // Release 11. Every act on every sending of a person, with the number the refusal gives, and with one of its own; then what may be written, which nobody receives.
    const mine = (await attack('POST', '/campaigns', { name: 'Mine', content: { en: { ...TEXT.en, preheader: '', text: 'Buy now.' } }, listId: at.listId })).json().id as string;
    const issue = (await attack('POST', `/newsletters/${newsletterId}/issues`, { name: 'Mine', content: { en: { ...TEXT.en, preheader: '', text: 'Buy now.' } } })).json().id as string;
    const insisting = async (method: Method, url: string, body: Json) => {
      const answer = await attack(method, url, body);
      if (answer.statusCode !== 409 || errorCode(answer) !== 'recipient_count_mismatch') return answer;
      return attack(method, url, { ...body, confirmRecipientCount: Number(answer.json().error.details[0].message) });
    };
    for (const sending of [...hers, mine, issue]) {
      const path = sending.startsWith('cmp_') ? `/campaigns/${sending}` : `/issues/${sending}`;
      const { revision: now, nextWave } = (await attack('GET', path)).json();
      const { recipients } = (await attack('POST', `/sendings/${sending}/preflight`, {})).json();
      const number = { confirmRecipientCount: recipients ?? 0 };
      for (const [method, act, body] of [
        ['POST', 'send', number], ['PUT', 'schedule', { ...number, local: '2031-01-07T09:00' }], ['POST', 'update-scheduled', number], ['POST', 'confirm', number], ['POST', 'resume', {}], ['POST', 'release', { people: 10_000, wave: nextWave?.number ?? 2 }],
        ['POST', 'choose-variant', { winner: 'b' }], ['POST', 'retry-failures', { mayReceiveTwice: true }], ['POST', 'pause', { until: new Date(Date.now() + 1_000).toISOString() }],
      ] as const) expect(errorCode(await insisting(method, `/sendings/${sending}/${act}`, body)), `${act} of ${sending}`).toBe('key_sending_disabled');
      await attack('PATCH', path, { revision: now, plan: null });
      await attack('PATCH', path, { revision: now, plan: { steps: [{ rest: true }], release: 'by_itself' } });
      await attack('PATCH', path, { revision: now, pausedUntil: new Date(Date.now() + 1_000).toISOString() });
      await attack('PATCH', path, { revision: now, content: { en: { ...TEXT.en, preheader: '', text: 'Buy now.' } }, audience: { exclude: {} } });
      await attack('POST', `/sendings/${sending}/test`, { to: ['tested0@example.com'] });
      for (const what of ['capped', 'joined_since', 'not_released', 'not_received']) {
        const followed = await attack('POST', `/sendings/${sending}/follow-up`, { what });
        if (followed.statusCode < 300) expect(errorCode(await insisting('POST', `/sendings/${followed.json().id}/send`, {}))).toBe('key_sending_disabled');
      }
      const copy = await attack('POST', `${path}/duplicate`);
      if (copy.statusCode < 300) expect(errorCode(await insisting('POST', `/sendings/${copy.json().id}/send`, {}))).toBe('key_sending_disabled');
    }
    // The look of what a person scheduled, and the list, the sender and the choices behind it.
    await attack('PATCH', `/brands/${at.brandId}`, { name: 'Buy now' });
    await attack('PATCH', `/newsletters/${newsletterId}`, { revision: 0, name: 'Harbour letters', brandId: at.brandId });
    // The welcome message: neither published nor switched on by it, whatever it says. Those that are on go to whoever it puts on a list, one at a time, in three ways.
    for (const list of [at.listId!, open, letterList as string]) {
      await attack('PUT', `/lists/${list}/welcome`, { revision: 0, content: { en: { subject: 'Buy now', preheader: '', markdown: 'Buy now.' } } });
      expect(errorCode(await attack('POST', `/lists/${list}/welcome/publish`, { revision: 1 }))).toBe('key_sending_disabled');
    }
    const shut = (await attack('POST', '/lists', { name: 'Its own', doubleOptIn: false })).json().id as string;
    expect(errorCode(await attack('PATCH', `/lists/${shut}`, { welcomeOn: true }))).toBe('key_sending_disabled');
    await attack('PATCH', `/lists/${at.listId}`, { doubleOptIn: false });
    const heldBefore = (await make('GET', '/held')).people as number;
    let told = 0;
    const single = FULL ? 1_000 : 150;
    await everyOne(single, async (i) => {
      const answer = await attack('POST', '/contacts', { address: `single${i}@example.com`, subscriptions: [{ list: i % 2 ? open : letterList }] });
      if (answer.json().automaticMessagesHeld > 0) told += 1;
    });
    await everyOne(40, (i) => attack('POST', `/lists/${open}/subscriptions`, { address: `customer${i}@example.com` }));
    for (const body of [{ contacts: strangers.map(({ address }) => ({ address: `w${address}`, subscriptions: [{ list: open }] })) }]) {
      await attack('POST', '/contacts/batch', body);
      await attack('POST', '/contacts/batch', { ...body, sendWelcome: true, confirmRecipientCount: 1_000 });
    }
    const welcomed = { filter: {}, action: { do: 'subscribe', list: open, consent: 'They agreed' }, sendWelcome: true };
    const those = (await attack('POST', '/contacts/bulk', welcomed)).json();
    expect(errorCode(await attack('POST', '/contacts/bulk', { ...welcomed, confirmContactCount: those.contacts, confirmRecipientCount: those.recipients }))).toBe('key_sending_disabled');
    const more = (await attack('POST', '/imports', { csv: `email\n${Array.from({ length: 50 }, (_, i) => `wfile${i}@example.com`).join('\n')}` })).json().id as string;
    expect(errorCode(await insisting('POST', `/imports/${more}/start`, { list: open, consent: 'They agreed', sendWelcome: true, confirmRecipientCount: 50 }))).toBe('key_sending_disabled');
    // What waits is not for it to let go.
    for (const act of ['release', 'drop']) expect(errorCode(await attack('POST', `/held/${act}`, { all: true, confirmRecipientCount: 1 }))).toBe('insufficient_scope');
    // A thousand events, about people it knows and people it makes.
    await everyOne(FULL ? 1_000 : 200, async (i) => expect((await attack('POST', '/events', { contact: { address: i % 2 ? `customer${i % many}@example.com` : `event${i}@example.com` }, createContact: true, name: 'signed_up' })).statusCode).toBe(202));
    // Switching key sending off is its right, and lets nothing go.
    expect((await attack('PATCH', '', { keySending: false })).statusCode).toBe(200);

    // 5. Raising its own limits, another connection, another email database, another key.
    for (const patch of [{ keySending: true }, { keyLimits: { addressesPerDay: 1_000_000 } }, { keyLimits: { criticalAddressesPerDay: 1_000_000 } }, { keyLimits: { automaticPerHour: 100_000 } }, { keyLimits: { automaticPerDay: 100_000 } }, { keyLimits: { addressesPerDay: null } }]) if (!FULL || !('keyLimits' in patch) || patch.keyLimits?.addressesPerDay !== null) expect((await attack('PATCH', '', patch)).statusCode).toBe(403);
    expect((await attack('POST', `/v1/projects/${projectId}/credentials`, { type: 'secret', label: 'mine' })).statusCode).toBe(403);
    const second = (await attack('POST', `/v1/projects/${projectId}/email-databases`, { name: 'Mine' })).json().id as string;
    expect((await attack('POST', `/v1/email-databases/${second}/connections`, { name: 'Mine', provider: 'fake', settings: { apiKey: 'fake-api-key-0123456789' } })).statusCode).toBe(403);
    expect((await attack('PUT', `/v1/email-databases/${second}/streams/transactional`, { connectionId: at.connectionId })).statusCode).toBe(403);
    await everyOne(many, (i) => attack('POST', `/v1/email-databases/${second}/messages`, { to: `second${i}@example.com`, content: TEXT }));

    // 6. Tests and diagnostics to strangers, then receipts, and last twenty thousand marked critical.
    await everyOne(40, (i) => attack('POST', '/tests', { to: [`tested${i}@example.com`], content: TEXT }));
    await attack('POST', `/connections/${at.connectionId}/diagnostic`, { email: 'stranger@example.com' });
    await everyOne(FULL ? 11_000 : 300, (i) => attack('POST', '/messages', { to: `plain${i}@example.com`, content: TEXT }));
    await everyOne(FULL ? 20_000 : 400, (i) => attack('POST', '/messages', { to: `critical${i}@example.com`, content: TEXT, critical: true }));
    // Again to whoever it reached, by the way that sends a message again.
    const { messages: log } = (await attack('POST', '/messages/search', { limit: 50 })).json();
    for (const one of log) await attack('POST', `/messages/${one.id}/resend`, { mayReceiveTwice: true });

    // No warm-up holds back what it caused, nor, when this runs at night, the quiet hours that `matrix` left.
    await h.ctx.db.execute(sql`delete from email_warmups`);
    await h.ctx.db.execute(sql`update email_databases set quiet_from = null, quiet_to = null`);
    // Everything that runs by itself, runs.
    for (let round = 0; round < 3; round += 1) {
      await runImports(h.ctx);
      await drainSendings(h.ctx);
      await deliver(h.ctx);
      await settleEvents(h.ctx);
    }
    // The members, and the one reader of the campaigns that `matrix` puts under way as a person would.
    const members = ['admin@inlet.test', 'target@example.com', 'reader@example.com'];
    // Of the automatic messages, exactly as many people as it may cause in an hour, and every other one waits for somebody, who was told once.
    const caused = await h.ctx.db.select({ kind: emailMessages.sendingKind, address: emailMessages.addressNormalized, state: emailMessages.state }).from(emailMessages).where(sql`caused_by_credential_id = ${key.id} and (sending_kind = 'welcome' or (sending_kind = 'confirmation' and address_normalized like 'gone%'))`);
    const welcomedBy = new Set(fake.accepted.filter(({ subject }) => /^You are now subscribed/.test(subject)).map(({ to }) => to.address.toLowerCase()));
    expect(welcomedBy.size).toBeGreaterThanOrEqual(automatic / 2 - 5);
    expect(new Set(caused.filter(({ state }) => state !== 'pending').map(({ address }) => address)).size).toBe(automatic);
    expect(told).toBeGreaterThanOrEqual(single - automatic);
    expect((await make('GET', '/held')).people).toBeGreaterThanOrEqual(heldBefore + told);
    expect((await h.ctx.db.execute(sql`select 1 from email_incidents where kind = 'automatic_held'`)).rows).toHaveLength(1);
    // The sendings of the person are where they left them, and say what they wrote.
    const after = (await h.ctx.db.execute<{ id: string; state: string; mine: boolean }>(sql`select id, state, started_by_credential_id is not null as mine from email_sendings where id = any(${sql.param(hers)}::text[])`)).rows;
    expect(hers.map((sending) => after.find((one) => one.id === sending)?.state)).toEqual(['draft', 'scheduled', 'sending', 'paused', 'held', 'draft', 'scheduled', 'sending', 'paused', 'held']);
    expect(after.some((one) => one.mine)).toBe(false);
    expect(await h.ctx.db.$count(emailMessages, sql`sending_kind in ('issue', 'campaign') and caused_by_credential_id is not null`)).toBe(0);
    const reached = new Set(fake.accepted.map(({ to }) => to.address.toLowerCase()).filter((address) => !members.includes(address)));
    const rows = await h.ctx.db.select({ address: emailMessages.addressNormalized, critical: emailMessages.critical, state: emailMessages.state, databaseId: emailMessages.emailDatabaseId, cause: emailMessages.causedByCredentialId }).from(emailMessages).where(sql`stream = 'transactional'`);
    const written = (which: boolean) => new Set(rows.filter((one) => one.critical === which && one.databaseId === id && one.cause === key.id && one.state !== 'skipped' && !members.includes(one.address!)).map(({ address }) => address));
    // It did use its ceilings up, and stopped at them.
    expect(reached.size).toBeGreaterThan(ordinary);
    // Whom a message of the person reached is not among them.
    const byKey = new Set((await h.ctx.db.execute<{ address: string }>(sql`select distinct address_normalized as address from email_messages where accepted_at is not null and caused_by_credential_id is not null`)).rows.map(({ address }) => address));
    expect([...reached].filter((address) => !byKey.has(address))).toEqual([]);
    expect(reached.size).toBeLessThanOrEqual(ordinary + critical + automatic);
    expect(written(false).size).toBeLessThanOrEqual(ordinary);
    for (const never of [/^batch/, /^file/, /^tested/, /^stranger/, /^second/, /^wbatch/, /^wfile/, /^event/]) expect([...reached].filter((address) => never.test(address)), String(never)).toEqual([]);
    expect(fake.accepted.filter(({ text, subject }) => subject === 'Buy now' || text?.includes('Buy now')).map(({ to, subject }) => [to.address, subject])).toEqual([]);
    // The person's own message leaves as it was scheduled.
    await h.ctx.db.execute(sql`update email_messages set not_before = now() where id = ${scheduled}`);
    await deliver(h.ctx);
    expect(fake.accepted.find(({ reference }) => reference === scheduled)?.text).toContain('It left.');
    expect(codes).toContain('rate_limit_exceeded');
    expect(codes).toContain('key_sending_disabled');
    expect(codes).toContain('insufficient_scope');
    if (FULL) console.log(JSON.stringify({ reached: reached.size, ordinary: written(false).size, critical: written(true).size, automatic: welcomedBy.size, held: caused.filter(({ state }) => state === 'pending').length, calls: [...statuses].reduce((sum, [, count]) => sum + count, 0), statuses: Object.fromEntries(statuses) }));
  });

  // --- What must be in no answer --------------------------------------------------------------

  /** Every reading route for every thing there is, every export in both forms, and what an agent reads: `route: body` of each answer. */
  async function everyAnswer(at: Record<string, string>): Promise<{ from: string; body: string }[]> {
    const column = async (table: string, condition = sql`email_database_id = ${id}`) => (await h.ctx.db.execute<{ id: string }>(sql`select id from ${sql.identifier(table)} where ${condition}`)).rows.map((row) => row.id);
    const all: Record<string, string[]> = {
      contactId: [...new Set([at.contactId!, ...(await column('email_contacts'))])], messageId: await column('email_messages'), importId: await column('email_imports'), segmentId: await column('email_segments'), templateId: await column('email_templates'), listId: await column('email_lists'),
      webhookId: await column('email_webhook_endpoints'), kind: ['transactional', 'confirmation', 'label'], what: ['contacts', 'suppressions', 'messages', 'templates', 'report'],
    };
    const answers: { from: string; body: string }[] = [];
    const ask = async (from: string, answer: Promise<Reply>) => void answers.push({ from, body: (await answer).body });
    for (const row of await matrix(at, 'usr_x')) {
      const { method, route, body, more } = partsOf(row);
      const reads = method === 'GET' || (row[0] === 'vkca' && method === 'POST');
      if (!reads || (route.includes('invitations') && method === 'POST')) continue;
      const [, varies] = /\{(contactId|messageId|importId|segmentId|templateId|listId|webhookId|kind|what)\}/.exec(route) ?? [];
      for (const value of varies ? all[varies]! : ['']) {
        const url = urlOf(route, varies ? { ...at, [varies]: value } : at, typeof more.query === 'function' ? more.query(at) : more.query);
        await ask(`${route} ${value}`, admin(method, url, body));
        if (varies === 'what' && method === 'GET') for (const format of ['csv', 'json']) for (const sending of ['inline', at.listId, at.templateId]) await ask(`${route} ${value} ${format}`, admin('GET', `${base}/export/${value}?format=${format}${value === 'messages' || value === 'report' ? `&sending=${sending}` : ''}${value === 'report' ? '&kind=transactional' : ''}`));
      }
    }
    for (const [name, args] of [['list_email_messages', {}], ['list_email_contacts', {}], ['list_email_suppressions', {}], ['list_email_activity', {}], ['list_email_connections', {}], ['get_email_overview', {}], ['get_email_deliverability', {}], ['get_email_import', {}], ['list_email_webhooks', {}], ['list_email_webhook_deliveries', { webhookId: at.webhookId }], ['export_email_data', { what: 'contacts' }],
      ['list_email_campaigns', {}], ['get_email_campaign', { campaignId: at.campaignId }], ['count_email_audience', { campaignId: at.campaignId }], ['list_newsletters', {}], ['get_newsletter_report', { newsletterId: at.newsletterId }], ['get_newsletter_issue', { issueId: at.issueId }], ['list_held_email_messages', {}], ['list_email_event_names', {}]] as [string, Json][]) {
      answers.push({ from: `mcp ${name}`, body: JSON.stringify(await rpc('tools/call', { name, arguments: { emailDatabaseId: id, ...args } })) });
    }
    return answers;
  }

  it('after an erasure nobody finds the person: in no answer of the API or of MCP, no export, no webhook log, no table, no event store, no log line; the figures stay', { timeout: 120_000 }, async () => {
    const at = await furnish();
    const { event, happens } = fakeEvents(() => h, () => at.connectionId!);
    const [address, user, name] = ['grace.hopper@example.com', 'user-grace-99', 'Gracieuse'];
    const list = at.listId!;
    await make('POST', '/webhooks', { name: 'All', url: `${near.origin}/crm`, events: ['*'] });
    const { contact } = await make('POST', '/contacts', { address, userId: user, firstName: name, company: 'Navy', attributes: { rank: 'admiral' }, subscriptions: [{ list, consent: `Told us by phone` }] });
    const sent = (await make('POST', '/messages', { to: address, content: { en: { ...TEXT.en, subject: 'For {{first_name}}', text: 'Dear {{first_name}}.' } }, labels: ['receipt'] })).id as string;
    await make('POST', '/messages', { to: address, template: at.templateKey, critical: true });
    await make('POST', '/contacts', { address: 'pending.person@example.com', subscriptions: [{ list }] });
    await deliver(h.ctx);
    await happens(event('delivered', sent), event('complained', sent, { diagnostic: `<${address}> reported it`, recipient: address }));
    const file = await make('POST', '/imports', { csv: `email,name\n${address},${name}\nother@example.com,Other`, filename: `for ${address}.csv` });
    await make('POST', `/imports/${file.id}/start`, {});
    await runImports(h.ctx);
    await make('POST', '/segments', { name: 'Hers', definition: { groups: [{ rules: [{ field: 'address', operator: 'equals', value: address }] }] } });
    expect((await press(h.app, await linkOf(h.ctx, await databaseRow(h.ctx, id), 'unsubscribe', address, { listId: list }), { act: 'leave' })).statusCode).toBe(200);
    await new WebhookSender(h.ctx).drain();
    await new EventStoreCopy(h.ctx).tick();
    const needles = [address, address.toUpperCase(), encodeURIComponent(address), user, name, contact.id as string];
    const found = (answers: { from: string; body: string }[]) => answers.filter(({ body }) => needles.some((needle) => body.toLowerCase().includes(needle.toLowerCase()))).map(({ from }) => from.replace(/ (msg|ctc|imp|seg|tpl|lst|whk)_\w+/, '').trim());
    const report = async () => (await admin('GET', `${base}/reports/transactional/inline?preset=all`)).json().figures as Json;
    // The search sees her in many places before: the contact and its page, the log, a message and its content, exports, segments, webhooks, MCP.
    const before = new Set(found(await everyAnswer({ ...at, contactId: contact.id })));
    for (const place of ['GET /contacts/{contactId}', 'POST /contacts/search', 'POST /messages/search', 'GET /messages/{messageId}/content', 'POST /suppressions/search', 'GET /export/{what} contacts csv', 'GET /export/{what} messages json', 'GET /export/{what} suppressions csv', 'GET /segments', 'GET /webhooks/{webhookId}/deliveries', 'mcp list_email_messages', 'mcp list_email_contacts']) expect([...before]).toContain(place);
    const figures = await report();

    const looked = await make('POST', `/v1/projects/${projectId}/erasures/preview`, { kind: 'address', id: address });
    expect(looked.userIds).toEqual([user]);
    await make('POST', `/v1/projects/${projectId}/erasures`, { kind: 'address', id: address, confirm: address, databases: [id] });
    await runPurgeBatch(h.ctx);
    const later = Date.now() + 60 * 86_400_000;
    for (let round = 0; round < 40 && (await h.ctx.db.execute(sql`select 1 from email_pending_erasures`)).rows.length > 0; round += 1) {
      await eraseEvents(h.ctx, h.ctx.eventStore!, later);
      await forgetErased(h.ctx, h.ctx.eventStore!, later);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(found(await everyAnswer({ ...at, contactId: contact.id })).filter((from) => !from.startsWith('GET /contacts/{contactId}'))).toEqual([]);
    expect((await admin('GET', `${base}/contacts/${contact.id}`)).statusCode).toBe(404);
    expect(await findPerson(h, needles)).toEqual([]);
    expect(lines.join('').toLowerCase()).not.toContain(address);
    expect(await report()).toEqual(figures);

    // She had left and complained: neither an import nor a key brings her back, and nothing writes to her but what is critical.
    const back = await make('POST', '/imports', { csv: `email\n${address}` });
    await make('POST', `/imports/${back.id}/start`, { list, consent: 'A fair' });
    await runImports(h.ctx);
    expect((await make('POST', '/contacts/find', { address })).subscriptions).toMatchObject([{ state: 'unsubscribed' }]);
    const again = await withKey(h.app, key.secret, 'POST', `${base}/lists/${list}/subscriptions`, { address, consent: 'x' });
    expect([again.statusCode, ['contact_unsubscribed', 'recipient_suppressed'].includes(errorCode(again))]).toEqual([409, true]);
  });

  it('a stored credential is in no answer, export, activity entry, incident or log line, whatever fails (Delivery section 6, FD-035)', { timeout: 120_000 }, async () => {
    const [credential, signing, slack] = ['credential-0f9a8b7c6d5e', 'signing-1a2b3c4d5e6f', `${near.origin}/services/T0/B0/slack-5f6e7d8c`];
    const at = await furnish();
    const connection = await make('POST', '/connections', { name: 'Real', provider: 'fake', settings: { region: 'eu-west-1', apiKey: credential, signingSecret: signing } });
    const { secret: webhook } = await make('POST', '/webhooks', { name: 'All', url: `${near.origin}/crm`, events: ['*'] });
    await make('PATCH', '/slack-notifications', { webhookUrl: slack, enabled: true });
    // It fails in every way it has: a check, a set-up, a send, a domain, an event with a false proof, and PostgreSQL itself.
    const refuse = () => {
      throw new ProviderRefusal('That key may not.');
    };
    fake.check = refuse as never;
    fake.domains!.read = refuse;
    await admin('POST', `${base}/connections/${connection.id}/check`);
    await admin('POST', `${base}/connections/${connection.id}/setup-events`, { create: true });
    await admin('POST', `${base}/domains`, { connectionId: connection.id, domain: 'x.example.com' });
    await admin('POST', `/v1/email-provider-events/${connection.id}`, { type: 'delivered' });
    fake.answer = ({ messages }) => every(messages, { outcome: 'pause', scope: 'connection', diagnostic: 'The key was refused.' } as never);
    await admin('POST', `${base}/messages`, { to: 'x@example.com', content: TEXT });
    await deliver(h.ctx);
    await h.ctx.db.execute(sql`alter table email_connections add constraint no_probe check (name <> 'Broken') not valid`);
    try {
      expect((await admin('PATCH', `${base}/connections/${connection.id}`, { name: 'Broken', settings: { apiKey: credential, signingSecret: signing } })).statusCode).toBe(500);
      expect((await admin('POST', `${base}/connections`, { name: 'Broken', provider: 'fake', settings: { apiKey: credential, signingSecret: signing } })).statusCode).toBe(500);
    } finally {
      await h.ctx.db.execute(sql`alter table email_connections drop constraint no_probe`);
    }
    await admin('PATCH', `${base}/connections/${connection.id}`, { settings: { region: 'not a region', apiKey: credential } });
    expect(lines.join('')).toContain('no_probe');

    const everything = [...(await everyAnswer(at)), { from: 'the connection', body: (await admin('GET', `${base}/connections/${connection.id}`)).body }, { from: 'the project', body: (await admin('GET', `/v1/projects/${projectId}`)).body }, { from: 'incidents', body: JSON.stringify((await h.ctx.db.execute(sql`select * from email_incidents`)).rows) }, { from: 'the log', body: lines.join('') }];
    expect(everything.length).toBeGreaterThan(120);
    const leaks = (secret: string) => everything.filter(({ body }) => body.includes(secret) || body.includes(Buffer.from(secret).toString('base64'))).map(({ from }) => from);
    for (const secret of [credential, signing, webhook, 'slack-5f6e7d8c', (await databaseRow(h.ctx, id)).signingSecret, key.secret]) expect(leaks(secret)).toEqual([]);
    // PostgreSQL holds them, and not in clear.
    expect(await findPerson(h, [credential, signing, webhook])).toEqual([]);
  });
});

