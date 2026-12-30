# Before a release of the Flutter SDK

What no emulator, browser or continuous integration can show (Flutter SDK FL-101). Run it for each release of `inlet_flutter`, and keep the results below. The rest is in the suites: `node packages/inlet_flutter/tool/test.mjs unit --flutter=all`, `web`, `contract`, and the trials `web.mjs`, `phone.mjs` and `obfuscated.mjs`.

## What you need

- An Android phone with developer mode, and an iPhone with an Apple developer account in Xcode.
- An Inlet that the phones reach over `https`, with a project of its own and a database of each kind. Never the one your customers use.
- The example, `packages/inlet_flutter/example`: `flutter run --release` on each phone. The address, the key and the IDs are typed on its first screen, and kept. Raise the version in its `pubspec.yaml` for each round, so that its reports can be told apart.

## On each phone, in release

Mark each line done, or say what happened.

What a run that was killed or swiped away left behind, and its unclean end, are looked for once it is known to be dead: up to four minutes, with the application on the screen. Installing over an application that is open ends it, and is reported as an unclean end.

| | Do | Expect |
| --- | --- | --- |
| 1 | Install, open, say no. Use it for a minute | Nothing in the analytics database. No installation ID in a crash report |
| 2 | Say yes | `app_installed` and `app_started`, one session, with the phone's system and a version you know |
| 3 | Press each error button | A group for each, named after the example's function. The messages are `<redacted>` |
| 4 | Fill in the form, with a picture from the phone's library, and send | The submission, with the picture you chose and nothing else |
| 5 | Write to support, answer from the inbox | The answer is on the phone within a minute, and marked read once it was seen |
| 6 | Go home. Wait ten minutes, return | No crash. The same session |
| 7 | Go home. Open ten other applications, so that the system ends it. Open it again | No unclean end |
| 8 | Swipe it away from the recent ones. Open it again | No unclean end |
| 9 | Android: leave with the back button or gesture, open it again | No unclean end. What was waiting has left |
| 10 | Press the button that ends the process. Open it again | One unclean end, of the version that ran. Its session counts as crashed |
| 11 | Airplane mode. Open, use everything, close. Network back, open again | Everything arrives once, within four minutes, the message to support too |
| 12 | Publish a config value while it is open, then close it and open it again | The value is there at the second start, or at once for a live parameter |
| 13 | Lock the phone while a form with a picture is being sent | It arrives once |
| 14 | iPhone: go home the moment an event was tracked | It arrives, then or at the next start: note which |
| 15 | Say no, and forget. Then yes | The profile has nothing new. The new yes makes another installation |
| 16 | iPhone: move to another phone from a backup, or restore one, with the line of the README for backups and without | With it, a new installation. Without, the same one on both |

On one of the two: the largest text of the system, and TalkBack or VoiceOver from the consent to a sent message.

## On computers

| | Do | Expect |
| --- | --- | --- |
| 1 | Windows, Linux and macOS: the example in release. Open, close with the window's button, open | No unclean end |
| 2 | The same, ended from the task manager, opened again, four minutes | One unclean end |
| 3 | Two windows at once, closed one after the other | No unclean end, and one installation |

## What is measured

On the slowest phone, in release: the budgets of section 9.5 of the [requirements](prd/flutter-sdk.md), which `tool/phone.mjs` prints. Note the figures, not only that they pass.

## Results

| Date | Version | Device and system | Lines that failed | Figures |
| --- | --- | --- | --- | --- |
| 2026-12-30 | 0.1.0, example 1.0.1 | Oppo CPH2305, Android 16 | None of the 14 for Android. 7 by `am kill`. Large text and TalkBack still to do | An answer of support shown after 16 s, 10 of them the time to take it back |
| 2026-12-30 | 0.1.0, example 1.0.1 | iPhone 16, iOS 27.2.1 | None of those done, by a UI test that pressed the buttons: 1 to 3, 5 to 8, 10 to 12, 14 (it arrived while the application was hidden) and 15. **Not done:** 4 and 13 with a picture, 16, large text, VoiceOver | An unclean end told at the next start, at once |
