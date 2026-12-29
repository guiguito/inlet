/**
 * The core in the pages of real browsers, from another origin than Inlet's, whose place a small server takes here (FL-021, FL-031,
 * FL-033, FL-035): node tool/web.mjs [chromium|firefox|webkit] [--js|--wasm] [--flutter=3.50.4]
 * test/web/page/main.dart does what its address says, and prints what it found.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as playwright from '@playwright/test';
import { LATEST, run } from './flutter.mjs';

const asked = process.argv.slice(2);
const version = asked.find((one) => one.startsWith('--flutter='))?.slice(10) ?? LATEST;
const names = asked.filter((one) => !one.startsWith('--'));
const kinds = ['js', 'wasm'].filter((kind) => !['--js', '--wasm'].some((one) => asked.includes(one)) || asked.includes(`--${kind}`));

const root = mkdtempSync(path.join(tmpdir(), 'inlet-flutter-web-'));
const cwd = path.join(root, 'inlet_flutter');

/** Builds the page once for each compiler. Nothing of it comes from another address. */
async function build(kind) {
  const out = path.join(root, kind);
  const { status } = await run(version, ['build', 'web', '--no-pub', '--no-web-resources-cdn', '--no-wasm-dry-run', '--target=test/web/page/main.dart', `--output=${out}`, ...(kind === 'wasm' ? ['--wasm'] : [])].filter((one) => kind === 'js' || one !== '--no-wasm-dry-run'), { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
  if (status !== 0) throw new Error(`The page was not built as ${kind}.`);
  return out;
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };
const listen = (handler) => new Promise((resolve) => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve(server));
});
const pages = (folder) => listen((request, response) => {
  try {
    const name = decodeURIComponent(new URL(request.url, 'http://x').pathname);
    const body = readFileSync(path.join(folder, name === '/' ? 'index.html' : path.normalize(name)));
    response.writeHead(200, { 'content-type': TYPES[path.extname(name === '/' ? '.html' : name)] ?? (name === '/' ? 'text/html' : 'application/octet-stream') }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});

/** Inlet's rules for other origins (apps/api/src/app.ts), and what arrived. */
const arrived = [];
let redirects = false;
/** Whether health lists analytics and config, which the server then answers as Inlet does. */
let listed = false;
/** Whether a submission of the feedback trial finds the server failing. */
let isFailing = false;
/** A form, an intent, a picture and a submission, as Inlet answers them. */
const feedbackAnswer = (url) => url.endsWith('/form')
  ? { feedbackDatabaseId: 'fdb_web', formVersionId: 'fv_1', formVersion: 1, publishedAt: '', pages: [{ id: 'p', elements: [{ id: 'words', type: 'text', label: 'W', maxLength: 100 }, { id: 'shot', type: 'screenshot', label: 'S', maxCount: 1, maxFileBytes: 60000, acceptedMediaTypes: ['image/png'] }] }] }
  : url.endsWith('/submission-intents') ? { intentId: 'int_1', token: 'tok', formVersion: 1, expiresAt: new Date(Date.now() + 1_800_000).toISOString() }
  : url.endsWith('/attachments') ? { attachmentId: 'att_1', mediaType: 'image/webp', width: 1, height: 1, bytes: 1 }
  : { submissionId: 'sub_1', status: 'accepted', formVersion: 1, createdAt: '' };
/** One conversation of one device, whose cursor is how many replies it has. */
const supportState = { secret: 'isp_web', replies: 0, polls: { shownSeconds: 1, foregroundSeconds: 1 } };
const supportAnswer = ({ method, url, headers }, body) => {
  if (url.endsWith('/health')) return { capabilities: ['support'] };
  const { replies, polls, secret } = supportState;
  const conversation = { id: 'cnv_web', number: 1, subject: 'from a page', state: 'open', writable: true, createdAt: '', unread: replies, continues: null, lastEntry: null, rating: null };
  if (method === 'POST') return { conversation, entry: { id: 'ent_1', position: 1, kind: 'message', at: '', text: 'from a page', messageId: JSON.parse(body).messageId, attachments: [] }, participantSecret: secret };
  if (headers['inlet-participant'] !== secret) return { cursor: 'none', polls, canWrite: true, conversations: [] };
  return url.endsWith(`cursor=c${replies}`) ? { notModified: true, polls } : { cursor: `c${replies}`, polls, canWrite: true, conversations: [conversation] };
};
/** Whether this Inlet serves Customer Support, and nothing else. */
let isSupport = false;
const elsewhere = await listen((request, response) => {
  arrived.push({ elsewhere: true, url: request.url });
  response.writeHead(200, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }).end('{}');
});
const inlet = await listen((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
    const body = Buffer.concat(chunks);
    if (request.method !== 'OPTIONS') arrived.push({ url: request.url, headers: request.headers, body });
    const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'Retry-After' };
    if (redirects) return response.writeHead(307, { ...cors, location: `http://127.0.0.1:${elsewhere.address().port}${request.url}` }).end();
    if (request.method === 'OPTIONS') return response.writeHead(204, { ...cors, 'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, x-inlet-intent-token, inlet-participant, inlet-user-token' }).end();
    if (isFailing && request.url.endsWith('/submit')) return response.writeHead(500, cors).end();
    const answer = isSupport ? supportAnswer(request, body)
      : request.url.includes('/fdb_web/') ? feedbackAnswer(request.url)
      : request.url.endsWith('/reports') ? { reportId: 'rep_1', groupId: 'grp_1', isNewGroup: true, isRegression: false }
      : request.url.endsWith('/reports/batch') ? { results: JSON.parse(body).reports.map((_, index) => ({ ok: true, index, reportId: 'rep_1', groupId: 'grp_1', isNewGroup: true, isRegression: false })) }
      : !listed ? { capabilities: [], length: body.length }
      : request.url.endsWith('/fetch') ? { version: 1, values: { greeting: 'hello' }, experiments: {}, live: [], etag: 'e1', refreshIntervalSeconds: 600, warnings: [] }
      : request.url.endsWith('/batch') ? { accepted: 0, duplicates: 0, rejected: [], warnings: [] }
      : { capabilities: ['analytics', 'config'] };
    response.writeHead(request.url === '/v1/health' || listed ? 200 : 201, { ...cors, 'content-type': 'application/json', 'retry-after': '7' }).end(JSON.stringify(answer));
  });
});
const inletUrl = `http://127.0.0.1:${inlet.address().port}`;

const until = async (what, why) => {
  const end = Date.now() + 40_000;
  while (!what()) {
    if (Date.now() > end) throw new Error(why());
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

function trials(browser, origin, kind) {
  async function open(context, query) {
    const page = await context.newPage();
    const told = [];
    const console = [];
    page.on('console', (message) => (message.text().startsWith('TRIAL ') ? told.push(JSON.parse(message.text().slice(6))) : console.push(message.text())));
    page.on('pageerror', (error) => console.push(String(error)));
    await page.goto(`${origin}/?${new URLSearchParams({ url: inletUrl, ...query })}`);
    const next = async () => {
      await until(() => told.length > 0, () => `The page said nothing: ${console.join('\n')}`);
      return told.shift();
    };
    return { page, next, console };
  }
  const isolated = async (work, script) => {
    const context = await browser.newContext();
    if (script) await context.addInitScript(script);
    try {
      return await work(context);
    } finally {
      await context.close();
    }
  };

  return {
    'a form with a picture of the application is submitted, and what did not go leaves from the next page, once': () => isolated(async (context) => {
      arrived.length = 0;
      isFailing = true;
      try {
        const { page, next } = await open(context, { do: 'feedback' });
        const told = await next();
        assert.deepEqual([told.added, told.status], [null, 'pending']);
        const upload = arrived.find(({ url }) => url.endsWith('/attachments'));
        assert.ok(upload.body.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47])) && upload.body.length < 62000, `${upload.body.length}`);
        isFailing = false;
        arrived.length = 0;
        await page.goto(`${origin}/?${new URLSearchParams({ url: inletUrl, do: 'feedback', later: 'yes' })}`);
        await next();
        await until(() => arrived.some(({ url }) => url.endsWith('/submit')), () => 'the submission never left');
        const sent = arrived.filter(({ url }) => url.endsWith('/submit'));
        assert.equal(sent.length, 1);
        assert.deepEqual(JSON.parse(sent[0].body).answers, { words: { value: 'from a page' }, shot: { attachmentIds: ['att_1'] } });
      } finally {
        isFailing = false;
      }
    }),
    'of two tabs one asks for the conversations of both, and the other goes on when it is closed': () => isolated(async (context) => {
      isSupport = true;
      supportState.replies = 0;
      arrived.length = 0;
      const gets = () => arrived.filter(({ url }) => url.includes('/client/conversations')).length;
      try {
        const one = await open(context, { do: 'support', writes: 'yes' });
        assert.equal((await one.next()).subject, 'from a page');
        const two = await open(context, { do: 'support' });
        const found = await two.next();
        assert.deepEqual([found.subject, found.unread], ['from a page', 0]);
        assert.doesNotMatch(JSON.stringify(found.messages), /isp_|from a page/);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const before = gets();
        await new Promise((resolve) => setTimeout(resolve, 8000));
        // Each by itself would ask eight times.
        assert.ok(gets() - before >= 5 && gets() - before <= 11, `${gets() - before} requests in 8 seconds`);
        supportState.replies = 1;
        for (const { next } of [one, two]) {
          let told = await next();
          while (told.unread !== 1) told = await next();
        }
        await one.page.close();
        const alone = gets();
        await new Promise((resolve) => setTimeout(resolve, 5000));
        assert.ok(gets() - alone >= 3, `${gets() - alone} requests in 5 seconds`);
        assert.equal(arrived.filter(({ url, headers }) => url.includes('/client/') && headers['inlet-participant'] && headers['inlet-participant'] !== 'isp_web').length, 0);
      } finally {
        isSupport = false;
      }
    }),
    'of two tabs one fetches the configuration for both, and they are one session': () => isolated(async (context) => {
      listed = true;
      arrived.length = 0;
      try {
        const one = await (await open(context, { do: 'tabs' })).next();
        const two = await (await open(context, { do: 'tabs' })).next();
        assert.deepEqual([one.ready, one.greeting, two.ready, two.greeting], [true, 'hello', true, 'hello']);
        assert.ok(one.session);
        assert.equal(two.session, one.session);
        assert.equal(arrived.filter(({ url }) => url.endsWith('/fetch')).length, 1);
        const events = arrived.filter(({ url }) => url.endsWith('/batch')).flatMap(({ body }) => JSON.parse(body).events);
        assert.deepEqual(events.map(({ name }) => name), ['app_installed', 'app_started']);
      } finally {
        listed = false;
      }
    }),
    'a page closed a second after an event has sent it': () => isolated(async (context) => {
      listed = true;
      arrived.length = 0;
      try {
        const { page, next } = await open(context, { do: 'quick' });
        await next();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await page.goto('about:blank');
        await until(() => arrived.some(({ url, body }) => url.endsWith('/batch') && body.toString().includes('"quick"')), () => 'it never arrived');
      } finally {
        listed = false;
      }
    }),
    'two pages of one origin are one session and one installation, and lose nothing of each other’s': () => isolated(async (context) => {
      const first = await open(context, { do: 'write', name: 'one' });
      const one = await first.next();
      assert.ok(one.session && one.installation && !one.ephemeral, JSON.stringify(one));
      assert.ok(one.browser, JSON.stringify(one));
      assert.equal(one.told.filter((what) => what === 'announced').length, 1);
      const two = await (await open(context, { do: 'write', name: 'two' })).next();
      assert.deepEqual([two.session, two.installation], [one.session, one.installation]);
      assert.ok(!two.told.includes('announced'));
      assert.equal(two.waiting, 10);
      const [three, four] = await Promise.all(['three', 'four'].map(async (name) => (await open(context, { do: 'write', name })).next()));
      assert.equal(three.session, four.session);
      // Neither sees at once what the other writes at that moment. The next page does.
      await first.page.goto(`${origin}/?${new URLSearchParams({ url: inletUrl, do: 'write', name: 'five' })}`);
      const again = await first.next();
      assert.deepEqual([again.session, again.waiting], [one.session, 25]);
      if (kind === 'js') assert.equal(one.wasm, false);
      else console.log(`          compiled to ${one.wasm ? 'WebAssembly' : 'JavaScript, which this browser is given'}`);
    }),

    'a request outlives the page, up to 60 KiB of them': async () => {
      // Playwright closes a page of the other two without its last event.
      for (const how of browser.browserType().name() === 'chromium' ? ['hidden', 'closed', 'left'] : ['hidden', 'left']) {
        await isolated(async (context) => {
          const { page, next } = await open(context, { do: 'leave', name: how });
          await next();
          arrived.length = 0;
          if (how === 'hidden') {
            await page.evaluate(() => {
              Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
              document.dispatchEvent(new Event('visibilitychange'));
            });
            assert.deepEqual((await next()).sent, [true, true, false]);
          }
          if (how === 'closed') await page.close({ runBeforeUnload: true });
          if (how === 'left') await page.goto('about:blank');
          const found = () => arrived.filter(({ body }) => body?.toString().includes(`"${how}"`)).length;
          await until(() => found() >= 2, () => `${how}: ${found()} of 2 arrived`);
        });
      }
    },

    'an upload arrives with its proof, and no header but those allowed': () => isolated(async (context) => {
      arrived.length = 0;
      const told = await (await open(context, { do: 'send' })).next();
      assert.deepEqual([told.status, told.progress, told.retryAfter], [201, [1], 7]);
      assert.ok(told.body.length > 300_000);
      assert.equal(arrived.find(({ url }) => url.endsWith('/attachments')).headers['x-inlet-intent-token'], 'secret');
      // The browser's own, which no page can leave out, and ours. `referer` is not among them.
      const allowed = /^(authorization|content-type|x-inlet-intent-token|accept|accept-encoding|accept-language|connection|content-length|host|origin|user-agent|cache-control|pragma|priority|dnt|sec-.*)$/;
      for (const { headers } of arrived) for (const name of Object.keys(headers)) assert.match(name, allowed);
    }),

    'an upload that is redirected is refused and named, and the second address hears nothing': () => isolated(async (context) => {
      redirects = true;
      arrived.length = 0;
      try {
        const { next, console } = await open(context, { do: 'send' });
        const told = await next();
        assert.deepEqual([told.status, told.reason], [0, 'network']);
        assert.equal(told.messages.filter((message) => message.includes('redirect')).length, 1, JSON.stringify([told.messages, arrived.map(({ url }) => url), console]));
        assert.ok(!arrived.some((one) => one.elsewhere));
      } finally {
        redirects = false;
      }
    }),

    'an error in a timer, a future, a click and a build is one report each, and nothing in it is a person’s': () => isolated(async (context) => {
      arrived.length = 0;
      const { page, next, console } = await open(context, { do: 'crash', app: 'yes' });
      await next();
      await page.mouse.click(200, 200);
      const { dropped } = await next();
      const reports = arrived.filter(({ url }) => url.includes('/reports')).flatMap(({ body }) => JSON.parse(body).reports ?? [JSON.parse(body)]);
      const told = reports.map(({ kind, exception }) => `${kind} ${exception.type}`).sort();
      assert.deepEqual(told, ['exception FormatException', 'exception RangeError', 'exception StateError', 'render-error UnsupportedError'], console.join('\n'));
      assert.deepEqual(dropped, []);
      assert.doesNotMatch(JSON.stringify(reports), /Alice|localhost|127\.0\.0\.1|minified/);
      for (const { exception, platform, runtime, os } of reports) {
        assert.ok(exception.frames.length > 0 && exception.frames.every(({ inApp, file }) => inApp && /^main\.dart\.(js|wasm)$/.test(file)), JSON.stringify(exception.frames));
        assert.deepEqual([exception.message, exception.handled, platform, runtime.name, os.arch], ['<redacted>', true, 'other', 'flutter', undefined]);
      }
    }),

    'the same words in two places are two reports, captured without a trace or thrown as an expression': () => isolated(async (context) => {
      arrived.length = 0;
      await (await open(context, { do: 'places' })).next();
      const reports = arrived.filter(({ url }) => url.includes('/reports')).flatMap(({ body }) => JSON.parse(body).reports ?? [JSON.parse(body)]);
      assert.deepEqual(reports.map(({ exception }) => exception.type).sort(), ['FormatException', 'FormatException', 'StateError', 'StateError']);
      const tops = reports.map(({ exception: { frames: [{ function: name, line, col }] } }) => `${name}:${line}:${col}`);
      assert.equal(new Set(tops).size, 4, tops.join(' '));
    }),

    'without app, the page still tells of a timer’s error': () => isolated(async (context) => {
      arrived.length = 0;
      const { next, console } = await open(context, { do: 'crash', app: 'no' });
      await next();
      await next();
      const reports = arrived.filter(({ url }) => url.includes('/reports')).flatMap(({ body }) => JSON.parse(body).reports ?? [JSON.parse(body)]);
      assert.equal(reports.filter(({ kind }) => kind === 'render-error').length, 1, console.join('\n'));
      const others = reports.filter(({ kind }) => kind === 'exception');
      assert.ok(others.length >= 1 && others.every(({ exception }) => exception.type === 'Error' && exception.frames.some(({ inApp }) => inApp)), JSON.stringify(others));
      assert.doesNotMatch(JSON.stringify(reports), /Alice|localhost/);
    }),

    'errors of timers and futures are heard by the zone of app, and told again by the page': () => isolated(async (context) => {
      const { heard, told } = await (await open(context, { do: 'errors' })).next();
      assert.deepEqual(heard, ['Bad state: in a future', 'Bad state: in a timer']);
      assert.equal(told, 2);
    }),

    'a browser that refuses to store, or is full': async () => {
      for (const [how, script] of Object.entries({
        refused: () => Object.defineProperty(window, 'localStorage', { get: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); } }),
        full: () => { Storage.prototype.setItem = () => { throw new DOMException('Full.', 'QuotaExceededError'); }; },
      })) {
        await isolated(async (context) => {
          const told = await (await open(context, { do: 'write', name: how })).next();
          assert.deepEqual([told.ephemeral, told.waiting], [true, 5], how);
        }, script);
      }
    },
  };
}

let failed = 0;
const servers = [];
try {
  cpSync(fileURLToPath(new URL('..', import.meta.url)), cwd, { recursive: true, filter: (from) => !/[\\/](\.dart_tool|build|pubspec\.lock)$/.test(from) });
  mkdirSync(path.join(cwd, 'web'));
  writeFileSync(path.join(cwd, 'web/index.html'), '<!DOCTYPE html><html><head><base href="$FLUTTER_BASE_HREF"><title>Inlet</title></head><body><script src="flutter_bootstrap.js" async></script></body></html>');
  if ((await run(version, ['pub', 'get'], { cwd, stdio: 'ignore' })).status !== 0) throw new Error('pub get failed.');
  for (const kind of kinds) {
    const server = await pages(await build(kind));
    servers.push(server);
    for (const name of names.length > 0 ? names : ['chromium', 'firefox', 'webkit']) {
      const browser = await playwright[name].launch();
      console.log(`${name}, ${kind}`);
      try {
        for (const [title, trial] of Object.entries(trials(browser, `http://localhost:${server.address().port}`, kind))) {
          try {
            await trial();
            console.log(`  ok    ${title}`);
          } catch (error) {
            failed += 1;
            console.log(`  FAIL  ${title}\n${error.stack}`);
          }
        }
      } finally {
        await browser.close();
      }
    }
  }
} finally {
  for (const server of [...servers, inlet, elsewhere]) server.close();
  rmSync(root, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
