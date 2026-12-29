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
const DESKTOPS: PackedStringArray = ["macOS", "Linux", "Windows", "FreeBSD", "NetBSD", "OpenBSD", "BSD"]
const LONGEST_NUMBER := 15

var _folder: String
# A row was cut here: the next one begins on a line of its own.
var _cut: Dictionary[String, bool] = {}
# The newer file of the values this run wrote, so that the next write does not read both.
var _known: Dictionary[String, Slot] = {}
var _threads: Dictionary[String, Thread] = {}


static func folder(is_editor: bool) -> String:
	return "user://inlet-editor/" if is_editor else "user://inlet/"


func _init(in_folder: String) -> void:
	# The engine works out what `user://` is for each file it lists, which took longer than all the rest. On Android a path of the
	# system goes another way, through Java, and stays as it is.
	_folder = ProjectSettings.globalize_path(in_folder) if OS.get_name() in DESKTOPS else in_folder
	_lasts = true


func _load(key: String) -> String:
	var both := _both(key)
	return both[_newer(both)].text


func _save(key: String, text: String) -> bool:
	var written := _save_beside(key, text, _known_of(key))
	if written == null:
		_known.erase(key)
		return false
	_known[key] = written
	return true


func _known_of(key: String) -> Slot:
	return _known[key] if _known.has(key) else null


## Touches nothing but the files, since `write_large` calls it on a thread: what is known of them is given, and given back,
## null when it could not be written.
func _save_beside(key: String, text: String, known: Slot) -> Slot:
	if known == null or not _is_still_so(key, known):
		var both := _both(key)
		known = Slot.new()
		known.at = _newer(both)
		known.number = both[known.at].number
	var written := Slot.new()
	written.at = 1 - known.at
	written.number = known.number + 1
	written.head = '[%d,"%s",' % [written.number, _checksum(written.number, text)]
	if not _put(_folder + key + VALUES[written.at], written.head + text + "]"):
		return null
	written.size = FileAccess.get_size(_folder + key + VALUES[written.at])
	return written


## Whether the newer file is the one this run wrote or read last, from the first bytes of both. Another run may have written.
func _is_still_so(key: String, known: Slot) -> bool:
	var newer := _folder + key + VALUES[known.at]
	return _head(newer) == known.head and FileAccess.get_size(newer) == known.size and _number_of(_head(_folder + key + VALUES[1 - known.at])) < known.number


func _head(path: String) -> String:
	var file := FileAccess.open(path, FileAccess.READ)
	var text := Text.utf8(file.get_buffer(LONGEST_NUMBER + CHECKSUM + 5)) if file != null else ""
	return text.left(text.find(",") + CHECKSUM + 4)


## Of what begins as a value does; 0 when it does not.
static func _number_of(text: String) -> int:
	var comma := text.find(",")
	# By its length first: the engine prints an error for a number it cannot hold.
	if not text.begins_with("[") or comma < 2 or comma > LONGEST_NUMBER + 1:
		return 0
	return maxi(text.substr(1, comma - 1).to_int(), 0)


# --- A value too large for one frame ---


func write_large(key: String, value: Dictionary) -> void:
	_join(key)
	if _going.has(key):
		write(key, value)
		return
	_waiting[key] = value
	if is_held:
		return
	var thread := Thread.new()
	_threads[key] = thread
	if thread.start(_write_apart.bind(key, value, _known_of(key), thread)) != OK:
		_threads.erase(key)
		write(key, value)


func _write_apart(key: String, value: Dictionary, known: Slot, thread: Thread) -> Slot:
	var text := Json.write(value)
	var written := _save_beside(key, text, known) if text != "" else null
	_came_back.call_deferred(key, thread)
	return written


func _came_back(key: String, thread: Thread) -> void:
	if _threads.get(key) == thread:
		_join(key)


## Whoever writes or removes the same key waits for the one that is at it, and what it wrote is known.
func _join(key: String) -> void:
	if not _threads.has(key):
		return
	var thread := _threads[key]
	_threads.erase(key)
	var written: Slot = thread.wait_to_finish()
	if written == null:
		_known.erase(key)
		_refused()
		return
	_known[key] = written
	_waiting.erase(key)
	_present[key] = true
	_sizes[key] = written.size * (_copies() if _sizes.has(key) else 1)
	# Its size was not known before.
	_make_room(key, 0)


func _is_being_written(key: String) -> bool:
	return _threads.has(key)


func finish() -> void:
	for key: String in _threads.keys():
		_join(key)
	super()


func write(key: String, value: Dictionary, for_good: bool = false) -> bool:
	_join(key)
	return super(key, value, for_good)


func remove(key: String) -> bool:
	_join(key)
	return super(key)


func take(key: String) -> Dictionary:
	_join(key)
	return super(key)


# --- Rows, and the files themselves ---


func _add(key: String, text: String) -> bool:
	var path := _folder + key + ROWS
	if not FileAccess.file_exists(path):
		if _put(path, text):
			return true
		DirAccess.remove_absolute(path)
		return false
	var file := FileAccess.open(path, FileAccess.READ_WRITE)
	if file == null:
		_is_full = false
		return false
	file.seek_end()
	var before := file.get_position()
	var bytes := ("\n" + text if _cut.has(key) else text).to_utf8_buffer()
	file.store_buffer(bytes)
	file.close()
	if FileAccess.get_size(path) == before + bytes.size():
		_cut.erase(key)
		return true
	_is_full = true
	if not _take_back(path, before):
		_cut[key] = true
	return false


## The part of some rows that was taken goes again, or they would be there twice.
func _take_back(path: String, length: int) -> bool:
	var file := FileAccess.open(path, FileAccess.READ_WRITE)
	if file != null:
		file.resize(length)
		file.close()
	return FileAccess.get_size(path) == length


func _lines(key: String) -> String:
	var bytes := _bytes(_folder + key + ROWS)
	return Text.utf8(bytes.slice(0, bytes.rfind(10) + 1))


# The older first: were the game killed between the two, the newer is still what is read, and not a value from before.
func _delete(key: String) -> void:
	_known.erase(key)
	# By their first bytes, which is enough to tell which is newer.
	var newer := 1 if _number_of(_head(_folder + key + VALUES[1])) >= _number_of(_head(_folder + key + VALUES[0])) else 0
	for path: String in [_folder + key + VALUES[1 - newer], _folder + key + VALUES[newer], _folder + key + ROWS]:
		if FileAccess.file_exists(path):
			DirAccess.remove_absolute(path)


# One file decides, the same for every run, since the first of a value is always written there: whoever removes it has it.
func _claim(key: String) -> bool:
	var is_ours := DirAccess.remove_absolute(_folder + key + VALUES[0]) == OK
	_delete(key)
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


func _names() -> PackedStringArray:
	var found: Dictionary[String, bool] = {}
	for name: String in DirAccess.get_files_at(_folder) if DirAccess.dir_exists_absolute(_folder) else PackedStringArray():
		for end: String in [VALUES[0], VALUES[1], ROWS]:
			if name.ends_with(end):
				found[name.trim_suffix(end)] = true
	return PackedStringArray(found.keys())


## A value and the one before it.
func _copies() -> int:
	return 2


func _exists(key: String) -> bool:
	return [VALUES[0], VALUES[1], ROWS].any(func(end: String) -> bool: return FileAccess.file_exists(_folder + key + end))


func _measure(text: String) -> int:
	return text.to_utf8_buffer().size()


class Slot:
	var number := 0
	var text := ""
	# Of the one that is known.
	var at := 0
	var head := ""
	var size := 0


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
	var number := _number_of(text)
	if number == 0 or not text.ends_with("]") or text.length() <= begins:
		return slot
	var value := text.substr(begins, text.length() - begins - 1)
	if text.substr(comma + 2, CHECKSUM) == _checksum(number, value):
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
	_is_full = false
	if not DirAccess.dir_exists_absolute(_folder):
		if DirAccess.make_dir_recursive_absolute(_folder) != OK:
			return false
		# GD-082: the player's alone, where the system knows such a thing.
		if OS.get_name() in DESKTOPS and OS.get_name() != "Windows":
			FileAccess.set_unix_permissions(_folder, 448)
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		# A full device makes no new file either. In a folder nobody may write to, no other can be removed for it.
		_is_full = not FileAccess.file_exists(path)
		return false
	var bytes := text.to_utf8_buffer()
	file.store_buffer(bytes)
	file.close()
	_is_full = FileAccess.get_size(path) != bytes.size()
	return not _is_full
