# Contributing to Inlet

Thanks for looking. Issues and pull requests are both welcome.

## Before a large change

Open an issue first. Inlet has a written product specification
([docs/PRD.md](docs/PRD.md)) and a written record of every technical decision
([docs/DECISIONS.md](docs/DECISIONS.md)); a feature that contradicts either needs a
conversation before it needs code, and it is kinder to have that conversation before
you have written it.

Small fixes — a bug, a typo, a clearer error message — need no ceremony. Send them.

## Getting set up

Node.js 22 or newer.

```bash
npm install
npm run services:up      # local PostgreSQL, RustFS and ClickHouse binaries, no Docker needed
cp .env.example .env
npm run dev              # API on :3000, web on :5173
```

`npm run services:down` stops them again.

The first run downloads PostgreSQL (through `embedded-postgres`) and the RustFS and
ClickHouse release binaries, each checked against a SHA-256 pinned in
`scripts/local-services.mjs`, into `.dev/`. ClickHouse is the large one: about 180 MB on
macOS and 220 to 240 MB on Linux, downloaded once, and 800 to 900 MB on disk once unpacked
(the macOS binary unpacks itself on its first start). On an Intel Mac, which RustFS publishes
no binary for, run the Docker services instead: `docker compose -f docker-compose.dev.yml
up -d` uses the same ports and credentials, and the scripts reuse whatever already listens
on them.

What runs where, all on 127.0.0.1 only:

| Service | Port | Credentials | Data |
| --- | --- | --- | --- |
| PostgreSQL | 5433 | `inlet` / `inlet` | `.dev/pgdata` |
| RustFS | 9010 | `inletdev` / `inletdevsecret` | `.dev/storage` |
| ClickHouse | 8124 (HTTP), 9124 (native, for `.dev/bin/clickhouse client --port 9124 --user inlet --password inlet`) | writer `inlet` / `inlet`, read-only `inlet_reader` / `inlet_reader` | `.dev/clickhouse` |

ClickHouse, the analytics event store, is sized for a laptop (a 6 GB ceiling, small caches,
no system log tables). The tests use its `inlet_test` database and the end-to-end server
`inlet_e2e`. To use analytics with `npm run dev`, uncomment the `INLET_CLICKHOUSE_*` lines
in `.env`.

The suites, one at a time:

```bash
npm run test:unit         # pure logic: validation, hashing, CSV, images
npm run test:integration  # the API against real PostgreSQL, RustFS and ClickHouse
npm run test:e2e          # the HTTP contract and the interface in a browser
npm run test:all
```

The end-to-end suite builds and starts the server from the same artefacts the Docker
image ships, so what is tested is what is deployed.

## What is expected of a change

```bash
npm run typecheck
npm run test:all
```

Both pass before a pull request is ready. `test:all` starts the local services it needs.
`npm run test:coverage` runs the same suites as `npm test` and measures line coverage over each
workspace's `src/`; CI runs it in place of `npm test` and publishes the figure, with the run's
test counts, behind the README's badges. It is reported, not enforced.
GitHub Actions runs the same checks on every push and pull request
(`.github/workflows/ci.yml`), plus `npm run test:metro -w inlet-sdk`, which bundles the SDK's
React Native entries with Metro on React Native 0.74; run that one locally when you touch an
entry React Native imports.

### Two runs at once

The suites reset their databases and bucket between tests, so two runs against the same
services, from two checkouts or two agents in one working tree, would wipe each other's data.
Give each run its own slot, an integer from 1 to 9:
`INLET_TEST_SLOT=1 npm run test -w @inlet/api` in one shell and `INLET_TEST_SLOT=2 npm run
test -w @inlet/api` in the other, and the same for `npx playwright test`. A slot suffixes the
PostgreSQL and ClickHouse databases (`inlet_test_1`, `inlet_e2e_1`) and the buckets
(`inlet-test-1`, `inlet-e2e-1`), serves the end-to-end server on port 3100 + slot with the fake
Slack on 3110 + slot and the receiver of outbound webhooks on 3130 + slot, looks for the mail providers, the DNS and a link domain on 3150, 3170, 3190 and 3210 + slot, where a test starts a fake (`e2e/server-fakes.mjs`), and writes Playwright's output to `test-results-<slot>`. The end-to-end server
builds and serves the web app from `apps/web/dist-<slot>`, so one run's build never empties
the files another run is serving. The services stay the ones above. Without the variable
nothing changes.

Restart the services after a day of suites (`npm run services:down`, then `up`): the local ClickHouse keeps more and more memory, and in
the end refuses the largest inserts of the analytics tests with `query_limit_exceeded`.

### The live Slack test

One suite is opt-in, because it posts a real message to a real Slack channel:

```bash
INLET_TEST_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/... \
  npm run test:live -w @inlet/api
```

With the variable unset it skips, which is why `test:all` stays green without a Slack
workspace. Put the URL in `.env` — not tracked — and never in a committed file. A
webhook URL is the whole authorization to post in a workspace.

### The live Resend test

Opt-in too: `INLET_TEST_RESEND=1 npx vitest run test/live/resend.test.ts` in `apps/api` sends seven
messages to Resend's own test addresses with the `RESEND_API_KEY` of `.env`. They count toward that
account's quota, and webhooks other applications have there are told of them. Nothing on the account is
created or changed.

**Committed test fixtures must not look like real credentials.** The Slack fixture in
`test/unit/notifications.test.ts` carries hyphens in its last path segment on purpose:
secret scanners recognise a Slack webhook by its shape and cannot tell a fixture from a
live URL, so an all-alphanumeric one blocks pushes from this repository *and from every
fork of it*. If you add a fixture shaped like a credential, break the shape somewhere
the code under test does not care about.

### The figures of the Email acceptance criteria

`email-acceptance.test.ts`, `email-acceptance-gaps.test.ts` and `email-acceptance-kill.test.ts` run smaller than the criteria they
prove, to keep the suite short. With `INLET_ACCEPTANCE_FULL=1` they use the criteria's own figures, such as 20,000 messages marked
critical or fifty kills of the server for each provider. In `apps/api`, about five minutes:

```bash
INLET_ACCEPTANCE_FULL=1 INLET_TEST_SLOT=1 npx vitest run test/integration/email-acceptance
```

### The live Amazon SES test

It proves that AWS still answers as `test/setup/fake-ses.ts` does. It needs `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
`AWS_REGION` in `.env`, and an address on a domain verified in that account:

```bash
INLET_TEST_SES_FROM=inlet@mail.example.com npm run test:live -w @inlet/api
```

It writes five messages to the mailbox simulator, creates a topic, a queue and a configuration set named `inlet-ecn_…`, and
deletes them. If it is interrupted, delete those by hand. The payloads in `test/fixtures/ses-events.json` were recorded so, with
addresses and account numbers replaced.

**Tests are not optional for logic.** The unit, integration and end-to-end suites are
the reason the project can be changed confidently.
A behavioural change without a test that fails before it and passes after is not
finished. Conversely, do not add a test that cannot fail.

**Requirements are cited in the code.** Notice the `FR-xxx` references in comments;
they point at [docs/PRD.md](docs/PRD.md). If you implement something the PRD covers,
cite it. If you implement something it does not cover, say so in the pull request so
the PRD can catch up.

**PostgreSQL changes by adding a migration.** `apps/api/drizzle/0000_initial_schema.sql` is what
deployed servers recorded: it is frozen, and never edited, and so is every later one once it is deployed.
Change `apps/api/src/db/schema.ts` (or a `schema-*.ts` it re-exports), then:

```bash
npm run build:shared
npm run db:generate -- --name what_it_adds
```

which writes the next file of `apps/api/drizzle/`; read it, since a live server runs it over its data. There is no down
migration, so it may create and add, never drop, rename, change a type or make a column required, and the version before
still runs on the result: a new column has a default or may be null. An index that is not unique may be dropped only to be
created again in the same file. A value added to an existing enum cannot be used in the same start, so no default, check or
index of that file names it. `migrations.test.ts` checks these. A migration not yet deployed anywhere is deleted, with its
snapshot and its entry in `meta/_journal.json`, and generated again. Two branches that both made the same number: the
second to merge generates its own again, never renames it, since the migrator goes by the date in the journal.
drizzle-kit cannot express that `email_message_events` is partitioned: that is in the frozen file alone, so a later
partitioned table is written into its migration by hand. The test suites recreate their own databases when the migrations
changed; drop your development database yourself (below). The upgrade in place from the version before Email,
`apps/api/src/db/upgrade-to-email.ts` ([DECISIONS.md](docs/DECISIONS.md) §37.20), still runs first, to the first migration;
the others follow. The rule is in §38.1.

**The ClickHouse migrations are written by hand, and a deployed one is frozen**
([DECISIONS.md](docs/DECISIONS.md) §42). Drizzle manages PostgreSQL only. The event store's schema is the files of
`apps/api/clickhouse/`, applied in order at start and recorded in its `inlet_migrations` table. A
file holds several statements separated by `;`; each must be idempotent (`IF NOT EXISTS`), because a file interrupted part-way is applied
again from the start. Every value in a query is a bound parameter (`{name:Type}`), never text
pasted into the SQL.

After a change to a migration that is not deployed yet, drop the local
databases and let the API and the test suites recreate them: the PostgreSQL databases `inlet`,
`inlet_test*` and `inlet_e2e*` on port 5433 (recreate an empty `inlet` for `npm run dev`), and
the ClickHouse databases of the same names (`.dev/bin/clickhouse client --port 9124 --user inlet
--password inlet --query "DROP DATABASE inlet_test SYNC"`, and so on).

**Match the surrounding code.** This codebase comments the *why*, not the *what*, and
it is fairly consistent about it. A comment explaining that a loop iterates is noise; a
comment explaining why the joins are in that order is the difference between a fix and
a regression. Prose in the interface follows the voice in PRD section 20.6: second
person, present tense, plain words, no exclamation marks.

## Load tests

Four scripts measure the budgets the PRDs set, against a running Inlet. Other programs on the machine decide such figures as much as Inlet does:
note `uptime` with each, and repeat a miss in a quiet minute before believing it.

### Analytics

`scripts/analytics-load.mjs` measures the analytics budgets of the UX Analytics PRD (9.5) against a
running Inlet: it seeds an analytics database straight into ClickHouse, then drives the real API
over HTTP, every budgeted read idle and again while ingest sustains 2,000 events a second. The last
runs and what they found are in [DECISIONS.md](docs/DECISIONS.md) §33.12c and §33.12d. To run it on your own host,
such as the reference node (8 vCPU, 32 GB):

1. Start Inlet with the per-credential ingest limits raised for the test and room for the seed's
   63 names: `INLET_LIMIT_ANALYTICS_PER_KEY_5M=10000000`, `INLET_LIMIT_ANALYTICS_PER_KEY_HOUR=100000000`,
   `INLET_ANALYTICS_NEW_EVENT_NAMES_PER_HOUR=100`, plus the host's own analytics settings
   ([DEPLOYMENT.md](docs/DEPLOYMENT.md#the-host-it-needs)). Use a deployment you can throw away:
   the last step prunes and erases for real.
2. Make its ClickHouse reachable from where the script runs (with Docker Compose, publish port
   8123 of the `clickhouse` service for the test), and set `LOAD_API`, `LOAD_ADMIN_EMAIL`,
   `LOAD_ADMIN_PASSWORD`, `CLICKHOUSE_HTTP`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` (the writer)
   and `CLICKHOUSE_DATABASE`.
3. Run the steps in order:

```bash
node scripts/analytics-load.mjs setup    # a project, two keys, an analytics database, the names
SEED_DAYS=395 SEED_ACTIVE=115000 SEED_EVENTS=87 node scripts/analytics-load.mjs seed   # ~4 billion events
node scripts/analytics-load.mjs storage  # bytes per event and per installation row
node scripts/analytics-load.mjs measure  # every budgeted read, idle (LOAD_REPS, 10)
LOAD_MINUTES=15 LOAD_PIDS=api=<pid>,clickhouse=<pid> node scripts/analytics-load.mjs load
node scripts/analytics-load.mjs passes   # with the API stopped and the same INLET_* environment
```

Each step prints its figures and writes them as JSON under `LOAD_OUT` (`.dev/analytics-load`).
`passes` imports the built API (`npm run build:server` first) and runs from a checkout; every other
step needs only Node. The script's header lists every setting.

### Remote Config

`scripts/config-load.mjs` measures the fetch target of the Remote Config PRD (9.4: 2,000 fetches a
second on one API instance, with a server-side p95 under 10 ms). It publishes a realistic template
(100 parameters, 40 conditions), then sends fetches at a fixed rate, whatever the answers take, from
a fleet of installations that send back their last ETag. Halfway through, it publishes one change.
The last runs and what they found are in [DECISIONS.md](docs/DECISIONS.md) §34.11b.

1. Start Inlet with the default rate limits. To get the server-side figures, preload the probe,
   which records each fetch's time, memory, CPU and the answer cache. Nothing in the product
   changes. The probe listens on `LOAD_PROBE_LISTEN`, `127.0.0.1:9464` by default:
   `NODE_OPTIONS="--import ./scripts/config-load-probe.mjs" node apps/api/dist/server.js`
   (add `--expose-gc` to also get the heap after a full collection). For the country and
   per-address paths, trust the load client as a proxy with `INLET_TRUSTED_PROXIES=127.0.0.1`.
   The script sends each installation's own public address in `X-Forwarded-For`.
2. Set `LOAD_API`, `LOAD_ADMIN_EMAIL` and `LOAD_ADMIN_PASSWORD`, then:

```bash
node scripts/config-load.mjs setup   # a project, a publishable key, a config database, the template published
node scripts/config-load.mjs run     # 15 s of warm-up, then 60 s at 2,000 a second, one publish at 30 s
```

`run` prints the rate it achieved, the answers by status, the client's and the server's
percentiles (overall, before the publish and for the 10 seconds after it), the process's memory and
CPU, the answer cache, and one row a second. It writes them as JSON under `LOAD_OUT`
(`.dev/config-load`). `LOAD_RATE`, `LOAD_SECONDS`, `LOAD_INSTALLATIONS` and the other settings
are listed in the script's header. Against Docker Compose, mount the probe into the `inlet`
service, set `NODE_OPTIONS` and `LOAD_PROBE_LISTEN=0.0.0.0:9464`, and publish that port to the
host's loopback. Run the client on another machine to keep its CPU out of the figures.

### Email

`scripts/email-load.mjs` measures the budgets of the Email PRD (9.3) on its reference workload: 200,000 contacts, 2,000,000 messages of the last month,
and a campaign of 100,000 on the test connection, which delivers nothing. The last runs and what they found are in [DECISIONS.md](docs/DECISIONS.md) §39.20, and those of Release 10 in §37.19.

It writes most of its data straight into PostgreSQL, so give it a deployment you can throw away. To hold the bundled stack to the 2 vCPU and 4 GB of the PRD, put this in
`load.yml`, and start both files together: `docker compose -f docker-compose.yml -f load.yml up -d --build`.

```yaml
services:
  postgres: { cpuset: '0,1', mem_limit: 1536m, ports: ['127.0.0.1:55432:5432'] }
  storage: { cpuset: '0,1', mem_limit: 512m }
  inlet:
    cpuset: '0,1'
    mem_limit: 1536m
    ports: ['127.0.0.1:9464:9464']
    volumes: ['./scripts/config-load-probe.mjs:/probe/config-load-probe.mjs:ro']
    healthcheck: { disable: true } # It would load the probe too.
    environment:
      NODE_OPTIONS: --import /probe/config-load-probe.mjs
      LOAD_PROBE_LISTEN: 0.0.0.0:9464
      INLET_LIMIT_CRASH_PER_KEY_5M: 100000
      INLET_LIMIT_CRASH_PER_KEY_HOUR: 1000000
      INLET_LIMIT_CRASH_PER_FINGERPRINT_BURST: 10000
      INLET_TRUSTED_PROXIES: 'true' # For `pages`, whose visitors each have an address.
      LOAD_PROBE_MATCH: '^POST .*/messages$$' # The time of the receipts on the server.
```

Then set `LOAD_ADMIN_EMAIL`, `LOAD_ADMIN_PASSWORD` and `LOAD_DATABASE_URL=postgresql://inlet:inlet@127.0.0.1:55432/inlet`, and run the steps in order:

```bash
node scripts/email-load.mjs setup      # two minutes, 3.7 GB
node scripts/email-load.mjs reads      # segments, searches and reports, nothing else running
node scripts/email-load.mjs campaign   # the campaign, with receipts, pages, a pause and 100 crash reports a second (LOAD_CRASHES=0 for none)
node scripts/email-load.mjs room       # the page of a campaign: leaving, paused, over
node scripts/email-load.mjs pages      # the pages of a newsletter and its form, 50 visitors at once
```

A second campaign within the hour gives worse figures than the first: put the database back to its seeded state between two. On Docker Desktop, run the script in a container on the network of the stack (`LOAD_API=http://inlet:3000`).
Run `scripts/config-load.mjs run` beside the last one for the config fetches (set `LOAD_PROBE=` for the email script then, since both would reset the probe). `LOAD_CAMPAIGN=1` gives the
figures of the same minute without a campaign, to compare with. The script's header lists the settings.

### Customer Support

`scripts/support-load.mjs` measures the budgets of the Customer Support PRD (9.4) on its reference workload: 200,000 conversations, 1,500,000 entries, 20 members in the inbox and 2,000 applications that ask 400 times a second.
The last runs and what they found are in [DECISIONS.md](docs/DECISIONS.md) §38.22. It writes its data straight into PostgreSQL, so give it a deployment you can throw away. `load.yml`, used as for Email above:

```yaml
services:
  postgres:
    cpuset: '0,1'
    mem_limit: 1536m
    ports: ['127.0.0.1:55432:5432']
    command: postgres -c shared_preload_libraries=pg_stat_statements # Counts the queries.
  storage: { cpuset: '0,1', mem_limit: 512m }
  inlet:
    cpuset: '0,1'
    mem_limit: 2048m
    ports: ['127.0.0.1:9464:9464']
    volumes: ['./scripts/config-load-probe.mjs:/probe/config-load-probe.mjs:ro']
    healthcheck: { disable: true } # It would load the probe too.
    environment:
      NODE_OPTIONS: --import /probe/config-load-probe.mjs
      LOAD_PROBE_LISTEN: 0.0.0.0:9464
      LOAD_PROBE_MATCH: '^GET .*/client/conversations'
      INLET_TRUSTED_PROXIES: 'true' # Each application has an address of its own.
```

Set `LOAD_ADMIN_EMAIL`, `LOAD_ADMIN_PASSWORD` and `LOAD_DATABASE_URL`, then:

```bash
node scripts/support-load.mjs setup   # four minutes, 2 GB
node scripts/support-load.mjs context # the crashes, submissions, contacts and usage of the same people, for the panel. LOAD_CLICKHOUSE for the usage
node scripts/support-load.mjs run     # three minutes: the polls alone with their queries counted, then everything at once
```

`run` switches on a reply target and the ratings, and has five members ask reports all along. Restart Inlet after `setup`: its worker makes the figures of what was
written as it starts. `LOAD_WEBHOOK=9470` adds an endpoint that the script receives. Give the service `inlet` also
`INLET_ENCRYPTION_KEY`, `INLET_WEBHOOK_ORIGINS: http://127.0.0.1:9470`, `LOAD_WEBHOOK_AT: host.docker.internal:9470`, and
`./scripts/support-load-ses.mjs` mounted and imported as for mail below.

For the usage part of the panel, start the profile `analytics` too, on two other processors (`cpuset: '2,3'`) with its port 8123 published, and give Inlet `INLET_ANALYTICS_NEW_EVENT_NAMES_PER_HOUR=100` and higher ingest limits (`INLET_LIMIT_ANALYTICS_PER_KEY_5M`, `INLET_LIMIT_ANALYTICS_PER_KEY_HOUR`) for `context`.
Before `run`, wait until `system.merges` of ClickHouse is empty. `LOAD_SECONDS=660` gives the runs of DECISIONS §38.32.

For mail, `LOAD_SES=9480` lets the script stand for Amazon SES on that port: 1,000 messages an hour arrive while everything else runs, half of them in answer to replies that left by email, and one of 40 MB at half the time. Add to the service `inlet`:

```yaml
    volumes: ['./scripts/config-load-probe.mjs:/probe/config-load-probe.mjs:ro', './scripts/support-load-ses.mjs:/probe/support-load-ses.mjs:ro']
    environment:
      NODE_OPTIONS: --import /probe/config-load-probe.mjs --import /probe/support-load-ses.mjs
      LOAD_SES_AT: http://host.docker.internal:9480
      INLET_ENCRYPTION_KEY: # openssl rand -base64 32
```

An inbox takes 1,000 messages an hour (`INLET_LIMIT_SUPPORT_MAIL_PER_HOUR`), and the ones after go to Filtered: leave an hour between runs that pass it together, or raise it. The memory of the message of 40 MB is `/sys/fs/cgroup/memory.peak` in the container.

`crash` kills Inlet with `SIGKILL` while 20 clients write and 5 members reply, take back and send again, then checks that each message is stored once and each reply released once. It names the container it kills, and needs the limits of one person raised
(`INLET_LIMIT_SUPPORT_OPENS_PER_HOUR=1000`, `INLET_LIMIT_SUPPORT_MESSAGES_PER_5M=10000`, `INLET_LIMIT_SUPPORT_READS_PER_MINUTE=6000`, `INLET_LIMIT_SUPPORT_ANONYMOUS_OPENS_PER_HOUR=100000`, `INLET_LIMIT_SUPPORT_ANONYMOUS_OPENS_PER_ADDRESS_PER_HOUR=10000`):

```bash
LOAD_CONTAINER=<container of Inlet> node scripts/support-load.mjs crash 5   # 100 for the whole verification
```

`INLET_LOAD=1 npx vitest run test/load`, in `apps/api`, measures the parts one by one against the local services: the queue against a provider that takes its time, the reports, retention and webhooks.

## Repository layout

| Path | What lives there |
| --- | --- |
| `packages/shared` | Form definitions, answer validation, the crash envelope and its fingerprint, the analytics event envelope and query definitions, the config template and its evaluator, limits, error codes. Shared by the API, the web app and the SDK so the contract cannot drift. |
| `packages/sdk` | `inlet-sdk`, the client SDK. `feedback`, `crash`, `analytics` and `config`, each with Node, browser, Electron and React Native entries. |
| `apps/api` | Fastify server, Drizzle schema and migrations, the ClickHouse migrations (`apps/api/clickhouse`), services, routes, tests. |
| `apps/web` | React management interface, form builder, hosted form page, reference renderer. |
| `apps/mcp` | `inlet-mcp`, a thin layer over the HTTP API. Runs as a stdio process, and the API serves the same tools at `/v1/mcp`. |
| `e2e` | Playwright suites: the HTTP contract, the SDK in Node and in a real browser, and the interface in a browser. |
| `docs` | PRD, API guide, MCP guide, deployment guide, technical decisions, generated OpenAPI. |
| `scripts` | Local PostgreSQL, RustFS and ClickHouse, the end-to-end server, the analytics storage measurement (`analytics-seed.mjs`) and load test (`analytics-load.mjs`), the load tests of the config fetch (`config-load.mjs`), of Email (`email-load.mjs`) and of Customer Support (`support-load.mjs`). |
| `deploy` | Configuration files the bundled services mount, such as ClickHouse's settings and users. |

## Regenerating the API document

`docs/openapi.json` is generated from the Zod schemas, never edited by hand:

```bash
npm run openapi
```

Commit the result alongside a route or schema change. It reads nothing of your `.env`, so it is the same
on every machine.

## Publishing `inlet-sdk`

The SDK is the one package in this repository that ships to a registry. It is versioned
independently of the server. It matches the server of the same commit: until the first
external installation there is no compatibility with older servers to keep. The analytics
and config modules read `capabilities` from `/v1/health` to learn whether a deployment serves
them, which depends on its configuration, not on its version.

```
npm version <patch|minor|major> -w inlet-sdk   # tag the SDK, not the repo
npm publish -w inlet-sdk                        # prepack rebuilds dist first
```

`prepack` runs `build:shared` and then the SDK build, so a stale or missing `dist` cannot be
published. `publishConfig.access` is `public`, without which npm refuses a scoped package.

What makes this publishable from a monorepo at all is that the bundle inlines
`@inlet/shared`: there are no runtime dependencies and the generated declarations do not
reference the private workspace package, so the tarball stands alone. Keep it that way. If
the SDK ever needs a real dependency, add it to `dependencies` deliberately and say why in
`docs/DECISIONS.md` — Foundations FD-013 asks for zero.

`tsc` cannot inline the way the bundler does: a public type that names a `@inlet/shared`
declaration emits an import of a module the tarball does not contain. `build.mjs` therefore
copies the declarations it needs into `dist/shared/`, rewrites the specifiers, and **fails
the build** if any `@inlet/shared` import is left in a `.d.ts`. Name a new subpath in a
public type and that check will stop you; add it to the `shared` list in `standAlone()`, or
keep it out of the public types.

Before publishing anything, check the tarball rather than trusting the manifest:

```
npm pack -w inlet-sdk --dry-run
```

## Security

Do not open a public issue for a vulnerability. [SECURITY.md](SECURITY.md) explains
what to do instead.

## Licensing

Contributions are accepted under the [MIT License](LICENSE), the same terms as the rest
of the project. By opening a pull request you agree your contribution may be
distributed under it.
