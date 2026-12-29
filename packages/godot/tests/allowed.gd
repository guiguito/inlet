extends RefCounted
## What may leave (section 11, Privacy): for each route a publishable key may call, the fields of its body and its headers, from
## section 9.1 of each capability's PRD, section 9.3 and Foundations FD-016. A name that ends with `.*` holds what the project
## passed. Every request of the fake servers of the unit tests is held to it, and what is on the wire in tests/unit/test_privacy.gd.

const Json := preload("res://addons/inlet/core/json.gd")

const HEADERS: PackedStringArray = ["Authorization", "Content-Type", "User-Agent"]
const CONTEXT: PackedStringArray = ["platform", "os.name", "os.version", "runtime.name", "runtime.version", "locale", "app.version", "app.build", "app.id", "sdk.name", "sdk.version"]
const IDENTITY: PackedStringArray = ["sessionId", "userId", "installationId"]
const REPORT: PackedStringArray = [
	"eventId", "timestamp", "platform", "kind", "release.version", "release.build", "release.channel", "sdk.name", "sdk.version", "os.name", "os.version", "os.arch",
	"runtime.name", "runtime.version", "exception.type", "exception.message", "exception.handled", "exception.frames[].function", "exception.frames[].file",
	"exception.frames[].line", "exception.frames[].inApp", "exit.reason", "exit.lastUptimeMs", "user.id", "sessionId", "installationId", "tags.*", "context.*", "fingerprint[]",
	# Of a report the project makes itself (CR-092).
	"exception.frames[].col", "native.*", "exit.code", "exit.signal", "exit.name",
]
const EVENT: PackedStringArray = ["eventId", "timestamp", "name", "category", "params.*", "attribution", "experiments.*", "ephemeral"]
const MESSAGE: PackedStringArray = ["messageId", "text", "attributes.*", "attachmentIds[]"]
const CLIENT := "/v1/support-databases/[^/]+/client"
const PROOFS: PackedStringArray = ["Inlet-Participant", "Inlet-User-Token"]


## `[method, path, fields, headers beside those of every request]`.
static func _routes() -> Array[Array]:
	var of_a_message := MESSAGE + IDENTITY + _under("context", CONTEXT)
	var posted := HTTPClient.METHOD_POST
	var none := PackedStringArray()
	return [
		[HTTPClient.METHOD_GET, "/v1/health", none, none],
		[posted, "/v1/crash-databases/[^/]+/reports", REPORT, none], [posted, "/v1/crash-databases/[^/]+/reports/batch", _under("reports[]", REPORT), none],
		[posted, "/v1/analytics-databases/[^/]+/batch", PackedStringArray(["sentAt"]) + _under("events[]", EVENT + IDENTITY + CONTEXT), none],
		[posted, "/v1/config-databases/[^/]+/fetch", CONTEXT + PackedStringArray(["userId", "installationId", "attributes.*", "etag"]), none],
		[HTTPClient.METHOD_GET, "/v1/feedback-databases/[^/]+/form", none, none],
		[posted, "/v1/feedback-databases/[^/]+/submission-intents", PackedStringArray(["formVersion"]), none],
		[posted, "/v1/feedback-databases/[^/]+/submission-intents/[^/]+/attachments", none, PackedStringArray(["X-Inlet-Intent-Token"])],
		[HTTPClient.METHOD_DELETE, "/v1/feedback-databases/[^/]+/submission-intents/[^/]+/attachments/[^/]+", none, PackedStringArray(["X-Inlet-Intent-Token"])],
		[posted, "/v1/feedback-databases/[^/]+/submission-intents/[^/]+/submit", IDENTITY + PackedStringArray(["formVersion", "answers.*", "clientContext.*"]), PackedStringArray(["X-Inlet-Intent-Token"])],
		[posted, CLIENT + "/conversations", of_a_message + PackedStringArray(["subject", "email", "name"]), PROOFS],
		[HTTPClient.METHOD_GET, CLIENT + "/conversations(/[^/?]+)?(\\?cursor=[^&]+)?", none, PROOFS], [posted, CLIENT + "/conversations/[^/]+/messages", of_a_message, PROOFS],
		[posted, CLIENT + "/conversations/[^/]+/read", PackedStringArray(["position"]), PROOFS], [posted, CLIENT + "/conversations/[^/]+/rating", PackedStringArray(["solution", "answer", "comment"]), PROOFS],
		[posted, CLIENT + "/uploads", none, PROOFS], [HTTPClient.METHOD_DELETE, CLIENT + "/uploads/[^/]+", none, PROOFS], [HTTPClient.METHOD_GET, CLIENT + "/attachments/[^/]+", none, PROOFS],
	]


static func _under(part: String, names: PackedStringArray) -> PackedStringArray:
	var found: PackedStringArray = []
	for name: String in names:
		found.append(part + "." + name)
	return found


static func _is_of(route: Array, method: HTTPClient.Method, path: String) -> bool:
	var pattern: String = route[1]
	return route[0] == method and RegEx.create_from_string("\\A" + pattern + "\\z").search(path) != null


## Its method and its pattern, together.
static func route_of(method: HTTPClient.Method, path: String) -> String:
	for route: Array in _routes():
		if _is_of(route, method, path):
			return str(route[0]) + str(route[1])
	return ""


## What of a request is not in the list, or nothing.
static func wrong(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray) -> String:
	for route: Array in _routes():
		if not _is_of(route, method, path):
			continue
		var more: PackedStringArray = route[3]
		for name: String in headers:
			if not HEADERS.has(name) and not more.has(name):
				return "%s has the header %s" % [path, name]
		var allowed: PackedStringArray = route[2]
		var is_a_form := str(headers.get("Content-Type", "")).begins_with("multipart/form-data")
		if is_a_form:
			return _wrong_part(path, body)
		var said: Variant = null if body.is_empty() else JSON.parse_string(body.get_string_from_utf8())
		for name: String in _names(said, ""):
			if not allowed.has(name) and not _is_of_the_project(name, allowed):
				return "%s has the field %s" % [path, name]
		return ""
	return "no request may go to %s" % path


## An upload has a picture, the question it answers, and nothing else: no path of the device.
static func _wrong_part(path: String, body: PackedByteArray) -> String:
	for line: String in body.get_string_from_ascii().split("\r\n"):
		if line.begins_with("Content-Disposition:"):
			var name := line.get_slice('name="', 1).get_slice('"', 0)
			if not name in ["questionId", "file"] or line.contains("/") or line.contains("\\"):
				return "%s has the part %s" % [path, line]
	return ""


static func _is_of_the_project(name: String, allowed: PackedStringArray) -> bool:
	for one: String in allowed:
		if one.ends_with(".*") and name.begins_with(one.trim_suffix("*")):
			return true
	return false


static func _names(value: Variant, under: String) -> PackedStringArray:
	var found: PackedStringArray = []
	if value is Dictionary:
		var map: Dictionary = value
		for key: String in map:
			found.append_array(_names(map[key], key if under == "" else under + "." + key))
	elif value is Array:
		for one: Variant in value:
			found.append_array(_names(one, under + "[]"))
	elif under != "":
		found.append(under)
	return found


## For a fake server: an error, on which the test fails that made the request.
static func hold(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray) -> void:
	var what := wrong(method, path, headers, body)
	if what != "":
		push_error("Not in the list of what may leave: " + what)
