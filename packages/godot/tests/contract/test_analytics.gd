extends "res://tests/test_case.gd"
## The analytics module against a real Inlet: a session and its events are read back from the server.

const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const FOLDER := "user://inlet-editor/"

var url := OS.get_environment("INLET_TEST_URL")
var inlet: Inlet
var analytics: InletAnalytics
var secret: Inlet.Core.Requests
var database := ""
var drops: Array[Array] = []


func before() -> void:
	clean()
	inlet = Inlet.new()
	analytics = inlet.analytics
	inlet.setup({"base_url": url, "publishable_key": OS.get_environment("INLET_TEST_PUBLISHABLE"), "version": "1.0.0", "send_from_editor": true})
	analytics.dropped.connect(func(_id: String, reason: String, detail: Variant) -> void: drops.append([reason, detail]))
	tree.root.add_child(inlet)
	secret = Inlet.Core.Requests.new(inlet, url, OS.get_environment("INLET_TEST_SECRET"))
	var made := await _ask(HTTPClient.METHOD_POST, "/v1/projects/%s/analytics-databases" % OS.get_environment("INLET_TEST_PROJECT"), {"name": "Godot %d" % randi(), "timezone": "UTC"})
	database = Json.text_of(made, "id")
	check(database.begins_with("adb_"), str(made))


func after() -> void:
	await tree.process_frame
	secret.close()
	inlet.free()
	clean()


func clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


func _ask(method: HTTPClient.Method, path: String, body: Dictionary = {}) -> Dictionary:
	var answer := await secret.send(method, path, {}, PackedByteArray() if body.is_empty() else Json.write(body).to_utf8_buffer(), 20.0)
	return answer["body"] if answer["body"] is Dictionary else {}


## A database that was just made may answer that it is not ready, with the time to wait: it is waited out.
func _flush() -> void:
	for _try: int in 10:
		await analytics.flush(20.0)
		if analytics._queue.items.is_empty():
			break
		await tree.create_timer(analytics._pacer.seconds_left() + 0.2).timeout
	check_equal(analytics._queue.items.size(), 0, "something still waits")


func _stored(installation: String) -> Array:
	var answer := await _ask(HTTPClient.METHOD_GET, "/v1/analytics-databases/%s/profiles/installations/%s/events" % [database, installation])
	for name: String in answer:
		if answer[name] is Array:
			return answer[name]
	return []


func test_a_session_and_its_events_are_stored_as_they_were_tracked() -> void:
	check(analytics.init({"database_id": database, "experiments": {"door": "a"}, "attribution": "ad"}), "init")
	await frames(3)
	inlet.set_user_id("player_1")
	analytics.track("level_done", {"category": "game", "params": {"level": 3, "time": 41.5, "won": true, "door": &"red", "note": "é😀".repeat(200)}})
	analytics.screen("menu")
	inlet._core.identity.flag_crash({"session_id": analytics.get_session_id(), "installation_id": analytics.get_installation_id(), "app_version": "0.9", "kind": "unclean-exit", "at": inlet._core.clock.now() - 1000})
	await _flush()
	check_equal(drops, [] as Array[Array], "the server refused something")
	var installation := analytics.get_installation_id()
	var stored: Array = []
	for _try: int in 20:
		stored = await _stored(installation)
		if stored.size() >= 6:
			break
		await tree.create_timer(0.5).timeout
	var found := {}
	for one: Dictionary in stored:
		found[one["name"]] = one
	for name: String in ["app_installed", "app_started", "level_done", "screen_viewed", "session_crashed"]:
		check(found.has(name), name + " is not stored: " + str(found.keys()))
	if found.has("level_done"):
		var text := Json.write(found["level_done"])
		check(text.contains('"level":"3"') and text.contains("41.5") and text.contains("player_1") and text.contains("door"), text)
		check(text.contains('"runtime":"godot"') and text.contains('"attribution":"ad"'), text)
	var profile := await _ask(HTTPClient.METHOD_GET, "/v1/analytics-databases/%s/profiles/installations/%s" % [database, installation])
	check(Json.write(profile).contains(installation), str(profile))
	var overview := await _ask(HTTPClient.METHOD_GET, "/v1/analytics-databases/%s/overview" % database)
	check(not overview.is_empty() and not overview.has("error"), str(overview))


func test_what_the_server_refuses_is_said_and_not_sent_again() -> void:
	check(analytics.init({"database_id": database}), "init")
	await frames(3)
	analytics.track("old", {"timestamp": 0.0})
	await _flush()
	check_equal(drops.size(), 1, str(drops))
	var detail: Dictionary = drops[0][1] if not drops.is_empty() else {}
	check_equal([detail.get("code")], ["event_too_old"], str(drops))


func test_two_hundred_events_leave_in_batches() -> void:
	check(analytics.init({"database_id": database}), "init")
	await frames(3)
	for number: int in 200:
		analytics.track("e%d" % (number % 10), {"params": {"number": number}})
	await _flush()
	check_equal(drops, [] as Array[Array])
