# Inlet — Flutter SDK PRD

## Document Status
**Status:** Built, not published. Release 17 (section 15). What only a device can show is still to be tried (`docs/flutter-release-checklist.md`).
**Product:** Inlet — `inlet_flutter`, the client SDK for applications made with Flutter
**Language:** English
**Foundations:** Keys, the SDK's packaging and transport (FD-010 to FD-014), the cross-origin routes (FD-015), the shared SDK identity (FD-016), the proof of who a person is (FD-036), deployment and brand are on the Foundations PRD and are not repeated here.
**Capabilities:** What each module does is specified in the PRD of its capability: Crash Reports 6 (CR-090 to CR-120), UX Analytics 6 (AN-220 to AN-242), Remote Config 6.12 (RC-110 to RC-129), Feedback Collection 25 (FR-190 to FR-211) and Customer Support 6.13 (SU-160 to SU-169). This page says how those requirements read in Flutter, and where they differ. Where it says nothing, they hold.
**Sources:** the product owner's request of December 29, 2026 (section 14), `inlet-sdk` 0.6.0 and its README, the Godot SDK PRD and what building it taught, the source of Flutter 3.44, released applications tried on Android, in Chromium and with obfuscation (section 14), Flutter's, Dart's and Android's documentation, the competitor research in Appendix A, and the Inlet codebase and PRDs.
**Notion page:** https://app.notion.com/p/445d33dfffca8139a4cbff451c594138
**Repository mirror:** `docs/prd/flutter-sdk.md`
**Last revised:** December 29, 2026

> **Positioning in one line.** What `inlet-sdk` gives a JavaScript application, for a Flutter one: one package, one call before `runApp`, five modules, on the six platforms Flutter has. It has no native code of its own, and it never says that an application is healthier than it can tell.

## 1. Summary
Flutter makes one application for phones, computers and the web. Inlet can receive its crashes, usage, feedback and support messages today, over HTTP and by hand. `inlet_flutter` is the package that does it: **crash**, **analytics**, **config**, **feedback** and **support**, the modules `inlet-sdk` and `inlet-godot` have.

A team adds the package, gives it an address, a publishable key and the IDs of its databases in `main`, and has its first report. The names are those of `inlet-sdk`, since Dart writes them the same way. What the application shows is its own: the modules give values that a widget can listen to.

Nothing changes on the server. No route, field, role, key or notification is added.

## 2. Problem
- **Flutter applications fail without dying.** An error in a widget paints a grey box; one in a callback is printed and forgotten. The team hears of neither. When native code brings the process down, Dart does not run any more, and nothing is said at all.
- **What Flutter says quotes what people typed.** A failed `int.parse` holds the whole text, a failed `jsonDecode` the document, a missing method the value it was called on. A reporter that sends messages as they are sends that.
- **A released application hides where it failed.** Built as Flutter recommends, with its symbols apart, a stack trace is a list of numbers, and on the web the names are two letters long. Both change with every build.
- **What exists asks for several vendors, most with native code.** Crashlytics needs Firebase and has no web. Sentry has no configuration and no usage. Few say what they collect by default (Appendix A).

## 3. Goals and Non-Goals
### 3.1 Goals
- Give a Flutter application every client-side feature of Inlet, with the behaviour documented for `inlet-sdk` and its names.
- Go from an empty project to a first report, session and config value in ten minutes, with one call.
- Work on Android, iOS, macOS, Windows, Linux and the web, WebAssembly included, from one package without native code of its own.
- Let a developer read the stack trace of an obfuscated release, without sending code or symbols anywhere.
- Never throw into the application, hold a frame, or break its tests.
- Keep three SDKs alike: the shared rules are held by the same examples (Godot SDK GD-100).

### 3.2 Non-Goals
- Drawing an interface. As in the other two SDKs, no module draws. The example application holds screens to copy (FL-090).
- Reading native crashes of Swift, Kotlin, C++ or a plugin. The SDK says that a run ended without leaving, not where (FL-046).
- Symbolication on the server, and the upload of symbols (Crash Reports 3.2).
- Capturing by itself a screenshot, a recording, printed lines, requests, taps or the names of routes.
- Dart without Flutter: a server or a command-line tool. A Node server has `inlet-sdk`; any other has the API.
- Wrappers for one way of managing state. The values are Flutter's own `ValueListenable`, which all of them take.
- Push notifications for answers of the team.

## 4. Concepts
- **Package:** `inlet_flutter`, on pub.dev, the only thing added to a project.
- **Module:** `Inlet.crash`, `Inlet.analytics`, `Inlet.config`, `Inlet.feedback` or `Inlet.support`. Each targets one database.
- **Snapshot:** An unchangeable value that says all there is to draw, held by a `ValueListenable`.
- **Debug, Profile, Release:** Flutter's three ways to build. `flutter run` makes a debug build.
- **Uncaught Error:** What Flutter gives to `FlutterError.onError`, to `PlatformDispatcher.onError` or, on the web, to the zone the application runs in and to the page.
- **Plain Trace, Coded Trace:** A stack trace with names, and one of an application built with `--split-debug-info`, which has addresses in their place.
- **Example:** One case of a rule every SDK must apply alike, written once by the TypeScript code (Godot SDK, section 4).

## 5. Primary User Journeys
### 5.1 Integrate
1. The developer runs `flutter pub add inlet_flutter` and, where the README says so, allows the network on Android and macOS (FL-003).
2. In `main`, they call `Inlet.init` with the address of their Inlet, a publishable key, the application's version, the IDs of the databases they use, and `app: () => runApp(const MyApp())`.
3. They run the application, in debug or in release. Errors are reported, and with an analytics database, sessions; in a release, unclean ends too.

### 5.2 An Application That Asks First
1. Analytics starts with `enabled: false`, and config with `installationId: false`.
2. The first screen asks, and the application keeps the answer. On yes, and at every later start, it calls `Inlet.analytics.setEnabled(true)` and `Inlet.config.setInstallationIdEnabled(true)`. On a later no, `setEnabled(false, forget: true)` and `setInstallationIdEnabled(false)`.
3. Until yes, no installation ID exists and no event is sent.

### 5.3 A Report From an Obfuscated Release
1. A report arrives whose frames are numbers. It says for which build and architecture.
2. The developer copies its trace into a file and gives it to Dart's own decoder with the symbols they kept from that build.
3. They read the function and the line. Nothing left their machine for it.

### 5.4 Change a Screen Without a Release
1. The first screen waits for `Inlet.config.ready(timeout: …)` behind the splash screen, and reads `Inlet.config.getBoolean('new_checkout', false)`.
2. The team publishes a value for version 2.4 and above. People get it at their next launch, or at once where the parameter is live, on a widget that listens.

### 5.5 Write and Be Answered
1. "Help" opens a conversation. A `ValueListenableBuilder` draws its snapshot.
2. The person attaches a picture they chose, sends without a network, and closes the application.
3. The message leaves at the next start. The answer is there, with a mark on it, the next time they look.

## 6. Functional Requirements
### 6.1 Package and Start
- **FL-001:** The SDK shall be one Flutter package in Dart alone: no plugin class, no Kotlin, Swift, C++ or JavaScript file, no generated code and no build step. It shall depend on `path_provider`, `web` and `crypto`, all of the Dart and Flutter teams, with the widest ranges that work, and on nothing else; the first of them brings small libraries of its own into a build. It shall run on Android, iOS, macOS, Windows, Linux and the web, compiled to JavaScript or to WebAssembly.
- **FL-002:** It shall support the stable releases of Flutter of the twelve months before its own, the oldest being 3.41 for the first. It may raise that in a minor version of its own.
- **FL-003:** The README shall say, at the first step, that Flutter's template allows the network on Android in debug and profile builds alone, and on macOS for no request that an application makes, and what to add for each. Since a request that is not allowed fails on Android and macOS as one without a network does, the SDK shall, after a first failed lookup, try once to open a connection to the device itself, which tells the two apart, and say in the console which line is missing.
- **FL-004:** `Inlet.init` shall take a base URL, a publishable key, the application (version, optional build, optional ID), optionally the user ID, and one set of options for each module, with the database it targets. A module without options does not start. It shall be called once, before `runApp`, return at once, and need neither `await` nor a binding made before it. It shall start in the order crash, analytics, config, feedback, support, so that what fails afterwards is seen. It makes no binding while `app` is given: it looks for one once `app` has run, so that an application keeps its own. Without `app`, it makes Flutter's, in the zone of the call, unless there is one.
- **FL-005:** `init` shall accept `app`, a function that it runs last, once for each call of `init`, whatever else it refused, so that a wrong key never keeps an application from opening. On the web, where Flutter gives `PlatformDispatcher.onError` no error of a timer or a future, it runs in a zone that hears of them, may be asynchronous, and must make the binding itself, or what the binding starts is outside that zone. There the SDK also listens to the page's own `error` event, for errors with a frame of the application's script, which as WebAssembly say that something failed and no more. On every other platform, and under a test, `app` is called as it is, without a zone, which would keep errors from other tools. The README says that a web application needs `app`, and how.
- **FL-006:** The version shall be required, since Dart cannot read it without native code. Besides `release`, `init` shall accept `readRelease`, a function that gives it later, called once the binding is there, for `package_info_plus`, which needs one. It is called in the zone of `app` as soon as there is a binding: when the synchronous part of `app` has returned, else at a later call of the SDK, and at the latest when the future of `app` ends, where the SDK makes one if there is none. An asynchronous `app` makes its binding before its first `await`, as the README shows, or a wait for the configuration in it would run out. What is captured and tracked until the version is known is kept, on the device too, and takes the version when it is read, in that run or the one after. A `readRelease` that throws, gives an empty version or has not answered in ten seconds is said in the console and never thrown: the modules do not start, and what waited is dropped as `disabled`, but for a message to support, which a person wrote and which waits for the next run. The README shows both, and `--dart-define`.
- **FL-007:** A secret key, an empty version, a wrong prefix and an address that is none shall throw an `ArgumentError` in a debug build, as `inlet-sdk` does, so that the developer cannot miss it. In a profile or release build they shall keep the module from starting, say so once in the console, and throw nothing: a value read at run time shall never keep an application from opening. A call to a module that has not started does nothing, gives what a disabled one gives, and says so once.
- **FL-008:** A second `init` shall warn and change nothing but run its `app`. `Inlet.flush(timeout: …)` sends what waits of every module. `Inlet.close()` ends every module: it writes what waits, tries to send it for two seconds, gives the error handlers back to whoever had them, and ends. After it `init` may be called again, in the same run and with other databases, and nothing that waited is lost. A hot restart is a new start, and a hot reload is none.
- **FL-009:** A debug build shall report as any other, so that a version under test can be tested whole, as `inlet-sdk` does. One thing is off by default there, the unclean end (FL-046): a developer stops an application by killing it, and each time would be a crash; `uncleanExit: true` watches a debug build too. The README shall show how a team keeps its own runs apart from people's, with the key and the database IDs of a project of its own where `kDebugMode` is true, since Inlet has no label of environment. A debug build keeps its files apart from those of the others.
- **FL-010:** Under a test, the package shall start no timer, install no handler and no zone, write no file and make no request; `init` shall throw nothing and replace the one before; config answers its `defaults`, forms and conversations are empty, and every future ends. A test is known by the variable that `flutter test` sets, in a browser by the test environment of Flutter's own web engine, and on a device by a test's binding, there when `init` is called; without one it is a run. `runInTests: true` makes it a run like any other, for an integration test against a real Inlet. The README shall say it.
- **FL-011:** The package belongs to the main isolate. A call from another shall do nothing and say so once. `Isolate.run` and `compute` give their errors to whoever awaits them; for `Isolate.spawn` the README shows the lines that pass them on. Android may run `main` again in the same process, after a person went back and returned, and an application added to a native one may have several engines: each is a run of its own (FL-034). A handler of push messages or a background task runs Dart that nobody sees: the README says not to call `init` there.

### 6.2 Conventions
- **FL-012:** Everything that exists in `inlet-sdk` shall have its name, options, reasons, statuses, codes and default values here, unless section 9.2 says otherwise. Every public class, function and option shall have its documentation comment, which pub.dev shows.
- **FL-013:** Results, snapshots and options shall be unchangeable classes with typed fields, and statuses and reasons enumerations whose `code` is the string of `inlet-sdk`, but for the reasons a server may add, which are strings. Data that belongs to the application or its team — params, context, tags, attributes, config values and answers — shall pass through untouched.
- **FL-014:** What changes over time and can be drawn shall be a `ValueListenable`: the snapshot of a feedback session, of the conversations and of one conversation, and the values of config. What happens shall be a broadcast `Stream`: `sent`, `dropped`, `updates`, `errors`, `debugMessages`. A value changes at once, and those who listen are told in a microtask, never inside the call that changed it, so that `markRead` in `initState` harms nothing. Both speak on the main isolate, and never after what they belong to was closed.
- **FL-015:** What `inlet-sdk` asks through a callback is a function here: `redaction`, `getUserToken`, and one `beforeSend` for each module that has one, synchronous, which receives the payload as a map with the fields of `inlet-sdk` and may return it, a changed copy or `null`. The bounds are enforced again on what it returns. A `beforeSend` that throws lets nothing leave, with the reason or status its module has for it; a `redaction` that does gives `<redacted>`; a `getUserToken` that does, no token yet. What they threw is said through `debugMessages` and never captured.
- **FL-016:** Nothing the SDK does shall throw into the application or reach its error handlers, and no future it gives shall end in an error: a failure is a value (FL-013). Its warnings are printed once each in debug and profile builds, and go to `debugMessages` in all. Four are printed in every build, since without them a release says nothing at all: a module that did not start and why (FL-006, FL-007), a permission that is missing (FL-003), a key or a database that the server refused, and an address that never answered or redirects.
- **FL-017:** Times that a project gives shall be `Duration`s. Fields of an envelope, an answer or a snapshot keep the unit their name says.

### 6.3 Identity and Consent
- **FL-020:** The modules shall share the one identity of Foundations FD-016. The user ID is set for every module at once, with `userId` at `init` or `Inlet.setUserId(id)`, and cleared with `null`; `Inlet.reset()` is the sign-out (UX Analytics AN-226). `identity: false` is an option of the crash, feedback and support modules, as in `inlet-sdk`.
- **FL-021:** On computers, a session shall begin with every run. On Android and iOS it shall begin when a run is first in front of a person, so that one which the system started for a message in the background is none. `app_installed`, `app_updated` and `app_started` wait for that moment. What is tracked or captured before it is written at once without a session, takes the one that begins, behind those events, if it has not left by then, a crash report within five seconds, and in a run that is never in front leaves without one. Otherwise the rules of FD-016 hold, as for `inlet-sdk` on React Native and in Electron. On the web, a session shall be shared by the tabs of an origin and go on after a page is loaded again, as in `inlet-sdk/analytics/browser`.
- **FL-022:** Activity shall be what FD-016 says, a return to the foreground included: taps are not observed. An error that the module captures by itself is none (Godot SDK GD-022).
- **FL-023:** The SDK shall never read the model or the name of the device, an advertising or a vendor identifier, an account, a network address, or the text that Android and Apple's systems give for the build of the system beside its version (9.3). Every ID is random, from `Random.secure`.
- **FL-024:** Without an enabled analytics module, no identity shall be written, apart from the installation ID of the config module, which `installationId: false` prevents (Remote Config RC-119), and what a queued report, submission or message carries. While analytics is disabled, its opt-out is the only thing it writes. A stored no wins over the default; `enabled: true` given at `init` overrides it, as AN-225 says; and starting with `enabled: false` is not the person's choice and writes no opt-out.
- **FL-025:** `setEnabled(false, forget: true)` shall forget as AN-225 says, for every module, those that never started included, and in every database's queue and in the marks of earlier runs (Godot SDK GD-024).
- **FL-026:** Android and iOS copy an application's files to a new device by themselves, and with them the installation ID and the secret of Customer Support: two devices would count as one, and one person's conversations be on both. On Android the SDK shall keep its files in the folder that the system never copies, `no_backup`, beside the one that `path_provider` gives. On iOS that takes a native line, which the README gives with its reason.

### 6.4 Transport and Storage
- **FL-030:** One transport shall serve every module under Foundations FD-012, with its sizes of batch and queue, its pause for a `429`, its waits between tries and its end once the server has answered. Outside the web it uses Dart's own client, so that an application's `HttpOverrides`, for a proxy or a pinned certificate, hold for it; on the web, `fetch`. It names its sender `inlet_flutter` and its version, outside the web.
- **FL-031:** No redirect shall be followed, on any platform: the next address would receive the proofs of Customer Support. One is reported as `network`, with a message that says that the base URL is not the final one. A browser does not always tell a redirect from a lost connection: there the SDK asks `/v1/health`, without any header of its own, after a first failure, which tells.
- **FL-032:** What waits shall be kept in the places of section 9.4. A crash report shall be written before the handler that saw the error returns; events at most a second after they are tracked; and everything when the application is hidden or closed. A file shall be written beside the one it replaces and renamed over it. One that cannot be read is ignored, never an error.
- **FL-033:** What was tracked, captured or written before the folder is known shall wait in memory, in order. Where the device refuses to store, everything stays in memory, `debugMessages` says so, and events are marked `ephemeral`.
- **FL-034:** Every run shall have a mark, on every platform, whatever modules it uses, touched each minute and removed when it leaves; FL-046 only decides whether a dead one is reported. Two runs may be open at once, as two windows of a desktop application, two tabs, or two engines. A run that Android or iOS detaches from its window, as the back button does, has left: it writes, removes its mark, and puts it back if it is shown again, and the next run takes what it left, in the same process too. Each run sends what it wrote itself, and takes what another left only once that one is known to be dead, and then all that belongs to one conversation or to none.
- **FL-035:** When the application is hidden, the SDK shall write what waits and begin to send it, within the time the system leaves: on the web with requests that outlive the page, up to 60 KiB of events and crash reports (UX Analytics AN-232). What did not leave goes at the next start. What the application records in its own handler of that moment, which may run after the SDK's, is written and sent as well.
- **FL-036:** Analytics, config and support shall read `/v1/health` before their first other request, and where the deployment does not list the capability, keep what waits and ask again after ten minutes; crash and feedback do not wait for it (Godot SDK GD-036). While it has not answered at all, a message sent, a `refresh` and a return to the foreground ask again at once.

### 6.5 Crash
**What is captured**
- **FL-040:** The module shall offer `captureException(error, {stackTrace, …})`, `captureMessage`, `captureReport`, `setTag`, `setTags`, `setEnabled`, `flush`, and the streams `sent` and `dropped`, with the options of CR-090 to CR-108. Without `stackTrace` it takes the one that an `Error` holds, and else that of the call.
- **FL-041:** Unless `installHandlers: false`, it shall capture what reaches `FlutterError.onError`, `PlatformDispatcher.onError`, and on the web the zone and the page of FL-005, and then call the handler that was there before, with the same answer to Flutter, so that another tool and the console go on as they did. One error object, thrown at one place, is reported once within a minute, through however many of them it passes. The zone passes each error on to the one around it, which the page then tells as an event of its own, with another object or none: the SDK counts what it passed on, and skips as many. What Flutter calls silent, such as a picture that did not load, is not captured.
- **FL-042:** An error while a widget is built, laid out or painted shall be of kind `render-error`, and any other uncaught one `exception`; both with `handled` true, because the application goes on after it. Neither ends a session as crashed, as in Godot (Godot SDK GD-042).
- **FL-043:** The type shall be the name of the error's class, without the underscore of a private one. Where names were replaced, by the web's compiler or by `--obfuscate`, which the SDK sees when a class it knows does not print its own name, it shall name the classes of Dart and Flutter that it knows by asking what the error is, and call any other `Error` or `Exception`. An error of JavaScript itself has the name it gives itself, as `TypeError`.
- **FL-044:** A message shall go through a redaction policy, with the four of `inlet-sdk` (CR-094, CR-113, CR-117). The default knows the sentences of Dart and Flutter and keeps their constant words; whatever they quote — the text that was parsed, the document, the receiver of a call, an address, a host — is left out, also what follows on further lines. A name of a class or of a member stays, but where names were replaced (FL-043) it becomes `<name>`, so that a message is the same in two builds; so does the code of a `PlatformException` that is written like an identifier stay. A number that was given as a value is `<n>`; bounds, positions, statuses and the number of a system's error stay, and the system's text does not. What an application's own error says is `<redacted>`, as in `inlet-sdk`.
- **FL-045:** An error repeated at every frame shall cost at most 0.5 ms each time after the first: the same type, message and first frame within a minute is dropped, and told to `dropped` once. At most 30 different errors a minute that the module hears by itself are looked at, and 200 captured by hand; what is past that is told once as `queue-full`. The limits of the client (CR-099) apply after.

**Where it happened**
- **FL-050:** A plain trace shall give frames as CR-093 says: a file by its `package:` path, in-app when it is of the application's package or of one named in `appPackages`; every other package is `<external>` and keeps its function, `dart:` files included. The application's package is the outermost one in the stack of the call of `init`, which is the one that holds `main`, also where a package of the team's own calls `init` for it; a debug build says which it took. Lines that mark an asynchronous gap are left out.
- **FL-051:** A coded trace shall give one frame for each address of the application's code, in-app, whose function is its offset, `+0x14a38b`. Reports of one place in one build therefore group together, and the same place in the next build makes another group: the README says it where it is read first, and that a build without `--split-debug-info` does not have it.
- **FL-052:** With a coded trace, the report's context shall hold, under `flutter`, the build ID, the architecture and the trace in the form that Dart's decoder, `native_stack_traces`, reads. Its addresses are counted from the start of the application's own library: no process, thread or address of the memory. It holds the first frames that fit in 6 KiB, and is shortened, or left out, before a report is refused for the size of a context that the application gave. The README shall show the command, and say that `flutter symbolize` holds an older decoder from Flutter 3.47 on, which reads no trace of those versions.
- **FL-053:** On the web, frames shall be the compiled file by its base name with its line and column, or for WebAssembly the function's number and offset, in-app when they are of the script that holds the call of `init`. The compiler's own throwing functions are left out, and parts that are loaded later are in-app. Never the address of the page or of the script.
- **FL-054:** An envelope shall carry the platform `other`, the runtime `flutter` with its version, the operating system (9.3) and the release. Nothing else is ever added by itself: printed lines, the widget tree, the names of routes, the values that Flutter's diagnostics hold, environment variables, and paths of the build machine or of the person's device.

**The end of a run**
- **FL-046:** Other than for the web, the module shall report a run that ended without leaving, as kind `unclean-exit` with how long it had lasted (CR-116). It is **on** by default in a profile or release build, unlike in Electron, because nothing in Dart sees native code die, and off in a debug build (FL-009); `uncleanExit` says otherwise. On Android and iOS a run is watched from the moment it is first in front of a person. The mark (FL-034) rests while a phone keeps the application hidden, where ending it is ordinary, and counts again when it returns; it holds the number of the process, and on a phone one of another process, found at the start, is of a dead run, and one of the same process is not; a number that the system gives a second time only puts this off to the next start. A hot restart is no unclean end. On computers, the rules of the Godot SDK's GD-046 tell a dead run from another window. The report goes to the database of the build that ended, and carries of the identity what CR-119 allows.
- **FL-047:** `app_started` shall say `crashReporting` true only when the crash module is enabled and FL-046 watches the run. On the web it is therefore "not measured".
- **FL-048:** An application that ends itself with Dart's `exit` shall call `await Inlet.close()` first, or it is taken for an unclean end. The README says so, and lists the ends that are not crashes and are counted: a battery that ran out, a task manager, a system that needed the memory of an application in front, a profile run that a developer stopped, and an application that asks a question for over a minute before it ends and does not await `close`.

### 6.6 Analytics
- **FL-060:** The module shall offer `track`, `screen`, `setAttribution`, `setExperiment`, `setEnabled`, `getInstallationId`, `getSessionId`, `flush` and the stream `dropped`, with the options of AN-221. It has the device mode alone.
- **FL-061:** A param shall be a `bool`, a finite `num` or a `String`. An event with any other is dropped with the reason `bounds`, as in `inlet-sdk`, and the param named through `debugMessages`. An enumeration is not turned into its name by itself.
- **FL-062:** No screen is sent by itself. The README shall show a `NavigatorObserver` of ten lines that calls `screen` with names the application chooses, and say why the package has none: a route's name may hold an order's number or a person's.
- **FL-063:** The standard events and their params are those of AN-228 and AN-229: `launch` is the start of a run (FL-021), or on the web of a page that began the session; `resume` a return after it expired; `reset` a sign-out. The version that `app_updated` compares with is the package's own.

### 6.7 Config
- **FL-070:** The module shall offer `ready`, `get`, `getBoolean`, `getNumber`, `getInt`, `getString`, `getJson`, `getAll`, `getDetails`, `getExperiments`, `activate`, `refresh`, `setAttributes`, `setInstallationIdEnabled`, `getInstallationId` and the streams `updates` and `errors`, with RC-111 to RC-129. `get` gives an `Object?`, `getNumber` a `num`; `getInt` takes a remote value without decimals, and otherwise gives the default and reports `type-mismatch`. Besides, `Inlet.config.values` is a `ValueListenable` of the active values, which changes when they do. Listening to it, or reading it, is no read under RC-114, so that a widget which draws them does not keep the first answer from applying.
- **FL-071:** The defaults shall be a constant map in the code, or what the application read from the JSON file that Inlet exports. The Integrate tab shall offer them as Dart (section 8).
- **FL-072:** A launch shall be a run, and on Android and iOS also a return after thirty minutes in the background; on the web, a page load (RC-114). While the application is hidden nothing is fetched.
- **FL-073:** The README shall show the first screen that waits, `await Inlet.config.ready(timeout: const Duration(milliseconds: 1500))`, and say what a read before it costs (RC-114).

### 6.8 Feedback
- **FL-080:** The module shall offer `getForm`, `refreshForm`, `createSession` and `flush`. A `FeedbackSession` is the controller of FR-193 to FR-200: `snapshot`, `setAnswer`, `next`, `back`, `validatePage`, `addScreenshot`, `removeScreenshot`, `submit`, `abandon` and `dispose`. Leaving the screen during a submission stops nothing that was sent; leaving it before, or `abandon`, sends no picture any more.
- **FL-081:** `addScreenshot` shall take the bytes of a picture, with what `image_picker` and `file_picker` give shown in the README, or a `ui.Image`, which is encoded as PNG and made smaller until it fits the question's bytes and the platform's 25 million pixels. Bytes are checked and sent as they are, and refused when they are too many: Flutter has no encoder for the smaller formats.
- **FL-082:** The README shall show how to take a picture of the application itself, with a `RepaintBoundary` around it, and say what is not in it: a map, a web page or a video drawn by the system.
- **FL-083:** `progress` of an upload shall go from 0 to 1 as the bytes are taken by the connection. On the web it is 0 until the upload is done, and 1 then: what tells more there follows redirects, with its headers (FL-031).

### 6.9 Support
- **FL-084:** The module shall offer `openConversation`, `conversation`, `snapshot`, `refresh`, `setAttributes`, `forget`, `flush` and the stream `errors`. A `Conversation` offers `snapshot`, `send`, `discard`, `addImage`, `removeImage`, `loadImage`, `markRead`, `rate` and `release`, which takes back the pictures that were not sent. A picture leaves with its message, when the person sends it, and is `added` until then. As in `inlet-sdk`, a snapshot that something listens to is what is asked for, under SU-167: a widget that is gone has stopped listening. One that is covered, by another route or in the other tab of a stack, has not, and the README shows how it stops.
- **FL-085:** `getUserToken` shall be a function that gives a `Future<String?>`, `null` for nobody signed in, as in `inlet-sdk`. One that throws is SU-164's failure to get a token, and messages wait.
- **FL-086:** The secret of the device shall be kept as SU-165 says: on phones in the application's own folder, on computers in a file that its user alone can read, made so before anything is in it, where the system knows such a thing, on the web in `localStorage`, or for the page alone with `keepSecret: false`, for a page that shares its origin.
- **FL-087:** `loadImage` shall give the bytes, and whether the server took them for a picture. The README shall draw them with `Image.memory` and a `cacheWidth`, and say never to open any other file by itself (SU-162).
- **FL-088:** `replySpan(markdown, {onLink, …})` shall turn a reply into an `InlineSpan` with the marks a reply may have, links of `http`, `https` and `mailto` alone, and no picture. A link is a widget inside the text, which can be reached with a keyboard and by a screen reader and leaves nothing for the application to dispose of; at most a hundred in a reply are, and the others are text. Without `onLink` the address is written beside its words. Marks that turn the direction of a text are left out. A person's words are plain text and are drawn with `Text`. The README shall say to open a link outside the application.
- **FL-089:** The intervals of SU-167 shall hold while the application is in front of the person, and stop while it is hidden.

### 6.10 Documentation and Example
- **FL-090:** `example/` shall be one application that runs on the six platforms against any Inlet: consent, a form with every type of question, support with a conversation and pictures, a config value that changes, buttons for each kind of error, and a view of what the SDK sends. It uses Material and no other package but `image_picker`, `package_info_plus` and `url_launcher`, works with a keyboard, a screen reader and twice the text size, and its screens may be copied.
- **FL-091:** The README shall have the order of that of `inlet-sdk`: install, the five modules, what is sent, delivery, options and errors for each, then the web, phones, computers, tests, other isolates, and the table of what differs. Every snippet in it shall be analysed and run by a test, and every option in its tables shall exist in the code, and the reverse. No snippet, pasted as it is, shall give a consent. It shall also say what an application that is offline for weeks loses, as the Godot SDK does (GD-091), and that other tools set their handlers before `init`.
- **FL-092:** It shall list what an application must declare to the App Store, in its privacy manifest and to Google Play, module by module, with the network address that Inlet records with a submission (Feedback Collection FR-062), as the Godot SDK does (GD-092), what goes to `localStorage` on the web without the consent switch, and what an application for children turns off.
- **FL-093:** Wherever the interface shows how to integrate, there shall be Flutter, consent first (UX Analytics AN-186). `docs/USING-INLET.md` shall say where a Flutter application begins, and `README.md` and `docs/API.md` name the package where they name the Godot addon.

### 6.11 Conformance and Versions
- **FL-100:** The rules of the Godot SDK's GD-100 shall be written in Dart and held by the same examples, from the same files. Dart's texts are counted, and its regular expressions read, as JavaScript's, but its own functions differ in small things — what it trims, the lower case of some letters, how it writes a whole number that has decimals — for which cases are added to the examples, half a surrogate pair included. Those that Godot's texts cannot hold are in a file of their own, `halves.json`.
- **FL-101:** Continuous integration shall run the analyser at its strictest, the unit tests and the contract tests against a real Inlet, on the oldest and the latest Flutter supported, and on one between them. The example shall be tried in Chromium, Firefox and WebKit, as JavaScript and as WebAssembly, on an Android emulator in release, and on an iOS simulator, which takes debug builds alone; the trials that need a machine with a display or an emulator are run before a release. What only a device can show is on a checklist, run before each release and kept with its results.
- **FL-102:** `inlet_flutter` shall have its own version and changelog, follow semantic versioning, and send its version with everything. pub.dev does not let a version be deleted: a first one is published as `0.1.0` once the whole checklist has passed.
- **FL-103:** Publishing on pub.dev is the product owner's, under a publisher whose domain is verified.
- **FL-104:** From Release 17 on, GD-105 of the Godot SDK holds for three SDKs: a capability that adds or changes a client module says what it is in each. In-App Messages is the first.

## 7. API Contract Direction
No route, field, header, status or permission changes. The modules call the client routes of each capability with the publishable key, as section 7 of the Godot SDK PRD lists them. A web build adds no header but the five that the server allows across origins (Foundations FD-015).

The SDK names itself `inlet_flutter` in the field where `inlet-sdk` names itself. The crash platform is `other`, with the runtime `flutter`.

## 8. User Interface
- **Integrate**, of the five kinds of database, gains Flutter beside Godot: the call in `main`, with the fields of that database filled in, and analytics off until the person agrees.
- For config, "Defaults" is offered as Dart too: a constant map, from the values the TypeScript object is made of today.
- A crash report shows the runtime `flutter` and its version where it shows one. The trace of FL-052, which is one line among the report's context today, is drawn as a block of its own with a button that copies it. Nothing else changes.

## 9. Data Contracts
### 9.1 Options
Of `init`: `baseUrl`, `publishableKey`, `release` (the version of the application, its build and its ID) or `readRelease` (FL-006), `userId`, `crash`, `analytics`, `config`, `feedback`, `support`, `runInTests` (off), and `app`, the function that runs the application (FL-005).

Those of each module are the options in the tables of `inlet-sdk`'s README, with the same names and defaults, unless 9.2 says otherwise, and these:

| Option | Default | |
| --- | --- | --- |
| `CrashOptions.appPackages` | the package that holds `main` | FL-050 |
| `CrashOptions.uncleanExit` | `true`, but `false` in a debug build | FL-046 |
| `CrashOptions.installHandlers` | `true` | FL-041 |
| `SupportOptions.keepSecret` | `true` | Web only (FL-086) |

### 9.2 Names That Change
| `inlet-sdk` | `inlet_flutter` | Why |
| --- | --- | --- |
| One import per module and runtime; `init` and `getClient` of each | `Inlet.init` once, `Inlet.<module>` | One package for every platform, as `inlet-godot` |
| `crashDatabaseId`, `feedbackDatabaseId`, `analyticsDatabaseId`, `databaseId` | `databaseId` | One word for one thing |
| `release` (crash), `app` (the others) | `release` | One version for every module; `app` is what runs |
| `setUser`, `setUserId` on each module; analytics' `reset` | `Inlet.setUserId`, `Inlet.reset` | They set the same thing |
| `userId` of analytics, config and support | `userId` of `init` | As above |
| `appRoots` | `appPackages` | What a trace of Dart names |
| — | `getInt` | Dart has two kinds of number, as Godot |
| `getSnapshot` and `subscribe` | `snapshot`, a `ValueListenable` | Flutter's way |
| `onSent`, `onDrop`, `onUpdate`, `onError`, `debug` | streams `sent`, `dropped`, `updates`, `errors`, `Inlet.debugMessages` | Dart's way |
| `timeoutMs`, `flushIntervalMs`, `refreshIntervalMinutes` and their like | `timeout`, `flushInterval`, `refreshInterval` | `Duration` |
| `beforeSendSync`, `beforeSend` | `beforeSend` | One path, as `inlet-godot` |
| `dedupe: false`; `perFingerprintMs` | `dedupe: null`; `perFingerprint` | A duration, or none |
| `captureReport({…, previousRun: true})` | `captureReport(…, previousRun: true)` | Named arguments |
| `setEnabled(false, {forget: true})` | `setEnabled(false, forget: true)` | Named arguments |
| `installNodeHandlers`, `installBrowserHandlers`, `installReactNativeHandlers` | `installHandlers` | One runtime |
| `Blob`, `File`, `{uri}` | `Uint8List`, `ui.Image` | |
| `close` of each module | `Inlet.close` | |
| `store`, `persistenceDir`, `maxStoreBytes`, `fetch`, `random`, `Platform`, `AppState`, `mode`, and Electron's options | — | Flutter has them, or they are of a runtime it is not |

### 9.3 Context
| Field | Value |
| --- | --- |
| Platform, for analytics, config and support | `android`, `ios`, `macos`, `windows`, `linux`, `web` |
| Operating system | `Android`, `iOS`, `macOS`, `Windows`, `Linux`; on the web the browser's host and its version, as `inlet-sdk` tells them |
| Its version | What a person reads: `15`, `26.5`, `10.0.26100`. On Android the system's own release number, read from the C library, and never Dart's text, which holds the build. On Apple's systems, without the build that stands behind it in parentheses. On Linux the distribution's, from `/etc/os-release`. Absent wherever it does not begin with a number |
| Architecture, for crash | That of the build; absent on the web |
| Runtime | `flutter`, `3.50.4`. On the web, for analytics and support, the browser and its version, as `inlet-sdk`; a config fetch names none. The server keeps no SDK's name with an event: the application's ID tells a Flutter page from another, and the README says to give one |
| Locale | The first of the person's languages, as a BCP 47 tag |
| Application | Version, build, ID |
| `sdk` | `inlet_flutter` and its version |

### 9.4 What Is Stored, and Where
In the application's support folder, or on Android in the one beside it that is never copied to another device, under `inlet/`, or `inlet-debug/` for a debug build: what section 9.4 of the Godot SDK PRD lists. On the web, the same in `localStorage` under keys that begin with `inlet_flutter:`. A page that uses `inlet-sdk` as well counts as two installations.

- What waits, the config answers and the secret are kept apart for each pair of base URL and database ID.
- Bounds are those of FD-012, and at most 5 MB in all, or 2 MB on the web: past it, the oldest events go first, then the oldest crash reports. The person's no, the installation ID and the secret are always written, but on a disk that takes nothing at all.
- Pictures are never written.
- What is read back is JSON, checked against the shape it should have. What does not fit is ignored.

### 9.5 Budgets
On the slowest device of the checklist, in a release build:

| What | Budget |
| --- | --- |
| `Inlet.init`, until it returns | 5 ms |
| `track`, `captureMessage`, a config read | 0.1 ms, 0.5 ms, 0.01 ms |
| Any one piece of the SDK's work on the main isolate, a flush of 50 events included | 4 ms |
| An error that repeats | 0.5 ms |
| While nothing happens | No timer that repeats, but the mark's each minute and those of SU-167 and RC-116 |
| Added to an arm64 release, all five modules, with what `path_provider` brings | 1.5 MB |
| Added to a web build, compressed: crash alone; all five modules | 60 KB; 100 KB |

### 9.6 What Calls Give
Futures that end in a value: `ready` and `refresh` a `bool`; `getForm`, `createSession` and `addScreenshot` a result with its value or an error of `code` and `message`; `submit` a `SubmitResult` with the status `accepted`, `duplicate`, `pending`, `invalid` or `failed`; `rate` and `loadImage` a result with a reason. `captureException` and its like give the report's ID at once, or an empty text when the module is off. `flush` ends when all has left or the time is over, and `close` within two seconds and a half.

## 10. Key Business Rules
- What `inlet-sdk` promises about consent, content and delivery, `inlet_flutter` promises.
- The application never waits for Inlet, and never fails because of it.
- A debug build reports as any other, and a test is not a run.
- An error the application survives is not a crash. A run that ends without leaving is.
- What an error quotes is a person's until it is known to be the framework's.
- Nothing that names a device, a home folder or the build machine leaves.
- What the package cannot see is said, not hidden.

## 11. Non-Functional Requirements
- **Security:** certificates are checked by the platform, and the SDK relaxes nothing; an application whose `HttpOverrides` accept any certificate does it for the SDK too, and the README says so. An `http` address works, for a test on a local network, and is warned of. The proofs of Customer Support are never in a log, a stream or `debugMessages`. `toString` of a public class, which Flutter's diagnostics print, holds no proof, answer, message, address, name or attribute.
- **Privacy:** what is sent is the envelope or body of each capability's PRD, filled by 9.3, the identity of FD-016 and what the application passes, and nothing else. A test compares every request the suite makes, headers included, with that list.
- **Reliability:** a queue survives a killed process, a full disk, a clock that is wrong, a file that was cut and a folder that was copied from another device.
- **Compatibility:** no name of the package clashes with those of Flutter or Material when both are imported whole. It asks nothing of an application's Gradle, Xcode or CMake files but the permissions of FL-003.
- **Maintenance:** no warning under `flutter_lints` and the strict modes of the analyser; full marks on pub.dev for documentation, platforms and analysis.

## 12. Acceptance Criteria
**Start**
- In a new Flutter project with the package added and one call in `main`, a release build on an Android emulator that throws in a button's callback appears as a group titled with the class and the application's function, and its analytics database counts one session.
- The same in Chromium, for an error in a timer, in a future and in a widget's build, as JavaScript and as WebAssembly.
- `flutter run` sends a crash report, a session and an event as a release does. Stopped from the terminal or the editor and run again, it reports no unclean end, and one with `uncleanExit: true` when it is killed.
- With an `isk_` key a debug build stops with a message that says what is wrong; a release build opens, makes no request and starts no module.
- A widget test that calls `main()` with `Inlet.init` in it, an empty key included, passes without a mock and leaves no timer, on the VM and in a browser; a second one gives other `defaults`.
- Without the permission for the network, a release build on Android says in the console which line is missing, and one that has it and no network does not.
- With a wrong key, `runApp` is reached in every build but debug, and with a second `init` in every one.
- An application that makes its binding in `app` and reads its version with `package_info_plus` in `readRelease` has every error of the line on Chromium above reported, once. One whose `readRelease` never answers opens, and says so.

**Crash**
- `int.parse('Alice')`, `jsonDecode('{"password": hunter2')`, a call of a missing method on `'Alice'`, `Uri.parse` of an address, a failed connection and a `PlatformException` with a person's name each give a report that holds none of these words, on Android, as JavaScript and as WebAssembly. Each still says what kind of failure it was.
- A build with `--obfuscate --split-debug-info` gives reports that group by place, and the trace copied from Inlet, given to Dart's decoder with the symbols of that build, names the function and the line. Neither the report nor the trace holds a memory address, a process or a thread. One with 300 frames, beside a context of 12 KiB of the application's own, is accepted.
- With another tool's handlers installed before, both hear of every error, once.
- A picture that does not load is not reported.
- An error at each of 600 frames makes one report.
- On an emulator, an application that is killed in front is one unclean end at the next start; one that the system ends while hidden, one swiped away, one left with the back button and opened again, whose waiting message leaves then, one started for a message in the background, and one that calls `Inlet.close()` before `exit` are none. On a computer, a closed window is none, and neither is the first of two that are open.
- After an unclean end, the session counts as crashed once, in the version that was running.

**Identity and consent**
- With analytics off and `installationId: false` at the start, no installation ID exists on the device or in a request after an hour of use.
- A person who said no sends no event at the next launch with the default options. After `forget`, no file and nothing that waits holds the ID, and the next yes makes another.
- Two tabs are one session and one installation, and a page loaded again within the timeout goes on with it.
- `toString` of every public class, and what Flutter's diagnostics print of the example's widgets, hold no word that a person wrote.

**Delivery**
- Two hundred events tracked without a network, the process killed two seconds later, and the network back at the next start: they arrive, once each. The same with two windows.
- An event tracked by the application as it is hidden arrives, also when the system ends it there.
- A `429` with `Retry-After: 30` on analytics stops analytics alone.
- A redirect is refused on every platform, a browser included, for an upload too; no request reaches the second address, and the console names the fault.
- A tab closed a second after an event loses nothing that fits in 60 KiB.

**Config, feedback and support**
- The journeys of RC, FR and SU acceptance that concern a device pass against a real server: activation at the next launch, a live parameter that changes a widget which listens, a change of user, an expired intent, a submission whose answer was lost, a conversation written before signing in and found after.
- A `ui.Image` of 7680 by 4320 is made smaller and accepted; a file of 12 MB is refused before a request.
- A reply with a link to `javascript:`, a picture and nested marks is drawn without either, and in a time that grows with its length alone.
- When the last widget that listens is gone, nothing more is asked for. `markRead` and `setAnswer` in `initState` throw nothing.
- For the default `3`, `getInt` gives 5 for a remote 5, and 3 with `type-mismatch` for 5.5.

**Conformance**
- Every example passes in the three SDKs. Changing a bound in `@inlet/shared` without them fails continuous integration.
- The suite passes on Flutter 3.41, 3.47 and 3.50, and the example runs on the six platforms.

## 13. Risks and Mitigations
- **Three SDKs drift apart.** One source of examples (FL-100), one rule for new modules (FL-104), and one table of differences on each SDK's page.
- **Flutter changes four times a year.** The suite runs on the oldest and the latest, and a new stable release is added when it comes out.
- **A team that obfuscates sees a new group for each release.** The README says so first, Dart's decoder gives the place, and the message and type group what they can. Symbolication on the server is the later path of Crash Reports (section 14).
- **The default redaction hides what a team wrote itself.** As in `inlet-sdk`, and said in the same place, with the policy for messages that hold no person's data.
- **Unclean ends that are not crashes** make the crash-free rate lower than the truth. FL-048 lists them, and the README says so beside the figure.
- **A dependency that asks for a newer Dart than the oldest supported.** Ranges are wide, and continuous integration resolves the lowest versions once.
- **An identity copied by a backup.** FL-026.
- **The size of a third client.** Five modules for one package are asked of everybody: a module that is given no options is left out of the build, so an application carries what it uses.

## 14. Decisions
**Confirmed with the product owner**
- An SDK for Flutter with every client-side feature of Inlet, consistent with the JavaScript and Godot ones.
- A debug build reports as any other, so that a version under test can be tested whole (December 29, 2026). A development environment has a project of its own in Inlet.
- An error that the application survives is no crash; a native crash is known and not explained; Flutter 3.41 is the oldest (December 29, 2026).

**Decided in this PRD, to be confirmed with it**
- *Dart alone, not a plugin with native code of its own.* A plugin would see native crashes and read the version, at the price of two languages, Gradle and Xcode in every release, and three desktop systems beside. The price is that a native crash is known and not explained.
- *One call and one object, as `inlet-godot`,* rather than one import for each module, as `inlet-sdk`: Flutter has one runtime where JavaScript has five, and Dart leaves out what is not used.
- *The names of `inlet-sdk`,* where `inlet-godot` had to change some.
- *An uncaught error is not a crash.* Crashlytics' own guide records them as fatal. The application goes on, on every platform, and `inlet-godot` counts so. `inlet-sdk` counts them, since a process of Node or a React Native application ends there; a Flutter one does not.
- *Unclean ends are reported by default,* since nothing else tells of a native crash, but not in a debug build, which its developer ends by killing it.
- *Sessions on the web are shared by tabs,* as in `inlet-sdk` and unlike `inlet-godot`: a Flutter page is left and loaded again as any other.
- *Taps do not extend a session,* as in `inlet-sdk` and unlike `inlet-godot`, where one plays for hours.
- *`ValueListenable` and `Stream`, no package for state.*
- *No screen is sent by itself, no observer of routes is shipped.*
- *Flutter 3.41 as the oldest,* of the twelve months before. Sentry asks for 3.44, PostHog for 3.41, Datadog for 3.27.
- *A session of a phone begins in front of a person,* so that messages in the background are neither sessions nor crashes.
- *On the web, `app` runs in a zone, and nowhere else.* Elsewhere a zone would keep errors from other tools.
- *Uploads on the web show no measure.* What gives one there follows redirects with the proofs of Customer Support.
- *A wrong key stops a debug build and not a release.* `inlet-sdk` throws in both; an application that reads its key or version at run time would not open.
- *`path_provider`, `web` and `crypto`, and nothing else.* `inlet-sdk` has no dependency; Dart has no way to the first two without them, and the third is shorter to trust than to write.

**Tried on released applications,** with Flutter 3.44.6 on December 29, 2026: Android 15 on an emulator, and Chromium
- Flutter gives `PlatformDispatcher.onError` errors of timers on Android, and none on the web, as JavaScript or WebAssembly. A zone receives those of timers, futures and widgets there, when the binding was made inside it; made before, it misses most. On Android a zone keeps them from `PlatformDispatcher.onError`.
- In Chromium, Firefox and WebKit, `XMLHttpRequest` follows a redirect with the header that proves a conversation's owner; `fetch` can refuse it, and tells it from a lost connection for a request without headers alone.
- A request without the permission fails on Android as one without a network. A connection to the device itself tells them apart.
- After the back button, Android detaches the first run and runs `main` again in the same process.
- Android's `no_backup` folder can be made from Dart, and Android's own code leaves it out of every copy.
- An error that a zone passes on is told again by the page, as another object, in the three browsers.
- One error of a nearly empty screen has 218 frames, 20 KB in the form that Dart's decoder reads.
- With `--split-debug-info`, a trace has addresses, and the names of classes are two letters, those of Flutter included. Dart's decoder reads one from which process, thread and memory addresses were taken out, for Android and macOS, on Flutter 3.44 and 3.50; `flutter symbolize` does not from 3.47 on.
- macOS asks an application before it quits. Android tells one that is swiped away, or left with the back button, `hidden` and then `detached`.
- On the web every class name is replaced, those of Dart included.
- The messages of Dart quote the text parsed, the document and the receiver, on all of them.
- Dart's text for the version of Android holds the build and the device's kind. The C library gives `15`.
- The version of Flutter is known to a released application.
- The compiler may name another function of the same machine code at the top of a trace, one of Flutter's for one of the application: the first frame of the application is right.

**To try before building** — what is not settled, and what is done if the answer is no. What was answered since is in `docs/plans/flutter-sdk-release-17-engine.md`

| Question | If the answer is no |
| --- | --- |
| Does a closed window, on Windows and Linux, leave time to write? | The mark is judged by the time since the last touch as well, and the README says which system |
| Is an application swiped away on iOS always hidden first? | An end within a second of losing the focus is not reported |
| Do `rename` over an open file and `localStorage` from two tabs hold as they do for `inlet-sdk`? | Two files take turns, as in `inlet-godot` |
| Does a request go on once iOS has paused the application, and for how long? | What waits leaves at the next start |
| Is the C library's function there on Android 7, the oldest that Flutter supports, and on 32 bits? | The version is left out below the first where it is |
| What do a release build on iOS and one on Windows add, in time and size? | The budget is what is measured, and the README gives it |

**Recommended defaults, adjustable in technical design**
- The figures of 9.5, and what FL-045 counts in a minute.

**Design notes for later releases**
- *An optional plugin* that reads what Android and iOS keep of an earlier end — a crash, a freeze, memory — and gives it to `captureReport`: a second package, so that the first stays without native code.
- *Symbolication on read,* with symbols kept in the team's own Inlet: for the three SDKs at once (Crash Reports, section 14).
- *Answers without a network* (Godot SDK, section 14): in all three.
- *Dart on a server.*

## 15. Release Plan
**Release 17 — Flutter SDK.** The package with its five modules, the example application, the README and the store declarations, the snippets and the defaults in the interface, and continuous integration on three versions of Flutter. *An application made with Flutter reports to its team as any other does.*

It needs what Releases 1 to 9 and 13 have, and the examples that Release 16 made. It changes nothing on the server. The Foundations page changes with it: FD-010, FD-012, FD-013, FD-016, and the list of releases.

## Appendix A — Landscape
Read on December 29, 2026 on each product's own pages and in its package's description. "Not said" means that the pages read do not say.

| Product | What it covers | Native code | Oldest Flutter | Platforms | Interface |
| --- | --- | --- | --- | --- | --- |
| Sentry 10.10 | Errors, logs, metrics, tracing, replay, feedback | Yes | 3.44 | All six | A feedback form, opt-in |
| Firebase Crashlytics 6.2 and Remote Config 7.2 | Crashes; configuration | Yes, and Firebase | 3.44 | Crashes on Android, iOS and macOS; configuration also on the web and Windows | None said |
| PostHog 6.7 | Analytics, flags, replay, errors, surveys | Yes | 3.41 | All six, some features on fewer | Surveys |
| Wiredash 2.6 | Feedback with pictures, promoter score, analytics | Through its dependencies | 3.0 | All six | Its whole flow |
| Datadog 3.7 | Usage, errors, replay | Yes | 3.27 | Android, iOS, web | Not said |
| Intercom, a community package | Messenger, help centre | Yes | 3.10 | Android, iOS, web | Its messenger |
| **`inlet_flutter`** | Crashes, analytics, configuration, feedback, support | Through its dependencies | 3.41 | All six | None; screens to copy |

What the research changed in this PRD:
- None of the pages read says what a Flutter application on the web does not report. FL-005 and its place in the README come from trying it.
- Sentry sends the address and query of requests, and takes logs and metrics by default since its tenth version; user details, names of files and labels of the interface are off unless asked for. FL-054 leaves out all of them.
- Sentry and Crashlytics read obfuscated traces by the upload of symbols. FL-052 needs none, and leaves the reading to the developer.
- Crashlytics has no web, Windows or Linux, and Intercom's calls throw where they are not supported. FL-001 and FL-016 are the opposite.
- Wiredash and Sentry ship screens. Inlet's rule stays that an application's interface is its own.
- pub.dev keeps every version for good and takes a first one from a personal account, moved to a publisher afterwards. FL-102 and FL-103 follow.

## Appendix B — What Differs From the Other Two SDKs, and Why
| Subject | `inlet-sdk` | `inlet-godot` | `inlet_flutter` | Requirement |
| --- | --- | --- | --- | --- |
| Runs started by a developer | Reported as any other | The same, but for the unclean end | The same, but for the unclean end | FL-009 |
| A run in the background | Not known there | Not known there | Neither a session nor a crash | FL-021, FL-046 |
| Wrong configuration | Throws | Refuses, says so | Throws in debug, refuses otherwise | FL-007 |
| An uncaught error | A crash of its session, but for React Native's that are not fatal | No crash; script errors in debug exports alone | No crash; reported in every build | FL-041, FL-042 |
| The end of a run | Off, Electron only | On, but for the web and dedicated servers | On, but for the web and debug builds | FL-046 |
| Crash-free sessions on the web | Measured | Not measured | Not measured | FL-047 |
| Errors on the web | By the handlers | By the engine | Whole through `app`, in part without | FL-005 |
| Crash reports as a page closes | At the next page | With the events | With the events | FL-035 |
| Where a page keeps what waits | IndexedDB | `localStorage` | `localStorage` | 9.4 |
| Queues | One for an application's crashes, one for its events | One for each database | One for each database | 9.4 |
| The default redaction | Sentences of JavaScript | Of Godot | Of Dart and Flutter | FL-044 |
| Traces without names | As the bundle has them | None without a setting | Offsets, and a trace for Dart's decoder | FL-051, FL-052 |
| Session in a browser | Shared by the tabs | One for each load | Shared by the tabs | FL-021 |
| Activity | Events, captures, submissions, return | And the player's input, but no error captured by itself | As `inlet-sdk`, but no error captured by itself | FL-022 |
| Runs on behalf of others | Server mode in Node | None | None | 3.2 |
| Filters | Two for crash | One, synchronous | One, synchronous | FL-015 |
| Nobody is signed in | `getUserToken` gives `null` | `false` | `null` | FL-085 |
| Progress of an upload | 0 to 1 | 0, then 1 | 0 to 1; on the web 0, then 1 | FL-083 |
| Kinds of number | One | Two, with `get_int` | Two, with `getInt` | FL-070 |
| An image that cannot be loaded | `loadImage` rejects | It gives a reason | It gives a reason | 9.6 |
| The secret of a shared page | Kept | Kept, or for the run alone | Kept, or for the page alone | FL-086 |
| A deployment that did not answer | Asked again after its wait | At once, for what a player does | At once, for what a person does | FL-036 |
| Pictures too large | Refused | An `Image` is made to fit; a file is refused | A `ui.Image` is made to fit; bytes are refused | FL-081 |
| Redirects | Followed | Refused, outside a browser | Refused everywhere | FL-031 |
| What a reply may contain | Markdown, for the application | And a safe conversion | And a safe conversion | FL-088 |
| The browser of a page | The runtime of everything | Not known | The runtime of events and conversations; a crash report says `flutter` | 9.3 |
| Several tabs and one configuration | A tab takes another's answer at once, and one asks for both | A launch takes another tab's answer | At its next refresh, or as it is shown; two opened at the same instant both ask, and on a first visit may count as two installations | FL-070 |
| `submit` while a picture is on its way | Sent without it | Waits for it | Waits for it, also where the question is required | FL-080 |
| A picture lost as an intent is renewed | Sent without it | Fails the call | `failed` with `screenshot_lost`; the next `submit` sends without it | FL-080 |
| A picture for support | Uploaded as it is added | Uploaded as it is added | Uploaded as its message is sent | FL-084 |
| The list of conversations | Asked for once somebody has written | While something listens | While something listens | FL-084 |
| Errors of support | With the server's details | With them | Without | FL-084 |
| Tries of support after a failure | From 10 seconds | From 1 second | From half a second to 1 | FL-030 |
| `flush` without a time | As long as it takes, for crash and feedback | 5 seconds | 5 seconds | 9.6 |
| What an upload tells of a picture | Its original type and size too, and its file name | Without | Without | FL-081 |
| Under a test | As any run | As any run | Silent | FL-010 |
| Dependencies | None | None | Three, of the Dart and Flutter teams | FL-001 |
| Shared rules | Bundled from the server's code | Written again, held by examples | Written again, held by the same examples | FL-100 |
