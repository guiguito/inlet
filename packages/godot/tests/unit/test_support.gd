extends "res://tests/support_case.gd"
## Messages and reading (GD-080, SU-160 to SU-169). Who they are of is in test_support_people.gd.


func _nothing(_any: Variant = null) -> void:
	pass


# --- Requests ---


func test_nothing_is_asked_for_a_player_who_never_wrote() -> void:
	await start()
	support.changed.connect(_nothing)
	support.conversation("cnv_1").changed.connect(_nothing)
	await done(support.refresh)
	await pass_time(200.0)
	check_equal(server.paths, PackedStringArray())
	# Nor with a function for tokens, until somebody is signed in and the game asks.
	kill()
	await start(with_tokens())
	await pass_time(200.0)
	core.identity.set_user_id("ana")
	await pass_time(200.0)
	check_equal(server.asked.size(), 0)
	support.changed.connect(_nothing)
	await pass_time(3.0)
	check_equal(server.asked.size(), 1)


func test_a_message_is_shown_at_once_and_sent_in_its_order() -> void:
	await start()
	var one := support.open_conversation("one")
	one.send("two")
	one.send("three")
	check_equal(texts(one), ["one", "two", "three"])
	check_equal(statuses(one), ["sending", "sending", "sending"])
	check_equal(listed()[0]["number"], 0)
	check_equal(listed()[0]["subject"], "one")
	await pass_time(5.0)
	check_equal(server.texts(), ["one", "two", "three"])
	check_equal(server.conversations.size(), 1)
	check_equal(statuses(one), ["sent", "sent", "sent"])
	check_equal(kept("message"), [])
	check_equal(listed()[0]["number"], 1)
	# The ID of our own keeps leading to it.
	check_equal(one._at, server.conversations[0]["id"])


func test_a_message_survives_a_killed_game_and_is_sent_once_in_its_order() -> void:
	server.is_off = true
	await start()
	var one := support.open_conversation("one")
	one.send("two")
	await pass_time(2.0)
	kill()
	await start()
	check_equal(listed().size(), 1)
	var again := support.conversation(str(listed()[0]["id"]))
	check_equal(texts(again), ["one", "two"])
	again.send("three")
	server.is_off = false
	server.lose_answers = 1
	await pass_time(30.0)
	check_equal(server.texts(), ["one", "two", "three"])
	check_equal(texts(again), ["one", "two", "three"])
	var bodies := server.to(POST, "/conversations").map(func(asked: Dictionary) -> String: return Json.write(asked["body"]))
	check(bodies.count(bodies[-1]) == bodies.size() and bodies.size() >= 2, "the same body each time")


func test_what_a_message_carries() -> void:
	await start({"attributes": {"plan": "pro", "bad key": 1}, "locale": "fr_CA"})
	core.identity.set_user_id("player-9")
	support.set_attributes({"level": 3, &"won": true, "gone": null, "far": Vector2.ONE})
	var one := support.open_conversation("one\r\nmore", {"subject": "Help", "email": "ana@", "name": "Ana"})
	await pass_time(2.0)
	one.send("two")
	await pass_time(3.0)
	var opening: Dictionary = body(0)
	check_equal(opening["subject"], "Help")
	check_equal(opening["name"], "Ana")
	check(not opening.has("email"), "an address that cannot be one is left out")
	check_equal(opening["attributes"], {"plan": "pro", "level": 3, "won": true})
	check_equal(opening["userId"], "player-9")
	check_equal(opening["sessionId"], core.identity.peek_session_id())
	check(not opening.has("installationId"), "analytics is off")
	var context: Dictionary = opening["context"]
	check_equal(context["app"], {"version": "1.2.0", "build": "7"})
	check_equal(context["locale"], "fr-CA")
	check_equal(Json.dictionary_of(context, "runtime")["name"], "godot")
	check_equal(Json.dictionary_of(context, "sdk")["name"], "inlet-godot")
	var message: Dictionary = body(1)
	check(not message.has("subject") and not message.has("attributes") and not message.has("name"), str(message))
	support.set_attributes({"level": 4, "plan": null})
	one.send("three")
	await pass_time(1.0)
	check_equal(body(2)["attributes"], {"level": 4, "won": true})
	kill()
	await start({"identity": false})
	core.identity.set_user_id("player-9")
	support.open_conversation("x")
	await pass_time(1.0)
	var bare: Dictionary = body(-1)
	check(not bare.has("sessionId") and not bare.has("userId"), str(bare))


func test_before_send_changes_or_drops_a_message() -> void:
	await start({"before_send": func(message: Dictionary) -> Variant:
		if message["text"] == "drop":
			return null
		message["text"] = "changed"
		message.erase("session_id")
		return message})
	var one := support.open_conversation("drop")
	check_equal(texts(one), [])
	check_equal(kept("message"), [])
	one = support.open_conversation("keep")
	check_equal(texts(one), ["changed"])
	await pass_time(2.0)
	check_equal(server.texts(), ["changed"])
	check(not body(0).has("sessionId"), "taken out")


func test_a_message_whose_before_send_broke_is_shown_as_failed() -> void:
	expected_errors = ["Nonexistent function 'nothing_like_it'"]
	var scene := Label.new()
	var broken := func(message: Dictionary) -> Variant:
		var nobody: Variant = null
		@warning_ignore("unsafe_method_access")
		nobody.nothing_like_it()
		return message
	var hooks: Array[Callable] = [broken, scene.set_text, func() -> Variant: return {"text": "x"}, func(_m: Dictionary) -> Variant: return "text", func(_m: Dictionary) -> Variant: return {}, func(_m: Dictionary) -> Variant: return {"text": 5},
		func(_m: Dictionary) -> Variant: return {"text": "  "}, func(_m: Dictionary) -> Variant: return RefCounted.new(), func(m: Dictionary) -> Variant: return m.merged({"text": "x".repeat(10_001)}, true)]
	scene.free()
	await start()
	for hook: Callable in hooks:
		support.before_send = hook
		var one := support.open_conversation("my words")
		check_equal(texts(one), ["my words"])
		check_equal(statuses(one), ["failed"], str(hook))
		check_equal(entry(one, 0)["reason"], "refused")
		check_equal(listed()[0]["subject"], "my words")
		one.discard(str(entry(one, 0)["message_id"]))
		check_equal(texts(one), [])
	kill()
	await start({"before_send": "no function"})
	check_equal(statuses(support.open_conversation("x")), ["failed"])
	await pass_time(30.0)
	check_equal(server.asked.size(), 0)
	check_equal(kept("message"), [])


func test_hooks_that_nest_without_end_or_give_their_own_objects() -> void:
	await start()
	var own := {"text": "one", "attributes": {"a": 1}}
	support.before_send = func(_m: Dictionary) -> Variant: return own
	var one := support.open_conversation("x")
	own["text"] = "two"
	var loop := {}
	loop["loop"] = loop
	support.before_send = func(m: Dictionary) -> Variant: return m.merged({"context": loop}, true)
	var other := support.open_conversation("y")
	check_equal(statuses(other), ["failed"])
	loop.clear()
	await pass_time(1.0)
	check_equal(texts(one), ["one"])
	check_equal(server.texts(), ["one"])


func test_what_is_written_before_the_first_frame_goes_through_the_hooks_set_later() -> void:
	game()
	check(support.init({"database_id": DATABASE}), "init")
	var one := support.open_conversation("early")
	one.send("drop")
	check_equal(texts(one), ["early", "drop"])
	check_equal(kept("message"), [])
	core.identity.set_user_id("ana")
	await pass_time(3.0)
	check_equal(server.paths, PackedStringArray())
	support.attributes = {"plan": "pro"}
	support.before_send = func(message: Dictionary) -> Variant:
		return null if message["text"] == "drop" else message.merged({"text": "late"}, true)
	first_frame()
	check_equal(texts(one), ["late"])
	await pass_time(1.0)
	check_equal(server.texts(), ["late"])
	check_equal(body(0)["attributes"], {"plan": "pro"})


func test_closed_and_started_again_in_one_run() -> void:
	game()
	check(support.init({"database_id": DATABASE}), "init")
	support.open_conversation("for the first")
	support.close()
	check_equal(listed(), [])
	check(support.init({"database_id": "sup_other0000000"}), "init")
	support.open_conversation("for the second")
	support.before_send = func(message: Dictionary) -> Variant: return message.merged({"text": str(message["text"]) + "!"}, true)
	first_frame()
	check_equal(listed().size(), 1)
	await pass_time(2.0)
	check_equal(server.texts(), ["for the second!"])
	check(server.paths[-1].begins_with("/v1/support-databases/sup_other0000000/"), server.paths[-1])
	# What was written for the first waits for it.
	support.close()
	check(support.init({"database_id": DATABASE}), "init")
	support._first_frame()
	await pass_time(2.0)
	check_equal(server.texts(), ["for the second!", "for the first!"])
	check(server.paths[-1].contains(DATABASE), server.paths[-1])
	# And one whose answer comes to a client that was closed is stored once.
	server.travel = func() -> void: await core.wait(1.0)
	support.open_conversation("slow")
	await pass_time(0.5)
	support.close()
	check(support.init({"database_id": DATABASE}), "init")
	support._first_frame()
	await pass_time(20.0)
	check_equal(server.texts().count("slow!"), 1)
	check_equal(kept("message"), [])


func test_a_module_that_has_not_started_gives_what_does_no_harm() -> void:
	game()
	var one := support.open_conversation("x")
	one.send("y")
	one.mark_read()
	one.discard("z")
	one.remove_image("z")
	check_equal(one.add_image(png()), "")
	check_equal(one.get_snapshot(), {"conversation": null, "entries": [], "images": [], "can_rate": false, "rating": null, "status": "idle"})
	check_equal(await done(one.rate.bind("yes")), {"ok": false, "reason": "not-found"})
	check_equal(await done(one.load_image.bind("x")), {"ok": false, "reason": "not-found"})
	one.release()
	await done(support.refresh)
	await done(support.flush.bind(0.1))
	support.set_attributes({"a": 1})
	check_equal(support.get_snapshot(), {"conversations": [], "unread": 0, "can_write": true, "status": "idle"})
	check(support.get_snapshot().is_read_only(), "read-only")
	check_equal(server.paths, PackedStringArray())


# --- Refusals ---


func test_a_413_is_final_and_a_502_of_a_proxy_is_not() -> void:
	await start()
	server.next = [{"route": "/client/conversations", "status": 413, "body": null}, {"route": "/client/conversations", "status": 502, "body": null}, {"route": "/client/conversations", "status": 403, "body": "<html>".to_utf8_buffer()}, {"route": "/client/conversations", "status": 200, "body": "<html>".to_utf8_buffer()}, {"route": "/client/conversations", "status": 200, "body": {}}]
	var one := support.open_conversation("too large")
	var two := support.open_conversation("fine")
	await pass_time(60.0)
	check_equal(entry(one, 0).get("reason"), "refused")
	check_equal(statuses(two), ["sent"])
	check_equal(reasons, PackedStringArray(["refused", "network", "network", "network", "network"]))


func test_a_refusal_is_final_and_the_next_goes_on() -> void:
	await start()
	server.next = [{"route": "/client/conversations", "status": 400, "body": {"error": {"code": "validation_failed"}}}]
	var one := support.open_conversation("one")
	support.open_conversation("two")
	await pass_time(3.0)
	check_equal(statuses(one), ["failed"])
	check_equal(server.texts(), ["two"])
	check_equal(kept("message"), [])


func test_a_429_waits_for_its_time_and_holds_no_other_route() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(1.0)
	server.next = [{"route": "/messages", "status": 429, "retry_after": 30.0, "body": {"error": {"code": "rate_limit_exceeded"}}}]
	one.send("two")
	support.open_conversation("three")
	await pass_time(20.0)
	check_equal(server.texts(), ["one", "three"])
	one.send("four")
	await pass_time(8.0)
	check_equal(server.to(POST, "/messages").size(), 1, "nothing shortens it")
	await pass_time(10.0)
	check_equal(server.texts(), ["one", "two", "four", "three"])


func test_a_deployment_without_support_is_asked_again_after_ten_minutes() -> void:
	server.capabilities = ["feedback"]
	await start()
	support.open_conversation("one")
	await pass_time(300.0)
	check_equal(server.paths, PackedStringArray(["/v1/health"]))
	check_equal(reasons, PackedStringArray(["capability-missing"]))
	check_equal(support.get_snapshot()["status"], "unavailable")
	server.capabilities = ["support"]
	await pass_time(400.0)
	check_equal(server.texts(), ["one"])


func test_a_clock_that_moves_holds_nothing_back() -> void:
	server.is_off = true
	await start()
	support.open_conversation("one")
	await pass_time(3.0)
	clock.ms -= 3600 * 1000 * 24 * 300
	server.is_off = false
	support.open_conversation("two")
	await pass_time(20.0)
	check_equal(server.texts(), ["one", "two"])
	# Written by a clock that was ahead, in a run that died: before what is written since, and gone a week after.
	server.is_off = true
	var ahead := support.open_conversation("ahead")
	await pass_time(1.0)
	kill()
	clock.ms -= 3600 * 1000 * 24 * 20
	game()
	support.init({"database_id": DATABASE})
	support.conversation(ahead._at).send("since")
	first_frame()
	check_equal(texts(support.conversation(ahead._at)), ["ahead", "since"])
	kill()
	clock.ms += 3600 * 1000 * 24 * 8
	await start()
	check_equal(listed(), [])
	check_equal(kept("message"), [])


func test_at_most_twenty_wait_and_the_next_one_fails() -> void:
	server.is_off = true
	await start()
	var one := support.open_conversation("0")
	for number: int in 20:
		one.send(str(number + 1))
	check_equal(statuses(one).count("sending"), 20)
	check_equal(statuses(one)[-1], "failed")
	server.is_off = false
	await pass_time(30.0)
	check_equal(server.texts().size(), 20)
	check_equal(texts(one)[-1], "20")


func test_a_blocked_player_is_told_and_still_reads() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(1.0)
	server.blocked[server.conversations[0]["owner"]] = true
	one.send("two")
	await pass_time(1.0)
	check_equal(entry(one, 1)["reason"], "blocked")
	check_equal(support.get_snapshot()["can_write"], false)
	check(reasons.has("blocked"), "said")
	server.reply(one._at, "why")
	await done(support.refresh)
	check_equal(listed()[0]["last_entry"]["text"], "why")


func test_a_failed_message_stays_where_it_was_written() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(1.0)
	server.next = [{"route": "/messages", "status": 400, "body": {"error": {"code": "validation_failed"}}}]
	one.send("two")
	one.send("three")
	await pass_time(3.0)
	check_equal(texts(one), ["one", "two", "three"])
	check_equal(statuses(one), ["sent", "failed", "sent"])
	server.reply(one._at, "four")
	one.changed.connect(_nothing)
	await pass_time(8.0)
	check_equal(texts(one), ["one", "two", "three", "four"])


# --- Reading ---


func test_a_reply_is_read_and_said_to_be() -> void:
	await start()
	var one := support.open_conversation("one")
	one.changed.connect(_nothing)
	support.changed.connect(_nothing)
	await pass_time(3.0)
	server.reply(one._at, "two **2**")
	await pass_time(7.0)
	var entry: Dictionary = entry(one, 1)
	check_equal([entry["kind"], entry["markdown"], entry["author"], entry["status"]], ["reply", "two **2**", "Sam", "sent"])
	check_equal(support.get_snapshot()["unread"], 1)
	one.mark_read()
	check_equal(support.get_snapshot()["unread"], 0)
	await pass_time(70.0)
	check_equal(server.conversations[0]["read"], 2)
	check_equal(support.get_snapshot()["unread"], 0)
	check_equal(server.to(POST, "/read").size(), 1)


func test_the_intervals_of_what_is_shown() -> void:
	await start()
	var one := support.open_conversation("one")
	support.changed.connect(_nothing)
	one.changed.connect(_nothing)
	await pass_time(3.0)
	server.asked.clear()
	await pass_time(600.0)
	var reads := server.to(GET, one._at).size()
	check(reads >= 95 and reads <= 134, "%d reads of a conversation" % reads)
	var lists := server.to(GET, "/conversations").size()
	check(lists >= 9 and lists <= 12, "%d of the list" % lists)
	# Minimised, or put away by a phone: nothing. What was written still leaves.
	support._is_minimised = func() -> bool: return true
	server.asked.clear()
	one.send("two")
	await pass_time(300.0)
	check_equal([server.to(GET, one._at).size(), server.texts().size()], [0, 2])
	support._is_minimised = func() -> bool: return false
	await pass_time(2.0)
	check_equal(server.to(GET, one._at).size(), 1)
	support._is_mobile = true
	support._away(true)
	server.asked.clear()
	await pass_time(300.0)
	check_equal(server.asked.size(), 0)
	support._back(300.0)
	await pass_time(2.0)
	check(server.to(GET, one._at).size() == 1, "asked at once")
	one.release()
	server.solve(one._at)
	await pass_time(80.0)
	server.asked.clear()
	await pass_time(300.0)
	check_equal(server.asked.size(), 0, "nothing is to be expected of what is solved")


func test_the_list_is_asked_for_while_something_listens_and_not_after_its_scene_is_freed() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(100.0)
	check_equal(server.to(GET, "").size(), 0, "nobody listens")
	var scene := Label.new()
	var menu := Label.new()
	var key := one._at
	# The scene keeps no more than the connection.
	one = null
	support.conversation(key).changed.connect(scene.set_text.bind("x").unbind(1))
	support.changed.connect(menu.set_text.bind("x").unbind(1))
	await pass_time(20.0)
	check(server.to(GET, key).size() >= 3, "shown")
	check_equal(server.to(GET, "/conversations").size(), 1)
	scene.free()
	menu.free()
	await pass_time(1.0)
	server.asked.clear()
	await pass_time(200.0)
	check_equal(server.asked.size(), 0)
	check(support._given.is_empty() and support._shown.is_empty(), "let go")


func test_the_same_snapshot_until_something_changes() -> void:
	await start()
	var one := support.open_conversation("one")
	var told: Array[Dictionary] = []
	one.changed.connect(func(snapshot: Dictionary) -> void: told.append(snapshot))
	await pass_time(10.0)
	var before := one.get_snapshot()
	var all := support.get_snapshot()
	var count := told.size()
	await pass_time(120.0)
	check(is_same(before, one.get_snapshot()), "the conversation")
	check(is_same(all, support.get_snapshot()), "the list")
	check_equal(told.size(), count)
	check(is_same(told[-1], before), "what was told")
	check(before.is_read_only() and Json.list_of(before, "entries").is_read_only() and entry(one, 0).is_read_only() and Json.dictionary_of(before, "conversation").is_read_only(), "read-only")


func test_a_merge_and_a_conversation_that_is_continued() -> void:
	await start()
	var one := support.open_conversation("one")
	var two := support.open_conversation("two")
	one.changed.connect(_nothing)
	await pass_time(3.0)
	var from := one._at
	server.merge(from, two._at)
	await pass_time(8.0)
	check_equal(one._at, two._at)
	check_equal(texts(one), ["one", "two"])
	check_equal(listed().size(), 1)
	server.conversations[1]["is_closed"] = true
	two.send("three")
	await pass_time(2.0)
	check(two._at != str(server.conversations[1]["id"]), "another")
	check_equal(two.get_snapshot()["conversation"]["continues"], server.conversations[1]["id"])
	check_equal(texts(two), ["three"])
	# The earlier one is asked for by itself.
	var earlier := support.conversation(str(server.conversations[1]["id"]))
	earlier.changed.connect(_nothing)
	await pass_time(3.0)
	check_equal(texts(earlier), ["one", "two"])


func test_a_conversation_that_is_not_there_is_said_once() -> void:
	await start()
	support.open_conversation("one")
	await pass_time(1.0)
	var none := support.conversation("cnv_999")
	none.changed.connect(_nothing)
	await pass_time(100.0)
	check_equal(server.to(GET, "cnv_999").size(), 1)
	check_equal(none.get_snapshot()["status"], "unavailable")
	check_equal(reasons, PackedStringArray(["not-found"]))


func test_a_read_that_left_before_a_message_loses_nothing() -> void:
	await start()
	var one := support.open_conversation("one")
	one.changed.connect(_nothing)
	await pass_time(3.0)
	server.travel = func() -> void: await core.wait(1.0)
	var seen: Array[Array] = []
	support.refresh()
	await pass_time(0.5)
	one.send("two")
	for _step: int in 40:
		await pass_time(0.25)
		seen.append(texts(one))
	check(seen.all(func(shown: Array) -> bool: return shown == ["one", "two"]), str(seen))


func test_a_server_that_answers_nonsense_is_not_hammered_and_breaks_nothing() -> void:
	await start()
	var one := support.open_conversation("one")
	one.changed.connect(_nothing)
	support.changed.connect(_nothing)
	await pass_time(3.0)
	for answer: Variant in [null, [], {}, "x".to_utf8_buffer(), {"conversations": 5, "cursor": "a"}, {"conversations": [null], "cursor": "a"}, {"conversations": [{"id": 5}], "cursor": "a"}, {"conversation": {"id": "cnv_2", "state": 3}, "entries": [], "cursor": "x"}, {"conversation": {"id": one._at, "state": "open"}, "entries": [{"id": "ent_1", "position": -4}], "cursor": "x"}, {"conversation": {"id": one._at, "state": "open"}, "entries": {}, "cursor": 5}, {"error": "x"}, {"polls": 4}]:
		for status: int in [200, 500]:
			server.next = [{"route": "/client", "status": status, "body": answer}, {"route": "/client", "status": status, "body": answer}, {"route": "/client", "status": status, "body": answer}]
			await pass_time(20.0)
			check_equal(texts(one), ["one"])
	server.next.clear()
	# Everything a conversation and an entry may have, of another kind.
	var wrong: Variant = Vector2.ONE
	for value: Variant in [null, 5, -1, "x", [], {}, wrong, true]:
		var conversation := {"id": one._at, "state": "open"}
		for name: String in ["number", "subject", "writable", "createdAt", "unread", "continues", "lastEntry", "rating"]:
			conversation[name] = value
		var entry := {"id": "ent_9", "position": 9}
		for name: String in ["kind", "at", "text", "markdown", "author", "messageId", "attachments"]:
			entry[name] = value
		check_equal(typeof(InletSupport.conversation_of(conversation)["subject"]), TYPE_STRING)
		check(typeof(InletSupport.entry_of(entry)["markdown"]) in [TYPE_STRING, TYPE_NIL], "markdown")
	server.asked.clear()
	server.is_off = true
	await pass_time(3600.0)
	check(server.asked.size() < 60, "%d in an hour without an answer" % server.asked.size())


func test_a_long_conversation_is_read_in_pages_and_holds_no_frame() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(1.0)
	var entries: Array[Dictionary] = []
	for number: int in 500:
		entries.append({"id": "ent_x%d" % number, "position": number + 2, "kind": "reply", "at": "2026-12-29T10:00:00.000Z", "text": "some words", "markdown": "some words", "author": "Sam", "messageId": null, "attachments": []})
	var view := {"id": one._at, "number": 1, "subject": "one", "state": "open"}
	server.next = [{"route": one._at, "body": {"cursor": "a", "conversation": view, "entries": entries, "more": true}}, {"route": one._at, "body": {"cursor": "b", "conversation": view, "entries": [entries[0].merged({"id": "ent_last", "position": 900}, true), entries[3]], "more": false}}]
	one.changed.connect(_nothing)
	await pass_time(3.0)
	check_equal(texts(one).size(), 502)
	check_equal(entry(one, -1)["id"], "ent_last")
	var began := Time.get_ticks_usec()
	one.mark_read()
	support._changed()
	one.get_snapshot()
	check(Time.get_ticks_usec() - began < 10_000, "%d us" % (Time.get_ticks_usec() - began))


func test_rating() -> void:
	await start()
	var one := support.open_conversation("one")
	one.changed.connect(_nothing)
	await pass_time(3.0)
	check_equal(await done(one.rate.bind("yes")), {"ok": false, "reason": "refused"})
	server.solve(one._at)
	await done(support.refresh)
	check_equal([one.get_snapshot()["can_rate"], one.get_snapshot()["rating"]], [true, null])
	for wrong: Array in [["maybe", null], ["yes", 5], ["yes", "x".repeat(1001)]]:
		check_equal(await done(one.rate.bind(str(wrong[0]), wrong[1])), {"ok": false, "reason": "refused"})
	check_equal(await done(one.rate.bind("no", "still broken")), {"ok": true})
	check_equal(one.get_snapshot()["rating"], {"answer": "no", "comment": "still broken"})
	check_equal(one.get_snapshot()["conversation"]["state"], "open")
	server.is_off = true
	check_equal(await done(one.rate.bind("yes")), {"ok": false, "reason": "network"})
	check_equal(one.get_snapshot()["rating"]["answer"], "no")
	server.is_off = false
	# Two presses: the last one wins.
	one.rate("no")
	check_equal(await done(one.rate.bind("yes")), {"ok": true})
	check_equal(server.conversations[0]["rating"]["answer"], "yes")
	server.solve(one._at)
	clock.pass_time(5.0)
	server.solve(one._at)
	check_equal(await done(one.rate.bind("yes")), {"ok": false, "reason": "refused"}, "about another solution")


func test_flush_ends_when_all_has_left_or_cannot() -> void:
	await start()
	support.open_conversation("one")
	var done: Array[bool] = [false]
	var go := func() -> void:
		await support.flush(20.0)
		done[0] = true
	go.call()
	await pass_time(1.0)
	check(done[0] and server.texts() == ["one"], "sent")
	server.is_off = true
	support.open_conversation("two")
	done[0] = false
	go.call()
	await pass_time(2.0)
	check(done[0], "it cannot leave")


# --- Images ---


func test_an_image_is_uploaded_first_and_named_by_its_message() -> void:
	await start()
	var image := Image.create_empty(64, 32, false, Image.FORMAT_RGB8)
	var one := support.open_conversation("see", {"images": [png(), image, ImageTexture.create_from_image(image)]})
	check_equal(statuses(one), ["sending"])
	check(await until(func() -> bool: return support._outbox.items.all(func(item: Outbox.Item) -> bool: return item.pictures.all(func(picture: Outbox.Picture) -> bool: return not support._files[picture.id].has("image")))), "made to fit")
	await pass_time(5.0)
	check_equal(server.uploads.size(), 3)
	check_equal(Json.list_of(body(-1), "attachmentIds").size(), 3)
	check_equal(Json.list_of(entry(one, 0), "attachments").size(), 3)
	check(support._files.is_empty(), "let go")
	check_equal(server.devices.size(), 1, "one device")
	var id := one.add_image(png())
	check_equal(images(one), [{"id": id, "state": "uploading"}])
	await pass_time(1.0)
	check_equal(images(one), [{"id": id, "state": "uploaded"}])
	one.remove_image(id)
	await pass_time(1.0)
	check_equal(server.uploads.size(), 3, "released")
	one.add_image(png())
	one.release()
	check_equal(images(one), [])


func test_what_is_no_image_is_refused_before_a_request() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(1.0)
	server.asked.clear()
	var large := png()
	large.resize(12 * 1024 * 1024)
	var gone := Node.new()
	var wrongs: Array[Variant] = [null, 5, "", "res://none.png", "text".to_utf8_buffer(), large, Image.new(), {}, gone, PackedByteArray()]
	gone.free()
	for wrong: Variant in wrongs:
		var id := one.add_image(wrong)
		check_equal(images(one), [{"id": id, "state": "failed"}])
		one.remove_image(id)
	# One added by hand was shown as failed: the message goes without it. One given with an opening was not: it fails.
	one.add_image("text".to_utf8_buffer())
	one.send("two")
	check_equal(statuses(one)[-1], "sending")
	check_equal(statuses(support.open_conversation("three", {"images": [5]})), ["failed"])
	check_equal(statuses(support.open_conversation("four", {"images": range(6).map(func(_i: int) -> PackedByteArray: return png())})), ["failed"])
	await pass_time(2.0)
	check_equal(server.texts(), ["one", "two"])
	check_equal(server.uploads.size(), 0)


func test_images_lost_with_the_run_fail_their_message() -> void:
	server.is_off = true
	await start()
	support.open_conversation("see", {"images": [png()]})
	await pass_time(1.0)
	check(not files.values().any(func(text: String) -> bool: return text.length() > 5000), "no picture is written")
	kill()
	server.is_off = false
	await start()
	var one := support.conversation(str(listed()[0]["id"]))
	check_equal(entry(one, 0).get("reason"), "images-lost")
	await pass_time(30.0)
	check_equal(server.asked.size(), 0, "it does not leave without them")
	one.discard(str(entry(one, 0)["message_id"]))
	check_equal([listed(), kept("message")], [[], []])


func test_images_that_expired_are_uploaded_again() -> void:
	await start()
	var one := support.open_conversation("one")
	one.add_image(png())
	await pass_time(2.0)
	clock.pass_time(3700.0)
	one.send("two")
	await pass_time(3.0)
	check_equal(server.texts(), ["one", "two"])
	check_equal(server.uploads.size(), 2)


func test_a_message_leaves_without_an_image_that_is_not_taken_for_now() -> void:
	await start()
	server.are_images_refused = true
	var one := support.open_conversation("see", {"images": [png()]})
	await pass_time(3.0)
	check_equal(statuses(one), ["sent"])
	check_equal(images(one).map(func(image: Dictionary) -> String: return image["state"]), ["failed"])
	check(reasons.has("rate-limited"), "said")
	# With a token there is one's own limit alone, and it waits.
	kill()
	await start(with_tokens())
	core.identity.set_user_id("ana")
	server.are_images_refused = false
	server.next = [{"route": "/uploads", "status": 429, "retry_after": 20.0, "body": {"error": {"code": "rate_limit_exceeded"}}}]
	one = support.open_conversation("mine", {"images": [png()]})
	await pass_time(10.0)
	check_equal(statuses(one), ["sending"])
	await pass_time(20.0)
	check_equal(Json.list_of(entry(one, 0), "attachments").size(), 1)


func test_an_image_of_the_team_and_a_file_that_is_none() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(1.0)
	var image := Image.create_empty(5, 4, false, Image.FORMAT_RGB8)
	server.reply(one._at, "look", "answered", [{"id": "sat_a", "name": "a.webp", "type": "image/webp", "bytes": 9, "width": 5, "height": 4, "file": image.save_webp_to_buffer(true)}, {"id": "sat_b", "name": "b.exe", "type": null, "bytes": 2, "width": null, "height": null, "file": PackedByteArray([77, 90])}, {"id": "sat_c", "name": "c", "type": "image/png", "bytes": 2, "width": 1, "height": 1, "file": png().slice(0, 20)}])
	one.changed.connect(_nothing)
	await pass_time(8.0)
	var files_of: Array = entry(one, 1)["attachments"]
	check_equal([files_of[0]["width"], files_of[1]["width"], files_of[1]["type"]], [5, 0, ""])
	var shown: Dictionary = await done(one.load_image.bind("sat_a"))
	check(Json.yes_of(shown, "ok") and shown["value"] is ImageTexture, str(shown))
	if shown["value"] is ImageTexture:
		var texture: ImageTexture = shown["value"]
		check_equal(texture.get_size(), Vector2(5, 4))
	check_equal(await done(one.load_image.bind("sat_b")), {"ok": true, "value": PackedByteArray([77, 90])})
	check_equal(await done(one.load_image.bind("sat_c")), {"ok": true, "value": png().slice(0, 20)})
	check_equal(await done(one.load_image.bind("sat_none")), {"ok": false, "reason": "not-found"})
	server.is_off = true
	check_equal(await done(one.load_image.bind("sat_a")), {"ok": false, "reason": "network"})
	check_equal(reasons, PackedStringArray(), "said by what it gives alone")


func test_nothing_is_left_of_the_module_when_the_game_ends() -> void:
	var inlet: Node = preload("res://addons/inlet/inlet.gd").new()
	inlet.call("setup", {"base_url": "http://127.0.0.1:9", "publishable_key": "ipk_x", "version": "1"})
	var ours: InletSupport = inlet.get("support")
	check(ours.init({"database_id": DATABASE}), "init")
	tree.root.add_child(inlet)
	await frames(3)
	var one := ours.open_conversation("one", {"images": [Image.create_empty(64, 64, false, Image.FORMAT_RGB8)]})
	one.changed.connect(_nothing)
	ours.changed.connect(_nothing)
	ours.refresh()
	await frames(3)
	ours.forget()
	var refs: Array[WeakRef] = [weakref(ours), weakref(one)]
	inlet.free()
	ours = null
	one = null
	await frames(3)
	for ref: WeakRef in refs:
		check(ref.get_ref() == null, "still there")


func test_only_what_the_server_calls_a_picture_is_decoded_and_of_a_bounded_size() -> void:
	await start()
	var one := support.open_conversation("one")
	one.changed.connect(_nothing)
	await pass_time(1.0)
	var small := Image.create_empty(5, 4, false, Image.FORMAT_RGB8).save_webp_to_buffer()
	var wide := Image.create_empty(16000, 2000, false, Image.FORMAT_L8)
	var files_of: Array[Dictionary] = []
	for file: Array in [["no_width", small, null], ["zero", small, 0], ["too_many", wide.save_webp_to_buffer(), 5], ["lossy", wide.save_webp_to_buffer(true), 5], ["cut", small.slice(0, 20), 5], ["png", png(), 8], ["right", small, 5]]:
		files_of.append({"id": file[0], "name": "a", "type": "x", "bytes": 9, "width": file[2], "height": file[2], "file": file[1]})
	server.reply(one._at, "look", "answered", files_of)
	await pass_time(8.0)
	for file: Dictionary in files_of:
		var given: Dictionary = await done(one.load_image.bind(file["id"]))
		check_equal(given["value"] is ImageTexture, file["id"] == "right", str(file["id"]))


func test_a_start_without_a_network_holds_nothing_once_something_happens() -> void:
	server.is_off = true
	await start()
	support.open_conversation("one")
	await pass_time(1800.0)
	server.is_off = false
	support.open_conversation("two")
	await pass_time(3.0)
	check_equal(server.texts(), ["one", "two"])
	# But never against the server's own wait.
	kill()
	server.next = [{"route": "/v1/health", "status": 503, "retry_after": 120.0, "body": null}]
	await start()
	var before_it := server.paths.size()
	for _again: int in 10:
		support.open_conversation("three")
		support._back(1.0)
		await pass_time(5.0)
	check_equal(server.paths.size() - before_it, 1)
	await pass_time(100.0)
	check_equal(server.texts().count("three"), 10)


func test_a_503_that_says_for_how_long_is_respected_when_the_player_writes() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(2.0)
	server.next = [{"route": "/messages", "status": 503, "retry_after": 120.0, "body": null}]
	one.send("two")
	await pass_time(2.0)
	var asked := server.posts().size()
	one.send("three")
	support._back(1.0)
	await pass_time(100.0)
	check_equal(server.posts().size(), asked)
	await pass_time(40.0)
	check_equal(server.texts(), ["one", "two", "three"])


func test_the_order_after_a_clock_was_set_back() -> void:
	server.is_off = true
	clock.ms += 86_400_000
	await start()
	var written: Array[String] = []
	for number: int in 12:
		written.append(str(number))
		support.open_conversation(written[-1])
	kill()
	clock.ms -= 86_400_000
	await start()
	check_equal(support._outbox.items.map(func(item: Outbox.Item) -> String: return item.body["text"]), written)
	kill()
	await start()
	check_equal(support._outbox.items.map(func(item: Outbox.Item) -> String: return item.body["text"]), written, "and at the next start")


## For a method, whose signature Godot tells.
func _takes_two(_a: Dictionary, _b: Dictionary) -> Variant:
	return null


func _takes_a_text(_a: String) -> Variant:
	return null


func _gives_nothing(_a: Dictionary) -> void:
	pass


func _drops(_a: Dictionary, _b: int = 1) -> Variant:
	return null


func test_a_before_send_of_another_shape_fails_the_message_and_one_that_fits_may_drop_it() -> void:
	await start()
	for hook: Callable in [_takes_two, _takes_a_text, _gives_nothing, func(_a: Variant, _b: Variant) -> Variant: return null, _takes_two.bind(1, 2), func() -> void: pass]:
		support.before_send = hook
		check_equal(statuses(support.open_conversation("words")), ["failed"], str(hook))
	for hook: Callable in [_drops, _takes_two.bind({}), func(_a: Variant) -> Variant: return null]:
		support.before_send = hook
		check_equal(statuses(support.open_conversation("words")), [], str(hook))


func test_what_a_project_gives_is_bounded_whatever_it_is() -> void:
	await start()
	var loop := {}
	loop["loop"] = loop
	support.attributes = {"loop": loop, "plan": "pro"}
	support.set_attributes({"own": loop, [1]: 1, Vector2.ONE: 2, 5: 3})
	support.open_conversation("one", {Vector2.ONE: 1, [1, 2]: 2, 5: 3, null: 4})
	support.before_send = func(m: Dictionary) -> Variant: return m.merged({"attributes": {"bad key": 1, "long": "x".repeat(300), "good": 1, "loop": loop}, "subject": "s".repeat(900), "name": "n".repeat(900)}, true)
	support.open_conversation("two")
	support.before_send = func(m: Dictionary) -> Variant: return m.merged({"attributes": 5}, true)
	support.open_conversation("three")
	await pass_time(3.0)
	check_equal(server.texts(), ["one", "two", "three"])
	check_equal(body(0)["attributes"], {"plan": "pro"})
	check_equal(body(1)["attributes"], {"good": 1})
	check_equal([str(body(1)["subject"]).length(), str(body(1)["name"]).length()], [200, 100])
	loop.clear()


func test_a_module_that_is_closed_leaves_no_picture_at_work() -> void:
	await start()
	var one := support.open_conversation("Look")
	var image := Image.create_empty(3000, 2000, false, Image.FORMAT_RGB8)
	one.add_image(image)
	check_equal(support._jobs.size(), 1, "at work")
	support.close()
	await frames(2)
	check(support._jobs.is_empty(), "let go")


func test_every_entry_of_a_conversation_has_the_same_keys() -> void:
	const KEYS := ["at", "attachments", "author", "id", "images", "kind", "markdown", "message_id", "position", "reason", "status", "text"]
	server.is_off = true
	await start()
	var one := support.open_conversation("one")
	one.send("two")
	var found: Array = []
	for entry: Dictionary in one.get_snapshot()["entries"]:
		found.append(entry)
	server.is_off = false
	await pass_time(10.0)
	server.next = [{"route": "/messages", "status": 400, "body": {"error": {"code": "validation_failed"}}}]
	one.send("refused")
	await pass_time(3.0)
	var later: Array = one.get_snapshot()["entries"]
	found.append_array(later)
	var statuses_seen := {}
	for entry: Dictionary in found:
		var keys := entry.keys()
		keys.sort()
		check_equal(keys, KEYS, str(entry))
		statuses_seen[entry["status"]] = true
	check_equal(statuses_seen.size(), 3, str(statuses_seen))
	var waiting: Dictionary = found[0]
	check_equal([waiting["id"], waiting["position"], waiting["kind"], waiting["markdown"], waiting["author"], waiting["reason"], waiting["attachments"]], [null, null, null, null, null, null, []])
	var sent: Dictionary = one.get_snapshot()["entries"][0]
	check_equal([sent["markdown"], sent["author"], sent["images"], sent["reason"]], [null, null, [], null])


func test_freed_hooks_are_said_once() -> void:
	var console := preload("res://tests/console.gd").new()
	OS.add_logger(console)
	var scene := Label.new()
	await start()
	support.before_send = scene.set_text
	support.get_user_token = scene.get_name
	scene.free()
	core.identity.set_user_id("u1")
	support.open_conversation("one")
	support.open_conversation("two")
	support.refresh()
	await pass_time(3.0)
	support.refresh()
	await pass_time(3.0)
	OS.remove_logger(console)
	for text: String in ["support before_send belongs", "support get_user_token belongs"]:
		check_equal(Array(console.warnings).filter(func(one: String) -> bool: return one.contains(text)).size(), 1, "%s: %s" % [text, console.warnings])
