extends "res://tests/crash_case.gd"
## The crash module against a real Inlet. What it does when a server misbehaves is in tests/unit/test_envelope.gd.

var url := OS.get_environment("INLET_TEST_URL")
var key := OS.get_environment("INLET_TEST_PUBLISHABLE")
var secret: Inlet.Core.Requests
var database := ""


func before() -> void:
	clean()
	inlet = Inlet.new()
	crash = inlet.crash
	crash._can_watch = true
	inlet.setup({"base_url": url, "publishable_key": key, "send_from_editor": true})
	crash.dropped.connect(func(id: String, reason: String, detail: Variant) -> void: drops.append([id, reason, detail]))
	crash.sent.connect(func(id: String, _report: Dictionary, _envelope: Dictionary) -> void: sent.append(id))
	tree.root.add_child(inlet)
	secret = Inlet.Core.Requests.new(inlet, url, OS.get_environment("INLET_TEST_SECRET"))
	var made: Dictionary = await _ask(HTTPClient.METHOD_POST, "/v1/projects/%s/crash-databases" % OS.get_environment("INLET_TEST_PROJECT"), {"name": "Godot %d" % randi()})
	database = Json.text_of(made, "id")
	check(database.begins_with("cdb_"), str(made))


func after() -> void:
	secret.close()
	super()


func _ask(method: HTTPClient.Method, path: String, body: Dictionary = {}) -> Variant:
	var answer := await secret.send(method, path, {}, PackedByteArray() if body.is_empty() else Json.write(body).to_utf8_buffer(), 10.0)
	return answer["body"]


func _groups() -> Array:
	var answer: Dictionary = await _ask(HTTPClient.METHOD_GET, "/v1/crash-databases/%s/groups?sort=firstSeen" % database)
	for name: String in answer:
		if answer[name] is Array:
			return answer[name]
	return []


func begin(options: Dictionary = {}) -> void:
	check(crash.init({"database_id": database}.merged(options)), "init")
	await frames(3)


func test_a_report_becomes_a_group_named_by_its_type_and_function() -> void:
	expected_errors = ["Invalid access"]
	await begin({"tags": {"level": "3"}, "channel": "beta"})
	var nothing: Variant = null
	# As the game would.
	Broken.open_the_door(nothing)
	check(await until(func() -> bool: return sent.size() == 1), str(drops))
	var groups := await _groups()
	check_equal(groups.size(), 1)
	var group: Dictionary = groups[0]
	var text := JSON.stringify(group)
	check(text.contains("ScriptError") and text.contains("open_the_door") and text.contains("test_crash.gd"), text)


class Broken:
	static func open_the_door(door: Variant) -> void:
		print(door["handle"])


func test_every_kind_is_accepted_in_one_batch() -> void:
	await begin({"dedupe": false})
	crash._pacer.paused(1000.0)
	inlet.set_user_id("user_1")
	inlet._core.identity.set_analytics_on(true)
	crash.capture_message("words", {"context": {"a": [1, 2.5, null, {"é": "\u0007😀"}]}, "fingerprint": ["door", "{{ default }}"]})
	crash.capture_error("DoorError", "é".repeat(500), {"tags": {"k".repeat(100): "v".repeat(400)}, "handled": false})
	crash.capture_report({"kind": "native", "native": {"process": "main", "fault": "SIGABRT", "module": "libx", "dump_bytes": 5}, "previous_run": true})
	crash.capture_report({"kind": "unclean-exit", "exit": {"reason": "x", "last_uptime_ms": 4.7, "code": -9}, "timestamp": "2026-12-01T10:00:00+01:00"})
	crash.capture_report({"kind": "save-lost", "context": {"slot": 1}})
	await frames(3)
	crash._pacer.answered()
	crash._rested(crash._client)
	check(await until(func() -> bool: return sent.size() + drops.size() == 5), "five answers")
	check_equal(drops, [])
	check_equal((await _groups()).size(), 5)


func test_the_server_groups_as_the_client_does() -> void:
	expected_errors = ["door"]
	await begin({"redaction": InletRedaction.keep, "dedupe": false})
	var ours: Dictionary[String, bool] = {}
	crash.sent.connect(func(_id: String, _report: Dictionary, envelope: Dictionary) -> void:
		var as_sent: Dictionary = Json.camel(envelope, crash.Envelope.OPAQUE)
		ours[crash.Fingerprint.of(as_sent)] = true)
	for words: String in ["door 1 of 'Zoé'", "door 22 of 'Bob'", "door 3 of 'Bob' at /tmp/x"]:
		push_error(words)
	check(await until(func() -> bool: return sent.size() == 3), "%s %s" % [sent, drops])
	check_equal(ours.size(), 2)
	check_equal((await _groups()).size(), 2)


func test_what_the_server_refuses_is_not_sent_again() -> void:
	await begin({"dedupe": false})
	# Another database than any of this project.
	crash._options["database_id"] = "cdb_000000000000"
	var id := crash.capture_message("m")
	check(await until(func() -> bool: return drops.size() == 1), "no answer")
	check_equal(drops[0].slice(0, 2), [id, "refused"])
	check_equal(inlet._core.store.keys("report-").size(), 0)


func test_a_killed_process_is_heard_of_at_the_next_start() -> void:
	DirAccess.remove_absolute("user://victim-is-ready")
	var victim := OS.create_process(OS.get_executable_path(), ["--headless", "--path", ProjectSettings.globalize_path("res://"), "-s", "res://tests/victim.gd", "--", url, key, database])
	check(await until(func() -> bool: return FileAccess.file_exists("user://victim-is-ready"), 30.0), "the victim did not start")
	OS.kill(victim)
	await begin()
	inlet._core.runs.look()
	await until(func() -> bool: return sent.size() > 0, 0.5)
	check_equal(sent.size(), 0, "it may still run")
	# Three minutes later.
	inlet._core.runs.look_again()
	check(await until(func() -> bool: return sent.size() == 2), "%s %s" % [sent, drops])
	var text := JSON.stringify(await _groups())
	check(text.contains("LastWords") and text.contains("unclean-exit") and text.contains("0.9"), text)
	inlet._core.runs.look()
	inlet._core.runs.look_again()
	await until(func() -> bool: return sent.size() > 2, 0.5)
	check_equal(sent.size(), 2, "once")
