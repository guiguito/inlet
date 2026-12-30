extends "res://tests/analytics_case.gd"
## While Inlet is replaced, what stands in front of it answers: a proxy's 404, a sign-in page, a company proxy's 403 or 407.
## None is an answer of Inlet, whose refusals carry `{"error": {"code"}}`: nothing is dropped, nothing fails for good.

const Requests := preload("res://addons/inlet/core/requests.gd")

const PAGES: PackedStringArray = [
	"404 Not Found|text/plain|404 page not found", "403 Forbidden|text/html|<html>sign in</html>", "407 Proxy Authentication Required|text/html|<html></html>",
	"401 Unauthorized|application/json|{\"message\":\"sign in\"}", "200 OK|text/html|<html>sign in</html>", "200 OK|application/json|{}",
]

var web := TCPServer.new()
## What answers everything but the health: `status|type|body`.
var page := PAGES[0]
var heard: PackedStringArray = []
var _is_open := true


func before() -> void:
	super()
	web.listen(0, "127.0.0.1")
	_serve()


func after() -> void:
	_is_open = false
	web.stop()
	await super()


func _serve() -> void:
	while _is_open:
		if web.is_connection_available():
			_answer(web.take_connection())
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
	var path := bytes.get_string_from_ascii().get_slice(" ", 1)
	var parts := page.split("|")
	if path == Requests.HEALTH:
		parts = PackedStringArray(["200 OK", "application/json", '{"capabilities":["crash","analytics","config","feedback"]}'])
	else:
		heard.append(path)
	peer.put_data(("HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s" % [parts[0], parts[1], parts[2].to_utf8_buffer().size(), parts[2]]).to_utf8_buffer())
	peer.disconnect_from_host()


## A run whose requests are real ones, to the server above.
func real() -> void:
	game()
	inlet._core.requests = Requests.new(inlet, "http://127.0.0.1:%d" % web.get_local_port(), "ipk_x")
	inlet._core.health = Inlet.Core.Health.new(inlet._core.clock, inlet._core.requests)


func test_no_module_takes_the_page_of_a_proxy_for_an_answer() -> void:
	for one: String in PAGES:
		page = one
		heard.clear()
		drops.clear()
		clean()
		real()
		var crash := inlet.crash
		crash._can_watch = true
		var lost: Array[String] = []
		crash.dropped.connect(func(id: String, _reason: String, _detail: Variant) -> void: lost.append(id))
		crash.sent.connect(func(id: String, _report: Dictionary, _envelope: Dictionary) -> void: lost.append(id))
		var failed: Array[String] = []
		inlet.config.failed.connect(func(reason: String, _detail: Variant) -> void: failed.append(reason))
		check(crash.init({"database_id": "cdb_123456789012"}), "crash")
		check(analytics.init({"database_id": DATABASE}), "analytics")
		check(inlet.config.init({"database_id": CONFIG, "defaults": {"a": 1}}), "config")
		check(inlet.feedback.init({"database_id": "fdb_123456789012"}), "feedback")
		await enter()
		crash.capture_message("kept")
		analytics.track("kept")
		analytics.flush(5.0)
		var form: Dictionary = await inlet.feedback.get_form()
		var is_asked := func() -> bool: return ["/reports", "/batch", "/fetch", "/form"].all(func(end: String) -> bool: return Array(heard).any(func(path: String) -> bool: return path.ends_with(end)))
		check(await until(is_asked), "%s: not all asked, %s" % [one, heard])
		await frames(10)
		check_equal(lost, [] as Array[String], one)
		check_equal(drops, [] as Array[Array], one)
		check_equal(inlet._core.store.keys("report-").size(), 1, one)
		check(analytics._queue.items.any(func(item: Dictionary) -> bool: return item["event"]["name"] == "kept"), one + ": the event is gone")
		check_equal(inlet.config._is_stopped, false, one)
		check(not failed.is_empty() and failed.all(func(reason: String) -> bool: return reason == "network"), "%s: config said %s" % [one, failed])
		check_equal(Json.text_of(Json.dictionary_of(form, "error"), "code"), "network_unavailable", one)
		check_equal(inlet.feedback._form, {}, one)
		inlet.free()


## A submission that is queued is asked again.
func test_a_submission_is_not_failed_by_the_page_of_a_proxy() -> void:
	for one: String in PAGES:
		page = one
		real()
		check(inlet.feedback.init({"database_id": "fdb_123456789012"}), "feedback")
		await enter()
		var feedback := inlet.feedback
		var entry := feedback.Entry.new()
		var answer: Dictionary = await inlet._core.requests.send(HTTPClient.METHOD_POST, "/v1/feedback-databases/fdb_123456789012/submission-intents/int_1/submit", {}, "{}".to_utf8_buffer(), 5.0)
		entry.key = "submission-x"
		feedback._queue.append(entry)
		feedback._hear(answer, entry)
		check_equal(feedback._queue.size(), 1, one)
		feedback._queue.clear()
		inlet.free()


func test_a_413_is_final_whoever_says_it() -> void:
	real()
	await enter()
	page = "413 Content Too Large|text/html|<html></html>"
	check_equal((await inlet._core.requests.send(HTTPClient.METHOD_POST, "/v1/x", {}, "{}".to_utf8_buffer(), 5.0))["status"], 413)
	page = "429 Too Many Requests|text/html|<html></html>"
	check_equal((await inlet._core.requests.send(HTTPClient.METHOD_POST, "/v1/x", {}, "{}".to_utf8_buffer(), 5.0))["status"], 429)


## GD-034: a page that leaves is told the status alone, so that only a yes lets go: a refusal is heard when it is sent again.
func test_a_keepalive_answer_of_4xx_lets_go_of_nothing() -> void:
	await start({"flush_interval": 100.0})
	await flush()
	await frames(10)
	analytics.track("kept")
	var leaving := Page.new(server)
	inlet._core.page = leaving
	for status: int in [404, 403, 0]:
		analytics._page_hidden()
		leaving.answer(status)
		check_equal(analytics._queue.items.size(), 1, str(status))
	analytics._page_hidden()
	leaving.answer(200)
	check_equal(analytics._queue.items.size(), 0)
	check_equal(drops, [] as Array[Array])
	inlet._core.page = null


class Page:
	extends "res://addons/inlet/core/page.gd"
	var waiting: Array[Callable] = []

	func send_and_leave(_path: String, _headers: Dictionary, _body: String, answered: Callable = Callable()) -> bool:
		waiting.append(answered)
		return true

	func answer(status: int) -> void:
		for one: Callable in waiting:
			one.call(status)
		waiting.clear()
