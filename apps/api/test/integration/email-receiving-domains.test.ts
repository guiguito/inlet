import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailConnections, emailIncidents, emailReceivingDomains, notificationDeliveries } from '../../src/db/schema.js';
import { checkDueReceivingDomains } from '../../src/services/email/inbound/domains.js';
import { buildEmailSlackMessage } from '../../src/services/email-slack-message.js';
import { ProviderRefusal, type ProviderAccount, type Reason, type ReceivingOperations } from '../../src/services/email/providers/contract.js';
import { asAdmin, createCredential, createProject, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { FakeDns } from '../setup/fake-dns.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';

/** Receiving domains (EM-247), through the API. */

const HOST = 'inbound.fake.example';
const RECEIVES = { spam: true, virus: true, dkimComparesFrom: true, largest: 40_000_000 };

/** An account that receives as Resend does: its MX record is known once receiving is on, and the settings hold the whole list. */
class Mailroom {
  on = new Set<string>();
  calls: string[] = [];
  problems: Reason[] = [];
  answers = true;
  /** Whether it says the MX record. */
  givesMx = true;
  /** What the next set-up or end waits for. */
  gate: Promise<void> | null = null;
  refuses: string | null = null;
  /** What setting up throws, as when nothing is reached. */
  fails: Error | null = null;
  /** Whether it made something before it refused. */
  halfWay = true;
  left: { kind: string; name: string }[] = [];
  /** What all the domains of the connection share there. */
  shared: { kind: string; name: string }[] = [];
  /** How many run at once, at most. */
  most = 0;
  private running = 0;

  private async alone<T>(what: string, work: () => T): Promise<T> {
    this.calls.push(what);
    this.running += 1;
    this.most = Math.max(this.most, this.running);
    try {
      await this.gate;
      if (!this.answers) throw new Error('no answer');
      return work();
    } finally {
      this.running -= 1;
    }
  }

  operations = ({ settings }: ProviderAccount): ReceivingOperations => {
    const known = (settings.receivingDomains ?? []) as string[];
    return {
      fetch: () => Promise.reject(new Error('not here')),
      forget: async () => undefined,
      setUp: (domain, others) => ({
        preview: async () => ({ resources: [...this.shared, { kind: 'switch', name: domain }, ...others.map((one) => ({ kind: 'switch', name: one })), { kind: 'rule set, only if none is there', name: 'inlet-rules' }], template: 'a template', templateSteps: ['Use it.'], warnings: [{ code: 'careful', message: 'Mind this.' }] }),
        run: (_, made = () => undefined) =>
          this.alone(`set up ${domain} beside ${others.join(' ') || 'none'}`, () => {
            if (this.fails) throw this.fails;
            if (!this.refuses || this.halfWay) for (const one of [...this.shared, ...(this.refuses ? [] : [{ kind: 'switch', name: domain }])]) made(one);
            if (this.refuses && this.halfWay) made({ kind: 'switch', name: domain });
            if (this.refuses) throw new ProviderRefusal(this.refuses);
            for (const one of [domain, ...others]) this.on.add(one);
            return { settings: { receivingDomains: [domain, ...others].sort() }, resources: [...this.shared, { kind: 'switch', name: domain }], warnings: [] };
          }),
      }),
      tearDown: (domain) => ({
        preview: async () => ({ resources: [{ kind: 'switch', name: domain }] }),
        run: () =>
          this.alone(`end ${domain}`, () => {
            this.on.delete(domain);
            return { settings: { receivingDomains: known.filter((one) => one !== domain) }, resources: this.left.length > 0 ? [] : [{ kind: 'switch', name: domain }], left: this.left };
          }),
      }),
      check: async (domain) => {
        this.calls.push(`check ${domain}`);
        if (!this.answers) throw new Error('no answer');
        return this.problems;
      },
      mx: async (domain) => {
        if (!this.answers || !this.givesMx) throw new Error('no answer');
        if (!this.on.has(domain)) throw new ProviderRefusal('Set up receiving first.');
        return { host: HOST, priority: 10 };
      },
    };
  };
}

describe('receiving domains', () => {
  let h: Harness;
  let dns: FakeDns;
  let fake: FakeProvider;
  let room: Mailroom;
  let projectId: string;
  let id: string;
  let key: string;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  afterEach(() => dns.stop());
  beforeEach(async () => {
    await h.reset();
    dns = await new FakeDns().start();
    dns.set('example.com', { SOA: true });
    fake = installFakeProvider().use({ receives: RECEIVES });
    room = new Mailroom();
    fake.receive = room.operations;
    projectId = await createProject(h, 'Shop');
    id = await emailDatabase('Harbour');
    key = (await createCredential(h, projectId, 'secret')).secret;
  });

  type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  type Answer = { statusCode: number; body: string; json: () => any };
  const emailDatabase = async (name: string) => (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name })).json().id as string;
  const call = (method: Method, path: string, body?: unknown, of = id) => asAdmin(h, method, `/v1/email-databases/${of}${path}`, body);
  const byKey = (method: Method, path: string, body?: unknown) => withKey(h.app, key, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (answer: Promise<Answer>, status = 200) => {
    const response = await answer;
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  const refused = async (answer: Promise<Answer>, status: number, code: string) => {
    const response = await answer;
    expect([response.statusCode, response.json().error?.code], response.body).toEqual([status, code]);
    return response.json().error.message as string;
  };
  const connect = async (of = id, name = 'Main') => (await ok(call('POST', '/connections', { name, provider: 'fake', settings: { apiKey: 'fake-api-key-0123456789' } }, of), 201)).id as string;
  const add = (connectionId: string, domain = 'help.example.com') => ok(call('POST', '/receiving-domains', { connectionId, domain }), 201);
  const setUp = (domainId: string) => ok(call('POST', `/receiving-domains/${domainId}/setup`, { create: true }));
  const read = (domainId: string) => ok(call('GET', `/receiving-domains/${domainId}`));
  const row = async (name = 'help.example.com') => (await h.ctx.db.select().from(emailReceivingDomains).where(eq(emailReceivingDomains.name, name)))[0]!;
  const connectionRow = async (connectionId: string) => (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!;
  const waits = async () => {
    const { nextCheckAt, lastCheckAt } = await row();
    return Math.round((nextCheckAt.getTime() - lastCheckAt!.getTime()) / 1_000);
  };
  const incidents = async () => (await h.ctx.db.select().from(emailIncidents).orderBy(emailIncidents.openedAt)).map(({ kind, figures, closedAt }) => `${kind} ${String(figures.about)} ${closedAt ? 'over' : 'open'}`);
  /** Its next check is due, and the worker looks. */
  const later = async () => {
    await h.ctx.db.execute(sql`update email_receiving_domains set next_check_at = now(), last_check_at = last_check_at - interval '1 day', found_at = found_at - interval '1 day'`);
    room.calls = [];
    await checkDueReceivingDomains(h.ctx);
  };
  /** One that receives. */
  const receiving = async () => {
    const connectionId = await connect();
    const { id: domainId } = await add(connectionId);
    dns.set('help.example.com', { MX: [HOST] });
    expect(await setUp(domainId)).toMatchObject({ created: true, domain: { state: 'found', problems: [], reason: null } });
    return { connectionId, domainId: domainId as string };
  };

  describe('adding', () => {
    it('records it, and says that its record comes with the set-up', async () => {
      const connectionId = await connect();
      const added = await add(connectionId, ' Help.Example.COM. ');
      expect(added).toMatchObject({ id: expect.stringMatching(/^rcd_/), connectionId, name: 'help.example.com', state: 'pending', record: null, found: [], replaces: [], suggestedName: null, problemsReadAt: expect.any(String), setUpAt: null, unknownMail: 0, lastMailAt: null });
      expect(added.reason).toContain('Set up receiving');
      // Nothing was changed at the provider.
      expect(room.calls.filter((one) => /^(set up|end)/.test(one))).toEqual([]);
      expect((await ok(call('GET', '/receiving-domains'))).domains).toEqual([await read(added.id)]);
      expect((await h.ctx.db.select().from(emailActivity)).map(({ kind }) => kind)).toContain('receiving_domain_added');
      // Again: looked at, not made twice.
      expect((await add(connectionId)).id).toBe(added.id);
    });

    it('warns of the mail records it would replace, and proposes help. before the name', async () => {
      const connectionId = await connect();
      dns.set('example.com', { MX: ['1 aspmx.l.google.com', '5 alt1.aspmx.l.google.com'] });
      const google = [{ host: 'aspmx.l.google.com', priority: 1 }, { host: 'alt1.aspmx.l.google.com', priority: 5 }];
      const { id: domainId, ...added } = await add(connectionId, 'example.com');
      expect(added).toMatchObject({ state: 'pending', found: google, replaces: google, suggestedName: 'help.example.com' });
      // While both are there, the mail goes to the first.
      dns.set('example.com', { MX: ['1 aspmx.l.google.com', `10 ${HOST}`] });
      await setUp(domainId);
      expect(await read(domainId)).toMatchObject({ state: 'pending', replaces: [google[0]], reason: expect.stringContaining('aspmx.l.google.com') });
      // Shared at one priority, half of it does.
      dns.set('example.com', { MX: [`10 ${HOST}`, 'mx.elsewhere.example'] });
      await later();
      expect(await read(domainId)).toMatchObject({ state: 'pending', replaces: [{ host: 'mx.elsewhere.example', priority: 10 }] });
      // One that is asked only when ours does not answer takes nothing away.
      dns.set('example.com', { MX: [HOST, '20 mx.elsewhere.example'] });
      await later();
      expect(await read(domainId)).toMatchObject({ state: 'found', replaces: [], suggestedName: null, reason: null });
      // A domain that says that it takes no mail has none to lose.
      dns.set('quiet.example.com', { MX: ['0 .'] });
      expect(await add(connectionId, 'quiet.example.com')).toMatchObject({ found: [], replaces: [] });
    });

    it('five an email database', async () => {
      const connectionId = await connect();
      for (const n of [1, 2, 3, 4, 5]) await add(connectionId, `h${n}.example.com`);
      expect(await refused(call('POST', '/receiving-domains', { connectionId, domain: 'h6.example.com' }), 409, 'email_limit_reached')).toContain('5');
      // One that is there is no sixth.
      await add(connectionId, 'h5.example.com');
    });

    it('has one owner in the deployment, and does not say whose', async () => {
      await add(await connect());
      const other = await emailDatabase('Lighthouse');
      const elsewhere = await connect(other, 'Second');
      const words = await refused(call('POST', '/receiving-domains', { connectionId: elsewhere, domain: 'help.example.com' }, other), 409, 'name_conflict');
      expect(words).not.toMatch(/Harbour|Main|eml_|ecn_|Shop/);
      expect((await ok(call('GET', '/receiving-domains', undefined, other))).domains).toEqual([]);
      // In the same database it may say where.
      expect(await refused(call('POST', '/receiving-domains', { connectionId: await connect(id, 'Third'), domain: 'help.example.com' }), 409, 'name_conflict')).toContain('Main');
    });

    it('of two databases that ask at once, one has it', async () => {
      const [mine, other] = [await connect(), await emailDatabase('Lighthouse')];
      const theirs = await connect(other);
      const answers = await Promise.all([call('POST', '/receiving-domains', { connectionId: mine, domain: 'help.example.com' }), call('POST', '/receiving-domains', { connectionId: theirs, domain: 'help.example.com' }, other)]);
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([201, 409]);
    });

    it('only on a connection that can receive, as it is now', async () => {
      fake.use({ receives: false });
      const connectionId = await connect();
      expect(await refused(call('POST', '/receiving-domains', { connectionId, domain: 'help.example.com' }), 409, 'connection_not_ready')).toContain('Main');
      // It was checked by an image that knew of no receiving.
      fake.use({ receives: RECEIVES });
      await add(connectionId);
      fake.receive = null;
      const never = await connect(id, 'Sends');
      expect(await refused(call('POST', '/receiving-domains', { connectionId: never, domain: 'other.example.com' }), 400, 'validation_failed')).toContain('Sends');
      for (const domain of ['ada@example.com', 'example', '10.0.0.1']) await refused(call('POST', '/receiving-domains', { connectionId, domain }), 400, 'validation_failed');
    });

    it('a test connection takes a reserved name alone, or anybody could keep a real domain from its owner', async () => {
      const test = (await ok(call('GET', '/connections'))).connections.find((one: { test: boolean }) => one.test);
      for (const domain of ['help.acme.com', 'notexample.com', 'example.com.acme.org', 'test.acme.dev']) expect(await refused(call('POST', '/receiving-domains', { connectionId: test.id, domain }), 400, 'validation_failed')).toContain('example.com');
      for (const domain of ['example.org', 'help.example.net', 'help.shop.test', 'a.example', 'a.b.invalid']) await add(test.id, domain);
    });

    it('a test connection receives without a record, and asks DNS nothing', async () => {
      const test = (await ok(call('GET', '/connections'))).connections.find((one: { test: boolean }) => one.test);
      dns.asked = [];
      expect(await add(test.id)).toMatchObject({ state: 'found', record: { type: 'MX', value: 'mx.test.inlet' }, problems: [] });
      expect(dns.asked).toEqual([]);
    });
  });

  describe('setting up', () => {
    it('shows first what it would make, then makes it, and keeps its settings and names', async () => {
      const connectionId = await connect();
      const { id: domainId } = await add(connectionId);
      expect(await ok(call('POST', `/receiving-domains/${domainId}/setup`, {}))).toMatchObject({ created: false, resources: [{ kind: 'switch', name: 'help.example.com' }, { kind: 'rule set, only if none is there', name: 'inlet-rules' }], template: 'a template', templateSteps: ['Use it.'], warnings: [{ code: 'careful' }] });
      expect(room.calls.filter((one) => one.startsWith('set up'))).toEqual([]);
      const before = new Date();
      const done = await setUp(domainId);
      expect(done).toMatchObject({ created: true, domain: { state: 'pending', record: { type: 'MX', name: 'help.example.com', relativeName: 'help', value: HOST, priority: 10 }, setUpAt: expect.any(String) } });
      const { settings, providerResources } = await connectionRow(connectionId);
      expect(settings).toMatchObject({ receivingDomains: ['help.example.com'] });
      expect(providerResources).toEqual([{ kind: 'switch', name: 'help.example.com' }]);
      // What came in between is asked for from its beginning.
      const { setUpBeganAt, setUpAt } = await row();
      expect(setUpBeganAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1_000);
      expect(setUpBeganAt!.getTime()).toBeLessThanOrEqual(setUpAt!.getTime());
      expect((await h.ctx.db.select().from(emailActivity)).map(({ kind }) => kind)).toContain('receiving_domain_set_up');
    });

    it('names the others of the connection, and two at once wait for each other, so that neither is dropped', async () => {
      const connectionId = await connect();
      const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
      let open = () => undefined as void;
      room.gate = new Promise((resolve) => (open = resolve));
      const both = Promise.all([setUp(a.id), setUp(b.id)]);
      await expect.poll(() => room.calls.filter((one) => one.startsWith('set up')).length).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      open();
      await both;
      expect(room.most).toBe(1);
      expect((await connectionRow(connectionId)).settings).toMatchObject({ receivingDomains: ['a.example.com', 'b.example.com'] });
      // One that ends beside one that begins.
      await Promise.all([ok(call('DELETE', `/receiving-domains/${a.id}`)), add(connectionId, 'c.example.com').then(({ id: c }) => setUp(c))]);
      expect(room.most).toBe(1);
      expect((await connectionRow(connectionId)).settings).toMatchObject({ receivingDomains: ['b.example.com', 'c.example.com'] });
    });

    it.each([
      ['no network', Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' })],
      ['no name', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })],
      ['a fault of its own', Object.assign(new Error('Internal'), { $metadata: { httpStatusCode: 500 } })],
    ])('says which provider was not reached: %s', async (_what, error) => {
      const { id: domainId } = await add(await connect());
      room.fails = error;
      const said = await refused(call('POST', `/receiving-domains/${domainId}/setup`, { create: true }), 502, 'provider_refused');
      expect(said).toMatch(/^Fake.* could not be reached/);
      expect(said).not.toMatch(/10\.0\.0\.1|ECONN|fetch/);
    });

    it('of one that is deleted before its turn, leaves no mark on a neighbour', async () => {
      const connectionId = await connect();
      const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
      let open = () => undefined as void;
      room.gate = new Promise((resolve) => (open = resolve));
      const first = setUp(a.id);
      await expect.poll(() => room.calls.filter((one) => one.startsWith('set up')).length).toBe(1);
      await add(connectionId, 'c.example.com');
      const second = call('POST', `/receiving-domains/${b.id}/setup`, { create: true });
      // It waits for its turn by then.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await h.ctx.db.execute(sql`delete from email_receiving_domains where id = ${b.id}`);
      open();
      await first;
      await refused(second, 404, 'not_found');
      expect((await row('c.example.com')).setUpBeganAt).toBeNull();
    });

    it('refused half-way, keeps the names of what was made, and when it began', async () => {
      const connectionId = await connect();
      const { id: domainId } = await add(connectionId);
      room.refuses = 'You may not.';
      expect(await refused(call('POST', `/receiving-domains/${domainId}/setup`, { create: true }), 502, 'provider_refused')).toContain('You may not.');
      expect((await connectionRow(connectionId)).providerResources).toEqual([{ kind: 'switch', name: 'help.example.com' }]);
      const { setUpBeganAt, setUpAt } = await row();
      expect([setUpBeganAt, setUpAt]).toEqual([expect.any(Date), null]);
      room.refuses = null;
      await setUp(domainId);
      expect((await row()).setUpBeganAt).toEqual(setUpBeganAt);
    });

    it('refused before anything was made, has not begun: what a person set up there stays theirs', async () => {
      const connectionId = await connect();
      const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
      Object.assign(room, { refuses: 'You may not.', halfWay: false });
      await refused(call('POST', `/receiving-domains/${a.id}/setup`, { create: true }), 502, 'provider_refused');
      expect([(await row('a.example.com')).setUpBeganAt, (await row('b.example.com')).setUpBeganAt]).toEqual([null, null]);
      room.on.add('b.example.com');
      await ok(call('DELETE', `/receiving-domains/${b.id}`));
      expect([...room.on]).toEqual(['b.example.com']);
    });

    it('when the provider does not say the MX record after it, asks again soon, and says that', async () => {
      const connectionId = await connect();
      const { id: domainId } = await add(connectionId);
      room.givesMx = false;
      const { domain } = await setUp(domainId);
      expect(domain).toMatchObject({ record: null, setUpAt: expect.any(String), reason: expect.stringContaining('Receiving is set up') });
      expect(domain.reason).not.toContain('Set up receiving');
      expect(await waits()).toBe(60);
      room.givesMx = true;
      await later();
      expect(await read(domainId)).toMatchObject({ record: { value: HOST }, reason: expect.stringContaining('no MX record') });
      expect(await waits()).toBe(60);
    });
  });

  describe('a domain deleted while a set-up runs', () => {
    /** The set-up of `a` has begun, and waits. */
    const begun = async () => {
      const connectionId = await connect();
      const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
      let open = () => undefined as void;
      room.gate = new Promise((resolve) => (open = resolve));
      const running = call('POST', `/receiving-domains/${a.id}/setup`, { create: true });
      await expect.poll(() => room.calls.filter((one) => one.startsWith('set up')).length).toBe(1);
      const gone = async (id: string, name: string) => {
        const ended = call('DELETE', `/receiving-domains/${id}`);
        await expect.poll(() => row(name)).toBeUndefined();
        open();
        expect((await ended).json()).toMatchObject({ deleted: true, remainsAtProvider: [], problem: null, setUpBy: 'inlet' });
        return running;
      };
      return { connectionId, a, b, gone };
    };

    it('is ended after it, when it is the one', async () => {
      const { connectionId, a, gone } = await begun();
      await refused(gone(a.id, 'a.example.com'), 404, 'not_found');
      expect([...room.on]).toEqual(['b.example.com']);
      expect((await connectionRow(connectionId)).settings).toMatchObject({ receivingDomains: ['b.example.com'] });
    });

    it('is ended after it, when it is another of the connection', async () => {
      const { connectionId, b, gone } = await begun();
      await ok(gone(b.id, 'b.example.com'));
      expect([...room.on]).toEqual(['a.example.com']);
      expect((await connectionRow(connectionId)).settings).toMatchObject({ receivingDomains: ['a.example.com'] });
    });

    it('is not set up at all, when it goes before it is marked as begun', async () => {
      const connectionId = await connect();
      const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
      const other = await h.handle.pool.connect();
      try {
        await other.query('begin');
        await other.query('delete from email_receiving_domains where id = $1', [b.id]);
        const running = setUp(a.id);
        await expect.poll(async () => (await h.ctx.db.execute(sql`select 1 from pg_locks where not granted and pid <> pg_backend_pid()`)).rows.length).toBeGreaterThan(0);
        await other.query('commit');
        await running;
      } finally {
        other.release();
      }
      expect(room.calls.filter((one) => one.startsWith('set up'))).toEqual(['set up a.example.com beside none']);
    });
  });

  it('a domain that was set up beside another is ended like one that was asked for', async () => {
    const connectionId = await connect();
    const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
    await setUp(a.id);
    expect((await row('b.example.com')).setUpAt).toEqual((await row('a.example.com')).setUpAt);
    await ok(call('DELETE', `/receiving-domains/${b.id}`));
    expect([...room.on]).toEqual(['a.example.com']);
    // Set up again before the mail that came in between was asked for, it still began then; and once it was, now.
    const { setUpBeganAt } = await row('a.example.com');
    await setUp(a.id);
    expect((await row('a.example.com')).setUpBeganAt).toEqual(setUpBeganAt);
    await h.ctx.db.execute(sql`update email_connections set mail_read_at = now()`);
    await setUp(a.id);
    expect((await row('a.example.com')).setUpBeganAt!.getTime()).toBeGreaterThan(setUpBeganAt!.getTime());
  });

  describe('checking', () => {
    it('every minute until the record is found, then daily; lost, an incident opens, and closes when it is back', async () => {
      const connectionId = await connect();
      const { id: domainId } = await add(connectionId);
      // Until it is set up there is nothing to look for.
      expect(await waits()).toBe(86_400);
      await setUp(domainId);
      expect(await waits()).toBe(60);
      await later();
      // The provider is not asked each minute.
      expect(room.calls).toEqual([]);
      expect([(await row()).state, await waits()]).toEqual(['pending', 60]);
      expect((await read(domainId)).reason).toContain('no MX record');

      dns.set('help.example.com', { MX: [HOST.toUpperCase()] });
      await later();
      expect(room.calls).toEqual(['check help.example.com']);
      expect([(await row()).state, await waits()]).toEqual(['found', 86_400]);
      expect(await incidents()).toEqual([]);

      dns.set('help.example.com', { MX: [] });
      await later();
      await later();
      expect([(await row()).state, await waits()]).toEqual(['lost', 60]);
      expect((await read(domainId)).reason).toContain('no longer');
      expect(await incidents()).toEqual(['receiving_domain record open']);

      dns.set('help.example.com', { MX: [HOST] });
      await later();
      expect([(await row()).state, await waits()]).toEqual(['found', 86_400]);
      expect(await incidents()).toEqual(['receiving_domain record over']);
    });

    it('a DNS that does not answer takes nothing away', async () => {
      const { domainId } = await receiving();
      dns.set('help.example.com', 'broken');
      await later();
      expect([(await row()).state, await waits()]).toEqual(['found', 3_600]);
      expect(await read(domainId)).toMatchObject({ found: [{ host: HOST, priority: 10 }] });
      expect(await incidents()).toEqual([]);
    });

    it('says what else keeps the mail away, and opens an incident when that is new', async () => {
      const { domainId } = await receiving();
      room.problems = [{ code: 'rule_missing', message: 'The rule is gone.' }];
      await later();
      expect(await read(domainId)).toMatchObject({ state: 'found', problems: room.problems });
      expect(await waits()).toBe(3_600);
      expect(await incidents()).toEqual(['receiving_domain provider open']);
      // Nothing was learnt: what was known stays.
      room.answers = false;
      await later();
      expect((await read(domainId)).problems).toMatchObject(room.problems);
      room.answers = true;
      room.problems = [];
      await later();
      expect(await incidents()).toEqual(['receiving_domain provider over']);

      // One that never worked is being set up by who reads this.
      room.problems = [{ code: 'rule_missing', message: 'The rule is gone.' }];
      dns.set('two.example.com', { MX: [HOST] });
      const second = await add((await row()).connectionId, 'two.example.com');
      expect(await setUp(second.id)).toMatchObject({ domain: { state: 'found', problems: room.problems } });
      expect(await incidents()).toEqual(['receiving_domain provider over']);
    });

    it('asks the provider again of every domain that was set up with another, and holds what it said before for unknown', async () => {
      const connectionId = await connect();
      room.problems = [{ code: 'receiving_not_set_up', message: 'Set up receiving again.' }];
      const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
      room.problems = [];
      await setUp(a.id);
      expect(await read(a.id)).toMatchObject({ problems: [], problemsReadAt: expect.any(String) });
      expect(await read(b.id)).toMatchObject({ problems: [], problemsReadAt: null, setUpAt: expect.any(String) });
      // The record of neither is there, and the worker asks all the same. Silent, it is asked again.
      const answers = async (yes: boolean) => {
        room.answers = yes;
        await h.ctx.db.execute(sql`update email_receiving_domains set next_check_at = now()`);
        await checkDueReceivingDomains(h.ctx);
      };
      await answers(false);
      expect(await read(b.id)).toMatchObject({ problemsReadAt: null });
      await answers(true);
      expect(await read(b.id)).toMatchObject({ state: 'pending', problems: [], problemsReadAt: expect.any(String) });
      room.calls = [];
      await answers(true);
      expect(room.calls).toEqual([]);
    });

    it('a provider that was silent as the domain was added is asked again soon, without a set-up', async () => {
      const connectionId = await connect();
      room.answers = false;
      const { id: domainId, ...added } = await add(connectionId);
      expect(added).toMatchObject({ problemsReadAt: null, setUpAt: null });
      expect(await waits()).toBe(60);
      room.answers = true;
      room.problems = [{ code: 'receiving_not_set_up', message: 'Set up receiving.' }];
      await later();
      expect(await read(domainId)).toMatchObject({ problems: room.problems, problemsReadAt: expect.any(String), setUpAt: null });
      // Heard, it is a person's turn again.
      expect(await waits()).toBe(86_400);
    });

    it('an answer that began before a set-up is over says nothing of it', async () => {
      const connectionId = await connect();
      const { id: domainId } = await add(connectionId);
      const operations = fake.receive!;
      let open = () => undefined as void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      let asked = false;
      fake.receive = (account) => ({ ...operations(account), check: async () => ((asked = true), await gate, [{ code: 'receiving_not_set_up', message: 'Old.' }]) });
      await h.ctx.db.execute(sql`update email_receiving_domains set last_check_at = now() - interval '1 minute'`);
      await h.ctx.db.execute(sql`update email_connections set settings = settings || '{"region": "xx-fake-1"}'`);
      const old = call('POST', `/receiving-domains/${domainId}/check`);
      await expect.poll(() => asked).toBe(true);
      await h.ctx.db.execute(sql`update email_receiving_domains set set_up_at = now(), set_up_began_at = now()`);
      open();
      await ok(old);
      expect(await read(domainId)).toMatchObject({ problems: [], problemsReadAt: null });
    });

    it('while something is missing at the provider, it is asked now and then, though the record is not there', async () => {
      const connectionId = await connect();
      room.problems = [{ code: 'domain_not_verified', message: 'Verify it.' }];
      const { id: domainId } = await add(connectionId);
      await setUp(domainId);
      await later();
      expect(room.calls).toEqual([]);
      await h.ctx.db.execute(sql`update email_receiving_domains set set_up_at = now() - interval '1 hour', problems_read_at = now() - interval '11 minutes'`);
      room.problems = [];
      await later();
      expect(room.calls).toEqual(['check help.example.com']);
      expect(await read(domainId)).toMatchObject({ state: 'pending', problems: [] });
    });

    it('on demand asks the provider too, after DNS, and not twice within five seconds', async () => {
      const connectionId = await connect();
      const { id: domainId } = await add(connectionId);
      await setUp(domainId);
      room.calls = [];
      expect(await ok(call('POST', `/receiving-domains/${domainId}/check`))).toMatchObject({ looked: false });
      expect(room.calls).toEqual([]);
      await h.ctx.db.execute(sql`update email_receiving_domains set last_check_at = now() - interval '1 minute'`);
      dns.asked = [];
      let before: string[] = [];
      const operations = fake.receive!;
      fake.receive = (account) => ({ ...operations(account), check: async () => ((before = [...dns.asked]), []) });
      await h.ctx.db.execute(sql`update email_connections set settings = settings || '{"region": "xx-fake-1"}'`);
      expect(await ok(byKey('POST', `/receiving-domains/${domainId}/check`))).toMatchObject({ state: 'pending', problems: [], looked: true });
      expect(before).toContain('MX help.example.com');
    });

    it('a look that asked DNS alone does not stand for the answer a person asks for', async () => {
      const connectionId = await connect();
      room.problems = [{ code: 'receiving_settings', message: 'Not set up.' }];
      const { id: domainId } = await add(connectionId);
      await h.ctx.db.execute(sql`update email_receiving_domains set next_check_at = now(), problems_read_at = now() - interval '1 minute'`);
      await h.ctx.db.execute(sql`update email_connections set updated_at = now() - interval '1 hour'`);
      room.calls = [];
      await checkDueReceivingDomains(h.ctx);
      expect(room.calls).toEqual([]);
      room.problems = [];
      expect(await ok(call('POST', `/receiving-domains/${domainId}/check`))).toMatchObject({ looked: true, problems: [] });
    });

    it('settings that a person changed have the provider asked by itself, though the record is not there', async () => {
      const connectionId = await connect();
      room.problems = [{ code: 'receiving_settings', message: 'Not set up.' }];
      const { id: domainId } = await add(connectionId);
      room.problems = [];
      await ok(call('PATCH', `/connections/${connectionId}`, { settings: { region: 'eu-west-9' } }));
      await checkDueReceivingDomains(h.ctx);
      expect(await read(domainId)).toMatchObject({ state: 'pending', problems: [], problemsReadAt: expect.any(String) });
    });

    it('an answer that is older than the last one changes nothing', async () => {
      const { domainId } = await receiving();
      await h.ctx.db.execute(sql`update email_receiving_domains set next_check_at = now(), last_check_at = now() + interval '1 minute'`);
      dns.set('help.example.com', { MX: [] });
      await checkDueReceivingDomains(h.ctx);
      expect((await read(domainId)).state).toBe('found');
    });

    it('new settings of its connection have it looked at again', async () => {
      const { connectionId } = await receiving();
      await ok(call('PATCH', `/connections/${connectionId}`, { settings: { region: 'eu-west-9' } }));
      expect((await row()).nextCheckAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('tells mail that is not read, that is late and that could not be taken in apart, in Slack and on the Overview', async () => {
      const connectionId = await connect();
      const words = { reading: 'is not read', hanging: 'is late', lost: 'could not be taken in' };
      for (const about of Object.keys(words)) await h.ctx.db.insert(emailIncidents).values({ id: `inc_${about}`, emailDatabaseId: id, kind: 'receiving', subject: `${connectionId} ${about}`, figures: { connection: 'Main', about, message: 'Why.' } });
      const { attention } = await ok(call('GET', '/overview?preset=last7Days'));
      for (const incident of await h.ctx.db.select().from(emailIncidents)) {
        const [about, expected] = Object.entries(words).find(([one]) => one === incident.figures.about)!;
        const said = JSON.stringify(buildEmailSlackMessage('email_connection_problem', { databaseName: 'Harbour', databaseUrl: 'https://inlet.example.com', incident, resolution: false, keyLabel: null, endedBy: null, openedBy: null, settings: { messageTitle: null, channel: null, username: null, iconEmoji: null } }));
        const shown = attention.filter((one: { about: string; message: string }) => one.about === 'receiving' && one.message.includes(expected));
        expect([said.includes(expected), shown.length], about).toEqual([true, 1]);
        for (const other of Object.values(words).filter((one) => one !== expected)) expect(said, about).not.toContain(other);
      }
    });

    it('tells Slack once, and the Overview, without an address', async () => {
      const { domainId } = await receiving();
      await h.ctx.db.execute(sql`insert into slack_notifications (feedback_database_id, enabled, webhook_url) values (${id}, true, 'https://hooks.slack.com/services/T0/B0/x')`);
      dns.set('help.example.com', { MX: ['mx.elsewhere.example'] });
      await later();
      await later();
      expect((await h.ctx.db.select().from(notificationDeliveries)).map(({ kind }) => kind)).toEqual(['email_domain_problem']);
      const [incident] = await h.ctx.db.select().from(emailIncidents);
      const said = (resolution: boolean) => JSON.stringify(buildEmailSlackMessage('email_domain_problem', { databaseName: 'Harbour', databaseUrl: 'https://inlet.example.com', incident: { ...incident!, closedAt: resolution ? new Date() : null }, resolution, keyLabel: null, endedBy: null, openedBy: null, settings: { messageTitle: null, channel: null, username: null, iconEmoji: null } }));
      expect(said(false)).toMatch(/Receiving domain.*mail for help\.example\.com no longer arrives\. The mail of help\.example\.com goes to mx\.elsewhere\.example now/);
      expect(said(true)).toContain('mail for help.example.com arrives again');
      const { attention } = await ok(call('GET', '/overview?preset=last7Days'));
      expect(attention).toContainEqual(expect.objectContaining({ about: 'receiving_domain', subjectId: domainId, name: 'help.example.com', message: expect.stringContaining('mx.elsewhere.example') }));
    });
  });

  describe('deleting', () => {
    it('is refused while an address or a linked support database uses it, naming them', async () => {
      const { domainId } = await receiving();
      const support = (await ok(asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: 'Dockside', publicName: 'Harbour' }), 201)).id;
      await h.ctx.db.execute(sql`update support_databases set email_database_id = ${id}, receiving_domain_id = ${domainId} where id = ${support}`);
      expect(await refused(call('DELETE', `/receiving-domains/${domainId}`), 409, 'sending_state_conflict')).toContain('Dockside');
      await h.ctx.db.execute(sql`update support_databases set receiving_domain_id = null where id = ${support}`);
      await h.ctx.db.execute(sql`insert into support_addresses (id, support_database_id, receiving_domain_id, address, name) values ('sad_1', ${support}, ${domainId}, 'support@help.example.com', 'Support')`);
      expect(await refused(call('DELETE', `/receiving-domains/${domainId}`), 409, 'sending_state_conflict')).toContain('support@help.example.com');
      expect(room.calls).not.toContain('end help.example.com');
      await h.ctx.db.execute(sql`delete from support_addresses`);
      await ok(call('DELETE', `/receiving-domains/${domainId}`));
    });

    it('ends it at the provider, forgets its incidents, and lets another database have it', async () => {
      const { connectionId, domainId } = await receiving();
      dns.set('help.example.com', { MX: [] });
      await later();
      expect(await ok(call('DELETE', `/receiving-domains/${domainId}`))).toMatchObject({ deleted: true, remainsAtProvider: [], problem: null, setUpBy: 'inlet' });
      expect(room.on.size).toBe(0);
      expect(await connectionRow(connectionId)).toMatchObject({ settings: { receivingDomains: [] }, providerResources: [] });
      expect(await incidents()).toEqual(['receiving_domain record over']);
      expect((await h.ctx.db.select().from(emailActivity)).map(({ kind }) => kind)).toContain('receiving_domain_deleted');
      const other = await emailDatabase('Lighthouse');
      await ok(call('POST', '/receiving-domains', { connectionId: await connect(other), domain: 'help.example.com' }, other), 201);
    });

    it('succeeds also when something is left there, or it does not answer, and says what a person must delete', async () => {
      const { connectionId, domainId } = await receiving();
      room.left = [{ kind: 'rule', name: 'inlet-help' }];
      expect(await ok(call('DELETE', `/receiving-domains/${domainId}`))).toEqual({ deleted: true, remainsAtProvider: room.left, keptAtProvider: [], keptFor: [], setUpBy: 'inlet', note: null, problem: null });
      room.left = [];
      const again = await add(connectionId);
      await setUp(again.id);
      room.answers = false;
      expect(await ok(call('DELETE', `/receiving-domains/${again.id}`))).toEqual({ deleted: true, remainsAtProvider: [{ kind: 'switch', name: 'help.example.com' }], keptAtProvider: [], keptFor: [], setUpBy: 'inlet', note: null, problem: expect.stringContaining('did not') });
      expect(await h.ctx.db.$count(emailReceivingDomains)).toBe(0);
    });

    it('touches nothing at the provider that Inlet did not set up', async () => {
      const connectionId = await connect();
      room.on.add('help.example.com');
      room.problems = [{ code: 'receiving_settings', message: 'Not set up.' }];
      const { id: domainId } = await add(connectionId);
      // The provider says that it is not right, so nothing is known of what is there.
      expect(await ok(call('DELETE', `/receiving-domains/${domainId}`))).toMatchObject({ remainsAtProvider: [], keptAtProvider: [], setUpBy: null });
      expect(room.on.has('help.example.com')).toBe(true);
      // One whose mail arrived was set up there by a person, who is told what is left.
      dns.set('help.example.com', { MX: [HOST] });
      const again = await add(connectionId);
      expect(again).toMatchObject({ state: 'found', setUpAt: null });
      expect(await ok(call('DELETE', `/receiving-domains/${again.id}`))).toEqual({ deleted: true, remainsAtProvider: [{ kind: 'switch', name: 'help.example.com' }], keptAtProvider: [], keptFor: [], setUpBy: 'hand', note: null, problem: null });
      expect(room.on.has('help.example.com')).toBe(true);
      expect(room.calls).not.toContain('end help.example.com');
    });

    it('names what is kept there on purpose, and for which domains', async () => {
      room.shared = [{ kind: 'queue', name: 'inlet-mail' }, { kind: 'bucket', name: 'inlet-bucket' }];
      const connectionId = await connect();
      // Made for the events: no matter of this.
      await h.ctx.db.execute(sql`update email_connections set provider_resources = '[{"kind":"queue","name":"inlet-events"}]' where id = ${connectionId}`);
      const [a, b] = [await add(connectionId, 'a.example.com'), await add(connectionId, 'b.example.com')];
      await setUp(a.id);
      expect(await ok(call('DELETE', `/receiving-domains/${b.id}`))).toMatchObject({ remainsAtProvider: [], keptAtProvider: room.shared, keptFor: ['a.example.com'], setUpBy: 'inlet' });
      expect(await ok(call('DELETE', `/receiving-domains/${a.id}`))).toMatchObject({ remainsAtProvider: [], keptAtProvider: room.shared, keptFor: [], setUpBy: 'inlet' });
    });

    it('names what a set-up that was refused half-way had made', async () => {
      room.shared = [{ kind: 'queue', name: 'inlet-mail' }];
      const { id: domainId } = await add(await connect());
      room.refuses = 'You may not.';
      await refused(call('POST', `/receiving-domains/${domainId}/setup`, { create: true }), 502, 'provider_refused');
      expect(await ok(call('DELETE', `/receiving-domains/${domainId}`))).toMatchObject({ keptAtProvider: room.shared, setUpBy: 'inlet' });
    });

    it('knows a bucket whose account the provider has not said yet by the rest of its name', async () => {
      room.shared = [{ kind: 'bucket', name: 'inlet-eu-west-1-(your account number)' }];
      const connectionId = await connect();
      const { id: domainId } = await add(connectionId);
      await setUp(domainId);
      const made = [{ kind: 'bucket', name: 'inlet-eu-west-1-123456789012' }];
      await h.ctx.db.execute(sql`update email_connections set provider_resources = ${JSON.stringify([...made, { kind: 'bucket', name: 'inlet-eu-west-2-123456789012' }])}::jsonb where id = ${connectionId}`);
      expect(await ok(call('DELETE', `/receiving-domains/${domainId}`))).toMatchObject({ keptAtProvider: made });
    });

    it('a set-up by hand that was seen to be right is named whole, though its record was never found', async () => {
      room.shared = [{ kind: 'queue', name: 'inlet-mail' }];
      room.on.add('help.example.com');
      const { id: domainId, state } = await add(await connect());
      expect(state).toBe('pending');
      expect(await ok(call('DELETE', `/receiving-domains/${domainId}`))).toEqual({ deleted: true, remainsAtProvider: [{ kind: 'switch', name: 'help.example.com' }], keptAtProvider: room.shared, keptFor: [], setUpBy: 'hand', note: null, problem: null });
      expect(room.calls.filter((one) => one.startsWith('end'))).toEqual([]);
    });

    it('keeps its connection from being deleted, as a stream does', async () => {
      const { connectionId, domainId } = await receiving();
      expect(await refused(call('DELETE', `/connections/${connectionId}`), 409, 'sending_state_conflict')).toContain('help.example.com');
      await ok(call('DELETE', `/receiving-domains/${domainId}`));
      expect((await call('DELETE', `/connections/${connectionId}`)).statusCode).toBeLessThan(300);
    });
  });

  it('a Viewer and a key read, a Creator and a key check, and only a signed-in Admin does the rest (Email 7.2)', async () => {
    const { connectionId, domainId } = await receiving();
    const as = async (role: 'viewer' | 'creator') => {
      const { token } = (await ok(asAdmin(h, 'POST', `/v1/projects/${projectId}/invitations`, { role }), 201)) as { token: string };
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: `${role}@inlet.test`, password: 'a-long-enough-password' } });
      const cookie = await signIn(h.app, `${role}@inlet.test`, 'a-long-enough-password');
      return (method: Method, path: string, body?: object) => h.app.inject({ method, url: `/v1/email-databases/${id}${path}`, headers: { cookie }, ...(body ? { payload: body } : {}) });
    };
    const [viewer, creator] = [await as('viewer'), await as('creator')];
    const one = `/receiving-domains/${domainId}`;
    const tried = async (who: (method: Method, path: string, body?: object) => Promise<{ statusCode: number }>) => {
      const found: number[] = [];
      for (const [method, path, body] of [['GET', '/receiving-domains'], ['GET', one], ['POST', `${one}/check`], ['POST', '/receiving-domains', { connectionId, domain: 'x.example.com' }], ['POST', `${one}/setup`, { create: true }], ['DELETE', one]] as const) found.push((await who(method, path, body)).statusCode);
      return found;
    };
    expect(await tried(viewer)).toEqual([200, 200, 403, 403, 403, 403]);
    expect(await tried(creator)).toEqual([200, 200, 200, 403, 403, 403]);
    expect(await tried(byKey)).toEqual([200, 200, 200, 403, 403, 403]);
    const other = await emailDatabase('Lighthouse');
    await refused(call('GET', one, undefined, other), 404, 'not_found');
  });
});
