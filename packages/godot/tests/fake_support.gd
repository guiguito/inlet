extends "res://addons/inlet/core/requests.gd"
## An Inlet in memory for the support tests, as packages/sdk/test/support-helpers.ts has one: the client routes of Customer Support
## 7.1, with what a client can meet there: a first message repeated without a proof, claims, an ended secret, merges, closed
## conversations, blocks, limits, and fields that are refused.

const Allowed := preload("res://tests/allowed.gd")
const Clock := preload("res://addons/inlet/core/clock.gd")
const OPENING: PackedStringArray = ["messageId", "text", "subject", "email", "name", "context", "attributes", "userId", "sessionId", "installationId", "attachmentIds"]
const ONLY_AN_OPENING: PackedStringArray = ["subject", "email", "name"]
const HOUR := 3600 * 1000

var capabilities := ["feedback", "support"]
var is_off := false
## Stores what arrives and loses the answer, for this many requests that write.
var lose_answers := 0
var are_tokens_required := false
## SU-041: conversations opened without a token are held, and keep no image.
var is_holding := false
var are_images_refused := false
var blocked := {}
## `{method, path, headers, body}`, the path without what is before `/client`.
var asked: Array[Dictionary] = []
var paths: PackedStringArray = []
var devices: Array[Dictionary] = []
var conversations: Array[Dictionary] = []
var stored: Array[Dictionary] = []
var uploads: Array[Dictionary] = []
## `{route, …}`, used once each, for a request whose path holds `route`: what `send` gives.
var next: Array[Dictionary] = []
## Seconds before and after the server deals with a request: a coroutine of the test.
var travel := Callable()
var signature := 1
var _clock: Clock
var _count := 0


func _init(clock: Clock) -> void:
	super(null, "https://inlet.example.com", "ipk_x")
	_clock = clock


func token(user: String, lasts: int = 3600) -> String:
	var payload := Marshalls.raw_to_base64(Json.write(["prj_1", user, null, null, _clock.now() / 1000 + lasts]).to_utf8_buffer())
	return "iut_%s.%s" % [payload.replace("+", "-").replace("/", "_").replace("=", ""), ("s%d" % signature).lpad(43, "s")]


func to(method: HTTPClient.Method, end: String) -> Array[Dictionary]:
	return asked.filter(func(one: Dictionary) -> bool: return one["method"] == method and str(one["path"]).get_slice("?", 0).ends_with(end))


func posts() -> Array[Dictionary]:
	return asked.filter(func(one: Dictionary) -> bool: return one["method"] == HTTPClient.METHOD_POST and not str(one["path"]).ends_with("/read"))


func texts() -> Array[String]:
	var all: Array[String] = []
	for one: Dictionary in conversations:
		for entry: Dictionary in one["entries"]:
			all.append(entry["text"])
	return all


func reply(id: String, text: String, state: String = "answered", attachments: Array = []) -> void:
	var one := _end(id)
	var entries: Array = one["entries"]
	entries.append({"id": _id("ent"), "position": entries.size() + 1, "kind": "reply", "at": _clock.iso(), "text": text, "markdown": text, "author": "Sam", "messageId": null, "attachments": attachments})
	one["state"] = state


func solve(id: String) -> void:
	var one := _end(id)
	one["state"] = "solved"
	one["rating"] = {"solution": _clock.iso(), "canRate": true, "answer": null, "comment": null}


func merge(from: String, into: String) -> void:
	var source := _end(from)
	var target := _end(into)
	var all: Array = source["entries"] + target["entries"]
	for at: int in all.size():
		var entry: Dictionary = all[at]
		all[at] = entry.merged({"position": at + 1}, true)
	target["entries"] = all
	target["epoch"] += 1
	source["merged_into"] = target["id"]


func send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, _seconds: float) -> Dictionary:
	Allowed.hold(method, path, headers, body)
	paths.append(path)
	var is_form := str(headers.get("Content-Type", "")).begins_with("multipart")
	var one := {"method": method, "path": path.get_slice("/client", 1), "headers": headers, "body": body.get_string_from_ascii() if is_form else Json.read(body.get_string_from_utf8())}
	if path != HEALTH:
		asked.append(one)
	if travel.is_valid():
		await travel.call()
	if is_off:
		return _nothing("network")
	var answer := {"status": 200, "reason": "", "retry_after": 0.0, "body": null, "headers": PackedStringArray()}
	for at: int in next.size():
		if path.contains(str(next[at]["route"])):
			var said: Dictionary = next[at]
			next.remove_at(at)
			return answer.merged(said, true)
	if path == HEALTH:
		return answer.merged({"body": {"status": "ok", "capabilities": capabilities}}, true)
	var given := _route(one)
	if given.has("code"):
		answer.merge({"status": given["status"], "retry_after": given.get("retry_after", 0.0), "body": {"error": {"code": given["code"], "message": given["code"]}}}, true)
	elif method == HTTPClient.METHOD_POST and lose_answers > 0:
		lose_answers -= 1
		return _nothing("network")
	elif given.has("bytes"):
		answer["body"] = given["bytes"]
	elif given.is_empty():
		answer["status"] = 204
	else:
		answer.merge({"status": 200 if method == HTTPClient.METHOD_GET else 201, "body": Json.read(Json.write(given))}, true)
	if travel.is_valid():
		await travel.call()
	return answer


static func _no(status: int, code: String, retry_after: float = 0.0) -> Dictionary:
	return {"status": status, "code": code, "retry_after": retry_after}


func _route(one: Dictionary) -> Dictionary:
	var headers: Dictionary = one["headers"]
	var proof := _proof(headers)
	if proof.has("code"):
		return proof
	var owner: String = proof["owner"]
	var path: String = one["path"]
	var parts := path.get_slice("?", 0).split("/")
	var cursor := path.get_slice("?cursor=", 1).uri_decode() if path.contains("?") else ""
	var is_get: bool = one["method"] == HTTPClient.METHOD_GET
	if parts[1] == "uploads":
		return _upload(one, owner, parts[2] if parts.size() > 2 else "")
	if parts[1] == "attachments":
		for each: Dictionary in conversations:
			for entry: Dictionary in each["entries"]:
				for file: Dictionary in entry["attachments"]:
					if owner != "" and each["owner"] == owner and file["id"] == parts[2]:
						return {"bytes": file["file"]}
		return _no(404, "attachment_not_found")
	var given: Dictionary = one["body"] if one["body"] is Dictionary else {}
	if parts.size() == 2:
		return _list(owner, cursor) if is_get else _open_one(owner, given)
	if is_get:
		return _read_one(owner, parts[2], cursor)
	var body := given
	if parts[3] == "messages":
		return _send(owner, parts[2], body)
	var there := _own(owner, parts[2])
	if there.is_empty():
		return _no(404, "conversation_not_found")
	if parts[3] == "rating":
		var rating := Json.dictionary_of(there, "rating")
		if rating.get("canRate") != true or rating["solution"] != body["solution"]:
			return _no(409, "rating_closed")
		there["rating"] = rating.merged({"answer": body["answer"], "comment": body.get("comment")}, true)
		if body["answer"] == "no":
			there["state"] = "open"
		return {"conversation": _view(there)}
	there["read"] = maxi(int(str(there["read"])), int(str(body["position"])))
	return {}


func _proof(headers: Dictionary) -> Dictionary:
	if not headers.has("Inlet-User-Token") and are_tokens_required:
		return _no(401, "user_token_required")
	var user := ""
	if headers.has("Inlet-User-Token"):
		var given: String = headers["Inlet-User-Token"]
		var claims: Array = Json.read(Marshalls.base64_to_utf8(given.get_slice(".", 0).substr(4).replace("-", "+").replace("_", "/") + "=".repeat((4 - (given.get_slice(".", 0).length() - 4) % 4) % 4)))
		if not given.ends_with("s%d" % signature) or _clock.now() >= int(str(claims[4])) * 1000:
			return _no(401, "user_token_invalid")
		user = claims[1]
	if headers.has("Inlet-Participant"):
		for device: Dictionary in devices:
			if device["secret"] == headers["Inlet-Participant"] and (device["claimed_by"] == "" or device["claimed_by"] == user):
				device["used"] = true
				if user == "":
					return {"owner": device["id"]}
				_claim(device, "u:" + user)
				device["claimed_by"] = user
				return {"owner": "u:" + user}
		return _no(401, "participant_invalid")
	return {"owner": "" if user == "" else "u:" + user}


## What a device wrote is `owner`'s from now on, and its secret serves nobody else.
func _claim(device: Dictionary, owner: String) -> void:
	for all: Array[Dictionary] in [conversations, stored, uploads]:
		for one: Dictionary in all:
			if one["owner"] == device["id"]:
				one["owner"] = owner
	if blocked.erase(device["id"]):
		blocked[owner] = true
	device["claimed_by"] = "somebody"


func _new_device() -> Dictionary:
	var device := {"id": _id("dev"), "secret": "isp_" + Text.uuid_v4().replace("-", ""), "used": false, "claimed_by": ""}
	devices.append(device)
	return device


func _wrong(body: Dictionary, is_opening: bool) -> String:
	for field: String in body:
		if not OPENING.has(field) or (not is_opening and ONLY_AN_OPENING.has(field)):
			return "unknown_field"
	var is_right: bool = Text.normalize_uuid(str(body.get("messageId"))) != "" and body.get("text") is String and body.get("attributes", {}) is Dictionary and body.get("context", {}) is Dictionary
	return "" if is_right and body.get("subject", "") is String else "validation_failed"


static func _content_of(body: Dictionary) -> String:
	var ids := Json.list_of(body, "attachmentIds").duplicate()
	ids.sort()
	return Json.write([body["text"], body.get("subject"), body.get("email"), body.get("name"), ids])


func _open_one(proven: String, body: Dictionary) -> Dictionary:
	var wrong := _wrong(body, true)
	if wrong != "":
		return _no(400, wrong)
	var owner := proven
	var secret: Variant = null
	var content := "opening" + _content_of(body)
	for one: Dictionary in stored:
		if one["message_id"] != body["messageId"]:
			continue
		if one["owner"] != owner:
			var lost: Array[Dictionary] = devices.filter(func(device: Dictionary) -> bool: return device["id"] == one["owner"] and not device["used"] and device["claimed_by"] == "")
			if lost.is_empty() or one["content"] != content:
				continue
			if owner != "":
				_claim(lost[0], owner)
			else:
				owner = lost[0]["id"]
				lost[0]["secret"] = "isp_" + Text.uuid_v4().replace("-", "")
				secret = lost[0]["secret"]
		if one["content"] != content:
			return _no(409, "message_id_reused")
		return {"conversation": _view(_end(str(one["conversation"]))), "entry": one["entry"], "participantSecret": secret}
	if blocked.has(owner):
		return _no(403, "support_blocked")
	if owner == "":
		var device := _new_device()
		owner = device["id"]
		secret = device["secret"]
	var begun := _begin(owner, body, null)
	var entry := _write(owner, begun, body, content)
	if entry.has("code"):
		return entry
	conversations.append(begun)
	return {"conversation": _view(begun), "entry": entry, "participantSecret": secret}


func _begin(owner: String, body: Dictionary, continues: Variant) -> Dictionary:
	return {
		"id": _id("cnv"), "number": conversations.size() + 1, "subject": body.get("subject", str(body["text"]).get_slice("\n", 0).left(80)), "owner": owner, "state": "open", "is_closed": false,
		"is_held": is_holding and owner.begins_with("dev"), "continues": continues, "epoch": 1, "read": 0, "entries": [], "merged_into": "", "rating": null,
	}


func _write(owner: String, to_one: Dictionary, body: Dictionary, content: String) -> Dictionary:
	var files: Array[Dictionary] = []
	for id: String in body.get("attachmentIds", []):
		var found: Array[Dictionary] = uploads.filter(func(one: Dictionary) -> bool: return one["id"] == id and one["owner"] == owner and not one["used"] and _clock.now() - int(str(one["at"])) < HOUR)
		if found.is_empty():
			return _no(404, "attachment_not_found")
		files.append(found[0])
	var shown: Array[Dictionary] = []
	for file: Dictionary in files if not to_one["is_held"] else []:
		file["used"] = true
		shown.append({"id": file["id"], "name": "x.png", "type": "image/webp", "bytes": 3, "width": 1, "height": 1})
	var entries: Array = to_one["entries"]
	var entry := {"id": _id("ent"), "position": entries.size() + 1, "kind": "message", "at": _clock.iso(), "text": body["text"], "markdown": null, "author": null, "messageId": body["messageId"], "attachments": shown}
	entries.append(entry)
	to_one["state"] = "open"
	stored.append({"owner": owner, "message_id": body["messageId"], "content": content, "conversation": to_one["id"], "entry": entry, "continues": to_one["continues"], "body": body})
	return entry


func _send(owner: String, id: String, body: Dictionary) -> Dictionary:
	var wrong := _wrong(body, false)
	if wrong != "":
		return _no(400, wrong)
	if owner == "":
		return _no(404, "conversation_not_found")
	for one: Dictionary in stored:
		if one["message_id"] == body["messageId"] and one["owner"] == owner:
			if one["content"] != _content_of(body):
				return _no(409, "message_id_reused")
			return {"conversation": _view(_end(str(one["conversation"]))), "entry": one["entry"], "continues": one["continues"]}
	if blocked.has(owner):
		return _no(403, "support_blocked")
	var there := _own(owner, id)
	if there.is_empty():
		return _no(404, "conversation_not_found")
	var continues: Variant = null
	if there["is_closed"]:
		continues = there["id"]
		there = _begin(owner, body, continues)
		conversations.append(there)
	var entry := _write(owner, there, body, _content_of(body))
	return entry if entry.has("code") else {"conversation": _view(there), "entry": entry, "continues": continues}


func _upload(one: Dictionary, proven: String, id: String) -> Dictionary:
	if one["method"] == HTTPClient.METHOD_DELETE:
		uploads = uploads.filter(func(each: Dictionary) -> bool: return each["id"] != id or each["owner"] != proven or each["used"])
		return {}
	if blocked.has(proven):
		return _no(403, "support_blocked")
	if are_images_refused and not proven.begins_with("u:"):
		return _no(429, "rate_limit_exceeded", 600.0)
	var device := _new_device() if proven == "" else {}
	var upload := {"id": _id("sat"), "owner": proven if proven != "" else str(device["id"]), "used": false, "at": _clock.now(), "form": one["body"]}
	uploads.append(upload)
	return {"attachment": {"id": upload["id"], "name": "x.png", "width": 1, "height": 1}, "participantSecret": device.get("secret")}


func _end(id: String) -> Dictionary:
	for one: Dictionary in conversations:
		if one["id"] == id:
			return one if one["merged_into"] == "" else _end(str(one["merged_into"]))
	return {}


func _own(owner: String, id: String) -> Dictionary:
	var one := _end(id)
	return one if owner != "" and not one.is_empty() and one["owner"] == owner else {}


func _view(one: Dictionary) -> Dictionary:
	var entries: Array = one["entries"]
	return {
		"id": one["id"], "number": one["number"], "subject": one["subject"], "state": one["state"], "writable": not one["is_closed"] and not blocked.has(one["owner"]), "createdAt": _clock.iso(0),
		"unread": entries.filter(func(entry: Dictionary) -> bool: return entry["kind"] == "reply" and entry["position"] > one["read"]).size(),
		"continues": one["continues"], "lastEntry": entries.slice(-1).map(_shown).pop_back(), "rating": one["rating"],
	}


static func _shown(entry: Dictionary) -> Dictionary:
	var files := Json.list_of(entry, "attachments").map(func(file: Dictionary) -> Dictionary:
		var copy := file.duplicate()
		copy.erase("file")
		return copy)
	return entry.merged({"attachments": files}, true)


func _list(owner: String, cursor: String) -> Dictionary:
	var all: Array = conversations.filter(func(one: Dictionary) -> bool: return owner != "" and one["owner"] == owner and one["merged_into"] == "").map(_view)
	all.reverse()
	var list := {"canWrite": not blocked.has(owner), "conversations": all}
	var now := Text.sha256_hex(Json.write(list)).left(20)
	return {"notModified": true, "polls": {"shownSeconds": 5, "foregroundSeconds": 60}} if cursor == now else list.merged({"cursor": now, "polls": {"shownSeconds": 5, "foregroundSeconds": 60}})


func _read_one(owner: String, id: String, cursor: String) -> Dictionary:
	var one := _own(owner, id)
	if one.is_empty():
		return _no(404, "conversation_not_found")
	var entries: Array = one["entries"]
	var now := "%s.%d.%s" % [one["epoch"], entries.size(), Text.sha256_hex(Json.write(_view(one))).left(20)]
	var polls := {"shownSeconds": 5, "foregroundSeconds": 60}
	if cursor == now:
		return {"notModified": true, "polls": polls}
	var is_whole := cursor.get_slice(".", 0) != str(one["epoch"])
	return {"cursor": now, "restart": is_whole, "polls": polls, "conversation": _view(one), "entries": entries.slice(0 if is_whole else cursor.get_slice(".", 1).to_int()).map(_shown), "more": false}


func _id(prefix: String) -> String:
	_count += 1
	return "%s_%d" % [prefix, _count]
