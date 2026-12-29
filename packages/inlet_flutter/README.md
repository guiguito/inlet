# inlet_flutter

Crash reports, UX analytics, remote config, feedback and customer support for Flutter, sent to your own [Inlet](https://github.com/guiguito/inlet) server. One package, in Dart alone, for Android, iOS, macOS, Windows, Linux and the web. Flutter 3.41 or later.

- [Install](#install)
- [Identity](#identity)
- [Crash reports](#crash-reports)
- [UX analytics](#ux-analytics)
- [Remote config](#remote-config)
- [Feedback](#feedback)
- [Delivery](#delivery)
- [On the web](#on-the-web)
- [On phones](#on-phones)
- [On computers](#on-computers)
- [In tests](#in-tests)
- [In other isolates](#in-other-isolates)

## Install

**1. Add the package.**

```
flutter pub add inlet_flutter
```

**2. Allow the network.** Flutter's template allows it on Android in debug and profile builds alone, and on macOS not for what an application asks for itself. A release without this sends nothing.

- Android, in `android/app/src/main/AndroidManifest.xml`, above `<application`:

  ```xml
  <uses-permission android:name="android.permission.INTERNET"/>
  ```

- macOS, in `macos/Runner/DebugProfile.entitlements` and `macos/Runner/Release.entitlements`:

  ```xml
  <key>com.apple.security.network.client</key>
  <true/>
  ```

When it is missing, the console of every build says which line to add.

**3. Call `Inlet.init` first thing in `main`,** with the address of your Inlet, a publishable client key, the version of your application and the databases you use. Both are on the Integrate tab of each database.

```dart
import 'package:flutter/material.dart';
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

A module without options does not start. `init` returns at once, needs no `await`, and makes no binding while it is given `app`.

A key that begins with `isk_` is a secret key, and must never be in an application. With a wrong key, address, version or database ID, a debug build stops with an `ArgumentError` that says what is wrong. A profile or release build runs `app`, says it once in the console, and starts nothing. After that no call of the SDK throws, and none of its futures ends in an error.

### The version

Dart cannot read the version of the application, so `init` asks for it. Give it as a constant, or as you build:

```
flutter build apk --dart-define=APP_VERSION=1.4.0
```

```dart
release: const InletRelease(String.fromEnvironment('APP_VERSION', defaultValue: 'dev')),
```

Or read it with [`package_info_plus`](https://pub.dev/packages/package_info_plus), as `readRelease` instead of `release`. What happens before it has answered is kept, and takes the version then.

```dart
readRelease: () async {
  final info = await PackageInfo.fromPlatform();
  return InletRelease(info.version, build: info.buildNumber, id: info.packageName);
},
```

If it throws, gives an empty version or has not answered in ten seconds, the console says so, the application goes on, and the modules do not start.

An `app` that awaits something makes the binding first, before its first `await`:

```dart
app: () async {
  WidgetsFlutterBinding.ensureInitialized();
  await loadSettings();
  runApp(const MyApp());
},
```

### Your own runs

A debug build reports as a release does, so that you can test all of it. To keep your runs apart from people's, give them a project of their own:

```dart
publishableKey: kDebugMode ? 'ipk_of_the_project_for_development' : 'ipk_of_the_project',
```

with the database IDs of that project in the same way. A debug build keeps its files apart from those of the others.

### What the SDK says

Warnings are printed once each, in debug and profile builds. Every build prints four: a module that did not start and why, a permission that is missing, a key or database that the server refused, and an address that never answered or redirects. `Inlet.debugMessages` is a stream of all of them and of the details. A message never holds what a person wrote, but its `error`, which is what a hook of yours threw, may.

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
if var folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appendingPathComponent("inlet") {
  try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  var values = URLResourceValues()
  values.isExcludedFromBackup = true
  try? folder.setResourceValues(values)
}
```

## Crash reports

Reports what goes wrong to a crash database, which groups it into one row for each distinct bug, so that an error at every frame is one line and one message to your team.

```dart
crash: const CrashOptions(databaseId: 'cdb_…'),
```

**By default, your own error messages arrive as `<redacted>`.** That is no fault: see [Redaction](#redaction). And **in a build with `--split-debug-info` or `--obfuscate`, each release makes its own groups**: see [Builds without names](#builds-without-names).

### What is captured

- Every error that nobody caught: what Flutter gives to `FlutterError.onError` and `PlatformDispatcher.onError`, and on the web what [`app`](#on-the-web) lets it hear. One that Flutter met while it built, laid out or painted a widget is of the kind `render-error`, any other `exception`. The application goes on after either, so neither ends its session as crashed.
- **A run that ended without leaving,** as `unclean-exit`, at a later start: Dart sees no native crash, and this is how you know that there was one, though not why. It is on in profile and release builds, off in debug builds, where you end the application by killing it, and never on the web. A phone's application counts from the moment it is in front of a person, and not while it is hidden.
- What you capture yourself.

Whoever had these handlers before still hears of every error: another tool sets its own before `Inlet.init`. An application that assigns `FlutterError.onError` after `init` takes the place of the SDK's, unless it calls the one it found. What Flutter calls silent, such as a picture that did not load, is not reported.

These ends are not crashes, and are counted as `unclean-exit` all the same: a battery that ran out, a task manager, a system that needed the memory of an application in front, a profile run that you stopped, an application that calls `exit` without `await Inlet.close()`, and one that asks a question for over a minute before it ends and does not await `close`. `uncleanExit: false` turns it off.

### By hand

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

The same crash is reported once in 24 hours by one device, and five of any kind in an hour, also across starts. `dedupe: DedupeOptions(perHour: 20)` says otherwise, and `dedupe: null` sends each. An error that repeats is told apart by its type, message and first frame, and costs next to nothing; past 30 different ones in a minute, the others are not looked at.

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
| `appPackages` | the one that holds `main` | The packages whose frames are yours. Name those of your team here. In a debug build, `Inlet.debugMessages` says which it took |
| `installHandlers` | `true` | Whether errors that nobody caught are captured |
| `uncleanExit` | `true`, but `false` in a debug build | Whether a run that ended without leaving is reported |

## UX analytics

```dart
analytics: const AnalyticsOptions(databaseId: 'adb_…', enabled: false),
```

`enabled: false` sends nothing until the person agrees (see Consent below). Leave it out where nothing has to be asked.

```dart
Inlet.analytics.track('level_done', category: 'game', params: {'level': 3, 'won': true});
Inlet.analytics.screen('home');
```

A param is a `bool`, a finite number or a `String` of at most 256 characters: an enumeration is not turned into its name for you. An event has a name of up to 64 letters, digits, `_ . : -`, and at most 25 params. What the server would refuse is dropped on the device and told to `Inlet.analytics.dropped`, with the reason `disabled`, `bounds`, `beforeSend`, `queue-full`, `refused` or `missing-identity`.

**Sent by itself:** `app_installed`, `app_updated` and `app_started` (turn each off with `standardEvents`; without `app_started` there are no sessions, retention or crash-free sessions), and `session_crashed` for a session that ended in a crash. On a phone they wait for the application to be in front of a person. No screen is sent by itself: a route's name may hold an order's number or a person's. To send the names you choose:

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

**Consent.** To send nothing until the person agrees, start with `enabled: false`, and once your own screen has their answer, on this launch and on each later one, pass it on:

```dart
analytics: const AnalyticsOptions(databaseId: 'adb_…', enabled: false),
```

```dart
if (theirStoredAnswer) Inlet.analytics.setEnabled(true);
```

While off, nothing but the choice is written. `Inlet.analytics.setEnabled(false)` keeps the choice for the next launch; `setEnabled(false, forget: true)` also deletes the installation, and what waits.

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

## Remote config

```dart
config: const ConfigOptions(databaseId: 'cfg_…', defaults: {'greeting': 'Hello', 'boss_health': 240, 'shop_open': true}),
```

```dart
final greeting = Inlet.config.getString('greeting');
final health = Inlet.config.getInt('boss_health', 240);
```

A read never waits and never fails: the active value of the server, else the default, else what you give. A remote value of another type than the default is left out, with `type-mismatch` on `errors`. `getInt` takes 5.0 and refuses 5.5.

**When a new value applies.** A launch starts on the answer of the launch before, and what it fetches waits for the next one, so that nothing changes under a person's eyes. The first answer of a launch applies at once when nothing was read yet: to wait for it on the first screen, before anything is read,

```dart
app: () async {
  WidgetsFlutterBinding.ensureInitialized();
  await Inlet.config.ready(timeout: const Duration(milliseconds: 1500));
  runApp(const MyApp());
},
```

A read before it, `ready` excepted, leaves the answer for `activate()` or the next launch. A live parameter and `activation: ConfigActivation.immediate` apply on arrival, and a widget follows them with `values`:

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

`errors` tells `network`, `timeout`, `rate-limited`, `refused`, `not-found`, `capability-missing` and `type-mismatch`; after `refused` or `not-found` nothing is fetched until the next launch. `updates` tells the keys staged and activated.

## Feedback

A form that the team makes and publishes in Inlet, drawn by your application with its own widgets.

```dart
feedback: const FeedbackOptions(databaseId: 'fdb_…'),
```

```dart
final made = await Inlet.feedback.createSession();
final session = made.value;
if (session == null) return; // made.error!.code is form_not_published, network_unavailable, …

session.setAnswer(ratingId, {'optionId': goodId});
session.setAnswer(wordsId, {'value': 'The map is great.'});
final result = await session.submit();
```

A session is one person's pass through the form that was active as it began. `session.snapshot` is a `ValueListenable` of what to show: the page and its `elements`, the answers, what is wrong, the pictures and the status. A listener is never called inside the call that changed something, so that `setAnswer` in `initState` harms nothing. `next()`, `back()` and `validatePage()` check the answers with the server's own rules, without a request. Draw an element by its `type` (`title`, `subtitle`, `body_text`, `choice`, `text`, `email`, `screenshot`) and draw nothing for a type you do not know.

```dart
ValueListenableBuilder(
  valueListenable: session.snapshot,
  builder: (context, now, _) => Column(
    children: [
      for (final element in now.page.elements) ...[
        Text(element.text ?? element.label),
        if (element.type == 'choice')
          for (final option in element.options)
            TextButton(
              onPressed: () => session.setAnswer(element.id, {'optionId': option.id}),
              child: Text(option.emoji ?? option.label),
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
)
```

A choice of several takes `{'optionIds': [a, b]}`, and each answer exactly one of `optionId`, `optionIds`, `value` and `attachmentIds`. Call `session.dispose()` when the screen is left: a submission that was asked for still leaves. `session.abandon()` forgets the answers. After `Inlet.close()` an open session stays as it was and takes nothing to the server: make another after the next `init`.

### Pictures

`addScreenshot` takes the bytes of a PNG, JPEG or WebP, which are checked and sent as they are, or a `ui.Image`, which is encoded as PNG and made smaller until it fits the question and 25 million pixels. Bytes that are too many are refused (`file_too_large`): Flutter has no encoder for the smaller formats. Ask the picker to shrink them. A phone's HEIC photo is no accepted type.

With [`image_picker`](https://pub.dev/packages/image_picker):

```dart
final picture = await ImagePicker().pickImage(source: ImageSource.gallery, maxWidth: 2000, imageQuality: 85);
if (picture != null) await session.addScreenshot(questionId, await picture.readAsBytes());
```

With [`file_picker`](https://pub.dev/packages/file_picker):

```dart
final file = await FilePicker.pickFile(type: FileType.image);
if (file != null) await session.addScreenshot(questionId, await file.readAsBytes());
```

A picture of your application itself: put a `RepaintBoundary` with a key around it, and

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

A submission carries the session and, when set, the user, and the installation while analytics is on. `identity: false` sends none of them.

| Option | Default | |
| --- | --- | --- |
| `databaseId` | required | `fdb_…` |
| `clientContext` | none | merged into every submission, at most 16 KiB |
| `beforeSend` | none | gets `formVersion`, `answers` and `clientContext` as a map; gives it back, changed or not, or `null` to drop it |
| `identity` | `true` | |
| `timeout` | 20 s | of one request, uploads excepted |

`createSession` also takes `formVersion`, `clientContext` (merged over the options') and `retainScreenshotBytes` (`true`: kept in memory to upload again should an intent run out). `flush` sends what waits.

## Delivery

Everything waits on the device until the server has it: a report is written before the handler that saw the error returns, an event within a second, and everything as the application is hidden or closed. What did not leave goes at the next start. It is sent once: each thing has an ID that the server knows again.

- **Where.** In the application's support folder, under `inlet/`, or `inlet-debug/` for a debug build. At most 5 MB: past it the oldest events go first, then the oldest reports. Pictures are never written.
- **When a device refuses to store,** everything stays in memory for the run, and events are marked `ephemeral`.
- **When the server is busy.** A `429` stops the module it answered, for as long as it says. Without an answer the SDK tries again after a second, then twice as long each time, up to five minutes.
- **No redirect is followed,** since the next address would receive the proof of who wrote a conversation. Give the final address as `baseUrl`.
- **Your `HttpOverrides`** hold for the SDK too, outside the web: a proxy, a pinned certificate, and also one that accepts any certificate. An `http` address works, for a test on a local network, and is warned of.

`await Inlet.flush()` sends what waits, and ends when all has left or cannot, or after five seconds; `timeout` says otherwise.

`await Inlet.close()` ends every module: it writes what waits, tries to send it for two seconds, and gives the error handlers back. You may call `init` again after it, with other options too. **An application that ends itself with `exit` awaits it first,** or that end is taken for a crash.

```dart
await Inlet.close();
exit(0);
```

A hot restart is a new run. A hot reload is not.

## On the web

- **Give `app` to `init`.** On the web Flutter tells nobody of an error in a timer or a future, so the SDK runs `app` in a zone that hears of them. A binding that was made before `init` is outside it, and most errors are then not heard: call `WidgetsFlutterBinding.ensureInitialized()` inside `app`, or not at all.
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
