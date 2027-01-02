# Technical decisions

Every choice made building Inlet that a future maintainer would otherwise have to
reverse-engineer, with the reasoning and the alternatives that were rejected. Sections
1 to 18 cover Release 1, 19 covers Release 2, 20 hosted forms, 21 Slack notifications,
and 22 the identity and interface work that followed.

The product requirements live in the PRD. This document is about *how*, and about the
places where the PRD deliberately left the decision to technical design.

## Contents

1. [Scope boundary](#1-scope-boundary)
2. [Stack](#2-stack)
3. [The shared domain package](#3-the-shared-domain-package)
4. [Form definition modelling](#4-form-definition-modelling)
5. [Answers and validation](#5-answers-and-validation)
6. [Submission intents and the retry contract](#6-submission-intents-and-the-retry-contract)
7. [Screenshots and object storage](#7-screenshots-and-object-storage)
8. [Deletion and asynchronous purge](#8-deletion-and-asynchronous-purge)
9. [Authentication and credentials](#9-authentication-and-credentials)
10. [Authorization](#10-authorization)
11. [Rate limits and the error model](#11-rate-limits-and-the-error-model)
12. [Data export](#12-data-export)
13. [Web application](#13-web-application)
14. [Testing strategy](#14-testing-strategy)
15. [Deployment](#15-deployment)
16. [Parameters the PRD left open](#16-parameters-the-prd-left-open)
17. [Known ceilings](#17-known-ceilings)
18. [Bugs found by the tests](#18-bugs-found-by-the-tests)
19. [Release 2: team, MCP and scanning](#19-release-2-team-mcp-and-scanning)
20. [Release 3: hosted forms](#20-release-3-hosted-forms)
21. [Release 4: Slack notifications](#21-release-4-slack-notifications)
22. [The mark, and the responses list](#22-the-mark-and-the-responses-list)
23. [What the PRD conformance audit found](#23-what-the-prd-conformance-audit-found)
24. [Release 6: Crash Reports](#24-release-6-crash-reports)
25. [Release 7: the feedback SDK](#25-release-7-the-feedback-sdk)
26. [`inlet-sdk` 0.1.2: what the first external integration found](#26-inlet-sdk-012-what-the-first-external-integration-found)
27. [Remote MCP](#27-remote-mcp)
37. [Release 10: Email](#37-release-10-email)
38. [Release 13: Customer Support](#38-release-13-customer-support)
42. [Release 15: Experiments](#42-release-15-experiments)

---

## 1. Scope boundary

Release 1 shipped first, deliberately narrow. Release 2 followed and closed the gap;
section 19 records its decisions. This section is the boundary as it stood when
Release 1 shipped, kept because it explains why several things were built the way they
were.

**Decision.** Build PRD section 21.1 (Release 1, Solo) completely, plus three items
from Release 2 that cost almost nothing and are listed in section 13's target scope.
Leave everything else out.

**Included beyond Release 1's list**

| Item | Why it was pulled forward |
| --- | --- |
| Unpublish and rollback (FR-042E, FR-042F) | `activeVersionId` is already nullable and versions are already immutable. Unpublish sets it to null; rollback sets it to an older version. About twenty lines, and without them a solo operator cannot stop collecting without deleting. |
| CSV export (FR-110 CSV, FR-114) | The flattening rules are the only real work, and they are now written down in `lib/csv.ts`. Section 13 lists CSV in the target scope and an operator opening feedback in a spreadsheet is the common case. |
| Optional stale-draft check (FR-042C) | The revision counter is in the data model regardless. Accepting an optional `expectedRevision` on publish is three lines and satisfies a section 14 criterion. |

**Excluded, and why**

- **Invitations and additional users** (FR-001A, FR-003, FR-005 to FR-007). Real
  surface: token lifecycle, redemption, revocation, and an account-creation path. The
  `invitations` table exists so Release 2 adds rows, not tables.
- **Creator and Viewer role assignment** (FR-070 to FR-074). The effective-role
  calculation is implemented and unit-tested for all three roles, and
  `feedback_database_memberships` exists. Only the routes that write memberships are
  missing, so Release 2 adds endpoints rather than reworking authorization.
- **MCP** (FR-120 to FR-125). Section 21.4 is explicit that keeping MCP tool schemas
  out while the API is still moving is the point.
- **Malware scanning** of uploads. Section 21.1 names WebP re-encoding as the
  file-safety control for this release, and it is implemented.

---

## 2. Stack

| Layer | Choice | Why |
| --- | --- | --- |
| Runtime | Node.js 22 | Mandated by section 18. |
| HTTP | Fastify 5 | Schema-first, and its plugin ecosystem covers multipart, rate limiting, static files and OpenAPI without glue. |
| Validation and types | Zod 4 with `fastify-type-provider-zod` 7 | One schema per payload, used for runtime validation, static types and the OpenAPI document. |
| Database | PostgreSQL 18 with Drizzle ORM | Mandated by section 18. Drizzle keeps the SQL visible, which matters where correctness depends on `select … for update`. |
| Object storage | S3 API via `@aws-sdk/client-s3`, MinIO bundled | Mandated by section 18. |
| Images | sharp | The only realistic option for content-based validation and re-encoding in Node. |
| Passwords | Argon2id | Current OWASP guidance. |
| Web | React 19, Vite, Tailwind 4, shadcn/ui, TanStack Query, React Router | Mandated by section 18 for React, Tailwind and shadcn. |
| Tests | Vitest, Playwright | Vitest shares Vite's transform pipeline; Playwright covers both HTTP and browser. |

**Why Zod rather than Fastify's native JSON Schema.** The form definition is a
recursive discriminated union whose validity depends on cross-field rules. Expressing
that in JSON Schema is possible and unpleasant, and the same schema has to run in the
browser for the builder. Zod does both, and `z.toJSONSchema` in Zod 4 means the
OpenAPI document is still generated rather than hand-maintained.

**Why not an OpenAPI-first workflow.** Generating types from a hand-written document
means the document can be right while the server is wrong. Generating the document
from the schemas the server validates against makes that impossible. The test suite
asserts the generated document covers every route.

---

## 3. The shared domain package

**Decision.** `@inlet/shared` holds the form definition schema, answer validation,
template validation, error codes, product limits, ID generation and the role
calculation. The API and the web app both depend on it.

**Why.** The builder and the server must agree on exactly what a valid form is. If
they hold separate copies, the builder eventually lets an operator save something the
server refuses to publish. Answer validation is shared for the same reason: the
reference renderer's pre-flight check and the server's authoritative check apply the
same rules.

**Consumers resolve it through its build output**, not its sources. The alternative,
pointing `exports` at `src/index.ts`, is convenient in a dev server but made the API's
`tsc` pull the shared sources into its own program and emit them under `apps/api/dist`,
breaking `rootDir`. Every script now builds the shared package first.

---

## 4. Form definition modelling

**One `choice` element type, not two.** FR-035 and FR-036 describe text-option and
emoji-option choice questions separately. They are modelled as one element with an
`optionKind` discriminator, because selection mode, orientation, option identity and
validation are identical between them. Two types would duplicate all of that to
express one boolean.

**Screenshot limits are injected at read time, not stored.** FR-046 requires a
screenshot question to expose its accepted formats and per-file size limit. Those are
platform limits, so storing them in the definition would freeze a published version to
whatever the limits were on the day it was published. `toClientDefinition` injects the
current values when the definition is served, so a published version stays immutable
while the limits it advertises stay true.

**Identifiers are prefixed and typed.** `pg_`, `el_`, `op_`, `sub_`, `att_`, and so on,
each followed by twelve characters from a 32-character alphabet that omits `i`, `l`,
`o` and `u`. Sixty bits of entropy, unambiguous when read aloud or retyped, and
self-describing in a log line or an export column. Chosen over bare UUIDs, which are
none of those things.

**Nothing is stored twice.** Answers store option IDs, not labels. The submission
carries its form version, and the API returns that version's definition alongside the
submission, so the reader sees the labels the respondent actually saw (FR-065). An
option deleted in a later version still renders, as its raw ID, rather than
disappearing.

---

## 5. Answers and validation

**The client does not send the answer's type.** The type is already determined by the
question in the pinned version. Requiring the client to repeat it would create a second
source of truth that can disagree with the first. The answer's shape identifies it:
`{optionId}`, `{optionIds}`, `{value}` or `{attachmentIds}`.

**Validation returns every problem at once**, each tagged with its `questionId`, so a
client can mark every offending field in one pass instead of playing whack-a-mole
across round trips.

**Empty is unanswered.** A trimmed-empty text value, an empty option array and an
empty attachment array are all treated as "not answered", which is what makes FR-040A
work: an untouched placeholder produces an empty value and never satisfies a required
question.

**Email validation is deliberately pragmatic.** A single `@`, no whitespace, a dotted
domain, and a 254-character ceiling. Stricter patterns reject addresses that real mail
servers accept, and the goal here is catching a typo in a feedback form, not proving
deliverability.

---

## 6. Submission intents and the retry contract

This is the part of the system where correctness is subtle, so the reasoning is
recorded in full.

**Why an intent at all.** A respondent's client may retry after a network failure with
no way to know whether the first attempt landed. A server-issued, single-use
authorization gives the retry something stable to key on.

**Idempotency key: a canonical hash of the payload.** `payload_hash` is the SHA-256 of
the canonical JSON of `{formVersion, answers, clientContext}`: object keys sorted at
every depth, `undefined` dropped, array order preserved. Key order in the request
therefore does not matter, but any changed value makes it a different payload. Array
order does matter, because the order of selected options is data.

Rejected alternative: a client-supplied `Idempotency-Key` header. It moves the burden
to the client and does not detect a client that reuses a key with different answers,
which is exactly the case FR-092C wants reported as a conflict.

**Exactly one submission under concurrency: a row lock.** Finalization opens a
transaction and does `select … from submission_intents where id = … for update` before
deciding anything. A second concurrent transaction blocks on that lock, then re-reads
the row under `read committed` and sees `status = 'finalized'`, so it takes the
idempotent path. One submission, whatever the concurrency. This is asserted by tests
that fire four simultaneous finalizations, both in-process and over real HTTP.

Rejected alternatives: a unique index on `(intent_id)` in `submissions` would also
prevent duplicates but turns a race into a constraint violation the code has to
interpret, and it cannot distinguish "same payload" from "different payload". An
advisory lock would work but is harder to reason about than locking the row the
decision is about.

**Validation failures do not consume the intent.** Validation happens inside the
transaction and throws before anything is written, so the rollback leaves the intent
active (FR-092D). The client corrects the answers and finalizes again with the same
intent.

**A finalized intent never expires; an active one does.** Expiry is checked only on the
active path, so a client retrying after a long pause still gets its original result
(FR-092F).

**The intent row outlives its submission.** `submission_deleted_at` on the intent is
what lets a re-finalization after deletion answer "submission deleted" rather than
recreating it or leaking its content (FR-092G). The foreign key to `submissions` is
therefore deliberately *not* a cascade.

---

## 7. Screenshots and object storage

**Validation is by content.** sharp decodes the image and the format comes from the
decoder, never from the filename or the declared content type. A PNG renamed `.jpg` is
accepted and recorded as PNG; a text file renamed `.png` is refused.

**Animation is checked twice.** The decoder's page count catches an animated WebP, but
libvips reports an animated PNG as a single page and would silently store its first
frame. So the container is also inspected directly: an `ANIM` chunk in a WebP's RIFF
container, or an `acTL` chunk before the first `IDAT` in a PNG. This was found by a
test and is documented in section 18.

**Every accepted image is re-encoded to WebP** at quality 82. This is the file-safety
control for Release 1: the stored bytes come from our own encoder, so a payload
smuggled inside the source does not survive, and the conversion drops EXIF and other
original metadata, which is what section 12.2 relies on instead of a separate EXIF
step. `.rotate()` runs first so a photo taken sideways is stored upright before the
orientation tag is dropped.

**The door is generous and the shelf is not.** A source file may be 10 MB; a stored
image may be 2 MB. The two ceilings are deliberately different, because they answer
different questions. Refusing a large upload asks a respondent to go away, find an
image editor and shrink a screenshot, which is a good way to lose the feedback that
prompted them to open the form. Keeping 10 MB for a bug report is a good way to fill a
disk. So an oversized upload is accepted and re-encoded down until it fits.

**Quality is spent before pixels.** The encoder tries full quality, then a floor
quality of 60, and only then starts narrowing the image, five bounded passes with a
floor of 640 pixels wide. A slightly softer screenshot still reads; a downscaled one
loses the small text that is usually the entire point of the screenshot. WebP size
tracks pixel count closely, so the overshoot predicts the scale factor and the square
root of how far over budget we are is a good first guess.

The common case costs exactly one encode, because almost every upload already fits at
full quality and the loop is never entered. At the floor of both quality and width the
image is returned as it is rather than refused: an upload already accepted should not
fail at the last step, and a 640-pixel WebP is far inside the budget in practice.

The stored `width`, `height` and `bytes` are what the encoder produced, not what was
uploaded, and the upload response reports those. `originalBytes` keeps the source size,
so how much was saved stays visible.

**The storage key is fixed at upload and never changes.** `attachments/{attachmentId}.webp`,
decided before the object is written.

**Pending-upload expiry is a lifecycle rule keyed on an object tag, not a key prefix.**
This is the decision that shapes the whole upload path, so the alternative is worth
spelling out.

The obvious design is `pending/{intentId}/…` for uploads and a copy to
`attachments/{submissionId}/…` at finalization, with a lifecycle rule expiring the
`pending/` prefix. It has a window that cannot be closed: the copy and the database
commit are not atomic. Copy first and the commit may fail, leaving bytes at a key no
row knows about. Commit first and the copy may fail, leaving a submission whose
screenshots are about to be deleted by the lifecycle rule.

Tagging removes the window. The object is written once, tagged `inlet-state=pending`,
and the lifecycle rule expires objects carrying that tag after a day. Finalization
retags it to `inlet-state=bound` *before* the transaction commits. If the retag fails,
the transaction rolls back and the intent stays usable. If the retag succeeds and the
commit then fails, the worst outcome is an orphaned object that nothing references,
never a submission with missing screenshots. And because the key never changes, the
asset URL is stable for the attachment's whole life, which is what FR-069 asks for.

The cost is a dependency on tag-filtered lifecycle rules. MinIO and AWS S3 both
support them; the rule is installed at startup and a backend that refuses it is
reported as a warning rather than ignored, because without it unreferenced uploads
would accumulate. An integration test asserts the rule exists and that binding retags
the object.

**Assets are streamed through the API, not served by presigned URL.** FR-069 requires
current authorization on every asset request. A presigned URL is authorization frozen
at signing time, and a stable presigned URL is a contradiction. The cost is that image
bytes pass through the application; at the stated capacity of a thousand submissions a
day that is not a consideration.

---

## 8. Deletion and asynchronous purge

**Records first, bytes later.** FR-027 allows exactly this, and section 12.3 requires
it: record deletion and object deletion are not one transaction. Deleting a submission,
a feedback database or a project removes the rows in one transaction and inserts the
storage keys into `storage_purge_queue` in the same transaction. The API reports
completion immediately, and the assets are already unretrievable because the rows that
authorized them are gone.

**Cascades live in the database**, declared on the foreign keys, so FR-024 and FR-026
are one `delete` statement rather than a hand-maintained sequence that a future
migration could get out of step with.

**The purge worker uses the database's clock**, not the process's. A row inserted with
`default now()` was invisible to a due-check that compared against `new Date()` when
the app's clock ran even slightly behind, which a test caught. See section 18.

**Backoff is exponential per row, capped at an hour, giving up after ten attempts.** A
permanently unreachable key becomes `status = 'failed'` with its last error, so it
stays visible to an operator instead of retrying forever or vanishing.

---

## 9. Authentication and credentials

**Sessions are opaque tokens in a signed cookie, hashed in the database.** Chosen over
a stateless JWT because sign-out and account changes must take effect immediately and a
single deployment has no reason to avoid a session lookup. The cookie is `HttpOnly`,
`SameSite=Lax` and `Secure` in production; `SameSite=Lax` is what stops a cross-site
form from posting with the session attached.

**Sign-in gives the same answer for an unknown account and a wrong password**, so it
cannot be used to discover which addresses have accounts. A test asserts the two
response bodies are byte-identical.

**Two credential types, stored differently on purpose.**

A **secret server key** is stored only as a SHA-256 hash and shown once (FR-084). A
fast hash is correct here: the value has 256 bits of entropy, so there is nothing to
brute-force, and lookup stays a single indexed query. Argon2 is for passwords, which
are low-entropy.

A **publishable client key** is stored as its value. It is designed to ship inside a
public bundle, so hiding it in the database would buy nothing and would stop the
management interface from showing an operator what to paste.

**Rotation replaces the value in place**, keeping the credential's ID and label. There
is no overlap window: a self-hosted deployment can redeploy its own client, and an
overlap would weaken the revocation guarantee of section 11. **Revocation** keeps the
row for the audit trail and clears the value, so no usable key is left on disk.

**Last-used is throttled to one write a minute per credential**, so a busy key does not
turn every request into a row update.

**The bootstrap is non-destructive.** If the configured admin already exists, its
password is left alone, so restarting with the variables still set does not silently
reset a password the operator has since changed.

---

## 10. Authorization

**One module, one calculation.** FR-074 requires the API, MCP and UI to enforce the
same effective role, so every route resolves access through `services/access.ts` and
nowhere else. `effectiveRole` is a pure function, unit-tested for all nine
project-role and database-role combinations, and is already correct for Release 2.

**A resource the caller cannot see is reported as missing, not forbidden**, so IDs
cannot be probed for existence. The one exception is the client feedback flow: a valid
project key pointed at another project's database gets `feedback_database_inaccessible`,
because the caller has proved it holds a real key and the distinction helps an
integrator who has mixed up two IDs.

**An explicit API key beats a session cookie on the same request.** An integrator
debugging in a signed-in browser means the key they sent.

---

## 11. Rate limits and the error model

**Limits are per-route and not configurable** (FR-088). Sign-in is ten attempts per
fifteen minutes; intent creation and finalization sixty an hour; uploads a hundred and
twenty an hour; form retrieval six hundred per five minutes; with a global thousand a
minute ceiling. The key is the project credential when one is present and the IP
otherwise, because a credential identifies a server-to-server integrator better than a
shared address does. The global ceiling counts a signed-in session of its own as well (§38.22): a team
shares the address of its office. No tighter limit counts a session, or each sign-in would allow ten more.

The routes that nobody authenticates for, which are signing in, invitations and hosted forms, count the
address and nothing the request says of itself (`perAddress`, `lib/rate-limit.ts`). Until December 25, 2026
they inherited the key above, which is read before anything has verified it: with a new invented
`Authorization` in each request, passwords could be guessed without a limit.

Every limit that counts an address counts an IPv6 one by its /64, which one host has to itself, and an IPv4
one whole, in either way of writing it (`addressNetwork`, `lib/ip.ts`): these routes, the ceiling, the
ceilings of ingest, the config fetch and the public email pages, and the limits of the support client.

A single test-only environment variable can disable them, and `loadEnv` throws if it is
set outside `NODE_ENV=test`, so the product guarantee holds in production. One
integration test runs with limits on and asserts they fire.

**One error handler for the whole API.** Section 9.5's shape is produced in exactly one
place. `ApiError` carries a stable code, and the code determines the HTTP status through
a single table in the shared package, so a code cannot drift from its status.

The handler also maps any framework error carrying a 4xx status into that shape. This
mattered: without it, a rate-limited request was reported as `500 internal_error`,
telling a client to retry when it should back off. See section 18.

---

## 12. Data export

**JSON preserves what is stored**, and adds a stable asset URL beside each screenshot
answer rather than replacing the attachment IDs, so a consumer can use either.

**The CSV flattening rules are written down** in `lib/csv.ts`, because FR-114 leaves
them to technical design and an undocumented flattening is a rule that changes by
accident. The full set is in `docs/API.md`; the decisions worth noting:

- Column headers are `<label> (<questionId>)`. The ID makes headers unique when two
  versions reuse a label and keeps a column traceable after a rename.
- Columns cover the union of questions across every version in the export, ordered by
  the newest version's authored order, with questions only present in older versions
  after. A single flat file therefore survives a form that changed shape.
- `clientContext` is flattened to `context.<dotted.path>` with zero-based array
  indices, which keeps arbitrary JSON usable in a spreadsheet.
- UTF-8 with a byte-order mark, because without it spreadsheet software mangles
  accents and emoji.

**Both exports carry the notice that screenshots are not included**, inside the
payload, so it cannot be missed by someone reading only the file.

---

## 13. Web application

**The API serves the built interface.** One origin, so the session cookie is
first-party and there is no CORS configuration to get wrong, and one container to
deploy. Release 6 added one deliberate exception, three paths wide, for the browser
crash SDK, which runs on somebody else's origin by definition: see section 24.12.

**The design follows PRD section 20.5 exactly**: zinc neutrals with one warm accent
(`#C2410C` light, `#FB923C` dark) used only for primary actions, active states and the
mark; Geist and Geist Mono; 0.5rem radius; dark mode designed alongside light rather
than derived from it; compact tables for submission lists; submission detail leading
with the screenshot.

**Enter and exit animations were removed** from menus and dialogs. Section 20.5 asks
for no motion beyond component transitions, and an animating menu item is one a user
can click a frame too early. Colour and opacity transitions stay.

**The builder holds the whole definition in local state and autosaves on an 800 ms
debounce.** Every control writes the complete element back, so there is no per-field
mutation path to keep in sync. The autosave response is written into the query cache
rather than triggering a refetch, which removes a render cycle per debounce. A pending
save is flushed on unmount, so navigating away does not lose the last edit.

**The reference renderer is a client application, not part of the interface.** It
authenticates with a publishable key, drives the four-call flow, and ships with its own
small set of CSS variables so a host can theme it. It carries no Inlet mark. Keeping it
in the repository means the client contract has a working implementation, and it is
what the browser tests drive end to end.

**The renderer validates with `aria-required`, not the HTML attribute, and the form is
`noValidate`.** A native `required` makes the browser block the submit event, so the
component's own validation never runs and the respondent gets a browser bubble instead
of the accessible error summary. See section 18.

---

## 14. Testing strategy

Three layers, each testing something the others cannot.

**Unit tests** cover pure logic with no I/O: answer validation, template validation,
canonical hashing, CSV flattening, ID generation, image validation, the role
calculation, and configuration parsing.

**Integration tests** run the real Fastify app, built by the same `buildApp` the server
uses, against a real PostgreSQL and a real MinIO. Real services rather than fakes
because most of what is worth testing is transactional: row locks for concurrent
finalization, cascading deletes, and object tagging against a live lifecycle rule. A
WASM or in-memory PostgreSQL cannot reproduce two transactions racing for a lock.

**End-to-end tests** run against the built artefacts through a real listener: one suite
drives the HTTP contract the way an integrator would, including real multipart uploads
and streamed asset responses; the other drives the management interface and the
reference renderer in Chromium, walking the whole operator journey of PRD section 7.

**PostgreSQL and MinIO run without Docker.** `embedded-postgres` unpacks genuine
PostgreSQL 18 binaries and the MinIO server binary is downloaded once, so `npm test`
works with no container runtime. This also turned out to be necessary: image pulls were
blocked from the network this was built on, which is exactly the kind of environment a
test suite should not depend on.

**Every test names the requirement it covers**, so the suite reads as a checklist
against the PRD rather than a pile of assertions.

---

## 15. Deployment

**One image.** The API serves the built interface, so the deployment is one container
plus PostgreSQL and object storage.

**Debian slim, not Alpine.** sharp's prebuilt binaries target glibc; Alpine would mean
compiling libvips from source on every build.

**Migrations run at startup**, controlled by `INLET_MIGRATE_ON_START`. Correct for a
single-container personal deployment: no separate migration step to forget. An operator
running several instances turns it off and runs `npm run db:migrate` themselves.

**Bucket and lifecycle rule are ensured at startup**, both idempotent, so a fresh
deployment needs no manual storage setup.

**Everything that differs between deployments is an environment variable**, so
switching to an external PostgreSQL or S3-compatible provider is configuration only,
as section 12.6 requires. Product limits are deliberately *not* environment variables:
they are part of the API contract and live in `packages/shared/src/limits.ts`.

**The container runs as `node`, not root**, and carries a health check that the
compose file waits on.

### 15.1 What building it actually found

The image went unbuilt through three releases, because container registry pulls were
blocked on the development machine. Every release report said so rather than implying the
deployment was proven. When pulls started working, building and running the stack found
three real defects in about ten minutes, none of which any test suite could have caught.

**PostgreSQL 18 refused to start.** The compose file mounted the data volume at
`/var/lib/postgresql/data`, which is correct for every earlier major version. The 18
image stores data in a major-version-specific directory under `/var/lib/postgresql` so
that `pg_upgrade --link` works without crossing a mount boundary, and it refuses to start
when it finds a volume at the old path. The whole stack was unstartable. The mount point
now carries a comment saying why it is where it is, because it looks wrong.

**The malware-scanning profile could not start on Apple Silicon.** `clamav/clamav`
publishes amd64 images only, on every tag, so the pull failed outright with "no matching
manifest for linux/arm64". Declaring `platform: linux/amd64` runs it under emulation,
which works and is slow; the comment points an arm64 deployment that genuinely needs
scanning at a clamd outside Docker instead.

**`INLET_SLACK_WEBHOOK_ORIGINS` was not passed through.** Release 4 added it and the
compose file did not, so the default worked but a deployment could not point at a
Slack-compatible relay without editing the file.

The lesson is narrow and worth stating: the tests prove the application, and only running
the deployment proves the deployment. Two of these three were in files no test imports.

---

## 16. Parameters the PRD left open

Section 17 lists recommended defaults and hands the final values to technical design.

| Parameter | Value | Reasoning |
| --- | --- | --- |
| `clientContext` ceiling | 16 KiB | As recommended. Measured on the serialized UTF-8 form, which is the only unambiguous way to measure it. |
| Screenshots per submission | 5 | As recommended. |
| **Image source size** | **10 MB** | Section 9.3 recommended 2 MB for both the upload and the stored object. Split into two: 10 MB accepted at the door, because a phone screenshot is routinely that big and refusing one loses the feedback. |
| **Stored image size** | **2 MB** | The recommended figure, kept where it matters. A larger upload is re-encoded down to fit rather than refused. |
| Decoded pixel limit | 25 megapixels | As recommended. Bounds decode cost. |
| Uploads per intent | 10 | As recommended. Bounds abuse independently of what a submission may reference. |
| **Submission intent lifetime** | **30 minutes** | The PRD calls intents "short-lived" but also suggests pending uploads expire 24 hours after intent creation. These are two different clocks and are separated here. Thirty minutes bounds one respondent's form session, which is what the intent authorizes. |
| **Pending upload expiry** | **1 day** | S3 lifecycle granularity is one day, so this is the floor. It is the storage backstop for bytes, not an access window: an expired intent stops authorizing uploads long before the lifecycle rule runs. |
| Session lifetime | 30 days, sliding | Not specified. A month is unremarkable for a management interface. |
| Text answer ceiling | 10,000 characters | Not specified. A question's own `maxLength` is what a respondent sees; this is the ceiling that limit may be set to. |
| Choice options | 2 to 50 | Not specified. Fewer than two is not a choice. |
| Pages per form, elements per page | 50, 100 | Not specified. Bounds on a definition that has to be validated and rendered. |

---

## 17. Known ceilings

Marked in the code with a `ponytail:` comment where they occur.

**The purge worker is an in-process timer.** Correct for one instance. Two instances
would both drain the queue and race on the same keys; the fix is a claiming query with
`for update skip locked`.

**Rate-limit counters are in memory.** Per-process, so a multi-instance deployment
would multiply the effective limits. `@fastify/rate-limit` takes a Redis store when
that day comes.

**The management interface ships as one JavaScript bundle**, about 190 KB gzipped. Fine
for an operator tool. Route-level code splitting is the answer if it grows.

**Asset bytes pass through the application.** Required by FR-069's per-request
authorization, as explained in section 7. At a thousand submissions a day this is not a
consideration; at a hundred thousand, short-lived presigned URLs issued after an
authorization check would be the compromise.

---

### 17.1 Slack keeps its own copy

A response deleted in Inlet is gone from the database and its screenshots are purged, but
a Slack message already delivered stays in the channel and in Slack's search index
forever. Inlet cannot retract it, and FR-064A's promise of permanent deletion does not
reach that far.

Naming it is the whole mitigation, so it is said in three places: beside the content
control in the interface, in the API guide, and here. It is also the reason the content
level is a setting at all rather than always-on.

## 18. Bugs found by the tests

Recorded because each one is a case where the implementation looked right and was not.

**Animated PNG was accepted.** The animation check trusted the decoder's page count,
and libvips reports an APNG as a single page. An animated PNG would have been stored as
its first frame, silently, against FR-099. Fixed by inspecting the container directly
for an `acTL` chunk, which covers every accepted format regardless of how libvips was
built. The fixture is a hand-assembled APNG with valid CRCs, because a fixture that is
not actually animated would make the test pass for the wrong reason.

**Rate-limited requests returned 500.** `@fastify/rate-limit` throws an error carrying
a 429 status, and the error handler fell through to a generic internal error, telling
clients to retry when they should back off. Fixed by mapping any framework error with a
4xx status into the section 9.5 shape, which is the root fix rather than a special case
for one plugin.

**The purge worker could not see rows it had just enqueued.** The due-check compared
`next_attempt_at` against the application's clock while rows were inserted with the
database's `now()`. With the app clock even slightly behind, a batch was skipped. It
would have self-corrected on the next tick, which is exactly why it would never have
been noticed. Both the due-check and the backoff now use the database's clock.

**An infected upload was reported as a server fault.** The malware scanner threw
`upload_failed`, which maps to 500, so an integrator uploading a file ClamAV rejected was
told the server had broken and should be retried. Retrying the same bytes can never
succeed. It now has its own code, `malware_detected`, at 400. The integration test had
asserted the 500 and so encoded the bug rather than catching it; the test now asserts the
status class, and the neighbouring case — a *required* scanner that is unreachable —
deliberately keeps `upload_failed`, because nothing was detected and the scanner being
down really is a deployment fault the client may retry. Found by running the real scanner
in the real deployment, which is the only place the two cases sit side by side.

**A native `required` attribute suppressed the renderer's own validation.** The browser
blocked the submit event, so the component's validation never ran and the respondent
got a browser bubble instead of the accessible error summary. Fixed with `aria-required`
and `noValidate`.

**The "required" switch in the builder had a generic accessible name.** Every switch
announced as "Question is required", so a screen-reader user could not tell which
question they were on. It now names the question.

**An optional-question marker ran into its label.** "Email for follow-upoptional" as a
single accessible name. Now separated.

---

## 19. Release 2: team, MCP and scanning

Everything Release 1 deferred is now built. The three items pulled forward then
(unpublish and rollback, CSV export, the stale-draft check) were already done, so
Release 2 was invitations, roles, MCP and malware scanning.

The bet Release 1 made paid off: the `invitations` and `feedback_database_memberships`
tables already existed, and `effectiveRole` was already written and unit-tested for all
three roles at both scopes. Release 2 added rows and routes, and changed no
authorization logic at all.

### 19.1 Invitations

**One table, three separate facts.** Redemption, revocation and expiry are three
columns rather than one status enum, because an Admin needs to see *which* happened to
a link that no longer works, and a single status would have to be derived anyway.
`invitationStatus` computes the four presentable states from those columns and the
clock.

**Redemption is one locked transaction.** `select … for update` on the invitation row
before deciding anything, exactly as finalization does. Two people opening the same
link at the same moment cannot both redeem it; one wins and the other is told the link
has been used. A test fires two concurrent redemptions and asserts one account is
created.

**An invitation cannot set the password of an existing account.** If the address already
has one, redemption is refused and the person is told to sign in first. FR-007 says the
grant does not depend on the address, but a link plus an address is not proof of control
*over* that address, and allowing it would turn any invitation into an account takeover.

**Redeeming while signed in as someone else is refused.** Journey 7.4 says a signed-in
redeemer gets the invitation attached to their account, which is what happens when no
body is sent. But a body naming a different address means the caller expected the grant
to go elsewhere, and silently sending it to the current session would give access to the
wrong person. The refusal names the account actually in play. This was found by a test:
the fixture was signed in as the operator while trying to create a colleague's account,
and the grant went to the operator.

**No email, by design.** Section 4 puts email delivery outside the MVP, so an Admin gets
a link and passes it on. That also means no delivery failures, no bounce handling, and no
SMTP configuration in a self-hosted product.

**The preview endpoint is public.** Someone should not have to accept an invitation to
find out what it grants. It reveals the role and the name of the scope, and nothing about
who invited them or who else has access; a test pins the exact key set of the response so
that cannot drift.

### 19.2 Roles and scopes

**No new authorization logic.** Every route still resolves access through
`services/access.ts`, and `effectiveRole` was already correct. What Release 2 added is
the routes that *write* memberships, and two invariants enforced in the service layer so
no caller can skip them:

- FR-014, the last Admin, checked before any downgrade or removal.
- FR-071A, a project Admin's access, checked before any database assignment.

**Promoting someone to project Admin clears their database overrides.** An override on a
project Admin can only narrow access they must keep, so leaving one in place would be a
row that means nothing and confuses the next reader. Removing someone from a project
clears them too, so no orphaned grant survives.

**A member listing reports both roles.** `role` is what is assigned at the scope asked
about; `effectiveRole` is what applies; `inherited` says which of the two it came from.
Without all three, a reader looking at a feedback database cannot tell whether someone is
a Viewer because the project says so or because this database says so, and those have
different consequences when the project role changes.

**Listing members needs Viewer, not Admin.** Section 9.6 marks *invite, change role and
remove* as Admin operations and says nothing about listing. Letting a Creator see who
else has access is useful and harmless. Invitations are Admin-only, because a pending
link is closer to a credential than to a fact about the team.

**The interface reads its own role out of the member list.** Rather than adding an
endpoint for "what may I do here", the access panel finds the current user's row in the
list it already fetched and hides what an Admin-only call would refuse. This came out of
a test: a Creator was shown role dropdowns that failed on use and an invitations section
that looked empty rather than restricted.

### 19.3 MCP

**A separate process over stdio, not an HTTP endpoint on the API.** Section 21.2 asks for
MCP "built as a thin layer over the Release 1 API", and `apps/mcp` is literally that:
every tool becomes one authenticated HTTP request. Nothing in it touches the database or
the object store. So MCP cannot acquire an authority the API does not already grant a
secret server key, and FR-123 holds by construction rather than by discipline. It also
means the MCP surface can change without redeploying the API.

Rejected: mounting a streamable-HTTP MCP transport inside the API. It would have shared
the process, which sounds simpler, but it would also have made it possible to reach past
the HTTP layer into the services, and the guarantee above is worth more than one fewer
process. *Superseded by section 27, which mounts the transport while keeping every tool
on the HTTP layer, so the guarantee holds and a remote client can connect.*

**Thirty tools, bounded by the matrix.** FR-121 is an upper bound: exactly the section
9.6 rows marked for a secret server key. So there is deliberately no tool to create a
project or manage credentials, and none to edit a submission. A test asserts the full
tool list and separately asserts the absence of each forbidden name, so adding one by
accident fails the suite.

Screenshot *upload* is the one permitted row not exposed, because it needs a binary body
that MCP is a poor fit for. The tool description points at the HTTP endpoint instead.

**Destructive writes require the name to be echoed.** Section 19 of the PRD asks for
safeguards on destructive writes. Annotating them `destructiveHint` tells a client to
flag them, but a hint is not a safeguard. So each destructive tool reads the resource
first and refuses unless the caller passes its exact name: the project's name, the
feedback database's name, the member's email, the submission's ID. An agent following a
vague instruction cannot delete a project without having read it, and a mistyped
identifier fails closed rather than deleting the wrong thing.

Rejected: a global `--allow-destructive` flag. It is a single decision taken once, far
from the action, and it protects nothing on the call that matters.

**Errors carry the stable code.** A tool failure puts `form_not_published` or
`stale_draft_revision` in the message, because an agent that sees the code can act on it,
where "the request failed" leaves it guessing.

**A publishable key is refused at startup.** It would otherwise fail on the first call
with `insufficient_scope`, which is a confusing way to learn you pasted the wrong key.

### 19.4 Malware scanning

**ClamAV over its own protocol, no client library.** clamd's INSTREAM command is a dozen
lines: the command, length-prefixed chunks, a zero length to end. A self-hosted product
should not carry a dependency to write them, and the protocol is stable.

**The source bytes are scanned, before anything decodes them.** WebP re-encoding remains
the control that stops a payload smuggled inside an image reaching storage, and it still
runs. Scanning adds what re-encoding cannot do: catch a file that is malicious in its own
right, and catch anything aimed at the decoder itself. A test asserts the scanner receives
the uploaded JPEG rather than the WebP it becomes.

**An outage is a configuration decision, not a code decision.** An infected file is always
refused. An *unreachable* scanner is refused only when the deployment sets
`INLET_MALWARE_SCAN_REQUIRED`, because whether a scanner outage should stop a product
collecting feedback genuinely differs between deployments. The default accepts the upload
and records `scanStatus: "error"`, so the gap is visible rather than silent.

**An unrecognised reply is treated as a failure, not a pass.** If clamd answers something
the client does not understand, the upload is not waved through. That is the direction to
fail in.

**Opt-in in the deployment.** ClamAV wants roughly 2 GB for its signature database, which
is a lot to impose on a personal deployment that may not want scanning. It is a Compose
profile, off unless asked for.

**Tested against a fake clamd that speaks the real protocol.** Stubbing our own function
would have proved nothing about whether the chunks are framed correctly, so the test
starts a TCP server that reassembles the stream and asserts the bytes arrive intact,
including a payload larger than one 64 KiB frame.

### 19.5 Bugs Release 2's tests found

| Bug | Consequence had it shipped |
| --- | --- |
| **Redeeming while signed in silently granted the access to the wrong account.** Journey 7.4's behaviour is right, but a body naming a different address was ignored rather than questioned. | An Admin pasting a colleague's link into their own browser would have given themselves the role and consumed the link, with nothing to say so. |
| **A Creator saw an Access tab they could not use.** Role dropdowns that failed on use, and an invitations list that rendered empty because the request was refused. | Someone would reasonably conclude there were no invitations, when in fact they were not allowed to see them. |

---

## 20. Release 3: hosted forms

A hosted form is a page Inlet serves at `/f/{slug}` that renders the published form and
collects responses. One link an operator shares, in an email, a webview, a help centre
or an iframe.

**It is an additional collection path, not a replacement.** The client API is untouched
and both work at once on the same feedback database. Everything below follows from that
decision, and a test asserts it directly: one response through the link, one through a
publishable key, two rows in the same place.

### 20.1 No second path to a stored submission

The hosted routes resolve a slug to a feedback database and then call exactly the same
`createIntent`, `uploadAttachment` and `finalizeIntent` services the key-authorized
routes call. Nothing about intents, payload hashing, answer validation, the retry
contract, version pinning, attachment binding or the purge queue is reimplemented.

That is the single most important choice in this release. A hosted form is a second
*door*, not a second *building*. If it had its own submission code, every invariant
Release 1 proved would need proving twice, and the two would drift. Instead a submission
carries no marker of having arrived through a link beyond its recorded client context,
and looks identical in the responses view, the export and the API.

**The slug is the credential.** No API key, no respondent account, no cookie. A slug is
therefore treated as a secret that will leak: it is rotatable, and rotation retires the
previous address the moment it returns. That is the revocation story, and it is the same
shape as rotating a project key.

**An unknown slug and a closed form are different answers.** An unknown slug is a 404,
because there is nothing there. A disabled or unpublished one is a real page that is
closed, and the respondent gets the operator's own message. A closed form returns no
questions at all, so disabling is also a way to withhold the form's content.

### 20.2 The page is a route, not a fall-through

`GET /f/{slug}` is its own route rather than letting the single-page app catch the path.
Two things have to happen per slug before any HTML is sent, and neither can happen in
the browser:

- **The framing headers.** `Content-Security-Policy: frame-ancestors` is only honoured
  on the document itself. A client-side check would be advisory, and an operator who
  chose "nowhere" would have been given a promise the browser never enforced.
- **The branding.** The accent, the corner radius, the typeface and the colour-scheme
  decision are injected as a `:root` block before `</head>`. Without it the page would
  paint Inlet's neutral defaults and then repaint in the operator's colours a round trip
  later. On someone else's branded form, a flash like that reads as a bug.

The same route swaps the shell's `<title>` for the feedback database's name, HTML-escaped,
and replaces the management interface's remembered theme class with the hosted one, so a
respondent never inherits an operator's dark mode.

**Inlet's own origin is always allowed to frame the page**, in every embedding mode. The
Share tab previews the real page in an iframe rather than re-implementing it, and an
operator choosing "nowhere" means nowhere *else*, not nowhere including their own
settings page.

### 20.3 Branding lives in the shared package

`packages/shared/src/branding.ts` holds the schemas, the limits, the reserved slugs and
the function that turns branding into CSS variables. The API validates with it, the
server-side injection renders with it, and the browser applies it. One definition means
the builder's preview cannot show something the page will not.

**The readable foreground is derived, never configured.** The contrast ratios of white
and black against a colour cross at a relative luminance of 0.1791, where both equal
4.58:1. So picking whichever is better always clears WCAG AA's 4.5:1 for normal text,
whatever accent an operator chooses. A unit test sweeps the RGB space and asserts it.
Leaving it as a setting would have let an operator ship an unreadable submit button.

**Only the accent is configurable; the neutral palette comes from the colour scheme.**
Asking an operator to pick six colours that work together is asking them to design, and
most will get it wrong. One accent on a considered neutral palette is brandable enough
and cannot come out broken.

**The variables go on the document root, not on a wrapper element.** The branded
background then reaches the edges of the page and of an iframe of any height, and the
server's injected block and the loaded configuration target the same thing.

### 20.4 The submitted context is bounded

The client API accepts arbitrary `clientContext` JSON, because the caller holds a
project key and is the operator's own code. A hosted form is a public page, so its
`context` is a fixed set of five fields with length caps: `source`, `userAgent`,
`language`, `viewport`, `embeddedOn`. Anything else is a 400.

Arbitrary JSON from a public page would be a way for anyone with the link to write
whatever they liked into an operator's stored data, and to grow it without limit. The
bounded object gives an operator what they actually need, which is where the response
came from and on what.

**Only the origin of the embedding page is kept.** A full address can carry personal
data in a query string, and the origin is the part that answers "which of our pages did
this come from". A test asserts an email address in a referrer never reaches storage.

### 20.5 No cookies, no storage

The page sets no cookie and reads no browser storage, and its API calls send
`credentials: 'omit'` explicitly. That is what makes it work in a third-party frame,
in a webview, and in a browser configured to block site data. A browser test asserts
all three of `document.cookie`, `localStorage` and `sessionStorage` are empty after a
complete submission.

The cost is that a respondent who reloads loses their answers. That is the right trade
for a short feedback form: storing a draft would mean writing to a device we told the
respondent we would not write to.

### 20.6 The intent opens on first need

The reference renderer opens a submission intent as soon as the form loads. A hosted
form does not: it opens one on the first upload or the first submit. A public link gets
opened by crawlers, link previews and people who change their mind, and an intent row
for every one of those is waste with a 30-minute expiry attached.

### 20.7 The logo is stored bound, not pending

Attachments are uploaded with an `inlet-state=pending` tag that a lifecycle rule expires,
and binding retags them. A logo has no intent to expire with, so it is written with the
bound value from the start and the lifecycle rule never applies to it. It is deleted with
its hosted form instead, and enters the same purge queue as attachments when a feedback
database or project is deleted.

Its storage key carries a timestamp, so replacing a logo never collides with a cached
one and the bytes at a given key never change. That is what lets the public logo route
be cached hard while the configuration route is `no-store`.

**A logo goes through the same image pipeline as a screenshot**, so the same
content-based format detection, animation rejection and WebP re-encoding apply. The
decoded limit differs, because a logo is a small mark and not a screenshot: 4
megapixels, against a screenshot's 25. The source and stored ceilings are the same 10 MB
and 2 MB, since the pipeline re-encodes anything large down to fit either way.
Generalising `processScreenshot` into `processImage(source, limits)` was
about a dozen lines and meant no second decoder path to audit.

### 20.8 Prefilling names questions by their own ID

`?el_7k2…=Good` prefills that question. A choice matches an option by ID *or* by label,
case-insensitively, because a link written by hand in an email is far more likely to say
`=Good` than `=op_7k2mnp4qrs8t`. A prefilled answer is an ordinary answer: shown,
editable, validated and stored the same way. Nothing is hidden and nothing is trusted.

### 20.9 The frame sizes itself

The embed snippet is an iframe plus six lines that listen for a `postMessage`. The page
observes its own document with a `ResizeObserver` and posts the height it needs, so the
embedding page never has to guess or measure across an origin.

The height is posted to `*`, because a form allowed to embed anywhere cannot know its
parent's origin, and a height is not sensitive. The snippet's own check is the one that
matters: it compares `event.source` against the frame's `contentWindow`, so another
frame on the embedding page cannot resize the form by posting the same message.

### 20.10 Bugs Release 3's tests found

| Bug | Consequence had it shipped |
| --- | --- |
| **Uploading a logo discarded unsaved branding edits.** The logo and the enable switch save on their own, and adopting the server's answer replaced the whole editor state. | An operator typing a custom address, then uploading a logo, would silently lose the address and the Save button would go quiet as though there were nothing to save. |
| **The management preview was blocked by the operator's own embedding choice.** `frame-ancestors 'none'` applied to Inlet's origin too. | Choosing "nowhere" would have left the Share tab showing an empty box with a console error, and an operator with no way to see their own form. |

---

## 21. Release 4: Slack notifications

A feedback database can post to Slack when a response arrives, through an Incoming
Webhook. It is the first outbound HTTP the product makes: before this, the only egress
was the S3 client and a raw TCP connection to ClamAV. Most of the design is therefore
about that egress rather than about Slack.

**The governing rule: Slack being down must never change whether feedback is collected,
and must never be visible to a respondent.** Nothing on the request path talks to Slack at
all. Finalization writes one row to a queue and returns; a worker delivers later. Three
independent things enforce it, which is deliberate: there is no `fetch` reachable from
`intents.ts`, the worker is started only in `server.ts` so the entire integration suite
proves Slack is not on the request path, and a test points a webhook at a dead port and
asserts the submission is still stored and the response byte-identical.

### 21.1 The queue is the purge queue, with three deliberate differences

`storage_purge_queue` was the obvious model, and copying it verbatim would have been a
bug. It selects due rows with no claim, which is safe only because deleting an object
twice is a no-op. A Slack message cannot be unsent, so:

- **Rows are claimed, not selected.** One statement updates the rows it selects
  `for update skip locked`, so two workers cannot take the same delivery.
- **`attempts` increments on claim, not on failure.** A worker killed mid-send has already
  spent an attempt and cannot spin. The claim doubles as a sixty-second lease, which
  removes any need for a `sending` state or a stuck-row sweeper.
- **A delivered row is marked `sent`, not deleted.** That keeps the unique index on
  `submission_id` meaningful for the row's whole life and leaves an audit line. The table
  grows with `submissions` and cascades away with them.

Delivery is **at-least-once**. Incoming webhooks have no idempotency key, so a crash
between a 200 and the mark-sent commit re-sends. A duplicate message is cosmetic; a lost
notification is invisible and therefore worse. The likeliest cause of one is not two
instances but an ordinary deploy, so the worker's stopper returns a promise and is awaited
before the pool closes — the one place this differs from the purge worker's fire-and-forget
shutdown.

### 21.2 Enqueue inside the transaction, behind a savepoint

The insert goes after the submission insert, inside the same transaction, which buys three
things at once. A retried finalization cannot enqueue twice, because the duplicate path
returns from `replayFinalized` long before that line. A rollback anywhere above discards
the queue row with the submission, so there is never a notification for a submission that
does not exist. And it is the single place both the client API and the hosted form pass
through, which is what stops this from becoming the second code path section 20.1 exists
to prevent.

**The savepoint is load-bearing, not caution.** Postgres aborts an entire transaction once
any statement in it errors, so a plain `try`/`catch` around a broken notifications query
would still lose the submission. A nested Drizzle transaction issues a `SAVEPOINT`, and
rolling back to it leaves the submission intact. A test adds a failing check constraint to
the queue table and asserts the submission is still stored.

The enqueue is also **one conditional statement** — `insert … select … where exists (… and
enabled)` — rather than a read then a branch. That costs no extra round trip and means
switching notifications on does not fire every historical submission at the channel.

### 21.3 The message is rendered at send time

The queue row holds two identifiers and nothing else. Rendering at delivery rather than at
enqueue makes three awkward cases correct for free:

- A submission deleted before delivery has nothing to render, and the row cascaded away
  with it. An operator who deleted a response does not want it echoed into a channel
  afterwards.
- Notifications switched off between enqueue and send send nothing. The setting in force
  at delivery is the one that applies.
- Lowering the content level applies to deliveries already queued, which is the safe
  direction.

A snapshot design would have delivered the content of a deleted submission, and stored
every answer twice.

### 21.4 Answers travel by default, the email address does not

This was the operator's call, taken against the recommendation to default to a link only.
The argument for it is real: a notification that says only "a response arrived" is not
worth reading on a phone, and a self-hosted product's owner is entitled to decide what
leaves their own server.

What the recommendation was protecting is kept in two other ways. The collected email
address has its own separate level, because it is the one field that identifies a person
and PRD section 12.2 treats it accordingly. And the consequence is stated where the
decision is made rather than buried here: Slack keeps its own copy, and deleting a
response in Inlet does not unsend a message.

**One enum, not two booleans.** `link_only`, `answers`, `answers_with_email` makes "the
email address but not the answers" unrepresentable rather than merely discouraged.

The observed IP address and the client context are never sent at any level. They are the
highest-risk and lowest-value fields to put in a channel, and the deep link is one click
away.

**The fallback `text` is content-free at every level.** That string is what Slack shows on
a lock screen and in a channel list, which is the least controlled surface it has.

### 21.5 Respondent text is escaped; operator text is not

This is the highest-risk thing in the release, and it is not an operational risk. Slack
reads `<!channel>`, `<!here>` and `<@U0123>` as notifications, and `<https://x|text>` as a
link with arbitrary anchor text. Without escaping, anyone who can open a hosted form could
ping an entire workspace, or deliver a plausible password-reset link into the operator's
channel attributed to the operator's own feedback tool.

Escaping exactly `&`, `<` and `>` is Slack's documented answer and defeats all of it. Two
details matter. It is deliberately **not** `escapeHtml`, which also escapes quotes and
would render them literally as `&quot;` in the channel — a plausible and wrong reuse.
And respondent text additionally goes in `plain_text` blocks, so even if the escaping were
ever removed Slack would not parse a mention out of it.

The operator's own heading is left unescaped, because `<!here>` there is a feature. That
split is why the heading is operator-only and never interpolates respondent data.

**Truncation is by code point.** `slice` cuts by UTF-16 unit and splits a surrogate pair,
emitting a lone surrogate into the payload. Emoji in feedback are ordinary, not
theoretical. The final size guard measures bytes, not characters, because three hundred CJK
characters are nine hundred bytes.

### 21.6 An exact-origin allowlist is the whole SSRF answer

The server POSTs to an operator-supplied URL, and the compose stack has Postgres and MinIO
on a resolvable network. So the attacks are real: internal services, cloud metadata at
`169.254.169.254`, decimal and IPv6 address literals, credentials before the host, a
lookalike domain, a redirect to somewhere private.

`INLET_SLACK_WEBHOOK_ORIGINS` defaults to `https://hooks.slack.com` and every one of those
fails on it. There is no private-address denylist to get wrong, no IPv6-mapped-IPv4 edge
case and no DNS-rebinding window, because a host that is not on the list never receives a
request. Two more bounds on the send itself: `redirect: 'manual'` with any 3xx treated as
terminal, since Slack never redirects and following one is how a request ends up somewhere
nobody chose, and `AbortSignal.timeout(5000)`, which is mandatory rather than tidy because
undici has no total-request timeout and its defaults let a peer hold a connection for
minutes.

The URL is re-checked immediately before every send. That second check is not decoration:
it covers a row written before the validator existed or edited directly in the database, and
a test inserts exactly such a row and asserts nothing is sent.

**Both reviews argued the allowlist should be a test-only override with a hard production
guard, rather than real configuration.** The operator chose configurability, for
Slack-compatible relays. The residual risk is therefore named here: every origin in that
variable is somewhere this server can be made to send a request, so widening it is a
security decision. The send-time re-check limits the blast radius to origins someone
deliberately added.

### 21.7 The webhook URL is a credential stored in a column

It is a bearer token the server must replay, so unlike a password or a secret server key it
cannot be hashed. Encrypting it would put the key in the same environment as
`INLET_DATABASE_URL`, on the same host, read by the same process, and defend against
exactly one scenario: a stolen dump without the environment. The database already holds
every submission, which is the more sensitive asset. So it is stored as it is, and a
`ponytail:` note names envelope encryption as the upgrade path.

What that buys has to be paid for in never echoing it. The response schema has no
`webhookUrl` field at all, and responses are serialized through that schema, so the field
being absent is a structural guarantee rather than a convention. `webhookUrl` and
`*.webhookUrl` are in the pino redaction list. `lastError` is built from a classifier —
`timeout`, `network`, `http 500`, `slack: no_service` — never from a forwarded error
message, because a DNS failure carries the host and `lastError` is rendered in the browser.
The browser never holds a copy either: the input is write-only and, unlike the hosted-form
panel, the value is deliberately kept out of the query cache.

A test pins a sentinel URL and asserts it appears in none of the settings response, the
submissions list, the JSON export, the OpenAPI document, or `lastError` after a forced
failure.

**Residual risk, stated plainly:** any Creator or Admin, and anyone with a database dump,
obtains a live credential that can post into the operator's Slack channel. It is post-only
— it cannot read Slack, list channels or read other messages — and one click in Slack
revokes it. That narrow capability plus one-click revocation is what makes a column
acceptable; a read-capable credential would not be.

### 21.8 An API key can configure notifications but cannot install a webhook

The one asymmetry with every other settings route. A leaked secret server key can already
read and export every submission, so this is not an escalation of access. But a webhook it
installed keeps delivering to the attacker's channel after the key is revoked, which turns
read access into persistence. Requiring a signed-in person for that one field removes the
vector and costs five lines. Reading the settings and changing the harmless fields stay
open to a key, so MCP is still useful.

### 21.9 What the operator can see when it breaks

A silent dead integration is how a feature like this betrays someone, so the failure is
recorded in three places with three jobs. The queue row keeps `status`, `attempts` and
`lastError` as forensics, and a failed row is never deleted. The settings row keeps
`lastDeliveryAt`, `lastErrorAt` and `lastError`, which is the one query the panel needs and
renders as either "Last delivered two minutes ago" or "Slack refused the last message:
no_service". A log line carries the delivery ID and the reason, and never the URL or any
answer.

Anything only a person can fix stops after one attempt rather than retrying five times
against a webhook that was deleted. Being throttled is the opposite case: a 429 gives the
attempt back, because otherwise a busy channel would drive a perfectly good notification
into `failed`.

### 21.10 A test message, because the alternative is waiting and wondering

`POST .../slack-notifications/test` delivers synchronously rather than through the queue.
The operator has just pasted a URL and is standing there; a queued test would defeat the
point. It uses the saved settings so it tests what is configured, and placeholder content
so testing an integration can never expose a respondent. It carries a route-level rate
limit, because it is the one endpoint that makes the server issue an outbound request on
demand.

### 21.11 Fake Slack, not a mocked sender

The suites talk to an `http.createServer` that speaks Slack's real contract: 200 with the
body `ok`, or a plain-text error code. That follows the fake clamd in `malware.test.ts` for
the same reason — stubbing our own function would prove nothing about whether the request
is shaped right, the response read correctly, or the taxonomy applied. The fake is reached
through the origin allowlist rather than around it, so the allowlist is exercised too.

Two tests are worth naming. One fires two batches concurrently and asserts Slack received
one message, which fails immediately if anyone rewrites the claim query as the purge
queue's plain select. The other has the fake never answer, and asserts the batch returns in
about five seconds rather than minutes.

The user's real webhook is used exactly once, by hand, and never from a suite.

---

## 22. The mark, and the responses list

PRD section 24 and the revised section 20.4 are the requirements; this section is the
reasoning behind them, including two things that changed shape while being built.

The interface had been correct and anonymous: shadcn defaults, zinc neutrals, one warm
accent, and a mark that was very nearly lucide's `log-in` icon. Section 13 records the
tokens; this section records what changed once someone looked at the result.

### 22.1 The mark carries the name, not a category icon

The old mark was a rounded rectangle with a gap in its left edge and an arrow entering
through it. Two problems, both fatal for a mark: an arrow entering a box is the
universal sign-in glyph, and the gap — the only part carrying the idea — closed up
below 20 pixels, which is where a favicon lives.

The mark is now the depth contours of a bay narrowing inland: three nested lines,
stopping at the open mouth. Same 32-unit box, same single stroke weight, same
monochrome rule.

**The favicon drops the innermost line and takes a heavier stroke.** Three contours at
16 pixels close up exactly as the old gap did. Rather than adding a size prop nobody
else needs, `public/favicon.svg` carries the two-contour form and both files carry a
comment pointing at the other.

**It was chosen partly for what it is not: a single solid shape.** A solid mark is more
robust at small sizes, and that was the runner-up. The contours won because the same
path redraws at any size as a watermark in an empty state or a band behind a hosted
form's header, which a solid shape cannot do. That reuse is the difference between a
logo and an identity.

### 22.2 Four tabs, because three of the seven were not tabs

The feedback database page had seven: Responses, Integrate, Share, Notify, Versions,
Access, Settings. Four of the seven were configuration, which made the row read as a
settings menu with the actual work hidden at one end.

They are now Responses, Form, Collect and Settings. Versions is what the form has
looked like, so it became Form. Integrate and Share are both ways feedback gets in, so
they became Collect. Access and the feedback database's own settings became Settings.

**Slack sits under Settings, not Collect.** The first grouping put it with Integrate and
Share on the reasoning that all three are integrations. That was the wrong axis: Collect
is how a response gets *in*, and a notification is how it gets *out* again once
collected. Grouping by "things involving an external system" would eventually put
exports there too.

**Both grouped tabs have a sub-nav rather than stacked panels.** Stacking was the first
attempt and it was worse than what it replaced: panels that each save independently, one
under another, mean several Save buttons down one page. Collect and Settings each carry
sub-tabs, driven by the same `panel` search parameter, and a `panel` that does not belong
to the tab being shown falls back to that tab's first panel rather than rendering
nothing.

**Every old address still lands on the exact panel it used to open**, not merely on the
group: `?tab=notify` resolves to `?tab=settings&panel=notifications`. The address is then
*rewritten* with `replace: true`, so a reader who bookmarks it again gets a tab that
exists. These addresses are in bookmarks, in Slack messages and in this documentation,
and the browser tests navigate to them directly — which makes them the redirect's own
test.

### 22.3 The response is the row

The list was a table whose widest column was a truncated grey line between a date and
two counters. The response — the only content on the page — was the least legible thing
on it.

A row now leads with the rating the respondent chose as a chip, then what they typed at
reading size, then the screenshot as a thumbnail, then when it arrived. `answerPreview`,
which flattened both answers into one string for a single table cell, was replaced by
`answerSummary`, which returns them apart. Both still read labels from the version the
submission was answered against (FR-065).

**A thumbnail is resized on read, not stored twice.** `GET /v1/attachments/{id}?width=88`
re-encodes the stored object narrower. Storing a second variant would mean a second
object to tag, purge and keep in step with the first, for bytes that are cheap to
recompute from something already bounded at 2 MB.

**Screenshots are now ordered.** `attachmentsForSubmissions` and the submission detail
both selected attachments with no `ORDER BY`, so a submission's screenshots could come
back in a different order between two loads. Harmless until a list picks "the first
one" to show as a thumbnail, at which point the thumbnail would change on refresh. Both
queries now order by `(created_at, id)`.

### 22.4 Unread is per reader, so it lives outside the submission

A response belongs to the feedback database; "have I seen it" belongs to a reader, and
two people reading the same feedback database read it separately. So `submission_views`
holds one `seen_at` per (reader, feedback database), and the list reports
`unread: { since, count }`.

**A reader's first visit reports nothing unread.** The row is created at `now()` on
first read, so opening a database with a year of history does not present four hundred
unread responses. The same is true of a secret server key, which is a program and not a
reader: its `since` is always null.

**Reading the list does not move the marker; a separate call does.** This was the one
real design trap. If a read moved it, the second page of an unread-filtered list would
be measured against a boundary the first page had already moved, and a background
refetch would clear the dots the reader was looking at. So `POST …/submissions/seen` is
explicit, and the interface calls it when the reader *leaves* the list rather than when
they arrive — marking on arrival would erase the dots in the same breath as drawing
them.

The client also freezes the boundary it was given in component state, so narrowing or
paging never moves the dots underneath the reader.

### 22.5 A bug the switcher walked into

**Listing a project's feedback databases was a 500 for every Creator and Viewer.**
`listAccessibleDatabaseIds` builds the "reachable through a database assignment alone"
branch as a left join onto `project_memberships` whose condition reads
`feedback_databases.project_id`, followed by the inner join that brings
`feedback_databases` into scope. Postgres only lets a join condition reference tables
already joined, so the statement was rejected outright — not a wrong answer, an error.
Reordering the two joins fixes it.

A project Admin short-circuits before that query and sees everything, and the
management interface only reached the route from the project page, so it had gone
unnoticed. The header switcher calls the same route from every feedback database page,
which is how it surfaced. `roles.test.ts` now lists a project's feedback databases as a
Viewer; without the reorder it fails with a 500.

### 22.6 Kept off the list

**Sentiment colour.** A red chip for "Not great" would have meant a new colour
role — the palette's `destructive` means a dangerous action, not a bad review. The
emoji the operator put in their own form already carries the sentiment, and it is
their data rather than our interpretation of it, so the chip stays neutral.

**A response volume chart.** It would have been the only number on the page nobody
asked for.

---

## 23. What the PRD conformance audit found

The PRD was split into a Foundations page and one page per capability in September
2026, and the shipped code was then read back against the two pages that describe what
already exists. Almost all of it held. This section records the four places it did not,
because each one is a small change whose reasoning is worth keeping, and because three
of the four had passing tests sitting beside the hole.

### 23.1 Hosted forms were serving Inlet's favicon

FR-144 says a hosted form never displays Inlet's own brand to a respondent, and the
page was built carefully to honour it: the operator's title, the operator's colours in
the first paint, no Inlet link anywhere in the body.

The page is the management interface's `index.html` with three substitutions applied,
and that file has a `<link rel="icon">` pointing at the Inlet mark and a
`<meta name="description">` reading "Inlet, the self-hosted feedback collector." Neither
is in the body, so neither was substituted. Every hosted form has been showing our mark
in the browser tab, and handing our descriptor to every chat client that unfurled the
link.

Two tests covered this requirement and both passed: one asserted the `<title>`, the
other that no *link element* named `/Inlet/` was rendered. Both were looking at the
body. The lesson is not that the tests were weak — it is that "no Inlet branding" is a
claim about the whole document, and the assertions were about the part of it that the
code under test had been written to change.

The stripping is a regex over `rel="icon"` and `name="description"` rather than a
literal replace, because the bundler is free to rewrite an asset href and a hosted page
that quietly regained our favicon would read as a build artefact rather than as the
requirement breach it is.

What replaces the icon: the operator's logo where they have uploaded one, and nothing
at all where they have not. A neutral Inlet-supplied mark was rejected — anything we
ship in that slot is our brand sitting on their form, which is the thing FR-144
forbids. An empty slot leaves the browser's own blank-page glyph, which belongs to
nobody.

### 23.2 The hosted form limit counted addresses, not forms

FR-149 asks for limits "per requesting address and per slug". The routes carried tight
per-route caps and a comment saying they were keyed both ways, but the key generator
returns `key:<credential>` or `ip:<address>`, and a hosted form sends no credential. So
the limit was per address only: one caller was bounded and one form was not, which is
the wrong way round for a public link. A thousand addresses against one slug — the
shape this abuse actually takes — met no limit at all.

The slug is now a second limiter, keyed on the slug alone, that a request has to clear
in addition to the address one. It guards intent creation and finalization, not
uploads: an upload needs an intent and an intent accepts at most ten of them, so
bounding intents per slug already bounds every upload per slug, and counting uploads
would only punish a form whose respondents attach a lot of screenshots.

`@fastify/rate-limit` exposes `createRateLimit` for exactly this — a checker callable
from a hook, so the plugin's store and window logic are reused rather than
reimplemented. One trap in it cost a debugging round: the returned verdict's
`isAllowed` is true **only** for an allow-listed key. An ordinary request under the
limit comes back `isAllowed: false, isExceeded: false`, so reading `isAllowed` alone
refuses every request. The first version of this did, and the test written alongside it
caught it on the first run.

### 23.3 The purge worker drained without a lease

Section 12.3 says both background workers drain their tables with row locks. The
notification worker does. The purge worker took its batch with a plain `select` and a
comment explaining why that was acceptable: deleting an object twice is a no-op, so two
workers racing on the same keys harms nothing.

That reasoning is right about the bytes and wrong about the bookkeeping. Two workers
that claim the same row both advance its attempt counter and both push its backoff, so
a queue under a storage outage exhausts its ten attempts at twice the rate the backoff
intends and gives up roughly when it should have been on its fifth try.

It now uses the same atomic claim the notification queue uses — one
`update … where id in (select … for update skip locked) returning …`, leasing rows for
sixty seconds by pushing `next_attempt_at` forward. No lock is held across the S3 round
trip, and a worker killed mid-batch has already spent its attempt, so nothing spins.
The two queues now differ only in what they do with the rows they claim.

Writing the test for this was more interesting than writing the fix. The obvious version
— run two batches concurrently, assert no key was handled twice — passed against the
old plain `select` as well, because with a five-millisecond stub the first batch
finished before the second one started and there was never any concurrency to observe.
Raised to fifty milliseconds it fails against the old code with `expected 12 to be 6`
and passes against the new. A concurrency test that never achieves concurrency is worse
than no test: it reports a guarantee nobody is providing.

### 23.4 MCP could not ask for a thumbnail

Section 24.6 grants a secret server key a resized screenshot and FD-021 asks for one
tool per permitted HTTP operation. The HTTP API takes `?width=` bounded to 16–512;
`get_screenshot` did not expose it, so an agent could only pull full-size images. A
parameter, not a decision.

The gap is worth noting anyway: it is the shape FD-021 exists to catch, and it appeared
because the width was added for the responses list — a web concern — and the tool
surface was not re-read afterwards.

### 23.5 Left alone

**The retention setting.** A row in the 9.6 matrix and FD-004, with no column, service,
route, tool or interface behind it — the only matrix row with nothing at all. It is a
feature rather than a defect, and FD-004 defines its per-type defaults and bounds, so it
belongs with the typed-database work in Release 6 rather than ahead of it.

**Everything numbered FD.** Typed databases, the delivery kind, the third membership
scope, `inlet-sdk`. The Foundations page already says these are Release 6, so their
absence is a plan, not a gap.

### 23.6 Two pieces of wording, corrected in the PRD rather than the code

**FR-163 no longer exists.** The rewrite folded the Slack origin allowlist into FR-157
and dropped the old number, which five citations in the source and tests still used.
Re-cited; the requirement is unchanged.

**Pending uploads are tagged, not prefixed.** Section 9.3 said uploads live "under a
per-intent pending prefix". They do not: they carry an object tag, deliberately, because
an attachment's storage key is fixed at upload and never changes, which is what makes
its asset URL stable for life (FR-069). Binding retags in place instead of copying to a
second prefix, so there is no window in which the bytes live at a key the database does
not know about. The code was right and the sentence was wrong, so the sentence changed.

## 24. Release 6: Crash Reports

The Crash Reports PRD (`docs/prd/crash-reports.md`) is implemented in the order the data
flows: the contract both ends share, then the tables, then ingest, then reading, then the
interface and the SDK. This section records the choices as they are made; each subsection
names the requirements it serves and what was rejected.

### 24.1 One envelope module, shared by the server and the SDK

`packages/shared/src/crash.ts` holds the section 9.1 schema, the CR-021 normalizer and
the CR-020 fingerprint. The API validates with it; the SDK will enforce the same bounds
before queueing and compute the same fingerprint for its client-side dedupe (CR-099). The
PRD asks for this so the two cannot drift (section 11, Security). It also means a bound is
changed in exactly one place.

- **`strictObject` is the whole of CR-011.** An unknown top-level key is a zod issue with
  the key's path; the route turns that into `unknown_field` naming it. No allowlist to
  maintain beside the schema.
- **The message is the only field that is truncated rather than rejected.** It is the one
  thing a client cannot bound ahead of time, and losing a crash report over a long message
  helps nobody. Everything else is a hard bound: a client that sends 31 frames is
  misconfigured, and a `400` says so.
- **The fingerprint hashes length-prefixed parts, not a joined string.** `["a","bc"]`
  and `["ab","c"]` must not collide. SHA-256 through WebCrypto, because the SDK runs in
  browsers; Node's `crypto.subtle` gives the same bytes, so a test can assert the SDK and
  the server agree byte for byte.
- **Normalization order is fixed and tested.** Quoted strings first, so a path inside
  quotes becomes `<str>` not `<path>`; URLs before paths and hex; emails before hex;
  timestamps before integers; UUIDs before hex. Each placeholder is distinct, so
  "user <uuid> not found" and "user <email> not found" stay two bugs. *Rejected:* one
  `<x>` placeholder for everything, which is what Bugsink does. It over-groups messages
  that differ only in which kind of token they carry.
- **Custom kinds require no conditional block.** CR-012 names the built-in kinds; an
  integrator's own kind carries whatever it likes and fingerprints on the kind alone plus
  whichever block it did send.
- **`CRASH_GROUPING_VERSION` is a constant in this file.** Change the normalizer or the
  frame rule, bump it; a crash database records the version it was created with and is
  grouped with that forever (CR-023). Version 1 is the only version, so there is no
  per-version branch yet; when version 2 exists it is a `switch` on the database's column.

### 24.2 Tables

Six new tables and one hourly counter, all under `crash_` (`apps/api/src/db/schema.ts`,
migration `0005_crash_reports.sql`). Three existing tables changed, additively:

- **`notification_deliveries` gains `kind`** (FD-006) with the default
  `submission_received`, so every existing row keeps its meaning; `submission_id` becomes
  nullable and `crash_group_id` arrives beside it. The worker renders by kind. *Rejected:*
  a second queue for crash deliveries. FD-006 says adding a kind adds a renderer, never
  a queue, and the claim-and-lease logic of section 21.1 is the part nobody wants twice.
- **`slack_notifications.feedback_database_id` lost its foreign key and kept its name.**
  The column now holds either an `fdb_` or a `cdb_` ID; the prefix says which table it
  names. Renaming the primary key column to `database_id` would have been tidier and would
  have bought nothing but a rewrite of every query in `notifications.ts`. Deleting a crash
  database removes its settings row in the deletion service instead of by cascade.
- **`invitations` gains `crash_database_id`** as the third scope (FD-007). Exactly one of
  the three scope columns is set; the check lives in the service, as it did for two.

Choices inside the crash tables:

- **The daily rollup is keyed on (group, day, release, OS, environment).** CR-048 wants
  the database-wide timeline to honour the list filters; a rollup per group per day alone
  could not be filtered by release or OS without scanning reports. Five columns is the
  smallest key that answers every CR-048 filter except user ID and text query, which read
  the groups table. *Rejected:* separate rollups per dimension, three tables where one
  serves.
- **`latest_report_id` has no foreign key.** Eviction may remove the report a group names;
  the reader tolerates a dangling pointer and falls back to the newest retained report.
- **Releases store `build` and `channel` as empty strings, not nulls**, so the unique
  index on `(database, version, build, channel)` behaves; PostgreSQL treats two nulls as
  distinct in a unique index.
- **Dropped counts are hourly rows, not a rolling counter.** "The last 24 hours" (CR-004)
  is a sum over at most 24 rows and the daily pass deletes older ones. A single counter
  would need a decay rule nobody would trust.
- **There is no IP column on reports** (CR-015), and no way to add one by accident: the
  ingest route never reads the request address.

### 24.3 Ingest over HTTP

- **The envelope is validated after the body is parsed, in `parseEnvelope`, not by the
  route's body schema.** Fastify's zod type provider would answer with the generic
  `validation_failed`; the PRD wants three distinct codes. Order inside the function: a
  non-object is `invalid_envelope`; over 64 KiB re-serialized is `envelope_too_large`; a zod
  `unrecognized_keys` issue at the root is `unknown_field` naming each key; every other issue
  is `invalid_envelope` with the dotted path. The route's `bodyLimit` is 96 KiB, so a 65 KiB
  envelope reaches the size check and gets the specific code rather than Fastify's 413.
- **A batch is fifty independent transactions, not one.** CR-014 says every valid item is
  stored even when others fail; one transaction could not do that without savepoints per
  item, and the per-item transaction already exists. A batch of fifty is fifty database
  round trips; at the PRD's volumes that is fine, and the SDK batches to save HTTP requests,
  not database work.
- **The rate limiter runs before the transaction** and counts a report only when it is
  admitted, so a client in a `429` loop does not extend its own penalty. The limiter's
  answer travels as an `ApiError` detail named `retryAfter`; the route copies it into the
  `Retry-After` header. *Rejected:* `@fastify/rate-limit` on the route, which keys on the
  client address and cannot see the fingerprint.
- **`isNewGroup` is false on a repeated `eventId`.** CR-013 says a repeat returns the
  original report and group IDs and changes nothing; reporting `isNewGroup: true` a second
  time would make an SDK announce the same group twice.
- **The routes are registered without a prefix**, so management lives under `/projects` and
  ingest under `/crash-databases` as section 7.2 proposes, from one file.

### 24.4 Reading and triage

- **One filter builder, two targets.** `groupWhere` produces the WHERE fragment on the
  groups table; `dailyWhere` produces the matching fragment on the rollup and, when a
  group-only filter is present (state, kind, text, user, arch), nests `groupWhere` in an
  EXISTS. The list, the total, the sparklines and the CR-048 timeline all read through these
  two, so a filter cannot mean one thing in the list and another in the chart.
- **Release, OS and environment filter through the rollup, not the reports.** A group
  "is on release X" when it has a rollup row for X. This is what makes CR-082 hold for
  filters too: evicting reports does not drop a group out of a release filter. *Rejected:*
  filtering through `crash_reports`, which is faster to write and wrong after eviction.
  The one exception is `arch`, which the rollup does not carry, so it reads reports and is
  documented as approximate once eviction has run; adding arch to the rollup key was
  judged not worth a sixth key column for a filter the PRD lists last.
- **New groups per day comes from `crash_groups.first_seen_at`**, not the rollup. The
  rollup counts reports; a group's birth is a property of the group. One `GROUP BY` on an
  indexed column at database scale is cheap.
- **Sparklines are one query for the whole page**, a `GROUP BY (group, day)` over the page's
  IDs, then distributed in memory. Fifty groups is one round trip, not fifty.
- **Resolving clears `regressed`; ignoring and reopening keep it.** The flag is history
  ("this came back once") until a developer claims a fix; CR-028 reads the same way.
- **Resolving in a release the database has never seen is an error**
  (`crash_release_not_found`), not a silent create. Release order is first-sighting order
  (CR-030); inventing a release at resolve time would give it an order that says nothing.
  The developer resolves without a release, or ships first and resolves after the first
  report from the new version arrives.
- **Bulk state changes refuse unknown IDs** rather than skipping them; a multi-select in
  the interface that silently did less than asked is worse than a 404.
- **`stats?by=release|os|environment` returns the timeline plus a breakdown.** It was
  first left out as redundant with the releases list; the conformance audit put it back
  because CR-046 names it, and because the Groups tab's OS and environment selects need the
  list of values a database has actually seen, which is exactly this query.

### 24.5 Slack messages for crash groups

- **The delivery claim carries `kind` and dispatches to a renderer.** `render` handles
  `submission_received` exactly as before; `renderCrash` handles the two crash kinds. The
  queue, the claim-and-lease, the retry contract and the send path are untouched (FD-006).
- **Rendered from the group at send time**, so the count in the message is the count when
  Slack receives it, and a group ignored between enqueue and send sends nothing (CR-029).
- **The headline is built from group columns, never from the envelope.** Kind, exception
  type, top frame or module, release. The message text is not in the group's title columns
  by design (`sample_message` exists for the interface only and is not read here), so there
  is no path by which content reaches Slack. Every column is escaped anyway.
- **The link goes to the group**, `/crash-databases/{id}/groups/{groupId}`, the route the
  web interface will own. Chosen now so the interface has to meet it, not the other way.
- **No content level.** CR-050 says there is none for crash databases; the renderer ignores
  the column and the settings route to come hides it.

### 24.6 The third membership scope

- **Invitations gained a column, not a table.** `invitations.crash_database_id` sits beside
  `feedback_database_id`; exactly one of the three scope columns is set, checked in the
  service as it was for two. The view gains `scope: 'crash_database'` and a
  `crashDatabaseId` field; existing clients that switch on the two old values see the new
  one only for invitations they could not have created.
- **Membership functions are separate per table, but the FR-071 resolution is one
  function.** `mergeMembers` takes the project roles and the overrides and produces the
  member list with `effectiveRole` and `inherited`; the feedback and crash list functions
  differ only in which table they read overrides from. The Admin-cannot-be-narrowed and
  has-an-account checks are shared too (`assertOverridable`). *Rejected:* one generic
  function over a table parameter; Drizzle loses the row types and the code gains a
  second thing to decode.
- **Removing a project member clears their crash overrides as well as their feedback
  ones**, in the same function, so the two cannot drift.
- **A database-only member does not see the project's database lists**, for crash
  databases exactly as for feedback databases. They reach their database by its address.
  Recorded because the test first assumed otherwise.

### 24.7 Export and MCP

- **Group export carries the fingerprint.** It is the one thing an operator needs to
  correlate an exported group with a client-side dedupe log, and it is a hash, not content.
- **Report export streams.** `Readable.from` over an async generator that pages by report
  ID in blocks of 500; the first streaming response in the API. *Rejected:* building the
  NDJSON string in memory, which at the 100,000-report cap is a 1 GB string.
- **The crash tools live in their own file** (`crash-tools.ts`) and are registered from
  `registerTools`, so the feedback tool file does not double in size, while the server still
  has one registration entry point and one test harness.
- **The shared tools dispatch on the ID prefix.** `databasePath` sends `cdb_` to
  `/crash-databases` and everything else to `/feedback-databases`. *Rejected:* a
  `databaseType` argument on every shared tool, which asks an agent to state what the ID
  already says.
- **`update_crash_group_state` is one tool for one or many groups**, as the PRD lists it;
  it picks the single or the bulk route by the length of the list. An agent should not have
  to learn two tools for one action.
- **`send_crash_test_report` posts through the ordinary ingest route** with the secret key,
  kind `message`, environment `development`, release `test` by default. It is a real report
  and lands in a real group; that is the point of a test.

### 24.8 The SDK

- **`@inlet/shared` was split so the SDK can bundle half of it.** `crash-core.ts` holds
  the bounds, kinds, normalizer and fingerprint with no imports; `crash.ts` adds the zod
  schema for the API and re-exports the core. The SDK imports only the core, and esbuild
  inlines it, so `inlet-sdk` has zero runtime dependencies (FD-013) while computing the
  byte-identical fingerprint the server groups by. A unit test asserts the two agree.
  *Rejected:* the SDK validating with zod, which would make zod a dependency of every
  application, and the SDK carrying its own copy of the normalizer, which would drift.
- **Bounds on the client mirror the server's table, with one reading of "truncate where
  the envelope permits".** The message is truncated; frames beyond thirty are dropped
  because the SDK built them; tags beyond twenty are dropped one by one with a warning
  because the SDK collected them; an oversized `context` or envelope drops the event with a
  warning, because those are the integrator's and silently cutting them would send
  something they did not write.
- **The fatal path is synchronous end to end, and needs a synchronous hash.** WebCrypto is
  asynchronous, so the fingerprint for dedupe cannot be computed on the way down in a
  browser. The Node adapter passes `node:crypto`'s SHA-256 as `hash`; with it, `captureFatal`
  builds, dedupes, and writes the queue file synchronously before any network. Without it,
  dedupe is skipped on that path rather than the write, because a report on disk beats a
  perfectly deduplicated one that was never written.
- **`beforeSend` does not run on the fatal path.** It is asynchronous by contract, and the
  process is dying. Redaction, which is synchronous, does run.
- **Replay paces requests, not events.** FD-012 says at least 100 ms between replayed
  events; a batch of fifty is one request, and 100 ms between requests keeps a replaying
  client well under the per-key limit while draining a full queue in seconds rather than
  minutes. Recorded because it is the one place the wording was read loosely.
- **A 4xx for a single report is treated as answered, including 401 and 403.** Resending
  cannot fix a bad key or a foreign database, and a client that retried forever on a revoked
  key would be a silent leak of attempts. The debug hook says what happened.
- **Electron renderers hold nothing.** No key, no queue, no transport: every capture is
  an envelope over IPC to main, which fills in what only it knows and queues it. The
  documented path is a preload bridge; `require('electron')` works only without context
  isolation and is a fallback, not a recommendation.
- **The React helper takes `React` as a parameter** rather than importing it, so the
  package has no peer dependency and an application without React never loads it.
- **Not built in this release: `inlet-sdk/feedback`.** The PRD allows it to slip to
  Release 7; the existing client API is documented and small.

### 24.9 What verification changed

Three things the tests found that the code review had not:

- **Deleting a feedback database stopped removing its Slack settings** once the settings
  row lost its foreign key. The deletion service now removes settings and deliveries
  explicitly, and the existing Slack suite is what caught it.
- **The SDK transport marked itself loaded before the disk read finished.** A `flush` right
  after `init` saw an empty queue and returned; the end-to-end suite, which replays a queue
  left by an "offline" run, caught it in the first minute. `load` now memoizes its promise
  and merges by event ID, and the fatal path reads the previous queue synchronously before
  writing so it cannot clobber it.
- **Export breakdowns came back in planner order.** A bare `GROUP BY` produced
  `1.1.0=1 1.0.0=3` on one run and the reverse on the next. The query orders by count then
  name, so an export is byte-identical run to run.

### 24.10 The conformance audit

A requirement-by-requirement pass over the Crash Reports PRD after the build
(`docs/plans/crash-reports-release-6.md`, "Conformance"). It changed five things:

- `stats?by=…` (CR-046) was built, and the Groups tab's OS and environment filters became
  selects fed by it (section 8.1 asks for selects, not text fields).
- The group detail accepts the release, OS and environment filters and reshapes its
  breakdowns and timeline (CR-041, "with the same filters as the list").
- `/v1/health` reports `capabilities`, and the SDK's first-use check reads it, so an old
  deployment is told apart from an unreachable one (FD-013, the minimum-server check).
- The retention pass and the Electron adapter gained direct tests; both had been covered
  only by the code paths they share with tested code.
- The crash delete dialog offers the exports beside the warning (FD-002, "deletion with
  warning and export offer").

One naming deviation: PRD section 7.1 lists an `unknown_crash_database` error; the API
answers `crash_database_not_found` and `crash_database_inaccessible`, following the two
codes feedback databases already use, so a client that handles the feedback pair handles
the crash pair the same way. Section 7 calls its names proposals.

Three readings are recorded rather than changed. **CR-081** says a daily pass; the pass runs
hourly, which honours the age limit at least as well and lets a database far over its
limit catch up in bounded steps. **CR-090** says no other public surface; `inlet-sdk/crash`
also exports `defaultRedaction`, `redactExcept`, `CrashClient`, `MemoryStore` and
`getClient`. The first two exist so an integrator can *replace* the redaction policy, which
CR-094 requires; the rest are what a test or an application with two databases needs, and
none of them sends anything. **CR-023**'s opt-in to a newer grouping version has no route
because there is only version 1; the column exists and the switch is described where it
will go.

### 24.11 Measured, not estimated

The per-database `for update` lock in ingest (24.3's "ponytail" note) was the one design
choice with a plausible performance cost, so it was measured rather than argued: 647
reports per second at 5 in flight with a 9.7 ms p95, 709 at 50 in flight, and 377 while
eviction ran on every request past the cap. The PRD asks for 100. Reads on a database at
its 10,000-report cap take 2 to 20 ms. The lock stays; the upsert-with-returning upgrade
path stays documented and unbuilt. Since Release 10, two reports of a database at most hold a
connection while they wait for the lock (37.19).

### 24.12 Crash ingest is the one cross-origin surface

**What changed.** Section 13 recorded that there was no CORS configuration to get wrong.
That held for five releases because every browser that talked to Inlet was served by Inlet:
the management interface, the reference renderer, the hosted form inside its iframe.
`inlet-sdk/crash/browser` is the first client that is not. It runs on the integrator's own
origin, and its transport sends `authorization` and `content-type: application/json`, both
non-simple, so a preflight is unavoidable. Without CORS the preflight matched no route,
answered 404, and the browser never sent the report — browser crash reporting was not merely
awkward, it was impossible, while the docs promised it.

**The exception is three paths.** The two ingest routes and the health probe the SDK reads
before its first send, matched by one regular expression on the raw request path. Wildcard
origin with credentials off, which is the safe pair: with no
`Access-Control-Allow-Credentials` a browser attaches no cookie, so a management session
cannot be replayed from another origin, and ingest carries its own bearer publishable key,
which was always meant to travel in public code. A secret key still reaches nothing
cross-origin, and neither does management, the client feedback flow or the interface.

**Hand-rolled rather than `@fastify/cors`.** Origin reflection, credentials and per-origin
`Vary` are what that plugin is for, and this decision discards all three; what is left is one
`onRequest` hook. *Rejected:* registering the plugin globally with a delegator returning
`{ origin: false }` everywhere else, which changes the answer to `OPTIONS` on every path in
the application in order to open three, and makes "is this route cross-origin?" a question you
answer by reading a delegator and then the plugin's source. *Also rejected:* an encapsulated
scope around the ingest routes, which does not work at all — a preflight matches no route, so
Fastify serves it from the 404 context, and that context is built from the **root** instance's
hooks. A hook inside a child scope would never run for the one request that needs it.

**`Access-Control-Expose-Headers: retry-after`.** CR-016's backoff is carried in a header that
is not CORS-safelisted. Without exposing it a browser client reads `null` and falls back to
sixty seconds, ignoring the number the server actually sent. This was found by writing the
test, not by reading the code.

**Headers are set in `onRequest`, so error responses carry them too.** A cross-origin 401 or
429 without them is an opaque network failure to `fetch`; the SDK would treat a permanent
refusal as a transport failure and requeue it for ever.

**No `Vary: Origin`.** The response does not vary by origin, so the only effect would be a
per-origin entry in every cache in front of Inlet.

### 24.13 What the browser adapter's first test found

The Release 6 audit left one gap open and named it: the browser IndexedDB store had no
automated test. Closing it found a fault that review had not.

`IndexedDbStore.open()` memoised its connection promise and rebuilt it only when the field was
falsy — and a rejected promise is not falsy. A Firefox private window, a blocked upgrade or an
exhausted quota makes the first open fail, and the rejection was then cached for the life of
the page: every later read and write failed with the same stale error. Because every caller
treats a store failure as "carry on in memory, warn through `debug`", the SDK went on working
while quietly persisting nothing, which is precisely the failure CR-097 exists to prevent and
the one a developer would never notice. The fix forgets a failed open, so the next call
retries; it also handles `onblocked`, and closes on `onversionchange` so a second tab cannot
block the first for ever.

The test that pins it (`e2e/api/sdk-browser.spec.ts`) fails a single `indexedDB.open` — the one
the client constructor's queue read consumes — and asserts the report still reaches IndexedDB.
It was run against the old implementation and confirmed red before being kept.

### 24.14 What measuring the database at its cap found

Section 9.3 of the PRD set targets and section 11 repeated them, but nothing had been
measured against a database at the platform's ceiling. Seeding one — 100,000 reports, 5,000
groups, 150,000 rollup rows — and reading the plan for every query the interface issues found
one defect and three missing indexes.

**Three indexes were missing, and each covered a sequential scan of the groups table.** Sorting
by first seen, sorting by affected users, filtering by user ID, and the "new groups per day"
series of the CR-048 timeline all scanned every group in the database. At 5,000 groups that is
0.6 to 3.2 ms, which is why review missed it: the numbers look fine and grow linearly. Measured
after adding `(crash_database_id, first_seen_at)`, `(crash_database_id, affected_users)` and
`crash_group_users (user_id)`: 0.1, 0.3, 0.0 and 2.1 ms, all index scans. Migration 0006.

**The Groups tab was spending about 900 ms in the database before it could paint.** Its three
filter selects each called `stats?by=`, which computes `count(distinct crash_group_id)` over the
rollup: 303 ms each, against 23 ms for the same query without that one aggregate. The count is
the expensive half and a dropdown never shows it. `GET /crash-databases/{id}/filters` now returns
distinct values only, two queries, about 12 ms in total — the same page load is roughly
seventy-five times cheaper. `stats?by=` keeps its counts, because CR-046 asks for them and an
explicit analytics call can afford them; nothing in the interface calls it any more.

*Rejected:* dropping `count(distinct)` from `stats?by=` itself, which would have made the cheap
path the only path and taken a number CR-046 requires with it.

**Two costs are inherent and were left alone.** The CR-048 timeline is about 20 ms, because it
aggregates the rollup over a range and no index removes an aggregate. The release filter is
about 14 ms, thirty times the other filters, because the `EXISTS` scans the rollup and hashes
it; rewriting it as `IN` measured worse, at 25 ms.

**One number in the PRD is not validated by this.** Section 9.3 budgets 12 KB per report, which
would be about 1.2 GB at the cap. The synthetic envelopes here are roughly 300 bytes, giving
68 MB. Use the PRD's figure for capacity planning: a real envelope with thirty frames and a
context object is far closer to it.

### 24.15 The crash queue could corrupt itself

`FileStore.set` wrote the queue twice — once to a `.tmp` path, then over the real file — under a
comment claiming it renamed. It never renamed, and `writeFile` truncates on open, so two
concurrent writes of different lengths interleaved: both truncated, the longer one wrote its
bytes, the shorter one overwrote only the first few, and the file was left as the short value
followed by the tail of the long one. That is not valid JSON, and `Transport.load` treats an
unparseable queue as an empty one, so the result was a queue of crash reports discarded in
silence — the exact failure CR-097 exists to prevent.

It was reachable in ordinary use, not only in theory: the queue is written from `enqueue` and
again after every answered batch, so any application capturing more than one report at a time
could hit it. The Electron suite hit it, in a full run rather than in isolation, which is the
kind of failure it is tempting to rerun until it goes away.

Writes are now serialized per store and land by `rename`, which is atomic: a reader, or a
process that dies mid-write, sees the whole previous file rather than a half-written one. The
regression test writes twenty alternating long and short values concurrently, ten times over,
and was confirmed to fail against the old implementation with exactly the corruption seen in
the wild. One pair of concurrent writes was not enough to reproduce it reliably on a fast disk,
which is worth remembering: the first version of that test passed against the bug.

## 25. Release 7: the feedback SDK

Section 25 of the Feedback Collection PRD (`docs/prd/feedback-collection.md`) and FD-015 of
the Foundations PRD. The module is `inlet-sdk/feedback`, a second subpath of the package
Release 6 shipped, with the same `init` shape, the same persistence abstraction and the same
four adapter entries. This section records the choices as they were made; each subsection
names the requirements it serves and what was rejected.

The framing decision, from which most of the rest follows: **the module ships no renderer.**
Section 25.1 asks for a typed client and a framework-free controller, and the temptation with
a form SDK is to ship a component and be done. A component would have made the package a
styling argument with every integrator, would have needed one implementation per framework,
and would have been the wrong dependency for the applications this is for — which have their
own design system and want the form to look like the rest of the product. The controller is
what a renderer needs and nothing more: a snapshot, a subscription, and eight actions.

### 25.1 `@inlet/shared/feedback-core`: the rules, without Zod

FR-195 asks that the client and the server validate answers with the same code, and FD-013
forbids a runtime dependency. `@inlet/shared` depends on Zod, so the rules moved into
`packages/shared/src/feedback-core.ts`, which imports only `limits.ts` and `errors.ts` and is
what the package bundles at build — exactly the split `crash-core.ts` already had.

- **The form types are written out, not inferred.** `form.ts` keeps the Zod schemas and
  imports its types from `feedback-core.ts`. At the bottom of `form.ts` an `Exact<A, B>`
  helper asserts mutual assignability between each `z.infer` and each declared type, so a
  field added to a schema and not to the type, or the other way round, fails the build in
  `@inlet/shared` rather than in somebody's client. *Rejected:* keeping `z.infer` as the
  source of truth and duplicating the types in the SDK. Two declarations that agree today is
  the thing FR-195 exists to prevent.
- **`validateAnswers` takes a definition, so a page is a definition of one page.** The
  controller checks the page a respondent is leaving by calling the same function with
  `{ pages: [thatPage] }` and only that page's answers. No page-aware variant, no second
  code path, and a question on a page nobody has reached cannot report itself unanswered.
- **The client definition's injected limits are stripped before validation.** FR-046 adds
  `acceptedMediaTypes` and `maxFileBytes` to every screenshot question on the way out; the
  stored shape has neither. The controller removes them before calling the shared rules, so
  the SDK runs the server's function over the server's data rather than over a near-miss.

### 25.2 One store, two queues

FD-012 asks for one transport shared by every module. The stores moved out of the crash
module into `src/store.ts`, `src/store-node.ts` and `src/store-browser.ts`; the crash entries
re-export them, so nothing an integrator imports changed. Crash keeps the keys `queue` and
`dedupe`, feedback keeps `feedback-queue`, and an application using both configures
persistence once.

- **The queues themselves are not shared.** A crash report is fire-and-forget and goes fifty
  to a request; a submission is one request whose answer a respondent may still be waiting
  for, and the retry contract of section 9.2 has nothing to do with batching. What is shared
  is everything that turned out to be the same: the pacing, the exponential backoff, the hard
  stop on `429` with `Retry-After`, and the rule that an answered item is never resent.
  *Rejected:* one generic queue with a per-module strategy object. That is an interface with
  two implementations and a worse version of both.
- **A queue entry records its feedback database and entries for another are ignored on load.**
  One store may hold the queues of two clients in the same process.

### 25.3 What "answered" means, and why a 5xx is not one

FR-201 says a pending submission is never retried "once the server has answered with any
status, including `400`, `409` and `410`". A `500` is read here as *not* an answer, which is
the same line `Transport.send` already drew for crash reports and what FD-012 means by the
word in both modules.

The reasoning is FR-202's own: only the server can say whether a submission exists. A `410`
or a `409` is the server saying something definite about this intent, and replaying cannot
change it. A `503` is the server saying nothing at all — the intent is still active, the
finalization never happened, and the intent is precisely what makes the replay safe. Dropping
on a `503` would discard feedback over a deploy. This is the one place the implementation
reads the PRD's wording rather than following it literally, and it is recorded here because
a future reader will otherwise think it a slip.

### 25.4 The controller

- **The intent is obtained lazily and renewed invisibly** (FR-193, FR-200). `ensureIntent`
  is called by the first upload and by `submit`, and renews when the intent is within thirty
  seconds of expiry. The skew is there because an upload started at expiry minus one second
  would otherwise be refused by the server; renewing early costs one request that would have
  been made anyway.
- **Screenshot bytes are kept in memory by default so a renewal can re-upload them.**
  FR-200 wants a respondent not to be interrupted, and a screenshot they cannot re-attach —
  because they took it from the clipboard — is feedback lost. The ceiling is the question's
  own: at most five screenshots of at most ten megabytes. `retainScreenshotBytes: false`
  turns it off and the snapshot then reports the attachments as `lost`, which is the same
  path an Electron renderer takes when its bytes have gone over IPC.
- **`submit` resolves, always.** FR-201 leaves a queued finalization pending until the server
  answers, which may be after the page is gone. A promise that never settles is a trap in an
  interface, so `submit` resolves `{ status: 'pending' }` once the queue has stopped trying
  for now, and the session hears the real answer later through a second waiter on the same
  queue entry. The snapshot, not the promise, is what a client renders while a submission is
  in flight. *Rejected:* resolving only on the server's answer, and a timeout parameter —
  the first hangs, the second makes every caller invent a number.
- **A `submit` that the server refuses on the answers returns `invalid`, not `failed`**
  (FR-196). The session goes back to `editing` on the page holding the first failing
  question, which is a different outcome from a refusal the respondent can do nothing about,
  and a caller that treated the two alike would show the wrong screen.
- **Validation clears as the respondent types.** Marking a question wrong and leaving it
  marked while it is being corrected is the most common small cruelty in form validation.
- **`next()` emits one snapshot, not two.** The public `validatePage()` emits; the internal
  check does not, so an action produces one notification and a React binding one render.

### 25.5 Uploads, and the one place `fetch` is not enough

FR-194 wants upload progress per screenshot question, and the Fetch standard still has no way
to observe a request body being sent. The upload is therefore behind an `Uploader` seam: the
default is `fetch` and reports the two ends, and the browser adapter injects an
`XMLHttpRequest` implementation with `upload.onprogress`. A screenshot is up to ten megabytes
and a respondent on a phone will watch it go, which is the whole argument for the older API
appearing in exactly one function. Everything else, including the finalization that must
survive a reload, goes through `fetch`.

- **The bytes are copied out of the view before they become a `Blob`.** A Node `Buffer` is a
  window onto a shared pool, so its backing `ArrayBuffer` holds unrelated allocations either
  side of the image. Passing `.buffer` produced "That file is not a readable image" from the
  server, which is what the end-to-end suite caught; passing the view, or a copy of it, is
  correct and also settles the `SharedArrayBuffer` case `Blob` will not take.
- **A bare `Buffer` is a valid screenshot** (FR-207), with its media type read from its first
  bytes. Three magic numbers for the three types section 9.3 accepts; anything else returns
  the empty string and is refused by the same check that refuses a GIF. The server validates
  by content regardless, so this is about failing locally rather than about trust.

### 25.6 Electron: the token stays in main too

FR-208 asks that a renderer hold no key and make no HTTP request. The controller runs in the
renderer — it needs no credential to hold pages, answers and validation — and its gateway is
five requests over `ipcMain.handle`.

- **The intent token is withheld from the renderer**, which FR-208 does not demand. Main
  returns the intent with `token: ''` and keeps the real one in a map keyed by intent ID. The
  token is the one credential that would otherwise let renderer code upload to Inlet by
  itself, and there is no reason for it to cross the boundary.
- **A second channel carries late answers.** `ipcMain.handle` is request and response, and a
  submission the network lost is answered minutes later or on the next start, so there is no
  response left to put it in. Main sends `inlet:feedback:settled` to the renderer that asked.
  A renderer that does not subscribe stays in `submitting`, which is honest: main is still
  trying.

### 25.7 Cross-origin, widened by exactly four routes

FD-015 extends the Release 6 exception to the four collection routes. The pattern in
`app.ts` is anchored and segment-counted rather than prefix-matched, which is what keeps
`/v1/feedback-databases/{id}/submissions` — the route that returns collected responses —
shut while `/v1/feedback-databases/{id}/form` opens. `DELETE` joins the allowed methods for
one route only, releasing a screenshot before submitting, and `x-inlet-intent-token` joins
the allowed headers.

`apps/api/test/integration/cors.test.ts` (renamed from `crash-cors.test.ts`) pins both halves
of the boundary, and `e2e/api/sdk-feedback-browser.spec.ts` proves it in Chromium from a
genuine second origin, including that reading responses from there is still blocked by the
browser.

- **`/v1/health` gains `feedback-cross-origin`** (FR-210). A deployment older than Release 7
  serves the four routes but refuses the preflight, which reaches `fetch` as an
  indistinguishable network failure; the capability is how the SDK says "upgrade your Inlet"
  instead of "Inlet is down". Checked once per client, through `debug`, never as a throw.

### 25.8 What was left out, deliberately

- **No renderer, no components, no styles**, per section 25.7's "not in Release 7".
- **No Vue or Svelte binding.** The React entry exists for parity with the crash module and
  is fifteen lines over `subscribe`/`getSnapshot`; the README shows the same thing without a
  framework, which is the honest way to present one binding among many.
- **No partial-response saving and no respondent identity.** Both are product decisions, not
  SDK ones, and neither is needed to integrate a form.
- **A session cannot pin an older version.** FR-193 allows a client to name one, but the
  `/form` route serves the active version only, so a session naming version 1 while version 2
  is active would render one definition and finalize against another — the first mistake
  section 25.1 names. `createSession({ formVersion })` therefore refuses with
  `form_version_unknown` when the named version is not the active one, rather than
  half-supporting it. Serving an arbitrary published version to a client is a change to the
  API, and the PRD does not ask for one.

### 25.9 The bug the tests found: a payload built before the intent

`submit` originally built the finalization payload, ran `beforeSend` over it, and only then
asked for an intent. That reads naturally and is wrong, because `ensureIntent` is not a
read: FR-200 makes it renew an expired intent, and renewing re-uploads every screenshot
under the new one, which changes the attachment IDs in `this.answers`. The payload had
already been built from the old ones, and `answers` is replaced rather than mutated, so the
object the payload held was the pre-renewal one.

The result would have reached a respondent as `attachment_reference_invalid` from the
server, at the moment they pressed Send, about a screenshot they could see on their own
screen, with nothing they could do about it. It needed an intent to expire mid-session,
which is exactly the case FR-200 exists for and exactly the case nobody exercises by hand.

The fake server in the unit suite did not catch it — it does not check that an attachment
belongs to the intent naming it — which is worth remembering about fakes: the assertion that
found it is on the captured request body, not on the outcome. The end-to-end twin,
`renews an expired intent mid-session and submits the screenshot it re-uploaded`, drives the
real server with a clock moved half an hour forward and fails with the real refusal. Both
were confirmed to fail against the old ordering before the fix landed.

`submit` now asks for the intent first, re-runs the shared rules afterwards — a renewal that
lost a screenshot can leave a required question unanswered, which is an `invalid` outcome and
not a server refusal — and builds the payload from what is true after all that. The
`clientContext` size check stayed in front of the intent, because an oversized context cannot
be fixed by anything below it and spending an intent on it costs a rate-limit slot the
respondent may need.

## 26. `inlet-sdk` 0.1.2: what the first external integration found

`inlet-sdk` 0.1.0 went to npm on September 21, 2026. The first team to integrate it read the
source and came back the same day with fourteen items. Most were taken as filed; this section
records the four where the reported diagnosis or the proposed fix was wrong, because the
right fix was not the obvious one, and the two where a fix was declined.

### 26.1 The singleton: a global symbol, not a shared module

**Reported:** `crash/electron` inlines `client.ts`, so it holds a different `current` than
`crash`. Move the singleton to a shared module.

The first half is right about the shipped artifact and wrong about the source. There has only
ever been one `let current`, in `src/crash/index.ts`, and every adapter imports `getClient`
from it. The duplication is made by the build: `build.mjs` runs esbuild once per entry with
`bundle: true` and no code splitting, so `index.ts`'s module state is inlined into
`dist/crash/index.js`, `node.js`, `browser.js` and `electron.js` alike — four independent
`current` variables. An application that called `installElectronMain` from one entry and
`captureException` from another set one and read another, and the read returned
`Promise.resolve(null)` with no warning.

Moving the singleton to a shared module would not have fixed anything: that module is inlined
into every bundle too. The two real options were esbuild `splitting: true` with a shared
chunk, and a well-known key on `globalThis`. Splitting was rejected — it is ESM-only, so the
`.cjs` half of every entry would still have had its own copy, and it changes the output layout
for something that is not a bundling problem. `globalThis[Symbol.for('inlet-sdk.crash.current')]`
is three lines, survives any bundler, and is the standard answer to the dual-package hazard.
The silent no-op became a one-time `console.warn` at the same time, because the silence is
what made the entry-point mistake undiagnosable.

The web interface was teaching the mistake: the Collect tab's four snippets all read
`import * as crash from 'inlet-sdk/crash'` and then called `crash.installNodeHandlers()`,
which is not exported there. Fixed with the rest.

### 26.2 The purity check had to be written, not extended

**Reported:** extend the existing `standAlone()` build check to fail if a browser-safe entry
gains a `node:` import.

There was no such check. `standAlone()` verifies that emitted `.d.ts` files do not import
`@inlet/shared`, which is about declaration self-containment and has never had anything to do
with Node imports. Nothing anywhere checked bundle purity, there is no CI workflow, and
`node:*` is in esbuild's `external` list — so a stray Node import is passed straight through
to the output and surfaces only in the integrator's bundler. `browserSafe()` in `build.mjs` is
new. It matches an import or require of a `node:` module rather than the bare string, because
the in-app frame filter in `browser.js` and `react.js` legitimately tests for that prefix.

### 26.3 Redaction: the leak was in the requirement

CR-094 specified that an unmatched message is replaced by "its first token followed by
`<redacted>`". So `alice@corp.com is not a valid address` shipped the address and
`/Users/alice/secret.docx could not be opened` shipped the path, each behind a marker
asserting the opposite. Whether a message was protected depended on its word order.

The escape hatch already existed — `init` takes a `redaction` policy, and the source comment
spelled out the identity function — so the suggestion of "keep it as is and let developers
disable it" described what already shipped. The gap was a default that did not deliver what
its marker claimed, so the default was fixed rather than the opt-out re-advertised. The
leading token survives only when errno-shaped (`/^[A-Z][A-Z0-9_]{2,}:?$/`); the trailing `:?`
matters, because `ENOENT:` carries the colon and the regex as proposed would have dropped it.
`keepMessages` was added so that relaxing redaction is greppable rather than an inline lambda.

Accepted cost: unmatched messages no longer differ by leading token, so grouping coarsens
slightly. It is bounded — CR-021 normalization already replaces emails, paths, URLs and quoted
strings before hashing, and five in-app frames still separate distinct sites — and group
titles never came from the message anyway (CR-051).

### 26.4 The IPC boundary, not the envelope builder

**Reported:** the IPC entry validates only that `kind` is a string, so a renderer can post
arbitrary context and tags.

It is wider than that. `completeEnvelope` lets a report override `eventId`, `timestamp`,
`platform`, `release`, `environment`, `os`, `runtime` and `user.id`, so a compromised renderer
could file a crash against a release that never shipped and corrupt regression detection
server-side — a data-integrity problem, not only a content one.

The fix is at the boundary, not in `completeEnvelope`: main-process callers legitimately set
the release and the user, and taking that away to defend against renderers would have broken
the adapter's own use. `sanitizeRendererReport` reads `kind`, `exception`, `context`, `tags`
and `fingerprint` and nothing else, and restricts kinds to the four a renderer can produce —
`renderer-gone`, `child-exit`, `native` and `unclean-exit` are main's observations.

### 26.5 Declined: `beforeSendSync` over stripping context

The alternative offered for the fatal path was to strip context and unlisted tags in the sync
path by default. Rejected: it silently changes what is sent, and it leaves fatal reports
undroppable, so a host filtering out a noisy module still receives its crashes. A synchronous
hook that runs on *both* paths means an integrator who defines only that one gets uniform
filtering, which is the honest contract.

### 26.6 Deferred: the minidump reader

The `native` kind exists, is validated, fingerprinted and exported, and has exactly one
producer in the whole repository — a hand-written call in the test suite. A reader would save
every Electron adopter the same hundred lines and needs no symbols, no server work and no
binary upload. It is still a binary-format parser, nobody is blocked on it, and it is purely
additive, so it goes to a later Crash release rather than into a point release whose job is to
unblock an integration.

---

## 27. Remote MCP

**This reverses 19.3.** That section rejected mounting a streamable-HTTP MCP transport in the
API, on one ground: sharing the process "would also have made it possible to reach past the
HTTP layer into the services", and FR-123 holds by construction only because every tool is an
authenticated HTTP request. The ground was sound, and the price turned out to be higher than
it looked — an MCP server reachable only over stdio is usable only by an agent that can spawn a
subprocess from a checkout with a built `dist`. Claude on the web, a hosted client, a colleague
with a URL and a key: none of them could reach a deployment at all.

**So the API serves the transport and the tools keep going over HTTP.** `apps/api` mounts
`/v1/mcp`, but the `InletClient` it hands to `createServer` is given a `fetch` backed by
`app.inject`, which runs the whole Fastify stack — routing, hooks, authentication, validation,
serialization — without a socket. A tool call is still an ordinary API request that meets the
same authorization an external caller meets. Nothing in `apps/mcp` can see `ctx.db`, the
storage client or a service function, so the construction guarantee 19.3 was protecting
survives intact; only the socket is gone. That is why `injectFetch` is the one piece of the
route with a comment naming the invariant it exists to hold.

**The bearer key is the whole auth story.** FR-126 takes the same `isk_` secret server key the
stdio server takes, presented as `Authorization: Bearer`. It resolves through
`requireProjectCredential`, exactly like every other API caller, and the route refuses anything
that is not a secret key. A tool then re-presents that same key on its own request, which is
what makes the authority identical on both transports rather than merely similar.

*Rejected: OAuth 2.1 with per-user consent*, which is what the MCP authorization spec asks for.
It is the right long-term answer and it is a release of its own: discovery metadata, dynamic
client registration, authorization codes, token storage and lifetime, a consent screen, and a
per-user authority model the product does not have yet — FR-120 still says MCP acts with
project Admin authority. Shipping a bearer endpoint now changes no trust model: a secret server
key already carries this authority, and a leaked one was already a full compromise of its
project. Per-user MCP remains a platform non-goal until there is a reason to move it.

*Rejected: a loopback `fetch` to `INLET_PUBLIC_URL`.* It would have kept the client untouched,
at the cost of an address that has to be right: a deployment behind a reverse proxy does not
necessarily reach itself at its public URL, a test app that never calls `listen` has no address
at all, and every tool call would leave and re-enter the process through the network stack for
nothing.

*Rejected: SSE.* The transport runs stateless with `enableJsonResponse`, so every call is a
plain JSON body and no stream is ever held open. The API has never had a long-lived connection,
and the keep-alive, proxy-buffering and rate-limit-accounting questions one brings are not
worth answering for a request/response tool call. A session ID would also have meant
server-side state, which is the other thing a single-process deployment should not grow
casually.

**No CORS.** The endpoint is deliberately absent from the cross-origin allowlist (FD-015). MCP
clients are servers; a browser-based one would need `mcp-session-id` and
`mcp-protocol-version` on the allowed headers, and widening that set is a change to the
Foundations PRD before it is a change to the code.

**Known ceilings.** One MCP request costs two rate-limit tokens, the outer call and the inner
one, both keyed on the same bearer; the global ceiling is 1000/minute, so a client would have to
be pathological to notice. And the 55 tools are registered per request, which is zod object
construction and measures as noise beside a database round trip. Both have the same upgrade
path — cache the server per key — and neither is worth the state today.

## 27. `inlet-sdk` 0.1.3: two defects that shipped, and how

The second external integration review, a day after 0.1.2. Three gaps and a design question,
each verified against the published `dist` rather than the documentation. Two of the three were
introduced or handled in 0.1.2 and got through review, which is the part worth recording.

### 27.1 A reason string passed through without being read

`installElectronMain` captured `render-process-gone` unconditionally. Electron defines
`clean-exit` as "exited with an exit code of zero", which is what closing a window looks like,
so every integrator filed a crash every time a user closed a window until they noticed and
wrote a filter — the same filter for everyone, and the highest-volume noise source in the
capability.

The failure is not that the filter was missing in Release 6; it is that 0.1.2 rewrote this file
wholesale — the IPC sanitiser, the teardown, the exit default — and the handler was edited
without the reason string in it ever being read. It was passed from `details.reason` into
`exit.reason` as data in transit. A value can travel through a function under review and never
be looked at.

The fix keeps two lists rather than one, because `killed` means opposite things on either side
of the boundary: a killed renderer is the operating system reclaiming memory, which is the
crash most worth having, and a killed child is ordinarily the application terminating its own
sidecar. The integrator had got that distinction wrong in the other direction first and shipped
zero renderer reports for it, which is the strongest argument that the default belongs here.

### 27.2 Two ends of one file disagreeing after a move

`crash/electron-renderer` was created in 0.1.2 to give renderers an entry with no Node imports.
Its application-root default, `location.origin`, moved across from the old module unexamined.
Under `file:` — every packaged application — that is the string `"file://"`, which
`normalizeRoot` in `stack.ts` reduces to `"file:"`, and no frame starts with it. Meanwhile
`cleanFile`, eleven lines earlier in that same file, strips `file://` off every frame. One end
of `stack.ts` removes the prefix and the other end expects it.

Every frame in every packaged renderer came back `<external>`: unreadable exactly where it
matters, and only there, because a development renderer is served over http and looks correct.
An entry point whose sole reason to exist is knowing about Electron did not know about
Electron's main loading mode.

Both forms of the directory are used as roots, raw and percent-decoded, because V8 reports file
URLs encoded while `pathname` may hand back either; `markFrames` takes the first match, so the
second entry costs nothing and removes a class of near-miss.

### 27.3 The sentinel, and why it reports one group

`unclean-exit` had been a declared kind with no producer since Release 6: in the union, the
shared kind list and `KIND_REQUIRES`, and emitted by nothing. A hang, a forced quit, a power
loss and an out-of-memory kill run no handler in the dying process, so the only way to see them
is the inverse — keep a file while alive, remove it on a clean quit, and report what survives.

`FileStore` does not back it. It has no delete of any kind, so there would be no way to disarm,
and its writes serialize behind the crash queue, so a periodic touch would contend with the
reports it exists to protect. This is the second place in the SDK to touch the filesystem
directly, in its own module so the logic is testable without Electron.

Two details are the integrator's, taken as filed. It arms only in a packaged build, because a
development runner restarts the main process constantly and would report the development loop
itself. And an unreadable file still reports, without an uptime: the previous run died either
way, and discarding it is the only outcome that loses information.

The report carries `reason: 'unclean-exit'`, which is not decoration. `crashGroupTitle` takes a
group's exception type from `exit.reason` and the fingerprint includes it, so a report carrying
only `lastUptimeMs` would fingerprint to a constant and produce one untitled group. One group
is in fact right — every unclean exit is the same event class — but it has to be chosen rather
than fallen into, and a run whose sentinel could not be read is a different thing and gets its
own reason.

### 27.4 Declined: making the pattern policy the default

Measured over a realistic sample, `defaultRedaction` keeps every message a runtime generates
and redacts every message an application writes about itself — the diagnostic half, which
usually carries no user data at all. The allowlist is a shape allowlist, and for application
prose that is inverted. The consequence is worse than a poor default: a first run shows a
column of `<redacted>` and the honest conclusion is that the integration is broken.

`redactPatterns` redacts by pattern instead and is offered by name, but the default does not
move. It has already moved once, in 0.1.2, and a crash reporter that keeps changing what it
reports is worse than one with an awkward default that is documented loudly. The documentation
now warns before it reassures — the 0.1.2 README said "redacting hard costs less than it looks"
above the very section an integrator reads while trying to work out why every message is a
marker.

Its path pattern captures a leading boundary rather than using a lookbehind, which would be a
parse error in older Safari, and this module is reachable from the browser entry. The cost is
that a path containing a space is redacted only up to the space; it still removes the user's
name, and eating the rest of the sentence would defeat the policy's whole purpose.

## 28. `inlet-sdk` 0.1.4: a requirement as narrow as the fix

0.1.3 closed "the Electron renderer's application root is wrong for a packaged app" by fixing
`installElectronRenderer`. The integrator came back the same day: `createErrorBoundary` takes
its own `appRoots` defaulting to `[]`, so deleting their workaround on the strength of the
changelog would have turned every React render-error frame external again — the same failure,
one function over. They were right, and they stopped two short of the whole of it.

### 28.1 Four defaults, no derivation

`markFrames` marks a frame in-app when its file sits under an application root and rewrites
every other frame's file to `<external>`. Four call sites decided those roots independently:

- `electron-renderer.ts` — a private `defaultAppRoots()`, fixed in 0.1.3.
- `react.ts` — `[]`, in both `componentStackToFrames` and the no-component-stack fallback.
- `browser.ts` — `[location.origin]`, the original bug, never touched.
- `client.ts` — `this.options.appRoots ?? []`, which is what an application gets when it calls
  `init` from the bare `inlet-sdk/crash` entry in a browser.

The fix is one exported derivation in `stack.ts` that all four default to. `stack.ts` is its
home rather than a new module because it already owns `markFrames`, `normalizeRoot` and
`cleanFile`, and the 0.1.3 defect was precisely those disagreeing with a root computed
elsewhere: `cleanFile` strips `file://` off every frame while `normalizeRoot` reduced the origin
`"file://"` to `"file:"`, matching nothing. Both ends of that mismatch now sit in one file.

`client.ts` resolves its roots once in the constructor rather than at each capture, which is how
every other entry already behaved. The lazy version was written first and a test caught it: a
stub of `location` present at construction was gone by the time the first capture derived from
it, which is a fair model of an application that navigates.

**The lesson is in the requirement, not only the code.** CR-115 read "*the Electron renderer
entry* shall detect the application's own code under the `file:` protocol". The implementation
matched its scope exactly. A requirement that names one call site cannot catch a defect that
lives in four, so the specification and the code were wrong in the same place and neither could
review the other. CR-115 is widened rather than supplemented.

### 28.2 The damage was grouping, not labelling

`defaultFingerprintParts` filters to in-app frames before contributing `frame:` parts. An entry
with no roots therefore contributes **none**, and the fingerprint reduces to kind, type and
normalized message — so every React render error sharing a message merged into a single group
however far apart the code that threw. The visible symptom was `<external>` in a stack; the
actual cost was a triage view that could not tell two unrelated bugs apart.

Fixing the roots appends up to five frame parts, so reports from an upgraded application
fingerprint differently and separate by throw site. Existing groups keep their reports and
nothing merges them, which is why the changelog leads with it: one familiar group replaced by
several new ones is indistinguishable from a regression unless it is named first.

`CRASH_GROUPING_VERSION` is deliberately not bumped. Its contract is to bump when
`defaultFingerprintParts` or `normalizeCrashMessage` changes; this changes neither, only the
inputs they are handed. A bump would also not help, since by design it never regroups a database
that already exists.

### 28.3 `redactPatterns` is a denylist, and now says so

The integrator declined it, correctly. It replaces paths, addresses, URLs and opaque tokens with
markers, which is a denylist by shape: a workspace name, a project title or a bare filename
matches nothing and travels. Their product promises crash reports are content-free *by
construction*, and only an allowlist delivers that.

The policy is unchanged; the claim around it was wrong. The 0.1.2 README called it "the right
default for most application code" with no qualification — a sentence that would let someone
with exactly that promise adopt it and believe the promise still held. The doc comment, the
README and CR-117 now all state the limit. Adding more patterns would have been the wrong
answer: it makes the denylist longer without making it a guarantee, and implies the guarantee
more strongly.

## 29. Before Release 8: the shared SDK identity, React Native and operator limits

The UX Analytics PRD changed three other pages: Foundations gained FD-016 (one SDK
identity) and FD-032 (operator overrides), Crash Reports gained CR-118 to CR-120, and
Feedback Collection gained FR-211. This section is the work that realigned the existing
capabilities with those pages before any analytics code exists. The per-requirement record
is in `docs/plans/sdk-identity-before-release-8.md`.

### 29.1 What was built now, and what waits for the analytics module

Everything in those amendments that holds without an analytics client was built. What only
takes effect "while an analytics client of the same application is enabled" was not,
because there is nothing yet to enable, and a behaviour that can only be exercised by a
fake of a module that does not exist is a guess about that module's design:

- the installation ID is a slot on the shared identity that nothing fills;
- no crash flags are raised (CR-119, AN-150), the sentinel records no session or
  installation, and the browser `crashReporting` signal is not computed;
- nothing about the identity is persisted, and the cross-tab session with its Web Lock
  (AN-229) is not built, since FD-016 persists identity only for an enabled analytics client;
- the erasure of an installation or user ID (CR-047, AN-183) is an analytics database's
  action and arrives with it, as do the analytics limits of FD-032 and the Usage profile
  link on a report (AN-154).

Rejected: building those against a fake analytics client now. It would have fixed the
contract between the modules before the side that consumes it was written, and made it
look tested.

### 29.2 The identity lives on `globalThis`, and the crash user ID survives `identity: false`

One `Identity` per application under `Symbol.for('inlet-sdk.identity')`, the same trick
CR-110 uses for the crash client: every entry is bundled standalone, so a module variable
would be a different identity in `crash/node` and `feedback/node`. The session is a UUID v7
in memory, rotated after 30 minutes idle or 24 hours; "at each process start" is then
automatic.

`setUser` in the crash module now writes the shared user ID. CR-118 says `identity: false`
sends exactly the 0.1.5 fields, and 0.1.5 sent `user.id` from `setUser`, so that option
removes only the session and installation IDs from a crash report. A submission with
`identity: false` carries no identity field at all, which is what FR-204's acceptance
criterion asks.

### 29.3 Sent only to a server that says `identity`, from one shared probe

A crash envelope is a strict object, so an older server refuses a report carrying
`sessionId` as `unknown_field`, and the transport would drop it as answered. So the fields
are stripped at send time, not at capture: a report queued while the server was old is
sent with them once it is upgraded. The probe moved to `src/health.ts`, shared by both
modules, cached per fetch implementation and origin, and forgotten when it fails, which is
FD-016's "again after a failed probe".

Rejected: a cache keyed by origin alone. Every test, and any integrator with an instrumented
fetch, would read another client's answer. Keying by the `fetch` function means the two
modules only share when they share the default fetch, which is now one constant.

### 29.4 The server: UUID columns, identity outside the retry hash, text cleaned first

`installation_id` and `session_id` are `uuid` columns. PostgreSQL stores 16 bytes and
prints lowercase dashed text, which is exactly the form §9.1 requires; the zod schema
normalizes any case, with or without dashes, before the insert. Rejected: `text` with a
check constraint, which is the same guarantee at twice the index size.

The identity is not part of `payloadHash`. It is stored from the call that creates the
submission and ignored on a replay, so a submission retried from a new process, with a new
session, is still a duplicate rather than an `intent_payload_conflict`.

U+0000 and lone surrogates are cleaned by `sanitizeDeep` before validation (crash) and
before the hash (feedback), inside `finalizeIntent` so the hosted form path gets it too.
Truncation still counts UTF-16 units, since that is how every bound is written, but gives
up one unit rather than split a pair.

### 29.5 One request serializer, with no address anywhere

The request log carries `{ method, route }`: the route pattern, never the URL, and no
address or port on any route. Rejected: dropping the address on ingest routes only, as the
PRD strictly requires. The feedback flow stores the observed address with the submission
anyway, so logging it bought nothing, and one rule is easier to keep than a list.

### 29.6 Operator limits: environment variables with hard limits, and clamping

`OPERATOR_LIMITS` in `env.ts` is the one table of FD-032, rendered in `DEPLOYMENT.md`: a
variable, a default and hard limits per value, checked at startup. Narrowing the retention
bounds does not rewrite stored settings; `effectiveRetention` applies a stored value at the
nearest bound and the read reports it. Rejected: rewriting rows at startup, which destroys a
team's choice when an operator later widens the bounds again, and refusing to start, which
makes an operator's change depend on every team's data. The MCP retention tool no longer
carries the bounds itself, since they are now the deployment's.

### 29.7 React Native

- **The store keeps one item per key, with an index**, and a byte ceiling per queue, because
  one large AsyncStorage value fails to read back on Android and the whole queue with it.
  Its synchronous methods exist only when the injected store is synchronous, detected by
  whether `getItem` returns a promise. The first draft awaited a non-promise, which still
  yields a microtask and so was not synchronous at all on the fatal path; the write is now a
  plan of calls run in a loop, or awaited one by one.
- **A non-fatal error reaching the global handler is `handled: true`.** The application keeps
  running, and CR-119's crashing kinds need `handled` false; a soft error must not later end
  a session.
- **Hermes' rejection tracker only outside `__DEV__`.** React Native enables its own tracker
  in development for LogBox, and Hermes has one slot.
- **Frames**: a bundle file by name, `address at` stripped, everything else external.
- **Metro shims point at the ESM files**, because Metro 0.80's default source extensions have
  no `cjs`. They are generated by the build and git-ignored, and `npm run test:metro` bundles
  every React Native-facing entry from the packed tarball on React Native 0.74.
- **No `crypto`**: a pure SHA-256 and a fallback generator in `@inlet/shared/crash-core`,
  pinned to `node:crypto` and to a million IDs without a collision. Rejected: a dependency,
  which the package has never had.

### 29.8 Smaller calls

- The CSV export appends `installation_id`, `session_id` and `user_id` after every other
  column, so no existing column moves.
- The unclean-exit sentinel records the release it watches and the report uses it. Without
  it, an update installed over a crashing version filed the crash against the new version.
- Feedback requests now time out at 20 seconds, as crash requests did, without
  `AbortSignal.timeout`; uploads are exempt, since a 10 MB screenshot on a phone can take longer.
- No database reset was needed at the time: migration 0007 only added nullable columns and
  indexes. (Since folded into the baseline migration, section 30.3.)

## 30. The bundled object store after MinIO withdrew its distribution

> **Superseded by 30.3:** the bundled store is now RustFS, and nothing MinIO remains in the
> repository. What follows up to 30.2 is the history of how that was decided.

On September 11, 2026 MinIO stopped distributing its community edition: `dl.min.io`
answers 410 Gone and the `minio/minio` images were deleted from Docker Hub. Three things in
this repository depended on them — the bundled `docker-compose.yml`, the dev compose file,
and `scripts/local-services.mjs`, which downloads the server binary for the test suites. All
three kept working on machines that had cached them, which is why the first GitHub Actions
run was the first to notice.

**Decision: build MinIO ourselves, from its archived source, as a stopgap.**
`docker/minio/Dockerfile` builds `RELEASE.2025-10-15T17-29-55Z`, the last community release,
with MinIO's own version stamping, for amd64 and arm64 by cross-compiling, and
`.github/workflows/minio-image.yml` publishes it as `ghcr.io/guiguito/inlet-minio`. Both
compose files pin it. CI builds the same tag into `.dev/bin/minio` with
`scripts/build-minio.sh`. The API integration suite, which exercises the tag-filtered
lifecycle rule and retagging, passes against the image unchanged, and the bundled stack
serves a full feedback flow with a screenshot.

Why not the alternatives, for now:

- **Pin a community rebuild** from another registry. It puts a stranger's binary in the
  default deployment of a self-hosted product, a supply-chain choice the operator never made.
- **Switch to another S3 server immediately.** Inlet depends on one feature many lack: a
  lifecycle rule filtered by the `inlet-state=pending` tag expires uploads never attached
  to a submission (`apps/api/src/lib/storage.ts`). Without it the server starts, warns, and
  abandoned uploads accumulate. A replacement has to be proven against that first.
- **Drop the bundled store** and require the operator's own. It breaks the one-command
  deployment the Foundations PRD promises.

The cost is real: the source is archived and gets no security fixes. It is acceptable as a
stopgap because the store sits on the compose network, and `DEPLOYMENT.md` says so.

**Next step, not done here:** evaluate RustFS (Apache-2.0, MinIO-compatible, lifecycle and
tagging) against the integration suite as the long-term bundled store; Garage is the
fallback, which filters lifecycle rules by prefix rather than tag and so would need pending
uploads moved under a `pending/` prefix and copied out on submit.

### 30.1 Found on the way: the Docker image had not built since the SDK joined `build`

Commit `0a8cf7c` added `inlet-sdk` to the root `npm run build`, but the Dockerfile never
copies `packages/sdk`, so `docker compose up --build` failed with "No workspaces found:
--workspace=inlet-sdk". The image now runs `npm run build:server`, which builds exactly what
the server ships. The SDK is published to npm and never served, so it stays out of the image.

### 30.2 RustFS, evaluated (September 25, 2026)

RustFS 1.0.0 (`rustfs/rustfs:1.0.0`, GA on September 16, 2026, Apache-2.0, amd64 and arm64)
was run in place of MinIO everywhere Inlet uses an object store:

| Check | Result |
| --- | --- |
| API integration suite (366 tests: uploads, retagging on submit, purge on delete, logos) | All pass |
| End-to-end suite (83 tests, SDKs, hosted forms, UI) | All pass |
| The tag-filtered lifecycle rule Inlet writes, read back | Stored exactly: `Filter.Tag inlet-state=pending`, `Expiration.Days 1` |
| That rule enforced (an expiration date in the past) | The `pending` object deleted within 10 s, the `bound` one kept; MinIO behaves the same |
| The bundled compose stack, fresh volume | Healthy as UID 10001; no lifecycle warning; a full flow with a screenshot |
| Copying an existing MinIO bucket into it | 25/25 objects identical, with their tags and content types |
| Memory at idle | ~100 MB, as MinIO |

The evaluation also found a gap in the suite: nothing asserted that the store accepts the
lifecycle rule, since the harness ignores `ensureLifecycleRule()`'s answer. A test in
`attachments.test.ts` now does, and fails for any store that refuses it.

What counts against it:

- **It cannot read MinIO's data directory** (that compatibility is a preview). An existing
  deployment upgrading by `git pull && docker compose up` would start on an empty bucket and
  every stored screenshot would 404. Switching the default therefore needs a copy step,
  which the test above shows is straightforward: list, then object, tags and content type.
- **It is young and audited hard.** 35 security advisories in 2026, several high or
  critical — IAM condition handling, the admin API, FTP, and a stored XSS in the console.
  Inlet uses none of the affected features except the console: one root credential, no IAM
  policies, no presigned URLs, no FTP, no Object Lock, a private bucket. The console port
  should not be published by default, and the pinned version needs tracking.

It clears the bar the bundled store has to clear. Whether to switch, and when, is the
owner's call; the recommendation is in the conversation of September 25 and is to switch
with a migration command and an unpublished console, rather than to keep an archived
server that will never be fixed.

### 30.3 Switched to RustFS, and started the schema from one baseline (September 25, 2026)

The owner approved the switch, with no migration path: the only running instance is to be
reinstalled from scratch. So the project now reads as if it had started this way.

- **RustFS is the only object store.** `docker-compose.yml` runs it as the `storage` service
  (`rustfs/rustfs:1.0.0`, volume `storagedata`, no published port), and the dev compose file
  and `scripts/local-services.mjs` do the same. The local services download the RustFS
  release binary, check it against a SHA-256 pinned in the script — pinning, not fetching
  `SHA256SUMS` from the same release, is what makes it an integrity check — and run it on
  loopback. CI caches that binary instead of building MinIO with Go.
- **The web console is turned off explicitly** (`RUSTFS_CONSOLE_ENABLE=false`). The switch
  found that the binary starts the console on every interface by default, although its
  help text calls it opt-in; that console carried the one critical advisory relevant to
  Inlet (30.2).
- **Everything MinIO is gone**: `docker/minio/`, the image workflow, `scripts/build-minio.sh`,
  and the `ghcr.io/guiguito/inlet-minio` package. Sections 30 to 30.2 above are the history.
- **One baseline migration.** `apps/api/drizzle/` now holds `0000_initial_schema.sql`,
  generated from `schema.ts`. Before deleting the eight migrations, both histories were
  applied to scratch databases and compared with `pg_dump --schema-only`: the same tables,
  columns, types, defaults, 76 constraints, 43 indexes and 13 enums, differing only in the
  order of columns that were once added by `ALTER TABLE`. An installation from before this
  date cannot upgrade; `DEPLOYMENT.md` gives the reinstall.
- Rejected: a MinIO-to-RustFS copy command and keeping the migration history. Both exist
  only to carry data forward, and the one deployment with data is being reinstalled; each
  would have been code to maintain for no user.

Found on the way, both fixed: `docker-compose.dev.yml` mounted PostgreSQL 18 at
`/var/lib/postgresql/data`, which that image refuses (the bundled file already knew); and
`services-down` stopped PostgreSQL with SIGTERM, its "smart" shutdown, which waits for every
client to disconnect and so could leave it running indefinitely. It now sends SIGINT.

## 31. Release 8: analytics events in ClickHouse

The UX Analytics PRD approved on September 24, 2026 kept events in PostgreSQL: weekly
partitions per database, exact per-installation aggregates written in the ingest
transaction, and a 20 million raw-event cap that keeps about 20 days at a million events a
day. Param filters, funnels and param cohorts could only reach back that far, and the
design stopped at about ten million events a day per deployment. On September 26, before
any analytics code existed, the product owner moved events to ClickHouse to serve larger
product teams and give every analysis the same long history. PostgreSQL keeps everything
else. The PRD pages (UX Analytics, Foundations) were amended the same day; this section is
the technical record behind them. The ClickHouse claims below were checked against the
documentation and source of ClickHouse 26.8 LTS (`v26.8.11.7-lts`) unless marked
**unverified**, and every throughput or size figure is an estimate that the 8.1
measurement and the 8.3 load test must confirm.

### 31.1 The owner's decisions

- **Shipping.** ClickHouse is bundled in `docker-compose.yml` behind the compose profile
  `analytics`, as ClamAV is behind `malware-scanning`, so the package stays standalone and
  a team that never uses analytics never runs it. An external or managed ClickHouse is
  named by `INLET_CLICKHOUSE_URL`. Without it, Inlet runs as before and `/v1/health` does
  not list `analytics`.
- **One storage window.** Events are kept 13 months by default and every query covers the
  same history. The data-source rule, the per-answer `source`, the separate aggregate age
  and the "clamped to the raw window" notes are gone.
- **Disk protection.** A maximum age (13 months) and a maximum event count (500 million)
  per database, each lowerable by an Admin; the operator sets their defaults and bounds
  (FD-032). At the reference workload the cap binds first, at about 50 days, and operators
  with the disk raise it.
- **Reference workload.** Ten million events a day per database on one node of about
  8 vCPU and 32 GB. The `analytics` profile needs 4 vCPU and 8 GB for the whole stack,
  because ClickHouse's own guidance is at least 8 GB and says below 16 GB it needs tuning;
  a deployment without the profile keeps 2 vCPU and 4 GB.
- **No session record**, and **a funnel trend's own time limit** of 120 seconds (its budget is
  60 s at the 95th percentile, so the limit is not the budget).
- **Erasure by ID is a project-level action** (Foundations FD-033), so a deployment without
  the event store can still erase crash reports and submissions by installation or user ID,
  which before this change could only be reached from an analytics profile.
- Funnel, cohort and trend semantics and Appendix B are unchanged.

### 31.2 What lives where

PostgreSQL keeps what is small, mutable or needs a transaction: analytics databases with
their settings, integer key and installation secret; memberships and invitations; the
catalog and Lexicon (event names, param keys, categories), whose integer IDs the events
carry; funnels and cohorts; dropped counts and incidents; erasure, pending-erasure and
removal records; notification deliveries. ClickHouse keeps the events and what derives
from them.

| Table | Engine | Partition | Order | Fed by |
| --- | --- | --- | --- | --- |
| `events_ingest` | Null | — | — | the API's insert |
| `events` | MergeTree | database key, ISO week of the local day | database key, event-name ID, local day, installation ID, effective time, event ID | a materialized view from `events_ingest`, replays excluded |
| `installations` | AggregatingMergeTree | database key | database key, installation ID | a materialized view from `events_ingest`, replays included |
| `installation_users` | AggregatingMergeTree | database key | database key, installation ID, user ID | the same |
| `installation_first`, `user_first` | AggregatingMergeTree | database key | database key, event-name ID (0 for any event), installation or user ID | the same |
| `inlet_migrations` | MergeTree | — | version | the migration runner |

- **Dimensions are columns.** Context, country and attribution are `LowCardinality(String)`
  columns; experiments are two key-sorted arrays so they can be grouped on; params are a
  `Map(LowCardinality(String), String)` whose types the catalog records. Column
  compression does what the dimension-set table did, so AN-024 is withdrawn. Protection
  against invented values is the rate limits: an invented app version costs column
  storage, never a row in a lookup table.
- **Internal rollups are projections**, two aggregate projections on `events` (per event
  name, day, installation, user and dimensions; and per day, installation, user and
  dimensions for "any event"). A projection is written with each part, so it can never
  disagree with the events, and it vanishes with a dropped partition, which is exactly
  AN-035. **Unverified:** whether the optimizer uses them for the two-level unique-count
  queries and period expressions, and what rebuilding them costs on erasure. The 8.1 spike
  answers both before the schema is frozen; the fallback is SummingMergeTree rollups fed
  by materialized views plus a nightly reconciliation against the events.
- **Installation state is materialized views with idempotent states** (`min`, `max`,
  `argMin`, `argMax`), so an event stored twice, or replayed, changes nothing. The install
  time is `argMinIf(effective time, (received time, effective time, event ID))` over
  qualifying events — not background, or a server installation — so it is the effective
  time of the first event *received*, which never moves, as AN-031 requires; a naive
  `min(effective time)` would move it when a late event arrives. The latest user ID is the
  one last seen, derived at read time, so an erasure corrects it for free. (Built as `minIf` of a
  tuple led by the ordering times rather than `argMinIf` keyed on the event ID: 33.1.)
- **Partitions per database and ISO week.** About 57 per database at 13 months: 2,850 at
  the default 50 databases, inside ClickHouse's guidance of partition-key cardinality
  below 1,000 to 10,000. Age, cap and database deletion are `DROP PARTITION`, and
  `system.parts` gives each database's rows and bytes exactly (AN-166, AN-167).
  `max_partitions_per_insert_block` defaults to 100 and throws beyond it; an asynchronous
  flush mixing databases and late weeks can pass that, so Inlet sets it to 1,000.

### 31.3 Ingest

1. Authenticate, rate-limit, validate and sanitise with `@inlet/shared`, compute the
   effective time and check the acceptance floor, all as before.
2. Insert new catalog entries in PostgreSQL (`on conflict do nothing returning`), so a
   stored event always has its name.
3. Drop duplicates. Each event's whole sort key is known at ingest, so one query reads the
   primary key for the batch's keys. An in-process map of keys in flight makes concurrent
   copies of one event wait for the first; a key whose insert failed or timed out stays
   blocked for ten seconds, longer than the asynchronous flush, because a buffered row can
   still land after the client gave up. For the first two seconds after start, ingest
   answers `503` so buffers left by the previous process flush before any lookup.
4. Resolve install times from an LRU cache, else from `installations`; a new
   installation's install time comes from the batch's first qualifying event by the same
   ordering the view uses, and batches creating the same installation are serialised in
   process so they stamp the same install ages. An erasure or the daily pruning evicts the
   installations it removes, so one that sends again starts over consistently.
5. Compute local day, week, month and install ages in the API with ICU, because ClickHouse
   refuses non-constant timezone arguments (`allow_nonconst_timezone_arguments` is off by
   default and documented as "please do not enable").
6. One insert into `events_ingest` with `async_insert=1, wait_for_async_insert=1`, which
   acknowledges only after the flush is written. Duplicates go in with `is_replay=1`, which
   feeds only the installation views.

A view that fails does not roll back the write to the source table. That is why counts
are projections rather than view-fed rollups on a plain MergeTree (they would drift), and
why duplicates are replayed: a retry after a failed view completes the installation state.

| Failure | Outcome |
| --- | --- |
| Catalog written, ClickHouse insert fails | `503 analytics_unavailable`; the retry stores the events |
| ClickHouse writes, the answer is lost | The retry finds duplicates and replays them; nothing counts twice |
| A batch spanning two weeks half written | The retry deduplicates the written part and inserts the rest |
| An installation view fails | The retry heals it; a client that never retries leaves a gap, logged and accepted |
| ClickHouse down | `503` with `Retry-After`; the SDK keeps its queue; nothing else waits |

Accepted divergence: an `eventId` reused for another name or installation is a different
event (AN-013 says so). Latency: the adaptive asynchronous timeout is 50 to 200 ms, so the
ingest budget moves from 100 to 300 ms at the 95th percentile. Single-instance topology
(Foundations §4) is what makes the in-process map enough; a second instance needs a shared
one.

### 31.4 Queries

- `@clickhouse/client` over HTTP, server-side query parameters (`{name:Type}`) for every
  value, a `readonly=2` user for reads and another for ingest, and per-query
  `max_execution_time`, `max_memory_usage` and `max_threads`. Time and memory breaches
  both answer `query_limit_exceeded`, which replaces `query_timeout`.
- `uniqExact` and `medianExact` only: `uniq` is approximate, and so is `median`.
- Periods of a day or longer come from the stored `local_day`; only hour buckets and "the
  last 60 minutes" pass the reporting timezone, one constant per query. **Unverified:**
  `toStartOfHour` in half-hour-offset zones.
- **Funnels are not `windowFunnel`.** It returns the longest chain from any step-1 event
  within the window, whereas AN-083 enters at the *first* step-1 occurrence in the range,
  orders by effective time then event ID, and excludes the occurrence that reached the
  previous step. The query sorts each unit's step occurrences into an array and walks it
  with generated `arrayFirst` expressions, one per step; open funnels and the trend view
  (`arrayJoin` over entry groups) are variations of the same walk.
- Cohorts with unfiltered starts take members from `installations` or the first-occurrence
  tables and returns from the rollups; a filtered start reads the events and is marked
  `firstInWindow`. Sessions and crash-free sessions read `app_started` and
  `session_crashed`, which the event-name prefix of the sort key prunes.
- AN-205's connection pool becomes three query slots in the API with the same fairness
  rules, plus a second slot per caller for a funnel trend, so a two-minute trend does not
  lock its user out of every other screen; ClickHouse's limits do the rest. Profile prefix
  search, the recent-installations list and erasure previews scan and so take a slot too.
- `bloom_filter` skipping indexes on `installation_id` and `user_id` serve profiles,
  drill-downs and erasure previews, since neither ID leads the sort key.

Estimated at the reference workload (about 4 billion events over 13 months, 8 cores, 100
to 300 million rows a second for simple aggregation): Overview under a second; trends
from the rollups 0.3 to 1.5 s; a param filter over 13 months 8 to 20 s, hence its 20 s
budget; a funnel's steps over 14 days 1 to 2 s and its trend by day over 90 days 5 to
10 s; the trend by week over 13 months 20 to 60 s, hence its own 120 s limit; cohorts 1 to
2 s; profiles and prefix search under half a second.

### 31.5 Retention, deletion and erasure

- **Age and cap:** raise the acceptance floor in memory, then drop whole weeks. Row counts
  come from active parts in `system.parts` and include rows deleted but not yet merged
  away, so the cap can overcount slightly. A week an insert racing the drop recreates is
  dropped by the next pass.
- **Installation state:** once a day, lightweight `DELETE` of the installations with no
  event within the maximum age, from every installation table.
- **Lightweight deletes, and every derived table explicitly.** A lightweight `DELETE`
  masks rows at once (`lightweight_deletes_sync` defaults to waiting) and leaves the files
  to merges. Materialized views do not follow deletions, so erasure, event-name deletion,
  pruning and database removal delete from each table. A table with projections refuses
  lightweight deletes unless `lightweight_mutation_projection_mode` is `drop` or
  `rebuild`; Inlet uses `rebuild`, whose cost per touched part the 8.1 spike measures.
- **Erasure:** the request resolves the installations to erase with a user ID and writes a
  pending erasure holding the ID, those installations and its time; every read skips those
  IDs' rows *received before that time*, so events the same IDs send afterwards, which
  erasure must not prevent, stay visible and survive the worker's deletes, which carry the
  same bound. The worker runs the deletes, and forces removal
  from disk with `ALTER TABLE … APPLY DELETED MASK IN PARTITION` on the partitions it
  touched, within 30 days, because old partitions rarely merge on their own. Thirty days
  matches the one month GDPR allows for answering an erasure request; the operator may
  shorten it.
- **Event-name deletion:** deleting the PostgreSQL row retires the name's ID, which makes
  its data unreadable at once; a name sent again gets a new ID. The worker then deletes
  its rows, which rebuilds the projections of almost every part (estimated 20 to 60
  minutes at 4 billion events; measure).
- **Database removal:** drop every partition of the database key from each table, then
  delete the removal record. Keys are never reused, and a daily sweep treats ClickHouse
  keys or name IDs that PostgreSQL no longer knows, as after restoring an older PostgreSQL
  backup, as deletions.

### 31.6 Operations

- **Storage:** about 30 to 45 bytes an event compressed (the event ID, about 10 bytes, and
  params dominate; sorted installation IDs and times compress to a few bytes), planned at
  50 bytes including projections and indexes, against PostgreSQL's 450. The 8.1
  measurement confirms it on seeded data.
- **Memory:** `max_server_memory_usage` set in bytes, caches and background pools reduced
  and the log tables off on the Small host, as ClickHouse's small-machine guidance says.
  **Unverified:** cgroup memory detection in the container.
- **Compose:** `clickhouse/clickhouse-server:26.8` pinned to a patch release, under
  `profiles: ['analytics']`, with a volume, a raised `nofile` limit and no published port.
  The `inlet` service gets `INLET_CLICKHOUSE_URL=http://clickhouse:8123` by default and
  does not wait on the service, so the profile alone enables analytics; the API lists
  `analytics` once ClickHouse answers and its migrations have run, and keeps retrying in
  the background until then.
- **Without the event store** means none configured, or the configured one not yet answered
  and migrated since the API started; only then does creation answer
  `analytics_not_enabled`. Existing databases answer `503 analytics_unavailable` in that
  state and in any later outage.
- **Health:** an outage after start keeps `/v1/health` at 200 with `analytics` still listed. Failing it would restart
  the container and take feedback and crash collection down with analytics.
- **Migrations:** numbered, idempotent SQL files under `apps/api/clickhouse/`, applied at
  start under `INLET_MIGRATE_ON_START` and recorded in `inlet_migrations`. Drizzle stays
  PostgreSQL-only.
- **Backups:** `BACKUP DATABASE … TO S3(...)` into the bundled RustFS or to a disk, with
  incremental `base_backup`. Not atomic with `pg_dump`: restore PostgreSQL first, then
  ClickHouse, and the daily orphan sweep reconciles the difference.
- **Local services and CI:** ClickHouse publishes macOS binaries for arm64 and x86_64
  without checksums, so `scripts/local-services.mjs` pins its own SHA-256, as it does for
  RustFS; Linux uses the `clickhouse-common-static` archives. The binary is several
  hundred megabytes, so CI caches it. Tests reset with `TRUNCATE` and run deletes with
  `mutations_sync=1`.

### 31.7 Rejected

- **Keep PostgreSQL only.** It met its budgets at a million events a day on paper, but its
  0.45 KB an event is why the raw window was 20 days, a year of param filters and funnels
  was out of reach, and ten million a day was its ceiling for a whole deployment.
- **Either engine, chosen by the operator.** Every query written and tested twice.
- **ReplacingMergeTree to absorb duplicates.** It deduplicates only on merge, so counts
  are wrong until then unless every query pays for `FINAL`, and rollups fed from the same
  inserts would never deduplicate at all.
- **Rollups as materialized views on a plain MergeTree.** A failing view does not roll
  back the source write, so the two drift. Kept only as the fallback of 31.2, with a
  reconciliation.
- **`windowFunnel`**, for the semantics in 31.4.
- **Partitions by time alone.** Idiomatic for many tenants, but per-database retention and
  deletion become row deletions and mask rewrites, and per-database bytes become an
  estimate. Inlet has at most tens of analytics databases.
- **Partitions by month per database.** Fewer partitions, but the cap would move by a
  month of volume, which already exceeds the default cap at the reference workload.
- **A session table.** With one window, the events answer every question it served, and
  it would be one more table to erase and delete. A lifetime session count is what is
  lost.
  *Reversed by measurement (33.12d):* at the reference density, grouping every `app_started` of
  the Overview's range by session took 6.3 s and 4.7 GiB, and one grouped scan of the events 3.5 s,
  against a 1 s budget for the whole Overview; `session_rollup` (an internal rollup, AN-035, not
  AN-038's withdrawn session record) answers the same statement in about 0.3 s.
- **The Small tier on 4 GB with analytics.** Against ClickHouse's own guidance; the
  deployment without the profile keeps it.
- **ClickHouse started by the API inside the Inlet image.** About 150 MB more for every
  deployment, two servers sharing one container's memory, and the API as a process
  supervisor.
- **Approximate counters** (`uniq`, `uniqCombined`, sampling). The PRD promises exact
  numbers.

### 31.8 A convention for withdrawn requirements

The PRDs had never removed a requirement. A withdrawn one keeps its ID and its line, which
reads `**AN-024:** (Withdrawn September 26, 2026: reason.)`, so every citation still
resolves and the numbering never shifts. AN-024 (dimension sets), AN-038 (the session
record) and Appendix B.7 (the data-source rule) are the first.

## 32. Release 9: Remote Config, the specification's technical choices

Specified on September 26, 2026 (Remote Config PRD, `RC-xxx`), before any code, to ship
before Release 8. The owner's decisions are in section 14 of the PRD; this section records
the technical choices behind the requirements and what was rejected. Nothing here is
measured yet: the 9.1 load test must confirm the fetch budget of PRD section 9.4.

### 32.1 Where things live
- **PostgreSQL only.** Drafts, versions and hourly reach counters are small and relational.
  Remote Config depends on no optional service (Foundations FD-009), so it works on a
  deployment without the `analytics` profile.
- **The template is one `jsonb` document** per draft and per version, validated by one
  schema in `@inlet/shared` that the API, the MCP server and the SDK share, as the form
  template is. Parameters and conditions are not normalised into rows: a version is read
  whole, compiled whole, diffed whole and exported whole.

### 32.2 The fetch path
- **Server-side evaluation, compiled in memory.** Each active version is compiled once, at
  publish, into an evaluator: lists become sets, versions are pre-parsed, and each
  condition becomes a closure over the normalised context.
- **Answers memoised by outcome.** Evaluating a context yields the vector of true
  conditions and assigned variants. The answer and its ETag depend only on the version and
  that vector, so the serialised, compressed answer is cached per `(version, vector,
  encoding)` in a map bounded in bytes, with misses bounded per database, and built once
  per version for each shape of the fleet. The refresh interval travels in the cached body,
  so a settings change drops the cache; an answer carrying warnings is built per request.
- **The ETag hashes the answer, not the outcome.** An ETag over the version and the true
  conditions would change every context's ETag on every publish, sending whole answers to
  the whole fleet, and would let anyone holding the key tell whether a user ID is on a list
  that gives no parameter a value. Hashing the serialised values, experiments and live keys
  changes it only when what the context receives changes.
- **The ETag travels in the body, and "not modified" is a small `200`.** A `304` answering
  a `POST` is handled inconsistently by browsers' `fetch`, React Native and intermediaries.
  A `GET` would put installation and user IDs in the address, which proxies log.
- **No database work per fetch.** Credentials and databases are cached for ten seconds,
  unknown ones as absent for as long, and a credential's last-used time is written by the
  worker instead of per request as `touchCredential` does today; reach counts accumulate in memory and the worker writes them every ten seconds, as the
  analytics data-health counters do (AN-006).
- **Rejected: client-side evaluation.** It ships user-ID lists and unreleased values to
  every device; the vendors that do it had to add hashed comparisons, encrypted payloads
  or opt-in exposure per flag.
- **Rejected: streaming updates in Release 9.** A held connection per foreground device is
  the opposite of a light server. The later path is an invalidation event carrying a
  version number, after which the SDK fetches.

### 32.3 Evaluation
- **Buckets:** SHA-256 over `salt:p:unit` or `salt:v:unit`, the first four bytes modulo
  10,000. Percentages are stored as integer hundredths of a percent, as weights are:
  `bucket < 0.07 × 100` in floating point admits one bucket too many for 573 of the 10,001
  possible values. SHA-256 is in every runtime Inlet targets, the modulo bias is below one in
  400,000, and separate tags keep a split's population percentage independent of its
  variants. The salt is per condition, so reordering or editing conditions never moves a
  unit; only Reshuffle does.
- **No regular expressions.** A Creator-supplied pattern run by a backtracking engine on a
  public route is a denial-of-service lever; RE2-style engines are a native dependency.
- **A missing attribute fails every rule except `notExists`,** so `notIn` never admits a
  context that simply did not say.
- **Version comparison** is a small parser (Appendix B.2 of the PRD), not a semver
  library: application versions are often two or four parts.

### 32.4 Lifecycle and SDK
- **Rollback publishes a new version** rather than reactivating an old one, unlike forms
  (FR-042E): the reach per version and "clients on version 16" must never be ambiguous.
- **The draft lock is the forms' revision check,** plus per-parameter and per-condition
  routes, so that agents and concurrent editors do not overwrite each other's work.
- **The config module creates the installation ID** (Foundations FD-016 amended), because
  Release 9 ships before the analytics module that was meant to own it. It writes the ID
  under one key every module reads, so that the analytics module adopts it. It is held
  apart from the `installationId` field the crash and feedback modules attach, because the
  published 0.2.x modules attach that field whenever it is set: filling it would put a
  persistent device ID on every crash report of an application without analytics.
- **Answers are bound to the context they were fetched for,** by app version, build and user
  ID, so that a launch after an update never starts on values resolved for the previous
  version, and a change of user activates the new user's answer at once.
- **Activation at the next launch, except the first fetch before any read and live
  parameters.** Rejected: Firebase's separate fetch and activate calls, the most reported
  source of "I published and nothing changed"; and immediate application by default, which
  changes screens under users.
- **A lenient fetch context.** Ingest envelopes are strict because they store what they
  accept; a fetch stores nothing, and refusing one would leave an application on stale
  values because a newer SDK added a field.

## 33. Release 8: how it was built

Section 31 is the design written before any code; this section records what building it
decided and found, piece by piece (`docs/plans/ux-analytics-release-8.md`). Where it
departs from 31, it says so.

### 33.1 The event store, and the 8.1 spike (piece 1, September 26, 2026)

**Version.** ClickHouse `v26.8.12.53-lts`, published September 26, 2026, a patch later
than the `v26.8.11.7-lts` section 31 names. It is pinned in four places that move together:
`CLICKHOUSE_VERSION` in `scripts/local-services.mjs`, the image tag in `docker-compose.yml`
and `docker-compose.dev.yml`, and the CI cache key. The local binary is checked against a
SHA-256 pinned per platform, computed from the downloads themselves: ClickHouse publishes
no checksum for its macOS binaries and only `.sha512` files for the Linux archives. All four
matched the digest GitHub reports for each release asset, and the two Linux archives their
`.sha512` files.

**Client.** `@clickhouse/client` 1.23, a dependency of `@inlet/api` alone, over HTTP. It is
ClickHouse's own client, has no dependency, types `ClickHouseError` with the server's code,
and binds server-side query parameters. Rejected: the native TCP protocol (the Node clients
for it are community-maintained, and HTTP is what a managed ClickHouse and a reverse proxy
expose), and a query builder (nothing it would build is not a plain parameterised string).

**What `apps/api/src/db/clickhouse.ts` does.**

- Two clients: a writer, and a reader that is a separate read-only user where the operator
  names one, and otherwise the writer with `readonly=2` sent on every read. `2` rather than
  `1`, because `1` also forbids a query from setting its own `max_execution_time`,
  `max_memory_usage` and `max_threads`, which the query layer must (31.4). Both behaviours
  are tested against the real server.
- A read waits for its own `max_execution_time` plus 10 seconds before the client gives up,
  so ClickHouse answers TIMEOUT_EXCEEDED first. The client's default, 30 seconds without a
  byte, cut a read under a 120 s limit at 30 s and reported it as an outage (found in
  verification). The reader also sets `output_format_json_quote_64bit_integers = 1`: 26.8
  sends 64-bit integers as bare JSON numbers by default, which `JSON.parse` rounds above 2^53.
- Readiness in the background, as 31.6 designed: the first failure logs one warning with the
  fix, retries run 5 s doubling to a minute, quietly, for ever; the state becomes `ready`
  once the migrations are applied and never reverts. So adding the `analytics` profile to a
  running deployment turns analytics on within a minute, without a restart.
- Errors map in one place, applied by every helper: TIMEOUT_EXCEEDED and
  MEMORY_LIMIT_EXCEEDED are `query_limit_exceeded`; no answer, a proxy's error page, or a
  ClickHouse code that means "not now" (too many parts, no space, unknown database,
  authentication failed, …) is `503 analytics_unavailable` with `Retry-After: 30`; anything
  else — a syntax error, an unknown column — stays an internal error, because it is a defect
  a client must not retry for ever. `ApiError` gained `retryAfterSeconds`, sent as the
  header by the error handler, so no route sets it by hand as the crash route still does.
- The migration runner: numbered files, split on `;` outside quotes and comments, applied in
  order and recorded in `inlet_migrations`. With `INLET_MIGRATE_ON_START=false` the store
  becomes ready only once every file is recorded, so a deployment that migrates by hand
  never lists `analytics` over a missing table.
- The database is created only when `system.databases` lacks it, so a managed ClickHouse
  whose writer may not create databases works once its operator has made one. The URLs must
  not carry a path; `INLET_CLICKHOUSE_DATABASE` names the database, one identifier.

**Found on the way.** A MergeTree table *with a projection* is checked at `CREATE` against
the built-in `number_of_free_entries_in_pool_to_execute_mutation` (20) and
`…_to_execute_optimize_entire_partition` (25), ignoring any `<merge_tree>` override in the
server configuration, against `background_pool_size × background_merges_mutations_concurrency_ratio`.
A background pool of 4, as a small host wants, therefore refuses `CREATE TABLE events`.
Both configurations raise the ratio to 8 instead (4 × 8 = 32).

**The installation-scoped states changed from 31.2.** 31.2 planned `argMinIf(value,
(received time, effective time, event ID))`. Measured, that stored a random 16-byte event ID
in every state, and `installations` came to 142 bytes a row against a budget of 100.
Dropping the event ID from the key made an exact tie (two qualifying events of one
installation received in the same batch with the same millisecond) resolve by whichever
part a read met first, which can differ between two reads until the parts merge. The
schema instead keeps `minIf`/`maxIf` (and `min`, as a `SimpleAggregateFunction`) of a named
tuple that starts with the ordering times and carries the values after them: `install` is
`min((received, time, day, dimensions…))` over qualifying events, `latest` is `max((time,
received, dimensions…))`, a first occurrence `min((day, received, time, dimensions…))`. A
tie then falls to the values themselves, deterministically; a replay is the same tuple and
changes nothing; and the times are stored once instead of in a key beside the value. On the
seeded data it derived exactly the values the `argMin` form did for all 279,995
installations, at 79 bytes a row, and 35 for a first occurrence where `argMin` took 63.
The state columns are `ZSTD(3)`, since they are mostly dimension strings that repeat. The
latest dimensions come from the latest *qualifying* event, which for a device installation
is the latest non-background event and for a server installation, all of whose events are
background, its latest event (AN-031 does not say "non-background" for them).

**The spike: method.** `scripts/analytics-seed.mjs` creates a scratch database with the
migration, then inserts into `events_ingest` with `INSERT … SELECT FROM numbers()`, a million
events per statement, so every row passes through the same views and projections the API's
inserts will. The shape follows the reference workload of PRD 9.5: 100,000 active
installations a day out of 300,000 (a fifteenth replaced daily), 100 events per installation
a day, so 10 million a day; about 15 distinct names per installation per day out of 60,
weighted towards the low IDs; 2% background events; UUIDv7 event IDs whose time is the
event's; 60% of installations with a user ID; realistic dimension cardinalities (5
platforms, 15 platform versions, 6 to 9 app versions over the month, 12 locales, 40
countries, 10 attributions, two experiments on half the installations); one or two params on
two thirds of the events; about three sessions per installation a day. After seeding it
merges every partition (`OPTIMIZE … FINAL`, the state a long-lived deployment's parts
reach), then measures from `system.parts` and `system.projection_parts`, times each query as
the median of five runs at `max_threads = 4` (half the reference node's cores, as 9.5
assumes), reads each plan with `EXPLAIN`, and runs the deletes.

**Machine.** A laptop: Apple M5, 10 cores, 24 GB, macOS, ClickHouse from the local services.
Its 4 GB memory ceiling was raised to 12 GB for the measurement run, for the reason under
"Erasure" below. **The reference node (8 vCPU, 32 GB, 4.1 billion events) and the Small host
were not measured**; PRD 15 "8.1" asks for both before the migration merges, and they need
those machines.

**Storage**, at 300 million events over 30 days (the first run, at 100 million over 10 days,
gave 45.3 bytes an event and the same per-row figures to within a byte):

| Table | Rows | Bytes on disk a row | Budget |
| --- | --- | --- | --- |
| `events`, projections and skipping indexes included | 300,000,000 | **44.4** | 50 |
| of which projection `by_event_day` | 42,502,193 | 5.0 an event | |
| of which projection `by_day` | 5,601,096 | 0.5 an event | |
| `installations` | 300,000 | **79.3** | 100 |
| `installation_users` | 179,564 | 33.4 | 100 |
| `installation_first` | 15,489,433 | 36.0 | 100 |
| `user_first` | 8,480,646 | 24.2 | 100 |

The event ID is the largest column at 15 bytes an event (ZSTD saves one byte of sixteen;
the 74 random bits of a UUIDv7 are the floor), then the session ID (6), the two times (3.5
each) and the installation ID (2.3); every dimension column is under half a byte.
Extrapolated to the reference workload: 4.1 billion events × 44.4 bytes is about 180 GB
(PRD 9.5 planned 205 GB at 50 bytes). The installation-scoped tables grow with installations
and with the names each sends, not with events: at 300,000 installations and 60 names they
hold 0.8 GB here; five million installations over 13 months, each sending most of 60 names,
would hold about 13 GB, somewhat above the 5 to 10 GB PRD 9.5 states, which depends on how
many installations a reference product accumulates.

**Queries**, at 300 million events and 30 days (the funnel over its last 14), the two-level
shapes reading the rollups:

| Query | Time | Reads | Without projections |
| --- | --- | --- | --- |
| Trend, one event, by day, unique installations (two levels) | 85 ms | `by_event_day` | 168 ms |
| The same with `uniqExact(installation_id)` in one level | 109 ms | `events` | |
| Trend, one event, by day, events | 10 ms | `by_event_day` | |
| Trend, one event, by week, unique installations | 47 ms | `by_event_day` | 152 ms |
| Trend split by app version, by day | 135 ms | `by_event_day` | 303 ms |
| Active installations a day, any event (DAU) | 89 ms | `by_day` | 1,540 ms |
| Trend with a param filter (`params['plan'] = 'pro'`) | 368 ms | `events` | |
| Funnel of three steps over 14 days, steps view | 884 ms | `events` | |
| Weekly cohorts from `installations`, returns from the rollup | 197 ms | `by_event_day` + `installations` | |

Scaled by the rows each reads to 90 days and 13 months at the reference workload, on four
threads: a one-series trend over 90 days by day about 0.3 s (budget 0.5 s), by week over 13
months about 0.6 s (2 s), split by app version about 0.4 s (1.5 s), a param filter over 13
months about 5 s (20 s), the funnel's steps over 14 days about 1 s (3 s), 12 weekly cohorts
about 0.5 s (2 s). A laptop core is faster than a typical server vCPU, so these are
optimistic by a factor the reference node must measure. The same queries run at the
laptop's 4 GB ceiling, straight after seeding, took 1.1 to 3.9 times as long (the funnel
2.1 s, the cohorts 0.8 s).

**Whether the optimizer uses the rollups.** Yes, for the shapes 31.4 needs, and only
when written for them: an aggregate projection answers a query only with the aggregates it
stores, so `uniqExact(installation_id)` in one level reads the events, whereas the same
count written as an inner `SELECT …, installation_id, count() … GROUP BY …, installation_id`
and an outer `count()` reads `by_event_day`. Filters and splits on any dimension, the
install ages, `toMonday(local_day)` periods and the `platform`/`installation_kind` conditions
of "active" all stay on the projection. Its answers equal the events' exactly
(`optimize_use_projections = 0` gives identical output), before and after the deletes.

**Erasure.** A lightweight `DELETE` of one installation from `events`, with
`lightweight_mutation_projection_mode = 'rebuild'`, took 93 s, and of one user ID 73 s, each
rewriting the projections of every part holding one of its rows (five weekly parts here;
parts without a match are left alone). The installation-scoped tables took 9 to 110 ms. At
the laptop's 4 GB ceiling the rebuild of one 70-million-row part ran out of memory and the
mutation retried until killed: rebuilding a projection aggregates the whole part at once,
where inserts and merges build it incrementally. With `drop` instead, the same delete took
2.0 s, the touched parts answer from their events meanwhile (still exactly), and
`MATERIALIZE PROJECTION` of both afterwards took 81 s — the same work, deferred.
`APPLY DELETED MASK` over the whole table took 115 s.

Extrapolated: rebuilding costs about 0.3 s per million rows touched on this machine, so an
installation active over all 13 months of a reference database (4.1 billion events) costs
about 20 minutes of background merging per `DELETE` statement, and one active for a month
about 1.5 minutes; the cost is per statement and per part, not per ID. Memory: a reference
week is a 70-million-row part, whose rebuild fits the reference node's 24 GB but not 4 GB;
a Small-host week is 7 million rows, a tenth of it.

**Decision.** Projections as the internal rollups, as 31.2 planned: they keep 13-month
trends and the Overview inside their budgets for 12% more disk, cannot drift from the
events, and survive erasure exactly. Not the fallback of view-fed rollup tables, which would
need the reconciliation this avoids; and not "no rollups", which AN-035 allows but which the
DAU figure (1.5 s at 30 days, so seconds at 90) rules out for the Overview. The mode stays
`rebuild`, as 31.5 decided, so that no read ever pays for a projection a delete dropped.
What the measurement adds for the erasure worker (piece 10): delete many IDs in one
statement, `WHERE installation_id IN (…)`, since the cost is per statement and part; run
the deletes where the memory allows, the reference node's settings having room and the
Small host's parts being small; and if either proves too slow on the reference node, switch
to `drop` followed by a scheduled `MATERIALIZE PROJECTION … IN PARTITION`, which the spike
showed answers correctly in between.

**Not measured here**, and owed before the migration merges (PRD 15 "8.1"): the reference
node at 4.1 billion events, the Small host at its workload, the ingest path (it does not
exist yet: the seed inserts a million rows per statement, where ingest inserts at most a
hundred), and query concurrency.

### 33.2 The contract and analytics databases (piece 2, September 26, 2026)

**The envelope is a function, not a schema.** `validateEvent` in
`@inlet/shared/analytics-core` implements section 9.1 with no Zod, so the SDK bundles the
very code the API runs (AN-222) and the subpath stays free of Node imports. It never throws:
it answers the normalised event and its warnings, or one rejection with its field. Its order
is fixed and tested: sanitise every string, keys included, down to the two levels an event
has and never deeper, so a nested or circular value is refused at its field rather than walked
(recursing into 20,000 nested arrays, a 40 KB body, overflowed the stack and would have made
ingest answer a condition of the data with a 5xx), with objects rebuilt by `Object.fromEntries`
so that a `__proto__` key is a field (`unknown_field`, or a param key the pattern allows) and
never a prototype that could smuggle in a `name`; refuse a field
section 9.1 does not name, nested ones included (`app.channel` is `unknown_field`), before
any bound, so a typo is reported first as crash ingest does; then each field in the table's
order; then `missing_identity` after placeholder user IDs are dropped; then the 8 KiB check
on the normalised event as it would be stored. Rejected: Zod with `strictObject`, as the crash
envelope does, which would put Zod in the analytics bundle against FD-013 and makes the
"truncate with a warning" rule awkward to express.
Two readings of the table recorded here: an empty category or attribution is no value
rather than an error (the event store stores `''` for none), and an experiment variant may be
empty, since the table bounds it at 40 characters and says nothing else. A `country` is
accepted in either case and stored upper case. A timestamp must be a real calendar day:
`Date.parse` alone turns February 30 into March 2.

**Query definitions are Zod, with flat filters.** A filter is one object, `field`, `key`,
`op`, `values`, checked by a `superRefine` that reports each broken rule at its own path
(`key`, `op`, `values`) and follows AN-062: standard fields take is, isNot, isSet, isNotSet;
app and platform versions add startsWith; install ages take between only, two whole numbers
in order; a param takes is, isNot, contains, isSet, isNotSet, and gt and lt with one number;
experiments behave as standard fields with a key. Rejected: a discriminated union per field
and operator, whose failures come back as "no union member matched" at the filter's path,
which `invalid_query` could not turn into a useful message. Defaults are applied by the
schemas (last 30 days by day; closed, seven days, installations), so the declared types
in `analytics-core.ts` are the normalised definitions, and `Assert<Exact<…>>` in `analytics.ts`
proves at compile time that each `z.infer` equals them. `Exact` answers `false`, not `never`:
the tuple of `never` that `form.ts` and `answers.ts` use compiles whatever the types, since
`never` satisfies every constraint, so their check has never been able to fail. Choices the PRD leaves open: a saved funnel's
default range and view are `defaultRange` and `defaultView` in its definition, and a cohort's
absent `defaultRange` means the last 12 periods; splits take the standard dimensions, an
experiment or a param, not user or installation IDs (a line per ID is not a split) nor
category; population filters are the standard dimensions, experiments and install
attribution; a cohort run by ID may override granularity, range and population filters for
every cohort, not only Retention; bounds the PRD does not set are 20 filters per list, 100
values per filter, 256 characters per value and 80 per label. The hour interval's seven-day
limit stays a run-time check, since a preset's length depends on today.

**Limits are the deployment's, not a database's.** The event-name, param-key and category
limits are not columns of `analytics_databases`; every read returns the operator's current
values as the database's `limits`, and ingest (piece 3) applies those. PRD 9.3 listed them as
columns, and a column would have frozen the value an operator had at creation: raising
`INLET_ANALYTICS_EVENT_NAMES_MAX` would then help no existing database, which is the opposite
of why FD-032 lets an operator change it. The storage settings do stay per database, because
AN-161 lets an Admin change them; like crash retention (29.6), a read applies the stored value
at the operator's current bounds without rewriting it, and the lateness window never exceeds
the maximum age in force. The lateness window is stored at creation from the operator's
default (AN-160), so a later change of that default moves only new databases.

**The timezone check asks both timezone databases.** A zone is accepted when Node's ICU
accepts it and ClickHouse's `system.time_zones` lists it verbatim (AN-002, 9.4). ICU alone
is not enough twice over: it accepts `+02:00` and `GMT+0` as zones, and it matches names
regardless of case and resolves aliases, so `europe/paris` would pass and then be stored in a
form ClickHouse refuses. An explicit pattern refuses anything that starts with an optional
`UTC`, `GMT`, `UT` or `Z` and then a sign and a digit, before either lookup, so offsets are
refused even when an event store is unreachable. `Etc/GMT+2`, which is a real IANA name with
POSIX's inverted sign, is accepted because both databases list it and AN-002 accepts every
listed name. The ClickHouse lookup runs through the reader, so
once the store has been ready an outage answers `503 analytics_unavailable`, never
`analytics_not_enabled` (AN-005); on a deployment without a store, creation answers
`analytics_not_enabled` before looking at the zone, since that is the step the caller must
take first. The interface's table of renamed zones (`apps/web/src/lib/timezones.ts`) was
checked against the IANA `backward` file on September 26, 2026: its "Alternate names" section
and Pacific/Enderbury's link to Pacific/Kanton. Rejected: carrying a zone list in the API,
which would drift from both ICU and ClickHouse.

**The database limit is counted under a lock.** Creation takes
`pg_advisory_xact_lock(hashtext('inlet.analytics_databases'))`, counts, and inserts the
database and its Retention cohort in the same transaction, so two concurrent creations
cannot both take the fiftieth place. A hard ceiling of 175 databases keeps a deployment near
10,000 weekly partitions at 13 months, the upper end of ClickHouse's guidance (31.2).

**Keys are identities; key-scoped tables have no foreign key.** `analytics_databases.key` is
`GENERATED ALWAYS AS IDENTITY`, so a key is never reused even after its database is deleted
while the event store still holds its rows (AN-004). The catalog, params, categories,
dropped counts, pending erasures and removal records are keyed by it with no foreign key, so a
deletion never cascades through them inside the request; funnels, cohorts, incidents,
memberships and invitations are few and go by cascade. Deleting a database, or its project,
inserts `analytics_database_removals (database_key)` in the deleting transaction; piece 9's
worker drops the partitions and the key-scoped rows. The event-name ID is a bigint identity,
where the event store carries a `UInt32`, and ClickHouse reads 2^32 into a `UInt32` as 0, the
"any event" ID, without an error. The identity's sequence therefore stops at 2^32 - 1
(`MAXVALUE 4294967295`), so an ID past the bound fails loudly in PostgreSQL instead of merging
two names in the event store. The sequence is shared by every database and an
`INSERT … ON CONFLICT DO NOTHING` spends a value even when it inserts nothing, so ingest
(piece 3) looks a name up, in its cache and then in the table, before inserting it.

**The deletion impact counts device installation records.** "Installations" is the number
of installation records (`HAVING max(has_qualifying) = 1`) whose kind is `device`. A server
installation is counted by its user ID, which the impact lists separately, and the test
installation is a fixture a team never thinks of as one of its installations; counting either
would make "3 installations" wrong for a backend-only product or after a test event. User IDs
are the distinct non-empty user IDs of `installation_users`. Events are `count()` of `events`,
which honours lightweight deletes. While the event store is unreachable, or a count exceeds
its limit, the three are `null` with `eventStore: "unavailable"`, and deletion proceeds. The
impact asks `EventStore.reachable()` (two seconds) before counting, so a store that hangs
rather than refuses answers within seconds instead of after the 40-second query timeout.

**Whether the event store answers is part of the database read.** `GET
/v1/analytics-databases/{id}` adds `eventStore`, from `EventStore.reachable()`, a `SELECT 1`
through the reader with a two-second cap, so the page can say in one sentence that the store
is unreachable (8.1) even on panels that make no analytics call yet. Rejected: a status route
of its own, which the PRD does not list, and reading `/v1/health`, which by design keeps
listing `analytics` through an outage. The list route does not ask, so listing never waits.

**`contentLevel` is ignored for an analytics database** (AN-190): the shared Slack settings
route accepts and stores it, as it does for a crash database, and piece 9's renderer never
reads it. Rejected: refusing it, which would need the shared plugin to know database types
for one field.

**Operator limits.** Every analytics row of section 14 is in `OPERATOR_LIMITS`, with defaults
from `ANALYTICS_DEFAULTS` in the shared contract. The hard limits: databases 1 to 175 (above);
event names 10 to 5,000 (AN-021's own ceiling); param keys to 1,000 and categories to 100 per
name; maximum age 7 to 3,650 days, event cap 10,000 to 10^12, lateness 1 to 365 days, each
triple checked MIN ≤ DEFAULT ≤ MAX and the default lateness within the default maximum age;
ingest rate limits from 1,000 events per key and 10 per installation; query slots 2 to 64,
since one slot is always kept for signed-in users (AN-205); query time to 600 s and the
funnel trend to 3,600 s; query memory 64 MiB to 1 TiB, defaulting to 768 MiB, so that three
concurrent queries use 2.25 GiB of the Small host's 3 GB ClickHouse and leave the rest to
inserts and merges; the erasure bound 1 to 30 days, since the operator may only shorten it.
Query threads default to `0`, meaning half of the event store's own `max_threads` (its cores
by default), which the query layer of piece 4 reads from ClickHouse: the API cannot know the
cores of a ClickHouse on another host, and a fixed number would be wrong on every host but
one. The existing parser already handles values beyond 32 bits, as JavaScript integers up to
2^53; the cap column is a PostgreSQL `bigint`.

**The shared MCP tools route by prefix for every type.** `databasePath` sends `adb_` to
`/analytics-databases`. `set_member_role` with a `databaseId` had always addressed
`/feedback-databases`, so it failed for a crash database; it now uses `databasePath` too.

### 33.11a The analytics SDK core, browser and Node (piece 11a, September 27, 2026)

Numbered after its piece rather than in sequence, because piece 3 is being written at the same
time; renumber when both are committed. The seams are in `docs/plans/ux-analytics-release-8.md`
under "From piece 11a".

**Two installation IDs, on purpose.** The persisted ID lives only in storage, under
`installation-id`, the one key a config module reads and writes too. `Identity.installationId`,
the field the crash and feedback modules attach, is filled by an enabled analytics client and
nothing else, and the modules of this version decide by `Identity.analyticsEnabled` rather than
by that field being set (RC-119). A published 0.2.x crash module, which attaches the field
whenever it is set, therefore never sees a config-created ID. Rejected: one slot with a flag
beside it, which is exactly what 0.2.x would misread.

**Storage keys rather than one identity record.** Separate keys — installation, opt-out,
state, session, crash flags — so that the browser's session, rewritten at most every 30
seconds by every tab, never races a write of the installation or a crash flag, and so that a
config module touches one key and nothing else. Identity storage is synchronous
(`localStorage`, a `FileStore`'s `getSync`/`setSync`), because the crash module writes its flag
from the fatal path; an asynchronous store (React Native) is read into memory before `init`
finishes and written through.

**The cross-tab session is decided synchronously and confirmed under the lock.** The crash
module needs a session ID now, on a fatal path that cannot await a Web Lock. So a tab that
finds the stored session expired writes a new one at once and returns it; its `app_started`
is built then — keeping its place ahead of the event that caused the rotation — and committed
only inside `navigator.locks.request('inlet-sdk.analytics.session')` if the stored session is
still that one and not yet announced. A tab that lost the race adopts the winner's session and
sends nothing. The residual window (two tabs reading the same expired record within the same
microseconds) can orphan a handful of events on a session no `app_started` names, which
AN-043 counts nowhere. Without Web Locks the derived ID converges instead, and a duplicate
`app_started` for one session ID counts once. Rejected: rotating inside the lock, which makes
the session ID asynchronous for every module.

**Sampling moves after `beforeSendSync` only while analytics is enabled.** AN-150 raises the
flag after the synchronous hook and before sampling; for an application without analytics the
crash module keeps its order exactly, so its hooks see what they saw in 0.2.0.

**A flag is removed once its `session_crashed` is written to the queue**, not when it is sent,
so a process that dies in between finds it again; a flag and its already-queued event can then
both be sent, which AN-044 counts once per session.

**The keepalive send does not wait for the flush lock**, since a page being hidden cannot await
one; nothing is removed until the server answers, so a page that dies first leaves its events
for the next page and the server's idempotency absorbs the second send. What does not fit in
60 KiB stays queued.

**The health probe gained `refresh`.** An answer is cached per origin for the page (FD-016), so
the ten-minute re-read while `analytics` is not listed (AN-241) has to bypass the cache; the new
answer replaces it for every module.

**Size: 15.1 KB minified and gzipped** for `inlet-sdk/analytics/browser`, the shared envelope
validator included. The build measures a minified bundle with gzip, as CDNs and bundle
analysers report; brotli would be smaller and so a laxer limit.

**Server mode keeps no identity at all**, not even in memory beyond the call: the shared user ID
is still attached if the application set one, and every event must name an installation or a
user ID. Its events carry `platform: 'server'`, which the server treats as background events.

**From the verification of piece 11a.** Six changes, each with a test in
`packages/sdk/test/analytics-verify.test.ts` that fails without it:

- *Keepalive sends only after a health answer listed `analytics`*, and an event is in at most
  one keepalive request at a time. A page closed before the first probe answered would
  otherwise post to a deployment without the batch route, whose `404` drops every event as
  refused; and a close fires both `visibilitychange` and `pagehide`, whose second call resent
  the first one's events and spent the 60 KiB on duplicates. The queue is written first on
  every hide, sent or not, because no debounce timer runs after an unload.
- *An identity an older version left on `globalThis` is upgraded in place.* An application can
  bundle two versions of the package; a 0.2.x crash module initialised first left an
  `Identity` without this version's methods, and `init` of the analytics module threw a
  `TypeError` into the application. Upgraded rather than replaced, so the older module keeps
  sharing the session, the user ID and the attached installation ID.
- *A previous-run flag's `crashedAt` is when the run was last seen*: the sentinel's last touch
  (its mtime, within a minute of the death), no longer the next launch's time, which could be
  weeks later (AN-230). Without a sentinel time, the report's time as before.
- *Deleting a key that holds nothing writes nothing.* `FileStore` has no delete, so `forget`
  wrote an empty file for each of the installation, state, session and flags keys, and the
  first enable an empty opt-out file, even on a device where analytics was never enabled.
- *An inline script counts toward `crashReporting` only when it runs.* A CDN-served page with
  an inline JSON-LD block or an import map reported `crashReporting: true` although no frame
  of it can ever be in-app (AN-150).
- *A tab being hidden never overwrites the shared session with a stale record.* A background
  tab closed after another tab rotated wrote its own, expired session back, and the active
  tab's next event started a third session (AN-229). It now writes only later activity of the
  session that is stored.

### 33.11b The analytics SDK for Electron and React Native (piece 11b, September 27, 2026)

The seams are in `docs/plans/ux-analytics-release-8.md` under "From piece 11b".

**Electron: one client in main, windows send messages.** `installElectronMain`
(`inlet-sdk/analytics/electron`) initialises the one analytics client with a `FileStore` under
`<userData>/inlet`, the app version and ID from `app.getVersion()` and `app.getName()`, and the
operating system version from `process.getSystemVersion()` passed to `nodeContext` as the
release, so macOS reports 15.1 rather than the kernel's 24.1.0. It returns that client with an
`uninstall()` added, because the Collect snippet writes `const analytics = await
installElectronMain(…)` and calls `setEnabled` on the result; the crash and feedback
installers return `{ client, uninstall }`, and that shape was rejected here to keep the
snippet true. `createElectronRenderer` (`/electron-renderer`, browser-safe) sends one-way
messages over `ipcRenderer.send('inlet:analytics')` through a preload bridge
`window.inletAnalytics`, as the crash renderer does, rather than `ipcMain.handle`: nothing a
window calls needs an answer, and `track` must not be asynchronous. Main pushes
`{ installationId, sessionId }` on `inlet:analytics:ids` to every `webContents` whenever the
identity's `watch` fires and the pair changed, and answers a window's `hello` at creation, so
a window opened later has the IDs at once.

**The IPC channel is a trust boundary (CR-111).** Main reads a window's event name, category,
params (primitives only, at most 25, keys and values truncated) and timestamp, and nothing
else; the installation and session IDs, user ID, context and app version are main's. A
window's `track` of a standard event name is ignored — `app_started` or `session_crashed`
from a window would forge sessions and crash-free rates — and `screen` has its own message.
Identity and consent calls are applied unless `acceptRendererIdentity: false`; they are one
switch because the PRD names them together.

**React Native: the identity under `inlet-sdk:` keys, the queue under `inlet-analytics:`.**
Two `ReactNativeStore`s over the injected store: the identity keys match the browser's
`localStorage` names, so a config module finds the installation ID under the same key on
every platform (FD-016), and the queue is one event per key. The budget (`maxStoreBytes`,
1 MB) is the queue's ceiling plus a fixed 8 KiB reserve for the identity keys, and the store's
ceiling now counts each item's entry in the index, which the crash and feedback queues
inherit (a queue keeps a little under its ceiling rather than a little over). Standard events
are dropped from the store last, as AN-231 drops them from the queue. The `AppState` listener
calls `flush` on `background` and `foreground` on `active`, on whichever client is current.

**Crash flags on React Native live in the crash module's store (AN-151).** The crash adapter
hands the identity a flag storage over its own store (`useFlagStorage`), synchronous when the
store is, so the flag raised on the fatal path is on the device before the previous handler
runs. The analytics module reads flags from there at its next start, whichever module
initialises first: if analytics attached first, `useFlagStorage` sends them. Elsewhere flags
stay in the identity storage. Rejected: writing the flag through the analytics identity
storage, which is an asynchronous write-through whenever the analytics store is AsyncStorage,
even with an MMKV crash store.

**From piece 11a's review, as decided.**

- *`ephemeral` means the identity could not persist.* A browser without IndexedDB keeps the
  queue in memory and says so, without marking events.
- *A refused installation-ID write marks events `ephemeral`* on Node device mode and in the
  Electron main process: the ID is read back after it is written at the first enable, so no
  write happens while disabled.
- *A crashing report dropped by the bounds check still flags its session*, after
  `beforeSendSync` runs on it for that decision alone; `onDrop` still says `bounds` and the
  report is not sent.
- *`close` marks the client closed before awaiting its store* and `detach` takes off only the
  hooks this client installed, so two quick `init` calls leave the second client owning the
  identity. Reproduced with a first store slower than the second.
- *`forget` where analytics never ran* checks `indexedDB.databases()` first and creates no
  `inlet-analytics` database.
- *`setAttribution` and `setExperiment` before an asynchronous store loads* wait with `track`
  and apply after the stored values.

**A defect of piece 11a found on the way.** With an asynchronous store, any call made before
it loaded (`track` included) queued itself again while the queue was being drained, because
`ready` was cleared after the drain: an infinite loop that exhausted the heap. `ready` is now
cleared first. It never showed in 11a's suite, which used synchronous stores only.

**The build checks moved to `build-checks.mjs`** so `test/build-checks.test.ts` proves each
fires on an entry that breaks it; the React Native load check's message now quotes the error
rather than the trap's own source line.

**Size: 15.4 KB minified and gzipped** for `inlet-sdk/analytics/browser` (15.1 KB in 11a; this
piece's changes to the client, the identity and the IndexedDB queue).

**From the verification (September 27, 2026).** Four defects, fixed where every caller goes
through, each with a test in `packages/sdk/test/analytics-native-verify.test.ts` that failed
first:

- *Main checks a window's event name as it will be queued.* The event rules strip U+0000
  before they read a name, so `session_crashed\u0000` passed the standard-name check and was
  queued as `session_crashed`, letting a window mark the live session crashed. The name is
  sanitised before the check. A denylist has to see what the allowlist downstream sees.
- *`setEnabled` waits in its place.* Before an asynchronous store loads it now joins the calls
  that wait, instead of awaiting the load beside them, so `setEnabled(true); track(…)` in a
  consent callback at startup keeps the event and `setEnabled(false); track(…)` drops it.
- *A closed client writes nothing.* Its `track` drops as `disabled` and its sticky setters no
  longer write the state: its queue and state are whole documents in the store the next client
  uses, and its write dropped what that client had stored.
- *The five-experiment cap counts own keys only.* `key in experiments` read `constructor` and
  `toString` as already set, so a sixth passed and every later event failed the rules.

Proven besides: the build fails on a Node import in the renderer entry or in a module the
browser-safe entries share, and on a React Native entry reading `window` or `localStorage` at
load (a copy of the package with the fault injected); Metro 0.80.12 on React Native 0.74.7,
with package `exports` off, bundles every React Native-facing entry from the packed tarball
for iOS and Android; the declarations of the three new entries compile in a consumer with
`skipLibCheck` false, under NodeNext with Node's types and under bundler resolution without
them, and through the Metro directory shim's `types`.

### 33.3 Ingest and Collect (piece 3, September 27, 2026)

**One pass per batch, in this order**, in `apps/api/src/services/analytics-ingest.ts`: the
event store's readiness and the two-second warm-up; the credential's limits on the whole
batch; per event the envelope (`validateEvent`), the effective time, the acceptance floor, the
installation (a server installation for a user ID alone) and the installation's limit; the
catalog in PostgreSQL; local days and each event's key; install records; duplicates; install
ages; one insert. The pure arithmetic is `analytics-derive.ts`, the timers `analytics-worker.ts`.
Section 31.3's order, with the rate limits split around validation: the per-credential limit
needs only the batch's length, the per-installation one needs the installation, which only a
valid event names.

**Duplicates: a map of keys in flight, then one read.** An event's key is its whole sort key
(database, name ID, local day, installation, effective time, event ID). A batch waits for any
key another batch holds, then registers its own with no `await` between the last check and
the registration, so two batches never both hold one key. Then one query reads the batch's
keys from `events` with `(…) IN {keys:Array(Tuple(UInt32, Date, UUID, DateTime64(3, 'UTC'),
UUID))}` beside `event_name_id IN` and `local_day IN`, which is what lets the primary key prune;
`TupleParam` of `@clickhouse/client` binds the tuples, so nothing is interpolated. A key whose
insert failed is blocked for ten seconds, and a batch holding one answers
`503 analytics_unavailable` with the seconds left as `Retry-After`: the only answer that cannot
store an event twice while its buffered row may still land. The check runs again after every
wait, since another batch's insert may fail while this one waits on a third (verification). A batch that failed before its
insert was sent blocks nothing; its waiters answer 503 and retry. Two copies within one batch
count as one event and one duplicate. Rejected: a unique table in PostgreSQL per event (a
write per event at 2,000 a second, and a second store to keep in step); ClickHouse's
`insert_deduplication_token` (per block, not per event, and forgotten after a window).

**A replay carries what was stored.** The lookup returns each stored copy's received time, and
the replay row uses it (piece 1's contract), as does a copy that waited on another batch in
flight: it takes the received time that batch stored, or found stored when it was itself a
replay (verification found waiters taking the replaying batch's own time, which moved
`latest` on a tie).

**The received time a row carries is taken once the batch's installation locks are held, and
never goes backwards.** The installation views call "first" the event received first; the
install ages a batch stamps come from the install time it saw. A batch that arrived earlier
than the one creating an installation, but looked it up after, would otherwise carry an
earlier received time and become the installation's first event after the fact, moving the
install time other rows were stamped with. `rowsReceivedTime` gives each batch a time later
than every earlier batch's, at least a millisecond apart; it runs ahead of the wall clock only
above a thousand batches a second. The clock correction and the future clamp still use the
time the batch arrived, which may be a few milliseconds earlier. Departure from 31.3, which
did not name when the received time is taken.

**Install times.** An LRU of 100,000 (database key, installation) → install time or "no record"
answers most batches with no read; a miss reads `installations` with piece 1's expression for
the batch's missing IDs at once. Installations the batch may create are locked in process, in
sorted order (no deadlock: a batch waits for keys in flight only after taking all its locks),
evicted from the cache and read again under the lock, so the second of two batches creating
one installation finds the first's record and stamps the same ages. A new installation's
install time is its first qualifying event in the batch by (received time, effective time),
the view's order, replays included.

**Catalog: read the cache, write under a lock, look a name up before inserting it.** A batch
that brings nothing new decides everything from an LRU of 5,000 (database, name) entries —
ID, blocked, param keys with their observed types, categories — and touches no table. One that
brings a name, key, type or category takes `pg_advisory_xact_lock(hashtext('inlet.analytics_catalog'),
key)`, reads the batch's entries and the database's name counts again, decides again, and
inserts; so two batches cannot both take the last slot, and a name is inserted only after the
locked read did not find it, which spends no identity value on a name that exists (the one
sequence is capped at 2^32 − 1, DECISIONS 33.2). Rejected: `INSERT … ON CONFLICT DO NOTHING
RETURNING` on every new-looking name, which spends a value per attempt. `test_event` is exempt
from the limit and from the hourly allowance, and is left out of both counts, so it never
takes a slot (AN-025). Standard names are inserted `standard`. **AN-034 says ingest never
updates an entry**; the exception is a param key seen with a new value type, whose
`observed_types` are rewritten to the union read under the lock: at most twice per key ever,
since there are three types. The catalog ID is guarded on the way to the event store's
`UInt32` (`eventNameIdFor`): an ID it cannot hold refuses the batch with a logged 500.

**The acceptance floor is read from the database row every batch already loads**, plus the
floors retention raised in memory (`raiseAcceptanceFloor`). The brief proposed floors loaded
from PostgreSQL and refreshed on an interval or a signal; ingest already reads the row to
authenticate the key, so the stored `kept_from` is never staler than the request, and the
in-memory raise is what makes a floor take effect before the retention pass writes it
(AN-163). The lateness window is `effectiveStorage`'s; `kept_from` is compared with the local
day, since weeks are partitioned by local day.

**Rate limits in bucketed counters** (`lib/buckets.ts`): per key and bucket of one minute, a
slot per bucket, so a read or an add costs a pass over the buckets whatever was counted. Per
credential: sixty one-minute buckets, read as five for the five-minute window and all sixty
for the hour; a batch that would pass either is refused whole, and a refused batch is not
counted, so a client in a 429 loop does not extend its own penalty (as crash ingest, 24.3).
Per installation: five buckets, counted one event at a time, only the excess rejected. Each
structure holds at most 100,000 keys: past that, keys idle for the whole window go first, then
the least recently counted, which can make one installation's limit forget part of its count
but never grows the process (about 60 MB and 20 MB at worst). The per-installation limit is a
noise control, not a security control (AN-020). The route sets `config: { rateLimit: false }`,
so the platform's per-key ceiling of 1,000 requests a minute does not apply to it.

**The per-address ceiling** (`lib/address-ceiling.ts`, neutral, for Remote Config's fetch too)
counts requests in six ten-second buckets for at most 100,000 addresses, only when
`INLET_TRUSTED_PROXIES` is set; without it, startup logs once that it is off. It runs after the
key and the database are known, so its refusals are counted as `rate_limit_exceeded` on that
database; the address is a key in memory for a minute and nothing else.

**Country** (`lib/country.ts`, neutral). The header named by `INLET_COUNTRY_HEADER` is believed
only when the request's address was resolved through a trusted proxy, which is when Fastify's
`request.ip` differs from the socket's peer: it resolves `X-Forwarded-For` only from a peer
`INLET_TRUSTED_PROXIES` trusts. `XX` and `T1` record no country without asking the database,
since the proxy has said it does not know (or that the client is a Tor exit, which a database
would place in the exit's country). Otherwise the bundled **DB-IP Lite country database**
(CC BY 4.0, which allows bundling with attribution; MaxMind's GeoLite licence does not), read
with **`mmdb-lib` 3.0.3** (MIT, no dependencies, the reader under `node-maxmind`): one `Reader`
per file per process, loaded at startup from a buffer (8 MB). Rejected: `maxmind` (the same
reader plus file watching and an LRU we do not need) and `@maxmind/geoip2-node` (MaxMind's own
models, heavier). The file is pinned to one dated month and the SHA-256 of its download in
`scripts/ip-country-db.mjs`, which the Dockerfile runs at build and `startLocalServices` runs for
development and tests, into `apps/api/ip-country/` (git-ignored); the script says how to move
the pin. The tests look up 193.51.24.1, in RENATER's 193.48.0.0/14, which the pinned file maps
to France, rather than a committed fixture: a fixture would need a MaxMind DB writer this
repository does not carry, and the real file is what production reads. A missing file logs
once and derives nothing.

**The body limit.** `AN-010`'s 256 KiB is the route's: a declared `content-length` above it is
refused in `preParsing` before the body is read, and a body without one (chunked) is counted in
`preParsing` as it arrives and refused once read, rather than mid-stream, which a client can see
as a reset instead of the `413`. The route's Fastify `bodyLimit` is 1 MiB, so only a chunked body
past that gets Fastify's generic `payload_too_large`. Verification replaced measuring the parsed
body re-serialized, as crash ingest measures an envelope (24.3): `JSON.stringify` overflows the
stack on a value some thousands of arrays deep, which a 256 KiB body holds, and answered `500`.

**Clock correction rounds half a minute away from zero**, so clocks 90 s ahead and 90 s behind
move by the same two minutes; `Math.round` alone rounds −1.5 to −1.

**Counters** (AN-006) accumulate per database, hour and reason in memory and are written by
the analytics worker every ten seconds with one additive upsert; a failed write puts them back
for the next pass, and stopping the worker writes them one last time, so only a crash loses
the last interval. `analytics_dropped_counts` gained `clock_corrected` (migration `0002`), the
one warning without a column: warnings count per value (two truncated params are two), a
refused batch counts each of its events. The worker is a list of passes, each with its own
interval and a running guard, so pieces 4, 9 and 10 add theirs without a second timer loop.

**The live feed** keeps the last 500 accepted events per database, oldest first, each with a
sequence number; its cursor is the process's random epoch and the last sequence read, so a
cursor from before a restart starts again from the new (empty) feed instead of skipping events
whose sequence numbers restarted. A read with a cursor takes at most `limit` new events, the
oldest first, and shows them newest first, so a client paging with the cursor sees each once;
a read without one takes the `limit` most recent (AN-058).

**The test event** is `test_event`, category `test`, environment `development`, platform
`other`, app version `test`, SDK `inlet`/`test-event`, installation ID
`HMAC-SHA256(installation_secret, "test-installation")` as a version-8 UUID, kind `test`, sent
through `ingestAnalyticsBatch` with the caller's credential or `user:<id>` as its rate key.
A server installation is the same HMAC over `user:<userId>`, so no user ID can collide with the
test installation. **Later queries exclude the test installation** from every unique, active,
new-installation, session and cohort figure by `installation_kind = 'device'` (and sessions by
counting `app_started` of device installations only).

**Warm-up.** `EventStore.readyAt` records when the store became ready in this process; ingest
answers 503 until two seconds after it. The harness sets `analyticsIngestTimings.warmupMs` to 0,
because its store is ready the moment it connects; one test sets it back.

**Measured.** A 50-event batch through the route on this laptop (Apple Silicon, local
PostgreSQL 18 and ClickHouse 26.8, 60 batches, the first ten ignored): median 80 ms, 95th
percentile 92 ms, against the 300 ms budget of 9.5; most of it is the asynchronous insert's
adaptive flush timeout. A batch of 50 duplicates answers in about the same time.

### 33.4 Catalog, Lexicon and trends (piece 4, September 27, 2026)

**The query layer is one module every later read goes through**,
`apps/api/src/services/analytics-query.ts`: the slots and per-query limits
(`runAnalyticsQuery`), the filter compiler, ranges, periods and coverage, the erasure and
deletion skip (`readSkip`), the name resolver and the counting conditions. Trends
(`analytics-trends.ts`) and the catalog (`analytics-catalog.ts`) are its first users; pieces 5
to 10 build on it rather than beside it.

**Query slots: an in-process scheduler with lanes** (`analytics-slots.ts`, AN-205). One API
instance (Foundations §4) makes a process-local scheduler exact; nothing needs a lock table.
Capacity is the operator's `INLET_ANALYTICS_QUERY_SLOTS`, read at every query, so a test or a
restart with a new value takes effect at once. Credentials together hold at most capacity − 1,
which is what "one slot kept for signed-in users" means when the others are free: a user can
also use every slot when no key is querying. Each caller (a credential by its ID, a signed-in
user by theirs, whatever the transport: MCP comes back through `app.inject` as the same key)
holds at most one slot per lane, `query` and `funnelTrend`, so piece 7's two-minute funnel
trend does not lock its caller out of every other screen. A caller's further queries in a lane
wait behind its first, in order; the queue is served first come first served, skipping any
waiter that cannot run yet, so one busy caller never holds up another. Ten seconds without a
slot answers `503 analytics_busy` with `Retry-After: 5`. The event store's readiness is checked
before the wait, so an outage answers `analytics_unavailable` at once. Rejected: a counting
semaphore per caller type (it cannot express "one per caller" and "a caller's queries in
order" together), and ClickHouse's own `max_concurrent_queries_for_user` (every API query
arrives as the same reader, so it cannot tell a key from a person, and it refuses rather than
queues).

**Per-query limits.** Every slot query runs with `max_execution_time` (the operator's 30 s, or
the funnel trend's limit for that lane), `max_memory_usage` and `max_threads`.
`INLET_ANALYTICS_QUERY_THREADS = 0` resolves once per event store as half of
`getSetting('max_threads')` read through the reader (so the reader's profile, 4 locally,
gives 2), then a concrete number is sent with every query. A breach answers
`query_limit_exceeded` through piece 1's mapping; the test sets the memory limit to 1,000 bytes.
The catalog refresh and the deletion job run under the time and memory limits but hold no slot
(workers never wait on one, 9.5).

**The filter compiler** turns the 9.2 filters into one condition with every value bound
(`SqlParams` numbers them `{p0:Type}`) and every column from an allowlist in the module; a
test puts SQL-shaped values in every field and asserts none reaches the text. Same field and
key → OR, different → AND. Choices the PRD leaves open: `isNot` on a dimension keeps the events
without a value (`country NOT IN ['FR']` keeps `''`); a param's `is` compares the text ingest
stored (`String(value)`), so `3` matches `3` whichever type it was sent as; `gt` and `lt`
compare `toFloat64OrNull`, so a non-numeric value matches neither; `contains` is case-sensitive,
as the stored value is; an experiment's `is` requires the key to be present, so an empty variant
never matches events without the experiment. Install attribution reads the installation records
once, as a set of installation IDs (`installation_id IN (SELECT … FROM installations … HAVING
…)`), and a split by it joins the attribution onto the inner rows: either way the inner level of
the query stays on the projection, since `installation_id` is one of its keys. An installation
ID that is not a UUID is the one value the schema cannot check; the compiler refuses it with
`invalid_query` at its path, before a slot is taken, even for a series whose event is unknown.

**Two levels, and what `EXPLAIN` showed.** Every series is `SELECT bucket, installation_id,
installation_kind, user_id, count() … GROUP BY` those (plus the split value) inside, and
`sum(c)`, `uniqExactIf(installation_id, kind = 'device')` and `uniqExactIf(user_id, user_id !=
'' AND kind != 'test')` outside, so one statement yields every metric and a unit active on
several days of a period counts once. The integration test runs the generated SQL of a named
event by day (a dimension filter), by week (an experiment split), by month (an install-age
filter and a version split) and of any event (a `country` filter) under
`force_optimize_projection = 1`, which fails with PROJECTION_NOT_USED if the optimizer would read
the events, and reads `EXPLAIN`: `ReadFromMergeTree (by_event_day)` for a named event; for any
event the optimizer picked `by_event_day` on one small part and may pick `by_day` on large ones,
both being rollups. The same check on a param filter fails, as it must (params are not a
projection key). Hour buckets read `effective_time`, which is not a projection key: an hourly
chart reads the events, over seven days at most.

**Splits** rank values by the series metric over the whole range (a second outer grouping of
the same inner rows, `GROUP BY v`), then group each period's rows into the ten values, `other`
and `none` with `multiIf(v = '', 'none', has(top, v), 'value', 'other')`, so Other is one set of
units (`uniqExactIf` over its rows) and never a sum of lines. An empty value is None, a param
included (an empty string param reads as none). Other is drawn when more than ten values exist,
None when its metric over the range is not zero.

**Ranges, periods and coverage.** Periods are generated by the API, zeros included. Day, week,
month and year buckets come from the stored `local_day`; hours are
`toStartOfHour(effective_time, {tz})`, the zone a bound parameter (verified: 26.8 accepts a
parameter there), and the API steps absolute hours from the zone's local midnight, which
gives 25 hours on the day DST ends, 23 on the day it starts, and hours on the half hour in
Asia/Kolkata, matching what ClickHouse answers (both checked in tests; zones whose DST shift is
not a whole hour, such as Lord Howe's, would misalign and are not handled). `last12Months` is
the current calendar month and the eleven before it, so a monthly chart has twelve points; the
PRD says only "the last 12 months". Coverage is from the oldest day kept — the later of
`min(local_day)` over the database's events, answered by the parts' own min/max index
(`_minmax_count_projection` in `EXPLAIN`, no event read), and `kept_from` — to today. A range
wholly before it is `range_outside_retention` with `covered: null`; one wholly in the future
covers nothing and has no notice. `incomplete` marks the period containing now (and hours not
begun), and any period the covered range does not hold whole, which includes the days before
the oldest one kept: AN-066's "a period the covered range cuts", read so that a chart never
draws as complete a period it has no data for.

**The erasure and deletion skip.** `readSkip(ctx, key)` loads, once per database until
`invalidateReadSkip(key)`, the pending erasures and the IDs of deleted names whose rows remain,
and gives each read its conditions: on `events`, `NOT ((installation_id IN … OR user_id = …) AND
received_time < …)` per erasure and `event_name_id NOT IN …`; on the installation-scoped tables,
whose aggregated states carry no received time, the erased installations are left out whole
until the pending erasure is gone (more hidden, never less). With nothing pending each is `1`
and the projections answer; while something is pending, `received_time` and the deleted IDs
are not projection keys, so that database's reads scan events until the worker finishes
(correct, slower). Rejected: filtering in the API after the query, which cannot correct a
unique count.

**Names by ID.** A name resolves to its ID from PostgreSQL at each query (one indexed read of
the few names a definition holds), so deleting the row retires the ID for every read at once
with no cache to invalidate; ingest keeps its own bounded cache, which deletion and blocking
invalidate (`invalidateAnalyticsCatalog`). `resolveEventNames` answers `current`, `deleted` (the
name is in `analytics_event_name_deletions`) or `unknown`, which is how pieces 7 and 8 answer a
saved step with `event_deleted` rather than "never seen". "Any event" does not resolve names, so
the skip's `event_name_id NOT IN` is what keeps a deleted name's rows out of it.

**The catalog** is answered from PostgreSQL and filtered, searched (name and description, the
platform's description for a standard event without one, case-insensitively) and sorted in
memory: a database holds at most a few thousand names. The category filter keeps names that
ever used the category (`analytics_event_categories`) or whose latest is it. The refresh pass
(every five minutes, `catalogIntervalMs`) claims each database with a transaction-scoped
advisory lock (not a row lock on the database, which would make a rename wait) and writes only
its own columns: the 24-hour figures from one query over the last 24 hours of effective time
(`countIf(kind != 'test' OR name = test_event)`, so the test installation counts only in
`test_event`); last seen and the latest category from the newest local day of each name among
the days an event could have arrived for since (the lateness window plus two days, and all days
for a name never refreshed), read two-level from the projection, then the newest effective time
within that one day, which the sort key prunes to. Last seen only moves forward.

**Event detail and filter values.** The top values are one `ARRAY JOIN mapKeys(params),
mapValues(params)` over the name's last seven local days, `LIMIT 10 BY key`, in every
environment (a value seen only in development is still a value the team wants to name); filter
values cover every environment too, since they fill the environment filter itself. Both hold a
slot. Experiment filter values: without a key, the keys; with one, its variants.

**Event-name deletion** (AN-056). The request deletes the name's row, its params and categories
under ingest's catalog lock and records `analytics_event_name_deletions (event_name_id,
database_key, name, requested_at, submitted_at, attempts, completed_at)` in the same
transaction (migration `0003`). The worker's pass (every 30 s, `deletionsIntervalMs`) counts the
name's rows left in `events`, `installation_first` and `user_first` (a primary-key read, and a
lightweight delete already applied hides its rows); none left, and it stamps `completed_at`.
Otherwise, unless `system.mutations` shows an unfinished mutation for that ID (the stored command
is the statement with its parameters substituted, `event_name_id = _CAST(77, 'UInt32')`), it
submits a lightweight `DELETE` per table with `lightweight_deletes_sync = 0`, so neither the
request nor the worker waits the minutes such a delete takes at scale. Counting rows is the
source of truth, so a restart before or after the submission, an outage, or a batch that raced
the deletion and stored rows under the retired ID are all finished by a later pass (each case is
a test). The record is kept once complete, which is how the resolver says `deleted`. Rejected:
a synchronous `DELETE` in the request (it would answer after minutes, or time out at the
writer's 30 s and be reported as an outage), and tracking by mutation ID alone (lost with the
process if the submission's answer never arrives).

**Exports.** `?format=csv|json` on the trend route downloads one row per period and series
(`series, event, metric, splitValue, periodStart, periodLabel, value, incomplete, coveredFrom,
coveredTo`); JSON carries the same rows with the definition. The catalog export has one CSV row
per name with its params in one column. `query_analytics_trends` returns a whole answer, which
at five series of a daily year can exceed 1,000 points: AN-204's cap is read as applying to
lists of events and rows with a cursor, and a trend is one answer; a question for the owner.

**Measured, as an indication only.** On a seed of 22.5 million events over 90 days
(`SEED_DAYS=90 SEED_ACTIVE=5000 SEED_EVENTS=50`, merged), this laptop, the local ClickHouse at
its 4 GB ceiling, `max_threads = 2`, median of five runs of the SQL `runTrend` sends, for a
charted event of 790,000 events: one series by day over 90 days, unique installations, 30 ms
(`by_event_day`; budget 500 ms at the reference workload); by week 23 ms; split by app version,
both statements, 68 ms (budget 1.5 s); a param filter over the 90 days 49 ms (reads the events;
budget 20 s over 13 months); any event by day 62 ms, which on these parts the optimizer answers
from `by_day`. The reference workload holds about 180 times as many events; section 33.1's
scaling applies. The seed script's own erasure measurement ran out of memory at the 4 GB ceiling
here, as 33.1 found for the `rebuild` mode.

**Two follow-ups from pieces 3 and 11b.** `@inlet/shared/analytics-core` refuses the param and
experiment keys `__proto__`, `constructor` and `prototype` with `invalid_event` at their path
(`RESERVED_OBJECT_KEYS`), and the batch route parses JSON in its own encapsulated context with
Fastify's prototype-poisoning actions set to `ignore`, so such a key costs its event, not its
batch; every other route keeps Fastify's refusal (tested). The SDK's `setExperiment`, and so
the Electron main path that applies a window's, refuses the same three keys through `debug`.
The Collect tab's Electron renderer snippet shows the preload bridge (`window.inletAnalytics`
through `contextBridge`) exactly as the SDK README documents it.

**From the verification (September 27, 2026).** Three defects, fixed where every caller goes
through, each with a test in `apps/api/test/integration/analytics-query-verify.test.ts` that
failed first:

- *A range's dates are bounded by the event store's `Date`, 1970-01-01 to 2149-06-06.* A range
  ending in 9999 by year never ended the period loop (the year after 9999 was read back as
  1001) and ran the API process out of memory, taking every capability down with one Viewer's
  request; by day it answered a 500 after building millions of periods; a year below 100 was
  read as 19xx by `Date.UTC`. `resolveRange` refuses such dates with `invalid_query` at
  `range.from` or `range.to`, so funnels and cohorts inherit the bound. Rejected: clamping
  silently (a chart would not cover what was asked, and say nothing), and a cap on the number
  of periods, which is a product rule the PRD does not state (the widest range, by day, is
  65,000 points a series, about 5 MB).
- *Install-age bounds are clamped to the column.* A `UInt16` query parameter wraps: 65,536
  read as 0 and 70,000 as 4,464, so `between [0, 65536]` counted day-0 events only. No stored
  age exceeds 65,535, so the upper bound is clamped and a lower bound above it matches nothing.
- *A split ranks its values in the event store.* Every distinct value came back to the API to
  be ranked, which for a param of a million values is a million rows parsed in the process; the
  ranking is now `ORDER BY` the series metric, rounded as the answer rounds it, `LIMIT 12`
  (None, the ten lines, and one more to know there is an Other).

Proven besides, against the real event store: every figure of a constructed week (device,
server and test installations, a background event naming a device installation, a second
environment, two installations of one user) by day, by week, per metric, for any event and
split by platform and version, equal to hand-computed values; the two-level queries equal to a
raw one-level `uniqExact` over the events with `optimize_use_projections` on and off; an
erasure pending hides exactly its rows received before it in events, splits and any event, and
the plan of a query then reads no projection; hourly periods equal to ClickHouse's own buckets
on DST days in Paris, Santiago (DST at midnight) and St John's (−03:30), and in Kolkata and
Kathmandu; ISO week 53 and years across 2020–2021; SQL-shaped keys, fields and operators
refused at the schema and values never in the text; `gt`/`lt` skip non-numeric stored values;
a name deletion unreadable at once in any event, finished by the worker after a failed
submission, the resolver telling `deleted` from `unknown`, and `test_event` deletable; the
catalog, live feed, Lexicon writes, block, delete and export answering while every slot is
held; three queries each from two keys and a user, sent together, all answering. In a
browser: a Viewer's drawer offers no action, a Creator's describe and hide only; the three
query states each show their sentence; the chart's drawing is hidden from assistive
technology and its table named.

Left open: a client that disconnects keeps its place in its lane, and a query already running
runs to its time limit, since neither the slots nor `store.query` take an abort signal; with
queries of several seconds a user who changes a chart three times quickly may see
`analytics_busy` on the last. The catalog's cursor is an offset, not Appendix E's position and
first-page time, so a name added or a refresh between two pages can move an entry across them.

### 33.5 Overview (piece 5, September 27, 2026)

**One answer, one slot.** `GET …/overview` (`routes/analytics-overview.ts`,
`services/analytics-overview.ts`) runs its eight event-store statements, and the oldest-day
read, one after the other inside a single `runAnalyticsQuery`, so the whole home screen holds
one slot (AN-205) and never three. The catalog (top events and the notices) and the event-name
IDs of `app_started` and `session_crashed` are read from PostgreSQL before the slot is taken.
Rejected: statements in parallel inside the slot (it would put several statements per caller
on the event store, which is what the slot is there to prevent), and one route per figure
(the interface would hold three slots for one screen, and the web's own concurrency would
decide the order).

**How each figure is computed.** Filters are 9.2 filters built from the query (`app`,
`platform` when named; `environment`, `production` by default) and compiled by piece 4's
`compileFilters`; the installation records and the sessions expose their install or session
dimensions under the same column names, so one compiler serves events, installations,
sessions and `version_first`.

- *Active figures, the chart, stickiness* — one set of inner rows over the rollup,
  `(local_day, installation_id, user_id, count())` for `ANY_EVENT_ROWS` (device installations,
  no background event) from 59 days before today (or the range's start, if earlier) to today;
  one statement gives WAU, MAU and their previous windows with `uniqExactIf`, a second the
  daily counts, from which the last complete day, today, the chart and stickiness come. The
  unit is `uniqExactIf(installation_id, …)` or `uniqExactIf(user_id, user_id != '' AND …)`.
  Stickiness divides the mean over the days the 30-day window covers (not always 30) by MAU,
  so a database younger than a month is not diluted by days it could not have had.
- *The last 60 minutes and "today so far" one day earlier* — effective time is not a rollup
  key, so these read the events of yesterday and today (`local_day` prunes the rest). "The
  same figure one day earlier" for today so far is read as yesterday up to the same time of
  day — as long past yesterday's midnight as now is past today's — not the whole of yesterday,
  which would always look larger (the PRD's words allow both; see the amendment below). Not
  "now minus 24 hours": the day after a daylight-saving change that starts an hour off, and
  just after midnight it falls before yesterday began and reads 0 (found in verification).
- *New installations* — the installation records, `minIfMerge(install)` for the install day and
  install dimensions, `kind = 'device' AND NOT ephemeral`, grouped by install day over the
  previous and the current range at once.
- *D1, D7, D30* — the same members joined to their `app_started` days
  (`groupArray(local_day)` per installation over the two-level rollup read), `countIf` per N of
  members whose `day + N < today` and of those with `has(days, day + N)`. Returns count on any
  platform and in any environment and include a background `app_started` of the installation
  (AN-103, AN-047); the value is null while no member's Nth day has ended.
- *Sessions and crash-free sessions* — `sessionsSource`: `argMin((local_day, app_id, platform,
  environment, app_version, params['crashReporting'] = 'true'), (received_time, effective_time,
  event_id))` per session ID over the `app_started` of device installations that are not
  background events, read from a day before the window to a day after it (a session lasts at
  most 24 hours; two `app_started` of one session further apart need a broken client clock),
  then filtered on the session's own day and dimensions. `crashedSessions` is the set of session
  IDs any `session_crashed` names from the day before the window on, however late it arrived.
  One statement returns sessions grouped by day, version, `crashReporting` and flagged; the
  totals, the per-day counts, the previous range, the overall rate and the five versions with
  the most sessions are sums in the API. A session without an app version counts in the overall
  figure and in no version row.
- *Shares* — the distinct installations active in the last 7 days (rollup) joined to
  `maxIfMerge(latest)`, grouped with `GROUPING SETS ((app_version), (platform), (country))` in
  one statement (`grouping(x) = 0` on the rows grouped by x, the SQL standard's reading, which
  26.8 follows); ten values and Other in the API, so each installation counts once per table.
- *Versions first seen* — a new table, below.
- *Top events and notices* — the catalog's 24-hour figures (AN-143 names the catalog):
  `no_events` when the database has no catalog entry at all, `no_app_started` once the catalog
  has been refreshed and shows events and no `app_started` in the last 24 hours.

**`version_first` (ClickHouse migration `0002_version_first.sql`).** The marker of AN-142 from
the events would read every rollup row of the storage window, since no sort key leads with the
app version: on the reference workload about 400 million rows for one marker line, several
seconds of a one-second budget. The new table keeps `min(local_day)` per database, app,
platform, environment and app version, fed by a materialized view from `events_ingest` with the
active figures' rule (device installations, no background event), a few hundred rows per
database; the Overview reads it whole and filters it like the events. It outlives the events of
its first day, as the first occurrences do. After retention has dropped weeks, a version whose
first day is the oldest day kept has no marker, since it may be older. Rejected: scanning the
rollup (the cost above), and markers from `app_installed`/`app_updated` (an integrator sending
its own events need not send them). The table is partitioned by database, so **piece 9's database
removal must drop its partition** with the others, and the seed script and the harness now know
it.

**What `EXPLAIN` showed** (the 22.5-million-event seed of 33.4, 90 days, `max_threads = 2`): the
two active statements `ReadFromMergeTree (by_day)`, 45 ms each; the last hour and today so far
the events, 24 ms; new installations the `installations` table, 22 ms; retention
`installations` and `by_event_day`, 36 ms; sessions the events of `app_started`, 318 ms; shares
`by_day` and `installations`, 33 ms; `version_first`, 5 ms. The whole Overview, the oldest-day
read included, took a median of 490 ms over five runs, for either unit. The sessions statement
dominates because the seed's event-name ID 1, which stands for `app_started`, is its most
frequent name (13% of all events, 3.7 rows per session); a real `app_started` is about one row
per session. An integration test runs the active rows under `force_optimize_projection = 1`.
Measured on a laptop, as an indication: the reference workload holds about 180 times as many
events, and the two statements that read the whole `installations` table (new installations,
retention) grow with the installations a database has ever had; piece 12's load test decides
whether they need a table keyed by install day.

**Previous periods (AN-141).** A range figure's previous period is the range of the same length
just before; it is `null` unless it begins on or after the oldest day kept, and an empty
database has none. The last hour's previous 60 minutes are available when they begin on or after
the first instant of the oldest day kept, in the reporting timezone. A figure whose own period the window holds none of has `value` null too.

**Piece 4's follow-ups.**

- *A client that goes away frees its slot and its statement.* `clientGoneSignal(reply)` fires
  when the response's connection closes before it was written in full; trends, event detail,
  filter values and the Overview pass it to `runAnalyticsQuery`, which gives it to
  `QuerySlots.acquire` (a waiter leaves the queue at once and the queue drains) and binds it to
  `store.query`. `@clickhouse/client` stops listening to its abort signal once the answer starts
  streaming, so `store.query` also closes the result by hand; and ClickHouse keeps running a
  read whose HTTP client went away unless told otherwise — measured: with
  `cancel_http_readonly_queries_on_client_close = 0` an aborted `sleepEachRow` statement stayed in
  `system.processes` to its end, with `1` it left within 300 ms — so the reader sends that setting
  with every read (the read-only users run with `readonly = 2`, which allows it). The error
  handler answers such a request 499 and logs it at info. `app.inject` (the remote MCP) ends
  its responses in full and never aborts. Rejected: `KILL QUERY` by query ID from the writer
  (it needs a privilege a deployment's writer may lack, and one more round trip), and leaving
  the statement to its time limit (a user who changes a chart three times would meet
  `analytics_busy`). The read timeout now closes a streaming result too, which it never did.
- *At most 1,000 periods per range* (AN-064, 9.2): `checkInterval(range, interval, path,
  rangePath)` counts the periods the range touches (`periodCount`) and refuses more than 1,000
  with `invalid_query` at `range`; the Overview checks by day. Funnels and cohorts call the same
  function with their interval or granularity.
- *The catalog cursor is a position.* It carries the sort, the last entry's sort value and
  name, and the time of the first page; a later page starts strictly after that position and
  leaves out names first seen after that time. The time is the newest first-seen time the first
  page could read (ingest's received time, which only moves forward), so a name stamped a
  millisecond ahead of the wall clock is not mistaken for a late one. Under `sort=name` a list
  read page by page shows each name once whatever arrives or refreshes; under `lastSeen` and
  `events24h`, an entry the refresh moves across the reader's position between two pages can
  still be skipped or shown twice — the refresh keeps no earlier values, so no cursor can say
  where the entry stood. Rejected: an in-memory snapshot of each first page's order (state per
  reader for a rare case), and the offset (every later entry moved when a name arrived). The web
  catalog now follows `nextCursor` until the last page, so a database allowed 5,000 names shows
  them all.

**PRD amendments for the orchestrator** (not applied here):

- AN-141, "daily … active units from the same figure one day … earlier": add "; for today so far,
  the same figure at the same time yesterday".
- AN-140, after "D1, D7 and D30 retention of the standard cohort, where DN is …": add "(null
  while no installation installed in the range has reached the end of its Nth day)".
- Appendix E "Overview": "each figure of AN-140 with its `value`, its `previous` … and the range
  it `covered` (null, with a null value, when the storage window holds none of its period)";
  and "`crashFree` overall and by version, each with `rate` (null when not measured), `sessions`
  (the sessions counted, those reporting a crash module), `measured` and `lowConfidence`".
- Appendix E "Cursors": after "so that a list read page by page while events arrive shows each
  item once", add "; for the catalog sorted by last seen or by 24-hour events, an entry whose
  figures a refresh changes between two pages may move across the cursor".

### 33.6 Profiles and links (piece 6, September 27, 2026)

**One cross-capability lookup** (`apps/api/src/services/identity-links.ts`). Profiles (AN-124),
the funnel drill-down's flags (AN-088, piece 7) and the erasure preview (piece 10) all ask the
same question — what do this project's crash and feedback databases hold that carries these
installation or user IDs — so one module answers it, and the three cannot disagree on what
"carries" or "can read" means. `findIdentityLinks(ctx, principal, projectId, { installationIds,
userIds })` answers the crash groups having retained reports carrying any of them (database,
group, title, the number of such reports, the last received time) and the submissions carrying
any of them (database, submission, received time, first free-text answer), newest first, 100 of
each with a `truncated` flag; `identityFlags(…)` is the cheap "has any" form, one indexed
`SELECT DISTINCT` per column and capability. Only databases of that project the principal can
read count, resolved with the existing `listAccessibleCrashDatabaseIds` and
`listAccessibleDatabaseIds` (FD-007's effective roles), so a database the reader cannot read
contributes nothing, not even a count. It reads PostgreSQL alone, through the identity indexes
already on `crash_reports` and `submissions` (CR-118, FR-062), so a profile's links work however
the event store is doing. The group title is the one the crash screens show (`exceptionType` or
the kind, then the top frame or module). The first free-text answer follows the pinned form
version's authored order (FR-065), cut at 500 characters for a card; the whole answer is one
click away. Rejected: a lookup per capability in each piece (three copies of the access rule),
and asking the event store for the IDs of crash reports (it holds none).

**Which IDs a profile's links match.** An installation's profile matches its installation ID
**and every user ID seen on it**; a user's profile matches the user ID **and the IDs of every
installation it was seen on**. AN-124 says "the profile's installation or user ID", and a
crash report sent before sign-in carries only the installation ID while a feedback submission
sent from a backend carries only the user ID: matching one ID alone would leave out exactly the
records support opens a profile to find. The cost is that a shared device's profile also lists
the crashes of its other users' other installations, which the identity history on the same
page explains. Rejected: matching the installation ID alone for an installation (misses the
backend's submissions) and following links transitively (user → installations → their other
users), which would pull in strangers on a shared tablet.

**Profile reads.** A profile by its exact ID holds no slot (AN-205) but runs under the per-query
limits: the installation record (`installations` with the existence rule of AN-031), its
identity links (`installation_users`, the current user ID being the last seen with ties to the
larger ID, as `argMax(user_id, (last_seen, user_id))` derives it), and its counts and calendar
from its events (`installation_id =` or `user_id =`, served by the bloom filters of DECISIONS
31.4). Sessions are the distinct session IDs of its `app_started` events (AN-043; since piece 7, of
the sessions holding one of its events, 33.7), active days
the local days holding an event that is not a background event (AN-047), events every event
including background ones. A user profile exists while one of its installations' records does
(AN-126) and its totals are over the events carrying the user ID, on whichever installation.
The test installation is never listed (AN-025); read by its exact ID it has a profile like any
other. A server installation has no `lastSeen` (its events are background events), so lists
order it by its last event. Column aliases never repeat a column's name (`max(last_seen) AS
last_seen_at`): ClickHouse resolves an alias before a column, and `ifNull(max(last_seen), …)`
beside `max(last_seen) AS last_seen` would read as an aggregate inside an aggregate.

**Search, the recent list and the feed take a slot** (AN-205). A prefix needs six characters
(AN-120); shorter text still matches exact IDs, because a user ID such as `u1` is legitimate,
and the answer carries `notice: prefix_too_short` rather than an error, so the interface can say
why a five-character prefix of an installation ID found nothing. An installation ID prefix is
`startsWith(toString(installation_id), prefix)`, the prefix rebuilt from `q`'s hex digits in the
stored lowercase dashed form, so it matches in any letter case, with or without dashes (9.1), and
needs six hex digits (found by the verification: a dashless prefix longer than eight characters
matched nothing); both prefixes scan the database's installation tables, which is why they hold a
slot.

**Cursors keep the first page's time** (Appendix E). The feed orders by effective time then
event ID and reads `max(received_time) OVER ()` with its first page; later pages add
`received_time <= that`, so an event arriving meanwhile, however old its effective time, never
lands on a page already passed, and it heads a fresh first page instead. The recent-installations
list orders by "seen" (last seen, or last event for a server installation) then installation ID
and keeps the first page's newest "seen"; an installation active after that is left off the
following pages (it heads a fresh list) rather than listed twice. **What that costs**: such an
installation that was still below the cursor is missing from that paging session, since its
earlier "seen" is merged away in the aggregate state and cannot be read as of the first page.
Rejected: recomputing "seen" as of the first page from the events (a scan of the whole storage
window per page).

**Export** (AN-125) streams one JSON document: the record, identity links, first occurrences
(a deleted name's are left out, as its events are; `*` for the any-event occurrence) and every
event, newest first, read in pages of 5,000 through the feed's own cursor, each page taking and
releasing a slot. The records and the first page are read before the response starts, so a
missing profile, a busy slot or an outage answers with its status; a failure after that cuts
the download, which a client sees as invalid JSON. The file name carries the database ID and
the date, never the installation or user ID (a download's name lands in browser histories).
With `limit`, the route answers one page as JSON (the records on the first page only): that is
what `export_analytics_profile` reads, 1,000 events a call (AN-204).

**The Usage profile link** (AN-154, FR-066) is its own request, `GET …/reports/{id}/usage-profile`
and `GET …/submissions/{id}/usage-profile`, which the web asks after the report or submission
has loaded: the crash and submission reads never touch the event store, so an outage can
neither slow nor fail them. The lookup answers an empty list, never an error, when the event
store is not configured, does not answer `reachable()` within 1.5 s, or the query fails, and it
is bounded at 3 s in all (tested with a store refusing connections and one accepting them and
never answering). It holds no slot (a read by exact ID). When several readable analytics
databases of the project hold the installation, the answer lists them all, the one it was seen
in most recently first, and the interface shows one link per database, named after it.
Rejected: embedding the link in the report and submission answers (every read would wait on the
event store, which AN-154 and FD-009 forbid), and choosing one database silently.

**Web.** Users is a panel of the database page; the profile's subject is in the address
(`?tab=users&installation=…` or `&user=…`), which is what the Usage profile link opens. The
calendar draws at most the last 53 weeks and hides its drawing from assistive technology;
**Active days as a list** gives every active day as text. The feed groups consecutive events of
one session, as a newest-first list meets them. The Admin's Erase action has its marked place in
the profile header for piece 10.

**A background event names the installation's user** (decided with piece 7). A background event
carrying a user ID updates the installation's identity links and its current user, since
`installation_users` has no platform filter: AN-047 protects an installation's context and last
seen, and a user ID is identity, not context, so a backend naming the installation's user is the
link AN-122 wants. Pinned by `analytics-funnels.test.ts` ("lets a background event carrying a user
ID link the installation to that user, without moving its context").

### 33.7 Funnels (piece 7, September 27, 2026)

**The query** (`apps/api/src/services/analytics-funnels.ts`, DECISIONS 31.4). One statement per
answer, in three levels. The inner level reads the events of the steps' names — `event_name_id IN
(…)` over the covered range plus the window, so the sort key's `(database_key, event_name_id,
local_day)` prefix prunes it — and groups them by unit into one array, `arraySort(groupArray(
(effective_time, UUIDToNum(event_id), mask, local_day, lowest, installation_id[, split value])))`:
`mask` is the bits of the steps the occurrence matches (an event may match several, and a name may
be two steps), `lowest` its lowest step. Sorting tuples orders by effective time, then by the event
ID's 16 bytes in the order of its text (`UUIDToNum`), which is the natural order of its hexadecimal
digits and the one a reader can check; ClickHouse's own `UUID` comparison is not (it compares the
last 64 bits first: checked on 26.8). `UUIDToNum`'s `FixedString(16)` rather than the ID's text
halves the memory the arrays hold (below). The middle level works per unit, in two passes that do
not depend on the number of entry groups (verification of piece 7). One sort of the occurrences by
(entry group, not a candidate, time, lowest step, position) puts each group's entry first: step 1's
first occurrence in the range in a closed funnel (AN-083), and in an open one the earliest
occurrence of any step, the lower step winning a tie of time and the first by event ID among those
(AN-084); the steps view is one group. Then one `arrayReverseFill` per step, from the last step
back, gives at every position the chain of times a walk starting there reaches: the first
occurrence of step k at or after it, of step k + 1 strictly after that one, and so on, `INF` where
the chain ends — so the occurrence that reached step k − 1 can never reach step k. An entry's
chain is the one at the position after it, picked out for all entries at once by a mask (entries
are distinct positions), and the outer level zips the entries with their chains and walks each by
lookup: step k is reached when its chain time is no later than entry plus the window, the chain's
times only rising. Closed and open funnels differ only in the entry and in which chain an entry at
step `E` reads (the one starting at step `E + 1`), so `continued`, conversion and the times need no
second formula. The outer level aggregates the walked rows: `countIf` per figure,
`quantileExactInclusive(0.5)` and `avg` of the per-unit seconds. The trend view has one row per
unit and entry group, so a unit entering in two weeks is walked twice, from each week's first
entry (AN-086). A split carries the value of the entering occurrence (for install attribution the
entering installation's record, joined per unit); a first statement ranks the values by entries (ten, then Other and None), and the second
counts each walked row twice through `ARRAY JOIN [('', ''), (group, value)]`, once in the whole and
once in its group, so the overall figures and "Other" are exact sets, never sums. Every value is a
bound parameter; step numbers and bit positions are the code's own integers.

**The median is `quantileExactInclusive(0.5)`**, which averages the two middle values of an even
count (the median of 5 minutes and 24 hours is 12 hours 2.5 minutes), rather than `medianExact`,
which returns the upper one. Both are exact (31.4 forbids only approximations); the inclusive one
is the median a reader computes by hand. Appendix B's medians have an odd count and are the same
under both.

**Answers.** Steps are numbered from 1 (`index`, and the drill-down's `step`), since the PRD and
the interface speak of "step 2". In a closed funnel a step's `entered` is null (the funnel's
`entered` is step 1's); `continued`, `shareOfPrevious` and the times are null for step 1 and
`dropped` for the last; a share with a zero denominator is null, not 0. The trend view also returns
the `steps` (index, event, label), so an export and the interface can name them. An experiment
split carries `split.descriptive` and a `note` stating that no significance test is run (AN-087).
Every answer carries `range`, `timezone`, `keptFrom`, `covered` and `notice` as trends do.

**Incomplete groups** follow AN-086 literally: a group is incomplete while its period's last
instant plus the window is later than now, and a range that cuts a period does not make it
incomplete, unlike a trend's period (Appendix B.4: week 36 is complete though the range starts on
its Tuesday). `buildPeriods` gives the groups; the rule is computed here.

**`event_deleted`** comes from piece 4's resolver: a step whose name is `deleted` compiles to `0`
(no occurrence matches), with the warning `{ code, step, event }`; `unknown` compiles to `0` with
no warning. Inline definitions get the warning too, because AN-082 wants both computed identically.

**The drill-down** walks the steps view with two more conditions: `received_time <= runAt` and
`unit > cursor`, both in the inner level, so each page reads only what it lists. The first page
fixes `runAt` (the API's clock) and later pages carry it in the cursor (base64url JSON `{ r, u }`),
which also fixes the "now" of a preset range; the keyset by unit ID shows each unit once whatever
arrives. The rows reuse piece 6's `summarySql`, `latestUserIds` and `presentSummary` (now
exported), and the flags piece 6's `identityFlags`, called after the slot is released (PostgreSQL
only). A user-ID funnel's row is the installation of the unit's entering event. Rejected: re-running
the whole funnel per page and filtering in the API (reads every unit per page), and an offset cursor
(moves under arriving events).

**Saved funnels** are checked as a run checks them (the schema, then each filter compiled with a
throwaway scope, so an installation ID that is not a UUID answers `invalid_query` at
`definition.steps.N.filters.M.values.K` when saving), so a saved funnel always runs. Definition
failures on the CRUD routes answer `invalid_query` with the path, like the runs, rather than the
generic `validation_failed`, since the body is a query definition (7.4). The HTTP `DELETE` takes no
confirmation, as the analytics database's does; `delete_analytics_funnel` reads the funnel and
demands its exact name (FD-022), as `delete_analytics_database` does. Rejected: a `confirm` query
parameter as the event deletion has, because 7.2 asks for it there only, and a funnel's deletion
loses no data.

**Slots.** The steps view and the drill-down take a `query` slot; the trend view the caller's
`funnelTrend` lane (AN-205), under `INLET_ANALYTICS_FUNNEL_TREND_TIME_S` (120 s). The test holds a
signed-in user's `query` slot by hand and shows that its funnel trend still answers while its
steps view waits, and that an Overview, a trend and a funnel trend requested together all answer.
The interface shows a spinner with the elapsed seconds while a run is under way: the API reports no
progress, and ClickHouse's progress headers would need a streaming response for a whole answer.

**What `EXPLAIN` and the timings showed** (the 22.5-million-event seed of 33.4 — 90 days, 15,000
installations a day — on this laptop, the local ClickHouse at its 4 GB ceiling, `max_threads = 2`,
median of five runs of the SQL `runFunnel` sends; three steps of 2.1 million events over the 90
days, the "funnel's steps at most a tenth" of 9.5 at this seed's scale). `EXPLAIN indexes = 1` of
the steps view over 14 days: the partition key keeps 3 of 13 parts and the primary key 45 of 622
granules (the `event_name_id IN` set and the day bounds), so the walk reads about 1.6 % of the
database. As first built — one `arrayJoin` row per unit and entry group, each carrying the unit's
whole array and scanning it once per step with `arrayFirstIndex` — the closed funnel took 68 ms for
the steps view over 14 days, 216 ms over 90 days, 763 ms for the trend by day over 90 days and
568 ms by week; the open one 147 ms, 2.4 s and 1.2 s, and its trend by day needed 911 MB, over the
default per-query memory limit of 768 MB (`INLET_ANALYTICS_QUERY_MEMORY_BYTES`), so it answered
`query_limit_exceeded` on this modest database. Scaled by rows read to the reference workload
(about 43 times this seed's step events) on four threads, the trends by day extrapolated to about
16 s closed and 50 s open, over the 10 s budget. With the per-unit passes above, measured the same
way: closed 58 ms (steps, 14 days), 241 ms (steps, 90 days), 233 ms (trend by day), 238 ms (by
week); open 58 ms, 198 ms, 207 ms and 200 ms; about 300 MB for any 90-day shape, the arrays of the
`GROUP BY unit` now being the whole of it. Every answer is identical to the first build's on the
seed (the means differ below 10⁻¹⁰ s, the order of a floating sum) and in the randomised comparison
with a plain TypeScript walk (`analytics-funnels-reference.test.ts`). Extrapolated as before: the
steps view over 14 days about 1.3 s (budget 3 s), the trends by day over 90 days about 5 s (budget
10 s), within budget as an extrapolation that piece 12's load test replaces. **Memory is the open
risk:** the arrays hold every step occurrence of the range, about 140 bytes each, so a 90-day
funnel would need about 13 GB at the reference workload (a limit of 8 GB there) and about 1.3 GB at
the Small workload (768 MB by default), and 13 months several times more. Letting the aggregation
spill (`max_bytes_before_external_group_by` at about half the memory limit) answered every 90-day
shape on the seed under a 150 MB limit, at a peak of 75 MB and 35 to 45 % more time, with the same
answers; whether funnel statements spill, and the disk the event store may use for it, is the
owner's to decide with piece 12's measurements.

**A profile's sessions** (piece 6's follow-up). A subject's sessions are now the distinct session
IDs, named by an `app_started` (AN-043), of the sessions in which at least one of its events
occurred, whatever user ID the `app_started` carried: the SDK stamps the user ID when an event is
created, so a user who signs in after launch had no `app_started` of their own and showed 0
sessions. `countsOf` reads the `app_started` events whose installation and session hold one of the
subject's events, and never a backend's (AN-047: a background event makes no session); for an
installation the count is unchanged (its sessions' `app_started` are its own), and active days keep
their rule (the subject's own events that are not background events).

**Rejected.** `windowFunnel` (31.4; `analytics-funnels.test.ts` runs it beside a funnel it
answers differently); one statement per group of the trend view (90 statements for a daily trend,
each rereading the same events); one `arrayJoin` row per group carrying the unit's whole array and
scanning it per step (the first build, above: its cost and memory grow with the number of groups);
computing the walk in the API from the events (moves every occurrence over the network); and
`medianExact`, above.

### 33.8 Cohorts (piece 8, September 27, 2026)

**One retention computation.** `cohortCounts` (`apps/api/src/services/analytics-cohorts.ts`)
answers, for a start, a return, a granularity, a counting unit, population filters and the days of
the start periods, the number of members per (cohort period, N) — N = 0 being the cohort's size,
N ≥ 1 those that returned in the Nth calendar period after their cohort's. The Overview's D1, D7
and D30 (piece 5) now call it with the standard cohort by day and sum its counts per N over the
installation days whose Nth day has ended, and its new installations are the install start's
members (`membersSql`); piece 5's own retention statement and `installedRows` body are gone, so the
Overview and a cohort table cannot disagree. Piece 5's tests pass unchanged.

**The query** (31.4), one statement per run:

- **Members** (`membersSql`), one row per unit with the local day of its start. The install: the
  installation record's `minIfMerge(install)`, device installations that exist and are not
  ephemeral (AN-031, AN-047); it never moves. The first event, or a named event without filters:
  `installation_first` or `user_first` (event-name ID 0 for the first event), an installation
  counted only if its record is a device installation that is not ephemeral (`IN` the record set),
  so server, test and ephemeral installations are in no cohort; these tables outlive the events of
  their day while the installation keeps sending (AN-108, AN-165), so dropping weeks moves no
  member. A named event with filters: the unit's first matching occurrence among the events kept,
  ordered as first occurrences are (the earliest local day, then received first), with
  `firstInWindow` in the answer. Population filters are compiled by piece 4's `compileFilters`
  unchanged, over the members' dimensions exposed under the filter compiler's column names (install
  attribution through its installation-ID set, installations only). A unit's start must fall in the
  first day of the first period to the last day of the last.
- **Returns** (`returnsSql`): the distinct (period, unit) pairs of the return event, grouped as
  `GROUP BY <period of local_day>, unit`, which the aggregate projections answer (`by_day` for
  "any event", `by_event_day` for a name; checked with `EXPLAIN`). A named return counts background
  events (AN-047); "any event" is `ANY_EVENT_ROWS`.
- **The join**: returns `RIGHT JOIN` members on the unit, members being the hash table (one row
  per unit) and the pairs streaming past it. Each output row yields N = 0 and, when the pair is a
  later period, its offset (`arrayJoin`); each (cohort, N ≥ 1) is `countIf` (the pairs are
  distinct), N = 0 `uniqExactIf` (a member appears once per matched pair). Period offsets are
  differences of `toRelativeDayNum`, `intDiv(toRelativeDayNum(toMonday(d)), 7)`,
  `toRelativeMonthNum` or `toYear` of the local day, so periods are the reporting timezone's
  (31.4).
- **The table** (`cohortTable`, pure): a row per period with members, oldest first; a cell per
  later period that has begun, `incomplete` when it is the current period and `covered` false when
  it begins before the oldest day kept; the summary per N over the cells ended and covered, else,
  only where no cohort's period N has ended yet, marked incomplete, over those begun (AN-104 to
  AN-106; a column whose ended cells are all uncovered has no summary value). Rows are the newest 60, 52, 36 or 10
  periods of the range (`truncated`); columns run to the current period.

**Memory, measured.** `scripts/measure-cohorts.mjs` runs the very statements `cohortCounts` sends
against a seed of 20,160,000 events and 900,000 installations over 12 weeks
(`SEED_DAYS=84 SEED_ACTIVE=60000 SEED_EVENTS=4 SEED_POOL=900000 node scripts/analytics-seed.mjs
seed`, a mode added for this), at four threads, and finds each statement's peak as the smallest
`max_memory_usage` it runs under (a binary search to about 4%: the local ClickHouse keeps no
`query_log`, and the `X-ClickHouse-Summary` header's `memory_usage` is not the peak — it reported
22 MiB for a statement that needs 1.3 GiB). Two runs, on a laptop shared with other test runs:

| Cohort (900,000 installations) | Peak | Time, under 768 MiB |
| --- | --- | --- |
| Retention, 12 weekly cohorts (install, then the most frequent name) | 343 MiB | 0.82 s |
| Retention by month | 566 MiB | 0.78 s |
| First event, any event, by week | 566 MiB | 0.64 s |
| Named start without filters, by week | 303 MiB | 0.31 s |
| Named start with a filter (`firstInWindow`), by week | 167 MiB | 0.14 s |
| User IDs, first event, any event, by week | 207 MiB | 0.31 s |
| Install, population filter `platform = ios`, by week | 271 MiB | 0.60 s |

Every case fits the default per-query limit of 768 MiB. They did not at first:

- **One array of return periods per unit** (`groupArray` per unit, then `LEFT JOIN` from the
  members) needed over a gigabyte for the Retention cohort alone: an aggregate state per unit over
  every unit, which 33.1 warned about. Replaced by the right join over distinct pairs.
- **The install state** (`minIfMerge` of a tuple of every install dimension) over 900,000
  installations peaked at about 1.3 GiB in a hash table. `installations` is sorted by the unit it
  is grouped by, so the statement sets `optimize_aggregation_in_order = 1` for the install start,
  which holds one installation's state at a time: about 240 MiB, and faster (0.5 s against 1.7 s).
  The first-occurrence tables did worse with it (their states are small, below), so it is set for
  the install only (`membersSettings`). The Overview's new installations read the same members and
  take the same setting; piece 5's statements, which read the same subquery, would have
  exceeded 768 MiB at this scale without it.
- **First occurrences carried whole** (`min(first)`, 17 elements with arrays) peaked at about
  375 MiB for the members alone; the minimum over (day, received, time) and only the dimensions
  needed (the environment, and whatever a population filter tests) peaks at about 170 MiB. The
  same for a filtered start's events. A tie on all three times then falls to the dimensions carried
  rather than to every dimension; either occurrence is the first of that day.
- **The (period, unit) pairs of a frequent return** (5 million for "any event" here) are the
  largest hash table left; the statement sets `max_bytes_before_external_group_by` to a quarter of
  the query's memory limit, so it spills to disk rather than fail.

Both settings are passed with the statement (`QuerySettings` gained the two keys), never
interpolated. A test runs 12 weekly cohorts of 10,000 installations under the smallest limit the
operator may set, 64 MiB.

**Time.** PRD 9.5 budgets 2 s for 12 weekly cohorts at the reference workload. The Retention
cohort took 0.82 s here with 900,000 installations; the install members are about 0.5 s of it and
grow with every installation a database has ever kept, so at five million installations it would
be about 4 s on this laptop, over budget. Piece 12's load test measures it; the next step, if
needed, is a table of install days kept beside `installations` (as piece 5 noted), which would
answer the install start without merging install states.

**Rejected.** A statement per cohort row (12 to 60 statements); the per-unit arrays and the per-unit
`groupBitmap` of offsets (1.7 GiB); `uniqExact` over every (cohort, N, unit) of raw event rows instead of
distinct pairs (566 MiB, and slower); counting sizes in a second `UNION ALL` branch,
which reads the members twice (3.9 s); `argMin` states (33.1); `windowFunnel`-style functions,
irrelevant here; sampling or `uniq` (31.4: exact only).

**Decisions.**

- **The production default tests the start, not the returns.** A definition that names no
  environment counts starts in `production` (AN-064), as an implicit population filter tested on
  the unit's context at its start; returns are counted in any environment, as population filters
  never apply to returns (AN-103) and as piece 5 counted D1, D7 and D30. An environment named on
  the start's own filters lifts the default too.
- **Install attribution is refused for user-ID cohorts** (`invalid_query` at the filter's
  `field`): a user ID has no install, and its first occurrence carries no installation.
- **Ephemeral installations are excluded from installation cohorts only.** A user-ID cohort counts a
  user whatever installation its events came from: the user ID is what makes a private window's
  visitor recognisable (the web note says so).
- **User IDs from server installations count** (a backend's `purchase_completed` naming a user is a
  named start or return of that user, AN-047); the test installation's never do.
- **The answer's `range` is the resolved range asked for**; `truncated` says when its oldest periods
  were left out, and `rows[0].start` is the first shown. `covered` is computed as for every answer,
  but unfiltered starts are answered whatever it is, from the records that outlive the events.
- **`summary`** carries `members` beside `returned` and `share`, and the answer `size` and `periods`,
  so a reader can recompute every share; a summary cell with no cohort begun is `share: null`.
- **Cells not yet begun are absent**, not null: `cells` lists the periods begun, `period` naming
  each.
- **Web.** Granularity, range and population filters change any run without saving (AN-100): the
  standard cohort runs by its ID with them as overrides, every other cohort runs its current
  definition inline. Incomplete cells carry `*`, uncovered ones `†`, both in the legend; each cell's
  share, count and state are text for assistive technology.

**PRD amendments for the orchestrator** (not applied here):

- **Appendix E "Cohort"** should read: "`cohort` (`id`, `name`, `standard`, or null for an inline
  definition), `definition` (the definition run), `granularity`, `unit`, `range`, `timezone`,
  `keptFrom`, `covered`, `notice`, `firstInWindow`, `truncated`, `warnings` (`code`
  `event_deleted`, `in` `start` or `return`, `event`), `size` (every member of the rows shown),
  `periods` (the columns, period 0 included), `summary` (per period from 1, `period`, `members`,
  `returned`, `share`, null when no member is counted, and `incomplete`), and `rows`, each with
  `start`, `label`, `size` and `cells`, one per later period that has begun, each with `period`,
  `returned`, `share`, `incomplete` and `covered`."
- **AN-101** should add: "Install attribution is a population filter of installation cohorts only."
- **9.2**, after "A definition may carry `defaultRange`": "A definition that names no `environment`
  filter, among its population filters or its start's filters, counts starts in `production` only;
  returns are counted in every environment."

**Verification (tester, September 27, 2026).** A randomised reference
(`test/integration/analytics-cohorts-reference.test.ts`: plain TypeScript over the same events,
about 400 installations over fifteen months with ephemeral, background-first, background-only and
server installations, late events lowering first occurrences, ties within a batch; every start
kind, both returns and units, the four granularities in America/New_York and Asia/Kolkata,
population filters, a range longer than the rows allowed, and the oldest weeks dropped) agrees
with every answer, and with the Overview's D1, D7, D30 and new installations. It found one
difference, fixed: the summary fell back to the incomplete value where some cohorts' period N had
ended but none was covered; AN-106 gives that value only where no cohort's period N has ended.
Re-measured on the same seed (`inlet_seed_p8`), seventeen shapes including the install start with
"any event", sixty daily cohorts, the most frequent name filtered and three population filters:
every one runs under the default 768 MiB, the largest at about 525 MiB (the install start by
month, and by week with "any event"). External aggregation is load-bearing, not a safety margin:
without it the first event with "any event" needs more than 2 GiB; with it the answers are
identical whether it spills at 8 MiB, 192 MiB or 512 MiB.

- **AN-047**, **section 10** and **section 4 "Ephemeral Installation"** should say what this piece
  does, which `user_first` (no ephemeral flag) could not change without a migration: AN-047's last
  sentence "Ephemeral installations shall be excluded from new installations and from every cohort
  that counts installations, and their events shall count everywhere else, a cohort that counts
  user IDs included."; section 10 "ephemeral installations never count as new installations or in
  cohorts of installations"; section 4 "Excluded from installs and from cohorts of installations."

### 33.9 Storage, retention and data health (piece 9, September 27, 2026)

**Modules.** `services/analytics-retention.ts` (the retention plan and pass, the pruning, database
removal, the orphan sweep, the daily maintenance, the mutation tracker), `services/analytics-incidents.ts`
(opening, updating and resolving incidents, the counter pass, the counters kept eight days),
`services/analytics-storage.ts` (the storage answer, the recommendations, changing the settings, data
health), `services/analytics-slack-message.ts` (the 8.2 renderer, pure), `routes/analytics-storage.ts`.

**Partition statistics are the whole measurement.** A week's events and bytes come from the active
parts of `events` in `system.parts`, grouped by `partition_id`, which ClickHouse writes as
`<key>-<YYYYMMDD of the Monday>` for a partition key of integers and dates; the other keyed tables'
IDs are the key alone. The week is `toMonday(min(min_date))`, so nothing parses the ID's date. A
partition is dropped with `ALTER TABLE … DROP PARTITION ID {partition:String}`, the ID bound as a
parameter, and `max_partition_size_to_drop = 0` as a query setting: ClickHouse refuses to drop a
partition over 50 GB by default, which a whole database's installation records can exceed.

**The order of a retention pass.** In one transaction holding a row lock on the database
(`for update skip locked`, the claim of UX Analytics 11): read the partitions, plan the drops, write
`kept_from`, add the cap's events to the hour's `removed_by_cap`, and open, update or resolve the
storage incidents with their deliveries. Commit; raise ingest's floor; drop. The plan always drops
the weeks before `kept_from` first, so a drop that failed after the commit, a restart in between, or
a week an insert racing the drop recreated is dropped at the next pass without being counted again.
A settings change takes the same row lock, so it never lands mid-pass. *Rejected:* dropping first
and writing `kept_from` after (a restart in between loses the floor, and a late event recreates the
week); a transaction-scoped advisory lock, as the catalog refresh uses (the brief and section 11 ask
for row locks, and the settings route then waits on the same lock naturally).

**The plan.** Weeks whose last day is older than the maximum age go first, so events up to a week
beyond the age remain; then, while the events kept exceed the cap, the oldest week, never one of the
current or previous Monday of the reporting timezone. What remains over the cap is
`storage_cap_exceeded`. Every week the cap drops is younger than the maximum age (the age dropped the
older ones), so any cap drop is AN-169's "early" removal.

**Recommendations.** Under a binding cap the days kept vary by a week of volume: between
⌊cap ÷ volume⌋ − 7 and ⌊cap ÷ volume⌋, which gives the PRD's 43 to 50 days (500 million at 10 million
a day) and 13 to 20 (200 million). The cap that keeps N days without ever removing a week early is
(N + 14) × volume: the age keeps up to a week beyond N, and a binding cap varies by another week, so
the cap's lowest must reach the age's highest. At 10 million a day that is 409 × 10 million, "about
4.1 billion events", and at the measured bytes per event (the `events` partitions' bytes, rollups
included, over their rows) about 205 GB at 50 bytes: the PRD's figures (5.9, 9.5), which N + 7 would
not give (4.0 billion). The binding limit is the cap when ⌊cap ÷ volume⌋ < age + 7. The volume is the
average of the last seven complete days, or the complete days since the first event while the
database is younger. *Rejected:* measuring the volume from the counters' `accepted` (kept eight days
only, and counts arrival hours, not local days).

**Incidents.** The counter kinds are read from `analytics_dropped_counts` every minute. "Within an
hour" is one counted UTC hour, the only grain the counters keep; a qualifying hour counts until it
ended 24 hours ago, so an incident opens when some hour of the last 25 qualifies, and resolves once
24 hours have passed since the end of the last hour it was seen to hold (`lastHour`, which never
moves back: an hour's share of invalid events can fall below 10% as the hour goes on, and that must
not resolve the incident at once); a resolved incident cannot reopen from the hours that opened it.
"Rejected as invalid"
is what the envelope rules refuse (`invalid_event`, `unknown_field`, `missing_identity`,
`event_too_large`) over every event the hour received. An incident keeps the figures that opened it
(AN-191: "the figures that opened it"); only `affected` (the events refused while open, the events
the cap removed early, or the largest excess over the cap) and its last hour or last drop move on,
silently. `affected` is summed from the counters since the first qualifying hour (`firstHour`, which
may precede the hour the incident opened in), keeping the largest sum reached, because the counters
are kept eight days. *Rejected:* a sliding 60-minute window (needs
per-minute state the counters do not keep); refreshing the opening figures while open (the message,
rendered at send time, would then report a later hour's figures as the ones that opened it).

**A delivery says whether it announces the resolution.** `notification_deliveries.analytics_resolution`
(migration `0004_analytics_piece9_incident_resolution`, additive). The message is rendered at send
time from the incident as it stands, so an opening delivery held back by a Slack outage can meet an
incident already resolved; the column keeps it an opening message. *Rejected:* inferring the phase
from the delivery's order (breaks when Slack is switched on while an incident is open: its only
delivery is the resolution) or from `created_at` against `resolved_at` (two clocks). The analytics
test message is an example incident, not the feedback sample.

**Pruning** (AN-165) is three steps per database, each a lightweight `DELETE` submitted without
waiting and finished when a count of what it targets reaches zero: the installation records whose
`last_event` (any platform) is older than the maximum age; then the identity links and first
occurrences of installations that no longer have a record (`installation_id NOT IN (SELECT …
installations …)`), which also clears what an erasure leaves; then the user first occurrences of user
IDs no link carries. `system.mutations` only says whether to wait. Each call recounts, so a restart
or an outage loses nothing, and no state is kept but which databases still have a cycle to finish.
Ingest's install-time cache is evicted for the whole database once the records are gone, so a pruned
installation that sends again starts over. *Rejected:* binding the pruned IDs as an array parameter
(ClickHouse's HTTP interface carries parameters in the URL, 1 MB by default, about 25,000 UUIDs);
one statement per table with the staleness subquery (the tables after the first would find no stale
installation once its records are gone, and keep its links forever).

**A mutation that keeps failing** (DECISIONS 33.1: a lightweight delete rebuilds a part and needs
memory) stays unfinished in `system.mutations`, and ClickHouse retries it by itself. Nothing kills it:
the pass waits, submits nothing more for that database, and logs `latest_fail_reason`. The operator
raises the memory ceiling or runs `KILL MUTATION` (docs/DEPLOYMENT.md); the next pass then counts and
submits again. *Rejected:* killing a mutation after a deadline (a slow but healthy mutation on a large
part would never finish).

**Removal.** For each record, claimed with a row lock on it: the key-scoped PostgreSQL rows first, in
batches of 5,000 each committed on its own (the event store is not needed for them), then every
partition of the key in every keyed event-store table, a check that none is left, and the record
deleted last in the claiming transaction. An unreachable event store leaves the record. The list of
event-store tables is `KEYED_TABLES`; a test compares it with every MergeTree table of the event store
that has a `database_key` column, so a new table cannot be forgotten.

**The orphan sweep** reads the event store before PostgreSQL, so nothing created in between looks
orphaned (a database's and a name's rows are committed before the first event naming them). An
unknown key gets a removal record; an unknown event-name ID a deletion record with the name `''`
(no event name is empty, so no read resolves it), or its completed one reopened; key-scoped
PostgreSQL rows of no database are deleted. It also moves the key and name sequences past the largest
value the event store holds, so a PostgreSQL restored from an older backup never hands an orphaned key
or name ID to something new. The sweep, the pruning and the counters' eight days run once a day and at
the first maintenance tick after start. The day's pruning is queued before the sweep runs, and a sweep
that fails (retried the next day) or one database's failing pruning step never holds back the rest.

**Availability.** Storage reads partition statistics, so both storage routes answer
`503 analytics_unavailable` while the event store is down; data health reads PostgreSQL only and
answers through an outage. **Version markers** keep their true first day: `version_first` is never
pruned, and the Overview no longer hides a marker on or before `kept_from`.

**Assumptions.** "A change that lowers a limit" (AN-161) is a lower maximum age or maximum events: a
shorter lateness window removes nothing and needs no name. A maximum age lowered below the stored
lateness window drags the window down with it (never longer than the age); a lateness window sent
longer than the age is refused. The preview's `removes` gives the events and the day before which
they were recorded (the statement's "recorded before September 17"), not a first removed date.

**Not measured at scale.** The passes were exercised at test volumes (a few hundred thousand rows);
pruning's `NOT IN` sets and the orphan sweep's `GROUP BY database_key, event_name_id` over `events`
are for piece 12's load test to time at the reference workload.

### 33.10 Erasure and the event export (piece 10, September 27, 2026)

**Modules.** `services/erasure.ts` (the project's erasure: who may erase what, the preview, the
crash and feedback deletions, the pending erasures and the record), `services/analytics-erasure.ts`
(a user ID's installations, the analytics counts, the worker pass `erasures`), `services/analytics-export.ts`
(the event export), `routes/erasures.ts`, `routes/analytics-export.ts`; migration
`0005_analytics_piece10_erasure` adds `resolved`, `states_submitted_at` and `deleted_at` to
`analytics_pending_erasures` (additive). Submission deletion is now `deleteSubmissionRows(tx, rows)`
in `services/submissions.ts`, which the individual deletion (FR-064A) and the erasure both call, so
intents are marked, attachments cascade and their keys go to the purge queue the same way.

**Who may erase.** Every crash, feedback and analytics database of the project is resolved through
the type's own `…RoleOf` (FD-007); the preview and the erasure cover those whose effective role is
Admin. A secret key is a project Admin (FR-083). Someone with no role anywhere in the project gets
`404 project_not_found`, as every project route answers; a member who administers nothing,
`403 forbidden`, which is what a Creator meets. A selected database outside that set is `403` for
the whole request, never a partial erasure. Config databases (Remote Config RC-100) do not exist yet;
`ERASURE_DATABASE_TYPES` is where they join.

**What a user ID takes with it.** In each analytics database the actor administers and the event
store reaches: the server installation `serverInstallationId(secret, userId)` and every installation
whose links hold that user ID alone (`HAVING uniqExact(user_id) = 1 AND any(user_id) = …`). The crash
reports and submissions matched are those carrying the user ID or the ID of any of those
installations, from every reachable analytics database the actor administers, whether or not it is
selected: "the installations being erased" is a fact about the person, and a report sent before
sign-in belongs to them either way. *Rejected:* only the selected analytics databases' installations
(an Admin erasing crash reports only would miss the pre-sign-in reports the PRD names).

**Crash reports (CR-047).** One statement deletes the reports carrying the IDs; groups whose
`latest_report_id` was among them point to the newest remaining report by received time, or none.
The user ID's `crash_group_users` rows go in every group of the database, a report or not, and each
such group's `affected_users` drops by one (the primary key makes it one row per user and group).
`count`, first and last seen, releases, the daily rollups and the state stay, as retention leaves
them (CR-082). An installation erasure deletes reports by installation ID and no association (no user
ID is erased).

**The erasure's time** is `rowsReceivedTime(Date.now())` from ingest's clock (piece 3): at least a
millisecond after every received time already stamped, so "received before" (AN-184) splits exactly
at the erasure. The counts it reports are taken with that bound. Crash and feedback deletions, the
pending erasures and the `erasures` record are one PostgreSQL transaction; the caches (read skip,
live feed, install times) are invalidated after it commits.

**The worker pass** (`erasures`, 30 s, `erasuresIntervalMs`), per database, with row locks on its
pending erasures (`for update skip locked`), every pending erasure of a database batched into one
statement per table (DECISIONS 33.1: the cost is per statement and part):

1. *Resolve* a user ID recorded while the store was down (`resolved = false`).
2. *Events*: count the rows received before each erasure's time; while any remain, submit one
   lightweight `DELETE` without waiting (unless `mutationRunning` says one runs) and clear
   `states_submitted_at`.
3. *States*: once no such event remains, submit the deletes of `installations`, `installation_users`,
   `installation_first` (by installation) and `user_first` (by user ID), and stamp
   `states_submitted_at`. They follow the events so that a batch stamped just before the erasure and
   inserted just after is caught by the events' recount before the states go.
4. *Replay*: once those deletes finished, `INSERT INTO events_ingest SELECT *, true FROM events`
   for the same IDs, filtered by the read skip read afresh (which hides every row received before a
   pending erasure's time, and deleted names). A replay never reaches `events`; it rebuilds the
   aggregated states of events sent after the erasure, with their stored received times — piece 1's
   warning that deleting an installation's state rows deletes the state later events contributed.
   Then `deleted_at` is stamped, and **the read skip ignores the erasure from then on**: the
   lightweight-delete mask hides the rows and the projections were rebuilt (`rebuild` mode), so
   reads return to the rollups within minutes rather than after the file bound (piece 4's handoff).
5. *Files*: the rows the deletes masked are read directly — `NOT _row_exists` with
   `apply_deleted_mask = 0`, on every table, for these IDs. None left: the pending erasures, the only
   holders of the IDs (AN-185), are deleted. Otherwise, once the oldest has waited half of
   `INLET_ANALYTICS_ERASURE_BOUND_DAYS`, `ALTER TABLE … APPLY DELETED MASK IN PARTITION ID …` on each
   partition still carrying them (`_partition_id`), submitted without waiting; merges may clear them
   sooner. Half the bound leaves the other half for an outage or a failing rewrite.

Every step recounts, so a restart, a failed statement or an outage loses nothing. *Rejected:* waiting
for mutations (`store.command` keeps a 30-second timeout, DECISIONS 33.1); forcing the rewrite at once
(a busy week's part is several GB, rewritten for every erasure; waiting batches erasures per
partition and lets merges do most of it); keeping the read skip until the files are clean (up to 30
days of reads off the rollups); recording the touched partitions (the masked rows name them).

**Ingest honours a pending erasure.** Ingest's install-time lookup applies the installations skip, so
an erased installation that sends again while its erasure is pending starts over: its later events'
install ages do not derive from the erased install time, and after the replay its record's install
time is its first event after the erasure, which is what ingest used.

**Without the event store**, or while it does not answer (`reachable()`, then any
`analytics_unavailable` from the counting), every analytics database is listed `unreachable` in the
preview and `deferred` in the erasure. A deferred erasure is recorded with the server installation
(derivable without the store) and, for a user ID, `resolved = false`; the worker resolves the rest
when the store answers. **Counts for a deferred database are not reported**: the answer's `deleted`
is `null` and the record's counts for it are `{ "deferred": 1 }`. *Rejected:* back-filling the
record's counts later (the record would change after the fact, and the pending erasure would need a
link to it for no reader). ponytail: the deferred resolution reads the links as they are then, so an
installation on which the user ID alone appeared *after* the erasure is taken too; it held no row
received before the erasure, so the replay restores its state and nothing it sent is lost.

**Limits of the match, stated.** An installation erasure leaves the user ID's `user_first` alone (the
user is not erased), though a first occurrence may have come from that installation: an aggregated
state without an installation to split it by, carrying no erased ID. (A shared installation's own
state is derived again; see the follow-ups below.) "The only user ever seen" reads the links including those of another user whose erasure is
still pending, so an installation shared with a user erased a moment earlier stays; erasing again
once that erasure finished takes it. The IDs are bound as array parameters, which travel in the URL
(1 MB, about 25,000 UUIDs, 33.9): far beyond the installations of one person.

**`version_first` needs no erasure**: its rows are `(database, app, platform, environment, app
version, first day)`, with no installation or user ID (0002_version_first.sql). A test compares
`ERASED_TABLES` with every MergeTree table of the event store holding an `installation_id` or
`user_id` column.

**The event export (AN-210).** Pages read one local day at a time, ordered by effective time and event
ID, with the keyset `(effective_time, event_id) > (t, i)` within the day; the local day is the
effective time's day in the reporting timezone, so days follow effective time and each statement stays
in one day's partition. The next day holding a match is found with `min(local_day)`; a page fills
across days. The horizon is ingest's clock at the first page, carried in the cursor, so pages never
mix in later arrivals. The stream reads 5,000 a page, each under its own slot (`runAnalyticsQuery`
per page); `?limit` (≤ 1,000) answers one JSON page with a cursor for MCP. Each page reads the erasure
skip afresh (it is cached), so an erasure made while a long export streams is skipped from the next
page on, as AN-184's "unreadable when it answers" asks of every read. *Rejected:* one statement
ordered over the whole range per page (every page sorts the whole remaining range); ordering by the
sort key (not the "effective time and event ID" AN-210 asks). ponytail: a page still sorts its day's
matches for the top 5,000, about 10 million rows a day at the reference workload.

**Verification follow-ups (September 27, 2026).** Four gaps the verification pinned, each now closed:

- *No erased ID in any event-store file, the mutation log included* (PRD 12, AN-185). A lightweight
  `DELETE`'s text stays in `system.mutations` and in `mutation_N.txt` beside the table's parts until
  `finished_mutations_to_keep` (100) newer mutations push it out, which on a quiet table is never.
  The worker now inserts each pending erasure's targets into `analytics_erasure_targets` (event-store
  migration `0003`, partitioned by erasure number: the installations erased, the kept installations
  the user was seen on, the user ID, the time bound) and every delete, replay and file check names
  them by number: `installation_id IN (SELECT arrayJoin(installations) FROM analytics_erasure_targets
  WHERE erasure IN [42])`, `received_time < (SELECT any(before) … WHERE erasure = 42)`. **Verified on
  ClickHouse 26.8.12.53**: a lightweight `DELETE` accepts `IN (SELECT …)` over another table and a
  scalar subquery, with no `allow_nondeterministic_mutations`; the stored command reads
  `erasure = _CAST(7, 'UInt64')`, so the log holds numbers and times only. The subqueries are read
  when the mutation runs, so the partition is dropped only once the pending erasure is deleted (no
  masked row left), and any partition PostgreSQL no longer knows (a finished erasure whose drop
  failed, a database removed) at the start of each pass. A partition counts as an erasure's own only
  if it also holds that erasure's time; one with another time is dropped and written again, since
  PostgreSQL restored from a backup older than the event store's reissues erasure numbers whose old
  targets — another person's IDs — the sweep drops only while no pending erasure has the number
  (found in verification: the worker otherwise erased that other person again, and not the new
  one). Cost: one small table read per part the
  mutation touches, negligible beside the part rewrite. The targets are an insert's data, not a
  statement's text; query and part logs are the operator's concern (DEPLOYMENT.md "Erasure on
  disk"; the bundled service turns every log table off). A test reads `system.mutations` and every
  `mutation_*.txt` under the tables' `data_paths`. *Rejected:* amending AN-185 to allow the IDs in
  the mutation log (it is a file of the event store, which PRD 12 says carries no ID after the
  bound); `KILL MUTATION` or lowering `finished_mutations_to_keep` (the first cancels, the second
  still keeps a hundred texts); passing IDs as parameters (substituted into the stored text).
- *Reports and submissions sent before sign-in go with their user even when the erasure ran during
  an outage.* A pending erasure now names its erasure record (`erasure_id`) and the crash and feedback
  databases the erasure selected (`crash_database_ids`, `feedback_database_ids`; PostgreSQL migration
  `0006_analytics_piece10_erasure_links`). When the worker resolves a deferred user erasure's
  installations, it deletes the reports (CR-047 rules, without the user's associations, which went
  in the request) and submissions (FR-064A, purge queue included) carrying those installations' IDs
  in those databases, in its claiming transaction, and adds what they lost to the record's counts.
  The shared deletes live in `services/erasure-deletes.ts`, called by the request and the worker.
  *Rejected:* leaving them for a second erasure (the Admin would have to know the outage hid them).
- *A shared installation's own state is derived again without the erased user's events.* The targets
  hold the installations the user ID was seen on that are kept (`shared`, read from the identity
  links before any delete). After the events' delete, their `installations` and `installation_first`
  state goes with the erased installations' (the two installation-scoped tables derived from all of
  an installation's events; `installation_users` is per user, and only the erased user's links go),
  and the replay covers every remaining event of those installations with its stored received time,
  so install time, first and last seen, latest dimensions and first occurrences come only from events
  that remain. Cost: a shared installation's whole history is replayed once per erasure touching it.
  The replay runs in the same pass as the states' deletes, right after submitting them: a mutation
  applies only to the parts inserted before it was submitted (checked on 26.8 with merges stopped),
  so the replayed states survive it and a shared installation always has a record; until the deletes
  apply, reads merge the old states with the replayed ones, as before the erasure. The next pass,
  once the deletes are done, replays again (idempotent, for an insert that committed its states just
  before the deletes and its event row just after the first replay read) and ends the skip.
  *Rejected:* replaying a pass later (the first build): for that pass a shared installation had no
  record, so an event it sent then, with the install-time cache cold (after a restart), created a
  new record and stored install ages counted from itself, which are never recomputed (AN-031,
  AN-032); leaving shared-installation state
  (AN-183 only corrects the latest user ID, but the record's latest dimensions and first occurrences
  would keep what the erased user did); adding shared installations to the read skip (it would hide
  another person's installation from every read while the erasure is pending).
- *The deletion impact* (`eventStoreCounts`, `services/analytics.ts`) applies the erasure skip, so it
  counts no erased row while the worker has not finished, as no other read does.

**Web.** `components/erase-panel.tsx` in Project → Settings. A profile's Erase (shown to a database
or project Admin) opens the same component in a dialog on the profile, the ID filled in, the
profile's database selected and the preview read at once. *Rejected:* a link to the project's
settings with the ID in the address, the first build — a database Admin who is not a member of the
project cannot open the project page, so Erase led nowhere for the one Admin who most needs it.
Closing the dialog reads the profile again. The analytics delete dialog links the export
(`erasureApi.exportEventsHref`). **MCP**: `preview_erasure`, `erase_identity` (destructive, `confirm`),
`export_analytics_events`, in `apps/mcp/src/analytics-erasure-tools.ts`.

### 33.12a Hardening, the SDK against the running API, and the documentation pass (piece 12a, September 27, 2026)

The defects the testers of earlier pieces found and left for the closing pass, each fixed where
every caller goes through and each pinned by a test that failed before the fix
(`apps/api/test/integration/release-8-hardening.test.ts` unless named otherwise).

- **A deeply nested body answered 500.** A crash report whose `context` nested 20,000 arrays in a
  40 KB body overflowed the stack in `sanitizeDeep` (and would have in `JSON.stringify` next), and
  so would a feedback submission's `clientContext`. `sanitizeDeep` (`packages/shared/src/text.ts`)
  now stops at `JSON_NESTING_MAX` (64 levels) and throws `NestingTooDeepError` with the path; crash
  ingest answers `invalid_envelope` with a `too_deep` detail at that path (single report, and one
  item of a batch while the others are stored), and finalization answers `validation_failed` at
  `clientContext.…`, the intent staying usable. 64 because the envelope's own fields are three
  levels deep and a real context a handful; any depth that cannot overflow would do. *Rejected:*
  an iterative walk that accepts any depth (the size checks' `JSON.stringify` and the canonical
  hash would still recurse, and PostgreSQL's `jsonb` has its own stack limit), and a bound in each
  route (the shared function is where every caller goes through). Hosted forms take no
  `clientContext`; analytics events were already bounded by `validateEvent` (33.2).
- **The compile-time schema checks of `form.ts` and `answers.ts` could never fail**, as 33.2 found
  for its own: they now use `Assert<Exact<…>>`. Proven by giving `TitleElement` and one answer
  shape a required key the schemas lack: `tsc` then reports `Type 'false' does not satisfy the
  constraint 'true'` at each entry, and the mismatch was removed. The check, like `analytics.ts`'s,
  compares by mutual assignability, so an *optional* key added on one side only still passes; left
  as it is, since the runtime schemas are what validate requests.
- **Slack headings carried a database name unescaped.** The feedback default (`New response in …`),
  the crash defaults and the feedback test message's heading now escape the name as the analytics
  renderer does, so a name cannot carry `<!channel>`; an operator's own title keeps its markup
  (`notifications.test.ts`, `slack-notifications.test.ts`).
- **The crash groups CSV began with two byte-order marks**: the route added one to `toCsv`'s. It
  sends `toCsv`'s alone (`crash-reads.test.ts`).
- **Every 503 of an event-store outage was logged as an error.** The error handler logs
  `analytics_unavailable`, `analytics_busy` and `query_limit_exceeded` at `warn`, with the code and
  message and no stack; every other 5xx stays at `error` with its stack.
- **`deleteProject` raced the creation of an analytics database.** It now locks the project row
  `FOR UPDATE` first. A creation's insert holds a key-share lock on that row until it commits, so
  the deletion waits and its removal records see the new database; a creation arriving during a
  deletion takes `FOR KEY SHARE` on the project first, waits, and answers `project_not_found`
  rather than a foreign-key violation (a 500 before).
- **Event-name deletion left its rows in the files** (AN-056 asks for the bound of AN-184). The
  deletion job now continues after completion with piece 10's file step, factored out of
  `analytics-erasure.ts` as `maskedTables` and `forceMaskedOut`: once half the operator's bound has
  passed since the deletion was requested, the partitions still carrying masked rows of the name
  are rewritten with `APPLY DELETED MASK`, and `analytics_event_name_deletions.files_cleared_at`
  (migration `0007_analytics_piece12_name_deletion_files`) records when no file holds them, after
  which the deletion is not checked again. *Rejected:* keeping `completed_at` unset until the
  files are clear, which would keep the name in the read skip, and every read of the database off
  the rollups, for up to 15 days.
- **Funnels and cohorts spill to disk rather than fail** (9.5, 33.7's open question). The query
  layer's `withSpill(settings)` sets `max_bytes_before_external_group_by` and
  `max_bytes_before_external_sort` to half the per-query memory limit, keeping a lower threshold
  already set (the cohort members' quarter, 33.8); funnel runs, their drill-downs and cohort runs
  pass it. The answer is identical — only where the aggregation's states wait changes — and the
  randomised reference comparisons and Appendix B tests pass unchanged. Measured on a constructed
  dataset of 1.2 million step occurrences over 200,000 installations: at a 100 MB limit the steps
  view answered `query_limit_exceeded` without the setting and answers with it; at 150 MB it
  answered either way on the first statement after the load, but every later statement needs
  more and is refused without the spill (verification: the test now runs the funnel once at the
  default limit, then at 150 MB — 6 of 6 answered with the spill, 3 of 3 refused without it; at
  100 MB it failed one run in five even with the spill); at 60 MB it fails even with spilling, the rest of
  the statement (reading, the per-unit sort, the outer quantile) needing memory of its own, which
  is why the floor of `INLET_ANALYTICS_QUERY_MEMORY_BYTES` stays 64 MiB and its default 768 MiB.
  DEPLOYMENT.md states the temporary disk this needs on the event store's volume (the query limit
  times the slots). Piece 12c's load test measures it at scale. *Rejected:* a lower threshold for
  funnels (spilling sooner costs time on every long funnel for no gain below half).
- **A funnel trend group nobody entered drew 0%.** `TrendChart` takes a gap (`value: null`): no
  point, the line broken either side, "—" in its table; the funnel's trend passes null for a group
  whose conversion is undefined (`e2e/ui/analytics-polish.spec.ts`).
- **Overview polish** (piece 5's tester): a version not measured shows "—" sessions instead of 0
  (the answer's `sessions` counts the sessions reporting a crash module, the rate's denominator; a
  total per version would be a new answer field, not needed to stop the table misleading); a range
  other than the default has a remove button, back to the last 30 days; the custom dates start on
  today in the database's reporting timezone, not UTC. Verification found the same UTC default in
  the Dates of Events, Funnels and Cohorts; they now use `useDatabaseToday`
  (`apps/web/src/components/analytics-events.tsx`, the page's cached read of the database), beside
  `todayInZone`, which moved there from the Overview (`analytics-polish.spec.ts`).
- **The MCP client cut analytics calls at 30 s** while a funnel trend may run 120 s (the remote MCP
  at `/v1/mcp` used the same default). `InletClient` waits at least `ANALYTICS_TIMEOUT_MS` (the
  funnel-trend default plus 30 s, 150 s) on every `/v1/analytics-databases/…` path and on the
  erasure and its preview (both count the events in the event store before answering; verification
  found `erase_identity` still cut at 30 s, an error for an erasure the server went on to apply),
  and keeps `INLET_TIMEOUT_MS` (30 s by default) for everything else; a longer
  `INLET_TIMEOUT_MS` applies to both. *Rejected:* reading the operator's funnel-trend limit (the
  standalone server cannot see it) and a timeout option on each analytics tool (every tool file
  would repeat it).

**The SDK against the running API** (`e2e/api/sdk-analytics-server.spec.ts`, beside the existing
`sdk-analytics-browser.spec.ts`, which now also runs under the suite's own configuration and
server): the built browser entry on a page of another origin, disabled until a consent click,
with the crash module on the same page; the Node entry in server mode; device mode across two
processes; and a deployment that did not list `analytics` yet. For the last, the hook is a small
proxy in front of the real server that leaves `analytics` out of `/v1/health` until switched,
which is what a server whose event store is not ready answers, with the SDK's injected clock
passing the ten-minute re-read; a second server process without ClickHouse was rejected because
it would never list `analytics`, so it cannot show the change. The device-mode test found a
defect in every module: `flush(timeoutMs)` raced the flush against a timer it never cleared, so a
Node process that awaited `flush(10_000)` lived ten seconds after its queue was sent. `settleWithin`
(`packages/sdk/src/health.ts`) clears it; crash, feedback and analytics transports use it
(`packages/sdk/test/flush-timeout.test.ts`, which also awaits each transport's own
`flush(60_000)` and fails for any one of them reverted; and the device-mode test bounds each
process's run at 8 seconds). The browser run also shows the browser SDK's crash messages arrive
redacted, as CR-094 asks, and that nothing of analytics (installation ID, state, event queue) is
on the device before the consent click (AN-225).

**Documentation.** README describes Inlet as feedback, crashes and product analytics; USING-INLET's
analytics part is one guide in reading order with the PRD's terms; API.md gained the analytics rows
of the 7.3 matrix; MCP.md documents the analytics timeout; DEPLOYMENT.md the spill disk, the
name-deletion file step and the log levels. The server instructions' analytics paragraph names the
Overview, funnel, profile and erasure loop.

**PRD amendments for the orchestrator** (behaviour specified by a requirement changed here):

- Crash Reports **CR-011**, append: "An envelope nested more than 64 levels deep, the envelope
  itself being the first level (objects and arrays inside one another), shall be rejected as
  `invalid_envelope` with a detail naming the path at which the bound is passed, and never walked
  further, so that no report answers a server error for its shape."
- Feedback Collection **FR-062A**, append: "A `clientContext` nested more than 64 levels deep, the
  object itself being the first level, shall be refused with `validation_failed` and a detail
  naming the path at which the bound is passed; the intent stays usable."
- UX Analytics **section 9.5, Query protection**, after the sentence ending "…the interface
  suggesting a shorter range or a coarser interval.": "Funnel and cohort statements write their
  aggregation and sorts to the event store's temporary disk once they hold half the memory limit,
  so that a long range answers more slowly where it would otherwise exceed the limit; the event
  store's volume keeps room for that disk."
  (Verification's wording: the proposed text counted levels ambiguously — measured, 64 containers
  including the envelope or `clientContext` are accepted and the 65th refused — and placed the 9.5
  sentence inside another; a query can still exceed its limit with the spill, 60 MB above.)

### 33.12c Measured: the load test at scale, and Docker with and without the profile (piece 12c, September 27, 2026)

PRD 15 "8.3" asks for a load test at the reference workload on the reference node; 12 "Storage
and data health" for every 9.5 budget at the 95th percentile while ingest sustains 2,000 events a
second. **The reference node (8 vCPU, 32 GB, about 4.1 billion events) and the Small host were not
available**, so this is the largest scale this laptop sustains, measured through the real API, and
extrapolated. The harness is `scripts/analytics-load.mjs` (README, "Load-testing analytics"), so an
owner can rerun every figure below on the reference node.

**Method.**
- **Machine.** Apple M5, 10 cores, 24 GB, macOS, shared during the whole run with another agent's
  test suites (load average 5 to 34, swap in use): every "during ingest" figure is pessimistic for
  contention, and a laptop core is faster than a typical server vCPU, which pulls the other way.
- **Event store.** A ClickHouse 26.8.12.53 of its own (the local binary, not the shared test server
  and its 4 GB ceiling), set as the reference host of DEPLOYMENT.md would be within this machine:
  10 GB server memory (the reference's 24 GB does not fit beside the rest), mark cache 1 GB,
  background pool 8, `query_log` and `part_log` on to read what each statement did. The API
  (`apps/api/dist/server.js`, `NODE_ENV=production`) set 4 threads a query (half of 8 vCPU) and
  8 GB of memory a query, as DEPLOYMENT.md says for the reference host, with the per-credential
  ingest limits raised (`INLET_LIMIT_ANALYTICS_PER_KEY_5M=10000000`, `…_HOUR=100000000`) and
  `INLET_ANALYTICS_NEW_EVENT_NAMES_PER_HOUR=100` for the seed's 63 names. PostgreSQL and RustFS
  were the shared local servers (own database and bucket).
- **Seed.** `scripts/analytics-seed.mjs`, extended for this piece (it can now seed a database Inlet
  created, with its key and catalog IDs; installations grow by `SEED_NEW` a day, recent ones more
  active; every session opens with `app_started` with `trigger` and `crashReporting`, one in about
  150 ends with `session_crashed`, new installations send `app_installed`; the 60 other names keep
  their weighting, the first being `screen_viewed`). `SEED_DAYS=32 SEED_ACTIVE=115000 SEED_EVENTS=87
  SEED_POOL=300000 SEED_NEW=10000`: **320,160,063 events over 33 days (32 seeded, today's ingested),
  10.0 million a day from 90,000 to 99,000 daily active installations** — the reference workload's
  daily density, for 32 of its 395 days — and 916,634 installations. Seeded in 24 minutes, then
  every partition merged (`OPTIMIZE … FINAL`, 5 minutes). Disk and time allowed more; the run was
  sized so that the seed, the reads, three load runs and the passes fitted one working session.
- **Reads.** Every row of the 9.5 table, as the interface asks for it, with the secret key (one
  caller, so one slot at a time): times are the HTTP answer on loopback, which is the server's time
  plus well under a millisecond. The charted event is `screen_viewed` (12.6% of events, under a
  fifth); the funnel is `event_02 → event_03 → event_05` (5.4, 4.1 and 3.1%, under a tenth); the
  param filter `event_04`'s `plan = pro`; the cohorts the standard Retention cohort by week and by
  month; the profile an installation with a user ID and its first page of events; the prefix search
  its first 8 hex digits; the erasure preview a user ID. Idle: 10 runs of each; during ingest: the
  same list in a loop, 29 to 30 runs each over 15 minutes.
- **Ingest.** Open loop, a batch of 50 events every 25 ms (2,000 a second) from 40,000 seeded
  installations and new ones (5% of batches), each batch one installation's SDK flush with a session
  and its `app_started`, whatever the answers take.

**Storage** (budget 50 bytes an event, rollups and indexes included; 100 a row of the installation
tables):

| Table | Rows | Bytes on disk a row |
| --- | --- | --- |
| `events` (both projections and the skipping indexes included) | 320,160,063 | **43.7** |
| `installations` | 916,634 | **81.7** |
| `installation_first` | 26,367,378 | 35.7 |
| `installation_users` | 550,789 | 33.7 |
| `user_first` | 10,698,426 | 24.2 |

Within budget, and within a byte of 33.1's spike. At the reference workload, 4.1 billion events are
about 180 GB; the installation tables hold 1.3 GB at 917,000 installations here, about 7 GB at five
million.

**Reads, at 320 million events** (milliseconds; "ingest" is the product as built, during the
15-minute run below):

| Budgeted read (budget) | Idle p50 | Idle p95 | Ingest p50 | Ingest p95 | Reference, extrapolated | |
| --- | --- | --- | --- | --- | --- | --- |
| Overview (1,000) | 9,716 | 11,478 | 13,462 | 19,780 | the same (30 days are the default range) | **missed** |
| Catalog (300) | 4 | 5 | 2 | 5 | the same | ok |
| Trend, 90 days by day (500) | 219 | 252 | 262 | 363 | ×3 rows: about 0.7 s | **at risk** |
| Trend, 13 months by week (2,000) | 196 | 216 | 215 | 267 | ×12: about 2.4 s | **at risk** |
| Split by app version, 90 days (1,500) | 558 | 1,732 | 628 | 1,258 | ×3: about 1.7 s | **at risk** |
| Param filter, 13 months (20,000) | 260 | 1,476 | 286 | 434 | ×12: about 3.5 s | ok |
| Param top values, 7 days (3,000) | 42 | 48 | 45 | 76 | the same | ok |
| Funnel steps, 14 days (3,000) | 976 | 1,070 | 1,179 | 3,110 | the same | at risk under load |
| Funnel trend by day, 90 days (10,000) | 2,667 | 3,592 | 4,142 | 13,445 | ×3: 8 to 11 s | **at risk** |
| Funnel trend by week, 13 months (60,000) | 2,544 | 3,077 | 3,235 | 7,977 | ×12: 30 to 40 s | ok |
| Cohort, 12 weekly (2,000) | 807 | 988 | 911 | 2,092 | ×5 installations: about 4 s | **missed** |
| Cohort, 12 monthly (3,000) | 831 | 926 | 874 | 2,260 | ×5: about 4 s | **at risk** |
| Profile and a page of its events (300) | 113 | 137 | 126 | 612 | the same | at risk under load |
| Profile prefix search (1,000) | 84 | 92 | 92 | 246 | the same | ok |
| Recent installations (1,000) | 495 | 587 | 554 | 5,734 | ×5: about 3 s | **missed** |
| Erasure preview of a user ID (10,000) | 951 | 1,039 | 1,027 | 1,714 | ×12: about 12 s | **at risk** |
| Live feed (50) | 2 | 8 | 2 | 3 | the same | ok |

The extrapolation scales by the rows each statement reads (a 90-day range reads 3 times this seed's
32 days at the reference workload, 13 months about 12 times; cohorts and the recent list grow with
installations, about five million after 13 months against 917,000 here), which is linear and
ignores that a server vCPU is slower than this laptop's cores. Measured with piece 12a's spill
(`withSpill`, below) the funnel and cohort shapes moved by 5 to 25% (steps 1,053 ms p50, trend by
day 3,379, by week 2,806, weekly cohort 962, monthly 907): no statement of this seed held half its
8 GB limit in aggregation states, so nothing spilled, and the difference is the machine's.

**Ingest.** The product as built did **not** sustain 2,000 events a second beside the reads. It
accepted 1,992 to 2,015 a second for eight minutes, then fell to 1,526 to 1,865; batches waited in
the API (2,412 in flight at the end), 4,092 of 35,999 hit the client's 60-second timeout, and the
p50 was 823 ms and the p95 51 s (budget 300 ms). Ingest alone, for 10 minutes, held the rate
(1,985 a second, every batch 200) but at a p50 of 1.5 s and a p95 of 4.3 s.

*Cause.* `@clickhouse/client` opens at most 10 sockets per client by default (`max_open_connections`),
and each batch is one asynchronous insert that waits for its flush, about 245 ms at the 50th
percentile and 300 ms at the 95th in `system.query_log` (the adaptive busy timeout of up to 200 ms,
then the write through five views and two projections). Ten sockets therefore carry about 40
inserts a second, exactly the 40 batches a second of the test: `query_log` shows the duplicate
lookups arriving at 2,400 a minute throughout while the inserts stayed capped near 2,400 and fell
below it whenever a flush slowed, and the queue in front of the pool grew without bound.
*Experiment, not a change:* the same API with the writer's agent raised to 64 sockets (a Node
`--import` preload wrapping `http.Agent`, nothing in the product changed) held 1,972 events a
second for 12 minutes beside the reads, every batch answered 200, p50 250 ms, p95 2.5 s, 376 batches
in flight at most — the tail being this machine's contention (load average 19 to 34) on top of the
insert's own 250 ms. *Proposed fix:* give the writer client `max_open_connections` of about 100
(`apps/api/src/db/clickhouse.ts`, `client()`), and lower `async_insert_busy_timeout_max_ms` for
ingest's inserts to about 100 ms, since the flush wait alone is most of the 300 ms budget; then
rerun `load` on the reference node.

**Resources during the 15-minute run** (5-second samples): ClickHouse's `MemoryTracking` mean 3.0 GB,
p95 5.9 GB, max 6.2 GB, resident memory max 5.4 GB, CPU mean 4.4 cores (max 7.2); the API resident
memory mean 226 MB, max 1.0 GB (the queued batches), CPU about a quarter of one core. Ingest alone:
ClickHouse 1.1 GB tracked, 1.6 cores. So the API is not CPU-bound at this rate; ClickHouse's
reads are what compete with the inserts.

**Why the Overview misses.** Its statements run one after another in its slot: the crash-free
sessions statement 6.9 s and 4.7 GiB, the table by version, platform and country 0.75 s and
1.3 GiB, retention 0.72 s, new installations 0.54 s, weekly and monthly active 0.25 s, daily active
0.2 s. The crash-free statement groups every `app_started` of the range by session (`argMin` of the
session's dimensions over about 10 million sessions in 30 days, the reference's own number) before
joining `session_crashed`; with a 4 GB limit it answered `query_limit_exceeded`, and under the Small
host's 768 MiB every Overview failed. *Proposed fix:* a session table maintained at ingest like the
installation states (one row per session: its first `app_started`'s day, version, dimensions and
`crashReporting`, and whether a `session_crashed` named it), which turns the statement into a read of
a few million small rows; and running the Overview's independent statements concurrently within its
slot, whose sum is otherwise the answer time. Without the first, the 1 s budget cannot hold at the
reference workload.

**Why cohorts and the recent list will miss at five million installations.** Both read every
installation's merged state (`installations`): 917,000 here take 0.5 to 0.6 s of each answer, and
the recent list's `max(seen) OVER ()` statement needs 1.3 GiB (over the Small host's 768 MiB, where
it answered `query_limit_exceeded`). *Proposed fix:* the table of install days 33.8 named for
cohorts, and for the recent list an ordering read from a table sorted by last seen, rather than a
sort of every installation.

**Worker passes**, run by `analytics-load.mjs passes` through the worker's own functions with the
API stopped:

| Pass | Measured |
| --- | --- |
| Retention (AN-164), nothing to drop | 16 ms; its partition read 4 ms |
| Orphan sweep (its `GROUP BY` over `events` and the first-occurrence tables) | 68 ms, the projections answering it |
| Daily pruning's counts, nothing stale (the `NOT IN` sets over 921,750 installations) | 423 ms |
| Daily pruning with "now" moved 381 days on, so 240,182 installations without an event in 14 days are stale | 3.8 s for all three steps, deletes included |
| An event name of 5.9 million events (1.9%) deleted | 133 s until no row is left (66 passes, the longest 193 ms) |
| A user ID's erasure (1,277 events, every week touched) | request 1.1 s; deletes and replays done in 122 s; the forced file removal (`APPLY DELETED MASK`, reached by moving "now" 16 days on) done 254 s after the request |

The two deletes that touch `events` rebuild the projections of every part holding one of their rows
(`lightweight_mutation_projection_mode = 'rebuild'`), so they scale with the rows of the weeks
touched: here five merged weekly parts of 64 to 70 million rows, the reference's own part size, so
the memory is the reference's (within this 10 GB server), and the time about 12 times more for a
13-month database, about 25 minutes for a name deletion or for an erasure of a user active all year.
Both are background work that no request waits for, within AN-184's 30 days.

**The Small host, approximated.** The same ClickHouse restarted at the Small host's settings
(3 GB server memory, mark cache 256 MB, background pool 4) and the API at its defaults (768 MiB a
query) with 2 threads a query; its CPUs could not be limited for a native macOS process, and the
data is the reference's daily density (ten times the Small workload's), though its 320 million
events are about the Small workload's 13 months. Three runs of each read: the Overview and the recent
installations answered `query_limit_exceeded` every time; the funnel steps 2.2 s (p95 9.8 s), the
funnel trends 5.6 s (both under 3 GB thanks to spilling: the 90-day trend's statement answered in
3.8 s under a 3 GB limit, writing 945 MiB of aggregation to disk, and failed in 0.9 s without the
spill); cohorts 1.1 s; the erasure preview 1.7 s (p95 12.5 s); every other read within its budget.
What it shows: at the Small host's memory, the statements that hold one state per session or per
installation are the ones to fix first, the same two as above.

**Docker, with and without the profile** (throwaway project `inlet-p12c`, an env file holding only
the secret and the first Admin, the image built from the working tree):
- `docker compose build`: succeeds.
- Without the profile: `/v1/health` lists `feedback, crash, feedback-cross-origin, mcp, identity`,
  not `analytics`; the log warns once that the event store is not ready and how to enable it;
  creating an analytics database answers `409 analytics_not_enabled` with "Start Inlet with
  `docker compose --profile analytics up -d`, or set `INLET_CLICKHOUSE_URL` …"; a feedback
  submission through `inlet-sdk/feedback/node` and a crash report through `inlet-sdk/crash/node` are
  stored.
- `--profile analytics up -d` on the running stack, Inlet not restarted: `analytics` listed 22
  seconds later, the event store's tables created (`events`, `events_ingest`, the five state tables,
  their views, `analytics_erasure_targets`, `inlet_migrations`). A database created; five events
  through `inlet-sdk/analytics/node` in device mode (with `app_installed` and `app_started`, 7
  stored) and four HTTP batches of 25 with the publishable key; the Overview (2 active today, 5
  sessions) and a trend (101 events today) read back.
- ClickHouse stopped: `/v1/health` still 200 and still lists `analytics`; ingest `503
  analytics_unavailable` with `Retry-After: 30`; the Overview, profiles and storage `503` with
  `Retry-After`, the catalog and the live feed answer from PostgreSQL and memory, the database read
  says `eventStore: unavailable`; in a browser (Playwright's Chromium against the container, signed
  in), the Overview, Events, Funnels, Cohorts, Users, Collect and Settings → Storage each say "The
  analytics event store is unreachable, so this database cannot be read or collect events for now;
  the rest of Inlet works as usual", while the feedback and crash database pages load normally; a
  feedback submission and a crash report are stored. The SDK kept its 8 events (a session's
  `app_started` and 7 tracked) in its queue file at `close()`.
- ClickHouse started: the next SDK process delivered the queue — the 7 events stored once each, 16
  events for the installation, 16 distinct IDs — and all 100 events answered before the stop were
  there. `docker compose restart clickhouse` during continuous ingest (12 installations, batches of
  20 every 100 ms): 202 batches answered 200 and 9 answered 503; the 4,040 events of the answered
  batches were all stored, once each.
- Inlet restarted while ClickHouse was stopped: `analytics` not listed, the existing database's
  Overview `503 analytics_unavailable`, creation `409 analytics_not_enabled`; ClickHouse started,
  `analytics` listed within 6 seconds.
- The whole stack `down` then `up` with the profile: every count identical (16 and 100 events, both
  crash groups). The project and its volumes were removed at the end.
- No defect needed a fix. ClickHouse logs `Listen [::]:8123 failed … Address family for hostname not
  supported` at start on Docker Desktop, which has no IPv6: harmless, noted in DEPLOYMENT.md's
  troubleshooting. Its container reports 10 cores (`max_threads` 10) on this machine, so a Small host
  limiting CPUs with Docker should also set `INLET_ANALYTICS_QUERY_THREADS`.

**Not possible here.** The reference node and its 4.1 billion events (a 13-month seed is about
7 hours of seeding at this laptop's rate and 180 GB, and the reads' extrapolation above is linear);
the Small host's 4 vCPU (only its memory and pools were applied, to a native process) and its own
workload; an ingest p95 on an idle machine; more than one concurrent reader (the slots' fairness is
covered by the suites, not measured at scale).

### 33.12d The budgets 33.12c missed: connections, two internal rollups, and the Overview at once (piece 12d, September 27, 2026)

33.12c found three budgets of PRD 9.5 missed or at risk: ingest beside the reads, the Overview, and
the reads of every installation (cohorts, the recent list). This piece fixes each where 12c found
the cause, proves every answer unchanged, and re-measures with 12c's harness at the same scale.

**Ingest: 100 connections, a 100 ms flush wait** (`apps/api/src/db/clickhouse.ts`). Both clients
now hold up to 100 sockets (`max_open_connections`), not the client's 10. Inserts in flight are the
rate times the flush wait (about a quarter of a second), so 100 carries about 400 batches a second,
ten times the budget's 40; the reader gets the same because ingest's duplicate and install-time
lookups share it with the slots' long reads. Asynchronous inserts send
`async_insert_busy_timeout_max_ms = 100` (the default 200); `wait_for_async_insert = 1` stays, so a
`200` still means stored. Not operator settings: no host measured needs another value, and
ClickHouse's own connection limits are in the thousands (DEPLOYMENT.md says what a managed
ClickHouse or proxy must allow). An integration test runs thirty half-second statements on each
client at once and fails at 10 sockets (1.5 s) where 100 take 0.6 s.

**`session_rollup`** (ClickHouse migration 0004, AN-035). One row per database, ISO week, event
name, session and installation: for a session's `app_started` of a device installation that is
not a background event, the minimum of (received, effective time, local day, app, platform,
environment, app version, `crashReporting`) over that week's rows; for its `session_crashed`, any
platform, the row alone. Fed by a view from `events_ingest`, replays included, with a `min` state,
so a duplicate or a replay changes nothing. The view cannot know which catalog ID is `app_started`,
so `events_ingest` gained `session_event` (`none`, `started`, `crashed`), set by ingest from the name
and by the erasure's replay from the resolved IDs; `events_mv` keeps the columns it was created
with, so `events` does not store it. Partitioned like `events`, with the same partition IDs:
retention drops the rollup's week before the events' (a failure in between leaves a week of events
the next pass drops again, never rollup rows the events no longer hold); removal and the orphan
sweep go through `KEYED_TABLES`; the erasure deletes the sessions of every installation it
re-derives (`ERASED_TABLES`, through the targets table) and the replay rebuilds them; an event
name's deletion and the sweep's name check include it (`NAME_TABLES`, now checked against every
table with an `event_name_id`). *The Overview's sessions read the same whole weeks from both
sources:* the rollup's grain is the week, so the events statement now reads the `app_started` of
the ISO weeks holding the day before the range to the day after it (it read exactly those days),
and a session's first `app_started` is the minimum of that tuple (it was an `argMin` keyed on the
event ID too: a tie on both times now falls to the values, as 33.1 decided for installations).
Both only widen the one-day clock margin to a week, which AN-043's "first `app_started` accepted"
favours. *While an erasure is pending* the Overview reads the events (`ReadSkip.erasing`): the
rollup keeps no received time to hide exactly the rows received before it, as every read already
scans the events then. *Reading it:* the minimum of a tuple of strings over every session of 60
days was 0.87 s (hash) to 1.2 s (in order) at 9.2 million sessions, so `rollupSessions` takes the
row itself for a session with one row over the weeks read (almost all) and aggregates only the
others (`count() > 1`): 0.28 s, the same answer (checksums equal on the load data; the test below).

**`installation_index`** (0004). The records of `installations` from the same rows by the same rules
in plain `min`/`max` columns (`install` and `latest` the very tuples, element for element; the
largest `install` a real event cannot reach, and `has_qualifying` 0, for an installation without a
qualifying event). A state of `installations` is serialised row by row and must be deserialised
to be merged; `indexRecords` (analytics-query.ts) takes the row of an installation that has one,
aggregating only the others; the one-row and the other entries are separate subqueries of one
statement, which must read one snapshot of the table (`enable_shared_storage_snapshot_in_query`,
the default since ClickHouse 25.12, stated on every read: off, with the snapshots slowed by
`merge_tree_storage_snapshot_sleep_ms` and an insert between them, a scratch table's entry was
listed twice in 2 of 6 tries), and so must `rollupSessions`. The members of the install start over
917,000 installations: `installations` 0.50 s; the index aggregated 0.39 s; `installations` with the same one-row path
0.36 s (`finalizeAggregation` still deserialises); the index one-row path 0.09 s. Read by cohorts'
install start (and so the Overview's new installations and D1, D7, D30), the Overview's shares and
the recent list, whose first read orders the index by "seen" and whose second reads the page's 50
rows from `installations` by ID (the `max(seen) OVER ()` of 1.3 GiB is gone: the first row's "seen"
is the horizon). Pruned with `installations` in the same step, by its own `last_event`; erased,
removed and swept as `installations`; truncated by the harness.

**Not a table ordered by install day or by last seen**, as 33.12c proposed. An install day is the
day of the qualifying event *received first*; a view sees one insert block and cannot know whether
an earlier block exists, so a table ordered by install day holds a candidate row per block (per
active day of every installation), and deciding which is the install needs every row of the
installation, which is the scan this was to avoid; an installation ID is random, so looking the
candidates up by ID touches every granule. Exact without ingest stamping each event with its install
day, whose correction after an erasure of a shared installation's install event the worker would own.
The same for last seen. Measured instead: the plain index read in the table's order is linear but
cheap, within the budgets at five million installations (below). *If a larger database needs it:*
ingest stamps the install day it already computes (it computes the install ages from it), the view
orders by it, and the erasure worker writes the re-derived installations' rows itself.

**The Overview at once.** Its seven event-store statements run concurrently inside its one slot
(`allFinished`: every statement ends before the slot is released, the first failure then thrown).
The slot (AN-205) bounds how many callers hold a share of the event store; the Overview is one
caller's one answer, so running its statements side by side changes when that share is used, not
how many use it. One statement went: new installations are the retention cohort's members per day
(N = 0, the same `membersSql`). The shares filter the index rows by the week's active
installations outside `indexRecords` (0.15 s against 0.30 s inside it). Sequential after the
rollups: 2.1 s; concurrent: 1.0 s; with a merge of the daily active counts and the windows into
one `GROUPING SETS ((local_day), ())` statement, 0.77 s, each statement with the slot's whole
limits. Together they peaked at about 1.9 GB at both 917,000 and five million installations (the
largest, that merged statement, 0.9 GB).

*The slot's share, divided (the orchestrator's decision, verification of 12d).* Each statement at
the slot's whole limits made one Overview up to seven queries' worth of memory and threads, beyond
the operator's per-query limits (FD-032) and, with three slots busy, the Small host's 3 GB
ceiling. So each statement now gets a seventh of the slot's memory and threads, at least one
thread (`shareOfSlot`), and spills its aggregation to disk past half of it (`withSpill`). Measured
by bisecting `max_memory_usage` on a seed of 16.8 million events over 35 days, 12,000 active
installations a day (about the Small workload's), one thread: the merged statement needed 156 MiB,
over a seventh of the default 768 MiB, where the two statements it merged needed 60 and 56 MiB
(GROUPING SETS computes every count in every set: a window's set for each day, a 60-day set for
the total row), so they are two statements again; the sessions from the rollup 54 MiB; from the
events while an erasure is pending 514 MiB, which spilling answers within a seventh (712,830
sessions either way, 112 ms against 43). The whole Overview then answers identically at the
default 768 MiB, and down to a slot of about 310 MiB (453 MiB while an erasure is pending). The
cost is time: with a thread a statement, its median was 242 ms against 123 ms with the whole
limits each (1,354 against 722 ms while an erasure is pending), so the 1 s budget at the reference
workload, already at risk below, is further from it unless the operator gives a query seven
threads or more (`INLET_ANALYTICS_QUERY_THREADS`). At the reference density, the largest
statement's 0.9 GB was the merged one; split, each half was about 0.55 GB, within a seventh of
8 GB (1.14 GB). The response header's `memory_usage` is not the peak (the events' sessions
statement reported 4 MiB and failed at a 32 MiB limit): peaks here are bisected limits.

**Proof that nothing changed** (`test/integration/analytics-rollups.test.ts`, a randomised database
in America/New_York stored through ingest: 24 device installations over five weeks, sessions with
and without a crash module, a second `app_started` minutes or a day later with another version,
ties in one batch, a session across a local Sunday midnight, `session_crashed` at once, days late or
from a backend, a background `app_started`, a server installation's, one without a session, a crash
naming no session, an ephemeral installation and one with only background events). The rollup and
the events give the same sessions (day, version, crash module, crashed) over three windows with and
without a platform filter; the index gives every column of `installations`; the Overview answers the
same figures, crash-free sessions and shares from the rollups and from the events; all of it again
after every batch is sent twice (replays), after an erasure of a user who shares an installation and
of an installation (the events-based read while pending; the shared installation re-derived),
after retention drops weeks, after the orphan sweep and the name deletion remove an unknown ID's
rows, after the pruning; and the install cohort's sizes per week equal `installations`' install
days. Reading `max` for `min` fails five of the nine for the sessions, and the cohort sizes for the
install members. The Overview suites, piece 8's
cohort reference (D1, D7, D30) and Appendix B.6's cases pass unchanged.

**Measured** as 33.12c did, on the same laptop and seed shape (a ClickHouse of its own, 10 GB, the
API at 4 threads and 8 GB a query): **324 million events over 33 days, 10 million a day**. This
machine was worse than for 12c: another workload kept 27 to 30 GB of its 28 to 31 GB of swap in use
and load averages of 6 to 20 throughout, and with no ingest at all ClickHouse's writes of a few
thousand rows of its own log tables took up to 1.3 s and one merge of 8,000 rows 12.6 s. "Before"
is the build before this piece (git `56fa9df`, built in a scratch worktree) on the same data; the
seed script now sets `session_event` and merges the two new tables, and the harness is unchanged.

| Budgeted read (budget) | Before, idle p50 / p95 | After, idle p50 / p95 | After, during ingest p50 / p95 |
| --- | --- | --- | --- |
| Overview (1,000) | 8,960 / 10,090 | **718 / 918** | 996 / 1,574 |
| Cohort, 12 weekly (2,000) | 776 / 784 | 291 / 303 | 429 / 5,466 |
| Cohort, 12 monthly (3,000) | 805 / 818 | 332 / 344 | 409 / 1,495 |
| Recent installations (1,000) | 466 / 529 | 79 / 93 | 139 / 162 |
| Profile prefix search (1,000) | 83 / 89 | 76 / 81 | 86 / 99 |
| Profile and a page of its events (300) | 122 / 151 | 88 / 110 | 112 / 1,236 |
| Funnel steps, 14 days (3,000) | 945 / 1,039 | 806 / 848 | 1,007 / 2,437 |
| Funnel trend by day, 90 days (10,000) | 2,628 / 2,991 | 2,260 / 2,445 | 3,316 / 10,250 |
| Erasure preview of a user ID (10,000) | 908 / 948 | 826 / 838 | 934 / 1,000 |

The other rows moved with the machine only (trends 169 to 553 ms idle, the live feed 1 to 2 ms);
their reads did not change. **Ingest beside the reads** (15 minutes, the same open loop): all 35,999
batches answered 200, 1,968 events a second accepted, **p50 166 ms, p95 8.6 s**, p99 14.7 s, at most
712 batches in flight; 12c: 4,092 timeouts, p50 823 ms, p95 51 s. **Ingest alone** (10 minutes):
p50 129 ms, p95 5.6 s at 100 ms; p50 206 ms, p95 5.6 s at the default 200 ms, so the shorter wait
is kept and the tail is not it. In `system.query_log` the slow inserts spent their time waiting,
not computing (under a thousandth of their wall time on a CPU), in bursts of a minute during which parts of 200
rows took 1 to 3 s to write whatever the reads did: this machine's swap, which the reference node
must not have. ClickHouse's memory during the run: mean 3.6 GB, max 7.4 GB.

**At five million installations** (4,025,000 older installations added with an event each on a day
40 to 390 days ago, those weeks then dropped as retention would, so the records outlive their events
as a 13-month database's do; 4,945,886 installations, the events unchanged), idle:

| Read (budget) | Before p50 / p95 | After p50 / p95 |
| --- | --- | --- |
| Overview (1,000) | 28,016 / 34,549 | 1,529 / 1,650 |
| Cohort, 12 weekly (2,000) | 2,946 / 3,237 | **895 / 1,100** |
| Cohort, 12 monthly (3,000) | 3,107 / 4,882 | **1,211 / 1,548** |
| Recent installations (1,000) | 16,618 / 17,179 | **225 / 280** |
| Profile prefix search (1,000) | 466 / 695 | 500 / 675 |

(load averages 8 to 16 during both). Cohorts and the recent list are within budget at five million.
**The Overview is not**: about 8 CPU-seconds of statements (the retention cohort 2.4, sessions 2.0,
the active figures 1.9, shares 1.1, the last hour 0.6) spread over this machine's contended cores.

**Storage**: `session_rollup` 42 bytes a row, 9.2 million rows for 33 days, about 1.2 bytes an event
(the 50-byte budget holds it: `events` is 43.9); `installation_index` 63 bytes a row at 917,000
installations, 55 at five million (`installations` 82 and 65).

**Extrapolated to the reference workload** (8 vCPU of its own, 13 months, about five million
installations): cohorts and the recent list as measured at five million, within budget; ingest's
p50 within the 300 ms, its p95 a matter of the host's disk, which this laptop could not show; the
Overview reads 60 days where this seed held 33, so its sessions, active figures and returns roughly
double, and the retention members grow with installations: about 1.5 to 2 s on this laptop, so
**the 1 s budget is likely missed** unless the reference node's eight cores are faster than this
contended laptop by that much. These Overview figures were measured with every statement at the
slot's whole limits; divided since (above), its statements run on a thread each at the reference
host's four threads a query, about twice as long on the small seed, so the budget is further off
still unless the operator sets `INLET_ANALYTICS_QUERY_THREADS` to 7 or more. What it takes, in
order: measure on the reference node (`scripts/analytics-load.mjs`, unchanged); if still over, an install day stamped at ingest (above)
makes the members a range read, and the retention returns can be limited to days 1, 7 and 30; or
the owner amends the budget (below).

**PRD amendments for the orchestrator** (not applied here):

- **AN-038** should read: "(Withdrawn September 26, 2026: sessions, sessions per app version and
  crash-free sessions are computed from the `app_started` and `session_crashed` events of the
  storage window (AN-043, AN-152), so no session record is kept; an internal rollup of those events
  may be (AN-035).)"
- **9.5**, only if the reference node also misses it: the Overview row "1 s" becomes "2 s", with the
  note "the Overview's figures are several statements over 60 days and every installation installed
  in them".

## 34. Release 9: how it was built

Section 32 is the design written with the PRD, before any code; this section records what
building Remote Config decided and found, piece by piece (`docs/plans/remote-config-release-9.md`).
Where it departs from 32 or from the PRD, it says so, and the report of the piece lists the
amendment it proposes.

### 34.1 The template contract and the evaluator (piece 1, September 27, 2026)

**Where the code lives.** Five modules of `@inlet/shared`:

- `config-core.ts` (subpath `@inlet/shared/config-core`): the bounds, the SDK's defaults and the
  answer's type, importing nothing, for the SDK's config entry. Bundled and minified with every
  constant it exports, it is 665 bytes gzipped (esbuild, `gzip -9`, measured at review). Its platform list is written out rather than
  imported from `analytics-core.ts`, whose SHA-256 table no bundler can drop (an import brought the
  bundle to 2.1 KB); a unit test keeps the two lists equal.
- `config.ts`: the model, the Zod shape, the attribute and operator tables, normalisation, canonical
  JSON, and the save and publish checks that need no JSON Schema validator. Browser-safe, re-exported
  by the barrel, so the web editor shows problems as the draft is edited.
- `config-evaluate.ts`: the lenient context, version comparison, buckets, the compiled template with
  its explanations, and the ETag. Browser-safe and in the barrel, so a later local evaluation (PRD
  section 14) can reuse it unchanged.
- `config-template.ts`: equality, difference, change summary, warnings, defaults export, erasure.
- `config-check.ts` (subpath `@inlet/shared/config-check`, **not** in the barrel): `ajv` and the two
  entry points every route uses, `checkConfigSave` and `checkConfigPublish`. `ajv` 8.20.0 is a
  direct dependency of `@inlet/shared`. A unit test fails if the barrel or a browser-safe module
  imports it. Rejected: `ajv` in `@inlet/api` alone (the MCP server and the CLI checks would have to
  reach into the API), and the whole check in the barrel (the web bundle would carry Ajv and its code generator).

**The Zod schema is the shape; the rules are code.** The template schema leaves every value and
schema `unknown`, so Zod never walks a value nested 50,000 levels deep into a stack overflow; the
checks walk values with a depth bound and only then serialize the template to measure it. Problems
are `ErrorDetail`s with a dotted `path` and, where they apply, `parameter`, `condition`, `variant`,
`valuePath` (the JSON Pointer inside a value that failed its schema) and `heaviest` (RC-016), so the
editor can show each beside what it concerns. Rejected: refinements on the Zod schema, which would
report type problems of values without naming their parameter.

**Condition IDs.** A template accepts `^cnd_[0-9a-z]{1,32}$`, a superset of what
`newId('configCondition')` draws, so an agent may name a condition by hand (RC-020); the server
draws new ones with `newConditionId`. Rejected: exactly `newId`'s twelve characters from its
32-letter alphabet, which would refuse `cnd_beta1` for no benefit. Salts: 16 characters from
`[A-Za-z0-9]`, drawn by `newConditionSalt` from `randomBytes`.

**Weights are integers from 0 to 10,000, summing to 10,000**, at save and at publish. A variant of
weight 0 has an empty range and receives no unit (B.3's ranges are cumulative, so it moves no
boundary): a team ends a split by moving every unit to one variant and keeps the other variants'
values, instead of deleting them. The sum of 10,000 leaves at least one variant positive; publishing
refuses any other sum. Percentages are integers from 0 to 10,000 (0 is a rollout switched off).
(Changed at review: the build first refused a weight under 1 at publish; the orchestrator decided 0
is allowed, which RC-022's text already permits.)

**Experiment keys.** RC-022's pattern admits `__proto__`, `constructor` and `prototype`, which a save
refuses (`invalid_experiment_key`), with the helper and for the reason of UX Analytics section 9.1:
an answer's `experiments` is an object, where `__proto__` would be dropped silently, and RC-129
attaches the experiments to analytics events, which refuse those keys, so every event of an
installation in the split would be lost. A variant key may be any of them: it is a value, never a key.

**Operators.** The table of section 9.2 as data (`CONFIG_OPERATOR_FAMILIES`, `operatorsFor`).
Decisions the table left open: on a custom attribute `equals` takes a string or a boolean and
`notEquals` a string only, as the Boolean family lists `equals` alone; a list on a custom attribute
holds strings, numbers or booleans, all of one type, and a built-in attribute's list holds strings;
`notIn []` on a custom attribute holds for any value, and on a built-in for any string; `appBuild`'s
number operators take a whole number and hold only when the build is 1 to 15 decimal digits. A rule
value on `platform`, `country`, `locale`, `language` or `installationId` that cannot be normalised
(`andriod`, `FRA`, a string that is not a UUID) is refused at save: it could never match. A
percentage rule without a unit is saved with `installation`, so equality never depends on its absence.

**Time.** `before X` holds while the clock is earlier than X; `after X` from X on, inclusive, so the
two never both hold and a scheduled start begins exactly at its instant.

**JSON Schema.** One `Ajv2020` instance, `strict: false` (an unknown keyword is an annotation, as
2020-12 says, instead of Ajv's strict-mode error), `validateFormats: false` (`format` asserts
nothing), no `loadSchema`. Before Ajv sees a schema, a walk that knows which keywords hold schemas,
maps of schemas or data refuses: `pattern` and `patternProperties` wherever they are keywords (a
property *named* `pattern` is allowed), a `$ref`, `$dynamicRef` or `$recursiveRef` not beginning with
`#`, a `$schema` other than 2020-12, more than 16 KiB, more than 64 levels (not a PRD bound; it keeps
the walks and Ajv's compile off a deep stack), and **`$id` anywhere**. The last is not in RC-015:
Ajv registers every nested `$id` in a reference table shared by all schemas and never removes it,
so each save of a schema with an `$id` would grow memory and two schemas with the same `$id` would
refuse each other. `$anchor` and `$defs` name subschemas instead.

**A local reference must land on a subschema** (`schema_ref_not_schema`, found at review). Ajv follows
a JSON Pointer anywhere in the document, so `{"default": {"pattern": "^(a+)+$"}, "$ref": "#/default"}`
had it compile and run a Creator's expression that the walk skipped as data (one second per publish
for 28 characters, hours for 40), and `"$ref": "#/properties"` had it read a map of property names as
keywords, one of them `patternProperties`. The walk now resolves each `#/…` pointer as Ajv does
(percent-decoded, `~1` and `~0`) and refuses one that passes through `const`, `enum`, `default`,
`examples` or the other data keywords, ends on a map of names or a list, or does not resolve. `#` and
anchors are unchanged: Ajv registers anchors on subschemas only. Ajv compiles with
`code: {optimize: false}`, its documented setting when compiling costs more than validating: every
save compiles and a publish validates a few values; it compiles 2.6 times faster.

**What a schema failure names.** `valuePath` is Ajv's `instancePath`, and for a missing property
(`required`, `dependentRequired`) the property's own path: a value lacking `headline` fails at
`/headline`, which is what section 12's criterion asks the error to name.

**Ajv's cache.** Ajv 8 caches compiled schemas in a `Map` keyed by the schema *object* (its
`_cache`, and its migration notes say so), so a schema parsed afresh from every save body would be
compiled again and kept for ever. Each schema is removed from Ajv with `removeSchema` as soon as it is
compiled, and the compiled function kept in a map of at most 1,000 entries keyed by the schema's
canonical text, oldest out first. With `$id` refused, every root registers under Ajv's one empty
base URI, which the next compile replaces. A unit test checks 2,000 distinct schemas and 2,000 fresh copies of one
schema, and fails if Ajv's cache grows. Rejected: a fresh Ajv per compile (each compiles the 2020-12 meta-schemas
again, milliseconds per schema, 500 per publish at the bounds), and relying on the object key (a leak).

**Context leniency.** Every field optional, an unknown one ignored silently, a known one out of
bounds absent and reported as `{path, code}` with the codes `invalid`, `placeholder_user_id` and
`too_many_attributes`. A `null` is absence, silently, as analytics reads it. A string field must
hold at least one character. **An invalid attribute drops only itself**, and valid attributes past
the twentieth are dropped one by one, each reported; rejected: dropping the whole map, which would
cost every attribute for one mistaken one.

**Canonical JSON and equality.** `canonicalJson` sorts object keys recursively and keeps array order.
`templatesEqual` compares parameters as a set keyed by key and, inside a parameter, its conditional
values as a set (evaluation takes them in the conditions' order, never their listed order);
conditions compare as an ordered list. So reordering parameters publishes nothing (RC-052) and
reordering conditions is a change, reported by `diffTemplates` as reordered only. The ETag hashes
the canonical values, experiments and the *sorted* live keys, so a parameter reorder never changes it.

**The compiled template.** `compileTemplate` runs once per version: rules become closures, lists
`Set`s, versions pre-parsed, each parameter's conditional values sorted by priority. `evaluate`
returns the outcome vector as a string of one character per condition (`-` false, `t` a true match
condition, a digit the variant a split assigned), the key the answer cache of piece 5 uses with the
version; `resolve(vector)` builds values and experiments. `explain` runs the same functions with a
record of reasons, so a preview of the active version gives exactly what a fetch gives. A draft
compiles as it stands: a match condition without rules and a split whose weights do not sum to
10,000 are false and reported, and a conditional value naming a missing condition or variant, or a
second one for the same slot, is skipped and reported, using the same codes as the publish check.

**SHA-256, measured.** The pure `sha256` of `text.ts` keeps the module browser-safe. Measured on
this laptop (Apple Silicon, Node 22): 1.4 µs a bucket, against 0.43 µs for `node:crypto`. A template
of 100 conditions each with a version rule and a percentage rule, 500 parameters: `evaluate` 169 µs a
fetch on average, p95 204 µs; with `resolve` of 500 parameters, 190 µs. At 2,000 fetches a second
that is a third of one core, and the p95 is 50 times under the 10 ms budget, with a template far
heavier than a fleet's. Rejected for now: injecting `node:crypto` on the server, which would halve
the figure but add a second code path whose buckets must be proven identical; the seam is one
function if the load test of piece 11 asks for it.

**Publishing at the bounds.** 500 parameters each with its own schema, 100 conditions of 10 rules,
100 lists of 1,000 values, 5 splits of 5 variants, 0.9 MB serialized: `checkConfigPublish` takes 73 ms
(the budget is 2 seconds). A template with 1,000-value lists in every rule of every condition cannot
exist: it would pass 2 MiB, which the save refuses first. The heaviest compile 2 MiB can carry is
about 128 distinct schemas of 16 KiB: 1.2 to 1.3 seconds cold (2.6 before `optimize: false`), measured
by a unit test.

**The schema phase of a publish runs in a worker thread, under two seconds** (decided at review by the
orchestrator). Compiling is bounded, validating is not: a schema whose `anyOf` branches recurse
(`{"anyOf": [{"items": {"$ref": "#"}}, {"items": {"$ref": "#"}}]}`) validates a value nested n levels in
2ⁿ steps, 0.9 seconds at 20 levels, and values may nest 32; no regular expression is involved, so the
pattern ban does not catch it, and on one API instance it would stop every fetch. `checkConfigPublish`
is therefore async. It runs the checks of a save that need no Ajv on the main thread, then sends each
json parameter with a schema to one persistent worker (`config-check-worker.ts`, found with
`new URL(…, import.meta.url)` next to the compiled module, so the API's `tsx`, Vitest and `node` all
load it from `@inlet/shared`'s `dist`). The worker checks each schema as a schema, then every default
and conditional value against it, posting the index of each parameter before it starts. Past
`SCHEMA_CHECK_TIMEOUT_MS` (2,000) for the whole template, the main thread terminates it and refuses
with `schema_too_slow` naming that parameter at `parameters.<i>.schema` (the dotted form every
problem's path uses); the next publish starts a new worker. Jobs are queued, so each has its whole
limit; the worker is referenced only while a job runs, so it never keeps a process alive. A worker
that cannot start falls back to validating on the main thread, never to skipping, with a Node
warning `INLET_CONFIG_SCHEMA_WORKER`; one that fails after starting refuses with
`schema_check_failed`. `checkConfigSave` stays synchronous on the main thread: it compiles, which is
bounded. Measured: a worker starts in about 50 ms, a warm publish of one schema takes 0.7 ms, and the
exponential schema is refused at 2,002 to 2,005 ms while a 50 ms timer on the main thread keeps firing.
Rejected: a static cost analysis of schemas (which combinations of `anyOf`, `oneOf`, `not`, `if` and
references explode is hard to state and easy to get wrong); refusing recursive references (acyclic ones
explode too, `$defs` a0 to a40 each an `anyOf` of two references to the next); `vm` with a timeout (it
interrupts only code compiled in its context, so Ajv would have to be loaded and every schema compiled
there, and `vm` is no isolation); a worker per publish (50 ms each and no compiled cache across
publishes). A heavy but legitimate template compiles in the worker inside the same two seconds
(1.2 seconds at the bounds on this laptop), so a much slower machine could refuse one: the limit is
the constant to raise if piece 11 measures that.

**The defaults export.** One `export type ConfigDefaults` and one `export const configDefaults`, json
parameters typed by an `InletJson` type declared in the same text (only when a json parameter
exists), keys quoted with `JSON.stringify` when they are not identifiers, descriptions as doc comments
with `*/` escaped. A key named `__proto__` inside a json value is written `["__proto__"]:`, because a
literal `"__proto__":` sets the object's prototype instead of a key. A unit test compiles the text
with the repository's TypeScript compiler, and another evaluates the object literal and finds every key.

**A refused rule value is never serialized.** A rule value that nests (a list of lists 200,000 deep,
which `JSON.parse` accepts) is refused, and the draft's 2 MiB measure is skipped, as for a value too
deep, so the save answers its problems instead of overflowing the stack (found at review).

### 34.2 Config databases (piece 2, September 27, 2026)

**Every table of the release in one migration.** `0008_remote_config.sql` creates
`config_databases`, `config_drafts`, `config_versions`, `config_activity`, `config_reach` and
`config_database_memberships`, adds `invitations.config_database_id` and
`notification_deliveries.config_activity_id` (cascade), and the delivery kinds
`config_published`, `config_rolled_back` and `config_unpublished`, so pieces 3 to 6 add routes,
not tables. `config_versions` and `config_reach` key on their unique columns (a composite primary
key is the uniqueness PRD 9.3 asks for and the index their reads need: versions by database,
reach by database and period); `config_activity` has an identity ID, as `analytics_incidents`
and `erasures` do, since it is internal and only the delivery queue refers to it, and an index on
`(database, created_at desc, id desc)` for the history newest first. The reach row has no ID:
the worker upserts on its key. Rejected: a prefixed public ID for activity entries, which the
PRD does not expose and which would have needed a prefix in piece 1's `ids.ts`; a daily-pass
index on `period_start` alone, since a database's rows number in the low thousands.

**"A user or a credential" is two columns, no foreign key, and a check.** As `erasures` records
its actor: `updated_by_user_id`/`updated_by_credential_id` on the draft, `published_by_*` on a
version, `actor_*` on activity, each pair under `CHECK (num_nonnulls(…) = 1)`. No foreign key,
so a version's publisher survives a deleted account or a revoked key: a history that loses
its authors cannot explain what a client received (RC-004). Rejected: `set null` foreign keys
as `form_versions.published_by` has, which erase who published after a revocation and would
break the check; one polymorphic `actor` text column, which a reader would have to parse by
prefix.

**The draft is created with its database, not lazily.** Creation inserts the database and its
draft (`{parameters: [], conditions: []}`, revision 0, the creator as actor) in one
transaction, under the project row's key-share lock, as analytics creation does, so a creation
racing its project's deletion answers 404. Every later read and per-part change (piece 3) then
finds a row to `SELECT … FOR UPDATE` and never has to insert under a race. Rejected: the lazy
creation forms use, which would make every piece-3 write an upsert.

**The refresh interval is stored as set and read clamped.** Like crash retention (29.6) and
analytics storage (33.2): a read reports, and the fetch of piece 5 will use,
`effectiveRefreshInterval`, the stored value at the operator's current bounds, without a
rewrite. A change outside the bounds in force is `400 setting_out_of_bounds` (the PRD's code,
not analytics' `storage_setting_out_of_bounds`), with `details[0].path` =
`refreshIntervalMinutes` and a message naming the bounds; a read also returns
`refreshIntervalBounds`, so the interface and an agent show them without guessing. The body's
field names are `refreshIntervalMinutes` and `deriveCountry`; the column stays
`country_derivation`, as analytics names it. A change applies to fetches answered afterwards
and touches no version (RC-002). Hard limits: 1 minute to 10,080 (a week) for the three
refresh variables, checked MIN ≤ DEFAULT ≤ MAX at startup; below a minute every installation
becomes a steady load, and beyond a week a non-live kill switch waits days. Fetch limits: per
key from 1,000 (to 100 million per 5 minutes, a billion per hour), per installation from 5 (a
launch, a context change and a retry must fit), per address from 60, as analytics ingest has.
They are named `INLET_LIMIT_CONFIG_PER_*`, as every rate limit is `INLET_LIMIT_<TYPE>_*` and every
setting's bounds `INLET_<TYPE>_<SETTING>_*` (renamed at review from `INLET_CONFIG_FETCH_PER_*`).
Their defaults are section 14's, and the refresh defaults come from `CONFIG_DEFAULTS` in piece
1's contract, so the SDK and the server share one figure.

**Roles.** Rename needs Creator, as for every type; the delivery settings, the deletion impact
and deletion need a database or project Admin (7.3); a PATCH carrying both a name and a
delivery setting needs Admin. `requireClientConfigDatabase` answers
`config_database_inaccessible` for an unknown and a foreign database alike, for piece 5.

**The deletion impact counts versions and two parameter figures.** `versions` (rollbacks
included), `draftParameters` and `activeParameters` (null with nothing published), since the
two differ as soon as the draft has unpublished changes and either alone would mislead.
`exportPath` names `GET /v1/config-databases/{id}/export/history`, the history export of RC-064
that piece 4 builds, and the interface links it; `notice` says it holds every version and not
the reach counts, the memberships or the notification settings. Rejected: counting conditions
too, which FD-008's "in the type's own units" and RC-003 do not ask for.

**Deletion echoes the name where the other types echo it.** The HTTP `DELETE` takes no
confirmation, as for feedback, crash and analytics databases; the interface's dialog and the
MCP tool `delete_config_database` demand the exact name and answer `confirmation_mismatch`
otherwise (FD-022). Notification settings and queued deliveries go through
`deleteNotificationRows`, and `deleteProject`'s union names `config_databases`.

**The Slack test message is a sample publish.** A `cfg_` test posts "<name>: version 1
published by Inlet. This is a test; nothing was published." with "Open in Inlet" linking to
History, never the feedback sample with its example answer. Piece 4 writes the real renderer
(8.2) and may replace it. `contentLevel` is stored and never read, as for crash and analytics.

**Found on the way: the MCP Slack test tool only worked for feedback databases.**
`send_slack_test_message` read the name it confirms from `/v1/feedback-databases/{id}`
whatever the prefix, so a crash or analytics database ID failed with
`feedback_database_not_found`. It now reads `databasePath(id)`, which fixes all three types.

**The page.** `apps/web/src/pages/config-database.tsx` has the analytics page's `TABS` shape,
`{value, label, panels[]}` driven by `?tab=&panel=`, with the Settings group only (General,
Delivery, Notifications, Access); pieces 7 and 8 add Parameters, History and Integrate as one
entry each, before Settings, and the page then opens on the first. No placeholder tabs.
Controls a role may not use are disabled (rename for a Viewer, the delivery settings for anyone
below Admin) or hidden (deletion below Admin). The refresh interval input carries no `min` or
`max` attributes, so the server's refusal, which names the bounds, is what a person sees.

### 34.3 Draft editing (piece 3, September 27, 2026)

**One write path, under the row lock.** Every change of the draft (whole replacement,
import, the five per-part changes and Reshuffle) goes through `changeDraft` in
`services/config-draft.ts`: one transaction that locks the draft row (`select … for
update`), builds the whole candidate template from the locked one, runs `checkConfigSave` on
it and writes the checked, normalised template with `revision + 1` and the actor. So two
per-part changes serialise on the row and both survive (tested with ten concurrent writers
from a session and a key), bounds and duplicates hold across the whole draft whatever part
changed, and a refused change leaves the revision where it was. The whole replacement takes
the same lock, only to read the stored salts. Rejected: JSONB path updates
(`jsonb_set`) per part, which would skip the whole-draft checks; optimistic retries on the
revision, which a lock makes unnecessary for writes this rare.

**Bodies are `unknown` to Zod; the save checks judge them.** The template, a parameter, a
condition and an import are declared `z.unknown()` in the route schemas (with a description
naming the `ConfigTemplate` component), so every problem with a template, including its
shape, answers `config_template_invalid` with the path the save check gives, never Fastify's
`validation_failed`: an import of a file that is not a template is RC-062's code. The
envelope keeps Zod (`expectedRevision`, `order`, the export's query). The shared error
schema's `details` gained the optional `parameter`, `condition`, `variant`, `valuePath` and
`heaviest` of a `ConfigProblem`; before, the response serializer stripped them.

**Salts and IDs.** Before the save check sees a whole template, every condition gets an ID
(a server one when absent) and a salt: the stored salt of the same ID, else a fresh one,
whatever the body carries (RC-020). Import alone keeps a salt it carries (RC-062), and draws
one when absent. `PUT …/conditions/{id}` keeps the stored salt, or draws one for a new
condition, and appends a new one at the lowest priority.

**Choices the brief left open.** A parameter body whose `key` differs from the path is
refused (`key_mismatch`, and `id_mismatch` for a condition): a rename is a delete and a
create, which the editor does in two calls; treating it as a rename would have to decide
what a rename onto an existing key means. The parameters a condition's deletion affects
are listed before deleting by the draft read's `conditionUsage` (per condition, the
parameters holding a value under it), which also marks the unused conditions of RC-029, so
no `dryRun` flag was added. `PUT /draft` takes an optional `expectedRevision`
(`stale_draft_revision`), and stays last-write-wins without it. `POST /draft/validate` takes
no body: validating an unsaved template is what the editor's browser-safe checks do.

**The read's state is cached per revision.** `checkConfigPublish` validates every json value
against its schema, bounded in time but not free, so the draft read never reruns it: the
problems, the RC-017 warnings, `differsFromActive`, `changes` and `conditionUsage` are
computed once per `(revision, active version)` and kept in a 1,000-entry `Lru` with one
entry per database, the latest (the promise is kept, so concurrent reads of a new revision
compute it once; a failure is not kept). A revision's template never changes and versions
are immutable, so the key is exact: a publish, rollback or unpublish changes the active
version number and needs no call; a change that would rewrite a draft or a version without
a new revision or number (the erasure of piece 6) calls `forgetDraftStates(databaseId)`.
Rejected: one entry per `(database, revision, active version)`, the first build, where an
editing session's hundreds of revisions pushed every other database's state out and held
a problem list each (up to tens of thousands of schema mismatches for a crafted draft).
`changes` counts diff entries (parameters and conditions added, changed or removed) plus one
for a reorder; `differsFromActive` is `templatesEqual` against the active version, and true
for a non-empty draft when nothing is published.

**Answers.** The read, the whole replacement and import answer the template and its state;
a per-part change answers the state without the template, plus the `parameter` or
`condition` as stored (the client learns the salt) or `affectedParameters`, so a change on a
draft at its bounds does not send 2 MiB back. The actor is `{kind: "user" | "key", id,
name}`, the name a user's display name or a key's label, null once gone.

**Exports.** `GET /export?source&format` is built whole: `source` is `draft`, `active` or a
number, and the version lookup reads `config_versions` already, so piece 4 has nothing to
fill in; with nothing published `active` and any number answer `config_version_not_found`.
`json` is the export (`format: 1`); `defaults` the JSON defaults; `ts` the TypeScript as
`text/plain` (browsers show and save it; `application/typescript` is not registered), each
with a `Content-Disposition` filename (`inlet-cfg_…-draft.json`, `…-v3-defaults.ts`). The
test type-checks the TypeScript export with the repository's own `tsc --strict`; TypeScript 7
has no JavaScript compiler API, so it runs the binary.

**Body limits.** The routes that carry a template or a part of one accept 2 MiB plus 256 KiB
of envelope, above the API's 1 MiB default; the save check still measures the template
against its 2 MiB, as stored. The template export is indented, and compact when indenting
would take it past that limit (an indented template of 1.3 MiB with long `in` lists is
2.6 MiB), so every export imports as downloaded. Rejected: a limit wide enough for any
indentation, which no small multiple of the template bound is (every level of a value
nested 32 deep adds two spaces to each of its lines), for a body parsed before authentication; and always
compact, which gives up a readable file for the common case.

**Measured.** A per-part change on a draft of 500 json parameters with schemas and 100
conditions, the publish check of the new revision included, answers in 12 to 17 ms (median
of five, integration test on the development machine).

**Review (piece 3 verification, September 27, 2026).** The tester found and fixed, each with a
test that failed first: a parameter key of 101 to 128 characters could not be set or deleted
per part (the router's `maxParamLength` of 100 answered 414 before the route; now
`routerOptions.maxParamLength` in `app.ts`, 256 then and 8,192 since the tokens of 37.10); the 2 MiB bound was measured on the body
as sent rather than on the template as stored, so a draft accepted just under it was stored
over it, and then every per-part change, the import of its own export and its publish were
refused `template_too_large` (now `checkTemplateForSave` measures its normalised output, in
`@inlet/shared`); an export of a template of 1.3 MiB or more was indented past the import's
limit and answered 413 (now compact when it would be); and the state cache is kept per
database, as above. Checked and kept: a `schema_too_slow` schema appears as a read's problem
after the worker's two seconds, once per revision, while other requests are answered; a
reorder that missed a condition created meanwhile is refused and loses nothing; two deletes of
one condition answer 200 and 404; database roles override project roles both ways.

### 34.9 The config SDK core, browser and Node (piece 9, September 27, 2026)

Numbered after its piece, as 33.11a was; renumber when the pieces before it are committed. The
seams are in `docs/plans/remote-config-release-9.md` under "From piece 9".

**One client class, runtimes as adapters.** `ConfigClient` (`packages/sdk/src/config/client.ts`)
holds activation, refresh, transport and storage; an adapter (`ConfigAdapter`) supplies a
synchronous storage (and a promise when it must be read first), the context, the mode, whether
tabs share the storage, Web Locks, the initial foreground state and a `lifecycle` hook that wires
the runtime's events to `foreground()`, `background()` and `storageChanged()`. The browser and
Node entries are thirty lines each, and the Electron and React Native entries of piece 10 are two
more adapters. The read methods live in a base class, `ConfigReader`, which is also the Node
snapshot, so a snapshot reads exactly as the client does.

**The shared identity is joined, never created, by the config module.** The browser entry has
8 KB compressed; the `Identity` class and the SHA-256 it needs (session IDs, derived session IDs)
are 3 KB of it. The config module needs only the user ID, `analyticsEnabled` and the attached
installation ID, fields every version has. So it reads the identity another module created, and
when none exists it holds `globalThis[Symbol.for('inlet-sdk.identity')]` open with an accessor:
the identity the next module creates (`holder[slot] = new Identity()`, what 0.2.x and this version
both write) lands there, takes the user ID set so far, and is watched from then on. Rejected:
creating a plain object in the slot, which this version's `sharedIdentity()` would upgrade in place
but a 0.2.x crash module would call `sessionId()` on and throw; and importing `sharedIdentity()`,
which puts the entry at 10.5 KB.

**A change of user is watched through an accessor.** Every module sets `identity.userId`
directly, the published 0.2.x crash module included, so no method can observe it. `watchUserId`
(`src/identity-keys.ts`) turns the identity's `userId` into an accessor the first time something
watches it; the watchers live under `Symbol.for('inlet-sdk.identity.user-watchers')` on the
identity, so two copies of the package share them. Writing the same value is no change. Rejected:
polling the field before each fetch (a change of user must fetch within a second, and discard the
staged answer at once).

**`identity-keys.ts`.** `IDENTITY_KEYS`, `IdentityStorage`, `MemoryIdentityStorage` and
`watchUserId` moved out of `identity.ts`, which re-exports them, because `identity.ts` imports
`crash-core`, whose SHA-256 table esbuild keeps as a side effect. The config module has its own
twelve-line `uuidV4` for the same reason; it uses `crypto.getRandomValues` or an injected source,
and `Math.random` only where neither exists. Size: **7.8 KB** minified and gzipped (7,997 bytes after the review's fixes; 7,760 before),
limit 8 KB, measured by `browserSize()` in `build-checks.mjs`, which `test/build-checks.test.ts`
now runs on the entry.

**One storage key per database and deployment**, `config:<database ID>:<FNV-1a of the base URL
in base 36>` (`inlet-sdk:config:cfg_…:1x2y3z` in `localStorage`, `config_cfg_…_1x2y3z.json` on
disk), holding `{v: 1, fetchedAt, interval, active, staged}`: each answer with its version,
values, experiments, live keys, ETag, fetch time, and the app version, build and user ID it was
fetched for. `fetchedAt` is the last successful fetch of any tab of the origin, which is what
RC-123's "no tab fetched within the interval" reads. One key rather than one per answer, so that a
tab's `storage` event carries one consistent record. Where a write does not read back (a full or
refused storage), `debug` says the answers stay in memory.

**Activation.** At a launch the client activates the stored staged answer, else the active one,
the first that was fetched for this app version and build (and user ID, when one is set at
`init`); the staged one then becomes the stored active one. An answer arriving is activated whole
when activation is `immediate`, after a change of user, when its version is null, or when it is
the launch's first and nothing was read; otherwise the parameters live in the active answer or in
the new one are copied into the active values (a removal deletes), and if that leaves nothing
different the whole answer is activated, else it is staged. A read is any read method;
`getInstallationId()` and `ready()` are not. An answer for a user who changed while it was in
flight is dropped. A not-modified answer rebinds the held answer to the current user.

**`ready()` settles once per launch** — true when the launch's first answer (or a not-modified
answer, or another tab's answer within the interval) left nothing staged, false when that first
answer was staged, the first fetch failed, `/v1/health` lacks `config`, or the timeout passed.
A later success does not turn a false into a true for later callers. Server mode resolves false:
it never fetches by itself.

**Browser tabs.** The launch's and the timer's fetch run under
`navigator.locks.request('inlet-sdk.config.fetch:<key>')` and, inside it, skip the request when
the stored `fetchedAt` is within the interval and the stored answer is bound to this tab's app
version, build and user, taking that answer instead and counting the next wait from its fetch.
A timer skips only within 90% of the interval, its jitter's low end: at the full interval, a
wait drawn under it would find the tab's own last fetch and skip it, doubling the interval; `refresh()` and a
change of context always fetch. Every tab takes a stored answer whose ETag it does not hold, bound
to its app and user, through the `storage` event, as a later answer. Without Web Locks tabs loaded
together may each fetch; a tab loaded after one fetched does not.

**Refresh and transport.** Timers are `setTimeout`, unref'd, cleared by `close()`. The interval is
`max(floor, server)` or `max(floor, 60 min)` before the server answered (the server's is persisted,
so a launch knows it), each wait varied by ±10%. A transport failure (network, timeout, 5xx, a
failed health probe) retries after `min(interval, 10 s × 2^(n−1))` × 0.5 to 1 — so from 5 seconds,
never past the next refresh. A `429` pauses the fetch route for `Retry-After` (60 s without one) ×
1 to 1.1, and the retry is scheduled for the end of the pause. `401`/`403` report `refused`, `404`
`not-found`, and stop refreshing until the next launch. Another 4xx reports `refused` without
stopping. The health probe is the shared `capabilities()`; without `config` it is asked again
after ten minutes (the analytics module's period) or at the next launch.

**Node server mode.** `evaluate(context)` builds the body (platform `server` unless named,
`deriveCountry: false`, the init app unless the context names one), keys the cache by the body's
canonical JSON (sorted keys, `canonical()` in `client.ts`, which also compares answer values), keeps at most 1,000 entries in a `Map` used as an LRU, joins a fetch
in flight for the same context, refreshes an expired entry with its ETag, and returns a
`ConfigReader`. A failure returns the last answer for the context, else the defaults. The client's
own reads stay on the defaults unless the integrator calls `refresh()`.

**Bounds.** `setUserId` truncates past 128 characters, as the crash and analytics modules'
setters do, rather than dropping, so that the three modules keep agreeing on the shared user ID
(the server treats longer ones as absent). A user ID set elsewhere and longer than 128 is not
sent. `setAttributes` drops what the server would treat as absent (key pattern, value type and
length, the 21st attribute) and says so through `debug`.

**Version.** `inlet-sdk` is 0.4.0 in `package.json` and every `SDK_VERSION`; `versionsAgree()`
checks the config client too. Not published.

**Review (piece 9 verification, September 27, 2026).** The tester found and fixed, each with a
test that failed first: a browser tab's periodic refresh skipped about half its turns (the timer
found its own fetch within the interval), now as above; a page of a new app version took an old
version's tab's answer as "fetched within the interval" and ran on its defaults for up to an
interval, now it fetches; values were compared by `JSON.stringify`, so a reordered object read as
a change and an answer equal to the active values was staged, now by `canonical()`; a live value
applied from a staged answer reported the older answer's version and fetch time in `getDetails`,
now each such value records its own (`StoredAnswer.from`, key → `[version, fetchedAt]`); an
answer dropped because the user changed while it was in flight left a `refresh()` that joined
it resolving before the new user's values, so the new user's fetch now follows at once, inside
the same flight; with an asynchronous `store`, `getInstallationId()` before the store was read
created an ID that replaced the stored one, `setInstallationIdEnabled(false)` then deleted
nothing, and the cached answer activated silently — now no ID is created before the read, the
deletion waits for it, and the activation is reported through `onUpdate`; a `refreshIntervalMinutes`
that is not a number (an unset environment variable) fetched every millisecond, now it is the
floor; and a timer past 2^31 − 1 ms, which every runtime fires at once, is clamped, so a long
`Retry-After` cannot spin. The identity join was proven against the published 0.2.0 crash and
0.3.0 analytics bundles in both orders; it stands.

### 34.10 The config SDK for Electron and React Native, and experiments (piece 10, September 27, 2026)

Numbered after its piece, as 34.9 is. The seams are in `docs/plans/remote-config-release-9.md`
under "From piece 10".

**The adapters are subclasses, so the browser entry pays nothing for them.** Piece 9 left three
hooks to add: `markRead`, `relaunch` and one on activation. Each would have cost the 8 KB browser
entry bytes it does not use, so the shared client only turned `swap`, `emit`, `staged`, `answered`,
`started`, `launched`, `settleReady` and `healthRetryAt` from private to protected (TypeScript
only, no bytes), and the entries subclass it: `ElectronConfigClient` adds `markRead()`, `state()`
and overrides `swap` and `emit` to push to windows; `ReactNativeConfigClient` adds `relaunch()`.
Rejected: public hooks on `ConfigClient`, which the browser entry would carry; and a listener
list for activations, a second mechanism for what an override does.

**Electron: main pushes state, renderers send requests.** One channel each way:
`inlet:config` (renderer to main: `hello`, `read`, `activate` and `refresh` with a request number,
`setUserId`, `setAttributes`) and `inlet:config:state` (main to windows: `{ active, fresh, ready,
installationId, update? }` at every activation and staging and in answer to `hello`; `{ reply,
result }` to a request). The renderer is a `ConfigReader` over the last answer pushed, so its
reads are the main client's, byte for byte; its `activate()` and `refresh()` return promises,
resolved by main's reply (at once, with `[]` or `false`, when there is no bridge). Its first read
becomes a `read` message through an accessor over the reader's `readAny` field, so the shared
reader has no hook for it. Main answers a renderer's `setUserId` and `setAttributes` unless
installed with `acceptRendererIdentity: false`, reading only a string or null for the one and a
plain object (at most 40 entries, each bounded by `setAttributes`) for the other. Rejected:
`ipcRenderer.invoke`/`ipcMain.handle`, which the preload bridge of the other modules does not
expose, and a renderer that fetches on its own, which RC-125 forbids. The Electron main's context
is now one function, `electronMainContext` (`src/electron-main.ts`), shared with the analytics
entry.

**React Native: a relaunch reruns the launch in memory.** A return to `active` after at least 30
minutes in `background` calls `relaunch()`: the staged answer is activated (it is in memory, bound
to this app and user since a change of user discards it), the launch's flags start again — nothing
read, no answer, not fresh, a refused fetch tried again, the health probe asked again, a new
`ready()` promise — and the launch fetches. `inactive` (iOS's transition) is neither. A shorter
return is `foreground()`, which fetches only when the last success is older than the interval. The
store is the analytics module's identity shape (`ReactNativeStore` with the `inlet-sdk:` prefix),
so `inlet-sdk:installation-id` is one key for both modules. The 1 MB budget wraps the adapter's
storage: a record past it (less 1 KB kept for the ID) is written without `active`, then without
`staged`; the client keeps both in memory for the launch. Rejected: a byte count across every key
of the store, which the module cannot see into.

**RC-129 lives in the analytics client.** The config browser entry had 195 bytes left; setting,
clearing, remembering and reporting experiments costs more than that. So the config client's
`swap` only publishes `[experiments, debug]` on `globalThis[Symbol.for('inlet-sdk.config.experiments')]`
and calls `syncConfigExperiments?.()` on the analytics client in its slot (49 bytes compressed;
the entry was at 8,046 of 8,192, 8,045 after the review). The analytics client runs the same function at every enable,
which is how "an analytics client enabled later" receives them, with no listener list. It clears
the keys it recorded for config that the answer lacks, sets the others through the same checks as
`setExperiment` (`putExperiment` now says whether it stored the value), skips a key the
application set itself, reports a refusal through the config module's `debug`, and persists the
keys config set in its own state (`analytics-state`, field `config`) beside the experiments
themselves. An application's `setExperiment` on a key config set makes it the application's.
A live-only application needs no special case: the patched answer carries the experiments of the
answer fully activated last, so nothing new is recorded until the full activation. Rejected:
the config module calling the public `setExperiment` (it returns nothing, so the limit's refusal
could not be reported, and it would need the kept keys in the config record); keeping those keys
in the config record, which can disagree with analytics' after `forget` and then clear an
experiment the application set since.

**Found at review.** A launch on the in-app defaults (no cached answer bound to this app version,
build and user) now counts: `start` calls `swap(null)`, which publishes no experiments, and the
analytics client clears the ones config set, since the application is in none until an answer is
activated (the entry went from 8,046 to 8,045 bytes). `close()` still leaves the last ones
recorded: the values the client held are what the application keeps reading. An experiment named
in analytics' `init({ experiments })` is the application's, as one set with `setExperiment` is;
before, a key config had set the launch before stayed config's and was cleared. Main no longer
throws an unhandled rejection when a window closes during its `refresh()`: every send to a
renderer goes through one guarded function, and the launch result is pushed through `onState`, so
nothing is pushed after `uninstall()`. The React Native budget reads the record back as the client
wrote it, so trimming it is no longer also reported as a failing store, which a store that
refuses the write still is. The store's probe no longer leaves an unhandled rejection when
AsyncStorage fails. The README's preload bridge forwards only the module's two channels, as the
analytics one does.

### 34.4 Publishing and history (piece 4, September 27, 2026)

**One lock for the lifecycle.** Publish, rollback and unpublish run in one transaction that
takes the draft row's lock (`select … for update` on `config_drafts`), the lock every draft
change already takes, and read `config_databases.active_version_number` under it. So the
revision a publish compares, the next version number (`max(number) + 1`) and the version
limit (RC-004, 10,000, a constant: the PRD fixes it) come from the table under the lock,
and the version, the active pointer, the activity row and its Slack delivery commit
together (RC-082, section 11). Five concurrent publishes of one revision make one version
(tested). Rejected: a lock on `config_databases` (a rename would wait on a publish's
two-second schema check) and a sequence per database (numbers must not skip on a refused
publish). The schema phase of `checkConfigPublish` holds the lock for up to two seconds;
publishes are rare, and the draft edits it delays would otherwise race the publish.

**Idempotency is "the revision that made the active version, or a draft equal to it".**
RC-052 names two cases, a revision already published and a draft equal to the active
version. Both answer `200`, `created: false`, the active version, and nothing created,
recorded or announced; a new version answers `201`. The first is checked before the
revision comparison, so a retry whose first attempt landed gets its version back even when
someone changed the draft in between (the review found the plain `templatesEqual` check
answering `stale_draft_revision` there, which tells the retrying client its publish failed
when it did not). It matches only a version that was published, not rolled back to: a
rollback records the draft's revision of the moment, which it did not publish. A revision
whose version is no longer active, after a rollback or an unpublish, publishes again as a
new version: taken literally, RC-052 would answer the old, inactive version, and an
unpublish could not be undone by publishing the same draft (RC-056). A rollback to a
version equal to the active one is idempotent the same way (RC-054). The idempotency checks
run before the publish checks, so a retry answers at once.

**What a version records.** The change summary is against the version active before (none
after an unpublish, so a republish lists everything as added). A rollback records the
draft's revision at that moment and the note "Rolled back to version N." followed by the
actor's; the Slack sentence already says it, so the renderer drops that prefix. Warnings
(RC-017) come back with a created version, never with an idempotent answer.

**Immutability (RC-059)** is held by absence and a test: no function updates
`config_versions`, and the integration suite fails if any source file outside one whose name
contains `erasure` (piece 6's) contains `update(configVersions)` or `update config_versions`.
Rejected: a trigger refusing updates, which piece 6's rewrite would have to disable.

**Reads.** Activity and versions are newest first, 50 a page (up to 200), with the activity
identity or the version number as `nextCursor`: activities are written one at a time under
the lock, so the identity's order is theirs. A cursor that is not a positive PostgreSQL
integer is `400` (the review found a ten-digit one past 2,147,483,647 answering `500`). Actors come back as `{kind, id, name}` (the
draft's shape), the name read at request time. `GET /diff` defaults to `active` → `draft`
(the publish review), resolves `active` with nothing published to the empty template, and
returns `publishWarnings(to, from)` with `fromVersion` and `toVersion`.

**The history export streams.** `GET /export/history` writes the database and the draft,
then the activity in pages of 1,000, then the versions twenty rows a query and one at a
time, through `Readable.from` of a generator, as the analytics event export does. It covers
the versions and activity that existed when it started (their maxima are read first), so it
is consistent without a transaction held open for a slow download.

**Slack.** `buildConfigSlackMessage` (`services/config-slack-message.ts`) renders the three
kinds from the activity and its version at send time; the worker's claim returns
`config_activity_id` and `render()` dispatches the kinds as it does analytics'. Up to ten
keys (added, changed, removed, in that order) then "and N more"; condition counts added,
changed, removed, each left out at zero; no line at all when nothing changed. Everything
user-written (the name, the actor, the note, the keys) is escaped; the heading is the
operator's, as for the other types. A deleted account or key reads "a deleted account" or
"a deleted key". Piece 2's sample test message now goes through the same builder. Escaping
can grow a 500-character note fivefold, past the 3,000 characters Slack accepts in a block
(found in review with a note and a name of ampersands), so the builder shortens the escaped
note to fit, ending in "…"; everything else in the message is bounded well below it.

**Copy to draft** is `copyVersionToDraft` in `services/config-draft.ts`, through piece 3's
`changeDraft` (lock, save checks, `revision + 1`), and its route sits with the draft routes;
the version's IDs and salts are kept.

**For piece 5.** `configChanged(ctx, databaseId)` in `services/config-publish.ts` is called
after the commit of every publish, rollback and unpublish that changed something; it is a
no-op, for piece 5 to fill with the invalidation of its compiled version and answers
(RC-033).

### 34.7 The Parameters tab (piece 7, September 27, 2026)

**Structure.** The group is `components/config/`: `parameters-tab.tsx` (header, view switch,
dialogs), `parameters-list.tsx`, `parameter-editor.tsx`, `json-editor.tsx`,
`conditions-list.tsx`, `condition-editor.tsx`, `publish-dialog.tsx`, `preview-panel.tsx` and
`format.ts` (plain words and value text). Parameters is the first entry of `TABS`, so the page
lands on it; the Parameters/Conditions switch is a two-option radio group rather than a second
row of tabs, so the screen keeps at most four tabs once History and Integrate arrive
(Foundations navigation rule). The view is in the URL (`?view=conditions`).

**Saving.** Each editor is a dialog that keeps its own text state and saves on Save as one
per-part change (RC-051); the answer (the draft's state plus the part as stored) patches the
cached draft, so no change refetches a 2 MiB template. Rejected: the form builder's debounced
autosave, which would send half-typed keys and unparsable JSON as refused saves, and a
refetch of the draft after every change. A refused save (`config_template_invalid`) keeps the
dialog open and puts each problem beside its field (paths rebased from `parameters.<i>` to the
editor's part); a network failure keeps it open with a toast; the header says "Not saved".
The shared `checkTemplateForSave` runs on the part being edited as it is typed (key syntax,
types, sizes, rule values), plus duplicate key, name and experiment checks against the rest of
the draft; the draft's publish problems (its GET `problems`, which include schema failures)
show beside the parameter or condition. A condition's empty name is reported apart and checked
with a stand-in, because a shape failure would hide every rule problem. A rename is a create
of the new key and a delete of the old (the API has none).

**The JSON editor** is a monospace `<textarea>` whose text is the state; it parses on every
input, and a Format button indents. V8's "Unexpected token" message carries no position, so a
small scanner (`errorOffset` in `format.ts`, run only after `JSON.parse` refused) finds the
offset for "at line L, column C". Rejected: CodeMirror or Monaco, a dependency for one field.

**Rules in words.** `describeRule` covers every attribute and operator pair of section 9.2
(presence, equality, membership with lists shortened to three values, text, version, number,
boolean, time, percentage with its unit); a condition joins its rules with "and" and a split
adds its variants and unit. Values are always text. A custom attribute's rule has a value type
(Text, Number, Boolean) that picks its operators and how a pasted list is typed, since a rule
only matches a context value of its own type (RC-023).

**Reordering** is native HTML drag and drop on the rows plus Move up and Move down buttons
named after the condition; an `aria-live` region announces "X moved to position N of M", and
focus returns to the moved row's button (React may re-insert the node). Rejected: a drag
library.

**Publish** reads the draft, then the difference (`GET /diff`) and the newest version (for
"Publish version N"), and publishes the revision it read: a change made in between makes the
publish refuse with `stale_draft_revision`, and the review reloads and says so. Publish in the
header is disabled while the draft equals the active version; an idempotent answer is still
reported ("Nothing was published").

**Preview and reach** use piece 5's routes as built: the preview answer is piece 1's
explanation; the first false rule is an index, read against the previewed template (the draft,
or `GET /versions/{n}`). The Conditions view reads `summary.lastDay.conditions` from `GET
/reach` and shows a share only when the route gives one: "fewer than 10 fetches" for a hidden
count, "matched no fetch" for none, and "fetches, not devices".

**Performance at the bounds**, measured in the end-to-end test with a draft of 500 JSON and
string parameters (three conditional values each) and 100 conditions of two rules, on a laptop
in Chromium: the page to the 500th row 125 ms, typing an 8-character search 76 ms, opening an
editor 49 ms, the Conditions view 87 ms, a move saved and announced 77 ms. No virtualisation or
pagination: the list is rendered whole, and the search renders at a deferred value.

**Review (September 27, 2026).** Fixed in review, each with an end-to-end test in
`e2e/ui/config-parameters.spec.ts`: closing an editor, the review or the preview gives the focus
back to the button that opened it (Radix does so only for a `Dialog.Trigger`, and these dialogs
have none); a Viewer's selects are disabled themselves, since a Radix select opens on pointer
down even inside a disabled `<fieldset>`; a time rule keeps its seconds, so saving a condition
untouched no longer moves its instant; a pasted list drops repeated values as it drops blank
lines; a value's problem is matched by its condition and variant, not its position, so it stays
beside its value when another is removed; the value fields' ids come from `useId`, not from the
condition's name, which may be in a script `\W` strips; a per-part refusal other than the save
checks (an order missing a condition another editor added, a condition already deleted) rereads
the draft, so the next try can succeed, and a failed reread keeps the draft and any open editor on
screen; Save after a rename whose deletion failed finishes it, instead of refusing the new key as
taken; and a dragged row carries data, which Firefox needs to start a drag.

### 34.8 The History and Integrate tabs (piece 8, September 27, 2026)

**Structure.** `components/config/history-tab.tsx` (`HistoryTab`, with the View, Compare and
rollback dialogs) and `integrate-tab.tsx` (`IntegrateTab`), each one entry of `TABS` between
Parameters and Settings, with no panels; the snippets are `lib/config-snippets.ts`, patterned on
`lib/analytics-snippets.ts`, the one place to check against `packages/sdk/README.md` "# Remote
config". Client methods added to `lib/api.ts`: `listConfigActivity`, `rollbackConfig`,
`unpublishConfig`, `copyConfigVersionToDraft`, `exportConfig`, `configExportPath`, and an
optional cursor on `listConfigVersions`; `ConfigVersion` gained `changeSummary` and `ConfigReach`
`summary.last24Hours`, as the routes already answered.

**One difference view.** The publish review's rendering (piece 7) is now `ConfigDiffView` in
`publish-dialog.tsx`, used by the publish review, Compare and the rollback review, so the three
read alike. Rejected: exporting its `ParameterText` and `ConditionText` and rebuilding the lists
in History, two copies of the same markup. Condition names for conditional values come from the
templates of both sides (the export route), because a difference only carries the conditions
that changed.

**Activity and versions together.** The activity is paginated 50 at a time; each page reads the
versions it names in one request (`versions?cursor=max+1&limit=max-min+1`, versions being
numbered), so a version's summary and Active badge sit on its activity entry without loading
every version. Rejected: listing every version up front (up to 10,000, RC-004).

**Compare** goes from the version (before) to what is chosen (after): the active version by
default, or the draft when the version is the active one. **The rollback review** is `GET
/diff?from=active&to={n}`, whose warnings are RC-017's for the rollback, and it says before
publishing that the draft is not changed (RC-054). **Unpublish** uses the shared confirmation
dialog, which keeps the button disabled until the typed name matches (FD-022), and the API
refuses a wrong name too.

**Reach** is shown as text only: each version's share of the last 24 hours' fetches with its
count, and on Integrate the fetches and the active version's share, each saying "fetches, not
devices". No chart: the hourly series is in the reach route and the MCP tool. Version counts are
exact; "fewer than 10" (RC-070) applies to conditions and variants, which the Conditions view shows.

**Snippets.** One per entry of the SDK: browser, React Native, Electron main and renderer, Node
server and device, and the core entry. Where the SDK would store an installation ID (browser,
React Native, Electron main, Node device, core), the snippet starts with `installationId: false`
and calls `setInstallationIdEnabled(true)` in the consent callback; Node server mode sends none
unless a context carries one, and a renderer holds no identity. Every snippet imports
`configDefaults` from `./inlet-config-defaults`, the file "Defaults for your code" gives (the
export route's `format=ts`).

**Export in History.** "Export the history" (RC-064) at the top, and per version the template
(JSON), the defaults (TypeScript) and the defaults (JSON), as download links to the export
route. The Settings deletion panel keeps its own history export offer (piece 2).

**Found at review.** The snippets are compiled, not only read: `packages/sdk/test/config-snippets.test.ts`
writes each one, with the defaults file `exportDefaultsTypeScript` gives for a sample template,
into a scratch project that resolves `inlet-sdk` through its `exports` to the built declarations,
and type-checks it, so a snippet naming an entry, option or method the SDK lacks fails the SDK's
tests (rejected: checking them against the README by eye, which is how drift starts). The shared
`ConfirmDialog` said "Deleting" while any action was pending, Copy to draft and Unpublish
included: it takes a `pendingLabel` now ("Copying…", "Unpublishing…"), whose default keeps every
deletion's text. It also kept the typed name after its caller closed it on success, so a second
Unpublish in the same visit opened with the name already typed and the button enabled; the
field is now emptied whenever the dialog closes, for every caller (FD-022).

### 34.5 The fetch path, preview and reach (piece 5, September 27, 2026)

**One module holds every piece of the fetch path's state** (`services/config-delivery.ts`),
with one `resetConfigDeliveryState()` the harness calls. The route (`routes/config-fetch.ts`)
reads the bearer token, then `answerFetch` does, in order: the credential from memory, the
database from memory (`config_database_inaccessible` for none or another project's), the
address ceiling and the per-key windows, the body's size and JSON, `parseContext`, the
per-installation window, the compiled active version, the country when needed, `evaluate`
into the outcome vector, the answer for `(database, version, vector)` from the cache (built on
a miss), the ETag comparison, the counts in memory, and the pre-serialised (and
pre-compressed) buffer sent as it is. A cache hit serialises nothing and touches no table.

**Caches, keys and bounds.**
- *Credentials*: an `Lru` of 10,000 entries keyed by the publishable key, or by the SHA-256 of a
  secret key so no secret sits in memory; the value is the promise of `findCredential`, so
  concurrent misses share one query and an unknown or revoked key is kept as its rejection for
  ten seconds (a database failure is not kept). Rotation and revocation call
  `forgetCredential(id)`, which also drops entries still loading.
- *Databases*: an `Lru` of 10,000 by ID, the absence of one included, ten seconds; each holds the
  project, the active version, the refresh interval at the current bounds, the country switch
  and the not-modified body. `forgetConfigDatabase(id)` (settings change, deletion, piece 4's
  `configChanged` after a publish, rollback or unpublish, and piece 6's erasure through it)
  drops the database, its compiled versions and its answers at once, so a publish is seen by
  the next fetch on this instance. Rejected: a generation counter per database. Every loader
  (credential, database, compiled version) stores its promise before it reads, and a forget
  deletes it, so a load that read the row before a change committed is never stored after the
  forget; only fetches already waiting on it receive the old row, as they began first. A fetch
  in flight may still store an *answer* built from what it read before the change, after the
  forget: harmless, because the answer's key holds everything its body depends on that can
  change under the same key (the version number, the refresh interval, the vector), and a
  version's values change only with its number (the erasure rewrites rules, never values).
  Four tests stall a load, commit and forget, release it and fetch again, one per cache
  (checked at review, each failing when its cache stores after the load).
- *Compiled versions*: an `Lru` of 200 promises keyed `(database, version)`; a miss reads the
  version row once. Each carries whether any rule names `country`, so a version without one
  never looks up an address.
- *Answers*: `AnswerCache`, a `Map` in recency order bounded at 64 MiB counting bodies,
  compressed forms and keys, keyed `(database, version, refresh interval, vector)`. The interval
  is in the key because it is in the body: a change made by another process (or committed while
  a fetch was building an answer) reaches the database entry within ten seconds, and without it
  in the key the cached answers kept the old interval until they aged out (found at review). The body is serialised with
  `warnings: []` last, so an answer with warnings is the cached body with its tail replaced,
  sent uncompressed and never cached; each cached answer carries its reach keys (the true
  conditions and assigned variants), so counting costs O(true conditions). Brotli quality 4 or
  gzip level 1, once per answer and encoding, Brotli preferred. Misses are bounded at 50 a
  second per database, and compressing a new encoding of a cached answer spends the same
  budget; past it, the answer is built for its request, sent uncompressed and not cached. The
  64 MiB, the 50 and the 200 are constants with `ponytail:` notes, not operator limits: piece 2
  did not declare them and no operator has asked.

**The body is parsed by the route, not by Fastify.** The fetch route's content-type parser keeps
the body as a string (Fastify's own limit at 64 KiB only stops a flood); the service refuses
past 16 KiB with `payload_too_large` and then `JSON.parse`s it, after the credential and the
database are known, so those refusals are counted in the database's reach by reason. An empty
body is the empty context; a leading byte order mark is ignored, as the other JSON routes' parser
ignores it. `application/json` and `text/plain` bodies are read (Fastify's defaults); any other
content type is `415 unsupported_media_type`. A body of `null` is the empty context; an array or
a string is one too, reported as a warning on the path `""`.

**Logging.** The route's `logLevel` is `warn` (or the deployment's level when stricter), so
Fastify writes neither "incoming request" nor "request completed" for it; a route-level
`onError` hook writes one `warn` line, `config fetch refused`, with the route pattern, status
and code for every refusal, Fastify's own (`FST_ERR_CTP_…`) included. A failure (an error that is
not an `ApiError`) is logged by the route as `config fetch failed` with the route pattern, the
error's class and its PostgreSQL code, never its message, and answered `internal_error`: a
drizzle error's message carries the query's parameters, which on this path are the publishable
key and the database ID (found at review). Nothing on any line carries the address, the port,
the ID, the key or the context. A `GET` or `HEAD` on the path matches no route and is logged,
as every unmatched request is, as `(no route)`.

**Rate limits** reuse `BucketedCounters`: per credential sixty one-minute buckets read as five
and sixty, per `(database, installation)` five; a refusal is not counted, so a client in a
429 loop does not extend its own wait. The address ceiling is its own `createAddressCeiling`
("the config fetch"), off without a trusted proxy. All three honour `INLET_DISABLE_RATE_LIMITS`.
The route sets `config: { rateLimit: false }`.

**Credential last use** is recorded per fetch in a `Map` and written by the config worker every
minute, one guarded `UPDATE` per credential (never earlier than the stored time, nor than a
rotation, which clears it: a use of the old value is not the new value's); the other routes
keep `touchCredential`.

**Reach.** Counts accumulate per `(database, hour)` and `(database, day)` in memory and the
config worker (`services/config-worker.ts`, started and stopped in `server.ts`) upserts them
every ten seconds, additively, in one transaction, dropping the counts of a database deleted
meanwhile; a failed write puts them back, and since nothing of it landed, nothing counts twice.
A second shutdown signal is ignored, so the pool is ended once and the last flush runs. The daily pass (and one at start) deletes rows older than 30 days. A
restart loses at most ten seconds; a shutdown flushes. Subjects: the version number, the error
code of a refusal, the condition ID, and `{conditionId}:{variantKey}` for a variant (the
variant key alone is ambiguous across splits, and an experiment key can be edited).

**Small counts.** A count per condition or variant from 1 to 9 is `{"count": null, "fewerThan":
10}` and its share `null`; other counts are `{"count": n}`, 0 included. Rejected: a bare `null`
(indistinguishable from "no data"), a string `"<10"` (a type the chart code would have to
special-case), and rounding to the nearest ten (still reveals the order of magnitude of a
single person's use).

**No hidden count can be worked out by subtraction** (found at review). Two figures of the
answer are sums of others it also shows: a split's count per day is the sum of its variants',
and the last day's count of a condition is the sum of its two daily counts. Shown exactly, each
gave a hidden term away: a split of 35 fetches with 30 in control shows the other variant's 5;
a beta list of one person with 20 fetches yesterday and 25 over the last day shows today's 5. So
a sum is exact only when every term is: a split's count is withheld on a day one of its
variants' is from 1 to 9, and the last day's count is withheld when either day's is hidden or
withheld (unless the sum is itself below 10, then "fewer than 10"). A withheld count is
`{"count": null, "withheld": true}`, always 10 or more, with no share. The terms stay as they are:
the variants of the split and the two days of the series. Rejected: hiding every variant of the
split instead (it would hide counts of 10 or more that are not sums, and a lone split's count
would still bound them), showing a withheld count as "fewer than 10" (false), and dropping
today from the last day (a condition created today would read as matching none until tomorrow).
Not covered, as no counting rule can: a Creator who writes complementary conditions on purpose
(`userId exists` and `userId notIn [alice]`) can subtract their counts; the conditions are
theirs to write, and the draft and activity show who wrote them.

**The windows of the summaries**: History's 24 hours are the 24 hourly periods ending with the
current one; the Conditions view's "last day" is today and yesterday (UTC), because conditions
are counted per day and a share needs numerator and denominator over the same span.

**Preview** compiles the draft on each request (it is rare and the draft changes) and uses the
fetch path's compiled version for `active` and a number, so a preview of the active version is
the fetch's own evaluation. `active` with nothing published answers the empty answer a fetch
gives rather than `config_version_not_found`, so that "preview equals fetch" holds there too.
`source` defaults to `draft`.

**Measured** on an Apple M5 laptop, the built server (`NODE_ENV=production`, rate limits on) and
PostgreSQL 18 local, with a template of 41 parameters and 12 conditions (a 1,000-user list,
version ranges, platforms, two percentages, two splits, a country rule, a custom attribute),
fetches with random installation IDs and `Accept-Encoding: br, gzip`, 40,000 per run after a
warm-up, the load generator on the same machine (so its own CPU is in the figures):

| Concurrency | Fetches a second | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| 4 | 7,818 | 0.26 ms | 1.46 ms | 3.62 ms |
| 16 | 7,008 | 1.45 ms | 5.97 ms | 10.37 ms |
| 64 | 6,474 | 7.57 ms | 23.30 ms | 46.50 ms |

Latencies are the client's, round trip included, so the server's are lower. At 2,000 a second
(PRD 9.4) there is headroom of more than three times with a p95 well under 10 ms; at
concurrency 64 the p95 is queueing in one Node process, not work per fetch. The formal load
test at the reference workload, with its own committed script, is piece 11's; this quick
measurement's script was not committed.

**Measured again at review**, server-side this time (Fastify's `reply.elapsedTime` per fetch,
from a hook the load server added), on the same laptop shared with other test runs (load
average 8 to 9), with a heavier template: 150 parameters and 100 conditions (30 percentages,
30 lists of 200 user IDs, 20 version ranges, 10 platform and locale lists, 9 plan lists and a
50/50 split), 50,000 installation IDs, each sending the last ETag it received (about 42% of
fetches answered "not modified"), `Accept-Encoding: br, gzip`:

| Load | Fetches a second | Server p50 | Server p95 | Server p99 |
| --- | --- | --- | --- | --- |
| 2,000 a second, open loop, three runs of 30 s | 2,000 | 0.18 ms | 0.39 to 0.46 ms | 0.55 to 1.1 ms |
| Concurrency 16, 20 s | 4,152 | 0.18 ms | 0.44 ms | 0.74 ms |

The answer cache grew by the miss budget (50 answers a second) and its buffers held 27 MB for
27.5 MB counted. **Found at review: the bound counted less than it held.** zlib's synchronous
output is a view on a 16 KiB chunk and a small `Buffer.from` a slice of the shared 8 KiB pool,
so a cached answer of a few hundred bytes kept 16 to 40 KiB alive (a test measured 81,920 bytes
held for 1,274 counted), and the 64 MiB could have been a gigabyte or more of small answers.
Every cached buffer is now an exact-size copy (`Buffer.allocUnsafeSlow`), so the bound is the
memory. No profile was needed: the p95 is a twentieth of the budget.

### 34.6 Erasure in config databases (piece 6, September 27, 2026)

RC-100 inside the project's erasure (FD-033): `config` joins `ERASURE_DATABASE_TYPES`, after
crash, feedback and analytics, and a config database's Admin (or the project's) sees it in the
preview. The rewrite is `eraseFromConfigDatabase` in `services/config-erasure.ts`, the one file
that updates `config_versions` (RC-059; piece 4's test allows only a file named for the erasure).

**Counts** are `draftRules` and `versionRules`, the rules naming the ID in the draft and summed
across the versions, what `eraseIdFromTemplate` (piece 1) counts. Rules, not versions: that is
what RC-100 asks the preview to report. The same function counts (no writer) and rewrites
(inside the erasure's transaction, with its principal), so the preview and the erasure cannot
disagree. The record stores them under the database ID, never the ID.

**Finding the templates**: a `jsonb_path_exists` filter (`$.conditions[*].rules[*] ? (@.attribute
== $attribute && @.value == $id)`, lax mode, so it matches an `equals` value and an element of an
`in` list alike) selects the versions to read, and they are read one at a time. A database may
hold 10,000 versions of up to 2 MiB; reading them all to count would hold gigabytes. The filter
only narrows; the operators are `eraseIdFromTemplate`'s. Installation IDs are compared in the
normalised form rules store (RC-026), the erasure's ID normalised the same way.

**Locking**: the rewrite takes the draft row's lock first, the one every draft change and
publish takes, so no publish copies a draft that is half rewritten, and no version appears
between the rewrite of the draft and of the versions. A draft that changed gets `revision + 1`
and the eraser as its last editor; one that did not keep its revision (RC-100 "increment" read
as "when it changed", so an erasure that finds nothing is not a stale-making edit). The
rewritten draft is not passed through `checkConfigSave`: removing an ID from a list, or turning
`equals` into `in []`, cannot make a saved template invalid, and an emptied list is valid (tested
by validating the rewritten draft).

**After commit**, for each config database rewritten, `configChanged` (piece 4's hook, which
forgets piece 5's compiled versions and cached answers) and `forgetDraftStates` (piece 3's, since
the key it caches under, revision and active number, does not move when a version is rewritten).
The next fetch recompiles the active version; the acceptance test fetches for the erased user
right after the erasure and no longer gets the beta value.

**The ID erased is the one given.** A user ID's erasure resolves, in analytics databases, the
installations it takes with it (AN-183), and crash reports and submissions follow those. Config
rules are not rewritten for those installation IDs: RC-100 speaks of the rules that "name the
erased ID", and a team that wrote a user's installation ID into a rule erases it by that ID.
Rejected: extending to resolved installations, which would make the config half depend on the
event store, which RC-100 and FD-033 say it must not.

**Interface**: the erase panel labels a config database "Config", says "N rules in the draft and M
rules across the versions name the ID" in the preview and "the ID removed from …" in the result,
and, when the preview lists one, a sentence saying a config database holds no ID from a fetch
(RC-044) and what the rewrite does. The MCP tools' descriptions say the same.

**Found at review.** *A failure logged the ID*: a database error's message carries its query's
parameters, and the config filter's are the attribute and the erased ID (so were the crash and
feedback deletes' since Release 8); the error handler logged it whole. Both erasure routes now
log a failure by its kind and code only and answer `internal_error` (`withoutTheId` in
`routes/erasures.ts`, the fetch route's pattern, RC-044), which covers every type and the MCP
tools, which reach the routes. *The fetch in flight during the commit* cannot keep the
pre-erasure rules: the compiled-version cache stores its promise before the read and
`forgetConfigDatabase` deletes it, so a load that read the old row is never re-inserted (the
test stalls that read past the commit and counts the next fetch's load); an answer built from
it is cached under its outcome vector, and an erasure changes rule values only, so a vector's
answer is the same before and after. A publish or a rollback changes the version number, so
the same stall cannot serve it either (tested). *On a second instance* the compiled version is
keyed by number and does not expire, so it would keep the pre-erasure rules until a restart or
an eviction; Inlet runs one instance (`docs/DEPLOYMENT.md`), whose growth path now names the
erasure. Also tested: the ID bound as a jsonpath variable (an ID of quotes, backslashes, `$`,
`)` and jsonpath syntax; probes that would match everything if spliced), a custom attribute or
a parameter value equal to the ID left alone, a rewrite that fails leaving nothing written or
forgotten, a publish holding the draft lock while the erasure waits (its new version is
rewritten too), 300 of 400 versions rewritten well within a second, and a Creator, a Viewer and
another project's config database refused.

### 34.11b Measured: the fetch load test and Docker (piece 11b, September 27, 2026)

PRD 9.4 sets a target of 2,000 fetches a second on one API instance of the reference deployment,
with a server-side p95 under 10 ms. Section 12 asks for that load test, recorded here. **The target
is met on this laptop**, with the product changed once, below. The harness is
`scripts/config-load.mjs` with its server-side probe `scripts/config-load-probe.mjs` (README,
"Load-testing Remote Config"), so an owner can rerun every figure on the reference deployment.

**Method.**
- **Machine.** Apple M5, 10 cores, 24 GB, macOS. The client and the server ran on the same host,
  so the client's CPU competes with the server's. The laptop was shared the whole time with other
  agents' test suites and an `ffmpeg` process (load average 6 to 25). Every client-side tail below
  is mostly that contention.
- **Server.** `apps/api/dist/server.js` built from the working tree, `NODE_ENV=production`, log level
  `info`, rate limits on at their defaults, local PostgreSQL 18 with its own database. The
  analytics event store was off. `INLET_TRUSTED_PROXIES=127.0.0.1`, so the load client acts as
  the reverse proxy: each installation's `X-Forwarded-For` feeds the bundled IP-to-country
  database and the per-address ceiling, as behind a real proxy.
- **Server-side time** comes from a preload (`--import scripts/config-load-probe.mjs`), not from a
  product change. It runs from Node's `http.server.request.start` diagnostics channel (headers
  parsed) to `http.server.response.finish` (answer written), so it includes Fastify's routing and
  hooks, a little more than `reply.elapsedTime`. It does not include time a request waited in the
  kernel's socket queue while the event loop was busy. The client-side figure does. Every second,
  the probe also samples RSS, heap, CPU, event-loop delay, and the answer cache's entries, bytes,
  hits and misses (it wraps `AnswerCache.prototype.get` in the module instance the server loads).
- **Template** (`setup`): 100 parameters (40 flags, 25 strings, 25 numbers and 10 JSON values,
  four of them 2 to 5 KiB), each with 0 to 3 conditional values, 63 KiB in all. It has 40
  conditions in priority order:
  - a 1,000-value user-ID list;
  - version rules (below 5.0.0, at least 5.4.0, exactly 5.2.1, at least 5.3.0 as a split's
    population);
  - OS-version rules;
  - platform, country (the 27 EU members and five regional lists), language and locale lists;
  - percentage rollouts at 1, 5, 10, 25 and 50% by installation, and at 20% by user;
  - two three-variant splits (`paywall_copy` for mobile, `onboarding` from 5.3.0);
  - custom attributes (`plan`, `beta`, `sessions`, a `cohort` prefix);
  - `time` windows and an `appId` suffix.
- **Mix** (`run`):
  - The fleet: 30,000 installations. 55% are signed in, with user IDs from 100,000, so about
    0.55% are on the 1,000-ID list.
  - Platforms: iOS 40%, Android 45%, web 10%, desktop 5%.
  - Six app versions (45% on the latest) and eleven locales.
  - Each installation has one random public IPv4 address.
  - The warm-up (15 s at 2,000 a second) sweeps the fleet once, so each installation holds the
    ETag of its answer.
  - The measured run is 60 s at 2,000 a second, open loop, over 64 keep-alive sockets. Latency
    counts from each fetch's scheduled send time, so a late answer is not hidden. 90% of fetches
    come from a random member, sending its last ETag. 10% come from a new installation, with
    none. All send `Accept-Encoding: br, gzip`.
  - At 30 s one publish changes the default of `feature_18`, a flag with a value under the 10%
    rollout. It goes through the API as a Creator does: `GET /draft`, `PUT /draft` with
    `expectedRevision`, `POST /publish`.

**The fix: B.4's digest, natively** (`apps/api/src/services/config-delivery.ts`,
`packages/shared/src/config-evaluate.ts`). The first profiled run
(`--cpu-prof`, 10 s at 2,000 a second, 10,000 installations) found the API process at **98% of
one core**. Every fetch queued: client p50 399 ms, p95 627 ms. `configEtag` took 67% of the
non-idle samples, the shared pure-JavaScript SHA-256 46% of them and `canonicalJson` the rest.
The cause is how few fetches hit the cache. With this template almost every installation has a
vector of its own (about 31,000 distinct answers among 35,000 full answers a run). The miss
budget caches 50 new answers a second. So nearly every fetch builds its answer: resolve,
canonical JSON, a SHA-256 over about 17 KiB, and serialisation. The ETag comparison comes after
that. `configEtag` now takes an optional digest: the shared one stays the default for the
browser-safe package, and the server passes `node:crypto`'s. The bytes hashed are unchanged,
so every ETag is unchanged: a client's cached ETag still matches across the upgrade, and a unit
test pins the two digests together. An ETag over a 17 KiB answer went from 379 µs to 108 µs.
The same profiled run afterwards was at 54% of a core. In the new profile, `canonicalJson` is
22% of samples, the bucket hashing's JavaScript SHA-256 3%, and Fastify's `onSend` cookie hook
5%. This settles piece 1's "Left out" item: `node:crypto` is worth it for the ETag, not yet for
buckets.

**Results, the built server on this laptop** (five 60-second runs; runs 1 to 3 in one process, 4
and 5 in a second one started with `--expose-gc`; milliseconds):

| Run (load average) | Achieved | Answers | Not modified | Server p50 / p95 / p99 | Client p50 / p95 / p99 | CPU, one core = 100% (mean / max) | RSS MB (mean / max) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 (10.2) | 2,000/s | 119,993, all 200 | 70.5% | 0.18 / **0.57** / 1.09 | 2.2 / 51 / 434 | 57 / 86 | 287 / 371 |
| 2 (11.2) | 2,000/s | 119,998, all 200 | 70.7% | 0.18 / **0.53** / 1.01 | 2.1 / 32 / 104 | 55 / 88 | 299 / 373 |
| 3 (10.9) | 2,000/s | 119,999, all 200 | 70.5% | 0.20 / **0.66** / 1.43 | 2.4 / 132 / 243 | 64 / 103 | 529 / 692 |
| 4 (6.3) | 2,000/s | 119,997, all 200 | 70.7% | 0.16 / **0.53** / 1.38 | 1.9 / 397 / 931 | 49 / 115 | 300 / 449 |
| 5 (25.1) | 2,000/s | 119,998, all 200 | 68.8% | 0.18 / **0.70** / 2.27 | 2.8 / 3,509 / 4,012 | 64 / 110 | 472 / 700 |

- **No refusal**: no 429 and no error in any run. The fleet shared one publishable key (900,000 in
  five minutes allowed, about 150,000 used a run). No installation came near 30 in five minutes,
  and no address near 6,000 a minute.
- **The target**: the server-side p95 was 0.53 to 0.70 ms, a fourteenth to a nineteenth of 10 ms.
  The worst single second's server p95 was 1.2 to 67 ms: 67 ms in run 4 and 22 ms in run 5, whose
  machine was at a load average of 25. The client's tails follow the event-loop stalls of a shared machine: the
  probe's event-loop p99 reached 65 to 317 ms in seconds when the process was at 50 to 60% CPU,
  so it was waiting to be scheduled, not busy. In the calm seconds the client's p95 was 2.5 to
  4 ms.
- **Answers**: a full answer is about 17.5 KB on the wire. 3 to 4% of full answers were Brotli.
  Only cached answers are compressed, and a fetch past the miss budget is sent uncompressed, as
  the PRD says. 70% were "not modified": 10% of fetches are new installations, and about a tenth
  of the fleet was not reached by the warm-up. The reference workload (hourly refreshes, rare
  publishes) would have a higher share, so less work.
- **The answer cache** held 1,500 to 1,550 answers (29 MB) at the end of each run and reached its
  64 MiB bound (67.1 MB counted) in runs 2, 3 and 5, before each publish emptied it. Its hit ratio
  was 4 to 5%. PRD 9.4's "a fleet falls into few vectors" does not hold for a template with seven
  independent percentages and splits. The target holds anyway because building an answer is
  cheap. The cache pays off for templates with few vectors.
- **One publish during the run**: 21 to 43 ms end to end. The cache dropped to 100 entries, then
  refilled at 50 a second. The server p95 over the next 10 seconds was 0.33 to 0.58 ms (1.13 ms in
  run 5). The only visible change is one second at 76% CPU.
- **Memory**:
  - The heap after a full collection at the end of a run was 92 MB after run 4 and 128 MB after
    run 5, in the same process.
  - The growth is the per-installation counters, about 42,000 new installations a run, bounded
    at 100,000 keys, plus the probe's own samples.
  - RSS peaked at 692 and 700 MB in the third and second back-to-back runs of a process. V8 keeps
    the space it grew into.
  - The answer cache, the compiled versions (200) and the counters are each bounded, so memory
    is bounded per database, as 9.4 asks. A heap snapshot was not taken.

**What it means for the reference workload.**
- 9.4's reference is five million fetches a day: 60 a second on average and a few hundred at
  peak. At about 0.3 ms of CPU a fetch (55 to 64% of a core at 2,000 a second), a peak of 300 a
  second costs under a tenth of one core.
- The 2,000 a second target leaves about 1.6 times headroom on this core before one Node thread
  saturates.
- *Extrapolation, not measured:* a typical server vCPU is slower single-threaded than an M5
  performance core, perhaps 1.5 to 2 times. On one, 2,000 a second would take 80 to 100% of the
  thread. The p95 would still be far under 10 ms as long as the thread keeps up, but the margin
  is thin.
- If the reference deployment's run shows that, the next two steps are known:
  - `canonicalJson` through one native `JSON.stringify` of a key-sorted copy: 1.6 times faster on
    a 42 KB answer, about 22% to 14% of samples.
  - An ETag cache by vector, small entries apart from the bodies, so that a "not modified" fetch
    skips resolve, canonical JSON and digest altogether.
  - Neither is built: the target holds without them.

**Docker** (throwaway project `inlet-p11b`, default profile, no `analytics`; the env file held the
secret, the first Admin and `INLET_TRUSTED_PROXIES=uniquelocal`):
- `docker compose up -d --build` built and started the stack in 30 s, with cached layers. On
  the fresh volume, the baseline migration was applied at start ("database schema is up to date";
  the six `config_*` tables present). `/v1/health` lists `feedback, crash, feedback-cross-origin,
  mcp, identity, config`. The log warns once that the event store is not ready, as expected
  without the profile.
- Through `http://localhost:3000` (a small script), all of the following held:
  - A config database was created. A fetch before publishing answers `version: null` and no
    values.
  - A two-parameter template with country rules was published as version 1. A fetch answered
    Brotli (`content-encoding: br`) with version 1.
  - `X-Forwarded-For: 90.84.0.1` got the French value, `8.8.8.8` the US one, `81.2.69.142` (GB)
    the default. A context carrying `country: FR` got the French value, and `deriveCountry: false`
    with a French address got the default.
  - The answer's ETag sent back got `{"notModified":true,"refreshIntervalSeconds":3600}`.
  - The publishable key reading the draft was refused with `403`.
- **The country behind the compose setup**: the container sees the host's requests from the compose
  network's gateway (172.19.0.1). So without `INLET_TRUSTED_PROXIES` no country is derived: the
  bundled database has none for a private address, and nothing is refused either. With the
  reverse proxy trusted (`uniquelocal` covers the compose network), the bundled DB-IP database
  answers the forwarded address, as above. DEPLOYMENT.md already says to set the trusted proxies
  behind a proxy.
- **Load against the container**: 30 s at 2,000 a second after the warm-up, with the probe mounted
  and `NODE_OPTIONS` set by an override file. Docker Desktop's VM had 10 CPUs and 8 GB, and the
  client ran on the macOS host through Docker's port forwarding.

  | Achieved | Server p50 / p95 / p99 | Client p50 / p95 / p99 | CPU (mean / max) | RSS MB (mean / max) |
  | --- | --- | --- | --- | --- |
  | 2,000/s, 59,998 answers, all 200 | 0.24 / **0.60** / 1.63 | 2.3 / 132 / 375 | 75 / 119 | 342 / 373 |

  One publish at 15 s took 32 ms, and the server p95 over the next 10 seconds was 0.59 ms. The
  CPU runs about a quarter higher than on the host: the Linux VM and the port forwarding.
- **Image**: 649 MB (129.18 MB of content) against 647 MB (128.94 MB) for Release 8's image from
  piece 12c, so about 2 MB more for Release 9.
- `docker compose down -v` removed the project and its volumes. The image `inlet-p11b-inlet` is
  kept.

**Not measured.**
- A separate client machine: the client's CPU and the shared laptop's contention are in every
  client-side figure.
- The reference deployment's hardware and a server vCPU (extrapolated above).
- More than one API instance: 9.4's growth path is documented, not built.
- A fleet of one million installations. At 2,000 a second over 30,000, each fetched every 15
  seconds instead of every hour, which is harder on the cache and the counters, not easier.
- Clients behind a shared NAT address, which would meet the 6,000-a-minute address ceiling at 100
  a second.
- A heap snapshot of what the long-lived process holds.

### 34.11a The acceptance audit (piece 11a, September 27, 2026)

Every criterion of PRD section 12, split into its 83 claims, every route of 7.2 against the matrix
of 7.3, every error code of 7.4, every tool of 8.3 and the instructions, the screens of 8.1, the
Foundations rows of the plan's coverage map and section 11, each with the test that asserts it:
`docs/plans/remote-config-release-9-acceptance.md`. 71 claims pass against the running product,
9 against the SDK's fake server only (the client's own timers, errors and storage), 2 against the
running API with fake Electron and React Native modules; the load test is 34.11b's. None fails.

**Evidence through the real interface, where the piece tests had a fake or a part.** Four files,
tagged [11a] in the matrix. `apps/api/test/integration/config-acceptance.test.ts`: criterion 1 in
full (the key, a feedback and a crash database exist before the config database), the route list,
the route-pattern log, a probe of 43 route variants by ten principals (430 calls, no mismatch; a
wrong expectation makes it fail), all 15 codes of 7.4 and nothing else, and one `/v1/mcp` session
calling all 28 tools of 8.3 and the shared ones with a `cfg_` ID. `e2e/api/config-acceptance-sdk.spec.ts`:
the built SDK in child Node processes against the running server (an app update, an unpublish, a
live change, a revocation and a change of user), `inlet-sdk@0.2.0` installed from npm and loaded
beside the 0.4.0 config module (its crash reports and a feedback submission stored without an
installation ID while every fetch carried one), and Electron, React Native and RC-129 with fake
platform modules (the stored analytics event carries the split's experiment beside the
application's own). `e2e/api/config-acceptance.spec.ts`: an MCP agent session over Streamable HTTP,
and journeys 5.2, 5.3, 5.6 (200 installations fetched from two projects' databases: the same values
and buckets), 5.7 and 5.8. `e2e/ui/config-acceptance.spec.ts`: three Chromium tabs of one origin
under the real Web Locks making one fetch, each role walked, the erasure from the interface checked
in the API and PostgreSQL, journeys 5.1 (the Integrate tab's Node snippet copied through the
clipboard and run against the server), 5.3, 5.4 and 5.5, and the 8.1 elements no test asserted.

**Found and fixed.** *The deletion's warning* (the impact's `notice`, the Settings card, the
`delete_config_database` description and `docs/USING-INLET.md`) said applications fall back to
their in-app defaults; a deleted database's fetches are refused, and a refusal keeps the cached
values (RC-122, PRD 13). Each now says so and names unpublishing as the way to the defaults.
*The MCP instructions* said a split's control units get the default; they fall through to the next
true condition holding a value first (B.1), as the tools already said. *`docs/API.md`* said the
fetch answers `revoked_api_key`. *A new test* read the fake Slack's messages by position, and the
worker's paced deliveries from the previous test broke it on repeats; it reads its own database's
only. *A failing API test run exited 0*: `embedded-postgres`, imported by every suite's setup
through `scripts/local-services.mjs`, registers an `async-exit-hook` that calls `process.exit(0)`
from `beforeExit`, erasing the exit code Vitest sets for failures, so `npm test` and CI passed a red
API suite. The module now keeps the code from `beforeExit` and restores it on `exit` (a listener
added after the hook's runs before its deferred exit); rejected: dropping the hook's `beforeExit`
with `async-exit-hook`'s `unhookEvent`, which reaches into a transitive dependency and would leave a
started cluster running when the loop drains. *A second Move pressed before the first was answered*
was computed from the order still on screen and resent it; the Conditions view now moves from the
order last sent, and sends each move after the one before it is answered.

**Found, not changed.** `revoked_api_key` is unreachable on every route: revocation nulls the
key's value (FR-085's rotation does too), so the lookup finds nothing and answers
`invalid_api_key`. That is the right behaviour (a revoked secret must not stay matchable); PRD 7.1
is to follow. Listing credentials is a project Admin's, so a Creator's Integrate tab shows
placeholder keys (journey 5.1): an owner decision, proposed in the acceptance file with the other
two amendments (7.1, and RC-070's "exported" for a reach no export carries). The known flake of
`e2e/api/config-publish.spec.ts` did not recur in the full suite or eleven repeats; nothing in it
depends on time, order or another test, and the hypothesis left is two slots rebuilding `dist` in
place at once.

**Rejected**: typing the new tests (no test in the repository is; `npm run typecheck` covers
`src`), and upgrading the nine fake-server claims to the real server, which cannot be made to
answer a `429` with `Retry-After: 120` or a health probe without `config` on demand.


### 34.12 Only the values count toward a publish's two seconds (September 28, 2026)

The first CI run after Release 9 refused the heaviest template a publish can carry, 128 distinct
schemas of about 15 KiB: the schema phase took 2,177 ms on the GitHub runner against the 1.2 to
1.3 seconds 34.1 measured on a laptop, and the limit of two seconds covered the whole phase. That
was a product defect, not a slow test: RC-015 limits "values [that] take more than two seconds to
check against their schemas", and 34.1 had named the constant to raise if a slower machine
refused a legitimate template.

**The limit now times the checking of values only.** The worker posts, for each json parameter, a
message as it starts checking and compiling the schema and another as it starts checking the
values, each carrying the time its checking of values has taken so far, measured in the worker.
The main thread arms its timer for what is left of the two seconds while values are checked, and
for `SCHEMA_COMPILE_TIMEOUT_MS` (5,000) per schema otherwise, a guard against a schema that never
finishes; past either it terminates the worker and refuses with `schema_too_slow`, "Checking the
values of …" or "Checking the schema of …". Measuring on the main thread, as the first attempt did,
added a message's latency to every parameter: 128 of them used up a 50 ms test limit on their own.

**Each validator runs once on `null` before the values are timed.** The worker's own measure first
put 430 ms into checking 128 one-key values: V8 compiles a function the first time it runs, and
Ajv's generated validators for 260 properties are large, so compiling showed up as validation. One
call on `null`, which no keyword recurses into, moves that cost into the compile phase; the 128
values then check in under a millisecond. A schema whose `anyOf` branches explode on any value,
`null` included (34.1's `$defs` a0 to a40), is caught by the five-second guard instead of the
two-second limit, and still refused naming its parameter.

Tests: a 50 ms limit accepts the heaviest template (it failed before the change, refused at
parameter 14 with the main-thread measure and at once with the whole-phase one); a 1 ms compile
limit refuses it at `heavy_0` with the schema message; the exponential schema is still refused at
two seconds while the main thread's timer keeps firing. The wall-clock test of the heaviest
template now asserts under ten seconds, a bound for a tenfold regression that no runner's speed
decides, and logs its time. PRD: RC-015 and section 11 say what the two seconds cover.

## 35. No environment label, and no migration or compatibility path

September 28, 2026. Inlet has no users and one running instance, its owner's. Two things
existed only to carry old data, old clients or a second way of doing something forward, and
both go.

### 35.1 An environment is a project, and nothing else

Foundations section 17 already said that an environment is a project, for every capability,
and Remote Config had no environment of its own. Analytics events and crash reports still
carried an `environment` label, defaulting to `production`, and every analytics read (trends,
funnels, cohorts and their start rule, Overview, profiles, filter values) left out events not
labelled `production` unless a filter named an environment. That gave a team two ways to keep
staging apart from production, and the default hid data: a build that set `environment:
'staging'` in a production project vanished from every chart.

**Decision: the label is removed end to end.** The field is gone from both envelopes, so an
event or a report carrying it is refused as `unknown_field`; the SDK has no `environment`
option; ClickHouse drops the column from `events`, the installation and first-occurrence
tuples, `version_first`, `session_rollup` and `installation_index`; PostgreSQL drops it from
`crash_reports` and from `crash_group_daily`, whose key is now (group, day, release, OS);
the filter field, the `environments` Overview query, the crash filter, `by=environment`,
the interface's selects and chips and the MCP arguments are gone. `test_event` keeps out of
every count through the test installation and its `test` category, as before; its
`environment: 'development'` was never what excluded it. Neither grouping nor regression
detection ever read the label.

### 35.2 One baseline migration per store, edited in place

Until the first external installation, PostgreSQL and ClickHouse each have exactly one
migration that creates today's schema: `apps/api/drizzle/0000_initial_schema.sql` (regenerated
from `schema.ts`, with a one-entry journal) and `apps/api/clickhouse/0001_events.sql` (0002 to
0004 folded in). A schema change edits the baseline, and every deployment, the running one
included, is reinstalled from scratch. This replaces the rule that migrations are additive
(30.3 had already reset PostgreSQL once). The migrators stay, since a fresh install still
applies the baseline and a start cut short applies it again.

**One exception, made in December 2026**: the running deployment is upgraded in place to Release 10, from exactly the
baseline before it (37.20).

**Over for PostgreSQL since December 25, 2026** (38.1): `0000_initial_schema.sql` is frozen, and every change of schema is a new
migration that only adds. Over for ClickHouse too since Release 15 (42).

Folding was checked, not assumed: the old chain and the new baseline were applied to scratch
databases and their catalogs compared. PostgreSQL differed only by the two `environment`
columns and the crash rollup's key; ClickHouse only by the column and its tuple elements, and
by `events_mv`, which now names `EXCEPT (is_replay, session_event)` where it had relied on
being created before 0004 added `session_event`.

### 35.3 No compatibility with older servers or SDKs

The SDK matches the server of the same commit. Removed:

- the `identity` and `feedback-cross-origin` capabilities of `/v1/health`, and with them the
  crash and feedback modules' health probe: they sent identity fields only to a deployment
  that listed `identity`, and warned when one predated Release 6 or 7. They now send the
  identity whenever `identity` is not `false`, and never ask `/v1/health`;
- the in-place upgrade of a shared identity created by a 0.2.x module bundled beside this one,
  and the tolerance of a 0.3.x analytics module without the config module's experiments hook;
- the tests and acceptance criteria that pinned any of it, the one that installed
  `inlet-sdk@0.2.0` from npm among them, and the upgrade notes tied to past versions.

Kept, because they depend on a deployment's configuration and not its version: the analytics
and config modules still wait until `/v1/health` lists `analytics` or `config`.

`inlet-sdk` 0.5.0 carries the change. The PRDs were rewritten in the same change to describe
the product as it is; this file and `docs/plans/` remain the record of how it got here.

## 36. The interface redesign

December 23, 2026. The interface was a 1152-pixel column of stacked cards with pill tabs inside
pill tabs, whatever the screen. It was rebuilt on the same addresses, tab names and API. The
rules it follows are Foundations 20.4 and 20.5; this section records the choices behind them.

### 36.1 One accent per database type

Every primary action is ink, and `--primary` is the accent. The shell writes the open
database's type to `data-module` on the root element, and `index.css` maps it to a hue. The
attribute sits on the root rather than on a wrapper because dialogs and menus are portalled to
the body. Rejected: one brand color everywhere, which said nothing about where you are, on a
product whose work is moving between four kinds of evidence.

### 36.2 A sidebar beside the switcher

The sidebar lists the project's databases of every type (FD-003). The switcher in the header
stays: it is the sideways move where the sidebar is hidden, on a phone or by choice. Without a
project on screen, the sidebar keeps the one last opened, from `localStorage`. The lists share
their query keys with the project page, so the sidebar costs no request there.

Go to and the project list read the four database lists of each project, bounded at 25 and 12
projects. Go to always includes the open project and says when it left some out. An endpoint that lists databases across projects is the upgrade if a deployment
outgrows that.

### 36.3 Charts measure their panel

The charts were a fixed drawing scaled into its box, so a wide panel gave them blank sides and
larger text. They now read their width and draw to it (`lib/chart.ts`). The crash timeline drew
new groups as a line on a second, hidden scale over the report bars, where a crossing meant
nothing; they are now a row of bars of their own under the same days. Still no chart library.

### 36.4 One snippet at a time

The Collect and Integrate pages listed every runtime's snippet down the page. A reader has one
runtime, so they choose it. Every runtime is still there, one click away.

### 36.5 Fonts

Hanken Grotesk and JetBrains Mono replace Geist, bundled from Fontsource as Geist was. Mona
Sans was tried first and dropped: its tabular figures switch to a different, slab-like drawing,
which made every table and count look set in a second typeface.

## 37. Release 10: Email

December 2026. Email databases, built in the pieces of `docs/plans/email-release-10.md`; each has its
section here.

### 37.1 The content contract

Everything a message is made of before it is anyone's: the schema of a content, Markdown both ways, tags
and conditions, the compiler, the checks and Inlet's own words. It is pure code in
`packages/shared/src/email/`, imported as `@inlet/shared/email`, so that the interface converts and
validates with what the server sends with. `docs/EMAIL.md` describes it to those who write; this is why
it is so.

**The text of a block is stored as Markdown.** `{type: 'text', text: 'Hello **you**'}`, and not a tree of
styled runs. The two views of EM-400 then differ only in how blocks are delimited, and one rule makes that
lossless: a line of a text that would read as a block is written with one more backslash, which reading
removes. Rejected: a tree of runs, which needs an editor library to type in, a second grammar to convert,
and is what an agent writes wrong.

**Structure is paired before it is parsed.** One pass matches every fence and condition with what closes
it, then blocks are built. A recursive parser that backs out of an unclosed fence doubles its work with
each one, and a body is 512 KiB of whatever somebody sends. A line that is no block becomes a `broken`
block, which holds what was typed, compiles to a problem and is written back as it was: EM-407 keeps
drafts that have problems, and dropping the line, or turning it into text, would lose or send it.

**Tags are parsed once, and masked.** A scan of the source gives marks: where each tag stands and what it
means. Every other parser, of Markdown or of HTML, then reads a copy in which each mark is as many inert
characters, so offsets agree and a quote inside a fallback confuses nobody. Rendering concatenates a
compiled list of literals, values, addresses and conditions. It never looks for braces, which is why no
value can be read as a tag (EM-411).

**The place decides the escaping, at compile time.** Each value carries `html`, `text`, `url`, `mailto`
or `tel`, and a subject is put on one line as a whole, whether a value or the content broke it. A whole
address is a part of its own, with the attribute around it: when its value is refused, the attribute goes
with it and the link is text. A tag in the domain of an address is refused, since encoding makes a value
harmless as a component and not as the place a link leads to.

**Author HTML is refused or sent as written, never cleaned.** A sanitiser's output is safe if the next
parser reads it as the sanitiser did, which is where such libraries keep breaking. Here nothing is
rewritten, so the question does not arise: the tokenizer of parse5, which follows the WHATWG standard
state by state, says what every tag and attribute is. Elements that change how the rest is read (scripts,
foreign content, `noscript`, `template`) are refused in every case, so tokens alone decide and no tree is
needed. A condition must open and close in the same text or the same attribute, so that no choice of
branches changes how what follows is read, and a bare `<` is written `&lt;`, since a value or an empty
branch could complete it. A test renders thousands of random documents under hostile values and looks for
a script in what a browser would build. The raw HTML block is an allowlist on the same reading, balanced
so that it cannot close the table around it.

What the tokenizer drops is refused too, since the source is what is sent: a tag that never ends, and in
the raw HTML block an attribute written twice. Two blocks that each left a quote open once made an
attribute, `onmouseover` included, of a first name. For the same reason "is this value quoted" follows
HTML's own list of spaces and names, and not a regular expression's: `title=` then a no-break space is an
unquoted value, and `<p ="` begins a name.

**parse5 is the one new dependency.** MIT, no Node.js import, one dependency of its own (`entities`).
Rejected: regular expressions; `htmlparser2`, four dependencies, whose reading differs from a browser's by
design; DOMPurify, which needs a DOM the server does not have. Its `Tokenizer` is exported but marked
internal: the lockfile pins it, and the tests of `email-html.test.ts` would show a change.

**A link is a position.** Links of the content are numbered in `template.links`, with whether each may be
tracked, and `renderTemplate` takes replacements by number. It ignores one for a link that may not be
tracked, so EM-252 does not depend on the caller. The links of the footer are not in the list at all.

**Addresses and languages use the platform.** `URL` converts an international domain (UTS #46) in Node.js
and browsers alike, and `Intl` knows languages, regions and timezones. Rejected: a punycode library and
tables of codes.

**Contrast is computed, not checked.** Every text colour is the brand's where it reaches 4.5:1 on what is
behind it, else black or white, whichever reads: the rule of hosted forms (FR-139) for all text. An accent
too pale for a link leaves it in the text colour, underlined.

**The footer is Inlet's in `blocks` and `text`, the author's in `html`** (EM-402). So pre-flight reads the
HTML for its unsubscribe link in the text a reader sees and outside any condition, not in the source,
where a comment would satisfy it.

**What the PRD left open.** Do not track is `{untracked}` after a link and `data-untracked` in HTML. A tag
name alone in a test is false for empty text and for `false`, and true for `0`. `contains` on `tag` and
`list` means membership. `>` and `<` compare numbers, or dates. A mailbox takes the unquoted characters of
RFC 5322 only, which also keeps `,` and `<` out of a `To` header. Chinese is written in simplified
characters, Portuguese as in Brazil, and both serve every region of theirs.

### 37.2 Email databases

The fifth type follows the config databases of 34.2 where it can: the access functions, the shared Slack
plugin, the interface's shell. This is what differs.

**Four tables have no foreign key, and a worker empties them.** Deleting a database deletes its row, and
everything else by cascade. Measured on 300,000 messages with three events each and 200,000 contacts, on a
busy laptop: a cascade through messages and events took 14 s, about 45 µs a message, which is 10 to 20
minutes for the 26 million messages of the reference workload at 13 months. No proxy waits for that. Without them the
same deletion takes 2.5 s, contacts included. So `email_messages`, `email_message_events`,
`email_send_batches` and `email_provider_events` are emptied afterwards in batches of 5,000, at about
200,000 rows a second, by the way analytics databases already go (AN-004): the deleting transaction leaves a
record, and nothing can read a row whose database is gone. The record is kept for a day after the tables are
empty, because a transaction that began before the deletion may still commit a row. Rejected: cascading and
asking operators to raise their timeouts; a partition of messages for each database, which makes every
creation a change of schema; marking a database deleted and filtering every query.

Consequences: no message has a foreign key to its contact either, so deleting a contact is an update the
service makes, which it must make anyway to remove the address; and whoever inserts a message locks the
database's row first.

**Indexes were measured too.** A message that went through its states (queued, sending, accepted, delivered:
four versions of its row) costs 1.2 KB with its indexes, 0.9 KB compacted, and an event 285 bytes, against
0.8 KB and 0.2 KB estimated (Email PRD 9.3): the reference workload is about 39 GB. The
address and the provider's ID have hash indexes, 35 bytes a row instead of 130 and 89, because both are only
ever compared whole. Searching 200,000 contacts by a part of a name takes 45 to 65 ms without an index, so
there is no trigram extension to ask an operator for.

**No index is declared descending.** drizzle-kit writes `.desc()` as `DESC NULLS LAST`, and `order by
created_at desc` means nulls first, so PostgreSQL does not use the one for the other, `not null` or not. On
two million messages the first page of the log read the whole table: 150 ms with everything in memory,
against 0.05 ms from an ascending index read backwards, which also takes half the space, since times arrive
in order. `email-schema.test.ts` keeps the hot reads on their index. The log's filters by state and by
stream have partial indexes of the values that can be rare: looking for a failed message where none failed
would otherwise read every message.

**`email_message_events` is partitioned on the time Inlet recorded the event**, not the provider's. A late
or badly dated event then falls in the current month, and is not dropped with an old one. A month is created
as a table, filled with what the default partition caught, and attached: `CREATE TABLE … PARTITION OF` fails
when the default partition holds a row of that month. That partition is locked first, or an event being
written there meanwhile would make attaching fail. drizzle-kit cannot say `PARTITION BY`, so
`npm run db:generate` regenerated the baseline whole and rewrote one statement, and failed if it did not find it
(replaced by 38.1). When the schema had not changed it put the previous files back, because the migrator
goes by the time in the journal and would have run the same baseline again on a database that has it.
Rejected: a second migration, which 35.2 rules out, and a hand-edited baseline, which the next generation
would undo.

**Counters are rows of one dimension**, with a column for each outcome: the total of a sending, and the same
messages by language, recipient domain, sending domain, link or label. Rejected: a row for each combination,
which multiplies domains by links; and a row for each outcome, whose keys outweigh its counts.

**An opt-out has no "everything".** Hub 9.1 lists a list, everything, or a suppression reason. Leaving
everything is the suppression `unsubscribed_all` (EM-043), so a second name for it could only disagree.

**A lifted suppression keeps its row**, with the time of the lift: that is how a provider's older entry is
known to be older (EM-236).

**The guard's percentages, the hold and the link domain have their columns; the frequency cap, quiet hours,
the linked analytics database, replies and the welcome message do not.** Those come with the releases that
give them a meaning.

**A stored secret names its key and is bound to its place.** AES-256-GCM, with the table, column and row
authenticated: a ciphertext copied over another connection's does not open. The value carries a fingerprint
of its key, so a rotation knows what is left without trying each. `INLET_ENCRYPTION_KEY` refuses text and
counting sequences besides wrong lengths: 32 random bytes are readable text once in 10^10, and every example
and passphrase is, with the line break `echo` adds too. Rejected: deriving a key from any passphrase, which accepts a weak one in silence; and a
list of known examples, which is always one short. A secret no key opens is a warning at start and not a
refusal to start: a wrong key must not stop receipts that need none.

**A key that repeats a setting is not changing it.** The rows of 7.2 are checked on what a request would
change, so an agent that sends back the settings it read is not refused for one it left alone, and the
activity records only changes. Nor is a limit stored that repeats the operator's default, which would stop
following it.

**A failed query is logged without its values.** Drizzle's message holds every parameter and PostgreSQL's
`detail` the whole row, so one refused insert printed an address and the database's signing secret.
`serializeError` (`app.ts`) turns every error into its log line, for routes and workers, and leaves the query
and PostgreSQL's words. Rejected: catching in each route, as the erasure and config fetch routes do, which
every new route would have to remember.

**A project is not deleted while one of its email databases is sending** (`email_sending_in_progress`). EM-005
says it of the database; without this, deleting the project was the way round it.

**The activity names the key behind an invitation** (EM-150) in every email database the invitation opens: its
own, or all of the project's for an invitation to the project made by a key. `invitations` now records the
credential that created one, as Foundations 10.2 says.

**The list of MCP tools is decided in the server, by wrapping one handler** (EM-155). `McpServer` computes the
list; its handler is wrapped as it is installed, and leaves out the email tools while the project has no
email database, which costs two requests a listing. Rejected: `tool.disable()`, which is one state for a
stdio process that serves many listings and refuses the call as well; registering tools late, which the
endpoint, a new server for each request, would do from another place than stdio. A tool that was not listed
can still be called, and the API answers for it. When the project cannot be read, everything is listed: an
outage must not look like a missing capability.

**Magenta is the fifth hue**: `oklch(0.49 0.18 340)` in the light theme and `oklch(0.735 0.16 342)` in the dark
one. Contrast as text, on the page and on a card: 6.8 and 6.9, 7.1 and 6.6. It was chosen by distance from the
four hues, the brand's teal, and the destructive and success colours (OKLab, times 100): at least 12.9 in the
light theme, from violet, and 10.7 in the dark one, no closer than the closest two of the four were already
(11.4 and 10.8). Rejected: olive (7 to 10 from ochre and success) and cyan (6 from teal). No hue is left apart
from teal, violet and red under every colour-vision deficiency: magenta meets teal for deuteranopes in the light
theme, as violet met blue. The icon and the name are always there for that.

### 37.3 People

**What stops an address is in one table.** `email_opt_outs` has a row, by keyed hash, for each list an address
left and each reason it is suppressed for, contact or not, erased or not. Every writer goes through
`subscriptionChanged` or `suppressAddress`, so "may this address receive this" reads that table, the
subscription and the marketing pause, and nothing else. `email_suppressions` is what people read: when, why, by
whom. Rejected: asking both tables, where an erased address is in one only and each caller would have to
remember it.

**One SQL expression answers for one address and for 200,000** (`refusalSql`). The queue gives it a list of
messages, a segment gives it a table. Counting an audience of 200,000 contacts took 0.5 s at the median and 1.2 s at worst.
Rejected: a function in TypeScript for one and a query for many, which is two rules that drift.

**An address is locked before a contact exists.** An unsubscribe through an old link and the creation of a
contact at that address touch no common row, so each could miss the other and leave a person subscribed who
had just left. Both take a lock named by the address's hash (`contacts-transaction.ts`), then the contact's
row. Taking that lock out makes two tests fail, which hold one transaction open while the other runs. What
is left, two contacts taking one user ID, a constraint catches and the work runs again. Rejected:
serializable transactions, which would retry imports against each other for nothing.

**The day's figures of a list are written last.** Every subscriber of a list adds to one row a day. Written with
each change, two people joining the same two lists in opposite orders waited for each other: twelve at once took
40 seconds and ten of them failed. `contactTransaction` now keeps the figures and writes them before it ends, in
the order of the lists. Rejected: sorting the lists of a request, since "Also subscribe to" adds others on the way.

**Leaving everything is not a reason like the others.** A bounce, a complaint and a manual suppression change no
subscription. `unsubscribed_all` ends them all, on the contact who has the address or had it; otherwise lifting it by
rejoining one list would bring the others back. So `suppressAddress` does not accept it, by its type, and
`recordLeftEverything` is what a team's record or a file calls.

**The rules are checked against a second writing of them.** `email-consent-model.test.ts` plays random sequences of
everything that can happen to four addresses on the server and on a model written from the PRD, and compares them
after each step. It found that a team's record at a former address left the subscriptions in place, that a provider's
list brought back a lifted complaint after a change of address, and that a reason come back without a contact was
not shown.

**The unsubscribe that stops is the person's; every other writer asks `subscribe`.** `personJoins` is the only
function that forgets an opt-out, and only a public page calls it. `subscriptionChanged` writes and records,
and decides nothing: a mistake in it cannot bring anyone back, since the opt-out would still be there.

**A single request is all or nothing, a batch is not.** EM-024 says that a batch writes the contact and refuses
the subscription. For one contact an error with half the work done would have to be explained in each answer.

**Reads that may carry an address are `POST`.** Hub 7.1 lists `/contacts` for listing. A search text is often an
address, and a query string is in every proxy's log, which `serializeRequest` does not reach. So
`/contacts/search` and `/suppressions/search`, and cursors in the body as well.

**A refusal of tracking is treated as an unsubscribe.** EM-014 puts the choice "under EM-032", so nobody but
the person turns `refused` into `granted`. It is not an opt-out: deleting the contact forgets it, and a new
one starts at `unknown`, which is counted in total only.

**A list that asks nothing does not open one that asks.** "Also subscribe to" from a list with single opt-in to
one with double opt-in leaves the second `pending` and asks for its confirmation; in a batch it is left out.
EM-036 lets the confirmation cover the lists named, and here there was none.

**A complaint follows a person who has moved.** EM-023 copies complaints when the address changes. One about a
message sent before arrives after, for the old address: the kept hash of that address finds the contact, and
the present address is suppressed as well. A hard bounce is about the mailbox and stays with it. An entry
that a provider's list repeats every day follows nobody a second time: it may have been lifted there since. Once somebody
else holds the old address, what comes for it is theirs alone, except an unsubscribe link, which names its contact.

**The limit on contacts is counted once.** Counting a million rows takes a tenth of a second, so each process
counts a database once, adds and subtracts, and counts again when it reaches the limit, every ten seconds at
most. Contacts being created during a count can pass the limit by as many. Rejected: a counter in the
database's row, which every import would queue for; a trigger, for the same reason.

**Search has no index.** On 200,000 contacts with a page and a total, over HTTP: 107 to 126 ms at the median and
192 ms at worst for a text, 22 to 72 ms for the filters alone, against a budget of 300 ms. A parallel scan of
12,000 pages, whatever the text. A trigram index would need an extension from the operator and cost every write.

### 37.4 Templates, brands and media

**An SVG is drawn in a process of its own, which is killed after ten seconds.** librsvg opens no file and no
address for a drawing given as bytes, refuses entities and stops at 500,000 references; a test confirms
each. Time is what it does not bound: 4 MB of ordinary paths kept it busy for 17 seconds, and neither it nor
libvips can be interrupted in the middle of a tile. In the API's process that is one of the four threads
that images, passwords and file reads share. So the drawing runs in a Node.js process with an empty environment,
one at a time. Memory is the other thing librsvg does not bound: 500 bytes of nested groups fill 2 GB on the
way. On Linux the process therefore asks to be the first the kernel ends when memory runs out: in a container
of 400 MB the API was the one killed without that, and lives with it. Rejected: sharp's own `timeout`, which is
looked at between tiles; limits on the number of elements, since one path was enough; `ulimit`, since
Node.js reserves gigabytes it never uses; a worker thread, which cannot be stopped while native code runs.
At most twenty drawings wait, since each holds a request.

**No side is longer than 16,383 pixels**, the most WebP allows and so what screenshots have always had. 25
megapixels alone let through a PNG of 39 KB, one pixel wide and 20 million long, that the encoder, which writes
row by row, needed 25 seconds for, on one of those four threads.

**What an SVG may not hold is refused, not dropped.** librsvg would leave out a picture from elsewhere, an
embedded GIF or WebP, and HTML in a `foreignObject`, and draw text in another font or, in our image, which has
none, not at all. A logo that lost its name is found in the inbox. The text before the root element is cut off, so no DOCTYPE, encoding or style sheet reaches the parser.

**An SVG is drawn at twice its size**, up to 1,200 pixels. A drawing has no pixels of its own, and most
logos declare 100 to 200, which looks soft on every telephone.

**An animated GIF is copied block by block**: its screen, colours, timings, frames and repetition. EM-430
asks for it as it is and without metadata, and encoding it again changes its colours and its timing. The
size counted is the one its header declares, or a frame's own when it claims more: libvips answers that of the
frames, which let a screen of 4,000 pixels square with 900 frames pass as 40 by 30.

**Media is not under `/v1`** and has no ceiling per address, for the reason Email PRD 7.1 gives for tracked
images. Nothing is limited in its place: a key is 256 random bits, and a miss costs one read of an index.

**Where a file is used is searched when it is asked**, in the text of drafts, versions and frozen contents,
by its random key. A table of uses would have to be written by everything that saves content, and one writer
that forgot it would call a used file unused. "Sent" means that the template, list or sending which a
frozen content belongs to has a message, or a counter, which stays when retention has taken the messages: it
may warn for a version that nobody received, never the reverse, except for content given in the request of
one message, which is not searched.

**A template version keeps two contents**: the author's, to edit and compare, and the content version, which is
what is sent. Publishing and restoring go through one function, `freezeContent`, which knows nothing of
templates. The version's hash covers what it is frozen for, the renderer, the compiled content, the sender
and the tracking, so "an update is available" is one comparison: compile the published content again and
look at the hash. Rejected: comparing the times of changes, which offers an update after a brand was
changed and changed back, and misses a new layout.

**Restoring publishes**, as the matrix of 7.2 has it, and as a config rollback does. The draft follows only
when it had nothing unpublished. Restoring the published version is therefore the "update" that EM-453
asks to be offered, and it needs no route of its own.

**The last save sent again is accepted on the revision it had.** An autosave whose answer was lost would
otherwise show a conflict with oneself. Only that one, by the same person: any other save on an old revision is
refused, even when it asks for what is stored already. Its answer would hand over the new revision, and the
next save of an editor still showing the old text would erase a colleague's.

**The purpose of a template does not change.** It decides the tags that are allowed and what a published
version may be used for. Rejected: checking again at each change, for something a copy does.

**A preview's links lead to `preview.invalid`**, a name that cannot exist (RFC 2606). Rejected: `#`, which the
compiler refuses as an address, so previews would need a way round the code that sends; and real pages in
a harmless mode, which piece 10 would have to keep harmless.

**The values of one message may add 4 MB to it.** Forty thousand times one tag and a value of 10,000
characters are 400 MB, from a request a Viewer may make. The renderer refuses it, so the transactional
route is covered too.

**Starters exist in four languages**, English, French, German and Spanish: those their author could write
without a translation showing. They wait for the reading by a fluent person that EM-455 asks for.

### 37.5 The delivery core

**Three short transactions for a message, and no lock while a provider is called.** Claim: a lease of two minutes, taken
with `for update skip locked`. Attempt: everything is looked at again (EM-228), and the batch, its key and the hash of the
request are written. Answer: the outcomes. So `sending` holds two situations, told apart by `batch_id`: null means claimed
and never attempted, and such a message may still be canceled, skipped or given back; set means that the provider may have
it. An expired lease gives back the first and puts the second in doubt. A test kills a sending process 108 times, at eighteen
points between the claim and the record of the answer, and checks at the provider that no message was lost and none left twice;
another kills the whole server at random moments (37.18). Rejected: one transaction around the
call, which holds a connection to PostgreSQL for as long as the provider is slow; a job queue such as pg-boss, whose retry is
exactly what must not happen after a call without an answer.

**A message without an answer is `unknown` at once**, not after a wait. It is what is true, and an event may settle it at any
time. With a provider that remembers keys, the same request is then sent again under the same key: the batch keeps what the
render depends on, and the hash proves that the bytes are the same. If they are not, it is not sent. Rejected: rendering
again without a proof, since a key used with another body is refused by one provider and ignored by the next.

**An outage counts as ten failures, however many calls it cut.** Thirty-two calls may be under way when a provider disappears. Those that
fail after the pause has begun say nothing new, and do not lengthen it: the first try comes after 30 seconds, and only a try that fails
doubles the wait. Counting each of them made the first try wait ten minutes.

**Events are ranked, and never compared by time.** Hard bounce, soft bounce, delivered, failed, accepted: the higher one stays,
whatever arrives first, since the clocks of providers and the order of queues prove nothing. A test applies every order of
every set of events and expects one state. An event of a message that is `queued` again after an attempt settles it too:
the provider had it after all.

**A bounce that says nothing is outranked by the delivery.** One of undetermined class without an SMTP status is, in practice, an
automatic reply the provider could not recognise: Amazon SES reports its own out-of-office address so. Alone it counts as soft. With a
delivery it is information, whichever comes first: the message goes back from `bounced` to `delivered`, its counters with it, and its history says
`informational`. One that carries a status is stored as `soft`, so `undetermined` in a row means "said nothing" and needs no
second column. It counts toward the five soft bounces that suppress only from the next message on, since the news of its delivery may still be on
its way. Rejected: a rule in one adapter, since the others classify as badly; waiting some minutes before believing such a bounce, which settles
nothing when the delivery is later still.

**Counters are a function of the row.** `figuresOf(message)` says which figures a message counts in; each change writes the
difference between before and after. So nothing is counted twice when an event is repeated, and a recount from the log gives the
same figures, which a test does. Rejected: an increment beside each change of state, where one forgotten path is a wrong report
for ever; counting when a report is read, which 9.3 excludes at a million messages.

**The names in counters are bounded.** Recipient domains and labels are written by whoever sends, and each would be a row a day.
A sending counts by name the first 100 domains it meets besides 16 large mailbox providers, and an email database its first 200
labels; the rest are counted together under an empty name, so totals stay right. Labels are bounded over the whole database, because
their report adds up the templates: one is told apart in all of them or in none. Rejected: refusing a message for its label.

**Two lanes for each connection**, one for transactional messages and one for the rest, that share one budget of rate. The bulk
lane never takes the last tenth of the rate or of the daily quota, and a receipt never waits behind a batch. With 100,000
marketing messages queued, on an idle laptop, half the receipts were handed over within 69 ms and the slowest in 124 ms, while marketing
left at 466 messages a second with a provider that answers in 50 ms; in batches of 100 with a provider that takes 150 ms, 253 ms, 360 ms
and 535 a second. With the machine saturated by other work, the slowest took 1.5 s and marketing fell to 289 a second. The rate is kept in memory, as one API container is what we deploy; the quota is in PostgreSQL.

**`connection_not_ready` is for a pause whose end is not known.** During an outage or once a quota is used up, a message is taken
and waits, because the caller has nothing better to do and would lose it. When a person paused the connection, or the
credential is refused, only somebody's action helps, and the caller must hear of it.

**The provider decides through a contract**, one of seven outcomes for each message, and the queue never knows a provider's name;
a test looks for the names. The same suite of tests runs on every adapter. An event of a type an adapter does not know is
`informational`, so that a provider's novelty is never read as a bounce.

**A domain that receivers refuse for its authentication is paused, and its recipients are not suppressed.** It is tried again each
hour with one message, or at once when its records are found right. Otherwise a mistake in DNS would suppress a whole list. The one
message is taken by moving the end of the pause (`tryDomain`), so that neither the other lane nor the next claim sends a second.

**Values stand in for the fields of the contact.** `values.first_name` is used in place of the contact's: the request is about
this message. A value no tag reads and no template declares is taken, so that a backend may send one object to several
templates, and the answer names it in `unusedValues`: an optional value whose key is misspelt would otherwise show its fallback and
nobody would know. A value that a tag needs and nobody gave refuses the message.

**The critical ceiling begins where the ordinary one ends.** Critical messages use the ordinary allowance first, then 2,000 more
addresses. Counting them apart would let a key reach 12,000 with nothing critical in 10,000 of them.

**A message whose secret content expires is canceled** with `content_expired`: 24 hours after it was asked, a sign-in link must not
leave, and there is nothing left to send.

**What may have left is never said not to have.** A critical message on its way out a second time can still be refused, by a hard
bounce or because its contact was deleted. It goes back to `unknown`, not to `skipped`, which would say that nobody received it and
would leave the events of its first attempt unread. For the same reason it can no longer be canceled. One rule, in `writeMessages`.

**One message, one connection or one email database never holds the others.** A file that is gone fails its message; object storage
that does not answer makes only messages with files wait; a lane waits for an answer or for a new message, whichever comes first;
batches in doubt are rendered again beside the queue. The files in memory are 30 MB at most for all lanes: two hundred invoices of
5 MB, claimed at once, took a gigabyte. A provider's words are cleaned before they are written, since one byte PostgreSQL refuses
would lose the answers written in the same transaction, and put messages that had been accepted in doubt.

**Finding what is due does not read the queue of another connection.** Every email database keeps its test connection, which has no
stream once a provider is connected. Asking the queue "is anything mine?" for it read every row due: 1.7 s each second with 300,000
of them. Streams are looked up first, and the few messages bound to a connection have an index of their own.

**A quota counts what the provider took.** Messages it sent back (a 429, a pause, a refusal) are taken off again. While a quota of
any 24 hours stays used up, the same pause is prolonged at each check, and so announced once.

**A provider's words are shown without the links they quote.** Filters answer with the address they dislike, and that address may
unsubscribe or confirm (EM-092).

**The rate of a key is over all its email databases**, since a key can create one. The number of different addresses is for each, as
EM-079 says; a new database has only the test connection until a person assigns another.

**Tests leave in the lane of transactional messages, through the connection of the stream their content is for.** A person waits
for them, and what they test is that connection. The 50 of a day are counted from the activity, so no table is needed.

**Transactional messages are not in the activity.** The log has each of them with who caused it; one entry a message would bury
what the activity is for.

**The events of the test connection live in memory**, as a provider's would live elsewhere. A restart in the second between a
message and its event leaves it `accepted`.

**Errors of adapters are logged by their name and code only.** Their text quotes the request, and with it an address.

### 37.6 Segments, bulk actions, imports and exports

**A segment is one SQL condition, compared with a second evaluator.** `segment-sql.ts` turns a definition into a
condition over `email_contacts`, so a count, a page of contacts, a bulk action and an export are the same rule, and
an audience will be too. `email-segments.test.ts` evaluates random definitions on random contacts in PostgreSQL and
in 60 lines of TypeScript written from the PRD, which share no code. Rejected: evaluating in Node.js, which EM-067
excludes; a table of who is in which segment, which is wrong as soon as time passes.

**"Missing" is one idea: a negation is exactly the contrary of what it negates.** `not_equals`, `not_contains` and
`not_exists` are written `not coalesce(…, false)`, and every other rule is false without a value. An attribute of
another type is missing for a comparison: `"3"` is not equal to 3, so `not_equals 3` holds for it.

**What could hold for everyone by mistake is refused, not only what is unknown.** Every object of a definition is
strict, so `lits` in place of `list` is a mistake and not a wider rule. `not_equals` with a language, a domain or an
address that cannot exist, an attribute no contact ever had, a sending that was never sent and a list that has gone
are refused too: each would select everyone. So are `not_contains` with a character the field cannot hold, such as the
`@` of a domain, and a negation with a type the attribute never had, `not_equals "3"` where every contact has a number.
Names are compared as they are stored, without the space a paste brings. It costs one thing: a segment on an attribute
cannot be saved before the first contact that has it. A tag nobody carries is not refused, since "not tagged veteran" is
asked before the first veteran.

**A segment is checked at each use.** A list is stored by its ID, so another list created later under the same key
is not taken for it (EM-037), and one that has gone makes the segment `segment_invalid` in a search, a bulk action
and an export. Rejected: cleaning segments when a list is deleted, since removing the rule widens the segment.

**`last_opened_at` and `last_clicked_at` were added to the message.** "Clicked in the last 30 days" is about when
people clicked. The message had the first time only, so somebody who opened an old message again yesterday read as
"did not open". Events have it, but are kept 90 days against 13 months, carry no contact, and reading them for each
message of each contact took 16 s for 40,000 contacts with 130 messages. With the two columns and three partial
indexes, which hold only messages tracked individually, the same count takes 0.5 to 0.9 s. A machine moves neither.

**"Did not" asks whether we could have known.** It holds for a contact who accepts individual tracking today and
whom a message tracked individually reached in the window. Their present choice counts beside the message's, so
from a refusal on nothing individual is read, whatever has not been deleted yet.

Measured on 200,000 contacts, 268,000 tags, 300,000 subscriptions, 5.4 million recipients and 6.8 million messages, on
a busy laptop, PostgreSQL with its default 128 MB:

| Count | Time | Budget (hub 9.3) |
| --- | --- | --- |
| One attribute, or a part of a name | 20 to 35 ms | 1 s |
| Pro, on a list, with one tag or without another | 250 to 380 ms | 1 s |
| Fifty rules, `any`, none true, so that all are evaluated | 0.9 to 1.2 s | |
| `received` or `not_received`, in 2 days, 7 days or ever | 0.1 to 0.8 s | 5 s |
| `clicked` or `opened`, 30 days | 40 to 70 ms | 5 s |
| `not_opened`, 30 days | 0.5 to 0.9 s | 5 s |

The plan of the last one: the messages tracked individually in the window give the contacts, and for each of these
one probe of `email_messages_opened_idx` on `(contact_id, last_opened_at)`. With sequential scans forbidden, as 26
million messages would make the planner choose, it takes 0.5 s from `email_messages_tracked_idx`. A statement stops
after 20 seconds with `query_limit_exceeded`.

**A bulk action is a cursor, not a job.** Each request changes 500 contacts, one transaction each, and answers where
it is. Nothing runs when nobody asks, so there is no job to watch, to cancel or to resume after a restart, and the
interface shows progress by asking for the next batch. The cursor is signed with the database's secret over the
request it belongs to: the number was confirmed for that filter and that action only. It goes by time of creation and
ID, so contacts that leave the filter as they are changed are not skipped, and contacts created since are not reached.
It is signed over what the words mean too: who confirmed, the ID of each list and the definition of the segment. Without
that, a segment edited during a deletion deleted other people. The activity's entry holds the figures of the run, so one left
half-way shows it, and how many were changed is added there and nowhere else: a cursor sent back twice, whose answer was
lost, changes nobody twice, never more in all than were confirmed, and nothing once the run has ended. Rejected: a job table with a worker; one request for all, which a proxy cuts at a minute; one transaction
for a batch, which would hold the counters of a list against everybody else.

**The count is refused with `recipient_count_mismatch`**, the code of EM-151, since it says the same: this is not the
number you confirmed. And consent is asked for every subscription in bulk, not only on a list with double opt-in:
EM-022 says that it follows EM-018.

**An import writes each line and its own progress in one transaction.** The line written last, the figures and the
problems move with the contact or not at all, and the update names the line it moves from: a second worker, or one
that wakes up after its lease, finds another line there and its contact is not written. So there is nothing to count
again after a crash. That commit does not wait for the disk (`synchronous_commit`): if the server's crash loses it, it
loses both, and the line is written again. Rejected: checkpoints each hundred lines, which count the lines between
two checkpoints as "unchanged" the second time; many contacts in a transaction, against the lock order of 37.3, for little:
of the 19 statements of a line, 2.3 ms in all, `begin` and `commit` are 0.14 ms, and the day's figures of the list, held for a
hundred lines, would make everybody who leaves that list wait. Killing the worker 252 times and PostgreSQL 181 times
during 8,000 lines left the same rows, figures and refusals as a run nobody disturbed.

200,000 lines of 230 bytes, 46 MB, each with six fields, two tags, three attributes and a subscription: 513 s, 390 lines a second, with
other suites running on the machine. The process held 241 MB before and 243 MB at its peak. Uploading the same file took 1.2 s and
36 MB more; exporting the 200,000 contacts, 83 MB of CSV, 11 s and 90 MB more.

**The parser is our own**, 200 lines without a dependency. It holds one record and one chunk. A quote left open is
reported at the line it began on, and reading goes on at the next line; parsers that stop, or that read the rest of the
file as one value, lose thousands of contacts to one character. Tests cut random files at every place and compare.

**Only UTF-8 is read.** A file in Windows-1252, 1250 or Mac Roman is valid in each of the three, and the wrong one
turns "Zoé" into something plausible. The refusal names the line and what Excel calls the right format.

**Refusals are rows, without what they refused.** `email_import_problems` holds the line, the column and the reason. A
file in object storage cannot be appended to, so a list kept there would be lost or doubled by a restart; and a row that
quotes no address leaves an erasure less to look for. The person has the file, and the line in it.

**A language, a timezone or an attribute that cannot be read is left out and said**; anything that identifies the person
or says what they agreed to refuses the line. EM-014 says it of the first two; an attribute is of the same kind. A status
nobody explained refuses its line, because it may be an opt-out.

**`unsubscribed` without a list leaves everything.** The file does not say what they left, and the only mistake that
matters is to write to them.

**What a file says of who left is never passed over.** `list` for the whole file and a column for the same list are refused
together: the first subscribed those whose column said `unsubscribed`. A column named "status" is one even when none of its
words is known, and the import then does not start until they are explained: left out in silence, "Désabonné" was
subscribed with the others. ✓ and ✗ are words. A name or a tag too long is left out rather than costing the opt-out of its line.

**A CSV is neutralised where Excel cuts it, not only where we do.** With a semicolon as its separator, as in most of
Europe, Excel cuts a comma-separated line at each `;`, tab and line break of a value, within quotes or not, so that
`Acme;=1+1` runs. An apostrophe goes before each place, one more where there are some already, and the import takes one away:
any text comes back. The three columns that are not imported are named `contact.…`: an attribute cannot have a dot in its
key, and one named `source` was overwritten with `user` for everybody when the file came back.

**A filter that would be none is refused in an export**, as in a bulk action: `subscription` without its list, a filter
misspelt, one of `contacts` on `suppressions`. The file would hold more people than the person believes.

**The export is written for the import.** Each cell is reversible: an apostrophe before a formula, and one more before a
text that already begins with apostrophes and a formula; an attribute that is a text and looks like a number or a word of
JSON between quotes; tags as a JSON list when one holds a separator. Lists take three columns, for the state, since when and
the proof. A test imports an export of hostile values back and compares every table about people row by row, then into a new
database. What does not travel is what belongs to the database: IDs, how each contact came, when it was last written to. In a
new database, each consent record begins with what the person importing stated, as EM-018 asks, followed by the proof it had.
`pending` travels as it is: nobody is asked again.

**Suppressions and opt-outs are one file**, since they answer one question (EM-005). An opt-out of an address that was
deleted has no address any more; the JSON counts them. Rejected: exporting the keyed hashes, which are of no use without the
database's secret.

**Exports read page by page, without a snapshot.** One transaction for the whole would keep PostgreSQL from cleaning up for as
long as somebody's connection is slow.

### 37.7 Amazon SES

Read in the documentation, and tried against a real account in the sandbox, on December 24, 2026. `providers/ses*.ts`: `ses.ts` is the
adapter, its form and its policies; `ses-clients.ts` the AWS clients; `ses-send.ts`, `ses-events.ts`, `ses-setup.ts`, `ses-check.ts`,
`ses-domains.ts` one concern each.

**The clients are told everything.** The AWS SDK fills in what it is not given from the environment and from `~/.aws`, a host included, and
its SQS client calls the host written in a queue's address. So the region, the endpoint, the key, the retry mode and four more are
always given, and `useQueueUrlAsEndpoint` is off. A test poisons both places and looks at the request. Rejected: unsetting variables at
start, which other code may read.

**A request handler of ours sends the messages,** forty lines over `node:https`. What matters after a failure is whether
the request was written: before, it is `retry`; after, `unknown`, and a marketing message is then never sent again. The SDK's handler
reports a time-out while connecting and one while waiting alike. Ours marks an error raised before the TLS handshake ended, because Node writes nothing
before. It also closes a connection left alone for five seconds, since one the other end is closing puts a message in doubt. Closing the
client, as when an Admin changes a setting in the middle of a sending, lets the calls under way end: `agent.destroy()` would cut them and leave their messages in doubt. An
answer that AWS did not write, such as the page of a proxy or one cut short, is `retry` when its status is a refusal, and `unknown` otherwise. Rejected:
guessing from the code of the error, where `ECONNRESET` and an abort mean both. The calls of a check and of the set-up keep the SDK's handler and its three
attempts: SES takes one such call a second, and none does harm twice. `SendEmail` is called once.

**The check tries to send, from an address that cannot exist.** No call says whether a credential may send, or may switch tracking
off for a message (`ses:ApplyTrackingConfigurationOverrides`). A message from `check@inlet-check.invalid` is refused in any case, for its sender,
and the refusal says whether the permission was there. It uses none of the quota. Where the override is not permitted, tracking counts as off only
if the configuration set publishes neither opens nor clicks and the engagement metrics of Virtual Deliverability Manager are off. When SES
does not answer the question, as when it is busy, the last answer holds. The record
of the last check goes with each send, so that a restart does not forget which it was. If the permission is taken away meanwhile, the connection
waits a minute and is checked, rather than sending without the override.

**The proof of an event is the queue, and what it says of itself.** Whoever can write there passed the policies, which let in one
topic and one configuration set. An event that names another account or another set is refused, counted, and deleted, as is what
is no event: left there it would come back for 14 days. An event is known by the hash of its text, since the ID SNS and SQS give it is not
always the same when it comes twice.

**An event is stored without its headers and without most of its tags.** SES repeats the subject, the `List-Unsubscribe` address, which
unsubscribes whoever opens it, and the address of our server.

**A broken way of events does not stop the reading.** When the set, the topic and the queue are no longer linked, the connection loses
its proof, and with it marketing, but what the queue still holds is read.

**The return path stops nothing.** It is created with `USE_DEFAULT_VALUE`, and a domain whose return path is not found is `verified` with a reason. `partial` is
for one that sends without its DKIM signature, or that is told to refuse.

**Two connections on one account are noticed by its number,** taken from the queue's address or, before there is one, from the access key,
in which AWS writes it. That form is not documented, so nothing but the notice depends on it. Rejected: `sts:GetCallerIdentity`, a
fourth client and one more permission for a sentence.

**What the live account showed.**

- Both unsubscribe headers are kept as written, and `From` and `Subject` keep every character. Simple content takes the subject as UTF-8, and a
  name as an encoded word.
- A tag's value holds 256 characters of letters, digits, `_`, `-`, `.` and `@`; a message takes 15 headers; a file of 9 MB, 12 MB once encoded, passes in 1.5 seconds.
- Whether the DKIM signature covers both headers cannot be seen from the simulator. The signatures of SES published by others list both in `h=`; it is
  to be looked at in the first message to a real mailbox.
- `ooto@simulator.amazonses.com` gives a delivery, then a bounce `Undetermined/Undetermined`, and not `Transient/AutoReply`, as documented.
  `suppressionlist@` gives `Permanent/General`, and not `Permanent/Suppressed`. Both are read as they come. The first is then information by the rule of 37.5, and the message stays `delivered`.
- An unverified sender is named in the error by its address, with and without its name; an unverified recipient, in the sandbox, alone.
- SES writes "Successfully validated SNS topic" to the queue whenever a destination is created or changed.

### 37.8 Resend

**`node:https`, because `fetch` leaves one question open.** A name that does not resolve and a call without an answer both end at ten
seconds, in the same error. The first is tried again; the second may have left. Node writes nothing before the connection is
there and its TLS handshake done, and each request of `node:https` tells when that was, as the SES adapter also uses. Any doubt counts as written.
Rejected: `fetch` with the diagnostics channel on which Node announces requests, as this was first built. The channel is experimental,
speaks to the whole process, and its silence had to be trusted: two calls under one key at once were taken for one that never
left. Also rejected: Resend's own library, which hides this and may repeat calls.

**Only Resend's own refusals are believed.** Each of its errors has a name. The HTML page of a proxy has none, so it says nothing of
the messages and leaves them in doubt, under their key. Read as a refusal, a `413` to a repeated batch sent
everybody in it a second message, one by one, under new keys. For the same reason a conflict because the first call is still running
is `unknown`, and not `retry`, which would give the messages a new key.

**What is stored of an event is what is read from it.** Real events carry a `headers` field the documentation does not
mention, with our `List-Unsubscribe` link in it. Stored, it would let whoever reads the table unsubscribe people. The
subject and the sender are dropped too. A webhook hears of every message of the account, those of other applications included:
without our tag, an event keeps the ID, the type and the class of a bounce, and nothing that says to whom. One that carries the reference of
another email database's message loses what it says as soon as it finds none here. Rejected: not storing them at all, since a message
is also found by Resend's ID, and since those read from the list of messages have no tags.

**Tracking counts on the domains Inlet has on the connection**, and on no other of the account. A team may
use one Resend account for several applications and track in another on purpose. The contract passes the names to the
check for this, and the check answers those it found without tracking (`tracking.offFor`). The queue gives marketing and service messages of any other
domain no turn, so one that was added since the last check waits for the next. Rejected: refusing marketing for any domain of
the account that tracks, which would tell people to turn off what another application needs; trusting every piece that adds a domain to run a check first.

**A `partially_…` domain can be verified.** Resend uses the word for a domain that sends well and whose record for
tracking or receiving is missing, as on the account this was tried with, and for one that has one of its two CNAME records, which domains
have since August 2026 in place of an MX and a TXT record. The adapter looks at the DKIM and SPF records.

**A used-up month pauses until the next day**, and one message is then tried, as after ten calls without an answer: the others follow
once it is accepted without word of the limit (`tryOne`). The API says neither the limit nor the day it renews. Midnight is that of Resend's clock,
from the date of its answer: by ours, a second ahead, a quota just used up would have been tomorrow's. The limit the Admin enters is compared with the usage the answers carry, so it
also stops a plan that would go on and bill the excess. Rejected: waiting until the first of the month, which is not when a billing cycle ends.

**Only the webhook whose ID Inlet stored is ever changed.** One that posts to the same address and that Inlet did not
create is used if it is right, and otherwise named to the person. None is deleted, as EM-006 says. The check compares its signing secret with
the one stored: Resend lets a person replace it, and one copied wrong would refuse every event without a word.

**Missed events come from the webhook itself.** Resend keeps each event with whether it was taken, under the ID it is
posted with, so reading one again is harmless. When the webhook was turned off after days of failures there is nothing
to read there, and the last event of each recent message is used. Rejected: that list alone, which gives neither our reference nor
the class of a bounce. Long readings make two calls a second, since the ten a second are of every application of the account.

### 37.9 Domains, the link domain and the providers' lists

**Inlet never deletes a domain at the provider**, not even when asked. It would be deleted for every application of the account, and the policy for SES would need
`ses:DeleteEmailIdentity` on all of its identities. Deleting one here says that it stays there. Both adapters lost the operation, and the policy the permission. Rejected: a second question in the
dialog. It saves a rare visit to a console and puts a team's other mail one press away.

**The provider says whether a domain is verified; DNS says whether it is ready.** The two are shown side by side and never mixed: SES calls a domain verified without a
DMARC record, and our resolver may see a record before the provider does. `readyForBulk` needs both.

**"With alignment" is what DMARC means by it**: one of SPF and DKIM proves the domain of the From address. SES without a return path of the team's own passes SPF for `amazonses.com`, unaligned, and
DKIM for the domain. Gmail and Outlook accept that, so the domain is ready and SPF counts in the score, with a sentence that says it is not aligned. Rejected: asking for
both, which would call most working domains unready.

**The organisational domain is found by walking up**, `_dmarc.a.b.example.com`, then `_dmarc.b.example.com`, at most eight names, as RFC 9989 does, which replaced RFC 7489 in May 2026: the
domain's own record, or else the highest one found, unless one says `psd=n` or `psd=y`. The older rule needs the list of public suffixes, which is a dependency to keep up to date. Rejected: the nearest
record above, which is quicker and which no receiver applies when two names have one. A record without a policy is called wrong although the standard reads `none` in it, because Gmail refuses mail for it (`5.7.40`).

**The relative name comes from the zone**, found by looking for its SOA record. That is what a registrar adds by itself, and it is right for `example.co.uk` and for a subdomain with a zone of its
own. Not found, there is no relative name, rather than a wrong one.

**A DKIM alias without a key may be right.** SES gives three CNAME records and publishes one key at a time; the two others hold an empty text until it changes keys. Found on
a real account, whose working domains this check first called broken. So an alias has to lead where the provider said, and one of them has to have a key.

**Each inspection is bounded, whatever the records say.** Ten SPF lookups, eight names for DMARC, twenty selectors, two tries of two seconds, ten seconds in all; what is stored of a
record is 1,000 characters, ten records at most. An SPF record that includes itself ends at the tenth lookup, as for a receiver. `a`, `mx` and `exists` are looked up only to count those that lead nowhere: past two, receivers refuse the record.
Somebody may inspect 60 domains a minute. **Names of private networks are neither inspected nor followed from a record** (`internal`, `local`, `home.arpa` and the like): the answer would tell any Viewer what the
resolver of this server knows of its network.

**The interval doubles the last one**, kept in `check_interval`. A press of "check" begins again at a minute, since somebody has just changed something.
Domains of one connection are looked at one after the other: SES takes one such call a second.

**A refusal for authentication has a pause of its own** (`bulk_paused_at`), which the lane of transactional messages does not read. The provider's refusal of an unverified identity
(`paused_at`) still stops everything, since nothing would leave. They come and go apart, and so do their incidents: `figures.about` is `sending`, `verification`, `authentication` or
`authentication_pause`. The receivers of the last hour are counted from the messages, after the last time somebody resumed; no table holds the names of receivers.
Rejected: keeping them in the incident, where a domain of one person's own would name that person after an erasure.

**Records that were right when the pause began are believed an hour later**, and twice as late each time it comes back within a week, up to a day. Otherwise the check that follows at once would end the pause at once, and a campaign would go on being refused, a batch and a
Slack message at a time; and with an hour each time, one server that refuses every receipt would send 48 Slack messages a day. A person who presses "check" or "resume" is believed immediately. A key is not, for records that were right all along: it may not resume a domain (7.2), and an agent that looks into an incident would end the pause by its first check.

**Three receivers are three organisations.** Whoever has one domain has as many names under it as they like. The end of a name tells whose it is, two labels or three under `co.uk` and its like. Rejected: the
list of public suffixes, for a rule in which a mistake makes two receivers one and so pauses less.

**A refusal of a message that was delivered is not believed.** A receiver refuses before it takes a message, and whoever got one can read where its bounces go: a forged one in Gmail's words would otherwise
stop a team's marketing.

**Which refusals name authentication** is read from the documentation of December 2026: `5.7.20` to `5.7.27` (RFC 7372), Gmail's `5.7.30`, `5.7.32` and `5.7.40`, each also as `4.7`, by which Gmail first refuses for a time; Microsoft's
`5.7.509` and `5.7.515`; Yahoo's `5.7.9 Message not accepted for policy reasons`; and a refusal without a code of its own that names SPF, DKIM or DMARC, unless to say that they passed. Read as bounces, they would have
suppressed people for a mistake in DNS. Refusals for spam and policy that only mention a "DKIM domain" (`5.7.28`) have their own code and stay bounces.

**One domain the credential may not read is proven by a message.** A key that may only send cannot say whether a domain is verified, and a stream is not assigned without that. The provider
refuses mail from one that is not, in the SES sandbox too, so the first message it takes, a diagnostic for instance, settles it. Rejected: a checkbox, which proves nothing. `resend.dev` is refused as a domain, since Resend
takes mail from it to the owner of the account. What remains: SES also takes mail from a single verified address, so the guide asks for the domain, and its refusal of another address pauses the domain.

**The link domain proves itself with a signature**, over a random value and the host the request arrived under. A page that happens to answer 200, a copy of Inlet and an answer
recorded earlier all fail. The host is signed because the separation depends on it: a proxy that rewrites `Host` would serve the interface on the link domain. The key is derived from
`INLET_SESSION_SECRET` for this alone, so what the public route answers can stand for nothing else.

**A link domain is checked daily, and while it does not answer new messages lead to the deployment's own address.** A broken unsubscribe link is the worst outcome, since the person who wants to leave
reports spam instead, and it cannot be repaired in a message that has left. The deployment that makes the check is running, at the address its team uses, whereas a host that is no longer ours may answer anything. Where readers cannot open that address
(no HTTPS, a private network), links stay on the link domain: they work once it is back, and the others never would. One failure is asked again 20 seconds later before anything is
said, or each restart of the proxy or of Inlet would be an incident. Repeats go from a minute to an hour, not six as for a sending domain, because each lost hour is one of links that lead elsewhere than the team wants.
A batch that is repeated keeps the host its record holds: another would change its bytes, and the provider would send it twice or refuse the key (EM-222). Rejected: holding marketing until the host is back, which
stops a team for a fault that harms no reader; and falling back only for unsubscribe links, two hosts in one message, which filters distrust.

**Only `/e/` and `/m/` answer there**, by one hook on the root before any route. A link in a message is read by filters and strangers; the page where an Admin signs in should not be one edit of the
address away. Rejected: a list of what to refuse, which the next route would not be on.

**An address the provider suppresses and we never wrote to is a hash.** The list is of an account, and the account may serve a shop we know nothing of. The hash is enough to refuse the address, and says of nobody that they
exist. Such entries are inserted a page at a time; the others go through `suppressAddress`, one transaction a person.

**The lift of a hash-only entry asks about the provider.** Nothing remains that could say "lifted on this day", as a stored suppression does, without storing the address. And lifted here alone it helps
nobody, since the provider refuses the message. `false` is accepted, for whoever removed it by hand.

**The provider is asked before anything is lifted**, so that a refusal leaves both sides as they were.

**Daily readings ask for what is new**, with a day of overlap, where the provider can say it: a list of 100,000 takes a quarter of an hour at the pace Resend allows.

### 37.10 Public pages and tracking

**The pages are strings of HTML from the server**, one shell and a template tag that escapes everything it is given. A
page that acts for a reader must work in the browser of a mail app, without a script, for years. Rejected: the React shell of
hosted forms, which needs a script; a template engine, for five pages.

**The link is the authority, and nothing else about a request counts.** The token in the address proves that the message was
received. There is no cookie, so there is nothing for another site to ride on: a forged form needs the token, and whoever has
that needs no forgery. Each token is signed for one act, under the secret of one email database. A session of Inlet changes
nothing here.

**Each choice carries what the page showed.** The preference centre is one form with one button, and "saving one choice changes
nothing else" (EM-040) has to hold for a tab opened yesterday. So `was.…` stands beside every field, and only what differs from
it is written. Rejected: a form and a button for each choice, six on a telephone; comparing with the present state, which would
undo what was done in another window.

**A link to a former address can leave and can see nothing.** Whoever reads that mailbox may be somebody else. The page then has
one button, "Unsubscribe from everything", without a name, a list or an address.

The page of a confirmation that was used leads to the preferences, so every confirmation of a contact is deleted when
the address changes, and not the open ones alone. There is no undo on such a link either, and the page says what is true, that they
are unsubscribed.

**An undo gives back what was there.** On a public list anybody may join. On a private one the last consent record must be
the unsubscribe and the one before it a subscription: otherwise a link from years ago would put back somebody the
team had taken off. Leaving everything counts and is undone for a person who was on no list too. A press repeated by a double
click answers the lists that the first one ended, read from the consent records, or the undo of the page that the browser shows would
give back nothing.

**A page names what will happen.** A list may bring others (EM-036), but not to somebody who left them, and nobody who left
everything comes back to more than one. The page of a confirmation, the page after it and the wording kept as proof name the
lists that are joined, by the function that joins them.

**The secret of a confirmation is computed, not kept.** It is an HMAC of the message's ID; the table holds its hash. A batch
repeated after a time-out must have the same bytes (EM-222), so a random secret would have had to be stored in clear with the
message, where the log could show it. The seven days begin when the message leaves: the attempt moves the expiry in its own
transaction, so a message that waited a week still brings a link that works. Rejected: another secret at each attempt, which a
repeat cannot reproduce.

**The limits of EM-035 count messages, and follow the address.** One that still waits to leave blocks another whatever its age:
with a paused connection, one an hour would otherwise arrive as twenty at once. A deleted contact takes its address off its
messages, which then say nothing of whom they reached; so the confirmations of the last day are noted in
`email_confirmations_sent` as they go, by the keyed hash of the address, and forgotten a day later. Rejected: a hash on every
message, which an erasure would leave for thirteen months; a memory in the process, which a restart empties.

**A confirmation leaves from the transactional stream's present address, whatever was published.** Publishing freezes the
words, the brand and the name (EM-453); the address must be one that is verified today (EM-033). When the two differ, the content
version is copied with the new address. Rejected: compiling again, which would take up a new brand nobody published.

**Confirmations to many are counted before anything is written**, by one SQL condition used for a batch, a file and a
table of contacts. An import reads its whole file for it: a number confirmed must be exact (EM-151), and a person is waiting for it.
A key that reaches its ceiling half-way has the rest refused whole, since a subscription waiting for a message that never left would
look like a person who did not answer.

**A tracked link in total is an ID and nothing else**, the same for everybody. One tied to a person adds the message and a
signature. The image that counts opens is a row of `email_links` at position -1, so that both have one form, one cache and one
read. The address it leads to is only ever the stored one: nothing in the request is read.

**Whether an event is a person's is decided when it is written**, two seconds later, with the contact's row held. The
withdrawal holds the same row, so either the click is there to be deleted or it is written in total. A test runs both at once.
The rendering looks at the choice twice for the same reason: once to write the message, once in the transaction that lets it go.

**A withdrawal leaves the counters alone**, those of the messages tracked individually included. They name nobody, and a report
of last year must not change because a reader changed their mind.

**What waits in memory is bounded by links, not by readers.** Past 50,000, an opening or a click is counted in total and
together with the others of its link. Told apart by message, an outage of PostgreSQL during a large campaign would have grown the
process by an entry for each reader.

**Clicks are counted by what the link knows**: sending, stream, variant, language and link. A click tied to a person could also be
counted by wave and domain, and a table that held those of some readers and not of others would read as if the others had not clicked.

**A burst is corrected afterwards.** "More than half of the links within five seconds" is known at the last of them, and the first
may be written by then. The flush reads the clicks of the last seconds again and moves those of a burst to the machines, with the
counters and the first and last times. Rejected: holding events back five seconds, past the two of EM-254. A message with one link
has no burst. The delivery a click itself implies is not a time of delivery, or every second click would come "within ten seconds".

**Apple Mail's proxy is known by its bare `Mozilla/5.0`.** Its addresses change, and Inlet does not look at addresses. The rules
are in `machines.ts` with a version.

**Rate limits refuse no valid link.** Exempt routes are out of the platform's ceiling. What is limited is the tokens that are not
ours, everywhere, and the other pages for each client address, behind a named proxy only. Where the proxy is not named, everybody's
wrong tokens count together: whoever sends sixty a minute makes the page of another broken link say "too many requests", and
stops no link that works.

**Nothing happens to a message before it was accepted.** The acceptance is written once the provider's answer was read, a few
milliseconds after the delivery that a fast server reports. `eventTime` in `states.ts` places every event after it, so that
the log, the timeline and an export tell them in their order.

**Text on a page is never paler than the brand allows.** `brandPalette` makes the text readable on the card, just, and on
nothing else. So no text is dimmed, and everything stands on the card but the name of the brand, which has a colour of its own.

**`/held` waits for Release 11.** The automatic messages a key's call can cause in Release 10 are confirmations, which count toward
EM-079 and are refused beyond it. Nothing can be held yet, so there is no route, no tool and no hold; the two ceilings
are stored settings that nothing reads.

### 37.11 Reports and reputation

**The day of a counter is the email database's.** It was the UTC day. "Today" in New York at eleven in the evening is tomorrow in UTC, so a report of today would have missed what was sent a
minute ago. A figure can also be taken back later, on the day it was counted, so the zones an email database had are kept with when each ended (`previous_timezones`), and a moment
always falls on the same day. Rejected: counters by hour, or by quarter of an hour for India and Nepal, up to 96 times the rows for the total alone, and breakdowns by language and domain that would
still be cut at midnight UTC; refusing a change of timezone, which EM-003 allows.

**One reader for every report.** A sending is a condition over the counters. Waves and variants are read for all kinds, and are null where there are none, so that Release 11 adds where a
name is found and nothing else. The figures of a table carry their rates as numbers, and the whole carries each with its basis and a sentence: 117 domains with eleven sentences each
would be 200 KB for an agent to read.

**Null where nobody counted.** Whether clicks were counted is read from the content versions of the sending, not guessed from a zero.

**A few complaints make "watch" and take nothing off.** B.1 says that a rate lowers the score from 3 complaints or 5 bounces only, and that 85 is healthy only while complaints are below 0.1% and bounces below 2%.
Above those rates and minimums the penalties already bring the score under 85, so the second sentence can only be about figures below the minimums. The cause is listed with a penalty of 0, or the page would say "watch"
without a reason.

**Rates are compared in whole numbers.** `0.07% of 10,000` in floating point is above or below 7 depending on the figures. The guard acts "above" its limit, so exactly at it must be exact.

**The last hour is left out by looking at its events.** The counters are by day and a message accepted a minute ago has no news yet. Those of the last hour are found by their events, whose key begins with the
time, and taken off. Rejected: an index on `accepted_at` over 26 million messages for one page.

**What is given up counts as undelivered.** "Not delivered an hour after acceptance, bounces excepted" includes a message the provider took and later failed.

**The overall score has the DNS of the domains that sent**, each line at its worst. A domain added yesterday and not used yet lowers its own score alone.

**The effect of a sending is the score's own judgement of it**: `harmful` where its complaints or hard bounces alone would cost 22 or 16, the rates at which the score leaves "healthy", `watch` for any smaller cause.

**The guard on the transactional stream is a pass, twice a minute**, and not a check at each event: it stops nothing, so half a minute late costs nothing, and a receipt never waits for it.

**A warm-up day holds messages by not taking them.** The queue passes over a domain whose volume is used, as it does over a paused one, and the messages keep their place and their time. Rejected: moving them to
tomorrow. A campaign of 100,000 on the first day of a plan would be rewritten whole each night, and those moved after others of the same sending were claimed would leave in another order. The cost is that they are read past
each second and at each message queued: 13 ms for 100,000 beside a million others, here and in PostgreSQL's official image. With them, a receipt is handed over within 283 ms at the 95th percentile, in place of 179.

**The provider's refusals are given back to the day.** An hour of `429` would otherwise use up a day's volume with nothing sent.

**A paused plan still holds.** Pausing means that the day comes again. If it let everything leave, "pause" would be the most dangerous button of the page, and a key may press it.

**Whether a day advances is judged on seven days of the domain**, the window of the guard, whatever the stream: complaints come days after the message. A domain with a bad week repeats its day until that week is behind it.

**A key may advance a plan and not end it.** Advancing stays within volumes that were chosen. Ending, or `advisory`, leaves nothing to hold the mail. A plan's volumes cannot be edited: end it and start another, which is a person's, and so is raising a volume.

**The copy is a `ReplacingMergeTree`, marked in PostgreSQL.** Rows are read by their mark and never from a last position, since a transaction that began earlier may commit later. The insert comes first and the mark after, so a crash or a lost
answer copies twice and never misses; the event's ID ends the sorting key and the last copy counts. That also carries corrections: a click found to be a machine's, a bounce that said nothing. The mark is only set if the row is still what was copied.
Rejected: holding the rows locked during the insert, which would make a click wait for ClickHouse; ClickHouse's own deduplication of blocks, which needs the same rows in the same batch.

**Copy, then delete, in one pass of one process**, so that a deletion never overtakes an insert. An erasure is closed ten minutes after the last row was seen gone, in case an insert whose answer was lost arrives.

**An undone unsubscribe deletes its copy**, by the event's ID. The counter goes back, so the detail has to.

**The event store's rows of email databases PostgreSQL no longer knows are dropped**, and their keys never given again, as for analytics (31.5): restored from an older backup, PostgreSQL would hand an old key to a new email database.

**Detail shares the slots of analytics queries** and their limits of time and memory, so that a chart of emails cannot starve the rest.

**Detail counts events and not messages.** An outcome is one event, so counting them is exact but for a delivery that only a click or a complaint proved. Rejected: counting each message with any event that implies one, as the
counters do. By day it counts a message accepted on Monday and clicked on Tuesday and Friday three times, and over ten months of two million messages it needs more than the 768 MB a query may have.

**A share is never above the whole.** A figure counts on the day it came, so twelve people may unsubscribe on a day when three messages were delivered. `value` is null and `says` tells why: 400% is no rate, and moving the
outcome to the day its message left would change figures already reported.

**A timezone changes a second after it is set.** Whoever is counting at that moment reads the old zone, and a correction made later must find the same day.

**When a warm-up ends is estimated with the receipts of a usual day** taken off, the mean of seven: on a domain that sends 700 of them, a plan of 100 a day leaves nothing for a campaign, and "tomorrow" would be false for weeks.

**The event store keeps the ID of a contact who was deleted**, and erasure deletes its rows. EM-021 keeps the counts, and the ID is random: once the contact is gone nothing says whose it was. Rejected: deleting the rows
with the contact, which would take them from sendings whose reports still count them.

**A store without the table says so once** and is asked again every fifteen seconds, like one that is away. Rejected at the time: creating the table outside the baseline, which 35.2 rules out. The one upgrade in place now does it (37.20), so what is left is a store that refuses the table.

**Test databases of ClickHouse are created again when the baseline changed.** The migrator records a version, and the baseline is edited in place (35.2), so a test database would have kept the old tables.

### 37.12 Outbound webhooks and notifications

**Message events come from `writeMessages`, not from the history.** Every outcome of a message passes through that one function with the
row before and after, so the difference says what is new: a bounce heard twice is one event, and a hard one after a soft one is another.
`recordMessageEvents`, which piece 5 had offered, knows neither the person nor the list, and holds rows that are no outcome. Clicks are the exception, since each is an
event: they are told where they are written.

**What is told of people is kept until their transaction ends** (`announce`), then queued in one statement, as the day's figures of the lists are.
An import writes one transaction a contact, with several events each. On a busy machine the cost was within the noise: 4.5 to 6 s for 1,000 contacts with a webhook of
all events, 5 to 8 s without; 58 to 71 µs a message without, 75 to 83 µs with.

**An import, a batch and a bulk action cause the same events as one contact.** Rejected: leaving them out, as some services do. The receiver keeps a copy of who may be
written to, and a bulk unsubscribe it is not told of is mail to somebody who left. `source` tells them apart, and an endpoint chooses its events. The price is that
what follows a large import waits behind it in that endpoint. A lane for urgent events was rejected too: a second endpoint is one, already.

**The log has no foreign key and four indexes.** It grows with the mail, so a cascade over millions of rows would hold the request that deletes a webhook, and each insert would
check and lock the endpoint. The claim joins the endpoint, and `forgetOldDeliveries` empties what is 30 days old and what has no endpoint, which it finds by one index lookup for each. The index by contact went:
whatever names a person has the hash of the address, and a contact holds the hashes of its former ones. The one by hash is a hash index, less than half the size of the other.
A row is 585 bytes and its indexes 225.

**One queue, one claim, a share for each endpoint.** `claimSql` takes at most eight for each endpoint, one while it fails, and a hundred in all, those with the fewest
under way first. It reads each endpoint's own part of the index, so 500,000 rows waiting for a dead one cost another nothing. A failure holds the endpoint's slot for a second, so
that a program that is down is not asked for its backlog at full speed, which would use up the nine attempts of each. One endpoint that answers at once is sent
about 330 a second. Rejected: a lane for each endpoint, as the message queue has for each connection. There is no quota to pace, and nothing to order.

**A test and one sent again are rows of the same queue**, due at the epoch: before the others, and while the endpoint is paused or disabled, which is when somebody
wants to know whether the receiver works. So nothing leaves on the path of a request, and what will hold webhooks back after a restore has one place to be.

**A delivery sent again keeps its ID**, and is the same row. A receiver that has it drops it, which is what the ID is for. Rejected: a new delivery that names the first, for which the
schema had a column: whoever presses the button because a program lost its answer would have the event twice.

**While an endpoint is paused or disabled, its events wait.** FD-034 does not say. Dropping them would make a pause for maintenance a loss nobody sees. They are kept no longer than a healthy
endpoint's log, 30 days. A key can pause and not resume, as for a connection, since 7.2 does not list it.

**Three days are counted from the first failure since the last success**, and an endpoint is disabled by a failure and not by a clock. So one with little traffic whose only event failed is disabled at the next failure, days later.
Resuming and a new address start the count again.

**Every answer but a 2xx is retried, `410` and a redirect included**, as FD-034 says. Some services take `410` for "stop": a proxy whose upstream is gone answers it too.

**The status is the answer.** A body that is slow, endless, cut or a bomb is read up to 2,000 bytes within the same eight seconds, and a `200` before it is a success.

**Filters leave alone what they do not name.** A limit to one list applies to subscriptions and messages; `contact.created` is about no list and comes if it was asked for. Rejected: refusing whatever has no list,
with which a limit to a stream would silence every subscription of the same endpoint.

**Name resolution is the operator's**, as for Slack (21.6): an exact list of origins, and no look at where they lead. A block list of private addresses would refuse the most useful receiver, a program beside Inlet, and
can be got round between the look and the request. Plain HTTP is accepted to this machine only, for trying it out.

**Names for signatures.** `v1=<hex>`, several separated by commas, over `id.timestamp.body` with the secret as it is shown, `whsec_` included, so that nobody has to guess whether to decode it. The lines that verify one are taken from
`EMAIL.md` by the tests, so what is documented is what is proven.

**Slack: `notices.ts` is the only caller**, and an incident the only source, with `resolution` saying which end of it is announced (the column analytics had, `analytics_resolution`, whose name stays in the database: 37.20). Deleting a connection or a webhook closes its incidents
in silence, since nothing works again. What is muted is stored, not what is announced, so that a kind a later release adds is on. What looks like an address in a provider's words is taken out when the message is written.

**The guard of the transactional stream has its own kind, `email_transactional_guard`.** EM-123 has `email_sending_paused` for the guard, and that one pauses nothing (EM-261).

*Found by the review of this piece:*

**A refusal that lasts is announced once, whatever the account's check says.** A provider can refuse every message while its account looks well, as Resend does with a `403` that names no domain. The check of every 15 minutes
then ended the pause, the next message began it again, and Slack was told twice each time. As for a domain, a check nobody asked for ends only what a check found; otherwise it lets one message try, and that message ends the
pause when it is taken. A check a person asks for, and a new credential, still end it at once.

**What comes and goes is one thing.** A quota of any 24 hours frees a little at a time, so the connection truly works and stops every quarter of an hour. When a condition had ended within the hour before it began again, its next
end waits half an hour in the queue, and is taken back when it begins again: a day of it is four messages, not two hundred. The first end is told at once, since most troubles come once, and so is an end a person made and
another cause. Rejected: telling every end late, and a figure of flaps in the message. Domains are left out: piece 9 looks at them again later each time.

**A click that waits is deleted when the person withdraws their agreement** (EM-251), in that transaction. The log of what was sent stays its 30 days, as the PRD says; but an endpoint that was paused would have been told of an
individual's clicks weeks after they had said no.

**The claim's inner `limit` is a constant.** PostgreSQL takes a `limit` computed from a column for a tenth of the table. Beside a million waiting rows it put the claim above `jit_above_cost`, and the official image compiled it at
each look: 214 ms in place of 0.2, up to fifty times a second. No measurement on a developer's machine showed it, since the local binaries have no JIT; a test looks at the estimated cost instead.

**An address is stored as it is asked for**, so that `https://listed.example\@other.example/` is not shown as something else than where it goes.

### 37.13 Retention, erasure and restore

**Retention: batches of a thousand, a pause as long as each took, and never a wait.** Rows are taken with `skip locked`, so the pass waits for nobody and nobody for long. Each email database has its turn after each batch,
so one that lowers its retention does not hold back the others. Beside a campaign, among two million messages, a day (67,000 messages, the content of as many, 200,000 events, 67,000 batches) went in 6 seconds, with transactional
requests answered in 11 ms at the 95th percentile. Rejected: a nightly window, which a deployment of several countries does not have; partitions of `email_messages`, which the log, the queue and the reports would all pay for.

**Months of events are dropped once every email database is past them, and rows deleted before that.** The months are shared and the retention is each database's. `DROP TABLE` needs the parent for an instant, so it gives up after half a second and is tried a minute later;
`DETACH … CONCURRENTLY` is refused by PostgreSQL while there is a default partition.

**A message whose batch may be repeated keeps its content, even when its own outcome is known.** A batch is made again whole or not at all (EM-224). At 0 days, one member settled early would otherwise have left the others in doubt for good.

**Records of batches go after seven days**, as provider events do. Nothing reads them after one.

**The fact that a contact received a sending is written again when its message goes** (EM-142), with `on conflict do nothing`. Release 11 writes it when it stages; this costs nothing and makes a gap there harmless.

**An erasure finds a person, not a row.** The contact who has the address, else the one who had it, with every address Inlet can tell was theirs: former addresses are kept as hashes, and found in the clear in the messages and suppressions that still have them.
A former address somebody else has now is that person's, and is left. Messages to the address asked for go whoever the contact was then.

**Texts are searched for the address**: notes, incidents, the reasons of connections and domains, names of files, activity. They hold none by rule, and a provider's words break rules. The match is of the whole address, so
`ada@example.com.au` stays. Not searched: the content of messages to other people, as for `clientContext` (AN-183). A user ID is not looked for in texts, since one may be `1`.

The address is found as it is written in a text: in capitals, with its domain in its own letters, inside a link (`ada%40example.com`), between quotes, and in base64. `o'ada@example.com` is somebody else.

**Rules of segments that name the address are rewritten**, as RC-100 does in a config database: they hold for whom they held without that person, and for nobody more (EM-063). `not_contains` left out `dada@example.com` as well; while such a
contact exists the rule becomes nobody, since `exists` would have written to them. Rejected: naming those contacts one by one, which an `any` group cannot say.

**A label that names the address gets a name of its own**, `customer [erased-4f2a81c0]`, on the messages and on the counters together, so that every figure stays. One word for all would have merged the labels of two people.

**The example of a template's value is cleaned, and what a template says is not.** The first is data somebody pasted; the second is the team's, published, and may be the address readers answer to. The same holds for senders, webhooks, and the attributes, tags and
consent notes of other contacts. The preview and the answer say so.

**A test made of a contact is that contact's.** It goes to a colleague with the contact's name and attributes in it, and neither the address nor the contact of the message said whose they were. `shows_contact_id` does, for a deletion as for an erasure.

**What is copied from a message is read again once the address is held.** A message sent again was read, the person erased, and the copy written with all it said. The erasure and the copy now take the lock of the address, and one sees the other.

**Imported files are read, and deleted when they name the person.** Rewriting the file was rejected: it is there to be read again for seven days at most. An import that runs stops.

**What an idempotency key protects is kept, unless the key itself names the person.** Deleting them all would let a retry of that hour write to somebody who has just asked to be forgotten.

**The ceilings of a key forget the hash and keep the count** (EM-079), or a key could erase and write without end.

**Events nobody could match lose their payload once they are dealt with.** An erasure finds an event by its message; one without any could be found by nothing. Those still waiting are processed first, since one may say that the address bounced for good, which has to outlive the erasure.

**A message is written only while its contact is there.** A request read the contact, the erasure took it, and the request then wrote the first name into a message. `queueMessage` now holds the contact, and the transactional route begins again once without it.

**An installation ID lists no email database, and an address lists no other.** FD-033 has the preview list every database; one where the answer can only be zero would be noise, and an erasure selecting it a promise.

**The user ID is offered, not added.** An address may be shared by two email databases with two user IDs. Each is its own erasure, with its own confirmation.

**The hold is a condition on what leaves, in one place** (`releasedSql`): the lanes of the queue, the batches in doubt, the webhooks, the queues of events. Rejected: not starting the workers, since the interface, imports and public pages must work, and each email database is
released by itself; pausing the connections, which a person could resume without knowing.

**What was staged before the restore is told by time.** The first start under a label notes it, before a request is answered; a restart does not move it. What was accepted since leaves at the release. Marking everything `unknown` at the start was rejected: an operator who set the
variable by mistake would have lost a queue.

The time is made to tell them apart whatever the clocks say: a restored machine may be hours behind the one that made the backup. What is accepted under a hold is dated after `hold_since`, or it would have become `unknown` too.

**A label says nothing in another PostgreSQL database than the one it was written in** (`hold_labels_in`, the OID). The guide lets the label stay in `.env` after a restore, so the next one finds it there, and a tired person starts Inlet with a label
that was released: everything would leave twice, in silence. `dropdb`, `createdb` and a dump make another database, so it is held again. A snapshot of the volume does not, which the guide says. Rejected: the system identifier of the cluster, which
`pg_upgrade` changes and a restore beside does not. A label changed before the release counts as another restore, since nothing tells the two apart.

**The label is written last.** Batches of 500 messages become `unknown`, each in its transaction, and the release is the transaction that finds none left. Broken off, it goes on; 49,000 messages took two seconds.

**No batch in doubt is repeated after a restore, not even under its key.** The answer that the backup does not know may have been a refusal, after which the same messages left in another batch.

**The release waits for the providers' lists**, read whole when the server starts, and has them read again. It does not wait for a provider that cannot be read: the page says so, and mail would otherwise hang on it. The hold also stops Inlet from taking events out of an SES queue:
somebody who tries a restore on another machine must not empty the queue of the real one.

**Webhooks that waited leave after the release**, although some may have left before. They have the same ID, which is what it is for, and dropping them would lose the others.

**An import that was asking people to confirm is stopped by a restore.** It would ask again those it asked after the backup. One that asks nobody goes on: it writes the same thing twice.

**A key cannot send again what a backup brought back** (`restored_from_backup`), what was in doubt in it included, since section 11 leaves it to a person. Any message in doubt asks for `mayReceiveTwice` (EM-226), which the route lacked.

**Slack is not held.** What waited for it in the backup goes a second time to a channel of the team, for every type of database, and holding it would hide the news a restore makes.

**Removing the variable lets everything leave.** The alternative, a hold that outlives its variable, has no way out for an operator without an Admin. The log warns, and so does the guide.

### 37.14 The interface: People

**One parameter says what is open.** `?tab=people&panel=contacts&open=ctc_…`: the prefix of the ID says whether it is a
contact, a list, a segment or an import, over whichever panel led there, so that Back returns to it. Rejected: a
route per screen, since every other database page keeps its place in the query.

**A search is not in the address of the page.** It is often somebody's address, and a page's URL reaches the log of the
proxy on a reload. It is kept in memory for the way back from a contact. The filters are in the URL. For the same reason the
CSV export, a plain link, follows the filters and not the search, and its menu says so.

**The page that adds a contact looks for it first.** `POST /contacts` updates an address it knows. In a form called
"Add", that would overwrite somebody's name in silence.

**The words of a conflict are the interface's.** The API answers a program: "send `moveUserId: true`". `errorText` says the
same to a person for the few codes concerned, and the other contact is a link with its address.

**A bulk action is asked for its number as soon as it can be read**, and the number is on the button. The dialog asks for
the batches one after the other and keeps the last cursor, so "Go on" repeats the batch whose answer was lost.
When the segment or the list changed on the way, it does not offer to go on: the rest is a new question.

**Leaving a field commits nothing.** A tag typed without Enter became a chip when the field lost the focus: the page moved
under the pointer, and the press that had left the field was lost. What is typed is now counted when the form is
sent (`tagsOf`).

**A segment is edited as text and read back by `readSegment`.** The check of the server runs in the page, so a mistake is
at its rule while it is typed; what only the server knows comes back with the same paths. A rule the form cannot give
back exactly, such as `one_of` with `"3"` and `3`, is shown as it was written and kept. Rejected: converting it, which would
change whom it selects. Goals are not offered, since none exists before Release 11.

**The words of a `status` column moved to `@inlet/shared/email`** (`import-statuses.ts`), unchanged. The page shows what each
word means before the start, and a second table would drift.

**Everybody would be subscribed: said before the start, with the columns that are not read.** A column whose name may say who
left ("State", "Left on", "Désabonné") gets a stronger sentence. The name is a hint, not a decision.

**The code of People loads when it is shown.** `LazyPanel` wraps it, and answers a chunk that an upgrade removed with a
button to reload. `packages/shared` now declares `sideEffects`, without which one import of the segment check brought
the compiler and the HTML parser. The page every user loads went from 298.5 to 298.0 KB gzipped; People is 42 KB. The SDK builds to the
same bytes with and without `sideEffects`.

**Leaving with unsaved changes asks first (EM-405), so the interface has a data router.** `AskBeforeLeaving` (`components/unsaved.tsx`)
stands in the segment editor, a list, the fields of a contact, the columns of an import, pasted rows and a bulk action that runs. It covers
links, tabs, the back button and, in the browser's words, a reload. React Router blocks a move only under `createBrowserRouter`, whose
one route holds the `<Routes>` that were there. It costs every page 17 KB gzipped (315.6 KB). Rejected: catching clicks and `popstate` by hand,
which misses a way out each time one is added, and asking only on a reload. A save or a deletion passes `settled` to `go`, and is not asked.

**Two people at once: only what one changed is sent.** The fields of a contact and of a list are compared with what the form was
opened on, not with what was read since: an attribute the backend added meanwhile was read as one that this person had removed, and deleted. The rules
of a segment are one value, so before they are saved the stored ones are read again: when they changed, the page says so and offers to read
theirs or to replace them. `PATCH /segments/{id}` has no revision; the moment between the read and the write is left open.

**One press, one act.** `useAct` wraps every mutation of People: a button shows that it is busy a moment after the press, and a
double click made two lists, or told somebody that a deletion under way had been refused. **A bulk action stops when its page goes**: it went on
unseen after the back button, though the dialog said that it would stop.

**The keyboard keeps its place.** A dialog gives the focus back to what opened it, which Radix does for a `DialogTrigger` only; it
is corrected in `ui/dialog.tsx`, for every dialog of Inlet. What removes a line gives the focus to the button that adds one, what adds a line gives it to the line, and the way
back from a contact to its row. `ui/tabs.tsx` drops the second of the two events Radix sends for one click, which made Back need two presses.

**Tables scroll in their panel on a phone**, as elsewhere, except two: where columns are mapped, the choices must be seen, so the
samples went under the name of the column; and a segment without its rules is only a name, so they go under it.

### 37.15 The interface: Delivery and Settings

**The first-run path is a list read from what exists** (hub 5.1), not a wizard. Connect, hear news, prove a domain, create a sender, choose the streams, see a message arrive: `setup-steps.tsx`
works out from the connections, the domains and the senders which are done, and shows the one thing to do now. Once a stream leaves through a provider it is one line, and it goes with the first news of a message. DNS takes hours,
so whoever begins is often not whoever ends, and a wizard would have to remember where it was. It stands on Health, Connections and Domains.

**Nothing in the interface knows a provider.** The form, the steps to a credential (`credentialSteps`), the permissions, the policies, the names of what is created, how to use a template (`templateSteps`) and the help
are drawn from `GET …/providers` and `setup-events` (EM-216). A field that setting up events fills in is marked `bySetUp`, and a new connection does not ask for it. The regions of a provider are proposed and
not imposed: it adds some, and the pattern decides. A small table says for the code of a reason which card of the page puts it right; a code that is not in it shows its sentence without a button.

**`canStoreCredentials` and `canStoreSecrets` came to two answers.** `encryption_key_missing` was known only once somebody had pasted a credential and pressed Connect. The two booleans say it
before anything is typed, with the command that makes a key for whoever runs the server, and one sentence for whoever does not. Rejected: trying a write to see, and `/v1/health`, which is public.

**DNS records are blocks and not a table.** Each has a whole name, a short name and a value, every one shown whole and with its own button. In a table a DKIM value is cut, and what is
cut cannot be compared by eye with another console. The page reads the domain again every five seconds while something is missing; the server looks at the DNS on its own intervals, and
nobody's page makes it look more often.

**The score is shown as the subtraction it is.** From 100, each cause with what it took and what to do. Rejected: a gauge, which says how bad and not why.

**A form of the page says what stays at the provider before a deletion, and the page after it.** Before, from the deletion impact of the email database, by the ID of the connection: two of one name are common, and naming the
queue of the other, for a person to remove, would have cut its events. After, from the answer.

**A pause asks first and says what it stops.** EM-203 refuses new requests while nobody can say when the connection goes on, receipts included, and a Creator who pauses cannot resume. The page used to say that nothing is
lost. It now says how many messages that were accepted wait (`waiting`, counted to 10,000 by the queue's indexes, about 9 ms at that figure) and that the rest is refused. When they will have left is said of a sending (EM-227, Release 11) and of a
warm-up, and not of a paused connection, whose end nobody knows.

**What cannot be taken back asks first**, the next day of a warm-up included. **One press is one act** even when the answer is quicker than the second click of a double click, which used to press Resume where Pause had been: `useAct`
drops a click whose `detail` is above 1.

**A field follows what is stored until somebody edits it** (`useEdits`), and a save sends what they changed. Three figures of retention sent together undid what a colleague had saved meanwhile.

**The secret of a webhook belongs to the page of the webhook.** The creation leads there, so that a reload loses the secret and not the place: the form used to come back empty, and made a second webhook. The page shows how the
secret ends and offers to rotate it.

**What to create in the DNS is one list**, the proposed DMARC record included: whoever has the registrar's console open should not have to find it further down. What was found is folded away.

**A shorter retention asks first.** It deletes for good within a day (hub 8.1). The question names what goes.

**One question about unsaved work at a time.** React Router holds one blocker: with two `AskBeforeLeaving` on a page the last one drawn wins, and the question about a webhook's secret was never asked, because the form
under it had nothing to lose. A page with several forms gathers them into one.

**The settings left the page's own bundle**, with their code loaded on demand like the groups.

**The end-to-end server is started with `--import e2e/server-fakes.mjs`**, which points the real adapters, the DNS questions and the check of a link domain at local ports where a test starts the fakes of
`apps/api/test/setup`. The command line of `scripts/e2e-server.mjs` is the only way to it: no variable of a deployment can redirect a provider (EM-207). Rejected: a setting for the origin of a provider, even one refused in production.

### 37.16 The interface: Messages

**A block is its Markdown in a plain field.** What is typed is what is stored, so nothing can be lost between the blocks and the Markdown view, and the browser brings spelling, dictation and
the screen reader. How it looks is beside it, made by the server's renderer. Rejected: `contenteditable`, whose markup differs in each browser and has to be turned back into Markdown at every key; an editor
library, 60 to 150 KB with a document model of its own, between which and EM-403's blocks a translation could drift. A toolbar writes the marks, tags and conditions at the cursor, through the browser's own insertion. In a block, the fields of text have no frame of their own: the block has one, and boxes in boxes hid the words.

**Everything dragging does has a press that does it.** Up, down, into the block above and out of it are in a menu, and Alt, Shift and an arrow move the block one is in. The step goes through every list as it is read, so a block
can reach any place by the keyboard. After a deletion the focus is on Undo.

**Undo is the editor's own, for every act and in each language.** It was the browser's at first, with a button after a deletion. But the browser knows one field: after a copy, a move, a paste or a case removed from a condition, Ctrl+Z took a letter from
the text one had typed in before, perhaps out of sight, and left the act. The body is remembered before each act (`History`, `lib/email-blocks.ts`), typing being taken back up to its last pause, and the cursor goes to what changed. A body shares what
did not change with the one before, so 200 of them weigh little. The Markdown view keeps the browser's, which is right for one field. Not remembered: subjects, which the browser undoes, and what a page reloaded.

**What is pasted is read from its HTML** (`lib/email-paste.ts`). The plain text that Google Docs and Word give beside it has no links, no headings and one line break between paragraphs: an announcement written there lost its links without a word. The HTML is parsed
as an inert document and only blocks come out of it, with addresses of the four schemes of EM-408, so it brings nothing that could not be typed. HTML with nothing but looks, as an editor of code gives, is left for its plain text, which is Markdown. Pictures kept
by the other program are left out and counted out loud. Rejected: a library, for what 150 lines do.

**Leaving saves first** (EM-405). A question after each sentence, about what the next second would save, teaches to press "Leave and lose it". It is asked when the save fails or takes more than 0.8 seconds, and the page goes on by itself when it succeeds meanwhile.
What was refused for a reason that passes (no network, a server that restarts, a session that ended) is tried again every ten seconds, when the network is back and when one returns to the window; it is said in a corner too, since one writes far
below the title. A session or a database that cannot be read again leaves the page as it is: it used to take the editor away with what was in it.

**What is on screen is never replaced by an answer.** A save answers the content in its canonical form; writing it back would move the cursor. The editor keeps what was typed and the revision. It is replaced only when somebody asks
for the other version, or when nothing is being typed and a colleague saved. Tested: Markdown being typed, which is not yet a block, stays as it is.

**A conflict offers four ways, and compares first**: read theirs, keep mine as a copy, replace theirs, or go on reading. A save refused as old whose content is the same as ours is our own, its answer lost, and is taken for a save.

**The previews are pages without a script, in `<iframe sandbox="">`, and with a policy written before them.** The sandbox alone lets a page load pictures and fonts, and follow a link inside the frame. The policy, first in the document so
that nothing the message holds precedes it, allows no request but the pictures asked for; every link asks for a new window, which the sandbox refuses. Rejected: `allow-same-origin` with a listener on the clicks, which trusts the
content with the origin of the interface.

**The dark preview rewrites the media query.** A frame takes the theme of the reader's system and cannot be told another in every browser. `prefers-color-scheme` becomes a condition that holds or does not, in the preview only.

**A word wider than a message is broken** (`word-break: break-word` on the two cells of the layout). A table grows with what cannot be broken: an address written out in a text widened the whole message past a phone, and past the 600 pixels of EM-404.
`overflow-wrap` alone does not shrink a table. Not yet seen in the clients of EM-404, as the rest of the layout.

**The address searched in the log is in memory**, as in People (37.14), and the filters are in the address. What is searched is chosen by hand (address, user ID, message ID, provider's ID), since a user ID may look like any of them; only an ID that begins
with `msg_` is recognised.

**The key of a template is changed on a page of its own**, not autosaved: it breaks the code that uses it at once. The question says when it was last used, and that the ID goes on working.

**The code samples are run by a test as they are printed.** They use `delivered@test.inlet` and an environment variable for the key. What a key can do while key sending is off is said there, where whoever meets the question is.

**`onTestConnection` in the Overview, and the two additions to the preview.** A Viewer may not read connections, and must still be told that nothing is delivered. A brand and a confirmation could not be previewed before they were saved, or with
the name of their list. Rejected: saving a hidden draft of each.

**The link from a user ID to a contact is a route of the project, asked apart**, so that a profile never waits on it. It needs no role in the project: it answers only from the email databases the caller may open, and an empty list otherwise, so that it tells nobody that
a project exists. It never holds an address.

**What a request wrote is kept beside what was made of it, on the message** (EM-422). A message with inline content has no content version: its compiled content is on its row. The source joins it there, so that retention, an erasure and the first
outcome of a secret message, which empty that column, take it with no rule of its own; with `storeContent: false` it is never written, not even while the message waits. A message sent again carries it on.
Its cost is the text once more, in each language given, for as long as the content is kept. Rejected: the source on `email_content_versions`, which live as long as the database (EM-253) and are never of an inline message, so that it would have needed a deletion of its own;
making blocks again from the compiled content, which has lost them. A message sent with a template leads to the template, whose versions have the source; when the template was deleted, its content was deleted on purpose, and the refusal says so.
The values become expected values with the types they had and empty examples; a time needs a valid one, so it is fixed. What the backend wrote in the text itself cannot be told from the team's words: the dialog and the documentation say to look for it.

**What a page weighs** (gzipped): the script everybody loads 318 KB, 2 more than before email's Messages; Overview, reports and log 15 KB; the editor with the Markdown parser, the checks, undo and paste 36 KB and the other pages of templates, brands and media 12 KB,
both on demand. The words of the 18 languages are not in it: the server has them.

### 37.17 Loose ends

**JIT is off for Inlet's connections.** PostgreSQL decides to compile a query by its estimated cost, and beside a long queue that has little to do with the work. Measured on `postgres:18-alpine`, with 2,100,000 messages of which 700,000
waited, all held back by a warm-up or a pause: the claim was compiled at every look (105 functions), and so was the score (125 functions, 19 to 54 ms of each read). The webhook claim with its limit computed, as it once was, took 21 ms compiled and 0.4 without, beside a million waiting for one endpoint. None is
compiled now. The constant limits of 37.12 stay: they are right by themselves.

- *On connect, and for the role.* `createDb` says `set jit = off` in the pool's `onConnect`, awaited before the first query. Behind a pooler that shares connections by transaction it reaches one of several: through PgBouncer with four
  server connections, one had it. So `runMigrations` also writes it for the role, in this database alone, which reached all four. Each covers what the other misses: a role that does not migrate, a connection that was open before.
- *Rejected*: the startup option `-c jit=off`, which PgBouncer, and so Neon's pooled address, refuses with `unsupported startup parameter`; `set local` in the statements concerned, which must each be found first; `alter database`, for which one must own it; a line in
  `docker-compose.yml`, which a managed server does not read.
- *A refusal keeps nothing from starting.* The setting for the role may be refused, or written by two starts at once, of which PostgreSQL fails one. The log says so once, at startup.
- *Nothing relied on it.* The local servers have no JIT (`pg_jit_available()` is false), so every budget of the other capabilities was measured without. Of their largest reads one was compiled, the crash overview over 1,800,000 rows: 1.52 s with, 1.55 without. The timeline, the
  count and the search of 500,000 responses never were. PostgreSQL 19 has it off by default.

**A lost connection to PostgreSQL ends its query, not the process.** Nobody listened to the errors of the pool's connections, and Node ends a process for one: a restart of PostgreSQL restarted Inlet, and so would a connection
lost during `set jit`. `createDb` listens, on the pool and on each connection, for one lost between two queries of a transaction. The query says so to whoever asked, and the next opens another connection.

**The queue looks less often at what is held back.** With 700,000 marketing messages held by a pause or a warm-up, finding that none may leave read them all, each second and at each receipt: 80 ms on `postgres:18-alpine`, and 0.35 to 1.7 s in a table of 2,100,000.
A bulk lane that finds everything held comes again after twenty times what the look took, thirty seconds at most, or at once when what holds the messages changed: a domain resumed, a day of warm-up begun. That is about a twentieth of one processor whatever the length of
the queue; a look in between takes 5 ms. Receipts have a lane of their own, which never waits for it.

- *What it costs*: the first marketing message of another domain may wait those seconds, while the others are held. It leaves at the usual pace after that.
- *Rejected*: an index by domain, one more entry at each insert and each change of state of every message, for a queue that is rarely held.

**A form that cannot be read is the sender's mistake on every upload.** `lib/multipart.ts`: `readUpload` for the routes that hold a file in memory (screenshots, through a key and through a hosted form, logos, the media library), `fromForm` around the stream of an import. All but the media library
answered 500 to a form cut short, without a boundary or with two files, and to a JSON body. Only what the form itself throws becomes a 400: an object store that fails in the middle of an import stays a failure of the server.

- *One answer for a second file.* The library's own depended on when it came: `413` with its words when it followed the first, and an import kept the first and said nothing of the second. An import now reads the form to its end before it keeps the file.
- *An empty image, or one cut short after its header, is `unsupported_image_format`.* Both answered `500 upload_failed`, which tells an application to send the same bytes again.

**The activity of a config database has the index its reads ask for**, `(config_database_id, id)`: they go by the identity, never by the time. It was `(…, created_at desc, id desc)`, which nothing used: for a database quiet since 100,000
entries of others, a page read and threw away those 100,000 (5.6 ms, 1,023 buffers), and reads 51 now (0.04 ms, 13 buffers).

**What a link gives back is bounded, ten times an hour; leaving never is.** Whoever holds a link could leave and return without end, a consent record each time. An undo counts, and so do a list joined and an agreement to tracking in the preference centre, since the same loop runs through its form.

- *By message*, the unsubscribe and the preference link together. By address, somebody with an old forwarded message could keep the person from returning through their own; by token, the two links would double the count.
- *In memory*, as every limit of these pages (hub 7.1). A restart forgets it, which costs ten records.
- *A form that does both is saved in part*: past the bound, what it leaves, refuses or says of the person is written, what it joins is not. The preference centre comes back as it now is, with `429`, "too many requests" and how long to wait. Refusing it whole would refuse to let somebody leave.
- *Nor does any other limit refuse to let somebody leave.* The preference centre was limited for each address, its button "Unsubscribe from everything" included. Leaving, everything or a list, is now neither counted nor refused there. Past that limit a form that also changes something else is saved for the lists it leaves alone.
- *The page says the true wait*, "Wait 55 minutes, then try again." One string more in 18 languages, whose minutes `Intl` writes with their plural.
- *The hour is not the time of day*, but the clock of the process: somebody who sets the server's back would otherwise refuse an undo until it caught up.

**The answer of a Slack webhook is cleaned before it is kept.** One with a null character could not be written as the reason, so the message stayed due and was sent again each minute, and the rest of its batch waited. Found by looking for the class; no other worker keeps a
text from outside as it came. No other computed limit and no startup option was found in the older capabilities.

### 37.18 The acceptance audit

`docs/plans/email-release-10-acceptance.md` has every criterion and requirement with its evidence. Three defects came out of it.

**The ceiling of a key is counted again only once nobody was added for ten seconds.** The figure is kept in memory, and read again
from PostgreSQL when it reaches the ceiling, because a request that failed leaves it too high (37.5). That read does not see what other
requests have not committed yet, so a burst of forty at once let a few more people through: 12,004 for a ceiling of 12,000. Adding
somebody now puts the count off. Rejected: a lock for each key, which would make every message of a busy backend wait for the one before.

**The bound on sending domains is the operator's**, `INLET_EMAIL_DOMAINS_MAX`, as EM-007 says of every bound it names. It was a constant.

**A transactional request can name a version of its template** (EM-421). `version` was in the PRD and not in the route, which ignored it
and sent the latest. The answer to the same mistake elsewhere was considered, refusing every field a body does not know: the other routes
ignore them too, and a client that sends one more than this version knows would break.

**The probes read what they check against.** The routes come from the OpenAPI document, the error codes and the tools from the PRD itself:
a route, a code or a tool that is added without its line in the test fails it. Release 11 moves the names of its tools out of `LATER_TOOLS`.

**Every route a key may call is reached by a tool, and a test says so** (EM-154, FD-021). The audit found ten operations without one. Three became tools: `delete_email_brand`, `update_email_media`,
`set_email_return_path`. The others are an argument or a part of the answer of a tool that did the same work already, because each tool in the list costs every agent that reads it: `delivery` of
`check_email_content` for the rows of the pre-flight, `copyOf` of `save_email_segment`, `readSuppressionList` of `check_email_connection`, `sendConfirmations` of `import_email_contacts`, and the link domain, the
labels and the figures of a restore in the answers of `list_email_domains`, `list_email_attributes` and `get_email_database`. The acceptance test reads every request the tools make as a route of the
OpenAPI document; one that no tool reaches needs a line with its reason. Rejected: comparing the paths written in the sources of the tools, which proves neither that they are asked for nor that they answer.

**`import_email_contacts` is annotated as destructive**, all of it, since an annotation belongs to a tool and not to a call, and a call may write to many people (EM-156). A client that asks before such a tool
now asks for the upload too. Rejected: a tool of its own for an import that asks, which would repeat its twelve arguments.

**Batches and bulk actions renew the planner's statistics, as an import does.** Until PostgreSQL has gathered them, up to a minute later, it plans for the tables as they were and compares every contact with every
other: 3,000 new contacts took a count past its 20 seconds. `contactsWritten` renews them once 1,000 contacts and a tenth of the table were written, which is autovacuum's own share, so that a
million contacts sent a thousand at a time do not pay for a thousand analyses. A table that is being vacuumed is left alone, and a failure is logged and changes no answer. Rejected: writing that one count so
that its plan depends on nothing, which was tried and works, but leaves the filter by tag, the segments and every later query with the same fault.

### 37.19 The last verification: load, Docker, the real Amazon SES

**Marketing and service messages leave at 400 a second at most, every connection together** (`pacing.ts`). Without a pace, as on the test connection, the reference campaign left at 1,444 a second on 2 vCPU,
and took the processor of everything else: a receipt was answered in 138 ms at the 95th percentile beside a page of the interface a second, and in 2.3 s with 300 config fetches and 30 crash reports a second as well, which themselves took 1.3 s. Hub 9.3 asks for
300 messages a second and that the rest keeps its budgets. With the pace the same campaign takes four minutes in place of one, and all of them hold. Receipts are not in it.

- *Shared by the connections*, since they share the processor: two campaigns at once leave at 200 each.
- *Counted with a clock that is never set* (`performance.now()`), as every pace of a connection now is. With the clock of the day put back an hour, a provider that had asked to slow down for two seconds would have been left alone for an hour.
- *A constant.* A large host that has to send faster needs it to be the operator's (Foundations FD-032), which is one line in `env.ts` once somebody asks.
- *Rejected*: a rate for the test connection alone, since Resend takes 1,000 messages a second in batches and would do the same; smaller slices of rendering, since the time goes to PostgreSQL as much as to the event loop.

**Measured on the bundled stack held to 2 vCPU and 4 GB**, without ClickHouse, with `scripts/email-load.mjs` (`CONTRIBUTING.md`, "Load tests"), December 24, 2026: `postgres:18-alpine`, RustFS and Inlet pinned to the same two processors of
Docker's virtual machine on an Apple M5, with 1.5, 0.5 and 1.5 GB; 200,000 contacts, 2,000,000 messages of the last month, 5,400,000 past receptions of campaigns, 4.3 GB. The client ran on the same laptop, outside the two processors. Another project's test suites used it too,
so each run notes the load average, and what missed was repeated in a quieter minute. The runs beside the campaign also open a page of the interface each second.

| Budget of hub 9.3, 95th percentile | Asked | Measured | Load average |
| --- | --- | --- | --- |
| Transactional request answered, the campaign, 300 config fetches and 30 crash reports a second running | 100 ms | 57 ms; 49 ms on the server | 2 to 7 |
| … the campaign alone running | 100 ms | 44 ms on the server | 3 to 16 |
| … 100 crash reports a second, without a campaign | 100 ms | 16 ms | 3 to 4 |
| Handed to the provider, the same three running | 2 s | 91 ms | 2 to 7 |
| Staging 100,000 recipients | 30 s | 1.8 to 1.9 s for the insertion of the rows alone: the rest comes with Release 11 | 2 to 8 |
| Rendering and queueing | 300 a second | 400 a second, the pace; 1,444 without it | 2 to 7 |
| Segment count: an attribute, a list and a tag | 1 s | 138 ms | 3 |
| Segment count: did not click in 30 days; never received | 5 s | 488 ms; 690 ms | 3 |
| Contact search | 300 ms | 114 ms | 3 |
| A sending's report, over 30 days; over everything | 300 ms | 22 ms; 55 ms | 3 |
| An outcome in the report, from the moment the provider took the message | 10 s | 2.0 s | 2 to 7 |
| Memory added by the workers | 150 MB | 72 MB with the pace, 107 MB without | not a matter of load |
| Beside the campaign, 30 crash reports a second (Crash Reports, section 11) | 50 ms | 40 ms on the server | 2 to 7 |
| Beside the campaign, 300 config fetches a second (Remote Config 9.4) | 10 ms | 0.5 ms on the server | 2 to 7 |
| Beside the campaign, a contact search; the report of a sending | 300 ms | 224 ms; 26 ms | 2 to 7 |
| **Missed**: the campaign, 2,000 config fetches and 100 crash reports a second, a request answered | 100 ms | 131 and 342 ms on the server, in two runs | 2 to 7 |
| **Missed**: the same, a crash report | 50 ms | 21 and 37 s | 2 to 7 |
| The same, a config fetch | 10 ms | 0.5 and 0.8 ms | 2 to 7 |
| **Missed**: 2,000 config fetches and 100 crash reports a second without a campaign, a crash report | 50 ms | 87 ms at best, seconds when anything else ran on the laptop | 3 to 6 |

**The campaign does not hold beside the crash and config load tests at their own targets on this host, which hub 9.3 asks for.** Alone, 100 crash reports a second are answered in 10 ms. 2,000 config fetches a second take a whole Node thread there (75 to 105% of one
processor), and a crash report is a dozen round trips one after the other under the lock of its database (§24), each of which waits for that thread: at 100 a second there is no room left, without a campaign already. Lifting the cap of the crash database changes nothing, though
a full one costs three times as much (129 reports a second at most on this host, against 374: each evicts another, CR-080). Two ways out, neither taken here: a second process, or the ingest without a lock that §24.11 names. The reference workloads, a few hundred
fetches and well under 30 reports a second, hold.

**Reports of one crash database wait for one another in memory and no longer with a connection each** (`inLine` in `crashes.ts`). They held up to nine of the ten connections of the pool, all waiting for the same row, so that a crashing application made everything else wait: a receipt took
11 s at the 95th percentile beside 100 reports a second, on a laptop that was busy for a minute. Two at once now: the one that writes, and the next, whose connection already waits for the row. As fast as before (between 200 and 370 a second either way, alternating the two builds), and a read beside
a burst takes 3 to 5 ms in place of 140. The price is in the missed row above: with the three loads at once, reports are what waits, tens of seconds, where receipts, searches and reports all waited before (receipts 637 ms and 1.6 s, reports of crashes 358 and 755 ms). *Rejected*: five connections, which gave the same
in the same run; a larger pool, which would only hold more of them.

**A limit the operator raises is the one that counts.** The platform's ceiling of 1,000 requests a minute of one key came before the limits of a key on sending (`INLET_LIMIT_EMAIL_SEND_PER_KEY_MINUTE`) and on crash reports
(`INLET_LIMIT_CRASH_PER_KEY_5M`), which may be raised to 100,000: past 1,000 a minute raising them changed nothing, and nothing said so. The two routes now have a ceiling that follows their limit. Found because the crash load stopped at a thousand.

**Where the event store never was, a report says what would enable it; where it is away, that it is away.** The bundled stack always names its ClickHouse, whose service starts only with the `analytics` profile, so the hourly detail answered
`analytics_unavailable`, "try again shortly", for ever, on the very deployment of reference. A store that has not answered since Inlet started is now one only if the oldest event of the email database was copied: events are copied oldest first,
so one index read tells the two apart, across a restart during an outage too. Rejected: `readySinceStart` alone, as for creating an analytics database, which after such a restart would tell a team with a year of detail that it has none.

**The test connection keeps the events it has not told yet when Inlet stops.** They are in memory, and a restart in the middle of a burst left messages `accepted` for good. Its last events are now stored like those of a provider before the process ends.
A process that is killed still loses a second's worth, and their messages stay `accepted`: nothing depends on them, and a table for simulated events would be one more thing to erase and to keep.

**What a provider does not say of a DNS record, public DNS does.** Amazon SES tells whether it found the MX record of a return path and nothing of the TXT beside it. A domain whose records are all right kept that one in the list of those to create,
above a line saying that it is right. Seen on the first real domain with a return path of its own.

**A page that was read once stays when a later read fails**, on every database and project page and in the form builder, as on the email pages since 37.16. A computer that woke up without its session showed "could not be loaded" in place of
what somebody was typing. The form builder also said nothing at all when its first read failed: it showed its placeholder for ever.

**The funnel test that failed "under the load of the other suites" had another cause.** The local ClickHouse had been running the suites for fourteen hours and held 2.6 GB at rest, 3.9 with its allocator, against 0.3 after a restart; the rows this test inserts then met the 6 GB
of the server, alone as well as beside others. Neither its caches (0.3 GB) nor parts not deleted yet explain the rest. It is in the server and not in Inlet, whose suites create, empty and drop databases all day, which no deployment does. Restart the services after a day of suites (`CONTRIBUTING.md`).

### 37.20 One upgrade in place, for the deployment that exists

35.2 says that a change of schema edits the baseline and that every deployment is reinstalled, because Inlet had no users. That stopped being true: the owner's deployment runs commit 369f878,
and applications that have shipped carry its keys and database IDs. Its data may not be wiped, and nobody can open a shell on its database. So this release upgrades that database by itself when it starts.

**It is an exception for one known schema, and not a migration system.** `db/upgrade-to-email.ts` runs before the ordinary migration and does something only when the last baseline recorded is, by its hash, the one of 369f878, kept
byte for byte in `apps/api/upgrade/before-email.sql`. A new database, one already upgraded and one it does not know go on as 35.2 has it. Delete the file, that folder, its line in the `Dockerfile` and its test once the
deployment is upgraded. The next change of schema meets the same question, and needs its own answer: a deployment upgraded here holds the baseline of Release 10, which nothing recognises yet.

**The SQL is today's baseline less the one before.** Every statement the old baseline did not have is run as it is written in the new one, so a table, an index or a foreign key added to Email cannot be forgotten, the partitioned table
and its partition included. Ten statements written by hand change what existed: six values in two enums, four columns in three tables, one index dropped. `upgrade-to-email.test.ts` compares the whole catalog of an upgraded database
with a new one: tables, columns, defaults, constraints, indexes, enums in their order, sequences, partitions, triggers, functions. A later edit of the baseline that the ten do not follow fails it, and another test there
makes one difference of each kind and checks that the comparison sees it. Checked on PostgreSQL 14 to 18.

**All or nothing.** One transaction, under an advisory lock, which also records the new baseline. A process killed in the middle, a lock not given within five seconds or a statement that fails leaves the old database, on which the
version before starts again. The values added to the enums may not be used in that transaction, and nothing in it uses them. ClickHouse has no transaction: its one new table is created if it is missing, in the background as every
start of the event store is, and a server that refuses it keeps neither Inlet nor analytics from starting.

**It only adds, so that going back is starting the old image again.** Release 10 had renamed `notification_deliveries.analytics_resolution` to `resolution`. With that, the version before would have started on an upgraded database and then refused
each response and crash report that Slack announces. The column has its old name again, and the code still calls it `resolution`. Somebody who cannot open a shell on the database has no other quick way back.

Rejected:

- *Reinstalling*, which is the rule: every application in people's hands would need a new key.
- *A chain of migrations*, as before 35.2: it is for deployments nobody knows, and there is one. It would come back with a history to keep and to test, for a single step.
- *A script to run by hand*, or a dump loaded into a new schema: both need the shell that nobody has, and minutes without collection in place of a second.
- *A generated file of differences*, committed: one more thing to regenerate, which could fall behind the baseline it comes from.
- *Taking any older schema whose tables look right*: a guess, on the one database that may not be lost. The hash says what was applied.

**Measured** on the bundled stack in Docker, from the image of 369f878 to this one on the same volumes, with an application sending all the while: 122 to 137 ms for the upgrade, 230 ms with a million announcements and a
hundred thousand invitations already there. Requests were refused for one second, which is the exchange of the containers, and analytics batches for three, since ingest answers `503` for the first two seconds of any start; the SDK sends both again.
## 38. Release 13: Customer Support

### 38.1 PostgreSQL changes by added migrations

37.20 left the next change of schema to find its own answer. The owner's server holds the Release 10 baseline and is
never wiped, so from Release 13 a change is a file added to `apps/api/drizzle/`, by plain `drizzle-kit generate`:
Release 13 adds `0001_support.sql`.

- `0000_initial_schema.sql` is **frozen**. Deployed servers recorded its hash and date, and the upgrade from before
  Email reads it. A test pins both.
- A migration not yet deployed anywhere is deleted and generated again, so a release ships one file and not the
  history of its making. Once deployed it is frozen. The test setup compares every recorded migration with every
  file, and recreates its database when one differs.
- **No down migration.** A change only adds, as in 37.20, so going back is starting the older image. The migrator
  ignores a database that holds more than its files.
- The migrator runs what is newer than the last one recorded, by the date in the journal: a test keeps them in order.
- **One start at a time migrates**, under an advisory lock. The migrator reads what is applied before it opens its
  transaction, so of two that start at once the second applied the same file again and failed.
- The rewrite that partitioned `email_message_events` at generation (`db/baseline.ts`) is deleted. It worked on a
  whole baseline, which is no longer generated.

This is for PostgreSQL. ClickHouse follows since Release 15 (42).

### 38.2 The support database

- **Its deletion asks for the exact name over HTTP too**, in the body, and answers `confirmation_mismatch` otherwise,
  as Customer Support 7.4 lists. The other types leave that to the interface and MCP; they are not changed.
- **A setting out of its bounds is `validation_failed`**, naming the field, and not `setting_out_of_bounds`, which 7.4
  does not list.
- **What a request repeats is no change**, as for Email: a key that sends back the public name it read is refused
  nothing.
- **The activity names a changed text and does not quote it** (SU-134): the public name and the name on key replies
  are listed under `changed`, and the other settings also have their value before and after.
- **Creation takes a public name and a language.** They cannot be left to a later change: a Creator may create, and
  only an Admin may change them. A key may give the public name then, since `name` would become it anyway.
- **The secret is a column in clear**, as Email's signing secret, and not one of FD-035's: losing the operator's key
  must break nothing that was already sent to people.

### 38.3 User tokens (Foundations FD-036)

- **`iut_<payload>.<signature>`**, with the JSON `[projectId, userId, email, name, expiresAt]` in the payload and an
  HMAC-SHA256 over `user-token:<payload>`. The prefix in the signed text keeps the secret of use for nothing else. The
  signature is compared as text: the last character of its base64url holds two bits that decoding ignores, so
  comparing bytes would accept four spellings of one token.
- **The secret is a column of the project in clear**, as Email's and that of 38.2, drawn at the first token. Reading a
  token never draws one.
- **No query takes a whole project row any more.** Eleven did, and only the answer schemas would have kept the
  secret in. `projectColumns` names what they take, and `ProjectRow` is that. A column added to `projects` is
  added there by choice.
- **Ten seconds in memory, for one process**, as the keys of Remote Config (RC-047). What is held is the question and
  not its answer, put in memory before the query leaves: a revocation removes it, and a query that comes back later
  with the old secret writes nothing. The read that waited for it sees that a secret was forgotten meanwhile, and asks
  again before it compares. A second process, which Inlet does not run today, would accept ended tokens for
  up to ten seconds.
- **`userId` is checked as a contact's is** (EM-012): 128 characters, no placeholder, no control character. The name is
  one line of at most 100 characters, and the address is put in the form of EM-011, so the longest token stays under the
  2,000 characters beyond which nothing is parsed.
- **`revoke` answers 204 without a body**, which `z.undefined()` declares. Other routes with nothing to say answer
  `{ "ok": true }`.

### 38.4 The states and the Markdown of a reply

- **SU-012 is one table in `support-core`**, cause to states. What depends on time or history (30 days, a reply taken
  back, which side a merge waited for) is the caller's, so the function takes a state and a cause and nothing else.
- **A link is written in full**: `http://`, `https://` or `mailto:`, and what `new URL` reads it as. `https:page`
  parses, yet a browser reads it as relative to the page that shows it. An address over 2,048 characters stays text,
  which also keeps the reader linear.
- **A numbered line is an item only when it says the number it will be given**: 1 to open a list, then one more each
  time. The nodes carry no number, so anything else would be renumbered: it stays text as typed, `1. 1.` included.
- **A code fence takes one word after its backticks**, a language. More than that is a line of text. With a word, it
  opens only when a closing fence follows, since the word would otherwise be lost; without one it runs to the end.
- **A code span is between two single backticks.** A longer run is text.
- **Nothing nests in a list item or a quote but marks**: an inner list joins the outer one, a second `>` stays text.
- **A line break stays a line break**, in a paragraph as elsewhere: a reply is typed as a message is.

### 38.5 The timeline and the remembered answers

- **The lock of a conversation begins with a key share on its database row**, then the conversation `for update`. An
  entry asks for the database row through its foreign key; without the key share first, a write under way and the
  deletion of its database wait for each other. Writers of other conversations and new numbers do not wait for it.
- **A number is taken by updating the database row**, so openings in one database follow one another, and one that is
  rolled back leaves no gap.
- **A transaction that opens a conversation locks no existing one afterwards.** To lock, then open, is fine. The other
  way, two transactions wait for each other.
- **A merge writes one link and never changes another.** `lockConversation` follows the links to the end, before the
  lock, and again when a merge commits while it waits. It may then hold a merged row while it asks for the next, and
  nobody who holds the next ever asks for a merged row, so no circle forms. Pointing old links at the new end would
  ask for one.
- **Merges of one database run one at a time**, under an advisory lock (`lockForMerge`). Each finds its two
  conversations while no other merge can move them, then locks them in the order of their IDs. Locking in the order of
  the IDs given is not enough, since those may lead elsewhere. A stronger lock on the database row would deadlock with
  a transaction that locks, then opens.
- **Entries carry the clock read under the lock**, not `now()`, which is the start of the transaction, before it
  waited: times then follow positions.
- **An activity counts toward the entries limit of SU-005 and is never refused for it.** Otherwise a full conversation
  could be neither solved nor assigned, by a member or by Inlet.
- **A filtered conversation neither meets nor fills the conversations limit.** SU-041 says so of those held; the
  others are deleted after 30 days too (SU-063).
- **`solved_at` is the last time it was solved** and stays when it is reopened, as the time to solution of SU-121 needs.
  Leaving `solved` counts as a reopening, whatever the cause.
- **The table refuses what must not be**: a client position on a note or an activity (SU-039), an activity with text, a
  reply without the time it leaves. `merged_into`, `continues`, `device_id` and the authors have no foreign key.
- **Remembered answers have no generation number**, which the plan described. A read writes to the entry it put in
  memory only while that entry is still the one held. A change or an eviction drops the entry, so a late read finds
  another or none, and an old cursor cannot come back.
- **They are forgotten in a `finally` around the transaction**: a commit whose answer is lost throws, and stands.

### 38.6 The client routes and the proofs

- **The key alone is shown an empty list**, without a query, and finds no conversation: `conversation_not_found`, and
  not a refusal of its own. A proof that is sent is judged, even an empty header; it never counts as none.
- **A stranger is refused before any lock**, by one query that asks for the conversation and its owner together. After
  the lock alone, they could make its owner wait, and learn from their own wait that it exists. The answers are equal in
  status, body and headers, whatever is wrong with the ID.
- **What the person sees is ordered and numbered by what they can see.** `last_entry_at` and `position` move with a
  note, so the list is sorted by the last visible entry, a reply is dated from its release, and the cursor hashes the
  answer and nothing else.
- **A device's first use of its secret is written before the request goes on**, under the hash it presented. The retry
  of a first message whose answer was lost locks the same row, so either the secret has been used or it is replaced.
- **The same retry may come with a user token**, when the person signed in meanwhile. It then claims the device that
  never received its secret; otherwise the message would be stored twice, and one copy be out of everybody's reach.
- **The unique index of message IDs begins with the ID, then the author**, because that retry knows no author.
- **Or with the secret of another device**, when a second tab stored its own meanwhile. What the lost device wrote goes
  to that one, and the lost secret ends, with no user ID, so that no token makes it good again.
- **What makes a repeat the same message** is whether it opens a conversation, the text, and the subject, address and
  name of an opening. The context, the attributes and the IDs may differ: a retry may come from a later run. So may the
  conversation it is sent to, which may have been merged.
- **A claim runs under the lock that merges take** (`lockWholeConversations`), and takes no conversation's. Both write
  the participants and the entries of whole conversations, and in another order they would wait for each other.
- **A claim waits for what the device is writing** (`for share` on its row) and hands that over too. A message whose ID
  the user has used already keeps the device's key, or the claim would fail for ever on the unique index.
- **An address and a name in a token win over those typed** (SU-035 says so of the user ID): vouched is surer than claimed.
- **`subject`, `email` and `name` are unknown fields after opening** (section 9.1). A text of blanks alone is refused.
- **Section 9.2 at the bounds of analytics**, and refused beyond them, not cut: an application's own values are wrong
  for all its users at once, and its developer sees it. A placeholder user ID is dropped (AN-016).
- **A read cursor is `<epoch>.<position>.<etag>`.** A merge gives positions again and raises the epoch; the client then
  receives everything anew with `restart: true`. Nothing is remembered under the ID of a merged conversation, since
  a change to the other would not reach it.
- **A remembered answer is believed for ten minutes** from the start of its read. A commit whose answer was lost may
  become visible after it was announced, and a read in between would otherwise hold the old state without end.
- **The list holds the latest 200 conversations**, without pages. Every client answer is `no-store`, because one address
  answers each person differently.

### 38.7 Images

- **A file is marked as kept when it is uploaded**, not when it is sent, as Feedback does. It is stored pending, its row
  is written, then it is marked. Sending a message then touches no storage while it holds its conversation, and what is
  never sent is `pruneUploads`' to delete. The storage's own rule takes what failed before the row.
- **One owner column.** `owner_key` is the `authorKey` of a person, or `m:` and the user ID of a member. Every question
  asks for the database too, because one user ID may be known in several.
- **Claiming moves every image of the device**, also when it has no conversation: the first one is uploaded before it.
- **The images of an entry are shown in the order its sender gave**, kept as `position` when they are bound: the order
  can carry the meaning, and uploads end in any. The hash of SU-037 compares them as a set, so a repeat in another order
  returns the first result. It is found before anything is bound, and never meets images that are bound already.
- **A device is deleted after a day only if nobody claimed it, it is in no conversation, and no image of its waits.** It
  is locked, then asked again: a first conversation may be opened between the two.
- **An image is `no-store`**, as every client answer. The file is named by its ID in the header, and by
  the name the person gave in the entry.
- **A database deleted while a request waits for it** refuses the request, where it answered 500.

### 38.8 Limits, holding and blocks

- **No limit that is shared refuses a message.** Past 100 conversations an hour without a user token, or 10 from one
  address behind a trusted proxy, a conversation is stored with `filtered_reason` `held`, decided when it opens and
  under every other rule. One that a message to a closed or full conversation opens is an opening too.
- **The shared hours have a bucket more than an hour.** The current bucket is partial, so twelve of five minutes span
  55 minutes, and a flood of one hour would bring twice the limit into the inbox. A person's own limits keep the usual
  shape, which errs in their favour.
- **What is held is not counted**, neither for the database nor for the address. After an hour the inbox takes new
  conversations while a flood goes on, and one address does not use up what the database has.
- **The address ceiling lets a user token pass.** An address may be that of an office, and a person who proved who they
  are is refused by their own limits only. Past the ceiling the token is judged first, and one that proves nothing is
  `rate_limit_exceeded`. That asks memory, except for a key never seen, which costs a query: those are bounded by a
  count of their own per address, as large as the ceiling. A key known to exist is always looked at.
- **A person's own limit is asked after the repeat of SU-037 is looked for**, inside the transaction: a message whose
  answer was lost has its first answer, even past the limit. Images are asked before the body is read.
- **What is not stored is not counted.** The counts of an opening or a message are given back when its transaction
  fails, or a person whose images expired would be locked out, and a hundred failing requests would hold every
  stranger. They are taken before it is stored, so requests at the same time do not pass together.
- **Image downloads have the limit of the reads and a count of their own**, which SU-041 does not name. A conversation
  full of images would otherwise use up what asks for its replies, and downloads would have no limit without a proxy.
- **A held conversation tells nothing, and leaves its images out**: `entry.attachments` does not hold them. No field says
  why. A conversation that is held keeps no image added later either, unless its person has a user token by then.
- **What a device counted, and its block, go to whoever claims it**, in `claimDevice`, so by signing in and by a lost
  first message alike. Blocking a device and claiming it lock its row, so one of them always sees the other. On a device
  that several people use, the next to sign in takes over the block; a member lifts it.
- **A block is read at each write and never held in memory.** `canWrite` and `writable` are false for its person.
  Uploading an image is writing; marking as read and taking an image back are not.
- **The log says that somebody was blocked, not who**: it lives as long as the database and names nobody (SU-142).
- **The oldest held conversation is deleted after the new one is stored**, in a transaction of its own, two at most: an
  opening may lock no conversation afterwards, and nobody must wait for a backlog. `support_databases.held_deleted`
  counts them.
- **A conversation is deleted with all that was merged into it**, those locked first: a writer who waited for a merge
  holds the merged row and asks for the next one.
- **Bringing one back needs room** (SU-005), since it counts again.

### 38.9 Replies, notes and drafts

- **A reply is written with its state at once, and released later by the worker**, a pass each second. Sending, taking
  back and releasing lock the conversation first, so a reply is taken back or released, never both, and twice the
  worker releases it once. It can be taken back until it is released, even when that comes late.
- **What was sent leaves**, though the conversation was filtered, merged or its person blocked since: they are told of
  none of these, and its author did not take it back. Only a deletion stops it.
- **For its ten seconds the client is told the state from before**, worked out at each read from the `undo` of the
  replies on their way. `answered` would announce a reply nobody can read yet. It costs no column and no second write.
  A message is judged by that same state: one sent to a conversation closed for more than 30 days opens another
  (SU-013) though a reply is about to reopen it. That reply then arrives in the earlier one.
- **`undo` holds the time of the state, `solved_at` and the count of reopenings too**, or a reply that solved and was
  taken back would leave them in the figures (SU-121). The state goes back only if nobody set it since, even to the
  same one: its time tells.
- **The wait goes back to the first message no reply answered** (SU-124), also when the person wrote again meanwhile.
  The plan kept the later one. A conversation that is solved is given back neither its wait nor its snooze. One that
  somebody solved meanwhile keeps the wait that began after, and one the person has written to gets no snooze back.
- **With a second reply on its way, the first is taken out from under it**: the second keeps its state, and its `undo`
  receives what the first had saved. What the second left as it was because the first had done it is its own from then
  on, with the activity: the same state, and the conversation nobody had, unless its author said not to take it.
- **One's own entries count for `conversation_changed`**, which the plan left out: two presses, or a retry after a lost
  answer, would send a reply twice. Two members and one member twice meet the same rule, under the same lock.
- **After a merge, taking back restores nothing of the source**, and makes the target `open`, without a snooze, when
  the person was waiting.
- **Taking back returns the images to their author**, unused for another hour, and makes the text a draft again unless
  another was begun. Nothing is purged that they may want to send again.
- **A reply to a filtered conversation is refused**, with `validation_failed`. To bring it back needs room (SU-005),
  makes it `new` and says that it is no spam: a decision of its own, which taking the reply back could not undo.
- **`conversation_changed` puts an object in `details`**, `{ conversationId, entries }`, where every other error has a
  list. It shows the latest 50 entries. A conversation merged since the author looked is always refused: their position
  is of another numbering.
- **A member who may not read the database is left out of a note's mentions**, not refused; the answer names those kept.
- **The remembered answers are forgotten for whoever can read the conversation after the commit**, asked then: a device
  claimed during the release is a user by that time.

### 38.10 Changing, merging and deleting a conversation

- **A new conversation that is assigned and given a state in one change** takes the state first, so it is written once.
- **A tag is given by its name**, and created when nobody has used it. Two names that differ by case are one tag. One
  that is created takes the next of eight colours.
- **A selection is changed one conversation at a time**, each in its own transaction. What is wrong for all of them, such
  as an assignee who may not reply, refuses the request; what is wrong for one is in `refused`, and the others stand.
- **Who assigns and who removes a member meet on one lock**, of that member. Without it, a conversation assigned at the
  moment somebody leaves would stay with them. A member who leaves is the one case where a transaction locks many
  conversations: the membership and what follows from it stand together.
- **Changes of a membership had no transaction**, of a project or of a database. Those of a project and of a support
  database have one now. The other database types change nothing here, and are as they were.
- **Automatic solving counts from the last reply that left**, or from when a member made the conversation `waiting` if
  that is later: they have just decided to wait. One that is snoozed, filtered or has a reply on its way is left.
- **A merge gives every entry a position above those of both.** A position held from before then means nothing: a reply
  written before the merge is refused even if only activities follow it, and a client that marks an old position as
  read marks nothing. Positions have a gap, so the limit of SU-005 counts entries once the last position passes it.
- **What was read stays read, by a mark on the entry.** One read position cannot say that a later reply was read and an
  earlier one was not, which is what a merge of two conversations makes.
- **The requester of the first stays as a participant of the second**, and is no longer its requester. Their messages
  keep their author, and their installation and address can still be found and erased.
- **Two drafts of one member become one text**, and a note if either was: a merge never puts what was meant for the team
  into a reply.
- **A merge opens the target when the person waits in either**, as they know it: with a reply on its way in the first,
  `answered` would announce it. Once that reply has left, the target stays `open`. The target's own replies on their
  way have their `undo` rewritten, or taking one back would restore the state and the snooze from before the merge.
- **A filtered conversation is not merged**, on either side: the inbox would lose one to Filtered, which deletes it.
- **A conversation that continued the one merged into it continues what that one did**, and not itself.
- **A deletion by an Admin asks for the number.** The ID of a merged conversation deletes nothing. The log keeps the
  number, and nobody's name.
- **What a departed member had solved is taken from them when it is opened again**, whatever opens it, with the activity
  a departure writes. Until then it stays theirs (SU-014). Taking back the reply that opened it gives it back to them,
  solved. Under a conversation's lock nobody waits for a change of membership: one under way counts as a departure.
- **When a reply is taken back, only the author of another reply on its way can take the conversation**, and their
  role is held from before the conversation is locked.
- **A message that had to open another conversation keeps which one it was sent to**, so that its repeat has the first
  answer after a merge too.

### 38.11 Reading the inbox

- **Mine, Unassigned, To answer and Waiting leave out what is solved or snoozed.** SU-110 says it of To answer alone; SU-015
  says that a snoozed conversation leaves the team's views. Mentions and All hold them. A filtered conversation is in
  Filtered only, a mention in it included. Snoozed shows the next to come back first, and every other view but To answer
  the latest first.
- **A count is exact up to 1,000, and at most a minute old above.** Each poll reads at most 1,001 rows of each view. A
  larger view is counted whole once a minute, in memory, for everybody who asks. Counters on the database's row
  would have made every change of state wait for the others; "more than 1,000" alone would not be the count that SU-110 asks for.
- **A narrowed view keeps the counts of the whole views**, which are what the list of views shows.
- **A poll finds its page by an index, then reads its rows.** With nothing changed it costs about 3 ms, so the server keeps no
  remembered answer for the team, and no writer has to forget one. The indexes by state and by latest entry hold what is
  in the inbox alone, and a new one has the latest of all.
- **Search has two ways to the same answer.** Up to 5,000 hits, they are found by their index and then put in order. Past
  that, conversations are read from the latest back until the page is full: a word in half of 1,500,000 entries took 0.7 to
  2.9 s the first way, on a busy machine, and 6 ms this one. A test holds both to the same pages.
- **Search leaves Filtered out, and looks there alone when asked** (`in: 'filtered'`), so that a person filtered by
  mistake is found and spam is not in every answer.
- **A search made only of words to leave out finds nothing by its text**: it would be nearly everything.
- **What is new to a member is what somebody else wrote after their marker**, activities left out. The marker goes forward
  only. A merge moves it to just before the first entry that is new to them in either conversation.
- **`GET` marks nothing as read**, so that an agent, or a page loaded ahead, hides nothing from anybody.
- **A Viewer may say that they are present**, where matrix 7.3 asked for a Creator: they read too, and who reads is what is
  shown. They are never shown as writing.

Measured on a laptop with 200,000 conversations and 1,500,000 entries, 50 rows a page, counts included, inside the service:
without HTTP, the check of access or the limits of 2 vCPU and 4 GB, which the final verification has to apply. At the 95th
percentile, of 40 calls for a view or a conversation, of 10 when narrowed, and the slowest of 5 for a search.

| Read | ms | Budget |
| --- | --- | --- |
| Mine 4.6, Mentions 5.1, Unassigned 3.6, To answer 3.0, Waiting 4.0, Snoozed 3.1, Solved 3.3, Filtered 3.2, All 3.1 | | 300 |
| All, narrowed by a tag, an assignee, a language or a month | 3 to 17 | 300 |
| All, narrowed by the oldest version | 17, the first call 81 | 300 |
| A conversation, its latest 200 entries | 4.7 | 200 |
| Twenty members at once, a list and a conversation each | 46 for all | |
| Counting All whole, once a minute | 8 | |
| Search: a rare word 17, one in half the entries 6, two common ones 162, a common one found in the oldest only 181 | | 1,000 |

### 38.12 Tags, saved replies and the names people are shown

- **A tag is deleted from conversations 5,000 at a time**, then for good in a last transaction with what was tagged since.
  In one statement, whoever changed one of 100,000 conversations meanwhile would have waited for all of them. The price: a
  deletion that fails half-way leaves the tag on fewer conversations, and is asked for again. From 100,000 conversations it
  took 0.11 s on a laptop.
- **The deletion writes one entry in the activity log and none in the conversations.** A hundred thousand entries would say
  the same thing. The log has the tag's ID and the count, not its name, which is the team's text and may be about somebody.
- **A renamed tag has its new name in the timeline too** ("renames it everywhere", SU-087). A deleted one keeps there the
  name it had when it was put on or taken off.
- **The count of a tag is live up to 1,000 conversations and at most a minute old above**, as the views are (38.11). It
  includes Filtered, since a deletion does.
- **Renaming needs no lock on the database.** The unique index decides. A tag created under that name at the same moment
  is then found, and is the renamed one.
- **A fallback is written as in Email**: between straight quotes, double or single, with a backslash before a quote or a
  backslash. Anything else after the bar stays in the text as it was typed and is a gap. A saved reply is refused when it
  is saved with one, because it would otherwise fail only in front of a person who gave no name. One with braces in it, or
  that is never closed, is no exception.
- **A value loses what makes Markdown** when it is filled in: `[ ] * _`, backticks and backslashes, and what would begin a
  quote or a list. A person named `[x](https://a.co)` would otherwise put a link in the reply. The price: a name that holds
  one of these is shown without it.
- **What a value brings is never filled, and is a gap.** A person named `{{agent}}` gets no agent's name, and the author
  sees that something is left to correct.
- **A shortcut is one word in lower case**, unique in the database.
- **Names for strangers have one rule**, a member's and the one on key replies: one line of 60 characters at most, with
  something to see, and without the marks that turn the direction of a text.
- **Every entry of the activity log comes with a sentence**, written by the server, so that the interface and MCP do not
  each have their own words. A kind without one does not compile.

### 38.13 What a key may say, and conversations the team opens

- **With key replies off, all that a person would read is refused to a key.** Beside replies and openings, that is the subject
  of a conversation, which matrix 7.3 gave to any secret key: the person's list shows it, and 200 characters hold a link. What
  a key adds in the person's own name (SU-074) is the exception that SU-151 makes.
- **Turning them off holds back a key's reply that is still in its ten seconds.** Whoever turns them off has seen a key say
  what it should not, and those seconds are what is left to stop it. The worker asks again when the reply is due and keeps the
  setting locked until the reply has left, so nothing leaves after the answer that turned it off. The reply is taken back and
  its text becomes the proposal, unless a later one is there. A key may still take back its own: that writes to nobody.
- **Neither limit is of one key**, or a second key would be a way around it. One reply after each message is told by the
  timeline: a message that came from the application has no key on it. The hundred an hour are rows of their own, without a link
  to the entry: a key may delete a conversation, and must not make room by it. They are counted under the lock of the
  database's row, so two at once are not both the hundredth, and a restart forgets nothing. What was taken back is not counted.
- **What a secret key writes through a client route is added by that key**, whatever proof stands beside it. A secret key
  mints user tokens (FD-036), and with one it would answer its own messages and pass for the person in the inbox. The team sees
  which key it was, the client does not, and it allows no key reply.
  **What remains:** the same minted token sent with the publishable key is what the application itself sends, and nothing tells
  the two apart. An agent that holds a secret key and calls the HTTP API can do it. One that works over MCP cannot: MCP offers
  neither the token nor the client routes (SU-153). The hundred replies an hour hold in any case.
- **An opening by a key counts toward the hour alone.** It answers no message, and the next one in that conversation needs one.
- **Whoever sends a proposal says which one they read**, by its time. A key may replace it between the reading and the press
  of the button, and what nobody read must not leave under a member's name. The plan did not have it. The refusal is
  `conversation_changed`, as for anything written since.
- **A member may propose too** (matrix 7.3), so a proposal has a user or a key as its author. Sent, it names a key only if a
  key wrote it.
- **A proposal follows a merge**, the later of two. It is then marked as written before the person's last message, because its
  author had not read the other conversation. Dropping it would have lost work without a word. A `lastSeen` past the end is
  taken as the end, or the mark would never come.
- **A sent proposal that is taken back is a draft of the member**, and no proposal again.
- **A conversation the team opens does not exist for the person until its reply leaves**: not in the list, and
  `conversation_not_found` otherwise. An empty one with its subject would announce what may be taken back. Taking the reply back
  deletes it, unless a member, a key or the person has written something in it, a proposal included.
- **Which key added a message is in `prepared_by_credential_id`**, the column that names the key behind a member's reply. The
  author of the message stays the person.
- **A message on a person's behalf opens another conversation where the first is closed or full** (SU-005, SU-013), as their
  own would. An opening takes a user ID or an address, or nobody could be answered.
- **An idempotency key keeps IDs alone**, and a hash of the request. It serves an opening by the team as well.
- **An idempotency key outlives what it sent** (ruling R39), for its 24 hours. Once the reply was taken back, or the conversation
  deleted, erased or past its retention, the same request is refused with `already_taken_back` and sends nothing: a page or a backend that
  never had its answer goes on asking, and used to send again what somebody had taken back. What stays is a row with no ID, no hash of the request
  and no answer. The key itself is stored as a hash keyed with the secret of the database, because a backend may have put a
  user ID in it.
- **The list says which conversations have a proposal, and whether it is stale** (journey 5.6). It is read for the rows of a page
  alone, by the key of the proposals and the index of the positions.

### 38.14 What Slack is told

- **The content level of a support database begins at `link_only`.** The other types begin at `answers`, which here would send
  what people write as soon as somebody pastes a webhook. SU-131 has it off by default. Nor does a message carry the subject,
  which is the first line of what the person wrote, or the label of a backend's source, which may name somebody.
- **A conversation brought back from Filtered is not announced.** In stage A whatever is in Filtered was announced already: a
  held one with the others, and one marked as spam when it opened. Whoever brings it back is looking at it, and bringing back
  fifty after a flood would be fifty messages. Mail that is filtered as it arrives (stage C) was never announced, and asks
  the question again.
- **An episode of holding ends when an hour passes without another conversation held.** SU-041 says "announced together once". A
  flood of five hours is one announcement, whatever members do with those in Filtered meanwhile. Openings take their number
  one after the other, so two are never both the first.
- **Three kinds of the activity log exist to be announced**, `conversations_held`, `replies_proposed` and
  `conversations_assigned`, since these are of no single conversation and a delivery has one source (FD-006). They are written
  only with their delivery: while Slack is off or the kind switched off, neither the hour nor the episode is used up, and the
  log, which is kept for good, does not grow. One whose delivery was dropped unsent uses up nothing either.
- **A proposal made within the hour of an announcement is announced at its end.** One delivery waits for all that come, and
  counts what waits when it leaves. The hour runs from what was sent. A delivery the worker has taken may have counted
  already, so a proposal that meets one queues another.
- **How many wait is counted when the message leaves**, for held conversations and proposals, and nothing is sent when none
  does. What a departure left to nobody, or a selection gave, is the count of that moment.
- **The two minutes are of messages.** An assignment within them is announced, and does not silence a message.
- **Assigning a selection makes one announcement** (ruling R26): 200 messages at one a second would hold back those of every
  other database for four minutes. Each conversation is a transaction of its own, so the first records the activity and
  the others count themselves in it; the message leaves five seconds after the last. If one of them takes longer than that,
  the rest are a second message.
- **An assignment is announced only while it stands.** The delivery holds whom the conversation was given to. Once it was given
  to another or merged, the message would name somebody it was not about, perhaps the one who acted.
- **A message after a merge names both numbers** and leads to the conversation there is now, whose tags and assignee it has.
- **A change of a support database's Slack settings is in its activity log** (SU-134), with sending, the content level and the
  kinds switched off before and after. The webhook, the heading and the overrides are named without their values. The other
  types record nothing: they have no such log, or theirs is of something else.

### 38.15 Retention, export and erasure

- **An erasure is one transaction**, with its record, for all the conversations it takes. Every other writer locks one
  conversation at a time, so whoever holds one never waits for another, and holding many is safe under the lock that merges,
  claims and deletions share. It runs last in the erasure of a project, so that people who write wait as little as possible.
- **It looks again until nothing is left.** A message to a closed conversation opens another one with all that was known of the
  person (SU-013), and may do so while the erasure waits for the first. The last look is with the row of the database in hand,
  which every opening and every block takes. What begins after that is of somebody new. So is a claim, at that very moment, of
  a device that said nothing of the person: the erasure could not know it, and it is a new sign-in. A device it knew is gone,
  and its claim is refused.
- **What is sent again while an erasure runs is never written anew.** A request with an idempotency key takes an advisory lock and
  reads the key before it writes one, so a replay has its first answer without waiting for the erasure. The device of a first
  message whose answer was lost is looked for before it is locked, and the message is refused with `conversation_not_found`
  when it is gone by then. A client's message sent again after the erasure is a new one; a request with an idempotency key is refused (38.13).
- **An image that is being uploaded with a user token while the erasure commits** is of that new person. No entry has it, so it
  goes within the hour.
- **Every participant is asked, not the requester alone.** A merge leaves the other requester, who is the same person.
  A conversation counts as proven when one of them is.
- **A device ends when nothing of it is left.** SU-142 takes the conversations that carry the ID, and a device may have written
  others without it, before signing in for instance. Those stay readable to whoever wrote them. The preview gives their numbers,
  since they are most likely the same person's, and nothing proves it. Deleting them unasked was rejected.
- **A user ID takes the conversations that carry only an installation that is that user's alone** (ruling R27), as crash reports
  and submissions (AN-183), with the installations the same request resolved. One that gives another user ID is that one's and
  stays. They are counted apart. While the event store does not answer, the analytics worker takes them later, by
  `analytics_pending_erasures.support_database_ids`, and only those opened before the erasure: what came since is somebody new's.
  One they signed in to meanwhile is among them, since its text is from before. It asks for the installations of every erasure
  first, and commits before it asks the event store anything else, since it holds the row that every opening needs.
- **By an address, a user ID is the same person's only when the backend gave both together** (`vouched`, on one participant).
  The preview then offers it, since it is another erasure, in every database. The notes of the blocks on it go, with its unsent
  images, and the devices it claimed when it has no conversation left. The answer says that the block still names it.
- **Any other user ID in those conversations is named with a warning, and nothing of it is touched.** Somebody may have typed
  the address of another before they signed in, and an installation may be shared (SU-035). Offering it would have had an Admin
  erase all of Bob for a request of Ada.
- **The note of any block goes when it holds the erased address or installation ID**, whoever is blocked: it is a text that holds
  what was asked to be erased. The whole note, and not the address alone as in Email: what stands around it may tell who it
  was. The block stays. An address is found as Email finds it, so `dada@example.com` is somebody else. A user ID is not
  looked for in a text, since one may be `1`.
- **A claimed device goes 30 days after the claim** (ruling R28), with the unused images. It held a user ID for ever.
- **A block that was erased is `erased:` and a hash under the secret of the database**, without its note, which may name the
  person. Blocking somebody again finds it. Lifting it makes the database forget every remembered answer, since whose it was is
  not known any more. No column was added: the prefix tells the two apart.
- **What stays**: IDs of deleted entries in `support_key_replies`, for an hour, for the limit of the keys; the number of a
  conversation an Admin deleted, in the log, as SU-142 says; saved replies, tags and the notes of other blocks, which the answer names.
- **The log says that a person was erased or exported, and not who**, with how many conversations went. Retention writes
  nothing there: it would add a line for each day of the database's life, and the setting it follows is in the log.
- **Retention asks for the setting at each batch**, and for the state and the last entry again under the lock. A backlog may
  take minutes, and somebody may write, or an Admin lengthen it, meanwhile. An activity or a note is an entry, and counts.
- **The team's export goes by number**, which never changes. By the last entry, a conversation written to during the download
  would be missed. Nothing is held between two pages. In JSON each conversation is read
  with its entries, in one state of the database, as it is written out. One that is merged meanwhile is written as the
  conversation it is in now, which may then be in the file twice, the later one whole. Mine and Mentions cannot be exported: they are a member's own.
- **Drafts and proposals are in no export.** The first are a member's own, and neither was sent.
- **One person's export is made to be handed over.** It holds messages and released replies, with the names people are shown,
  and no activity, tag or member. Conversations that only claim the ID or the address are apart, or a request for access would
  give one person what another wrote. Notes are apart with the reason (SU-141). What merged conversations
  kept of their own, such as their subject and context, is under `merged`.
- **That export is a `POST`** under `/export/person`, since an address must not be in a path.

### 38.16 MCP

- **The mark has no end.** A mark that closes can be imitated by a message, and a random one is only as good as the client that
  shows it whole. The data is the last part of the answer, the mark says that it covers everything down to there and that
  nothing in it can end it, and JSON keeps a text in its quotes and on its line. The two characters of Unicode that some
  programs take for the end of a line, and U+0085, are escaped too.
- **A refusal is marked as well.** `conversation_changed` holds what the person wrote since. The sentence and the code of Inlet
  come before the mark, since the agent must act on them. The tool reads the conversation once more for `requester`, or the
  answer would not say whether the person is proven (SU-153).
- **The answers that hold what an agent wrote are marked too**, a proposal, a note, a reply: they quote people. So are tags, which a
  backend may create from what a person said, blocks and the activity. Settings and saved replies are the team's, and are not.
- **An ID is refused when it is not made of letters, digits, `_` and `-`.** It goes into a path, and an agent may have been talked
  into passing one that leads to another route. The tools of the other types do not check; here strangers write to the agent.
- **An image has a whole address**, from `INLET_PUBLIC_URL` when the API serves the tools, since it calls itself without one.
- **The listing goes by a set of names**, where Email goes by the word in the name: half of these tools do not say "support". One
  read of the projects serves both types. A type that cannot be read hides nothing, and says nothing of the other.
- **The export has a route by pages**, `POST …/export`, as Email's. Its cursor holds when the export began, so that a conversation
  merged between two pages comes again whole. A page ends before the conversation that would take it past 200,000 characters, and holds one whole.
  The log has one line, at the first page. A cursor made by hand would leave none, which hides nothing that reading
  the conversations one by one, never logged, would not.
- **A stranger cannot make a conversation unreadable.** They choose how long an entry is, and a client cuts what is too long for it. The
  tools bound an answer at 30,000 characters, leave out the oldest entries, say so before the mark, and put `before`,
  `lastSeen` and `nextCursor` ahead of the long lists. One entry or one conversation is always whole. A page of conversations that
  is too long is asked for again with fewer, or its cursor would skip those cut. Tags, saved replies and blocks go on after the ID of the
  last one shown, since a place in the list moves when one is deleted. `conversation_changed` shows 50 entries and says in `before`
  when there were more: the tool then gives no `lastSeen`, or a reply would leave over messages nobody showed the agent. The bound is in the tools and not in the API,
  whose programs have none; the API gained `limit` for the entries.
- **A tool is annotated destructive when what it does cannot be undone** (ruling R30): the deletions, `discard_proposed_reply`, and
  `update_support_database`, whose shorter retention deletes conversations. Proposing, filtering and changing many are the daily
  loop of journey 5.6: a proposal exists to be replaced, and spam is brought back for 30 days. Their descriptions say so,
  and a client that asks before each destructive call does not stop at each of them. `delete_saved_reply` asks for no
  confirmation (ruling R29), since 8.3 has it among the writing tools. What a person reads, a subject or a state, is `openWorldHint`.
- **The prompts do not name the tools that send**, not even to forbid them.

### 38.17 The SDK's core

- **A person is an object, and a turn is a number.** Signing in after nobody changes the object in place, so that what was open and
  what waits go on (SU-033). Any other change makes a new one. Whatever waits for something remembers the turn it began
  in: its answer, its token and the secret in it are worth nothing in another. A message carries the hash of its owner and is
  looked for by that alone. A test plays random stories of three people on one device, over a network that loses answers.
- **An answer that comes too late still says that the message is stored**, so it is not sent again. Except when it holds a secret:
  that is dropped with the person, and the message sent again is given another (SU-037). A message of nobody can be stored
  twice in one case: its answer was lost, and its secret went with a sign-out before it was claimed.
- **The queue is one document of 20**, the latest of whoever wrote. A person who has 20 waiting is told that the next one was refused, rather
  than losing the first. What somebody before them left counts for the document and not for them, or a shared device
  could keep the next person from writing. Whatever the server refused leaves the document and stays shown until the client ends;
  one whose images were lost stays in it.
- **A conversation that waits to be opened is in the list**, with `number` 0 and an ID of the module's own. After a restart nothing
  else would show it. That ID keeps working once the server has given another.
- **When the secret went** (SU-168, or a sign-out), what waited for its conversations opens one, one for each of them. A message
  answered `conversation_not_found` does the same when another device wrote it, and otherwise fails.
- **What nobody signed in had queued is given to the first who signs in, asked once the store has answered.** Asked before, it missed
  whoever signed in while the store was read, and went to the next one. A sign-in also claims what another tab stored of nobody.
- **A 429 pauses its route** (FD-012): openings, messages or images. A message whose route waits holds back the rest of its conversation
  and no other. One to a conversation that is closed counts as an opening, as on the server.
- **A failed message stands where it was written**, after the entry that was last then, by its ID, since a merge renumbers positions.
  `discard` takes it away (ruling R32). Sending it again is sending its text again, with a new ID.
- **An image of a person with a token waits out a 429**, which is their own limit and ends. Without a token it may be everybody's (SU-041).
- **An image refused because too many people write, or left out of a held conversation**, is `rate-limited` in `onError` with its name, and
  `failed` among the images of the conversation until it is removed or another message is sent. One that is not an image
  fails its message.
- **Two tokens that serve nothing, of somebody else or refused, stop the asking** until the person writes, the application comes back
  to the foreground, or `refresh`: the integrator's backend is not asked every minute. "Nobody is signed in" is believed for a minute.
- **A token that ends within a minute by the device's clock is used until it is refused.** The clock is wrong more often than the token.
- **`setAttributes` is forgotten when a person leaves**, for the attributes of `init`: they may say who that person was.
- **A message is never sent when `beforeSend` throws.** It is there to take something out.
- **A client that is closed shows nobody's words**: it is not told any more when the person changes.
- **`#` members and not `private`**: every bundler shortens them, and only them, which is worth half a kilobyte. The bounds of
  attributes are written out, and `support-core` marks its table as pure, for the same reason. `@inlet/shared/text` is a subpath, so that
  the identity does not bring the tables of crash reports.
- **`atob` reads a token.** React Native has it from 0.74, the oldest version the package takes (AN-239). Where there is none a token cannot be
  compared with the user ID, and is not used.
- **The limit of 12 KB is not met.** The core is 13.1 KB, and a browser entry with its storage, context and locks about 14.0, under the
  15 of ruling R31, which became 16 (38.18). The shared identity with its UUIDs and SHA-256 is about 2.6 of it, and cannot be left out: the object it makes serves every other module.

### 38.18 The SDK's runtimes

- **Making a device is under a Web Lock**, `inlet-sdk:support-participant:<digest>`, whose name also says which deployment. It is held 50 ms
  longer than the work: another tab may be another process, which sees what is written to `localStorage` a moment later. A lock that
  cannot be had, or that a frozen page keeps longer than an image may take, is done without, once. Where there are no locks (a page over plain HTTP), two tabs whose
  very first messages leave together make two devices, and the person can read one of the two conversations.
- **Each message that waits has a name of its own in the store**, for tabs and for processes alike (`message-store.ts`): two that write at the same
  instant touch different names, so neither takes the other's away, without a lock. That says nothing of who sends it.
- **A message that waits is of one tab**, the one it names in the store (`by`), for as long as that tab lives and its person is there. No other shows it or
  sends it. Before a tab sends or stores, it reads the store: one of its messages that is gone was sent or forgotten elsewhere, and
  leaves its memory. One that names another tab was taken over: it stays shown, is not sent, and what is written after it in that conversation waits for it. What the store never took, because it is full, is not taken for gone.
- **A message with an image that is not uploaded is never taken over**: only its tab has the image, and a phone that suspends the page just left is enough to
  keep it from answering. Others show it as failed, under that tab's name in the store. It goes when that tab comes back, when it is discarded in any tab, or
  after seven days. In the meantime another tab may write in that conversation, which opens it, and the tab that comes back goes on there; if both open it at
  the same moment there are two conversations, and nothing is lost.
- **Whoever opens a conversation taken from another tab leaves a line in the store**: which key it had, and which conversation it became. A view that was open
  under the key follows it, and a page that shows nothing of it asks for nothing. The line holds IDs and no text, is written once, and goes after seven days or
  with `forget`.
- **The messages of one conversation are not split between tabs**: one is not taken while somebody who lives holds an earlier one.
- **Whether a tab lives is asked over the channel**, and one that says nothing for a second does not. A lock held for the life of a page would tell at once, and may
  keep the page out of the browser's back and forward cache. A process lives if its number does, since the same start of the machine. Taking over happens at launch, on the return
  to the foreground, when online again and at a change of person. A frozen tab that comes back finds that its message is another's.
- **A tab where nobody is signed in never replaces a secret that is bound** (ruling R33), nor does one of the same person: it keeps its own in memory for the page. When both are the same person's and
  there are tokens, they are claimed one after the other, and a message refused with one goes again with its own.
- **Subscribing asks at once unless that was asked for within its interval**, and the next question counts from the last answer, or from when none came, not from the subscription. React subscribes
  again at each render when it is given a new function.
- **A secret that cannot be read is not taken for none**, in a file as in a store (ruling R36, below).
- **The constants of SHA-256 stay listed** (ruling R34). Computing them from cube roots would save 460 bytes, but the language lets each engine approximate
  `Math.cbrt`, and crash fingerprints and the bucketing of Remote Config stand on that table.
- **No tab is in charge of asking.** Whoever asks tells the others the answer over a `BroadcastChannel`, and a tab that lives on such answers
  has its next turn one and a half intervals later. It therefore asks by itself when nothing comes any more, whatever became of the other. A leader holding a
  lock would have to be noticed when it is frozen. When the other tab goes, the next question may come 2.5 seconds late.
- **An answer of another tab is taken for an equal question alone** (person, device, conversation, cursor), asked for after this tab's own last
  change, and only when its turn came: `refresh` and the return to the foreground always ask. One answer is held for each conversation, in memory, until the person leaves.
- **On a disk the module has a directory of its own**, `support`, 0700, with files of 0600. `FileStore` writes with the rights of the process, and the
  directory of the other modules is the application's: its rights are left alone. Two processes take turns with a file made only if there is none, which is
  taken over from a process that died.
- **Electron: a window has names, and main has the conversations.** A page names each conversation it opens; main keeps the object, one for all the windows that
  show the same one, so images being added are seen in each and survive a reload. Snapshots are sent whole, to the windows that asked for them, when they
  change. A renderer signs nobody in: `setUserId`, `setAttributes` and `forget` are main's, unlike the config module's, since they decide whose conversations are read (SU-169).
- **What a window sends is cut one past its limit**, so that the client refuses it and shows it as refused. An image is at most 25 MB there; the server has its own limit.
- **React Native keeps a message under its ID and a hash of its content**, because `ReactNativeStore` writes an item once, and a message that waits changes.
- **A store that cannot be read is not an empty one.** Nothing is written over it: what waits stays in memory and is tried again after five seconds, and at each change. What `forget`
  is to take away is what was written until then; it is neither shown nor sent, and `debug` says that it is still there, until the store was read and emptied.
- **A secret that cannot be read yet is waited for, and touched by its deletion alone** (ruling R36, in place of R35; `support/secret.ts`: React Native, a `store` given to the bare entry, Node and Electron).
  Until it was read, what is written without a user token waits as `sending`, and with one only the claim waits; it is read again every five seconds. After 30 the run goes on with a device in memory
  and does not use the stored secret again: two at once is what lost conversations and handed them to the wrong person. `forget`, a sign-out (also `setUserId(null)` when nobody was set) or a second
  person delete it unread. After one person alone it stays, and the next launch binds it. While the very first read is under way a sign-out is only remembered: an application that says
  `setUserId(null)` at each launch, and then perhaps who it is, must not lose what nobody signed in had written. `secretIn` applies who came and left, once and in order; the client does not go through its own list again for
  the secret, or that first null would be taken for the sign-out of whoever came after it. The outbox still needs that list, to know who was first.
- **What the store should hold is written until it does**, a deletion and a binding alike, every five seconds. A process that ends before the store took it leaves the old secret there: nothing can be recorded in a store that refuses it.
- **Reads and writes of the secret are one at a time within a process**, those of a closed client before those of the next. This is why a deletion still owed at `close` may be tried once more: the next client reads
  after it. A binding still owed then is a deletion too: never handed over. One read or write that never answers holds back all that follow, and the next client goes on in memory.
- **One case is accepted** (ruling R37): a person signs in during a run that never reads the secret, or that is closed before its first read of it ended, does not sign out, and another person is the first to sign in at the next launch. That one gets what nobody signed in had written.
  An application that says every sign-out, as SU-164 asks, does not meet it, and the README says so beside that rule. Closing it needs a note of the first person beside the secret, in the store that just failed.
- **A loss is accepted too**: a run that is closed before its own first read could begin, because the read of the run before it is still under way, deletes the secret unread if `setUserId(null)` was said in it. That takes three
  starts within one read of the store, and the null in the second run alone. What nobody signed in had written is then lost to its author, and reaches nobody else.
- **Files share the code, and are read each time**, because two processes may share them; a later failed read then uses what was last read. In a browser `localStorage` answers or refuses at once and for the whole page, so its entry does not have this code.
- **Who is there is asked again after each wait** in the client, also where the function that waited had asked: between its return and its caller somebody else may sign in, and saw the list of the one before.
- **The browser entry is 15.9 KB, under a limit of 16** (ruling R34, after the 15 of R31). 12 is out of reach without losing a function: by share of the minified code, the client is about 11.3 KB, the shared
  identity with its SHA-256 and UUIDs about 2.6, the context and the health probe about 0.8, and the storage, locks and channel about 1.1.

### 38.19 The interface: a support database, its settings, Channels

- **Moss green is told from the other five by its lightness**, `oklch(0.37 0.09 130)` in the light theme and `oklch(0.86 0.1 134)` in the dark one. No hue was free: at the lightness of the others it meets coral for people
  who do not see red and ochre for those who do not see green. As it is, the nearest of the five is 6.3 away (Oklab, times 100) under simulated protanopia and 16 under deuteranopia in the light theme, 10 and 7 in the dark one; the closest pair there was
  before is at 2.1. Text in it reads at 8.7:1 or better in both themes, on each surface.
- **How many conversations wait is read from the inbox**, one request for each support database that is named, on the project page and in the open switcher. A field in the list of databases would have put a count under
  every page, whose sidebar reads that list. It is the count of the view To answer, so a snoozed conversation is not in it, unlike in what a deletion announces.
- **Channels asks its question each time**, starting from Yes where user tokens are required and from No elsewhere: nothing is stored. A database that requires them says that the code for No would be refused.
- **The backend's route is apart from the snippets of the runtimes** (`userTokenRoute`), since it is one more thing to do and not another runtime. It names the project's ID, and takes the secret key from the environment.
- **The export of one person is a file made in the page**: the request has a body, because an address must not be in an address bar.
- **The preview of a saved reply shows two people**, one who gave their name and one who gave nothing, with the function that fills it in the inbox.
- **`ApiError.details` stays a list**, and what a refusal holds as an object, as `conversation_changed` does, is in `ApiError.holds`: nobody who reads a list meets an object.

### 38.20 The interface: the inbox

- **A reply and a note are two boxes, not three buttons under one text.** The box of a reply has Send and Send and solve; the box of a note has Note, another frame, another ground, an icon and "For the team only". With the three side by side,
  a press beside the right one would tell a person what was meant for a colleague.
- **`lastSeen` is what was under the reader's eyes**, not what the page holds: an entry counts once its last line was in view, not behind the strip that lies over the foot of the timeline, while the page was shown. On a first visit nothing
  was seen before that, and after a merge it is what the server says was read. It is read at the press. A reply sent without going down to what is announced meets `conversation_changed`. The same position is what is marked as read. A note raises it by nothing:
  it is taken whatever was written meanwhile, so the page reads again and shows the first entry that was not seen.
- **A reply has one `Idempotency-Key` from the press until its outcome is known**, as an opening has (38.13), and `POST …/replies` and `…/proposal/send` take it. `lastSeen` alone did not keep a reply to once: after a lost answer the next poll
  showed the reply to its author, and with that let a second one through. The key is of the member, the conversation and every field; a repeat answers the reply as it is by now. It is written in the transaction of the reply,
  after the locks of the member and the database and before that of the conversation, as for a message a backend adds. Taking the reply back does not free the key (38.13):
  a page that still asks is told `already_taken_back`, stops, says so and leaves the text in the box. So nothing waits for a slow answer before it is taken back. The undo leaves at once, and once it is done the page that sent the reply stops asking about it.
- **What is being sent lives outside the components** (`sending.ts`, `openings.ts`), by member and conversation, and in `sessionStorage`: leaving the conversation or loading the page again changes nothing. When no answer comes, or one of 500 and more, the page
  says that the reply may have left, and asks again with the same key, up to every ten seconds. It is never called unsent. "Stop asking" gives the text back, and says to look first. A refusal is an outcome, except one that comes before the key is
  looked at (403, a conversation that is gone) once an answer was lost.
- **A note has no key.** Its author looks at the timeline after a lost answer; nobody outside the team is told twice.
- **Every request of the inbox says whose page it is** (`Inlet-As`), and the server refuses it under another session with `signed_in_as_another`. To ask who is signed in before each save would have left a moment between the two, and a save made
  while the page closes has no time for two requests. The header gives no right: it only takes one away.
- **Another member who signs in at the same tab gets a new page, at the projects** (`lib/session.ts`). The query cache and the address are of the one before: their conversation, their draft and how far they had read. A sign-in and an accepted invitation both go through
  `signedIn`, and loading the page is what surely leaves nothing in memory. The same member is led back to where they were.
- **The address one is led back to is a path of Inlet**: one "/" at its beginning and no backslash, else the projects. A browser reads `//host` as another origin, and refused to go there with an error.
- **Signing out saves first**, and asks when something would go that the server has no place for: a second text in a conversation, images, a first message to somebody, a reply without an answer.
- **"claimed, not verified" stands beside a name whenever the person has neither a verified user ID nor an address the backend gave**, also when they typed a name: a name proves no more than an address.
- **Nothing that arrives scrolls the page**, even for a reader at the end. The page measures where the visible entries stand before and after each drawing and corrects the difference (`useStill`), because browsers do this in part
  and may follow a row that itself moved. What comes and goes (who is here, the ten seconds, a proposal) has a place that is kept for it, or lies at the end of the timeline.
- **The ten seconds follow the member to the next conversation.** Whoever answers forty in a row is two further on when they see their mistake. Taking a reply back leads back to its conversation. One that had opened its conversation reopens
  the dialog it was written in, with its text.
- **Drafts are kept twice.** The server has one text for each member and conversation, of either kind. The tab keeps both kinds and their images in `sessionStorage`, by member and conversation. Signing out removes this member's after it has saved them, and leaves those of another who had not signed out. The server's copy is
  what another browser starts from. Before a send, the page waits for the save that is on its way and starts none.
- **A proposal is shown at the end of the timeline**, just above the box, so that one that arrives pushes neither the text being typed nor what is being read. Use sends it as it is. Edit adds it after what was begun, and replaces nothing.
- **A link in a reply or a note always shows its address**, and not in a proposal alone: a key may have written either after reading a stranger. What a person wrote has no link at all.
- **What is searched for is not in the address**, unlike the view, its filters and the open conversation: it may be somebody's email address, as the `POST` of the search says.
- **Counts above 1,000 are shown with two figures**, "about 12,000": the server counts them once a minute.
- **The inbox has no page header.** The name of the database stands in the switcher above it, and stays a heading for whoever hears the page. The header took 76 pixels of height from the messages, which have about 290 at 1280 by 720.
- **The channel is not among the filters**: there is one until stage C.

### 38.21 The acceptance of stage A

- **The packed package, on a site of its own origin.** `e2e/api/support-acceptance.spec.ts` packs `inlet-sdk`, serves its browser entry from a server that also gives user tokens, and asks the real API across origins, as an integrator does.
- **A second server where the suite's own cannot tell**: with its limits on, without ClickHouse, with nothing optional on a new database, or just started, since retention runs at a start. No reply may be on its way in the first one meanwhile, because the answers
  held in memory are of one process.
- **A lost answer is not always followed by a repeat.** The module finds its message in the conversation at the next read, and is done. The test keeps it from reading until it has repeated.
- **`Inlet-As` is in the OpenAPI document of every route that reads it**, added in one place beside the hook that reads it, with its `409`.

What the inbox asks every four seconds, for a conversation of 200 entries (140 messages and 60 notes of about 215 characters), over HTTP from the same laptop, with other work on it (load of 31), 300 calls each:

| Request | Bytes, not compressed | Median | 95th percentile | CPU of the server for each |
| --- | --- | --- | --- | --- |
| The conversation, 200 entries | 125,843 | 12.9 ms | 42.6 ms | 6.5 ms |
| The same with `limit=1` | 2,029 | 8.5 ms | 29.5 ms | 3.2 ms |
| The list, 50 rows, with its counts | 50,822 | 9.3 ms | 25.0 ms | 4.1 ms |

### 38.22 The load, the kills and the versions

**Measured on the bundled stack held to 2 vCPU and 4 GB**, without ClickHouse, with `scripts/support-load.mjs` (`CONTRIBUTING.md`, "Load tests"), December 25, 2026: PostgreSQL, RustFS and Inlet pinned to the same two processors of Docker's virtual machine on an
Apple M5, with 1.5, 0.5 and 2 GB; 200,000 conversations and 1,503,858 entries, 2 GB. All of it at once: 400 polls a second from 2,000 applications, 20 members whose list, conversation of 200 entries and presence are asked every four seconds and who open another
conversation twice a minute, 2 messages a second (the reference day has 0.1 on average), replies, a search every two seconds. In the two runs that decide, each application also asks for its list once a minute and marks a reply as read. The client ran on the same laptop, which others used too. At the 95th percentile, in milliseconds:

| Budget of 9.4 | Asked | Two runs of 11 minutes, quiet machine | 11 minutes, busy machine | 12 minutes, before the ceiling below was fixed |
| --- | --- | --- | --- | --- |
| Load average during the run | | 1.1 to 5.1, 1.0 to 2.9 | 9 to 10 at its ends, 15 in between | 26 to 12 |
| Client request with nothing new, on the server | 10 | 0.6, 0.4 | 2.1 | 1.3 |
| The same, seen from the client | 10 | 1.9, 1.8 | 12.7 | 5.5 |
| Message stored | 150 | 21, 18 | 124 | 48 |
| Visible in an open inbox | 5,000 | 3,840, 3,819 | 3,908 | **7,693** |
| A view with its counts | 300 | 17, 16 | 133 | 66 |
| A conversation of 200 entries | 200 | 16, 13 | 150 | 44 |
| Search, the seven kinds together | 1,000 | 82, 61 | 483 | 260 |
| … an ordinary word | 1,000 | 189, 115 | 975 | 643 |
| … an address | 1,000 | 52, 36 | 611 | 213 |
| … a word of one conversation; the beginning of a name | 1,000 | 42, 44; 58, 46 | 186; 176 | 88; 93 |
| … a common word; two; words that never meet | 1,000 | 21, 18; 28, 21; 9, 9 | 120; 146; 41 | 66; 71; 26 |

Each kind of search was asked about 47 times in a run. The process of Inlet used 10 to 11% of one processor in the quiet runs, 30 and 23% in the others; what PostgreSQL used was not noted.
Stage A has neither inbound email nor the context panel: their two budgets are not measured.

- **Every budget of stage A holds on a quiet machine**, and nothing grows with time: "nothing new" was between 1.6 and 2.2 ms at the client in each of the 22 minutes, the ten-minute mark included, where all the remembered answers end. On the busy machine it missed, with everything else two to eight times as slow. How much of that was
  the machine and how much the client on it was not taken apart.
- **"Visible in an open inbox" is the interval.** The page asks four seconds after its last answer, so 3.8 s of it are the wait. The query of the list reads 51 rows of `support_conversations_latest_idx` in 0.04 ms, the rows take 1.3 ms and the counts 3.1.
- **"No database read" is of the conversations, not of the proof.** Counted at PostgreSQL over 12,000 polls with nothing new: no query on a conversation or an entry but the worker's one a second. The proof of a device is held for ten seconds (SU-040), and it asks every five,
  so every second poll of a device looks up its row, in 0.04 ms: 2,939 queries. A user token asks for none of its own. The key, the database and the project's secret make three each in thirty seconds, whoever asks.
- **The slowest search is for an ordinary word**, in 1,500 to 16,000 entries. It is far from its budget on a quiet machine and at it on the busy one: its plan reads each entry that has the word from the table (15,070 pages for 16,144), so it
  depends on what PostgreSQL holds in memory and on the disk. *Rejected*: making it walk from the latest conversation instead, which is faster for these and takes seconds for a word found in the oldest only (38.11).
- **After a start nobody's answer is in memory**, and 2,000 applications are read again within five seconds: 6 and 7 ms on the server at the 95th percentile, 0.5 to 1.9 s when the machine was busy.

**The ceiling of a thousand requests a minute counted an office as one.** Twenty members ask 900 times a minute before anybody opens a second conversation. In the first long run 1,381 of their requests were refused, and a new message was visible after
7.7 s, a budget missed. The same happens to everybody at once behind a proxy that Inlet was not told of. The ceiling now counts a signed-in session of its own (`keyGenerator` in `app.ts`), by its signed cookie and without a query, and no tighter
limit does: with ten more attempts for each session, signing in would bring more sessions without end. *Rejected*: a higher ceiling, which a larger team meets again; asking less often, which the five seconds for a new message to be visible do not leave room for.

**Killed a hundred times with `SIGKILL`** while 20 clients wrote and 5 members replied, each request sent again unchanged until it was answered (6,452 times): 7,197 messages in 652 conversations, each stored once; 1,978 replies, each released once, as a trigger in
PostgreSQL wrote them down; 793 taken back, none of them released; each person held exactly what was sent, once; every conversation then took a message and a reply; no answer was a 500, and all 1,023 announcements left. Nine requests had been done though their answer was lost.
A first run of a hundred gave the same (5,231 messages, 1,437 replies, 471 taken back). In it ten Slack messages were held by a worker that died, and left after the lease of a minute. It ended with 1 on its last check, which gave up on Slack's queue after four minutes; the check now waits for as long as the queue gets shorter.

- **Slack takes about 40 announcements a minute**: ten, a second apart, at every third turn of five seconds. A burst of 750 takes 20 minutes to be told. No announcement leaves while Inlet lives less than five seconds, the time to its first turn.

**The version before runs on the migrated database, and does not know support.** Checked with the image of `main` (Release 10) on data of every capability, then this version, then `main`, then this version. What to avoid meanwhile is in `docs/DEPLOYMENT.md`, "Going back from it": a member
removed from a project keeps the access given to a support database, an erasure does not reach the conversations, and the deletion of a project leaves its images and its Slack address. Nothing is lost otherwise. **The migration takes 0.24 to 0.32 s** with a million announcements, 100,000
users and as many invitations, and holds `projects`, `invitations`, `notification_deliveries` and `analytics_pending_erasures` for itself, and `users` against writes.

**A migration does not wait for a lock without a limit** (`migrate.ts`; every one of them, also those to come). With a reader holding `projects`, such as a backup, it waited behind it, and every later read of `projects` waited behind the migration: six seconds in the trial, the length of a backup in life, and
for the version before too, where a host starts the new container first. It now gives up a lock after five seconds, as the upgrade to Email does, leaves the others two, and begins again, ten times. Then Inlet does not start, says what holds the tables, and has changed nothing. The limit is set in the
transaction of the migration, since a pooler shares connections. *Rejected*: leaving the second try to the next start, as 37.20 does, which is slower for a query that ends in ten seconds and stops a host that does not start a failed container again.

### 38.23 What the final review changed

- **An answer of Inlet is JSON, and a refusal of it has a code.** Anything else comes from something in between, as from Traefik while a container is replaced: it says nothing of what Inlet did, whatever its status. The interface decided
  "not sent" by status, and its author pressed Send again under another key, so a person received a reply twice; the SDK failed a message for good. `request` of `lib/api.ts` now throws an `ApiError` for a refusal of Inlet alone, for every screen, so that nobody who judges by code or status has to know. The SDK
  takes it for `network`, but a 429, which may be the proxy's own limit, and a 413, which is final whoever says it: an image too large for the proxy would be tried for ever, and hold back every message behind it. A code is any text: one that an older page does not know is still a refusal.
- **A page answered for `/v1/health` is no deployment without support.** An empty list of capabilities is asked again at the next try and not after ten minutes, since Inlet always lists something.
- **Taking a reply back is asked until it is answered**, as sending is. "Not there" after a lost answer means that the first one did it, and the text is taken from the page.
- **Whoever writes in a support database waits half a second for its deletion, and is told `support_busy`.** The deletion holds the row until its cascade ends, and each writer held one of ten connections: all of Inlet stopped. `shareDatabase` has the limit, begins every transaction that writes, and lifts it before the
  next statement. A share conflicts with a deletion alone, so nothing else is ever refused for it. A device's `last_used_at`, a draft, a read mark and an invitation had no share, and waited through a foreign key or a row of the cascade. *Rejected*: a limit for the whole transaction or connection, which would refuse a write that only waits for a large merge. A deletion waits 15 seconds for the writes under way.
- **The last use of an API key is skipped when its row is locked** (`touchCredential`): the deletion of a project holds its keys, and every request with one waited.
- **Nothing is taken for read across a gap.** When more came than a page of 200, the page reads what is between, asking again every four seconds until it has it, and begins at the first of it. A refusal that comes late leads to what is still unread, and not back over what was read meanwhile. The first visit is the exception, as before: it begins at the end, with "Show earlier entries".
- **`loadImage` gives a `Blob`** for an image of an entry the conversation shows, asked for each time and held nowhere (ruling R42). In Electron the bytes cross the IPC, and main answers for a conversation the window holds alone. It rejects with a `SupportError`, and `onError` is not told: whoever asked knows. The browser entry is 16.3 KB, and its limit 17.
- **An address that cannot be one is left out by the SDK**, by a pattern a test holds to `emailAddressSchema`; the shared function needs `URL.canParse`, which React Native has not.
- **Names lose their marks of direction in `personName`** and not in the markup alone, which reaches neither a title nor a toast. Of two colleagues with one name, the one chosen from the list is told, for as long as the tab has the note; of a name typed by hand, or a note from another browser, all of them are.

### 38.24 Stage B: links to crash groups (SU-072)

- **A link holds two IDs, and no foreign key to the group.** With one, whoever writes to the conversation would wait for a group, a crash database or a project being deleted. A link whose group is gone is shown as deleted to who could read it, counts among the ten, and may be removed.
- **Who cannot read the crash database is told that a link exists, with the ID of the group, and nothing else**: not which database, nor that the group was deleted, while its database is there. Once the database is gone nobody's right to it can be asked, and everybody is told. The title, the state and the database are read when they are shown, by the rights of the reader: an activity and an export hold the ID of the group alone, and only the row of the link holds that of the database. The link is the conversation's, so a Creator may remove one they cannot read.
- **One refusal for every reason**: another project, a database the member cannot read, one that does not exist, a group that does not. All are `crash_group_not_found`, in the same words. *Rejected*: the 403 or 404 of `requireCrashDatabase`, which tells which databases exist.
- **A merge joins the links, past ten**, and refuses nothing. For a group both had, `woken_at` keeps the later time, so that what was told stays told.
- **A link is no entry of the activity log of the database** (SU-134 does not name it): it is in the timeline of its conversation, as a tag is.
- **`0002` changes two indexes of `0001`**, those of To answer and Snoozed, which must know the third kind of snooze. Stage A would run on the migrated database, without the first of them for its view To answer.

### 38.25 Stage B: waiting for a crash group (SU-015)

- **Two passes of the support worker look at the groups, every 5 seconds, and lock none.** Resolving, ignoring and deleting, by whoever and however, are then one case, and a crash report never waits for a conversation. A group that is resolved and open again within one interval wakes nobody. A regression that is resolved within one is not told.
- **Who cannot read the crash database cannot snooze on its groups**, linked or not, open or not, in one answer: that of a group that is not linked. *Rejected*: accepting whatever the state, since the conversation would come back within seconds and say that the group was resolved. They still read that a conversation of theirs waits, and why it came back, which SU-015 asks to be written in its timeline.
- **What waited is told of a regression once, when the group was resolved as its wait ended** (`woken_at`, written by `endWait`), whatever ended it: the pass, the person, a member, a reply that solves, another snooze or a merge. One whose wait ended while the group was still open is told nothing (ruling B-R5). Snoozing on the group again forgets the earlier wait.
- **A regression opens a conversation however long ago it was solved**: SU-013's 30 days are of a message, and the team may open one at any time. Its assignee, if they have left, loses it as at any opening (SU-014). It ends no snooze: one that was set since is a later decision.
- **A merge keeps the target's own snooze, of this kind as of the others.** The wait of the source ends with it, though its link moves. What the source was to be told of a regression goes to the target.
- **Taking a reply back restores the wait, also on a group that is resolved by then**, and the next pass ends it. Not on a group unlinked meanwhile, and not a snooze that has ended since: whatever ends one takes it out of what the replies on their way would restore.
- **What opens a conversation that a reply on its way had opened opens it for good.** A reply sent with `then: 'open'` left the event nothing to change, so taking it back gave the state from before the event: a message unanswered in Waiting, a crash that had come back in Solved. `applyCause` now writes the event into what that reply restores, for every cause that opens (a message, a snooze that ends, a regression, a merge, an assignment, a member). It mends stage A too, and the person is told `open` once they have written, where it said `answered`. The activity of the change goes with the reply, as before: the message or the event itself stays in the timeline.
- **One in Filtered comes back and is told as any other**, as when its time comes: nothing is announced, and it stays in Filtered.

### 38.26 Stage B: the panel's parts from PostgreSQL (SU-100, SU-101, SU-103)

- **An installation and a session are always claimed, and warned of once they are known with somebody else's identity** (ruling B-R6). Every item says how it was found, and an installation or a session never says more than `claimed` there (SU-035). The head names one, in every part where it found something, when any crash report or submission that the reader can read carries it with a user ID, or any other conversation of the support database with a verified user ID or a vouched address, and that is not the identity proven here. It is decided for the ID, not for the rows shown: Zoe's crash names her and her submission may not, and one row that names her may be behind twenty that do not. A placeholder such as `anonymous` is nobody's. *Rejected*: always warning, which puts the same sentence above everybody without an account, whose own crashes are found no other way, and is read by nobody. *What stays*: an installation that never carried an identity is not named, since nothing tells a stranger from its owner; and once two people have proven themselves on one installation, each of them is warned of.
- **A user ID that is only claimed is named wherever it found something**, on the page or not, beside an installation or a session that is too. An address is, when a conversation shown was found by nothing surer: one found by their device too is theirs whatever they typed. An address is as sure as the less sure of the two conversations: one typed elsewhere, by somebody, is shown as claimed there, without a warning about this person, who has it vouched.
- **The latest submissions of a person are found first and sorted afterwards.** Asked for by date with a limit, PostgreSQL walked the index of dates back from the latest, and read a million submissions of others to find those of somebody who wrote long ago. The order is by a sum that no index has. It mends the profile of UX Analytics and the contact of Email too.
- **Other conversations are found by a user ID that is verified on both sides.** One that only claims the ID is not listed beside its owner's, nor its owner's beside it. They stay found by the search.
- **What cannot be read is left out before anything is looked for or limited**, so an answer is the same as in a project without it.
- **Ten sessions are kept, and another installation begins them anew.** A conversation holds the last installation ID only, and the erasure of an earlier one (SU-142) does not find it: its sessions would have stayed. A person with two devices loses, in this conversation, the crash of a session on the other device whose report carries no user ID. A conversation that continues another (SU-013) takes its last session alone, for the same reason: after a merge the earlier ones may be of another installation.

### 38.27 Stage B: usage, email and what their app receives (SU-101 to SU-103)

- **The panel reads the event store beside the query slots, and takes none (AN-205).** They are the analytics pages', and a store that hangs would let the inbox hold them. It answers `unavailable` at once when they are all taken. Otherwise its reads go through a queue of their own, six at a time for the whole server and one for each reader and database. Each has one thread and 64 MB, whatever the operator gives a funnel: 8 MB were enough for a user ID with 3,000 installations and 100,000 events among four million, and all six together may take half of one funnel's default. With six, 20 members who open a panel at once, with two databases 50 ms away, all have their answer. *Rejected*: a free slot taken without waiting, since the same member's analytics page would then wait behind their panel, and two analytics databases of one project could not be read at once.
- **A database has a second for all it is asked, and what is given up is ended.** The connection is closed, on which ClickHouse cancels a read (`cancel_http_readonly_queries_on_client_close`, which every read sends), and `max_execution_time` is 1, for a proxy that would hide the close. A reader who leaves ends it too. No PostgreSQL connection is held meanwhile.
- **`unavailable` is an outage, a full store or a limit reached.** Any other error is a defect and is answered as one. `partial` is the same for the older events alone: the profile and the events of its last week are kept, and the warning that they call for.
- **A database is asked once, and a second time only for older events.** One statement finds the profile and the events of its last week, since each statement is a turn in the queue and a way to the store. It reads the time, the ID and the name of the events it looks through and not their params, which made the second look eight times slower; the one param shown is read last (38.32).
- **An event is before the message when its device's clock says so, or when it had arrived.** A clock up to a minute ahead is not corrected (UX Analytics B.1), and what the person did just before would be missing.
- **One profile for each database: that of the proven user ID, else that of the installation they write from, else that of the user ID they claim.** Joined, the events of a proven and of a claimed ID would be one list. The email contact is chosen the same way: the proven user ID, else the address, else the claimed user ID. Without a contact, the address is asked for by itself, since mail and suppressions do not need one.
- **The usage part warns by what it has in its hands** (ruling B-R7). It warns as 38.26 says, and also when the installation leads to a profile whose user ID is not the one proven here, since that user ID is on the screen. The other parts do not ask the event store, which may not answer them: they may be silent where this one warns.
- **The last events are looked for in the week the person was last here, then in everything kept**, since the store has a partition for each week.
- **What their app receives takes named fields of the stored context and nothing else**, because a client wrote it: a country in it is not read. In that part an ID that is not surely theirs is warned of when the answer would be another without it.
- **A table that hangs takes one connection for each part that reads it** (`inParts` of `context.ts`, over `withinLimit` of `beside.ts`). Each part, and the links, has one place for the whole server, waited for without a connection, and five seconds for all it asks, in one transaction with that `statement_timeout`; past them it is `503 support_busy`, and a reader who leaves gives up the wait. Before, two conversations opened while `crash_reports` was locked took all ten connections. *Rejected*: places shared by all parts, since the first two conversations then hold the email back while crash reports hang; and one answer to "is it somebody else's" shared by the four parts that ask it, since the reader it was asked for may leave before the others.

### 38.28 Stage B: from the other pages to the conversations (SU-104, CR-122)

- **An ID is matched on any participant of a conversation, and a session on any of the ten kept**, as an erasure does (SU-142). The panel asks with the requester alone, because it shows things about them; here the page asks which conversations carry its ID, and SU-104 says "carry". A merged conversation is found where it went.
- **`foundBy` says, for each kind, the surest of its matches**: a conversation that has both a proven and a claimed `zoe` is `verified`. It does not say which of several IDs of one kind matched.
- **Nothing to read is an empty list, whatever the reason**: no support database there that the caller can read, no role in the project, or no such project, as in `GET …/email-contacts`. *Rejected*: `project_not_found` without a role: somebody with a crash database and a support database, and no role in the project, cannot know beforehand whether the second is of the project of the first.
- **A conversation is read by its ID, one after the other, and PostgreSQL is held to it.** Left to itself it read every conversation of the deployment, even for one session, which also made a reader feel databases they cannot read. 10,000 of 200,000 take 20 ms, from memory: PostgreSQL asks for about 40,000 blocks, those of the index at each step included, of which as many as 10,000 are pages of conversations that may each be another. A cold disk was not measured, and would read those one by one. Sessions are looked up one by one first, since PostgreSQL takes fourteen together for a good part of the table and reads it whole.
- **The counts of a group are null when they are not known.** They are asked beside the rest of the crash page. A second is for the whole of it: the rights, the wait for a turn and for a connection, and the count. Two are counted at once on a server, and the others wait for their turn within their second, without a connection. *Rejected*: null at once to a third, which left most of ten pages opened together without counts that take milliseconds. Without the two places, thirty crash pages, while support hung, took every connection and held a crash report for three seconds. Any error is logged and answered with null: support never fails a crash page, and "none" is not said for "no answer". Conversations in Filtered are left out, since they enter no figure (SU-063).
- **The list of conversations takes `crashGroupId`, and `waits` with it**, in every view, since CR-122 asks for a link from the counts to the conversations. `view=all` holds as many as are counted. It asks no right to the crash database and never says whether the group exists: it matches the IDs that the links of each conversation show to its readers. The links are found first and each conversation is then read by its ID, or the plan walks the view back from the latest.
- **`support_crash_links_group_idx` holds the database too**, so that a count reads no link of a database the reader cannot read. `0002`, undeployed, was edited for it.

### 38.29 Stage B: agents, erasure and export (SU-141, SU-142, SU-150 to SU-154)

- **`get_conversation_context` asks for all parts at once and gives those that came within ten seconds.** It takes an ID or a number, as do the routes of links and context. What a part refuses (4xx) fails the call with its reason: told as an outage, a wrong ID was asked for again without end. `unavailable` names a part that failed or was late, and the usage when no event store answered; `partial` the usage when some of it did. Both are said in words too: neither is "nothing". The links of the conversation are a part, since FD-021 wants their route reached.
- **What was only claimed is said before the mark, in Inlet's own words, part by part**, and stays in the data: beside the words of strangers alone, an agent might take the warning for one of theirs. That text holds counts and names of parts, never a title or a name.
- **An answer has about 30,000 characters, and a short part leaves its room to the long ones.** What is left out is counted, with the `part` and `from` that read it. Something is shown whole or not at all; asked for alone, a part gives one unit at least. The unit of `config` is the parameter, since one database may hold more than an answer. `from` is a place in a list that is read again: what arrives meanwhile may show something twice.
- **Linking and unlinking are not destructive** (as ruling R30): each undoes the other, but for the snooze, which the description says.
- **`find` has a second on the server, and two places with the counts of a crash group** (`besideAPage` of `beside.ts`, for both): fifteen lookups while support hung took every connection. Late, it is `503 support_busy`, since an empty list would say "none". Its rights are read in its place too; those of the counts are not, so that a crash page of a project without support waits for no turn.
- **The tools of the other types ask by one request more, which can only add**, and wait a second for it. With conversations, the whole answer goes after the mark, since their subjects are of strangers. Without any, or without a support database, it is what it was, and `null` says that they could not be read. Of a profile with many IDs, the one asked for and the 19 seen last are looked for. `get_crash_group` gives the counts it has already, under the same name.
- **An erasure takes links and sessions with the conversation, by cascade, and no copy exists elsewhere**: a test looks for a linked, awaited and shown crash title in every table of support.
- **The preview names by number the conversations that stay and lose context**: those whose requester has an installation, a session, a user ID or an address of a crash report, a submission or a contact that would go, in the databases the caller administers, or an installation that is the erased user's alone. That is how the panel would have found them. The sessions are looked up one by one in their index: compared as one list with every participant, 5,000 of them took 16 s. That index has no `fastupdate`: with it, new entries wait in an unsorted list that each lookup reads whole until a vacuum. Among 200,000 participants, none vacuumed, 1,000 sessions then take 2 ms in place of 1.4 s, 20,000 take 38 ms in place of 29 s, and a message costs the same to store (3 ms, 5 at the 95th percentile). While the event store does not answer, the note says that conversations may be missing, since the installations that are a user's alone are not known. *Not named*: who loses only some events of a profile, which needs the event store and leaves the profile. Links to crash groups lose nothing, since an erasure deletes reports and no group.
- **A person's export holds no link and no context.** A group is the team's sorting, its ID says nothing to the person, and its title is of everybody who met the crash. The context is not support's: each database exports its own, and `about` says so to whoever hands the file over.

### 38.30 Stage B: the panel, links and the snooze on a crash in the inbox (SU-015, SU-072, SU-100 to SU-103, SU-110)

- **One panel: who it is, then crashes, then the rest.** The person and the warning about what they claim are held by the conversation, so they are there at once and nothing can push them. Crashes come first of all that is looked for, those of the conversation's sessions before the others.
- **Parts are drawn from the top, each when those above it have answered.** After 1.5 seconds all are drawn. One that is late by then has a line of one height, "No answer yet", which becomes "Found after the rest" with Show: it never opens by itself under a pointer. One that failed has the same line. To ask again gives up the request that hangs, which the query library would otherwise join. Any part is given up after ten seconds, since a browser has six connections to a server.
- **A part is asked once for each opening, after the reader has stayed a quarter of a second**, so that going through the list with a key asks nothing about those passed. It is asked again on Look again, with another session of the same person, and when a session that had ended is back. With another identity the whole panel begins anew: what was found for one ID is never shown under another. Nothing is kept once the conversation is left. Links are read again when an entry of the timeline names a crash group.
- **The warning about claims is one box, at the head of the panel** (ruling B-R11). A part says in one line by what it was found, and has the box itself only for a kind that the head does not name: above every part, nobody would read it.
- **Where Inlet speaks, a title or a subject stands between quotation marks it cannot close** (`quoted`), without marks of direction: anybody who can send a crash report writes its title, and "verified by your backend" would read as Inlet's word. As a link in a list of crashes or conversations it stands alone.
- **The keyboard stays in the panel** (`useFocusKept`): when what had the focus is taken off the page, the heading of its part has it, or that of Person.
- **The notice over the conversation says why it is back and how the crash stands now**, from the link, to who can read it: "was ignored, and is now resolved in 1.5.1". To others, and in the timeline, only what happened, which stays true. The timeline names no release: the link holds the latest one, which may not be that of an older entry. The notice stays until somebody replies, solves or snoozes.
- **The links are read again when the snooze menu opens**: a crash opened again by hand leaves no entry in the conversation. The crashes stand last in the menu, and none leaves it while it is open, so that the answer moves nothing under the pointer.
- **What a crash filter is called is read from the links of its first row**, so by the rights of the reader. The same answer says whether a selection may wait for that crash: in bulk it is offered only where the list is narrowed to it, since every row is then linked. In the address the filter is `crashGroupId` and `waits=true`, as in the API; taking the first off takes both.
- **Linking by hand is in More actions**, for who can list a crash database of the project. Those routes do not read `Inlet-As`, so the page shows their answer only once a route that does has confirmed the member afterwards.

### 38.31 Stage B: the conversations on the pages of the other capabilities (SU-104, CR-122, AN-128, EM-020, FR-213)

- **The pages always ask, and show nothing until there is something.** While the answer is awaited nothing says so, since a placeholder would go away in every project without support. The card stands last in its column of a submission, last in a report, and before the contact's ID. On a usage profile it is beside the crash groups and submissions, above the events, since under a long feed nobody would find it: an answer that comes once the events are drawn takes one line with Show, as in the panel of the inbox.
- **An answer that did not come is told as "not known", with Try again**, whatever the reason, and after ten seconds when nothing came at all. Once somebody asked again, "none" is said too, since a line cannot go away under the button they pressed.
- **A profile asks by the ID of its page, then by the latest 19 of its identity history**, as its crash groups and submissions are found, and as `get_analytics_profile` does. A submission asks by its three IDs (FR-213), and not by an address among its answers.
- **The counts of a crash group stand under its figures, one line for each support database**: conversations, and those that wait, each a link to the inbox narrowed to them. Those that wait are said while the group is open: once it is resolved the worker brings them back within seconds, which the page does not see.
- **What the reader may read is looked at apart from the conversations**, in two places of its own (`placesOfRights` of `beside.ts`), so that who can read no support database is answered with nothing also while support hangs and others wait. Only a lock on the tables of the rights themselves still answers them `support_busy`. *Rejected*: that look without a place: under such a lock each page would take a connection. The counts of a crash group look at the rights in the same two places.
- **The page asks for its member (`Inlet-As`)**. Under an ended session, or somebody else's, it says nothing of support, not even that it is not known.

### 38.32 Stage B: the acceptance, the versions and the documentation

- **"The crash group of the session first" is shown with the packed SDK**, crash module and support module in one page, with no ID written by the test: the crash and the message carry the session that the SDK gave them. A later crash of the same person, in another session, comes second though it is the latest. Journey 5.2 is played whole, with somebody who
  is not signed in and opens the application again after the crash: there the usage module is what keeps the two together.
- **The panel names the screen of a `screen_viewed`** (journey 5.2), and reads no other param. `params` leave the inner query as they are, so ClickHouse reads them for the 20 events that are left and not for all it looked through (lazy materialization). With two million events of 20 params: about 45 ms against 17 for an installation with a second look, about 90 when they are read at once, and no difference for a user ID.
- **Release 10 to this version, both migrations at once**: every row the same, the next start of Release 10 on it works and touches no row of support in 75 seconds, and a crash resolved there brings its conversation back once this version runs again.
- **Stage A on the database of stage B reads, answers, takes back and merges, and does not see the third kind of snooze.** What waits for a crash stands in Waiting or To answer there, so nothing hangs unseen while it runs. The harm comes after: it ends a wait in the two columns it knows, so a conversation whose person wrote is snoozed again under this version, unanswered and
  in no view of the team. `docs/DEPLOYMENT.md` has the statements that repair it, the sessions and the links of merged conversations, each tried on such a database. *Rejected*: a pass that repairs by itself. Stage A was never released, and the deployment there is goes back to Release 10, which writes nothing of support.

**The load, with a panel beside each conversation.** `scripts/support-load.mjs`, with its step `context`, December 26, 2026, the image of 4ff5353: the workload of 38.22, and beside it 100,000 crash reports in two databases, 100,000 submissions, 60,000 contacts, a config of 60 parameters and ten million events. PostgreSQL, RustFS and Inlet on two processors with 4 GB as in 38.22, ClickHouse on two others. Each of 20 members opens another
conversation about twice a minute, and the page's seven questions are asked at once. Two runs of 11 minutes, load average 1.8 to 4.2 and 1.1 to 3.2. At the 95th percentile, in milliseconds:

| Budget of 9.4 | Asked | Run 1 | Run 2 |
| --- | --- | --- | --- |
| Panel: usage | 1,000 | 108 | 95 |
| Panel: crashes; submissions; config | 1,000 | 39; 39; 37 | 36; 35; 36 |
| Panel: email; other conversations; links | 1,000 | 25; 20; 20 | 26; 20; 21 |
| Client request with nothing new, on the server; seen from the client | 10 | 0.9; 2.4 | 0.9; 2.3 |
| Message stored | 150 | 32 | 30 |
| Visible in an open inbox | 5,000 | 3,835 | 3,817 |
| A view with its counts | 300 | 32 | 33 |
| A conversation of 200 entries | 200 | 31 | 32 |
| Search, the seven kinds together; an ordinary word | 1,000 | 110; 186 | 78; 192 |

- **Every budget holds, and one place for each part (38.27) is enough**: 894 panels, none refused, and no usage `partial` or `unavailable`. Crashes, submissions, config and usage found something in every one, email and other conversations in two of three. The slowest part took 784 ms once in the first run, in a moment when everything took about 700, and 110 in the second. That moment was not explained.
- **Messages, views and conversations took up to twice as long as in 38.22** (18 to 21, 16 to 17 and 13 to 16 ms). What of it is the panel, and what the event store and the larger database, was not taken apart.
- *Not measured*: twenty panels opened in the same instant (they open within four seconds at the start of a run), and the ten million events a day of UX Analytics.
- **`0002` takes 5 to 11 s with 200,000 conversations**, twelve times on a busy machine, nearly all of it the `UPDATE` of the participants.


### 38.33 Stage C: reading a message (SU-055, SU-059, SU-060, SU-062)

- **`postal-mime` stays.** It reads ISO-8859-1, ISO-2022-JP, Shift_JIS and GB18030, in the body, the subject and a file name, and knows more names of charsets than the platform. It has no fault with Windows-1252 either: Node.js 22 has one, and reads it as ISO-8859-1, so that "€", "…" and the quotation marks come out as control characters. `read.ts` puts them right. Node.js also reads the characters that Hong Kong added to Big5 as private ones: they are shown as unreadable (�).
- **A guess is not an answer.** The parser reads a charset it does not know, or that is not named, as UTF-8 or else as Windows-1252, and does not say so. Here a text part that is neither UTF-8 nor of a known charset makes the message unreadable (`UnreadableMail`), as the import of contacts refuses such a file; so does a text of which more than a tenth did not decode. A single bad byte shows as �, and so does what cannot be read of a subject, a name or a file name: none of these takes the message away. Each header is judged by its own bytes: the parser keeps no trace of having guessed, so the line is looked up in the original. *Rejected*: a guess from how often letters appear, which cannot tell Windows-1250 from 1252. The cost is an old French or German message that names no charset: it is to be downloaded.
- **Two things of the parser that its types leave out are used**: its tree (`root`), which alone says which charset a part names, and `isInlineTextNode`, which it asks of each part before it decodes the text or converts the HTML. Whether it knows a charset is asked with its public `decodeWords`. Tests fail if a later version answers otherwise.
- **Addresses are taken from the header as it was written.** What cannot be read is marked in the names after that: marked before, a false encoded word across quotes and commas hid one of two senders, and the other could be anybody's.
- **A text part with a file name is a file**, given with `Content-Disposition`; a name in `Content-Type` alone may be that of the body. When every text part has one, the first is the text.
- **Limits before anything is decoded**: 40 MB, 2,000,000 lines, 10,000 parts, 256 levels, 2 MB of headers, 10 MB of text and HTML together. Within them a message takes 0.7 GB of memory at most in what was tried, which is what the process needs free.
- **A sender counts only when no reader may see another**: the provider's verdict would then be of somebody else. `From :` with a space counts as one, and so does a group. `From` is counted in the original bytes too, where the parser does not look: after a CR alone, after a line that is no header, with a U+00A0, a U+FEFF or a NUL in it, and up to the line that is empty for all when readers differ on where the headers end. It can only take a sender away. The cost is a message whose headers end their lines in LF and whose text has both CRLF and a line that begins with "From:".
- **Every header that begins with `List-` makes a message one of a list**: it only prevents an acknowledgement (SU-062).
- **Folding asks for proof at the end of the text.** `>` lines are folded only when nothing stands below them but a signature, and none stands further up. The headers Outlook writes are found by a sender, a date and a subject together. What is announced as forwarded is not folded, since it is what the person writes about: by a line above it, or from Outlook by a subject that begins with FW, TR, WG or RV. Nor is a message that would be folded whole. "-- " begins a signature of 15 lines at most, and "Sent from my iPhone" one only as the last line. *Known gaps*: an answer written between the lines of an Outlook quote has no mark in the text, and is folded with it; so is a message forwarded from Outlook whose own subject has no such prefix, since the block then looks like that of an answer.
- **A message in HTML alone is converted by the parser's own converter**, whose time grows with the length alone, with `>` put before what a `<blockquote>` holds, so that both kinds are folded alike.

### 38.34 Stage C: receiving through Amazon SES (EM-210, EM-212, EM-247, EM-289, SU-055)

- **A queue of its own**, `inlet-{connectionId}-mail`, where EM-289 says that of the events. The reader of that one deletes what it does not know, so an image from before would delete mail. The reader of the mail deletes only the notices that were stored, and leaves what is not a receipt of its account, topic and bucket, which the check then says. The other way too: a queue named `inlet-ecn_…-mail`, as only Inlet names one, is never read for events, whatever the settings say.
- **The names are fixed, and the settings must hold them.** A queue or a bucket named otherwise is not read, nor one of another connection. The bucket is `inlet-{connectionId}-{region}-{accountId}` with `-` for `_`, which S3 does not take in a name; with the region, since a bucket stays in its own when the connection changes to another. One that another account has under that name is refused, and every call to S3 names the account that must own it.
- **The original stays in S3 until `forget`.** `done` forgets the notice in the queue alone. The verdicts are kept with the notice, in its `locator`: the original holds them too, among headers that the sender writes.
- **One message to two receiving domains of a connection is told of twice**, since each has its rule: the same ID, one object, other recipients. *Rejected*: a prefix by domain in the bucket, since AWS's pages say in one place that the key in the notice is the message ID and in another that the prefix is a folder, and a wrong key would call the mail gone.
- **`too_large` is a third reason of `ReceivingFailure`**, beside `gone` and `denied`: trying again would read 40 MB each time. A bucket that is missing is not `gone`: somebody can put it back.
- **A fault of receiving is a reason of the check, and never its state.** The state is that of sending. The check looks for the queue, the bucket, the three rights on it, and the rules of Inlet in the active set: whether they were changed (another topic, a prefix, a key of KMS), and whether an earlier rule with a Stop action keeps mail from them. It does not know which domains there should be: `check(domain)` is for one, and also says whether SES has verified it.
- **The policies do not name a set.** They let in the rules of the connection by name, in any set of the account (`ArnLike`, `receipt-rule-set/*`). Named with the active set, a set-up or an end done while another was active cut off the domains whose rules came back with the first one, without a word.
- **Every domain of the connection gets its rule at each set-up**, not only the one asked for: the set that is active may have changed since the others were made.
- **SES receives only for verified identities.** Its pages say "each of your verified identities which includes domains, sub-domains" and, of a rule without recipients, "sub-domains that belong to your verified domains" (*Email receiving concepts*); that a subdomain inherits its verification is written for sending alone (*Creating and verifying identities*). So one above the domain is taken as enough, no warning is given then, and the live check has to confirm it. Without any, Inlet warns and goes on.
- **What only stands in the way of the mail is a warning**, in the preview and in the result, and stops nothing. The preview asks the account, and is given without it.
- **Ending it deletes one rule**, in the active set and in `inlet-receiving`. Never a set, which may hold others' rules, nor the queue and the bucket, where mail may wait. The policies stay: a name of a rule that is gone does no harm, the next set-up writes them again, and a credential that may not write them could otherwise never end. Without the right to delete, the set and the rule are named for a person; where the rule cannot be looked for either, it is said to be possibly there.
- **A set of rules is activated last, once it holds the rule, and after asking again whether one is active.** SES has no way to do it only if none is: a moment remains between the two calls. `inlet-receiving` may be there and hold rules that somebody added, which work again with it: they are named first, and one that was there and cannot be read (ses:DescribeReceiptRuleSet) is not activated.
- **The policy asks for what is used** (EM-200), so not for ses:ListReceiptRuleSets and DescribeReceiptRule, nor for reading the settings of a bucket.
- **40 MB and 64 KB**: SES adds headers to what it stores, and its limit is for what was sent.

### 38.35 Stage C: receiving through Resend (EM-210, EM-212, EM-247, EM-297, SU-051, SU-054, SU-055)

- **The receiving domains of a connection are in its settings**, `receivingDomains`, which `setUp` answers as SES's answers its queue: the post is read before any table is, and must keep nothing of the mail of another application. A setting that no form has, like `webhookId`.
- **`email.received` is not among the events a webhook must post.** One without it stays complete, its events are believed and marketing goes on. With a receiving domain, its absence is a reason of the check and not its state (as 38.34). The set-up adds it to the webhook Inlet created; in one that a person made, they select it.
- **A post gives an event with a `notice`,** and `receiveEvents` keeps the two apart: a notice never becomes a row of `email_provider_events`. Until the ledger is there one is answered 500, so that Resend posts it again. *Rejected*: storing the event and reading the notice from it later, which would keep addresses where only what is needed is kept (EM-293), and for seven days.
- **The recipients are those of `received_for`, `to`, `cc` and `bcc` on a receiving domain.** Resend does not say what the envelope held; the live check has to say which of them names the address after a forward. The return path is null. This is an exception to the contract, where recipients are never of the headers: Resend reads `received_for` from the `Received` headers, which a sender may write. It does no harm, since only an address of a receiving domain counts and whoever knows one can write to it: a header opens nothing that an envelope would not, and who the sender is rests on the verdicts.
- **The address of the original is taken for one that anybody chose.** https on port 443, a name and not a number, no redirect, no key, 40 MB and 64 KB counted while reading, and a lookup that refuses if any address is not of the Internet. That lookup is the connection's own, so the name cannot lead elsewhere in between, and the connection is never one that was open already. *Rejected*: a list of hosts, since Resend documents no more than "CloudFront", and its real host is still to be seen.
- **A refused address is asked for again once** (403: it lasts an hour). Any other answer is to be tried again; only Resend's own 404 is `gone`, from ten minutes after the message arrived, since an event may be there before what it tells of; and only its own refusal of the key is `denied`. `403 email_above_quota` is neither: the message came while the quota was used up, and is given once the plan is raised. *Rejected*: leaving the first minutes to the ledger, which would then know of one provider's habits.
- **`missed` reads the list to its end**, since its order is not promised, and opens each message: the list leaves out `received_for`, and a message must have the same recipients whichever way it is told of. One that cannot be opened, too large or above the quota, stops none of the others. Where the list alone names an address of ours it is told of all the same; where it does not, the check says for a day that there are some (`receiving_unread`).
- **The domain has to be in the Resend account.** Inlet switches receiving on and creates no domain there: a plan counts them. Ending it switches receiving off, and leaves the webhook, whose event then brings nothing. A domain that only receives cannot be switched off (Resend keeps one capability on), and is named for a person to delete.
- **Resend drops mail until it has found the MX record itself**, so `check(domain)` says that apart from what DNS says, and asks Resend to look again once DNS has the record. That interrupts neither sending nor receiving, and verified records stay verified (*Verify Domain* of its reference, read on December 27, 2026).
- **Whether a domain sends is read from its sending records**, whatever word Resend has for the whole: a receiving MX that is lost makes it `temporary_failure`, and it goes on sending. Without those records in the answer, its word stands.
- **`forget` does nothing**: no deletion is documented. The form says that mail stays there for 30 days.
- **`tearDown` answers the settings without the domain**, also when Resend goes on receiving for it: what is posted about it is then not ours (Task 4).

### 38.36 Stage C: receiving domains, and the schema of the stage (EM-247, SU-050 to SU-083)

- **One migration, `0004_support_email.sql`,** which only adds. The unique index on `support_participants.reply_hash` is let through by its name in `migrations.test.ts`: the column is new, and null everywhere. `upgrade-to-support.test.ts` upgrades a database of Release 11, writes to it again as Release 11 does, and has it delete an email database that a support database is linked to: hence `on delete set null` for the three columns of the link.
- **`state` is that of the MX record alone** (`pending`, `found`, `lost`), and what the provider has against the mail of a domain is in `problems`, as the adapter's `check` words it. Each has its own incident, of the kind `receiving_domain`. That of the provider opens only for a domain that had none: a missing right to look would otherwise be announced of one that receives.
- **The record is in place when no other is asked before it, or beside it.** At one priority with another, half of the mail goes elsewhere. One behind it is a choice of the team's.
- **The mail records it would replace are a warning** (`replaces`, `suggestedName`), read again at each check, and refuse nothing: nothing changes before the person changes DNS, which is when they have to see it.
- **Each minute asks DNS alone.** The provider is asked when the record is there, when a person asks, and daily: SES takes one such question a second. DNS first, since Resend may be asked to look for the record. A DNS that does not answer takes nothing away. *Rejected*: the growing intervals of sending domains, since EM-247 says until it is found, and a DNS question costs nothing.
- **Set-ups and ends of one connection take turns,** in the process: the settings of Resend and the policies of SES hold all its domains. *Rejected*: a lock in PostgreSQL, held for a minute with one of ten connections.
- **A domain is deleted first and ended at the provider after,** whatever that comes to. What Inlet did not set up is not touched: receiving may be on there for another application.
- **`name_conflict`** for a domain that has an owner. In another email database nothing is said of whose it is.
- **The original of a message belongs to the ledger** (`email_inbound_mail.storage_key`), once for all the rows of a message, for its 30 days, and an entry names the row. *Rejected*: handing the key to a conversation, since two of them may have the same message.
- **`support_submission_links` has no foreign key to the support database**: the submission's transaction writes there, and would wait for its deletion.
- **A set-up marks every domain of the connection as begun before it reads which there are**: one deleted before is left out, and one deleted after is ended when the set-up is over. Refused before anything was made, the mark is taken back, or deleting the domain would switch off what a person had set up.
- **A test connection receives for reserved names alone** (RFC 2606 and 6761): it proves nothing, and a domain has one owner in the deployment.
- **`support_emails.entry_ids` says which replies an email holds.** From `support_deliveries` a batch in doubt would be made again with other bytes, once one of them was sent again or its conversation merged.

### 38.37 Stage C: the ledger of what arrived (EM-232, EM-247, SU-053, SU-054, SU-140)

- **The key of the original is written on the rows before the upload.** Whatever deletes a row then purges the object, and a second try writes over the first. An upload may still be under way when its row is erased or deleted, and arrive after the purge: the key of a row whose original is not stored yet is purged at once and again ten minutes later, when each step's limit of a minute is long over (`UPLOADS_OVER`). For those minutes the original of an erased person may be in the storage, under a key that only the purge queue has. *Rejected*: an upload that expires unless it is bound, which leaves a person's mail for a day, or for good when the stop comes after the binding.
- **The provider's copy goes once no recipient still needs it, and does not wait for the consumer**, who is given the original from Inlet's storage for as long as it takes.
- **What nobody claims is deleted at the provider an hour later, unread.** SES tells of one message twice when it is for two receiving domains: deleted at the first notice, the second would find nothing.
- **Given up after 24 hours and twelve tries at least.** By the hours alone, mail that waited while the server was off or an email database was held would have one try. `gone` and `too_large` are final at once; a missing right, a used-up quota and all else are tried for the whole time.
- **What Inlet never stored is left at the provider when it is given up**, where a person may still find it. SES deletes it after 30 days, as its bucket is set up; Resend by its own rule.
- **A connection may be deleted while its mail waits: what was not fetched is handed over as lost, at once.** *Rejected*: refusing the deletion, since a connection is often deleted because it no longer answers, and that would keep it for a day for mail it cannot have. Its receiving domains had to go first, which is refused while support uses them.
- **While an email database is held, nothing of it is fetched, handed over or deleted at the provider**, posts are taken, and no queue is read: the server this backup is of may be running, and has that mail to take.
- **The notice stays on the row for as long as the original is here**, and not only until it is dealt with: by it an erasure finds what a person wrote without opening 30 days of files. It takes the messages whose `From` or return path is the address, waiting or dealt with, and counts them as `receivedMail`; in the mail of others it only removes the address from the subject. Their rows stay without a name, or a message told of again would come back.
- **A consumer's error is kept and logged by its name alone.** Its words may hold the recipient, which may be a reply address (SU-067).
- **Mail that a signed post tells of and that is for no receiving domain** is counted in `eventsUnmatched` as it comes, one for a domain that was deleted here and that the settings still name included. No receiving domain could count it.
- **Three incidents for each connection, by their subject** (`figures.about`): `reading`, the provider does not tell of mail for ten minutes, over at the first answer; `hanging`, it tells of mail and reached its limit thirteen times in a row, a little over two hours by the waits, over at the first answer to a fetch or a deletion; `lost`, mail given up, or that could not be written down as given up, over at the next message fetched once a day has passed, so that somebody sees it. One for all would hide the second behind the first. The limits in a row are counted in memory: after a restart they are counted anew, and an incident that was open still ends, since each answer looks for it.
- **What is given up is asked of the row again**, before `lost` and in the consumer's own transaction, where `stillWaits` also ends it: a worker whose lease ran out may find the message gone at the provider because another one has stored it. A lease has its end as a mark, so that who comes back late puts nothing off.
- **When a provider reaches its limit, all of its mail that is due waits**, moved in one statement, longer with each limit in a row. Otherwise each message would hold the other connections for a minute. It counts as a try of the one message that was asked for: counted for all, thirteen limits would give up a backlog of a day that was never asked for. So the mail of a provider that hangs waits longer than 24 hours, the longer the more of it there is, and each message is given up by its own tries alone: the team is told by the incident, long before.
- **A mail told of for a second recipient more than an hour after the first may be lost**, when nobody claimed the first: its copy is deleted by then, or is being deleted. SES tells of both within seconds, and Inlet stores both before it reads either, so it takes a queue that holds one of them back for an hour. It is then handed over as lost, with its incident, and never in silence. Where somebody claimed the first, the second is given the original that Inlet has, for 30 days, also while the provider's copy is being deleted. *Rejected*: a lock between the two, which would move the hour by the seconds of one call; and keeping what nobody claimed, which EM-247 says is deleted unread.
- **The wait after a failure is written with the lease**, so that a message whose reading ends the process is tried as seldom as any other that fails.
- **No setting of the operator is added.** The ceilings on what arrives belong to support, which is what they protect.

### 38.38 Stage C: receiving domains on screen and for agents (EM-203, EM-247, EM-289, EM-297)

- **The provider first, the MX record second,** in the order of the page and in its titles: with the record there and nobody to take the mail, what comes in between is refused.
- **A domain that has mail is replaced by the subdomain in one act.** The first one is deleted when Inlet never set it up, since nothing was made for it, and stays otherwise. *Rejected*: hiding the record, since a team may mean to move its mail.
- **What a set-up repairs is told from what it does not,** by the code of the reason: only the first brings the button back. Before the first set-up the page says "Not done yet", since the adapters' words say "again".
- **`problemsReadAt` is answered,** since an empty `problems` of a provider that never answered is not the same as nothing missing.
- **A region that cannot receive disables the form,** with its sentence, on the word of the last check, which is 15 minutes old at most.
- **The check of a Resend account opens the pages of at most five domains before it says that none is verified,** those of Inlet first: the list has one word for a domain, which a lost receiving record changes, and no records.
- **Two tools, to list and to check.** Adding, setting up and deleting are a signed-in Admin's (Email 7.2).
- **What the provider said counts from when it was asked, and only since the last set-up,** which may have been another domain's. Before that the API answers no `problems` and `problemsReadAt` null, and the provider is asked each minute until it answers. It is also asked when the settings of the connection changed, and every ten minutes while it holds something against a domain whose record is not there.
- **A deletion answers what stays, and who made it.** `keptAtProvider` is what the domains of a connection share, `keptFor` those that still need it, `setUpBy` whether Inlet or a person made it: a set-up by hand that was seen to be right counts, whether or not its record was ever found. Null means that Inlet does not know, and the page then says so.
- **An act under way cannot be let go of.** `useAct` ends with the mutation and not with the press, its `reset` waits, and `ConfirmDialog` stays open until the answer.

### 38.39 Stage C: the link and the addresses (SU-003, SU-050, SU-052, SU-053, SU-067, SU-130, EM-004, EM-005, EM-245)

- **To link takes an Admin of both databases, to unlink an Admin of the support database alone.** Whoever lost their rights on the email database must still be able to end the channel. Never a key, for either.
- **Another email database is linked only once the first is unlinked.** *Rejected*: doing both in one request, which would delete the support addresses without a word.
- **What a reader of the support database learns of the email database** is what people see of it: the sender, the receiving domain, and which of four things does not work, in Inlet's own words. Its name is for who may open it, and the name of a connection or a provider's reason stands in the email database alone. In the other direction, an impact counts the support databases, and a refusal, that of a sender, a stream, a sending domain or a receiving domain, names one to who may open it and only counts it otherwise.
- **A key derived for each purpose from the one secret of the database**: `reply:` and the participant, `test:` and the address with the time.
- **No support address has the form of a reply address** (`r` and 26 characters of base32), or it could take what is for a conversation.
- **A reply address is found on the receiving domains of the project alone,** whichever: the link may have changed since, and another project's mail is not ours to put in a conversation.
- **A reply address says of itself that it is one.** Of its 26 characters, the first 22 are the keyed hash (110 bits) and the last four a check of them that anybody can compute (20 bits). The local part alone is the secret, since any receiving domain of the project takes it, so it has to be found without a domain, in the name before an address or against another word, and a text cannot ask the database. *Rejected*: requiring a digit, and deriving so that there always is one: long hexadecimal, base32 or base64 words that hold an r would have been taken in number, and words of the sender lost.
- **`withoutReplyAddresses` takes the local part wherever it stands**, whatever is before or after it, in any case, folded, percent-encoded, as quoted-printable, HTML or a string writes it, with tags or characters that nobody sees between its own, and with the domain after it, whichever. What it takes, `replyAddressee` would look for. What ordinary text may lose: a run of 27 letters and digits from 2 to 7, beginning with an r, whose last four happen to be the check, which is one in a million of such runs; and a word in small letters written against the domain, after a dot. It does not read base64, nor what is escaped in two different ways at once.
- **Unlinking locks the support database against every write,** and not against settings alone: a reply queued at that moment would be neither counted nor ended.
- **The deletion of an email database unlinks its support databases first, in a transaction of its own.** The deletion may take a minute, and whoever opened a conversation meanwhile would wait for it with a connection of the pool. What refuses the deletion is asked before anything is unlinked. The cost: a server that stops between the two leaves an email database that is there and unlinked. *Rejected*: one transaction, which would also lock in the opposite order of a reply being queued.
- **When the email database goes, a reply takes the state its message has in the log**, which the pass may not have carried over yet and nobody can ask later. Of one that is with the provider and of which nothing is known, nobody will tell: `unknown`. What was not handed over has `failed`, with the reason `channel_closed`.
- **The messages in the queue are locked before the replies that wait are counted**, so that none is handed to a provider between the refusal and the cancelation. The deletion of a project locks its email databases for itself before that, as whoever writes a message holds the database first.
- **A sending domain cannot be deleted from the connection of the transactional stream while a support database replies from it**, as for a default sender.
- **The test of an address is a diagnostic message of the email database** (EM-205), bound to the connection of its transactional stream. *Rejected*: a message of the kind `support`, whose content is made from conversations. Its subject holds a keyed token of the address and the time, so one that comes back after another was sent is a test all the same, and nobody can make one up.
- **A fault of the channel is looked for each minute**, in what the email side knows already: its connection, the domain of its sender, and its open incidents about the receiving domains used here. One incident at a time, whatever else fails meanwhile. What is wrong when somebody links is on their screen, and is not announced, nor is its end (`channel_problem` without `channel_problem_since`). A message that was given up is no fault of the channel: its entry says so.
- **`INLET_SUPPORT_ADDRESSES_MAX`,** 10 by default, since SU-005 lets the operator change it.

### 38.40 Stage C: which conversation, which entry (SU-011 to SU-017, SU-039, SU-054 to SU-064, SU-067, SU-151, SU-153)

- **A stranger's message opens the conversation for the team, and does nothing else** (SU-012, "whoever sent it"). It ends no snooze, starts no wait and lets no key reply, so in To answer it stands after those who wait. One in a conversation solved for more than 30 days stays there and opens it: another would have a requester whom nobody proved.
- **Who takes part and is not verified counts for the team**: it opens, waits, and ends the snooze. Many domains sign nothing, and their people would never be answered otherwise.
- **Their application is told neither of the text nor of the state of either.** The activity `state_changed` of the cause `unseen_message` holds the state from before (`at`, `since`), which `stateToTell` gives the person until something that they are told of would open the state they know. A state is known by when it began, so `applyCause` lets no two begin at once; a reply taken back rewrites what was held against it; a merge opens for the person only if one of the two waited as they know it. *Rejected*: a column with the state to tell, which every change of state would have to keep.
- **Where the person's own mail goes is asked of the state they know too**: a stranger's mail that opened a conversation closed for 31 days does not keep theirs there. A test lives the same random life in two conversations, one of which also receives what the person did not send, and asks that the application be told the same of both.
- **What an unproven message did is said to be done by its sender**, by their address: neither the person nor Inlet did it. The activity holds the entry's ID and not the address, which then stands in one place. No sentence of Inlet's quotes a sender: the subject of a mail is a field of its entry. Slack quotes nothing unproven, nor an older message in its place.
- **A verified address proves no name.** The interface shows the address of who wrote by email, and not the name that they chose.
- **`appendEntry` gives a client position only where `toClient` is true**, and every client route, count, cursor and image goes by that position. `isShown` of `inbound.ts` is the one place that decides it.
- **What the application does not show takes half of the entries of a conversation at most.** One that is full makes the person's next message open another, which a stranger could otherwise bring about. Beyond, who takes part gets another conversation, and anybody else goes in Filtered (`conversation_full`).
- **A mail goes to the conversation that goes on from one that is closed or full**, by `continues`, so the old reply address leads there without a second address. A stranger's stays in the closed one. The subject of the new one is the mail's only when the person wrote it, verified: they read it.
- **An address typed in an application is not proven by who answers from it.** Whoever answers holds the address, and may not be who typed it: `verified` would let a member merge the holder's own conversations into the stranger's. A vouched address, and that of a conversation that began by email, become `verified`.
- **Two accounts with one verified address are not merged.** Of an application and a conversation by email that are, the one that is left is read by who read either.
- **A message sent to two of our addresses makes one entry** in a conversation, and one in a support database when it came to a support address. By the provider's message ID in the ledger, never by the `Message-ID`, which its sender writes. The reply address goes first, in whatever order they are dealt with. Only a recipient told of after the other was dealt with makes a second.
- **The sender is the `From`, else the envelope's**, never proven then. Conversations opened by an address are counted apart for what is verified, or a forger would send its holder's mail to Filtered.
- **The timeline holds 20,000 characters of a text, and 50,000 of what is folded.** The rest is said to be left out, and the original has it for 30 days: a conversation is read whole every few seconds.
- **Filtered has five more reasons**, `automatic`, `too_many`, `too_much_mail`, `lost`, and `database_full` with `conversation_full` for want of room: SU-063 names no reason for either of the last two, and a mail cannot be refused. Too much mail is announced once for an episode, as held conversations are; spam, viruses and blocked senders do not count toward it, or they would close the inbox to everybody.
- **`References` finds a conversation by our own message first**, whose ID the provider makes; by another's only when its sender was verified; and never one in Filtered. Whoever writes the ID of a message to come under somebody's address would otherwise lead it astray.
- **What somebody wrote in another's conversation is not in that one's export**, and what came under the person's own address without a proof is apart, in `unproven`.

### 38.41 Stage C: a reply becomes an email (SU-050, SU-065 to SU-069, SU-081, SU-082, SU-151, EM-095)

- **Whom a reply reaches is one function**, `reach` of `services/support/deliveries.ts`, for the reply box, the send and the queue. It is asked again when the email is queued: an address may have been suppressed, or the person merged, in the ten seconds.
- **"Wrote last by email" is read from the entries**, by who takes part, neither automatic nor folded, and verified. One whose provider vouches for nothing waits for the delay, as anybody with the application: anybody may have written it. The state says nothing of it, since a stranger's message opens a conversation too.
- **The email is queued in a transaction of its own, right after the release**, and not in it. A fault of the email side then keeps no reply from the application. And two messages in one transaction would hold the counters of the first while asking for those of the second, which a receipt may hold: a deadlock, whose victim might be the receipt. A row of `support_deliveries` without a message is what is left to do, so a crash between the two loses nothing. *Rejected*: a savepoint in the transaction of the release, as planned, which keeps the locks.
- **A second reply joins a message that is `queued` and was never attempted, asked again under its lock.** It leaves when the first was to, and the day after which it is given up is that of the first too: counted from the last, one joined each day would keep it for ever. Not where the images of both pass 10 MB, nor to another address.
- **Read in the application, a reply is taken out of its email**, one by one: each has its own `due_at`, and what is left leaves at the time of its own. One that waits to be tried again is no exception: it was not taken, and its next attempt is a batch of its own. An email that was claimed is canceled only as a whole, and one whose attempt is recorded leaves as it is. This holds for who wrote last by email too: they have it.
- **The subject is fixed until somebody has answered from the very address it goes to, verified**, for a conversation from the application, a submission or a backend, and for one that goes on by email from another, whose subject it may have. SU-066 says "the conversation": but one person's answer would then mail the words of another, and an address that a backend vouches for since is a stranger's too. An automatic answer is none, nor one that no provider vouches for: whoever knows the reply address could write it. Somebody whose domain signs nothing keeps the fixed subject. The name somebody typed is not written beside their address either, for the same reason.
- **The first line is said again until an email that has it was accepted at that address**, and is frozen with its words in `support_emails.text`: a public name that changes would otherwise change the bytes of a batch in doubt.
- **An email follows the address** (`followAddresses`). Whoever changes one, or merges, calls it under the conversation's lock: what was handed to no provider is canceled as `address_changed`, and its replies are queued anew, to the clock of their release. *Rejected*: writing the new address in the message, whose subject and first line were made for the other.
- **After a merge the surest address of the person is used**, verified, vouched, then claimed, and the requester's own where another is no surer.
- **`moved_at` waits for nobody.** Deleting a support database holds its rows for as long as its cascade takes, a minute for a large one, and whoever writes an answer holds the message and its connection meanwhile: every receipt would wait. The row is passed over when it is held. So whoever else writes to `support_emails` holds the message first, a merge included (`moveEmails`), or news would be lost. For the same reason a deletion cancels its messages in a transaction before that of the cascade: it would hold their counters.
- **What the messages of one claim say is one query**, given ten seconds, as a file is. Past them they wait a minute, and the receipts claimed with them leave.
- **Images go as files**, under their name with the extension of what they are now (`.webp`).
- **`ContentSource` has `clean`**, beside `read` and `link`: a provider may repeat the reply address in a refusal, whose words are kept and shown.
- **A key's ceiling counts an address when the reply is written**, and what is then taken back or read in the application has used its place. It sends less, and never more.

### 38.42 Stage C: files, HTML and originals of received mail (SU-004, SU-018, SU-038, SU-054, SU-059, SU-060, SU-067, SU-140)

- **What was sent is stored before the entry, and made sure of after it.** `keepFiles` scans everything, then stores it tagged pending; the entry names it in its transaction; `settleFiles` marks it as kept, and only then does the ledger end the mail. A stop at any point is one more try of the ledger, which finds the entry and does the last step alone. What no entry took is purged, and what a failure left expires by the storage's own rule. *Rejected*: marking in the transaction, which would hold a conversation while the storage answers.
- **A type is that of the bytes, or it is not known**: images, PDF, ZIP, the office formats of both generations and of OpenDocument, and text. HTML, SVG and scripts are text and no more is said; a document of today says that it has macros by the types of its parts (`[Content_Types].xml`, a million characters at most), whatever its name, and is not known where those cannot be read. Of the generation before 2007 nothing is said of macros, nor of what a document leads to elsewhere, such as a template. An old Office file with two kinds in it, a text that is not UTF-8 and anything cut short are not known.
- **Everything but an image that Inlet encoded is served as `application/octet-stream`**, as an attachment, with `nosniff` and a policy of its own, whatever its type: the type is told in the API, beside the name, and never to a browser.
- **An image that cannot be encoded again is a file**: animated, damaged, over 10 MB or 25 megapixels, or HEIC, TIFF, BMP.
- **A program is known by its name, by the type its sender gives, or by its bytes**, by the rule of outgoing attachments (`isExecutable`), its name as it was given and as it is once cleaned and cut, which keeps its extension. What a stranger sends, and what a member attaches to a reply, is held to a longer list, with what Outlook blocks and the installers and launchers of macOS and Linux. The email API keeps the one it had: whoever sends a `.py` or a `.deb` by it goes on doing so. It is left out of the conversation and stays in the original.
- **Files are taken in their order while they fit**: one too large for what is left of the 25,000,000 bytes is left out, and a smaller one after it is kept.
- **What one message may cost is bounded in time, for all its recipients together**: for its scans, its images and the storage of its files, by `mailFileLimits` and `scanTimings`. A file is scanned once, whoever it is for, and a message that has its entry already, or whose sender is blocked, is neither scanned nor stored. A recipient that finds no time left waits for another turn. Past the time of the images, the others are files with their real type. The ceiling on what arrives leaves files out too. *Rejected*: a queue for each connection, which costs memory for every message read at once.
- **A file that is not scanned says nothing of the scanner.** One that takes too long, or that ends the connection, would otherwise have whatever comes after it let through. The scanner is then asked whether it is there (`PING`): if so that file is `not_scanned`, whether or not scanning is required, and the others are looked at while there is time. Only one that does not answer that either is away: then the mail waits where scanning is required, and its files are kept unscanned where it is not.
- **Of spam, of mail with a virus by the provider's verdict and of a blocked sender no file and no HTML is kept**, each is named (SU-041 does so for images of held conversations): such mail counts toward no ceiling, and its files could fill the storage. The original of the first and the last stays for its 30 days, as Filtered does, and a conversation brought back shows what it had by name. **The scanner is asked nothing about such mail when it arrives, nor about mail past the ceiling**. The cost: an infected original of refused mail stays until a download finds it, or for its 30 days.
- **The original goes with the virus it holds**, at once and not after 30 days, whether the provider or the scanner found it, and whichever rows of the ledger name it. A recipient that still waits has their entry first, without files, and theirs is then the last row. Found by a later download, the files of every entry made of it are scanned again, and those that hold it are taken out. The original then stays, and is given to nobody, until the scanner has got through all of them. `left_out` then begins with "The original", `infected`, by which a later try knows it too. What was left out of mail that is not refused, without being scanned, is looked for in the original, whole; and every original is scanned at each download, and not given when the scanner is there and does not get through it, since it may hold what the scanner did not take, or what it did not know then. *Rejected*: refusing to keep an original that could not be scanned whole, which loses honest mail with a large file.
- **A stream that the scanner finds too long is no scanner that is away**: waiting changes nothing, and the file is `not_scanned`.
- **The HTML is a value in a JSON answer**, cleaned of reply addresses before anything parses it, with the images it carries written into it: the frame may load nothing, and a sandboxed frame cannot read an address of ours. 10 million characters of images at most, since one image may be named a thousand times. An image that was not encoded again stays out of it. `frameDocument` of the interface does the rest.
- **An original is offered without its reply addresses**, as files of text and attached messages are: quoted-printable, encoded words and base64 are looked through, and every other byte stays. A signature in it may not verify any more. A PDF or an archive that holds one is not looked into.
- **An original goes with the last entry made of it.** The row of the ledger stays, without a name, for the provider's copy and for the ceilings. A row of the same message that made no entry there, as at a second address of ours, keeps nothing alive.
- **Every reply is held to 10,000,000 bytes of images**, what an email may carry, and not 10 MiB: whether it leaves by email is not known when it is written.

### 38.43 Stage C: what became of a reply sent by email (SU-012, SU-015, SU-050, SU-056, SU-068, SU-069)

- **How a reply stands is read from all the messages that held it**, by `support_emails.entry_ids`, each time one of them moves, and not worked out from the news. News may then come late, twice or out of order, and no state is final. If any of them was delivered to an address that is still the person's, the reply is `delivered`, whatever became of the one after it. It then names that message, and no longer one that was withdrawn for it: a bounce of the first is told as any other, and a change of address takes nothing back.
- **A conversation whose news cannot be written is left aside for 30 seconds**, by both passes, or 500 of them would keep all others back and fill the log.
- **Two passes**, in `services/support/delivery-news.ts`. `carryNews`, every two seconds, reads the marks the email side leaves. `missedNews`, once a minute, compares deliveries with their messages: a mark can be lost with a deletion that is rolled back, for a bounce as for an acceptance, so those `sent` in the last 14 days are compared too: servers try for five days at most, and an event that finds no message is tried for seven (EM-233). It asks from the side of the deliveries that are not settled, by a partial index, and each message by its ID: 1.3 ms with a million of each, where reading both tables took a hundred. It also tells what failed without a message, and gives up what nothing could queue for a day. What is in the queue is given up there, by `forgetSecretContent`.
- **The conversation is locked, then the messages, then their marks are taken off**: a change that commits in between would be missed.
- **A failure is told once for an email**, by `failure_told_at`, however many replies it held and whatever is said afterwards: soft then hard, delivered then bounced. Sent again, a reply has a new email, whose failure is told anew.
- **The requester's failure opens the conversation**, and its `state_changed` says why. Another participant's is the activity `email_outcome`. So is one at an address that is no longer the requester's: it opens nothing. After a merge every address of the person is theirs, and somebody who was added to both conversations is one person, by the row that stayed.
- **A reply that the requester had read in the application by the time its email bounces opens nothing**: they have the answer. The delivery still says `bounced`.
- **A failure ends a snooze that lasts until the person writes**, and no other. They will not answer what they never had, and the conversation would be open where nobody sees it. SU-015 does not say so; an amendment is proposed.
- **An email withdrawn because the address changed, which went out all the same,** is told of the old address, once, whether it was delivered or bounced. Its reply goes on to the new address, and its state is that of the new email.
- **Sending again** makes the deliveries wait anew without a message, and the ordinary queue does the rest. That it was a member's act, whose, and when, is read from its activity `sent_again`: the day of SU-050 begins then, there is no delay, and the ceiling of a key does not count. It joins no email that is older than itself, whose day may be nearly over. *Rejected*: columns for it, which the activity makes needless.
- **It asks before an `unknown` one** (`confirmation_mismatch`, `mayReceiveTwice`, as the log of Email does), after reading what the provider has said that no pass had carried. A second press finds nobody who needs it. If the first email turns out delivered while the second still waits, the second is withdrawn (`arrived_already`), so that a message called failed by mistake doubles nothing either.
- **The `Message-ID` of what we send is the one the provider tells, where it does.** Resend's documentation (read December 28, 2026) gives `data.message_id` in its events as "RFC Message-ID header value for the email", beside `email_id`. It is kept for our messages alone, never for those of other applications, and the email side writes it in `support_emails.provider_message_id`: the second column it writes there, after `moved_at`, under the lock of the message. Until such an event has come it is the provider's ID, which a header must name whole or before the `@`. For Amazon SES that is all there is: its `commonHeaders.messageId` in events is the ID its API answered, without a domain, and `headers` holds only what we passed. That its header begins with that ID is known from use, and is in the live check.

### 38.44 Stage C: who takes part (SU-017, SU-032, SU-058, SU-064, SU-065, SU-073, SU-074, SU-081)

- **An address that a member gave goes before every other**, a verified one included, and no message of the application replaces it (SU-065). It is known by `added_by` on the row of the person, whose `added_at` is empty. *Rejected*: a fourth certainty, which would say of an address what is said of who gave it: it stays `claimed` until its holder writes from it.
- **Only the address of the person can be changed.** One who was added is an address and no more: another one put in its place would be sent the replies that wait, written before they came. They are removed, and the other is added.
- **Who was removed and is added again has a new row**, and so a new reply address, and nothing of what waited. The row that stays keeps what they wrote, and their old reply address, whose mail is a stranger's.
- **A reply names whom it goes to when it is sent.** So whoever is added while one is in its ten seconds does not receive it. One mailbox receives a reply once, also when a merge brings the same person twice.
- **An email that waits is withdrawn also while no channel can be read** (`followAddresses`), as when the stream has lost its connection: it would leave to the old address once that is back. What is withdrawn needlessly is queued again.
- **An address of the support database itself, or a reply address, is refused**: a `Cc` often holds the first, and each reply would open another conversation.
- **A user ID can be attached to once a proof of it is here**: a message sent under a user token, a device that signed in, or a conversation that a key opened to it or in its name. That a conversation has it verified is none: a member may have typed it, and one that goes on from another copies it. The dialog of a wrong ID is then a refusal, and not a stranger who reads everything.
- **To attach asks for `personMayReadAll`, and so does a merge that lets somebody read more in the application**, whichever of the two they read: PRD 6.2 asks it of a conversation by email merged into one of the application, and the other way round shows as much. The refusal is `confirmation_mismatch`, as for a reply that may arrive twice, so that a program cannot do it without having said so.
- **A conversation with a verified user ID is not attached to another**: its owner would lose what they wrote. A wrong attachment can therefore not be undone; the warning is what stands before it.
- **The messages of the device become the user's** (`rekeyEntries`), as with a claim, for this conversation alone. The device keeps its others and its images not sent yet.
- **Who has not written is not told "your message"**: whom the team wrote to first, and whom a member added, have a line and a subject of their own, `supportMessage.opening` and `openingSubject`, in the 18 languages. The subject that a member typed for a conversation the team opened stays, and so does that of a conversation by email.
- **Files that are not images are refused only where the application is the one way to the person**, as SU-081 says: they have one, and no address that can be written to. The plan had them for who has email alone. The application is given such a file as a download, as it is one the person sent by email. Whether somebody else is written to changes nothing: it is the person who must be able to open it. A note takes any file.
- **A PNG, JPEG or WebP is an image or is refused**, never a file: one that is damaged or animated says so when it is uploaded.
- **Nobody writes to who is blocked, nor in their name** (SU-064): a backend, a key and a member are refused with `support_blocked`, when they open a conversation, add somebody or change the address of the person, and are told to lift the block first. An address that only somebody typed in an application blocks nothing.
- **Added to both of two conversations that are merged, somebody is one participant**: the row of the conversation that stays, which gets the entries of the other and what had not left yet. The other row is left aside, `removed_at` with `merged_from`, since its reply address must go on leading here. What is with a provider keeps the row it was sent to, or its news would find no delivery. *Rejected*: deleting the row, which loses the address.
- **Whoever will read a conversation in the application is shown no subject that somebody else wrote** (SU-039): of one by email, the subject stays when a message that they are shown gave it, or a member chose it; else it becomes that of their first message there, else "A message from" and the public name. When a conversation is attached, and at a merge that lets somebody read more. It is the activity `subject_changed` of the member, and the warning quotes the subject they will see.
- **A block on the device holds for the user ID too, once attached** (SU-033), or attaching would be a way out of it. The device keeps its own, since it keeps its other conversations; a claim moves it, since it ends the device. The log says which it was, and the warning says it before.
- **The warning of a merge says when a member gave or changed the address of either**: `verified` then says that who has the address wrote from it since, and not that they wrote what stands before.
- **A participant whom a member added is not "the person" for the context panel and the other pages**: a search still finds the conversation by their address.

### 38.45 Stage C: signatures, the acknowledgement, the hold after a restore (SU-003, SU-061, SU-062, SU-066, SU-083, SU-134, SU-151, section 11)

- **A reply keeps the signature it was sent with**, in `support_entries.signature`: the common one of the database, or else its author's own. A key has the common one or none. It is written for a reply that only the application shows too, since its email may leave later.
- **In an email that joins several replies, each is signed by its own author**, and one who wrote several in a row signs once, after the last. One signature for all would put the name of one member under the words of another. `support_emails.signature`, meant for one, is therefore not written: drop the column when `0004` is next generated again.
- **A signature is Markdown, as a reply is, of at most 1,000 characters, and nothing marks it.** The line `-- ` would make mail clients fold away the reply that follows it in a joined email.
- **The acknowledgement is what the Admin wrote and nothing else**: neither a signature nor the introduction. Its subject is `Re:` and that of the message it answers. At most 2,000 characters a language and 20 languages, without the values of saved replies, which nobody would fill in.
- **It cannot be on without a text in the default language**, so whoever writes in another is always answered in one that was chosen. The language of a person who writes by email is the first `Content-Language` of their message, which Outlook and others write, and becomes that of the conversation. *Rejected*: guessing it from the words.
- **It goes to who wrote, and to nobody else**: verified, not automatic, of no list, not in Filtered, and not in a conversation that goes on from another when somebody other than its person wrote. Neither to a support address of the deployment, nor to the address that the replies of one leave from, since a mailbox may forward between them.
- **What was acknowledged is kept in `support_idempotency_keys`**, as a keyed hash of the address for 24 hours, and the 200 an hour are counted there. Read from the messages, a deletion of the conversation would open the day again. Two openings are counted one after the other, by the row that gives a conversation its number.
- **What refuses it costs nobody their entry**: it is queued in a savepoint. It is not sent through a channel that does not work, nor while support is held, nor for a message received more than an hour ago, which waited for the release of the email database or behind a backlog: hours later it says nothing.
- **A mark, and not a clock, tells what waited in a backup.** At the start under a new label the `reason` of every delivery that waits becomes `restored_from_backup`; its state stays. A reply sent again by a person loses the mark, and what is written afterwards never has it. *Rejected*: comparing dates, as the email side does with its messages: a reply that somebody sends again during the hold has an old one.
- **Nothing is queued while support or its email database is held**, not support alone. A message that waited in a held email database would be given up after 24 hours (EM-078), though a person wrote it under the hold. For the same reason `due_at` of what waits is moved on while either is held, by the pass and at each start: the day of SU-050 begins when both are released.
- **What was in doubt in the backup has the mark too**, while Inlet was still asking what became of it (`resolve_at` of its batch): the release ends that, and nobody would ask any more. The mark stays when the news of an email comes, whichever database is released first.
- **The release is one transaction, alone with the database**, as unlinking is. It makes the messages `unknown` too, where the email database is still held. **Whoever closes the channel during the hold does the same first** (`doubtRestored`): what waited in the backup is in doubt, is not counted as lost, and is asked about before it is sent again.
- **Every support database is held, linked or not**, as section 11 says; not a new one, nor those that an upgrade finds under the label of an earlier restore. The email databases say which it is, so support begins before them.
- **After the release the page goes on listing the replies nobody decided about.** A person says no by solving the conversation, during the hold or after it; answering it again decides too, unless that answer is in doubt as well. What Inlet solves by itself decides nothing. What the person of the conversation read in the application has reached them, and not a participant whom a member added. So `state_at` of what waited is the start of the hold, and the release does not change it.
- **An address is not tested while support or its email database is held**: `connection_not_ready`.
- **`emailDelayMinutes` became a setting here**, 0 to 1,440: SU-003 names it, and no task had it. A key may change it, as the other settings of time.

### 38.46 Stage C: conversations from submissions (SU-010, SU-011, SU-036, SU-039, SU-063, SU-066, SU-070, SU-071, SU-134, FR-213)

- **A submission's transaction writes a wish and nothing else**: one row of `support_submission_links` for each support database whose rules want it, by one statement in a savepoint. It has no foreign key to the support database, and waits at most 200 ms for a table that is locked as a whole; the submission is then stored without a wish, kept in memory, and its rules are asked again once the table is free. A restart loses what is in memory, and the log names each one. *Rejected*: one cheap look for a rule before the savepoint: it too would wait for a locked table, unless it had the same limit. The support worker opens the conversation, within two seconds.
- **That row is why there are never two**: whoever opens one holds it. A person who presses while a rule's is waiting, or after it was given up, takes the wish over.
- **What cannot be opened is tried again for a day**, after 5 seconds and then up to an hour. The page has the reason from the first failure on, and a person may open it afterwards. What is wrong with a support database, busy or full, puts off all of its wishes at once.
- **The submission is looked at again under the locks, and never waited for.** An erasure holds submissions and asks for support databases, or the other way round. One that is being deleted is taken for gone, or nothing of an erased person would be sure to stay away.
- **Text and choice answers, each under its question; the address is not among them.** SU-070 says text answers: a contact form whose subject is a choice would lose it. The address is that of the person, and Slack may be given the text of a message (SU-131).
- **The subject is what they wrote, not the question**, which every submission of a form shares.
- **Nothing proves who typed a submission.** The user ID and the address are claimed. Once a member attaches the conversation to a user ID, the application shows neither its words, nor its images, nor its subject, as with an email that is not verified.
- **An address of ours counts as none**, or replies would come back as other conversations.
- **What a rule opens follows SU-063**: in Filtered when the address or the user ID is blocked, or when the address has opened more than 20 from submissions in an hour. One that a person opens never is: they have read it.
- **A flood is held** (SU-041): past `supportAnonymousOpensPerHour` that rules brought to the inbox of a support database within the hour, the next ones open in Filtered as `held`, without their images, which are named, with one announcement for the episode. Those a member opens do not count, nor those held, blocked or of an address with too many: one address takes the place of nobody, and after an hour the inbox takes new ones. It is counted in the database, under the lock that gives the number, and not in memory as for the application.
- **An erasure takes the wishes of the person along** (`forgetWishesOf`), in the support databases that are erased from. The worker takes the row of the database before that of the link, as the erasure does.
- **The images are copied before anything is locked**, without another scan, since they were scanned and encoded when they were sent. Each is queued to be purged in an hour before it is written, and taken out of the queue by the transaction that gives it to an entry: whatever stops in between, nothing stays that nobody knows of. One that the storage no longer has is named in the activity.
- **A storage that hangs costs a pass 15 seconds**: the others with images are put off with it, and those without go on. A pass begins nothing more after 30 seconds.
- **A rule goes by the published form.** An option it no longer has opens nothing, also in an answer that an application still gives to an earlier version. Of a rule with some of its options left, those still count, and the rule says so.
- **A rule is not edited**: another is added and the first removed, in that order nothing is missed and nothing doubled. At most 20.
- **The link stays when the submission is deleted**, and says so to who can read its feedback database. It moves with a merge.
- **Slack is told of what a rule or a key opens**, and not of what a member does.

### 38.47 Stage C: forgetting (SU-004, SU-018, SU-064, SU-067, SU-140 to SU-142, FD-033, EM-146)

- **An erasure holds everything of support before anything of the email side**, in one order for all its databases: devices, conversations, the email databases (`for key share`), the ledger of what arrived, the rows of the support databases; then addresses, contacts, messages and counters. Arriving mail, a release and the news of a delivery take theirs in that order with one conversation in hand, so nobody waits in a circle. `holdForErasure` looks again until nothing new is found, the last time with the rows of the databases in hand, taken in a savepoint: when something was opened meanwhile, they are let go before its conversation is asked for.
- **All the messages of an erasure are held in one statement for each email database**, those of support beside those of the contact, since whoever has moved a counter must not ask for a message any more. *Rejected*: deleting one conversation after the other, as before: the second would ask for messages with the counters of the first in hand. *Rejected*: a transaction for each database, which would leave half an erasure when one fails.
- **People who open a conversation wait while the email databases are erased**, about a second. Before, support came last and they waited for less, but in the wrong order.
- **The ledger comes before the addresses of an email database too**, also where no support database is selected: a mail being dealt with holds its row and may queue an acknowledgement. What is told of during the erasure is taken if nobody has it in hand.
- **What waits in the ledger for a support database, from an address that is erased, goes with it**, though the email database is not selected: it would open a conversation a second later.
- **What a rule still wants for a submission of theirs is forgotten too** (`forgetWishesOf`), once the row of the support database is in hand and before the submissions go, by which it is found. The worker would open their conversation a moment later.
- **An address in the conversation of somebody else is taken out of it.** What came from it goes, with its files, its originals and what was sent to it, whether it was added by a member or wrote as a stranger; so do its row and its place in every `Cc`. The conversation stays, in the state it had: whose turn it is, is the team's to say. The wait it alone had begun ends.
- **What the mail of others quotes of it goes too**: the quoted part, with the line that names its author, and the HTML and the original, which are copies that hold the same. `left_out` then says `What it quotes`, `erased`. The words and the signature of whoever quotes stay, and are not even looked at: `quoteIn` of `quoted.ts` tells the parts of a folded text from each other. *Rejected*: writing `[erased]` over the words of somebody else, which their own application may show.
- **A quote is theirs when it has their address, their name of two words or more, or six words in a row that they wrote in that conversation and that nobody else wrote there** (`support/quoting.ts`). Words are compared without the marks of a quote, line breaks, case and punctuation, since programs wrap lines anew; those that others wrote too are left out, so that the footer of a company costs a colleague nothing. A message of fewer than six words counts when it is a whole quoted block. In doubt the quote goes: one of which not all was kept, and every quote of a conversation in which the person wrote more than 500,000 such runs. *Rejected*: comparing lines, which missed a quote wrapped at 72 columns and took the footer that colleagues share.
- **The name is read from the notices of their own mail**, which the ledger has while it has the original, 30 days at most. A row of support never has the name of somebody who was added or of a stranger, and none was added for this: it would store more about people in order to forget them.
- **A message that is nothing but a quote** stands in the text, since nothing is folded then. When its lines have marks and it is of the person, its text is empty afterwards, `left_out` says why to the team, and the application of its sender shows it no more unless it has a file; the last position of the conversation, and what was read, go back to the last entry that is still shown. Without marks, as Outlook writes, nothing says where the words of its sender begin again, so it is left whole.
- **The line above a quote that names its author goes with it only in a form that is certain**: the name or the address with a date or a time, or with a verb of writing right before the colon, in the four languages of the fold, and no other word; or, in any language, a date and the address in angle brackets, with five words after it at most and no sentence before it. Numbers alone are no date, since they may be of a telephone. Any other line is of whoever quotes, and stays, even where it names the person.
- **A list without a bound is one parameter** (`isAnyOf` of `db/any.ts`): `inArray` has one for each value, and PostgreSQL takes 65,535 in a query.
- **What can still be missed**, and the answer of the erasure says it in words for an Admin: a quote that the fold does not recognise, or that has no marks and nothing above it, as some programs write it, or with the answer below it, between its lines or in a forwarded email, which is in the text of the message and stays whole, with its HTML and its original; words that somebody else wrote too, or pasted unmarked in their own text, which then count as theirs; a name of one word, or one that no mail of the last 30 days gave; words typed again otherwise; and a quote in a conversation where nothing else leads to the address.
- **What can be lost of others**, and the answer says it too: what they wrote below or between the lines of a quote without marks that has something above it, since it is folded with that quote; and a message that was nothing but a quote, which their application shows no more.
- **The subject of a conversation goes only with the entry that opened it, by the person it is of.** Somebody who was added, or a stranger, may have written under the same one, and what they write to a closed conversation opens the next one under the subject of whose it is.
- **An address that a member had replaced** is taken out in the same way, with the name and the subject that its mail had brought. The conversation is of the address there is now.
- **Every deletion cleans the email log**, by the messages that `support_emails` names: address, diagnostics, payloads, and their rows in the event store, by a pending erasure of the kind `message`, since no contact names them. What waits is `canceled`, `conversation_deleted` or `support_database_deleted`, an acknowledgement and the test of an address included. For a whole database it is done by thousands before the deletion, and once more in it: counters are then not held during the cascade.
- **A reply address in the ledger is written over** (`gone-<id>`) when the participant it was of goes, whoever wrote there, and only then. That of somebody who stays, and an address of the team, stay as they are: a notice that is told again is known by them, and would bring the mail back.
- **Originals are released by locking the rows that name them**, in one order, and not by a lock for each: twenty thousand messages of one person would be more locks than PostgreSQL holds.
- **A mail whose conversation went between its claim and its turn keeps neither its original nor the name in its notice.** No database has it, so nobody could open it for its 30 days.
- **What stays, and names nobody**: a block as a keyed hash, the keyed hash of an acknowledged address for its 24 hours, the IDs of participants and entries in activities, and messages in the counts.
- **An address that somebody else wrote in the `To` of their email, and nowhere else, is not found.** Only the original has it, for 30 days at most, and an erasure would have to read every original of the database. The answer says so. A `Cc` is a column and is found.
- **The export of a person has what their address wrote in the conversations of others**, apart (`inOthers`), and nothing else of those.

### 38.48 Stage C: Channels and Settings on screen (SU-003, SU-050 to SU-053, SU-061, SU-062, SU-064, SU-071, SU-083, section 11)

- **Channels has three views**, In your app, Email and Forms, under `panel` in the address.
- **Email begins with four steps read from what exists**: the link, the domain, an address, a message that was seen to arrive. They go once all four are done, a test or a person's message being the last, and come back while the domain does not receive. The channel and each address say whether the provider takes the mail of the domain (`providerTakes`, null when it is not known: `DOUBTS` of `inbound/domains.ts` has the codes that only say that Inlet cannot tell), whether the domain is on the test connection, and what is open against it, without the reasons, so that who cannot open the email database is not told that mail arrives because a record is found. Not known, the step stays undone until a message was seen to arrive. Nothing on the page says that mail arrives before the record was found and the provider asked, and a green state gives way to an open incident.
- **The receiving domain is set up on its own page, in the email database.** Here one sees the record to create, with the button that looks for it, and only once the provider takes the mail: before that, a record brings mail that is refused. A domain that has mail already shows the warning and no record.
- **Whoever may not do a step is told who may**: the Admins of the email database by name to who can open it, and otherwise an Admin of the project. The role is read from the members of each email database, since no answer of the channel holds it.
- **The 24 hours of SU-062 are opened by a button on the page of the address**, and not by opening the page, which people also do to read it. While they last the page says until when, and it stops saying so when they end.
- **A test that came back is a date, and not a state**: "It says how it was then". After two minutes the page says what to look at. A test has times of its own (`test`, `lastTestBackAt`), and `lastMailAt` is of what somebody sent. Migration 0004 has one more column, `support_addresses.test_back_at`.
- **A test that bounced closes nothing and is not the end**: its card says what the provider said and what to look at, and a new test takes its place.
- **What a check found of a region stops nobody.** It may be older than the regions this release knows, so the page says it, and the API checks again before it refuses.
- **How to forward a mailbox is not shown while mail to the address does not arrive**: what is forwarded then is lost. The card says to wait, and for what. *Rejected*: the explanation under a warning, since people follow the list and not what stands above it.
- **What refuses an unlinking asks in the same dialog**, there and where an email database or a project is deleted: how many replies wait, and a box to tick. It is unticked each time the dialog opens.
- **Signatures, the delay and the acknowledgement are in Settings, Replies**, and Channels leads there.
- **The replies to decide about after a restore stay over every view until none is left**, during the hold and after it. On a phone they give way to an open conversation. *Rejected*: a page of their own, which nobody would find.

### 38.49 Stage C: the conversation on screen (SU-012, SU-017, SU-032, SU-055 to SU-060, SU-063 to SU-070, SU-073, SU-081, SU-103, EM-092, EM-095, FR-213)

- **Who receives a reply is asked of the server and never worked out by the page**: `GET …/reach`, again whenever the conversation shows that it may be another, and every 20 seconds, since an address is suppressed without a word in the conversation. Until it answers the box says that it is looked up, and Send waits unless the application is known to show the reply. When it cannot be asked, that is said, and the server decides.
- **Ordinary mail has no mark.** A proven sender who takes part is an address and "by email". A stranger and an unproven sender have a box each on their message, and a line over the reply box until the next reply. Somebody who was added since is said to have written "before they took part in this conversation", since "who is not part of it" had stopped being true.
- **An email that cannot leave closes the box where it is the only way**, as the server then refuses the reply (SU-050): it is said before a word is written, with what is wrong. Where the application shows the reply, the box says that its email waits. `held` of `GET …/reach` says that a restore holds either of the two databases: whoever replies may not see the email one.
- **"Sent" is not said of a reply by email.** Each it is for has a line of their own, in words that claim no more than is known: "accepted by the test connection, nobody receives it", "delivered to their mail server", "left. Whether it arrived is not known yet", "not known: it may have arrived". Each line names the address that its message went to (`address` of a delivery, from the email log), whatever the person has now; where the log no longer has it and the address was changed since, it says "The person". While the linked email database sends through the test connection, the box says that nobody receives anything.
- **Links in the frame do not open.** Each has where it leads as its title, in place of every title the sender wrote, and a list under the frame gives them all, with the host first, and says when the words of a link name another host. From that list one may open them. *Rejected*: writing the address after each link in the message, which breaks what is made of buttons.
- **What the frame has is what was looked at.** The page is parsed, cleaned, written and parsed again until its text stays the same, eight times at most, and is not shown when it does not settle: markup can become a link only once it is written and parsed anew. The links and the question about pictures are read from that same page. `math`, `template`, whatever animates a drawing, frames and forms go; methods are never asked of a form, which answers with its fields. *Rejected*: a list of tricks alone.
- **A message of more than 10,000 tags is not shown as it was sent**, its text is: boxes within boxes take a parser the square of their number, ten seconds for fifty thousand. The words of a link are cut at 300 characters before a name is looked for in them.
- **A frame that loads a second time is taken away**, and the message is said to have tried to open another page. This knows no trick, and is there for the one nobody thought of. It holds for the previews of the email side too, which share `MessageFrame`.
- **While pictures are not asked for, what names them is taken out too**, and not left to the policy: Firefox asks for a `srcset` that comes with the page before it applies the policy.
- **A reply is refused when whom it reaches was changed after what its author saw** (`participant_added`, `participant_removed`, `address_changed`, `attached`), as if something had been written: by a member, a key, and for a proposed reply. `GET …/reach` says up to which entry it is true (`position`), and the box shows no answer that is older than such a change. Nobody scrolls to an activity, so the page counts as seen those that follow what was read: what they come to stands in the box. A proposed reply says who receives it itself, while the box is for a note.
- **The HTML and its pictures are asked for each time.** Closing the frame forgets that the pictures were loaded.
- **The original is fetched by the page and then saved**, so that a refusal (30 days, a virus, a scanner that did not get through) is read here and not in a file.
- **What takes effect once is pressed again after a lost answer**: adding, removing, changing an address, attaching and sending again do nothing more the second time, so the dialog stays, says that it may have been done, and reads the page again. Opening from a submission has one key for each dialog.
- **The two warnings of `personMayReadAll` are Inlet's own sentences**, shown after a first request that the server refuses, without the last one, which is for a program. Changing what was typed takes the agreement back.
- **What turns the direction of a text is taken out of names, subjects and names of files** wherever they stand beside Inlet's words: isolation alone lets a program read as a PDF.
- **A block of somebody known by an address alone** is of the address or of its domain, chosen in the dialog.
- **A block of an address that nobody proved says that it may silence somebody else**, and that Mark as spam is enough. One of an account or a device says that the mailbox of the same person is not blocked by it.
- **A row that moved because the reader scrolled is not brought back.** The browser tells of a scroll at the next frame, and what was drawn before that took the reader back to where they had been: the button "new messages below" then stayed. `useStill` now knows how far the box itself was scrolled.

### 38.50 Stage C: tools and papers (SU-134, SU-150 to SU-154, EM-154, FD-021, section 11)

- **What is known of the sender of a mail is said before the mark, by Inlet**, by the position of each message, in `get_conversation` and in the refusal of a reply, and by the number of the conversation in a list. Beside the words alone, it would stand among what a stranger wrote. The mark itself says what `email.verified` means, for the exports.
- **`reach` and the channel are fields, and no tools of their own**: `get_conversation` answers whom a reply would reach with the latest entries, and null when that is not known; `get_support_database` answers with `channel`. An agent then learns before it writes that nobody would receive it.
- **`get_submission` says what was opened from it**, in `openedInSupport`, so that nobody opens a second one or one that cannot be answered.
- **`acceptLosingReplies` is offered by the two tools that delete, and the refusal says that a person decides.** The words of the API name the parameter, and an agent would pass it by itself.
- **`/v1/health` counts support databases apart**, `heldSupportDatabases`, those without email included: each is released by itself.

### 38.51 Stage C: the acceptance and the versions (sections 11 and 12)

- **What the acceptance and the load leave out**: Resend, which is in the unit tests and in the test of versions alone; and, of the criterion on a deleted support database, the rating link, which stage D brings.
- **The criteria of email are played through the protocols of Amazon SES and the DNS**, on the server under test, its workers and its public routes: what a person receives is what SES was given, what they write is an original in the bucket and a notice in the queue. How Gmail, Outlook and Apple Mail thread is a person's to see; the test holds the headers they thread by, and that the answer comes back.
- **The hold is played with a real copy of a database.** Its original goes on and sends what waited, so that a second email would show. The webhooks of support, of which the criterion speaks too, are stage D's.
- **An image without this stage (tried: main at 7513155, and Release 10) runs on the migrated database, and loses no mail that arrives meanwhile**: SES keeps it in a queue the older one does not read; the older one takes a post of Resend for an event it does not know, and this one asks Resend for what it missed within the hour after its return.
- **What the older one does wrong.** One conversation begun by email or from a submission makes every view of the inbox that holds it, its page and the search answer 500 in stage B. One message of support in the log of email makes the log, its page and the activity answer 500 in both. A reply or an acknowledgement in the email queue ends as `failed`, `content_invalid`: nothing is sent, the conversation of the reply is open again when this version is back, and a person sends it again. A submission stored meanwhile opens no conversation, then or later. *Rejected*: teaching an older image the new values, since neither support nor its email was ever released.

### 38.52 Stage C: the load measured, and Amazon SES for real (sections 9.4 and 12, SU-051 to SU-069, EM-247, EM-289)

**The load**, on December 28, 2026: the reference workload of 9.4 on the bundled stack (two processors for Inlet, PostgreSQL and the storage, 2 GB for Inlet), 20 members, 2,000 applications, and 1,000 emails an hour of which one of 40 MB. Two runs of 11 minutes on a quiet machine (load 2 to 5):

| 95th percentile | Run 1 | Run 2 | Budget |
| --- | --- | --- | --- |
| Email, from the provider's event to an open inbox | 5.4 s | 5.3 s | 10 s |
| The one of 40 MB, slowest member | 5.4 s | 6.7 s | 10 s |
| A view with its counts, the slowest | 23 ms | 26 ms | 300 ms |
| A search, the slowest kind | 338 ms | 255 ms | 1 s |
| Message from the application stored | 17 ms | 15 ms | 150 ms |
| Client request with nothing new, on the server | 0.6 ms | 0.7 ms | 10 ms |
| A part of the context panel, the slowest | 101 ms | 103 ms | 1 s |
| Peak memory of Inlet | 478 MB | 515 MB | |

Each of the 179 emails of a run became one entry, at the first try. Of some 14,870 times a message was to be seen in a member's list, 1 and 14 were not: each time another message had come to the same conversation, and the list shows the last.

**Amazon SES**, on the same day, with a real account in the sandbox, in a region that receives, and a real domain. Answered:
- *Set up receiving* made everything in 2.5 seconds at the first try: SES accepts the policies of the bucket and of the topic with `ArnLike` on `receipt-rule-set/*`, and a verified parent domain is enough for a subdomain.
- The test of an address was back in one second. An email with HTML, an image and a file was in the inbox after 1.5 seconds, verified; one with a file of 11 MB after 6.7.
- A `Message-ID` of SES is its message ID and `@<region>.amazonses.com`: an answer finds its conversation by the reply address, and by `References` when it was written to the support address.
- A delivery, a bounce and a complaint of the mailbox simulator are told as such; the addresses of the last two are suppressed, and a second message to one is refused before it is written.
- What Inlet has stored is deleted from the bucket. A domain in use is not deleted; once it is, the rule goes, and the answer names the topic, the queue, the bucket and the rule set that stay.

*Not tried for real*: Resend, forwarding from Gmail and Microsoft 365, a sender whose mail is not signed, and how Gmail, Outlook and Apple Mail show a thread.

### 38.53 Stage C: after the final review, the server (SU-053, SU-060, SU-068, EM-011, EM-247, section 11)

- **Whatever a stranger writes is read in a time that grows with its length alone**, since one process serves everybody. `test/setup/hostile-mail.ts` has the texts that make a careless pattern or a conversion of the platform take the square of it, and every function that reads a stranger's mail: a new one is added there. No domain is converted past 1,000 characters, which takes the platform the square of its length.
- **The test of an address is refused where it is known that it cannot arrive**: the test connection, a record that is not found, a provider that does not take the mail. It would bounce, and say nothing that is not known. Where nobody knows, it is sent: only a test tells.
- **A bounce of a diagnostic message to a support address suppresses nothing.** The address is the team's own, and the test after the fault was put right has to leave. A complaint still does.
- **What became of a test is read from the email log**, by the latest diagnostic message to the address, and stored nowhere else.
- **The email databases are held before the ledger by the deletions too.** That of a project holds them alone from the start: a lock that is shared first and taken alone later would wait for others who share it and wait for the ledger.
- **A provider that is not reached is `provider_refused`, with its name**, and no internal error: nothing says that what a person entered is wrong.

### 38.54 Stage D: measures, reports and Late (SU-120 to SU-124, SU-130, SU-132)

- **A measure is made anew from the timeline**, by a worker, and never by whoever changes a state. A reply that is taken back takes its activities with it, so it leaves nothing in the figures. A reopening counts after a solution that still stands, and of two solutions without a reopening between, the last one does. `times_reopened` of the conversation follows the same rule now.
- **What is to be measured is known by `updated_at`**, compared with the one that was measured and with no clock. Every 30 seconds the worker looks at the last 15 minutes, by an index, in about a millisecond; when it starts and every hour, at everything (50 ms for 200,000). So a pass that stopped, or the image before writing meanwhile, loses nothing but a conversation that was both opened and deleted by that image.
- **The pass waits for nobody**: the database, then a hundred conversations, `for key share` and passing over what is held. While it holds one nobody deletes it, so a deletion finds the measure or writes it. `purgeWhole` measures once more under its own locks, since the last pass may be from before the last change.
- **A measure leads to nobody.** Times are cut to the quarter of an hour, on which every time zone has its midnight, and durations are whole minutes: beside the log of a mail server, an exact time is a name. All of them, always, or the figures would change at a deletion. It has no key of its own, whose order would tell which conversation it was. The foreign key sets the ID to null, also when the image before deletes.
- **Every answer to the rating is kept, by the time of its solution**, in `rated_yes_at` and `rated_no_at`, and not the last one alone (SU-123 says "rating"): a No opens the conversation again, and the next Yes would hide it.
- **Which day**: what was opened, solved or opened again, the day it was. The time to first reply, the day the conversation was opened; the time to solution, that of its last solution; an answer, that of the solution it is about. Days are the reader's, their midnights computed by the API and given to PostgreSQL, whose time zones may be others.
- **Who opened it is read from the first entry**, a reply or a message, so that a merge of both kinds is counted as it began. One without a word, as an opening that was taken back, is none.
- **The percentiles are taken in Node.** PostgreSQL groups by day and by what the report is split by, and hands over the seconds. Its own percentiles sorted everything again for each grouping: 400 to 600 ms.
- **A report has two places in the server, ten seconds, and 366 days at most.** Crash-free sessions are asked for after it, without a connection held, for one second; when the event store does not answer, the report says so and is there. A database the reader cannot read is not mentioned.
- **Who is not an Admin sees themselves, nobody, and the others together** (SU-123), decided in the query. A secret key has the role of an Admin.
- **Late is of `new` and `open`.** A member who sets `waiting` without a reply has said whose turn it is, though the wait of SU-124 goes on. It is computed when it is read, so a new target holds at once.
- **One announcement a pass for each database**: the conversation itself, or how many when they are several. This makes one message of those that wait already when a target is set, and also when it is shortened, when Slack is switched on or when the server was off. *Rejected*: remembering when the target was set, which tells the first of these apart only. `late_told_for` holds the wait that was told, so a reply taken back, or a merge, announces nothing again. What was answered since is not sent. *Known*: a message that would leave during the ten seconds of a reply that is then taken back is not sent, and not queued again.

**Measured** on a laptop with other work on it, December 28, 2026, 200,000 conversations over 200 days (`test/load/support-reports-budget.test.ts`), 95th percentile of 20 through the API: 76 ms for 30 days, 134 split by tag; 118 and 253 for 90 days; 141 and 285 for all of them (budget 300). Measuring the 200,000 for the first time takes 6 to 16 s, three milliseconds or so for each hundred.

### 38.55 Stage D: the outbound webhooks (SU-004, SU-130, SU-132, SU-133, SU-142, section 11, FD-034, FD-035)

- **One sender and one set of routes for both types, and one worker for each.** What differs is a `WebhookKind` (its tables, its secrets, what a restore holds, who is told of three days of failures) and a `WebhookType` (its events, its log, its locks). Each type has a `WebhookSender` of its own, with its own hundred requests: ten receivers of support that are down take no place from Email's.
- **What a reply on its way does is told when it leaves.** The state it made and whom it assigned stand in the conversation for ten seconds, and may be taken back. So nothing is told where the state is written: what the receivers know is computed under the lock (`standingsOf`), before the work of a transaction and after it, and the difference is told (`tellChanges`). *Rejected*: an event beside each `state_changed` of the timeline, which would announce what is undone, and twice what a member and a reply both did.
- **`conversation.opened` carries the message it began with, and `message.received` is of the others**: a tracker needs one event to open an issue, and nobody receives a text twice.
- **One brought back from Filtered is told as opened, once.** It is known by its times: one that was filtered as it opened has `filtered_at` equal to `created_at`. One that had been told of before says that its state changed. What came while it was in Filtered is not told afterwards (SU-133).
- **One that the team opens is told once its first reply has left**, since taking that back deletes it.
- **A merge says of the conversation that is no more that it is `solved`, with `mergedInto`**, or whoever follows it would wait for ever; and of the other its new state and the tags it gained.
- **`senderVerified` is the verdict on an email, and null for what came another way**, where `addressVerified` and `userIdVerified` say what is proven of the person: a conversation from a form proves nothing. **A message of a stranger carries the address of the requester and `fromRequester: false`**, whatever the verdict on it, and not the address of the stranger, which SU-133 does not name; so does a `conversation.opened` that begins with one. What a robot sends, what comes from a blocked sender and what is folded as spam cause nothing, as in Slack. Inlet's own words on a mail it could not read are no text: `text` is null.
- **`addressVerified` is what SU-055 and SU-035 call verified**: an address that a backend vouches for, or a member gave, is false.
- **`reply.failed` is of one reply and one person**, with the reason of its delivery, and never what the provider said, which holds the address. A reply to an address already suppressed is told as failed when it leaves. One that was read in the application did not fail.
- **An erasure deletes the deliveries, sent or not**, by the conversation, by a keyed hash of the address, and by the user ID and the entries, for what a conversation of somebody else had told. A request under way at that instant leaves, and its answer is written nowhere.
- **Nothing is sent until the support database and the email database it is linked to are both released**, as section 11 says.
- **Whoever writes how an endpoint does asks for the database's row first, and passes over it when it is being deleted**: the cascade holds the endpoints for up to a minute, and eighty answers that waited would hold every connection of the process.
- The hash of the address is `derived` of `reply-address.ts` and not `addressHash` of Email: `timeline.ts` imports `webhook-events.ts`, which must lead back to it by no way.

### 38.56 Stage D: ratings (SU-125, SU-017, SU-039, SU-066, SU-141, SU-142, SU-162, SU-169)

- **What is asked about is a solution, known by its time** (`solved_at`), as the person knows it (`toldState`): not one of a reply on its way, which may be taken back. Who solved it is read from the `state_changed` written with it: a member or a key asks, Inlet does not. A reply that says "solved" of a conversation that solved itself changes no state, and asks nothing.
- **An application sends back the solution that it showed**, so that a No pressed offline, or in another tab, is never taken for one about a later solution. It meets `rating_closed` (409, new).
- **One rule says until when.** A first answer is taken for the 30 days of SU-013, also once the conversation is open again, where a No changes no state. A change is taken for seven days from the first answer. Both end with the next solution, which has its own question: a No about an earlier one would open nothing, and the person would think it had.
- **A No opens the conversation once**: not when No was the answer already, nor where the person knows it as open. One that another reply has followed since, and that waits for the person, is opened as well, whether that reply has left or is on its way: nothing else tells the team of a No.
- **The link is `/s/r/<conversation>.<solution>.<keyed hash>`, and nothing is stored of it**: it ends with its conversation or its database. The hash has the form of a reply address (`secretWord`), so `withoutReplyAddresses` takes it out of all that quotes the email, whatever the encoding: the answer of the person, its HTML, its original, what a provider says. What an email asks is frozen beside it in `support_emails.asks`, without the hash, since a batch in doubt goes again with the same bytes. The column is in `0005`, generated again.
- **It leads to the deployment's own address, and not to the link domain of the email database**: the proxies of the domains there are pass `/e/`, `/m/` and `/n/` alone, and would answer 404.
- **A press is a form that names its button, from something that does not say it is a program** (`isMachine`, as for clicks). GET and HEAD record nothing. *Accepted*: a scanner that presses a button and hides what it is. Nothing tells it apart without a script or a cookie, the answer can be changed, and at worst a conversation is open for the team to see. *Rejected*: a second press to confirm, which costs every person one and stops no such scanner.
- **Whoever has the link can answer**, as somebody the email was forwarded to. The page shows the public name and nothing else: neither the subject, nor what was answered, nor the comment. `by` is `email`, which the API and the exports explain. Ten answers an hour for one link.
- **Who is blocked is refused in the application (`support_blocked`), and told on the page that the question is closed**, as somebody who is too late.
- **The question is in the email whose reply solved it**, for the requester alone, computed again each time a reply joins that email. A solution without a reply is asked about in the application only.
- **A comment stays with its answer.** The same answer without one keeps it; the other answer does not take it over. It is in no webhook, no log and no notification.
- **In the SDK, `rate` is one attempt that says what became of it**, and is in no queue: an answer that leaves days later is about something the person has forgotten. The same answer again changes nothing. Two presses leave in their order. In Electron a window sends the answer and the comment, and main gives the solution.

### 38.57 Stage D: the screens (SU-120 to SU-125, SU-133, 8.1)

- **Reports keeps its range, split and chosen days in the address**, is read again every minute, and is loaded on its own with the charts of UX Analytics. A refused report is not asked again by itself. A day without a time has no point, and each chart of times takes the unit of its longest.
- **Each definition is a disclosure under its figure**, so that it is one press away by pointer and keyboard alike. A share of ratings below ten answers is words, never a figure.
- **A split by assignee is ordered by name**, with "Unassigned" and the others last: an order by figures would be a ranking (SU-123). The other splits keep the server's order.
- **The webhooks are the panel of Email** with what differs in a `WebhookKind` (the routes, the events, the words, no filters), inside the provider of People with the support database's ID. *Rejected*: a second panel.
- **A rating stands in the timeline where it was first given**, and is no entry: it has no position and counts for nothing that is read. A long comment is folded to four lines. One given by the link of an email says who else may have pressed.

### 38.58 Stage D: the tools, the acceptance and the load (SU-150 to SU-153, section 12, 9.4)

- **The tools of webhooks of support are their own, not those of Email with another path**: what was delivered is what strangers wrote, so they stand behind the mark of SU-153, and a page of long deliveries is asked for again with fewer.
- **`get_support_report` leaves out `days` when the answer would be too long**, and says so: a year by day is many times what a client takes. The figures of the whole range stay.
- **The acceptance moves times in PostgreSQL** (a wait of five hours, a silence of two days), as it already did for the 31 days of SU-013, and makes a webhook of a backup due again. Everything else goes through public routes.
- **A webhook over plain HTTP may name the loopback alone**, so for the load in a container `support-load-ses.mjs` carries a port of the loopback to the script's receiver. Nothing of the product changes.

### 38.58 Stage D: the load measured, and going back a version (sections 9.4 and 12)

On December 28, 2026: the workload of 38.52, with a reply target, ratings, a webhook for every event, and five members who each ask a report every ten seconds. Two runs of 11 minutes on a quiet machine (load 1 to 6). One before them, during which another project ran its tests on the same machine, is not counted.

| 95th percentile | Run 1 | Run 2 | Budget |
| --- | --- | --- | --- |
| A view with its counts, all together | 20 ms | 20 ms | 300 ms |
| Email, from the provider's event to an open inbox | 4.9 s | 5.0 s | 10 s |
| The one of 40 MB, slowest member | 5.8 s | 5.2 s | 10 s |
| A search for an ordinary word | 255 ms | 95 ms | 1 s |
| Message from the application stored | 19 ms or less | 30 ms or less | 150 ms |
| Client request with nothing new, on the server | 0.5 ms | 0.5 ms | 10 ms |
| The slowest part of the context panel, usage | 90 ms | 88 ms | 1 s |
| A report on 30 days among 200,000 conversations, the slowest split | 300 ms | 265 ms | 300 ms, ours |
| A webhook, from its event to its arrival | 0.7 s | 0.9 s | none |
| Peak memory of Inlet, over all the runs | 542 MB | 542 MB | |

All 2,231 and 2,129 webhooks arrived, at the first try. A report is at its limit with 200,000 conversations: more of them, or a longer range, takes longer.

**Late is found by its index.** Its condition stood inside a `coalesce`, through which PostgreSQL finds none: each pass read the 200,000 conversations, in 76 ms. It takes 10 ms now, and reads those of To answer alone.

**The version of stage C runs on the database of this one**: it started on it, read, answered, solved and deleted. Back on this version, what had been solved meanwhile was measured within 45 seconds, and the deleted conversation had left no measure that names it.

### 38.59 A time limit is not made with `AbortSignal.any`

The end-to-end suite on Linux failed at another place each time. `e2e/server-watch.mjs`, made for it and kept, showed why: the server stood still 31 times in a run, for 1 to 16 seconds and for longer each time, at work and not waiting for a disk, in no function of Inlet.

A profile named Node's own code. `AbortSignal.any([AbortSignal.timeout(ms), stopping])` puts each signal in a set that `stopping` holds until it is collected, and for each one collected Node walks over all that are left. `stopping` lives as long as the process, and every reading of a provider's queue made one. With 60,000 of them, of which those with a listener stay the longest, one collection holds the thread for 0.7 seconds on a fast machine.

`timeLimit` (`lib/time-limit.ts`) makes the same signal and lets go of `stopping` when its time is over: 60,000 leave nothing. A unit test refuses `AbortSignal.any` in the code of email. *Kept* where the other signal is of one request (`gone`), and ends with it. The release with Email has the fault as well; a deployment with one or two connections should make too few to notice, which was not measured.

## 39. Release 11: Newsletters and Campaigns

### 39.1 Every table of sendings, in a migration that only adds

**The schema is `0003_newsletters_and_campaigns.sql`**, by the rule of 38.1, which both releases came to. It was `0001` until Customer Support was merged first with a `0001` and a `0002` of its own; it was then
generated again after them, with a later date, and not renamed: the migrator applies only what is dated after the last applied one. The 78 statements are the same, in the same order. *Rejected*: another upgrade recognised by a hash (37.20), once for each release to come.

**A migration drops, renames and retypes nothing, and makes no column required**, so that the version before still starts and writes: `upgrade-to-email.test.ts` fills a database as Release 10 does, upgrades it, compares every row, and writes to it again with the
statements of Release 10; `upgrade-to-support.test.ts` does it from the version with Support. Going back is safe with no sending in progress only: the versions before do not know that one is paused.
The one exception, which `migrations.test.ts` allows, is an index that is not unique and is created again in the same file, as two of `0002` are: nothing asks for it by name, and nothing is refused without it.
Nor does a migration put a CHECK, a unique index or a primary key on a table that is there already: a row of a live server may break it, and the server would not start. The same test refuses it.

**A value added to an enum is not used in the same start.** Every pending file is applied in one transaction, where PostgreSQL refuses it. The kinds of `inlet_delivery_kind` are therefore in no default, check or index; the states of a sending are, their type being new.

What the tables leave to say:

- **A newsletter's list cannot be deleted alone**: the reference has no action, so PostgreSQL refuses it even to code that forgets to ask, Release 10's included. Delete the newsletter first, then its list. A database goes with both.
- **Custom events are the fifth large table**, without a foreign key, emptied by the removal worker. Nor to the contact: deleting a database would cascade through it by the contacts. What deletes a contact must therefore delete its events.
- **`email_audience` cascades** from its sending, and not from its contact, whose place stays and names nobody (39.9).
- **Who edited a sending last** is the pair `updated_by_…`, as on templates, whose revisions a sending follows.
- **The channel of a share is in its `placement`**: a column for it would be empty for every other count.
- Beyond the indexes of the reads, whatever a cascade or a `set null` looks up leads one, `notification_deliveries.email_activity_id` included, since activity goes row by row.

### 39.2 The rules of sendings, shared and pure

`@inlet/shared/email` holds `sendings.ts`, `statistics.ts`, `schedule.ts` and `newsletter.ts`, read by the server, MCP and the interface.

- **A plan is one of two forms**: `{steps, release, everyMinutes}`, or `{warmup: true, release, everyMinutes}`, whose waves are the domain's daily volumes, given to `planSteps`; after the last day the rest leaves at once. A step may have its own `release` (EM-612), read by `releaseOfWave`; `everyMinutes` is of the plan.
- **`plan: null` is read by `planOf` alone**: at once, with the first tenth above 2,000 people unless `skipFirstTenth`, and a plan whose first step is everyone left is read the same. `holdoutPercent: 0` is no holdout.
- **The test is a share of those not held out who can take part (39.4).** Every group is rounded to the nearest person and may be empty.
- **A patch is `sendingPatchSchema`**, the fields without their defaults, each replaced whole.
- **A reserved word as a title becomes `embed-issue`**; a title without a Latin letter takes the caller's fallback.
- What `segments.ts` called `instantOf` is now `instantOrDay`: `instantOf` reads a local time in a timezone.

### 39.3 Content of two versions, link parameters, and the message as a page

- **One content version holds both versions of a test**, under `a` and `b`. Only A must have the default language; what one version lacks is rendered from the other (`editionFor`), and pre-flight counts its readers. Whatever a sending adds enters the hash only when it is there, so what Release 10 froze keeps its ID, and `RENDERER_VERSION` stays 1: the same content gives the same bytes.
- **Parameters are added while a link is compiled**, so that a tracked link leads to the address with them and nothing is changed at sending. The links of the brand in the footer are not the content's and are left alone.
- **The token of `/e/w/` names an edition, not a message**: content version, version of the test, language and list. Everybody who received it has the same address, so a page passed on names nobody, and it outlives the message that retention deletes. *Rejected*: the token of the other links, which holds the contact and the hash of their address. A test has a content of its own, so its token names the message; once that is deleted the page answers `410`, since the link was right and will never work again.
- **A condition about the reader takes its `else` even when it is negated**: without a reader `attr.plan != "pro"` would hold, and show everybody what was written for some.
- **A recipient's own link goes with its label**, since "Unsubscribe" that leads nowhere is worse than nothing, and with it the lines of Inlet's footer that say why the message came and how to leave. The sender and the postal address stay. `renderForWeb` finds them in the compiled message: a mark put there by the compiler would change the hash of what is frozen.
- **The page is the message itself, not in the shell**: its HTML is a whole document. The header `sandbox`, without `allow-same-origin`, `allow-scripts` or `allow-forms`, gives it an origin of its own, and only images load. A message without HTML is shown in the shell of the other pages. Its links are the author's and not the tracked ones, so no reader of the page counts as a click.
- **A batch of tests in doubt during the upgrade is settled as one without a key.** The address of "view in browser" in a test changed, so rebuilt it has another hash (EM-224): its messages stay `unknown`, and nobody receives a test twice.

### 39.4 Who a sending is for: counted, drawn once, staged

- **`audienceSql` is the one condition**, read by the count and by the draw. What it names that is gone, or is another database's, refuses with its place in the draft (`audience.exclude.lists.1`). Lists are named by ID only: a key would lead to another list once the first is deleted (EM-037). A service campaign with a list is refused, since a list that did nothing would be read as one that narrows.
- **A list is its `subscribed` contacts**, included or excluded. Tags to include are "one of these". Of a service campaign, only those whose every subscription is `pending` are left out.
- **An earlier sending is excluded by `email_recipients`**, written with the acceptance and not when retention deletes the message. The contacts are held before the messages for it (`holdRecipients`), or an acceptance and a deletion would wait for each other. A sending that has not begun may be excluded, and excludes nobody yet; a segment rule about one is refused, because "received none" would hold for everyone. So is a rule that names a sending and a list it was not sent to. A service campaign, which has no list, counts in the rules that name it and in no other.
- **The draw is one statement**, so its shares are of exactly the people it holds. It therefore repeats the rounding of `groupSizes` in SQL, on integers; the test compares the two. *Rejected*: counting first, which may differ by who left in between; a temporary table.
- **The share of a test is of those who can take part** (EM-618): not held out, and reading a language both versions have. Readers of the others hold the version that exists and leave after the test (EM-617). A test that rounds to nobody is none: everybody gets A or the version their language has, and nobody waits for a winner.
- **A draw keeps nothing when its sending was changed meanwhile**: it holds the sending last, compares it with what it read, and throws `SendingChanged`. *Rejected*: holding it first, which would turn the order of locks round.
- **Somebody held out keeps their place and may be of the test**: when the next of the others in that draw is. `test_size` is therefore the last place of the test, not a number of messages. They have no version.
- **A wave of n people is turned into places by `waveEnd`**, from who is still there: the place before the next person who would receive something, so that those held out behind the last one start with that wave, and those behind everybody with the last wave. *Rejected*: a column with the rank among those not held out, which a deleted contact makes wrong.
- **Staging is one transaction for 1,000 places**, messages, counters and `staged_place` together. The values and the address are those of that moment; the edition and the version those of the draw. Who left since the draw has a message, which is skipped with its reason when it leaves (EM-054).
- **A list or a segment is in use while a sending is `scheduled`, `held`, `sending` or `paused`**, and so is a list that it leaves out, or that a rule or a segment of its audience names.

On the development machine at a load of 5, 100,000 recipients beside 204,000 contacts are counted in 0.1 s, drawn in 2.5 s and staged in 13.8 s. Two thirds of it is PostgreSQL, which keeps the indexes of `email_messages`. At a load of 20, from other work, staging took 22 s once and 38 s once: the budget of 30 s is that of a machine that is free.

### 39.5 Campaigns, and the life of a sending

- **`moveSending` is the only writer of `state`**: one `update` conditional on the states it leaves, which throws at a move EM-217 does not have. Whatever a hold or a pause left behind goes with it. Nothing else changes a state, so neither an event nor a report undoes a pause (EM-229).
- **An act has two halves.** Pre-flight and the count, which may take seconds, hold nothing. Then the email database is held (`no key update`, which the queue's `key share` does not wait for) against another act, a change of key sending and the deletion of a list, and the sending has to be the one that was checked: another revision or version is `stale_revision`.
- **Three things may be found at its time**: a check fails, the audience grew, or somebody changed it meanwhile. The last looks again. The number confirmed is compared with *who was drawn* too, whoever pressed Send, since a server that was down draws hours later. Nobody left to receive it is a failed check, `audience`.
- **`held_details`** has what was found, beside the reason: the checks that failed, or both numbers. **`paused_until`** ends a person's pause and never the guard's. Both are new columns of `0003`. The index of the sendings that are not over, which the queue and the runner read each second, takes the place of those by time and by next wave: they are few.
- **The runner keeps nothing in memory.** Each step reads the sending, does one thing on a condition and may be done again: start, draw, stage, release, queue 500 messages, end. The tests kill it at every transaction, before and after the commit.
- **A stopped sending is over when its last message is canceled**, `finished_at` until then being null. A message under way when the stop came may be sent back to the queue by the provider, and is canceled there.
- **A sending waits for its batches in doubt that will go again under their key**, since a repeat is an attempt left (EM-217, EM-224). It would otherwise end `stopped` within a second of a lost answer, and the repeat, which would tell, be refused.
- **What was typed beside a scheduled version becomes a draft of its own when that version leaves** (EM-472), named "(changes)", in the transaction that starts it. The sending then shows what it sends.
- **The queue passes over a sending by its ID**, as it passes over a paused domain, and `recordAttempt` reads it again `for share`: whichever comes second sees the other. A message whose sending is stopped or gone is canceled there. A hold for a wave, or for missing events, lets what was released go on; every other reason, one added later included, stops it.
- **The release of a wave wakes the lane** that had put its next look off beside a queue that is all held back. A look that began before the release does not put it off again.
- **Resuming asks for no number**: it was confirmed for the whole audience when it started (EM-151). It does ask whether the caller may send. So does a pause with an end, which makes it leave again.
- **Confirming one already drawn asks for the number of those who have not been sent theirs**; before the draw, for a new count.
- **What cannot be followed yet refuses by name**: a test, a goal, a plan of several waves, and with it the first tenth of more than 2,000 people.
- **Messages of a sending that is not over do not expire** (EM-140), however long it is paused: they alone say whom it reached, so without them one partly accepted would end `failed`, and could be sent again to the same people.
- **A stream is not moved from under what is scheduled, held or not staged yet with a sender its new connection has not verified** (EM-201), as for published templates.
- **`key` is made of the first name and kept**, since links that left carry it.
- **Deleting one that was sent** takes its row, waves and audience. Its messages stay in the log, and in the figures of the days they left.

*Rejected*: drawing in the request that sends, which would hold it for seconds with a large audience and would still need the runner after a crash; a `sending` state that means "about to be drawn", since `audience_size` says it; canceling the messages of a stop in its own transaction, a hundred thousand rows held at once.

### 39.6 Waves, the guard on a sending, follow-ups and retries

- **Wave n takes step n of the plan as it is when it leaves**, whatever sizes people chose before, and everyone left after the last step. So an edit applies to the next wave, and nothing has to be recomputed but `next_wave_at`.
- **The first wave obeys its step too**: by hand, nothing leaves until a person releases it. Leaving at once would be the one mistake that cannot be undone. Everybody "by hand" above 2,000 people is a first tenth and the rest, both by hand.
- **`next_wave_at` is written at the hand-over**, `everyMinutes` later, and at an edit of the plan. Null means that a person releases it, or that the last wave is not handed over. A wave is handed over when none of its messages is `queued` or `sending`; one asked to wait by the provider holds it, one of quiet hours does not.
- **What lets a wave leave is read twice**: without holding anything, each second, and again holding the sending. A release is conditional on `released_place`, so a person and the runner make one wave.
- **A person states the number, and `wave`, the wave they saw coming.** Both are required: a second press, or a request repeated because its answer was lost, would otherwise release the wave after.
- **`guard_since` begins the guard again**: after the guard's own pause, and after a hold for want of news. Not after a person's pause, which would forgive what bounced meanwhile. From then on it counts messages and not counters, and also what is asked of the news (80%): what a person has gone past is not asked again. The counts are kept in memory until a counter moves.
- **The guard is read before a release, between two batches of a wave, and while the next wave is on hold**, since what was released goes on. From a hold it goes to `paused` through `sending`, in one transaction, because EM-217 has no way from `held` to `paused`. `paused_figures` remembers a hold that a person had asked for (`waveHeld`), and resuming goes back to it: they answered the guard, and said nothing of the wave. When nothing is left to send the sending ends, and is not paused.
- **News** is a delivery, a bounce, or that the provider gave up: each proves that events arrive. The two hours count from the last message accepted, the hand-over or `guard_since`, whichever is latest, also when the next wave is due later. **Where none was accepted and some failed or are unknown, the next wave is held when its time comes**: nought of nought is not four fifths. While one of them is sent again, it waits for that. Where everybody was skipped it goes.
- **A source is named when its own share passes the limit.** By number alone, the largest mailbox provider would be blamed each time. A copy leaves out the imports when half of the bounces came from them, and else the domains as well: `audience.exclude` gained `imports` and `domains`, so the choice is seen and can be edited.
- **`excludeCause` is a choice of the follow-up**, not a copy of the whole campaign, which would write twice to those already reached. It reads the pauses in the activity: the columns are cleared by the stop.
- **A follow-up is a condition, not a list of people**: `follows_id` and `follows_what`, read by `audienceSql` at each count and at the draw. Whoever another follow-up of the same first one was *drawn* for is left out, whatever became of their message, and the draws of one family take one lock. The sending asked about is not among them, since it may be drawn, held and updated. Whoever the first one's provider accepted and gave up on is told by the message, not by `email_recipients`: they are of `not_received`, or of `not_released` when they were sent again and then stopped. Further up a chain the same holds, by the state of the message there; once that has expired only the recipient is known, and counts as reached. Whoever was drawn for any of them is not somebody who joined since. So no two write to the same person, and a copy of a follow-up is one too. `audienceSql` asks every caller for it: forgotten, a follow-up would be for the whole list.
- **An event moves a `canceled` or `skipped` message that had been attempted before** to what it proves. One refused or given up, sent again and stopped, may turn out to have arrived the first time: without it, a follow-up would write to that person.
- **What it follows must be over**, its last messages canceled. A failed one is made a draft again instead, unless an event proved that it reached somebody. **A family is deleted together**, once none of it is under way: each member alone says whom it reached, and the lock and the exclusions go through all of them. So one that left is not deleted alone, and an orphan, which should not exist, is for nobody.
- **A retry keeps one attempt on the message**, or an event that proves the first one arrived would be ignored while it waits. It starts a new day of attempts.
- **An `unknown` message sent again keeps its doubt** (`repeated_at`): stopped or refused before it leaves, it is `unknown` again and not "canceled". One whose batch will go again under its key is left to it.
- **`hasLeft` reads `email_recipients`**, which outlives the messages.

*Rejected*: holding a plan at once when the first bounce comes, which EM-260's minimums exist to avoid; a table of the people of a follow-up, written when it is created, which would be stale at the send; refusing a release while the last wave still leaves, since one message put off by a server would hold a person for a day.

### 39.7 Tests of two versions

- **The winner is a column of the sending, and a message gets it as its wave leaves** (`queueWave`), in the batch that puts it in the queue. A choice writes one row whatever the audience, so no crash finds it half done, and no wave has to wait until everybody has their version. *Rejected*: writing the version of each message at the choice, a hundred thousand rows with their counters while a person waits, or in batches with a state of their own between the choice and the next wave.
- **`nextWave` says that it `waits`**, and everything that releases asks it: the runner, a person, the page. While somebody after the test has no version (`variant is null`), nobody after the test leaves, those of another language included, so that the plan goes on from one place. Asked each time and not kept: a test of everybody who can take part, or one whose others were all deleted, waits for nothing.
- **A wave ends where the test does**, winner or not. The figures of the test are those of its waves, whatever leaves later. A step cut short there is not made up for: the next wave takes the next step.
- **A person chooses once all of the test was released**, not before: the rest of the test would leave after the choice and be counted in it. A choice made after the end, or of a test that nobody waited for, is kept for the report. It never changes, since some have received it.
- **A choice releases nothing by itself.** `next_wave_at` is written anew: the interval of the plan since the last wave of the test left. It has often passed, and the wave then leaves at once, if the guard, the news, a hold and a pause let it.
- **A rule counts from the last message of the test to leave**, in all of its waves: one asleep in the first may leave after the second. While one is still in the queue it does not decide.
- **It does not decide while the sending is paused**, nor on news that are still coming: less than 80% heard of, for two hours at most (EM-262). Then a plan that goes on by itself is held as elsewhere: the rule decides if the news come after all, or once somebody confirms it, or a person chooses. Where a person releases each wave nothing is held for silence, so the rule decides on what there is, most often that it cannot tell.
- **A rule by goal compares those delivered** by their message, as the page shows it, and one by clicks the counters `trackedClicked` of `trackedDelivered`. The counts by goal are kept with the figures of the goal, since the messages expire.
- **`difference` is B minus A**, so that a gain of what was tried is positive.
- **Pre-flight expects of a test the share of people tracked individually that those who can take part have**, in the language of both versions and without the holdout. It looks at it again at the time of the sending, and not once people are drawn.
- **A follow-up sends the version that won, and A when none was chosen**: A is the campaign as written. With the languages that only the other version has, whose readers receive that one in the test too. A winner that differs by its sender name needs a place for it: a draft has `senderName`, which anyone may write.
- **The time between two waves counts from the last message of the first to leave**, not from its hand-over alone: a wave asleep is handed over in the evening, and by morning the interval would be past, the next one leaving as soon as a few were heard of. By the attempt and not by `accepted_at`, which a late event may write. Failed messages sent again move it too. `next_wave_at` is a first look, moved when it comes and somebody left later. Where it is null, the runner asks the hand-over: what the next wave waited for may end without an act, as when everybody who waited for the winner is deleted, and nobody would write it.

### 39.8 The frequency cap and quiet hours

- **The people are held first, then counted.** `overCap` takes the contacts of a claim `for no key update`, in the order of their IDs and before the sending, the connection and the messages, and counts in a statement of its own. The second of two sendings waits, and finds what the first recorded. Two messages of one person in one claim are not attempted together: the other goes back to the queue, since the first may yet be put off by the night, a warm-up or a quota.
- **A message counts at its last attempt**, which is the one that was taken: the first may have been put off by a server, and the sending paused for ten days since. One that a restored backup left `unknown` before any attempt counts from then (`state_at`), and the index is by the first of the two that there is (`0003` was made again, no server having it). It counts in every state that may have left: `sending` with a batch, `accepted`, `delivered`, `bounced`, `unknown`, and whatever has `repeated_at`, sent again after nobody knew. One that was put off and then canceled or skipped does not. Nor does one through the test connection, where nobody received anything (EM-202).
- **The window is a number of days to the second**, not of calendar days, which would let two messages through around midnight.
- **Whoever is over the cap is drawn**, and skipped at the attempt, so that a cap that frees them before their turn lets them receive it. Three numbers follow. *Confirmed*: who the cap leaves. *Compared at the draw*: those drawn whom the cap leaves at that moment, so like with like. *The most that can be sent to*: the number confirmed and its tolerance (EM-151). Of those over the cap at the draw, as many as this leaves room for, by their places, may still be freed; the others are marked `email_audience.capped`, and are skipped whatever the cap says by then, for a follow-up. So a sending is held only when the audience did grow, a confirmation settles it, and it never reaches more people than was agreed. *Rejected*: comparing everybody drawn, which holds each time more than ten people are over the cap, and again after each confirmation; holding at each wave when the cap has freed too many, which asks a person about something that a mark settles; not drawing them.
- **The holdout is drawn apart among those over the cap and the others**, in the same share, so that the number confirmed is exact and not an estimate.
- **For a time to come, the cap is asked about that time**, with the messages known now. Otherwise nobody could schedule for Monday what this week's cap refuses, which is what EM-622 offers, and every scheduled campaign would be held as grown. Pre-flight takes `at`.
- **An exemption is of one sending.** `copyOf` leaves it out, for a duplicate, a follow-up and "(changes)" alike: a Creator would otherwise copy an exempt campaign, change every word, and send it. For the same reason it goes when anybody but a signed-in Admin changes the content, the test, the audience or the list of the exempt one itself. A version that is scheduled keeps it until it is updated.
- **Stricter, for a key**: no more messages in no fewer days; a night that holds every minute of the present one; or either switched on. One message in one day is not stricter than four in ten. Nor does a key change the timezone of the email database while quiet hours are on, since the night moves with it.
- **Quiet hours are asked last, by the clock of that moment**, and written as `not_before` with a reason. They are minutes, on the clocks of the contact or else of the email database. What waits keeps its end when the setting changes, and is judged again then, by the cap too.
- **A plan does not go on by itself while nothing was accepted and somebody waits for the morning.** EM-612 sets those who wait apart, so with everybody asleep each wave was handed over at once, and all left together at 8:00, before the guard had heard of one. Once anybody was reached, their news decides, and the others do not hold the plan.
- **Messages are kept for as long as the cap looks back, by the calendar**: it deletes by months, of which two may be 59 days.
- **A message nobody knew of, that the cap kept from going again**, is `unknown` with the reason `frequency_cap`: it may have arrived, so it is not "skipped".
- **A welcome message waits for the morning and does not count.** It is marketing and not among what EM-623 leaves out, so the night is for it; EM-620 counts campaigns, flow steps and issues only.
- **A batch in doubt, fifteen minutes on, waits for the morning as well**, while its key lasts (EM-224, EM-228). Its messages are not asked about the cap again: they count since their first attempt.
- **A contact that is deleted takes their count along**, since a message forgets whose it was. Added again, they start from none.

**`email-schema.test.ts` failed now and then because PostgreSQL plans by its last look at a table.** Those figures outlive the rows, and a vacuum that passed between two tests changed them, or removed the pages that made another plan dear. On nothing two plans cost the same. Each question is now asked in a transaction that truncates every table and forgets their statistics, which also keeps a vacuum out, and is undone.

### 39.9 Custom events, goals and holdouts

- **The two readings are two columns, each with a start of its own.** `email_messages.goal_reached_at` counts from the acceptance and answers "after"; `email_audience.goal_reached_at` from the release of the wave, held out or not, and answers "because of". A message that waited a night starts later than its wave, so one may hold and the other not.
- **An event counts by its own time, and the earliest one wins**, whatever the order they are told in: one reported late moves the time back. The very moment of the start is not after it; the end of the window is within it.
- **It is looked at from both sides**, since either may come last. An event is compared with the messages accepted and the places started; an acceptance (`writeMessages`, the one way in) and the start of a wave (`queueWave`) read the events there are. So one told while a message was `unknown` counts when a delivery proves it had left. Whoever reports holds the contact,
  which an acceptance, a draw and a staging hold too, and then the row of the audience, which a wave writes: one of the two always sees the other. *Rejected*: recomputing each open goal every few minutes, which reads every event again and leaves the page late.
- **`goal_until` is the last release and the window**, written with each wave. Figures are kept a day later (`freezeGoals`), once the sending is over: backends report in the night. Where a message was accepted long after its wave, by a night, a quota or a warm-up, `goal_until` is first moved to the end of its window. What is told later, or accepted later, counts no more.
- **Figures are kept in one transaction that holds the sending**, and whoever writes a result past `goal_until` (an event, an acceptance) holds it too: it is in the figures, or finds that they are kept and writes nothing. Before that time nobody holds it, or a campaign on its way would wait for each of its events. One sending that fails does not stop the others.
- **The comparison takes the places that have started**, of both groups: a sending on its way, or stopped, would else count people whose time never began. Those over the cap and those whose message bounced are in it, since each group was drawn in the same share of them.
- **The row of the audience outlives its contact and names nobody.** Only treated people bounce or complain, so deleting those who did, during the window, would take from one group those who were less likely to reach the goal, and show an effect of a message that had none. `email_audience.contact_id` therefore has no foreign key, and `removeContact` (a deletion, one of many, an erasure) puts
  `gone_` and a random UUID in its place, not made from the contact. The place, the group and the times stay. A wave, a percentage and the number to confirm are of those still there (`stillThere`), as before. The reference also kept a draw from naming somebody deleted at that moment; the lock on the contact does, which both take. *Rejected*: a small table of what those who left had counted for, a second place to read in each of these
  questions and to move along with each wave.
- **The share is of those delivered on both of its sides.** Somebody whose message bounced and who did it all the same is in `reached` and not in the share, which could pass 100% otherwise.
- **Messages of an open goal do not expire**, and a retention shorter than the window of one is refused. The refusal alone does not hold: an operator may narrow the bounds, and a goal may begin after the setting.
- **The same event ID with other data is a repetition**, and is found before the time is judged or the contact is looked for: nobody is created for it, and one recorded long ago is not "too old". Two at the same moment are told apart by the unique index, and the second runs again. *Rejected*: refusing other data, as an `Idempotency-Key` does: the ID names what happened, and a backend that adds a parameter in a new version would be refused for ever.
- **A time more than five minutes ahead is refused, and one within them is now.** One older than custom events are kept is refused too. They are deleted by when they were reported, so that all are kept as long.
- **Events have the limits of messages and a count of their own**: a busy backend would otherwise hold up its own receipts. It is of the credential, over every email database.
- **A parameter compares as a segment does** (EM-062): whatever the case, a number with a number only, and one that is missing is only "not equal".
- **The parameters listed for a name stop at 100.** Keys made of data would grow the row with each event. The events keep theirs.
- **`not_performed` with `times`** holds for those who did it fewer times, none included.
- **Nothing is said when a goal names an event never reported**: it is often set before the backend sends the first one.

### 39.10 The linked analytics database, and goals on product events

- **An event is marked as it is written**, `false` while the database is linked, so linking copies from then on. EM-108 copies what PostgreSQL still holds when the *event store* is enabled; EM-106 says nothing of a new link, and a funnel that begins in the past would lack whoever's events had expired.
- **The copy goes through the ingest, five hundred events at a time, and marks what it answered.** The event keeps its ID, and its time is the email event's, so a repetition is a duplicate. `event_name_rate` alone is not for good: that email database is tried again five minutes later, and the others go on. Refusals are counted by code in a table (`email_analytics_refusals`),
  since a counter on the row of the email database would have the copy and a deletion of that database wait for each other.
- **Nobody is held and no transaction is open while the event store is asked.** A batch is written down in `email_analytics_copies` and committed, then asked, then marked and deleted from there. *Rejected*: holding the contacts until the answer, which made an unsubscribe, a one-click POST, a bounce and an erasure wait for ClickHouse while the queue could still
  write to that person, and kept one of ten connections. What the lock gave comes from the batch being written down:
  - **An answer that is lost, or a crash**, finds the batch, which is asked again as it was: under the user IDs of the first time, or a contact whose ID changed meanwhile would have the event twice. Whoever has gone, withdrew or was erased is not asked for again.
  - **An erasure marks the rows of its user ID.** It comes before a batch is written down, and the contact is gone, or after it, and finds it: both hold the contact for that instant. What arrives of a marked row gets a pending erasure of its own. Where the answer was lost it gets one at once, and another ten minutes after it was last asked, when nothing can arrive any more. It is limited to the events
    that carry this email database (`analytics_pending_erasures.credential_id`), so what the same ID sent to the product after the erasure stays (AN-184).
  - **A removal of clicks is over when it finds none, ten minutes have passed since it was asked for** (the settling time of the other copy, `SETTLED_MS`), **and no batch begun before it is on its way.** A withdrawal and a change of user ID queue theirs in their own transaction, and it goes by the time of the click, so the batch has nothing to add.
- **The event carries the ID of the email database as its credential.** Its clicks are then found again without another parameter in people's funnels, beside those of a second email database linked to the same one.
- **Clicks are deleted by the time of the click, not of its arrival**: one that was on its way at the withdrawal arrives after it. What is stored of the person to delete is their server installation in that database, and no user ID, neither in PostgreSQL nor in the text of ClickHouse's mutations. The first click that cohorts read is deleted and derived again from what stays.
- **"Once a day" is of each analytics database**, so that one that keeps failing holds back no other. It begins when the oldest withdrawal is twenty hours old, so that none is older than a day. A link that is taken away does not wait. The files forget the rows when they are next merged: AN-049 does not ask for the bound of an erasure.
- **A user ID that changes takes its clicks along.** Under the old ID no later withdrawal would find them.
- **An unsubscribe that is undone stays in the analytics database.** It happened; only clicks are promised to leave.
- **Who takes part in a goal on a product event is decided when their wave leaves**, for both groups: `email_audience.known_by_user_id`. *Rejected*: by the user ID they have at each reading. A message that makes people open an account would give them an ID, and count them in one group only.
- **Each hour everybody is asked again**, since an SDK sends late, and an earlier event wins. Ten thousand people a query, in one slot of the analytics queries under a name of its own: never the slot kept for people, and given back between two. Somebody who waits goes first.
- **The value of a parameter is judged by `reachesGoal`**, not in ClickHouse: the query answers the first event for each value. Analytics keeps values as text, so it is read as the goal writes its own: a number for a number.
- **A goal is over once it was read a day after its last window.** Until then it stays open, whatever the date.
- **A link is the one a sending began with if it is older than the sending.** Taken away and made again it is another, since nobody knows what was missed, and the goal ends with the figures it has.
- **One way is left by which an event of somebody erased may come back**: an insert was given up, the same batch was tried again and accepted, the person was erased, that erasure ended, and only then ClickHouse finished the first insert. The batch is over, so nothing looks for it. It takes an insert that hangs for longer than an erasure, within ten minutes, and brings a user ID and no address. Another erasure of the same user ID removes it. *Rejected*: keeping every batch for ten minutes more, which keeps the user IDs of everybody for the sake of this.


### 39.11 Newsletters and their issues

- **An issue holds nothing its newsletter gives it.** Its draft names no list, sender or brand; `withNewsletter` adds those of now wherever it is shown, checked, counted or frozen, and the version keeps them, with three choices beside them: the default language, the cap and the quiet hours. So a change of the newsletter reaches every draft at once, and nothing that is
  scheduled or under way, which says `updateAvailable`. The cap and the night were read from the newsletter at the draw and at each attempt (39.8), and would have changed what was already on its way. *Rejected*: copying the sender and the brand into each draft, which are then wrong in all of them after a change; an issue with a sender or a brand of its own, which neither EM-470 nor EM-474 gives it.
- **What an issue takes is compared again as it is frozen.** It is no part of the issue's revision, so an act that counted under one newsletter and would freeze another is refused.
- **The names of the list are kept in the version**, in every language, for a campaign as for an issue: the footer and `{{list_name}}` show them. They were read as each batch was staged, so a rename reached what was scheduled, and one sending could leave under two names. `updateAvailable` says that there is another.
- **A key switches a newsletter's cap and quiet hours on, and never off**, as it does those of the email database. A Creator does both, since EM-474 gives the choice to the newsletter.
- **An issue leaves by the clocks of its newsletter alone.** `schedule` fills in the timezone, and refuses another: a page that still shows the former one says so, instead of being off by some hours. The instant is kept, so a later change of the timezone moves nothing.
- **"Sent" in EM-466 begins with the first message accepted**, whatever becomes of the rest. A plan may last days, and a reader of its first wave who passes the address on would send people to a 404; one that was stopped has readers as well. It is read from `email_recipients`, which outlives the messages. The test connection writes none, so there the page waits for the end.
- **The page shows what was sent, unless somebody corrected it since the sending began.** What was published on the web before that is what nobody received, so it gives way. No act has to write it: `pageOf` compares the two times. A correction made between the start and the first message begins with what is sent.
- **`public` and the address are of the page, not of the message.** They are saved in any state and are never "changes not in the scheduled version": an issue made private an hour before its time would else be public at its time. The address stays once it was published or a wave was released, private or deleted since or not, since readers may hold it. It is free again when the issue itself is deleted, with its report: that takes an Admin and a second request, and keeping the addresses of what is gone would take a table of its own.
- **Once a sending has ended before anything left, a correction begins again with what the page shows.** While it was under way it began with what was being sent; nobody will receive that any more.
- **A follow-up has no page and no address**, nor has a copy of one. Its readers open the page of the issue it follows.
- **A correction belongs to the revision of the issue.** Of two people who correct a page, the second is refused.
- **What is published on the web has to compile, in each complete edition, and no more.** The checks of a message ask for a way to leave and a postal address, which a page has no use for.
- **Deleting an issue that was sent, and its report, are two requests**, the second with `report=true`. The same request sent again after a lost answer would otherwise delete the report. What was deleted from the archive is among the archived, keeps its address, and is not brought back: duplicate it.
- **Addresses of newsletters are chosen one at a time in the deployment**, under an advisory lock taken after the email database: two databases share them. A former address of somebody is given to who asks for it by name, as EM-460 says, and never proposed.
- **The list of a newsletter has its name, its description and its sender**, written with it and refused on the list. A confirmation and an issue would otherwise come from two senders.
- **A language to choose is not asked for when a newsletter is created.** EM-460 names what is on and what is off, and not this one; with one language there is nothing to choose.
- **A newsletter has no "same save sent again".** Its row does not say who saved last, and its settings are not saved as one types.

### 39.12 Welcome messages, and what a key may cause

- **That somebody was welcomed is a table of its own, `email_welcomed`**, a contact and a list. The subscription goes when a team takes somebody off, the message with retention. It goes with the contact, so one deleted and added again is another person. It is written with the message, held or not, and not for one that was refused as it was made. *Rejected*: the
  consent records, which outlive both and say who had been subscribed before, but not whether they had a welcome: whoever left before it was switched on, and comes back, never had one; `email_recipients`, whose rows say that something was received.
- **Whoever changes address is no newcomer.** A list with double opt-in asks the new address, and confirming would else welcome a customer of three years. Moving the address marks the lists they were on.
- **A list joined through "Also subscribe to" sends its own welcome.** EM-465 sends one when a subscription becomes `subscribed` and names its exceptions, an import, a batch and a bulk action. EM-036 makes these real subscriptions, whose reader expects each. Each is switched on by the team.
- **A welcome is written at the end of the transaction** (`atTheEnd`), once the call has settled what the contact is. The count of EM-153 is then taken after the confirmations have moved their counters, and before those of the welcome: in the middle, two calls would wait for each other.
- **A message that cannot be made keeps nobody from joining.** A sender may lose its postal address after the message was switched on. The person is subscribed, the log of the server says why, and the page of the message is not `sendable`. It is asked when somebody switches it on or publishes it, and refused then.
- **A key may write the draft of a welcome message**, as EM-150 and the matrix of 7.2 say; it changes nothing that anybody receives. Publishing and switching on ask for key sending, and are read again in the transaction. Switching off is stricter, so a key may.
- **People are counted by the hash of their address over all keys, in the last 60 minutes and the last 24 hours**, not by a day of UTC as EM-079's: 500 before midnight and 500 after would be a thousand in an hour. The rows of two days are kept already. One email database at a time counts (an advisory lock), so forty calls at the same instant are as many as one after the other.
- **`askAgain` by a key counts toward EM-153 too**, as EM-032 says, beside EM-079, which holds every confirmation. EM-153 names confirmations as outside it: those of customers who join, which remain so.
- **What waits is `pending` with `wait_reason` `automatic_held`**, found by a partial index. Released, a message is asked at once whether it may still go, so the number to confirm is the number queued, and it is asked again at the attempt.
- **Two numbers, `recipients` and `people`**: who would receive one, to release; everybody they are for, to drop.
- **They wait without an end**: EM-153 has a person release or drop them, and nothing else. *Rejected*: dropping them after seven days, as was first built, which decides for that person. So whatever cleans up leaves them: a `pending` subscription does not expire while its question waits, and its 30 days, the seven of its link, and the 30 of EM-032 begin when it is released.
- **A question that waits counts for nothing toward EM-035's limits.** It may never leave, and would silence the person who asks for themselves. There is one at a time for a contact, whatever the list; the next that may leave takes its place (`asked_again`). A key that asks about a second list meanwhile is told of none that waits, since none was written: *rejected*, one for each contact and list, of which a release would send several at once, against EM-035's one an hour. Released, it is looked at again: one whose person came back, was taken off, or whose list is gone, is canceled (`not_waiting`) and is not in the number.
- **Told once** is an incident that opens with the first message held and is closed without a word when none waits. Its closing is a transaction of its own, which waits for whoever is holding another.
- **Turning key sending off runs in its own transaction**: every `scheduled`, `sending` or `paused` sending that a key started last, with something left to leave, becomes `held` with `key_sending_off`, and so does one whose next wave was on hold, since what was released went on. One held for a reason that lets nothing leave keeps that reason, which its reader needs.
  - **A pause is not enough**: one with an end would go on by itself.
  - **`held_details` keeps what it was**, a wave on hold, a pause of the guard or a want of news, so that confirming puts the first back, and has the guard judge what comes after.
  - **One held before its time goes back to `scheduled`** when it is confirmed. EM-217's "it leaves at once" is of one held at its time.
  - **Only a person lets it go on**, even once key sending is on again: the Admin who switched it off wanted somebody to look. A key does not make a draft of it either, which it could then send. It may stop it.
  - **Whose a sending is** is written by who sends, schedules, moves, updates, confirms, resumes, releases or chooses a version. Another plan, an end to a pause and failures sent again make it a key's when a key does them, on one that a person began too, and leave it as it is when a person does: who sends four failures again has not looked at the rest, and the rest of a key's would escape the switch. A key that pauses it, holds it or tightens its guard, or sends back the end of a pause as it was, does not take it over.
  - **The switch waits for the calls that read it on.** They share a lock (`pg_advisory_xact_lock_shared`) from that reading to their commit, and it takes the lock alone: their messages are then there to be held, and those that come after read it off. They do not wait for one another, and a call that causes no automatic message takes none.
- **Welcome messages that a key asked for and that still wait to leave go back to `pending`**, a move EM-220 did not have. A key with key sending on may welcome ten thousand people in the evening, whom the night holds until eight: an Admin who switches it off at eleven means those first. Which of them it caused one at a time is not recorded, so those wait as well. An import of a key that is still running holds what it would send from then on.
- **A write to many contacts asks for `sendWelcome` with a number of its own**, of people, the lists that each list brings included. It goes with a stated consent; those who are asked to confirm are welcomed once they have, and would be counted twice otherwise.

### 39.13 The subscribe page

- **A private list has no subscribe page.** The page, the embed and the form answer the 404 of a newsletter that does not exist, as they do when the page is switched off. EM-030 has private lists joined by the team or a key alone.
- **The answer leaves on a beat of 400 ms.** The work is done first, and takes 1 to 60 ms: a suppressed address writes nothing, a new one a contact and a message. The answer then waits for the next whole beat. *Rejected*: answering first and working afterwards, which loses a subscription when the server stops.
  The wait for a place and the work are rounded up each by itself, so that a wait of 390 ms does not show whether the work took 5 or 50.
- **What goes wrong for one address is written in the server's log, and not on the page**: a sender without a verified address, or an email database that is full, stops a new address and not a known one, so an error would tell the two apart. So is any other failure of one write, after the same time. A failure of the server itself, no connection, no resources, stopping or read only, is the same for whoever asks, so the page then says that nothing was changed.
- **Three forms are written at once, and forty may wait**, before a connection is taken. The process has ten connections, and a form that waits for a contact held one: twelve forms for one address stopped every other page. Past forty, everybody is asked to try again, before the address is looked at. A lock is waited for 300 ms, less than a beat: a longer wait would show in the answer that somebody is writing this address.
- **What met a lock is written after the answer**, 1, 5 and 20 seconds later, one for an address and a list, a hundred in all, in the memory of the process and in a place only when one is free. *Rejected*: a table of sign-ups to do, whose rows would hold addresses for the sake of half a minute.
- **A form proves nothing of who filled it.** A name and a language are written on the contact it creates and on no other: they would otherwise put a stranger's words in the messages of a customer.
- **Consent to tracking is a tick of the person's own.** The words of the box go with the confirmation (`email_confirmations.tracking_wording`), and its page shows them beside a box that is empty again. Only that tick is recorded, and only it ends a refusal (EM-032), one made since the form included. Without double opt-in the form is believed for a contact it creates, and for no other. *Rejected*: agreeing by the button that confirms,
  which bundles two consents, the second perhaps a stranger's tick; writing it with the form, by which anybody could agree for anybody.
- **A first name that holds a web address is left out, without a word**: a form that writes to any address would carry advertisements in the greeting.
- **A box ticked beside words that were changed since is not counted.** The form carries a fingerprint of the words shown, not the words. A plain form of another site has none, so it cannot carry the box: Inlet does not know what stood beside it, and keeps no wording for its subscriptions either. The confirmation then has the wording of its own page.
- **"You are already subscribed" is a kind of message, `already_subscribed`**, of the service stream, under the ID of the list. As `transactional` it would have been a template without a name in the reports and could have been sent again by hand; as `confirmation` it would have counted toward EM-035. The value was added to `0003`, which is on no server yet.
- **A former address takes the form as it is**, and redirects a page with `302`. A redirect of the form would depend on each browser to send it again, and a permanent one would outlive the day another newsletter takes the address.
- **Limited by address behind a named proxy, else by newsletter**, before anything is read, at the ceiling of the platform, 1,000 a minute. Without a name, everybody comes from the proxy, and a limit of ten would be ten for all.
- **The number of readers is a minute old at most**, counted once for everybody who asks meanwhile, and is not shown at zero.
- **The frame is as tall as its content is laid out**, not as `scrollHeight` says, which never shrinks below the frame: the answer is shorter than the form.
- **The latest issues are titles without a link** until the reader is there (Task 14). In another language than the default one, the title is the subject of that edition, unless it holds a tag.

### 39.14 Issues on the web, and figures that count no visitor

- **Who may see an issue is asked in `issues.ts` alone**: anybody, by what is switched on and what is public; a member, any issue that was not deleted; the holder of a message, by its own link, whatever is switched off. The feed goes on with the reader off, since it holds whole issues, and then has no link to them.
- **An article is the body compiled anew, without the layout and the footer.** With the brand of now (EM-453), and without asking whether an attribute or a list it names still exists: deleting one would else unpublish old issues. Its first headings are second ones, under the title of the page.
- **HTML is read by the tokenizer of parse5, never by a pattern.** The former one found an anchor in an attribute. One pass, with a bound on depth: a parser that builds a tree takes minutes over 100,000 open elements.
- **What is hidden ends where HTML ends it**: at a sibling or at the end of its parent for a paragraph, an item or a cell without an end tag, and later for a bold word, which goes on in the next paragraph. Where the rules leave a doubt it stays hidden. A test compares twenty thousand broken documents with what a browser builds: nothing hidden may show. `colgroup`, `col` and `caption` are among its tags since a `colgroup` that ended nothing let hidden words show.
- **A document of the team's own is shown without its layout.** *Rejected*: a frame, which cannot size itself without a script, has no middle for a card, and holds text that no search engine reads as the page's.
- **Styles on elements are allowed on this page alone** (`style-src-attr`), since blocks are written with them for mail clients. Those of a team's document are dropped, and those of a raw HTML block were checked. No script runs but the one named by its hash.
- **Cards and buttons lead to the subscribe page**, and do not hold a form: what the form asks, and the words a consent record keeps, stay in one place. The address says what led there, and the form carries it on.
- **`public, no-cache` with an `ETag`.** Each visit asks again, so a correction or a withdrawal shows at once, and a view is counted without a script. *Rejected*: some minutes in a cache, during which a private issue is still read.
- **One canonical address for each edition**: the slug the newsletter has now, on the link domain in use, whichever address or host was opened; the default language without a parameter. A change of either changes it everywhere at once, and the former slug redirects. **An item of the feed is `{issue ID}:{language}`**, which no such change touches.
- **An issue needs no redirect of its own.** Its address cannot change once it was published or a wave was released (39.11), so no reader ever holds a former one. That of its newsletter redirects with everything under it, to what whoever asks may open, and is otherwise the same 404.
- **The sharing image is put together from parts**: coloured rectangles as SVG, the logo from the media library by its key, and the words by the text renderer of `sharp`, escaped. The plan had the words in the SVG, which breaks no line and does not know where one in Arabic begins. Nothing in it can name a file or an address. Two are drawn at once and twenty wait; 200 are kept, by the hash of what they show.
- **A finished feed is kept**, by a fingerprint of its issues that PostgreSQL makes, with the newsletter, the brand and the addresses: 25 long issues take a second to make. The issues and the fingerprint are read as of one instant, or a feed could be kept as what it was before. Some 50 MB in all. *Rejected*: a limit for the whole newsletter, which the readers of a popular one would meet.
- **Presses are taken from the page itself**: a request that a browser says comes from another site is answered and not counted.
- **A referrer is `ref`, or the host alone**, never an address of a network, and at most 2,000 lines a day for a newsletter name one; the others are `other`. Without this, anybody could fill the table by inventing them.
- **A conversion is noted where a subscription begins**, by the placement of its proof, once it is committed: at once, when it is confirmed, or at a later try. The issue goes with the confirmation (`email_confirmations.issue_id`, added to `0003`), and the referrer does not: it would be kept beside a person.
- **Figures are kept in memory for two seconds**, as clicks are: nothing of an address is in the time of an answer, and a crash loses those two seconds.

### 39.15 What a sending did, and what a backup brings back

- **Issues and campaigns are held as the hold begins**, in the transaction that holds the database, and not at its release. No worker runs before, and what somebody asks for since the restart is told from what the backup held. One that was held already is held again for this, or its former answer would let it go.
- **What came with the backup is known by its time**: created before `hold_since`. For good, only a person sends such a message again or follows it up, whoever tried it since. *Rejected*: the reason of the message alone, which a new try replaces.
- **A restored sending waits as long as it takes.** Others go back to a draft after seven days; this one may have left, and a draft would hide it.
- **It had left, in part**: nobody can tell to whom, so nobody is written to. Everybody becomes `unknown`, and a person may follow up on those. It had not: only a message without a trace of a try goes back to waiting.
- **The answer is written before its work**, in one conditional change of the sending, and stands until the work is done: the other answer is refused, after a crash too. To change one's mind there is to stop it. *Rejected*: a lock for the time of the work, which a crash lets go halfway. Another restore takes the answer back, since it was about the backup before.
- **One that had left began at its time**, and at the latest when this server started on the backup. It is written with the answer: a follow-up asks when it began, also of one that is stopped before the work is done. **An act that is refused answers nothing**: a draft or another time is refused before the answer is written, when a message has left.
- **A key cannot stop it and follow it up instead.** A follow-up of what had begun before the restore is a person's, for those who joined since too: another may have been sent since the backup. They confirm that some may receive it twice when nobody answered, which the activity tells. Duplicating it stays allowed to a key, as writing the same campaign anew is.
- **One place tells what a sending did** (`sendingMoved`): the entry, the incident, the webhook, in the transaction of the move. Two workers tell it once because one of them moves it. Each pause is told at once, without the settling time of connections: a paused campaign is waiting for somebody already.
- **What a person did is not told in Slack** when they paused, stopped or unscheduled, since they know; a wave they held is, as others wait for it. Webhooks tell all of it, for programs.
- **The end is told as the last message is accepted**, so its figures say "so far". *Rejected*: waiting a day for the deliveries, when nobody looks any more.
- **A report is of the whole life of the sending**, and goes with its row. The days of the Overview and the score keep what it did.
- **Clicks in total have no wave, no recipient domain and no version of the test** once the rest received the winner: to tell them apart would need a record by person, which is what somebody who refused tracking refused. Those tracked individually are told everywhere.
- **The report counts from the counters.** Three things read messages: a goal until its figures are kept, a comparison with those held out, and a test. With a million messages the report takes 0.3 s while the goal is open and 7 ms afterwards; the list, the calendar and a page of the people take 1 to 13 ms.
- **The calendar has every wave that left on another day than the start**, says when it is cut at 2,000 sendings, and **compares lists**, and not people: two segments that overlap are not marked. To know would mean to compute each audience for each month shown.
- **The export of a sending's people says `received` once the message is past its retention**, and nothing more, for that is all that is kept.
- **An erasure takes a person out of the names, rules and goal values of sendings**, in the draft and in what was frozen, and leaves the content: what was sent is what was sent. It and retention now take their locks in the order of everybody else, contacts and sendings before messages; both had it the other way round and could stop a sending by a deadlock.

### 39.16 Newsletters and campaigns for agents

- **A save never makes anything leave**, so an agent's client need not ask before each draft. The API takes another plan for a campaign under way in the same request as its name; over MCP that plan goes through `update_scheduled_email_sending`, which is destructive and demands the number still to receive it, and the end of a pause through `resume_email_sending`. *Rejected*: marking the saves destructive, which makes the warning worthless.
- **Only the destructive tool switches a welcome message on** (`publish_email_list_message`, `switchOn`), as EM-150 counts it among the sendings to many. `save_email_list` switches it off.
- **The answer to a refused number tells the agent to show it to a person.** The message of the API gives the number to repeat, which is right for a program and too good an invitation for an agent. No tool can know that somebody agreed: it says so, demands the number, and never supplies it.
- **`/hold` takes the wave that was read**, checked in its transaction as that of a release is, and the tool always sends it. The interface may leave it out: whoever presses wants the next one held, whichever it is.
- **Resuming and choosing a version demand the number still to receive it**, over MCP alone: the tool compares it with pre-flight, since an agent may not have seen how many there are, and the page of a person shows it. A plan for one under way is compared by the same helper.
- **What a mail provider wrote stands behind the notice** wherever an issue or a campaign is answered, for the reason of a hold repeats it, and before the refusals that quote it.
- **`delete_newsletter` without `confirm` answers what would go**, as a bulk action does with its count.
- **No new name for what 8.3 does not name.** The link to the analytics database is in `get_email_database`, archiving in `save_email_campaign`, the correction of a page in `publish_newsletter_issue_on_web`, a test in `send_email_test`.
- **What a person alone may do has no parameter**: whether a restored sending had left, a service campaign, an exemption from the cap. The tools that read say what it waits for.

### 39.17 Campaigns on screen

- **One dialog makes everything leave** (`send-dialog.tsx`): send, schedule, update, release, confirm, resume, choose a version, send the failed ones again. The server counts as it opens, and the count is never read again by itself: a number that moved under the pointer would be confirmed unread. Another number at the press sends nothing, says both, takes the keyboard away from the button and lets it rest for a second.
- **An act without a pre-flight is asked for without a number**, which the API refuses with the right one: a release of a chosen size, failures sent again. *Rejected*: computing the number in the browser, which does not know who was deleted since.
- **A lost answer is looked up.** No answer, or one that Inlet did not write: the page reads the campaign, and says that it was done or that it was not. When it cannot read it either, it says so and offers to look again, not to send. A second press can never send twice, since each act leaves from one state or names its wave. After ten seconds it stops waiting and looks up, says "No answer yet", and the request goes on: only a refusal or an answer may say that nothing was sent.
- **"Done" is the state that the act makes, and nothing else.** A colleague may have stopped the campaign while the dialog was open: whatever is not that state is said as it is now, without a button to press.
- **`held` is an answer**: the dialog closes, and the page says what it waits for.
- **What is typed and cannot be kept yet stops every act.** A rule half written, a segment not chosen, a goal without its event stay out of the draft, since the draft without them would be for everybody or judged by nothing. The rest is saved, Send names what is missing, and leaving asks. *Rejected*: refusing the whole save, as the expected values of a template do, which would leave an hour of writing unsaved for a goal that was begun.
- **A copy of what two people wrote goes through `/duplicate`**, then a save: a follow-up created anew would forget whom it follows, and be for the whole list.
- **A campaign that begins to leave while somebody types keeps their page**, a rule half written included, with a way to keep what they wrote as a copy. What had been saved beside the version is in a draft that its page names (`changes`, kept in `changes_id`).
- **A version B that was written comes back** when what differs is changed and changed back, or the test is turned off and on, as long as the page is open. A copy of A that nobody touched is none, and is made anew. *Rejected*: asking first, which interrupts whoever only looks at the choices.
- **"Go on in a copy without them" stops the campaign first**, then follows it up with `excludeCause`. *Rejected*: a duplicate that leaves them out, beside a paused original: whoever resumed that one would write twice to the others.
- **`guardCause` was added to what a sending answers**: what `excludeCause` leaves out, so that a person reads it before. It is kept by the pause (`guard_cause`), with its imports and domains: reading a page walks through no activity, and a deleted entry of the activity takes nothing away.
- **The guard's page has Resume beside the reason**, in outline, and none in the header: going on in a copy comes first.
- **`waits` says what the messages released wait for**: the server knows when the daily quota is used up, and the page reads the campaign every three seconds. It has the name of the connection and the day it should end, since the page says both and a Viewer reads no connection. Its number comes from `email_messages_wave_idx` alone, so the few being attempted count too. *Rejected*: the page reading the connections, once, which an open page never learned from.
- **Choosing a version is not called a send.** The others receive it when the plan says, four hours after the test unless it says otherwise, and the dialog says when.
- **How long it takes** is the number over the least of 400 a second and the rate of the connection less a tenth, then whole days once the quota less a tenth is used up. It leaves out the warm-up, about which pre-flight warns, and the transactional mail of the day.
- **Half the figures of a test are hidden when nobody is tracked one by one**: "0 of 0 clicked" reads as a version that nobody clicked.
- **No chart.** The waves are one line as wide as the audience, with a table under it that has every number.

### 39.18 Newsletters on screen

- **An issue is written, sent and watched by the pages of a campaign.** `CampaignPage`, its editor, its control room and the send dialog take either: the ID says which, `nounOf` what a person calls it, and `own` in `lib/email-sendings.ts` where it is read and saved. What its newsletter gives is left out of a save. *Rejected*: a second editor, where every protection of 39.17 would have been written again.
- **The clocks are not a prop.** The dialog reads the timezone in the issue. One scheduled before its newsletter changed timezone opens at the same instant, read by the new clocks, the only ones a move takes.
- **An issue is counted by its pre-flight**, of what is saved: `/audience` is of campaigns alone, and the number would be the same.
- **`POST /newsletters/{id}/preview` answers HTML inside JSON**, made by the code that serves the pages, for a frame without a script and with an origin of its own. A page that could be opened with words not saved yet would be one that somebody sends to a reader. It shows a page that is off, and the settings say that it is. *Rejected*: letting the public pages be framed by a signed-in member, whose session would then be beside what a team wrote.
- **The preview has a sample until an issue is written in that language**, in English, and says so: the card in the middle, the direction and Inlet's words are seen in each language from the first day.
- **The settings are saved by a press**, unlike a draft: the pages change for everybody at once. What a colleague saved meanwhile is merged field by field, and word by word in each language; nothing is saved until somebody has looked and pressed again, and what both changed is named.
- **A language that is taken away keeps its words**, on the server too. The page says so, and they come back with it.
- **The page of an issue is corrected on a page of its own, by a press.** `GET /issues/{id}/web-page` was added: a correction replaces every language, and a second one that began with the draft would have undone the first. When only the issue moved meanwhile, the correction goes on; when the page did, both are compared.
- **`through` in `useDraft`** is for an act that moves the revision of a draft under whoever writes it: its address, public or private, published on the web. It waits for what is typed and saves what is typed meanwhile.
- **What an answer finds on screen is merged, and never replaced.** The settings and the correction of a page remember what was sent; what was typed since stays, and is said not to be saved. Leaving asks while a save is under way too.
- **An act without an answer is looked up.** After a lost answer or a colleague's save the row is read again: if the act is done it is said to be, else the page shows how it is now and asks for another press. Two values that differ by spaces around the text or by the order of their fields are the same. No revision number is shown to a person.
- **`nothingLeft` of an issue or a campaign is the server's own rule for a deletion** (`isUnsent`), and the page follows it. It had guessed from the waves, and promised to keep the report of one whose every message had failed.
- **The preview takes a `correction`**, so that the page of an issue is seen before it is corrected. The editor there has no inbox, preheader or plain text, which that page does not show.
- **Deleting an issue that was sent is two acts with two names**: "Take it out of the archive", then "Delete its report" among the deleted ones.
- **The calendar is a table by week from 1280 pixels, and below that a list of the days that hold something**: a seventh of anything narrower cuts names. It names those of one list on one day, and says that it compares lists. Times are those of the email database, with the reader's own where they differ.
- **The figures of a newsletter have one chart**, gained above zero and lost below, on one scale, by day, and by seven days over a year. The way from a view to a subscription is a table: a funnel drawn across pages, cards and forms of other sites would compare what nobody counted. What does not apply is a dash, what nobody counts says so, and neither is a zero.

### 39.19 Limits, what waits, the link and the restore on screen

- **`waits` is a list**, one line for each reason: quiet hours, warm-up, quota. Sleepers are counted apart, since they leave at their own morning whatever the quota does. It is also said while the next wave is on hold, because what was released goes on. The end of a wait for a warm-up is the day that the page of the plan gives for this sending, by the same count, which takes 40 ms with 100,000 messages in the queue and is made only while the day is full. *Rejected*: a count for one sending alone, which took 36. It is null when receipts take the whole of each day.
- **`/held` answers all that its page says**: `listId` narrows it, `sendings` names the issues and campaigns held since key sending was turned off, `wouldHold` what turning it off would hold now. *Rejected*: a route for each, whose numbers would be of different moments.
- **The number of people is asked of the server as the dialog opens**, by a release or a drop without a number, which it refuses with the right one, as in 39.17. Dropping counts everybody; sending leaves out who left.
- **What waits is a list of ten and not a table**: in the second column of the settings and on a phone, a table scrolled sideways.
- **The switch of key sending asks both ways.** Off names what it holds; on says that it lets go nothing of what waits.
- **The link to an analytics database is in Settings, General**, beside what the email database is. `openGoals` names the goals that a change ends.
- **The restore hold names each sending with its question, and the question is answered on the page of each**: it needs the report to be answered well.
- **A segment names an issue or a campaign only once it has begun**: the server refuses any other, since "received none" of it would hold for everybody.
- **A message to many without a subject is "Written when it leaves"**: it is written for each person at that moment. One that never left is "Never written", and one that a backup brought back "Not known here". Only `contentRemovedAt` says that something was deleted.
- **A correction with a mistake is refused by the preview too, with its places**: the page was shown without the part that could not be made.
- **A segment answers `usedBy`**: the issues and campaigns that wait for their time and are for it. The page names them before new rules are saved, and reads them again at the press. A key without key sending cannot change the rules of such a segment (EM-068, `key_sending_disabled`): it could not send to those people, and would have chosen them. The change and its check are one transaction under the lock of the email database, which a schedule takes too. The other way round, a schedule finds that a segment changed since its people were counted, and refuses.
- **What sendings did is compared in their lists**, which hold it for life and need no event store: what bounced and what was reported were added there. `/history/sendings` keeps no caller on screen.
- **The trend by recipient domain counts messages, and draws no rate**: a complaint of one week is about a message of another. Weeks, since a day of a small domain is noise. Five of the ten the server gives, since more lines are not told apart. It is drawn by the chart of analytics, with its table.
- **Custom events are listed in Settings, General**, under the months they are kept.
- **What a save answers goes in the cache before what was typed is let go**: the read that follows may fail, and the old values came back without a word.

### 39.20 The last verification: load, kills, Docker

**Messages are staged as one parameter.** Drizzle wrote a thousand rows as some hundred kilobytes of SQL, 90 ms of the event loop for each batch, and 100,000 people took 70 s on the reference host. One JSON parameter read by `jsonb_to_recordset` takes 9 to 17 s there, the draw included. *Rejected*: smaller batches, which cost the same in all.

**Whether somebody is on a list is asked by the person, whatever PostgreSQL expects.** It has no statistics of a list just imported, expects one row in it, and read the whole list for each of its people: 100,000 were not counted in 20 seconds, and the campaign was refused. `refusalSql` hides the column from the index of lists (`s.list_id || ''`). *Rejected*: `analyze` after an import, which leaves the other ways a list grows, and which a slow server would still be running.

**Measured on the bundled stack held to 2 vCPU and 4 GB**, with `scripts/email-load.mjs`, December 26, 2026, four campaigns of 100,000 from the same seeded database: staging 9.3 to 16.7 s (budget 30); a receipt answered in 13 to 34 ms with nothing else running and 31 to 52 ms beside the campaign (100), beside the staging 58 to 82 ms and once 139; handed over within 73 to 164 ms (2 s); a pause effective within 1 ms of the press (5 s); 400 messages a second. The page of a campaign that leaves is read in 174 ms, and in 13 ms once paused. Beside 100 crash reports a second receipts took 179 to 494 ms and staging up to 33 s, on a busy laptop: 37.19 says why, and the owner has accepted it.

**Several campaigns of 100,000 within an hour cost more than their sum.** The score of the Overview reads the events of the last hour at each opening, 1.8 s with 650,000. Keeping that part for a minute is the way out once somebody meets it.

**Retention reads the messages of a long pause again at each pass**, 86 ms a minute for 100,000, and leaves them. Cheap enough to need no mark of its own.

**Killed 108 times in two runs for each provider, while a real campaign of 6,000 was drawn, staged and sent**: nobody received it twice and nobody was lost. On Amazon SES 149 and 183 were left `unknown`, the calls under way at a kill.

**Upgraded in Docker** from 87c2e79 and from ddfb3af, back, and forward again: every row equal, 1.3 to 4.7 s without service, 3,000 receipts under way each time and none sent twice. The upgrade is not taken for a restore.

**A restored campaign that a person had paused goes on at once when somebody confirms that it had not left.** It does not go back to its pause, while one whose next wave was on hold goes back to that hold (39.15). Whoever answers confirms the number of people at that moment, so nothing leaves
unseen. To keep it waiting, leave it held: it stays so for as long as nobody answers. Its page says that it was paused (39.21).

### 39.21 What the final review changed

**A hold says that it took the place of a pause, and does not give it back.** `held_details.paused` keeps by whom, until when, and what the guard found, for one held because key sending was turned off or brought back by a backup. The page, the dialog, the API and MCP say that it leaves at once. *Rejected*: going back to the pause once
confirmed. Whoever confirms has given the number of people and pressed "Let it go on"; nothing would leave, and they would have to find out why. Of one held before this was kept nothing is said, since nothing is known.

**One whose next wave is on hold is drawn and staged all the same**, or nobody could ever release a wave of it. If its audience has grown or a check fails then, it is held for that instead, and goes back to the hold of its wave once confirmed. Any other hold stops both. `holdSending` writes only while the reason is the one that was read, or it would take `key_sending_off`, which a person alone ends, away from an Admin who has just turned key sending off.

**A link domain shows the newsletters of the email databases that have it.** Asked in `newsletterAt`, of every host the request names that the operator lists, the forwarded one and the one that arrived: two that disagree show nothing. A host nobody listed is the deployment's own address, so a forged one gains nothing. A listed host that no email database has any more shows all of them, or changing the link domain
would close the addresses that readers hold.

**An erasure writes the key and the web address again where they were made of a name with the address**, `offer-for-erased`, in the links that were frozen and the webhooks too. An address already shared answers 404: a redirect would have to keep the old one, which names the person. A batch in doubt that holds such a link is not repeated, as `requestHash` finds it is not the same. Compiled contents and the addresses of links are kept in memory, so both are emptied once it has committed. *Rejected*: telling other servers on the same database, for which nothing exists here; they follow at their restart.

**Whoever is recorded as having left is not asked to confirm any more**: a question that has not left is canceled in `subscriptionChanged`, whoever records it. Taking somebody off a list (EM-031) is a correction and leaves it.

## 40. Release 16: the Godot SDK

What the [requirements](prd/godot-sdk.md) decide is not repeated: their section 14 says why there is no native code, why an error is no crash, and why the editor reports all but its end. What the engine answered is in [a page of its own](plans/godot-sdk-release-16-engine.md).

**The shared rules are written twice, and held by examples.** `packages/sdk/test/godot-examples.ts` makes eight files with the code that the server and `inlet-sdk` use: texts, fingerprints, patterns, events, answers, config values, replies, snippets. The addon's tests read them, and a test of the SDK fails when they are not those of the code. A bound that changes in `@inlet/shared` therefore breaks the build until the addon follows. *Rejected*: generating GDScript from TypeScript, which would be a compiler to keep for eight files; and trusting a review to see it.

**Requests do not use Godot's request node outside the web.** With its thread it holds the game until the server answers, at its time limit and when the game quits: 2.5 seconds with a server that hangs. The addon runs `HTTPClient` on a thread of its own. In a browser the node is what there is, and a redirect cannot be refused there.

**Each stored value is two files that take turns.** On Windows, Godot's rename deletes the target first, so a crash between the two loses both. The one with the later number that can be read whole wins. What must not come back, an ID or a secret, is written to both.

**Every run has files of its own, and takes those of another only once it is dead.** One queue for all would need a lock that Godot does not have. Whether a run is dead is judged by two looks at a mark, and never by the clock alone, which a player can move and a sleeping machine leaves behind.

**What waits passes the game's hooks when it is written, and not when it is sent.** A filter that removes a name must have done so before the name is on the disk. The addon starts before any script of the game, so all it takes in during the first frame waits in memory for the hooks.

**The user of a report is the one at the moment of the error.** What is queued in a frame is taken in before the user changes, or a report made as somebody signs out would carry the next one's name.

**A sentence of the engine is kept only when it is known.** The list of shapes is read out of the engine's source. What Godot adds later arrives as `<redacted>` until somebody adds it: the other way round, a player's words would leave until somebody noticed.

**`null` from `get_user_token` is a failure, and `false` is nobody.** A function that breaks gives `null` in GDScript, without a word. Taken for a sign-out, it would send the messages of somebody signed in as those of a stranger.

**The interface shows Godot beside `inlet-sdk`,** from one file of snippets that the addon's own tests run, so that what a developer copies from Inlet is known to work.

**Tested on four versions of Godot, without a display, at each push**; and before a release, by hand, exported: on macOS, in three browsers and on an Android emulator, each with a game that is killed. What only a device shows is on [a list](godot-release-checklist.md).

## 41. Release 17: the Flutter SDK

What the [requirements](prd/flutter-sdk.md) decide is not repeated: their section 14 says why there is no native code of its own, why an error that is survived is no crash, and what was tried on released applications. What Flutter answered is in [a page of its own](plans/flutter-sdk-release-17-engine.md).

**A third client reads the examples of the second.** The files that `packages/sdk/test/godot-examples.ts` writes are read by the Dart tests as they are. Dart counts text as JavaScript does, but trims, lowers and writes numbers in ways of its own; cases for each were added, and one of them found a fault in the Godot SDK.

**On the web, the application runs in a zone, and nowhere else.** Flutter tells its error handler nothing of a timer or a future in a browser. On phones and computers the same zone would keep errors from every other tool. There is one zone a page, whatever the number of `init`.

**Uploads on the web show no measure.** `XMLHttpRequest` gives one, and follows a redirect with the header that proves whose conversation it is. `fetch` can refuse it.

**The default redaction is collected, not imagined.** A program provokes some three hundred errors of Dart, of its libraries and of Flutter, obfuscated, plain, as JavaScript and as WebAssembly, with a person's name in every place that takes a text. A sentence is kept when it is one of those, without what it quotes. *Rejected*: hiding everything, which leaves a team with a list of `<redacted>`; and patterns for names and addresses, which miss the rest.

**The trace of an obfuscated build is rebased.** Its addresses are counted from the start of the library, so that the decoder reads it and it tells nothing of the memory. `flutter symbolize` does not read the traces of Flutter 3.47 and later: the README shows the decoder it is made of.

**A run on a phone counts from the moment a person sees it.** Android starts an application for a message in the background, and ends it: neither a session nor a crash. After the back button it runs `main` again in the same process, so a mark holds the number of the process, and a run that was detached has left.

**A debug build reports as any other,** by the owner's decision, as the other two SDKs do. Only the unclean end is off there, since a developer ends an application by killing it. A development environment has a project of its own.

**An answer is Inlet's when it says so.** A 4xx without the body of an Inlet error comes from a proxy and is no answer: what waits stays. Found by starting an application with everything waiting behind a proxy that said "404 page not found"; the other two SDKs had the same fault, and follow the same rule since.

**Tested on three versions of Flutter at each push**, in browsers and beside a real Inlet; and before a release, by hand, on an Android emulator, an iPhone simulator, macOS and three browsers. What only a device shows is on [a list](flutter-release-checklist.md).

## 42. Release 15: Experiments

What the [requirements](prd/experiments.md) decide is not repeated. Their section 14 says why there is one method that holds however often it is looked at, why only units followed to the end count, and why a failed balance check hides the verdict. These are the choices that cost thought in building it.

**Two databases, and each unit counted once.** Who is enrolled is in ClickHouse, the figures are in PostgreSQL, and no transaction covers both. So the units that are due are first marked with the number of the next batch in ClickHouse; every unit with that number is measured; and one PostgreSQL transaction adds the figures and makes the number the last one counted. A stop before it repeats the same batch, and after it there is nothing to repeat. The transaction reads the run again first, and adds nothing if a publication, retention or a deleted event changed it while it was measured. *Rejected*: a marker for each unit in PostgreSQL, which would put unit IDs there; and counting everything anew each hour, which an erasure or retention would change. *The price*: a ClickHouse restored from a backup older than PostgreSQL has forgotten the marks, and counts those units again. It is a line of [DEPLOYMENT](DEPLOYMENT.md#backups) and no guard.

**ClickHouse changes by added migrations too.** `0001_events.sql` is deployed and holds data, so it is frozen, and Release 15 adds `0002_experiments.sql`. From here a change of the event store is a new file that only adds, written by hand, so that a deployment keeps its events and the version before still runs on the result. This replaces 35.2 for ClickHouse, as 38.1 did for PostgreSQL.

**The pass and erasure take one advisory lock for a database.** An erasure deletes a person's enrolments. A pass that had read their events a moment before could write a new one just after, and nothing would delete it. The two take `pg_try_advisory_xact_lock` on the same key, and whoever does not get it comes back later. With an erasure pending, the pass lets go between runs, so that it never keeps one waiting for long.

**The draw is computed in the event store.** A unit is assigned by its first event that carries the variant its draw gives it (EX-012), so the draw is asked of every event that carries the key. It is written in SQL, `SHA256` of the salt and the ID as Remote Config does it, and a test holds the two together. *Rejected*: reading the units out to draw them in the API, a round trip of millions of IDs an hour.

**A start and a publication are ordered, and an end is written with the publication.** A start takes a share lock on the config's draft, a publication an update lock, so one waits for the other. A run that a publication ends is ended in the publication's own transaction: ended a minute later by a worker, it would have counted that minute's people, who were drawn otherwise, and a restart in between could leave it running for good.

**The plan measures a sample of those who would be enrolled.** A plan has ten seconds, and measuring everybody took nearly all of them on 8 million events. It ranks who may be enrolled (who did the activation, carries the key, passes the filters) by their ID and measures the first 50,000. The installation ID is random and is what ClickHouse sorts by, so the sample is a random one that reads only its own events; a user ID is the application's, and is ranked by a hash. *Rejected*: sampling everybody and filtering after, which was built first and left a handful of people for a rare activation.

**The larger of two standard errors.** The usual one uses each group's own variance, and a small group that has seen almost no conversion has a variance near zero, and so a range that is falsely narrow. The one of the two groups together does not. Simulated at 90/10 with a 1% share, the first alone was wrong in 18.6% of experiments without a difference, and the larger of the two in 0.2% (PRD B.4).

**A verdict is words from `packages/shared`.** The page, the API, the tools and the exports call the same function, so that none of them can say it differently, and "significant", "confident" and "winner" are said nowhere.

**Who was erased by an older version is erased again by hand.** The version before Experiments erases a person's events and links, and leaves their enrolments. A run that counts installations holds no user ID, by design, and the link that led from one to the other is gone, so no code can find the enrolment from the user ID afterwards. *Rejected*: deleting every enrolment whose installation has no record any more. It misses who came back, and takes who was only forgotten by retention. [DEPLOYMENT](DEPLOYMENT.md#going-back-from-it) gives the operator the steps.

**An event nobody has sent gets its catalog row at a start.** A run freezes the IDs of the events it reads, and an experiment often measures an event that ships with the variant. The row takes a slot under the event-name limit, as its first event would have.

**A crash of the session that enrolled came after the enrolment.** For a native crash and an unclean exit the SDKs know only when the run was last seen, up to a minute before it died, so a crash at the first sight of a variant looked older than the enrolment and was dropped: a guardrail would have said "no harm seen" of the very harm it is for. The session enrolled, then died, whatever the time says.

**An end and a decision name the run.** Both are for good, and the page or the agent that sends them may have read a run that somebody has replaced since.

**For agents, the sentence comes first.** `get_experiment_results` begins with the verdict, and everything a person typed stands after the notice that it is data. The one exception is a funnel's name inside the sentence, which stands in backticks, without line breaks or backticks of its own. No tool makes up the figures of a plan: a made-up present value would give a planned size that a run is then held to.

