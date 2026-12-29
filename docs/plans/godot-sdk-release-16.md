# Release 16: Godot SDK

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development, in the lean form under "How it is built". Steps use checkboxes.

**Goal:** A Godot project reports crashes, usage, feedback and support messages to Inlet and reads its configuration from it, with an addon that keeps the promises of `inlet-sdk`.

**Architecture:** One GDScript addon, `addons/inlet`, with one autoload that owns a shared core (store, requests, identity, context) and five modules on top of it. The rules shared with the server are written again in GDScript and held to the TypeScript ones by examples that the TypeScript code writes. The server does not change.

**Tech Stack:** GDScript on Godot 4.5 to 4.8, official templates only. Node 22 for the tools and the examples, Vitest and Playwright as they are. No new npm package, no Godot test framework.

**Spec:** `docs/prd/godot-sdk.md` (GD-001 to GD-105, sections 9 and 12, Appendix B), which refers to CR-090 to CR-120, AN-220 to AN-242, RC-110 to RC-129, FR-190 to FR-211 and SU-160 to SU-169. The behaviour to follow, where the PRD says nothing else, is `packages/sdk/README.md` and `packages/sdk/src`.

**When:** after stage D of Customer Support is on `main`, on a branch `godot-sdk` made from it. Needs the owner's leave once, for Task 1: to download the official Godot builds and export templates from the `godotengine` releases on GitHub (a build is about 70 MB, the templates of one version over 1 GB).

## Global Constraints

- GDScript only, fully typed, no warning at the strictest settings. Runs on 4.5: nothing that a later minor added.
- Every global class begins with `Inlet`. Inner files are reached with `preload`, and are not global.
- Nothing under `packages/godot/addons/inlet` names a test, a tool or the demo.
- No route, field or header of the server changes. `apps/api` is not touched. A web build therefore adds no header but the five the server allows across origins (`apps/api/src/app.ts`), and never `User-Agent`.
- Reasons, statuses, codes and defaults are the strings and values of `inlet-sdk` (GD-010). Times are in seconds.
- Nothing raises in the game. Every public coroutine ends, also when its module closes (GD-012).
- What is read from disk is JSON checked for its shape. Never `load`, `str_to_var`, `bytes_to_var` or `get_var` on it (9.4).
- What a person or a server wrote is read in a time that grows with its length alone.
- Never read `OS.get_unique_id`, `get_model_name`, `get_processor_name`, `get_cmdline_args` or `get_environment` in the addon. A test greps for them.
- The proofs of Customer Support are in no log, signal or message.
- Budgets of 9.5: an idle frame 0.02 ms; `track` 0.2 ms; any frame of work 2 ms; the addon 300 KB.
- Never `pkill` or `killall`. `INLET_TEST_SLOT` always set.

## Review Focus

1. **Two copies of the game run at once, or it is started again the second after it died.** Expected: no crash is reported for the one that runs, the one that died is reported once, and neither sends or deletes what the other is writing (Tasks 2, 3, 4).
2. **A hook belongs to a scene that was freed.** Expected: a payload that `before_send` was to filter does not leave, nothing loops, and the game goes on (Tasks 3, 4).
3. **The scene that awaits `submit`, `get_form` or `load_image` is left, or the module closed.** Expected: the coroutine ends, nothing is reported as an error, and what was queued still leaves (Tasks 5, 6).
4. **Weeks without a network, then a slow one.** Expected: queues stay within their bounds, the start stays within its budget, and what the server refuses for its age is dropped with its reason (Tasks 2, 4).
5. **The folder comes back from another machine, half copied, by a store's cloud save.** Expected: the game starts, whole files are used, the rest is set aside, and nothing in it runs (Task 2).

## How it is built

- Eight tasks. Task 1 alone; 2 alone, since all stand on it; then 3 with 4, 5 with 6; then 7, then 8. Never more than two agents at a time.
- Tasks 2, 3 and 6 with Opus: storage, errors and proofs. Tasks 4, 5 and 7 with a lighter model, reviewed with Opus at medium effort. Tasks 1 and 8 by the controller.
- One review and one round of fixes for each task; a second only for what is still Critical or Important. Rare and harmless cases go to `docs/GAPS.md`.
- A fresh agent for each task and each review, with a brief, this page up to Task 1, its own task, and the requirements it names.
- At the end two fresh readers over the whole branch, one round of fixes, the PRD and Notion, then the owner's word before anything is pushed.

## Files

```
packages/godot/
  project.godot                    the demo's project, which the tests run in
  addons/inlet/
    plugin.cfg  plugin.gd          the editor's part: autoload, settings, the question about call stacks
    inlet.gd                       the autoload `Inlet`
    README.md  LICENSE  CHANGELOG.md
    core/      text.gd json.gd clock.gd store.gd store_files.gd store_browser.gd store_memory.gd
               requests.gd pacer.gd health.gd runs.gd identity.gd context.gd settings.gd page.gd
    crash/     crash.gd catcher.gd envelope.gd fingerprint.gd redaction.gd
    analytics/ analytics.gd event_rules.gd event_queue.gd
    config/    config.gd
    feedback/  feedback.gd feedback_session.gd answer_rules.gd pictures.gd
    support/   support.gd conversation.gd outbox.gd secret.gd markdown.gd
  demo/                            scenes to copy
  tests/       run.gd  unit/  contract/  speed/  examples/*.json
  tools/       godot.mjs  with-server.mjs  write-examples.mjs  export-web.mjs  pack.mjs
packages/sdk/test/godot-examples.test.ts
e2e/godot/                         the web export in browsers
.github/workflows/ci.yml           a job `godot`, beside the others
```

`packages/godot` has a `package.json` that is private, for its scripts alone.

---

### Task 1: The engine's answers, the tools and the examples

By the controller. Nothing of the addon is written here.

**Files:** create `packages/godot/package.json`, `packages/godot/project.godot`, `packages/godot/tools/{godot,with-server,write-examples}.mjs`, `packages/godot/tests/run.gd`, `packages/godot/tests/examples/*.json`, `packages/sdk/test/godot-examples.test.ts`, `docs/plans/godot-sdk-release-16-engine.md`; modify `.github/workflows/ci.yml`, `.gitignore`, `docs/prd/godot-sdk.md` where an answer is no.

**Produces:**
- `node tools/godot.mjs <version> [--templates] -- <arguments of godot>`: the official build for this machine, kept in `.dev/godot/<version>`, checked against the release's SHA-512, then run. Versions: `4.5.2`, `4.6.3`, `4.7.2`, `4.8`.
- `godot --headless --path packages/godot -s res://tests/run.gd -- <folder> [filter]`: runs every `test_*` method of every script in the folder, one line for each, exit code 1 when one fails, was never finished, or printed an engine error it did not expect. A test script extends `res://tests/test_case.gd`, with `check(condition, message)`, `check_equal(actual, expected)`, `await frames(n)`, `await until(callable, seconds)`.
- `node tools/with-server.mjs --slot=n -- <command>`: starts `scripts/e2e-server.mjs`, makes a project with its keys and one database of each kind, a published form with every type of question and a config version, and gives them to the command in `INLET_TEST_*`.
- `tests/examples/{text,events,fingerprint,answers,config,patterns}.json`, each a list of `{ "name", "in", "out" }`, written by `tools/write-examples.mjs` from the functions of `@inlet/shared` and of `packages/sdk/src/crash/redaction.ts`.

- [ ] **Step 1:** The tools, tried on this machine with 4.8 and 4.5.2.
- [ ] **Step 2:** One small project for each question of section 14, "To try on real engines", on 4.5.2 and 4.8, in editor runs, debug and release exports, and on the web in Chrome, Firefox and Safari. Phones: what an Android emulator shows; what only a phone shows is asked of the owner, and stays open with the PRD's alternative until then.
- [ ] **Step 3:** `docs/plans/godot-sdk-release-16-engine.md`: each question, how it was tried, the answer by version, and what follows. Where the answer is no, amend the PRD as section 14 says, in the same commit.
- [ ] **Step 4:** `write-examples.mjs`. At least: every normaliser of the fingerprint alone and in pairs, with text outside ASCII and lone surrogates; every bound at its value, one below and one above, counted in UTF-16; the placeholder user IDs; each reason an event or an answer is refused; every type against every read of config.
- [ ] **Step 5:** `godot-examples.test.ts`: writes the examples in memory and compares them with the files.

```ts
it('has the examples that the shared code gives today');           // fails with: run npm run examples -w inlet-godot
it('has an example for every reason an event is refused');
it('has an example for every reason an answer is refused');
```

- [ ] **Step 6:** The CI job `godot`: a matrix of the four versions, `unit` only until Task 2 adds `contract`. The binaries are cached as RustFS and ClickHouse are.
- [ ] **Step 7:** Run `npm test -w inlet-sdk -- godot-examples` (3 pass) and the runner on an empty folder (exit 0). Commit.

---

### Task 2: The addon, its core, and what everything stands on

**Requirements:** GD-001 to GD-036, GD-053, GD-101, sections 9.1, 9.3, 9.4, 11 (Security, Reliability, Compatibility). Read `packages/sdk/src/{identity,identity-keys,context,store}.ts`, `packages/sdk/src/{crash,analytics}/transport.ts`, `packages/shared/src/text.ts`.

**Files:** create `addons/inlet/{plugin.cfg,plugin.gd,inlet.gd,LICENSE}`, `addons/inlet/core/*`, `tests/unit/test_{text,json,store,runs,identity,context,settings,pacer}.gd`, `tests/contract/test_requests.gd`, `tests/speed/test_core.gd`.

**Produces** (the names the other tasks use):

```gdscript
# inlet.gd
signal debug_message(message: String, detail: Variant)
func setup(options: Dictionary) -> bool
func set_user_id(id: Variant) -> void
func reset() -> void
func flush(seconds: float = 5.0) -> void              # coroutine
func take_screenshot(hidden: Array[CanvasItem] = []) -> Image  # coroutine; Task 5 writes it

# core/text.gd, all static
utf16_length(text: String) -> int        truncate(text: String, most: int) -> String
sanitize(text: String) -> String         normalize_uuid(value: String) -> String      # "" when none
uuid_v7(now_ms: int) -> String           is_placeholder_user_id(value: String) -> bool
sha256_hex(text: String) -> String       bcp47(locale: String) -> String

# core/json.gd, all static
write(value: Variant) -> String          # whole numbers without decimals
read(text: String) -> Variant            # null when it is not JSON; whole numbers as int
snake(value: Variant, opaque: PackedStringArray) -> Variant
camel(value: Variant, opaque: PackedStringArray) -> Variant

# core/store.gd: what store_files, store_browser and store_memory do
read(key: String) -> Dictionary          write(key: String, value: Dictionary) -> bool
remove(key: String) -> void              append(key: String, row: Dictionary) -> bool
rows(key: String) -> Array[Dictionary]   keys(prefix: String) -> PackedStringArray
is_lasting() -> bool

# core/requests.gd
send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, seconds: float) -> Dictionary
    # coroutine: { status: int, retry_after: float, body: Variant, reason: String }; status 0 with reason network or timeout
multipart(fields: Dictionary, file: Dictionary) -> Dictionary    # { headers, body }

# core/pacer.gd: one for each module and route
is_open() -> bool    failed() -> void    paused(seconds: float) -> void    answered() -> void

# core/health.gd
lists(capability: String) -> bool        # coroutine, asked once, again after ten minutes

# core/runs.gd: one mark for each run, touched every minute, on the web too (GD-046, 9.4)
id() -> String                           # this run's, in the name of every segment it writes
leave() -> void                          # the run ends as it should
rest(is_resting: bool) -> void           # a phone put the game away: ending it is ordinary
signal found_dead(run: Dictionary)       # once for each: at the start when it was not touched for an hour, else at the second look

# core/identity.gd
session_id(is_activity: bool) -> String  current_user_id() -> String
installation_id_for(module: StringName) -> String    # the rule of who may attach it, in one place
rotate(trigger: StringName) -> void      flag_crash(flag: Dictionary) -> void
signal session_started(trigger: StringName)    signal user_changed(id: String)    signal forgotten()

# core/context.gd, all static
platform() -> String    os() -> Dictionary    runtime() -> Dictionary    locale() -> String

# core/page.gd, on the web
signal hidden()          signal shown()
send_and_leave(path: String, headers: Dictionary, body: String) -> bool
```

- `store_files` writes `<key>.a.json` and `<key>.b.json` in turn, each with a number that grows and a checksum of its text; `read` takes the higher whole one. Rows are one JSON object a line, and a last line that was cut is dropped.
- A key that belongs to a database ends with the first 16 characters of `sha256_hex(base_url + " " + database_id)`.
- The autoload does no work in `_process` while nothing waits: a timer wakes it.

- [ ] **Step 1:** Failing unit tests. With the examples of Task 1 for text, and:

```gdscript
func test_a_file_cut_at_any_byte_gives_the_one_before() -> void
func test_a_file_that_holds_a_resource_or_an_object_is_set_aside_and_runs_nothing() -> void
func test_a_full_disk_keeps_everything_in_memory_and_says_so_once() -> void
func test_two_databases_in_one_folder_never_read_each_others_keys() -> void
func test_a_run_that_is_touched_is_never_found_dead_and_one_that_is_not_is_found_once() -> void
func test_a_game_started_again_at_once_finds_the_run_that_died_three_minutes_later() -> void
func test_a_run_that_a_phone_put_away_is_not_found_dead() -> void
func test_the_editor_and_an_export_have_folders_of_their_own() -> void
func test_a_secret_key_an_empty_version_and_a_wrong_prefix_start_nothing_and_say_why_once() -> void
func test_a_setting_for_a_feature_tag_wins_over_the_plain_one() -> void
func test_input_that_a_menu_has_dealt_with_extends_the_session() -> void
func test_a_stick_at_a_third_of_its_course_does_not() -> void
func test_a_clock_set_back_an_hour_holds_no_wait() -> void
func test_no_installation_id_is_attached_to_a_crash_while_analytics_is_off() -> void
```

- [ ] **Step 2:** `core/text.gd` and `core/json.gd`, until the examples pass.
- [ ] **Step 3:** The stores, runs, identity, context, settings, pacer.
- [ ] **Step 4:** Requests, health and page, with `test_requests.gd` against the server: a time limit, a redirect that is not followed and is named, a `429` with its wait, a body in two parts, the paused tree, `time_scale` 0, no header but those of 9.3 and the PRDs.
- [ ] **Step 5:** `plugin.gd`: settings with descriptions, the autoload first, the question about call stacks once, the message when a project already has `Inlet`.
- [ ] **Step 6:** `tests/speed/test_core.gd`: an idle second, a start with 1 MB waiting. The figures are printed, and fail at three times the budget, since the machine that runs them is not the phone of 9.5.
- [ ] **Step 7:** `contract` joins the CI job. All four versions pass. Commit.

---

### Task 3: Crash

**Requirements:** GD-040 to GD-048, section 12 Crash; CR-090 to CR-108, CR-113, CR-117 to CR-119. Read `packages/sdk/src/crash/{client,transport,redaction,sentinel,stack}.ts` and `packages/shared/src/crash-core.ts`.

**Files:** create `addons/inlet/crash/*`, `tests/unit/test_{catcher,envelope,fingerprint,redaction,unclean_exit}.gd`, `tests/contract/test_crash.gd`, `tests/speed/test_catcher.gd`, `tests/examples/godot-shapes.json`; modify `inlet.gd`.

**Consumes:** the core of Task 2, `runs.found_dead` above all; `examples/{fingerprint,patterns}.json`.

**Produces:** `class_name InletCrash` with the calls of GD-040; `class_name InletRedaction` with `by_shape`, `by_pattern`, `keep` as callables and `except(patterns: Array[RegEx]) -> Callable`; `is_watching() -> bool`, which Task 4 reads for `crashReporting`.

- `catcher.gd` extends `Logger`. Its `_log_error` holds a `Mutex`, copies type, text, place and frames, and returns. A flag for each thread tells an error raised while a hook or the SDK runs.
- An error is of the game when a frame is in-app. Pushed errors are known by the function name `push_error` that the engine gives.

- [ ] **Step 1:** Failing tests, the examples, and:

```gdscript
func test_the_same_error_at_600_frames_is_one_report() -> void
func test_two_pushed_errors_of_the_same_words_from_two_places_are_two_reports() -> void
func test_an_engine_error_without_a_frame_of_the_game_is_not_captured_unless_asked() -> void
func test_four_threads_failing_at_once_lose_nothing() -> void
func test_an_error_inside_before_send_is_not_captured_and_the_report_is_dropped() -> void
func test_a_before_send_whose_object_is_freed_lets_nothing_through() -> void
func test_a_key_that_looks_like_an_address_becomes_a_marker() -> void
func test_what_the_engine_quotes_of_a_node_is_always_replaced() -> void
func test_a_run_found_dead_is_one_unclean_exit_in_the_version_that_ran() -> void
func test_the_web_the_editor_and_a_dedicated_server_report_no_unclean_exit() -> void
func test_capture_error_gives_its_id_at_once_and_dropped_gives_the_same_one() -> void
func test_what_was_queued_before_consent_was_withdrawn_loses_its_installation_id() -> void
```

- [ ] **Step 2:** Envelope, fingerprint and redaction, until the examples pass.
- [ ] **Step 3:** Catcher, queue and client. `sent` and `dropped` with the reasons of CR-108.
- [ ] **Step 4:** Unclean ends, from `runs.found_dead`.
- [ ] **Step 5:** `test_crash.gd` against the server: a report becomes a group with the expected title; a batch; a refusal that is not sent again; a killed process whose report arrives at the next start. The process is one the test started, stopped by its own PID.
- [ ] **Step 6:** Speed of the logger's call for a repeated error. All four versions pass. Commit.

---

### Task 4: Analytics and config

**Requirements:** GD-050 to GD-064, section 12 Identity and Delivery; AN-220 to AN-235, AN-241; RC-110 to RC-122, RC-127 to RC-129. Read `packages/sdk/src/{analytics,config}/client.ts`, `packages/shared/src/{analytics,config}-core.ts`.

**Files:** create `addons/inlet/{analytics,config}/*`, `tests/unit/test_{event_rules,analytics,event_queue,config}.gd`, `tests/contract/test_{analytics,config}.gd`, `tests/speed/test_events.gd` (`track`, a config read, a flush of fifty); modify `inlet.gd`.

**Consumes:** the core; `examples/{events,config}.json`; `InletCrash.is_watching()`, or `false` until Task 3 is in.

**Produces:** `class_name InletAnalytics`, `class_name InletConfig`. Config records its experiments through `InletAnalytics.record_experiments(experiments: Dictionary) -> void`, which leaves alone those the project set (RC-129).

- [ ] **Step 1:** Failing tests, the examples, and:

```gdscript
func test_a_stored_no_wins_over_the_setting_and_loses_to_the_option_in_code() -> void
func test_starting_off_makes_no_installation_and_writes_no_opt_out() -> void
func test_two_runs_open_at_once_send_every_event_once() -> void
func test_forgetting_leaves_the_id_in_no_file_and_no_queue() -> void
func test_an_event_with_a_vector_is_dropped_and_its_param_named() -> void
func test_two_hundred_events_survive_a_kill_and_arrive_once() -> void
func test_the_oldest_event_of_the_game_goes_first_when_the_queue_is_full_and_app_started_stays() -> void
func test_a_dedicated_server_starts_no_analytics() -> void
func test_the_first_answer_applies_at_once_only_when_nothing_was_read() -> void
func test_a_live_parameter_changes_during_the_launch_and_the_others_do_not() -> void
func test_an_answer_for_another_version_or_user_is_not_used() -> void
func test_get_value_and_get_int_for_a_remote_five_and_a_half() -> void
func test_ready_is_a_boolean_and_ends_when_the_module_closes() -> void
```

- [ ] **Step 2:** Event rules, until the examples pass. Queue in segments of a hundred.
- [ ] **Step 3:** Analytics: standard events in their order, sessions, batches, `413` that halves.
- [ ] **Step 4:** Config: answers kept for each version, build and user; activation; refresh; experiments.
- [ ] **Step 5:** Contract tests: a session and its events are read back from the server's Overview and profile; a published version, a split and an unpublication reach the client; a deployment without the event store keeps the queue.
- [ ] **Step 6:** All four versions pass. Commit.

---

### Task 5: Feedback

**Requirements:** GD-070 to GD-073, section 12; FR-190 to FR-205, FR-214. Read `packages/sdk/src/feedback/{controller,gateway,transport}.ts`, `packages/shared/src/feedback-core.ts`.

**Files:** create `addons/inlet/feedback/*`, `tests/unit/test_{answer_rules,feedback_session,pictures}.gd`, `tests/contract/test_feedback.gd`; modify `inlet.gd` (`take_screenshot`).

**Consumes:** the core; `examples/answers.json`.

**Produces:** `class_name InletFeedback`, `class_name InletFeedbackSession`; `pictures.gd` with `static func fit(image: Image, media_types: PackedStringArray, most_bytes: int) -> Dictionary`, giving `{ok, bytes, media_type}`, which Task 6 uses.

- [ ] **Step 1:** Failing tests, the examples, and:

```gdscript
func test_a_form_that_is_not_published_is_a_result() -> void
func test_an_intent_is_asked_for_at_the_first_upload_or_submit_and_not_before() -> void
func test_an_intent_that_ran_out_is_replaced_and_its_picture_sent_again() -> void
func test_a_submission_whose_answer_was_lost_is_stored_once() -> void
func test_two_submissions_with_other_answers_cannot_both_leave() -> void
func test_leaving_the_scene_during_submit_still_delivers() -> void
func test_an_8k_picture_fits_the_bytes_and_the_pixels() -> void
func test_a_file_that_is_too_large_is_refused_before_a_request() -> void
func test_a_screenshot_hides_what_it_was_told_to_and_shows_it_again() -> void
```

- [ ] **Step 2:** Answer rules, until the examples pass. **Step 3:** Session and queue. **Step 4:** Pictures and `take_screenshot`, which gives `null` in a headless run.
- [ ] **Step 5:** Contract tests with the form that has every type of question, read back with the secret key. All four versions pass. Commit.

---

### Task 6: Support

**Requirements:** GD-080 to GD-085, section 12; SU-160 to SU-169. Read `packages/sdk/src/support/{client,outbox,secret,conversation}.ts`, `packages/shared/src/{support-core,support-markdown}.ts`, and the section "Customer support" of the SDK's README whole.

**Files:** create `addons/inlet/support/*`, `tests/unit/test_{outbox,secret,support,markdown}.gd`, `tests/contract/test_support.gd`; modify `inlet.gd`.

**Consumes:** the core; `pictures.fit`.

**Produces:** `class_name InletSupport`, `class_name InletConversation`, `class_name InletText` with `static func to_bbcode(markdown: String) -> String`.

- What `inlet-sdk` does for several tabs, `BroadcastChannel` and taking over a message, is not ported: a process owns its folder's messages, and leaves alone those of a run that `runs.gd` has not found dead.

- [ ] **Step 1:** Failing tests:

```gdscript
func test_a_message_is_shown_at_once_and_sent_in_its_order() -> void
func test_nothing_is_sent_as_nobody_while_a_token_is_due() -> void
func test_a_token_for_somebody_else_is_not_used_and_asked_for_once_more() -> void
func test_a_change_of_person_drops_the_snapshot_and_keeps_their_messages_unseen() -> void
func test_the_secret_is_written_after_the_first_message_and_never_before() -> void
func test_a_sign_out_deletes_the_secret_of_who_signed_out() -> void
func test_forget_deletes_the_secret_and_what_waits_also_when_the_disk_refuses_at_first() -> void
func test_the_list_is_asked_for_while_something_listens_and_not_after_its_scene_is_freed() -> void
func test_a_413_is_final_and_a_502_of_a_proxy_is_not() -> void
func test_brackets_in_text_and_links_stay_text_and_only_safe_links_are_links() -> void
func test_a_message_whose_before_send_broke_is_shown_as_failed() -> void
func test_no_message_signal_or_file_name_holds_the_secret_or_a_token() -> void
```

- [ ] **Step 2:** Secret and outbox. **Step 3:** Client and conversation. **Step 4:** Markdown, in a time that grows with the length alone: 10,000 opening brackets, emphasis marks and links are in the test.
- [ ] **Step 5:** Contract tests: write, answer from the team with a secret key, read, rate, sign in with a user token and find the conversation again, a picture both ways, a blocked person. All four versions pass. Commit.

---

### Task 7: The demo, the README, the interface, and a package

**Requirements:** GD-002, GD-007, GD-061, GD-090 to GD-093, GD-103, GD-104, sections 8, 9.2, 9.6, 11 (Children, Accessibility).

**Files:** create `packages/godot/demo/*`, `addons/inlet/{README,CHANGELOG}.md`, `packages/godot/tools/{export-web,pack}.mjs`, `packages/godot/tests/unit/test_readme.gd`; modify `apps/web/src/lib/config-snippets.ts`, `apps/web/src/components/config/integrate-tab.tsx` and the other places that show a snippet, `e2e/ui/` specs of those, `docs/{USING-INLET,API,PRD}.md`, `README.md`.

- [ ] **Step 1:** Find every place of the interface that shows how to integrate (`grep -rn "inlet-sdk" apps/web/src`), and add Godot to each: settings, then code, analytics off until yes. For config, the defaults as a JSON file, from the route History uses (`format=defaults`). Specs first.
- [ ] **Step 2:** The demo's scenes: consent, form, support, config, errors, and what the SDK would send, from `debug_message`. Default theme, keyboard, gamepad and touch.
- [ ] **Step 3:** The README, in the order of `packages/sdk/README.md`. What a release export reports stands at the head of Crash. The tables of 9.2 and Appendix B, the declarations of GD-092, the paragraphs of GD-091 and those for children, C#.
- [ ] **Step 4:** `test_readme.gd`: every `gdscript` block of the README parses and runs against the demo's project, and every option in its tables exists in the code, and the reverse.
- [ ] **Step 5:** `pack.mjs`: `inlet-godot-<version>.zip` with `addons/inlet`, nothing else, under 300 KB, whose version is that of `plugin.cfg` and of the code. A new project that unzips it and enables the plugin starts without an error on 4.5.2 and 4.8.
- [ ] **Step 6:** `docs/USING-INLET.md`: where a Godot project begins. Commit.

---

### Task 8: Proof

By the controller, with fresh readers.

- [ ] **Step 1:** Every criterion of section 12, one by one, with the test that proves it, or the checklist's line. What has neither gets a test.
- [ ] **Step 2:** The web export of the demo in Chrome, Firefox and WebKit from another origin (`e2e/godot/`): a session, a report, a submission with a picture, a conversation; a tab closed a second after an event; two tabs; storage refused.
- [ ] **Step 3:** Builds on this Mac, release and debug; Windows and Linux builds started where a machine is at hand, else in CI without a display; Android in an emulator. The checklist of GD-102, `docs/godot-release-checklist.md`, with what the owner tries on their own phones.
- [ ] **Step 4:** Speed of 9.5 on the slowest device there is, written into the README.
- [ ] **Step 5:** The full suites of the repository on a clean clone, since `apps/web` changed.
- [ ] **Step 6:** Two fresh readers over the branch: one for what the addon does to a game and to a person's data, one for a developer who begins with the README alone. One round of fixes.
- [ ] **Step 7:** PRD and Notion, compared with `scripts/prd-parity.mjs`; `docs/DECISIONS.md`, `docs/GAPS.md`, `docs/ROADMAP.md`. Then ask the owner before anything is pushed. The ZIP, the GitHub release and the asset store wait for their word, with the store's question about content made with AI.

## Seams

Lines that a later task needs, added by each task as it ends.
