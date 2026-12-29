extends "res://tests/crash_case.gd"
## What is captured by itself, and what is not (GD-041 to GD-045).

const Catcher := preload("res://addons/inlet/crash/catcher.gd")
const Envelope := preload("res://addons/inlet/crash/envelope.gd")


func _complain(words: String) -> void:
	push_error(words)


func _complain_too(words: String) -> void:
	push_error(words)


func test_the_same_error_at_600_frames_is_one_report() -> void:
	expected_errors = ["the door"]
	await start(ONCE)
	for _i: int in 600:
		_complain("the door")
		if _i % 20 == 0:
			await tree.process_frame
	await reports(1)


func test_two_pushed_errors_of_the_same_words_from_two_places_are_two_reports() -> void:
	expected_errors = ["the door"]
	await start()
	_complain("the door")
	_complain_too("the door")
	var all := await reports(2)
	for report: Dictionary in all:
		check_equal(report["kind"], "exception")
		check_equal(exception(report)["type"], "PushedError")
		check_equal(exception(report)["message"], "<redacted>")
		check_equal(exception(report)["handled"], true)
	var frame: Dictionary = exception(all[1])["frames"][0]
	check(Json.whole_of(frame, "line") > 0, "the line")
	frame.erase("line")
	check_equal(frame, {"function": "_complain_too", "file": "res://tests/unit/test_catcher.gd", "inApp": true})
	check(not JSON.stringify(all).contains("the door"), "the words left")


func test_an_engine_error_without_a_frame_of_the_game_is_not_captured_unless_asked() -> void:
	await start(ONCE)
	# As the engine calls it, from a frame of nobody's.
	crash._catcher._log_error("f", "scene/main/node.cpp", 3, "Condition \"x\" is true.", "", false, Logger.ERROR_TYPE_ERROR, [])
	crash._catcher._log_error("f", "scene/main/node.cpp", 3, "Careful", "", false, Logger.ERROR_TYPE_WARNING, [])
	await reports(0, 0.1)
	crash.close()
	check(crash.init({"database_id": "cdb_123456789012", "engine_errors": true}), "init")
	await frames(3)
	crash._catcher._log_error("f", "scene/main/node.cpp", 3, "Condition \"x\" is true.", "", false, Logger.ERROR_TYPE_ERROR, [])
	var report := (await reports(1))[0]
	check_equal(exception(report)["type"], "EngineError")
	check_equal(exception(report)["frames"], [{"function": "f", "file": "<external>", "line": 3, "inApp": false}])


func test_an_error_of_the_engine_and_of_a_script_have_the_frames_of_the_game() -> void:
	expected_errors = ["Node not found", "Invalid access"]
	await start()
	tree.root.get_node("Zoé/Weapon")
	var nothing: Variant = null
	var ask := func() -> void: print(nothing["speed"])
	ask.call()
	var all := await reports(2)
	check_equal(exception(all[0])["type"], "EngineError")
	check_equal(exception(all[0])["message"], "Node not found: <str> (relative to <str>).")
	check_equal(exception(all[1])["type"], "ScriptError")
	check_equal(exception(all[1])["message"], "Invalid access to property or key 'speed' on a base object of type 'Nil'.")
	for report: Dictionary in all:
		var frame: Dictionary = exception(report)["frames"][0]
		check_equal(frame["file"], "res://tests/unit/test_catcher.gd")


func test_a_shader_that_does_not_compile() -> void:
	await start()
	crash._catcher._log_error("", "res://water.gdshader", 7, "Unknown identifier in expression: 'wave'.", "", false, Logger.ERROR_TYPE_SHADER, [])
	var report := (await reports(1))[0]
	check_equal(exception(report)["type"], "ShaderError")
	check_equal(exception(report)["message"], "Unknown identifier in expression: 'wave'.")
	check_equal(exception(report)["frames"], [{"file": "res://water.gdshader", "line": 7, "inApp": true}])


func test_an_exception_of_csharp_has_its_own_name_and_frames() -> void:
	await start()
	var text := "System.InvalidOperationException: Zoé is not here\n   at Game.Door.Open(String who) in /Users/zoe/game/Door.cs:line 12\n   at Godot.Node.InvokeGodotClassMethod(godot_string_name& method)"
	crash._catcher._log_error("void Godot.NativeInterop.ExceptionUtils.LogException(System.Exception)", "/root/godot/ExceptionUtils.cs", 113, text, "", false, Logger.ERROR_TYPE_ERROR, [])
	var report := (await reports(1))[0]
	check_equal(exception(report), {"type": "System.InvalidOperationException", "message": "<redacted>", "handled": true, "frames": [
		{"function": "Game.Door.Open", "file": "Door.cs", "line": 12, "inApp": true}, {"function": "Godot.Node.InvokeGodotClassMethod", "file": "<external>", "line": 0, "inApp": false},
	]})


class Worker:
	extends RefCounted
	func fail(words: String) -> void:
		for _i: int in 50:
			push_error(words)


func test_four_threads_failing_at_once_lose_nothing() -> void:
	expected_errors = ["lost"]
	await start({"dedupe": false, "redaction": InletRedaction.keep})
	var threads: Array[Thread] = []
	var workers: Array[Worker] = []
	for number: int in 4:
		var thread := Thread.new()
		workers.append(Worker.new())
		thread.start(workers[number].fail.bind("lost %d" % number))
		threads.append(thread)
	for thread: Thread in threads:
		thread.wait_to_finish()
	var words := (await reports(4)).map(func(report: Dictionary) -> String: return exception(report)["message"])
	words.sort()
	check_equal(words, ["lost 0", "lost 1", "lost 2", "lost 3"])


func test_a_flood_of_different_errors_is_bounded_and_dealt_with_five_at_a_frame() -> void:
	expected_errors = ["flood"]
	await start()
	for number: int in 200:
		push_error("flood %d" % number)
	check_equal(crash._catcher._list.size(), Catcher.MOST)
	await tree.process_frame
	await tree.process_frame
	check(crash._catcher._list.size() >= Catcher.MOST - 10, str(crash._catcher._list.size()))
	await reports(1)


func test_what_the_sdk_and_its_threads_do_wrong_is_not_captured() -> void:
	expected_errors = ["said on a thread"]
	await start({"dedupe": false, "engine_errors": true})
	# With frames, as in an editor run: the first is of the addon.
	var held := [null]
	crash._core.within(0.0, func() -> void: held[0] = 1)
	# Without, as in a release export without call stacks: the thread itself is known.
	var thread := Thread.new()
	thread.start(func() -> void:
		Inlet.Core.Quiet.begin()
		push_error("said on a thread")
		Inlet.Core.Quiet.end())
	thread.wait_to_finish()
	await reports(0, 0.2)


func test_an_addon_is_external_and_app_roots_change_it() -> void:
	var catcher := Catcher.new()
	for file: String in ["res://a.gd", "res://b/c.tscn::GDScript_x"]:
		check(catcher.is_in_app(file), file)
	for file: String in ["res://addons/dialogue/d.gd", "user://mod.gd", "", "scene/main/node.cpp", "/Users/zoe/x.gd"]:
		check(not catcher.is_in_app(file), file)
	catcher.app_roots = ["res://addons/dialogue/", "res://game/"]
	check(catcher.is_in_app("res://addons/dialogue/d.gd") and not catcher.is_in_app("res://a.gd"), "roots")
	catcher.app_roots = ["res://"]
	check(not catcher.is_in_app("res://addons/inlet/inlet.gd"), "the SDK is never of the game")


func test_an_error_before_the_first_frame_waits_for_the_hooks() -> void:
	expected_errors = ["early"]
	inlet = Inlet.new()
	crash = inlet.crash
	inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "send_from_editor": true})
	inlet._core.requests = server
	crash.init({"database_id": "cdb_123456789012"})
	_complain("early")
	tree.root.add_child(inlet)
	crash.before_send = func(envelope: Dictionary) -> Dictionary:
		envelope["tags"] = {"hooked": "yes"}
		return envelope
	var report := (await reports(1))[0]
	check_equal(report["tags"], {"hooked": "yes"})


func test_what_the_game_captures_as_a_phone_puts_it_away_is_written_without_a_frame() -> void:
	await start()
	await frames(5)
	inlet.notification(Node.NOTIFICATION_APPLICATION_PAUSED)
	var id := crash.capture_message("put away")
	check(id != "" and inlet._core.store.keys("report-").size() == 1, "written")
	inlet.notification(Node.NOTIFICATION_APPLICATION_RESUMED)
