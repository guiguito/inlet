extends "res://tests/feedback_case.gd"
## FR-192 to FR-205, FR-214, GD-070 to GD-073: the controller and its queue.

const FakeClock := preload("res://tests/fake_clock.gd")


func test_a_form_that_is_not_published_is_a_result() -> void:
	server.next = [{"route": "/form", "status": 409, "body": {"error": {"code": "form_not_published", "message": "Closed."}}}]
	await start()
	var first: Dictionary = await feedback.get_form()
	check_equal(error_of(first), "form_not_published")
	check_equal(error_of(await feedback.create_session()), "form_not_published")
	check_equal(server.to("/form").size(), 1, "kept")
	var again: Dictionary = await feedback.refresh_form()
	check_equal(again["ok"], true, str(again))


func test_a_form_that_did_not_come_is_asked_for_again() -> void:
	server.is_off = true
	await start()
	check_equal(error_of(await feedback.get_form()), "network_unavailable")
	server.is_off = false
	var form: Dictionary = await feedback.get_form()
	check_equal(form["ok"], true, str(form))
	var value: Dictionary = form["value"]
	check_equal(value["form_version"], 1)
	check(value.is_read_only(), "read only")
	var pages: Array = value["pages"]
	var page: Dictionary = pages[1]
	check(page.is_read_only(), "read only, however deep")
	check_equal(Json.dictionary_of({"q": page["elements"][1]}, "q")["max_file_bytes"], 1048576)


func test_a_captive_portal_is_not_a_form() -> void:
	server.next = [{"route": "/form", "status": 200, "body": "<html>".to_utf8_buffer()}]
	await start()
	check_equal(error_of(await feedback.get_form()), "network_unavailable")
	check_equal((await feedback.get_form())["ok"], true, "asked again")


func test_a_secret_key_or_a_wrong_database_starts_nothing() -> void:
	expected_errors = []
	await start()
	feedback.close()
	check(not feedback.init({"database_id": "cdb_1"}), "refused")
	check_equal(error_of(await feedback.create_session()), "client_closed")


func test_pages_are_checked_and_answers_survive_going_back() -> void:
	await start()
	var one := await session()
	var seen: Array[Dictionary] = []
	one.changed.connect(func(snapshot: Dictionary) -> void: seen.append(snapshot))
	check_equal(one.get_snapshot()["page_count"], 2)
	check(not one.next(), "required")
	var validation: Dictionary = one.get_snapshot()["validation"]
	check_equal(Json.text_of(Json.dictionary_of(validation, "el_door"), "code"), "missing_required_answer")
	one.set_answer("el_door", DOOR)
	check_equal(one.get_snapshot()["validation"], {}, "cleared as it is corrected")
	check(one.next(), "on")
	one.set_answer("el_words", {"value": "the key is lost"})
	check(one.back(), "back")
	check_equal(one.get_snapshot()["answers"], {"el_door": DOOR, "el_words": {"value": "the key is lost"}})
	check(one.get_snapshot().is_read_only(), "read only")
	check(seen.size() >= 4, "told")
	one.abandon()
	check_equal(one.get_snapshot()["answers"], {}, "gone")
	check_equal((await one.submit())["status"], "failed")
	check_equal(server.to("/submission-intents").size(), 0)


func test_an_intent_is_asked_for_at_the_first_upload_or_submit_and_not_before() -> void:
	await start()
	var one := await answered()
	one.next()
	one.back()
	check_equal(server.to("/submission-intents").size(), 0)
	await one.add_screenshot("el_picture", png())
	check_equal(server.to("/submission-intents").size(), 1)
	var sent: Dictionary = server.asked.back()
	check_equal(sent["headers"]["X-Inlet-Intent-Token"], "tok_1")
	check(str(sent["text"]).contains('name="questionId"'), "the question")
	var result: Dictionary = await one.submit()
	check_equal(result["status"], "accepted")
	check_equal(server.to("/submission-intents").size(), 1)


func test_what_is_sent_is_what_the_contract_names_and_nothing_else() -> void:
	await start({"client_context": {"Level_Name": "crypt", "n": 1}, "identity": false})
	var one := await answered({"client_context": {"n": 2, "My Key": [1.5]}})
	await one.submit()
	var body: Dictionary = server.to("/submit")[0]["body"]
	check_equal(body, {"formVersion": 1, "answers": {"el_door": {"optionId": "op_a"}}, "clientContext": {"Level_Name": "crypt", "n": 2, "My Key": [1.5]}})


func test_the_identity_is_beside_what_a_retry_is_compared_on() -> void:
	await start()
	inlet.set_user_id("player-1")
	var one := await answered()
	await one.submit()
	var body: Dictionary = server.to("/submit")[0]["body"]
	check_equal(body["userId"], "player-1")
	check(str(body["sessionId"]).length() == 36, "a session")
	check(not body.has("installationId"), "analytics is off")
	check(not on_disk("player-1"), "gone once answered")


func test_an_oversized_context_fails_before_any_request() -> void:
	await start()
	var one := await answered({"client_context": {"x": "é".repeat(9000)}})
	var result: Dictionary = await one.submit()
	check_equal(error_of(result), "client_context_too_large")
	check_equal(one.get_snapshot()["status"], "failed")
	check_equal(server.to("/submission-intents").size(), 0)


func test_before_send_may_change_drop_or_break() -> void:
	await start()
	feedback.before_send = func(payload: Dictionary) -> Variant:
		payload["client_context"] = {"hook": true}
		payload["answers"]["el_door"] = {"option_id": "op_b"}
		return payload
	var one := await answered()
	await one.submit()
	var body: Dictionary = server.to("/submit")[0]["body"]
	check_equal(body["answers"], {"el_door": {"optionId": "op_b"}})
	check_equal(body["clientContext"], {"hook": true})
	feedback.before_send = func(_payload: Dictionary) -> Variant: return null
	var two := await answered()
	check_equal(error_of(await two.submit()), "dropped_by_before_send")
	feedback.before_send = func(_payload: Dictionary) -> Variant: return "yes"
	var three := await answered()
	check_equal(error_of(await three.submit()), "before_send_failed")
	var gone := Object.new()
	feedback.before_send = Callable(gone, "get_class").unbind(1)
	gone.free()
	var four := await answered()
	check_equal(error_of(await four.submit()), "before_send_failed")
	check_equal(server.to("/submit").size(), 1)


func test_a_server_that_refuses_an_answer_keeps_the_session_open() -> void:
	server.next = [{"route": "/submit", "status": 400, "body": {"error": {"code": "validation_failed", "message": "No.", "details": [{"questionId": "el_door", "code": "invalid_option", "message": "No such door."}]}}}]
	await start()
	var one := await answered()
	one.next()
	var result: Dictionary = await one.submit()
	check_equal(result["status"], "invalid")
	check_equal(result["details"], [{"question_id": "el_door", "code": "invalid_option", "message": "No such door."}])
	check_equal(one.get_snapshot()["status"], "editing")
	check_equal(one.get_snapshot()["page_index"], 0)
	check(not waiting().size() > 0, "not queued")
	check_equal((await one.submit())["status"], "accepted")


func test_a_submission_whose_answer_was_lost_is_stored_once() -> void:
	server.lose_answers = 1
	await start()
	var one := await answered()
	var first: Dictionary = await one.submit()
	check_equal(first["status"], "pending")
	check_equal(one.get_snapshot()["status"], "submitting")
	check_equal(waiting().size(), 1, "kept")
	check_equal((await one.submit())["status"], "pending", "a second press")
	online()
	check(await until(func() -> bool: return one.get_snapshot()["status"] == "submitted"), "settled late")
	check_equal(server.stored.size(), 1)
	check_equal(server.to("/submit").size(), 2)
	check_equal(server.to("/submission-intents").size(), 1)
	check(waiting().is_empty(), "removed")
	var last: Dictionary = await one.submit()
	check_equal(last["status"], "duplicate")
	check_equal(last["submission_id"], "sub_1")
	check_equal(server.to("/submit").size(), 2, "from memory")


func test_two_submissions_with_other_answers_cannot_both_leave() -> void:
	server.slow = 0.1
	await start()
	var one := await answered()
	var results: Array[Dictionary] = []
	var press := func() -> void: results.append(await one.submit())
	press.call()
	one.set_answer("el_door", {"option_id": "op_b"})
	press.call()
	check(await until(func() -> bool: return results.size() == 2), "both end")
	check_equal(results[0]["status"], "pending", "the second press, at once")
	check_equal(results[1]["status"], "accepted")
	check_equal(server.to("/submit").size(), 1)
	check_equal(server.to("/submit")[0]["body"]["answers"], {"el_door": {"optionId": "op_a"}})


func test_two_uploads_at_once_never_pass_the_count() -> void:
	server.slow = 0.05
	await start()
	var one := await answered()
	var results: Array[Dictionary] = []
	var add := func() -> void: results.append(await one.add_screenshot("el_picture", png()))
	add.call()
	add.call()
	add.call()
	check_equal(one.get_snapshot()["status"], "uploading")
	var submitted: Dictionary = await one.submit()
	check_equal(submitted["status"], "accepted")
	check_equal(results.size(), 3, "submit waited for the uploads")
	check_equal(server.uploads.size(), 2)
	check_equal(server.to("/submit")[0]["body"]["answers"]["el_picture"], {"attachmentIds": ["att_1", "att_2"]})


func test_a_screenshot_is_removed_and_released() -> void:
	await start()
	var one := await answered()
	var added: Dictionary = await one.add_screenshot("el_picture", png())
	check_equal(added["ok"], true, str(added))
	check_equal(added["value"]["attachment_id"], "att_1")
	check_equal(one.get_snapshot()["screenshots"]["el_picture"]["remaining"], 1)
	await one.remove_screenshot("el_picture", "att_1")
	check(not Json.dictionary_of(one.get_snapshot(), "answers").has("el_picture"), "no answer")
	var released: Dictionary = server.asked.back()
	check_equal(released["method"], HTTPClient.METHOD_DELETE)
	check(str(released["path"]).ends_with("/attachments/att_1"), "released")


func test_a_file_that_is_too_large_is_refused_before_a_request() -> void:
	await start()
	var one := await answered()
	var large := png()
	large.resize(12 * 1024 * 1024)
	check_equal(error_of(await one.add_screenshot("el_picture", large)), "file_too_large")
	var path := "user://large.png"
	var file := FileAccess.open(path, FileAccess.WRITE)
	file.store_buffer(large)
	file.close()
	check_equal(error_of(await one.add_screenshot("el_picture", path)), "file_too_large")
	DirAccess.remove_absolute(path)
	check_equal(error_of(await one.add_screenshot("el_picture", "GIF89a".to_utf8_buffer())), "unsupported_image_format")
	check_equal(error_of(await one.add_screenshot("el_picture", "user://nothing.png")), "unsupported_image_format")
	check_equal(error_of(await one.add_screenshot("el_picture", 5)), "unsupported_image_format")
	check_equal(error_of(await one.add_screenshot("el_door", png())), "unknown_question")
	check_equal(server.to("/submission-intents").size(), 0)


func test_an_image_and_a_texture_are_encoded_and_nothing_of_them_is_written() -> void:
	await start()
	var one := await answered()
	var image := Image.create_empty(32, 32, false, Image.FORMAT_RGBA8)
	check_equal((await one.add_screenshot("el_picture", image))["ok"], true, "an image")
	check_equal((await one.add_screenshot("el_picture", ImageTexture.create_from_image(image)))["ok"], true, "a texture")
	for name: String in DirAccess.get_files_at(FOLDER):
		check(not name.begins_with("submission"), name)


func test_an_intent_that_ran_out_is_replaced_and_its_picture_sent_again() -> void:
	await start()
	server.intent_lasts = 120.0
	var one := await answered()
	await one.add_screenshot("el_picture", png())
	var gone := await answered({"retain_screenshot_bytes": false})
	await gone.add_screenshot("el_picture", png())
	var clock := FakeClock.new()
	clock.ms = int(Time.get_unix_time_from_system() * 1000.0) + 600_000
	clock.seconds = 1e9
	inlet._core.clock = clock
	var result: Dictionary = await one.submit()
	check_equal(result["status"], "accepted")
	check_equal(server.stored.size(), 1)
	var body: Dictionary = server.to("/submit")[0]["body"]
	check_equal(body["answers"]["el_picture"], {"attachmentIds": ["att_3"]})
	check_equal(server.uploads[2]["intent"], "int_3")
	await gone.submit()
	check_equal(gone.get_snapshot()["screenshots"]["el_picture"]["lost"], 1)


func test_a_picture_is_not_lost_when_the_network_fails_as_the_intent_is_renewed() -> void:
	await start()
	var one := await answered()
	await one.add_screenshot("el_picture", png())
	inlet._core.identity.session_id(true)
	one._let_the_intent_expire("int_1")
	server.next = [{"route": "int_2/attachments", "status": 0}]
	var first: Dictionary = await one.submit()
	check_equal(error_of(first), "network_unavailable")
	check_equal(Json.dictionary_of(one.get_snapshot(), "screenshots")["el_picture"]["lost"], 0)
	var second: Dictionary = await one.submit()
	check_equal(second["status"], "accepted")
	check_equal(server.to("/submit")[0]["body"]["answers"]["el_picture"], {"attachmentIds": ["att_2"]})


func test_an_intent_the_server_says_ran_out_is_not_used_again() -> void:
	await start()
	var one := await answered()
	server.next = [{"route": "/submit", "status": 410, "body": {"error": {"code": "intent_expired", "message": "Gone."}}}]
	var result: Dictionary = await one.submit()
	check_equal(error_of(result), "intent_expired")
	check_equal(one.get_snapshot()["status"], "expired")
	check_equal((await one.submit())["status"], "accepted")
	check_equal(server.intents, 2)


func test_a_clock_that_is_a_day_ahead_keeps_one_intent() -> void:
	await start()
	server.intent_lasts = -86400.0
	var one := await answered()
	await one.add_screenshot("el_picture", png())
	await one.add_screenshot("el_picture", png())
	check_equal((await one.submit())["status"], "accepted")
	check_equal(server.intents, 1)


func test_what_was_queued_leaves_after_the_game_was_killed() -> void:
	await start()
	var one := await answered()
	server.is_off = true
	check_equal((await one.submit())["status"], "failed", "no intent without a network")
	server.is_off = false
	server.next = [{"route": "/submit", "status": 0}]
	check_equal((await one.submit())["status"], "pending")
	kill()
	await start()
	check(await until(func() -> bool: return server.stored.size() == 1), "sent by the next run")
	check(await until(func() -> bool: return waiting().is_empty()), "removed")
	check_equal(server.to("/submit").size(), 2)


func test_two_runs_at_once_leave_each_others_submissions() -> void:
	server.next = [{"route": "/submit", "status": 503, "retry_after": 30.0}]
	await start()
	var one := await answered()
	check_equal((await one.submit())["status"], "pending")
	var first := inlet
	await start()
	await frames(5)
	check_equal(server.to("/submit").size(), 1, "the other run lives")
	first.feedback._pacer.answered()
	first.feedback._rested()
	check(await until(func() -> bool: return server.stored.size() == 1), "its own")


func test_a_429_waits_and_says_pending() -> void:
	server.next = [{"route": "/submit", "status": 429, "retry_after": 30.0}]
	await start()
	var one := await answered()
	check_equal((await one.submit())["status"], "pending")
	check(feedback._pacer.seconds_left() >= 30.0, "waits")
	await feedback.flush(1.0)
	check_equal(server.to("/submit").size(), 1)


func test_a_submission_a_week_old_is_dropped_whatever_database_it_is_for() -> void:
	server.is_off = false
	server.next = [{"route": "/submit", "status": 500}]
	await start()
	var one := await answered()
	await one.submit()
	var key: String = waiting()[0]
	var old: Dictionary = inlet._core.store.read(key)
	old["queued_at"] = old["queued_at"] - 8 * 24 * 3600 * 1000
	kill()
	await start({"database_id": "fdb_otherotherot"})
	inlet._core.store.write(key, old, true)
	feedback._runs_looked_at()
	check(waiting().is_empty(), "dropped")
	check_equal(server.to("/submit").size(), 1)


func test_a_week_old_submission_of_this_run_ends_the_session() -> void:
	server.next = [{"route": "/submit", "status": 500}]
	await start()
	var one := await answered()
	await one.submit()
	feedback._queue[0].queued_at -= 8 * 24 * 3600 * 1000
	online()
	check(await until(func() -> bool: return one.get_snapshot()["status"] == "failed"), "told")
	check_equal(error_of(one.get_snapshot()), "network_unavailable")
	check(waiting().is_empty(), "removed")


func test_at_most_twenty_wait_and_the_oldest_goes() -> void:
	server.next = [{"route": "/submit", "status": 429, "retry_after": 30.0}]
	await start()
	var first := await answered()
	await first.submit()
	for at: int in 20:
		await (await answered()).submit()
	check_equal(waiting().size(), 20)
	check_equal(first.get_snapshot()["status"], "failed")


func test_forgetting_leaves_the_installation_in_no_submission() -> void:
	server.next = [{"route": "/submit", "status": 429, "retry_after": 30.0}]
	await start()
	inlet._core.identity.set_analytics_on(true)
	var installation: String = inlet._core.identity.installation_id_for(&"feedback")
	await (await answered()).submit()
	check(on_disk(installation), "queued with it")
	inlet._core.identity.forget()
	inlet._core.store.finish()
	for name: String in DirAccess.get_files_at(FOLDER):
		check(not (name.begins_with("submission") and FileAccess.get_file_as_string(FOLDER + name).contains(installation)), name)
	online()
	check(await until(func() -> bool: return server.stored.size() == 1), "sent")
	var again: Dictionary = server.to("/submit")[1]["body"]
	check(not again.has("installationId"), "without it")


func test_leaving_the_scene_during_submit_still_delivers() -> void:
	server.slow = 0.05
	await start()
	var scene := Scene.new()
	scene.session = await answered()
	tree.root.add_child(scene)
	var ended: Array[bool] = []
	scene.press(ended)
	scene.free()
	check(await until(func() -> bool: return server.stored.size() == 1), "delivered")
	check(await until(func() -> bool: return waiting().is_empty()), "removed")
	check(ended.is_empty(), "the scene's own coroutine went with it")


func test_dropping_the_session_and_closing_the_module_end_the_coroutine() -> void:
	server.slow = 0.05
	await start()
	var results: Array[Dictionary] = []
	var press := func(one: InletFeedbackSession) -> void: results.append(await one.submit())
	press.call(await answered())
	check(await until(func() -> bool: return server.stored.size() == 1 and results.size() == 1), "delivered with nobody holding it")
	press.call(await answered())
	await until(func() -> bool: return server.to("/submit").size() == 2)
	feedback.close()
	check(await until(func() -> bool: return results.size() == 2), "ends")
	check(await until(func() -> bool: return server.stored.size() == 2), "what was queued leaves")
	var later: Dictionary = await (await_nothing()).call()
	check_equal(error_of(later), "client_closed")


func await_nothing() -> Callable:
	return func() -> Dictionary: return await feedback.get_form()


func test_closing_while_the_intent_is_asked_for_ends_the_submit() -> void:
	server.slow = 0.05
	await start()
	var one := await answered()
	var results: Array[Dictionary] = []
	var press := func() -> void: results.append(await one.submit())
	press.call()
	feedback.close()
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(error_of(results[0]), "client_closed")


func test_leaving_the_game_ends_what_waits() -> void:
	server.slow = 0.2
	await start()
	var one := await answered()
	var results: Array[Dictionary] = []
	var press := func() -> void: results.append(await one.submit())
	press.call()
	await until(func() -> bool: return server.to("/submit").size() == 1)
	tree.root.remove_child(inlet)
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(results[0]["status"], "pending")
	check_equal(inlet._core.store.keys("submission-").size(), 1, "kept for the next run")
	# The server that is none still has its answer to give.
	await tree.create_timer(0.3).timeout


# --- Closed, started again, and called back ---


func test_closed_while_a_submit_waits_nothing_leaves() -> void:
	server.slow = 0.05
	await start()
	var one := await answered()
	# With an intent already, so that nothing but the upload is waited for.
	await one.add_screenshot("el_picture", png())
	var results: Array[Dictionary] = []
	var add := func() -> void: await one.add_screenshot("el_picture", png())
	var press := func() -> void: results.append(await one.submit())
	add.call()
	press.call()
	feedback.close()
	check(feedback.init({"database_id": "fdb_otherotherot"}), "init")
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(error_of(results[0]), "client_closed")
	await tree.create_timer(0.3).timeout
	check_equal(server.to("/submit").size(), 0, "nothing for either database")


func test_closed_without_a_new_start_nothing_leaves_without_its_picture() -> void:
	server.slow = 0.05
	await start()
	var one := await answered()
	# With an intent already, so that nothing but the upload is waited for.
	await one.add_screenshot("el_picture", png())
	var results: Array[Dictionary] = []
	var add := func() -> void: await one.add_screenshot("el_picture", png())
	var press := func() -> void: results.append(await one.submit())
	add.call()
	press.call()
	feedback.close()
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(error_of(results[0]), "client_closed")
	check_equal(error_of(await one.add_screenshot("el_picture", png())), "client_closed")
	await tree.create_timer(0.3).timeout
	check_equal(server.to("/submit").size(), 0)


func test_a_hook_that_closes_the_module_sends_nothing() -> void:
	await start()
	feedback.before_send = func(payload: Dictionary) -> Variant:
		feedback.close()
		return payload
	var one := await answered()
	check_equal(error_of(await one.submit()), "client_closed")
	check_equal(waiting().size(), 0)


func test_what_is_queued_does_not_change_afterwards() -> void:
	server.lose_answers = 1
	await start()
	var held := {}
	var node := Node.new()
	feedback.before_send = func(payload: Dictionary) -> Variant:
		payload["client_context"] = {"node": node, "n": 1.0}
		held["payload"] = payload
		return payload
	var one := await answered()
	check_equal((await one.submit())["status"], "pending")
	node.free()
	var payload: Dictionary = held["payload"]
	payload["answers"]["el_door"] = {"option_id": "op_b"}
	payload["client_context"]["n"] = 2
	online()
	check(await until(func() -> bool: return one.get_snapshot()["status"] == "submitted"), str(one.get_snapshot()["error"]))
	check_equal(server.stored.size(), 1)


func test_who_pressed_is_read_at_the_press() -> void:
	server.slow = 0.05
	await start()
	inlet.set_user_id("first")
	var one := await answered()
	var results: Array[Dictionary] = []
	var press := func() -> void: results.append(await one.submit())
	press.call()
	inlet.set_user_id("second")
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(Json.dictionary_of(server.to("/submit")[0], "body").get("userId"), "first")


func test_an_upload_that_fails_while_submit_waits_is_said() -> void:
	server.slow = 0.05
	await start()
	var one := await answered()
	server.next = [{"route": "/attachments", "status": 500, "body": {"error": {"code": "internal_error", "message": "No."}}}]
	var results: Array[Dictionary] = []
	var add := func() -> void: await one.add_screenshot("el_picture", png())
	var press := func() -> void: results.append(await one.submit())
	add.call()
	press.call()
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(results[0]["status"], "failed")
	check_equal(error_of(results[0]), "internal_error")
	check_equal(server.to("/submit").size(), 0)
	check_equal(one.get_snapshot()["status"], "failed")
	check_equal((await one.submit())["status"], "accepted")
	check_equal(server.to("/submit")[0]["body"]["answers"], {"el_door": {"optionId": "op_a"}}, "without it")


func test_closing_stops_a_picture_that_is_being_made() -> void:
	await start()
	var one := await answered()
	var results: Array[Dictionary] = []
	var image := Image.create_empty(4000, 4000, false, Image.FORMAT_RGBA8)
	var add := func() -> void: results.append(await one.add_screenshot("el_picture", image))
	add.call()
	feedback.close()
	check_equal(feedback._jobs.size(), 0, "no thread is left")
	check_equal(results.size(), 1)
	check_equal(error_of(results[0]), "client_closed")


func test_a_form_of_a_closed_module_is_not_given_to_the_next() -> void:
	server.slow = 0.1
	await start()
	var results: Array[Dictionary] = []
	var ask := func() -> void: results.append(await feedback.get_form())
	ask.call()
	feedback.close()
	check(feedback.init({"database_id": DATABASE}), "init")
	var form: Dictionary = await feedback.get_form()
	check_equal(form["ok"], true, str(form))
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(error_of(results[0]), "client_closed")
	check_equal((await feedback.get_form())["ok"], true)


func test_a_refresh_reads_anew_and_an_older_read_sets_nothing() -> void:
	await start()
	var newer := FakeFeedback.FORM.duplicate(true)
	newer["formVersion"] = 2
	server.next = [{"route": "/form", "status": 200, "body": newer}, {"route": "/form", "status": 409, "body": {"error": {"code": "form_not_published", "message": "No."}}}]
	server.slow = 0.1
	var results: Array[Dictionary] = []
	var ask := func() -> void: results.append(await feedback.get_form())
	ask.call()
	server.slow = 0.0
	var fresh: Dictionary = await feedback.refresh_form()
	check_equal(fresh["ok"], true, str(fresh))
	check(await until(func() -> bool: return results.size() == 1), "ends")
	var kept: Dictionary = await feedback.get_form()
	check_equal(kept["ok"], true, str(kept))
	check_equal(server.to("/form").size(), 2)


func test_an_answer_that_is_no_dictionary_is_refused_and_empties_nothing() -> void:
	await start()
	var one := await answered()
	one.set_answer("el_words", {"value": "kept"})
	one.set_answer("el_words", "text")
	one.set_answer("el_door", 3)
	check_equal(one.get_snapshot()["answers"], {"el_door": DOOR, "el_words": {"value": "kept"}})


func test_a_handler_of_the_outcome_may_answer_and_submit_again() -> void:
	server.next = [{"route": "/submit", "status": 400, "body": {"error": {"code": "validation_failed", "message": "No.", "details": [{"questionId": "el_door", "code": "invalid_option", "message": "No."}]}}}]
	await start()
	var one := await answered()
	var results: Array[Dictionary] = []
	var done: Array[bool] = [false]
	one.changed.connect(func(snapshot: Dictionary) -> void:
		if snapshot["status"] == "editing" and not done[0]:
			done[0] = true
			one.set_answer("el_door", {"option_id": "op_b"})
			results.append(await one.submit()))
	var first: Dictionary = await one.submit()
	check_equal(first["status"], "invalid")
	check(await until(func() -> bool: return results.size() == 1), "ends")
	check_equal(results[0]["status"], "accepted")
	check_equal(Json.dictionary_of(server.to("/submit")[1], "body")["answers"], {"el_door": {"optionId": "op_b"}})
	check_equal(one.get_snapshot()["status"], "submitted")
	# Or the session holds the handler that holds it.
	one.abandon()


func test_the_bytes_that_were_given_are_the_sessions_own() -> void:
	await start()
	var one := await answered()
	var bytes := png()
	await one.add_screenshot("el_picture", bytes)
	bytes.fill(0)
	var held: Dictionary = one._retained.values()[0]
	check_equal(held["bytes"], png(), "a copy")


func test_a_form_version_of_another_type_is_a_result() -> void:
	await start()
	check_equal(error_of(await feedback.create_session({"form_version": "1"})), "form_version_unknown")


func test_a_hook_that_breaks_or_waits_has_failed() -> void:
	expected_errors = ["Invalid access", "Invalid call"]
	await start()
	feedback.before_send = func(payload: Dictionary) -> Variant: return payload["nothing"]["at_all"]
	check_equal(error_of(await (await answered()).submit()), "before_send_failed")
	feedback.before_send = func(payload: Dictionary) -> Variant:
		await tree.process_frame
		return payload
	check_equal(error_of(await (await answered()).submit()), "before_send_failed")
	check_equal(server.to("/submit").size(), 0)


func test_details_that_are_no_dictionaries_leave_nothing_submitting() -> void:
	server.next = [{"route": "/submit", "status": 400, "body": {"error": {"code": "validation_failed", "message": "No.", "details": ["x", 3, null]}}}]
	await start()
	var one := await answered()
	var result: Dictionary = await one.submit()
	check_equal(result["status"], "invalid")
	check_equal(one.get_snapshot()["status"], "editing")


func test_a_session_is_of_the_main_thread() -> void:
	await start()
	var one := await answered()
	var given: Array[Dictionary] = []
	var thread := Thread.new()
	thread.start(func() -> void:
		one.set_answer("el_door", {"option_id": "op_b"})
		one.next()
		one.abandon()
		given.append(await one.submit()))
	await until(func() -> bool: return not thread.is_alive())
	thread.wait_to_finish()
	check_equal(one.get_snapshot()["answers"], {"el_door": DOOR})
	check_equal(one.get_snapshot()["page_index"], 0)
	check_equal(given[0]["status"], "failed")


func test_a_context_that_holds_itself_fails_without_an_error() -> void:
	await start()
	var circle := {"a": 1}
	circle["self"] = circle
	circle["again"] = circle
	feedback.client_context = circle
	var one := await answered({"client_context": circle})
	check_equal(error_of(await one.submit()), "client_context_too_large")
	circle.clear()


func test_a_viewport_texture_without_a_viewport_is_quiet() -> void:
	expected_errors = ["Viewport"]
	await start()
	var one := await answered()
	var ears := Heard.new()
	OS.add_logger(ears)
	check_equal(error_of(await one.add_screenshot("el_picture", ViewportTexture.new())), "unsupported_image_format")
	OS.remove_logger(ears)
	check(not ears.quiet.is_empty() and ears.quiet.all(func(is_quiet: bool) -> bool: return is_quiet), str(ears.quiet))


func test_the_oldest_pushed_out_is_told_pending_and_does_not_hang() -> void:
	server.slow = 0.3
	await start()
	var sessions: Array[InletFeedbackSession] = []
	for at: int in 22:
		sessions.append(await answered())
	var results := {}
	var press := func(at: int) -> void: results[at] = await sessions[at].submit()
	for at: int in 22:
		press.call(at)
		if at < 2:
			await until(func() -> bool: return server.to("/submission-intents").size() == at + 1)
	check(await until(func() -> bool: return results.has(1)), "the one behind the one on its way")
	var second: Dictionary = results[1]
	check_equal(second["status"], "pending")
	check_equal(sessions[1].get_snapshot()["status"], "failed", "not left hanging")
	server.is_off = true


class Heard:
	extends Logger
	const Quiet := preload("res://addons/inlet/core/quiet.gd")
	var quiet: Array[bool] = []

	func _log_error(_function: String, _file: String, _line: int, _code: String, _rationale: String, _editor: bool, _type: int, _traces: Array[ScriptBacktrace]) -> void:
		quiet.append(Quiet.hears(false))


class Scene:
	extends Node
	var session: InletFeedbackSession

	func press(ended: Array[bool]) -> void:
		await session.submit()
		ended.append(true)


func test_an_expiry_that_is_no_time_is_read_without_an_error() -> void:
	await start()
	for text: String in ["", "soon", "2026-13-45T99:99:99.000Z", "2026-02-30T10:00:00Z"]:
		server.intent_expires_at = text
		var one := await answered()
		var result: Dictionary = await one.submit()
		check_equal(result["status"], "accepted", text)


func test_an_answer_to_a_question_that_is_not_there_is_said_at_once() -> void:
	await start()
	var one := await session()
	one.set_answer("el_nothing", {"value": "x"})
	var answers: Dictionary = one.get_snapshot()["answers"]
	check(not answers.has("el_nothing"), "kept")


func test_a_freed_before_send_is_said() -> void:
	var console := preload("res://tests/console.gd").new()
	OS.add_logger(console)
	await start()
	var scene := Label.new()
	feedback.before_send = scene.set_text
	scene.free()
	var one := await answered()
	var result: Dictionary = await one.submit()
	OS.remove_logger(console)
	check_equal(result["status"], "failed")
	check(Array(console.warnings).any(func(text: String) -> bool: return text.contains("feedback before_send belongs")), str(console.warnings))
