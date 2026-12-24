import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailDomains, emailIncidents, emailOptOuts, emailSuppressions } from '../../src/db/schema.js';
import { checkDueDomains } from '../../src/services/email/domains.js';
import { ProviderRefusal, type DnsRecord, type DomainOperations, type ProviderDomain } from '../../src/services/email/providers/contract.js';
import { asAdmin, createCredential, createProject, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { FakeDns } from '../setup/fake-dns.js';
import { every, installFakeProvider, signFakeEvent, type FakeEvent, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { connectFake, countersAndTruth, deliver, FAKE_SECRET, marketingVersion, messagesOf, settleEvents, stageBulk, stateCounts } from '../setup/mail.js';

/** Sending domains (EM-240 to EM-244), the pause of EM-264 and the inspector (EM-273), through the API. */

const KEY = generateKeyPairSync('rsa', { modulusLength: 2_048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

/** The domains of one account. */
class Account {
  domains = new Map<string, ProviderDomain>();
  calls: string[] = [];
  mayManage = true;
  answers = true;
  records = (name: string): DnsRecord[] => [{ type: 'TXT', name: `s1._domainkey.${name}`, value: `p=${KEY}`, purpose: 'DKIM', verified: null }];
  put(name: string, state: ProviderDomain['state'] = 'pending', reason: string | null = null): ProviderDomain {
    const domain = { name, providerId: `id-${name}`, state, reason, records: this.records(name) };
    this.domains.set(name, domain);
    return domain;
  }
  private does<T>(what: string, work: () => T): Promise<T> {
    this.calls.push(what);
    if (!this.answers) return Promise.reject(new DOMException('late', 'TimeoutError'));
    if (!this.mayManage) return Promise.reject(new ProviderRefusal('This key may only send.', true));
    return Promise.resolve().then(work);
  }
  operations: DomainOperations = {
    list: () => this.does('list', () => [...this.domains.values()].map((one) => ({ ...one, records: [] }))),
    create: (name) => this.does(`create ${name}`, () => {
      if (name.startsWith('refused')) throw new ProviderRefusal('That domain is not allowed.');
      return this.put(name);
    }),
    read: ({ name }) => this.does(`read ${name}`, () => this.domains.get(name) ?? null),
    verify: ({ name }) => this.does(`verify ${name}`, () => this.domains.get(name) ?? null),
    setReturnPath: ({ name }, host) => this.does(`path ${host}`, () => {
      const domain = this.domains.get(name)!;
      domain.records = [...this.records(name), ...(host === null ? [] : [{ type: 'MX', name: host, value: 'in.provider.net', priority: 10, purpose: 'Return path', role: 'return_path' as const, verified: false }])];
      return domain;
    }),
  };
}

describe('sending domains', () => {
  let h: Harness;
  let id: string;
  let projectId: string;
  let key: string;
  let fake: FakeProvider;
  let account: Account;
  let dns: FakeDns;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  afterEach(() => dns.stop());
  beforeEach(async () => {
    await h.reset();
    dns = await new FakeDns().start();
    dns.set('example.com', { SOA: true });
    fake = installFakeProvider();
    account = new Account();
    fake.domains = account.operations;
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    key = (await createCredential(h, projectId, 'secret')).secret;
  });

  type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  type Answer = { statusCode: number; body: string; json: () => any };
  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const byKey = (method: Method, path: string, body?: unknown) => withKey(h.app, key, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (answer: Promise<Answer>, status = 200) => {
    const response = await answer;
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  const refused = async (answer: Promise<Answer>, status: number, code: string) => {
    const response = await answer;
    expect([response.statusCode, response.json().error?.code], response.body).toEqual([status, code]);
    return response.json().error as { message: string };
  };
  const connect = async () => (await ok(call('POST', '/connections', { name: 'Main', provider: 'fake', settings: { apiKey: 'fake-api-key-0123456789' } }), 201)).id as string;
  const row = async (name = 'mail.example.com') => (await h.ctx.db.select().from(emailDomains).where(eq(emailDomains.name, name)))[0]!;
  const incidents = async () => (await h.ctx.db.select().from(emailIncidents).orderBy(emailIncidents.openedAt)).map(({ figures, closedAt }) => `${String(figures.about)} ${closedAt ? 'over' : 'open'}`);
  /** So much time goes by, and the worker looks. */
  const later = async (seconds: number) => {
    await h.ctx.db.execute(sql`update email_domains set next_check_at = next_check_at - make_interval(secs => ${seconds}), last_check_at = last_check_at - make_interval(secs => ${seconds})`);
    account.calls = [];
    await checkDueDomains(h.ctx);
    return account.calls.filter((one) => /^(read|verify)/.test(one)).length;
  };
  const rightRecords = (name = 'mail.example.com') => dns.set(`s1._domainkey.${name}`, { TXT: [`p=${KEY}`] }).set(`_dmarc.${name}`, { TXT: ['v=DMARC1; p=none'] });

  describe('adding (EM-240)', () => {
    it('creates it at the provider and answers its records, their names whole and relative', async () => {
      const connectionId = await connect();
      const checks: (readonly string[] | undefined)[] = [];
      const check = fake.check;
      fake.check = () => (checks.push([]), check());
      const added = await ok(byKey('POST', '/domains', { connectionId, domain: ' Mail.Example.COM. ' }), 201);
      expect(added).toMatchObject({
        id: expect.stringMatching(/^edm_/), connectionId, name: 'mail.example.com', state: 'pending', readyForBulk: false, howToVerify: null, returnPath: null, suggestedReturnPath: 'bounce.mail.example.com', paused: null,
        records: [{ type: 'TXT', name: 's1._domainkey.mail.example.com', relativeName: 's1._domainkey.mail', value: `p=${KEY}`, priority: null, purpose: 'DKIM', verified: null }],
        dns: { zone: 'example.com', proposedDmarc: { type: 'TXT', name: '_dmarc.mail.example.com', relativeName: '_dmarc.mail', value: 'v=DMARC1; p=none' } },
      });
      expect(account.calls).toEqual(['read mail.example.com', 'create mail.example.com']);
      // The tracking of its domains is read with the connection.
      expect(checks).toHaveLength(1);
      expect((await ok(call('GET', '/domains'))).domains).toHaveLength(1);
      expect((await h.ctx.db.select().from(emailActivity)).map(({ kind }) => kind)).toContain('domain_added');
      // Again: looked at, not made twice.
      expect((await ok(call('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 201)).id).toBe(added.id);
      expect(await h.ctx.db.$count(emailDomains)).toBe(1);
    });

    it('brings in what the account has, and lists it', async () => {
      const connectionId = await connect();
      account.put('b.example.com', 'verified');
      account.put('a.example.com', 'verified');
      expect(await ok(call('POST', '/domains', { connectionId, domain: 'b.example.com' }), 201)).toMatchObject({ state: 'verified', verifiedAt: expect.any(String) });
      expect(account.calls).toEqual(['read b.example.com']);
      expect(await ok(byKey('GET', `/connections/${connectionId}/domains`))).toEqual({ howToVerify: null, domains: [{ name: 'a.example.com', state: 'verified', added: false }, { name: 'b.example.com', state: 'verified', added: true }] });
    });

    it('refuses what is no domain, the test connection, and what the provider refuses', async () => {
      const connectionId = await connect();
      for (const domain of ['ada@example.com', 'https://example.com', 'example', '10.0.0.1', 'a b.example']) await refused(call('POST', '/domains', { connectionId, domain }), 400, 'validation_failed');
      const test = (await ok(call('GET', '/connections'))).connections.find((one: { test: boolean }) => one.test);
      await refused(call('POST', '/domains', { connectionId: test.id, domain: 'mail.example.com' }), 400, 'validation_failed');
      expect((await refused(call('POST', '/domains', { connectionId, domain: 'refused.example.com' }), 502, 'provider_refused')).message).toContain('not allowed');
      account.answers = false;
      await refused(call('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 502, 'provider_refused');
      expect(await h.ctx.db.$count(emailDomains)).toBe(0);
      await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name) select 'edm_' || i, ${id}, ${connectionId}, 'd' || i || '.example' from generate_series(1, 100) i`);
      await refused(call('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 409, 'email_limit_reached');
    });

    it('offers a return path under the domain (EM-287)', async () => {
      const { id: domain } = await ok(call('POST', '/domains', { connectionId: await connect(), domain: 'mail.example.com' }), 201);
      await refused(call('PUT', `/domains/${domain}/return-path`, { host: 'bounce.example.com' }), 400, 'validation_failed');
      expect(await ok(call('PUT', `/domains/${domain}/return-path`, { host: 'bounce.mail.example.com' }))).toMatchObject({ returnPath: 'bounce.mail.example.com', suggestedReturnPath: null, records: [{}, { type: 'MX', relativeName: 'bounce.mail', priority: 10 }] });
      expect(await ok(call('PUT', `/domains/${domain}/return-path`, { host: null }))).toMatchObject({ returnPath: null });
    });

    it('counts as found the SPF record a provider says nothing of, once public DNS has it right (EM-241, EM-242)', async () => {
      // As Amazon SES, which says of its MX record whether it found it, and nothing of the other.
      account.records = (name) => [{ type: 'TXT', name: `bounce.${name}`, value: 'v=spf1 include:spf.provider.net ~all', purpose: 'SPF of the return path', role: 'return_path', verified: null }];
      const { id: one, records } = (await call('POST', '/domains', { connectionId: await connect(), domain: 'mail.example.com' })).json();
      expect(records).toMatchObject([{ verified: null }]);
      dns.set('spf.provider.net', { TXT: ['v=spf1 ip4:192.0.2.0/24 -all'] });
      // With another sender beside it, as a domain that others write from.
      dns.set('bounce.mail.example.com', { TXT: ['v=spf1 include:spf.provider.net ip4:198.51.100.7 ~all'] });
      await h.ctx.db.execute(sql`update email_domains set last_check_at = now() - interval '1 minute'`);
      const checked = (await call('POST', `/domains/${one}/check`)).json();
      expect(checked.dns.findings.find(({ check }: { check: string }) => check === 'spf')).toMatchObject({ status: 'pass', name: 'bounce.mail.example.com' });
      expect(checked.records).toMatchObject([{ verified: true }]);
    });
  });

  it('without permission it is recorded with how to verify it, its public records are checked, and the first message taken proves it (EM-244)', async () => {
    const connectionId = await connect();
    account.mayManage = false;
    rightRecords();
    expect(await ok(call('GET', `/connections/${connectionId}/domains`))).toEqual({ domains: [], howToVerify: 'This key may only send. Verify it at the fake provider.' });
    const added = await ok(call('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 201);
    expect(added).toMatchObject({ state: 'pending', reason: 'This key may only send.', howToVerify: 'Verify it at the fake provider.', records: [], suggestedReturnPath: null });
    expect(added.dns.findings.find(({ check }: { check: string }) => check === 'dmarc').status).toBe('pass');
    expect(added.dns.findings.find(({ check }: { check: string }) => check === 'dkim').status).toBe('unknown');
    await ok(call('POST', '/senders', { label: 'Shop', fromName: 'Shop', fromAddress: 'hi@mail.example.com' }), 201);
    await ok(call('POST', `/connections/${connectionId}/diagnostic`, {}), 202);
    await deliver(h.ctx);
    expect(await ok(call('GET', `/domains/${added.id}`))).toMatchObject({ state: 'verified', howToVerify: null });
    // A check that may still not ask leaves it so.
    expect(await later(90_000)).toBe(1);
    expect((await row()).state).toBe('verified');
    // A better key says more.
    account.mayManage = true;
    account.put('mail.example.com', 'verified');
    await later(90_000);
    expect(await row()).toMatchObject({ providerId: 'id-mail.example.com', state: 'verified', reason: null });
  });

  describe('checking (EM-241)', () => {
    it('waits a minute, then twice as long each time, up to six hours, and a day once it is verified', async () => {
      const connectionId = await connect();
      const { id: domain } = await ok(call('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 201);
      expect(await later(59)).toBe(0);
      const waits: number[] = [];
      for (let n = 0; n < 12; n += 1) {
        const { nextCheckAt, lastCheckAt } = await row();
        waits.push(Math.round((nextCheckAt.getTime() - lastCheckAt!.getTime()) / 1_000));
        expect(await later(waits.at(-1)!)).toBe(1);
      }
      expect(waits).toEqual([60, 120, 240, 480, 960, 1_920, 3_840, 7_680, 15_360, 21_600, 21_600, 21_600]);
      // On demand the provider is asked at once, and the intervals begin again.
      await h.ctx.db.execute(sql`update email_domains set last_check_at = null`);
      expect((await ok(byKey('POST', `/domains/${domain}/check`))).state).toBe('pending');
      expect((await row()).checkInterval).toBe(60);
      account.put('mail.example.com', 'verified');
      expect(await later(60)).toBe(1);
      expect(await row()).toMatchObject({ state: 'verified', checkInterval: null, verifiedAt: expect.any(Date) });
      expect(await later(23 * 3_600)).toBe(0);
      expect(await later(3_600)).toBe(1);
      expect(account.calls).toContain('read mail.example.com');
      expect(await incidents()).toEqual([]);
    });

    it('a verified domain that stops verifying opens an incident, closed when it returns; no answer opens none', async () => {
      const connectionId = await connect();
      account.put('mail.example.com', 'verified');
      await ok(call('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 201);
      account.answers = false;
      await later(90_000);
      expect([(await row()).state, await incidents()]).toEqual(['verified', []]);
      account.answers = true;
      account.put('mail.example.com', 'partial', 'The DKIM records are gone.');
      await later(3_600);
      expect(await h.ctx.db.select().from(emailIncidents)).toMatchObject([{ kind: 'domain', closedAt: null, figures: { domain: 'mail.example.com', about: 'verification', message: 'The DKIM records are gone.' } }]);
      await later(60);
      expect(await incidents()).toEqual(['verification open']);
      account.put('mail.example.com', 'verified');
      await later(200);
      expect(await incidents()).toEqual(['verification over']);
      // Gone from the account.
      account.domains.clear();
      await later(90_000);
      expect(await row()).toMatchObject({ state: 'failed', reason: expect.stringContaining('no longer has') });
      expect(await incidents()).toEqual(['verification over', 'verification open']);
    });

    it('one that was refused by the provider sends again as soon as it is verified again', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      account.put('mail.example.com', 'failed', 'Not found');
      fake.answer = ({ messages }) => every(messages, { outcome: 'pause', scope: 'domain', code: 'domain_not_verified', diagnostic: 'Not verified', until: null });
      await ok(call('POST', '/messages', { to: 'a@example.com', content: { en: { format: 'text', subject: 's', preheader: '', text: 't' } } }), 202);
      await deliver(h.ctx);
      expect((await ok(call('GET', `/domains?connectionId=${connectionId}`))).domains[0].paused).toMatchObject({ streams: 'all', until: expect.any(String) });
      // The provider that refuses is asked at once what is wrong.
      expect(await later(0)).toBe(1);
      expect([(await row()).state, await incidents()]).toEqual(['failed', ['sending open', 'verification open']]);
      fake.answer = () => undefined;
      account.put('mail.example.com', 'verified');
      await later(60);
      expect((await incidents()).sort()).toEqual(['sending over', 'verification over']);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 1 });
    });
  });

  it('is deleted here alone, and not while something sends with it (EM-006)', async () => {
    const { connectionId, senderId } = await connectFake(h.ctx, id, { streams: ['transactional'] });
    const { id: domain } = await row();
    expect((await refused(call('DELETE', `/domains/${domain}`), 409, 'sending_state_conflict')).message).toContain('transactional stream');
    const test = (await ok(call('GET', '/connections'))).connections.find((one: { test: boolean }) => one.test);
    const [sample] = (await ok(call('GET', '/senders'))).senders.filter((one: { sample: boolean }) => one.sample);
    await ok(call('PUT', '/streams/transactional', { connectionId: test.id, defaultSenderId: sample.id }));
    expect((await refused(call('DELETE', `/domains/${domain}`), 409, 'sending_state_conflict')).message).toContain('Harbour');
    await ok(call('DELETE', `/senders/${senderId}`));
    await h.ctx.db.execute(sql`insert into email_incidents (id, email_database_id, kind, subject) values ('inc_1', ${id}, 'domain', ${`${connectionId} mail.example.com verification`})`);
    expect(await ok(byKey('DELETE', `/domains/${domain}`))).toEqual({ deleted: true, remainsAtProvider: [{ kind: 'domain', name: 'mail.example.com' }] });
    expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).toBeInstanceOf(Date);
    expect(account.calls).toEqual([]);
    await refused(call('GET', `/domains/${domain}`), 404, 'not_found');
  });

  describe('refused for its authentication (EM-264)', () => {
    const WORDS = '550 5.7.515 Access denied, sending domain mail.example.com does not meet the required authentication level';
    const content = { en: { format: 'text', subject: 's', preheader: '', text: 'x' } };
    let connectionId: string;
    let senderId: string;
    let n = 0;
    const post = async (events: FakeEvent[]) => {
      const body = JSON.stringify(events.map((event) => ({ id: `evt-${(n += 1)}`, ...event })));
      const answer = await h.app.inject({ method: 'POST', url: `/v1/email-provider-events/${connectionId}`, headers: { 'content-type': 'application/json', ...signFakeEvent(FAKE_SECRET, body) }, payload: body });
      expect(answer.statusCode, answer.body).toBeLessThan(300);
      await settleEvents(h.ctx);
    };
    const receiptTo = async (to: string) => {
      const { id: message } = await ok(call('POST', '/messages', { to, content }), 202);
      await deliver(h.ctx);
      return message as string;
    };
    const refusedBy = async (...receivers: string[]) => {
      const events: FakeEvent[] = [];
      for (const receiver of receivers) events.push({ type: 'bounced', bounceClass: 'hard', reference: await receiptTo(`p${(n += 1)}@${receiver}`), diagnostic: WORDS });
      await post(events);
    };
    beforeEach(async () => {
      ({ connectionId, senderId } = await connectFake(h.ctx, id));
      account.put('mail.example.com', 'verified');
    });

    it('by one small receiver: an incident, nobody suppressed, nothing stopped', async () => {
      await refusedBy('small.example');
      expect(await incidents()).toEqual(['authentication open']);
      expect(await row()).toMatchObject({ pausedAt: null, bulkPausedAt: null });
      expect([await h.ctx.db.$count(emailSuppressions), await h.ctx.db.$count(emailOptOuts)]).toEqual([0, 0]);
      expect((await messagesOf(h.ctx, id))[0]).toMatchObject({ state: 'failed', stateReason: 'authentication' });
      // Its records are looked at, and once they are right it is over.
      rightRecords();
      await later(0);
      expect(await incidents()).toEqual(['authentication over']);
    });

    it('by a large mailbox provider: marketing and service wait, and receipts go on', async () => {
      await refusedBy('outlook.com');
      expect(await incidents()).toEqual(['authentication_pause open']);
      const version = await marketingVersion(h.ctx, id, senderId);
      await stageBulk(h.ctx, id, 'mail.example.com', version, 3);
      const sent = await receiptTo('b@example.com');
      const messages = await messagesOf(h.ctx, id);
      expect(messages.find((one) => one.id === sent)!.state).toBe('accepted');
      expect(messages.filter(({ stream }) => stream === 'marketing').map(({ state }) => state)).toEqual(['queued', 'queued', 'queued']);
      const waiting = messages.find(({ stream }) => stream === 'marketing')!;
      expect((await ok(call('GET', `/messages/${waiting.id}`))).waitingFor).toEqual({ reason: 'domain', until: null });
      const { id: domain, paused } = (await ok(call('GET', '/domains'))).domains[0];
      expect(paused).toMatchObject({ streams: 'marketing_and_service', until: null });
      const preflight = async (kind: string) => (await ok(call('POST', '/preflight', { kind, content }))).checks.find(({ check }: { check: string }) => check === 'domain');
      expect((await preflight('marketing')).status).toBe('failure');
      expect((await preflight('transactional')).status).toBe('warning');
      // A check that finds the records wrong leaves it so, and one that finds them right ends it.
      expect((await ok(call('POST', `/domains/${domain}/check`))).paused).not.toBeNull();
      rightRecords();
      await h.ctx.db.execute(sql`update email_domains set last_check_at = null`);
      expect(await ok(call('POST', `/domains/${domain}/check`))).toMatchObject({ paused: null, readyForBulk: true });
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ failed: 1, accepted: 4 });
      expect(await incidents()).toEqual(['authentication_pause over']);
      expect((await h.ctx.db.select().from(emailActivity)).map(({ kind }) => kind).filter((kind) => kind.startsWith('domain'))).toEqual(['domain_paused', 'domain_resumed']);
    });

    it('by three receivers within an hour, and not by three over a day', async () => {
      await refusedBy('one.example', 'one.example', 'two.example');
      expect((await row()).bulkPausedAt).toBeNull();
      await h.ctx.db.execute(sql`update email_messages set state_at = now() - interval '2 hours'`);
      await refusedBy('three.example');
      expect((await row()).bulkPausedAt).toBeNull();
      await refusedBy('four.example');
      expect((await row()).bulkPausedAt).toBeNull();
      await refusedBy('five.example');
      expect((await row()).bulkPausedAt).toBeInstanceOf(Date);
      // One trouble at a time: the graver one takes the place of the other.
      expect((await incidents()).sort()).toEqual(['authentication over', 'authentication_pause open']);
    });

    it('counts receivers and not the names one of them has, so that nobody is three', async () => {
      await refusedBy('a.evil.example', 'b.evil.example', 'c.evil.example', 'evil.example', 'x.y.evil.example');
      expect([(await row()).bulkPausedAt, await incidents()]).toEqual([null, ['authentication open']]);
      await refusedBy('one.co.uk');
      expect((await row()).bulkPausedAt).toBeNull();
      await refusedBy('mail.two.co.uk');
      expect((await row()).bulkPausedAt).toBeInstanceOf(Date);
    });

    it('is not believed of a message that was delivered: whoever got it may forge its bounce', async () => {
      const message = await receiptTo('mallory@gmail.com');
      await post([{ type: 'delivered', reference: message }]);
      await post([{ type: 'bounced', bounceClass: 'hard', reference: message, diagnostic: '550-5.7.26 This email has been blocked because the sender is unauthenticated.' }]);
      expect([(await row()).bulkPausedAt, await incidents(), await stateCounts(h.ctx, id)]).toEqual([null, [], { delivered: 1 }]);
      expect(await h.ctx.db.$count(emailSuppressions)).toBe(0);
    });

    it('moves the count of failed messages, and neither bounces nor what the guard reads', async () => {
      await refusedBy('outlook.com', 'one.example');
      const { counted, truth } = await countersAndTruth(h.ctx, id);
      expect(counted).toEqual(truth);
      const names = Object.keys(counted).map((key) => key.split(' ')[1]);
      expect(names).toContain('failed');
      expect(names.filter((name) => /bounce|suppress/i.test(name!))).toEqual([]);
    });

    it('a person resumes it, and what was refused before does not pause it again', async () => {
      await refusedBy('one.example', 'two.example', 'three.example');
      const { id: domain, bulkPausedAt } = await row();
      expect(bulkPausedAt).toBeInstanceOf(Date);
      await refused(byKey('POST', `/domains/${domain}/resume`), 403, 'insufficient_scope');
      expect((await ok(call('POST', `/domains/${domain}/resume`))).paused).toBeNull();
      await refusedBy('four.example');
      expect((await row()).bulkPausedAt).toBeNull();
      await refusedBy('gmail.com');
      expect((await row()).bulkPausedAt).toBeInstanceOf(Date);
    });

    it('with records that were right all along it is believed an hour later, not at once', async () => {
      rightRecords();
      await later(90_000);
      expect((await row()).dnsFindings?.readyForBulk).toBe(true);
      await refusedBy('outlook.com');
      expect(await later(3_500)).toBe(0);
      expect((await row()).bulkPausedAt).toBeInstanceOf(Date);
      expect(await later(120)).toBe(1);
      expect((await row()).bulkPausedAt).toBeNull();
    });

    it('a key cannot end by a check what it may not resume: records that were right all along say nothing new (7.2)', async () => {
      const mayBeAskedAgain = () => h.ctx.db.execute(sql`update email_domains set last_check_at = null`);
      rightRecords();
      await later(90_000);
      await refusedBy('outlook.com');
      const { id: domain, nextCheckAt } = await row();
      await mayBeAskedAgain();
      expect((await ok(byKey('POST', `/domains/${domain}/check`))).paused).not.toBeNull();
      expect((await ok(byKey('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 201)).paused).not.toBeNull();
      expect((await row()).nextCheckAt).toEqual(nextCheckAt);
      await mayBeAskedAgain();
      expect((await ok(call('POST', `/domains/${domain}/check`))).paused).toBeNull();
      // Records that were wrong and are corrected do say something.
      dns.zone.delete('_dmarc.mail.example.com');
      await later(90_000);
      await refusedBy('gmail.com');
      rightRecords();
      await mayBeAskedAgain();
      expect((await ok(byKey('POST', `/domains/${domain}/check`))).paused).toBeNull();
    });

    it('with right records waits twice as long each time it comes back, up to a day, so that nobody is told every hour', async () => {
      rightRecords();
      await later(90_000);
      const lasted = async () => {
        await refusedBy('outlook.com');
        const { nextCheckAt, bulkPausedAt } = await row();
        expect(bulkPausedAt).toBeInstanceOf(Date);
        await later(90_000);
        expect((await row()).bulkPausedAt).toBeNull();
        return Math.round((nextCheckAt.getTime() - bulkPausedAt!.getTime()) / 3_600_000);
      };
      const hours: number[] = [];
      for (let n = 0; n < 6; n += 1) hours.push(await lasted());
      expect(hours).toEqual([1, 2, 4, 8, 16, 24]);
      // A week of peace, and it is new again.
      await h.ctx.db.execute(sql`update email_incidents set closed_at = closed_at - interval '8 days', opened_at = opened_at - interval '8 days'`);
      expect(await lasted()).toBe(1);
    });

    it('one small receiver that refuses every receipt opens one incident at a time, which lasts longer each time and never keeps the domain from its check', async () => {
      rightRecords();
      await later(90_000);
      // Its daily check comes in five minutes: too soon to say that it is over.
      await h.ctx.db.execute(sql`update email_domains set next_check_at = now() + interval '5 minutes'`);
      await refusedBy('small.example');
      expect(await later(600)).toBe(0);
      expect(await incidents()).toEqual(['authentication open']);
      for (let n = 0; n < 5; n += 1) await refusedBy('small.example');
      const { nextCheckAt } = await row();
      expect((nextCheckAt.getTime() - Date.now()) / 60_000).toBeLessThan(51);
      expect(await later(3_600)).toBe(1);
      expect(await incidents()).toEqual(['authentication over']);
      await refusedBy('small.example');
      expect(await later(3_700)).toBe(0);
      expect(await later(3_700)).toBe(1);
      expect(await incidents()).toEqual(['authentication over', 'authentication over']);
      expect((await row()).bulkPausedAt).toBeNull();
    });
  });

  it('no DMARC warns below 1,000 recipients and refuses from there (EM-243)', async () => {
    await connectFake(h.ctx, id);
    const domain = async (recipients: number) => (await ok(call('POST', '/preflight', { kind: 'marketing', recipients, content: { en: { format: 'text', subject: 's', preheader: '', text: 'x' } } }))).checks.find(({ check }: { check: string }) => check === 'domain').status;
    expect(await domain(5_000)).toBe('pass');
    account.put('mail.example.com', 'verified');
    await later(0);
    expect([await domain(999), await domain(1_000)]).toEqual(['warning', 'failure']);
    dns.zone.set('_dmarc.mail.example.com', 'broken');
    await later(90_000);
    expect(await domain(1_000)).toBe('pass');
    rightRecords();
    dns.zone.set('_dmarc.mail.example.com', { TXT: ['v=DMARC1; p=none', 'v=DMARC1; p=reject'] });
    await later(90_000);
    expect([await domain(999), await domain(1_000)]).toEqual(['warning', 'failure']);
  });

  it('inspects any domain, and one of its own by what its provider asked for (EM-273)', async () => {
    const connectionId = await connect();
    await ok(call('POST', '/domains', { connectionId, domain: 'mail.example.com' }), 201);
    rightRecords();
    expect(await ok(byKey('POST', '/inspect-domain', { domain: 'mail.example.com' }))).toMatchObject({ score: 75, readyForBulk: true, findings: { length: 5 } });
    dns.set('other.example', { TXT: ['v=spf1 -all'] }).set('s1._domainkey.other.example', { TXT: [`p=${KEY}`] });
    // The selectors of its connection are tried.
    expect(await ok(call('POST', '/inspect-domain', { domain: 'Other.Example' }))).toMatchObject({ domain: 'other.example', score: 55, findings: { length: 4 }, proposedDmarc: { name: '_dmarc.other.example' } });
    dns.set('s9._domainkey.other.example', { TXT: [`p=${KEY}`] });
    expect((await ok(call('POST', '/inspect-domain', { domain: 'other.example', selectors: ['s9'], connectionId }))).findings.find(({ check }: { check: string }) => check === 'dkim').message).toContain('s9');
    // Names of a private network, or addresses: nobody learns what this server can see of them.
    dns.set('corp.internal', { SOA: true }).set('db.corp.internal', { TXT: ['v=spf1 -all'] });
    dns.asked = [];
    for (const domain of ['localhost', 'db.corp.internal', 'printer.local', '10.0.0.1', '1.0.0.10.in-addr.arpa', '[::1]', '2130706433', '0x7f.1', 'metadata.google.internal.', 'DB.Corp.Internal']) await refused(call('POST', '/inspect-domain', { domain }), 400, 'validation_failed');
    expect(dns.asked).toEqual([]);
    for (const body of [{ domain: 'nonsense' }, { domain: 'a.example', selectors: ['a b'] }, { domain: 'a.example', selectors: Array(11).fill('s') }]) await refused(call('POST', '/inspect-domain', body), 400, 'validation_failed');
    await refused(call('POST', '/inspect-domain', { domain: 'a.example', connectionId: 'ecn_nobody' }), 404, 'not_found');
  });

  it('a provider that does not answer is asked three times in a pass, not once for each of its domains', async () => {
    const connectionId = await connect();
    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state, verified_at) select 'edm_' || i, ${id}, ${connectionId}, 'd' || i || '.example.com', case when i % 2 = 0 then 'verified' else 'pending' end::inlet_email_domain_state, now() from generate_series(1, 40) i`);
    account.answers = false;
    expect(await later(0)).toBe(3);
    const rows = await h.ctx.db.select().from(emailDomains);
    // Each has its public records read, and is asked about again later.
    expect(rows.every(({ dnsFindings, nextCheckAt }) => dnsFindings !== null && nextCheckAt.getTime() > Date.now() + 50_000)).toBe(true);
    expect(rows.filter(({ state }) => state === 'verified')).toHaveLength(20);
    expect(await incidents()).toEqual([]);
    account.answers = true;
    expect(await later(3_600)).toBe(40);
  });

  it('two email databases on one account each have their own domains and pauses', async () => {
    await connectFake(h.ctx, id);
    const other = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Other' })).json().id;
    await connectFake(h.ctx, other);
    account.put('mail.example.com', 'verified');
    const [mine] = (await ok(call('GET', '/domains'))).domains;
    const [theirs] = (await asAdmin(h, 'GET', `/v1/email-databases/${other}/domains`)).json().domains;
    expect(theirs.id).not.toBe(mine.id);
    await refused(call('GET', `/domains/${theirs.id}`), 404, 'not_found');
    await refused(call('POST', `/domains/${theirs.id}/check`), 404, 'not_found');
    await refused(call('DELETE', `/domains/${theirs.id}`), 404, 'not_found');
    await h.ctx.db.execute(sql`update email_domains set bulk_paused_at = now() where id = ${mine.id}`);
    expect((await asAdmin(h, 'GET', `/v1/email-databases/${other}/domains`)).json().domains[0].paused).toBeNull();
  });

  it('answers every route as section 7.2 says, for each role and credential', async () => {
    const { connectionId } = await connectFake(h.ctx, id);
    account.put('mail.example.com', 'verified');
    const { id: domain } = await row();
    const who: Record<string, Record<string, string>> = { nobody: {}, publishable: { authorization: `Bearer ${(await createCredential(h, projectId, 'publishable')).secret}` } };
    who.stranger = { authorization: `Bearer ${(await createCredential(h, await createProject(h, 'Strangers'), 'secret')).secret}` };
    who.key = { authorization: `Bearer ${key}` };
    for (const role of ['viewer', 'creator', 'admin']) {
      const { token } = await ok(call('POST', '/invitations', { role }), 201);
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: `${role}@example.com`, password: 'a-long-enough-password' } });
      who[role] = { cookie: await signIn(h.app, `${role}@example.com`, 'a-long-enough-password') };
    }
    const routes: [string, Method, string, unknown?][] = [
      ['vkca', 'GET', '/domains'], ['vkca', 'GET', `/domains/${domain}`], ['-kca', 'POST', '/domains', { connectionId, domain: 'x.example.com' }], ['-kca', 'GET', `/connections/${connectionId}/domains`], ['-kca', 'POST', `/domains/${domain}/check`],
      ['-kca', 'PUT', `/domains/${domain}/return-path`, { host: null }], ['--ca', 'POST', `/domains/${domain}/resume`], ['-kca', 'DELETE', `/domains/${domain}`], ['vkca', 'POST', '/inspect-domain', { domain: 'x.example.com' }],
      ['vkca', 'GET', '/link-domain'], ['---a', 'PUT', '/link-domain', { domain: null }], ['---a', 'POST', '/link-domain/check'], ['-kca', 'POST', `/connections/${connectionId}/import-suppressions`],
    ];
    for (const [allowed, method, path, body] of routes) {
      const status = async (headers: Record<string, string>) => (await h.app.inject({ method, url: `/v1/email-databases/${id}${path}`, headers, ...(body === undefined ? {} : { payload: body as object }) })).statusCode;
      expect([await status(who.nobody!), await status(who.publishable!), await status(who.stranger!)], `${method} ${path}`).toEqual([401, 403, 404]);
      let seen = '';
      for (const role of ['viewer', 'key', 'creator', 'admin']) seen += (await status(who[role]!)) === 403 ? '-' : role[0];
      expect(seen, `${method} ${path}`).toBe(allowed);
    }
  });
});
