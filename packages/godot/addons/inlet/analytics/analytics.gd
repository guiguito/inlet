class_name InletAnalytics
extends "res://addons/inlet/core/module.gd"
## `Inlet.analytics`: how the game is used (GD-050 to GD-055, AN-220 to AN-235), in device mode alone.
##
## Before the first frame a tracked event is built and held: the hooks of the game are not there yet (GD-004). Then it goes
## through the rules, `before_send` and the queue, and leaves by the timer, or when a batch is full.

const Context := preload("../core/context.gd")
const EventQueue := preload("event_queue.gd")
const EventRules := preload("event_rules.gd")
const Identity := preload("../core/identity.gd")
const Pacer := preload("../core/pacer.gd")

const STANDARD := "standard"
## What `track` takes in its options (AN-222).
const OPTIONS: PackedStringArray = ["category", "params", "timestamp", "attribution", "experiments"]
const LONGEST_EXPERIMENT := 40
const MOST_BATCH := 100
## Of a batch body: what the server takes (AN-010), less what goes around the events.
const BATCH_BYTES := 256 * 1024 - 256
## Seconds, between a track and its row on the device (GD-032).
const WRITE_AFTER := 0.5
## 9.5: of a frame, for what is written or made into a body.
const MOST_ROWS := 40
const MOST_USEC := 1000
## The keys of the params and experiments are the game's own.
const OPAQUE: PackedStringArray = ["params", "experiments"]

## An event will not reach the server (AN-235): `disabled`, `bounds`, `beforeSend`, `queue-full`, `refused` or
## `missing-identity`. `id` is the event's, empty when it was not made.
signal dropped(id: String, reason: String, detail: Variant)

## Takes every event before it is queued, and gives it back, changed or not, or null to drop it. One that broke lets
## nothing leave (GD-013).
var before_send := Callable()
## Set by the autoload: whether a session that ends in a crash would be known to have (GD-047).
var crash_reporting := Callable()

var _is_on := false
var _is_attached := false
## Past the first frame: before it, events are held and nothing is written that a no would have to take back.
var _may_write := false
## Closed, and still sending what waited.
var _is_closing := false
var _database := ""
var _is_leaving := false
var _is_dedicated := OS.has_feature("dedicated_server")
## `enabled` of `init`, in code: it wins over the setting and over what the player chose before (GD-050).
var _enabled_in_code: Variant = null
var _queue: EventQueue
var _pacer: Pacer
var _held: Array[Dictionary] = []
var _attribution := ""
var _experiments := {}
## RC-129: the keys of `_experiments` that the config module set, and what it last said.
var _config_keys: Array[String] = []
var _from_config: Variant = null
var _standard := {}
var _announced: Dictionary[String, bool] = {}
var _context := {}
var _most_in_a_batch := 50
var _is_sending := false
var _is_resting := false
var _is_blocked := false
var _is_writing := false
var _is_waiting := false
var _is_loading := false
## Another at each start and each forgetting: what was begun before answers to no one.
var _generation := 0
# How many of those that waited are still to leave in this round; a full batch leaves at once.
var _due := 0
var _leaving_with_page: Array[Dictionary] = []


func _defaults() -> Dictionary:
	return {
		"before_send": null, "timeout": 20.0, "queue_size": 1000, "batch_size": 50, "flush_interval": 0.0, "attribution": "",
		"experiments": {}, "user_id": "", "standard_events": {},
	}


func init(options: Dictionary = {}) -> bool:
	if not _is_started:
		_enabled_in_code = options.get("enabled") if options.get("enabled") is bool else null
	return super(options)


## GD-055: a dedicated server is nobody's device.
func _starts_by_itself() -> bool:
	if _is_dedicated:
		_core.warn("analytics does not start by itself on a dedicated server, which is nobody's device. Call Inlet.analytics.init() to count it on purpose.")
	return not _is_dedicated


# --- What a project calls ---


## One event (AN-222): `category`, `params`, `timestamp` (seconds since 1970, or RFC 3339 text), `attribution`,
## `experiments`. From any thread.
func track(name: String, options: Dictionary = {}) -> void:
	if not _is_started:
		_core.warn.call_deferred("analytics.track was called, and does nothing: analytics has not started.")
		return
	_core.know(&"analytics.track", options, OPTIONS)
	var at := _core.clock.now()
	if OS.get_thread_caller_id() == OS.get_main_thread_id():
		_track(name, options, at)
	else:
		_track.call_deferred(name, options.duplicate(true), at)


## The screen the player sees (AN-223).
func screen(name: String, params: Dictionary = {}) -> void:
	track("screen_viewed", {"category": STANDARD, "params": params.merged({"screen": name}, true)})


## Where the player came from, on every later event; an empty text or null for none (AN-224).
func set_attribution(value: Variant) -> void:
	if not _may(&"set_attribution"):
		return
	var words := "" if value == null else str(value)
	_attribution = Text.truncate(words, EventRules.LONGEST_ATTRIBUTION)
	_write_state()


## The variant of an experiment the player is in, on every later event; null to clear it. At most five (AN-224).
func set_experiment(key: String, variant: Variant) -> void:
	if not _may(&"set_experiment"):
		return
	# The game's own from now on: the config module no longer clears it (RC-129).
	_config_keys.erase(key)
	if variant == null:
		_experiments.erase(key)
	else:
		_put_experiment(key, str(variant))
	_write_state()


## Off: nothing is made, tracked or sent, and the choice is kept for the next launch. With `forget`, the installation and
## everything kept with it is deleted, here and in what the other modules have waiting (AN-225).
func set_enabled(is_enabled: bool, forget: bool = false) -> void:
	if not _may(&"set_enabled"):
		return
	if is_enabled:
		if not _is_on:
			_enable()
		return
	_disable(true)
	if forget:
		_core.identity.forget()


## The ID of this installation, or nothing while analytics is off.
func get_installation_id() -> String:
	return _core.identity.installation_id_for(&"analytics") if _may(&"get_installation_id") and _is_on else ""


func get_session_id() -> String:
	return _core.identity.peek_session_id() if _may(&"get_session_id") else ""


## Waits until what was tracked has left, or the time is over.
func flush(seconds: float = 5.0) -> void:
	if _may(&"flush"):
		await _core.within(seconds, _send_all)


## RC-129: the experiments of the config module's active answer. Those the game set stay as they are.
func record_experiments(experiments: Dictionary) -> void:
	_from_config = experiments.duplicate()
	if _is_attached:
		_apply_config()


# --- The module's life ---


func _start() -> void:
	_is_leaving = false
	_is_closing = false
	var queue_size: int = _options["queue_size"]
	var batch_size: int = _options["batch_size"]
	var minutes: int = _options["session_timeout_minutes"]
	# Started again for the same database, the queue goes on: what was held, what waits and what is on its way are its own.
	var database := str(_options["database_id"])
	var was_held: Array[Dictionary] = []
	if database != _database:
		_database = database
		_generation += 1
		_reset_sending()
		was_held = _held
		_held = []
		_leaving_with_page = []
		_pacer = Pacer.new(_core.clock)
		_queue = EventQueue.new(_core, database, queue_size)
	_queue.most = maxi(queue_size, 1)
	_most_in_a_batch = clampi(batch_size, 1, MOST_BATCH)
	_core.identity.session_timeout = clampi(minutes, 1, 240) * 60.0
	if _options["before_send"] != null:
		var given: Variant = _options["before_send"]
		if given is Callable:
			before_send = given
		else:
			_core.warn("before_send of analytics is a function. What was given is none, so that nothing passes it.")
			before_send = func(_any: Variant) -> Variant: return null
	var standard: Dictionary = _options["standard_events"]
	_standard = {}
	for name: String in ["app_installed", "app_updated", "app_started", "session_crashed"]:
		var switched: Variant = standard.get(name)
		_standard[name] = not (switched is bool and switched == false)
	_context = {"platform": Context.platform(), "os": Context.os(), "runtime": Context.runtime(), "sdk": Context.sdk()}
	if Context.locale() != "":
		_context["locale"] = Context.locale()
	var app := {"version": _core.common["version"]}
	for name: String in ["build", "id"]:
		if _core.common[name] != "":
			app[name] = _core.common[name]
	_context["app"] = app
	if str(_options["user_id"]) != "":
		_core.identity.set_user_id(_options["user_id"])
	_read_state()
	_core.identity.session_started.connect(_on_session)
	_core.identity.crash_flagged.connect(_send_crash)
	_core.store.evicted.connect(_on_evicted)
	if not was_held.is_empty():
		_drop_held(was_held)
	if _enabled_in_code == true or (_enabled_in_code == null and _options["enabled"] == true and not _core.store.has(Identity.OPT_OUT)):
		_enable()
	elif _enabled_in_code == false:
		_write_opt_out()


func _first_frame() -> void:
	_may_write = true
	var held := _held
	_held = []
	for one: Dictionary in held:
		if _stamp(one):
			_accept(one)
	_write()
	if _is_on and not _core.is_muted():
		# AN-241: asked at enable, so that a page that closes before its first batch knows whether it may send.
		_core.health.lists("analytics")
	_tick()


func _runs_looked_at() -> void:
	_queue.look_for_others()
	_load()


func _away(may_send: bool) -> void:
	_write()
	if may_send:
		_is_blocked = false
		_send_what_waits()


func _back(_seconds: float) -> void:
	_core.health.hurry()
	# AN-229: coming back is activity.
	if _is_on:
		_core.identity.session_id(true)


func _leave() -> void:
	_is_leaving = true
	_write()


## GD-034: within 60 KiB. What was not answered before the page went leaves at the next start, and the server knows it again.
func _page_hidden() -> void:
	_write()
	if not _may_send() or not _core.health.knows("analytics"):
		return
	var pending: Array[Dictionary] = _queue.items.filter(func(one: Dictionary) -> bool: return not _leaving_with_page.has(one))
	while not pending.is_empty():
		# What the reports, or an earlier hiding, have on their way counts against the same 60 KiB.
		var room := _core.page.MOST_ON_THE_WAY - _core.page._on_the_way - 1024
		if room <= 0:
			return
		var batch := _batch(pending, room, 1 << 30)
		_resolve(batch)
		var generation := _generation
		var came := func(status: int) -> void:
			for one: Dictionary in batch:
				_leaving_with_page.erase(one)
			var is_refused := status >= 400 and status < 500 and status != 429 and status != 413
			if generation == _generation and ((status >= 200 and status < 300) or is_refused):
				_queue.remove(batch)
				for one: Dictionary in batch if is_refused else []:
					_drop(str(one["event"]["eventId"]), "refused", {"code": "http_%d" % status})
		if not _core.page.send_and_leave(_path(), {}, _body(batch), came):
			return
		_leaving_with_page.append_array(batch)
		pending = pending.slice(batch.size())


func _forget() -> void:
	# Another window of the game may be the one that was told to: off here too, writing nothing. When it has agreed again
	# since, this one has its new ID, stays on, and lets go of what had the old one.
	var is_replaced := _is_on and _core.identity.is_analytics_on()
	_is_on = is_replaced
	_is_attached = is_replaced
	_is_closing = false
	_generation += 1
	_held = []
	_leaving_with_page = []
	_attribution = ""
	_experiments = {}
	_config_keys = []
	_announced = {}
	# What was armed or on its way answers to the generation before.
	_reset_sending()
	if is_replaced:
		_queue.remove(_queue.items.duplicate())
		_read_state()
		return
	if _queue != null:
		_queue.clear()
	for key: String in _core.store.keys(Store.EVENTS + "-"):
		_core.store.remove(key)


func _reset_sending() -> void:
	_is_sending = false
	_is_resting = false
	_is_writing = false
	_is_waiting = false
	_is_loading = false


func _send_all() -> void:
	if not _is_started or not _may_write:
		return
	_write()
	_queue.look_for_others()
	while _queue.is_loading():
		_dropped_all(_queue.load_next(), "queue-full")
	_is_blocked = false
	# A batch that failed closes the pacer, and a server that does not list analytics blocks: both end the wait.
	while _is_started and (_is_sending or (_may_send() and not _queue.items.is_empty() and not _is_blocked)):
		_send_what_waits()
		await _core.wait(0.05)


func _close() -> void:
	_write()
	_core.identity.session_started.disconnect(_on_session)
	_core.identity.crash_flagged.disconnect(_send_crash)
	_core.store.evicted.disconnect(_on_evicted)
	# What waits begins to leave, and the game is not held for it.
	_is_closing = _is_on
	_is_on = false
	_is_attached = false
	_core.identity.set_analytics_on(false)
	_send_what_waits()


# --- Enable and disable (AN-225) ---


## AN-228: the installation, the standard events in their order, the session, and what an earlier run left.
func _enable() -> void:
	_is_on = true
	_is_closing = false
	_core.store.remove(Identity.OPT_OUT)
	_apply_config()
	_core.identity.set_analytics_on(true)
	var installation := _core.identity.installation_id_for(&"analytics")
	var state := _core.store.read(Identity.STATE)
	var app: Dictionary = _context["app"]
	var is_held_already := _held.any(func(one: Dictionary) -> bool: return one["event"]["name"] == "app_installed")
	if Json.text_of(state, "installed") != installation and not is_held_already:
		_send_standard("app_installed", {})
		state["installed"] = installation
	var version: String = app["version"]
	var build: String = app.get("build", "")
	var before := Json.text_of(state, "app_version")
	if before != "" and (before != version or Json.text_of(state, "app_build") != build):
		var params := {"previousVersion": before}
		if Json.text_of(state, "app_build") != "":
			params["previousBuild"] = Json.text_of(state, "app_build")
		_send_standard("app_updated", params)
	state["app_version"] = version
	if build == "":
		state.erase("app_build")
	else:
		state["app_build"] = build
	_write_state(state)
	_is_attached = true
	# One that began while analytics was off is announced now.
	var session := _core.identity.session_id(false)
	if not _announced.has(session):
		_announce(session, Identity.LAUNCH if _announced.is_empty() else Identity.RESUME)
	for flag: Dictionary in _core.identity.pending_flags():
		_send_crash(flag)
	if _may_write:
		_tick()


func _disable(by_choice: bool) -> void:
	_is_on = false
	_is_attached = false
	_is_closing = false
	_core.identity.set_analytics_on(false)
	if not _may_write:
		_take_back()
	if by_choice:
		_write_opt_out()


## A no before the first frame: what analytics kept in memory for that frame is not written (AN-225), and what it held is
## not sent. A crash flag of an earlier run goes back to wait for a yes.
func _take_back() -> void:
	var flags := _core.identity.pending_flags()
	for key: String in [Identity.INSTALLATION, Identity.STATE, Identity.FLAGS]:
		_core.store.discard(key)
	var kept := _core.identity.pending_flags()
	for flag: Dictionary in flags:
		if not kept.has(flag):
			_core.identity.flag_crash(flag, true)
	var held := _held
	_held = []
	_drop_held(held)


## Held events that will not be sent are told, and what they would have said is said again.
func _drop_held(held: Array[Dictionary]) -> void:
	for one: Dictionary in held:
		var event: Dictionary = one["event"]
		if event["name"] == "app_installed":
			var state := _core.store.read(Identity.STATE)
			if state.erase("installed"):
				_core.store.write(Identity.STATE, state, true)
		elif event["name"] == "app_started":
			_announced.erase(event.get("sessionId"))
		_drop(str(event["eventId"]), "disabled", {"name": event["name"]})


func _write_opt_out() -> void:
	if not _core.store.has(Identity.OPT_OUT):
		_core.store.write(Identity.OPT_OUT, {"opted_out": true})


# --- The sticky values (AN-224) ---


func _read_state() -> void:
	var state := _core.store.read(Identity.STATE)
	_attribution = Json.text_of(state, "attribution")
	_experiments = {}
	_config_keys = []
	var kept := Json.dictionary_of(state, "experiments")
	for key: String in kept:
		if kept[key] is String:
			_put_experiment(key, str(kept[key]))
	var named: Dictionary = _options["experiments"]
	for key: Variant in Json.list_of(state, "config"):
		if key is String and not named.has(key) and _experiments.has(key):
			_config_keys.append(str(key))
	if str(_options["attribution"]) != "":
		_attribution = Text.truncate(str(_options["attribution"]), EventRules.LONGEST_ATTRIBUTION)
	for key: Variant in named:
		_put_experiment(str(key), str(named[key]))


## Written while analytics is on alone: off, the opt-out is all that is (AN-225).
func _write_state(base: Dictionary = {}) -> void:
	if not _is_on:
		return
	var state := base if not base.is_empty() else _core.store.read(Identity.STATE)
	for pair: Array in [["attribution", _attribution], ["experiments", _experiments], ["config", _config_keys]]:
		var key: String = pair[0]
		var value: Variant = pair[1]
		if str(value) in ["", "{}", "[]"]:
			state.erase(key)
		else:
			state[key] = value
	# It holds the installation: nothing of the value before stays.
	_core.store.write(Identity.STATE, state, true)


func _put_experiment(key: String, variant: String) -> bool:
	if EventRules.Check.experiment_key.search(key) == null or EventRules.RESERVED.has(key):
		_core.say("set_experiment: \"%s\" cannot be an experiment key (1 to 40 letters, digits, \"_\", \".\" or \"-\"); refused." % key)
		return false
	if not _experiments.has(key) and _experiments.size() >= EventRules.MOST_EXPERIMENTS:
		_core.say("set_experiment: at most %d experiments; \"%s\" was refused. Clear one with set_experiment(key, null)." % [EventRules.MOST_EXPERIMENTS, key])
		return false
	_experiments[key] = Text.truncate(variant, LONGEST_EXPERIMENT)
	return true


func _apply_config() -> void:
	if not _from_config is Dictionary:
		return
	var given: Dictionary = _from_config
	var mine := _config_keys
	for key: String in mine:
		if not given.has(key):
			_experiments.erase(key)
	_config_keys = []
	for key: Variant in given:
		var name := str(key)
		# The game's own experiment on the same key stays as it set it.
		if _experiments.has(name) and not mine.has(name):
			continue
		if _put_experiment(name, str(given[key])):
			_config_keys.append(name)
	_write_state()


# --- From a call to the queue ---


func _track(name: String, options: Dictionary, at: int) -> void:
	if not _is_started:
		return
	if not _is_on:
		_drop("", "disabled", {"name": name})
		return
	# Activity first: a session that is over begins anew, so its `app_started` is queued ahead of this event (AN-229).
	var session := _core.identity.session_id(true)
	var one := EventQueue.item(_envelope(name, options, at, session), false)
	if not _may_write:
		var experiments: Variant = options.get("experiments")
		var own: Array = []
		if experiments is Dictionary:
			var given: Dictionary = experiments
			own = given.keys().map(func(key: Variant) -> String: return str(key))
		one["own"] = own
	_admit(one)


## Section 9.1. What it does not have is left out, and what is of a wrong kind stays, for the rules to refuse.
func _envelope(name: String, options: Dictionary, at: int, session: String) -> Dictionary:
	var event := {"eventId": Text.uuid_v7(at), "timestamp": _core.clock.iso(at), "name": name, "sessionId": session}
	var time: Variant = options.get("timestamp")
	if time is String:
		event["timestamp"] = time
	elif time is float or time is int:
		var seconds: float = time
		if is_finite(seconds):
			event["timestamp"] = _core.clock.iso(int(seconds * 1000.0))
	var category: Variant = options.get("category")
	if category != null and str(category) != "":
		event["category"] = category
	var installation := _core.identity.installation_id_for(&"analytics") if _is_on else ""
	if installation != "":
		event["installationId"] = installation
	if _core.identity.current_user_id() != "":
		event["userId"] = _core.identity.current_user_id()
	# A null keeps the sticky one, as in `inlet-sdk`.
	var attribution: Variant = options.get("attribution")
	if attribution == null:
		attribution = _attribution
	if attribution != null and str(attribution) != "":
		event["attribution"] = attribution
	var experiments: Variant = options.get("experiments")
	if experiments == null:
		experiments = {}
	if experiments is Dictionary:
		var own: Dictionary = experiments
		var all := _experiments.merged(own, true)
		if not all.is_empty():
			event["experiments"] = all
	else:
		event["experiments"] = experiments
	var params: Variant = options.get("params", {})
	if params is Dictionary:
		var given: Dictionary = params
		if not given.is_empty():
			# The game may change its own afterwards.
			event["params"] = given.duplicate()
	else:
		event["params"] = params
	event.merge(_context)
	if _may_write and _core.identity.is_ephemeral():
		event["ephemeral"] = true
	return event


func _admit(one: Dictionary) -> void:
	if _may_write:
		_accept(one)
	else:
		# Those of the config module among its experiments: its answer of this launch may change them.
		one["from_config"] = _config_keys.duplicate()
		_held.append(one)


# What was not known before the first frame. False when the event is not to be sent.
func _stamp(one: Dictionary) -> bool:
	var event: Dictionary = one["event"]
	var installation := _core.identity.installation_id_for(&"analytics") if _is_on else ""
	# Of two first launches at once, the one whose ID was written is the install: the other takes that ID, and says none.
	if event["name"] == "app_installed" and one["standard"] and installation != "" and event.get("installationId") != installation:
		var state := _core.store.read(Identity.STATE)
		state["installed"] = installation
		_write_state(state)
		return false
	if installation != "" and not one.has("flag"):
		event["installationId"] = installation
	if _core.identity.is_ephemeral():
		event["ephemeral"] = true
	if one["standard"] and _core.identity.current_user_id() != "" and not event.has("userId"):
		event["userId"] = _core.identity.current_user_id()
	_stamp_experiments(one, event)
	return true


## The config module's answer of this launch was activated after an event of the start was made: its variants are those of
## the event, beneath what the call itself gave.
func _stamp_experiments(one: Dictionary, event: Dictionary) -> void:
	var given: Variant = event.get("experiments", {})
	if not given is Dictionary:
		return
	var had: Dictionary = given
	var experiments := had.duplicate()
	var own: Array = one.get("own", [])
	for key: Variant in Json.list_of(one, "from_config"):
		if not own.has(key) and not _experiments.has(key):
			experiments.erase(key)
	for key: String in _config_keys:
		if not own.has(key) and (experiments.has(key) or experiments.size() < EventRules.MOST_EXPERIMENTS):
			experiments[key] = _experiments[key]
	if experiments.is_empty():
		event.erase("experiments")
	else:
		event["experiments"] = experiments


## AN-222, AN-234: the server's rules, then `before_send`, then the rules again on what it gave.
func _accept(one: Dictionary) -> void:
	# A hook or a listener may forget, and then nothing of this event is kept.
	var generation := _generation
	var made: Dictionary = one["event"]
	var event := _checked(made)
	_core.is_gone(before_send, "analytics before_send")
	if not event.is_empty() and not before_send.is_null():
		var id: String = event["eventId"]
		var given: Variant = _core.ask(before_send, Json.snake(event, OPAQUE))
		if given is Dictionary:
			var changed: Dictionary = Json.camel(given, OPAQUE)
			# Made when it was tracked, and never again: by it the server knows an event that came twice.
			changed["eventId"] = id
			event = _checked(changed)
		else:
			_drop(id, "beforeSend", {"name": event["name"]})
			event = {}
	if generation != _generation:
		return
	if not event.is_empty() and _core.is_muted():
		_core.say("An event, not sent from the editor.", event)
		_drop(str(event["eventId"]), "disabled", {"name": event["name"]})
		event = {}
	if not event.is_empty():
		one["event"] = event
		_dropped_all(_queue.add(one), "queue-full")
		_arm_writing()
	if one.has("flag"):
		# AN-230: the flag goes once its event is on the device; a run that dies first finds it again.
		_write()
		var flag: Dictionary = one["flag"]
		_core.identity.settle_flag(flag)
		one.erase("flag")
	if _queue.items.size() >= _most_in_a_batch:
		_send_what_waits.call_deferred()


func _checked(event: Dictionary) -> Dictionary:
	var result := EventRules.validate(event)
	if result["ok"]:
		return result["event"]
	var detail := {"code": result["code"], "name": event.get("name")}
	if result.has("field"):
		detail["field"] = result["field"]
	_core.say("The event \"%s\" was dropped: %s %s" % [event.get("name"), result["code"], result.get("field", "")])
	_drop(str(event.get("eventId", "")), "missing-identity" if result["code"] == "missing_identity" else "bounds", detail)
	return {}


func _drop(id: String, reason: String, detail: Variant) -> void:
	_core.say("An event was dropped: %s." % reason, detail)
	dropped.emit(id, reason, detail)


func _dropped_all(items: Array[Dictionary], reason: String) -> void:
	for one: Dictionary in items:
		var event: Dictionary = one["event"]
		_drop(str(event.get("eventId", "")), reason, {"name": event.get("name")})


# --- The standard events (AN-228 to AN-230) ---


func _on_session(trigger: StringName) -> void:
	if _is_attached:
		_announce(_core.identity.peek_session_id(), trigger)


func _announce(session: String, trigger: StringName) -> void:
	_announced[session] = true
	var params := {"trigger": String(trigger)}
	# AN-228: that of the launch is decided when it is first sent, for a crash module that starts after this one.
	if trigger != Identity.LAUNCH:
		params["crashReporting"] = _is_watched()
	_send_standard("app_started", params, session, trigger == Identity.LAUNCH)


func _is_watched() -> bool:
	return crash_reporting.is_valid() and crash_reporting.call() == true


func _send_standard(name: String, params: Dictionary, session: String = "", resolve: bool = false) -> void:
	if not _standard[name]:
		return
	var event := _envelope(name, {"category": STANDARD, "params": params}, _core.clock.now(), session if session != "" else _core.identity.peek_session_id())
	if event["sessionId"] == "":
		event.erase("sessionId")
	_admit(EventQueue.item(event, true, resolve))


## AN-230: `session_crashed`, with the identity and the version the flag was written with.
func _send_crash(flag: Dictionary) -> void:
	if not _is_attached:
		return
	if not _standard["session_crashed"]:
		_core.identity.settle_flag(flag)
		return
	var crashed_at := _core.clock.iso(Json.whole_of(flag, "at"))
	var event := _envelope("session_crashed", {"category": STANDARD, "params": {"kind": flag.get("kind", ""), "crashedAt": crashed_at}}, _core.clock.now(), Json.text_of(flag, "session_id"))
	if Json.text_of(flag, "installation_id") != "":
		event["installationId"] = flag["installation_id"]
	var version := Json.text_of(flag, "app_version")
	if version != "":
		var app := {"version": version}
		if Json.text_of(flag, "app_build") != "":
			app["build"] = flag["app_build"]
		if _core.common["id"] != "":
			app["id"] = _core.common["id"]
		event["app"] = app
	var one := EventQueue.item(event, true)
	one["flag"] = flag
	_admit(one)
	_send_what_waits.call_deferred()


# --- The device ---


func _write() -> void:
	if _queue != null and _may_write:
		_queue.write()


func _arm_writing() -> void:
	if _core.is_put_away and _may_write:
		_away(true)
		return
	if not _is_writing and not _is_leaving:
		_is_writing = true
		_core.after(WRITE_AFTER, _write_some.bind(_generation))


func _write_some(generation: int) -> void:
	if generation != _generation or not _may_write or _is_leaving:
		if generation == _generation:
			_is_writing = false
		return
	if _queue.write(MOST_ROWS):
		_core.after(0.001, _write_some.bind(generation))
	else:
		_is_writing = false
		_arm_sending()


## One segment in a frame (9.5).
func _load() -> void:
	if not _is_loading and _queue.is_loading():
		_is_loading = true
		_core.after(0.001, _load_one.bind(_generation))


func _load_one(generation: int) -> void:
	if generation != _generation:
		return
	# Also when closed meanwhile: the next `init` goes on.
	_is_loading = false
	if not _is_started or _is_leaving:
		return
	_dropped_all(_queue.load_next(), "queue-full")
	if _queue.is_loading():
		_load()
	else:
		_tick()


func _on_evicted(key: String) -> void:
	_dropped_all(_queue.evicted(key), "queue-full")


# --- What leaves (AN-231 to AN-233) ---


func _may_send() -> bool:
	return (_is_started and _is_on or _is_closing) and _may_write and not _is_leaving and not _core.is_muted() and _pacer.is_open()


func _interval() -> float:
	var given: float = _options["flush_interval"]
	if given <= 0.0:
		given = 5.0 if OS.has_feature("web") else 10.0
	return maxf(given, 0.1)


func _arm_sending() -> void:
	if not _is_waiting and _is_started and _is_on and not _is_leaving and not _core.is_muted() and not _queue.items.is_empty():
		_is_waiting = true
		_core.after(_interval(), _waited.bind(_generation))


func _waited(generation: int) -> void:
	if generation == _generation:
		_is_waiting = false
		_tick()


## Sends what waits now, then again in a while.
func _tick() -> void:
	_is_blocked = false
	_send_what_waits()
	_arm_sending()


## Starts a round: everything that waits at this moment, one batch after the other.
func _send_what_waits() -> void:
	if not _is_started and not _is_closing:
		return
	_due = _queue.items.size()
	_send_one()


func _send_one() -> void:
	if _is_sending or _is_resting or not _may_send() or _queue.items.is_empty():
		return
	_is_sending = true
	var generation := _generation
	# AN-241: a deployment that does not list analytics keeps the queue, and is asked again every ten minutes.
	var is_listed := await _core.health.lists("analytics")
	if generation != _generation:
		return
	_is_blocked = not is_listed
	if is_listed and _may_send() and not _queue.items.is_empty():
		var batch := _batch(_queue.items, BATCH_BYTES, MOST_USEC)
		_resolve(batch)
		# Written before it is sent (FD-012).
		_write()
		var timeout: float = _options["timeout"]
		var answer: Dictionary = await _core.requests.send(HTTPClient.METHOD_POST, _path(), {}, _body(batch).to_utf8_buffer(), timeout)
		if generation != _generation or _is_leaving:
			return
		_hear(answer, batch)
		# A listener of `dropped` may have forgotten.
		if generation != _generation:
			return
		_is_resting = true
		_core.after(maxf(_pacer.seconds_left(), Pacer.BETWEEN), _rested.bind(generation))
	_is_sending = false


func _rested(generation: int) -> void:
	if generation != _generation:
		return
	_is_resting = false
	if _due > 0 or _queue.items.size() >= _most_in_a_batch:
		_send_one()
	else:
		_is_closing = false
	_arm_sending()


func _batch(from: Array[Dictionary], most_bytes: int, usec: int) -> Array[Dictionary]:
	var began := Time.get_ticks_usec()
	var batch: Array[Dictionary] = []
	var bytes := 0
	for one: Dictionary in from:
		if one["text"] == "":
			one["text"] = Json.write(one["event"])
		bytes += str(one["text"]).to_utf8_buffer().size() + 1
		if bytes > most_bytes and not batch.is_empty():
			break
		batch.append(one)
		if batch.size() >= _most_in_a_batch or Time.get_ticks_usec() - began > usec:
			break
	return batch


## AN-228: fixed at the first send, and kept for every retry.
func _resolve(batch: Array[Dictionary]) -> void:
	for one: Dictionary in batch:
		if one["resolve"]:
			one["resolve"] = false
			var event: Dictionary = one["event"]
			var params: Dictionary = Json.dictionary_of(event, "params").duplicate()
			params["crashReporting"] = _is_watched()
			event["params"] = params
			_queue.rewrite(one)
			one["text"] = Json.write(event)


func _path() -> String:
	return "/v1/analytics-databases/%s/batch" % _options["database_id"]


func _body(batch: Array[Dictionary]) -> String:
	var texts := PackedStringArray()
	for one: Dictionary in batch:
		if one["text"] == "":
			one["text"] = Json.write(one["event"])
		texts.append(str(one["text"]))
	return '{"sentAt":"%s","events":[%s]}' % [_core.clock.iso(), ",".join(texts)]


## An event the server answered, with a yes or a no, is not sent again (AN-233).
func _hear(answer: Dictionary, batch: Array[Dictionary]) -> void:
	var status: int = answer["status"]
	var retry_after: float = answer["retry_after"]
	var body: Dictionary = answer["body"] if answer["body"] is Dictionary else {}
	if status == 429 or (status == 503 and retry_after > 0.0):
		_pacer.paused(retry_after)
		_core.say("The server asks to wait %d s before the next events." % ceili(_pacer.seconds_left()))
	elif status == 413 and batch.size() > 1:
		_most_in_a_batch = ceili(batch.size() / 2.0)
		_pacer.answered()
	elif status == 413:
		_heard(batch)
		_drop(str(batch[0]["event"]["eventId"]), "refused", {"code": "event_too_large"})
	elif status == 200 and body.has("accepted"):
		_heard(batch)
		for rejected: Variant in Json.list_of(body, "rejected"):
			var one: Dictionary = rejected if rejected is Dictionary else {}
			var detail := {"code": Json.text_of(one, "code")}
			if one.has("field"):
				detail["field"] = one["field"]
			var index := Json.whole_of(one, "index")
			var id := str(batch[index]["event"]["eventId"]) if index >= 0 and index < batch.size() else ""
			_drop(id, "refused", detail)
	elif status >= 400 and status < 500:
		# The server's last word on the whole batch: a key or a database that is wrong does not get right by sending again.
		_heard(batch)
		var code := Json.text_of(Json.dictionary_of(body, "error"), "code")
		for one: Dictionary in batch:
			_drop(str(one["event"]["eventId"]), "refused", {"code": code if code != "" else "http_%d" % status})
	else:
		# None, or one that is not Inlet's: a page that asks to sign in to a network answers everything with 200.
		_pacer.failed()
		_core.say("Events could not be sent (%s). Again in %d s." % [answer["reason"] if status == 0 else "http %d" % status, ceili(_pacer.seconds_left())])


func _heard(batch: Array[Dictionary]) -> void:
	_pacer.answered()
	_due -= batch.size()
	_queue.remove(batch)
