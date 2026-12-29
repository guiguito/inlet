extends "res://tests/crash_case.gd"
## What is sent, and what becomes of it (CR-092, CR-096 to CR-108, CR-118, CR-119).

const Context := preload("res://addons/inlet/core/context.gd")
const Envelope := preload("res://addons/inlet/crash/envelope.gd")
const Identity := preload("res://addons/inlet/core/identity.gd")

const WHOLE := {
	"event_id": "0193f2a4-7c1e-7abc-8def-0123456789ab", "timestamp": "2026-12-29T10:00:00.000Z", "kind": "message", "sdk": {"name": "a", "version": "1"},
	"release": {"version": "1"}, "exception": {"type": "T", "message": "m", "handled": true, "frames": []},
}


func test_the_bounds_are_those_of_the_shared_code() -> void:
	var all: Array = Json.read(FileAccess.get_file_as_string("res://tests/examples/fingerprint.json"))
	for example: Dictionary in all:
		if example["name"] == "limits":
			var limits: Dictionary = example["out"]
			check_equal(Json.whole_of(limits, "envelopeMaxBytes"), Envelope.MOST_BYTES)
			check_equal(Json.whole_of(limits, "contextMaxBytes"), Envelope.MOST_CONTEXT_BYTES)
			check_equal(Json.whole_of(limits, "messageMaxLength"), Envelope.LONGEST_MESSAGE)
			check_equal(Json.whole_of(limits, "framesMax"), Envelope.MOST_FRAMES)
			check_equal(Json.whole_of(limits, "tagsMax"), Envelope.MOST_TAGS)
			check_equal(Json.whole_of(limits, "fingerprintPartsMax"), Envelope.MOST_PARTS)


func test_an_envelope_has_these_fields_and_no_other() -> void:
	await start({"tags": {"store": "steam"}, "channel": "beta"})
	inlet.set_user_id("user_1")
	var id := crash.capture_error("DoorError", "It is shut", {"tags": {"level": 3}, "context": {"doorId": 4.0, "at": Vector2(1, 2)}})
	check_equal(id.length(), 32)
	var report := (await reports(1))[0]
	check_equal(sent, PackedStringArray([id]))
	check_equal(report["eventId"], id)
	check_equal(report["sdk"], {"name": "inlet-godot", "version": Context.VERSION})
	check_equal(report["platform"], "other")
	check_equal(report["release"], {"version": "1.0.0", "channel": "beta"})
	check_equal(report["os"], Context.os().merged({"arch": Context.architecture()}))
	check_equal(report["runtime"], Context.runtime())
	check_equal(report["user"], {"id": "user_1"})
	check_equal(report["sessionId"], inlet._core.identity.peek_session_id())
	check_equal(report["tags"], {"store": "steam", "level": "3"})
	check_equal(report["context"], {"doorId": 4, "at": "(1.0, 2.0)"})
	var frame: Dictionary = exception(report)["frames"][0]
	check_equal(frame["function"], "test_an_envelope_has_these_fields_and_no_other")
	var fields := report.keys()
	fields.sort()
	check_equal(fields, ["context", "eventId", "exception", "kind", "os", "platform", "release", "runtime", "sdk", "sessionId", "tags", "timestamp", "user"])


func test_anything_may_be_given_and_what_does_not_fit_is_left_out() -> void:
	var odd := {
		"event_id": 3, "timestamp": "yesterday", "kind": "Not A Kind", "sdk": [], "release": {"version": 1.0, "nonsense": 2}, "os": "Windows", "user": {"id": ""},
		"exception": {"type": null, "message": 4, "frames": [1, {"line": -3, "col": INF, "function": "é".repeat(200), "in_app": 1}, {}]},
		"exit": {"code": -1.0, "last_uptime_ms": -5, "reason": Color.RED}, "tags": {1: 2, "": 3, "k".repeat(70): "v".repeat(300)}, "context": [1],
		"fingerprint": PackedStringArray(["a", "", "b"]), "password": "secret", "session_id": "none",
	}
	check_equal(Envelope.fit(odd), {
		"exception": {"type": "", "message": "", "handled": true, "frames": [{"function": "é".repeat(128), "line": 0, "in_app": false}, {"in_app": false}]},
		"exit": {"code": -1, "last_uptime_ms": 0}, "tags": {"1": "2", "k".repeat(64): "v".repeat(256)}, "fingerprint": ["a", "b"],
	})
	check_equal(Envelope.problem(Envelope.fit(odd)), "event_id is missing, or is not what it should be")
	check_equal(Envelope.problem(Envelope.fit(WHOLE)), "")
	for one: Array in [
		[{"kind": "native"}, "kind native needs a block native"], [{"context": {"a": "é".repeat(9000)}}, "context exceeds 16 KiB"],
		[{"os": {"version": "1"}}, "os has no name"], [{"native": {"process": "a"}}, "a native block needs process, fault and module"],
	]:
		var change: Dictionary = one[0]
		check_equal(Envelope.problem(Envelope.fit(WHOLE.merged(change, true))), one[1])


func test_context_that_nests_too_deep_is_dropped_also_when_it_holds_itself() -> void:
	expected_errors = ["recursion"]
	await start(ONCE)
	var context := {}
	var inside := context
	for _i: int in 62:
		inside["a"] = {}
		inside = inside["a"]
	var fits := crash.capture_message("m", {"context": context})
	inside["a"] = {}
	var deep := crash.capture_message("m", {"context": context})
	var ring := {}
	ring["a"] = ring
	var endless := crash.capture_message("m", {"context": ring})
	ring.clear()
	await reports(1)
	check_equal(sent, PackedStringArray([fits]))
	check_equal(drops, [[deep, "bounds"], [endless, "bounds"]])


func test_an_error_inside_before_send_is_not_captured_and_the_report_is_dropped() -> void:
	expected_errors = ["Invalid access", "Node not found"]
	await start({"dedupe": false, "engine_errors": true})
	var seen := [0]
	var nothing: Variant = null
	crash.before_send = func(envelope: Dictionary) -> Variant:
		seen[0] += 1
		print(nothing["filter"])
		return envelope
	var first := crash.capture_message("m")
	await frames(5)
	# The one that fails is called by the hook, which goes on and gives the envelope.
	var fails := func() -> void: print(nothing["filter"])
	crash.before_send = func(envelope: Dictionary) -> Variant:
		seen[0] += 1
		fails.call()
		return envelope
	var second := crash.capture_message("m")
	await reports(0, 0.1)
	check_equal(drops, [[first, "beforeSend"], [second, "beforeSend"]])
	check_equal(seen, [2])
	# An error of the engine is no failure of the hook, and is not captured either.
	crash.before_send = func(envelope: Dictionary) -> Variant:
		tree.root.get_node("nowhere")
		return envelope
	crash.capture_message("m")
	await reports(1)


func test_a_before_send_whose_object_is_freed_lets_nothing_through() -> void:
	expected_errors = ["Error calling method from 'callv'"]
	await start(ONCE)
	var filter := Filter.new()
	crash.before_send = filter.pass_on
	crash.capture_message("m")
	await reports(1)
	filter.free()
	crash.capture_message("m")
	# Nor one that takes another number of arguments, gives something else, or waits.
	for wrong: Callable in [func() -> int: return 1, func(_a: Dictionary) -> int: return 1, func(_a: Dictionary) -> Dictionary: return {}, func(a: Dictionary) -> Dictionary:
		await tree.process_frame
		return a]:
		await frames(3)
		crash.before_send = wrong
		crash.capture_message("m")
	await reports(1, 0.1)
	check_equal(drops.map(func(drop: Array) -> String: return drop[1]), ["beforeSend", "beforeSend", "beforeSend", "beforeSend", "beforeSend"])
	# And none of them left the thread quiet.
	check(not Inlet.Core.Quiet.hears(false), "quiet for ever")


func test_an_option_that_is_no_function_lets_nothing_through() -> void:
	await start({"before_send": "filter", "dedupe": false})
	crash.capture_message("m")
	await reports(0, 0.1)
	check_equal(drops.size(), 1)


class Filter:
	extends Object
	func pass_on(envelope: Dictionary) -> Dictionary:
		return envelope


func test_the_bounds_hold_again_after_the_hook() -> void:
	await start(ONCE)
	crash.before_send = func(envelope: Dictionary) -> Dictionary:
		envelope["tags"] = {"a": "b".repeat(400)}
		envelope["event_id"] = "another"
		envelope["password"] = "x"
		return envelope
	var id := crash.capture_message("m")
	var report := (await reports(1))[0]
	check_equal(report["eventId"], id)
	check_equal(report["tags"], {"a": "b".repeat(256)})
	check(not report.has("password"), "an unknown field, which the server refuses")
	crash.before_send = func(envelope: Dictionary) -> Dictionary:
		envelope["context"] = {"a": "b".repeat(70_000)}
		return envelope
	id = crash.capture_message("m")
	await reports(1, 0.1)
	check_equal(drops, [[id, "bounds"]])


func test_a_redaction_that_breaks_gives_redacted() -> void:
	expected_errors = ["Invalid access"]
	await start(ONCE)
	var nothing: Variant = null
	for broken: Callable in [func(_text: String) -> String: return nothing["x"], func(_text: String) -> int: return 3]:
		crash.redaction = broken
		crash.capture_message("Zoé")
		await frames(3)
	for report: Dictionary in await reports(2):
		check_equal(exception(report)["message"], "<redacted>")


func test_capture_error_gives_its_id_at_once_and_dropped_gives_the_same_one() -> void:
	await start()
	var first := crash.capture_error("DoorError", "a", {"fingerprint": ["door"]})
	var second := crash.capture_error("DoorError", "b", {"fingerprint": ["door"]})
	check(first != "" and first != second, first)
	check_equal(drops, [])
	await reports(1)
	check_equal(sent, PackedStringArray([first]))
	check_equal(drops, [[second, "dedupe"]])
	crash.set_enabled(false)
	check_equal(crash.capture_error("DoorError", "a"), "")
	await frames(3)
	check_equal(drops.back(), ["", "disabled"])
	check(not crash._catcher.has_some, "it waits")


func test_five_an_hour_and_one_a_day_also_in_the_next_run() -> void:
	await start()
	for number: int in 7:
		crash.capture_error("E", "m", {"fingerprint": [str(number)]})
	await reports(5)
	check_equal(drops.map(func(drop: Array) -> String: return drop[1]), ["dedupe", "dedupe"])
	inlet.free()
	drops.clear()
	await start({"dedupe": {"per_hour": 100}})
	crash.capture_error("E", "m", {"fingerprint": ["0"]})
	crash.capture_error("E", "m", {"fingerprint": ["6"]})
	await reports(6)
	check_equal(drops.size(), 1)


func test_what_waits_survives_the_run_and_a_file_that_was_changed_goes() -> void:
	await start(ONCE)
	server.next = [{"status": 0}]
	var id := crash.capture_message("m")
	await frames(6)
	check_equal(sent.size(), 0)
	inlet.free()
	for name: String in DirAccess.get_files_at(FOLDER):
		if name.begins_with("report-"):
			DirAccess.copy_absolute(FOLDER + name, FOLDER + name.replace(id, "0".repeat(32)))
	var store := Inlet.Core.StoreFiles.new(FOLDER)
	for key: String in store.keys("report-"):
		if key.contains("0".repeat(32)):
			store.write(key, {"envelope": {"kind": ["not an envelope"]}})
	server.bodies.clear()
	await start(ONCE)
	await reports(1)
	check_equal(sent, PackedStringArray([id]))
	check_equal(inlet._core.store.keys("report-").size(), 0)


func test_answers_of_the_server() -> void:
	await start(ONCE)
	# A loaded machine would read one report in a frame's share, and send it alone.
	crash._usec_to_read = INF
	# Two at once, of which one is refused.
	server.next = [{"status": 207, "body": {"results": [{"ok": false, "index": 0, "error": {"code": "invalid_envelope"}}, {"ok": true, "index": 1, "reportId": "crp_2"}]}}]
	var first := crash.capture_message("a")
	var second := crash.capture_message("b")
	await until(func() -> bool: return sent.size() == 1)
	check_equal(server.paths, PackedStringArray(["/v1/crash-databases/cdb_123456789012/reports/batch"]))
	check_equal(drops, [[first, "refused"]])
	check_equal(sent, PackedStringArray([second]))
	# One that is refused is not sent again.
	server.next = [{"status": 403, "body": null}]
	var third := crash.capture_message("c")
	await until(func() -> bool: return drops.size() == 2)
	check_equal(drops.back(), [third, "refused"])
	# A page in front of the server, which says yes to everything, is no answer.
	server.next = [{"status": 200, "body": "<html>".to_utf8_buffer()}]
	crash.capture_message("d")
	check(await until(func() -> bool: return not crash._pacer.is_open()), "it took a page for an answer")
	check_equal(inlet._core.store.keys("report-").size(), 1)
	await until(func() -> bool: return sent.size() == 2, 4.0)
	check_equal(sent.size(), 2)


func test_a_429_holds_this_queue_for_as_long_as_it_says() -> void:
	await start(ONCE)
	server.next = [{"status": 429, "retry_after": 30.0}]
	crash.capture_message("a")
	await frames(5)
	check(crash._pacer.seconds_left() > 29.0, str(crash._pacer.seconds_left()))
	crash.capture_message("b")
	await reports(1, 0.2)


func test_the_queue_holds_as_many_as_it_was_told_and_drops_the_oldest() -> void:
	await start({"dedupe": false, "queue_size": 3})
	crash._pacer.paused(100.0)
	var ids: PackedStringArray = []
	for _i: int in 5:
		ids.append(crash.capture_message("m"))
	await frames(5)
	check_equal(drops, [[ids[0], "queue-full"], [ids[1], "queue-full"]])
	check_equal(inlet._core.store.keys("report-").size(), 3)


func test_off_means_nothing_and_drop_queue_forgets() -> void:
	expected_errors = ["shut"]
	await start(ONCE)
	crash._pacer.paused(100.0)
	crash.capture_message("m")
	await frames(3)
	crash.set_enabled(false)
	check(not crash.is_watching(), "it watches")
	push_error("shut")
	await frames(3)
	check_equal(inlet._core.store.keys("report-").size(), 1)
	crash.set_enabled(false, true)
	check_equal(inlet._core.store.keys("report-").size(), 0)
	crash.set_enabled(true)
	check(crash.is_watching(), "it does not watch")


func test_a_sample_and_a_flush() -> void:
	await start({"sample_rate": 0.0, "dedupe": false})
	var id := crash.capture_message("m")
	await reports(0, 0.1)
	check_equal(drops, [[id, "sampled"]])
	crash.close()
	check(crash.init({"database_id": "cdb_123456789012", "dedupe": false}), "init")
	for _i: int in 20:
		crash.capture_message("m")
	await crash.flush(5.0)
	check_equal(server.reports().size(), 20)
	check(server.bodies.size() < 20, "one by one")


## In a `_ready`, before the first frame: an error, then the player is known. It happened to who was there, nobody.
func test_an_error_of_before_the_first_frame_is_of_who_was_there_then() -> void:
	expected_errors = ["shut"]
	prepare()
	push_error("shut")
	crash.capture_message("by hand")
	inlet.set_user_id("alice")
	tree.root.add_child(inlet)
	for report: Dictionary in await reports(2):
		check(not report.has("user"), "it was given to who signed in afterwards: %s" % report.get("user"))


## GD-009: the tests run in an editor run.
func test_an_editor_run_reports_as_any_other() -> void:
	expected_errors = ["shut"]
	await start()
	push_error("shut")
	check_equal(exception((await reports())[0])["type"], "PushedError")
	check_equal(drops, [])


func test_what_was_queued_before_consent_was_withdrawn_loses_its_installation_id() -> void:
	await start(ONCE)
	crash._pacer.paused(100.0)
	var identity := inlet._core.identity
	identity.set_analytics_on(true)
	var installation := identity.installation_id_for(&"crash")
	crash.capture_message("m")
	await frames(3)
	var store := inlet._core.store
	# Another build, with another database, in the same folder.
	store.write("report-%s-1_x-other" % "a".repeat(32), {"envelope": {"installationId": installation}})
	var text := func() -> String:
		var all := ""
		for name: String in DirAccess.get_files_at(FOLDER):
			all += FileAccess.get_file_as_string(FOLDER + name)
		return all
	var before_it: String = text.call()
	check_equal(before_it.count(installation) > 2, true)
	identity.forget()
	store.finish()
	var after_it: String = text.call()
	check_equal(after_it.count(installation), 0)
	crash._pacer.answered()
	crash._rested(crash._client)
	var report := (await reports(1))[0]
	check(report.has("sessionId") and not report.has("installationId"), str(report.keys()))


func test_a_module_that_never_started_forgets_what_earlier_runs_left() -> void:
	inlet = Inlet.new()
	crash = inlet.crash
	inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x"})
	tree.root.add_child(inlet)
	await frames(2)
	inlet._core.store.is_held = false
	inlet._core.store.write("report-%s-1_x-other" % "a".repeat(32), {"envelope": {"eventId": "x", "installationId": "y"}})
	inlet._core.identity.forget()
	check_equal(inlet._core.store.read("report-%s-1_x-other" % "a".repeat(32)), {"envelope": {"eventId": "x"}})


func test_a_crash_ends_its_session_also_when_its_report_does_not_leave() -> void:
	await start({"sample_rate": 0.0})
	var identity := inlet._core.identity
	identity.set_analytics_on(true)
	crash.capture_error("E", "it goes on")
	await frames(3)
	check_equal(identity.pending_flags().size(), 0)
	crash.capture_error("E", "it does not", {"handled": false})
	await frames(3)
	var flags := identity.pending_flags()
	check_equal(flags.size(), 1)
	check_equal(flags[0]["session_id"], identity.peek_session_id())
	check_equal(flags[0]["installation_id"], identity.installation_id_for(&"crash"))
	check_equal(flags[0]["kind"], "exception")
	crash.before_send = func(_envelope: Dictionary) -> Variant: return null
	crash.capture_error("E", "the project says it is none", {"handled": false})
	crash.capture_error("E", "too large", {"handled": false, "context": {"a": "b".repeat(20_000)}})
	await frames(3)
	check_equal(identity.pending_flags().size(), 1)


func test_identity_off_sends_no_id_but_the_user() -> void:
	await start({"identity": false})
	inlet._core.identity.set_analytics_on(true)
	inlet.set_user_id("user_1")
	crash.capture_message("m")
	var report := (await reports(1))[0]
	check(report.has("user") and not report.has("sessionId") and not report.has("installationId"), str(report.keys()))


func test_a_report_of_the_project_and_of_the_run_before() -> void:
	await start(ONCE)
	inlet._core.runs.dead.append({"id": "a".repeat(32), "is_watched": false, "identity": {"session_id": "0193f2a4-7c1e-7abc-8def-0123456789ab"}, "release": {}, "last_seen_at": 5})
	var id := crash.capture_report({"kind": "native", "event_id": "0193F2A4-7C1E-7ABC-8DEF-0123456789AB", "previous_run": true, "native": {"process": "main", "fault": "SIGABRT", "module": "libx"}, "release": {"version": "0.9"}})
	check_equal(id, "0193f2a47c1e7abc8def0123456789ab")
	var report := (await reports(1))[0]
	check_equal(report["sessionId"], "0193f2a4-7c1e-7abc-8def-0123456789ab")
	check_equal(report["release"], {"version": "0.9"})
	check(not report.has("previous_run") and not report.has("previousRun"), "previous_run is no field")
	inlet._core.identity.set_analytics_on(true)
	check_equal(inlet._core.identity.pending_flags()[0]["at"], 5)


func test_from_any_thread() -> void:
	await start(ONCE)
	var thread := Thread.new()
	thread.start(func() -> Array: return [crash.capture_message("m"), crash.capture_error("E", "m")])
	var ids: Array = thread.wait_to_finish()
	await reports(2)
	check_equal(Array(sent), ids)


func test_ids_made_by_four_threads_at_once_are_all_different() -> void:
	var threads: Array[Thread] = []
	for _i: int in 4:
		threads.append(Thread.new())
		threads[-1].start(func() -> Array: return range(5000).map(func(_n: int) -> String: return Inlet.Core.Identity.Text.uuid_v4()))
	var seen := {}
	for thread: Thread in threads:
		for id: String in thread.wait_to_finish():
			seen[id] = true
	check_equal(seen.size(), 20_000)


class FakePage:
	extends "res://addons/inlet/core/page.gd"
	var left: Array[Array] = []
	var answered: Callable

	func _init() -> void:
		pass

	func send_and_leave(path: String, _headers: Dictionary, body: String, with_answered: Callable = Callable()) -> bool:
		left.append([path, body])
		answered = with_answered
		return true


func test_a_page_that_is_hidden_sends_what_waits_within_its_event() -> void:
	await start(ONCE)
	var page := FakePage.new()
	inlet._core.page = page
	var id := crash.capture_message("m")
	crash._page_hidden()
	check_equal(page.left.size(), 1)
	check(str(page.left[0][1]).contains(id), "without waiting for a frame")
	# No answer: it waits. One: it is gone.
	page.answered.call(0)
	check_equal(inlet._core.store.keys("report-").size(), 1)
	page.answered.call(201)
	check_equal(inlet._core.store.keys("report-").size(), 0)
	inlet._core.page = null


func test_a_report_the_server_refused_leaves_no_mark_of_it() -> void:
	await start({"dedupe": {"per_hour": 100}})
	# Words that differ, since numbers do not count in a fingerprint.
	for case: Array in [[401, "front"], [403, "back"], [404, "side"], [400, "trap"]]:
		var status: int = case[0]
		var door: String = case[1]
		server.next = [{"status": status, "body": {"error": {"code": "no"}}}]
		crash.capture_error(door, "shut")
		await until(func() -> bool: return not drops.is_empty() and drops[-1][1] == "refused")
		await frames(10)
		drops.clear()
		# The key was set right: the same error leaves.
		var before := server.bodies.size()
		crash.capture_error(door, "shut")
		check(await until(func() -> bool: return server.bodies.size() > before, 3.0), "%d: %s" % [status, drops])
		await frames(10)


func test_freed_hooks_and_options_that_are_not_there_are_said_once() -> void:
	var console := preload("res://tests/console.gd").new()
	OS.add_logger(console)
	await start()
	var scene := Label.new()
	crash.redaction = scene.set_text
	crash.before_send = scene.set_text
	scene.free()
	crash.capture_error("Door", "shut", {"level": 3})
	crash.capture_message("hi", {"param": 1})
	await frames(5)
	OS.remove_logger(console)
	for text: String in ["crash before_send belongs", "crash redaction belongs", "crash.capture_error has no option level", "crash.capture_message has no option param"]:
		check_equal(Array(console.warnings).filter(func(one: String) -> bool: return one.contains(text)).size(), 1, "%s: %s" % [text, console.warnings])
