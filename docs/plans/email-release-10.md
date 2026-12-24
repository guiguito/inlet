# Release 10 (Email): implementation plan and handoff

**Status: built and verified, December 23 and 24, 2026, on the branch `email-release-10`.** What only a
person or a live provider can show is in section 10 of `email-release-10-acceptance.md`. This file is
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
| `apps/api/src/db/schema-email.ts` | Every email table, re-exported by `schema.ts`. The one baseline migration is regenerated, never added to. The deployment of the release before is upgraded in place, once (DECISIONS 37.20) |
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
| 5 | Delivery core | Adapter contract and its suite, registry, test adapter; connections, streams, senders; content versions; the queue, attempts, batches, outcomes, pacing; provider events and states; counters; the transactional route, idempotency, attachments, ceilings; the log; test messages; pre-flight; MCP | 3, 4 | verified |
| 6 | Segments, bulk, import, export | Definitions, SQL, preview, engagement rules; bulk actions; CSV import with mapping and statuses; streamed exports; MCP | 3 | verified |
| 7 | Amazon SES | The adapter, its events through SQS, set-up, domains, suppression list, checks; live test | 5 | verified |
| 8 | Resend | The adapter, batches and keys, signed webhooks, domains, suppressions, missed events; live test | 5 | verified |
| 9 | Domains and link domain | Domain routes and checks, public DNS, inspector, link domain, incidents, the pause of EM-264 as amended (a refusal that names authentication never stops transactional mail), provider suppression import; MCP | 5 | verified |
| 10 | Public pages and tracking | Unsubscribe, preference centre, confirmation and its editable message; tracked links and opens, machines, withdrawal; key sending for confirmations in bulk | 5 | verified |
| 11 | Reports and reputation | Report by template and label, Overview, guard on the transactional stream, score, ledger, warm-up, the event-store copy; MCP | 5, 9, 10 | verified |
| 12 | Webhooks and notifications | FD-034 with its worker; the Slack kinds of EM-123 that Release 10 raises; MCP | 5 | verified |
| 13 | Retention, erasure, restore | EM-140 to EM-146, FD-033 with an address, `INLET_EMAIL_HOLD` | 3, 5, 10, 11, 12 | verified |
| 14 | Interface: People | Contacts, a contact, Lists, Segments, Suppressions, imports | 3, 6 | verified |
| 15 | Interface: Delivery and Settings | Health, Connections, Domains and senders, Sending limits; Tracking, Keys and agents, Webhooks; the restore release | 7 to 13 | verified |
| 16 | Interface: Messages | Overview, Transactional, the block editor, a list's confirmation message, Templates and media, Log; the link from an analytics profile to its contact (hub 8.1) | 4, 5, 11 | verified |
| 17 | Full verification | Every acceptance criterion against the running product, load and kill tests, Docker, live providers, the documentation, PRD status | all | verified: 17a the loose ends, 17b the criteria (`email-release-10-acceptance.md`), 17d the tools, 17c the running product |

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
| `emailConfirmations` | One row per confirmation asked for; `expiresAt` moves when its message leaves |
| `emailSuppressions` | In force while `liftedAt` is null; `order by reason` gives the strongest. A lifted row stays (EM-236) |
| `emailOptOuts` | `subject` is a list ID or a suppression reason. Leaving everything is `unsubscribed_all` |
| `emailImports` | `fileKey`: object storage, null once deleted. `processedLines`: where a restart goes on |
| `emailImportProblems` | By line of the file, without what the line holds; deleted with the file |
| `emailSegments` | `definition`: `SegmentDefinition`, checked again at each use |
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
| `emailConfirmationsSent` | EM-035's limits for an address whose contact is gone: its keyed hash and when a confirmation left. Written by `forgetRecipient`, for a day |
| `emailActivity` | Through `recordEmailActivity` only |
| `emailWebhookEndpoints`, `emailWebhookDeliveries` | The delivery's `id` is the `Inlet-Webhook-Id`. `addressHash` lets an erasure find it. No foreign key: `forgetOldDeliveries` empties what has no endpoint |

- **The four large tables** (`emailMessages`, `emailMessageEvents`, `emailSendBatches`,
  `emailProviderEvents`) have no foreign key. A transaction that inserts into one first locks the
  database: `select … from email_databases where id = … for key share`, which answers nothing once it
  is deleted. Whoever deletes messages deletes their attachments and queues the files.
- **They hold rows of databases that are gone**, for minutes. Whatever reads one without having read the
  database joins `email_databases`: above all the claim, the batches due in `resolveAt`, the provider
  events due and the copy to the event store. Otherwise a deleted database sends once more.
- **Placeholders** typed `unknown`: `connections.capabilities`,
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
- `contactFilterSchema` and `contactsMatching(ctx, db, database, filter, now?)`: the condition over `email_contacts` of the
  list, for a bulk action or an export of what a filter matches, a segment included. Read it in `boundedRead`.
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

### From piece 5

`docs/DECISIONS.md` 37.5 has the reasons. Schema: `email_messages.send_alone` and `repeated_at`, the index `email_messages_bound_idx`;
the types of `connections.capabilities`, `messages.inline_content` and `send_batches.request`. Everything is in `apps/api/src/services/email/`.

**An adapter (pieces 7 and 8)**

- Implement `ProviderAdapter` and `ProviderClient` of `providers/contract.ts` in one module, and add it to `adapters` in
  `providers/registry.ts`. Nothing else names a provider: `email-adapters.test.ts` looks for the names.
- `form(env)` describes the settings; what is `store: 'credential'` or `'signingSecret'` is encrypted. `connect(account)` answers a client,
  kept until the connection changes; `close()` ends what it holds.
- `send(messages, {idempotencyKey, signal})` answers one `SendResult` for each message, in order, and never throws for what a provider
  says. No answer, or a connection cut after the request left, is `unknown`; `unreachable` is only for what surely did not leave.
- `checkConnection()` answers capabilities. A quota is `rolling` or by UTC day. `assumed` is what holds before the first check.
- Events by webhook: `readEvents(request)` checks the signature over the raw bytes and answers `ReceivedEvent[]`, or null when it
  proves nothing. By queue: `pullEvents`, whose `done()` is called once they are stored, so delete them from the queue there. What was missed:
  `missedEvents(since)`. `interpretEvent` then reads one; unknown types are `informational`.
- For a quota of any 24 hours, `checkConnection` must answer `usage`: nothing else tells the queue that some of it is free again.
  Answer `rejected`, `retry` and `pause` only for what the provider did not count, since the queue takes those off its own figure.
- Our reference is in `OutgoingMessage.reference`: send it as a tag or a header and answer it in events, which finds messages whose
  answer was lost. Build From and Reply-To with `mailbox` and every other header with `headerText` (`providers/headers.ts`).
- Throw `ProviderRefusal` from set-up and domain operations: its words reach the person as `provider_refused`.
- Test: `adapterContract('name', () => fixture)` of `test/setup/adapter-contract.ts`, with a local fake of the provider's HTTP API whose
  `situations` play each outcome and `events` are real payloads. See `test/unit/email-adapters.test.ts`.

**Sending** (`queue.ts`, `states.ts`, `delivery.ts`)

- `queueMessage(ctx, tx, database, NewMessage)` is the only way into the queue. It answers `{id, state, refusal}`; call
  `nudgeDelivery(ctx)` after the commit. Piece 10 uses it for confirmations: pass the content version of `freezeContent` and the address
  of the confirmation in `values.confirm_url`.
- Never write `email_messages.state`. `changeMessages(tx, ids, decide)` locks in order, writes and counts; `createMessage` inserts.
  `lockMessages` and `writeMessages` are its two halves. `cancelation(message, reason)` is the patch that cancels, or null when it is too late.
  A `skipped` or `canceled` for a message that may have left is written as `unknown`: read the state answered, not the one asked for.
- `figuresOf` (`counters.ts`) is the list of figures. To count something new, add it there with its column.
- `removeContent(tx, ids)` deletes content, values and attachment rows (piece 13). `INLET_EMAIL_HOLD` belongs in `dueLanesSql` of
  `delivery.ts`, which decides what may leave, **and in `resolveDueBatches` of `doubtful.ts`**, which sends batches in doubt again beside it.
  Delete old rows of `email_send_batches` by their age and `resolve_at is null`, not by `outcome`: a batch whose messages were all
  settled by events before its answer was written keeps a null one.
- `renderOutgoing` (`outgoing.ts`) is the only render of a message that leaves. Piece 10 replaces links by tracked ones there, from
  what `counting` keeps: a repeat must give the same bytes, so what it depends on goes into `EmailBatchRequest`. The subject for the
  log is `shownSubject`, with the links of Inlet's own made inert: a new one goes into `MERGE_TAGS` with `link: true`, `confirm_url` included.
- Lock order: database (`key share`), address, contacts, connection (`no key update`), messages by ID, counters by key.

**Events and tracking** (`provider-events.ts`, `states.ts`)

- `afterEvent(message, evidence)` takes openings, clicks and unsubscribes as well: piece 10 passes them to it inside `changeMessages`, then
  writes `recordMessageEvents`.
- `recordMessageEvents` is the one place where message events are written. Outbound webhooks come from `writeMessages` (piece 12).

**Public links** (`public-tokens.ts`): `writeLinkToken`, `databaseOfLinkToken`, `readLinkToken`, `linkPath`. Piece 10 reads the database a token
names, then the token with that database. Words from outside that may quote a link go through `withoutLinkTokens` before they are stored: a
path of another form is added there. A token with `test: true` shows the page and changes nothing. The paths are `/e/u/`, `/e/p/` and
`/e/c/`; a confirmation uses its own stored secret (EM-035).

**Connections and domains** (`connections.ts`, `connection-state.ts`)

- `clientOf(ctx, connection)` (`provider-clients.ts`) is the client of a connection; pass `callSignal()` to every call.
- **Piece 9**: when a domain is verified, write its row, then `resumeDomain(tx, {databaseId, connectionId, name})`, which lets its
  messages leave and closes the incident. Streams, senders and the pre-flight read `state = 'verified'` in
  `email_domains`; the pre-flight also reads `dnsFindings.dmarc === 'missing'`. An hour after a pause one message tries the domain, and
  the provider taking it ends the pause: for a refusal that names authentication, which comes from receivers, that proves nothing, so
  a check of the records should decide there. A sender on a real connection cannot be created before its domain has a row.
- **Piece 12**: each function of `notices.ts` answers true when an incident opened or closed: send the notification there, in the same
  transaction.

**Content** (`preflight.ts`, `test-messages.ts`): `preflight(ctx, database, {content, kind, …})`, with `recipients` when the number is
known. `sendTest` and `sendDiagnostic` know nothing of templates beyond reading a draft.

**Tests**: `test/setup/mail.ts` prepares a database on the fake provider of `fake-provider.ts`, whose answers and events a test chooses.
`new Delivery(ctx)` with `drain()` sends without a clock. `email-delivery-kill.test.ts` takes 40 seconds.
`email-delivery-model.test.ts` plays random histories against a provider and a transition table of its own (`INLET_MODEL_SEQUENCES=500
INLET_MODEL_SEED=7` for more): a new way for a message to leave, to be refused or to be settled is added there as an act.
`INLET_LOAD=1 npx vitest run test/load` in `apps/api` measures the budgets of 9.3; it is not part of any suite.

**The interface** (pieces 15 and 16): build the form of a provider from `GET …/providers`. `waitingFor` says why a message is
`queued`, and `reasons` why a connection does not send. `POST …/setup-events` without `create` answers what would be created, to be shown
before it is.

**Left out**: EM-153, since nothing automatic sends in Release 10 before piece 10's confirmations; `email_recipients`, which only
audiences write (Release 11); the comparison of two connections on one provider account, which piece 7 added.

### From piece 6

`docs/DECISIONS.md` 37.6 has the reasons. Schema: `email_messages.last_opened_at`, `last_clicked_at` and three partial indexes;
`email_imports.separator` and `records`, without `refusals_key`; the table `email_import_problems`.

**Segments** (`@inlet/shared/email`, `segments.ts`; `services/email/segment-sql.ts`, `segments.ts`)

- `segmentDefinitionSchema`, `readSegment(input)` answers a definition or problems with paths, `SEGMENT_FIELDS`, `SEGMENT_LIMITS`,
  `SEGMENT_REFERENCE` (the words of the API document and of MCP). Browser-safe: the editor (piece 14) validates with `readSegment`,
  and gets what only the server knows from `segment_invalid`, whose `details[].path` is the same path.
- `checkSegment(db, limits, database, input)`: the definition in canonical form, or `segment_invalid`. Then
  `segmentSql(definition, {databaseId, now})` is a condition over `email_contacts`, joined by `and` to whatever else an audience
  asks (`refusalSql` for who may receive it). `savedSegmentSql(db, limits, database, segmentId, now)` does both for a saved one.
  Pass the same `now` to every read of one staging. Never store the SQL, and never skip the check. A sending whose number a person confirmed
  (EM-151) must go to the definition they confirmed: a segment can be edited between two reads, which `meaningOf` in `bulk.ts` guards.
- `boundedRead(ctx, read, timeoutMs?)`: a transaction whose statements stop after 20 seconds. Staging an audience in the
  background (Release 11) needs a longer time, not none.
- **Release 11**: push a counter of the issues and campaigns that use a segment to `segmentUseCounters`; change
  `sendingExists`; write `email_recipients.list_id` for every marketing sending, since a null one is read as service; write no
  recipient for a message on a test connection (EM-202). `reached_goal` reads `email_messages.goal_reached_at`: give it a partial
  index as `email_messages_clicked_idx` when goals exist.
- **Release 12**: a signal rule is a variant of `segmentRuleSchema` and an entry of `FIELDS`; the type of `FIELDS` asks for it.
- **For piece 10**: with each opening or click tracked individually that is a person's, and not a machine's, set `last_opened_at` or
  `last_clicked_at` beside the first. `forgetIndividualTracking` clears the four and sets `tracked_individually` to false, or
  somebody who agrees again later reads as "did not click" of messages whose clicks were deleted.

**Many contacts** (`bulk.ts`): `bulkEdit(ctx, database, principal, input)`, `bulkSchema`. The interface asks for the number, shows
it, repeats it as `confirmContactCount`, then follows `nextCursor` with the same body and shows `changed + unchanged + refused` of
`contacts`. Keep the cursor while the page is open; a run left half-way has `finished: false` in the activity. A lost answer is asked for
again with the same cursor. When it is refused with `validation_failed`, the segment or the list has changed: count again.

- **For piece 10**: `sendConfirmations` in a bulk action and in the start of an import is refused by `refuseConfirmations`
  (`imports.ts`). Asking for them is a sending to many: `assertMaySendToMany` and the exact number.
- `changeContact(tx, database, contact, {tags?, subscriptions?}, {proof, many})` in `contacts.ts`: for a contact whose row is held.
- `subscribe` and `personLeaves` take `since`, and `subscribe` `alone`, for what a file says.

**Imports** (`imports.ts`, `import-map.ts`, `import-csv.ts`, `import-cells.ts`)

- `uploadImport`, `readImport` (with `preview` while it waits), `startImport`, `listImports`, `listImportProblems`; the worker's
  passes `runImports` and `expireImportFiles`. A provider's suppression list is not a file: call `suppressAddress`.
- **The interface** sends what is pasted as a file too, by a `Blob` in multipart: JSON is for texts under 10 MB. Show the first rows,
  `proposed` as the choice made for each column, `samples` to help (cut at 300 characters), `problems` of the upload, and poll the import
  while it is `running`: `processed` of `records` (the header is one of them). For a `status` column show its `samples` and what each means:
  a start is refused at `statuses` when none is known. When everybody in the file is to be subscribed and a column that is not read might
  say who left, such as a date, say so before the start.
- **For piece 13**: the file of an import holds addresses until `files_deleted_at`; an erasure looks for the address in those, and
  deletes a file that has it: `file_key` null and `files_deleted_at` set in one update of the row, with `enqueuePurge`. An import that runs
  stops at its next line and is `failed` a minute later. The problems hold no address.
- `Storage.openPending(key, contentType)`: an object written as it comes, with 8 MB in memory at most. A lifecycle rule drops the parts of
  one that never ended.
- `test/integration/email-consent-model.test.ts` plays imports and bulk actions too.

**Exports** (`exports.ts`): `exportFile`, `exportPage`, `exportContact`. To export something else, add an `Export` to `exportOf`:
how to read a page, and the columns. `jsonText` and `csvText` write it. A report (11) joins them; the custom events of Release 11 and
flow positions of Release 12 join `exportContact`. `neutralCell` for every CSV cell somebody outside may have written. A column that is not to be
imported has a dot in its name, or an attribute of the same name is overwritten. Erasing or
adding a field of a contact: add it to `contactsExport`, to `import-map.ts` and to the test that compares the whole database.

**Left out**: stopping an import that runs (the PRD asks for none, and what it wrote stays anyway); undoing one, for which the
`tags` given at its start find its contacts; several imports at once, which wait for each other; scanning a CSV for malware, since
it is read as text and never served.

### From piece 7

`docs/DECISIONS.md` 37.7 has the reasons. `providers/ses.ts` and its neighbours; `createSesAdapter({endpoint})` is for tests, with
`test/setup/fake-ses.ts`, a fake of SES, SQS and SNS for the real SDK. No table changed.

- **Contract, all additions optional.** `SendOptions.record` (the last check's record), `PulledEvents.refused`, `Capabilities.account`,
  `DomainOperations.setReturnPath`, `policy` in each entry of a form's `permissions`, and a second argument of `connect`, the environment.
  `pullEvents` may answer no event and still have something to forget: `done()` is always called. The second argument of `setUpEvents.run` is told of each
  thing as it is created, so that a set-up refused half-way is named when the connection goes.
- **Bounces** (any provider). `bounceClassOf` (`provider-events.ts`) calls soft an undetermined bounce whose words hold an SMTP status: put the status in
  `diagnostic`. One that stays `undetermined` says nothing, and a delivery, an opening or a click takes it back: `bounced` then becomes `delivered`, `bounced_at` and
  `bounce_class` are null again, and its row of `email_message_events` becomes `informational` with `copied_to_event_store` false.
  **Piece 11**: a row may therefore be copied twice with another type, and the last one counts. **Piece 12**: a webhook that said `bounced` may be followed by `delivered`.
- **Piece 9**: `domains.list` answers names and states without records, since SES takes one call a second: call `read` for the one that is
  chosen, and give `list` and `suppressions.list` a signal longer than ten seconds, a page of 1,000 taking one. `create` brings in a domain the account has.
  Offer a return path with `setReturnPath(domain, 'bounce.' + name)`: SES refuses a host that is not under the domain. It must be used for nothing else.
  `verify` only reads, because SES looks by itself. A domain may be `verified` with a `reason`: show it. SES also sends from `news.example.com` when only
  `example.com` is verified, but `read('news.example.com')` answers null: such a domain has to be added. `remove` needs
  `ses:DeleteEmailIdentity` on every identity of the account: if no screen offers to delete a domain at the provider, drop both from `ses-domains.ts` and `ses.ts`.
- **Piece 9, suppressions**: entries come with `enteredAt`; `remove` answers normally for one that is gone. An event from the account's list
  without a known reason was suppressed as `hard_bounce`: the daily reading says `complaint` when it was one.
- **Piece 15**: `reasons` may hold something while the state is `ready` (`account_shared`): show it as a note. Show the resources and the
  `template` of `setup-events` before creating. The fields `configurationSet` and `queueUrl` are filled in by it. Each feature has its `policy` to copy.
- **Live**: `INLET_TEST_SES_FROM=… npm run test:live -w @inlet/api` (CONTRIBUTING).
- **Left out**: receiving replies (EM-289, Release 12); a dead-letter queue, since what cannot be read is counted and deleted; encryption of
  the topic, which needs a KMS key of the customer that SES may use. The topic keeps nothing, and the queue is encrypted.

### From piece 8

`docs/DECISIONS.md` 37.8 has the reasons. In `apps/api/src/services/email/providers/`: `resend.ts` (form, sending, check), `resend-api.ts` (HTTP),
`resend-events.ts` (signature, meaning, webhook, missed events), `resend-domains.ts` (domains, suppressions).

- **Added to the contract**, all optional: `SendResult.exhausted` (the messages were taken and the account may send no more: the queue
  pauses the connection until then, and one message goes first), `tryOne` on a `pause` whose time is only when to ask again, `tracking.offFor` (the domains
  found without tracking), `ProviderAccount.eventAddress`, the second argument of `checkConnection` (the domains Inlet has on the
  connection) and `DomainOperations.remove`.
- **Piece 9.** Call `checkConnection(ctx, connectionId, {now: true})` after a domain is added or brought in: until a check has read its
  tracking, marketing and service messages from it wait (`waitingFor.reason` is `domain`) and the pre-flight refuses. `domains.list` gives no records and calls a `partially_…` domain `partial`; `domains.read` gives the records and the true state, so read a domain when it is
  chosen. `create` turns tracking off and uses the region of the connection's settings. `remove` deletes it for every application of the account: only on a
  person's explicit request, never when a record of Inlet goes. `suppressions.list` gives pages of a hundred, the newest first, with reason and time.
  It paces itself to two pages a second and gives each call its ten seconds: pass a signal that ends with the worker, not `callSignal()`, and stop
  reading at entries older than the last daily read. `manual` is not imported (EM-236).
  **To decide before the daily read is built**: the list is of the whole team, so it also names people other applications wrote to. Resend refuses
  them here as well, so they belong in the opt-outs. But `suppressAddress` stores the address of anybody it has never heard of, and would show them in
  Suppressions. Proposed: an entry of a provider's list (no `messageId`) that is no contact leaves its hash alone, as `writeSuppression` does for an erased one.
- **Piece 13.** An event about a message that is not in the email database holds no address: `to` is kept only with our reference, and goes
  when that finds no message.
- **Piece 15.** `settings.webhookId` says that Inlet created the webhook; it is no field of the form and is not to be shown as one. `setup-events`
  without `create` answers the address. Without full access show `eventAddress` with the form's `eventAddressHelp`.
- **Tests.** `test/setup/fake-resend.ts` is the HTTP API; `createResendAdapter({origin})` points an adapter at it. `INLET_TEST_RESEND=1 npx vitest run
  test/live/resend.test.ts` in `apps/api` sends seven messages to Resend's test addresses with the key of `.env`.
- **Not proven live**: a webhook that reaches Inlet, creating one, creating or verifying a domain, a key that may only send, and a used-up quota.

### From piece 9

`docs/DECISIONS.md` 37.9 has the reasons. Schema: `email_domains.bulk_paused_at`, `bulk_pause_reason`, `check_interval`; `dns_findings` is a `DomainInspection` or null;
`email_connections.suppressions_next_at`, `suppressions_problem`, `email_databases.link_domain_next_check_at`, `link_domain_problem`. In `apps/api/src/services/email/`:

- **`domain-inspection.ts`**: `inspectDomain({domain, selectors, provider?})`, `statusOf(inspection, check)`, `dnsLookups`. **Piece 11**: the last check is in `email_domains.dns_findings`. For B.1, "without SPF or DKIM passing" is
  `statusOf(…, 'spf')` or `'dkim'` at `fail` or `missing`, "without DMARC" is `'dmarc'` at `missing` or `fail`; `unknown` lowers nothing, and null means that nobody has looked yet.
- **`domains.ts`**: `addDomain`, `checkDomain`, `setReturnPath`, `deleteDomain`, `resumeByPerson`, `listDomains`, `listAccountDomains`, `inspectAnyDomain`; `checkDueDomains` is a pass of the worker.
  Whatever adds an operation to a provider throws `new ProviderRefusal(words, true)` when it is a permission that is missing (EM-244).
- **`connection-state.ts`**: `pauseDomain` and `resumeDomain` are the provider's pause, of every stream; `refusedForAuthentication(tx, domain, recipientDomains)` and `resumeBulk` that of EM-264. `pausedDomains`
  also answers `bulkPaused`, which only the bulk lane reads. **Piece 11 and Release 11**: a refusal for authentication is `failed` with the reason `authentication`, so the guard, which counts bounces, does not see it.
- **`notices.ts`**: `domainProblem(tx, domain, reason, about)`, `domainRecovered(tx, domain, about, endedBy?)`, with `about` in `figures`.
- **`link-domain.ts`** and `public-email/link-domain.ts`: `LINK_PATHS` is what answers on a link domain, and where the interface is never shown on any host. **Release 11 adds `/n/`** there, and in `docs/DEPLOYMENT.md`. `checkDueLinkDomains` is a pass of
  the worker: when a host stops answering, `emailPublicUrl` answers the deployment's own address until it is back (37.9), so never keep what it answers. `readersCanOpen` (`public-url.ts`) says whether readers could open an address. The incident has the kind `domain`
  and `about: 'link_domain'` in its figures, with `meanwhile`, and no connection in its subject.
- **`provider-suppressions.ts`**: `readSuppressionList(ctx, connectionId, signal)`, `readDueSuppressions`, `liftEverywhere`. **Piece 13**: to read a list whole at a release after a restore, set `suppressions_next_at` to null
  and call the first. An erasure leaves `email_opt_outs` as it is. A connection's list may have entries of people who are no contacts: they are hashes from the start.
- **Preflight** takes `recipients` for EM-243: Release 11 passes the size of the audience.
- **Contract**: `DomainOperations.remove` is gone; `DnsRecord.role: 'return_path'`, `SuppressionOperations.list(signal, since?)`, `ProviderForm.domainHelp`, `ProviderRefusal.permission` came.

**Piece 15.** `GET …/domains` has everything the page shows. Two columns of names, whole and relative, each part with its button; `relativeName` null: show the whole name alone. Say "ready for bulk mail" from `readyForBulk`, and "could not be
looked up" when it is null. `howToVerify` replaces the records. A domain "remains at the provider" when deleted. Offer `suggestedReturnPath`. The inspector is `POST …/inspect-domain`. For the link domain show `dnsRecord`, `proxy.paths` and `proxy.note`, `problem` (it stays between checks) with `address`, where links lead meanwhile, and `nextCheckAt`; before
a change that links already sent keep the old host. `choices` empty: say that the operator lists none. After adding a connection say that its suppression list is being read; `suppressionList.problem` says why it is not.
**In Suppressions** (`suppressions.tsx`): `byHashOnly` beside the total, "and N more known by a hash only", without a list; `atProvider` as a checkbox in `LiftButton` for a hard bounce or a complaint; a lift by typed address for those known by their hash,
which answers `validation_failed` at `atProvider` until the question is answered.

**Tests**: `test/setup/fake-dns.ts` is a DNS server a test fills in; the harness points every other test at a closed port, so none asks the real one. `fake.domains` and `fake.suppressions` of `fake-provider.ts` are set before the
connection is first used. `linkDomainChecks.originOf` points the check of a link domain at a local server, and `againMs` shortens the wait before it is asked twice.

**Left out**: DKIM keys of domains with a key of the team's own at SES, whose selector SES does not tell; the policy of a public suffix such as `bank` in DMARC, whose record is one label above what is read.

### From piece 10

`docs/DECISIONS.md` 37.10 has the reasons. Schema: `email_messages.unsubscribe_reason`, `email_lists.confirmation_published_revision`, and in
`email_links` a row at position -1 for the image that counts opens: **a report by link leaves out `position < 0`.**

**Pages** (`apps/api/src/public-email/`): `page.ts` (the shell, `html` which escapes, `say` for a sentence with values, `send`, `guarded` for the
headers), `views.ts`, `acts.ts` (what a person does), `routes.ts`. Release 11 adds the subscribe page with these, outside `/e/`.

- `openLink(ctx, purpose, token)` answers the database, the link and whoever has its address now; `contact` null means that nothing may be shown, and
  `former` that a contact had it and has another: the link leaves for them and does nothing else.
- `Page` puts everything on the card: a text beside it has no colour that is sure to be read. Never dim a text.
- A page of another purpose takes a `LinkPurpose` more in `public-tokens.ts`, and a letter in `withoutLinkTokens`.

**Confirmations** (`subscriptions-confirmation.ts`, `list-confirmation.ts`)

- `requestConfirmation` runs in `contactTransaction`, whose `contextOf(tx)` gives the application and `afterCommit(tx, act)` runs once it has committed.
- A subscribe form (Release 11) calls `writeContact` or `subscribe` with a `Proof` of the source `public_page`, the wording and `askAgain: true`: the limits, the
  message and the page follow. Its wording is what the consent record of the confirmation keeps.
- `forgetUnconfirmed` is the pass of 30 days. `listWords(database, list, language)` gives the name and description in a language.
- `readConfirmation`, `saveConfirmation`, `publishConfirmation`: a welcome message (Release 11) is the same, of the kind `marketing`.

**Sending to many** (`sending-to-many.ts`): `assertMaySendToMany(ctx, database, principal, what, where)` is EM-150's one question, and
`assertRecipientCount(confirmed, recipients)` EM-151's. `wouldBeAskedSql` is the condition of who would receive a confirmation.

**Tracking**

- `noteTracked` and `flushTracking` (`tracking.ts`), `trackedLink` (`tracked-links.ts`), `isMachine` and `clickedByMachine` (`machines.ts`). `MACHINE_RULES_VERSION`
  is to be shown beside the figures (piece 11).
- `countingOf` in `outgoing.ts` decides how a message is counted. A content version of a marketing or service message holds `individual`, which means "no
  stricter than the email database". **Release 11**: a newsletter or a sending that is stricter writes `total` or `off` there, from its own input of `freezeContent`.
- **Piece 9**: tracked links follow the link domain by themselves. Its proxy must forward `/e/` and `/m/`, `POST` included. A link already sent works on every host.
- **Piece 11**: `clicks`, `machine_clicks`, `opens` and `machine_opens` are in the dimensions `total`, `language` and `link` only, without step or wave. `writeMessages(tx, changes, also)`
  takes a `Tally` for what no message's row says: never write counters in a second statement of a transaction. An event of an opening or a click
  has `count`, which may be above 1, and its `machine` may turn true in the ten seconds after it was written, which marks it to be copied again. An undone unsubscribe deletes
  its event, which may have been copied. `email_pending_erasures` has a `withdrawal` for each contact who withdrew: the opened and clicked rows of that contact recorded before it go.
- **Pieces 11 and 12**: `eventTime(message, at)` (`states.ts`) is when an event counts as having happened, never before the acceptance.
- **Piece 12**: `subscriptionListeners` hears what happens on the pages. `message.clicked` belongs in `write` of `tracking.ts`, for an event with a message and without `machine`.
- **Piece 13**: retention may delete messages and events freely. `email_links` and `email_content_versions` stay. Delete used `email_confirmations` with their contact only.
  An erasure takes the address off messages through `forgetRecipient`, which keeps the limits of EM-035 for a day (`email_confirmations_sent`, a hash): leave those rows, or erasing an address allows three more confirmations to it.
- **Piece 16**: the editor of the confirmation message: `GET`, `PUT …/lists/{id}/confirmation`, `POST …/publish`; a test of it is `POST …/tests` with `kind: 'confirmation'`. `key_sending_disabled` sends people to
  `?tab=people&panel=lists&open={listId}`.
- **Piece 14 or 16**: `sendConfirmations` with `confirmRecipientCount` in a bulk `subscribe` and at the start of an import have no control yet.

**Tests**: `test/setup/public.ts` writes the links of a message (`linkOf`) and posts forms as a browser does (`fill`, `press`). `email-consent-model.test.ts` plays confirmations too.
`email-public-pages-model.test.ts` plays what readers do on the pages, in old tabs and two at once, against a model (`INLET_MODEL_SEQUENCES=300`): a new
act of a page is added there. `e2e/ui/email-public-pages.spec.ts` leaves a picture of every page in three languages.

**Left out**: `/held`, `list_held_email_messages` and the ceilings of EM-153 (Release 11), since in Release 10 the only automatic message is a confirmation, which counts toward EM-079.

### From piece 11

`docs/DECISIONS.md` 37.11 has the reasons. Schema: `email_databases.previous_timezones`, `email_message_events.on_test_connection`, `email_pending_erasures.subject` in place of `contact_id`
(and no `submitted_at`); in ClickHouse, `email_events` in the baseline. In `apps/api/src/services/email/`:

**The day of a counter is the email database's own**, no longer UTC's, and so is `email_list_daily`'s. `dayOf(at, zones)` and `figuresOf(message, zones)` take the row of the database; `moveCounters` reads it by
itself, and a `Tally` has `at` in place of `day`. `days.ts`: `today(database)`, `dayStart(day, timezone)`, `readRange(input, database, now, firstDay?)` with `rangeFields` for a query, `rangeBefore`, `instantsOf`.

**Reports** (`reports.ts`): `readReport(ctx, database, kind, id, input)`, `listReports`, `reportLines`, and `sumCounters(db, where, by)` with `within(databaseId, dimension, range)`, the one way to sum
counters.
- **Release 11**: add `issue` and `campaign` to `REPORT_KINDS`, their table to `namesOf`, and `goalReached` with the two skips to what is shown (`LATER`). Waves and variants, languages, links and domains
  then come by themselves: a test stages them. `HISTORY_KINDS` in `event-store-reads.ts` the same. A report of a sending asks for `preset=all`.
- `overview.ts`: `readOverview`. Release 11 adds sendings in progress, scheduled and last. A new incident that needs a person gets its words in `readAttention`.

**Meaning** (`@inlet/shared/email`, `reputation.ts`, `warmup.ts`): `emailRates`, `scoreReputation`, `ledgerEffect`, `judgeGuard(figures, limits)`, `warmupVolumes`, `warmupDaysLeft`. The interface may show the volumes of
a plan before it is started with `warmupVolumes`.
- **Release 11, the guard**: `judgeGuard` takes the figures of whatever is judged: a sending's `sumCounters` of `total`, since its last resumption. `guardLimitsOf(database)` are the limits, and a sending may pass
  stricter ones. The frequency cap and quiet hours join `limitsView`, `updateLimits` and the body of `PATCH …/limits`.

**Warm-up** (`warmup-gate.ts`, `warmups.ts`): the queue passes over a domain whose day is used (`warmupFull`), so a message that waits keeps its `not_before` and its `wait_reason` is null: ask `waitingFor`
of the log, or `readWarmup`, whose `sendings` say how many of each wait and on which day the last leaves (null while a paused plan leaves no room). **Release 11** shows that on a sending. A plan is of a domain on one
connection of one email database: two that send from the same domain do not know of each other.

**The event store** (`event-store.ts`, `event-store-reads.ts`)
- `new EventStoreCopy(ctx).tick()` copies, erases and drops, without a clock. Its tests go through `test/setup/proxy.ts`, which cuts one test's ClickHouse and nobody else's.
- **Piece 13, erasure**: in the transaction that erases, after `forgetRecipient`, call `forgetInEventStore(tx, database, 'erasure', contactId)`. Reads leave the rows out from the commit, and the pass deletes them. It does
  the 30 days of the files by itself. Deleting a contact without erasing it (EM-021) does not call it: its rows keep an ID that names nobody, and no erasure finds them later. `docs/EMAIL.md` says so.
- **Any new read** of `email_events`: count events (`REPORTED`), never `uniqExact(message_id)` over a long range, whose memory grows with the messages; and give a list that may be long as several parameters (`goneSql`).
- **Piece 13, retention**: deleting events from PostgreSQL never touches the store. One that is not copied yet is lost to it: that is EM-107's "within the retention". The store's own retention and the keys of a restored PostgreSQL are done (`tidyStore`).
- **Release 11, EM-106**: `copied_to_analytics` is another mark for another pass; `waitingSql` is the read to follow.

**For the interface**
- **Piece 15**: Health is `GET …/deliverability`: say "Not enough mail to judge" for a null score, show each cause with its `todo`, a cause of penalty 0 too, and `notSeen` with its link. Sending limits: `GET`, `PATCH …/limits`, with
  `maximums`; warm-up: `…/warmups`, `volumes` as a small chart, `finishesOn` for each sending with `transactionalPerDay` beside it, a warning when `today.over`; `finishesOn` null with `waiting` above 0 is "cannot leave while the plan is paused". Before `ended` and `advisory`, say how many messages (`waiting`) leave at once.
- **Piece 16**: the Overview shows each rate beside `ratesBefore`; a rate whose `value` is null and whose `count` is above 0 has its reason in `says`; `attention` has the ID to open, and `link_domain` opens the panel of domains. In a report show `says` under a figure on demand, `notes` beside the tables, and null as "not counted". The list of
  Transactional is `GET …/reports/transactional` and `…/label`. When `messagesOnTheOtherSide` is above 0 and the figures are empty, offer `?test=true`. The panels of the event store show the message of `analytics_not_enabled` as it is.

**Tests**: `test/setup/mail-events.ts` posts events of the fake provider and counts again from the events (`recountEvents`). `email-reports-model.test.ts` plays random histories and compares every figure of reports, Overview, score, ledger, export and event store with the rows
(`INLET_MODEL_SEQUENCES=100`). `test/load/email-reports-budgets.test.ts` seeds two million messages and ten months of events: 98 ms for a report at the 95th percentile, 1.1 s for an event to show, 3.4 s at most for the widest detail.
Days go by with `vi.useFakeTimers({ toFake: ['Date'] })`, in the past, since PostgreSQL's own clock decides what is due.

**Fixed on the way**: two requests with the same provider events in another order waited for each other in PostgreSQL and one answered 500 (`storeEvents`).

**Left out**: editing the volumes of a plan; the three other prompts of EM-157 (Release 11).

### From piece 12

`docs/DECISIONS.md` 37.12 has the reasons. Schema: `email_webhook_deliveries` lost its foreign key, `redelivery_of` and two indexes; `notification_deliveries`
has `email_incident_id`, and `resolution` in the code for the column `analytics_resolution`, which keeps its name (37.20); `slack_notifications.muted_kinds`; five kinds in `inlet_delivery_kind`.

**What webhooks tell** (`webhook-events.ts`)

- Outcomes of messages come by themselves from `writeMessages` (`states.ts`), and subscriptions from `subscriptionListeners`. A new way to change either needs nothing.
- `announce(tx, databaseId, event)` in a `contactTransaction`, `queueWebhookEvents(tx, databaseId, events)` in any other. Both go in the transaction that records the event. Take no address of somebody erased.
- **Releases 11 and 12**: move the names from `LATER_WEBHOOK_EVENTS` to `WEBHOOK_EVENTS` (`@inlet/shared/email`, `webhooks.ts`), whose `*` then covers them, and queue them. An event without `listId`, `stream` or
  `labels` passes every filter; a sending has a stream and perhaps a list: give them.

**Sending** (`webhook-sender.ts`)

- **Piece 13, the hold**: `claimSql` is the only way out, for a test and one sent again too. Its first join has the row of the email database as `b`: add there that it is released for the label. What waits stays, 30 days at most.
- **Piece 13, erasure**: `removeContact(tx, contact, true)`, which tells nobody, and in the same transaction `forgetWebhookDeliveries(tx, hashes)` with the contact's `addressHash` and `formerAddressHashes`, or the hash of
  an address that is no contact. Whatever names a person has such a hash. What was sent already is with its receiver: the answer of the erasure should say so.
  A contact that was deleted before took its former addresses with it: deliveries under those have the same `contact_id` as the ones the hash finds, so delete by both (no index on it, and an erasure is rare).
- A withdrawal of tracking deletes the clicks no receiver has taken (`forgetUntoldClicks`), and leaves the log of the others.
- A statement of a worker with a `limit` that is computed needs a constant one inside, or PostgreSQL compiles it at each look (37.12). The local binaries have no JIT: try it on `postgres:18-alpine`.
- `new WebhookSender(ctx).drain()` sends without a clock; `webhookTimings` shortens the times in a test. `Receiver` and `verify` in `test/setup/webhook-receiver.ts`: the second is read out of `docs/EMAIL.md`.

**Slack** (`notices.ts`, `services/email-slack-message.ts`)

- **Piece 11**: `guardCrossed(tx, databaseId, {measure: 'bounces' | 'complaints', count, messages, limitPercent})` and `guardBack(tx, databaseId, measure)`, one incident for each measure. Call them as often as you look: only the first announces. The message says that nothing was stopped.
- **Piece 9**: `domainProblem` and `domainRecovered` announce by themselves. When a domain is deleted, call `forgetIncidents(tx, databaseId, `${connectionId} ${name}`)`, which closes its incident in silence.
- A new kind: `EMAIL_NOTIFICATION_KINDS` (shared), `inlet_delivery_kind`, `ANNOUNCED_AS`, and its words in `email-slack-message.ts`.
- An end that nobody made may be told half an hour late, when the same thing had ended within the hour before it began again (`announceIncident`). `opened` then reopens the same incident and answers true. In a test, move `closed_at` back.
- A connection paused by a refusal without an end is tried by one message after each check of the clock (`checkConnection`, `byClock`); its `pausedUntil` is then in the past and its state still `paused`.

**For the interface** (piece 15)

- `GET …/webhooks` answers `allowedOrigins`: empty, explain `INLET_WEBHOOK_ORIGINS` in place of the button. `encryption_key_missing` needs the other variable. Say beside the form that what is sent carries addresses and user IDs (EM-132).
- `WEBHOOK_EVENTS`, `WEBHOOK_LIMITS`, `isWebhookAddress` are in `@inlet/shared/email`. Show `secret` once, from the answers of the creation and of `/rotate`. Poll the delivery `/test` answers until it is not `pending`.
- `responseText` is written by somebody's server: text, never HTML. `data` holds an address.
- Slack: a switch for each key of `emailKinds`, in the shared panel, when the answer has it. The links of the messages open `?tab=delivery`, `?tab=delivery&panel=connections`, `&panel=domains`, `?tab=settings&panel=keys` and `&panel=webhooks`: use these names.

**Left out**: sending again everything that failed at once, and a figure of what waits; an event for an edited contact or a changed address, which EM-131 does not have.

### From piece 13

`docs/DECISIONS.md` 37.13 has the reasons. Schema: `email_databases.hold_label`, `hold_since`, `hold_last_activity_at`, `hold_labels_in`; `email_messages.shows_contact_id`; an index on `email_messages.reply_to`; `address` in `inlet_erasure_kind`.
In `apps/api/src/services/email/`: `retention.ts`, `erasure.ts`, `hold.ts`.

**For the interface (piece 15): the restore**

- `GET /v1/email-databases/{id}` has `hold`: null, or `{label, since}` while nothing leaves it. Show it on every tab as something that stops all mail. The Overview's `attention` has an entry `about: 'hold'`, a message that waits has
  `waitingFor.reason: 'hold'`, and the activity the kind `restore_released` (`details`: `label`, `lastActivityAt`, `heldSince`, `unknown`).
- `GET …/hold` (Viewer): `{held, label, since, lastActivityAt, optOutsLostSince, waiting: {stagedBefore: {transactional, service, marketing}, inDoubt, acceptedSince, webhooks}, suppressionLists: [{connectionId, name, state, readAt, problem}], canRelease, notice}`.
  `state` is `reading`, `read` or `failed`. Not held: `held: false`, `waiting: null`, no `notice`. Show `lastActivityAt` first ("The backup was last alive on …"), then what may have left since (`stagedBefore`, `inDoubt`), what will leave (`acceptedSince`,
  `webhooks`), from when opt-outs are lost, and the lists. Poll it every few seconds while `canRelease` is false.
- `POST …/hold/release` with `{label}` (a signed-in Admin; a key gets `insufficient_scope`) answers the same shape with `held: false`. Ask for the label to be typed. `sending_state_conflict` while a list is `reading`, or when nothing is held;
  `confirmation_mismatch` for another label. It takes 2 to 30 seconds for 200,000 messages; asked for again after a lost answer it goes on.
- `POST …/messages/{id}/resend` of a message that is `unknown` answers `confirmation_mismatch` until the body has `mayReceiveTwice: true`. One whose `reason` is `restored_from_backup` is sent again by a signed-in person only.

**For later pieces**

- **Whatever stores something about a person** is added to `eraseFromEmail`, and to the story of `test/integration/email-erasure.test.ts`: its `findPerson` (`test/setup/find-person.ts`) looks in every column of every table, the object store and the event store, so a
  new table is searched by itself. Release 11: holdouts, goal results, custom events; Release 12: flow positions, replies.
- **Whatever leaves the server for somebody** asks `releasedSql(ctx.env.INLET_EMAIL_HOLD, as)` in its claim, or `isHeld(ctx, database)`. **Release 11**: in `releaseHold`, before the label is written, scheduled, running and paused sendings become held as "restored from a backup", with the question
  whether each had left. **Release 12**: active flows are paused there. Both also go in `readHold`.
- **Retention**: a step in `steps` of `retention.ts` answers how many rows it deleted, and is given its turn until that is less than `most`. Release 11 bounds `messageMonths` by the frequency cap's window and a running goal's (EM-140).
- `queueMessage` throws `ContactGone` when the contact it names is no longer there: read it again, or let the `409 contact_conflict` through. A message that shows the values of one contact to another person says so in `showsContactId`, or an
  erasure does not find them.
- **Whatever copies what a stored message says** takes `lockAddress` first and reads the message again, as `resendMessage` does.
- **Whoever inserts messages in SQL** (Release 11) dates them after the hold: `created_at` is `now()`, or `hold_since` and a millisecond when the database is held and that is later. `queueMessage` does it.
- `namesSql(column, keys)` of `erasure.ts` looks for an address in a text. A regular expression alone took seconds over a hundred thousand rows.
- `forgetRecipient(tx, whose)` takes a condition over `email_messages` in place of a contact.
- In the interface, `ErasePanel` takes `onErased`, and its `initial` an address. It opens over the dialog that deletes a contact.

**Tests**: `email-hold.test.ts` starts a second application on the same database under a label. The procedure of `docs/DEPLOYMENT.md` was run as it is written, in Docker, on a backup taken while 60,000 messages were leaving. `test/load/email-retention-budgets.test.ts`
seeds two million messages.

**Left out**: sending again many messages that a restore made `unknown`, at once; a list of erasures to repeat after a restore, which the guide asks the operator to keep; the address in what was written about others or for everybody (messages to other
people and their diagnostics, their attributes, tags and consent notes, templates, senders, webhooks), which the preview says.

### From piece 14

`docs/DECISIONS.md` 37.14 has the reasons. Everything is in `apps/web/src/components/email/`, loaded on demand; the client is `lib/email.ts`.

**For a new group (15, 16)**

- Add it to `TABS` of `pages/email-database.tsx` and render it in `LazyPanel` (`page-parts.tsx`) around a `lazy(() => import(…))`,
  so that its code stays out of the main bundle. `Problem` is in `page-parts.tsx` and `languageName`, `toLocalInput` in `lib/format.ts`.
- **Piece 16**: with Messages first in `TABS`, a database without contacts must still open on People (8.1). When the address names no
  tab, ask `searchContacts` with `limit: 1` and look at `total`.
- `parts.tsx`: `usePeople()` (the database, `canEdit`, `isAdmin`, members), `usePlace()` (`open`, `go`, `to`), `ViewHeader`, `usePages` with
  `Pager` (pass `busy` while old rows are shown), `Field`, `Failed`, `errorText`, `TagsField` with `tagsOf`, `ContactLink`, the words of reasons and states.
  They expect `PeopleProvider`. `Progress` is in `contacts-bulk.tsx`.
- A link to a contact from anywhere: `/email-databases/{id}?tab=people&open={contactId}`. The same with a list, a segment or an import, with its `panel`.
- `request` of `lib/api.ts` takes a `FormData`.
- **An editor asks before its changes are lost**: `<AskBeforeLeaving when={unsaved} lost="…" />` (`components/unsaved.tsx`), one on screen at a time.
  After a save that moves, or a deletion, `go(…, { settled: true })` (or the state `SETTLED` on a `navigate`) passes without a question. The block editor (16) uses it while a draft is not saved.
- **Every act is a `useAct`** (`parts.tsx`), never a bare `useMutation`: a double click is one act. An editor compares with what it was opened on, and sends only what changed.
- `focusNext(ref)` when a press removes its own button. Dialogs give the focus back by themselves. `<Table region="…">` for a table without a link or a button.
- Import `@inlet/shared/email` freely: only what is used is bundled, as long as `sideEffects` in `packages/shared/package.json` stays true.

**What the screens wait for**

- **Piece 10**: "Ask them to confirm" and "Ask them to come back" call the API, which sends nothing yet. Confirmations asked in bulk or by an import (EM-024) have no control.
  The figure of a refusal of tracking says that what was recorded is deleted: `forgetIndividualTracking` must do it.
- **Piece 13**: the dialog that deletes a contact points to the project's erasure, which must cover email databases and take an address.
- **Piece 16**: the editor of a list's confirmation message goes under "Ask for a confirmation" in `ListForm` (`lists.tsx`), where a sentence says that Inlet's own words
  are used. Messages of a contact (`MessagesCard`, `TimelineCard` in `contact.tsx`) become links once the log has a page for one.
- **Pieces 7 to 9**: lifting a bounce or a complaint offers to remove it at the provider too (EM-055): `LiftButton` in `suppressions.tsx`. Importing a provider's list belongs to the creation of a connection (15).
- **Releases 11 and 12**: the subscribe page in the empty state; goals, a given sending and signal rules in `FIELDS` of `segment-form.ts`; flows and custom events on a contact.
- **Nobody has it yet**: the link from an analytics profile to the contact (8.1), which needs a route that looks for a user ID in the email databases of a project.

**Left open**: two people who save the rules of one segment within the same instant (`PATCH /segments/{id}` has no revision); somebody invited to one
database finds it by its link only, as with every other type, since the projects page lists projects.

**Tests**: `e2e/ui/email-people.spec.ts`. Its last test leaves a picture of each screen, in both themes at 1440 and 390 pixels, in `test-results-<slot>/`.

### From piece 15

`docs/DECISIONS.md` 37.15 has the reasons. Everything is in `apps/web/src/components/email/`; the client is `lib/email-delivery.ts`. No table changed; `GET …/providers` answers
`canStoreCredentials`, and `GET …/webhooks` `canStoreSecrets`.

**For piece 16**

- Add `messages` to `TABS` of `pages/email-database.tsx`, and `['messages', MessagesPanel]` to the pairs that are drawn from it. A group is given `database`, `panel`, `role`, `members` and `userId`.
- `delivery-parts.tsx`: `useConnections`, `useStreams`, `useSenders`, `useDomains`, `useProviders` (nothing is asked for a Viewer that 7.2 refuses); `State` (an icon and words, five tones); `Note`; `ActProblem`, which
  explains `encryption_key_missing` and lists several details; `CopyLine`; `DeliveryLink`; `STREAM_WORDS`, `streamList`, `dayText`, `ago`, `percentText`; `useWritten()`, called after a write with its answer.
- `parts.tsx` now also has `Toggle`, `Choice`, `Progress` and `useWayBack`, and `usePeople().userId`.
- `health.tsx`: `Score` and `told`, the words of an incident, are to be exported if the Overview wants them; `attention` already has a sentence of its own. `connection.tsx`: `WAITS` has the words of
  `waitingFor` and `NEWS` those of an event, for the log; move them to `delivery-parts.tsx` when they serve twice.
- `SetupSteps` is one line once a stream leaves through a provider, and nothing once news of a message came. The Overview of an email database that sends nothing real may show it above everything.
- `warmup-chart.tsx` is one series of bars on `lib/chart.ts`, whose `roundedTop` is shared with the crash timeline.
- **One `AskBeforeLeaving` on screen, or the last one wins in silence** (37.15).
- `useEdits(stored)` with `editsOf` (`parts.tsx`) is the state of a form of settings: an untouched field follows what is stored, and only what was edited is sent. `useAct` drops the second press of a double click.
  `focusTitle()` (`delivery-parts.tsx`) after an act that removes its own button. `ActProblem` takes `lost`: what to say when no answer came to an act that would make a second one.
- A connection has `waiting`. While it fails, or is paused without `pausedUntil`, requests are **refused** (`connection_not_ready`): never write that a message waits then, but for one accepted before.
- Addresses: `?tab=delivery&panel=health|connections|domains|limits`, `open=` a connection, a domain, a sender, `new-connection`, `new-domain` (with `on=` a connection), `new-sender`, `new-warmup`, `inspect-domain`, `stream-transactional|service|marketing` (the choice of a stream, with `on=` a connection chosen beforehand); `?tab=settings&panel=tracking|webhooks|activity`,
  `open=` a webhook or `new-webhook`.

**For Release 11**: the frequency cap and quiet hours join `LimitsPanel`; new kinds of the ledger have their words in `SENDINGS`, of the activity in `sentence` (`activity.tsx`), of notifications in `EMAIL_KINDS` (`notify-panel.tsx`), of webhooks in `EVENT_WORDS`.
The last two are typed, so that a new one without words does not compile.

**Tests**: `e2e/server-fakes.mjs` points the server at `E2E.sesPort`, `resendPort`, `dnsPort` and `linkDomainPort`; a spec starts `FakeSes`, `FakeResend`, `FakeDns` there and holds them in memory. `e2e/server-env.mjs` is the environment of the server, for a spec that starts a second one
(`email-hold.spec.ts`). `email-delivery.spec.ts` leaves a picture of each screen.

**Left out**: editing the filter of a webhook by names that no longer exist (a deleted list stays in the filter until the lists are saved again); in the activity, the name of a connection or a sender that no longer exists, and of any for a Viewer, when only its ID was recorded; when what waits behind a
paused connection will have left. **The limits of automatic messages** under Keys and agents set nothing before Release 11, and the page says so: change its words (`KeySettings`) with the welcome message.

### From piece 16

`docs/DECISIONS.md` 37.16 has the reasons. Everything is in `apps/web/src/components/email/`; the client is `lib/email-messages.ts`. No table changed. In the API: `brand` and `listId` in
`POST …/content/render`, `onTestConnection` in `GET …/overview`, and `GET /v1/projects/{projectId}/email-contacts?userId=`.

**What loads when.** `messages.tsx` holds the Overview, reports and the log. `studio.tsx` holds all that writes or shows a content, and loads with the first of them. Names that both need are in
`message-words.tsx` (`useTemplates`, `useActorName`, `calledLanguage`, the words of states, waits and events): import them from there and not from the editor, or the log loads it.

**For Release 11** (issues, campaigns, a welcome message)

- `ContentEditor` (`content-editor.tsx`) edits a `Content` in every language and knows nothing of templates: give it the `kind`, the `checks` of the last save and, after `useDraft`, `key={draft.generation}`.
  Beside it: `Preview` (`preview.tsx`), `ChecksCard` (`template.tsx`), `SendTestDialog`, `Beside`. `confirmation.tsx` is the shortest example of all of them together.
- `useDraft` (`draft.tsx`) is the autosave of EM-405: `save` answers something with a `revision`, `read` what a colleague saved. Call `flush()` before a publication, and `adopt(answer, inPlace)` with what a
  publication or a restoration answers. `Conflict` and `SaveStateLine` show it, one `SaveStateLine` on a page, and `<AskDraft draft when>` saves before one leaves and asks when it cannot (`save` of `AskBeforeLeaving`, for any editor that saves by itself).
- `ContentEditor` keeps the undo of each language. An act on blocks goes through `change` of `block-editor.tsx`, which `EditionFields` remembers; nothing else is needed for a new block.
- `htmlToBlocks` (`lib/email-paste.ts`) reads HTML into blocks, in a browser only.
- A new block: an entry of `BLOCKS` and a case of `BlockFields` (`block-editor.tsx`), and its lists in `partsOf` (`lib/email-blocks.ts`) if it holds blocks. The question block (EM-664) is one.
- `Newsletters`, `Campaigns` and `Flows` join `TABS` of `pages/email-database.tsx` and `Screen` of `messages.tsx`; their reports join `REPORT_KINDS` and the address `report:{id}` of `report.tsx`, which tells a list from a template by its prefix.
- `StreamChart` shows a stream once it has messages, and `Overview` leaves room under the rates for sendings in progress and last.
- `PURPOSES` (`template.tsx`) says that campaigns, newsletters and flows come later: change its words.
- The code samples (`lib/email-snippets.ts`) take a third entry for reporting an event.

- Addresses: `?tab=messages&panel=overview|transactional|templates|log`; `open=` a message, a template (with `on=versions|details`), a brand, a file, `report:{templateId, listId or inline}`, `label:{label}`, `send` (with `template=`), `samples`,
  `new-template`, `new-brand`; the filters of the log `state`, `stream`, `label`, `sending`, `since`, `before`; the range `range=` or `from=&until=`, and `test=true`. The confirmation of a list is `?tab=people&panel=lists&open={listId}&on=confirmation`.
- An address without a `tab` is given one, once: People when there is no contact, else Messages.

**Tests**: `e2e/ui/email-messages.spec.ts`. Its last test leaves a picture of each screen at 1440, 390 and 1920 pixels.

**A sent message as a template (EM-422)**: `fromMessageId` in `POST …/templates`, from `inlineContent.source` of the message, which goes with its content. For Release 11: an issue or a campaign keeps its own content, so take it from there;
`contentOfMessage` (`services/email/templates.ts`) refuses their messages with `wrong_kind`.

**Left out**: two people typing in one text at once, who meet at the save. The pages of the other databases gave way to an error when a second read of the database failed, the form builder and the config editor among them: settled in 17c (`e2e/ui/second-read.spec.ts`).

### From piece 17b

`docs/plans/email-release-10-acceptance.md` is the audit: each criterion and requirement with its evidence, what waits for Releases 11 and 12, and what is
not proven. `docs/DECISIONS.md` 37.18 has the three defects found.

- **A new route** gets a row in `matrix` of `email-acceptance.test.ts`: who may call it by 7.2, a body, and what it destroys. The same row is what the program that tries to
  write to many calls, and what the search for an erased person and for a credential reads.
- **A new tool, or an error code** is read from the PRD: take the tool out of `LATER_TOOLS`, call it in the test, and cause the code.
- **Release 11**: every act of EM-150 joins the program (`a program that tries every way a key has`), with the limits of EM-153 beside the two ceilings. `email-acceptance-kill.test.ts` starts the whole
  server on the fakes of SES and Resend (`test/setup/server-fakes.ts`): stage a real campaign there instead of rows.

### From piece 17d

- **A new route that a key may call** needs, besides its row in `matrix`, a tool that reaches it, called in the test "lists the tools of 8.3 …" of `email-acceptance.test.ts`, or a line with its reason in `WITHOUT_TOOL` there.
  Prefer an argument of a tool that does the same work already. `preflight_email_sending` of Release 11 is about a sending; the pre-flight of a content is `check_email_content` with `delivery`.
- **Whatever writes to many contacts** ends with `contactsWritten(ctx, howMany)` (`contacts-transaction.ts`), or what is counted next may be stopped after 20 seconds. It is called after the transactions and never in one.
- `sending=inline` means the transactional messages without a template, in the reports and in `/export/messages`.

### From piece 17c

`docs/DECISIONS.md` 37.19 has the reasons and the figures; the acceptance document has the rows, and section 14 what was done by hand.

- **Marketing and service messages have one pace for all connections** (`BULK_MOST`, 400 a second, in `pacing.ts`): `Delivery` gives its `Bucket` to each `Pacer`. For Release 11: the time a sending will take is its number divided by the least of this, the connection's
  rate less a tenth, and the quota. Two sendings at once share it.
- **Load**: `scripts/email-load.mjs` stages a campaign in SQL. Once Release 11 stages one, use its route there, and measure the thirty seconds of hub 9.3.
- **What waits for a lock should not hold a connection while it does**: the pool has ten, for everything. `inLine` in `services/crashes.ts` has the reports of one crash database wait in memory.
- **A page of a database**: `error && !data` before the error is shown, or a later read that fails takes away what somebody is typing.
- **A route with a limit of its own that the operator may raise** takes `config: { rateLimit: { max: Math.max(PLATFORM_CEILING, thatLimit) } }`, or the platform's ceiling comes first.
- **`readySinceStart` says that the event store answered since the start, not that there is one**: `hasEventStore` in `event-store-reads.ts` is the question for Email.

### From the upgrade in place

`docs/DECISIONS.md` 37.20 has the reasons and the figures. No deployment of the release before is reinstalled any more: it upgrades itself when it starts.

- **An edit of the baseline that touches a table or an enum from before Email** needs its statement in `CHANGED` (`db/upgrade-to-email.ts`), and the catalog test fails until it has one. What is new follows by itself.
- **It may only add**, as long as going back to the version before is promised in `docs/DEPLOYMENT.md`.
- **Release 11 changes the schema of a deployment that holds data.** Decide how before its first edit of the baseline: nothing recognises the baseline of Release 10 yet.

## Loose ends for piece 17

Found along the way, outside the piece that found them:

- The upload routes of feedback screenshots and hosted-form logos may answer 500 to a malformed form, as the media route did (piece 4's review). Test, and fix if so.
  **Settled** (17a, 37.17): they did, and so did the hosted form's upload and the CSV import. `readUpload` and `fromForm` in `lib/multipart.ts`; `upload-forms.test.ts` has every route that takes a file: add a new one there.
- `config_activity_db_created_idx` is descending, which no `order by … desc` uses (piece 2's review).
  **Settled** (17a, 37.17): `config_activity_db_idx (config_database_id, id)`, the only one that was declared so.
- The holder of an unsubscribe link can leave and undo without end, a consent record each time (piece 10's review): bound the undo per link; leaving is never refused.
  **Settled** (17a, 37.17): ten times an hour for the links of one message, lists joined and tracking agreed to included. A new act of a page that gives something back goes through `mayGiveBack` in `public-email/routes.ts`.
  Leaving is refused by no limit, from the preference centre either: a new way to leave goes on a route without `limited`, and calls `over(request)` for what else it does.
- PostgreSQL's official image compiles queries (JIT) that local binaries do not: one computed `limit` cost 214 ms a look (piece 12's review). Run the load tests against `postgres:18-alpine` and check every worker query there.
  Piece 11's were: beside 2.1 million messages no pass of the worker and no report is compiled; the read of the last hour behind the score is (30 ms of 450). The claim costs 14,800 with 100,000 messages waiting for a warm-up, so near 700,000 it would be compiled at each look.
  Turning JIT off for Inlet's own connections would settle all of them.
  **Settled** (17a, 37.17): off in `createDb` and, for poolers, for the role in `runMigrations`.
- A look at the queue beside 700,000 messages that are all held back cost 80 ms to 0.9 s each second. **Settled** (17a's review, 37.17): the bulk lane comes again after twenty times what the look took (`held` in `delivery.ts`), or at once when what holds them changed.
  For Release 11: beside such a queue the first message of a sending from another domain may wait up to thirty seconds. If that is too long, `held` is what the release of a wave has to clear.
- Hub 9.3's figures measured again on the whole product, one idle machine.
  **Settled** (17c, 37.19): on the bundled stack held to 2 vCPU and 4 GB, every budget holds beside 300 config fetches and 30 crash reports a second, once marketing and service messages were given a pace. **Not** beside 2,000 and 100, the targets of those two tests, which do not hold together there without a campaign either. The machine was not idle: the load is beside each figure.
- `GET /e/u/…` with a valid token is exempt from the limit per address (hub 7.1 as amended); `email-webhooks.test.ts` near line 196 sorts by event name only and is flaky.
  **Settled** (17a): `public-email/routes.ts` limits only the pages that are not one of these, and the test sorts by event and address.
- Journey 5.1 once in a browser against the real SES account in its sandbox: connection, events, the diagnostic message to the simulator. **Settled** (17c, the acceptance document, section 14).
- **Settled** (17a): a null character in Slack's answer had its message sent again each minute; the upgrade note is in `docs/DEPLOYMENT.md`, "To the release with Email".

For the owner, not built: a webhook event for a changed address; the home page of somebody invited to a single database says "No projects yet".
