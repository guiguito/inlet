extends "res://addons/inlet/core/requests.gd"
## A server that takes every crash report, or says what `next` holds, and keeps what it was asked.

const Allowed := preload("res://tests/allowed.gd")

var bodies: Array[Dictionary] = []
var paths: PackedStringArray = []
## `{status, retry_after, body}`, used once each.
var next: Array[Dictionary] = []


func _init() -> void:
	super(null, "https://inlet.example.com", "ipk_x")


func send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, _seconds: float) -> Dictionary:
	Allowed.hold(method, path, headers, body)
	var tree: SceneTree = Engine.get_main_loop()
	await tree.process_frame
	# Not in the frame that sends, whose time some tests look at.
	var asked: Dictionary = Json.read(body.get_string_from_utf8())
	bodies.append(asked)
	paths.append(path)
	if not next.is_empty():
		var said: Dictionary = next.pop_front()
		return {"status": 0, "reason": "network", "retry_after": 0.0, "body": null, "headers": PackedStringArray()}.merged(said, true)
	var results: Array[Dictionary] = []
	for index: int in Json.list_of(asked, "reports").size() if asked.has("reports") else 1:
		results.append({"ok": true, "index": index, "reportId": "crp_1", "groupId": "cgr_1", "isNewGroup": true, "isRegression": false})
	return {"status": 207 if asked.has("reports") else 201, "reason": "", "retry_after": 0.0, "body": {"results": results} if asked.has("reports") else results[0], "headers": PackedStringArray()}


## The reports, whether they came alone or together.
func reports() -> Array[Dictionary]:
	var all: Array[Dictionary] = []
	for body: Dictionary in bodies:
		if body.has("reports"):
			all.append_array(Array(Json.list_of(body, "reports"), TYPE_DICTIONARY, &"", null))
		else:
			all.append(body)
	return all
