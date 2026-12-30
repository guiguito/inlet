# Inlet for Godot

Your game runs on machines you never see. This addon lets it tell you what happens there.
It sends to **Inlet**, a server you host yourself. You get five things:

- **Crashes.** Errors, grouped so that one bug is one row. Runs that ended without leaving.
- **Analytics.** Sessions, retention, funnels, and your own events.
- **Remote config.** Change a number in your game without shipping a new build.
- **Feedback.** A form you design in Inlet, answered inside your game.
- **Support.** A player writes to you from the game, and reads your answer there.

It is GDScript alone: no native library, no build step. It works with Godot 4.5 and later,
on Windows, macOS, Linux, Android, iOS and the web. Use any module without the others.

It draws nothing. You make the screens. The demo project, in `packages/godot/demo` of the
[Inlet repository](https://github.com/guiguito/inlet), has scenes you can copy.

It adds about 295 KB to an export. All five modules are in it, used or not. You can leave the
editor's part out: add `addons/inlet/plugin.gd` to the exclude filter of your export preset.

## Five steps to your first report

1. **Add the addon.** Unzip it so that you have `res://addons/inlet/`. Turn it on in
   **Project > Project Settings > Plugins**. It asks one question about call stacks: answer
   **Keep call stacks**. If you enable it by editing `project.godot` instead, open the editor
   once: that adds the autoload. If Godot says `Identifier "Inlet" not declared`, the plugin is
   off.
2. **Make a place for the reports.** In Inlet, create a project, a **crash database** (its ID
   begins with `cdb_`) and a **publishable key** (it begins with `ipk_`).
3. **Fill three settings** under **Project Settings > Inlet**: `base_url`,
   `publishable_key` and `crash/database_id`. Set `application/config/version` too.
4. **Run your game**, from the editor or as an export: both report.
5. **Break something.** Write `push_error("Hello from my game")` in a script and run that
   line. Open the crash database in Inlet. Your report is there, as a `PushedError` whose
   message is `<redacted>`: messages are hidden by default, see
   [Messages are redacted](#messages-are-redacted). The same error is sent once a day. To try
   again, move the line to a function with another name, or delete `user://inlet` (from the editor,
   `user://inlet-editor`).

Never put a **secret key** (`isk_…`) in a game. Everything in your project is in every build.
The addon refuses one.

On **Android**, turn on the **Internet** permission in your export preset. Without it nothing
is sent from a release build.

## Install

The addon adds one autoload, `Inlet`, before your own. Each module is a property of it:
`Inlet.crash`, `Inlet.analytics`, `Inlet.config`, `Inlet.feedback`, `Inlet.support`.

A module with a database ID in the settings starts by itself, before your first scene. To
start in code instead, turn `auto_start` off, or leave its ID empty, and call `init`:

```gdscript
Inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_…"})
Inlet.analytics.init({"database_id": "adb_123456789012"})
```

### Keep your own runs apart from your players'

A game run from the editor reports as any other, so that you can test all of it. Only the
unclean end is never reported there: you stop a game by killing it.

Give your development its own **project** in Inlet, with its own publishable key and its own
databases. Then give them to the same settings with the feature `debug`, which editor runs
**and debug exports** have. In **Project Settings**, select a setting and add an override for
`debug`; `project.godot` then holds:

```ini
[inlet]

publishable_key="ipk_players"
publishable_key.debug="ipk_development"
crash/database_id="cdb_players"
crash/database_id.debug="cdb_development"
```

The same goes for `inlet/analytics/database_id.debug`, `inlet/config/database_id.debug`,
`inlet/feedback/database_id.debug` and `inlet/support/database_id.debug`. So these are
`inlet/publishable_key.debug` and, for crash, `inlet/crash/database_id.debug`. A module
without an override uses your players' database. The value of every override is in every
build.

`setup` and `init` return `false` when they refuse something, and the console says why. No
call ever raises an error in your game.

### Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `base_url` | empty | The address of your Inlet. Required. Give the final one. |
| `publishable_key` | empty | A key that begins with `ipk_`. Required. |
| `app/version` | the project's version | The version of your game. One is required. |
| `app/build` | empty | The build, when one version has several. |
| `app/id` | empty | Such as `com.example.game`. |
| `auto_start` | on | Start each module that has a database ID before the first scene. |
| `debug` | off | Print what the SDK does. |
| `crash/database_id` | empty | The crash database, `cdb_…`. |
| `crash/enabled` | on | Capture from the start. |
| `crash/channel` | empty | Such as `beta` or `steam`. |
| `crash/engine_errors` | off | Also capture engine errors that no script of yours caused. |
| `crash/unclean_exit` | on | Report a run that ended without leaving. |
| `crash/identity` | on | Attach the session and installation IDs. Your user ID is sent either way. |
| `analytics/database_id` | empty | The analytics database, `adb_…`. |
| `analytics/enabled` | on | How analytics starts when the player has chosen nothing. |
| `analytics/session_timeout_minutes` | 30 | Minutes without playing before a new session, 1 to 240. |
| `config/database_id` | empty | The config database, `cfg_…`. |
| `config/defaults_file` | empty | The JSON file of defaults that Inlet's History exports. |
| `config/installation_id` | on | Keep a random ID on the device for percentage rollouts. |
| `config/activation` | `launch` | When a new answer applies: `launch` or `immediate`. |
| `feedback/database_id` | empty | The feedback database, `fdb_…`. |
| `feedback/identity` | on | Attach the session, user and installation IDs. Off: none. |
| `support/database_id` | empty | The support database, `sup_…`. |
| `support/identity` | on | Attach the session, user and installation IDs. Off: none, but a user token still says who. |
| `support/keep_secret` | on | Web only. See [Web](#web). |

### setup options

`setup` takes the settings of the whole addon, without their folder. They win over the
Project Settings.

| Option | Setting |
| --- | --- |
| `base_url` | `base_url` |
| `publishable_key` | `publishable_key` |
| `auto_start` | `auto_start` |
| `debug` | `debug` |
| `version` | `app/version` |
| `build` | `app/build` |
| `id` | `app/id` |

Each `init` takes the settings of its module without their folder, such as `database_id`,
and the options listed under each module.

### Autoload calls

| Call | What it does |
| --- | --- |
| `setup(options)` | Gives in code what the settings would. |
| `set_user_id(id)` | Who is signed in, for every module. `null` or `""` for nobody. |
| `reset()` | Sign-out: clears the user ID and starts a new session. |
| `await flush(seconds)` | Waits until everything left, or the time is over. For before you quit. |
| `await take_screenshot(hidden)` | An `Image` of the game, without the nodes of `hidden`. |

The game never waits for Inlet when it quits. Wait first if you must. Nothing is sent before
the first frame: `Inlet.flush` in the `_ready` of your first scene waits for it.

```gdscript
await Inlet.flush(2.0)
# get_tree().quit()
```

### Autoload signals

| Signal | When |
| --- | --- |
| `debug_message(message, detail)` | What the SDK does, in detail. Show it in a debug view. |

Connect a **method of your scene** to a signal of the SDK, not a lambda. When a scene is
freed, Godot removes the connections of its methods. A lambda that uses nothing of its scene
stays connected.

## Crash reports

### A released game does not report script errors

Godot's release templates leave out the code that finds them. A call on `null`, a missing
key, a bad type: in a release export nothing is raised, and no tool can see it. The function
may stop there, or the whole game may crash. A crash is reported at the next start, as an
unclean end.

What to do:

- Give your testers **debug exports**. There, script errors are reported.
- In code that must not fail, call `push_error` or `Inlet.crash.capture_error` when your game
  can tell that something is wrong.
- Keep **call stacks** in release builds (**Debug > Settings > GDScript > Always Track Call
  Stacks**). Without them, pushed errors all look alike and engine errors are not captured.
- A game that dies is still reported at its next start, as an **unclean end**.

### What is captured

- `push_error` of your scripts.
- Engine errors that your script caused, such as a node that is not found.
- Shader errors.
- C# exceptions that nothing caught, where Godot logs them.
- In debug exports, script errors.
- Runs that ended without leaving (not from the editor, on the web or on a dedicated server).

Warnings are never captured. An error does not end the game, so it does not count as a crash
in your crash-free figure. An unclean end does. A power cut or a task manager also ends a run
uncleanly, so that figure can be lower than the truth.

### Capturing by hand

`capture_error` takes a name, a message, and the call stack of the line that calls it. Both
it and `capture_message` work from any thread.

```gdscript
Inlet.crash.capture_error("SaveFailed", "The save file could not be written.", {"tags": {"slot": "2"}})
Inlet.crash.capture_message("The level took more than a minute to load.")
Inlet.crash.set_tag("modded", true)
```

With the default redaction, these texts are hidden too, and all your messages count as one
error: they are all `<redacted>`. Two `push_error` in one function are one error too. Set a
`redaction` (below), or give each its own group:

```gdscript
Inlet.crash.capture_message("The level took too long.", {"fingerprint": ["slow-level"]})
```

### What is sent

The error's kind, type, message and frames (function, file, line). Your version, build and
channel. The system, its version and architecture, and the Godot version. Your tags and
context. The session and installation IDs, unless `identity` is off. **The user ID you set is
sent even with `identity` off**: set none if it must not leave.

Never sent by itself: the engine's log, printed lines, variable values, node names and paths,
the scene, the command line, environment variables, and paths outside `res://`.

### Messages are redacted

By default a message that your game pushes is replaced by `<redacted>`. A message that
GDScript or the engine writes stays, without what a player may have typed. This is on purpose:
a message is where personal data leaks. Pick a policy:

```gdscript
Inlet.crash.redaction = InletRedaction.by_pattern # Removes addresses, paths, URLs and long keys.
Inlet.crash.redaction = InletRedaction.except([RegEx.create_from_string("^Save ")]) # Only these.
Inlet.crash.redaction = InletRedaction.keep # Everything. Only if your messages are safe.
Inlet.crash.redaction = InletRedaction.by_shape # The default.
```

### Filtering

`before_send` sees each report before it is queued. Return it, a changed copy, or `null` to
drop it.

**Set hooks in an autoload** (Project Settings > Globals > Autoload), below `Inlet`. A hook
lives as long as the node that holds it. When that node is freed, nothing leaves any more, and
the console says so.

```gdscript
# res://inlet_hooks.gd, an autoload
extends Node


func _ready() -> void:
	Inlet.crash.before_send = filter


func filter(report: Dictionary) -> Variant:
	if str(report.get("kind")) == "message":
		return null
	var kept := report.duplicate(true)
	kept.erase("user")
	return kept
```

Rules for every hook (`before_send`, `redaction`):

- **A hook may not wait.** No `await` inside.
- **Write it as a method**, not a lambda. Godot cannot check a lambda.
- **Build what you return.** In a release export, a filter that fails half-way is not seen.
  What it had given so far is used. Return `null` first where you are not sure.
- A hook that stopped working lets nothing through.

### Delivery and limits

A report is written to the device, then sent. It stays until the server answers, across
restarts. An error page of a proxy, while the server is replaced, or a sign-in page of a network is no answer, for this
module as for the others: what waits is kept. One error is sent once in 24 hours, and at most five reports an hour. Up to 200
reports wait. A repeated error costs your game almost nothing.

### Unclean ends

Each run keeps a small file, touched every minute. A run that did not remove it died. It is
reported within three minutes of the next start. On a phone, a game ended in the background is
not reported: that is normal there.

### Crash options

| Option | Default | |
| --- | --- | --- |
| `database_id` | empty | Required. |
| `enabled` | on | |
| `channel` | empty | |
| `engine_errors` | off | |
| `unclean_exit` | on | |
| `identity` | on | |
| `before_send` | none | See [Filtering](#filtering). |
| `redaction` | `InletRedaction.by_shape` | |
| `sample_rate` | 1.0 | 0 to 1. The share of reports sent. |
| `timeout` | 20 | Seconds for each request. |
| `queue_size` | 200 | At most 200. |
| `app_roots` | every file of `res://` but `addons` | Which paths are your game's. |
| `dedupe` | on | `false` sends every report, or a dictionary with the limits below. |
| `tags` | `{}` | Added to every report. |

### dedupe options

| Option | Default | |
| --- | --- | --- |
| `per_fingerprint` | 86400 | Seconds before the same error is sent again. |
| `per_hour` | 5 | Reports each hour. |

### capture_error options

| Option | |
| --- | --- |
| `kind` | The envelope's kind, `exception` by default. |
| `handled` | `true` by default: the game goes on. |
| `tags` | Merged over the module's. |
| `context` | Any data of yours for this report. |
| `fingerprint` | Your own grouping. |

`capture_report(report)` takes a whole envelope, for what the SDK cannot see, such as a crash
your own tool found. `previous_run` in it means: it is about the run before this one.

### Crash calls

| Call | |
| --- | --- |
| `init(options)` | Starts the module. |
| `capture_error(type, message, options)` | Gives the report's ID, or `""`. |
| `capture_message(message, options)` | Words alone. |
| `capture_report(report)` | A whole envelope. |
| `set_tag(key, value)` | |
| `set_tags(tags)` | |
| `set_enabled(is_enabled, drop_queue)` | Off keeps the queue, unless `drop_queue`. |
| `await flush(seconds)` | |
| `close()` | Stops the module. |

### Crash signals

| Signal | When |
| --- | --- |
| `sent(id, report, envelope)` | The server has it. |
| `dropped(id, reason, detail)` | It will never arrive. |

### Crash reasons

| Reason | Why it was dropped |
| --- | --- |
| `disabled` | The module is off. |
| `sampled` | `sample_rate`. |
| `bounds` | Something is too large or of the wrong kind. |
| `dedupe` | Sent already, or past the hourly limit. |
| `beforeSend` | Your filter returned `null`, or failed. |
| `queue-full` | Too many wait. |
| `refused` | The server refused it. |

## UX analytics

### Consent first

Where a player must agree before you count them (an installation ID stored on a device
generally needs consent in the European Union; you decide), first turn off **both**
`analytics/enabled` and `config/installation_id` in the Project Settings. Config is on by
default, and stores and sends an installation ID at the first start.

Then connect `on_consent` to your Yes button. Call it again at later starts, only if your game
saved that yes:

```gdscript
extends Node


## Connect your Yes button to this, and call it at later starts if your game saved that yes.
func on_consent() -> void:
	Inlet.analytics.set_enabled(true)
	Inlet.config.set_installation_id_enabled(true)
	Inlet.analytics.track("level_won", {"params": {"level": 3, "seconds": 48.5}})
	Inlet.analytics.screen("Shop")
```

To forget a player: `Inlet.analytics.set_enabled(false, true)`. It deletes the installation ID
and everything kept with it. Also call `Inlet.config.set_installation_id_enabled(false)`, or
config makes a new one.

`track` takes a name, and params that are booleans, numbers or strings. It returns at once,
from any thread. An event with any other value, such as a `Vector2`, is dropped.

```gdscript
Inlet.set_user_id("player-42")
Inlet.analytics.set_attribution("spring-campaign")
Inlet.analytics.set_experiment("shop_layout", "b")
Inlet.analytics.track("item_bought", {"category": "shop", "params": {"item": "torch"}})
```

### What is sent

An event ID, the time, the name, a category, the installation ID, your user ID, the session
ID, your attribution and experiments, your params, the version, build and ID of your game,
the platform, the system and its version, the runtime, the language, and whether the ID could
be stored. Nothing that tells one device from another: no unique ID of the device, no model,
no processor name, no account. The server can derive a country from the request, unless the
database says not to. It does not keep the network address.

### Standard events

The addon sends these by itself. `standard_events` turns one off.

| Event | When |
| --- | --- |
| `app_installed` | The first run for an installation. |
| `app_updated` | The version or build changed. |
| `app_started` | Each new session. |
| `session_crashed` | A crash ended a session. |

`screen_viewed` is sent when you call `screen`. Scene names are never sent.

A session ends after 30 minutes without playing, or after 24 hours. Playing counts: the SDK
notes that there was input, never which key.

### Delivery

Events leave every 10 seconds (5 on the web), when 50 wait, when the window loses focus, and
on `flush`. They are written to the device first, so a killed game loses none. The queue holds
1,000; past that the oldest go. A `429` from the server pauses analytics, not crash reports.

A game that is offline for weeks loses events past the thousandth, and events older than the
server accepts (30 days unless your database says otherwise).

### Analytics options

| Option | Default | |
| --- | --- | --- |
| `database_id` | empty | Required. |
| `enabled` | on | In code, it wins over the setting and the player's earlier choice. |
| `session_timeout_minutes` | 30 | |
| `before_send` | none | As for crash: no `await`, a method, return the event or `null`. |
| `timeout` | 20 | Seconds per request. |
| `queue_size` | 1000 | |
| `batch_size` | 50 | At most 100. |
| `flush_interval` | 0 | Seconds. 0 means 10, or 5 on the web. |
| `attribution` | empty | |
| `experiments` | `{}` | |
| `user_id` | empty | |
| `standard_events` | all on | See below. |

### standard_events

| Name | |
| --- | --- |
| `app_installed` | |
| `app_updated` | |
| `app_started` | Off, sessions and retention have no data. |
| `session_crashed` | |

### track options

| Option | |
| --- | --- |
| `category` | |
| `params` | |
| `timestamp` | Seconds since 1970, or RFC 3339 text. |
| `attribution` | For this event only. |
| `experiments` | For this event only. |

### Analytics calls

| Call | |
| --- | --- |
| `init(options)` | |
| `track(name, options)` | |
| `screen(name, params)` | |
| `set_attribution(value)` | On every later event. |
| `set_experiment(key, variant)` | At most five. `null` clears one. |
| `set_enabled(is_enabled, forget)` | |
| `get_installation_id()` | |
| `get_session_id()` | |
| `await flush(seconds)` | |
| `close()` | |

### Analytics signals

| Signal | When |
| --- | --- |
| `dropped(id, reason, detail)` | An event will never arrive. |

### Analytics reasons

| Reason | Why |
| --- | --- |
| `disabled` | Analytics is off. |
| `bounds` | A name or value the server would refuse. |
| `beforeSend` | Your filter returned `null`, or failed. |
| `queue-full` | Too many wait. |
| `refused` | The server refused it. |
| `missing-identity` | No installation or user ID. |

A **dedicated server** (export feature `dedicated_server`) is nobody's device. Analytics does
not start by itself there. Call `init` to count it on purpose.

## Remote config

Publish values in Inlet. Read them in your game. A read never waits and never fails: you get
the server's value, or your default, or what you pass.

### Wait in your loading screen

If your game reads a value before the first answer arrives, that answer waits for the next
launch. So wait a moment in your loading screen:

```gdscript
extends Node


func _ready() -> void:
	await Inlet.config.ready(1.5) # true with the new values, false after 1.5 s.
	var health := Inlet.config.get_int("boss_health", 240)
	var greeting := Inlet.config.get_string("greeting", "Hello")
	print(greeting, " ", health)
```

### Where new values apply

With `activation` at `launch`, a new answer waits for the next launch, so nothing changes
under the player. Apply it where a change is safe, **between two levels, not during one**:

```gdscript
extends Node


func _ready() -> void:
	Inlet.config.updated.connect(_on_updated)


func _on_updated(activated: PackedStringArray, staged: PackedStringArray) -> void:
	print("Changed: ", activated, ". Waiting: ", staged)


func level_finished() -> void:
	await Inlet.config.refresh(false)
	Inlet.config.activate()
```

A parameter marked **live** in Inlet applies as soon as it is fetched. On a phone, a return
after 30 minutes counts as a launch.

### Defaults

Put your defaults in the project, so that they go with the build. In Inlet, **History** exports
them as a JSON file. Set `config/defaults_file` to it, and make sure it is **part of the
export** (in the export preset, include `*.json`).

`get_details(key)` says where a value came from: its `source` is `remote`, `default` or
`fallback`. A misspelt key gives your fallback. `fetched_at` is in milliseconds since 1970.

A whole number stays whole. `get_value` gives 5 for a remote 5 and 5.5 for a remote 5.5.
`get_int` gives the default for a remote 5.5 and reports `type-mismatch`.

### The installation ID

Config keeps a random ID on the device so that a percentage rollout stays stable. Where that
needs consent, set `config/installation_id` off and allow it in your `on_consent`, as
[Consent first](#consent-first) shows.

Attributes are what your team's rules may look at:

```gdscript
Inlet.config.attributes = {"difficulty": "hard"}
```

**What a fetch sends:** the platform, the system and its version, the version, build and ID of
your game, the SDK's name and version, the language, your attributes, your user ID if you set
one, the installation ID if it may, and the tag of the values it already has. The server can
derive a country from the request.

Targeting is not access control. Anyone with your publishable key can ask for any user's
values. Do not put a secret in a config value.

### Config options

| Option | Default | |
| --- | --- | --- |
| `database_id` | empty | Required. |
| `defaults_file` | empty | |
| `installation_id` | on | |
| `activation` | `launch` | |
| `defaults` | none | A dictionary. It wins over `defaults_file`. |
| `attributes` | `{}` | At most 20: booleans, numbers or text. |
| `user_id` | empty | |
| `refresh_interval_minutes` | 5 | A floor, 5 to 1440. The database's interval applies when larger. |
| `timeout` | 10 | Seconds. |
| `locale` | the system's | |

### Config calls

| Call | |
| --- | --- |
| `init(options)` | |
| `await ready(seconds)` | `true` when this launch's values are in. |
| `get_value(key, fallback)` | |
| `get_bool(key, fallback)` | |
| `get_int(key, fallback)` | |
| `get_number(key, fallback)` | |
| `get_string(key, fallback)` | |
| `get_json(key, fallback)` | Read-only. |
| `get_details(key)` | `value`, `source`, `version`, `fetched_at`, `stale`. |
| `get_all()` | |
| `get_experiments()` | |
| `activate()` | Applies the waiting answer. Gives the keys that changed. |
| `await refresh(activate_too)` | Fetches now. |
| `set_attributes(given)` | |
| `set_installation_id_enabled(is_enabled)` | |
| `get_installation_id()` | |
| `close()` | |

### Config signals

| Signal | When |
| --- | --- |
| `updated(activated, staged)` | Values changed, or a new answer waits. |
| `failed(reason, detail)` | A fetch failed, or a value had another kind. |

### Config reasons

| Reason | What happens |
| --- | --- |
| `network` | It retries. |
| `timeout` | It retries. |
| `rate-limited` | It waits. |
| `refused` | The kept values stay. |
| `not-found` | The kept values stay. |
| `capability-missing` | The server has no config. It asks again later. |
| `type-mismatch` | You get the default or your fallback. |

On the web, an answer is read and written on the game's own thread: about 12 ms for a very
large one (512 KB) on a desktop.

## Feedback

The form is designed in Inlet. Your game shows it. A **session** is one player's pass through
it, with the answers, the pictures and the outcome.

```gdscript
extends Control

var session: InletFeedbackSession


func _ready() -> void:
	var made: Dictionary = await Inlet.feedback.create_session()
	if not made["ok"]:
		print("No form: ", made["error"]["code"])
		return
	session = made["value"]
	session.changed.connect(_on_changed)
	_on_changed(session.get_snapshot())


func _on_changed(snapshot: Dictionary) -> void:
	var page: Dictionary = snapshot["page"]
	var elements: Array = page["elements"]
	print("Page %d of %d: %d elements. %s" % [snapshot["page_index"] + 1, snapshot["page_count"], elements.size(), snapshot["status"]])


func answer(question_id: String, option_id: String) -> void:
	session.set_answer(question_id, {"option_id": option_id})


func send() -> void:
	if session == null:
		return # The form is not there yet, or could not be read.
	var outcome: Dictionary = await session.submit()
	if outcome["status"] == "invalid":
		print(outcome["details"])
```

### Elements of a form

A page's `elements` are these, by `type`. All have `id`.

| Type | Keys | Answer |
| --- | --- | --- |
| `title`, `subtitle`, `body_text` | `text` | none |
| `choice` | `label`, `helper_text`, `required`, `option_kind` (`text` or `emoji`), `selection` (`single` or `multi`), `orientation`, `options` (`id`, `label`, `emoji`) | `option_id` or `option_ids` |
| `text` | `label`, `helper_text`, `required`, `multiline`, `max_length`, `placeholder` | `value` |
| `email` | `label`, `helper_text`, `required`, `placeholder` | `value` |
| `screenshot` | `label`, `helper_text`, `required`, `max_count`, `accepted_media_types`, `max_file_bytes` | by `add_screenshot` |

`helper_text`, `placeholder` and `emoji` may be absent.

Answers are `{"option_id": …}`, `{"option_ids": […]}` or `{"value": "text"}`. `next()` checks
the page and goes on; `submit()` checks everything.

`submit()` gives a `status`: `accepted`, `duplicate`, `pending`, `invalid` or `failed`.
`pending` means it is queued and will be sent. The session's `status` is `editing`,
`uploading`, `submitting`, `submitted`, `failed` or `expired`.

**A form needs the network to open.** A player who is offline cannot answer. A submission
that the server never received is lost once its intent ends, thirty minutes by default. A
submission that waits for the network is dropped after seven days, and at most 20 wait.

### What is sent

The form's version, your player's answers, the pictures they added, and the `client_context` you
pass. With `identity` on, also the session ID, your user ID, and the installation ID while
analytics is on. Nothing else is added. Inlet records the sender's network address.

### Screenshots

The SDK never takes a picture by itself. Take one, show it to the player, then attach it:

```gdscript
extends Control

var session: InletFeedbackSession


func report(picture_question: String, menu: Control) -> void:
	# Do not hide `menu` yourself before this has ended: pass it here, and it is hidden for the shot.
	var image: Image = await Inlet.take_screenshot([menu])
	if image != null:
		await session.add_screenshot(picture_question, image)
```

`take_screenshot` gives `null` where nothing is drawn, such as on a server or a minimised
window.

`add_screenshot` takes an `Image`, a texture, the bytes of a picture, or a path. An `Image` is
made smaller to fit the question. A file that is too large is refused. Making a picture of
1080 lines ready takes about a tenth of a second on a recent Mac, and a third of a second for a
very noisy one. A picture of 2160 lines can take up to 3 seconds. A phone is slower, and on the
web without threads the game waits: do it while a menu is open. Godot
does not tell how much of an upload has left, so show a spinner without a percentage.
Screenshots are never written to the device.

### Feedback options

| Option | Default | |
| --- | --- | --- |
| `database_id` | empty | Required. |
| `identity` | on | |
| `before_send` | none | Takes `{form_version, answers, client_context}`. As for crash. |
| `client_context` | `{}` | Added to every submission, up to 16 KiB. |
| `timeout` | 20 | Seconds per request. |

### create_session options

| Option | |
| --- | --- |
| `form_version` | Only the active version is served. Leave it out. |
| `client_context` | Merged over the module's. |
| `retain_screenshot_bytes` | `true` by default, so that an expired upload can be sent again. |

### Feedback calls

| Call | |
| --- | --- |
| `init(options)` | |
| `await get_form()` | `{ok, value}` or `{ok, error}`. |
| `await refresh_form()` | |
| `await create_session(options)` | `{ok, value}` with an `InletFeedbackSession`. |
| `await flush(seconds)` | |
| `close()` | |

### Feedback signals

| Signal | |
| --- | --- |
| none | |

### Session calls

| Call | |
| --- | --- |
| `get_snapshot()` | What to draw, read-only. |
| `set_answer(question_id, answer)` | |
| `next()` | |
| `back()` | |
| `validate_page()` | |
| `await add_screenshot(question_id, source)` | |
| `await remove_screenshot(question_id, attachment_id)` | |
| `await submit()` | |
| `abandon()` | Nothing is sent. |

### Session signals

| Signal | |
| --- | --- |
| `changed(snapshot)` | |

### Feedback errors

Errors come as `{code, message}`. Codes that the server sends, such as `form_not_published`
or `http_404`, are passed on as they are. These are the SDK's own:

| Code | |
| --- | --- |
| `client_closed` | The module is not started, or was closed. |
| `form_version_unknown` | That version is not the active one. |
| `network_unavailable` | No answer from Inlet. |
| `submission_already_pending` | Another version of this submission waits. |
| `dropped_by_before_send` | Your filter returned `null`. |
| `before_send_failed` | Your filter failed. |
| `client_context_too_large` | Over 16 KiB. |
| `session_closed` | The session is over. |
| `session_abandoned` | |
| `intent_expired` | The server's time for this submission ran out. |
| `unknown_question` | |
| `too_many_attachments` | |
| `unsupported_image_format` | |
| `file_too_large` | |
| `missing_required_answer` | In `details`, as the ones below. |
| `invalid_answer` | |
| `invalid_email` | |
| `answer_too_long` | |
| `invalid_option` | |
| `attachment_reference_invalid` | |

## Customer support

A player writes to your team from the game and reads the answers there. It needs a **support
database** (`sup_…`).

**Say who is signed in at every start, at every sign-in, and at every sign-out.** Call
`Inlet.set_user_id(id)` when somebody is signed in, and `Inlet.set_user_id(null)` or
`Inlet.reset()` when nobody is, also at a start with nobody. This keeps one person's
conversations from the next one who uses the device.

```gdscript
extends Control

var conversation: InletConversation


func _ready() -> void:
	Inlet.support.changed.connect(_on_inbox)


func _on_inbox(snapshot: Dictionary) -> void:
	print("Unread: ", snapshot["unread"])


func write(text: String) -> void:
	conversation = Inlet.support.open_conversation(text)
	conversation.changed.connect(_on_changed)


func _on_changed(snapshot: Dictionary) -> void:
	for entry: Dictionary in snapshot["entries"]:
		print(entry["status"], " ", entry["text"])
	conversation.mark_read()


func hide_screen() -> void:
	# A screen that is hidden but not freed goes on asking. Release it.
	if conversation != null:
		conversation.release()
```

**Listening makes it ask.** While something is connected to `changed`, the SDK asks the server
for news. It stops when your scene is freed, and while the window is minimised. A game that
is paused by its own menu goes on asking.

A message is in the snapshot at once as `sending`, is kept across restarts, and becomes `sent`
or `failed`. A message that waits is dropped after seven days.

### Showing replies safely

A reply has `text` and `markdown`. Show `InletText.to_bbcode(markdown)` in a `RichTextLabel`
with `bbcode_enabled`. Show anything a person wrote in a `Label`. Never put their words in a
`RichTextLabel` any other way.

```gdscript
extends Control

@onready var words: RichTextLabel = $Words


func _ready() -> void:
	words.bbcode_enabled = true
	words.meta_clicked.connect(_open)


func show_reply(entry: Dictionary) -> void:
	words.text = InletText.to_bbcode(str(entry["markdown"]))


func _open(address: Variant) -> void:
	OS.shell_open(str(address))
```

### What is in an entry

`conversation.get_snapshot()["entries"]` lists them, oldest first. Every entry has the same
keys. What is not known yet is `null`.

### Conversation entries

| Key | What it is |
| --- | --- |
| `id` | The entry. `null` until the server has it. |
| `position` | Its place. `null` until then. |
| `kind` | `message` is the player's, `reply` is your team's. `null` until then. |
| `at` | When, as RFC 3339 text. |
| `text` | The words, plain. |
| `markdown` | Of a reply, the words with their marks. |
| `author` | Of a reply, the team member's name. |
| `message_id` | The player's own message, for `discard`. |
| `attachments` | A list of `{id, name, type, bytes, width, height}`, for `load_image`. |
| `images` | Of a message that waits: `{name, state}`, `state` being `uploading`, `uploaded` or `failed`. |
| `status` | `sent`, `sending` or `failed`. |
| `reason` | Of a failed one. See [Message reasons](#message-reasons). |

A reply from the team is an entry whose `kind` is `reply`.

`load_image(id)` gives an `ImageTexture` for a picture, and the bytes of any other file. Never
open those bytes by itself.

### People who sign in

Without a token, the player is known by a secret kept on the device. They read the answers on
that device alone. With `get_user_token`, they find their conversations on every device.
Your **backend** makes the token, with your secret key:

```
POST /v1/projects/<project>/user-tokens     (Authorization: Bearer isk_…)
{"userId": "player-42"}                     answers {"token": "iut_…"}
```

Set `get_user_token` in an autoload: once the node that holds it is freed, no token comes, and
messages wait for ever.

```gdscript
# res://inlet_hooks.gd, an autoload
extends Node


func _ready() -> void:
	Inlet.support.get_user_token = ask_my_backend


func ask_my_backend() -> Variant:
	# Ask your server, which knows who is signed in. Return the token as text,
	# false when nobody is signed in, and null when you could not get one.
	return false
```

- Return **`false`** for a player with no token: they write as the device.
- Return the **token** otherwise.
- `null` or `""` mean "no token yet": messages wait. A function that breaks gives these too.

This one may wait: it is called with `await`.

### Asking whether it was solved

When ratings are on, `can_rate` is true once your team solved the conversation. Ask, then:

```gdscript
extends Node

var conversation: InletConversation


func _ready() -> void:
	conversation = Inlet.support.open_conversation("The third door does not open.")


func solved_it() -> void:
	var result: Dictionary = await conversation.rate("yes")
	if not result["ok"]:
		print("It did not arrive: ", result["reason"])
```

### What is sent

The text and what you give with it, the platform, the system, the runtime, the version, build
and ID of your game, the language, your attributes, and the session, user and installation
IDs. With `identity` off none of those three is in the message. A user token, when you use
`get_user_token`, still says who the player is. `before_send(message)` sees each message first; `null` drops
it. Write it as a method, `func filter(message: Dictionary) -> Variant`: a lambda of another
shape looks like one that drops every message. Set it in an autoload, as every hook: once its
node is freed, no message leaves.

```gdscript
# res://inlet_hooks.gd, an autoload
extends Node


func _ready() -> void:
	Inlet.support.before_send = filter
	Inlet.support.set_attributes({"level": 3})


func filter(message: Dictionary) -> Variant:
	return message
```

`Inlet.support.forget()` deletes the device's secret and every message that waits. The player
can then no longer read what they wrote without a token.

### Support options

| Option | Default | |
| --- | --- | --- |
| `database_id` | empty | Required. |
| `identity` | on | |
| `keep_secret` | on | Web only. |
| `before_send` | none | |
| `get_user_token` | none | |
| `attributes` | `{}` | Of everybody. At most 20. |
| `locale` | the system's | |
| `timeout` | 20 | Seconds. Six times that for a picture. |

### open_conversation options

| Option | |
| --- | --- |
| `images` | A list, as `add_image` takes them. At most 5, of 10 MB each. |
| `subject` | |
| `email` | |
| `name` | |

### Support calls

| Call | |
| --- | --- |
| `init(options)` | |
| `open_conversation(text, options)` | Gives an `InletConversation`. |
| `conversation(id)` | One that the snapshot lists. |
| `get_snapshot()` | `conversations`, `unread`, `can_write`, `status`. |
| `await refresh()` | |
| `set_attributes(given)` | Of who is here now. |
| `forget()` | |
| `await flush(seconds)` | |
| `close()` | |

The snapshot's `status` is `idle`, `loading`, `ready`, `waiting-for-token` or `unavailable`.

### Support signals

| Signal | |
| --- | --- |
| `changed(snapshot)` | |
| `failed(reason, detail)` | |

### Conversation calls

| Call | |
| --- | --- |
| `get_snapshot()` | `conversation`, `entries`, `images`, `can_rate`, `rating`, `status`. |
| `send(text)` | At most 10,000 characters. |
| `add_image(image)` | For the next message. Gives its ID. |
| `remove_image(id)` | |
| `await load_image(id)` | `{ok, value}` or `{ok, reason}`. |
| `discard(message_id)` | Removes a failed message. |
| `mark_read()` | |
| `await rate(answer, comment)` | `yes` or `no`. A comment of up to 1,000 characters. |
| `release()` | No longer shown. |

### Conversation signals

| Signal | |
| --- | --- |
| `changed(snapshot)` | |

### Support reasons

`failed`, `rate` and `load_image` give one of these.

| Reason | |
| --- | --- |
| `network` | It tries again. |
| `timeout` | It tries again. |
| `rate-limited` | It waits. |
| `token-unavailable` | No token yet. Messages wait. |
| `capability-missing` | The server has no support. |
| `refused` | The server does not accept it. |
| `blocked` | Your team blocked this person. |
| `not-found` | The conversation is not theirs, or is gone. |

### Message reasons

An entry that is `failed` has a `reason`.

| Reason | |
| --- | --- |
| `refused` | |
| `blocked` | |
| `not-found` | |
| `images-lost` | The game closed before its pictures left. |

## What is kept on the device

In `user://inlet/` (`user://inlet-editor/` in the editor): the installation ID, the player's
opt-out, events and reports and submissions that wait, config answers, a file per run, and
the support secret with messages that wait. Never a picture. At most 5 MB, and the oldest
events go first. A file that was damaged is ignored: it never stops your game.

- **Cloud saves.** If your store copies `user://` between machines, leave out `user://inlet`.
  Otherwise two machines share one installation ID and one support secret.
- **Mods.** Scripts that a mod adds count as your game's own. They can read what the game
  can. Tag those runs, such as `Inlet.crash.set_tag("modded", true)`, to tell them apart.
- **Offline for weeks.** Events past the thousandth, and those the server finds too old, are
  lost. Submissions and support messages are dropped after seven days.

## Web

- Give the **final address** of your Inlet: a browser follows redirects by itself.
- The SDK keeps its data in the page's `localStorage`, not in `user://`. Where the browser
  refuses to store, everything stays in memory and events are marked as such.
- Your game may run on another origin than Inlet. Both kinds of export work, with or without
  threads.
- Config answers, reports that wait and the support secret are written to `localStorage`
  whatever the player said about analytics.
- When the page is hidden or closed, up to 60 KiB of events and reports leave with it. They are kept until a yes: what was
  refused then, or not heard, is sent once more, and the server knows it again.
- A config answer is read and written on the game's thread. Without threads, so is a picture.
- **`keep_secret`**: the support secret is in `localStorage`, which every game on the same
  address can read, as on a site that hosts many games. Turn `support/keep_secret` off there.
  The player then no longer finds what they wrote after closing the page.
- There are no unclean-end reports, and no crash-free figure. Each load is a new session.

## Mobile

- When the game goes to the background, what waits is written and sent for as long as the
  system lets it. The rest waits for the next time.
- A game ended by the system in the background is not reported as a crash.
- Android needs the **Internet** permission in the export preset.

## C#

A C# project uses the same autoload. Every argument is a Godot type. Read a module with
`Get`, and call it with `Call`:

```csharp
var inlet = GetNode<Node>("/root/Inlet");
var analytics = inlet.Get("analytics").AsGodotObject();
var options = new Godot.Collections.Dictionary {
    { "params", new Godot.Collections.Dictionary { { "level", 3 } } }
};
analytics.Call("track", "level_won", options);
analytics.Connect("dropped", Callable.From((string id, string reason, Variant detail) => GD.Print(reason)));
```

A call that waits (`ready`, `submit`, `flush`) gives a function state: await its `completed`
signal. When it did not need to wait, `Call` gives the result itself.

```csharp
var result = config.Call("ready", 1.5);
if (result.AsGodotObject() is GodotObject state && state.GetClass() == "GDScriptFunctionState")
    result = (await ToSignal(state, "completed"))[0];
```

A C# exception that nothing caught is reported where Godot logs it. C# has not been tried
with a .NET build of Godot yet: tell us what you find.

## Errors

- `init` and `setup` return `false` and print one line that says what is wrong: a secret key,
  an empty version, a missing address, a database ID with the wrong prefix.
- A call to a module that has not started does nothing, warns once, and returns what a
  disabled module returns. `capture_error`, `capture_message` and `track` may be called from
  any thread. Every other call belongs on the main thread.
- A redirect, a refused key, a database that is not there: the console says it once, and the
  modules give their reason on their signals.
- An address that has not answered at all is named once a run, at the first failure. A wrong
  address and a player without a network look the same, so that line can be either.
- A base URL that ends in `/v1` is refused. An option that does not exist is named once.
- Nothing the SDK does raises an error in your game.

## Children

For a game that children play:

- Turn analytics off (`analytics/enabled` off, and do not turn it on).
- Turn `config/installation_id` off.
- Turn `crash/identity` and `feedback/identity` off.
- Set no user ID.
- Do not use the support module.
- Make forms without an email address, a free text or a picture.

What still leaves: errors, with the kind of device and system; a config fetch, with the system,
the version and the language, if you use config; and with a submission the network address. The law that applies is for you, the publisher, to know.

## What to declare to the stores

The declaration is yours to make, as the publisher. The addon collects nothing to track people
across the products of others. In Godot's iOS export options, the fields are
`privacy/collected_data/<category>/collected`, `linked_to_user`, `used_for_tracking` (leave
it off) and `collection_purposes`; keep `privacy/tracking_enabled` off.

Data is **linked to the user** when you set a user ID, or send a name or address.

| Module | App Store privacy | Godot iOS category | Google Play data safety | Purpose |
| --- | --- | --- | --- | --- |
| Crash | Diagnostics: Crash Data, Other Diagnostic Data | `crash_data`, `other_diagnostic_data` | App info and performance: Crash logs, Diagnostics | App functionality |
| Analytics | Usage Data: Product Interaction; Location: Coarse Location (country, unless the database turns it off) | `product_interaction`, `coarse_location` | App activity: App interactions; Location: Approximate location | Analytics |
| Config | Identifiers: Device ID; Location: Coarse Location (country, unless off) | `device_id`, `coarse_location` | Device or other IDs; Approximate location | App functionality |
| Any module with an ID | Identifiers: Device ID (installation), User ID (yours) | `device_id`, `user_id` | Device or other IDs; Personal info: User IDs | As above |
| Feedback | User Content: Customer Support or Other User Content; Contact Info: Email Address (email question); Photos or Videos (screenshot) | `customer_support`, `other_user_content`, `email_address`, `photos_or_videos` | App activity: Other user-generated content; Personal info: Email address; Photos | App functionality |
| Support | User Content: Customer Support; Contact Info: Name, Email Address; Photos or Videos | `customer_support`, `name`, `email_address`, `photos_or_videos` | Messages: Other in-app messages; Personal info: Name, Email address; Photos | App functionality |

**Network address.** With a feedback submission, Inlet records the sender's IP address.
Apple and Google ask you to declare it for what you use it for. Analytics, config, crash and
support do not keep it.

Apple's [app privacy details](https://developer.apple.com/app-store/app-privacy-details/) and
Google's [data safety form](https://support.google.com/googleplay/android-developer/answer/10787469)
change: check them when you publish.

## What differs from inlet-sdk

| Subject | `inlet-sdk` (JavaScript) | Here |
| --- | --- | --- |
| Runs from the editor | Reported like any other | The same, but no unclean end |
| Wrong configuration | Throws at `init` | Refuses, says why, does nothing |
| Uncaught errors | Captured in every build | Script errors in debug exports only |
| Crash of a session | Errors count | Only unclean ends |
| Redaction | Shapes of JavaScript | Shapes of Godot |
| Filters | Two, one may wait | One, never waits |
| Session in a browser | Shared by tabs | One for each load |
| Activity | Events and captures | Also the player's input |
| Server mode | In Node | None |
| Upload progress | 0 to 1 | 0, then 1 |
| Redirects | Followed | Refused, outside a browser |
| Nobody signed in | `getUserToken` gives `null` | `get_user_token` gives `false` |
| Numbers | One kind | `get_int` and `get_number` |
| Times | Milliseconds | Seconds |
| Pictures too large | Refused | An `Image` is made to fit |
| Browser name and version | Sent | Not sent |
| Unclean ends | Off, Electron only | On, but for the web and dedicated servers |

Names follow GDScript: `setUserId` is `set_user_id`, `onDrop` is the signal `dropped`,
`onError` is `failed`, `captureException` is `capture_error`, `config.get` is `get_value`,
`getBoolean` is `get_bool`, `redactPatterns` is `InletRedaction.by_pattern` and `redactExcept`
is `InletRedaction.except`.
