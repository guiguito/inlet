# Release 13 (Customer Support), stage D: figures, reply target, ratings, webhooks

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development, in the lean form under "How it is built". Steps use checkboxes.

**Goal:** A team sees how it answers, is told when somebody waits too long, asks people whether they were helped, and hands support events to its own programs. The last stage of Customer Support.

**Architecture:** Figures come from one small row per conversation, a *measure*, that a worker keeps up to date from the conversation's own activities and that outlives it. Late is computed from `awaiting_since`, which exists. Webhooks reuse the sender of Email behind a small interface. Ratings are a table, one client route, one public page and one function of the SDK.

**Tech Stack:** as it is. No new package.

**Spec:** `docs/prd/customer-support.md`: SU-120 to SU-125, SU-130, SU-132, SU-133, the question of SU-066, SU-162 (`rate`), SU-169, sections 7.1 to 7.4, 8.1, 8.3, 9.4, 11, 12. `docs/prd/foundations.md`: FD-033, FD-034, FD-035. `docs/prd/email.md`: EM-046, EM-450. Seams for this stage: search "stage D" in `docs/plans/support-release-13.md`.

## Global Constraints

- Migration `0005` only adds, and asks nothing of rows that are there. The image before still runs on the migrated database.
- A measure holds no conversation ID once its conversation is gone, and never anything about the person (SU-123).
- A figure split by assignee names a member only to an Admin or to themselves. No ranking (SU-123).
- A share of ratings is not shown below 10 answers (SU-125).
- Opening the rating link records nothing: only a pressed button does. An automatic solution asks nothing (SU-125).
- Notes are never sent by webhook. Filtered conversations and erasures cause no event (SU-133).
- Nothing is sent while a restore is held, webhooks included (section 11).
- What a stranger sends is untrusted: a comment is at most 1,000 characters, plain text, and read in a time that grows with its length alone.
- Values: reply target 1 to 168 hours, off by default; ratings off by default; a rating may change for 7 days; 10 endpoints a database; deliveries kept 30 days.
- The browser entry of the SDK stays under 17 KB compressed.
- Never `pkill` or `killall`. `INLET_TEST_SLOT` always set.

## Review Focus

1. **A reply that solves is taken back within its ten seconds.** Expected: the measure counts no solution, and nobody is asked to rate (Tasks 1, 3).
2. **A mail scanner opens, and follows, the rating link.** Expected: nothing is recorded (Task 3).
3. **Conversations deleted by retention or an erasure.** Expected: last month's figures do not change, and nothing leads back to the person (Task 1).
4. **The team answers while the "Late" announcement is being prepared.** Expected: it is not sent, or once at most (Task 1).
5. **A receiver of webhooks is down for a day while support is busy.** Expected: neither the inbox nor the emails of Email's own webhooks slow down (Task 2).

## How it is built

- Five tasks, two at a time at most. Tasks 1, 2 and 3 with Opus; Tasks 4 and 5 with a lighter model, their reviews with Opus at medium effort.
- One review and one round of fixes for each task. A second round only for something Critical or Important that is still open, else it goes to `docs/GAPS.md`.
- A fresh agent for each task and each review. The controller reads fix rounds itself.
- At the end: the full suites on a clean clone, one final review by two fresh readers, one round of fixes, the PRDs and Notion, then the owner's word before anything is pushed.

---

### Task 1: Measures, reports and Late

**Files:** create `drizzle/0005_support_figures.sql` (generated; the tables of Tasks 2 and 3 are in it, so that it is generated once), `services/support/{measures,reports,late}.ts`, `routes/support/reports.ts`, `test/integration/support-{reports,late}.test.ts`; modify `db/schema-support.ts`, `services/support/{triage,merge,databases,inbox,worker,erasure}.ts`, `services/notifications.ts`, `routes/support/databases.ts`, `test/unit/migrations.test.ts`, the upgrade tests.

**Produces:**
- `support_measures`: `conversation_id` (null once it is gone), `support_database_id`, `opened_at`, `solved_at timestamptz[]`, `reopened_at timestamptz[]`, `first_reply_seconds`, `solution_seconds`, `by_team` (opened by the team: in neither time), `channel`, `tag_ids`, `app_version`, `assignee_id`, `rating`, `measured_at`.
- `support_databases`: `reply_target_hours`, `ratings` (both off). `support_conversations`: `late_told_for` (the `awaiting_since` it was announced for).
- `measureChanged(ctx: AppContext): Promise<number>`, a worker's pass every 30 seconds; `leaveMeasures(tx: Db, ids: readonly string[]): Promise<void>`, called by `purgeWhole` before the rows go.
- `readReport(ctx, access, principal, { from: string; to: string; split?: 'channel' | 'tag' | 'assignee' | 'version'; timezone: string }): Promise<SupportReport>`.
- `announceLate(ctx: AppContext, now?: number): Promise<number>`; `isLate` in the rows of the inbox.

- [ ] **Step 1:** Failing tests, `support-reports.test.ts`:

```ts
it('counts opened, solved, reopened and waiting, and the same range before');
it('takes the time to first reply from the person’s first message to the first reply that left, the acknowledgement excepted');
it('takes the time to solution to the last time it was solved, and counts one opened by the team in neither');
it('counts nothing of a reply that was taken back, and a reopening once');           // GAPS: "A reopening may be counted twice"
it('gives the same figures after retention, an erasure and a deletion, and no row then leads to a conversation');
it('leaves out filtered conversations, and counts a merged one once');
it('names an assignee to an Admin and to themselves alone');
it('shows no share of ratings under ten answers');
it('shows the ten tags and the ten versions with the most, with their change, and crash-free sessions only to who may read them');
it('answers within 300 ms on 200,000 measures');                                       // behind INLET_LOAD
```

- [ ] **Step 2:** Failing tests, `support-late.test.ts`: with a target of four hours, answered after three is never Late; left for five it is announced once, is first in To answer, and is Late again only for a new wait; snoozed, solved, filtered or answered meanwhile is not announced; switching the target on announces those that wait already as one message with their number.
- [ ] **Step 3:** Run them: FAIL. Generate the migration, implement. The measure is written from the activities `state_changed` of the conversation, never by those who change a state.
- [ ] **Step 4:** Run both, `support-erasure`, `support-retention`, `migrations`, `upgrade-*`: PASS. Commit.

### Task 2: Webhooks

**Files:** create `services/support/{webhooks,webhook-events}.ts`, `routes/support/webhooks.ts`, `test/integration/support-webhooks.test.ts`; modify `services/email/{webhooks,webhook-sender}.ts` so that both types use them, and `services/support/{timeline,replies,inbound,client,changes,deliveries,hold,erasure,databases}.ts`, `services/notifications.ts`.

**Interfaces:**
- Consumes: the tables `support_webhook_endpoints` and `support_webhook_deliveries` of Task 1's migration, with the columns of Email's, but for `list_ids`, `streams` and `labels`.
- Produces: `WebhookKind = { endpoints; deliveries; held: SQL; disabled(tx, endpoint): Promise<void> }`, one for Email and one for support, given to `WebhookSender`; `queueSupportEvents(tx: Db, databaseId: string, events: readonly SupportEvent[]): Promise<void>`; the events `conversation.opened`, `conversation.state_changed`, `conversation.assigned`, `conversation.tagged`, `conversation.rated`, `message.received`, `reply.sent`, `reply.failed`.

- [ ] **Step 1:** Failing tests:

```ts
it('sends each event once, signed, in the transaction that recorded it');
it('carries the text and whether the sender is verified, and never a note');
it('says nothing of a filtered conversation, of a reply that was taken back, or of an erasure');
it('takes a person out of the deliveries when they are erased, waiting ones included');
it('keeps what waits during a hold, and lets it go under the same IDs');
it('disables an endpoint that failed for three days, and announces it');
it('gives a key what the matrix does: read, pause, test, send again; never create or resume');
it('keeps Email’s webhooks as they were');                                            // its own suites, unchanged
```

- [ ] **Step 2:** Run: FAIL. Implement. A slow receiver of one type takes no place from the other.
- [ ] **Step 3:** Run with every `email-webhook*` suite: PASS. Commit.

### Task 3: Ratings, on the server and in the SDK

**Files:** create `services/support/ratings.ts`, `public-email/rating.ts` (the page `/s/r/{token}`), `test/integration/support-ratings.test.ts`; modify `routes/support/client.ts`, `services/support/{client,replies,support-mail,erasure,exports,hold}.ts`, the words of support emails and their list in `docs/plans/support-release-13-words.md`, `packages/sdk/src/support/{client,conversation,types,electron,electron-renderer}.ts` and their tests.

**Interfaces:**
- Consumes: `support_ratings` of Task 1's migration (`conversation_id`, `solution` (the time it was solved), `answer`, `comment`, `by` (`app` or `email`), `created_at`, `changed_at`; one per solution).
- Produces: `rate(ctx, conversation, { solution: Date; answer: 'yes' | 'no'; comment?: string; by }): Promise<void>`; `POST /conversations/{id}/rate`; the snapshot's `canRate: boolean` and `rating`; `rate({ answer, comment }): Promise<SupportResult>` in the SDK.

- [ ] **Step 1:** Failing tests:

```ts
it('asks after a solution by the team, once for each, and never after an automatic one');
it('records nothing when the link is opened, by GET or HEAD, and records the button that is pressed');
it('reopens the conversation on a No, once, and leaves it on a change back to Yes');
it('lets the answer be changed for seven days, and refuses it after');
it('puts the question in the email of the requester alone, and in none of the others');
it('answers as for an unknown address once the conversation or its database is gone, and during a hold records all the same');
it('takes the comment out with an erasure, and has it in the export of the person');
it('has the page in the languages of the emails, without a cookie or a script');
```

- [ ] **Step 2:** Run: FAIL. Implement. The token is a keyed hash, as a reply address is, and is in no log.
- [ ] **Step 3:** In the SDK: `rate` for browser, Node, Electron and React Native, its budget, and the `allowed` list of `support-electron.test.ts`. Run the SDK's suites: PASS. Commit.

### Task 4: On screen

**Files:** create `components/support/{reports,settings-webhooks}.tsx`, `e2e/ui/support-{reports,ratings}.spec.ts`; modify `pages/support-database.tsx`, `conversation-list.tsx`, `timeline.tsx`, `settings-general.tsx`, `components/email/webhooks.tsx` (shared by both types), `lib/support-inbox.ts`.

- [ ] **Step 1:** Failing specs: Reports with its range, its comparison and one split, each figure with its definition one press away, and what an empty range says; Late in words in the list and in the conversation; the target and the ratings switched on by an Admin, read by a Viewer; the rating and its comment in the conversation; an endpoint added, tested, paused and its deliveries read, with what the data contains said before it is added.
- [ ] **Step 2:** Implement. Reports loads on its own, as the charts of UX Analytics do, and uses them. 390 and 1440 pixels, both themes, keyboard alone.
- [ ] **Step 3:** Run them with `email-webhooks` and the support specs: PASS. Commit.

### Task 5: Tools, papers and proof

- [ ] **Step 1:** MCP tools: `get_support_report`, `list_support_webhooks`, `list_support_webhook_deliveries`, `pause_support_webhook`, `test_support_webhook`, `redeliver_support_webhook`, `delete_support_webhook`; `update_support_database` takes the target and the ratings. A comment stands behind the mark of data. `LATER` of `mcp.test.ts` is empty.
- [ ] **Step 2:** Acceptance, in `support-acceptance.spec.ts`: the criteria of section 12 on ratings, the target, webhooks, the rating link after a deletion, and webhooks under the hold.
- [ ] **Step 3:** The load of 9.4 again with an endpoint that receives, a target, and a report asked by five members. The image before on the migrated database.
- [ ] **Step 4:** `docs/{SUPPORT,API,MCP,USING-INLET,DEPLOYMENT,GAPS,ROADMAP}.md`, the SDK's README, `docs/openapi.json`, the PRD's status in `docs/prd` and Notion.
- [ ] **Step 5:** The full suites on a clean clone, the final review, one round of fixes.

## Coverage

| Requirement | Task |
| --- | --- |
| SU-120, SU-121, SU-122, SU-123 | 1, 4 |
| SU-124 | 1, 4 |
| SU-125, the question of SU-066, SU-162, SU-169 | 3, 4 |
| SU-130, SU-132 (`support_late`, `support_webhook_disabled`) | 1, 2 |
| SU-133, FD-034 | 2, 4 |
| SU-004, SU-140, SU-141, SU-142 for what is new | 1, 2, 3 |
| SU-151, SU-154, section 8.3 | 5 |
| Sections 9.4, 11, 12 | 5 |

## Decided here, confirmed by the owner on December 28, 2026

1. **Reports are up to a minute old.** It keeps the inbox fast, and the page says when they were read.
2. **The first announcement after a target is switched on is one message with a number**, not one for each conversation that waits already.
3. **`rate` goes into `inlet-sdk` 0.6.0**, which is not published yet, so that applications change once.
