class_name InletFeedback
extends "res://addons/inlet/core/module.gd"
## `Inlet.feedback`: the published form, and what is submitted to it (GD-070 to GD-073, FR-190 to FR-205).
##
## A finalization is kept on the device before it is sent, and until the server answers it. The intent makes sending it again
## safe: the same answers give the first result, and others are refused, so whatever happens it is stored once.

const EventRules := preload("../analytics/event_rules.gd")
const Pacer := preload("../core/pacer.gd")
const Pictures := preload("pictures.gd")

const SUBMISSION := "submission"
## FR-201, FR-202.
const MOST_WAITING := 20
const OLDEST_MS := 7 * 24 * 3600 * 1000
## Seconds: a picture on a slow line.
const UPLOAD_TIMEOUT := 120.0

## Takes `{form_version, answers, client_context}` before it is queued, and gives it back, changed or not, or null to drop it
## (FR-205). One that broke lets nothing leave (GD-013).
var before_send := Callable()
## Added to every submission (FR-191).
var client_context := {}

var _pacer: Pacer
var _generation := 0
var _queue: Array[Entry] = []
var _in_flight: Entry
var _may_write := false
var _is_sending := false
var _is_resting := false
var _is_leaving := false
## The last answer of `/form`, unless it was none.
var _form := {}
var _reading: Reading
var _jobs: Array[Pictures.Apart] = []
## The queue moved, or stopped.
signal _moved()


func _defaults() -> Dictionary:
	return {"before_send": null, "client_context": {}, "timeout": 20.0}


# --- What a project calls ---


## The published form, asked for once: `{ok, value}` or `{ok, error}`. Coroutine.
func get_form() -> Dictionary:
	if not _may(&"get_form"):
		return _failure("client_closed", "This module has not started, or was closed.")
	return _form if not _form.is_empty() else await _read_form(true)


## Asks again, for a game that outlives a publish. Coroutine.
func refresh_form() -> Dictionary:
	if not _may(&"refresh_form"):
		return _failure("client_closed", "This module has not started, or was closed.")
	_form = {}
	return await _read_form(false)


## One respondent's pass through the form: `{ok, value: InletFeedbackSession}` or `{ok, error}`. Coroutine. `options`:
## `form_version`, `client_context`, `retain_screenshot_bytes` (FR-193).
func create_session(options: Dictionary = {}) -> Dictionary:
	if not _may(&"create_session"):
		return _failure("client_closed", "This module has not started, or was closed.")
	for option: Variant in options:
		if not ["form_version", "client_context", "retain_screenshot_bytes"].has(str(option)):
			_core.warn("create_session has no option %s." % option)
	var generation := _generation
	var form: Dictionary = await get_form()
	if not form["ok"]:
		return form
	if generation != _generation:
		return _failure("client_closed", "This module was closed.")
	var value: Dictionary = form["value"]
	# The server serves the active version alone: a session on another would show one and submit another.
	var asked: Variant = options.get("form_version", value["form_version"])
	if not (asked is int or asked is float) or asked != value["form_version"]:
		return _failure("form_version_unknown", "Version %s is not the active one, and the active one alone is served. Leave form_version out." % asked)
	# Not `duplicate(true)`: the engine prints an error for one that holds itself. `submit` writes it as JSON, which ends.
	var context := client_context.merged(Json.dictionary_of(options, "client_context"), true)
	var is_retaining := Json.yes_of(options, "retain_screenshot_bytes") or not options.get("retain_screenshot_bytes") is bool
	return {"ok": true, "value": InletFeedbackSession.new(self, value, context, is_retaining)}


## Waits until what is queued has left, cannot leave, or the time is over.
func flush(seconds: float = 5.0) -> void:
	if _may(&"flush"):
		await _core.within(seconds, _send_all)


# --- The module's life ---


func _start() -> void:
	_pacer = Pacer.new(_core.clock)
	_form = {}
	var hook: Variant = _options["before_send"]
	if hook is Callable:
		before_send = hook
	elif hook != null:
		_core.warn("before_send of feedback is a function. What was given is none, so that nothing passes it.")
		before_send = func(_any: Variant) -> Variant: return null
	var context: Dictionary = _options["client_context"]
	if not context.is_empty():
		client_context = context.duplicate()


func _first_frame() -> void:
	_may_write = true


func _runs_looked_at() -> void:
	_load()
	_begin_to_send()


func _away(may_send: bool) -> void:
	if may_send:
		_begin_to_send()


func _back(_seconds: float) -> void:
	_begin_to_send()


func _leave() -> void:
	_is_leaving = true
	_finish_the_pictures()
	_stop()


# Between two encodings, so that a large picture holds neither the end of the game nor `close`, and no thread is left.
func _finish_the_pictures() -> void:
	for job: Pictures.Apart in _jobs.duplicate():
		job.finish()


## What is queued still leaves, while the server answers.
func _close() -> void:
	_generation += 1
	_form = {}
	_reading = null
	_finish_the_pictures()
	_begin_to_send()


## AN-225: also from what another window or another build of the game has waiting.
func _forget() -> void:
	for entry: Entry in _queue:
		entry.identity.erase("installationId")
	for key: String in _core.store.keys(SUBMISSION + "-"):
		var kept := _core.store.read(key)
		if Json.dictionary_of(kept, "identity").erase("installationId"):
			_core.store.write(key, kept, true)


func _send_all() -> void:
	_begin_to_send()
	while _is_sending or (_can_go() and not _queue.is_empty()):
		await _moved


# --- The form ---


## `is_joining`: whether a read that is under way will do, or this one asks anew. An older one sets nothing.
func _read_form(is_joining: bool) -> Dictionary:
	if is_joining and _reading != null:
		var shared := _reading
		await shared.ended
		return shared.result
	var reading := Reading.new()
	_reading = reading
	var generation := _generation
	var result := await _call(HTTPClient.METHOD_GET, "form", {}, PackedByteArray(), _timeout())
	if result["ok"]:
		var form := Json.dictionary_of(result, "value")
		if _is_form(form):
			result = {"ok": true, "value": read_only(Json.snake(form))}
		else:
			result = _failure("network_unavailable", "The answer is not a form.")
	if generation != _generation:
		result = _failure("client_closed", "This module was closed.")
	# A refusal is kept: an unpublished form stays so for longer than a visit. What did not decide is asked again.
	elif _reading == reading and (result["ok"] or not _is_passing(Json.text_of(Json.dictionary_of(result, "error"), "code"))):
		_form = result
	if _reading == reading:
		_reading = null
	reading.result = result
	reading.ended.emit()
	return result


static func _is_passing(code: String) -> bool:
	return code in ["network_unavailable", "internal_error", "rate_limited"] or code.begins_with("http_5") or code == "http_429"


static func _is_form(form: Dictionary) -> bool:
	var pages := Json.list_of(form, "pages")
	return Json.whole_of(form, "formVersion") >= 1 and not pages.is_empty() and pages.all(_is_page)


static func _is_page(value: Variant) -> bool:
	if not value is Dictionary:
		return false
	var page: Dictionary = value
	return page.get("elements") is Array and Json.list_of(page, "elements").all(func(element: Variant) -> bool:
		if not element is Dictionary:
			return false
		var one: Dictionary = element
		return Json.text_of(one, "id") != "" and Json.text_of(one, "type") != "")


## `value`, and all it holds, so that no change of a project reaches the module (GD-011).
static func read_only(value: Variant) -> Variant:
	if value is Dictionary:
		var map: Dictionary = value
		for one: Variant in map.values():
			read_only(one)
		map.make_read_only()
	elif value is Array:
		var list: Array = value
		for one: Variant in list:
			read_only(one)
		list.make_read_only()
	return value


# --- The requests of a session ---


func _timeout() -> float:
	return _options["timeout"]


func _path(rest: String) -> String:
	return "/v1/feedback-databases/%s/%s" % [_options["database_id"], rest]


## `{ok, value}` with what the server said, or `{ok, error: {code, message, details}}`.
func _call(method: HTTPClient.Method, rest: String, headers: Dictionary, body: PackedByteArray, seconds: float) -> Dictionary:
	var answer := await _core.requests.send(method, _path(rest), headers, body, seconds)
	var status: int = answer["status"]
	var said: Variant = answer["body"]
	if status >= 200 and status < 300 and said is Dictionary:
		return {"ok": true, "value": said}
	# A 2xx that says nothing of ours is of something in front of the server, a network that asks to sign in.
	if status == 0 or (status >= 200 and status < 300):
		return _failure("network_unavailable", "The request did not complete.")
	return {"ok": false, "error": _error_of(said, status)}


static func _error_of(body: Variant, status: int) -> Dictionary:
	var said: Dictionary = body if body is Dictionary else {}
	var error := Json.dictionary_of(said, "error")
	var code := Json.text_of(error, "code")
	var message := Json.text_of(error, "message")
	var found := {"code": code if code != "" else "http_%d" % status, "message": message if message != "" else "The server answered %d." % status}
	if error.get("details") is Array:
		var details := Json.list_of(error, "details").filter(func(one: Variant) -> bool: return one is Dictionary)
		found["details"] = Json.snake(details)
	return found


static func _failure(code: String, message: String) -> Dictionary:
	return {"ok": false, "error": {"code": code, "message": message}}


## `{ok, value: {intent_id, token, expires_at}}`, `expires_at` in milliseconds.
func _create_intent(version: int) -> Dictionary:
	var result := await _call(HTTPClient.METHOD_POST, "submission-intents", {}, Json.write({"formVersion": version}).to_utf8_buffer(), _timeout())
	if not result["ok"]:
		return result
	var made: Dictionary = result["value"]
	if Json.text_of(made, "intentId") == "" or Json.text_of(made, "token") == "":
		return _failure("network_unavailable", "The answer is not an intent.")
	# The engine prints an error for a text that is no time: checked first. Without one, the intent lasts what it usually does.
	var ends := Json.text_of(made, "expiresAt")
	var expires := Time.get_unix_time_from_datetime_string(ends.left(19)) if EventRules.Check.is_rfc3339(ends) and ends.substr(17, 2) < "60" else 0
	return {"ok": true, "value": {"intent_id": made["intentId"], "token": made["token"], "expires_at": int(expires) * 1000}}


## `file`: `{bytes, media_type, filename}`.
func _upload(intent: Dictionary, question_id: String, file: Dictionary) -> Dictionary:
	var form := Core.Requests.multipart({"questionId": question_id}, {"name": "file", "filename": file["filename"], "media_type": file["media_type"], "bytes": file["bytes"]})
	var headers: Dictionary = form["headers"]
	headers["X-Inlet-Intent-Token"] = intent["token"]
	var body: PackedByteArray = form["body"]
	var result := await _call(HTTPClient.METHOD_POST, "submission-intents/%s/attachments" % str(intent["intent_id"]).uri_encode(), headers, body, UPLOAD_TIMEOUT)
	if result["ok"]:
		var value: Dictionary = Json.snake(Json.dictionary_of(result, "value"))
		if Json.text_of(value, "attachment_id") == "":
			return _failure("network_unavailable", "The answer is not an attachment.")
		value.erase("status")
		value.erase("scan_status")
		result["value"] = value
	return result


## Best effort: an upload nobody references expires with its intent (FR-198).
func _release(intent: Dictionary, attachment_id: String) -> void:
	await _call(HTTPClient.METHOD_DELETE, "submission-intents/%s/attachments/%s" % [str(intent["intent_id"]).uri_encode(), attachment_id.uri_encode()],
		{"X-Inlet-Intent-Token": intent["token"]}, PackedByteArray(), _timeout())


# --- The queue ---


## Queues `payload`, sends, and gives the outcome, or `pending` once nothing more is to be expected for now. `on_answer` hears the
## server's answer whenever it comes. Coroutine.
func _finalize(intent: Dictionary, payload: Dictionary, identity: Dictionary, on_answer: Callable) -> Dictionary:
	var entry: Entry = null
	for one: Entry in _queue:
		if one.intent_id == intent["intent_id"]:
			entry = one
	# FR-203: never two finalizations for one intent.
	if entry != null and Json.write(entry.payload) != Json.write(payload):
		return {"status": "failed", "error": {"code": "submission_already_pending", "message": "Another version of this submission is waiting to be delivered."}}
	if entry == null:
		entry = _new_entry(intent, payload, identity)
	entry.on_answer = on_answer
	var waiter := Waiter.new()
	entry.waiters.append(waiter)
	_begin_to_send()
	if not _can_go():
		waiter.end({"status": "pending"})
	if not waiter.is_over:
		await waiter.ended
	return waiter.outcome


## FR-204: the session and the user of the moment `submit` is called. Nothing with `identity` off.
func _identity_now() -> Dictionary:
	if _options["identity"] != true:
		return {}
	var identity := {"sessionId": _core.identity.session_id(true)}
	var user := _core.identity.current_user_id()
	if user != "":
		identity["userId"] = user
	return identity


func _new_entry(intent: Dictionary, payload: Dictionary, identity: Dictionary) -> Entry:
	var entry := Entry.new()
	entry.intent_id = intent["intent_id"]
	entry.token = intent["token"]
	entry.payload = payload
	entry.queued_at = _core.clock.now()
	entry.database_id = _options["database_id"]
	entry.is_own = true
	# Beside what a retry is compared on. The installation is asked for here, for a `forget` since the press.
	entry.identity = identity
	var installation := _core.identity.installation_id_for(&"feedback")
	if not identity.is_empty() and installation != "":
		identity["installationId"] = installation
	var name := Text.uuid_v7(entry.queued_at).replace("-", "")
	entry.key = Store.key_of(SUBMISSION, _core.runs.id(), name, _core.ending(entry.database_id))
	while _queue.size() >= MOST_WAITING:
		var oldest := _queue[0] if _queue[0] != _in_flight else _queue[1]
		_drop(oldest, "At most %d submissions wait for the network: the oldest was dropped." % MOST_WAITING, {"status": "pending"})
	_queue.append(entry)
	_core.store.write(entry.key, {"intent_id": entry.intent_id, "token": entry.token, "payload": entry.payload, "identity": entry.identity, "queued_at": entry.queued_at})
	return entry


## What earlier runs left, and this one before a `close`.
func _load() -> void:
	var ending := "-" + _core.ending(str(_options.get("database_id", "")))
	var held := _queue.map(func(entry: Entry) -> String: return entry.key)
	for key: String in _core.store.keys(SUBMISSION + "-"):
		if held.has(key) or not _core.runs.is_free(key):
			continue
		var kept := _core.store.read(key)
		var queued_at := Json.whole_of(kept, "queued_at")
		var payload := Json.dictionary_of(kept, "payload")
		# A week is the longest it is kept, for whatever database it was (FR-202).
		if Json.text_of(kept, "intent_id") == "" or Json.text_of(kept, "token") == "" or payload.is_empty() or queued_at < 0 or _core.clock.now() - queued_at > OLDEST_MS:
			_core.store.remove(key)
		elif key.ends_with(ending):
			var entry := Entry.new()
			entry.key = key
			entry.intent_id = kept["intent_id"]
			entry.token = kept["token"]
			entry.payload = payload
			entry.identity = Json.dictionary_of(kept, "identity")
			entry.queued_at = queued_at
			entry.database_id = _options["database_id"]
			entry.is_own = Store.run_of(key) == _core.runs.id()
			_queue.append(entry)
	_queue.sort_custom(func(a: Entry, b: Entry) -> bool: return a.queued_at < b.queued_at)
	while _queue.size() > MOST_WAITING:
		_drop(_queue[0], "At most %d submissions wait for the network: the oldest was dropped." % MOST_WAITING, {"status": "pending"})


func _remove(entry: Entry) -> void:
	_queue.erase(entry)
	_core.store.remove(entry.key)


## Its session is told that it failed, or it would wait for ever. Who awaits `submit` is told `told`, or the same: of the one
## pushed out by the twentieth, `pending`, as in `inlet-sdk`.
func _drop(entry: Entry, message: String, told: Dictionary = {}) -> void:
	_core.say(message)
	_remove(entry)
	_settle(entry, {"status": "failed", "error": {"code": "network_unavailable", "message": message}}, told)


func _settle(entry: Entry, outcome: Dictionary, told: Dictionary = {}) -> void:
	if entry.on_answer.is_valid():
		entry.on_answer.call(outcome)
	_end_the_waiters(entry, outcome if told.is_empty() else told)


# Who is resumed may queue again at once: the list is no longer the entry's by then.
func _end_the_waiters(entry: Entry, outcome: Dictionary) -> void:
	var waiting := entry.waiters
	entry.waiters = []
	for waiter: Waiter in waiting:
		waiter.end(outcome)


## FR-202: after a week nobody waits for the answer any more. A clock that was set back counts from now.
func _prune() -> void:
	var now := _core.clock.now()
	for entry: Entry in _queue.duplicate():
		entry.queued_at = mini(entry.queued_at, now)
		if now - entry.queued_at > OLDEST_MS and entry != _in_flight:
			_drop(entry, "A submission could not be delivered within seven days, and was dropped.")


func _can_go() -> bool:
	return _may_write and not _is_leaving and _pacer.is_open()


## One request, then the next after a rest, by a timer: a game that ends leaves no loop behind.
func _begin_to_send() -> void:
	if _is_sending or _is_resting or not _may_write or _is_leaving:
		return
	_prune()
	# Who was told of a drop may have begun a request.
	if _is_sending or _is_resting:
		return
	# Of another run, and gone: a third one sent it.
	while not _queue.is_empty() and not _queue[0].is_own and not _core.store.has(_queue[0].key):
		_queue.remove_at(0)
	if _queue.is_empty() or not _pacer.is_open():
		if not _queue.is_empty() and _is_started:
			_rest(_pacer.seconds_left())
		_stop()
		return
	var entry := _queue[0]
	_in_flight = entry
	_is_sending = true
	var body := entry.payload.merged(entry.identity)
	var path := "/v1/feedback-databases/%s/submission-intents/%s/submit" % [entry.database_id, entry.intent_id.uri_encode()]
	var answer := await _core.requests.send(HTTPClient.METHOD_POST, path, {"X-Inlet-Intent-Token": entry.token}, Json.write(body).to_utf8_buffer(), _timeout())
	_is_sending = false
	_in_flight = null
	if _is_leaving:
		return
	_hear(answer, entry)
	# After `close`, what is queued leaves while the server answers, and is not tried again.
	if _is_started or _pacer.is_open():
		_rest(maxf(_pacer.seconds_left(), Pacer.BETWEEN))


## FR-201: once the server has answered, whatever it answered, it is not sent again. A `429`, a `5xx` and no answer are none.
func _hear(answer: Dictionary, entry: Entry) -> void:
	var status: int = answer["status"]
	var retry_after: float = answer["retry_after"]
	var body: Dictionary = answer["body"] if answer["body"] is Dictionary else {}
	var is_accepted := status >= 200 and status < 300 and Json.text_of(body, "submissionId") != ""
	if status == 429 or (status == 503 and retry_after > 0.0):
		_pacer.paused(retry_after)
	elif status == 0 or status >= 500 or (status < 300 and not is_accepted):
		_pacer.failed()
	else:
		_pacer.answered()
		_remove(entry)
		var outcome := {}
		if is_accepted:
			outcome = {
				"status": "duplicate" if body.get("status") == "duplicate" else "accepted", "submission_id": body["submissionId"],
				"form_version": Json.whole_of(body, "formVersion"), "created_at": Json.text_of(body, "createdAt"),
			}
		else:
			var error := _error_of(body, status)
			if error["code"] == "validation_failed":
				outcome = {"status": "invalid", "details": error.get("details", [])}
			else:
				_core.say("A submission was refused: %s." % error["code"])
				outcome = {"status": "failed", "error": error}
		_settle(entry, outcome)
	if not _pacer.is_open():
		_core.say("A submission could not be delivered. Again in %d s." % ceili(_pacer.seconds_left()))
		_stop()
	else:
		_moved.emit()


## Nothing more for now: who waits for an answer is told so.
func _stop() -> void:
	for entry: Entry in _queue.duplicate():
		_end_the_waiters(entry, {"status": "pending"})
	_moved.emit()


func _rest(seconds: float) -> void:
	_is_resting = true
	_core.after(seconds, _rested)


func _rested() -> void:
	_is_resting = false
	_begin_to_send()


class Entry:
	extends RefCounted
	var key := ""
	var database_id := ""
	var intent_id := ""
	var token := ""
	## As the server reads it, without the identity.
	var payload := {}
	var identity := {}
	var queued_at := 0
	var is_own := false
	## Both of this run alone.
	var on_answer := Callable()
	var waiters: Array[Waiter] = []


class Waiter:
	extends RefCounted
	signal ended()
	var is_over := false
	var outcome := {}

	func end(with: Dictionary) -> void:
		if not is_over:
			is_over = true
			outcome = with
			ended.emit()


class Reading:
	extends RefCounted
	signal ended()
	var result := {}
