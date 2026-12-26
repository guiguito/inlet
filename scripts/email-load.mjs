/**
 * The Email load test (Email PRD 9.3 "Scale and Budgets": "A test sends the reference campaign to the test
 * connection while the crash and config load tests run"). It drives a running Inlet over HTTP and prints each
 * budget with what was measured. CONTRIBUTING.md, "Load tests", says how to run it on the bundled stack.
 *
 *   node scripts/email-load.mjs setup      # a project, two keys, a crash database, an email database of 200,000 contacts and 2,000,000 messages
 *   node scripts/email-load.mjs reads      # the segment counts, the search and the reports, nothing else running
 *   node scripts/email-load.mjs campaign   # receipts alone, then beside 100,000 marketing messages staged, sent, paused and resumed, with pages of the interface and 100 crash reports a second
 *   node scripts/email-load.mjs room       # after a campaign: what its page asks every three seconds, and its report
 *   node scripts/email-load.mjs pages      # the subscribe page, its form, an issue and the feed of a newsletter, under many visitors
 *
 * `setup` writes straight into PostgreSQL. The campaign is written and sent through the API, with the content of a published template, to a
 * list of its own, everybody at once. Its audience, queue, renderer and test connection are the product's. LOAD_CAMPAIGN=1 writes to one person.
 *
 * Environment: LOAD_API (http://127.0.0.1:3000), LOAD_ADMIN_EMAIL, LOAD_ADMIN_PASSWORD, LOAD_DATABASE_URL (the same PostgreSQL),
 * LOAD_STATE (.dev/email-load.json), LOAD_CONTACTS (200000), LOAD_MESSAGES (2000000), LOAD_RECEIVED (30 past campaigns for each contact), LOAD_CAMPAIGN (100000),
 * LOAD_SECONDS (60: how long receipts are sent, at least), LOAD_RECEIPTS (8 a second: a key sends 600 a minute at most),
 * LOAD_CRASHES (100 reports a second, each from an address of its own, which the API believes when it trusts this client as its proxy),
 * LOAD_PAGES (1 a second: what somebody looks at meanwhile), LOAD_QUIET (20 seconds of receipts alone, before the campaign), LOAD_VISITORS (50 at once, each from an address of its own as the crashes),
 * LOAD_PROBE (http://127.0.0.1:9464: scripts/config-load-probe.mjs in the API, for its memory; empty for none).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = (process.env.LOAD_API ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const STATE = process.env.LOAD_STATE ?? path.join(repoRoot, '.dev', 'email-load.json');
const number = (name, otherwise) => Number(process.env[name] ?? otherwise);
const CONTACTS = number('LOAD_CONTACTS', 200_000);
const MESSAGES = number('LOAD_MESSAGES', 2_000_000);
const RECEIVED = number('LOAD_RECEIVED', 30);
const CAMPAIGN = number('LOAD_CAMPAIGN', 100_000);
const SECONDS = number('LOAD_SECONDS', 60);
const RECEIPTS = number('LOAD_RECEIPTS', 8);
const CRASHES = number('LOAD_CRASHES', 100);
const PAGES = number('LOAD_PAGES', 1);
const QUIET = number('LOAD_QUIET', 20);
const VISITORS = number('LOAD_VISITORS', 50);
const PROBE = (process.env.LOAD_PROBE ?? 'http://127.0.0.1:9464').replace(/\/$/, '');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const percentile = (values, share) => (values.length === 0 ? null : Math.round([...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * share) - 1)]));
const told = (values) => ({ n: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), max: percentile(values, 1) });

const db = new pg.Client({ connectionString: process.env.LOAD_DATABASE_URL });
if (!process.env.LOAD_DATABASE_URL) throw new Error('LOAD_DATABASE_URL, the PostgreSQL of the running Inlet, is needed.');
await db.connect();

const signIn = await fetch(`${API}/v1/auth/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: process.env.LOAD_ADMIN_EMAIL, password: process.env.LOAD_ADMIN_PASSWORD }) });
if (!signIn.ok) throw new Error(`sign-in answered ${signIn.status}`);
const cookie = signIn.headers.getSetCookie().map((one) => one.split(';')[0]).join('; ');

/** One request, with its time to the end of the answer. */
async function call(method, url, body, headers = { cookie }) {
  const began = performance.now();
  const response = await fetch(`${API}${url}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch((error) => {
    // Node closes a connection at rest after five seconds, now and then just as a request takes it: counted, and not the end of the run.
    if (error.cause?.code !== 'UND_ERR_SOCKET') throw error;
    return new Response('The connection was closed.', { status: 599 });
  });
  const text = await response.text();
  return { ms: performance.now() - began, status: response.status, json: () => JSON.parse(text), text };
}
async function made(method, url, body) {
  const answer = await call(method, url, body);
  if (answer.status >= 300) throw new Error(`${method} ${url} answered ${answer.status}: ${answer.text}`);
  return answer.json();
}

async function setup() {
  const { id: project } = await made('POST', '/v1/projects', { name: `Email load ${new Date().toISOString()}` });
  const { secret } = await made('POST', `/v1/projects/${project}/credentials`, { type: 'secret', label: 'Load' });
  const { secret: publishable } = await made('POST', `/v1/projects/${project}/credentials`, { type: 'publishable', label: 'Load' });
  const { id: crash } = await made('POST', `/v1/projects/${project}/crash-databases`, { name: 'Crashes' });
  const { id } = await made('POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' });
  const list = (await made('GET', `/v1/email-databases/${id}/lists`)).lists[0].id;
  const began = Date.now();
  // One attribute through the API, so that its name is known to the segments.
  await made('POST', `/v1/email-databases/${id}/contacts`, { address: 'first@example.com', attributes: { plan: 'pro', seats: 5 }, tags: { add: ['beta'] } });
  await db.query(`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, user_id, first_name, last_name, company, language, attributes, tracking_choice, source, created_at)
    select 'ctc_' || $1 || i, $1, 'person' || i || '@example.com', 'person' || i || '@example.com', md5($1 || i), case when i % 2 = 0 then 'user-' || i end, (array['Ada','Élodie','Bob',null])[1 + i % 4], 'Name' || i % 1000, case when i % 3 = 0 then 'Company ' || i % 500 end,
      (array['fr','en','de'])[1 + i % 3], jsonb_build_object('plan', (array['pro','free','team'])[1 + i % 3], 'seats', i % 40), (case when i % 5 = 0 then 'granted' else 'unknown' end)::inlet_email_tracking_choice, 'import', now() - i * interval '3 minutes' from generate_series(1, ${CONTACTS}) i`, [id]);
  await db.query(`insert into email_contact_tags select 'ctc_' || $1 || i, t, t, $1 from generate_series(1, ${CONTACTS}) i, unnest(array['beta','vip']) t where hashtext(i || t) % 3 = 0`, [id]);
  await db.query(`insert into email_subscriptions (contact_id, list_id, state, source) select id, $2, 'subscribed', 'import' from email_contacts where email_database_id = $1 on conflict do nothing`, [id, list]);
  // A month of the reference workload, as it stands once delivered: each contact had ten messages, five of campaigns and five of twenty templates. A fifth accept individual tracking.
  await db.query(`
    insert into email_messages (id, email_database_id, contact_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state, accepted_at, delivered_at, bounced_at, bounce_class, connection_id, language, created_at, state_at, tracked_individually, first_clicked_at, last_clicked_at)
    select 'msg_' || $1 || i, $1, 'ctc_' || $1 || (i % ${CONTACTS} + 1), 'person' || (i % ${CONTACTS} + 1) || '@example.com', 'person' || (i % ${CONTACTS} + 1) || '@example.com', 'd' || i % 300 || '.example', (case when bulk then 'campaign' else 'transactional' end)::inlet_email_sending_kind, case when bulk then 'cmp_load' || slot else 'tpl_load' || i % 20 end, (case when bulk then 'marketing' else 'transactional' end)::inlet_email_stream, 'mail.example.com', 1,
      (case when i % 100 = 0 then 'bounced' when i % 100 = 1 then 'accepted' else 'delivered' end)::inlet_email_message_state, t, case when i % 100 > 1 then t end, case when i % 100 = 0 then t end, (case when i % 100 = 0 then 'hard' end)::inlet_email_bounce_class, 'ecn_load', 'en', t, t,
      bulk and i % 5 = 4, case when bulk and i % 100 = 14 then t end, case when bulk and i % 100 = 14 then t end
    from (select i, i / ${CONTACTS} as slot, (i / ${CONTACTS}) % 2 = 0 as bulk, now() - i * interval '30 days' / ${MESSAGES} as t from generate_series(1, ${MESSAGES}) i) s`, [id]);
  await db.query(`
    insert into email_counters (email_database_id, sending_id, dimension, value, day, stream, sending_kind, recipients, attempted, accepted, delivered, bounced_hard, clicks)
    select $1, 'tpl_load' || t, k.dimension, k.value, current_date - d, 'transactional', 'transactional', 100, 100, 99, 97, 1, 5
    from generate_series(0, 394) d, generate_series(0, 19) t, (select 'total' as dimension, '' as value union all select 'sender_domain', 'mail.example.com' union all select 'domain', 'd' || i || '.example' from generate_series(1, 117) i union all select 'link', 'lnk_' || i from generate_series(1, 50) i) k
    where t = 0 or k.dimension in ('total', 'sender_domain') or (k.dimension = 'domain' and d % 4 = 0)`, [id]);
  // What segments ask of the past: campaigns each contact received, one every four days.
  await db.query(`insert into email_recipients (contact_id, sending_id, sending_kind, list_id, received_at) select 'ctc_' || $1 || i, 'cmp_past' || s, 'campaign', $2, now() - s * interval '4 days' - interval '1 hour' from generate_series(1, ${RECEIVED}) s, generate_series(1, ${CONTACTS}) i where hashtext(s || 'x' || i) % 10 <> 0`, [id, list]);
  await db.query('vacuum analyze');
  const { id: template, revision } = await made('POST', `/v1/email-databases/${id}/templates`, { starter: 'product-launch' });
  await made('POST', `/v1/email-databases/${id}/templates/${template}/publish`, { revision });
  mkdirSync(path.dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ project, id, list, crash, secret, publishable, template }));
  const [{ size }] = (await db.query('select pg_size_pretty(pg_database_size(current_database())) as size')).rows;
  console.log(`seeded in ${Math.round((Date.now() - began) / 1000)} s: ${size}`);
}

const state = () => JSON.parse(readFileSync(STATE, 'utf8'));
const rule = (...rules) => ({ definition: { groups: [{ rules }] } });

/** The reads a person waits for. The first of each warms the caches and is left out. */
const READS = (id) => ({
  'segment: an attribute, a list, a tag (1 s)': ['POST', '/segments/preview', rule({ field: 'attribute', key: 'plan', operator: 'equals', value: 'pro' }, { field: 'list', list: id.list, operator: 'equals', value: 'subscribed' }, { field: 'tag', operator: 'not_equals', value: 'vip' })],
  'segment: part of a name (1 s)': ['POST', '/segments/preview', rule({ field: 'company', operator: 'contains', value: 'pany 12' })],
  'segment: received in 7 days (5 s)': ['POST', '/segments/preview', rule({ field: 'engagement', operator: 'received', days: 7 })],
  'segment: never received (5 s)': ['POST', '/segments/preview', rule({ field: 'engagement', operator: 'not_received' })],
  'segment: did not click in 30 days (5 s)': ['POST', '/segments/preview', rule({ field: 'engagement', operator: 'not_clicked', days: 30 })],
  'search: part of an address (300 ms)': ['POST', '/contacts/search', { search: 'son1234' }],
  'search: a tag and a language (300 ms)': ['POST', '/contacts/search', { tag: 'beta', language: 'fr' }],
  'report of a template (300 ms)': ['GET', '/reports/transactional/tpl_load0'],
  'report of a template, everything (300 ms)': ['GET', '/reports/transactional/tpl_load0?preset=all'],
  'reports, every template (300 ms)': ['GET', '/reports/transactional'],
  'Overview (no budget)': ['GET', '/overview'],
  'the log (no budget)': ['POST', '/messages/search', {}],
});

async function reads(times = 20) {
  const s = state();
  const figures = {};
  for (const [name, [method, url, body]] of Object.entries(READS(s))) {
    const took = [];
    let answered;
    for (let k = 0; k <= times; k += 1) {
      const answer = await call(method, `/v1/email-databases/${s.id}${url}`, body);
      if (answer.status !== 200) throw new Error(`${url} answered ${answer.status}: ${answer.text}`);
      if (k > 0) took.push(answer.ms);
      answered = answer.json().total;
    }
    figures[name] = { ...told(took), contacts: answered };
  }
  console.table(figures);
}

const envelope = (n) => ({
  eventId: randomBytes(16).toString('hex'), timestamp: new Date().toISOString(), sdk: { name: 'inlet-sdk', version: '0.5.0' }, platform: 'browser', kind: 'exception', release: { version: `1.${n % 5}.0` }, os: { name: 'macOS', version: '15.1', arch: 'arm64' }, user: { id: `user-${n % 5000}` },
  exception: { type: 'TypeError', message: 'Cannot read properties of undefined', handled: false, frames: Array.from({ length: 12 }, (_, k) => ({ function: `step${n % 200}_${k}`, file: '/app/dist/cart.js', line: k + 1, col: 4, inApp: k < 8 })) },
});

/** Calls `one(n)` at a fixed rate, whatever the answers take, until `until()`. */
async function steadily(perSecond, until, one) {
  if (perSecond === 0) return;
  const began = performance.now();
  const under = new Set();
  for (let n = 0; !until(); n += 1) {
    const wait = began + (n * 1000) / perSecond - performance.now();
    if (wait > 0) await sleep(wait);
    const run = one(n).finally(() => under.delete(run));
    under.add(run);
  }
  await Promise.all(under);
}

async function campaign() {
  const s = state();
  const base = `/v1/email-databases/${s.id}`;
  const key = { authorization: `Bearer ${s.secret}` };
  const sample = (await made('GET', `${base}/senders`)).senders.find((one) => one.sample);
  await made('PATCH', `${base}/senders/${sample.id}`, { postalAddress: '1 Quay Street' });
  const { id: list } = await made('POST', `${base}/lists`, { name: `Launch ${Date.now()}` });
  await db.query(`insert into email_subscriptions (contact_id, list_id, state, source) select id, $2, 'subscribed', 'import' from (select id from email_contacts where email_database_id = $1 order by address_hash limit $3) c`, [s.id, list, CAMPAIGN]);
  await db.query('analyze email_subscriptions');
  const { id: run } = await made('POST', `${base}/campaigns`, { name: 'Launch', listId: list, templateId: s.template, skipFirstTenth: true });
  if (PROBE) await fetch(`${PROBE}/reset`, { method: 'POST' });
  await sleep(5_000);

  const { audience, sendable, checks } = await made('POST', `${base}/sendings/${run}/preflight`, {});
  if (!sendable) throw new Error(`pre-flight failed: ${JSON.stringify(checks.filter(({ status }) => status === 'failure'))}`);

  // Each receipt belongs to what was going on as it was asked for: nothing, the staging, or the campaign that leaves.
  const began = Date.now();
  let pressed = Number.POSITIVE_INFINITY;
  let staged = Number.POSITIVE_INFINITY;
  let left = audience.recipients;
  let paused = null;
  let over = false;
  const phaseAt = (at) => (at < pressed ? 'nothing else' : at < staged ? 'staging' : 'the campaign');
  const done = () => over;
  const quiet = () => Date.now() < pressed;
  const dbNow = async () => (await db.query('select now() as at')).rows[0].at.getTime();
  const watch = (async () => {
    await sleep(QUIET * 1_000);
    // Hub 9.3: a hundred thousand are drawn and staged within thirty seconds, from the press.
    pressed = Date.now();
    await made('POST', `${base}/sendings/${run}/send`, { confirmRecipientCount: audience.recipients });
    while ((await db.query('select staged_at from email_sendings where id = $1', [run])).rows[0].staged_at === null) await sleep(200);
    staged = Date.now();
    while (left > 0 || Date.now() - staged < SECONDS * 1_000) {
      await sleep(1_000);
      left = Number((await db.query(`select count(*) as n from email_messages where sending_id = $1 and state in ('pending', 'queued', 'sending')`, [run])).rows[0].n);
      if (Date.now() - staged > 1_800_000) throw new Error(`${left} messages are still queued after half an hour`);
      if (paused || left === 0 || left > audience.recipients * 0.7) continue;
      // EM-228: a pause takes effect within five seconds. The last attempt that began after the press says when it did.
      const asked = await dbNow();
      const answered = (await call('POST', `${base}/sendings/${run}/pause`, {})).ms;
      await sleep(8_000);
      const [{ last, attempted }] = (await db.query('select max(last_attempt_at) as last, count(last_attempt_at)::int as attempted from email_messages where sending_id = $1', [run])).rows;
      await sleep(4_000);
      const later = (await db.query('select count(last_attempt_at)::int as n from email_messages where sending_id = $1', [run])).rows[0].n;
      paused = { answeredInMs: Math.round(answered), lastAttemptAfterMs: Math.max(0, last.getTime() - asked), attemptedWhilePaused: later - attempted, waiting: audience.recipients - later };
      await made('POST', `${base}/sendings/${run}/resume`, {});
    }
  })().finally(() => (over = true));

  const requests = { 'nothing else': [], staging: [], 'the campaign': [] };
  const crashes = [];
  const pages = [];
  const reflected = [];
  const refused = {};
  const count = (what, status) => (refused[`${what} ${status}`] = (refused[`${what} ${status}`] ?? 0) + 1);
  const content = { en: { format: 'blocks', subject: 'Order {{value.order}}', preheader: 'It left', markdown: 'Hello, your order {{value.order}} left.\n\n[CTA: Follow it -> https://shop.example/{{value.order}}]' } };
  await Promise.all([
    watch,
    steadily(RECEIPTS, done, async (n) => {
      const phase = phaseAt(Date.now());
      const answer = await call('POST', `${base}/messages`, { to: `buyer${n}@example.com`, values: { order: `A-${n}` }, labels: ['receipts'], content }, { ...key, 'idempotency-key': `${run}-${n}` });
      if (answer.status === 202) requests[phase].push(answer.ms);
      else count('receipt', answer.status);
    }),
    steadily(CRASHES, done, async (n) => {
      if (quiet()) return;
      const answer = await call('POST', `/v1/crash-databases/${s.crash}/reports`, envelope(n), { authorization: `Bearer ${s.publishable}`, 'x-forwarded-for': `81.${n % 250}.${(n >> 8) % 250}.7` });
      if (answer.status < 300) crashes.push(answer.ms);
      else count('crash', answer.status);
    }),
    // What somebody looks at meanwhile: one page a second.
    steadily(PAGES, done, async (n) => {
      if (quiet()) return;
      const [url, body] = [['/overview'], ['/reports/transactional/tpl_load0'], ['/contacts/search', { search: 'son1234' }], ['/messages/search', {}]][n % 4];
      const answer = await call(body ? 'POST' : 'GET', `${base}${url}`, body);
      if (answer.status === 200) pages.push(answer.ms);
      else count('page', answer.status);
    }),
    // From the moment the provider took a message to the report that says it was delivered: longer than the way of its event alone.
    (async () => {
      const delivered = async () => (await call('GET', `${base}/reports/label/seen?test=true&preset=today`)).json().figures?.delivered ?? 0;
      while (quiet()) await sleep(200);
      for (let n = 0; !done(); n += 1) {
        const before = await delivered();
        const { id: message } = await made('POST', `${base}/messages`, { to: `seen${n}@example.com`, values: { order: `S-${n}` }, labels: ['seen'], content });
        while ((await delivered()) <= before) await sleep(100);
        const [{ ms }] = (await db.query(`select extract(epoch from now() - accepted_at) * 1000 as ms from email_messages where id = $1`, [message])).rows;
        reflected.push(Number(ms));
        await sleep(2_000);
      }
    })(),
  ]);

  const [bulk] = (await db.query(`select count(*)::int as accepted, extract(epoch from max(accepted_at) - min(accepted_at))::float as seconds, count(*) filter (where attempts > 1)::int as again from email_messages where sending_id = $1 and accepted_at is not null`, [run])).rows;
  const states = (await db.query(`select state, count(*)::int as n from email_messages where sending_id = $1 group by 1 order by 1`, [run])).rows;
  const receipts = (await db.query(`select created_at as at, extract(epoch from accepted_at - created_at)::float * 1000 as ms from email_messages where email_database_id = $1 and $2 = any(labels) and created_at > $3`, [s.id, 'receipts', new Date(began - 1_000)])).rows;
  const handed = Object.groupBy(receipts, ({ at }) => phaseAt(at.getTime()));
  console.table({
    ...Object.fromEntries(Object.entries(requests).map(([phase, took]) => [`receipt beside ${phase}: answered (100 ms)`, told(took)])),
    ...Object.fromEntries(Object.keys(requests).map((phase) => [`receipt beside ${phase}: handed to the provider (2 s)`, told((handed[phase] ?? []).map(({ ms }) => ms ?? Number.POSITIVE_INFINITY))])),
    'an outcome in the report (10 s)': told(reflected),
    'crash report taken, from the client (50 ms on the server)': told(crashes),
    'a page of the interface': told(pages),
  });
  console.log({ campaign: states, perSecond: Math.round(bulk.accepted / (bulk.seconds - (paused ? 12 : 0))), attemptedAgain: bulk.again, 'staged in ms (30 s)': staged - pressed, 'paused (5 s)': paused, refused });
  if (PROBE) {
    const { seconds, fetches } = await (await fetch(`${PROBE}/read`)).json();
    // With LOAD_PROBE_MATCH='^POST .*/messages$' in the API: the receipts on the server, without the way to it.
    if (fetches.length > 0) console.log({ 'answered, on the server': told(fetches.map(([, ms]) => ms)) });
    const rss = seconds.map((one) => one.rssMb ?? one.rss);
    console.log({ rssBeforeMb: Math.round(Math.max(...rss.slice(0, 4))), rssPeakMb: Math.round(Math.max(...rss)), cpuMeanPercent: Math.round(seconds.reduce((sum, one) => sum + (one.cpuPercent ?? one.cpu ?? 0), 0) / seconds.length) });
  }
}

/** EM-670: what the page of a campaign reads every three seconds, and its report every ten. It reads the newest. */
async function room(times = 40) {
  const s = state();
  const base = `/v1/email-databases/${s.id}`;
  const { campaigns } = await made('GET', `${base}/campaigns?limit=1`);
  const run = campaigns[0].id;
  const figures = {};
  for (const [name, url] of Object.entries({ 'the campaign, every 3 s': `/campaigns/${run}`, 'its report (300 ms)': `/reports/campaign/${run}?test=true`, 'the list, every 5 s': '/campaigns?limit=50' })) {
    const took = [];
    for (let n = 0; n <= times; n += 1) {
      const answer = await call('GET', `${base}${url}`);
      if (answer.status !== 200) throw new Error(`${url} answered ${answer.status}: ${answer.text}`);
      if (n > 0) took.push(answer.ms);
      await sleep(100);
    }
    figures[name] = told(took);
  }
  const people = (await db.query('select count(*)::int as n from email_messages where sending_id = $1', [run])).rows[0].n;
  console.log({ state: campaigns[0].state, messages: people });
  console.table(figures);
}

/** EM-461 to EM-480: visitors who each ask for the next page as soon as they have the last one. Inlet must believe `X-Forwarded-For` (INLET_TRUSTED_PROXIES). */
async function pages() {
  const s = state();
  const base = `/v1/email-databases/${s.id}`;
  for (const { id } of (await made('GET', `${base}/senders`)).senders) await made('PATCH', `${base}/senders/${id}`, { postalAddress: '1 Quay Street' });
  const newsletter = await made('POST', `${base}/newsletters`, { name: `Tides ${Date.now()}`, description: 'The sea, weekly.' });
  const markdown = Array.from({ length: 20 }, (_, n) => `## Part ${n + 1}\n\nThe boats left before dawn and came back with the tide. [Read on](https://shop.example/${n})`).join('\n\n');
  for (let n = 1; n <= 10; n += 1) {
    const issue = await made('POST', `${base}/newsletters/${newsletter.id}/issues`, { name: `Issue ${n}`, content: { en: { format: 'blocks', subject: `Tide ${n}`, preheader: 'High water', markdown } } });
    await made('POST', `${base}/issues/${issue.id}/publish-web`, { revision: issue.revision });
  }
  const { issues } = await made('GET', `${base}/newsletters/${newsletter.id}/issues`);
  const page = `/n/${newsletter.slug}`;
  const asks = {
    'the subscribe page': () => ['GET', page],
    'an issue': (n) => ['GET', `${page}/${issues[n % issues.length].issue.slug}`],
    'the feed': () => ['GET', `${page}/feed.xml`],
    'the form (a beat of 400 ms)': (n) => ['POST', `${page}/subscribe`, `email=visitor${Date.now()}x${n}@example.com`],
  };
  const figures = {};
  for (const [name, ask] of Object.entries(asks)) {
    const took = [];
    const answers = {};
    const visitors = name.startsWith('the form') ? Math.min(VISITORS, 20) : VISITORS;
    const began = performance.now();
    let n = 0;
    await Promise.all(Array.from({ length: visitors }, async () => {
      while (performance.now() - began < 15_000) {
        const [method, url, body] = ask((n += 1));
        const from = performance.now();
        const answer = await fetch(`${API}${url}`, { method, headers: { 'x-forwarded-for': `82.${n % 250}.${(n >> 8) % 250}.7`, ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, ...(body ? { body } : {}) });
        await answer.text();
        took.push(performance.now() - from);
        answers[answer.status] = (answers[answer.status] ?? 0) + 1;
      }
    }));
    if (!answers[200]) throw new Error(`${name} answered ${JSON.stringify(answers)}`);
    figures[name] = { visitors, ...told(took), perSecond: Math.round(took.length / ((performance.now() - began) / 1_000)), answers: JSON.stringify(answers) };
  }
  console.table(figures);
}

const step = { setup, reads, campaign, room, pages }[process.argv[2]];
if (!step) throw new Error('Name a step: setup, reads, campaign, room or pages.');
try {
  await step();
} finally {
  await db.end();
}
