extends RefCounted
## One request at a time or several, each on a thread of its own outside the web (GD-030), none redirected (GD-031).

const Context := preload("context.gd")
const Json := preload("json.gd")
const Quiet := preload("quiet.gd")
const Text := preload("text.gd")

const HEALTH := "/v1/health"
## Seconds, as in the other modules of `inlet-sdk`.
const TIMEOUT := 20.0
## What the server says of a key, and not of who writes to Customer Support.
const OF_THE_KEY: PackedStringArray = ["invalid_api_key", "revoked_api_key", "unauthenticated", "forbidden", "insufficient_scope"]
const OF_A_DATABASE := "_database_not_found"
## No answer of Inlet is longer; the largest is an image of a conversation.
const LONGEST_ANSWER := 32 * 1024 * 1024
## Between two looks of a thread that waits.
const REST_MS := 5

## A sentence for the console: what the project must change.
signal warned(message: String)

var _node: Node
var _base_url: String
var _key: String
var _threads: Dictionary[Thread, Exchange] = {}
var _open: Array[Exchange] = []
var _is_closed := false
var _was_ever_answered := false


## `node` is in the tree, and goes on while the game is paused.
func _init(node: Node, base_url: String, publishable_key: String) -> void:
	_node = node
	_base_url = base_url
	_key = publishable_key


## What waits for an answer or for the end of its time, whichever is first.
class Exchange:
	extends RefCounted
	signal ended()
	var is_over := false
	var result := HTTPRequest.RESULT_CONNECTION_ERROR
	var status := 0
	var headers: PackedStringArray = []
	# What it says, read: see `_read`.
	var body: Variant = null

	func answered(with_result: int, code: int, with_headers: PackedStringArray, with_body: Variant) -> void:
		if is_over:
			return
		result = with_result as HTTPRequest.Result
		status = code
		headers = with_headers
		body = with_body
		is_over = true
		ended.emit()

	func ran_out() -> void:
		answered(HTTPRequest.RESULT_TIMEOUT, 0, PackedStringArray(), null)


## Coroutine that always ends, within `seconds`: `{status, reason, retry_after, body, headers}`. Status 0 has the reason
## `network` or `timeout`; any other is what a server said, or something in front of it. `body` is what the JSON says, null when it
## says nothing, and the bytes of an answer of another type. `retry_after` is 0 without one.
##
## The key and the content type of a body are added here. On the web a page may send no other headers than those two and the
## three proofs `X-Inlet-Intent-Token`, `Inlet-Participant` and `Inlet-User-Token` (Foundations FD-015).
func send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, seconds: float) -> Dictionary:
	if _is_closed or not is_instance_valid(_node) or not _node.is_inside_tree():
		return _nothing("network")
	var exchange := Exchange.new()
	_open.append(exchange)
	# Neither a paused game nor a time scale of 0 holds it.
	_node.get_tree().create_timer(maxf(seconds, 0.001), true, false, true).timeout.connect(exchange.ran_out)
	var lines := _lines(path, headers, body)
	if OS.has_feature("web"):
		_send_by_the_browser(exchange, method, path, lines, body)
	else:
		_send_on_a_thread(exchange, method, path, lines, body)
	if not exchange.is_over:
		await exchange.ended
	_open.erase(exchange)
	if exchange.status != 0:
		_was_ever_answered = true
	elif not _was_ever_answered and not _is_closed:
		# Once a run, and never after an answer: a wrong address is known at once, and a player without a network has one line.
		warned.emit("no answer from %s. Check base_url." % _base_url)
	if exchange.result == HTTPRequest.RESULT_TIMEOUT:
		return _nothing("timeout")
	if exchange.status >= 300 and exchange.status < 400:
		warned.emit("%s answers with a redirect, which is not followed. Give the final address as the base URL." % _base_url)
		return _nothing("network")
	if exchange.result != HTTPRequest.RESULT_SUCCESS or exchange.status == 0:
		return _nothing("network")
	# A refusal of Inlet's carries `{"error": {"code"}}`. A 4xx without is of what stands in front, as a proxy while the server
	# is replaced: no answer, and asked again. But a 413, final whoever says it, and a 429, which says to wait.
	if exchange.status >= 400 and exchange.status < 500 and exchange.status not in [413, 429] and _code_of(exchange.body) == "":
		return _nothing("network")
	_tell_of_a_refusal(path, exchange)
	return {
		"status": exchange.status, "reason": "", "retry_after": maxf(_header(exchange.headers, "retry-after").to_float(), 0.0),
		"body": exchange.body, "headers": exchange.headers,
	}


## What only the project can put right.
func _tell_of_a_refusal(path: String, exchange: Exchange) -> void:
	if exchange.status not in [401, 403, 404]:
		return
	var code := _code_of(exchange.body)
	if OF_THE_KEY.has(code):
		warned.emit("the server refused this key (%s). Check publishable_key." % code)
	elif code.ends_with(OF_A_DATABASE):
		var module := code.trim_suffix(OF_A_DATABASE)
		warned.emit("the server has no %s database %s for this key. Check %s/database_id." % [module, path.get_slice("/", 3), module])


static func _code_of(body: Variant) -> String:
	if not body is Dictionary:
		return ""
	var said: Dictionary = body
	return Json.text_of(Json.dictionary_of(said, "error"), "code")


func _send_by_the_browser(exchange: Exchange, method: HTTPClient.Method, path: String, lines: PackedStringArray, body: PackedByteArray) -> void:
	var http := HTTPRequest.new()
	http.accept_gzip = false
	http.body_size_limit = LONGEST_ANSWER
	_node.add_child(http)
	# Deferred: whoever awaits may free the node, which must not be saying so at that moment.
	http.request_completed.connect(_browser_came_back.bind(exchange), CONNECT_DEFERRED)
	exchange.ended.connect(http.queue_free)
	if http.request_raw(_base_url + path, lines, method, body) != OK:
		exchange.answered.call_deferred(HTTPRequest.RESULT_REQUEST_FAILED, 0, PackedStringArray(), null)


func _browser_came_back(result: int, status: int, headers: PackedStringArray, body: PackedByteArray, exchange: Exchange) -> void:
	exchange.answered(result, status, headers, _read(headers, body))


# --- Outside the web: the engine's lower client, on a thread ---
#
# Not `HTTPRequest` with `use_threads`. Its thread turns without a rest while it waits for the answer, which takes a processor,
# and whoever ends it before the answer waits for that: at its own time limit, or when the game is left, the game stood still
# until the server spoke (4.5 to 4.8).


func _send_on_a_thread(exchange: Exchange, method: HTTPClient.Method, path: String, lines: PackedStringArray, body: PackedByteArray) -> void:
	var thread := Thread.new()
	_threads[thread] = exchange
	if thread.start(_run.bind(thread, exchange, _base_url, method, path, lines, body)) != OK:
		_threads.erase(thread)
		exchange.answered.call_deferred(HTTPRequest.RESULT_REQUEST_FAILED, 0, PackedStringArray(), null)


func _run(thread: Thread, exchange: Exchange, base_url: String, method: HTTPClient.Method, path: String, lines: PackedStringArray, body: PackedByteArray) -> void:
	# What the engine says here, of a certificate or of a server that left, is no error of the game (GD-045).
	Quiet.begin()
	var client := HTTPClient.new()
	var is_answered := _ask(client, exchange, base_url, method, path, lines, body)
	var answer := PackedByteArray()
	# Read now: the client forgets them when the server closes the connection behind a body without a length.
	var status := client.get_response_code()
	var headers := client.get_response_headers()
	var length := client.get_response_body_length()
	var is_chunked := client.is_response_chunked()
	while is_answered and client.get_status() == HTTPClient.STATUS_BODY and answer.size() != length and not exchange.is_over:
		client.poll()
		if client.get_status() != HTTPClient.STATUS_BODY:
			break
		var chunk := client.read_response_body_chunk()
		answer.append_array(chunk)
		if answer.size() > LONGEST_ANSWER:
			is_answered = false
		elif chunk.is_empty():
			OS.delay_msec(REST_MS)
	# A body that broke off is no answer. One that says no length ends as its connection does.
	if (length >= 0 and answer.size() != length) or (is_chunked and client.get_status() != HTTPClient.STATUS_CONNECTED):
		is_answered = false
	var result := HTTPRequest.RESULT_SUCCESS if is_answered else HTTPRequest.RESULT_CONNECTION_ERROR
	client.close()
	# Read here: a large answer would take the game several frames' time.
	var read: Variant = _read(headers, answer) if is_answered else null
	Quiet.end()
	_came_back.call_deferred(thread, result, status if is_answered else 0, headers, read)


## Whether an answer has begun. (`has_response` says no to one without headers.)
static func _ask(client: HTTPClient, exchange: Exchange, base_url: String, method: HTTPClient.Method, path: String, lines: PackedStringArray, body: PackedByteArray) -> bool:
	var is_safe := base_url.begins_with("https://")
	var address := base_url.get_slice("://", 1)
	var server := address.get_slice("/", 0)
	var colon := server.rfind(":")
	var has_port := colon > server.rfind("]")
	var host := (server.left(colon) if has_port else server).trim_prefix("[").trim_suffix("]")
	var port := server.substr(colon + 1).to_int() if has_port else (443 if is_safe else 80)
	if client.connect_to_host(host, port, TLSOptions.client() if is_safe else null) != OK:
		return false
	while client.get_status() in [HTTPClient.STATUS_RESOLVING, HTTPClient.STATUS_CONNECTING]:
		if exchange.is_over:
			return false
		client.poll()
		OS.delay_msec(REST_MS)
	if client.get_status() != HTTPClient.STATUS_CONNECTED:
		return false
	if client.request_raw(method, address.substr(server.length()) + path, lines, body) != OK:
		return false
	while client.get_status() == HTTPClient.STATUS_REQUESTING and not exchange.is_over:
		client.poll()
		OS.delay_msec(REST_MS)
	return client.get_response_code() != 0 and not exchange.is_over


func _came_back(thread: Thread, result: HTTPRequest.Result, status: int, headers: PackedStringArray, body: Variant) -> void:
	# `close` was first.
	if not _threads.has(thread):
		return
	var exchange := _threads[thread]
	_threads.erase(thread)
	thread.wait_to_finish()
	exchange.answered(result, status, headers, body)


## The game ends: what is on its way is let go, within some milliseconds, and whoever awaits an answer is told `network`.
func close() -> void:
	_is_closed = true
	var awaited := _open.filter(func(exchange: Exchange) -> bool: return not exchange.is_over)
	for exchange: Exchange in awaited:
		exchange.is_over = true
	for thread: Thread in _threads:
		thread.wait_to_finish()
	_threads.clear()
	for exchange: Exchange in awaited:
		exchange.is_over = false
		exchange.answered(HTTPRequest.RESULT_CONNECTION_ERROR, 0, PackedStringArray(), null)


static func _nothing(reason: String) -> Dictionary:
	return {"status": 0, "reason": reason, "retry_after": 0.0, "body": null, "headers": PackedStringArray()}


## What `send` adds, for page.gd, which sends by the browser itself.
func headers_for(path: String, more: Dictionary, has_body: bool) -> Dictionary:
	var headers := {}
	if path != HEALTH:
		headers["Authorization"] = "Bearer " + _key
	if has_body:
		headers["Content-Type"] = "application/json"
	headers.merge(more, true)
	return headers


func url(path: String) -> String:
	return _base_url + path


func _lines(path: String, more: Dictionary, body: PackedByteArray) -> PackedStringArray:
	var headers := headers_for(path, more, not body.is_empty())
	if not OS.has_feature("web"):
		# In place of the one by which Godot tells its build and the system.
		headers["User-Agent"] = Context.NAME + "/" + Context.VERSION
	var lines: PackedStringArray = []
	for name: String in headers:
		lines.append("%s: %s" % [name, str(headers[name]).strip_escapes()])
	return lines


static func _header(headers: PackedStringArray, name: String) -> String:
	for line: String in headers:
		if line.get_slice(":", 0).strip_edges().to_lower() == name:
			return line.substr(line.find(":") + 1).strip_edges()
	return ""


static func _read(headers: PackedStringArray, body: PackedByteArray) -> Variant:
	if body.is_empty():
		return null
	return Json.read(Text.utf8(body)) if _header(headers, "content-type").to_lower().contains("json") else body


## A form of fields and one file `{name, filename, media_type, bytes}`: `{headers, body}`, both for `send`.
static func multipart(fields: Dictionary, file: Dictionary) -> Dictionary:
	var boundary := "inlet-" + Text.uuid_v4()
	var body := PackedByteArray()
	for name: String in fields:
		body.append_array(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % [boundary, _quoted(name), str(fields[name])]).to_utf8_buffer())
	if not file.is_empty():
		body.append_array(('--%s\r\nContent-Disposition: form-data; name="%s"; filename="%s"\r\nContent-Type: %s\r\n\r\n' % [
			boundary, _quoted(str(file["name"])), _quoted(str(file["filename"])), file["media_type"],
		]).to_utf8_buffer())
		var bytes: PackedByteArray = file["bytes"]
		body.append_array(bytes)
		body.append_array("\r\n".to_utf8_buffer())
	body.append_array(("--%s--\r\n" % boundary).to_utf8_buffer())
	return {"headers": {"Content-Type": "multipart/form-data; boundary=" + boundary}, "body": body}


static func _quoted(name: String) -> String:
	return name.replace("\r", "%0D").replace("\n", "%0A").replace('"', "%22")
