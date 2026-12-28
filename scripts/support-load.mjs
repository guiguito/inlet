/**
 * The Customer Support load test (Customer Support PRD 9.4 "Scale and Budgets"), and the server that is killed while people
 * write (section 11). It drives a running Inlet over HTTP. CONTRIBUTING.md, "Load tests", says how to run it on the bundled
 * stack held to 2 vCPU and 4 GB; DECISIONS 38.22 has the last figures.
 *
 *   node scripts/support-load.mjs setup       # a project, 20 members, a support database of 200,000 conversations and 1,500,000 entries
 *   node scripts/support-load.mjs context     # after setup: what the other databases of the project hold of the same people, for the panel
 *   node scripts/support-load.mjs run         # 400 polls a second alone, their queries counted, then with members, messages, replies, searches and reports
 *   node scripts/support-load.mjs crash [5]   # kills the server that many times while 20 clients write and 5 members reply
 *
 * `run` switches on a reply target of 4 hours and the ratings, and has five members ask a report every ten seconds. The figures of
 * what `setup` wrote are made by the worker when Inlet starts: restart it between the two. With `context`, `run` asks for the parts of the panel (SU-100 to SU-103) with each conversation a member opens, all at once, as the page
 * does. `setup` writes the conversations straight into PostgreSQL: give it a deployment you can throw away. `crash` makes a database of
 * its own and needs LOAD_CONTAINER, the container of Inlet, which it kills with SIGKILL and starts again. It exits with 1 when a
 * check fails, and `run` when a request was refused. A budget that is missed ends nothing: a loaded machine misses it by itself, so
 * read the load average beside it.
 *
 * Environment: LOAD_API (http://127.0.0.1:3000), LOAD_ADMIN_EMAIL, LOAD_ADMIN_PASSWORD, LOAD_DATABASE_URL (the same PostgreSQL),
 * LOAD_STATE (.dev/support-load.json), LOAD_OUT (.dev/support-load, the JSON reports), LOAD_CONVERSATIONS (200000, of 7.5 entries each),
 * LOAD_SECONDS (120, the whole workload), LOAD_POLLS_SECONDS (30, the polls alone), LOAD_APPS (2000), LOAD_RATE (400 polls a second),
 * LOAD_WRITES (2 messages a second; the reference day of 1,000 conversations has 0.1), LOAD_OFFICE (1: the members share one address, as in
 * an office; 0: one each), LOAD_PROBE (http://127.0.0.1:9464: scripts/config-load-probe.mjs in the API with
 * LOAD_PROBE_MATCH='^GET .*\/client\/conversations', for the server's own time; empty for none),
 * LOAD_CLICKHOUSE (for `context`: the event store Inlet writes to, with its writer's name and password, such as
 * http://inlet:inletanalytics@127.0.0.1:58123; empty for no usage), LOAD_EVENTS (10000000 events of others, over ten days),
 * LOAD_SES (for `run`: the port where this script stands for Amazon SES, such as 9480; empty for no mail. Inlet loads scripts/support-load-ses.mjs
 * with LOAD_SES_AT, that port as Inlet reaches it), LOAD_MAILS (1000 received an hour, half of them answers to a reply), LOAD_LARGE_MB (40: one
 * message of that size, at half the time; 0 for none),
 * LOAD_WEBHOOK (for `run`: a port where this script receives the webhooks of the support database, such as 9470; empty for none. Inlet needs
 * INLET_ENCRYPTION_KEY and INLET_WEBHOOK_ORIGINS=http://127.0.0.1:9470; in a container, scripts/support-load-ses.mjs carries that port out, with
 * LOAD_WEBHOOK_AT=host.docker.internal:9470),
 * LOAD_SLACK (for `crash`: an address of this script that the server can reach, such as http://host.docker.internal:9470, listed in
 * its INLET_SLACK_WEBHOOK_ORIGINS; empty for no announcements).
 *
 * Every application has a public address of its own in `X-Forwarded-For`, which Inlet believes when it trusts this client as its proxy.
 * Queries are counted with pg_stat_statements, when PostgreSQL loads it.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = (process.env.LOAD_API ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const STATE = process.env.LOAD_STATE ?? path.join(repoRoot, '.dev', 'support-load.json');
const OUT = process.env.LOAD_OUT ?? path.join(repoRoot, '.dev', 'support-load');
const number = (name, otherwise) => Number(process.env[name] ?? otherwise);
const CONVERSATIONS = number('LOAD_CONVERSATIONS', 200_000);
const SECONDS = number('LOAD_SECONDS', 120);
const POLLS_SECONDS = number('LOAD_POLLS_SECONDS', 30);
const APPS = number('LOAD_APPS', 2_000);
const RATE = number('LOAD_RATE', 400);
const WRITES = number('LOAD_WRITES', 2);
const OFFICE = process.env.LOAD_OFFICE !== '0';
const PROBE = (process.env.LOAD_PROBE ?? 'http://127.0.0.1:9464').replace(/\/$/, '');
const SES_PORT = number('LOAD_SES', 0);
const MAILS = number('LOAD_MAILS', 1_000);
const LARGE_MB = number('LOAD_LARGE_MB', 40);
const WEBHOOK_PORT = number('LOAD_WEBHOOK', 0);
const REPORTERS = 5;
const MEMBERS = 20;
/** What the interface waits between two answers (`EVERY_MS` of apps/web/src/components/support/use-conversation.ts). */
const EVERY_MS = 4_000;

// --- Plumbing ------------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const percentile = (sorted, share) => (sorted.length === 0 ? null : Math.round(sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1))] * 10) / 10);
const told = (values) => {
  const sorted = Float64Array.from(values).sort();
  return { n: sorted.length, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99), max: percentile(sorted, 1) };
};
const loadNow = () => os.loadavg().map((one) => Math.round(one * 10) / 10);
const address = (i) => `81.${Math.floor(i / 65_536) % 256}.${Math.floor(i / 256) % 256}.${i % 256}`;
const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });

/** One request, with its time to the end of the answer. Rejects when none came. */
function call(method, url, body, headers) {
  const began = performance.now();
  const sent = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request(`${API}${url}`, { method, agent, timeout: 30_000, headers: { ...headers, ...(sent && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(sent) }) } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ ms: performance.now() - began, status: response.statusCode, headers: response.headers, bytes: text.length, text, json: () => JSON.parse(text) });
      });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('no answer within 30 s')));
    request.end(sent);
  });
}
async function ok(method, url, body, headers) {
  const answer = await call(method, url, body, headers);
  if (answer.status >= 300) throw new Error(`${method} ${url} answered ${answer.status}: ${answer.text.slice(0, 500)}`);
  return answer.text ? answer.json() : null;
}

if (!process.env.LOAD_DATABASE_URL) throw new Error('LOAD_DATABASE_URL, the PostgreSQL of the running Inlet, is needed.');
const db = new pg.Client({ connectionString: process.env.LOAD_DATABASE_URL });
await db.connect();
const rows = async (sql, values) => (await db.query(sql, values)).rows;

/** Ten sign-ins in fifteen minutes of one address: each has its own. */
async function signIn(email, from) {
  const response = await call('POST', '/v1/auth/sign-in', { email, password: process.env.LOAD_ADMIN_PASSWORD }, { 'x-forwarded-for': address(from) });
  if (response.status !== 200) throw new Error(`the sign-in of ${email} answered ${response.status}: ${response.text}`);
  return response.headers['set-cookie'].map((one) => one.split(';')[0]).join('; ');
}
const signInAdmin = () => signIn(process.env.LOAD_ADMIN_EMAIL, 16_000_000 + Math.floor(Math.random() * 500_000));
const readState = () => JSON.parse(readFileSync(STATE, 'utf8'));
/** `createUserToken` of apps/api/src/services/user-tokens.ts: what the integrator's backend obtains, without 2,000 requests for it. */
function tokenOf({ project, tokenSecret }, userId) {
  const payload = Buffer.from(JSON.stringify([project, userId, null, null, Math.floor(Date.now() / 1000) + 86_000])).toString('base64url');
  return `iut_${payload}.${createHmac('sha256', tokenSecret).update(`user-token:${payload}`).digest('base64url')}`;
}
const memberEmail = (i) => `support-load-${i}@example.com`;

function write(name, report) {
  mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`Written to ${file}.`);
}

// --- setup ---------------------------------------------------------------------------------------------

const VOCABULARY = 5_000;
const COMMON = ['the', 'order', 'app', 'export', 'crash', 'invoice', 'screen', 'account', 'update', 'please'];
/** Words as a language has them: a few in most texts, most in few. */
const word = () => {
  const rank = Math.floor(VOCABULARY ** Math.random()) - 1;
  return COMMON[rank] ?? `w${rank.toString(36)}`;
};

async function setup() {
  const cookie = await signInAdmin();
  const made = (url, body) => ok('POST', url, body, { cookie });
  const { id: project } = await made('/v1/projects', { name: `Support load ${new Date().toISOString()}` });
  const { secret: secretKey } = await made(`/v1/projects/${project}/credentials`, { type: 'secret', label: 'Load' });
  const { secret: key } = await made(`/v1/projects/${project}/credentials`, { type: 'publishable', label: 'Load' });
  const { id } = await made(`/v1/projects/${project}/support-databases`, { name: 'Harbour support' });
  // The first token of a project draws its secret.
  await ok('POST', `/v1/projects/${project}/user-tokens`, { userId: 'first' }, { authorization: `Bearer ${secretKey}` });
  const [{ user_token_secret: tokenSecret }] = await rows('select user_token_secret from projects where id = $1', [project]);
  // The members have the password of the Admin, whose hash they share.
  await db.query(`insert into users (id, email, display_name, password_hash) select 'usr_load' || i, 'support-load-' || i || '@example.com', 'Member ' || i, (select password_hash from users where email = $1) from generate_series(1, ${MEMBERS}) i on conflict do nothing`, [process.env.LOAD_ADMIN_EMAIL.toLowerCase()]);
  await db.query(`insert into project_memberships (project_id, user_id, role) select $1, 'usr_load' || i, 'creator' from generate_series(1, ${MEMBERS}) i`, [project]);

  const began = Date.now();
  // What the statements below keep by themselves. The foreign keys would be looked up five million times.
  await db.query("set session_replication_role = replica; set synchronous_commit = off; set maintenance_work_mem = '128MB'");
  await db.query('create temp table t_texts (k integer primary key, body text)');
  await db.query('insert into t_texts select * from unnest($1::int[], $2::text[])', [Array.from({ length: 20_000 }, (_, i) => i), Array.from({ length: 20_000 }, () => Array.from({ length: 10 + Math.floor(Math.random() * 50) }, word).join(' '))]);
  /**
   * 1,000 a day up to now. The latest 20 have 200 entries, the others 4 to 11. What waits for the team is mostly recent; 600 of a
   * month are in Filtered. Half are of a device, half of a proven user, who has one or two.
   */
  await db.query(`
    create temp table t_conversations as
    select *, case when age < ${MEMBERS} then 200 else 4 + (i * 7) % 8 end as n,
      case when filtered then 'new' when age < ${MEMBERS} then 'open' when age < 1500 and i % 3 <> 0 then (case when i % 5 = 0 then 'new' else 'open' end) when age < 6000 then 'waiting' when i % 200 = 0 then 'open' else 'solved' end as state
    from (select i, ${CONVERSATIONS} - i as age, 'cnv_' || substr(md5($1 || 'c' || i), 1, 16) as id, 'prt_' || substr(md5($1 || 'p' || i), 1, 16) as participant, i % 2 = 0 as device, now() - (${CONVERSATIONS} - i) * interval '86.4 seconds' as last,
      (${CONVERSATIONS} - i) between ${APPS + 100} and 28000 and i % 43 = 7 as filtered from generate_series(1, ${CONVERSATIONS}) i) s`, [id]);
  await db.query(`insert into support_devices (id, support_database_id, secret_hash, created_at, last_used_at) select 'dev_' || substr(id, 5), $1, md5('secret' || id), last, last from t_conversations where device`, [id]);
  await db.query(`
    insert into support_conversations (id, support_database_id, number, subject, state, state_since, assignee_id, priority, language, source, awaiting_since, first_replied_at, last_replied_at, solved_at, last_person_at, last_entry_at, last_position, last_client_position, snoozed_until, filtered_reason, filtered_at, first_context, latest_context, app_version, attributes, created_at, updated_at)
    select c.id, $1, i, left(x.body, 60), state::inlet_support_state, last, case when age < 1500 and i % 2 = 0 or filtered then null else 'usr_load' || (1 + i % ${MEMBERS}) end, (case when i % 40 = 0 then 'urgent' else 'normal' end)::inlet_support_priority, (array['fr','en','de','en-GB'])[1 + i % 4], 'app',
      case when state in ('new', 'open') then last - interval '10 minutes' end, last - n * interval '4 minutes', last - interval '20 minutes', case when state = 'solved' then last end, last, last, n, n - n / 3,
      case when age > 1500 and state in ('waiting', 'open') and i % 9 = 0 then now() + i % 20 * interval '1 day' + interval '1 day' end, case when filtered then 'held' end, case when filtered then last end, k.context, k.context, k.version, jsonb_build_object('plan', (array['pro','free','team'])[1 + i % 3]), last - n * interval '5 minutes', last
    from t_conversations c join t_texts x on x.k = c.i % 20000, lateral (select '1.' || i % 30 || '.0' as version) v, lateral (select v.version, jsonb_build_object('platform', 'web', 'app', jsonb_build_object('version', v.version), 'os', jsonb_build_object('name', 'macOS', 'version', '15.1'), 'locale', 'en-GB') as context) k`, [id]);
  await db.query(`
    insert into support_participants (id, support_database_id, conversation_id, is_requester, device_id, user_id, user_id_verified, email, email_certainty, name, installation_id, read_client_position, created_at)
    select participant, $1, id, true, case when device then 'dev_' || substr(id, 5) end, case when not device then 'user-' || i % 60000 end, not device, case when i % 3 = 0 then 'person' || i % 60000 || '@example.com' end, (case when i % 3 = 0 then 'claimed' end)::inlet_support_email_certainty, (array['Ada','Élodie','Bob','Zoë'])[1 + i % 4] || ' Name' || i % 1000, gen_random_uuid(), n - n / 3 - i % 2, last
    from t_conversations`, [id]);
  await db.query(`
    insert into support_entries (id, support_database_id, conversation_id, position, client_position, kind, participant_id, user_id, author_name, channel, text, markdown, activity_kind, details, author_key, client_message_id, client_payload_hash, leaves_at, released_at, created_at)
    select 'ent_' || substr(md5(c.id || p), 1, 16), $1, c.id, p, case when p % 3 <> 0 then p - p / 3 end, kind::inlet_support_entry_kind, case when kind = 'message' then participant end, case when kind <> 'message' then 'usr_load' || (1 + (c.i + p) % ${MEMBERS}) end, case when kind = 'reply' then 'Support' end, (case when kind in ('message', 'reply') then 'app' end)::inlet_support_channel,
      said, case when kind in ('reply', 'note') then said end, case when kind = 'activity' then 'assigned' end, case when kind = 'activity' then jsonb_build_object('from', null, 'to', 'usr_load' || (1 + c.i % ${MEMBERS})) end,
      case when kind = 'message' then (case when device then 'd:dev_' || substr(c.id, 5) else 'u:user-' || c.i % 60000 end) end, case when kind = 'message' then gen_random_uuid()::text end, case when kind = 'message' then md5(c.id || p) end, case when kind = 'reply' then at end, case when kind = 'reply' then at end, at
    from t_conversations c cross join lateral generate_series(1, c.n) p cross join lateral (select case when p % 3 = 1 then 'message' when p % 3 = 2 then 'reply' when p % 6 = 0 then 'activity' else 'note' end as kind, last - (c.n - p) * interval '5 minutes' as at) k
      join t_texts x on x.k = (c.i * 31 + p * 7919) % 20000 cross join lateral (select case when kind <> 'activity' then x.body || ' ref' || c.i end as said) s order by c.i, p`, [id]);
  await db.query(`insert into support_tags (id, support_database_id, name, name_key, color) select 'tag_' || substr(md5($1 || i), 1, 12), $1, 'topic ' || i, 'topic ' || i, 'gray' from generate_series(1, 20) i`, [id]);
  await db.query(`insert into support_conversation_tags select c.id, 'tag_' || substr(md5($1 || 1 + (c.i / 5 + k * 7) % 20), 1, 12) from t_conversations c, generate_series(1, 2) k where c.i % 5 < 3 on conflict do nothing`, [id]);
  await db.query(`insert into support_read_markers select c.id, 'usr_load' || m, c.n - (c.i + m) % 3 from t_conversations c, generate_series(1, ${MEMBERS}) m where c.age < 5000`);
  await db.query(`insert into support_mentions (entry_id, user_id) select e.id, 'usr_load' || (1 + c.i % ${MEMBERS}) from t_conversations c join support_entries e on e.conversation_id = c.id and e.position = 3 where c.age < 400`);
  await db.query('update support_databases set next_number = $2 where id = $1', [id, CONVERSATIONS + 1]);
  await db.query('set session_replication_role = origin');

  // The applications: the latest conversations, whose devices get a secret this script knows.
  const apps = (await rows(`select id, device, 'user-' || i % 60000 as "user" from t_conversations where age < ${APPS} order by age`)).map((one) => ({ ...one, secret: one.device ? `isp_${randomBytes(32).toString('base64url')}` : null }));
  const devices = apps.filter((one) => one.device);
  await db.query(`update support_devices d set secret_hash = s.hash, last_used_at = null from unnest($1::text[], $2::text[]) s (id, hash) where d.id = s.id`, [devices.map((one) => `dev_${one.id.slice(4)}`), devices.map((one) => createHash('sha256').update(one.secret).digest('hex'))]);
  await db.query('vacuum analyze');
  mkdirSync(path.dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ project, id, key, secretKey, tokenSecret, apps }), { mode: 0o600 });
  const [size] = await rows(`select pg_size_pretty(pg_database_size(current_database())) as size, (select count(*) from support_conversations where support_database_id = $1) as conversations, (select count(*) from support_entries where support_database_id = $1) as entries`, [id]);
  console.log(`seeded in ${Math.round((Date.now() - began) / 1000)} s:`, size, 'load average', loadNow());
}

// --- context -------------------------------------------------------------------------------------------

/** 100,000 crash reports in two databases, 100,000 submissions, 60,000 contacts, a published config, and events. Everybody a member may open has some of each. */
async function context() {
  const s = readState();
  const cookie = await signInAdmin();
  const made = (url, body, method = 'POST') => ok(method, url, body, { cookie });
  const database = async (kind, name, more = {}) => (await made(`/v1/projects/${s.project}/${kind}-databases`, { name, ...more })).id;
  const [phones, web, survey, letters, flags] = [await database('crash', 'Phones'), await database('crash', 'Web'), await database('feedback', 'Survey'), await database('email', 'Letters'), await database('config', 'Flags')];
  const element = 'el_0123456789ab';
  const { revision: draft } = await made(`/v1/feedback-databases/${survey}/form/draft`, { definition: { pages: [{ id: 'pg_0123456789ab', elements: [{ id: element, type: 'text', label: 'What went wrong?', required: true, multiline: true, maxLength: 500 }] }] } }, 'PUT');
  await made(`/v1/feedback-databases/${survey}/form/publish`, { expectedRevision: draft });
  const conditions = ['web', 'ios', 'android'].map((platform) => ({ id: `cnd_${platform}`, name: `On ${platform}`, kind: 'match', rules: [{ attribute: 'platform', operator: 'in', value: [platform] }] }));
  const { revision } = await made(`/v1/config-databases/${flags}/draft`, { template: { conditions, parameters: Array.from({ length: 60 }, (_, i) => ({ key: `flag_${i}`, type: 'boolean', default: false, conditional: conditions.slice(0, i % 4).map(({ id }) => ({ condition: id, value: true })) })) } }, 'PUT');
  await made(`/v1/config-databases/${flags}/publish`, { revision });

  await db.query("set session_replication_role = replica; set synchronous_commit = off");
  const uuidOf = (what) => `md5(${what})::uuid`;
  // Each person has had one to ten sessions. The latest is the last of them.
  await db.query(`update support_participants p set session_ids = k.ids, session_id = k.ids[1] from support_conversations c, lateral (select array_agg((${uuidOf("c.id || 's' || g")})::text order by g) as ids from generate_series(1, 1 + c.number % 10) g) k where c.id = p.conversation_id and p.support_database_id = $1`, [s.id]);
  // Who a report is of: any conversation, and the thousand latest twenty times more each.
  await db.query(`create temp table t_people as
    select row_number() over () as k, * from (
      select p.user_id, p.installation_id::uuid, (p.session_ids[1 + g % cardinality(p.session_ids)])::uuid as session_id, c.last_entry_at - g * interval '3 hours' as at
      from generate_series(1, 80000) g join support_conversations c on c.support_database_id = $1 and c.number = 1 + (g * 7919) % ${CONVERSATIONS} join support_participants p on p.conversation_id = c.id
      union all
      select p.user_id, p.installation_id::uuid, (p.session_ids[1 + g % cardinality(p.session_ids)])::uuid, c.last_entry_at - g * interval '3 hours'
      from support_conversations c join support_participants p on p.conversation_id = c.id, generate_series(1, 20) g where c.support_database_id = $1 and c.number > ${CONVERSATIONS} - 1000) s`, [s.id]);
  for (const [i, id] of [phones, web].entries()) {
    await db.query(`insert into crash_releases (id, crash_database_id, version, "order") select 'crl_' || substr(md5($1 || r), 1, 12), $1, '1.' || r || '.0', r from generate_series(1, 30) r`, [id]);
    await db.query(`insert into crash_groups (id, crash_database_id, fingerprint, kind, exception_type, top_frame, state, count, affected_users, first_seen_at, last_seen_at) select 'cgr_' || substr(md5($1 || g), 1, 12), $1, md5($1 || g), 'exception', 'Error' || g, 'frame' || g || ' main.js', (case when g % 3 = 0 then 'resolved' else 'open' end)::inlet_crash_group_state, 100, 80, now() - interval '90 days', now() from generate_series(1, 500) g`, [id]);
    await db.query(`insert into crash_reports (id, crash_database_id, crash_group_id, event_id, received_at, effective_at, kind, release_id, os_name, user_id, installation_id, session_id, envelope)
      select 'crp_' || substr(md5($1 || k), 1, 16), $1, 'cgr_' || substr(md5($1 || 1 + abs(hashtext('g' || k)) % 500), 1, 12), gen_random_uuid()::text, at, at, 'exception', 'crl_' || substr(md5($1 || 1 + k % 30), 1, 12), 'iOS', user_id, installation_id, session_id, jsonb_build_object('exception', jsonb_build_object('type', 'Error', 'message', 'boom', 'frames', (select jsonb_agg(jsonb_build_object('function', md5(k || 'f' || f), 'file', 'main.js', 'line', f)) from generate_series(1, 30) f)))
      from t_people where k % 2 = ${i}`, [id]);
  }
  await db.query(`insert into submissions (id, feedback_database_id, form_version_id, form_version, submission_intent_id, answers, installation_id, session_id, user_id, created_at)
    select 'sbm_' || substr(md5($1 || k), 1, 16), $1, (select id from form_versions where feedback_database_id = $1 limit 1), 1, 'int_' || substr(md5($1 || k), 1, 16), jsonb_build_object('${element}', jsonb_build_object('value', 'It broke again, number ' || k)), installation_id, session_id, user_id, at from t_people`, [survey]);
  await db.query(`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, user_id, source) select 'ect_' || substr(md5($1 || i), 1, 16), $1, 'person' || i || '@example.com', 'person' || i || '@example.com', md5($1 || i), 'user-' || i, 'import' from generate_series(0, 59999) i`, [letters]);
  await db.query('set session_replication_role = origin');

  // Usage: thirty events of each of the thousand latest, by the way an application sends them, then those of everybody else.
  const usage = process.env.LOAD_CLICKHOUSE ? await database('analytics', 'App', { timezone: 'UTC' }) : null;
  if (usage) {
    const names = JSON.parse(execFileSync('node', [path.join(repoRoot, 'scripts/analytics-seed.mjs'), 'names']).toString());
    const send = async (events) => {
      for (;;) {
        const answer = await call('POST', `/v1/analytics-databases/${usage}/batch`, { sentAt: new Date().toISOString(), events }, { authorization: `Bearer ${s.key}` });
        if (answer.status === 200) {
          if (answer.json().accepted !== events.length) throw new Error(`a batch was taken in part: ${answer.text.slice(0, 400)}`);
          return;
        }
        if (answer.status !== 503) throw new Error(`a batch answered ${answer.status}: ${answer.text.slice(0, 400)}`);
        await sleep(1_000);
      }
    };
    const event = (name, person, ago) => ({ eventId: randomUUID(), timestamp: new Date(Date.now() - ago).toISOString(), name, params: name === 'screen_viewed' ? { screen: `Screen ${Math.floor(Math.random() * 30)}` } : { plan: 'pro', items: 3 }, installationId: person.installation_id, ...(person.user_id ? { userId: person.user_id } : {}), sessionId: person.session_id, platform: 'web', app: { version: '1.4.0' }, sdk: { name: 'inlet-load', version: '1.0.0' } });
    const people = await rows(`select p.user_id, p.installation_id, p.session_id from support_conversations c join support_participants p on p.conversation_id = c.id where c.support_database_id = $1 and c.number > ${CONVERSATIONS} - 1000`, [s.id]);
    const store = new URL(process.env.LOAD_CLICKHOUSE);
    const name = store.pathname.slice(1) || 'inlet';
    // One of each name, whose place among them stands at the end of its ID: the catalog's IDs are read back by it.
    await send(names.map((one, i) => ({ ...event(one, people[0], 1_000), eventId: `${randomUUID().slice(0, 24)}${String(i).padStart(12, '0')}` })));
    const asked = await fetch(`${store.origin}/?database=${name}`, { method: 'POST', body: `select database_key as k, event_name_id as id from events where installation_id = '${people[0].installation_id}' order by substring(toString(event_id), 25) format JSONEachRow`, headers: { 'X-ClickHouse-User': store.username, 'X-ClickHouse-Key': decodeURIComponent(store.password) } });
    if (!asked.ok) throw new Error(await asked.text());
    const known = (await asked.text()).trim().split('\n').map((line) => JSON.parse(line));
    if (known.length !== names.length) throw new Error(`${known.length} names in the event store, of ${names.length}`);
    for (const person of people) await send(Array.from({ length: 30 }, (_, i) => event(i % 4 === 1 ? 'screen_viewed' : names[4 + i], person, i * 4 * 3_600_000 + 60_000)));
    const [days, perPerson] = [10, 100];
    execFileSync('node', [path.join(repoRoot, 'scripts/analytics-seed.mjs'), 'seed'], { stdio: 'inherit', env: { ...process.env, SEED_EXISTING: '1', SEED_DATABASE: name, SEED_DB_KEY: String(known[0].k), SEED_NAME_IDS: JSON.stringify(known.map(({ id }) => id)), SEED_DAYS: String(days), SEED_ACTIVE: String(Math.round(number('LOAD_EVENTS', 10_000_000) / days / perPerson)), SEED_EVENTS: String(perPerson), SEED_POOL: '30000', SEED_NEW: '500', SEED_START_DAY: new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10), SEED_MERGE: '0', CLICKHOUSE_HTTP: store.origin, CLICKHOUSE_USER: store.username, CLICKHOUSE_PASSWORD: decodeURIComponent(store.password) } });
  }
  await db.query('vacuum analyze');
  writeFileSync(STATE, JSON.stringify({ ...s, parts: ['conversations', 'crashes', 'submissions', 'email', 'config', ...(usage ? ['usage'] : [])] }), { mode: 0o600 });
  console.log('The other databases are filled.', (await rows('select pg_size_pretty(pg_database_size(current_database())) as size'))[0], 'load average', loadNow());
}

// --- run -----------------------------------------------------------------------------------------------

/** What section 9.4 allows, at the 95th percentile, in milliseconds. */
const BUDGETS = { 'nothing new': 10, 'message stored': 150, 'visible in an open inbox': 5_000, 'a view with its counts': 300, 'a conversation of 200 entries': 200, search: 1_000, report: 300, panel: 1_000, 'an email, from its event to an open inbox': 10_000 };
const VIEWS = ['mine', 'mentions', 'unassigned', 'to_answer', 'waiting', 'snoozed', 'solved', 'filtered'];

const probe = async (method, route) => {
  if (!PROBE) return null;
  try {
    const response = await fetch(`${PROBE}${route}`, { method });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
};

/** Sends what `perSecond` owes, each at its time, whatever the answers take. */
async function drive(seconds, perSecond, go) {
  const from = performance.now();
  for (let sent = 0; performance.now() - from < seconds * 1000; await sleep(1)) {
    for (const owed = Math.min(seconds * perSecond, ((performance.now() - from) / 1000) * perSecond); sent < owed; sent += 1) go(sent, from + (sent * 1000) / perSecond);
  }
}

/** The queries of this window, the most frequent first, without those of this script. */
const statements = async () =>
  (await rows(`select calls::int, round(total_exec_time)::int as ms, round(mean_exec_time::numeric, 2)::float8 as mean, regexp_replace(left(query, 4000), '\\s+', ' ', 'g') as query from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database()) and query !~* 'pg_stat_|^(begin|commit|rollback|set |start )' order by calls desc`));
const canCount = async () => {
  try {
    await db.query('create extension if not exists pg_stat_statements');
    await db.query('select pg_stat_statements_reset()');
    return true;
  } catch {
    return false;
  }
};

// --- Figures, the reply target, ratings and webhooks ----------------------------------------------------

/** What section 9.4 is measured again with. What it returns says what arrived of the webhooks, and stops receiving. */
async function stageD(s) {
  const [{ n }] = await rows('select count(*)::int as n from support_measures where support_database_id = $1', [s.id]);
  if (n === 0) throw new Error('No figure is made yet: restart Inlet, whose worker makes them as it starts, and run again.');
  const cookie = await signInAdmin();
  const as = (method, url, body) => ok(method, url, body, { cookie, 'x-forwarded-for': address(15_980_000) });
  const base = `/v1/support-databases/${s.id}`;
  await as('PATCH', base, { replyTargetHours: 4, ratings: true });
  // That of an earlier run.
  for (const { id, name } of (await as('GET', `${base}/webhooks`)).webhooks) if (name === 'Load') await as('DELETE', `${base}/webhooks/${id}`);
  if (!WEBHOOK_PORT) return async () => null;
  const late = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      late.push(Date.now() - Date.parse(JSON.parse(Buffer.concat(chunks).toString()).occurredAt));
      response.writeHead(204).end();
    });
  });
  await new Promise((resolve) => server.listen(WEBHOOK_PORT, resolve));
  const { id } = await as('POST', `${base}/webhooks`, { name: 'Load', url: `http://127.0.0.1:${WEBHOOK_PORT}/hook`, events: ['*'] });
  return async () => {
    // What was queued at the end has a moment to leave.
    await sleep(5_000);
    const [{ waiting }] = await rows("select count(*)::int as waiting from support_webhook_deliveries where endpoint_id = $1 and status = 'pending'", [id]);
    server.closeAllConnections();
    server.close();
    return { received: late.length, waiting, 'from the event to its arrival, ms': told(late) };
  };
}

// --- Mail ----------------------------------------------------------------------------------------------

/** The fake of the tests, in this process, and the support database linked to an email database that sends and receives through it. */
async function openMail(s) {
  const { tsImport } = await import('tsx/esm/api');
  const { FakeSes, REGION } = await tsImport('../apps/api/test/setup/fake-ses.ts', import.meta.url);
  const ses = await new FakeSes().open(SES_PORT);
  const cookie = await signInAdmin();
  const as = (method, url, body) => ok(method, url, body, { cookie, 'x-forwarded-for': address(15_990_000) });
  // That of an earlier run knows queues that went with its process.
  if (s.mail) await call('DELETE', `/v1/email-databases/${s.mail}?acceptLosingReplies=true`, undefined, { cookie });
  const name = `load-${randomBytes(4).toString('hex')}.example.com`;
  for (const one of ['example.com', name]) ses.identities.set(one, structuredClone(ses.identities.get('mail.example.com')));
  const { id: emailId } = await as('POST', `/v1/projects/${s.project}/email-databases`, { name: `Load mail ${name}` });
  writeFileSync(STATE, JSON.stringify({ ...s, mail: emailId }), { mode: 0o600 });
  const at = `/v1/email-databases/${emailId}`;
  const { id: connectionId } = await as('POST', `${at}/connections`, { name: 'Amazon SES', provider: 'ses', settings: { region: REGION, accessKeyId: 'AKIALOADTEST00000001', secretAccessKey: 'loadSecretOfNobody0123456789abcdefghijkl' } });
  await as('POST', `${at}/connections/${connectionId}/setup-events`, { create: true });
  const { id: domainId } = await as('POST', `${at}/domains`, { connectionId, domain: name });
  await as('POST', `${at}/domains/${domainId}/check`, {});
  const { id: senderId } = await as('POST', `${at}/senders`, { label: 'Harbour', fromName: 'Harbour', fromAddress: `hello@${name}` });
  await as('PUT', `${at}/streams/transactional`, { connectionId, defaultSenderId: senderId });
  const { id: receivingDomainId } = await as('POST', `${at}/receiving-domains`, { connectionId, domain: `help.${name}` });
  await as('POST', `${at}/receiving-domains/${receivingDomainId}/setup`, { create: true });
  await db.query(`update email_receiving_domains set state = 'found', next_check_at = now() + interval '1 day' where id = $1`, [receivingDomainId]);
  const base = `/v1/support-databases/${s.id}`;
  await as('PUT', `${base}/channel`, { emailDatabaseId: emailId, senderId, receivingDomainId });
  const support = `support@help.${name}`;
  await as('POST', `${base}/addresses`, { address: support, name: 'Help desk' });

  const bucket = [...ses.buckets.keys()][0];
  /** What the provider does with a message: the original in the bucket, and its event. */
  const arrive = (to, from, original) => {
    const id = randomUUID().replaceAll('-', '');
    ses.buckets.get(bucket).objects.set(id, original(id));
    const notice = ses.receipt(`inlet-${connectionId}-mail`, bucket, { id, recipients: [to], source: from });
    notice.receipt.timestamp = notice.mail.timestamp = new Date().toISOString();
    ses.put(`inlet-${connectionId}-mail`, notice);
  };
  return { ses, support, connectionId, arrive };
}
const wrapped = (bytes) => bytes.toString('base64').replace(/.{76}/g, '$&\r\n');
/** As a mail program writes it: a text, the same in HTML, and files. */
function original({ id, from, to, subject, text, files = [] }) {
  const part = (type, bytes, name) => ['--b', `Content-Type: ${type}`, ...(name ? [`Content-Disposition: attachment; filename="${name}"`] : []), 'Content-Transfer-Encoding: base64', '', wrapped(bytes)];
  return Buffer.from([`From: Ada Load <${from}>`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${id}@example.org>`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=b', '',
    ...part('text/plain; charset=utf-8', Buffer.from(text)), ...part('text/html; charset=utf-8', Buffer.from(`<div>${text.replaceAll('\r\n', '<br>')}</div>`)), ...files.flatMap(({ type, bytes, name }) => part(type, bytes, name)), '--b--', ''].join('\r\n'));
}
const pdf = (bytes) => Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(bytes), Buffer.from('\n%%EOF\n')]);

async function run() {
  const s = readState();
  const base = `/v1/support-databases/${s.id}`;
  const apps = s.apps.slice(0, APPS).map((one, i) => ({ ...one, cursor: null, headers: { authorization: `Bearer ${s.key}`, 'x-forwarded-for': address(i), ...(one.secret ? { 'inlet-participant': one.secret } : { 'inlet-user-token': tokenOf(s, one.user) }) } }));
  const webhooks = await stageD(s);
  const mail = SES_PORT ? await openMail(s) : null;
  const members = [];
  for (let i = 1; i <= MEMBERS; i += 1) members.push({ i, headers: { cookie: await signIn(memberEmail(i), 15_000_000 + Math.floor(Math.random() * 900_000)), 'x-forwarded-for': address(OFFICE ? 14_000_000 : 14_000_000 + i) }, conversation: s.apps[i - 1].id, view: i <= MEMBERS / 2 ? 'all' : VIEWS[i % VIEWS.length] });

  let took = {};
  /** Each answer to a poll with nothing new, and the load of the machine: [seconds into the phase, value]. */
  let [polls, loads, began] = [[], [], 0];
  let refused = {};
  const note = (what, ms) => (took[what] ??= []).push(ms);
  const refuse = (what, status) => (refused[`${what}: ${status}`] = (refused[`${what}: ${status}`] ?? 0) + 1);
  const report = { at: new Date().toISOString(), host: { cpus: os.cpus().length, model: os.cpus()[0]?.model }, settings: { API, CONVERSATIONS, SECONDS, POLLS_SECONDS, APPS, RATE, WRITES, OFFICE }, phases: {} };

  /** An application asks what is new, at the time it was due. */
  function poll(k, due) {
    const app = apps[k % apps.length];
    // SU-040: once a minute the list too, each at a time of its own. Beside the 400 a second.
    if ((Math.floor(k / apps.length) + (k % apps.length)) % 12 === 0) list(app);
    const query = app.cursor ? `?cursor=${encodeURIComponent(app.cursor)}` : '';
    call('GET', `${base}/client/conversations/${app.id}${query}`, undefined, app.headers).then(
      (answer) => {
        if (answer.status !== 200) return refuse('poll', answer.status);
        const body = answer.json();
        note(body.notModified ? 'nothing new' : 'something new', performance.now() - due);
        if (body.notModified) polls.push([(due - began) / 1000, performance.now() - due]);
        if (body.notModified) return;
        app.cursor = body.cursor;
        const reply = app.known && body.entries.findLast(({ kind }) => kind === 'reply');
        app.known = true;
        // The person has it before their eyes: the page says so.
        if (reply) call('POST', `${base}/client/conversations/${app.id}/read`, { position: reply.position }, app.headers).then((read) => (read.status === 204 ? note('marked as read', read.ms) : refuse('marking as read', read.status)), () => refuse('marking as read', 'no answer'));
      },
      () => refuse('poll', 'no answer'),
    );
  }
  function list(app) {
    call('GET', `${base}/client/conversations${app.listCursor ? `?cursor=${encodeURIComponent(app.listCursor)}` : ''}`, undefined, app.headers).then(
      (answer) => {
        if (answer.status !== 200) return refuse('list', answer.status);
        const body = answer.json();
        note(body.notModified ? 'list, nothing new' : 'list, something new', answer.ms);
        if (!body.notModified) app.listCursor = body.cursor;
      },
      () => refuse('list', 'no answer'),
    );
  }
  async function phase(name, seconds, work) {
    [took, refused] = [{}, {}];
    const counts = await canCount();
    await probe('POST', '/reset');
    const before = loadNow();
    [polls, loads, began] = [[], [], performance.now()];
    const sampler = setInterval(() => loads.push([(performance.now() - began) / 1000, loadNow()[0]]), 5_000);
    await work();
    clearInterval(sampler);
    await sleep(1_000);
    const server = await probe('GET', '/read');
    const queries = counts ? await statements() : null;
    const figures = Object.fromEntries(Object.entries(took).map(([what, values]) => [what, { ...told(values), ...(BUDGETS[what.split(' /')[0]] && { budget: BUDGETS[what.split(' /')[0]] }) }]));
    if (server) {
      figures['client reads, on the server'] = { ...told(server.fetches.map(([, ms]) => ms)), budget: BUDGETS['nothing new'] };
      // Whatever comes to all of them at once hides in the figures of the whole.
      const windows = Map.groupBy(server.fetches, ([at]) => Math.floor(at / 10_000));
      const [at, worst] = [...windows].map(([second, reads]) => [second * 10, told(reads.map(([, ms]) => ms))]).sort((a, b) => b[1].p95 - a[1].p95)[0] ?? [];
      if (worst) figures[`client reads, on the server, the worst ten seconds (from ${at} s)`] = worst;
    }
    const used = server?.seconds.length ? { cpuPercent: told(server.seconds.map((one) => one.cpuPercent)).p50, rssMb: told(server.seconds.map((one) => one.rssMb)).max, loopP99Ms: told(server.seconds.map((one) => one.loopP99Ms)).p50 } : null;
    const minutes = [];
    for (let minute = 0; minute * 60 < seconds; minute += 1) {
      const during = (list, unit) => list.filter(([at]) => at >= minute * 60 * unit && at < (minute + 1) * 60 * unit).map(([, value]) => value);
      const [client, load] = [told(during(polls, 1)), told(during(loads, 1))];
      minutes.push({ minute, 'nothing new, p95': client.p95, max: client.max, 'on the server, p95': server ? told(during(server.fetches, 1_000)).p95 : null, 'cpu %': server ? told(during(server.seconds.map((one) => [one.at, one.cpuPercent]), 1_000)).p50 : null, 'load, from': percentile(during(loads, 1).sort((a, b) => a - b), 0), 'load, to': load.max });
    }
    report.phases[name] = { seconds, minutes, load: [before, loadNow()], figures, refused, process: used, queries: queries?.slice(0, 60) };
    console.log(`\n${name}, ${seconds} s. Load average ${before.join(' ')} before, ${loadNow().join(' ')} after.`, used ?? '');
    console.table(figures);
    if (minutes.length > 1) console.table(minutes);
    if (Object.keys(refused).length > 0) {
      console.log('Refused:', refused);
      process.exitCode = 1;
    }
    return queries;
  }

  // --- After a start: nobody's answer is in memory -------------------------------------------
  await phase('First polls', APPS / RATE, () => drive(APPS / RATE, RATE, poll));
  await drive(15, RATE, poll);

  // --- The polls alone --------------------------------------------------------------------------
  const polled = await phase('Polls alone', POLLS_SECONDS, () => drive(POLLS_SECONDS, RATE, poll));
  if (polled) {
    const requests = POLLS_SECONDS * RATE;
    console.log(`Queries while ${requests} polls were answered:`);
    console.table(polled.slice(0, 15).map(({ calls, mean, query }) => ({ calls, 'a request': Math.round((calls / requests) * 1000) / 1000, 'mean ms': mean, query: query.slice(0, 130) })));
  }

  // --- The whole workload -----------------------------------------------------------------------
  await phase('The whole workload', SECONDS, async () => {
    const until = performance.now() + SECONDS * 1000;
    /** By the first line of the message: when it was sent, and the members who saw it. */
    const written = new Map();
    const from = performance.now();
    let seen = 0;

    async function member(one) {
      await sleep(Math.random() * EVERY_MS);
      const again = async (go) => {
        while (performance.now() < until) {
          await go().catch(() => refuse('member', 'no answer'));
          await sleep(EVERY_MS);
        }
      };
      let turns = 0;
      const list = async () => {
        if (one.view !== 'all' && (turns += 1) % 5 === 0) one.view = VIEWS[(VIEWS.indexOf(one.view) + 1) % VIEWS.length];
        const answer = await call('GET', `${base}/conversations?view=${one.view}&limit=50`, undefined, one.headers);
        if (answer.status !== 200) return refuse('view', answer.status);
        note('a view with its counts', answer.ms);
        note(`a view with its counts / ${one.view}`, answer.ms);
        if (one.view !== 'all') return;
        const now = performance.now();
        for (const { lastMessage } of answer.json().conversations) {
          const message = lastMessage && written.get(lastMessage.line);
          if (!message || message.by.has(one.i)) continue;
          message.by.add(one.i);
          seen += 1;
          note(message.mail ?? 'visible in an open inbox', now - message.at);
          if (message.mail && message.by.size === 1) message.shown?.();
        }
      };
      const read = async () => {
        const answer = await call('GET', `${base}/conversations/${one.conversation}`, undefined, one.headers);
        if (answer.status !== 200) return refuse('conversation', answer.status);
        note('a conversation of 200 entries', answer.ms);
        const { entries } = answer.json();
        if (entries.length !== 200) throw new Error(`the open conversation shows ${entries.length} entries`);
        one.last = entries.at(-1).position;
      };
      const present = async () => {
        const answer = await call('POST', `${base}/conversations/${one.conversation}/presence`, { writing: false }, one.headers);
        if (answer.status >= 300) refuse('presence', answer.status);
      };
      /** The panel beside it: each part on its own, all at once, once the reader has stayed a quarter of a second. */
      const panel = async (id) => {
        if (!s.parts) return;
        await sleep(250);
        await Promise.all([...s.parts.map((part) => `context/${part}`), 'links'].map(async (what) => {
          const answer = await call('GET', `${base}/conversations/${id}/${what}`, undefined, one.headers);
          if (answer.status !== 200) return refuse(`panel, ${what}`, answer.status);
          const { items, databases = [] } = answer.json();
          note(`panel / ${what}`, answer.ms);
          // How many found something: a panel with nothing in it would be fast.
          if (items?.length > 0 || databases.some((each) => each.profile || each.contact || each.parameters?.length > 0)) note(`panel found something / ${what}`, answer.ms);
          for (const { answer: how } of databases) if (how && how !== 'ok') note(`panel ${how} / ${what}`, answer.ms);
        }));
      };
      /** Every half minute, another conversation: it is read, marked as read, and left, as the page does. */
      const another = async () => {
        while (performance.now() < until - 30_000) {
          await sleep(20_000 + Math.random() * 20_000);
          const { id } = apps[MEMBERS + Math.floor(Math.random() * 500)];
          const at = `${base}/conversations/${id}`;
          const opened = await call('GET', at, undefined, one.headers);
          if (opened.status !== 200) {
            refuse('another conversation', opened.status);
            continue;
          }
          note('another conversation opened', opened.ms);
          const beside = panel(id).catch(() => refuse('panel', 'no answer'));
          for (const [method, url, body] of [['POST', '/read', { position: opened.json().entries.at(-1).position }], ['POST', '/presence', { writing: false }], ['DELETE', '/presence']]) {
            const answer = await call(method, at + url, body, one.headers);
            if (answer.status >= 300) refuse(`another conversation, ${method} ${url}`, answer.status);
          }
          const waiting = await call('GET', `${base}/conversations?view=to_answer&limit=1`, undefined, one.headers);
          if (waiting.status !== 200) refuse('how many wait', waiting.status);
          await beside;
        }
      };
      await Promise.all([again(list), again(read), again(present), another(), panel(one.conversation).catch(() => refuse('panel', 'no answer'))]);
    }

    /** Three of four in a conversation there is, the fourth opens one. A member then sees its first line. */
    function message(k, due) {
      const text = `load ${randomUUID()} ${Array.from({ length: 25 }, word).join(' ')}`;
      const opening = k % 4 === 3;
      const app = apps[MEMBERS + Math.floor(Math.random() * (apps.length - MEMBERS))];
      const headers = opening ? { authorization: `Bearer ${s.key}`, 'x-forwarded-for': address(12_000_000 + k), 'inlet-user-token': tokenOf(s, `new-${randomUUID()}`) } : app.headers;
      const line = text.slice(0, 200);
      const one = { at: due, by: new Set() };
      written.set(line, one);
      call('POST', `${base}/client/conversations${opening ? '' : `/${app.id}/messages`}`, { messageId: randomUUID(), text, context: { platform: 'web', app: { version: '1.4.0' }, locale: 'en-GB' } }, headers).then(
        (answer) => {
          if (answer.status !== 201) {
            written.delete(line);
            return refuse('message', answer.status);
          }
          one.stored = true;
          one.conversation = answer.json().conversation.id;
          note('message stored', performance.now() - due);
          note(`message stored / ${opening ? 'opening' : 'in a conversation'}`, performance.now() - due);
        },
        () => refuse('message', 'no answer'),
      );
    }
    /** A member answers in the conversation they have open: 200 entries stay on the page. */
    function reply() {
      const one = pick(members);
      if (!one.last) return;
      call('POST', `${base}/conversations/${one.conversation}/replies`, { markdown: `Try **again** with ${word()}.`, attachmentIds: [], then: 'wait', lastSeen: one.last, assign: true }, { ...one.headers, 'idempotency-key': randomUUID() }).then(
        (answer) => (answer.status < 300 ? note('reply sent', answer.ms) : refuse('reply', answer.status)),
        () => refuse('reply', 'no answer'),
      );
    }
    const SEARCHES = [
      ['a word of one conversation', () => `ref${1 + Math.floor(Math.random() * CONVERSATIONS)}`],
      ['a common word', () => 'the'],
      ['two common words', () => 'invoice export'],
      ['an ordinary word', () => `w${(200 + Math.floor(Math.random() * 4_000)).toString(36)}`],
      ['the beginning of a name', () => 'Ada Name12'],
      ['an address', () => `person${3 * Math.floor(Math.random() * 20_000)}@example.com`],
      ['words that never meet', () => `ref7 ref${CONVERSATIONS - 7}`],
    ];
    function search(k) {
      const [what, query] = SEARCHES[k % SEARCHES.length];
      call('POST', `${base}/conversations/search`, { query: query(), in: 'inbox', limit: 50 }, pick(members).headers).then(
        (answer) => {
          if (answer.status !== 200) return refuse('search', answer.status);
          note('search', answer.ms);
          note(`search / ${what}`, answer.ms);
        },
        () => refuse('search', 'no answer'),
      );
    }

    /** SU-120: five who look at the figures while the others work, over the last 30 days. */
    async function reporter(one, k) {
      const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
      const split = ['', '&split=tag', '&split=assignee', '&split=channel', '&split=version'][k];
      await sleep(Math.random() * 10_000);
      while (performance.now() < until) {
        await call('GET', `${base}/report?from=${day(29)}&to=${day(0)}${split}`, undefined, one.headers).then((answer) => (answer.status === 200 ? note(`report / ${split.slice(7) || 'whole'}`, answer.ms) : refuse('report', answer.status)), () => refuse('report', 'no answer'));
        await sleep(10_000);
      }
    }

    // --- Those who write by email: half of them for the first time, the others in answer to a reply they were sent -------------------------
    const HOW = 'an email, from its event to an open inbox';
    /** Whom the team answered, with the address their answer goes to. */
    const answered = [];
    /** By the address of who is to be sent one: when its ten seconds are over. */
    const leaves = new Map();
    if (mail)
      mail.ses.onSend = ({ Destination, ReplyToAddresses }) => {
        const to = Destination.ToAddresses[0].replace(/^.*<|>$/g, '');
        const due = leaves.get(to);
        if (due !== undefined) note('a reply leaves by email, after its ten seconds', performance.now() - due);
        if (leaves.delete(to)) answered.push({ from: to, to: ReplyToAddresses[0].replace(/^.*<|>$/g, '') });
        return undefined;
      };
    async function answerByEmail(line, from) {
      // Once every member had the time to see it: the reply takes its line in the list.
      await sleep(2 * EVERY_MS);
      const one = pick(members);
      const found = await call('POST', `${base}/conversations/search`, { query: line.split(' ')[1], in: 'inbox', limit: 1 }, one.headers);
      const id = found.status === 200 && found.json().conversations[0]?.id;
      if (!id) return refuse('the conversation of an email', found.status);
      const answer = await call('POST', `${base}/conversations/${id}/replies`, { markdown: `Thank you. Try **again** with ${word()}.`, attachmentIds: [], then: 'wait', lastSeen: 1, assign: true }, { ...one.headers, 'idempotency-key': randomUUID() });
      if (answer.status >= 300) return refuse('a reply by email', answer.status);
      leaves.set(from, performance.now() + 10_000);
    }
    function letter(k, due, large = false) {
      const text = `load ${randomUUID()} ${Array.from({ length: 25 }, word).join(' ')}`;
      const line = text.slice(0, 200);
      const again = !large && k % 2 === 1 ? answered.shift() : undefined;
      const from = again?.from ?? `load-${randomUUID()}@example.org`;
      // Every fifth has a picture's worth of files; that of 40 MB, as much as the provider takes: more than Inlet keeps.
      const files = large ? [1, 2].map((n) => ({ type: 'application/pdf', name: `scan-${n}.pdf`, bytes: pdf(Math.floor((LARGE_MB * 1_000_000 * 0.725) / 2)) })) : k % 5 === 0 ? [{ type: 'application/pdf', name: 'invoice.pdf', bytes: pdf(1_000_000) }] : [];
      written.set(line, { at: due, by: new Set(), stored: true, mail: large ? `an email of ${LARGE_MB} MB, from its event to an open inbox` : HOW, shown: () => !again && !large && k % 4 !== 3 && answerByEmail(line, from).catch(() => refuse('a reply by email', 'no answer')) });
      mail.arrive(again?.to ?? mail.support, from, (id) => original({ id, from, to: mail.support, subject: `Load ${k}`, text: again ? `${text}\r\n\r\nOn Monday, Harbour wrote:\r\n> Thank you. Try again.` : text, files }));
      note(again ? 'emails that answer a reply' : 'emails that open a conversation', 0);
    }
    const letters = mail ? [drive(SECONDS - 20, MAILS / 3600, letter), ...(LARGE_MB > 0 ? [sleep((SECONDS * 1000) / 2).then(() => letter(0, performance.now(), true))] : [])] : [];

    await Promise.all([...letters, drive(SECONDS, RATE, poll), ...members.map(member), ...members.slice(0, REPORTERS).map(reporter), drive(SECONDS - 6, WRITES, message), drive(SECONDS, 0.2, reply), drive(SECONDS, 0.5, search)]);
    const stored = [...written.values()].filter((one) => one.stored).length;
    const missed = [...written].filter(([, one]) => one.stored && one.by.size < MEMBERS / 2).map(([line, { at, by, conversation, mail: how }]) => ({ 'sent at s': Math.round((at - from) / 1000), 'seen by': by.size, conversation: conversation ?? how, 'and others to it': conversation ? [...written.values()].filter((other) => other.conversation === conversation).length - 1 : null, message: line.slice(5, 41) }));
    report.seen = { missedMessages: missed, messages: stored, members: MEMBERS / 2, seen, missed: stored * (MEMBERS / 2) - seen };
  });
  report.webhooks = await webhooks();
  if (report.webhooks) console.log('Webhooks:', report.webhooks);
  console.log(`${report.seen.messages} messages, ${report.seen.members} members on All: ${report.seen.seen} seen, ${report.seen.missed} not.`);
  // One that another message to the same conversation followed at once loses its line in the list.
  if (report.seen.missedMessages.length > 0) console.table(report.seen.missedMessages);
  if (mail) {
    // By the clock of PostgreSQL: of what a member saw, how much was the queue and how much the reading.
    report.mail = await rows(`select count(*)::int as taken, count(e.id)::int as entries, max(m.attempts) as attempts, max(m.bytes)::int as largest, round(1000 * percentile_cont(0.95) within group (order by extract(epoch from m.created_at - m.received_at))) as "event to ledger, p95 ms",
      round(1000 * percentile_cont(0.95) within group (order by extract(epoch from e.created_at - m.created_at))) as "ledger to entry, p95 ms", round(1000 * max(extract(epoch from e.created_at - m.created_at))) as "max ms"
      from email_inbound_mail m left join support_entries e on e.inbound_id = m.id where m.connection_id = $1`, [mail.connectionId]);
    console.table(report.mail);
    await mail.ses.close();
  }
  write('run', report);
}

// --- crash ---------------------------------------------------------------------------------------------

const CLIENTS = 20;
const REPLIERS = 5;

async function crash() {
  const times = Number(process.argv[3] ?? 5);
  const container = process.env.LOAD_CONTAINER;
  if (!container) throw new Error('LOAD_CONTAINER, the container of Inlet, is needed: it is killed.');
  const docker = (...args) => promisify(execFile)('docker', args);
  const s = readState();
  const cookie = await signInAdmin();
  const { id } = await ok('POST', `/v1/projects/${s.project}/support-databases`, { name: `Crash ${new Date().toISOString()}` }, { cookie });
  const base = `/v1/support-databases/${id}`;

  // PostgreSQL itself writes down each release: a second one would leave no other trace in the row.
  await db.query(`create table if not exists load_released (entry_id text not null, at timestamptz not null default clock_timestamp())`);
  await db.query(`create or replace function load_released() returns trigger language plpgsql as $$ begin insert into load_released (entry_id) values (new.id); return null; end $$`);
  await db.query(`create or replace trigger load_released after update of released_at, client_position on support_entries for each row when (old.kind = 'reply' and (old.released_at is distinct from new.released_at or old.client_position is distinct from new.client_position)) execute function load_released()`);

  /** Slack, for the lease of the worker that sends: it answers late, so that a kill finds it waiting. */
  const announced = [];
  let sink = null;
  if (process.env.LOAD_SLACK) {
    sink = http.createServer((request, response) => {
      let text = '';
      request.on('data', (chunk) => (text += chunk));
      request.on('end', () => setTimeout(() => (announced.push(text), response.end('ok')), 300));
    });
    await new Promise((resolve) => sink.listen(Number(new URL(process.env.LOAD_SLACK).port), '0.0.0.0', resolve));
    await ok('PATCH', `${base}/slack-notifications`, { enabled: true, webhookUrl: `${process.env.LOAD_SLACK}/services/T0LOAD/B0LOAD/load` }, { cookie });
  }

  let writing = true;
  let retries = 0;
  /** What came back, by status, and what did not. A 500 is a fault of the server, whoever killed it. */
  const answers = {};
  const faults = [];
  /** As the SDK and the interface do: the very same request, until the server says what became of it. The SDK waits 5 to 10 seconds; here less, for more of them. */
  async function untilAnswered(method, url, body, headers) {
    let lostAt = 0;
    for (let tries = 0; ; tries += 1) {
      try {
        const answer = await call(method, url, body, headers);
        answers[answer.status] = (answers[answer.status] ?? 0) + 1;
        if (answer.status === 500) faults.push(`${method} ${url.slice(0, 90)}: ${answer.text.slice(0, 200)}`);
        if (answer.status < 500 && answer.status !== 429) return { ...answer, tries, lostAt };
      } catch {
        // It may have been done.
        answers['no answer'] = (answers['no answer'] ?? 0) + 1;
      }
      retries += 1;
      lostAt = Date.now();
      await sleep(Math.min(4_000, 250 * 2 ** tries) * (0.5 + Math.random() / 2));
    }
  }

  const sent = []; // { messageId, text, conversationId, entryId, lostAt }
  const conversations = new Map(); // id -> the client whose it is
  const shown = new Map(); // conversation -> what its application holds, by position
  const doubles = [];
  async function client(i) {
    const headers = { authorization: `Bearer ${s.key}`, 'x-forwarded-for': address(13_000_000 + i), ...(i % 2 ? { 'inlet-user-token': tokenOf(s, `crash-${id}-${i}`) } : {}) };
    const own = [];
    const me = { headers, own };
    const say = async (conversationId) => {
      const body = { messageId: randomUUID(), text: `message ${randomUUID()}` };
      const answer = await untilAnswered('POST', `${base}/client/conversations${conversationId ? `/${conversationId}/messages` : ''}`, body, headers);
      if (answer.status !== 201) throw new Error(`a message was refused: ${answer.status} ${answer.text}`);
      const { conversation, entry, participantSecret } = answer.json();
      if (participantSecret) headers['inlet-participant'] = participantSecret;
      sent.push({ ...body, conversationId: conversation.id, entryId: entry.id, lostAt: answer.lostAt });
      if (!conversations.has(conversation.id)) {
        conversations.set(conversation.id, me);
        own.push(conversation.id);
      }
    };
    me.say = say;
    const cursors = new Map();
    /** What a person has on the screen: each entry once, whatever was asked again. */
    me.look = async (conversationId) => {
      for (let more = true; more; ) {
        const cursor = cursors.get(conversationId);
        const answer = await untilAnswered('GET', `${base}/client/conversations/${conversationId}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, undefined, headers);
        if (answer.status !== 200) throw new Error(`a read was refused: ${answer.status} ${answer.text}`);
        const body = answer.json();
        if (body.notModified) return;
        if (body.restart) shown.set(conversationId, new Map());
        const held = shown.get(conversationId);
        for (const entry of body.entries) {
          if (held.has(entry.position) || [...held.values()].some((one) => one.id === entry.id)) doubles.push(entry.id);
          held.set(entry.position, entry);
        }
        cursors.set(conversationId, body.cursor);
        more = body.more;
      }
    };
    await say(null);
    while (writing) {
      await sleep(Math.random() * 1_500);
      await say(Math.random() < 0.1 ? null : pick(own));
      await me.look(pick(own));
    }
  }

  const replies = []; // { text, entryId | null, refused, back: null | 'taken' | 'left' }
  const undoing = [];
  let changed = 0;
  async function replyTo(conversationId, headers, takeBack) {
    const read = await untilAnswered('GET', `${base}/conversations/${conversationId}`, undefined, headers);
    if (read.status !== 200) throw new Error(`a member could not read: ${read.status} ${read.text}`);
    const one = { text: `reply ${randomUUID()}`, conversationId, entryId: null, refused: null, back: null };
    const answer = await untilAnswered('POST', `${base}/conversations/${conversationId}/replies`, { markdown: one.text, attachmentIds: [], then: 'wait', lastSeen: read.json().entries.at(-1).position, assign: Math.random() < 0.5 }, { ...headers, 'idempotency-key': randomUUID() });
    replies.push(one);
    if (answer.status >= 300) {
      one.refused = answer.json().error.code;
      if (one.refused !== 'conversation_changed') throw new Error(`a reply was refused: ${answer.status} ${answer.text}`);
      changed += 1;
      return one;
    }
    one.entryId = answer.json().id;
    one.lostAt = answer.lostAt;
    if (takeBack)
      undoing.push(
        (async () => {
          await sleep(Math.random() * 11_000);
          const undone = await untilAnswered('POST', `${base}/conversations/${conversationId}/replies/${one.entryId}/undo`, undefined, headers);
          const code = undone.status < 300 ? null : undone.json().error.code;
          // Not found by a later try: an earlier one, whose answer was lost, took it back.
          if (code === null || (code === 'not_found' && undone.tries > 0)) [one.back, one.byNotFound] = ['taken', code !== null];
          else if (code === 'reply_already_sent') one.back = 'left';
          else throw new Error(`taking back answered ${undone.status} ${undone.text}`);
        })(),
      );
    return one;
  }
  const memberHeaders = [];
  for (let i = 1; i <= REPLIERS; i += 1) memberHeaders.push({ cookie: await signIn(memberEmail(i), 15_900_000 + Math.floor(Math.random() * 90_000)), 'x-forwarded-for': address(14_100_000 + i) });
  async function replier(headers) {
    while (conversations.size === 0) await sleep(100);
    while (writing) {
      await sleep(Math.random() * 1_000);
      await replyTo(pick([...conversations.keys()]), headers, Math.random() < 0.4);
    }
  }

  const before = loadNow();
  const began = Date.now();
  const everybody = [...Array.from({ length: CLIENTS }, (_, i) => client(i)), ...memberHeaders.map(replier)];
  let failed = null;
  for (const one of everybody) one.catch((error) => ((failed ??= error), (writing = false)));

  const healthy = async () => {
    for (const from = Date.now(); Date.now() - from < 120_000; await sleep(100)) if ((await call('GET', '/v1/health', undefined, {}).catch(() => null))?.status === 200) return;
    throw new Error('the server did not come back within two minutes');
  };
  let kills = 0;
  await sleep(3_000);
  for (; kills < times && writing; kills += 1) {
    await docker('kill', '--signal', 'KILL', container);
    await docker('start', container);
    await healthy();
    if ((kills + 1) % 10 === 0) console.log(`killed ${kills + 1} times: ${sent.length} messages, ${replies.length} replies, ${retries} retries`);
    await sleep(200 + Math.random() * 4_000);
  }
  writing = false;
  await Promise.all(everybody);
  await Promise.all(undoing);
  if (failed) throw failed;

  // --- What became of it ---------------------------------------------------------------------------------
  const failures = [];
  const check = (what, found) => {
    const count = Array.isArray(found) ? found.length : Number(found);
    console.log(`${count === 0 ? 'ok    ' : 'FAILED'} ${what}${count === 0 ? '' : `: ${count} ${JSON.stringify(Array.isArray(found) ? found.slice(0, 5) : found)}`}`);
    if (count > 0) failures.push(what);
  };
  const late = () => rows(`select id from support_entries where support_database_id = $1 and kind = 'reply' and released_at is null and leaves_at < now() - interval '5 seconds'`, [id]);
  /** Until everything has left. Slack takes one message a second: as long as some leave, for longer than the lease of one (60 s), it goes on. */
  const settled = async () => {
    for (let [last, since] = [Infinity, Date.now()]; Date.now() - since < 120_000; await sleep(1_000)) {
      const [row] = await rows(`select (select count(*) from support_entries where support_database_id = $1 and kind = 'reply' and released_at is null) + (select count(*) from notification_deliveries where feedback_database_id = $1 and status = 'pending') as open`, [id]);
      const open = Number(row.open);
      if (open === 0) return;
      if (open < last) [last, since] = [open, Date.now()];
    }
  };
  await settled();
  // Nobody is stuck: each conversation takes a message of its person and a reply, which leaves.
  const all = [...conversations.entries()];
  const probes = [];
  for (let from = 0; from < all.length; from += 10)
    probes.push(...(await Promise.all(all.slice(from, from + 10).map(async ([conversationId, me], k) => {
      await me.say(conversationId);
      return replyTo(conversationId, memberHeaders[k % REPLIERS], false);
    }))));
  await settled();
  for (const [conversationId, me] of all) await me.look(conversationId);

  const stored = await rows(`select id, conversation_id, client_message_id, text, kind, client_position, released_at, created_at from support_entries where support_database_id = $1`, [id]);
  const released = await rows(`select entry_id, count(*)::int as times from load_released where entry_id = any($1) or entry_id in (select id from support_entries where support_database_id = $2) group by 1`, [replies.flatMap(({ entryId }) => entryId ?? []), id]);
  const releases = new Map(released.map((row) => [row.entry_id, row.times]));
  const by = (key) => Map.groupBy(stored, (row) => row[key]);
  const [byMessage, byText] = [by('client_message_id'), by('text')];
  const taken = replies.filter(({ back }) => back === 'taken');
  const left = replies.filter(({ entryId, back }) => entryId && back !== 'taken');

  console.log(`\n${kills} kills in ${Math.round((Date.now() - began) / 1000)} s, load average ${before.join(' ')} before, ${loadNow().join(' ')} after. ${retries} requests sent again.`);
  console.log(`${sent.length} messages in ${conversations.size} conversations. ${replies.length} replies: ${left.length} left, ${taken.length} taken back (${taken.filter(({ byNotFound }) => byNotFound).length} known by a later try that found nothing), ${changed} refused because something was written meanwhile. ${sink ? `${announced.length} announcements.` : ''}`);
  // What the kills were for: written, and the answer lost.
  const at = new Map(stored.map((row) => [row.id, row.created_at.getTime()]));
  const unheard = (list) => list.filter(({ entryId, lostAt }) => lostAt > (at.get(entryId) ?? Infinity)).length;
  const [{ again }] = await rows(`select count(*)::int as again from notification_deliveries where feedback_database_id = $1 and attempts > 1`, [id]);
  console.log(`Stored though no answer came, and asked again: ${unheard(sent)} messages, ${unheard(left)} replies. Announcements tried again after a kill: ${again}.`);
  console.log('Answers:', answers);
  check('answers of 500', faults);
  check('messages not stored exactly once', sent.filter(({ messageId, text }) => byMessage.get(messageId)?.length !== 1 || byText.get(text)?.length !== 1));
  check('messages stored that nobody sent', stored.filter(({ kind, client_message_id: key }) => kind === 'message' && !sent.some(({ messageId }) => messageId === key)));
  check('replies not stored exactly once', left.filter(({ text }) => byText.get(text)?.length !== 1));
  check('replies not released exactly once', left.filter(({ entryId }) => releases.get(entryId) !== 1));
  check('replies released though taken back', taken.filter(({ entryId, text }) => releases.has(entryId) || byText.has(text)));
  check('replies stored though refused', replies.filter(({ refused, text }) => refused && byText.has(text)));
  check('replies that could not be taken back and did not leave', replies.filter(({ back, entryId }) => back === 'left' && releases.get(entryId) !== 1));
  check('replies past their time', await late());
  check('entries shown twice to a person', doubles);
  check('conversations whose person does not hold exactly what was sent', all.filter(([conversationId]) => {
    const held = [...(shown.get(conversationId)?.values() ?? [])].map((one) => one.id).sort();
    const there = stored.filter((row) => row.conversation_id === conversationId && row.client_position !== null).map((row) => row.id).sort();
    return JSON.stringify(held) !== JSON.stringify(there);
  }).map(([conversationId]) => conversationId));
  check('conversations that take no message or no reply', probes.filter(({ entryId }) => !entryId));
  check('conversations whose state, wait or positions do not follow from what was written', await rows(`
    select c.id, c.state, c.awaiting_since, last.kind from support_conversations c
      cross join lateral (select kind from support_entries e where e.conversation_id = c.id and kind in ('message', 'reply') order by position desc limit 1) last
      cross join lateral (select max(position) as position, count(client_position)::int as seen, max(client_position) as client from support_entries e where e.conversation_id = c.id) e
     where c.support_database_id = $1 and (c.last_client_position <> e.client or e.seen <> e.client or c.last_position < e.position
        or (last.kind = 'reply' and (c.state <> 'waiting' or c.awaiting_since is not null)) or (last.kind = 'message' and (c.state not in ('new', 'open') or c.awaiting_since is null)))`, [id]));
  check('conversations nobody opened, or numbers given twice', (await rows('select count(*)::int as n from support_conversations where support_database_id = $1', [id]))[0].n - conversations.size);
  check('announcements a worker still holds, or gave up', await rows(`select id, kind, status, attempts, last_error from notification_deliveries where feedback_database_id = $1 and status <> 'sent'`, [id]));
  check('transactions left open, or locks of nobody', await rows(`select a.pid, a.state, a.query from pg_stat_activity a where a.datname = current_database() and a.pid <> pg_backend_pid() and (a.state like 'idle in transaction%' and a.state_change < now() - interval '30 seconds' or a.wait_event_type = 'Lock' and a.query_start < now() - interval '30 seconds')`));

  await db.query('drop trigger load_released on support_entries; drop function load_released; drop table load_released');
  sink?.close();
  if (failures.length > 0) process.exitCode = 1;
}

const step = { setup, context, run, crash }[process.argv[2]];
if (!step) {
  console.error('Usage: node scripts/support-load.mjs setup|context|run|crash [times]');
  process.exit(2);
}
try {
  await step();
} finally {
  await db.end();
  agent.destroy();
}
