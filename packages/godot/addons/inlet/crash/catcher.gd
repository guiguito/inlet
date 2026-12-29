extends Logger
## What the engine tells when something goes wrong, on whatever thread it did (GD-041, GD-045). It copies, and nothing else: no
## log, no call to the game, no wait but for the time another thread takes to copy. `crash.gd` takes from here at each frame.
##
## Between `lock` and `unlock` nothing can fail: a script that breaks there would leave every other thread waiting.

const Quiet := preload("../core/quiet.gd")

const MOST := 64
## What a project captures by itself is not dropped for the errors that came before.
const MOST_BY_HAND := 200
const AGAIN_AFTER_MS := 60_000
## Of a text, which for an exception of C# has its frames.
const LONGEST := 8000
## How far a frame of the game is looked for.
const DEEPEST := 64
const MOST_SEEN := 256
const ADDON := "res://addons/inlet/"

## False: everything is let go at the first line.
var is_on := false
## Engine errors that no script of the game caused, too.
var wants_all := false
## Whether `take` has something to give. Read without the lock, at every frame.
var has_some := false
## CR-093. Empty: what is under `res://`, but for its addons.
var app_roots: PackedStringArray = []

var _lock := Mutex.new()
var _list: Array[Dictionary] = []
var _seen: Dictionary[String, int] = {}
var _lost := 0


func _log_error(function: String, file: String, line: int, code: String, rationale: String, _editor_notify: bool, error_type: int, traces: Array[ScriptBacktrace]) -> void:
	if not is_on or error_type == ERROR_TYPE_WARNING or Quiet.hears(error_type == ERROR_TYPE_SCRIPT):
		return
	var is_pushed := error_type == ERROR_TYPE_ERROR and (function == "push_error" or file.ends_with(".cs"))
	var first := ""
	for trace: ScriptBacktrace in traces:
		for at: int in mini(trace.get_frame_count(), DEEPEST):
			var where := trace.get_frame_file(at)
			if where.begins_with(ADDON):
				if at == 0:
					return
			elif is_in_app(where):
				first = "%s:%d" % [where, trace.get_frame_line(at)]
				break
		if first != "":
			break
	if first == "":
		if error_type == ERROR_TYPE_ERROR and not is_pushed and not wants_all or file.begins_with(ADDON):
			return
		first = "%s:%d" % [file, line]
	var text := (rationale if rationale != "" else code).left(LONGEST)
	var key := "%d %s %s" % [error_type, first, text]
	var now := Time.get_ticks_msec()
	_lock.lock()
	if now - _seen.get(key, -AGAIN_AFTER_MS) >= AGAIN_AFTER_MS:
		if _list.size() >= MOST:
			_lost += 1
		else:
			if _seen.size() >= MOST_SEEN:
				_seen.clear()
			_seen[key] = now
			_list.append({"error_type": error_type, "is_pushed": is_pushed, "text": text, "function": function, "file": file, "line": line, "traces": traces})
			has_some = true
	_lock.unlock()


func is_in_app(file: String) -> bool:
	if app_roots.is_empty():
		return file.begins_with("res://") and not file.begins_with("res://addons/")
	if file.begins_with(ADDON):
		return false
	for root: String in app_roots:
		if file.begins_with(root):
			return true
	return false


## What the project captures itself, from any thread. False when too much waits.
func add(by_hand: Dictionary) -> bool:
	_lock.lock()
	var has_room := _list.size() < MOST_BY_HAND
	if has_room:
		_list.append(by_hand)
		has_some = true
	_lock.unlock()
	return has_room


## The oldest. Nothing when there is none.
func take() -> Dictionary:
	_lock.lock()
	var oldest: Dictionary = {} if _list.is_empty() else _list[0]
	if not _list.is_empty():
		_list.remove_at(0)
	has_some = not _list.is_empty()
	_lock.unlock()
	return oldest


## How many found no room since this was asked.
func lost() -> int:
	_lock.lock()
	var count := _lost
	_lost = 0
	_lock.unlock()
	return count


func forget() -> void:
	_lock.lock()
	_list = []
	_seen = {}
	has_some = false
	_lock.unlock()
