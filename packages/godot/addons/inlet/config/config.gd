class_name InletConfig
extends "res://addons/inlet/core/module.gd"
## `Inlet.config`: values the team changes without an update (GD-060 to GD-064, RC-110 to RC-122).
##
## Reads never wait and never fail: the active answer of the server, else the in-app default, else what the caller gives.
## A launch starts on the answer the one before had, and later answers wait for the next, but for what RC-114 lets through.
##
## An answer is not copied, nor read from the device again while the game runs: 512 KB of it would take several frames.
## Its values are made read-only as they are given out.

const Context := preload("../core/context.gd")
const Identity := preload("../core/identity.gd")
const Pacer := preload("../core/pacer.gd")

const READY_TIMEOUT := 3.0
## Minutes (RC-111, RC-116).
const INTERVAL_FLOOR := 5
const INTERVAL_MOST := 1440
const INTERVAL_DEFAULT := 60
const JITTER := 0.1
## RC-121: seconds; the first retry waits 5 to 10, and twice as long after each.
const BACKOFF := 10.0
const HEALTH_AGAIN := 600.0
## RC-117: a change of user or attributes fetches within a second, several in one.
const CONTEXT_DELAY := 1.0
## GD-063: seconds in the background after which a phone's return is a launch.
const RELAUNCH_AFTER := 1800.0
const MOST_ATTRIBUTES := 20
const LONGEST_ATTRIBUTE := 256

## The keys whose active value changed, and those that wait for `activate` (GD-063).
signal updated(activated: PackedStringArray, staged: PackedStringArray)
## RC-122: `network`, `timeout`, `rate-limited`, `refused`, `not-found`, `capability-missing` or `type-mismatch`.
signal failed(reason: String, detail: Variant)
signal _launch_settled()
signal _fetched(is_ok: bool)

## What the team's rules may look at, besides what the SDK says of the game (RC-117). Setting it replaces them all.
var attributes: Dictionary:
	get:
		return _attributes.duplicate()
	set(value):
		_attributes = {}
		_merge_attributes(value)
		_context_changed()
## Set by the autoload: `InletAnalytics.record_experiments` (RC-129).
var record_experiments := Callable()

static var _attribute_key := RegEx.create_from_string("\\A[A-Za-z][A-Za-z0-9_]{0,39}\\z")

var _attributes := {}
var _defaults_given := {}
var _active: Dictionary = {}
var _staged: Dictionary = {}
## The server's, in seconds; 0 before it said.
var _server_interval := 0
## When a fetch last succeeded, in ms since 1970.
var _fetched_at := 0
var _was_read := false
var _is_answered := false
var _is_fresh := false
var _is_settled := false
var _was_ready := false
## The launch has begun to fetch.
var _has_fetched := false
var _is_fetching := false
var _is_switched := false
var _is_stopped := false
## A phone put the game away.
var _is_away := false
var _is_context_due := false
var _is_installation_on := true
var _failures := 0
var _pacer: Pacer
var _timer := 0
## By `clock.ticks`: when the next refresh is due, and when the timer that runs fires; INF for neither.
var _due_at := INF
var _armed_at := INF
## What is held is not on the device yet.
var _is_unwritten := false
var _is_write_due := false
## Its own: a game that sets a seed counts on what the engine's dice give next.
var _dice := RandomNumberGenerator.new()
var _generation := 0
var _reported: Dictionary[String, bool] = {}
var _is_mobile := OS.has_feature("mobile")
## Windows of a web page share their answers (RC-123).
var _is_shared := OS.has_feature("web")
var _is_minimised := func() -> bool: return DisplayServer.window_get_mode() == DisplayServer.WINDOW_MODE_MINIMIZED
## Of the last fetch that succeeded, or of the one whose answer the launch adopted: by both clocks, as `clock.since` takes it.
var _fetched_moment := PackedFloat64Array()
## Seconds to the next refresh, as last scheduled.
var _next_in := 0.0
var _user_at_start := ""
## `init` succeeded once: after `close`, reads go on answering with what is held, as in `inlet-sdk`.
var _was_started := false


func _defaults() -> Dictionary:
	return {
		"defaults": null, "attributes": {}, "user_id": "", "refresh_interval_minutes": INTERVAL_FLOOR, "timeout": 10.0,
		"locale": "",
	}


# --- What a project calls ---


## True once the launch's first answer is in and active; false when the time is over, the fetch fails, or the answer waits
## because a value was read before it (RC-115). Asking does not count as reading.
func ready(seconds: float = READY_TIMEOUT) -> bool:
	if not _may(&"ready"):
		return false
	if _is_settled:
		return _was_ready
	return await _core.within(seconds, _wait_for_the_launch) == true


## The active value of a key, else its default, else `fallback`. A remote value of another kind than the default is left
## out and reported. A number keeps what it is: whole when it has no decimals and the default is whole (GD-062).
func get_value(key: String, fallback: Variant = null) -> Variant:
	return _pick(key, _wanted(key), fallback)["value"] if _may_read(&"get_value") else fallback


func get_bool(key: String, fallback: bool = false) -> bool:
	return _pick(key, "boolean", fallback)["value"] if _may_read(&"get_bool") else fallback


## A remote number without decimals, else the default when it is whole, else `fallback`.
func get_int(key: String, fallback: int = 0) -> int:
	return _pick(key, "integer", fallback)["value"] if _may_read(&"get_int") else fallback


func get_number(key: String, fallback: float = 0.0) -> float:
	if not _may_read(&"get_number"):
		return fallback
	var value: float = _pick(key, "number", fallback)["value"]
	return value


func get_string(key: String, fallback: String = "") -> String:
	return _pick(key, "string", fallback)["value"] if _may_read(&"get_string") else fallback


## Any JSON value, read-only.
func get_json(key: String, fallback: Variant = null) -> Variant:
	return _pick(key, "", fallback)["value"] if _may_read(&"get_json") else fallback


## `{value, source, version, fetched_at, stale}`: the source is `remote`, `default` or `fallback`; `stale` means that no
## fetch has succeeded since the launch (RC-113).
func get_details(key: String) -> Dictionary:
	if not _may_read(&"get_details"):
		return {"value": null, "source": "fallback", "version": null, "fetched_at": null, "stale": true}
	return _pick(key, _wanted(key), null)


## Every active remote value, with the defaults beneath them.
func get_all() -> Dictionary:
	if not _may_read(&"get_all"):
		return {}
	_was_read = true
	var all := Json.dictionary_of(_active, "values").duplicate()
	for key: String in _defaults_given:
		all[key] = _pick(key, _wanted(key), null)["value"]
	for key: Variant in all:
		_freeze(all[key])
	return all


## Experiment to variant, of the active answer.
func get_experiments() -> Dictionary:
	if not _may_read(&"get_experiments"):
		return {}
	_was_read = true
	return Json.dictionary_of(_active, "experiments").duplicate()


## Activates the answer that waits; the keys whose value changed (RC-115).
func activate() -> PackedStringArray:
	if not _may(&"activate"):
		return PackedStringArray()
	_drop_what_is_not_theirs()
	if _staged.is_empty():
		return PackedStringArray()
	var next := _staged
	_staged = {}
	var changed := _swap(next)
	_persist()
	return changed


## Fetches now, or waits for the fetch on its way; whether it succeeded (RC-116).
func refresh(activate_too: bool = false) -> bool:
	if not _may(&"refresh"):
		return false
	var is_ok := await _fetch()
	if activate_too and _is_started:
		activate()
	return is_ok


## Merged into what is sent; null removes one (RC-117).
func set_attributes(given: Dictionary) -> void:
	if not _may(&"set_attributes"):
		return
	_merge_attributes(given)
	_context_changed()


## RC-119: off, no installation ID is sent and the one on the device is deleted, unless analytics is on.
func set_installation_id_enabled(is_enabled: bool) -> void:
	if not _may(&"set_installation_id_enabled"):
		return
	_is_installation_on = is_enabled
	if is_enabled:
		_installation()
		_fetch_after()
	else:
		_core.identity.drop_installation_id()
		_context_changed()


## The ID the module sends, or nothing.
func get_installation_id() -> String:
	return _installation() if _may(&"get_installation_id") else ""


## For a read: as `_may`, and yes for a module that was closed, whose values stay.
func _may_read(call: StringName) -> bool:
	return _core.is_on_main("config." + call) if _was_started else _may(call)


# --- The module's life ---


func _start() -> void:
	_generation += 1
	_stop_the_timer()
	_active = {}
	_staged = {}
	_server_interval = 0
	_fetched_at = 0
	_reset_launch()
	_has_fetched = false
	_is_fetching = false
	_is_unwritten = false
	_is_write_due = false
	_is_switched = false
	_is_away = false
	_fetched_moment = PackedFloat64Array()
	_was_started = true
	_is_context_due = false
	_failures = 0
	_reported = {}
	_pacer = Pacer.new(_core.clock)
	_is_installation_on = _options["installation_id"] == true
	_defaults_given = _read_defaults()
	var given: Dictionary = _options["attributes"]
	_merge_attributes(given)
	if str(_options["user_id"]) != "":
		_core.identity.set_user_id(_options["user_id"])
	_user_at_start = _core.identity.current_user_id()
	_core.identity.user_changed.connect(_on_user)
	var record := _core.store.read(_key())
	if Json.whole_of(record, "v") == 1:
		_server_interval = maxi(Json.whole_of(record, "interval"), 0)
		_fetched_at = maxi(Json.whole_of(record, "fetched_at"), 0)
		_active = _answer_of(record, "active")
		_staged = _answer_of(record, "staged")
	_launch_on_what_is_kept(true)


func _first_frame() -> void:
	# A game that says who is signed in from the `_ready` of an autoload says it before the first fetch: values kept for
	# somebody else do not apply, unless one was read already (RC-114, RC-117).
	var user := _core.identity.current_user_id()
	var is_theirs := not _active.is_empty() and Json.text_of(_active, "owner") == _owner_of(user)
	if user != "" and not _active.is_empty() and not is_theirs and not _was_read:
		_launch_on_what_is_kept(false)
	_has_fetched = true
	# A change of user, unless what was kept is already theirs, as with `userId` given to `init` of `inlet-sdk`.
	_is_switched = user != _user_at_start and not is_theirs
	_launch_fetch()


func _away(_may_send: bool) -> void:
	_write()
	# GD-063: a computer's game is in the foreground, with the focus or without, while its window is not minimised.
	if _is_mobile:
		_is_away = true
		_due_at = INF


func _back(seconds: float) -> void:
	_is_away = false
	_core.health.hurry()
	if _is_mobile and seconds >= RELAUNCH_AFTER:
		# GD-063: a launch again.
		_reset_launch()
		activate()
		_fetch()
		return
	# Nothing yet in this launch: the retry that waits may be far away.
	if not _is_answered:
		_fetch()
		return
	var due := _interval() - (_core.clock.since(_fetched_moment) if not _fetched_moment.is_empty() else 0.0)
	if due <= 0.0:
		_fetch()
	else:
		_schedule(due)


## The game ends: nothing that is on its way is heard.
func _leave() -> void:
	_write()
	_generation += 1
	_stop_the_timer()


func _close() -> void:
	_write()
	_generation += 1
	_stop_the_timer()
	_attributes = {}
	_core.identity.user_changed.disconnect(_on_user)
	_settle(false)
	if _is_fetching:
		_is_fetching = false
		_fetched.emit(false)


# --- Launch and activation (RC-114, RC-117, RC-120) ---


func _reset_launch() -> void:
	_was_read = false
	_is_answered = false
	_is_fresh = false
	_is_settled = false
	_was_ready = false
	_is_stopped = false


## The answer the launch before staged, else the one it had, when it was fetched for this version, build and user.
func _launch_on_what_is_kept(any_user: bool) -> void:
	var user := _core.identity.current_user_id()
	for one: Dictionary in [_staged, _active]:
		if not one.is_empty() and _is_bound(one, any_user and user == ""):
			var is_staged := not _staged.is_empty() and is_same(one, _staged)
			_swap(one)
			if is_staged:
				_staged = {}
				_persist()
			return
	_staged = {}
	_swap({})


func _is_bound(answer: Dictionary, any_user: bool) -> bool:
	var app := Json.dictionary_of(answer, "app")
	return Json.text_of(app, "version") == _core.common["version"] and Json.text_of(app, "build") == _core.common["build"] \
		and (any_user or Json.text_of(answer, "owner") == _owner_of(_core.identity.current_user_id()))


## Whose an answer is, as it is kept: never the ID itself (GD-024).
static func _owner_of(user_id: String) -> String:
	return "" if user_id == "" else Text.sha256_hex("inlet-config:user " + user_id)


## What the device holds, by its shape: anybody may have written it.
static func _answer_of(record: Dictionary, name: String) -> Dictionary:
	var answer := Json.dictionary_of(record, name)
	var is_whole := answer.get("etag") is String and answer.get("values") is Dictionary and answer.get("live") is Array \
		and answer.get("app") is Dictionary and answer.get("experiments") is Dictionary
	return answer if is_whole else {}


## An answer arrived: activated at once, or kept for later but for its live parameters.
func _receive(answer: Dictionary, user_changed: bool) -> void:
	var is_first := not _is_answered
	_is_answered = true
	_is_fresh = true
	if _options["activation"] == "immediate" or user_changed or answer["version"] == null or (is_first and not _was_read):
		_staged = {}
		_swap(answer)
	else:
		# RC-018: a parameter that is live in the active answer or in the new one changes now, its removal included.
		var live := Json.list_of(_active, "live").duplicate()
		for key: Variant in Json.list_of(answer, "live"):
			if not live.has(key):
				live.append(key)
		var values := Json.dictionary_of(_active, "values").duplicate()
		var from := Json.dictionary_of(_active, "from").duplicate()
		var new_values: Dictionary = answer["values"]
		for key: Variant in live:
			if new_values.has(key):
				values[key] = new_values[key]
			else:
				values.erase(key)
			from[key] = [answer["version"], answer["fetched_at"]]
		var patched := _active.duplicate() if not _active.is_empty() else answer.duplicate()
		if _active.is_empty():
			patched["experiments"] = {}
		patched.merge({"values": values, "live": live, "from": from}, true)
		if _same(values, new_values) and _same(patched["experiments"], answer["experiments"]):
			_staged = {}
			_swap(answer)
		else:
			_swap(patched)
			_staged = answer
			updated.emit(PackedStringArray(), _changed(_active, answer))
	if is_first:
		_settle(_staged.is_empty())
	_persist()


func _swap(next: Dictionary) -> PackedStringArray:
	var changed := _changed(_active, next)
	_active = next
	if record_experiments.is_valid():
		# RC-129: also with none, as a launch on the defaults is in no experiment.
		record_experiments.call(Json.dictionary_of(next, "experiments"))
	if not changed.is_empty():
		updated.emit(changed, PackedStringArray())
	return changed


static func _changed(from: Dictionary, to: Dictionary) -> PackedStringArray:
	var a := Json.dictionary_of(from, "values")
	var b := Json.dictionary_of(to, "values")
	var changed := PackedStringArray()
	for key: Variant in a:
		if not b.has(key) or not _same(a[key], b[key]):
			changed.append(str(key))
	for key: Variant in b:
		if not a.has(key):
			changed.append(str(key))
	return changed


## Equal whatever the order of their keys. A whole number was read as one, however it was written.
static func _same(a: Variant, b: Variant) -> bool:
	return typeof(a) == typeof(b) and a == b


func _settle(is_ready: bool) -> void:
	if not _is_settled:
		_is_settled = true
		_was_ready = is_ready
		_launch_settled.emit()


func _wait_for_the_launch() -> bool:
	if not _is_settled:
		await _launch_settled
	return _was_ready


# RC-117: the values before stay until the new user's answer, and nothing waits for later.
func _on_user(_user: String) -> void:
	_drop_what_is_not_theirs()
	if _has_fetched:
		_is_switched = true
		_context_changed()


## An answer that waits was fetched for one user, version and build: for another it is never activated.
func _drop_what_is_not_theirs() -> void:
	if not _staged.is_empty() and not _is_bound(_staged, false):
		_staged = {}
		_persist()


# --- Reads ---


## The kind the default of a key has, or any.
func _wanted(key: String) -> String:
	return _kind(_defaults_given[key]) if _defaults_given.has(key) else ""


static func _kind(value: Variant) -> String:
	match typeof(value):
		TYPE_BOOL:
			return "boolean"
		TYPE_INT, TYPE_FLOAT:
			return "number"
		TYPE_STRING, TYPE_STRING_NAME:
			return "string"
	return "json"


static func _fits(value: Variant, want: String) -> bool:
	return want == "" or (value is int if want == "integer" else _kind(value) == want)


func _pick(key: String, want: String, fallback: Variant) -> Dictionary:
	_was_read = true
	var found := {"value": fallback, "source": "fallback", "version": null, "fetched_at": null, "stale": not _is_fresh}
	var values := Json.dictionary_of(_active, "values")
	if values.has(key):
		var value: Variant = values[key]
		if _fits(value, want):
			# Of a live parameter, the answer it was taken from.
			var from := Json.list_of(Json.dictionary_of(_active, "from"), key)
			if from.size() != 2:
				from = [_active.get("version"), _active.get("fetched_at")]
			found.merge({"value": _as_default(key, value), "source": "remote", "version": from[0], "fetched_at": from[1]}, true)
			_freeze(found["value"])
			return found
		var mark := "%s@%s" % [key, _active.get("version")]
		if not _reported.has(mark):
			_reported[mark] = true
			_fail("type-mismatch", {"key": key, "version": _active.get("version"), "expected": want, "received": _kind(value)})
	if _defaults_given.has(key) and _fits(_defaults_given[key], want):
		found.merge({"value": _defaults_given[key], "source": "default"}, true)
		_freeze(found["value"])
	return found


# GD-062: `get_number` gives a decimal, and so does a remote value whose default has decimals.
func _as_default(key: String, value: Variant) -> Variant:
	if value is int and _defaults_given.get(key) is float:
		var whole: int = value
		return float(whole)
	return value


static func _freeze(value: Variant) -> void:
	if value is Dictionary:
		var map: Dictionary = value
		if not map.is_read_only():
			for key: Variant in map:
				_freeze(map[key])
			map.make_read_only()
	elif value is Array:
		var list: Array = value
		if not list.is_read_only():
			for one: Variant in list:
				_freeze(one)
			list.make_read_only()


## GD-061: a dictionary, or the JSON file History exports.
func _read_defaults() -> Dictionary:
	var given: Variant = _options["defaults"] if _options["defaults"] != null else _options["defaults_file"]
	if given is Dictionary:
		var map: Dictionary = given
		var copy := {}
		for key: Variant in map:
			copy[str(key)] = map[key]
		return copy.duplicate(true)
	var path := str(given)
	if path == "":
		return {}
	var read: Variant = Json.read(FileAccess.get_file_as_string(path)) if FileAccess.file_exists(path) else null
	if read is Dictionary:
		return read
	_core.warn("the defaults of config cannot be read from %s: there are none. It is the JSON file History exports, and must be part of the export." % path)
	return {}


# --- Refresh (RC-116, RC-121, RC-122) ---


## Seconds: the larger of the game's floor and the server's, or an hour before the server said.
func _interval() -> float:
	var minutes: int = _options["refresh_interval_minutes"]
	var floor_s := clampi(minutes, INTERVAL_FLOOR, INTERVAL_MOST) * 60.0
	var server_s := minf(_server_interval, INTERVAL_MOST * 60.0) if _server_interval > 0 else INTERVAL_DEFAULT * 60.0
	return maxf(floor_s, server_s)


## A fleet does not come back at once (RC-116).
func _jittered() -> float:
	return _interval() * _dice.randf_range(1.0 - JITTER, 1.0 + JITTER)


## One timer, moved: one that fires before the next is due is armed again for the rest, and a new one is armed only when
## the next is due earlier than the jitter of RC-116 explains: a retry, or the end of a pause.
func _schedule(seconds: float) -> void:
	_next_in = minf(seconds, _interval() * (1.0 + JITTER))
	_due_at = _core.clock.ticks() + _next_in if _is_started and not _is_stopped and not _is_away else INF
	if _armed_at - _due_at > _interval() * 2.0 * JITTER:
		_arm(_next_in)


## What was armed is let go.
func _stop_the_timer() -> void:
	_timer += 1
	_due_at = INF
	_armed_at = INF


func _arm(seconds: float) -> void:
	_timer += 1
	_armed_at = _core.clock.ticks() + seconds
	_core.after(seconds, _due.bind(_timer))


func _due(timer: int) -> void:
	if timer != _timer or not _is_started:
		return
	_armed_at = INF
	if _due_at == INF:
		return
	if _due_at - _core.clock.ticks() > 0.05:
		_arm(_due_at - _core.clock.ticks())
		return
	if _is_minimised.call() == true:
		_schedule(60.0)
	else:
		_fetch()


## RC-123: a page that another tab fetched for within the interval starts on that answer.
func _launch_fetch() -> void:
	var age := (_core.clock.now() - _fetched_at) / 1000.0
	var held := _staged if not _staged.is_empty() else _active
	if _is_shared and not held.is_empty() and _is_bound(held, false) and age >= 0.0 and age < _interval():
		_fetched_moment = [_core.clock.ticks() - age, _core.clock.now() / 1000.0 - age]
		_is_answered = true
		_is_fresh = true
		_settle(_staged.is_empty())
		_schedule(_jittered() - age)
		return
	_fetch()


func _context_changed() -> void:
	if not _is_started or not _has_fetched or _is_stopped or _is_context_due:
		return
	_is_context_due = true
	_core.after(CONTEXT_DELAY, _context_due.bind(_generation))


func _context_due(generation: int) -> void:
	if generation == _generation:
		_is_context_due = false
		_fetch_after()


## A fetch with the context as it is now: after the one on its way, which has the old one.
func _fetch_after() -> void:
	if _is_fetching:
		await _fetched
	if _is_started:
		_fetch()


## Joins the fetch on its way.
func _fetch() -> bool:
	if _is_fetching:
		var joined: bool = await _fetched
		return joined
	if not _has_fetched:
		# Before the first frame nothing is sent (GD-004): the launch's fetch is this one.
		await _launch_settled
		return _is_fresh
	var generation := _generation
	_is_fetching = true
	var is_ok := await _fetch_once(generation)
	if generation == _generation:
		_is_fetching = false
		_fetched.emit(is_ok)
	return is_ok


func _fetch_once(generation: int) -> bool:
	var switched := _is_switched
	var user := _core.identity.current_user_id()
	var answer := await _exchange(generation, user)
	if generation != _generation:
		return false
	if answer.is_empty():
		_settle(false)
		return false
	_failures = 0
	_pacer.answered()
	_fetched_at = _core.clock.now()
	_fetched_moment = _core.clock.moment()
	_server_interval = Json.whole_of(answer, "interval")
	# RC-117: an answer for a user who has since changed is dropped, and the new one's asked at once.
	if user != _core.identity.current_user_id():
		return await _fetch_once(generation)
	if switched:
		_is_switched = false
	var new_answer := Json.dictionary_of(answer, "answer")
	if not new_answer.is_empty():
		_receive(new_answer, switched)
	else:
		# RC-042: nothing changed: what is held is this context's answer.
		var held := _staged if not _staged.is_empty() else _active
		if not held.is_empty():
			var ours := held.duplicate()
			ours["owner"] = _owner_of(user)
			if _staged.is_empty():
				_active = ours
			else:
				_staged = ours
		if switched and not _staged.is_empty():
			activate()
		# Before those who wait are let go: they read at once.
		_is_fresh = true
		if not _is_answered:
			_is_answered = true
			_settle(_staged.is_empty())
		_persist()
	_schedule(_jittered())
	return true


## One request: `{interval, answer}`, the answer empty when nothing changed; nothing when it failed, and then the next try
## is scheduled and the failure reported.
func _exchange(generation: int, user: String) -> Dictionary:
	if _is_stopped:
		return {}
	if not _pacer.is_open():
		_core.say("Fetches are paused by the server (429).")
		_schedule(_pacer.seconds_left())
		return {}
	var is_listed := await _core.health.lists("config")
	if generation != _generation:
		return {}
	if not is_listed:
		if _core.health.is_known():
			_schedule(HEALTH_AGAIN)
			_fail("capability-missing", null)
		else:
			_retry()
			_fail("network", {"health": "unreachable"})
		return {}
	var timeout: float = _options["timeout"]
	var path := "/v1/config-databases/%s/fetch" % str(_options["database_id"]).uri_encode()
	var sent := Json.write(_body(user)).to_utf8_buffer()
	var response: Dictionary = await _core.requests.send(HTTPClient.METHOD_POST, path, {}, sent, timeout)
	if generation != _generation:
		return {}
	var status: int = response["status"]
	var body: Dictionary = response["body"] if response["body"] is Dictionary else {}
	if status == 429:
		var retry_after: float = response["retry_after"]
		_pacer.paused(retry_after)
		_schedule(_pacer.seconds_left())
		_fail("rate-limited", {"retry_after": _pacer.seconds_left()})
		return {}
	if status in [401, 403, 404]:
		_is_stopped = true
		_due_at = INF
		_fail("not-found" if status == 404 else "refused", {"status": status, "code": Json.text_of(Json.dictionary_of(body, "error"), "code")})
		_core.say("The server refused the config fetch: the values kept stay, and nothing is fetched until the next launch.")
		return {}
	if status == 0:
		_retry()
		_fail(str(response["reason"]), null)
		return {}
	var interval := Json.whole_of(body, "refreshIntervalSeconds")
	if interval <= 0:
		interval = _server_interval if _server_interval > 0 else INTERVAL_DEFAULT * 60
	if status == 200 and Json.yes_of(body, "notModified"):
		return {"interval": interval, "answer": {}}
	if status == 200 and body.get("etag") is String and body.get("values") is Dictionary:
		var app := {"version": _core.common["version"], "build": _core.common["build"]}
		var warnings := Json.list_of(body, "warnings")
		if not warnings.is_empty():
			_core.say("The server treated parts of the context as absent.", warnings)
		return {"interval": interval, "answer": {
			"version": body.get("version") if body.get("version") is int else null, "values": body["values"],
			"experiments": Json.dictionary_of(body, "experiments"), "live": Json.list_of(body, "live"), "etag": body["etag"],
			"fetched_at": _core.clock.now(), "app": app, "owner": _owner_of(user),
		}}
	_retry()
	_fail("refused" if status >= 300 and status < 500 else "network", {"status": status})
	return {}


func _retry() -> void:
	_failures += 1
	var ceiling := minf(_interval(), BACKOFF * pow(2.0, mini(_failures, 20) - 1))
	_schedule(minf(_jittered(), ceiling * _dice.randf_range(0.5, 1.0)))


## Section 9.2's context: what section 9.3 says of the game and what the project passed, nothing else (RC-118).
func _body(user: String) -> Dictionary:
	var app := {"version": _core.common["version"]}
	for name: String in ["build", "id"]:
		if _core.common[name] != "":
			app[name] = _core.common[name]
	var body := {"platform": Context.platform(), "os": Context.os(), "app": app, "sdk": Context.sdk()}
	var installation := _installation()
	if installation != "":
		body["installationId"] = installation
	if user != "":
		body["userId"] = user
	var locale := Text.bcp47(str(_options["locale"])) if str(_options["locale"]) != "" else ""
	if locale == "":
		locale = Context.locale()
	if locale != "":
		body["locale"] = locale
	if not _attributes.is_empty():
		body["attributes"] = _attributes
	var held := _staged if not _staged.is_empty() else _active
	if not held.is_empty():
		body["etag"] = held["etag"]
	return body


## RC-119, FD-016: the one installation ID, made when there is none; nothing while the module may not send one.
func _installation() -> String:
	return _core.identity.installation_id_for(&"config") if _is_started and _is_installation_on else ""


## Section 9.2 of the PRD of Remote Config: at most 20, keys by the pattern, strings of at most 256.
func _merge_attributes(given: Dictionary) -> void:
	for name: Variant in given:
		var key := str(name)
		var value: Variant = given[name]
		if value is StringName:
			value = str(value)
		if value == null:
			_attributes.erase(key)
		elif _attribute_key.search(key) == null:
			_core.say("set_attributes: \"%s\" is not an attribute key (a letter, then up to 39 letters, digits or underscores); left out." % key)
		elif not _is_attribute(value):
			_core.say("set_attributes: the value of \"%s\" is not a boolean, a finite number or a string of at most %d characters; left out." % [key, LONGEST_ATTRIBUTE])
		elif not _attributes.has(key) and _attributes.size() >= MOST_ATTRIBUTES:
			_core.say("set_attributes: at most %d attributes; \"%s\" was left out." % [MOST_ATTRIBUTES, key])
		else:
			_attributes[key] = value


static func _is_attribute(value: Variant) -> bool:
	if value is float:
		var number: float = value
		return is_finite(number)
	if value is String:
		var words: String = value
		return Text.utf16_length(words) <= LONGEST_ATTRIBUTE
	return value is bool or value is int


# --- The device (RC-120) ---


func _key() -> String:
	return "config-" + _core.ending(str(_options["database_id"]))


## Written at the next frame, once for what changed in this one, and not while the write before is under way: that would
## hold the frame until it ends.
func _persist() -> void:
	_is_unwritten = true
	if not _is_write_due:
		_is_write_due = true
		_core.after(0.001, _write_when_free)


func _write_when_free() -> void:
	_is_write_due = false
	if not _is_unwritten:
		return
	if _core.store.is_writing(_key()):
		_persist()
	else:
		_write()


## Made of what is held, and written on a thread: an answer may be 512 KB.
func _write() -> void:
	if not _is_unwritten:
		return
	_is_unwritten = false
	_core.store.write_large(_key(), {
		"v": 1, "fetched_at": _fetched_at, "interval": _server_interval,
		"active": _active if not _active.is_empty() else null, "staged": _staged if not _staged.is_empty() else null,
	})


func _fail(reason: String, detail: Variant) -> void:
	_core.say("Remote config: %s." % reason, detail)
	failed.emit(reason, detail)
