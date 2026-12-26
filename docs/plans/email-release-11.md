# Release 11 (Newsletters and Campaigns): implementation plan and handoff

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status: being built since December 25, 2026, on the branch `guiguito/mail_campaigns`.** Update this file in the same change as the code it describes; add "From task N" at the end for whoever comes next.

**Goal:** a team can publish a newsletter with public pages and send a campaign in waves, judge both by a goal, and never write twice to anybody or to somebody who left.

**Architecture:** issues and campaigns are one kind of row, a *sending*, in one table with one state machine. A runner in the email worker starts, stages, releases and ends sendings; the messages it stages go through Release 10's queue unchanged. Everything a sending needs is in PostgreSQL; ClickHouse is read only for goals on product events.

**Tech stack:** what the repository has: Fastify, Drizzle, Zod, PostgreSQL, React, Vitest, Playwright, `sharp`. No new npm dependency.

**Spec:** `docs/prd/email.md` (hub), `email-delivery.md` 3.3, 3.6, 3.7, `email-newsletters.md` 3.7 to 3.10, `email-campaigns.md` 3.1 to 3.6 and 3.9 with Appendix A. Read also `docs/plans/email-release-10.md` ("Decisions every piece follows" and every "From piece N": the seams), and `docs/DECISIONS.md` 37.

## Global constraints

- Everything under "Decisions every piece follows" of the Release 10 plan still holds: where code lives, one way in and one way out of the queue, conditional state changes, counters in the transaction, no script, cookie or third party needed on a public page, no provider named above its adapter.
- **Release 11 only.** No flow, no signal rule (EM-065), no question block, no replies, no EM-632. They are not shown or listed.
- **The live server holds real data and is never wiped.** Every schema change is a new migration that only adds (Task 1).
- Works without ClickHouse, but for goals on product events (EM-627), the link (EM-106) and hourly detail.
- No publishable key opens any route here. A key never causes mail to many while key sending is off (EM-150), nor any service campaign ever (EM-602).
- Requirement IDs are cited in the code that implements them. Library facts come from Context7.
- A behaviour that departs from a PRD is amended in Notion and in `docs/prd` in the same change (Task 20 lists those already known).
- Interface: 390 pixels, both themes, keyboard. Voice of Foundations 20.6. No new UI library.
- Limits, verbatim: 50 newsletters a database; waves default 5, 15, 30, rest, four hours apart; test share 20%; cap 1 to 50 messages in 1 to 90 days, 2 in 7 when switched on; quiet hours 22:00 to 8:00; holdout 1 to 50%, 10% when switched on; goal window one hour to 90 days, seven days by default; custom events 25 params, 500 names, 13 months; feed 25 issues; 6 on the subscribe page; automatic messages 100 an hour and 500 a day.

## Review focus

What the PRDs imply and nobody would think to test. Each has its test in the task named.

1. A schedule at a time a clock change skips or repeats, or a newsletter whose timezone changes after scheduling: it leaves at the instant that was shown. (Task 2, Task 5)
2. A contact deleted, erased or given another address between staging and their wave: nothing to the old address, the counts still add up, nobody is stuck in `pending`. (Task 4, Task 15)
3. Very small audiences: 3 people with a plan of 5, 15, 30; a test or a holdout that rounds to nobody; an audience that is empty by the time it starts. Every person is released once and the sending ends. (Task 2, Task 6)
4. The segment, the list or the content is edited between the count on screen and the press on Send: refused with the new number, never sent to a number nobody confirmed. (Task 5)
5. A title with no Latin letter, or two issues of one title: a usable, unique slug, never empty and never a reserved word. (Task 11)

## Decisions every task follows

**Migrations (agreed by the owner on December 25, 2026; it changes DECISIONS 35.2).** The baseline of Release 10 is on the live server, so `0000_initial_schema.sql` is frozen and Release 11 is `0001_…`, made by `drizzle-kit generate` and applied by the migrator that already runs at start. No code of ours is needed, unlike the one-off upgrade of 37.20, which 37.20 itself said could not serve again. Every later release does the same. *Rejected:* another one-off upgrade recognised by a hash, once for each of Releases 11 to 15.
- A migration only adds: no drop, rename or change of type. The previous image then still starts on the database.
- **Going back to Release 10 is safe only with no sending in progress**: its queue does not know that a sending is paused and would send what waits. `docs/DEPLOYMENT.md` says to stop or finish them first.

**One table for sendings.** `email_sendings` holds issues and campaigns; `kind` tells them apart. What a person edits is one JSON document, `draft`, with a `revision`. Scheduling or sending copies it to `version` and freezes its content (EM-453, EM-472). The worker reads `version` only.

**The audience is a table, the queue is another.** Starting a sending writes everybody once into `email_audience`, in one statement, with their place, group and variant. Messages are then made from it in batches, all `pending`; a wave turns the next places to `queued`. So a crash resumes from `staged_place`, a holdout is a row without a message, and both groups of a comparison are read from one table.
- `place` is the order of leaving: the test first, then the others, each by hash (Appendix A.1). Shares are exact counts by rank, so the numbers shown are the numbers sent.
- The wave of a message is written when it is released, not when it is staged, because the plan stays adjustable (EM-604).
- People refused at staging (suppressed, paused) get no message; their numbers by reason are kept in `left_out` and shown in the report.

**Every "at once", "first tenth" and plan is the same plan object** (`planSteps`). There is one release path.

**A test never shares a wave with the others.** A release goes no further than the last place of the test until there is a winner. The figures of the test are then those of the waves that hold it, without another counter.

**Pausing takes effect in the claim.** The queue passes over the sendings that may not send, as it does over paused domains, and `recordAttempt` reads the sending again `for share`, so no attempt begins after a pause has committed (EM-228, EM-229). Order of locks: database, address, contacts, **sending**, connection, messages, counters.

**The number a person confirms** is who would receive it now: eligible, without the holdout and those over the cap. `countAudience` is the only function that computes it; the dialog, the routes, the check at the scheduled time and MCP all use it.

**Goals have two readings.** On the message, after its acceptance: "people who did it after" (EM-625). On the audience row, from the release of its wave: the comparison with the holdout (EM-626). Neither is derived from the other.

**Public pages** stay HTML from the server. The one script counts presses and shares and tells the frame's height; it is inline, allowed by its hash, and every page works without it (EM-480).

**Rejected:** two tables for issues and campaigns (every guard, wave and report twice); wave jobs in memory (EM-221); a segment evaluated in each wave (EM-604); drawing by `random()` (nothing could be recomputed or explained).

## How every task runs

Five steps, each ticked in the task:

1. **Red.** Write the tests the task lists, with the names given. Run the file: `cd apps/api && INLET_TEST_SLOT=<slot> npx vitest run test/integration/<file>` (or `test/unit/<file>`). They fail because the function or route does not exist.
2. **Green.** Implement the interfaces as named. Run the same command until it passes.
3. **Whole.** `npm run typecheck`, then `INLET_TEST_SLOT=<slot> npm run test:unit -w @inlet/api` and `npx vitest run test/integration/email-` in `apps/api`. No failure.
4. **Record.** Routes: Zod schemas, a row in `matrix` of `email-acceptance.test.ts`, `npm run openapi`. A route a key may call and that has no tool yet gets a line in `WITHOUT_TOOL` there, "Task 16"; Task 16 leaves none. Activity: each task adds the kinds of what it records, by the names listed in Task 15. New kinds: their words wherever a typed table asks. Documents: `docs/API.md`, `docs/EMAIL.md`. "From task N" below; reasons in `docs/DECISIONS.md` 38.N.
5. **Commit** with the message given.

Agents that work at the same time use different slots (1 to 9) and stay in their files. Paths below are short: `shared/` is `packages/shared/src/email/`, `svc/` is `apps/api/src/services/email/`, `routes/` is `apps/api/src/routes/email/`, `pages/` is `apps/api/src/public-email/`, `web/` is `apps/web/src/components/email/`, `it/` is `apps/api/test/integration/`, `unit/` is `apps/api/test/unit/`.

## Order

| # | Task | Needs |
| --- | --- | --- |
| 1 | Migrations, every table | — |
| 2 | Shared logic: plans, shares, schedules, quiet hours | — |
| 3 | Content with two versions, link parameters, stricter tracking | 1, 2 |
| 4 | Audience: count, draw, stage | 1, 2, 3 |
| 5 | Campaigns, and the life of a sending | 4 |
| 6 | Waves, the guard, follow-ups and retries | 5 |
| 7 | Tests of two versions | 6, 9 |
| 8 | Frequency cap and quiet hours | 5 |
| 9 | Custom events, goals, holdouts | 6 |
| 10 | The linked analytics database, goals on product events | 9 |
| 11 | Newsletters and issues | 5 |
| 12 | Welcome messages, and what a key may cause | 11 |
| 13 | Subscribe page and embed | 11, 12 |
| 14 | Reader, archive, feed, sitemap, sharing image, page figures | 13 |
| 15 | Reports, Overview, calendar, notices, webhooks, retention, erasure, restore | 6 to 11 |
| 16 | MCP tools and prompts | 15 |
| 17 | Interface: the send dialog and campaigns | 6 to 9, 15 |
| 18 | Interface: newsletters, issues, calendar | 14, 17 |
| 19 | Interface: limits, keys, events, segments, Overview | 8 to 12, 17 |
| 20 | Verification, documents, PRDs | all |

One at a time, in this order: 1, 2, 3, 4, 5, 6, 8, 9, 7, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20. Task 7 comes after 9 because a winner may be chosen by goal.

---

### Task 1: Migrations and every table

**Files:** modify `apps/api/src/db/schema-email.ts`, `schema.ts` (`notification_deliveries`), `packages/shared/src/ids.ts`, `packages/shared/src/notifications.ts`, `apps/api/package.json` (`db:generate` becomes `drizzle-kit generate`), `apps/api/test/setup/global.ts` (`hasCurrentBaseline` compares every migration, not one), `harness.ts` (`TABLES`), `test/setup/email.ts` (`fillEmailDatabase`), `svc/removals.ts`, `CONTRIBUTING.md`, `docs/DECISIONS.md` 35.2 and 38.1. Create `apps/api/drizzle/0001_newsletters_and_campaigns.sql`. Delete `src/db/baseline.ts` and `unit/baseline.test.ts`: the frozen file is already partitioned. Tests: `unit/migrations.test.ts`, `it/upgrade-to-email.test.ts`, `it/email-schema.test.ts`.

`upgrade-to-email.ts` stays: it reads the first migration, which is still Release 10's, and `0001` follows it.

**Interfaces, produces:**
- IDs: `emailNewsletter: 'nwl'`, `emailIssue: 'iss'`, `emailCampaign: 'cmp'`.
- `EMAIL_NOTIFICATION_KINDS` and `inlet_delivery_kind` gain `email_sending_finished`, `email_sending_paused`, `email_sending_held`, `email_sending_failed`, `email_automatic_held`; `notification_deliveries.email_activity_id` (cascade) is the source of the finished and failed ones.
- Enum `inlet_email_sending_state`: `draft, scheduled, held, sending, paused, sent, stopped, failed`.

| Table or column | Holds |
| --- | --- |
| `email_newsletters` | `id`, database, `list_id` (unique), `name`, `slug` (unique in the deployment), `description`, `sender_id`, `brand_id`, `timezone`, `default_language`, `languages text[]`, `words jsonb` (per language), `pages jsonb` (each switch of EM-460, EM-468, EM-469), `embedding`, `embed_origins text[]`, `asks jsonb` (first name, language, tracking consent and its words), `frequency_cap boolean`, `quiet_hours boolean`, `revision` |
| `email_newsletter_slugs` | former `slug` (primary key), `newsletter_id`: redirects until somebody else takes it |
| `email_sendings` | `id`, database, `kind` (`issue` or `campaign`), `state`, `name`, `key`, `draft jsonb`, `revision`; the frozen side: `version jsonb`, `version_revision`, `content_version_id`, `stream`, `list_id`, `segment_ids text[]`; `newsletter_id`, `slug` (unique in it), `public`, `web jsonb`, `web_published_at`, `web_corrected_at`, `web_removed_at`; `scheduled_at`, `scheduled_local text`, `scheduled_timezone`; `confirmed_count`; `started_by_user_id`, `started_by_credential_id` (whose act makes it leave); `held_reason`, `held_at`, `paused_by` (`person` or `guard`), `paused_figures jsonb`; `salt`, `audience_size`, `held_out`, `test_size`, `left_out jsonb`, `staged_place`, `staged_at`; `released_place`, `next_wave_at`; `winner`, `winner_by` (`person`, `rule`, `unclear`), `winner_at`; `guard_since`; `goal_until`, `goal_figures jsonb`; `follows_id`, `follows_what`; `started_at`, `finished_at`, `archived_at`, author columns, timestamps |
| `email_waves` | sending and `number` (primary key), `from_place`, `to_place`, `people`, `released_by_user_id`, `released_by_credential_id` (both null: by itself), `created_at`, `released_at`, `handed_over_at` |
| `email_audience` | sending and contact (primary key; contact cascades), `place`, `held_out`, `in_test`, `variant`, `language`, `started_at`, `goal_reached_at` |
| `email_custom_events` | `id uuid`, database (no foreign key, a row in `LARGE_TABLES`), `event_id` (unique in the database), `contact_id`, `name`, `params jsonb`, `occurred_at`, `recorded_at` |
| `email_event_names` | database and `name` (primary key), `params jsonb` (types seen), first and last use |
| `email_page_counters` | newsletter, `issue_id` (empty for none), `language`, `placement`, `referrer`, `day` (primary key), `views`, `presses`, `button_presses`, `shares`, `sign_ups`, `confirmed` |
| `email_databases` | `cap_messages`, `cap_days` (null: off), `quiet_from`, `quiet_to` (minutes, null: off), `analytics_database_id` (set null), `analytics_linked_at`, `custom_event_months` (13) |
| `email_analytics_refusals`, `email_click_removals` | Task 10: what the linked database refused, by code; the clicks to delete there |
| `email_analytics_copies` | Task 10: the batch that the linked database is being asked to take |
| `email_lists` | the five `welcome_*` columns, as the `confirmation_*` ones, and `welcome_on` |
| `email_messages` | `counts_toward_cap boolean not null default false` |
| `email_content_versions` | `sender_names jsonb` (by variant), `link_params jsonb` |

Indexes: sendings by `(database, state)`, by database where not over (Task 5; it took the place of `scheduled_at` and `next_wave_at`); audience by `(sending, place)` and by contact; messages `(contact_id, first_attempt_at) where counts_toward_cap`, `(sending_id, wave) where state in ('queued','sending') and sending_kind in ('issue','campaign')`, `(contact_id, goal_reached_at) where goal_reached_at is not null`; events `(contact_id, occurred_at)`, `(database, recorded_at)`; message events `(recorded_at) where copied_to_analytics = false`.

- [x] **Red**
  - `unit/migrations.test.ts`: "the baseline of Release 10 is byte for byte what the live server applied" (sha256 of `0000` equals that of `git show 87c2e79:apps/api/drizzle/0000_initial_schema.sql`, written in the test); "a later migration only adds" (no `DROP`, `RENAME`, `ALTER COLUMN … TYPE` or `SET NOT NULL` in `0001` onwards).
  - `it/upgrade-to-email.test.ts`: "a database of Release 10 with mail in it keeps every row" (apply `0000`, `fillEmailDatabase`, then `runMigrations`: each old column equal); "Release 10 still writes to the upgraded database" (an insert that names only its columns succeeds in `email_messages`, `email_lists`, `email_databases`).
  - `it/email-schema.test.ts`: the plan of each index above; deleting a database leaves no row in any new table.
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Release 11 (Email): migrations that add to the live schema, and every table of sendings`

### Task 2: Shared logic

**Files:** create `shared/sendings.ts`, `shared/statistics.ts`, `shared/schedule.ts`, `shared/newsletter.ts`; export them from `shared/index.ts`. Tests: `unit/email-sendings.test.ts`, `unit/email-statistics.test.ts`, `unit/email-schedule.test.ts`.

**Interfaces, produces** (pure, browser-safe):

```ts
// sendings.ts
export const SENDING_STATES, HELD_REASONS = ['audience_grew','preflight_failed','events_missing','key_sending_off','restored_from_backup','wave_held'] as const;
export const NEXT_SENDING_STATE: Record<SendingState, readonly SendingState[]>;   // EM-217's table
export const audienceSchema;  // {segmentId?|rules?, tags: string[], exclude: {lists, segments, tags, sendings: string[]}}
export const planSchema;      // {steps: ({percent}|{people}|{rest:true})[], release: 'by_hand'|'by_itself', everyMinutes: number}; ends with rest
export const testSchema;      // {what: 'subject'|'sender_name'|'content', b: {subjects?|senderName?|content?}, sharePercent, splitPercent, choose: 'person' | {by: 'goal'|'clicks', afterHours: 1..168}}
export const goalSchema;      // {source: 'custom'|'analytics', event, param?: {key, operator, value}, windowHours: 1..2160}
export const linkParamsSchema; // {on, source, medium, campaign}
export const sendingDraftSchema; export type SendingDraft;
export const WAVE_PLANS;      // the four of EM-611; the fifth follows the warm-up
export function firstTenth(people: number): Plan | null;              // EM-262: null at 2,000 or fewer
export function planSteps(plan: Plan, people: number): number[];      // people in each wave; sums to `people`; no zero
export function groupSizes(people: number, o: {holdoutPercent, sharePercent, splitPercent, canTakePart?}): {heldOut; test; a; b};
export function audienceGrew(confirmed: number, now: number): boolean; // EM-151
export function withLinkParams(address: string, params): string;       // textual: never re-encodes, keeps #fragment and merge tags
// statistics.ts
export function compareShares(a: {count; of}, b: {count; of}): {difference: number; low: number; high: number; clear: boolean} | null; // A.3; null below 30
export function peopleNeeded(from: number, to: number): number;        // 80% power, 5% two-sided
// schedule.ts
export function instantOf(local: string /* 2027-03-28T02:30 */, timezone: string): {at: Date; resolved: 'exact'|'skipped'|'repeated'};
export function quietUntil(now: Date, timezone: string, hours: {from: number; to: number}): Date | null;
// newsletter.ts
export const RESERVED_ISSUE_SLUGS = ['embed','subscribe','feed.xml','sitemap.xml','image','icon','seen'];
export function slugOf(title: string, fallback: string): string;
```

- [ ] **Red**
  - "a plan of 5, 15, 30 and the rest gives 1,000 people 50, 150, 300 and 500"; "every plan releases everybody once, whatever the size" (each of the four plans for 1 to 2,000 people: sum equals people, no wave of zero); "three people and 5, 15, 30" gives `[1, 1, 1]`.
  - "a first tenth is of 500 at least, and only above 2,000": `firstTenth(2000)` is null, 2,001 gives 500 then the rest, 40,000 gives 4,000.
  - "10% becoming 12% needs about 3,800 in each group": `peopleNeeded(0.10, 0.12)` within 3,800 to 3,900. "Newcombe on Wilson": 56 of 70 against 48 of 80 gives 0.2000, from 0.0524 to 0.3339 within 0.0001 (his published example). "below 30 there is no comparison"; "two equal shares are not clear".
  - "an audience grew by more than a tenth or ten people, the larger": (100, 110) false, (100, 111) true, (20, 30) false, (20, 31) true.
  - "9:00 in Paris is 8:00 UTC in January and 7:00 in July"; "02:30 on a night that skips it is the first valid instant, and says so"; "02:30 on a night that repeats it is the first of the two".
  - "at 23:00 in Tokyo and 15:00 in Paris only Tokyo waits, until 8:00"; "the end follows a clock change"; hours that do not cross midnight.
  - `withLinkParams`: keeps `?a={{attr.x}}&b=2`, puts itself before `#part`, leaves a link that has `utm_source`, `mailto:`, `tel:`, and Inlet's own links.
  - `slugOf`: "Winter tides!" is `winter-tides`; "冬の潮" gives the fallback; "Embed" is not `embed`.
- [ ] **Green**, **Whole**, **Record**
- [ ] **Commit** `The rules of sendings: plans, groups, schedules, quiet hours, and what a difference means`

### Task 3: Content with two versions

**Files:** modify `svc/content.ts`, `svc/outgoing.ts`, `svc/preflight.ts`, `shared/compile.ts`, `svc/public-tokens.ts`. Create `pages/web-version.ts`. Tests: `it/email-content.test.ts`, `unit/email-render.test.ts`.

**Interfaces:**
- Consumes `withLinkParams`.
- `FreezeInput` gains `variants?: {b: Content; senderNameB?: string}`, `linkParams?`, `strictest?: {clicks: Mode; opens: Mode}`. With variants, `compiled` has the keys `a` and `b`; without, `''` as today. A language only one variant has is in that one alone. The hash covers all of it; a content frozen as before keeps its hash.
- `CompileContext.linkParams`: applied as links are compiled, in every format. `MessageContent.sender` takes its name from `sender_names[variant]`.
- `web_version_url` for issues and campaigns: `/e/w/{token}`, a `LinkPurpose` `web` (and its letter in `withoutLinkTokens`), which renders the message's content version, variant and language with `renderForWeb(template)` (create it in `shared/render.ts`): fallbacks or nothing for what is about the reader, `else` branches, no link of one recipient (EM-469). A test's renders its own inline content.

- [x] **Red:** "freezes two versions with their links, and renders each message from its own"; "a language only A has is rendered from A"; "a sender name of its own on version B"; "link parameters in HTML, text and Markdown links, not in `{untracked}` ones"; "a sending may be stricter than its database, never looser" (database `total`, sending `off`: no tracked address; database `off`, sending `total`: none either); "what Release 10 froze keeps its content version" (same ID when frozen again); "view in browser shows no name, no condition and no link of the reader's".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Content of two versions, with link parameters and a page to read it on`

### Task 4: The audience

**Files:** create `svc/audience.ts`, `svc/staging.ts`; modify `svc/states.ts` (`createMessages`), `svc/counters.ts`, `svc/segment-sql.ts` (`sendingExists`), `svc/segments.ts`. Tests: `it/email-audience.test.ts`, `test/load/email-staging-budget.test.ts`.

**Interfaces, produces:**
- `audienceSql(ctx, db, database, draft, now): Promise<SQL>`: a condition over `email_contacts`. Marketing: subscribers of the list. Service: everyone but those who hold only a `pending` subscription (EM-602). Then the segment, the tags, and `not` each exclusion; excluding a sending excludes its follow-ups. Something named that is gone throws `segment_invalid` or `not_found` with its path: never everyone (EM-603).
- `countAudience(ctx, database, draft): Promise<{recipients; matched; leftOut: Record<Reason | 'frequency_cap' | 'held_out', number>; languages: {language; people; edition}[]; emptyValues: Record<string, number>}>`.
- `drawAudience(ctx, tx, sending, now)`: one `insert … select` into `email_audience` with `refusalSql(…) is null`, ranked over `sha256(salt || ':place:' || contact_id)`, and `:holdout:`, `:test:`, `:variant:` for the other draws. A contact whose edition only one variant has is outside the test and holds that variant.
- `stageMessages(ctx, sendingId, stopping): Promise<boolean>`: 1,000 places at a time, from `staged_place`; answers whether it is finished. Values are those the content version reads.
- `createMessages(tx, rows)` in `states.ts`, the many-row form of `createMessage`, which now calls it.
- `email_recipients` is written when a message of an issue or a campaign is accepted, with its list, and not on a test connection (EM-142, EM-202): an exclusion reads it.
- `segmentUseCounters` and `listUses` count sendings `scheduled`, `held`, `sending`, `paused` by their frozen `segment_ids` and `list_id`.

Two traps: `moveCounters` treats two messages as alike without comparing `wave`, so a message that gets its wave would stay counted under wave 0: add `wave` and `variant` to `same`. And `created_at` follows `hold_since` as in `queueMessage`.

- [x] **Red:** "narrows a list by a segment and tags, and leaves out lists, tags and an earlier campaign with its follow-ups"; "an exclusion holds after the messages of that campaign are deleted"; "a list, a segment or a sending that is gone refuses, and never means everyone"; "a service campaign reaches who is on no list, and not who only awaits confirmation"; "draws the same places for the same salt" (recomputed in the test with `node:crypto`); "a holdout of 10% of 1,000 is 100 people without a message"; "killed between two batches, staging goes on and makes one message for each person"; "a contact deleted while it is staged leaves no message and no gap that stops it"; "a wave given to a message moves its figures" (counters equal the messages afterwards); load: 100,000 recipients in under 30 seconds beside 200,000 contacts.
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Who a sending is for: counted, drawn once, and staged so that nobody is forgotten or repeated`

### Task 5: Campaigns, and the life of a sending

**Files:** create `svc/sending-states.ts`, `svc/sending-acts.ts`, `svc/sending-runner.ts`, `svc/waves.ts`, `svc/campaigns.ts`, `routes/campaigns.ts`, `routes/sendings.ts`; modify `svc/sendings.ts`, `svc/worker.ts`, `svc/delivery.ts`, `svc/states.ts` (`ClaimFilter.heldSendings`), `svc/preflight.ts`, `svc/activity.ts`, `svc/test-messages.ts`, `svc/templates.ts` (a sending from a template, and a template from a sending, EM-422). Tests: `it/email-campaigns.test.ts`, `it/email-sendings.test.ts`, `it/email-sending-model.test.ts`, `it/email-delivery-kill.test.ts`.

**Interfaces, produces:**
- `moveSending(tx, id, from: SendingState[], patch): Promise<Row | null>`: the only writer of `state`; null when it had left those states, which a route answers as `sending_state_conflict` naming the present one.
- `freezeSending(ctx, tx, database, sending)`: `draft` to `version`, its content version, `version_revision`.
- Acts, each `(ctx, database, principal, id, input)`: `sendNow`, `schedule({local, timezone})`, `unschedule`, `updateScheduled`, `confirmHeld({confirmRecipientCount, hadLeft?})`, `pause`, `resume`, `stop`. Those that send take `confirmRecipientCount`, run pre-flight, and call `assertMaySend(ctx, database, principal, sending, what)`: `assertMaySendToMany`, and for a service campaign a signed-in Admin with `promotesNothing: true`.
- `assertMaySend` is in `sending-to-many.ts`, and takes `promotesNothing` last.
- `SendingRunner(ctx).tick()`: starts what is due, stages, releases, watches, ends; each step a conditional change, safe to repeat. A pass every second, and `nudgeSendings(ctx)` after an act. `drainSendings(ctx)` for tests.
- `releaseWave(tx, sending, people, by)`: here one wave of everybody; Task 6 cuts it by a plan. It inserts the `email_waves` row, conditional on `released_place`; the runner then moves its places `pending` to `queued` 500 at a time and sets `started_at` of its audience rows. A crash resumes from the row without `released_at`.
- `duplicateSending`, `deleteSending` (in `draft`, `scheduled`, `held` or `failed` before any message left; a started one by an Admin once it is over) and `archiveSending` (EM-605), for both kinds.
- `preflightSending(ctx, database, sending)`: `preflight` for each edition and variant with the `audience` check (EM-440), DMARC and quota from the count.
- `saveSending(ctx, database, principal, id, revision, patch)`: `stale_revision` as templates do. In `scheduled` or `held` it changes the draft only; started, it takes `plan`, `guard` and the end of a pause and refuses the rest by name. The end of a pause (EM-604) is an input of the act, `pause({until?})`, kept in a column `paused_until`: the runner resumes a person's pause then, never the guard's; `PATCH` may move it.
- Routes as Campaigns 4 and Newsletters 4 name them: `/campaigns…` and `/sendings/{id}/preflight|test|send|schedule|update-scheduled|confirm|pause|resume|stop`.

When its time comes: held if pre-flight fails or the audience grew (`audienceGrew`), `held` never lost: `confirm` sends it at once. Held seven days with nothing left returns to draft. A sending ends `sent`, `stopped` or `failed` by EM-217 when nothing is `pending`, `queued` or `sending`. `emailSendingsInProgress` counts `sending`, and `held` with messages still leaving. A sending's edits while scheduled become a copy when the scheduled version leaves (EM-472).

- [x] **Red**
  - "scheduled for noon, moved to 14:00, then unscheduled: nothing leaves at any of these times"; "moved earlier, it leaves at the earlier time"; "a sent one is not sent again" (`409 sending_state_conflict`).
  - "two people press Send: one sends, the other is told"; "a wrong number is refused with the right one", also after the segment was edited between the two (`recipient_count_mismatch`).
  - "grown by more than a tenth at its time, it is held until somebody confirms the new number"; "a pre-flight that fails at its time holds it, and says which check"; "an audience that is empty at its time holds it".
  - "typing in a scheduled campaign, or changing its brand, changes nothing that leaves until it is updated"; "a segment used by a scheduled campaign is not deleted".
  - "a pause stops new attempts within five seconds, and is not undone by a hundred events"; "paused before its first message and resumed, the whole wave leaves"; "stopping cancels what has not left, for good".
  - "leaves the list between staging and sending: `skipped`, `not_subscribed`".
  - "with key sending off a key cannot send, schedule, move, update, resume or confirm"; "a service campaign is refused to a Creator, and to a key even with key sending on".
  - The model test plays random acts, clocks and restarts against `NEXT_SENDING_STATE` (`INLET_MODEL_SEQUENCES`): nobody receives two messages, and every sending that nobody holds ends.
  - The kill test stages a real campaign through the route.
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Campaigns: written, scheduled, sent, held, paused and stopped, each change once`

### Task 6: Waves, the guard, follow-ups and retries

**Files:** create `svc/sending-guard.ts`, `svc/follow-ups.ts`; modify `svc/waves.ts`, `svc/sending-runner.ts`, `routes/sendings.ts`. Tests: `it/email-waves.test.ts`, `it/email-guard.test.ts`, `it/email-follow-ups.test.ts`.

**Interfaces, produces:**
- `releaseWave` of Task 5 by the plan: `planSteps`, or the size a person gives; held-out people whose place falls in the wave start with it. The next one is due `everyMinutes` after the hand-over (`next_wave_at`).
- `handedOver(db, sendingId, wave)`: no message of it `pending`, `queued` or `sending`, those whose `wait_reason` is `quiet_hours` apart (EM-612).
- `mayContinue(db, sending)`: `yes`, `wait` or `silent`: 80% of the accepted reported delivered or bounced; `silent` two hours after the hand-over, which holds it as `events_missing` with the numbers.
- `guardOf(db, database, sending)`: `judgeGuard` on the counters while `guard_since` is null; after a resume, on the messages accepted since, counted from `email_messages` only when a counter has moved. Crossing pauses with `paused_by: 'guard'`, the figures, and the domains and import sources most of it came from (EM-263).
- `followUp(ctx, database, principal, id, what: 'capped' | 'joined_since' | 'not_released' | 'not_received')`: a draft of the same kind with `follows_id`; an issue's has no page of its own. `not_received` needs `mayReceiveTwice` when some are `unknown`.
- `retryFailures(ctx, database, principal, id, {unknown?: boolean})`: `failed` to `queued` while `sending` or `paused` (EM-226).
- `excludeCause(…)`: a copy without the sources the guard named.
- Routes `/release` (`{people}` or `{percent}`, or `validation_failed`; always the number it reaches), `/hold`, `/retry-failures`, `/follow-up`.
- The plan that follows the warm-up: steps from `warmupVolumes` of the sender's domain, one a day.

- [x] **Red:** "releases 50, 150, 300 and 500 of 1,000, four hours apart, with nobody there" (clock by `vi.useFakeTimers({toFake: ['Date']})`); "three people and a plan of four waves: three waves, each person once"; "two people press Release: one wave"; "a release without a size is refused"; "a person holds the next wave, or releases it now"; "10,000 stop after the first tenth when 3% bounce for good"; "resumed, late news of the earlier ones does not pause it again, and new bounces do"; "with the events cut off it is held after two hours and goes on when a person says so"; "on day 3 of a warm-up its volume leaves and no more, and a receipt still does"; "each way forward writes to nobody twice" (every `followUp` kind, then one of the follow-up); "a plan edited after the second wave applies to the third".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Waves that release themselves, a guard on each sending, and a way forward for whoever was left`

### Task 7: Tests of two versions

**Files:** create `svc/variants.ts`; modify `svc/sending-runner.ts`, `svc/waves.ts`, `routes/sendings.ts`, `svc/preflight.ts`. Test: `it/email-variants.test.ts`.

**Interfaces, produces:** `testFigures(db, sending)`: by variant, over the waves up to `test_size`; `chooseVariant(ctx, database, principal | null, id, winner)`, conditional on `winner is null`, which sets the variant of every message still `pending` whose language both have; `dueWinner(ctx, sending)` in the runner, `afterHours` after the last message of the test was handed over. Clicks compare `trackedClicked` of `trackedDelivered`; goals compare people. Not clear: version A, `winner_by: 'unclear'`. Pre-flight fails a rule by clicks that expects fewer than 30 people a version tracked individually, a rule by goal without a goal, and names languages that take no part with their number. Route `/choose-variant`.

- [x] **Red:** "with 20% tested and a plan of 5, 15, 30, nobody else receives anything before the choice" (waves of 50 and 150 of 1,000, then none); "equal versions: not enough people to tell, and A leaves"; "a clear winner by goal goes to the rest"; "a rule by clicks is refused where nobody is tracked individually"; "a French reader of a test written only in English for B receives A, whichever wins"; "a person chooses before the rule, and the rule then does nothing"; "what leaves after the choice is not in the figures of the test"; "a test of the whole audience ends without a choice"; "a test of 2 people".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Two versions tested on some before the others, and an honest answer when there is none`

### Task 8: Frequency cap and quiet hours

**Files:** modify `svc/delivery.ts` (`recordAttempt`), `svc/suppressions.ts` (`Refusal` gains `frequency_cap`), `svc/audience.ts`, `svc/databases.ts`, `routes/deliverability.ts` (`/limits`), `svc/messages-read.ts` (`waitingFor`). Create `svc/cap.ts`. Tests: `it/email-cap.test.ts`, `it/email-quiet-hours.test.ts`.

**Interfaces, produces:** `overCap(tx, database, messages): Promise<Set<string>>`: with the contacts' rows locked `for no key update` in the order of their IDs, counts their messages with `counts_toward_cap` whose attempt is in the window and whose state is `sending` with a batch, `accepted`, `delivered`, `bounced` or `unknown`, those earlier in the same batch included. `staging` sets `counts_toward_cap`: campaigns always, issues when their newsletter says so. `overCapSql` is the same for a count. Order in `recordAttempt`: refusals, cap (`skipped`), quiet hours (`queued`, `not_before` at their end, `wait_reason: 'quiet_hours'`). `PATCH …/limits` takes `frequencyCap` and `quietHours`; a key may make them stricter only; exempting a campaign (`capExempt`) is a signed-in Admin's. `message_retention_months` may not be shorter than the cap's window (EM-140).

- [x] **Red:** "one issue that counts and one campaign, and the next campaign skips the person and says so"; "two campaigns at the same moment: only one passes" (two `Delivery` at once); "an exempt campaign passes, and counts for the next"; "service, transactional, confirmations and tests are outside"; "an unknown outcome counts, a failure does not"; "Paris at once and Tokyo at 8:00"; "a wave is handed over while some wait for the morning"; "the cap skips and the night delays: neither is silent" (`waitingFor.reason`, the count by reason); "a key may lower the cap and not raise it".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `A frequency cap two sendings cannot pass together, and nights that delay and never drop`

### Task 9: Custom events, goals and holdouts

**Files:** create `svc/custom-events.ts`, `svc/goals.ts`, `routes/custom-events.ts`; modify `svc/contacts-read.ts` (`contactTimeline`, `exportContact`), `shared/segments.ts` and `svc/segment-sql.ts` (field `event`), `svc/retention.ts`, `svc/databases.ts`. Tests: `it/email-custom-events.test.ts`, `it/email-goals.test.ts`.

**Interfaces, produces:**
- `POST …/events` `{contact: ContactRef, name, params?, occurredAt?, eventId?, createContact?}`: `202` with `{eventId, repeated}`. `contact_not_found` (404). `createContact` subscribes to nothing. Names `^[a-z][a-z0-9_]{0,63}$`, `email_` and `inlet_` refused, `email_limit_reached` past 500. `GET …/event-names`.
- `goalsReached(tx, contactId, event)`: in the transaction of the event, for sendings whose `goal_until` is ahead: `email_audience.goal_reached_at` when it came after `started_at` and within the window, and the message's when after its `accepted_at`, through `changeMessages`.
- `readGoal(db, sending)`: `{reached, share, medianMinutes, withoutUserId, comparison: {treated, heldOut, …compareShares} | null}`. `freezeGoals`: when the window is over, `goal_figures` is written and stays.
- Segment rule `{field: 'event', name, operator: 'performed' | 'not_performed', days, times?}`.
- The estimate of the editor: `peopleNeeded` with the size of the audience beside it.

- [x] **Red:** "one event ID twice is one event"; "an event for nobody is `contact_not_found`, and creates one only when asked, on no list"; "an event before the message, after the window, or of another name reaches nothing"; "reached once, by the first event"; "a parameter narrows the goal"; "held-out people receive nothing, are in no delivery figure, and count for the goal"; "with a message that changes nothing and a tenth bouncing, the shares are equal within chance" (2,000 people, seeded: `clear` false); "both groups' time starts with the wave"; "a segment of those who did not"; "events leave after their months, and with their contact".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Events a backend reports, goals they reach, and people kept back to compare with`

### Task 10: The linked analytics database

**Files:** create `svc/analytics-link.ts`, `svc/product-goals.ts`; modify `apps/api/src/services/analytics-ingest.ts`, `svc/states.ts` (`recordMessageEvents`), `svc/worker.ts`, `svc/consent.ts`, `routes/databases.ts`. Tests: `it/email-analytics-link.test.ts`, `it/analytics-ingest.test.ts`.

**Interfaces, produces:** `linkAnalytics(ctx, database, principal, analyticsDatabaseId | null)`: an Admin of both, same project; changing or removing it deletes the copied clicks. `recordMessageEvents` writes `copied_to_analytics` false while linked and null otherwise. `copyToAnalytics(ctx)`: a pass modelled on `EventStoreCopy`, 500 at a time, through `ingestAnalyticsBatch` with `source: 'email'`, the event's own ID, platform `server`, category `email` and the params of EM-106; `event_too_old` is counted and marked. `IngestInput.source?: 'email'`: without it the six names are refused with `invalid_event` in a linked database; with it no credential's rate limit applies. `forgetCopiedClicks`: one deletion a day for all withdrawals. `refreshProductGoals(ctx)`: hourly, for open goals of source `analytics`, user IDs 10,000 at a time, `min(time)` for each; people without a user ID are out of both sides and counted. `goal_until` past and the store silent: the goal stays open and says so.

- [x] **Red:** "a click becomes one background event of the same user, once, however often it is copied"; "a funnel goes from `email_clicked` to a product event of the same user ID"; "with the store stopped sending goes on, and the copy catches up"; "`email_sent` from an SDK is refused in a linked database and accepted in another"; "opens are not copied"; "a withdrawal deletes the clicks of that user within a day"; "an Admin of one of the two cannot link"; "a goal on a product event is found by user ID, and people without one are counted apart".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Email in the funnels of the product: a linked analytics database, and goals on what people did there`

### Task 11: Newsletters and issues

**Files:** create `svc/newsletters.ts`, `svc/issues.ts`, `routes/newsletters.ts`, `routes/issues.ts`; modify `svc/lists.ts` (a newsletter's list goes with it alone), `svc/databases.ts` (impact), `svc/media.ts` (`usesOf`), `svc/templates.ts` (`newsletter_id`). Test: `it/email-newsletters.test.ts`.

**Interfaces, produces:** `createNewsletter` makes its list (public, double opt-in) in the same transaction; defaults of EM-460; `email_limit_reached` at `emailNewslettersMax`. `proposeSlug(db, name)`; changing it writes `email_newsletter_slugs`, and a slug somebody takes is no longer a redirect. Issues are sendings of kind `issue`, `stream: 'marketing'`, the newsletter's list, sender, brand and timezone, through Task 5's `saveSending` and acts; cap and quiet hours as the newsletter chooses. `publishOnWeb(…)` (EM-476), `correctWebPage(…)` (sets `web_corrected_at`), `duplicateSending` and `deleteSending` of Task 5; a sent issue deleted leaves the archive (`web_removed_at`) and keeps its report until an Admin deletes that. Deleting a newsletter demands its name, is refused with `list_in_use` while a sending of it goes on, and says that its pages disappear.

- [x] **Red:** "a newsletter comes with its list, and both go together"; "a changed address redirects until another newsletter takes it"; "two issues of one title, and one with no Latin letter, have addresses of their own"; "a reserved word is no address of an issue"; "9:00 in Paris, in winter and in summer, whoever scheduled it from wherever, and a change of the newsletter's timezone moves nothing already scheduled"; "a merge tag in the subject arrives filled"; "`fr-CA` readers get the French edition and footer"; "two people edit one issue: the second is refused and nothing is lost"; "an issue is published on the web without being sent"; "a correction changes the page, not what was sent, and says when"; "a sent issue deleted leaves the archive and keeps its report".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Newsletters and their issues, on the sendings campaigns use`

### Task 12: Welcome messages, and what a key may cause

**Files:** create `svc/list-welcome.ts`, `svc/automatic.ts`, `routes/held.ts`; modify `svc/list-confirmation.ts` (its draft, save and publish take which message), `svc/subscriptions.ts` (listener), `svc/key-ceilings.ts`, `svc/databases.ts` (key sending off), `svc/contacts.ts`, `svc/bulk.ts`, `svc/imports.ts` (`sendWelcome`), `routes/lists.ts`. Tests: `it/email-welcome.test.ts`, `it/email-automatic.test.ts`, `it/email-acceptance.test.ts`.

**Interfaces, produces:** `welcomeListener(tx, change)`: a subscription that becomes `subscribed`, `many` false, once for each contact and list, message of kind `welcome`, stream `marketing`. `countAutomatic(tx, database, credentialId | null, addressHash): 'send' | 'hold'`: the limits of EM-153 over `email_key_reach` purpose `automatic`; what follows a person's own confirmation passes null and is never held. Held: state `pending`, `wait_reason: 'automatic_held'`; the call's answer says `automaticMessagesHeld`; one notification. `GET …/held`, `POST …/held/release`, `/drop`: a person only, with the number. `holdForKeySending(tx, databaseId)`: turning it off holds every sending whose `started_by_credential_id` is set and that has messages left, those released included.

- [x] **Red:** "a welcome is sent once, when they confirm, and again never, even after leaving and returning"; "an import and a batch send none unless a person asks, with the number"; "150 customers signed up by a key in an hour each get their confirmation, and after confirming their welcome, with key sending off"; "with single opt-in the 101st welcome in an hour waits for a person, who releases or drops it"; "turning key sending off holds what a key started, the wave on its way included, and nothing a person did"; the program of `email-acceptance.test.ts` that tries every way a key has: add every act of Tasks 5 to 12, 1,000 subscriptions one by one and 1,000 custom events.
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `A welcome, once, and what a key causes held at a number a person can read`

### Task 13: The subscribe page and its embed

**Files:** create `pages/newsletter-routes.ts`, `pages/newsletter-views.ts`; modify `pages/page.ts` (a page may be indexed, framed and hold the one script), `svc/link-domain.ts` (`LINK_PATHS` gains `/n/`), `apps/api/src/app.ts`, `shared/words.ts` and the 18 files of `shared/words/`, `docs/DEPLOYMENT.md` (`/n/` in every proxy example). Tests: `it/email-subscribe.test.ts`, `unit/email-words.test.ts`, `e2e/ui/email-newsletter-pages.spec.ts`.

**Interfaces, produces:** `GET /n/{slug}`, `GET /n/{slug}/embed`, `POST /n/{slug}/subscribe`, as a plain form from any site. The act calls `writeContact` with a `Proof` of source `public_page`, its placement and wording, and `askAgain: true`. `Send` gains `{index?: boolean; frame?: string; script?: string}`; the pages of `/e/` keep what they have. `frameHeaders` of `services/hosted-forms.ts` serves for the frame, its argument narrowed to the embedding rule and origins. The height goes out as `{source: 'inlet', type: 'height', slug, height}`, as hosted forms do. Limits: `emailPublicSubscribePerMinute` per address behind a trusted proxy, and EM-035 by address written to.

- [x] **Red:** "answers the same to a new, a subscribed, a suppressed and a refused address, in the same words and status"; "somebody already subscribed is told by a message, once a day"; "who left this list is asked to confirm, whatever its setting"; "a filled hidden field subscribes nobody and says the same"; "the box for tracking starts empty and its words are in the consent record"; "a user ID in the form is ignored"; "sets no cookie, needs no script"; "framed on a listed origin and nowhere else"; "each of the 18 languages has every new string"; browser: the page and the embed in English, French and Arabic, without a script, at 390 pixels.
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `A subscribe page and an embed that say the same to everybody`

### Task 14: Reader, archive, feed, sharing image and page figures

**Files:** create `pages/reader.ts`, `pages/feed.ts`, `svc/share-image.ts`, `svc/page-figures.ts`; modify `Dockerfile` (`fonts-noto-core`), `svc/worker.ts`. Tests: `it/email-reader.test.ts`, `it/email-page-figures.test.ts`, `unit/email-render.test.ts`, the browser spec of Task 13.

**Interfaces, produces:** The article is `renderForWeb` of Task 3. `GET /n/{slug}/{issue}`, `/feed.xml?language=`, `/sitemap.xml`, `/image`, `/icon`; all `404` with the archive off, a private or unsent issue always, but for a signed-in member, whose view is marked as a preview and not counted. `shareImage(brand, title)`: SVG with escaped text through `sharp`, 1200 by 630, kept by its hash. `POST /n/{slug}/seen` `{placement, issue?, channel?}`: known values only, `204`, counted in memory and written every two seconds as `flushTracking` does; `isMachine` leaves machines out; the referrer is its host or `ref`. `readNewsletterReport(ctx, database, id, days: 7 | 30 | 90 | 365)` (EM-481): a sign-up converts when confirmed, attributed by the placement in its consent record.

`ponytail:` titles in Japanese, Korean and Chinese are left off the sharing image, which then shows the logo and the colours: their fonts add some 90 MB to the image of the server. Add `fonts-noto-cjk` if a team asks.

- [x] **Red:** "the reader and the feed show no braces, no condition and no personal link for an issue that uses all of them"; "the archive off: the issue, its image, the feed and the sitemap are 404"; "a private issue is 404, and its reader still opens it from the message"; "a member sees an unsent issue, not counted"; "the feed holds the last 25 with stable identifiers, one per language"; "canonical, hreflang, direction, Article data"; "a title cannot add markup to the page, the feed, the data or the image"; "counts views and presses with no visitor in any row, and refuses a placement it does not know"; "a sign-up is a conversion once confirmed".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Issues on the web: a reader, an archive, a feed, and figures that count no visitor`

### Task 15: Reports, notices, retention, erasure, restore

**Files:** modify `svc/reports.ts`, `overview.ts`, `event-store-reads.ts`, `reputation.ts` (ledger), `exports.ts`, `notices.ts`, `services/email-slack-message.ts`, `shared/webhooks.ts`, `svc/webhook-events.ts`, `activity.ts`, `retention.ts`, `erasure.ts`, `hold.ts`, `states.ts`. Create `svc/calendar.ts`, `routes/calendar.ts`. Tests: `it/email-reports.test.ts`, `email-reports-model.test.ts`, `email-slack.test.ts`, `email-webhooks.test.ts`, `email-retention.test.ts`, `email-erasure.test.ts`, `email-hold.test.ts`.

**Interfaces, produces:**
- `REPORT_KINDS` and `HISTORY_KINDS` gain `issue` and `campaign`; `goalReached`, `skippedFrequencyCap` and `skippedHeldOut` are shown; a sending's report adds `waves`, `test`, `goal`, `leftOut`, `followUps`, and exports its people with their state (EM-671). `GET …/calendar?from=&to=` (EM-479). The Overview gains sendings in progress, scheduled and last.
- Slack: held and paused open an incident that closes when it goes on; finished and failed come from the activity. Words of hub 8.2. Webhooks: the four `sending.*` move to `WEBHOOK_EVENTS`.
- Activity kinds: `sending_sent`, `_scheduled`, `_unscheduled`, `_updated`, `_confirmed`, `_paused`, `_resumed`, `_stopped`, `_finished`, `_failed`, `_held`, `wave_released`, `variant_chosen`, `newsletter_deleted`, `welcome_published`, `automatic_released`, `automatic_dropped`, `cap_changed`, `quiet_hours_changed`, `analytics_linked`.
- Retention: `messageMonths` may not end before a running goal.
- Erasure: audience, holdouts, custom events, and rules of `draft` and `version` that name the address.
- Restore: `releaseHold` holds every `scheduled`, `sending` and `paused` sending as `restored_from_backup`. `confirmHeld({hadLeft: true})` records its messages as `unknown`, staging them so when there were none, and ends it `stopped`; `hadLeft: false` puts them back (`unknown` to `pending`, a move `NEXT` gains for this reason alone) and goes on once the number is confirmed.

- [x] **Red:** "a campaign's figures by wave, version, language, link and domain equal its messages, whatever the order of the events"; "a pause is told once, with its figures and no address"; "a restored campaign that was only scheduled sends nothing until a person says whether it had left"; "one half sent goes on without writing twice"; "a goal still open keeps its messages"; "an erased person is in no new table, and an import cannot subscribe them again"; "two sendings on one day are seen in the calendar"; "with ClickHouse stopped every report works".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `What a sending did, told where a team looks, and forgotten when it should be`

### Task 16: MCP

**Files:** create `apps/mcp/src/email-sending-tools.ts`, `email-campaign-tools.ts`, `email-newsletter-tools.ts`; modify `email-report-tools.ts` (prompts), `email-people-tools.ts`, `docs/MCP.md`, `README.md`. Tests: three files beside them in `apps/mcp/test`, `it/email-acceptance.test.ts` (`LATER_TOOLS` keeps flows and `get_email_reply_settings`).

**Interfaces, produces:** the names of hub 8.3, no other: 11 of newsletters and issues, `get_email_calendar`, 5 of campaigns, `count_email_audience`, `track_email_event`, `list_email_event_names`, `list_held_email_messages`, `preflight_email_sending`, `send_email_sending`, `schedule_email_sending`, `update_scheduled_email_sending`, `unschedule_email_sending`, `confirm_email_sending`, `follow_up_email_sending`, `release_email_wave`, `hold_email_wave`, `pause_email_sending`, `resume_email_sending`, `stop_email_sending`, `retry_email_sending_failures`, `choose_email_variant`. The welcome message goes through `publish_email_list_message`. Those that send to many are destructive and demand `confirmRecipientCount`. The three prompts of EM-157, each ending before the send.

- [x] **Red:** "lists the tools of 8.3 and no other" with the new count; each tool called once; "with key sending off the answer of `send_email_sending` is the page where a person can do it"; "a prompt never tells the agent to send".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Newsletters and campaigns for agents, up to the send`

### Task 17: Interface: the send dialog and campaigns

**Files:** create `web/campaigns.tsx`, `campaign.tsx` (the control room), `campaign-editor.tsx`, `audience-field.tsx`, `plan-field.tsx`, `test-field.tsx`, `goal-field.tsx`, `schedule-field.tsx`, `send-dialog.tsx`, `sending-parts.tsx`, `apps/web/src/lib/email-sendings.ts`; modify `web/messages.tsx`, `studio.tsx`, `pages/email-database.tsx` (panel `campaigns`), `template.tsx` (`PURPOSES`), `report.tsx`. Test: `e2e/ui/email-campaigns.spec.ts`. Use the `impeccable` or `frontend-design` skill within `apps/web/DESIGN.md`.

**Interfaces, produces:** `SendDialog({sending, act: 'send' | 'schedule' | 'update' | 'release' | 'confirm' | 'follow-up'})`: pre-flight, the exact count with who is left out and why, languages, connection and remaining quota, how long it will take (number over the least of 400 a second, the connection's rate less a tenth, and the quota), the first tenth, and a button that names the act: "Send to 4,812 people". `SendingState`, `WaveTable`, `useSending(id)` (refreshed while something moves). Reused as they are: `ContentEditor`, `useDraft`, `Preview`, `ChecksCard`, `SendTestDialog`, `segment-editor`. Addresses: `?tab=messages&panel=campaigns&open=cmp_…`. The time is shown in its zone and in the reader's, and a skipped or repeated one is named.

- [x] **Red:** browser: "writes a campaign for a list and a segment, tests two subjects, sets a goal, releases 5%, and the next wave leaves by itself"; "a bounce past the limit pauses it, the page says why, and a copy leaves out the import"; "somebody else edits the segment while the dialog is open: the new number is asked for"; "every state offers its acts and no other"; by keyboard, at 390 pixels, in both themes, with a picture of each screen.
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Campaigns on screen: written, sent and watched from one page`

### Task 18: Interface: newsletters, issues and the calendar

**Files:** create `web/newsletters.tsx`, `newsletter.tsx`, `newsletter-settings.tsx`, `issue.tsx`, `calendar.tsx`; modify `web/messages.tsx`, `lists.tsx` (the welcome message, through `confirmation.tsx`), `contacts.tsx` (empty state: share a subscribe page). Test: `e2e/ui/email-newsletters.spec.ts`.

**Interfaces, consumes** Task 17's `SendDialog`, `SendingState`, `ScheduleField`. The settings are one page with a live preview of the subscribe page, the reader, the embed and a message in each language (EM-486), from `POST …/newsletters/{id}/preview`, which renders the pages of Tasks 13 and 14 for words not saved yet. The report of EM-481 on `lib/chart.ts`; read the `dataviz` skill first. The calendar is a native table by week.

- [x] **Red:** browser, journey 5.2 whole: "creates Harbour Notes, a reader subscribes and confirms, the issue is previewed, tested, scheduled for Thursday, moved to Friday, and leaves on Friday once; the archive and the feed show it, and its report counts"; "typing in a scheduled issue says that the scheduled version is unchanged"; "the slug that is taken is answered with a free one"; pictures at 1440 and 390 pixels.
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `Newsletters on screen: issues, readers, pages and what they brought`

### Task 19: Interface: the rest

**Files:** modify `web/limits.tsx` (cap, quiet hours), `settings.tsx` (`KeySettings`: automatic messages and what is held; the linked analytics database; custom events' months), `segment-editor.tsx` with `segment-form.ts` (events, goals, a given sending), `contact.tsx` (events on the timeline), `contacts-bulk.tsx` and `imports.tsx` (confirmations and welcomes asked for, with the number), `overview.tsx`, `health.tsx` (`SENDINGS`), `activity.tsx`, `notify-panel.tsx`, `webhooks.tsx`, `hold.tsx` (each sending: had it left?), `lib/email-snippets.ts` (reporting an event). Create `web/held.tsx`. Tests: `e2e/ui/email-limits.spec.ts`, and additions to `email-hold.spec.ts` and `email-people.spec.ts`.

- [x] **Red:** browser: "sets a cap and a night, and the campaign says how many it will skip"; "releases what a key made wait"; "links an analytics database and says what is copied"; "answers whether a restored campaign had left"; "an import asks its people to confirm, with the number".
- [x] **Green**, **Whole**, **Record**
- [x] **Commit** `The settings, limits and records of sendings on screen`

### Task 20: Verification, documents, PRDs

**Files:** create `docs/plans/email-release-11-acceptance.md`; modify `scripts/email-load.mjs` (its campaign goes through the routes), `docs/EMAIL.md`, `API.md`, `MCP.md`, `USING-INLET.md`, `DEPLOYMENT.md`, `README.md`, `docs/prd/*` and Notion.

- [ ] **Every criterion**: hub 12, Delivery 6 marked Release 11, Newsletters 6, Campaigns 6 "Campaigns", each with its test in the acceptance document, and the rows the Release 10 document left as "later (R11)". Appendix B's rows of newsletters, campaigns, tests, cap, custom events.
- [ ] **Load** on the bundled stack at 2 vCPU and 4 GB: staging 100,000 in 30 seconds; a receipt handed over in 2 seconds beside it; a pause in 5. The figures go in DECISIONS 38. (The owner has accepted that the budgets do not hold beside the crash and config tests at full speed.)
- [ ] **Kill**: `INLET_ACCEPTANCE_FULL=1` with a real campaign, both provider adapters: none twice, none lost.
- [ ] **Upgrade in Docker**: the image of 87c2e79 with mail in it, then this one on the same volumes; then back to 87c2e79 with no sending in progress, and forward again. Data equal, seconds without service noted.
- [ ] **By hand**: every screen at 1440 and 390 pixels; the subscribe page and an issue on a real address; one campaign through Amazon SES to the mailbox simulator, and through Resend to `resend.dev`. Use `AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null`. No bounce or complaint test to a real address.
- [ ] **PRDs**, in Notion first and mirrored, checked with `scripts/prd-parity.mjs`. Known now: EM-061 (custom events as a field), EM-217 and EM-220 (`unknown` to `pending` for a restored sending), EM-469 (titles left off the sharing image in three languages), hub 7.1 (`/e/w/`), the status lines, Foundations' release table.
- [ ] **Review**: a fresh reviewer on the whole branch, then the pull request. Deploying is the owner's decision: a backup first, then watch the first start.
- [ ] **Commit** `Release 11 (Newsletters and Campaigns) verified as a whole`

## Coverage

| Requirements | Task |
| --- | --- |
| EM-003, EM-007 (new settings, newsletters) | 8, 9, 10, 11 |
| EM-005, EM-037, EM-068 (in progress, in use) | 4, 5, 11 |
| EM-020 (events on the timeline) | 9, 19 |
| EM-024 (welcomes asked for) | 12, 19 |
| EM-064 (goal, a given sending) | 4, 9, 19 |
| EM-080 (sample for an event) | 19 |
| EM-091, EM-100 to EM-104 (sendings in log, reports, Overview) | 8, 15, 17 |
| EM-105, EM-106 (event store, linked database) | 10, 15 |
| EM-120 to EM-123, EM-131 | 15 |
| EM-140, EM-142, EM-143, EM-146 | 8, 9, 15 |
| EM-150, EM-151, EM-153 | 5, 12 |
| EM-154, EM-156, EM-157 | 16 |
| Hub 11, restore | 15, 19 |
| EM-217, EM-221, EM-222, EM-228, EM-229 | 5 |
| EM-218, EM-226 | 6 |
| EM-250, EM-256 (stricter, link parameters) | 3 |
| EM-260, EM-262, EM-263, EM-266 (on a sending) | 6 |
| EM-271 (ledger) | 15 |
| EM-422 (copies), EM-440 (audience), EM-441, EM-442 (variants), EM-452, EM-453 | 3, 5 |
| EM-454, EM-460, EM-470 to EM-478 | 11, 18 |
| EM-461 to EM-463 | 13 |
| EM-465 | 12 |
| EM-466 to EM-469 | 14 |
| EM-479 | 15, 18 |
| EM-480, EM-481 | 14, 18 |
| EM-485 to EM-487 | 11, 16, 18 |
| EM-600 to EM-606 | 3, 4, 5, 17 |
| EM-610 to EM-616 | 6, 17 |
| EM-617 to EM-619 | 7, 17 |
| EM-620 to EM-623 | 8, 19 |
| EM-624 to EM-627 | 9, 10 |
| EM-630, EM-631 | 9 |
| EM-670 to EM-672 | 15, 17 |

EM-067's retry when the event store does not answer needs a signal rule, and comes with Release 12.

## Before the first task

- **The PRDs of Releases 13 to 15** (commit 386327e) are merged into this branch, since Notion has them already. They name two tools and routes of receiving domains (EM-247), which are of Release 12 or 13: Task 1 adds them to what `email-acceptance.test.ts` expects later.
- **That line of work will add migrations too.** Two branches that both generate `0002` meet at the merge: the second regenerates its own.
- **For the owner, not blocking:** fluent readers for the new words in 18 languages (EM-455); SES production access; `INLET_ENCRYPTION_KEY` on the live server; the proxy must pass `/n/`.

## Seams for later tasks

Each task appends what the next ones build on.

### From task 1

- **A column that is missing**: change `schema-email.ts`. Until `0001` is on a server, delete it with `meta/0001_snapshot.json` and its line in `meta/_journal.json`, and run `npm run db:generate -- --name newsletters_and_campaigns`; the test databases are created again by themselves. Add only: `unit/migrations.test.ts` refuses the rest.
- **A new table** has its row in `fillEmailDatabase` (never in `fillRelease10`, which is what Release 10 writes) and its name in `TABLES` of `harness.ts`.
- **The JSON columns** of `email_sendings` and `email_newsletters` are typed as plain records. Give them the types of Task 2 (`$type<SendingDraft>()`); that needs no migration.
- **`email_sendings`**: `kind = 'issue'` if and only if `newsletter_id` is set, a check of the table. `released_place`, `staged_place`, `held_out` and `test_size` start at 0; `audience_size` is null until the draw. `updated_by_…` is who edited the draft last.
- **Deleting a contact must delete its `email_custom_events`** (Task 9): there is no foreign key. Deleting a sending, a newsletter or a database is done by cascade and the removal worker.
- **Deleting a newsletter**: its row first, then its list (Task 11). The list alone is refused by PostgreSQL.
- **A share's channel** goes in `email_page_counters.placement` (Task 14).
- **Notification kinds**: Task 15 removes `NOT_ANNOUNCED_YET` from `notify-panel.tsx`, the line "Nothing yet" of `docs/API.md`, and renders what has an `email_activity_id`.

### From task 3

- **`freezeContent`** takes `variants: variantsOf(draft.content, draft.test)`, `linkParams: utmOf(draft.links, key)` and `strictest: draft.tracking ?? undefined`, all optional. The same input answers the same ID. A version B that cannot be sent is `content_invalid`, with paths that begin with `b.`.
- **`preflight`** takes `variants`, `linkParams` and `readers` (people by the contact's language). A finding about version B alone has `variant: 'b'`.
- **`editionFor(version, variant, language)`** (`outgoing.ts`) says which version a reader gets. Staging (Task 4) must give a person whose language has one version that version, and leave them out of the test: `messageContent` would render it right, but counters read `email_messages.variant`. A message without a variant on a content version that has two is not rendered: after the choice, give the winner's.
- **A report** joins `email_links` by `variant` too: A and B have links of their own.
- **`renderForWeb(template, listName?)`** answers as `renderTemplate` does. For the `blocks` format `html` is a whole document with the brand's layout, footer included (Task 11).
- **`/e/w/`** needs nothing of a sending. `web_version_url` is filled for every message, a welcome message included.

### From task 4

- **`countAudience(ctx, database, draft)`** takes any draft that `sendingDraftSchema` reads, saved or not. `recipients` is the number to confirm. `languages` gives `preflight` its `readers`. It throws `not_found`, `segment_invalid` or `validation_failed` with the path in the draft: that is the `audience` check of pre-flight.
- **Saving a draft**: store what `checkSegment` answers for `audience.rules`, which names lists by ID, and turn a list's key into its ID. The audience takes IDs only. A service campaign has `listId: null`.
- **Freezing**: read the segments and the list `for key share` before they go in `segment_ids` and `list_id`. `segment_ids` holds the excluded ones too. A deletion holds them `for update` while it counts the uses.
- **`drawAudience(ctx, tx, {id}, now)`** needs `version` and `content_version_id`, asks no `state`, and answers how many; asked again it answers the same. Its locks end with the sending's: call it in a transaction of its own, or before `moveSending`. 0 is an audience empty at its time. It throws `SendingChanged` (`sending_state_conflict`) when the sending was changed while it was drawn: roll back, and look at it again.
- **Back to draft**: delete the messages and the `email_audience` rows, and set `audience_size`, `salt` and `staged_at` to null and `staged_place` to 0. The next draw needs all of it.
- **`stageMessages(ctx, id, stopping)`** works in `sending`, `paused` and `held`, in transactions of its own; true in any other state, and when nobody is drawn yet: `staged_at` says whether all of it is there. It throws `validation_failed` when the stream left the test connection and the content still has the sample sender: hold the sending.
- **`waveEnd(db, id, {after, upTo, people})`** answers the last place of a wave. `after` is `released_place`; `upTo` is `test_size` until there is a winner, and `audience_size` afterwards, without a test, or when `test_size` is 0: a test that rounded to nobody has no winner to wait for (Task 7 too). The people who remain are the rows not held out after `released_place`. Set `started_at` on every row of the places, held out or not. Release no further than `staged_place`, or wait for it.
- **`wave` and `variant`** are in `MessagePatch`: write them with `changeMessages` and the figures follow. Until its release a message counts under wave 0. In `email_audience` and `email_messages`, `variant` is null for who waits for the winner: Task 7 fills both.
- **The size of a test** needs `canTakePart`, the people not held out whose language both versions have, or `groupSizes` takes them all: an estimate before the draw, for the interface and pre-flight.
- **`left_out`** has the reasons of `Refusal['reason']`, those that are not 0. `frequency_cap` of `countAudience` is 0 until Task 8, which also decides whether those over the cap are drawn. `counts_toward_cap` is set already.
- **Any code that writes an acceptance** calls `holdRecipients(tx, ids)` before `lockMessages`.
- **For tests**: `test/setup/sendings.ts` has `addPeople`, `startedSending`, `draw`, `stage`.

### From task 5

- **`moveSending(tx, id, from, patch, where?)`** writes every state, and `null` is a conflict: `stateConflict(row, 'be paused')`. Without `state` in the patch it is a conditional change of the other columns. Leaving `held` or `paused` clears their columns, so the figures of a pause go to the activity first (Task 6).
- **An act** (Task 6: `/release`, `/hold`, `/retry-failures`; Task 7: `/choose-variant`; Task 11: those of issues) goes through `act` in `sending-acts.ts`: `sends` asks whether the caller may, `confirms` runs pre-flight and compares the number of the draft or the version.
- **`assertReleasable`** (`waves.ts`) refuses what is not followed yet. Task 6 takes its plan away, Task 7 its test, Task 9 its goal, and the test "what is not there yet is refused by its name" goes with the last.
- **`releaseWave(tx, sending, people, by)`** takes the sending as it was read: its `released_place` is the condition. Task 6 calls it with the size of the step, Task 7 gives `upTo` in it. The runner releases in `release`, after `staged_at` is set, and `queueWave` moves the messages. `handed_over_at` and `next_wave_at` are nobody's yet.
- **The runner** (`sending-runner.ts`): a new step goes in `step`, answers true when there may be more to do at once, and must find nothing the second time, or `drainSendings` never ends. What must be looked at while `paused` or `held` goes in `dueSendingsSql` too. Between two waves a sending is `sending`, and `end` answers false: Task 6 puts "the next one waits" before it.
- **A new reason to hold** stops what was released, unless it is in `GOES_ON` of `sending-states.ts`. `holdSending(tx, row, reason, details, where?)` is Inlet's own hold, with its activity. Task 15 announces from there.
- **The interface and MCP always send `revision`** with send, schedule, update and confirm (Tasks 16 to 18). It is optional in the API alone: without it, what a colleague typed since the page was read is sent.
- **`assertReleasable` is asked in three places**: the acts, the runner, and `saveSending` for the plan of one that has started. Task 6 takes the plan out of all of them.
- **Messages of a sending without `finished_at` never expire**, since `hasLeft` and `end` read them. A task that ends a sending sets it.
- **`started_by_credential_id`** is of the last act that made it leave: send, schedule, move, update, confirm, resume. Task 12 holds by it.
- **`confirmHeld`** knows nothing of `hadLeft`: Task 15 adds it with the hold that asks for it. `preflightOf(…, versionCounted(row))` gives the number, of who is still to receive it once people are drawn.
- **`clearDraw`** undoes a draw, its waves and its messages, and refuses when one may have left. `backToDraft` and `NOT_DRAWN` have every column a later task adds about the draw.
- **Issues (Task 11)**: `createCampaign` alone is a campaign's. `copyOf` gives an issue no `slug`, and `keepChanges` calls it for an issue whose scheduled version leaves: give the copy one there. `campaignOf` answers the slug for `utm_campaign` when there is no key. `listSendings` takes the kind.
- **Any message of kind `issue` or `campaign` needs its row in `email_sendings`**, or it is canceled at the attempt. `stageBulk` writes one, whose waves are all released.
- **`waitingFor`** gained `sending` (paused or held) and `wave` (not released).
- **Tests**: `test/setup/campaigns.ts` (`campaigns(h)`: `write`, `act`, `leave`, `byKey`) and `interrupted.ts` (`interrupted`: somebody acts before the nth transaction; `mortal`: the process dies at it). A clock faked with `toFake: ['Date']` works for the runner; staged messages carry PostgreSQL's time, so they leave.

### From task 6

- **`nextWave(db, sending, releasing?)`** (`waves.ts`) is what the plan makes of who is left: number, people, `by_hand` or `by_itself`. `nextWaveAt(tx, sending)` is what to write in `next_wave_at` whenever the plan or the last wave changes. **Task 7**: until there is a winner, both and `releaseWave` go no further than `test_size` (`upTo` of `waveEnd`), and a null means "waits for the choice" as well; after the choice, write `next_wave_at` anew.
- **`due` of the runner** says whether the next wave leaves now. A new condition of a wave goes there: it is asked twice, the second time holding the sending.
- **`guard_since`** begins the guard and the news again. Set it for whatever a person has explicitly gone past, and for nothing else.
- **`handedOver`** sets aside `wait_reason = 'quiet_hours'` (Task 8). The cap skips with `state_reason = 'frequency_cap'` on the message: `capped` reads it there, so those over the cap must be drawn, and skipped at their attempt (Task 8).
- **`audienceSql` and `countAudience` take `follows`**, the row of the sending or `FOLLOWS_NOBODY`. Any new reader passes the row. `audience.exclude` has `imports` and `domains`: the editor (Task 17) shows them.
- **A follow-up copies the version**, `test` and `goal` included, and takes the holdout out. **Task 7**: give it the winner's content and no test.
- **Deleting a sending deletes its follow-ups** (`deleteSending` answers how many, `followUps` of a read says it before): the dialog of Tasks 17 and 18 names the number.
- **`copyOf` keeps `follows_id` and `follows_what`**, for a duplicate and for "(changes)" too.
- **Announcing (Task 15)**: the guard pauses in `guard` of the runner, with a `GuardPause` in the columns and in the activity; silence holds in `release`. `sending_retried` is a kind of its own. Slack and `sending.*` can be sourced from these entries.
- **A restored sending (Task 15)**: a key cannot send again, nor follow up, what is `unknown` with the reason `restored_from_backup` (`assertMayRepeat`).
- **`/release` requires `wave`**, `nextWave.number` as it was read. Resuming may answer `held`: the guard had paused a sending whose next wave was on hold. `news` and `guard` go beside the button, since a release by hand waits for neither.
- **Tests**: `c.heard(campaign, {bounced, most})` posts the news of what was accepted. The model test plays releases, holds, plans, retries, follow-ups and news.

### From task 7

- **`nextWave(…).waits`**: the test is out and the others wait for the winner. Whatever releases a wave asks it first. `othersWaitSql` is the same of a row `s`.
- **A message that waits for the winner has no `variant`** until its wave leaves (`queueWave`), nor has its row of the audience. Between the choice and its wave, read `variant ?? sending.winner`.
- **`setWinner`** (`variants.ts`) writes a winner, `chooseVariant` (`sending-acts.ts`) is the act of a person, `dueWinner` the rule. Activity: `variant_chosen`, `details` `{winner, by, rule?, a?, b?}`.
- **`testOf`** is `test` of the page. **Task 15**: `testFigures` for the report, `variant_chosen` for the notices. A click or an opening counted in total is of no message, so of no wave: by variant they are in the counters of the whole sending, where those of the winner hold everybody after the choice too. Show them until the choice, or say so. The comparisons by goal are in `goal_figures.variants` once kept.
- **Task 10**: `readGoal` counts `variants` by `goal_reached_at` and leaves people without a user ID in both; take them out there, and a rule by a goal of source `analytics` works. Refresh the goal before `dueWinner` decides.
- **Task 11, 14**: the page of an issue shows the winner, and A until there is one: `withoutTest(version, winner)` is that content. A draft has `senderName`.
- **Task 12**: choosing sets who started it, as a release does, while it is under way.
- **Task 16**: one tool more, `choose-variant`. **Task 17**: `groupSizes` gives the numbers beside the share, 0 included; below 30 for a version no rule can tell, and pre-flight says it for clicks only.
- **`intervalEnd` and `lastLeft`** (`waves.ts`): when a plan goes on, and when the last of some waves left. `next_wave_at` may be earlier; the page computes it.

### From task 8

- **`cap.ts`** has all of it. `cappedSql(db, database, draft, newsletterId, contactId, at, own?)` is the question for a sending as it is written, false when it is outside the cap; `overCap` that for messages, which holds their contacts; `quietEnds` says until when each waits.
- **`countAudience(…, follows, at?)`**: `follows` now has `newsletterId`, by which an issue (Task 11) is counted under its newsletter's choice; any row of `email_sendings` will do. `at` is when it is to leave. `preflightSending` takes `{left, at}`, and `/preflight` takes `at`: **the dialog (Task 17) passes the time chosen**, or the number is refused when it schedules.
- **`drawAudience` answers `{size, recipients}`**: compare `recipients` with the number confirmed, null when another drew it. `heldOut` counts those over the cap too.
- **`email_audience.capped`**: skipped whatever the cap says. **Task 7**: the others of a test wait for the winner with the mark they have. **Task 9**: somebody skipped by the cap is drawn, not held out and without a message received; compare the groups as they were drawn, or both without those over the cap, but not one without.
- **Issues (Task 11)**: `frequency_cap` is read when they are drawn and staged (`counts_toward_cap`), `quiet_hours` at each attempt.
- **Welcome messages (Task 12)**: `sendingKind: 'welcome'` on the marketing stream waits for the morning by itself. Leave `countsTowardCap` false.
- **A flow's message (Release 12)** over the cap waits instead of being skipped: `recordAttempt` skips whatever `overCap` names. `quietEnds` holds it already.
- **Settings (Task 19)**: `GET /limits` has `frequencyCap`, `quietHours` and `proposed`. `retention.messageMonths` may be refused for the cap.
- **MCP (Task 16)**: `update_email_limits` sends the guard alone; the cap and the night are to be added.
- **`skippedFrequencyCap`** is in the figures of a wave and of every report. "312 people were over the cap" is `/follow-up` with `capped`.
- **Plans in `email-schema.test.ts`** are asked with `asNew`, or `plan`, which does.
- **Tests of the night**: PostgreSQL's clock is not faked, so put the clock in the days to come, and `wake` in `email-quiet-hours.test.ts` makes due what waited.

### From task 9

- **`goals.ts`** has all of it. **Task 7**: the winner by goal counts `email_messages.goal_reached_at` by `variant`, of the people of the test; ask nothing of the audience rows, whose time is that of the wave.
- **Task 10** adds where the events come from, and nothing else: take the refusal out of `assertReleasable`; in the refresh, write `goal_reached_at` with the rule of `windowEnd` (messages through `changeMessages`, then the rows of the audience in the order of `sending_id`); in `readGoal`, leave people without a user ID out of both sides and give `withoutUserId`; in `freezeGoals`, the line that passes over a source other
  than `custom`. `goal_until` and the retention are already right for both sources. `goalsReached`, `goalsSinceAcceptance` and `goalsSinceStart` ask for `custom` in their SQL. `reachesGoal` (shared) reads a parameter as a segment does: the event store must do the same.
- **`goalFigures` null and `finishedAt` set** is a goal still open, for a day after the last window. Whoever clears a draw clears both columns (`NOT_DRAWN`).
- **`email_audience.contact_id` may be nobody** (`gone_…`): the row outlives its contact. Whoever counts people who are to receive something asks `stillThere`; whoever compares groups takes every row; whoever lists them (Task 15, EM-671) says "deleted". Only `removeContact` writes the mark.
- **`holdEndingGoals`** comes before the messages, for whoever writes `goal_reached_at` or an acceptance (Task 10's refresh too). `freezeGoal` holds the sending.
- **Whoever writes an acceptance or `started_at` elsewhere** calls what `writeMessages` and `queueWave` call. A restore that puts messages back (Task 15) changes neither.
- **Task 12**: `reportEvent` creates a contact through `writeContact`, on no list, so it causes no welcome. Release 12 starts flows in `reportEvent`, after `goalsReached`, and counts EM-153 there.
- **Task 15**: `goal` of a sending is `goalOf`. `messagesDue` keeps the messages of an open goal already, and `retention.messageMonths` is refused. An erasure and a deletion take the custom events; the preview does not count them. Rules of `draft` and `version` can name an event, never a person, but the `param.value` of a goal may hold an address.
- **Task 16**: two tools, `track_email_event` and `list_email_event_names`, and their lines in `WITHOUT_TOOL`; `retention.customEventMonths` in `update_email_database`.
- **Task 17**: `POST /campaigns/{id}/audience` with `compare: {from, to}` answers `{needed, receiving, heldOut, enough}`, and `peopleNeeded` of the shared package the same without a request. `clear: false` reads "Not enough people to tell"; null, the counts alone. A goal on an event never reported is saved without a word: offer the names of `/event-names`, and say it.
- **Task 19**: the segment editor lists no `event` field yet, and shows such a rule as one written through the API. `FIELDS.event` has its words, `ruleOf` and `formOf` need the name and the times. The timeline shows custom events. `customEventMonths` is in `retention` and `retentionBounds`.
- **Tests**: `addPeople` takes `id`, for a draw that is the same each time with a `salt`. `agrees` in `email-goals.test.ts` recomputes both readings from the events alone. A clock faked with `Date` stands still: move it a second before an event that must come after an acceptance.

### From task 10

- **`linkAnalytics`, `readAnalyticsLink`** (`analytics-link.ts`), `GET` and `PUT …/analytics-link`. **Task 16**: a tool that reads it; a key never changes it, so no tool does. **Task 19**: the panel shows `waiting` when `since` is older than a minute, `refused` by code, and says before a change that the copied clicks go and that open goals on that database end. Choosing needs an Admin of both.
- **`recordMessageEvents` marks what is to be copied.** Release 12: a step of a flow needs nothing, `step` is a parameter already.
- **`queueClickRemoval(tx, databaseId, userId | null)`** for whatever makes copied clicks unfindable or unwanted. The pass is `forgetCopiedClicks`. `email_analytics_copies` holds the batch on its way, with user IDs: whatever else must take a person out of the analytics database marks `erased` there, as `eraseIdentity` does.
- **`ingestAnalyticsBatch` with `source: 'email'`** has no rate limit and may use the reserved names (`EMAIL_EVENT_NAMES`). EM-632 (Release 12) listens in the ingest, after the batch is stored.
- **`runAnalyticsQueryAs(ctx, caller, …)`** is a query of a worker: a name of its own, and never the slot kept for people.
- **`goal.refreshedAt` and `goal.note`** of a sending, and `test.note`: show them as they are (Tasks 15 and 17). `goalReadSince(sending, at)` is the question before anything is decided on a goal. The editor offers names from the catalog of the linked database, and `source: 'analytics'` only while there is a link: sending is refused otherwise (`analytics_not_linked`, path `goal`).
- **`peopleNeeded` and `/audience` count everybody**, those without a user ID included: for a goal on a product event the dialog should say so (Task 17).
- **Task 15**: `known_by_user_id` is set in `queueWave`; a restore that puts messages back leaves it. The preview of an erasure needs nothing: analytics counts its own events. `email_click_removals` holds no user ID.

### From task 11

- **`withNewsletter(db, sending, draft)`** (`sending-states.ts`) is the draft of an issue with what its newsletter gives. Whoever reads `row.draft` of an issue for more than its words asks it. `writtenOf` is the way back. `readIn(database, draft)` (`content.ts`) is the email database with the default language of the newsletter, for whatever compiles, checks or counts. `version.newsletter` holds the choices an issue was frozen with: `countsTowardCap(version)` reads it. `version.list` holds the names of the list, for an issue and a campaign: a name shown of what was sent comes from there or from the message.
- **`newsletterAt(db, slug)`** (`issues.ts`) answers `{newsletter, moved}`: redirect to `newsletter.slug` when `moved`. **`publicIssues(db, newsletter, {limit, offset})`** and **`publicIssue(db, newsletter, slug)`** answer `{id, slug, title, content, publishedAt, correctedAt}`, nothing while the archive is off. Neither asks whether the reader, the feed or the subscribe page is on: their pages do (`newsletterPagesSchema.parse(newsletter.pages)`).
- **Tasks 13 and 14**: `content` has every edition, incomplete ones too (`completeLanguages`). Compile it with `compileContext(ctx, db, database, content, {kind: 'marketing', senderId, brandId})` of the newsletter, so with the brand as it is now, and then `renderForWeb`. `title` is in the default language; another edition's title is its subject. A member's preview (EM-467) is `pageOf(row, false)`. The switches, their defaults, what the form asks and the words by language are `NEWSLETTER_PAGES`, `NEWSLETTER_ASKS` and `newsletterWordsSchema` (`shared/newsletter.ts`); parse what is stored, which may lack a switch that came later. A word that is left out or empty is said in Inlet's own.
- **Task 13**: `embedding` and `embedOrigins` are as those of a hosted form, for `frameHeaders`. Somebody may make the list of a newsletter private on the list itself: decide what its subscribe page does then.
- **Task 12**: the welcome message is of `newsletter.listId`, whose sender is that of the newsletter.
- **Task 14**: a page counter's `issue_id` has no foreign key; a deleted issue leaves its own.
- **Task 15**: the page of an issue changes with `web_published_at` and `web_corrected_at`, which no activity records. `newsletter_deleted` is there. Deleting a newsletter deletes its issues without an entry for each.
- **Task 16**: the routes are in `WITHOUT_TOOL`. `DELETE /issues/{id}` answers `deleted: false` when it kept the report.
- **Task 18**: a save of an issue refuses `stream`, `listId`, `senderId`, `senderName` and `brandId`, which a read shows: take them out of what is sent back. `GET /newsletters/free-slug?name=` proposes an address. `POST …/preflight` counts an issue; `/audience` is of campaigns alone. A list has `newsletterId`: its page should not offer its name, its description, its sender or its deletion. A use of a file (`usedIn`) may be an `issue` or a `campaign`, whose links the media page does not have yet.
- **For tests**: `startedSending` with a `newsletterId` freezes the choices the newsletter has then.

### From task 12

- **`subscriptionListeners` has the welcome** (`list-welcome.ts`). A `SubscriptionChange` has `welcome` beside `many`: one of many for whom somebody asked for it. **Release 12**: a flow starts there as well, through `atTheEnd(tx, act)`, and asks `countAutomatic` once before it enrols.
- **`queueMessage` takes `automatic: 'one' | 'many'`**, in `contactTransaction` alone, and answers `pending` when it waits. `noteOf(tx)` is what the answer of a call says beside: `automaticMessagesHeld`. Whatever a key causes later (an event, a submission, a crash report) sets it, and its route answers it.
- **`startedBy(principal)`** (`sending-states.ts`) is written by the acts that a person answers for whole, `startedByKey` by those that only let more of it leave, holding the email database `no key update`, against the switch.
- **`holdForKeySending(tx, databaseId, principal)`** is called by the switch, and waits for the calls that read `limitsNow`. Release 12 pauses there the flows that a key activated or published last.
- **Task 13**: the page calls `writeContact` with a `Proof` whose `actor` is nobody, and the welcome follows by itself, never held. A question of a key that waits does not limit the form's, and gives way to it (`requestConfirmation`). Somebody already subscribed gets none, so `alreadySubscribedEdition` is a message of its own.
- **Task 15**: `automatic_held` is an incident (`notices.ts`), told and closed; `sending_held` with `key_sending_off` is an entry of the activity for each sending, by who turned the switch. `REPORT_KINDS` has no `welcome` yet: its counters are there, under the list's ID and its kind, as those of a confirmation. A restore stops an import that welcomes as it does one that asks.
  When `releaseHold` holds sendings, `confirmHeld` puts one whose time has not come back to `scheduled` (`heldEarly`).
- **Task 16**: `GET /held` (`list_held_email_messages`), `GET` and `PUT .../lists/{id}/welcome` and `/publish` wait in `WITHOUT_TOOL`; `save_email_list` can pass `welcomeOn` to `PATCH`. `publish_email_list_message` needs to know which of the two messages. `sendWelcome` and `automaticMessagesHeld` are to be described on the tools of contacts.
- **Task 18**: the welcome message of a newsletter is `/lists/{listId}/welcome`, its switch `welcomeOn` on the list; the editor of the confirmation (`web/confirmation.tsx`) serves for both. A preview is `kind: marketing` with `listId`.
- **Task 19**: `web/held.tsx` reads `GET /held`: `recipients` for the button that sends, `people` for the one that drops. The links of the Overview, of Deliverability and of Slack lead to Settings, Keys and agents. `held.reason` `key_sending_off` has `waveHeld` and `guard` in its details.

### From task 13

- **Task 14: the links of the latest issues.** `READER_IS_THERE` in `pages/newsletter-views.ts` is the one switch: remove it, link when `pages.reader` is on, and give `title` the title the reader shows for the edition. The test "shows the number of readers and the latest six issues…" asks that there is no link yet: turn it round.
- **Task 14: the routes** go in `pages/newsletter-routes.ts` or beside it: `/n/:slug/:issue` and the rest come before `/n/*`, which answers the 404 page. `open()` there asks for the subscribe page and a public list: a reader asks neither, only `newsletterAt`, the archive and its own switch. `pages/requests.ts` has `readForm`, `browserLanguages` and `takeAnyBody`.
- **`Page`** (`pages/page.ts`) has `css`, `index`, `frame` (what `frameHeaders` answers; the page is then without header and card) and `script` (allowed by its hash). `style()` must not change by a byte, or the headers of `/e/` do: a test holds them. A canonical address, `hreflang`, a description, an icon and structured data are not there yet, on the subscribe page either.
- **Placements**: `SIGN_UP_PLACEMENTS` (`shared/newsletter.ts`) is `subscribe_page`, `embed`, `form`. A form says its own with `/n/{slug}/subscribe?from=…&language=…`. Add those of the reader there; a card that shows the form needs `wordingOf(shown)`, and is answered as `subscribe_page` is. The placement is in the consent records of the request and of the confirmation, and never the issue: a sign-up by issue (EM-481) needs a value of its own.
- **Task 14: counting a sign-up** must not differ by the address in time: do it in memory, before `signUp` or after.
- **`signUp`** (`svc/sign-up.ts`) is the act, for any public form. It answers only whether the server itself held, on purpose, and settles on a beat; false is the page of a failure, for whoever asks. Ask `tooManySignUps()` before it, and before the address is looked at. `asked` null is a program's form.
- **Task 15**: the kind `already_subscribed` is in the counters under the list's ID, on the service stream. `REPORT_KINDS` has it as little as `welcome`. An export of consent has what `tracking_wording` led to; the column itself goes with the contact.
- **Task 17, 19**: `KIND_WORDS` and the ledger have the words of `already_subscribed`.
- **Task 18: the previews.** The embed may be framed by its own origin whatever the rule, the page by nobody: give it `frame` for a signed-in member, or show the answer of a fetch in `srcdoc`. Both links are relative to the host that is open, so that a link domain does not matter. The snippets are in `docs/EMAIL.md`; the plain one has no box for tracking, which `/subscribe` would not count.
- **Task 18**: say that the page is 404 when somebody makes the list private, and what an empty word falls back to: `headline` to "Subscribe to {name}", `description` to that of the newsletter.
- **The page of a confirmation and the message have the brand of the sender**, not that of the newsletter when it has its own (`brandId`), as since Release 10. The subscribe page and "already subscribed" have the newsletter's.

### From task 14

- **Who may see what** is the block before `openedBy` in `svc/issues.ts`: `publicIssue`, `publicIssues`, `publicIssueId`, `publicAddresses`, `issueForMember`. Nothing else asks `pages.archive`, `reader` or `feed`.
- **`renderArticle(compiled, listName)`** (`shared/render.ts`) is the body alone, as HTML and as text; `articlesOf` (`pages/reader.ts`) compiles and keeps it. `titleIn` is the title of an edition.
- **Placements of the counters**: `subscribe_page`, `embed`, `reader` (views); `subscribe_button`, `middle_card`, `end_card` (presses, sign-ups, confirmed); `form`; `own_button`; `share_` and the channel. `SUBSCRIBE_PLACEMENTS`, `SHARE_CHANNELS` and `pagePressSchema` are in `shared/newsletter.ts`.
- **Task 15**: `readNewsletterReport` counts presses, views and sign-ups by day of the email database. `mail` of an issue is of its whole life, from `listIssues`. An erasure has nothing to do in `email_page_counters`; `email_confirmations.issue_id` goes with the contact.
- **Task 16**: `GET /newsletters/{id}/report` waits in `WITHOUT_TOOL`.
- **Task 18**: the preview of the reader is the page itself, at the address of the deployment (`/n/{slug}/{issue}`, relative) and never at `address`, which may be on a link domain where nobody is signed in. No page may be framed: show the answer of a fetch in `srcdoc`. The report has what EM-481 asks but a chart. Say beside an issue in HTML that the reader leaves its layout out.
- **Tests that look at counters** call `flushPageFigures(ctx)`; a browser test needs a `userAgent` without "Headless", which is a machine.

### From task 15

- **Whoever moves a sending calls `sendingMoved(tx, row, entry, principal?)`** (`sending-notices.ts`), in the transaction of the move: it writes the activity, opens and closes the incident, and queues the webhook. An end goes through `tellEnd`. Nothing else announces a sending.
- **Task 16**: `GET /calendar` waits in `WITHOUT_TOOL` (`get_email_calendar`). `hadLeft` of confirm, schedule and unschedule is for a signed-in person: a key gets `403 insufficient_scope`, so no tool takes it, and a tool that reads a sending says what `restored_from_backup` waits for. `export_email_data` takes `people` with `sending`, and `issues` with `newsletter`; `get_email_report` takes `issue` and `campaign`. `list_email_campaigns` has `figures`, `from` and `to`.
- **Task 17**: the report is `GET /reports/campaign/{id}`: `waves[].release`, `test`, `goal`, `leftOut`, `followUps`, `notes`. `test.counted` is null once the rest received the winner: say so where the totals were. Figures in the list come with it. Slack leads to `tab=messages&panel=campaigns&open=cmp_…`: the page must open there.
- **Task 18**: the same with `panel=newsletters&open=iss_…`. The calendar gives `entries`, flat, by local day; `what: 'wave'` is a later wave, past or next, `truncated` says that the latest are missing, and `sameList` the IDs of the others of that day.
- **Task 19**: the hold has `waiting.sendings`. The page of a restored sending asks whether it had left; confirming with `true` needs no number. `held.details.hadLeft` is an answer whose work was cut short: offer that same answer, or to stop it. After a stop without an answer, a follow-up needs `mayReceiveTwice`. `attention` of the Overview has `about: 'sending'`, which has no link yet. The incidents are `sending_paused` and `sending_held`, and the ledger of the score has `sendingName`.
- **Release 12**: `flow.completed` is the one event that is still refused. `fromBackupSql` is the question for a key that sends anything again.
- **Tests**: a `scheduled_at` written in SQL has whole milliseconds, or the sending never matches what was read of it.

### From task 16

- **`WITHOUT_TOOL` has no line of a later task.** A new route that a key may call is reached by a tool or has its reason there. `LATER_TOOLS` holds flows, `get_email_reply_settings` and the two of receiving domains; Release 12 takes the first out of it.
- **`describe` in `email-tools.ts` adds what an agent does next** to `key_sending_disabled` and `recipient_count_mismatch` (`NEXT`): every tool has it.
- **`sendingFields`, `audience`, `HELD`** (`email-sending-tools.ts`) are what a save takes and what a reader is told. A new field of `sendingPatchSchema` is added there by hand. Release 12: a step of a flow has the same content and test.
- **`data`** (`email-tools.ts`) answers whatever may hold words from outside, an issue and a campaign included: `held.details.checks` repeats a mail provider's. `QUOTES` are the refusals that do.
- **`/hold` takes `wave`**, optional: the page may send what it shows.
- **Task 17**: `key_sending_disabled` leads to `?tab=messages`, not to the campaign itself (`SENDINGS_PAGE`). Once the page opens at `panel=campaigns&open=…`, as Slack's links do, `assertMaySend` can give that address.
- **Task 20**: 231 tools in MCP.md, README.md and USING-INLET.md.
- **Tests**: `connectEmail` in `apps/mcp/test/email-harness.ts`; `agentSends` in `email-acceptance.test.ts` goes from a draft to a follow-up by tools alone.

### From task 17

- **`SendDialog({sending, act, onClose, winner?, hadLeft?, zone?})`** (`web/send-dialog.tsx`) is for an issue as it is: every act goes through `/sendings/{id}/…`. **Task 18** gives `zone`, the timezone of the newsletter, which fixes the field. It reads one again with `sendingsApi.campaign` when an answer is lost (`lookUp`), and so does `useSending`: both need `/issues/{id}` for `iss_…`. Its words say "campaign" in two places, the stale revision and `Elsewhere`. `act: 'follow-up'` makes the draft and opens it with `open=`; an issue also needs `panel`.
- **`sending-parts.tsx`** has `useSending`, `useSendingWritten` (after an act: its answer shown at once, the rest read again), `useMaySend`, `SendingState`, `STATES`, `WaveTable`, `WaveTrack`, `GuardFigures`, `GuardReason`, `Countdown`, `BothTimes`, `clockChange`, `Difference`, `LeftOut`, `usePreviewOf`, `KeptInput` and `NumberInput` (a field that holds a half-typed value and never gives it). `SendingLink` leads to campaigns alone.
- **`Why`, `CampaignActs`** (`web/campaign-acts.tsx`) are what each state says and offers, those of a restored one included. Task 18 can use both: `CampaignActs` calls `/duplicate`, `/archive` and `DELETE` of campaigns, and an issue has routes of its own for them.
- **`ControlRoom`** in `web/campaign.tsx` is not exported: everything in it but `CampaignReport` (`/reports/campaign`) is of any sending.
- **`PlanField`, `TestField`, `GoalField`, `HoldoutField`, `ScheduleField`, `AudienceCountCard`** take values and answer values, and know nothing of a campaign. `useAudience` asks `/campaigns/{id}/audience`, which issues do not have: count them with pre-flight.
- **`useUnfinished(report, field, why)`**: what is typed and cannot be saved yet. The editor stops its acts and asks before leaving while there is any. Use it for whatever would widen an audience if it were left out.
- **`useDraft` takes `hold`**: while something typed is not kept, no newer row replaces the page. **`SaveStateLine` takes `ended`**: it can never be saved here again, why, and what to do instead of "Try again". An issue that begins to leave needs both.
- **`changes`** of a sending is the draft that holds what was written beside the version that left; `ControlRoom` links to it with `SendingLink`.
- **`waits`** of a sending is what its released messages wait for. `for` is `quota` alone so far: **Task 19** may add the quiet hours there and in `Waits` (`web/campaign.tsx`).
- **`PlanField` takes `underWay`** for a sending that has begun: "At once" becomes "Everyone left in one wave", with its time.
- **An editor goes on with `useDraft`**, and gives it the row of `useSending` as `first`; a save puts its answer in the cache under `sendingKey`.
- **The panels**: `studio.tsx` opens `cmp_…` and `new-campaign`; `iss_…`, `nwl_…` and `panel=newsletters` are Task 18's, with a line in `pages/email-database.tsx` and in `messages.tsx`. `key_sending_disabled` and Slack lead there already. The media page and the Overview link to a campaign, and not to an issue.
- **`SendTestDialog` takes `via`**, for a test through `/sendings/{id}/test`, which knows its sender and its version.
- **`SegmentRules`** (`segment-editor.tsx`) are the rules alone, of a segment or of one sending. **Task 19** adds the event field there once for both.
- **Task 19**: `useLimits` in `campaign-editor.tsx` reads `frequencyCap`; `Limits` in `lib/email-delivery.ts` has no `quietHours` nor `proposed` yet. The goal field warns when the link to the analytics database is gone.
- **Tests**: `e2e/ui/email-campaigns.spec.ts` has `seed`, with `people` through a file, `write`, `sendNow`, `state` and `handed`. A plan `by_hand` holds its first wave too: give the first step `release: 'by_itself'`.

### From task 18

- **`isIssue`, `nounOf` and `own`** (`lib/email-sendings.ts`): what is written in a page of sendings takes its noun from there. `CampaignPage`, `CampaignEditor`, `ControlRoom`, `CampaignActs` and `SendDialog` serve both; `newsletter` is null for a campaign. `SendDialog` has no `zone` any more: it reads `issue.timezone`.
- **`useNewsletter(id)`** (`sending-parts.tsx`), `useNewsletters()` (`newsletters.tsx`), `Closed` (`newsletter.tsx`: why nobody can subscribe).
- **The addresses**: `panel=newsletters` with `open=nwl_…` and `on=settings|share|figures`, `open=iss_…` and `on=page`, `new-newsletter`, `new-issue&newsletter=nwl_…`, `calendar&month=2027-01`, which `panel=campaigns` opens too.
- **`ConfirmationPage` takes `which`**: `confirmation` or `welcome`, at `on=welcome` of a list. The switch of the welcome is in the form of the list. `messagesApi.listMessage`, `saveListMessage` and `publishListMessage` take it as well.
- **Task 19**: `web/held.tsx` is not begun. The page of a list and that of the welcome message do not say how many messages wait: they can link to it. The Overview and the media page lead to an issue already. An import and a bulk action still offer no welcome.
- **Task 19**: the newsletter has the two choices, frequency cap and quiet hours, with a link to Sending limits; `useLimits` does not type `quietHours`. The editor of an issue shows the cap only when its newsletter follows it.
- **Release 12**: `useDraft` has `through(act, done)` for an act that moves the revision of what is being written.
- **For any page that saves**: `isInDoubt(error)` (`lib/email-sendings.ts`) says that an act may be done all the same, `sameText` (`lib/email-blocks.ts`) compares what was typed with what was kept, and `nothingLeft` of a sending says who may delete it. `MessageFrame` fits `--frame-room` where a sticky place sets it.
- **`POST /newsletters/{id}/preview`** (`public-email/preview.ts`) takes a view and any field of a save that changes how it looks. `roomOf` and `shownOf` (`public-email/reader.ts`) make what the public pages show; `documentOf` (`page.ts`) is a page as text.
- **Not on screen**: saving an issue or a campaign as a template (EM-422).
- **Tests**: `e2e/ui/email-newsletters.spec.ts` has `seed` with `newsletter`, `write`, `people(listId, …)`, and `busy`, which writes a year of figures.

### From task 19

- **`held.tsx`**: `HeldCard` (Settings, Keys and agents), `HeldNote({listId})` for any page whose messages may wait, `KeySwitch`, `SendingNames`. **Release 12**: the messages of a flow that a key caused are held by the same `ofKeysSql` (`services/email/automatic.ts`), and the words "welcome" in `held.tsx` need theirs.
- **`Waits`** (`web/campaign.tsx`) has a sentence for each `for` of `WAITS_FOR` (`sending-parts.tsx`). A new reason is added there and in `waitsOf`.
- **`useEdits`, `useUnsaved`, `useDirty`, `Unsaved`** (`web/parts.tsx`): several forms on one page with one question before leaving. `sending()` before a save and `reset()` after it keep what was typed in between. **`AskBeforeLeaving` takes `leaving`**, a ref: whether somebody was already on the way out when an answer came.
- **`SaveAsTemplate`** (`web/save-as-template.tsx`) serves a message, an issue and a campaign.
- **`noSubject`** (`lib/email-messages.ts`) says why a message shows no subject.
- **`useSendingNames`** reads the newest 200 campaigns, and 50 issues of each newsletter; an older one is said to be earlier, without its name. It has drafts too: filter by `startedAt` where the server wants one that has begun.
- **The segment editor** has the rule `event` and the scope `sending`, in a segment as in the audience of a campaign.
- **Tests**: `e2e/ui/email-limits.spec.ts` has `waiting`, people whose welcome a key made wait, and `slow`, an answer held until it is let go. Its last test takes the pictures.
- **`useRest`** (`web/parts.tsx`): a second without a press after a number changed. **`useEventNames(databaseId)`** is there too. **`timeIn(at, zone)`** (`sending-parts.tsx`) is a time with its zone in a plain sentence.
- **`finishesOn`** (`services/email/warmups.ts`) is the end of one sending's wait for a warm-up. **Release 12**: a flow has no such page; the plan counts its messages already.
- **`usedBy`** of a segment (`waitingUses`, `services/email/segments.ts`): Release 12 adds the flows that enter by it, or read it, and the guard for keys beside it.
