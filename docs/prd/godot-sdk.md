# Inlet — Godot SDK PRD

## Document Status
**Status:** Specified, not built. Release 16 (section 15).
**Product:** Inlet — `inlet-godot`, the client SDK for games and applications made with Godot
**Language:** English
**Foundations:** Keys, the SDK's packaging and transport (FD-010 to FD-014), the cross-origin routes (FD-015), the shared SDK identity (FD-016), the proof of who a person is (FD-036), deployment and brand are on the Foundations PRD and are not repeated here.
**Capabilities:** What each module does is specified in the PRD of its capability: Crash Reports 6 (CR-090 to CR-120), UX Analytics 6 (AN-220 to AN-242), Remote Config 6.12 (RC-110 to RC-129), Feedback Collection 25 (FR-190 to FR-211) and Customer Support 6.13 (SU-160 to SU-169). This page says how those requirements read in Godot, and where they differ. Where it says nothing, they hold.
**Sources:** the product owner's request of December 28, 2026 (section 14), `inlet-sdk` 0.6.0 and its README, the documentation of Godot 4.8, the competitor research in Appendix A, and the Inlet codebase and PRDs.
**Notion page:** NOTION_URL
**Repository mirror:** `docs/prd/godot-sdk.md`
**Last revised:** December 28, 2026

> **Positioning in one line.** What `inlet-sdk` gives a JavaScript application, in the words and the habits of a Godot project: one addon, one autoload, five modules, no native code. It is not a game backend: no accounts, leaderboards, saves or multiplayer.

## 1. Summary
A game is an application that reports to its team less than any other: it runs on machines the team never sees, often without a network, in an engine that swallows a script error and goes on. Inlet already collects crashes, usage, feedback and support messages, and delivers remote configuration, but its one SDK is written in TypeScript and a Godot project cannot use it.

`inlet-godot` is a second SDK, written in GDScript, with the five modules a client has today: **crash**, **analytics**, **config**, **feedback** and **support**. It is copied into `addons/inlet`, adds one autoload named `Inlet`, and is set up from the Project Settings or from code. It calls the routes `inlet-sdk` calls, with the same publishable key, sends the same envelopes, keeps the same promises about consent and content, and has the same names for the same things.

Nothing changes on the server. No route, field, role, key or notification is added, and a deployment that serves `inlet-sdk` today serves `inlet-godot`.

## 2. Problem
- **An error in a released game is silent.** GDScript logs it, leaves the function and goes on. The player sees a door that no longer opens. The engine's log stays on the player's disk.
- **Every client rule of Inlet would be written again by hand.** The HTTP API is open to a Godot project, but a queue that survives a closed game, a fingerprint equal to the server's, the consent rules, an answer that is retried without being stored twice and a conversation that finds its person again are what `inlet-sdk` is for. Few game teams would write them, and each would get some of them wrong.
- **What exists asks for several vendors.** Sentry has the best crash reporting for Godot and neither analytics nor configuration. The game backends have analytics and live configuration, and their crash reporting, when they have any, is a log line. None lets a player write to the team and read the answer (Appendix A).

## 3. Goals and Non-Goals
### 3.1 Goals
- Give a Godot project every client-side feature of Inlet, with the behaviour documented for `inlet-sdk`.
- Go from an empty project to a first crash report, event and config value in ten minutes, without writing code for the first two.
- Work wherever Godot exports with its official templates, the web included, from one addon and without a native library.
- Never stop, slow or crash the game: no error of the SDK reaches it, and its cost per frame has a budget that is measured (section 9.5).
- Keep the two SDKs from drifting: the rules they share are checked by the same examples, in the same continuous integration.
- Let somebody who knows one SDK use the other without reading twice: same modules, same words, same reasons, same defaults, and a table of what differs.

### 3.2 Non-Goals
- Player accounts, leaderboards, saves, matchmaking, chat between players, purchases and advertising.
- Drawing an interface. As in `inlet-sdk`, no module draws. The demo project holds scenes to copy (GD-090).
- Reading native crashes: minidumps, symbols, stack traces of the engine's C++ or of another extension. The SDK says that the engine died and when, not where (GD-046).
- Capturing by itself a screenshot, a recording, the scene tree, the console or the engine's log.
- Godot 3, and Godot 4 before 4.5, which cannot hand a script error to an addon.
- Consoles as supported platforms. The addon has nothing that prevents them, but their templates are under agreements that Inlet cannot test under.
- A typed C# interface. A C# project calls the autoload (GD-007).
- Editor tooling: no dock, no build step, no upload of symbols or sources.
- A server mode. A dedicated server that reports on behalf of players uses the API with a secret key (GD-055).

## 4. Concepts
- **Addon:** The folder `addons/inlet`, the only thing installed. Everything in it is GDScript.
- **Autoload:** The node `Inlet`, which Godot creates before any scene and which is reachable by that name from every script.
- **Module:** `Inlet.crash`, `Inlet.analytics`, `Inlet.config`, `Inlet.feedback` or `Inlet.support`. Each targets one database.
- **Setting:** An entry under `inlet/` in the Project Settings, which can have another value for a feature tag, as `inlet/crash/database_id.debug`.
- **Editor Run:** The game started from the Godot editor, as opposed to an **Exported Build**, made with a debug or a release template.
- **Result:** What an asynchronous call gives: whether it worked, and its value or its error (GD-012).
- **Script Error, Pushed Error, Engine Error:** An error GDScript raises, one the project raises with `push_error`, and one the engine's own code reports.
- **Example:** One case of a rule both SDKs must apply alike, written once by the TypeScript code and run against both (GD-100).

## 5. Primary User Journeys
### 5.1 Integrate
1. The developer installs the addon from Godot's asset store, or copies `addons/inlet`, and enables it under Project Settings, Plugins.
2. Under Project Settings, Inlet, they enter the address of their Inlet, a publishable key, and the IDs of the databases they use. The version of the game is the one the project already has.
3. They export the game. Errors and unclean ends are reported, and with an analytics database, sessions. They have written no code.
4. For the databases of their test builds, they add the feature `debug` to the same settings.

### 5.2 A Game That Asks First
1. The project sets analytics to start disabled.
2. The first screen asks. On yes, the game calls `Inlet.analytics.set_enabled(true)`; on a later no, `set_enabled(false, true)`, which forgets.
3. Until yes, nothing about the player is written or sent. Crash reports go without an installation ID.

### 5.3 Tune a Level
1. The game reads `Inlet.config.get_number("boss_health", 300)` when the arena loads.
2. The team publishes 240 in Inlet for version 1.4 and above. Players get it at their next launch, or at once if the parameter is live.
3. A split gives half the players another value. Their events carry the variant without a line of code.

### 5.4 Hear From a Player
1. The pause menu has "Write to us". The game opens a conversation with the player's words and, if they tick it, a picture of the screen they were on.
2. The team answers from the inbox, beside the crashes and events of the same session.
3. The player finds the answer in the menu, with a mark on it, the next time they play.

### 5.5 Ask a Question
1. After the third level, the game opens a feedback session on a form published in Inlet and draws its pages with its own theme, for a gamepad.
2. The player answers without a network. The submission leaves when there is one, once.

## 6. Functional Requirements
### 6.1 Addon and Start
- **GD-001:** The SDK shall be an addon in one folder, `addons/inlet`, written in GDScript alone: no GDExtension, no native library, no C#, no dependency and no build step. It shall run on Godot 4.5 and every later 4.x release, in both the standard and the .NET editions, and in builds for Windows, macOS, Linux, Android, iOS and the web made with official templates, the web without threads included.
- **GD-002:** Enabling the plugin shall add the autoload `Inlet` before the others the project has, and the settings of section 9.1 with their defaults and descriptions. Disabling it shall remove the autoload and keep the settings. It shall change nothing else in the project by itself: where a setting of the engine would make reports better (GD-043), it says so and what it costs, once, in the editor's output, and the README says how.
- **GD-003:** The SDK shall be configured once, with a base URL, a publishable key and the application's version, optional build and optional ID, and each module shall name the database it targets (Foundations FD-011). This can be done in the Project Settings, read with their feature-tag overrides, or in code with `Inlet.setup(options)`, whose values win over the settings. The version is `application/config/version` unless another is given.
- **GD-004:** With `inlet/auto_start`, on by default, a module whose database ID is set shall start when the autoload is created, before any other autoload or scene, so that the crash module sees what goes wrong while they load. Without it, or for a module without an ID in the settings, `init(options)` of the module starts it. What a module does before the first frame shall wait in memory, so that hooks (GD-013) a project sets in the `_ready` of its own autoloads apply to all of it.
- **GD-005:** A secret key, an empty version, a missing base URL and a database ID with the wrong prefix shall each keep the module from starting, with one error in the console that says what is wrong. `init` then returns `false`. GDScript has no exceptions: what `inlet-sdk` throws at `init`, this SDK refuses. A call to a module that has not started shall do nothing, return what a disabled module returns, and warn once.
- **GD-006:** The SDK shall hold one client per module. A second `init` of a started module shall warn and return `true`, keeping the first one's options. `close()` stops a module, after which `init` may start it again.
- **GD-007:** A C# project shall be able to use every call through the autoload, with Godot's own types for every argument and result, and no parameter that only GDScript can build. The README shall show it. An exception of C# is captured when the engine logs it (GD-041).
- **GD-008:** `capture_error`, `capture_message` and `track` may be called from any thread. Every other call belongs on the main thread, and made elsewhere shall be refused with a warning rather than misbehave.
- **GD-009:** In an editor run, the crash and analytics modules shall start and send nothing, because a developer starts a game a hundred times a day and stops it by killing it: what they would send is said through `debug`. The config, feedback and support modules work. `inlet/send_from_editor` changes it. An editor run keeps its files apart from those of an exported build of the same project (section 9.4), so that neither changes the other's identity.

### 6.2 Conventions
- **GD-010:** Everything that exists in `inlet-sdk` shall have the same name here, in GDScript's spelling: `setUserId` is `set_user_id`, `onDrop` is the signal `dropped`. Section 9.2 lists the names that change for another reason. Reasons, statuses and codes are the same strings, and defaults the same values, unless this page says otherwise.
- **GD-011:** A dictionary whose shape the SDK or Inlet defines shall have keys in `snake_case` when it is given to the project, and be read the same way. Data that belongs to the project or to its team — params, context, tags, attributes, config values and answers' text — shall pass through untouched, keys included. A snapshot is read-only.
- **GD-012:** A call that waits for the network shall be a coroutine, to be used with `await`, that gives a **result**: `ok`, `value`, and `error` with `code` and `message`. It shall always finish, within its time limit, also when its module is closed or the game's scene has changed meanwhile.
- **GD-013:** What `inlet-sdk` tells through a callback, a signal shall tell, emitted on the main thread. What it asks through a callback — `before_send`, `redaction`, `get_user_token` — is a `Callable`. There is one `before_send` for each module that has one, synchronous, which may return the payload, a changed copy or `null`; the bounds are enforced again on what it returns. A callable that is no longer valid, or that returns something else, shall drop the payload with the reason `before_send` and say so: a filter that broke never lets through what it was there to stop.
- **GD-014:** Nothing the SDK does shall raise an error in the game. Its own warnings go to the console once each, its details to the signal `debug_message`, silent unless `inlet/debug` is on, and neither is ever captured as an error of the game (GD-045).

### 6.3 Identity and Consent
- **GD-020:** The modules shall share the one identity of Foundations FD-016, with its rules on when each ID is made, attached, written and forgotten. The user ID is set for every module at once with `Inlet.set_user_id(id)`, and cleared with an empty string or `null`. `Inlet.reset()` is the sign-out: it clears the user ID and starts a session (UX Analytics AN-226).
- **GD-021:** A session shall begin at every process start. On the web, a load of the game is a process start: two tabs of one game are two sessions, because Godot gives a page no lock and no storage it can share with another at the same moment.
- **GD-022:** Playing is activity. Besides the activity of FD-016, the session shall be extended by the player's input, noticed at most once a minute, so that two hours in one level are one session. Only the time is kept, in memory: which key, button or place was pressed is not read.
- **GD-023:** The SDK shall never read `OS.get_unique_id`, the model of the device, the names of its processor and graphics card, its accounts, its network addresses or an advertising identifier. Every ID is random, from the engine's cryptographic generator.
- **GD-024:** Without an enabled analytics module, nothing of the identity shall be written to the device, apart from the installation ID of the config module, which `installation_id: false` prevents (Remote Config RC-119). While analytics is disabled, its opt-out choice is the only thing it writes. `set_enabled(false, true)` forgets, as AN-225 says, for every module.
- **GD-025:** Where `user://` does not last, as in a private window or in a page inside another site's frame, the SDK shall keep everything in memory, say so through `debug_message`, and mark its events `ephemeral`.

### 6.4 Transport and Storage
- **GD-030:** One transport shall serve every module under Foundations FD-012, with its sizes of batch and queue, its pause for a `429`, its waits between tries and its end once the server has answered. It shall go on while the game is paused, and count time with the system's clock, whatever `Engine.time_scale` is.
- **GD-031:** No redirect shall be followed, since the next address would receive the proofs of Customer Support. One is reported as `network`, with a message that says that the base URL is not the final one. In a browser, which follows them by itself, the message is not possible.
- **GD-032:** What waits shall be kept under `user://`, in the files of section 9.4. A crash report is written before anything else is done with it; events at most a second after they are tracked; and everything when the game is paused by the system, loses its window or leaves. A file shall be written beside the one it replaces and then renamed over it, so that a game killed at that moment keeps the one before. One that cannot be read is set aside, never an error, and never the reason that a game does not start.
- **GD-033:** When the system moves the game to the background, the SDK shall write what waits and send what it can for three seconds, since iOS ends a game that takes five.
- **GD-034:** On the web, where a hidden page stops the game's loop, the SDK shall learn from the page that it is hidden or closed, write what waits, and send up to 60 KiB of events and crash reports with requests that outlive the page (UX Analytics AN-232). Where the export's template leaves out the browser bridge, they wait for the next start, and `debug_message` says so.
- **GD-035:** Leaving the game shall not wait for the network. `await Inlet.flush(seconds)` is for a game that chooses to wait, before it calls `quit`.
- **GD-036:** The first request of a run shall read `/v1/health`. A module whose capability the deployment does not list keeps what waits, says so through `debug_message`, and asks again as its `inlet-sdk` counterpart does (AN-241, RC-121, SU-168).

### 6.5 Crash
**What is captured**
- **GD-040:** The module shall offer `init`, `capture_error`, `capture_message`, `capture_report`, `set_tag`, `set_tags`, `set_enabled`, `flush` and `close`, and the signals `sent` and `dropped`. `capture_error(type, message, options)` stands for `captureException`: GDScript has no exception to pass, so it takes a name and a message, and the call stack of where it is called.
- **GD-041:** Unless told otherwise, it shall capture by itself, through the engine's logger: script errors, shader errors, errors the project pushes with `push_error`, and exceptions of C# that nothing caught. Warnings are never captured. Engine errors are captured only with `inlet/crash/engine_errors`, off by default: a game in good health logs many, and they would use up the five reports an hour that its own errors need (CR-099).
- **GD-042:** Each shall become an envelope of kind `exception` with the type `ScriptError`, `ShaderError`, `PushedError` or `EngineError`, or the name of the C# exception; `handled` true, because the game goes on after it, as React Native's errors that an application survives (CR-120); and the frames of GD-043. It therefore does not end a session as crashed. A project for which it does — or a web build, which has no other measure (GD-047) — sets `inlet/crash/script_errors_as_crashes`, which sends `handled` false and flags the session (CR-119).
- **GD-043:** The frames shall be those of the engine's backtrace for the language that failed, without the SDK's own, and otherwise the one place the logger names. A file under `res://` is in-app, named by its path there; one under `res://addons/` or outside `res://` is `<external>` and keeps its function (CR-093). `app_roots` changes it. In a release export Godot keeps no call stack unless `debug/settings/gdscript/always_track_call_stacks` is on: without it a report has its one frame, still groups by it, and the README says what the setting brings and costs.
- **GD-044:** Messages shall go through a redaction policy before they are sent, with the four of `inlet-sdk` under the names of section 9.2 (CR-094, CR-113, CR-117). The default knows the shapes of GDScript's and the engine's own messages, and keeps a name quoted in one only when it is written like an identifier: `Invalid access to property or key 'speed'` stays, and a key that is a sentence, an address or a path becomes `<str>`, since a dictionary's key may be what a player typed. What a project pushes itself is `<redacted>` by default, as in `inlet-sdk`, and the README says so where it is read first.
- **GD-045:** An error repeated at every frame shall cost the game nothing it can feel. The logger's own call, which comes from any thread, only copies the error into a list of at most 64, and one from a place already seen in the last minute only counts. Everything else happens at the next frame, for at most five errors. Limits of the client (CR-099) apply after. The SDK never logs from there, and an error that its own code or its requests cause is not captured.

**The end of a run**
- **GD-046:** In an exported build other than for the web, the module shall report a run that ended without leaving, as kind `unclean-exit` with how long it had lasted (CR-116): with the reason `engine-crash` when the engine's crash handler had the time to say so, which it does on desktop, and `unclean-exit` otherwise. It is **on** by default, unlike in Electron, because nothing else in Godot sees the engine die. `inlet/crash/unclean_exit` turns it off. The watch is lifted while the system keeps a mobile game in the background, where ending it is ordinary, and starts again when it returns. What the file holds of the identity follows CR-119.
- **GD-047:** `app_started` shall say `crashReporting` true only when the crash module is enabled and can tell a crashed session: with GD-046, or with `script_errors_as_crashes`. A web build without the latter therefore reads "not measured" rather than wrongly crash-free.
- **GD-048:** An envelope shall carry the platform `other`, the runtime `godot` with its version, the operating system with its version and architecture (section 9.3), and the release. Nothing below is ever added by itself: the engine's log, printed lines, the values of variables, node names and paths, the scene, the command line, environment variables and paths outside `res://`.

### 6.6 Analytics
- **GD-050:** The module shall offer `init`, `track`, `screen`, `set_attribution`, `set_experiment`, `set_enabled`, `get_installation_id`, `get_session_id`, `flush` and `close`, and the signal `dropped`, with the options of AN-221. It has the device mode alone.
- **GD-051:** A param shall be a boolean, a whole or decimal number, a `String` or a `StringName`. Any other type, a `Vector2` or an object, shall be left out and named through `debug_message`, never turned into text by itself; so shall a number that is not finite.
- **GD-052:** The standard events, their order and their params are those of AN-228 and AN-229. `launch` is the start of the process, `resume` the first activity after the session expired, `reset` a sign-out. No scene is sent by itself: `screen(name)` says what the player sees, which is seldom one scene.
- **GD-053:** The context of an event shall be derived as section 9.3 says, by the code that serves every module.
- **GD-054:** Events shall leave every ten seconds, when fifty wait, when the game goes to the background or loses its window, and on `flush`. `track` returns at once.
- **GD-055:** A dedicated server, an export with the feature `dedicated_server`, is nobody's device. There the analytics module shall not start by itself, and says why; crash and config work. Starting it from code is allowed, for a server that is counted as an installation on purpose.

### 6.7 Config
- **GD-060:** The module shall offer `init`, `ready`, `get_value`, `get_bool`, `get_int`, `get_number`, `get_string`, `get_json`, `get_all`, `get_details`, `get_experiments`, `activate`, `refresh`, `set_attributes`, `set_installation_id_enabled`, `get_installation_id` and `close`, and the signals `updated` and `failed`, with RC-111 to RC-129. `get_value` stands for `get`, which every Godot object already has.
- **GD-061:** The in-app defaults shall be a dictionary, or the path of a JSON file in the project, such as the one the Integrate tab downloads as "Defaults", so that they need no typing and go with the export.
- **GD-062:** JSON has one kind of number and Godot two. `get_value` shall return a whole number when the default is one and the value is whole; `get_int` shall take a remote value that is whole, and otherwise report `type-mismatch`; `get_number` always gives a decimal.
- **GD-063:** A launch shall be a process start, and on Android and iOS also a return after thirty minutes in the background (RC-114). Later answers wait for the next launch or for `activate()`, and live parameters apply at once, with `updated(activated, staged)`. The README shall say where a game activates: between two levels, not during one.
- **GD-064:** Reading before `ready` costs what RC-114 says: the first answer then waits for the next launch. The README shall show a loading screen that awaits `ready(1.5)`.

### 6.8 Feedback
- **GD-070:** The module shall offer `init`, `get_form`, `create_session`, `flush` and `close`. `create_session` gives an `InletFeedbackSession`, the controller of FR-193 to FR-200, with the signal `changed`, `get_snapshot`, `set_answer`, `next`, `back`, `validate_page`, `add_screenshot`, `remove_screenshot`, `submit` and `abandon`. The answers have the shapes of `inlet-sdk` in the spelling of GD-011: `{"option_id": "op_…"}`.
- **GD-071:** `add_screenshot` shall take an `Image`, a texture, the bytes of an encoded image, or the path of one. An `Image` is encoded to a type the question accepts, and made smaller until it fits the question's limit; bytes and files are checked and sent as they are.
- **GD-072:** `await Inlet.take_screenshot()` shall give an `Image` of what the game shows, once the frame is drawn, with the nodes named in its argument hidden meanwhile, such as the menu that asked for it. The SDK shall never call it by itself nor send its image: the project shows it to the player and passes it on.
- **GD-073:** Godot does not tell how much of a request has been sent. The `progress` of an upload shall be 0 until it is done, and 1 then, and the README shall advise an indicator without a measure.

### 6.9 Support
- **GD-080:** The module shall offer `init`, `open_conversation`, `conversation`, `get_snapshot`, `refresh`, `set_attributes`, `forget`, `flush` and `close`, and the signals `changed` and `failed`. An `InletConversation` offers `changed`, `get_snapshot`, `send`, `discard`, `add_image`, `remove_image`, `load_image`, `mark_read`, `rate` and `release`. Connecting to its `changed` signal does not make a conversation shown, since a signal does not tell who listens: `show()` and `release()` do, and a conversation given a node with `show(node)` is released when that node leaves the scene.
- **GD-081:** `get_user_token` shall be a callable that the module awaits, which asks the game's own backend (Foundations FD-036). SU-164 holds, its limit on repeated tries included. A game without a backend leaves it out, and its players are known by the secret of their device.
- **GD-082:** The secret of the device shall be kept as SU-165 says, in a file that its user alone can read where the system knows such a thing. On the web it is with the page's other data, and goes when the player clears it, which the README says.
- **GD-083:** `load_image` shall give an `ImageTexture` for an image, and the bytes of any other file, which the README says never to open by itself (SU-162).
- **GD-084:** The text of a reply comes as plain text and as Markdown. `InletText.to_bbcode(markdown)` shall turn the second into what a `RichTextLabel` reads, for the marks a reply may have, with every bracket the text itself holds made harmless, so that nobody's words can become an image, a link of another kind or an effect. The README shall say to show anything a person wrote in a `Label`, or through this.
- **GD-085:** The interval of SU-167 shall be kept while the game's window can be seen, and stop while it is minimised or in the background. A game that is paused by its own menu goes on asking.

### 6.10 Documentation and Demo
- **GD-090:** The repository shall have a demo project, not part of the addon, that runs against any Inlet: a consent screen, a feedback form for every question type, a support screen with a conversation and its images, a config value that changes, buttons that raise each kind of error, and a view of what the SDK would send. Its scenes use the default theme and work with a keyboard, a gamepad and touch, and may be copied.
- **GD-091:** The addon shall have a README of the same order as that of `inlet-sdk`: install, the five modules, what is sent, delivery, options and errors for each, then the web, mobile, C#, and the table of what differs. Every snippet in it shall be run by a test.
- **GD-092:** It shall list what a game must declare for what the SDK sends, module by module, in the words of the App Store's privacy details, of Godot's iOS export options and of Google Play's data safety form, and say that a game which changes nothing collects no data used to track, and that the declaration is the publisher's.
- **GD-093:** Wherever the interface shows a snippet for each runtime, there shall be one for Godot (section 8). `docs/USING-INLET.md` shall say where a Godot project begins.

### 6.11 Conformance and Versions
- **GD-100:** The rules that `inlet-sdk` takes from `@inlet/shared` — the envelope's bounds, the normalised message and fingerprint, event names and params, the user IDs taken for absent, the answers' validation, the types of config values, the redaction policies — cannot be imported here and shall be written again. The repository shall hold examples of each, written by the TypeScript code, that continuous integration runs against both, and shall fail when the examples no longer match the code that wrote them. A change of a shared rule is therefore made in both SDKs, or in neither.
- **GD-101:** Lengths shall be counted as the server counts them, in UTF-16 units, and no character cut in two.
- **GD-102:** The whole suite shall run on Linux without a display on the latest patch of every Godot minor from 4.5 on, against a real Inlet, and a web export of the demo in a browser, across origins. What only a device can show — going to the background, an engine crash, a release build on Android and on iOS — shall be on a checklist that is run before each release and kept with its results.
- **GD-103:** `inlet-godot` shall have its own version, sent as the SDK's, and its own changelog. It may stop supporting a Godot minor in a minor version of its own, no sooner than a year after Godot's last fix of it.
- **GD-104:** A release shall be one ZIP with `addons/inlet`, its licence and its README, attached to a GitHub release and offered to Godot's asset store. Both are the product owner's to publish.
- **GD-105:** From Release 16 on, a capability that adds or changes a client module shall say what it is in both SDKs, and ship both, or say in its PRD why not (Foundations FD-010). In-App Messages is the first: whichever of Releases 14 and 16 is built second adds `Inlet.inapp`.

## 7. API Contract Direction
No route, field, header, status or permission changes. The modules call the client routes of each capability with the publishable key: health; crash ingest; analytics ingest; the config fetch; the published form, the intents, their attachments and their finalization; and the client routes of a support database, with its two proof headers. The rows of each capability's credential matrix that name a publishable key are the only ones this SDK uses.

A web build runs on the game's own origin, or on that of a store that hosts it, and uses the cross-origin rule of Foundations FD-015 unchanged. An export with threads needs a page isolated from others, which allows these requests, since they answer any origin.

The SDK names itself `inlet-godot` in the field where `inlet-sdk` names itself.

## 8. User Interface
### 8.1 Inlet
- **Integrate**, where it shows a snippet per runtime, gains Godot, with the settings to fill in, then the lines of code. For config, "Defaults" is the file GD-061 reads.
- A crash report, an event and a conversation show the runtime `godot` and its version where they show one today. The crash page's list of platforms is unchanged.

### 8.2 The Godot Editor
- **Project Settings, Inlet:** the settings of section 9.1, each with a description. No secret is ever asked for there, since a project's settings are in its repository and in every build.
- **Output:** what is missing or refused, once, in one sentence that says what to do.

## 9. Data Contracts
### 9.1 Settings
Under `inlet/`. Each may be overridden for a feature tag. `setup` and `init` take the same names, without their folder.

| Setting | Default | |
| --- | --- | --- |
| `base_url`, `publishable_key` | empty | Required |
| `app/version`, `app/build`, `app/id` | the project's version, empty, empty | |
| `auto_start` | on | GD-004 |
| `send_from_editor` | off | GD-009 |
| `debug` | off | Prints `debug_message` |
| `identity` | on | Off: no ID with crash reports, submissions and messages (FD-016) |
| `crash/database_id`, `crash/enabled` | empty, on | |
| `crash/engine_errors`, `crash/script_errors_as_crashes` | off, off | GD-041, GD-042 |
| `crash/unclean_exit` | on | GD-046 |
| `analytics/database_id` | empty | |
| `analytics/enabled` | on | Off: for a game that asks first |
| `analytics/session_timeout_minutes` | 30 | 1 to 240 |
| `config/database_id` | empty | |
| `config/defaults_file` | empty | GD-061 |
| `config/installation_id` | on | RC-119 |
| `config/activation` | `launch` | Or `immediate` |
| `feedback/database_id` | empty | |
| `support/database_id` | empty | |

What can only be code — `before_send`, `redaction`, `get_user_token`, `attributes`, `client_context` — is a property of the module, or an option of `init`. The other options of `inlet-sdk` — sizes, intervals, time limits, `dedupe`, `sample_rate`, `standard_events` — are options of `init` with the same defaults.

### 9.2 Names That Change
| `inlet-sdk` | `inlet-godot` | Why |
| --- | --- | --- |
| One import per module and runtime | `Inlet.<module>` | One autoload |
| `crashDatabaseId`, `feedbackDatabaseId`, `analyticsDatabaseId`, `databaseId` | `database_id` | One word for one thing |
| `release` (crash) | the version of `setup` | One version for every module |
| `setUser`, `setUserId` on each module; analytics' `reset` | `Inlet.set_user_id`, `Inlet.reset` | They set the same thing |
| `captureException(error)` | `capture_error(type, message, options)` | No exceptions |
| `config.get` | `get_value` | `Object.get` exists |
| — | `get_int` | Two kinds of number |
| `subscribe`, `onUpdate`, `onDrop`, `onSent`, `onError`, `debug` | signals `changed`, `updated`, `dropped`, `sent`, `failed`, `debug_message` | Godot's way |
| `beforeSendSync`, `beforeSend` | `before_send` | One path (GD-013) |
| `defaultRedaction`, `redactPatterns`, `redactExcept`, `keepMessages` | `InletRedaction.by_shape`, `.by_pattern`, `.except`, `.keep` | |
| Subscribing to a conversation | `show()` | GD-080 |
| `Blob`, `File`, `{uri}` | `Image`, `Texture2D`, bytes, path | |
| `store`, `persistenceDir`, `fetch`, `random` | — | The engine has them |
| `setEnabled(false, {forget: true})`, `{dropQueue: true}` | `set_enabled(false, true)` | |

### 9.3 Context
| Field | Value |
| --- | --- |
| Platform, for analytics, config and support | `windows`, `macos`, `linux`, `android`, `ios`, `web`; `other` for anything else |
| Platform, for crash | `other` |
| Operating system | The name Godot gives. On the web, that of the browser's host, from the engine's feature tags |
| Its version | What a person reads: `15.1`, `11`, `10.0.26100`. Never Android's build number, which tells devices apart. On Linux, the kernel's, as the Node entry of `inlet-sdk` sends. Absent on the web, and wherever it is not known |
| Architecture, for crash | The engine's |
| Runtime | `godot`, `4.8.0` |
| Locale | The system's, as a BCP 47 tag: `fr_CA` is sent as `fr-CA`, without what follows `@` |
| Application | Version, build, ID |
| `sdk` | `inlet-godot` and its version |

### 9.4 Files
Under `user://inlet/`, or `user://inlet-editor/` for an editor run: the installation ID, the opt-out, the analytics state and the crash flags, under the names `inlet-sdk` gives them on disk; one file for each queued crash report and submission; one for the queue of events; one per config database for its answers; the watch of GD-046; and `support/` for the device's secret and the messages that wait. Bounds are those of FD-012, and at most 5 MB in all: past it, the oldest events go first, then the oldest crash reports. Screenshots and images are never written.

### 9.5 Budgets
On the slowest device of the checklist (GD-102), in a release export:

| What | Budget |
| --- | --- |
| A frame in which nothing happens | 0.02 ms, and no allocation |
| `track`, `capture_message`, a config read | 0.2 ms, 0.5 ms, 0.01 ms |
| The logger's call for a repeated error | 0.02 ms |
| Any one frame of the SDK's work, a flush of 50 events included | 2 ms |
| Start, with files of 1 MB waiting | 30 ms |
| The addon in an export | 300 KB |

## 10. Key Business Rules
- What `inlet-sdk` promises about consent, content and delivery, `inlet-godot` promises.
- The game never waits for Inlet, and never fails because of it.
- An editor run is not a player.
- An error the game survives is not a crash, unless the project says so.
- Nothing that tells one device from another is read; every ID is random and can be forgotten.
- No picture leaves that the player was not shown.
- A shared rule has one set of examples.

## 11. Non-Functional Requirements
- **Security:** HTTPS is checked with the engine's certificates and never relaxed. A base URL with `http` works, for a test on a local network, and warns in an exported build. The proofs of Customer Support are never written to a log, a signal or `debug_message`.
- **Privacy:** section 9.3 is the whole of what is sent without being asked, and a test compares every body the suite sends with it. The documentation says which modules need a player's consent in the European Union as `inlet-sdk` says it, and has a section for games played by children: analytics off, `config/installation_id` off, `identity` off.
- **Reliability:** a queue survives a killed process, a full disk, a clock that is wrong and a file that was cut short.
- **Compatibility:** a project that already has a class named `Inlet` learns it when it enables the plugin. Every global class of the addon begins with `Inlet`.
- **Accessibility:** the demo's scenes can be used without a mouse, with visible focus, and at twice the text size.
- **Maintenance:** the code follows Godot's style guide, is typed throughout, and gives no warning at the engine's strictest settings, since a project may treat warnings as errors.

## 12. Acceptance Criteria
**Start**
- In an empty project, with the addon enabled and three settings filled in, an exported build that calls a function on a null value appears as a group in Inlet, titled with the type and the function, and its analytics database counts one session. No code was written.
- The same project run from the editor sends no crash report and no event, and a config value arrives.
- With an `isk_` key, no module starts, no request is made, and the console says once that a secret key must never be in a game.
- With `inlet/crash/database_id.debug` set, a debug export reports to that database and a release export to the other.
- An error in the `_ready` of the project's first autoload is reported.

**Crash**
- One bug hit from the same place by `inlet-sdk` and by `inlet-godot`, given the same envelope, has the same fingerprint, for every example.
- A script error at each of 600 frames makes one report, and the game keeps its frame rate within the budget.
- Four threads that fail at once give four reports, and none is lost or cut.
- `{"alice@example.com": 1}["bob@example.com"]` reports a message without an address. `player.speeed` reports the name `speeed`.
- A release export without the engine's call stacks gives one in-app frame with its line; with them, the whole stack.
- `print`, a password in a variable and the name of the player's home folder are in no body that is sent.
- A desktop build that is killed is reported at its next start as `unclean-exit`; one that crashes, as `engine-crash`; one that is closed, quits, or restarts itself, not at all. A phone that ends the game in the background reports nothing.
- With an unclean end, the session counts as crashed once, in the version that was running.

**Identity and consent**
- With analytics starting disabled, no file with an ID exists after an hour of play, apart from the config module's, and none with `config/installation_id` off.
- After `set_enabled(false, true)`, no file, no queued event, no queued report and no queued submission has the installation ID, and the next yes makes another.
- Two hours of play with one event at each end are one session. A game left on its menu for forty minutes and then played has two.
- In a private window, events arrive marked `ephemeral`, and the game starts normally.

**Delivery**
- Two hundred events tracked without a network, the process killed, and the network back at the next start: two hundred events arrive, once each.
- While the game is paused, and with `Engine.time_scale` at 0, a queue leaves.
- A `429` with `Retry-After: 30` on analytics stops analytics for thirty seconds, and a crash report leaves meanwhile.
- A tab closed a second after an event was tracked loses nothing that fits in 60 KiB.
- A base URL that redirects is named in the console, and no header went to the second address.

**Config, feedback and support**
- The journeys of RC, FR and SU acceptance that concern a device pass with this SDK against a real server: activation at the next launch, a live parameter, a change of user, an expired intent, a submission whose answer was lost, a conversation written before signing in and found after.
- `get_value("lives")` with the default `3` gives a whole number for the remote value 5, and 3 with `type-mismatch` for 5.5.
- A picture of 12 MB is made to fit a question that takes 2 MB. A file of 12 MB is refused before a request.
- A reply that contains `[img]https://…[/img]` and `[url=…]` is shown as those characters.
- A conversation shown by a scene stops being asked for when the scene is left without `release()`.

**Conformance**
- Changing a bound in `@inlet/shared` without the examples, or the examples without the Godot code, fails continuous integration.
- The suite passes on Godot 4.5, 4.6, 4.7 and 4.8, and the demo works in Chrome, Firefox and Safari from another origin than Inlet's.

## 13. Risks and Mitigations
- **Two SDKs drift apart.** Examples from one source (GD-100), the rule of GD-105, and one place for the differences (Appendix B).
- **The engine changes under the addon.** Godot releases twice or three times a year. The suite runs on each minor, and on the next one's previews, whose failures warn and do not block.
- **Facts that the documentation does not settle.** Section 14 lists them. They are tried on real engines before anything is built on them, and each has what the requirement becomes if the answer is no.
- **A capture that harms the game it watches.** It runs in the engine's logger, on any thread, when something is already wrong. GD-045 keeps it to a copy, and a test floods it from several threads.
- **Unclean ends that are not crashes:** a power cut, a task manager, a store's client that stops the game. They are counted, as in every such tool. The report says how long the run had lasted, and the module can be told not to.
- **A key in a public build.** It is publishable, made for this, and cannot read (FD-011). The address of the Inlet is public with it, and the limits of FD-030 hold.
- **Web builds inside a store's page** may have no lasting storage. The SDK then counts them as such rather than as new installations each day.
- **Work for one more platform with each feature.** Accepted by the product owner with this request. GD-105 makes each PRD say what it costs.

## 14. Decisions
**Confirmed with the product owner**
- An SDK for Godot with every client-side feature of Inlet, consistent with the JavaScript one. It is built after stage D of Customer Support is merged.

**Decided in this PRD, to be confirmed with it**
- *GDScript, not a native extension.* An extension would share code with nothing, need a binary for each platform, processor and threading mode, and on the web a page isolated from others, which stores that host games do not all offer. The price is that an engine crash has no stack trace (GD-046).
- *Godot 4.5 as the oldest.* It is the first whose scripts can receive errors. It is what Sentry, GameAnalytics and horizOn ask for. Godot itself supports 4.7 and 4.8 fully today and 4.6 in part.
- *One autoload and settings, not five imports.* A Godot project expects to fill in a form and to find one name. Modules without a database ID do nothing.
- *No interface, as in `inlet-sdk`.* Sentry ships a form. A game's interface is its own more than any other application's. The demo's scenes are for copying.
- *A script error is not a crash.* The game goes on. Counting them would make crash-free sessions a measure of logged errors. A project may decide otherwise with one setting.
- *Unclean ends are reported by default,* which Electron's adapter leaves off, because there the operating system's notices do that work and here nothing does.
- *Nothing from the editor.* Developers' runs are most of a young game's runs, and end by being killed.
- *Engine errors are off,* although Sentry captures them, because of the five reports an hour.
- *Playing extends a session,* since a game is used for hours without an event that anybody would think of tracking.
- *No automatic screens.* Scene names are an internal matter, change with a refactoring, and are seldom what the player sees.
- *Redirects are not followed.*
- *Its own package and version,* in this repository, so that a shared rule and its two implementations change in one commit.

**To try on real engines before building** — what the documentation leaves open, and what is done otherwise

| Question | If the answer is no |
| --- | --- |
| Do loggers receive script errors, and pushed errors, in a release export? | Release builds report only what is captured by hand and unclean ends, and this page says so |
| Does the logger give the place of a script error in a release export without call stacks? | The plugin asks for the setting at its first run |
| What does `always_track_call_stacks` cost on a phone? | The README states the figure; above 5%, it advises against it |
| Is a C# exception that nothing caught logged as an error, with its frames? | C# is captured by hand |
| Do nodes receive the notice of an engine crash, with time to write? | Every such end is `unclean-exit` |
| Is a rename over an existing file safe when the process dies? | Two files take turns, the newer valid one being read |
| When is `user://` written to the browser's storage, and what do two tabs do to each other's files? | The queue goes to the browser's storage through the bridge |
| Can the bridge start a request that outlives the page? | What waits is sent at the next start |
| How does the engine write a whole number that was read as a decimal? | The SDK writes numbers itself |
| Does the engine's regular-expression library agree with JavaScript's on the nine patterns of the fingerprint? | They are written as a scanner |
| What do the version calls return on Android and iOS? | The version is left out where it is not one a person reads |

**Recommended defaults, adjustable in technical design**
- The figures of GD-033, GD-045, 9.4 and 9.5.

**Design notes for later releases**
- *An optional native companion* that reads engine crashes: a second addon for the desktop and phones, feeding `capture_report`. It would bring what only Sentry has today.
- *Typed C# classes* over the same autoload.
- *A crash of the web engine,* seen by the page, reported through the bridge.
- *The other engines.* The examples of GD-100 are what a third SDK would start from.

## 15. Release Plan
**Release 16 — Godot SDK.** The addon with its five modules, the examples both SDKs run, the demo project, the README and the store declarations, the snippets in the interface, and continuous integration on every supported Godot. *A game can report to its team as an application does.*

It needs what Releases 1 to 9 and 13 have, and nothing of 12, 14 and 15. It changes nothing on the server, so it works with any deployment that has the capability a module asks for. The Foundations page changes with it: FD-010, FD-012, FD-013, FD-016, and the list of releases.

## Appendix A — Landscape
Read in December 2026 on each product's own pages. "Not said" means that the pages read do not say.

| Product | What it covers | Built as | Oldest Godot | Platforms | By itself | Interface |
| --- | --- | --- | --- | --- | --- | --- |
| Sentry for Godot 2.6 | Crashes, errors, logs, sessions, feedback | Native extension, C# since 2.0 | 4.5 | Desktop, Android, iOS, web | Native crashes, script, shader and engine errors, sessions, the log file, hardware | A feedback form, a crash dialog on desktop |
| GameAnalytics | Analytics, remote configuration, tests | Native extension | 4.5 | Desktop, Android, iOS, web | Not said | None |
| Talo | Events, saves, leaderboards, channels, live configuration, feedback | Not said; MIT, can be self-hosted | Not said | Not said | Nothing said | Samples |
| horizOn | Accounts, saves, leaderboards, configuration, news, feedback, crash reports | GDScript, MIT | 4.5 | Not said | Not said | Samples |
| **`inlet-godot`** | Crashes, analytics, configuration, feedback, support | GDScript, MIT, self-hosted | 4.5 | Desktop, Android, iOS, web | Script errors, unclean ends, sessions | None; scenes to copy |

What the research changed in this PRD:
- Sentry captures through the engine's logger, which confirms the way. It limits errors per frame and per place, which GD-045 follows, and captures engine errors, which GD-041 does not by default.
- Sentry attaches the log file and turns printed lines into breadcrumbs by default. Inlet's rule is the opposite, and GD-048 says it.
- Its settings live in the Project Settings and it starts before the first scene. So does this one, without a native library, at the cost of what goes wrong before the first autoload.
- Whether Sentry runs in the editor by default is said differently on two of its pages. GD-009 is one sentence for that reason.
- None of the four offers a conversation with the team, and only Sentry says what happens without a network.
- The asset store of Godot, successor to its library and in beta, asks for `addons/<name>`, a licence in the package, a picture, and that content made with AI be disclosed. GD-104 leaves that declaration to the owner.

## Appendix B — What Differs From `inlet-sdk`, and Why
| Subject | `inlet-sdk` | `inlet-godot` | Requirement |
| --- | --- | --- | --- |
| Runs started by a developer | Reported as any other | Crash and analytics send nothing | GD-009 |
| Wrong configuration | Throws at `init` | Refuses, says so, does nothing | GD-005 |
| An uncaught error | A crash of its session in Node, Electron and browsers | An error, not a crash, unless set | GD-042 |
| The end of a run | Off, Electron only | On, everywhere but the web | GD-046 |
| Crash-free sessions on the web | Measured | Only with `script_errors_as_crashes` | GD-047 |
| Session in a browser | Shared by the tabs, continued by a new page | One for each load | GD-021 |
| Activity | Events, captures, submissions, return | And the player's input | GD-022 |
| Runs on behalf of others | Server mode in Node | None | GD-055 |
| Filters | Two for crash, one of them asynchronous | One, synchronous | GD-013 |
| Progress of an upload | 0 to 1 | 0, then 1 | GD-073 |
| Redirects | Followed | Refused | GD-031 |
| What a reply may contain | Markdown, for the application | And a safe conversion for Godot's text | GD-084 |
| Shared rules | Bundled from the server's code | Written again, held by examples | GD-100 |
