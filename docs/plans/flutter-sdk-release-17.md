# Release 17: Flutter SDK

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development, in the lean form under "How it is built". Steps use checkboxes.

**Goal:** A Flutter application reports crashes, usage, feedback and support messages to Inlet and reads its configuration from it, with one package that keeps the promises of `inlet-sdk`.

**Architecture:** One Dart package, `packages/inlet_flutter`, with one entry, `Inlet`, over a small core (store, client, identity, context, runs) and five modules. The platform is reached through two files with one interface, one for `dart:io` and one for the web, chosen by conditional import. The rules shared with the server are ported to Dart and held by the examples that the TypeScript code writes and that `inlet-godot` reads too. The server does not change.

**Tech Stack:** Dart 3.11, Flutter 3.41 to 3.50; `path_provider`, `web`, `crypto`; `flutter_test`, `flutter_lints`. Node 22, Vitest and Playwright as they are. No other package, no code generation, no mock library.

**Spec:** `docs/prd/flutter-sdk.md` (FL-001 to FL-104, sections 9 and 12, Appendix B), which refers to CR-090 to CR-120, AN-220 to AN-242, RC-110 to RC-129, FR-190 to FR-211 and SU-160 to SU-169. The behaviour to follow, where the PRD says nothing else, is `packages/sdk/README.md` and `packages/sdk/src`, the React Native and browser entries above all. `packages/godot/addons/inlet` solved the same problems in another language: read it before solving one again.

**When:** after Release 16 is on `main`, on a branch `flutter-sdk` made from it. The owner agreed on December 29, 2026 to what Task 1 downloads: Flutter 3.41, 3.47 and 3.50, kept beside the one installed on this Mac (about 1 GB each, in `.dev/flutter`), whose installation is never changed. The one installed, 3.44.6, cannot build for macOS with the Xcode here; 3.50 is to.

## Global Constraints

- Dart alone. `pubspec.yaml` has no `plugin:` section; no file of Kotlin, Swift, C++, JavaScript or generated code.
- `lib/inlet_flutter.dart` is the one public library, and exports what is public by name. Everything else is under `lib/src`. `dart:io`, `dart:ffi` and `package:web` are imported in the platform files alone.
- Names, options, reasons, statuses and defaults are those of `inlet-sdk` (FL-012), but for 9.2.
- Nothing is thrown into the application but the `ArgumentError` of FL-007 in a debug build. No future ends in an error. Every `Future` that is not awaited is `unawaited` and cannot fail.
- No repeating timer but the three of 9.5. Under a test, none at all.
- A zone on the web alone, and none under a test. `app` runs once for each `init`, whatever was refused.
- On the web, requests go through `fetch` with `redirect: 'manual'`, uploads included, and never through `XMLHttpRequest`.
- What is read from the device or the server is checked for its shape: no cast that can fail, no `!`, no `late` on such a value.
- What a person or a server wrote is read in a time that grows with its length alone.
- `Platform.operatingSystemVersion`, `Platform.localHostname`, `Platform.environment` (but for `FLUTTER_TEST`), `Platform.script` and `Platform.resolvedExecutable` are read nowhere, or their result never leaves. A test looks for them.
- The proofs of Customer Support are in no message, stream or `toString`.
- The web sends no header but the five of `apps/api/src/app.ts`.
- `packages/godot` and `apps/api` are not touched, but where a shared example is added.
- Never `pkill` or `killall`. `INLET_TEST_SLOT` always set. Never `flutter upgrade` or `flutter channel`.

## Review Focus

What reviews of the Godot SDK found again and again. Each task's author looks for them before its reviewer does.

1. **`close` and `init` in one run, or in one frame, with the same database and with another.** Expected: nothing is lost, announced twice, or sent to the other database (Tasks 2 to 6).
2. **What is called before the folder, the binding or the version is known.** Expected: it waits in order, is on the device as soon as there is a folder, and a no said meanwhile holds (Tasks 2 to 6).
3. **What the application does in its own handler as it is hidden,** after the SDK's has run. Expected: written and sent (Tasks 2 to 4).
4. **A `forget` with marks and queues of runs that died, of databases no longer used, and in a second window.** Expected: the ID is in none of them (Tasks 2 to 4).
5. **Two runs that find what a dead one left.** Expected: one takes it all, and a conversation stays one (Tasks 2, 6).
6. **An application that makes its own binding, or has another tool's handlers.** Expected: every error heard once by both, on the web too (Tasks 2, 3).
7. **Text that Dart or Flutter quote,** in a message, further lines of it, a diagnostic, a stack trace of the web, a `toString`. Expected: none of it leaves by default (Task 3).

## How it is built

- Seven tasks. Task 1 by the controller; 2 alone; then 3 with 4, and 5 with 6; then 7, by the controller with fresh readers. The example, the README and the interface are in Task 7's first half, by one agent.
- Tasks 2, 3 and 6 with Opus. Tasks 4, 5 and the first half of 7 with a lighter model. Reviews with Opus. Two agents at a time.
- One review and one round of fixes for each task. Rare and harmless cases go to `docs/GAPS.md`.
- A fresh agent for each task and each review, with a brief, this page up to Task 1, its own task, "Seams", and the requirements it names. The README of the package is written by the authors of the modules, each its section, in the task that builds it: the reader of Task 7 then reads a whole.
- At the end the full suites, two fresh readers — one for what the package does to an application and a person's data, one who begins with the README alone —, one round of fixes, the PRD and Notion, then the owner's word before anything is pushed.

## Files

```
packages/inlet_flutter/
  pubspec.yaml  analysis_options.yaml  README.md  CHANGELOG.md  LICENSE
  lib/inlet_flutter.dart           what is public
  lib/src/
    inlet.dart                     Inlet, InletRelease
    core/      text.dart json.dart clock.dart store.dart client.dart pacer.dart health.dart runs.dart identity.dart
               context.dart lifecycle.dart core.dart platform.dart platform_io.dart platform_web.dart
    crash/     crash.dart handlers.dart envelope.dart trace.dart fingerprint.dart redaction.dart
    analytics/ analytics.dart event_rules.dart event_queue.dart
    config/    config.dart
    feedback/  feedback.dart feedback_session.dart answer_rules.dart pictures.dart
    support/   support.dart conversation.dart outbox.dart secret.dart reply_span.dart
  test/        unit/  contract/  web/  readme_test.dart  support/ (fakes)
  example/     the application of FL-090
  tool/        flutter.mjs  test.mjs  phone.mjs  web.mjs  obfuscated.mjs
packages/sdk/test/godot-examples.ts            cases added for all three SDKs
.github/workflows/ci.yml                       a job `flutter`, beside the others
```

`packages/inlet_flutter` has no `package.json`, as `packages/godot`. Its commands are `npm run test:flutter` at the root.

---

### Task 1: The versions, the tools, and what is still open

By the controller. Nothing of the package is written here but its skeleton.

**Files:** create `pubspec.yaml`, `analysis_options.yaml`, `LICENSE`, `lib/inlet_flutter.dart` (empty), `tool/{flutter,test}.mjs`, `test/unit/examples_test.dart`, `docs/plans/flutter-sdk-release-17-engine.md`; modify `.github/workflows/ci.yml`, `.gitignore`, `package.json`, `docs/prd/flutter-sdk.md` where an answer is no.

**Produces:**
- `node tool/flutter.mjs <3.41.9|3.47.9|3.50.4> -- <arguments of flutter>`: that release for this machine, kept in `.dev/flutter/<version>`, checked against the SHA-256 of Flutter's own list of releases, which is pinned.
- `node tool/test.mjs unit|contract [filter] [--flutter=3.41.9|all]`: runs `flutter test` in a copy of the package. `contract` runs beside a real Inlet with `packages/godot/tools/with-server.mjs`, which gives `INLET_TEST_URL`, `_PROJECT`, `_PUBLISHABLE`, `_SECRET`, `_FEEDBACK`, `_CRASH`, `_ANALYTICS`, `_CONFIG`, `_SUPPORT`.
- `test/support/examples.dart`: `List<Example> examples(String name)`, from `packages/godot/tests/examples/*.json`.
- `strict` analysis: `strict-casts`, `strict-inference`, `strict-raw-types`, `public_member_api_docs`, `unawaited_futures`, `discarded_futures`, all as errors.

- [x] **Step 1:** The tools, on the three versions, with an empty package. `flutter pub publish --dry-run` gives no warning but that of its version.
- [x] **Step 2:** One small application for each question of section 14, "To try before building": on this Mac, an Android emulator (15, and 7 or the oldest image there is), an iPhone simulator, Chromium, Firefox and WebKit. Windows, Linux and iOS in release: what CI's machines show; what only a device shows stays open, with the PRD's alternative.
- [x] **Step 3:** `flutter-sdk-release-17-engine.md`: each question, how it was tried, the answer by version, what follows. Where it is no, the PRD changes in the same commit.
- [x] **Step 4:** The CI job `flutter`: the analyser and `unit` on the three versions, once with the lowest versions of the dependencies, `contract` on the oldest and the latest from Task 2 on.
- [x] **Step 5:** Commit.

---

### Task 2: The core, and what everything stands on

**Requirements:** FL-001 to FL-036, 9.1 to 9.4, 9.6, 11. Read `packages/sdk/src/{identity,identity-keys,context,store}.ts`, `packages/sdk/src/*/{react-native,browser}.ts`, `packages/godot/addons/inlet/core/*` with "Seams" of the Godot plan.

**Files:** create `lib/src/inlet.dart`, `lib/src/core/*`, `test/unit/{text,json,store,client,runs,identity,context,lifecycle,inlet}_test.dart`, `test/contract/client_test.dart`, `test/web/core_test.dart`, `test/support/*`; the README's sections Install, Identity, Delivery, In tests, On the web.

**Produces:**

```dart
// inlet.dart
abstract final class Inlet {
  static void init({required String baseUrl, required String publishableKey, InletRelease? release,
      Future<InletRelease> Function()? readRelease, String? userId, CrashOptions? crash, AnalyticsOptions? analytics,
      ConfigOptions? config, FeedbackOptions? feedback, SupportOptions? support,
      bool runInTests = false, FutureOr<void> Function()? app});
  static InletCrash get crash;  static InletAnalytics get analytics;  static InletConfig get config;
  static InletFeedback get feedback;  static InletSupport get support;
  static void setUserId(String? id);  static void reset();
  static Future<void> flush({Duration timeout});  static Future<void> close();
  static Stream<InletMessage> get debugMessages;
}
final class InletRelease { const InletRelease(this.version, {this.build, this.id}); }

// core/platform.dart: what platform_io.dart and platform_web.dart do
abstract interface class InletPlatform {
  Future<StoreBackend?> openStore(String folder);          // null where the device refuses
  Future<HttpAnswer> send(HttpAsk ask);                    // never throws; follows no redirect
  bool sendAndLeave(HttpAsk ask);                          // the web, 60 KiB in all
  OsFacts get os;  String get architecture;  bool get isUnderTest;  BuildMode get mode;   // a test gives its own
  void Function() listenToPage(void Function(PageError) hear);   // the web's window; gives what ends it
  Future<bool> mayUseNetwork();                                  // FL-003: a connection to the device itself
}
abstract interface class StoreBackend {                    // values and rows, written whole or not at all
  String? read(String key);  void write(String key, String text);  void append(String key, List<String> rows);
  void remove(String key);  List<String> keys(String prefix);
}

// core/core.dart: what a module is given, and what it is told
abstract base class InletModule {
  void start();                  // options checked, hooks there; the store and the version may not be
  void ready();                  // the store is open and the version known
  void inFront();                // a phone: the first time in front of a person; elsewhere at once
  void hidden({required bool maySend});   void shown(Duration away);
  void forget();                 // also when it never started: every run and every database of its kind
  void leave();                  // write; nothing is awaited
  Future<void> sendAll();        // ends when all has left or cannot
  Future<void> closing();
}
```

- The store is synchronous over a folder that is known asynchronously. Until then, and where the device refuses, it is in memory, and written once it can be.
- `core.isMuted` is true under a test.
- `core.isHidden` is true from the moment the application is hidden: what is recorded then is written and sent at once.
- Marks, takeover and `forget` across runs are those of the Godot SDK's `runs.gd`: every run has one, on every platform. It holds the number of the process, and on a phone a mark of another process is judged at the first look.
- On a phone, `core.isInFront` is false until the application is first in front of a person. The session and the watch begin then.

- [x] **Step 1:** Failing unit tests: the examples `text`, with FL-100's new cases, which the Godot suite runs too; and

```dart
test('a file cut at any byte gives the one before');
test('what was called before the folder is known is written in its order once it is');
test('two databases in one folder never read each other’s keys');
test('a secret key, an empty version and a wrong prefix throw in debug, and in release run app and say why once');
test('app runs once for each init, also for a second one, and init makes no binding while app is given');
test('what happens before readRelease has answered waits, and leaves with its version');
test('a run that was never in front has no session and no unclean end');
test('a second main in the same process does not find the first one dead');
test('a debug build sends as a release does, from files of its own');
test('a readRelease that throws, or never answers, keeps nothing from opening and is said once');
test('a run left with the back button leaves its queue to the next one in the same process');
test('listeners are told after the call that changed the value, never inside it');
test('a second init changes nothing, and close and init with another database keep what waited for the first');
test('a hot restart begins a session and leaves no listener of the run before');
test('no installation ID is written, sent or kept in memory before a yes');
test('forgetting leaves the ID in no file, mark, queue or database');
test('a run in the background of a phone is not found dead, and one killed in front is, once');
test('what the application records as it is hidden is written without a frame');
test('the version of the system is one a person reads, or none');
testWidgets('main() with Inlet.init and an empty key has no timer, no handler, no file and no request');
test('toString of every public class holds no word a person wrote, and no proof');
```

- [x] **Step 2:** Text, JSON, store, runs, identity, context, lifecycle, until they pass.
- [x] **Step 3:** The client for `dart:io` and for the web, with contract tests: a time limit, a redirect refused and named, for an upload too, a `429`, a body in two parts with its progress, no header but those allowed, `HttpOverrides`, a missing permission told from a missing network.
- [x] **Step 4:** `flutter test --platform chrome` for `test/web`: `localStorage` refused and full. `tool/web.mjs`, begun here and grown by Tasks 3, 4 and 6, with a page of its own and Playwright: two pages of one origin, a request that outlives the page, an upload that is redirected.
- [x] **Step 5:** Three versions. Commit.

---

### Task 3: Crash

**Requirements:** FL-005, FL-015, FL-040 to FL-054, section 12 Crash; CR-090 to CR-108, CR-113, CR-117 to CR-120. Read `packages/sdk/src/crash/*`, `packages/godot/addons/inlet/crash/*`.

**Files:** create `lib/src/crash/*`, `test/unit/{handlers,trace,envelope,fingerprint,redaction,unclean_exit}_test.dart`, `test/contract/crash_test.dart`, `test/support/dart_shapes.json`, `tool/obfuscated.mjs`; the README's section Crash.

**Consumes:** the core; the examples `fingerprint` and `patterns`.

**Produces:** `InletCrash`, `CrashOptions`, `defaultRedaction`, `redactPatterns`, `redactExcept(List<RegExp>)`, `keepMessages`; `bool get isWatching`, which Task 4 reads for `crashReporting`.

- `dart_shapes.json` is collected, not written: `tool/obfuscated.mjs` builds releases for the VM and the web in which a program provokes each error of `dart:core`, `dart:convert`, `dart:io`, Flutter's services and framework as JavaScript, as WebAssembly and obfuscated, with a person's name in every place that takes a text. The unit tests read that file. The default policy is right when that name is in none of what it lets through.

- [ ] **Step 1:** Failing tests, the examples, and:

```dart
test('no error of Dart or Flutter lets through the text it was given, on the VM, as JavaScript and as WebAssembly');
test('the handlers that were there before hear every error once, and give Flutter their answer');
test('an error in a timer, a future, a tap and a build is heard once on the web, with the binding made inside app');
test('without app, the web still hears what the page tells, as JavaScript');
test('one error object that passes through several handlers is one report, and its echo from the page is none');
test('names replaced by the compiler are the same marker in two builds, on the VM and on the web');
test('a trace of 300 frames beside a context of 12 KiB is accepted by the server');
test('what Flutter calls silent is not captured');
test('the application’s package is the one that holds main, also when a package of the team calls init');
test('a coded trace gives offsets, and a text that the decoder of Dart reads, without an address, a process or a thread');
test('a trace of the web gives the file’s base name and never the page’s address');
test('the same error at 600 frames is one report');
test('a beforeSend that throws lets nothing through and is not captured');
test('an error that captures itself does not extend a session, nor begin one');
test('a debug build that is killed reports no unclean end, but with uncleanExit: true');
test('a killed run is one unclean end, in the version that ran, to the database of that build');
```

- [ ] **Step 2:** Trace, envelope, fingerprint, redaction. **Step 3:** Handlers, queue, client. **Step 4:** Unclean ends.
- [ ] **Step 5:** Contract tests. `tool/obfuscated.mjs`: a release for Android with `--obfuscate --split-debug-info`, a report read back from a real Inlet, and Dart's decoder (`native_stack_traces`) naming the function and the line, on the oldest and the latest Flutter.
- [ ] **Step 6:** Three versions. Commit.

---

### Task 4: Analytics and config

**Requirements:** FL-020 to FL-025, FL-060 to FL-073, section 12 Identity, Delivery, Config; AN-220 to AN-236, AN-241, AN-242; RC-110 to RC-123, RC-127 to RC-129. Read `packages/sdk/src/{analytics,config}/client.ts`, `packages/sdk/src/analytics/transport.ts`, and `packages/godot/addons/inlet/{analytics,config}`.

**Files:** create `lib/src/{analytics,config}/*`, `test/unit/{event_rules,analytics,event_queue,config}_test.dart`, `test/contract/{analytics,config}_test.dart`; the README's sections UX analytics and Remote config.

**Produces:** `InletAnalytics`, `InletConfig`, their options, `ConfigDetails`, `ConfigUpdate`. `InletConfig.values` is a `ValueListenable<Map<String, Object?>>`.

- [ ] **Step 1:** Failing tests, the examples `events`, and:

```dart
test('a stored no wins over the default, and loses to enabled: true at init');
test('app_started carries the variants of this launch, not of the one before');
test('two hundred events survive a kill and arrive once; an answered one is never sent again');
test('close and init announce no session twice');
test('what is tracked before a phone shows the application takes its session, behind the standard events');
test('of two tabs one fetches the configuration for both, and they are one session');   // tool/web.mjs
test('the first answer applies at once only when nothing was read');
test('a user set before the first fetch gets their values in this launch, and never another’s');
test('a live parameter changes a widget that listens, and the others wait for the next launch');
test('listening to values, or reading it, does not keep the first answer from applying');
test('getInt refuses 5.5 with type-mismatch and takes 5.0');
test('after a launch without a network, coming back fetches at once');
test('ready and refresh end when the module closes, and true for "not modified"');
```

- [ ] **Step 2:** Event rules and queue. **Step 3:** Analytics. **Step 4:** Config. **Step 5:** Contract tests as the Godot SDK's. Three versions. Commit.

---

### Task 5: Feedback

**Requirements:** FL-080 to FL-083, section 12; FR-190 to FR-205. Read `packages/sdk/src/feedback/*`, `packages/godot/addons/inlet/feedback/*`.

**Files:** create `lib/src/feedback/*`, `test/unit/{answer_rules,feedback_session,pictures}_test.dart`, `test/contract/feedback_test.dart`; the README's section Feedback.

**Produces:** `InletFeedback`, `FeedbackSession` (`ValueListenable<FeedbackSnapshot> snapshot`), `FeedbackResult`, `SubmitResult`; `Future<Uint8List?> fitPicture(ui.Image image, {required int mostBytes, required int mostPixels})`, which Task 6 uses.

- [ ] **Step 1:** Failing tests, the examples `answers`, and:

```dart
test('an intent is asked for at the first upload or submit, and one that ran out is replaced with its pictures');
test('a submission whose answer was lost is stored once, also after a kill');
test('the submission carries who pressed Send, not who signed in since');
test('a picture that failed while submit waited is said, and nothing is sent without it');
test('submit from a listener of the snapshot does what it says');
testWidgets('a screen that is left during submit throws nothing, and the submission leaves');
test('close and init during a submit send nothing to the other database');
test('a picture of 7680 by 4320 fits the bytes and the pixels, and 12 MB of bytes are refused before a request');
```

- [ ] **Step 2:** Answer rules. **Step 3:** Session and queue. **Step 4:** Pictures. **Step 5:** Contract tests. Three versions. Commit.

---

### Task 6: Support

**Requirements:** FL-084 to FL-089, section 12; SU-160 to SU-169. Read `packages/sdk/src/support/*`, the README's "Customer support", and `packages/godot/addons/inlet/support/*` with what its review found (`git log` of that folder).

**Files:** create `lib/src/support/*`, `test/unit/{outbox,secret,support,reply_span}_test.dart`, `test/contract/support_test.dart`; the README's section Customer support.

**Consumes:** `fitPicture`; the examples `markdown`.

**Produces:** `InletSupport`, `Conversation`, `SupportSnapshot`, `ConversationSnapshot`, `Entry`, `InlineSpan replySpan(String markdown, {void Function(Uri)? onLink, TextStyle? codeStyle, TextStyle? linkStyle})`.

- [ ] **Step 1:** Failing tests:

```dart
test('a message is shown at once, sent once and in its order, also after a kill');
test('nothing is sent as nobody while a token is due, and a token for somebody else is not used');
test('a change of person drops the snapshot at once, and keeps their messages unseen');
test('an opening that is on its way as the person changes keeps its conversation one');
test('two runs that find what a dead one left make one conversation');
test('the secret is in no message, stream, toString, file name or test output');
test('release takes back the pictures that were not sent');
test('forget deletes the secret and what waits, also when the device refuses at first');
test('of two tabs one asks for both');   // tool/web.mjs
testWidgets('asking stops when the last widget that listens is gone, and while the application is hidden');
test('a file that the server did not take for a picture is never decoded');
testWidgets('replySpan draws no picture, opens no link but http, https and mailto, and its links take the keyboard and a screen reader');
```

- [ ] **Step 2:** Secret and outbox. **Step 3:** Client and conversation. **Step 4:** `replySpan`, in a time that grows with the length alone. **Step 5:** Contract tests. Three versions. Commit.

---

### Task 7: Example, interface, proof

**Requirements:** FL-003, FL-006, FL-010, FL-011, FL-026, FL-048, FL-062, FL-071, FL-073, FL-081, FL-082, FL-090 to FL-093, FL-100 to FL-104, sections 8, 9.5, 11, 12.

**First half, by one agent.** Create `example/*`, `test/readme_test.dart`, `CHANGELOG.md`; make one README of the authors' sections; modify `apps/web/src/lib/` (`flutter-snippets.ts`, `config-snippets.ts`) and the places that show Godot, their `e2e/ui` specs, `docs/{USING-INLET,API}.md`, `README.md`.

- [ ] **Step 1:** Flutter in the interface, beside Godot, consent first, and the defaults as a Dart map; the trace of FL-052 as a block that can be copied on the crash page. Specs first. Looked at in both themes and at 390 pixels.
- [ ] **Step 2:** The example, on macOS, the web, an Android emulator and an iPhone simulator, by keyboard, with a screen reader and at twice the text size. Its consent keeps the answer itself, its pictures are shown before they leave, and its hooks are not of a screen. What Flutter's diagnostics print of its widgets holds no word that was typed.
- [ ] **Step 3:** The README, read from its top as somebody who has never heard of Inlet: no snippet that, pasted as it is, gives a consent or a secret. `readme_test.dart`: every snippet is analysed and runs, every option exists, and the reverse.

**Second half, by the controller.**

- [ ] **Step 4:** Every criterion of section 12, with the test or trial that proves it. What has none gets one.
- [ ] **Step 5:** `tool/phone.mjs`: a release on an Android emulator with the five modules, put away, ended there, killed in front, left with the back button and opened again, started for a message in the background, used without a network, as `packages/godot/tools/phone.mjs`. `tool/web.mjs` on the example, in the three browsers, as JavaScript and as WebAssembly, from another origin. macOS by hand and by script; Windows and Linux on CI's machines; the iPhone simulator in debug.
- [ ] **Step 6:** The budgets of 9.5, measured and written into the README. `dart pub publish --dry-run` and `pana` without a remark.
- [ ] **Step 7:** The full suites of the repository on a clean clone. Two fresh readers. One round of fixes.
- [ ] **Step 8:** `docs/flutter-release-checklist.md`, with what the owner tries on their own phones. PRD and Notion with `scripts/prd-parity.mjs`; `docs/{DECISIONS,GAPS,ROADMAP}.md`. Then ask the owner before anything is pushed. pub.dev waits for their word: a version there stays for good, and the first one is published from their account and moved to a publisher with their domain.

## Seams

Lines that a later task needs, added by each task as it ends.

### From Task 2, for every module

The core is `lib/src/core`. What it provides differs from the sketch in Task 2 where this section says so.

**How a module is made.** `lib/src/<name>/<name>.dart` has a stub of three classes; keep their names.

- `XOptions extends ModuleOptions`, public, `const`, with typed fields. `init` gives it to the module as it is. Export what else is public from `lib/inlet_flutter.dart`, by name.
- `abstract final class InletX`, public: the calls and their documentation comments, nothing else. `Inlet.x` has this type, so that no hook of the core is in the documentation or in reach of an application.
- `final class XModule extends InletModule<XOptions> implements InletX`, in the same file, since `InletX` is `final`. Parts of a module may be other files of its folder.
- `inlet.dart` makes a module for each options that `init` was given, by its constructor under an `if`, so that the compiler leaves out the others (9.5): name no module anywhere else where it would always run. One that is asked for without options, as `Inlet.support`, is made then and answers as one that did not start. A module lives from one `init` to its `close`; the next `init` makes a new one, so nothing of a module is ever reset. Who listens to a stream before `init` is heard, and listens again after `close`.

**What it is told** (`core/module.dart` has a comment on each). All on the main isolate; what one throws is said through `debugMessages` and holds nobody back.

| Hook | When |
| --- | --- |
| `start()` | In `init`: `options` are there. The store takes writes, in memory until the folder is known. No version, no binding, nothing is sent |
| `opened()` | The store is open and `core.release` known. What was kept without a version takes it now. It also comes to a module whose `close` came first: complete what waits, begin nothing (`isStarted` is false) |
| `inFront()` | After `opened`: a phone, the first time in front of a person; elsewhere at once. The session has begun just before (`sessionStarted`) |
| `looked()` | After `opened`, and later again: read `core.store.keys('<kind>-')` for what is free now, and `core.runs.takeDead()` |
| `hidden()`, `shown(away)` | Write all and begin to send; on the web what fits leaves now, by `core.client.sendAndLeave`. `hidden` may come before `opened` |
| `leave()` | The run may end: write. It may go on all the same |
| `analyticsSwitched()` | `core.identity.isAnalyticsOn` is another: by your own `setAnalyticsOn`, so compare, or because another window was told to forget. Off, the analytics module turns itself off, drops its queue and writes nothing |
| `sessionStarted(session, trigger)`, `userChanged()`, `crashFlagged(flag)`, `evicted(key)` | As their names say. `userChanged` also comes when nobody signs out: compare |
| `forgetInstallation()` | Take the installation ID out of memory. The core takes it out of every report, submission and message on the device (`_carriers` in `core.dart`: a new kind that carries one goes there), and ends the requests on their way that carry one |
| `sendAll()` | Send what waits, end when all has left or cannot. Used by `flush`, which `InletModule` writes, and by `close`, when `isStarted` is false already: look at `core.isOver` after each `await`, and nowhere at `isStarted`. It may be called while another is under way: hold it to one |
| `stop()`, `closed()` | `close` was called: give the handlers back within the call, since `init` may follow in the same turn. And at the end: close streams and notifiers |
| `refused()` | The version never came: drop what waited of this run as `disabled`, from the store too |

- Every public call begins with `if (!may('name')) return …;`. Wrap what follows in `core.safely(otherwise, () { … })`, and what is awaited or left alone in `core.safelyLater(otherwise, () async { … })`: nothing reaches the application, and no future ends in an error.
- `core.isHidden`: true from the moment the application is hidden or may end. What is recorded then is written in that call and sent at once.
- `core.isInFront` false: there is no session, `identity.sessionId` gives null. Keep the row without one, and give it `core.identity.sessionId(isActivity: false)` in `inFront()`, if it has not left. An error captured by itself uses `core.identity.currentSessionId`, which begins none.
- `core.isMuted` (a test): all hooks but `hidden`, `shown` and `looked` come, `opened` and `inFront` within `init`; the store is in memory; every request answers `network` at once; `core.after` never fires and **`core.wait` ends at once: no loop around it without another end**. Nothing else is to be done for FL-010, but handlers: install none.
- Waiting: `core.after(time, then)`, `await core.wait(time)`, `await core.within(time, work)`. Never a `Timer` of your own: these end with the core, and a test moves their time. `core.clock` for the time.
- Hooks of the application: `core.ask('beforeSend', () => hook(payload))` gives `(given: …)`, or null when it threw, which is said. `await core.askLater('getUserToken', …)` for one that gives a future.
- Words: `core.say` (detail, `debugMessages` alone), `core.warn` (once, printed in debug and profile), `core.sayPlainly` (once, printed in every build: only the four of FL-016). A key or database that the server refuses is said by the client already.
- `LateNotifier<T>` (`core/late_notifier.dart`) is every `ValueListenable` of FL-014: listeners hear in a microtask; `onListened` tells when the first comes and the last goes (SU-167); call `close()` in `closed()`. For streams, `StreamController.broadcast()`.

**The store.** Synchronous; keys in lower case, no `-` within a part.
- What a run writes for itself: `Store.keyOf(kind, core.runs.id, name, ending)`. **Make the key as you write**: `runs.id` changes when a run that slept was taken for dead. Kinds: `Store.events` and `Store.report`, which go when all is full, then `submission` and `message`. A value shared by all runs: `<name>-<ending>`.
- What to send: `store.keys('<kind>-')` that end with `-$ending` and that `core.runs.mayTake(key)`. `mayTake` claims all that a run which is gone had left, for this run alone. `keys` lists the folder: not at every event.
- `write` and `append` give false when the device refused; the value is in memory, read as any other, and written when it can be. Nothing is to be done. `append` takes all rows of a moment at once.
- `create` is `write` for one of all runs; `take` reads and removes for one. A key has a value or rows, never both.
- Pass maps of JSON; `writeJson` gives null for what JSON has no word for, and `readObject` for what is no object. Read with patterns: `if (map case {'id': final String id})`.

**The identity.** `installationFor(isConfig: …)`, null before `opened`. `setAnalyticsOn` in `opened()` and at each change; `announce()` is true for the one caller, of all tabs and of a client begun again, that queues this session's `app_started`; `forget()`; `Store.optOut` and its precedence are the analytics module's; `Identity.state` is the key of its state, which `forget` removes. `dropInstallation()` for config's no. `isEphemeral` from `opened` on: ask as you write.

**Requests.** `core.client.send(method, path, headers: proofs, body: Body.json(…) | Body.form(…), onProgress: …)` always ends. Look at `status` first; 0 has the reason `network` or `timeout`. `429`, and `503` with a `retryAfter`, are `pacer.paused`; 0 and `5xx` `pacer.failed()`; the rest `pacer.answered()`. One `Pacer` for each route, `await core.wait(Pacer.between)` between two of a queue. `client.sendAndLeave` gives null when it did not leave; its answer comes if the page is still there. `await core.health.lists('config')` before the first request of analytics, config and support.

**Context.** `core/context.dart`: `osFacts(core.platform.os)`, `flutterFacts` for crash, `runtimeFacts(os)` for analytics and support, `sdkFacts`, `localeTag`.

**Tests.** `Harness` (`test/support/harness.dart`) is one process on a `FakeDevice` that may outlive it, with a clock the test moves (`clock.pass`), a server (`platform.answer`) and the lifecycle (`Harness.hide`, `show`, `detach`). `kill()` ends it as the system does. It begins the `ProbeModule`; for a real module call `Inlet.init` with its options after `Harness()`, and find it in `core.modules`. The clock of `testWidgets` is not this one. `tool/test.mjs web` compiles for a browser, which refuses what the analyser lets pass (a tear-off of an external member); `tool/web.mjs [chromium|firefox|webkit] [--js|--wasm]` opens `test/web/page/main.dart` from another origin than its Inlet: add a `do` there and a trial.

**Task 3.** In `start()`: `core.runs.isWatched` and `watchedFor` (the module's `ending`), `core.runs.release['channel']`, handlers, and on the web `core.hearUncaught`, which makes `init` run `app` in the zone, and `core.listenToPage`, which guards the listener (not `core.platform`'s). A page has one zone, which asks the core of the last `init`; `close` clears `hearUncaught` by itself. The zone passes each error on by itself. In `opened()` `core.runs.touch()`. A `DeadRun` is a crash only when `isWatched`: phones hidden or left, a hot restart in a debug build and runs never in front (`resumed`, on a phone) are not. Its `id`, through `normalizeUuid`, is the report's `eventId`; the flag is `identity.flagCrash(flag, isOfAnEarlierRun: true)`. A listener of `dropped` that throws is an error of the application: do not answer it with another `dropped` for ever.

**Task 6.** The folder is its user's alone (0700) before anything is in it, on macOS and Linux; the secret is a value under `support-participant-<ending>`, which is written past every bound.

**From Task 4.** `test/support/app.dart` is one process with the real modules (`App`, on a `FakeDevice`), and `test/support/real_inlet.dart` what a contract test needs (`env`, `team` with the secret key, `start`, `OnDisk`, `testFolder`). `FakePlatform.leaveBudget` refuses what does not fit a closing page. In `tool/web.mjs`, `listed = true` makes the server list analytics and config and answer them. Analytics alone writes segments of the kind `events`, under `events-<run>-q<N>-<ending>` and `events-<run>-held-<ending>`, and its `forgetInstallation` removes those of every database. A module that records something before the folder is known holds it in memory too: what is held is not acted on until `opened`, where the stored no is read. The review added: the hook `returning(away)`, before a session that is over begins anew; `Health.untilNext`, for who arms a timer; `Store.writeText`, for JSON made once; and `Store.open` writes no held rows over a stored no.

### From the final round, core

- **Turns.** A start gives each module's `opened`, then each `looked`, a turn of the event loop of its own; hidden, or under a test, it does not wait. A look shares one listing of the folder (`store.beginLook`). Read what waits as it is sent, not in `looked`; take what costs a few milliseconds in parts, by `core.after(Duration.zero, …)`. `settle()` waits for such turns: in `testWidgets`, call `init` within `tester.runAsync`.
- **No answer.** The client gives a 4xx without Inlet's `{"error": {"code"}}` as status 0, `network`, but for 413 and 429: a module need not look.
- **`identity.agree()`** wherever somebody says yes to an installation: a window that followed another's forget makes none before.

### From Task 3, crash

- `core.runs.isWatched` is what `crashReporting` says: the module is on, and the end of this run would be told of. There is no `isWatching`.
- **What it captures by itself is never said as `disabled`,** at most 30 different errors a minute are looked at, and the same one is told to `dropped` once: whoever listens and throws comes to an end. A module with a stream of its own for what was dropped has the same trap.
- `ioErrorName(error)` in the platform files names an error of `dart:io` where names were replaced. `areNamesReplaced` in `redaction.dart` tells such a build.
- The report's context has the coded trace under `flutter`: `{buildId, architecture, trace}` (FL-052). Task 7's block on the crash page shows `context.flutter.trace`, and the command in the README's "Builds without names".
- **Sentences.** `_sentences` in `redaction.dart` are what Dart, Flutter and browsers say. `test/support/provoke.dart` makes every mistake; `tool/obfuscated.mjs shapes` runs it in releases and debug builds on an emulator and in three browsers, and writes `dart_shapes.json`, which the unit tests read. For a new version of Flutter: run it with `--flutter=`, and add what `what Dart and Flutter say of a mistake is still told` finds.
- `tool/obfuscated.mjs` without `shapes`, under `with-server.mjs`, is the acceptance of FL-052 on an emulator that adb sees, and prints what a repeated error costs. It is not in CI. It installs `test.inlet.obfuscated`, and removes it.
- `test/support/crash_case.dart` is a run with the crash module alone, whose server takes everything: `reports`, `kept` on the device, `again()` for the next process.
- `flutter pub get` of 3.50 writes into the package's `analysis_options.yaml`. Run it in a copy, as `tool/test.mjs` does.

### From Task 5, feedback

- `lib/src/feedback/pictures.dart`: `fitPicture(image, mostBytes:, mostPixels:)` gives PNG bytes or null, and clones the image within the call, so its owner may dispose it at once; `sniffMediaType(bytes)` gives `image/png`, `image/jpeg`, `image/webp` or nothing.
- A queue of one's own under `submission-`: written before the first send, a drain that one caller holds at a time, a retry armed by `core.after`, and what a screen awaits ended at `stop` by `_unlessClosed`. Not `Future.any` with a future that lasts as long as the module: it keeps what came first, a picture included.
- `test/support/feedback_server.dart` answers the four routes with the rules of an intent. `App.init` takes `feedback`; `real_inlet.start` returns its `OnDisk`, whose `loses` drops an answer the server gave.

### From Task 6, support

- **Calls.** `Inlet.support.openConversation(text:, images:, subject:, email:, name:)`, `conversation(id)` (the same object at each call, so it may be made in a build), `snapshot`, `errors`, `refresh`, `setAttributes`, `forget`, `flush`. A `Conversation`: `snapshot`, `send(text)`, `addImage(image, name:)`, `removeImage`, `loadImage`, `discard`, `markRead`, `rate(answer, comment:)`, `release`. An `Entry` is sealed: `SentEntry` or `PendingEntry`.
- **A picture is uploaded once its message is sent,** not as it is added: its state is `added` until then.
- **The example.** Copy `ConversationScreen` of the README, which `support_screen_test.dart` compares and runs: covered by a route or a tab, it stops asking. `replySpan` for `SentEntry.markdown`, `Text` for all else.
- **Core.** `InletModule.hearsOfEveryUser` tells `userChanged` also to a module that has not started or is closed. `InletPlatform.openChannel` is what the tabs of an origin tell one another, in memory alone; null outside the web.
- **Tests.** `test/support/support_server.dart` is an Inlet in memory with the rules a client can meet (`travel` holds an answer back, `always` answers another thing); give its `serve` to a second `App` for another process beside the same server.

### From Task 7b, the example and the README

- `node tool/test.mjs example [--flutter=all]` analyses and tests `example/`. CI does not run it yet. Its tests take the fake device and the Inlets in memory of `test/support`.
- `test/unit/readme_test.dart` analyses and runs every Dart block of the README and of the interface (`flutter-snippets.json`), and holds the option tables to the constructors. A new block needs its `<!-- dart: … -->` line.
- The example keeps what was typed in `.inlet_example.json` (`lib/kept_io.dart`), or in `localStorage` under `inlet_example`: for `tool/web.mjs` on the example and `phone.mjs`, write it and load again. A person's words are drawn by `Words` (`lib/private.dart`), which `find.byType(RichText)` passes over.
- On the web with the semantics tree on, an error thrown by a tap leaves Flutter's pointer handling broken: a script presses "Throw in a button" last.
- On Xcode 27, Flutter 3.41.9 builds no iOS application and no macOS release, a blank one included ("does not contain architectures"). macOS debug, the web and Android build.
