# Release 10 (Email): implementation plan and handoff

**Status: in progress, started December 23, 2026, on the branch `email-release-10`.** This file is
the working record of the build: the order of the pieces, the decisions every piece follows, the
seams each piece leaves for the next, and what was left out. Update it in the same change as the
code it describes.

**What is being built, in three sentences.** Inlet is a self-hosted server that holds typed
databases in projects: feedback, crash reports, analytics, remote config. Release 10 adds a fifth
type, the email database: contacts, the lists they agreed to be on, templates, and messages sent
one at a time by a backend, through Amazon SES or Resend. Newsletters and campaigns (Release 11)
and automated flows (Release 12) come later on the same queue, consent and content.

Read first, in this order:

1. `docs/prd/email.md` (the hub), then `email-delivery.md`, the first half of `email-newsletters.md`
   (sections 3.1 to 3.6: content), and `email-campaigns.md` for what is coming. Requirements are
   cited as EM-xxx. The files mirror Notion; the two are kept identical (`scripts/prd-parity.mjs`).
2. `docs/prd/foundations.md`: FD-xxx and FR-xxx platform rows, above all FD-001 to FD-009, FD-020 to
   FD-025, FD-032 to FD-035 and section 23.
3. `docs/DECISIONS.md` section 37 (this release, piece by piece), 35 (one baseline migration per
   store, no compatibility) and 36 (the interface).
4. `CONTRIBUTING.md`: setup, test commands, test slots, conventions. `apps/web/DESIGN.md` for screens.

## Decisions every piece follows

A piece that departs from one says so in its report and in `docs/DECISIONS.md` section 37.

**Scope**

- **Release 10 only.** Section 15 of the hub decides what that is. Nothing of Releases 11 and 12 is
  built, shown or listed in MCP; "Seams for Releases 11 and 12" below says what is left ready.
- **Additive.** Nothing existing is replaced. Feedback, crash, analytics and config keep every
  behaviour, and a deployment that never creates an email database sees one new choice in a menu.
- **Port from the PRDs, not from HappyMailing's code**, which has known faults (hub, Appendix B).
- **PostgreSQL holds everything the capability needs** (EM-002, EM-107). ClickHouse gets a copy.

**Where code lives**

| Path | What |
| --- | --- |
| `packages/shared/src/email/` | Contracts and pure logic, exported as `@inlet/shared/email` and never from the barrel, so `inlet-sdk` does not grow. Content, segments, addresses, words, scoring, warm-up volumes. No Node-only import: the web app uses it too |
| `apps/api/src/db/schema-email.ts` | Every email table, re-exported by `schema.ts`. The one baseline migration is regenerated, never added to |
| `apps/api/src/services/email/` | Services and workers; `providers/` holds one module per provider |
| `apps/api/src/routes/email/` | Routes, one plugin per area |
| `apps/api/src/public-email/` | The public pages, rendered on the server |
| `apps/mcp/src/email-*-tools.ts` | MCP tools |
| `apps/web/src/components/email/`, `pages/email-database.tsx` | The interface |

**Data**

- **All Release 10 tables are created by piece 2**, so that later pieces rarely touch the schema. A
  later piece that needs a column edits `schema-email.ts` and regenerates the baseline.
- **`email_message_events` is partitioned by month** (hub 9.1). drizzle-kit cannot express it, so
  `npm run db:generate` applies a small, tested rewrite to the generated baseline, and the worker
  creates partitions ahead of time. A default partition catches what no month covers.
- **IDs** come from `packages/shared/src/ids.ts`: `eml_`, `ctc_`, `lst_`, `seg_`, `msg_`, `ecn_`
  (connection), `snd_` (sender), `tpl_`, `med_`, and for the records the PRDs leave unnamed `edm_`
  (domain), `brd_` (brand), `imp_` (import), `whk_` (webhook endpoint), `whd_` (delivery), `ebt_`
  (send batch), `ecv_` (content version), `lnk_` (link), `wup_` (warm-up), `inc_` (incident).
- **Addresses.** `normalizeAddress` in shared is the only comparison (EM-011). The keyed hash of
  EM-057 is HMAC-SHA256 under the database's signing secret, with a purpose prefix, in one function.
- **Actors** are the pair of columns config databases use (user or credential).
- **Error codes** are those of hub 7.3, declared in piece 2, with the messages of Foundations 20.6.

**Secrets (FD-035)**

- AES-256-GCM from `node:crypto`. `INLET_ENCRYPTION_KEY` is one base64 key of 32 bytes, or two
  separated by a comma while rotating: the first encrypts, both decrypt, and a start with two
  re-encrypts what the second protects. The stored form names its version and a fingerprint of its
  key; the row's identity is authenticated with it, so a ciphertext cannot be moved to another row.
- A secret never appears in an answer, export, log, error or activity entry. The test that proves it
  greps everything each route returned.
- The email database's own signing secret is not one of these (EM-001): it works without the key.

**Content**

- **One compiler**, in shared: blocks to a compiled template, compiled template plus values to
  subject, HTML, text and headers. The preview, pre-flight, tests, transactional route and worker all
  call it. It is deterministic and carries `RENDERER_VERSION`, which a batch records (EM-222).
- **Values are data.** They are inserted once, escaped for where they land (EM-411). Conditions and
  tags are parsed once at compile time; there is no second pass over output.
- **Words** (EM-450) are one typed table per language: a missing string is a type error and fails the
  build. Languages are listed in one constant, so one can be withdrawn in one line (EM-455).

**Messages**

- **One way in.** `queueMessage` is the only function that inserts a message, inside the caller's
  transaction. It records which credential caused it, and applies suppression, EM-079's and EM-153's
  ceilings, so that EM-150 holds by effect whatever the route.
- **One way out.** The worker claims with `for update skip locked` and a two-minute lease, records
  the attempt and its batch, commits, and only then calls the adapter (EM-225). The adapter answers
  outcomes as data; every rule about them is above it, driven by the capability record and never by
  a provider's name (EM-212).
- **State changes are conditional updates** on the state they leave, in one module
  (`services/email/states.ts`). An event and a send that race settle by EM-234's ranking.
- **Counters move in the transaction that records the event** (EM-103).
- **The queue wakes on a nudge** after a commit and polls every second otherwise. One API instance
  is the supported topology (Foundations section 4), so pacing is in memory and quota in PostgreSQL.
- **The test connection is a real adapter** (EM-202). Tests, development and load runs use it; the
  provider adapters are tested against local fakes of the providers' HTTP APIs and, opt-in, live.

**Providers**

- SES: `@aws-sdk/client-sesv2`, `client-sqs`, `client-sns`, one attempt, an explicit endpoint per
  region and explicit credentials, so that neither `~/.aws/config` nor the environment can redirect a
  call (EM-207). Resend: `fetch`. Hosts are fixed per adapter; tests replace them through
  constructor options only, never through a setting.
- A dependency is added only when the platform or an installed one does not do the job.

**Public pages**

- **Rendered by the server as plain HTML forms**, without a script, a cookie, storage or a third
  party, under a strict content security policy (EM-046). Rejected: the React shell of hosted forms,
  because these pages must work without a script.
- **Tokens** are an HMAC under the database's signing secret with a purpose in the signed text, so
  that a token for one act never performs another. Links that act keep nothing in a table that
  retention deletes (EM-042); only a confirmation holds a single-use secret, stored hashed (EM-035).
- **`GET` never changes anything.**

**Interface**

- Four groups: Messages, People, Delivery, Settings (hub 8.1). Every screen works at 390 pixels, in
  both themes, by keyboard. No drag-and-drop, date or editor library: native HTML does it.

**Working together**

- **Agents do not commit.** The orchestrator commits each verified piece on the branch.
- **Agents do not edit Notion or `docs/prd`.** They propose exact amendments; the orchestrator
  applies them to both.
- **Documents are updated with the code**, for someone who has never seen the project:
  `docs/EMAIL.md` (new, the guide to the capability), `docs/API.md`, `docs/MCP.md`,
  `docs/USING-INLET.md`, `docs/DEPLOYMENT.md`, `README.md`.
- **Outside accounts.** The SES key in `.env` may create and delete resources named `inlet-*`. Mail
  goes only to `*@simulator.amazonses.com` and, for Resend, `*@resend.dev`. The Resend account's
  existing domain and two webhooks serve other applications and are never touched. AWS calls need
  `AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null` on the owner's machine.

## Pieces, in order

| # | Piece | Scope | Needs | Status |
| --- | --- | --- | --- | --- |
| 1 | Content contract | Shared, pure: content schema, blocks and Markdown both ways, tags, conditions, compiler, plain text, content checks; the words of the 18 languages; addresses, languages, attributes | — | |
| 2 | Email databases | Every table; encryption; the fifth access scope; create, read, settings, delete with impact; activity; operator limits; error codes; memberships, invitations, notification settings; project page, switcher, hue, shell with Settings; MCP database tools and the tool list of EM-155; `/v1/health` | — | |
| 3 | People | Contacts, tags, attributes, upsert, batch, address change; lists, subscriptions, consent, opt-outs; suppressions; timeline; MCP | 1, 2 | |
| 4 | Templates, brands, media | Content routes (check, render, convert, reference), templates with versions and starters, brands, media and `/m/{key}`; MCP | 1, 2 | |
| 5 | Delivery core | Adapter contract and its suite, registry, test adapter; connections, streams, senders; content versions; the queue, attempts, batches, outcomes, pacing; provider events and states; counters; the transactional route, idempotency, attachments, ceilings; the log; test messages; pre-flight; MCP | 3, 4 | |
| 6 | Segments, bulk, import, export | Definitions, SQL, preview, engagement rules; bulk actions; CSV import with mapping and statuses; streamed exports; MCP | 3 | |
| 7 | Amazon SES | The adapter, its events through SQS, set-up, domains, suppression list, checks; live test | 5 | |
| 8 | Resend | The adapter, batches and keys, signed webhooks, domains, suppressions, missed events; live test | 5 | |
| 9 | Domains and link domain | Domain routes and checks, public DNS, inspector, link domain, incidents, provider suppression import; MCP | 5 | |
| 10 | Public pages and tracking | Unsubscribe, preference centre, confirmation and its editable message; tracked links and opens, machines, withdrawal; key sending for confirmations in bulk | 5 | |
| 11 | Reports and reputation | Report by template and label, Overview, guard on the transactional stream, score, ledger, warm-up, the event-store copy; MCP | 5, 9, 10 | |
| 12 | Webhooks and notifications | FD-034 with its worker; the Slack kinds of EM-123 that Release 10 raises; MCP | 5 | |
| 13 | Retention, erasure, restore | EM-140 to EM-146, FD-033 with an address, `INLET_EMAIL_HOLD` | 3, 5, 10, 11, 12 | |
| 14 | Interface: People | Contacts, a contact, Lists, Segments, Suppressions, imports | 3, 6 | |
| 15 | Interface: Delivery and Settings | Health, Connections, Domains and senders, Sending limits; Tracking, Keys and agents, Webhooks; the restore release | 7 to 13 | |
| 16 | Interface: Messages | Overview, Transactional, the block editor, Templates and media, Log | 4, 5, 11 | |
| 17 | Full verification | Every acceptance criterion against the running product, load and kill tests, Docker, live providers, the documentation, PRD status | all | |

Pieces 1 and 2 run together, then 3 and 4, then 5 with 6; 7 to 10 and 12 follow 5 and share few files.

## Coverage: every requirement and the piece that builds it

`R11` or `R12` means the requirement, or the named part, belongs to that release.

### The hub (EM-001 to EM-199)

| Requirements | Piece |
| --- | --- |
| EM-001 to EM-007 (databases, settings, deletion, limits) | 2; the sample sender and test connection rows in 2, their behaviour in 5; limits by the piece that creates each record. Linked analytics database, cap, quiet hours: R11 |
| EM-010 to EM-016, EM-020, EM-021, EM-023 (contacts) | 3; screens 14. Flows and custom events on the timeline: R11, R12 |
| EM-017, EM-018, EM-019, EM-022, EM-024 (import, search by segment, bulk) | 6 (search and filters without a segment in 3); the confirmations a batch may ask for in 10 |
| EM-030 to EM-037 (lists, subscriptions, consent) | 3; the confirmation message and link of EM-033 and EM-035 in 10 |
| EM-040 to EM-046 (preference centre, unsubscribe, public pages) | 10; the headers of EM-041 in 5 |
| EM-050 to EM-057 (suppressions, opt-outs) | 3; bounces and complaints that suppress in 5; the CSV of EM-056 in 6; the provider's list in 7, 8, 9 |
| EM-060 to EM-064, EM-068 (segments) | 6. EM-065 to EM-067 (signal rules): R12 |
| EM-070 to EM-079 (transactional) | 5 |
| EM-080, EM-081 | 5 (labels), 11 (reports), 16 (form, samples). Reporting an event: R11 |
| EM-090 to EM-094 (log) | 5, 16 |
| EM-100 to EM-104 (reports, Overview) | 11, 16. Issues, campaigns, flows, goals: R11, R12 |
| EM-105, EM-107, EM-108 (event store) | 11. EM-106 (linked analytics database): R11 |
| EM-120 (activity) | 2 (table, read), every piece writes its own |
| EM-121 to EM-123 (notifications) | 12. Kinds about sendings to many: R11; flows and replies: R12 |
| EM-130 to EM-132 (webhooks) | 12. `sending.*`: R11; `flow.completed`: R12 |
| EM-140 to EM-143, EM-145, EM-146 | 13; exports in 6 |
| EM-150 to EM-153 (keys) | 2 (the switch), 5 (ceilings, tests to members), 10 (confirmations in bulk, publishing a confirmation message). Issues, campaigns, welcome messages: R11; flows: R12 |
| EM-154 to EM-157 (MCP) | 2 (the list), each server piece its tools, 11 (the prompt "audit deliverability"). The three other prompts: R11 |
| Section 11, restore under `INLET_EMAIL_HOLD` | 13 |

### Delivery and Providers (EM-200 to EM-299)

| Requirements | Piece |
| --- | --- |
| EM-200 to EM-208 (connections) | 5; provider parts 7, 8 |
| EM-210 to EM-216 (contract) | 5 |
| EM-217, EM-218, EM-226, EM-229 (sendings to many, follow-ups, retries of failures, pause of a sending) | R11. Pausing a connection: 5 |
| EM-220 to EM-225, EM-227, EM-228 (states, queue, content versions, retries, unknown, priorities, last check) | 5 |
| EM-230 to EM-235 (events) | 5; provider parts 7, 8. EM-236 (provider's list): 7, 8, 9 |
| EM-240 to EM-244, EM-246 (domains, link domain) | 9; provider parts 7, 8 |
| EM-245 (senders) | 5 |
| EM-250 to EM-255 (tracking) | 10; the choice on the contact in 3. EM-256: R11 |
| EM-260, EM-261, EM-264 (guard) | 11, for the transactional stream. EM-262, EM-263: R11 |
| EM-265 to EM-268 (warm-up) | 11; the wait in 5's claim |
| EM-270 to EM-272 (score, ledger) | 11. EM-273 (inspector): 9 |
| EM-280 to EM-288 (SES) | 7. EM-289: R12 |
| EM-290 to EM-296 (Resend) | 8. EM-297: R12 |

### Content (EM-400 to EM-455)

| Requirements | Piece |
| --- | --- |
| EM-400 to EM-404, EM-407 to EM-416 (bodies, blocks, tags, conditions, text) | 1. The question block (EM-664): R12 |
| EM-405, EM-406 (editing) | 4 (revisions), 16 (editor) |
| EM-420 to EM-425 (templates, brands) | 4, 16 |
| EM-430 to EM-433 (media) | 4, 16 |
| EM-440 (pre-flight) | 1 (content), 5 (connection, domain, sender). Audience rows: R11 |
| EM-441, EM-442 (preview, tests) | 4, 5, 16 |
| EM-450 to EM-455 (languages) | 1; frozen versions of EM-453 in 5 |
| EM-460 to EM-487 (newsletters) | R11 |

### Foundations

| Requirements | Piece |
| --- | --- |
| FD-001 to FD-008, section 10.6 (the fifth type) | 2; the erasure's address in 13 |
| FD-009 (ClickHouse optional) | 11 |
| FD-021, FD-022, FD-024 (MCP) | every piece |
| FD-032 (operator limits) | 2 declares them all; each piece enforces its own |
| FD-033 (erasure by address) | 13 |
| FD-034 (outbound webhooks) | 12 |
| FD-035 (stored credentials) | 2 (encryption), 5 (connections), 12 (webhook secrets) |
| FR-088, section 12.2 (exemptions, no address logged) | 10, 8 |

## Conventions for every piece

- **Done** means: the requirements implemented; unit tests for logic; integration tests against real
  PostgreSQL through `apps/api/test/setup/harness.ts`; an end-to-end test through the real interface
  or API for what a person, a backend or an agent does; `typecheck` and the affected suites green;
  the documents updated; "From piece N" added below.
- Requirement IDs are cited in code comments where the code implements them.
- New routes have Zod schemas, so that `docs/openapi.json` stays generated (`npm run openapi`).
- Agents working at the same time use different `INLET_TEST_SLOT` values and stay in their files.
- Library facts come from current documentation (Context7), not from memory.

## Seams for Releases 11 and 12

What Release 10 leaves ready, and no more than this:

- `email_messages` has `sending_kind`, `sending_id`, `step`, `wave`, `variant`, `stream`, `list_id`,
  `not_before` and `wait_reason`, and the claim honours `marketing` and `service` rows with the full
  checks of EM-228 that exist (contact, subscription, marketing pause, suppression, warm-up). Tests
  stage such rows directly to prove it.
- `queueMessage` takes a sending of any kind; counters are keyed by sending, step, wave and variant.
- Content versions, pre-flight, the test-message service and the renderer know nothing of templates.
- `subscriptionChanged` is one function: what a welcome message and a flow will listen to.
- The key-sending rule is asked in one place, `assertMaySendToMany`.
- The segment compiler takes a registry of fields, where signal rules will be added.

## Seams for later pieces

Each piece appends what the next ones build on: modules, functions, tables, conventions.
