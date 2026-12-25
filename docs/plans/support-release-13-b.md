# Release 13, stage B: context and links. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Beside a conversation, a member sees what else Inlet knows of the person: crashes, submissions, usage, email, what their app receives. A conversation can wait for a crash to be fixed, and comes back when it is.

**Architecture:** One read-only service answers the panel in parts, each asked and failing apart. A link table joins conversations and crash groups. A pass of the support worker looks at the groups that conversations wait for, so the crash code is not touched. The four other capabilities ask support who carries an ID, by one lookup.

**Tech Stack:** as stage A (`support-release-13.md`). No new dependency. No change in `packages/sdk`.

**Spec:** `docs/prd/customer-support.md`: SU-015 (crash groups), SU-072, SU-100 to SU-104, sections 5.2, 7.2 to 7.4, 8.1, 8.3, 9.4; Crash Reports CR-122, UX Analytics AN-128, Email EM-020, Feedback Collection FR-213.

**Status: written December 25, 2026. Nothing is built.** Tick steps, and add to "Seams" at the end of `support-release-13.md` in the same change as the code.

## Global Constraints

Those of `support-release-13.md`, with these:

- Stage B only: no email channel, figure, rating or webhook.
- A database the reader cannot read contributes nothing and is not mentioned (SU-101): neither its name, nor a count, nor that something was left out.
- Nothing of this stage reaches a client route or the SDK. Links, context and the group awaited are the team's (SU-039).
- What another capability wrote (a crash title, an email address, an answer) is never copied into support's tables or activities: only IDs are, and the words are read when shown, by the rights of the reader. An erasure or a deletion there then holds here.
- Crash ingest, group routes, submission routes and the event store are read, never slowed or failed, by support.
- Each part of the panel answers within 1 second at the 95th percentile at section 9.4's workload, and a slow one never delays another.
- PostgreSQL changes by a new migration, `0002_support_links.sql`. If Release 11 is merged first, it is generated again after that one, never renamed.

## Review Focus

1. **A crash group is resolved while a reply is in its ten seconds, and the reply is taken back.** The undo restores the snooze on a group that is already resolved. Expected: the conversation comes back all the same (Task 2).
2. **The person's crash and message have different sessions.** An application that crashed is opened again, which begins another session. Expected: the crash is found by user or installation ID, and by any session the conversation has had (Task 3).
3. **A claimed user ID.** Somebody writes with another customer's ID: the panel fills with that customer's crashes and messages. Expected: the warning of SU-103 is above every part found so, and no part mixes what a proven and a claimed ID found (Tasks 3, 4, 7).
4. **ClickHouse is down.** Expected: the usage part says so within a second and the others are there. "Nothing" and "no answer" are never confused (Task 4).
5. **A group with hundreds of waiting conversations is resolved.** Expected: all come back within a minute, each in its own transaction, and a crash report arriving meanwhile is stored as fast as before (Task 2).

## Decisions

Recorded in `docs/DECISIONS.md` section 38 by the task that carries them out.

- **Conversations from submissions wait for stage C (SU-070, SU-071).** Such a requester has a claimed user ID and an address, and stage B has no way to answer either: `requireReachable` refuses the reply. A rule would fill the inbox with people nobody can answer. They become piece C6. The owner agreed on December 25, 2026.
- **A pass looks, crash groups do not call.** Every 5 seconds the worker reads the conversations that wait for a group and the state of that group. Resolving by member, key or MCP, ignoring, deleting a group, a database or a project are then one case, and no crash transaction ever locks a conversation. Cost: up to 5 seconds, and a group resolved and reopened within them wakes nobody.
- **A link has no foreign key to the group.** With one, whoever writes a conversation would wait for a group being deleted. A link whose group is gone is shown as "a crash group that was deleted" and may be removed.
- **Who cannot read the crash database sees that a link exists, and not what to:** "a crash group you cannot open".
- **Sessions are kept, the latest ten,** where stage A kept the last one only.
- **The panel's parts are routes of their own:** `GET …/context/{part}`. The interface asks for them at once. MCP's one tool asks for all and says which did not answer.

## File Structure

| Path | Responsibility |
| --- | --- |
| `apps/api/src/services/support/links.ts` | Link, unlink, the links of a conversation, the counts of a group |
| `apps/api/src/services/support/context.ts` | The panel's parts |
| `apps/api/src/services/support/lookup.ts` | The conversations that carry an ID, for the other capabilities (SU-104) |
| `apps/api/src/services/support/changes.ts`, `worker.ts` | The snooze on a group; the pass |
| `apps/api/src/services/config-preview.ts` | The preview of the active version, taken out of its route |
| `apps/api/src/routes/support/context.ts` | Routes of links, context and lookup |
| `apps/web/src/components/support/context-panel.tsx`, `link-dialog.tsx` | The panel; linking |
| `apps/web/src/components/support-conversations.tsx` | The card the four other pages show |

---

### Task 1: Links to crash groups

**Files:** create `apps/api/drizzle/0002_support_links.sql` (generated), `services/support/links.ts`, `routes/support/context.ts`, `test/integration/support-links.test.ts`; modify `db/schema-support.ts`, `services/support/{activity,merge,exports}.ts`, `test/setup/harness.ts`, both upgrade tests.

**Interfaces — produces:**
- Table `support_crash_links`: `conversationId` (FK, cascade), `supportDatabaseId` (FK, cascade), `crashDatabaseId`, `crashGroupId` (no FK), `linkedBy` (users, set null), `wokenAt timestamptz null`, `createdAt`; primary key (conversation, group); index on `crashGroupId`; partial index on `wokenAt is not null`.
- `support_conversations.snoozed_group text null`, with a partial index where not null; added to the predicates of `support_conversations_to_answer_idx` and `support_conversations_snoozed_idx`.
- `support_participants.session_ids text[] not null default '{}'` with a GIN index, filled from `session_id` by the migration.
- `linkCrashGroup(ctx, access, principal, conversationId, { crashDatabaseId, groupId }): Promise<void>`; `unlinkCrashGroup(ctx, access, principal, conversationId, groupId): Promise<void>`
- `linksOf(ctx, principal, conversationId): Promise<CrashLinkView[]>` with `CrashLinkView = { groupId: string; linkedAt: Date } & ({ readable: true; crashDatabaseId: string; crashDatabaseName: string; title: string; state: 'open' | 'resolved' | 'ignored'; resolvedIn: string | null } | { readable: false; deleted: boolean })`
- Routes: `GET` and `POST /v1/support-databases/{id}/conversations/{conversationId}/links`, `DELETE …/links/{groupId}`.
- Activity kinds `crash_linked`, `crash_unlinked`, with `details: { groupId }`.

- [x] **Step 1:** Write `support-links.test.ts`, failing:

```ts
it('links a group its author can read, once, and says so in the timeline');           // 201, then the same again: 200, one activity
it('refuses the eleventh link', …);                                                     // 400 invalid_field on groupId
it('refuses a group of another project, or of a database the member cannot read', …);  // crash_group_not_found, both alike
it('shows a reader without the crash database that there is a link, and nothing of it', …); // { readable: false, deleted: false }; the JSON holds neither title nor database name
it('keeps the link of a deleted group, says so, and lets it be removed', …);
it('joins the links of two merged conversations, past ten too', …);                     // union; nothing refused
it('needs a Creator', …);                                                              // viewer 403
it('a key links and unlinks', …);
```

- [x] **Step 2:** Run it: `cd apps/api && INLET_TEST_SLOT=3 rtk proxy npx vitest run test/integration/support-links.test.ts`. Expected: FAIL, 404 on `/links`.
- [x] **Step 3:** Schema, `npm run db:generate -w @inlet/api -- --name support_links`, the services and routes. Linking takes `lockConversation`, as every write. The right to the crash database is asked with `requireCrashDatabase(…, 'viewer')`, its refusal turned into `crash_group_not_found`.
- [x] **Step 4:** Add the table to `TABLES` of the harness and the columns to `ADDED` of the upgrade tests; add a Release 13 A database upgraded by `0002`, compared with a new one, to `upgrade-to-support.test.ts`. Exports gain a column `crash_groups`: IDs, separated by a space.
- [x] **Step 5:** Run the file, `upgrade-to-support`, `upgrade-to-email`, `support-triage`, `support-keys`, `mcp`. Expected: PASS once `tries` in `support-keys.test.ts` and `WITHOUT_TOOL` in `mcp.test.ts` name the routes. Commit.

### Task 2: Waiting for a crash to be fixed

**Files:** modify `services/support/{changes,worker,timeline,undo,merge,inbox,exports}.ts`, `routes/support/conversations.ts`, `test/integration/support-triage.test.ts`; create `test/integration/support-crash-wait.test.ts`.

**Interfaces — consumes:** Task 1's table and column; `eachDue`, `endSnooze`, `applyCause`, `nextState` cause `group_regressed`.
**Produces:** `PATCH …/conversations/{id}` and `/bulk` accept `snooze: { crashGroupId: string }` beside a time and `'reply'`; `ConversationView.snoozedGroup: string | null`; `wakeForCrashGroups(ctx): Promise<number>` and `tellRegressions(ctx): Promise<number>`, two lines in `passes`, each every 5,000 ms; `snooze_ended` with `details: { reason: 'group_resolved' | 'group_ignored' | 'group_deleted', groupId }`; activity `group_regressed` with `{ groupId }`.

- [ ] **Step 1:** Write `support-crash-wait.test.ts`, failing:

```ts
it('leaves the views while it waits, and comes back open when the group is resolved', …); // by a member, by a key, in bulk; reason group_resolved
it('comes back when the group is ignored, deleted, or goes with its database', …);
it('comes back at once when the person writes', …);                                         // stage A's rule, with the third kind of snooze
it('snoozes only on a group it is linked to and that is open', …);                          // 400 invalid_field, both
it('unlinking the group it waits for ends the wait', …);                                    // snooze_ended by the member
it('comes back when the reply taken back restores a wait that is over', …);                 // Review Focus 1: resolve inside the ten seconds, undo, pass
it('opens again a conversation that waited, when the crash comes back in a later release', …); // waiting and solved become open; told once, not at each report
it('tells no regression to a conversation that did not wait', …);
it('brings 300 conversations back, one transaction each, and stores a crash report meanwhile', …); // the report's request is answered while the pass runs
it('tells the person of the state that changed', …);                                        // client read after solved -> open is not "nothing new"
```

- [ ] **Step 2:** Run it. Expected: FAIL on the snooze body, `400 unknown_field`.
- [ ] **Step 3:** Implement. Both passes are `eachDue` with a condition:
  - to wake: `snoozed_group is not null` and no group of that ID in state `open`. Under the lock the group is read again; its state gives the reason. On `group_resolved` the link's `woken_at` is set.
  - to tell: a link with `woken_at` whose group is `open` and `regressed`. Under the lock: the activity, `applyCause(…, 'group_regressed', INLET)`, `woken_at` to null.
- [ ] **Step 4:** Give the third column to every place that tests the two others: `ReplySituation`, `undo.ts`, `merge.ts`, `inbox.ts` (views and `presentRow`), `solveSilent`, `exports.ts`, the bulk schema. `grep -rn snoozedUntilReply apps/api/src` lists them; each hit has its neighbour afterwards.
- [ ] **Step 5:** Run the file and every `support-*` integration file, split over slots 3 and 4. Expected: PASS. Commit.

### Task 3: The panel's parts from PostgreSQL

**Files:** create `services/support/context.ts`, `test/integration/support-context.test.ts`; modify `routes/support/context.ts`, `services/support/client.ts` (sessions), `services/identity-links.ts`.

**Interfaces — produces:**
- `sessionIds` of the requester: `sendMessage` and the opening put the new one first, without doubles, ten kept.
- `IdentitySet` gains `sessionIds?: readonly string[]`; `findIdentityLinks` answers `by: ('session' | 'user' | 'installation')[]`, `state` and `resolvedIn` for each crash group, and `by` for each submission. Its other callers pass no sessions and see no change.
- `type FoundBy = { kind: 'user' | 'installation' | 'session' | 'address' | 'device'; proof: 'verified' | 'vouched' | 'claimed' }`
- `GET …/conversations/{conversationId}/context/{part}`, Viewer, for `conversations`, `crashes`, `submissions` here and `usage`, `email`, `config` in Task 4. Answer: `{ part, claimed: FoundBy['kind'][], …}`; `claimed` names the IDs that found something and are only claimed (SU-103).
  - `conversations`: `{ items: { id, number, subject, state, lastEntryAt, foundBy: FoundBy[] }[] }`, the latest 20, never itself, a merged or a filtered one.
  - `crashes`: `{ items: (group & { by, linked: boolean })[] }`, the session's first, then the latest; 20.
  - `submissions`: `{ items: […] }`, 20.

- [ ] **Step 1:** Write `support-context.test.ts`, failing:

```ts
it('puts the crash of the conversation’s session first, then those of the user and the installation', …);
it('finds the crash of an earlier session of the conversation', …);                  // Review Focus 2: three messages, three sessions
it('leaves out, without a word, what the reader cannot read', …);                    // the answer equals that of a project without such a database
it('says which IDs are only claimed', …);                                            // Review Focus 3: claimed user ID, then the same proven by a token: claimed is []
it('finds the other conversations by verified user, by device and by address, and says which', …);
it('does not join two strangers who claim nothing', …);                              // no ID at all: items is []
it('gives a conversation of 100 others and 10,000 reports its parts within budget', …); // explain: no sequential scan of crash_reports, submissions or support_participants
```

- [ ] **Step 2:** Run it. Expected: FAIL, 404 on `/context/crashes`.
- [ ] **Step 3:** Implement. The IDs asked with are the requester's only, never another participant's.
- [ ] **Step 4:** Run the file, `sdk-identity`, `analytics-profiles`, `support-client`. Expected: PASS. Commit.

### Task 4: Usage, email and what their app receives

**Files:** create `services/config-preview.ts`; modify `services/support/context.ts`, `routes/config-fetch.ts`, `services/analytics-profiles.ts`, `services/email/contacts-read.ts`, `test/integration/support-context.test.ts`.

**Interfaces — produces:**
- `usage`: `{ databases: { id, name, answer: 'ok' | 'unavailable', profile: {…} | null, events: { name, at }[] }[] }`: the last 20 events before the person's latest message. Each database has 1 second, by `AbortSignal.timeout(1_000)`, and answers apart. `profileEvents` gains `before?: Date` and is called without waiting for a query slot: a busy store is `unavailable`.
- `email`: `{ databases: { id, name, contact: { id, address } | null, messages: { id, subject, state, at }[], suppressed: boolean }[] }`, by the user ID and the address; 5 messages.
- `previewActive(ctx, database, context): Promise<{ version: number | null; parameters: { key, value, defaultValue, differs: boolean, condition: string | null }[] }>`; the route of RC-060 uses the same evaluation.
- `config`: `{ databases: { id, name, version, parameters }[] }`, those that differ; `?country=FR` optional; `computedAt`.

- [ ] **Step 1:** Add to `support-context.test.ts`, failing:

```ts
it('shows the last 20 events before the message, not after it', …);
it('says within 1.5 s that usage does not answer, and "no profile" when there is none', …); // Review Focus 4: a store that never answers, then one that is empty
it('leaves the other parts as they are while the store hangs', …);
it('shows the contact by proven user ID and by address, its last messages and its suppression', …);
it('previews the active version for what the conversation carries, and only what differs', …); // a condition that gives the default is not a difference
it('says that no country was used, and uses the one given', …);
it('contributes nothing for a config database never published', …);
```

- [ ] **Step 2:** Run. Expected: FAIL, `400` on the unknown part.
- [ ] **Step 3:** Implement. Move the evaluation out of the route of `config-fetch.ts` first, with its tests green, then use it.
- [ ] **Step 4:** Run the file, `config-fetch`, `analytics-profiles`, `email-contacts`. Expected: PASS. Commit.

### Task 5: From the other pages to the conversations

**Files:** create `services/support/lookup.ts`, `test/integration/support-lookup.test.ts`; modify `routes/support/context.ts`, `routes/crash-reads.ts` (reading only), `services/support/links.ts`.

**Interfaces — produces:**
- `POST /v1/projects/{projectId}/support-conversations/find`, body `{ userIds?, installationIds?, sessionIds?, addresses? }`, 1 to 20 in all; POST since it may hold an address. Answer: `{ items: { supportDatabaseId, supportDatabaseName, id, number, subject, state, assignee: string | null, foundBy: FoundBy[] }[] }`, the latest 20 of the support databases the reader may read; not the filtered or merged ones.
- `supportOf(ctx, principal, groupId): Promise<{ supportDatabaseId, name, linked: number, waiting: number }[] | null>` (null: not known), shown as `support` in `GET /v1/crash-databases/{id}/groups/{groupId}`.
- `GET /v1/support-databases/{id}/conversations?crashGroupId=…&waits=true`: the conversations behind those counts, in any view (CR-122).

- [x] **Step 1:** Failing tests:

```ts
it('finds them by each kind of ID, and says of each whether it is verified, vouched or claimed', …);
it('gives nothing of a support database the reader cannot read', …);
it('counts for a group the conversations linked and those that wait, by database', …);
it('answers a group as before to a reader of no support database', …);               // support: []
it('refuses an empty question and one of more than twenty IDs', …);                   // 400
it('writes no address in a log', …);
```

- [x] **Step 2:** Run. Expected: FAIL, 404.
- [x] **Step 3:** Implement. **Step 4:** Run the file, `crash-reads`, `openapi`. Expected: PASS. Commit.

### Task 6: Agents, erasure and export

**Files:** modify `apps/mcp/src/{support-tools,crash-tools,tools,analytics-profile-tools,email-people-tools}.ts`, `services/support/erasure.ts`, `apps/api/test/integration/{mcp,support-erasure,support-keys}.test.ts`, `apps/mcp/test/support-tools.test.ts`.

**Produces:** tools `get_conversation_context` (all parts; `unavailable: string[]`), `link_conversation`, `unlink_conversation`; `update_conversation` and `update_conversations` take the snooze on a group; `get_crash_group`, `get_submission`, `get_analytics_profile` and `get_email_contact` add `supportConversations`.

- [ ] **Step 1:** Failing tests: each new tool reaches its route; an agent's context gives what people wrote after the mark of SU-153, and `claimed` with it; `get_email_contact` finds by address when the contact has no user ID; an erasure leaves neither link nor session of the person, and its preview names the conversations of others that lose their context (SU-142); a person's export holds no crash title.
- [ ] **Step 2:** Narrow the pattern `LATER` in `mcp.test.ts` so that it lets these three through, and raise its count from 29 to 32. `list_support_rules` and `open_conversation_from_submission` stay in `LATER`.
- [ ] **Step 3:** Implement, run the files named, commit.

### Task 7: The panel in the inbox

**Files:** create `components/support/{context-panel,link-dialog}.tsx`; modify `requester-panel.tsx`, `snooze-menu.tsx`, `bulk-bar.tsx`, `conversation.tsx`, `conversation-list.tsx`, `entry-words.ts`, `lib/support-inbox.ts`, `apps/web/DESIGN.md`; test `e2e/ui/support-context.spec.ts`.

- [ ] **Step 1:** Failing tests, at 1280 and 390:

```ts
test('journey 5.2: the crash of the session is on the screen; link it, snooze until it is resolved; it comes back saying in which release', …);
test('each part comes when it is there: one that hangs leaves the others, and says so', …);
test('what a claimed ID found stands under the warning, word for word', …);   // "Found by a user ID this person claims. Do not disclose account details on that basis alone."
test('What their app receives lists what differs, and asks again with a country', …);
test('a reader without the crash database sees "a crash group you cannot open"', …);
test('by keyboard alone: open a part, link, snooze', …);
```

- [ ] **Step 2:** Implement. The parts are asked once when the conversation is opened and when it is asked to, never by the 4-second poll. Parts with nothing are left out; a project with nothing to show has no empty headings. "Until the crash is fixed" is offered in the snooze menu when a linked group is open.
- [ ] **Step 3:** Run the new spec and `support-inbox.spec.ts` split over slots 3 and 4; take screenshots at both widths in both themes and look at them. Commit.

### Task 8: The other pages

**Files:** create `components/support-conversations.tsx`; modify `pages/submission.tsx`, `pages/crash-group.tsx` (group and `ReportView`), `components/analytics-users.tsx`, `components/email/contact.tsx`; test `e2e/ui/support-links.spec.ts`.

- [ ] **Step 1:** Failing tests: each of the five places lists the conversations that carry its IDs, each marked verified, vouched or claimed, with a link that opens the conversation; a contact without a user ID finds them by address; the group says "3 conversations, 2 wait for this"; none of the pages asks or shows anything in a project without a support database the reader can read.
- [ ] **Step 2:** Implement one card used five times. **Step 3:** Run it with the specs of those pages. Commit.

### Task 9: Verification of stage B

**Files:** modify `e2e/api/support-acceptance.spec.ts`, `scripts/support-load.mjs`, `docs/{SUPPORT,API,MCP,USING-INLET,DEPLOYMENT,DECISIONS,GAPS}.md`, `docs/openapi.json`.

- [ ] **Step 1:** Acceptance, by the criterion's words: "A conversation snoozed on a crash group returns when the group is resolved, by a person and by a key, and when the group is deleted"; "The context panel shows the crash group of the conversation's session first, and nothing from a database the reader cannot read"; "With ClickHouse stopped, everything on this page works but the profile's part of the panel, which says so".
- [ ] **Step 2:** `support-load.mjs` opens a panel with each conversation a member opens. Expected: each part within 1 second at the 95th percentile, and the budgets of stage A as they were. Run on a quiet machine.
- [ ] **Step 3:** The previous image on the database migrated by `0002`, then this one again, as stage A's Task 21; what is left undone goes into "Going back".
- [ ] **Step 4:** Documentation, `npm run openapi` twice, typecheck, unit tests. The controller runs the full suites on a clone, then one review of the whole branch.
- [ ] **Step 5:** Propose the PRD's amendments: the parts of `/context`, `find`, `session_ids`, what an unreadable link shows, SU-070 and SU-071 in stage C, the 5 seconds of SU-015.

## Coverage

| Requirement | Task |
| --- | --- |
| SU-015, crash group | 2, 7 |
| SU-072, CR-122 | 1, 5, 7, 8 |
| SU-100, other conversations | 3, 7 |
| SU-101 | 3, 4, 7 |
| SU-102 | 4, 7 |
| SU-103 | 3, 4, 7 |
| SU-104, AN-128, EM-020, FR-213 (its links) | 5, 6, 8 |
| SU-142, SU-153, SU-154 | 6 |
| SU-070, SU-071, FR-213 (opening) | stage C, piece C6 |
