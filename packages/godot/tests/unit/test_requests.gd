extends "res://tests/test_case.gd"
## What is on the wire, read by a server that says what a test tells it to.

const Core := preload("res://addons/inlet/core/core.gd")
const Health := preload("res://addons/inlet/core/health.gd")
const FakeClock := preload("res://tests/fake_clock.gd")
const Requests := preload("res://addons/inlet/core/requests.gd")

var server := TCPServer.new()
var node := Node.new()
var requests: Requests
var heard: Array[PackedByteArray] = []
var answers: PackedStringArray = []
var warned: PackedStringArray = []
var answered := 0
var _is_open := true


func before() -> void:
	server.listen(0, "127.0.0.1")
	node.process_mode = Node.PROCESS_MODE_ALWAYS
	tree.root.add_child(node)
	requests = Requests.new(node, "http://127.0.0.1:%d" % server.get_local_port(), "ipk_test")
	requests.warned.connect(func(message: String) -> void: warned.append(message))
	_serve()


func after() -> void:
	_is_open = false
	tree.paused = false
	Engine.time_scale = 1.0
	server.stop()
	requests.close()
	node.free()


func _serve() -> void:
	while _is_open:
		if server.is_connection_available():
			_answer(server.take_connection())
		await tree.process_frame


func _answer(peer: StreamPeerTCP) -> void:
	var bytes := PackedByteArray()
	while _is_open:
		peer.poll()
		if peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
			return
		if peer.get_available_bytes() > 0:
			var got: Array = peer.get_data(peer.get_available_bytes())
			var more: PackedByteArray = got[1]
			bytes.append_array(more)
		var text := bytes.get_string_from_ascii()
		var end := text.find("\r\n\r\n")
		if end >= 0:
			var length := 0
			for line: String in text.left(end).split("\r\n"):
				if line.to_lower().begins_with("content-length:"):
					length = line.get_slice(":", 1).to_int()
			if bytes.size() >= end + 4 + length:
				break
		await tree.process_frame
	heard.append(bytes)
	var answer := answers[mini(heard.size() - 1, answers.size() - 1)] if not answers.is_empty() else ""
	if answer != "":
		peer.put_data(answer.to_utf8_buffer())
		answered += 1
		peer.disconnect_from_host()
	else:
		while _is_open:
			await tree.process_frame


static func _json(status: String, body: String, more: String = "") -> String:
	return "HTTP/1.1 %s\r\nContent-Type: application/json; charset=utf-8\r\n%sContent-Length: %d\r\nConnection: close\r\n\r\n%s" % [status, more, body.to_utf8_buffer().size(), body]


func _headers(of: int) -> Dictionary:
	var found := {}
	for line: String in heard[of].get_string_from_ascii().get_slice("\r\n\r\n", 0).split("\r\n").slice(1):
		found[line.get_slice(":", 0).to_lower()] = line.substr(line.find(":") + 1).strip_edges()
	return found


func test_no_header_but_ours_and_those_of_http() -> void:
	answers = [_json("200 OK", '{"a":1}')]
	var answer := await requests.send(HTTPClient.METHOD_POST, "/v1/x", {"Inlet-Participant": "p\r\nEvil: 1"}, "{}".to_utf8_buffer(), 5.0)
	check_equal(answer["body"], {"a": 1})
	var headers := _headers(0)
	check_equal(headers["authorization"], "Bearer ipk_test")
	check_equal(headers["user-agent"], "inlet-godot/0.1.0")
	check_equal(headers["content-type"], "application/json")
	for name: String in headers:
		check(name in ["host", "accept", "connection", "content-length", "accept-encoding", "authorization", "user-agent", "content-type", "inlet-participant"], name)
	check_equal(headers["inlet-participant"], "pEvil: 1")
	await requests.send(HTTPClient.METHOD_GET, Requests.HEALTH, {}, PackedByteArray(), 5.0)
	check(not _headers(1).has("authorization") and not _headers(1).has("content-type"), "the health route needs no key")


func test_a_time_limit_holds_also_while_the_game_is_paused_and_time_stands_still() -> void:
	tree.paused = true
	Engine.time_scale = 0.0
	var begin := Time.get_ticks_msec()
	var answer := await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 0.4)
	check_equal([answer["status"], answer["reason"]], [0, "timeout"])
	check(Time.get_ticks_msec() - begin < 1500, "in time")
	answers = [_json("200 OK", "[]")]
	answer = await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	check_equal(answer["body"], [])


func test_a_redirect_is_not_followed_and_is_named() -> void:
	answers = ["HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:%d/second\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" % server.get_local_port()]
	var answer := await requests.send(HTTPClient.METHOD_POST, "/v1/x", {}, "{}".to_utf8_buffer(), 5.0)
	check_equal([answer["status"], answer["reason"]], [0, "network"])
	await frames(5)
	check_equal(heard.size(), 1)
	check(warned.size() == 1 and warned[0].contains("127.0.0.1") and warned[0].contains("redirect"), str(warned))


func test_a_wait_and_an_answer_that_is_not_inlets() -> void:
	answers = [_json("429 Too Many Requests", '{"error":{"code":"rate_limited"}}', "Retry-After: 30\r\n"), "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/html\r\nContent-Length: 4\r\nConnection: close\r\n\r\noops", _json("200 OK", "{oops")]
	var answer := await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	check_equal([answer["status"], answer["retry_after"]], [429, 30.0])
	answer = await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	check_equal([answer["status"], answer["body"]], [502, "oops".to_utf8_buffer()])
	answer = await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	check_equal([answer["status"], answer["body"]], [200, null])


func test_an_answer_that_breaks_off_is_none() -> void:
	for cut: String in ["HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n[1]", "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n[1]\r\n", "HTTP/1.1 200"]:
		answers = [cut]
		heard.clear()
		var answer := await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
		check_equal([answer["status"], answer["reason"]], [0, "network"], cut)
	answers = ["HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n[1]\r\n0\r\n\r\n"]
	heard.clear()
	check_equal((await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0))["body"], [1])
	answers = ["HTTP/1.1 204 No Content\r\n\r\n"]
	heard.clear()
	check_equal((await requests.send(HTTPClient.METHOD_DELETE, "/v1/x", {}, PackedByteArray(), 5.0))["status"], 204)


## What only the project can put right, and what a player's device without a network must not repeat.
func test_a_refused_key_and_a_database_that_is_not_there_are_named() -> void:
	answers = [
		_json("401 Unauthorized", '{"error":{"code":"invalid_api_key"}}'), _json("401 Unauthorized", '{"error":{"code":"participant_invalid"}}'), _json("403 Forbidden", '{"error":{"code":"participant_blocked"}}'),
		_json("404 Not Found", '{"error":{"code":"crash_database_not_found"}}'), _json("404 Not Found", '{"error":{"code":"form_not_published"}}'), _json("403 Forbidden", '{"error":{"code":"insufficient_scope"}}'),
	]
	for _i: int in answers.size():
		await requests.send(HTTPClient.METHOD_POST, "/v1/crash-databases/cdb_1234/reports", {}, "{}".to_utf8_buffer(), 5.0)
	check_equal(warned, PackedStringArray([
		"the server refused this key (invalid_api_key). Check publishable_key.", "the server has no crash database cdb_1234 for this key. Check crash/database_id.",
		"the server refused this key (insufficient_scope). Check publishable_key.",
	]))


func test_an_address_that_never_answered_is_named_and_one_that_did_is_not() -> void:
	server.stop()
	for _i: int in 3:
		await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	# Each text is once in the console: `Core.warn`.
	check(warned.size() > 0 and warned[0].begins_with("no answer from http://127.0.0.1:") and warned[0].ends_with(". Check base_url."), str(warned))
	warned.clear()
	server.listen(0, "127.0.0.1")
	_is_open = false
	await frames(2)
	_is_open = true
	_serve()
	var other := Requests.new(node, "http://127.0.0.1:%d" % server.get_local_port(), "ipk_test")
	other.warned.connect(func(message: String) -> void: warned.append(message))
	answers = [_json("500 Internal Server Error", "{}"), ""]
	await other.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	check_equal((await other.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 0.2))["reason"], "timeout")
	check_equal(warned, PackedStringArray(), "the network went later")
	other.close()
	# Nor what the end of the game let go.
	var last := Requests.new(node, "http://127.0.0.1:%d" % server.get_local_port(), "ipk_test")
	last.warned.connect(func(message: String) -> void: warned.append(message))
	var ask := func() -> void: await last.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	ask.call()
	last.close()
	check_equal(warned, PackedStringArray())


func test_nobody_there_and_a_node_that_left_are_no_network() -> void:
	server.stop()
	var answer := await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	check_equal([answer["status"], answer["reason"]], [0, "network"])
	tree.root.remove_child(node)
	answer = await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0)
	check_equal(answer["reason"], "network")
	tree.root.add_child(node)


## The one of the engine would hold the game here until the server speaks.
func test_leaving_does_not_wait_for_an_answer() -> void:
	var ended := []
	var ask := func() -> void:
		ended.append((await requests.send(HTTPClient.METHOD_POST, "/v1/x", {}, "x".repeat(20_000_000).to_utf8_buffer(), 30.0))["reason"])
		ended.append((await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 30.0))["reason"])
	ask.call()
	await tree.create_timer(0.2).timeout
	var begin := Time.get_ticks_msec()
	requests.close()
	check(Time.get_ticks_msec() - begin < 100, "%d ms" % (Time.get_ticks_msec() - begin))
	# Whoever awaited it goes on, and what they ask then goes nowhere.
	check_equal(ended, ["network", "network"])


func test_a_large_body_and_a_large_answer_arrive_whole() -> void:
	var large := "é".repeat(1_000_000)
	answers = [_json("200 OK", '{"text":"%s"}' % large)]
	var answer := await requests.send(HTTPClient.METHOD_POST, "/v1/x", {}, large.to_utf8_buffer(), 20.0)
	check_equal(answer["body"] == {"text": large}, true)
	check_equal(heard[0].size(), heard[0].get_string_from_ascii().find("\r\n\r\n") + 4 + 2_000_000)


func test_a_certificate_nobody_vouches_for_is_refused() -> void:
	expected_errors = ["TLS handshake error"]
	var crypto := Crypto.new()
	var key := crypto.generate_rsa(2048)
	var certificate := crypto.generate_self_signed_certificate(key, "CN=127.0.0.1,O=Nobody,C=FR")
	var safe := Requests.new(node, "https://127.0.0.1:%d" % server.get_local_port(), "ipk_test")
	_is_open = false
	await frames(2)
	var asked: Array[Dictionary] = []
	var ask := func() -> void: asked.append(await safe.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 5.0))
	ask.call()
	check(await until(func() -> bool: return server.is_connection_available()), "it came")
	var peer := StreamPeerTLS.new()
	peer.accept_stream(server.take_connection(), TLSOptions.server(key, certificate))
	check(await until(func() -> bool:
		if peer.get_status() == StreamPeerTLS.STATUS_HANDSHAKING or peer.get_status() == StreamPeerTLS.STATUS_CONNECTED:
			peer.poll()
		if peer.get_status() == StreamPeerTLS.STATUS_CONNECTED and peer.get_available_bytes() > 0:
			failures.append("it sent its key to a stranger")
		return not asked.is_empty()), "ended")
	check_equal(asked[0]["reason"], "network")
	safe.close()


## 512 KB, as large as the answer of a config database may be.
func test_a_large_answer_is_read_without_holding_a_frame() -> void:
	var values := {}
	for number: int in 6_000:
		values["parameter_%d" % number] = {"n": number, "x": "some text", "list": [1, 2.5, 3]}
	answers = [_json("200 OK", JSON.stringify(values))]
	var longest: Array[int] = [0, Time.get_ticks_usec(), 0]
	var watch := func() -> void:
		# From the frame after the one in which the server of this test wrote.
		if longest[2] > 0:
			longest[0] = maxi(longest[0], Time.get_ticks_usec() - longest[1])
		longest[2] = answered
		longest[1] = Time.get_ticks_usec()
	tree.process_frame.connect(watch)
	var begin := Time.get_ticks_usec()
	Requests._read(["Content-Type: application/json"], JSON.stringify(values).to_utf8_buffer())
	var alone := Time.get_ticks_usec() - begin
	var answer := await requests.send(HTTPClient.METHOD_GET, "/v1/x", {}, PackedByteArray(), 10.0)
	watch.call()
	tree.process_frame.disconnect(watch)
	check_equal(answer["body"] == Requests.Json.read(JSON.stringify(values)), true)
	check(longest[0] < alone * 0.6, "a frame of %d us, and reading alone takes %d" % [longest[0], alone])


func test_health_is_asked_once_for_all_and_again_after_ten_minutes() -> void:
	answers = [_json("200 OK", '{"status":"ok","capabilities":["config",5]}'), _json("200 OK", '{"capabilities":["config","analytics"]}')]
	var clock := FakeClock.new()
	var health := Health.new(clock, requests)
	var said: PackedStringArray = []
	health.said.connect(func(message: String) -> void: said.append(message))
	var both: Array[bool] = []
	var ask := func() -> void: both.append(await health.lists("config"))
	ask.call()
	ask.call()
	check(await until(func() -> bool: return both.size() == 2), "answered")
	check_equal(both, [true, true] as Array[bool])
	check_equal(await health.lists("analytics"), false)
	check_equal(await health.lists("analytics"), false)
	check_equal(heard.size(), 1)
	check_equal(said.size(), 1)
	clock.pass_time(601.0)
	check_equal(await health.lists("analytics"), true)
	check_equal(heard.size(), 2)


func test_health_that_cannot_be_asked_waits_longer_each_time() -> void:
	answers = [_json("500 Internal Server Error", "{}")]
	var clock := FakeClock.new()
	var health := Health.new(clock, requests)
	for _i: int in 3:
		check_equal(await health.lists("config"), false)
	check_equal(heard.size(), 1)
	clock.pass_time(1.0)
	await health.lists("config")
	check_equal(heard.size(), 2)


func test_what_is_awaited_ends_with_its_time() -> void:
	var core := Core.new(node)
	var slow := func() -> int:
		await core.wait(0.3)
		return 5
	check_equal(await core.within(0.05, slow), null)
	check_equal(await core.within(2.0, slow), 5)
	check_equal(await core.within(2.0, func() -> int: return 6), 6)


func test_waiting_before_the_autoload_is_in_the_tree() -> void:
	var early := Node.new()
	var core := Core.new(early)
	var came: PackedStringArray = []
	core.after(0.01, func() -> void: came.append("after"))
	core.after(0.01, func() -> void: came.append("after"))
	var wait := func() -> void:
		await core.wait(0.01)
		came.append("wait")
	wait.call()
	await frames(3)
	check_equal(came.size(), 0)
	tree.root.add_child(early)
	check(await until(func() -> bool: return came.size() == 3), str(came))
	early.free()


func test_what_is_said_from_other_threads() -> void:
	var core := Core.new(node)
	var threads_of: Array[int] = []
	core.debug_message.connect(func(_message: String, _detail: Variant) -> void: threads_of.append(OS.get_thread_caller_id()))
	var threads: Array[Thread] = []
	for _i: int in 4:
		threads.append(Thread.new())
		threads[-1].start(func() -> void:
			for number: int in 90:
				core._is_new("message %d" % number)
			core.say("from a thread"))
	for thread: Thread in threads:
		thread.wait_to_finish()
	await frames(2)
	check_equal(threads_of, [OS.get_main_thread_id(), OS.get_main_thread_id(), OS.get_main_thread_id(), OS.get_main_thread_id()] as Array[int])
	check_equal(core._told.size(), 90)
