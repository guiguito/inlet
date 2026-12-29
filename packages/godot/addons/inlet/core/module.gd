extends RefCounted
## What crash, analytics, config, feedback and support have in common: how each starts, and when it is told what. A module writes
## the functions at the end that concern it.

const Core := preload("core.gd")
const Json := preload("json.gd")
const Settings := preload("settings.gd")
const Store := preload("store.gd")
const Text := preload("text.gd")

var _core: Core
var _name: StringName
var _is_started := false
var _options: Dictionary = {}


func _init(core: Core, name: StringName) -> void:
	_core = core
	_name = name


## Starts the module: its settings, with what `options` says instead (GD-003). False when it is refused, and the console says
## why. A module that has started keeps the options it has (GD-006).
func init(options: Dictionary = {}) -> bool:
	if not _core.is_on_main("%s.init" % _name):
		return false
	if _is_started:
		_core.warn("%s.init was called again, and keeps its first options. Call close() before, to change them." % _name)
		return true
	var given := _defaults()
	given.merge(Settings.of(_name), true)
	for option: Variant in options:
		var name := str(option)
		if not given.has(name):
			_core.warn("%s has no option %s." % [_name, name])
			continue
		var fitted: Variant = Settings.fitted(options[option], given[name])
		if fitted == null and given[name] != null:
			_core.warn("the option %s of %s is not of the kind it should be, and is left out." % [name, _name])
		else:
			given[name] = fitted
	# Of the whole addon, and therefore said once, whichever modules there are.
	var wrong := Settings.wrong(_core.common) if _core.requests == null else ""
	if wrong != "":
		_core.refuse("nothing starts: %s" % wrong)
		return false
	wrong = Settings.wrong_database(_name, given["database_id"])
	if wrong == "" and _core.requests == null:
		wrong = _core.connect_to({})
	if wrong != "":
		_core.refuse("%s does not start: %s" % [_name, wrong])
		return false
	_options = given
	_is_started = true
	_start()
	_core.started.emit(self)
	return true


## Stops the module. `init` may start it again.
func close() -> void:
	if _is_started and _core.is_on_main("%s.close" % _name):
		_is_started = false
		_close()


## For every public call of a module: whether it may go on. It says why not, once (GD-005, GD-008). Not for `track`,
## `capture_error` and `capture_message`, which other threads may call too.
func _may(call: StringName) -> bool:
	if not _core.is_on_main("%s.%s" % [_name, call]):
		return false
	if not _is_started:
		_core.warn("%s.%s was called, and does nothing: %s has not started." % [_name, call, _name])
	return _is_started


# --- What a module writes again, all on the main thread ---


## Whether `auto_start` may start it, or only the game's own code (GD-055).
func _starts_by_itself() -> bool:
	return true

## The options that have no setting, with their defaults. What `init` is given is of the same kind, and of any where it is null.
func _defaults() -> Dictionary:
	return {}


## `_options` are there. The game's own code has not run yet, when the module started by itself: hooks come later, so that
## nothing is written nor sent before `_first_frame` (GD-004).
func _start() -> void:
	pass


## At the next frame after `_start`. What waited goes through the hooks now, and to the device.
func _first_frame() -> void:
	pass


## Rows and values that another run left may be free now (`_core.runs.is_free`): after `_first_frame`, then
## seventy seconds and three minutes later.
func _runs_looked_at() -> void:
	pass


## The game lost the focus, or the system puts it away: write what waits, and, when `may_send`, begin to send it, without
## holding the game (GD-033).
func _away(_may_send: bool) -> void:
	pass


## The game is back, after this many seconds.
func _back(_seconds: float) -> void:
	pass


## The page is hidden or closes: what waits is written, and what fits leaves through `_core.page.send_and_leave`, all within
## this call (GD-034).
func _page_hidden() -> void:
	pass


## The game ends: write what waits. Nothing can be awaited (GD-035).
func _leave() -> void:
	pass


## AN-225: take the installation ID out of what this module holds in memory. What is on the device, of every run and every
## database, the store forgets by itself, and nothing that is read has the ID from now on. It may come before `_start`, or
## without it, when `_options` is empty.
func _forget() -> void:
	pass


## Send what waits, and end once it has left or cannot. Coroutine; `Inlet.flush` and the module's own `flush` hold the time.
func _send_all() -> void:
	pass


## `_is_started` is false already: a coroutine that comes back looks at it before it goes on.
func _close() -> void:
	pass
