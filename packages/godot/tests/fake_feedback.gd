extends "res://addons/inlet/core/requests.gd"
## The four routes of a feedback database, with the retry contract of section 9.2: a finalized intent answers its first result to
## the same payload and refuses another.

const Allowed := preload("res://tests/allowed.gd")


const FORM := {"feedbackDatabaseId": "fdb_123456789012", "formVersionId": "fv_1", "formVersion": 1, "publishedAt": "2026-12-01T00:00:00.000Z", "pages": [
	{"id": "pg_1", "elements": [
		{"id": "el_door", "type": "choice", "label": "Which door?", "required": true, "optionKind": "text", "selection": "single", "orientation": "vertical", "options": [{"id": "op_a", "label": "A"}, {"id": "op_b", "label": "B"}]},
	]},
	{"id": "pg_2", "elements": [
		{"id": "el_words", "type": "text", "label": "What went wrong?", "required": false, "multiline": true, "maxLength": 500},
		{"id": "el_picture", "type": "screenshot", "label": "A picture", "required": false, "maxCount": 2, "acceptedMediaTypes": ["image/jpeg", "image/png", "image/webp"], "maxFileBytes": 1048576},
	]},
]}

var form: Dictionary = FORM
## `{method, path, headers, body}`, the body of a finalization as what its JSON says.
var asked: Array[Dictionary] = []
## Seconds before an answer comes.
var slow := 0.0
var is_off := false
## Finalizations that are stored, and whose answer does not come.
var lose_answers := 0
## `{route, status, retry_after, body}`, used once each, for a request whose path holds `route`.
var next: Array[Dictionary] = []
## Seconds from now.
var intent_lasts := 1800.0
## The submissions, by intent.
var stored: Dictionary[String, Dictionary] = {}
var intents := 0
## In place of the time an intent ends, as a text.
var intent_expires_at: Variant = null
var uploads: Array[Dictionary] = []


func _init() -> void:
	super(null, "https://inlet.example.com", "ipk_x")


func send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, _seconds: float) -> Dictionary:
	Allowed.hold(method, path, headers, body)
	var tree: SceneTree = Engine.get_main_loop()
	var text := body.get_string_from_ascii()
	asked.append({"method": method, "path": path, "headers": headers, "text": text, "body": Json.read(body.get_string_from_utf8()) if headers.get("Content-Type", "") == "" else null})
	if slow > 0.0:
		await tree.create_timer(slow).timeout
	await tree.process_frame
	var answer := {"status": 200, "reason": "", "retry_after": 0.0, "body": null, "headers": PackedStringArray()}
	var nothing := answer.merged({"status": 0, "reason": "network"}, true)
	if is_off:
		return nothing
	for at: int in next.size():
		if path.contains(str(next[at]["route"])):
			var said: Dictionary = next[at]
			next.remove_at(at)
			return answer.merged(said, true)
	if path.ends_with("/form"):
		answer["body"] = Json.read(Json.write(form))
	elif path.ends_with("/submission-intents"):
		intents += 1
		answer["status"] = 201
		answer["body"] = {"intentId": "int_%d" % intents, "token": "tok_%d" % intents, "formVersion": 1, "expiresAt": intent_expires_at if intent_expires_at != null else Time.get_datetime_string_from_unix_time(int(Time.get_unix_time_from_system() + intent_lasts)) + ".000Z"}
	elif path.ends_with("/attachments"):
		uploads.append({"intent": path.get_slice("/", 5), "length": body.size(), "headers": headers})
		answer["status"] = 201
		answer["body"] = {"attachmentId": "att_%d" % uploads.size(), "status": "uploaded", "mediaType": "image/webp", "originalMediaType": "image/png", "width": 4, "height": 4, "bytes": 10, "originalBytes": body.size(), "scanStatus": "skipped"}
	elif path.ends_with("/submit"):
		var intent := path.get_slice("/", 5)
		var given: Dictionary = Json.read(body.get_string_from_utf8())
		var payload := Json.write({"answers": given.get("answers"), "clientContext": given.get("clientContext"), "formVersion": given.get("formVersion")})
		var result := {"submissionId": "sub_%d" % (stored.size() + 1), "status": "accepted", "formVersion": 1, "createdAt": "2026-12-29T10:00:00.000Z"}
		if stored.has(intent):
			if stored[intent]["payload"] != payload:
				return answer.merged({"status": 409, "body": {"error": {"code": "intent_payload_conflict", "message": "Another."}}}, true)
			result = stored[intent]["result"]
			result = result.merged({"status": "duplicate"}, true)
		else:
			stored[intent] = {"payload": payload, "result": result, "body": given}
		if lose_answers > 0:
			lose_answers -= 1
			return nothing
		answer["body"] = result
	else:
		answer["body"] = {"ok": true}
	return answer


## The requests whose path ends so.
func to(end: String) -> Array[Dictionary]:
	return asked.filter(func(one: Dictionary) -> bool: return str(one["path"]).ends_with(end))
