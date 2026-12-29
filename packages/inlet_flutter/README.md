# inlet_flutter

Your application runs on phones and computers that you never see. This package lets it tell you what happens there. It sends to **[Inlet](https://github.com/guiguito/inlet)**, a server that you host yourself. You get five things:

- **Crash reports.** Errors, grouped so that one bug is one row. Runs that ended without leaving.
- **UX analytics.** Sessions, retention, funnels and your own events.
- **Remote config.** Change a value in your application without a new release.
- **Feedback.** A form that you design in Inlet, answered inside your application.
- **Customer support.** A person writes to you from the application, and reads your answer there.

**If you have never seen Inlet:** each module sends to a database of its own, which you make in Inlet: crash (`cdb_…`), analytics (`adb_…`), config (`cfg_…`), feedback (`fdb_…`), support (`sup_…`). A config parameter reaches your application only once you **publish** it, and a feedback form only once it is published.

It is Dart alone, with no native code: Android, iOS, macOS, Windows, Linux and the web, with Flutter 3.41 or later. Use any module without the others. It draws nothing: you make the screens, and the [example](https://github.com/guiguito/inlet/tree/main/packages/inlet_flutter/example) has ones you can copy.

- [Five steps to your first report](#five-steps-to-your-first-report)
- [Consent comes first](#consent-comes-first)
- [Install](#install)
- [Identity](#identity)
- [Crash reports](#crash-reports)
- [UX analytics](#ux-analytics)
- [Remote config](#remote-config)
- [Feedback](#feedback)
- [Customer support](#customer-support)
- [Delivery](#delivery)
- [On the web](#on-the-web)
- [On phones](#on-phones)
- [On computers](#on-computers)
- [In tests](#in-tests)
- [In other isolates](#in-other-isolates)
- [What is sent and kept](#what-is-sent-and-kept)
- [What to declare to the stores](#what-to-declare-to-the-stores)
- [What differs from the other SDKs](#what-differs-from-the-other-sdks)

## Five steps to your first report

1. **Add the package.** `flutter pub add inlet_flutter`
2. **Make a place for the reports.** In Inlet, make a project, a **crash database** (its ID begins with `cdb_`) and a **publishable key** (it begins with `ipk_`). The database's Integrate tab shows the address, the key and the ID.
3. **Allow the network** on Android and macOS, or a release sends nothing.
   - Android, in `android/app/src/main/AndroidManifest.xml`, above `<application`: `<uses-permission android:name="android.permission.INTERNET"/>`
   - macOS, in both `macos/Runner/DebugProfile.entitlements` and `macos/Runner/Release.entitlements`, inside `<dict>`: `<key>com.apple.security.network.client</key><true/>`
4. **Call `Inlet.init` first thing in `main`,** with your address, key, version and database ID. Keep your own `MyApp`: only `main` changes. `runApp` is all this takes, from `widgets.dart`; where the snippets below use Material widgets, import `package:flutter/material.dart`, or `package:material_ui/material_ui.dart` from Flutter 3.50.

<!-- dart: file -->
```dart
import 'package:flutter/widgets.dart';
import 'package:inlet_flutter/inlet_flutter.dart';

void main() {
  Inlet.init(
    baseUrl: 'https://inlet.example.com',
    publishableKey: 'ipk_…',
    release: const InletRelease('1.4.0', build: '87', id: 'com.example.shop'),
    crash: const CrashOptions(databaseId: 'cdb_…'),
    app: () => runApp(const MyApp()),
  );
}
```

5. **Break something.** Give a button `onPressed: () => throw StateError('Hello from my application')`, run, and press it. The crash database shows a `StateError` whose message is `<redacted>`: your own words are hidden by default, see [Redaction](#redaction). The same error is sent once in 24 hours by one device. To try again, throw from another function, or add `dedupe: null` to `CrashOptions` while you try.

On a computer, what an earlier run could not send, and an [unclean end](#what-is-captured), leave **three minutes** after the next start, and the same error is not sent again meanwhile: wait, or add `dedupe: null`.

Never put a **secret key** (`isk_…`) in an application: everything in it can be read by whoever has it.

## Consent comes first

Where a person must agree before you count them (an identifier stored on a device generally needs consent in the European Union; you decide), turn off **both** switches before anything starts: analytics' `enabled` and config's `installationId`. Config is on by default, and makes and sends an identifier at its first fetch.

<!-- dart: arguments -->
```dart
analytics: const AnalyticsOptions(databaseId: 'adb_…', enabled: false),
config: const ConfigOptions(databaseId: 'cfg_…', installationId: false),
```

Then connect your Yes and No buttons to this, and keep the answer yourself:

<!-- dart: top -->
```dart
void answered(bool yes) {
  Inlet.analytics.setEnabled(yes, forget: !yes);
  Inlet.config.setInstallationIdEnabled(yes);
}
```

At each later start, call it with `true` when you kept a yes: inside `app`, after the binding and after reading your answer. Before `init`, `setEnabled` does nothing.

<!-- dart: arguments -->
```dart
app: () async {
  WidgetsFlutterBinding.ensureInitialized();
  if (await keptAnswer() == true) answered(true); // keptAnswer reads what your application kept
  runApp(const MyApp());
},
```

A no deletes the installation ID from the device, and from what waits there. While analytics is off it writes nothing but the choice. **The other modules still write what they need:** config's answers, a mark of each run, the reports, submissions and messages that wait, and the secret of Customer Support. Crash reports, submissions and messages carry a random session ID, which `identity: false` leaves out. If storing any of this needs a yes, do not give that module its options before you have one. Crash reports are not counting: they carry the installation only while analytics is on. If they need consent too, start with `CrashOptions(enabled: false)` and call `Inlet.crash.setEnabled(true)`. A feedback or a message is something the person sends.

## Install

`flutter pub add inlet_flutter`, then [the five steps](#five-steps-to-your-first-report). When a permission is missing, the console of every build says which line to add.

A module without options does not start. `init` returns at once, needs no `await`, and makes no binding while it is given `app`.

With a wrong key, address, version or database ID, a debug build stops with an `ArgumentError` that says what is wrong. A profile or release build runs `app`, says it once in the console, and starts nothing. After that no call of the SDK throws, and none of its futures ends in an error.

| Option | Default | |
| --- | --- | --- |
| `baseUrl` | required | The address of your Inlet. Give the final one: no redirect is followed |
| `publishableKey` | required | Begins with `ipk_` |
| `release` | none | The [version](#the-version) of your application: `release` or `readRelease` is required |
| `readRelease` | none | Gives the version later |
| `userId` | none | Who is signed in, when you know it then |
| `crash`, `analytics`, `config`, `feedback`, `support` | none | The options of each module. One without options does not start |
| `runInTests` | `false` | A run like any other under `flutter test`, see [In tests](#in-tests) |
| `app` | none | Runs your application, `() => runApp(const MyApp())`. A web application needs it: without it, errors of timers and futures arrive without type or message |

### The version

Dart cannot read the version of the application, so `init` asks for it. Give it as a constant, or as you build:

```
flutter build apk --dart-define=APP_VERSION=1.4.0
```

<!-- dart: arguments -->
```dart
release: const InletRelease(String.fromEnvironment('APP_VERSION', defaultValue: 'dev')),
```

Or read it with [`package_info_plus`](https://pub.dev/packages/package_info_plus), as `readRelease` instead of `release`. What happens before it has answered is kept, and takes the version then.

<!-- dart: arguments -->
```dart
readRelease: () async {
  final info = await PackageInfo.fromPlatform();
  return InletRelease(info.version, build: info.buildNumber, id: info.packageName);
},
```

If it throws, gives an empty version or has not answered in ten seconds, the console says so, the application goes on, and the modules do not start.

An `app` that awaits something makes the binding first, before its first `await`:

<!-- dart: arguments -->
```dart
app: () async {
  WidgetsFlutterBinding.ensureInitialized();
  await loadSettings();
  runApp(const MyApp());
},
```

### A project of its own for your debug runs

A debug build reports as a release does, so that you can test all of it. To keep your runs apart from people's, give them their own **project** in Inlet, with its own publishable key and databases, and choose by `kDebugMode`, which is in `package:flutter/foundation.dart`:

<!-- dart: arguments -->
```dart
publishableKey: kDebugMode ? 'ipk_of_the_project_for_development' : 'ipk_of_the_project',
```

with the database IDs of that project in the same way. A debug build keeps its files apart from those of the others.

### What the SDK says

Warnings are printed once each, in debug and profile builds. Every build prints four: a module that did not start and why, a permission that is missing, a key or database that the server refused, and an address that never answered or redirects. `Inlet.debugMessages` is a stream of all of them and of the details. A message never holds what a person wrote, but its `error`, which is what a hook of yours threw, may.

<!-- dart: statements -->
```dart
Inlet.debugMessages.listen((message) => debugPrint('$message'));
```

## Identity

The modules share one identity.

- **The user** is an ID of yours. Give it as `userId` to `init`, or with `Inlet.setUserId('user_42')` after a sign-in. `Inlet.setUserId(null)` says that nobody is signed in. `Inlet.reset()` is the sign-out: it also begins a new session. An address or a name is no ID.
- **The session** is a random ID. One begins with every run, and after thirty minutes without activity or a day. On a phone it begins when the application is first in front of a person, so that one that the system starts for a message in the background has none. What counts as activity is an event, a capture that you call, a submission, and a return to the application; taps are not looked at.
- **The installation** is a random ID kept on the device. Only the analytics and config modules make one, and only while they may: with analytics off and config's `installationId: false`, none exists. Crash reports, submissions and messages carry it only while analytics is on.

The SDK reads no advertising or vendor identifier, no model or name of the device, no account and no network address.

**After a no,** `forget: true` removes the installation from the device and from everything that waits there, of every module and of earlier runs. The [server's own erasure](https://github.com/guiguito/inlet/blob/main/docs/API.md) is for what had already left.

**Backups.** Android and iOS copy an application's files to a person's next device. On Android the SDK keeps its files in `no_backup`, which is never copied. On iOS that takes a native line, without which two devices may count as one installation and share the conversations of Customer Support. In `ios/Runner/AppDelegate.swift`, in `application(_:didFinishLaunchingWithOptions:)`:

```swift
for name in ["inlet", "inlet-debug"] {
  if var folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appendingPathComponent(name) {
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? folder.setResourceValues(values)
  }
}
```

## Crash reports

Reports what goes wrong to a crash database, which groups it into one row for each distinct bug, so that an error at every frame is one line and one message to your team.

<!-- dart: arguments -->
```dart
crash: const CrashOptions(databaseId: 'cdb_…'),
```

**By default, your own error messages arrive as `<redacted>`.** That is no fault: see [Redaction](#redaction). And **in a build with `--split-debug-info` or `--obfuscate`, each release makes its own groups**: see [Builds without names](#builds-without-names).

### What is captured

- Every error that nobody caught: what Flutter gives to `FlutterError.onError` and `PlatformDispatcher.onError`, and on the web what [`app`](#on-the-web) lets it hear. One that Flutter met while it built, laid out or painted a widget is of the kind `render-error`, any other `exception`. The application goes on after either, so neither ends its session as crashed.
- **A run that ended without leaving,** as `unclean-exit`, at a later start: Dart sees no native crash, and this is how you know that there was one, though not why. It is on in profile and release builds, off in debug builds, where you end the application by killing it, and never on the web. On a computer it leaves three minutes after the next start. A phone's application counts from the moment it is in front of a person, and not while it is hidden.
- What you capture yourself.

Whoever had these handlers before still hears of every error: another tool sets its own before `Inlet.init`. An application that assigns `FlutterError.onError` after `init` takes the place of the SDK's, unless it calls the one it found, and so does another tool that sets `PlatformDispatcher.onError` after `init`: errors it hears are then not heard here. What Flutter calls silent, such as a picture that did not load, is not reported.

These ends are not crashes, and are counted as `unclean-exit` all the same: a battery that ran out, a task manager, a system that needed the memory of an application in front, a profile run that you stopped, an application that calls `exit` without `await Inlet.close()`, and one that asks a question for over a minute before it ends and does not await `close`. `uncleanExit: false` turns it off.

### By hand

<!-- dart: statements -->
```dart
try {
  await importCart(file);
} on FormatException catch (error, stackTrace) {
  Inlet.crash.captureException(error, stackTrace: stackTrace, tags: {'step': 'import'});
}
Inlet.crash.captureMessage('Sync took longer than a minute', context: {'items': 40});
Inlet.crash.setTags({'renderer': 'impeller'});
```

Give the `stackTrace` of the `catch`: an `Error` has its own, an `Exception` has none. `captureException` and `captureMessage` give the report's ID, or an empty text when the module is off. `handled: false` says that the session ended with the error. A `context` is what JSON has words for, 16 KiB at most, and is sent as it is. `fingerprint` replaces what Inlet groups by, and `'{{ default }}'` in it stands for that.

`captureReport` takes a whole envelope, for what the SDK cannot see:

<!-- dart: statements -->
```dart
Inlet.crash.captureReport(
  {'kind': 'native', 'native': {'process': 'main', 'fault': 'SIGSEGV', 'module': 'libshop.so'}},
  previousRun: true,
);
```

With `previousRun` it is of the run before this one, and carries that run's session, or none.

### What is sent

The kind of error, its message after the redaction, and the frames; the version, build and channel of your application; the system with its version and architecture, and the version of Flutter; the [user, session and installation](#identity), the tags and the context you set. Nothing else is added by itself: no printed line, widget, route, environment variable, address of a request, or path of a person's device or of the machine that built it. A frame of your own package has its file, as `package:shop/cart.dart`; one of any other keeps its function alone.

### Redaction

An error's message is where a person's words leak: `FormatException: Unexpected character … {"password": …`. The default knows the sentences of Dart, Flutter and browsers, keeps their constant words, and leaves out whatever they quote and all further lines: `Unexpected character (at character 14)`, `Failed host lookup: '<str>' (errno 8)`. Every other message is `<redacted>`, and so are those that you write yourself. Groups are named by the type and the place, not by the message.

| Policy | What it sends |
| --- | --- |
| `defaultRedaction` | The above |
| `redactPatterns` | Your messages, with paths, addresses, URLs and long keys as markers. It removes the shapes it knows, and cannot promise more: a person's name or the title of a document matches none |
| `redactExcept([RegExp(r'^Sync failed')])` | The messages that one of your patterns finds, whole; the others are `<redacted>` |
| `keepMessages` | Every message as it is, for an application whose messages carry nothing personal |

<!-- dart: arguments -->
```dart
crash: const CrashOptions(databaseId: 'cdb_…', redaction: redactPatterns),
```

A function of your own that takes and gives a `String` does as well. A message comes without the name of its type before it.

### Builds without names

`--split-debug-info` takes the names out of a trace, and `--obfuscate`, and the web's compilers, those of classes too. Then:

- A frame is an offset in that build, `+0x14a38b`. Reports of one place in one build are one group. **The same place in the next build makes another.** A build without `--split-debug-info` does not have this.
- The classes of Dart and Flutter keep their names; one of yours is `Error` or `Exception`. In a message, the name of a class or a member is `<name>`.
- The report's context has, under `flutter`, the build and the `trace` as Dart's decoder reads it. Copy the trace into a file, and give it the symbols that you kept from that build:

```
dart pub global activate native_stack_traces
dart pub global run native_stack_traces:decode translate -d symbols/app.android-arm64.symbols -i trace.txt
```

`flutter symbolize` holds an older decoder from Flutter 3.47 on, which does not read the traces of those versions. The trace has the first frames that fit in 6 KiB, fewer when your `context` needs the room. Its addresses are counted from the start of your application, so that it tells nothing of the device's memory.

On the web a frame has the compiled file with its line and column, or the number of a WebAssembly function.

### How often

The same crash is reported once in 24 hours by one device, and five of any kind in an hour, also across starts. `dedupe: DedupeOptions(perHour: 20)` says otherwise, and `dedupe: null` sends each, but for one that repeats within a minute: it is told by its type, message and first three frames, and costs next to nothing. Messages that you capture with `captureMessage` have no place, and under the default redaction no words either, so that **all of them are the same crash, sent once a day**: give each kind a `fingerprint`, or choose another redaction. Past 30 different errors in a minute, the others are not looked at.

<!-- dart: statements -->
```dart
Inlet.crash.sent.listen((report) => debugPrint('${report.id} is in group ${report.groupId}, new: ${report.isNewGroup}'));
Inlet.crash.dropped.listen((report) => debugPrint('${report.id}: ${report.reason.code}'));
```

A report is dropped as `disabled`, `sampled`, `bounds` (too large, or not what a report is), `dedupe`, `beforeSend`, `queue-full` or `refused` (by the server).

### Turning it off

`CrashOptions(enabled: false)` starts without capturing. `Inlet.crash.setEnabled(true)` begins, and `setEnabled(false)` stops: nothing is captured or sent, and what waits stays. `setEnabled(false, dropQueue: true)` deletes that as well.

### Options

| Option | Default | |
| --- | --- | --- |
| `databaseId` | | Required. Begins with `cdb_` |
| `enabled` | `true` | Whether it captures from the start |
| `channel` | none | The channel of the release, as `beta` |
| `sampleRate` | `1` | The part of the reports that is sent, by chance |
| `beforeSend` | none | Takes every report as a map, and gives it back, changed or not, or null to drop it. One that throws drops it |
| `redaction` | `defaultRedaction` | See above |
| `dedupe` | `DedupeOptions()` | See above |
| `queueSize` | `200` | How many reports wait at most, up to 200 |
| `timeout` | 20 s | Of one request |
| `tags` | none | Of every report, 20 at most |
| `identity` | `true` | `false` leaves out the session and the installation. The user stays |
| `appPackages` | the one that holds `main` | The packages whose frames are yours. Name those of your team here. Name your own too where `init` is called back by another tool, as in its `appRunner`: `main` may not be in that call's trace, and the package that calls `init` is then taken. In a debug build, `Inlet.debugMessages` says which it took |
| `installHandlers` | `true` | Whether errors that nobody caught are captured |
| `uncleanExit` | `true`, but `false` in a debug build | Whether a run that ended without leaving is reported |

## UX analytics

<!-- dart: arguments -->
```dart
analytics: const AnalyticsOptions(databaseId: 'adb_…', enabled: false),
```

`enabled: false` sends nothing until the person agrees (see Consent below). Leave it out where nothing has to be asked. An Inlet without the event store does not serve analytics: it needs a deployment whose `/v1/health` lists `analytics` (the event store is an optional service; see the server's deployment guide). Until it does, events wait in the queue and the SDK asks again every ten minutes, so collection starts by itself once your operator turns analytics on.

<!-- dart: statements -->
```dart
Inlet.analytics.track('level_done', category: 'game', params: {'level': 3, 'won': true});
Inlet.analytics.screen('home');
```

A param is a `bool`, a finite number or a `String` of at most 256 characters: an enumeration is not turned into its name for you. An event has a name of up to 64 letters, digits, `_ . : -`, and at most 25 params. What the server would refuse is dropped on the device and told to `Inlet.analytics.dropped`, with the reason `disabled`, `bounds`, `beforeSend`, `queue-full`, `refused` or `missing-identity`.

**Sent by itself:** `app_installed`, `app_updated` (with `previousVersion` and `previousBuild`) and `app_started` (with `trigger`, which is `launch`, `resume` or `reset`, and `crashReporting`; turn each off with `standardEvents`; without `app_started` there are no sessions, retention or crash-free sessions), and `session_crashed` (`kind`, `crashedAt`) for a session that ended in a crash. `screen(name)` sends `screen_viewed` with `screen`. Adding the SDK to an application that people already use makes each of them a new installation at their first launch: read cohorts from your release on. On a phone they wait for the application to be in front of a person. No screen is sent by itself: a route's name may hold an order's number or a person's. To send the names you choose:

<!-- dart: top -->
```dart
final class ScreenObserver extends NavigatorObserver {
  static const screens = {'/': 'home', '/basket': 'basket'};

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    final name = screens[route.settings.name];
    if (name != null) Inlet.analytics.screen(name);
  }
}
```

and give it to `MaterialApp` as `navigatorObservers: [ScreenObserver()]`.

**Consent.** See [Consent comes first](#consent-comes-first). While off, nothing but the choice is written. `Inlet.analytics.setEnabled(false)` keeps the choice for the next launch; `setEnabled(false, forget: true)` also deletes the installation, and what waits.

`setAttribution` and `setExperiment` hold on every later event, at most five experiments. `getInstallationId()` and `getSessionId()` give what is sent.

| Option | Default | |
| --- | --- | --- |
| `databaseId` | required | `adb_…` |
| `enabled` | the person's choice, on if none | `true` overrides a stored no |
| `attribution`, `experiments` | none | on every event |
| `sessionTimeout` | 30 minutes | 1 to 240 minutes |
| `flushInterval` | 10 s, 5 s on the web | |
| `batchSize`, `queueSize` | 50, 1,000 | past the queue, the oldest go |
| `timeout` | 20 s | of one request |
| `standardEvents` | all | |
| `beforeSend` | none | changes or drops an event |

**What an event sends:** its name, category and params, when it happened, the installation and session IDs, your user ID if you set one, the platform, system and its version, the runtime, your version, build and ID, the language, your attribution and experiments, and the SDK's name and version. The server does not keep the network address; unless the database turns it off, it derives the country from it.

**When an event is dropped,** `Inlet.analytics.dropped` says why: `disabled`, `bounds` (too large or not an event), `beforeSend`, `queue-full` (the oldest went), `refused` (by the server, as one older than the database accepts) or `missing-identity`.

## Remote config

<!-- dart: arguments -->
```dart
config: const ConfigOptions(databaseId: 'cfg_…', installationId: false, defaults: {'greeting': 'Hello', 'boss_health': 240, 'shop_open': true}),
```

`installationId: false` sends no identifier until the person agrees ([Consent comes first](#consent-comes-first)). Leave it out where nothing has to be asked. Each parameter here must be published in the config database.

<!-- dart: statements -->
```dart
final greeting = Inlet.config.getString('greeting');
final health = Inlet.config.getInt('boss_health', 240);
```

A read never waits and never fails: the active value of the server, else the default, else what you give. A misspelt key gives what you give, and `getDetails(key).source` says `ConfigSource.remote`, `.inApp` or `.fallback`. There are `getBoolean`, `getString`, `getInt`, `getNumber`, `getJson`, `get`, `getAll` (every value) and `getExperiments` (experiment to variant); without a fallback `getString` gives `''` and `getInt` and `getNumber` give `0`, `getBoolean` `false`. The config database's Integrate tab has "Defaults for your code", your parameters as a Dart map to paste. A remote value of another type than the default is left out, with `type-mismatch` on `errors`. `getInt` takes 5.0 and refuses 5.5.

**When a new value applies.** A launch starts on the answer of the launch before, and what it fetches waits for the next one, so that nothing changes under a person's eyes. The first answer of a launch applies at once when nothing was read yet: to wait for it on the first screen, before anything is read,

<!-- dart: arguments -->
```dart
app: () async {
  WidgetsFlutterBinding.ensureInitialized();
  await Inlet.config.ready(timeout: const Duration(milliseconds: 1500));
  runApp(const MyApp());
},
```

A read before it, `ready` excepted, leaves the answer for `activate()` or the next launch. A live parameter and `activation: ConfigActivation.immediate` apply on arrival, and a widget follows them with `values`:

<!-- dart: expression -->
```dart
ValueListenableBuilder(
  valueListenable: Inlet.config.values,
  builder: (context, values, _) => values['shop_open'] == true ? const Shop() : const SizedBox(),
)
```

A phone's application that returns after thirty minutes is a launch again, and fetches. After a sign-in, a sign-out or `setAttributes`, the SDK fetches within a second, and a new user's values apply on arrival; `await Inlet.config.refresh()` if you want them before you draw.

**Who is signed in.** Pass `userId` to `init` when you know it then: until the first fetch of a launch is answered, the values are those of whoever used the application last. On the web, another tab takes a live value at its next refresh.

**The installation ID** is sent with each fetch, so that percentages and experiments hold. It is a persistent identifier stored on the device: whether it needs consent is yours to say. `installationId: false` sends none until `setInstallationIdEnabled(true)`. An application that withdraws consent with analytics' `forget` also calls `setInstallationIdEnabled(false)`, or a new ID is made at the next fetch.

| Option | Default | |
| --- | --- | --- |
| `databaseId` | required | `cfg_…` |
| `defaults` | none | |
| `attributes` | none | at most 20 |
| `installationId` | `true` | |
| `activation` | `ConfigActivation.launch` | or `immediate` |
| `refreshInterval` | 5 minutes | at least; the server's is used when longer |
| `timeout` | 10 s | of one request |
| `locale` | the person's | |

**What a fetch sends:** the platform, the system and its version, your version, build and ID, the SDK's name and version, the language, your attributes, your user ID if you set one, the installation ID if it may, and the tag of the values it has. The server does not keep the network address; unless the database turns it off, it derives the country from it. Targeting is not access control: anyone with your publishable key can ask for any user's values, so put no secret in one.

`errors` tells `network`, `timeout`, `rate-limited`, `refused`, `not-found`, `capability-missing` and `type-mismatch`; after `refused` or `not-found` nothing is fetched until the next launch. `updates` tells the keys staged and activated.

## Feedback

A form that the team makes and publishes in Inlet, drawn by your application with its own widgets.

<!-- dart: arguments -->
```dart
feedback: const FeedbackOptions(databaseId: 'fdb_…'),
```

<!-- dart: statements -->
```dart
final made = await Inlet.feedback.createSession();
final session = made.value;
if (session == null) return; // made.error!.code is form_not_published, network_unavailable, …

session.setAnswer(ratingId, {'optionId': goodId});
session.setAnswer(wordsId, {'value': 'The map is great.'});
final result = await session.submit();
```

A session is one person's pass through the form that was active as it began. `session.snapshot` is a `ValueListenable` of what to show: the page and its `elements`, the answers, what is wrong, the pictures and the status. A listener is never called inside the call that changed something, so that `setAnswer` in `initState` harms nothing. `next()`, `back()` and `validatePage()` check the answers with the server's own rules, without a request. Draw an element by its `type` (`title`, `subtitle`, `body_text`, `choice`, `text`, `email`, `screenshot`) and draw nothing for a type you do not know.

<!-- dart: expression -->
```dart
ValueListenableBuilder(
  valueListenable: session.snapshot,
  builder: (context, now, _) => switch (now.status) {
    FeedbackStatus.submitted => const Text('Thank you.'),
    FeedbackStatus.submitting => const Text('Sending…'), // also one that waits for the network
    _ => Column(
      children: [
        for (final element in now.page.elements) ...[
          Text(element.text ?? element.label),
          if (element.type == 'choice')
            for (final option in element.options)
              CheckboxListTile(
                title: Text(option.emoji ?? option.label),
                value: switch (now.answers[element.id]) {
                  {'optionId': final Object? id} => id == option.id,
                  {'optionIds': final List<Object?> ids} => ids.contains(option.id),
                  _ => false,
                },
                onChanged: (on) => session.setAnswer(element.id, switch ((element.selection, now.answers[element.id])) {
                  ('multi', {'optionIds': final List<Object?> ids}) => {
                      'optionIds': [...ids.where((id) => id != option.id), if (on == true) option.id],
                    },
                  ('multi', _) => {'optionIds': [option.id]},
                  _ => {'optionId': option.id},
                }),
              ),
          if (element.type == 'text' || element.type == 'email')
            TextFormField(
              key: ValueKey(element.id), // or the next page shows these words
              initialValue: switch (now.answers[element.id]) {
                {'value': final String value} => value,
                _ => '',
              },
              onChanged: (value) => session.setAnswer(element.id, {'value': value}),
            ),
          if (now.validation[element.id] case final wrong?) Text(wrong.message),
        ],
        if (now.error case final error?) Text(error.message),
        TextButton(
          onPressed: now.isLastPage ? session.submit : session.next,
          child: Text(now.isLastPage ? 'Send' : 'Next'),
        ),
      ],
    ),
  },
)
```

| `type` | What it has | Its answer |
| --- | --- | --- |
| `title`, `subtitle`, `body_text` | `text` | none |
| `choice` | `label`, `helperText`, `required`, `selection` (`single` or `multi`), `orientation`, `optionKind` (`text` or `emoji`), `options` (`id`, `label`, `emoji`) | `optionId` or `optionIds` |
| `text` | `label`, `helperText`, `required`, `multiline`, `maxLength`, `placeholder` | `value` |
| `email` | `label`, `helperText`, `required`, `placeholder` | `value` |
| `screenshot` | `label`, `helperText`, `required`, `maxCount`, `acceptedMediaTypes`, `maxFileBytes` | `addScreenshot` |

A choice of several takes `{'optionIds': [a, b]}`, and each answer exactly one of `optionId`, `optionIds`, `value` and `attachmentIds`. Call `session.dispose()` when the screen is left: a submission that was asked for still leaves. `session.abandon()` forgets the answers. After `Inlet.close()` an open session stays as it was and takes nothing to the server: make another after the next `init`.

### Pictures

`addScreenshot` takes the bytes of a PNG, JPEG or WebP, which are checked and sent as they are, or a `ui.Image`, which is encoded as PNG and made smaller until it fits the question and 25 million pixels. Bytes that are too many are refused (`file_too_large`): Flutter has no encoder for the smaller formats. Ask the picker to shrink them. A phone's HEIC photo is no accepted type.

With [`image_picker`](https://pub.dev/packages/image_picker) (on iOS it needs `NSPhotoLibraryUsageDescription` in `Info.plist`, on macOS the entitlement `com.apple.security.files.user-selected.read-only`):

<!-- dart: statements, not run -->
```dart
final picture = await ImagePicker().pickImage(source: ImageSource.gallery, maxWidth: 2000, imageQuality: 85);
if (picture != null) await session.addScreenshot(questionId, await picture.readAsBytes());
```

With [`file_picker`](https://pub.dev/packages/file_picker):

<!-- dart: statements, not run -->
```dart
final file = await FilePicker.pickFile(type: FileType.image);
if (file != null) await session.addScreenshot(questionId, await file.readAsBytes());
```

A picture of your application itself: put a `RepaintBoundary` with a key around it, and

<!-- dart: statements, not run -->
```dart
final boundary = screenKey.currentContext!.findRenderObject()! as RenderRepaintBoundary;
final image = await boundary.toImage(pixelRatio: 2);
final adding = session.addScreenshot(questionId, image);
image.dispose(); // at once: the SDK has its own
await adding;
```

What the system draws is not in it: a map, a web page or a video.

While a picture uploads, `now.screenshots[questionId]` says its progress, 0 to 1 (on the web 0, then 1), how many more the question takes, and in `lost` how many to ask for again. `removeScreenshot` takes one back. A `submit` waits for the uploads, and sends nothing if one of them failed.

### When it does not go

`submit` gives `accepted`, `duplicate` (both a success), `pending`, `invalid` (the snapshot is on the page that is wrong) or `failed`. `pending` means the submission is on the device and leaves when the server answers, also after a restart, once: at most 20 wait, for seven days and one more try, and the server keeps its intent for thirty minutes by default. **A person with no network at all cannot begin:** the form and the intent come from the server, and a submission whose intent ran out before it was received fails as `intent_expired`; `submit` again makes a new one, with the pictures.

A `failed` result has an `error` with a `code`: the server's own, such as `form_not_published` or `rate_limited`, or

| Code | |
| --- | --- |
| `network_unavailable` | no answer |
| `intent_expired` | the server never had it in time; `submit` again |
| `screenshot_lost` | a picture could not be uploaded again as the intent was renewed; the next `submit` sends without it |
| `file_too_large`, `unsupported_image_format`, `unreadable_image` | a picture that `submit` waited for |
| `client_context_too_large`, `validation_failed` | `clientContext` is over 16 KiB, nests past 64 levels or is no JSON |
| `dropped_by_before_send`, `before_send_failed` | `beforeSend` gave `null`, threw, or gave no submission |
| `session_abandoned`, `session_closed`, `client_closed` | after `abandon`, `dispose` or `close` |

A refusal that names no question of the form is `invalid`, with `validation_failed` as the snapshot's `error`.

**What a submission sends:** the form's version, the answers, the pictures, `clientContext`, and the session, your user ID if you set one, and the installation while analytics is on. `identity: false` sends none of those three. **Inlet records the network address of a submission**: see [the stores](#what-to-declare-to-the-stores).

| Option | Default | |
| --- | --- | --- |
| `databaseId` | required | `fdb_…` |
| `clientContext` | none | merged into every submission, at most 16 KiB |
| `beforeSend` | none | gets `formVersion`, `answers` and `clientContext` as a map; gives it back, changed or not, or `null` to drop it |
| `identity` | `true` | |
| `timeout` | 20 s | of one request, uploads excepted |

`createSession` also takes `formVersion`, `clientContext` (merged over the options') and `retainScreenshotBytes` (`true`: kept in memory to upload again should an intent run out). `flush` sends what waits.

## Customer support

People write to your team from inside the application, with pictures, and read the answers there. The team answers from the inbox of a support database (`sup_…`). The module draws nothing: it gives snapshots, and you draw them.

**Say who is signed in at every start, at every sign-in and at every sign-out:** `Inlet.setUserId(id)`, and `Inlet.setUserId(null)` or `Inlet.reset()` when nobody is, also at a start with nobody. The user ID is in memory alone. It is what keeps one person's conversations from the next one who uses the device.

<!-- dart: arguments -->
```dart
support: const SupportOptions(databaseId: 'sup_…'),
```

<!-- dart: statements -->
```dart
final conversation = Inlet.support.openConversation(
  text: 'The export stays empty.',
  subject: 'Export', // all three optional
  email: 'alex@example.com', // shown to the team as claimed: it gives access to nothing
  name: 'Alex',
);
final id = conversation.id; // leads to it at once, before the server has it too
```

A message is in the snapshot at once as `sending`, is kept until the server has it, across restarts too, and becomes `sent` or `failed`. At most 20 wait at a time, for seven days.

### Showing it

The list, which opens one conversation:

<!-- dart: expression -->
```dart
ValueListenableBuilder(
  valueListenable: Inlet.support.snapshot,
  builder: (context, now, _) => ListView(
    children: [
      for (final one in now.conversations)
        ListTile(
          title: Text(one.subject),
          subtitle: Text('${one.state.code}, ${one.unread} unread'),
          onTap: () async {
            await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => Scaffold(body: Thread(id: one.id))));
          },
        ),
    ],
  ),
)
```

`Thread` is the conversation above a field that writes into it:

<!-- dart: top -->
```dart
class Thread extends StatefulWidget {
  const Thread({super.key, required this.id});

  final String id;

  @override
  State<Thread> createState() => _ThreadState();
}

class _ThreadState extends State<Thread> {
  final words = TextEditingController();

  @override
  void dispose() {
    words.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(
    children: [
      Expanded(child: ConversationScreen(id: widget.id)), // below
      TextField(
        controller: words,
        decoration: const InputDecoration(labelText: 'Your message'),
        onSubmitted: (text) {
          if (text.trim().isEmpty) return;
          Inlet.support.conversation(widget.id).send(text);
          words.clear();
        },
      ),
    ],
  );
}
```

`Inlet.support.snapshot` is a `ValueListenable` of the list: `conversations`, `unread`, `canWrite` (false for a person whom the team blocked) and `status`. `Inlet.support.conversation(id)` gives one of them, whose `snapshot` holds the `entries`. A conversation that waits to be opened is in the list too, with the number 0 and an ID that goes on leading to it while the application runs.

**Listening is what makes the SDK ask:** every five seconds for a conversation, every minute for the list, and not while the application is hidden. When the last widget that listens is gone, nothing more is asked for. A widget that is covered, by another route or in the other tab of a stack, still listens. This screen stops then:

<!-- dart: top -->
```dart
class ConversationScreen extends StatefulWidget {
  // The key makes another conversation another screen.
  ConversationScreen({required this.id}) : super(key: ValueKey(id));

  final String id;

  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> {
  late final conversation = Inlet.support.conversation(widget.id);

  @override
  void dispose() {
    conversation.release(); // takes back the pictures that were not sent
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // Not covered by another route, nor in a tab that is not shown.
    final isShown = (ModalRoute.isCurrentOf(context) ?? true) && Visibility.of(context);
    return ValueListenableBuilder(
      valueListenable: isShown ? conversation.snapshot : AlwaysStoppedAnimation(conversation.snapshot.value),
      builder: (context, now, _) {
        if (isShown) conversation.markRead(); // the team sees that the reply was read
        return ListView.builder(
          itemCount: now.entries.length,
          itemBuilder: (context, index) => switch (now.entries[index]) {
            SentEntry(:final markdown?) => Text.rich(replySpan(markdown, onLink: openLink)),
            SentEntry(:final text) => Text(text),
            PendingEntry(:final text, reason: null) => Text('$text (sending)'),
            PendingEntry(:final text) => Text('$text (not sent)'),
          },
        );
      },
    );
  }
}
```

`replySpan` draws the marks a reply may have: bold, italic, lists, quotes, links and code. It draws no picture, and opens no link but `http`, `https` and `mailto`. A link takes the keyboard and a screen reader. Without `onLink` its address is written behind its words. Its words take the style around the text, so give both one with `DefaultTextStyle.merge`. **Open a link outside of the application,** with [`url_launcher`](https://pub.dev/packages/url_launcher):

<!-- dart: top -->
```dart
void openLink(Uri address) => launchUrl(address, mode: LaunchMode.externalApplication);
```

What a person wrote is plain text: draw it with `Text`, and never with `replySpan`.

### Pictures

`conversation.addImage` takes what [`addScreenshot`](#pictures) takes, a `Uint8List` of a PNG, JPEG or WebP of at most 10 MB, or a `ui.Image`, which is made to fit. It goes with the next `send`, at most five with one, and **nothing of it leaves the device before that**. `removeImage` takes one back, and `release` all of them. Pictures are in memory alone: a message whose pictures were lost before they left, as by a restart, is `failed` with the reason `imagesLost`.

An entry lists its `attachments`. `loadImage` asks for one, each time, as whoever is there at that moment, so keep what you show:

<!-- dart: statements, not run -->
```dart
final file = await conversation.loadImage(attachment.id);
final bytes = file.bytes;
if (bytes != null && file.isImage) return Image.memory(bytes, cacheWidth: 800, semanticLabel: attachment.name);
```

A file that is no image (`isImage` is false) may be anything that somebody sent by email. Offer to save it, and never open it by yourself.

### People who sign in

Without a token, whoever wrote is known by a secret kept on the device, and reads the answers on that device alone. With `getUserToken` they find their conversations on every device, and the team knows who they are. It asks **your backend**, which alone holds a secret key:

```
POST /v1/projects/<project>/user-tokens     Authorization: Bearer isk_…
{"userId": "user_42"}                       answers {"token": "iut_…"}
```

<!-- dart: arguments -->
```dart
support: SupportOptions(databaseId: 'sup_…', getUserToken: askMyBackend),
```

<!-- dart: top -->
```dart
/// The token of who is signed in there, null when nobody is, and an error when it cannot be told.
Future<String?> askMyBackend() async {
  final answer = await http.post(Uri.parse('https://api.example.com/support-token'), headers: mySession);
  if (answer.statusCode == 401) return null;
  if (answer.statusCode != 200) throw Exception('No token.');
  return (jsonDecode(answer.body) as Map<String, dynamic>)['token'] as String;
}
```

- It is asked only while a user ID is set, for a token of that ID, which is kept in memory alone and asked for again a minute before it ends.
- `null` means that nobody is signed in: the person writes as the device. When it throws, messages wait and the status is `waitingForToken`: nothing is ever sent as nobody instead.
- What somebody wrote before signing in becomes theirs as they do. A change of person empties every snapshot at once. What the person before had not sent waits, unseen, for their return.

### Asking whether it was solved

When ratings are on, `canRate` is true once the team has solved the conversation. An answer is not kept for later, so say so when it did not arrive:

<!-- dart: elements -->
```dart
if (now.canRate)
  TextButton(
    onPressed: () async {
      final result = await conversation.rate(RatingAnswer.yes);
      if (!result.isOk) sayThatItDidNotArrive();
    },
    child: const Text('Yes, this solved my problem'),
  ),
```

`RatingAnswer.no` opens the conversation again. Either takes a `comment`.

### What is sent, and what is kept

The text and what you give with it, the platform, the system, the runtime, the version, build and ID of the application, the language, your attributes, and the session, the user and, while analytics is on, the installation. `identity: false` sends none of the last three. `beforeSend` sees each message first, as a map with the fields of the API.

`Inlet.support.forget()` deletes the secret of the device and every message that waits, whoever wrote it. **What was written without a token can then not be read in the application any more.** On the web every page of the same origin can read the secret; `keepSecret: false` keeps it for the page alone.

| Option | Default | |
| --- | --- | --- |
| `databaseId` | required | `sup_…` |
| `getUserToken` | none | above |
| `attributes` | none | of everybody, at most 20: a `bool`, a number or up to 256 characters. `setAttributes` adds those of who is there now |
| `locale` | the person's | a BCP 47 tag |
| `identity` | `true` | |
| `beforeSend` | none | gives the message back, changed or not, or `null` to drop it. When it throws, the message fails |
| `timeout` | 20 s | of one request; six times that for a picture |
| `keepSecret` | `true` | the web alone |

`refresh` asks now, `discard` takes a failed message away, and `flush` sends what waits.

### When something fails

`Inlet.support.errors` is a stream of a `reason`, with the server's `status` and `code` when it answered. It never holds what was written, nor a proof.

| Reason | |
| --- | --- |
| `network`, `timeout` | no answer of Inlet's; it is tried again |
| `rateLimited` | too many at once; a message waits, and a picture of somebody without a token is left out |
| `refused` | the server does not take it: `code` says why |
| `notFound` | not there, or not for who is there now |
| `capabilityMissing` | this Inlet does not serve Customer Support; asked again every ten minutes |
| `tokenUnavailable` | `getUserToken` gave none, or one of another user |
| `blocked` | the team blocked this person |
| `imagesLost` | of a message alone |

## Delivery

Everything waits on the device until the server has it: a report is written before the handler that saw the error returns, an event within a second, and everything as the application is hidden or closed. What did not leave goes at the next start. It is sent once: each thing has an ID that the server knows again.

- **Where.** In the application's support folder, under `inlet/`, or `inlet-debug/` for a debug build. At most 5 MB: past it the oldest events go first, then the oldest reports. Pictures are never written.
- **When a device refuses to store,** everything stays in memory for the run, and events are marked `ephemeral`.
- **When the server is busy.** A `429` stops the module it answered, for as long as it says. Without an answer the SDK tries again after a second, then twice as long each time, up to five minutes.
- **No redirect is followed,** since the next address would receive the proof of who wrote a conversation. Give the final address as `baseUrl`.
- **Your `HttpOverrides`** hold for the SDK too, outside the web: a proxy, a pinned certificate, and also one that accepts any certificate. An `http` address works, for a test on a local network, and is warned of.

`await Inlet.flush()` sends what waits, and ends when all has left or cannot, or after five seconds; `timeout` says otherwise.

`await Inlet.close()` ends every module: it writes what waits, tries to send it for two seconds, and gives the error handlers back. You may call `init` again after it, with other options too. **An application that ends itself with `exit` awaits it first,** or that end is taken for a crash.

<!-- dart: statements, not run -->
```dart
await Inlet.close();
exit(0);
```

A hot restart is a new run. A hot reload is not.

**Offline for weeks.** What waits is bounded, so the oldest goes: past 1,000 events, 200 crash reports, or 5 MB in all (2 MB on the web). The server also refuses events older than the database accepts, 30 days by default; a crash report older than 30 days is kept and dated when it arrives. Feedback submissions and support messages are dropped after seven days, and at most 20 of each wait. Config keeps the last values it had, however old.

**What it weighs.** A module that you give no options is left out of your build. Compressed, a web build grows by about 54 KB with crash reports alone, 34 KB with config alone, and 100 KB with all five modules. A release for Android grows by about 1.5 MB with all five. Starting with a thousand events and a hundred reports waiting takes pieces of about 4 ms on a Mac; a phone is slower.

## On the web

- **Give `app` to `init`.** On the web Flutter tells nobody of an error in a timer or a future, so the SDK runs `app` in a zone that hears of them. **Without `app`, such an error is heard by the page alone, and arrives as an `Error` without its type or message.** A binding that was made before `init` is outside it, and most errors are then not heard: call `WidgetsFlutterBinding.ensureInitialized()` inside `app`, or not at all.
- What waits is in `localStorage`, under keys that begin with `inlet_flutter:`, 2 MB at most. Every page of the same origin can read it. A page that uses `inlet-sdk` as well counts as two installations.
- The tabs of an origin are one session and one installation while analytics is on, and a page that is loaded again within the timeout goes on with its session.
- As a page is hidden or closed, up to 60 KiB of what waits leaves in requests that outlive it. The rest goes with the next page.
- A Content Security Policy must allow the address of your Inlet in `connect-src`.

## On phones

- An application that is hidden writes what waits and begins to send it. How long the system lets a request go on is up to the system.
- What a person leaves with the back button on Android goes on in the same process: the next start sends what waited.

## On computers

- Two windows of one application, each a process of its own, share one installation and send each their own. What a window that died had left is sent by the next one, three minutes after it started.
- As the application is asked whether it may quit, the SDK writes what waits. If yours then waits for an answer for more than a minute, and ends with `exit` or `AppExitType.required`, await `Inlet.close()` first.

## In tests

Under `flutter test` the package is silent, on the VM and in a browser: no timer, handler, zone, file or request. `init` runs `app`, throws nothing whatever it is given, and replaces the one before. Config answers its `defaults`, forms and conversations are empty, and every future ends. Nothing is to be mocked. An integration test on a device is known by its binding, where that is made before `init` is called.

For a test against a real Inlet, `runInTests: true` makes it a run like any other. The binding of a widget test puts a client of its own in the way of every request: set `HttpOverrides.global = null` after it is made.

## In other isolates

The SDK belongs to the isolate that runs the application. A call from another does nothing, and says so. `Isolate.run` and `compute` give their errors to whoever awaits them. For `Isolate.spawn`, pass them on:

<!-- dart: statements, not run -->
```dart
final errors = ReceivePort()
  ..listen((message) {
    if (message case [final Object error, final Object? stack]) {
      Zone.current.handleUncaughtError(error, StackTrace.fromString('$stack'));
    }
  });
await Isolate.spawn(work, argument, onError: errors.sendPort);
```

Do not call `init` in a handler of push messages or a background task: that is Dart that nobody sees, in a run of its own.

## What is sent and kept

Nothing is sent but what each section above says under "What is sent", what you pass, and the SDK's name and version. The SDK reads no advertising or vendor identifier, no model or name of the device, and no account. The server sees the network address of every request, as any server does: it records it with a feedback submission alone.

A person's no is written past every bound of the SDK. **On a device that is completely full it may be lost** with the run that heard it: keep the answer yourself, and pass it on at each start, as [Consent comes first](#consent-comes-first) says.

**On the device,** in the application's support folder under `inlet/` (`inlet-debug/` for a debug build; on Android in the folder beside it that is never backed up): the installation ID, the person's no, what waits to be sent, the config answers, the mark of each run, and the secret of Customer Support. Never a picture. A file that is damaged is ignored.

**On the web** all of that is in `localStorage`, under keys that begin with `inlet_flutter:`, and every page of the same origin can read it. Reports, config answers, submissions and the support secret are written there whatever the person said about analytics. So are the mark of each run, which is a random ID, when each crash was last reported (`dedupe-…`), when config was last fetched (`configat-…`) and which runs were seen (`runs-seen`).

**For an application that children use:** leave analytics off and do not turn it on; `installationId: false`, never turned on; `identity: false` for crash and feedback; set no user ID; leave out Customer Support; make forms without an address, a free text or a picture. What still leaves: errors with the kind of system, a config fetch with the system, version and language, and the network address with a submission. The law that applies is yours, the publisher's, to know.

## What to declare to the stores

The declaration is the publisher's. The SDK collects nothing to track people across the applications of others. Data is **linked to the user** when you set a user ID, or send a name or an address.

| Module | App Store privacy details | Apple privacy manifest, `NSPrivacyCollectedDataType…` | Google Play data safety | Purpose |
| --- | --- | --- | --- | --- |
| Crash | Crash Data; Other Diagnostic Data | `CrashData`, `OtherDiagnosticData` | Crash logs; Diagnostics | App functionality |
| Analytics | Product Interaction; Coarse Location (the country, unless the database turns it off) | `ProductInteraction`, `CoarseLocation` | App interactions; Approximate location | Analytics |
| Config | Device ID; Coarse Location (the same) | `DeviceID`, `CoarseLocation` | Device or other IDs; Approximate location | App functionality |
| Any module with an ID | Device ID (the installation), User ID (yours) | `DeviceID`, `UserID` | Device or other IDs; User IDs | As above |
| Feedback | Other User Content; Email Address (an email question); Photos or Videos (a picture) | `OtherUserContent`, `EmailAddress`, `PhotosorVideos` | Other user-generated content; Email address; Photos | App functionality |
| Customer support | Customer Support; Name, Email Address; Photos or Videos | `CustomerSupport`, `Name`, `EmailAddress`, `PhotosorVideos` | Other in-app messages; Name, Email address; Photos | App functionality |

The network address Inlet records with a feedback submission is for you to declare for what you use it for. In `PrivacyInfo.xcprivacy`, `NSPrivacyTracking` is `false`, and each type has `NSPrivacyCollectedDataTypeTracking` `false`. Apple's [app privacy details](https://developer.apple.com/app-store/app-privacy-details/) and Google's [data safety form](https://support.google.com/googleplay/android-developer/answer/10787469) change: check them when you publish.

## What differs from the other SDKs

| Subject | [`inlet-sdk`](https://www.npmjs.com/package/inlet-sdk) (JavaScript) | [`inlet-godot`](https://github.com/guiguito/inlet/tree/main/packages/godot/addons/inlet) | Here |
| --- | --- | --- | --- |
| A wrong configuration | Throws | Refuses, says so | Throws in debug, refuses otherwise |
| An uncaught error | A crash of its session | No crash | No crash; reported in every build |
| Unclean ends | Off, Electron only | On, except on the web | On, except on the web and in debug builds |
| Errors on the web | By the handlers | By the engine | Whole through `app`, in part without |
| Crash-free sessions on the web | Measured | Not measured | Not measured |
| Filters | Two for crash | One, synchronous | One, synchronous |
| Redirects | Followed | Refused, outside a browser | Refused everywhere |
| `submit` while a picture uploads | Sent without it | Waits | Waits |
| A picture too large | Refused | An image is made to fit | A `ui.Image` is made to fit; bytes are refused |
| Under a test | As any run | As any run | Silent |
| Tabs and one configuration | One asks for all | At a launch | At its next refresh |
| Snapshots and events | `subscribe`, callbacks | signals | `ValueListenable`, streams |
