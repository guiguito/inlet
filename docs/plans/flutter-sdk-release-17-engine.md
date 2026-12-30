# Release 17: what Flutter answered

The questions of section 14 of the [PRD](../prd/flutter-sdk.md), tried on December 29, 2026 with official builds, before anything of the package was written. Small applications, not kept: Flutter 3.44.6 and 3.50.4, in release, on Android 15 in an emulator, macOS 27, Chromium, Firefox and WebKit.

| Question | Answer | What follows |
| --- | --- | --- |
| Does `flutter symbolize` read a trace that was cut, and those of macOS? | From Flutter 3.47 on it reads none, not even an untouched one: it holds version 0.6.1 of Dart's decoder, which looks for `_kDartIsolateSnapshotInstructions`, now `_kDartSnapshotText`. The decoder itself, `native_stack_traces` 0.7.3, reads both, for Android and macOS, whole or cut | The README shows Dart's decoder |
| What must stay in the trace? | The build ID, the system, and for each frame its `virt` address and offset. With `isolate_dso_base` 0, `abs` equal to `virt`, and `isolate_instructions` the first frame's `virt` less its offset, both decoders read it. Zeros in place of `abs` do not do from 3.47 on | FL-052 is written this way: relative to the start of the library, so that no address of the memory is told |
| Does an application that is quit on macOS have time to write? | Yes: `didRequestAppExit` is asked first. Ended by a signal, it is told nothing | An unclean end, as from a task manager |
| Is an application swiped away on Android hidden first? | `inactive`, `hidden`, `paused`, `detached`, in that order | The mark rests at `hidden`, and is removed at `detached` |
| And with the back button? | The same four, the process lives on, and `main` runs again in it at the next start | FL-034 |
| Do `HttpOverrides` and a refused redirect hold with Dart's client? | Yes, with `followRedirects` false | As specified |
| Is the C library's `__system_property_get` there on Android 7 and on 32 bits? | Not tried. It is public in Android's NDK. Where the lookup fails the version is left out | As specified |

Still open, for a device or for a machine of continuous integration: how long a request goes on once iOS has paused the application; the order of the states as one is swiped away on iOS; a closed window on Windows and Linux; a rename over an open file on Windows; what a release adds on iOS and Windows.

Found on the way:
- The first frame of a trace can name a function of Flutter that has the same machine code as the application's.
- `Platform.operatingSystemVersion` is `Version 27.0 (Build 26A428)` on macOS, and holds the kind of the device and its build on Android.
