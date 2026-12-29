# Release 16: what the engine answered

The questions of section 14 of the [PRD](../prd/godot-sdk.md), tried on December 29, 2026 with official builds, before anything of the addon was written. Small projects, not kept. macOS: 4.5.2 and 4.8, debug and release exports, the same in both. Web: 4.8, release, without threads, in Chromium. Android: 4.8, release, on an emulator with Android 15.

| Question | Answer | What follows |
| --- | --- | --- |
| What reaches a logger in a release export? | Pushed and engine errors, from any thread. No script error | As specified |
| With frames of the game? | Only with `always_track_call_stacks`. A debug export has them always | As specified |
| Do requests go on while the tree is paused, with `time_scale` 0, and across a change of scene? | Yes, on their own thread | `HTTPRequest` is enough |
| Is a redirect refused with `max_redirects` 0? | Yes: result 12, status 302, and nothing goes to the second address. In a browser it is followed | As specified |
| Does the window's input signal give an event that a node has dealt with? | Yes | No node of our own for input |
| Does a request go on when Android puts the game away? | One started as `APPLICATION_PAUSED` came got its answer; the game learned of it when it returned | GD-033 holds |
| Can the bridge send a request that outlives the page, and hear that it is hidden? | Yes, 50 KB in Chromium, on a listener of `visibilitychange`, without `eval` | GD-034 holds |
| Does `localStorage` last from one page to the next through the bridge? | Yes | As specified |
| Does starting a request hold a frame on the web? | 0.1 to 0.3 ms | Within the budget |
| What do the version calls return on Android? | `get_version()`: `35.12960925`, with the build. `get_version_alias()`: `15 (SDK 35 build 12960925)` | The SDK sends what stands before the first space of the alias, `15` |
| How is a whole number written that was read as a decimal? | `3.0`, `1000000000000000000000.0` | The SDK writes numbers itself |
| What does touching a small file cost? | 0.15 ms on the emulator | Once a minute stands |

Found on the way:
- On the web, an answer whose headers the browser does not show to the page is taken by Godot for no answer (result 6), although it came. Inlet's have a content type, which is shown. A test keeps it so.
- Two exports of projects with the same name, made at once, mix their files: they share a cache folder. The tools export one after the other.
- A release export holds back what it prints. The tests set `run/flush_stdout_on_print`.
- The official iOS library for simulators is for Intel processors alone, and the simulators of iOS 26 run arm64 alone. What concerns iOS needs a device, or a library built from Godot's source.

Still open: exceptions of C#; Firefox and Safari; the order of a plugin's autoload; the nine patterns of the fingerprint, which the examples of Task 1 settle; what call stacks cost on a phone; everything on iOS.
