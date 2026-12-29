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
## Small, and never refused for the bound (9.4): what the player chose, who the installation is, and the proof of who wrote.
const ALWAYS: Array[String] = ["analytics-opt-out", INSTALLATION, "support-participant"]

## Said through `debug_message`.
signal said(message: String)
## A key went to make room.
signal evicted(key: String)
## The first frame has come, and what waited is on the device if it could be.
signal released()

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
	if _waiting.get(key) is Dictionary:
		var waiting: Dictionary = _waiting[key]
		return waiting.duplicate(true)
	var value: Variant = Json.read(_load(key)) if not _going.has(key) else null
	return value if value is Dictionary else {}


## Whether it is on the device. If not, it is kept for this run, and tried again after the next write that succeeds. The value
## before this one stays beside it, for a game killed at this moment: `for_good` leaves nothing of it, for what is forgotten.
func write(key: String, value: Dictionary, for_good: bool = false) -> bool:
	var text := Json.write(value)
	if text == "":
		said.emit("What was to be kept as %s nests too deep, and was not." % key)
		return false
	if not is_held and _make_room(key, _measure(text)) and _save_with_room(key, text, for_good or _going.has(key)):
		_waiting.erase(key)
		_going.erase(key)
		_sizes[key] = _measure(text) * (2 if _sizes.has(key) else 1)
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


## The game ends: what `write_large` began is finished, and what could not be removed is tried a last time.
func finish() -> void:
	_remove_again()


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
	if _going.has(key) and not _waiting.has(key):
		remove(key)
	# Behind rows that wait already, or they would change places.
	if not is_held and not _waiting.has(key) and not _going.has(key) and _make_room(key, _measure(text)) and _add(key, text):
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
	_delete(key)
	if _exists(key):
		_going[key] = true
	return not _going.has(key)


func _remove_again() -> void:
	for key: String in _going.keys():
		# Written again meanwhile, and that waits: it takes the place of what is there.
		if not _waiting.has(key):
			remove(key)


## Reads a value and removes it, for one caller alone: nothing when another run was first.
func take(key: String) -> Dictionary:
	var value := read(key)
	var is_ours := _waiting.erase(key)
	_sizes.erase(key)
	return value if _claim(key) or is_ours else {}


## In their order, in which what a run wrote later comes later: the name of a run and of an event begin with their time.
func keys(prefix: String) -> PackedStringArray:
	var found: PackedStringArray = []
	var all := _list()
	for key: String in _going:
		all.erase(key)
	for key: String in _waiting:
		all[key] = 0
	for key: String in all:
		if key.begins_with(prefix):
			found.append(key)
	found.sort()
	return found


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
	if _waiting.is_empty() or _is_writing_what_waits:
		return
	_is_writing_what_waits = true
	# Every one is tried: one that cannot be written holds back no other.
	for key: String in _waiting.keys():
		if _is_being_written(key):
			continue
		if _waiting.get(key) is Dictionary:
			var value: Dictionary = _waiting[key]
			write(key, value, true)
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


func _exists(_key: String) -> bool:
	return false


func _measure(text: String) -> int:
	return text.length()
