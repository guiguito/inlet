# Inlet — Godot SDK PRD

## Document Status
**Status:** Built, not published. Release 16 (section 15). What only a device can show is still to be tried (`docs/godot-release-checklist.md`).
**Product:** Inlet — `inlet-godot`, the client SDK for games and applications made with Godot
**Language:** English
**Foundations:** Keys, the SDK's packaging and transport (FD-010 to FD-014), the cross-origin routes (FD-015), the shared SDK identity (FD-016), the proof of who a person is (FD-036), deployment and brand are on the Foundations PRD and are not repeated here.
**Capabilities:** What each module does is specified in the PRD of its capability: Crash Reports 6 (CR-090 to CR-120), UX Analytics 6 (AN-220 to AN-242), Remote Config 6.12 (RC-110 to RC-129), Feedback Collection 25 (FR-190 to FR-211) and Customer Support 6.13 (SU-160 to SU-169). This page says how those requirements read in Godot, and where they differ. Where it says nothing, they hold.
**Sources:** the product owner's request of December 28, 2026 (section 14), `inlet-sdk` 0.6.0 and its README, the documentation of Godot 4.8, the competitor research in Appendix A, and the Inlet codebase and PRDs.
**Notion page:** https://app.notion.com/p/444d33dfffca812e8ea7d3ef65f16e53
**Repository mirror:** `docs/prd/godot-sdk.md`
**Last revised:** December 29, 2026

> **Positioning in one line.** What `inlet-sdk` gives a JavaScript application, in the words and the habits of a Godot project: one addon, one autoload, five modules, no native code. It is not a game backend: no accounts, leaderboards, saves or multiplayer.

## 1. Summary
A game is an application that reports to its team less than any other: it runs on machines the team never sees, often without a network, in an engine that says nothing when a released game goes wrong. Inlet already collects crashes, usage, feedback and support messages, and delivers remote configuration, but its one SDK is written in TypeScript and a Godot project cannot use it.

`inlet-godot` is a second SDK, written in GDScript, with the five modules a client has today: **crash**, **analytics**, **config**, **feedback** and **support**. It is copied into `addons/inlet`, adds one autoload named `Inlet`, and is set up from the Project Settings or from code. It calls the routes `inlet-sdk` calls, with the same publishable key, sends the same envelopes, keeps the same promises about consent and content, and has the same names for the same things.

Nothing changes on the server. No route, field, role, key or notification is added, and a deployment that serves `inlet-sdk` today serves `inlet-godot`.

## 2. Problem
- **A released game goes wrong in silence.** Godot's release templates leave out the checks that make a script error known: a call on nothing does nothing, and the player sees a door that no longer opens, or it ends the game. What the engine does report — a node that is not there, a file that did not load — and what the game says itself stay in a log on the player's disk. When the engine dies, not even that is written.
- **Every client rule of Inlet would be written again by hand.** The HTTP API is open to a Godot project, but a queue that survives a closed game, a fingerprint equal to the server's, the consent rules, an answer that is retried without being stored twice and a conversation that finds its person again are what `inlet-sdk` is for. Few game teams would write them, and each would get some of them wrong. No addon can report what the engine leaves out, but one can send what it does say, with the line of the game that caused it.
- **What exists asks for several vendors.** Sentry has the best crash reporting for Godot and neither analytics nor configuration. The game backends have analytics and live configuration, and their crash reporting, when they have any, is a log line. None lets a player write to the team and read the answer (Appendix A).

## 3. Goals and Non-Goals
### 3.1 Goals
- Give a Godot project every client-side feature of Inlet, with the behaviour documented for `inlet-sdk`.
- Go from an empty project to a first crash report, session and config value in ten minutes, without writing code for the first two.
- Say plainly what a released game cannot report, and how to get it from test builds (GD-041).
- Work wherever Godot exports with its official templates, the web included, from one addon and without a native library.
- Never stop, slow or crash the game: no error of the SDK reaches it, and its cost per frame has a budget that is measured (section 9.5).
- Keep the two SDKs from drifting: the rules they share are checked by the same examples, in the same continuous integration.
- Let somebody who knows one SDK use the other without reading twice: same modules, same words, same reasons, same defaults, and a table of what differs.

### 3.2 Non-Goals
- Player accounts, leaderboards, saves, matchmaking, chat between players, purchases and advertising.
- Drawing an interface. As in `inlet-sdk`, no module draws. The demo project holds scenes to copy (GD-090).
- Reading native crashes: minidumps, symbols, stack traces of the engine's C++ or of another extension. The SDK says that a run ended without leaving, not where (GD-046).
- Script errors of a release export. The engine does not raise them there (GD-041).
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
- **Editor Run:** The game run by the editor's own program, known by the feature `editor`. Everything else is an **Exported Build**: a **Release Export**, or a **Debug Export**, which is also what the editor's one-click deployment puts on a phone or in a browser.
- **Result:** What an asynchronous call gives: whether it worked, and its value or its error (GD-012).
- **Script Error, Pushed Error, Engine Error:** An error GDScript raises, in editor runs and debug exports alone; one the project raises with `push_error`; and one the engine's own code reports, such as a node that is not found.
- **Example:** One case of a rule both SDKs must apply alike, written once by the TypeScript code and run against both (GD-100).

## 5. Primary User Journeys
### 5.1 Integrate
1. The developer installs the addon from Godot's asset store, or copies `addons/inlet`, and enables it under Project Settings, Plugins.
2. Under Project Settings, Inlet, they enter the address of their Inlet, a publishable key, and the IDs of the databases they use, and give the project a version if it has none. The plugin asks whether to keep call stacks in release builds, and they accept.
3. They export the game. Errors and unclean ends are reported, and with an analytics database, sessions. They have written no code, unless their players must agree first (5.2).
4. Their testers get a debug export, which also reports script errors. With the feature `debug` on the same settings, it reports to databases of its own.

### 5.2 A Game That Asks First
1. The project starts analytics disabled and the config module without an installation ID, by two settings.
2. The first screen asks, and the game keeps the answer with its own settings. On yes, and at every later start, it calls `Inlet.analytics.set_enabled(true)` and `Inlet.config.set_installation_id_enabled(true)`. On a later no, `set_enabled(false, true)`, which forgets, and `set_installation_id_enabled(false)`.
3. Until yes, no installation ID exists and no event is sent. Config values arrive, without a stable share of a percentage. A crash report carries a session ID that lasts as long as the run, unless `crash/identity` is off.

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
2. The connection drops after they press Send, before the answer comes. The submission is sent again later, and stored once, also if they close the game.

## 6. Functional Requirements
### 6.1 Addon and Start
- **GD-001:** The SDK shall be an addon in one folder, `addons/inlet`, written in GDScript alone: no GDExtension, no native library, no C#, no dependency and no build step. It shall run on Godot 4.5 and every later 4.x release, in both the standard and the .NET editions, and in builds for Windows, macOS, Linux, Android, iOS and the web made with official templates, the web without threads included. The .NET edition has no web export of its own.
- **GD-002:** Enabling the plugin shall add the autoload `Inlet` before the others the project has, or say how to move it there where the editor does not let it, and the settings of section 9.1 with their defaults and descriptions. A plugin that was enabled by hand, in the project's file, adds the autoload when the editor opens. Disabling it shall remove the autoload and keep the settings. It shall change nothing else by itself. It shall ask once whether to turn on `debug/settings/gdscript/always_track_call_stacks`, with what it brings and costs, because without it the errors of a release export cannot be told apart (GD-043).
- **GD-003:** The SDK shall be configured once, with a base URL, a publishable key and the application's version, optional build and optional ID, and each module shall name the database it targets (Foundations FD-011). This can be done in the Project Settings, read with their feature-tag overrides, or in code with `Inlet.setup(options)`, whose values win over the settings. The version is `application/config/version` unless another is given.
- **GD-004:** With `inlet/auto_start`, on by default, a module whose database ID is set shall start when the autoload is created, before any other autoload or scene, so that the crash module sees what goes wrong while they load. Without it, or for a module without an ID in the settings, `init(options)` of the module starts it. What a module does before the first frame shall wait in memory and be written with that frame, so that hooks (GD-013) a project sets in the `_ready` of its own autoloads apply to all of it. A game whose engine dies while it loads is known by its unclean end alone.
- **GD-005:** A secret key, an empty version, a missing base URL and a database ID with the wrong prefix shall each keep the module from starting, with one error in the console that says what is wrong. `init` then returns `false`. GDScript has no exceptions: what `inlet-sdk` throws at `init`, this SDK refuses. A call to a module that has not started shall do nothing, return what a disabled module returns, and warn once.
- **GD-006:** The SDK shall hold one client per module. A second `init` of a started module shall warn and return `true`, keeping the first one's options. `close()` stops a module, after which `init` may start it again.
- **GD-007:** A C# project shall be able to use every call through the autoload, with Godot's own types for every argument and result, and no parameter that only GDScript can build. The README shall show it. An exception of C# is captured when the engine logs it (GD-041).
- **GD-008:** `capture_error`, `capture_message` and `track` may be called from any thread. Every other call belongs on the main thread, and made elsewhere shall be refused with a warning rather than misbehave.
- **GD-009:** A game run from the editor shall report as any other, so that a version under test can be tested whole, as with `inlet-sdk`. One thing is never reported there, the unclean end (GD-046): a developer stops a game by killing it, and each time would be a crash. The README shall show how a team keeps its own runs apart from players': a project of its own in Inlet, since there is no label of environment, whose key and database IDs are given to the settings with the feature `debug`, which editor runs and debug exports have. An editor run keeps its files apart from those of an exported build (section 9.4).

### 6.2 Conventions
- **GD-010:** Everything that exists in `inlet-sdk` shall have the same name here, in GDScript's spelling: `setUserId` is `set_user_id`, `onDrop` is the signal `dropped`. Section 9.2 lists the names that change for another reason. Reasons, statuses and codes are the same strings, and defaults the same values, unless this page says otherwise.
- **GD-011:** A dictionary whose shape the SDK or Inlet defines shall have keys in `snake_case` when it is given to the project, and be read the same way. Data that belongs to the project or to its team — params, context, tags, attributes, config values and answers' text — shall pass through untouched, keys included. A snapshot is read-only.
- **GD-012:** A call that waits for the network shall be a coroutine, to be used with `await`, and shall always finish, within its time limit, also when its module is closed or the game's scene has changed meanwhile. Each gives what its counterpart gives, in the form section 9.6 lists: a dictionary with the statuses of `inlet-sdk`, a boolean where `inlet-sdk` gives one, or nothing. What a project passes as a time is in seconds, as in the rest of Godot; the fields of an envelope, an answer or a snapshot keep the unit their name says.
- **GD-013:** What `inlet-sdk` tells through a callback, a signal shall tell, emitted on the main thread. What it asks through a callback — `before_send`, `redaction`, `get_user_token` — is a `Callable`. There is one `before_send` for each module that has one, synchronous, which may return the payload, a changed copy or `null`; the bounds are enforced again on what it returns. A `before_send` that is no longer valid, or returns something else, shall let nothing leave, with the reason or status its module has for it: a filter that broke never lets through what it was there to stop. In support, the player's message is then shown as `failed`, and not as if it had never been written. A `redaction` that breaks gives `<redacted>`, and a `get_user_token` that does, `token-unavailable`. An error raised inside a hook is never captured, or it would call the hook again. In a release export Godot does not tell a hook that failed half-way from one that ended well, and what it gave until then is used: the README says to build what one returns, and to return `null` first where in doubt.
- **GD-014:** Nothing the SDK does shall raise an error in the game. Its own warnings go to the console once each, its details to the signal `debug_message`, silent unless `inlet/debug` is on, and neither is ever captured as an error of the game (GD-045).

### 6.3 Identity and Consent
- **GD-020:** The modules shall share the one identity of Foundations FD-016, with its rules on when each ID is made, attached, written and forgotten. The user ID is set for every module at once with `Inlet.set_user_id(id)`, and cleared with an empty string or `null`. `Inlet.reset()` is the sign-out: it clears the user ID and starts a session (UX Analytics AN-226). `identity` is an option of the crash, feedback and support modules, as in `inlet-sdk`.
- **GD-021:** A session shall begin at every process start. On the web, a load of the game is a process start, and two tabs of one game are two sessions: a game is loaded and played, where a site is left and returned to with every link.
- **GD-022:** Playing is activity. Besides the activity of FD-016, the session shall be extended by the player's input to the game's window, whether or not a node has dealt with it, noticed at most once a minute, or twice in the session's timeout where that is shorter, so that two hours in one level are one session. The movement of an axis counts beyond half of its course, so that a worn stick keeps no session alive. An error that the crash module captures by itself is no activity, or a game left on its menu with a script that fails would never end its session. Only the time is kept, in memory: which key, button or place was pressed is not read.
- **GD-023:** The SDK shall never read `OS.get_unique_id`, the model of the device, the names of its processor and graphics card, its accounts, its network addresses or an advertising identifier. Every ID is random, from the engine's cryptographic generator.
- **GD-024:** Without an enabled analytics module, no identity shall be written to the device, apart from the installation ID of the config module, which `config/installation_id` off prevents (Remote Config RC-119), and what a queued report, submission or message carries. What tells whose the stored config answers are is a hash of the user ID, never the ID. While analytics is disabled, its opt-out choice is the only thing it writes. `set_enabled(false, true)` forgets, as AN-225 says, for every module; the config module makes a new installation ID at its next fetch unless it is told not to, as in `inlet-sdk`.
- **GD-025:** Where the device refuses to store, as a browser may in a page inside another site's frame, the SDK shall keep everything in memory, say so through `debug_message`, and mark its events `ephemeral`. A private window that stores until it is closed cannot be told from another, and counts as a new installation.

### 6.4 Transport and Storage
- **GD-030:** One transport shall serve every module under Foundations FD-012, with its sizes of batch and queue, its pause for a `429`, its waits between tries and its end once the server has answered. It shall go on while the game is paused. Waits are counted by the engine's monotonic clock, so that neither `Engine.time_scale` nor a system clock that is set back holds them; the system's clock only dates what is sent. Outside the web, a request shall run on a thread of its own, with the engine's lower client: its request node, asked to use a thread, holds the game until the server answers when its time limit is over or the game quits, for seconds with a server that hangs. There, requests name their sender as `inlet-godot` and its version, in place of the header by which Godot tells its build and the system; a browser sends its own, and refuses a request that adds one the server does not expect (Foundations FD-015).
- **GD-031:** No redirect shall be followed, since the next address would receive the proofs of Customer Support. One is reported as `network`, with a message that says that the base URL is not the final one. A browser follows them by itself: there, the README says to give the final address.
- **GD-032:** What waits shall be kept on the device, in the places of section 9.4. A crash report is written, once the hooks have run, before anything else is done with it; events at most a second after they are tracked, added at the end of a file and never by writing all of them again; and everything when the system pauses the game, when its window loses the focus, and when it leaves. A file whose content is replaced shall exist twice, the older being written over, and the newer whole one is read, so that a game killed at that moment keeps the one before. One that cannot be read is ignored, and written over by the next: never an error, and never the reason that a game does not start.
- **GD-033:** When the game loses the focus, or the system moves it to the background, the SDK shall write what waits and begin to send it, and shall not hold the game while it does: on a phone, requests go on for as long as the system lets the process live, and what did not leave waits for the next time. The overlay of a store takes the focus too; each such loss sends at most once in ten seconds.
- **GD-034:** On the web, the SDK shall keep what it stores in the page's `localStorage`, through the engine's bridge to the browser, and not under `user://`, which Godot writes only while its loop runs and which a second tab of the game overwrites whole. Since a hidden page stops the loop, it shall learn from the page that it is hidden or closed, and send up to 60 KiB of events and crash reports with requests that outlive the page (UX Analytics AN-232); the rest waits for the next start. Where the export's template leaves out the bridge, everything is in memory, and `debug_message` says so.
- **GD-035:** Leaving the game shall not wait for the network. `await Inlet.flush(seconds)` is for a game that chooses to wait, before it calls `quit`; called before the first frame, it waits for that too.
- **GD-036:** The analytics, config and support modules shall read `/v1/health` before their first other request, once for all, and where the deployment does not list the capability, keep what waits, say so through `debug_message`, and ask again as their counterparts do, after ten minutes (AN-241, RC-121, SU-168). Crash and feedback do not wait for it, as in `inlet-sdk`: a game that is about to die has no time for a question.

### 6.5 Crash
**What is captured**
- **GD-040:** The module shall offer `init`, `capture_error`, `capture_message`, `capture_report`, `set_tag`, `set_tags`, `set_enabled`, `flush` and `close`, and the signals `sent` and `dropped`. `capture_error(type, message, options)` stands for `captureException`: GDScript has no exception to pass, so it takes a name and a message, and the call stack of where it is called. `capture_report` takes `previous_run` (CR-092).
- **GD-041:** Unless told otherwise, it shall capture by itself, through the engine's logger: errors the project pushes with `push_error`; engine errors that a script of the game caused, which are those with an in-app frame, such as a node that is not found or a resource that does not load; shader errors; exceptions of C# that nothing caught, where the engine logs them; and, in debug exports, script errors. Warnings are never captured. Engine errors without a frame of the game are captured only with `inlet/crash/engine_errors`, off by default: a game in good health logs many, and they would use up the five reports an hour that its own errors need (CR-099). **A release export raises no script error, because Godot's release templates leave out the code that finds them.** The README shall say so first, and advise debug exports for testers and `push_error` or `capture_error` where the game itself can tell that something is wrong.
- **GD-042:** Each shall become an envelope of kind `exception` with the type `ScriptError`, `ShaderError`, `PushedError` or `EngineError`, or the name of the C# exception; `handled` true, because the game goes on after it, as React Native's errors that an application survives (CR-120); and the frames of GD-043. It therefore does not end a session as crashed.
- **GD-043:** The frames shall be those of the engine's backtrace for the language that failed, without the SDK's own, and otherwise the one place the logger names. For a pushed or an engine error that place is a file of the engine, which is not in-app. A file under `res://` is in-app, named by its path there; one under `res://addons/` or outside `res://` is `<external>` and keeps its function (CR-093). `app_roots` changes it. In a release export Godot keeps a call stack only with `always_track_call_stacks` (GD-002). Without it, engine errors are captured only with `inlet/crash/engine_errors`, since nothing says which are the game's, and pushed errors all look alike: the module says so once in the console, and the README where it is read first.
- **GD-044:** Messages shall go through a redaction policy before they are sent, with the four of `inlet-sdk` under the names of section 9.2 (CR-094, CR-113, CR-117). The default has shapes of its own, those of GDScript's and the engine's messages, and keeps a name quoted in one only when it is written like an identifier: `Invalid access to property or key 'speed'` stays, and a key that is a sentence, an address or a path becomes `<str>`; so does any key of a dictionary, however it is written, since a game keeps its players' names there. Such a name is of ASCII letters, digits and `_`. No leading code in capitals is kept, as `inlet-sdk` keeps `ENOENT:`, since Godot has none and a player may write their name so. A path under `res://` is the game's own and stays. What the engine quotes of a node's name or path is always replaced, since a game may name one after a player (GD-048). What a project pushes itself is `<redacted>` by default, as in `inlet-sdk`, and the README says so where it is read first.
- **GD-045:** An error repeated at every frame shall cost the game nothing it can feel. The logger's own call, which comes from any thread, only copies the error into a list of at most 64, and drops one of the same type, text and first frame of the game as one seen in the last minute. Everything else happens at the next frame, for at most five errors and one millisecond. The limits of the client (CR-099) apply after. The SDK never logs from there, and an error that its own code or its requests cause is not captured.

**The end of a run**
- **GD-046:** In an exported build other than for the web, the module shall report a run that ended without leaving, as kind `unclean-exit` with how long it had lasted (CR-116). It is **on** by default, unlike in Electron, because nothing else in Godot sees the engine die. `inlet/crash/unclean_exit` turns it off. Each run keeps a file of its own, touched every minute and removed when the run leaves, and one is taken for dead when it was not touched between two looks, the first as the game starts and the second three minutes later, or seventy seconds later for one that is over an hour old: two games open on one machine are no crash, and one started again at once is still reported. The time alone never decides, since a machine may have slept or its clock been moved; an open game whose machine slept for over an hour may still be taken for dead by one started in the minute after it wakes. What a run saw is kept on the device, so that a game which dies soon after each start is reported all the same: a mark that two earlier runs saw unchanged, the first of them over three minutes ago, is taken for dead at the first look. The watch is lifted while the system keeps a mobile game in the background, where ending it is ordinary, and starts again when it returns; what such a run left to send, the next start takes at once. It is off in an export with the feature `dedicated_server`, which is stopped from outside. The report goes to the database of the build that ended, not of the one that found it. What the file holds of the identity follows CR-119.
- **GD-047:** `app_started` shall say `crashReporting` true only when the crash module is enabled and GD-046 watches the run. A web build, which has no such watch, therefore reads "not measured" rather than wrongly crash-free.
- **GD-048:** An envelope shall carry the platform `other`, the runtime `godot` with its version, the operating system with its version and architecture (section 9.3), and the release. Nothing below is ever added by itself: the engine's log, printed lines, the values of variables, node names and paths, the scene, the command line, environment variables and paths outside `res://`.

### 6.6 Analytics
- **GD-050:** The module shall offer `init`, `track`, `screen`, `set_attribution`, `set_experiment`, `set_enabled`, `get_installation_id`, `get_session_id`, `flush` and `close`, and the signal `dropped`, with the options of AN-221. It has the device mode alone. The setting `analytics/enabled` says how it starts when the player has chosen nothing: a stored opt-out always wins over **on**, and **off** starts disabled at every launch, until the game calls `set_enabled(true)` with the yes it has kept. Starting disabled is not the player's choice, and writes no opt-out. Only `enabled` in the options of `init`, in code, overrides one (AN-225).
- **GD-051:** A param shall be a boolean, a finite whole or decimal number, a `String` or a `StringName`. An event with any other, a `Vector2`, an object or a number that is not finite, shall be dropped with the reason `bounds`, as in `inlet-sdk`, and the param named through `debug_message`. Nothing is turned into text by itself.
- **GD-052:** The standard events, their order and their params are those of AN-228 and AN-229. `launch` is the start of the process, `resume` the first activity after the session expired, `reset` a sign-out. No scene is sent by itself: `screen(name)` says what the player sees, which is seldom one scene.
- **GD-053:** The context of an event shall be derived as section 9.3 says, by the code that serves every module.
- **GD-054:** Events shall leave every ten seconds, every five on the web, when fifty wait, as GD-033 and GD-034 say, and on `flush`. `track` returns at once.
- **GD-055:** A dedicated server, an export with the feature `dedicated_server`, is nobody's device. There the analytics module shall not start by itself, and says why; crash and config work. Starting it from code is allowed, for a server that is counted as an installation on purpose.

### 6.7 Config
- **GD-060:** The module shall offer `init`, `ready`, `get_value`, `get_bool`, `get_int`, `get_number`, `get_string`, `get_json`, `get_all`, `get_details`, `get_experiments`, `activate`, `refresh`, `set_attributes`, `set_installation_id_enabled`, `get_installation_id` and `close`, and the signals `updated` and `failed`, with RC-111 to RC-129. `get_value` stands for `get`, which every Godot object already has. The modules are not nodes, whose signal `ready` would take the name.
- **GD-061:** The in-app defaults shall be a dictionary, or the path of a JSON file in the project, as Inlet exports it from a config database, so that they need no typing and go with the build. A whole number written in that file is a whole number, though Godot's reader makes a decimal of each.
- **GD-062:** JSON has one kind of number and Godot two. `get_value` shall return the remote number whatever kind it is, as `inlet-sdk` does, whole when it has no decimals and the default is whole. `get_value` with a decimal default, and `get_number`, give a decimal. `get_int` takes a remote value without decimals, and otherwise returns the default and reports `type-mismatch`.
- **GD-063:** A launch shall be a process start, and on Android and iOS also a return after thirty minutes in the background (RC-114). On a computer the game is in the foreground as long as its window is not minimised, whether or not it has the focus. On the web a launch takes the answer that another tab fetched within the interval, and a page that is open does not (RC-123). Later answers wait for the next launch or for `activate()`, and live parameters apply at once, with `updated(activated, staged)`. The README shall say where a game activates: between two levels, not during one.
- **GD-064:** Reading before `ready` costs what RC-114 says: the first answer then waits for the next launch. The README shall show a loading screen that awaits `ready(1.5)`.

### 6.8 Feedback
- **GD-070:** The module shall offer `init`, `get_form`, `refresh_form`, `create_session`, `flush` and `close`. `create_session` gives an `InletFeedbackSession`, the controller of FR-193 to FR-200, with the signal `changed`, `get_snapshot`, `set_answer`, `next`, `back`, `validate_page`, `add_screenshot`, `remove_screenshot`, `submit` and `abandon`. The answers have the shapes of `inlet-sdk` in the spelling of GD-011: `{"option_id": "op_…"}`. As there, a form is asked of the server when a session begins, and a submission waits for the network once it has an intent: a player who is not online cannot answer, and one the server never received is lost once its intent ends, thirty minutes by default. The README says so.
- **GD-071:** `add_screenshot` shall take an `Image`, a texture, the bytes of an encoded image, or the path of one. An `Image` is encoded to a type the question accepts, and made smaller until it fits the question's bytes and the 25 million pixels the platform takes; bytes and files are checked and sent as they are.
- **GD-072:** `await Inlet.take_screenshot()` shall give an `Image` of what the game shows, once the frame is drawn, with the nodes named in its argument hidden meanwhile, such as the menu that asked for it. The SDK shall never call it by itself nor send its image: the project shows it to the player and passes it on.
- **GD-073:** Godot does not tell how much of a request has been sent. The `progress` of an upload shall be 0 until it is done, and 1 then, and the README shall advise an indicator without a measure.

### 6.9 Support
- **GD-080:** The module shall offer `init`, `open_conversation`, `conversation`, `get_snapshot`, `refresh`, `set_attributes`, `forget`, `flush` and `close`, and the signals `changed` and `failed`. An `InletConversation` offers `changed`, `get_snapshot`, `send`, `discard`, `add_image`, `remove_image`, `load_image`, `mark_read`, `rate` and `release`. As in `inlet-sdk`, being listened to is what makes the list, or a conversation, asked for: while something is connected to `changed`, which the module looks at each second, under SU-167. Godot takes away the connections of a node that is freed, so a scene that is left stops it by itself. The README shall say to disconnect, or `release`, where a menu is hidden and not freed.
- **GD-081:** `get_user_token` shall be a callable that the module awaits, which asks the game's own backend (Foundations FD-036). SU-164 holds, its limit on repeated tries included, but for one thing: a function of Godot that breaks gives nothing, so nothing means that there is no token yet, and messages wait; `false` says that nobody is signed in. A game without a backend leaves it out, and its players are known by the secret of their device.
- **GD-082:** The secret of the device shall be kept as SU-165 says, in a file that its user alone can read where the system knows such a thing. On the web it is in the page's storage, which every game served from the same origin can read, as on a store that hosts many: the README says so, and `support/keep_secret` off keeps it for the run alone, after which the player no longer finds what they wrote.
- **GD-083:** `load_image` shall give an `ImageTexture` for what the server took for an image, and the bytes of any other file, one that looks like an image included, which the README says never to open by itself (SU-162).
- **GD-084:** The text of a reply comes as plain text and as Markdown. `InletText.to_bbcode(markdown)` shall turn the second into what a `RichTextLabel` reads, for the marks a reply may have, with every bracket of the text and of its links made harmless, so that nobody's words can become an image, a link of another kind or an effect. It keeps links of `http`, `https` and `mailto` alone. The README shall say to show anything a person wrote in a `Label`, or through this.
- **GD-085:** The interval of SU-167 shall be kept while the game's window can be seen, and stop while it is minimised or in the background. A game that is paused by its own menu goes on asking.

### 6.10 Documentation and Demo
- **GD-090:** The repository shall have a demo project, not part of the addon, that runs against any Inlet: a consent screen, a feedback form for every question type, a support screen with a conversation and its images, a config value that changes, buttons that raise each kind of error, and a view of what the SDK would send. Its scenes use the default theme and work with a keyboard, a gamepad and touch, and may be copied.
- **GD-091:** The addon shall have a README of the same order as that of `inlet-sdk`: install, the five modules, what is sent, delivery, options and errors for each, then the web, mobile, C#, and the table of what differs. Every snippet in it shall be run by a test. It shall also say, for games: what a store's cloud saves must leave out, `user://inlet`, or two machines share an installation ID and a secret; what a game that is offline for weeks loses, events past the thousandth and those older than the server takes, and submissions and messages after seven days; that scripts a mod adds count as the game's own, with a tag to tell those runs apart, and can read what the game can; and that values for a feature tag, such as a test database's ID, are in every build.
- **GD-092:** It shall list what a game must declare for what the SDK sends, module by module, in the words of the App Store's privacy details, of Godot's iOS export options and of Google Play's data safety form, with the network address that Inlet records with a submission (Feedback Collection FR-062), and say that the SDK collects nothing to track people across the products of others, and that the declaration is the publisher's.
- **GD-093:** Wherever the interface shows a snippet to integrate, there shall be one for Godot, consent first as UX Analytics AN-186 says (section 8). `docs/USING-INLET.md` shall say where a Godot project begins.

### 6.11 Conformance and Versions
- **GD-100:** The rules that `inlet-sdk` takes from `@inlet/shared` — the envelope's bounds, the normalised message and fingerprint, event names and params, the user IDs taken for absent, the answers' validation, the types of config values, the redaction by pattern — cannot be imported here and shall be written again. The repository shall hold examples of each, written by the TypeScript code, that continuous integration runs against both, and shall fail when the examples no longer match the code that wrote them. A change of a shared rule is therefore made in both SDKs, or in neither. The default redaction has examples of its own, since its shapes are the engine's.
- **GD-101:** Lengths shall be counted as the server counts them, in UTF-16 units, and no character cut in two.
- **GD-102:** The whole suite shall run on Linux without a display on the latest patch of every Godot minor from 4.5 on, against a real Inlet, and a web export of the demo in a browser, across origins. What only a device can show — going to the background, an engine crash, a release build on Android and on iOS — shall be on a checklist that is run before each release and kept with its results.
- **GD-103:** `inlet-godot` shall have its own version, sent as the SDK's, and its own changelog. It may stop supporting a Godot minor in a minor version of its own, no sooner than a year after Godot's last fix of it.
- **GD-104:** A release shall be one ZIP with `addons/inlet`, its licence and its README, attached to a GitHub release and offered to Godot's asset store. Both are the product owner's to publish.
- **GD-105:** From Release 16 on, a capability that adds or changes a client module shall say what it is in both SDKs, in all three from Release 17 on (Flutter SDK FL-104), and ship them, or say in its PRD why not (Foundations FD-010). In-App Messages is the first: whichever of Releases 14 and 16 is built second adds `Inlet.inapp`.

## 7. API Contract Direction
No route, field, header, status or permission changes. The modules call the client routes of each capability with the publishable key: health; crash ingest; analytics ingest; the config fetch; the published form, the intents, their attachments and their finalization; and the client routes of a support database, with its two proof headers. The rows of each capability's credential matrix that name a publishable key are the only ones this SDK uses.

A web build runs on the game's own origin, or on that of a store that hosts it, and uses the cross-origin rule of Foundations FD-015 unchanged. An export with threads needs a page isolated from others, which allows these requests, since they answer any origin.

The SDK names itself `inlet-godot` in the field where `inlet-sdk` names itself.

## 8. User Interface
### 8.1 Inlet
- **Integrate**, of feedback, crash, analytics, config and support databases, wherever it shows a snippet today, gains Godot: the settings to fill in, then the lines of code, analytics off until the player agrees. For config it offers the defaults as the JSON file GD-061 reads, `inlet-<database>-active-defaults.json`, which History exports today.
- A crash report, an event and a profile show the runtime `godot` and its version where they show one today. The crash page's list of platforms is unchanged.

### 8.2 The Godot Editor
- **Project Settings, Inlet:** the settings of section 9.1, each with a description. No secret is ever asked for there, since a project's settings are in its repository and in every build.
- **Output:** what is missing or refused, once, in one sentence that says what to do.

## 9. Data Contracts
### 9.1 Settings
Under `inlet/`. Each may be overridden for a feature tag. `setup` and `init` take the same names, without their folder.

| Setting | Default | |
| --- | --- | --- |
| `base_url`, `publishable_key` | empty | Required |
| `app/version`, `app/build`, `app/id` | the project's version, empty, empty | A version is required |
| `auto_start` | on | GD-004 |
| `debug` | off | Prints `debug_message` |
| `crash/database_id`, `crash/enabled` | empty, on | |
| `crash/channel` | empty | |
| `crash/engine_errors` | off | Those that no script of the game caused (GD-041) |
| `crash/unclean_exit` | on | GD-046 |
| `crash/identity`, `feedback/identity`, `support/identity` | on | Off: as `identity: false` of that module (FD-016) |
| `analytics/database_id` | empty | |
| `analytics/enabled` | on | How it starts when the player has chosen nothing (GD-050) |
| `analytics/session_timeout_minutes` | 30 | 1 to 240 |
| `config/database_id` | empty | |
| `config/defaults_file` | empty | GD-061 |
| `config/installation_id` | on | RC-119 |
| `config/activation` | `launch` | Or `immediate` |
| `feedback/database_id` | empty | |
| `support/database_id` | empty | |
| `support/keep_secret` | on | Web only (GD-082) |

Every other option in the tables of `inlet-sdk`'s README exists as an option of `init`, or of `create_session` where it is one there, with the same default, spelled as GD-010 says, unless section 9.2 says why it does not. `before_send`, `redaction`, `get_user_token`, `attributes` and `client_context` are also properties of their module, for a project that starts from its settings.

### 9.2 Names That Change
| `inlet-sdk` | `inlet-godot` | Why |
| --- | --- | --- |
| One import per module and runtime | `Inlet.<module>` | One autoload |
| `crashDatabaseId`, `feedbackDatabaseId`, `analyticsDatabaseId`, `databaseId` | `database_id` | One word for one thing |
| `release` (crash) | the version of `setup` | One version for every module |
| `setUser`, `setUserId` on each module; analytics' `reset` | `Inlet.set_user_id`, `Inlet.reset` | They set the same thing |
| `captureException(error)` | `capture_error(type, message, options)` | No exceptions |
| `config.get`, `getBoolean` | `get_value`, `get_bool` | `Object.get` exists; Godot's word is `bool` |
| `getClient` | — | The module is the client |
| `ready({timeoutMs})`, `flush(timeoutMs)`; `timeoutMs`, `flushIntervalMs`, `perFingerprintMs` | `ready(seconds)`, `flush(seconds)`; `timeout`, `flush_interval`, `per_fingerprint` | Seconds, as in the rest of Godot. What `inlet-sdk` gives in minutes stays in minutes |
| — | `get_int` | Two kinds of number |
| `subscribe`, `onUpdate`, `onDrop`, `onSent`, `onError`, `debug` | signals `changed`, `updated`, `dropped`, `sent`, `failed`, `debug_message` | Godot's way |
| `beforeSendSync`, `beforeSend` | `before_send` | One path (GD-013) |
| `defaultRedaction`, `redactPatterns`, `redactExcept`, `keepMessages` | `InletRedaction.by_shape`, `.by_pattern`, `.except`, `.keep` | |
| `Blob`, `File`, `{uri}` | `Image`, `Texture2D`, bytes, path | |
| `store`, `persistenceDir`, `maxStoreBytes`, `fetch`, `random`, `os`, `Platform`, `AppState`, `mode`, and Electron's options | — | The engine has them, or they are of a runtime Godot is not |
| `setEnabled(false, {forget: true})`, `{dropQueue: true}` | `set_enabled(false, true)` | |

### 9.3 Context
| Field | Value |
| --- | --- |
| Platform, for analytics, config and support | `windows`, `macos`, `linux`, `android`, `ios`, `web`; `other` for anything else |
| Platform, for crash | `other` |
| Operating system | The name Godot gives. On the web, that of the browser's host, from the engine's feature tags |
| Its version | What a person reads: `15.1`, `11`, `10.0.26100`. Never Android's build number, which tells devices apart. On Linux, the distribution's, and only when it begins with a number, since the engine gives the kernel's own text where there is none, and that tells machines apart. Absent on the web, and wherever it is not known |
| Architecture, for crash | The engine's |
| Runtime | `godot`, `4.8.0` |
| Locale | The system's, as a BCP 47 tag: `fr_CA` is sent as `fr-CA`, without what follows `@` |
| Application | Version, build, ID |
| `sdk` | `inlet-godot` and its version |

### 9.4 What Is Stored, and Where
Under `user://inlet/`, or `user://inlet-editor/` for an editor run: the installation ID, the opt-out, the analytics state and the crash flags, under the names `inlet-sdk` gives them on disk; one file for each queued crash report and submission; the queue of events, in segments of at most a hundred that belong to the run that writes them, each deleted once all of it was answered; the answers of a config database; a file for each run that is watched (GD-046); and the device's secret and the messages that wait. On the web, the same under keys of `localStorage` that begin with `inlet-godot:` and the project's name.

- What waits, the config answers and the secret are kept apart for each pair of base URL and database ID, so that a debug export's reports never leave for the database of a release export that shares its folder.
- Two runs may be open at once, as two windows on one machine or two tabs. Each sends what it wrote itself, and takes what another left only once that one is dead, which on the web too a mark touched every minute tells, as GD-046 does for its watch.
- Bounds are those of FD-012, and at most 5 MB in all, or 2 MB on the web: past it, the oldest events go first, then the oldest crash reports. The player's no, the installation ID and the secret are always written.
- Screenshots and images are never written.
- What is read back is taken for what a stranger wrote, since a player can change it and a store can copy it: it is JSON, checked against the shape it should have, and what does not fit is ignored. No file is ever opened as a Godot resource, a script or a value that may hold an object.

### 9.5 Budgets
On the slowest device of the checklist (GD-102), in a release export:

| What | Budget |
| --- | --- |
| A frame in which nothing happens | 0.02 ms, and no allocation |
| `track`, `capture_message`, a config read | 0.2 ms, 0.5 ms, 0.01 ms |
| The logger's call for a repeated error | 0.02 ms |
| Any one frame of the SDK's work, a flush of 50 events included | 2 ms |
| Start, with 1 MB waiting | 30 ms |
| The look for dead runs three minutes later, and a sign-in, with many messages waiting | 8 ms, once |
| The addon in an export | 350 KB |

Making a picture ready to send (GD-071) is outside them, since the web has no other thread for it: the README gives its time for a picture of 1080 lines, and advises to do it while a menu is open.

### 9.6 What Calls Give
| Call | Gives |
| --- | --- |
| `init`, `setup` | `true`, or `false` when refused |
| `capture_error`, `capture_message`, `capture_report` | The report's ID at once, or an empty string when the module is off. What becomes of it later, `sent` and `dropped` say, with that ID, as `dropped` of analytics does |
| `track`, `screen`, `set_…` | Nothing |
| `await flush(seconds)` | Nothing, once all has left or the time is over |
| `await config.ready(seconds)`, `await config.refresh(activate)` | A boolean (RC-115, RC-116) |
| `config.activate()` | The keys whose value changed |
| `await feedback.get_form()`, `refresh_form()`, `create_session()`, `session.add_screenshot()` | `{ok, value}` or `{ok, error: {code, message}}` |
| `await session.submit()` | `{status, …}` with `accepted`, `duplicate`, `pending`, `invalid` or `failed` |
| `await conversation.rate()` | `{ok}` or `{ok, reason}` |
| `await conversation.load_image(id)` | `{ok, value}` or `{ok, reason}`, where `inlet-sdk` rejects |
| `support.open_conversation(…)`, `support.conversation(id)` | An `InletConversation` |
| `await session.remove_screenshot()`, `await support.refresh()`, `support.forget()` | Nothing |
| `await Inlet.take_screenshot()` | An `Image`, or `null` where nothing is drawn, as on a server |

## 10. Key Business Rules
- What `inlet-sdk` promises about consent, content and delivery, `inlet-godot` promises.
- The game never waits for Inlet, and never fails because of it.
- An editor run reports as any other, but for its end.
- An error the game survives is not a crash. A run that ends without leaving is.
- What a released engine does not report is said, not hidden.
- Nothing that tells one device from another is read; every ID is random and can be forgotten.
- No picture leaves that the player was not shown.
- A shared rule has one set of examples.

## 11. Non-Functional Requirements
- **Security:** HTTPS is checked with the engine's certificates and never relaxed. A base URL with `http` works, for a test on a local network, and warns in an exported build. The proofs of Customer Support are never written to a log, a signal or `debug_message`. What is stored is read as section 9.4 says.
- **Privacy:** what is sent is the envelope or the body of each capability's PRD, filled by section 9.3, the identity of FD-016 and what the project passes, and nothing else. A test compares every request the suite makes, headers included, with that list. The documentation says which modules need a player's consent in the European Union as `inlet-sdk` says it.
- **Children:** the README has a section for games they play. It advises analytics off, `config/installation_id` off, `identity` off for crash and feedback, no user ID, no support module, and forms without an address, a free text or a picture; says what still leaves, an error and the kind of device, and with a submission the network address; and says that the law that applies is the publisher's to know.
- **Reliability:** a queue survives a killed process, a full disk, a clock that is wrong and a file that was cut short.
- **Compatibility:** a project that already has a class or an autoload named `Inlet` learns it when it enables the plugin. Every global class of the addon begins with `Inlet`.
- **Accessibility:** the demo's scenes can be used without a mouse, with visible focus, and at twice the text size.
- **Maintenance:** the code follows Godot's style guide, is typed throughout, and gives no warning at the engine's strictest settings, since a project may treat warnings as errors.

## 12. Acceptance Criteria
**Start**
- In an empty project, with the addon enabled and five settings filled in — the address, the key, two databases and the project's version — a debug export that calls a function on nothing appears as a group in Inlet, titled with the type and the function, and its analytics database counts one session. No code was written.
- A release export of the same project, with call stacks kept, that asks for a node which is not there appears as a group named by the game's function; so does one that calls `push_error`, in a group of its own for each function that calls it. Without call stacks, the console says once what is missing.
- The same project run from the editor sends its crash report, its session and its events, to the project of the settings for `debug` where they are filled in. Stopped from the editor and run again, it reports no unclean end.
- With an `isk_` key, no module starts, no request is made, and the console says once that a secret key must never be in a game.
- With `inlet/crash/database_id.debug` set, a debug export reports to that database and a release export to the other. What a debug export could not send waits for a build with its own database, and a release export that shares its folder never sends it.
- An error in the `_ready` of the project's first autoload is reported.

**Crash**
- Given the same envelope, `inlet-sdk` and `inlet-godot` give the same fingerprint, for every example.
- An error at each of 600 frames makes one report, and the game keeps its frame rate within the budget.
- Four threads that fail at once give four reports, and none is lost or cut.
- In a debug export, `{"alice@example.com": 1}["bob@example.com"]` reports a message without an address, `scores["Alice"]` one without the name, and `player.speeed` reports the name `speeed`.
- `print`, a password in a variable and the name of the player's home folder are in no request.
- A desktop build that is killed is reported once, within three minutes of its next start. One that is closed, quits or restarts itself is not, nor the first of two that run at once, nor a dedicated server that is stopped. A phone that ends the game in the background reports nothing.
- With an unclean end, the session counts as crashed once, in the version that was running.
- A `before_send` that fails lets nothing through, and is not itself reported.

**Identity and consent**
- With analytics and `config/installation_id` starting off, no installation ID exists on the device or in a request after an hour of play.
- A player who said no with `set_enabled(false)` sends no event at the next launch, with `analytics/enabled` left on.
- After a no with `forget` and `set_installation_id_enabled(false)`, no file and nothing that waits has the installation ID, and the next yes makes another.
- Two hours of play with one event at each end are one session, also when every input is dealt with by a menu. A game left on its menu for forty minutes and then played has two, also with a stick that drifts.
- Where the browser refuses to store, events arrive marked `ephemeral`, and the game starts normally.

**Delivery**
- Two hundred events tracked without a network, the process killed two seconds later, and the network back at the next start: two hundred events arrive, once each. The same with two games open at once.
- While the game is paused, with `Engine.time_scale` at 0, and after the system's clock was set back an hour, a queue leaves.
- A `429` with `Retry-After: 30` on analytics stops analytics for thirty seconds, and a crash report leaves meanwhile.
- A tab closed a second after an event was tracked loses nothing that fits in 60 KiB. Two tabs of the game lose nothing of each other's.
- Outside a browser, a base URL that redirects is named in the console, and no request went to the second address.
- A stored file that was cut, emptied, or replaced by a Godot resource with a script in it is set aside, runs nothing, and the game starts.

**Config, feedback and support**
- The journeys of RC, FR and SU acceptance that concern a device pass with this SDK against a real server: activation at the next launch, a live parameter, a change of user, an expired intent, a submission whose answer was lost, a conversation written before signing in and found after.
- For the default `3`, `get_value` gives a whole 5 for a remote 5 and 5.5 for a remote 5.5; `get_int` gives 5, then 3 with `type-mismatch`. A default of 3 from the exported file behaves the same.
- A picture of 7680 by 4320 is made smaller and accepted. A file of 12 MB is refused before a request.
- A reply that contains `[img]https://…[/img]` and `[url=…]` is shown as those characters, and a link to `javascript:` is not a link.
- A conversation shown by a scene stops being asked for when the scene is freed, and the unread mark of a menu that listens to the list appears within a minute.

**Conformance**
- Changing a bound in `@inlet/shared` without the examples, or the examples without the Godot code, fails continuous integration.
- The suite passes on Godot 4.5, 4.6, 4.7 and 4.8, and the demo works in Chrome, Firefox and Safari from another origin than Inlet's.

## 13. Risks and Mitigations
- **Two SDKs drift apart.** Examples from one source (GD-100), the rule of GD-105, and one place for the differences (Appendix B).
- **The engine changes under the addon.** Godot releases twice or three times a year. The suite runs on each minor, and on the next one's previews, whose failures warn and do not block.
- **A team expects script errors from its players** and finds none. It is the engine's limit, and every addon's. The README, the plugin's first message and the Integrate tab say it, with what does work.
- **Facts that neither the documentation nor the engine's code settles.** Section 14 lists them. They are tried on real engines before anything is built on them, and each has what the requirement becomes if the answer is no.
- **A capture that harms the game it watches.** It runs in the engine's logger, on any thread, when something is already wrong. GD-045 keeps it to a copy, and a test floods it from several threads.
- **Unclean ends that are not crashes:** a power cut, a task manager, a store's client that stops the game, a phone that was turned off. They are counted, and make the crash-free rate lower than the truth. The report says how long the run had lasted, the README says so beside the figure, and the module can be told not to.
- **A key in a public build.** It is publishable, made for this, and cannot read (FD-011). The address of the Inlet is public with it, and the limits of FD-030 hold.
- **Web builds inside a store's page** may have no lasting storage. The SDK then counts them as such rather than as new installations each day.
- **Work for one more platform with each feature.** Accepted by the product owner with this request. GD-105 makes each PRD say what it costs.

## 14. Decisions
**Confirmed with the product owner**
- An SDK for Godot with every client-side feature of Inlet, consistent with the JavaScript one. It is built after stage D of Customer Support is merged.

**Decided in this PRD, to be confirmed with it**
- *GDScript, not a native extension.* An extension would share code with nothing, need a binary for each platform, processor and threading mode, and on the web a page isolated from others, which stores that host games do not all offer. The price is that an engine crash has no stack trace (GD-046). It would not bring script errors to a release export either.
- *Godot 4.5 as the oldest.* It is the first whose scripts can receive errors. It is what Sentry, GameAnalytics and horizOn ask for. Godot itself supports 4.7 and 4.8 fully today and 4.6 in part.
- *One autoload and settings, not five imports.* A Godot project expects to fill in a form and to find one name. Modules without a database ID do nothing.
- *Engine errors with a frame of the game are captured, the others are not.* In a release export they are most of what the engine says, a node that is not there first. Sentry captures all of them; five reports an hour would then be spent on the engine's own notices.
- *Call stacks kept in release builds, asked for once.* Reports that all look alike are worse than none. The plugin asks, since the setting is the project's.
- *No interface, as in `inlet-sdk`.* Sentry ships a form. A game's interface is its own more than any other application's. The demo's scenes are for copying.
- *An error is not a crash.* The game goes on. Counting them would make crash-free sessions a measure of logged errors, and one that depends on the kind of export.
- *Unclean ends are reported by default,* which Electron's adapter leaves off, because there the operating system's notices do that work and here nothing does.
- *No unclean end from the editor.* Developers end their runs by killing them. All else is reported, by the owner's decision of December 29, 2026: a version under test is tested whole, and a development environment has a project of its own.
- *`localStorage` on the web, not `user://`.* Godot copies `user://` whole into the browser's storage while its loop runs, so that a tab erases what another wrote and a page that closes loses the last of it.
- *A form needs the network when it opens,* as in `inlet-sdk`. Keeping whole answers for later would be a change of both SDKs (design notes).
- *Playing extends a session,* since a game is used for hours without an event that anybody would think of tracking.
- *No automatic screens.* Scene names are an internal matter, change with a refactoring, and are seldom what the player sees.
- *Redirects are not followed.*
- *Its own package and version,* in this repository, so that a shared rule and its two implementations change in one commit.

**Settled by the engine's source,** read at 4.5 and 4.8 during the audit
- Script errors and the engine's crash handler are compiled into the editor and the debug templates alone.
- Pushed and engine errors reach a script's logger in a release export, with the game's frames when call stacks are kept.
- `user://` on the web is one database for an origin, written while the loop runs. The engine's own request cannot refuse a redirect there.
- The engine's request node holds the main thread at its time limit and when the game quits, also when it uses a thread (measured: 2.5 seconds).
- On Windows, a rename over an existing file deletes it first, hence the two files of GD-032.

**To try on real engines before building** — what neither the documentation nor the source settles. Tried on December 29, 2026, with the answers in `docs/plans/godot-sdk-release-16-engine.md`; still open are the exceptions of C#, what call stacks cost on a phone, and iOS

| Question | If the answer is no |
| --- | --- |
| Is what keeping call stacks costs small on a phone? | The README states the figure; above 5% of a frame, the plugin advises against it instead of for it |
| Is a C# exception that nothing caught logged in a release export, with its frames? | C# is captured by hand |
| Do requests on their own thread go on while iOS and Android put the game away, and while the main loop is stopped? | What waits leaves at the next start |
| Does the opening of a connection stay within a frame's budget without a thread, on the web? | Nothing: the figure is given |
| Can the bridge start a request that outlives the page, and hear that the page is hidden, in the three browsers? | What waits is sent at the next start |
| Does the window's input signal give an event that a node has dealt with? | A node of the autoload takes input before the others |
| Does a file of a run that is touched every minute cost anything on a phone? | It is touched every five, and taken for dead after fifteen |
| Does a plugin's autoload come first? | The plugin says how to move it |
| How does the engine write a whole number that was read as a decimal? | The SDK writes numbers itself |
| Does the engine's regular-expression library agree with JavaScript's on the nine patterns of the fingerprint? | They are written as a scanner |
| What do the version calls return on Android and iOS? | The version is left out where it is not one a person reads |

**Recommended defaults, adjustable in technical design**
- The figures of GD-033, GD-045, 9.4 and 9.5.

**Design notes for later releases**
- *An optional native companion* that reads engine crashes: a second addon for the desktop and phones, feeding `capture_report`. It would bring what only Sentry has today.
- *Typed C# classes* over the same autoload.
- *A crash of the web engine,* seen by the page, reported through the bridge.
- *Answers without a network.* The last published form kept on the device, and a submission that asks for its intent when it can leave: in both SDKs at once.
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
| **`inlet-godot`** | Crashes, analytics, configuration, feedback, support | GDScript, MIT, self-hosted | 4.5 | Desktop, Android, iOS, web | Errors, unclean ends, sessions | None; scenes to copy |

What the research changed in this PRD:
- Sentry captures through the engine's logger, which confirms the way. It limits errors per frame and per place, which GD-045 follows, and captures every engine error, where GD-041 takes those the game caused. Its pages do not say that a release export raises no script error.
- Sentry attaches the log file and turns printed lines into breadcrumbs by default. Inlet's rule is the opposite, and GD-048 says it.
- Its settings live in the Project Settings and it starts before the first scene. So does this one, without a native library, at the cost of what goes wrong before the first autoload.
- Whether Sentry runs in the editor by default is said differently on two of its pages.
- None of the four offers a conversation with the team, and none of the pages read says how long what could not be sent is kept.
- The asset store of Godot, successor to its library and in beta, asks for `addons/<name>`, a licence in the package, a picture, and that content made with AI be disclosed. GD-104 leaves that declaration to the owner.

## Appendix B — What Differs From `inlet-sdk`, and Why
| Subject | `inlet-sdk` | `inlet-godot` | Requirement |
| --- | --- | --- | --- |
| Runs started by a developer | Reported as any other | The same, but for the unclean end | GD-009 |
| Wrong configuration | Throws at `init` | Refuses, says so, does nothing | GD-005 |
| An uncaught error | Captured in every build; a crash of its session in Node, Electron and browsers | A script error is captured in debug exports alone, and no error is a crash | GD-041, GD-042 |
| The end of a run | Off, Electron only | On, everywhere but the web and dedicated servers | GD-046 |
| Crash-free sessions on the web | Measured | Not measured | GD-047 |
| The default redaction | Shapes of JavaScript's messages | Shapes of Godot's | GD-044 |
| Session in a browser | Shared by the tabs, continued by a new page | One for each load | GD-021 |
| Activity | Events, captures, submissions, return | And the player's input | GD-022 |
| Runs on behalf of others | Server mode in Node | None | GD-055 |
| Filters | Two for crash, one of them asynchronous | One, synchronous | GD-013 |
| Crash reports as a page closes | At the next page | With the events, within 60 KiB | GD-034 |
| Progress of an upload | 0 to 1 | 0, then 1 | GD-073 |
| Redirects | Followed | Refused, outside a browser | GD-031 |
| The support secret on a shared page | Kept | Kept, or for the run alone if the project says so | GD-082 |
| Nobody is signed in | `getUserToken` gives `null` | `get_user_token` gives `false` | GD-081 |
| What a reply may contain | Markdown, for the application | And a safe conversion for Godot's text | GD-084 |
| Shared rules | Bundled from the server's code | Written again, held by examples | GD-100 |
| Kinds of number | One | Two, with `get_int` | GD-062 |
| Pictures too large | Refused | An `Image` is made to fit; a file is refused | GD-071 |
| The browser's name and version | Sent | Not known, and not sent | 9.3 |
| Queues | One for an application's crashes, and one for its events | One for each database | 9.4 |
| An image that cannot be loaded | `loadImage` rejects | It gives a reason | 9.6 |
| Hooks and properties after `close` | A new client starts without them | They stay; attributes do not | 9.1 |
| `flush` in the first frame | Waits for its store | Waits for the frame, within its time | 9.6 |
| Several tabs of a page | One asks for all, of config and of support | Each asks for itself, but for config at a launch | GD-063, GD-080 |
| `submit` while a picture is on its way | Sent without it | Waits for it, and fails with its reason | GD-073 |
| A submission pushed out of a full queue | Its session stays as it was | Its session has failed, with `network_unavailable` | GD-070 |
| Options that do not exist | Told by TypeScript | Told once in the console | GD-013 |
