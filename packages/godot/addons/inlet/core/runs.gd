extends RefCounted
## One mark for each run of the game (GD-046, 9.4), on the web too: `run-<id>`, touched every minute and removed when the run
## leaves. What a run writes for itself has its ID in the key, and is another's to take only once the mark is gone.

const Clock := preload("clock.gd")
const Identity := preload("identity.gd")
const Json := preload("json.gd")
const Store := preload("store.gd")
const Text := preload("text.gd")

## Seconds, for who drives this.
const TOUCH_EVERY := 60.0
const LOOK_AGAIN_AFTER := 180.0
## For a mark over an hour old: longer than a run that lives and has just woken takes to touch its own.
const LOOK_AT_THE_OLD_AFTER := 70.0
const OLD_AFTER_MS := 3600 * 1000
## What the runs before this one saw of the others: `{run: {touches, since, by}}`, `by` being how many. No identity is in it.
const SEEN := "runs-seen"
const ENOUGH := 2

## A run that ended without leaving, once for each and for one run alone: `{id, is_watched, watched_for, release, identity, started_at,
## last_seen_at, uptime_ms}`, the last three -1 when they could not be read, times in milliseconds. `id` read as a UUID is the
## same for whoever finds it, so that a report named by it is stored once.
signal found_dead(run: Dictionary)
## The marks were looked at: what a run without one left may be taken now (`is_free`). At the start, seventy seconds and
## three minutes into it.
signal looked()

## CR-119: `version`, `build`, `channel`, as the crash module sends them.
var release := {}
## Whether the crash module watches this run (GD-046, GD-047). A run that was not is found, for what it left, and no crash.
var is_watched := false
## The ending of the crash database that would hear of its end: another build in the same folder may report to another (9.4).
var watched_for := ""

## Those found so far, for a module that starts later.
var dead: Array[Dictionary] = []

var _clock: Clock
var _store: Store
var _identity: Identity
var _id: String
var _began := 0.0
var _began_at := 0
var _touches := 0
var _is_resting := false
var _is_running := false
var _seen: Dictionary[String, int] = {}
var _old: PackedStringArray = []
var _was_forgotten := false


func _init(clock: Clock, store: Store, identity: Identity) -> void:
	_clock = clock
	_store = store
	_identity = identity
	_began = clock.ticks()
	_began_at = clock.now()
	_id = Text.uuid_v7(_began_at).replace("-", "")
	store.own_run = _id
	identity.forgotten.connect(_forget)


func id() -> String:
	return _id


## The mark, before anything else this run writes.
func begin() -> void:
	_is_running = true
	touch()
	_identity.session_started.connect(_touched_by_session)
	_identity.analytics_switched.connect(touch)


## Once the modules have started. No run is taken for dead yet by its age (GD-046), since the machine may have slept or its clock
## been moved, but one that two earlier runs saw unchanged is: a game that dies soon after each start never looks again.
func look() -> void:
	var before := _store.read(SEEN)
	var now := {}
	for key: String in _others():
		var mark := _store.read(key)
		if Json.yes_of(mark, "is_resting"):
			# A phone put it away and ended it, which is ordinary. It cannot be there still: a phone runs one of a game.
			_store.remove(key)
			continue
		var run := Store.run_of(key)
		var touches := Json.whole_of(mark, "touches")
		var last := Json.dictionary_of(before, run)
		var since := Json.whole_of(last, "since")
		# A time that is still to come is of a clock that was set back: the count begins again.
		var is_as_it_was := Json.whole_of(last, "touches") == touches and since >= 0 and since <= _clock.now()
		var by := Json.whole_of(last, "by") if is_as_it_was else 0
		if by >= ENOUGH and _clock.now() - since > int(LOOK_AGAIN_AFTER * 1000.0):
			_found(key)
		else:
			now[run] = {"touches": touches, "since": since if is_as_it_was else _clock.now(), "by": maxi(by, 0) + 1}
			_seen[key] = touches
			if Json.whole_of(mark, "at") >= 0 and _clock.now() - Json.whole_of(mark, "at") > OLD_AFTER_MS:
				_old.append(key)
	if not now.is_empty():
		_store.write(SEEN, now)
	elif not before.is_empty():
		_store.remove(SEEN)
	looked.emit()


## Seventy seconds later, those that were old.
func look_at_the_old() -> void:
	for key: String in suspects(true):
		judge(key)
	looked.emit()


## Three minutes later: a run that lives has touched its mark meanwhile, whatever the clocks say.
func look_again() -> void:
	for key: String in suspects(false):
		judge(key)
	looked.emit()


## Those to look at again. Each takes a tenth of what a frame may, and has one of its own: `judge`, then `looked`.
func suspects(only_the_old: bool) -> PackedStringArray:
	var found := _old if only_the_old else PackedStringArray(_seen.keys())
	_old = []
	return found


func judge(key: String) -> void:
	if _store.has(key) and _seen.get(key, -2) == Json.whole_of(_store.read(key), "touches"):
		_found(key)
	_seen.erase(key)


## AN-225: no mark keeps the installation ID, nor what was found. The store writes every other mark again, also that of a run
## that lives: it may die later without another run knowing of this no. Its touches stay as they are, so that it is judged as
## before.
func _forget() -> void:
	_was_forgotten = true
	for run: Dictionary in dead:
		Json.dictionary_of(run, "identity").erase("installation_id")
	touch(true)


func touch(for_good: bool = false) -> void:
	if not _is_running:
		return
	_touches += 1
	_store.write(Store.RUN + "-" + _id, {
		"touches": _touches, "at": _clock.now(), "started_at": _began_at, "uptime_ms": int((_clock.ticks() - _began) * 1000.0),
		"is_resting": _is_resting, "is_watched": is_watched, "watched_for": watched_for, "release": release, "identity": _identity.for_the_mark(),
	}, for_good)


## The run ends as it should.
func leave() -> void:
	if _is_running:
		_is_running = false
		_store.remove(Store.RUN + "-" + _id)


## A phone put the game away: ending it is ordinary until it comes back.
func rest(is_resting: bool) -> void:
	_is_resting = is_resting
	touch()


## Whether this run may send and delete what a key holds: it wrote it, or the run that did is gone.
func is_free(key: String) -> bool:
	var run := Store.run_of(key)
	return run == _id or not _store.has(Store.RUN + "-" + run)


func _touched_by_session(_trigger: StringName) -> void:
	touch()


func _others() -> PackedStringArray:
	var found := _store.keys(Store.RUN + "-")
	var own := found.find(Store.RUN + "-" + _id)
	if own >= 0:
		found.remove_at(own)
	return found


func _found(key: String) -> void:
	var is_there := _store.has(key)
	var mark := _store.take(key)
	if mark.is_empty() and (_store.has(key) or not is_there):
		return
	var identity := Json.dictionary_of(mark, "identity")
	var its_release := Json.dictionary_of(mark, "release")
	var run := {
		"id": Store.run_of(key), "is_watched": Json.yes_of(mark, "is_watched"), "watched_for": Json.text_of(mark, "watched_for"),
		"release": _texts(its_release, ["version", "build", "channel"]), "identity": _texts(identity, ["session_id", "installation_id", "app_version"]),
		"started_at": Json.whole_of(mark, "started_at"), "last_seen_at": Json.whole_of(mark, "at"), "uptime_ms": Json.whole_of(mark, "uptime_ms"),
	}
	if _was_forgotten:
		Json.dictionary_of(run, "identity").erase("installation_id")
	dead.append(run)
	found_dead.emit(run)


static func _texts(from: Dictionary, names: PackedStringArray) -> Dictionary:
	var found := {}
	for name: String in names:
		var text := Json.text_of(from, name)
		# Anybody may have written the file: an ID that is none would have the report refused.
		if name.ends_with("_id"):
			text = Text.normalize_uuid(text)
		if text != "":
			found[name] = text
	return found
