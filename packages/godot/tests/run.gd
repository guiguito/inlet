extends SceneTree
## godot --headless --path packages/godot -s res://tests/run.gd -- <folder> [filter]

const LIMIT_SECONDS := 60.0


class Ears:
	extends Logger
	var _lock := Mutex.new()
	var _heard: PackedStringArray = []

	func _log_error(function: String, file: String, line: int, code: String, rationale: String, _editor: bool, type: int, _traces: Array[ScriptBacktrace]) -> void:
		if type == ERROR_TYPE_WARNING:
			return
		_lock.lock()
		_heard.append("%s (%s, %s:%d)" % [rationale if rationale != "" else code, function, file, line])
		_lock.unlock()

	func take() -> PackedStringArray:
		_lock.lock()
		var heard := _heard
		_heard = PackedStringArray()
		_lock.unlock()
		return heard


func _initialize() -> void:
	_run.call_deferred()


func _run() -> void:
	var asked := OS.get_cmdline_user_args()
	var folder := asked[0] if asked.size() > 0 else "unit"
	var filter := asked[1] if asked.size() > 1 else ""
	var ears := Ears.new()
	OS.add_logger(ears)
	var ran := 0
	var failed := 0
	for file: String in DirAccess.get_files_at("res://tests/" + folder):
		if not (file.begins_with("test_") and file.ends_with(".gd")):
			continue
		var script := load("res://tests/%s/%s" % [folder, file]) as GDScript
		if script == null or not script.can_instantiate():
			print("  FAIL  %s cannot be read" % file)
			failed += 1
			continue
		for method: Dictionary in script.get_script_method_list():
			var name: String = method["name"]
			if not name.begins_with("test_") or (filter != "" and not (file + " " + name).contains(filter)):
				continue
			ran += 1
			var found := await _one(script, name, ears)
			print("  %s  %s  %s" % ["ok  " if found.is_empty() else "FAIL", file.trim_suffix(".gd"), name.replace("_", " ").trim_prefix("test ")])
			for one: String in found:
				print("      - ", one)
			failed += 0 if found.is_empty() else 1
	print("%d tests, %d failed" % [ran, failed])
	OS.remove_logger(ears)
	quit(0 if failed == 0 and ran > 0 else 1)


func _one(script: GDScript, name: String, ears: Ears) -> PackedStringArray:
	ears.take()
	var case: RefCounted = script.new()
	case.set("tree", self)
	# In a list: a lambda has its own copy of a boolean.
	var done: Array[bool] = [false]
	var go := func() -> void:
		await case.call("before")
		await case.call(name)
		await case.call("after")
		done[0] = true
	go.call()
	var end := Time.get_ticks_msec() + int(LIMIT_SECONDS * 1000.0)
	while not done[0] and Time.get_ticks_msec() < end:
		await process_frame
	var found: PackedStringArray = case.get("failures")
	var checks: int = case.get("checks")
	var expected: PackedStringArray = case.get("expected_errors")
	if not done[0]:
		found.append("never ended")
	elif checks == 0:
		found.append("checked nothing")
	for error: String in ears.take():
		var known := false
		for part: String in expected:
			known = known or error.contains(part)
		if not known:
			found.append("the engine said: " + error)
	return found
