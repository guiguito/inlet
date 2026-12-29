extends RefCounted
## What waits on the device (GD-032, 9.4), under keys that have either a value, replaced whole, or rows, added at the end.
## This class keeps everything in memory, which is what a run has where the device refuses to store (GD-025). store_files.gd
## and store_browser.gd write the functions at the end, and what one of them could not write stays here, for this run.
##
## Of the main thread alone. What it reads may have been changed by anybody: a value or a row that is not whole is as if it
## was not there, and nothing here deletes it, since another run may be writing it at that moment.

const Json := preload("json.gd")
const Text := preload("text.gd")

const RUN := "run"
## The kinds that go when all is full, in this order (9.4).
const EVENTS := "events"
const REPORT := "report"
## The one of two first launches that was written stays, for both.
const INSTALLATION := "installation-id"
## What is still to be done of a no that forgets: `{everything}` until the folder was looked at, then `{keys}`.
const FORGETTING := "forgetting"
## Small, and never refused for the bound (9.4): what the player chose, who the installation is, and the proof of who wrote.
const ALWAYS: Array[String] = ["analytics-opt-out", INSTALLATION, "support-participant", FORGETTING]
## What such a no removes, beside every event.
const OF_THE_INSTALLATION: Array[String] = [INSTALLATION, "analytics-state", "crash-flags"]

## Said through `debug_message`.
signal said(message: String)
## A key went to make room.
signal evicted(key: String)
## The first frame has come, and what waited is on the device if it could be.
signal released()
## Something waits for `go_on`, a little of it in each frame.
signal is_behind()

## In bytes, or in characters in a browser.
var most := 5 * 1024 * 1024
## Until the first frame, what is written waits in memory (GD-004).
var is_held := false:
	set(value):
		var was_held := is_held
		is_held = value
		if was_held and not value:
			if _waiting.has(INSTALLATION) and Json.read(_load(INSTALLATION)) is Dictionary:
				_waiting.erase(INSTALLATION)
			_write_what_waits()
			released.emit()

## The ID of this run, whose own events may go to make room.
var own_run := ""

## Whether the device takes anything at all.
var _lasts := false
var _waiting: Dictionary[String, Variant] = {}
var _sizes: Dictionary[String, int] = {}
## Removed, but the device would not let go of them: for this run they are not there, and they are removed as soon as they can be.
var _going: Dictionary[String, bool] = {}
## While several modules look at the same moment, or a frame after the other: the first call of `keys` looks at the folder for
## all, which takes longer than the rest on a Mac. What this run writes and removes meanwhile is known too.
var is_shared := false:
	set(value):
		_is_looked_at = _is_looked_at and is_shared and value
		is_shared = value
var _present: Dictionary[String, bool] = {}
var _is_looked_at := false
## What `go_on` has to do, in this order: a value whose copy of before is written over (true), or one of `_to_forget`.
var _late: Dictionary[String, bool] = {}
## What still has a forgotten installation ID on the device. Nothing that is read from here on has it.
var _to_forget: Dictionary[String, bool] = {}
var _is_to_look := false
var _goes_too := false
## While the modules forget what they hold in memory: they find no key, since what is on the device is forgotten here.
var hides_keys := false
var _is_counted := false
var _was_refused := false
var _is_writing_what_waits := false
## Why the last write failed: for want of room, and not for another reason.
var _is_full := false


## `<kind>-<run>-<name>-<database>`: what a run writes for itself, and nobody else touches while it lives.
static func key_of(kind: String, run: String, name: String, database: String) -> String:
	return "-".join([kind, run, name, database])


## The run in such a key.
static func run_of(key: String) -> String:
	return key.get_slice("-", 1)


## What ends every key that belongs to a database, so that two of them in one folder never read each other's (9.4).
static func ending(base_url: String, database_id: String) -> String:
	return Text.sha256_hex(base_url + " " + database_id).left(16)


## Nothing when there is none, or none that is whole.
func read(key: String) -> Dictionary:
	var value := _read(key)
	if _is_to_look or _to_forget.has(key):
		_strip(value)
	return value


func _read(key: String) -> Dictionary:
	if _waiting.get(key) is Dictionary:
		var waiting: Dictionary = _waiting[key]
		return waiting.duplicate(true)
	var value: Variant = Json.read(_load(key)) if not _going.has(key) else null
	return value if value is Dictionary else {}


## Whether it is on the device. If not, it is kept for this run, and tried again after the next write that succeeds. The value
## before this one stays beside it, for a game killed at this moment: `for_good` leaves nothing of it, for what is forgotten.
##
## What waits to be sent is one of many. Written again for good, it is on the device now, and in place of the one before it in the
## frames to come (`go_on`).
func write(key: String, value: Dictionary, for_good: bool = false) -> bool:
	# What is new is not to be forgotten.
	if _is_to_look and (_is_of_many(key) or key in OF_THE_INSTALLATION):
		_look_at_what_to_forget()
	if not _is_of_many(key) or not (for_good or _to_forget.has(key)):
		return _write(key, value, for_good, is_held)
	var is_written := _write(key, value, false, is_held)
	if is_written:
		_late[key] = true
		is_behind.emit()
	return is_written


func _write(key: String, value: Dictionary, for_good: bool, waits: bool) -> bool:
	var text := Json.write(value)
	if text == "":
		said.emit("What was to be kept as %s nests too deep, and was not." % key)
		return false
	var leaves_nothing := for_good or _going.has(key)
	if not waits and _make_room(key, _measure(text)) and _save_with_room(key, text, leaves_nothing):
		_waiting.erase(key)
		_going.erase(key)
		if leaves_nothing:
			_late.erase(key)
		_present[key] = true
		_sizes[key] = _measure(text) * (_copies() if _sizes.has(key) else 1)
		if leaves_nothing:
			_forgotten(key)
		_write_what_waits()
		return true
	_waiting[key] = value.duplicate(true)
	_refused()
	return false


## As `write`, for a value too large for one frame, such as the answer of a config database: where there are threads, one makes
## its text and writes it. `value` is the store's from then on, and may be read but not changed. It is read back at once.
func write_large(key: String, value: Dictionary) -> void:
	write(key, value)


## Whether `write_large` is still at a key: another write of it now would wait for that one.
func is_writing(key: String) -> bool:
	return _is_being_written(key)


## Forgets what waits in memory for a key, and leaves what is on the device: for what a player refused before the first frame
## wrote it.
func discard(key: String) -> void:
	_waiting.erase(key)


## The game ends: what `write_large` began is finished, what waits for a frame of its own is done, and what could not be removed
## is tried a last time.
func finish() -> void:
	go_on(INF)
	_remove_again()


# --- What is done a little in each frame (9.5) ---


## AN-225: takes the installation ID out of all that is on the device, of every run and every database, and with `everything` the
## events and what is kept with the installation too. It holds from here on: nothing that is read has the ID, and were the game
## killed before the last file, the next start goes on from what is written first.
func forget_installation(everything: bool) -> void:
	_goes_too = everything
	_is_to_look = true
	for key: String in _waiting.keys():
		if _waiting[key] is Dictionary:
			var value: Dictionary = _waiting[key]
			_strip(value)
		elif everything:
			_waiting.erase(key)
	_save_with_room(FORGETTING, Json.write({"everything": everything}), false)
	is_behind.emit()


## At a start, before anything of the device is read.
func go_on_forgetting() -> void:
	var mark := _read(FORGETTING)
	if mark.is_empty():
		return
	_goes_too = mark.has("keys") or Json.yes_of(mark, "everything")
	# Anybody may have written the names: only those that are there count.
	_look_at_what_to_forget(Json.list_of(mark, "keys") if mark.has("keys") else null)
	is_behind.emit()


## Does some of what waits for that, for about so long. Whether some is left.
func go_on(usec: float) -> bool:
	var began := Time.get_ticks_usec()
	if _is_to_look:
		_look_at_what_to_forget()
		if usec != INF:
			return true
	for key: String in _late.keys():
		var is_written_anyway: bool = _late.get(key, false)
		# Removed, or written, by one before it.
		if not _late.erase(key):
			continue
		_do_late(key, is_written_anyway)
		if Time.get_ticks_usec() - began > usec:
			break
	return not _late.is_empty()


func _do_late(key: String, is_written_anyway: bool) -> void:
	if _going.has(key):
		remove(key)
		return
	var value := _read(key)
	var had_it := _to_forget.has(key) and _strip(value)
	# What the device refuses waits in memory, and is written for good as soon as there is room.
	if value.is_empty() or not (had_it or is_written_anyway) or _write(key, value, true, false):
		_forgotten(key)


## Names what is there now, and nothing that comes after it: the player may have said yes again. A folder of 150 files takes
## about as long as a frame may, and has one of its own.
func _look_at_what_to_forget(named: Variant = null) -> void:
	_is_to_look = false
	var those: Array = named if named is Array else []
	for key: String in _names():
		if key == RUN + "-" + own_run or (named is Array and not those.has(key)):
			continue
		if key.begins_with(EVENTS + "-") or key in OF_THE_INSTALLATION:
			if not _goes_too:
				continue
			_going[key] = true
		elif not _is_of_many(key) and not key.begins_with(RUN + "-"):
			continue
		_to_forget[key] = true
		_late[key] = _late.get(key, false)
	if _to_forget.is_empty():
		remove(FORGETTING)
	elif not named is Array:
		_save_with_room(FORGETTING, Json.write({"keys": _to_forget.keys()}), false)


func _forgotten(key: String) -> void:
	if _to_forget.erase(key) and _to_forget.is_empty() and not _is_to_look:
		remove(FORGETTING)


## A report, a submission or a message: `key_of`, but no row.
static func _is_of_many(key: String) -> bool:
	return key.count("-") == 3 and not key.begins_with(EVENTS + "-")


## Wherever one of our values holds the ID. What the project gave is not looked at.
static func _strip(value: Dictionary) -> bool:
	var had_it := false
	for part: String in ["envelope", "identity", "body"]:
		var held := Json.dictionary_of(value, part)
		for name: String in ["installationId", "installation_id"]:
			had_it = held.erase(name) or had_it
	return had_it


## Adds rows at the end, in one go. As `write` for the rest.
func append(key: String, added: Array[Dictionary]) -> bool:
	if added.is_empty():
		return true
	var lines: PackedStringArray = []
	for row: Dictionary in added:
		var line := Json.write(row)
		if line != "":
			lines.append(line)
	var text := "\n".join(lines) + "\n"
	if _is_to_look:
		_look_at_what_to_forget()
	if _going.has(key) and not _waiting.has(key):
		remove(key)
	# Behind rows that wait already, or they would change places.
	if not is_held and not _waiting.has(key) and not _going.has(key) and _make_room(key, _measure(text)) and _add(key, text):
		_present[key] = true
		_sizes[key] = _sizes.get(key, 0) + _measure(text)
		_write_what_waits()
		return true
	var waiting: Array[Dictionary] = []
	if _waiting.has(key):
		waiting = _waiting[key]
	waiting.append_array(added.duplicate(true))
	_waiting[key] = waiting
	_refused()
	return false


func rows(key: String) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	for line: String in _lines(key).split("\n", false) if not _going.has(key) else PackedStringArray():
		var row: Variant = Json.read(line)
		if row is Dictionary:
			var whole: Dictionary = row
			found.append(whole)
	if _waiting.get(key) is Array:
		var waiting: Array[Dictionary] = _waiting[key]
		found.append_array(waiting.duplicate(true))
	return found


func has(key: String) -> bool:
	return _waiting.has(key) or (not _going.has(key) and _exists(key))


## Whether nothing is left of it. If not, it is as if there were nothing all the same, and it is tried again with each write that
## succeeds, the mark of the run's every minute among them.
func remove(key: String) -> bool:
	_waiting.erase(key)
	_sizes.erase(key)
	_going.erase(key)
	_late.erase(key)
	_delete(key)
	if _exists(key):
		_going[key] = true
		return false
	_present.erase(key)
	_forgotten(key)
	return true


func _remove_again() -> void:
	for key: String in _going.keys():
		# Written again meanwhile, and that waits: it takes the place of what is there.
		if not _waiting.has(key) and not _late.has(key):
			remove(key)


## Reads a value and removes it, for one caller alone: nothing when another run was first.
func take(key: String) -> Dictionary:
	var value := read(key)
	var is_ours := _waiting.erase(key)
	_sizes.erase(key)
	_late.erase(key)
	is_ours = _claim(key) or is_ours
	_present.erase(key)
	_forgotten(key)
	return value if is_ours else {}


## In their order, in which what a run wrote later comes later: the name of a run and of an event begin with their time.
func keys(prefix: String) -> PackedStringArray:
	var found: PackedStringArray = []
	if hides_keys:
		return found
	if _is_to_look:
		_look_at_what_to_forget()
	if not _is_looked_at:
		_look()
	for key: String in _present:
		if key.begins_with(prefix) and not _going.has(key) and not _waiting.has(key):
			found.append(key)
	for key: String in _waiting:
		if key.begins_with(prefix):
			found.append(key)
	found.sort()
	return found


func _look() -> void:
	_present = {}
	for key: String in _names():
		_present[key] = true
	_is_looked_at = is_shared


## For all who look in the frames to come, until `is_shared` is false.
func look() -> void:
	is_shared = true
	_look()


## Whether a key is on the device rather than in memory; without one, whether everything is. Before the first frame nobody
## knows yet, and it is yes where the device may store.
func is_lasting(key: String = "") -> bool:
	return _lasts and (is_held or (_waiting.is_empty() if key == "" else not _waiting.has(key)))


func _refused() -> void:
	if is_held or _was_refused:
		return
	_was_refused = true
	said.emit("The device refuses to store, or is full. What waits is kept in memory for this run.")


func _write_what_waits() -> void:
	_remove_again()
	# Each that succeeds comes back here.
	if is_held or _waiting.is_empty() or _is_writing_what_waits:
		return
	_is_writing_what_waits = true
	# Every one is tried: one that cannot be written holds back no other.
	for key: String in _waiting.keys():
		if _is_being_written(key):
			continue
		if _waiting.get(key) is Dictionary:
			var value: Dictionary = _waiting[key]
			_write(key, value, true, false)
		elif _waiting.has(key):
			var added: Array[Dictionary] = _waiting[key]
			_waiting.erase(key)
			append(key, added)
	_is_writing_what_waits = false


## 9.4: at most `most` in all. Nothing goes when that would not be enough, so that a value too large to keep costs nothing else.
func _make_room(key: String, length: int) -> bool:
	if not _is_counted:
		_is_counted = true
		_sizes = _list()
		_present = {}
		for one: String in _sizes:
			_present[one] = true
		_is_looked_at = is_shared
	var over := length - most
	for one: String in _sizes:
		over += _sizes[one]
	var going: PackedStringArray = []
	for one: String in _evictable(key) if over > 0 else PackedStringArray():
		if over <= 0:
			break
		over -= _sizes.get(one, 0)
		going.append(one)
	if over > 0:
		return _is_always_written(key)
	for one: String in going:
		_evict(one)
	return true


## Events first, then crash reports, the oldest before the others, and never what another run that lives is writing: it has a
## mark.
func _evictable(key: String) -> PackedStringArray:
	var found: PackedStringArray = []
	for kind: String in [EVENTS, REPORT]:
		for one: String in keys(kind + "-"):
			if one != key and _exists(one) and (run_of(one) == own_run or not has(RUN + "-" + run_of(one))):
				found.append(one)
	return found


func _evict(key: String) -> void:
	if remove(key):
		evicted.emit(key)
	else:
		_going.erase(key)


static func _is_always_written(key: String) -> bool:
	return ALWAYS.any(func(name: String) -> bool: return key.begins_with(name))


## A device that is full gives up its oldest events for the few values that must not be lost.
func _save_with_room(key: String, text: String, for_good: bool) -> bool:
	if _save(key, text) and (not for_good or _save(key, text)):
		return true
	if not _is_full or not _is_always_written(key):
		return false
	for one: String in _evictable(key):
		_evict(one)
		if _save(key, text) and (not for_good or _save(key, text)):
			return true
	return false


# --- What a store on the device writes again ---


## The text of the value, or nothing when none is whole.
func _load(_key: String) -> String:
	return ""


func _save(_key: String, _text: String) -> bool:
	return false


func _add(_key: String, _text: String) -> bool:
	return false


## The lines that were added, without one that was cut.
func _lines(_key: String) -> String:
	return ""


func _delete(_key: String) -> void:
	pass


## Removes a value for `take`: whether this call is the one of all runs that did.
func _claim(_key: String) -> bool:
	return false


## Whether `write_large` is at it.
func _is_being_written(_key: String) -> bool:
	return false


## Every key there is, with its size.
func _list() -> Dictionary[String, int]:
	return {}


## The same without looking at each.
func _names() -> PackedStringArray:
	return PackedStringArray(_list().keys())


## Of how many a value that is written again is made (9.4).
func _copies() -> int:
	return 1


func _exists(_key: String) -> bool:
	return false


func _measure(text: String) -> int:
	return text.length()
