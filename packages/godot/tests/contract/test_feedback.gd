extends "res://tests/feedback_case.gd"
## The feedback module against a real Inlet, with the form of every type of question, read back with the secret key.

var url := OS.get_environment("INLET_TEST_URL")
var key := OS.get_environment("INLET_TEST_PUBLISHABLE")
var database := OS.get_environment("INLET_TEST_FEEDBACK")
var secret: Inlet.Core.Requests


func before() -> void:
	clean()
	inlet = Inlet.new()
	feedback = inlet.feedback
	games.append(inlet)
	check(inlet.setup({"base_url": url, "publishable_key": key, "version": "1.0.0"}), "setup")
	check(feedback.init({"database_id": database}), "init")
	tree.root.add_child(inlet)
	secret = Inlet.Core.Requests.new(inlet, url, OS.get_environment("INLET_TEST_SECRET"))


func after() -> void:
	secret.close()
	await super()


func _read(path: String) -> Dictionary:
	var answer := await secret.send(HTTPClient.METHOD_GET, path, {}, PackedByteArray(), 10.0)
	var body: Variant = answer["body"]
	return body if body is Dictionary else {}


func _stored(id: String) -> Dictionary:
	return await _read("/v1/feedback-databases/%s/submissions/%s" % [database, id])


func test_every_type_of_question_and_two_pictures_are_stored_as_given() -> void:
	inlet.set_user_id("player-9")
	var one := await session({"client_context": {"Level": 3}})
	one.set_answer("el_000000000002", {"option_id": "op_bbbbbbbbbbbb"})
	one.set_answer("el_000000000003", {"option_ids": ["op_dddddddddddd", "op_ffffffffffff"]})
	check(one.next(), str(one.get_snapshot()["validation"]))
	one.set_answer("el_000000000004", {"value": "  The key is lost 😀\nbehind the door  "})
	one.set_answer("el_000000000005", {"value": "a@b.co"})
	var image := Image.create_empty(640, 360, false, Image.FORMAT_RGB8)
	image.fill(Color.GREEN)
	var added: Dictionary = await one.add_screenshot("el_000000000006", image)
	check_equal(added["ok"], true, str(added))
	var more: Dictionary = await one.add_screenshot("el_000000000006", png(16))
	check_equal(more["ok"], true, str(more))
	var result: Dictionary = await one.submit()
	check_equal(result["status"], "accepted", str(result))
	var stored := await _stored(Json.text_of(result, "submission_id"))
	var answers := Json.dictionary_of(stored, "answers")
	check_equal(Json.dictionary_of(answers, "el_000000000004").get("value"), "The key is lost 😀\nbehind the door")
	check_equal(Json.dictionary_of(answers, "el_000000000003").get("optionIds"), ["op_dddddddddddd", "op_ffffffffffff"])
	check_equal(Json.list_of(Json.dictionary_of(answers, "el_000000000006"), "attachmentIds").size(), 2)
	check_equal(Json.dictionary_of(stored, "clientContext"), {"Level": 3})
	check_equal(Json.text_of(stored, "userId"), "player-9")
	check_equal((await one.submit())["status"], "duplicate")


func test_a_finalization_sent_again_is_one_submission() -> void:
	var one := await session()
	one.set_answer("el_000000000002", {"option_id": "op_aaaaaaaaaaaa"})
	feedback._pacer.paused(1000.0)
	check_equal((await one.submit())["status"], "pending")
	var entry: InletFeedback.Entry = feedback._queue[0]
	var kept: Dictionary = inlet._core.store.read(entry.key)
	online()
	check(await until(func() -> bool: return one.get_snapshot()["status"] == "submitted", 10.0), "sent")
	var first: String = Json.text_of(Json.dictionary_of(one.get_snapshot(), "result"), "submission_id")
	# As a game whose answer was lost: the same is still waiting.
	inlet._core.store.write(entry.key, kept)
	feedback._runs_looked_at()
	check(await until(func() -> bool: return waiting().is_empty(), 10.0), "answered")
	var list := await _read("/v1/feedback-databases/%s/submissions?limit=100" % database)
	var found := 0
	for name: String in list:
		if list[name] is Array:
			for each: Dictionary in list[name]:
				found += 1 if each.get("id") == first else 0
	check_equal(found, 1, str(list))


func test_the_server_decides_what_the_sdk_decides() -> void:
	var one := await session()
	check_equal((await one.submit())["status"], "invalid")
	var form: Dictionary = await feedback.get_form()
	check_equal(form["ok"], true, str(form))


func test_a_screenshot_that_is_removed_is_released() -> void:
	var one := await session()
	var added: Dictionary = await one.add_screenshot("el_000000000006", png(8))
	check_equal(added["ok"], true, str(added))
	await one.remove_screenshot("el_000000000006", Json.text_of(Json.dictionary_of(added, "value"), "attachment_id"))
	one.set_answer("el_000000000002", {"option_id": "op_aaaaaaaaaaaa"})
	check_equal((await one.submit())["status"], "accepted")


func test_an_intent_that_expired_is_replaced_with_its_pictures_and_an_8k_one_is_made_to_fit() -> void:
	var one := await answered_door()
	var image := Image.create_empty(7680, 4320, false, Image.FORMAT_RGB8)
	image.fill(Color.GREEN)
	var added: Dictionary = await one.add_screenshot("el_000000000006", image)
	check_equal(added["ok"], true, str(added))
	var first := str(one._intent["intent_id"])
	# As the thirty minutes going by: the next call renews, and sends the picture again.
	one._let_the_intent_expire(first)
	var result: Dictionary = await one.submit()
	check_equal(result["status"], "accepted", str(result))
	check(str(one._intent["intent_id"]) != first, "the same intent")
	var stored := await _stored(Json.text_of(result, "submission_id"))
	var answers := Json.dictionary_of(stored, "answers")
	var ids := Json.list_of(Json.dictionary_of(answers, "el_000000000006"), "attachmentIds")
	check_equal(ids.size(), 1)
	var files := Json.list_of(stored, "attachments")
	check_equal(files.size(), 1, str(stored.keys()))
	if files.size() == 1:
		var file: Dictionary = files[0]
		check(Json.whole_of(file, "width") > 0 and Json.whole_of(file, "width") * Json.whole_of(file, "height") <= 25_000_000, str(file))


func answered_door() -> InletFeedbackSession:
	var one := await session()
	one.set_answer("el_000000000002", {"option_id": "op_bbbbbbbbbbbb"})
	check(one.next(), str(one.get_snapshot()["validation"]))
	return one
