extends "res://tests/test_case.gd"
## Section 11, Privacy: every request of a game with all five modules, as it is on the wire, has nothing beside what the
## requirements list (tests/allowed.gd). The server is a socket, and what it answers is what the fake ones of each module say.

const Allowed := preload("res://tests/allowed.gd")
const Clock := preload("res://addons/inlet/core/clock.gd")
const FakeFeedback := preload("res://tests/fake_feedback.gd")
const FakeRequests := preload("res://tests/fake_requests.gd")
const FakeServer := preload("res://tests/fake_server.gd")
const FakeSupport := preload("res://tests/fake_support.gd")
const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const FOLDER := "user://inlet-editor/"
const METHODS := {"GET": HTTPClient.METHOD_GET, "POST": HTTPClient.METHOD_POST, "DELETE": HTTPClient.METHOD_DELETE}
## Those of HTTP itself, which the engine writes.
const OF_HTTP: PackedStringArray = ["Host", "Accept", "Connection", "Content-Length"]


class Heard:
	extends RefCounted
	var method := HTTPClient.METHOD_GET
	var path := ""
	var headers := {}
	var body := PackedByteArray()
	var raw := ""


var socket := TCPServer.new()
var heard: Array[Heard] = []
var inlet: Inlet
var crashes := FakeRequests.new()
var numbers := FakeServer.new()
var forms := FakeFeedback.new()
var people := FakeSupport.new(Clock.new())
var _is_open := true


func before() -> void:
	clean()
	socket.listen(0, "127.0.0.1")
	_serve()


func after() -> void:
	inlet.free()
	_is_open = false
	socket.stop()
	await frames(2)
	clean()


func clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


func _serve() -> void:
	while _is_open:
		if socket.is_connection_available():
			_answer(socket.take_connection())
		await tree.process_frame


func _answer(peer: StreamPeerTCP) -> void:
	var bytes := PackedByteArray()
	var one := Heard.new()
	while _is_open:
		peer.poll()
		if peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
			return
		if peer.get_available_bytes() > 0:
			var got: Array = peer.get_data(peer.get_available_bytes())
			var more: PackedByteArray = got[1]
			bytes.append_array(more)
		one.raw = bytes.get_string_from_ascii()
		var end := one.raw.find("\r\n\r\n")
		if end >= 0:
			var lines := one.raw.left(end).split("\r\n")
			for line: String in lines.slice(1):
				one.headers[line.get_slice(":", 0)] = line.substr(line.find(":") + 1).strip_edges()
			one.method = METHODS[lines[0].get_slice(" ", 0)]
			one.path = lines[0].get_slice(" ", 1)
			if bytes.size() >= end + 4 + str(one.headers.get("Content-Length", "0")).to_int():
				one.body = bytes.slice(end + 4)
				break
		await tree.process_frame
	heard.append(one)
	var said := await _said(one)
	var body: Variant = said["body"]
	var is_bytes := body is PackedByteArray
	var answer: PackedByteArray = body if is_bytes else (PackedByteArray() if body == null else Json.write(body).to_utf8_buffer())
	peer.put_data(("HTTP/1.1 %d X\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % [said["status"], "image/webp" if is_bytes else "application/json", answer.size()]).to_utf8_buffer())
	peer.put_data(answer)
	peer.disconnect_from_host()


## As the fake server of that module is asked by a module: without what the transport adds.
func _said(one: Heard) -> Dictionary:
	var headers := {}
	for name: String in one.headers:
		if name.begins_with("Inlet-") or name.begins_with("X-") or (name == "Content-Type" and one.headers[name] != "application/json"):
			headers[name] = one.headers[name]
	if one.path == Inlet.Core.Requests.HEALTH:
		return {"status": 200, "body": {"status": "ok", "capabilities": ["feedback", "crash", "analytics", "config", "support"]}}
	var server: Inlet.Core.Requests = crashes
	if one.path.contains("/support-"):
		server = people
	elif one.path.contains("/feedback-"):
		server = forms
	elif not one.path.contains("/crash-"):
		server = numbers
	return await server.send(one.method, one.path, headers, one.body, 5.0)


static func _png() -> PackedByteArray:
	var image := Image.create_empty(8, 8, false, Image.FORMAT_RGB8)
	image.fill(Color.RED)
	return image.save_png_to_buffer()


func test_every_request_of_the_five_modules_has_what_the_requirements_list_and_nothing_else() -> void:
	numbers.config = {"version": 1, "values": {"a": 1}, "experiments": {"door": "red"}, "live": [], "etag": "e1", "refreshIntervalSeconds": 3600, "warnings": []}
	inlet = Inlet.new()
	inlet.support._is_minimised = func() -> bool: return false
	# On a slow machine what waits is read one report to a frame, and leaves one by one: here two are to leave together.
	inlet.crash._usec_to_read = INF
	check(inlet.setup({"base_url": "http://127.0.0.1:%d" % socket.get_local_port(), "publishable_key": "ipk_x", "version": "1.2.0", "build": "7"}), "setup")
	check(inlet.crash.init({"database_id": "cdb_123456789012", "channel": "beta", "tags": {"level": "3"}, "dedupe": false}), "crash")
	check(inlet.analytics.init({"database_id": "adb_123456789012"}), "analytics")
	check(inlet.config.init({"database_id": "cfg_123456789012", "attributes": {"plan": "pro"}}), "config")
	check(inlet.feedback.init({"database_id": "fdb_123456789012"}), "feedback")
	check(inlet.support.init({"database_id": "sup_123456789012", "attributes": {"plan": "pro"}, "get_user_token": func() -> Variant: return people.token(inlet._core.identity.current_user_id())}), "support")
	tree.root.add_child(inlet)
	inlet.support.changed.connect(func(_snapshot: Dictionary) -> void: pass)
	inlet.set_user_id("player-9")
	check(await inlet.config.ready(), "config")
	check(await inlet.config.refresh(), "config, with what it has")

	inlet.crash.capture_message("one", {"context": {"room": 4}, "fingerprint": ["a"]})
	await until(func() -> bool: return not crashes.bodies.is_empty())
	for name: String in ["two", "three"]:
		inlet.crash.capture_error("DoorError", name)
	inlet.analytics.set_attribution("friend")
	inlet.analytics.set_experiment("door", "red")
	inlet.analytics.track("won", {"params": {"level": 3}, "category": "play"})
	inlet.analytics.screen("shop")

	var made: Dictionary = await inlet.feedback.create_session({"client_context": {"Level": 3}})
	var session: InletFeedbackSession = made["value"]
	session.set_answer("el_door", {"option_id": "op_a"})
	check(session.next(), "the second page")
	var picture: Dictionary = await session.add_screenshot("el_picture", _png())
	check_equal(picture["ok"], true, str(picture))
	var other: Dictionary = await session.add_screenshot("el_picture", _png())
	session.remove_screenshot("el_picture", Json.text_of(Json.dictionary_of(other, "value"), "attachment_id"))
	check_equal((await session.submit())["status"], "accepted")

	var talk := inlet.support.open_conversation("The door stays shut", {"subject": "Third level", "email": "player@example.com", "name": "Zoé"})
	talk.changed.connect(func(_snapshot: Dictionary) -> void: pass)
	check(await until(func() -> bool: return people.conversations.size() == 1), "opened")
	for _i: int in 2:
		talk.add_image(_png())
	check(await until(func() -> bool: return people.uploads.size() == 2), "uploaded")
	var images: Array[Dictionary] = talk.get_snapshot()["images"]
	var is_uploaded := func(image: Dictionary) -> bool: return image["state"] == "uploaded"
	check(await until(func() -> bool:
		var now: Array[Dictionary] = talk.get_snapshot()["images"]
		return now.size() == 2 and now.all(is_uploaded)), "both pictures")
	talk.remove_image(Json.text_of(images[1], "id"))
	talk.send("It worked yesterday")
	check(await until(func() -> bool: return people.stored.size() == 2), "sent")
	var id: String = people.conversations[0]["id"]
	people.reply(id, "Try the key", "answered", [{"id": "sat_a", "name": "a.webp", "type": "image/webp", "bytes": 3, "width": 1, "height": 1, "file": PackedByteArray([1, 2, 3])}])
	people.solve(id)
	inlet.support.refresh()
	check(await until(func() -> bool: return talk.get_snapshot()["can_rate"] == true, 15.0), str(talk.get_snapshot()))
	check(await until(func() -> bool: return str(talk.get_snapshot()["entries"]).contains("sat_a")), "the reply is not read")
	check_equal((await talk.load_image("sat_a"))["ok"], true)
	talk.mark_read()
	check_equal((await talk.rate("yes", "Thanks"))["ok"], true)
	await inlet.flush(10.0)

	var machine: PackedStringArray = []
	for name: String in ["USER", "USERNAME", "HOME", "HOSTNAME", "COMPUTERNAME"]:
		# A name of three letters is found in any text.
		if OS.get_environment(name).length() > 4:
			machine.append(OS.get_environment(name))
	machine.append(OS.get_model_name())
	machine.append(ProjectSettings.globalize_path("res://"))
	var asked: Dictionary[String, bool] = {}
	for one: Heard in heard:
		var headers := one.headers.duplicate()
		for name: String in OF_HTTP:
			headers.erase(name)
		check_equal(Allowed.wrong(one.method, one.path, headers, one.body), "")
		check(one.path == Inlet.Core.Requests.HEALTH or str(one.headers.get("Authorization")) == "Bearer ipk_x", one.path)
		check(str(one.headers["User-Agent"]).begins_with("inlet-godot/"), str(one.headers))
		for text: String in machine:
			check(text == "GenericDevice" or not one.raw.contains(text), "%s says %s" % [one.path, text])
		asked[Allowed.route_of(one.method, one.path)] = true
	# Nothing is in the list that was not looked at.
	for route: Array in Allowed._routes():
		check(asked.has(str(route[0]) + str(route[1])), "never asked: %s" % [route[1]])


func test_the_list_refuses_what_is_not_in_it() -> void:
	inlet = Inlet.new()
	var post := HTTPClient.METHOD_POST
	var event := {"eventId": "e", "params": {"deep": {"er": 1}}, "os": {"name": "macOS"}}
	var path := "/v1/analytics-databases/adb_1/batch"
	var refused := func(what: Dictionary, headers: Dictionary = {}, to: String = path) -> String:
		return Allowed.wrong(post, to, headers, Json.write(what).to_utf8_buffer())
	check_equal(refused.call({"sentAt": "x", "events": [event]}), "")
	check_equal(refused.call({"events": [event, event.merged({"device": {"model": "Mac"}})]}), path + " has the field events[].device.model")
	check_equal(refused.call({"events": [{"os": {"name": "macOS", "arch": "arm64"}}]}), path + " has the field events[].os.arch")
	check_equal(refused.call({}, {"Cookie": "a"}), path + " has the header Cookie")
	check_equal(refused.call({}, {"Inlet-Participant": "a"}), path + " has the header Inlet-Participant")
	check_equal(refused.call({}, {}, path + "?who=me"), "no request may go to %s?who=me" % path)
	var upload := Inlet.Core.Requests.multipart({"questionId": "q", "device": "Mac"}, {"name": "file", "filename": "x.png", "media_type": "image/png", "bytes": _png()})
	var body: PackedByteArray = upload["body"]
	var headers: Dictionary = upload["headers"]
	check(Allowed.wrong(post, "/v1/feedback-databases/f/submission-intents/i/attachments", headers, body).contains('name="device"'), "a part")
