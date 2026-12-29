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
    core/      core.gd module.gd text.gd json.gd clock.gd store.gd store_files.gd store_browser.gd
               requests.gd pacer.gd health.gd runs.gd identity.gd context.gd settings.gd page.gd
    crash/     crash.gd catcher.gd envelope.gd fingerprint.gd redaction.gd
    analytics/ analytics.gd event_rules.gd event_queue.gd
    config/    config.gd
    feedback/  feedback.gd feedback_session.gd answer_rules.gd pictures.gd
    support/   support.gd conversation.gd outbox.gd secret.gd markdown.gd
  demo/                            scenes to copy
  tests/       run.gd  unit/  contract/  speed/  web/  examples/*.json
  tools/       godot.mjs  test.mjs  with-server.mjs  export-web.mjs  web-core.mjs  pack.mjs
packages/sdk/test/godot-examples.ts  godot-examples.test.ts   the cases, and the files compared with them
e2e/godot/                         the web export in browsers
.github/workflows/ci.yml           a job `godot`, beside the others
```

`packages/godot` has no `package.json`: it is not a package of npm, and as a workspace it would be in the lock file and in every image. Its commands are `npm run test:godot` and `npm run godot:examples` at the root.

---

### Task 1: The engine's answers, the tools and the examples

By the controller. Nothing of the addon is written here.

**Files:** create `packages/godot/package.json`, `packages/godot/project.godot`, `packages/godot/tools/{godot,with-server,write-examples}.mjs`, `packages/godot/tests/run.gd`, `packages/godot/tests/examples/*.json`, `packages/sdk/test/godot-examples.test.ts`, `docs/plans/godot-sdk-release-16-engine.md`; modify `.github/workflows/ci.yml`, `.gitignore`, `docs/prd/godot-sdk.md` where an answer is no.

**Produces:**
- `node tools/godot.mjs <version> [--templates] -- <arguments of godot>`: the official build for this machine, kept in `.dev/godot/<version>`, checked against the release's SHA-512, then run. Versions: `4.5.2`, `4.6.3`, `4.7.2`, `4.8`.
- `godot --headless --path packages/godot -s res://tests/run.gd -- <folder> [filter]`: runs every `test_*` method of every script in the folder, one line for each, exit code 1 when one fails, was never finished, or printed an engine error it did not expect. A test script extends `res://tests/test_case.gd`, with `check(condition, message)`, `check_equal(actual, expected)`, `await frames(n)`, `await until(callable, seconds)`.
- `node tools/with-server.mjs --slot=n -- <command>`: starts `scripts/e2e-server.mjs`, makes a project with its keys and one database of each kind, a published form with every type of question and a config version, and gives them to the command in `INLET_TEST_*`.
- `tests/examples/{text,events,fingerprint,answers,config,patterns}.json`, each a list of `{ "name", "in", "out" }`, written by `tools/write-examples.mjs` from the functions of `@inlet/shared` and of `packages/sdk/src/crash/redaction.ts`.

- [x] Done on December 29, 2026. What the engine answered: [godot-sdk-release-16-engine.md](godot-sdk-release-16-engine.md).

How a test is run, from the root: `node packages/godot/tools/test.mjs unit [filter] [--godot=4.5.2|all]`, and `INLET_TEST_SLOT=3 node packages/godot/tools/with-server.mjs --built -- node packages/godot/tools/test.mjs contract`. The second gives `INLET_TEST_URL`, `_PROJECT`, `_PUBLISHABLE`, `_SECRET` (Admin of the project, makes databases), `_FEEDBACK`, `_CRASH`, `_ANALYTICS`, `_CONFIG`, `_SUPPORT`. The examples are `text`, `events`, `fingerprint`, `answers` and `patterns`; what config answers is in its own tests, since the shared code has no function for it.

---

### Task 2: The addon, its core, and what everything stands on

**Requirements:** GD-001 to GD-036, GD-053, GD-101, sections 9.1, 9.3, 9.4, 11 (Security, Reliability, Compatibility). Read `packages/sdk/src/{identity,identity-keys,context,store}.ts`, `packages/sdk/src/{crash,analytics}/transport.ts`, `packages/shared/src/text.ts`.

**Files:** create `addons/inlet/{plugin.cfg,plugin.gd,inlet.gd,LICENSE}`, `addons/inlet/core/*`, `tests/unit/test_{text,json,store,runs,identity,context,settings,pacer}.gd`, `tests/contract/test_requests.gd`, `tests/speed/test_core.gd`.

**Produces** (the names the other tasks use, as built):

```gdscript
# inlet.gd
signal debug_message(message: String, detail: Variant)
func setup(options: Dictionary) -> bool
func set_user_id(id: Variant) -> void
func reset() -> void
func flush(seconds: float = 5.0) -> void              # coroutine
func take_screenshot(hidden: Array[CanvasItem] = []) -> Image  # coroutine; Task 5 writes it

# core/module.gd: what every module extends. See "Seams".

# core/core.gd, `_core` in a module
common: Dictionary       # base_url, publishable_key, version, build, id, send_from_editor, debug
clock  store  identity  runs  requests  health        page   # null outside the web
is_muted() -> bool       # GD-009: crash and analytics send nothing
ending(database_id: String) -> String
say(message: String, detail: Variant = null) -> void     # debug_message
warn(message: String) -> void     refuse(message: String) -> void     # the console, once for each text
is_on_main(call: String) -> bool
after(seconds: float, what: Callable) -> void
wait(seconds: float) -> void                             # coroutine
within(seconds: float, work: Callable) -> Variant        # coroutine: what `work` gives, or null when the time is over

# core/text.gd, all static
utf16_length(text: String) -> int        truncate(text: String, most: int) -> String
utf8(bytes: PackedByteArray) -> String   normalize_uuid(value: String) -> String      # "" when none, both
uuid_v7(now_ms: int) -> String           uuid_v4() -> String
is_placeholder_user_id(value: String) -> bool
sha256_hex(text: String) -> String       bcp47(locale: String) -> String

# core/json.gd, all static
write(value: Variant) -> String          # whole numbers without decimals; "" when it nests too deep
read(text: String) -> Variant            # null when it is not JSON; whole numbers as int
snake(value: Variant, opaque: PackedStringArray) -> Variant     # `opaque` as spelled in `value`
camel(value: Variant, opaque: PackedStringArray) -> Variant
dictionary_of  list_of  text_of  whole_of  yes_of    # (from: Dictionary, key: String): by its type, or {} [] "" -1 false

# core/clock.gd
now() -> int             # ms since 1970        ticks() -> float         # seconds, monotonic
iso(ms: int = -1) -> String                     moment() -> PackedFloat64Array      since(moment) -> float

# core/store.gd: what store_files and store_browser do, and by itself a store in memory
read(key: String) -> Dictionary          write(key: String, value: Dictionary, for_good: bool = false) -> bool
remove(key: String) -> bool              append(key: String, rows: Array[Dictionary]) -> bool
rows(key: String) -> Array[Dictionary]   keys(prefix: String) -> PackedStringArray
has(key: String) -> bool                 take(key: String) -> Dictionary
write_large(key: String, value: Dictionary) -> void      # on a thread, read back at once
is_lasting(key: String = "") -> bool     signal evicted(key: String)
key_of(kind, run, name, database: String) -> String      run_of(key: String) -> String       # static

# core/requests.gd
send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, seconds: float) -> Dictionary
    # coroutine: { status: int, reason: String, retry_after: float, body: Variant, headers }; status 0 with reason network or timeout
multipart(fields: Dictionary, file: Dictionary) -> Dictionary    # static: { headers, body }; file { name, filename, media_type, bytes }

# core/pacer.gd: one for each module and route, `Pacer.new(_core.clock)`
is_open() -> bool    seconds_left() -> float    failed() -> void    paused(seconds: float) -> void    answered() -> void

# core/health.gd
lists(capability: String) -> bool        # coroutine, asked once, again after ten minutes
knows(capability: String) -> bool        # the same without asking

# core/runs.gd: one mark for each run, touched every minute, on the web too (GD-046, 9.4)
id() -> String                           # this run's, 32 hexadecimal characters, in the name of every key it writes
is_free(key: String) -> bool             # this run wrote it, or the one that did is gone
is_watched: bool     release: Dictionary     dead: Array[Dictionary]
signal found_dead(run: Dictionary)       # once for each: at the second look, after 70 s for a mark over an hour old, else after three minutes; at the first, when two earlier runs saw it unchanged

# core/identity.gd
session_id(is_activity: bool) -> String  peek_session_id() -> String    current_user_id() -> String
installation_id_for(module: StringName) -> String    # the rule of who may attach it, in one place
set_analytics_on(is_on: bool) -> void    is_analytics_on() -> bool      is_ephemeral() -> bool
drop_installation_id() -> void           forget() -> void               rotate(trigger: StringName) -> void
flag_crash(flag: Dictionary, is_of_an_earlier_run: bool = false) -> void
pending_flags() -> Array[Dictionary]     settle_flag(flag: Dictionary) -> void
session_timeout: float                   INSTALLATION  OPT_OUT  STATE  FLAGS    # keys of the store
signal session_started(trigger: StringName)    signal user_changed(id: String)    signal crash_flagged(flag: Dictionary)
signal analytics_switched()              # on, off, or another installation

# core/context.gd, all static
platform() -> String    os() -> Dictionary    runtime() -> Dictionary    locale() -> String    architecture() -> String    sdk() -> Dictionary

# core/page.gd, on the web
send_and_leave(path: String, headers: Dictionary, body: String, answered: Callable = Callable()) -> bool
```

- `store_files` writes `<key>.a.json` and `<key>.b.json` in turn, each with a number that grows and a checksum of its text; `read` takes the higher whole one. Rows are one JSON object a line, and a last line that was cut is dropped.
- A key that belongs to a database ends with the first 16 characters of `sha256_hex(base_url + " " + database_id)`.
- The autoload does no work in `_process` while nothing waits: a timer wakes it.

- [x] **Step 1:** Failing unit tests. With the examples of Task 1 for text, and:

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

- [x] **Step 2:** `core/text.gd` and `core/json.gd`, until the examples pass.
- [x] **Step 3:** The stores, runs, identity, context, settings, pacer.
- [x] **Step 4:** Requests, health and page, with `test_requests.gd` against the server: a time limit, a redirect that is not followed and is named, a `429` with its wait, a body in two parts, the paused tree, `time_scale` 0, no header but those of 9.3 and the PRDs.
- [x] **Step 5:** `plugin.gd`: settings with descriptions, the autoload first, the question about call stacks once, the message when a project already has `Inlet`.
- [x] **Step 6:** `tests/speed/test_core.gd`: an idle second, a start with 1 MB waiting. The figures are printed, and fail at three times the budget, since the machine that runs them is not the phone of 9.5.
- [x] **Step 7:** `contract` joins the CI job. All four versions pass. Commit.

---

### Task 3: Crash

**Requirements:** GD-040 to GD-048, section 12 Crash; CR-090 to CR-108, CR-113, CR-117 to CR-119. Read `packages/sdk/src/crash/{client,transport,redaction,sentinel,stack}.ts` and `packages/shared/src/crash-core.ts`.

**Files:** create `addons/inlet/crash/*`, `tests/unit/test_{catcher,envelope,fingerprint,redaction,unclean_exit}.gd`, `tests/contract/test_crash.gd`, `tests/speed/test_catcher.gd`, `tests/examples/godot-shapes.json`; modify `inlet.gd`.

**Consumes:** the core of Task 2, `runs.found_dead` above all; `examples/{fingerprint,patterns}.json`.

**Produces:** `class_name InletCrash` with the calls of GD-040; `class_name InletRedaction` with `by_shape`, `by_pattern`, `keep` as callables and `except(patterns: Array[RegEx]) -> Callable`; the signals `sent(id, report, envelope)` and `dropped(id, reason, detail)`; `is_watching() -> bool`, which Task 4 reads for `crashReporting`.

- `catcher.gd` extends `Logger`. Its `_log_error` holds a `Mutex`, copies type, text, place and frames, and returns. A flag for each thread tells an error raised while a hook or the SDK runs.
- An error is of the game when a frame is in-app. Pushed errors are known by the function name `push_error` that the engine gives.

- [x] **Step 1:** Failing tests, the examples, and:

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

- [x] **Step 2:** Envelope, fingerprint and redaction, until the examples pass.
- [x] **Step 3:** Catcher, queue and client. `sent` and `dropped` with the reasons of CR-108.
- [x] **Step 4:** Unclean ends, from `runs.found_dead`.
- [x] **Step 5:** `test_crash.gd` against the server: a report becomes a group with the expected title; a batch; a refusal that is not sent again; a killed process whose report arrives at the next start. The process is one the test started, stopped by its own PID.
- [x] **Step 6:** Speed of the logger's call for a repeated error. All four versions pass. Commit.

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

**Requirements:** GD-070 to GD-073, section 12; FR-190 to FR-205. Read `packages/sdk/src/feedback/{controller,gateway,transport}.ts`, `packages/shared/src/feedback-core.ts`.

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

### From Task 2, for every module

**How a module is made.** `addons/inlet/<name>/<name>.gd` begins `class_name InletX extends "res://addons/inlet/core/module.gd"`. In `inlet.gd`, add `var crash := InletCrash.new(_core, &"crash")` under `_core`, and put it in `_modules`, in the order crash, analytics, config, feedback, support. Nothing else of `inlet.gd` changes. `init` and `close` are written in `module.gd`, with every refusal of GD-005 and GD-006: do not write them again. Write those of these that concern the module, each called on the main thread:

| Function | When |
| --- | --- |
| `_defaults() -> Dictionary` | Options that have no setting, with their defaults (`null`: of any kind). The settings of the module are there without it, by the names of 9.1 without their folder. A new setting is one line of `ALL` in `core/settings.gd` |
| `_start()` | `init` succeeded, and `_options` has every option, checked for its kind. The module may run before any script of the game: no hook is there yet, so keep what comes, and write and send nothing |
| `_first_frame()` | The next frame: the hooks are there. Pass what waited through them, then write it |
| `_runs_looked_at()` | In a frame after `_first_frame`, then 70 seconds and three minutes later: what another run left may be free now. One module a frame, in the order of `_modules` |
| `_away(may_send)` | Focus lost, or put away by a phone: write all; if `may_send`, begin to send. Do not await |
| `_back(seconds)` | The game is back |
| `_page_hidden()` | The web alone, in the page's event: write, then `_core.page.send_and_leave`, all within the call |
| `_leave()` | The game ends: write. Nothing can be awaited |
| `_forget()` | Take the installation ID out of what the module holds in memory. The store does it for what is on the device, and `keys` gives nothing during this call. It is called on every module, also before `_start` and on one that never starts, when `_options` is empty |
| `_send_all()` | A coroutine: send what waits, and end when it has left or cannot. The module's `flush(seconds)` is `await _core.within(seconds, _send_all)`; `Inlet.flush` calls it itself |
| `_close()` | `_is_started` is false already. Look at it after each `await` |

- Every public call begins with `if not _may(&"name"): return …`, which warns once when the module has not started or the thread is wrong. Not `track`, `capture_error` and `capture_message`, which come from any thread: look at `_is_started`, copy, and go on with `call_deferred`. The store, the identity and the requests are of the main thread alone.
- Connect methods to the signals of the core, not lambdas: a lambda holds its module, and neither is let go. What comes again and again uses `_core.after`, not a loop around `_core.wait`, which Godot 4.5 reports as a leak at the end of the game.
- `tests/probe_module.gd` is a module that writes down what it is told, `tests/fake_clock.gd` a clock that a test moves, `tests/console.gd` hears what is printed for the developer. `Store.new()` is a store in memory. A test that makes requests ends with `requests.close()`.

**The store.**
- What a run writes for itself has the key `Store.key_of(kind, _core.runs.id(), name, _core.ending(database_id))`, the kind without a `-`. Kinds: `Store.EVENTS` and `Store.REPORT`, which are the two that go when 5 MB are full (`evicted` says so, for `dropped`), then `submission` and `message`. To find what to send: `keys(kind + "-")`, of those that end with the module's own `ending`, those that are `_core.runs.is_free(key)`.
- A shared value, such as the answers of a config database, is `<name>-<ending>`, without a run. The last to write wins.
- `append` takes all the rows of a moment at once: each call opens the file. Read one segment of a hundred in a frame (1.6 ms here).
- What cannot be read is as if it was not there, and stays. Remove a free key whose value is empty, or it is found at every start.
- `write` gives false when the device refused: the value is kept in memory, read like any other, and written when there is room. Nothing is to be done.
- Whatever had the installation ID or a proof is written again with `for_good`, or the value before it stays in the other of its two files. `remove` leaves neither, and says whether it did.
- `_core.identity.is_ephemeral()` is known from `_first_frame` on: ask when an event is written, not when it is tracked.
- Two runs may still send the same, when a tab was asleep and another took it for dead: everything needs an ID the server knows again.

- `write_large` for a value that takes more than a frame to write: a thread makes its text and writes it, 0.02 ms here for 600 KB. Do not change the value once it is given. Outside threads, on the web, it is `write`.
- The opt-out, the installation ID and `support-participant…` are written past every bound, and a full device gives up its oldest events for them. The opt-out exists only while the player has said no: remove its key at a yes.

**Requests.** The body is read on the request's thread. The key, the `User-Agent` and the content type of a JSON body are added by `send`; pass the proofs alone. `body` is what JSON says when the answer is of that type, else its bytes. Look at `status` first. `429`, and `503` with `retry_after` above 0, are `pacer.paused(retry_after)`; status 0 and `5xx` are `failed()`; anything else is `answered()`. `await _core.wait(Pacer.BETWEEN)` between two of a queue.

**Task 3.** Set `_core.runs.is_watched` and `_core.runs.release["channel"]` in `_start`, and call `_core.runs.touch()` in `_first_frame`. A run is a crash only if its `is_watched` is true. Read `_core.runs.dead` in `_first_frame` too, for those found before the module started. Its report takes the `id` of the run as `eventId`, so that two games that find it store one. Its flag is `flag_crash(flag, true)`, and `last_seen_at` and `uptime_ms` are -1 when unknown. The SDK writes to the console with `printerr` and `push_warning`, never `push_error`, but the engine itself prints errors for a request that fails (`TLS handshake error`), from a thread and with frames of the addon.

**Task 4.** `analytics/enabled`, the opt-out (`store.write(Identity.OPT_OUT, …)`) and its precedence are the module's; `identity.set_analytics_on` makes the installation, and `identity.forget()` does all of AN-225 but the queue of events. Set `identity.session_timeout`. The installation known at `_start` may be another one's at the first frame, when two first launches began together: read it when an event is written, from `_first_frame` on. Another window of the game that says forget is followed within a minute: `identity.forget()` then runs here too, so `_forget` of analytics also turns the module off, writing nothing, and drops its queue. Config asks `installation_id_for(&"config")` only while its own option allows it, and calls `drop_installation_id()` when it no longer does. For 2 ms a frame with an answer of 512 KB: use `body` as it comes, do not copy it deeply nor spell its keys again as a whole, keep it in memory rather than `read` it again, and store it with `write_large`. Reading the stored answer at the start takes about 12 ms here, once, within the 30 of a start; on the web, reading and writing an answer hold the frame, and the README gives the figure.

### From Task 3

- **Hooks.** `_core.ask(hook, value)` calls `before_send`, `redaction` or any synchronous hook: null when it broke, and nothing that goes wrong in it is captured. It gives null also for an object, which is what a coroutine returns: `get_user_token` needs its own call. What a hook does after an `await` is not within `ask`, and its errors are captured as any of the game: the README says that these two may not wait. A hook given as an option that is no function must let nothing through, not be left out (`_hook` in crash.gd).
- **Errors of the SDK.** An error whose first frame is in `res://addons/inlet/` is never captured. On a thread of its own, or where an engine error is to be expected, `Quiet.begin()` and `Quiet.end()` say so for a build without call stacks. Nothing that can fail comes between them. Never `push_error`.
- **Signals** of a module that drops: `dropped(id, reason, detail)`, `id` empty when there is none.
- **Reports** wait under `report-<run>-<number>_<id>-<ending>`. A capture by hand begins or extends the session; an error captured by itself has the current one, or none (`peek_session_id`): a game that fails on its menu is not played.
- `Inlet.crash.is_watching()` is for `crashReporting` (GD-047). `runs.watched_for` keeps the end of a build with another crash database for that build.
- To list the store's keys costs about 1 ms for 150 files on a Mac: keep your own list of what waits, and read the folder in `_runs_looked_at`.
- Tests: `tests/crash_case.gd` is an autoload whose module sends to `tests/fake_requests.gd`. `tests/mistakes.gd` makes the engine say what it says of mistakes; a new version of Godot is tried by `test_redaction.gd`, and its new sentences go to `SHAPES` in redaction.gd and to `godot-shapes.json`.

**Task 8.** `tools/crash-exported.mjs`, under `with-server.mjs`, exports the game of `tests/exported` for macOS with 4.5.2 and 4.8, runs it, kills it, and asks Inlet what came: five minutes, `--quick` one. It is not in CI, for the templates. `tools/web-core.mjs` tries the store and the page in Chromium, under `with-server.mjs`: `tools/export-web.mjs <folder> <scene>` exports any scene. It is not in CI, since the templates are over 1 GB. In Firefox and WebKit change `chromium` there.

### From Task 4

- **Modules.** `inlet.gd` sets `analytics.crash_reporting = crash.is_watching` and `config.record_experiments = analytics.record_experiments`: one module reaches another through a `Callable` set there. `module._starts_by_itself()` says whether `auto_start` may start it (analytics: not on a dedicated server).
- **Core.** `health.is_known()` tells a capability that is not served from a server that did not answer. `store.is_writing(key)`: a second `write_large` of a key waits for the first, so `config.gd` writes at the next frame, once, and not while one is under way.
- **Analytics.** `dropped(id, reason, detail)`. `track`'s `timestamp` is seconds since 1970 or RFC 3339 text. A hook or a signal handler may call `set_enabled(false, true)`: what goes on after it looks at `_generation`, as any coroutine of a module should.
- **Tests.** `tests/analytics_case.gd` is an autoload whose modules talk to `tests/fake_server.gd` (health, batches, fetches, `next` for one answer). Its `after` waits a frame before it frees the game: a test resumed by a signal of the SDK would otherwise free it in the middle of the SDK's work. A database of analytics just made may answer `503` with `Retry-After`: a contract test waits it out.

**Task 7.** For the README: `Inlet.analytics` and `Inlet.config` with `before_send`, `attributes`, `standard_events`, `updated(activated, staged)`, `failed(reason, detail)`; a defaults file must be part of the export; on the web a config answer is read and written on the game's thread.

### From Task 5

- **Pictures.** `feedback/pictures.gd`, all static: `sniff(bytes)` gives `image/png`, `image/jpeg`, `image/webp` or nothing; `fit(image, media_types, most_bytes)` gives `{ok, bytes, media_type}` and takes 30 to 320 ms for a 3840 by 2160 game frame, 3 s for noise; `await fit_apart(image, media_types, most_bytes, jobs)` does it on a thread (on the main one on the web without threads), with `jobs: Array[Pictures.Apart]`, which `_leave` goes through calling `finish()`.
- **Coroutines.** A `RefCounted` whose last reference goes while it awaits is dropped silently, never resumed: a public coroutine of one begins `var held := self`. A waiter is a signal of its own with a flag (`InletFeedback.Waiter`), not a loop around `wait`.

**Task 7.** For the README: `create_session({"form_version", "client_context", "retain_screenshot_bytes"})`; a session says `changed(snapshot)`; `Inlet.take_screenshot(hidden)` takes any nodes with `visible`, and is awaited before the menu that asked is hidden or freed by the game itself; on Godot 4.5 and 4.6 a scene freed while it awaits a coroutine leaves one object the engine counts at exit.

### From Task 6

- **Calls.** `Inlet.support.open_conversation(text, {images, subject, email, name})`, `conversation(id)`, `get_snapshot()`, `await refresh()`, `set_attributes`, `forget()`, `await flush(seconds)`; `changed(snapshot)`, `failed(reason, detail)`; the properties `before_send`, `get_user_token`, `attributes` (of every person, where `set_attributes` is of who is there now). An `InletConversation`: `send(text)`, `add_image(image) -> id`, `remove_image`, `await load_image(id)`, `discard(message_id)`, `mark_read()`, `await rate("yes" | "no", comment)`, `release()`, `changed(snapshot)`. Never null, also when the module has not started.
- **Snapshots.** As `inlet-sdk`'s, read-only. `conversation`, `last_entry` and `rating` are null while there is none; a text that is not there is empty (`markdown`, `author`, `continues`, the `type` of a file), and the `width` and `height` of what is no image are 0. `changed` comes at the end of the frame, once.
- **Core.** `core.answer_of(hook, value)` is `ask` that tells a null that was meant (`{given: null}`) from a hook that broke (`{}`), with a logger of its own, so also without the crash module. `store.remove` that the device refuses hides the key, and is tried again with each write that succeeds. `identity.nobody_again` says a sign-out while nobody is there.
- **Tests.** `tests/support_case.gd` drives a module over a core whose time the test moves (`pass_time`) and an Inlet in memory (`fake_support.gd`); `done(coroutine)` waits for one. `with-server.mjs` lets a secret key answer people in the support database, and has ratings on.

**Task 7.** For the README: call `Inlet.set_user_id(id)` at each start and sign-in, `Inlet.set_user_id(null)` or `Inlet.reset()` at each sign-out, also at a start where nobody is signed in. `get_user_token` gives a token, or `false` for a user who has none and writes as the device; null and an empty text are what a function that broke gives, and messages then wait. Connect a method of the scene to `changed`: Godot does not take away the connection of a lambda that uses nothing of its scene. Show `InletText.to_bbcode(entry.markdown)` in a `RichTextLabel` with `bbcode_enabled`, everything else in a `Label`, and open a clicked meta with `OS.shell_open`. Two windows that write their very first message at once have a secret each, and after a restart one is found.

### From Task 7

- The demo is `packages/godot/demo` (now the project's main scene), a screen for each module. It keeps what is typed in `user://demo.cfg`. **Task 8**, the web export of the demo: `tools/export-web.mjs <folder>` without a scene exports it.
- `node packages/godot/tools/pack.mjs` writes `packages/godot/build/inlet-godot-<version>.zip`, and fails when plugin.cfg, `core/context.gd` and CHANGELOG.md disagree on the version.
- `tests/unit/test_readme.gd` holds the README's blocks and the interface's Godot snippets to the addon, and its tables to the code: a new option, call, signal or reason needs its row. A changed snippet of `apps/web/src/lib/godot-snippets.ts` needs `npm run godot:examples`.

### From the final round

- **A frame with everything waiting** (`tests/speed/test_waiting.gd`: five modules, 150 files, 900 KB). What several modules do at one moment is given out over the frames with `_core.in_turn(callable)`, one a frame. `store.is_shared` is true while they look one after the other, so that the folder is listed once.
- **Forgetting is the store's.** `store.forget_installation(everything)` writes a mark, `forgetting`, and holds from the call on: whatever is read has no installation ID, and events are not there. The files follow, about 1 ms of them in each frame (`store.go_on`), and the next start goes on from the mark when the game was killed. `store.finish()` does the rest at once: a test that looks at the files calls it.
- **`for_good`** on a report, a submission or a message writes the new value at once, and replaces the copy of before in a later frame.
- **Console.** `requests.gd` names a refused key, a database that is not there, and an address from which nothing has ever answered in this run: a module says nothing of these.
- **Privacy.** `tests/allowed.gd` is the list of what may leave, by route. Every fake server holds each request to it, and `tests/unit/test_privacy.gd` reads all five modules on the wire. A new field or header needs its line there, and in the PRD first.
