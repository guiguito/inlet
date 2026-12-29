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

## Said through `debug_message`.
signal said(message: String)
## A key went to make room.
signal evicted(key: String)

## In bytes, or in characters in a browser.
var most := 5 * 1024 * 1024
## Until the first frame, what is written waits in memory (GD-004).
var is_held := false:
	set(value):
		is_held = value
		if not value:
			_write_what_waits()

## Whether the device takes anything at all.
var _lasts := false
var _waiting: Dictionary[String, Variant] = {}
var _sizes: Dictionary[String, int] = {}
var _is_counted := false
var _was_refused := false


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
	var value: Variant = Json.read(_load(key))
	return value if value is Dictionary else {}


## Whether it is on the device. If not, it is kept for this run, and tried again after the next write that succeeds. The value
## before this one stays beside it, for a game killed at this moment: `for_good` leaves nothing of it, for what is forgotten.
func write(key: String, value: Dictionary, for_good: bool = false) -> bool:
	var text := Json.write(value)
	if text == "":
		said.emit("What was to be kept as %s nests too deep, and was not." % key)
		return false
	if not is_held and _make_room(key, _measure(text)) and _save(key, text) and (not for_good or _save(key, text)):
		_waiting.erase(key)
		_sizes[key] = _measure(text) * (2 if _sizes.has(key) else 1)
		_write_what_waits()
		return true
	_waiting[key] = value.duplicate(true)
	_refused()
	return false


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
	# Behind rows that wait already, or they would change places.
	if not is_held and not _waiting.has(key) and _make_room(key, _measure(text)) and _add(key, text):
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
	for line: String in _lines(key).split("\n", false):
		var row: Variant = Json.read(line)
		if row is Dictionary:
			var whole: Dictionary = row
			found.append(whole)
	if _waiting.get(key) is Array:
		var waiting: Array[Dictionary] = _waiting[key]
		found.append_array(waiting.duplicate(true))
	return found


func has(key: String) -> bool:
	return _waiting.has(key) or _exists(key)


## Whether nothing is left of it.
func remove(key: String) -> bool:
	_waiting.erase(key)
	_sizes.erase(key)
	_delete(key)
	return not _exists(key)


## Reads a value and removes it, for one caller alone: nothing when another run was first.
func take(key: String) -> Dictionary:
	var value := read(key)
	var is_ours := _waiting.erase(key)
	_sizes.erase(key)
	return value if _delete(key) or is_ours else {}


## In their order, in which what a run wrote later comes later: the name of a run and of an event begin with their time.
func keys(prefix: String) -> PackedStringArray:
	var found: PackedStringArray = []
	var all := _list()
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
	if _waiting.is_empty():
		return
	var waiting := _waiting
	_waiting = {}
	for key: String in waiting:
		# Each that succeeds comes back here and finds nothing. After one that fails, the others would too.
		if not _waiting.is_empty():
			_waiting[key] = waiting[key]
		elif waiting[key] is Dictionary:
			var value: Dictionary = waiting[key]
			write(key, value, true)
		else:
			var added: Array[Dictionary] = waiting[key]
			append(key, added)


## 9.4: at most `most` in all. Events go first, then crash reports, the oldest before the others, and never what another run
## that lives is writing: it has a mark.
func _make_room(key: String, length: int) -> bool:
	if not _is_counted:
		_is_counted = true
		_sizes = _list()
	var total := length
	for one: String in _sizes:
		total += _sizes[one]
	if total <= most:
		return true
	var own := run_of(key)
	for kind: String in [EVENTS, REPORT]:
		for one: String in keys(kind + "-"):
			if one == key or (run_of(one) != own and has(RUN + "-" + run_of(one))):
				continue
			total -= _sizes.get(one, 0)
			remove(one)
			evicted.emit(one)
			if total <= most:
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


## Whether this call is the one that removed it.
func _delete(_key: String) -> bool:
	return false


## Every key there is, with its size.
func _list() -> Dictionary[String, int]:
	return {}


func _exists(_key: String) -> bool:
	return false


func _measure(text: String) -> int:
	return text.length()
