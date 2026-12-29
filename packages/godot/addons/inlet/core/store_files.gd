extends "store.gd"
## The store under `user://`, one folder for the exported game and one for the editor's runs (GD-009).
##
## A value is `<key>.a.json` and `<key>.b.json`, written over in turn: each is `[number, checksum, value]`, and the whole one
## with the higher number is read. Rows are `<key>.rows.jsonl`, one JSON object a line. A file is read as text of a bounded
## length and as JSON, never as a resource.

const VALUES: Array[String] = [".a.json", ".b.json"]
const ROWS := ".rows.jsonl"
## Nothing of ours is longer.
const LONGEST := 6 * 1024 * 1024
const CHECKSUM := 64
const HIGHEST_NUMBER := 1 << 52

var _folder: String
# A row was cut here: the next one begins on a line of its own.
var _cut: Dictionary[String, bool] = {}


static func folder(is_editor: bool) -> String:
	return "user://inlet-editor/" if is_editor else "user://inlet/"


func _init(in_folder: String) -> void:
	_folder = in_folder
	_lasts = true


func _load(key: String) -> String:
	var both := _both(key)
	return both[_newer(both)].text


func _save(key: String, text: String) -> bool:
	var both := _both(key)
	var newer := _newer(both)
	var number := both[newer].number + 1
	return _put(_folder + key + VALUES[1 - newer], '[%d,"%s",%s]' % [number, _checksum(number, text), text])


func _add(key: String, text: String) -> bool:
	var path := _folder + key + ROWS
	var file := FileAccess.open(path, FileAccess.READ_WRITE)
	if file == null:
		return _put(path, text)
	file.seek_end()
	var before := file.get_position()
	var bytes := ("\n" + text if _cut.has(key) else text).to_utf8_buffer()
	file.store_buffer(bytes)
	file.close()
	if FileAccess.get_size(path) == before + bytes.size():
		_cut.erase(key)
		return true
	_cut[key] = true
	return false


func _lines(key: String) -> String:
	var bytes := _bytes(_folder + key + ROWS)
	return Text.utf8(bytes.slice(0, bytes.rfind(10) + 1))


# The older first: were the game killed between the two, the newer is still what is read, and not a value from before.
func _delete(key: String) -> bool:
	var newer := _newer(_both(key))
	var is_ours := false
	for path: String in [_folder + key + VALUES[1 - newer], _folder + key + VALUES[newer], _folder + key + ROWS]:
		if FileAccess.file_exists(path):
			is_ours = DirAccess.remove_absolute(path) == OK or is_ours
	return is_ours


func _list() -> Dictionary[String, int]:
	var found: Dictionary[String, int] = {}
	if not DirAccess.dir_exists_absolute(_folder):
		return found
	for name: String in DirAccess.get_files_at(_folder):
		for end: String in [VALUES[0], VALUES[1], ROWS]:
			if name.ends_with(end):
				var key := name.trim_suffix(end)
				found[key] = found.get(key, 0) + FileAccess.get_size(_folder + name)
	return found


func _exists(key: String) -> bool:
	return [VALUES[0], VALUES[1], ROWS].any(func(end: String) -> bool: return FileAccess.file_exists(_folder + key + end))


func _measure(text: String) -> int:
	return text.to_utf8_buffer().size()


class Slot:
	var number := 0
	var text := ""


func _both(key: String) -> Array[Slot]:
	return [_slot(_folder + key + VALUES[0]), _slot(_folder + key + VALUES[1])]


func _newer(both: Array[Slot]) -> int:
	return 1 if both[1].number >= both[0].number else 0


## Number 0 when it is not there, was cut, or was written by somebody else.
func _slot(path: String) -> Slot:
	var slot := Slot.new()
	var text := Text.utf8(_bytes(path))
	var comma := text.find(",")
	var begins := comma + CHECKSUM + 4
	if not text.begins_with("[") or not text.ends_with("]") or comma < 2 or text.length() <= begins:
		return slot
	var number := text.substr(1, comma - 1).to_int()
	var value := text.substr(begins, text.length() - begins - 1)
	if number > 0 and number < HIGHEST_NUMBER and text.substr(comma + 2, CHECKSUM) == _checksum(number, value):
		slot.number = number
		slot.text = value
	return slot


static func _checksum(number: int, text: String) -> String:
	return Text.sha256_hex("%d,%s" % [number, text])


func _bytes(path: String) -> PackedByteArray:
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null or file.get_length() > LONGEST:
		return PackedByteArray()
	return file.get_buffer(file.get_length())


## The length is read again: what a full disk refused is known to the engine only once the file is closed, and it does not say.
func _put(path: String, text: String) -> bool:
	if not DirAccess.dir_exists_absolute(_folder):
		if DirAccess.make_dir_recursive_absolute(_folder) != OK:
			return false
		# GD-082: the player's alone, where the system knows such a thing.
		if OS.get_name() in ["macOS", "Linux", "FreeBSD", "NetBSD", "OpenBSD", "BSD"]:
			FileAccess.set_unix_permissions(_folder, 448)
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		return false
	var bytes := text.to_utf8_buffer()
	file.store_buffer(bytes)
	file.close()
	return FileAccess.get_size(path) == bytes.size()
