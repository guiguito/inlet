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
| 1 | Content contract | Shared, pure: content schema, blocks and Markdown both ways, tags, conditions, compiler, plain text, content checks; the words of the 18 languages; addresses, languages, attributes | — | verified |
| 2 | Email databases | Every table; encryption; the fifth access scope; create, read, settings, delete with impact; activity; operator limits; error codes; memberships, invitations, notification settings; project page, switcher, hue, shell with Settings; MCP database tools and the tool list of EM-155; `/v1/health` | — | verified |
| 3 | People | Contacts, tags, attributes, upsert, batch, address change; lists, subscriptions, consent, opt-outs; suppressions; timeline; MCP | 1, 2 | verified |
| 4 | Templates, brands, media | Content routes (check, render, convert, reference), templates with versions and starters, brands, media and `/m/{key}`; MCP | 1, 2 | verified |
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
| EM-030 to EM-037 (lists, subscriptions, consent) | 3; the confirmation message, its link and limits (EM-032, EM-033, EM-035) and the deletion of subscriptions left `pending` for 30 days in 10 |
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

### From piece 1

`@inlet/shared/email` (`packages/shared/src/email/`). Pure, and synchronous.

- **Content.** `contentSchema` (every language), `editionSchema` (one), `blocksSchema`. They refuse a
  wrong shape and put content in canonical form; mistakes in it are for `compileContent`. A route that
  takes Markdown calls `markdownToBlocks` and stores `blocks` whatever `problems` it returns: a line it
  could not read is kept as a `broken` block. Call `stampPlainText(next, before)` on every save, or
  pre-flight cannot tell that a hand-written part is older than its body.
- **Compile, then render.** `compileContent(edition, {kind, language, brand, sender, …})` answers a
  template or problems. The template is JSON: store it as the content version, one per language, with the
  brand and sender in it. `renderTemplate(template, values, {trackedLinks})` answers a message or
  problems. Store `RENDERER_VERSION` with the batch and raise it when bytes change.
- **Values** are flat, by tag: `first_name`, `attr.plan`, `value.order`, `tag` and `list` as arrays of
  names and list keys, `unsubscribe_url`. A message keeps those of `template.reads`, and
  `template.withoutFallback` names what pre-flight counts empty recipients for. The links of Inlet's own
  are values too; a missing one refuses the message, whatever its kind.
- **Kinds.** `transactional`, `service`, `marketing`, `confirmation`. A confirmation is sent on the
  transactional stream but compiled as its own kind, for `confirm_url`. Templates with declared values
  pass `values: [keys]`; those of the purpose `flow` pass `values: 'any'`.
- **Known names.** Pass `attributes` and `lists` to have unknown ones refused; leave them out for inline
  content sent before any contact has the attribute.
- **Links.** `template.links[i]` is `{address, trackable}`; give tracked addresses by the same `i`.
- **Images.** Pass `images: {[address]: {width, height}}` for media, so that small ones are not enlarged.
- **Checks.** `checkContent(content, options)` gives the content rows of EM-440 and the templates that
  compiled. The rows of the connection, the domain, the sender and the audience belong to their services.
- **People.** `normalizeAddress` gives `address` to send to and `key` to compare and hash. `attributesSchema`,
  `attributesPatchSchema` with `mergeAttributes`, `tagsSchema` with `tagKey`, `languageSchema`,
  `timezoneSchema`.
- **Words.** `wordsFor(language)` for pages, `fillWords` for their places (escape afterwards),
  `languageDirection`, `formatDate`, `formatList`. `confirmationContent()` is what a new list holds;
  `alreadySubscribedEdition(language, list)` is of the kind `service`.
- **Not here.** Encoding headers (the From name included) is the adapter's.
- **In the interface**, import it with the screen that needs it: the parser and the 18 languages weigh
  about 87 KB gzipped, Zod aside.

### From piece 2

`docs/DECISIONS.md` 37.2 has the reasons.

**Schema** (`apps/api/src/db/schema-email.ts`, re-exported by `schema.ts`). After a change run
`npm run db:generate`: it rewrites the one baseline and partitions `email_message_events`
(`src/db/baseline.ts`). The test suites recreate their database when the baseline changed. A new table
goes into `TABLES` of the test harness and gets a row in `fillEmailDatabase` (`test/setup/email.ts`),
which the deletion test checks. A read that must stay fast at 26 million messages gets a row in
`test/integration/email-schema.test.ts`, which checks that an index gives it in order.

- **Newest first** is `order by created_at desc, id desc` over an ascending index. Never write `.desc()`
  in an index: drizzle-kit adds `NULLS LAST`, which no such query matches.
- **Partial indexes** serve only a query that repeats their predicate, as the test does.

| Table | Purpose, and what its columns do not say |
| --- | --- |
| `emailDatabases` | `key`: the event store's integer. `signingSecret`: never select it into an answer. Null key ceilings follow the operator's default: read them with `effectiveEmailKeyLimits`, the retention with `effectiveEmailRetention`. `guard*Percent`: EM-260. `linkDomain` counts only once `linkDomainVerifiedAt` is set. `releasedHoldLabel`: mail leaves while `INLET_EMAIL_HOLD` is unset or equal to it |
| `emailDatabaseMemberships` | As for the other types |
| `emailDatabaseRemovals` | Deleted databases still to empty. Piece 11 deletes the event store's rows of `databaseKey`, then the record |
| `emailPendingErasures` | Contacts whose rows leave the event store: `erasure`, or `withdrawal` for individual opens and clicks. Rows recorded before `createdAt` are concerned |
| `emailContacts` | `address` and `addressNormalized` are `address` and `key` of `normalizeAddress`. `addressHash`: EM-057's. A lookup in `formerAddressHashes` must repeat `former_address_hashes <> '{}'` to use its index. By last message: `order by last_message_at desc nulls last, id desc`. Counting a million for EM-007 takes a tenth of a second or more: not on every upsert |
| `emailContactTags` | `tagNormalized` is `tagKey(tag)`; `emailDatabaseId` is for listing tags |
| `emailAttributeKeys` | At most 500 keys, with `attributeType` of what was seen |
| `emailLists` | `name` and `description` are in the default language, `translations` the others. `confirmationDraft` and `confirmationVersionId` null: Inlet's own words. `alsoSubscribeTo`: list IDs |
| `emailSubscriptions` | `since`: when it entered its state. `reconfirmationAt`: EM-032's one in 30 days |
| `emailListDaily` | Gained and lost per list and UTC day, for the Overview; upsert it with every change of a subscription |
| `emailConsentRecords` | Append-only. `listId` null: the tracking choice. State `removed`: the team took the contact off |
| `emailConfirmations` | One row per confirmation asked for; `secretHash` is replaced when a message that waited gets a fresh link |
| `emailSuppressions` | In force while `liftedAt` is null; `order by reason` gives the strongest. A lifted row stays (EM-236) |
| `emailOptOuts` | `subject` is a list ID or a suppression reason. Leaving everything is `unsubscribed_all` |
| `emailImports` | `fileKey`, `refusalsKey`: object storage, null once deleted. `processedLines`: where a restart goes on |
| `emailSegments` | `definition`: piece 6 types it |
| `emailMedia`, `emailBrands` | `publicKey` is the address `/m/{key}`. A brand's logo and icon are media, set null when deleted |
| `emailTemplates`, `emailTemplateVersions` | `draft` and `content` are `EmailTemplateContent`. A version names its `contentVersionId` |
| `emailContentVersions` | Immutable, never deleted before the database. `compiled[variant][language]`, variant `''` when there is one. `hash` unique per database: insert, on conflict read |
| `emailLinks` | One per link of a version, language and variant; `position` is the index in `template.links`. The ID is what a tracked address carries |
| `emailConnections` | `provider` is text. `providerResources`: what setting up created, named at deletion. `pausedUntil` null while paused: until someone resumes. `usageDay`, `usageCount`: the quota. `eventsRefused`, `eventsUnmatched`: EM-231 and EM-233 ask that both be counted. `suppressionsReadAt`: the daily read of EM-236 |
| `emailSenders` | `sample`: the one of the test connection |
| `emailStreamAssignments` | Three rows a database. Its two references refuse deleting a connection or a sender in use |
| `emailDomains` | `pausedAt`: the pause of a domain, apart from its verification |
| `emailWarmups` | `volumes` computed at the start; `day` is an index from 1, `daySent` counts every stream; one open per domain |
| `emailIncidents` | One open per database, kind and `subject` |
| `emailMessages` | The queue and the log. `priority` 0 critical, 1 transactional, 2 service, 3 marketing. `notBefore` is always set and decides when it may leave; `scheduledAt` is what was asked. `waitReason` `automatic_held` with state `pending`: EM-153. `connectionId` set before the attempt binds a diagnostic to its connection. `address` null exactly when `addressRemoved`. Content is in `contentVersionId`, or `inlineContent`; `contentRemovedAt` when it went. Its age is `coalesce(last_attempt_at, state_at)`, since a skipped message was never attempted, and for `storeContent: false` `coalesce(scheduled_at, created_at)`, which a backoff does not move |
| `emailAttachments` | `storageKey` is always the message's own object: copy a media file |
| `emailIdempotencyKeys` | `answer`: returned again as it was |
| `emailSendBatches` | Written before the call. `outcome` null: no answer yet; `resolveAt`: when to act on it. Delete settled ones after some days, or SES makes one a message. `request` holds no address and no contact ID: an erasure does not look there |
| `emailMessageEvents` | Partitioned on `recordedAt`, never set by hand. Without `messageId` for what is counted in total: a click has its link, an opening `contentVersionId`, `language` and `variant`. Delete a message's events with it: the copy reads the rest from the message. `count` above 1: several counted together past 60 a minute. `copiedToEventStore` false until copied, store or not; `copiedToAnalytics` null until Release 11 |
| `emailProviderEvents` | Key `(connectionId, eventId)`. The row goes after seven days, matched or not, or the table grows by a row an event; an erasure empties `payload` sooner |
| `emailCounters` | One row per sending, step, wave, variant, day, stream, test or not, and `dimension` with its `value`. Sum one dimension, never two. Upsert in primary-key order, or two workers deadlock |
| `emailRecipients` | EM-142's fact, for issues, campaigns and flow steps only |
| `emailKeyReach` | The different people a key reached in a UTC day, by `purpose`: insert, then count. `automatic` is a limit of the database, so count distinct `addressHash` over its keys, and on conflict set `reachedAt`, or a person reached again in another hour is missing from that hour |
| `emailActivity` | Through `recordEmailActivity` only |
| `emailWebhookEndpoints`, `emailWebhookDeliveries` | The delivery's `id` is the `Inlet-Webhook-Id`. `contactId` and `addressHash` let an erasure find it: set both, the second for an address that is no contact or whose contact goes |

- **The four large tables** (`emailMessages`, `emailMessageEvents`, `emailSendBatches`,
  `emailProviderEvents`) have no foreign key. A transaction that inserts into one first locks the
  database: `select … from email_databases where id = … for key share`, which answers nothing once it
  is deleted. Whoever deletes messages deletes their attachments and queues the files.
- **They hold rows of databases that are gone**, for minutes. Whatever reads one without having read the
  database joins `email_databases`: above all the claim, the batches due in `resolveAt`, the provider
  events due and the copy to the event store. Otherwise a deleted database sends once more.
- **Placeholders** typed `unknown`: `segments.definition`, `imports.mapping`, `connections.capabilities`,
  `sendBatches.request`, `providerEvents.payload`. The piece that writes one types it there.

**Functions** (`apps/api/src/services/email/`)

- `databases.ts`: `createEmailDatabase`, `updateEmailDatabase(ctx, id, principal, patch)`,
  `effectiveEmailRetention(database, limits)`, `effectiveEmailKeyLimits(database, limits)`,
  `emailDeletionImpact`, `deleteEmailDatabase`, `TEST_MAIL_DOMAIN`.
- `activity.ts`: `recordEmailActivity(tx, {databaseId, kind, principal | null, subjectId?, details?})`
  answers the entry's ID. Add your kinds to `EMAIL_ACTIVITY_KINDS`, and to the list in `docs/API.md`.
- `sendings.ts`: `emailSendingsInProgress(db, databaseIds)` and `assertNoEmailSendingInProgress`.
  Release 11 changes the first and nothing else.
- `removals.ts`: `recordEmailRemoval(tx, databaseIds)` queues every storage key of the databases: a
  new column holding one is added there. `runEmailRemovals(ctx)` empties the large tables, each in the order of its index that starts with the
  database (`LARGE_TABLES`).
- `partitions.ts`: `ensureEventPartitions(db, now)`, `eventPartitionName(month)`.
- `worker.ts`: `startEmailWorker(ctx)` runs `passes` on timers, wired in `server.ts` with its shutdown.
  Add a pass there.

**Secrets** (FD-035). `services/secrets.ts`: `sealSecret(ctx, column, rowId, secret)` gives what to store,
`openSecret(ctx, column, rowId, stored)` the secret; `column` is a key of `SECRET_COLUMNS`
(`connectionCredential`, `connectionSigningSecret`, `webhookSecret`, `webhookPreviousSecret`), where a new
column is added so that a rotation reaches it. The row's ID and the column are authenticated: create the ID before
sealing, and to move a secret to another column (a rotated webhook secret) open it and seal it again.
`secretHint(secret)` in `lib/secrets.ts` is all an answer carries. `openSecret` throws
`SecretUnreadableError` when no key opens it: a connection shows as failing. Tests pass
`INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]` to `createHarness`.

**Logs.** `serializeError` (`app.ts`) prints a failed query without its values, in routes and workers, as
long as the error is logged under the key `err`. Nothing else may put an address in a log line.

**Access** (`services/access.ts`): `requireEmailDatabase(db, principal, id, role)`,
`emailDatabaseRoleOf`, `listAccessibleEmailDatabaseIds`. Start each route with
`requireManagementPrincipal`, which refuses a publishable key. What 7.2 withholds from a key whatever
its role answers `insufficient_scope`: "Only a signed-in Admin can …".

**Limits** (`ctx.env.limits`, all `email*`): declared and documented; each piece enforces its own.
Declared for Releases 11 and 12: `emailNewslettersMax`, `emailActiveFlowsMax`,
`emailPublicSubscribePerMinute`. The five connections and the confirmation limits are fixed by the PRD
and are no operator limits. Error codes of 7.3 are all in `ERROR_STATUS`.

**MCP**: `apps/mcp/src/email-tools.ts`, `registerEmailTools(server, client)`; call your own register
function from it, and reuse `json`, `guard` and `emailDatabaseId`. A tool is an email tool by the word
`email` or `newsletter` in its name (`email-listing.ts`), which decides whether it is listed. Update the
count in `docs/MCP.md` and `README.md`.

**Web**: `apps/web/src/pages/email-database.tsx`. Add a group to `TABS` before Settings, and render it;
the first one is where the page opens, so `e2e/ui/email.spec.ts` and `navigation.spec.ts` then open
Settings themselves. Panels of Settings go into its `panels`. `useUpdate` and `Problem` are there to reuse.
Query keys `['email-database', id]`, `['email-databases', projectId]`. The accent is `--email`, by
`AppShell module="email"`.

**Left for later pieces**
- The deletion dialog tells people to export suppressions and opt-outs first; the link to that export
  comes with piece 6 or 13.
- What is tracked is in the API and not yet in the interface (piece 15, Tracking and consent).
- Slack: settings and a test message exist, no kind is announced yet. Piece 12 adds the kinds to
  `deliveryKindEnum` and their source columns to `notification_deliveries` (FD-006: the activity entry or
  the incident), each with a cascade.
- The activity has a route and a tool, and no screen (piece 15 or 16).

### From piece 3

`docs/DECISIONS.md` 37.3 has the reasons. One column added: `email_consent_records.via_list_id` (EM-036).

**The rules of every write about people** (`services/email/contacts-transaction.ts`). Run it in
`contactTransaction(ctx, work)`, which runs again after a lost race, so `work` must do nothing outside the
transaction; `countDay` throws in any other. **Locks go in one order**, or two writers deadlock and each loses
a second:

1. one address (`lockAddress`), when it may have no contact yet. One address a transaction: a file, or a batch of
   provider events, is one transaction an address, in no matter which order;
2. the contacts' rows, in one statement ordered by ID (`lockHolders` does it), before anything of theirs, their
   suppressions included. The functions below that take a `contact` expect its row locked;
3. rows of messages, of the contact held: a worker that holds messages first and then takes a contact is the
   other way round. Let it commit between the two, as the claim does;
4. figures that many people share, last and in the order of their keys: `email_list_daily` is written so by
   `contactTransaction` itself, and `email_counters` must be too.

A deletion of a list or of the database runs against that order, and the retry settles it. What deletes the
database during a write answers `email_database_not_found`.

`test/integration/email-consent-model.test.ts` plays random sequences against a small model of the rules. A piece
that adds a way to subscribe, to leave or to suppress adds it there as a step (`INLET_MODEL_SEQUENCES=500` for more).

**May this be sent?** (`suppressions.ts`)

- `refusalsFor(db, database, recipients)`: for messages at hand, in their order, one query; null means yes.
  `Recipient` is four columns of a message and `addressNormalized`. This is the check of EM-054 and EM-228, for one
  or for a batch. Marketing and service are judged on the contact's present address. A message whose address
  was removed answers `contact_deleted`.
- `refusalSql({databaseId, addressHash, contactId, pausedUntil, stream, critical, listId})`: the same as an SQL
  expression over your rows, null when it may leave, for a segment, an audience or an insert that stages.
  `readRefusal(code)` turns it into `{reason, suppression?}`; `reason` is `state_reason` of EM-091. The frequency
  cap and quiet hours (Release 11) are added in it.
- `addressHash(database, {key})`: the only place that computes EM-057's hash.
- `suppressAddress(tx, database, {address, reason, source, note?, messageId?, connectionId?, actor?, enteredAt?})`:
  bounces and complaints (piece 5), a provider's list (7 to 9), a CSV (6). It keeps the hash
  alone of an address known by nothing else (EM-057), and answers whether it was new. **Always pass `enteredAt`
  for an entry read from a provider's list**: without it, a daily read would bring back what an Admin lifted.
  Lifting a reason known by its hash alone leaves no trace of the lift, so there the provider's own entry has to be
  removed with it, or the next read adds it again.
  It does not take `unsubscribed_all`, which ends subscriptions too: that is `recordLeftEverything(tx, database,
  address, proof, note?)` in `subscriptions.ts`, for a CSV or an import (6). **A complaint on a message
  of a list** also calls `personLeaves` with the source `complaint`.
- `lockHolders(tx, databaseId, hash, alsoId?)`: the contact an address belongs to, or belonged to.
- `likePattern`, `writeCursor`, `readCursor`: for other lists of people. Keep the time in a cursor as PostgreSQL's text.

**Subscriptions** (`subscriptions.ts`)

- `subscriptionListeners`: add a function to it to hear of every change in its transaction, with `from`, `to`,
  the `proof` (whose `actor.credentialId` is the key that caused it, EM-153) and `many` (EM-024: start no welcome
  and no flow). Webhooks (12) send `subscription.ended` when `from` was not null: an address that takes back its
  opt-outs goes from null to `unsubscribed`.
- `subscribe(tx, {database, contact, list, proof, consent?, askAgain?, many?})`: everyone but the person. It
  throws `contact_unsubscribed`, `recipient_suppressed`, or `validation_failed` for a consent not stated. A
  subscribe form passes `askAgain: true`.
- For the public pages (10): `personJoins` (confirming, joining, undoing; pass `alone: true` for an undo and in the
  preference centre, where nothing else may change, EM-040), `personLeaves`, `leaveEverything`
  (answers the lists it ended, for an undo), and `leaveByLink(tx, database, {contactId, addressHash, listId}, proof)`,
  which does all of EM-042 but the token. A `Proof` holds the wording, the page and the reason (EM-044).
- `chooseTracking(tx, contact, choice, proof)` in `consent.ts`.

**For piece 10 to fill**

- `requestConfirmation` (`subscriptions-confirmation.ts`): the row, the message and the limits of EM-032 and
  EM-035. It does nothing yet, so `askAgain` may be repeated at will and a `pending` contact waits. `returning`
  says the person had left. Its caller checked the suppressions.
- `forgetIndividualTracking` (`consent.ts`), called when a `granted` is withdrawn.
- Deleting a `pending` subscription after 30 days, with the contact a form created (EM-035): a pass of the worker,
  through `subscriptionChanged` with `to: null`.
- **A link sent to a former address may leave, and must not join.** Whoever reads that mailbox now may be somebody
  else. Compare the hash in the token with the contact's `addressHash` before `personJoins` or `chooseTracking`.
- Before it confirms, the page must find the subscription still `pending` or the confirmation `returning`: a
  team may have taken the contact off meanwhile. A change of address deletes the unused confirmations and cancels
  the confirmation messages still queued.

**Contacts** (`contacts.ts`, `contacts-read.ts`)

- An import (6) calls `writeContact(tx, ctx, database, input, {proof, many: true})` for each line, `input` parsed by
  `contactUpsertSchema`, `proof` with the source `import`, `importId` and the stated consent in `placement` and in
  each subscription's `consent`. 1,000 lines take one to two seconds, a transaction each.
- `contactFilterSchema` and `contactsMatching(db, databaseId, filter)`: the condition over `email_contacts` of the
  list, for a bulk action or an export of what a filter matches. A segment joins it here.
- `removeContact(tx, contact)`, then `contactsRemoved(databaseId, n)`: deletion, in bulk too. It writes `skipped`
  and `canceled` states itself (as does a change of address), on messages `pending` or `queued`: **piece 5 replaces
  those statements by its own in `states.ts`**, with the counters. A message in `sending` loses its address and its
  content like the others: the worker must take an address that is null for `contact_deleted`.
- `contactTimeline`: a source added to its `union all` appears on the timeline (custom events in Release 11,
  flow steps in 12). `readContact` is the page of a contact.
- Not deleted with a contact: its webhook deliveries (EM-021 does not name them), which go with their log.

**Lists** (`lists.ts`): `findList(db, databaseId, idOrKey)`. `listUses` is the seam of `list_in_use`: Release 11
changes it alone, as `emailSendingsInProgress`.

**Routes and tools.** Whatever names an address is a `POST` with a body, searches and cursors included.
`contactRefSchema` names a contact in a body. MCP: `email-people-tools.ts`; `data()` puts the notice of EM-156
before an answer.

### From piece 4

`docs/DECISIONS.md` 37.4 has the reasons. The column `email_senders.show_postal_address` is gone: every message
shows the address when there is one (EM-077, EM-245).

**Content** (`apps/api/src/services/email/content.ts`): everything between the pure compiler and a database.

- `contentInputSchema`: content in a request, `markdown` accepted in place of `blocks`. Then
  `stampContent(next, before)` on every save. Give the route `bodyLimit: CONTENT_BODY_LIMIT`.
  `contentBodySchema`, `contentSchemaOut`, `presentContent(content, 'markdown')` and `checksSchema` in
  `routes/email/content.ts` are the shapes of routes.
- `checkEmailContent(ctx, db, database, content, {kind, senderId?, brandId?, values?})`: the content rows of
  pre-flight with the database's attributes, lists, images, sender and brand. Piece 5 adds its rows to `checks`.
- `compileContext(…)`: what `compileContent` needs, for inline content. It refuses unknown attributes; drop
  `attributes` and `lists` from it to accept them (EM-070's inline content).
- **`freezeContent(ctx, tx, database, {sendingKind, sendingId, kind, content, senderId?, brandId?, values?, tracking?})`**
  answers the ID of a content version, with its `email_links`, or throws `content_invalid`. Idempotent. The
  one way to write `email_content_versions`: a confirmation message (piece 10) passes `sendingKind` and `kind`
  `confirmation` and its list's ID. It has no variants: Release 11 adds them to its input. A transaction that
  locks anything else first takes `lockEmailDatabase(tx, databaseId)` (`databases.ts`) before it: the deletion of
  the database locks it first, and the other order ends in a deadlock. `findTemplate(…, true)` does it.
- `contentInvalid(message, problems, language?)`: the error, for what `renderTemplate` refuses too.
- `readContactValues(db, databaseId, contactId)` and `contactTemplateValues(contact)`: a contact's fields by
  tag. **For piece 5 to unify** with its own reading of contacts, in bulk.
- `previewContent`: `renderTemplate` with inert links (EM-092). The log (EM-092's page) must do as it does.

**Templates** (`services/email/templates.ts`)

- The key changes at once when it is saved, not when the template is published, and requests that use the old one
  are then refused. The interface (piece 16) saves it on purpose and does not autosave it.
- `findTemplate(db, databaseId, idOrKey)`, then `findTemplateVersion(db, template, number?)` gives
  `{version, frozen}`: the content with its declared `values`, and the content version. Without a number, the
  published one, or `not_found` naming the key when there is none.
- **The transactional route** (piece 5): check the request's values against `version.content.values` (required,
  type), send from `frozen.id`, and set `email_templates.last_used_at`, which the deletion quotes. When the
  request names another sender than the default, call `freezeContent` with `version.content.content`, the
  sender, `sendingKind: 'transactional'`, the template's ID and `templateCompile(purpose, version.content)`:
  the same pair answers the same row afterwards. Refuse a template whose purpose is not `transactional`.
- A template that asks to be counted has `trackClicks` or `trackOpens` at `total` in its content version.
- A sender's change shows as `updateAvailable` on templates by itself. Deleting the default sender of a stream
  is refused by its foreign key.
- Release 12: a flow that uses a template refuses its deletion, in `deleteTemplate`.

**Brands** (`brands.ts`): `loadBrand(ctx, db, database, named, ofSender)`, which `compileContext` calls. A brand named
and gone is `not_found`; a sender's gone meanwhile is the default look.

**Media** (`media.ts`, `media-images.ts`): `uploadMedia`, `processMedia(bytes)`. An attachment taken from the
library is copied to a key of its own. `usesOf` lists what may show a file: something new that holds
content, such as an issue, is added there. It calls a file sent when what a content version was frozen for has a
message or a row in `email_counters`: piece 5 counts under the template's ID, which stays when the messages go.

**A null character** in an ID, a search or a cursor is answered `400 validation_failed` on every route, by the error
handler. Text that is stored still goes through `sanitizeText`, which removes it.

**Public addresses**: `emailPublicUrl(ctx, database, path)` (`public-url.ts`). Build every public address of
an email database with it. It uses the link domain once `linkDomainVerifiedAt` is set, so piece 9 only sets
that, and its proxy must forward `/m/`. Addresses already written in a content keep their host.

**The interface** (piece 16): say beside the button that a file added is public. Autosave with `PATCH
…/templates/{id}` and the `revision` of the last answer. Show `html` in `<iframe sandbox srcdoc>`; loading the
images of a preview is a request to whatever host they are on.

**Left out**: the newsletter of a template (Release 11), the survey starter (Release 12), a preview of a brand
not saved yet, starters in the other fourteen languages. Publishing a template writes no activity entry,
since EM-120 does not list it: the version has its author and its time.
