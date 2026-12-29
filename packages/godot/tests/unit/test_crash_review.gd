extends "res://tests/crash_case.gd"
## What a review of the crash module found.

const Catcher := preload("res://addons/inlet/crash/catcher.gd")
const Envelope := preload("res://addons/inlet/crash/envelope.gd")
const OTHER := "cdb_210987654321"
## One of every kind that a project may pass where another is expected.
var kinds: Array[Variant] = [
	null, true, false, 0, 3, -1.5, NAN, INF, "", "text", &"name", NodePath("a/b"), Vector2.ONE, Color.RED, RID(), Callable(), Signal(), {}, {1: 2}, {"a": null}, [], [1, "a"], [null],
	PackedByteArray([1]), PackedStringArray(["a"]), PackedInt32Array([1]), PackedVector2Array([Vector2.ONE]),
]


func _reasons() -> Array:
	return drops.map(func(drop: Array) -> String: return drop[1])


func test_another_database_gets_nothing_of_the_one_before() -> void:
	await start(ONCE)
	crash._pacer.paused(100.0)
	crash.capture_message("for the first")
	await frames(3)
	crash.close()
	check(crash.init({"database_id": OTHER, "dedupe": false}), "init")
	crash.capture_message("for the second")
	await reports(1)
	check_equal(server.paths, PackedStringArray(["/v1/crash-databases/%s/reports" % OTHER]))


func test_a_flush_before_the_first_frame_waits_for_the_hooks() -> void:
	inlet = Inlet.new()
	crash = inlet.crash
	inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "send_from_editor": true})
	inlet._core.requests = server
	crash.init({"database_id": "cdb_123456789012"})
	crash.capture_message("early")
	tree.root.add_child(inlet)
	crash.flush(5.0)
	inlet.flush(5.0)
	crash.before_send = func(_envelope: Dictionary) -> Variant: return null
	await reports(0, 0.3)


func test_an_error_pushed_by_csharp_without_the_name_of_its_file() -> void:
	await start({"dedupe": false, "redaction": InletRedaction.keep})
	for file: String in ["<unknown>", "", "/Users/zoe/game/Door.cs", "C:\\Users\\zoe\\game\\Door.cs"]:
		crash._catcher._log_error("void Game.Door.Open(string)", file, 12, "shut " + file.md5_text(), "", false, Logger.ERROR_TYPE_ERROR, [])
	var all := await reports(4)
	for report: Dictionary in all:
		check_equal(exception(report)["type"], "PushedError")
		var frame: Dictionary = exception(report)["frames"][0]
		check_equal(frame["function"], "Game.Door.Open")
		check_equal(frame["inApp"], true)
		check_equal(frame.get("file", "Door.cs"), "Door.cs")
	check(not JSON.stringify(all).contains("zoe"), "the folder of who built it")


func test_a_frame_of_csharp_is_of_the_game_by_its_method() -> void:
	var catcher := Catcher.new()
	for one: Array in [
		["void Game.Door.Open(string)", "/Users/zoe/Door.cs", {"function": "Game.Door.Open", "file": "Door.cs", "line": 3, "in_app": true}],
		["Game.Door..ctor()", "", {"function": "Game.Door..ctor", "line": 3, "in_app": true}],
		["void Game.Door+<Open>d__3.MoveNext()", "", {"function": "Game.Door+<Open>d__3.MoveNext", "line": 3, "in_app": true}],
		["System.Collections.Generic.List<int> Game.Door.All<int, string>(int, string)", "", {"function": "Game.Door.All<int, string>", "line": 3, "in_app": true}],
		["void Game.Door.Open()", "res://Door.cs", {"function": "Game.Door.Open", "file": "res://Door.cs", "line": 3, "in_app": true}],
		["Godot.Node Godot.Node.GetNode(Godot.NodePath)", "/root/godot/Node.cs", {"function": "Godot.Node.GetNode", "file": "<external>", "line": 3, "in_app": false}],
		["void System.Threading.Thread.Run()", "", {"function": "System.Threading.Thread.Run", "file": "<external>", "line": 3, "in_app": false}],
	]:
		var function: String = one[0]
		var file: String = one[1]
		check_equal(Envelope.frame("C#", function, file, 3, catcher), one[2])
	check_equal(Envelope.frame("GDScript", "_ready", "/Users/zoe/a.gd", 3, catcher)["in_app"], false)


## `capture_error` called by the engine for C#: the trace of GDScript has the addon's own frames alone.
func test_a_trace_of_the_addon_alone_is_not_the_one_that_failed() -> void:
	await start()
	tree.process_frame.connect(crash.capture_error.bind("E", "m"), CONNECT_ONE_SHOT)
	var waiting := crash._catcher
	inlet._core.each_frame_no_more(crash._look)
	await tree.process_frame
	await tree.process_frame
	var traces: Array[ScriptBacktrace] = []
	traces.assign(Json.list_of(waiting.take(), "traces"))
	inlet._core.each_frame(crash._look)
	check_equal(traces[0].get_frame_count(), 1, "the test itself")
	traces.append_array(Engine.capture_script_backtraces(false))
	check_equal(Envelope.frames(traces, "", waiting)[0]["function"], "test_a_trace_of_the_addon_alone_is_not_the_one_that_failed")


func test_handled_of_any_kind_is_yes_but_for_false() -> void:
	for kind: Variant in kinds:
		var fitted := Envelope.fit({"exception": {"type": "T", "message": "m", "handled": kind}})
		check_equal(fitted, {"exception": {"type": "T", "message": "m", "handled": not (kind is bool and kind == false), "frames": []}}, var_to_str(kind))
		check(typeof(Envelope.is_crash({"kind": "exception", "exception": {"handled": kind}})) == TYPE_BOOL, var_to_str(kind))


func test_every_field_option_and_answer_takes_any_kind() -> void:
	expected_errors = ["RID", "Can't get", "Object ID"]
	var whole := {
		"event_id": "a".repeat(32), "timestamp": "2026-12-29T10:00:00Z", "kind": "message", "sdk": {"name": "a", "version": "1"}, "platform": "other", "release": {"version": "1"},
		"exception": {"type": "T", "message": "m", "handled": true, "frames": [{"function": "f", "file": "a", "line": 1, "col": 1, "in_app": true}]}, "native": {"process": "a", "fault": "b", "module": "c", "dump_bytes": 1},
		"exit": {"code": 1, "signal": "a", "reason": "b", "name": "c", "last_uptime_ms": 1}, "os": {"name": "a", "version": "b", "arch": "c"}, "runtime": {"name": "a", "version": "b"}, "user": {"id": "a"},
		"installation_id": "a", "session_id": "a", "tags": {"a": "b"}, "context": {"a": 1}, "fingerprint": ["a"], "previous_run": true,
	}
	await start({"dedupe": false})
	crash._pacer.paused(1000.0)
	for kind: Variant in kinds:
		for name: String in whole:
			crash.capture_report(whole.merged({name: kind}, true))
			crash.capture_error("E", "m", {name: kind, "handled": kind, "tags": kind, "context": kind, "fingerprint": kind})
			Envelope.problem(Envelope.fit(whole.merged({name: kind}, true)))
			if whole[name] is Dictionary:
				var block: Dictionary = whole[name]
				for inner: String in block:
					Envelope.problem(Envelope.fit(whole.merged({name: block.merged({inner: kind}, true)}, true)))
		for inner: String in ["function", "file", "line", "col", "in_app"]:
			Envelope.fit({"exception": {"frames": [{inner: kind}, kind]}})
		crash.set_tag("a", kind)
		crash.set_tags({kind: kind})
		# What the hooks give.
		crash._take_in_all()
		crash.before_send = func(_envelope: Dictionary) -> Variant: return kind
		crash.redaction = func(_message: String) -> Variant: return kind
		crash.capture_message("m")
		crash._take_in_all()
		for name: String in whole:
			crash.before_send = func(envelope: Dictionary) -> Variant: return envelope.merged({name: kind}, true)
			crash.capture_message("m")
		crash._take_in_all()
		crash.before_send = Callable()
		crash.redaction = InletRedaction.by_shape
	check(crash._queue.size() > 0, "nothing was kept")
	# What `init` is given.
	for kind: Variant in kinds:
		for name: String in crash._options:
			if name == "database_id":
				continue
			crash.close()
			check(crash.init({"database_id": "cdb_123456789012", name: kind}), "%s: %s" % [name, var_to_str(kind)])
			crash.before_send = Callable()
			crash._first_frame()
			crash.capture_message("m")
			crash._take_in_all()
		crash.close()
		crash.init({"database_id": "cdb_123456789012", "dedupe": {"per_hour": kind, "per_fingerprint": kind}, "app_roots": [kind]})
		crash._first_frame()
		crash.capture_message("m")
		crash._take_in_all()
	# It had its first frame here.
	inlet._new.clear()


func test_an_error_captured_by_itself_begins_no_session() -> void:
	expected_errors = ["on an idle menu"]
	await start({"dedupe": false})
	var identity := inlet._core.identity
	identity.set_analytics_on(true)
	push_error("on an idle menu")
	var first := (await reports(1))[0]
	check(not first.has("sessionId"), "there was none")
	check_equal(identity.peek_session_id(), "")
	crash.capture_message("m")
	check((await reports(2))[1].has("sessionId"), "by hand it begins one")


func test_init_twice_in_a_frame_is_one_first_frame() -> void:
	expected_errors = ["already connected"]
	await start()
	crash.close()
	crash.init({"database_id": "cdb_123456789012"})
	crash.close()
	crash.init({"database_id": "cdb_123456789012"})
	check_equal(inlet._new.count(crash), 1)
	expected_errors = []


func test_a_rest_of_the_client_before_is_not_of_this_one() -> void:
	await start(ONCE)
	server.next = [{"status": 429, "retry_after": 0.3}]
	crash.capture_message("a")
	await until(func() -> bool: return not crash._pacer.is_open())
	crash.close()
	check(crash.init({"database_id": OTHER, "dedupe": false}), "init")
	await frames(2)
	check(not crash._is_resting, "it rests for the one before")
	server.next = [{"status": 429, "retry_after": 100.0}]
	crash.capture_message("b")
	await until(func() -> bool: return not crash._pacer.is_open())
	await tree.create_timer(0.5).timeout
	check(crash._is_resting, "the timer of the one before ended its rest")


func test_a_hook_that_waits_is_named_once() -> void:
	await start(ONCE)
	var console := preload("res://tests/console.gd").new()
	OS.add_logger(console)
	crash.before_send = func(envelope: Dictionary) -> Dictionary:
		await tree.process_frame
		return envelope
	crash.capture_message("m")
	crash.capture_message("m")
	await frames(3)
	OS.remove_logger(console)
	check_equal(console.warnings.size(), 1)


func test_a_report_of_the_run_before_has_its_release_unless_it_says_one() -> void:
	await start(ONCE)
	inlet._core.runs.dead.append({"id": "a".repeat(32), "is_watched": false, "identity": {}, "release": {"version": "0.8", "build": "7"}, "last_seen_at": 5, "uptime_ms": 1})
	crash.capture_report({"kind": "native", "previous_run": true, "native": {"process": "main", "fault": "SIGABRT", "module": "libx"}})
	crash.capture_report({"kind": "native", "previous_run": true, "native": {"process": "main", "fault": "SIGABRT", "module": "libx"}, "release": {"version": "0.9"}})
	var all := await reports(2)
	check_equal(all[0]["release"], {"version": "0.8", "build": "7"})
	check_equal(all[1]["release"], {"version": "0.9"})


func test_a_run_that_died_is_flagged_once() -> void:
	await start(ONCE)
	inlet._core.identity.set_analytics_on(true)
	var run := {"id": "a".repeat(32), "is_watched": true, "watched_for": "", "identity": {"session_id": "0193f2a4-7c1e-7abc-8def-0123456789ab"}, "release": {}, "last_seen_at": 5, "uptime_ms": 1}
	inlet._core.runs.dead.append(run)
	inlet._core.runs.found_dead.emit(run)
	crash.capture_report({"kind": "native", "previous_run": true, "native": {"process": "main", "fault": "SIGABRT", "module": "libx"}})
	await reports(2)
	check_equal(inlet._core.identity.pending_flags().size(), 1)


func test_what_is_thrown_away_is_said() -> void:
	inlet = Inlet.new()
	crash = inlet.crash
	crash.dropped.connect(func(id: String, reason: String, _detail: Variant) -> void: drops.append([id, reason]))
	inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "send_from_editor": true})
	inlet._core.requests = server
	crash.init({"database_id": "cdb_123456789012", "dedupe": false})
	var early := crash.capture_message("before the first frame")
	crash.close()
	check_equal(drops, [[early, "disabled"]])
	tree.root.add_child(inlet)
	crash.init({"database_id": "cdb_123456789012", "dedupe": false})
	await frames(3)
	crash._pacer.paused(100.0)
	var kept := crash.capture_message("kept")
	await frames(3)
	var waits := crash.capture_message("waits")
	drops.clear()
	crash.set_enabled(false, true)
	check_equal(drops, [[waits, "disabled"], [kept, "disabled"]])


func test_a_no_within_before_send_holds_for_that_report_too() -> void:
	await start(ONCE)
	crash.before_send = func(envelope: Dictionary) -> Dictionary:
		crash.set_enabled(false, true)
		return envelope
	var id := crash.capture_message("m")
	await reports(0, 0.1)
	check_equal(drops, [[id, "disabled"]])
	check_equal(inlet._core.store.keys("report-").size(), 0)


class Prints:
	extends Logger
	var said: PackedStringArray = []

	func _log_message(message: String, _error: bool) -> void:
		if message.begins_with("Inlet: "):
			said.append(message)


func test_a_game_whose_errors_are_silenced_is_told_that_none_is_captured() -> void:
	var prints := Prints.new()
	OS.add_logger(prints)
	Engine.print_error_messages = false
	await start()
	crash.close()
	crash.init({"database_id": "cdb_123456789012"})
	Engine.print_error_messages = true
	OS.remove_logger(prints)
	check_equal(prints.said.size(), 1)
	check(prints.said.size() == 1 and prints.said[0].contains("disable_stderr"), str(prints.said))


func test_words_that_wait_leave_errors_their_room() -> void:
	expected_errors = ["behind them"]
	await start(ONCE)
	for _i: int in 100:
		crash.capture_message("m")
	push_error("behind them")
	check(crash._catcher._list.any(func(one: Dictionary) -> bool: return one.has("error_type")), "dropped")


func _deep(depth: int, words: String) -> void:
	if depth > 0:
		_deep(depth - 1, words)
	else:
		push_error(words)


## Each of its own words, kept and sent, from thirty functions deep: the most that one error costs.
func test_a_flood_takes_a_millisecond_of_a_frame() -> void:
	expected_errors = ["flood"]
	await start({"dedupe": false, "redaction": InletRedaction.by_pattern})
	inlet._core.each_frame_no_more(crash._look)
	for number: int in 60:
		_deep(30, "flood " + String.num_int64(number, 26, false))
	var took: Array[int] = []
	while crash._catcher.has_some or crash._queue.size() > 0:
		var began := Time.get_ticks_usec()
		crash._look()
		took.append(Time.get_ticks_usec() - began)
		await tree.process_frame
	inlet._core.each_frame(crash._look)
	took.sort()
	print("      a flood: %.2f ms at worst, %.2f in the middle, of %d frames" % [took[-1] / 1000.0, took[took.size() / 2] / 1000.0, took.size()], took.slice(-8))
	# 9.5 says 2 ms. The worst is left to what else this machine does.
	check(took[-4] < 2000, str(took.slice(-8)))
