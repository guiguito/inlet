class_name InletFeedbackSession
extends RefCounted
## One respondent's pass through one form (FR-193 to FR-200). It draws nothing: it keeps the answers, the pictures and the
## outcome, and says by `changed` what to show.

const Json := preload("../core/json.gd")
const Quiet := preload("../core/quiet.gd")
const Pictures := preload("pictures.gd")
const Rules := preload("answer_rules.gd")
const Text := preload("../core/text.gd")

## An intent is renewed this long before it expires, so that a slow upload is not caught out.
const EXPIRY_SKEW_MS := 30_000
## Of one intent, in milliseconds, where the device's clock is not to be trusted: the server's default.
const LIFETIME_MS := 30 * 60 * 1000
const LONGEST_CONTEXT := 16 * 1024
## FR-198, when the question does not say.
const ACCEPTED: PackedStringArray = ["image/jpeg", "image/png", "image/webp"]
const EXTENSIONS: Dictionary[String, String] = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}

## What `get_snapshot` gives is another.
signal changed(snapshot: Dictionary)
signal _uploads_done()
signal _made()

var _module: InletFeedback
var _generation := 0
var _form: Dictionary
var _context: Dictionary
var _is_retaining := true
var _page := 0
var _status := "editing"
var _answers := {}
var _validation := {}
var _screenshots: Dictionary[String, Shot] = {}
# `attachment_id: {bytes, media_type, filename}`, never written (FR-198).
var _retained := {}
var _intent := {}
var _is_making := false
var _is_submitting := false
# Which press of `submit` is under way, and what an upload it waited for failed with.
var _attempt := 0
var _upload_error := {}
var _is_abandoned := false
# Empty when there is none.
var _result := {}
var _error := {}
var _sequence := 0
var _snapshot: Dictionary


func _init(module: InletFeedback, form: Dictionary, context: Dictionary, is_retaining: bool) -> void:
	_module = module
	_generation = module._generation
	_form = form
	_context = context
	_is_retaining = is_retaining
	for question: Dictionary in Rules.questions(form):
		if question["type"] == "screenshot":
			_screenshots[question["id"]] = Shot.new()
	_snapshot = _build()


func get_snapshot() -> Dictionary:
	return _snapshot


## `{option_id}`, `{option_ids}` or `{value}`; null clears it. A screenshot is answered by `add_screenshot`.
func set_answer(question_id: String, answer: Variant) -> void:
	if not _is_on_main("set_answer") or _is_settled():
		return
	if answer != null and not answer is Dictionary:
		_module._core.warn("set_answer takes {option_id}, {option_ids}, {value} or null: what was given is left out.")
		return
	if _question(question_id).is_empty():
		_module._core.warn("set_answer: the form has no question %s; the answer is left out." % question_id)
		return
	if answer == null:
		_answers.erase(question_id)
	else:
		# A copy, and of what JSON holds.
		var text := Json.write(answer)
		if text == "":
			_module._core.warn("set_answer: the answer nests without end, and is left out.")
			return
		_answers[question_id] = Json.read(text)
	# A question that is being corrected is no longer marked wrong.
	_validation.erase(question_id)
	_emit()


## Checks the page, and goes on if it passes.
func next() -> bool:
	if not _is_on_main("next") or _is_settled():
		return false
	var is_right := _check_page()
	if not is_right or _page >= _pages().size() - 1:
		_emit()
		return false
	_page += 1
	_validation = {}
	_emit()
	return true


func back() -> bool:
	if not _is_on_main("back") or _is_settled() or _page == 0:
		return false
	_page -= 1
	_validation = {}
	_emit()
	return true


func validate_page() -> bool:
	if not _is_on_main("validate_page"):
		return false
	var is_right := _check_page()
	_emit()
	return is_right


## Nothing is sent, and what was answered is gone. A submission that was already asked for still leaves.
func abandon() -> void:
	if not _is_on_main("abandon"):
		return
	_is_abandoned = true
	_answers = {}
	_validation = {}
	_retained = {}
	for shot: Shot in _screenshots.values():
		shot.attachments = []
		shot.uploads = []
	_emit()
	for one: Dictionary in changed.get_connections():
		var listener: Callable = one["callable"]
		changed.disconnect(listener)


# --- Screenshots (FR-198, GD-071) ---


## An `Image` or a `Texture2D`, which is made to fit the question, or the bytes of a picture or the path of one, sent as they are.
## `{ok, value}`, with `attachment_id`, or `{ok, error}`. Coroutine. Nothing of it is written to the device.
func add_screenshot(question_id: String, source: Variant) -> Dictionary:
	# Held until the end, also when the game lets go of the session.
	var held := self
	if not _is_on_main("add_screenshot"):
		return {"ok": false, "error": {"code": "client_closed", "message": "A session is of the main thread alone."}}
	if _is_closed():
		return _fail("client_closed", "This module was closed.")
	if _is_settled():
		return _fail("session_closed", "This session is no longer accepting changes.")
	var question := _question(question_id)
	if question.is_empty() or question["type"] != "screenshot":
		return _fail("unknown_question", "This form has no screenshot question %s." % question_id)
	var shot := _screenshots[question_id]
	var label := Json.text_of(question, "label")
	if shot.attachments.size() + shot.uploads.size() >= Json.whole_of(question, "max_count"):
		return _fail("too_many_attachments", "\"%s\" takes no more screenshots." % label, question_id)
	var accepted := PackedStringArray(Json.list_of(question, "accepted_media_types"))
	if accepted.is_empty():
		accepted = ACCEPTED
	var most := Json.whole_of(question, "max_file_bytes")
	if most < 0:
		most = 10 * 1024 * 1024
	var file := _file_of(source, accepted, most)
	if file.has("error"):
		return _fail(str(file["error"]), str(file["message"]), question_id)
	_sequence += 1
	# Before anything is awaited, so that two at once never pass the count.
	var upload := {"upload_id": "up_%d" % _sequence, "progress": 0.0}
	if file.has("filename"):
		upload["filename"] = file["filename"]
	shot.uploads.append(upload)
	_status = "uploading"
	_emit()
	var uploaded := await _send_picture(question_id, file, accepted, most, upload)
	shot.uploads.erase(upload)
	if not uploaded["ok"] and _is_submitting:
		_upload_error = uploaded["error"]
	if _status == "uploading" and not _is_uploading():
		_status = "editing"
	if uploaded["ok"] and not _is_abandoned:
		var attachment: Dictionary = uploaded["value"]
		shot.attachments.append(attachment)
		if _is_retaining:
			_retained[attachment["attachment_id"]] = file
		_write_answer(question_id)
	_emit()
	if not _is_uploading():
		_uploads_done.emit()
	if _is_abandoned:
		return _fail("session_closed", "This session was abandoned.")
	if not uploaded["ok"]:
		_error = uploaded["error"]
		_emit()
	return uploaded


## `{bytes or image, media_type, filename}`, or `{error, message}`: what is wrong is said before any request.
func _file_of(source: Variant, accepted: PackedStringArray, most: int) -> Dictionary:
	var unreadable := {"error": "unsupported_image_format", "message": "A screenshot is an Image, a Texture2D, the bytes of a picture, or the path of one that can be read."}
	if typeof(source) == TYPE_OBJECT and not is_instance_valid(source):
		return unreadable
	if source is Texture2D or source is Image:
		var image: Image
		if source is Texture2D:
			var texture: Texture2D = source
			# A `ViewportTexture` without its viewport makes the engine print an error: none of the game's (GD-045).
			Quiet.listen()
			Quiet.begin()
			image = texture.get_image()
			Quiet.end()
		else:
			image = source
		return unreadable if image == null or image.is_empty() else {"image": image}
	var file := {}
	var bytes := PackedByteArray()
	if source is PackedByteArray:
		var given: PackedByteArray = source
		bytes = given.duplicate()
	elif source is String:
		var path: String = source
		var opened := FileAccess.open(path, FileAccess.READ)
		if opened == null:
			return unreadable
		if opened.get_length() > most:
			return {"error": "file_too_large", "message": "A screenshot may be at most %d MB." % (most / (1024 * 1024))}
		bytes = opened.get_buffer(opened.get_length())
		file["filename"] = path.get_file()
	else:
		return unreadable
	var type := Pictures.sniff(bytes)
	if not accepted.has(type):
		return {"error": "unsupported_image_format", "message": "A screenshot must be one of %s." % ", ".join(accepted)}
	if bytes.size() > most:
		return {"error": "file_too_large", "message": "A screenshot may be at most %d MB." % (most / (1024 * 1024))}
	file.merge({"bytes": bytes, "media_type": type})
	if not file.has("filename"):
		file["filename"] = "screenshot." + str(EXTENSIONS[type])
	return file


## Makes an image fit, and uploads it under an intent that is still the one of the session when the answer comes. `file` keeps the
## bytes that were sent.
func _send_picture(question_id: String, file: Dictionary, accepted: PackedStringArray, most: int, upload: Dictionary) -> Dictionary:
	if file.has("image"):
		var image: Image = file["image"]
		var made: Dictionary = await Pictures.fit_apart(image, accepted, most, _module._jobs)
		if _is_closed():
			return InletFeedback._failure("client_closed", "This module was closed.")
		if not made["ok"]:
			return InletFeedback._failure("file_too_large", "This picture cannot be made to fit.")
		file.erase("image")
		file.merge({"bytes": made["bytes"], "media_type": made["media_type"], "filename": "screenshot." + str(EXTENSIONS[made["media_type"]])})
	var result := {}
	for attempt: int in 2:
		var intent := await _ensure_intent()
		if not intent["ok"]:
			return intent
		var held: Dictionary = intent["value"]
		var used := Json.text_of(held, "intent_id")
		result = await _module._upload(held, question_id, file)
		if _is_closed():
			return InletFeedback._failure("client_closed", "This module was closed.")
		if result["ok"]:
			upload["progress"] = 1.0
			_emit()
			# Renewed meanwhile: what was sent belongs to the one that expired.
			if used == _intent.get("intent_id"):
				break
		elif Json.text_of(Json.dictionary_of(result, "error"), "code") == "intent_expired":
			_let_the_intent_expire(used)
		else:
			break
	return result


## Drops the reference, and releases the upload on a best-effort basis. Coroutine.
func remove_screenshot(question_id: String, attachment_id: String) -> void:
	var held := self
	if not _is_on_main("remove_screenshot") or _is_settled() or not _screenshots.has(question_id):
		return
	var shot := _screenshots[question_id]
	shot.attachments = shot.attachments.filter(func(one: Dictionary) -> bool: return one["attachment_id"] != attachment_id)
	_retained.erase(attachment_id)
	_write_answer(question_id)
	_emit()
	if not _intent.is_empty() and not _is_closed():
		await _module._release(_intent, attachment_id)


func _write_answer(question_id: String) -> void:
	var ids: Array = _screenshots[question_id].attachments.map(func(one: Dictionary) -> String: return one["attachment_id"])
	if ids.is_empty():
		_answers.erase(question_id)
	else:
		_answers[question_id] = {"attachment_ids": ids}


func _is_uploading() -> bool:
	return _screenshots.values().any(func(shot: Shot) -> bool: return not shot.uploads.is_empty())


# --- The intent (FR-193, FR-200) ---


## Obtained when it is about to be used, never before. One that expired is replaced, and what was uploaded under it is uploaded
## again, or counted as lost when its bytes are not held.
func _ensure_intent() -> Dictionary:
	while _is_making:
		await _made
	# Also after what `submit` waited for: the next database must get nothing of this session.
	if _is_closed():
		return InletFeedback._failure("client_closed", "This module was closed.")
	if not _intent.is_empty() and not _is_expired():
		return {"ok": true, "value": _intent}
	_is_making = true
	var was := _intent
	var version: int = _form["form_version"]
	var made: Dictionary = await _module._create_intent(version)
	if made["ok"] and not _is_closed():
		_intent = made["value"]
		var left: int = _intent["expires_at"] - _module._core.clock.now()
		# The server has just made it: a time that is over, or a day away, is that of a device whose clock is wrong.
		_intent["is_dated"] = left > 60_000 and left <= 24 * 3600 * 1000
		_intent["until"] = _module._core.clock.ticks() + (left if _intent["is_dated"] else LIFETIME_MS) / 1000.0 - EXPIRY_SKEW_MS / 1000.0
		if not was.is_empty():
			var failed := await _attach_again()
			if not failed.is_empty():
				# The expired one stays, so that the next call renews again, with every picture.
				_intent = was
				made = {"ok": false, "error": failed}
	_is_making = false
	_made.emit()
	if made["ok"] and _is_closed():
		return InletFeedback._failure("client_closed", "This module was closed.")
	return made


# By the engine's clock, which no one sets back, and by the date where it is right, since a sleeping device stops the first.
func _is_expired() -> bool:
	return _module._core.clock.ticks() >= _intent["until"] or (_intent["is_dated"] and _module._core.clock.now() >= _intent["expires_at"] - EXPIRY_SKEW_MS)


func _let_the_intent_expire(intent_id: String) -> void:
	if _intent.get("intent_id") == intent_id:
		_intent["until"] = -INF


## Nothing, or why a picture could not be uploaded now: it is not lost for that, its bytes being held.
func _attach_again() -> Dictionary:
	_module._core.say("The submission intent expired; a new one was obtained.")
	for question_id: String in _screenshots:
		var shot := _screenshots[question_id]
		for attachment: Dictionary in shot.attachments.duplicate():
			var id: String = attachment["attachment_id"]
			var file: Dictionary = _retained.get(id, {})
			var result: Dictionary = {"ok": false}
			# Not lost for that: nothing of this session is sent any more.
			if _is_closed():
				return {"code": "client_closed", "message": "This module was closed."}
			if not file.is_empty():
				result = await _module._upload(_intent, question_id, file)
			var error := Json.dictionary_of(result, "error")
			if InletFeedback._is_passing(Json.text_of(error, "code")):
				return error
			var at := shot.attachments.find(attachment)
			# Removed meanwhile.
			if at < 0:
				continue
			_retained.erase(id)
			if result["ok"]:
				var again: Dictionary = result["value"]
				shot.attachments[at] = again
				_retained[again["attachment_id"]] = file
			else:
				shot.attachments.remove_at(at)
				shot.lost += 1
		_write_answer(question_id)
	_emit()
	return {}


# --- Submitting (FR-199, FR-196, FR-205) ---


## `{status, …}`: `accepted` or `duplicate` with `submission_id`, `form_version` and `created_at`; `pending`, which is queued and
## settles the snapshot when the server answers; `invalid` with `details`; or `failed` with `error`. Coroutine.
func submit() -> Dictionary:
	var held := self
	if not _is_on_main("submit"):
		return {"status": "failed", "error": {"code": "client_closed", "message": "A session is of the main thread alone."}}
	if _is_abandoned:
		return {"status": "failed", "error": {"code": "session_abandoned", "message": "This session was abandoned."}}
	# A second press, and none other than the first leaves (FR-203).
	if _is_submitting or _status == "submitting":
		return {"status": "pending"}
	# From memory, without a request (FR-199).
	if _status == "submitted":
		return _result.merged({"status": "duplicate"})
	if _is_closed():
		return _fail_submit({"code": "client_closed", "message": "This module was closed."})
	var details := _check(_pages())
	if not details.is_empty():
		_go_to_first_failure(details)
		return {"status": "invalid", "details": details}
	# Before the intent: nothing below can make an oversized context smaller.
	var oversized := _too_large(_context)
	if not oversized.is_empty():
		return _fail_submit(oversized)
	_is_submitting = true
	_attempt += 1
	var attempt := _attempt
	_upload_error = {}
	# Who pressed, before anything is awaited or a handler changes it (FR-204).
	var identity := _module._identity_now()
	_status = "submitting"
	_error = {}
	_emit()
	var outcome := await _finalize(identity)
	# Unless the answer was taken in already, and a handler of it pressed again.
	if attempt == _attempt and _is_submitting:
		_is_submitting = false
		if outcome["status"] != "pending":
			_settle(outcome)
	return outcome


func _finalize(identity: Dictionary) -> Dictionary:
	while _is_uploading():
		await _uploads_done
	# The player is not told that all of it left when a picture did not.
	if not _upload_error.is_empty() and not _is_closed():
		return {"status": "failed", "error": _upload_error}
	var intent := await _ensure_intent()
	if not intent["ok"]:
		return {"status": "failed", "error": intent["error"]}
	if _is_abandoned:
		return {"status": "failed", "error": {"code": "session_abandoned", "message": "This session was abandoned."}}
	# A renewal that lost a picture may have left a question unanswered.
	var details := _check(_pages())
	if not details.is_empty():
		return {"status": "invalid", "details": details}
	var payload := {"form_version": _form["form_version"], "answers": _answers.duplicate(true)}
	if not _context.is_empty():
		payload["client_context"] = _context.duplicate(true)
	_module._core.is_gone(_module.before_send, "feedback before_send")
	if not _module.before_send.is_null():
		var given := _module._core.answer_of(_module.before_send, payload)
		if given == {"given": null}:
			_module._core.say("before_send dropped a submission.")
			return {"status": "failed", "error": {"code": "dropped_by_before_send", "message": "before_send dropped this submission."}}
		if not _is_payload(given.get("given")):
			return _broken_hook()
		payload = given["given"]
		var grown := _too_large(Json.dictionary_of(payload, "client_context"))
		if not grown.is_empty():
			return {"status": "failed", "error": grown}
		# The hook may have closed the module.
		if _is_closed():
			return {"status": "failed", "error": {"code": "client_closed", "message": "This module was closed."}}
	var answers: Dictionary = payload["answers"]
	var wire := {"formVersion": payload["form_version"], "answers": Rules.to_wire(answers)}
	if not Json.dictionary_of(payload, "client_context").is_empty():
		wire["clientContext"] = payload["client_context"]
	# Frozen here: what is queued stays what it is, whatever the project does with its own dictionaries and nodes, or a
	# retry would differ, be refused, and the player told that nothing was stored.
	var frozen: Variant = Json.read(Json.write(wire))
	if not frozen is Dictionary:
		return _broken_hook()
	var sent: Dictionary = frozen
	var held: Dictionary = intent["value"]
	return await _module._finalize(held, sent, identity, _answered_later)


func _broken_hook() -> Dictionary:
	_module._core.say("before_send broke or gave no submission: nothing was sent.")
	return {"status": "failed", "error": {"code": "before_send_failed", "message": "before_send gave no submission."}}


static func _is_payload(given: Variant) -> bool:
	if not given is Dictionary:
		return false
	var payload: Dictionary = given
	if not (payload.get("form_version") is int and payload.get("answers") is Dictionary and payload.get("client_context", {}) is Dictionary):
		return false
	var answers: Dictionary = payload["answers"]
	return answers.values().all(func(one: Variant) -> bool: return one is Dictionary)


## FR-062A, in bytes of UTF-8. Nothing is wrong: `{}`.
static func _too_large(context: Dictionary) -> Dictionary:
	if context.is_empty():
		return {}
	var text := Json.write(context)
	if text != "" and text.to_utf8_buffer().size() <= LONGEST_CONTEXT:
		return {}
	return {"code": "client_context_too_large", "message": "client_context may be at most %d bytes of JSON, and may not nest without end." % LONGEST_CONTEXT}


func _answered_later(outcome: Dictionary) -> void:
	if _status == "submitting" and outcome["status"] != "pending":
		# Before what a handler of `changed` hears, which may press again.
		_is_submitting = false
		_settle(outcome)


func _settle(outcome: Dictionary) -> void:
	match str(outcome["status"]):
		"accepted", "duplicate":
			_status = "submitted"
			_result = {"submission_id": outcome["submission_id"], "form_version": outcome["form_version"], "created_at": outcome["created_at"]}
			_error = {}
			# A session that is submitted uploads nothing again.
			_retained = {}
		"invalid":
			var details: Array = outcome["details"]
			_go_to_first_failure(details)
			return
		"failed":
			var error: Dictionary = outcome["error"]
			_status = "expired" if error["code"] == "intent_expired" else "failed"
			_error = error
			if error["code"] == "intent_expired":
				_let_the_intent_expire(str(_intent.get("intent_id", "")))
	_emit()


func _go_to_first_failure(details: Array) -> void:
	for detail: Dictionary in details:
		var id := Json.text_of(detail, "question_id")
		var at := _page_of(id)
		if id != "" and at >= 0:
			_page = at
			break
	_validation = _validation_of(details)
	_status = "editing"
	_emit()


func _fail_submit(error: Dictionary) -> Dictionary:
	_status = "failed"
	_error = error
	_emit()
	return {"status": "failed", "error": error}


func _fail(code: String, message: String, question_id: String = "") -> Dictionary:
	var error := {"code": code, "message": message}
	if question_id != "":
		error["details"] = [{"question_id": question_id, "code": code, "message": message}]
	_error = error
	_emit()
	return {"ok": false, "error": error}


# --- Plumbing ---


# GD-008.
func _is_on_main(call: String) -> bool:
	return _module._core.is_on_main("feedback session." + call)


func _is_closed() -> bool:
	return not _module._is_started or _module._generation != _generation


func _is_settled() -> bool:
	return _is_abandoned or _is_submitting or _status == "submitted" or _status == "submitting"


func _pages() -> Array:
	return _form["pages"]


func _page_of(question_id: String) -> int:
	for at: int in _pages().size():
		for element: Dictionary in _pages()[at]["elements"]:
			if element["id"] == question_id:
				return at
	return -1


func _question(question_id: String) -> Dictionary:
	for question: Dictionary in Rules.questions(_form):
		if question["id"] == question_id:
			return question
	return {}


## The server's rules over some pages: the answers of those pages alone are given, so that a page not reached says nothing.
func _check(pages: Array) -> Array:
	var ids := {}
	for page: Dictionary in pages:
		for element: Dictionary in page["elements"]:
			ids[element["id"]] = true
	var scoped := {}
	for id: String in _answers:
		if ids.has(id):
			scoped[id] = _answers[id]
	var outcome := Rules.validate({"pages": pages}, scoped)
	return [] if outcome["ok"] else outcome["details"]


func _check_page() -> bool:
	var details := _check([_pages()[_page]])
	_validation = _validation_of(details)
	return details.is_empty()


## `{question_id: {valid, code, message}}` for the questions of the current page.
func _validation_of(details: Array) -> Dictionary:
	var found := {}
	for element: Dictionary in _pages()[_page]["elements"]:
		for detail: Dictionary in details:
			if detail.get("question_id") == element["id"] and not found.has(element["id"]):
				found[element["id"]] = {"valid": false, "code": detail.get("code", ""), "message": detail.get("message", "")}
	return found


func _emit() -> void:
	_snapshot = _build()
	changed.emit(_snapshot)


func _build() -> Dictionary:
	var screenshots := {}
	for question: Dictionary in Rules.questions(_form):
		if question["type"] == "screenshot":
			var shot := _screenshots[str(question["id"])]
			screenshots[question["id"]] = {
				"attachments": shot.attachments.duplicate(true), "uploads": shot.uploads.duplicate(true), "lost": shot.lost,
				"remaining": maxi(Json.whole_of(question, "max_count") - shot.attachments.size() - shot.uploads.size(), 0),
			}
	var pages := _pages()
	return InletFeedback.read_only({
		"status": _status, "form_version": _form["form_version"], "page_index": _page, "page_count": pages.size(), "page": pages[_page],
		"is_first_page": _page == 0, "is_last_page": _page >= pages.size() - 1, "answers": _answers.duplicate(true), "validation": _validation.duplicate(true),
		"screenshots": screenshots, "result": null if _result.is_empty() else _result.duplicate(),
		"error": null if _error.is_empty() else _error.duplicate(true),
	})


class Shot:
	extends RefCounted
	var attachments: Array[Dictionary] = []
	var uploads: Array[Dictionary] = []
	## FR-200: those whose bytes were not held when the intent was renewed.
	var lost := 0
