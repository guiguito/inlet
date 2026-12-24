import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailConnections, emailIncidents, emailMessages, emailSenders } from '../../src/db/schema.js';
import { checkDueConnections } from '../../src/services/email/connections.js';
import { ProviderRefusal } from '../../src/services/email/providers/contract.js';
import { asAdmin, createCredential, createProject, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { connectFake, deliver } from '../setup/mail.js';

/** Connections, streams, senders, the diagnostic message and pre-flight (EM-200 to EM-208, EM-245, EM-440), through the API. */

const API_KEY = 'fake-api-key-very-secret-1234';
const SIGNING = 'whsec_also-very-secret-5678';

describe('email connections', () => {
  let h: Harness;
  let id: string;
  let projectId: string;
  let key: string;
  let fake: FakeProvider;
  /** Every answer of the suite: none may hold a secret (FD-035). */
  const answers: string[] = [];

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_EMAIL_LINK_DOMAINS: 'mail.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    key = (await createCredential(h, projectId, 'secret')).secret;
  });

  type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  const call = async (method: Method, path: string, body?: unknown) => {
    const answer = await asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
    answers.push(answer.body);
    return answer;
  };
  const byKey = (method: Method, path: string, body?: unknown) => withKey(h.app, key, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (answer: Promise<{ statusCode: number; body: string; json: () => any }>, status = 200) => {
    const response = await answer;
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  const refused = async (answer: Promise<{ statusCode: number; body: string; json: () => any }>, status: number, code: string) => {
    const response = await answer;
    expect([response.statusCode, response.json().error?.code], response.body).toEqual([status, code]);
    return response.json().error as { message: string; details?: { path: string; code: string; message: string }[] };
  };
  const settings = (more: object = {}) => ({ region: 'eu-west-1', apiKey: API_KEY, signingSecret: SIGNING, ...more });
  const add = (more: object = {}) => ok(call('POST', '/connections', { name: 'Main', provider: 'fake', settings: settings(), ...more }), 201);
  const connection = async (connectionId: string) => (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!;
  const verify = (connectionId: string, domain: string, state = 'verified') => h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values (${`edm_${domain}_${connectionId}`}, ${id}, ${connectionId}, ${domain}, ${state}::inlet_email_domain_state)`);
  const testConnection = async () => (await ok(call('GET', '/connections'))).connections.find((one: { test: boolean }) => one.test);

  describe('adding and changing (EM-200, EM-203, EM-206)', () => {
    it('describes its form as data, and stores the credential encrypted, answering its last characters', async () => {
      const { providers, canStoreCredentials } = await ok(call('GET', '/providers'));
      expect(canStoreCredentials).toBe(true);
      expect(providers.find(({ provider }: { provider: string }) => provider === 'fake')).toMatchObject({ name: 'Fake', policy: '{"allow":["send"]}', fields: expect.arrayContaining([expect.objectContaining({ name: 'apiKey', store: 'credential', required: true })]) });
      expect(providers.some(({ provider }: { provider: string }) => provider === 'test')).toBe(false);
      const added = await add();
      expect(added).toMatchObject({ id: expect.stringMatching(/^ecn_/), state: 'ready', reasons: [], settings: { region: 'eu-west-1' }, credentialHint: '…1234', signingSecretHint: '…5678', streams: [], eventAddress: `http://inlet.test/v1/email-provider-events/${added.id}`, lastCheckAt: expect.any(String) });
      const row = await connection(added.id);
      expect(row.credentialEncrypted).toMatch(/^v1\./);
      expect(JSON.stringify(row)).not.toContain(API_KEY);
    });

    it('checks every field against the form, and never repeats a secret in a refusal', async () => {
      const wrong = async (more: object, path: string) => {
        const error = await refused(call('POST', '/connections', { name: 'x', provider: 'fake', settings: settings(more) }), 400, 'validation_failed');
        expect(error.details!.map((one) => one.path)).toEqual([path]);
      };
      await wrong({ region: 'evil.example/eu-west-1' }, 'settings.region');
      // Section 20.6 of Foundations: the message names the field.
      expect((await refused(call('POST', '/connections', { name: 'x', provider: 'fake', settings: settings({ region: 'Ireland' }) }), 400, 'validation_failed')).message).toMatch(/^Region: /);
      await wrong({ apiKey: null }, 'settings.apiKey');
      await wrong({ apiKey: `${API_KEY}\nx` }, 'settings.apiKey');
      await wrong({ dailyLimit: 0 }, 'settings.dailyLimit');
      await wrong({ dailyLimit: '100' }, 'settings.dailyLimit');
      await wrong({ surprise: API_KEY }, 'settings.surprise');
      for (const provider of ['test', 'nobody']) await refused(call('POST', '/connections', { name: 'x', provider, settings: {} }), 400, 'validation_failed');
      expect((await ok(call('GET', '/connections'))).connections).toHaveLength(1);
    });

    it('keeps one that does not work, with its reason, and says what an account cannot do yet', async () => {
      fake.check = () => ({ state: 'failing', reasons: [{ code: 'credential', message: 'The provider does not know this key.' }] });
      const failing = await add();
      expect(failing).toMatchObject({ state: 'failing', reasons: [{ code: 'credential' }] });
      expect(await h.ctx.db.$count(emailIncidents)).toBe(0);
      fake.check = () => ({ state: 'limited', reasons: [{ code: 'sandbox', message: '200 messages a day, to verified addresses only.' }], capabilities: fake.use({ daily: { messages: 200, window: 'rolling' } }).capabilities, usage: { messages: 12 } });
      expect(await ok(call('PATCH', `/connections/${failing.id}`, { settings: { apiKey: 'another-key-0123456789' } }))).toMatchObject({ state: 'limited', reasons: [{ code: 'sandbox' }], credentialHint: '…6789', signingSecretHint: '…5678', usageToday: 12, capabilities: { daily: { messages: 200 } } });
    });

    it('takes five beside the test connection, and two people adding at once do not make six', async () => {
      const made = await Promise.all(Array.from({ length: 7 }, (_, n) => call('POST', '/connections', { name: `C${n}`, provider: 'fake', settings: settings() })));
      expect(made.map(({ statusCode }) => statusCode).sort()).toEqual([201, 201, 201, 201, 201, 409, 409]);
      expect((await ok(call('GET', '/connections'))).connections).toHaveLength(6);
    });

    it('needs the operator’s key to store a credential, and says so for one it no longer opens', async () => {
      const { id: connectionId } = await add();
      const without = await createHarness({ INLET_CLICKHOUSE_URL: '', INLET_ENCRYPTION_KEY: '' });
      try {
        const project = await createProject(without, 'Shop');
        const database = (await asAdmin(without, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
        // Said before anybody pastes a credential.
        expect((await asAdmin(without, 'GET', `/v1/email-databases/${database}/providers`)).json().canStoreCredentials).toBe(false);
        await refused(asAdmin(without, 'POST', `/v1/email-databases/${database}/connections`, { name: 'x', provider: 'fake', settings: settings() }), 409, 'encryption_key_missing');
        // EM-202, hub section 12: it sends on the test connection all the same.
        expect((await asAdmin(without, 'POST', `/v1/email-databases/${database}/messages`, { to: 'a@test.inlet', content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } })).statusCode).toBe(202);
        await deliver(without.ctx);
        expect((await without.ctx.db.select().from(emailMessages))[0]!.state).toBe('accepted');
      } finally {
        await without.close();
      }
      expect(connectionId).toMatch(/^ecn_/);
    });
  });

  it('gives each act to whom section 7.2 gives it', async () => {
    const { id: one } = await add();
    for (const [method, path, body] of [
      ['POST', '/connections', { name: 'x', provider: 'fake', settings: settings() }], ['PATCH', `/connections/${one}`, { name: 'y' }], ['DELETE', `/connections/${one}`], ['POST', `/connections/${one}/resume`], ['POST', `/connections/${one}/setup-events`, {}],
      ['PUT', '/streams/marketing', { connectionId: one }], ['POST', '/senders', { label: 'a', fromName: 'a', fromAddress: 'a@b.co' }],
    ] as [Method, string, unknown?][]) await refused(byKey(method, path, body), 403, 'insufficient_scope');
    for (const [method, path, body] of [['GET', '/connections'], ['GET', `/connections/${one}`], ['POST', `/connections/${one}/check`], ['POST', `/connections/${one}/diagnostic`, { email: 'admin@inlet.test' }], ['POST', `/connections/${one}/pause`], ['GET', '/streams'], ['GET', '/senders']] as [Method, string, unknown?][]) {
      const answer = await byKey(method, path, body);
      answers.push(answer.body);
      // The diagnostic has no sender on a domain of this connection yet.
      expect(answer.statusCode, `${method} ${path} ${answer.body}`).toBe(path.endsWith('diagnostic') ? 400 : 200);
    }
  });

  it('answers every route as section 7.2 says, for each role and credential', async () => {
    const { connectionId } = await connectFake(h.ctx, id);
    const mail = { to: 'a@example.com', content: { en: { format: 'text', subject: 's', preheader: '', text: 'x' } } };
    const { id: message } = await ok(call('POST', '/messages', mail), 202);
    const who: Record<string, Record<string, string>> = { nobody: {}, publishable: { authorization: `Bearer ${(await createCredential(h, projectId, 'publishable')).secret}` } };
    who.stranger = { authorization: `Bearer ${(await createCredential(h, await createProject(h, 'Other'), 'secret')).secret}` };
    who.key = { authorization: `Bearer ${key}` };
    for (const role of ['viewer', 'creator', 'admin']) {
      const { token } = await ok(call('POST', '/invitations', { role }), 201);
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: `${role}@example.com`, password: 'a-long-enough-password' } });
      who[role] = { cookie: await signIn(h.app, `${role}@example.com`, 'a-long-enough-password') };
    }
    // Who may: a letter each for viewer, key, creator, admin.
    const routes: [string, Method, string, unknown?][] = [
      ['-kca', 'GET', '/providers'], ['-kca', 'GET', '/connections'], ['---a', 'POST', '/connections', { name: 'x', provider: 'fake', settings: { apiKey: 'k' } }], ['-kca', 'GET', `/connections/${connectionId}`], ['---a', 'PATCH', `/connections/${connectionId}`, { name: 'y' }], ['---a', 'DELETE', '/connections/ecn_x'],
      ['-kca', 'POST', `/connections/${connectionId}/check`], ['-kca', 'POST', `/connections/${connectionId}/pause`], ['---a', 'POST', `/connections/${connectionId}/resume`], ['---a', 'POST', `/connections/${connectionId}/setup-events`, {}], ['-kca', 'POST', `/connections/${connectionId}/diagnostic`, { email: 'admin@inlet.test' }],
      ['-kca', 'GET', '/streams'], ['---a', 'PUT', '/streams/marketing', { connectionId }], ['vkca', 'GET', '/senders'], ['--ca', 'POST', '/senders', { label: 'a', fromName: 'a', fromAddress: 'z@mail.example.com' }], ['--ca', 'PATCH', '/senders/snd_x', { label: 'b' }], ['--ca', 'DELETE', '/senders/snd_x'],
      ['-kca', 'POST', '/messages', mail], ['vkca', 'POST', '/messages/search', {}], ['vkca', 'GET', `/messages/${message}`], ['vkca', 'GET', `/messages/${message}/content`], ['vkca', 'GET', `/messages/${message}/events`], ['vkca', 'GET', '/labels'],
      ['-kca', 'POST', `/messages/${message}/cancel`], ['-kca', 'POST', `/messages/${message}/resend`], ['-kca', 'POST', '/tests', { to: ['admin@inlet.test'], content: mail.content }], ['vkca', 'POST', '/preflight', { content: mail.content }],
    ];
    for (const [allowed, method, path, body] of routes) {
      const url = `/v1/email-databases/${id}${path}`;
      const status = async (headers: Record<string, string>) => {
        await h.ctx.db.execute(sql`update email_connections set state = 'ready', paused_by = null, paused_until = null`);
        return (await h.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) })).statusCode;
      };
      expect([await status(who.nobody!), await status(who.publishable!), await status(who.stranger!)], `${method} ${path}`).toEqual([401, 403, 404]);
      let seen = '';
      for (const role of ['viewer', 'key', 'creator', 'admin']) seen += (await status(who[role]!)) === 403 ? '-' : role[0];
      expect(seen, `${method} ${path}`).toBe(allowed);
    }
  });

  describe('streams (EM-201, EM-204)', () => {
    it('are moved only once the senders they use are verified there, which the refusal names', async () => {
      const { id: one } = await add();
      const sample = await refused(call('PUT', '/streams/transactional', { connectionId: one }), 409, 'domain_not_verified');
      expect(sample.details![0]!.code).toBe('sample_sender');
      await refused(call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: 'hi@shop.example' }), 400, 'validation_failed');
      await verify(one, 'shop.example', 'pending');
      const sender = await ok(call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: 'hi@Shop.example' }), 201);
      expect((await refused(call('PUT', '/streams/transactional', { connectionId: one, defaultSenderId: sender.id }), 409, 'domain_not_verified')).message).toContain('shop.example');
      await h.ctx.db.execute(sql`update email_domains set state = 'verified'`);
      // A published template still names the sample sender, and a message waits with it.
      await ok(call('POST', '/templates', { name: 'Receipt', purpose: 'transactional', content: { en: { subject: 's', preheader: 'p', markdown: 'x' } } }), 201);
      await ok(call('POST', '/templates/receipt/publish', { revision: 0 }));
      await ok(call('POST', '/messages', { to: 'a@example.com', template: 'receipt', sendAt: new Date(Date.now() + 3_600_000).toISOString() }), 202);
      const named = await refused(call('PUT', '/streams/transactional', { connectionId: one, defaultSenderId: sender.id }), 409, 'domain_not_verified');
      expect(named.details!.map(({ message }) => message)).toEqual([expect.stringContaining('Receipt'), expect.stringContaining('wait to leave')]);
      await h.ctx.db.execute(sql`delete from email_templates`);
      await h.ctx.db.execute(sql`delete from email_messages`);
      expect(await ok(call('PUT', '/streams/transactional', { connectionId: one, defaultSenderId: sender.id }))).toMatchObject({ stream: 'transactional', connectionId: one, defaultSenderId: sender.id });
      expect((await ok(call('GET', '/streams'))).streams.filter((stream: { connectionId: string }) => stream.connectionId === one)).toHaveLength(1);
      expect((await ok(call('GET', '/activity'))).activity[0]).toMatchObject({ kind: 'stream_assigned', details: { stream: 'transactional' } });
      // The sample sender leaves by no other connection than the test one.
      const [samples] = await h.ctx.db.select().from(emailSenders).where(eq(emailSenders.sample, true));
      await refused(call('POST', '/messages', { to: 'a@example.com', senderId: samples!.id, content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } }), 400, 'validation_failed');
    });

    it('carry marketing and service only where events arrive and the provider tracks nobody (EM-203, EM-215, section 6)', async () => {
      const refusals: string[] = [];
      for (const change of [{ events: { arrive: 'none', proof: null } }, { events: { arrive: 'webhook', proof: null } }, { tracking: { control: 'domain', state: 'on' } }, { tracking: { control: 'domain', state: 'unverified' } }, { keepsUnsubscribeHeaders: false }] as const) {
        const { connectionId, senderId } = await connectFake(h.ctx, id, { streams: [], domain: `d${refusals.length}.example`, capabilities: { ...installFakeProvider().use(change as never).capabilities } });
        refusals.push((await refused(call('PUT', '/streams/marketing', { connectionId, defaultSenderId: senderId }), 409, 'connection_not_ready')).details![0]!.code);
        await ok(call('PUT', '/streams/transactional', { connectionId, defaultSenderId: senderId }));
      }
      expect(refusals).toEqual(['no_events', 'no_events', 'provider_tracking', 'provider_tracking_unverified', 'unsubscribe_headers']);
    });
  });

  describe('pausing, resuming and checking', () => {
    it('a person’s pause is ended by a signed-in Admin only, and refuses requests meanwhile', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      const send = () => call('POST', '/messages', { to: 'a@example.com', content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } });
      await ok(send(), 202);
      expect(await ok(byKey('POST', `/connections/${connectionId}/pause`))).toMatchObject({ state: 'paused', pausedBy: 'person' });
      expect((await refused(send(), 409, 'connection_not_ready')).message).toContain('was paused');
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(0);
      await h.ctx.db.update(emailConnections).set({ nextCheckAt: new Date(0) }).where(eq(emailConnections.id, connectionId));
      await checkDueConnections(h.ctx);
      expect((await connection(connectionId)).state).toBe('paused');
      expect((await ok(call('POST', `/connections/${connectionId}/resume`))).state).toBe('ready');
      await deliver(h.ctx);
      expect(fake.accepted).toHaveLength(1);
      const kinds = (await ok(call('GET', '/activity'))).activity.map(({ kind, actor }: { kind: string; actor: { kind: string } }) => `${kind} ${actor.kind}`);
      expect(kinds).toEqual(['connection_resumed user', 'connection_paused key']);
    });

    it('an account its provider stops is found by the next check, told once, and told again when it works', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      const due = () => h.ctx.db.update(emailConnections).set({ nextCheckAt: new Date(0) }).where(eq(emailConnections.id, connectionId));
      fake.check = () => ({ state: 'paused', reasons: [{ code: 'enforcement', message: 'The provider paused this account.' }], until: null });
      for (let n = 0; n < 3; n += 1) {
        await due();
        await checkDueConnections(h.ctx);
      }
      expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedBy: 'provider' });
      expect(await h.ctx.db.select().from(emailIncidents)).toMatchObject([{ kind: 'connection', subject: connectionId, closedAt: null, figures: { code: 'enforcement' } }]);
      // An outage teaches nothing, and changes nothing.
      fake.check = () => { throw new TypeError('fetch failed'); };
      await due();
      await checkDueConnections(h.ctx);
      expect((await connection(connectionId)).state).toBe('paused');
      fake.check = () => ({ state: 'ready', reasons: [], capabilities: fake.capabilities });
      await due();
      await checkDueConnections(h.ctx);
      expect((await connection(connectionId)).state).toBe('ready');
      expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).toBeInstanceOf(Date);
      fake.check = () => { throw new ProviderRefusal('The key may not read the account'); };
      await due();
      await checkDueConnections(h.ctx);
      expect(await connection(connectionId)).toMatchObject({ state: 'failing', stateReasons: [{ code: 'refused', message: 'The key may not read the account' }] });
    });

    it('says when messages left and nothing came back (EM-121)', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      for (let n = 0; n < 5; n += 1) await ok(call('POST', '/messages', { to: `a${n}@example.com`, content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } }), 202);
      await deliver(h.ctx);
      await h.ctx.db.execute(sql`update email_messages set accepted_at = now() - interval '2 hours'`);
      await h.ctx.db.update(emailConnections).set({ nextCheckAt: new Date(0) }).where(eq(emailConnections.id, connectionId));
      await checkDueConnections(h.ctx);
      expect(await h.ctx.db.select().from(emailIncidents)).toMatchObject([{ kind: 'events_missing', subject: connectionId, figures: { messages: 5 } }]);
    });
  });

  it('says how many messages that are due wait for each connection, and not those of another or of tomorrow (EM-203, EM-227)', async () => {
    const { connectionId } = await connectFake(h.ctx, id, { streams: ['transactional'] });
    const test = await testConnection();
    const send = (more: object = {}) => ok(call('POST', '/messages', { to: 'a@example.com', content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } }, ...more }), 202);
    await Promise.all([send(), send(), send({ critical: true }), send({ sendAt: new Date(Date.now() + 86_400_000).toISOString() })]);
    // One bound to it, and two of a stream the test connection carries.
    await ok(call('POST', `/connections/${connectionId}/diagnostic`, {}), 202);
    await h.ctx.db.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state) select 'msg_w' || i, ${id}, 'u' || i, 'u' || i, 'd', 'campaign', 'cmp_1', 'marketing', 's', 3, 'queued' from generate_series(1, 2) i`);
    expect(await ok(call('POST', `/connections/${connectionId}/pause`))).toMatchObject({ state: 'paused', waiting: 4, reasons: [{ code: 'paused_by_person' }] });
    expect(await ok(call('GET', `/connections/${test.id}`))).toMatchObject({ waiting: 2 });
    // What is asked for now is refused, and the answer does not say that it waits.
    expect((await refused(call('POST', '/messages', { to: 'b@example.com', content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } }), 409, 'connection_not_ready')).message).not.toContain('wait');
    await ok(call('POST', `/connections/${connectionId}/resume`));
    await deliver(h.ctx);
    expect(await ok(call('GET', `/connections/${connectionId}`))).toMatchObject({ waiting: 0 });
  });

  describe('deleting (EM-206, EM-006)', () => {
    it('names what stays of each connection by its ID, since two may have one name', async () => {
      const [one, two] = [await add(), await add()];
      await verify(one.id, 'one.example.com');
      await verify(two.id, 'two.example.com');
      expect((await ok(call('GET', '/deletion-impact'))).remainsAtProvider).toEqual([
        { connectionId: one.id, connection: 'Main', kind: 'domain', name: 'one.example.com' },
        { connectionId: two.id, connection: 'Main', kind: 'domain', name: 'two.example.com' },
      ]);
    });

    it('is refused while a stream uses it or messages await their outcome, and names what stays at the provider', async () => {
      const { connectionId } = await connectFake(h.ctx, id, { streams: ['transactional'] });
      expect((await refused(call('DELETE', `/connections/${connectionId}`), 409, 'sending_state_conflict')).message).toContain('transactional');
      await ok(call('POST', '/messages', { to: 'a@example.com', content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } }), 202);
      await deliver(h.ctx);
      const test = await testConnection();
      await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${test.id}`);
      expect((await refused(call('DELETE', `/connections/${connectionId}`), 409, 'sending_state_conflict')).details![0]!.path).toBe('acceptLosingEvents');
      await h.ctx.db.update(emailConnections).set({ providerResources: [{ kind: 'queue', name: 'inlet-events' }] }).where(eq(emailConnections.id, connectionId));
      // One bound to it, which has nowhere else to go, does not wait for ever.
      const { messageId } = await ok(call('POST', `/connections/${connectionId}/diagnostic`, {}), 202);
      expect(await ok(call('DELETE', `/connections/${connectionId}?acceptLosingEvents=true`))).toEqual({ deleted: true, remainsAtProvider: [{ kind: 'domain', name: 'mail.example.com' }, { kind: 'queue', name: 'inlet-events' }] });
      expect(await ok(call('GET', `/messages/${messageId}`))).toMatchObject({ state: 'canceled', reason: 'connection_deleted' });
      await refused(call('DELETE', `/connections/${test.id}`), 400, 'validation_failed');
      await refused(call('DELETE', '/connections/ecn_nobody'), 404, 'not_found');
    });
  });

  describe('senders (EM-245)', () => {
    it('are created, changed and deleted under their rules', async () => {
      const { connectionId, senderId } = await connectFake(h.ctx, id);
      const sender = await ok(call('POST', '/senders', { label: ' Support  team ', fromName: 'Zoé "Quay"\nBcc: x', fromAddress: 'zoe@mail.example.com', replyTo: 'help@other.example', postalAddress: '1 Quay\r\nBrest' }), 201);
      expect(sender).toMatchObject({ label: 'Support team', fromName: 'Zoé "Quay" Bcc: x', postalAddress: '1 Quay\nBrest', replyTo: 'help@other.example', defaultOf: [], sample: false });
      await refused(call('PATCH', `/senders/${sender.id}`, { fromAddress: 'zoe@nowhere.example' }), 400, 'validation_failed');
      await refused(call('PATCH', `/senders/${sender.id}`, { replyTo: 'nonsense' }), 400, 'invalid_email_address');
      await refused(call('PATCH', `/senders/${sender.id}`, { brandId: 'brd_nobody' }), 404, 'not_found');
      expect((await ok(call('PATCH', `/senders/${sender.id}`, { replyTo: null }))).replyTo).toBeNull();
      // The default of a stream does not move to a domain its connection has not verified.
      await verify(connectionId, 'pending.example', 'pending');
      await refused(call('PATCH', `/senders/${senderId}`, { fromAddress: 'a@pending.example' }), 409, 'domain_not_verified');
      await refused(call('DELETE', `/senders/${senderId}`), 409, 'sending_state_conflict');
      await ok(call('POST', '/messages', { to: 'a@example.com', senderId: sender.id, sendAt: new Date(Date.now() + 60_000).toISOString(), content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } }), 202);
      await refused(call('DELETE', `/senders/${sender.id}`), 409, 'sending_state_conflict');
      await h.ctx.db.execute(sql`update email_messages set state = 'canceled'`);
      await ok(call('DELETE', `/senders/${sender.id}`));
      const [sample] = await h.ctx.db.select().from(emailSenders).where(eq(emailSenders.sample, true));
      await refused(call('PATCH', `/senders/${sample!.id}`, { fromAddress: 'a@mail.example.com' }), 400, 'validation_failed');
    });
  });

  describe('the diagnostic message (EM-205)', () => {
    it('leaves through the connection named, whatever the streams use, to a member of the project, and shows both answers', async () => {
      const { connectionId } = await connectFake(h.ctx, id, { streams: [] });
      const { messageId } = await ok(call('POST', `/connections/${connectionId}/diagnostic`, {}), 202);
      await refused(call('POST', `/connections/${connectionId}/diagnostic`, { email: 'stranger@example.com' }), 400, 'validation_failed');
      await deliver(h.ctx);
      expect(fake.accepted).toMatchObject([{ to: { address: 'admin@inlet.test' }, from: { address: 'hello@mail.example.com' }, text: expect.stringContaining('Fake account') }]);
      expect(await ok(call('GET', `/messages/${messageId}`))).toMatchObject({ state: 'accepted', sendingKind: 'diagnostic', connectionId, events: [{ type: 'accepted' }] });
      // On the test connection too, which every database has.
      const test = await testConnection();
      await ok(call('POST', `/connections/${test.id}/diagnostic`, {}), 202);
      // It waits for its own connection, and never takes another (EM-204).
      const held = await ok(call('POST', `/connections/${connectionId}/diagnostic`, {}), 202);
      await ok(call('POST', `/connections/${connectionId}/pause`));
      await deliver(h.ctx);
      expect((await ok(call('GET', `/messages/${held.messageId}`))).waitingFor).toMatchObject({ reason: 'connection' });
      await refused(call('POST', `/connections/${connectionId}/diagnostic`, {}), 409, 'connection_not_ready');
    });
  });

  describe('pre-flight (EM-440)', () => {
    const content = { en: { format: 'blocks', subject: 'News', preheader: 'p', markdown: 'Something new to read, for once.' } };
    const run = async (more: object = {}) => {
      const { sendable, checks } = await ok(call('POST', '/preflight', { content, kind: 'marketing', ...more }));
      return { sendable, ...Object.fromEntries(checks.slice(0, 4).map((one: { check: string; status: string; findings: { message: string }[] }) => [one.check, `${one.status}${one.findings.map(({ message }) => ` | ${message}`).join('')}`])) } as Record<string, string | boolean>;
    };

    it('adds the connection, the public address, the domain and the sender to the checks of the content', async () => {
      const onTest = await run();
      expect(onTest).toMatchObject({ sendable: false, domain: 'pass' });
      expect([onTest.connection, onTest.public_address, onTest.sender]).toEqual([expect.stringMatching(/^warning.*test connection/), expect.stringMatching(/^warning.*https/), expect.stringMatching(/^failure.*postal address/)]);
      const { connectionId } = await connectFake(h.ctx, id);
      expect(await run()).toMatchObject({ sendable: false, connection: 'pass', public_address: expect.stringMatching(/^failure/), domain: 'pass', sender: 'pass' });
      expect(await run({ kind: 'transactional' })).toMatchObject({ sendable: true, public_address: 'pass' });
      await h.ctx.db.execute(sql`update email_databases set link_domain = 'mail.example.com', link_domain_verified_at = now()`);
      expect(await run()).toMatchObject({ sendable: true, public_address: 'pass' });
      await h.ctx.db.execute(sql`update email_domains set state = 'failed'`);
      await h.ctx.db.update(emailConnections).set({ state: 'limited', stateReasons: [{ code: 'sandbox', message: 'In the sandbox.' }], capabilities: fake.use({ tracking: { control: 'domain', state: 'on' }, daily: { messages: 10, window: 'utc_day' } }).capabilities }).where(eq(emailConnections.id, connectionId));
      const bad = await run({ recipients: 100 });
      expect(bad.sendable).toBe(false);
      expect(bad.connection).toMatch(/^failure \| In the sandbox\. \| .*unsubscribe links.* \| 9 messages are left today/);
      expect(bad.domain).toMatch(/^failure.*not verified/);
      await h.ctx.db.update(emailConnections).set({ state: 'failing' }).where(eq(emailConnections.id, connectionId));
      expect((await run({ kind: 'transactional' })).connection).toMatch(/^failure/);
    });
  });

  it('a stored credential appears in no answer, activity entry or incident (section 6)', async () => {
    fake.answer = ({ messages }) => every(messages, { outcome: 'pause', scope: 'connection', code: 'credential', diagnostic: 'The key was refused', until: null });
    const { id: one } = await add();
    await call('PATCH', `/connections/${one}`, { settings: { apiKey: API_KEY, signingSecret: SIGNING } });
    for (const path of ['/connections', `/connections/${one}`, '/activity', '/providers', '']) await call('GET', path);
    expect(answers.length).toBeGreaterThan(50);
    for (const answer of answers) for (const secret of [API_KEY, SIGNING, 'another-key-0123456789', 'a-signing-secret-of-the-fake-provider']) expect(answer).not.toContain(secret);
    const incidents = JSON.stringify(await h.ctx.db.select().from(emailIncidents));
    expect(incidents).not.toContain(API_KEY);
  });
});
