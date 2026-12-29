extends RefCounted
## The one identity of every module (GD-020 to GD-024, Foundations FD-016): the session and the user in memory, and the
## installation, which is on the device once the analytics or the config module made it.
##
## Who may attach the installation is decided by `installation_id_for` alone: an ID that the config module made is in the store,
## and no crash report, submission or message carries it.

const Clock := preload("clock.gd")
const Json := preload("json.gd")
const Store := preload("store.gd")
const Text := preload("text.gd")

## The names `inlet-sdk` gives them on disk.
const INSTALLATION := Store.INSTALLATION
const OPT_OUT := "analytics-opt-out"
const STATE := "analytics-state"
const FLAGS := "crash-flags"

const LONGEST_USER_ID := 128
const OLDEST_SESSION := 24.0 * 3600.0
const MOST_FLAGS := 50

const LAUNCH := &"launch"
const RESUME := &"resume"
const RESET := &"reset"

signal session_started(trigger: StringName)
## Empty when nobody is signed in.
signal user_changed(id: String)
## Said again while nobody is, as at a start after the session ended: SU-165 deletes the proof of who was here then.
signal nobody_again()
## AN-225: the installation ID leaves everything that waits.
signal forgotten()
## What `for_the_mark` gives is another.
signal analytics_switched()
## A session ended in a crash: the analytics module sends `session_crashed`, then settles it (AN-150).
signal crash_flagged(flag: Dictionary)

## `analytics/session_timeout_minutes`, in seconds, set by the analytics module.
var session_timeout := 1800.0
## The version flags and marks say, that of the application.
var app_version := ""

var _clock: Clock
var _store: Store
var _user := ""
var _installation := ""
var _is_analytics_on := false
var _deferred: Array[Dictionary] = []

var _session := ""
var _was_started := false
var _started: PackedFloat64Array
var _active: PackedFloat64Array


func _init(clock: Clock, store: Store) -> void:
	_clock = clock
	_store = store
	store.released.connect(_read_installation_again)


# --- The session (GD-021, GD-022) ---


## The current session, after a new one was begun if it is over. What a player does or a module captures is activity, and
## extends it; a report about an earlier run is not.
func session_id(is_activity: bool) -> String:
	if not _is_current():
		rotate(RESUME if _was_started else LAUNCH)
	elif is_activity:
		_active = _clock.moment()
	return _session


## The same without beginning one: empty when none is current.
func peek_session_id() -> String:
	return _session if _is_current() else ""


func rotate(trigger: StringName) -> void:
	_session = Text.uuid_v7(_clock.now())
	_was_started = true
	_started = _clock.moment()
	_active = _started
	session_started.emit(trigger)


func _is_current() -> bool:
	return _session != "" and _clock.since(_active) <= session_timeout and _clock.since(_started) <= OLDEST_SESSION


# --- The user ---


func current_user_id() -> String:
	return _user


## `null` and an empty text sign out. A number is taken as its text.
func set_user_id(id: Variant) -> void:
	var user := "" if id == null else Text.truncate(str(id), LONGEST_USER_ID)
	if user == _user:
		if user == "":
			nobody_again.emit()
		return
	_user = user
	user_changed.emit(user)


# --- The installation (Foundations FD-016, RC-119) ---


## The installation ID a module sends, or nothing when it may not. For `config`, which asks only while its own option allows
## it, that is the one on the device, made when there is none. For every other module it is there while analytics is on alone.
func installation_id_for(module: StringName) -> String:
	if _is_analytics_on:
		return _installation
	return _stored_installation() if module == &"config" else ""


func is_analytics_on() -> bool:
	return _is_analytics_on


## By the analytics module at each change. The first yes makes an installation, or takes the one the config module made.
func set_analytics_on(is_on: bool) -> void:
	if is_on == _is_analytics_on:
		return
	_installation = _stored_installation() if is_on else ""
	_is_analytics_on = is_on
	analytics_switched.emit()
	if is_on and not _deferred.is_empty():
		var deferred := _deferred
		_deferred = []
		for flag: Dictionary in deferred:
			flag_crash(flag)


## GD-025: the installation is not on the device, so that the next run is another.
func is_ephemeral() -> bool:
	return not _store.is_lasting(INSTALLATION)


# Of two first launches at the same moment, both take the one that is on the device once the first frame has come.
func _read_installation_again() -> void:
	if not _is_analytics_on:
		return
	var stored := _stored_installation()
	if stored != _installation:
		_installation = stored
		analytics_switched.emit()


## Each minute: another window of the game may have been told to forget, and this one then forgets too. If it has agreed
## again since, the ID on the device is another: this one takes it, and the old one leaves what waits.
func follow_the_device() -> void:
	if not _is_analytics_on or is_ephemeral():
		return
	var stored := Text.normalize_uuid(Json.text_of(_store.read(INSTALLATION), "id"))
	if stored == _installation:
		return
	if stored != "":
		_store.forget_installation(false)
		_installation = stored
		_session = ""
		_was_started = false
		analytics_switched.emit()
		forgotten.emit()
	elif _store.has(OPT_OUT):
		forget()


# Read again once written, for a run that writes at the same moment.
func _stored_installation() -> String:
	var stored := Text.normalize_uuid(Json.text_of(_store.read(INSTALLATION), "id"))
	if stored != "":
		return stored
	var made := Text.uuid_v4()
	_store.write(INSTALLATION, {"id": made})
	stored = Text.normalize_uuid(Json.text_of(_store.read(INSTALLATION), "id"))
	return stored if stored != "" else made


## RC-119, for the config module that may no longer send it. While analytics is on it stays, until `forget`.
func drop_installation_id() -> void:
	if not _is_analytics_on:
		_store.remove(INSTALLATION)


## AN-225, by the analytics module once it is off: the installation, the session, what is kept with them, and, through
## `forgotten`, the ID in what the other modules have waiting. What is left on the device is the opt-out.
func forget() -> void:
	# First, so that it holds from here on, whenever the game ends.
	_store.forget_installation(true)
	set_analytics_on(false)
	for key: String in [INSTALLATION, STATE, FLAGS]:
		_store.remove(key)
	_deferred = []
	_session = ""
	_was_started = false
	forgotten.emit()


# --- Sessions that ended in a crash (AN-150, AN-151, CR-119) ---


## `{session_id, installation_id, app_version, app_build, kind, at}`, `at` in milliseconds. Nothing while analytics is off, but
## for one about an earlier run, which is read before the game can have said yes: it waits in memory for that.
func flag_crash(flag: Dictionary, is_of_an_earlier_run: bool = false) -> void:
	if not _is_analytics_on:
		if is_of_an_earlier_run:
			_deferred.append(flag)
		return
	var flags := pending_flags()
	flags.append(flag)
	_write_flags(flags)
	crash_flagged.emit(flag)


## Those whose `session_crashed` is not queued yet, of an earlier run too.
func pending_flags() -> Array[Dictionary]:
	var flags: Array[Dictionary] = []
	for one: Variant in Json.list_of(_store.read(FLAGS), "flags"):
		if one is Dictionary:
			var flag: Dictionary = one
			if Json.text_of(flag, "session_id") != "" and Json.whole_of(flag, "at") >= 0:
				flags.append(flag)
	return flags


func settle_flag(settled: Dictionary) -> void:
	_write_flags(pending_flags().filter(func(flag: Dictionary) -> bool:
		return flag["session_id"] != settled.get("session_id") or flag["at"] != settled.get("at")))


func _write_flags(flags: Array[Dictionary]) -> void:
	if flags.is_empty():
		_store.remove(FLAGS)
	else:
		_store.write(FLAGS, {"flags": flags.slice(-MOST_FLAGS)})


## What the mark of a run holds (CR-119): nothing while analytics is off.
func for_the_mark() -> Dictionary:
	if not _is_analytics_on or _session == "":
		return {}
	return {"session_id": _session, "installation_id": _installation, "app_version": app_version}
