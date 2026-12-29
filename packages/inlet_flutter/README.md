# inlet_flutter

Crash reports, UX analytics, remote config, feedback and customer support for Flutter, sent to your own [Inlet](https://github.com/guiguito/inlet) server. One package, in Dart alone, for Android, iOS, macOS, Windows, Linux and the web. Flutter 3.41 or later.

- [Install](#install)
- [Identity](#identity)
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
