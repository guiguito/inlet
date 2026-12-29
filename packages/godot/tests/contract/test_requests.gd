extends "res://tests/test_case.gd"
## The transport against a real Inlet. What it must do when a server misbehaves is in tests/unit/test_requests.gd.

const Health := preload("res://addons/inlet/core/health.gd")
const Clock := preload("res://addons/inlet/core/clock.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Requests := preload("res://addons/inlet/core/requests.gd")

var url := OS.get_environment("INLET_TEST_URL")
var form := "/v1/feedback-databases/%s" % OS.get_environment("INLET_TEST_FEEDBACK")
var node := Node.new()
var requests: Requests


func before() -> void:
	node.process_mode = Node.PROCESS_MODE_ALWAYS
	tree.root.add_child(node)
	requests = Requests.new(node, url, OS.get_environment("INLET_TEST_PUBLISHABLE"))


func after() -> void:
	tree.paused = false
	Engine.time_scale = 1.0
	requests.close()
	node.free()


func test_the_server_says_what_it_serves() -> void:
	var health := Health.new(Clock.new(), requests)
	for capability: String in ["feedback", "crash", "analytics", "config", "support"]:
		check(await health.lists(capability), capability)


func test_an_answer_and_a_refusal_while_the_game_is_paused() -> void:
	tree.paused = true
	Engine.time_scale = 0.0
	var answer := await requests.send(HTTPClient.METHOD_GET, form + "/form", {}, PackedByteArray(), 10.0)
	check_equal(answer["status"], 200)
	var body: Dictionary = answer["body"]
	check(Json.whole_of(body, "formVersion") >= 1, str(body.keys()))
	var stranger := Requests.new(node, url, "ipk_nobody")
	answer = await stranger.send(HTTPClient.METHOD_GET, form + "/form", {}, PackedByteArray(), 10.0)
	check_equal(answer["status"], 401)
	var refusal: Dictionary = answer["body"]
	check(Json.text_of(Json.dictionary_of(refusal, "error"), "code") != "", str(refusal))
	stranger.close()


func test_a_body_in_two_parts() -> void:
	var published: Dictionary = (await requests.send(HTTPClient.METHOD_GET, form + "/form", {}, PackedByteArray(), 10.0))["body"]
	var asked := Json.write({"formVersion": published["formVersion"]}).to_utf8_buffer()
	var intent: Dictionary = (await requests.send(HTTPClient.METHOD_POST, form + "/submission-intents", {}, asked, 10.0))["body"]
	var image := Image.create_empty(16, 16, false, Image.FORMAT_RGB8)
	var parts := Requests.multipart({"questionId": "el_000000000006"}, {"name": "file", "filename": "the \"third\" level.png", "media_type": "image/png", "bytes": image.save_png_to_buffer()})
	var headers: Dictionary = parts["headers"]
	headers["X-Inlet-Intent-Token"] = intent["token"]
	var body: PackedByteArray = parts["body"]
	var answer := await requests.send(HTTPClient.METHOD_POST, "%s/submission-intents/%s/attachments" % [form, intent["intentId"]], headers, body, 10.0)
	check_equal(answer["status"], 201)
	var attachment: Dictionary = answer["body"]
	check(Json.text_of(attachment, "attachmentId") != "", str(attachment))
