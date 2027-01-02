# Deploying Inlet

Inlet is one container plus PostgreSQL and an S3-compatible object store. There is no
build step to run on the server, no queue broker, and no separate worker process.
Analytics, which is optional, adds one more service: ClickHouse, the event store
(see [Analytics](#analytics)). Remote config needs nothing beyond PostgreSQL; its fetch
route is answered from the API's memory (see [The config fetch](#the-config-fetch)). Email needs an
account at Amazon SES or Resend, added in the interface, only to deliver. Support needs nothing beyond PostgreSQL and object storage.

- [What you need](#what-you-need)
- [The fastest path: Docker Compose](#the-fastest-path-docker-compose)
- [Configuration](#configuration)
- [Behind a reverse proxy](#behind-a-reverse-proxy)
- [Using managed PostgreSQL and S3](#using-managed-postgresql-and-s3)
- [The first account](#the-first-account)
- [Malware scanning](#malware-scanning)
- [Analytics](#analytics)
- [Slack notifications](#slack-notifications)
- [Upgrading](#upgrading)
- [Backups and what is where](#backups-and-what-is-where)
- [Health and observability](#health-and-observability)
- [Security checklist](#security-checklist)
- [Troubleshooting](#troubleshooting)

## What you need

| | |
| --- | --- |
| PostgreSQL | 14 or newer. Developed and tested against 18. |
| Object storage | Any S3-compatible store that supports object tagging and lifecycle rules filtered by tag: AWS S3, RustFS, and most others. The bundled deployment includes RustFS. |
| ClickHouse | Only for analytics, and for the hourly detail of email reports: 26.8 LTS or newer. The bundled deployment includes it behind the `analytics` profile. |
| A container runtime | Or Node.js 22+ if you would rather run it directly. |
| TLS | Terminate it in front of Inlet. Inlet speaks plain HTTP. |

Resource use is modest: the API is idle between requests, and its background workers wake on a
timer. 2 vCPU and 4 GB hold the whole stack without ClickHouse.

## The fastest path: Docker Compose

The bundled `docker-compose.yml` brings up PostgreSQL, RustFS and Inlet together. It is
meant as a working starting point, not a hardened production deployment — read
[Configuration](#configuration) before exposing it.

```bash
git clone https://github.com/guiguito/inlet.git
cd inlet
cp .env.example .env
```

Edit `.env` and set, at minimum:

```dotenv
INLET_PUBLIC_URL=https://feedback.example.com
INLET_SESSION_SECRET=<32+ random characters>
INLET_ADMIN_EMAIL=you@example.com
INLET_ADMIN_PASSWORD=<a real password>
```

Generate the session secret with something that is actually random:

```bash
openssl rand -base64 48
```

Then:

```bash
docker compose up -d --build
docker compose logs -f inlet
```

Wait for `Inlet is listening`, then open `INLET_PUBLIC_URL` and sign in.

Migrations run automatically at startup, so there is no separate migrate step. The log
line `database schema is up to date` means there was nothing to apply.

### Apple Silicon

ClamAV publishes `linux/amd64` images only, so the optional malware-scanning service
declares `platform: linux/amd64` and runs under emulation. Everything else is
multi-architecture.

### The bundled object store

The compose file's `storage` service is [RustFS](https://github.com/rustfs/rustfs), an
Apache-2.0, S3-compatible object store, pinned to `rustfs/rustfs:1.0.0` for amd64 and arm64.
Its data lives in the `storagedata` volume. It publishes no port and its web console is
turned off, so only Inlet, on the compose network, can reach it; the credentials are
`INLET_S3_ACCESS_KEY_ID` and `INLET_S3_SECRET_ACCESS_KEY`, which you should set in `.env`
to something other than the defaults.

The version is pinned on purpose. RustFS is young and publishes security fixes often, so
read its [release notes](https://github.com/rustfs/rustfs/releases) and move the pin in
`docker-compose.yml` when a release concerns you.

## Configuration

Every setting is an environment variable. Four are required and have no default; the bundled
`docker-compose.yml` sets all of them but the session secret.

### Required

| Variable | Notes |
| --- | --- |
| `INLET_DATABASE_URL` | `postgresql://user:password@host:5432/inlet` |
| `INLET_SESSION_SECRET` | At least 32 characters. Changing it signs everyone out. |
| `INLET_S3_ACCESS_KEY_ID` | |
| `INLET_S3_SECRET_ACCESS_KEY` | |

### Core

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_PUBLIC_URL` | `http://localhost:3000` | The address people reach Inlet on. Used in shared form links, Slack messages and screenshot URLs. **Set this**, or those links point at localhost. |
| `INLET_HOST` | `0.0.0.0` | |
| `INLET_PORT` | `3000` | |
| `INLET_LOG_LEVEL` | `info` | `fatal` to `trace`. |
| `INLET_MIGRATE_ON_START` | `true` | Set `false` to apply migrations yourself with `npm run db:migrate`. |
| `INLET_WEB_DIST` | *(set in the image)* | Path to the built web interface. Leave alone unless running the API without the UI. |

### Sessions and the first account

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_ADMIN_EMAIL` | — | At each start, creates this account if none has the address. See [The first account](#the-first-account). |
| `INLET_ADMIN_PASSWORD` | — | Required alongside the email. |
| `INLET_ADMIN_NAME` | `Admin` | |
| `INLET_SESSION_TTL_DAYS` | `30` | Sliding expiry. |
| `INLET_TRUSTED_PROXIES` | `false` | See [Behind a reverse proxy](#behind-a-reverse-proxy). |

### Object storage

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_S3_ENDPOINT` | — | Omit for AWS S3. Set it for RustFS, R2, B2 and the rest. |
| `INLET_S3_REGION` | `us-east-1` | |
| `INLET_S3_BUCKET` | `inlet` | |
| `INLET_S3_FORCE_PATH_STYLE` | `true` | `true` for RustFS and most self-hosted stores. `false` for AWS S3 virtual-hosted style. |
| `INLET_S3_CREATE_BUCKET` | `true` | Creates the bucket if absent. Set `false` if the credentials are not allowed to. |

### Amazon SES with the server's own AWS identity

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_EMAIL_AWS_AMBIENT` | `false` | `true` lets an Admin of any project choose, for an Amazon SES connection, the AWS identity of this server in place of an access key: the role of its instance or task, or the `AWS_*` variables of the container. |

Leave it off unless every project of the deployment may send mail as that identity, since it belongs to the deployment and not to a
project. Give the role no more than the policy the connection form shows. Turning it off again stops the connections that use
it. In every other case Inlet reads neither the `AWS_*` variables nor `~/.aws`, and they cannot redirect its calls: they go to
`email.`, `sqs.` and `sns.<region>.amazonaws.com`, and to hosts of `s3.<region>.amazonaws.com` for [received mail](EMAIL.md#receiving-domains), over HTTPS, which a firewall must let through.

### Link domains for Email

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_EMAIL_LINK_DOMAINS` | — | Comma-separated host names, such as `links.example.com,news.example.org`, that an Admin of an email database may choose for its links, pages and images in place of `INLET_PUBLIC_URL`. |

They are host names alone, without `https://`, a port or a path. The host of `INLET_PUBLIC_URL` is refused at startup, since nobody could sign in there. For each one, point its DNS at the proxy,
give the proxy a certificate for it, and bring `/e/`, `/m/` and `/n/` to Inlet with the `Host` header as it came:

```nginx
server {
    listen 443 ssl;
    server_name links.example.com;
    # ssl_certificate and ssl_certificate_key for links.example.com

    location ~ ^/(e|m|n)/ {
        access_log off;
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    location / { return 404; }
}
```

Inlet answers `/e/`, `/m/` and `/n/` on these hosts and nothing else, also when the proxy brings it more: no interface, no API, no hosted form. It knows them by the `Host`
header, and does not use a link domain whose proxy hides it. The check asks `https://<host>/e/host/…` from this server, which must be able to reach its own proxy.
It is made when an Admin chooses the host and then daily. When the host stops answering as this deployment, the links of new messages lead to `INLET_PUBLIC_URL` until it is back, so
**let readers open `/e/`, `/m/` and `/n/` there too**, even when the interface is kept to a private network. Otherwise links go on leading to the link domain, and work again once you have repaired it.
**Keep a host you no longer use answering**: links in messages already sent go on leading there. A host taken off the list is no longer used for new messages.

**If you listed a link domain before Release 11**, add `/n/` to its proxy: the pages of newsletters are there. The check asks for an address under `/e/`, so it does not notice that `/n/` is missing.

Inlet also looks up the DNS of sending and receiving domains, with the resolver of the container.

### Holding email after a restore

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_EMAIL_HOLD` | — | A label, at most 64 letters, digits and `. : _ -`. While it is set, no message and no webhook leaves an email database, and no reply by email and no webhook leaves a support database, until an Admin releases each for this label. A support database waits for the email database it is linked to as well. Set a new one before you start Inlet on a restored backup: see [Restoring a backup](#restoring-a-backup). |

### Encryption of stored credentials

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_ENCRYPTION_KEY` | — | Encrypts, in PostgreSQL, the credentials Inlet presents to outside services: the key of a mail provider, the secret of an outbound webhook. 32 random bytes in base64: `openssl rand -base64 32`. Unset, Inlet runs, and refuses to store such a credential with `encryption_key_missing`. |

An email database needs no key until you connect a mail provider to it. A key that is not 32
bytes, or is an example or a passphrase, stops the server at startup.

**Keep it apart from the database's backups**, or a stolen backup gives the credentials away,
and keep it: without it those credentials cannot be read, and an Admin enters them again.
Nothing else is lost, and unsubscribe links go on working, since they do not depend on it.

To **rotate** it, set the new key, a comma, and the old one, and restart:

```
INLET_ENCRYPTION_KEY=<new key>,<old key>
```

At start Inlet encrypts again, with the first, what the second protects, and logs `stored secrets
are now encrypted with the first key`. Then remove the old key and restart. If the log says that
some stored secrets cannot be read, it names them, and the key they were stored with is missing:
put it back.

### Outbound webhooks

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_WEBHOOK_ORIGINS` | — | Comma-separated list of the exact origins an email database or a support database may send webhooks to ([email](EMAIL.md#telling-your-own-programs-webhooks), [support](SUPPORT.md#webhooks)), such as `https://hooks.example.com,https://crm.example.com:8443`. Unset, webhooks go nowhere and none can be created. |

Webhooks carry the addresses of your contacts, those of support also what people and your team wrote, and make this server send requests, so you say where they may go, and an
Admin of a project cannot. The origin is compared when a webhook is saved and again before each request: take one off the list, restart, and nothing more goes
there. Redirects are not followed. An entry is a scheme, a host and a port: a wildcard, a missing `https://` or plain HTTP to another machine stops the server at startup.

**A name on the list may lead anywhere your DNS says, a private address included.** Inlet does not look at what it resolves to, as for
Slack: listing `https://crm.internal.example` is how you allow a program of your own network, and a host that is not listed never receives a request,
whatever it resolves to. So list only names whose DNS you trust, and never a service that forwards requests for anybody.
An Admin of an email or support database chooses the path, and reads the first 500 characters of each answer: list no program whose answers to a `POST` they may not read.

Webhooks also need `INLET_ENCRYPTION_KEY`, above. Each event costs one insert where it happens. Its row is kept for 30 days and takes about 0.8 KB with its indexes: an
endpoint of all events, at 2,000,000 messages a month with two events each, is 3.3 GB. An endpoint that needs only
bounces and unsubscribes is a few megabytes. A support event holds the text it is about, so its row is as large as that text.

### Limits and lifecycles

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_INTENT_TTL_MINUTES` | `30` | How long a client has to finish a submission it started. |
| `INLET_PENDING_UPLOAD_EXPIRY_DAYS` | `1` | How long an uploaded screenshot survives if its submission is never finalized. Enforced by an object-store lifecycle rule. |
| `INLET_DISABLE_RATE_LIMITS` | `false` | Testing only. Never in production. |

### Operator limits

The limits of the collection routes, the bounds of crash retention, the analytics
limits and storage settings, the Remote Config refresh interval and fetch limits, and the limits of Email and of support are platform defaults that people using Inlet cannot change.
You, the operator, can, through the variables below (Foundations FD-032). A value outside the hard limits stops the server at
startup with a message naming the variable, as does a set of retention bounds whose
minimum, default and maximum are out of order. Leave a variable unset to keep its default. With the
bundled `docker-compose.yml`, name the ones you set under `environment` of the `inlet` service too: `.env`
fills in the variables that file names, and passes no other to the container.

The feedback limits apply both to the API collection routes and to the hosted form
routes, since they are the same operations reached two ways. Every rate limit is counted
in memory on the API process (see Health and observability).

| Variable | Default | Hard limits | What it limits |
| --- | --- | --- | --- |
| `INLET_LIMIT_CRASH_PER_KEY_5M` | `300` | 10 to 100,000 | Crash reports per key per 5 minutes |
| `INLET_LIMIT_CRASH_PER_KEY_HOUR` | `2000` | 10 to 1,000,000 | Crash reports per key per hour |
| `INLET_LIMIT_CRASH_PER_FINGERPRINT_BURST` | `10` | 1 to 10,000 | Reports of one crash per key per hour before the slower rate applies |
| `INLET_LIMIT_CRASH_PER_FINGERPRINT_INTERVAL_S` | `60` | 1 to 3,600 | After that burst, seconds between reports of the same crash |
| `INLET_LIMIT_FEEDBACK_FORM_PER_5M` | `600` | 10 to 100,000 | Published-form reads per key or address per 5 minutes |
| `INLET_LIMIT_FEEDBACK_INTENTS_PER_HOUR` | `60` | 1 to 100,000 | Submission intents per key or address per hour |
| `INLET_LIMIT_FEEDBACK_UPLOADS_PER_HOUR` | `120` | 1 to 100,000 | Screenshot uploads per key or address per hour |
| `INLET_LIMIT_FEEDBACK_SUBMITS_PER_HOUR` | `60` | 1 to 100,000 | Finalizations per key or address per hour |
| `INLET_LIMIT_HOSTED_PER_FORM_PER_HOUR` | `600` | 10 to 1,000,000 | Intents and finalizations per hosted form per hour, all visitors together |
| `INLET_CRASH_RETENTION_REPORTS_MIN` | `1000` | 100 to 1,000,000 | Lowest report cap a team may set |
| `INLET_CRASH_RETENTION_REPORTS_MAX` | `100000` | 100 to 1,000,000 | Highest report cap a team may set |
| `INLET_CRASH_RETENTION_REPORTS_DEFAULT` | `10000` | 100 to 1,000,000 | Cap of a new crash database |
| `INLET_CRASH_RETENTION_DAYS_MIN` | `7` | 1 to 3,650 | Shortest age limit a team may set |
| `INLET_CRASH_RETENTION_DAYS_MAX` | `365` | 1 to 3,650 | Longest age limit a team may set (unlimited stays allowed) |
| `INLET_CRASH_RETENTION_DAYS_DEFAULT` | `90` | 1 to 3,650 | Age limit of a new crash database |
| `INLET_ANALYTICS_DATABASES_MAX` | `50` | 1 to 175 | Analytics databases on the whole deployment. Each adds about 57 weekly partitions to the event store at 13 months; 175 keeps it near 10,000 |
| `INLET_ANALYTICS_EVENT_NAMES_MAX` | `500` | 10 to 5,000 | Distinct event names per analytics database |
| `INLET_ANALYTICS_NEW_EVENT_NAMES_PER_HOUR` | `50` | 1 to 5,000 | New event names an analytics database accepts in an hour |
| `INLET_ANALYTICS_PARAM_KEYS_PER_EVENT` | `100` | 1 to 1,000 | Distinct param keys per event name |
| `INLET_ANALYTICS_CATEGORIES_PER_EVENT` | `10` | 1 to 100 | Distinct categories per event name |
| `INLET_ANALYTICS_MAX_AGE_DAYS_MIN` | `7` | 7 to 3,650 | Shortest maximum age a team may set |
| `INLET_ANALYTICS_MAX_AGE_DAYS_MAX` | `760` | 7 to 3,650 | Longest maximum age a team may set |
| `INLET_ANALYTICS_MAX_AGE_DAYS_DEFAULT` | `395` | 7 to 3,650 | Maximum age of a new analytics database (13 months) |
| `INLET_ANALYTICS_MAX_EVENTS_MIN` | `100000` | 10,000 to 1,000,000,000,000 | Lowest event cap a team may set |
| `INLET_ANALYTICS_MAX_EVENTS_MAX` | `10000000000` | 10,000 to 1,000,000,000,000 | Highest event cap a team may set |
| `INLET_ANALYTICS_MAX_EVENTS_DEFAULT` | `500000000` | 10,000 to 1,000,000,000,000 | Event cap of a new analytics database |
| `INLET_ANALYTICS_LATENESS_DAYS_MIN` | `1` | 1 to 365 | Shortest lateness window a team may set |
| `INLET_ANALYTICS_LATENESS_DAYS_MAX` | `90` | 1 to 365 | Longest lateness window a team may set, never beyond the database's maximum age |
| `INLET_ANALYTICS_LATENESS_DAYS_DEFAULT` | `30` | 1 to 365 | Lateness window of a new analytics database; at most `INLET_ANALYTICS_MAX_AGE_DAYS_DEFAULT` |
| `INLET_LIMIT_ANALYTICS_PER_KEY_5M` | `200000` | 1,000 to 100,000,000 | Analytics events per key per 5 minutes |
| `INLET_LIMIT_ANALYTICS_PER_KEY_HOUR` | `2000000` | 1,000 to 1,000,000,000 | Analytics events per key per hour |
| `INLET_LIMIT_ANALYTICS_PER_INSTALLATION_5M` | `1000` | 10 to 1,000,000 | Analytics events per installation per 5 minutes; only that installation's excess is refused |
| `INLET_LIMIT_ANALYTICS_PER_ADDRESS_PER_MINUTE` | `6000` | 60 to 1,000,000 | Analytics ingest requests per client address per minute, applied only behind a trusted proxy |
| `INLET_ANALYTICS_QUERY_SLOTS` | `3` | 2 to 64 | Analytics queries running at once; one is always kept for signed-in users |
| `INLET_ANALYTICS_QUERY_TIME_S` | `30` | 1 to 600 | Time limit of an analytics query |
| `INLET_ANALYTICS_FUNNEL_TREND_TIME_S` | `120` | 1 to 3,600 | Time limit of a funnel's trend view |
| `INLET_ANALYTICS_QUERY_MEMORY_BYTES` | `805306368` (768 MiB) | 64 MiB to 1 TiB | Memory limit of an analytics query. Sized for the Small host, whose ClickHouse is capped at about 3 GB: three slots use 2.25 GiB and leave the rest to inserts and merges. The Overview runs seven statements at once in its slot and gives each a seventh of this limit, past half of which it spills to the temporary disk (below). Raise it to about 8 GB on the reference host |
| `INLET_ANALYTICS_QUERY_THREADS` | `0` | 0 to 256 | Threads per analytics query; the Overview divides them among the seven statements it runs at once, at least one each, so below 7 its slot uses 7. `0` means half of what the event store reports as its own `max_threads`, its cores by default |
| `INLET_ANALYTICS_ERASURE_BOUND_DAYS` | `30` | 1 to 30 | Days within which erased analytics events leave the event store's files ([Erasure on disk](#erasure-on-disk)). The worker forces the rewrite of the partitions still carrying them once half of it has passed. You may only shorten it |
| `INLET_ANALYTICS_EXPERIMENTS_MAX` | `500` | 1 to 10,000 | Experiments in one analytics database |
| `INLET_ANALYTICS_EXPERIMENTS_RUNNING_MAX` | `20` | 1 to 200 | Experiments running at once in one analytics database. Each costs the hourly pass its queries |
| `INLET_CONFIG_REFRESH_MINUTES_MIN` | `5` | 1 to 10,080 | Shortest refresh interval a team may set on a config database, in minutes |
| `INLET_CONFIG_REFRESH_MINUTES_MAX` | `1440` | 1 to 10,080 | Longest refresh interval a team may set, in minutes (10,080 is a week) |
| `INLET_CONFIG_REFRESH_MINUTES_DEFAULT` | `60` | 1 to 10,080 | Refresh interval of a new config database |
| `INLET_LIMIT_CONFIG_PER_KEY_5M` | `900000` | 1,000 to 100,000,000 | Config fetches per key per 5 minutes, all of an application's installations together |
| `INLET_LIMIT_CONFIG_PER_KEY_HOUR` | `9000000` | 1,000 to 1,000,000,000 | Config fetches per key per hour |
| `INLET_LIMIT_CONFIG_PER_INSTALLATION_5M` | `30` | 5 to 100,000 | Config fetches per installation per 5 minutes |
| `INLET_LIMIT_CONFIG_PER_ADDRESS_PER_MINUTE` | `6000` | 60 to 1,000,000 | Config fetch requests per client address per minute, applied only behind a trusted proxy |
| `INLET_EMAIL_CONTACTS_MAX` | `1000000` | 100 to 10,000,000 | Contacts in one email database |
| `INLET_EMAIL_LISTS_MAX` | `100` | 1 to 1,000 | Lists in one email database |
| `INLET_EMAIL_SEGMENTS_MAX` | `200` | 1 to 2,000 | Segments in one email database |
| `INLET_EMAIL_NEWSLETTERS_MAX` | `50` | 1 to 1,000 | Newsletters in one email database (from Release 11) |
| `INLET_EMAIL_ACTIVE_FLOWS_MAX` | `100` | 1 to 1,000 | Active flows in one email database (from Release 12) |
| `INLET_EMAIL_DOMAINS_MAX` | `100` | 1 to 1,000 | Sending domains in one email database |
| `INLET_LIMIT_EMAIL_SEND_PER_KEY_MINUTE` | `600` | 10 to 100,000 | Transactional messages per key per minute, over all its email databases |
| `INLET_LIMIT_EMAIL_SEND_PER_KEY_HOUR` | `20000` | 10 to 1,000,000 | Transactional messages per key per hour, over all its email databases |
| `INLET_EMAIL_KEY_ADDRESSES_PER_DAY_DEFAULT` | `10000` | 1 to 10,000,000 | Different addresses a key reaches in a day, per email database, until an Admin changes it |
| `INLET_EMAIL_KEY_ADDRESSES_PER_DAY_MAX` | `1000000` | 1 to 10,000,000 | The most an Admin may set there |
| `INLET_EMAIL_KEY_CRITICAL_ADDRESSES_PER_DAY_DEFAULT` | `2000` | 1 to 10,000,000 | Further addresses a day for messages marked critical, until an Admin changes it |
| `INLET_EMAIL_KEY_CRITICAL_ADDRESSES_PER_DAY_MAX` | `1000000` | 1 to 10,000,000 | The most an Admin may set there |
| `INLET_EMAIL_AUTOMATIC_PER_HOUR_DEFAULT` | `100` | 1 to 1,000,000 | People an hour who receive an automatic message because of a key’s calls, while key sending is off, until an Admin changes it |
| `INLET_EMAIL_AUTOMATIC_PER_HOUR_MAX` | `100000` | 1 to 1,000,000 | The most an Admin may set there |
| `INLET_EMAIL_AUTOMATIC_PER_DAY_DEFAULT` | `500` | 1 to 10,000,000 | The same in a day |
| `INLET_EMAIL_AUTOMATIC_PER_DAY_MAX` | `1000000` | 1 to 10,000,000 | The most an Admin may set there |
| `INLET_EMAIL_MESSAGE_MONTHS_MIN` | `1` | 1 to 120 | Shortest retention of messages a team may set, in months |
| `INLET_EMAIL_MESSAGE_MONTHS_MAX` | `60` | 1 to 120 | Longest retention of messages |
| `INLET_EMAIL_MESSAGE_MONTHS_DEFAULT` | `13` | 1 to 120 | Retention of messages in a new email database |
| `INLET_EMAIL_CONTENT_DAYS_MIN` | `0` | 0 to 3,650 | Shortest retention of the content and values of messages, in days; 0 deletes them once the outcome is known |
| `INLET_EMAIL_CONTENT_DAYS_MAX` | `365` | 0 to 3,650 | Longest retention of content |
| `INLET_EMAIL_CONTENT_DAYS_DEFAULT` | `30` | 0 to 3,650 | Retention of content in a new email database; never longer than its messages’ |
| `INLET_EMAIL_EVENT_DAYS_MIN` | `30` | 7 to 3,650 | Shortest retention of message events in PostgreSQL, in days |
| `INLET_EMAIL_EVENT_DAYS_MAX` | `395` | 7 to 3,650 | Longest retention of message events in PostgreSQL |
| `INLET_EMAIL_EVENT_DAYS_DEFAULT` | `90` | 7 to 3,650 | Retention of message events in a new email database |
| `INLET_EMAIL_EVENT_STORE_DAYS` | `395` | 30 to 3,650 | Days the event store keeps its copy of message events, for every email database; without ClickHouse there is no copy |
| `INLET_LIMIT_EMAIL_SUBSCRIBE_PER_ADDRESS_PER_MINUTE` | `10` | 1 to 100,000 | Subscribe forms sent per client address per minute, applied only behind a trusted proxy |
| `INLET_LIMIT_EMAIL_PREFERENCES_PER_ADDRESS_PER_MINUTE` | `60` | 1 to 100,000 | Preference and unsubscribe pages per client address per minute; as many pages, feeds, images and icons of newsletters; and as many presses on them. Applied only behind a trusted proxy. One-click unsubscribes are never limited |
| `INLET_LIMIT_EMAIL_FAILURES_PER_MINUTE` | `60` | 1 to 100,000 | Requests per minute whose token or provider signature is wrong; valid ones are never limited |
| `INLET_LIMIT_EMAIL_EVENTS_PER_MESSAGE_PER_MINUTE` | `60` | 1 to 100,000 | Clicks and opens of one message stored one by one in a minute; the rest are counted together, and none is refused |
| `INLET_LIMIT_EMAIL_EVENTS_PER_LINK_PER_MINUTE` | `6000` | 60 to 10,000,000 | The same for one link, every recipient together |
| `INLET_SUPPORT_CONVERSATIONS_MAX` | `1000000` | 1,000 to 10,000,000 | Conversations in one support database |
| `INLET_SUPPORT_ENTRIES_MAX` | `2000` | 100 to 20,000 | Entries in one conversation. Activities count, and are never refused |
| `INLET_SUPPORT_TAGS_MAX` | `200` | 10 to 2,000 | Tags in one support database |
| `INLET_SUPPORT_SAVED_REPLIES_MAX` | `500` | 10 to 5,000 | Saved replies in one support database |
| `INLET_SUPPORT_BLOCKS_MAX` | `1000` | 10 to 100,000 | Blocked people in one support database |
| `INLET_SUPPORT_ADDRESSES_MAX` | `10` | 1 to 100 | Support addresses in one support database |
| `INLET_LIMIT_SUPPORT_OPENS_PER_HOUR` | `5` | 1 to 1,000 | Support conversations one person opens in an hour |
| `INLET_LIMIT_SUPPORT_MESSAGES_PER_5M` | `30` | 1 to 10,000 | Support messages one person sends in five minutes |
| `INLET_LIMIT_SUPPORT_UPLOADS_PER_HOUR` | `20` | 1 to 10,000 | Images one person uploads to support in an hour |
| `INLET_LIMIT_SUPPORT_READS_PER_MINUTE` | `60` | 12 to 6,000 | Times one person’s application asks for their conversations in a minute; image downloads have the same limit, counted apart |
| `INLET_LIMIT_SUPPORT_PER_ADDRESS_PER_MINUTE` | `600` | 60 to 1,000,000 | Requests to the support client routes per client address per minute, applied only behind a trusted proxy. A request with a valid user token is never refused by it |
| `INLET_LIMIT_SUPPORT_ANONYMOUS_OPENS_PER_HOUR` | `100` | 1 to 100,000 | Conversations opened without a user token in an hour that reach the inbox of one support database. Further ones are held in Filtered, and none is refused |
| `INLET_LIMIT_SUPPORT_ANONYMOUS_OPENS_PER_ADDRESS_PER_HOUR` | `10` | 1 to 10,000 | The same for one client address, applied only behind a trusted proxy |
| `INLET_LIMIT_SUPPORT_ANONYMOUS_IMAGES_PER_HOUR` | `300` | 1 to 100,000 | Images sent without a user token in an hour to one support database. Further ones are refused, except from a person who has a conversation in the inbox |
| `INLET_LIMIT_SUPPORT_HELD` | `10000` | 100 to 1,000,000 | Held conversations in one support database; beyond it the oldest is deleted and counted |
| `INLET_LIMIT_SUPPORT_MAIL_PER_HOUR` | `1000` | 10 to 1,000,000 | Emails one support database takes in an hour. Beyond it, one that would open a conversation goes in Filtered, and one to a conversation that exists is kept without its files |
| `INLET_LIMIT_SUPPORT_MAIL_MB_PER_DAY` | `1000` | 50 to 1,000,000 | The same, by their size in a day, in megabytes |
| `INLET_LIMIT_SUPPORT_MAIL_OPENS_PER_ADDRESS_PER_HOUR` | `20` | 1 to 10,000 | Conversations one address opens by email in an hour; further ones go in Filtered |
| `INLET_SUPPORT_RETENTION_MONTHS_MIN` | `1` | 1 to 120 | Shortest retention of conversations a team may set, in months |
| `INLET_SUPPORT_RETENTION_MONTHS_MAX` | `120` | 1 to 600 | Longest retention of conversations a team may set in months; a team may also keep them without limit |

Narrowing the retention bounds rewrites nobody's setting. A crash database whose stored
cap or age now falls outside them is enforced at the nearest bound, and its retention
read reports that effective value, until someone sets it again. The analytics storage
settings follow the same rule: narrowing their bounds rewrites no database, and a read
reports the value enforced. The analytics limits (event names, param keys, categories) are
the deployment's, not a database's: every analytics database reports and applies your
current values. The three storage triples must each keep MIN ≤ DEFAULT ≤ MAX, and the default
lateness must not exceed the default maximum age, or the server refuses to start. The config
refresh interval follows the same rules: its triple keeps MIN ≤ DEFAULT ≤ MAX, and narrowing
the bounds rewrites no database; each reports, and is fetched at, its interval at the
nearest bound. The fetch limits are enforced by the fetch route; see [The config
fetch](#the-config-fetch). Email's three retention triples follow the same rules, and each
`INLET_EMAIL_*_DEFAULT` must not exceed its `_MAX`. A database whose Admin set no limit of
its own follows your default as you change it. The two bounds of support
retention keep MIN ≤ MAX, and narrowing them rewrites no database either.

### The config fetch

Every installation of an application fetches its configuration at each launch and every
refresh interval, so the fetch route is built to answer from memory (Remote Config PRD 9.4):

- **Limits, in fetches.** Per key over five minutes and the hour
  (`INLET_LIMIT_CONFIG_PER_KEY_5M`, `…_HOUR`), set well above a fleet's peak because every
  installation shares the publishable key; per installation ID over five minutes
  (`INLET_LIMIT_CONFIG_PER_INSTALLATION_5M`), a noise control against one looping device.
  The route is exempt from the platform's ceiling of 1,000 requests a minute per key.
- **The per-address ceiling** (`INLET_LIMIT_CONFIG_PER_ADDRESS_PER_MINUTE`, 6,000 a minute)
  applies only behind a trusted proxy (`INLET_TRUSTED_PROXIES`), and is counted apart from
  analytics ingest's. Without one it is off and startup says so once.
- **Country.** A rule on `country` uses the header your proxy names in
  `INLET_COUNTRY_HEADER` (Cloudflare's `CF-IPCountry`, for one), believed only behind a
  trusted proxy, else the bundled IP-to-country database. Each config database can turn
  derivation off; the address is used for the lookup and never stored or logged.
- **What one instance holds in memory**: credentials and config databases for ten seconds
  (so a key revoked or a database deleted on another instance takes effect within ten
  seconds; on the instance that made the change, at once), each active version compiled, up
  to 64 MiB of answers ready to send (compressed once per encoding), the rate-limit counters
  and the reach counts, written to PostgreSQL every ten seconds. A restart empties it all and
  loses at most the last ten seconds of reach counts; nothing else is lost.
- **The growth path, documented, not built.** Inlet runs one API instance. The fetch path
  holds nothing but caches, so a second instance needs only to learn of a publish and of an
  erasure (through PostgreSQL `LISTEN`/`NOTIFY`; reading one version number a second would miss
  an erasure, which rewrites a version without changing its number) and a shared rate-limit
  store. Until then, run one instance.

### Analytics event store

Only for analytics; see [Analytics](#analytics) for what each one does.

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_CLICKHOUSE_URL` | *(unset; the compose file sets the bundled service)* | The writing user's address: `http://user:password@host:8123`, percent-encoding the password. Unset or empty means no event store, and analytics is off. |
| `INLET_CLICKHOUSE_READ_URL` | *(unset; the compose file sets the bundled reader)* | The read-only user's address. Unset, reads use the writing user with `readonly=2` enforced on every read, and startup says so. |
| `INLET_CLICKHOUSE_DATABASE` | `inlet` | Created at start when missing. The URLs must not name a database. |
| `INLET_CLICKHOUSE_PASSWORD` | `inletanalytics` | Bundled service only: the writing user's password, used by both the service and the default `INLET_CLICKHOUSE_URL`. |
| `INLET_CLICKHOUSE_READER_PASSWORD` | `inletanalyticsreader` | Bundled service only: the read-only user's password. |
| `INLET_CLICKHOUSE_MAX_SERVER_MEMORY` | `3221225472` (3 GB) | Bundled service only: ClickHouse's memory ceiling, in bytes. |
| `INLET_CLICKHOUSE_MARK_CACHE` | `268435456` (256 MB) | Bundled service only: its mark cache, in bytes. |
| `INLET_CLICKHOUSE_BACKGROUND_POOL` | `4` | Bundled service only: threads for merges and deletions. |
| `INLET_COUNTRY_HEADER` | *(unset)* | The header in which your reverse proxy reports the client's country, such as Cloudflare's `CF-IPCountry`. Believed only for a request that came through a proxy `INLET_TRUSTED_PROXIES` names. See [Country](#country). |
| `INLET_IP_COUNTRY_DB` | *(unset: the bundled file)* | Another IP-to-country database in the MaxMind DB format, such as a newer DB-IP Lite file. |

### Malware scanning

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_CLAMAV_HOST` | — | Host of a clamd daemon. Scanning is off when unset. |
| `INLET_CLAMAV_PORT` | `3310` | |
| `INLET_MALWARE_SCAN_REQUIRED` | `false` | When `true`, an upload is refused if the scanner is unreachable. |

### Slack

| Variable | Default | Notes |
| --- | --- | --- |
| `INLET_SLACK_WEBHOOK_ORIGINS` | `https://hooks.slack.com` | Comma-separated allowlist of origins a webhook URL may point at. Widening this weakens a server-side request forgery control — only do it to reach a deliberate Slack-compatible relay. |

## Behind a reverse proxy

Inlet serves plain HTTP on one port and needs no path rewriting. Point your proxy at
it and terminate TLS there.

Set `INLET_PUBLIC_URL` to the external address, or shared form links, Slack message
links and screenshot URLs will carry the internal one.

**`INLET_TRUSTED_PROXIES` decides whether `X-Forwarded-For` is believed.** It is
`false` by default, which is the safe choice: without it, anyone could spoof the IP
recorded against a response. Set it to your proxy's address, a CIDR range, a
comma-separated list, or the number of proxies in front of Inlet, `1` for a single one.
`true` believes the whole header, which anyone can write: use it only where your proxy
replaces `X-Forwarded-For` rather than adding to it.

```dotenv
INLET_TRUSTED_PROXIES=10.0.0.0/8
```

Get this wrong in the trusting direction and the recorded IPs are attacker-controlled.
Get it wrong in the other direction and every response records your proxy's address.

nginx, as an example:

```nginx
location / {
    proxy_pass         http://127.0.0.1:3000;
    proxy_set_header   Host $host;
    proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;
    client_max_body_size 52m;   # an import of email contacts holds up to 50 MB, a batch of them 24 MB, a screenshot 10 MB
}
```

That `client_max_body_size` matters. The default of 1 MB rejects most phone
screenshots before they reach Inlet, and the respondent sees a proxy error rather than
Inlet's own message. 52 MB is just above the most Inlet takes in one request, so whatever is
too large is refused by Inlet, which says why.

**Name the proxy, for analytics too.** Behind a trusted proxy, analytics ingest applies a
generous ceiling of 6,000 requests a minute per client address
(`INLET_LIMIT_ANALYTICS_PER_ADDRESS_PER_MINUTE`), held in memory and never stored. Without a
trusted proxy the ceiling is off, and startup says so once: behind a proxy nobody declared,
every request would seem to come from the proxy and one ceiling would refuse the whole fleet.
The per-key and per-installation limits, counted in events, apply either way. The trusted
proxy is also what makes Inlet believe a country header (below).

The config fetch has a ceiling of its own, `INLET_LIMIT_CONFIG_PER_ADDRESS_PER_MINUTE`, under
the same rule ([The config fetch](#the-config-fetch)). So have the client routes of support, with
`INLET_LIMIT_SUPPORT_PER_ADDRESS_PER_MINUTE`, and the conversations one address opens in an hour.

**Support needs two request headers to pass**, `Inlet-User-Token` and `Inlet-Participant`. Each lets whoever holds it read a
person's conversations, so **keep them out of the proxy's logs**, as Inlet keeps them out of its own. Do not cache anything
under `/v1/support-databases/`: one address answers each person differently, and Inlet says `no-store`.

**Email needs the proxy to pass `/m/`** besides the interface and `/v1`: the images of messages are served
there, to anyone who has their address. Put no sign-in in front of it, and leave its `Cache-Control` as it
is, so that a CDN or the proxy can keep the files. The location above passes everything already.

**And `/e/`**, where every message leads: unsubscribing, preferences, confirmations and tracked links. Put no sign-in, no
bot check and no cache in front of it, and let `POST` through: mail companies unsubscribe their users with a `POST` that
carries no cookie, many of them from one address. Its addresses hold tokens that act for a reader, so **leave the path out of the
proxy's access log**, as Inlet leaves it out of its own. With nginx:

```nginx
location /e/ {
    access_log off;
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Tracked links in messages already sent go through this path, so they stop while Inlet is down.

**And `/s/`**, the page on which the person says whether they were helped, from the foot of the email that solved their conversation ([ratings](SUPPORT.md#ratings)). Put no sign-in,
no bot check and no cache in front of it, and let `POST` through. Each address holds a token that answers for that person, so **leave the path out of the proxy's access log**, as Inlet leaves it out of its own:

```nginx
location /s/ {
    access_log off;
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

The link leads to the address in `INLET_PUBLIC_URL`, and not to a [link domain](#link-domains-for-email). Where that address is private and only a link domain is public, the link leads nowhere for the person: leave ratings off there.

**And `/n/`**, the pages of newsletters: anybody may open them, and any site may post its subscribe form there. Put no sign-in in front of them, let `POST` through, let a cache that keeps them ask again each time, as `Cache-Control: no-cache` says (views are counted here), and
add no `X-Frame-Options` or `Content-Security-Policy` of the proxy's own: Inlet sends those that let the embed stand in the sites you chose. The location of the interface above passes
them already; with a location for each path:

```nginx
location /n/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Name the proxy in `INLET_TRUSTED_PROXIES`: subscribe forms and the other pages are then limited for each visitor's address; otherwise forms and presses are limited only for each newsletter as a whole, and pages are not.

The image of Inlet holds the fonts that draw the sharing images of newsletters (`fontconfig`, `fonts-noto-core`, 45 MB). Without Docker, install them, or titles are drawn with whatever the server has. Titles in Chinese, Japanese and Korean are left off.

A mail provider that reports deliveries and bounces by webhook posts them to `/v1/email-provider-events/`. Put no sign-in,
IP filter or bot check in front of it, and do not rewrite the body: Inlet checks the provider's signature over the exact bytes.
The provider must be able to reach that address from the internet.

**Do not add CORS headers at the proxy.** Inlet sets them itself, on crash ingest, analytics
ingest and the config fetch (`POST` only), the four feedback collection routes, the client routes of support and `/v1/health`, so that the
browser SDK can report from an integrator's own site.
An `add_header 'Access-Control-Allow-Origin' '*'` on top of Inlet's produces two identical
headers, which browsers reject as invalid, and it would open every other route as well. A
proxy that answers `OPTIONS` itself, or strips response headers it does not recognise, breaks
browser crash reporting the same way. Check it with:

```
curl -i -X OPTIONS https://inlet.example.com/v1/crash-databases/cdb_example/reports \
  -H 'Origin: https://app.example.com' -H 'Access-Control-Request-Method: POST'
```

Expect `204` and exactly one `access-control-allow-origin: *`. The same request against
`/v1/auth/sign-in` should answer `404` with no such header.

## Using managed PostgreSQL and S3

Nothing in Inlet assumes the bundled services. Drop `postgres` and `storage` from the
compose file, or run the image alone, and point the variables at your providers.

**PostgreSQL behind a pooler**, PgBouncer or the pooled address of a provider such as Neon, works, in transaction mode too. Inlet runs its queries without
JIT, PostgreSQL's compilation of costly queries, which slows its workers down beside long queues and which PostgreSQL 19 turns off by itself. It says so on each connection, and the
migrations write it for Inlet's role in Inlet's database alone, since a pooler shares connections between clients. The connections a pooler already
had keep the old value until it closes them. When the migrations run as another role than Inlet does, say it once yourself,
as Inlet's role: `ALTER ROLE CURRENT_USER IN DATABASE inlet SET jit = off;`. A provider that refuses it keeps nothing from starting: the log says so at startup. To have JIT all the same, set it `on` there: the migrations leave a value they find.
It then applies to pooled connections alone.

**AWS S3:**

```dotenv
INLET_S3_ENDPOINT=              # omit entirely
INLET_S3_REGION=eu-west-1
INLET_S3_BUCKET=my-inlet-bucket
INLET_S3_FORCE_PATH_STYLE=false
```

**Cloudflare R2:**

```dotenv
INLET_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
INLET_S3_REGION=auto
INLET_S3_FORCE_PATH_STYLE=true
```

Inlet installs two lifecycle rules on the bucket. One expires uploads that were never
attached to a submission. It is filtered by object *tag*, not by key prefix. If your
provider does not support tag-filtered lifecycle rules, Inlet says so at startup
rather than pretending: unreferenced uploads would otherwise accumulate forever, and
you should then expire them yourself. The other drops, after a day, the parts of a large
upload that never ended, such as a file of contacts whose server was stopped: they hold
addresses, and no list of objects shows them. If your provider refuses that rule, set the same
one yourself.

## The first account

There is no public sign-up, by design. An account exists only two ways: the deployment
bootstrap, or an invitation from someone who already has one.

Set `INLET_ADMIN_EMAIL` and `INLET_ADMIN_PASSWORD` and start Inlet. At each start it creates
that account **if none has this address**, whether or not there are others. It is safe to leave
the variables in place across restarts: an account that exists keeps its password and its
projects. The log says `bootstrapped the first Admin account` when it acts.

**Changing `INLET_ADMIN_EMAIL` later renames nobody.** The next start creates a second account,
with the new address and the password that `INLET_ADMIN_PASSWORD` holds. It is in none of your
projects, and can make its own. The first account stays as it was, with its password and its
projects. To work under another address, invite it to your projects instead.

Choose a long password: this version of Inlet has no way to change one, so what `.env` holds stays
the password of that account. Keep the file as you keep a key.

### When nobody who should is an Admin any more

An Admin can remove or demote another, and the last one cannot be removed, but that one may be
somebody who should never have been invited, as after a secret key
[leaked](SUPPORT.md#who-should-hold-a-secret-key). Whoever runs the server can put the right
person back. With the ID of the project, which is in the address of its page, and the address the
person signs in with:

```bash
docker compose exec postgres psql -U inlet -d inlet -c "
  insert into project_memberships (project_id, user_id, role)
  select 'prj_…', id, 'admin' from users where lower(email) = lower('you@example.com')
  on conflict (project_id, user_id) do update set role = 'admin', updated_at = now()"
```

It answers `INSERT 0 1`. `INSERT 0 0` means that no account has this address. It holds from the
next request, without a restart. Then sign in, remove whoever should not be there, and do the steps for a leaked key.

## Malware scanning

Screenshots are re-encoded through Inlet's own image pipeline, which already prevents a
payload hidden in a source image from surviving. Scanning is defence in depth on top of
that.

To enable it with the bundled service:

```bash
docker compose --profile malware-scanning up -d
```

Then set `INLET_CLAMAV_HOST=clamav`. Give it a few minutes on first start — it
downloads virus definitions before it accepts connections.

The images added to an email database and the attachments of messages are scanned in the same way. An infected upload is refused with `malware_detected` and never stored. If the scanner
is unreachable, the default is to accept the upload and record `scanStatus: "error"` on
it; set `INLET_MALWARE_SCAN_REQUIRED=true` to refuse instead.

The files and the HTML of mail that a support address receives are scanned too, and no infected one is kept, nor the original that holds it. With
`INLET_MALWARE_SCAN_REQUIRED=true`, mail with files waits while the scanner is unreachable, and is tried again for 24 hours. Give clamd a `StreamMaxLength` of
50 MB or more (its default was 25 MB for long): a file that is longer than it takes is left out of the conversation as `not_scanned`, and an original as long
cannot be downloaded.

## Analytics

UX Analytics — the SDK's usage events, charts, funnels and cohorts — keeps its events in
ClickHouse, a database built for counting billions of rows. Everything else stays in
PostgreSQL. ClickHouse is optional: without it Inlet collects feedback and crash reports
exactly as before, and only analytics is off.

### Turning it on

With the bundled deployment, one command:

```bash
docker compose --profile analytics up -d --build
```

The `analytics` profile starts the `clickhouse` service next to the others. The `inlet`
service already points at it, so there is nothing to set: Inlet connects in the
background, creates its tables, logs `the analytics event store is ready`, and from then
on `/v1/health` lists `analytics` in its `capabilities`. If you add the profile to a
deployment that is already running, Inlet notices within a minute; no restart is needed.

Keep using `--profile analytics` on every later `docker compose up`, or put
`COMPOSE_PROFILES=analytics` in `.env` so that a plain `docker compose up -d` includes it.

### Country

Each analytics event gets the country its request came from, as an ISO code and nothing
finer, unless the event names one, the database has country derivation off, or the event
comes from a backend (`platform: "server"`). The address is used for the lookup only: it is
not stored with the event, not logged, and not kept anywhere.

- **From your proxy**, when it already knows the country: set `INLET_COUNTRY_HEADER` to its
  header (`CF-IPCountry` on Cloudflare) and name the proxy in `INLET_TRUSTED_PROXIES`. The
  header is believed only for requests that came through that proxy; `XX` and `T1` (unknown,
  Tor) record no country.
- **Otherwise from the bundled database**: DB-IP's *IP to Country Lite*, which the Docker
  image downloads at build (`scripts/ip-country-db.mjs`, pinned to one monthly file and its
  SHA-256) into `apps/api/ip-country/`. **IP to country data by
  [DB-IP](https://db-ip.com), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).**
  Its licence allows bundling it with attribution, which Inlet shows under an analytics
  database's Settings and beside the Overview's country shares; MaxMind's GeoLite licence does
  not. It is as current as the image you run; to use a newer file, point `INLET_IP_COUNTRY_DB` at
  it, or update the pin in `scripts/ip-country-db.mjs` (the file says how) and rebuild.

A server started without the file logs once that it could not read it and records no
country; everything else works. `npm run services:up` downloads the same pinned file for
development.

### Without it

Inlet starts, and runs every feature but analytics. `/v1/health` does not list
`analytics`, and creating an analytics database is refused with `analytics_not_enabled`
and a message naming the command above. Because the compose file points Inlet at the
bundled service by default, the log says once at startup that the event store is not
ready, and Inlet keeps looking for it quietly, once a minute. To silence that on a
deployment that will never use analytics, set `INLET_CLICKHOUSE_URL=` (empty) in `.env`;
the log then says analytics is off.

Inlet never waits for ClickHouse. If it goes down after it was ready, `/v1/health` still
answers 200 and still lists `analytics`, feedback and crash reports carry on, analytics
requests answer `503 analytics_unavailable` with `Retry-After`, and the SDK keeps its
events queued until they are accepted.

### The host it needs

ClickHouse wants memory. These are the hosts the analytics design is sized for, from the
UX Analytics PRD (section 9.5); a deployment without the profile needs nothing more than
before, 2 vCPU and 4 GB.

| Workload | Events a day | Host for the whole stack | Disk for the events |
| --- | --- | --- | --- |
| Small | 1 million | 4 vCPU and 8 GB | About 20 GB for 13 months |
| Reference | 10 million | 8 vCPU and 32 GB, SSD | About 25 GB at the default cap of 500 million events (43 to 50 days); about 205 GB for 13 months |
| Heavy, the whole deployment | 50 million | 16 to 32 vCPU and 64 to 128 GB | About 1 TB for 13 months |

The bundled service's defaults suit the Small host: a 3 GB memory ceiling, small caches, a
background pool of four threads, and ClickHouse's own log tables turned off. On a larger
host, raise them in `.env`:

| Host | `INLET_CLICKHOUSE_MAX_SERVER_MEMORY` | `INLET_CLICKHOUSE_MARK_CACHE` | `INLET_CLICKHOUSE_BACKGROUND_POOL` |
| --- | --- | --- | --- |
| Small, 8 GB | `3221225472` (3 GB, the default) | `268435456` (256 MB) | `4` |
| Reference, 32 GB | `25769803776` (24 GB) | `2147483648` (2 GB) | `8` |

The server settings themselves are in `deploy/clickhouse/config.xml`, mounted into the
container, if you need to change anything else.

**Temporary disk for long funnels and cohorts.** A funnel or a cohort over a long range holds an
array per installation while it aggregates, and past half of `INLET_ANALYTICS_QUERY_MEMORY_BYTES`
ClickHouse writes that aggregation to its temporary directory instead of refusing the query with
`query_limit_exceeded` (DECISIONS 33.12a). So does each of the Overview's statements past half of
its seventh of that limit, as its sessions do at scale while an erasure is pending (DECISIONS
33.12d). The answer is the same; it takes longer. The bundled service keeps that directory at
ClickHouse's default, `/var/lib/clickhouse/tmp/`, inside the `clickhousedata` volume, so it uses
the same disk as the events. Keep free space on that volume of
at least the query memory limit times the query slots — 2.25 GiB at the defaults (three slots of
768 MiB), about 24 GB on the reference host at 8 GB a query — beyond what the events take; the
files are deleted as soon as each query ends. On your own ClickHouse, the same applies to its
`tmp_path`.

### The two users

Inlet connects to ClickHouse as two users, defined in `deploy/clickhouse/users.xml`:

- **`inlet`** writes: it inserts events, deletes them, and creates the tables when Inlet
  starts. Its password is `INLET_CLICKHOUSE_PASSWORD`.
- **`inlet_reader`** answers the charts. It is held to `readonly=2`: it can read and set a
  query's own limits, and can write nothing. Its password is
  `INLET_CLICKHOUSE_READER_PASSWORD`.

Set both passwords in `.env` before the first start; the defaults are public. The service
publishes no port, so only containers on the compose network can reach it.

### Using your own ClickHouse

Leave the profile off, and point Inlet at your server, 26.8 LTS or newer, one node:

```dotenv
INLET_CLICKHOUSE_URL=https://inlet:<password>@clickhouse.example.com:8443
INLET_CLICKHOUSE_READ_URL=https://inlet_reader:<password>@clickhouse.example.com:8443
INLET_CLICKHOUSE_DATABASE=inlet
```

The writing user needs to create tables and views, read, insert, delete and alter in that
database, and to create the database itself unless you create it first. The reading user
needs `SELECT` on it and a profile with `readonly = 2` (not `1`, which would stop Inlet
setting each query's time and memory limits). Leave out the read URL and Inlet reads as the
writing user, with `readonly=2` on every read. Inlet sets `max_partitions_per_insert_block`
to 1000 on its own inserts, since one insert can span several weeks and databases.

**Connections.** Inlet keeps up to 100 HTTP connections open to ClickHouse for each of the two
users. Each ingest batch is one asynchronous insert that holds its connection until ClickHouse
has written it (`wait_for_async_insert = 1`, with `async_insert_busy_timeout_max_ms` set to 100
on those inserts), about a quarter of a second, so the pool carries about 400 batches a second,
ten times the 2,000 events a second of the reference workload in batches of 50. If your
ClickHouse, or a proxy in front of it, limits connections per user or per client address, allow
at least 100 for each user, 200 when both use one address.

Pointing Inlet at a different ClickHouse is not a move: analytics databases then read as
empty, unless you restore a backup of the first one into it.

### Backups

ClickHouse holds the analytics events and what derives from them; PostgreSQL holds the
analytics databases themselves, their event names, funnels, cohorts and the figures of experiments.
Back up both, **PostgreSQL first, then ClickHouse**: run `pg_dump` ([Taking a backup](#taking-a-backup)),
and once it has ended, the command below.

ClickHouse backs itself up with `BACKUP DATABASE`. Into the bundled RustFS, under a prefix
of the bucket Inlet already uses (its lifecycle rules only touch pending and unfinished uploads):

```bash
docker compose exec clickhouse clickhouse-client --query "
  BACKUP DATABASE inlet
  TO S3('http://storage:9000/inlet/clickhouse-backups/2026-09-26', '<INLET_S3_ACCESS_KEY_ID>', '<INLET_S3_SECRET_ACCESS_KEY>')"
```

Later backups can be incremental, storing only what changed since a base:

```bash
  ... TO S3('http://storage:9000/inlet/clickhouse-backups/2026-09-27', '<key>', '<secret>')
      SETTINGS base_backup = S3('http://storage:9000/inlet/clickhouse-backups/2026-09-26', '<key>', '<secret>')
```

Or to a file in ClickHouse's volume, then out of the container:

```bash
docker compose exec clickhouse clickhouse-client --query \
  "BACKUP DATABASE inlet TO File('/var/lib/clickhouse/backups/inlet-2026-09-26.zip')"
docker compose cp clickhouse:/var/lib/clickhouse/backups/inlet-2026-09-26.zip .
```

The two backups are not taken at the same instant. **Restore PostgreSQL first, then
ClickHouse**, with Inlet stopped:

```bash
docker compose stop inlet
# 1. restore PostgreSQL as in "Restoring a backup" below, INLET_EMAIL_HOLD included
docker compose exec clickhouse clickhouse-client --query "DROP DATABASE IF EXISTS inlet SYNC"
docker compose exec clickhouse clickhouse-client --query \
  "RESTORE DATABASE inlet FROM S3('http://storage:9000/inlet/clickhouse-backups/2026-09-26', '<key>', '<secret>')"
docker compose up -d --wait inlet
```

Events of a database the PostgreSQL backup does not know are unreadable in Inlet, and events
missing from the ClickHouse backup are simply gone from the charts. The daily orphan sweep
(below) then removes what ClickHouse holds for databases and event names PostgreSQL no longer
knows, and moves PostgreSQL's key sequences past them, so a database created afterwards never
inherits an old key's events.

**With experiments, never restore a ClickHouse backup older than the PostgreSQL one.** What Inlet
has counted of an experiment is in PostgreSQL, and which units are already counted is in ClickHouse.
An older ClickHouse has forgotten some of them, and the next hourly pass counts them a second time:
the results are then wrong, and nothing says so. The other way round is safe, and it is what backing
up PostgreSQL first gives: the pass counts again, once, what PostgreSQL has forgotten.

### Experiments

[Experiments](USING-INLET.md#experiments) need nothing to be turned on beyond analytics. An hourly
pass, inside the Inlet process, finds who is in each run, and adds each installation or person to
the figures once, when their window has closed. It runs one statement at a time, each of 25 seconds
at most, and takes a [query slot](API.md#query-slots-and-limits) only while more than one is free,
so that no person's chart waits for it; an API key, which has fewer slots, may wait for one
statement. A database with no run left to count costs the pass nothing.

What it was measured at, on one Mac, with 8 million events and 20 runs of 100,000
units each with seven metrics: a pass that counted everybody took under 4 minutes (the budget is
5), its longest statement 5 seconds; a plan under 6 seconds; a results page 23 ms at the 95th
percentile, from PostgreSQL. An ordinary pass counts only those whose window closed since the last one, and has
less to do. This was not measured at 10 million events a day.

In the event store, one table (`experiment_enrolments`) holds one small row per unit of a run, and
Inlet drops a run's rows 30 days after it finished. `INLET_ANALYTICS_EXPERIMENTS_MAX` and
`INLET_ANALYTICS_EXPERIMENTS_RUNNING_MAX` ([operator limits](#operator-limits)) bound how many a
database holds and runs.

### Email events in the event store

Email works without ClickHouse. When it runs, the events of every email database are also copied there, into the table `email_events`, for the
detail that reports then add. There is nothing to switch on: enabling the event store copies what PostgreSQL still holds, 90 days by default.

- **PostgreSQL stays the source.** Each event is marked once it is copied. During an outage the marks wait and sending, reports and unsubscribing go on; the log says so once,
  and again when the copy is back. Nothing is lost as long as the outage is shorter than the retention of events.
- **Kept for** `INLET_EMAIL_EVENT_STORE_DAYS`, 395 by default, for every email database. Reads stop there, and a month leaves the disk once all of it is older.
- **After losing or replacing ClickHouse, or restoring a backup**, have PostgreSQL's events copied again. An event copied twice counts once. Back up ClickHouse first and PostgreSQL after it: the other way round,
  the copy keeps events of minutes that PostgreSQL has forgotten, which the detail may count twice and no figure of a report does.

  ```bash
  docker compose exec postgres psql -U inlet inlet -c "update email_message_events set copied_to_event_store = false"
  ```
- **"The event store was created by an earlier version of Inlet and has no table for email events"**, once in the log: the start of Inlet should have added it. Everything but that detail works. Either ClickHouse refused the
  table, and a line at startup says why, or `INLET_MIGRATE_ON_START` is `false`: start Inlet once with it `true`, as a ClickHouse user who may create tables.
- **Erasures** reach the copy: the rows of an erased contact are deleted, and leave the files within `INLET_ANALYTICS_ERASURE_BOUND_DAYS`, as analytics events do. No address is ever there.

### Sizing storage, and how retention works on disk

Each analytics database keeps at most its **maximum age** (395 days by default) and its
**maximum events** (500 million by default) of events; its Admins may lower either, within the
bounds you set with the `INLET_ANALYTICS_MAX_AGE_DAYS_*`, `INLET_ANALYTICS_MAX_EVENTS_*` and
`INLET_ANALYTICS_LATENESS_DAYS_*` variables ([Operator limits](#operator-limits)). Size them to
the disk: an event takes about 50 bytes on disk with its rollups (DECISIONS 33.1), so the
default cap is about 25 GB per database, and 13 months at 10 million events a day needs a cap
of about 4.1 billion events and about 205 GB. On the Small host (1 million events a day, 8 GB,
a modest disk), the defaults keep 13 months, about 20 GB per busy database; if you host many
databases on it, lower `INLET_ANALYTICS_MAX_EVENTS_DEFAULT` and `INLET_ANALYTICS_MAX_EVENTS_MAX`
so that their sum fits the disk. On the reference host, raise `INLET_ANALYTICS_MAX_EVENTS_MAX`
only as far as your SSD holds. Each database's **Settings → Storage** shows what it uses and
recommends settings from its measured volume.

What the server's analytics worker does, all in the API process, none of it on a request:

- **Every hour, retention.** For each database it reads the row counts and sizes of the
  database's weekly partitions from `system.parts`, never the events, then drops whole
  partitions (`ALTER TABLE events DROP PARTITION ID …`): the weeks older than the maximum age,
  then, while the events kept exceed the cap, the oldest week, never the current or previous
  one. Dropping a partition returns its disk at once, with the rollups stored in it. Before it
  drops anything it records the first week kept in PostgreSQL (`kept_from`) and ingest refuses
  events before it, so a late event cannot recreate a dropped week; a week an insert racing
  the drop recreates is dropped at the next pass. Partitions are dropped with
  `max_partition_size_to_drop = 0`, so ClickHouse's 50 GB guard never stops a large week.
- **Once a day, pruning, the counters and the orphan sweep.** Installations that sent nothing
  within the maximum age lose their records, identity links and first occurrences, through
  lightweight `DELETE`s submitted without waiting (the event store hides the rows at once and
  removes them from its files as it merges). The worker tracks them in `system.mutations`
  and submits nothing more for a database while one runs. The hourly refusal counters are
  kept eight days. The orphan sweep treats database keys and event-name IDs ClickHouse holds
  and PostgreSQL does not know as deletions.
- **Every 30 seconds, database removal.** A deleted database (or every analytics database of a
  deleted project) is recorded for removal in the deleting request; the worker drops its
  partitions from every event-store table and deletes its remaining PostgreSQL rows in batches
  of 5,000, then the record. An unreachable event store only delays the drops.
- **Every minute, incidents** from the refusal counters (see Slack notifications below).
- **Every 30 seconds, erasures.** See [Erasure on disk](#erasure-on-disk) below.
- **Every 30 seconds, event-name deletions.** A deleted event name's rows are removed with a
  lightweight `DELETE`, submitted without waiting; like an erasure's, those rows then stay masked
  in the files until a merge rewrites them, so once half of `INLET_ANALYTICS_ERASURE_BOUND_DAYS`
  has passed since the deletion the worker rewrites the partitions still carrying them with
  `APPLY DELETED MASK` (AN-056, AN-184), and records in PostgreSQL
  (`analytics_event_name_deletions.files_cleared_at`) when no file holds them.

**A deletion that keeps failing.** A lightweight `DELETE` needs memory in proportion to the
part it rewrites; on a small memory ceiling it may fail again and again, and ClickHouse keeps
retrying it on its own. The worker never kills it: it waits, submits nothing more for that
database, and logs `an analytics pruning delete keeps failing in the event store` with
ClickHouse's reason. Raise `INLET_CLICKHOUSE_MAX_SERVER_MEMORY`, or cancel it, and the next
pass counts what is left and submits again:

```bash
docker compose exec clickhouse clickhouse-client --query \
  "SELECT table, mutation_id, latest_fail_reason FROM system.mutations WHERE NOT is_done"
docker compose exec clickhouse clickhouse-client --query \
  "KILL MUTATION WHERE database = 'inlet' AND mutation_id = '<id>'"
```

### Erasure on disk

A project's erasure of an installation or user ID ([USING-INLET.md](USING-INLET.md#honouring-an-erasure-request))
deletes crash reports and submissions in PostgreSQL in its request. In an analytics database it
records a pending erasure (`analytics_pending_erasures`: the ID, the installations erased with
it, the time), and every read skips those rows at once. The worker then, every 30 seconds:

1. deletes the events received before the erasure's time with one lightweight `DELETE` for every
   erasure pending in that database, submitted without waiting and counted again at the next
   pass until none is left (a lightweight delete costs per statement and per part touched, not
   per ID, DECISIONS 33.1);
2. deletes the installation records, identity links and first occurrences of those IDs, and the
   records, first occurrences and the internal rollups of the sessions and records (UX Analytics
   AN-035) of the installations erased and of those the erased user shared with someone else,
   then derives them again from the events that remain (those the same IDs sent after the
   erasure, and a shared installation's other events);
3. waits for the rows to leave the event store's files. A lightweight `DELETE` only masks rows;
   they stay on disk until a merge rewrites their part, and old weekly partitions rarely merge.
   So once half of `INLET_ANALYTICS_ERASURE_BOUND_DAYS` (15 of 30 days) has passed, the worker
   runs `ALTER TABLE … APPLY DELETED MASK IN PARTITION ID …` on each partition still carrying
   them, which rewrites those parts. The other half leaves room for an outage or a retry.
4. deletes the pending erasure, the only place the ID was held, once no file carries its rows.

Until step 2 finishes, reads of that database skip the erased rows with a condition the rollups
cannot answer, so its charts read the events themselves: correct, and slower, for a few minutes.
A restart loses nothing (the pending erasures are the whole state), and an unreachable event
store only delays the steps. An erasure made while the event store was down applies once it
answers, the worker finding then the installations a user ID was the only user of.

`APPLY DELETED MASK` rewrites whole parts, a few GB for a busy week, so erasures are batched per
partition. A `DELETE` or a rewrite that keeps failing is left to ClickHouse's own retries (see
above) and shows in `system.mutations`; a failing `DELETE` is also logged as `an analytics
erasure delete keeps failing in the event store`, without the ID. Backups taken before an erasure
still hold the erased rows: expire them within your own policy.

**No erased ID in the event store's logs.** ClickHouse keeps the text of every `DELETE` in
`system.mutations` and in a `mutation_N.txt` file beside the table's parts, long after it ran. So
the worker never writes an ID into a statement: it inserts each erasure's targets into the small
table `analytics_erasure_targets` and deletes `WHERE installation_id IN (SELECT … FROM
analytics_erasure_targets WHERE erasure = 42)`, so the mutation log holds only numbers and times.
The erasure's partition of that table is dropped with the pending erasure (its files leave the disk
within ClickHouse's `old_parts_lifetime`, 8 minutes by default). **If you run your own ClickHouse
with `system.query_log`, `system.query_thread_log`, `system.part_log` or other log tables on, or a
server log at trace level**, query texts and their parameters (the erasure previews, the inserts of
targets, profile reads) land there: keep their retention (`TTL` on the log tables, the log files'
rotation) within `INLET_ANALYTICS_ERASURE_BOUND_DAYS`. The bundled service turns every log table off
(`deploy/clickhouse/config.xml`), so nothing lands there.

## Slack notifications

Configured per database in the interface, under **Settings → Notifications**.
Nothing is needed at deploy time beyond outbound HTTPS to `hooks.slack.com`.

An analytics database announces data-health incidents only: one message when an incident
opens and one when it resolves, never an event. The heading is the database's configured
title or `Analytics data health`; the body is one sentence with the figures, such as
"Checkout app is at its storage cap: the week of September 1 is removed early, and
500,000,000 events are kept." or "Checkout app is rate limited: 12,480 events are refused in
the last hour.", when it opened, and **Open in Inlet**, linking to the database's Settings →
Storage (built from `INLET_PUBLIC_URL`). A resolution says how long it lasted and how many
events it affected. No message carries an installation ID, a user ID, a session ID, an event
name, a param, an attribution or an experiment variant. The deliveries use the same queue,
retries and outcome display as feedback and crash messages.

If your network requires an egress proxy or a relay, add its origin to
`INLET_SLACK_WEBHOOK_ORIGINS`. Read the warning on that variable first.

## Upgrading

```bash
git pull
docker compose up -d --build
```

Migrations apply at startup. **Back up the database first** — Inlet does not roll
migrations back for you.

**Upgrade once the backup has ended, not while it runs.** A migration needs the tables it changes for itself for a moment, and a backup or a long query holds them. Inlet then gives up after five seconds,
lets whoever waits for these tables pass, and tries again, for a little over a minute. The log says so:

```text
The migration of the database waits for something else that uses its tables, such as a backup or a long query. Nothing has changed yet; it tries again.
```

If they are held for longer, Inlet does not start, and has changed nothing:

```text
Error: The database was not migrated, and is as it was: something else holds its tables, such as a backup under way or a long query (canceling statement due to lock timeout, 55P03; tried 10 times). …
```

**Nothing answers while it waits**: the previous container has already stopped. If the log repeats the first line, end the query or the backup, or start the previous version again.

Docker starts it again, and it succeeds once the backup has ended. Or start the previous version again: it runs on the database as before. While Inlet tries, requests that need these tables may take up to a few seconds.

**From the version before Email, a deployment upgrades itself and keeps its data**: see [To the release with Email](#to-the-release-with-email).

From the release with Email on, PostgreSQL changes by added migrations, applied at start: a new version adds what it needs and
keeps your data, and the version before still starts on the result. **Before going back to a version without newsletters and campaigns, stop or finish every issue
and campaign**: it does not know that one is paused, and would send what waits. Nor does it know of custom events, nor of who a campaign was for: an email database or a contact deleted, or a
person erased, while it runs leaves the events behind, and the ID of the contact in the audience of a campaign. When you are on the new version again, remove them:

```sql
delete from email_custom_events e where not exists (select 1 from email_contacts c where c.id = e.contact_id);
update email_audience a set contact_id = 'gone_' || gen_random_uuid()
  where not starts_with(a.contact_id, 'gone_') and not exists (select 1 from email_contacts c where c.id = a.contact_id);
```

From the release with Experiments on, ClickHouse changes in the same way. A release older than the version before Email has no
upgrade path: there a deployment is reinstalled from scratch, which deletes its data. Read the release notes; when they say to reinstall, export what you
want to keep first (responses, crash reports, config templates), then:

```bash
git pull
docker compose --profile analytics down -v   # removes every volume: PostgreSQL, object store, ClickHouse
docker compose --profile analytics up -d --build
```

Drop `--profile analytics` from both commands on a deployment without analytics.

### To the release with Experiments

It upgrades itself when the new version starts, by one added PostgreSQL migration (`0006`) and one
added ClickHouse migration (`0002_experiments.sql`, one table, applied when Inlet reaches the event
store). Neither changes a row that is there, and there is nothing to set.

#### Going back from it

The previous version runs on the migrated databases and ignores what is new: it counts nobody, and
does not know that an experiment reads a split or an event.

This was tried with the version before on databases that held a draft, running and ended
experiments and an announcement not yet sent: it takes events, shows its charts, publishes, erases and
deletes, and back on the new version every figure was the same. An analytics database that is deleted
there takes its experiments with it, and the new version removes their enrolments at its next pass.

**Before you go back, end every running experiment, and wait until each run has finished.** An ended
run still follows its people for the length of its window and two days more. This lists the runs that
have not finished, and answers no row once you can go back (`finishedAt` in the API):

```bash
docker compose exec postgres psql -U inlet inlet -c \
  "select experiment_id, number, ended_at from analytics_experiment_runs where finished_at is null"
```

**If you cannot wait**, then as long as the previous version runs do not publish a change to the
splits of those runs, roll back or unpublish their config, or delete or block an event they read.
The previous version notes none of it in the run, so people who received something else, or whose
events are gone, would be counted as if nothing had happened. More than a day on the previous version
shows on those experiments as "The event store was away", and whoever was still followed is counted
later: two days after the new version is back.

**Announcements of experiments that wait to be sent to Slack are lost**: the previous version drops
what it does not know. The verdicts stay on their pages.

**Whoever is erased on the previous version has to be erased again on the new one.** It deletes their
events and leaves their enrolments, which name an installation or a user ID until 30 days after the
run has finished:

1. *On the previous version, before you erase a user ID*, open that user's profile in the analytics
   database and write down the installation IDs under it. Leave out a device that another user was
   seen on too: an erasure keeps it. The preview of the erasure gives only their number, and once the
   user is erased nothing leads to them any more.
2. *On the new version*, erase the user ID again: this reaches the experiments that count people.
3. Then erase each of those installation IDs: this reaches the experiments that count installations.
   For somebody you erased by installation ID in the first place, this step is the only one.

Select the analytics database although the preview counts nothing in it. What the same person has
sent since the first erasure goes too. Without the installation IDs, the enrolments of step 3 stay
until those 30 days have passed; no page and no export shows them. Then remove the IDs you wrote down.

### To the release with newsletters and campaigns

A deployment of the release with Email upgrades itself: [back it up, then run the commands](#upgrading). There is no migration to run by hand and no variable to set. The new version adds its tables and columns when it starts, keeps every row and changes none.
With a few thousand messages the migration takes under a second, and the service was away for one to five seconds, the exchange of the containers included. Messages due meanwhile leave when the new version has started, once each.

- **Check that your proxy lets `/n/` through**, `POST` included, on the address of Inlet and on each [link domain](#link-domains-for-email). Newsletters have their pages there, and nothing tells you when a proxy keeps them back: open `/n/` followed by the address of your first newsletter from outside.
- **Behind a proxy, name it in `INLET_TRUSTED_PROXIES`** if you have not: subscribe forms are then limited for each visitor.
- **Without Docker, install the fonts** that draw the sharing images ([which ones](#behind-a-reverse-proxy)).
- Nothing is sent by the upgrade. Marketing leaves through the test connection until an Admin assigns a real one to it, and API keys write to nobody by the hundred until an Admin allows it.
- **To go back, stop or finish every issue and campaign first**: [Upgrading](#upgrading) says why, and what to run when you are on the new version again.

If the version you start has support too, read the next section as well.

### To the release with Customer Support

A deployment of the release with Email upgrades itself when the new version starts, by added migrations: those of support, of [newsletters and campaigns](#to-the-release-with-newsletters-and-campaigns), and of support by email.
It applies those it does not have yet. The upgrade keeps every row and changes none. For support it adds its tables, a few columns to `projects`, `invitations`,
`notification_deliveries` and `analytics_pending_erasures`, and values to one type. The first two took 0.3 seconds with a million Slack announcements in the database. All of it happens in one transaction.

Do not start it while a backup of PostgreSQL runs: [Upgrading](#upgrading) says what you see then.

**The version you start has the figures, ratings and webhooks of support too**: read [their section](#to-the-release-with-figures-ratings-and-webhooks-of-support) as well, above all for `/s/` on your proxy.

Nothing is sent or received by email for support until an Admin [sets it up](SUPPORT.md#answering-by-email). To receive through Amazon SES, an access key made before needs [two more parts of the policy](EMAIL.md#receiving-domains).

#### Going back from it

The previous version runs on the upgraded database, and everything it knows works, on what was collected since too. It does not know support, or knows it without email. **Above all: somebody you remove from a project meanwhile keeps the role they were given in a support database itself**, and can read and answer again
as soon as the new version is back. In this order:

**1. Before, while the new version runs**

- Stop or finish every issue and campaign, if the version you go back to does not have them: [Upgrading](#upgrading) says why, and what to run afterwards.
- Note the erasures that wait for ClickHouse. The previous version finishes them without the conversations known by an installation alone, and then nothing says that they were asked for:

  ```sql
  select kind, erased_id from analytics_pending_erasures where not resolved and support_database_ids <> '{}';
  ```

- Delete the projects you no longer want, if they have a support database. The previous version would leave its images in the bucket and its Slack address in the database, for good.
- If support is linked to email, wait until no reply waits to leave: `repliesWaiting` of `GET /v1/support-databases/{id}/channel` is 0. What still waits fails under the previous version, without leaving, and a member has to send it again. An acknowledgement that waits is lost.

**2. Go back**: start the previous version, as [described for Email](#going-back).

**3. Meanwhile**

- Remove nobody, erase nobody, and delete no project that has a support database and no email database that support uses, or note whom and what for step 4. The previous version would leave the originals of received mail in the bucket.
- **Some pages answer an error** (`500`): the message log and the activity of an email database that support used. If the version you go back to has support without email, so do the inbox and its search, once a conversation came by email or from a submission, and the activity and the blocks of support. Nothing is lost by it: they work again with the new version.
- The applications you shipped find no support. One that is started then keeps what is written and asks again every ten minutes; in one that was already running, a message is shown as failed, and the person sends it again.
- What people write by email waits at the provider: 14 days in the queue of Amazon SES, 30 days at Resend. The new version takes it when it is back: from Amazon SES at once, from Resend within an hour.
- A submission stored meanwhile opens no conversation by a rule, then or later. Open one by hand from its page.
- Slack announcements about support that were waiting are dropped, and an invitation to a support database cannot be accepted.
- If a key leaks, do the [steps for a leaked key](SUPPORT.md#who-should-hold-a-secret-key) as far as they go. The previous version can neither end the user tokens nor show who is in a support database.

**4. When the new version is back**

1. **Take away the access of whoever was removed meanwhile**: in Settings, Access of each support database of the project, or `DELETE /v1/support-databases/{id}/members/{userId}`. This gives their conversations back to the team too.
2. If a key leaked meanwhile, do all the steps for a leaked key again, from the first.
3. Erase again whoever was erased meanwhile, and those you noted before. In a support database, nothing of them was erased, or not all: a version that has support without email leaves their address on the mail it received.
4. If you did delete a project with a support database, revoke its webhook in Slack: its address is still in the database.
5. If you did delete a project or an email database that received mail, delete what is left under `email/{id}/inbound/` in the bucket, with the ID of that email database. No page names it any more.
6. In the inbox, look for replies whose email failed, and press **Send again**. Their conversations are open.

Replies that were on their way leave now, late, and snoozes end. So does the wait for a crash that was resolved, ignored or deleted meanwhile. No other conversation, reply or setting of support is touched by a previous version that does not know support.

#### If you run the first part of support already

Only if you installed Inlet between December 25, 2026 and the version that shows crashes beside a conversation. The upgrade keeps everything. It holds the tables of support while it runs: about ten seconds with 200,000 conversations, on a busy laptop.

You can go back to that first part. It does not know that a conversation waits for a crash, and shows it in **Waiting** or **To answer**. **Once the new version is back, a conversation whose person wrote meanwhile is hidden in Snoozed, unanswered.** So run this in PostgreSQL as soon as it has started:

```sql
begin;
-- Waits that the person, or a member, ended meanwhile.
update support_conversations c set snoozed_group = null
where snoozed_group is not null and (state = 'solved' or exists (
  select 1 from support_entries e
  where e.conversation_id = c.id and (e.kind = 'message' or e.activity_kind in ('snoozed', 'snooze_ended'))
    and e.position > (select max(a.position) from support_entries a
                      where a.conversation_id = c.id and a.activity_kind = 'snoozed' and a.details ? 'groupId')));
-- The sessions of whoever wrote meanwhile, by which their crashes are found.
update support_participants set session_ids = array[session_id]
where session_id is not null and session_ids[1] is distinct from session_id;
-- The links of conversations merged meanwhile.
update support_crash_links l set conversation_id = c.merged_into from support_conversations c
where c.id = l.conversation_id and c.merged_into is not null
  and not exists (select 1 from support_crash_links o where o.conversation_id = c.merged_into and o.crash_group_id = l.crash_group_id);
commit;
```

### To the release with figures, ratings and webhooks of support

For a deployment that runs Customer Support already, or gets it by the same upgrade. It upgrades itself when the new version starts, by one added migration: it adds tables for the figures, the ratings and the webhooks of support, two settings of a support database, both off, a column or two, and two kinds of Slack announcement. It changes no row. Nothing is sent until an Admin adds a webhook or switches ratings on.

The figures of what was there before are made after the start, by the worker: a few seconds for 200,000 conversations, and nothing waits for it.

To let people rate from an email, pass `/s/` through your proxy ([Behind a reverse proxy](#behind-a-reverse-proxy)). Webhooks need `INLET_WEBHOOK_ORIGINS` and `INLET_ENCRYPTION_KEY`.

#### Going back from it

The previous version runs on the upgraded database, and everything it knows works. It ignores the new tables. While it runs:

- No webhook of support is sent. Those that waited leave when the new version is back. What happens meanwhile is never told.
- Nobody is told that a conversation is Late, and nobody is asked for a rating. A rating link already sent leads to the sign-in page of Inlet, and an application that rates is told that the address does not exist.
- Ratings that were given stay. Whatever the previous version deletes takes its ratings and keeps its figures. A conversation that it opens **and** deletes is in no report.
- Its erasures and deletions do not know the log of the webhooks: what that log holds of the person stays until the new version removes it, 30 days at most after it was queued. So **erase again, when the new version is back, whoever was erased meanwhile.**
- A Slack announcement of Late, or of a webhook that stopped, that was waiting when you went back may not be sent.

### To the release with Email

**A deployment of the version before (commit `369f878`) upgrades itself when the new version starts.** Its projects, keys, database IDs, members, responses, screenshots, crash reports, analytics, configuration
and Slack settings stay as they are, and the applications you have shipped go on without a change. There is nothing to run.

1. **Take a backup**: [Taking a backup](#taking-a-backup). The upgrade needs none, and going back does not either; it is for what nobody foresees. Without a shell on the machine, take a snapshot of it from your host.
2. **Deploy the new version**, as [above](#upgrading). Keep the `analytics` profile if you have it. No variable is required: see [the new ones](#new-variables), and [two things to check](#two-things-to-check).
3. **Read the log.** The third line comes at every start, the others once:

   ```text
   This database is of the version before Email: upgrading it in place. Its data stays, and nothing changes unless all of it succeeds.
   The database is upgraded to the version with Email.
   database schema is up to date
   The table of email events was added to the event store.
   ```

   and `/v1/health` lists `email` among its capabilities.

**How long.** The upgrade itself took 0.12 seconds, and 0.23 with a million Slack announcements in the database. Nothing answers while the containers are exchanged, as at every deployment: a second or so when only Inlet's is, longer when PostgreSQL or ClickHouse are
started again too, as some hosts do. Analytics refuses events for two seconds more.
The SDK sends both again.

**What it does.** In one transaction it adds the tables of Email and a few columns, values and indexes to the tables that were there, and changes no row. In ClickHouse it adds one table, `email_events`.

**When it does not succeed**, Inlet does not start, has changed nothing, and says why:

```text
Error: The upgrade of the database to the version with Email did not succeed, and changed nothing: canceling statement due to lock timeout (55P03). …
```

Docker starts it again until it succeeds. With `lock timeout` or `deadlock detected`, that is all it takes: something else was using a table, such as a backup under way. If the same line keeps coming, start the previous version again. It
runs on the database as before; then open an issue with that line. The container may be stopped or killed in the middle of the upgrade too: the next start, of either version, finds the database as it was.

#### Going back

**Start the previous version again**: in Coolify, redeploy the previous commit; with Docker Compose:

```bash
git checkout 369f878
docker compose --profile analytics up -d --build
```

Keep the image of the previous version until you are sure: building it again downloads the country database of its month, which its publisher takes offline after some months.

The previous version runs on the upgraded database, and nothing has to be restored: collection, sign-in, Slack, publishing and everything it did before work, on what was collected since too. What it does not know is Email:

- Unsubscribe links, preference pages and images of messages already sent answer `404`. **If you have sent marketing mail, do not stay there.**
- Messages that wait, scheduled ones included, stay in the database and leave when the new version is back, late.
- Slack announcements about Email that were waiting are dropped, and an invitation to an email database cannot be accepted.
- Do not delete a project that has an email database: its images would stay in the bucket, and its events in ClickHouse.

Deploy the new version again when you like: it finds the database upgraded and goes on.

**To have the database exactly as it was before**, stop Inlet and put the backup back with step 3 of [Restoring a backup](#restoring-a-backup), then start the previous version. Everything received since the backup is lost, except analytics events,
which ClickHouse keeps. A backup of the previous version also restores under the new one, which upgrades it when it starts.

The upgrade itself is not undone: no command removes the tables of Email. They do no harm to the previous version.

#### From an older or an unknown schema

Inlet knows one older schema, by what it recorded when it was installed. On any other it stops at startup with `type "…" already exists` and changes nothing, so the version you had still works. Such a deployment is **reinstalled**, which deletes its data:

1. **Export what you want to keep, while the old version runs.** `down -v` deletes everything, and a backup of the old database does not restore into the new one.

   | What | How |
   | --- | --- |
   | Responses | Each feedback database, **Export**, or `GET /v1/feedback-databases/{id}/submissions/export?format=json` |
   | Screenshots | **Not in that export, which holds their addresses alone.** Download the ones you need, or copy the bucket |
   | Forms, hosted form settings and logos | `GET /v1/feedback-databases/{id}/form/draft`, `…/form/versions` and `…/hosted-form`; the logo as a file |
   | Crash reports | `GET /v1/crash-databases/{id}/groups/export` and `…/reports/export` |
   | Analytics | `GET /v1/analytics-databases/{id}/exports/catalog` and `…/exports/events`: every event kept, one a line |
   | Remote configuration | `GET /v1/config-databases/{id}/export?source=active&format=json` for the template, `source=draft` when nothing was published, and `…/export/history` for the past |

   The new version takes back, as they were exported, configuration templates (`POST …/draft/import`, then publish) and forms (`PUT …/form/draft`, then publish). A hosted form takes its settings (`PATCH …/hosted-form`),
   its logo, and its old address, given as `slug`: links to it then go on working. The rest is for your own records.

2. **Note what you will create again by hand**: projects, databases, members, API keys, Slack addresses, funnels, cohorts and retention settings.
   IDs and keys are all new, and so is the address of a hosted form until you give it the old one, so **every application needs its new key and database ID**. An application that is not updated
   is refused until it is: plan the release of your applications with it.
3. **Set the [variables below](#new-variables)** that concern you: the first five in `.env`, and the others also under `environment` in `docker-compose.yml`, which [does not name them](#operator-limits). Then run the three commands of [Upgrading](#upgrading).
   **A PostgreSQL, a bucket or a ClickHouse of your own** is not emptied by `down -v`. Give Inlet a new database in each and a new bucket. Do not keep the ClickHouse database: Inlet would take its old
   tables for the new ones, start, and copy no event of Email.

#### New variables

| New variable | Default | Set it when |
| --- | --- | --- |
| `INLET_ENCRYPTION_KEY` | — | You will connect a mail provider or a webhook: [Encryption of stored credentials](#encryption-of-stored-credentials) |
| `INLET_WEBHOOK_ORIGINS` | — | Email databases may call your programs: [Outbound webhooks](#outbound-webhooks) |
| `INLET_EMAIL_LINK_DOMAINS` | — | Links in messages should lead to a host of yours: [Link domains](#link-domains-for-email) |
| `INLET_EMAIL_AWS_AMBIENT` | `false` | Amazon SES is to be used with the AWS identity of the server: [Amazon SES](#amazon-ses-with-the-servers-own-aws-identity) |
| `INLET_EMAIL_HOLD` | — | Only after restoring a backup: [Holding email](#holding-email-after-a-restore) |
| `INLET_EMAIL_CONTACTS_MAX`, `_LISTS_MAX`, `_SEGMENTS_MAX`, `_NEWSLETTERS_MAX`, `_ACTIVE_FLOWS_MAX` | 1,000,000, 100, 200, 50, 100 | An email database should hold more or fewer |
| `INLET_LIMIT_EMAIL_SEND_PER_KEY_MINUTE`, `_HOUR` | 600, 20,000 | A key sends more |
| `INLET_EMAIL_KEY_ADDRESSES_PER_DAY_DEFAULT`, `_MAX`; `INLET_EMAIL_KEY_CRITICAL_ADDRESSES_PER_DAY_DEFAULT`, `_MAX` | 10,000, 1,000,000; 2,000, 1,000,000 | A key reaches more people in a day |
| `INLET_EMAIL_AUTOMATIC_PER_HOUR_DEFAULT`, `_MAX`; `INLET_EMAIL_AUTOMATIC_PER_DAY_DEFAULT`, `_MAX` | 100, 100,000; 500, 1,000,000 | A key's calls cause more automatic messages |
| `INLET_EMAIL_MESSAGE_MONTHS_MIN`, `_MAX`, `_DEFAULT` | 1, 60, 13 | Messages are kept for longer or shorter |
| `INLET_EMAIL_CONTENT_DAYS_MIN`, `_MAX`, `_DEFAULT` | 0, 365, 30 | The same for their content |
| `INLET_EMAIL_EVENT_DAYS_MIN`, `_MAX`, `_DEFAULT`; `INLET_EMAIL_EVENT_STORE_DAYS` | 30, 395, 90; 395 | The same for their events, in PostgreSQL and in ClickHouse |
| `INLET_LIMIT_EMAIL_SUBSCRIBE_PER_ADDRESS_PER_MINUTE`, `INLET_LIMIT_EMAIL_PREFERENCES_PER_ADDRESS_PER_MINUTE`, `INLET_LIMIT_EMAIL_FAILURES_PER_MINUTE` | 10, 60, 60 | Readers come from few addresses |
| `INLET_LIMIT_EMAIL_EVENTS_PER_MESSAGE_PER_MINUTE`, `INLET_LIMIT_EMAIL_EVENTS_PER_LINK_PER_MINUTE` | 60, 6,000 | More clicks and opens should be stored one by one |

None is required: without them Inlet runs as before, and Email waits for its key. [Operator limits](#operator-limits) has the bounds of the limits.

#### Two things to check

**If `INLET_TRUSTED_PROXIES` is a number, it now does what it says.** Before, a number was read and then trusted no proxy at all: responses recorded the address of
your proxy in place of the visitor's, no country was derived, and the ceilings per address of analytics ingest and of the config fetch counted all visitors
as one. Now the recorded addresses are those of the visitors. Check that the number is exact, since one too many
lets a visitor write their own address: `1` for a single proxy, `2` for a CDN in front of it. `false`, `true` and lists of addresses do what they did.

**The proxy must let `/e/`, `/m/` and `/n/` through**, `POST` included, and requests of 52 MB: see [Behind a reverse proxy](#behind-a-reverse-proxy).

## Backups and what is where

Three things hold state, four with analytics, and losing any one of them loses something
different.

| | Holds | Lose it and |
| --- | --- | --- |
| PostgreSQL | Accounts, projects, forms and every version, responses, crash reports, config drafts, versions and reach counts, contacts with their consent, email templates and messages, support conversations, API key hashes, settings | Everything is gone |
| Object storage | Screenshot files, hosted form logos, the images of email messages, the files of support conversations, and the originals of received mail for 30 days | Responses and conversations survive without their images and files, and messages already sent lose theirs |
| ClickHouse, with analytics | Analytics events and the installation records derived from them | Charts, funnels and cohorts start again from empty; everything else is untouched. See [Analytics → Backups](#backups) |
| `INLET_SESSION_SECRET` | Nothing, but it signs sessions | Everyone is signed out |
| `INLET_ENCRYPTION_KEY` | Nothing, but it opens the credentials stored in PostgreSQL | Mail provider keys and webhook secrets are entered again. See [Encryption of stored credentials](#encryption-of-stored-credentials) |

### Taking a backup

Run these in the directory of `docker-compose.yml`, every day, and copy both files off the machine. Change `-U inlet inlet` if you set `POSTGRES_USER` or `POSTGRES_DB`.

```bash
docker compose exec -T postgres pg_dump -U inlet inlet | gzip > inlet-$(date +%F).sql.gz
```

It is one consistent moment of the database, taken while Inlet runs. Keep `-T`: without it a terminal may alter the file.
With analytics, back up ClickHouse [after it](#backups), not before.

Then the files. Back up the bucket with whatever your provider offers. For the bundled store, copy it with any S3 client (`rclone sync`,
`aws s3 sync --endpoint-url`), or archive its volume while it is stopped, some seconds during which uploads fail:

```bash
docker compose stop storage
docker run --rm -v "$(docker compose config --format json | jq -r .volumes.storagedata.name)":/data -v "$PWD":/backup alpine tar czf /backup/storage-$(date +%F).tgz -C /data .
docker compose start storage
```

The two are consistent enough to back up independently: a screenshot whose response is missing is orphaned bytes, and a response
whose screenshot is missing renders a broken image. Neither corrupts the other. Keep `.env` too, apart from them.

### Restoring a backup

**If Inlet sends email, a restore is not only a copy back.** The backup holds messages that have left since it was taken, and does not know who unsubscribed
since. Started as it is, Inlet would send those messages a second time. So it is started with a *hold*: no message and no webhook leaves an email
database, and no reply by email and no webhook leaves a support database, until an Admin releases it. Each database of the two types is held apart and released apart. Without any, skip steps 1, 6 and 7; the label does no harm.

1. **Choose a label that was never used**, such as the date, and write it in `.env`, in place of the one of an earlier restore:

   ```
   INLET_EMAIL_HOLD=2026-12-24
   ```

2. **Stop Inlet**, and leave the rest running:

   ```bash
   docker compose stop inlet
   ```

3. **Put the database back.** This deletes the one that is there:

   ```bash
   docker compose exec -T postgres dropdb -U inlet --if-exists --force inlet
   docker compose exec -T postgres createdb -U inlet inlet
   gunzip -c inlet-2026-12-24.sql.gz | docker compose exec -T postgres psql -U inlet -d inlet -q -v ON_ERROR_STOP=1 --single-transaction > /dev/null
   ```

   It prints nothing when all went well. After an error the database is empty: correct it and run the three lines again.

4. **Put the files back**, if they were lost too. Files newer than the backup do no harm, so leave them if the store is intact:

   ```bash
   docker compose stop storage
   docker run --rm -v "$(docker compose config --format json | jq -r .volumes.storagedata.name)":/data -v "$PWD":/backup alpine sh -c 'find /data -mindepth 1 -delete && tar xzf /backup/storage-2026-12-24.tgz -C /data'
   docker compose start storage
   ```

   With analytics, restore ClickHouse now: see [Analytics → Backups](#backups).

5. **Start it again.** `up`, and not `start`, which would not read `.env` again:

   ```bash
   docker compose up -d --wait
   curl -s http://localhost:3000/v1/health
   ```

   The answer has `"heldEmailDatabases"` and `"heldSupportDatabases"`, with the number of databases of each type that send nothing: all of them. An old label left in `.env` holds them too, because the database of step 3 is a new one. After a restore of another
   kind, such as a snapshot of the volume, it holds nothing, and what waited in the backup has begun to leave: if both numbers are 0 and you have such databases, stop Inlet at once and go back to step 1.
   Everything else works: contacts, pages, unsubscribe links, and your programs, whose new messages are accepted and wait.

6. **Release each email database**, as an Admin of it who is signed in, from its page. An API key cannot. Read first what the page says: when the backup was last alive, what was waiting then, since when unsubscribes are
   lost. The same with the API:

   ```bash
   curl -s -c cookies.txt -H 'content-type: application/json' -d '{"email": "you@example.com", "password": "…"}' http://localhost:3000/v1/auth/sign-in
   curl -s -b cookies.txt http://localhost:3000/v1/email-databases/eml_…/hold
   curl -s -b cookies.txt -H 'content-type: application/json' -d '{"label": "2026-12-24"}' http://localhost:3000/v1/email-databases/eml_…/hold/release
   rm cookies.txt
   ```

7. **Release each support database too**, as an Admin of it who is signed in, from the panel over its pages. The order of steps 6 and 7 does not matter: a reply leaves by email once its support database and the email database it is linked to
   are both released. One that is not linked to email is held as well: until you release it, none of its webhooks is sent, and nobody is told in Slack that a conversation is Late. A webhook that waits for more than 30 days is deleted unsent. With the API, the routes are the same under `/v1/support-databases/sup_…/hold`.

What the release does:

- Messages that were waiting in the backup, scheduled ones included, become `unknown`: they may have left. None is sent by itself. A signed-in person can send a transactional one again from its page.
- Messages accepted after the restart leave.
- **Issues and campaigns** that were scheduled, under way, paused or held have been held since the start of step 5, and stay so. On the page of each, a signed-in person says whether it had left since the backup: if so it ends, and if not it goes on ([how](EMAIL.md#after-a-backup-is-restored)). One that was paused in the backup then leaves at once, and does not go back to its pause: its page says that it was paused, and by whom. Leave it unanswered to keep it waiting.
- **Replies of support** that waited to leave by email in the backup become `unknown`, and none is sent by itself. The panel goes on listing their conversations until a member has decided about each: **Send again** if the person should have it, even twice, or solve the conversation to say no. Replies written since the restore leave.
- Webhooks that were waiting leave, under the IDs they had: a receiver that has one already recognises it. Those of a support database wait for it and for the email database it is linked to.
- The suppression lists of your mail providers are read again, once when the server starts, which the release waits for, and once at the release.

What nobody can give back, and you should do:

- **Unsubscribes made after the backup are lost**, and no provider keeps them. If your own programs received them by [webhook](EMAIL.md#telling-your-own-programs-webhooks), import them as suppressions before the release.
- **What people wrote to support by email after the backup may be missing.** The mail provider deletes what Inlet took from Amazon SES. The panel says between which times. Ask whoever mentions a message you do not have to write again.
- **Slack messages that were waiting in the backup are sent again.** The hold is for email and webhooks only.
- **People erased after the backup are back.** Keep a list of the erasure requests of the last weeks, as long as you keep backups, and erase them again.
- A program that repeats a request made after the backup, with its `Idempotency-Key`, sends a second message: the key is not known any more.

An upgrade is no restore: the label of an earlier one, left in `.env`, holds nothing again.

Leave the variable as it is afterwards, or remove it once `heldEmailDatabases` and `heldSupportDatabases` are 0. **Removing it sooner lets everything leave**, and the log says so. Do not change it before the release either:
Inlet takes that for a second restore, and what was accepted since the first becomes `unknown` too. The next restore needs another label.

To **try a restore** on another machine, do the same with a copy of `.env`, and do not release anything. **If the real deployment uses a PostgreSQL, a bucket or a ClickHouse
outside this Compose file, give the trial others**: it would delete files whose time has come from the same bucket, and from the same ClickHouse the events of every database its backup does not know. Under the hold Inlet takes no event
and no received mail out of an Amazon SES queue, so the real deployment misses nothing. It does ask the providers for their state and their lists, and it writes to your Slack channels.

A JSON or CSV export of one feedback database is available from the interface and the
API, but it is a data export and not a backup — **it does not include screenshot
files**, and both formats say so inside the payload.

## Health and observability

```
GET /v1/health
```

Returns 200 when the process is up and can reach PostgreSQL. Use it as your container
health check and your load balancer probe. Its `capabilities` list always includes `config`,
which the SDK's config module checks before its first fetch, `support`, which its support module checks, and `email`, and includes `analytics`
once the analytics event store has answered and been migrated since Inlet started, and
keeps it through a later ClickHouse outage, which never fails the probe. While `INLET_EMAIL_HOLD` is set, `heldEmailDatabases`
and `heldSupportDatabases` say how many databases of each type still wait to be released after a restore, and send nothing: alert when one stays above 0.

Logs are structured JSON on stdout (pino). Ship them wherever you ship logs. Webhook
URLs, passwords and tokens are redacted before anything is written. A request is logged
as its method and its **route pattern** (`/v1/crash-databases/:databaseId/reports`), never
its URL, and without the client's address or port, so no identifier from a path or a
query string, and no ingest request's address, reaches your logs.

Levels: a request that fails on Inlet's side (a 5xx) is logged at `error` with its stack. The
three answers analytics gives by design — `503 analytics_unavailable` while the event store is
down or in the two seconds after it becomes ready, `analytics_busy` when every query slot is
taken, `query_limit_exceeded` when a query passes its time or memory limit — are logged at `warn`
with their code and message and no stack, so a ClickHouse outage does not fill the log with
errors. Alert on `error`; watch the `warn` rate for a store that stays down.

Workers run inside the API process and log what they do: one purges screenshot
objects after a deletion, one delivers Slack notifications with backoff, one runs
the crash-report retention pass at start and then hourly, evicting reports past a crash
database's age limit or cap in bounded steps, one runs the analytics passes, and one writes
the config fetch counts to PostgreSQL every ten seconds (and, every minute, when each key last
fetched) and deletes counts older than 30 days daily. One prepares the monthly partitions of
`email_message_events` at start and daily, and drops those that every email database is past. One deletes, every minute and in batches of a thousand that give way to sending, the content, messages
and events past their retention: a day of 2,000,000 messages a month takes seconds. One removes in batches the messages of a deleted email
database, which can take minutes for millions of them. The email workers send the queue, read what providers report,
check each connection every 15 minutes, settle messages whose outcome is not known, and send the outbound webhooks. All are idempotent and safe across
restarts. A shutdown waits for the Slack work in flight, and for the email messages being handed to a provider, before
closing the database pool. A call to a provider lasts 10 seconds at most, so give the container more than Docker's default
of 10 seconds to stop: the Compose file sets `stop_grace_period: 30s`. If it is killed before, no message is lost: those whose answer was not
written are `unknown` until the provider's events or a repeat under the same key settle them.

Received mail is read one message at a time, for all databases. A message may be 40 MB. Leave the container 1 GB of memory beside what it uses otherwise.

One worker releases support replies, every second, once their ten seconds are over. It also ends snoozes, those that wait for a crash within five seconds of its resolution, and deletes what is past its time: images nobody sent, filtered conversations after 30 days,
and each hour the conversations past their retention. A reply that was due while Inlet was stopped leaves when it starts.

The answers of the support client routes and their limits are kept in memory, for one process: with a second API container, a person could wait up to ten minutes for a reply.

The rate toward each mail provider is paced in memory too: run one API container, or the rate is exceeded and the provider
answers "slow down", which delays messages without losing them.

Crash ingest is rate limited per key and per crash fingerprint in memory on the API
process. With one API container, which is what this guide deploys, that is the whole
story; a second instance would need a shared store, which is documented in
`docs/DECISIONS.md` as the upgrade path and changes no contract.

## Security checklist

Before you point real people at it:

- [ ] `INLET_SESSION_SECRET` is random and at least 32 characters, and not the example
- [ ] `INLET_ENCRYPTION_KEY`, if you set one, is stored apart from the database's backups
- [ ] TLS terminates in front of Inlet
- [ ] `INLET_PUBLIC_URL` is the external HTTPS address
- [ ] `INLET_TRUSTED_PROXIES` matches your actual proxy, and is not `true` on an
      internet-facing deployment with no proxy
- [ ] The bootstrap Admin password has been changed, or the variables removed
- [ ] PostgreSQL and the object store are not reachable from the internet
- [ ] `INLET_DISABLE_RATE_LIMITS` is not set
- [ ] `INLET_SLACK_WEBHOOK_ORIGINS` is left at its default unless you know why
- [ ] `INLET_WEBHOOK_ORIGINS`, if you set it, holds only origins that may learn your contacts' addresses
- [ ] Every host in `INLET_EMAIL_LINK_DOMAINS` has its own certificate, and its proxy passes on the `Host` header
- [ ] Database backups are running and you have [restored one](#restoring-a-backup) at least once, with `INLET_EMAIL_HOLD` if you send email
- [ ] Your respondents are told not to put sensitive personal data in screenshots

Secret server keys carry project Admin authority. They are shown once and stored only
as a hash. Treat them like passwords, and revoke rather than rotate in place. Whoever holds one can invite an address they
control, and so act as a member. 

When one may have leaked, do this in this order: (1) revoke it; (2) remove the members and open invitations you do not recognise, in the project and in each of its databases;
(3) revoke every secret key of the project, your own too, and give your servers new ones; (4) look at the members and invitations again, and while somebody is new there, remove them and do (3) and (4) again;
(5) end the user tokens; (6) check where each database sends things, the Slack webhook and the webhooks of email databases, and that key replies are as you left them.
[Who should hold a secret key](SUPPORT.md#who-should-hold-a-secret-key) says why.

## Troubleshooting

**PostgreSQL will not start after a version change.** The PostgreSQL 18 image keeps
data in a version-specific directory, so the volume mounts at `/var/lib/postgresql`,
not at `/var/lib/postgresql/data`. Mounting the old path makes the container refuse to
start. The bundled compose file already does this correctly.

**Screenshots return 401 in a browser.** The session cookie is host-only. If you signed
in at `http://localhost:3000` and opened a screenshot URL built from
`INLET_PUBLIC_URL=http://192.168.1.10:3000`, the cookie does not travel. Use one
address consistently.

**Shared form links point at localhost.** `INLET_PUBLIC_URL` is unset or wrong.

**A screenshot upload fails at around 1 MB.** Your reverse proxy's body limit, not
Inlet. See the nginx note above.

**Slack says `no_service` or `invalid_token`.** The webhook was deleted or regenerated
in Slack. The Notifications panel shows the last delivery error; paste a fresh webhook
URL.

**The malware profile will not pull on Apple Silicon.** Expected — see
[Apple Silicon](#apple-silicon).

**ClickHouse logs `Listen [::]:8123 failed … Address family for hostname not supported`.**
Harmless: the image tries IPv6 and IPv4, and Docker Desktop's network has no IPv6. It listens
on IPv4, which is how Inlet reaches it.

**Analytics did not appear right after adding the profile.** `docker compose --profile
analytics up -d` on a running stack needs no restart of Inlet: it retries the event store in the
background, at most a minute apart, and lists `analytics` once ClickHouse answers and its
migrations have run (22 seconds in the Release 8 check, DECISIONS §33.12c). If Inlet restarts
while ClickHouse is down, existing analytics databases answer `503 analytics_unavailable` and
only creating one answers `analytics_not_enabled`, until ClickHouse is back.
