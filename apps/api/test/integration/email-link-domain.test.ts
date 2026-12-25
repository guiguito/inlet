import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailDatabases, emailIncidents } from '../../src/db/schema.js';
import { loadEnv } from '../../src/env.js';
import { answerChallenge, checkDueLinkDomains, linkDomainChecks } from '../../src/services/email/link-domain.js';
import { buildEmailSlackMessage } from '../../src/services/email-slack-message.js';
import { emailPublicUrl } from '../../src/services/email/public-url.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { batchesOf, connectFake, databaseRow, deliver, marketingVersion, messagesOf, stageBulk, stateCounts } from '../setup/mail.js';

/** The link domain (EM-246): chosen among the operator's, proven to lead here, and what answers on it. */

const LINKS = 'links.example.com';
const HOME = 'https://inlet.example.org';

describe('the link domain', () => {
  let h: Harness;
  let id: string;
  let fake: FakeProvider;
  let proxy: Server;
  /** What stands at the host: a proxy that does as it should, unless a test says otherwise. */
  let serve: (request: IncomingMessage) => Promise<{ status: number; headers?: Record<string, string>; body: string } | null>;
  let asked: string[] = [];
  const { originOf, timeoutMs, againMs } = linkDomainChecks;
  const web = mkdtempSync(path.join(tmpdir(), 'inlet-web-'));

  const forward = async (request: IncomingMessage, host = LINKS) => {
    const answer = await h.app.inject({ method: 'GET', url: request.url!, headers: { host } });
    return { status: answer.statusCode, body: answer.body };
  };
  beforeAll(async () => {
    mkdirSync(path.join(web, 'assets'));
    writeFileSync(path.join(web, 'index.html'), '<html lang="en" class="dark"><head><title>Inlet</title></head><body>THE INTERFACE</body></html>');
    writeFileSync(path.join(web, 'assets', 'app.js'), 'the interface');
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: HOME, INLET_EMAIL_LINK_DOMAINS: `${LINKS}, Autre.Example.com`, INLET_WEB_DIST: web });
    linkDomainChecks.againMs = 20;
    proxy = createServer((request, response) => {
      asked.push(request.url!);
      void serve(request).then((answer) => answer && response.writeHead(answer.status, answer.headers).end(answer.body));
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    linkDomainChecks.originOf = () => `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    Object.assign(linkDomainChecks, { originOf, againMs });
    rmSync(web, { recursive: true });
    proxy.closeAllConnections();
    proxy.close();
    await h.close();
  });
  afterEach(() => void (linkDomainChecks.timeoutMs = timeoutMs));
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    asked = [];
    serve = (request) => forward(request);
    id = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Shop')}/email-databases`, { name: 'Harbour' })).json().id;
  });
  const call = async (method: 'GET' | 'PUT' | 'POST', path = '', body?: unknown, status = 200) => {
    const answer = await asAdmin(h, method, `/v1/email-databases/${id}/link-domain${path}`, body);
    expect(answer.statusCode, answer.body).toBe(status);
    return answer.json();
  };

  it('is one of the operator’s, used once found to lead here, and says what to set up', async () => {
    expect(await call('GET')).toMatchObject({ domain: null, choices: [LINKS, 'autre.example.com'], inUse: false, address: HOME, dnsRecord: null, proxy: null });
    await call('PUT', '', { domain: 'evil.example' }, 400);
    await call('POST', '/check', undefined, 400);
    expect(asked).toEqual([]);
    const chosen = await call('PUT', '', { domain: LINKS });
    expect(chosen).toMatchObject({ domain: LINKS, inUse: true, address: `https://${LINKS}`, problem: null, verifiedAt: expect.any(String), dnsRecord: { type: 'CNAME', name: LINKS, value: 'inlet.example.org' }, proxy: { paths: ['/e/', '/m/', '/n/'], methods: ['GET', 'HEAD', 'POST'] } });
    expect(asked).toEqual([expect.stringMatching(/^\/e\/host\/[\w-]{32}$/)]);
    // Choosing it again changes nothing; going back does.
    await call('PUT', '', { domain: LINKS });
    expect(await call('PUT', '', { domain: null })).toMatchObject({ domain: null, inUse: false, address: HOME });
    expect((await h.ctx.db.select().from(emailActivity)).map(({ kind, details }) => [kind, details])).toEqual([['link_domain_changed', { before: null, after: LINKS }], ['link_domain_changed', { before: LINKS, after: null }]]);
  });

  it('is not used while anything else answers there', async () => {
    let nonce = '';
    let kept = '';
    const other = await createHarnessSecret();
    const impostors: [string, typeof serve, RegExp][] = [
      ['a page of its own', async () => ({ status: 200, body: '<html>Welcome</html>' }), /Something other/],
      ['null', async () => ({ status: 200, body: 'null' }), /Something other/],
      ['another deployment', async (request) => ({ status: 200, body: JSON.stringify(answerChallenge(other, request.url!.split('/').at(-1)!, LINKS)) }), /Something other/],
      ['an answer heard before', async (request) => {
        nonce ||= request.url!;
        kept ||= (await forward(request)).body;
        return { status: 200, body: request.url === nonce ? '{}' : kept };
      }, /Something other/],
      ['a redirect to us', async (request) => ({ status: 302, headers: { location: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}${request.url}` }, body: '' }), /redirect/],
      ['a proxy that hides the host', (request) => forward(request, 'inlet.example.org'), /Host header/],
      ['a sign-in', async () => ({ status: 401, body: '' }), /HTTP 401/],
      ['an endless answer', async () => ({ status: 200, body: 'x'.repeat(5_000_000) }), /Something other/],
    ];
    await call('PUT', '', { domain: LINKS });
    for (const [what, how, words] of impostors) {
      serve = how;
      if (what === 'an answer heard before') await call('POST', '/check');
      const { inUse, problem, address } = await call('POST', '/check');
      expect([inUse, address], what).toEqual([false, HOME]);
      expect(problem, what).toMatch(words);
    }
    linkDomainChecks.timeoutMs = 100;
    serve = async () => null;
    expect((await call('POST', '/check')).problem).toMatch(/did not answer/);
    serve = (request) => forward(request);
    expect((await call('POST', '/check')).inUse).toBe(true);
    const listening = linkDomainChecks.originOf;
    linkDomainChecks.originOf = () => 'http://nobody.invalid';
    expect((await call('POST', '/check')).problem).toMatch(/leads nowhere yet/);
    linkDomainChecks.originOf = listening;
  });

  const createHarnessSecret = async () => ({ ...h.ctx, env: { ...h.ctx.env, INLET_SESSION_SECRET: 'the-secret-of-another-deployment-entirely' } });

  it('carries the links of the messages that leave from then on; those sent keep theirs', async () => {
    const { senderId } = await connectFake(h.ctx, id);
    const version = await marketingVersion(h.ctx, id, senderId, 'marketing', 'Read [this](https://shop.example/a).');
    await stageBulk(h.ctx, id, 'mail.example.com', version, 1, { prefix: 'a' });
    await deliver(h.ctx);
    await call('PUT', '', { domain: LINKS });
    await stageBulk(h.ctx, id, 'mail.example.com', version, 1, { prefix: 'b', sendingId: 'cmp_2' });
    await deliver(h.ctx);
    const [before, after] = fake.accepted.map(({ html, headers }) => ({ hosts: new Set([...html!.matchAll(/https?:\/\/[^/"]+(?=\/e\/)/g)].map(([host]) => host)), header: headers.find(({ name }) => name === 'List-Unsubscribe')!.value, path: /\/e\/l\/[\w.-]+/.exec(html!)![0] }));
    expect([[...before!.hosts], [...after!.hosts]]).toEqual([[HOME], [`https://${LINKS}`]]);
    expect(after!.header).toContain(`<https://${LINKS}/e/u/`);
    // The old address goes on working, and so does either path on either host.
    for (const host of ['inlet.example.org', LINKS]) for (const { path } of [before!, after!]) expect((await h.app.inject({ method: 'GET', url: path, headers: { host } })).headers.location).toBe('https://shop.example/a');
  });

  it('serves links, pages and images, and nothing of the interface or the API', async () => {
    const on = async (host: string, method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}) => (await h.app.inject({ method, url, headers: { host, cookie: h.cookie, accept: 'text/html', ...headers } })).statusCode;
    for (const url of ['/', '/v1/health', '/v1/projects', `/v1/email-databases/${id}`, '/docs', '/openapi.json', '/f/some-form', '/assets/app.js', '/e', '//e/u/x', '/E/u/x']) {
      const answer = await h.app.inject({ method: 'GET', url, headers: { host: LINKS, cookie: h.cookie } });
      expect([answer.statusCode, answer.body], url).toEqual([404, 'Not found.\n']);
    }
    for (const host of [`${LINKS}:443`, 'LINKS.example.com', `${LINKS}.`]) expect(await on(host, 'GET', '/v1/health')).toBe(404);
    expect(await on(LINKS, 'POST', '/v1/auth/sign-in')).toBe(404);
    // Dots in a path reach no route: the router compares it as it is written.
    for (const url of ['/e/../v1/health', '/e/%2e%2e/v1/health', '/m/..%2fv1%2fhealth']) expect(await on(LINKS, 'GET', url), url).toBe(404);
    // Theirs: a page that says that a link is not valid, and a file that is not there.
    expect((await h.app.inject({ method: 'GET', url: '/e/u/nonsense', headers: { host: LINKS } })).headers['content-type']).toContain('text/html');
    expect((await h.app.inject({ method: 'GET', url: '/m/nonsense', headers: { host: LINKS } })).json().error.code).toBe('not_found');
    expect(await h.app.inject({ method: 'GET', url: '/n/nonsense', headers: { host: LINKS } })).toMatchObject({ statusCode: 404, body: expect.stringContaining('This page does not exist.') });
    expect(await on('inlet.example.org', 'GET', '/v1/health')).toBe(200);
    expect(await on('inlet.example.org', 'GET', '/e/host/short')).toBe(404);
  });

  it('never shows the interface, also where no link is served', async () => {
    const page = (host: string, url: string) => h.app.inject({ method: 'GET', url, headers: { host, accept: 'text/html' } });
    expect((await page('inlet.example.org', '/projects')).body).toContain('THE INTERFACE');
    for (const url of ['/e/', '/e/any/where', '/m/any/where', '/n/', '/n/any/where', '/n/a/b/c', '/n/%2e%2e/index.html', '/e/../index.html', '/e/%2e%2e/index.html', '/e/..%2findex.html', '/m/../assets/app.js', '/', '/assets/app.js']) {
      const answer = await page(LINKS, url);
      expect([answer.statusCode, /the interface/i.test(answer.body)], url).toEqual([404, false]);
    }
  });

  it('takes a press of one-click unsubscribe, sets no cookie, and lets nothing be kept', async () => {
    const { senderId } = await connectFake(h.ctx, id);
    await call('PUT', '', { domain: LINKS });
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 1);
    await deliver(h.ctx);
    const address = /<([^>]+)>/.exec(fake.accepted[0]!.headers.find(({ name }) => name === 'List-Unsubscribe')!.value)![1]!;
    expect(new URL(address).host).toBe(LINKS);
    const pressed = await h.app.inject({ method: 'POST', url: new URL(address).pathname, headers: { host: LINKS, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' });
    expect([pressed.statusCode, pressed.headers['set-cookie'], pressed.headers['cache-control'], pressed.headers.location]).toEqual([200, undefined, expect.stringContaining('no-store'), undefined]);
    expect((await h.ctx.db.execute<{ state: string }>(sql`select state from email_subscriptions`)).rows).toEqual([{ state: 'unsubscribed' }]);
  });

  describe('looked at again by itself', () => {
    const later = async (seconds: number) => {
      await h.ctx.db.execute(sql`update email_databases set link_domain_next_check_at = link_domain_next_check_at - make_interval(secs => ${seconds}), link_domain_checked_at = link_domain_checked_at - make_interval(secs => ${seconds})`);
      asked = [];
      await checkDueLinkDomains(h.ctx);
      return asked.length;
    };
    const incidents = async (of = id) => (await h.ctx.db.select().from(emailIncidents).where(eq(emailIncidents.emailDatabaseId, of)).orderBy(emailIncidents.openedAt)).map(({ kind, figures, closedAt }) => `${kind} ${String(figures.about)} ${closedAt ? 'over' : 'open'}`);
    const broken: typeof serve = async () => ({ status: 502, body: 'Bad gateway' });

    it('daily while it answers; when it stops, new messages lead to the deployment, somebody is told once, and it is used again as soon as it is back', async () => {
      expect((await asAdmin(h, 'PATCH', `/v1/email-databases/${id}/slack-notifications`, { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T0/B0/x' })).statusCode).toBe(200);
      await call('PUT', '', { domain: LINKS });
      expect(await later(23 * 3_600)).toBe(0);
      expect(await later(3_700)).toBe(1);
      expect([await call('GET'), await incidents()]).toMatchObject([{ inUse: true, problem: null }, []]);

      serve = broken;
      // Asked twice before it is believed.
      expect(await later(86_400)).toBe(2);
      expect(await call('GET')).toMatchObject({ domain: LINKS, inUse: false, address: HOME, problem: expect.stringContaining('HTTP 502'), nextCheckAt: expect.any(String) });
      expect(await incidents()).toEqual(['domain link_domain open']);
      const waits: number[] = [];
      for (let n = 0; n < 9; n += 1) {
        const row = await databaseRow(h.ctx, id);
        waits.push(Math.round((row.linkDomainNextCheckAt!.getTime() - row.linkDomainCheckedAt!.getTime()) / 1_000));
        expect(await later(waits.at(-1)!)).toBe(1);
      }
      expect(waits).toEqual([60, 120, 240, 480, 960, 1_920, 3_600, 3_600, 3_600]);
      expect(await incidents()).toEqual(['domain link_domain open']);

      serve = (request) => forward(request);
      await later(3_600);
      expect(await call('GET')).toMatchObject({ inUse: true, address: `https://${LINKS}`, problem: null });
      expect(await incidents()).toEqual(['domain link_domain over']);
      expect(await later(23 * 3_600)).toBe(0);
      const [incident] = await h.ctx.db.select().from(emailIncidents);
      const said = (resolution: boolean) => JSON.stringify(buildEmailSlackMessage('email_domain_problem', { databaseName: 'Harbour', databaseUrl: 'https://x', incident: incident!, resolution, keyLabel: null, endedBy: null, settings: { messageTitle: null, channel: null, username: null, iconEmoji: null } }));
      expect(said(false)).toContain('the link domain links.example.com no longer answers as Inlet. Something other than this deployment answers at links.example.com (HTTP 502).');
      expect(said(false)).toContain('lead to inlet.example.org until it does.');
      expect(said(true)).toContain('links lead to links.example.com again.');
      const told = await h.ctx.db.execute<{ kind: string; resolution: boolean }>(sql`select kind, analytics_resolution as resolution from notification_deliveries where email_incident_id is not null order by id`);
      expect(told.rows).toEqual([{ kind: 'email_domain_problem', resolution: false }, { kind: 'email_domain_problem', resolution: true }]);
    });

    it('a moment without an answer, as when the proxy or this server starts, changes nothing', async () => {
      await call('PUT', '', { domain: LINKS });
      let first = true;
      serve = async (request) => (first ? ((first = false), { status: 502, body: '' }) : forward(request));
      expect(await later(90_000)).toBe(2);
      expect([await call('GET'), await incidents()]).toMatchObject([{ inUse: true, problem: null }, []]);
    });

    it('one that was never found is looked for as well, without an incident, and used from then on', async () => {
      serve = broken;
      expect(await call('PUT', '', { domain: LINKS })).toMatchObject({ inUse: false, problem: expect.stringContaining('502') });
      expect([await later(60), await incidents()]).toEqual([1, []]);
      serve = (request) => forward(request);
      expect(await later(120)).toBe(1);
      expect([await call('GET'), await incidents()]).toMatchObject([{ inUse: true, problem: null }, []]);
    });

    it('two email databases on one host are asked about once, and each is told', async () => {
      const other = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Other')}/email-databases`, { name: 'Quay' })).json().id as string;
      await call('PUT', '', { domain: LINKS });
      expect((await asAdmin(h, 'PUT', `/v1/email-databases/${other}/link-domain`, { domain: LINKS })).statusCode).toBe(200);
      serve = broken;
      expect(await later(90_000)).toBe(2);
      expect([await incidents(), await incidents(other)]).toEqual([['domain link_domain open'], ['domain link_domain open']]);
      // Somebody who chooses another, or takes the operator’s host away, ends it in silence.
      await call('PUT', '', { domain: null });
      expect([await incidents(), await incidents(other)]).toEqual([['domain link_domain over'], ['domain link_domain open']]);
      await checkDueLinkDomains({ ...h.ctx, env: { ...h.ctx.env, linkDomains: ['autre.example.com'] } });
      expect(await incidents(other)).toEqual(['domain link_domain over']);
    });

    it('a batch sent again keeps the host it was first sent with, byte for byte, while new messages lead to the deployment (EM-222)', async () => {
      fake.use(BATCHES_WITH_KEYS);
      const { senderId } = await connectFake(h.ctx, id, { capabilities: fake.capabilities });
      const version = await marketingVersion(h.ctx, id, senderId, 'marketing', 'Read [this](https://shop.example/a).');
      await call('PUT', '', { domain: LINKS });
      await stageBulk(h.ctx, id, 'mail.example.com', version, 2, { prefix: 'a' });
      // The provider takes them, and its answer is lost.
      fake.answer = (sent) => (fake.accept(sent), every(sent.messages, { outcome: 'unknown', diagnostic: 'The answer was lost' }));
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 2 });
      serve = broken;
      await later(90_000);
      fake.answer = () => undefined;
      await h.ctx.db.execute(sql`update email_send_batches set resolve_at = now()`);
      await stageBulk(h.ctx, id, 'mail.example.com', version, 1, { prefix: 'b', sendingId: 'cmp_2' });
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 3 });
      expect(fake.accepted).toHaveLength(3);
      const [first, again, fresh] = [0, 1, 2].map((n) => fake.calls.sort((a, b) => a.at - b.at || a.messages.length - b.messages.length)[n]!).sort((a, b) => b.messages.length - a.messages.length || a.at - b.at);
      expect(again!.messages).toEqual(first!.messages);
      const hosts = (html: string) => [...new Set([...html.matchAll(/https?:\/\/[^/"]+(?=\/e\/)/g)].map(([host]) => host))];
      expect([hosts(again!.messages[0]!.html!), hosts(fresh!.messages[0]!.html!)]).toEqual([[`https://${LINKS}`], [HOME]]);
      expect((await batchesOf(h.ctx, id)).map(({ request }) => request.linkBase).sort()).toEqual([HOME, `https://${LINKS}`]);
      expect(await messagesOf(h.ctx, id)).toHaveLength(3);
    });

    it('where readers cannot open the deployment’s own address, links stay on the link domain: they work once it is back', async () => {
      await call('PUT', '', { domain: LINKS });
      const inside = { ...h.ctx, env: { ...h.ctx.env, INLET_PUBLIC_URL: 'http://10.0.0.5:3000' } };
      serve = broken;
      await h.ctx.db.execute(sql`update email_databases set link_domain_next_check_at = now()`);
      await checkDueLinkDomains(inside);
      expect(emailPublicUrl(inside, await databaseRow(h.ctx, id), '/x')).toBe(`https://${LINKS}/x`);
      expect(await incidents()).toEqual(['domain link_domain open']);
      expect(await call('GET')).toMatchObject({ inUse: true, problem: expect.stringContaining('502') });
      const { checks } = (await asAdmin(h, 'POST', `/v1/email-databases/${id}/preflight`, { kind: 'marketing', content: { en: { format: 'text', subject: 's', preheader: '', text: 'x' } } })).json();
      expect(checks.find(({ check }: { check: string }) => check === 'public_address')).toMatchObject({ status: 'warning', findings: [{ message: expect.stringContaining(LINKS) }] });
      serve = (request) => forward(request);
      await h.ctx.db.execute(sql`update email_databases set link_domain_next_check_at = now()`);
      await checkDueLinkDomains(inside);
      expect(await incidents()).toEqual(['domain link_domain over']);
    });
  });

  it('is given up when the operator takes it off the list', async () => {
    await call('PUT', '', { domain: LINKS });
    const without = { ...h.ctx, env: { ...h.ctx.env, linkDomains: [] } };
    expect(emailPublicUrl(without, await databaseRow(h.ctx, id), '/x')).toBe(`${HOME}/x`);
    expect((await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, id)))[0]!.linkDomain).toBe(LINKS);
  });

  it('refuses a list at start that could never work or would shut everybody out', () => {
    const list = (value: string) => () => loadEnv({ ...TEST_ENV, INLET_EMAIL_LINK_DOMAINS: value }).linkDomains;
    expect(list('')()).toEqual([]);
    expect(list(' A.example.com ,b.example.com,')()).toEqual(['a.example.com', 'b.example.com']);
    for (const wrong of ['https://a.example.com', 'a.example.com:8443', 'a.example.com/x', 'localhost', '10.0.0.1', '*.example.com']) expect(list(wrong), wrong).toThrow('INLET_EMAIL_LINK_DOMAINS');
    expect(() => loadEnv({ ...TEST_ENV, INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_EMAIL_LINK_DOMAINS: 'inlet.example.com' })).toThrow('nobody could sign in');
  });
});
