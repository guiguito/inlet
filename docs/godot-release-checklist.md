# Before a release of the Godot SDK

What no emulator, browser or continuous integration can show (Godot SDK GD-102). Run it for each release of `inlet-godot`, and keep the results below. The rest is in the suites: `node packages/godot/tools/test.mjs unit --godot=all`, `contract`, and the trials `crash-exported.mjs`, `web-game.mjs` and `phone.mjs`.

## What you need

- An Android phone with developer mode, and an iPhone with an Apple developer account in Xcode.
- An Inlet that the phones reach over `https`, with one project and a database of each kind. Never the one your customers use.
- The demo, `packages/godot/demo`, with the address, the key and the five IDs in Project Settings, Inlet, or typed on its first screen. `inlet/auto_start` stays off: the demo starts the modules itself, and counts nobody before their yes. Raise the version in the settings for each round, so that its reports can be told apart.
- Godot's export templates of the latest version, and call stacks kept (`debug/settings/gdscript/always_track_call_stacks`).

## On each phone, with a release export

Mark each line done, or say what happened.

What a run that was killed or swiped away left behind, and its unclean end, are looked for once it is known to be dead: up to four minutes, with the application on the screen. Installing over an application that is open ends it, and is reported as an unclean end.

| | Do | Expect |
| --- | --- | --- |
| 1 | Install, open, say no. Play for a minute | Nothing in the analytics database. No installation ID in a crash report |
| 2 | Say yes | `app_installed` and `app_started`, one session, with the phone's system and a version you know |
| 3 | Press the button that pushes an error | A group named after the demo's function. The message is `<redacted>` |
| 4 | Fill in the form, with a screenshot, and send | The submission, with its picture and no more than was asked |
| 5 | Write to support, answer from the inbox | The answer is on the phone within a minute, and marked read once it was seen |
| 6 | Press the home button. Wait ten minutes, return | No crash. The same session |
| 7 | Press the home button. Open ten other applications, so that the system ends the game. Open it again | No unclean end |
| 8 | Swipe the game away from the list of recent ones, while it is in front. Open it again | No unclean end |
| 9 | Press the button that ends the engine. Open the game again, and wait four minutes | One unclean end, of the version that ran. Its session counts as crashed |
| 10 | Airplane mode. Open, play, press everything, close. Network back, open again | Everything arrives once, the message to support too |
| 11 | Publish a config value while the game is open, then close it and open it again | The value is there at the second start, or at once for a live parameter |
| 12 | Lock the phone while a form with a picture is being sent | It arrives once |
| 13 | Look at the game for a minute with the frame rate shown, then press the error button twenty times | No visible pause |
| 14 | Say no, with "forget" | The profile has nothing new. A new yes makes another installation |

On one of the two: the largest text of the system, and a screen reader over the consent screen.

## On computers

| | Do | Expect |
| --- | --- | --- |
| 1 | Windows and Linux: a release export of the demo. Open, close with the window's button, open | No unclean end |
| 2 | The same, ended from the task manager, opened again, four minutes | One unclean end |
| 3 | Two windows at once, closed one after the other | No unclean end, and one installation |

## What is measured

On the slowest phone: the budgets of section 9.5 of the [requirements](prd/godot-sdk.md), with `packages/godot/tests/speed`. Note the figures, not only that they pass.

## Results

| Date | Version | Device and system | Lines that failed | Figures |
| --- | --- | --- | --- | --- |
| 2026-12-30 | 0.1.0, demo 1.0.2 | Oppo CPH2305, Android 16, Adreno 730 | None of the 14. 7 by `am kill`; the report of 10 with the network of the game cut by `cmd connectivity`. Large text and a screen reader still to do | 60 frames a second, at most one frame skipped while twenty errors were pushed |
| 2026-12-30 | 0.1.0, demo 1.0.3 | iPhone 16, iOS 27.2.1 | None of those done, by a UI test that pressed the buttons: 1 to 9, 11 and 14; 10 without closing the game. **Not done:** 12 with the phone locked, 13, large text, VoiceOver | Not measured |
