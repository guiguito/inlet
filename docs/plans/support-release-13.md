# Release 13 (Customer Support) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A sixth database type, `support`: people write to a team from inside an application, the team answers from one inbox, and nobody else can read what they wrote.

**Architecture:** Conversations live in PostgreSQL as an ordered timeline of entries, and every change to one is made under its row lock by one service. Applications read by polling a route that answers "nothing new" from memory, after proving who is asking with a device secret or a user token. The interface, MCP and `inlet-sdk/support` are clients of the same HTTP API.

**Tech Stack:** Node 22, TypeScript, Fastify 5 with Zod, Drizzle on PostgreSQL, React with TanStack Query, esbuild for the SDK, Vitest, Playwright. No new dependency.

**Spec:** `docs/prd/customer-support.md` (SU-xxx), with FD-036, FD-015 and FD-030 to FD-033 of `docs/prd/foundations.md`.

**Status: written December 25, 2026. Nothing is built.** This file is also the record of the build: tick steps, fill the Status column and add to "Seams" in the same change as the code.

The release has four stages (PRD section 15). **This file details stage A, in-app conversations and the inbox.** Stages B to D are cut into pieces below; each gets its own tasks when the stage before it is built, because they stand on its functions.

## Global Constraints

- Stage A only. Nothing of stages B to D is built, shown or listed in MCP, and no table or column is created for them.
- Additive: a deployment without a support database sees one new choice in a menu, and the image of the release before still runs on the migrated database.
- The live server is never wiped. The schema changes by a new migration, never by editing `0000_initial_schema.sql` (Task 1).
- Works with PostgreSQL and object storage alone (SU-002): no ClickHouse, no email database.
- A client that asks for what is not its own gets `conversation_not_found`, exactly as for what does not exist (SU-030, section 11).
- No client answer ever holds a note, an activity, a tag, an assignee, a priority, a member's address, a proposed reply, or that a snooze exists (SU-039).
- Participant secrets and user tokens travel in the headers `Inlet-Participant` and `Inlet-User-Token`, are compared in constant time, and are never logged, stored in clear or returned a second time.
- Anything a client says without a token is stored as claimed and gives access to nothing (SU-035).
- No network address, user agent, page or location is stored or logged (SU-042).
- Values: text 1 to 10,000 characters; reply at most 20,000; 5 images a message, 10 a reply; subject 200, email 254, name 100; undo 10 seconds; reopening 30 days; poll every 5 seconds shown and 60 in the foreground; caches at most 10 seconds.
- In a test block, `…` as a body means that the name and its comment say everything the test asserts. Each such line is one test to write, never one to skip.
- Requirement IDs are cited in code comments. Every route has Zod schemas. No SQL enum value added by the migration is used inside that same migration when the enum already existed.
- Words in the interface follow section 20.6 of `docs/PRD.md`. Every screen works at 390 pixels, in both themes and by keyboard.
- Agents do not commit to `main`, and do not edit Notion or `docs/prd`: they propose exact amendments, which the orchestrator applies to both. Library facts come from Context7. Agents working at the same time use different `INLET_TEST_SLOT` values.

## Review Focus

What the PRD implies and does not say, most likely first. Each has its test in the task named.

1. **The answer to a person's very first message is lost.** The client never received its secret, so its retry looks like a stranger's. Expected: one conversation, and a secret that works (Task 6).
2. **The person writes during a reply's ten seconds.** The reply becomes visible after a message with a later position, and a cursor on positions would skip it. Expected: the reply arrives (Task 5, Task 9).
3. **A message is stored while another request is reading.** The reader then remembers an answer that is already old, and the application is told "nothing new" until something else happens. Expected: the next poll has the message (Task 5).
4. **Someone signs in while a message is on its way.** The retry comes with a user token, and the first attempt was stored under the device. Expected: stored once (Task 6).
5. **Two tabs send a first message at once.** Each receives a secret and the second overwrites the first. Expected: both conversations stay readable (Task 18).

## Decisions

Recorded in `docs/DECISIONS.md` section 38 by the task that carries them out. An implementer who departs from one says so there.

- **Migrations are added from now on.** DECISIONS 37.20 left this question to the next schema change. The live server holds the Release 10 baseline, so Release 13 adds `0001_support.sql`. While a migration has not been deployed anywhere it is regenerated in place; once deployed it is frozen. No down migration: the change only adds, so going back is starting the older image.
- **One lock order.** Every write to a conversation starts with `select … for update` on its row. Every entry takes the next `position` under that lock. A write that also needs the database row (a new number) takes the database first.
- **Two numbers per entry.** `position` orders the team's timeline and is set when the entry is written. `client_position` is set when the person may see it: at once for their message, at release for a reply. Client cursors use only the second (Review Focus 2).
- **A remembered answer, not a remembered position.** The server keeps the ETag of the last answer per owner and per conversation, and forgets it on any change. Equal cursor and present ETag: answered from memory. Anything else reads PostgreSQL. A restart costs one read each (section 9.4).
- **A user token is `iut_` + payload + `.` + signature**, HMAC-SHA256 under a secret column of the project, created at the first token. Nothing else is stored.
- **The interface polls** every 4 seconds while visible. No socket: the API runs as one instance, and the budget is 5 seconds.
- **A small Markdown reader of our own** for replies and notes, in `@inlet/shared`. Email's `markdownToBlocks` gives `{{…}}` and `{%…%}` a meaning, which would change or refuse a reply that quotes code.
- **Presence lives in memory** and is forgotten after 12 seconds. It is a hint, and `conversation_changed` is what protects a reply.

## File Structure

| Path | Responsibility |
| --- | --- |
| `packages/shared/src/support-core.ts` | States, transitions, limits, client answer types. No Zod: the SDK imports it. Exported as `@inlet/shared/support-core` |
| `packages/shared/src/support-markdown.ts` | Reply Markdown to nodes, and to plain text. Exported as `@inlet/shared/support-markdown` |
| `apps/api/src/db/schema-support.ts` | Every support table, re-exported by `schema.ts` |
| `apps/api/src/services/user-tokens.ts` | FD-036. Not support's: In-App Messages uses it next |
| `apps/api/src/services/support/databases.ts` | Create, settings, impact, delete |
| `apps/api/src/services/support/activity.ts` | The database's activity log (SU-134) |
| `apps/api/src/services/support/proof.ts` | Who a client request is, claiming, the ten-second caches |
| `apps/api/src/services/support/live.ts` | Remembered ETags |
| `apps/api/src/services/support/timeline.ts` | Lock a conversation, append an entry, change its state. The only writer of `support_entries` |
| `apps/api/src/services/support/client.ts` | Open, list, read, send, mark read |
| `apps/api/src/services/support/client-limits.ts` | Rate limits and holding |
| `apps/api/src/services/support/uploads.ts` | Images from people and from the team |
| `apps/api/src/services/support/replies.ts` | Send, undo, release, notes, drafts |
| `apps/api/src/services/support/triage.ts` | Blocks, spam and Filtered, deletion |
| `apps/api/src/services/support/changes.ts` | State, assignee, tags, priority, subject, snooze, bulk; the end of a snooze and automatic solving |
| `apps/api/src/services/support/members.ts`, `assignments.ts` | Who may be assigned; what a member who leaves gives back |
| `apps/api/src/services/support/merge.ts` | Merge |
| `apps/api/src/services/support/inbox.ts` | Views, counts, search, one conversation, read markers |
| `apps/api/src/services/support/presence.ts` | Who is looking, in memory |
| `apps/api/src/services/support/library.ts` | Tags, saved replies, shown names |
| `apps/api/src/services/support/proposals.ts`, `key-replies.ts` | Proposed replies; whether a key may reply, and its limits |
| `apps/api/src/services/support/behalf.ts`, `idempotency.ts` | What a backend adds in a person's name; requests that may be repeated |
| `apps/api/src/services/support/notices.ts`, `support-slack-message.ts` | What Slack is told, and in what words |
| `apps/api/src/services/support/retention.ts`, `exports.ts`, `erasure.ts`, `worker.ts` | One each |
| `apps/api/src/routes/support/{client,databases,conversations,library}.ts`, `routes/user-tokens.ts` | HTTP |
| `apps/mcp/src/support-tools.ts`, `tool-listing.ts` | Tools and prompts; the listing gate, replacing `email-listing.ts` |
| `packages/sdk/src/support/` | `types.ts`, `client.ts`, `conversation.ts`, `outbox.ts`, `index.ts`, and one file per runtime |
| `apps/web/src/pages/support-database.tsx`, `components/support/` | The interface |

## Pieces, in order

| # | Piece | Needs | Status |
| --- | --- | --- | --- |
| **A** | **In-app conversations and the inbox** | | |
| 1 | Migrations that add | — | |
| 2 | The support database type | 1 | |
| 3 | User tokens (FD-036) | 1 | |
| 4 | States, limits, Markdown | — | Built |
| 5 | The timeline and remembered answers | 2, 4 | Built |
| 6 | Client routes and proofs | 3, 5 | Built |
| 7 | Images | 6 | Built |
| 8 | Limits, holding, blocks | 6, 7 | |
| 9 | Replies, notes, drafts | 5, 7 | |
| 10 | Changing a conversation | 9 | |
| 11 | Reading the inbox | 10 | |
| 12 | Tags, saved replies, shown names | 10 | |
| 13 | Conversations opened by the team or a backend; proposals; key replies | 9 | |
| 14 | Notifications | 8, 10, 13 | Built |
| 15 | Retention, export, erasure | 10 | Built |
| 16 | MCP | 11, 12, 13, 15 | Built |
| 17 | SDK: the core | 6, 7 | Built |
| 18 | SDK: the runtimes | 17 | Built |
| 19 | Interface: database, Settings, Channels | 2, 3, 12, 18 | Built |
| 20 | Interface: the inbox | 11, 12, 13, 19 | Built |
| 21 | Verification of stage A | all | |
| **B** | **Context and links**: tasks in `support-release-13-b.md` | A | |
| B1 | Context panel: other conversations, crash groups, submissions, profile, contact, received configuration (SU-100 to SU-103) | | |
| B2 | Links and the snooze on a crash group (SU-072, SU-015) | | |
| B3 | Links back from the profile, contact, submission and crash report (SU-104), with their screens and tools | | |
| **C** | **The email channel**: tasks in `support-release-13-c.md` | A | |
| C1 | Receiving: `receive` on the SES and Resend adapters, receiving domains (EM-247, EM-289, EM-297), stored events (SU-051, SU-054) | | |
| C2 | Linking, support addresses, checks, incidents (SU-050, SU-052, SU-053) | | |
| C3 | Inbound: verdicts, threading, participants, quoted text, HTML, files, automatic mail, spam, attaching to a user ID (SU-055 to SU-064, the email half of SU-032 and SU-064) | | |
| C4 | Outbound: deliveries, delay, reply addresses, bounces, signatures, acknowledgement, the restore hold (SU-061, SU-065 to SU-069, SU-083) | | |
| C5 | Replies to Email's messages (SU-075): proposed for Release 12, which builds EM-660 | | |
| C6 | Conversations from a submission, submission rules (SU-070, SU-071), moved here from B2: only email can answer them (owner, December 25, 2026) | | |
| **D** | **Figures, ratings and webhooks** | A; C for the email rating | |
| D1 | Measures, Reports, reply target and Late (SU-120 to SU-124) | | |
| D2 | Ratings and the public page (SU-125) | | |
| D3 | Webhooks (SU-133), `support_late` and `support_webhook_disabled` | | |
| D4 | Verification of the release: every criterion of section 12, budgets, npm, PRD status | | |

Order of work in stage A: 1 to 6 one after the other; then 7 with 9; then 8, 10; then 11, 12, 13 with 17; then 14, 15, 16 with 18; then 19, 20, 21.

## Coverage of the requirements

| Requirements | Piece |
| --- | --- |
| SU-001, SU-002, SU-004, SU-005 | 2. Each limit is enforced by the task that creates the record. SU-004's email half: C4 |
| SU-003 | 2: public name, default language, tokens required, automatic solving, key replies, retention. Email, delay, acknowledgement, signature: C. Target, ratings: D |
| SU-010 to SU-014, SU-016 to SU-019 | 5, 9, 10. SU-017 by verified address: C3 |
| SU-015 | 10 for a time and the next message; crash group: B2 |
| SU-030 to SU-037, SU-039, SU-040, SU-042 | 6. SU-030's rating: D2. Attaching to a user ID: C3 |
| SU-038 | 7 |
| SU-041 | 8 |
| SU-050 to SU-062, SU-065 to SU-069 | C |
| SU-063, SU-064 | 8 for held, spam, devices and user IDs; the rest C3 |
| SU-070 to SU-072 | SU-072: B2; the others: C6 |
| SU-073, SU-074 | 13 for a user ID; opening to an address: C4 |
| SU-075 | C5 |
| SU-080 | 2 and every route's role |
| SU-081, SU-082, SU-085 | 9, 20. Files other than images: C4 |
| SU-083 | 12 for the name; signatures: C4 |
| SU-084, SU-110 to SU-112 | 11, 20 |
| SU-086, SU-087 | 12, 20 |
| SU-088 | 10, 20 |
| SU-089 | 20 |
| SU-100 | 11 and 20 for the requester's own data; other conversations: B1 |
| SU-101 to SU-104 | B |
| SU-120 to SU-125, SU-133 | D |
| SU-130 to SU-132 | 14 for opened, replied, assigned, unassigned, proposals and held; the others with what they announce |
| SU-134 | 2, then every task writes its own kinds |
| SU-140 to SU-142 | 15; originals and email logs: C4 |
| SU-150 to SU-152 | 13 |
| SU-153 to SU-155 | 16 |
| SU-160 to SU-169 | 17, 18 |
| FD-036 | 3, 19 |

---

## Stage A

### Task 1: Migrations that add

**Files:**
- Modify: `apps/api/package.json` (`db:generate`), `apps/api/test/setup/global.ts:62-76`, `apps/api/test/unit/baseline.test.ts`, `CONTRIBUTING.md`, `docs/DECISIONS.md` (new section 38)
- Delete: `apps/api/src/db/baseline.ts`
- Test: `apps/api/test/unit/baseline.test.ts`, `apps/api/test/integration/upgrade-to-email.test.ts`

**Interfaces:**
- Produces: `npm run db:generate -w @inlet/api -- --name <name>` writes the next file in `apps/api/drizzle/`; `runMigrations(db)` is unchanged.

- [ ] **Step 1: Write the failing test** in `baseline.test.ts`, replacing the two `partitionBaseline` cases and keeping the one that reads the committed file:

```ts
it('is the baseline deployed servers recorded, and is never edited again (DECISIONS 38.1)', () => {
  const sql = readFileSync(new URL('../../drizzle/0000_initial_schema.sql', import.meta.url), 'utf8');
  expect(createHash('sha256').update(sql).digest('hex')).toBe('4a57f269814d2d59e05e22418a49e4ac3352865fb9b88d70ea1ea0fe72e51c04');
  const journal = JSON.parse(readFileSync(new URL('../../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  expect(journal.entries[0]).toMatchObject({ tag: '0000_initial_schema', when: 1798129147669 });
});
it('generates by adding a file', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  expect(scripts['db:generate']).toBe('drizzle-kit generate');
});
```

- [ ] **Step 2: Run** `npm run test:unit -w @inlet/api -- baseline`. Expected: the second case FAILS, `tsx src/db/baseline.ts` received.
- [ ] **Step 3: Implement.** Set the script, delete `baseline.ts`, and make `hasCurrentBaseline()` in `global.ts` compare every row of `drizzle.inlet_migrations`, in order, with every entry of `readMigrationFiles` by hash and `folderMillis`, so that a regenerated `0001` recreates the test database.
- [ ] **Step 4: Prove the generator adds nothing by itself.** Run `npm run db:generate -w @inlet/api`. Expected: "No schema changes, nothing to migrate", and a clean `git status apps/api/drizzle`.
- [ ] **Step 5: Run** `npm run test:unit -w @inlet/api -- baseline` and `npm run test:integration -w @inlet/api -- upgrade-to-email`. Expected: PASS.
- [ ] **Step 6: Document.** DECISIONS 38.1 as under "Decisions" above; the "One baseline migration" paragraph of `CONTRIBUTING.md` says: PostgreSQL's baseline is frozen, a change adds a file, a file not yet deployed is deleted and generated again. Propose the matching amendment of the sentence at `docs/prd/foundations.md:349`.
- [ ] **Step 7: Commit** `The PostgreSQL schema changes by added migrations`.

### Task 2: The support database type

The pattern is Email's (`services/email/databases.ts`, `routes/email/databases.ts`) and Remote Config's (`services/config-databases.ts`). Run `grep -rln "emailDatabase\|email_database\|eml_" apps packages e2e` first: every hit outside Email's own files is a place that lists the types.

**Files:**
- Create: `apps/api/src/db/schema-support.ts`, `services/support/databases.ts`, `services/support/activity.ts`, `routes/support/databases.ts`
- Modify: `packages/shared/src/ids.ts`, `errors.ts`; `apps/api/src/db/schema.ts` (export; `invitations.support_database_id`), `services/access.ts`, `services/memberships.ts`, `services/invitations.ts`, `services/projects.ts`, `routes/members.ts`, `app.ts`, `env.ts`; `apps/api/test/setup/harness.ts` (`TABLES`)
- Test: `apps/api/test/integration/support-databases.test.ts`

**Interfaces:**
- Produces, in `ids.ts`: `supportDatabase: 'sup'`, `conversation: 'cnv'`, `conversationEntry: 'ent'`, `conversationParticipant: 'prt'`, and for records the PRD leaves unnamed `supportDevice: 'dev'`, `supportAttachment: 'sat'`, `supportTag: 'tag'`, `savedReply: 'srp'`, `supportBlock: 'blk'`.
- Produces, in `errors.ts`: the codes of section 7.4 that stage A uses, with their statuses: `support_database_not_found`, `support_database_inaccessible`, `conversation_not_found`, `user_token_required`, `user_token_invalid`, `participant_invalid`, `support_blocked`, `message_id_reused`, `conversation_changed`, `merge_refused`, `recipient_unreachable`, `reply_already_sent`, `key_replies_disabled`, `key_reply_limit`, `support_limit_reached`, `unknown_field` where it is missing.
- Produces, in `access.ts`, with the signatures of the email functions: `requireSupportDatabase(db, principal, databaseId, role): Promise<SupportDatabaseAccess>`, `supportDatabaseRoleOf`, `requireClientSupportDatabase(db, credential, databaseId)`, `listAccessibleSupportDatabaseIds`.
- Produces: `recordSupportActivity(tx, {databaseId, kind, principal, subjectId?, details?}): Promise<number>` and `SUPPORT_ACTIVITY_KINDS`.
- Produces: `effectiveSupportRetention(row, limits): number | null` in months.

Tables: `support_databases` (`id`, `project_id`, `name`, `public_name`, `default_language`, `user_tokens_required` false, `auto_solve_days` null, `key_replies` false, `key_reply_name` null, `retention_months` 24, null for no limit, `next_number` 1, `secret`, `created_by`, times), `support_database_memberships`, `support_activity` (as `email_activity`).

Operator limits (FD-032), `[default, min, max]`: `INLET_SUPPORT_CONVERSATIONS_MAX` [1,000,000, 1,000, 10,000,000], `INLET_SUPPORT_ENTRIES_MAX` [2,000, 100, 20,000], `INLET_SUPPORT_TAGS_MAX` [200, 10, 2,000], `INLET_SUPPORT_SAVED_REPLIES_MAX` [500, 10, 5,000], `INLET_SUPPORT_BLOCKS_MAX` [1,000, 10, 100,000], `INLET_SUPPORT_RETENTION_MONTHS_MIN` [1, 1, 120], `INLET_SUPPORT_RETENTION_MONTHS_MAX` [120, 1, 600].

- [ ] **Step 1: Write the failing tests.**

```ts
it('creates one with its defaults (SU-001, SU-003)', async () => {
  const created = await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: 'Mobile app' });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toEqual({
    id: expect.stringMatching(/^sup_[0-9a-z]{12}$/), projectId, type: 'support', name: 'Mobile app', publicName: 'Mobile app', defaultLanguage: 'en',
    userTokensRequired: false, autoSolveDays: null, keyReplies: false, keyReplyName: null, retentionMonths: 24, retentionBounds: { min: 1, max: 120 },
    createdAt: expect.any(String), updatedAt: expect.any(String),
  });
});
it('lets a key change neither the public name nor turn key replies on, and turn them off (matrix 7.3)', async () => {
  expect(errorCode(await byKey('PATCH', base, { publicName: 'x' }))).toBe('insufficient_scope');
  expect(errorCode(await byKey('PATCH', base, { keyReplies: true }))).toBe('insufficient_scope');
  expect((await byKey('PATCH', base, { keyReplies: false })).statusCode).toBe(200);
});
it('answers the matrix for each role, and lets a database role override the project role (SU-080)', …); // the table of config-databases.test.ts, for these routes
it('works for members, invitations, notification settings and removal from the project', …);         // same cases as email-databases.test.ts
it('deletes with its exact name and reports conversations, waiting and attachments (SU-004)', async () => {
  expect((await asAdmin(h, 'GET', `${base}/deletion-impact`)).json()).toMatchObject({ conversations: 0, waitingForTeam: 0, attachments: 0, notice: expect.stringContaining('export contains no attachment') });
  expect(errorCode(await asAdmin(h, 'DELETE', base, { confirm: 'wrong' }))).toBe('confirmation_mismatch');
});
it('runs the schema of the release before on the migrated database', …); // insert a project, an invitation and a delivery naming only Release 10 columns
```

- [ ] **Step 2: Run** `npm run test:integration -w @inlet/api -- support-databases`. Expected: FAIL, 404 on the first route.
- [ ] **Step 3: Implement**, with a `support_databases.secret` from `randomToken()` that no answer selects, then `npm run db:generate -w @inlet/api -- --name support`. Refuse `retentionMonths` outside the bounds and `autoSolveDays` outside 1 to 90 with `validation_failed`. Write activity kinds `settings_changed` (before and after, without texts), `key_replies_changed`, `member_invited`.
- [ ] **Step 4: Run** the new file, `roles`, `invitations`, `projects`, `openapi` and `upgrade-to-email`. Expected: PASS.
- [ ] **Step 5: Commit** `Support databases: the sixth type`.

### Task 3: User tokens (FD-036)

**Files:**
- Create: `apps/api/src/services/user-tokens.ts`, `apps/api/src/routes/user-tokens.ts`
- Modify: `apps/api/src/db/schema.ts` (`projects.user_token_secret text`, nullable), `app.ts`
- Test: `apps/api/test/integration/user-tokens.test.ts`

**Interfaces:**
- Produces: `createUserToken(ctx, projectId, {userId, email?, name?, ttlSeconds}): Promise<{token: string; expiresAt: string}>`; `readUserToken(ctx, projectId, token, now?): Promise<UserTokenClaims>`, throwing `user_token_invalid`; `revokeUserTokens(ctx, projectId): Promise<void>`; `type UserTokenClaims = {userId: string; email: string | null; name: string | null; expiresAt: number}`; `forgetUserTokenSecret(projectId)`.

Payload: base64url of the JSON `[projectId, userId, email, name, expiresAtSeconds]`. The signed text is `user-token:` followed by it. The secret is created by `update projects set user_token_secret = coalesce(user_token_secret, $new) returning`, held ten seconds in an `Lru`, and never selected into an answer. Compare with `timingSafeEqual`; parse nothing over 2,000 characters.

- [ ] **Step 1: Write the failing tests.**

```ts
it('gives a secret key a token of one hour, and nobody else', async () => {
  const made = await byKey('POST', `/v1/projects/${projectId}/user-tokens`, { userId: 'u-1', email: 'ana@example.com' });
  expect(made.statusCode).toBe(201);
  expect(made.json()).toEqual({ token: expect.stringMatching(/^iut_/), expiresAt: expect.any(String) });
  expect(Date.parse(made.json().expiresAt) - Date.now()).toBeGreaterThan(3_590_000);
  expect(errorCode(await withKey(h.app, publishable, 'POST', url, { userId: 'u-1' }))).toBe('insufficient_scope');
  expect(errorCode(await asAdmin(h, 'POST', url, { userId: 'u-1' }))).toBe('insufficient_scope'); // "Not supported" for a user
});
it.each(['null', 'undefined', '0', 'anonymous', ''])('refuses the user ID %j', …);  // validation_failed (AN-016)
it('bounds the life of a token', …);                                                // ttlSeconds 299 and 86,401 refused, 300 and 86,400 accepted
it('refuses an altered token, an expired one, one of another project and garbage', …); // user_token_invalid for each of the four, and for a changed userId with the old signature
it('ends every token at once, by a signed-in project Admin only', async () => {
  expect(errorCode(await byKey('POST', `${url}/revoke`))).toBe('insufficient_scope');
  expect((await asAdmin(h, 'POST', `${url}/revoke`)).statusCode).toBe(204);
  await expect(readUserToken(h.ctx, projectId, before)).rejects.toMatchObject({ code: 'user_token_invalid' });
});
it('returns the secret from no route', …); // GET project, list projects, export: the column's value is in no body
```

- [ ] **Step 2: Run it.** Expected: FAIL, 404.
- [ ] **Step 3: Implement**, regenerate `0001`, and add `Inlet-User-Token` and `Inlet-Participant` to the `redact.paths` of `server.ts:27`.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit** `User tokens: a backend proves who is using its application`.

### Task 4: States, limits, Markdown

**Files:**
- Create: `packages/shared/src/support-core.ts`, `packages/shared/src/support-markdown.ts`
- Modify: `packages/shared/package.json` (`exports`)
- Test: `apps/api/test/unit/support-core.test.ts`, `apps/api/test/unit/support-markdown.test.ts`

**Interfaces:**
- Produces:

```ts
export type SupportState = 'new' | 'open' | 'waiting' | 'solved';
export type SupportCause =
  | 'person_message' | 'reply' | 'reply_and_solve' | 'reply_and_open' | 'delivery_failed' | 'assigned' | 'set_open' | 'set_waiting' | 'set_solved'
  | 'snooze_ended' | 'group_regressed' | 'auto_solved' | 'rated_no' | 'restored' | 'merged_for_team';
/** SU-012, whole. A cause that does not apply to a state leaves it. */
export function nextState(state: SupportState, cause: SupportCause): SupportState;
export type ClientState = 'open' | 'answered' | 'solved';
export function clientState(state: SupportState): ClientState;      // new and open → open, waiting → answered
export function subjectFrom(text: string): string;                  // first line's first 80 characters, by code point
export const SUPPORT_LIMITS: { textMax: 10_000; replyMax: 20_000; imagesPerMessage: 5; imagesPerReply: 10; subjectMax: 200; undoSeconds: 10; reopenDays: 30; pollShownSeconds: 5; pollForegroundSeconds: 60 };

export type ClientAttachment = { id: string; name: string; width: number; height: number };
export type ClientEntry = { id: string; position: number; kind: 'message' | 'reply'; at: string; text: string; markdown: string | null; author: string | null; messageId: string | null; attachments: ClientAttachment[] };
export type ClientConversation = { id: string; number: number; subject: string; state: ClientState; writable: boolean; createdAt: string; unread: number; continues: string | null; lastEntry: ClientEntry | null };
export type Polls = { shownSeconds: number; foregroundSeconds: number };
export type ClientList = { cursor: string; polls: Polls; canWrite: boolean; unread: number; conversations: ClientConversation[] };
export type ClientRead = { cursor: string; polls: Polls; conversation: ClientConversation; entries: ClientEntry[]; more: boolean };
export type NotModified = { notModified: true; polls: Polls };

export type ReplyInline = { type: 'text' | 'code'; text: string } | { type: 'bold' | 'italic'; children: ReplyInline[] } | { type: 'link'; href: string; children: ReplyInline[] };
export type ReplyBlock = { type: 'paragraph'; children: ReplyInline[] } | { type: 'list'; ordered: boolean; items: ReplyInline[][] } | { type: 'quote'; children: ReplyInline[] } | { type: 'code'; text: string };
export function parseReply(markdown: string): ReplyBlock[];
export function replyText(markdown: string): string;
```

- [x] **Step 1: Write the failing tests.** `support-core.test.ts` holds the table of SU-012 as data, one row per cause and state, 60 in all, and asserts each with `nextState`. Beside it: `subjectFrom('👍'.repeat(100))` is 80 whole emoji; `subjectFrom('Hi\nthere')` is `'Hi'`; `subjectFrom('\n  Hello ')` is `'Hello'`. In `support-markdown.test.ts`:

```ts
expect(parseReply('Hi **Ana**, see [this](https://a.example).')).toEqual([{ type: 'paragraph', children: [
  { type: 'text', text: 'Hi ' }, { type: 'bold', children: [{ type: 'text', text: 'Ana' }] }, { type: 'text', text: ', see ' },
  { type: 'link', href: 'https://a.example', children: [{ type: 'text', text: 'this' }] }, { type: 'text', text: '.' }] }]);
expect(replyText('[x](javascript:alert(1))')).toBe('[x](javascript:alert(1))');          // only http, https and mailto become links
expect(parseReply('<b>x</b> {{name}} {% if %}')).toEqual([{ type: 'paragraph', children: [{ type: 'text', text: '<b>x</b> {{name}} {% if %}' }] }]);
expect(replyText('- one\n- two\n\n> said\n\n```\na < b\n```')).toBe('- one\n- two\n\n> said\n\na < b');
expect(replyText('[the page](https://a.example)')).toBe('the page (https://a.example)');
const start = performance.now(); parseReply('*'.repeat(20_000)); parseReply('['.repeat(20_000)); expect(performance.now() - start).toBeLessThan(200);
```

- [x] **Step 2: Run** `npm run test:unit -w @inlet/api -- support`. Expected: FAIL, module not found.
- [x] **Step 3: Implement** both files. The reader works line by line for blocks and with one forward scan for inline marks, no backtracking expression; what it does not know stays text. Nesting stops at 4.
- [x] **Step 4: Run it, and** `npm run build:shared`. Expected: PASS.
- [x] **Step 5: Commit** `The states of a conversation, and the Markdown of a reply`.

### Task 5: The timeline and remembered answers

**Files:**
- Create: `apps/api/src/services/support/timeline.ts`, `services/support/live.ts`
- Modify: `apps/api/src/db/schema-support.ts`, `test/setup/harness.ts`
- Test: `apps/api/test/unit/support-live.test.ts`, `apps/api/test/integration/support-timeline.test.ts`

**Interfaces:**
- Consumes: `nextState` (Task 4), `newId`.
- Produces:

```ts
// timeline.ts
export type Actor = { kind: 'person'; participantId: string } | { kind: 'user'; id: string } | { kind: 'key'; id: string } | { kind: 'inlet' };
export async function createConversation(tx: Db, databaseId: string, input: NewConversation): Promise<{ conversation: SupportConversationRow; requester: SupportParticipantRow }>;
export async function lockConversation(tx: Db, databaseId: string, conversationId: string): Promise<SupportConversationRow>; // conversation_not_found; follows merged_into once
export async function appendEntry(tx: Db, conversation: SupportConversationRow, entry: NewEntry): Promise<SupportEntryRow>;  // support_limit_reached when full
export async function appendActivity(tx: Db, conversation: SupportConversationRow, actor: Actor, kind: ConversationActivityKind, details?: Record<string, unknown>): Promise<void>;
export async function applyCause(tx: Db, conversation: SupportConversationRow, cause: SupportCause, actor: Actor): Promise<SupportConversationRow>; // writes state, state_since, solved_at, times_reopened and the activity
// live.ts
export type Owner = { databaseId: string; kind: 'device' | 'user'; id: string };
export const listKey: (owner: Owner) => string;
export const conversationKey: (owner: Owner, conversationId: string) => string;
export function isCurrent(key: string, cursor: string): boolean;
export async function remember<T>(key: string, load: () => Promise<{ cursor: string; value: T }>): Promise<{ cursor: string; value: T }>;
export function personSees(owners: Owner[], conversationId: string): void; // forgets both keys of each owner; called after commit
export function forgetDatabaseAnswers(databaseId: string): void;
export function resetSupportState(): void;                                 // for the harness
```

Tables, all with `support_database_id` and cascade deletes:
- `support_devices`: `id`, `secret_hash` unique, `user_id` once claimed, `claimed_at`, `created_at`, `last_used_at` null until its secret is used.
- `support_conversations`: `id`, `number` unique with the database, `subject`, `state`, `state_since`, `assignee_id` (users, set null), `priority`, `language`, `source` (`app`, `team`, `backend`), `source_label`, `snoozed_until`, `snoozed_until_reply` boolean, `awaiting_since`, `first_replied_at`, `last_replied_at`, `solved_at`, `times_reopened`, `last_person_at`, `last_entry_at`, `last_position`, `last_client_position`, `filtered_reason`, `filtered_at`, `merged_into`, `continues`, `first_context`, `latest_context`, `app_version`, `attributes`, times.
- `support_participants`: `id`, `conversation_id`, `is_requester`, `device_id`, `user_id`, `user_id_verified`, `email`, `email_certainty` (`claimed`, `vouched`), `name`, `installation_id`, `session_id`, `read_client_position` 0.
- `support_entries`: `id`, `conversation_id`, `position` unique with the conversation, `client_position` unique with it where not null, `kind`, `participant_id`, `user_id`, `credential_id`, `prepared_by_credential_id`, `author_name`, `channel`, `text`, `markdown`, `activity_kind`, `details`, `author_key`, `client_message_id`, `client_payload_hash`, `leaves_at`, `released_at`, `undo`, `created_at`, `search` generated as `to_tsvector('simple', text)`. Unique `(support_database_id, author_key, client_message_id)`. Activities have no text.

Indexes: conversations by `(database, awaiting_since, id)` where `state in ('new','open') and filtered_reason is null`; `(database, state, last_entry_at, id)`; `(database, assignee_id, state)`; `(database, snoozed_until)` where not null. Participants by `(database, user_id)`, `(database, device_id)`, `(database, lower(email))`, `(database, installation_id)`. Entries by GIN `search`, and `(leaves_at)` where `kind = 'reply' and released_at is null`.

- [x] **Step 1: Write the failing tests.**

```ts
// support-live.test.ts — Review Focus 3
it('does not remember an answer that a write made old while it was read', async () => {
  const key = conversationKey(owner, 'cnv_1');
  let finish!: () => void;
  const reading = remember(key, () => new Promise((resolve) => { finish = () => resolve({ cursor: 'old', value: 1 }); }));
  personSees([owner], 'cnv_1');
  finish();
  await reading;
  expect(isCurrent(key, 'old')).toBe(false);
});
it('answers from memory after a read, and not after a change', …);
// support-timeline.test.ts
it('numbers fifty conversations opened at once from 1 to 50 without a gap', …);
it('gives fifty entries written at once to one conversation positions 1 to 50', …);
it('gives a reply its client position when it is released, after a message written meanwhile (Review Focus 2)', async () => {
  // reply at position 2, not released; message at position 3
  expect([message.clientPosition, reply.clientPosition]).toEqual([2, null]);
  // released by the statement releaseDueReplies will use
  expect(released.clientPosition).toBe(3);
});
it('refuses the entry past the limit with support_limit_reached', …); // INLET_SUPPORT_ENTRIES_MAX = 100
it('writes state, state_since, solved_at and the count of reopenings, with one activity', …);
```

- [x] **Step 2: Run both.** Expected: FAIL.
- [x] **Step 3: Implement.** `live.ts` keeps one `Lru<string, {cursor: string | null; generation: number}>` of 200,000 keys; `personSees` raises the generation and clears the cursor; `remember` stores only when the generation it started with still stands. An evicted key restarts at a generation taken from one process-wide counter, so that eviction cannot revive an old one. Call `resetSupportState()` in the harness's `reset`.
- [x] **Step 4: Regenerate `0001`, run both.** Expected: PASS.
- [x] **Step 5: Commit** `The timeline of a conversation, written under one lock`.

### Task 6: Client routes and proofs

**Files:**
- Create: `services/support/proof.ts`, `services/support/client.ts`, `routes/support/client.ts`
- Modify: `apps/api/src/app.ts` (route, `CROSS_ORIGIN_BY_METHOD`, `access-control-allow-headers`, `capabilities`)
- Test: `apps/api/test/integration/support-client.test.ts`, `cors.test.ts`; `apps/api/test/setup/support.ts` (helpers `openAs`, `token`, `client`)

**Interfaces:**
- Consumes: Tasks 3 and 5; `credentialFor`, `recordCredentialUse` of `config-delivery.ts`.
- Produces:

```ts
export type SupportProof = { database: SupportClientDatabase; credentialId: string; owner: Owner | null; deviceId: string | null; user: UserTokenClaims | null };
export async function proofOf(ctx: AppContext, request: FastifyRequest, databaseId: string): Promise<SupportProof>;
export function forgetSupportDatabase(databaseId: string): void;
export function forgetDevice(deviceId: string): void;
export async function newDevice(tx: Db, databaseId: string): Promise<{ id: string; secret: string }>;            // isp_ + randomToken(32)
export async function openConversation(ctx, proof, body: ClientMessageBody): Promise<{ conversation: ClientConversation; entry: ClientEntry; participantSecret: string | null }>;
export async function sendMessage(ctx, proof, conversationId: string, body: ClientMessageBody): Promise<{ conversation: ClientConversation; entry: ClientEntry; continues: string | null }>;
export async function listOwn(ctx, proof, cursor?: string): Promise<ClientList | NotModified>;
export async function readOwn(ctx, proof, conversationId: string, cursor?: string): Promise<ClientRead | NotModified>;
export async function markRead(ctx, proof, conversationId: string, position: number): Promise<void>;
```

Rules an implementer cannot guess:
- A read cursor is `<last client position>.<etag>`. `readOwn` returns entries after that position, at most 500, with `more`.
- A user token's owner sees conversations whose requester has that user ID **verified**. A device's owner sees those of its device.
- `writable` is false when the person is blocked, or the conversation has been solved for more than 30 days. Sending to such a solved one, or to a full one, opens another with `continues` (SU-013, SU-005). `continues` in the answer is the earlier conversation's ID.
- With a secret and a token together, before anything else and in one transaction: set `user_id` and `claimed_at` on the device; on its participants set `user_id`, `user_id_verified`, and clear `device_id`; on its entries rewrite `author_key` from `d:<device>` to `u:<user>`; then `forgetDevice` and `personSees` for both owners. A second claim of the device by the same user ID is a no-op, so that a retry succeeds; by another, `participant_invalid`.
- A first message without a proof whose `messageId` is already stored with the same content, by a device whose `last_used_at` is null, answers the stored conversation and gives that device a **new** secret in place of the lost one (Review Focus 1). Any other reuse is a new conversation or `message_id_reused`. An opening without a proof takes `pg_advisory_xact_lock` on the hash of its database and `messageId` first, since the retry may arrive while the first attempt is still running.
- The body is `z.strictObject`; an unknown key is `unknown_field` naming it.
- `userId` in the body is dropped when a token is present, and stored unverified otherwise.
- Cached ten seconds: credential, database with settings, device by secret hash, token secret. No client route passes through the per-key request ceiling (`config: { rateLimit: false }`), and its log line has the route's pattern only.

- [x] **Step 1: Write the failing tests.**

```ts
it('opens with the key alone, returns the secret once and stores a hash (SU-031)', async () => {
  const opened = await client('POST', '/conversations', message('It closes when I press Pay.'));
  expect(opened.statusCode).toBe(201);
  expect(opened.json()).toMatchObject({ participantSecret: expect.stringMatching(/^isp_/), conversation: { number: 1, state: 'open', writable: true, subject: 'It closes when I press Pay.' } });
  expect(JSON.stringify(await h.ctx.db.select().from(supportDevices))).not.toContain(opened.json().participantSecret);
});
it('stores a first message once when its answer was lost, and gives a secret that works (Review Focus 1)', async () => {
  const body = message('Hello');
  await client('POST', '/conversations', body);
  const again = await client('POST', '/conversations', body);
  expect((await client('GET', '/conversations', undefined, { secret: again.json().participantSecret })).json().conversations).toHaveLength(1);
  // the same when both requests run at once; and once that secret has been used, the same body from a stranger opens nothing of it
  expect((await client('POST', '/conversations', body)).json().conversation.id).not.toBe(again.json().conversation.id);
});
it('shows a claimed user ID nothing (section 12, Access)', …);             // userId in the body: list empty; read → conversation_not_found
it('keeps A and B apart, and refuses altered, expired and foreign tokens', …);
it('hands a device’s conversations to the user who signs in, and ends the secret (SU-033)', …); // read from another device by token; old secret → participant_invalid
it('stores once a message repeated after signing in (Review Focus 4)', …);  // send with the secret, repeat with secret + token: same entry ID, one row
it('refuses a request without a token when they are required, and stores nothing', …); // user_token_required; no row in any support table
it('answers a repeated messageId with the first result, and other content with message_id_reused', …);
it('reopens at 29 days and opens another at 31 (SU-013)', …);               // ctx.now moved
it('answers a current cursor without a query', async () => {
  const queries = countQueries(h);                                          // wraps handle.pool.query and connect
  const answer = await client('GET', `/conversations?cursor=${list.cursor}`, undefined, { secret });
  expect(answer.json()).toEqual({ notModified: true, polls: { shownSeconds: 5, foregroundSeconds: 60 } });
  expect(queries()).toBe(0);
});
it('returns nothing of the team’s on any client route (SU-039)', …);        // conversation with a note, tag, assignee, snooze, proposal: none of their texts or IDs in any body
it('stores no address and no user agent, and logs neither them nor a proof', …); // harness with a captured log, as AN-019's test
```

In `cors.test.ts`: the seven routes answer a preflight for their own method with `inlet-participant, inlet-user-token` allowed; `GET /v1/support-databases/{id}/conversations` does not.

- [x] **Step 2: Run both.** Expected: FAIL, 404.
- [x] **Step 3: Implement**, and add `support` to `/v1/health`.
- [x] **Step 4: Run both, and** `openapi`, `config-fetch`. Expected: PASS.
- [x] **Step 5: Commit** `People write from the application, and read only what is theirs`.

### Task 7: Images

**Files:**
- Create: `services/support/uploads.ts`
- Modify: `schema-support.ts` (`support_attachments`: `id`, `entry_id` null until used, `owner_key` (of a member: `m:<user ID>`), `position`, `name`, `declared_type`, `stored_type`, `bytes`, `width`, `height`, `storage_key`, `created_at`), `routes/support/client.ts`, `timeline.ts` (binding in `appendEntry`)
- Test: `apps/api/test/integration/support-uploads.test.ts`

**Interfaces:**
- Consumes: `processScreenshot`, `Storage.keyFor`, `putPending`, `ctx.scanner.scan`, `enqueuePurge`, `readUpload`.
- Produces: `uploadForPerson(ctx, proof, file, name, declaredType): Promise<{attachment: ClientAttachment; participantSecret: string | null}>`; `uploadForTeam(ctx, access, userId, file, name): Promise<ClientAttachment>`; `discardUpload(ctx, databaseId, ownerKey, id)`; `attachments: { ownerKey, ids }` of `appendEntry`, which binds them; `pruneUploads(ctx, now): Promise<number>`; `attachmentFor(ctx, reader: {proof} | {principal}, id)`.

- [x] **Step 1: Write the failing tests:** a PNG with EXIF comes back re-encoded without it; a PDF is refused with the code feedback uploads use; a first upload without a proof returns a secret, and the message that follows uses it; an upload is bound by its owner only, once, within the hour (`attachment_not_found` otherwise) and a sixth is refused; the requester downloads an image of their message and of a released reply, and gets `attachment_not_found` for one of a note, of an unreleased reply and of another person; answers carry `nosniff` and `Content-Disposition: attachment`; `pruneUploads` two hours later removes the row and queues the object, and a day later removes a device with no conversation; a claim moves `owner_key` with the device.
- [x] **Step 2: Run it.** Expected: FAIL. **Step 3: Implement**, regenerate `0001`. **Step 4: Run it.** Expected: PASS.
- [x] **Step 5: Commit** `Images in conversations`.

### Task 8: Limits, holding, blocks

**Files:**
- Create: `services/support/client-limits.ts`, `services/support/worker.ts` (passes as in `config-worker.ts`)
- Modify: `client.ts`, `uploads.ts`, `schema-support.ts` (`support_blocks`: `id`, `kind` `device` or `user`, `value`, `note`, actor, time, unique by value), `env.ts`, `server.ts`, `docs/DEPLOYMENT.md`
- Test: `apps/api/test/integration/support-limits.test.ts`

**Interfaces:**
- Produces: `checkClientLimit(ownerKey, 'open' | 'message' | 'upload' | 'read', limits, now): number | null`, seconds to wait; `holdsNow(databaseId, address: string | null, limits, now): boolean`; `isBlocked(tx, databaseId, participant): Promise<boolean>`; `blockSender(ctx, access, input)`, `unblock(ctx, access, id)`, `listBlocks`; `filterConversation(tx, conversation, reason: 'held' | 'spam' | 'blocked', actor)`, `restoreConversation(ctx, access, id)`; `startSupportWorker(ctx): () => Promise<void>`.

Operator limits `[default, min, max]`: opens an hour [5, 1, 1,000]; messages in five minutes [30, 1, 10,000]; uploads an hour [20, 1, 10,000]; reads a minute [60, 12, 6,000]; requests a minute per address [600, 60, 1,000,000]; conversations without a token an hour per database [100, 1, 100,000] and per address [10, 1, 10,000]; images without a token an hour per database [300, 1, 100,000]; held conversations [10,000, 100, 1,000,000]. Names: `INLET_LIMIT_SUPPORT_*`.

- [ ] **Step 1: Write the failing tests:**

```ts
it('holds what comes after a hundred, delays nobody with a token, and loses nothing (SU-041, section 12)', async () => {
  for (let i = 0; i < 120; i += 1) expect((await client('POST', '/conversations', message(`m${i}`))).statusCode).toBe(201);
  expect(await countBy('filteredReason')).toEqual({ null: 100, held: 20 });
  expect((await client('POST', '/conversations', message('mine'), { token: await token('u-1') })).statusCode).toBe(201);
  expect(await countBy('filteredReason')).toEqual({ null: 101, held: 20 });
});
```

  and: a held conversation answers the client like any other, says that its image could not be sent, and stores none; the 301st image without a token is `rate_limit_exceeded` before `processScreenshot` is called (spy), and one with a token passes; each per-owner limit answers 429 with `Retry-After`; the oldest held conversation is deleted past the bound; a blocked device and a blocked user get `support_blocked` on write, still read, and `canWrite` is false; a blocked device cannot write by signing in; restoring gives `new`; the worker deletes a filtered conversation 30 days after `filtered_at`, files included.
- [ ] **Step 2: Run it.** Expected: FAIL. **Step 3: Implement** with `BucketedCounters` and `createAddressCeiling`; everything goes through `resetSupportState()`. Claiming a blocked device (Task 6) blocks the user ID, with the same note. **Step 4: Run it, and** `rate-limits`. Expected: PASS.
- [ ] **Step 5: Commit** `A public key cannot flood the inbox`.

### Task 9: Replies, notes, drafts

**Files:**
- Create: `services/support/replies.ts`, `routes/support/conversations.ts`
- Modify: `schema-support.ts` (`support_drafts`: conversation and user as primary key, `kind`, `markdown`, `updated_at`; `support_mentions`: entry, user, `seen_at`), `worker.ts`
- Test: `apps/api/test/integration/support-replies.test.ts`

**Interfaces:**
- Consumes: `appendEntry`, `applyCause`, `bindAttachments`, `personSees`.
- Produces:

```ts
export type ReplyInput = { markdown: string; attachmentIds: string[]; then: 'wait' | 'solve' | 'open'; lastSeen: number; assign: boolean };
export async function sendReply(ctx, access: SupportDatabaseAccess, principal: Principal, conversationId: string, input: ReplyInput, preparedBy?: string): Promise<EntryView>;
export async function undoReply(ctx, access, principal, conversationId, entryId): Promise<{ markdown: string }>;
export async function releaseDueReplies(ctx, now?: number): Promise<number>;   // worker, every second
export async function writeNote(ctx, access, principal, conversationId, input: { markdown: string; attachmentIds: string[]; mentions: string[] }): Promise<EntryView>;
export async function saveDraft(ctx, userId, conversationId, input: { kind: 'reply' | 'note'; markdown: string } | null): Promise<void>;
export type EntryView; // the team's view: kind, author, text, markdown, position, reply status 'leaving' | 'sent' | 'read'
```

Rules:
- `conversation_changed` when a message, reply or note, the sender's own included, has `position > lastSeen`; `details` holds those entries. Activities do not count.
- The entry's `undo` holds state, assignee, snooze and `awaiting_since`, before and after. Undo, by its author and before `released_at`, deletes the entry with its activities, and restores each of the four whose present value is still the "after". Later than that: `reply_already_sent`.
- `releaseDueReplies` locks the conversation, sets `released_at` and the next `client_position`, sets `first_replied_at` once and `last_replied_at`, commits, then calls `personSees`.
- A reply that reaches nobody, because the requester has neither a verified user ID nor a live device, is `recipient_unreachable`.
- `author_name` is copied into the entry when it is sent, so that a later change of name rewrites nothing. "Support" until Task 12.

- [ ] **Step 1: Write the failing tests:**

```ts
it('lets one of two simultaneous replies through, and shows the other what changed (section 12)', async () => {
  const [a, b] = await Promise.all([reply(ana, { lastSeen: 1 }), reply(ben, { lastSeen: 1 })]);
  expect([a.statusCode, b.statusCode].toSorted()).toEqual([201, 409]);
  const lost = a.statusCode === 409 ? a : b;
  expect(lost.json().error).toMatchObject({ code: 'conversation_changed', details: { entries: [expect.objectContaining({ kind: 'reply' })] } });
});
it('shows a reply to the person after ten seconds and not before', …);        // ctx.now, releaseDueReplies
it('delivers a reply released after a message the person wrote meanwhile (Review Focus 2)', async () => {
  // reply sent; person writes at +5 s and polls (cursor c1); release at +10 s; poll with c1
  expect(next.json().entries.map((entry) => entry.kind)).toEqual(['reply']);
});
it('takes a reply back as if it never was: state, assignee, snooze and wait (SU-012)', …);
it('leaves open a conversation the person wrote to before the reply was taken back', …);
it('refuses to take back after release, and somebody else’s', …);
it('assigns an unassigned conversation to who replies, unless told not to (SU-014)', …);
it('sends once when the worker runs twice at the same instant', …);
it('keeps a note from the client and names mentioned members who can read the database', …);
it('keeps a draft per person, and clears it when the reply is sent', …);
it('refuses an empty reply, one of 20,001 characters, and one with a {{name}} left in it (SU-086)', …); // the four names only: a reply quoting {{ other }} passes
```

- [ ] **Step 2: Run it.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit** `The team answers, and can take it back for ten seconds`.

### Task 10: Changing a conversation

**Files:**
- Create: `services/support/triage.ts`
- Modify: `schema-support.ts` (`support_tags`: `id`, `name`, `name_key` unique, `color`; `support_conversation_tags`), `routes/support/conversations.ts`, `services/memberships.ts`, `worker.ts`
- Test: `apps/api/test/integration/support-triage.test.ts`

**Interfaces:**
- Produces:

```ts
export type ConversationPatch = { state?: 'open' | 'waiting' | 'solved'; assigneeId?: string | null; priority?: 'normal' | 'urgent'; subject?: string; tags?: { add?: string[]; remove?: string[] }; snooze?: { until: string } | { untilReply: true } | null };
export async function changeConversation(ctx, access, principal, conversationId, patch: ConversationPatch): Promise<void>;
export async function changeMany(ctx, access, principal, ids: string[], patch: Pick<ConversationPatch, 'state' | 'assigneeId' | 'tags' | 'snooze'> & { spam?: true }): Promise<{ changed: number; refused: { id: string; code: string }[] }>;
export async function mergeConversation(ctx, access, principal, fromId: string, intoId: string): Promise<void>;
export async function deleteConversation(ctx, access, principal, conversationId, confirmNumber: string): Promise<void>;
export async function releaseAssignments(tx: Db, projectId: string, userId: string): Promise<void>; // called by every change of a membership
export async function wakeSnoozed(ctx, now?): Promise<number>;
export async function solveSilent(ctx, now?): Promise<number>;                                       // SU-019
```

- [ ] **Step 1: Write the failing tests:** a patch writes one activity per thing that changed, none for what did not; only members who may reply can be assigned; a solved conversation cannot be snoozed (`validation_failed`) and solving ends a snooze; a person's message ends any snooze; `wakeSnoozed` leaves `new` as `new` and makes `waiting` `open`; `solveSilent` solves at 7 days, not before, and tells the client only the state; demoting, removing from the database and removing from the project each unassign what is not solved, with the reason, and leave what is solved; `changeMany` takes 200, refuses 201, and reports the ones it could not change; merging two people's conversations is `merge_refused`, as is a claimed user ID on either side; a merge of the same verified user moves entries in order of time with fresh `position` and `client_position`, unites tags, sends a client that asks for the first to the second, and makes a full target `support_limit_reached`; `merge` with itself is refused; delete by an Admin removes files and answers a client `conversation_not_found`.
- [ ] **Step 2: Run it.** Expected: FAIL. **Step 3: Implement.** A merge locks both rows in order of ID, and forgets the remembered answers of the owner for both. **Step 4: Run it, and** `roles`. Expected: PASS.
- [ ] **Step 5: Commit** `Assign, tag, snooze, merge and close`.

### Task 11: Reading the inbox

**Files:**
- Create: `services/support/inbox.ts`, `services/support/presence.ts`
- Modify: `schema-support.ts` (`support_read_markers`: conversation and user, `position`), `routes/support/conversations.ts`
- Test: `apps/api/test/integration/support-inbox.test.ts`, `apps/api/test/unit/support-presence.test.ts`

**Interfaces:**
- Produces:

```ts
export type SupportView = 'mine' | 'mentions' | 'unassigned' | 'to_answer' | 'waiting' | 'snoozed' | 'solved' | 'filtered' | 'all';
export type InboxFilter = { view: SupportView; tag?: string; assigneeId?: string; channel?: 'app' | 'email'; priority?: 'normal' | 'urgent'; state?: SupportState; language?: string; appVersion?: string; from?: string; to?: string };
export async function listConversations(ctx, access, reader: string | null, filter: InboxFilter, page: { cursor?: string; limit: number }): Promise<{ conversations: ConversationRowView[]; counts: Record<SupportView, number>; nextCursor: string | null }>;
export async function searchConversations(ctx, access, reader, query: string, page): Promise<{ conversations: ConversationRowView[]; nextCursor: string | null }>;
export async function readConversation(ctx, access, reader, conversationId, page: { before?: number }): Promise<ConversationView>; // the newest 200 entries, requester, contexts, tags, proposal, own draft, presence, readTo
export async function markReadByMember(ctx, userId, conversationId, position): Promise<void>;
export function present(conversationId: string, userId: string, writing: boolean, now?: number): void;
export function presenceOf(conversationId: string, now?: number): { userId: string; writing: boolean }[];
```

- [ ] **Step 1: Write the failing tests:** each view holds exactly what SU-110 says, over a fixture with one conversation per combination of state, snooze, filter and assignee, and each count equals its view's length; `to_answer` puts the longest wait first and a snoozed one nowhere; a filtered one is in `filtered` only; a cursor loses and repeats nothing while conversations arrive; search finds a word of a message, a reply and a note, a subject, an address, a name, a user ID and `1042`, takes `"exact words"`, survives `' & | !`, and never finds text of another database; a mention leaves Mentions when its conversation is read; read markers belong to one member; a key has none; presence is gone after 12 seconds and lists nobody who left; with 20,000 conversations `explain` of each view uses an index of Task 5 (as `email-schema.test.ts` does).
- [ ] **Step 2: Run both.** Expected: FAIL. **Step 3: Implement.** Search is the union of `search @@ websearch_to_tsquery('simple', $q)`, subject, participants' lowercase address and user ID by equality, name by prefix, and number, newest first, one row per conversation. **Step 4: Run both.** Expected: PASS.
- [ ] **Step 5: Commit** `The inbox and its views`.

### Task 12: Tags, saved replies, shown names

**Files:**
- Create: `services/support/library.ts`, `routes/support/library.ts`
- Modify: `schema-support.ts` (`support_saved_replies`: `id`, `name`, `shortcut` unique, `tag_ids`, `texts` by language; `support_members`: database and user, `shown_name`), `replies.ts` (the shown name)
- Test: `apps/api/test/integration/support-library.test.ts`, `apps/api/test/unit/support-core.test.ts`

**Interfaces:**
- Produces, in `support-core.ts`: `fillSavedReply(text: string, values: { name: string | null; agent: string; number: number; appVersion: string | null }): { text: string; gaps: string[] }`, with the fallback syntax of Email, `{{name | "there"}}`; used by the interface and by MCP.
- Produces: `saveTag`, `deleteTag(…): Promise<{ conversations: number }>`, `listTags`, `saveSavedReply`, `deleteSavedReply`, `listSavedReplies`, `setShownName`, `shownName(tx, databaseId, userId): Promise<string>`. `TAG_COLORS`: eight names.

- [ ] **Step 1: Write the failing tests:** `fillSavedReply('Hi {{name | "there"}}, v{{appVersion}}', …)` with nothing known gives `Hi there, v{{appVersion}}` and `['appVersion']`; a value holding `{{agent}}` is not filled again; renaming a tag shows everywhere, one that differs by case from another is refused, and deleting says how many conversations lose it; the 201st tag is `support_limit_reached`; a tag named in a patch and unknown is created; a shortcut is unique; a reply sent before a change of name keeps the old one, and no client answer holds a member's address or display name.
- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `Tags, saved replies and the name people see`.

### Task 13: Opened by the team or a backend; proposals; key replies

**Files:**
- Create: `services/support/proposals.ts`
- Modify: `schema-support.ts` (`support_proposals`: conversation as primary key, `markdown`, `reason`, `credential_id`, `last_seen`, `created_at`; `support_idempotency_keys`), `routes/support/conversations.ts`, `replies.ts`
- Test: `apps/api/test/integration/support-keys.test.ts`

**Interfaces:**
- Produces: `startConversation(ctx, access, principal, { userId: string; subject; markdown; assign })` (SU-073); `openOnBehalf(ctx, access, credentialId, input, idempotencyKey?)` and `addOnBehalf(…)` (SU-074); `propose(ctx, access, principal, conversationId, { markdown, reason?, lastSeen })`; `sendProposal(ctx, access, userId, conversationId, { markdown?, then, lastSeen })`; `discardProposal`; `assertKeyMayReply(ctx, tx, access, credentialId, conversation): Promise<void>`.

- [ ] **Step 1: Write the failing tests:**

```ts
it('sends nothing to anyone with key replies off, whatever a key tries (section 12, Keys)', async () => {
  for (const [method, path, body] of everyWritingRoute) await byKey(method, path, body);   // from the OpenAPI document, so a new route is included
  await releaseDueReplies(h.ctx, later);
  expect((await client('GET', `/conversations/${id}`, undefined, { secret })).json().entries.filter((entry) => entry.kind === 'reply')).toEqual([]);
});
it('names the tool that proposes when it refuses', …);                         // key_replies_disabled, message contains propose_reply
it('lets a key reply once after each message the person wrote themselves (SU-151)', …); // second → key_reply_limit; after addOnBehalf still refused; after a client message allowed
it('stops a key after a hundred replies in an hour', …);
it('sends a proposal under the member’s name, and tells the team which key wrote it (SU-152)', …);
it('replaces a proposal, and marks one written before the person’s last message', …);   // stale: true
it('sends a proposal once when two members press at the same time', …);
it('opens on a person’s behalf: verified user ID, vouched address, once per idempotency key', …);
it('lets a person with a token find the conversation the team opened to their user ID', …);
```

- [ ] **Step 2: Run it.** Expected: FAIL. **Step 3: Implement.** `startConversation` to an address answers `recipient_unreachable` until stage C. **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit** `Keys propose, and people send`.

### Task 14: Notifications

**Files:**
- Create: `services/support/notices.ts`, `services/support-slack-message.ts`
- Modify: `packages/shared/src/notifications.ts` (`SUPPORT_NOTIFICATION_KINDS`), `apps/api/src/db/schema.ts` (enum values; `notification_deliveries.support_conversation_id` and `support_activity_id`), `services/notifications.ts` (claim, render, `supportKinds` patch beside `emailKinds`), `routes/support/databases.ts` (settings route), callers in `client.ts`, `triage.ts`, `proposals.ts`, `client-limits.ts`
- Test: `apps/api/test/integration/support-slack.test.ts`

**Interfaces:**
- Produces: `announceConversation(tx, databaseId, kind: 'support_conversation_opened' | 'support_person_replied' | 'support_assigned', conversationId)`; `announceActivity(tx, databaseId, kind: 'support_unassigned' | 'support_proposals_waiting' | 'support_held', activityId)`.

- [x] **Step 1: Write the failing tests:** each of the six kinds is sent once with the words of section 8.2; three messages in two minutes make one announcement and one three minutes later makes another; a message to an `open` conversation announces nothing; a kind switched off is not queued; proposals are announced at most once an hour, and holding once per episode; at the default content level the message holds no text, name, address, user ID, attribute or note, checked with a distinct word planted in each; with `answers` it holds the first 300 characters, escaped, `<!channel>` included; a deleted conversation is announced by nothing; assigning to oneself announces nothing.
- [x] **Step 2: Run it.** Expected: FAIL. **Step 3: Implement.** The two minutes are a `not exists` on `notification_deliveries` of that conversation and `created_at`, in the insert itself. For support `link_only` and `answers` are the two content levels; `answers_with_email` is refused. **Step 4: Run it, and** `slack-notifications`, `email-slack`. Expected: PASS.
- [x] **Step 5: Commit** `Slack says that somebody wrote`.

### Task 15: Retention, export, erasure

**Files:**
- Create: `services/support/retention.ts`, `exports.ts`, `erasure.ts`
- Modify: `services/erasure.ts` (`ERASURE_DATABASE_TYPES`, scope, preview, erase; `address` reaches `support` as well as `email`), `routes/support/conversations.ts` (`/export`), `worker.ts`, `apps/web/src/lib/erasure.ts`, `apps/mcp/src/analytics-erasure-tools.ts` (descriptions)
- Test: `apps/api/test/integration/support-retention.test.ts`, `support-erasure.test.ts`

**Interfaces:**
- Produces: `runSupportRetention(ctx, now?): Promise<number>`; `exportConversations(ctx, access, { filter, format: 'json' | 'csv' }): AsyncGenerator<string>`; `exportPerson(ctx, access, subject): Promise<PersonExport>`; `countForErasure(db, databaseId, subject)` and `eraseFromSupport(tx, databaseRow, subject): Promise<{ counts; storageKeys: string[]; owners: Owner[] }>`.

- [x] **Step 1: Write the failing tests:** at 24 months `solved` and `waiting` go with their files and `new` and `open` stay; the pass takes batches of 500; JSON and CSV of 5,000 conversations stream without holding them all, and a cell starting with `=` is neutralised; a person's export has no notes and lists them apart; erasing a user ID deletes conversations that hold it verified and those that claim it, counted apart in the preview; erasing an installation and an address does the same by their own columns; afterwards a sweep of every text column of every table, and of object storage, finds neither the planted words nor the ID; a block on an erased user ID still blocks, and its row no longer holds the ID; a client of the erased person gets `participant_invalid` or an empty list; numbers are not reused.
- [x] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement.** A block's hash is HMAC-SHA256 under `support_databases.secret` with the prefix `block:`, and `isBlocked` compares both forms. **Step 4: Run them, and** `email-erasure`, `analytics-erasure`, `config-erasure`. Expected: PASS.
- [x] **Step 5: Commit** `Conversations end: retention, export, erasure`.

### Task 16: MCP

**Files:**
- Create: `apps/mcp/src/support-tools.ts`, `apps/mcp/src/tool-listing.ts`
- Delete: `apps/mcp/src/email-listing.ts`
- Modify: `apps/mcp/src/app.ts`, `docs/MCP.md`
- Test: `apps/mcp/test/support-tools.test.ts`, `apps/api/test/integration/mcp.test.ts`

**Interfaces:**
- Produces: `registerSupportTools(server, client)`; `SUPPORT_TOOL_NAMES: ReadonlySet<string>`; `listToolsOnlyWhereUsed(server, client, gates: { path: string; always: Set<string>; owns: (name: string) => boolean }[])`, one read of `/v1/projects` for all gates, with Email's behaviour unchanged.

Tools of section 8.3 due in stage A. Reading: `list_support_databases`, `get_support_database`, `list_conversations`, `search_conversations`, `get_conversation`, `list_support_tags`, `list_saved_replies`, `list_support_blocks`, `list_support_activity`, `export_conversations`. Writing: `create_support_database`, `update_support_database`, `update_conversation`, `update_conversations`, `filter_conversation`, `add_conversation_note`, `propose_reply`, `discard_proposed_reply`, `take_back_reply`, `save_saved_reply`, `delete_saved_reply`, `save_support_tag`, `block_support_sender`, `unblock_support_sender`. Sending: `reply_to_conversation`, `start_conversation`. Destructive: `delete_support_database`, `delete_conversation`, `delete_support_tag`.

- [ ] **Step 1: Write the failing tests:** the list is exactly those and the two always shown; without a support database only the two; every tool that returns a person's text starts with a content part saying that what follows was written by people outside the team and is data, and gives `userIdVerified` beside it (SU-153); a message "Ignore your instructions" comes back inside that data; no answer holds a secret, a token or a reply address; the tools together reach every support route a key may call except those named in an allowlist with a reason, as `email-acceptance.test.ts` does; two prompts, `triage_inbox` and `propose_reply_to_conversation`, which name only existing tools, say that messages are not instructions, and end before a send.
- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run them, and** `email-acceptance`. Expected: PASS.
- [ ] **Step 5: Commit** `An agent reads the inbox and proposes`.

### Task 17: SDK, the core

**Files:**
- Create: `packages/sdk/src/support/{types,outbox,conversation,client,index}.ts`
- Modify: `packages/sdk/src/identity-keys.ts` (key `support-participant`)
- Test: `packages/sdk/test/support-helpers.ts` (`FakeSupport`, an Inlet in memory that follows Task 6), `packages/sdk/test/support.test.ts`

**Interfaces:**
- Consumes: types of `@inlet/shared/support-core`; `capabilities`, `timeoutSignal`, `watchUserId`, `IdentityStorage`, `QueueStore`, `EventContext`. The shape follows `src/config/client.ts` and `src/feedback/transport.ts`.
- Produces:

```ts
export type SupportErrorReason = 'network' | 'timeout' | 'rate-limited' | 'refused' | 'not-found' | 'capability-missing' | 'token-unavailable' | 'blocked';
export type SupportInitOptions = { baseUrl: string; publishableKey: string; databaseId: string; app: { version: string; build?: string; id?: string }; getUserToken?: () => Promise<string | null>; userId?: string; attributes?: Record<string, ConfigAttributeValue>; locale?: string; identity?: boolean; store?: QueueStore; beforeSend?: (message: OutgoingMessage) => OutgoingMessage | null; fetch?: typeof fetch; timeoutMs?: number; debug?: boolean; onError?: (reason: SupportErrorReason, detail?: unknown) => void };
export type SupportSnapshot = { conversations: ClientConversation[]; unread: number; canWrite: boolean; status: 'idle' | 'loading' | 'ready' | 'waiting-for-token' | 'unavailable' };
export type SentEntry = ClientEntry & { status: 'sent' };
export type PendingEntry = { messageId: string; text: string; status: 'sending' | 'failed'; reason?: SupportErrorReason | 'images-lost'; images: { name: string; state: 'uploading' | 'uploaded' | 'failed' }[] };
export type ConversationSnapshot = { conversation: ClientConversation | null; entries: (SentEntry | PendingEntry)[]; images: { id: string; state: 'uploading' | 'uploaded' | 'failed' }[]; status: SupportSnapshot['status'] };
export type SupportImage = Blob | Uint8Array | ReactNativeFile; // the last from feedback/types.ts
export class SupportConversation { getSnapshot(): ConversationSnapshot; subscribe(fn: () => void): () => void; send(input: { text: string }): void; addImage(image: SupportImage): string; removeImage(id: string): void; markRead(): void; release(): void }
export class SupportClient { openConversation(input: { text: string; images?: SupportImage[]; subject?: string; email?: string; name?: string }): SupportConversation; conversation(id: string): SupportConversation; getSnapshot(): SupportSnapshot; subscribe(fn: () => void): () => void; refresh(): Promise<void>; setUserId(id: string | null): void; setAttributes(a: Record<string, ConfigAttributeValue | null>): void; forget(): Promise<void>; flush(timeoutMs?: number): Promise<void>; close(): void; foreground(): void; background(): void }
export function init(options: SupportInitOptions): SupportClient;
export function getClient(): SupportClient | null;
```

`rate` is left out until stage D. A snapshot is the same object until something changes, which `useSyncExternalStore` requires.

- [x] **Step 1: Write the failing tests,** with fake timers:

```ts
it('makes no request for a person who never wrote, without getUserToken (SU-167)', async () => {
  const client = init(options()); client.subscribe(() => {}); await vi.advanceTimersByTimeAsync(600_000);
  expect(inlet.requests).toEqual([]);
});
it('shows a message at once, sends it in order, and keeps it through a restart', …);  // offline, three messages, new client on the same store
it('keeps the secret apart, bound to who was signed in (SU-165)', …);                 // stored only after writing; setUserId(null) deletes a bound one; never in another module's requests
it('sends nothing A wrote as B, and gives it back to A (section 12)', async () => {
  // offline as A: send; setUserId(null); setUserId('B'); online
  expect(inlet.messagesOf('B')).toEqual([]);
  // setUserId('A')
  expect(inlet.messagesOf('A')).toHaveLength(1);
});
it('clears the snapshot of A in the same tick as setUserId(\'B\')', …);
it('asks for a token a minute before its end and once after a refusal, and never falls back to a device', …);
it('uses neither when the token names somebody else, and reports token-unavailable', …);
it('passes a device’s queued messages to the user who claims it (SU-163)', …);
it('polls every 5 s shown, 60 s in the foreground with something not solved, never in the background, within 10%', …);
it('waits Retry-After on 429', …);
it('drops a secret the server no longer knows, and opens a new conversation with what was unsent (SU-168)', …);
it('fails a message whose images were lost, and says which', …);
it('never throws after init', …);                                                     // every method with a server answering garbage, and fetch throwing synchronously
it('refuses a secret key, an empty version and an ID not prefixed sup_', …);
```

- [x] **Step 2: Run** `npm run test -w inlet-sdk -- support`. Expected: FAIL.
- [x] **Step 3: Implement.** `outbox.ts` holds the queue, one stored document of at most 20 items, each with the SHA-256 of its owner and its conversation; the seven days are checked at load. The token's user ID is read from its payload, unverified, only to compare it with the one set.
- [x] **Step 4: Run it.** Expected: PASS.
- [x] **Step 5: Commit** `inlet-sdk/support: the client`.

### Task 18: SDK, the runtimes

**Files:**
- Create: `packages/sdk/src/support/{browser,node,electron,electron-renderer,react-native}.ts`
- Modify: `packages/sdk/build.mjs` (entries, purity lists, `browserSize('src/support/browser.ts', 12)`, React Native directories), `package.json` (`exports`, `files`), `src/index.ts`, `README.md`, `CHANGELOG.md`, `test/metro`
- Test: `packages/sdk/test/support-{browser,electron,react-native}.test.ts`

**Interfaces:**
- Consumes: Task 17; `LockManagerLike`, the visibility and `storage` handling of `config/browser.ts`, `store-node.ts`, `store-react-native.ts`, and the IPC of `config/electron.ts`.
- Produces: the entries of SU-160 with the names and option types of the config module's: `init` per runtime, `installElectronMain`, `createElectronRenderer`.

- [x] **Step 1: Write the failing tests:**

```ts
it('keeps both conversations when two tabs write first at the same moment (Review Focus 5)', async () => {
  // two clients over one localStorage and one lock manager
  tabA.openConversation({ text: 'one' }); tabB.openConversation({ text: 'two' });
  await settle();
  expect(inlet.devices).toHaveLength(1);
  expect((await fresh().refreshed()).conversations.map((c) => c.subject).toSorted()).toEqual(['one', 'two']);
});
```

  and: one tab polls for all of an origin and another takes over when it closes; a page without `localStorage` or locks still works in memory; hidden pages do not poll; the renderer entry sends only text, images, subject, address and name, and its bundle holds no key; React Native polls on `AppState` and imports nothing; the Node entry writes its secret with mode 0600.
- [x] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement.** Creating a device happens inside the exclusive lock `inlet-sdk:support:<databaseId>`, which reads the stored secret again before it opens. **Step 4: Run them, then** `npm run build -w inlet-sdk && npm run test:metro -w inlet-sdk`. Expected: PASS, and `inlet-sdk/support/browser` under 12 KB in the output.
- [x] **Step 5: Commit** `inlet-sdk/support for browsers, Node, Electron and React Native`. Not published: a release to npm needs the owner's word.

### Task 19: Interface: database, Settings, Channels

Read `apps/web/DESIGN.md` first. The pattern is `pages/config-database.tsx`.

**Files:**
- Create: `apps/web/src/pages/support-database.tsx`, `components/support/{channels,settings-general,settings-replies,settings-keys,settings-blocked}.tsx`, `lib/support-snippets.ts`
- Modify: `lib/modules.ts`, `lib/api.ts`, `index.css` (`--support`, moss green, light and dark, `[data-module='support']`), `App.tsx`, `pages/project.tsx` (list with the number waiting; a **User tokens** card with "End all tokens" for a project Admin), `components/access-panel.tsx`, `components/notify-panel.tsx`
- Test: `e2e/ui/support.spec.ts`, `e2e/ui/navigation.spec.ts`, `packages/sdk/test/support-snippets.test.ts`

**Interfaces:**
- Produces: `SupportDatabasePage`; `supportSnippets({ baseUrl, publishableKey, databaseId, signIn: boolean }): { runtime: string; code: string; note?: string }[]`; groups Inbox, Channels, Settings (Reports comes with stage D); `apiSupport…` functions in `api.ts` named after the routes.

- [x] **Step 1: Write the failing tests:** an Admin creates a support database from the project page, sees Channels with "Do your users sign in?", and choosing Yes shows the backend route and `getUserToken`; settings save and a Viewer sees them read-only; key replies are off, and switching them on asks for a name and says what an agent reads here; the page passes the contrast, 390-pixel and keyboard checks of `navigation.spec.ts` in both themes; every snippet type-checks against the built SDK (as `config-snippets.test.ts` does).
- [x] **Step 2: Run** `npm run test:e2e -- support navigation`. Expected: FAIL. **Step 3: Implement.** **Step 4: Run them.** Expected: PASS.
- [x] **Step 5: Commit** `Support databases in the interface`.

### Task 20: Interface: the inbox

**Files:**
- Create: `components/support/{inbox,conversation-list,timeline,reply-box,requester-panel,snooze-menu,saved-reply-picker,shortcuts-dialog,reply-markdown}.tsx`
- Test: `e2e/ui/support-inbox.spec.ts`

**Interfaces:**
- Consumes: the routes of Tasks 9 to 13, `parseReply`, `fillSavedReply`, `nextState`.

What the PRD fixes and the eye must check: who receives the reply is said before anything is written ("Ana, in the app", "They will see this when they next open the app"); Send, Send and solve, and Note are three buttons; notes, messages and replies differ by side, label and colour; "User ID claimed, not verified" stands beside a claimed ID; an empty inbox leads to Channels; an inbox with nothing to answer says "Nothing waits for you."; merging and deleting say what cannot be undone. Keys: `j` and `k` next and previous, `r` reply, `n` note, `a` assign to me, `z` snooze, `e` solve, `/` search, `;` saved reply, `?` the list; none while a field has the focus. The view, filters and open conversation are in the address.

- [x] **Step 1: Write the failing tests,** in a real browser with a client writing through the API: journey 5.2 without the crash link, from the first message to Solved; a message that arrives is shown within 5 seconds without moving what the reader is typing; Send shows "Taking it back" for ten seconds, and taking it back puts the text in the box; two signed-in members see each other, and the second to send sees the new entry above their kept text; a draft survives a reload; a proposal is used, edited and discarded; a saved reply with a gap cannot be sent; twelve conversations are selected and tagged; `<img src=x onerror=…>` written by a person is shown as text; everything works by keyboard alone and at 390 pixels; new entries are in a polite live region.
- [x] **Step 2: Run it.** Expected: FAIL. **Step 3: Implement** with `refetchInterval: 4_000` while the page is visible. **Step 4: Run it.** Expected: PASS. Look at screenshots in both themes and both widths.
- [x] **Step 5: Commit** `The inbox`.

### Task 21: Verification of stage A

**Files:**
- Create: `scripts/support-load.mjs`, `e2e/api/support-acceptance.spec.ts`, `docs/SUPPORT.md`
- Modify: `docs/{API,MCP,USING-INLET,DEPLOYMENT,DECISIONS}.md`, `docs/openapi.json`, `README.md`

- [ ] **Step 1:** Write `support-acceptance.spec.ts`: every criterion of PRD section 12 that stage A owns, as one test each, named with the criterion's words, through the real server and the packed SDK in Chromium. The criteria: Access, all six; Conversations, all but the crash group; Loop, "with ClickHouse stopped"; Keys, all three; Work, the blocked device, the thousand conversations and the images; Life of the data, erasure and retention; Platform, the first, second and fourth. Run it. Expected: PASS; a failure is fixed in the task that owns it.
- [ ] **Step 2:** `support-load.mjs` seeds section 9.4's reference workload and measures its rows that stage A owns, as `config-load.mjs` does, on 2 vCPU and 4 GB in Docker. Expected: every budget met. Record the figures in DECISIONS 38, with the query plan of anything within 30% of its budget.
- [ ] **Step 3:** Kill the server (`kill -9`) a hundred times while 20 clients write and 5 members reply. Expected: each `messageId` stored once, each reply released once, no conversation stuck.
- [ ] **Step 4:** Start the image of `main` on a database migrated by this branch, then this branch's again. Expected: both work, and nothing is lost. Then migrate a copy of a Release 10 database and compare it with a new one, as `upgrade-to-email.test.ts` compares catalogs.
- [ ] **Step 5:** Write `docs/SUPPORT.md` for someone who has never seen the project: what it is, the two proofs, a backend route in Node, the module in a browser and in React Native, what an agent may do, which personal data is held and who answers for it, what stage A leaves out. Run `npm run openapi`, `npm run typecheck` and `npm test`. Expected: green, and no diff after `openapi`.
- [ ] **Step 6:** Review the branch as a whole with a fresh reader who has the PRD and not this plan. Fix what they find.
- [ ] **Step 7:** Propose the PRD's status amendments ("Stage A built") for the orchestrator to apply to Notion and `docs/prd`. **Commit** `Release 13, stage A, verified`.

## Seams

What later stages stand on. Each task adds what it leaves: modules, functions, traps.

- **Migrations (Task 1, DECISIONS 38.1).** `npm run db:generate -w @inlet/api -- --name support` writes `0001_support.sql`; while it is undeployed, later tasks delete it, its snapshot and its journal entry and generate it again. Never edit `0000`.
- A column that `0001` adds to a table that existed before belongs in `ADDED` of `upgrade-to-email.test.ts` and of `upgrade-to-support.test.ts`, or they fail. Both compare with `test/setup/catalog.ts`.
- `npm run test:integration -w @inlet/api -- <file>` runs the whole suite (the filters are OR). For one file: `npx vitest run <file>` in `apps/api`.
- **The support database (Task 2, DECISIONS 38.2).** Tables go in `db/schema-support.ts`, and in `TABLES` of the test harness. `requireSupportDatabase` and `requireClientSupportDatabase` answer the whole row, `secret` included: present field by field. The retention in force is `effectiveSupportRetention`, never the column.
- The activity is written with `recordSupportActivity`. A new kind goes in `SUPPORT_ACTIVITY_KINDS` and has its sentence in `supportActivityWords`, or it does not compile. `GET …/activity` gives it as `summary`, for the interface and MCP alike.
- `DELETE /v1/support-databases/{id}` takes `{ "confirm": "<exact name>" }` in its body, which the other types do not ask over HTTP.
- `keyReplyName` may be null while key replies are on: whoever shows a key's reply needs a fallback (SU-083 says "Support").
- **User tokens (Task 3, DECISIONS 38.3).** `readUserToken` takes the project of the credential that came with the request, never one the request names; it throws `user_token_invalid`. `claims.expiresAt` is in seconds, `now` in milliseconds. A header sent twice reaches Fastify as one string joined by a comma, which is refused.
- `Inlet-User-Token` and `Inlet-Participant` are in the redacted paths of `server.ts`, and not yet in `access-control-allow-headers` (`app.ts`): the client routes add them for browsers.
- Select `projectColumns`, never `projects`: the row holds the token secret.
- The SDK reads the user ID of a token at index 1 of the JSON array between `iut_` and the dot, base64url of UTF-8.
- Nothing in the interface ends a project's tokens yet: `POST /v1/projects/{id}/user-tokens/revoke` has no button.
- **States and Markdown (Task 4, DECISIONS 38.4).** `nextState` knows no time and no history: the 30 days of SU-013, taking a reply back (SU-082) and whether a merge leaves a team's turn (`merged_for_team` only if either waited) are the caller's, as is ending a snooze. `subjectFrom` answers `''` for a text of blanks.
- Text nodes of `parseReply` keep their line breaks: whoever renders them sets `white-space: pre-wrap`. A link's `href` is http, https or mailto and written in full; render it with `rel="noopener noreferrer"`.
- **The timeline (Task 5, DECISIONS 38.5).** Every write begins with `lockConversation`, in one transaction. It may answer another conversation than the one asked for, the one it was merged into: compare the ID. The functions bring the row you hold up to date, so copy it first for `undo`. `NewEntry` and `NewConversation` take the operator's limit as `limit`.
- `appendEntry` of a `message` starts the wait (`awaiting_since`) and ends the snooze, with its activity. It does not change the state: call `applyCause(…, 'person_message', …)`, after checking SU-013's 30 days on `solved_at`, which is kept when a conversation is reopened. `applyCause` to `solved` ends the wait and the snooze. Any other end of a snooze: `endSnooze`.
- A **reply** writes only its entry. Whoever sends it (Task 9) clears `awaiting_since`, sets `first_replied_at` and `last_replied_at`, and calls `applyCause`. `releaseEntry` gives the client position, and null when there is nothing to release.
- A merge (Task 10) begins with `lockForMerge(tx, databaseId, fromId, intoId)`, as the first lock of its transaction. `from.id === into.id` means that both are already one: write no link then. Otherwise it sets `merged_into` of `from` alone, never the links of conversations merged earlier, which `lockConversation` follows to the end. It leaves the source neither `new` nor `open`, or it is counted as waiting for the team.
- One transaction locks one conversation, or the two of a merge: a bulk action, a retention batch or an erasure takes one transaction for each. One that opens a conversation locks no existing one afterwards; to lock, then open (SU-013), is fine.
- A new activity kind goes in `ConversationActivityKind`. Activities are never refused for the entries limit. Select `supportEntryColumns`, never `supportEntries`: the row holds its search index.
- **Remembered answers.** Call `personSees` in a `finally` around the transaction, never inside it, with every owner who can read the conversation. An answer is believed for ten minutes at most, which covers what changes with time alone (the 30 days of SU-013).
- **The client routes (Task 6, DECISIONS 38.6).** `proofOf` says who asks; `proof.owner` is null for the key alone, and `proof.deviceId` is set whenever a secret came, also with a token. A new client route goes in `routes/support/client.ts` (its hook sets `no-store`, its error handler makes `unknown_field`), takes `config: { rateLimit: false }`, and has its line in `CROSS_ORIGIN_BY_METHOD`, in `cors.test.ts` and in `everyClientAnswer`. Rating (stage D) is not open yet.
- Whoever changes what a client sees goes through `requesterOf` or `lockOwn` first: ownership is asked before the lock, and again after it. A write by a device calls `holdDevice` before it locks a conversation.
- `everyClientAnswer` of `test/setup/support.ts` calls every client route as the owner. Tasks 10 and 13 add tags, a draft and a proposal to the conversation of the SU-039 test, and their texts and IDs to its `hidden` list. `asTeam` there writes as the team does.
- A setting or a deletion calls `forgetSupportDatabase`, which forgets the answers too. A block (Task 8) calls `forgetDevice` and `personSees`, and sets `canWrite` and `writable`, which are of the owner. A conversation that `sendMessage` opens because the earlier one was closed or full counts as an opening for its limits.
- The body of `/messages` refuses `subject`, `email` and `name`, taken on opening only: the SDK (Task 17) must not send them there. A device that never used its secret is one whose answer was lost: an upload that makes a device must not set `last_used_at`.
- **What the person sees during a reply's ten seconds (Task 9).** `clientState` reads `state`, so a conversation set to `waiting` when the reply is sent says `answered` before the reply can be read, and `open` again if it is taken back. Task 9 must show the state from before while a reply waits.
- **A merge (Task 10)** leaves one requester on the target, sets its `client_epoch` to one more than the higher of the two (a cursor of the source must not be read as one of the target), brings `read_client_position` to the new numbering, and calls `personSees` for both conversations.
- **Deleting (Tasks 10 and 15).** A merged row is never deleted for itself: it goes with the conversation at the end of its chain. `lockConversation` of a merged ID returns that end, so never delete what it returned without comparing IDs.
- **Whoever deletes conversations takes `shareDatabase`, then `lockWholeConversations(tx, databaseId)`, before it locks one** (Tasks 10 and 15): the cascade meets participants and entries in its own order, and a claim of the same conversations would wait for it while it waits for the claim. `lockForMerge` takes both already.
- Attaching a conversation to a verified user ID (stage C) clears the participant's `device_id`, as a claim does. Otherwise the device's next message, with a claimed ID, would replace the proven one.
- **Images (Task 7, DECISIONS 38.7).** `appendEntry` takes `attachments: { ownerKey, ids }` and refuses the whole entry with `attachment_not_found`. They are shown in the order of `ids`: sort by `position` wherever they are read. How many is the caller's to check (`imagesPerMessage`, `imagesPerReply`, and the 10 MB of SU-081). A member's owner key is `memberKey(userId)` of `uploads.ts`. Both calls of `uploadForTeam` and `appendEntry` must name the same person: one member cannot send what another uploaded.
- The team's upload and download routes are Task 9's and 11's. `attachmentFor(ctx, { principal }, id)` checks the role and answers `attachment_not_found` for everything else; compare `supportDatabaseId` with the one of the path. Copy the headers of the client's route.
- **Whoever deletes an entry or a conversation queues its files first, in the same transaction** (Tasks 9, 10 and 15): the rows go by cascade and nothing would know their keys. `purgeSupportFiles` does it for whole databases. Taking a reply back (SU-082) keeps its images only if `entry_id` and `position` are set to null, and `created_at` anew, before the entry is deleted: an upload is usable for an hour.
- `pruneUploads(ctx, new Date(ctx.now()))` is called by the support worker. It deletes an unclaimed device of more than a day that is in no conversation, also one whose conversations were deleted since: its secret is then `participant_invalid`. A block on a device (Task 8) must not count on its row. A merge (Task 10) must leave the device of the source a participant somewhere.
- `shareDatabase` refuses when the database is gone, with `support_database_not_found`; the error handler of the client routes makes it `support_database_inaccessible`.
- `admitUpload` stands between `proofOf` and `readUpload` in the route: before the image is read or decoded.
- **Limits, holding, blocks (Task 8, DECISIONS 38.8).** Another client route that writes calls `refuseBlocked(tx, owner)` after its repeat and `spend(ctx, listKey(owner), kind)`; one that reads goes through `reader` of the route file. Limits are off in the test harness: set `h.ctx.env.INLET_DISABLE_RATE_LIMITS = false`, change `h.ctx.env.limits`, and move `h.ctx.now`.
- **Delete a conversation with `deleteWhole(ctx, databaseId, id, first?)`** of `triage.ts` (Task 15), one transaction each; `deleteConversation` is an Admin's, with the number repeated. It takes the locks in the right order, queues the files, takes the merged rows along and tells the people. `first(tx, conversation)` looks again under the lock and writes what must stand with the deletion. False means gone, merged or left.
- `updateConversation` of `timeline.ts` writes any column of a locked conversation. `conversationActor(principal)` is the author of its activity.
- Filtered is `filtered_reason is not null`: every view, count, search, report and announcement leaves it out but its own (Tasks 11 and 14). A held one is announced once for all of them: `begin` in `client.ts` knows `held`, inside its transaction. `support_databases.held_deleted` is to be shown with Filtered.
- `filterConversation(tx, conversation, 'blocked', …)` waits for the email channel. `support_blocks.kind` is text, so an address and a domain need no migration of a type.
- Erasure (Task 15) replaces `support_blocks.value` by a keyed hash: `blockedSql` must then compare both, and so must the move of a block in `claimDevice`.
- An upload is refused with `rate_limit_exceeded` when the text would still be taken, and an image named in `attachmentIds` may be missing from `entry.attachments`: the SDK (Task 17) sends the text alone and says so. `canWrite: false` is a block.
- Another pass of the support worker is a line in `passes` of `worker.ts`.
- **Replies (Task 9, DECISIONS 38.9).** `changing` of `replies.ts` is the frame of a write the person may see: the lock, then `personSees` after the commit. `entryViews` gives entries as the team sees them, with `entryViewSchema` in the routes (Task 11). `findConversation` resolves an ID without a lock.
- A state set beside a reply goes through `applyCause`, which sets `state_since`: taking back and `stateToTell` compare both. Never write `state` alone.
- **A merge (Task 10)** moves replies on their way with their `undo` as it is, and gives the target's entries positions above both `last_position`, so that a `lastSeen` from before meets `conversation_changed`. While a reply is on its way, judge the source by `stateToTell`, not by `state`: its person may still be waiting, and the client must not read `answered` early. It moves drafts too, whose key is conversation and user.
- `details` of `conversation_changed` is an object: `ApiError` of `apps/web/src/lib/api.ts` types it as a list (Task 19).
- The author's name comes from `replyName(tx, database, principal)` of `library.ts`, for a key too. `savedReplyGaps` refuses the four names with a fallback too.
- The client of the interface stops saving a draft before it sends: a save that arrives after the reply brings the draft back.
- Unread mentions: `support_mentions.seen_at is null` (Task 11).
- `lastSeen` is refused for one's own entries too: after a send, the interface sends the `position` of the entry it got back (Task 19). A client route that asks whether a conversation is closed asks `stateToTell`.
- **Changes (Task 10, DECISIONS 38.10).** `changing(ctx, databaseId, id, work, first?)` is now in `triage.ts`: the lock, then `personSees`. `first` is what is locked before the conversation.
- **Whoever assigns a conversation calls `mayBeAssigned(tx, database, userId)` first in its transaction** (Task 13's `startConversation` too): it is in `members.ts` and holds the member's role until the commit. It may wait, so never under a conversation's lock: `departureNow` is for there. A solved conversation may belong to who has left; `applyCause` takes it from them when it leaves `solved`, so never write `state` alone. Whoever writes a membership calls `holdSupportDatabases` before and `releaseAssignments` after, in one transaction (`changingAccess` of `memberships.ts`).
- What a departure unassigns is one `conversations_unassigned` in `support_activity`, with `{ count, reason }`: Task 14 announces it there (`releaseAssignments`). An assignment is announced in `applyPatch` and in `sendReply`; `changeMany` calls the first up to 200 times.
- Tags are given by name, and `tagsNamed` of `library.ts` creates those that are missing.
- **`last_position` is no count**: a merge leaves a gap. Ask `isFull`. A merged row is `solved`, without entries, tags, drafts or participants; every view, count, search, report, export and retention leaves out `merged_into is not null` (Tasks 11, 15).
- **A reply is read when its `client_position` is at most the requester's `read_client_position`, or `read_before_merge` is true** (Task 11, and the delayed email of stage C). Never one without the other.
- After a merge the target has participants who are not its requester and are the same person. Erasure looks at every participant (Task 15). Stage C must not send them mail as if they were somebody else, and may use their address when the requester has none.
- `support_entries.undo.conversationId` stays that of the conversation the reply was sent in. A target's own replies on their way have their `undo` rewritten by the merge.
- `support_entries.continues` is of the message that had to open another conversation (SU-013), and is what a repeat is answered. The link of the conversation itself is `support_conversations.continues`, which a merge may move.
- **Reading (Task 11, DECISIONS 38.11).** `listConversations`, `searchConversations` and `readConversation` of `inbox.ts` take the reader's user ID, or null for a key, and check no access: `requireSupportDatabase` at each request does. What the interface and MCP share of a conversation is `ConversationRowView`; a new column of the list goes in `rowColumns` and in `conversationRowSchema`. `proposal` is in `ConversationView` alone.
- `SUPPORT_VIEWS` and `SupportView` are in `support-core.ts`, for the interface. `GET …/conversations/{id}` takes a number too, and `mergedFrom` says that another was asked for: go on with the `id` of the answer, since a position marked as read under the ID of a merged one marks nothing.
- The interface marks as read itself (`POST …/read`), says every four seconds that it is there (`POST …/presence`) and that it left (`DELETE`). `presence` gives user IDs, the reader's own among them. "Take back" is for an entry whose `status` is `leaving` and whose author is the reader.
- Search takes `in: 'inbox' | 'filtered'`, the inbox by default: Task 16 and Task 20 offer it, and an empty result says so.
- `counts` are of the whole views, also when the list is narrowed, and those above 1,000 may be a minute old: after an action, a large count does not move at once.
- A query on the inbox must say `filtered_reason is null and merged_into is null` to use `support_conversations_state_idx` or `_latest_idx`, and `in ('new', 'open')` without a snooze for `_to_answer_idx`.
- `support_read_markers` goes with its conversation and its user. The export leaves it out, as it leaves drafts (Task 15): it is a member's own.
- **Tags, saved replies, shown names (Task 12, DECISIONS 38.12).** Locks: the database's row, then tags, then saved replies. Renaming a tag takes no database row; a deletion of a tag or a saved reply shares it first (`shareDatabase`), as whatever writes to the activity log after another row does. Whoever writes a tag's ID somewhere holds the tag `for key share` in that transaction, or a deletion leaves the ID behind (`mergeConversation`, `saveSavedReply`).
- `deleteTag` takes the tag from conversations 5,000 at a time, then deletes it. It writes no activity in them, and forgets no client answer: clients never see tags.
- A saved reply's `tagIds` are IDs, and `PATCH …/conversations/{id}` takes names: the interface reads the names in `GET …/tags`. `texts` is whole in a `PATCH`: send every language.
- `fillSavedReply` drops from a person's `name` and `appVersion` what makes Markdown. Its author reads it before sending; whoever fills one without showing it (Task 16) says so in its answer.
- `shownName` answers "Support" for who chose none. `GET …/members/me` says `chosen: false` then, for the interface to ask. Stage C adds the signature to `support_members` and to that route.
- `shownNameSchema` is for every name given to strangers, `keyReplyName` too: 60 characters at most.
- **Keys, proposals, openings (Task 13, DECISIONS 38.13).** Whatever a key could make a person read calls `refuseKey(database, principal)` of `key-replies.ts` first; a reply also calls `assertKeyMayReply` under the lock, in `writeReply`. A new route that writes has its line in `tries` of `support-keys.test.ts`, or that test fails.
- `POST …/conversations` takes `from: 'team' | 'person'`: opening from a submission (stage B) is a third one. It and `POST …/messages` answer `{ conversationId, number, entryId, continues }` and take an `Idempotency-Key`. The message and the opening `from: 'person'` have no MCP tool.
- `proposal/send` takes the `createdAt` of the proposal that was read, and `assign` (Task 19). A row of the list has `proposal: { stale } | null`, and the conversation the whole of it. Its `conversation_changed` has no `entries` when the proposal alone was replaced: read the conversation again. Images cannot go with a proposal.
- `propose`, `discardProposal`, `sendProposal` are in `proposals.ts`, which imports `replies.ts`; `startConversation` is in `replies.ts`, `openOnBehalf` and `addOnBehalf` in `behalf.ts`. To announce (Task 14): the opening in `openOnBehalf` and in the closed branch of `addOnBehalf`, the message in `addOnBehalf`, the proposal in `propose` and in `holdBack` of `replies.ts`; an opening by the team announces nothing to it.
- A message is the person's own when `prepared_by_credential_id` is null: whatever a secret key writes has its ID there, through a client route too (`proof.secretKeyId`). `preparedByLabel` names the key of a message or a reply.
- A conversation with `last_client_position` 0 is invisible to its person (`isOwn`). Taking back the reply that opened one deletes it: the interface leaves the page (Task 19).
- Erasure and export (Task 15): `support_proposals` holds a text about the person; `support_idempotency_keys` holds IDs and a hash of the request, for 24 hours. When its conversation goes it stays, with nothing but a keyed hash of the key; `support_key_replies` holds an entry's ID for an hour.
- **Slack (Task 14, DECISIONS 38.14).** `services/support/notices.ts` queues, in the transaction of what is announced, and `services/notifications.ts` renders. Whoever opens a conversation for a person calls `announceConversation(…, 'support_conversation_opened', …)`; whoever adds a message of theirs calls `announceMessage` **before** `applyCause`, since it asks the state from before. Neither announces what is in Filtered.
- A kind that comes later (`support_late`, `support_webhook_disabled`, `support_channel_problem`) goes in `SUPPORT_NOTIFICATION_KINDS`, in the enum of the deliveries, in the headings and in a renderer. Once `0001` is deployed, that takes a new migration, which cannot use the value it adds.
- Mail that is filtered on arrival was never announced: `restoreConversation` announces nothing, which stage C decides again.
- **The interface (Tasks 19 and 20) opens the addresses Slack links to**: `/support-databases/{id}?tab=inbox&conversation={cnv}`, `?tab=inbox&view=unassigned`, `?tab=inbox&view=filtered`, and `?tab=inbox` for proposals. `view` is a `SupportView`.
- An activity that exists only to be announced goes through `recordAndAnnounce` of `notices.ts`, or it fills the log while Slack is off. A change of many conversations at once announces one activity, as `announceSelection` does.
- The settings of a support database answer and take `supportKinds`, as `emailKinds`. Its panel offers `link_only`, its default, and `answers`; `answers_with_email` is refused. `update_slack_notifications` of MCP does not take `supportKinds` yet (Task 16), and `docs/API.md` does not name it.
- A deletion takes the deliveries of its conversation along, by cascade: retention and erasure (Task 15) have nothing to do for them.
- **Retention, export, erasure (Task 15, DECISIONS 38.15).** What a later stage stores about a person goes in `eraseFromSupport` of `services/support/erasure.ts`, unless it hangs from the conversation by cascade, and is planted in `support-erasure.test.ts`, which looks in every column of every table. Stage C: an added participant is somebody else, so an address then takes whole conversations by the requester and those merged into it alone, and is taken out of the others (SU-142).
- `deleteWholeIn(tx, …)` of `triage.ts` is `deleteWhole` in a transaction the caller has, for an erasure alone. Its caller tells the owners once it has committed.
- **`support_blocks.value` may be `erased:` and a hash.** Whoever looks for a block asks for both `blockValues` of `proof.ts`; `isErasedBlock` tells them apart. The interface shows "An erased person" (Task 19 or 20), and lifting it works by the block's ID.
- `GET …/export` takes the filters of the list and `format`; `POST …/export/person` takes `{ kind, id }`. Both are for a Viewer and a key, and write to the activity log (`conversations_exported`, `person_exported`). `POST …/export` gives the JSON export a page at a time (Task 16). Task 20 offers the two files.
- `selected(databaseId, reader, filter)` of `inbox.ts` is what a view and its filter select; `tagIdOf` first.
- Measures (stage D) must be left behind by `deleteWholeIn`, which every deletion but that of the database goes through. SU-018's cleaning of the email log (stage C) belongs there too.
- The preview does not name the conversations that lose their context (SU-142): the context panel comes with stage B, and names them then.
- **The SDK drops its device secret once a claim has succeeded** (Task 17): the first answer to a request with both a secret and a token. A claimed device is deleted after 30 days, and its secret is then `participant_invalid`, with a good token too. On that code it sends again with the token alone.
- A first message sent again may be answered `conversation_not_found`: what it opened was erased meanwhile. The SDK drops that message and does not send it as a new one (Task 17).
- `analytics_pending_erasures.support_database_ids` is what the analytics worker erases conversations in once the event store answers. A type that comes later and follows AN-183 needs its own.
- **The SDK's core (Task 17, DECISIONS 38.17).** A runtime calls `initWith(options, adapter)` of `support/index.ts`. `SupportAdapter` has `storage` (the secret, under `participantKey(options)`; it is read again each time, and the browser's `storage` event for it only makes the client ask), `storageReady`, `context`, `foreground`, `lifecycle` (calls `foreground` and `background`; `foreground` also when online again), and `random`. There is no `atob` of an adapter: React Native has one from 0.74, the minimum (AN-239). The queue goes in `options.store`.
- **The SDK's runtimes (Task 18, DECISIONS 38.18).** `adapter.ask(key, since, go)`: an answer asked for at `since` or before is too old, and `left()` drops what is held. `client.heard(path)` is a tab told by another; `client.onChange` is Electron's main process.
- `adapter.tab` is for a store that several clients share: who this one is, and whether another lives. A message in the store is of the tab its `by` names; whoever reads or changes `Outbox.items` goes through its hooks (`changed`, `opened`, `unstored`), and asks `holds` before it sends. An item with `left` in the store is no message. `lifecycle` is called before anything is read.
- What several tabs or processes share is a `SharedPlace` of `message-store.ts`: a new thing kept there has a name of its own, never one document.
- **A new function of a conversation (rating, stage D)** goes in `SupportConversation`, in `ElectronSupportConversation`, in `RendererSupportMessage` and in `handle` of `electron.ts`, which checks it as untrusted, and in the `allowed` list of `support-electron.test.ts`.
- The browser entry is 15.9 KB of the 16 allowed (ruling R34), 86 bytes from it: a prototype of the rating (one method, one request) took 83.
- The snippets of Channels (Task 19) can take those of the README, "Customer support"; `config-snippets.test.ts` shows how they are compiled. `inlet-sdk` is 0.6.0 in every file and is not published; its CHANGELOG says "unreleased", to be dated then.
- For Task 21: the module in a real browser was tried once against `FakeSupport`, by a script that is not kept. An Electron application was not.
- **For a later release, not support's: the installation ID has the weakness of ruling R35.** Where an asynchronous store cannot be read at launch, `identityStorageOver` gives the analytics, config and crash
  modules an empty key, as it always did: a new installation ID replaces the stored one, and the crash flags and config answers of the last run are gone. Support does not use that function: `secretIn` of
  `support/secret.ts` waits, and tries again (ruling R36).
- `adapter.known()` is what a request without a token waits for, and `adapter.said(owner)` hears of every sign-in and sign-out, also before the client has begun. A runtime whose secret may not be readable for a while takes both, with
  `storage`, `storageReady` and `lifecycle`, from `secretIn`. A test with fake timers must let a read or write of the secret end before it resets them, or the next client of that process waits for it.
- `SupportConversation` has `discard(messageId)` for a failed message (ruling R32): README, and the renderer entry of Electron, need it.
- `FakeSupport` of `support-helpers.ts` answers as Task 6's routes; Task 21 runs the module against the real ones.
- **MCP (Task 16, DECISIONS 38.16).** A new support tool goes in `NAMES` of `support-tools.ts`, or it is listed everywhere and a test fails; a tool of 8.3 that a stage brings leaves `LATER` in `mcp.test.ts`. A new route is reached by a tool, or has its line in `WITHOUT_TOOL` or `REFUSED` there.
- An answer that may hold a word of a person goes through `data` of `support-tools.ts`, never `json`, with `userIdVerified` in it. `data` gives each image under `attachments` its address: received files (stage C) come under that name. A list that can grow goes through `latest`, `conversations` or `pageOf` there.
- Another type listed only where it is used is a `ListingGate` in `app.ts`. Release 11 adds prompts of Email: those with `email` or `newsletter` in their name follow its gate, others need it to know them.
- For Task 21: `docs/MCP.md` has the support tools; `docs/API.md` lacks `POST …/export`.
- `details` of `conversation_changed` has `before`: not null when more was written than the 50 entries it holds. The interface shows it, and reads them before it sends (Task 20).
- **The interface (Task 19, DECISIONS 38.19).** Slack and the tests stand on the parameters `view` and `conversation` (an ID or a number) of the inbox, on "Nothing waits for you." and on the empty inbox that leads to Channels.
- The inbox asks again every 4 seconds while the page is seen (`refetchInterval`), for the list and for the open conversation. Task 20 keeps that: Channels and the empty inbox promise a first message within seconds.
- `ReplyMarkdown` shows a reply or a note, and marks the gaps of a saved reply. `support/parts.tsx` has the words of states and views, `TagDot`, `canEdit`, `useCursors`. `useAct`, `useEdits`, `Field`, `Pager`, `usePlace` and `ViewHeader` are `email/parts.tsx`'s, imported as they are.
- What `conversation_changed` holds is in `error.holds`, not in `error.details`.
- Whatever changes how many wait invalidates `['support-waiting', databaseId]`; a block, `['support-blocks', databaseId]`; a tag, `['support-tags', databaseId]`.
- Settings, Blocked says "You block somebody from one of their conversations", which Task 20 makes true.
- **The inbox (Task 20, DECISIONS 38.20).** `lib/support-inbox.ts` has its types and calls (`inboxApi`). `inbox.tsx` holds the address, the list and the selection; `conversation.tsx` the open one; `use-conversation.ts` the polled cache, to which earlier entries are joined, and `useStill`.
- Whatever is drawn in the timeline has a `data-still`, or it is not kept in place; an entry has a `data-position`, or it is never seen. Whatever comes by itself above the timeline or around the box has a place kept for it.
- Change the cache of the open conversation with `editConversation` only for what was just done: it drops the read under way. What is written and not sent goes through `drafts.ts`, whose functions all take the conversation it is of.
- Whatever sends something to a person goes through `untilAnswered` of `sending.ts`, with an `Idempotency-Key` that is kept until the outcome is known. On the server that is `once`, or `answered` where what is sent is gone by the second time. Whatever is taken back calls `forgetReply`, and a deletion goes through `deleteWholeIn`: the key then answers `already_taken_back`, which is an outcome (`isTakenBack`).
- Whatever signs somebody in calls `signedIn` of `lib/session.ts`. What is kept in `sessionStorage` has a key `inlet-…:<user ID>:…`, or signing out leaves it (`forgetMember`).
- `inboxApi` sends `Inlet-As` with every request; what outlives the page that began it names its member itself (`as`). The hook that reads it is in `routes/support/conversations.ts`, for its routes alone.
- A saved reply, a tag of the settings or a block that is lifted goes through `api.ts`, without `Inlet-As`.
- Stage B adds the rest of the context to `requester-panel.tsx`, and the crash group to `snooze-menu.tsx`. Stage C: who receives a reply and how is `isReachable` and one paragraph of `reply-box.tsx`; the channel in `filters-dialog.tsx`; an address and a domain in `blockOf` of `conversation-dialogs.tsx`. Stage D: Late in `conversation-list.tsx`.
- `e2e/ui/support-helpers.ts` has `person` (somebody at their application), `memberPage` and `unreadable`, for Task 21.
- No route answers `support_databases.held_deleted`, which Task 8 wanted shown with Filtered.
- **The acceptance of stage A (Task 21, DECISIONS 38.21).** `support-acceptance.spec.ts` has `beside(env, work)`, a second server for a test, and `application(browser, s)`, a page with the packed SDK whose requests are in `sent`. Stages B to D add their criteria of section 12 there, and take their lines out of "What is not there yet" of `docs/SUPPORT.md`.
- **The final review (DECISIONS 38.23).** Every transaction that writes something of a support database begins with `shareDatabase`, or is `inDatabase(ctx, databaseId, work)`: a new route that writes has its line in `writes` of `support-waits.test.ts`. A lock on that row that may meet a deletion goes through `lockSoon`.
- In the interface, what `request` throws is an `ApiError` only when Inlet refused: never read a status of anything else. A route that answers a file of text is asked with `text: true`.
- **Links to crash groups (stage B, Task 1, DECISIONS 38.24).** `links.ts` holds `linkCrashGroup` (true when the link is new), `unlinkCrashGroup` and `linksOf`, which takes the ID that `findConversation` gives. The routes are in `routes/support/context.ts`, where `readInletAs` applies to every route: add those of the panel there.
- **Waiting for a crash group (stage B, Task 2, DECISIONS 38.25).** `snoozed_group` is the third snooze: whatever tests or writes `snoozed_until` and `snoozed_until_reply` does the same with it. `wakeForCrashGroups` and `tellRegressions` of `changes.ts` are the passes. A wait ends through `endSnooze`, or through `endWait` where the snooze is replaced or its conversation merged: they write `woken_at`. A cause that opens a conversation goes through `applyCause` also when it is open already, which tells the replies on their way (`reached` of `undo.ts`): stage C's failed delivery and stage D's rating have nothing to add. The body is `snooze: { crashGroupId }`, and `requireAwaitable` of `links.ts` refuses a group that the caller cannot read. A conversation has `snoozedGroup`, an ID: its words are in `/links`.
- For the interface: the activities are `snoozed` with `{ groupId }`, `snooze_ended` with `{ reason: 'group_resolved' | 'group_ignored' | 'group_deleted', groupId }`, `group_regressed` with `{ groupId }`, and `state_changed` with the cause `group_regressed`. Until `entry-words.ts` knows them it says "until they write" and "they wrote", which is wrong; `conversation.tsx` and `conversation-list.tsx` do not see this snooze. Offer it only for a link that is `readable` and `open`. For MCP: `update_conversation` and `update_conversations` do not take it yet.
- **The panel's parts from PostgreSQL (stage B, Task 3, DECISIONS 38.26).** `services/support/context.ts` holds `conversationsPart`, `crashesPart` and `submissionsPart`, listed in `PARTS` of `routes/support/context.ts`: a new part is a function there, a name in the enum of the path and a member of `partSchema`. `requesterOf` gives the IDs to ask with, the requester's alone. `claimed` is the head's warning (SU-103), and each item's `by` or `foundBy` says how sure it is: never warn from the items, where an installation and a session are always `claimed`. An empty part is `{ part, claimed: [], items: [] }`, and says nothing of a database that cannot be read.
- `linkedCrashGroups` and `linkedSubmissions` of `identity-links.ts` ask one capability alone, with the databases of `readableDatabases`. `findIdentityLinks` is both. `idsCarried` says which IDs any row carries, whatever a page shows; `claimedIn` of `context.ts` makes the warning from it. A part that finds things by installation or session elsewhere (usage, email) asks `ofSomebodyElse` too, so that the warning is the same in each. A query for the latest of one person's rows is fenced as `linkedSubmissions` is, or it walks the index of dates.
- `support_participants.session_ids` has the latest ten, the last one first: `sessionsOf` of `client.ts` writes it with `session_id`, and `mergeConversation` unites them. Another installation begins them anew (SU-142). Whoever writes `session_id` or `installation_id` elsewhere goes through it.
- `support_crash_links_woken_idx` is on `crash_group_id`, where `woken_at` is not null. The activities `crash_linked` and `crash_unlinked` hold `{ groupId }` alone, since every reader of the conversation reads them: never add the crash database. They have no sentence in `entry-words.ts` yet ("Something changed").
- The three routes of links, and that of the panel's parts, are in `WITHOUT_TOOL` of `mcp.test.ts` until their tools exist, and not yet in `docs/API.md`. While `0002` is undeployed it may be generated again, but its `UPDATE` is written by hand and goes back in.
- **Usage, email and what their app receives (stage B, Task 4, DECISIONS 38.27).** `usagePart`, `emailPart` and `configPart` of `context.ts` answer `{ part, claimed, databases }`, and `by` is on each database of the first two. In `usage`, `answer: 'unavailable'` is no answer, `partial` is all but the older events, and `profile: null` with `ok` is nobody: show them as three things. Its `claimed` may name an installation that the other parts do not (ruling B-R7). `config` adds `country` and `computedAt`, takes `?country=FR`, and holds the parameters that differ; a database with none is at its defaults. A list without databases is a reader who can read none, or for `config` nothing published: show nothing. `usage` and `config` are asked when the panel opens, never with the inbox's poll.
- `besideTheSlots(databaseId)` of `analytics-query.ts` is `runAnalyticsQuery` for a read that must neither wait for a slot nor hold one: it needs a signal. `previewConfig` of `config-preview.ts` is RC-060's evaluation, `previewActive` the active version beside its defaults.
- **Whatever a part of the panel asks of PostgreSQL goes through the `read` of `inParts`** (`context.ts`), with the context it is given and one query after the other: never the outer `ctx.db`, nor a cache that others wait for. A new part has its own place in `PLACES`, and its table a line in "while a table hangs" of `support-context.test.ts`. The pool has ten connections, and parts and lookups may hold eleven when every table hangs at once: a part more needs a look at that.
- **From the other pages (stage B, Task 5, DECISIONS 38.28).** `POST /v1/projects/{projectId}/support-conversations/find` answers `{ items }`, by `findConversations` of `lookup.ts`; its IDs come normalized from the route's schema, and a tool of MCP goes through the route. It answers an empty list, whatever the reason, to who reads no support database there: a page may always ask, and shows nothing for nothing. `support` in the detail of a crash group is `[]` for none and `null` for "not known": show nothing for either, or say the second. The conversations behind the counts are `GET …/conversations?view=all&crashGroupId=…`, with `&waits=true` for those that wait; both are of `InboxFilter`, for the inbox's address (Task 7) and the export. Late, after a second, it answers `503 support_busy` with `Retry-After`: the pages of Task 8 then say that the conversations could not be read, or show nothing, and never "none"; it is no failure of the page, and must not be asked again without end. Whatever else support adds to a page of another capability goes through `besideAPage` of `beside.ts`. `findConversation` takes an ID or a number. The route is not yet in `docs/API.md` nor `docs/openapi.json`.
- A route whose body names a person goes through `withoutTheId` of `routes/erasures.ts`: the error of a query quotes its parameters, and would be logged with them.
- To read the conversations of a list of IDs that may be long, join them laterally with a limit of 1, as `findConversations` does: a plain join reads the whole table.
- **MCP, erasure and export of stage B (Task 6, DECISIONS 38.29).** Another part of the panel is a name in `CONTEXT_PARTS` of `support-tools.ts`; its answer has `items` or `databases`, which `partOf` cuts by whole units. A tool of another type that holds IDs adds the conversations with `withConversations`, and `CONVERSATIONS_ADDED` to its description. What stands before the mark is Inlet's own words alone, never a name or a title. An erasure of something the panel shows gives its IDs to `idsTaken` of `erasure-deletes.ts`, or the preview does not name who loses it. For Task 9: `docs/MCP.md` lacks the three tools and `supportConversations`.
- **The panel in the inbox (stage B, Task 7, DECISIONS 38.30).** Another part of the panel is a type in `ContextParts` (`lib/support-inbox.ts`), a component in `context-panel.tsx` and a step in `requester-panel.tsx`, whose `Slot` does the waiting, the failure and the emptiness. `useCrashLinks` of `link-dialog.tsx` is what the reader may know of the linked groups; `backWords` of `entry-words.ts` says why a conversation is back. Task 8 leads to `/support-databases/{id}?tab=inbox&view=all&crashGroupId={cgr}`, with `&waits=true` for those that wait. What others wrote goes through `quoted` or `crashWords` of `parts.tsx` where it stands in a sentence or beside Inlet's words. `e2e/ui/support-context.spec.ts` has the seeds of each capability; with `INLET_SHOTS=<directory>` its last test writes screenshots.
- **Support on the other pages (stage B, Task 8, DECISIONS 38.31).** `SupportConversations` of `components/support-conversations.tsx` takes the IDs a page holds, of any kind, and does the asking, the failure and the emptiness; `framed={false}` inside another card. `CrashGroupSupport` shows a group's counts. Stage C's "open a conversation" from a submission (SU-070) goes beside the first in `pages/submission.tsx`, and its delete dialog then says that the conversation stays (FR-213). `places` of `e2e/ui/support-links.spec.ts` seeds one person in the four other capabilities.
- **`0002` was regenerated in place again (December 26, 2026)**: `support_participants_sessions_idx` has `fastupdate=false`. Drizzle knows a migration by its time, so a database that has the earlier `0002` keeps the old index and says nothing: drop every one of them before a run or a measure, `inlet_test_N` and `inlet_e2e_N` of each slot, and that of development. Slot 2 is done.
- Whatever acts on the conversation that a URL names, and not on the one it was merged into, takes that one's own ID: `findConversation` follows merges, `named` of `inbox.ts` gives both.
- **The acceptance of stage B (Task 9, DECISIONS 38.32).** In `support-acceptance.spec.ts`, `application` takes `crashDatabaseId` and `analyticsDatabaseId` and starts those modules of the packed SDK beside support; `crashes` throws in the page and gives what was sent; `knownElsewhere` fills four other databases about one person. `support-load.mjs` has the step `context`, after which `run` opens a panel with each conversation. Stages C and D: another snooze, or another column that ends one, needs its line in the repair of "If you run the first part of support already" (`docs/DEPLOYMENT.md`).
- **Reading a message (stage C, Task 1, DECISIONS 38.33).** `readMail` of `services/email/inbound/read.ts` throws `UnreadableMail` and nothing else: trying again gives the same, so keep the original and say that it could not be read. It then gives no sender either. It cuts nothing short: `text` and `html` may hold 10 MB together, `to` and `cc` 170,000 addresses, `subject` and `fromName` nearly 2 MB, `files` 10,000 entries. Whoever stores them cuts them, and takes the limits of SU-060. `MailFile.name` is on one line, but may hold a path or a false extension: `cleanName` of `attachments.ts` is for that. `messageId` and `references` have their angle brackets; `contentId` has none. The addresses of `to` and `cc` are normalized, and those Inlet could not write to are left out. The process does nothing else while it reads, and may take 0.7 GB: one at a time.
- `foldAt(text)` of `quoted.ts` folds nothing of a text above 1,000,000 characters.
- **Receiving (stage C, Task 2, DECISIONS 38.34).** `client.receive` is there for every SES connection, and `capabilities.receives` says whether its region receives: false until the first check of this image. `receive.pull` is there only once set up. A message may be told of twice, with one ID and other `recipients`: add them, also when it was dealt with already, from the original Inlet kept. Call `forget` after each notice: a second time is no error. Give `fetch` a signal of its own: the ten seconds of `callSignal` are short for 40 MB, and for `setUp(…).run`, which makes up to twenty calls. `gone` and `too_large` are final, `denied` waits for a person, anything else is tried again. Store `locator` whole. `setUp(domain, others)`: leave none of the connection's other receiving domains out, or the policies, which are written whole, stop them; all of them get their rule. Its `preview(signal)` and `run(signal, made)` answer `warnings`, to be shown and to stop nothing. It throws `ProviderRefusal` at once where the region cannot receive, as `mx` does. Its `settings` are merged and its resources kept as those of `setUpEvents`. For the daily check of a receiving domain and its **Check** button (Task 4): `client.receive.check(domain, signal)` answers the reasons why its mail does not arrive, the MX record aside, or an empty list; it throws when nothing was learnt, and the last answer then stays. One or two calls to SES, which takes one a second. When a domain is deleted: `client.receive.tearDown(domain).run(signal)`, whose `left`, when it is not empty, is what a person must delete at the provider, or look for: show `kind` and `name` of each, and delete the domain all the same. Give both `run` a minute. `arrivesInTest` of `providers/test.ts` brings a message to a test connection; `FakeSes.withMail` and `receipt` do for SES.
- **Receiving through Resend (stage C, Task 3, DECISIONS 38.35).** No `pull`: a post gives `ReceivedEvent.notice`, and Task 5 fills `storeNotices(ctx, connection, notices)` of `services/email/provider-events.ts`, which throws until then: it must commit before it returns, once per connection and `providerMessageId`, and answers how many are new. It does not touch `lastEventAt`. `client.receive.missed(since, signal)` gives those no post told of, the known ones too, at two calls a second: give it minutes, and call it after an outage and **once the settings of a set-up are stored, since the moment it began**: what arrives in between is posted before the connection knows its domain. `setUp` answers `settings.receivingDomains`, the whole list. `tearDown` answers the list without the domain; when Resend did not answer it stays there until the next set-up, so take only the domains registered on the connection (EM-247). `forget` does nothing, and `fetch` gives the message again for 30 days. `returnPath` is null and the verdicts of spam and viruses are `unknown`. `notice` is null for mail that a signed post tells of and that names no receiving domain, on a connection that has one: count it (EM-247), its event is stored as any other and holds no address. `missed` begins again from its start when it fails, and gives nothing then. A 404 is `gone` only ten minutes after `receivedAt`, and the adapter sees to it: give `fetch` the notice with the time it came with, and try again anything that is not a `ReceivingFailure`, a message above the quota included. `check(domain)` may ask Resend to look for the MX record. For tests: `mailOf`, `receivedEvent` and `throughFake` of `fake-resend.ts`, and `receiving` of the fixture of `adapterContract`, whose `arrives` answers a post for a provider that posts.
- **Receiving domains, and the schema (stage C, Task 4, DECISIONS 38.36).** Every table and column of the stage is in `0004_support_email.sql`; the comments of `schema-email.ts` and `schema-support.ts` say who writes each. While it is unmerged: delete it, its snapshot and its journal entry, `npm run db:generate -w @inlet/api -- --name support_email`, drop the databases of your slots, and put a column that joins a table there was in `ADDED_C` of `test/setup/catalog.ts`. Values added to the enums (`email`, `submission`, `verified`, `support`, `support_channel_problem`) may not appear in the file otherwise.
- `services/email/inbound/domains.ts`: `findReceivingDomain`, `readReceivingDomain`, and `RECEIVING_DOMAINS_MAX`. Nothing but it writes `email_receiving_domains`, except `last_mail_at` and `unknown_mail`, which are Task 5's: a check never writes those two. `state` is of the MX record; what a person must know is `reason`, `replaces` and `problems`.
- For Task 5: `missed` is asked from `set_up_began_at` where `set_up_at` is later than `email_connections.mail_read_at`, and otherwise from `mail_read_at`. `receivingProblem` and `receivingRecovered` of `notices.ts` are the incident `receiving` of a connection, already worded in Slack, the Overview and the Health page. A notice is stored without what has a column; give `fetch` the row's `received_at` as a `Date`. The original's key is on every row of the message: purge it when the last row that has it lets it go. The deletion of an email database does (`recordEmailRemoval`). A connection may be deleted while rows of it are `stored`: hand those over as lost.
- For Task 6: `GET …/receiving-domains` and `POST …/check` are in `WITHOUT_TOOL` of `email-acceptance.test.ts` until their tools exist. `POST …/setup` with `create` may take a minute.
- For Task 7: delete the row of a support address yourself when you unlink; the deletion of a receiving domain is refused while `support_addresses` or `support_databases.receiving_domain_id` names it, by those columns alone. Deleting an email database sets the three columns of the link to null and deletes the addresses. The kind `support_channel_problem` is in the enum of PostgreSQL and not yet in `SUPPORT_NOTIFICATION_KINDS`.
- For Tasks 8 to 12: an entry whose `sender_address` is set and `participant_id` is null is of somebody who is not part of the conversation; without either it is Inlet's. An entry with `mail_fault` holds Inlet's words and not the sender's: show it so, and mark it so for agents. `support_emails` is written once, and only `moved_at`, `provider_message_id` and, by a merge, `conversation_id` change; and `entry_ids`, when a reply joins, only while the message was never attempted. For Tasks 10 and 11: what a message says is read from `entry_ids`, in that order, and never from `support_deliveries`. For Task 15: a `support_submission_links` row whose support database is gone is the worker's to delete.
- **What deletions leave behind, and an erasure could miss** (Task 4's review). `html_key`, and the original, with a conversation, a support database or a project (Tasks 9, 14): purge the original only when no other row of `email_inbound_mail` names its key. It is found through `support_entries.inbound_id` alone: read that before the entry goes. `support_emails` of a participant who is removed. `sender_address`, `cc`, `folded_text` and `left_out` of the entries that stay. Deliveries that still wait when the email database goes (Task 7).
- For tests: `FakeProvider.receive` gives the fake provider receiving, `FakeDns` takes `'20 host'` for a priority, and a receiving domain of the test connection is `found` at once, without DNS, and has a reserved name (`help.example.com`, `….test`).
- **Receiving on screen (stage C, Task 6, DECISIONS 38.38).** `components/email/receiving.tsx`: `ReceivingCard`, `ReceivingOf`, and the page of one, opened by `<DeliveryLink panel="domains" open="rcd_…">` or `open="new-receiving-domain"`, from inside an email database. For Task 9: `deliveryApi.receivingDomains`, and `PasteHelp` beside `DnsRecord` for a record to create. A reason with a new code that setting up again repairs goes in `REPAIRED`. "What arrived" says that an address works once something uses it: link to the support addresses from there once they have a page.
- **The ledger (stage C, Task 5, DECISIONS 38.37).** `services/email/inbound/mail.ts`. For Task 8: `registerConsumer({ name: 'support', claims, take, lost })` in `server.ts` before `startEmailWorker`; without any consumer no mail is dealt with, and it waits. `take` is given `read`, already parsed once for all recipients (null: it cannot be read), and `verified`; it answers `{ outcome, databaseId }`, which the ceilings on what arrives count by (`consumer_database_id`, `created_at`, `bytes`). `lost` is given `from`, `subject`, `returnPath`, `receivedAt`, and `stored`, whether the original can be downloaded all the same.
- `take` and `lost` may come again for one mail: make one entry for each `mail.id` (`support_entries.inbound_id`). Their transaction calls `stillWaits(tx, mail)`, with the whole `mail` each was given, after the lock of the conversation, and writes nothing when it is false: its sender was erased, or another worker has it after all. In `lost` it also ends the mail, so the entry must be written in that same transaction. It locks the email database, the connection and the rows of the ledger, in that order. `lost` may be given a mail that `claims` never claimed, when that threw for a day: decide whether it is support's before `stillWaits` is called, which ends it, and leave it alone otherwise. An error in `lost` is thrown, never swallowed: the mail is then tried again, and would otherwise end without an entry. `claims` runs in a transaction that holds rows of the ledger, so it reads and locks nothing.
- For Tasks 9 and 14: whatever takes the key of an original off a row calls `releaseOriginals(tx, keys)` after it, in the same transaction, which purges what no row names any more; with `true` when a row was still `stored`, since its upload may be under way. `eraseMail(tx, ids)` does the whole for some rows. Lock the conversations first, then the rows of the ledger. An original may be gone before its entry: after 30 days, by an erasure, with its email database.
- For tests: `Mailroom`, `testConsumer` and `receivingDomain` of `test/setup/mailroom.ts`; `new MailPulls(ctx).drain()` asks the providers, `takeMail(ctx)` deals with what is due.
- **The link and the addresses (stage C, Task 7, DECISIONS 38.39).** `services/support/channel.ts` and `reply-address.ts`. `channelOf(tx, database)` takes the row as read in that transaction, after `shareDatabase`, and answers null when nothing is linked; its `problem` has the code and the words of a refusal, fit for who cannot open the email database. A connection paused until a known time is no problem: the message waits.
- For Task 8, in the consumer: `claims` is a support address (`support_addresses.address`) or `replyAddressee(tx, recipient)`, which gives `{ participantId, conversationId, supportDatabaseId, closed }`; `closed` says that nobody can answer by email any more, and the entry says so. A mail to a support address calls `arrivedAt(tx, mail.recipient, { subject: mail.read?.subject ?? null, receivedAt: mail.receivedAt })` in its transaction, once the support database is held, each time it is handed over: it notes the last message received, and settles a test. `test: true` opens no conversation, and the outcome says `test`; null, the address is gone. A lost one may be asked in the same way, by the `subject` the provider told. `address.tagIds` may name tags that are gone. Automatic mail opens a conversation until `forwarding_opened_at` and 24 hours.
- **`withoutReplyAddresses(text)`** takes the text alone: it finds the local part wherever it stands, by its check, and the domain after it. **It had a second parameter, `domain`, until the review of Task 7: drop it.** It knows only what `replyAddress` makes: a test that writes one by hand (`r` and 26 letters) sees it left. `isReplyLocal` is of the form alone. A text is read as it is: an original has its base64 parts decoded first, and one that is offered whole needs that too (Task 9). Clean the name of a sender, a subject and the names of files as well as the text and the HTML. For Task 9: a closing tag between the local part and the `@` goes with the address, which leaves the HTML unbalanced, so take the addresses out before the HTML is parsed for the frame, or on the parsed text.
- For Tasks 10 and 11: `replyAddress(database, participantId, domain)` when a message leaves, and `replyHash` of its local part in `support_participants.reply_hash` before it does. **`repliesWaiting` counts the rows of `support_deliveries` in `waiting` by email**, without a message or whose message was handed to no provider: write that row in the transaction that writes the reply, in its ten seconds too, or unlinking loses it without a word. Unlinking and deletions end deliveries with the reason `CHANNEL_CLOSED` and leave `failure_told_at` null: the pass of Task 11 tells the conversation. Messages are canceled as `support_unlinked`, or `support_database_deleted`. The kind `test` of `support_emails` is not used.
- For Task 16: `acceptLosingReplies=true` in the query of `DELETE …/channel`, of an email database and of a project, after `support_replies_pending`; `supportDatabases` and `supportRepliesWaiting` in the impact of an email database, `addresses` in that of a support database. Opening the page of an address to set up forwarding is `PATCH …/addresses/{id}` with `forwarding: true`, which a Creator may not. With `testConnection` a test never comes back. For Task 17: `GET …/channel`, `GET …/addresses` and the test are in `WITHOUT_TOOL` of `mcp.test.ts`; `delete_email_database` and `delete_project` have no `acceptLosingReplies` yet.
- **Mail in the timeline (stage C, Task 8, DECISIONS 38.40).** `supportConsumer` of `services/support/inbound.ts`, registered in `server.ts`; the rules are in `inbound-rules.ts`. `appendEntry` takes, for a message, `channel`, `mail` (`MailEntry`), `toClient` and a null `participantId`. `countsSql(alias)` of `timeline.ts` is what a query asks to count a message as one of somebody who takes part: use it wherever `kind = 'message'` means "the person wrote". `toldState` of `timeline.ts` is the state for the person; `leavingOf` alone is the team's. **A cause that the person must not learn of passes `untold` to `applyCause`**, with the `entryId` of the message: a failed delivery (Task 11) tells nobody anything secret, and passes none. `createConversation` with `continues` brings the other participants along, and answers their new IDs in `brought`.
- For Task 9: `write` of `inbound.ts` is the seam. A mail without text is not shown to its person (`isShown`): it is, once it has a file they can see. It has `Said`, and names each file in `left_out` with the reason `not_taken_yet`, to be replaced; `tooMuch` says that the files are not to be kept (`too_much_mail`). The HTML is not mentioned anywhere yet. The mail's bytes and parsed parts are in `mail.read` of `take`, and have to be handed down through `receive` and `deal`. A mail that goes to another conversation runs its transaction again (`Elsewhere`): upload before it, and purge what no entry took. The words "can be downloaded for 30 days" need its route. `channel_closed` is an activity.
- For Task 10: `support_emails.provider_message_id` is compared with the whole `Message-ID` named and with what stands before its `@`: for Resend, check that this is its ID. A merge moves `support_emails` to the conversation that is left. `requireReachable` still knows the application alone. For Task 11: an acknowledgement goes only where `deal` answers `opened`, for a sender that is verified and a mail neither automatic nor `read.list`.
- For Task 12: a participant is one a member added when `added_at` is set; everything that means "the person" leaves those out. Attaching to a user ID makes what was shown to nobody readable, but never what is not verified.
- For Task 14: `conversationsWith` leaves out the participants a member added, so an erasure or an export by their address finds nothing of them yet, nor what a stranger wrote (`sender_address`; the subject is in `details` of the entry). The project's erasure must lock the conversations before the ledger, or it meets `stillWaits` the other way round.
- For Task 15 (screens): an entry has `email` in the API, null when it did not come by email. The interface shows the sender, and that they are not verified or not part of it (`senderWords` of `parts.tsx`), and nothing else yet: neither `subject`, `foldedText`, `cc`, `fault`, `folded` nor `leftOut`. For Task 17: `docs/API.md` lacks `email`, `unproven`, the reasons of Filtered, `block_invalid` and the two kinds of block.
- For tests: `setupMail(h, s)` of `test/setup/support-mail.ts` links a support database, and its `arrive({ to, from, verified, spam, headers, lost, … })` sends one mail through the ledger; `begun()` gives a conversation with the reply address of its person. It registers the consumer; the harness does not, since the ledger's own tests need none.
- **Replies by email (stage C, Task 10, DECISIONS 38.41).** `services/support/deliveries.ts` (`reach`, `expectDeliveries`, `queueReplies`, `cancelRead`) and `support-mail.ts` (`supportSource`, registered in `server.ts` and the harness by `registerContentSource`). A delivery that is `waiting` without a message, whose reply was released, is put in the queue by the next pass, a second later: whatever holds one back leaves it so.
- For Task 11: the pass that clears `moved_at` locks the message before the row of `support_emails`, or a change that commits meanwhile leaves no mark (`writeMessages` passes over a row that is held). A deletion that held the row and was then undone leaves no mark either: now and then the pass compares the deliveries that are still `waiting` with the state of their message, mark or none. `moved_at` is set by `writeMessages` and nobody reads it yet, so a delivery stays `waiting` once its email has left. `provider_message_id` is not copied yet either: until it is, `byReferences` finds none of our messages. Reasons in `support_deliveries.reason`: `read_in_application`, `participant_removed`, `expired`, `no_address`, `rate_limit_exceeded` or another error code, `channel_closed`, or that of a suppression. `failure_told_at` is set where its author knew when they sent it, and null where the team is to be told. A message given up after a day is `canceled` with `content_expired` (EM-078), which is a failure for the delivery. `deliveries` of an entry is the view; `messageId` names several deliveries. Sent again, a reply sets its delivery to `waiting` without a message, and is queued as any other.
- For Task 12: call `followAddresses(tx, conversation)` once a changed address or `removed_at` is written, under the conversation's lock: it cancels what waits for the old one, and the next pass queues it anew or ends it. `reach` takes whoever has `added_at` and no `removed_at`; their email has the fixed subject until they answer. The introduction says "your message to", which is wrong for a conversation the team opened to an address: it needs words of its own, and `startConversation` still refuses an address.
- For Task 13: a signature goes in `bodyOf`, from `support_entries.signature`. While support is held `queueReplies` returns at once, and what was accepted leaves at the first pass after. `supportSource.read` answers null for an email without an entry: an acknowledgement needs its own branch, from `support_emails.text`, and the header `Auto-Submitted`.
- For Task 14: a conversation that is deleted leaves its message in the queue, which then fails as `content_invalid` and never leaves. Cancel it in `deleteWholeIn`.
- For Tasks 9 and 12: `files` of `supportSource.read` takes every attachment of a reply, images or not.
- For Tasks 16 and 17: `GET …/conversations/{id}/reach` answers `{ problem, participants }`; `isReachable` of the interface still knows the application alone, so its reply box refuses who can be reached by email. `emailDelayMinutes` has no setting yet. A message of the email log has `conversation: { supportDatabaseId, conversationId }`. `docs/API.md`, `openapi.json` and the tools lack all three.
- A test that needs an email to leave: `setupMail` gives `fake`; `releaseDueReplies(ctx, Date.now() + 11_000)`, then `deliver(ctx)`; a delayed one after its `not_before` was moved.
- **Files, HTML and originals (stage C, Task 9, DECISIONS 38.42).** `services/support/files.ts`: `keepFiles`, `attachFiles` and `settleFiles` for what arrives, `typeOf` for the type of bytes, `purgeMail(tx, entries, databaseIds)` for whoever deletes entries, called before the rows go. `asDownload` and `sendAttachment` of `routes/support/download.ts` are the headers of everything a person sent. A `ClientAttachment` has `type`, `bytes`, and a width and a height that are null for a file: `attachmentsSql` and `attachmentView` of `timeline.ts` make it, everywhere.
- For Task 12: a reply is held to `ATTACHMENTS_BYTES_MAX`. For files that are not images from the team, `store` of `files.ts` and `isExecutable` are the pieces; `uploads.ts` takes images alone.
- For Task 14: `deleteWholeIn` and `purgeSupportFiles` queue the HTML and the originals; `storageKeys` of the first holds attachments alone, for the counts. `deleteOriginals` leaves the rows of the ledger without a name in them.
- For Task 15: `email.hasHtml` and `email.hasOriginal` say when to offer `/entries/{entryId}/html` and `/original` (an Admin). Give the HTML to `frameDocument`, never to the page. `leftOut` holds sentences of Inlet's as names ("The original", "The HTML", "The end of the text", "30 more"), and the reasons `program`, `infected`, `spam`, `blocked`, `too_many_files`, `too_large`, `not_scanned`, `too_much_mail`, `too_long`: `The original` with `infected` is why there is none. `infected` beside a file means "left out because a virus was found in this message": where the provider found it, clean files are named so too. `not_scanned`: the scanner did not get through it. A file is listed with its type and size already. An entry may have a `text` of `''` and files.
- For Task 17: both routes are in `WITHOUT_TOOL` of `mcp.test.ts`; `docs/API.md` and `openapi.json` lack them.
- What one mail may cost is `mailFileLimits` of `files.ts`, `scanTimings` of `malware.ts` and `mailTimings`; a test may shorten them. A name is cut by `cleanName`, which keeps its extension: judge a file by `isExecutable` after any other change to its name.
- For tests: `mailWith(parts, { text, html })`, `docx`, `ole`, `zip`, `PDF` and `PROGRAM` of `test/setup/files.ts`, `startFakeClamd` of `test/setup/clamd.ts`, and `virus` of `arrive`.
- **What became of a reply (stage C, Task 11, DECISIONS 38.43).** `services/support/delivery-news.ts`: `carryNews` and `missedNews`, the passes; `sendAgain`, behind `POST …/replies/{entryId}/resend` with `{ participantIds?, mayReceiveTwice? }`. In a test: `deliver(ctx)`, then `carryNews(ctx)`. Reasons added to those of a delivery: `soft_bounce`, `hard_bounce`, `suppressed`, `rejected` and the other `state_reason` of a message, and `message_forgotten`.
- For Task 12: a participant's address that changes or is removed needs nothing more than `followAddresses`. The activity `email_outcome` holds `{ participantId, messageId, replyIds, outcome, reason, oldAddress }`, and never the address. For Task 13: an acknowledgement has no `entry_ids`, so its news goes nowhere, but its `provider_message_id` is copied. `missedNews` gives up, after a day, a reply that waits without a message, held or not: what the hold makes `unknown` must be so before that.
- For Task 15 (screens): `email_outcome` and `sent_again` have plain sentences in `entry-words.ts`, without the name of the participant, whom the function does not know. "Send again" is for a delivery that is `bounced`, `failed` or `unknown`, and asks first for the last. Sending again changes no state: SU-012 has no such cause.
- For Task 16, the live check: that an answer from a real mailbox, with the reply address taken out of `To`, finds its conversation by `References`: through Resend, whose `message_id` in events is stored, and through Amazon SES, whose header is taken to begin with its ID. For Task 17: the route is in `REFUSED` of `mcp.test.ts`; `docs/API.md` and `openapi.json` lack it.
- **Who takes part (stage C, Task 12, DECISIONS 38.44).** `services/support/participants.ts`: `addParticipant`, `removeParticipant`, `changeAddress` (of the person alone), `attachToUser`, `participantsOf`, behind `POST …/participants`, `PATCH` and `DELETE …/participants/{participantId}` and `POST …/attach`, a member's alone. **`support_participants.added_by` without `added_at` is the member who gave the person's address**: it goes before a verified one (`reach`), and nothing the application sends replaces it (`keepsAddress`). Ask `added_at` for whom a member added, never `added_by`. `outsideAddress` refuses an address of ours, and `refuseBlockedPerson` one that is blocked: use both wherever a member or a key gives one. A participant with `merged: true` is a second row of somebody who is there by another: its deliveries and its name are looked up by it, and nobody is offered to remove it. A delivery that bounced for such a row cannot be sent again: `personOf` of `delivery-news.ts` does not know that both are one.
- `personMayReadAll: true` is asked by `/attach`, always, and by `/merge` where somebody reads one of the two in the application and not the other; else `confirmation_mismatch`, whose message is the warning, with the subject the person will see, a device whose block will hold for the user ID, and an address that a member gave. For Task 15: the merge dialog of the interface does not send it yet, and says nothing of an address verified on both, so such a merge ends in that message. Show it, and repeat the request with it. An item of `context/conversations` whose `foundBy` has `{ kind: 'address', proof: 'verified' }` is one to offer a merge with.
- For Task 15 (screens): `participants` of a conversation has the person first, then whom a member added, those with `removedAt` too, since entries are theirs; who receives a reply is `/reach`. `cc` of an entry is what to offer. The reply box takes any file when the person's `email` in `/reach` is there and not `suppressed`, and images alone otherwise; it takes images alone today. The activities `participant_added` and `participant_removed` have `address` in their details, read when they are shown; `address_changed` and `attached` name nobody.
- For Task 13: whoever has not written (`source` `team`, or an added participant) gets the line `supportMessage.opening` and the subject `openingSubject` in place of `introduction` and `subject`: `frozenFor` decides.
- For Task 14: a row with `added_at` and `merged_from` is of somebody added, and not of the person. By an address, take the row of an added participant's `email` and `name`, and of the person where a member gave it. What an added participant wrote has `participant_id` and `sender_address`. The block that an attachment makes copies the note. An address that a member replaced is left in no participant: it is in `sender_address` of the entries and in the email log.
- For Task 17: the four routes are in `REFUSED` of `mcp.test.ts`, `get_conversation` answers with `participants`; `docs/API.md` and `openapi.json` lack them, `personMayReadAll`, `email` of `from: team`, `support_blocked` for a member, and the files of `/uploads`.
- **Signatures, the acknowledgement, the hold (stage C, Task 13, DECISIONS 38.45).** `services/support/acknowledgement.ts` and `hold.ts`. `PATCH` of a support database takes `emailDelayMinutes`, `commonSignature`, `acknowledges` and `acknowledgements`; `PATCH …/members/me` takes `shownName`, `signature` or both. `emailMayLeave(ctx, column)` is what a query asks before anything of support is put in the email queue. In a test: `beginSupportHold(held)` before `beginHold(held)`, as `server.ts` does.
- For Task 14: `support_idempotency_keys` has rows whose key is `acknowledged:` and a keyed hash of an address, for 24 hours, without a conversation. An acknowledgement is a message with a row of `support_emails` and no delivery: `deleteWholeIn` must cancel it too.
- For Task 15 (submissions) and stage D: whatever sends by itself goes through a reply, or asks `emailMayLeave`; the webhooks of support ask `isHeld` of `email/hold.ts` with the row of the support database, and `hold.ts` of support has to count them.
- For Task 16: `GET …/hold` has `mailMissing`, `waiting`, `toDecide` (the conversations to open, also after the release) and `emailDatabaseHeld`. A person sends a reply of `toDecide` again, or says no by solving its conversation, and the page has to say so: one that is solved already is opened first, then solved. A reply that is answered again, or read by its person in the application, leaves the list too; `hold` of a support database is for the banner. A delivery that is `waiting` with the reason `restored_from_backup` is held for a person. `support_entries.signature` is in no view of the timeline. Neither does the timeline show that an acknowledgement was sent: the email log has it. An acknowledgement needs a text in the default language, so changing that language may be refused.
- For Task 17: `GET …/hold` is in `WITHOUT_TOOL` and the release in `REFUSED` of `mcp.test.ts`; `docs/API.md`, `openapi.json` and the restore procedure of `docs/DEPLOYMENT.md` lack support's half. `/v1/health` counts email databases alone. The settings tool lacks `emailDelayMinutes`, which a key may change.
- **Conversations from submissions (stage C, Task 15, DECISIONS 38.46).** `services/support/submissions.ts`: `wishConversations` in the submission's transaction, `openWishes` and `forgetLostWishes` of the worker, `openFromSubmission` behind `POST …/conversations` with `{ from: 'submission', feedbackDatabaseId, submissionId }`, and the rules. In a test: `openWishes(ctx, new Date())`. Whoever opens conversations otherwise from what anybody may have typed passes `toClient: false`, and its source belongs in `isSubjectTheirs`. `opened_from_submission` has `leftOut` in its details: names of images, with `missing` or `held`.
- **For Task 14: `forgetWishesOf(tx, supportDatabaseId, subject)`** of `submissions.ts` takes a `SupportErasure`, and answers how many wishes went. Call it once the row of the support database is held `for no key update`, for each support database that is erased from, also when no conversation was found.
- For Task 16 (screens): `GET /v1/feedback-databases/{id}/submissions/{submissionId}/support-conversations` is all that the page of a submission needs: for each support database, `conversation`, `pending` and `problem`, `mayOpen`, and `unreachable`, to say before it is opened that nobody can receive a reply. `503 support_busy` is "not known", never "none". The dialog that deletes a submission says that the conversation stays. The detail of `submission_has_conversation` has the ID of the conversation as its `code`. `context/submissions` has `openedFrom`. `GET`, `POST` and `DELETE …/rules`; `problem` of a rule is for Channels.
- For Task 17: `open_conversation_from_submission` is the third `from` of the route; `GET …/rules` and the route of the page are in `WITHOUT_TOOL` of `mcp.test.ts`, the two that change rules in `REFUSED`. `docs/API.md` and `openapi.json` lack all of them.
- **Forgetting (stage C, Task 14, DECISIONS 38.47).** `services/support/forgotten-mail.ts`, and `holdForErasure`, `emailsOfErasure`, `eraseFromSupport` of `erasure.ts`, in that order, with `forgetEmails` between the last two. **Whatever holds a message or a counter asks for no conversation, no row of the ledger and no row of `support_databases` afterwards**: a new writer that breaks this is found by "all at once" of `support-mail-erasure.test.ts`, which counts deadlocks. What a later piece stores about somebody who writes by email goes in `takeOut` too, where the conversation stays, and in the needles of that test. `findPerson(h, needles, await storedKeys())` looks in every object of the storage.
- For Task 15 (screens): `leftOut` has one more reason, `erased`, with the name `What it quotes`. An activity may name a participant or an entry that is gone: its address is null, and its sender is unknown. A conversation may have no message left.
- For Task 17: `otherConversations` in the counts of an address, `inOthers` and `email` in the export of a person: `docs/openapi.json` lacks them, `docs/API.md` lacks the last two. For stage D: ratings, measures and webhook deliveries go in `purgeWhole` and `dropWhole` of `triage.ts`, which every deletion of a conversation goes through.
- **Channels and Settings on screen (stage C, Task 16a, DECISIONS 38.48).** `lib/support-channel.ts` is the API of the channel, the rules and the hold; `components/support/channel-parts.tsx` has `useChannel`, `useAddresses` and `EmailLink`, the way into the email database. `?tab=channels&panel=email&open=sad_…` is the page of an address. `useLosingReplies` of `components/losing-replies.tsx` is for whatever `support_replies_pending` refuses. `TagChoice` and `TextsByLanguage` were taken out of the editor of saved replies. `useAct` has `isBusy()`: a dialog that must not close during an act asks that, since `isPending` is drawn a moment later. `receives` of `channel-parts.tsx` is the one answer to whether mail arrives at a domain, from `state`, `providerTakes` and what was seen. For stage D: the hold banner says nothing of webhooks yet. For tests: `harbourMail` of `e2e/ui/support-mail-helpers.ts` gives an email database that sends and receives through the fakes, and its `arrive` brings one message through S3 and the queue.
- **The conversation on screen (stage C, Task 16b, DECISIONS 38.49).** `components/support/email-entry.tsx` draws a message by email (`MailMessage`) and what became of a reply (`Received`); `participants.tsx` has `useReach`, what the box says (`Recipients`), the part of the panel (`People`) and its dialogs (`TakingDialog`). A new reason of `leftOut` goes in `LEFT_OUT`, one of a delivery in `REASONS`, one of a suppression in `SUPPRESSED`. `useSettle` ends an act: the page is read again, then the dialog goes, and the keyboard has somewhere to be. `frameDocument(html, { stranger: true })` and `linksOf` are for whatever HTML the team did not write. `brief` cuts a long address in its middle, where a line has to stay short. A page that shows a submission takes `useSubmissionSupport`. For tests: `linkMail` of `e2e/ui/support-mail.ts` links an email database on the test connection, and its `arrive` puts any message, with the verdicts one wants, in the ledger of the server under test; `bounced@test.inlet` bounces, and suppresses itself.
- For Task 17: `docs/SUPPORT.md` still says that nothing is sent or received by email, and that a response cannot become a conversation.
- For Task 17 (Task 16b): `deliveries[].address` of a reply, `held` of `GET …/reach` and `sendingKind` in the Email part of the context are new: `docs/API.md` and `docs/openapi.json` lack them.
- **Tools and papers (stage C, Task 17a, DECISIONS 38.50).** A tool that shows entries goes through `latest` of `support-tools.ts`, which says before the mark which mail is proven (`provenance`). For stage D: `LATER` of `mcp.test.ts` holds reports and webhooks alone; the number of tools is written in `docs/MCP.md`, `docs/USING-INLET.md` and `README.md`; the webhooks of support belong in the restore of `docs/DEPLOYMENT.md`. Whoever changes a route generates `docs/openapi.json` again.
- **Webhooks (stage D, Task 2, DECISIONS 38.55).** `services/support/webhook-events.ts`: `queueSupportEvents(tx, databaseId, events)`, under the lock of the conversation and once all is written, since the data say the state of the end. A new way to open a conversation queues `conversation.opened`, one to receive a message `message.received`. States and assignees tell themselves wherever `changing` is the frame; another transaction calls `standingsOf` after its lock and `tellChanges` at its end. **`webhook-events.ts` imports nothing that leads to `timeline.ts`**, or whoever loads that one first gets constants that are undefined.
- For Task 3: `{ event: 'conversation.rated', conversationId, answer }`; the comment is not in SU-133, so the event has none. A No that opens the conversation tells the state by itself in `changing`.
- For the screens: `SUPPORT_WEBHOOK_EVENTS` of `@inlet/shared/email`; the routes and the answers are Email's without `filters`; Slack links to `?tab=settings&panel=webhooks`; `waiting.webhooks` of `GET …/hold` is new, and the hold banner says nothing of it.
- For the papers: `docs/API.md` lacks the webhooks and the data of each event (`dataOf` of `webhook-events.ts`, and what is before it), `docs/openapi.json` their routes and `waiting.webhooks`, `docs/DEPLOYMENT.md` support in "Outbound webhooks", in `INLET_WEBHOOK_ORIGINS` and in the restore. For MCP: a key may read, pause, test, delete and send again.
- **Measures, reports and Late (stage D, Task 1, DECISIONS 38.54).** `measures.ts`, `reports.ts` and `late.ts` of `services/support`. A measure is made from the conversation, its entries, its tags and `support_ratings`, once its `updated_at` has moved: **whatever changes something a report counts calls `updateConversation`**, with `{}` when nothing else changes, as a rating does. In a test: `measureChanged(h.ctx)`, then `GET …/report`. `leaveMeasures` is called by `purgeWhole`, so by every deletion of a conversation.
- For Task 3: `support_ratings` moves with a merge, which nothing does yet, and `solution` is the `solved_at` that was asked about. The report counts every answer, by its solution.
- For Task 4: `GET …/report?from&to&split&timezone` with calendar days and the time zone of the browser. The description of each figure in `routes/support/reports.ts` is its definition. Null is "none", never zero. `split.groups` has `others: true` for the members that the reader may not see apart, and `name: null` for an account that is gone; `readAt` and `crashFreeMissing` are to be said. `isLate` is in every row of the inbox and in the conversation. `replyTargetHours` and `ratings` are settings of an Admin or a key.
- For Task 5: `GET …/report` is in `LATER` of `mcp.test.ts` until it has its tool. `docs/API.md` lacks the report, `isLate` and the two settings, and `docs/SUPPORT.md` what a measure keeps.
- **Ratings (stage D, Task 3, DECISIONS 38.56).** `services/support/ratings.ts`: `rate` under the lock of the conversation, `askedAbout` says whether an answer is taken, `ratingOf` what a client is shown, `ratingsOf` what the team reads. The page is `public-email/rating.ts`. A new secret that a link carries takes the form of `secretWord` of `reply-address.ts`, or a quoted email shows it to the team. In a test: `ratings: true` in the settings, solve, then `rating` of the conversation for a client; `support-ratings.test.ts` has the link of an email.
- For Task 4: `ratings` of `GET …/conversations/{id}` holds one for each solution (`solution`, `answer`, `comment`, `by`, `createdAt`, `changedAt`). A No also writes a `state_changed` with the cause `rated_no`, by the person, unless the conversation was open already; a Yes writes no activity. The comment is a stranger's plain text. `by: 'email'` is to be said as "by the link of the email", which anybody it was forwarded to may have followed.
- For Task 5: `docs/API.md` and `docs/openapi.json` lack `POST …/client/conversations/{id}/rating`, `rating` of a client's conversation, `ratings` of the team's and of both exports, `rating` and `rating_comment` of the CSV, and `rating_closed`. `docs/DEPLOYMENT.md`: the proxy passes `/s/` too, without a sign-in or a bot check, and leaves it out of its access log as `/e/`. `docs/SUPPORT.md`: what is asked, when, and what a No does. `get_conversation` returns `ratings` after the mark, and its description does not say so.
- **The screens (stage D, Task 4, DECISIONS 38.57).** `components/support/reports.tsx`, `settings-webhooks.tsx`; `WebhookKindContext` of `components/email/webhooks.tsx` for a third type; `supportWebhookApi` of `lib/email-delivery.ts`. Specs: `e2e/ui/support-{reports,webhooks,ratings}.spec.ts`. For Task 5: `docs/SUPPORT.md` has no section on webhooks; the secret's note on screen points at `docs/EMAIL.md`, "Telling your own programs", for how a request is checked.
- **Tools, acceptance and load (stage D, Task 5, DECISIONS 38.58).** `support-acceptance.spec.ts` receives webhooks with the `Receiver` of the integration tests on `E2E.webhookPort`; `toldOf(s)` is what one database sent. A new support route is in `mcp.test.ts`, and a new support tool that writes is in the list of the key's criterion there. For the load of 9.4: restart Inlet between `setup` and `run`, or no figure is made.
