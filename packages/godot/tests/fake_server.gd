extends "res://addons/inlet/core/requests.gd"
## A server that serves analytics and config, or what `next` holds for a route, and keeps what it was asked.

const Allowed := preload("res://tests/allowed.gd")

var capabilities := ["crash", "analytics", "config"]
var asked: Array[Dictionary] = []
## `{status, retry_after, body}`, used once each, for requests whose path holds `route`.
var next: Array[Dictionary] = []
## What a fetch of the config answers, when `next` says nothing.
var config: Dictionary = {}
## Seconds before an answer comes.
var slow := 0.0
var is_off := false


func _init() -> void:
	super(null, "https://inlet.example.com", "ipk_x")


func send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, _seconds: float) -> Dictionary:
	Allowed.hold(method, path, headers, body)
	var tree: SceneTree = Engine.get_main_loop()
	var given: Variant = Json.read(body.get_string_from_utf8())
	if slow > 0.0:
		await tree.create_timer(slow).timeout
	await tree.process_frame
	var answer := {"status": 200, "reason": "", "retry_after": 0.0, "body": null, "headers": PackedStringArray()}
	if is_off:
		return answer.merged({"status": 0, "reason": "network"}, true)
	if path == HEALTH:
		answer["body"] = {"status": "ok", "capabilities": capabilities}
		return answer
	asked.append({"path": path, "body": given})
	for at: int in next.size():
		if not next[at].has("route") or path.contains(str(next[at]["route"])):
			var said: Dictionary = next[at]
			next.remove_at(at)
			return answer.merged({"status": 0, "reason": "network"}, true).merged(said, true)
	if path.ends_with("/batch"):
		var batch: Dictionary = given
		answer["body"] = {"accepted": Json.list_of(batch, "events").size(), "duplicates": 0, "rejected": [], "warnings": []}
	elif path.ends_with("/fetch"):
		# Read as the transport reads it: a whole number is one.
		answer["body"] = Json.read(Json.write(config))
	return answer


## The events of every batch that was sent.
func events() -> Array[Dictionary]:
	var all: Array[Dictionary] = []
	for one: Dictionary in asked:
		var path: String = one["path"]
		if path.ends_with("/batch"):
			var body: Dictionary = one["body"]
			all.append_array(Array(Json.list_of(body, "events"), TYPE_DICTIONARY, &"", null))
	return all


func fetches() -> Array[Dictionary]:
	var all: Array[Dictionary] = []
	for one: Dictionary in asked:
		var path: String = one["path"]
		if path.ends_with("/fetch"):
			var body: Dictionary = one["body"]
			all.append(body)
	return all
