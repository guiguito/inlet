class_name InletCrash
extends "res://addons/inlet/core/module.gd"
## `Inlet.crash`: what goes wrong in the game, and runs that ended without leaving (GD-040 to GD-048, CR-090 to CR-119).
##
## Everything passes through one list, `Catcher`, that any thread may add to, and is dealt with here at the next frame.

const Catcher := preload("catcher.gd")
const Context := preload("../core/context.gd")
const Envelope := preload("envelope.gd")
const Fingerprint := preload("fingerprint.gd")
const Pacer := preload("../core/pacer.gd")

const DEDUPE := "dedupe"
## What `capture_error` and `capture_message` take in their options.
const OPTIONS: PackedStringArray = ["kind", "handled", "tags", "context", "fingerprint"]
## GD-045.
const AT_A_FRAME := 5
const MOST_WAITING := 200
## CR-098.
const AT_ONCE := 50
const BYTES_AT_ONCE := 256 * 1024
## 9.5: of a frame, for errors or for reports to send. What is left waits for the next, on a phone more than here.
const MOST_USEC := 1000
const HOUR_MS := 3600 * 1000
## Of a message, before its redaction: some rules take a time that grows with the square of it.
const LONGEST_MESSAGE := 1000
const CALL_STACKS := "debug/settings/gdscript/always_track_call_stacks"

## The server has it: `{report_id, group_id, is_new_group, is_regression}`, and the envelope as it left. `id` is what
## `capture_error` gave.
signal sent(id: String, report: Dictionary, envelope: Dictionary)
## It will not reach the server (CR-108): `disabled`, `sampled`, `bounds`, `dedupe`, `beforeSend`, `queue-full` or `refused`.
signal dropped(id: String, reason: String, detail: Variant)

## Takes every envelope before it is kept, and gives it back, changed or not, or null to drop it. One that broke lets nothing
## leave (GD-013).
var before_send := Callable()
## What a message looks like when it leaves (GD-044): one of `InletRedaction`, or a function that takes and gives a text.
var redaction: Callable = InletRedaction.by_shape

var _catcher := Catcher.new()
var _is_listening := false
var _is_enabled := false
var _may_write := false
var _is_leaving := false
var _tags := {}
var _tags_lock := Mutex.new()
var _pacer: Pacer
var _is_sending := false
## Of a frame, to read what is sent next. A variable for the tests, which a loaded machine would otherwise split into two requests.
var _usec_to_read: float = MOST_USEC
var _is_resting := false
# Which client this is, of those that `init` made: what one waited for is not the next one's.
var _client := 0
var _is_to_send := false
var _count := 0
# The keys of what waits, the oldest first: to list the device's folder at each report would take a frame's time.
var _queue: PackedStringArray = []
var _dedupe := {}
## CR-099, unless the option `dedupe` is false.
var _is_once := true
var _per_fingerprint_ms := 0.0
var _per_hour := 0
var _dead: Dictionary[String, bool] = {}
# Who was signed in when what is being taken in was captured, where that may no longer be who is: null otherwise.
var _user_then: Variant = null
# The sessions of earlier runs that were said to have ended in a crash: two reports may tell of one run.
var _flagged: Dictionary[String, bool] = {}
## GD-046: a run ends without leaving there as a matter of course. A variable for the tests, which run in the editor.
var _can_watch := can_watch(OS.has_feature)


func _defaults() -> Dictionary:
	return {
		"before_send": null, "redaction": null, "sample_rate": 1.0, "timeout": 20.0, "queue_size": MOST_WAITING, "app_roots": null,
		"dedupe": null, "tags": {},
	}


static func can_watch(has_feature: Callable) -> bool:
	return not ["web", "editor", "dedicated_server"].any(has_feature)


# --- What a project calls ---


## An error the game found itself: a name for its kind, words, and the call stack of here. `options`: `kind`, `handled`,
## `tags`, `context`, `fingerprint`. Gives the report's ID, or nothing when the module is off. From any thread.
func capture_error(type: String, message: String, options: Dictionary = {}) -> String:
	_core.know(&"crash.capture_error", options, OPTIONS)
	return _capture({"kind": "exception", "type": type, "message": message, "traces": Engine.capture_script_backtraces(false)}, options)


## Words alone, without a call stack. From any thread.
func capture_message(message: String, options: Dictionary = {}) -> String:
	_core.know(&"crash.capture_message", options, OPTIONS)
	return _capture({"kind": "message", "type": "Message", "message": message, "traces": []}, options)


## A whole envelope, for what the SDK cannot see (CR-092), its keys as `before_send` has them; what it leaves out is filled in.
## With `previous_run`, it is of the run before this one, and carries the identity of that run or none.
func capture_report(report: Dictionary) -> String:
	if not _may(&"capture_report"):
		return ""
	return _capture({"report": report}, {})


func set_tag(key: String, value: Variant) -> void:
	set_tags({key: value})


## Added to every report from now on.
func set_tags(tags: Dictionary) -> void:
	if not _may(&"set_tags"):
		return
	var all := _tags.duplicate()
	for key: Variant in tags:
		if all.size() >= Envelope.MOST_TAGS and not all.has(key):
			_core.say("At most %d tags are kept: %s is left out." % [Envelope.MOST_TAGS, key])
		else:
			all[key] = tags[key]
	all = Envelope.fit_tags(all)
	_tags_lock.lock()
	_tags = all
	_tags_lock.unlock()


## CR-104: off, nothing is captured nor sent, and what waits stays, unless `drop_queue`.
func set_enabled(is_enabled: bool, drop_queue: bool = false) -> void:
	if not _may(&"set_enabled"):
		return
	if is_enabled != _is_enabled:
		_switch(is_enabled)
		_core.runs.touch()
	if is_enabled:
		_begin_to_send()
	elif drop_queue:
		_dedupe = {}
		_core.store.remove(_dedupe_key())
		var waiting := _waiting()
		_queue = []
		for key: String in waiting:
			_core.store.remove(key)
		_throw_away()
		for key: String in waiting:
			_drop(_id_of(key), "disabled")


## Waits until what was captured has left, or the time is over.
func flush(seconds: float = 5.0) -> void:
	if _may(&"flush"):
		await _core.within(seconds, _send_all)


## GD-047: whether a session that ends in a crash would be known to have.
func is_watching() -> bool:
	return _is_started and _is_enabled and _core.runs.is_watched


# --- The module's life ---


func _start() -> void:
	_pacer = Pacer.new(_core.clock)
	_client += 1
	_is_sending = false
	_is_resting = false
	_queue = []
	_dedupe = {}
	if _options["before_send"] != null:
		before_send = _hook(_options["before_send"])
	if _options["redaction"] != null:
		redaction = _hook(_options["redaction"])
	_tags = Envelope.fit_tags(Json.dictionary_of(_options, "tags"))
	var limits: Dictionary = {"per_fingerprint": 24.0 * 3600.0, "per_hour": 5}
	for name: String in limits if _options["dedupe"] is Dictionary else {}:
		var given: Variant = Settings.fitted(Json.dictionary_of(_options, "dedupe").get(name), limits[name])
		limits[name] = given if given != null else limits[name]
	_per_fingerprint_ms = limits["per_fingerprint"] * 1000.0
	_per_hour = limits["per_hour"]
	_is_once = not (_options["dedupe"] is bool and _options["dedupe"] == false)
	var roots: PackedStringArray = []
	for root: Variant in Envelope._list_of(_options["app_roots"]):
		roots.append(str(root))
	_catcher.app_roots = roots
	_catcher.wants_all = _options["engine_errors"]
	_core.runs.release["channel"] = _options["channel"]
	_core.runs.watched_for = _ending()
	_switch(Json.yes_of(_options, "enabled"))
	if not _is_listening:
		_is_listening = true
		# Never removed: the engine goes through its loggers without a lock, and another thread may be there. One that is off costs a line.
		OS.add_logger(_catcher)
		_core.store.evicted.connect(_evicted)
	if not Engine.print_error_messages:
		# Printed, since a warning is silenced with them.
		_core.say_plainly("crash captures nothing by itself: the engine is told to print no errors, and then tells no one. Turn off Application > Run > Disable stderr in the Project Settings (application/run/disable_stderr).")
	if not OS.is_debug_build() and ProjectSettings.get_setting(CALL_STACKS, false) != true:
		_core.warn("this build keeps no call stacks: pushed errors cannot be told apart, and errors of the engine are not captured. Turn on Debug > Settings > GDScript > Always Track Call Stacks in the Project Settings.")


## What is no function gives nothing of use, as one that broke: a filter that was to be there lets nothing through.
func _hook(given: Variant) -> Callable:
	if given is Callable:
		return given
	_core.warn("before_send and redaction of crash are functions. What was given is none, so that nothing passes it.")
	return func(_any: Variant) -> Variant: return null


func _switch(is_enabled: bool) -> void:
	_is_enabled = is_enabled
	_catcher.is_on = is_enabled
	_core.runs.is_watched = is_enabled and _can_watch and _options["unclean_exit"] == true


func _first_frame() -> void:
	_may_write = true
	_core.runs.touch()
	_core.each_frame(_look)
	_core.runs.found_dead.connect(_ended_without_leaving)
	for run: Dictionary in _core.runs.dead:
		_ended_without_leaving(run)
	_look()


func _runs_looked_at() -> void:
	_queue = _waiting()
	_begin_to_send()


func _away(may_send: bool) -> void:
	_take_in_all()
	if may_send:
		_begin_to_send()


func _back(_seconds: float) -> void:
	_begin_to_send()


func _leave() -> void:
	_is_leaving = true
	_take_in_all()
	_catcher.is_on = false
	if _may_write:
		_core.each_frame_no_more(_look)


func _close() -> void:
	_take_in_all()
	_switch(false)
	_throw_away()
	if _may_write:
		_core.runs.touch()
		_core.each_frame_no_more(_look)
		_core.runs.found_dead.disconnect(_ended_without_leaving)
	_may_write = false


func _throw_away() -> void:
	for one: Dictionary in _catcher.forget():
		_drop(str(one.get("id", "")), "disabled")


## AN-225: also from what another window or another build of the game has waiting. All of it is this player's.
func _forget() -> void:
	for key: String in _core.store.keys(Store.REPORT + "-"):
		var kept := _core.store.read(key)
		var envelope := Json.dictionary_of(kept, "envelope")
		if envelope.erase("installationId"):
			_core.store.write(key, {"envelope": envelope}, true)


# --- From what was captured to what is kept ---


func _capture(what: Dictionary, options: Dictionary) -> String:
	if not _is_started:
		_core.warn.call_deferred("crash captures nothing: it has not started.")
		return ""
	if not _is_enabled:
		# Said on the main thread, which `call_deferred` is not for a thread that loads.
		_catcher.add({"drop": "disabled"})
		return ""
	var report: Dictionary = what.get("report", {})
	var id := Text.normalize_uuid(Json.text_of(report, "event_id"))
	what["id"] = (id if id != "" else Text.uuid_v4()).replace("-", "")
	# As they are now: the project may change its own afterwards, and an object among them may be gone by the next frame. One of
	# them that nests too deep reads as null, which drops the report.
	what["options"] = Json.read(Json.write(options if report.is_empty() else report))
	_tags_lock.lock()
	what["tags"] = _tags
	_tags_lock.unlock()
	if not _catcher.add(what):
		_drop.call_deferred(what["id"], "queue-full")
	elif _core.is_put_away and OS.get_thread_caller_id() == OS.get_main_thread_id():
		_away(true)
	return what["id"]


## At every frame: one look at two variables, when nothing went wrong. What is taken in and what is sent have a frame each.
func _look() -> void:
	if _is_to_send and (not _catcher.has_some or _queue.size() >= AT_ONCE):
		_begin_to_send()
	elif _catcher.has_some and _may_write:
		_take_in(AT_A_FRAME, MOST_USEC)


## Without the hooks, before the first frame, only when the game leaves then: the autoload calls `_first_frame` first.
func _take_in_all() -> void:
	if _may_write:
		_take_in(Catcher.MOST_BY_HAND + Catcher.MOST, INF)
	else:
		# The hooks are not there to take it in (GD-004), and who is signed in may change before they are.
		_catcher.stamp(_core.identity.current_user_id())


func _take_in(most: int, usec: float) -> void:
	var began := Time.get_ticks_usec()
	var count := 0
	while count < most and _catcher.has_some:
		var one := _catcher.take()
		_user_then = one.get("user")
		if one.has("error_type"):
			_take_in_error(one)
		elif one.has("drop"):
			_drop("", str(one["drop"]))
		else:
			_take_in_by_hand(one)
		count += 1
		# As long as the next would not pass the time, if it takes what these did.
		if (Time.get_ticks_usec() - began) * (count + 1) > usec * count:
			break
	_user_then = null
	var lost := _catcher.lost()
	if lost > 0:
		_core.say("%d errors came at once, and were not looked at." % lost)
	_is_to_send = true


func _take_in_error(error: Dictionary) -> void:
	var type := "EngineError"
	var message: String = error["text"]
	var function: String = error["function"]
	var file: String = error["file"]
	var line: int = error["line"]
	var traces: Array[ScriptBacktrace] = error["traces"]
	var language := Catcher.CSHARP if Catcher.is_of_csharp(file) else "GDScript"
	var frames := Envelope.frames(traces, language, _catcher)
	match error["error_type"]:
		Logger.ERROR_TYPE_SCRIPT:
			type = "ScriptError"
		Logger.ERROR_TYPE_SHADER:
			type = "ShaderError"
			# The script that was running, if any, is not what is wrong.
			frames = []
		_ when error["is_pushed"]:
			type = "PushedError"
			var exception := Envelope.of_csharp(message, _catcher)
			if not exception.is_empty():
				type = exception["type"]
				message = exception["message"]
				frames = exception["frames"]
	if frames.is_empty():
		frames = [Envelope.frame(language, function, file, line, _catcher)]
	_tags_lock.lock()
	var tags := _tags
	_tags_lock.unlock()
	# An error at each frame is no activity: a game left on its menu would never end its session, or begin one after the other
	# (GD-022). It has the current one, if there is one.
	var envelope := _base("exception", tags, {}, false)
	envelope["event_id"] = Text.uuid_v4()
	envelope["exception"] = {"type": type, "message": _redacted(message), "handled": true, "frames": frames}
	_judge(envelope, {})


func _take_in_by_hand(one: Dictionary) -> void:
	var id: String = one["id"]
	if not one["options"] is Dictionary:
		_drop(id, "bounds", "what was given nests too deep")
		return
	var given: Dictionary = one["options"]
	var tags: Dictionary = one["tags"]
	tags = tags.merged(Json.dictionary_of(given, "tags"), true)
	var run := {}
	var envelope: Dictionary
	if one.has("report"):
		var is_of_an_earlier_run := Json.yes_of(given, "previous_run")
		if is_of_an_earlier_run:
			run = _core.runs.dead.back() if not _core.runs.dead.is_empty() else {"identity": {}}
		envelope = _base(Json.text_of(given, "kind"), tags, run, true)
		for name: String in ["timestamp", "platform", "release", "os", "runtime", "user", "exception", "native", "exit", "context", "fingerprint"]:
			if given.has(name):
				envelope[name] = given[name]
		if envelope.get("exception") is Dictionary:
			envelope["exception"]["message"] = _redacted(Json.text_of(Json.dictionary_of(given, "exception"), "message"))
	else:
		envelope = _base(str(given.get("kind", one["kind"])), tags, {}, true)
		var traces: Array[ScriptBacktrace] = []
		traces.assign(Json.list_of(one, "traces"))
		var message: String = one["message"]
		envelope["exception"] = {"type": one["type"], "message": _redacted(message), "handled": given.get("handled", true), "frames": Envelope.frames(traces, "", _catcher)}
		for name: String in ["context", "fingerprint"]:
			if given.has(name):
				envelope[name] = given[name]
	envelope["event_id"] = id
	_judge(envelope, run)


## GD-046, once for each run, from `runs.found_dead`.
func _ended_without_leaving(run: Dictionary) -> void:
	var id: String = run["id"]
	if run["is_watched"] != true or _options["unclean_exit"] != true or _dead.has(id):
		return
	_dead[id] = true
	var envelope := _base("unclean-exit", {}, run, true)
	# So that two games that find it store one.
	envelope["event_id"] = id
	var uptime: int = run["uptime_ms"]
	envelope["exit"] = {"reason": "unclean-exit", "last_uptime_ms": uptime} if uptime >= 0 else {"reason": "unclean-exit-corrupt-sentinel"}
	_judge(envelope, run)


## What every envelope has (GD-048). `run`: the earlier one it is of, or nothing.
func _base(kind: String, tags: Dictionary, run: Dictionary, is_by_hand: bool) -> Dictionary:
	var envelope := {
		"timestamp": _core.clock.iso(), "sdk": Context.sdk(), "platform": "other", "kind": kind, "os": Context.os(), "runtime": Context.runtime(),
		"release": {"version": _core.common["version"], "build": _core.common["build"], "channel": _options["channel"]}, "tags": tags,
	}
	envelope["os"]["arch"] = Context.architecture()
	if Json.dictionary_of(run, "release").has("version"):
		envelope["release"] = run["release"]
	if run.is_empty() and is_by_hand:
		_core.identity.session_id(true)
	var user: String = _core.identity.current_user_id() if _user_then == null else str(_user_then)
	if user != "" and run.is_empty():
		envelope["user"] = {"id": user}
	if _options["identity"] != true:
		return envelope
	if run.is_empty():
		envelope["session_id"] = _core.identity.peek_session_id()
		envelope["installation_id"] = _core.identity.installation_id_for(&"crash")
	else:
		envelope.merge(_ids_of(run))
	return envelope


static func _ids_of(run: Dictionary) -> Dictionary:
	var identity := Json.dictionary_of(run, "identity")
	return {"session_id": Json.text_of(identity, "session_id"), "installation_id": Json.text_of(identity, "installation_id")}


func _redacted(message: String) -> String:
	var text := message
	if text.length() > LONGEST_MESSAGE:
		# At a space: half of an address would no longer look like one.
		text = text.left(LONGEST_MESSAGE)
		text = text.left(maxi(text.rfind(" "), 0)) if text.contains(" ") else text
	_core.is_gone(redaction, "crash redaction", "Messages leave as <redacted>")
	var given: Variant = _core.ask(redaction, text)
	return given if given is String else InletRedaction.REDACTED


## Everything that decides whether it leaves, in the order of `inlet-sdk`.
func _judge(whole: Dictionary, run: Dictionary) -> void:
	var id: String = Text.normalize_uuid(str(whole["event_id"])).replace("-", "")
	if not _is_enabled:
		_drop(id, "disabled")
		return
	# AN-150: a crash ends its session whether or not its report is one of those that leave.
	var ends_a_session: bool = _core.identity.is_analytics_on() or (not run.is_empty() and _ids_of(run)["session_id"] != "")
	var rate: float = _options["sample_rate"]
	# With numbers of its own: a game that gave the engine a seed counts on the next one.
	var is_sampled := rate >= 1.0 or RandomNumberGenerator.new().randf() < rate
	if not ends_a_session and not is_sampled:
		_drop(id, "sampled")
		return
	var envelope := Envelope.fit(whole)
	var problem := Envelope.problem(envelope)
	if problem != "":
		_drop(id, "bounds", problem)
		if not ends_a_session or not Envelope.is_crash(envelope):
			return
	_core.is_gone(before_send, "crash before_send")
	if not before_send.is_null():
		var given: Variant = _core.ask(before_send, envelope)
		var left: Dictionary = given if given is Dictionary else {}
		if left.is_empty():
			if problem == "":
				_drop(id, "beforeSend")
			return
		left["event_id"] = id
		envelope = Envelope.fit(left)
		# The hook may have heard a no, or closed the module.
		if not _is_enabled:
			_drop(id, "disabled")
			return
		# CR-096: again, on what will be sent.
		if problem == "":
			problem = Envelope.problem(envelope)
			if problem != "":
				_drop(id, "bounds", problem)
	if ends_a_session and Envelope.is_crash(envelope):
		_flag(envelope, run)
	if problem != "":
		return
	if not is_sampled:
		_drop(id, "sampled")
		return
	var ready: Dictionary = Json.camel(envelope, Envelope.OPAQUE)
	var ending := _ending()
	# What another build of the game was to report, with another database, waits for that one (9.4).
	var asked := Json.text_of(run, "watched_for")
	if asked != "" and asked != ending and asked.length() == ending.length() and asked.is_valid_hex_number():
		ending = asked
	elif not _is_new(Fingerprint.of(ready)):
		_drop(id, "dedupe")
		return
	_keep(id, ready, ending)


func _flag(envelope: Dictionary, run: Dictionary) -> void:
	var kind := Json.text_of(envelope, "kind")
	if not run.is_empty():
		var ids := _ids_of(run)
		var ended: String = ids["session_id"]
		if ended == "" or _flagged.has(ended):
			return
		_flagged[ended] = true
		var seen := Json.whole_of(run, "last_seen_at")
		var release := Json.dictionary_of(run, "release")
		var version := Json.text_of(Json.dictionary_of(run, "identity"), "app_version")
		ids.merge({
			"app_version": version if version != "" else Json.text_of(release, "version"), "app_build": Json.text_of(release, "build"),
			"kind": kind, "at": seen if seen >= 0 else _core.clock.now(),
		})
		_core.identity.flag_crash(ids, true)
		return
	# With `identity` off, the envelope has none.
	var session := Json.text_of(envelope, "session_id")
	if session == "":
		session = _core.identity.peek_session_id()
	if session == "":
		return
	_core.identity.flag_crash({
		"session_id": session, "installation_id": _core.identity.installation_id_for(&"crash"),
		"app_version": _core.common["version"], "app_build": _core.common["build"], "kind": kind, "at": _core.clock.now(),
	})


func _drop(id: String, reason: String, detail: Variant = null) -> void:
	_core.say("A crash report was dropped: %s." % reason, detail)
	dropped.emit(id, reason, detail)


# --- The same one once a day, and five an hour (CR-099) ---


func _is_new(fingerprint: String) -> bool:
	if not _is_once:
		return true
	if _dedupe.is_empty():
		_dedupe = _core.store.read(_dedupe_key())
	var now := _core.clock.now()
	# A time to come is of a clock that was wrong, and would hold for as long as it was.
	var recent: Array[int] = []
	for at: Variant in Json.list_of(_dedupe, "recent"):
		if at is int and at <= now and now - at < HOUR_MS:
			recent.append(at)
	var seen := {}
	var before := Json.dictionary_of(_dedupe, "by_fingerprint")
	for one: String in before:
		var at := Json.whole_of(before, one)
		if at >= 0 and at <= now and now - at < _per_fingerprint_ms:
			seen[one] = at
	var is_new := not seen.has(fingerprint) and recent.size() < _per_hour
	if is_new:
		seen[fingerprint] = now
		recent.append(now)
	_dedupe = {"by_fingerprint": seen, "recent": recent}
	if is_new:
		_core.store.write(_dedupe_key(), _dedupe)
	return is_new


## The "once a day" of a report that did not arrive (CR-099). Its place among the five of the hour stays.
func _forget_mark(text: String) -> void:
	var read: Variant = Json.read(text)
	var envelope: Dictionary = read if read is Dictionary else {}
	if not envelope.is_empty() and Json.dictionary_of(_dedupe, "by_fingerprint").erase(Fingerprint.of(envelope)):
		_core.store.write(_dedupe_key(), _dedupe)


func _dedupe_key() -> String:
	return DEDUPE + "-" + _ending()


func _ending() -> String:
	return _core.ending(str(_options["database_id"]))


# --- What waits, and leaves (CR-097, CR-098) ---


func _keep(id: String, envelope: Dictionary, ending: String) -> void:
	_count += 1
	var key := Store.key_of(Store.REPORT, _core.runs.id(), "%06d_%s" % [_count, id], ending)
	_core.store.write(key, {"envelope": envelope})
	if ending != _ending():
		return
	_queue.append(key)
	var most: int = _options["queue_size"]
	while _queue.size() > clampi(most, 1, MOST_WAITING):
		var oldest := _queue[0]
		_queue.remove_at(0)
		_core.store.remove(oldest)
		_drop(_id_of(oldest), "queue-full")


static func _id_of(key: String) -> String:
	return key.get_slice("-", 2).get_slice("_", 1)


func _evicted(key: String) -> void:
	if _is_started and _queue.has(key):
		_let_go(key)
		_drop(_id_of(key), "queue-full")


func _let_go(key: String) -> void:
	_core.store.remove(key)
	var at := _queue.find(key)
	if at >= 0:
		_queue.remove_at(at)


## What is on the device, the oldest first, of this run and of those that are gone.
func _waiting() -> PackedStringArray:
	var ending := "-" + _ending()
	var free: Dictionary[String, bool] = {}
	var found: PackedStringArray = []
	for key: String in _core.store.keys(Store.REPORT + "-"):
		if not key.ends_with(ending):
			continue
		var run := Store.run_of(key)
		if not free.has(run):
			free[run] = _core.runs.is_free(key)
		if free[run]:
			found.append(key)
	return found


func _may_send() -> bool:
	return _is_started and _is_enabled and _may_write and not _is_leaving and _pacer.is_open()


func _send_all() -> void:
	# Before the first frame the hooks are not there (GD-004).
	while _is_started and (_catcher.has_some or not _may_write):
		_look()
		await _core.wait(0.0)
	_begin_to_send()
	while _is_sending or (_may_send() and not _queue.is_empty()):
		await _core.wait(0.05)


## One request, then the next after a rest, by a timer: a game that ends leaves no loop behind.
func _begin_to_send() -> void:
	_is_to_send = false
	if _is_sending or _is_resting or _is_leaving or not _is_started:
		return
	if not _pacer.is_open():
		_rest(_pacer.seconds_left())
	if not _may_send():
		return
	var batch := _batch(BYTES_AT_ONCE, _usec_to_read)
	if batch.is_empty():
		return
	_is_sending = true
	var client := _client
	var pacer := _pacer
	var timeout: float = _options["timeout"]
	var answer: Dictionary = await _core.requests.send(HTTPClient.METHOD_POST, _path(batch), {}, _body(batch).to_utf8_buffer(), timeout)
	if _is_leaving:
		return
	_hear(answer, batch, pacer)
	if client != _client:
		return
	_is_sending = false
	_rest(maxf(_pacer.seconds_left(), Pacer.BETWEEN))


func _rest(seconds: float) -> void:
	_is_resting = true
	_core.after(seconds, _rested.bind(_client))


func _rested(client: int) -> void:
	if client == _client:
		_is_resting = false
		_begin_to_send()


## The next to leave: their keys, and the text of each. What a file holds may have been changed by anybody: one without the ID
## in its name goes, and what else is wrong with it the server says. One that is not there was sent by another run.
func _batch(most_bytes: int, usec: float) -> Dictionary[String, String]:
	var began := Time.get_ticks_usec()
	var batch: Dictionary[String, String] = {}
	var bytes := 0
	for key: String in _queue.duplicate():
		var envelope := Json.dictionary_of(_core.store.read(key), "envelope")
		if Json.text_of(envelope, "eventId") != _id_of(key):
			_let_go(key)
			continue
		var text := Json.write(envelope)
		bytes += text.to_utf8_buffer().size() + 1
		if bytes > most_bytes and not batch.is_empty():
			break
		batch[key] = text
		if batch.size() == AT_ONCE or Time.get_ticks_usec() - began > usec:
			break
	return batch


func _path(batch: Dictionary[String, String]) -> String:
	return "/v1/crash-databases/%s/reports%s" % [_options["database_id"], "" if batch.size() == 1 else "/batch"]


func _body(batch: Dictionary[String, String]) -> String:
	var texts := ",".join(PackedStringArray(batch.values()))
	return texts if batch.size() == 1 else '{"reports":[%s]}' % texts


## An event the server answered, with a yes or a no, is not sent again.
func _hear(answer: Dictionary, batch: Dictionary[String, String], pacer: Pacer) -> void:
	var status: int = answer["status"]
	var retry_after: float = answer["retry_after"]
	var body: Dictionary = answer["body"] if answer["body"] is Dictionary else {}
	if status == 429 or (status == 503 and retry_after > 0.0):
		pacer.paused(retry_after)
		_core.say("The server asks to wait %d s before the next crash report." % ceili(pacer.seconds_left()))
		return
	var results: Array = Json.list_of(body, "results")
	if status >= 400 and status < 500:
		results = range(batch.size()).map(func(index: int) -> Dictionary: return {"ok": false, "index": index, "error": body.get("error", {"code": "http_%d" % status})})
	elif status >= 200 and status < 300 and batch.size() == 1 and body.has("reportId"):
		results = [body.merged({"ok": true, "index": 0})]
	var keys := batch.keys()
	var is_heard := false
	for one: Variant in results if status < 500 else []:
		var result: Dictionary = one if one is Dictionary else {}
		var index := Json.whole_of(result, "index")
		if index < 0 or index >= keys.size():
			continue
		is_heard = true
		var key: String = keys[index]
		_let_go(key)
		if Json.yes_of(result, "ok"):
			var envelope: Dictionary = Json.snake(Json.read(batch[key]), Envelope.OPAQUE)
			sent.emit(_id_of(key), {
				"report_id": Json.text_of(result, "reportId"), "group_id": Json.text_of(result, "groupId"),
				"is_new_group": Json.yes_of(result, "isNewGroup"), "is_regression": Json.yes_of(result, "isRegression"),
			}, envelope)
		else:
			# A request refused whole, for its key or its database: once that is set right, the same error is to leave.
			if status in [400, 401, 403, 404]:
				_forget_mark(batch[key])
			_drop(_id_of(key), "refused", result.get("error"))
	if is_heard:
		pacer.answered()
		return
	# None, or one that is not Inlet's: a page that asks to sign in to a network answers everything with 200.
	pacer.failed()
	_core.say("Crash reports could not be sent (%s). Again in %d s." % [answer["reason"] if status == 0 else "http %d" % status, ceili(pacer.seconds_left())])


## GD-034. The answer has only its status here, so that `sent` does not say these.
func _page_hidden() -> void:
	_take_in_all()
	if not _may_send():
		return
	var room := _core.page.MOST_ON_THE_WAY - _core.page._on_the_way - 1024
	if room <= 0:
		return
	var batch := _batch(room, INF)
	if batch.is_empty():
		return
	_core.page.send_and_leave(_path(batch), {}, _body(batch), func(status: int) -> void:
		# A yes alone: a status without its body is not told from a proxy's. A refusal is heard when the reports are sent again.
		if status >= 200 and status < 300:
			for key: String in batch:
				_let_go(key))
